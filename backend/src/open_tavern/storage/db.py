"""SQLite persistence for sessions, characters, and messages.

Uses the standard-library ``sqlite3`` module (no ORM). A single connection is
held for the lifetime of a :class:`Storage` instance so that ``:memory:``
databases survive across method calls. All SQL is parameterized — values are
never interpolated into query strings.
"""

from __future__ import annotations

import hashlib
import json
import secrets
import sqlite3
import threading
from collections.abc import Callable
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from open_tavern.character import CharacterSheet, normalize
from open_tavern.character.items import BaseType, Item
from open_tavern.state import GameState, state_from_persistable, state_to_persistable
from open_tavern.storage.account_credentials import (
    SLOTS,
    CredentialBinding,
    CredentialMismatchError,
    CredentialOp,
    decrypt_credential,
    encrypt_credential,
)
from open_tavern.story.game import RollOutcome
from open_tavern.story.style import DmStyle, normalize_dm_style

#: Current schema version, tracked in the ``meta`` table.
#:
#: Version history:
#:   * 1 — original layout: ``sessions``/``characters``/``messages`` tables,
#:     unversioned (no ``meta`` table).
#:   * 2 — adds the ``meta`` table with a ``schema_version`` row.
#:   * 3 — adds the ``items`` table.
#:   * 4 — adds session metadata columns (``premise``, ``title``,
#:     ``updated_at``, ``state_json``).
#:   * 5 — adds the ``messages.rolls_json`` column (resolved check rolls
#:     persisted with the assistant narration) and the ``dm_style_json``
#:     session column (DM narration style).
#:   * 7 — adds nullable session ownership; legacy sessions remain unowned.
#:   * 6 — adds the account tables (``accounts``, ``account_tokens``,
#:     ``account_settings``) for site accounts and synced preferences.
#:   * 8 — adds the ``account_credentials`` table: per-account encrypted API
#:     keys bound to account, slot, provider and normalized destination.
#:     Only ciphertext is stored; the deployment Fernet key lives in the
#:     ``OPEN_TAVERN_CREDENTIALS_KEY`` environment variable, never in the
#:     database.
#:
#: Older databases are migrated forward step by step (see ``_MIGRATIONS``);
#: databases from a newer build are refused, never dropped.
SCHEMA_VERSION: int = 8


class SchemaTooNewError(RuntimeError):
    """Raised when a database's schema version is newer than this build supports.

    Opening such a database could risk data loss, so :meth:`Storage.init`
    refuses instead of dropping or silently proceeding.
    """


class SchemaCorruptError(RuntimeError):
    """Raised when the stored schema version cannot be parsed.

    The version is never guessed: reading it as ``0`` would run the migration
    steps against tables that may not exist (an opaque ``no such table``
    error), and rebuilding the schema would discard data written by a format
    this build does not understand.
    """
#: ``meta`` row key holding the schema version written by :meth:`Storage.init`.
_SCHEMA_VERSION_KEY: str = "schema_version"

#: Maximum number of messages :meth:`Storage.load_messages` returns per call.
#:
#: Configurable: raise or lower this module constant to change the transcript
#: window without touching the ``load_messages`` signature or any callers.
MESSAGE_LOAD_LIMIT: int = 500

#: DDL for the version-tracking table. Must exist before version can be read.
_META_SCHEMA: str = """
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""

#: DDL for the items table (schema v3). Kept separate so the migration step
#: and the full schema share one definition.
_ITEMS_SCHEMA: str = """
CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    character_id TEXT NOT NULL,
    item_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_items_session ON items(session_id, character_id);
"""

#: DDL for the account tables (schema v6). Password hashes are salted
#: PBKDF2-HMAC-SHA256 digests; tokens are stored as SHA-256 hashes so the
#: database never holds a usable bearer credential.
_ACCOUNTS_SCHEMA: str = """
CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS account_tokens (
    token_hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_account_tokens_account ON account_tokens(account_id);

CREATE TABLE IF NOT EXISTS account_settings (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id),
    settings_json TEXT NOT NULL
);
"""

#: DDL for the per-account credential table (schema v8). Rows hold Fernet
#: ciphertext only — the plaintext key never touches this database. The
#: primary key is (account_id, slot): one key per account per slot.
_CREDENTIALS_SCHEMA: str = """
CREATE TABLE IF NOT EXISTS account_credentials (
    account_id TEXT NOT NULL REFERENCES accounts(id),
    slot TEXT NOT NULL,
    provider TEXT NOT NULL,
    destination TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (account_id, slot)
);
"""

#: DDL for all data tables. ``IF NOT EXISTS`` keeps ``init`` idempotent.
_SCHEMA: str = f"""
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    world_theme TEXT NOT NULL,
    premise TEXT,
    title TEXT,
    updated_at TEXT,
    state_json TEXT,
    dm_style_json TEXT,
    owner_id TEXT REFERENCES accounts(id)
);

CREATE TABLE IF NOT EXISTS characters (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL UNIQUE,
    data_json TEXT NOT NULL,
    character_name TEXT
);

CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    rolls_json TEXT
);

