/**
 * Tracks a single in-flight request and its result object URL for a
 * short-lived panel (e.g. scene illustration). Ownership rules:
 * - replacing a request aborts the prior one;
 * - clearing the lifetime aborts the current request and revokes the current URL;
 * - replacing the result revokes the previous URL.
 * Race guard (stale resolution/rejection) stays with the caller via the
 * returned AbortSignal.
 */
export class RequestLifecycle {
  private abort: AbortController | null = null;
  private url: string | null = null;

  /** Abort any in-flight request and start a new one. Returns the new controller. */
  beginRequest(): AbortController {
    this.abort?.abort();
    const controller = new AbortController();
    this.abort = controller;
    return controller;
  }

  /** Abort the current request and revoke the current result URL. */
  clear(): void {
    this.abort?.abort();
    this.abort = null;
    this.revokeUrl();
  }

  /** Revoke the previous result URL and adopt the new one. Returns the new URL. */
  setResultUrl(url: string): string {
    this.revokeUrl();
    this.url = url;
    return url;
  }

  /** Current result URL, or null. */
  get currentUrl(): string | null {
    return this.url;
  }

  private revokeUrl(): void {
    if (this.url !== null) {
      URL.revokeObjectURL(this.url);
      this.url = null;
    }
  }
}
