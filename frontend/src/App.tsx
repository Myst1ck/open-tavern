import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  deleteItem,
  equipItem,
  unequipItem,
  useItem as callUseItem,
} from "./api/items";
import {
  createSession,
  deleteSession,
  getSession,
  getState,
  listSessions,
  renameSession,
} from "./api/sessions";
import {
  applyEffectiveSettings,
  loadSettings,
  saveSettings,
  type TavernSettings,
} from "./api/settings";
import { DEFAULT_DM_STYLE } from "./api/style";
import {
  type CredentialOps,
  credentialSettingsBody,
  type CredentialStatus,
  pushAccountSettings,
  putCredentialSettings,
  saveAccountKeys,
} from "./api/sync";
import {
  type ActionKind,
  type CharacterSheet,
  type ChatMessage,
  type DmStyle,
  type GameState,
  type Item,
  type Session,
  type SessionSummary,
} from "./api/types";
import { type Account, getAuthEpoch, getStoredToken } from "./auth-session";
import AccountPanel from "./components/AccountPanel";
import CharacterCreationView from "./components/CharacterCreationView";
import CharacterSheetView from "./components/CharacterSheet";
import Chat from "./components/Chat";
import CreateTaleCard from "./components/CreateTaleCard";
import DmStylePanel from "./components/DmStylePanel";
import FilterBar, { type FilterState } from "./components/FilterBar";
import InstallButton from "./components/InstallButton";
import InventoryGrid from "./components/InventoryGrid";
import ItemModal from "./components/ItemModal";
import ItemTooltip from "./components/ItemTooltip";
import PlayTabs, { type PlayTabId } from "./components/PlayTabs";
import SavedTalesList, { UNTITLED_TALE_LABEL } from "./components/SavedTalesList";
import SceneIllustration from "./components/SceneIllustration";
import SettingsPanel from "./components/SettingsPanel";
import StateView from "./components/StateView";
import WorldGenView from "./components/WorldGenView";
import { applyTheme } from "./theme";
import { newEntryId, type TranscriptEntry } from "./transcript";
import { useTurnStream } from "./useTurnStream";

type Phase = "home" | "worldgen" | "character" | "play";

type WorkspaceViewId = "home" | "settings" | "account";
type WorkspaceDestinationId = WorkspaceViewId | "new-session";

/** Top-level workspace destinations, listed before the sessions group. A
 *  resumed campaign marks its saved tale instead, so only one destination
 *  owns the current indicator. */
const WORKSPACE_PRIMARY_DESTINATIONS: {
  id: WorkspaceViewId;
  label: string;
}[] = [
  { id: "home", label: "Home" },
  { id: "settings", label: "Settings" },
  { id: "account", label: "Account" },
];

function toMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Map the persisted transcript onto UI entries: an assistant turn's saved rolls
 * become a static, already-revealed roll set placed before its narration.
 */
function toTranscriptEntries(messages: ChatMessage[]): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const message of messages) {
    if (message.rolls !== undefined && message.rolls.length > 0) {
      entries.push({
        kind: "roll-set",
        id: newEntryId(),
        rolls: message.rolls,
        state: "revealed",
      });
    }
    entries.push({
      kind: "message",
      id: newEntryId(),
      role: message.role,
      content: message.content,
    });
  }
  return entries;
}

/** Guard: a resumed session without a character arrives as an empty object. */
function isCharacterSheet(
  value: CharacterSheet | null,
): value is CharacterSheet {
  return value !== null && typeof value.name === "string" && value.name !== "";
}

interface InventoryPanelProps {
  items: Item[];
  onItemClick: (item: Item) => void;
}

/**
 * Owns tooltip/hover state so hovering an inventory card re-renders only this
 * subtree, not the whole play view (Chat, StateView, ...).
 */
function InventoryPanel({ items, onItemClick }: InventoryPanelProps) {
  const [hovered, setHovered] = useState<{
    item: Item;
    point?: { x: number; y: number };
  } | null>(null);
  return (
    <>
      <InventoryGrid
        items={items}
        onItemClick={onItemClick}
        onItemHover={(item, point) =>
          setHovered(item !== null ? { item, point } : null)
        }
      />
      {hovered !== null && (
        <ItemTooltip
          item={hovered.item}
          visible={true}
          position={hovered.point}
        />
      )}
    </>
  );
}

