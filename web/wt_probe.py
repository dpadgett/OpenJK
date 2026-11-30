#!/usr/bin/env python3
"""
On-demand QUIC/HTTP3 leaf-certificate prober for OpenJK WebTransport sidecars.

Connects to a remote WebTransport sidecar over QUIC/UDP (1-RTT TLS handshake),
inspects its presented leaf X.509 certificate, computes its DER SHA-256 hash,
and reports whether browsers require `serverCertificateHashes` (ECDSA cert with
lifetime <= 14 days) or standard CA verification (e.g. Let's Encrypt).

Designed to run inside `web/server.py` (or any backend behind nginx + HTTPS) so
browser clients can connect directly to remote game server IPs without any DNS
or Let's Encrypt setup on the game servers themselves.
"""

import argparse
import asyncio
import base64
import datetime
import hashlib
import ipaddress
import json
import os
import socket
import ssl
import sys
import threading
import time
from typing import Any, Dict, List, Optional, Sequence, Tuple
from urllib.parse import urlparse

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PYDEPS_DIR = os.path.join(SCRIPT_DIR, ".pydeps")
try:
    import aioquic as _aioquic_check  # noqa: F401
except ImportError:
    if os.path.isdir(PYDEPS_DIR) and PYDEPS_DIR not in sys.path:
        sys.path.insert(0, PYDEPS_DIR)

from aioquic.asyncio import connect as quic_connect
from aioquic.h3.connection import H3_ALPN
from aioquic.quic.configuration import QuicConfiguration
from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec

MAX_WEBT_CERT_LIFETIME_SECONDS = 14 * 86400


class ProbeError(Exception):
    def __init__(self, message: str, status_code: int = 502):
        super().__init__(message)
        self.status_code = status_code


def parse_wt_target(
    url: str = "", host: str = "", port: Optional[int] = None, default_port: int = 4433
) -> Tuple[str, int]:
    """Extract normalized (host, port) from a WebTransport URL or host/port pair."""
    raw_url = (url or "").strip()
    raw_host = (host or "").strip()

    if raw_url:
        if "://" not in raw_url:
            raw_url = "https://" + raw_url
        parsed = urlparse(raw_url)
        if parsed.scheme not in ("https", "http"):
            raise ProbeError(f"Unsupported URL scheme: {parsed.scheme}", status_code=400)
        if not parsed.hostname:
            raise ProbeError("Missing host in WebTransport URL", status_code=400)
        h = parsed.hostname.strip()
        p = parsed.port if parsed.port is not None else (443 if parsed.scheme == "https" else default_port)
        if p < 1 or p > 65535:
            raise ProbeError(f"Invalid port: {p}", status_code=400)
        return h, p

    if not raw_host:
        raise ProbeError("Provide either 'url' or 'host'", status_code=400)

    # Support host:port shorthand when port not separately given
    if port is None and ":" in raw_host and not raw_host.startswith("["):
        if raw_host.count(":") == 1:
            h_part, p_part = raw_host.rsplit(":", 1)
            try:
                port = int(p_part)
                raw_host = h_part
            except ValueError:
                pass
    elif raw_host.startswith("[") and "]" in raw_host:
        end_idx = raw_host.index("]")
        h_part = raw_host[1:end_idx]
        rest = raw_host[end_idx + 1 :]
        raw_host = h_part
        if port is None and rest.startswith(":"):
            try:
                port = int(rest[1:])
            except ValueError:
                raise ProbeError(f"Invalid IPv6 port in host: {host}", status_code=400)

    p = default_port if port is None else int(port)
    if p < 1 or p > 65535:
        raise ProbeError(f"Invalid port: {p}", status_code=400)
    return raw_host, p


