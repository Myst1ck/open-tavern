"""OpenAI-compatible chat completions client.

A thin ``httpx`` wrapper over ``POST {base_url}/chat/completions``. Every
dependency (API key, base URL, model) is injectable via the constructor and
falls back to environment variables, so tests can substitute a fake client and
never touch the network.
"""

from __future__ import annotations

import ipaddress
import os
import socket
from urllib.parse import urlsplit

import httpx

DEFAULT_BASE_URL: str = "https://api.openai.com/v1"
DEFAULT_MODEL: str = "gpt-4o-mini"
DEFAULT_TEMPERATURE: float = 0.7
DEFAULT_TIMEOUT: float = 60.0

#: Shared HTTP client reused across LLM calls so keep-alive connections are
#: pooled instead of a fresh connection per request. ``httpx.Client`` is
#: thread-safe and hosts are pooled independently, so one instance serves any
#: base URL. See https://www.python-httpx.org/advanced/clients/
_HTTP_CLIENT: httpx.Client = httpx.Client(timeout=DEFAULT_TIMEOUT)

#: Networks never reachable by a legitimate LLM endpoint. Blocking these closes
#: the highest-value SSRF targets (cloud metadata, link-local, unspecified,
#: multicast) while leaving private/loopback hosts allowed for local models such
#: as Ollama.
_BLOCKED_NETWORKS: tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...] = (
    ipaddress.ip_network("169.254.0.0/16"),  # link-local incl. 169.254.169.254
    ipaddress.ip_network("0.0.0.0/8"),
    ipaddress.ip_network("::/128"),  # unspecified
    ipaddress.ip_network("fe80::/10"),  # link-local
    ipaddress.ip_network("ff00::/8"),  # multicast
)


