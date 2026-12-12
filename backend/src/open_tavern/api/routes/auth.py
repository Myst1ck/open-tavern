"""Site-account endpoints: register/login/me/logout and synced settings.

Bearer-only authentication (no cookies, no query tokens). Tokens are opaque,
stored hashed at rest, expire after :data:`DEFAULT_TOKEN_TTL_SECONDS`, and are
revoked on logout. Settings are whitelisted: secret fields (API keys) and
credentials hidden inside URL fields are rejected, never synced.
"""

from __future__ import annotations

import re
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator

from open_tavern.api.guards import (
    credential_limiter,
    enforce_rate_limit,
    require_account,
)
from open_tavern.api.runtime import get_storage
from open_tavern.api.schemas import UserResponse
from open_tavern.storage import Storage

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


class TextSettingsBody(BaseModel):
    """Whitelisted text-provider preferences (no apiKey)."""

    model_config = ConfigDict(extra="forbid")

    provider: Literal["local", "openai", "openrouter"]
    model: str = Field(default="", max_length=200)
    baseUrl: str = Field(default="", max_length=2000)


class ImageSettingsBody(BaseModel):
    """Whitelisted image-provider preferences (no apiKey)."""

    model_config = ConfigDict(extra="forbid")

    provider: Literal["off", "local", "openai", "openrouter"]
    model: str = Field(default="", max_length=200)
    baseUrl: str = Field(default="", max_length=2000)


class SettingsRequest(BaseModel):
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
