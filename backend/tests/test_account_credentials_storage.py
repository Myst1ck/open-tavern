"""Tests for per-account encrypted credential storage (schema v8).

All keys are fake; the Fernet key comes from monkeypatched environment so
tests never depend on deployment secrets.
"""

from __future__ import annotations

import sqlite3

import pytest
from cryptography.fernet import Fernet

from open_tavern.storage import Storage
from open_tavern.storage.account_credentials import (
    CredentialBinding,
    CredentialMismatchError,
    CredentialOp,
    CredentialUnavailableError,
    credentials_available,
    decrypt_credential,
    encrypt_credential,
    normalize_destination,
)

FAKE_KEY = "sk-fake-not-real-0123456789abcdef"
OPENAI_DEST = "https://api.openai.com/v1"
OPENROUTER_DEST = "https://openrouter.ai/api/v1"


@pytest.fixture
def cred_key(monkeypatch):
    key = Fernet.generate_key().decode()
    monkeypatch.setenv("OPEN_TAVERN_CREDENTIALS_KEY", key)
    return key


@pytest.fixture
def storage(tmp_path):
    store = Storage(str(tmp_path / "test.db"))
    store.init()
    yield store
    store.close()


@pytest.fixture
def account(storage, cred_key):
    return storage.create_account("alice", "password123")["id"]


# --- schema v7 -> v8 upgrade ----------------------------------------------


def _make_v7_db(path) -> None:
    conn = sqlite3.connect(path)
    conn.executescript(
        "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);"
        "INSERT INTO meta (key, value) VALUES ('schema_version', '7');"
        "CREATE TABLE accounts (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE,"
        " password_hash TEXT NOT NULL, created_at TEXT NOT NULL);"
        "CREATE TABLE account_tokens (token_hash TEXT PRIMARY KEY,"
        " account_id TEXT NOT NULL REFERENCES accounts(id), created_at TEXT NOT NULL,"
        " expires_at TEXT NOT NULL);"
        "CREATE TABLE account_settings (account_id TEXT PRIMARY KEY"
        " REFERENCES accounts(id), settings_json TEXT NOT NULL);"
        "INSERT INTO accounts (id, username, password_hash, created_at)"
        " VALUES ('acc1', 'alice', 'hash', 't0');"
        "INSERT INTO account_settings (account_id, settings_json)"
        " VALUES ('acc1', '{\"theme\": \"v7\"}');"
    )
    conn.commit()
    conn.close()


def test_v7_to_v8_upgrade_preserves_accounts_and_settings(tmp_path):
    path = tmp_path / "v7.db"
    _make_v7_db(path)

    store = Storage(str(path))
    store.init()
    try:
        # Existing account + settings rows survive the upgrade.
        assert store.get_account_settings("acc1") == {"theme": "v7"}
        assert store.account_credential_status("acc1") == {
            "text": False,
            "image": False,
        }
        conn = sqlite3.connect(path)
        try:
            version = conn.execute(
                "SELECT value FROM meta WHERE key = 'schema_version'"
            ).fetchone()
            tables = {
                row[0]
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                )
            }
            cols = {
                row[1]
                for row in conn.execute("PRAGMA table_info(account_credentials)")
            }
        finally:
            conn.close()
        assert version is not None and version[0] == "8"
        assert "account_credentials" in tables
        assert {"account_id", "slot", "provider", "destination", "ciphertext",
                "updated_at"} <= cols
    finally:
        store.close()


# --- encryption at rest ----------------------------------------------------


def test_plaintext_key_never_reaches_disk(tmp_path, cred_key):
    store = Storage(str(tmp_path / "test.db"))
    store.init()
    try:
        account_id = store.create_account("alice", "password123")["id"]
        store.set_account_credential(account_id, "text", "openai", OPENAI_DEST, FAKE_KEY)
    finally:
        store.close()

    data = (tmp_path / "test.db").read_bytes()
    assert FAKE_KEY.encode() not in data


# --- set / get roundtrip ----------------------------------------------------


def test_set_get_roundtrip_survives_reopen(tmp_path, cred_key):
    store = Storage(str(tmp_path / "test.db"))
    store.init()
    try:
        account_id = store.create_account("alice", "password123")["id"]
        store.set_account_credential(account_id, "text", "openai", OPENAI_DEST, FAKE_KEY)
        assert store.account_credential_status(account_id) == {
            "text": True,
            "image": False,
        }
    finally:
        store.close()

    store2 = Storage(str(tmp_path / "test.db"))
    store2.init()
    try:
        assert (
            store2.get_account_credential(account_id, "text", "openai", OPENAI_DEST)
            == FAKE_KEY
        )
    finally:
        store2.close()


