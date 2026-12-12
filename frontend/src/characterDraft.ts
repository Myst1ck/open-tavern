/**
 * Corrupt-tolerant localStorage helper for character creation wizard draft
 * values. Mirrors the load/save pattern in the api/ modules.
 *
 * Drafts are scoped per account: signed-in callers pass the account id, so
 * drafts live under `open-tavern-char-draft:<id>` and one account's wizard
 * draft can never surface under another. The legacy unscoped key is used only
 * when no account is given; it is never read or written while signed in.
 */

export const CHAR_DRAFT_KEY = "open-tavern-char-draft";

/** Storage key for a draft: account-scoped when an account id is given. */
export function charDraftKey(accountId?: string | null): string {
  return accountId ? `${CHAR_DRAFT_KEY}:${accountId}` : CHAR_DRAFT_KEY;
}

/** Read draft from localStorage, tolerating missing/corrupt values. */
export function loadCharDraft(accountId?: string | null): Record<string, string> {
  try {
    const raw = localStorage.getItem(charDraftKey(accountId));
    if (raw !== null) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const draft: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string") {
          draft[key] = value;
        }
      }
      return draft;
    }
  } catch {
    // Corrupt draft falls through to empty object.
  }
  return {};
}

/** Persist draft to localStorage, trimming all string values. */
export function saveCharDraft(
  draft: Record<string, string>,
  accountId?: string | null,
): void {
  const trimmed: Record<string, string> = {};
  for (const [key, value] of Object.entries(draft)) {
    trimmed[key] = value.trim();
  }
  try {
    localStorage.setItem(charDraftKey(accountId), JSON.stringify(trimmed));
  } catch {
    // Draft is convenience data; ignore quota/private-mode failures.
  }
}

/** Remove the draft from localStorage. */
export function clearCharDraft(accountId?: string | null): void {
  localStorage.removeItem(charDraftKey(accountId));
}