def _parse_allowlist(
    entries: Sequence[str],
) -> Tuple[List[ipaddress.IPv4Network | ipaddress.IPv6Network], List[str]]:
    networks: List[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    hosts: List[str] = []
    for raw in entries:
        item = (raw or "").strip().lower()
        if not item:
            continue
        try:
            networks.append(ipaddress.ip_network(item, strict=False))
        except ValueError:
            hosts.append(item)
    return networks, hosts


def _is_ip_allowed_by_policy(
    ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address,
    host_lower: str,
    allow_private: bool,
    allow_networks: Sequence[ipaddress.IPv4Network | ipaddress.IPv6Network],
    allow_hosts: Sequence[str],
    extra_networks: Sequence[ipaddress.IPv4Network | ipaddress.IPv6Network] = (),
    extra_hosts: Sequence[str] = (),
) -> Tuple[bool, str]:
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped:
        ip_obj = ip_obj.ipv4_mapped

    # Always block link-local, multicast, unspecified, and reserved ranges
    if ip_obj.is_link_local or ip_obj.is_multicast or ip_obj.is_unspecified:
        return False, f"Target IP {ip_obj} is in a disallowed range (link-local/multicast/unspecified)"

    # Explicit strict allowlist takes precedence
    if allow_networks or allow_hosts:
        if host_lower in allow_hosts:
            return True, ""
        for net in allow_networks:
            if ip_obj.version == net.version and ip_obj in net:
                return True, ""
        return False, f"Target {host_lower} ({ip_obj}) is not in --wt-probe-allow allowlist"

    # Extra exceptions (e.g. host LAN IP while still blocking arbitrary RFC1918/loopback)
    if extra_networks or extra_hosts:
        if host_lower in extra_hosts:
            return True, ""
        for net in extra_networks:
            if ip_obj.version == net.version and ip_obj in net:
                return True, ""

    if not allow_private and (ip_obj.is_loopback or ip_obj.is_private or ip_obj.is_reserved):
        return (
            False,
            f"Target IP {ip_obj} is private/loopback (pass --wt-probe-allow-private or --wt-probe-allow to allow)",
        )

    return True, ""


def _resolve_and_validate_target(
    host: str,
    port: int,
    allow_private: bool,
    allow_networks: Sequence[ipaddress.IPv4Network | ipaddress.IPv6Network],
    allow_hosts: Sequence[str],
    extra_networks: Sequence[ipaddress.IPv4Network | ipaddress.IPv6Network] = (),
    extra_hosts: Sequence[str] = (),
) -> str:
    host_lower = host.strip().lower()
    # Direct IP literal fast path
    try:
        ip_obj = ipaddress.ip_address(host_lower)
        ok, reason = _is_ip_allowed_by_policy(
            ip_obj, host_lower, allow_private, allow_networks, allow_hosts, extra_networks, extra_hosts
        )
        if not ok:
            raise ProbeError(reason, status_code=403)
        return str(ip_obj)
    except ValueError:
        pass

    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_DGRAM)
    except socket.gaierror as exc:
        raise ProbeError(f"DNS resolution failed for '{host}': {exc}", status_code=502)

    if not infos:
        raise ProbeError(f"No UDP addresses resolved for '{host}'", status_code=502)

    chosen_ip: Optional[str] = None
    # Validate EVERY resolved address to prevent DNS rebinding/mixed-record bypass
    for family, _, _, _, sockaddr in infos:
        addr_str = sockaddr[0]
        try:
            ip_obj = ipaddress.ip_address(addr_str)
        except ValueError:
            continue
        ok, reason = _is_ip_allowed_by_policy(
            ip_obj, host_lower, allow_private, allow_networks, allow_hosts, extra_networks, extra_hosts
        )
        if not ok:
            raise ProbeError(reason, status_code=403)
        if chosen_ip is None or family == socket.AF_INET:
            chosen_ip = str(ip_obj)

    if not chosen_ip:
        raise ProbeError(f"No valid IP address found for '{host}'", status_code=502)
    return chosen_ip


def _extract_peer_leaf_cert(protocol: Any) -> Optional[x509.Certificate]:
    quic = getattr(protocol, "_quic", None)
    tls = getattr(quic, "tls", None) if quic is not None else None
    if tls is None:
        return None
    leaf = getattr(tls, "_peer_certificate", None)
    if leaf is not None:
        return leaf
    certs_attr = getattr(tls, "peer_certificates", None)
    if callable(certs_attr):
        certs = certs_attr()
    else:
        certs = certs_attr
    if certs:
        return certs[0]
    return None


