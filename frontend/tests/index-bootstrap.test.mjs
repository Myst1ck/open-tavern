import assert from "node:assert/strict";
import { URL } from "node:url";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import { runInNewContext } from "node:vm";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const scripts = [...html.matchAll(/<script\s*>([\s\S]*?)<\/script>/g)];
assert.equal(scripts.length, 1, "expected the actual inline theme bootstrap");
const bootstrap = scripts[0][1];

function bootstrapTheme(raw = null, throws = false) {
  const attrs = new Map();
  const keys = [];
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
      querySelector: () => null,
    },
  });
  // Themes are account-scoped and restored after sign-in; the bootstrap must
  // never read stored settings (legacy anonymous key included).
  assert.deepEqual(keys, []);
  return { theme: attrs.get("data-theme") };
}

it("paints the app default dark theme before the app loads", () => {
  assert.deepEqual(bootstrapTheme(), { theme: "dark" });
});

it("ignores stored themes, corrupt payloads and unavailable storage alike", () => {
  for (const raw of [
    null,
    "",
    "{broken",
    "null",
    "{}",
    '{"theme":"sepia"}',
    '{"version":2,"theme":"light"}',
    '{"version":2,"theme":"system"}',
    '{"version":2,"theme":"tavern"}',
    '{"version":2,"theme":"arcane"}',
    '{"version":1,"theme":"light"}',
  ]) {
    assert.deepEqual(bootstrapTheme(raw), { theme: "dark" }, String(raw));
  }
  assert.deepEqual(bootstrapTheme(null, true), { theme: "dark" });
});

it("uses the dark color before the bootstrap runs", () => {
  assert.match(html, /<meta name="theme-color" content="#0f1115"/);
});
