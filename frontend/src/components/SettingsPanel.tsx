import { type FormEvent, useRef, useState } from "react";

import {
  DEFAULT_LOCAL_IMAGE_BASE_URL,
  DEFAULT_LOCAL_TEXT_BASE_URL,
  firstInvalidCategory,
  type ImageProvider,
  sanitizeAscii,
  type SettingsCategoryId,
  type SettingsErrors,
  stripUnchangedSectionErrors,
  type TavernSettings,
  type TextProvider,
  type Theme,
  validateSettings,
} from "../api/settings";
import {
  buildCredentialOps,
  type CredentialOps,
  type CredentialStatus,
} from "../api/sync";

const SETTINGS_CATEGORIES: ReadonlyArray<{ id: SettingsCategoryId; label: string }> = [
  { id: "appearance", label: "Appearance" },
  { id: "text", label: "Text generation" },
  { id: "image", label: "Image generation" },
];

interface SettingsPanelProps {
  initial: TavernSettings;
  /**
   * Sync legacy/local save or async account sync; resolves to success. With
   * credential sync active, `ops` carries the explicit per-slot key ops
   * (set/keep/remove) computed from the draft; otherwise it is undefined.
   */
  onSave: (
    settings: TavernSettings,
    ops?: CredentialOps,
  ) => boolean | Promise<boolean>;
  /** Starting category; defaults to Appearance. */
  initialCategory?: SettingsCategoryId;
  /**
   * Credential sync status from the auth gate: null/undefined (anonymous or
   * degraded) renders the browser-only flow; `available: false` shows the
   * browser-only indication; `available: true` enables saved-key markers.
   */
  credentialSync?: CredentialStatus | null;
}

const THEME_OPTIONS: ReadonlyArray<{ value: Theme; label: string; context: string }> = [
  { value: "dark", label: "Dark", context: "Default ink-dark palette." },
  { value: "light", label: "Light", context: "Warm parchment palette." },
  {
    value: "system",
    label: "System",
    context: "System follows your OS color-scheme preference.",
  },
  {
    value: "tavern",
    label: "Candlelit Tavern",
    context: "Candlelit Tavern — a warm gold and umber night palette.",
  },
  {
    value: "arcane",
    label: "Arcane Atlas",
    context: "Arcane Atlas — a violet and ink night palette.",
  },
];

const TEXT_PROVIDER_OPTIONS: ReadonlyArray<{ value: TextProvider; label: string }> = [
  { value: "local", label: "Local (OpenAI-compatible)" },
  { value: "openai", label: "OpenAI" },
  { value: "openrouter", label: "OpenRouter" },
];

const IMAGE_PROVIDER_OPTIONS: ReadonlyArray<{ value: ImageProvider; label: string }> = [
  { value: "off", label: "Off (disabled)" },
  { value: "local", label: "Local (OpenAI-compatible)" },
  { value: "openai", label: "OpenAI" },
  { value: "openrouter", label: "OpenRouter" },
];

const TEXT_PROVIDER_HELP: Record<string, string> = {
  local:
    "Your own OpenAI-compatible server (Ollama, LM Studio, llama.cpp). No cost — your own hardware. Base URL must point at a loopback, LAN, or Tailscale host.",
  openai:
    "Fixed endpoint https://api.openai.com/v1. Pay-as-you-go, billed per token at OpenAI's rates. No browser key is sent to any other host.",
  openrouter:
    "Fixed endpoint https://openrouter.ai/api/v1. Pay-as-you-go, billed per token at OpenRouter's rates; model IDs are provider-prefixed (e.g. openai/gpt-4o-mini).",
};

const IMAGE_PROVIDER_HELP: Record<string, string> = {
  off: "Image generation is disabled. No requests are made.",
  local:
    "Your own OpenAI-compatible image server (Ollama, LM Studio, llama.cpp). No cost — your own hardware. Base URL must point at a loopback, LAN, or Tailscale host.",
  openai:
    "Fixed endpoint https://api.openai.com/v1. Pay-as-you-go, billed per image at OpenAI's rates.",
  openrouter:
    "Fixed endpoint https://openrouter.ai/api/v1. Pay-as-you-go, billed per image at OpenRouter's rates; model IDs are provider-prefixed.",
};

