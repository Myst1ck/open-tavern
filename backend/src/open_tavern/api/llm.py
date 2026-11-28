"""LLM client providers and the client-safe failure translation.

The providers are FastAPI dependencies: :func:`get_client` supplies the
environment-configured client and :func:`get_per_request_client` lets callers
override it per request through ``X-API-Key`` / ``X-Model`` / ``X-Base-Url``.
"""

from __future__ import annotations

import logging
from functools import lru_cache
from typing import Protocol

from fastapi import Depends, Header, HTTPException

from open_tavern.story import OpenAIClient
from open_tavern.story.client import is_local_base_url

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
def get_client() -> OpenAIClient:
    """Provide the LLM client, configured from environment variables."""
    return OpenAIClient()


def build_client_from_headers(
    api_key: str | None,
    model: str | None,
    base_url: str | None = None,
) -> OpenAIClient:
    """Build an LLM client from non-empty header values.

    Each non-empty value overrides the corresponding environment fallback inside
    :class:`OpenAIClient`; empty/absent values are dropped so the constructor's
    env-based defaults apply. A base URL CAN come from headers (``X-Base-Url``),
    but only together with a matching ``X-API-Key``: pairing a caller-chosen host
    with the environment's key would send this server's key to that host. The one
    exception is a loopback/private base URL, where a keyless client is the
    intended local-model setup (Ollama, LM Studio, llama.cpp). When the base URL
    is absent/empty it falls back to ``OPENAI_BASE_URL`` (or the constructor
    default). Always returns a fresh, network-free client.
    """
    api_key = (api_key or "").strip()
    model = (model or "").strip()
    base_url = (base_url or "").strip()
    if base_url and not api_key and not is_local_base_url(base_url):
        raise HTTPException(
            status_code=400,
            detail="X-Base-Url requires X-API-Key",
        )
    kwargs: dict[str, str] = {}
    if api_key:
        kwargs["api_key"] = api_key
    elif base_url:
        # Caller-supplied base URL with no key: preserve the explicit empty
        # key (keyless local model) instead of inheriting the env key.
        kwargs["api_key"] = ""
    if model:
        kwargs["model"] = model
    if base_url:
        kwargs["base_url"] = base_url
    try:
        return OpenAIClient(**kwargs)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


def get_per_request_client(
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
    x_model: str | None = Header(default=None, alias="X-Model"),
    x_base_url: str | None = Header(default=None, alias="X-Base-Url"),
    x_provider: str | None = Header(default=None, alias="X-Provider"),
    env_client: ChatClient = Depends(get_client),
) -> ChatClient:
    """Resolve the LLM client from per-request headers, else the env client.

    Non-empty ``X-API-Key``/``X-Model``/``X-Base-Url`` headers override the
    environment-configured :class:`OpenAIClient`; an absent/empty base URL falls
    back to ``OPENAI_BASE_URL``. Without any recognized header the shared
    environment client (or its dependency-override test fake) is used unchanged.

    The API key is optional: the Settings menu is the intended source, and the
    ``OPENAI_API_KEY`` env var is only a fallback. A real :class:`OpenAIClient`
    with no key is allowed through when its base URL is loopback/private (a
    keyless local model such as Ollama); otherwise the request fails 503 with a
    message pointing at the Settings menu rather than the env var.
    """
    if not isinstance(x_provider, str):
        # Direct callers may omit the optional Header default.
        x_provider = None
    provider = (x_provider or "").strip().lower()
    if provider == "server":
        client: ChatClient = env_client
    elif provider in NAMED_PROVIDERS:
        if x_base_url and x_base_url.strip():
            raise HTTPException(
                status_code=400,
                detail="X-Provider cannot be combined with X-Base-Url",
            )
        if not (x_api_key or "").strip():
            raise HTTPException(
                status_code=503,
                detail=(
                    f"No API key configured for X-Provider: {provider}. "
                    "Add one in the Settings menu (⚙ Settings)."
                ),
            )
        base_url, default_model = NAMED_PROVIDERS[provider]
        client = build_client_from_headers(
            x_api_key, (x_model or "").strip() or default_model, base_url
        )
    elif provider in ("", "legacy"):
        if not (
            (x_api_key or "").strip()
            or (x_model or "").strip()
            or (x_base_url or "").strip()
        ):
            client = env_client
        else:
            client = build_client_from_headers(x_api_key, x_model, x_base_url)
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
