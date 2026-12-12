/* global localStorage, sessionStorage, setImmediate, URL */
import assert from "node:assert/strict";
import { after, beforeEach, it } from "node:test";
import react from "@vitejs/plugin-react";
import { createServer } from "vite";

const hooks = [];
let cursor = 0;
let effects = [];
let cleanups = [];
globalThis.authLifecycleHooks = {
  useState(initial) {
    const i = cursor++;
    if (!(i in hooks)) hooks[i] = typeof initial === "function" ? initial() : initial;
    return [hooks[i], (value) => { hooks[i] = typeof value === "function" ? value(hooks[i]) : value; }];
  },
  useRef(initial) { const i = cursor++; return hooks[i] ??= { current: initial }; },
  useEffect(fn) {
    const i = cursor++;
    if (!(i in hooks)) { hooks[i] = true; effects.push(fn); }
  },
  useCallback(fn) { return fn; },
};

const storage = () => {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear(),
  };
};
globalThis.sessionStorage = storage();
globalThis.localStorage = storage();
let settingsFetch;
let meFetch;
let logoutTokens;
let retired;
globalThis.caches = { delete: async () => { retired++; return true; } };
globalThis.authLifecycleApi = {
  fetchMe: () => meFetch(),
  logoutAccount: async (token) => { logoutTokens.push(token); },
  fetchAccountSettings: () => settingsFetch(),
  setUnauthorizedHandler: () => {},
};

const server = await createServer({
  configFile: false,
  logLevel: "silent",
  server: { middlewareMode: true },
  appType: "custom",
  plugins: [{
    name: "auth-lifecycle-stubs",
    enforce: "pre",
    resolveId(id, importer) {
      if (id === "./__lifecycle-react__") return "\0lifecycle-react";
      if (!importer?.endsWith("/src/AuthGate.tsx")) return;
      if (id === "./api/auth") return "\0lifecycle-auth";
      if (id === "./api/http") return "\0lifecycle-http";
      if (id === "./api/sync") return "\0lifecycle-sync";
      if (id === "./theme") return "\0lifecycle-theme";
      if (id === "./App" || id === "./components/SignInView") return "\0lifecycle-component";
      if (id === "./components/UpdateToast") return "\0lifecycle-update-toast";
    },
    transform(code, id) {
      if (id.endsWith("/src/AuthGate.tsx") || id.endsWith("/src/components/SettingsPanel.tsx")) {
        return code.replace(/from "react";/, 'from "./__lifecycle-react__";');
      }
    },
    load(id) {
      if (id === "\0lifecycle-react") return "export const { useState, useRef, useEffect, useCallback } = globalThis.authLifecycleHooks";
      if (id === "\0lifecycle-auth") return "export const { fetchMe, logoutAccount } = globalThis.authLifecycleApi";
      if (id === "\0lifecycle-http") return "export const { setUnauthorizedHandler } = globalThis.authLifecycleApi";
      if (id === "\0lifecycle-sync") return `export { loadAccountKeys, mergeAccountSettings } from ${JSON.stringify(new URL("../src/api/sync.ts", import.meta.url).pathname)}; export const fetchAccountSettings = globalThis.authLifecycleApi.fetchAccountSettings`;
      if (id === "\0lifecycle-theme") return "export const applyTheme = () => {}";
      if (id === "\0lifecycle-component") return "export default function Component() {}";
      if (id === "\0lifecycle-update-toast") return "export default function UpdateToast() { return null; }";
    },
  }, react()],
});
after(() => server.close());

const { default: AuthGate } = await server.ssrLoadModule("/src/AuthGate.tsx");
const { default: SettingsPanel } = await server.ssrLoadModule("/src/components/SettingsPanel.tsx");
const session = await server.ssrLoadModule("/src/auth-session.ts");
const { DEFAULT_SETTINGS } = await server.ssrLoadModule("/src/api/settings.ts");
const tick = () => new Promise((resolve) => setImmediate(resolve));
function render(component, props) {
  cursor = 0;
  const tree = component(props);
  const pending = effects;
  effects = [];
  for (const effect of pending) {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  }
  return tree;
}
function nodes(node, predicate, result = []) {
  if (Array.isArray(node)) node.forEach((child) => nodes(child, predicate, result));
  else if (node && typeof node === "object" && node.props) {
    if (predicate(node)) result.push(node);
    nodes(node.props.children, predicate, result);
  }
  return result;
}
const button = (tree, label) => nodes(tree, (node) => node.type === "button" && node.props.children === label)[0];
const toastCount = (tree) =>
  nodes(tree, (node) => typeof node.type === "function" && node.type.name === "UpdateToast").length;

