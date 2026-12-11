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

it("renders workspace navigation with Home and Settings first, then the Sessions group", () => {
  assert.match(html, /<nav class="workspace-nav" aria-label="Workspace"/);
  const nav = html.slice(
    html.indexOf('<nav class="workspace-nav"'),
    html.indexOf("</nav>") + "</nav>".length,
  );
  const primary = nav.match(/<div class="workspace-nav-primary">([\s\S]*?)<\/div>/);
  assert.ok(primary, "missing workspace-nav-primary wrapper");
  assert.ok(
    primary[1].indexOf('id="workspace-nav-home"') <
      primary[1].indexOf('id="workspace-nav-settings"'),
    "Home must precede Settings in the primary row",
  );
  assert.match(navItem("home"), />Home<\/button>$/);
  assert.match(navItem("settings"), />Settings<\/button>$/);

  const groupTag = nav.match(/<div[^>]*class="workspace-nav-sessions"[^>]*>/);
  assert.ok(groupTag, "missing sessions group");
  assert.match(groupTag[0], /role="group"/);
  assert.match(groupTag[0], /aria-labelledby="workspace-nav-sessions-label"/);
  assert.ok(
    nav.indexOf(groupTag[0]) > nav.indexOf('id="workspace-nav-settings"'),
    "the Sessions group must follow the primary destinations",
  );
  const group = nav.slice(nav.indexOf(groupTag[0]));
  assert.match(
    group,
    /<span[^>]*id="workspace-nav-sessions-label"[^>]*>Sessions<\/span>/,
    "the group needs a visible label",
  );
  // New session lives inside the group and stays reachable with no saved entries.
  assert.ok(
    group.indexOf('id="workspace-nav-new-session"') < group.indexOf("</div>"),
  );
  assert.match(group, />\+ New session<\/button>/);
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

it("lays out Home and Settings as a row with the Sessions group below on narrow screens", () => {
  assert.match(
    css,
    /@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?\.workspace-nav-primary\s*\{[^}]*flex-direction:\s*row/,
  );
  assert.match(
    css,
    /@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?\.workspace-nav-sessions\s*\{[^}]*flex-basis:\s*100%/,
  );
});

it("keeps the group label and New session outside a separate saved-list wrapper", () => {
  // DOM boundary: inside the Sessions group the label and New session come
  // first; saved entries live in their own wrapper that closes inside the
  // group, before the nav ends.
  assert.match(
    html,
    /<div class="workspace-nav-sessions"[^>]*>[\s\S]*?<span[^>]*id="workspace-nav-sessions-label"[\s\S]*?<button[^>]*id="workspace-nav-new-session"[\s\S]*?<div class="workspace-nav-saved"><\/div><\/div><\/nav>/,
  );
});

it("scrolls only the saved-session list on narrow screens, never the page", () => {
  // The group itself must not scroll: its label and New session stay visible.
  assert.doesNotMatch(
    css,
    /@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?\.workspace-nav-sessions\s*\{[^}]*overflow-x:\s*auto/,
  );
  // A dedicated wrapper is the bounded horizontal scroll container.
  assert.match(
    css,
    /@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?\.workspace-nav-saved\s*\{[^}]*overflow-x:\s*auto/,
  );
  // The wrapper never pushes its bounded width past the nav.
  assert.match(css, /\.workspace-nav-saved\s*\{[^}]*min-width:\s*0/);
  // Saved entries keep natural width up to a bound and scroll inside it.
  assert.match(
    css,
    /@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?\.workspace-nav-session\s*\{[^}]*flex:\s*0 0 auto/,
  );
  assert.match(
    css,
    /@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?\.workspace-nav-session\s*\{[^}]*max-width:\s*[\d.]+rem/,
  );
});

it("keeps the desktop column with truncated saved titles and visible focus", () => {
  // Desktop: the saved wrapper stays a vertical list under New session.
  assert.match(css, /\.workspace-nav-saved\s*\{[^}]*flex-direction:\s*column/);
  // The nav column itself stays bounded: a long nowrap title must not blow
  // it out through the flex item's automatic minimum size.
  assert.match(
    css,
    /\.workspace-nav\s*\{[^}]*flex:\s*0 0 11rem;[^}]*min-width:\s*0/,
  );
  // Long titles truncate visually on desktop ...
  assert.match(css, /\.workspace-nav-session\s*\{[^}]*overflow:\s*hidden/);
  assert.match(css, /\.workspace-nav-session\s*\{[^}]*text-overflow:\s*ellipsis/);
  assert.match(css, /\.workspace-nav-session\s*\{[^}]*white-space:\s*nowrap/);
  // ... and keyboard focus stays visible on nav items.
  assert.match(css, /\.workspace-nav-item:focus-visible/);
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