{_ITEMS_SCHEMA}

{_ACCOUNTS_SCHEMA}

{_CREDENTIALS_SCHEMA}

CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(owner_id);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);
"""


def _add_session_columns(conn: sqlite3.Connection) -> None:
    """Add the schema-v4 session metadata columns (idempotent).

    ``ALTER TABLE ADD COLUMN`` fails if the column already exists, so each
    column is added only when missing. Column names come from a fixed tuple,
    never from user input.
    """
    existing = {row[1] for row in conn.execute("PRAGMA table_info(sessions)")}
    for name, ddl in (
        ("premise", "premise TEXT"),
        ("title", "title TEXT"),
        ("updated_at", "updated_at TEXT"),
        ("state_json", "state_json TEXT"),
    ):
        if name not in existing:
            conn.execute(f"ALTER TABLE sessions ADD COLUMN {ddl}")


def _add_message_rolls_column(conn: sqlite3.Connection) -> None:
    """Add the schema-v5 ``messages.rolls_json`` column (idempotent).

    ``ALTER TABLE ADD COLUMN`` fails if the column already exists, so it is
    added only when missing. A database without a ``messages`` table has
    nothing to migrate — ``_SCHEMA`` creates that table in full. The column is
    nullable: ``NULL`` marks messages saved before rolls were persisted.
    """
    present = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'"
    ).fetchone()
    if present is None:
        return
    existing = {row[1] for row in conn.execute("PRAGMA table_info(messages)")}
    if "rolls_json" not in existing:
        conn.execute("ALTER TABLE messages ADD COLUMN rolls_json TEXT")
def _add_dm_style_column(conn: sqlite3.Connection) -> None:
    """Add the schema-v5 ``dm_style_json`` session column (idempotent).

    ``ALTER TABLE ADD COLUMN`` fails if the column already exists, so it is
    added only when missing. Mirrors :func:`_add_session_columns`.
    """
    existing = {row[1] for row in conn.execute("PRAGMA table_info(sessions)")}
    if "dm_style_json" not in existing:
        conn.execute("ALTER TABLE sessions ADD COLUMN dm_style_json TEXT")


def _add_session_owner(conn: sqlite3.Connection) -> None:
    existing = {row[1] for row in conn.execute("PRAGMA table_info(sessions)")}
    if "owner_id" not in existing:
        conn.execute("ALTER TABLE sessions ADD COLUMN owner_id TEXT REFERENCES accounts(id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(owner_id)")


#: Ordered schema migrations. Each entry is ``(version, step)``: ``version``
#: is the schema version the step produces, ``step`` is either SQL (run via
#: ``executescript``) or a callable taking the connection. Steps run in list
#: order; a database at version N is brought to the current version by
#: applying every step whose version is greater than N.
_MIGRATIONS: list[tuple[int, str | Callable[[sqlite3.Connection], None]]] = [
    (2, _META_SCHEMA),  # 1 -> 2: version tracking
    (3, _ITEMS_SCHEMA),  # 2 -> 3: items table
    (4, _add_session_columns),  # 3 -> 4: session metadata columns
    (5, _add_message_rolls_column),  # 4 -> 5: persisted check rolls column
    (5, _add_dm_style_column),  # 4 -> 5: DM narration style column
    (6, _ACCOUNTS_SCHEMA),  # 5 -> 6: accounts, tokens, synced settings
    (7, _add_session_owner),
    (8, _CREDENTIALS_SCHEMA),  # 7 -> 8: encrypted per-account credentials
]


def _now_iso() -> str:
    """Return the current UTC timestamp as an ISO-8601 string."""
    return datetime.now(UTC).isoformat()


def _iso(moment: datetime) -> str:
    """Return a :class:`datetime` as an ISO-8601 string."""
    return moment.isoformat()


def _token_hash(token: str) -> str:
    """Return the SHA-256 hex digest used to store a bearer token."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


#: PBKDF2 iteration count for account password hashing (stdlib-only KDF).
_PASSWORD_ITERATIONS: int = 200_000


def _json_default(obj: object) -> object:
    """Serialize non-JSON-native values produced by :func:`dataclasses.asdict`.

    ``asdict`` keeps :class:`BaseType` enum members (and nested :class:`Item`
    dataclasses) intact, which ``json.dumps`` cannot encode. Enums become their
    string value; items become their ``to_dict`` projection. Both round-trip
    through :func:`open_tavern.character.normalize` on load.
    """
    if isinstance(obj, BaseType):
        return obj.value
    if isinstance(obj, Item):
        return obj.to_dict()
    raise TypeError(f"Object of type {type(obj).__name__} is not JSON serializable")


