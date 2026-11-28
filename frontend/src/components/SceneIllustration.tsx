import { type FormEvent,useEffect, useRef, useState } from "react";

import { generateImage } from "../api/images";
import type { ImageSettings } from "../api/settings";
import { RequestLifecycle } from "../request-lifecycle";

const MAX_PROMPT_CHARS = 2000;

interface SceneIllustrationProps {
  image: ImageSettings;
}

type Status = "idle" | "loading";

/**
 * Compact scene-illustration panel for the campaign tab. Props are derived
 * from the saved image settings; the component never reads localStorage.
 * Draft prompt survives visiting Settings (App keeps this panel mounted) as
 * long as the image config is unchanged. Config change or unmount aborts the
 * in-flight request and clears stale results/object URLs.
 */
export default function SceneIllustration({ image }: SceneIllustrationProps) {
  const [draft, setDraft] = useState("");
  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<string | null>(null);
  const lifecycleRef = useRef(new RequestLifecycle());

  // Config change or unmount: abort in-flight request, clear stale result.
  useEffect(() => {
    const lifecycle = lifecycleRef.current;
    lifecycle.clear();
    setResultUrl(null);
    setStatus("idle");
    setError(null);
    return () => {
      lifecycle.clear();
    };
  }, [image.provider, image.model, image.apiKey, image.baseUrl]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draft.trim();
    if (trimmed.length < 1 || trimmed.length > MAX_PROMPT_CHARS) {
      setError(`Prompt must be 1-${MAX_PROMPT_CHARS} characters.`);
      return;
    }
    const controller = lifecycleRef.current.beginRequest();
    setStatus("loading");
    setError(null);
    try {
      const blob = await generateImage(trimmed, { signal: controller.signal });
      if (controller.signal.aborted) return; // race guard: stale resolution
      const url = URL.createObjectURL(blob);
      lifecycleRef.current.setResultUrl(url);
      setResultUrl(url);
      setStatus("idle");
    } catch (err) {
      if (controller.signal.aborted) return; // race guard: stale rejection
      setStatus("idle");
      setError(err instanceof Error ? err.message : "Image generation failed");
    }
  };

  if (image.provider === "off") {
    return (
      <details className="scene-illustration">
        <summary>Scene illustration</summary>
        <p className="muted scene-illustration-off">
          Image generation is off. Enable it in Settings → Image generation.
        </p>
      </details>
    );
  }

  const busy = status === "loading";

  return (
    <details className="scene-illustration">
      <summary>Scene illustration</summary>
      <form
        className="scene-illustration-form"
        onSubmit={handleSubmit}
        aria-busy={busy}
        aria-label="Scene illustration"
      >
        <label htmlFor="scene-illustration-prompt">Prompt</label>
        <textarea
          id="scene-illustration-prompt"
          className="scene-illustration-prompt"
          value={draft}
          maxLength={MAX_PROMPT_CHARS}
          rows={3}
          placeholder="Describe the scene…"
          onChange={(event) => setDraft(event.target.value)}
        />
        <p className="muted scene-illustration-note">
          Prompts are sent to the configured image provider ({image.provider});
          the API key is never stored in the page.{" "}
          {image.provider === "local"
            ? "No cost — your own hardware."
            : "Pay-as-you-go, billed per image at the provider's rates."}
        </p>
        <button type="submit" className="scene-illustration-generate" disabled={busy}>
          {busy ? "Generating…" : "Generate"}
        </button>
        <p role="status" aria-live="polite" className="scene-illustration-status">
          {busy ? "Generating image…" : resultUrl ? "Image ready." : ""}
        </p>
        <p role="alert" className="error scene-illustration-error">
          {error ?? ""}
        </p>
        {resultUrl !== null && (
          <img
            className="scene-illustration-image"
            src={resultUrl}
            alt="Generated scene illustration"
          />
        )}
      </form>
    </details>
  );
}
