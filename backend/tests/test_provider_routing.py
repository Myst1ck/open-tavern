"""Named X-Provider routing tests (local / openai / openrouter)."""

from __future__ import annotations

import json
import socket

import pytest
from cryptography.fernet import Fernet
from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient

import open_tavern.api.llm as llm_module
import open_tavern.story.client as client_module
from open_tavern.api.llm import get_client, get_per_request_client
from open_tavern.api.main import create_app
from open_tavern.api.runtime import get_storage
from open_tavern.character.models import AbilityScores, CharacterSheet
from open_tavern.storage.account_credentials import normalize_destination
from open_tavern.story import OpenAIClient
from tests.conftest import OwnedStorage


def test_openai_provider_binds_fixed_origin_and_default_model(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-env")
    monkeypatch.setenv("OPENAI_MODEL", "env-model")

    client = get_per_request_client(
        x_provider="openai", x_api_key="sk-test", x_model=None, x_base_url=None
    )

    assert isinstance(client, OpenAIClient)
    assert client.base_url == "https://api.openai.com/v1"
    assert client.api_key == "sk-test"
    assert client.model == "gpt-4o-mini"


def test_openai_provider_honors_explicit_model(monkeypatch):
    monkeypatch.setenv("OPENAI_MODEL", "env-model")

    client = get_per_request_client(
        x_provider="openai", x_api_key="sk-test", x_model="gpt-4o", x_base_url=None
    )

    assert client.model == "gpt-4o"
    assert client.base_url == "https://api.openai.com/v1"


def test_openrouter_provider_binds_fixed_origin_and_default_model(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-env")
    monkeypatch.setenv("OPENAI_MODEL", "env-model")

    client = get_per_request_client(
        x_provider="openrouter", x_api_key="sk-or", x_model=None, x_base_url=None
    )

    assert isinstance(client, OpenAIClient)
    assert client.base_url == "https://openrouter.ai/api/v1"
    assert client.api_key == "sk-or"
    assert client.model == "openai/gpt-4o-mini"


def test_openrouter_provider_honors_explicit_model():
    client = get_per_request_client(
        x_provider="openrouter", x_api_key="sk-or", x_model="anthropic/claude-3.5-sonnet", x_base_url=None
    )

    assert client.model == "anthropic/claude-3.5-sonnet"
    assert client.base_url == "https://openrouter.ai/api/v1"


def test_named_provider_does_not_use_env_key_or_model(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-env")
    monkeypatch.setenv("OPENAI_MODEL", "env-model")
    monkeypatch.setenv("OPENAI_BASE_URL", "https://env-host.example/v1")

    client = get_per_request_client(
        x_provider="openai", x_api_key="sk-explicit", x_model=None, x_base_url=None
    )

    assert client.api_key == "sk-explicit"
    assert client.model == "gpt-4o-mini"
    assert client.base_url == "https://api.openai.com/v1"


def test_named_provider_missing_key_raises_503(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-env")

    with pytest.raises(HTTPException) as excinfo:
        get_per_request_client(
            x_provider="openai", x_api_key=None, x_model=None, x_base_url=None
        )

    assert excinfo.value.status_code == 503


def test_named_provider_missing_key_empty_string_raises_503():
    with pytest.raises(HTTPException) as excinfo:
        get_per_request_client(
            x_provider="openrouter", x_api_key="", x_model=None, x_base_url=None
        )

    assert excinfo.value.status_code == 503


def test_named_provider_with_base_url_rejected_400():
    with pytest.raises(HTTPException) as excinfo:
        get_per_request_client(
            x_provider="openai", x_api_key="sk-test", x_model=None,
            x_base_url="https://example.com/v1",
        )

    assert excinfo.value.status_code == 400


def test_unknown_provider_rejected_400():
    with pytest.raises(HTTPException) as excinfo:
        get_per_request_client(
            x_provider="bogus", x_api_key="sk-test", x_model=None, x_base_url=None
        )

    assert excinfo.value.status_code == 400


def test_server_provider_rejected_400():
    with pytest.raises(HTTPException) as excinfo:
        get_per_request_client(
            x_provider="server", x_api_key="sk-test", x_model="m", x_base_url=None
        )

    assert excinfo.value.status_code == 400


def test_legacy_provider_rejected_400():
    with pytest.raises(HTTPException) as excinfo:
        get_per_request_client(
            x_provider="legacy", x_api_key="sk-test", x_model="llama3", x_base_url=None
        )

    assert excinfo.value.status_code == 400


def test_local_provider_keyless_loopback_and_tailscale_host(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-env-must-not-leak")
    monkeypatch.setenv("OPENAI_MODEL", "env-model")
    monkeypatch.setenv("OPENAI_BASE_URL", "https://env-host.example/v1")
    monkeypatch.setattr(
        client_module.socket,
        "getaddrinfo",
        lambda host, port: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("100.116.86.112", 0))],
    )

    client = get_per_request_client(
        x_provider="local",
        x_api_key=None,
        x_model="qwen2.5:14b",
        x_base_url="http://huginn:8000/v1",
    )

    assert isinstance(client, OpenAIClient)
    assert client.api_key == ""
    assert client.base_url == "http://huginn:8000/v1"
    assert client.model == "qwen2.5:14b"
    assert client.local_only is True


def test_local_provider_honors_optional_api_key(monkeypatch):
    client = get_per_request_client(
        x_provider="local",
        x_api_key="local-token",
        x_model="llama3.2",
        x_base_url="http://127.0.0.1:11434/v1",
    )

    assert client.api_key == "local-token"
    assert client.base_url == "http://127.0.0.1:11434/v1"
    assert client.model == "llama3.2"


def test_local_provider_requires_base_url_400(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-env")
    with pytest.raises(HTTPException) as excinfo:
        get_per_request_client(
            x_provider="local", x_api_key=None, x_model="llama3.2", x_base_url=None
        )

    assert excinfo.value.status_code == 400


def test_local_provider_requires_model_400():
    with pytest.raises(HTTPException) as excinfo:
        get_per_request_client(
            x_provider="local",
            x_api_key=None,
            x_model=None,
            x_base_url="http://127.0.0.1:11434/v1",
        )

    assert excinfo.value.status_code == 400


def test_local_provider_rejects_public_and_metadata_urls_400():
    for bad in ("https://api.openai.com/v1", "http://169.254.169.254/v1"):
        with pytest.raises(HTTPException) as excinfo:
            get_per_request_client(
                x_provider="local",
                x_api_key=None,
                x_model="m",
                x_base_url=bad,
            )
        assert excinfo.value.status_code == 400


def test_missing_provider_raises_503_even_when_openai_env_vars_set(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-secret")
    monkeypatch.setenv("OPENAI_BASE_URL", "https://api.openai.com/v1")
    monkeypatch.setenv("OPENAI_MODEL", "gpt-4o")

    with pytest.raises(HTTPException) as excinfo:
        get_per_request_client(x_api_key=None, x_model=None, x_base_url=None, env_client=None)

    assert excinfo.value.status_code == 503
    assert "Settings" in excinfo.value.detail


def test_missing_provider_with_headers_raises_400(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-secret")

    with pytest.raises(HTTPException) as excinfo:
        get_per_request_client(x_api_key="sk-test", x_model="m", x_base_url=None)

    assert excinfo.value.status_code == 400


def test_dependency_override_fake_client_still_works_when_headers_absent():
    sentinel = OpenAIClient(api_key="sk-env", model="env-model")

    client = get_per_request_client(
        x_api_key=None, x_model=None, x_base_url=None, env_client=sentinel
    )

    assert client is sentinel


def test_cors_preflight_allows_x_provider():
    app = create_app()
    client = TestClient(app)

    resp = client.options(
        "/api/turn/action",
        headers={
            "Origin": "http://localhost:5173",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "X-Provider",
        },
    )

    assert resp.status_code == 200
    allow = resp.headers.get("access-control-allow-headers", "")
    assert "X-Provider" in allow


def test_local_base_url_does_not_inherit_env_key(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-env")

    client = get_per_request_client(
        x_provider="local",
        x_api_key="",
        x_model="llama3.2",
        x_base_url="http://localhost:11434/v1",
    )

    assert isinstance(client, OpenAIClient)
    assert client.api_key == ""
    assert client.base_url == "http://localhost:11434/v1"


def test_whitespace_values_stripped_before_pairing(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-env")

    client = get_per_request_client(
        x_provider="local",
        x_api_key="  sk-test  ",
        x_model="  llama3  ",
        x_base_url="  http://localhost:11434/v1  ",
    )

    assert client.api_key == "sk-test"
    assert client.model == "llama3"
    assert client.base_url == "http://localhost:11434/v1"


def test_text_provider_seam_through_http(monkeypatch):
    from fastapi import Depends, FastAPI
    from fastapi.testclient import TestClient

    from open_tavern.api.llm import get_per_request_client as seam_dep

    app = FastAPI()

    @app.get("/seam")
    def seam(client=Depends(seam_dep)):
        return {"api_key": client.api_key, "base_url": client.base_url}

    store = OwnedStorage(":memory:")
    store.init()
    app.dependency_overrides[get_storage] = lambda: store

    monkeypatch.setenv("OPENAI_API_KEY", "sk-env")
    client = TestClient(app)

    resp = client.get(
        "/seam",
        headers={
            "X-Provider": "local",
            "X-Base-Url": "http://localhost:11434/v1",
            "X-Model": "llama3.2",
        },
    )

    assert resp.status_code == 200
    assert resp.json()["api_key"] == ""
    assert resp.json()["base_url"] == "http://localhost:11434/v1"


# --- Account-synced API keys: fresh-device routing --------------------------


def _synced_store(monkeypatch):
    """Storage with a deployment Fernet key so credentials can be seeded."""
    monkeypatch.setenv("OPEN_TAVERN_CREDENTIALS_KEY", Fernet.generate_key().decode())
    store = OwnedStorage(":memory:")
    store.init()
    return store


def _seed_credential(store, slot, provider, base_url, api_key, owner_id=None):
    """Seed a synced credential bound to an account's slot/provider."""
    store.set_account_credential(
        owner_id or store.test_owner_id,
        slot,
        provider,
        normalize_destination(provider, base_url),
        api_key,
    )


def _seam_app(store):
    """Minimal app exposing the text provider dependency seam."""
    app = FastAPI()

    @app.get("/seam")
    def seam(client=Depends(get_per_request_client)):
        return {
            "api_key": client.api_key,
            "base_url": client.base_url,
            "model": client.model,
        }

    app.dependency_overrides[get_storage] = lambda: store
    return TestClient(app)


def _auth_headers(store):
    return {"Authorization": f"Bearer {store.test_token}"}


def test_signed_in_fresh_device_uses_synced_text_key(monkeypatch):
    store = _synced_store(monkeypatch)
    _seed_credential(store, "text", "openai", "", "sk-synced-text")
    client = _seam_app(store)

    resp = client.get("/seam", headers={**_auth_headers(store), "X-Provider": "openai"})

    assert resp.status_code == 200
    assert resp.json() == {
        "api_key": "sk-synced-text",
        "base_url": "https://api.openai.com/v1",
        "model": "gpt-4o-mini",
    }


def test_synced_key_bound_to_other_provider_names_the_stored_provider(monkeypatch):
    store = _synced_store(monkeypatch)
    _seed_credential(store, "text", "openai", "", "sk-synced-text")
    client = _seam_app(store)

    resp = client.get("/seam", headers={**_auth_headers(store), "X-Provider": "openrouter"})

    assert resp.status_code == 503
    detail = resp.json()["detail"]
    assert "OpenAI" in detail
    assert "could not be used" not in detail
    assert "sk-synced-text" not in resp.text
    assert "openrouter.ai" not in resp.text


def test_signed_in_without_stored_row_keeps_no_key_configured_503(monkeypatch):
    store = _synced_store(monkeypatch)
    client = _seam_app(store)

    resp = client.get("/seam", headers={**_auth_headers(store), "X-Provider": "openai"})

    assert resp.status_code == 503
    assert "No API key configured" in resp.json()["detail"]
    assert "could not be used" not in resp.text


def test_invalid_authorization_header_still_401(monkeypatch):
    store = _synced_store(monkeypatch)
    _seed_credential(store, "text", "openai", "", "sk-synced-text")
    client = _seam_app(store)

    resp = client.get(
        "/seam",
        headers={"Authorization": "Bearer bogus-token", "X-Provider": "openai"},
    )

    assert resp.status_code == 401


def test_x_api_key_header_takes_precedence_over_synced_key(monkeypatch):
    store = _synced_store(monkeypatch)
    _seed_credential(store, "text", "openai", "", "sk-synced-text")
    client = _seam_app(store)

    resp = client.get(
        "/seam",
        headers={
            **_auth_headers(store),
            "X-Provider": "openai",
            "X-API-Key": "sk-browser",
        },
    )

    assert resp.status_code == 200
    assert resp.json()["api_key"] == "sk-browser"


def test_anonymous_without_key_keeps_existing_503(monkeypatch):
    store = _synced_store(monkeypatch)
    _seed_credential(store, "text", "openai", "", "sk-synced-text")
    client = _seam_app(store)

    resp = client.get("/seam", headers={"X-Provider": "openai"})

    assert resp.status_code == 503
    assert "sk-synced-text" not in resp.text


def test_synced_resolution_never_overrides_env_client_fake(monkeypatch):
    store = _synced_store(monkeypatch)
    _seed_credential(store, "text", "openai", "", "sk-synced-text")
    sentinel = OpenAIClient(api_key="sk-env", model="env-model")

    app = FastAPI()

    @app.get("/seam")
    def seam(client=Depends(get_per_request_client)):
        return {"api_key": client.api_key}

    app.dependency_overrides[get_storage] = lambda: store
    app.dependency_overrides[get_client] = lambda: sentinel
    client = TestClient(app)

    # Signed in, but no provider headers: the dependency-override fake wins.
    resp = client.get("/seam", headers=_auth_headers(store))

    assert resp.status_code == 200
    assert resp.json()["api_key"] == "sk-env"


def test_local_http_destination_does_not_use_synced_key(monkeypatch):
    store = _synced_store(monkeypatch)
    _seed_credential(store, "text", "local", "http://127.0.0.1:11434/v1", "sk-synced-local")
    client = _seam_app(store)

    resp = client.get(
        "/seam",
        headers={
            **_auth_headers(store),
            "X-Provider": "local",
            "X-Base-Url": "http://127.0.0.1:11434/v1",
            "X-Model": "llama3.2",
        },
    )

    assert resp.status_code == 200
    assert resp.json()["api_key"] == ""


def test_local_keyless_when_no_synced_row(monkeypatch):
    store = _synced_store(monkeypatch)
    client = _seam_app(store)

    resp = client.get(
        "/seam",
        headers={
            **_auth_headers(store),
            "X-Provider": "local",
            "X-Base-Url": "http://127.0.0.1:11434/v1",
            "X-Model": "llama3.2",
        },
    )

    assert resp.status_code == 200
    assert resp.json()["api_key"] == ""


def test_local_synced_key_bound_to_other_base_url_gives_503(monkeypatch):
    store = _synced_store(monkeypatch)
    _seed_credential(store, "text", "local", "https://127.0.0.1:9443/v1", "sk-synced-local")
    client = _seam_app(store)

    resp = client.get(
        "/seam",
        headers={
            **_auth_headers(store),
            "X-Provider": "local",
            "X-Base-Url": "https://127.0.0.1:8443/v1",
            "X-Model": "llama3.2",
        },
    )

    assert resp.status_code == 503
    detail = resp.json()["detail"]
    # Same provider, different destination: generic message (no URLs leaked).
    assert "could not be used" in detail
    assert "sk-synced-local" not in resp.text
    assert "9443" not in resp.text
    assert "8443" not in resp.text


def test_unavailable_credential_key_gives_generic_503(monkeypatch):
    store = _synced_store(monkeypatch)
    _seed_credential(store, "text", "openai", "", "sk-synced-text")
    client = _seam_app(store)
    # Deployment encryption key removed: sync is unavailable, never plaintext.
    monkeypatch.delenv("OPEN_TAVERN_CREDENTIALS_KEY")

    resp = client.get("/seam", headers={**_auth_headers(store), "X-Provider": "openai"})

    assert resp.status_code == 503
    assert "could not be used" in resp.json()["detail"]
    assert "sk-synced-text" not in resp.text
    assert "OPEN_TAVERN_CREDENTIALS_KEY" not in resp.text
    assert "Settings" in resp.json()["detail"]


def test_rotated_deployment_key_gives_generic_503(monkeypatch):
    store = _synced_store(monkeypatch)
    _seed_credential(store, "text", "openai", "", "sk-synced-text")
    client = _seam_app(store)
    # Key rotation makes the stored ciphertext undecryptable (tamper equivalent).
    monkeypatch.setenv("OPEN_TAVERN_CREDENTIALS_KEY", Fernet.generate_key().decode())

    resp = client.get("/seam", headers={**_auth_headers(store), "X-Provider": "openai"})

    assert resp.status_code == 503
    assert "could not be used" in resp.json()["detail"]
    assert "sk-synced-text" not in resp.text


# --- Full turn through the real actions route -------------------------------


def _parse_sse(body: str) -> list[tuple[str, dict]]:
    """Split a materialized SSE body into ``(event, data)`` frames."""
    frames: list[tuple[str, dict]] = []
    event: str | None = None
    for line in body.splitlines():
        if line.startswith("event:"):
            event = line[len("event:") :].strip()
        elif line.startswith("data:"):
            frames.append((event, json.loads(line[len("data:") :].strip())))
            event = None
    return frames


def _seed_character(store, session_id, name="Thorn"):
    """Persist a character sheet directly so the turn needs no LLM setup."""
    store.save_character(
        session_id,
        CharacterSheet(
            race="elf",
            character_class="rogue",
            level=1,
            abilities=AbilityScores(8, 17, 12, 14, 13, 10),
            skills={"Stealth": True},
            hp=10,
            max_hp=10,
            proficiency_bonus=2,
            name=name,
        ),
    )


def _recording_client_class(created: list):
    """Fake ``OpenAIClient`` that records construction credentials.

    Stands in for ``open_tavern.api.llm.OpenAIClient`` so the real turn route
    can be driven without network: every construction is appended to
    ``created``, and ``chat`` returns one canned narration.
    """

    class _RecordingOpenAIClient:
        def __init__(self, api_key, base_url, model, local_only=False):
            self.api_key = api_key
            self.base_url = base_url
            self.model = model
            self.local_only = local_only
            created.append(self)

        def chat(self, messages, temperature=0.7, json_mode=False):
            return "You strike true."

    return _RecordingOpenAIClient


def test_full_turn_route_uses_synced_text_key_end_to_end(monkeypatch):
    store = _synced_store(monkeypatch)
    _seed_credential(store, "text", "openai", "", "sk-synced-text")
    session_id = store.create_session("gothic")
    _seed_character(store, session_id)

    created: list = []
    monkeypatch.setattr(llm_module, "OpenAIClient", _recording_client_class(created))
    app = create_app()
    app.dependency_overrides[get_storage] = lambda: store
    client = TestClient(app)

    resp = client.post(
        f"/sessions/{session_id}/actions",
        json={"action": "attack the goblin"},
        headers={
            "Authorization": f"Bearer {store.test_token}",
            "X-Provider": "openai",
            "X-Model": "gpt-4o",
        },
    )

    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("text/event-stream")
    frames = _parse_sse(resp.text)
    # Canned narration carries no CHECK tag: no ``roll`` frame, one terminal
    # ``message`` frame.
    assert [name for name, _ in frames] == ["message"]
    event, data = frames[0]
    assert event == "message"
    assert data["narration"] == "You strike true."
    assert data["rolls"] == []
    assert data["state"]["character"]["name"] == "Thorn"

    # The client the route actually used carries the synced key on the fixed
    # OpenAI origin with the requested model — and no X-API-Key was sent.
    assert len(created) == 1
    assert created[0].api_key == "sk-synced-text"
    assert created[0].base_url == "https://api.openai.com/v1"
    assert created[0].model == "gpt-4o"

    messages = store.load_messages(session_id)
    assert {"role": "user", "content": "attack the goblin"} in messages
    assert {
        "role": "assistant",
        "content": "You strike true.",
        "rolls": [],
    } in messages


def test_second_account_does_not_get_first_account_synced_key(monkeypatch):
    store = _synced_store(monkeypatch)
    _seed_credential(store, "text", "openai", "", "sk-synced-first")

    second = store.create_account("second-owner", "test-password")
    second_token = store.create_account_token(second["id"], 3600)
    _seed_credential(
        store, "text", "openai", "", "sk-synced-second", owner_id=second["id"]
    )
    session_id = store.create_session("gothic", owner_id=second["id"])
    _seed_character(store, session_id)

    created: list = []
    monkeypatch.setattr(llm_module, "OpenAIClient", _recording_client_class(created))
    app = create_app()
    app.dependency_overrides[get_storage] = lambda: store
    client = TestClient(app)

    resp = client.post(
        f"/sessions/{session_id}/actions",
        json={"action": "attack the goblin"},
        headers={
            "Authorization": f"Bearer {second_token}",
            "X-Provider": "openai",
        },
    )

    assert resp.status_code == 200
    # Each account resolves its own synced key: the first account's key never
    # reaches the second account's turn.
    assert len(created) == 1
    assert created[0].api_key == "sk-synced-second"
    assert created[0].api_key != "sk-synced-first"


# --- Account-synced API keys: real generation route (end-to-end seam) -------
#
# Seam used: the real ``POST /sessions/{id}/character/class`` route, which
# depends on ``get_per_request_client``. The dependency runs for real (auth +
# synced-key resolution); only the constructed ``OpenAIClient`` is swapped for
# a capturing fake, so the resolved api_key is observed without network.


def test_class_preview_route_completes_with_synced_key(monkeypatch):
    store = _synced_store(monkeypatch)
    _seed_credential(store, "text", "openai", "", "sk-synced-text")
    session_id = store.create_session("test-world")

    seen: list[dict] = []

    class _CapturingClient:
        def __init__(self, api_key, base_url, model, local_only=False):
            self.api_key = api_key
            self.base_url = base_url
            self.model = model
            seen.append({"api_key": api_key, "base_url": base_url, "model": model})

        def chat(self, messages, temperature=0.7, json_mode=False):
            assert json_mode is True
            return '{"name": "Bard", "description": "A poet.", "hit_die": 8}'

    monkeypatch.setattr(llm_module, "OpenAIClient", _CapturingClient)

    app = create_app()
    app.dependency_overrides[get_storage] = lambda: store
    client = TestClient(app)

    resp = client.post(
        f"/sessions/{session_id}/character/class",
        headers={
            **_auth_headers(store),
            "X-Provider": "openai",
            "X-Model": "gpt-4o",
        },
        json={"class_concept": "battle bard"},
    )

    assert resp.status_code == 200
    assert resp.json()["class_definition"]["name"] == "Bard"
    # The route's client received exactly the synced key, no X-API-Key header.
    assert seen == [
        {
            "api_key": "sk-synced-text",
            "base_url": "https://api.openai.com/v1",
            "model": "gpt-4o",
        }
    ]
    assert "sk-synced-text" not in resp.text


def test_class_preview_route_anonymous_never_reaches_synced_key(monkeypatch):
    """Anonymous callers are gated at 401 by ``protect_request`` before the
    provider dependency runs, so the synced-key path is unreachable at the
    route. The dependency-level anonymous 503 (no key leak) is covered by
    ``test_anonymous_without_key_keeps_existing_503``."""
    store = _synced_store(monkeypatch)
    _seed_credential(store, "text", "openai", "", "sk-synced-text")
    session_id = store.create_session("test-world")

    app = create_app()
    app.dependency_overrides[get_storage] = lambda: store
    client = TestClient(app)

    resp = client.post(
        f"/sessions/{session_id}/character/class",
        headers={"X-Provider": "openai"},
        json={"class_concept": "battle bard"},
    )

    assert resp.status_code == 401
    assert "sk-synced-text" not in resp.text
