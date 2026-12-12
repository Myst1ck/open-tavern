/* global Headers, Response, clearTimeout */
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
const { loadSettings, saveSettings, settingsHeaders } = settingsModule;
const { request, prepareRequest } = await import("../src/api/http.ts");

const DEFAULT_V2 = {
  version: 2,
  theme: "dark",
  text: { provider: "local", model: "", apiKey: "", baseUrl: "http://localhost:11434/v1" },
  image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
};

beforeEach(() => {
  store.clear();
});

describe("loadSettings", () => {
  it("returns V2 defaults on empty storage", () => {
    assert.deepEqual(loadSettings(), DEFAULT_V2);
  });

  it("returns defaults on corrupt JSON without throwing", () => {
    store.set("open-tavern-settings", "{not json");
    assert.deepEqual(loadSettings(), DEFAULT_V2);
  });

  it("returns defaults on non-object JSON", () => {
    store.set("open-tavern-settings", "42");
    assert.deepEqual(loadSettings(), DEFAULT_V2);
  });

  it("migrates V2 server provider to local with default base URL", () => {
    store.set("open-tavern-settings", JSON.stringify({
      version: 2,
      theme: "dark",
      text: { provider: "server", model: "gpt-4o", apiKey: "sk-hidden", baseUrl: "http://x" },
      image: { provider: "off", model: "", apiKey: "" },
    }));
    assert.deepEqual(loadSettings(), {
      version: 2,
      theme: "dark",
      text: { provider: "local", model: "", apiKey: "", baseUrl: "http://localhost:11434/v1" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    });
  });

  it("migrates V2 legacy provider with local base URL to local", () => {
    store.set("open-tavern-settings", JSON.stringify({
      version: 2,
      theme: "dark",
      text: { provider: "legacy", model: "llama3", apiKey: "sk-local", baseUrl: "http://huginn:8000/v1" },
      image: { provider: "off", model: "", apiKey: "" },
    }));
    assert.deepEqual(loadSettings(), {
      version: 2,
      theme: "dark",
      text: { provider: "local", model: "llama3", apiKey: "sk-local", baseUrl: "http://huginn:8000/v1" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    });
  });

  it("migrates V2 legacy provider with openrouter host to openrouter", () => {
    store.set("open-tavern-settings", JSON.stringify({
      version: 2,
      theme: "dark",
      text: { provider: "legacy", model: "openai/gpt-4o-mini", apiKey: "sk-or-x", baseUrl: "https://openrouter.ai/api/v1" },
      image: { provider: "off", model: "", apiKey: "" },
    }));
    assert.deepEqual(loadSettings(), {
      version: 2,
      theme: "dark",
      text: { provider: "openrouter", model: "openai/gpt-4o-mini", apiKey: "sk-or-x", baseUrl: "" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    });
  });

  it("migrates V1 flat {apiKey, baseUrl, model} faithfully", () => {
    store.set("open-tavern-settings", JSON.stringify({ apiKey: "sk-flat", baseUrl: "http://localhost:11434/v1", model: "llama3" }));
    assert.deepEqual(loadSettings(), {
      version: 2,
      theme: "dark",
      text: { provider: "local", apiKey: "sk-flat", baseUrl: "http://localhost:11434/v1", model: "llama3" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    });
  });

  it("migrates V1 flat with only an API key to openai", () => {
    store.set("open-tavern-settings", JSON.stringify({ apiKey: "sk-only" }));
    assert.deepEqual(loadSettings(), {
      version: 2,
      theme: "dark",
      text: { provider: "openai", apiKey: "sk-only", baseUrl: "", model: "" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    });
  });

  it("migrates V1 flat with sk-or- key to openrouter", () => {
    store.set("open-tavern-settings", JSON.stringify({ apiKey: "sk-or-abc" }));
    assert.deepEqual(loadSettings(), {
      version: 2,
      theme: "dark",
      text: { provider: "openrouter", apiKey: "sk-or-abc", baseUrl: "", model: "" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    });
  });

  it("sanitizes partial V2 JSON field-by-field", () => {
    store.set("open-tavern-settings", JSON.stringify({
      version: 2,
      theme: "bogus",
      text: { provider: "openai", model: 42, apiKey: "sk-ok", baseUrl: "http://x" },
      image: { provider: "bogus", model: "m", apiKey: "k" },
    }));
    assert.deepEqual(loadSettings(), {
      version: 2,
      theme: "dark",
      text: { provider: "openai", model: "", apiKey: "sk-ok", baseUrl: "" },
      image: { provider: "off", model: "m", apiKey: "k", baseUrl: "" },
    });
  });

  it("does not coerce unknown versions", () => {
    store.set("open-tavern-settings", JSON.stringify({ version: 99, theme: "light", text: { provider: "openai", model: "m", apiKey: "k" }, image: { provider: "openai", model: "i", apiKey: "ik" } }));
    assert.deepEqual(loadSettings(), DEFAULT_V2);
  });

  it("preserves named dark theme choices", () => {
    for (const theme of ["tavern", "arcane"]) {
      store.set("open-tavern-settings", JSON.stringify({
        version: 2,
        theme,
        text: { provider: "local", model: "", apiKey: "", baseUrl: "http://localhost:11434/v1" },
        image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
      }));
      assert.equal(loadSettings().theme, theme);
    }
  });

  it("falls back to dark for an unrecognized named theme", () => {
    store.set("open-tavern-settings", JSON.stringify({
      version: 2,
      theme: "tavernish",
      text: { provider: "local", model: "", apiKey: "", baseUrl: "http://localhost:11434/v1" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    }));
    assert.equal(loadSettings().theme, "dark");
  });
});

describe("saveSettings", () => {
  it("round-trips V2 shape through localStorage", () => {
    const v2 = {
      version: 2,
      theme: "light",
      text: { provider: "openrouter", model: "m", apiKey: "sk-or", baseUrl: "" },
      image: { provider: "openai", model: "dall-e-3", apiKey: "sk-img", baseUrl: "" },
    };
    assert.equal(saveSettings(v2), true);
    assert.deepEqual(loadSettings(), v2);
    assert.deepEqual(settingsModule.cachedSettings, v2);
  });

  it("round-trips named dark themes", () => {
    const v2 = {
      version: 2,
      theme: "arcane",
      text: { provider: "local", model: "", apiKey: "", baseUrl: "http://localhost:11434/v1" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    };
    assert.equal(saveSettings(v2), true);
    assert.deepEqual(loadSettings(), v2);
  });

  it("strips baseUrl for named providers before persisting", () => {
    const input = {
      version: 2,
      theme: "dark",
      text: { provider: "openai", model: "gpt-4o", apiKey: "sk-hidden", baseUrl: "http://localhost:11434/v1" },
      image: { provider: "openai", model: "m", apiKey: "k", baseUrl: "http://ignored" },
    };
    assert.equal(saveSettings(input), true);
    const stored = loadSettings();
    assert.equal(stored.text.baseUrl, "");
    assert.equal(stored.image.baseUrl, "");
    assert.equal(stored.text.model, "gpt-4o");
    assert.deepEqual(settingsModule.cachedSettings, stored);
  });

  it("keeps baseUrl for local text and image providers", () => {
    const input = {
      version: 2,
      theme: "dark",
      text: { provider: "local", model: "llama3", apiKey: "", baseUrl: "http://huginn:8000/v1" },
      image: { provider: "local", model: "flux", apiKey: "", baseUrl: "http://huginn:8000/v1" },
    };
    assert.equal(saveSettings(input), true);
    const stored = loadSettings();
    assert.equal(stored.text.baseUrl, "http://huginn:8000/v1");
    assert.equal(stored.image.baseUrl, "http://huginn:8000/v1");
  });

  it("returns false and does not throw when storage is denied", () => {
    const orig = localStorageStub.setItem;
    localStorageStub.setItem = () => { throw new Error("denied"); };
    try {
      assert.equal(saveSettings(DEFAULT_V2), false);
    } finally {
      localStorageStub.setItem = orig;
    }
  });
});

describe("settingsHeaders", () => {
  it("local provider: X-Provider + X-Base-Url + X-Model + optional X-API-Key", () => {
    const h = settingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "local", model: "llama3", apiKey: "sk-local", baseUrl: "http://localhost:11434/v1" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    });
    assert.deepEqual(h, {
      "X-Provider": "local",
      "X-API-Key": "sk-local",
      "X-Model": "llama3",
      "X-Base-Url": "http://localhost:11434/v1",
    });
  });

  it("local provider with blank key: omits X-API-Key", () => {
    const h = settingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "local", model: "llama3", apiKey: "", baseUrl: "http://localhost:11434/v1" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    });
    assert.deepEqual(h, {
      "X-Provider": "local",
      "X-Model": "llama3",
      "X-Base-Url": "http://localhost:11434/v1",
    });
  });

  it("openai provider: key + model + X-Provider, no base url", () => {
    const h = settingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "openai", model: "gpt-4o", apiKey: "sk-openai", baseUrl: "http://ignored" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    });
    assert.deepEqual(h, { "X-API-Key": "sk-openai", "X-Model": "gpt-4o", "X-Provider": "openai" });
  });

  it("openrouter provider: key + model + X-Provider", () => {
    const h = settingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "openrouter", model: "m", apiKey: "sk-or", baseUrl: "" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    });
    assert.deepEqual(h, { "X-API-Key": "sk-or", "X-Model": "m", "X-Provider": "openrouter" });
  });

  it("omits empty values", () => {
    const h = settingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "local", model: "", apiKey: "", baseUrl: "" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    });
    assert.deepEqual(h, { "X-Provider": "local" });
  });
});