def test_wrong_provider_or_destination_raises_mismatch(storage, account):
    storage.set_account_credential(account, "text", "openai", OPENAI_DEST, FAKE_KEY)

    with pytest.raises(CredentialMismatchError):
        storage.get_account_credential(
            account, "text", "openrouter", OPENROUTER_DEST
        )
    with pytest.raises(CredentialMismatchError):
        storage.get_account_credential(account, "text", "openai", "https://api.openai.com/v2")

    # A different slot or a different account has no row: nothing leaks.
    assert storage.get_account_credential(account, "image", "openai", OPENAI_DEST) is None
    other = storage.create_account("bob", "password123")["id"]
    assert storage.get_account_credential(other, "text", "openai", OPENAI_DEST) is None


def test_account_credential_provider_returns_stored_provider_or_none(storage, account):
    # No row yet: None, without decrypting anything.
    assert storage.account_credential_provider(account, "text") is None

    storage.set_account_credential(account, "text", "openai", OPENAI_DEST, FAKE_KEY)

    assert storage.account_credential_provider(account, "text") == "openai"
    # Slot isolation: the image slot holds no row.
    assert storage.account_credential_provider(account, "image") is None
    # Account isolation: another account's credentials are invisible.
    other = storage.create_account("bob", "password123")["id"]
    assert storage.account_credential_provider(other, "text") is None


def test_payload_binding_mismatch_raises(storage, account):
    # A ciphertext bound to one account must not decrypt for another, even
    # when the row columns claim the right binding.
    token = encrypt_credential(
        CredentialBinding(account, "text", "openai", OPENAI_DEST), FAKE_KEY
    )
    other = storage.create_account("bob", "password123")["id"]
    with storage._lock, storage._conn:
        storage._conn.execute(
            "INSERT INTO account_credentials "
            "(account_id, slot, provider, destination, ciphertext, updated_at) "
            "VALUES (?, 'text', 'openai', ?, ?, 't0')",
            (other, OPENAI_DEST, token),
        )

    with pytest.raises(CredentialMismatchError):
        storage.get_account_credential(other, "text", "openai", OPENAI_DEST)


# --- unavailable / invalid deployment key -----------------------------------


def test_missing_key_raises_unavailable_and_keeps_row(tmp_path, cred_key, monkeypatch):
    store = Storage(str(tmp_path / "test.db"))
    store.init()
    try:
        account_id = store.create_account("alice", "password123")["id"]
        store.set_account_credential(account_id, "text", "openai", OPENAI_DEST, FAKE_KEY)
    finally:
        store.close()

    assert credentials_available() is True
    monkeypatch.delenv("OPEN_TAVERN_CREDENTIALS_KEY")
    assert credentials_available() is False

    store = Storage(str(tmp_path / "test.db"))
    store.init()
    try:
        # Neither a write nor a read may touch the existing ciphertext.
        with pytest.raises(CredentialUnavailableError):
            store.set_account_credential(
                account_id, "text", "openai", OPENAI_DEST, "sk-replacement"
            )
        with pytest.raises(CredentialUnavailableError):
            store.get_account_credential(account_id, "text", "openai", OPENAI_DEST)
    finally:
        store.close()

    # The original ciphertext still decrypts with the original key: the row
    # was never overwritten or dropped.
    monkeypatch.setenv("OPEN_TAVERN_CREDENTIALS_KEY", cred_key)
    store = Storage(str(tmp_path / "test.db"))
    store.init()
    try:
        assert (
            store.get_account_credential(account_id, "text", "openai", OPENAI_DEST)
            == FAKE_KEY
        )
    finally:
        store.close()


def test_invalid_key_raises_unavailable(monkeypatch):
    monkeypatch.setenv("OPEN_TAVERN_CREDENTIALS_KEY", "not-a-fernet-key")
    assert credentials_available() is False
    binding = CredentialBinding("acc", "text", "openai", OPENAI_DEST)
    with pytest.raises(CredentialUnavailableError):
        encrypt_credential(binding, FAKE_KEY)
    with pytest.raises(CredentialUnavailableError):
        decrypt_credential(binding, "whatever")


# --- apply_account_settings --------------------------------------------------


def test_apply_set_keep_and_remove(storage, account):
    status = storage.apply_account_settings(
        account,
        {"theme": "x"},
        {"text": CredentialOp("set", "openai", OPENAI_DEST, FAKE_KEY)},
    )
    assert status == {"text": True, "image": False}
    assert storage.get_account_settings(account) == {"theme": "x"}

    # keep with a matching binding reuses the stored key and saves settings.
    status = storage.apply_account_settings(
        account, {"theme": "y"}, {"text": CredentialOp("keep", "openai", OPENAI_DEST)}
    )
    assert status == {"text": True, "image": False}
    assert storage.get_account_settings(account) == {"theme": "y"}
    assert (
        storage.get_account_credential(account, "text", "openai", OPENAI_DEST)
        == FAKE_KEY
    )

    # remove clears the slot.
    status = storage.apply_account_settings(
        account, {"theme": "z"}, {"text": CredentialOp("remove")}
    )
    assert status == {"text": False, "image": False}
    assert storage.get_account_credential(account, "text", "openai", OPENAI_DEST) is None


