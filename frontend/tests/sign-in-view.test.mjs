/* global setImmediate */
import assert from "node:assert/strict";
import { after, beforeEach, it } from "node:test";
import react from "@vitejs/plugin-react";
import { createServer } from "vite";

// Hook-stub seam (same pattern as tests/auth-lifecycle.test.mjs): the test
// drives SignInView's own state directly, so mode switches, submits and the
// duplicate-submit guard run for real without a browser.
const hooks = [];
let cursor = 0;
globalThis.signInHooks = {
  useState(initial) {
    const i = cursor++;
    if (!(i in hooks)) hooks[i] = typeof initial === "function" ? initial() : initial;
    return [hooks[i], (value) => { hooks[i] = typeof value === "function" ? value(hooks[i]) : value; }];
  },
};
const api = { login: [], register: [], authenticated: [], loginResult: null, loginError: null, loginPromise: null };
globalThis.signInApi = {
  loginAccount: (username, password) => {
    api.login.push([username, password]);
    if (api.loginPromise) return api.loginPromise;
    return api.loginError ? Promise.reject(api.loginError) : Promise.resolve(api.loginResult);
  },
  registerAccount: (username, password) => {
    api.register.push([username, password]);
    return Promise.resolve(api.loginResult);
  },
};

const stubReact = "\0sign-in-stub-react";
const stubAuth = "\0sign-in-stub-auth";
const server = await createServer({
  configFile: false,
  logLevel: "silent",
  server: { middlewareMode: true },
  appType: "custom",
  plugins: [{
    name: "sign-in-stubs",
    enforce: "pre",
    resolveId(id) {
      if (id === "./__stub-react__") return stubReact;
      if (id === "./__stub-auth__") return stubAuth;
    },
    transform(code, id) {
      if (!id.endsWith("/src/components/SignInView.tsx")) return;
      return code
        .replace(/from "react";/, 'from "./__stub-react__";')
        .replace(/from "\.\.\/api\/auth";/, 'from "./__stub-auth__";');
    },
    load(id) {
      if (id === stubReact) return "export const { useState } = globalThis.signInHooks;";
      if (id === stubAuth) return "export const { loginAccount, registerAccount } = globalThis.signInApi;";
    },
  }, react()],
});
after(() => server.close());

const { default: SignInView } = await server.ssrLoadModule("/src/components/SignInView.tsx");

const tick = () => new Promise((resolve) => setImmediate(resolve));
function render(props = {}) {
  cursor = 0;
  return SignInView({ onAuthenticated: (result) => api.authenticated.push(result), ...props });
}
function nodes(node, predicate, result = []) {
  if (Array.isArray(node)) node.forEach((child) => nodes(child, predicate, result));
  else if (node && typeof node === "object" && node.props) {
    if (predicate(node)) result.push(node);
    nodes(node.props.children, predicate, result);
  }
  return result;
}
const texts = (node, result = []) => {
  if (typeof node === "string") result.push(node);
  else if (Array.isArray(node)) node.forEach((child) => texts(child, result));
  else if (node && typeof node === "object" && node.props) texts(node.props.children, result);
  return result;
};
const one = (tree, type, extra = () => true) => {
  const found = nodes(tree, (node) => node.type === type && extra(node));
  assert.equal(found.length, 1, `expected exactly one <${type}> matching`);
  return found[0];
};
const submitButton = (tree) => one(tree, "button", (node) => node.props.type === "submit");
const switchButton = (tree) => one(tree, "button", (node) => node.props.type === "button" && typeof node.props.onClick === "function");
const field = (tree, name) => one(tree, "input", (node) => node.props.name === name);
const fill = (tree, name, value) => field(tree, name).props.onChange({ target: { value } });
const submit = async (tree) => {
  await one(tree, "form").props.onSubmit({ preventDefault() {} });
  await tick();
};

beforeEach(() => {
  hooks.length = 0;
  api.login = [];
  api.register = [];
  api.authenticated = [];
  api.loginResult = { token: "tok-1", user: { id: "7", username: "aria" } };
  api.loginError = null;
  api.loginPromise = null;
});

