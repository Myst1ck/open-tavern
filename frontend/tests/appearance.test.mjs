import assert from "node:assert/strict";
import { URL } from "node:url";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

const { applyTheme, resolveTheme, themeColorFor, systemPrefersDark } = await import(
  "../src/theme.ts"
);

const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");

/** Slice between two literal markers; fails the test when either is absent. */
function section(start, end) {
  const from = css.indexOf(start);
  const to = css.indexOf(end, from + start.length);
  assert.ok(from !== -1 && to !== -1, `missing section ${start}..${end}`);
  return css.slice(from, to);
}

function fakeRoot() {
  const attrs = new Map();
  return {
    attrs,
    setAttribute(name, value) {
      attrs.set(name, value);
    },
  };
}

function fakeMeta() {
  return { content: "" };
}

describe("resolveTheme", () => {
  it("passes through explicit dark/light", () => {
    assert.equal(resolveTheme("dark", false), "dark");
    assert.equal(resolveTheme("light", true), "light");
  });

  it("resolves system via prefersDark", () => {
    assert.equal(resolveTheme("system", true), "dark");
    assert.equal(resolveTheme("system", false), "light");
  });
});

describe("themeColorFor", () => {
  it("returns distinct hex per resolved theme", () => {
    assert.equal(themeColorFor("dark"), "#0f1115");
    assert.equal(themeColorFor("light"), "#f5efe4");
  });
});

describe("applyTheme", () => {
  it("sets data-theme on the root and updates theme-color meta", () => {
    const root = fakeRoot();
    const meta = fakeMeta();
    const resolved = applyTheme("dark", root, meta, false);
    assert.equal(resolved, "dark");
    assert.equal(root.attrs.get("data-theme"), "dark");
    assert.equal(meta.content, "#0f1115");
  });

  it("applies light theme", () => {
    const root = fakeRoot();
    const meta = fakeMeta();
    const resolved = applyTheme("light", root, meta, true);
    assert.equal(resolved, "light");
    assert.equal(root.attrs.get("data-theme"), "light");
    assert.equal(meta.content, "#f5efe4");
  });

  it("applies system theme, resolving via prefersDark", () => {
    const root = fakeRoot();
    const meta = fakeMeta();
    const resolved = applyTheme("system", root, meta, true);
    assert.equal(resolved, "dark");
    assert.equal(root.attrs.get("data-theme"), "system");
    assert.equal(meta.content, "#0f1115");
  });

  it("system theme light resolution", () => {
    const root = fakeRoot();
    const meta = fakeMeta();
    const resolved = applyTheme("system", root, meta, false);
    assert.equal(resolved, "light");
    assert.equal(meta.content, "#f5efe4");
  });

  it("updates the same meta tag when the system preference changes", () => {
    const root = fakeRoot();
    const meta = fakeMeta();
    applyTheme("system", root, meta, false);
    assert.equal(meta.content, "#f5efe4");
    applyTheme("system", root, meta, true);
    assert.equal(meta.content, "#0f1115");
    assert.equal(root.attrs.get("data-theme"), "system");
  });

  it("tolerates a missing meta tag", () => {
    const root = fakeRoot();
    const resolved = applyTheme("dark", root, null, true);
    assert.equal(resolved, "dark");
    assert.equal(root.attrs.get("data-theme"), "dark");
  });
});
describe("systemPrefersDark", () => {
  it("defaults to dark when matchMedia is unavailable", () => {
    assert.equal(systemPrefersDark(), true);
  });
});

describe("shared design tokens", () => {
  it("refreshes the dark palette to the design spec", () => {
    const root = section(":root {", ":root[data-theme='light']");
    assert.match(root, /--bg:\s*#0f1115;/);
    assert.match(root, /--panel:\s*#161922;/);
    assert.match(root, /--text:\s*#e6e8ee;/);
    assert.match(root, /--text-muted:\s*#9ba1b1;/);
    assert.match(root, /--accent:\s*#7aa2f7;/);
    assert.match(root, /--radius-card:\s*12px;/);
    assert.match(root, /--radius-control:\s*6px;/);
  });

  it("mirrors the dark palette in the system-dark scheme", () => {
    const darkScheme = section(
      "@media (prefers-color-scheme: dark)",
      "@media (prefers-color-scheme: light)",
    );
    assert.match(darkScheme, /--bg:\s*#0f1115;/);
    assert.match(darkScheme, /--panel:\s*#161922;/);
    assert.match(darkScheme, /--text:\s*#e6e8ee;/);
    assert.match(darkScheme, /--accent:\s*#7aa2f7;/);
  });

  it("preserves the light and system-light palettes", () => {
    const light = section(
      ":root[data-theme='light']",
      "@media (prefers-color-scheme: dark)",
    );
    assert.match(light, /--bg:\s*#f5efe4;/);
    assert.match(light, /--panel:\s*#fffdf7;/);
    const lightScheme = section(
      "@media (prefers-color-scheme: light)",
      "\n* {",
    );
    assert.match(lightScheme, /--bg:\s*#f5efe4;/);
    assert.match(lightScheme, /--panel:\s*#fffdf7;/);
  });

  it("uses the system font and no heavy shadows", () => {
    assert.match(css, /font-family:\s*system-ui/);
    assert.doesNotMatch(css, /0 8px 24px/);
  });
});