def test_apply_keep_mismatch_rolls_back_settings(storage, account):
    storage.set_account_credential(account, "text", "openai", OPENAI_DEST, FAKE_KEY)
    storage.save_account_settings(account, {"theme": "v1"})

    with pytest.raises(CredentialMismatchError):
        storage.apply_account_settings(
            account,
            {"theme": "v2"},
            {"text": CredentialOp("keep", "openrouter", OPENROUTER_DEST)},
        )

    # The failed save changed neither settings nor credentials.
    assert storage.get_account_settings(account) == {"theme": "v1"}
    assert (
        storage.get_account_credential(account, "text", "openai", OPENAI_DEST)
        == FAKE_KEY
    )


def test_apply_without_op_is_a_noop_and_bad_slot_rejected(storage, account):
    storage.set_account_credential(account, "text", "openai", OPENAI_DEST, FAKE_KEY)

    # A slot missing from ops is kept without any binding check.
    status = storage.apply_account_settings(account, {"theme": "n"}, {})
    assert status == {"text": True, "image": False}
    assert (
        storage.get_account_credential(account, "text", "openai", OPENAI_DEST)
        == FAKE_KEY
    )

    with pytest.raises(ValueError):
        storage.apply_account_settings(account, {}, {"voice": CredentialOp("remove")})


def test_apply_set_with_unavailable_key_writes_nothing(
    tmp_path, cred_key, monkeypatch
):
    store = Storage(str(tmp_path / "test.db"))
    store.init()
    try:
        account_id = store.create_account("alice", "password123")["id"]
        store.set_account_credential(account_id, "text", "openai", OPENAI_DEST, FAKE_KEY)
        store.save_account_settings(account_id, {"theme": "v1"})
    finally:
        store.close()

    monkeypatch.delenv("OPEN_TAVERN_CREDENTIALS_KEY")
    store = Storage(str(tmp_path / "test.db"))
    store.init()
    try:
        with pytest.raises(CredentialUnavailableError):
            store.apply_account_settings(
                account_id,
                {"theme": "v2"},
                {"text": CredentialOp("set", "openai", OPENAI_DEST, "sk-new")},
            )
        assert store.get_account_settings(account_id) == {"theme": "v1"}
        assert store.account_credential_status(account_id) == {
            "text": True,
            "image": False,
        }
    finally:
        store.close()


# --- encrypt / decrypt primitives --------------------------------------------


def test_encrypt_decrypt_roundtrip_and_binding_check(account):
    binding = CredentialBinding(account, "text", "openai", OPENAI_DEST)
    token = encrypt_credential(binding, FAKE_KEY)
    assert decrypt_credential(binding, token) == FAKE_KEY

    wrong = CredentialBinding("other-account", "text", "openai", OPENAI_DEST)
    with pytest.raises(CredentialMismatchError):
        decrypt_credential(wrong, token)
    with pytest.raises(CredentialMismatchError):
        decrypt_credential(binding, "not-a-fernet-token")


# --- normalize_destination ----------------------------------------------------


def test_normalize_named_providers_ignore_base_url():
    assert normalize_destination("OpenAI", "https://evil.example") == OPENAI_DEST
    assert normalize_destination(" openrouter ") == OPENROUTER_DEST
    assert normalize_destination("openai") == OPENAI_DEST


def test_normalize_local_urls():
    assert normalize_destination("local", "http://Localhost:80/") == "http://localhost"
    assert normalize_destination("local", "https://Example.COM:443/v1/") == (
        "https://example.com/v1"
    )
    assert normalize_destination("local", "http://example.com:8443/v1/") == (
        "http://example.com:8443/v1"
    )
    assert normalize_destination("local", "https://example.com/a/b//") == (
        "https://example.com/a/b"
    )


@pytest.mark.parametrize(
    "provider, base_url",
    [
        ("off", ""),
        ("off", "https://example.com"),
        ("", ""),
        ("unknown", "https://example.com"),
        ("local", ""),
        ("local", "example.com"),
        ("local", "https://user:pass@example.com"),
        ("local", "https://example.com?q=1"),
        ("local", "https://example.com#frag"),
    ],
)
def test_normalize_rejects_bad_destinations(provider, base_url):
    with pytest.raises(ValueError):
        normalize_destination(provider, base_url)
