import assert from "node:assert/strict";
import { after, it } from "node:test";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createServer } from "vite";

// Stub browser storage before App/auth-session load: the settings-save paths
// read/write localStorage (account key store) and sessionStorage (token).
const wsStorage = () => {
  const values = new Map();
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: (key) => { values.delete(key); },
    clear: () => { values.clear(); },
  };
};
globalThis.localStorage = wsStorage();
globalThis.sessionStorage = wsStorage();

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
const failing = new Set();
let finishItem;
let sessionList = sessions;
globalThis.workspaceTestApi = {
  listSessions: async () => sessionList,
  getSession: (id) => {
    if (failing.has(id)) return Promise.reject(new Error(`load ${id} failed`));
    return new Promise((resolve) => pending.set(id, resolve));
  },
  equipItem: () => new Promise((resolve) => { finishItem = resolve; }),
  putCredentialSettings: async () => ({}),
  keyWrites: [],
};
function failSession(id) { failing.add(id); }
function clearFailures() { failing.clear(); }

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
      if (id === "./api/sync") return "\0workspace-sync";
      if (id === "./theme") return "\0workspace-theme";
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
      if (id === "\0workspace-theme") return "export const applyTheme = () => {};";
      if (id === "\0workspace-sync") return `
export const pushAccountSettings = async () => ({});
export const credentialSettingsBody = () => ({});
export const saveAccountKeys = (accountId, keys) => {
  globalThis.workspaceTestApi.keyWrites.push([accountId, keys]);
  return true;
};
export const putCredentialSettings = (...args) => globalThis.workspaceTestApi.putCredentialSettings(...args);
`;
      if (id.startsWith("\0workspace-component:")) {
        const name = id.split(":")[1];
        const named =
          name === "SavedTalesList"
            ? 'export const UNTITLED_TALE_LABEL = "Untitled tale";\n'
            : "";
        return `${named}export default function ${name}() {}`;
      }
    },
  }, react()],
});
after(() => server.close());
const { default: App, D20Mark } = await server.ssrLoadModule("/src/App.tsx");
// Real landing components, loaded directly (the stubs above only intercept
// App.tsx's own imports).
const { default: CreateTaleCard } = await server.ssrLoadModule(
  "/src/components/CreateTaleCard.tsx",
);
const { default: SavedTalesListReal } = await server.ssrLoadModule(
  "/src/components/SavedTalesList.tsx",
);

function render(props = {}) {
  cursor = 0;
  const tree = App(props);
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

function headerButton(tree) {
  return nodes(tree, (node) => node.type === "button" && node.props.id === "account-open-button")[0];
}

function current(tree, label) {
  const selected = nodes(nav(tree), (node) => node.props["aria-current"]);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].props.children, label);
}

function finish(id, character, dmStyle = null) {
  pending.get(id)({ meta: sessions.find((session) => session.id === id), character, state: null, messages: [{ role: "assistant", content: `Story ${id}` }], dm_style: dmStyle });
  pending.delete(id);
}

function errorNodes(tree) {
  return nodes(tree, (node) => node.type === "p" && node.props.className === "error");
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
  tree = render();
  assert.equal(headerButton(tree), undefined, "unauthenticated shell has no Account button");
  for (const label of ["Home", "+ New session", "Lantern", "Harbor"]) {
    assert.equal(button(tree, label).props.disabled, true, label);
  }
  component(tree, "WorldGenView").props.onBusyChange(false);
  tree = render();
  assert.equal(button(tree, "Harbor").props.disabled, false);
});

function sessionsGroup(tree) {
  const nav = nodes(tree, (node) => node.type === "nav")[0];
  return nodes(nav, (node) => node.type === "div" && node.props.role === "group")[0];
}

it("lists Home and Settings first, then an accessible Sessions group; Account appears only when signed in", () => {
  const tree = render();
  const nav = nodes(tree, (node) => node.type === "nav")[0];
  const primary = nodes(
    nav,
    (node) => node.type === "div" && node.props.className === "workspace-nav-primary",
  )[0];
  assert.ok(primary, "missing workspace-nav-primary wrapper");
  assert.deepEqual(
    nodes(primary, (node) => node.type === "button").map((item) => item.props.children),
    ["Home", "Settings"],
  );
  const group = sessionsGroup(tree);
  assert.ok(group, "missing sessions group");
  assert.equal(group.props["aria-labelledby"], "workspace-nav-sessions-label");
  const label = nodes(group, (node) => node.props.id === "workspace-nav-sessions-label")[0];
  assert.ok(label, "missing visible Sessions group label");
  assert.equal(label.props.children, "Sessions");
  const groupButtons = nodes(group, (node) => node.type === "button");
  assert.deepEqual(
    groupButtons.map((item) => item.props.children),
    ["+ New session", "Lantern", "Harbor"],
  );
  assert.equal(groupButtons[0].props.disabled, false);
});

