import { type FormEvent, useState } from "react";

import {
  type AuthResult,
  loginAccount,
  registerAccount,
} from "../api/auth";

interface SignInViewProps {
  /** Called with the token + account after a successful register or login. */
  onAuthenticated: (result: AuthResult) => void;
  /** Gate-level notice (e.g. an expired session); rendered above the form. */
  notice?: string | null;
  /** External busy flag (e.g. restoration in flight); disables the form. */
  busy?: boolean;
  /** Pre-filled error from a failed attempt, if any. */
  error?: string | null;
}

/**
 * Inline account form: sign in or create an account without leaving the app
 * shell. Username/password only — there is no email, no social login, and no
 * password recovery by design; the note says so where credentials are typed.
 */
export default function SignInView({
  onAuthenticated,
  notice = null,
  busy = false,
  error = null,
}: SignInViewProps) {
  const [mode, setMode] = useState<"signin" | "register">("signin");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string | null>(error);

  const disabled = busy || submitting;
  const shownError = failure ?? error;

  const switchMode = (next: "signin" | "register") => {
    setMode(next);
    setFailure(null);
    setPassword("");
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (disabled) {
      return;
    }
    setSubmitting(true);
    setFailure(null);
    try {
      const result =
        mode === "register"
          ? await registerAccount(username, password)
          : await loginAccount(username, password);
      onAuthenticated(result);
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-screen">
      <form className="panel auth-panel" onSubmit={handleSubmit}>
        <h2 id="auth-heading">
          {mode === "signin" ? "Sign in to Open Tavern" : "Create an Open Tavern account"}
        </h2>
        <p className="muted">
          {mode === "signin"
            ? "Sign in to reach your tales and synced settings."
            : "Pick a username and password. Sessions and settings sync to this account."}
        </p>
        {notice !== null && <p className="error" role="status">{notice}</p>}
        <label htmlFor="auth-username">Username</label>
        <input
          id="auth-username"
          name="username"
          type="text"
          autoComplete="username"
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          disabled={disabled}
          required
        />
        <label htmlFor="auth-password">Password</label>
        <input
          id="auth-password"
          name="password"
          type="password"
          autoComplete={mode === "register" ? "new-password" : "current-password"}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          disabled={disabled}
          required
          minLength={mode === "register" ? 8 : 1}
        />
        {shownError !== null && (
          <p className="error" role="alert">{shownError}</p>
        )}
        <button type="submit" className="primary" disabled={disabled}>
          {submitting
            ? "One moment…"
            : mode === "signin"
              ? "Sign in"
              : "Create account"}
        </button>
        <button
          type="button"
          className="auth-switch secondary"
          disabled={disabled}
          onClick={() => switchMode(mode === "signin" ? "register" : "signin")}
        >
          {mode === "signin" ? "Create an account" : "Sign in instead"}
        </button>
        <p className="settings-help">
          There is no password recovery or reset: if a password is lost, the
          account cannot be reopened. Keep it somewhere safe.
        </p>
      </form>
    </div>
  );
}
