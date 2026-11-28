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
  text: { provider: "server", model: "", apiKey: "", baseUrl: "" },
  image: { provider: "off", model: "", apiKey: "" },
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

  it("migrates non-empty flat {apiKey, baseUrl, model} faithfully", () => {
    store.set("open-tavern-settings", JSON.stringify({ apiKey: "sk-flat", baseUrl: "http://localhost:11434/v1", model: "llama3" }));
    assert.deepEqual(loadSettings(), {
      version: 2,
      theme: "dark",
      text: { provider: "legacy", apiKey: "sk-flat", baseUrl: "http://localhost:11434/v1", model: "llama3" },
      image: { provider: "off", model: "", apiKey: "" },
    });
  });

  it("migrates flat with only some fields, preserving what exists", () => {
    store.set("open-tavern-settings", JSON.stringify({ apiKey: "sk-only" }));
    assert.deepEqual(loadSettings(), {
      version: 2,
      theme: "dark",
      text: { provider: "legacy", apiKey: "sk-only", baseUrl: "", model: "" },
      image: { provider: "off", model: "", apiKey: "" },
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
      image: { provider: "off", model: "m", apiKey: "k" },
    });
  });

  it("does not coerce unknown versions", () => {
    store.set("open-tavern-settings", JSON.stringify({ version: 99, theme: "light", text: { provider: "openai", model: "m", apiKey: "k" }, image: { provider: "openai", model: "i", apiKey: "ik" } }));
    assert.deepEqual(loadSettings(), DEFAULT_V2);
  });
});

describe("saveSettings", () => {
  it("round-trips V2 shape through localStorage", () => {
    const v2 = {
      version: 2,
      theme: "light",
      text: { provider: "openrouter", model: "m", apiKey: "sk-or", baseUrl: "" },
      image: { provider: "openai", model: "dall-e-3", apiKey: "sk-img" },
    };
    assert.equal(saveSettings(v2), true);
    assert.deepEqual(loadSettings(), v2);
    assert.deepEqual(settingsModule.cachedSettings, v2);
  });

  it("normalizes branch-specific credentials before persisting", () => {
    const input = {
      version: 2,
      theme: "dark",
      text: { provider: "server", model: "gpt-4o", apiKey: "sk-hidden", baseUrl: "http://localhost:11434/v1" },
      image: { provider: "off", model: "", apiKey: "" },
    };
    assert.equal(saveSettings(input), true);
    const stored = loadSettings();
    assert.equal(stored.text.apiKey, "");
    assert.equal(stored.text.baseUrl, "");
    assert.equal(stored.text.model, "gpt-4o");
    assert.deepEqual(settingsModule.cachedSettings, stored);
  });

  it("normalizes legacy provider: drops baseUrl for non-legacy and key for server", () => {
    const input = {
      version: 2,
      theme: "dark",
      text: { provider: "openai", model: "m", apiKey: "sk-openai", baseUrl: "http://ignored" },
      image: { provider: "off", model: "", apiKey: "" },
    };
    assert.equal(saveSettings(input), true);
    const stored = loadSettings();
    assert.equal(stored.text.baseUrl, "");
    assert.equal(stored.text.apiKey, "sk-openai");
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
  it("server provider: only X-Model, never key/base-url/provider", () => {
    const h = settingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "server", model: "gpt-4o", apiKey: "sk-browser", baseUrl: "http://localhost:11434/v1" },
      image: { provider: "off", model: "", apiKey: "" },
    });
    assert.deepEqual(h, { "X-Model": "gpt-4o" });
  });

  it("server provider with no model: no headers", () => {
    const h = settingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "server", model: "", apiKey: "sk-browser", baseUrl: "http://x" },
      image: { provider: "off", model: "", apiKey: "" },
    });
    assert.deepEqual(h, {});
  });

  it("openai provider: key + model + X-Provider, no base url", () => {
    const h = settingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "openai", model: "gpt-4o", apiKey: "sk-openai", baseUrl: "http://ignored" },
      image: { provider: "off", model: "", apiKey: "" },
    });
    assert.deepEqual(h, { "X-API-Key": "sk-openai", "X-Model": "gpt-4o", "X-Provider": "openai" });
  });

  it("openrouter provider: key + model + X-Provider", () => {
    const h = settingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "openrouter", model: "m", apiKey: "sk-or", baseUrl: "" },
      image: { provider: "off", model: "", apiKey: "" },
    });
    assert.deepEqual(h, { "X-API-Key": "sk-or", "X-Model": "m", "X-Provider": "openrouter" });
  });

  it("legacy provider: key + model + base url, no X-Provider", () => {
    const h = settingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "legacy", model: "llama3", apiKey: "sk-local", baseUrl: "http://localhost:11434/v1" },
      image: { provider: "off", model: "", apiKey: "" },
    });
    assert.deepEqual(h, { "X-API-Key": "sk-local", "X-Model": "llama3", "X-Base-Url": "http://localhost:11434/v1" });
  });

  it("omits empty values", () => {
    const h = settingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "legacy", model: "", apiKey: "", baseUrl: "" },
      image: { provider: "off", model: "", apiKey: "" },
    });
    assert.deepEqual(h, {});
  });
});

describe("http request scoping", () => {
  it("llm:true sends text-scoped headers; default sends none", async () => {
    saveSettings({
      version: 2, theme: "dark",
      text: { provider: "openai", model: "gpt-4o", apiKey: "sk-openai", baseUrl: "" },
      image: { provider: "off", model: "", apiKey: "" },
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
      text: { provider: "legacy", model: "llama3", apiKey: "", baseUrl: "http://localhost:11434/v1" },
      image: { provider: "off", model: "", apiKey: "" },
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
    assert.equal(seenHeaders.get("X-Provider"), null);
  });
});

describe("HTTP-invalid char sanitization", () => {
  it("settingsHeaders trims values and skips ones that are empty after sanitizing", () => {
    const h = settingsHeaders({
      version: 2, theme: "dark",
      text: { provider: "legacy", model: "  llama3\n", apiKey: "sk-\x00key", baseUrl: "\r\n" },
      image: { provider: "off", model: "", apiKey: "" },
    });
    assert.deepEqual(h, { "X-API-Key": "sk-key", "X-Model": "llama3" });
  });

  it("loadSettings trims stored text fields", () => {
    store.set("open-tavern-settings", JSON.stringify({
      version: 2, theme: "dark",
      text: { provider: "legacy", model: "  llama3  ", apiKey: "  sk-key  ", baseUrl: "  http://localhost:11434/v1  " },
      image: { provider: "off", model: "  ", apiKey: "  " },
    }));
    const s = loadSettings();
    assert.equal(s.text.model, "llama3");
    assert.equal(s.text.apiKey, "sk-key");
    assert.equal(s.text.baseUrl, "http://localhost:11434/v1");
    assert.equal(s.image.model, "");
    assert.equal(s.image.apiKey, "");
  });
});
