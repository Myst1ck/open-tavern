import assert from "node:assert/strict";
import { describe, it } from "node:test";

const { applyTheme, resolveTheme, themeColorFor, systemPrefersDark } = await import(
  "../src/theme.ts"
);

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
    assert.equal(themeColorFor("dark"), "#1a120b");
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
    assert.equal(meta.content, "#1a120b");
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
    assert.equal(meta.content, "#1a120b");
  });

  it("system theme light resolution", () => {
    const root = fakeRoot();
    const meta = fakeMeta();
    const resolved = applyTheme("system", root, meta, false);
    assert.equal(resolved, "light");
    assert.equal(meta.content, "#f5efe4");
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
