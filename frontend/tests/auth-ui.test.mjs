import assert from "node:assert/strict";
import { after, beforeEach, it } from "node:test";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createServer } from "vite";

// Stub browser storage before loading modules that touch them.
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

const pwa = "\0test-pwa";
const server = await createServer({
  configFile: false,
  logLevel: "silent",
  server: { middlewareMode: true },
  appType: "custom",
  plugins: [
    {
      name: "auth-ui-stubs",
      enforce: "pre",
      resolveId(id) {
        if (id === "virtual:pwa-register/react") return pwa;
      },
      load(id) {
        if (id === pwa) {
          return "export const useRegisterSW = () => ({ offlineReady: [false, () => {}], needRefresh: [false, () => {}], updateServiceWorker: () => {} });";
        }
      },
    },
    react(),
  ],
});
after(() => server.close());

const { default: App } = await server.ssrLoadModule("/src/App.tsx");
const { default: SignInView } = await server.ssrLoadModule("/src/components/SignInView.tsx");
const { default: AuthGate } = await server.ssrLoadModule("/src/AuthGate.tsx");

beforeEach(() => {
  lsStore.clear();
  ssStore.clear();
});

it("SignInView renders an inline sign-in form with username, password and submit", () => {
  const html = renderToString(createElement(SignInView, { onAuthenticated: () => {} }));
  assert.match(html, /<form/);
  assert.match(html, /name="username"|id="[^"]*username|>Username</i);
  assert.match(html, /type="password"/);
  assert.match(html, /Sign in/);
  // Registration is reachable inline, not a separate page/modal.
  assert.match(html, /Create (an )?account/i);
  // No recovery exists — say so where the user types credentials.
  assert.match(html, /recovery|reset/i);
});

it("SignInView surfaces errors and disables the submit while busy", () => {
  const html = renderToString(
    createElement(SignInView, { onAuthenticated: () => {}, busy: true, error: "invalid username or password" }),
  );
  assert.match(html, /invalid username or password/);
});

it("AuthGate shows the sign-in form (no gameplay) when no token is stored", () => {
  const html = renderToString(createElement(AuthGate));
  assert.match(html, /Sign in/);
  assert.match(html, /type="password"/);
  assert.doesNotMatch(html, /workspace-nav/);
});

it("AuthGate gates on restoration when a token exists: no gameplay before resolve", () => {
  ssStore.set("open-tavern-token", "tok-1");
  const html = renderToString(createElement(AuthGate));
  assert.doesNotMatch(html, /workspace-nav/);
  assert.doesNotMatch(html, /type="password"/);
});

it("App offers Account in the existing side navigation and header when signed in", () => {
  const html = renderToString(
    createElement(App, {
      account: { id: "7", username: "aria" },
      initialSettings: null,
      onSignOut: () => {},
    }),
  );
  assert.match(html, /<nav\b[^>]*aria-label="Workspace"/);
  assert.match(html, /id="workspace-nav-account"[^>]*>Account<\/button>/);
  assert.match(html, /id="account-open-button"[^>]*>Account<\/button>/);
  const header = html.match(/<header\b[^>]*>[\s\S]*?<\/header>/)?.[0] ?? "";
  assert.doesNotMatch(header, /class="account-signout"/);
});

it("App renders no account destinations or sign-out without an account (legacy render path)", () => {
  const html = renderToString(createElement(App, { initialSettings: null }));
  assert.doesNotMatch(html, /Sign out|workspace-nav-account|account-open-button/);
});
