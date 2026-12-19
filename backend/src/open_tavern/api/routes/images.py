"""Image generation endpoint.

Opt-in image capability: ``POST /images/generate`` with a JSON ``{prompt}``
and explicit image-scoped headers — ``X-Provider`` (``local``|``openai``|
``openrouter``), ``X-API-Key`` and ``X-Model``. Named providers bind to fixed
HTTPS endpoints; ``local`` requires ``X-Base-Url`` (loopback, LAN, or
Tailscale host) and accepts an optional ``X-API-Key``. There is no text/env
fallback. The upstream response is buffered, validated as a bounded raster
image, and returned as binary bytes with the actual content type.

When ``X-API-Key`` is absent and the request is signed in (``Authorization``
header), the account's encrypted synced key is resolved for the bound
provider/destination (:func:`open_tavern.api.llm.resolve_synced_api_key`);
``X-API-Key`` always takes precedence.
"""
from __future__ import annotations

import base64
import binascii
import json
import logging

import httpx
from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field, field_validator

from open_tavern.api.llm import resolve_synced_api_key
from open_tavern.api.runtime import get_storage, run_llm_task
from open_tavern.storage import Storage
from open_tavern.story.client import validate_local_base_url

logger = logging.getLogger(__name__)

router = APIRouter()

#: Fixed upstream endpoints for the named image providers.
IMAGE_PROVIDERS: dict[str, str] = {
    "openai": "https://api.openai.com/v1/images/generations",
    "openrouter": "https://openrouter.ai/api/v1/images",
}

MAX_PROMPT_CHARS = 2000
#: Decoded image cap (bytes).
MAX_IMAGE_BYTES = 10 * 1024 * 1024
#: Raw response cap (bytes) — base64 inflates ~4/3, so this is ~13 MB of image.
MAX_RAW_BYTES = 20 * 1024 * 1024
UPSTREAM_TIMEOUT = 60.0

_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
_JPEG_SIGNATURE = b"\xff\xd8\xff"

#: Shared HTTP client reused across image calls so keep-alive connections are
#: pooled. ``httpx.Client`` is thread-safe and hosts are pooled independently.
_HTTP_CLIENT: httpx.Client = httpx.Client(
    timeout=UPSTREAM_TIMEOUT, follow_redirects=False
)


def _detect_raster(data: bytes) -> str | None:
    """Return the content type for a raster signature, else ``None``.

    SVG and other non-raster payloads are rejected by the signature check.
    """
    if data.startswith(_PNG_SIGNATURE):
        return "image/png"
    if data.startswith(_JPEG_SIGNATURE):
        return "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


class ImageGenerateRequest(BaseModel):
    """Request body for image generation."""

    prompt: str = Field(max_length=MAX_PROMPT_CHARS)

    @field_validator("prompt")
    @classmethod
    def _prompt_nonblank(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("prompt is required")
        return value


def _fetch_image(
    url: str,
    api_key: str,
    model: str,
    prompt: str,
    *,
    local_base_url: str | None = None,
) -> bytes:
    """Call the upstream image endpoint and return the decoded raster bytes.

    Bounded time and response bytes; no redirects are followed; the returned
    body is never fetched. Raises :class:`HTTPException` (502) on any failure.
    For ``local`` providers, ``local_base_url`` is re-validated immediately
    before the send to catch DNS rebinding between the route check and the
    upstream call.
    """
    payload = {"model": model, "prompt": prompt, "n": 1}
    if local_base_url is not None:
        payload["response_format"] = "b64_json"
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    try:
        if local_base_url is not None:
            try:
                validate_local_base_url(local_base_url)
            except ValueError as exc:
                logger.warning("Local image base URL rejected at send time: %s", exc)
                raise HTTPException(status_code=502, detail="Image generation failed") from exc
        with _HTTP_CLIENT.stream("POST", url, json=payload, headers=headers) as resp:
            if resp.status_code < 200 or resp.status_code >= 300:
                logger.warning("Image upstream returned status %s", resp.status_code)
                raise HTTPException(status_code=502, detail="Image generation failed")
            raw = b""
            for chunk in resp.iter_bytes(64 * 1024):
                raw += chunk
                if len(raw) > MAX_RAW_BYTES:
                    logger.warning("Image upstream response exceeded size cap")
                    raise HTTPException(status_code=502, detail="Image generation failed")
    except HTTPException:
        raise
    except (httpx.HTTPError, ValueError) as exc:
        logger.warning("Image request failed: %s", exc)
        raise HTTPException(status_code=502, detail="Image generation failed") from exc

    try:
        data = json.loads(raw)
    except ValueError:
        logger.warning("Image upstream returned non-JSON body")
        raise HTTPException(status_code=502, detail="Image generation failed") from None

    try:
        b64 = data["data"][0]["b64_json"]
    except (KeyError, IndexError, TypeError):
        logger.warning("Image upstream response missing data[0].b64_json")
        raise HTTPException(status_code=502, detail="Image generation failed") from None
    if not isinstance(b64, str) or not b64.strip():
        logger.warning("Image upstream response missing data[0].b64_json")
        raise HTTPException(status_code=502, detail="Image generation failed")

    try:
        image = base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError):
        logger.warning("Image upstream returned invalid base64")
        raise HTTPException(status_code=502, detail="Image generation failed") from None

    if not image or len(image) > MAX_IMAGE_BYTES:
        logger.warning("Image upstream image exceeded size cap")
        raise HTTPException(status_code=502, detail="Image generation failed")
    return image


