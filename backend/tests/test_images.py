"""Image endpoint tests — mock httpx transport, no live API.

The module-level ``_HTTP_CLIENT`` in ``open_tavern.api.routes.images`` is
swapped for a MockTransport-backed client, so no network is touched.
"""
from __future__ import annotations

import base64
import json

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

import open_tavern.api.routes.images as images_module
from open_tavern.api.main import create_app
from open_tavern.api.runtime import get_storage
from open_tavern.storage.account_credentials import normalize_destination
from tests.conftest import OwnedStorage, authenticated_client

PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
JPEG_BYTES = b"\xff\xd8\xff\xe0" + b"\x00" * 64
WEBP_BYTES = b"RIFF" + b"\x00\x00\x00\x00" + b"WEBP" + b"\x00" * 64
SVG_BYTES = b"<svg xmlns='http://www.w3.org/2000/svg'></svg>"


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def _ok_handler(captured: dict):
    def handler(request):
        captured["url"] = str(request.url)
        captured["headers"] = dict(request.headers)
        captured["body"] = json.loads(request.content)
        return httpx.Response(200, json={"data": [{"b64_json": _b64(PNG_BYTES)}]})

    return handler


def _client(monkeypatch, handler):
    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(
        images_module,
        "_HTTP_CLIENT",
        httpx.Client(transport=transport, timeout=60.0, follow_redirects=False),
    )
    store = OwnedStorage(":memory:")
    store.init()
    app = create_app()
    app.dependency_overrides[get_storage] = lambda: store
    return authenticated_client(app, store)


def _post(client, headers=None, body=None):
    return client.post("/images/generate", json=body or {"prompt": "a tavern"}, headers=headers or {})


def test_openai_success_uses_explicit_creds_and_fixed_url(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-env-text")
    monkeypatch.setenv("OPENAI_MODEL", "env-text-model")
    monkeypatch.setenv("OPENAI_BASE_URL", "http://127.0.0.1:1234/v1")
    captured: dict = {}
    client = _client(monkeypatch, _ok_handler(captured))

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "gpt-image-1"})

    assert resp.status_code == 200
    assert resp.content == PNG_BYTES
    assert resp.headers["content-type"].startswith("image/png")
    assert resp.headers["cache-control"] == "no-store"
    assert captured["url"] == "https://api.openai.com/v1/images/generations"
    assert captured["headers"]["authorization"] == "Bearer sk-image"
    assert captured["body"] == {"model": "gpt-image-1", "prompt": "a tavern", "n": 1}


def test_openrouter_success_uses_fixed_url_and_explicit_model(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-env-text")
    captured: dict = {}
    client = _client(monkeypatch, _ok_handler(captured))

    resp = _post(client, headers={"X-Provider": "openrouter", "X-API-Key": "sk-or", "X-Model": "openai/gpt-image-1"})

    assert resp.status_code == 200
    assert captured["url"] == "https://openrouter.ai/api/v1/images"
    assert captured["headers"]["authorization"] == "Bearer sk-or"
    assert captured["body"]["model"] == "openai/gpt-image-1"
    assert captured["body"]["prompt"] == "a tavern"


def test_missing_provider_rejected_even_with_env_configured(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-env")
    monkeypatch.setenv("OPENAI_MODEL", "env-model")
    client = _client(monkeypatch, _ok_handler({}))

    resp = _post(client, headers={"X-API-Key": "sk-image", "X-Model": "m"})

    assert resp.status_code == 400
    assert "X-Provider" in resp.json()["detail"]


def test_unknown_provider_rejected(monkeypatch):
    client = _client(monkeypatch, _ok_handler({}))

    resp = _post(client, headers={"X-Provider": "legacy", "X-API-Key": "sk-image", "X-Model": "m"})

    assert resp.status_code == 400
    assert "legacy" in resp.json()["detail"]


def test_custom_base_url_rejected(monkeypatch):
    client = _client(monkeypatch, _ok_handler({}))

    resp = _post(client, headers={
        "X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "m",
        "X-Base-Url": "https://example.com/v1",
    })

    assert resp.status_code == 400
    assert "X-Base-Url" in resp.json()["detail"]


def test_missing_api_key_rejected(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-env")
    client = _client(monkeypatch, _ok_handler({}))

    resp = _post(client, headers={"X-Provider": "openai", "X-Model": "m"})

    assert resp.status_code == 503
    assert "sk-env" not in resp.json()["detail"]


def test_blank_api_key_rejected(monkeypatch):
    client = _client(monkeypatch, _ok_handler({}))

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "   ", "X-Model": "m"})

    assert resp.status_code == 503


def test_missing_model_rejected(monkeypatch):
    client = _client(monkeypatch, _ok_handler({}))

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image"})

    assert resp.status_code == 400
    assert "X-Model" in resp.json()["detail"]


def test_blank_model_rejected(monkeypatch):
    client = _client(monkeypatch, _ok_handler({}))

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "  "})

    assert resp.status_code == 400


