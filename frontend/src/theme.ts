import type { Theme } from "./api/settings";

export type ResolvedTheme = "dark" | "light";

/** Minimal structural view of the DOM pieces applyTheme touches. */
export interface ThemeRoot {
  setAttribute(name: string, value: string): void;
}

export interface ThemeMeta {
  content: string;
}

/** Hex used for the <meta name="theme-color"> tag per resolved theme. */
export function themeColorFor(resolved: ResolvedTheme): string {
  return resolved === "dark" ? "#0f1115" : "#f5efe4";
}

export function resolveTheme(theme: Theme, prefersDark: boolean): ResolvedTheme {
  if (theme === "system") return prefersDark ? "dark" : "light";
  return theme;
}

/** Current system preference; defaults to dark when matchMedia is unavailable. */
export function systemPrefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return true;
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/**
 * Apply the theme to the document root (data-theme attribute) and update the
 * theme-color meta tag. Works with an injected minimal root/meta for tests.
 * Returns the resolved theme.
 */
export function applyTheme(
  theme: Theme,
  root: ThemeRoot = document.documentElement,
  meta: ThemeMeta | null = defaultMeta(),
  prefersDark: boolean = systemPrefersDark(),
): ResolvedTheme {
  const resolved = resolveTheme(theme, prefersDark);
  root.setAttribute("data-theme", theme);
  if (meta !== null) meta.content = themeColorFor(resolved);
  return resolved;
}

function defaultMeta(): ThemeMeta | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
}