describe("http request scoping", () => {
  it("llm:true sends text-scoped headers; default sends none", async () => {
    saveSettings({
      version: 2, theme: "dark",
      text: { provider: "openai", model: "gpt-4o", apiKey: "sk-openai", baseUrl: "" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    });
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push({ url, headers: new Headers(init.headers) });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    try {
      await request("/sessions/s1/character", { method: "POST", body: "{}" }, 5000, { llm: true });
      await request("/sessions", {}, 5000);
    } finally {
      delete globalThis.fetch;
    }
    assert.equal(seen.length, 2);
    assert.equal(seen[0].headers.get("X-API-Key"), "sk-openai");
    assert.equal(seen[0].headers.get("X-Model"), "gpt-4o");
    assert.equal(seen[0].headers.get("X-Provider"), "openai");
    assert.equal(seen[1].headers.get("X-API-Key"), null);
    assert.equal(seen[1].headers.get("X-Model"), null);
  });

  it("prepareRequest llm:true also applies headers", async () => {
    saveSettings({
      version: 2, theme: "dark",
      text: { provider: "local", model: "llama3", apiKey: "", baseUrl: "http://localhost:11434/v1" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    });
    let seenHeaders = null;
    globalThis.fetch = async (url, init) => {
      seenHeaders = new Headers(init.headers);
      return new Response("data: {}\n\n", { status: 200, headers: { "Content-Type": "text/event-stream" } });
    };
    try {
      const { timer } = await prepareRequest("/sessions/s1/actions", { method: "POST", body: "{}" }, 5000, { llm: true });
      clearTimeout(timer);
    } finally {
      delete globalThis.fetch;
    }
    assert.equal(seenHeaders.get("X-Base-Url"), "http://localhost:11434/v1");
    assert.equal(seenHeaders.get("X-Model"), "llama3");
    assert.equal(seenHeaders.get("X-Provider"), "local");
  });
});

describe("HTTP-invalid char sanitization", () => {
  it("settingsHeaders trims values and skips ones that are empty after sanitizing", () => {
    const h = settingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "local", model: "  llama3\n", apiKey: "sk-\x00key", baseUrl: "\r\n" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    });
    assert.deepEqual(h, { "X-Provider": "local", "X-API-Key": "sk-key", "X-Model": "llama3" });
  });

  it("loadSettings trims stored text fields", () => {
    store.set("open-tavern-settings", JSON.stringify({
      version: 2, theme: "dark",
      text: { provider: "local", model: "  llama3  ", apiKey: "  sk-key  ", baseUrl: "  http://localhost:11434/v1  " },
      image: { provider: "off", model: "  ", apiKey: "  ", baseUrl: "  " },
    }));
    const s = loadSettings();
    assert.equal(s.text.model, "llama3");
    assert.equal(s.text.apiKey, "sk-key");
    assert.equal(s.text.baseUrl, "http://localhost:11434/v1");
    assert.equal(s.image.model, "");
    assert.equal(s.image.apiKey, "");
  });
});
