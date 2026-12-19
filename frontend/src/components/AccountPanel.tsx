interface AccountPanelProps {
  /** Signed-in account username; rendered exactly, never as HTML. */
  username: string;
  /** Sign-out callback; the parent owns session teardown. */
  onSignOut: () => void;
}

/**
 * Account page in the workspace: the signed-in identity and its only action,
 * Sign out. Fully controlled — no state, no fetching, no persistence; the
 * parent supplies the username and handles sign-out.
 */
export default function AccountPanel({ username, onSignOut }: AccountPanelProps) {
  return (
    <div className="account-page">
      <h2>Account</h2>
      <div className="account-identity">
        <strong>{username}</strong>
        <p>
          This is the current account: your tales and settings belong to it.
          Signing out ends this session on this device.
        </p>
      </div>
      <button type="button" className="account-signout" onClick={onSignOut}>
        Sign out
      </button>
    </div>
  );
}
