const SETTINGS_KEY = "open-tavern-settings";

export type Theme = "dark" | "light" | "system";
export type TextProvider = "server" | "openai" | "openrouter" | "legacy";
export type ImageProvider = "off" | "openai" | "openrouter";

export interface TextSettings {
  provider: TextProvider;
  model: string;
  apiKey: string;
  /** Legacy provider only: free-form base URL (e.g. local Ollama). */
  baseUrl: string;
}

export interface ImageSettings {
  provider: ImageProvider;
  model: string;
  apiKey: string;
}

export interface TavernSettings {
  version: 2;
  theme: Theme;
  text: TextSettings;
  image: ImageSettings;
}

export const DEFAULT_SETTINGS: TavernSettings = {
  version: 2,
  theme: "dark",
  text: { provider: "server", model: "", apiKey: "", baseUrl: "" },
  image: { provider: "off", model: "", apiKey: "" },
};

const THEMES: readonly Theme[] = ["dark", "light", "system"];
const TEXT_PROVIDERS: readonly TextProvider[] = ["server", "openai", "openrouter", "legacy"];
const IMAGE_PROVIDERS: readonly ImageProvider[] = ["off", "openai", "openrouter"];

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Trim and strip characters that make a value invalid for an HTTP header
 * (CR, LF, NUL and other C0 controls). Returns "" when nothing usable remains.
 */
function sanitizeHeaderValue(value: string): string {
  return value.replace(/\p{Cc}/gu, "").trim();
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

/**
 * Normalize a V2-shaped object: sanitize header-invalid characters, drop
 * branch-specific credentials (server: no key/base URL; non-legacy: no base URL).
 */
function normalizeV2(obj: Record<string, unknown>): TavernSettings {
  const text = (obj.text ?? {}) as Record<string, unknown>;
  const image = (obj.image ?? {}) as Record<string, unknown>;
  const provider = pick(text.provider, TEXT_PROVIDERS, "server");
  return {
    version: 2,
    theme: pick(obj.theme, THEMES, "dark"),
    text: {
      provider,
      model: sanitizeHeaderValue(str(text.model)),
      apiKey: provider === "server" ? "" : sanitizeHeaderValue(str(text.apiKey)),
      baseUrl: provider === "legacy" ? sanitizeHeaderValue(str(text.baseUrl)) : "",
    },
    image: {
      provider: pick(image.provider, IMAGE_PROVIDERS, "off"),
      model: sanitizeHeaderValue(str(image.model)),
      apiKey: sanitizeHeaderValue(str(image.apiKey)),
    },
  };
}

/**
 * Read settings from localStorage, tolerating missing/corrupt/partial values.
 * Never throws: any unreadable or unrecognized shape yields defaults.
 *
 * SECURITY NOTE: the API key is persisted in plaintext in localStorage.
 * Any script running on this origin (or an XSS payload) can read it, and it
 * survives in the browser profile after logout. SettingsPanel should warn
 * users of this exposure; do not treat the stored key as a secret at rest.
 */
export function loadSettings(): TavernSettings {
  let parsed: unknown;
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw === null) return { ...DEFAULT_SETTINGS };
    parsed = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...DEFAULT_SETTINGS };
  }
  const obj = parsed as Record<string, unknown>;

  // V2 shape: version === 2. No coercion from unknown versions.
  if (obj.version === 2) {
    return normalizeV2(obj);
  }

  // Legacy flat shape: {apiKey, baseUrl, model} (no version). Migrate faithfully.
  if (obj.version === undefined && ("apiKey" in obj || "baseUrl" in obj || "model" in obj)) {
    return {
      version: 2,
      theme: "dark",
      text: {
        provider: "legacy",
        apiKey: sanitizeHeaderValue(str(obj.apiKey)),
        baseUrl: sanitizeHeaderValue(str(obj.baseUrl)),
        model: sanitizeHeaderValue(str(obj.model)),
      },
      image: { provider: "off", model: "", apiKey: "" },
    };
  }

  return { ...DEFAULT_SETTINGS };
}

/**
 * Persist settings to localStorage. Returns true on success, false when the
 * write is denied (quota, privacy mode, storage disabled) — callers must not
 * claim the save succeeded on false. Never throws.
 */
