"""LLM client providers and the client-safe failure translation.

The providers are FastAPI dependencies: :func:`get_client` is a dependency-
override seam (returns ``None`` in production) and :func:`get_per_request_client`
resolves the per-request client from ``X-Provider`` / ``X-API-Key`` / ``X-Model``
/ ``X-Base-Url`` headers. There is no environment fallback on API routes: the
Settings menu is the only source of provider configuration.

When the request carries an ``Authorization`` header (signed-in account) and no
``X-API-Key``, :func:`resolve_synced_api_key` supplies the account's encrypted
synced key for the bound provider/destination; the browser-local header path is
unchanged and always takes precedence.
"""

from __future__ import annotations

import logging
from functools import lru_cache
from typing import Protocol
from urllib.parse import urlsplit

from fastapi import Depends, Header, HTTPException, Request

from open_tavern.api.runtime import get_storage
from open_tavern.storage import Storage
from open_tavern.story import OpenAIClient
from open_tavern.story.client import is_local_base_url, validate_local_base_url

logger = logging.getLogger(__name__)

#: Generic, client-safe 503 for unreadable/mismatched synced credentials. Never
#: names the deployment secret, the bound endpoint, or the stored key.
_SYNCED_KEY_UNAVAILABLE_DETAIL = (
    "Saved API key could not be used. Re-enter it in the Settings menu "
    "(⚙ Settings)."
)

#: Static, client-safe display names for the synced-key mismatch message. Only
#: known providers are mapped; anything else keeps the generic message.
_PROVIDER_DISPLAY: dict[str, str] = {
    "openai": "OpenAI",
    "openrouter": "OpenRouter",
    "local": "the saved local provider",
}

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


def resolve_synced_api_key(
    request: Request | None,
    storage: Storage,
    *,
    provider: str,
    base_url: str,
    slot: str,
) -> str | None:
    """Resolve the signed-in account's synced API key for this request.

    Returns ``None`` — browser-local behavior unchanged — when the request is
    not signed in (no ``Authorization`` header), when no storage is available
    (direct dependency calls), or when the normalized destination is not HTTPS:
    synced keys are HTTPS-only, so a plain-HTTP local endpoint stays keyless.

    Raises:
        HTTPException: 401 when the ``Authorization`` header is present but
            invalid (:func:`open_tavern.api.guards.require_account`); 503 with
            a client-safe detail when the stored credential cannot be
            decrypted or does not match its binding — a wrong-provider pick
            names the stored provider, everything else stays generic — never
            a fallback, and never the exception detail, which may name the
            deployment secret or endpoint.
    """
    if request is None or not isinstance(storage, Storage):
        return None
    if not request.headers.get("authorization", "").strip():
        return None

    from open_tavern.api.guards import require_account

    account = require_account(request, storage)

    from open_tavern.storage import account_credentials

    try:
        destination = account_credentials.normalize_destination(provider, base_url)
    except ValueError:
        # Request-side URLs are validated upstream; anything normalize
        # additionally rejects simply has no synced binding.
        return None
    if urlsplit(destination).scheme != "https":
        return None
    try:
        return storage.get_account_credential(account["id"], slot, provider, destination)
    except account_credentials.CredentialUnavailableError:
        logger.warning("Account credential sync unavailable (slot %s)", slot)
        raise HTTPException(status_code=503, detail=_SYNCED_KEY_UNAVAILABLE_DETAIL) from None
    except account_credentials.CredentialMismatchError:
        logger.warning(
            "Account credential binding mismatch (slot %s, provider %s)",
            slot,
            provider,
        )
        # Name the stored provider only when the stored row belongs to a
        # different provider than requested. Destination drift, tamper, and
        # undecryptable payloads keep the generic message. Static strings
        # only: never key material, destination URLs, or account ids.
        stored_provider = storage.account_credential_provider(account["id"], slot)
        if (
            stored_provider is not None
            and stored_provider != provider
            and stored_provider in _PROVIDER_DISPLAY
        ):
            display = _PROVIDER_DISPLAY[stored_provider]
            detail = (
                f"The saved API key is for {display}. Choose {display} in "
                "Settings or enter a key for this provider."
            )
        else:
            detail = _SYNCED_KEY_UNAVAILABLE_DETAIL
        raise HTTPException(status_code=503, detail=detail) from None


def get_per_request_client(
    request: Request = None,
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
    x_model: str | None = Header(default=None, alias="X-Model"),
    x_base_url: str | None = Header(default=None, alias="X-Base-Url"),
    x_provider: str | None = Header(default=None, alias="X-Provider"),
    env_client: ChatClient | None = Depends(get_client),
    storage: Storage = Depends(get_storage),
) -> ChatClient:
    """Resolve the LLM client from per-request headers.

    ``X-Provider`` is required on API routes (``local`` | ``openai`` |
    ``openrouter``); the ``OPENAI_*`` environment variables are never read.
    ``local`` requires ``X-Base-Url`` and ``X-Model`` and accepts an optional
    ``X-API-Key``; named providers require ``X-API-Key`` and reject
    ``X-Base-Url``. Without any ``X-*`` header the dependency-override fake
    (test seam) is returned unchanged; otherwise 503 with a Settings pointer.

    When ``X-API-Key`` is absent and the request is signed in (``Authorization``
    header), the account's synced key is resolved for the bound provider and
    destination (:func:`resolve_synced_api_key`). An ``X-API-Key`` header always
    takes precedence; synced resolution never runs for the empty-provider fake
    path.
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
        if not api_key:
            api_key = (
                resolve_synced_api_key(
                    request, storage, provider="local", base_url=base_url, slot="text"
                )
                or ""
            ).strip()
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
        base_url_fixed, default_model = NAMED_PROVIDERS[provider]
        if not api_key:
            api_key = (
                resolve_synced_api_key(
                    request, storage, provider=provider, base_url="", slot="text"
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
