"""Image endpoint tests — mock httpx transport, no live API.

The module-level ``_HTTP_CLIENT`` in ``open_tavern.api.routes.images`` is
swapped for a MockTransport-backed client, so no network is touched.
"""
from __future__ import annotations

import base64
import json

import httpx
from fastapi.testclient import TestClient

import open_tavern.api.routes.images as images_module
from open_tavern.api.main import create_app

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
    return TestClient(create_app())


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