@router.post("/images/generate", response_class=Response)
async def generate_image(
    body: ImageGenerateRequest,
    request: Request,
    x_provider: str | None = Header(default=None, alias="X-Provider"),
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
    x_model: str | None = Header(default=None, alias="X-Model"),
    x_base_url: str | None = Header(default=None, alias="X-Base-Url"),
    storage: Storage = Depends(get_storage),
) -> Response:
    """Generate an image from a prompt.

    Explicit only: ``X-Provider`` must be ``openai`` or ``openrouter``, and the
    key/model must be supplied per request — no text/env fallback. ``X-Base-Url``
    is rejected (named providers bind to fixed origins). Any failure surfaces as
    a sanitized 502/503/400/422. When ``X-API-Key`` is absent and the request is
    signed in, the account's synced image key is resolved for the bound
    provider/destination.
    """
    provider = (x_provider or "").strip().lower()
    if not provider:
        raise HTTPException(
            status_code=400,
            detail="X-Provider is required (local|openai|openrouter)",
        )
    if provider == "local":
        raw_base = (x_base_url or "").strip().rstrip("/")
        if not raw_base:
            raise HTTPException(
                status_code=400,
                detail="X-Provider: local requires X-Base-Url",
            )
        try:
            validate_local_base_url(raw_base)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        api_key = (x_api_key or "").strip()
        if not api_key:
            api_key = (
                resolve_synced_api_key(
                    request, storage, provider="local", base_url=raw_base, slot="image"
                )
                or ""
            ).strip()
        model = (x_model or "").strip()
        if not model:
            raise HTTPException(status_code=400, detail="X-Model is required")
        target_url = f"{raw_base}/images/generations"
        local_base_url: str | None = raw_base
    elif provider in IMAGE_PROVIDERS:
        if x_base_url and x_base_url.strip():
            raise HTTPException(
                status_code=400,
                detail="X-Provider cannot be combined with X-Base-Url",
            )
        api_key = (x_api_key or "").strip()
        if not api_key:
            api_key = (
                resolve_synced_api_key(
                    request, storage, provider=provider, base_url="", slot="image"
                )
                or ""
            ).strip()
        if not api_key:
            raise HTTPException(
                status_code=503,
                detail=(
                    f"No API key configured for X-Provider: {provider}. "
                    "Add one in the Settings menu (⚙ Settings)."
                ),
            )
        model = (x_model or "").strip()
        if not model:
            raise HTTPException(status_code=400, detail="X-Model is required")
        target_url = IMAGE_PROVIDERS[provider]
        local_base_url = None
    else:
        raise HTTPException(status_code=400, detail=f"Unknown X-Provider: {provider}")

    image = await run_llm_task(
        lambda: _fetch_image(target_url, api_key, model, body.prompt, local_base_url=local_base_url)
    )
    media_type = _detect_raster(image)
    if media_type is None:
        raise HTTPException(status_code=502, detail="Image generation failed")
    return Response(
        content=image,
        media_type=media_type,
        headers={"Cache-Control": "no-store"},
    )
