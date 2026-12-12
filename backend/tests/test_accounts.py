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