def test_blank_prompt_rejected(monkeypatch):
    client = _client(monkeypatch, _ok_handler({}))

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "m"}, body={"prompt": "   "})

    assert resp.status_code == 422


def test_oversized_prompt_rejected(monkeypatch):
    client = _client(monkeypatch, _ok_handler({}))

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "m"}, body={"prompt": "x" * 2001})

    assert resp.status_code == 422


def test_prompt_is_trimmed_before_upstream(monkeypatch):
    captured: dict = {}
    client = _client(monkeypatch, _ok_handler(captured))

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "m"}, body={"prompt": "  a tavern  "})

    assert resp.status_code == 200
    assert captured["body"]["prompt"] == "a tavern"


def test_non_2xx_upstream_sanitized(monkeypatch):
    def handler(request):
        return httpx.Response(500, json={"error": "sk-image upstream boom with prompt a tavern"})

    client = _client(monkeypatch, handler)

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "m"})

    assert resp.status_code == 502
    detail = resp.json()["detail"]
    assert "sk-image" not in detail
    assert "a tavern" not in detail
    assert "upstream boom" not in detail


def test_malformed_upstream_json_sanitized(monkeypatch):
    client = _client(monkeypatch, lambda request: httpx.Response(200, content=b"not json"))

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "m"})

    assert resp.status_code == 502
    assert "sk-image" not in resp.json()["detail"]


def test_missing_b64_json_sanitized(monkeypatch):
    client = _client(monkeypatch, lambda request: httpx.Response(200, json={"data": [{}]}))

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "m"})

    assert resp.status_code == 502


def test_invalid_base64_sanitized(monkeypatch):
    client = _client(monkeypatch, lambda request: httpx.Response(200, json={"data": [{"b64_json": "!!!not-base64!!!"}]}))

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "m"})

    assert resp.status_code == 502


def test_oversized_image_rejected(monkeypatch):
    big = b"\x89PNG\r\n\x1a\n" + b"\x00" * (10 * 1024 * 1024)
    client = _client(monkeypatch, lambda request: httpx.Response(200, json={"data": [{"b64_json": _b64(big)}]}))

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "m"})

    assert resp.status_code == 502


def test_non_raster_image_rejected(monkeypatch):
    client = _client(monkeypatch, lambda request: httpx.Response(200, json={"data": [{"b64_json": _b64(SVG_BYTES)}]}))

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "m"})

    assert resp.status_code == 502


def test_jpeg_and_webp_accepted(monkeypatch):
    for payload, mime in ((JPEG_BYTES, "image/jpeg"), (WEBP_BYTES, "image/webp")):
        client = _client(monkeypatch, lambda request, p=payload: httpx.Response(200, json={"data": [{"b64_json": _b64(p)}]}))
        resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "m"})
        assert resp.status_code == 200
        assert resp.headers["content-type"].startswith(mime)


def test_redirect_not_followed(monkeypatch):
    client = _client(monkeypatch, lambda request: httpx.Response(302, headers={"Location": "https://evil.example/x"}))

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "m"})

    assert resp.status_code == 502


def test_rate_limit_enforced(monkeypatch):
    client = _client(monkeypatch, _ok_handler({}))
    headers = {"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "m"}

    for _ in range(10):
        assert _post(client, headers=headers).status_code == 200
    assert _post(client, headers=headers).status_code == 429


def test_non_ascii_base64_sanitized(monkeypatch):
    client = _client(monkeypatch, lambda request: httpx.Response(200, json={"data": [{"b64_json": "éé"}]}))

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "m"})

    assert resp.status_code == 502
    assert "éé" not in resp.json()["detail"]


def test_raw_byte_streaming_cap_sanitized(monkeypatch):
    monkeypatch.setattr(images_module, "MAX_RAW_BYTES", 100)
    big_body = json.dumps({"data": [{"b64_json": _b64(PNG_BYTES)}]}).encode()
    assert len(big_body) > 100

    def handler(request):
        return httpx.Response(200, content=big_body)

    client = _client(monkeypatch, handler)

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "m"})

    assert resp.status_code == 502


def test_transport_timeout_sanitized(monkeypatch):
    def handler(request):
        raise httpx.ConnectTimeout("timed out")

    client = _client(monkeypatch, handler)

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-image", "X-Model": "m"})

    assert resp.status_code == 502
    assert "timed out" not in resp.json()["detail"]