def _inspect_certificate(cert: x509.Certificate) -> Dict[str, Any]:
    der = cert.public_bytes(serialization.Encoding.DER)
    digest = hashlib.sha256(der).digest()
    sha256_b64 = base64.b64encode(digest).decode("ascii")
    sha256_hex = digest.hex()

    now = datetime.datetime.now(datetime.timezone.utc)
    not_before = cert.not_valid_before_utc
    not_after = cert.not_valid_after_utc
    lifetime_s = int((not_after - not_before).total_seconds())
    remaining_s = int((not_after - now).total_seconds())

    pub_key = cert.public_key()
    is_ecdsa = isinstance(pub_key, ec.EllipticCurvePublicKey)
    if is_ecdsa:
        key_type = f"ECDSA-{pub_key.curve.name}"
    else:
        key_type = type(pub_key).__name__

    is_currently_valid = (not_before <= now < not_after)
    within_14_days = 0 < lifetime_s <= MAX_WEBT_CERT_LIFETIME_SECONDS
    is_self_signed = cert.issuer == cert.subject

    # Browsers ONLY accept serverCertificateHashes for ECDSA certs with lifetime <= 14 days.
    # For CA-signed certs (>14 days, e.g. Let's Encrypt), omit serverCertificateHashes so
    # the browser validates via standard WebPKI.
    requires_hash = bool(within_14_days and is_ecdsa)
    warning = ""
    if not is_currently_valid:
        warning = "Remote certificate is expired or not yet valid."
    elif is_self_signed and not within_14_days:
        warning = (
            f"Remote self-signed certificate lifetime ({lifetime_s // 86400}d) exceeds "
            "the 14-day WebTransport serverCertificateHashes browser limit."
        )
    elif within_14_days and not is_ecdsa:
        warning = (
            f"Remote short-lived certificate uses {key_type}; "
            "browsers require ECDSA for WebTransport serverCertificateHashes."
        )

    return {
        "requiresHash": requires_hash,
        "certHashBase64": sha256_b64 if requires_hash else "",
        "rawCertHashBase64": sha256_b64,
        "certHashHex": sha256_hex,
        "keyType": key_type,
        "isEcdsa": is_ecdsa,
        "isSelfSigned": is_self_signed,
        "within14Days": within_14_days,
        "isCurrentlyValid": is_currently_valid,
        "notBefore": not_before.isoformat(),
        "notAfter": not_after.isoformat(),
        "notAfterEpoch": int(not_after.timestamp()),
        "lifetimeSeconds": lifetime_s,
        "remainingSeconds": remaining_s,
        "warning": warning,
    }


async def probe_quic_certificate_async(
    host: str,
    port: int,
    resolved_ip: str,
    timeout: float = 3.5,
) -> Dict[str, Any]:
    """Perform a 1-RTT QUIC/HTTP3 TLS handshake and inspect the peer leaf cert."""
    # Pass domain name for SNI if not an IP literal; aioquic handles both cleanly.
    sni_name = host
    cfg = QuicConfiguration(
        is_client=True,
        alpn_protocols=H3_ALPN,
        verify_mode=ssl.CERT_NONE,
        server_name=sni_name,
        idle_timeout=max(2.0, timeout),
    )

    async def _do_handshake() -> Tuple[x509.Certificate, str]:
        async with quic_connect(
            resolved_ip,
            port,
            configuration=cfg,
            wait_connected=True,
        ) as protocol:
            cert = _extract_peer_leaf_cert(protocol)
            if cert is None:
                raise ProbeError("Remote QUIC endpoint did not present a TLS certificate", status_code=502)
            alpn = getattr(protocol._quic.tls, "alpn_negotiated", "") or ""
            return cert, alpn

    t0 = time.monotonic()
    try:
        cert, alpn = await asyncio.wait_for(_do_handshake(), timeout=timeout)
    except ProbeError:
        raise
    except asyncio.TimeoutError:
        raise ProbeError(
            f"QUIC handshake timed out after {timeout:.1f}s probing {host}:{port} (check UDP firewall/sidecar)",
            status_code=504,
        )
    except Exception as exc:
        raise ProbeError(f"QUIC probe failed for {host}:{port}: {exc}", status_code=502)

    rtt_ms = int((time.monotonic() - t0) * 1000)
    info = _inspect_certificate(cert)
    info.update(
        {
            "ok": True,
            "host": host,
            "resolvedIp": resolved_ip,
            "port": port,
            "alpn": alpn,
            "probeRttMs": rtt_ms,
            "probedAt": int(time.time()),
            "cached": False,
        }
    )
    return info


