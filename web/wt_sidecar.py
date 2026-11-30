#!/usr/bin/env python3
"""
OpenJK Co-located WebTransport Sidecar (HTTP/3 + QUIC Datagrams <-> openjkded loopback proxy).

Features:
- Reuses existing Let's Encrypt certs (e.g., nginx's fullchain.pem + privkey.pem) with
  automatic mtime hot-reload (no second certbot needed).
- Zero-config dev mode: auto-generates a WebTransport-compliant 13-day ECDSA P-256 cert
  with IP SAN (127.0.0.1 + optional extra IPs) and writes its SHA-256 DER hash for
  browser `serverCertificateHashes`.
- Speaks the 10-byte `JKWT` loopback envelope to patched `openjkded` (`+set net_wtProxyPort`)
  so `openjkded` sees every browser player's real IPv4 address (bans, rate limits, status,
  and jampgame mods work natively).
- Uses unreliable QUIC datagrams for normal gameplay packets and automatically falls back
  to WebTransport unidirectional streams for packets exceeding the peer's QUIC datagram MTU
  (e.g., 1300-byte initial gamestate fragments or large OOB status responses).
"""

import argparse
import asyncio
import base64
import datetime
import hashlib
import ipaddress
import json
import os
import signal
import socket
import struct
import sys
import time
from typing import Dict, List, Optional, Tuple

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PYDEPS_DIR = os.path.join(SCRIPT_DIR, ".pydeps")
try:
    import aioquic as _aioquic_check  # noqa: F401
except ImportError:
    if os.path.isdir(PYDEPS_DIR) and PYDEPS_DIR not in sys.path:
        sys.path.insert(0, PYDEPS_DIR)

from aioquic.asyncio import QuicConnectionProtocol, serve
from aioquic.h3.connection import H3_ALPN, H3Connection
from aioquic.h3.events import (
    DataReceived,
    DatagramReceived,
    HeadersReceived,
    WebTransportStreamDataReceived,
)
from aioquic.h3.exceptions import DatagramCapacityError
from aioquic.quic.configuration import QuicConfiguration
from aioquic.quic.events import ConnectionTerminated, QuicEvent
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

WT_PROXY_MAGIC = b"JKWT"
DEFAULT_DEV_CERT = os.path.join(SCRIPT_DIR, ".wt-dev-cert.pem")
DEFAULT_DEV_KEY = os.path.join(SCRIPT_DIR, ".wt-dev-key.pem")
DEFAULT_DEV_HASH = os.path.join(SCRIPT_DIR, ".wt-dev-cert-hash.json")


def _atomic_write_bytes(path: str, data: bytes, mode: Optional[int] = None) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp_path = f"{path}.tmp.{os.getpid()}.{time.time_ns()}"
    with open(tmp_path, "wb") as f:
        f.write(data)
    if mode is not None:
        os.chmod(tmp_path, mode)
    os.replace(tmp_path, path)


