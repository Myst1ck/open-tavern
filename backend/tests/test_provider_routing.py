"""Named X-Provider routing tests (local / openai / openrouter)."""

from __future__ import annotations

import socket

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import open_tavern.story.client as client_module
from open_tavern.api.llm import get_per_request_client
from open_tavern.api.main import create_app
from open_tavern.story import OpenAIClient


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