def test_local_provider_keyless_posts_to_base_url_with_b64_json_format(monkeypatch):
    captured: dict = {}
    client = _client(monkeypatch, _ok_handler(captured))

    resp = _post(client, headers={
        "X-Provider": "local",
        "X-Base-Url": "http://127.0.0.1:8000/v1/",
        "X-Model": "flux.1-schnell",
    })

    assert resp.status_code == 200
    assert resp.content == PNG_BYTES
    assert resp.headers["content-type"].startswith("image/png")
    assert resp.headers["cache-control"] == "no-store"
    assert captured["url"] == "http://127.0.0.1:8000/v1/images/generations"
    assert "authorization" not in captured["headers"]
    assert captured["body"] == {
        "model": "flux.1-schnell",
        "prompt": "a tavern",
        "n": 1,
        "response_format": "b64_json",
    }


def test_local_provider_with_optional_token_and_tailscale_hostname(monkeypatch):
    import socket

    import open_tavern.story.client as client_module

    monkeypatch.setattr(
        client_module.socket,
        "getaddrinfo",
        lambda host, port: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("100.116.86.112", 0))],
    )
    captured: dict = {}
    client = _client(monkeypatch, _ok_handler(captured))

    resp = _post(client, headers={
        "X-Provider": "local",
        "X-Base-Url": "http://huginn:8000/v1",
        "X-API-Key": "local-tok",
        "X-Model": "sdxl",
    })

    assert resp.status_code == 200
    assert captured["url"] == "http://huginn:8000/v1/images/generations"
    assert captured["headers"]["authorization"] == "Bearer local-tok"
    assert captured["body"]["response_format"] == "b64_json"


def test_local_provider_requires_base_url_and_model(monkeypatch):
    client = _client(monkeypatch, _ok_handler({}))

    resp = _post(client, headers={"X-Provider": "local", "X-Model": "m"})
    assert resp.status_code == 400

    resp = _post(client, headers={"X-Provider": "local", "X-Base-Url": "http://127.0.0.1:8000/v1"})
    assert resp.status_code == 400


def test_local_provider_rejects_public_metadata_and_query_urls(monkeypatch):
    client = _client(monkeypatch, _ok_handler({}))

    for bad in (
        "https://api.openai.com/v1",
        "http://169.254.169.254/v1",
        "http://localhost:8000/v1?x=1",
    ):
        resp = _post(client, headers={
            "X-Provider": "local",
            "X-Base-Url": bad,
            "X-Model": "m",
        })
        assert resp.status_code == 400


def test_local_provider_dns_rebinding_at_send_sanitized_502(monkeypatch):
    import open_tavern.api.routes.images as images_module

    real_validate = images_module.validate_local_base_url
    calls = {"n": 0}

    def flaky_validate(url):
        calls["n"] += 1
        if calls["n"] == 1:
            return real_validate(url)  # route check passes
        raise ValueError("base URL host 'huginn' is not allowed")

    monkeypatch.setattr(images_module, "validate_local_base_url", flaky_validate)

    captured: dict = {}
    client = _client(monkeypatch, _ok_handler(captured))

    resp = _post(client, headers={
        "X-Provider": "local",
        "X-Base-Url": "http://huginn:8000/v1",
        "X-Model": "sdxl",
    })

    assert resp.status_code == 502
    assert resp.json()["detail"] == "Image generation failed"
    assert "url" not in captured


def test_server_provider_rejected_400(monkeypatch):
    client = _client(monkeypatch, _ok_handler({}))

    resp = _post(client, headers={"X-Provider": "server", "X-API-Key": "sk", "X-Model": "m"})

    assert resp.status_code == 400


# --- Account-synced image API keys -------------------------------------------


@pytest.fixture
def cred_store(monkeypatch):
    """OwnedStorage with a deployment Fernet key so credentials can be seeded."""
    monkeypatch.setenv("OPEN_TAVERN_CREDENTIALS_KEY", Fernet.generate_key().decode())
    store = OwnedStorage(":memory:")
    store.init()
    return store


def _client_for_store(monkeypatch, handler, store):
    """Authenticated image client bound to a specific storage instance."""
    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(
        images_module,
        "_HTTP_CLIENT",
        httpx.Client(transport=transport, timeout=60.0, follow_redirects=False),
    )
    app = create_app()
    app.dependency_overrides[get_storage] = lambda: store
    return authenticated_client(app, store)


def _seed_image_key(store, provider, base_url, api_key):
    store.set_account_credential(
        store.test_owner_id,
        "image",
        provider,
        normalize_destination(provider, base_url),
        api_key,
    )


