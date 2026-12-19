"""Encrypted per-account API credential helpers.

Credentials are stored as ciphertext only: a JSON payload binding the key to
its account, slot, provider and normalized destination is encrypted with a
Fernet key from the ``OPEN_TAVERN_CREDENTIALS_KEY`` environment variable.
The deployment secret is kept separate from the database and its backups.

Failure rules (never fall back to plaintext):

* missing or invalid deployment key -> :class:`CredentialUnavailableError`
* undecryptable token, bad payload, or any binding-field mismatch ->
  :class:`CredentialMismatchError`
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from typing import Literal
from urllib.parse import urlsplit

from cryptography.fernet import Fernet, InvalidToken

#: Credential slots an account may store a key for.
SLOTS: tuple[str, ...] = ("text", "image")

#: Environment variable holding the deployment Fernet key.
CREDENTIALS_KEY_ENV: str = "OPEN_TAVERN_CREDENTIALS_KEY"

_OPENAI_DESTINATION: str = "https://api.openai.com/v1"
_OPENROUTER_DESTINATION: str = "https://openrouter.ai/api/v1"

#: Payload format version stamped into every encrypted credential.
_PAYLOAD_VERSION: int = 1


class CredentialUnavailableError(RuntimeError):
    """Raised when the deployment encryption key is missing or invalid.

    Callers must treat this as "sync unavailable" (browser-only mode): never
    fall back to plaintext and never overwrite a stored credential.
    """


class CredentialMismatchError(RuntimeError):
    """Raised when a stored credential does not match its expected binding."""


@dataclass(frozen=True)
class CredentialBinding:
    """The scope a stored API key is bound to."""

    account_id: str
    slot: str
    provider: str
    destination: str


@dataclass(frozen=True)
class CredentialOp:
    """One slot operation inside an :meth:`Storage.apply_account_settings` call.

    ``keep`` reuses the stored key and requires ``provider``/``destination``
    to match the stored binding; ``set`` replaces the key with ``api_key``;
    ``remove`` deletes the stored row.
    """

    action: Literal["keep", "set", "remove"]
    provider: str = ""
    destination: str = ""
    api_key: str = ""


def _fernet() -> Fernet:
    """Return a :class:`Fernet` from the environment key.

    Raises:
        CredentialUnavailableError: If the key is unset, blank, or not a valid
            Fernet key. Never returns a plaintext fallback.
    """
    raw = os.environ.get(CREDENTIALS_KEY_ENV, "").strip()
    if not raw:
        raise CredentialUnavailableError(
            f"{CREDENTIALS_KEY_ENV} is not configured; account credential "
            f"sync is unavailable."
        )
    try:
        return Fernet(raw.encode())
    except Exception as exc:  # noqa: BLE001 - any bad-key shape must map here
        raise CredentialUnavailableError(
            f"{CREDENTIALS_KEY_ENV} is not a valid Fernet key."
        ) from exc


def credentials_available() -> bool:
    """Return ``True`` if credential sync is usable on this deployment."""
    try:
        _fernet()
    except CredentialUnavailableError:
        return False
    return True


def normalize_destination(provider: str, base_url: str = "") -> str:
    """Return the canonical destination for ``provider``.

    Named providers map to fixed endpoints and ignore ``base_url``:
    ``openai`` -> ``https://api.openai.com/v1``, ``openrouter`` ->
    ``https://openrouter.ai/api/v1``. ``local`` normalizes ``base_url``:
    http/https scheme and host required, no userinfo/query/fragment, scheme
    and host lowercased, default ports (80/443) dropped, trailing ``/``
    stripped.

    Raises:
        ValueError: For ``off``, unknown, or empty providers, or a ``local``
            ``base_url`` that fails normalization.
    """
    name = provider.strip().lower()
    if name == "openai":
        return _OPENAI_DESTINATION
    if name == "openrouter":
        return _OPENROUTER_DESTINATION
    if name != "local":
        raise ValueError(f"unsupported credential provider: {provider!r}")

    url = base_url.strip()
    if not url:
        raise ValueError("local credentials require a base_url")
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https"):
        raise ValueError("local base_url must use an http(s) scheme")
    if not parts.hostname:
        raise ValueError("local base_url must include a host")
    if parts.username is not None or parts.password is not None:
        raise ValueError("local base_url must not include userinfo")
    if parts.query or parts.fragment:
        raise ValueError("local base_url must not include a query or fragment")

    host = parts.hostname.lower()
    # ``parts.port`` raises ValueError on a malformed port, which is the
    # documented failure mode for bad input.
    port = parts.port
    if (parts.scheme, port) not in (("http", 80), ("https", 443)):
        host += f":{port}" if port is not None else ""
    return f"{parts.scheme}://{host}{parts.path.rstrip('/')}"


def encrypt_credential(binding: CredentialBinding, plaintext: str) -> str:
    """Encrypt ``plaintext`` bound to ``binding``; return the ciphertext string.

    Raises:
        CredentialUnavailableError: If the deployment key is missing/invalid.
            Never writes or returns plaintext in that case.
    """
    fernet = _fernet()
    payload = {
        "v": _PAYLOAD_VERSION,
        "account_id": binding.account_id,
        "slot": binding.slot,
        "provider": binding.provider,
        "destination": binding.destination,
        "key": plaintext,
    }
    return fernet.encrypt(json.dumps(payload).encode("utf-8")).decode("ascii")


def decrypt_credential(binding: CredentialBinding, token: str) -> str:
    """Decrypt ``token`` and verify every binding field matches ``binding``.

    Raises:
        CredentialUnavailableError: If the deployment key is missing/invalid.
        CredentialMismatchError: On an invalid token, a bad JSON payload, a
            wrong payload version, or any mismatch in ``account_id``, ``slot``,
            ``provider`` or ``destination``.
    """
    fernet = _fernet()
    try:
        payload = json.loads(fernet.decrypt(token.encode("utf-8")))
    except InvalidToken as exc:
        raise CredentialMismatchError(
            "stored credential could not be decrypted"
        ) from exc
    except (TypeError, ValueError) as exc:
        raise CredentialMismatchError(
            "stored credential payload is not valid JSON"
        ) from exc
    if not isinstance(payload, dict) or payload.get("v") != _PAYLOAD_VERSION:
        raise CredentialMismatchError("stored credential payload format is unsupported")
    for field in ("account_id", "slot", "provider", "destination"):
        if payload.get(field) != getattr(binding, field):
            raise CredentialMismatchError(
                f"stored credential binding mismatch on {field}"
            )
    api_key = payload.get("key")
    if not isinstance(api_key, str) or not api_key:
        raise CredentialMismatchError("stored credential payload has no key")
    return api_key