/** Small inline d20 geometry (hexagon face + inner triangle), decorative only. */
export function D20Mark({ className }: { className: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <polygon
        points="12,1.8 20.9,7 20.9,17 12,22.2 3.1,17 3.1,7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <path
        d="M12 7.2 7.4 16.4 16.6 16.4 Z M12 7.2 3.1 7 M12 7.2 20.9 7 M7.4 16.4 3.1 17 M16.6 16.4 20.9 17 M7.4 16.4 12 22.2 M16.6 16.4 12 22.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export default function App({
  account = null,
  initialSettings = null,
  credentialStatus = null,
  onSignOut,
}: {
  /** Signed-in account; null on the legacy (pre-gate) render path. */
  account?: Account | null;
  /** Effective settings restored by the auth gate (server + local keys). */
  initialSettings?: TavernSettings | null;
  /**
   * Credential sync status restored by the auth gate; null means browser-only
   * (anonymous, degraded or unsynced account).
   */
  credentialStatus?: CredentialStatus | null;
  /** Sign-out control callback; present only for a gated account session. */
  onSignOut?: () => void;
} = {}) {
  const [phase, setPhase] = useState<Phase>("home");
  const [session, setSession] = useState<Session | null>(null);
  const [dmStyle, setDmStyle] = useState<DmStyle>(DEFAULT_DM_STYLE);
  const [character, setCharacter] = useState<CharacterSheet | null>(null);
  const [state, setState] = useState<GameState | null>(null);
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [settings, setSettings] = useState<TavernSettings>(
    () => initialSettings ?? loadSettings(),
  );
  // A successful credential save refreshes the status from the server
  // response; the restored prop stays the baseline until then.
  const [credentialStatusOverride, setCredentialStatusOverride] =
    useState<CredentialStatus | null>(null);
  const credentialSync = credentialStatusOverride ?? credentialStatus ?? null;
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionsBusy, setSessionsBusy] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterState>({
    sortBy: "name",
    sortDir: "asc",
  });
  const [selectedItem, setSelectedItem] = useState<Item | null>(null);
  const [itemBusy, setItemBusy] = useState(false);
  const [playTab, setPlayTab] = useState<PlayTabId>("campaign");
  const [view, setView] = useState<WorkspaceViewId>("home");
  // World/character setup reports its own in-flight create so navigation
  // cannot orphan it or let its late callback hijack another session.
  const [setupBusy, setSetupBusy] = useState(false);
  const sessionRequestRef = useRef(0);
  const sessionsRequestRef = useRef(0);
  // Latest open session, mirrored for late per-session callbacks: a save or
  // load that outlives its session must not write another session's state.
  const sessionRef = useRef<Session | null>(null);
  sessionRef.current = session;

  const handleTurnComplete = useCallback((next: GameState) => {
    setState(next);
    setCharacter(next.character);
  }, []);

  const turn = useTurnStream({
    setEntries,
    setBusy,
    setError,
    onTurnComplete: handleTurnComplete,
  });

  const refreshSessions = async () => {
    const request = ++sessionsRequestRef.current;
    setSessionsBusy(true);
    setSessionsError(null);
    try {
      const next = await listSessions();
      if (request === sessionsRequestRef.current) {
        setSessions(next);
      }
    } catch (err) {
      if (request === sessionsRequestRef.current) {
        setSessionsError(toMessage(err));
      }
    } finally {
      if (request === sessionsRequestRef.current) {
        setSessionsBusy(false);
      }
    }
  };

  useEffect(() => {
    // Load the saved-tales list once on first mount.
    void refreshSessions();
  }, []);

  const filteredItems: Item[] = useMemo(() => {
    const tagFilter = filter.tag?.toLowerCase();
    return (character?.inventory ?? [])
      .filter((item) => {
        if (filter.type && item.type !== filter.type) return false;
        if (
          tagFilter &&
          !item.tags.some((t) => t.toLowerCase().includes(tagFilter))
        )
          return false;
        return true;
      })
      .sort((a, b) => {
        const dir = filter.sortDir === "asc" ? 1 : -1;
        switch (filter.sortBy) {
          case "name":
            return a.name.localeCompare(b.name) * dir;
          case "type":
            return a.type.localeCompare(b.type) * dir;
          case "value":
            return (a.stats.value - b.stats.value) * dir;
          case "weight":
            return (a.stats.weight - b.stats.weight) * dir;
          default:
            return 0;
        }
      });
  }, [character?.inventory, filter]);

  const handleItemClick = useCallback((item: Item) => {
    setSelectedItem(item);
  }, []);

  const handleItemAction = useCallback(
    async (action: string, item: Item) => {
      // ``busy`` too: an item mutation mid-turn would race the state snapshot
      // the turn response is about to write.
      if (!session || !character || busy || itemBusy) return;
      setItemBusy(true);
      try {
        const charId = session.session_id;
        let res;
        switch (action) {
          case "equip":
            res = await equipItem(session.session_id, charId, item.id);
            break;
          case "unequip":
            res = await unequipItem(session.session_id, charId, item.id);
            break;
          case "use":
            res = await callUseItem(session.session_id, charId, item.id);
            break;
          case "drop":
            res = await deleteItem(session.session_id, charId, item.id);
            break;
          default:
            return;
        }
        if (res.success) {
          const fresh = await getState(session.session_id);
          setState(fresh.state);
          setCharacter(fresh.state.character);
          // Close only on success; a failed action keeps the modal open.
          setSelectedItem(null);
        } else {
          // A 200 with success: false still carries a reason; surface it.
          setError(res.message !== "" ? res.message : "Item action failed");
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Item action failed");
      } finally {
        setItemBusy(false);
      }
    },
    [session, character, busy, itemBusy],
  );

  // Re-apply the theme when the system preference changes so the theme-color
  // meta tag tracks the resolved palette (CSS media queries handle the rest).
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applyTheme(settings.theme);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [settings.theme]);

  /**
   * Save settings. Signed-out/legacy renders keep the local-only path; an
   * account session without credential ops syncs the whitelisted preferences
   * to the server and retains the API keys in this account's local key store.
   * With ops (credential sync available) a single PUT /settings/credentials
   * commits the settings and the explicit per-slot key ops: the local key
   * copies are rewritten only AFTER the server confirms, so a failed save
   * leaves them (and the typed inputs) untouched. The token and epoch are
   * captured up front: a save that completes after a sign-out or account
   * switch writes nothing into the next account's state, keys or cache.
   */
  const handleSaveSettings = async (
    next: TavernSettings,
    ops?: CredentialOps,
  ): Promise<boolean> => {
    if (account === null) {
      const ok = saveSettings(next);
      if (ok) {
        setSettings(next);
        applyTheme(next.theme);
      }
      return ok;
    }
    const token = getStoredToken();
    const epoch = getAuthEpoch();
    if (token === null) return false;
    if (ops !== undefined) {
      // Credential-aware save: server first, local copies second.
      let result;
      try {
        result = await putCredentialSettings(token, credentialSettingsBody(next, ops));
      } catch {
        // Server copy unchanged; local keys and typed inputs stay as they were.
        return false;
      }
      if (getAuthEpoch() !== epoch || getStoredToken() !== token) {
        // Account changed mid-save: drop the result instead of writing into
        // the next account's key store, settings or theme.
        return false;
      }
      // Only the slots whose key moved to (or away from) the account lose
      // their local copies; keep slots retain the browser-side key as-is.
      const cleared: TavernSettings = {
        ...next,
        text: ops.text.action === "keep" ? next.text : { ...next.text, apiKey: "" },
        image: ops.image.action === "keep" ? next.image : { ...next.image, apiKey: "" },
      };
      saveAccountKeys(account.id, {
        textApiKey: cleared.text.apiKey,
        imageApiKey: cleared.image.apiKey,
      });
      if (result?.credentials) {
        setCredentialStatusOverride({
          available: true,
          text: { saved: Boolean(result.credentials.text?.saved) },
          image: { saved: Boolean(result.credentials.image?.saved) },
        });
      }
      applyEffectiveSettings(cleared);
      setSettings(cleared);
      applyTheme(cleared.theme);
      return true;
    }
    // Keys stay browser-side, scoped to this account; the server never sees them.
    const keysSaved = saveAccountKeys(account.id, {
      textApiKey: next.text.apiKey,
      imageApiKey: next.image.apiKey,
    });
    if (!keysSaved) return false;
    try {
      await pushAccountSettings(next, token);
    } catch {
      // Server copy unchanged; the local keys above are still this account's.
      return false;
    }
    if (getAuthEpoch() !== epoch) {
      // Account changed mid-save: drop the result instead of mutating the
      // next account's in-memory settings or theme.
      return false;
    }
    applyEffectiveSettings(next);
    setSettings(next);
    applyTheme(next.theme);
    return true;
  };

  const handleDmStyleChange = (ownerId: string, next: DmStyle) => {
    // A late save callback from a view that already left (session switched)
    // must not overwrite the style of a different session.
    if (sessionRef.current?.session_id !== ownerId) {
      return;
    }
    setDmStyle(next);
  };

  const handleStart = async (
    worldTheme: string,
    premise: string,
    style: DmStyle,
  ) => {
    const request = ++sessionRequestRef.current;
    setBusy(true);
    setError(null);
    try {
      const created = await createSession(
        worldTheme,
        undefined,
        premise,
        style,
      );
      if (request !== sessionRequestRef.current) {
        return;
      }
      setSession(created);
      // A fresh session resets any character progress from a prior world.
      setCharacter(null);
      setState(null);
      setEntries([]);
      setDmStyle(style);
      setPhase("character");
      void refreshSessions();
    } catch (err) {
      if (request === sessionRequestRef.current) {
        setError(toMessage(err));
      }
    } finally {
      if (request === sessionRequestRef.current) {
        setBusy(false);
      }
    }
  };

  const handleBackToWorldGen = () => {
    // Abandon the pending session; accepting a world creates a new one.
    sessionRequestRef.current += 1;
    // See handleBackToHome: clearing the lock abandoned loads leaves behind.
    setBusy(false);
    setSession(null);
    setCharacter(null);
    setState(null);
    setEntries([]);
    setError(null);
    setPhase("worldgen");
  };

  const handleExitWorldGen = () => {
    // Leaving world generation discards any pending session/preview state.
    sessionRequestRef.current += 1;
    // See handleBackToHome: clearing the lock abandoned loads leaves behind.
    setBusy(false);
    setSession(null);
    setCharacter(null);
    setState(null);
    setEntries([]);
    setError(null);
    setPhase("home");
  };

  const handleCharacterCreated = async (character: CharacterSheet) => {
    if (session === null) {
      return;
    }
    const request = ++sessionRequestRef.current;
    // Hold the busy flag across the load so a player turn cannot be sent (and
    // then wiped by the persisted transcript) while it is still arriving.
    setBusy(true);
    setCharacter(character);
    setPlayTab("campaign");
    setPhase("play");
    const fallback: TranscriptEntry = {
      kind: "message",
      id: newEntryId(),
      role: "assistant",
      content: `The door creaks open. You are ${character.name}, and a story in ${session.world_theme} begins.`,
    };
    try {
      const detail = await getSession(session.session_id);
      if (request !== sessionRequestRef.current) {
        return;
      }
      const persisted = toTranscriptEntries(detail.messages);
      // The backend already persists the AI opening as the first assistant
      // message; only fall back to a default line when no opening was saved.
      setEntries(persisted.length > 0 ? persisted : [fallback]);
    } catch (err) {
      if (request !== sessionRequestRef.current) {
        return;
      }
      // The opening is persisted server-side; say so rather than silently
      // showing a line the transcript does not contain.
      setEntries([fallback]);
      setError(`Could not load the transcript: ${toMessage(err)}`);
    } finally {
      if (request === sessionRequestRef.current) {
        setBusy(false);
      }
    }
  };

  const handleResume = async (id: string) => {
    if (busy) {
      return;
    }
    const request = ++sessionRequestRef.current;
    setBusy(true);
    setError(null);
    try {
      const detail = await getSession(id);
      if (request !== sessionRequestRef.current) {
        return;
      }
      const character = isCharacterSheet(detail.character)
        ? detail.character
        : null;
      setSession({
        session_id: detail.meta.id,
        world_theme: detail.meta.world_theme,
        dm_style: detail.dm_style,
      });
      setCharacter(character);
      setState(character !== null ? detail.state : null);
      setSelectedItem(null);
      setDmStyle(detail.dm_style ?? DEFAULT_DM_STYLE);
      // Persisted transcript as-is; the AI opening is already the first
      // assistant message. No synthetic intro is injected here. Saved turn
      // rolls come back as static, already-revealed roll sets.
      setEntries(toTranscriptEntries(detail.messages));
      setPlayTab("campaign");
      // A session without a character has no play view to land in.
      setPhase(character !== null ? "play" : "character");
    } catch (err) {
      if (request === sessionRequestRef.current) {
        setError(toMessage(err));
      }
    } finally {
      if (request === sessionRequestRef.current) {
        setBusy(false);
      }
    }
  };

  const handleRename = async (id: string, title: string) => {
    try {
      await renameSession(id, title);
      await refreshSessions();
    } catch (err) {
      setSessionsError(toMessage(err));
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteSession(id);
      await refreshSessions();
    } catch (err) {
      setSessionsError(toMessage(err));
    }
  };

  const handleBackToHome = () => {
    // State already saved server-side on every action; just leave play. An
    // in-flight turn (e.g. mid-reveal) is abandoned, not awaited.
    turn.reset();
    sessionRequestRef.current += 1;
    // The abandoned resume's guarded finally never runs, so clear the load
    // lock here or navigation stays locked after the stale response drops.
    setBusy(false);
    setSession(null);
    setCharacter(null);
    setState(null);
    setEntries([]);
    setError(null);
    setSelectedItem(null);
    setPlayTab("campaign");
    setPhase("home");
    setView("home");
    void refreshSessions();
  };

  const handleOpenNewSession = () => {
    // A new campaign can be started from any destination. Abandon the current
    // stream and pending request before entering world generation.
    turn.reset();
    sessionRequestRef.current += 1;
    // See handleBackToHome: clearing the lock abandoned loads leaves behind.
    setBusy(false);
    setSession(null);
    setCharacter(null);
    setState(null);
    setEntries([]);
    setError(null);
    setSelectedItem(null);
    setPlayTab("campaign");
    setView("home");
    setPhase("worldgen");
  };

  const handleSelectSession = (id: string) => {
    if (busy || itemBusy || setupBusy) {
      return;
    }
    setView("home");
    // Re-selecting the open campaign returns to it without reloading.
    if (session?.session_id === id && phase !== "home") {
      return;
    }
    void handleResume(id);
  };

  /**
   * Hand one player turn to the stream driver: it appends the optimistic player
   * entry and the streamed roll set, and lands the narration the moment the AI
   * response arrives — the dice animate as decoration, never a gate. The `kind`
   * frames the action for the backend and styles the player bubble.
   */
  const handleSendAction = (action: string, kind: ActionKind) => {
    // A turn sent while an item mutation is in flight would persist state
    // computed before that mutation committed.
    if (session === null || busy || itemBusy) {
      return;
    }
    turn.send(session.session_id, action, kind);
  };

  const activeSessionIsListed =
    session !== null &&
    sessions.some((saved) => saved.id === session.session_id);
  const currentDestination: WorkspaceDestinationId | null =
    view === "settings"
      ? "settings"
      : view === "account"
        ? "account"
        : phase === "worldgen" ||
          ((phase === "character" || phase === "play") &&
            !activeSessionIsListed)
        ? "new-session"
        : phase === "home"
          ? "home"
          : null;
  // Session-changing navigation waits for turns, item actions, loads and
  // setup creates; Settings is a pure view switch and stays available.
  const navLocked = busy || itemBusy || setupBusy;
  const canOpenAccount = account !== null && onSignOut !== undefined;
  const openAccount = () => {
    if (!canOpenAccount || navLocked) return;
    setView("account");
  };
  const currentSessionId =
    view === "home" &&
    (phase === "character" || phase === "play") &&
    activeSessionIsListed
      ? session?.session_id ?? null
      : null;

  return (
    <div className="app">
      <header className="app-header">
        <div className="brand">
          <D20Mark className="brand-mark" />
          <h1>Open Tavern</h1>
        </div>
        {session !== null && (
          <span className="session-tag">
            {session.world_theme} · {session.session_id.slice(0, 8)}
          </span>
        )}
        {canOpenAccount && (
          <button
            type="button"
            id="account-open-button"
            className="account-open"
            aria-label="Account"
            disabled={navLocked}
            onClick={openAccount}
          >
            Account
          </button>
        )}
        <InstallButton />
      </header>
      <div className="workspace">
        <nav className="workspace-nav" aria-label="Workspace">
          <div className="workspace-nav-primary">
            {WORKSPACE_PRIMARY_DESTINATIONS.filter(
              (item) => item.id !== "account" || canOpenAccount,
            ).map((item) => {
              const current = currentDestination === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  id={`workspace-nav-${item.id}`}
                  className="workspace-nav-item"
                  aria-current={current ? "page" : undefined}
                  disabled={item.id !== "settings" && navLocked}
                  onClick={() => {
                    if (item.id === "home") {
                      handleBackToHome();
                    } else if (item.id === "account") {
                      openAccount();
                    } else {
                      setView("settings");
                    }
                  }}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
          <div
            className="workspace-nav-sessions"
            role="group"
            aria-labelledby="workspace-nav-sessions-label"
          >
            <span
              className="workspace-nav-group-label"
              id="workspace-nav-sessions-label"
            >
              Sessions
            </span>
            <button
              type="button"
              id="workspace-nav-new-session"
              className="workspace-nav-item"
              aria-current={currentDestination === "new-session" ? "page" : undefined}
              disabled={navLocked}
              onClick={handleOpenNewSession}
            >
              + New session
            </button>
            <div className="workspace-nav-saved">
              {sessions.map((saved) => {
                const title = saved.title || UNTITLED_TALE_LABEL;
                return (
                  <button
                    key={saved.id}
                    type="button"
                    className="workspace-nav-item workspace-nav-session"
                    title={title}
                    aria-current={currentSessionId === saved.id ? "page" : undefined}
                    disabled={navLocked}
                    onClick={() => handleSelectSession(saved.id)}
                  >
                    {title}
                  </button>
                );
              })}
            </div>
          </div>
        </nav>
        <main className="workspace-content">
          <section
            className={`workspace-panel${view === "home" ? "" : " workspace-hidden"}`}
            id="workspace-panel-home"
            aria-labelledby="workspace-nav-home"
          >
          {phase === "home" && (
            <section
              className="campaign-hall"
              aria-labelledby="campaign-hall-heading"
            >
              {error !== null && <p className="error">{error}</p>}
              <div className="campaign-hall-hero">
                <div className="campaign-hall-copy">
                  <p className="campaign-hall-eyebrow">Choose your next adventure</p>
                  <h2
                    id="campaign-hall-heading"
                    className="campaign-hall-title"
                  >
                    Campaign hall
                  </h2>
                  <p className="campaign-hall-sub">
                    Resume a saved tale, or roll a new world into being.
                  </p>
                </div>
                <D20Mark className="campaign-hall-d20" />
              </div>
              <CreateTaleCard onCreate={() => setPhase("worldgen")} />
              <SavedTalesList
                sessions={sessions}
                busy={sessionsBusy}
                error={sessionsError}
                currentId={currentSessionId}
                onResume={handleResume}
                onRename={handleRename}
                onDelete={handleDelete}
                onRetry={() => void refreshSessions()}
              />
            </section>
          )}
        {phase === "worldgen" && (
          <>
            {error !== null && <p className="error">{error}</p>}
            <WorldGenView
              onAccept={handleStart}
              onBack={handleExitWorldGen}
              onBusyChange={setSetupBusy}
            />
          </>
        )}
        {phase === "character" && session !== null && (
          <>
            {error !== null && <p className="error">{error}</p>}
            <CharacterCreationView
              key={session.session_id}
              sessionId={session.session_id}
              accountId={account?.id ?? null}
              onCharacterCreated={handleCharacterCreated}
              onBack={handleBackToWorldGen}
              onBusyChange={setSetupBusy}
            />
          </>
        )}
        {phase === "play" && session !== null && (
          <>
            <div className="play-topbar">
              <button
                type="button"
                className="back-button play-back"
                aria-label="Back to tales"
                title="Back to tales"
                onClick={handleBackToHome}
                disabled={busy || itemBusy}
              >
                ← Tales
              </button>
              <PlayTabs active={playTab} onChange={setPlayTab} />
            </div>
            {/* Errors surface on every tab; the campaign tab additionally
                carries them inside Chat, so they are not duplicated there. */}
            {playTab !== "campaign" && error !== null && (
              <p className="error">{error}</p>
            )}
            <div className="play-content">
              {/* Chat stays mounted so scroll position and input survive tab
                  round-trips; hidden via CSS rather than unmounted. The
                  session key remounts it on session switch, so one campaign's
                  draft and scroll never leak into another. */}
              <div
                className={`play-tab-panel${playTab === "campaign" ? "" : " play-tab-hidden"}`}
                role="tabpanel"
                id="play-panel-campaign"
                aria-labelledby="play-tab-campaign"
              >
                <SceneIllustration key={session.session_id} image={settings.image} />
                <Chat
                  key={session.session_id}
                  entries={entries}
                  busy={busy}
                  error={error}
                  onSend={handleSendAction}
                />
              </div>
              {playTab === "character" && (
                <div
                  className="play-tab-panel"
                  role="tabpanel"
                  id="play-panel-character"
                  aria-labelledby="play-tab-character"
                >
                  <StateView state={state} />
                  {character !== null && (
                    <CharacterSheetView character={character} />
                  )}
                </div>
              )}
              {playTab === "inventory" && (
                <div
                  className="play-tab-panel"
                  role="tabpanel"
                  id="play-panel-inventory"
                  aria-labelledby="play-tab-inventory"
                >
                  <section className="panel inventory-panel">
                    <h2>Inventory</h2>
                    <FilterBar
                      currentFilter={filter}
                      onFilterChange={setFilter}
                    />
                    <InventoryPanel
                      items={filteredItems}
                      onItemClick={handleItemClick}
                    />
                  </section>
                </div>
              )}
              {playTab === "dm-style" && (
                <div
                  className="play-tab-panel"
                  role="tabpanel"
                  id="play-panel-dm-style"
                  aria-labelledby="play-tab-dm-style"
                >
                  <DmStylePanel
                    key={session.session_id}
                    sessionId={session.session_id}
                    value={dmStyle}
                    onChange={handleDmStyleChange}
                  />
                </div>
              )}
            </div>
            {selectedItem !== null && (
              <ItemModal
                item={selectedItem}
                busy={itemBusy}
                onClose={() => setSelectedItem(null)}
                onEquip={(item) => handleItemAction("equip", item)}
                onUnequip={(item) => handleItemAction("unequip", item)}
                onUse={(item) => handleItemAction("use", item)}
                onDrop={(item) => handleItemAction("drop", item)}
              />
            )}
          </>
        )}
          </section>
          <section
            className={`workspace-panel${view === "settings" ? "" : " workspace-hidden"}`}
            id="workspace-panel-settings"
            aria-labelledby="workspace-nav-settings"
          >
            <SettingsPanel
              initial={settings}
              onSave={handleSaveSettings}
              credentialSync={credentialSync}
            />
          </section>
          {canOpenAccount && onSignOut !== undefined && (
            <section
              className={`workspace-panel${view === "account" ? "" : " workspace-hidden"}`}
              id="workspace-panel-account"
              aria-labelledby="workspace-nav-account"
            >
              <AccountPanel username={account.username} onSignOut={onSignOut} />
            </section>
          )}
        </main>
      </div>
    </div>
  );
}