it("opens the same Account destination from the header and sidebar and preserves the open session", async () => {
  let tree = render();
  button(tree, "Home").props.onClick();
  tree = render();
  await Promise.resolve();
  await Promise.resolve();
  tree = render();
  const account = { id: "account-a", username: "aria" };
  const onSignOut = () => { signedOuts += 1; };
  let signedOuts = 0;
  const renderSignedIn = () => render({ account, initialSettings: null, onSignOut });
  tree = renderSignedIn();
  assert.ok(headerButton(tree));
  current(tree, "Home");
  button(tree, "Lantern").props.onClick();
  tree = renderSignedIn();
  assert.equal(headerButton(tree).props.disabled, true, "header Account respects the load lock");
  finish("a", { name: "Briar", inventory: [] });
  await Promise.resolve();
  tree = renderSignedIn();
  assert.equal(component(tree, "Chat").props.entries[0].content, "Story a");

  headerButton(tree).props.onClick();
  tree = renderSignedIn();
  current(tree, "Account");
  const panel = nodes(tree, (node) => node.type === "section" && node.props.id === "workspace-panel-account")[0];
  assert.ok(panel, "missing Account panel");
  assert.equal(nodes(panel, (node) => node.type?.name === "AccountPanel")[0].props.username, "aria");
  assert.equal(signedOuts, 0, "opening Account must not sign out");
  assert.equal(button(tree, "Account").props["aria-current"], "page");

  button(tree, "Lantern").props.onClick();
  tree = renderSignedIn();
  current(tree, "Lantern");
  assert.equal(component(tree, "Chat").props.entries[0].content, "Story a");
  assert.equal(pending.has("a"), false, "Account must not reload an open session");

  button(tree, "Settings").props.onClick();
  tree = renderSignedIn();
  button(tree, "Account").props.onClick();
  tree = renderSignedIn();
  current(tree, "Account");
  button(tree, "Home").props.onClick();
  tree = renderSignedIn();
  current(tree, "Home");
  assert.equal(signedOuts, 0);
});

it("returns from Settings to the open session without reloading it", async () => {
  let tree = render();
  button(tree, "Lantern").props.onClick();
  finish("a", { name: "Briar", inventory: [] });
  await Promise.resolve();
  tree = render();
  current(tree, "Lantern");
  assert.equal(component(tree, "Chat").props.entries[0].content, "Story a");

  button(tree, "Settings").props.onClick();
  tree = render();
  current(tree, "Settings");

  button(tree, "Lantern").props.onClick();
  tree = render();
  current(tree, "Lantern");
  assert.equal(pending.has("a"), false, "returning must not refetch the open session");
  assert.equal(component(tree, "Chat").props.entries[0].content, "Story a");
});

it("exposes each saved session's full title on its truncated sidebar entry", async () => {
  render();
  await Promise.resolve();
  await Promise.resolve();
  const tree = render();
  for (const session of sessions) {
    assert.equal(
      button(tree, session.title).props.title,
      session.title,
      `${session.title} must carry its full title, not the world theme`,
    );
  }
});

it("keeps New session reachable in the group when no sessions are saved", async () => {
  sessionList = [];
  let tree = render();
  button(tree, "Home").props.onClick();
  await Promise.resolve();
  await Promise.resolve();
  tree = render();
  const group = sessionsGroup(tree);
  assert.deepEqual(
    nodes(group, (node) => node.type === "button").map((item) => item.props.children),
    ["+ New session"],
  );
  assert.equal(nodes(group, (node) => node.type === "button")[0].props.disabled, false);
  sessionList = sessions;
  tree = render();
  button(tree, "Home").props.onClick();
  await Promise.resolve();
  await Promise.resolve();
});