def ensure_self_signed_ecdsa_cert(
    cert_path: str,
    key_path: str,
    hash_path: str,
    extra_ips: List[str],
    extra_dns: List[str],
    *,
    cert_days: float = 13.0,
    rotate_before_days: float = 5.0,
    force_regenerate: bool = False,
) -> Tuple[str, str, bytes, datetime.datetime, bool]:
    """Generate (or reuse while remaining > rotate_before_days) an ECDSA P-256 cert <= 14 days."""
    # WebTransport serverCertificateHashes strictly requires lifetime <= 14 days.
    # Reserve 30 minutes of clock-skew backdating so total span stays safely < 14d.
    clamped_days = max(1.0, min(13.8, float(cert_days)))
    min_remaining_s = max(3600.0, min(clamped_days * 86400 - 3600.0, float(rotate_before_days) * 86400))

    regenerate = True
    cert_der = b""
    cert_not_after = datetime.datetime.now(datetime.timezone.utc)

    if not force_regenerate and os.path.isfile(cert_path) and os.path.isfile(key_path):
        try:
            with open(cert_path, "rb") as f:
                cert_obj = x509.load_pem_x509_certificate(f.read())
            now = datetime.datetime.now(datetime.timezone.utc)
            not_before = cert_obj.not_valid_before_utc
            not_after = cert_obj.not_valid_after_utc
            lifetime = (not_after - not_before).total_seconds()
            remaining = (not_after - now).total_seconds()
            pub_key = cert_obj.public_key()
            if (
                isinstance(pub_key, ec.EllipticCurvePublicKey)
                and isinstance(pub_key.curve, ec.SECP256R1)
                and 0 < lifetime <= 14 * 86400
                and not_before <= now
                and remaining > min_remaining_s
            ):
                cert_der = cert_obj.public_bytes(serialization.Encoding.DER)
                cert_not_after = not_after
                regenerate = False
        except Exception:
            regenerate = True

    if regenerate:
        private_key = ec.generate_private_key(ec.SECP256R1())
        now = datetime.datetime.now(datetime.timezone.utc)
        not_before = now - datetime.timedelta(minutes=30)
        not_after = now + datetime.timedelta(days=clamped_days)
        subject = issuer = x509.Name(
            [x509.NameAttribute(NameOID.COMMON_NAME, "OpenJK WebTransport Sidecar")]
        )
        seen_ips = set()
        san_entries: List[x509.GeneralName] = []
        for ip_s in ["127.0.0.1", "::1"] + list(extra_ips or []):
            try:
                ip_obj = ipaddress.ip_address(ip_s.strip())
                if ip_obj.is_unspecified:
                    continue
                if ip_obj not in seen_ips:
                    seen_ips.add(ip_obj)
                    san_entries.append(x509.IPAddress(ip_obj))
            except ValueError:
                pass
        seen_dns = {"localhost"}
        san_entries.append(x509.DNSName("localhost"))
        for dns_s in extra_dns or []:
            d = dns_s.strip().lower()
            if d and d not in seen_dns:
                seen_dns.add(d)
                san_entries.append(x509.DNSName(d))

        cert_obj = (
            x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(issuer)
            .public_key(private_key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(not_before)
            .not_valid_after(not_after)
            .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
            .sign(private_key, hashes.SHA256())
        )
        cert_pem = cert_obj.public_bytes(serialization.Encoding.PEM)
        key_pem = private_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
        cert_der = cert_obj.public_bytes(serialization.Encoding.DER)
        cert_not_after = not_after

        _atomic_write_bytes(cert_path, cert_pem, mode=0o644)
        _atomic_write_bytes(key_path, key_pem, mode=0o600)

    digest = hashlib.sha256(cert_der).digest()
    info = {
        "sha256_base64": base64.b64encode(digest).decode("ascii"),
        "sha256_hex": digest.hex(),
        "not_after": cert_not_after.isoformat(),
        "updated_at": int(time.time()),
    }
    if hash_path:
        _atomic_write_bytes(hash_path, (json.dumps(info, indent=2) + "\n").encode("utf-8"), mode=0o644)
    return cert_path, key_path, digest, cert_not_after, regenerate


def ensure_dev_ecdsa_cert(
    cert_path: str,
    key_path: str,
    hash_path: str,
    extra_ips: List[str],
    extra_dns: List[str],
) -> Tuple[str, str, bytes]:
    c, k, d, _, _ = ensure_self_signed_ecdsa_cert(
        cert_path, key_path, hash_path, extra_ips, extra_dns
    )
    return c, k, d


def peer_ip_to_ipv4_bytes(addr_str: str) -> bytes:
    """Convert peer IPv4 or IPv6 address string into 4 IPv4 bytes for OpenJK netadr_t."""
    try:
        ip_obj = ipaddress.ip_address(addr_str)
        if isinstance(ip_obj, ipaddress.IPv4Address):
            return ip_obj.packed
        if isinstance(ip_obj, ipaddress.IPv6Address):
            if ip_obj.ipv4_mapped:
                return ip_obj.ipv4_mapped.packed
            if ip_obj.is_loopback:
                return b"\x7f\x00\x00\x01"
            # Deterministic RFC 6598 CGNAT mapping (100.64.x.y) for pure IPv6 peers
            h = hashlib.sha256(ip_obj.packed).digest()
            return bytes([100, 64 + (h[0] & 0x3F), h[1], max(1, h[2])])
    except ValueError:
        pass
    return b"\x7f\x00\x00\x01"


class RouteTarget:
    def __init__(self, host: str, port: int, raw_udp: bool = False, is_dynamic: bool = False):
        self.host = host
        self.port = port
        self.raw_udp = raw_udp
        self.is_dynamic = is_dynamic


_CGNAT_NET = ipaddress.ip_network("100.64.0.0/10")
_DEFAULT_LAN_NETS = (
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("fc00::/7"),
    ipaddress.ip_network("fe80::/10"),
)


def parse_lan_cidrs(cidrs: Optional[List[str]]) -> List[ipaddress.IPv4Network | ipaddress.IPv6Network]:
    nets: List[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    for raw in cidrs or []:
        s = (raw or "").strip()
        if not s:
            continue
        nets.append(ipaddress.ip_network(s, strict=False))
    return nets


def is_lan_ip(
    addr_str: str,
    extra_lan_nets: Optional[List[ipaddress.IPv4Network | ipaddress.IPv6Network]] = None,
) -> bool:
    """Return True iff addr_str is a loopback/RFC1918/ULA/link-local LAN address (fail-closed)."""
    s = (addr_str or "").strip()
    if not s:
        return False
    if s.startswith("[") and s.endswith("]"):
        s = s[1:-1]
    if s.lower() == "localhost":
        return True
    try:
        ip_obj = ipaddress.ip_address(s)
    except ValueError:
        return False
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped:
        ip_obj = ip_obj.ipv4_mapped
    for net in _DEFAULT_LAN_NETS:
        if ip_obj.version == net.version and ip_obj in net:
            return True
    for net in extra_lan_nets or ():
        if ip_obj.version == net.version and ip_obj in net:
            return True
    return False


def is_public_proxy_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address, allow_private: bool = False) -> Tuple[bool, str]:
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped:
        ip_obj = ip_obj.ipv4_mapped
    if ip_obj.is_link_local or ip_obj.is_multicast or ip_obj.is_unspecified:
        return False, f"Disallowed target IP {ip_obj} (link-local/multicast/unspecified)"
    if not allow_private:
        if ip_obj.is_loopback or ip_obj.is_private or ip_obj.is_reserved:
            return False, f"Disallowed private/loopback target IP {ip_obj}"
        if isinstance(ip_obj, ipaddress.IPv4Address) and ip_obj in _CGNAT_NET:
            return False, f"Disallowed CGNAT target IP {ip_obj}"
    return True, ""


async def resolve_and_validate_proxy_host_async(host: str, port: int, allow_private: bool = False) -> Tuple[Optional[str], str]:
    h = (host or "").strip()
    if not h or len(h) > 253 or any(c.isspace() or c in "/\\?#" for c in h):
        return None, "Invalid target host"
    if h.startswith("[") and h.endswith("]"):
        h = h[1:-1]
    try:
        ip_obj = ipaddress.ip_address(h)
        ok, reason = is_public_proxy_ip(ip_obj, allow_private=allow_private)
        if not ok:
            return None, reason
        if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped:
            ip_obj = ip_obj.ipv4_mapped
        return str(ip_obj), ""
    except ValueError:
        pass

    loop = asyncio.get_running_loop()
    try:
        infos = await asyncio.wait_for(
            loop.getaddrinfo(h, port, type=socket.SOCK_DGRAM), timeout=3.0
        )
    except asyncio.TimeoutError:
        return None, f"DNS resolution timed out for '{h}'"
    except socket.gaierror as exc:
        return None, f"DNS resolution failed for '{h}': {exc}"
    if not infos:
        return None, f"No UDP addresses resolved for '{h}'"

    chosen_ip: Optional[str] = None
    for family, _, _, _, sockaddr in infos:
        addr_str = sockaddr[0]
        try:
            ip_obj = ipaddress.ip_address(addr_str)
        except ValueError:
            continue
        ok, reason = is_public_proxy_ip(ip_obj, allow_private=allow_private)
        if not ok:
            return None, reason
        if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped:
            ip_obj = ip_obj.ipv4_mapped
        if chosen_ip is None or family == socket.AF_INET:
            chosen_ip = str(ip_obj)
    if not chosen_ip:
        return None, f"No valid IP found for '{h}'"
    return chosen_ip, ""


class EnvelopeBackendTransport(asyncio.DatagramProtocol):
    """Shared loopback UDP socket speaking the 10-byte JKWT envelope to openjkded."""

    def __init__(self):
        self.transport: Optional[asyncio.DatagramTransport] = None
        self.sessions: Dict[Tuple[bytes, int], "WebTransportSession"] = {}
        self._next_port = 10000

    def connection_made(self, transport: asyncio.BaseTransport) -> None:
        self.transport = transport  # type: ignore[assignment]

    def allocate_port(self, client_ipv4: bytes) -> int:
        for _ in range(50000):
            port = self._next_port
            self._next_port += 1
            if self._next_port > 60000:
                self._next_port = 10000
            if (client_ipv4, port) not in self.sessions:
                return port
        raise RuntimeError("No free synthetic session ports")

    def register(self, session: "WebTransportSession") -> None:
        self.sessions[(session.client_ipv4, session.session_port)] = session

    def unregister(self, session: "WebTransportSession") -> None:
        key = (session.client_ipv4, session.session_port)
        if self.sessions.get(key) is session:
            del self.sessions[key]

    def send_to_server(
        self, target: RouteTarget, client_ipv4: bytes, session_port: int, payload: bytes
    ) -> None:
        if not self.transport:
            return
        packet = WT_PROXY_MAGIC + client_ipv4 + struct.pack("!H", session_port) + payload
        self.transport.sendto(packet, (target.host, target.port))

    def datagram_received(self, data: bytes, addr: Tuple[str, int]) -> None:
        if len(data) < 10 or data[:4] != WT_PROXY_MAGIC:
            return
        client_ipv4 = data[4:8]
        (session_port,) = struct.unpack("!H", data[8:10])
        payload = data[10:]
        session = self.sessions.get((client_ipv4, session_port))
        if session:
            session.send_to_browser(payload)


class RawUdpSessionTransport(asyncio.DatagramProtocol):
    """Per-session plain UDP socket fallback (for unpatched servers)."""

    def __init__(self, session: "WebTransportSession"):
        self.session = session
        self.transport: Optional[asyncio.DatagramTransport] = None

    def connection_made(self, transport: asyncio.BaseTransport) -> None:
        self.transport = transport  # type: ignore[assignment]

    def datagram_received(self, data: bytes, addr: Tuple[str, int]) -> None:
        self.session.send_to_browser(data)


class WebTransportSession:
    def __init__(
        self,
        protocol: "OpenJKWebTransportProtocol",
        session_id: int,
        target: RouteTarget,
        client_ipv4: bytes,
        backend: EnvelopeBackendTransport,
    ):
        self.protocol = protocol
        self.session_id = session_id
        self.target = target
        self.client_ipv4 = client_ipv4
        self.backend = backend
        self.session_port = backend.allocate_port(client_ipv4)
        self.closed = False
        self.raw_proto: Optional[RawUdpSessionTransport] = None
        self.raw_transport: Optional[asyncio.DatagramTransport] = None
        self._pending_raw_packets: List[bytes] = []
        self.packets_in = 0
        self.packets_out = 0
        self.streams_out = 0

        if not target.raw_udp:
            backend.register(self)

    async def start_raw_if_needed(self) -> None:
        if not self.target.raw_udp or self.closed:
            return
        try:
            loop = asyncio.get_running_loop()
            transport, proto = await loop.create_datagram_endpoint(
                lambda: RawUdpSessionTransport(self),
                remote_addr=(self.target.host, self.target.port),
            )
            if self.closed:
                transport.close()
                return
            self.raw_transport = transport  # type: ignore[assignment]
            self.raw_proto = proto  # type: ignore[assignment]
            if self._pending_raw_packets:
                pending = self._pending_raw_packets
                self._pending_raw_packets = []
                for pkt in pending:
                    self.raw_transport.sendto(pkt)
        except Exception as exc:
            print(
                f"[WT] Failed to open raw UDP socket to {self.target.host}:{self.target.port}: {exc}",
                flush=True,
            )
            self._pending_raw_packets.clear()

    def send_to_server(self, payload: bytes) -> None:
        if self.closed or not payload:
            return
        self.packets_in += 1
        if self.target.raw_udp:
            if self.raw_transport:
                self.raw_transport.sendto(payload)
            elif len(self._pending_raw_packets) < 16:
                self._pending_raw_packets.append(payload)
        else:
            self.backend.send_to_server(
                self.target, self.client_ipv4, self.session_port, payload
            )

    def send_to_browser(self, payload: bytes) -> None:
        if self.closed or not payload:
            return
        self.packets_out += 1
        self.protocol.send_session_payload(self.session_id, payload, self)

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        self._pending_raw_packets.clear()
        if self.target.raw_udp:
            if self.raw_transport:
                self.raw_transport.close()
                self.raw_transport = None
        else:
            self.backend.unregister(self)


class SidecarContext:
    def __init__(
        self,
        routes: Dict[str, RouteTarget],
        default_target: RouteTarget,
        backend: EnvelopeBackendTransport,
        cert_hash_b64: Optional[str],
        cert_not_after: Optional[datetime.datetime] = None,
        allowed_origins: Optional[List[str]] = None,
        allow_dynamic_proxy: bool = False,
        proxy_port_min: int = 27000,
        proxy_port_max: int = 30000,
        proxy_allow_private: bool = False,
        proxy_allow_remote_clients: bool = False,
        proxy_max_sessions_per_ip: int = 8,
        self_hosts: Optional[List[str]] = None,
        lan_cidrs: Optional[List[str]] = None,
    ):
        self.routes = routes
        self.default_target = default_target
        self.backend = backend
        self.cert_hash_b64 = cert_hash_b64
        self.cert_not_after = cert_not_after
        self.allowed_origins = allowed_origins or []
        self.allow_dynamic_proxy = allow_dynamic_proxy
        self.proxy_port_min = proxy_port_min
        self.proxy_port_max = proxy_port_max
        self.proxy_allow_private = proxy_allow_private
        self.proxy_allow_remote_clients = proxy_allow_remote_clients
        self.proxy_max_sessions_per_ip = max(1, proxy_max_sessions_per_ip)
        self.self_hosts = {h.strip().lower() for h in (self_hosts or []) if h and h.strip()}
        self.extra_lan_nets = parse_lan_cidrs(lan_cidrs)
        self.dynamic_sessions_by_ip: Dict[bytes, int] = {}

    def is_lan_client(self, peer_ip: str) -> bool:
        return is_lan_ip(peer_ip, self.extra_lan_nets)

    def is_lan_target(self, target: RouteTarget) -> bool:
        return is_lan_ip(target.host, self.extra_lan_nets)

    def dynamic_proxy_policy_label(self) -> str:
        if not self.allow_dynamic_proxy:
            return "off"
        return "all" if self.proxy_allow_remote_clients else "lan-only"

    def resolve_target(
        self, path: str, client_is_lan: bool = False
    ) -> Tuple[Optional[RouteTarget], Optional[Tuple[str, int]], int, str]:
        clean = path.split("?", 1)[0].rstrip("/")
        if clean in ("/jk", ""):
            if not client_is_lan and not self.is_lan_target(self.default_target) and not self.proxy_allow_remote_clients:
                return None, None, 403, "Remote clients may only connect to local/LAN servers"
            return self.default_target, None, 200, ""
        if clean.startswith("/jk/proxy/"):
            if not self.allow_dynamic_proxy:
                return None, None, 403, "Dynamic proxy disabled on this sidecar"
            rest = clean[len("/jk/proxy/") :]
            if "/" in rest:
                host_part, port_part = rest.rsplit("/", 1)
            elif ":" in rest and not rest.startswith("["):
                host_part, port_part = rest.rsplit(":", 1)
            else:
                return None, None, 400, "Invalid proxy path; expected /jk/proxy/<host>/<port>"
            try:
                port = int(port_part)
            except ValueError:
                return None, None, 400, f"Invalid proxy port: {port_part}"
            if port < self.proxy_port_min or port > self.proxy_port_max:
                return (
                    None,
                    None,
                    403,
                    f"Proxy port {port} outside allowed game port range ({self.proxy_port_min}-{self.proxy_port_max})",
                )
            host_clean = host_part.strip().lower()
            # Avoid hairpin NAT when client requests this gateway's own IP/DNS + a locally routed port.
            if host_clean in self.self_hosts and str(port) in self.routes:
                routed = self.routes[str(port)]
                if not client_is_lan and not self.is_lan_target(routed) and not self.proxy_allow_remote_clients:
                    return None, None, 403, "Remote clients may only connect to local/LAN servers"
                return routed, None, 200, ""
            # Forbid remote clients from proxying to remote servers (or probing arbitrary internal IPs/DNS).
            if not client_is_lan and not self.proxy_allow_remote_clients:
                return (
                    None,
                    None,
                    403,
                    "Remote clients may only connect to local/LAN servers; remote server proxying is restricted to LAN clients",
                )
            # Fast synchronous path for IP literals; hostnames resolve asynchronously.
            h_lit = host_part.strip()
            if h_lit.startswith("[") and h_lit.endswith("]"):
                h_lit = h_lit[1:-1]
            try:
                ip_obj = ipaddress.ip_address(h_lit)
                ok, reason = is_public_proxy_ip(ip_obj, allow_private=self.proxy_allow_private)
                if not ok:
                    return None, None, 403, reason
                if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped:
                    ip_obj = ip_obj.ipv4_mapped
                return RouteTarget(str(ip_obj), port, raw_udp=True, is_dynamic=True), None, 200, ""
            except ValueError:
                return None, (host_part.strip(), port), 200, ""
        if clean.startswith("/jk/"):
            key = clean[len("/jk/") :]
            if key in self.routes:
                routed = self.routes[key]
                if not client_is_lan and not self.is_lan_target(routed) and not self.proxy_allow_remote_clients:
                    return None, None, 403, "Remote clients may only connect to local/LAN servers"
                return routed, None, 200, ""
            return None, None, 404, "Unknown game route"
        return None, None, 404, "Unknown game route"


class OpenJKWebTransportProtocol(QuicConnectionProtocol):
    def __init__(self, *args, context: SidecarContext, **kwargs):
        super().__init__(*args, **kwargs)
        self.ctx = context
        self._h3: Optional[H3Connection] = None
        self._sessions: Dict[int, WebTransportSession] = {}
        self._uni_stream_buffers: Dict[int, bytearray] = {}

    def _get_peer_ip_str(self) -> str:
        """Return normalized peer IP string, or empty string if unavailable (fail-closed)."""
        try:
            paths = getattr(self._quic, "_network_paths", None)
            if paths and len(paths) > 0 and paths[0].addr:
                raw = str(paths[0].addr[0]).strip()
                ip_obj = ipaddress.ip_address(raw)
                if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped:
                    return str(ip_obj.ipv4_mapped)
                return str(ip_obj)
        except Exception:
            pass
        return ""

    def _get_peer_ipv4(self) -> bytes:
        peer_ip = self._get_peer_ip_str()
        if peer_ip:
            return peer_ip_to_ipv4_bytes(peer_ip)
        return b"\x7f\x00\x00\x01"

    def quic_event_received(self, event: QuicEvent) -> None:
        if isinstance(event, ConnectionTerminated):
            self._close_all_sessions()
            return

        if self._h3 is None:
            self._h3 = H3Connection(self._quic, enable_webtransport=True)

        for h3_event in self._h3.handle_event(event):
            self._handle_h3_event(h3_event)

    def _handle_h3_event(self, event) -> None:
        if isinstance(event, HeadersReceived):
            headers: Dict[bytes, bytes] = {}
            for k, v in event.headers:
                headers[k.lower()] = v
            method = headers.get(b":method", b"").decode("ascii", "ignore")
            protocol = headers.get(b":protocol", b"").decode("ascii", "ignore")
            path = headers.get(b":path", b"/").decode("utf-8", "ignore")
            origin = headers.get(b"origin", b"").decode("utf-8", "ignore")

            if method == "CONNECT" and protocol == "webtransport":
                self._accept_webtransport(event.stream_id, path, origin)
                return

            if method == "GET" and path.split("?", 1)[0] == "/health":
                body = json.dumps(
                    {
                        "ok": True,
                        "sessions": len(self.ctx.backend.sessions),
                        "dynamicSessions": sum(self.ctx.dynamic_sessions_by_ip.values()),
                        "routes": list(self.ctx.routes.keys()),
                        "dynamicProxy": self.ctx.allow_dynamic_proxy,
                        "dynamicProxyPolicy": self.ctx.dynamic_proxy_policy_label(),
                        "proxyPortRange": [self.ctx.proxy_port_min, self.ctx.proxy_port_max],
                    }
                ).encode("utf-8")
                self._send_http_response(event.stream_id, 200, "application/json", body)
                return

            if method == "GET" and path.split("?", 1)[0] == "/cert-hash" and self.ctx.cert_hash_b64:
                payload: Dict[str, object] = {"sha256_base64": self.ctx.cert_hash_b64}
                if self.ctx.cert_not_after is not None:
                    now = datetime.datetime.now(datetime.timezone.utc)
                    payload["not_after"] = self.ctx.cert_not_after.isoformat()
                    payload["remaining_seconds"] = max(0, int((self.ctx.cert_not_after - now).total_seconds()))
                body = json.dumps(payload).encode("utf-8")
                self._send_http_response(event.stream_id, 200, "application/json", body)
                return

            self._send_http_response(event.stream_id, 404, "text/plain", b"Not Found")

        elif isinstance(event, DataReceived):
            if event.stream_ended and event.stream_id in self._sessions:
                sess = self._sessions.pop(event.stream_id)
                self._release_session_slot(sess)
                ip_str = socket.inet_ntoa(sess.client_ipv4)
                print(
                    f"[WT] Session {event.stream_id} ended: {ip_str}:{sess.session_port} "
                    f"(in={sess.packets_in}, out={sess.packets_out}, streams_out={sess.streams_out})",
                    flush=True,
                )
                sess.close()

        elif isinstance(event, DatagramReceived):
            session = self._sessions.get(event.stream_id)
            if session:
                session.send_to_server(event.data)

        elif isinstance(event, WebTransportStreamDataReceived):
            session = self._sessions.get(event.session_id)
            if not session:
                return
            buf = self._uni_stream_buffers.setdefault(event.stream_id, bytearray())
            if len(buf) + len(event.data) <= 65536:
                buf.extend(event.data)
            if event.stream_ended:
                payload = bytes(self._uni_stream_buffers.pop(event.stream_id, b""))
                if payload:
                    session.send_to_server(payload)

    def _send_http_response(
        self, stream_id: int, status: int, content_type: str, body: bytes
    ) -> None:
        if not self._h3:
            return
        self._h3.send_headers(
            stream_id=stream_id,
            headers=[
                (b":status", str(status).encode("ascii")),
                (b"content-type", content_type.encode("ascii")),
                (b"access-control-allow-origin", b"*"),
                (b"content-length", str(len(body)).encode("ascii")),
            ],
            end_stream=(len(body) == 0),
        )
        if body:
            self._h3.send_data(stream_id=stream_id, data=body, end_stream=True)
        self.transmit()

    def _release_session_slot(self, sess: WebTransportSession) -> None:
        if sess.target.is_dynamic:
            cnt = self.ctx.dynamic_sessions_by_ip.get(sess.client_ipv4, 0)
            if cnt <= 1:
                self.ctx.dynamic_sessions_by_ip.pop(sess.client_ipv4, None)
            else:
                self.ctx.dynamic_sessions_by_ip[sess.client_ipv4] = cnt - 1

    def _finish_accept_webtransport(self, stream_id: int, path: str, target: RouteTarget) -> None:
        if not self._h3:
            return
        peer_ip = self._get_peer_ip_str()
        client_is_lan = self.ctx.is_lan_client(peer_ip)
        target_is_lan = self.ctx.is_lan_target(target)
        if not client_is_lan and not target_is_lan and not self.ctx.proxy_allow_remote_clients:
            print(
                f"[WT] Rejected remote->remote session: client={peer_ip or 'unknown'} -> "
                f"{target.host}:{target.port} path={path}",
                flush=True,
            )
            self._send_http_response(
                stream_id,
                403,
                "text/plain",
                b"Remote clients may only connect to local/LAN servers",
            )
            return

        client_ipv4 = self._get_peer_ipv4()
        if target.is_dynamic:
            cur_cnt = self.ctx.dynamic_sessions_by_ip.get(client_ipv4, 0)
            if cur_cnt >= self.ctx.proxy_max_sessions_per_ip:
                self._send_http_response(
                    stream_id, 429, "text/plain", b"Too many active proxy sessions for this IP"
                )
                return
            self.ctx.dynamic_sessions_by_ip[client_ipv4] = cur_cnt + 1

        session = WebTransportSession(
            protocol=self,
            session_id=stream_id,
            target=target,
            client_ipv4=client_ipv4,
            backend=self.ctx.backend,
        )
        self._sessions[stream_id] = session
        if target.raw_udp:
            asyncio.ensure_future(session.start_raw_if_needed())

        ip_str = peer_ip or socket.inet_ntoa(client_ipv4)
        mode_tag = "dynamic-proxy" if target.is_dynamic else ("raw-udp" if target.raw_udp else "jkwt-envelope")
        print(
            f"[WT] Session {stream_id} connected: {ip_str}:{session.session_port} -> "
            f"{target.host}:{target.port} ({mode_tag}) path={path}",
            flush=True,
        )
        self._h3.send_headers(
            stream_id=stream_id,
            headers=[(b":status", b"200")],
            end_stream=False,
        )
        self.transmit()

    async def _accept_webtransport_hostname(self, stream_id: int, path: str, host: str, port: int) -> None:
        resolved_ip, err = await resolve_and_validate_proxy_host_async(
            host, port, allow_private=self.ctx.proxy_allow_private
        )
        if not self._h3:
            return
        if not resolved_ip:
            self._send_http_response(stream_id, 403, "text/plain", (err or "Target host not allowed").encode("utf-8"))
            return
        if resolved_ip.lower() in self.ctx.self_hosts and str(port) in self.ctx.routes:
            target = self.ctx.routes[str(port)]
        else:
            target = RouteTarget(resolved_ip, port, raw_udp=True, is_dynamic=True)
        self._finish_accept_webtransport(stream_id, path, target)

    def _accept_webtransport(self, stream_id: int, path: str, origin: str) -> None:
        if not self._h3:
            return
        if self.ctx.allowed_origins and origin not in self.ctx.allowed_origins:
            self._send_http_response(stream_id, 403, "text/plain", b"Origin not allowed")
            return

        peer_ip = self._get_peer_ip_str()
        client_is_lan = self.ctx.is_lan_client(peer_ip)
        target, async_host_port, err_status, err_msg = self.ctx.resolve_target(
            path, client_is_lan=client_is_lan
        )
        if async_host_port is not None:
            host, port = async_host_port
            asyncio.ensure_future(self._accept_webtransport_hostname(stream_id, path, host, port))
            return
        if not target:
            if err_status == 403:
                print(
                    f"[WT] Rejected session: client={peer_ip or 'unknown'} path={path} reason={err_msg}",
                    flush=True,
                )
            self._send_http_response(stream_id, err_status, "text/plain", err_msg.encode("utf-8"))
            return

        self._finish_accept_webtransport(stream_id, path, target)

    def send_session_payload(
        self, session_id: int, payload: bytes, session: WebTransportSession
    ) -> None:
        if not self._h3:
            return
        try:
            cap = self._h3.get_datagram_capacity(session_id)
            if cap is not None and len(payload) <= cap:
                self._h3.send_datagram(session_id, payload)
            else:
                # Oversized packet (e.g., 1300-byte gamestate fragment or large OOB status):
                # deliver cleanly over a WebTransport unidirectional stream.
                uni_id = self._h3.create_webtransport_stream(
                    session_id, is_unidirectional=True
                )
                self._quic.send_stream_data(uni_id, payload, end_stream=True)
                session.streams_out += 1
            self.transmit()
        except DatagramCapacityError:
            try:
                uni_id = self._h3.create_webtransport_stream(
                    session_id, is_unidirectional=True
                )
                self._quic.send_stream_data(uni_id, payload, end_stream=True)
                session.streams_out += 1
                self.transmit()
            except Exception:
                pass
        except Exception:
            pass

    def _close_all_sessions(self) -> None:
        for sid, sess in list(self._sessions.items()):
            self._release_session_slot(sess)
            ip_str = socket.inet_ntoa(sess.client_ipv4)
            print(
                f"[WT] Session {sid} closed: {ip_str}:{sess.session_port} "
                f"(in={sess.packets_in}, out={sess.packets_out}, streams_out={sess.streams_out})",
                flush=True,
            )
            sess.close()
        self._sessions.clear()
        self._uni_stream_buffers.clear()


async def watch_cert_reload(
    config: QuicConfiguration, cert_path: str, key_path: str, interval: float = 30.0
) -> None:
    """Hot-reload Let's Encrypt cert/key when nginx/certbot renews them on disk."""
    def _stat_sig(p: str) -> Tuple[int, float, str]:
        st = os.stat(p)
        return (st.st_ino, st.st_mtime, os.path.realpath(p))

    last_sig = (_stat_sig(cert_path), _stat_sig(key_path))
    while True:
        await asyncio.sleep(interval)
        try:
            sig = (_stat_sig(cert_path), _stat_sig(key_path))
            if sig != last_sig:
                config.load_cert_chain(cert_path, key_path)
                last_sig = sig
                print(f"[WT] Hot-reloaded TLS certificate from {cert_path}", flush=True)
        except Exception as exc:
            print(f"[WT] Certificate reload warning: {exc}", flush=True)


async def watch_self_signed_rotation(
    config: QuicConfiguration,
    ctx: SidecarContext,
    cert_path: str,
    key_path: str,
    hash_path: str,
    extra_ips: List[str],
    extra_dns: List[str],
    cert_days: float,
    rotate_before_days: float,
    check_interval: float,
    rotate_event: asyncio.Event,
) -> None:
    """Automatically rotate self-signed ECDSA certs well before the 14-day browser cap."""
    while True:
        forced = False
        try:
            await asyncio.wait_for(rotate_event.wait(), timeout=max(5.0, check_interval))
            rotate_event.clear()
            forced = True
        except asyncio.TimeoutError:
            forced = False

        try:
            _, _, digest, not_after, regenerated = ensure_self_signed_ecdsa_cert(
                cert_path,
                key_path,
                hash_path,
                extra_ips=extra_ips,
                extra_dns=extra_dns,
                cert_days=cert_days,
                rotate_before_days=rotate_before_days,
                force_regenerate=forced,
            )
            if regenerated:
                config.load_cert_chain(cert_path, key_path)
                new_b64 = base64.b64encode(digest).decode("ascii")
                ctx.cert_hash_b64 = new_b64
                ctx.cert_not_after = not_after
                reason = "SIGHUP" if forced else "scheduled"
                print(
                    f"[WT] Rotated self-signed ECDSA cert ({reason}); "
                    f"new SHA-256: {new_b64} (valid until {not_after.isoformat()})",
                    flush=True,
                )
        except Exception as exc:
            print(f"[WT] Self-signed cert rotation warning: {exc}", flush=True)


def parse_route_spec(spec: str) -> Tuple[str, RouteTarget]:
    """Parse `<key>=[raw:]<host>:<port>` (e.g. `29070=127.0.0.1:29071`)."""
    if "=" not in spec:
        raise ValueError(f"Invalid --route '{spec}', expected key=host:port")
    key, rhs = spec.split("=", 1)
    raw = False
    if rhs.startswith("raw:"):
        raw = True
        rhs = rhs[4:]
    host, port_s = rhs.rsplit(":", 1)
    return key.strip(), RouteTarget(host.strip(), int(port_s), raw_udp=raw)


async def run_sidecar(args: argparse.Namespace) -> None:
    cert_hash_b64: Optional[str] = None
    cert_not_after: Optional[datetime.datetime] = None
    san_ips = list(args.san_ip or [])
    if args.host:
        try:
            h_ip = ipaddress.ip_address(args.host.strip())
            if not h_ip.is_unspecified:
                san_ips.append(str(h_ip))
        except ValueError:
            pass
    san_dns = list(args.san_dns or [])

    if args.cert and args.key:
        cert_path = args.cert
        key_path = args.key
        print(f"[WT] Using TLS certificate: {cert_path}", flush=True)
    else:
        cert_path, key_path, digest, cert_not_after, _ = ensure_self_signed_ecdsa_cert(
            args.dev_cert,
            args.dev_key,
            args.dev_hash_file,
            extra_ips=san_ips,
            extra_dns=san_dns,
            cert_days=args.cert_days,
            rotate_before_days=args.rotate_before_days,
        )
        cert_hash_b64 = base64.b64encode(digest).decode("ascii")
        print(
            f"[WT] Using auto-generated {args.cert_days:g}-day ECDSA cert: {cert_path}\n"
            f"[WT] SHA-256 hash (base64): {cert_hash_b64} (valid until {cert_not_after.isoformat()}; "
            f"auto-rotates when < {args.rotate_before_days:g}d remain)",
            flush=True,
        )

    config = QuicConfiguration(
        alpn_protocols=H3_ALPN,
        is_client=False,
        max_datagram_frame_size=65536,
        idle_timeout=60.0,
    )
    config.load_cert_chain(cert_path, key_path)

    routes: Dict[str, RouteTarget] = {}
    for r in args.route or []:
        k, tgt = parse_route_spec(r)
        routes[k] = tgt

    def_raw = False
    def_str = args.default_target
    if def_str.startswith("raw:"):
        def_raw = True
        def_str = def_str[4:]
    def_host, def_port_s = def_str.rsplit(":", 1)
    default_target = RouteTarget(def_host, int(def_port_s), raw_udp=def_raw)
    if "29070" not in routes:
        routes["29070"] = default_target

    loop = asyncio.get_running_loop()
    _, backend = await loop.create_datagram_endpoint(
        EnvelopeBackendTransport,
        local_addr=("127.0.0.1", 0),
    )

    ctx = SidecarContext(
        routes=routes,
        default_target=default_target,
        backend=backend,  # type: ignore[arg-type]
        cert_hash_b64=cert_hash_b64,
        cert_not_after=cert_not_after,
        allowed_origins=args.allow_origin or [],
        allow_dynamic_proxy=bool(args.allow_dynamic_proxy),
        proxy_port_min=int(args.proxy_port_min),
        proxy_port_max=int(args.proxy_port_max),
        proxy_allow_private=bool(args.proxy_allow_private),
        proxy_allow_remote_clients=bool(args.proxy_allow_remote_clients),
        proxy_max_sessions_per_ip=int(args.proxy_max_sessions_per_ip),
        self_hosts=list(san_ips) + list(san_dns),
        lan_cidrs=args.lan_cidr or [],
    )

    server = await serve(
        args.host,
        args.port,
        configuration=config,
        create_protocol=lambda *a, **kw: OpenJKWebTransportProtocol(*a, context=ctx, **kw),
    )

    reload_task = None
    rotate_event = asyncio.Event()
    if args.cert and args.key:
        reload_task = asyncio.create_task(watch_cert_reload(config, cert_path, key_path))
    else:
        try:
            loop.add_signal_handler(signal.SIGHUP, rotate_event.set)
        except (NotImplementedError, RuntimeError):
            pass
        reload_task = asyncio.create_task(
            watch_self_signed_rotation(
                config=config,
                ctx=ctx,
                cert_path=cert_path,
                key_path=key_path,
                hash_path=args.dev_hash_file,
                extra_ips=san_ips,
                extra_dns=san_dns,
                cert_days=args.cert_days,
                rotate_before_days=args.rotate_before_days,
                check_interval=args.rotate_check_interval,
                rotate_event=rotate_event,
            )
        )

    print(
        f"[WT] OpenJK WebTransport sidecar listening on https://{args.host}:{args.port}/jk/29070 "
        f"(default -> {default_target.host}:{default_target.port}, "
        f"dynamic_proxy={ctx.dynamic_proxy_policy_label()} [{ctx.proxy_port_min}-{ctx.proxy_port_max}])",
        flush=True,
    )

    try:
        await asyncio.Future()
    except asyncio.CancelledError:
        pass
    finally:
        if reload_task:
            reload_task.cancel()
        server.close()
        if backend.transport:
            backend.transport.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="OpenJK WebTransport Sidecar")
    parser.add_argument("--host", default="127.0.0.1", help="QUIC/UDP bind host (default: 127.0.0.1; use 0.0.0.0 on remote servers)")
    parser.add_argument("--port", type=int, default=4433, help="QUIC/UDP bind port (default: 4433; use 443 or 29071 in prod)")
    parser.add_argument("--cert", default="", help="Optional CA-signed TLS fullchain.pem (e.g. Let's Encrypt)")
    parser.add_argument("--key", default="", help="Optional CA-signed TLS privkey.pem (e.g. Let's Encrypt)")
    parser.add_argument("--dev-cert", default=DEFAULT_DEV_CERT, help="Self-signed ECDSA cert path")
    parser.add_argument("--dev-key", default=DEFAULT_DEV_KEY, help="Self-signed ECDSA key path")
    parser.add_argument("--dev-hash-file", default=DEFAULT_DEV_HASH, help="Where to write self-signed cert SHA-256 JSON")
    parser.add_argument("--cert-days", type=float, default=13.0, help="Self-signed cert validity in days (max 13.8 for WebTransport)")
    parser.add_argument("--rotate-before-days", type=float, default=5.0, help="Auto-rotate self-signed cert when < N days remain")
    parser.add_argument("--rotate-check-interval", type=float, default=1800.0, help="Rotation check interval in seconds (SIGHUP rotates immediately)")
    parser.add_argument("--san-ip", action="append", help="Extra IP SAN for self-signed cert (repeatable)")
    parser.add_argument("--san-dns", action="append", help="Extra DNS SAN for self-signed cert (repeatable)")
    parser.add_argument(
        "--default-target",
        default="127.0.0.1:29071",
        help="Default openjkded wtProxy loopback target (host:port, or raw:host:port)",
    )
    parser.add_argument(
        "--route",
        action="append",
        help="Named route mapping <name>=<host>:<port> (repeatable, e.g. 29070=127.0.0.1:29071)",
    )
    parser.add_argument(
        "--allow-origin",
        action="append",
        help="Optional allowed browser Origin header (repeatable; empty allows any)",
    )
    parser.add_argument(
        "--allow-dynamic-proxy",
        action="store_true",
        help="Allow /jk/proxy/<host>/<port> dynamic raw UDP proxying to remote JKA servers (LAN clients only by default)",
    )
    parser.add_argument(
        "--proxy-allow-remote-clients",
        action="store_true",
        help="Allow remote (non-LAN) clients to proxy to remote servers (default: forbidden; LAN clients only)",
    )
    parser.add_argument(
        "--lan-cidr",
        action="append",
        help="Additional CIDR range to treat as LAN/trusted (repeatable, e.g. 100.64.0.0/10 for Tailscale)",
    )
    parser.add_argument(
        "--proxy-port-min",
        type=int,
        default=27000,
        help="Minimum allowed UDP destination port for dynamic proxy (default: 27000)",
    )
    parser.add_argument(
        "--proxy-port-max",
        type=int,
        default=30000,
        help="Maximum allowed UDP destination port for dynamic proxy (default: 30000)",
    )
    parser.add_argument(
        "--proxy-allow-private",
        action="store_true",
        help="Allow private/loopback targets in dynamic proxy (default: public IPs only)",
    )
    parser.add_argument(
        "--proxy-max-sessions-per-ip",
        type=int,
        default=8,
        help="Maximum concurrent dynamic proxy sessions per client IP (default: 8)",
    )
    args = parser.parse_args()
    try:
        asyncio.run(run_sidecar(args))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
