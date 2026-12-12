import { authHeaders, getAuthEpoch, getStoredToken } from "../auth-session.ts";
import { cachedSettings, settingsHeaders } from "./settings.ts";

// API calls are same-origin. When the app is served under a subpath (e.g.
// /tavern/ via tailscale serve), Vite's BASE_URL carries that prefix, so
// absolute paths like /world/generate become /tavern/world/generate.
// VITE_API_BASE_URL overrides this for split-origin deployments.
const DEFAULT_BASE_URL = import.meta.env?.BASE_URL ?? "/";

const API_BASE_URL = (() => {
  const raw = (import.meta.env?.VITE_API_BASE_URL ?? DEFAULT_BASE_URL).replace(
    /\/+$/,
    "",
  );
  // Root serving yields "" or "/" — both mean no prefix.
  return raw === "/" ? "" : raw;
})();

/** Abort in-flight fetches after this long to avoid hanging requests. */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * LLM-backed endpoints can take far longer than cheap reads; give them a
 * generous ceiling so generation is not aborted mid-flight.
 */
export const LLM_TIMEOUT_MS = 120_000;

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** Shown when the total request budget elapses before a response arrives. */
const TIMEOUT_MESSAGE =
  "Request timed out — the storyteller took too long. Try again.";

/**
 * Session-expiry hook: the auth gate registers this to drop back to sign-in.
 * Null when nobody is listening (tests, pre-gate renders).
 */
let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

/**
 * Fire the expiry hook only while the token that earned the 401 is still the
 * stored one: a stale response from a previous account (token replaced by a
 * switch or a cleared logout) must never sign out the next account.
 */
function maybeNotifyUnauthorized(sentToken: string | null, epoch: number): void {
  if (sentToken === null || sentToken !== getStoredToken() || epoch !== getAuthEpoch()) {
    return;
  }
  unauthorizedHandler?.();
}

/**
 * Shared request preamble for buffered and streaming calls. Sends the request
 * with the settings headers, turns a non-OK response into an `ApiError` carrying
 * the backend's `detail`, and hands the caller the abort `signal`, the timer,
 * and a `cleanup` so the budget covers the whole call — a buffered caller
 * clears the timer after parsing the body, a streaming caller only after the
 * stream finishes. `cleanup()` is idempotent: it clears the internal timer and
 * removes the caller abort listener. Callers MUST call `cleanup()` when done.
 */
export interface RequestOptions {
  /** LLM-backed call: attach text-scoped settings headers. */
  llm?: boolean;
  /** External abort signal (component unmount / provider change). */
  signal?: AbortSignal;
}

export interface PreparedRequest {
  response: Response;
  timer: number;
  signal: AbortSignal;
  /** Idempotent: clear the internal timer and remove the caller abort listener. */
  cleanup: () => void;
}

export async function prepareRequest(
  path: string,
  init: RequestInit = {},
  timeoutMs: number = REQUEST_TIMEOUT_MS,
  options: RequestOptions = {},
): Promise<PreparedRequest> {
  const controller = new AbortController();
  const external = options.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) {
      controller.abort();
    } else {
      external.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearTimeout(timer);
    external?.removeEventListener("abort", onExternalAbort);
  };
  try {
    // Capture the token at send time: the 401 expiry check compares against
    // this snapshot, so a response that outlives an account switch is stale.
    const epoch = getAuthEpoch();
    const headers = new Headers({
      "Content-Type": "application/json",
      ...authHeaders(),
      ...(options.llm ? settingsHeaders(cachedSettings) : {}),
    });
    new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    const authorization = headers.get("authorization");
    const sentToken = authorization?.match(/^Bearer (.+)$/i)?.[1] ?? null;
    const response = await fetch(`${API_BASE_URL}${path}`, {
      ...init,
      signal: controller.signal,
      headers,
    });
    if (epoch !== getAuthEpoch()) throw new Error("Session changed");
    if (!response.ok) {
      // Game/settings 401s mean the session expired or was revoked elsewhere;
      // credential endpoints own their 401s as form errors.
      if (response.status === 401 && !path.startsWith("/auth/")) {
        maybeNotifyUnauthorized(sentToken, epoch);
      }
      throw new ApiError(response.status, await errorDetail(response));
    }
    return { response, timer, signal: controller.signal, cleanup };
  } catch (err) {
    cleanup();
    // The timer aborts the fetch; surface a readable message instead of the
    // raw DOMException text ("signal is aborted without reason"). An external
    // abort is a caller-driven cancellation, not a timeout.
    if (controller.signal.aborted) {
      if (external?.aborted) {
        throw new Error("Aborted");
      }
      throw new ApiError(0, TIMEOUT_MESSAGE);
    }
    throw err;
  }
}

/**
 * Map a body-read failure to the same semantics as the preamble: an external
 * abort is a clean "Aborted", an internal timeout is the TIMEOUT_MESSAGE
 * ApiError, anything else propagates unchanged.
 */
export function bodyReadError(
  err: unknown,
  signal: AbortSignal,
  external: AbortSignal | undefined,
): unknown {
  if (signal.aborted) {
    if (external?.aborted) {
      return new Error("Aborted");
    }
    return new ApiError(0, TIMEOUT_MESSAGE);
  }
  return err;
}

export async function request<T>(
  path: string,
  init: RequestInit = {},
  timeoutMs: number = REQUEST_TIMEOUT_MS,
  options: RequestOptions = {},
): Promise<T> {
  const epoch = getAuthEpoch();
  const { response, signal, cleanup } = await prepareRequest(
    path,
    init,
    timeoutMs,
    options,
  );
  try {
    if (response.status === 204) {
      return undefined as T;
    }
    const result = (await response.json()) as T;
    if (epoch !== getAuthEpoch()) throw new Error("Session changed");
    return result;
  } catch (err) {
    // The timer aborts the request; surface a readable message instead of the
    // raw DOMException text ("signal is aborted without reason").
    throw bodyReadError(err, signal, options.signal);
  } finally {
    cleanup();
  }
}

async function errorDetail(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { detail?: unknown };
    if (typeof body.detail === "string") {
      return body.detail;
    }
  } catch {
    // Non-JSON error body; fall through to the status text.
  }
  // ``statusText`` is empty on HTTP/2, which would surface a blank error.
  return response.statusText !== ""
    ? response.statusText
    : `Request failed (HTTP ${response.status})`;
}