def test_signed_in_fresh_device_uses_synced_image_key(monkeypatch, cred_store):
    captured: dict = {}
    client = _client_for_store(monkeypatch, _ok_handler(captured), cred_store)
    _seed_image_key(cred_store, "openai", "", "sk-synced-image")

    resp = _post(client, headers={"X-Provider": "openai", "X-Model": "gpt-image-1"})

    assert resp.status_code == 200
    assert resp.content == PNG_BYTES
    assert captured["url"] == "https://api.openai.com/v1/images/generations"
    assert captured["headers"]["authorization"] == "Bearer sk-synced-image"


def test_synced_image_key_bound_to_other_provider_names_the_stored_provider(monkeypatch, cred_store):
    captured: dict = {}
    client = _client_for_store(monkeypatch, _ok_handler(captured), cred_store)
    _seed_image_key(cred_store, "openai", "", "sk-synced-image")

    resp = _post(client, headers={"X-Provider": "openrouter", "X-Model": "m"})

    assert resp.status_code == 503
    detail = resp.json()["detail"]
    assert "OpenAI" in detail
    assert "could not be used" not in detail
    assert "sk-synced-image" not in resp.text
    assert "openrouter.ai" not in resp.text
    assert captured == {}


def test_image_x_api_key_header_takes_precedence(monkeypatch, cred_store):
    captured: dict = {}
    client = _client_for_store(monkeypatch, _ok_handler(captured), cred_store)
    _seed_image_key(cred_store, "openai", "", "sk-synced-image")

    resp = _post(client, headers={"X-Provider": "openai", "X-API-Key": "sk-browser", "X-Model": "m"})

    assert resp.status_code == 200
    assert captured["headers"]["authorization"] == "Bearer sk-browser"


def test_image_local_http_destination_does_not_use_synced_key(monkeypatch, cred_store):
    captured: dict = {}
    client = _client_for_store(monkeypatch, _ok_handler(captured), cred_store)
    _seed_image_key(cred_store, "local", "http://127.0.0.1:8000/v1", "sk-synced-local")

    resp = _post(client, headers={
        "X-Provider": "local",
        "X-Base-Url": "http://127.0.0.1:8000/v1",
        "X-Model": "flux.1-schnell",
    })

    assert resp.status_code == 200
    assert captured["url"] == "http://127.0.0.1:8000/v1/images/generations"
    assert "authorization" not in captured["headers"]


def test_image_anonymous_request_still_rejected_by_guard(monkeypatch, cred_store):
    # No Authorization header: the router guard rejects before provider routing.
    transport = httpx.MockTransport(_ok_handler({}))
    monkeypatch.setattr(
        images_module,
        "_HTTP_CLIENT",
        httpx.Client(transport=transport, timeout=60.0, follow_redirects=False),
    )
    app = create_app()
    app.dependency_overrides[get_storage] = lambda: cred_store
    client = TestClient(app)

    resp = _post(client, headers={"X-Provider": "openai", "X-Model": "m"})

    assert resp.status_code == 401


def test_image_upstream_3xx_with_synced_key_not_followed(monkeypatch, cred_store):
    calls: list[str] = []

    def handler(request):
        calls.append(str(request.url))
        return httpx.Response(302, headers={"Location": "https://evil.example/steal"})

    client = _client_for_store(monkeypatch, handler, cred_store)
    _seed_image_key(cred_store, "openai", "", "sk-synced-image")

    resp = _post(client, headers={"X-Provider": "openai", "X-Model": "m"})

    assert resp.status_code == 502
    assert resp.json()["detail"] == "Image generation failed"
    assert "evil" not in resp.text
    assert calls == ["https://api.openai.com/v1/images/generations"]


def test_image_unavailable_credential_key_gives_generic_503(monkeypatch, cred_store):
    captured: dict = {}
    client = _client_for_store(monkeypatch, _ok_handler(captured), cred_store)
    _seed_image_key(cred_store, "openai", "", "sk-synced-image")
    monkeypatch.delenv("OPEN_TAVERN_CREDENTIALS_KEY")

    resp = _post(client, headers={"X-Provider": "openai", "X-Model": "m"})

    assert resp.status_code == 503
    assert "could not be used" in resp.json()["detail"]
    assert "sk-synced-image" not in resp.text
    assert "OPEN_TAVERN_CREDENTIALS_KEY" not in resp.text
    assert captured == {}


def test_image_rotated_deployment_key_gives_generic_503(monkeypatch, cred_store):
    captured: dict = {}
    client = _client_for_store(monkeypatch, _ok_handler(captured), cred_store)
    _seed_image_key(cred_store, "openai", "", "sk-synced-image")
    monkeypatch.setenv("OPEN_TAVERN_CREDENTIALS_KEY", Fernet.generate_key().decode())

    resp = _post(client, headers={"X-Provider": "openai", "X-Model": "m"})

    assert resp.status_code == 503
    assert "could not be used" in resp.json()["detail"]
    assert "sk-synced-image" not in resp.text
    assert captured == {}
