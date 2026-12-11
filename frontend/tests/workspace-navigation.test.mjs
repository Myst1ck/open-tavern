import assert from "node:assert/strict";
import { after, it } from "node:test";
import react from "@vitejs/plugin-react";
import { createServer } from "vite";

// Drive App's real handlers with deterministic hook state and deferred API calls.
const hooks = [];
let cursor = 0;
let effects = [];
globalThis.workspaceTestHooks = {
  useState(initial) {
    const index = cursor++;
    if (!(index in hooks)) hooks[index] = typeof initial === "function" ? initial() : initial;
    return [hooks[index], (value) => {
      hooks[index] = typeof value === "function" ? value(hooks[index]) : value;
    }];
  },
  useRef(initial) {
    const index = cursor++;
    return hooks[index] ??= { current: initial };
  },
  useEffect(fn) {
    const index = cursor++;
    if (!(index in hooks)) {
      hooks[index] = true;
      effects.push(fn);
    }
  },
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
};

const sessions = [
  { id: "a", title: "Lantern", world_theme: "Forest", character_name: "Briar", updated_at: "2026-01-01" },
  { id: "b", title: "Harbor", world_theme: "Sea", character_name: null, updated_at: "2026-01-01" },
];
const pending = new Map();
let finishItem;
globalThis.workspaceTestApi = {
  listSessions: async () => sessions,
  getSession: (id) => new Promise((resolve) => pending.set(id, resolve)),
  equipItem: () => new Promise((resolve) => { finishItem = resolve; }),
};

const server = await createServer({
  configFile: false,
  logLevel: "silent",
  server: { middlewareMode: true },
  appType: "custom",
  plugins: [{
    name: "workspace-test-stubs",
    enforce: "pre",
    resolveId(id, importer) {
      if (!importer?.endsWith("/src/App.tsx")) return;
      if (id === "./__workspace-react__") return "\0workspace-react";
      if (id === "./api/sessions") return "\0workspace-sessions";
      if (id === "./api/items") return "\0workspace-items";
      if (id === "./useTurnStream") return "\0workspace-turn";
      if (id.startsWith("./components/")) return `\0workspace-component:${id.split("/").at(-1)}`;
    },
    transform(code, id) {
      if (id.endsWith("/src/App.tsx")) return code.replace(/from "react";/, 'from "./__workspace-react__";');
    },
    load(id) {
      if (id === "\0workspace-react") return "export const { useState, useRef, useEffect, useMemo, useCallback } = globalThis.workspaceTestHooks";
      if (id === "\0workspace-sessions") return "export const { listSessions, getSession } = globalThis.workspaceTestApi; export const createSession = () => {}, deleteSession = () => {}, getState = () => {}, renameSession = () => {}";
      if (id === "\0workspace-items") return "export const { equipItem } = globalThis.workspaceTestApi; export const deleteItem = () => {}, unequipItem = () => {}, useItem = () => {}";
      if (id === "\0workspace-turn") return "export const useTurnStream = () => ({ reset() {}, send() {} })";
      if (id.startsWith("\0workspace-component:")) return `export default function ${id.split(":")[1]}() {}`;
    },
  }, react()],
});
after(() => server.close());
const { default: App } = await server.ssrLoadModule("/src/App.tsx");

function render() {
  cursor = 0;
  const tree = App();
  const scheduled = effects;
  effects = [];
  scheduled.forEach((effect) => effect());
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

function component(tree, name) {
  return nodes(tree, (node) => node.type?.name === name)[0];
}

function nav(tree) {
  return nodes(tree, (node) => node.type === "nav" && node.props["aria-label"] === "Workspace")[0];
}

function button(tree, label) {
  const result = nodes(nav(tree), (node) => node.type === "button" && node.props.children === label)[0];
  assert.ok(result, `missing sidebar button ${label}`);
  return result;
}

function current(tree, label) {
  const selected = nodes(nav(tree), (node) => node.props["aria-current"]);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].props.children, label);
}

function finish(id, character) {
  pending.get(id)({ meta: sessions.find((session) => session.id === id), character, state: null, messages: [{ role: "assistant", content: `Story ${id}` }], dm_style: null });
  pending.delete(id);
}

it("keeps real session rows in the sidebar across destinations and resumes the selected tale", async () => {
  render();
  await Promise.resolve();
  await Promise.resolve();
  let tree = render();
  current(tree, "Home");
  assert.ok(component(tree, "SavedTalesList"));
  assert.ok(component(tree, "CreateTaleCard"));
  button(tree, "Lantern");
  button(tree, "Harbor");

  button(tree, "Settings").props.onClick();
  tree = render();
  current(tree, "Settings");
  button(tree, "Harbor").props.onClick();
  tree = render();
  assert.equal(button(tree, "Home").props.disabled, true);
  assert.equal(button(tree, "Lantern").props.disabled, true);
  finish("b", null);
  await Promise.resolve();
  tree = render();
  current(tree, "Harbor");
  assert.equal(component(tree, "CharacterCreationView").props.sessionId, "b");
  button(tree, "Lantern").props.onClick();
  finish("a", { name: "Briar", inventory: [] });
  await Promise.resolve();
  tree = render();
  current(tree, "Lantern");
  assert.equal(component(tree, "Chat").props.entries[0].content, "Story a");

  component(tree, "PlayTabs").props.onChange("inventory");
  tree = render();
  const item = { id: "item-a" };
  component(tree, "InventoryPanel").props.onItemClick(item);
  tree = render();
  const itemAction = component(tree, "ItemModal").props.onEquip(item);
  tree = render();
  assert.equal(button(tree, "Harbor").props.disabled, true);
  assert.equal(nodes(tree, (node) => node.props["aria-label"] === "Back to tales")[0].props.disabled, true);
  finishItem({ success: false, message: "Not equipped" });
  await itemAction;
  tree = render();
  button(tree, "Harbor").props.onClick();
  finish("b", { name: "Sailor", inventory: [] });
  await Promise.resolve();
  tree = render();
  assert.equal(component(tree, "ItemModal"), undefined);

  button(tree, "+ New session").props.onClick();
  tree = render();
  current(tree, "+ New session");
  assert.ok(component(tree, "WorldGenView"));
  button(tree, "Harbor");
  button(tree, "Home").props.onClick();
  tree = render();
  current(tree, "Home");
  assert.ok(component(tree, "SavedTalesList"));
});

it("guards sidebar navigation while setup is busy", () => {
  let tree = render();
  button(tree, "+ New session").props.onClick();
  tree = render();
  component(tree, "WorldGenView").props.onBusyChange(true);
  tree = render();
  assert.equal(button(tree, "Settings").props.disabled, false);
  for (const label of ["Home", "+ New session", "Lantern", "Harbor"]) {
    assert.equal(button(tree, label).props.disabled, true, label);
  }
  component(tree, "WorldGenView").props.onBusyChange(false);
  tree = render();
  assert.equal(button(tree, "Harbor").props.disabled, false);
});
