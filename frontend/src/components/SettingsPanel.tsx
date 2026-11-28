import { type FormEvent, useState } from "react";

import {
  type ImageProvider,
  sanitizeAscii,
  type TavernSettings,
  type TextProvider,
  type Theme,
  validateSettings,
} from "../api/settings";

interface SettingsPanelProps {
  initial: TavernSettings;
  onSave: (settings: TavernSettings) => boolean;
}

const TEXT_PROVIDER_OPTIONS: ReadonlyArray<{ value: TextProvider; label: string }> = [
  { value: "server", label: "Server (env)" },
  { value: "openai", label: "OpenAI" },
  { value: "openrouter", label: "OpenRouter" },
];

const IMAGE_PROVIDER_OPTIONS: ReadonlyArray<{ value: ImageProvider; label: string }> = [
  { value: "off", label: "Off (disabled)" },
  { value: "openai", label: "OpenAI" },
  { value: "openrouter", label: "OpenRouter" },
];

const TEXT_PROVIDER_HELP: Record<string, string> = {
  server:
    "Uses the server's configured provider (OPENAI_BASE_URL) and its env-stored key. No browser key needed.",
  openai:
    "Fixed endpoint https://api.openai.com/v1. Pay-as-you-go, billed per token at OpenAI's rates. No browser key is sent to any other host.",
  openrouter:
    "Fixed endpoint https://openrouter.ai/api/v1. Pay-as-you-go, billed per token at OpenRouter's rates; model IDs are provider-prefixed (e.g. openai/gpt-4o-mini).",
  legacy:
    "Custom OpenAI-compatible endpoint (e.g. a local Ollama server). No cost — your own server. Legacy settings only; new setups should use Server, OpenAI or OpenRouter.",
};

const IMAGE_PROVIDER_HELP: Record<string, string> = {
  off: "Image generation is disabled. No requests are made.",
  openai:
    "Fixed endpoint https://api.openai.com/v1. Pay-as-you-go, billed per image at OpenAI's rates.",
  openrouter:
    "Fixed endpoint https://openrouter.ai/api/v1. Pay-as-you-go, billed per image at OpenRouter's rates; model IDs are provider-prefixed.",
};

const TEXT_MODEL_EXAMPLE: Record<string, string> = {
  server: "gpt-4o-mini",
  openai: "gpt-4o-mini",
  openrouter: "openai/gpt-4o-mini",
  legacy: "llama3",
};

const IMAGE_MODEL_EXAMPLE: Record<string, string> = {
  openai: "gpt-image-1.5",
  openrouter: "bytedance-seed/seedream-4.5",
};

/**
 * Full-page settings sections: Appearance, Text generation, Image generation.
 * Independent provider/model/key per modality. Legacy custom endpoint is only
 * shown for migrated settings and cannot be created from the dropdown.
 */
