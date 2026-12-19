/**
 * Account settings sync. The server is the source of truth for the whitelisted
 * preferences (theme, provider, model, baseUrl). API keys are retained in
 * localStorage scoped to the signed-in account (`open-tavern-account-keys:<id>`);
 * with credential sync available, a key the user explicitly saves to the account
 * (PUT /settings/credentials) is stored server-side and its local copy is
 * cleared. The legacy anonymous `open-tavern-settings` entry is left untouched
 * and is never imported into an account.
 */

import { request } from "./http.ts";
import {
  DEFAULT_SETTINGS,
  normalizeV2,
  sanitizeHeaderValue,
  type TavernSettings,
} from "./settings.ts";

/** Shape returned by GET /settings (no secret fields, by construction). */
export interface ServerSettings {
  theme: string;
  text: { provider: string; model: string; baseUrl: string };
  image: { provider: string; model: string; baseUrl: string };
}

/** Browser-only key material for one account. */
export interface AccountKeys {
  textApiKey: string;
  imageApiKey: string;
}

const ACCOUNT_KEYS_PREFIX = "open-tavern-account-keys:";

function accountKeysKey(accountId: string): string {
  return `${ACCOUNT_KEYS_PREFIX}${accountId}`;
}

/**
 * Fetch the signed-in account's synced settings. Throws ApiError on failure —
 * the caller decides the fallback (defaults + local keys) and must not clobber
 * the server copy.
 */
export function fetchAccountSettings(): Promise<ServerSettings> {
  return request<ServerSettings>("/settings");
}

/**
 * The syncable subset of a settings draft: theme plus each provider's
 * model/base URL. API keys are deliberately absent — the backend whitelist
 * rejects extra fields, so the request body can never carry a key.
 */
export function serverSettingsBody(settings: TavernSettings): Record<string, unknown> {
  return {
    theme: settings.theme,
    text: {
      provider: settings.text.provider,
      model: settings.text.model,
      baseUrl: settings.text.baseUrl,
    },
    image: {
      provider: settings.image.provider,
      model: settings.image.model,
      baseUrl: settings.image.baseUrl,
    },
  };
}

/**
 * Persist the whitelisted preferences. `token` binds the request to the account
 * that started the save: a save begun under one account and completed after a
 * switch carries the old (revoked) token and is rejected, never applied to the
 * next account.
 */
export function pushAccountSettings(
  settings: TavernSettings,
  token: string,
): Promise<ServerSettings> {
  return request<ServerSettings>("/settings", {
    method: "PUT",
    body: JSON.stringify(serverSettingsBody(settings)),
    headers: { Authorization: `Bearer ${token}` },
  });
}

/**
 * Build the effective settings: server preferences plus this account's locally
 * retained keys. Invalid server values fall back through the shared normalizer;
 * a null server payload (never saved / load failed) yields the defaults.
 */
export function mergeAccountSettings(
  server: ServerSettings | null,
  keys: AccountKeys,
): TavernSettings {
  const base = server ?? DEFAULT_SETTINGS;
  const text = (base.text ?? {}) as Record<string, unknown>;
  const image = (base.image ?? {}) as Record<string, unknown>;
  return normalizeV2({
    version: 2,
    theme: base.theme,
    text: {
      provider: text.provider,
      model: text.model,
      apiKey: keys.textApiKey,
      baseUrl: text.baseUrl,
    },
    image: {
      provider: image.provider,
      model: image.model,
      apiKey: keys.imageApiKey,
      baseUrl: image.baseUrl,
    },
  });
}

/** Read one account's retained keys. Never throws; corrupt storage reads empty. */
export function loadAccountKeys(accountId: string): AccountKeys {
  try {
    const raw = localStorage.getItem(accountKeysKey(accountId));
    if (raw === null) {
      return { textApiKey: "", imageApiKey: "" };
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      textApiKey:
        typeof parsed?.textApiKey === "string"
          ? sanitizeHeaderValue(parsed.textApiKey)
          : "",
      imageApiKey:
        typeof parsed?.imageApiKey === "string"
          ? sanitizeHeaderValue(parsed.imageApiKey)
          : "",
    };
  } catch {
    return { textApiKey: "", imageApiKey: "" };
  }
}

