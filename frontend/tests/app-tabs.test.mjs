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
const html = renderToString(createElement(App));

function openingTag(id) {
  const tag = html.match(new RegExp(`<[^>]+\\bid="${id}"[^>]*>`));
  assert.ok(tag, `missing ${id}`);
  return tag[0];
}

it("renders accessible tabs with Tales selected and roving tabindex", () => {
  assert.match(html, /role="tablist" aria-label="App sections"/);
  for (const [id, selected] of [["tales", true], ["settings", false]]) {
    const tab = openingTag(`app-tab-${id}`);
    assert.match(tab, /role="tab"/);
    assert.match(tab, new RegExp(`aria-controls="app-panel-${id}"`));
    assert.match(tab, new RegExp(`aria-selected="${selected}"`));
    assert.match(tab, new RegExp(`tabindex="${selected ? 0 : -1}"`));
  }
});

it("keeps both real panels and their content mounted, hiding Settings by default", async () => {
  for (const id of ["tales", "settings"]) {
    const panel = openingTag(`app-panel-${id}`);
    assert.match(panel, /role="tabpanel"/);
    assert.match(panel, new RegExp(`aria-labelledby="app-tab-${id}"`));
    assert.equal(panel.includes("app-tab-hidden"), id === "settings");
    assert.doesNotMatch(panel, /\shidden(?:[\s=>]|$)/);
  }
  const tales = html.slice(html.indexOf('id="app-panel-tales"'), html.indexOf('id="app-panel-settings"'));
  const settings = html.slice(html.indexOf('id="app-panel-settings"'));
  assert.match(tales, /Create new tale/);
  assert.match(tales, /Saved Tales/);
  assert.match(settings, /Appearance/);
  assert.match(settings, /Text generation/);
  const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.app-tab-hidden\s*\{[^}]*display:\s*none\s*;/);
});
