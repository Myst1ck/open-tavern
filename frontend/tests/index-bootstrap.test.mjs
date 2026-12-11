import assert from "node:assert/strict";
import { URL } from "node:url";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import { runInNewContext } from "node:vm";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const scripts = [...html.matchAll(/<script\s*>([\s\S]*?)<\/script>/g)];
assert.equal(scripts.length, 1, "expected the actual inline theme bootstrap");
const bootstrap = scripts[0][1];

function bootstrapTheme(raw, throws = false, prefersDark = true, missingMeta = false) {
  const attrs = new Map();
  const keys = [];
  const meta = { content: html.match(/<meta name="theme-color" content="([^"]+)"/)[1] };
  runInNewContext(bootstrap, {
    localStorage: {
      getItem(key) {
        keys.push(key);
        if (throws) throw new Error("storage unavailable");
        return raw;
      },
    },
    document: {
      documentElement: { setAttribute: (key, value) => attrs.set(key, value) },
      querySelector: (selector) => {
        assert.equal(selector, 'meta[name="theme-color"]');
        return missingMeta ? null : meta;
      },
    },
    window: {
      matchMedia: prefersDark === null ? undefined : () => ({ matches: prefersDark }),
    },
  });
  assert.deepEqual(keys, ["open-tavern-settings"]);
  return { theme: attrs.get("data-theme"), color: meta.content };
}

it("applies stored themes before the app loads", () => {
  for (const [theme, prefersDark, color] of [
    ["dark", false, "#0f1115"],
    ["light", true, "#f5efe4"],
    ["system", true, "#0f1115"],
    ["system", false, "#f5efe4"],
  ]) {
    assert.deepEqual(bootstrapTheme(JSON.stringify({ theme }), false, prefersDark), { theme, color });
  }
});

it("defaults to dark for missing, corrupt, invalid, or unavailable settings", () => {
  for (const raw of [null, "", "{broken", "null", "{}", '{"theme":"sepia"}']) {
    assert.deepEqual(bootstrapTheme(raw), { theme: "dark", color: "#0f1115" }, String(raw));
  }
  assert.deepEqual(bootstrapTheme(null, true), { theme: "dark", color: "#0f1115" });
});

it("uses the dark color before the bootstrap runs", () => {
  assert.match(html, /<meta name="theme-color" content="#0f1115"/);
});

it("defaults system to dark when matchMedia is unavailable", () => {
  assert.deepEqual(bootstrapTheme('{"theme":"system"}', false, null), {
    theme: "system",
    color: "#0f1115",
  });
});

it("tolerates a missing theme-color meta tag", () => {
  assert.equal(bootstrapTheme('{"theme":"light"}', false, true, true).theme, "light");
});