it("keys session-scoped views by session id without remounting on Settings toggles", async () => {
  let tree = render();
  button(tree, "Lantern").props.onClick();
  finish("a", { name: "Briar", inventory: [] });
  await Promise.resolve();
  tree = render();
  current(tree, "Lantern");
  assert.equal(component(tree, "Chat").key, "a");

  // Settings is a pure view switch: the key tracks the session, so the play
  // views stay mounted (no remount, no lost scroll/draft) across the toggle.
  button(tree, "Settings").props.onClick();
  tree = render();
  current(tree, "Settings");
  button(tree, "Lantern").props.onClick();
  tree = render();
  current(tree, "Lantern");
  assert.equal(component(tree, "Chat").key, "a");

  component(tree, "PlayTabs").props.onChange("dm-style");
  tree = render();
  assert.equal(component(tree, "DmStylePanel").key, "a");

  // A direct sidebar switch into a character-less session remounts the setup
  // view for the new session and drops the previous session's play views.
  button(tree, "Harbor").props.onClick();
  finish("b", null);
  await Promise.resolve();
  tree = render();
  current(tree, "Harbor");
  assert.equal(component(tree, "CharacterCreationView").key, "b");
  assert.equal(component(tree, "Chat"), undefined);
  assert.equal(component(tree, "DmStylePanel"), undefined);

  button(tree, "Lantern").props.onClick();
  finish("a", { name: "Briar", inventory: [] });
  await Promise.resolve();
  tree = render();
  current(tree, "Lantern");
  assert.equal(component(tree, "Chat").key, "a");
});

it("drops a late DM style save callback when the session changed", async () => {
  let tree = render();
  button(tree, "Home").props.onClick();
  tree = render();
  button(tree, "Lantern").props.onClick();
  finish("a", { name: "Briar", inventory: [] }, { tone: "gritty", verbosity: "concise", custom_tone: "A" });
  await Promise.resolve();
  tree = render();
  current(tree, "Lantern");
  component(tree, "PlayTabs").props.onChange("dm-style");
  tree = render();
  const panel = component(tree, "DmStylePanel");
  assert.equal(panel.props.sessionId, "a");
  assert.equal(panel.props.value.custom_tone, "A");
  const late = panel.props.onChange;

  // The open session's own edits apply.
  late("a", { tone: "gritty", verbosity: "concise", custom_tone: "Edited" });
  tree = render();
  assert.equal(component(tree, "DmStylePanel").props.value.custom_tone, "Edited");

  // Switch to session "b": a late save callback from session "a" must not
  // overwrite the new session's style.
  button(tree, "Harbor").props.onClick();
  finish("b", { name: "Sailor", inventory: [] }, { tone: "classic", verbosity: "standard", custom_tone: "B" });
  await Promise.resolve();
  tree = render();
  current(tree, "Harbor");
  component(tree, "PlayTabs").props.onChange("dm-style");
  tree = render();
  assert.equal(component(tree, "DmStylePanel").props.sessionId, "b");
  late("a", { tone: "gritty", verbosity: "concise", custom_tone: "Stale overwrite" });
  tree = render();
  assert.equal(
    component(tree, "DmStylePanel").props.value.custom_tone,
    "B",
    "a late save for session a must not overwrite session b's style",
  );
  // The new session's own edits still apply.
  component(tree, "DmStylePanel").props.onChange("b", { tone: "classic", verbosity: "standard", custom_tone: "B2" });
  tree = render();
  assert.equal(component(tree, "DmStylePanel").props.value.custom_tone, "B2");
});

it("falls back to the shared untitled label for empty session titles", async () => {
  sessionList = [
    ...sessions,
    { id: "c", title: "", world_theme: "Marsh", character_name: null, updated_at: "2026-01-01" },
  ];
  let tree = render();
  button(tree, "Home").props.onClick();
  await Promise.resolve();
  await Promise.resolve();
  tree = render();
  const entry = button(tree, "Untitled tale");
  assert.equal(entry.props.title, "Untitled tale");
  sessionList = sessions;
  button(tree, "Home").props.onClick();
  await Promise.resolve();
  await Promise.resolve();
});

