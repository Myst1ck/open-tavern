/* global Headers, Response, Blob, AbortController, ReadableStream, DOMException */
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

// Stub localStorage before importing the settings module (it reads at import time).
const store = new Map();
const localStorageStub = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
  clear: () => store.clear(),
  get length() { return store.size; },
  key: (i) => [...store.keys()][i] ?? null,
};
globalThis.localStorage = localStorageStub;

const settingsModule = await import("../src/api/settings.ts");
const { saveSettings, imageSettingsHeaders } = settingsModule;
const { generateImage } = await import("../src/api/images.ts");

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

function pngResponse() {
  return new Response(PNG_BYTES, {
    status: 200,
    headers: { "Content-Type": "image/png" },
  });
}

function saveImage(image, text = { provider: "local", model: "", apiKey: "", baseUrl: "http://localhost:11434/v1" }) {
  assert.equal(saveSettings({
    version: 2,
    theme: "dark",
    text,
    image,
  }), true);
}

beforeEach(() => {
  store.clear();
});

describe("imageSettingsHeaders", () => {
  it("off provider: no headers at all", () => {
    const h = imageSettingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "openai", model: "m", apiKey: "sk-text", baseUrl: "" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    });
    assert.deepEqual(h, {});
  });

  it("openai: only image-scoped headers; text config cannot leak", () => {
    const h = imageSettingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "local", model: "llama3", apiKey: "sk-text", baseUrl: "http://localhost:11434/v1" },
      image: { provider: "openai", model: "gpt-image-1", apiKey: "sk-image", baseUrl: "" },
    });
    assert.deepEqual(h, {
      "X-Provider": "openai",
      "X-API-Key": "sk-image",
      "X-Model": "gpt-image-1",
    });
    assert.equal(h["X-Base-Url"], undefined);
  });

  it("openrouter: only image-scoped headers", () => {
    const h = imageSettingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "local", model: "", apiKey: "", baseUrl: "http://localhost:11434/v1" },
      image: { provider: "openrouter", model: "bytedance-seed/seedream-4.5", apiKey: "sk-or-image", baseUrl: "" },
    });
    assert.deepEqual(h, {
      "X-Provider": "openrouter",
      "X-API-Key": "sk-or-image",
      "X-Model": "bytedance-seed/seedream-4.5",
    });
  });

  it("omits empty image key/model but keeps X-Provider", () => {
    const h = imageSettingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "local", model: "", apiKey: "", baseUrl: "http://localhost:11434/v1" },
      image: { provider: "openai", model: "", apiKey: "", baseUrl: "" },
    });
    assert.deepEqual(h, { "X-Provider": "openai" });
  });

  it("local provider: sends X-Provider + X-Base-Url + X-Model, omits blank key", () => {
    const h = imageSettingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "local", model: "llama3", apiKey: "", baseUrl: "http://localhost:11434/v1" },
      image: { provider: "local", model: "flux.1-schnell", apiKey: "", baseUrl: "http://huginn:8000/v1" },
    });
    assert.deepEqual(h, {
      "X-Provider": "local",
      "X-Base-Url": "http://huginn:8000/v1",
      "X-Model": "flux.1-schnell",
    });
  });

  it("local provider: includes optional API key when set", () => {
    const h = imageSettingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "local", model: "llama3", apiKey: "", baseUrl: "http://localhost:11434/v1" },
      image: { provider: "local", model: "flux.1-schnell", apiKey: "local-tok", baseUrl: "http://huginn:8000/v1" },
    });
    assert.deepEqual(h, {
      "X-Provider": "local",
      "X-API-Key": "local-tok",
      "X-Base-Url": "http://huginn:8000/v1",
      "X-Model": "flux.1-schnell",
    });
  });
});