class WebTransportProber:
    """Thread-safe on-demand QUIC certificate prober with TTL cache & in-flight coalescing."""

    def __init__(
        self,
        *,
        allow_private: bool = True,
        allowlist: Optional[Sequence[str]] = None,
        extra_allow: Optional[Sequence[str]] = None,
        cache_ttl: float = 60.0,
        refresh_cooldown: float = 3.0,
        timeout: float = 3.5,
    ):
        self.allow_private = allow_private
        self.allow_networks, self.allow_hosts = _parse_allowlist(allowlist or [])
        self.extra_networks, self.extra_hosts = _parse_allowlist(extra_allow or [])
        self.cache_ttl = max(5.0, float(cache_ttl))
        self.refresh_cooldown = max(1.0, float(refresh_cooldown))
        self.timeout = max(0.5, float(timeout))

        self._cache: Dict[Tuple[str, int], Tuple[float, float, Dict[str, Any]]] = {}
        self._in_flight: Dict[Tuple[str, int], asyncio.Task] = {}
        self._lock = threading.Lock()
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._thread: Optional[threading.Thread] = None

    def _ensure_loop(self) -> asyncio.AbstractEventLoop:
        with self._lock:
            if self._loop is not None and self._loop.is_running():
                return self._loop
            ready = threading.Event()
            loop_holder: List[asyncio.AbstractEventLoop] = []

            def _runner() -> None:
                loop = asyncio.new_event_loop()
                asyncio.set_event_loop(loop)
                loop_holder.append(loop)
                ready.set()
                loop.run_forever()
                loop.close()

            t = threading.Thread(target=_runner, name="wt-probe-loop", daemon=True)
            t.start()
            ready.wait(timeout=5.0)
            self._thread = t
            self._loop = loop_holder[0]
            return self._loop

    def close(self) -> None:
        with self._lock:
            loop = self._loop
            self._loop = None
        if loop and loop.is_running():
            loop.call_soon_threadsafe(loop.stop)

    async def _probe_async(
        self, host: str, port: int, resolved_ip: str, force_refresh: bool
    ) -> Dict[str, Any]:
        key = (host.lower(), port)
        now = time.time()

        entry = self._cache.get(key)
        if entry is not None:
            expires_at, probed_at, payload = entry
            if not force_refresh and now < expires_at:
                res = dict(payload)
                res["cached"] = True
                res["remainingSeconds"] = max(0, int(res["notAfterEpoch"] - now))
                return res
            if force_refresh and (now - probed_at) < self.refresh_cooldown:
                res = dict(payload)
                res["cached"] = True
                res["remainingSeconds"] = max(0, int(res["notAfterEpoch"] - now))
                return res

        # Coalesce concurrent probes for the same (host, port)
        task = self._in_flight.get(key)
        if task is None or task.done():
            task = asyncio.create_task(
                probe_quic_certificate_async(host, port, resolved_ip, timeout=self.timeout)
            )
            self._in_flight[key] = task

        try:
            result = await task
        finally:
            if self._in_flight.get(key) is task:
                del self._in_flight[key]

        # Cache until min(now + cache_ttl, cert_not_after - 60s)
        ttl = min(self.cache_ttl, max(5.0, float(result.get("remainingSeconds", 0)) - 60.0))
        if not result.get("isCurrentlyValid", True):
            ttl = 5.0
        now_done = time.time()
        self._cache[key] = (now_done + ttl, now_done, result)
        return dict(result)

    def probe(
        self,
        *,
        url: str = "",
        host: str = "",
        port: Optional[int] = None,
        force_refresh: bool = False,
    ) -> Dict[str, Any]:
        target_host, target_port = parse_wt_target(url=url, host=host, port=port)
        resolved_ip = _resolve_and_validate_target(
            target_host,
            target_port,
            self.allow_private,
            self.allow_networks,
            self.allow_hosts,
            self.extra_networks,
            self.extra_hosts,
        )
        loop = self._ensure_loop()
        fut = asyncio.run_coroutine_threadsafe(
            self._probe_async(target_host, target_port, resolved_ip, force_refresh),
            loop,
        )
        return fut.result(timeout=self.timeout + 2.0)


def main() -> None:
    parser = argparse.ArgumentParser(description="Probe a remote OpenJK WebTransport sidecar's TLS cert")
    parser.add_argument("target", help="WebTransport URL (https://ip:port/jk/29070) or host:port")
    parser.add_argument("--timeout", type=float, default=3.5, help="Handshake timeout seconds")
    args = parser.parse_args()

    prober = WebTransportProber(allow_private=True, timeout=args.timeout)
    try:
        res = prober.probe(url=args.target)
        print(json.dumps(res, indent=2))
    except ProbeError as exc:
        print(json.dumps({"ok": False, "error": str(exc), "statusCode": exc.status_code}, indent=2))
        sys.exit(1)
    finally:
        prober.close()


if __name__ == "__main__":
    main()
