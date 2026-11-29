import assert from "node:assert/strict";
import { URL } from "node:url";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import { runInNewContext } from "node:vm";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const scripts = [...html.matchAll(/<script\s*>([\s\S]*?)<\/script>/g)];
assert.equal(scripts.length, 1, "expected the actual inline theme bootstrap");
const bootstrap = scripts[0][1];

function bootstrapTheme(raw, throws = false) {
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
    document: { documentElement: { setAttribute: (key, value) => attrs.set(key, value) } },
  });
  assert.deepEqual(keys, ["open-tavern-settings"]);
  return attrs.get("data-theme");
}

it("applies stored themes before the app loads", () => {
  for (const theme of ["light", "system", "dark"]) {
    assert.equal(bootstrapTheme(JSON.stringify({ theme })), theme);
  }
});

it("defaults to dark for missing, corrupt, invalid, or unavailable settings", () => {
  for (const raw of [null, "", "{broken", "null", "{}", '{"theme":"sepia"}']) {
    assert.equal(bootstrapTheme(raw), "dark", String(raw));
  }
  assert.equal(bootstrapTheme(null, true), "dark");
});
