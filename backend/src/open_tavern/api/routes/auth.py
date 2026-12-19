"""Site-account endpoints: register/login/me/logout and synced settings.

Bearer-only authentication (no cookies, no query tokens). Tokens are opaque,
stored hashed at rest, expire after :data:`DEFAULT_TOKEN_TTL_SECONDS`, and are
revoked on logout. Settings are whitelisted: secret fields (API keys) and
credentials hidden inside URL fields are rejected, never synced.

API keys sync through a separate credential-aware resource
(``/settings/credentials``): the browser sends explicit ``keep``/``set``/
``remove`` operations per slot, the server stores ciphertext only (scoped by
account, provider and normalized destination), and no response ever carries a
key value. Unconfigured deployments (no ``OPEN_TAVERN_CREDENTIALS_KEY``) stay
browser-only: status reads report ``available: false`` and ``set`` fails with
503 without touching settings or credentials.
"""

from __future__ import annotations

import asyncio
import re
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    field_validator,
    model_validator,
)

from open_tavern.api.guards import (
    credential_limiter,
    enforce_rate_limit,
    require_account,
)
from open_tavern.api.runtime import get_storage
from open_tavern.api.schemas import UserResponse
from open_tavern.storage import Storage
from open_tavern.storage.account_credentials import (
    CredentialMismatchError,
    CredentialOp,
    CredentialUnavailableError,
    credentials_available,
    normalize_destination,
)

#: Bearer tokens live for 30 days unless revoked by logout.
DEFAULT_TOKEN_TTL_SECONDS: int = 60 * 60 * 24 * 30

#: Usernames: ASCII letters, digits, underscore, hyphen; 3-32 characters.
_USERNAME_RE = re.compile(r"^[A-Za-z0-9_-]{3,32}$")

#: Settings whitelist — mirrors the frontend ``TavernSettings`` shape minus
#: every credential field (``apiKey`` is browser-only and never synced).
#: Allowed values are enforced by the ``Literal`` types on the request bodies.
DEFAULT_SETTINGS: dict = {
    "theme": "dark",
    "text": {"provider": "local", "model": "", "baseUrl": ""},
    "image": {"provider": "off", "model": "", "baseUrl": ""},
}


class RegisterRequest(BaseModel):
    """Register request: username + password."""

    username: str = Field(min_length=3, max_length=32)
    password: str = Field(min_length=8, max_length=1024)

    @field_validator("username")
    @classmethod
    def _clean_username(cls, value: str) -> str:
        if not _USERNAME_RE.match(value):
            raise ValueError(
                "username must be 3-32 characters of letters, digits, _ or -"
            )
        return value


class LoginRequest(BaseModel):
    """Login request: username + password."""

    username: str = Field(min_length=1, max_length=32)
    password: str = Field(min_length=1, max_length=1024)


class AuthResponse(BaseModel):
    """Login/register response: the bearer token plus the account summary."""

    token: str
    user: UserResponse


class _StrictBody(BaseModel):
    """Request body base that rejects unknown fields without echoing them.

    Pydantic's default ``extra="forbid"`` error carries the offending input
    value, which would leak a smuggled secret (e.g. an ``apiKey`` field) into
    the 422 response. Reject unknown fields first with a value-free detail;
    the status code and whitelist behaviour stay exactly as ``extra="forbid"``
    promises.
    """

    @model_validator(mode="before")
    @classmethod
    def _reject_unknown_fields(cls, value: object) -> object:
        if isinstance(value, dict) and set(value) - set(cls.model_fields):
            raise HTTPException(
                status_code=422, detail="unexpected fields are not permitted"
            )
        return value


class TextSettingsBody(_StrictBody):
    """Whitelisted text-provider preferences (no apiKey)."""

    model_config = ConfigDict(extra="forbid")

    provider: Literal["local", "openai", "openrouter"]
    model: str = Field(default="", max_length=200)
    baseUrl: str = Field(default="", max_length=2000)


class ImageSettingsBody(_StrictBody):
    """Whitelisted image-provider preferences (no apiKey)."""

    model_config = ConfigDict(extra="forbid")

    provider: Literal["off", "local", "openai", "openrouter"]
    model: str = Field(default="", max_length=200)
    baseUrl: str = Field(default="", max_length=2000)