it("shows load failures on the character phase and non-campaign play tabs", async () => {
  failSession("a");
  let tree = render();
  button(tree, "Harbor").props.onClick();
  finish("b", null);
  await Promise.resolve();
  await Promise.resolve();
  tree = render();
  assert.ok(component(tree, "CharacterCreationView"));
  // A failed switch keeps the phase; the error must surface there, not only home.
  button(tree, "Lantern").props.onClick();
  await Promise.resolve();
  await Promise.resolve();
  tree = render();
  const characterErrors = errorNodes(tree);
  assert.equal(characterErrors.length, 1);
  assert.equal(characterErrors[0].props.children, "load a failed");

  clearFailures();
  button(tree, "Lantern").props.onClick();
  finish("a", { name: "Briar", inventory: [] });
  await Promise.resolve();
  await Promise.resolve();
  tree = render();
  current(tree, "Lantern");
  component(tree, "PlayTabs").props.onChange("inventory");
  tree = render();
  failSession("b");
  button(tree, "Harbor").props.onClick();
  await Promise.resolve();
  await Promise.resolve();
  tree = render();
  assert.equal(errorNodes(tree).length, 1, "non-campaign tab must show the load error");

  // The campaign tab carries the error inside Chat instead, so the play-level
  // copy is suppressed there to avoid showing it twice.
  component(tree, "PlayTabs").props.onChange("campaign");
  tree = render();
  assert.equal(errorNodes(tree).length, 0);
  clearFailures();
});

it("clears the load lock when Home or New session abandons a pending resume", async () => {
  let tree = render();
  button(tree, "Home").props.onClick();
  tree = render();
  button(tree, "Lantern").props.onClick();
  tree = render();
  assert.equal(button(tree, "Home").props.disabled, true);

  // Abandoning the pending load must clear the lock; the stale response is
  // dropped by the request guard instead of re-entering the session.
  button(tree, "Home").props.onClick();
  tree = render();
  assert.equal(button(tree, "Home").props.disabled, false);
  assert.equal(button(tree, "Lantern").props.disabled, false);
  finish("a", { name: "Briar", inventory: [] });
  await Promise.resolve();
  tree = render();
  current(tree, "Home");
  assert.ok(component(tree, "SavedTalesList"));

  button(tree, "Lantern").props.onClick();
  tree = render();
  assert.equal(button(tree, "+ New session").props.disabled, true);
  button(tree, "+ New session").props.onClick();
  tree = render();
  current(tree, "+ New session");
  assert.equal(button(tree, "Home").props.disabled, false);
  finish("a", { name: "Briar", inventory: [] });
  await Promise.resolve();
  tree = render();
  current(tree, "+ New session");
});

it("frames the landing hall with a landmark, display title and decorative d20", async () => {
  // The file's prior tests leave the app in worldgen; return Home first.
  let tree = render();
  button(tree, "Home").props.onClick();
  tree = render();
  await Promise.resolve();
  await Promise.resolve();
  tree = render();

  const header = nodes(tree, (node) => node.type === "header")[0];
  assert.ok(header, "missing header landmark");
  const brandMark = nodes(
    header,
    (node) => node.type?.name === "D20Mark" && node.props.className === "brand-mark",
  )[0];
  assert.ok(brandMark, "brand must carry the decorative d20 emblem");
  const brandSvg = D20Mark({ className: "brand-mark" });
  assert.equal(brandSvg.type, "svg");
  assert.equal(brandSvg.props["aria-hidden"], "true");

  // Workspace navigation survives the landing rework.
  assert.equal(
    nodes(
      tree,
      (node) => node.type === "nav" && node.props["aria-label"] === "Workspace",
    ).length,
    1,
  );

  const hall = nodes(
    tree,
    (node) => node.type === "section" && node.props.className === "campaign-hall",
  )[0];
  assert.ok(hall, "missing campaign hall landing section");
  assert.equal(hall.props["aria-labelledby"], "campaign-hall-heading");
  const title = nodes(
    hall,
    (node) => node.type === "h2" && node.props.id === "campaign-hall-heading",
  )[0];
  assert.ok(title, "missing campaign hall heading");
  assert.equal(title.props.children, "Campaign hall");
  const eyebrow = nodes(
    hall,
    (node) => node.type === "p" && node.props.className === "campaign-hall-eyebrow",
  )[0];
  assert.ok(eyebrow, "missing hero eyebrow");
  const heroD20 = nodes(
    hall,
    (node) =>
      node.type?.name === "D20Mark" &&
      node.props.className === "campaign-hall-d20",
  )[0];
  assert.ok(heroD20, "hero needs its decorative d20");
  assert.equal(D20Mark({ className: "campaign-hall-d20" }).props["aria-hidden"], "true");

  // Both tale flows stay inside the hall.
  assert.ok(component(hall, "CreateTaleCard"), "hall must keep the create CTA");
  assert.ok(component(hall, "SavedTalesList"), "hall must keep saved tales");
});

