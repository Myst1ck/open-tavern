"""Site-account identity, sessions, and synced-preferences behavior (slice 1).

Covers register/login/logout/me, malformed and duplicate input, wrong
password, token expiry/revocation, persisted-settings isolation, and the
server-side whitelist that rejects secret fields (API keys) and credentials
hidden in synced URL fields.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient

from open_tavern.api.main import create_app
from open_tavern.api.routes.auth import DEFAULT_TOKEN_TTL_SECONDS
from open_tavern.api.runtime import get_storage
from open_tavern.storage import Storage


@pytest.fixture
def storage() -> Storage:
    store = Storage(":memory:")
    store.init()
    yield store
    store.close()


def _app(storage: Storage) -> TestClient:
    app = create_app()
    app.dependency_overrides[get_storage] = lambda: storage
    return TestClient(app)


def _register(client: TestClient, username: str = "hero", password: str = "swordfish!9"):
    return client.post("/auth/register", json={"username": username, "password": password})


def _login(client: TestClient, username: str = "hero", password: str = "swordfish!9"):
    return client.post("/auth/login", json={"username": username, "password": password})


def _token_of(resp) -> str:
    return resp.json()["token"]


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


# ── Register / login / me ───────────────────────────────────────────────────


def test_register_returns_token_and_user(storage):
    client = _app(storage)

    resp = _register(client)

    assert resp.status_code == 201
    body = resp.json()
    assert body["user"]["username"] == "hero"
    assert _token_of(resp) != ""
    me = client.get("/auth/me", headers=_auth(_token_of(resp)))
    assert me.status_code == 200
    assert me.json()["username"] == "hero"


def test_register_rejects_duplicate_username(storage):
    client = _app(storage)
    _register(client)

    resp = _register(client)

    assert resp.status_code == 409
    assert resp.json()["detail"] == "username already exists"


def test_register_rejects_malformed_input(storage):
    client = _app(storage)

    for body in (
        {"username": "", "password": "swordfish!9"},
        {"username": "hero", "password": ""},
        {"username": "hero", "password": "short"},  # < 8 chars
        {"username": "bad name!", "password": "swordfish!9"},
        {"username": "hero"},
        {"password": "swordfish!9"},
        {},
    ):
        resp = client.post("/auth/register", json=body)
        assert resp.status_code == 422, body


def test_login_wrong_password_401(storage):
    client = _app(storage)
    _register(client)

    resp = _login(client, password="wrong-password")

    assert resp.status_code == 401


def test_login_unknown_user_401(storage):
    client = _app(storage)

    resp = _login(client)

    assert resp.status_code == 401
    # Same error shape as wrong password: no existence oracle.
    assert resp.json()["detail"] == "invalid username or password"


def test_me_requires_bearer(storage):
    client = _app(storage)

    assert client.get("/auth/me").status_code == 401
    assert client.get("/auth/me", headers={"Authorization": "Basic abc"}).status_code == 401


def test_me_rejects_garbage_and_unknown_token(storage):
    client = _app(storage)
    _register(client)

    assert client.get("/auth/me", headers=_auth("not-a-token")).status_code == 401


# ── Logout / expiry / revocation ────────────────────────────────────────────


def test_logout_revokes_token(storage):
    client = _app(storage)
    resp = _register(client)
    token = _token_of(resp)

    out = client.post("/auth/logout", headers=_auth(token))

    assert out.status_code == 200
    assert client.get("/auth/me", headers=_auth(token)).status_code == 401
    # Re-login issues a fresh, working token.
    token2 = _token_of(_login(client))
    assert client.get("/auth/me", headers=_auth(token2)).status_code == 200


def test_expired_token_rejected(storage):
    client = _app(storage)
    token = _token_of(_register(client))
    account_id = client.get("/auth/me", headers=_auth(token)).json()["id"]
    # Backdate the token past expiry.
    past = (datetime.now(UTC) - timedelta(seconds=10)).isoformat()
    with storage._conn:
        storage._conn.execute(
            "UPDATE account_tokens SET expires_at = ? WHERE account_id = ?",
            (past, account_id),
        )

    assert client.get("/auth/me", headers=_auth(token)).status_code == 401


def test_token_ttl_is_bounded(storage):
    from open_tavern.storage.db import _now_iso

    client = _app(storage)
    token = _token_of(_register(client))
    account_id = client.get("/auth/me", headers=_auth(token)).json()["id"]
    with storage._conn:
        row = storage._conn.execute(
            "SELECT created_at, expires_at FROM account_tokens WHERE account_id = ?",
            (account_id,),
        ).fetchone()
    assert row is not None
    assert row["created_at"] <= _now_iso()
    assert row["expires_at"] > _now_iso()
    assert DEFAULT_TOKEN_TTL_SECONDS <= 60 * 60 * 24 * 90


def test_tokens_are_hashed_at_rest(storage):
    client = _app(storage)
    token = _token_of(_register(client))

    with storage._conn:
        rows = storage._conn.execute("SELECT token_hash FROM account_tokens").fetchall()
    assert len(rows) == 1
    assert token not in rows[0]["token_hash"]
    assert rows[0]["token_hash"] != token


# ── Credential endpoint throttling ──────────────────────────────────────────


def test_register_throttled_per_ip(storage):
    from open_tavern.api import guards

    client = _app(storage)

    limit = guards.credential_limiter.max_requests
    for i in range(limit):
        resp = _register(client, username=f"user{i}")
        assert resp.status_code == 201, i
    resp = _register(client, username="overflow")
    assert resp.status_code == 429


def test_login_throttled_per_ip(storage):
    from open_tavern.api import guards

    client = _app(storage)
    _register(client)

    limit = guards.credential_limiter.max_requests
    for _ in range(limit):
        resp = _login(client, password="wrong-password")
        assert resp.status_code == 401
    resp = _login(client)
    assert resp.status_code == 429


# ── Settings sync + whitelist ───────────────────────────────────────────────


def test_settings_defaults_and_roundtrip(storage):
    client = _app(storage)
    token = _token_of(_register(client))
    headers = _auth(token)

    got = client.get("/settings", headers=headers)
    assert got.status_code == 200
    defaults = got.json()
    assert defaults["theme"] == "dark"
    assert defaults["text"]["provider"] == "local"
    assert defaults["image"]["provider"] == "off"

    payload = {
        "theme": "arcane",
        "text": {"provider": "openrouter", "model": "x/y", "baseUrl": ""},
        "image": {"provider": "off", "model": "", "baseUrl": ""},
    }
    put = client.put("/settings", json=payload, headers=headers)
    assert put.status_code == 200
    assert client.get("/settings", headers=headers).json() == payload


def test_settings_isolated_per_account(storage):
    client = _app(storage)
    token_a = _token_of(_register(client, username="alice", password="swordfish!9"))
    token_b = _token_of(_register(client, username="bob", password="swordfish!9"))
    client.put(
        "/settings",
        json={"theme": "tavern", "text": {"provider": "local", "model": "m", "baseUrl": ""}, "image": {"provider": "off", "model": "", "baseUrl": ""}},
        headers=_auth(token_a),
    )

    bob = client.get("/settings", headers=_auth(token_b)).json()

    assert bob["theme"] == "dark"  # untouched defaults


def test_settings_rejects_api_key_field(storage):
    client = _app(storage)
    token = _token_of(_register(client))

    resp = client.put(
        "/settings",
        json={
            "theme": "dark",
            "text": {"provider": "local", "model": "m", "baseUrl": "", "apiKey": "sk-evil"},
            "image": {"provider": "off", "model": "", "baseUrl": ""},
        },
        headers=_auth(token),
    )

    assert resp.status_code == 422


def test_settings_rejects_credential_in_url(storage):
    client = _app(storage)
    token = _token_of(_register(client))

    resp = client.put(
        "/settings",
        json={
            "theme": "dark",
            "text": {
                "provider": "local",
                "model": "m",
                "baseUrl": "http://user:pass@localhost:11434/v1",
            },
            "image": {"provider": "off", "model": "", "baseUrl": ""},
        },
        headers=_auth(token),
    )

    assert resp.status_code == 422


def test_settings_require_auth(storage):
    client = _app(storage)
    payload = {
        "theme": "dark",
        "text": {"provider": "local", "model": "", "baseUrl": ""},
        "image": {"provider": "off", "model": "", "baseUrl": ""},
    }

    assert client.get("/settings").status_code == 401
    assert client.put("/settings", json=payload).status_code == 401
    assert client.put("/settings", json=payload, headers=_auth("bogus")).status_code == 401


# ── Credential sync endpoints (slice 2) ─────────────────────────────────────
#
# The encrypted storage behind these endpoints is owned by slice 1
# (``open_tavern.storage.account_credentials`` + ``Storage`` credential
# methods). All keys below are fake; the Fernet key is provisioned per test
# via monkeypatched environment, never a deployment secret.

FAKE_TEXT_KEY = "sk-fake-text-sync-key-0001"
FAKE_TEXT_KEY_2 = "sk-fake-text-sync-key-0002"
FAKE_IMAGE_KEY = "img-fake-image-sync-key-0003"
FAKE_EXTRA_SECRET = "sk-fake-extra-field-key-9999"

OPENAI_DEST = "https://api.openai.com/v1"
OPENROUTER_DEST = "https://openrouter.ai/api/v1"

CREDENTIAL_UNAVAILABLE_DETAIL = "Credential sync is unavailable on this server."
CREDENTIAL_MISMATCH_DETAIL = (
    "Saved API key does not match the provider destination; enter a new key."
)


@pytest.fixture
def cred_env(monkeypatch):
    """Provision a valid deployment Fernet key for this test only."""
    from cryptography.fernet import Fernet

    monkeypatch.setenv("OPEN_TAVERN_CREDENTIALS_KEY", Fernet.generate_key().decode())


def _account_id(client: TestClient, token: str) -> str:
    return client.get("/auth/me", headers=_auth(token)).json()["id"]


def _cred_body(
    *,
    theme: str = "dark",
    text_provider: str = "openai",
    text_model: str = "m",
    text_base: str = "",
    image_provider: str = "off",
    image_model: str = "",
    image_base: str = "",
    text_action: str = "keep",
    text_key: str = "",
    image_action: str = "keep",
    image_key: str = "",
) -> dict:
    return {
        "theme": theme,
        "text": {"provider": text_provider, "model": text_model, "baseUrl": text_base},
        "image": {"provider": image_provider, "model": image_model, "baseUrl": image_base},
        "credentials": {
            "text": {"action": text_action, "apiKey": text_key},
            "image": {"action": image_action, "apiKey": image_key},
        },
    }


def test_credential_routes_require_auth(storage):
    client = _app(storage)
    body = _cred_body()

    assert client.get("/settings/credentials").status_code == 401
    assert client.put("/settings/credentials", json=body).status_code == 401
    assert client.get("/settings/credentials", headers=_auth("bogus")).status_code == 401
    assert client.put("/settings/credentials", json=body, headers=_auth("bogus")).status_code == 401


def test_credential_put_auth_checked_before_body_validation(storage):
    """Auth (401) must run before body parsing: empty/invalid bodies never
    short-circuit to 422 for unauthenticated callers."""
    client = _app(storage)

    # No token: empty and invalid bodies still yield 401, not 422.
    empty = client.put("/settings/credentials", json={})
    assert empty.status_code == 401
    raw = client.put(
        "/settings/credentials", content="{not json", headers={"Content-Type": "application/json"}
    )
    assert raw.status_code == 401

    # Authenticated: empty/invalid bodies yield a generic 422 with no echo.
    token = _token_of(_register(client))
    headers = _auth(token)
    got_empty = client.put("/settings/credentials", json={}, headers=headers)
    assert got_empty.status_code == 422
    assert got_empty.json()["detail"] not in ("", None)

    got_raw = client.put(
        "/settings/credentials",
        content="{not json",
        headers={**headers, "Content-Type": "application/json"},
    )
    assert got_raw.status_code == 422
    assert "{not json" not in got_raw.text

    got_list = client.put(
        "/settings/credentials", json=[1, 2], headers=headers
    )
    assert got_list.status_code == 422


def test_credential_put_auth_precedes_body_validation(storage, cred_env):
    client = _app(storage)
    token = _token_of(_register(client))

    # Unauthenticated + invalid (empty) body: auth wins over 422.
    empty = client.put("/settings/credentials", json={})
    assert empty.status_code == 401
    # Unauthenticated + valid body: also 401.
    valid = client.put("/settings/credentials", json=_cred_body())
    assert valid.status_code == 401
    # Authenticated + invalid body: still 422, never echoing values.
    invalid = client.put("/settings/credentials", json={}, headers=_auth(token))
    assert invalid.status_code == 422
    assert FAKE_TEXT_KEY not in invalid.text


def test_credential_put_unauthenticated_invalid_body_returns_401(storage):
    """Authentication is checked before body validation: 401 for any body."""
    client = _app(storage)

    # Empty object body (valid JSON, invalid per the model).
    assert client.put("/settings/credentials", json={}).status_code == 401
    # No body at all.
    assert client.put("/settings/credentials").status_code == 401
    # Malformed JSON.
    malformed = client.put(
        "/settings/credentials",
        content=b"{not-json",
        headers={"Content-Type": "application/json"},
    )
    assert malformed.status_code == 401
    # Unknown field smuggling a secret: still 401, secret never echoed.
    smuggled = client.put("/settings/credentials", json={"apiKey": FAKE_EXTRA_SECRET})
    assert smuggled.status_code == 401
    assert FAKE_EXTRA_SECRET not in smuggled.text


def test_credential_put_authenticated_invalid_json_returns_422(storage, cred_env):
    client = _app(storage)
    token = _token_of(_register(client))

    resp = client.put(
        "/settings/credentials",
        content=b"{not-json",
        headers={**_auth(token), "Content-Type": "application/json"},
    )

    assert resp.status_code == 422


def test_credential_status_defaults_are_blank(storage, cred_env):
    client = _app(storage)
    token = _token_of(_register(client))

    got = client.get("/settings/credentials", headers=_auth(token))

    assert got.status_code == 200
    assert got.json() == {
        "available": True,
        "text": {"saved": False},
        "image": {"saved": False},
    }


def test_set_keys_then_status_reports_saved_without_leaking(storage, cred_env):
    client = _app(storage)
    token = _token_of(_register(client))
    headers = _auth(token)

    put = client.put(
        "/settings/credentials",
        json=_cred_body(
            text_action="set",
            text_key=FAKE_TEXT_KEY,
            image_provider="openai",
            image_action="set",
            image_key=FAKE_IMAGE_KEY,
        ),
        headers=headers,
    )

    assert put.status_code == 200
    assert put.json() == {
        "theme": "dark",
        "text": {"provider": "openai", "model": "m", "baseUrl": ""},
        "image": {"provider": "openai", "model": "", "baseUrl": ""},
        "credentials": {
            "available": True,
            "text": {"saved": True},
            "image": {"saved": True},
        },
    }
    for fake in (FAKE_TEXT_KEY, FAKE_IMAGE_KEY):
        assert fake not in put.text

    got = client.get("/settings/credentials", headers=headers)
    assert got.status_code == 200
    assert got.json()["text"]["saved"] is True
    assert got.json()["image"]["saved"] is True
    for fake in (FAKE_TEXT_KEY, FAKE_IMAGE_KEY):
        assert fake not in got.text


def test_credentials_are_isolated_between_accounts(storage, cred_env):
    client = _app(storage)
    token_a = _token_of(_register(client, username="alice"))
    token_b = _token_of(_register(client, username="bob"))
    client.put(
        "/settings/credentials",
        json=_cred_body(text_action="set", text_key=FAKE_TEXT_KEY),
        headers=_auth(token_a),
    )

    # B sees no saved keys, even though the deployment key is configured.
    bob_status = client.get("/settings/credentials", headers=_auth(token_b))
    assert bob_status.json() == {
        "available": True,
        "text": {"saved": False},
        "image": {"saved": False},
    }

    # B cannot keep A's binding: with no row of its own, keep is a no-op that
    # saves B's settings but never touches A's credential.
    put = client.put(
        "/settings/credentials",
        json=_cred_body(text_action="keep"),
        headers=_auth(token_b),
    )
    assert put.status_code == 200
    assert put.json()["credentials"]["text"]["saved"] is False

    account_a = _account_id(client, token_a)
    account_b = _account_id(client, token_b)
    assert (
        storage.get_account_credential(account_a, "text", "openai", OPENAI_DEST)
        == FAKE_TEXT_KEY
    )
    assert (
        storage.get_account_credential(account_b, "text", "openai", OPENAI_DEST) is None
    )


def test_keep_with_blank_key_preserves_stored_key(storage, cred_env):
    client = _app(storage)
    token = _token_of(_register(client))
    headers = _auth(token)
    account_id = _account_id(client, token)

    first = client.put(
        "/settings/credentials",
        json=_cred_body(text_action="set", text_key=FAKE_TEXT_KEY),
        headers=headers,
    )
    assert first.status_code == 200

    again = client.put(
        "/settings/credentials",
        json=_cred_body(theme="light", text_action="keep", text_key=""),
        headers=headers,
    )

    assert again.status_code == 200
    assert again.json()["credentials"]["text"]["saved"] is True
    assert (
        storage.get_account_credential(account_id, "text", "openai", OPENAI_DEST)
        == FAKE_TEXT_KEY
    )


def test_set_replaces_previous_key(storage, cred_env):
    client = _app(storage)
    token = _token_of(_register(client))
    headers = _auth(token)
    account_id = _account_id(client, token)

    client.put(
        "/settings/credentials",
        json=_cred_body(text_action="set", text_key=FAKE_TEXT_KEY),
        headers=headers,
    )
    second = client.put(
        "/settings/credentials",
        json=_cred_body(text_action="set", text_key=FAKE_TEXT_KEY_2),
        headers=headers,
    )

    assert second.status_code == 200
    assert second.json()["credentials"]["text"]["saved"] is True
    assert (
        storage.get_account_credential(account_id, "text", "openai", OPENAI_DEST)
        == FAKE_TEXT_KEY_2
    )


def test_remove_clears_saved_key(storage, cred_env):
    client = _app(storage)
    token = _token_of(_register(client))
    headers = _auth(token)
    account_id = _account_id(client, token)

    client.put(
        "/settings/credentials",
        json=_cred_body(text_action="set", text_key=FAKE_TEXT_KEY),
        headers=headers,
    )
    removed = client.put(
        "/settings/credentials",
        json=_cred_body(text_action="remove"),
        headers=headers,
    )

    assert removed.status_code == 200
    assert removed.json()["credentials"]["text"]["saved"] is False
    assert (
        storage.get_account_credential(account_id, "text", "openai", OPENAI_DEST) is None
    )

    # Removing again without a stored row is a harmless no-op.
    again = client.put(
        "/settings/credentials",
        json=_cred_body(text_action="remove"),
        headers=headers,
    )
    assert again.status_code == 200
    assert again.json()["credentials"]["text"]["saved"] is False


def test_provider_change_with_keep_is_rejected_atomically(storage, cred_env):
    client = _app(storage)
    token = _token_of(_register(client))
    headers = _auth(token)
    account_id = _account_id(client, token)

    client.put(
        "/settings/credentials",
        json=_cred_body(text_provider="openai", text_action="set", text_key=FAKE_TEXT_KEY),
        headers=headers,
    )
    before = client.get("/settings", headers=headers).json()

    resp = client.put(
        "/settings/credentials",
        json=_cred_body(text_provider="openrouter", text_action="keep"),
        headers=headers,
    )

    assert resp.status_code == 422
    assert resp.json()["detail"] == CREDENTIAL_MISMATCH_DETAIL
    # The rejected save changed neither settings nor the stored credential.
    assert client.get("/settings", headers=headers).json() == before
    assert client.get("/settings/credentials", headers=headers).json()["text"]["saved"] is True
    assert (
        storage.get_account_credential(account_id, "text", "openai", OPENAI_DEST)
        == FAKE_TEXT_KEY
    )


def test_atomic_failure_leaves_settings_unchanged(storage, cred_env):
    client = _app(storage)
    token = _token_of(_register(client))
    headers = _auth(token)
    before = client.get("/settings", headers=headers).json()

    # A valid text operation paired with an invalid one (set on a disabled
    # image slot) must not partially apply.
    resp = client.put(
        "/settings/credentials",
        json=_cred_body(
            text_action="set",
            text_key=FAKE_TEXT_KEY,
            image_provider="off",
            image_action="set",
            image_key=FAKE_IMAGE_KEY,
        ),
        headers=headers,
    )

    assert resp.status_code == 422
    assert client.get("/settings", headers=headers).json() == before
    assert client.get("/settings/credentials", headers=headers).json() == {
        "available": True,
        "text": {"saved": False},
        "image": {"saved": False},
    }


def test_set_without_deployment_key_returns_503(storage, cred_env, monkeypatch):
    client = _app(storage)
    token = _token_of(_register(client))
    headers = _auth(token)
    before = client.get("/settings", headers=headers).json()
    monkeypatch.delenv("OPEN_TAVERN_CREDENTIALS_KEY", raising=False)

    resp = client.put(
        "/settings/credentials",
        json=_cred_body(text_action="set", text_key=FAKE_TEXT_KEY),
        headers=headers,
    )

    assert resp.status_code == 503
    assert resp.json()["detail"] == CREDENTIAL_UNAVAILABLE_DETAIL
    assert client.get("/settings", headers=headers).json() == before
    # The server reports browser-only mode instead of failing the status read.
    status = client.get("/settings/credentials", headers=headers)
    assert status.status_code == 200
    assert status.json()["available"] is False


def test_browser_only_mode_when_deployment_key_unset(storage, cred_env, monkeypatch):
    """Without OPEN_TAVERN_CREDENTIALS_KEY the server runs browser-only:
    status reads degrade to ``available: false`` with nothing saved, ``set``
    is rejected with a generic 503 and writes nothing, ``keep``/``remove``
    with nothing stored succeed as no-ops that still persist settings (the
    key is only needed to encrypt a ``set`` or decrypt a stored ``keep``
    row), and the legacy ``/settings`` endpoint keeps working. No response
    ever carries the fake key."""
    client = _app(storage)
    token = _token_of(_register(client))
    headers = _auth(token)
    monkeypatch.delenv("OPEN_TAVERN_CREDENTIALS_KEY", raising=False)

    # Status read degrades instead of failing; nothing is saved.
    status = client.get("/settings/credentials", headers=headers)
    assert status.status_code == 200
    assert status.json() == {
        "available": False,
        "text": {"saved": False},
        "image": {"saved": False},
    }

    # ``set`` is rejected before any write: generic detail, no settings change.
    before = client.get("/settings", headers=headers).json()
    put_set = client.put(
        "/settings/credentials",
        json=_cred_body(text_action="set", text_key=FAKE_TEXT_KEY),
        headers=headers,
    )
    assert put_set.status_code == 503
    assert put_set.json()["detail"] == CREDENTIAL_UNAVAILABLE_DETAIL
    assert FAKE_TEXT_KEY not in put_set.text
    assert client.get("/settings", headers=headers).json() == before

    # ``keep`` with nothing stored: no row means the key is never needed, so
    # this succeeds and persists the settings.
    kept = client.put(
        "/settings/credentials",
        json=_cred_body(theme="light", text_action="keep"),
        headers=headers,
    )
    assert kept.status_code == 200
    assert kept.json()["theme"] == "light"
    assert kept.json()["credentials"] == {
        "available": False,
        "text": {"saved": False},
        "image": {"saved": False},
    }

    # ``remove`` with nothing stored: harmless no-op, settings still persist.
    removed = client.put(
        "/settings/credentials",
        json=_cred_body(theme="light", text_action="remove"),
        headers=headers,
    )
    assert removed.status_code == 200
    assert removed.json()["credentials"]["text"]["saved"] is False

    # The legacy endpoint still persists non-secret settings.
    payload = {
        "theme": "arcane",
        "text": {"provider": "local", "model": "m", "baseUrl": ""},
        "image": {"provider": "off", "model": "", "baseUrl": ""},
    }
    old = client.put("/settings", json=payload, headers=headers)
    assert old.status_code == 200
    assert client.get("/settings", headers=headers).json() == payload

    # GET /settings never contains keys.
    assert FAKE_TEXT_KEY not in client.get("/settings", headers=headers).text


def test_browser_only_mode_status_atomic_and_legacy_settings_work(storage, cred_env, monkeypatch):
    """Sync off (deployment key removed) in one test: status reads report
    browser-only mode with nothing saved, a ``set`` operation 503s
    atomically (settings unchanged), and the legacy ``PUT /settings``
    endpoint still saves browser-only settings."""
    client = _app(storage)
    token = _token_of(_register(client))
    headers = _auth(token)

    # Seed settings through the legacy endpoint so "unchanged" is meaningful.
    seeded = client.put(
        "/settings",
        json={
            "theme": "dark",
            "text": {"provider": "openai", "model": "m", "baseUrl": ""},
            "image": {"provider": "off", "model": "", "baseUrl": ""},
        },
        headers=headers,
    )
    assert seeded.status_code == 200
    before = client.get("/settings", headers=headers).json()

    # Deployment key removed: browser-only mode for the rest of the test.
    monkeypatch.delenv("OPEN_TAVERN_CREDENTIALS_KEY", raising=False)

    status = client.get("/settings/credentials", headers=headers)
    assert status.status_code == 200
    assert status.json() == {
        "available": False,
        "text": {"saved": False},
        "image": {"saved": False},
    }

    resp = client.put(
        "/settings/credentials",
        json=_cred_body(text_action="set", text_key=FAKE_TEXT_KEY_2),
        headers=headers,
    )
    assert resp.status_code == 503
    assert resp.json()["detail"] == CREDENTIAL_UNAVAILABLE_DETAIL
    assert FAKE_TEXT_KEY_2 not in resp.text
    # Atomic: the rejected save changed neither settings nor credentials.
    assert client.get("/settings", headers=headers).json() == before
    assert client.get("/settings/credentials", headers=headers).json() == {
        "available": False,
        "text": {"saved": False},
        "image": {"saved": False},
    }

    # Legacy endpoint still saves in browser-only mode (no apiKey field).
    legacy = client.put(
        "/settings",
        json={
            "theme": "light",
            "text": {"provider": "openrouter", "model": "m2", "baseUrl": ""},
            "image": {"provider": "off", "model": "", "baseUrl": ""},
        },
        headers=headers,
    )
    assert legacy.status_code == 200
    after = client.get("/settings", headers=headers).json()
    assert after["theme"] == "light"
    assert after["text"]["provider"] == "openrouter"


def test_old_settings_endpoint_still_rejects_api_key_and_creates_nothing(storage, cred_env):
    client = _app(storage)
    token = _token_of(_register(client))
    headers = _auth(token)

    resp = client.put(
        "/settings",
        json={
            "theme": "dark",
            "text": {
                "provider": "openai",
                "model": "m",
                "baseUrl": "",
                "apiKey": FAKE_TEXT_KEY,
            },
            "image": {"provider": "off", "model": "", "baseUrl": ""},
        },
        headers=headers,
    )

    assert resp.status_code == 422
    assert FAKE_TEXT_KEY not in resp.text
    assert client.get("/settings/credentials", headers=headers).json() == {
        "available": True,
        "text": {"saved": False},
        "image": {"saved": False},
    }


def test_local_provider_set_requires_https_destination(storage, cred_env):
    client = _app(storage)
    token = _token_of(_register(client))
    headers = _auth(token)

    http = client.put(
        "/settings/credentials",
        json=_cred_body(
            text_provider="local",
            text_base="http://localhost:11434/v1",
            text_action="set",
            text_key=FAKE_TEXT_KEY,
        ),
        headers=headers,
    )
    assert http.status_code == 422

    https = client.put(
        "/settings/credentials",
        json=_cred_body(
            text_provider="local",
            text_base="https://llm.example.com/v1",
            text_action="set",
            text_key=FAKE_TEXT_KEY,
        ),
        headers=headers,
    )
    assert https.status_code == 200
    assert https.json()["credentials"]["text"]["saved"] is True


def test_credential_endpoint_rejects_credential_in_url(storage, cred_env):
    client = _app(storage)
    token = _token_of(_register(client))

    resp = client.put(
        "/settings/credentials",
        json=_cred_body(
            text_provider="local",
            text_base="http://user:pass@localhost:11434/v1",
        ),
        headers=_auth(token),
    )

    assert resp.status_code == 422


def test_credential_validation_errors_never_echo_keys(storage, cred_env):
    client = _app(storage)
    token = _token_of(_register(client))
    headers = _auth(token)

    # A secret smuggled into an extra field is rejected without echoing it.
    body = _cred_body()
    body["text"]["secret"] = FAKE_EXTRA_SECRET
    resp = client.put("/settings/credentials", json=body, headers=headers)
    assert resp.status_code == 422
    assert FAKE_EXTRA_SECRET not in resp.text

    # A non-set action carrying a key is rejected without echoing it.
    resp = client.put(
        "/settings/credentials",
        json=_cred_body(text_action="keep", text_key=FAKE_TEXT_KEY),
        headers=headers,
    )
    assert resp.status_code == 422
    assert FAKE_TEXT_KEY not in resp.text

    # set with a blank key is rejected with a generic message.
    resp = client.put(
        "/settings/credentials",
        json=_cred_body(text_action="set", text_key="   "),
        headers=headers,
    )
    assert resp.status_code == 422
    assert resp.json()["detail"] not in ("", None)

    # Extra fields inside the credential slot fail closed.
    body = _cred_body()
    body["credentials"]["text"]["extra"] = 1
    resp = client.put("/settings/credentials", json=body, headers=headers)
    assert resp.status_code == 422

    # Unknown actions fail closed.
    body = _cred_body(text_action="rotate")
    resp = client.put("/settings/credentials", json=body, headers=headers)
    assert resp.status_code == 422