beforeEach(() => {
  cleanups.forEach((cleanup) => cleanup());
  cleanups = [];
  hooks.length = 0;
  effects = [];
  sessionStorage.clear();
  localStorage.clear();
  session.clearStoredToken();
  logoutTokens = [];
  retired = 0;
  meFetch = async () => ({ id: "7", username: "aria" });
  settingsFetch = async () => ({ theme: "light", text: DEFAULT_SETTINGS.text, image: DEFAULT_SETTINGS.image });
});

it("failed settings restore stays gated and retry restores without a save", async () => {
  session.storeToken("tok");
  settingsFetch = async () => { throw new Error("offline"); };
  render(AuthGate);
  await tick();
  let tree = render(AuthGate);
  assert.ok(button(tree, "Retry"));
  assert.ok(button(tree, "Sign out"));
  assert.ok(retired > 0);
  settingsFetch = async () => ({ theme: "light", text: DEFAULT_SETTINGS.text, image: DEFAULT_SETTINGS.image });
  button(tree, "Retry").props.onClick();
  await tick();
  tree = render(AuthGate);
  assert.equal(tree.props.children[0].props.account.username, "aria");
  assert.equal(tree.props.children[0].props.initialSettings.theme, "light");
});

it("stale failed authentication cannot clear or replace a newer token", async () => {
  session.storeToken("old");
  let reject;
  meFetch = () => new Promise((_, fail) => { reject = fail; });
  render(AuthGate);
  await tick();
  session.storeToken("new");
  reject(Object.assign(new Error("expired"), { status: 401 }));
  await tick();
  assert.equal(session.getStoredToken(), "new");
  assert.equal(render(AuthGate).props.children[0].props.children.props.children.props.children, "Checking your session…");
});

it("sign out after failed restore revokes only the captured token", async () => {
  session.storeToken("old");
  meFetch = async () => { throw new Error("offline"); };
  render(AuthGate);
  await tick();
  button(render(AuthGate), "Sign out").props.onClick();
  assert.equal(session.getStoredToken(), null);
  assert.deepEqual(logoutTokens, ["old"]);
});

it("update toast renders while signed out", () => {
  assert.equal(toastCount(render(AuthGate)), 1);
});

it("update toast renders while the session check is in flight", () => {
  session.storeToken("tok");
  meFetch = () => new Promise(() => {});
  render(AuthGate);
  assert.equal(toastCount(render(AuthGate)), 1);
});

it("update toast renders on restore failure", async () => {
  session.storeToken("tok");
  meFetch = async () => { throw new Error("offline"); };
  render(AuthGate);
  await tick();
  assert.equal(toastCount(render(AuthGate)), 1);
});

it("update toast renders once signed in", async () => {
  session.storeToken("tok");
  render(AuthGate);
  await tick();
  assert.equal(toastCount(render(AuthGate)), 1);
});

it("theme-only save works with an unconfigured provider", async () => {
  let saved;
  const onSave = async (settings) => { saved = settings; return true; };
  let tree = render(SettingsPanel, { initial: DEFAULT_SETTINGS, onSave });
  const select = nodes(tree, (node) => node.type === "select" && node.props.id === "settings-theme")[0];
  select.props.onChange({ target: { value: "tavern" } });
  tree = render(SettingsPanel, { initial: DEFAULT_SETTINGS, onSave });
  const form = nodes(tree, (node) => node.type === "form")[0];
  await form.props.onSubmit({ preventDefault() {} });
  assert.equal(saved.theme, "tavern");
  assert.equal(saved.text.model, "");
});