const TEXT_MODEL_EXAMPLE: Record<string, string> = {
  local: "llama3",
  openai: "gpt-4o-mini",
  openrouter: "openai/gpt-4o-mini",
};

const IMAGE_MODEL_EXAMPLE: Record<string, string> = {
  local: "flux.1-schnell",
  openai: "gpt-image-1.5",
  openrouter: "bytedance-seed/seedream-4.5",
};

/**
 * Full-page settings sections: Appearance, Text generation, Image generation.
 * One shared form draft across categories; a single form so saving always
 * persists the whole draft regardless of the visible category.
 */
export default function SettingsPanel({
  initial,
  onSave,
  initialCategory = "appearance",
  credentialSync = null,
}: SettingsPanelProps) {
  const [draft, setDraft] = useState<TavernSettings>(initial);
  const [category, setCategory] = useState<SettingsCategoryId>(initialCategory);
  const [saved, setSaved] = useState(false);
  const [denied, setDenied] = useState(false);
  const [errors, setErrors] = useState<SettingsErrors>({});
  const [saving, setSaving] = useState(false);
  // Staged server-side key removals (per slot); typing a new key clears them.
  const [removeText, setRemoveText] = useState(false);
  const [removeImage, setRemoveImage] = useState(false);
  const savingRef = useRef(false);
  const savedDraftRef = useRef(initial);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  // Hydrated key values, captured once: a slot whose draft key still equals
  // its hydrated value was never edited by the user, so a legacy pre-filled
  // local key is never auto-uploaded to the account.
  const textKeyBaselineRef = useRef(initial.text.apiKey);
  const imageKeyBaselineRef = useRef(initial.image.apiKey);

  const sync = credentialSync !== null && credentialSync.available ? credentialSync : null;
  const textSaved = sync !== null && sync.text.saved;
  const imageSaved = sync !== null && sync.image.saved;

  const resetStatus = () => {
    setSaved(false);
    setDenied(false);
    setErrors({});
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (savingRef.current) return;
    // Unconfigured or locally missing credentials must not block theme-only
    // saves; unchanged named-provider slots with a blank key and no saved key
    // (e.g. right after a removal) still surface their error.
    const validation = stripUnchangedSectionErrors(
      validateSettings(draft, { textSaved, imageSaved }),
      draft,
      savedDraftRef.current,
      { textSaved, imageSaved },
    );
    const invalid = firstInvalidCategory(validation);
    if (invalid) {
      setErrors(validation);
      // Reveal the first invalid category so the error is never reported
      // against a hidden field; the form is noValidate, so the browser
      // cannot block or focus hidden inputs either.
      setCategory(invalid);
      setSaved(false);
      setDenied(false);
      return;
    }
    // Awaited so an account sync (server PUT) reports its real outcome;
    // a synchronous local save resolves immediately.
    savingRef.current = true;
    setSaving(true);
    try {
      const ops = sync === null ? undefined : buildCredentialOps({
        textEdited: draft.text.apiKey !== textKeyBaselineRef.current,
        textKey: draft.text.apiKey,
        removeText,
        imageEdited: draft.image.apiKey !== imageKeyBaselineRef.current,
        imageKey: draft.image.apiKey,
        removeImage,
      });
      const ok = await onSave(draft, ops);
      if (ok) {
        // Server confirmed: clear the local copies of the slots whose key
        // moved to (or away from) the account and re-baseline so an untouched
        // field never re-uploads. Failed saves keep the typed input and the
        // local copies exactly as they were.
        const nextDraft: TavernSettings = ops === undefined ? draft : {
          ...draft,
          text: ops.text.action === "keep" ? draft.text : { ...draft.text, apiKey: "" },
          image: ops.image.action === "keep" ? draft.image : { ...draft.image, apiKey: "" },
        };
        savedDraftRef.current = nextDraft;
        textKeyBaselineRef.current = nextDraft.text.apiKey;
        imageKeyBaselineRef.current = nextDraft.image.apiKey;
        if (nextDraft !== draft) setDraft(nextDraft);
        setRemoveText(false);
        setRemoveImage(false);
      }
      if (draftRef.current === draft) {
        setSaved(ok);
        setDenied(!ok);
      }
    } catch {
      if (draftRef.current === draft) setDenied(true);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const updateTheme = (theme: Theme) => {
    resetStatus();
    setDraft((prev) => ({ ...prev, theme }));
  };

  const updateText = (patch: Partial<TavernSettings["text"]>) => {
    resetStatus();
    // Typing a new key overrides a staged removal.
    if (patch.apiKey !== undefined) setRemoveText(false);
    setDraft((prev) => ({ ...prev, text: { ...prev.text, ...patch } }));
  };

  const updateImage = (patch: Partial<TavernSettings["image"]>) => {
    resetStatus();
    if (patch.apiKey !== undefined) setRemoveImage(false);
    setDraft((prev) => ({ ...prev, image: { ...prev.image, ...patch } }));
  };

  const changeTextProvider = (provider: TextProvider) => {
    resetStatus();
    setRemoveText(false);
    // No retention infrastructure: switching provider clears the associated
    // model/key/base URL so a stale value never leaks to a different endpoint.
    setDraft((prev) => ({
      ...prev,
      text: {
        provider,
        model: "",
        apiKey: "",
        baseUrl: provider === "local" ? DEFAULT_LOCAL_TEXT_BASE_URL : "",
      },
    }));
  };

  const changeImageProvider = (provider: ImageProvider) => {
    resetStatus();
    setRemoveImage(false);
    setDraft((prev) => ({
      ...prev,
      image: {
        provider,
        model: "",
        apiKey: "",
        baseUrl: provider === "local" ? DEFAULT_LOCAL_IMAGE_BASE_URL : "",
      },
    }));
  };

  const text = draft.text;
  const image = draft.image;
  const textNamed = text.provider === "openai" || text.provider === "openrouter";
  const imageNamed = image.provider === "openai" || image.provider === "openrouter";

  return (
    <div className="settings-page">
      <p className="settings-storage-warning" role="note">
        {sync !== null
          ? "Keys you save to your account work on every device you sign in on. Saved keys are stored with your account and never shown again; leave a key field blank to keep the saved key."
          : credentialSync !== null
            ? "Account key sync is unavailable — keys stay in this browser (browser-only). Existing browser-only keys are not copied automatically."
            : "Browser storage: your API key is stored in this browser's localStorage (plaintext, this origin only). Generation requests send it to the server for forwarding to your provider; the server does not store it."}
      </p>
      <form onSubmit={handleSubmit} noValidate>
        <div className="settings-categories" role="group" aria-label="Settings sections">
          {SETTINGS_CATEGORIES.map((item) => {
            const selected = category === item.id;
            const flagged =
              (item.id === "text" && errors.text !== undefined) ||
              (item.id === "image" && errors.image !== undefined);
            return (
              <button
                key={item.id}
                type="button"
                className={`settings-category${selected ? " active" : ""}`}
                aria-pressed={selected}
                onClick={() => setCategory(item.id)}
              >
                {item.label}
                {flagged && (
                  <span className="settings-category-flag" aria-hidden="true">!</span>
                )}
              </button>
            );
          })}
        </div>
        {category === "appearance" && (
        <section className="settings-section" aria-labelledby="settings-appearance-heading">
          <h3 id="settings-appearance-heading">Appearance</h3>
          <label htmlFor="settings-theme">Theme</label>
          <select
            id="settings-theme"
            value={draft.theme}
            aria-describedby="settings-theme-context"
            onChange={(event) => updateTheme(event.target.value as Theme)}
          >
            {THEME_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <p className="settings-help" id="settings-theme-context">
            {THEME_OPTIONS.find((opt) => opt.value === draft.theme)?.context}
          </p>
        </section>
        )}

        {category === "text" && (
        <section className="settings-section" aria-labelledby="settings-text-heading">
          <h3 id="settings-text-heading">Text generation</h3>
          <label htmlFor="settings-provider">Provider</label>
          <select
            id="settings-provider"
            value={text.provider}
            onChange={(event) => changeTextProvider(event.target.value as TextProvider)}
          >
            {TEXT_PROVIDER_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <p className="settings-help">{TEXT_PROVIDER_HELP[text.provider]}</p>

          {text.provider === "local" && (
            <>
              <label htmlFor="settings-base-url">Base URL</label>
              <input
                id="settings-base-url"
                type="text"
                value={text.baseUrl}
                onChange={(event) => updateText({ baseUrl: sanitizeAscii(event.target.value) })}
                placeholder="http://localhost:11434/v1"
                autoComplete="off"
                required
              />
              <label htmlFor="settings-api-key">API key (optional)</label>
              <input
                id="settings-api-key"
                type="password"
                value={text.apiKey}
                onChange={(event) => updateText({ apiKey: sanitizeAscii(event.target.value) })}
                placeholder={textSaved ? "Leave blank to keep saved key" : "sk-..."}
                autoComplete="off"
              />
              {sync !== null && textSaved && !removeText && (
                <>
                  <p className="settings-saved" role="note">Saved to account</p>
                  <button
                    type="button"
                    className="settings-key-remove"
                    onClick={() => setRemoveText(true)}
                  >
                    Remove key from account
                  </button>
                </>
              )}
              {sync !== null && textSaved && removeText && (
                <>
                  <p className="settings-help">Will be removed on save</p>
                  <button
                    type="button"
                    className="settings-key-remove"
                    onClick={() => setRemoveText(false)}
                  >
                    Undo removal
                  </button>
                </>
              )}
            </>
          )}

          {textNamed && (
            <>
              <label htmlFor="settings-api-key">
                {text.provider === "openai" ? "OpenAI API key" : "OpenRouter API key"}
              </label>
              <input
                id="settings-api-key"
                type="password"
                value={text.apiKey}
                onChange={(event) => updateText({ apiKey: sanitizeAscii(event.target.value) })}
                placeholder={textSaved
                  ? "Leave blank to keep saved key"
                  : text.provider === "openai" ? "sk-..." : "sk-or-..."}
                autoComplete="off"
              />
              {sync !== null && textSaved && !removeText && (
                <>
                  <p className="settings-saved" role="note">Saved to account</p>
                  <button
                    type="button"
                    className="settings-key-remove"
                    onClick={() => setRemoveText(true)}
                  >
                    Remove key from account
                  </button>
                </>
              )}
              {sync !== null && textSaved && removeText && (
                <>
                  <p className="settings-help">Will be removed on save</p>
                  <button
                    type="button"
                    className="settings-key-remove"
                    onClick={() => setRemoveText(false)}
                  >
                    Undo removal
                  </button>
                </>
              )}
            </>
          )}

          <label htmlFor="settings-text-model">Model</label>
          <input
            id="settings-text-model"
            type="text"
            value={text.model}
            onChange={(event) => updateText({ model: sanitizeAscii(event.target.value) })}
            placeholder={TEXT_MODEL_EXAMPLE[text.provider]}
            autoComplete="off"
            required={text.provider === "local"}
          />
          <p className="settings-help">
            Manually entered model ID — e.g. <code>{TEXT_MODEL_EXAMPLE[text.provider]}</code>.{" "}
            {text.provider === "local"
              ? "Required for local servers."
              : "Leave blank to use the provider's default model."}
          </p>
          {errors.text && <p className="settings-error" role="alert">{errors.text}</p>}
        </section>
        )}

        {category === "image" && (
        <section className="settings-section" aria-labelledby="settings-image-heading">
          <h3 id="settings-image-heading">Image generation</h3>
          <label htmlFor="settings-image-provider">Provider</label>
          <select
            id="settings-image-provider"
            value={image.provider}
            onChange={(event) => changeImageProvider(event.target.value as ImageProvider)}
          >
            {IMAGE_PROVIDER_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <p className="settings-help">{IMAGE_PROVIDER_HELP[image.provider]}</p>

          {image.provider === "local" && (
            <>
              <label htmlFor="settings-image-base-url">Base URL</label>
              <input
                id="settings-image-base-url"
                type="text"
                value={image.baseUrl}
                onChange={(event) => updateImage({ baseUrl: sanitizeAscii(event.target.value) })}
                placeholder="http://localhost:8000/v1"
                autoComplete="off"
                required
              />
              <label htmlFor="settings-image-api-key">API key (optional)</label>
              <input
                id="settings-image-api-key"
                type="password"
                value={image.apiKey}
                onChange={(event) => updateImage({ apiKey: sanitizeAscii(event.target.value) })}
                placeholder={imageSaved ? "Leave blank to keep saved key" : "sk-..."}
                autoComplete="off"
              />
              {sync !== null && imageSaved && !removeImage && (
                <>
                  <p className="settings-saved" role="note">Saved to account</p>
                  <button
                    type="button"
                    className="settings-key-remove"
                    onClick={() => setRemoveImage(true)}
                  >
                    Remove key from account
                  </button>
                </>
              )}
              {sync !== null && imageSaved && removeImage && (
                <>
                  <p className="settings-help">Will be removed on save</p>
                  <button
                    type="button"
                    className="settings-key-remove"
                    onClick={() => setRemoveImage(false)}
                  >
                    Undo removal
                  </button>
                </>
              )}
            </>
          )}

          {imageNamed && (
            <>
              <label htmlFor="settings-image-api-key">
                {image.provider === "openai" ? "OpenAI image API key" : "OpenRouter image API key"}
              </label>
              <input
                id="settings-image-api-key"
                type="password"
                value={image.apiKey}
                onChange={(event) => updateImage({ apiKey: sanitizeAscii(event.target.value) })}
                placeholder={imageSaved
                  ? "Leave blank to keep saved key"
                  : image.provider === "openai" ? "sk-..." : "sk-or-..."}
                autoComplete="off"
              />
              {sync !== null && imageSaved && !removeImage && (
                <>
                  <p className="settings-saved" role="note">Saved to account</p>
                  <button
                    type="button"
                    className="settings-key-remove"
                    onClick={() => setRemoveImage(true)}
                  >
                    Remove key from account
                  </button>
                </>
              )}
              {sync !== null && imageSaved && removeImage && (
                <>
                  <p className="settings-help">Will be removed on save</p>
                  <button
                    type="button"
                    className="settings-key-remove"
                    onClick={() => setRemoveImage(false)}
                  >
                    Undo removal
                  </button>
                </>
              )}
            </>
          )}

          {image.provider !== "off" && (
            <>
              <label htmlFor="settings-image-model">Image model</label>
              <input
                id="settings-image-model"
                type="text"
                value={image.model}
                onChange={(event) => updateImage({ model: sanitizeAscii(event.target.value) })}
                placeholder={IMAGE_MODEL_EXAMPLE[image.provider]}
                autoComplete="off"
                required
              />
              <p className="settings-help">
                Manually entered image model ID — e.g. <code>{IMAGE_MODEL_EXAMPLE[image.provider]}</code>.
                Image models are separate from text models.
              </p>
            </>
          )}
          {errors.image && <p className="settings-error" role="alert">{errors.image}</p>}
        </section>
        )}

        <div className="settings-actions">
          <button type="submit" disabled={saving}>Save settings</button>
          <p className="settings-saved" role="status">
            {saved ? "Settings saved." : ""}
          </p>
          {denied && (
            <p className="settings-error" role="alert">
              Could not save settings. Check your connection and browser storage, then retry.
            </p>
          )}
        </div>
      </form>
    </div>
  );
}