export default function SettingsPanel({ initial, onSave }: SettingsPanelProps) {
  const [draft, setDraft] = useState<TavernSettings>(initial);
  const [saved, setSaved] = useState(false);
  const [denied, setDenied] = useState(false);
  const [errors, setErrors] = useState<{ text?: string; image?: string }>({});

  const resetStatus = () => {
    setSaved(false);
    setDenied(false);
    setErrors({});
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const validation = validateSettings(draft);
    if (validation.text || validation.image) {
      setErrors(validation);
      setSaved(false);
      setDenied(false);
      return;
    }
    const ok = onSave(draft);
    setSaved(ok);
    setDenied(!ok);
  };

  const updateTheme = (theme: Theme) => {
    resetStatus();
    setDraft((prev) => ({ ...prev, theme }));
  };

  const updateText = (patch: Partial<TavernSettings["text"]>) => {
    resetStatus();
    setDraft((prev) => ({ ...prev, text: { ...prev.text, ...patch } }));
  };

  const updateImage = (patch: Partial<TavernSettings["image"]>) => {
    resetStatus();
    setDraft((prev) => ({ ...prev, image: { ...prev.image, ...patch } }));
  };

  const changeTextProvider = (provider: TextProvider) => {
    resetStatus();
    // No retention infrastructure: switching provider clears the associated
    // model/key/base URL so a stale value never leaks to a different endpoint.
    setDraft((prev) => ({
      ...prev,
      text: {
        provider,
        model: "",
        apiKey: "",
        baseUrl: provider === "legacy" ? prev.text.baseUrl : "",
      },
    }));
  };

  const changeImageProvider = (provider: ImageProvider) => {
    resetStatus();
    setDraft((prev) => ({
      ...prev,
      image: { provider, model: "", apiKey: "" },
    }));
  };

  const text = draft.text;
  const image = draft.image;
  const textNamed = text.provider === "openai" || text.provider === "openrouter";
  const imageNamed = image.provider === "openai" || image.provider === "openrouter";
  const showLegacy = text.provider === "legacy";
  const textProviderOptions = showLegacy
    ? [...TEXT_PROVIDER_OPTIONS, { value: "legacy" as TextProvider, label: "Legacy (custom base URL)" }]
    : TEXT_PROVIDER_OPTIONS;

  return (
    <div className="settings-page">
      <p className="settings-storage-warning" role="note">
        Browser storage: your API key is stored in this browser's localStorage
        (plaintext, this origin only) and sent with each request. The server
        provider uses the server's env-configured key and never sees a browser
        key.
      </p>
      <form onSubmit={handleSubmit} noValidate>
        <section className="settings-section" aria-labelledby="settings-appearance-heading">
          <h3 id="settings-appearance-heading">Appearance</h3>
          <label htmlFor="settings-theme">Theme</label>
          <select
            id="settings-theme"
            value={draft.theme}
            onChange={(event) => updateTheme(event.target.value as Theme)}
          >
            <option value="dark">Dark</option>
            <option value="light">Light</option>
            <option value="system">System</option>
          </select>
          <p className="settings-help">
            System follows your OS color-scheme preference.
          </p>
        </section>

        <section className="settings-section" aria-labelledby="settings-text-heading">
          <h3 id="settings-text-heading">Text generation</h3>
          <label htmlFor="settings-provider">Provider</label>
          <select
            id="settings-provider"
            value={text.provider}
            onChange={(event) => changeTextProvider(event.target.value as TextProvider)}
          >
            {textProviderOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <p className="settings-help">{TEXT_PROVIDER_HELP[text.provider]}</p>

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
                placeholder={text.provider === "openai" ? "sk-..." : "sk-or-..."}
                autoComplete="off"
                required
              />
            </>
          )}

          {text.provider === "legacy" && (
            <>
              <label htmlFor="settings-api-key">Legacy API key (optional)</label>
              <input
                id="settings-api-key"
                type="password"
                value={text.apiKey}
                onChange={(event) => updateText({ apiKey: sanitizeAscii(event.target.value) })}
                placeholder="sk-..."
                autoComplete="off"
              />
              <label htmlFor="settings-base-url">Base URL</label>
              <input
                id="settings-base-url"
                type="text"
                value={text.baseUrl}
                onChange={(event) => updateText({ baseUrl: sanitizeAscii(event.target.value) })}
                placeholder="http://localhost:11434/v1"
                autoComplete="off"
              />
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
          />
          <p className="settings-help">
            Manually entered model ID — e.g. <code>{TEXT_MODEL_EXAMPLE[text.provider]}</code>.{" "}
            {text.provider === "server"
              ? "Leave blank to use the server's configured model."
              : "Leave blank to use the provider's default model."}
          </p>
          {errors.text && <p className="settings-error" role="alert">{errors.text}</p>}
        </section>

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
                placeholder={image.provider === "openai" ? "sk-..." : "sk-or-..."}
                autoComplete="off"
                required
              />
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

        <div className="settings-actions">
          <button type="submit">Save settings</button>
          <p className="settings-saved" role="status">
            {saved ? "Settings saved." : ""}
          </p>
          {denied && (
            <p className="settings-error" role="alert">
              Could not save — browser storage is unavailable.
            </p>
          )}
        </div>
      </form>
    </div>
  );
}