class SettingsRequest(_StrictBody):
    """Whitelisted synced settings; secret fields fail validation (422)."""

    model_config = ConfigDict(extra="forbid")

    theme: Literal["dark", "light", "system", "tavern", "arcane"]
    text: TextSettingsBody
    image: ImageSettingsBody

    @field_validator("text", "image")
    @classmethod
    def _check_urls(cls, value):
        for field in ("baseUrl",):
            url = getattr(value, field)
            if url and not _is_public_http_url(url):
                raise ValueError(
                    "baseUrl must be an http(s) URL without credentials, query or fragment"
                )
        return value


class SettingsResponse(BaseModel):
    """Synced settings payload (defaults when never saved)."""

    theme: str
    text: dict
    image: dict


#: Generic, secret-free error details for the credential resource.
_CREDENTIAL_UNAVAILABLE_DETAIL = "Credential sync is unavailable on this server."
_CREDENTIAL_MISMATCH_DETAIL = (
    "Saved API key does not match the provider destination; enter a new key."
)
_CREDENTIAL_OP_DETAIL = (
    "Credential request is invalid; check the provider, destination and key fields."
)


class CredentialSlotRequest(_StrictBody):
    """Explicit per-slot credential operation (write-only, never a read)."""

    model_config = ConfigDict(extra="forbid")

    action: Literal["keep", "set", "remove"]
    apiKey: str = Field(default="", max_length=4096)


class CredentialSlotsRequest(_StrictBody):
    """Credential operations for both slots."""

    model_config = ConfigDict(extra="forbid")

    text: CredentialSlotRequest
    image: CredentialSlotRequest


class CredentialSettingsRequest(SettingsRequest):
    """Settings plus explicit keep/set/remove credential operations."""

    credentials: CredentialSlotsRequest


class CredentialSlotStatus(BaseModel):
    """Per-slot saved flag; the key value itself is never returned."""

    saved: bool


class CredentialStatusResponse(BaseModel):
    """Credential-sync capability and per-slot status (never secrets)."""

    available: bool
    text: CredentialSlotStatus
    image: CredentialSlotStatus


class CredentialSettingsResponse(BaseModel):
    """Saved settings plus the post-write credential status."""

    theme: str
    text: dict
    image: dict
    credentials: CredentialStatusResponse


def _is_public_http_url(value: str) -> bool:
    """True for http(s) URLs with a hostname and no userinfo/query/fragment.

    Rejects credentials smuggled into a synced URL field (``http://user:pass@``)
    as well as non-HTTP schemes.
    """
    try:
        parts = urlsplit(value)
    except ValueError:
        return False
    if parts.scheme not in ("http", "https"):
        return False
    if not parts.hostname:
        return False
    return not (parts.username or parts.password or parts.query or parts.fragment)


router = APIRouter()


def _account_from_request(request: Request, storage: Storage) -> dict:
    """Resolve the bearer token of ``request``; 401 when missing/invalid."""
    return require_account(request, storage)


@router.post("/auth/register", response_model=AuthResponse, status_code=201)
def register(body: RegisterRequest, request: Request, storage: Storage = Depends(get_storage)):
    enforce_rate_limit(request, credential_limiter, "auth-register")
    try:
        account = storage.create_account(body.username, body.password)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail="username already exists") from exc
    token = storage.create_account_token(account["id"], DEFAULT_TOKEN_TTL_SECONDS)
    return AuthResponse(
        token=token, user=UserResponse(id=account["id"], username=account["username"])
    )


@router.post("/auth/login", response_model=AuthResponse)
def login(body: LoginRequest, request: Request, storage: Storage = Depends(get_storage)):
    enforce_rate_limit(request, credential_limiter, "auth-login")
    account = storage.authenticate_account(body.username, body.password)
    if account is None:
        raise HTTPException(status_code=401, detail="invalid username or password")
    token = storage.create_account_token(account["id"], DEFAULT_TOKEN_TTL_SECONDS)
    return AuthResponse(
        token=token, user=UserResponse(id=account["id"], username=account["username"])
    )


@router.get("/auth/me", response_model=UserResponse)
def me(request: Request, storage: Storage = Depends(get_storage)):
    return UserResponse(**_account_from_request(request, storage))


@router.post("/auth/logout")
def logout(request: Request, storage: Storage = Depends(get_storage)):
    header = request.headers.get("authorization", "")
    _, _, token = header.partition(" ")
    storage.revoke_account_token(token.strip())
    return {"ok": True}


@router.get("/settings", response_model=SettingsResponse)
def get_settings(request: Request, storage: Storage = Depends(get_storage)):
    account = _account_from_request(request, storage)
    stored = storage.get_account_settings(account["id"])
    return SettingsResponse(**(stored or DEFAULT_SETTINGS))


