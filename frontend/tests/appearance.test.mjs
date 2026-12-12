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

describe("named dark variants", () => {
  it("resolveTheme passes tavern/arcane through regardless of system preference", () => {
    assert.equal(resolveTheme("tavern", true), "tavern");
    assert.equal(resolveTheme("tavern", false), "tavern");
    assert.equal(resolveTheme("arcane", true), "arcane");
    assert.equal(resolveTheme("arcane", false), "arcane");
  });

  it("themeColorFor maps named palettes to their background hex", () => {
    assert.equal(themeColorFor("tavern"), "#18130f");
    assert.equal(themeColorFor("arcane"), "#141223");
  });

  it("applyTheme syncs root attribute and meta for named palettes", () => {
    const root = fakeRoot();
    const meta = fakeMeta();
    const resolved = applyTheme("tavern", root, meta, false);
    assert.equal(resolved, "tavern");
    assert.equal(root.attrs.get("data-theme"), "tavern");
    assert.equal(meta.content, "#18130f");

    const root2 = fakeRoot();
    const meta2 = fakeMeta();
    const resolved2 = applyTheme("arcane", root2, meta2, true);
    assert.equal(resolved2, "arcane");
    assert.equal(root2.attrs.get("data-theme"), "arcane");
    assert.equal(meta2.content, "#141223");
  });
});

describe("named palette CSS coverage", () => {
  // Radii are theme-invariant and set once on :root; palettes override only
  // color tokens.
  const rootTokens = [...section(":root {", ":root[data-theme='light']")
    .matchAll(/^\s*(--[a-z0-9-]+):/gm)]
    .map((m) => m[1])
    .filter((token) => !token.startsWith("--radius"));

  it("defines every shared color token in the tavern palette", () => {
    const tavern = section(":root[data-theme='tavern']", ":root[data-theme='arcane']");
    for (const token of rootTokens) {
      assert.match(tavern, new RegExp(`${token}:`), `tavern palette missing ${token}`);
    }
  });

  it("defines every shared color token in the arcane palette", () => {
    const arcane = section(":root[data-theme='arcane']", "\n* {");
    for (const token of rootTokens) {
      assert.match(arcane, new RegExp(`${token}:`), `arcane palette missing ${token}`);
    }
  });

  it("keys the tavern palette on the spec colors", () => {
    const tavern = section(":root[data-theme='tavern']", ":root[data-theme='arcane']");
    assert.match(tavern, /--bg:\s*#18130f;/);
    assert.match(tavern, /--panel:\s*#221a15;/);
    assert.match(tavern, /--accent:\s*#efbd70;/);
  });

  it("keys the arcane palette on the spec colors", () => {
    const arcane = section(":root[data-theme='arcane']", "\n* {");
    assert.match(arcane, /--bg:\s*#141223;/);
    assert.match(arcane, /--panel:\s*#1e1b31;/);
    assert.match(arcane, /--accent:\s*#d2b7ff;/);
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

  it("keeps dark player and light success small text AA on their surfaces", () => {
    // --player rides the player bubble on --player-bg; --success rides chips
    // on panel/panel-2. Darken/lighten at the token so every duplicated
    // palette branch stays in sync.
    const root = section(":root {", ":root[data-theme='light']");
    const darkScheme = section(
      "@media (prefers-color-scheme: dark)",
      "@media (prefers-color-scheme: light)",
    );
    const light = section(
      ":root[data-theme='light']",
      "@media (prefers-color-scheme: dark)",
    );
    const lightScheme = section("@media (prefers-color-scheme: light)", "\n* {");
    assert.match(root, /--player:\s*#88add0;/);
    assert.match(darkScheme, /--player:\s*#88add0;/);
    assert.match(light, /--success:\s*#3f6831;/);
    assert.match(lightScheme, /--success:\s*#3f6831;/);
  });
});

describe("hover surfaces and focus contracts", () => {
  // The global button:hover:not(:disabled) paints every enabled button with
  // the accent fill. Card-like buttons must re-assert their own surface with
  // an explicitly stronger selector, or their light text turns invisible on
  // the accent fill.
  it("keeps the pending roll card's gradient surface on hover", () => {
    assert.match(
      css,
      /\.roll-card--pending:hover:not\(:disabled\)\s*\{[^}]*background:\s*linear-gradient\(180deg, var\(--panel-2\), var\(--panel\)\);/,
    );
  });

  it("keeps inventory cards on their panel-2 surface on hover", () => {
    assert.match(
      css,
      /\.inventory-card:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--panel-2\);/,
    );
  });

  it("keeps the toast close button transparent on hover", () => {
    assert.match(
      css,
      /\.update-toast-close:hover:not\(:disabled\)\s*\{[^}]*background:\s*transparent;/,
    );
  });

  it("gives small accent-fill text AA-safe accent-strong/on-accent pairs", () => {
    assert.match(
      css,
      /\.update-toast-action\s*\{[^}]*background:\s*var\(--accent-strong\);[^}]*color:\s*var\(--on-accent\);/,
    );
    assert.match(
      css,
      /\.roll-card-badge--crit\s*\{[^}]*color:\s*var\(--on-accent\);[^}]*background:\s*var\(--accent-strong\);/,
    );
  });

  it("scopes the form-control outline removal to non-focus-visible", () => {
    // outline:none on bare :focus outranks the global :focus-visible ring and
    // kills the keyboard focus indicator; only non-keyboard focus may drop it.
    assert.doesNotMatch(
      css,
      /input:focus,\s*\n\s*select:focus,\s*\n\s*textarea:focus\s*\{\s*\n\s*outline:\s*none/,
    );
    assert.match(css, /input:focus:not\(:focus-visible\),/);
    assert.match(css, /select:focus:not\(:focus-visible\),/);
    assert.match(css, /textarea:focus:not\(:focus-visible\)\s*\{\s*\n\s*outline:\s*none/);
  });
});