it("opens on the branded sign-in heading with a primary submit and secondary account switch", () => {
  const tree = render();
  assert.equal(one(tree, "h2").props.children, "Sign in to Open Tavern");
  const submitBtn = submitButton(tree);
  assert.match(submitBtn.props.className ?? "", /primary/);
  assert.equal(submitBtn.props.children, "Sign in");
  const switchBtn = switchButton(tree);
  assert.match(switchBtn.props.className ?? "", /secondary/);
  assert.equal(switchBtn.props.children, "Create an account");
});

it("keeps labeled credential fields with autocomplete and sign-in minimum length", () => {
  const tree = render();
  const username = field(tree, "username");
  assert.equal(username.props.type, "text");
  assert.equal(username.props.autoComplete, "username");
  assert.equal(username.props.required, true);
  const label = one(tree, "label", (node) => node.props.htmlFor === username.props.id);
  assert.equal(label.props.children, "Username");
  const password = field(tree, "password");
  assert.equal(password.props.type, "password");
  assert.equal(password.props.autoComplete, "current-password");
  assert.equal(password.props.minLength, 1);
  assert.equal(password.props.required, true);
  assert.equal(one(tree, "label", (node) => node.props.htmlFor === password.props.id).props.children, "Password");
});

it("announces the gate notice as status and the credential error as alert", () => {
  const tree = render({ notice: "Your session expired. Sign in again.", error: "invalid username or password" });
  assert.match(one(tree, "p", (node) => node.props.role === "status").props.children, /session expired/i);
  assert.match(one(tree, "p", (node) => node.props.role === "alert").props.children, /invalid username or password/);
});

it("keeps the no-recovery warning on the form", () => {
  const tree = render();
  assert.match(texts(tree).join(" "), /recovery|reset/i);
});

it("switching to registration changes the heading, actions and password semantics", async () => {
  let tree = render();
  fill(tree, "password", "hunter2hunter2");
  tree = render();
  assert.equal(field(tree, "password").props.value, "hunter2hunter2");
  switchButton(tree).props.onClick();
  tree = render();
  assert.equal(one(tree, "h2").props.children, "Create an Open Tavern account");
  assert.equal(submitButton(tree).props.children, "Create account");
  assert.equal(switchButton(tree).props.children, "Sign in instead");
  const password = field(tree, "password");
  assert.equal(password.props.autoComplete, "new-password");
  assert.equal(password.props.minLength, 8);
  assert.equal(password.props.value, "");
});

it("register submit calls registerAccount with the typed credentials and reports the result", async () => {
  let tree = render();
  switchButton(tree).props.onClick();
  tree = render();
  fill(tree, "username", "aria");
  fill(tree, "password", "hunter2hunter2");
  tree = render();
  await submit(tree);
  assert.deepEqual(api.register, [["aria", "hunter2hunter2"]]);
  assert.deepEqual(api.login, []);
  assert.deepEqual(api.authenticated, [api.loginResult]);
});

it("sign-in submit calls loginAccount and shows a failure as an alert, then allows retry", async () => {
  api.loginError = new Error("invalid username or password");
  let tree = render();
  fill(tree, "username", "aria");
  fill(tree, "password", "wrong-password");
  tree = render();
  await submit(tree);
  assert.deepEqual(api.login, [["aria", "wrong-password"]]);
  assert.deepEqual(api.authenticated, []);
  tree = render();
  assert.match(one(tree, "p", (node) => node.props.role === "alert").props.children, /invalid username or password/);
  assert.equal(submitButton(tree).props.disabled, false);
  assert.equal(submitButton(tree).props.children, "Sign in");
});

it("pending submit disables the form, shows pending state and ignores a second submit", async () => {
  api.loginPromise = new Promise(() => {});
  let tree = render();
  fill(tree, "username", "aria");
  fill(tree, "password", "any-password");
  tree = render();
  // Fire without awaiting: the stubbed login stays pending, exactly like a
  // slow real request; the guard must hold until it settles.
  one(tree, "form").props.onSubmit({ preventDefault() {} });
  await tick();
  tree = render();
  assert.equal(submitButton(tree).props.disabled, true);
  assert.equal(submitButton(tree).props.children, "One moment…");
  assert.equal(field(tree, "username").props.disabled, true);
  assert.equal(field(tree, "password").props.disabled, true);
  // A second submit on the re-rendered (disabled) tree must not reach the API.
  await submit(tree);
  assert.deepEqual(api.login, [["aria", "any-password"]]);
});