class Storage:
    """Thin, thread-unsafe wrapper around a single SQLite connection."""

    def __init__(self, db_path: str) -> None:
        # ``check_same_thread=False`` lets the single connection be used from
        # FastAPI's threadpool workers; access is serialized by ``self._lock``.
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._lock = threading.RLock()

    def init(self) -> None:
        """Create tables if needed, then ensure the schema is current.

        Behavior depends on the stored ``schema_version``:

        * no ``meta`` row + no tables — brand-new database: create the
          current schema directly and record ``SCHEMA_VERSION``.
        * no ``meta`` row + tables present — unversioned legacy (v1)
          database: migrate forward through every step in ``_MIGRATIONS``.
        * stored version == ``SCHEMA_VERSION`` — no-op (idempotent).
        * stored version < ``SCHEMA_VERSION`` — migrate forward: apply each
          ``_MIGRATIONS`` step with a version greater than the stored one,
          in order. No data is dropped.
        * stored version > ``SCHEMA_VERSION`` — database from a newer build:
          raise :class:`SchemaTooNewError` instead of opening it.
        * stored version unparseable — corrupt ``meta`` row: raise
          :class:`SchemaCorruptError` instead of guessing a version.
        """
        with self._lock, self._conn:
            # The meta table must exist before the version can be read.
            self._conn.executescript(_META_SCHEMA)
            version = self._read_schema_version()
            if version is None and not self._table_exists("sessions"):
                # Brand-new database: current schema directly, no replay.
                self._conn.executescript(_SCHEMA)
                self._write_schema_version()
                return
            if version is None:
                # Unversioned legacy (v1) database: migrate from v1.
                version = 1
            if version > SCHEMA_VERSION:
                raise SchemaTooNewError(
                    f"Database schema version {version} is newer than the "
                    f"supported version {SCHEMA_VERSION}; refusing to open."
                )
            if version == SCHEMA_VERSION:
                # Already current; run the idempotent DDL as a repair.
                self._conn.executescript(_SCHEMA)
                return
            # Migrate forward, oldest step first. Never drops data.
            for step_version, step in _MIGRATIONS:
                if step_version > version:
                    if callable(step):
                        step(self._conn)
                    else:
                        self._conn.executescript(step)
            self._write_schema_version()

    def _table_exists(self, name: str) -> bool:
        """Return ``True`` if a table named ``name`` exists in this database."""
        row = self._conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            (name,),
        ).fetchone()
        return row is not None

    def _read_schema_version(self) -> int | None:
        """Return the stored schema version, or ``None`` if no row exists.

        Raises:
            SchemaCorruptError: If the stored value is not an integer. Guessing
                a version would either run migrations against tables that may
                not exist or silently rebuild a database of unknown format.
        """
        row = self._conn.execute(
            "SELECT value FROM meta WHERE key = ?", (_SCHEMA_VERSION_KEY,)
        ).fetchone()
        if row is None:
            return None
        try:
            return int(row["value"])
        except (TypeError, ValueError) as exc:
            raise SchemaCorruptError(
                f"Unparseable {_SCHEMA_VERSION_KEY} value {row['value']!r} in the "
                f"meta table; refusing to guess the schema version."
            ) from exc

    def _write_schema_version(self) -> None:
        """Upsert the current schema version into the ``meta`` table."""
        self._conn.execute(
            "INSERT INTO meta (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (_SCHEMA_VERSION_KEY, str(SCHEMA_VERSION)),
        )

    # ── Items ────────────────────────────────────────────────────────────────

    def save_item(self, session_id: str, character_id: str, item: Item) -> None:
        """INSERT OR REPLACE ``item`` for ``session_id`` + ``character_id``."""
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO items (id, session_id, character_id, item_json) "
                "VALUES (?, ?, ?, ?) "
                "ON CONFLICT(id) DO UPDATE SET "
                "item_json = excluded.item_json",
                (item.id, session_id, character_id, json.dumps(item.to_dict())),
            )

    def load_items(self, session_id: str, character_id: str) -> list[Item]:
        """Return all items for ``session_id`` + ``character_id``."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT item_json FROM items WHERE session_id = ? AND character_id = ?",
                (session_id, character_id),
            ).fetchall()
        return [Item.from_dict(json.loads(r["item_json"])) for r in rows]

    def load_item(
        self, session_id: str, character_id: str, item_id: str
    ) -> Item | None:
        """Return single item by id, or ``None``."""
        with self._lock:
            row = self._conn.execute(
                "SELECT item_json FROM items "
                "WHERE session_id = ? AND character_id = ? AND id = ?",
                (session_id, character_id, item_id),
            ).fetchone()
        if row is None:
            return None
        return Item.from_dict(json.loads(row["item_json"]))

    def delete_item(self, session_id: str, character_id: str, item_id: str) -> bool:
        """Delete item by id. Return ``True`` if a row was removed."""
        with self._lock, self._conn:
            cur = self._conn.execute(
                "DELETE FROM items "
                "WHERE session_id = ? AND character_id = ? AND id = ?",
                (session_id, character_id, item_id),
            )
        return cur.rowcount > 0

    def update_item(self, session_id: str, character_id: str, item: Item) -> None:
        """Update ``item_json`` for existing item (matched by id)."""
        with self._lock, self._conn:
            self._conn.execute(
                "UPDATE items SET item_json = ? "
                "WHERE session_id = ? AND character_id = ? AND id = ?",
                (json.dumps(item.to_dict()), session_id, character_id, item.id),
            )

    # ── Accounts ─────────────────────────────────────────────────────────────

    def create_account(self, username: str, password: str) -> dict:
        """Create an account with a salted PBKDF2 password hash.

        Raises:
            ValueError: If ``username`` is already taken.
        """
        salt = secrets.token_bytes(16)
        digest = hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), salt, _PASSWORD_ITERATIONS
        )
        password_hash = (
            f"pbkdf2_sha256${_PASSWORD_ITERATIONS}"
            f"${salt.hex()}${digest.hex()}"
        )
        account_id = uuid4().hex
        try:
            with self._lock, self._conn:
                self._conn.execute(
                    "INSERT INTO accounts (id, username, password_hash, created_at) "
                    "VALUES (?, ?, ?, ?)",
                    (account_id, username, password_hash, _now_iso()),
                )
        except sqlite3.IntegrityError as exc:
            raise ValueError("username already exists") from exc
        return {
            "id": account_id,
            "username": username,
            "created_at": _now_iso(),
        }

    def authenticate_account(self, username: str, password: str) -> dict | None:
        """Return the account row on a successful login, else ``None``."""
        with self._lock:
            row = self._conn.execute(
                "SELECT id, username, password_hash, created_at FROM accounts "
                "WHERE username = ?",
                (username,),
            ).fetchone()
        if row is None:
            return None
        try:
            scheme, iterations, salt_hex, digest_hex = row["password_hash"].split("$")
            if scheme != "pbkdf2_sha256":
                return None
            digest = hashlib.pbkdf2_hmac(
                "sha256",
                password.encode("utf-8"),
                bytes.fromhex(salt_hex),
                int(iterations),
            )
        except (ValueError, AttributeError):
            return None
        if not secrets.compare_digest(digest.hex(), digest_hex):
            return None
        return {
            "id": row["id"],
            "username": row["username"],
            "created_at": row["created_at"],
        }

    def create_account_token(self, account_id: str, ttl_seconds: int) -> str:
        """Issue a bearer token for ``account_id``; return the plaintext token.

        Only the SHA-256 hash of the token is persisted, so a database leak
        never yields a usable credential.
        """
        token = secrets.token_urlsafe(32)
        created = datetime.now(UTC)
        expires = created + timedelta(seconds=ttl_seconds)
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO account_tokens (token_hash, account_id, created_at, "
                "expires_at) VALUES (?, ?, ?, ?)",
                (_token_hash(token), account_id, _iso(created), _iso(expires)),
            )
        return token

    def resolve_account_token(self, token: str) -> dict | None:
        """Return ``{id, username}`` for a valid, unexpired token, else ``None``."""
        with self._lock:
            row = self._conn.execute(
                "SELECT a.id, a.username, t.expires_at FROM account_tokens AS t "
                "JOIN accounts AS a ON a.id = t.account_id "
                "WHERE t.token_hash = ?",
                (_token_hash(token),),
            ).fetchone()
        if row is None:
            return None
        try:
            expires = datetime.fromisoformat(row["expires_at"])
        except ValueError:
            return None
        if expires.tzinfo is None:
            expires = expires.replace(tzinfo=UTC)
        if expires <= datetime.now(UTC):
            return None
        return {"id": row["id"], "username": row["username"]}

    def revoke_account_token(self, token: str) -> bool:
        """Delete the token row; return ``True`` if a row was removed."""
        with self._lock, self._conn:
            cur = self._conn.execute(
                "DELETE FROM account_tokens WHERE token_hash = ?", (_token_hash(token),)
            )
        return cur.rowcount > 0

    # ── Account settings ──────────────────────────────────────────────────────

    def get_account_settings(self, account_id: str) -> dict | None:
        """Return the synced settings dict for ``account_id``, or ``None``."""
        with self._lock:
            row = self._conn.execute(
                "SELECT settings_json FROM account_settings WHERE account_id = ?",
                (account_id,),
            ).fetchone()
        if row is None:
            return None
        return json.loads(row["settings_json"])

    def save_account_settings(self, account_id: str, settings: dict) -> None:
        """Replace the synced settings for ``account_id``."""
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO account_settings (account_id, settings_json) "
                "VALUES (?, ?) "
                "ON CONFLICT(account_id) DO UPDATE SET "
                "settings_json = excluded.settings_json",
                (account_id, json.dumps(settings)),
            )

    # ── Account credentials ───────────────────────────────────────────────────

    def account_credential_status(self, account_id: str) -> dict[str, bool]:
        """Return ``{"text": bool, "image": bool}``: which slots hold a row.

        Status only — never reveals the key, its provider, or destination.
        """
        with self._lock:
            rows = self._conn.execute(
                "SELECT slot FROM account_credentials WHERE account_id = ?",
                (account_id,),
            ).fetchall()
        present = {row["slot"] for row in rows}
        return {slot: slot in present for slot in SLOTS}

    def set_account_credential(
        self,
        account_id: str,
        slot: str,
        provider: str,
        destination: str,
        api_key: str,
    ) -> None:
        """Encrypt ``api_key`` bound to the account/slot and upsert the row.

        Raises:
            ValueError: If ``slot`` is not one of :data:`SLOTS`.
            CredentialUnavailableError: If the deployment key is missing or
                invalid; the existing row is left untouched (no plaintext
                fallback, no overwrite).
        """
        if slot not in SLOTS:
            raise ValueError(f"unknown credential slot: {slot!r}")
        ciphertext = encrypt_credential(
            CredentialBinding(account_id, slot, provider, destination), api_key
        )
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO account_credentials "
                "(account_id, slot, provider, destination, ciphertext, "
                "updated_at) VALUES (?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(account_id, slot) DO UPDATE SET "
                "provider = excluded.provider, "
                "destination = excluded.destination, "
                "ciphertext = excluded.ciphertext, "
                "updated_at = excluded.updated_at",
                (account_id, slot, provider, destination, ciphertext, _now_iso()),
            )

    def get_account_credential(
        self, account_id: str, slot: str, provider: str, destination: str
    ) -> str | None:
        """Return the plaintext key for the exact binding, or ``None``.

        ``None`` means no row exists for this account/slot (isolation: another
        account's key is simply not there).

        Raises:
            CredentialMismatchError: If the stored provider/destination differ
                from the requested ones, or the encrypted payload's binding
                (account, slot, provider, destination) differs.
            CredentialUnavailableError: Propagated from decryption when the
                deployment key is missing or invalid.
        """
        with self._lock:
            row = self._conn.execute(
                "SELECT provider, destination, ciphertext "
                "FROM account_credentials WHERE account_id = ? AND slot = ?",
                (account_id, slot),
            ).fetchone()
        if row is None:
            return None
        if row["provider"] != provider or row["destination"] != destination:
            raise CredentialMismatchError(
                "stored credential binding does not match the requested "
                "provider/destination"
            )
        return decrypt_credential(
            CredentialBinding(account_id, slot, provider, destination),
            row["ciphertext"],
        )

    def account_credential_provider(self, account_id: str, slot: str) -> str | None:
        """Return the stored credential's ``provider`` for ``account_id``/``slot``.

        Read-only: no decryption, no destination reveal. ``None`` when no row
        exists. Used to name the bound provider in a client-safe mismatch
        message; never returns key material.
        """
        with self._lock:
            row = self._conn.execute(
                "SELECT provider FROM account_credentials "
                "WHERE account_id = ? AND slot = ?",
                (account_id, slot),
            ).fetchone()
        if row is None:
            return None
        return row["provider"]

    def delete_account_credential(self, account_id: str, slot: str) -> bool:
        """Delete the stored credential; return ``True`` if a row was removed."""
        with self._lock, self._conn:
            cur = self._conn.execute(
                "DELETE FROM account_credentials WHERE account_id = ? AND slot = ?",
                (account_id, slot),
            )
        return cur.rowcount > 0

    def apply_account_settings(
        self,
        account_id: str,
        settings: dict,
        ops: dict[str, CredentialOp],
    ) -> dict[str, bool]:
        """Save ``settings`` and apply per-slot credential ``ops`` atomically.

        Everything — every op plus the settings row — commits in one
        transaction: any failure raises and rolls back, leaving settings and
        credentials unchanged. ``"set"`` ciphertexts are encrypted before the
        transaction opens, so a missing deployment key fails with no writes at
        all.

        Per-slot semantics:

        * ``keep``: if a row exists, its stored provider/destination must equal
          the op's and the row must decrypt and bind-verify (failures raise);
          if no row exists, this is a no-op.
        * ``set``: upsert the bound row with ``op.api_key``.
        * ``remove``: delete the row.
        * A slot absent from ``ops`` is kept without any binding check — a
          no-op that never validates the stored row.

        Returns the post-apply :meth:`account_credential_status`.

        Raises:
            ValueError: On an unknown slot or action.
            CredentialUnavailableError: Missing/invalid deployment key.
            CredentialMismatchError: A ``keep`` op whose stored binding differs.
        """
        for slot in ops:
            if slot not in SLOTS:
                raise ValueError(f"unknown credential slot: {slot!r}")
        for op in ops.values():
            if op.action not in ("keep", "set", "remove"):
                raise ValueError(f"unknown credential action: {op.action!r}")

        # Precompute "set" ciphertexts before opening the write transaction so
        # an unavailable key aborts with zero writes.
        prepared: dict[str, str] = {}
        for slot, op in ops.items():
            if op.action == "set":
                prepared[slot] = encrypt_credential(
                    CredentialBinding(account_id, slot, op.provider, op.destination),
                    op.api_key,
                )

        with self._lock, self._conn:
            for slot, op in ops.items():
                if op.action == "keep":
                    row = self._conn.execute(
                        "SELECT provider, destination, ciphertext "
                        "FROM account_credentials WHERE account_id = ? AND slot = ?",
                        (account_id, slot),
                    ).fetchone()
                    if row is None:
                        continue  # nothing stored: keep is a no-op
                    if (
                        row["provider"] != op.provider
                        or row["destination"] != op.destination
                    ):
                        raise CredentialMismatchError(
                            "cannot keep a credential whose stored binding "
                            "differs from the requested provider/destination"
                        )
                    decrypt_credential(
                        CredentialBinding(account_id, slot, op.provider, op.destination),
                        row["ciphertext"],
                    )
                elif op.action == "set":
                    self._conn.execute(
                        "INSERT INTO account_credentials "
                        "(account_id, slot, provider, destination, ciphertext, "
                        "updated_at) VALUES (?, ?, ?, ?, ?, ?) "
                        "ON CONFLICT(account_id, slot) DO UPDATE SET "
                        "provider = excluded.provider, "
                        "destination = excluded.destination, "
                        "ciphertext = excluded.ciphertext, "
                        "updated_at = excluded.updated_at",
                        (
                            account_id,
                            slot,
                            op.provider,
                            op.destination,
                            prepared[slot],
                            _now_iso(),
                        ),
                    )
                else:  # remove
                    self._conn.execute(
                        "DELETE FROM account_credentials "
                        "WHERE account_id = ? AND slot = ?",
                        (account_id, slot),
                    )
            self._conn.execute(
                "INSERT INTO account_settings (account_id, settings_json) "
                "VALUES (?, ?) "
                "ON CONFLICT(account_id) DO UPDATE SET "
                "settings_json = excluded.settings_json",
                (account_id, json.dumps(settings)),
            )
        return self.account_credential_status(account_id)

    def close(self) -> None:
        """Close the underlying connection. Safe to call more than once."""
        with self._lock:
            self._conn.close()

    def __enter__(self) -> Storage:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def create_session(
        self,
        world_theme: str,
        title: str | None = None,
        premise: str | None = None,
        dm_style: DmStyle | dict | None = None,
        *,
        owner_id: str | None = None,
    ) -> str:
        """Persist a new session and return its unique id.

        ``title`` defaults to ``world_theme`` when omitted or empty.
        ``premise`` is an optional LLM-generated story premise for the
        campaign setting. ``dm_style`` is an optional DM narration style
        (a :class:`~open_tavern.story.style.DmStyle` or raw dict); it is
        stored normalized via :func:`normalize_dm_style`, or ``NULL`` when
        omitted.
        """
        session_id = uuid4().hex
        now = _now_iso()
        style_json = (
            json.dumps(asdict(normalize_dm_style(dm_style)))
            if dm_style is not None
            else None
        )
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO sessions "
                "(id, created_at, world_theme, premise, title, updated_at, "
                "dm_style_json, owner_id) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    session_id,
                    now,
                    world_theme,
                    premise,
                    title or world_theme,
                    now,
                    style_json,
                    owner_id,
                ),
            )
        return session_id

    def save_state(self, session_id: str, state: GameState) -> None:
        """Persist ``state`` for ``session_id`` and bump ``updated_at``.

        Only the persistable projection is stored (character is kept separately
        via :meth:`save_character`).
        """
        data_json = json.dumps(state_to_persistable(state))
        with self._lock, self._conn:
            self._conn.execute(
                "UPDATE sessions SET state_json = ?, updated_at = ? WHERE id = ?",
                (data_json, _now_iso(), session_id),
            )

    def save_turn(
        self,
        session_id: str,
        state: GameState,
        user_message: str,
        assistant_message: str,
        rolls: tuple[RollOutcome, ...] = (),
    ) -> None:
        """Persist one completed turn atomically.

        Writes the updated game state and both transcript messages (player
        action + GM narration) in a single transaction, so a crash between
        writes can never leave the state and the transcript diverging (e.g.
        state advanced while the player's message was lost). Bumps
        ``updated_at`` like :meth:`save_state`.

        ``rolls`` are the check outcomes resolved for this turn; when
        non-empty they are stored as JSON on the assistant message row so a
        reloaded transcript can replay the results. Turns without checks
        store ``NULL``.
        """
        data_json = json.dumps(state_to_persistable(state))
        rolls_json = json.dumps([asdict(roll) for roll in rolls]) if rolls else None
        now = _now_iso()
        with self._lock, self._conn:
            self._conn.execute(
                "UPDATE sessions SET state_json = ?, updated_at = ? WHERE id = ?",
                (data_json, now, session_id),
            )
            self._conn.execute(
                "INSERT INTO messages (session_id, role, content, created_at) "
                "VALUES (?, ?, ?, ?)",
                (session_id, "user", user_message, now),
            )
            self._conn.execute(
                "INSERT INTO messages "
                "(session_id, role, content, created_at, rolls_json) "
                "VALUES (?, ?, ?, ?, ?)",
                (session_id, "assistant", assistant_message, now, rolls_json),
            )

    def save_opening(
        self, session_id: str, state: GameState, opening: str | None
    ) -> None:
        """Persist the seeded game state and opening narration atomically.

        Mirrors :meth:`save_turn` for character creation: the state and the
        opening assistant message commit in a single transaction, so a crash
        between writes can never leave state and transcript diverging. The
        message row is written only when ``opening`` is non-empty. Bumps
        ``updated_at`` like :meth:`save_state`.
        """
        data_json = json.dumps(state_to_persistable(state))
        now = _now_iso()
        with self._lock, self._conn:
            self._conn.execute(
                "UPDATE sessions SET state_json = ?, updated_at = ? WHERE id = ?",
                (data_json, now, session_id),
            )
            if opening:
                self._conn.execute(
                    "INSERT INTO messages (session_id, role, content, created_at) "
                    "VALUES (?, ?, ?, ?)",
                    (session_id, "assistant", opening, now),
                )

    def load_state(
        self, session_id: str, character: CharacterSheet
    ) -> GameState | None:
        """Rebuild the saved :class:`GameState`, or ``None`` if absent.

        ``character`` is the normalized sheet (see :meth:`load_character`);
        ``state_from_persistable`` never trusts stored numbers.
        """
        with self._lock:
            row = self._conn.execute(
                "SELECT state_json FROM sessions WHERE id = ?",
                (session_id,),
            ).fetchone()
            if row is None or row["state_json"] is None:
                return None
            return state_from_persistable(character, json.loads(row["state_json"]))

    def list_sessions(
        self, limit: int = 50, offset: int = 0, *, owner_id: str | None = None
    ) -> list[dict]:
        """Return summary rows ordered by ``updated_at`` descending.

        Each row is ``{id, title, world_theme, created_at, updated_at,
        character_name}``; ``character_name`` is pulled from the joined
        character's ``character_name`` column (``None`` when no character saved).
        ``limit`` caps the result size (default 50) and ``offset`` pages
        through it, so the query stays bounded on large databases.
        """
        with self._lock:
            rows = self._conn.execute(
                "SELECT s.id, s.title, s.world_theme, s.created_at, s.updated_at, "
                "c.character_name AS character_name "
                "FROM sessions AS s "
                "LEFT JOIN characters AS c ON c.session_id = s.id "
                + ("WHERE s.owner_id = ? " if owner_id is not None else "")
                +
                "ORDER BY s.updated_at DESC "
                "LIMIT ? OFFSET ?",
                (owner_id, limit, offset) if owner_id is not None else (limit, offset),
            ).fetchall()
            result: list[dict] = []
            for row in rows:
                result.append(
                    {
                        "id": row["id"],
                        "title": row["title"] or row["world_theme"],
                        "world_theme": row["world_theme"],
                        "created_at": row["created_at"],
                        "updated_at": row["updated_at"] or row["created_at"],
                        "character_name": row["character_name"],
                    }
                )
        return result

    def session_owned_by(self, session_id: str, owner_id: str) -> bool:
        with self._lock:
            return self._conn.execute(
                "SELECT 1 FROM sessions WHERE id = ? AND owner_id = ?",
                (session_id, owner_id),
            ).fetchone() is not None

    def rename_session(self, session_id: str, title: str) -> bool:
        """Set ``title`` for ``session_id``; return ``True`` if a row changed."""
        with self._lock, self._conn:
            cur = self._conn.execute(
                "UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?",
                (title, _now_iso(), session_id),
            )
        return cur.rowcount > 0

    def delete_session(self, session_id: str) -> bool:
        """Delete a session and its character, messages, and items.

        ``state_json`` lives on the ``sessions`` row so it is removed with it.
        Returns ``True`` if the session existed.
        """
        with self._lock, self._conn:
            cur = self._conn.execute("DELETE FROM sessions WHERE id = ?", (session_id,))
            existed = cur.rowcount > 0
            if existed:
                self._conn.execute(
                    "DELETE FROM characters WHERE session_id = ?", (session_id,)
                )
                self._conn.execute(
                    "DELETE FROM messages WHERE session_id = ?", (session_id,)
                )
                self._conn.execute(
                    "DELETE FROM items WHERE session_id = ?", (session_id,)
                )
        return existed

    def touch_session(self, session_id: str) -> None:
        """Set ``updated_at`` to now for ``session_id``."""
        with self._lock, self._conn:
            self._conn.execute(
                "UPDATE sessions SET updated_at = ? WHERE id = ?",
                (_now_iso(), session_id),
            )

    def save_character(self, session_id: str, character: CharacterSheet) -> None:
        """Serialize ``character`` to JSON and upsert it for ``session_id``."""
        data_json = json.dumps(asdict(character), default=_json_default)
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO characters (session_id, data_json, character_name) "
                "VALUES (?, ?, ?) "
                "ON CONFLICT(session_id) DO UPDATE SET "
                "data_json = excluded.data_json, "
                "character_name = excluded.character_name",
                (session_id, data_json, character.name or None),
            )

    def load_character(self, session_id: str) -> CharacterSheet | None:
        """Reconstruct the character for ``session_id``, or ``None``.

        Rebuilds via :func:`open_tavern.character.normalize` so every derived
        value is recomputed from raw data rather than trusted from storage.
        """
        with self._lock:
            row = self._conn.execute(
                "SELECT data_json FROM characters WHERE session_id = ?",
                (session_id,),
            ).fetchone()
            if row is None:
                return None
            return normalize(json.loads(row["data_json"]))

    def append_message(self, session_id: str, role: str, content: str) -> None:
        """Persist a single chat message for ``session_id``."""
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO messages (session_id, role, content, created_at) "
                "VALUES (?, ?, ?, ?)",
                (session_id, role, content, _now_iso()),
            )

    def load_messages(self, session_id: str) -> list[dict]:
        """Return the most recent messages for ``session_id`` in insertion order.

        Rows are selected newest-first and reversed in Python, avoiding an
        unbounded read of the whole transcript. The window size is bounded by
        :data:`MESSAGE_LOAD_LIMIT` (default 500); adjust that module constant
        to change the limit — the signature stays stable.

        Assistant messages carry a ``rolls`` key: the check outcomes persisted
        with that narration (``[]`` for rows saved before rolls were stored or
        for turns without checks). Player messages keep the two-key shape.
        """
        with self._lock:
            rows = self._conn.execute(
                "SELECT role, content, rolls_json FROM messages "
                "WHERE session_id = ? ORDER BY id DESC LIMIT ?",
                (session_id, MESSAGE_LOAD_LIMIT),
            ).fetchall()
        messages: list[dict] = []
        for row in reversed(rows):
            message = {"role": row["role"], "content": row["content"]}
            if row["role"] == "assistant":
                message["rolls"] = (
                    json.loads(row["rolls_json"]) if row["rolls_json"] else []
                )
            messages.append(message)
        return messages

    def session_exists(self, session_id: str) -> bool:
        """Return ``True`` if a session row with ``session_id`` exists.

        Existence check without loading the character JSON or transcript, so
        endpoint guards stay O(1) instead of issuing three queries.
        """
        with self._lock:
            row = self._conn.execute(
                "SELECT 1 FROM sessions WHERE id = ?", (session_id,)
            ).fetchone()
        return row is not None

    def character_exists(self, session_id: str) -> bool:
        """Return ``True`` if a character row exists for ``session_id``."""
        with self._lock:
            row = self._conn.execute(
                "SELECT 1 FROM characters WHERE session_id = ?", (session_id,)
            ).fetchone()
        return row is not None

    def load_session(self, session_id: str) -> dict | None:
        """Return full session state, or ``None`` if the session is unknown."""
        with self._lock:
            row = self._conn.execute(
                "SELECT world_theme, premise FROM sessions WHERE id = ?",
                (session_id,),
            ).fetchone()
            if row is None:
                return None
            return {
                "world_theme": row["world_theme"],
                "premise": row["premise"],
                "character": self.load_character(session_id),
                "messages": self.load_messages(session_id),
            }

    def session_premise(self, session_id: str) -> str | None:
        """Return the stored ``premise`` for ``session_id``, or ``None``.

        Single-column probe for the action path, which only needs the premise
        and must not pay for the full character JSON and transcript that
        :meth:`load_session` loads.
        """
        with self._lock:
            row = self._conn.execute(
                "SELECT premise FROM sessions WHERE id = ?", (session_id,)
            ).fetchone()
        if row is None:
            return None
        return row["premise"]

    def session_dm_style(self, session_id: str) -> DmStyle | None:
        """Return the stored DM narration style for ``session_id``, or ``None``.

        Single-column probe mirroring :meth:`session_premise`. Sessions
        created before schema v5 and cleared styles store ``NULL`` and probe
        as ``None``. A stored value is returned normalized so a hand-edited
        row always yields a usable style.
        """
        with self._lock:
            row = self._conn.execute(
                "SELECT dm_style_json FROM sessions WHERE id = ?", (session_id,)
            ).fetchone()
        if row is None or row["dm_style_json"] is None:
            return None
        try:
            data = json.loads(row["dm_style_json"])
        except (TypeError, ValueError):
            return None
        return normalize_dm_style(data)

    def update_dm_style(self, session_id: str, style: DmStyle | dict | None) -> bool:
        """Set the DM narration style for ``session_id``; ``True`` if a row changed.

        ``None`` clears the style (later probes return ``None``). Like
        :meth:`rename_session`, bumps ``updated_at``.
        """
        style_json = (
            json.dumps(asdict(normalize_dm_style(style))) if style is not None else None
        )
        with self._lock, self._conn:
            cur = self._conn.execute(
                "UPDATE sessions SET dm_style_json = ?, updated_at = ? WHERE id = ?",
                (style_json, _now_iso(), session_id),
            )
        return cur.rowcount > 0

    def session_summary(self, session_id: str) -> dict | None:
        """Return a single session summary row, or ``None`` if unknown."""
        with self._lock:
            row = self._conn.execute(
                "SELECT s.id, s.title, s.world_theme, s.created_at, s.updated_at, "
                "c.character_name AS character_name "
                "FROM sessions AS s "
                "LEFT JOIN characters AS c ON c.session_id = s.id "
                "WHERE s.id = ?",
                (session_id,),
            ).fetchone()
        if row is None:
            return None
        return {
            "id": row["id"],
            "title": row["title"] or row["world_theme"],
            "world_theme": row["world_theme"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"] or row["created_at"],
            "character_name": row["character_name"],
        }