def _check_ip(addr: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """Return ``True`` if ``addr`` (or its IPv4-mapped form) is blocked.

    Handles IPv4-mapped IPv6 literals (e.g. ``::ffff:169.254.169.254``) by
    falling back to the embedded IPv4 address before matching.
    """
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    for network in _BLOCKED_NETWORKS:
        if addr.version == network.version and addr in network:
            return True
    return False


#: Tailscale CGNAT range (100.64.0.0/10) — private-ish space used by Tailscale
#: for mesh networking, so it is allowed for local model servers.
_CGNAT_NETWORK = ipaddress.ip_network("100.64.0.0/10")


def _is_local_ip(addr: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """Return ``True`` when ``addr`` is a loopback, private, or Tailscale CGNAT address.

    Blocked ranges (cloud metadata, link-local, unspecified, multicast) are
    rejected first even though some are technically "private" per
    ``ipaddress.is_private``.
    """
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    if _check_ip(addr):
        return False
    if addr.is_loopback or addr.is_private:
        return True
    return addr.version == 4 and addr in _CGNAT_NETWORK


def _validate_base_url(url: str) -> None:
    """Reject base URLs that could be abused for SSRF.

    Requires an ``http``/``https`` scheme and blocks link-local/reserved IP
    literals (notably cloud metadata ``169.254.169.254``), including their
    IPv4-mapped IPv6 forms. Hostnames are resolved and every resolved address
    is checked, closing static DNS-rebinding. ``OpenAIClient.chat`` re-runs
    this check before every request, so a host that only starts resolving to
    a blocked address later is still refused (a hostile DNS server could
    still rebind between the check and the send — that residual TOCTOU would
    require pinning resolved IPs inside the HTTP transport to close).
    Unresolvable hosts pass: the send would fail on DNS anyway. Private and
    loopback ranges are intentionally allowed so local models
    keep working. Raises ``ValueError`` for anything rejected.
    """
    try:
        parts = urlsplit(url)
    except ValueError as exc:
        raise ValueError(f"invalid base URL: {url!r}") from exc
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise ValueError(f"base URL must be an absolute http(s) URL: {url!r}")
    if parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError(f"base URL must not contain userinfo, query or fragment: {url!r}")
    try:
        addr = ipaddress.ip_address(parts.hostname)
    except ValueError:
        # Hostname, not an IP literal — resolve and validate every address now.
        try:
            infos = socket.getaddrinfo(parts.hostname, None)
        except OSError:
            return  # unresolvable — allow; chat() re-checks before each send
        for info in infos:
            if _check_ip(ipaddress.ip_address(info[4][0])):
                raise ValueError(
                    f"base URL host {parts.hostname!r} is not allowed"
                ) from None
        return
    if _check_ip(addr):
        raise ValueError(f"base URL host {parts.hostname!r} is not allowed")


def validate_local_base_url(url: str) -> None:
    """Require ``url`` to point at a local OpenAI-compatible endpoint.

    Accepts ``http``/``https`` URLs with no userinfo, query or fragment whose
    host is ``localhost``, a loopback/private/Tailscale-CGNAT IP literal, or a
    hostname whose resolved addresses are all local. Cloud-metadata/link-local
    SSRF ranges and public internet hosts are rejected. Unresolvable hostnames
    are rejected (the send would fail on DNS anyway) except ``localhost``.
    Raises ``ValueError`` for anything rejected.
    """
    try:
        parts = urlsplit(url)
    except ValueError as exc:
        raise ValueError(f"invalid base URL: {url!r}") from exc
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise ValueError(f"base URL must be an absolute http(s) URL: {url!r}")
    if parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError(f"base URL must not contain userinfo, query or fragment: {url!r}")
    host = parts.hostname
    if host.lower() == "localhost":
        return
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        try:
            infos = socket.getaddrinfo(host, None)
        except OSError:
            raise ValueError(f"base URL host {host!r} is not allowed") from None
        if not infos:
            raise ValueError(f"base URL host {host!r} is not allowed") from None
        for info in infos:
            if not _is_local_ip(ipaddress.ip_address(info[4][0])):
                raise ValueError(f"base URL host {host!r} is not allowed") from None
        return
    if not _is_local_ip(addr):
        raise ValueError(f"base URL host {host!r} is not allowed")


def is_local_base_url(url: str) -> bool:
    """Return ``True`` when ``url`` points at a loopback/private/local host.

    Local model servers (Ollama, LM Studio, llama.cpp) commonly run without an
    API key, so callers use this to skip the key requirement for them.
    """
    try:
        validate_local_base_url(url)
    except ValueError:
        return False
    return True


#: Provider site URLs whose OpenAI-compatible API root differs from the site
#: root. OpenRouter's chat completions live at ``/api/v1`` beneath the site URL
#: users know (``https://openrouter.ai``); posting to the bare site URL hits
#: the marketing site and fails with a JSON decode error.
_PROVIDER_API_ROOTS: dict[str, str] = {
    "openrouter.ai": "/api/v1",
    "www.openrouter.ai": "/api/v1",
}


def _normalize_base_url(url: str) -> str:
    """Map a bare provider site URL to its OpenAI-compatible API root.

    Only empty-path URLs are rewritten; URLs that already carry a path
    (``https://openrouter.ai/api/v1``, ``http://localhost:11434/v1``) pass
    through unchanged.
    """
    try:
        parts = urlsplit(url)
    except ValueError:
        return url  # malformed — _validate_base_url reports it
    if (
        parts.path in ("", "/")
        and not parts.query
        and not parts.fragment
        and parts.hostname in _PROVIDER_API_ROOTS
    ):
        return f"{parts.scheme}://{parts.netloc}{_PROVIDER_API_ROOTS[parts.hostname]}"
    return url


class LLMClientError(RuntimeError):
    """Raised when an LLM request fails or returns a malformed response."""


class OpenAIClient:
    """Minimal OpenAI-compatible chat completions client."""

    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        model: str | None = None,
        *,
        local_only: bool = False,
    ) -> None:
        self.api_key = (
            api_key if api_key is not None else os.environ.get("OPENAI_API_KEY", "")
        )
        self.base_url = _normalize_base_url(
            (
                base_url
                if base_url is not None
                else os.environ.get("OPENAI_BASE_URL", DEFAULT_BASE_URL)
            ).rstrip("/")
        )
        self.local_only = local_only
        if self.local_only:
            validate_local_base_url(self.base_url)
        else:
            _validate_base_url(self.base_url)
        self.model = (
            model
            if model is not None
            else os.environ.get("OPENAI_MODEL", DEFAULT_MODEL)
        )

    def chat(
        self,
        messages: list[dict[str, str]],
        temperature: float = DEFAULT_TEMPERATURE,
        json_mode: bool = False,
    ) -> str:
        """Send ``messages`` and return the assistant's message content string."""
        payload: dict[str, object] = {
            "model": self.model,
            "messages": messages,
            "temperature": temperature,
        }
        if json_mode:
            payload["response_format"] = {"type": "json_object"}

        headers = {"Content-Type": "application/json"}
        if self.api_key.strip():
            # Keyless local model servers expect no Authorization header;
            # httpx also rejects the trailing space of a bare "Bearer ".
            headers["Authorization"] = f"Bearer {self.api_key}"
        try:
            # Re-validate before sending: DNS may now resolve to a blocked
            # address that was not there at construction time.
            if self.local_only:
                validate_local_base_url(self.base_url)
            else:
                _validate_base_url(self.base_url)
            response = _HTTP_CLIENT.post(
                f"{self.base_url}/chat/completions",
                json=payload,
                headers=headers,
                timeout=DEFAULT_TIMEOUT,
            )
            response.raise_for_status()
            data = response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise LLMClientError(f"LLM request failed: {exc}") from exc
        try:
            return str(data["choices"][0]["message"]["content"])
        except (KeyError, IndexError, TypeError) as exc:
            raise LLMClientError("LLM response missing content") from exc