it("offers exactly one new-tale CTA wired to onCreate", () => {
  let created = 0;
  const tree = CreateTaleCard({ onCreate: () => { created += 1; } });
  const buttons = nodes(tree, (node) => node.type === "button");
  assert.equal(buttons.length, 1, "one clear new-tale CTA");
  const html = renderToString(tree);
  assert.match(html, /Create new tale/);
  assert.match(html, /tale-eyebrow/);
  buttons[0].props.onClick();
  assert.equal(created, 1);
});

it("marks each saved tale with a decorative gem so saved tales read distinctly", () => {
  const html = renderToString(
    createElement(SavedTalesListReal, {
      sessions: [
        {
          id: "a",
          title: "Lantern",
          world_theme: "Forest",
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
          character_name: null,
        },
      ],
      busy: false,
      error: null,
      currentId: null,
      onResume() {},
      onRename: async () => {},
      onDelete: async () => {},
      onRetry() {},
    }),
  );
  assert.equal((html.match(/tale-gem/g) ?? []).length, 1);
  assert.match(html, /Lantern/);
});

const credentialDraft = {
  version: 2,
  theme: "dark",
  text: { provider: "openai", model: "gpt-x", apiKey: "sk-new", baseUrl: "" },
  image: { provider: "local", model: "flux", apiKey: "sk-legacy-img", baseUrl: "http://localhost:8000/v1" },
};
const credentialOps = {
  text: { action: "set", apiKey: "sk-new" },
  image: { action: "keep" },
};
const syncAvailable = { available: true, text: { saved: true }, image: { saved: false } };

it("credential-aware save commits ops, then clears only the set slot's local copy", async () => {
  let resolvePut;
  globalThis.workspaceTestApi.putCredentialSettings = () => new Promise((resolve) => { resolvePut = resolve; });
  globalThis.workspaceTestApi.keyWrites = [];
  globalThis.sessionStorage.setItem("open-tavern-token", "tok-a");
  const props = {
    account: { id: "acct-a", username: "aria" },
    onSignOut: () => {},
    credentialStatus: syncAvailable,
  };
  let tree = render(props);
  const onSave = component(tree, "SettingsPanel").props.onSave;
  const pendingSave = onSave(credentialDraft, credentialOps);
  resolvePut({ credentials: { text: { saved: true }, image: { saved: false } } });
  assert.equal(await pendingSave, true);
  assert.deepEqual(
    globalThis.workspaceTestApi.keyWrites.at(-1),
    ["acct-a", { textApiKey: "", imageApiKey: "sk-legacy-img" }],
    "the set slot's local copy is cleared only after success; the keep slot stays",
  );
  tree = render(props);
  assert.equal(component(tree, "SettingsPanel").props.initial.text.apiKey, "");
});

it("failed credential save keeps local key copies untouched and reports failure", async () => {
  globalThis.workspaceTestApi.putCredentialSettings = async () => { throw new Error("offline"); };
  globalThis.workspaceTestApi.keyWrites = [];
  globalThis.sessionStorage.setItem("open-tavern-token", "tok-a");
  const props = {
    account: { id: "acct-a", username: "aria" },
    onSignOut: () => {},
    credentialStatus: { available: true, text: { saved: false }, image: { saved: false } },
  };
  const tree = render(props);
  const onSave = component(tree, "SettingsPanel").props.onSave;
  const ok = await onSave(credentialDraft, credentialOps);
  assert.equal(ok, false);
  assert.deepEqual(globalThis.workspaceTestApi.keyWrites, [], "no local key writes on failure");
});

it("a late account-A credential save cannot apply after an account switch", async () => {
  let resolvePut;
  globalThis.workspaceTestApi.putCredentialSettings = () => new Promise((resolve) => { resolvePut = resolve; });
  globalThis.workspaceTestApi.keyWrites = [];
  globalThis.sessionStorage.setItem("open-tavern-token", "tok-a");
  const props = {
    account: { id: "acct-a", username: "aria" },
    onSignOut: () => {},
    credentialStatus: syncAvailable,
  };
  const tree = render(props);
  const onSave = component(tree, "SettingsPanel").props.onSave;
  const pendingSave = onSave(credentialDraft, credentialOps);
  // Account B signs in while A's save is in flight.
  globalThis.sessionStorage.setItem("open-tavern-token", "tok-b");
  resolvePut({ credentials: { text: { saved: true }, image: { saved: false } } });
  assert.equal(await pendingSave, false, "the late result is dropped, not reported as saved");
  assert.deepEqual(
    globalThis.workspaceTestApi.keyWrites,
    [],
    "account B's key store must not receive account A's save",
  );
});