describe("generateImage", () => {
  it("POSTs /images/generate with image-scoped headers and trimmed prompt; returns Blob", async () => {
    saveImage(
      { provider: "openai", model: "gpt-image-1", apiKey: "sk-image" },
      { provider: "local", model: "llama3", apiKey: "sk-text", baseUrl: "http://localhost:11434/v1" },
    );
    let seen = null;
    globalThis.fetch = async (url, init) => {
      seen = { url, headers: new Headers(init.headers), body: JSON.parse(init.body) };
      return pngResponse();
    };
    try {
      const blob = await generateImage("  a tavern  ");
      assert.equal(seen.url, "/images/generate");
      assert.equal(seen.headers.get("X-Provider"), "openai");
      assert.equal(seen.headers.get("X-API-Key"), "sk-image");
      assert.equal(seen.headers.get("X-Model"), "gpt-image-1");
      // Text config cannot leak into the image request.
      assert.equal(seen.headers.get("X-Base-Url"), null);
      assert.equal(seen.headers.get("X-Provider"), "openai");
      assert.equal(seen.body.prompt, "a tavern");
      assert.ok(blob instanceof Blob);
      assert.equal(blob.type, "image/png");
      assert.equal(blob.size, PNG_BYTES.length);
    } finally {
      delete globalThis.fetch;
    }
  });

  it("never sends text config for a server text provider", async () => {
    saveImage(
      { provider: "openrouter", model: "bytedance-seed/seedream-4.5", apiKey: "sk-or-image", baseUrl: "" },
      { provider: "local", model: "gpt-4o-mini", apiKey: "", baseUrl: "http://localhost:11434/v1" },
    );
    let seen = null;
    globalThis.fetch = async (url, init) => {
      seen = { headers: new Headers(init.headers) };
      return pngResponse();
    };
    try {
      await generateImage("a tavern");
      assert.equal(seen.headers.get("X-Provider"), "openrouter");
      assert.equal(seen.headers.get("X-API-Key"), "sk-or-image");
      assert.equal(seen.headers.get("X-Model"), "bytedance-seed/seedream-4.5");
      // Server text model must not ride along.
      assert.equal(seen.headers.get("X-Model"), "bytedance-seed/seedream-4.5");
    } finally {
      delete globalThis.fetch;
    }
  });

  it("off provider: no request is sent", async () => {
    saveImage({ provider: "off", model: "", apiKey: "", baseUrl: "" });
    let called = false;
    globalThis.fetch = async () => { called = true; return pngResponse(); };
    try {
      await assert.rejects(() => generateImage("a tavern"), /disabled/i);
      assert.equal(called, false);
    } finally {
      delete globalThis.fetch;
    }
  });

  it("rejects an empty prompt without sending a request", async () => {
    saveImage({ provider: "openai", model: "gpt-image-1", apiKey: "sk-image", baseUrl: "" });
    let called = false;
    globalThis.fetch = async () => { called = true; return pngResponse(); };
    try {
      await assert.rejects(() => generateImage("   "), /prompt/i);
      assert.equal(called, false);
    } finally {
      delete globalThis.fetch;
    }
  });

  it("rejects with the backend detail on a non-OK response", async () => {
    saveImage({ provider: "openai", model: "gpt-image-1", apiKey: "sk-image", baseUrl: "" });
    globalThis.fetch = async () => new Response(
      JSON.stringify({ detail: "Image generation failed" }),
      { status: 502, headers: { "Content-Type": "application/json" } },
    );
    try {
      await assert.rejects(() => generateImage("a tavern"), /Image generation failed/);
    } finally {
      delete globalThis.fetch;
    }
  });

  it("aborts via the provided signal without sending a request", async () => {
    saveImage({ provider: "openai", model: "gpt-image-1", apiKey: "sk-image", baseUrl: "" });
    let called = false;
    globalThis.fetch = async () => { called = true; return pngResponse(); };
    try {
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(() => generateImage("a tavern", { signal: controller.signal }));
      assert.equal(called, false);
    } finally {
      delete globalThis.fetch;
    }
  });
});

