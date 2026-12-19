/* global Headers, Response */
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

// Stub browser storage before importing the modules (settings.ts reads at import time).
const lsStore = new Map();
const ssStore = new Map();
function storageStub(store) {
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => store.clear(),
    get length() { return store.size; },
    key: (i) => [...store.keys()][i] ?? null,
  };
}
globalThis.localStorage = storageStub(lsStore);
globalThis.sessionStorage = storageStub(ssStore);

const session = await import("../src/auth-session.ts");
const { request, setUnauthorizedHandler } = await import("../src/api/http.ts");
const authApi = await import("../src/api/auth.ts");
const sync = await import("../src/api/sync.ts");
const { DEFAULT_SETTINGS } = await import("../src/api/settings.ts");

let fetchCalls;
let fetchImpl;
function stubFetch(handler) {
  fetchCalls = [];
  fetchImpl = async (url, init) => {
    const call = { url: String(url), init };
    fetchCalls.push(call);
    return handler ? handler(call) : new Response("[]", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  globalThis.fetch = fetchImpl;
}

beforeEach(() => {
  lsStore.clear();
  ssStore.clear();
  session.clearStoredToken();
  setUnauthorizedHandler(null);
});

describe("auth-session token store", () => {
  it("reads null with no stored token and never touches localStorage", () => {
    assert.equal(session.getStoredToken(), null);
    assert.equal(lsStore.size, 0);
  });

  it("stores the opaque token in sessionStorage only", () => {
    session.storeToken("tok-abc");
    assert.equal(session.getStoredToken(), "tok-abc");
    assert.equal(ssStore.get("open-tavern-token"), "tok-abc");
    assert.equal(lsStore.size, 0, "token must not leak into localStorage");
  });

  it("clears the token on clearStoredToken", () => {
    session.storeToken("tok-abc");
    session.clearStoredToken();
    assert.equal(session.getStoredToken(), null);
    assert.equal(ssStore.has("open-tavern-token"), false);
  });

  it("does not revive an old storage token when a write or removal is denied", () => {
    ssStore.set("open-tavern-token", "old");
    const storage = globalThis.sessionStorage;
    globalThis.sessionStorage = { ...storage, setItem() { throw new Error("denied"); }, removeItem() { throw new Error("denied"); } };
    try {
      session.storeToken("new");
      assert.equal(session.getStoredToken(), "new");
      session.clearStoredToken();
      assert.equal(session.getStoredToken(), null);
    } finally {
      globalThis.sessionStorage = storage;
    }
  });

  it("bumps the auth epoch on store and clear so stale completions can be dropped", () => {
    const before = session.getAuthEpoch();
    session.storeToken("tok-1");
    assert.ok(session.getAuthEpoch() > before);
    const mid = session.getAuthEpoch();
    session.clearStoredToken();
    assert.ok(session.getAuthEpoch() > mid);
  });

  it("authHeaders is empty without a token and Bearer with one", () => {
    assert.deepEqual(session.authHeaders(), {});
    session.storeToken("tok-xyz");
    assert.deepEqual(session.authHeaders(), { Authorization: "Bearer tok-xyz" });
  });
});

describe("http auth plumbing", () => {
  it("attaches the Bearer header to buffered requests when a token is stored", async () => {
    stubFetch();
    session.storeToken("tok-1");
    await request("/sessions");
    const headers = new Headers(fetchCalls[0].init.headers);
    assert.equal(headers.get("authorization"), "Bearer tok-1");
  });

  it("sends no authorization header when signed out", async () => {
    stubFetch();
    await request("/settings");
    const headers = new Headers(fetchCalls[0].init.headers);
    assert.equal(headers.get("authorization"), null);
  });

  it("invokes the unauthorized handler once on a 401 for a current-token game request", async () => {
    stubFetch(() => new Response(null, { status: 401 }));
    session.storeToken("tok-1");
    let notified = 0;
    setUnauthorizedHandler(() => { notified += 1; });
    await assert.rejects(request("/sessions"), (err) => err.status === 401);
    assert.equal(notified, 1);
  });

  it("does not notify on 401 from /auth endpoints (login failure is a form error)", async () => {
    stubFetch(() => new Response(null, { status: 401 }));
    session.storeToken("tok-1");
    let notified = 0;
    setUnauthorizedHandler(() => { notified += 1; });
    await assert.rejects(request("/auth/login", { method: "POST" }));
    assert.equal(notified, 0);
  });

  it("does not notify on a stale 401 after the stored token changed mid-flight", async () => {
    let resolveFetch;
    globalThis.fetch = () => new Promise((resolve) => { resolveFetch = resolve; });
    session.storeToken("tok-old");
    let notified = 0;
    setUnauthorizedHandler(() => { notified += 1; });
    const pending = request("/sessions");
    // Account switch completes while the old request is in flight.
    session.storeToken("tok-new");
    resolveFetch(new Response(null, { status: 401 }));
    await assert.rejects(pending);
    assert.equal(notified, 0);
  });

  it("does not notify on 401 when no token was sent", async () => {
    stubFetch(() => new Response(null, { status: 401 }));
    let notified = 0;
    setUnauthorizedHandler(() => { notified += 1; });
    await assert.rejects(request("/sessions"));
    assert.equal(notified, 0);
  });

  it("does not expire the current account for a 401 on an explicitly old token", async () => {
    stubFetch(() => new Response(null, { status: 401 }));
    session.storeToken("tok-new");
    let notified = 0;
    setUnauthorizedHandler(() => { notified += 1; });
    await assert.rejects(request("/settings", { headers: { Authorization: "Bearer tok-old" } }));
    assert.equal(notified, 0);
  });

  it("rejects a successful response from an earlier account", async () => {
    let resolveFetch;
    globalThis.fetch = () => new Promise((resolve) => { resolveFetch = resolve; });
    session.storeToken("tok-old");
    const pending = request("/sessions");
    session.storeToken("tok-new");
    resolveFetch(new Response("[]", { status: 200 }));
    await assert.rejects(pending, /Session changed/);
  });
});

describe("api/auth client", () => {
  it("registers and returns token + user", async () => {
    stubFetch(() => new Response(JSON.stringify({ token: "tok-r", user: { id: "7", username: "aria" } }), {
      status: 201,
      headers: { "Content-Type": "application/json" },
    }));
    const result = await authApi.registerAccount("aria", "password1");
    assert.equal(fetchCalls[0].url.endsWith("/auth/register"), true);
    assert.deepEqual(JSON.parse(fetchCalls[0].init.body), { username: "aria", password: "password1" });
    assert.deepEqual(result, { token: "tok-r", user: { id: "7", username: "aria" } });
  });

  it("logs in against /auth/login", async () => {
    stubFetch(() => new Response(JSON.stringify({ token: "tok-l", user: { id: "7", username: "aria" } }), {
      headers: { "Content-Type": "application/json" },
    }));
    const result = await authApi.loginAccount("aria", "password1");
    assert.equal(fetchCalls[0].url.endsWith("/auth/login"), true);
    assert.equal(result.token, "tok-l");
  });

  it("fetches the current user from /auth/me", async () => {
    stubFetch(() => new Response(JSON.stringify({ id: "7", username: "aria" }), {
      headers: { "Content-Type": "application/json" },
    }));
    session.storeToken("tok-1");
    const user = await authApi.fetchMe();
    assert.equal(fetchCalls[0].url.endsWith("/auth/me"), true);
    assert.equal(new Headers(fetchCalls[0].init.headers).get("authorization"), "Bearer tok-1");
    assert.deepEqual(user, { id: "7", username: "aria" });
  });

  it("revokes via /auth/logout with the given token", async () => {
    stubFetch(() => new Response(JSON.stringify({ ok: true }), {
      headers: { "Content-Type": "application/json" },
    }));
    await authApi.logoutAccount("tok-1");
    assert.equal(fetchCalls[0].init.method, "POST");
    assert.equal(fetchCalls[0].url.endsWith("/auth/logout"), true);
    assert.equal(new Headers(fetchCalls[0].init.headers).get("authorization"), "Bearer tok-1");
  });
});

describe("settings sync", () => {
  it("GETs /settings for restoration", async () => {
    const server = {
      theme: "tavern",
      text: { provider: "openai", model: "gpt-x", baseUrl: "" },
      image: { provider: "off", model: "", baseUrl: "" },
    };
    stubFetch(() => new Response(JSON.stringify(server), {
      headers: { "Content-Type": "application/json" },
    }));
    session.storeToken("tok-1");
    const restored = await sync.fetchAccountSettings();
    assert.equal(fetchCalls[0].url.endsWith("/settings"), true);
    assert.equal(new Headers(fetchCalls[0].init.headers).get("authorization"), "Bearer tok-1");
    assert.deepEqual(restored, server);
  });

  it("PUTs /settings with the whitelist only — never an API key", async () => {
    stubFetch(() => new Response(JSON.stringify({
      theme: "light",
      text: { provider: "openai", model: "gpt-x", baseUrl: "" },
      image: { provider: "off", model: "", baseUrl: "" },
    }), { headers: { "Content-Type": "application/json" } }));
    const draft = {
      ...DEFAULT_SETTINGS,
      theme: "light",
      text: { provider: "openai", model: "gpt-x", apiKey: "sk-secret", baseUrl: "" },
      image: { provider: "off", model: "", apiKey: "sk-img", baseUrl: "" },
    };
    await sync.pushAccountSettings(draft, "tok-1");
    assert.equal(fetchCalls[0].init.method, "PUT");
    assert.equal(fetchCalls[0].url.endsWith("/settings"), true);
    assert.equal(new Headers(fetchCalls[0].init.headers).get("authorization"), "Bearer tok-1");
    const body = JSON.parse(fetchCalls[0].init.body);
    assert.equal(JSON.stringify(body).includes("sk-secret"), false);
    assert.equal(JSON.stringify(body).includes("apiKey"), false);
    assert.deepEqual(body, {
      theme: "light",
      text: { provider: "openai", model: "gpt-x", baseUrl: "" },
      image: { provider: "off", model: "", baseUrl: "" },
    });
  });

  it("binds the PUT to the captured token even after the stored token changed", async () => {
    stubFetch(() => new Response(JSON.stringify({
      theme: "dark",
      text: { provider: "local", model: "", baseUrl: "" },
      image: { provider: "off", model: "", baseUrl: "" },
    }), { headers: { "Content-Type": "application/json" } }));
    session.storeToken("tok-new");
    await sync.pushAccountSettings(DEFAULT_SETTINGS, "tok-old");
    assert.equal(new Headers(fetchCalls[0].init.headers).get("authorization"), "Bearer tok-old");
  });

  it("merges server settings with per-account local keys", () => {
    const merged = sync.mergeAccountSettings(
      {
        theme: "tavern",
        text: { provider: "openai", model: "gpt-x", baseUrl: "" },
        image: { provider: "local", model: "flux", baseUrl: "http://h:8000/v1" },
      },
      { textApiKey: "sk-t", imageApiKey: "sk-i" },
    );
    assert.equal(merged.version, 2);
    assert.equal(merged.theme, "tavern");
    assert.equal(merged.text.apiKey, "sk-t");
    assert.equal(merged.image.apiKey, "sk-i");
    assert.equal(merged.image.model, "flux");
  });

  it("falls back to defaults for corrupt or missing server settings", () => {
    const merged = sync.mergeAccountSettings(
      { theme: "bogus", text: { provider: "bogus", model: 5, baseUrl: "x" }, image: null },
      { textApiKey: "", imageApiKey: "" },
    );
    assert.equal(merged.theme, "dark");
    assert.ok(["local", "openai", "openrouter"].includes(merged.text.provider));
    const fresh = sync.mergeAccountSettings(null, { textApiKey: "", imageApiKey: "" });
    assert.deepEqual(fresh, DEFAULT_SETTINGS);
  });

  it("scopes retained local keys per account and leaves legacy storage untouched", () => {
    lsStore.set("open-tavern-settings", JSON.stringify({ version: 2, theme: "arcane" }));
    assert.equal(sync.saveAccountKeys("acct-1", { textApiKey: "sk-a", imageApiKey: "sk-b" }), true);
    assert.equal(sync.saveAccountKeys("acct-2", { textApiKey: "sk-c", imageApiKey: "" }), true);
    assert.deepEqual(sync.loadAccountKeys("acct-1"), { textApiKey: "sk-a", imageApiKey: "sk-b" });
    assert.deepEqual(sync.loadAccountKeys("acct-2"), { textApiKey: "sk-c", imageApiKey: "" });
    assert.deepEqual(sync.loadAccountKeys("acct-3"), { textApiKey: "", imageApiKey: "" });
    // Legacy anonymous settings stay exactly as they were — no import, no clobber.
    assert.equal(lsStore.get("open-tavern-settings"), JSON.stringify({ version: 2, theme: "arcane" }));
    const scoped = [...lsStore.keys()].filter((k) => k !== "open-tavern-settings");
    assert.ok(scoped.every((k) => k.startsWith("open-tavern-account-keys:")), `unexpected keys: ${scoped}`);
  });

  it("loadAccountKeys never throws on corrupt storage", () => {
    lsStore.set("open-tavern-account-keys:acct-x", "{broken");
    assert.deepEqual(sync.loadAccountKeys("acct-x"), { textApiKey: "", imageApiKey: "" });
  });
});

describe("credential sync client", () => {
  it("GETs /settings/credentials with the captured bearer token", async () => {
    stubFetch(() => new Response(JSON.stringify({
      available: true,
      text: { saved: true },
      image: { saved: false },
    }), { headers: { "Content-Type": "application/json" } }));
    const status = await sync.getCredentialStatus("tok-1");
    assert.equal(fetchCalls[0].url.endsWith("/settings/credentials"), true);
    assert.equal(fetchCalls[0].init.method, undefined);
    assert.equal(new Headers(fetchCalls[0].init.headers).get("authorization"), "Bearer tok-1");
    assert.deepEqual(status, {
      available: true,
      text: { saved: true },
      image: { saved: false },
    });
  });

  it("PUTs /settings/credentials with the whitelist plus explicit credential ops", async () => {
    stubFetch(() => new Response(JSON.stringify({
      credentials: { text: { saved: true }, image: { saved: false } },
    }), { headers: { "Content-Type": "application/json" } }));
    const draft = {
      ...DEFAULT_SETTINGS,
      theme: "dark",
      text: { provider: "openai", model: "gpt-x", apiKey: "sk-new", baseUrl: "" },
    };
    const ops = sync.buildCredentialOps({
      textEdited: true,
      textKey: "sk-new",
      removeText: false,
      imageEdited: false,
      imageKey: "",
      removeImage: false,
    });
    const result = await sync.putCredentialSettings(
      "tok-1",
      sync.credentialSettingsBody(draft, ops),
    );
    assert.equal(fetchCalls[0].init.method, "PUT");
    assert.equal(fetchCalls[0].url.endsWith("/settings/credentials"), true);
    assert.equal(new Headers(fetchCalls[0].init.headers).get("authorization"), "Bearer tok-1");
    const body = JSON.parse(fetchCalls[0].init.body);
    assert.deepEqual(body.credentials, {
      text: { action: "set", apiKey: "sk-new" },
      image: { action: "keep" },
    });
    assert.deepEqual(body.text, { provider: "openai", model: "gpt-x", baseUrl: "" });
    assert.deepEqual(body.image, { provider: "off", model: "", baseUrl: "" });
    assert.deepEqual(result, { credentials: { text: { saved: true }, image: { saved: false } } });
  });

  it("keep and remove ops carry no apiKey field", () => {
    const ops = sync.buildCredentialOps({
      textEdited: false,
      textKey: "",
      removeText: true,
      imageEdited: false,
      imageKey: "",
      removeImage: false,
    });
    const body = sync.credentialSettingsBody(DEFAULT_SETTINGS, ops);
    assert.deepEqual(body.credentials.text, { action: "remove" });
    assert.equal("apiKey" in body.credentials.text, false);
    assert.deepEqual(body.credentials.image, { action: "keep" });
  });

  it("binds the credential PUT to the captured token even after the stored token changed", async () => {
    stubFetch(() => new Response("{}", { headers: { "Content-Type": "application/json" } }));
    session.storeToken("tok-new");
    await sync.putCredentialSettings("tok-old", {});
    assert.equal(new Headers(fetchCalls[0].init.headers).get("authorization"), "Bearer tok-old");
  });
});