@router.put("/settings", response_model=SettingsResponse)
def put_settings(
    body: SettingsRequest, request: Request, storage: Storage = Depends(get_storage)
):
    account = _account_from_request(request, storage)
    payload = body.model_dump()
    storage.save_account_settings(account["id"], payload)
    return SettingsResponse(**payload)


def _credential_status(account_id: str, storage: Storage) -> CredentialStatusResponse:
    """Read per-slot saved flags; never expose key material."""
    status = storage.account_credential_status(account_id)
    return CredentialStatusResponse(
        available=credentials_available(),
        text=CredentialSlotStatus(saved=bool(status.get("text"))),
        image=CredentialSlotStatus(saved=bool(status.get("image"))),
    )


def _credential_ops(
    body: CredentialSettingsRequest,
) -> tuple[dict, dict[str, CredentialOp]]:
    """Validate the request and build one :class:`CredentialOp` per slot.

    Raises :class:`HTTPException` (422/503) before any write when the request
    is invalid or credential sync is unavailable, so a rejected save changes
    nothing.
    """
    settings = {
        "theme": body.theme,
        "text": body.text.model_dump(),
        "image": body.image.model_dump(),
    }
    ops: dict[str, CredentialOp] = {}
    for slot in ("text", "image"):
        provider = settings[slot]["provider"]
        credential = getattr(body.credentials, slot)
        action, api_key = credential.action, credential.apiKey
        if action == "set":
            if provider == "off":
                raise HTTPException(status_code=422, detail=_CREDENTIAL_OP_DETAIL)
            if not api_key.strip():
                raise HTTPException(status_code=422, detail=_CREDENTIAL_OP_DETAIL)
            if not credentials_available():
                raise HTTPException(
                    status_code=503, detail=_CREDENTIAL_UNAVAILABLE_DETAIL
                )
        else:
            if api_key.strip():
                raise HTTPException(status_code=422, detail=_CREDENTIAL_OP_DETAIL)
        if provider == "off":
            destination = ""
        else:
            try:
                destination = normalize_destination(provider, settings[slot]["baseUrl"])
            except ValueError as exc:
                raise HTTPException(
                    status_code=422, detail=_CREDENTIAL_OP_DETAIL
                ) from exc
        if action == "set" and provider == "local" and urlsplit(destination).scheme != "https":
            raise HTTPException(status_code=422, detail=_CREDENTIAL_OP_DETAIL)
        ops[slot] = CredentialOp(
            action=action, provider=provider, destination=destination, api_key=api_key
        )
    return settings, ops


@router.get("/settings/credentials", response_model=CredentialStatusResponse)
def get_settings_credentials(
    request: Request, storage: Storage = Depends(get_storage)
):
    account = _account_from_request(request, storage)
    return _credential_status(account["id"], storage)


@router.put(
    "/settings/credentials",
    response_model=CredentialSettingsResponse,
)
async def put_settings_credentials(
    request: Request, storage: Storage = Depends(get_storage)
):
    # Authenticate before parsing the body: FastAPI decodes/validates typed
    # body params before the handler (and its dependencies) run, so an
    # unauthenticated request with an invalid body would answer 422 instead
    # of 401. Reading the raw body here keeps auth strictly first.
    account = _account_from_request(request, storage)
    try:
        payload = await request.json()
    except ValueError:
        payload = None
    if not isinstance(payload, dict):
        raise HTTPException(status_code=422, detail=_CREDENTIAL_OP_DETAIL)
    try:
        body = CredentialSettingsRequest.model_validate(payload)
    except HTTPException:
        raise  # Value-free rejection (e.g. "unexpected fields are not permitted").
    except ValidationError as exc:
        raise HTTPException(
            status_code=422, detail=_CREDENTIAL_OP_DETAIL
        ) from exc
    settings, ops = _credential_ops(body)
    try:
        status = await asyncio.to_thread(
            storage.apply_account_settings, account["id"], settings, ops
        )
    except CredentialUnavailableError as exc:
        raise HTTPException(
            status_code=503, detail=_CREDENTIAL_UNAVAILABLE_DETAIL
        ) from exc
    except CredentialMismatchError as exc:
        raise HTTPException(
            status_code=422, detail=_CREDENTIAL_MISMATCH_DETAIL
        ) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=_CREDENTIAL_OP_DETAIL) from exc
    return CredentialSettingsResponse(
        **settings,
        credentials=CredentialStatusResponse(
            available=credentials_available(),
            text=CredentialSlotStatus(saved=bool(status.get("text"))),
            image=CredentialSlotStatus(saved=bool(status.get("image"))),
        ),
    )
