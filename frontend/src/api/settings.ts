const SETTINGS_KEY = "open-tavern-settings";

export type Theme = "dark" | "light" | "system" | "tavern" | "arcane";
export type TextProvider = "local" | "openai" | "openrouter";
export type ImageProvider = "off" | "local" | "openai" | "openrouter";

export interface TextSettings {
  provider: TextProvider;
  model: string;
  apiKey: string;
  /** Local provider only: OpenAI-compatible base URL (e.g. http://localhost:11434/v1). */
  baseUrl: string;
}

export interface ImageSettings {
  provider: ImageProvider;
  model: string;
  apiKey: string;
  /** Local provider only: OpenAI-compatible base URL. */
  baseUrl: string;
}

export interface TavernSettings {
  version: 2;
  theme: Theme;
  text: TextSettings;
  image: ImageSettings;
}

export const DEFAULT_LOCAL_TEXT_BASE_URL = "http://localhost:11434/v1";
export const DEFAULT_LOCAL_IMAGE_BASE_URL = "http://localhost:8000/v1";

export const DEFAULT_SETTINGS: TavernSettings = {
  version: 2,
  theme: "dark",
  text: { provider: "local", model: "", apiKey: "", baseUrl: DEFAULT_LOCAL_TEXT_BASE_URL },
  image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
};

const THEMES: readonly Theme[] = ["dark", "light", "system", "tavern", "arcane"];
const TEXT_PROVIDERS: readonly TextProvider[] = ["local", "openai", "openrouter"];
const IMAGE_PROVIDERS: readonly ImageProvider[] = ["off", "local", "openai", "openrouter"];

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Trim and strip characters that make a value invalid for an HTTP header
 * (CR, LF, NUL and other C0 controls). Returns "" when nothing usable remains.
 */
export function sanitizeHeaderValue(value: string): string {
  return value.replace(/\p{Cc}/gu, "").trim();
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

/**
 * Validate an http(s) base URL syntactically: no userinfo, query or fragment,
 * and a non-empty hostname. DNS resolution is the backend's job (it re-checks
 * before each send); the frontend only guards the shape.
 */
export function isValidHttpBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (!url.hostname) return false;
    if (url.username || url.password || url.search || url.hash) return false;
    return true;
  } catch {
    return false;
  }
}