describe("generateImage body-read semantics", () => {
  function pendingBodyFetch(captured) {
    return async (url, init) => {
      captured.signal = init.signal;
      captured.resolve();
      const stream = new ReadableStream({
        start(controller) {
          init.signal.addEventListener("abort", () => {
            controller.error(new DOMException("The operation was aborted", "AbortError"));
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    };
  }

  it("surfaces TIMEOUT_MESSAGE when the internal timer fires while reading the body", async (t) => {
    saveImage({ provider: "openai", model: "gpt-image-1", apiKey: "sk-image", baseUrl: "" });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let resolveFetch;
    const fetchCalled = new Promise((r) => { resolveFetch = r; });
    const captured = { signal: null, resolve: resolveFetch };
    globalThis.fetch = pendingBodyFetch(captured);
    try {
      const promise = generateImage("a tavern");
      await fetchCalled;
      // Blob reading is known started; fire the internal timer (70s) once.
      t.mock.timers.tick(70_000);
      await assert.rejects(promise, /timed out/i);
    } finally {
      delete globalThis.fetch;
    }
  });

  it("surfaces clean Aborted when the caller signal aborts during body read", async () => {
    saveImage({ provider: "openai", model: "gpt-image-1", apiKey: "sk-image", baseUrl: "" });
    let resolveFetch;
    const fetchCalled = new Promise((r) => { resolveFetch = r; });
    const captured = { signal: null, resolve: resolveFetch };
    globalThis.fetch = pendingBodyFetch(captured);
    const controller = new AbortController();
    try {
      const promise = generateImage("a tavern", { signal: controller.signal });
      await fetchCalled;
      controller.abort();
      await assert.rejects(promise, (err) => err instanceof Error && err.message === "Aborted");
    } finally {
      delete globalThis.fetch;
    }
  });

  it("releases the caller abort listener and clears the internal timer when the body settles", async () => {
    saveImage({ provider: "openai", model: "gpt-image-1", apiKey: "sk-image", baseUrl: "" });
    const controller = new AbortController();
    const removed = [];
    const origRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.removeEventListener = (type, fn) => {
      removed.push(type);
      return origRemove(type, fn);
    };
    const timers = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = (fn, ms) => {
      const id = { fn, ms, cleared: false };
      timers.push(id);
      return id;
    };
    globalThis.clearTimeout = (id) => { if (id && typeof id === "object") id.cleared = true; };
    globalThis.fetch = async () => pngResponse();
    try {
      await generateImage("a tavern", { signal: controller.signal });
      assert.ok(removed.includes("abort"), "caller abort listener must be removed");
      assert.equal(timers.length, 1, "exactly one internal timer");
      assert.equal(timers[0].cleared, true, "internal timer must be cleared");
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      delete globalThis.fetch;
    }
  });

  it("releases the caller abort listener and clears the internal timer on a JSON error response", async () => {
    saveImage({ provider: "openai", model: "gpt-image-1", apiKey: "sk-image", baseUrl: "" });
    const controller = new AbortController();
    const removed = [];
    const origRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.removeEventListener = (type, fn) => {
      removed.push(type);
      return origRemove(type, fn);
    };
    const timers = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = (fn, ms) => {
      const id = { fn, ms, cleared: false };
      timers.push(id);
      return id;
    };
    globalThis.clearTimeout = (id) => { if (id && typeof id === "object") id.cleared = true; };
    globalThis.fetch = async () => new Response(
      JSON.stringify({ detail: "Image generation failed" }),
      { status: 502, headers: { "Content-Type": "application/json" } },
    );
    try {
      await assert.rejects(
        () => generateImage("a tavern", { signal: controller.signal }),
        /Image generation failed/,
      );
      assert.ok(removed.includes("abort"), "caller abort listener must be removed");
      assert.equal(timers.length, 1, "exactly one internal timer");
      assert.equal(timers[0].cleared, true, "internal timer must be cleared");
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      delete globalThis.fetch;
    }
  });

});
