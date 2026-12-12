/**
 * Account API client: register/login/me/logout. Responses carry the opaque
 * bearer token plus the account summary; the caller stores the token (see
 * auth-session) — this module has no session side effects of its own.
 */

import { request } from "./http.ts";

export interface AuthUser {
  id: string;
  username: string;
}

export interface AuthResult {
  token: string;
  user: AuthUser;
}

/** Create an account; returns its first token (201). */
export function registerAccount(username: string, password: string): Promise<AuthResult> {
  return request<AuthResult>("/auth/register", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

/** Exchange credentials for a token; rejects with a 401 ApiError on mismatch. */
export function loginAccount(username: string, password: string): Promise<AuthResult> {
  return request<AuthResult>("/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

/** Resolve the current token's account; 401 when missing/invalid/expired. */
export function fetchMe(): Promise<AuthUser> {
  return request<AuthUser>("/auth/me");
}

/**
 * Revoke the token server-side. `token` is passed explicitly so a sign-out can
 * revoke the right credential even while the store is already cleared. Errors
 * are the caller's to swallow: local sign-out must proceed regardless.
 */
export function logoutAccount(token: string | null): Promise<unknown> {
  return request("/auth/logout", {
    method: "POST",
    headers: token !== null ? { Authorization: `Bearer ${token}` } : undefined,
  });
}