function hostOf(value: string): string {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Migrate a legacy/V1 text provider ("server", "legacy", or a flat V1 payload)
 * into the new provider set. Flat V1 payloads are migrated faithfully: a
 * baseUrl pointing at a known host maps to that provider, otherwise the
 * payload is treated as a local OpenAI-compatible endpoint.
 */
function migrateLegacyTextProvider(
  provider: string,
  apiKey: string,
  baseUrl: string,
  model: string,
): TextSettings {
  if (provider === "server") {
    return { provider: "local", model: "", apiKey: "", baseUrl: DEFAULT_LOCAL_TEXT_BASE_URL };
  }
  if (provider === "local" || provider === "openai" || provider === "openrouter") {
    return { provider, model, apiKey, baseUrl: provider === "local" ? baseUrl : "" };
  }
  // Legacy ("legacy" or unknown) payload: migrate faithfully.
  const host = hostOf(baseUrl);
  if (host === "openrouter.ai" || (!baseUrl && apiKey.startsWith("sk-or-"))) {
    return { provider: "openrouter", model, apiKey, baseUrl: "" };
  }
  if (host === "api.openai.com" || (!baseUrl && apiKey !== "")) {
    return { provider: "openai", model, apiKey, baseUrl: "" };
  }
  return { provider: "local", model, apiKey, baseUrl: baseUrl || DEFAULT_LOCAL_TEXT_BASE_URL };
}

/**
 * Normalize a V2-shaped object: sanitize header-invalid characters, drop
 * branch-specific credentials (non-local providers keep no base URL).
 */
export function normalizeV2(obj: Record<string, unknown>): TavernSettings {
  const text = (obj.text ?? {}) as Record<string, unknown>;
  const image = (obj.image ?? {}) as Record<string, unknown>;
  const rawProvider = str(text.provider);
  const apiKey = sanitizeHeaderValue(str(text.apiKey));
  const baseUrl = sanitizeHeaderValue(str(text.baseUrl));
  const model = sanitizeHeaderValue(str(text.model));
  const migrated = migrateLegacyTextProvider(rawProvider, apiKey, baseUrl, model);
  const textOut: TextSettings = {
    provider: migrated.provider,
    model: migrated.model,
    apiKey: migrated.apiKey,
    baseUrl: migrated.provider === "local" ? migrated.baseUrl : "",
  };
  const imageProvider = pick(image.provider, IMAGE_PROVIDERS, "off");
  return {
    version: 2,
    theme: pick(obj.theme, THEMES, "dark"),
    text: textOut,
    image: {
      provider: imageProvider,
      model: sanitizeHeaderValue(str(image.model)),
      apiKey: sanitizeHeaderValue(str(image.apiKey)),
      baseUrl: imageProvider === "local" ? sanitizeHeaderValue(str(image.baseUrl)) : "",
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
    const apiKey = sanitizeHeaderValue(str(obj.apiKey));
    const baseUrl = sanitizeHeaderValue(str(obj.baseUrl));
    const model = sanitizeHeaderValue(str(obj.model));
    const migrated = migrateLegacyTextProvider("legacy", apiKey, baseUrl, model);
    return {
      version: 2,
      theme: "dark",
      text: migrated,
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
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
 * Replace the in-memory effective settings used for request headers (LLM
 * provider/key/model/base URL). Used after a server-side settings restore and
 * to wipe the previous account's material on sign-out. Does not touch
 * localStorage — the server copy and the per-account key store own persistence.
 */
export function applyEffectiveSettings(settings: TavernSettings): void {
  cachedSettings = normalizeV2(settings as unknown as Record<string, unknown>);
}

/**
 * Text-generation scoped headers. Sends X-Provider always; X-Base-Url only
 * for the local provider; X-API-Key and X-Model when non-empty.
 */
export function settingsHeaders(settings: TavernSettings): Record<string, string> {
  const headers: Record<string, string> = {};
  const text = settings?.text;
  if (!text || typeof text !== "object") return headers;
  const provider = pick(text.provider, TEXT_PROVIDERS, "local");
  const model = sanitizeHeaderValue(str(text.model));
  const apiKey = sanitizeHeaderValue(str(text.apiKey));
  const baseUrl = sanitizeHeaderValue(str(text.baseUrl));

  headers["X-Provider"] = provider;
  if (provider === "local") {
    if (baseUrl !== "") headers["X-Base-Url"] = baseUrl;
  }
  if (apiKey !== "") headers["X-API-Key"] = apiKey;
  if (model !== "") headers["X-Model"] = model;
  return headers;
}

/**
 * Image-generation scoped headers. Only the selected image provider's own
 * key/model ride along — text config never leaks. The off provider sends
 * nothing. Shares sanitization with the text headers.
 */
export function imageSettingsHeaders(settings: TavernSettings): Record<string, string> {
  const headers: Record<string, string> = {};
  const image = settings?.image;
  if (!image || typeof image !== "object") return headers;
  const provider = pick(image.provider, IMAGE_PROVIDERS, "off");
  if (provider === "off") return headers;
  const model = sanitizeHeaderValue(str(image.model));
  const apiKey = sanitizeHeaderValue(str(image.apiKey));
  const baseUrl = sanitizeHeaderValue(str(image.baseUrl));
  headers["X-Provider"] = provider;
  if (provider === "local" && baseUrl !== "") headers["X-Base-Url"] = baseUrl;
  if (apiKey !== "") headers["X-API-Key"] = apiKey;
  if (model !== "") headers["X-Model"] = model;
  return headers;
}

/**
 * First category carrying a validation error (text before image, matching
 * validateSettings order); null when the draft is valid. Drives the
 * controlled validation flow: submit reveals the first invalid category so
 * the error is never reported against a hidden field.
 */
export type SettingsCategoryId = "appearance" | "text" | "image";

export function firstInvalidCategory(errors: SettingsErrors): SettingsCategoryId | null {
  if (errors.text) return "text";
  if (errors.image) return "image";
  return null;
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

/** Validation options for slots whose key is synced to the account. */
export interface ValidateSettingsOptions {
  /** Text slot has a key saved server-side: a blank replacement keeps it. */
  textSaved?: boolean;
  /** Image slot has a key saved server-side: a blank replacement keeps it. */
  imageSaved?: boolean;
}

const TEXT_PROVIDER_LABELS: Record<string, string> = {
  openai: "OpenAI",
  openrouter: "OpenRouter",
};

/**
 * Validate a V2 settings draft. Returns per-section error messages (empty
 * object when valid). Local text/image providers require a valid base URL and
 * a model (optional API key); named providers require an API key (and a model
 * for image) — unless the slot's key is synced-saved (`textSaved`/`imageSaved`),
 * where a blank replacement field means "keep the saved key". The sync flags
 * are ignored for local providers (their keys are always optional).
 */
export function validateSettings(
  settings: TavernSettings,
  options: ValidateSettingsOptions = {},
): SettingsErrors {
  const errors: SettingsErrors = {};
  const text = settings?.text;
  if (text) {
    if (text.provider === "local") {
      const baseUrl = sanitizeAscii(text.baseUrl);
      if (!baseUrl) {
        errors.text = "Local base URL is required.";
      } else if (!isValidHttpBaseUrl(baseUrl)) {
        errors.text = "Local base URL must be a valid http:// or https:// URL.";
      } else if (!sanitizeAscii(text.model)) {
        errors.text = "Local model is required.";
      }
    } else if (text.provider === "openai" || text.provider === "openrouter") {
      if (!sanitizeAscii(text.apiKey) && !options.textSaved) {
        errors.text = `${TEXT_PROVIDER_LABELS[text.provider]} API key is required.`;
      }
    }
  }
  const image = settings?.image;
  if (image) {
    if (image.provider === "local") {
      const baseUrl = sanitizeAscii(image.baseUrl);
      if (!baseUrl) {
        errors.image = "Local image base URL is required.";
      } else if (!isValidHttpBaseUrl(baseUrl)) {
        errors.image = "Local image base URL must be a valid http:// or https:// URL.";
      } else if (!sanitizeAscii(image.model)) {
        errors.image = "Image model is required.";
      }
    } else if (image.provider === "openai" || image.provider === "openrouter") {
      if (!sanitizeAscii(image.apiKey) && !options.imageSaved) {
        errors.image = `${TEXT_PROVIDER_LABELS[image.provider]} image API key is required.`;
      } else if (!sanitizeAscii(image.model)) {
        errors.image = "Image model is required.";
      }
    }
  }
  return errors;
}

/**
 * Drop per-section errors for sections identical to the saved baseline, so an
 * unchanged save (e.g. theme-only) is not blocked by an unconfigured or
 * locally missing credential. The exception: a named provider with no usable
 * key — blank local field and nothing synced-saved — keeps its error even
 * when unchanged, since saving would persist a config that cannot generate.
 * Returns a new object; the input errors are never mutated.
 */
export function stripUnchangedSectionErrors(
  errors: SettingsErrors,
  draft: TavernSettings,
  saved: TavernSettings,
  options: ValidateSettingsOptions = {},
): SettingsErrors {
  const out: SettingsErrors = { ...errors };
  const textKeyMissing =
    (draft.text.provider === "openai" || draft.text.provider === "openrouter") &&
    sanitizeAscii(draft.text.apiKey) === "" &&
    !options.textSaved;
  const imageKeyMissing =
    (draft.image.provider === "openai" || draft.image.provider === "openrouter") &&
    sanitizeAscii(draft.image.apiKey) === "" &&
    !options.imageSaved;
  if (draft.text === saved.text && !textKeyMissing) delete out.text;
  if (draft.image === saved.image && !imageKeyMissing) delete out.image;
  return out;
}
