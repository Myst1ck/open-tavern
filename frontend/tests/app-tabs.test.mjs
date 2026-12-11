import assert from "node:assert/strict";
import { URL } from "node:url";
import { readFile } from "node:fs/promises";
import { after, it } from "node:test";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createServer } from "vite";

const pwa = "\0test-pwa";
const main = "\0test-main";
const server = await createServer({
  configFile: false,
  logLevel: "silent",
  server: { middlewareMode: true },
  appType: "custom",
  plugins: [
    {
      name: "app-ssr-stubs",
      enforce: "pre",
      resolveId(id, importer) {
        if (id === "virtual:pwa-register/react") return pwa;
        if (id === "../main" && importer?.endsWith("/components/InstallButton.tsx")) return main;
      },
      load(id) {
        if (id === pwa) return "export const useRegisterSW = () => ({ offlineReady: [false, () => {}], needRefresh: [false, () => {}], updateServiceWorker: () => {} });";
        if (id === main) return "export const deferredPrompt = { current: null };";
      },
    },
    react(),
  ],
});
after(() => server.close());

const { default: App } = await server.ssrLoadModule("/src/App.tsx");
const { default: SavedTalesList } = await server.ssrLoadModule(
  "/src/components/SavedTalesList.tsx",
);
const html = renderToString(createElement(App));
const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");

const savedSessions = [
  {
    id: "session-lantern",
    title: "The Last Lantern",
    world_theme: "Lantern festivals",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
    character_name: "Briar",
  },
  {
    id: "session-harbor",
    title: "Harbor Watch",
    world_theme: "Stormy ports",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-03T00:00:00.000Z",
    character_name: null,
  },
];

function renderSavedTales(overrides = {}) {
  return renderToString(
    createElement(SavedTalesList, {
      sessions: savedSessions,
      busy: false,
      error: null,
      currentId: "session-lantern",
      onResume() {},
      onRename: async () => {},
      onDelete: async () => {},
      onRetry() {},
      ...overrides,
    }),
  );
}

function openingTag(id) {
  const tag = html.match(new RegExp(`<[^>]+\\bid="${id}"[^>]*>`));
  assert.ok(tag, `missing ${id}`);
  return tag[0];
}

function navItem(id) {
  const item = html.match(
    new RegExp(`<button[^>]*\\bid="workspace-nav-${id}"[^>]*>[\\s\\S]*?</button>`),
  );
  assert.ok(item, `missing workspace nav item ${id}`);
  return item[0];
}

it("renders the persistent header with brand and accent mark", () => {
  const header = html.slice(0, html.indexOf("</header>"));
  assert.match(header, /<h1>Open Tavern<\/h1>/);
  assert.match(header, /class="brand-mark"/);
});

it("renders workspace navigation with Home, New session, and Settings", () => {
  assert.match(html, /<nav class="workspace-nav" aria-label="Workspace"/);
  assert.match(navItem("home"), />Home<\/button>$/);
  assert.match(navItem("new-session"), />\+ New session<\/button>$/);
  assert.match(navItem("settings"), />Settings<\/button>$/);
});

it("marks exactly one current destination, Home by default", () => {
  const currents = html.match(/aria-current="page"/g) ?? [];
  assert.equal(currents.length, 1);
  assert.match(navItem("home"), /aria-current="page"/);
  assert.doesNotMatch(navItem("new-session"), /aria-current/);
  assert.doesNotMatch(navItem("settings"), /aria-current/);
});

it("keeps the main landmark as the workspace content region", () => {
  assert.match(html, /<main class="workspace-content"/);
});

it("keeps both real panels and their content mounted, hiding Settings by default", async () => {
  for (const id of ["home", "settings"]) {
    const panel = openingTag(`workspace-panel-${id}`);
    assert.match(panel, /<section/);
    assert.match(panel, new RegExp(`aria-labelledby="workspace-nav-${id}"`));
    assert.equal(panel.includes("workspace-hidden"), id === "settings");
    assert.doesNotMatch(panel, /\shidden(?:[\s=>]|$)/);
  }
  const home = html.slice(
    html.indexOf('id="workspace-panel-home"'),
    html.indexOf('id="workspace-panel-settings"'),
  );
  const settings = html.slice(html.indexOf('id="workspace-panel-settings"'));
  assert.match(home, /Create new tale/);
  assert.match(home, /Available sessions/);
  assert.match(settings, /Appearance/);
  assert.match(settings, /Text generation/);
  assert.match(css, /\.workspace-hidden\s*\{[^}]*display:\s*none\s*;/);
});

it("stacks the workspace navigation on narrow screens", () => {
  // Desktop: navigation is a vertical column beside the content.
  assert.match(css, /\.workspace-nav\s*\{[^}]*flex-direction:\s*column/);
  // Narrow screens: the two columns stack and the nav becomes a row.
  assert.match(
    css,
    /@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?\.workspace\s*\{[^}]*flex-direction:\s*column/,
  );
  assert.match(
    css,
    /@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?\.workspace-nav\s*\{[^}]*flex-direction:\s*row/,
  );
});

it("renders saved tales as compact cards with real title, theme, and character", () => {
  const tales = renderSavedTales();
  assert.match(tales, /<h2[^>]*>Available sessions<\/h2>/);
  assert.match(tales, /class="tale-card"/);
  assert.match(tales, /The Last Lantern/);
  assert.match(tales, /Lantern festivals/);
  assert.match(tales, /Briar/);
  assert.match(tales, /Harbor Watch/);
  assert.match(tales, /Stormy ports/);
  assert.match(tales, /No character yet/);
});

it("keeps resume, rename, and delete as sibling controls, not nested buttons", () => {
  const tales = renderSavedTales();
  const cards = tales.match(/<li class="tale-card"[\s\S]*?<\/li>/g) ?? [];
  assert.equal(cards.length, 2);
  for (const card of cards) {
    const buttons = card.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
    assert.equal(buttons.length, 3);
    for (const button of buttons) {
      const inner = button
        .replace(/^<button[^>]*>/, "")
        .replace(/<\/button>$/, "");
      assert.doesNotMatch(inner, /<button/);
    }
    assert.match(card, />Resume<\/button>/);
    assert.match(card, />Rename<\/button>/);
    assert.match(card, />Delete<\/button>/);
  }
});

it("marks the current saved tale only and exposes its resume action", () => {
  const tales = renderSavedTales();
  const cards = tales.match(/<li class="tale-card"[\s\S]*?<\/li>/g) ?? [];
  assert.equal(cards.length, 2);
  assert.match(cards[0], /aria-current="true"/);
  assert.match(cards[0], /The Last Lantern/);
  assert.doesNotMatch(cards[1], /aria-current/);
  assert.match(cards[1], /Harbor Watch/);
});

it("announces loading and empty states and offers error retry", () => {
  const loading = renderSavedTales({ sessions: [], busy: true });
  assert.match(loading, /role="status"[^>]*>Loading saved tales/);

  const empty = renderSavedTales({ sessions: [], busy: false });
  assert.match(empty, /role="status"[^>]*>No saved tales yet/);

  const failed = renderSavedTales({ error: "Sessions unavailable" });
  assert.match(failed, /role="alert"[\s\S]*?>Sessions unavailable/);
  assert.match(failed, /<button[^>]*>Retry<\/button>/);
});
