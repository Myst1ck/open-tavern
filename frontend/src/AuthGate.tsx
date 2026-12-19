import { useCallback, useEffect, useRef, useState } from "react";

import { type AuthResult, fetchMe, logoutAccount } from "./api/auth";
import { setUnauthorizedHandler } from "./api/http";
import { applyEffectiveSettings, DEFAULT_SETTINGS } from "./api/settings";
import {
  type CredentialStatus,
  fetchAccountSettings,
  getCredentialStatus,
  loadAccountKeys,
  mergeAccountSettings,
} from "./api/sync";
import App from "./App";
import {
  type Account,
  clearStoredToken,
  getAuthEpoch,
  getStoredToken,
  storeToken,
} from "./auth-session";
import SignInView from "./components/SignInView";
import UpdateToast from "./components/UpdateToast";
import { applyTheme } from "./theme";

type GateState =
  | { status: "checking" }
  | { status: "restore-failed" }
  | { status: "signed-out"; notice: string | null }
  | {
      status: "signed-in";
      account: Account;
      settings: ReturnType<typeof mergeAccountSettings>;
      /** null when the status fetch failed: the app degrades to browser-only. */
      credentialStatus: CredentialStatus | null;
    };

/**
 * Retire the pre-accounts service-worker API cache. Old builds cached read
 * endpoints per anonymous user; with accounts those cached bodies belong to
 * whoever was signed in when they were written. Best-effort delete before the
 * authenticated app opens and again on transitions — the update prompt (and
 * the backend's no-store responses) are untouched.
 */
async function retireLegacyApiCache(): Promise<void> {
  try {
    if (typeof caches !== "undefined" && typeof caches.delete === "function") {
      await caches.delete("api-cache");
    }
  } catch {
    // No CacheStorage (or denied): nothing to retire.
  }
}

/**
 * Root gate: nothing of the game renders until authentication AND settings
 * restoration resolve. Sign-in is inline (existing theme); sign-out is an
 * account control inside the app header (no modal). The service-worker
 * update toast is the one exception: it renders in every state so the
 * update prompt also works before sign-in.
 */
export default function AuthGate() {
  const [state, setState] = useState<GateState>(() =>
    getStoredToken() !== null ? { status: "checking" } : { status: "signed-out", notice: null },
  );
  const attemptRef = useRef(0);

  /**
   * Do not open the app with fallback settings after a failed restore: a save
   * would overwrite the server copy. Retry the whole restore instead.
   */
  const restore = useCallback(async (knownAccount?: Account) => {
    const attempt = ++attemptRef.current;
    const epoch = getAuthEpoch();
    const current = () => attempt === attemptRef.current && epoch === getAuthEpoch();
    setState({ status: "checking" });
    try {
      await retireLegacyApiCache();
      if (!current()) return;
      const user = knownAccount ?? await fetchMe();
      if (!current()) return;
      const account = { id: String(user.id), username: user.username };
      const server = await fetchAccountSettings();
      if (!current()) return;
      // Credential status is best-effort: a failure degrades the session to
      // browser-only (null) instead of gating sign-in or blocking the app.
      let credentialStatus: CredentialStatus | null = null;
      try {
        credentialStatus = await getCredentialStatus(getStoredToken() ?? "");
      } catch {
        credentialStatus = null;
      }
      if (!current()) return;
      const settings = mergeAccountSettings(server, loadAccountKeys(account.id));
      applyEffectiveSettings(settings);
      applyTheme(settings.theme);
      setState({ status: "signed-in", account, settings, credentialStatus });
    } catch (err) {
      if (!current()) return;
      if (err instanceof Error && "status" in err && (err as { status: number }).status === 401) {
        clearStoredToken();
        applyEffectiveSettings(DEFAULT_SETTINGS);
        applyTheme(DEFAULT_SETTINGS.theme);
        setState({ status: "signed-out", notice: "Your session expired — sign in again." });
      } else {
        setState({ status: "restore-failed" });
      }
    }
  }, []);

  useEffect(() => {
    if (getStoredToken() !== null) void restore();
    else void retireLegacyApiCache();
    return () => { attemptRef.current += 1; };
  }, [restore]);

  // Any current-token 401 during gameplay (expiry or revocation elsewhere)
  // returns to sign-in. The http layer already filters stale/auth-endpoint 401s.
  useEffect(() => {
    setUnauthorizedHandler(() => {
      clearStoredToken();
      applyEffectiveSettings(DEFAULT_SETTINGS);
      applyTheme(DEFAULT_SETTINGS.theme);
      void retireLegacyApiCache();
      setState({
        status: "signed-out",
        notice: "Your session expired — sign in again.",
      });
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  const handleAuthenticated = useCallback(
    (result: AuthResult) => {
      storeToken(result.token);
      void restore({ id: String(result.user.id), username: result.user.username });
    },
    [restore],
  );

  const handleSignOut = useCallback(() => {
    // Capture the token first: the server-side revocation needs it, and the
    // store is cleared immediately so no late request can ride this session.
    const token = getStoredToken();
    clearStoredToken();
    applyEffectiveSettings(DEFAULT_SETTINGS);
    applyTheme(DEFAULT_SETTINGS.theme);
    void retireLegacyApiCache();
    if (token !== null) void logoutAccount(token).catch(() => {
      // Revocation is best-effort; local sign-out already happened.
    });
    setState({ status: "signed-out", notice: null });
  }, []);

  if (state.status === "checking") {
    return (
      <>
        <div className="auth-screen">
          <div className="panel auth-panel" role="status">
            <p>Checking your session…</p>
          </div>
        </div>
        <UpdateToast />
      </>
    );
  }

  if (state.status === "restore-failed") {
    return (
      <>
        <div className="auth-screen">
          <div className="panel auth-panel">
            <p role="alert">Could not restore your account settings. Check your connection and retry.</p>
            <button type="button" onClick={() => void restore()}>Retry</button>
            <button type="button" onClick={handleSignOut}>Sign out</button>
          </div>
        </div>
        <UpdateToast />
      </>
    );
  }

  if (state.status === "signed-out") {
    return (
      <>
        <SignInView
          onAuthenticated={handleAuthenticated}
          notice={state.notice}
        />
        <UpdateToast />
      </>
    );
  }

  // Keyed by account: a switch unmounts the previous gameplay tree entirely,
  // so its state, streams and drafts can never surface under the next account.
  return (
    <>
      <App
        key={state.account.id}
        account={state.account}
        initialSettings={state.settings}
        credentialStatus={state.credentialStatus}
        onSignOut={handleSignOut}
      />
      <UpdateToast />
    </>
  );
}
