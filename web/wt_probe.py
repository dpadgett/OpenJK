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
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple
from urllib.parse import urlparse

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PYDEPS_DIR = os.path.join(SCRIPT_DIR, ".pydeps")
try:
    import aioquic as _aioquic_check  # noqa: F401
except ImportError:
    if os.path.isdir(PYDEPS_DIR) and PYDEPS_DIR not in sys.path:
        sys.path.insert(0, PYDEPS_DIR)

from aioquic.asyncio.protocol import QuicConnectionProtocol
from aioquic.h3.connection import H3_ALPN, H3Connection
from aioquic.quic.configuration import QuicConfiguration
from aioquic.quic.connection import QuicConnection
from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec

MAX_WEBT_CERT_LIFETIME_SECONDS = 14 * 86400
H3_SETTING_ENABLE_WEBTRANSPORT = 0x2B603742
H3_SETTING_WEBTRANSPORT_MAX_SESSIONS = 0xC671706A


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


class _H3ProbeProtocol(QuicConnectionProtocol):
    """Minimal QUIC/H3 client protocol that captures the server's HTTP/3 SETTINGS."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._h3 = H3Connection(self._quic)
        self.settings_received = asyncio.Event()
        self.received_settings: Optional[Dict[int, int]] = None

    def quic_event_received(self, event: Any) -> None:
        try:
            self._h3.handle_event(event)
        except Exception:
            return
        rs = getattr(self._h3, "_received_settings", None)
        if rs is not None:
            self.received_settings = dict(rs)
            self.settings_received.set()


def _h3_settings_support_webtransport(alpn: str, settings: Optional[Dict[int, int]]) -> bool:
    if not (alpn or "").lower().startswith("h3"):
        return False
    if not settings:
        return False
    return (
        int(settings.get(H3_SETTING_ENABLE_WEBTRANSPORT, 0)) >= 1
        or int(settings.get(H3_SETTING_WEBTRANSPORT_MAX_SESSIONS, 0)) >= 1
    )


async def probe_quic_certificate_async(
    host: str,
    port: int,
    resolved_ip: str,
    timeout: float = 3.5,
) -> Dict[str, Any]:
    """Perform a 1-RTT QUIC/HTTP3 TLS handshake and inspect leaf cert + H3 WebTransport SETTINGS."""
    # Pass domain name for SNI if not an IP literal; aioquic handles both cleanly.
    sni_name = host
    cfg = QuicConfiguration(
        is_client=True,
        alpn_protocols=H3_ALPN,
        verify_mode=ssl.CERT_NONE,
        server_name=sni_name,
        idle_timeout=max(2.0, timeout),
    )

    t0 = time.monotonic()
    deadline = t0 + timeout
    desired_settings_wait = min(0.85, max(0.35, timeout * 0.5))

    async def _do_handshake() -> Tuple[x509.Certificate, str, Optional[Dict[int, int]]]:
        loop = asyncio.get_running_loop()
        infos = await loop.getaddrinfo(resolved_ip, port, type=socket.SOCK_DGRAM)
        if not infos:
            raise ProbeError(f"No UDP socket address for {resolved_ip}:{port}", status_code=502)
        addr = infos[0][4]
        try:
            sock = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM)
            try:
                sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
                sock.bind(("::", 0, 0, 0))
            except Exception:
                sock.close()
                raise
            if len(addr) == 2:
                addr = ("::ffff:" + addr[0], addr[1], 0, 0)
        except OSError:
            if len(addr) != 2:
                raise ProbeError(f"IPv6 unavailable for probing {resolved_ip}:{port}", status_code=502)
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            try:
                sock.bind(("0.0.0.0", 0))
            except Exception:
                sock.close()
                raise

        connection = QuicConnection(configuration=cfg)
        try:
            transport, protocol = await loop.create_datagram_endpoint(
                lambda: _H3ProbeProtocol(connection),
                sock=sock,
            )
        except BaseException:
            sock.close()
            raise
        try:
            protocol.connect(addr, transmit=True)
            await protocol.wait_connected()
            cert = _extract_peer_leaf_cert(protocol)
            if cert is None:
                raise ProbeError("Remote QUIC endpoint did not present a TLS certificate", status_code=502)
            alpn = getattr(protocol._quic.tls, "alpn_negotiated", "") or ""
            if alpn.lower().startswith("h3") and not protocol.settings_received.is_set():
                remaining = deadline - time.monotonic()
                eff_settings_wait = min(desired_settings_wait, max(0.05, remaining))
                if remaining > 0.01:
                    try:
                        await asyncio.wait_for(protocol.settings_received.wait(), timeout=eff_settings_wait)
                    except asyncio.TimeoutError:
                        pass
            return cert, alpn, protocol.received_settings
        finally:
            # Send CONNECTION_CLOSE cleanly and close transport immediately without waiting
            # 3*PTO (~600-900ms) in aioquic's wait_closed() draining period.
            protocol._connected_waiter = None
            try:
                protocol.close()
            except Exception:
                pass
            tx_task = getattr(protocol, "_transmit_task", None)
            if tx_task is not None:
                tx_task.cancel()
                protocol._transmit_task = None
            timer = getattr(protocol, "_timer", None)
            if timer is not None:
                timer.cancel()
                protocol._timer = None
                protocol._timer_at = None
            transport.close()

    try:
        cert, alpn, h3_settings = await asyncio.wait_for(_do_handshake(), timeout=timeout)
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
    wt_supported = _h3_settings_support_webtransport(alpn, h3_settings)
    browser_usable = bool(info.get("isCurrentlyValid") and not info.get("warning") and wt_supported)
    info.update(
        {
            "ok": True,
            "host": host,
            "resolvedIp": resolved_ip,
            "port": port,
            "alpn": alpn,
            "webtransportSupported": wt_supported,
            "browserUsable": browser_usable,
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

                def _quiet_udp_handler(l: asyncio.AbstractEventLoop, context: Dict[str, Any]) -> None:
                    exc = context.get("exception")
                    if isinstance(exc, (ConnectionError, OSError)):
                        return
                    l.default_exception_handler(context)

                loop.set_exception_handler(_quiet_udp_handler)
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
            thread = self._thread
            self._loop = None
            self._thread = None
        if loop and loop.is_running():
            def _shutdown() -> None:
                for task in asyncio.all_tasks(loop):
                    task.cancel()
                loop.call_later(0.05, loop.stop)

            try:
                loop.call_soon_threadsafe(_shutdown)
            except RuntimeError:
                pass
        if thread and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=1.5)

    async def _probe_async(
        self,
        host: str,
        port: int,
        resolved_ip: str,
        force_refresh: bool,
        timeout_override: Optional[float] = None,
        bypass_cache: bool = False,
    ) -> Dict[str, Any]:
        key = (host.lower(), port)
        now = time.time()

        entry = None if bypass_cache else self._cache.get(key)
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

        eff_timeout = self.timeout if timeout_override is None else max(0.25, float(timeout_override))

        # Coalesce concurrent probes for the same (host, port)
        task = self._in_flight.get(key)
        if task is None or task.done():
            task = asyncio.create_task(
                probe_quic_certificate_async(host, port, resolved_ip, timeout=eff_timeout)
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

    def validate_url(self, url: str, *, allow_extra: bool = True) -> Tuple[str, int, str]:
        """Validate an advertised https:// WebTransport URL against SSRF policy."""
        raw_url = (url or "").strip()
        if not raw_url:
            raise ProbeError("Empty WebTransport URL", status_code=400)
        parsed = urlparse(raw_url)
        if parsed.scheme.lower() != "https":
            raise ProbeError(f"WebTransport URL must use https:// scheme (got {parsed.scheme!r})", status_code=400)
        if not parsed.hostname or parsed.username or parsed.password:
            raise ProbeError("Invalid host or credentials in WebTransport URL", status_code=400)
        target_host = parsed.hostname.strip()
        try:
            target_port = parsed.port if parsed.port is not None else 443
        except ValueError:
            raise ProbeError("Invalid port in WebTransport URL", status_code=400)
        if target_port < 1 or target_port > 65535:
            raise ProbeError(f"Invalid port: {target_port}", status_code=400)
        resolved_ip = _resolve_and_validate_target(
            target_host,
            target_port,
            self.allow_private,
            self.allow_networks,
            self.allow_hosts,
            self.extra_networks if allow_extra else (),
            self.extra_hosts if allow_extra else (),
        )
        return target_host, target_port, resolved_ip

    def validate_host_port(self, host: str, port: int, *, allow_extra: bool = True) -> str:
        """Validate a (host, port) pair against SSRF policy and return resolved IP."""
        if not host or port < 1 or port > 65535:
            raise ProbeError("Invalid host or port", status_code=400)
        return _resolve_and_validate_target(
            host,
            port,
            self.allow_private,
            self.allow_networks,
            self.allow_hosts,
            self.extra_networks if allow_extra else (),
            self.extra_hosts if allow_extra else (),
        )

    def probe_batch(
        self,
        targets: Sequence[Tuple[str, int]],
        *,
        timeout: float = 1.5,
        concurrency: int = 32,
        allow_extra: bool = True,
        retries: int = 0,
        retry_targets: Optional[set] = None,
        priority_retries: int = 1,
        bypass_cache: bool = False,
        retry_missing_settings: bool = False,
        on_result: Optional[Callable[[Tuple[str, int], Optional[Dict[str, Any]]], None]] = None,
    ) -> Dict[Tuple[str, int], Optional[Dict[str, Any]]]:
        """Concurrently probe multiple (host, port) endpoints under SSRF policy.

        SSRF-blocked or unreachable endpoints map to None without raising.
        When retries > 0 (or target is in retry_targets with priority_retries > 0),
        transient 504 timeouts and missing-SETTINGS responses are retried after a
        brief pause bypassing short-term cache.
        When retry_missing_settings=True, real QUIC/H3 servers that completed
        TLS/ALPN without delivering H3 SETTINGS get one extra attempt even when
        retries == 0 (adding zero overhead to non-QUIC UDP targets).
        When on_result is provided, it is called as each target finishes so callers
        can publish positive discoveries immediately without waiting for slow timeouts.
        """
        eff_timeout = max(0.25, float(timeout))
        eff_conc = max(1, int(concurrency))
        eff_retries = max(0, int(retries))
        eff_prio_retries = max(0, int(priority_retries))
        retry_set = set(retry_targets) if retry_targets else None
        unique: List[Tuple[str, int]] = []
        seen = set()
        results: Dict[Tuple[str, int], Optional[Dict[str, Any]]] = {}

        for raw_host, raw_port in targets:
            host = (raw_host or "").strip()
            try:
                port = int(raw_port)
            except (TypeError, ValueError):
                continue
            key = (host.lower(), port)
            if not host or port < 1 or port > 65535 or key in seen:
                continue
            seen.add(key)
            unique.append((host, port))

        if not unique:
            return results

        validated: List[Tuple[str, int, str]] = []
        for host, port in unique:
            key = (host.lower(), port)
            try:
                resolved_ip = self.validate_host_port(host, port, allow_extra=allow_extra)
                validated.append((host, port, resolved_ip))
            except ProbeError:
                results[key] = None

        if not validated:
            return results

        async def _run_batch() -> Dict[Tuple[str, int], Optional[Dict[str, Any]]]:
            sem = asyncio.Semaphore(eff_conc)
            out: Dict[Tuple[str, int], Optional[Dict[str, Any]]] = {}

            async def _one(h: str, p: int, ip: str) -> None:
                k = (h.lower(), p)
                t_retries = max(eff_retries, eff_prio_retries) if (retry_set and k in retry_set) else eff_retries
                t_max_attempts = max(t_retries + 1, 2 if retry_missing_settings else 1)
                async with sem:
                    for attempt in range(t_max_attempts):
                        use_bypass = bypass_cache or (attempt > 0)
                        try:
                            res = await self._probe_async(
                                h,
                                p,
                                ip,
                                force_refresh=use_bypass,
                                timeout_override=eff_timeout,
                                bypass_cache=use_bypass,
                            )
                        except ProbeError as exc:
                            out[k] = None
                            if attempt < t_retries and getattr(exc, "status_code", 0) == 504:
                                await asyncio.sleep(0.15)
                                continue
                            break
                        except Exception:
                            out[k] = None
                            break
                        else:
                            out[k] = res
                            can_retry_settings = (attempt < t_retries) or (retry_missing_settings and attempt == 0)
                            if (
                                can_retry_settings
                                and isinstance(res, dict)
                                and res.get("ok")
                                and not res.get("webtransportSupported", False)
                                and res.get("isCurrentlyValid", True)
                                and not res.get("warning")
                            ):
                                await asyncio.sleep(0.15)
                                continue
                            break
                if on_result is not None:
                    try:
                        on_result(k, out.get(k))
                    except Exception:
                        pass

            await asyncio.gather(*(_one(h, p, ip) for h, p, ip in validated))
            return out

        loop = self._ensure_loop()
        # Upper-bound wait scales with wave count and retries so large batches never prematurely cancel.
        waves = max(1, (len(validated) + eff_conc - 1) // eff_conc)
        attempts_mult = max(
            eff_retries + 1,
            (eff_prio_retries + 1) if retry_set else 1,
            2 if retry_missing_settings else 1,
        )
        batch_wait = max(
            eff_timeout * attempts_mult + 5.0,
            waves * (eff_timeout + 0.6) * attempts_mult + 5.0,
        )
        fut = asyncio.run_coroutine_threadsafe(_run_batch(), loop)
        batch_out = fut.result(timeout=batch_wait)
        results.update(batch_out)
        return results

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
