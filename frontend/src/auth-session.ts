/**
 * Tab-scoped auth session: the opaque bearer token lives in this tab's
 * sessionStorage only (never localStorage, never a cookie, never a URL).
 * A module-level mirror keeps an in-memory session when storage is denied.
 *
 * The auth epoch counts account switches: every store/clear bumps it, so an
 * in-flight request or save that completes after a switch can detect that it
 * belongs to a previous account and drop its result instead of mutating the
 * next account's state.
 */

const TOKEN_KEY = "open-tavern-token";

export interface Account {
  id: string;
  username: string;
}

let memoryToken: string | null = null;
let memoryAuthoritative = false;
let epoch = 0;

/** Current account-generation counter; bumped on every store/clear. */
export function getAuthEpoch(): number {
  return epoch;
}

/** Store the opaque token for this tab (bumps the auth epoch). */
export function storeToken(token: string): void {
  epoch += 1;
  memoryToken = token;
  memoryAuthoritative = true;
  try {
    sessionStorage.setItem(TOKEN_KEY, token);
  } catch {
    // Storage denied (private mode): the memory mirror carries the session.
  }
}

/** Drop the token and invalidate any in-flight work (bumps the auth epoch). */
export function clearStoredToken(): void {
  epoch += 1;
  memoryToken = null;
  memoryAuthoritative = true;
  try {
    sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // Storage denied: nothing to remove beyond the mirror.
  }
}

/** The stored token, or null when signed out. Never throws. */
export function getStoredToken(): string | null {
  if (memoryAuthoritative) return memoryToken;
  try {
    const stored = sessionStorage.getItem(TOKEN_KEY);
    if (stored !== null && stored !== "") {
      return stored;
    }
  } catch {
    // Storage denied: fall through to the memory mirror.
  }
  return memoryToken;
}

/** Authorization header for API calls; empty when signed out. */
export function authHeaders(): Record<string, string> {
  const token = getStoredToken();
  return token !== null ? { Authorization: `Bearer ${token}` } : {};
}
