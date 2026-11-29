"""LLM client providers and the client-safe failure translation.

The providers are FastAPI dependencies: :func:`get_client` is a dependency-
override seam (returns ``None`` in production) and :func:`get_per_request_client`
resolves the per-request client from ``X-Provider`` / ``X-API-Key`` / ``X-Model``
/ ``X-Base-Url`` headers. There is no environment fallback on API routes: the
Settings menu is the only source of provider configuration.
"""

from __future__ import annotations

import logging
from functools import lru_cache
from typing import Protocol

from fastapi import Depends, Header, HTTPException

from open_tavern.story import OpenAIClient
from open_tavern.story.client import is_local_base_url, validate_local_base_url

logger = logging.getLogger(__name__)

# Named text providers: fixed HTTPS origin + default model. A named provider
# never falls back to the server's env key/model/base URL.
NAMED_PROVIDERS: dict[str, tuple[str, str]] = {
    "openai": ("https://api.openai.com/v1", "gpt-4o-mini"),
    "openrouter": ("https://openrouter.ai/api/v1", "openai/gpt-4o-mini"),
}


class ChatClient(Protocol):
    """Structural interface for the LLM chat client used by the story engine."""

    def chat(
        self,
        messages: list[dict[str, str]],
        temperature: float = 0.7,
        json_mode: bool = False,
    ) -> str: ...


@lru_cache
def get_client() -> ChatClient | None:
    """Dependency-override seam for route tests.

    Returns ``None`` in production: API routes never fall back to environment
    variables. Tests override this dependency with a fake client.
    """
    return None


def get_per_request_client(
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
    x_model: str | None = Header(default=None, alias="X-Model"),
    x_base_url: str | None = Header(default=None, alias="X-Base-Url"),
    x_provider: str | None = Header(default=None, alias="X-Provider"),
    env_client: ChatClient | None = Depends(get_client),
) -> ChatClient:
    """Resolve the LLM client from per-request headers.

    ``X-Provider`` is required on API routes (``local`` | ``openai`` |
    ``openrouter``); the ``OPENAI_*`` environment variables are never read.
    ``local`` requires ``X-Base-Url`` and ``X-Model`` and accepts an optional
    ``X-API-Key``; named providers require ``X-API-Key`` and reject
    ``X-Base-Url``. Without any ``X-*`` header the dependency-override fake
    (test seam) is returned unchanged; otherwise 503 with a Settings pointer.
    """
    if not isinstance(x_provider, str):
        # Direct callers may omit the optional Header default.
        x_provider = None
    provider = (x_provider or "").strip().lower()
    api_key = (x_api_key or "").strip()
    model = (x_model or "").strip()
    base_url = (x_base_url or "").strip()

    if not provider:
        if api_key or model or base_url:
            raise HTTPException(
                status_code=400,
                detail="X-Provider is required when X-API-Key, X-Model or X-Base-Url is supplied",
            )
        if env_client is not None:
            client = env_client
        else:
            raise HTTPException(
                status_code=503,
                detail=(
                    "No LLM provider configured. Choose Local, OpenAI, or OpenRouter "
                    "in the Settings menu (⚙ Settings)."
                ),
            )
    elif provider == "local":
        if not base_url:
            raise HTTPException(
                status_code=400,
                detail="X-Provider: local requires X-Base-Url",
            )
        if not model:
            raise HTTPException(
                status_code=400,
                detail="X-Provider: local requires X-Model",
            )
        try:
            validate_local_base_url(base_url)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        client = OpenAIClient(
            api_key=api_key,
            base_url=base_url,
            model=model,
            local_only=True,
        )
    elif provider in NAMED_PROVIDERS:
        if base_url:
            raise HTTPException(
                status_code=400,
                detail="X-Provider cannot be combined with X-Base-Url",
            )
        if not api_key:
            raise HTTPException(
                status_code=503,
                detail=(
                    f"No API key configured for X-Provider: {provider}. "
                    "Add one in the Settings menu (⚙ Settings)."
                ),
            )
        base_url_fixed, default_model = NAMED_PROVIDERS[provider]
        client = OpenAIClient(
            api_key=api_key,
            base_url=base_url_fixed,
            model=model or default_model,
        )
    else:
        raise HTTPException(
            status_code=400,
            detail=f"Unknown X-Provider: {provider}",
        )

    if (
        isinstance(client, OpenAIClient)
        and not client.api_key.strip()
        and not is_local_base_url(client.base_url)
    ):
        raise HTTPException(
            status_code=503,
            detail=(
                "No API key configured. Add one in the Settings menu "
                "(⚙ Settings), or set a local Base URL for a keyless model."
            ),
        )
    return client


def llm_failure(exc: Exception) -> HTTPException:
    """Build the client-safe 502 returned when the upstream LLM call fails.

    The exception text is logged instead of echoed: httpx errors embed the
    request URL and the upstream response body, which would disclose the
    configured endpoint and provider details to any API caller.
    """
    logger.warning("LLM request failed: %s", exc)
    return HTTPException(status_code=502, detail="LLM request failed")
