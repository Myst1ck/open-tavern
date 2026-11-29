import { bodyReadError, prepareRequest } from "./http.ts";
import { cachedSettings, imageSettingsHeaders } from "./settings.ts";

/** Abort in-flight image requests after this long. */
export const IMAGE_TIMEOUT_MS = 70_000;

export interface GenerateImageOptions {
  /** External abort signal (component unmount / provider change). */
  signal?: AbortSignal;
}

/**
 * Generate an image from an explicit, trimmed prompt via the selected image
 * provider. Only image-scoped headers (X-Provider/X-API-Key/X-Model) are sent;
 * text config never leaks. The off provider never sends a request. Returns the
 * decoded raster as a Blob. Throws on any failure (empty prompt, off provider,
 * abort, non-OK response, network error).
 */
export async function generateImage(
  prompt: string,
  options: GenerateImageOptions = {},
): Promise<Blob> {
  const trimmed = prompt.trim();
  if (trimmed === "") {
    throw new Error("Prompt is required");
  }
  if (options.signal?.aborted) {
    throw new Error("Aborted");
  }
  const image = cachedSettings.image;
  if (!image || image.provider === "off") {
    throw new Error("Image generation is disabled");
  }
  const headers = imageSettingsHeaders(cachedSettings);
  const { response, signal, cleanup } = await prepareRequest(
    "/images/generate",
    {
      method: "POST",
      body: JSON.stringify({ prompt: trimmed }),
      headers,
    },
    IMAGE_TIMEOUT_MS,
    { signal: options.signal },
  );
  try {
    return await response.blob();
  } catch (err) {
    throw bodyReadError(err, signal, options.signal);
  } finally {
    cleanup();
  }
}