export function saveSettings(settings: TavernSettings): boolean {
  try {
    const normalized = normalizeV2(settings as unknown as Record<string, unknown>);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(normalized));
    cachedSettings = normalized;
    return true;
  } catch {
    return false;
  }
}

/**
 * Module-level cache of the parsed localStorage settings, refreshed on save.
 * Avoids re-reading and re-parsing localStorage on every API request.
 */
export let cachedSettings: TavernSettings = loadSettings();

/**
 * Text-generation scoped headers. Never sends a browser key/base URL for the
 * `server` choice (env fallback): only a model override may ride along.
 */
export function settingsHeaders(settings: TavernSettings): Record<string, string> {
  const headers: Record<string, string> = {};
  const text = settings?.text;
  if (!text || typeof text !== "object") return headers;
  const provider = pick(text.provider, TEXT_PROVIDERS, "server");
  const model = sanitizeHeaderValue(str(text.model));
  const apiKey = sanitizeHeaderValue(str(text.apiKey));
  const baseUrl = sanitizeHeaderValue(str(text.baseUrl));

  if (provider === "server") {
    if (model !== "") headers["X-Model"] = model;
    return headers;
  }
  if (provider === "openai" || provider === "openrouter") {
    if (apiKey !== "") headers["X-API-Key"] = apiKey;
    if (model !== "") headers["X-Model"] = model;
    headers["X-Provider"] = provider;
    return headers;
  }
  // legacy
  if (apiKey !== "") headers["X-API-Key"] = apiKey;
  if (model !== "") headers["X-Model"] = model;
  if (baseUrl !== "") headers["X-Base-Url"] = baseUrl;
  return headers;
}

/**
 * Image-generation scoped headers. Only the selected image provider's own
 * key/model ride along — text config (server/local/legacy) never leaks. The
 * off provider sends nothing. Shares sanitization with the text headers.
 */
export function imageSettingsHeaders(settings: TavernSettings): Record<string, string> {
  const headers: Record<string, string> = {};
  const image = settings?.image;
  if (!image || typeof image !== "object") return headers;
  const provider = pick(image.provider, IMAGE_PROVIDERS, "off");
  if (provider === "off") return headers;
  const model = sanitizeHeaderValue(str(image.model));
  const apiKey = sanitizeHeaderValue(str(image.apiKey));
  headers["X-Provider"] = provider;
  if (apiKey !== "") headers["X-API-Key"] = apiKey;
  if (model !== "") headers["X-Model"] = model;
  return headers;
}

/**
 * Strip non-ASCII and control characters from a user-entered value. Applied at
 * the form boundary so model IDs, keys and base URLs never carry characters
 * that break HTTP headers or URLs.
 */
export function sanitizeAscii(value: string): string {
  return value.replace(/[^\x20-\x7E]/g, "").trim();
}

export interface SettingsErrors {
  text?: string;
  image?: string;
}

const TEXT_PROVIDER_LABELS: Record<string, string> = {
  openai: "OpenAI",
  openrouter: "OpenRouter",
  legacy: "Legacy",
};

/**
 * Validate a V2 settings draft. Returns per-section error messages (empty
 * object when valid). Named text providers require an API key; named image
 * providers require both an API key and a model. Server and legacy text
 * providers and the off image provider require nothing.
 */
export function validateSettings(settings: TavernSettings): SettingsErrors {
  const errors: SettingsErrors = {};
  const text = settings?.text;
  if (text && (text.provider === "openai" || text.provider === "openrouter")) {
    if (!sanitizeAscii(text.apiKey)) {
      errors.text = `${TEXT_PROVIDER_LABELS[text.provider]} API key is required.`;
    }
  }
  const image = settings?.image;
  if (image && (image.provider === "openai" || image.provider === "openrouter")) {
    if (!sanitizeAscii(image.apiKey)) {
      errors.image = `${TEXT_PROVIDER_LABELS[image.provider]} image API key is required.`;
    } else if (!sanitizeAscii(image.model)) {
      errors.image = "Image model is required.";
    }
  }
  return errors;
}