/**
 * Retain one account's keys in localStorage. Returns false when the write is
 * denied; the server copy is unaffected either way (keys are never synced).
 */
export function saveAccountKeys(accountId: string, keys: AccountKeys): boolean {
  try {
    localStorage.setItem(
      accountKeysKey(accountId),
      JSON.stringify({
        textApiKey: sanitizeHeaderValue(keys.textApiKey),
        imageApiKey: sanitizeHeaderValue(keys.imageApiKey),
      }),
    );
    return true;
  } catch {
    return false;
  }
}

/** Per-slot credential state on the server (GET /settings/credentials). */
export interface CredentialSlotStatus {
  saved: boolean;
}

/**
 * Credential sync status: whether the signed-in account can sync keys at all,
 * and per slot whether a key is saved server-side. `available: false` (or a
 * null status) means browser-only keys; existing local keys are never copied
 * up automatically.
 */
export interface CredentialStatus {
  available: boolean;
  text: CredentialSlotStatus;
  image: CredentialSlotStatus;
}

/**
 * One slot's credential operation for PUT /settings/credentials:
 * `set` uploads a newly typed key, `keep` leaves the saved key untouched
 * (also the outcome of a blank replacement field), `remove` deletes it.
 */
export type CredentialOp =
  | { action: "set"; apiKey: string }
  | { action: "keep" }
  | { action: "remove" };

export interface CredentialOps {
  text: CredentialOp;
  image: CredentialOp;
}

export interface CredentialOpsInput {
  /** Slot key differs from the hydrated initial value (user actually typed). */
  textEdited: boolean;
  textKey: string;
  removeText: boolean;
  imageEdited: boolean;
  imageKey: string;
  removeImage: boolean;
}

/** Response of PUT /settings/credentials: synced settings + credential status. */
export interface CredentialSaveResult {
  credentials?: {
    text?: { saved?: boolean };
    image?: { saved?: boolean };
  };
}

/**
 * Pure per-slot op builder. A staged removal wins; otherwise only a
 * user-edited, non-blank key is uploaded (`set`). An unchanged legacy local
 * key, a blank replacement field and an edited-but-blank slot all produce
 * `keep` — legacy keys are never auto-uploaded.
 */
export function buildCredentialOps(input: CredentialOpsInput): CredentialOps {
  const slot = (edited: boolean, key: string, remove: boolean): CredentialOp => {
    if (remove) return { action: "remove" };
    if (edited && sanitizeHeaderValue(key) !== "") {
      return { action: "set", apiKey: key };
    }
    return { action: "keep" };
  };
  return {
    text: slot(input.textEdited, input.textKey, input.removeText),
    image: slot(input.imageEdited, input.imageKey, input.removeImage),
  };
}

/**
 * The credential-sync request body: the settings whitelist (theme + per-slot
 * provider/model/baseUrl — never the draft's apiKey field) plus the explicit
 * per-slot credential ops.
 */
export function credentialSettingsBody(
  settings: TavernSettings,
  ops: CredentialOps,
): Record<string, unknown> {
  return {
    ...serverSettingsBody(settings),
    credentials: { text: ops.text, image: ops.image },
  };
}

/**
 * Fetch the signed-in account's credential status. `token` binds the request
 * to the account that started the restore, so a late answer from a previous
 * account is rejected instead of describing the next one.
 */
export function getCredentialStatus(token: string): Promise<CredentialStatus> {
  return request<CredentialStatus>("/settings/credentials", {
    headers: { Authorization: `Bearer ${token}` },
  });
}

/**
 * Persist whitelisted settings plus explicit per-slot credential ops in one
 * call. `token` binds the request to the account that started the save; the
 * caller must re-check the epoch/token before applying the result.
 */
export function putCredentialSettings(
  token: string,
  body: Record<string, unknown>,
): Promise<CredentialSaveResult> {
  return request<CredentialSaveResult>("/settings/credentials", {
    method: "PUT",
    body: JSON.stringify(body),
    headers: { Authorization: `Bearer ${token}` },
  });
}
