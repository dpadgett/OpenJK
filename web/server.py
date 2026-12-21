#!/usr/bin/env python3
import argparse
import concurrent.futures
import http.client
import ipaddress
import json
import os
import re
import socket
import ssl
import struct
import sys
import threading
import time
import urllib.parse
import uuid
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Dict, List, Optional, Tuple

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

try:
    from wt_probe import ProbeError, WebTransportProber
except Exception as _wt_probe_exc:
    ProbeError = Exception  # type: ignore[misc,assignment]
    WebTransportProber = None  # type: ignore[misc,assignment]
    _WT_PROBE_IMPORT_ERROR = str(_wt_probe_exc)
else:
    _WT_PROBE_IMPORT_ERROR = ""

DEFAULT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DEFAULT_WEB_DIR = os.path.join(DEFAULT_ROOT, "web")
DEFAULT_PK3_DIRS = ["/home/jkashared", "/home/dan/refresh/base", "/home/dan/.local/share/openjk/base"]
DEFAULT_DEMO_DIRS = ["/home/dan/DemoTools/DemoChanger", "/home/dan/.local/share/openjk/base/demos"]
CORE_PK3_NAMES = ["assets0.pk3", "assets1.pk3", "assets2.pk3", "assets3.pk3", "ctf_kejim.pk3"]
OPTIONAL_MOD_PK3_NAMES = ["newmod.pk3", "assetsNewmod.pk3"]
NEWMOD_INIT_NAMES = {"newmod.pk3", "assetsnewmod.pk3"}

_RFC1918_NETS = (
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
)
_DOCKER_BRIDGE_NET = ipaddress.ip_network("172.16.0.0/12")


def _parse_ip_addr(raw: str):
    s = (raw or "").strip()
    if not s:
        return None
    if s.startswith("[") and s.endswith("]"):
        s = s[1:-1]
    try:
        ip_obj = ipaddress.ip_address(s)
    except ValueError:
        return None
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped:
        return ip_obj.ipv4_mapped
    return ip_obj


def _is_rfc1918_ipv4(ip_obj) -> bool:
    return isinstance(ip_obj, ipaddress.IPv4Address) and any(ip_obj in net for net in _RFC1918_NETS)


def _is_local_or_lan_host(raw_host: str) -> bool:
    h = (raw_host or "").strip().lower()
    if not h:
        return False
    if h.startswith("[") and h.endswith("]"):
        h = h[1:-1]
    if h in ("localhost", "127.0.0.1", "::1") or h.endswith(".local"):
        return True
    ip_obj = _parse_ip_addr(h)
    if ip_obj is None:
        return False
    return bool(ip_obj.is_loopback or _is_rfc1918_ipv4(ip_obj))


def _format_wt_url(host: str, wt_port: int, game_port: int) -> str:
    h = (host or "").strip()
    host_fmt = f"[{h}]" if (":" in h and not h.startswith("[")) else h
    return f"https://{host_fmt}:{int(wt_port)}/jk/{int(game_port)}"


def _is_trusted_reverse_proxy(ip_obj) -> bool:
    if ip_obj is None:
        return False
    if ip_obj.is_loopback:
        return True
    return isinstance(ip_obj, ipaddress.IPv4Address) and (ip_obj in _DOCKER_BRIDGE_NET)


def _replace_url_host(url: str, new_host: str) -> str:
    parsed = urllib.parse.urlsplit(url)
    port = parsed.port
    host_fmt = f"[{new_host}]" if (":" in new_host and not new_host.startswith("[")) else new_host
    netloc = f"{host_fmt}:{port}" if port is not None else host_fmt
    return urllib.parse.urlunsplit((parsed.scheme, netloc, parsed.path, parsed.query, parsed.fragment))


def _derive_wt_lan_config(
    wt_url: str, explicit_wt_lan_url: str = "", extra_allow: Optional[List[str]] = None
) -> Tuple[str, Optional[ipaddress.IPv4Network]]:
    """Derive a safe RFC1918 LAN WebTransport URL + /24 match subnet for hairpin bypass."""
    explicit = (explicit_wt_lan_url or "").strip()
    if explicit:
        parsed = urllib.parse.urlsplit(explicit)
        host_ip = _parse_ip_addr(parsed.hostname or "")
        if _is_rfc1918_ipv4(host_ip):
            return explicit, ipaddress.ip_network(f"{host_ip}/24", strict=False)
        return "", None

    if not wt_url:
        return "", None
    base_parsed = urllib.parse.urlsplit(wt_url)
    base_host = (base_parsed.hostname or "").strip().lower()
    if not base_host or base_host == "localhost":
        return "", None
    base_ip = _parse_ip_addr(base_host)
    if base_ip is not None and (base_ip.is_loopback or _is_rfc1918_ipv4(base_ip)):
        return "", None

    for candidate in extra_allow or ():
        cand_ip = _parse_ip_addr(candidate)
        if _is_rfc1918_ipv4(cand_ip):
            lan_url = _replace_url_host(wt_url, str(cand_ip))
            lan_net = ipaddress.ip_network(f"{cand_ip}/24", strict=False)
            return lan_url, lan_net
    return "", None


class MetricsStore:
    def __init__(self):
        self._lock = threading.Lock()
        self.reset()

    def reset(self):
        with self._lock:
            self.pk3_bytes_transferred = 0
            self.total_range_requests = 0
            self.per_archive_bytes = {}
            self.per_archive_requests = {}
            self.full_pk3_downloads = 0
            self.demo_requests = 0
            self.demo_bytes_transferred = 0

    def record_pk3_range(self, name: str, num_bytes: int):
        with self._lock:
            self.pk3_bytes_transferred += num_bytes
            self.total_range_requests += 1
            self.per_archive_bytes[name] = self.per_archive_bytes.get(name, 0) + num_bytes
            self.per_archive_requests[name] = self.per_archive_requests.get(name, 0) + 1

    def record_pk3_full(self, name: str, num_bytes: int):
        with self._lock:
            self.pk3_bytes_transferred += num_bytes
            self.full_pk3_downloads += 1
            self.per_archive_bytes[name] = self.per_archive_bytes.get(name, 0) + num_bytes

    def record_demo(self, num_bytes: int):
        with self._lock:
            self.demo_requests += 1
            self.demo_bytes_transferred += num_bytes

    def snapshot(self) -> dict:
        with self._lock:
            return {
                "pk3BytesTransferred": self.pk3_bytes_transferred,
                "totalRangeRequests": self.total_range_requests,
                "pk3RangeRequests": self.total_range_requests,
                "perArchiveBytes": dict(self.per_archive_bytes),
                "perFileBytes": dict(self.per_archive_bytes),
                "perArchiveRequests": dict(self.per_archive_requests),
                "perFileRangeRequests": dict(self.per_archive_requests),
                "fullPk3Downloads": self.full_pk3_downloads,
                "pk3FullRequests": self.full_pk3_downloads,
                "demoRequests": self.demo_requests,
                "demoBytesTransferred": self.demo_bytes_transferred,
            }


BASE_INIT_NAMES = {"assets0.pk3", "assets1.pk3", "assets2.pk3", "assets3.pk3"}
DEFAULT_FASTDL_FALLBACK = "http://pug.jactf.com/mapdl.php/"
MAX_PK3_DOWNLOAD_BYTES = 150 * 1024 * 1024
PK3_FETCH_TIMEOUT_SECONDS = 20.0
PK3_FETCH_MAX_REDIRECTS = 5
CGNAT_NET = ipaddress.ip_network("100.64.0.0/10")
SAFE_PK3_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,120}\.pk3$", re.IGNORECASE)


def _md4_lshift(x: int, s: int) -> int:
    x &= 0xFFFFFFFF
    return ((x << s) | (x >> (32 - s))) & 0xFFFFFFFF


def _mdfour64(M: tuple, A: int, B: int, C: int, D: int) -> tuple:
    AA, BB, CC, DD = A, B, C, D
    for a_idx, b_idx, c_idx, d_idx, k, s in (
        (0, 1, 2, 3, 0, 3), (3, 0, 1, 2, 1, 7), (2, 3, 0, 1, 2, 11), (1, 2, 3, 0, 3, 19),
        (0, 1, 2, 3, 4, 3), (3, 0, 1, 2, 5, 7), (2, 3, 0, 1, 6, 11), (1, 2, 3, 0, 7, 19),
        (0, 1, 2, 3, 8, 3), (3, 0, 1, 2, 9, 7), (2, 3, 0, 1, 10, 11), (1, 2, 3, 0, 11, 19),
        (0, 1, 2, 3, 12, 3), (3, 0, 1, 2, 13, 7), (2, 3, 0, 1, 14, 11), (1, 2, 3, 0, 15, 19),
    ):
        st = [A, B, C, D]
        f_val = ((st[b_idx] & st[c_idx]) | ((~st[b_idx] & 0xFFFFFFFF) & st[d_idx])) & 0xFFFFFFFF
        st[a_idx] = _md4_lshift((st[a_idx] + f_val + M[k]) & 0xFFFFFFFF, s)
        A, B, C, D = st

    for a_idx, b_idx, c_idx, d_idx, k, s in (
        (0, 1, 2, 3, 0, 3), (3, 0, 1, 2, 4, 5), (2, 3, 0, 1, 8, 9), (1, 2, 3, 0, 12, 13),
        (0, 1, 2, 3, 1, 3), (3, 0, 1, 2, 5, 5), (2, 3, 0, 1, 9, 9), (1, 2, 3, 0, 13, 13),
        (0, 1, 2, 3, 2, 3), (3, 0, 1, 2, 6, 5), (2, 3, 0, 1, 10, 9), (1, 2, 3, 0, 14, 13),
        (0, 1, 2, 3, 3, 3), (3, 0, 1, 2, 7, 5), (2, 3, 0, 1, 11, 9), (1, 2, 3, 0, 15, 13),
    ):
        st = [A, B, C, D]
        g_val = ((st[b_idx] & st[c_idx]) | (st[b_idx] & st[d_idx]) | (st[c_idx] & st[d_idx])) & 0xFFFFFFFF
        st[a_idx] = _md4_lshift((st[a_idx] + g_val + M[k] + 0x5A827999) & 0xFFFFFFFF, s)
        A, B, C, D = st

    for a_idx, b_idx, c_idx, d_idx, k, s in (
        (0, 1, 2, 3, 0, 3), (3, 0, 1, 2, 8, 9), (2, 3, 0, 1, 4, 11), (1, 2, 3, 0, 12, 15),
        (0, 1, 2, 3, 2, 3), (3, 0, 1, 2, 10, 9), (2, 3, 0, 1, 6, 11), (1, 2, 3, 0, 14, 15),
        (0, 1, 2, 3, 1, 3), (3, 0, 1, 2, 9, 9), (2, 3, 0, 1, 5, 11), (1, 2, 3, 0, 13, 15),
        (0, 1, 2, 3, 3, 3), (3, 0, 1, 2, 11, 9), (2, 3, 0, 1, 7, 11), (1, 2, 3, 0, 15, 15),
    ):
        st = [A, B, C, D]
        h_val = (st[b_idx] ^ st[c_idx] ^ st[d_idx]) & 0xFFFFFFFF
        st[a_idx] = _md4_lshift((st[a_idx] + h_val + M[k] + 0x6ED9EBA1) & 0xFFFFFFFF, s)
        A, B, C, D = st

    return (
        (A + AA) & 0xFFFFFFFF,
        (B + BB) & 0xFFFFFFFF,
        (C + CC) & 0xFFFFFFFF,
        (D + DD) & 0xFFFFFFFF,
    )


def com_block_checksum(buffer: bytes) -> int:
    """Exact Python implementation of OpenJK Com_BlockChecksum (signed 32-bit int)."""
    A, B, C, D = 0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476
    total_n = 0
    n = len(buffer)
    offset = 0

    def mdfour_tail(tail_bytes: bytes, tail_len: int) -> None:
        nonlocal A, B, C, D, total_n
        total_n = (total_n + tail_len) & 0xFFFFFFFF
        b = (total_n * 8) & 0xFFFFFFFF
        buf = bytearray(128)
        if tail_len:
            buf[:tail_len] = tail_bytes[:tail_len]
        buf[tail_len] = 0x80
        if tail_len <= 55:
            struct.pack_into("<I", buf, 56, b)
            A, B, C, D = _mdfour64(struct.unpack_from("<16I", buf, 0), A, B, C, D)
        else:
            struct.pack_into("<I", buf, 120, b)
            A, B, C, D = _mdfour64(struct.unpack_from("<16I", buf, 0), A, B, C, D)
            A, B, C, D = _mdfour64(struct.unpack_from("<16I", buf, 64), A, B, C, D)

    if n == 0:
        mdfour_tail(b"", 0)
    while n >= 64:
        A, B, C, D = _mdfour64(struct.unpack_from("<16I", buffer, offset), A, B, C, D)
        offset += 64
        n -= 64
        total_n = (total_n + 64) & 0xFFFFFFFF
    mdfour_tail(buffer[offset : offset + n], n)

    val_u32 = (A ^ B ^ C ^ D) & 0xFFFFFFFF
    return struct.unpack("<i", struct.pack("<I", val_u32))[0]


def extract_canonical_basename(filename: str) -> str:
    return re.sub(r"\.(?:dis_)?pk_?3?.*$", "", filename, flags=re.IGNORECASE).lower()


def inspect_pk3_central_dir(filepath: str, display_name: Optional[str] = None) -> dict:
    real_path = os.path.realpath(filepath)
    size = os.path.getsize(real_path)
    tail_len = min(size, 65558)
    with open(real_path, "rb") as f:
        f.seek(size - tail_len)
        tail = f.read(tail_len)
    idx = tail.rfind(b"PK\x05\x06")
    if idx != -1 and idx + 22 <= len(tail):
        _, _, _, _, entries, cd_size_hdr, cd_offset_hdr, _ = struct.unpack(
            "<4sHHHHIIH", tail[idx : idx + 22]
        )
        eocd_offset = (size - tail_len) + idx
        cd_offset = cd_offset_hdr
        cd_size = cd_size_hdr
    else:
        entries = 0
        eocd_offset = max(0, size - 22)
        cd_offset = max(0, size - tail_len)
        cd_size = size - cd_offset

    checksum = 0
    maps = []
    try:
        with zipfile.ZipFile(real_path, "r") as zf:
            infos = zf.infolist()
            entries = len(infos)
            crcs = [info.CRC & 0xFFFFFFFF for info in infos if info.file_size > 0]
            crc_buf = struct.pack(f"<{len(crcs)}I", *crcs) if crcs else b""
            checksum = com_block_checksum(crc_buf)
            maps_seen = set()
            for info in infos:
                norm_name = info.filename.replace("\\", "/").lower()
                if norm_name.startswith("maps/") and norm_name.endswith(".bsp") and info.file_size > 0:
                    rel_map = norm_name[len("maps/") : -len(".bsp")]
                    if rel_map and rel_map not in maps_seen:
                        maps_seen.add(rel_map)
                        maps.append(rel_map)
                    leaf_map = rel_map.split("/")[-1]
                    if leaf_map and leaf_map not in maps_seen:
                        maps_seen.add(leaf_map)
                        maps.append(leaf_map)
    except Exception:
        pass

    name = display_name or os.path.basename(filepath)
    return {
        "name": name,
        "basename": extract_canonical_basename(name),
        "checksum": int(checksum),
        "size": int(size),
        "entries": int(entries),
        "cd_offset": int(cd_offset),
        "cd_size": int(cd_size),
        "tail_size": int(size - cd_offset),
        "eocd_offset": int(eocd_offset),
        "base_init": name.lower() in BASE_INIT_NAMES,
        "maps": maps,
    }


def resolve_pk3_path(name: str, pk3_dirs: list) -> str:
    lower = name.lower()
    for d in pk3_dirs:
        if not d or not os.path.isdir(d):
            continue
        candidate = os.path.join(d, name)
        if os.path.isfile(candidate):
            return os.path.realpath(candidate)
    for d in pk3_dirs:
        if not d or not os.path.isdir(d):
            continue
        try:
            for fname in os.listdir(d):
                if fname.lower() == lower:
                    candidate = os.path.join(d, fname)
                    if os.path.isfile(candidate):
                        return os.path.realpath(candidate)
        except OSError:
            continue
    return ""


def resolve_demo_path(name: str, demo_dirs: list) -> str:
    for d in demo_dirs:
        candidate = os.path.join(d, name)
        if os.path.isfile(candidate):
            return os.path.realpath(candidate)
        if not name.lower().endswith(".dm_26"):
            candidate_ext = os.path.join(d, name + ".dm_26")
            if os.path.isfile(candidate_ext):
                return os.path.realpath(candidate_ext)
    return ""


def build_newmod_pk3_entries(newmod_pk3_dirs: list) -> list:
    entries = []
    seen = set()
    for name in OPTIONAL_MOD_PK3_NAMES:
        lower = name.lower()
        if lower in seen:
            continue
        resolved = resolve_pk3_path(name, newmod_pk3_dirs)
        if resolved and os.path.isfile(resolved):
            seen.add(lower)
            info = inspect_pk3_central_dir(resolved, display_name=name)
            info["base_init"] = True
            entries.append(info)
    return entries


def build_manifest(pk3_dirs: list, demo_dirs: list) -> dict:
    pk3s = []
    seen_pk3s = set()
    for name in CORE_PK3_NAMES:
        resolved = resolve_pk3_path(name, pk3_dirs)
        if resolved and os.path.isfile(resolved):
            seen_pk3s.add(name.lower())
            info = inspect_pk3_central_dir(resolved, display_name=name)
            pk3s.append(info)
    default_norm = {os.path.realpath(p) for p in DEFAULT_PK3_DIRS if os.path.exists(p)}
    for d in pk3_dirs:
        if d and os.path.isdir(d) and os.path.realpath(d) not in default_norm:
            for fname in sorted(os.listdir(d)):
                fl = fname.lower()
                if fl in NEWMOD_INIT_NAMES:
                    continue
                if fl.endswith(".pk3") and not fname.startswith(".") and fl not in seen_pk3s:
                    full = os.path.realpath(os.path.join(d, fname))
                    if os.path.isfile(full):
                        seen_pk3s.add(fl)
                        info = inspect_pk3_central_dir(full, display_name=fname)
                        pk3s.append(info)

    demos_seen = set()
    demos = []
    for d in demo_dirs:
        if os.path.isdir(d):
            for fname in sorted(os.listdir(d)):
                if fname.lower().endswith(".dm_26") and fname not in demos_seen:
                    full = os.path.realpath(os.path.join(d, fname))
                    if os.path.isfile(full):
                        demos_seen.add(fname)
                        demos.append(
                            {
                                "name": fname,
                                "size": os.path.getsize(full),
                                "url": f"/demos/{fname}",
                            }
                        )
    return {"pk3s": pk3s, "demos": demos}


WASM_PK3_CHUNK_SIZE = 262144
MP_PREFETCH_MAX_SPAN_CHUNKS = 8
MP_PREFETCH_CORE_MODELS = frozenset({"kyle", "luke", "reborn", "stormtrooper", "jedi_hm", "jedi_hf"})
MP_PREFETCH_EXCLUDED_PREFIXES = ("video/", "music/", "maps/", "sound/chr_")
MP_PREFETCH_TIER1_HOT_ASSETS0_PREFIXES = (
    "sound/weapons/",
    "sound/effects/",
    "sound/items/",
    "sound/player/",
    "sound/interface/",
    "sound/teamplay/",
    "sound/misc/",
    "sound/vehicles/weapons/",
    "sound/ambience/spark",
    "sound/ambience/artus/dirt",
)
MP_PREFETCH_TIER1_ASSETS0_PREFIXES = MP_PREFETCH_TIER1_HOT_ASSETS0_PREFIXES + (
    "sound/movers/",
    "sound/chars/turret/",
    "sound/chars/seeker/misc/",
    "strings/english/",
)
MP_PREFETCH_TIER1_HOT_ASSETS1_PREFIXES = (
    "models/weapons2/",
    "models/items/",
    "models/flags/",
    "models/map_objects/mp/",
    "effects/",
    "shaders/",
    "ext_data/",
    "textures/decals/",
    "textures/flares/",
    "gfx/effects/",
    "gfx/exp/",
    "gfx/damage/",
    "gfx/decals/",
    "gfx/chunks/",
    "gfx/colors/",
    "gfx/sprites/",
    "gfx/2d/",
    "gfx/hud/",
    "gfx/mp/",
    "gfx/misc/",
    "gfx/interface/",
    "gfx/mp_automap/",
)
MP_PREFETCH_TIER1_ASSETS1_PREFIXES = MP_PREFETCH_TIER1_HOT_ASSETS1_PREFIXES + (
    "models/players/_humanoid/",
)
MP_PREFETCH_TIER1_PATCH_PREFIXES = (
    "configs/",
    "strings/english/",
    "ui/",
    "shaders/",
    "ext_data/",
    "sound/weapons/",
    "sound/effects/",
    "models/weapons2/",
    "models/players/",
)
MP_PREFETCH_TIER1_HOT_NEWMOD_PREFIXES = (
    "effects/",
    "shaders/",
    "sound/weapons/",
    "sound/newmod/",
    "sound/interface/",
    "sound/movers/",
    "sound/frag/",
    "gfx/hud/",
    "gfx/2d/",
    "gfx/mp/",
    "gfx/interface/",
    "menu/medals/",
    "fonts/",
    "ui/",
    "strings/english/",
)
MP_PREFETCH_TIER1_NEWMOD_PREFIXES = MP_PREFETCH_TIER1_HOT_NEWMOD_PREFIXES + (
    "sound/announcer/",
    "sound/chars/",
    "sound/vchat/",
    "newmod_soundfixes/",
    "newmod_assets_misc/",
    "models/players/",
    "gfx/newmod/",
    "gfx/menus/",
    "menu/",
)


def _zip_entry_chunk_range(info: zipfile.ZipInfo, pk3_size: int) -> range:
    start_chunk = info.header_offset // WASM_PK3_CHUNK_SIZE
    fname_len = len(info.filename.encode("utf-8"))
    extra_pad = max(len(info.extra or b""), 512)
    end_byte = min(
        pk3_size - 1,
        info.header_offset + 30 + fname_len + extra_pad + info.compress_size,
    )
    end_chunk = max(start_chunk, end_byte // WASM_PK3_CHUNK_SIZE)
    return range(start_chunk, end_chunk + 1)


def _parse_sounds_cfg_voice(raw_bytes: bytes) -> str:
    text = raw_bytes.decode("latin1", "replace")
    for line in text.splitlines():
        tok = line.strip().lower().replace("\\", "/").strip("/")
        if not tok or tok.startswith("//") or tok.startswith("#"):
            continue
        if tok.startswith("sound/chars/"):
            tok = tok[len("sound/chars/") :].split("/", 1)[0]
        elif "/" in tok:
            tok = tok.split("/", 1)[0]
        if tok and tok not in ("m", "f", "male", "female"):
            return tok
    return ""


def _coalesce_chunk_spans(pk3_name: str, pk3_size: int, chunk_set: set) -> Tuple[List[dict], int, int]:
    if not chunk_set or pk3_size <= 0:
        return [], 0, 0
    ordered = sorted(chunk_set)
    spans: List[dict] = []
    total_bytes = 0
    i = 0
    n = len(ordered)
    while i < n:
        s_c = ordered[i]
        e_c = s_c
        while (
            i + 1 < n
            and ordered[i + 1] == e_c + 1
            and (e_c - s_c + 1) < MP_PREFETCH_MAX_SPAN_CHUNKS
        ):
            i += 1
            e_c = ordered[i]
        start_byte = s_c * WASM_PK3_CHUNK_SIZE
        end_byte = min(pk3_size - 1, (e_c + 1) * WASM_PK3_CHUNK_SIZE - 1)
        span_bytes = (end_byte - start_byte) + 1
        spans.append(
            {
                "pk3": pk3_name,
                "startChunk": s_c,
                "endChunk": e_c,
                "startByte": start_byte,
                "endByte": end_byte,
                "bytes": span_bytes,
                "chunks": (e_c - s_c) + 1,
            }
        )
        total_bytes += span_bytes
        i += 1
    return spans, total_bytes, len(ordered)


def _resolve_mp_prefetch_pk3s(
    pk3_dirs: list, newmod_pk3_dirs: list, enable_newmod: bool
) -> Tuple[List[Tuple[str, str, int, int]], tuple]:
    order = ["assets0.pk3", "assets1.pk3", "assets2.pk3", "assets3.pk3"]
    if enable_newmod:
        order.append("assetsNewmod.pk3")
    resolved: List[Tuple[str, str, int, int]] = []
    fp_items = []
    for name in order:
        search = newmod_pk3_dirs if name.lower() in NEWMOD_INIT_NAMES else pk3_dirs
        path = resolve_pk3_path(name, search)
        if not path or not os.path.isfile(path):
            continue
        try:
            st = os.stat(path)
        except OSError:
            continue
        resolved.append((name, path, int(st.st_size), int(st.st_mtime_ns)))
        fp_items.append((name, path, int(st.st_size), int(st.st_mtime_ns)))
    return resolved, (bool(enable_newmod), tuple(fp_items))


def build_mp_prefetch_ranges(resolved_pk3s: List[Tuple[str, str, int, int]], enable_newmod: bool) -> dict:
    """Compute exact 256 KiB chunk spans for Tier 1 (core MP) & Tier 2 (remaining MP models/voices)."""
    t0 = time.monotonic()
    pk3_info: Dict[str, Tuple[str, int]] = {name: (path, size) for name, path, size, _ in resolved_pk3s}

    # Pass 1: Auto-detect playable MP player models & resolve their sounds.cfg voice directories
    mp_model_dirs = set()
    model_voice_map: Dict[str, str] = {}
    for model_pk3 in ("assets1.pk3", "assetsNewmod.pk3"):
        if model_pk3 not in pk3_info:
            continue
        path, _ = pk3_info[model_pk3]
        try:
            with zipfile.ZipFile(path, "r") as zf:
                for info in zf.infolist():
                    if info.is_dir():
                        continue
                    fn = info.filename.replace("\\", "/").lower()
                    if not fn.startswith("models/players/"):
                        continue
                    parts = fn.split("/")
                    if len(parts) < 4:
                        continue
                    mdir = parts[2]
                    leaf = parts[-1]
                    if mdir != "_humanoid" and mdir.startswith("_humanoid_"):
                        continue
                    if (
                        mdir == "_humanoid"
                        or (leaf.startswith("icon_") and leaf.endswith((".jpg", ".tga")))
                        or (leaf.startswith("model_") and leaf.endswith(".skin"))
                    ):
                        mp_model_dirs.add(mdir)
                    if leaf == "sounds.cfg":
                        try:
                            voice = _parse_sounds_cfg_voice(zf.read(info))
                            if voice:
                                model_voice_map[mdir] = voice
                        except Exception:
                            pass
        except Exception:
            pass

    core_voice_dirs = set(MP_PREFETCH_CORE_MODELS) | {"protocol"}
    for m in MP_PREFETCH_CORE_MODELS:
        v = model_voice_map.get(m)
        if v:
            core_voice_dirs.add(v)

    all_mp_voice_dirs = set(mp_model_dirs) | core_voice_dirs
    for m in mp_model_dirs:
        v = model_voice_map.get(m)
        if v:
            all_mp_voice_dirs.add(v)

    # Pass 2: Classify matched ZIP entries into Tier 1 (hot combat first, then core) and Tier 2 chunk sets
    tier1_hot_chunks: Dict[str, set] = {name: set() for name, _, _, _ in resolved_pk3s}
    tier1_chunks: Dict[str, set] = {name: set() for name, _, _, _ in resolved_pk3s}
    tier2_chunks: Dict[str, set] = {name: set() for name, _, _, _ in resolved_pk3s}

    for name, path, pk3_size, _ in resolved_pk3s:
        if pk3_size <= 0:
            continue
        name_l = name.lower()
        try:
            with zipfile.ZipFile(path, "r") as zf:
                for info in zf.infolist():
                    if info.is_dir():
                        continue
                    fn = info.filename.replace("\\", "/").lower()
                    if fn.startswith(MP_PREFETCH_EXCLUDED_PREFIXES):
                        continue

                    if name_l == "assets0.pk3":
                        if fn.startswith(MP_PREFETCH_TIER1_HOT_ASSETS0_PREFIXES):
                            chs = _zip_entry_chunk_range(info, pk3_size)
                            tier1_hot_chunks[name].update(chs)
                            tier1_chunks[name].update(chs)
                        elif fn.startswith(MP_PREFETCH_TIER1_ASSETS0_PREFIXES):
                            tier1_chunks[name].update(_zip_entry_chunk_range(info, pk3_size))
                        elif fn.startswith("sound/chars/"):
                            parts = fn.split("/")
                            # MP player/announcer voices live under sound/chars/<voice>/misc/
                            # (non-misc files are single-player campaign cutscene dialogue).
                            if len(parts) >= 4 and parts[3] == "misc":
                                vdir = parts[2]
                                if vdir in core_voice_dirs:
                                    tier1_chunks[name].update(_zip_entry_chunk_range(info, pk3_size))
                                elif vdir in all_mp_voice_dirs:
                                    tier2_chunks[name].update(_zip_entry_chunk_range(info, pk3_size))
                    elif name_l == "assets1.pk3":
                        if fn.startswith(MP_PREFETCH_TIER1_HOT_ASSETS1_PREFIXES):
                            chs = _zip_entry_chunk_range(info, pk3_size)
                            tier1_hot_chunks[name].update(chs)
                            tier1_chunks[name].update(chs)
                        elif fn.startswith(MP_PREFETCH_TIER1_ASSETS1_PREFIXES):
                            tier1_chunks[name].update(_zip_entry_chunk_range(info, pk3_size))
                        elif fn.startswith("models/players/"):
                            parts = fn.split("/")
                            if len(parts) >= 4:
                                mdir = parts[2]
                                if mdir != "_humanoid" and mdir.startswith("_humanoid_"):
                                    continue
                                if mdir in MP_PREFETCH_CORE_MODELS:
                                    tier1_chunks[name].update(_zip_entry_chunk_range(info, pk3_size))
                                elif mdir in mp_model_dirs:
                                    tier2_chunks[name].update(_zip_entry_chunk_range(info, pk3_size))
                    elif name_l in ("assets2.pk3", "assets3.pk3"):
                        if fn.endswith(".dll"):
                            continue
                        if fn.startswith(MP_PREFETCH_TIER1_PATCH_PREFIXES):
                            chs = _zip_entry_chunk_range(info, pk3_size)
                            tier1_hot_chunks[name].update(chs)
                            tier1_chunks[name].update(chs)
                    elif name_l == "assetsnewmod.pk3" and enable_newmod:
                        if fn.startswith(MP_PREFETCH_TIER1_HOT_NEWMOD_PREFIXES):
                            chs = _zip_entry_chunk_range(info, pk3_size)
                            tier1_hot_chunks[name].update(chs)
                            tier1_chunks[name].update(chs)
                        elif fn.startswith(MP_PREFETCH_TIER1_NEWMOD_PREFIXES):
                            tier1_chunks[name].update(_zip_entry_chunk_range(info, pk3_size))
        except Exception:
            pass

    # Strictly disjoint sets: Tier 1 rest excludes Tier 1 hot; Tier 2 excludes all of Tier 1
    tier1_rest_chunks: Dict[str, set] = {}
    for name in tier1_chunks:
        tier1_rest_chunks[name] = tier1_chunks[name] - tier1_hot_chunks[name]
    for name in tier2_chunks:
        tier2_chunks[name] -= tier1_chunks[name]

    t1_spans: List[dict] = []
    t1_bytes = 0
    t1_total_chunks = 0
    t2_spans: List[dict] = []
    t2_bytes = 0
    t2_total_chunks = 0

    # Emit combat-critical Tier 1 spans FIRST (weapons, sounds, effects, decals, flares, NewMod combat)
    # so cold-start players who join immediately get zero weapon/firing hitching first.
    for name, _, pk3_size, _ in resolved_pk3s:
        s1h, b1h, c1h = _coalesce_chunk_spans(name, pk3_size, tier1_hot_chunks[name])
        t1_spans.extend(s1h)
        t1_bytes += b1h
        t1_total_chunks += c1h

    for name, _, pk3_size, _ in resolved_pk3s:
        s1r, b1r, c1r = _coalesce_chunk_spans(name, pk3_size, tier1_rest_chunks[name])
        t1_spans.extend(s1r)
        t1_bytes += b1r
        t1_total_chunks += c1r

        s2, b2, c2 = _coalesce_chunk_spans(name, pk3_size, tier2_chunks[name])
        t2_spans.extend(s2)
        t2_bytes += b2
        t2_total_chunks += c2

    elapsed_ms = int(round((time.monotonic() - t0) * 1000))
    mod_label = "newmod" if enable_newmod else "vanilla"
    print(
        f"[OpenJK Prefetch] Computed mod={mod_label} in {elapsed_ms}ms: "
        f"Tier1={t1_total_chunks} chunks ({t1_bytes / 1048576:.1f} MiB, {len(t1_spans)} spans), "
        f"Tier2={t2_total_chunks} chunks ({t2_bytes / 1048576:.1f} MiB, {len(t2_spans)} spans), "
        f"mpModels={len(mp_model_dirs)}",
        flush=True,
    )

    return {
        "ok": True,
        "mod": mod_label,
        "chunkSize": WASM_PK3_CHUNK_SIZE,
        "maxSpanChunks": MP_PREFETCH_MAX_SPAN_CHUNKS,
        "mpModelCount": len(mp_model_dirs),
        "tier1": {
            "totalChunks": t1_total_chunks,
            "totalBytes": t1_bytes,
            "spanCount": len(t1_spans),
            "spans": t1_spans,
        },
        "tier2": {
            "totalChunks": t2_total_chunks,
            "totalBytes": t2_bytes,
            "spanCount": len(t2_spans),
            "spans": t2_spans,
        },
    }


STOCK_ASSET_PK3S = {"assets0.pk3", "assets1.pk3", "assets2.pk3", "assets3.pk3"}
MAP_PREFETCH_MAX_CUSTOM_BYTES = 64 * 1024 * 1024  # Cap full-PK3 pre-cache at 64 MiB


def normalize_map_query(raw_map: str) -> str:
    s = (raw_map or "").strip().replace("\\", "/")
    if not s or len(s) > 96 or ".." in s or "\x00" in s:
        return ""
    s_l = s.lower().lstrip("/")
    if s_l.startswith("maps/"):
        s_l = s_l[5:]
    if s_l.endswith(".bsp"):
        s_l = s_l[:-4]
    s_l = s_l.strip("/")
    if not s_l or not re.match(r"^[a-z0-9_./-]+$", s_l):
        return ""
    return s_l


def build_map_prefetch_ranges(
    raw_map: str, manifest_pk3s: list, pk3_dirs: list
) -> Tuple[dict, Optional[tuple]]:
    """Compute exact 256 KiB chunk spans to pre-cache a specific map before/during join."""
    norm_map = normalize_map_query(raw_map)
    if not norm_map:
        return {"ok": True, "found": False, "map": ""}, None

    candidates = [norm_map]
    if "/" not in norm_map:
        candidates.append(f"mp/{norm_map}")
    elif norm_map.startswith("mp/"):
        candidates.append(norm_map[3:])
    cand_set = set(candidates)

    matched_entry = None
    matched_map_key = norm_map
    # Prefer custom map PK3s over stock assets*.pk3, and later PK3s alphabetically (Q3 pak order)
    def _sort_key(entry: dict):
        name_l = (entry.get("name") or "").lower()
        is_custom = 1 if name_l not in STOCK_ASSET_PK3S else 0
        return (is_custom, name_l)

    for entry in sorted(manifest_pk3s, key=_sort_key):
        maps_list = entry.get("maps") or []
        for m in maps_list:
            ml = str(m or "").strip().replace("\\", "/").lower()
            if ml in cand_set:
                matched_entry = entry
                matched_map_key = ml
                break

    if not matched_entry:
        return {"ok": True, "found": False, "map": norm_map}, None

    pk3_name = str(matched_entry.get("name") or "")
    pk3_path = resolve_pk3_path(pk3_name, pk3_dirs)
    if not pk3_path or not os.path.isfile(pk3_path):
        return {"ok": True, "found": False, "map": norm_map}, None

    try:
        st = os.stat(pk3_path)
    except OSError:
        return {"ok": True, "found": False, "map": norm_map}, None

    pk3_size = int(st.st_size)
    cache_key = (matched_map_key, pk3_name.lower(), pk3_size, int(st.st_mtime_ns))
    if pk3_size <= 0:
        return {"ok": True, "found": False, "map": matched_map_key}, cache_key

    is_custom = pk3_name.lower() not in STOCK_ASSET_PK3S
    cd_offset = int(matched_entry.get("cd_offset") or 0)
    cd_size = int(matched_entry.get("cd_size") or 0)

    spans: List[dict] = []
    total_bytes = 0
    total_chunks = 0

    if is_custom:
        if pk3_size <= MAP_PREFETCH_MAX_CUSTOM_BYTES:
            n_chunks = (pk3_size + WASM_PK3_CHUNK_SIZE - 1) // WASM_PK3_CHUNK_SIZE
            spans, total_bytes, total_chunks = _coalesce_chunk_spans(
                pk3_name, pk3_size, set(range(n_chunks))
            )
    else:
        # Stock map inside assets0..3.pk3: gather exact BSP/AAS/arena/levelshot chunks
        chunk_sets: Dict[str, Tuple[int, set]] = {}
        target_prefixes = tuple(
            p
            for c in cand_set
            for p in (f"maps/{c}.", f"levelshots/{c}.")
        )
        scan_names = [pk3_name]
        if pk3_name.lower() != "assets1.pk3":
            scan_names.append("assets1.pk3")
        for sname in scan_names:
            spath = resolve_pk3_path(sname, pk3_dirs)
            if not spath or not os.path.isfile(spath):
                continue
            try:
                ssize = int(os.stat(spath).st_size)
                if ssize <= 0:
                    continue
                with zipfile.ZipFile(spath, "r") as zf:
                    matched_chunks = set()
                    for info in zf.infolist():
                        if info.is_dir():
                            continue
                        fn = info.filename.replace("\\", "/").lower()
                        if fn.startswith(target_prefixes):
                            matched_chunks.update(_zip_entry_chunk_range(info, ssize))
                    if matched_chunks:
                        chunk_sets[sname] = (ssize, matched_chunks)
            except Exception:
                pass
        for sname, (ssize, cset) in chunk_sets.items():
            s_list, s_bytes, s_chunks = _coalesce_chunk_spans(sname, ssize, cset)
            spans.extend(s_list)
            total_bytes += s_bytes
            total_chunks += s_chunks

    payload = {
        "ok": True,
        "found": True,
        "map": matched_map_key,
        "pk3": pk3_name,
        "isCustomPk3": is_custom,
        "pk3Size": pk3_size,
        "cdOffset": cd_offset,
        "cdSize": cd_size,
        "chunkSize": WASM_PK3_CHUNK_SIZE,
        "totalChunks": total_chunks,
        "totalBytes": total_bytes,
        "spanCount": len(spans),
        "spans": spans,
    }
    return payload, cache_key


def is_safe_filename(name: str) -> bool:
    if not name or name in (".", ".."):
        return False
    if "/" in name or "\\" in name or ".." in name or "\x00" in name:
        return False
    return True


class FetchPk3Error(Exception):
    def __init__(self, message: str, status_code: int = 502):
        super().__init__(message)
        self.status_code = status_code


def _is_public_unicast_ip(ip_str: str, allow_private: bool = False) -> Tuple[bool, str]:
    try:
        ip_obj = ipaddress.ip_address(ip_str)
    except ValueError:
        return False, f"Invalid IP address: {ip_str}"
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped:
        ip_obj = ip_obj.ipv4_mapped
    if ip_obj.is_link_local or ip_obj.is_multicast or ip_obj.is_unspecified:
        return False, f"Blocked IP {ip_obj} (link-local/multicast/unspecified)"
    if not allow_private:
        if ip_obj.is_loopback or ip_obj.is_private or ip_obj.is_reserved:
            return False, f"Blocked non-public IP {ip_obj}"
        if isinstance(ip_obj, ipaddress.IPv4Address) and ip_obj in CGNAT_NET:
            return False, f"Blocked CGNAT IP {ip_obj}"
    return True, ""


def _resolve_and_validate_http_target(url: str, allow_private: bool = False) -> Tuple[str, str, str, int, str]:
    parsed = urllib.parse.urlparse(url)
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise FetchPk3Error(f"Unsupported URL scheme: {scheme}", status_code=403)
    if parsed.username or parsed.password:
        raise FetchPk3Error("URL credentials are not allowed", status_code=403)
    host = (parsed.hostname or "").strip()
    if not host:
        raise FetchPk3Error("Missing hostname in URL", status_code=400)
    try:
        port = parsed.port if parsed.port is not None else (443 if scheme == "https" else 80)
    except ValueError:
        raise FetchPk3Error("Invalid port in URL", status_code=400)
    if port < 1 or port > 65535:
        raise FetchPk3Error(f"Invalid port: {port}", status_code=400)

    try:
        infos = socket.getaddrinfo(host, port, 0, socket.SOCK_STREAM)
    except OSError as exc:
        raise FetchPk3Error(f"DNS lookup failed for {host}: {exc}", status_code=502)
    if not infos:
        raise FetchPk3Error(f"No addresses resolved for {host}", status_code=502)

    chosen_ip = ""
    for family, _, _, _, sockaddr in infos:
        ip_str = sockaddr[0]
        allowed, reason = _is_public_unicast_ip(ip_str, allow_private=allow_private)
        if not allowed:
            raise FetchPk3Error(f"Target {host} disallowed: {reason}", status_code=403)
        if not chosen_ip and family == socket.AF_INET:
            chosen_ip = ip_str
    if not chosen_ip:
        chosen_ip = infos[0][4][0]

    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"
    return scheme, host, chosen_ip, port, path


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, resolved_ip: str, sni_host: str, port: int, timeout: float, context: ssl.SSLContext):
        super().__init__(resolved_ip, port=port, timeout=timeout, context=context)
        self._sni_host = sni_host

    def connect(self):
        sock = socket.create_connection((self.host, self.port), self.timeout, self.source_address)
        self.sock = self._context.wrap_socket(sock, server_hostname=self._sni_host)


def _safe_download_zip_to_temp(
    url: str,
    temp_path: str,
    referer: str = "",
    allow_private: bool = False,
    progress_cb=None,
) -> Tuple[str, int]:
    current_url = url
    ssl_ctx = ssl.create_default_context()
    for _ in range(PK3_FETCH_MAX_REDIRECTS + 1):
        scheme, host, resolved_ip, port, req_path = _resolve_and_validate_http_target(
            current_url, allow_private=allow_private
        )
        default_port = 443 if scheme == "https" else 80
        host_hdr = f"[{host}]" if ":" in host else host
        if port != default_port:
            host_hdr = f"{host_hdr}:{port}"
        headers = {
            "Host": host_hdr,
            "User-Agent": "OpenJK/1.0",
            "Accept": "*/*",
            "Connection": "close",
        }
        if referer:
            headers["Referer"] = referer

        conn = None
        try:
            if scheme == "https":
                conn = _PinnedHTTPSConnection(resolved_ip, host, port, PK3_FETCH_TIMEOUT_SECONDS, ssl_ctx)
            else:
                conn = http.client.HTTPConnection(resolved_ip, port=port, timeout=PK3_FETCH_TIMEOUT_SECONDS)
            conn.request("GET", req_path, headers=headers)
            resp = conn.getresponse()

            if resp.status in (301, 302, 303, 307, 308):
                loc = (resp.getheader("Location") or "").strip()
                resp.read(1024)
                if not loc:
                    raise FetchPk3Error(f"Redirect without Location from {current_url}", status_code=502)
                current_url = urllib.parse.urljoin(current_url, loc)
                continue

            warning_hdr = (resp.getheader("Warning") or "").lower()
            if "199" in warning_hdr and "not found" in warning_hdr:
                raise FetchPk3Error(f"Remote FastDL reported not found: {current_url}", status_code=404)

            if resp.status != 200:
                raise FetchPk3Error(f"Upstream returned HTTP {resp.status} for {current_url}", status_code=resp.status if resp.status == 404 else 502)

            expected_total = 0
            cl_hdr = resp.getheader("Content-Length")
            if cl_hdr:
                try:
                    cl_val = int(cl_hdr)
                    if cl_val <= 0 or cl_val > MAX_PK3_DOWNLOAD_BYTES:
                        raise FetchPk3Error(f"Invalid upstream Content-Length: {cl_val}", status_code=502)
                    expected_total = cl_val
                except ValueError:
                    pass

            total = 0
            first_chunk = True
            last_report_time = time.monotonic()
            last_report_bytes = 0
            if progress_cb is not None and expected_total > 0:
                try:
                    progress_cb(0, expected_total)
                except Exception:
                    pass
            with open(temp_path, "wb") as out_f:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    if first_chunk:
                        first_chunk = False
                        if len(chunk) < 4 or chunk[:4] != b"PK\x03\x04":
                            raise FetchPk3Error(f"Upstream did not return a valid ZIP/PK3 file for {current_url}", status_code=502)
                    total += len(chunk)
                    if total > MAX_PK3_DOWNLOAD_BYTES:
                        raise FetchPk3Error("Remote PK3 exceeds 150 MB size limit", status_code=413)
                    out_f.write(chunk)
                    if progress_cb is not None:
                        now = time.monotonic()
                        if (now - last_report_time) >= 0.15 or (total - last_report_bytes) >= 262144:
                            last_report_time = now
                            last_report_bytes = total
                            try:
                                progress_cb(total, expected_total)
                            except Exception:
                                pass

            if total < 22:
                raise FetchPk3Error("Downloaded PK3 is empty or truncated", status_code=502)
            if progress_cb is not None and total != last_report_bytes:
                try:
                    progress_cb(total, expected_total or total)
                except Exception:
                    pass
            return current_url, total
        except FetchPk3Error:
            raise
        except Exception as exc:
            raise FetchPk3Error(f"Download error from {current_url}: {exc}", status_code=502)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    raise FetchPk3Error("Too many redirects while downloading PK3", status_code=502)


def _normalize_dl_base(raw_base: str) -> str:
    b = (raw_base or "").strip()
    if not b:
        return ""
    if "://" not in b:
        b = "http://" + b
    parsed = urllib.parse.urlparse(b)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.hostname:
        raise FetchPk3Error(f"Invalid FastDL base URL: {raw_base}", status_code=400)
    if not b.endswith("/"):
        b += "/"
    return b


def _sanitize_referer(raw_ref: str) -> str:
    r = (raw_ref or "").strip()
    if not r:
        return ""
    r = re.sub(r"[^A-Za-z0-9._:/\[\]-]", "", r)
    if not r:
        return ""
    if not r.lower().startswith("jka://"):
        r = "jka://" + r
    return r[:200]


class OpenJKRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def setup(self):
        import socket
        try:
            self.request.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except Exception:
            pass
        super().setup()

    def log_message(self, format, *args):
        pass

    def _extract_verified_client_ip(self):
        """Return verified client IP, failing closed on spoofed/ambiguous forwarded headers."""
        peer_raw = self.client_address[0] if self.client_address else ""
        peer_ip = _parse_ip_addr(peer_raw)
        if peer_ip is None:
            return None

        xff_raw = (self.headers.get("X-Forwarded-For") or "").strip()
        xri_raw = (self.headers.get("X-Real-IP") or "").strip()
        if _is_trusted_reverse_proxy(peer_ip) and (xff_raw or xri_raw):
            xff_ip = None
            if xff_raw:
                # Reverse proxy appends $remote_addr to the RIGHT end; never trust leftmost client values.
                parts = [p.strip() for p in xff_raw.split(",") if p.strip()]
                if not parts:
                    return None
                xff_ip = _parse_ip_addr(parts[-1])
                if xff_ip is None:
                    return None
            xri_ip = None
            if xri_raw:
                xri_ip = _parse_ip_addr(xri_raw)
                if xri_ip is None:
                    return None
            if xff_ip is not None and xri_ip is not None and xff_ip != xri_ip:
                return None
            return xff_ip if xff_ip is not None else xri_ip

        return peer_ip

    def _send_cors_and_common_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Range, Content-Type")
        self.send_header(
            "Access-Control-Expose-Headers",
            "Content-Range, Content-Length, Accept-Ranges, ETag",
        )

    def _send_json(self, status_code: int, payload: dict, head_only: bool = False):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status_code)
        self._send_cors_and_common_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if not head_only:
            self.wfile.write(body)

    def _send_error_plain(
        self, status_code: int, message: str, extra_headers=None, head_only: bool = False
    ):
        body = message.encode("utf-8")
        self.send_response(status_code)
        self._send_cors_and_common_headers()
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if not head_only:
            self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self._send_cors_and_common_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        content_len = int(self.headers.get("Content-Length", "0") or "0")
        if content_len > 0:
            self.rfile.read(content_len)
        if path == "/api/metrics/reset":
            self.server.metrics.reset()
            self._send_json(200, self.server.metrics.snapshot())
        else:
            self._send_error_plain(404, "Not Found")

    def do_HEAD(self):
        self._handle_get_or_head(head_only=True)

    def do_GET(self):
        self._handle_get_or_head(head_only=False)

    def _handle_get_or_head(self, head_only: bool):
        parsed = urllib.parse.urlparse(self.path)
        raw_path = parsed.path
        path = urllib.parse.unquote(raw_path)

        if ".." in raw_path or ".." in path or "\\" in path:
            self._send_error_plain(404, "Not Found", head_only=head_only)
            return

        if path == "/api/metrics":
            self._send_json(200, self.server.metrics.snapshot(), head_only=head_only)
            return

        if path == "/api/metrics/reset":
            self.server.metrics.reset()
            self._send_json(200, self.server.metrics.snapshot(), head_only=head_only)
            return

        if path == "/api/wt-config":
            cert_hash = ""
            hash_file = getattr(self.server, "wt_hash_file", "")
            if hash_file and os.path.isfile(hash_file):
                try:
                    with open(hash_file, "r", encoding="utf-8") as hf:
                        cert_hash = json.load(hf).get("sha256_base64", "")
                except Exception:
                    cert_hash = ""
            public_wt_url = getattr(self.server, "wt_url", "https://127.0.0.1:4433/jk/29070")
            wt_lan_url = getattr(self.server, "wt_lan_url", "")
            wt_lan_net = getattr(self.server, "wt_lan_net", None)
            wt_lan_explicit = bool(getattr(self.server, "wt_lan_explicit", False))
            qs = urllib.parse.parse_qs(parsed.query)
            lan_opt_in = (qs.get("lan", ["0"])[0] or "0").strip().lower() in ("1", "true", "yes")
            req_host_raw = (self.headers.get("X-Forwarded-Host") or self.headers.get("Host") or "").strip()
            req_host_only = req_host_raw.split(",", 1)[0].strip()
            if req_host_only.startswith("["):
                req_host_only = req_host_only.split("]", 1)[0] + "]"
            elif ":" in req_host_only:
                req_host_only = req_host_only.rsplit(":", 1)[0]
            host_is_private = _is_rfc1918_ipv4(_parse_ip_addr(req_host_only))
            client_ip = self._extract_verified_client_ip()
            # Public origins (e.g. https://live.jactf.com) trigger Chrome's Local Network
            # Access (LNA) block when opening WebTransport to an RFC1918 IP unless explicitly
            # opted in (?lan=1 / --wt-lan-url) or served from a private LAN Host.
            lan_allowed_for_origin = wt_lan_explicit or lan_opt_in or host_is_private
            use_lan_bypass = (
                lan_allowed_for_origin
                and bool(wt_lan_url)
                and wt_lan_net is not None
                and client_ip is not None
                and _is_rfc1918_ipv4(client_ip)
                and (client_ip in wt_lan_net)
                and wt_lan_url != public_wt_url
            )
            effective_wt_url = wt_lan_url if use_lan_bypass else public_wt_url
            eff_wt_host = (urllib.parse.urlsplit(effective_wt_url).hostname or "").strip().lower()
            lan_gateway_available = bool(use_lan_bypass or _is_local_or_lan_host(eff_wt_host))
            payload = {
                "wtUrl": effective_wt_url,
                "serverAddr": getattr(self.server, "wt_server", "127.0.0.1:29070"),
                "certHashBase64": cert_hash,
                "probeAvailable": getattr(self.server, "wt_prober", None) is not None,
                "lanGatewayAvailable": lan_gateway_available,
            }
            if use_lan_bypass:
                payload["wtUrlFallback"] = public_wt_url
                payload["wtLanUrl"] = wt_lan_url
                payload["lanBypass"] = True
            self._send_json(200, payload, head_only=head_only)
            return

        if path == "/api/servers":
            qs = urllib.parse.parse_qs(parsed.query)
            refresh_raw = (qs.get("refresh", ["0"])[0] or "0").strip().lower()
            force_refresh = refresh_raw in ("1", "true", "yes")
            browser = getattr(self.server, "server_browser", None)
            if browser is None:
                self._send_json(
                    200,
                    {"ok": True, "servers": [], "updatedAt": 0, "wtProbePending": False, "wtGatewayCount": 0},
                    head_only=head_only,
                )
                return
            try:
                payload = browser.get_servers(force_refresh=force_refresh)
                self._send_json(200, payload, head_only=head_only)
            except Exception as exc:
                self._send_json(502, {"ok": False, "error": str(exc), "servers": []}, head_only=head_only)
            return

        if path == "/api/wt-probe":
            prober = getattr(self.server, "wt_prober", None)
            if prober is None:
                self._send_json(
                    501,
                    {"ok": False, "error": f"WebTransport prober unavailable: {_WT_PROBE_IMPORT_ERROR}"},
                    head_only=head_only,
                )
                return
            qs = urllib.parse.parse_qs(parsed.query)
            target_url = (qs.get("url", [""])[0] or "").strip()
            target_host = (qs.get("host", [""])[0] or "").strip()
            port_raw = (qs.get("port", [""])[0] or "").strip()
            refresh_raw = (qs.get("refresh", ["0"])[0] or "0").strip().lower()
            force_refresh = refresh_raw in ("1", "true", "yes")
            target_port = None
            if port_raw:
                try:
                    target_port = int(port_raw)
                except ValueError:
                    self._send_json(400, {"ok": False, "error": f"Invalid port: {port_raw}"}, head_only=head_only)
                    return
            try:
                result = prober.probe(
                    url=target_url,
                    host=target_host,
                    port=target_port,
                    force_refresh=force_refresh,
                )
                self._send_json(200, result, head_only=head_only)
            except ProbeError as exc:
                self._send_json(
                    getattr(exc, "status_code", 502),
                    {"ok": False, "error": str(exc)},
                    head_only=head_only,
                )
            except Exception as exc:
                self._send_json(502, {"ok": False, "error": f"Probe failed: {exc}"}, head_only=head_only)
            return

        if path == "/api/fetch-pk3":
            qs = urllib.parse.parse_qs(parsed.query)
            raw_file = (qs.get("file", [""])[0] or "").strip()
            raw_base = (qs.get("base", [""])[0] or "").strip()
            raw_fallback = (qs.get("fallback", [""])[0] or "").strip()
            raw_referer = (qs.get("referer", [""])[0] or "").strip()
            direct_raw = (qs.get("direct", ["0"])[0] or "0").strip().lower()
            direct_mode = direct_raw in ("1", "true", "yes")
            stream_raw = (qs.get("stream", ["0"])[0] or "0").strip().lower()
            stream_mode = stream_raw in ("1", "true", "yes")
            if stream_mode and not head_only:
                self.send_response(200)
                self._send_cors_and_common_headers()
                self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Accel-Buffering", "no")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                client_gone = False

                def _emit_ndjson(obj: dict):
                    nonlocal client_gone
                    if client_gone:
                        return
                    line = (json.dumps(obj, separators=(",", ":")) + "\n").encode("utf-8")
                    chunk = f"{len(line):x}\r\n".encode("ascii") + line + b"\r\n"
                    try:
                        self.wfile.write(chunk)
                        self.wfile.flush()
                    except OSError:
                        client_gone = True

                def _on_progress(downloaded: int, total: int):
                    _emit_ndjson({"phase": "progress", "downloaded": int(downloaded), "total": int(total)})

                try:
                    result = self.server.fetch_remote_pk3(
                        raw_file=raw_file,
                        raw_base=raw_base,
                        raw_fallback=raw_fallback,
                        raw_referer=raw_referer,
                        direct=direct_mode,
                        progress_cb=_on_progress,
                    )
                    done_payload = dict(result)
                    done_payload["phase"] = "done"
                    _emit_ndjson(done_payload)
                except FetchPk3Error as exc:
                    _emit_ndjson(
                        {
                            "phase": "error",
                            "ok": False,
                            "status": getattr(exc, "status_code", 502),
                            "error": str(exc),
                        }
                    )
                except Exception as exc:
                    _emit_ndjson(
                        {
                            "phase": "error",
                            "ok": False,
                            "status": 502,
                            "error": f"PK3 fetch failed: {exc}",
                        }
                    )
                if not client_gone:
                    try:
                        self.wfile.write(b"0\r\n\r\n")
                        self.wfile.flush()
                    except OSError:
                        pass
                return
            try:
                result = self.server.fetch_remote_pk3(
                    raw_file=raw_file,
                    raw_base=raw_base,
                    raw_fallback=raw_fallback,
                    raw_referer=raw_referer,
                    direct=direct_mode,
                )
                self._send_json(200, result, head_only=head_only)
            except FetchPk3Error as exc:
                self._send_json(
                    getattr(exc, "status_code", 502),
                    {"ok": False, "error": str(exc)},
                    head_only=head_only,
                )
            except Exception as exc:
                self._send_json(502, {"ok": False, "error": f"PK3 fetch failed: {exc}"}, head_only=head_only)
            return

        if path == "/api/mp-prefetch-ranges":
            qs = urllib.parse.parse_qs(parsed.query)
            mod_q = (qs.get("mod", [""])[0] or "").strip().lower()
            newmod_q = (qs.get("newmod", [""])[0] or "").strip().lower()
            enable_newmod = (mod_q == "newmod") or (newmod_q in ("1", "true", "yes"))
            try:
                payload = self.server.get_mp_prefetch_ranges(enable_newmod=enable_newmod)
                self._send_json(200, payload, head_only=head_only)
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": f"Failed to compute MP prefetch ranges: {exc}"}, head_only=head_only)
            return

        if path == "/api/map-prefetch-ranges":
            qs = urllib.parse.parse_qs(parsed.query)
            map_q = (qs.get("map", [""])[0] or "").strip()
            try:
                payload = self.server.get_map_prefetch_ranges(map_q)
                self._send_json(200, payload, head_only=head_only)
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": f"Failed to compute map prefetch ranges: {exc}"}, head_only=head_only)
            return

        if path in ("/base/manifest.json", "/api/manifest"):
            qs = urllib.parse.parse_qs(parsed.query)
            mod_q = (qs.get("mod", [""])[0] or "").strip().lower()
            newmod_q = (qs.get("newmod", [""])[0] or "").strip().lower()
            enable_newmod = (mod_q == "newmod") or (newmod_q in ("1", "true", "yes"))
            with self.server.manifest_lock:
                pk3_list = []
                seen = set()
                for entry in self.server.manifest.get("pk3s", []):
                    name_l = (entry.get("name") or "").lower()
                    if not enable_newmod and name_l in NEWMOD_INIT_NAMES:
                        continue
                    item = dict(entry)
                    if enable_newmod and name_l in NEWMOD_INIT_NAMES:
                        item["base_init"] = True
                    seen.add(name_l)
                    pk3_list.append(item)
                if enable_newmod:
                    for nm_entry in getattr(self.server, "newmod_manifest_pk3s", []):
                        nm_l = (nm_entry.get("name") or "").lower()
                        if nm_l not in seen:
                            item = dict(nm_entry)
                            item["base_init"] = True
                            seen.add(nm_l)
                            pk3_list.append(item)
                manifest_copy = {
                    "pk3s": pk3_list,
                    "demos": list(self.server.manifest.get("demos", [])),
                }
            self._send_json(200, manifest_copy, head_only=head_only)
            return

        if path.startswith("/base/demos/") or path.startswith("/demos/"):
            prefix = "/base/demos/" if path.startswith("/base/demos/") else "/demos/"
            demo_name = path[len(prefix) :]
            if not is_safe_filename(demo_name):
                self._send_error_plain(404, "Not Found", head_only=head_only)
                return
            candidate = resolve_demo_path(demo_name, self.server.demo_dirs)
            if not candidate:
                self._send_error_plain(404, "Demo Not Found", head_only=head_only)
                return
            self._serve_file(
                candidate,
                "application/octet-stream",
                head_only=head_only,
                is_pk3=False,
                is_demo=True,
            )
            return

        if path.startswith("/base/"):
            rel_name = path[len("/base/") :]
            if not is_safe_filename(rel_name):
                self._send_error_plain(404, "Not Found", head_only=head_only)
                return
            search_dirs = (
                getattr(self.server, "newmod_pk3_dirs", self.server.pk3_dirs)
                if rel_name.lower() in NEWMOD_INIT_NAMES
                else self.server.pk3_dirs
            )
            candidate = resolve_pk3_path(rel_name, search_dirs)
            if not candidate:
                self._send_error_plain(404, "Asset Not Found", head_only=head_only)
                return
            is_pk3 = rel_name.lower().endswith(".pk3")
            self._serve_file(
                candidate,
                "application/octet-stream",
                head_only=head_only,
                is_pk3=is_pk3,
                pk3_name=rel_name,
            )
            return

        static_map = {
            "/": ("index.html", "text/html; charset=utf-8"),
            "/index.html": ("index.html", "text/html; charset=utf-8"),
            "/play": ("play.html", "text/html; charset=utf-8"),
            "/play.html": ("play.html", "text/html; charset=utf-8"),
            "/play.js": ("play.js", "application/javascript; charset=utf-8"),
            "/wt_worker.js": ("wt_worker.js", "application/javascript; charset=utf-8"),
            "/wt_ping_worker.js": ("wt_ping_worker.js", "application/javascript; charset=utf-8"),
            "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json; charset=utf-8"),
            "/player.js": ("player.js", "application/javascript; charset=utf-8"),
            "/openjk.js": ("openjk.js", "application/javascript; charset=utf-8"),
            "/openjk.wasm": ("openjk.wasm", "application/wasm"),
            "/openjk-newmod.js": ("openjk-newmod.js", "application/javascript; charset=utf-8"),
            "/openjk-newmod.wasm": ("openjk-newmod.wasm", "application/wasm"),
            "/autoexec.cfg": ("autoexec.cfg", "text/plain; charset=utf-8"),
            "/jkplayer/autoexec.cfg": ("autoexec.cfg", "text/plain; charset=utf-8"),
        }
        if path in static_map:
            fname, content_type = static_map[path]
            fpath = os.path.join(self.server.web_dir, fname)
            if not os.path.isfile(fpath):
                self._send_error_plain(404, f"{fname} not found", head_only=head_only)
                return
            self._serve_file(fpath, content_type, head_only=head_only, is_pk3=False)
            return

        if path == "/favicon.ico":
            self.send_response(204)
            self._send_cors_and_common_headers()
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        self._send_error_plain(404, "Not Found", head_only=head_only)

    def _serve_file(
        self,
        filepath: str,
        content_type: str,
        head_only: bool = False,
        is_pk3: bool = False,
        pk3_name: str = "",
        is_demo: bool = False,
    ):
        st = os.stat(filepath)
        file_size = st.st_size
        etag = f'"{st.st_size:x}-{st.st_mtime_ns:x}"'
        range_header = self.headers.get("Range")

        if range_header is not None:
            m = re.match(r"^bytes=(\d*)-(\d*)$", range_header.strip())
            if not m:
                self._send_error_plain(
                    416,
                    "Range Not Satisfiable",
                    extra_headers={
                        "Accept-Ranges": "bytes",
                        "Content-Range": f"bytes */{file_size}",
                    },
                    head_only=head_only,
                )
                return
            start_s, end_s = m.group(1), m.group(2)
            if start_s == "" and end_s == "":
                self._send_error_plain(
                    416,
                    "Range Not Satisfiable",
                    extra_headers={
                        "Accept-Ranges": "bytes",
                        "Content-Range": f"bytes */{file_size}",
                    },
                    head_only=head_only,
                )
                return
            if start_s == "":
                suffix_len = int(end_s)
                if suffix_len <= 0:
                    self._send_error_plain(
                        416,
                        "Range Not Satisfiable",
                        extra_headers={
                            "Accept-Ranges": "bytes",
                            "Content-Range": f"bytes */{file_size}",
                        },
                        head_only=head_only,
                    )
                    return
                start = max(0, file_size - suffix_len)
                end = file_size - 1
            else:
                start = int(start_s)
                end = int(end_s) if end_s != "" else (file_size - 1)
                if start >= file_size or end < start:
                    self._send_error_plain(
                        416,
                        "Range Not Satisfiable",
                        extra_headers={
                            "Accept-Ranges": "bytes",
                            "Content-Range": f"bytes */{file_size}",
                        },
                        head_only=head_only,
                    )
                    return
                if end >= file_size:
                    end = file_size - 1

            content_len = (end - start) + 1
            if not head_only:
                if is_pk3:
                    self.server.metrics.record_pk3_range(pk3_name, content_len)
                elif is_demo:
                    self.server.metrics.record_demo(content_len)

            self.send_response(206)
            self._send_cors_and_common_headers()
            self.send_header("Content-Type", content_type)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
            if is_pk3:
                self.send_header("Cache-Control", "public, max-age=86400")
                self.send_header("ETag", etag)
            self.send_header("Content-Length", str(content_len))
            self.end_headers()
            if not head_only:
                try:
                    with open(filepath, "rb") as f:
                        f.seek(start)
                        remaining = content_len
                        while remaining > 0:
                            chunk = f.read(min(65536, remaining))
                            if not chunk:
                                break
                            self.wfile.write(chunk)
                            remaining -= len(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    return
            return

        if not head_only:
            if is_pk3:
                self.server.metrics.record_pk3_full(pk3_name, file_size)
            elif is_demo:
                self.server.metrics.record_demo(file_size)

        self.send_response(200)
        self._send_cors_and_common_headers()
        self.send_header("Content-Type", content_type)
        self.send_header("Accept-Ranges", "bytes")
        if is_pk3:
            self.send_header("Cache-Control", "public, max-age=86400")
            self.send_header("ETag", etag)
        else:
            self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(file_size))
        self.end_headers()
        if not head_only:
            with open(filepath, "rb") as f:
                while True:
                    chunk = f.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)


_JKA_GAMETYPE_LABELS = {
    0: "FFA",
    1: "Holocron",
    2: "Jedi Master",
    3: "Duel",
    4: "Power Duel",
    6: "Team FFA",
    7: "Siege",
    8: "CTF",
    9: "CTY",
}

_JKA_MASTER_SERVERS = [
    ("master.jkhub.org", 29060),
    ("master.ouned.de", 29060),
]

_CTRL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]+")
_COLOR_CODES_RE = re.compile(r"\^[0-9a-zA-Z]")


def _sanitize_jka_text(raw: str) -> str:
    return _CTRL_CHARS_RE.sub("", raw or "").strip()


def _strip_jka_colors(raw: str) -> str:
    return _COLOR_CODES_RE.sub("", _sanitize_jka_text(raw)).strip()


def _parse_host_port(addr: str, default_port: int = 29070) -> Optional[Tuple[str, int]]:
    s = (addr or "").strip()
    if not s:
        return None
    if ":" in s:
        host, port_str = s.rsplit(":", 1)
        try:
            port = int(port_str)
        except ValueError:
            port = default_port
    else:
        host, port = s, default_port
    host = host.strip()
    if not host or port <= 0 or port > 65535:
        return None
    return host, port


def _query_jka_getstatus(
    host: str,
    port: int,
    *,
    display_addr: Optional[str] = None,
    timeout: float = 0.6,
    is_local: bool = False,
    retries: int = 1,
) -> Optional[dict]:
    attempts = max(1, int(retries))
    data = b""
    ping_ms = 1
    got_response = False
    for _attempt in range(attempts):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.settimeout(timeout)
        try:
            t0 = time.monotonic()
            sock.sendto(b"\xff\xff\xff\xffgetstatus\n", (host, port))
            pkt, _ = sock.recvfrom(4096)
            if pkt.startswith(b"\xff\xff\xff\xffstatusResponse"):
                data = pkt
                ping_ms = max(1, int(round((time.monotonic() - t0) * 1000)))
                got_response = True
                break
        except OSError:
            pass
        finally:
            try:
                sock.close()
            except OSError:
                pass
    if not got_response:
        return None
    lines = data.decode("latin1", "replace").split("\n")
    if len(lines) < 2:
        return None
    kv_parts = lines[1].split("\\")
    if kv_parts and kv_parts[0] == "":
        kv_parts = kv_parts[1:]
    info: Dict[str, str] = {}
    for i in range(0, len(kv_parts) - 1, 2):
        info[kv_parts[i].lower()] = kv_parts[i + 1]

    raw_name = _sanitize_jka_text(info.get("sv_hostname", "")) or (display_addr or f"{host}:{port}")
    clean_name = _strip_jka_colors(raw_name) or (display_addr or f"{host}:{port}")
    map_raw = _sanitize_jka_text(info.get("mapname", ""))
    map_short = map_raw[3:] if map_raw.lower().startswith("mp/") else map_raw

    try:
        gt_num = int(info.get("g_gametype", "0"))
    except ValueError:
        gt_num = 0
    gt_label = _JKA_GAMETYPE_LABELS.get(gt_num, f"Mode {gt_num}")

    try:
        max_players = int(info.get("sv_maxclients", "0"))
    except ValueError:
        max_players = 0

    players: List[dict] = []
    humans = 0
    bots = 0
    for pl in lines[2:]:
        pl = pl.strip()
        if not pl:
            continue
        parts = pl.split(" ", 2)
        if len(parts) < 3:
            continue
        try:
            score = int(parts[0])
        except ValueError:
            score = 0
        try:
            p_ping = int(parts[1])
        except ValueError:
            p_ping = 0
        p_raw = _sanitize_jka_text(parts[2].strip('"'))
        is_bot = p_ping == 0
        if is_bot:
            bots += 1
        else:
            humans += 1
        if len(players) < 32:
            players.append(
                {
                    "name": p_raw,
                    "cleanName": _strip_jka_colors(p_raw),
                    "score": score,
                    "ping": p_ping,
                    "isBot": is_bot,
                }
            )

    need_pass = info.get("g_needpass", "0").strip() == "1"
    mod_name = _sanitize_jka_text(info.get("gamename", ""))
    lower_name = clean_name.lower()
    is_featured = bool(is_local or "jactf" in lower_name or "pug" in lower_name)
    addr_str = display_addr or f"{host}:{port}"

    raw_wt_url = _sanitize_jka_text(info.get("wt_url") or info.get("net_wturl") or "")[:256]
    raw_wt_port = (info.get("wt_port") or info.get("net_wtport") or "").strip()
    wt_port_hint: Optional[int] = None
    if raw_wt_port:
        try:
            p_val = int(raw_wt_port)
            if 1 <= p_val <= 65535:
                wt_port_hint = p_val
        except ValueError:
            wt_port_hint = None
    wt_enable_hint = (info.get("net_wtenable") or info.get("wt_enable") or "").strip() == "1"
    wt_hints = None
    if raw_wt_url or wt_port_hint is not None or wt_enable_hint:
        wt_hints = {
            "wtUrl": raw_wt_url,
            "wtPort": wt_port_hint,
            "wtEnable": wt_enable_hint,
        }

    result = {
        "address": addr_str,
        "name": raw_name,
        "cleanName": clean_name,
        "map": map_short,
        "mapRaw": map_raw,
        "gametype": gt_num,
        "gametypeLabel": gt_label,
        "humans": humans,
        "bots": bots,
        "players": humans + bots,
        "maxPlayers": max_players,
        "playerList": players,
        "needPass": need_pass,
        "mod": mod_name,
        "ping": ping_ms,
        "isLocal": bool(is_local),
        "isFeatured": is_featured,
    }
    if wt_hints is not None:
        result["_wtHints"] = wt_hints
    return result


def _query_single_master(m_host: str, m_port: int, timeout: float) -> List[Tuple[str, int]]:
    addrs: List[Tuple[str, int]] = []
    seen = set()
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.settimeout(timeout)
    try:
        sock.sendto(b"\xff\xff\xff\xffgetservers 26 full empty\n", (m_host, m_port))
        deadline = time.monotonic() + timeout * 1.8
        while time.monotonic() < deadline:
            try:
                data, _ = sock.recvfrom(4096)
            except socket.timeout:
                break
            idx = data.find(b"\\")
            hit_eot = False
            while idx != -1 and idx + 4 <= len(data):
                if data[idx + 1 : idx + 4] == b"EOT":
                    hit_eot = True
                    break
                if idx + 7 > len(data):
                    break
                ip = ".".join(str(b) for b in data[idx + 1 : idx + 5])
                port = struct.unpack(">H", data[idx + 5 : idx + 7])[0]
                if port > 0 and (ip, port) not in seen:
                    seen.add((ip, port))
                    addrs.append((ip, port))
                idx += 7
            if hit_eot:
                break
    except OSError:
        pass
    finally:
        try:
            sock.close()
        except OSError:
            pass
    return addrs


def _fetch_master_server_list(
    timeout: float = 0.85,
    master_servers: Optional[List[Tuple[str, int]]] = None,
) -> List[Tuple[str, int]]:
    masters = list(_JKA_MASTER_SERVERS if master_servers is None else master_servers)
    if not masters:
        return []
    if len(masters) == 1:
        return _query_single_master(masters[0][0], masters[0][1], timeout)

    addrs: List[Tuple[str, int]] = []
    seen = set()
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(masters)) as ex:
        futs = [ex.submit(_query_single_master, m_host, m_port, timeout) for m_host, m_port in masters]
        for fut in futs:
            try:
                batch = fut.result()
            except Exception:
                continue
            for item in batch:
                if item not in seen:
                    seen.add(item)
                    addrs.append(item)
    return addrs


_NO_WT_FIELDS = {
    "hasOwnGateway": False,
    "wtUrl": "",
    "wtMode": "",
    "wtCertHash": "",
    "wtRequiresHash": False,
}

_KNOWN_WT_RETENTION_SECONDS = 86400.0
_KNOWN_WT_MAX_ENTRIES = 256


class ServerBrowserCache:
    """Thread-safe cached JKA master + UDP getstatus server browser with WT gateway discovery."""

    def __init__(
        self,
        default_server: str = "",
        default_wt_url: str = "",
        wt_prober=None,
        cache_ttl: float = 20.0,
        min_refresh_interval: float = 4.0,
        wt_positive_ttl: float = 300.0,
        wt_negative_ttl: float = 300.0,
        wt_priority_negative_ttl: float = 45.0,
        wt_stale_ttl: float = 1800.0,
        wt_probe_timeout: float = 1.5,
        wt_probe_concurrency: int = 32,
        keep_warm_interval: float = 60.0,
        master_servers: Optional[List[Tuple[str, int]]] = None,
    ):
        self.default_server = (default_server or "").strip()
        self.default_wt_url = (default_wt_url or "").strip()
        self.wt_prober = wt_prober
        self.cache_ttl = max(5.0, float(cache_ttl))
        self.min_refresh_interval = max(2.0, float(min_refresh_interval))
        self.wt_positive_ttl = max(5.0, float(wt_positive_ttl))
        self.wt_negative_ttl = max(5.0, float(wt_negative_ttl))
        self.wt_priority_negative_ttl = max(5.0, float(wt_priority_negative_ttl))
        self.wt_stale_ttl = max(self.wt_positive_ttl, float(wt_stale_ttl))
        self.wt_probe_timeout = max(0.3, float(wt_probe_timeout))
        self.wt_probe_concurrency = max(1, int(wt_probe_concurrency))
        self.keep_warm_interval = max(5.0, float(keep_warm_interval))
        self.master_servers = master_servers
        self._lock = threading.Lock()
        self._refresh_lock = threading.Lock()
        self._stop_event = threading.Event()
        self._cached_servers: List[dict] = []
        self._server_wt_plans: Dict[str, dict] = {}
        self._wt_endpoint_cache: Dict[Tuple[str, int], dict] = {}
        self._known_wt_servers: Dict[str, float] = {}
        self._wt_probe_pending: bool = False
        self._wt_bg_thread: Optional[threading.Thread] = None
        self._keep_warm_thread: Optional[threading.Thread] = None
        self._updated_at: float = 0.0
        self._last_scan_ms: int = 0

    @staticmethod
    def _server_sort_key(s: dict) -> tuple:
        return (
            0 if s.get("isLocal") else 1,
            0 if s.get("hasOwnGateway") else 1,
            0 if s.get("isFeatured") else 1,
            -int(s.get("humans", 0)),
            -int(s.get("players", 0)),
            int(s.get("ping", 9999)),
            (s.get("cleanName") or "").lower(),
        )

    @staticmethod
    def _wt_probe_priority_key(s: dict) -> tuple:
        gt = int(s.get("gametype", 0))
        humans = int(s.get("humans", 0))
        return (
            0 if s.get("isLocal") else 1,
            0 if s.get("hasOwnGateway") else 1,
            0 if s.get("isFeatured") else 1,
            0 if gt in (8, 9) else 1,
            0 if humans > 0 else 1,
            -humans,
            -int(s.get("players", 0)),
            int(s.get("ping", 9999)),
        )

    def warm_async(self) -> None:
        with self._lock:
            if self._stop_event.is_set():
                return
            if self._keep_warm_thread is not None and self._keep_warm_thread.is_alive():
                return
            t = threading.Thread(target=self._keep_warm_loop, name="jka-server-browser-warm", daemon=True)
            self._keep_warm_thread = t
            t.start()

    def close(self) -> None:
        self._stop_event.set()
        with self._lock:
            kw_t = self._keep_warm_thread
            bg_t = self._wt_bg_thread
        for t in (kw_t, bg_t):
            if t is not None and t.is_alive() and t is not threading.current_thread():
                t.join(timeout=1.5)

    def _keep_warm_loop(self) -> None:
        try:
            if not self._stop_event.is_set():
                self.get_servers(force_refresh=True)
        except Exception:
            pass
        while not self._stop_event.wait(timeout=self.keep_warm_interval):
            if self._stop_event.is_set():
                break
            try:
                self._proactive_refresh_step()
            except Exception:
                pass

    def _proactive_refresh_step(self) -> None:
        if self._stop_event.is_set():
            return
        # 1. Proactively revalidate known-WT / featured / local endpoints approaching freshUntil (< 90s)
        if self.wt_prober is not None:
            plans_to_refresh: List[dict] = []
            now = time.time()
            with self._lock:
                for srv in self._cached_servers:
                    addr = srv.get("address", "")
                    plan = self._server_wt_plans.get(addr)
                    if not plan or not plan.get("isPriority"):
                        continue
                    needs_soon = False
                    s1_healthy_fresh = False
                    for p_host, p_port, _u, _m in plan.get("stage1") or ():
                        ent = self._wt_endpoint_cache.get((p_host.lower(), p_port))
                        if ent is None:
                            needs_soon = True
                            break
                        if ent.get("usable"):
                            if (ent.get("freshUntil", 0.0) - now) < 90.0:
                                needs_soon = True
                                break
                            s1_healthy_fresh = True
                            break
                        if now >= ent.get("freshUntil", 0.0):
                            needs_soon = True
                            break
                    if not needs_soon and not s1_healthy_fresh:
                        for p_host, p_port, _u, _m in plan.get("stage2") or ():
                            ent = self._wt_endpoint_cache.get((p_host.lower(), p_port))
                            if ent is None:
                                needs_soon = True
                                break
                            if ent.get("usable") and (ent.get("freshUntil", 0.0) - now) < 90.0:
                                needs_soon = True
                                break
                            if (not ent.get("usable")) and now >= ent.get("freshUntil", 0.0):
                                needs_soon = True
                                break
                    if needs_soon:
                        plans_to_refresh.append(plan)
            if plans_to_refresh and not self._stop_event.is_set():
                self._probe_plans(plans_to_refresh, retries=1, force_reprobe_expiring_within=90.0)
                with self._lock:
                    now2 = time.time()
                    for srv in self._cached_servers:
                        plan = self._server_wt_plans.get(srv.get("address", ""))
                        if plan is None:
                            continue
                        wt_fields, _ = self._resolve_plan_from_cache_locked(plan, now2)
                        srv.update(wt_fields)
                        if wt_fields.get("hasOwnGateway"):
                            self._record_known_wt_locked(srv.get("address", ""), now2)
                    self._cached_servers.sort(key=self._server_sort_key)

        # 2. Refresh server list when cache_ttl has elapsed so player counts and new servers stay hot
        if not self._stop_event.is_set():
            self.get_servers(force_refresh=False)

    def _record_known_wt_locked(self, addr: str, now: float) -> None:
        a = (addr or "").strip()
        if not a:
            return
        self._known_wt_servers[a] = now
        cutoff = now - _KNOWN_WT_RETENTION_SECONDS
        expired = [k for k, ts in self._known_wt_servers.items() if ts < cutoff]
        for k in expired:
            del self._known_wt_servers[k]
        if len(self._known_wt_servers) > _KNOWN_WT_MAX_ENTRIES:
            oldest = sorted(self._known_wt_servers.items(), key=lambda kv: kv[1])
            for k, _ in oldest[: len(self._known_wt_servers) - _KNOWN_WT_MAX_ENTRIES]:
                del self._known_wt_servers[k]

    def _normalize_advertised_wt_url(
        self, raw_url: str, game_port: int, *, allow_extra: bool = False
    ) -> Optional[Tuple[str, int, str]]:
        if self.wt_prober is None:
            return None
        cleaned = (raw_url or "").strip()
        if not cleaned or len(cleaned) > 256 or any(c.isspace() for c in cleaned):
            return None
        try:
            target_host, target_port, _resolved_ip = self.wt_prober.validate_url(
                cleaned, allow_extra=allow_extra
            )
        except (ProbeError, ValueError):
            return None
        parsed = urllib.parse.urlsplit(cleaned)
        host_fmt = f"[{target_host}]" if (":" in target_host and not target_host.startswith("[")) else target_host
        try:
            explicit_port = parsed.port
        except ValueError:
            return None
        netloc = f"{host_fmt}:{target_port}" if explicit_port is not None else host_fmt
        path = parsed.path if (parsed.path and parsed.path != "/") else f"/jk/{int(game_port)}"
        norm_url = urllib.parse.urlunsplit(("https", netloc, path, parsed.query, ""))
        return target_host, target_port, norm_url

    def _build_wt_plan(
        self,
        addr: str,
        is_local: bool,
        hints: Optional[dict],
        *,
        is_featured: bool = False,
        is_known_wt: bool = False,
    ) -> dict:
        hp = _parse_host_port(addr)
        if hp is None or self.wt_prober is None:
            return {
                "stage1": [],
                "stage2": [],
                "syncPriority": False,
                "isPriority": bool(is_local or is_featured or is_known_wt),
                "allowExtra": bool(is_local),
            }

        host, game_port = hp
        stage1: List[Tuple[str, int, str, str]] = []
        stage2: List[Tuple[str, int, str, str]] = []
        seen = set()
        has_valid_hint = False

        def _add(target_list: List[Tuple[str, int, str, str]], p_host: str, p_port: int, url: str, mode: str) -> bool:
            key = (p_host.lower(), int(p_port))
            if key in seen:
                return False
            seen.add(key)
            target_list.append((p_host, int(p_port), url, mode))
            return True

        # Tier 1: Explicit serverinfo hints (wt_url/net_wturl, wt_port/net_wtport, net_wtenable)
        if isinstance(hints, dict):
            raw_hint_url = (hints.get("wtUrl") or "").strip()
            if raw_hint_url:
                norm = self._normalize_advertised_wt_url(raw_hint_url, game_port, allow_extra=False)
                if norm is not None:
                    h_host, h_port, h_url = norm
                    if _add(stage1, h_host, h_port, h_url, "advertised"):
                        has_valid_hint = True
            hint_port = hints.get("wtPort")
            if isinstance(hint_port, int) and 1 <= hint_port <= 65535:
                try:
                    self.wt_prober.validate_host_port(host, hint_port, allow_extra=bool(is_local))
                except (ProbeError, ValueError):
                    pass
                else:
                    mode = "embedded" if hint_port == game_port else "advertised"
                    if _add(stage1, host, hint_port, _format_wt_url(host, hint_port, game_port), mode):
                        has_valid_hint = True
            if hints.get("wtEnable"):
                try:
                    self.wt_prober.validate_host_port(host, game_port, allow_extra=bool(is_local))
                except (ProbeError, ValueError):
                    pass
                else:
                    if _add(stage1, host, game_port, _format_wt_url(host, game_port, game_port), "embedded"):
                        has_valid_hint = True

        # Tier 2: Embedded single-socket WebTransport on the server's game port (preferred over :4433)
        _add(stage1, host, game_port, _format_wt_url(host, game_port, game_port), "embedded")

        # Tier 3: Co-hosted WebTransport sidecar on :4433
        _add(stage2, host, 4433, _format_wt_url(host, 4433, game_port), "sidecar")

        # Tier 4 (isLocal fallback only): configured default_wt_url if different from Tiers 1..3
        if is_local and self.default_wt_url:
            norm_def = self._normalize_advertised_wt_url(self.default_wt_url, game_port, allow_extra=True)
            if norm_def is not None:
                d_host, d_port, d_url = norm_def
                mode = "embedded" if d_port == game_port else "sidecar"
                _add(stage2, d_host, d_port, d_url, mode)

        return {
            "stage1": stage1,
            "stage2": stage2,
            "syncPriority": bool(is_local or has_valid_hint or is_known_wt),
            "isPriority": bool(is_local or is_featured or is_known_wt or has_valid_hint),
            "allowExtra": bool(is_local),
        }

    def _cache_lookup_locked(
        self, key: Tuple[str, int], now: float
    ) -> Tuple[Optional[dict], bool, bool]:
        """Return (entry_or_none, is_fresh, is_stale_usable) with stale-while-revalidate support."""
        entry = self._wt_endpoint_cache.get(key)
        if entry is None:
            return None, False, False
        if entry.get("usable"):
            not_after = float(entry.get("notAfterEpoch", 0.0))
            if not_after > 0.0 and now >= (not_after - 30.0):
                return None, False, False
            if now < float(entry.get("freshUntil", 0.0)):
                return entry, True, False
            if now < float(entry.get("staleUntil", 0.0)):
                return entry, False, True
            return None, False, False
        if now < float(entry.get("freshUntil", 0.0)):
            return entry, True, False
        return None, False, False

    def _cache_put_endpoints_locked(
        self,
        probed_targets: List[Tuple[str, int]],
        results: Dict[Tuple[str, int], Optional[dict]],
        *,
        priority_keys: Optional[set] = None,
    ) -> None:
        now = time.time()
        for host, port in probed_targets:
            key = (host.lower(), int(port))
            res = results.get(key)
            prev = self._wt_endpoint_cache.get(key)
            is_priority = bool(priority_keys and key in priority_keys)

            if isinstance(res, dict) and res.get("ok") and res.get("browserUsable"):
                rem = float(res.get("remainingSeconds", self.wt_positive_ttl))
                not_after = float(res.get("notAfterEpoch", now + rem))
                fresh_ttl = min(self.wt_positive_ttl, max(10.0, rem - 60.0))
                stale_ttl = min(self.wt_stale_ttl, max(60.0, rem - 60.0))
                self._wt_endpoint_cache[key] = {
                    "usable": True,
                    "certHash": str(res.get("certHashBase64") or ""),
                    "requiresHash": bool(res.get("requiresHash", False)),
                    "freshUntil": now + fresh_ttl,
                    "staleUntil": now + stale_ttl,
                    "consecutiveFails": 0,
                    "lastGoodAt": now,
                    "probedAt": now,
                    "notAfterEpoch": not_after,
                }
                continue

            # Explicit cert invalidity/expiry must NOT be masked by transient hysteresis
            cert_invalid = (
                isinstance(res, dict)
                and res.get("ok")
                and (not res.get("isCurrentlyValid", True) or bool(res.get("warning")))
            )
            prev_usable = bool(prev and prev.get("usable"))
            prev_not_after = float(prev.get("notAfterEpoch", 0.0)) if prev else 0.0
            prev_cert_ok = (prev_not_after <= 0.0) or (now < (prev_not_after - 30.0))
            prev_within_stale = bool(prev and now < float(prev.get("staleUntil", 0.0)))
            next_fails = (int(prev.get("consecutiveFails", 0)) + 1) if prev else 1

            # Hysteresis: on 1st transient failure of a previously usable endpoint within staleUntil,
            # preserve usable=True with a short 30s retry window so one dropped UDP packet never hides it.
            if prev_usable and prev_within_stale and prev_cert_ok and not cert_invalid and next_fails == 1:
                updated = dict(prev)
                updated["consecutiveFails"] = 1
                updated["freshUntil"] = now + 30.0
                updated["probedAt"] = now
                self._wt_endpoint_cache[key] = updated
            else:
                was_ever_good = bool(prev and float(prev.get("lastGoodAt", 0.0)) > 0.0)
                neg_ttl = self.wt_priority_negative_ttl if (is_priority or was_ever_good) else self.wt_negative_ttl
                self._wt_endpoint_cache[key] = {
                    "usable": False,
                    "certHash": "",
                    "requiresHash": False,
                    "freshUntil": now + neg_ttl,
                    "staleUntil": now + neg_ttl,
                    "consecutiveFails": next_fails,
                    "lastGoodAt": float(prev.get("lastGoodAt", 0.0)) if prev else 0.0,
                    "probedAt": now,
                    "notAfterEpoch": 0.0,
                }

    def _resolve_plan_from_cache_locked(self, plan: dict, now: float) -> Tuple[dict, bool]:
        stage1 = plan.get("stage1") or ()
        stage2 = plan.get("stage2") or ()
        if not stage1 and not stage2:
            return dict(_NO_WT_FIELDS), False

        provisional: Optional[dict] = None
        saw_needs_probe_s1 = False
        for p_host, p_port, wt_url, wt_mode in stage1:
            entry, _is_fresh, is_stale_usable = self._cache_lookup_locked((p_host.lower(), p_port), now)
            if entry is None:
                saw_needs_probe_s1 = True
                continue
            if entry.get("usable"):
                fields = {
                    "hasOwnGateway": True,
                    "wtUrl": wt_url,
                    "wtMode": wt_mode,
                    "wtCertHash": entry.get("certHash", ""),
                    "wtRequiresHash": bool(entry.get("requiresHash", False)),
                }
                if not saw_needs_probe_s1:
                    return fields, bool(is_stale_usable)
                if provisional is None:
                    provisional = fields

        if saw_needs_probe_s1:
            return (provisional if provisional is not None else dict(_NO_WT_FIELDS)), True

        # All stage1 candidates were fresh negative; evaluate stage2
        saw_needs_probe_s2 = False
        for p_host, p_port, wt_url, wt_mode in stage2:
            entry, _is_fresh, is_stale_usable = self._cache_lookup_locked((p_host.lower(), p_port), now)
            if entry is None:
                saw_needs_probe_s2 = True
                continue
            if entry.get("usable"):
                fields = {
                    "hasOwnGateway": True,
                    "wtUrl": wt_url,
                    "wtMode": wt_mode,
                    "wtCertHash": entry.get("certHash", ""),
                    "wtRequiresHash": bool(entry.get("requiresHash", False)),
                }
                if not saw_needs_probe_s2:
                    return fields, bool(is_stale_usable)
                if provisional is None:
                    provisional = fields

        if saw_needs_probe_s2:
            return (provisional if provisional is not None else dict(_NO_WT_FIELDS)), True

        return dict(_NO_WT_FIELDS), False

    def _probe_plans(
        self,
        plans: List[dict],
        *,
        retries: Optional[int] = None,
        force_reprobe_expiring_within: float = 0.0,
    ) -> None:
        if self.wt_prober is None or not plans or self._stop_event.is_set():
            return

        def _needs_wire_probe_locked(key: Tuple[str, int], now: float) -> bool:
            entry, is_fresh, _is_stale = self._cache_lookup_locked(key, now)
            if not is_fresh:
                return True
            if (
                force_reprobe_expiring_within > 0.0
                and entry is not None
                and entry.get("usable")
                and (float(entry.get("freshUntil", 0.0)) - now) < force_reprobe_expiring_within
            ):
                return True
            return False

        def _probe_group(
            targets: List[Tuple[str, int]],
            *,
            allow_extra: bool,
            base_retries: int,
            prio_retries: int,
            priority_keys: set,
        ) -> None:
            if not targets or self._stop_event.is_set():
                return

            def _on_live_hit(key: Tuple[str, int], res: Optional[dict]) -> None:
                if not (isinstance(res, dict) and res.get("ok") and res.get("browserUsable")):
                    return
                with self._lock:
                    self._cache_put_endpoints_locked([key], {key: res}, priority_keys=priority_keys)
                    now_hit = time.time()
                    changed = False
                    for srv in self._cached_servers:
                        addr = srv.get("address", "")
                        plan = self._server_wt_plans.get(addr)
                        if plan is None:
                            continue
                        wt_fields, _ = self._resolve_plan_from_cache_locked(plan, now_hit)
                        if wt_fields.get("hasOwnGateway"):
                            if not srv.get("hasOwnGateway") or srv.get("wtUrl") != wt_fields.get("wtUrl"):
                                srv.update(wt_fields)
                                changed = True
                            self._record_known_wt_locked(addr, now_hit)
                    if changed:
                        self._cached_servers.sort(key=self._server_sort_key)

            res = self.wt_prober.probe_batch(
                targets,
                timeout=self.wt_probe_timeout,
                concurrency=self.wt_probe_concurrency,
                allow_extra=allow_extra,
                retries=base_retries,
                retry_targets=priority_keys if prio_retries > base_retries else None,
                priority_retries=prio_retries,
                bypass_cache=True,
                retry_missing_settings=True,
                on_result=_on_live_hit,
            )
            with self._lock:
                self._cache_put_endpoints_locked(targets, res, priority_keys=priority_keys)

        def _dispatch_buckets(
            pub_prio: List[Tuple[str, int]],
            pub_norm: List[Tuple[str, int]],
            ext_prio: List[Tuple[str, int]],
            ext_norm: List[Tuple[str, int]],
            priority_keys: set,
        ) -> None:
            prio_r = 1 if retries is None else max(0, int(retries))
            norm_r = 0 if retries is None else max(0, int(retries))
            pub_all = pub_prio + pub_norm
            ext_all = ext_prio + ext_norm
            _probe_group(
                pub_all,
                allow_extra=False,
                base_retries=norm_r,
                prio_retries=prio_r,
                priority_keys=priority_keys,
            )
            _probe_group(
                ext_all,
                allow_extra=True,
                base_retries=norm_r,
                prio_retries=prio_r,
                priority_keys=priority_keys,
            )

        # Stage 1: explicit hints + embedded game ports
        s1_pub_prio: List[Tuple[str, int]] = []
        s1_pub_norm: List[Tuple[str, int]] = []
        s1_ext_prio: List[Tuple[str, int]] = []
        s1_ext_norm: List[Tuple[str, int]] = []
        prio_keys_s1 = set()
        seen_s1 = set()
        now = time.time()
        with self._lock:
            for plan in plans:
                if plan.get("isPriority"):
                    for p_host, p_port, _u, _m in plan.get("stage1") or ():
                        prio_keys_s1.add((p_host.lower(), p_port))
            for plan in plans:
                allow_extra = bool(plan.get("allowExtra"))
                for p_host, p_port, _u, _m in plan.get("stage1") or ():
                    key = (p_host.lower(), p_port)
                    if not _needs_wire_probe_locked(key, now):
                        continue
                    dedup_key = (allow_extra, key)
                    if dedup_key in seen_s1:
                        continue
                    seen_s1.add(dedup_key)
                    is_p = key in prio_keys_s1
                    if allow_extra:
                        (s1_ext_prio if is_p else s1_ext_norm).append((p_host, p_port))
                    else:
                        (s1_pub_prio if is_p else s1_pub_norm).append((p_host, p_port))
        _dispatch_buckets(s1_pub_prio, s1_pub_norm, s1_ext_prio, s1_ext_norm, prio_keys_s1)

        # Stage 2: co-hosted :4433 sidecars (+ default_wt_url for isLocal) ONLY for stage1 misses
        s2_pub_prio: List[Tuple[str, int]] = []
        s2_pub_norm: List[Tuple[str, int]] = []
        s2_ext_prio: List[Tuple[str, int]] = []
        s2_ext_norm: List[Tuple[str, int]] = []
        prio_keys_s2 = set()
        seen_s2 = set()
        now2 = time.time()
        with self._lock:
            for plan in plans:
                if plan.get("isPriority"):
                    for p_host, p_port, _u, _m in plan.get("stage2") or ():
                        prio_keys_s2.add((p_host.lower(), p_port))
            for plan in plans:
                # Skip stage2 if stage1 already has a usable gateway (fresh or hysteresis-retained)
                s1_hit = False
                for p_host, p_port, _u, _m in plan.get("stage1") or ():
                    ent, _fr, _st = self._cache_lookup_locked((p_host.lower(), p_port), now2)
                    if ent is not None and ent.get("usable"):
                        s1_hit = True
                        break
                if s1_hit:
                    continue
                allow_extra = bool(plan.get("allowExtra"))
                for p_host, p_port, _u, _m in plan.get("stage2") or ():
                    key = (p_host.lower(), p_port)
                    if not _needs_wire_probe_locked(key, now2):
                        continue
                    dedup_key = (allow_extra, key)
                    if dedup_key in seen_s2:
                        continue
                    seen_s2.add(dedup_key)
                    is_p = key in prio_keys_s2
                    if allow_extra:
                        (s2_ext_prio if is_p else s2_ext_norm).append((p_host, p_port))
                    else:
                        (s2_pub_prio if is_p else s2_pub_norm).append((p_host, p_port))
        _dispatch_buckets(s2_pub_prio, s2_pub_norm, s2_ext_prio, s2_ext_norm, prio_keys_s2)

    def _ensure_wt_bg_thread_locked(self) -> None:
        if self.wt_prober is None or self._stop_event.is_set():
            self._wt_probe_pending = False
            return
        if self._wt_bg_thread is not None and self._wt_bg_thread.is_alive():
            return
        t = threading.Thread(target=self._wt_bg_worker, name="jka-server-wt-probe", daemon=True)
        self._wt_bg_thread = t
        t.start()

    def _wt_bg_worker(self) -> None:
        first_wave = True
        while not self._stop_event.is_set():
            with self._lock:
                now = time.time()
                pending_items = []
                for srv in self._cached_servers:
                    plan = self._server_wt_plans.get(srv.get("address", ""))
                    if not plan:
                        continue
                    _, needs_probe = self._resolve_plan_from_cache_locked(plan, now)
                    if needs_probe:
                        pending_items.append((srv, plan))
                if not pending_items:
                    self._wt_probe_pending = False
                    self._wt_bg_thread = None
                    return
                pending_items.sort(key=lambda pair: self._wt_probe_priority_key(pair[0]))
                batch_size = self.wt_probe_concurrency if first_wave else (self.wt_probe_concurrency * 2)
                wave_plans = [plan for _, plan in pending_items[:batch_size]]
                first_wave = False

            try:
                self._probe_plans(wave_plans)
            except Exception:
                pass

            if self._stop_event.is_set():
                with self._lock:
                    self._wt_probe_pending = False
                    self._wt_bg_thread = None
                return

            with self._lock:
                now = time.time()
                any_still_pending = False
                for srv in self._cached_servers:
                    plan = self._server_wt_plans.get(srv.get("address", ""))
                    if plan is None:
                        continue
                    wt_fields, needs_probe = self._resolve_plan_from_cache_locked(plan, now)
                    srv.update(wt_fields)
                    if wt_fields.get("hasOwnGateway"):
                        self._record_known_wt_locked(srv.get("address", ""), now)
                    if needs_probe:
                        any_still_pending = True
                self._cached_servers.sort(key=self._server_sort_key)
                self._wt_probe_pending = any_still_pending
                if not any_still_pending:
                    self._wt_bg_thread = None
                    return

    def _expire_priority_negatives_locked(self, now: float, min_age: float = 15.0) -> None:
        """Expire negative cache entries older than min_age for local/featured/known-WT servers."""
        prio_endpoints = set()
        default_hp = _parse_host_port(self.default_server)
        if default_hp is not None:
            prio_endpoints.add((default_hp[0].lower(), default_hp[1]))
            prio_endpoints.add((default_hp[0].lower(), 4433))
        for addr in self._known_wt_servers:
            hp = _parse_host_port(addr)
            if hp is not None:
                prio_endpoints.add((hp[0].lower(), hp[1]))
                prio_endpoints.add((hp[0].lower(), 4433))
        for srv in self._cached_servers:
            if srv.get("isLocal") or srv.get("isFeatured") or srv.get("address") in self._known_wt_servers:
                plan = self._server_wt_plans.get(srv.get("address", ""))
                if plan:
                    for stage in (plan.get("stage1") or (), plan.get("stage2") or ()):
                        for p_host, p_port, _u, _m in stage:
                            prio_endpoints.add((p_host.lower(), p_port))

        for key in prio_endpoints:
            ent = self._wt_endpoint_cache.get(key)
            if ent is not None and (not ent.get("usable")):
                if (now - float(ent.get("probedAt", 0.0))) >= min_age:
                    ent["freshUntil"] = 0.0

    def get_servers(self, force_refresh: bool = False) -> dict:
        now = time.time()
        with self._lock:
            age = now - self._updated_at
            has_cache = self._updated_at > 0
            if has_cache and not force_refresh and age < self.cache_ttl:
                return self._build_response(cached=True)
            if has_cache and force_refresh and age < self.min_refresh_interval:
                return self._build_response(cached=True)

        with self._refresh_lock:
            now = time.time()
            with self._lock:
                age = now - self._updated_at
                has_cache = self._updated_at > 0
                if has_cache and not force_refresh and age < self.cache_ttl:
                    return self._build_response(cached=True)
                if has_cache and force_refresh and age < self.min_refresh_interval:
                    return self._build_response(cached=True)
                if force_refresh:
                    self._expire_priority_negatives_locked(now, min_age=15.0)

            t0 = time.monotonic()
            servers, plans_by_addr, any_pending = self._scan_all()
            scan_ms = int(round((time.monotonic() - t0) * 1000))
            with self._lock:
                self._cached_servers = servers
                self._server_wt_plans = plans_by_addr
                self._updated_at = time.time()
                self._last_scan_ms = scan_ms
                self._wt_probe_pending = bool(any_pending and self.wt_prober is not None)
                if self._wt_probe_pending:
                    self._ensure_wt_bg_thread_locked()
                return self._build_response(cached=False)

    def _build_response(self, cached: bool) -> dict:
        servers_copy = [dict(s) for s in self._cached_servers]
        wt_count = sum(1 for s in servers_copy if s.get("hasOwnGateway"))
        return {
            "ok": True,
            "cached": cached,
            "updatedAt": int(self._updated_at * 1000),
            "scanMs": self._last_scan_ms,
            "defaultServer": self.default_server,
            "wtProbePending": bool(self._wt_probe_pending),
            "wtGatewayCount": wt_count,
            "servers": servers_copy,
        }

    def _scan_all(self) -> Tuple[List[dict], Dict[str, dict], bool]:
        default_hp = _parse_host_port(self.default_server)
        master_addrs = _fetch_master_server_list(master_servers=self.master_servers)
        now = time.time()
        with self._lock:
            cutoff = now - _KNOWN_WT_RETENTION_SECONDS
            known_wt_set = {
                addr for addr, ts in self._known_wt_servers.items() if ts >= cutoff
            }

        # (host, port, display_addr, is_local, is_known_wt)
        targets: List[Tuple[str, int, str, bool, bool]] = []
        seen_display = set()

        if default_hp is not None:
            d_host, d_port = default_hp
            disp = f"{d_host}:{d_port}"
            seen_display.add(disp)
            targets.append((d_host, d_port, disp, True, disp in known_wt_set))

        # Always retain previously-known WT servers even if a master heartbeat temporarily dropped them
        for known_addr in sorted(known_wt_set):
            hp = _parse_host_port(known_addr)
            if hp is None:
                continue
            k_host, k_port = hp
            disp = f"{k_host}:{k_port}"
            if disp in seen_display:
                continue
            seen_display.add(disp)
            targets.append((k_host, k_port, disp, False, True))

        for ip, port in master_addrs:
            disp = f"{ip}:{port}"
            if disp in seen_display:
                continue
            seen_display.add(disp)
            targets.append((ip, port, disp, False, False))

        def _query_target(item: Tuple[str, int, str, bool, bool]) -> Optional[dict]:
            host, port, disp, is_local, is_known_wt = item
            is_prio = is_local or is_known_wt
            q_timeout = 0.65 if is_prio else 0.55
            q_retries = 2 if is_prio else 1
            res = _query_jka_getstatus(
                host, port, display_addr=disp, timeout=q_timeout, is_local=is_local, retries=q_retries
            )
            if res is None and is_local and host != "127.0.0.1":
                res = _query_jka_getstatus(
                    "127.0.0.1", port, display_addr=disp, timeout=q_timeout, is_local=True, retries=q_retries
                )
            return res

        raw_results: List[dict] = []
        if targets:
            workers = min(64, max(4, len(targets)))
            with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
                for res in ex.map(_query_target, targets):
                    if res is not None:
                        raw_results.append(res)

        plans_by_addr: Dict[str, dict] = {}
        sync_plans: List[dict] = []
        results: List[dict] = []
        for res in raw_results:
            hints = res.pop("_wtHints", None)
            addr = res.get("address", "")
            is_local = bool(res.get("isLocal"))
            is_featured = bool(res.get("isFeatured"))
            is_known_wt = addr in known_wt_set
            plan = self._build_wt_plan(
                addr,
                is_local,
                hints,
                is_featured=is_featured,
                is_known_wt=is_known_wt,
            )
            plans_by_addr[addr] = plan
            if plan.get("syncPriority"):
                sync_plans.append(plan)
            results.append(res)

        if self.wt_prober is not None and sync_plans:
            self._probe_plans(sync_plans, retries=1)

        any_pending = False
        now_done = time.time()
        with self._lock:
            for srv in results:
                plan = plans_by_addr.get(srv.get("address", ""))
                if self.wt_prober is None or plan is None:
                    srv.update(_NO_WT_FIELDS)
                    continue
                wt_fields, needs_probe = self._resolve_plan_from_cache_locked(plan, now_done)
                srv.update(wt_fields)
                if wt_fields.get("hasOwnGateway"):
                    self._record_known_wt_locked(srv.get("address", ""), now_done)
                if needs_probe:
                    any_pending = True

        results.sort(key=self._server_sort_key)
        return results, plans_by_addr, any_pending


class OpenJKHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True

    def __init__(
        self,
        server_address,
        RequestHandlerClass,
        web_dir,
        pk3_dirs,
        demo_dirs,
        wt_url="https://127.0.0.1:4433/jk/29070",
        wt_lan_url="",
        wt_lan_net=None,
        wt_lan_explicit=False,
        wt_server="127.0.0.1:29070",
        wt_hash_file="",
        wt_prober=None,
        dl_cache_dir="",
        allow_private_fetch=False,
        master_servers=None,
        warm_server_browser=True,
    ):
        super().__init__(server_address, RequestHandlerClass)
        self.web_dir = web_dir
        self.pk3_dirs = list(pk3_dirs)
        self.demo_dirs = demo_dirs
        self.wt_url = wt_url
        self.wt_lan_url = wt_lan_url
        self.wt_lan_net = wt_lan_net
        self.wt_lan_explicit = bool(wt_lan_explicit)
        self.wt_server = wt_server
        self.wt_hash_file = wt_hash_file
        self.wt_prober = wt_prober
        self.dl_cache_dir = dl_cache_dir
        self.allow_private_fetch = allow_private_fetch
        if self.dl_cache_dir:
            try:
                os.makedirs(self.dl_cache_dir, exist_ok=True)
            except OSError as exc:
                print(f"[WARN] Could not create dl_cache_dir {self.dl_cache_dir}: {exc}", flush=True)
            if self.dl_cache_dir not in self.pk3_dirs:
                self.pk3_dirs.append(self.dl_cache_dir)
        self.metrics = MetricsStore()
        self.manifest_lock = threading.Lock()
        self._dl_locks_guard = threading.Lock()
        self._dl_locks = {}
        self.manifest = build_manifest(self.pk3_dirs, demo_dirs)
        self.newmod_pk3_dirs = [os.path.join(self.web_dir, "newmod-assets")] + list(self.pk3_dirs)
        self.newmod_manifest_pk3s = build_newmod_pk3_entries(self.newmod_pk3_dirs)
        self._mp_prefetch_lock = threading.Lock()
        self._mp_prefetch_cache: Dict[tuple, dict] = {}
        self._map_prefetch_cache: Dict[tuple, dict] = {}
        self.server_browser = ServerBrowserCache(
            default_server=self.wt_server,
            default_wt_url=self.wt_url,
            wt_prober=self.wt_prober,
            master_servers=master_servers,
        )
        if warm_server_browser:
            self.server_browser.warm_async()

    def server_close(self):
        browser = getattr(self, "server_browser", None)
        if browser is not None:
            try:
                browser.close()
            except Exception:
                pass
        super().server_close()

    def get_mp_prefetch_ranges(self, enable_newmod: bool = False) -> dict:
        resolved_pk3s, cache_key = _resolve_mp_prefetch_pk3s(
            self.pk3_dirs, self.newmod_pk3_dirs, bool(enable_newmod)
        )
        with self._mp_prefetch_lock:
            cached = self._mp_prefetch_cache.get(cache_key)
            if cached is not None:
                return cached
        computed = build_mp_prefetch_ranges(resolved_pk3s, bool(enable_newmod))
        with self._mp_prefetch_lock:
            # Drop stale entries for the same mod flag when PK3 mtimes/sizes change
            stale = [k for k in self._mp_prefetch_cache if k[0] == cache_key[0] and k != cache_key]
            for k in stale:
                del self._mp_prefetch_cache[k]
            self._mp_prefetch_cache[cache_key] = computed
        return computed

    def get_map_prefetch_ranges(self, raw_map: str) -> dict:
        norm_map = normalize_map_query(raw_map)
        if not norm_map:
            return {"ok": True, "found": False, "map": ""}
        with self._mp_prefetch_lock:
            cached_pair = self._map_prefetch_cache.get(norm_map)
        if cached_pair is not None:
            cached_key, cached_payload = cached_pair
            _, pk3_name_l, cached_size, cached_mtime = cached_key
            pk3_path = resolve_pk3_path(cached_payload.get("pk3", ""), self.pk3_dirs)
            if pk3_path:
                try:
                    st = os.stat(pk3_path)
                    if int(st.st_size) == cached_size and int(st.st_mtime_ns) == cached_mtime:
                        return cached_payload
                except OSError:
                    pass
        with self.manifest_lock:
            pk3s_snapshot = list(self.manifest.get("pk3s", []))
        computed, cache_key = build_map_prefetch_ranges(norm_map, pk3s_snapshot, self.pk3_dirs)
        if cache_key is not None:
            with self._mp_prefetch_lock:
                self._map_prefetch_cache[norm_map] = (cache_key, computed)
        return computed

    def _get_dl_lock(self, key: str) -> threading.Lock:
        with self._dl_locks_guard:
            lock = self._dl_locks.get(key)
            if lock is None:
                lock = threading.Lock()
                self._dl_locks[key] = lock
            return lock

    def _find_manifest_pk3(self, name_lower: str) -> Optional[dict]:
        with self.manifest_lock:
            for item in self.manifest.get("pk3s", []):
                if (item.get("name") or "").lower() == name_lower:
                    return dict(item)
        return None

    def _register_manifest_pk3(self, entry: dict) -> None:
        name_lower = (entry.get("name") or "").lower()
        with self.manifest_lock:
            pk3s = self.manifest.setdefault("pk3s", [])
            for idx, item in enumerate(pk3s):
                if (item.get("name") or "").lower() == name_lower:
                    pk3s[idx] = entry
                    return
            pk3s.append(entry)

    def fetch_remote_pk3(
        self,
        raw_file: str,
        raw_base: str = "",
        raw_fallback: str = "",
        raw_referer: str = "",
        direct: bool = False,
        progress_cb=None,
    ) -> dict:
        if not raw_file:
            raise FetchPk3Error("Missing 'file' parameter", status_code=400)
        fname = raw_file.strip()
        if not is_safe_filename(fname) or not SAFE_PK3_NAME_RE.match(fname):
            raise FetchPk3Error(f"Invalid PK3 filename: {raw_file}", status_code=400)

        name_lower = fname.lower()
        if name_lower in BASE_INIT_NAMES:
            existing = self._find_manifest_pk3(name_lower)
            if existing:
                return {"ok": True, "cached": True, "pk3": existing}
            raise FetchPk3Error("Core base assets cannot be fetched remotely", status_code=403)

        # Validate caller-provided base/fallback syntax before checking cache or fetching
        bases = []
        seen_bases = set()
        for raw_u in (raw_base, raw_fallback):
            if raw_u and raw_u.strip():
                norm_u = _normalize_dl_base(raw_u)
                if norm_u.lower() not in seen_bases:
                    seen_bases.add(norm_u.lower())
                    bases.append(norm_u)
        if not direct and DEFAULT_FASTDL_FALLBACK.lower() not in seen_bases:
            bases.append(DEFAULT_FASTDL_FALLBACK)
        if not bases:
            raise FetchPk3Error("Missing download base URL", status_code=400)

        # Check existing local/cached PK3s (fast path)
        existing_path = resolve_pk3_path(fname, self.pk3_dirs)
        if existing_path and os.path.isfile(existing_path):
            existing_name = os.path.basename(existing_path)
            entry = self._find_manifest_pk3(existing_name.lower())
            if entry is None:
                entry = inspect_pk3_central_dir(existing_path, display_name=existing_name)
                self._register_manifest_pk3(entry)
            return {"ok": True, "cached": True, "pk3": entry}

        if not self.dl_cache_dir:
            raise FetchPk3Error("Remote PK3 cache directory is not configured", status_code=501)

        referer = _sanitize_referer(raw_referer)
        lock = self._get_dl_lock(name_lower)
        with lock:
            # Re-check after acquiring per-file lock
            existing_path = resolve_pk3_path(fname, self.pk3_dirs)
            if existing_path and os.path.isfile(existing_path):
                existing_name = os.path.basename(existing_path)
                entry = self._find_manifest_pk3(existing_name.lower())
                if entry is None:
                    entry = inspect_pk3_central_dir(existing_path, display_name=existing_name)
                    self._register_manifest_pk3(entry)
                return {"ok": True, "cached": True, "pk3": entry}

            os.makedirs(self.dl_cache_dir, exist_ok=True)
            encoded_file = urllib.parse.quote(fname, safe="._-")
            candidate_urls = []
            for base_url in bases:
                base_lower = base_url.lower()
                if direct:
                    candidate_urls.append(f"{base_url}{encoded_file}")
                    if not base_lower.endswith("/base/"):
                        candidate_urls.append(f"{base_url}base/{encoded_file}")
                elif base_lower.endswith("/base/"):
                    candidate_urls.append(f"{base_url}{encoded_file}")
                elif ".php/" in base_lower:
                    candidate_urls.append(f"{base_url}base/{encoded_file}")
                else:
                    candidate_urls.append(f"{base_url}base/{encoded_file}")
                    candidate_urls.append(f"{base_url}{encoded_file}")

            last_err = FetchPk3Error(f"Could not download {fname}", status_code=404)
            tmp_path = os.path.join(self.dl_cache_dir, f".tmp-{uuid.uuid4().hex}-{fname}")
            try:
                for cand_url in candidate_urls:
                    try:
                        final_url, byte_count = _safe_download_zip_to_temp(
                            cand_url,
                            tmp_path,
                            referer=referer,
                            allow_private=self.allow_private_fetch,
                            progress_cb=progress_cb,
                        )
                        if not zipfile.is_zipfile(tmp_path):
                            raise FetchPk3Error(f"Downloaded file from {final_url} is not a valid ZIP archive", status_code=502)
                        with zipfile.ZipFile(tmp_path, "r") as zf:
                            if len(zf.infolist()) == 0:
                                raise FetchPk3Error(f"Downloaded PK3 from {final_url} is empty", status_code=502)
                        final_path = os.path.join(self.dl_cache_dir, fname)
                        os.replace(tmp_path, final_path)
                        entry = inspect_pk3_central_dir(final_path, display_name=fname)
                        self._register_manifest_pk3(entry)
                        print(
                            f"[OpenJK FastDL] Cached {fname} ({byte_count} bytes, maps={entry.get('maps')}, checksum={entry.get('checksum')}) from {final_url}",
                            flush=True,
                        )
                        return {
                            "ok": True,
                            "cached": False,
                            "source": final_url,
                            "pk3": entry,
                        }
                    except FetchPk3Error as exc:
                        if os.path.exists(tmp_path):
                            try:
                                os.unlink(tmp_path)
                            except OSError:
                                pass
                        # Immediately fail on SSRF policy violations (403)
                        if exc.status_code == 403:
                            raise
                        last_err = exc
                        continue
            finally:
                if os.path.exists(tmp_path):
                    try:
                        os.unlink(tmp_path)
                    except OSError:
                        pass

            raise last_err


def _is_loopback_bind(host: str) -> bool:
    h = (host or "").strip().lower()
    if h == "localhost":
        return True
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


def main():
    parser = argparse.ArgumentParser(description="OpenJK WebAssembly HTTP Range & Demo Server")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8080, help="Bind port (default: 8080)")
    parser.add_argument("--root", default=DEFAULT_ROOT, help="Project root directory")
    parser.add_argument("--web-dir", default=DEFAULT_WEB_DIR, help="Web assets directory")
    parser.add_argument("--assets-dir", action="append", default=[], help="Additional .pk3 directory (repeatable)")
    parser.add_argument(
        "--dl-cache-dir",
        default="/tmp/openjk-pk3-cache",
        help="Writable cache directory for auto-downloaded remote .pk3 maps",
    )
    parser.add_argument("--demos-dir", default="", help="Additional .dm_26 directory")
    parser.add_argument("--wt-url", default="https://127.0.0.1:4433/jk/29070", help="Default WebTransport URL")
    parser.add_argument(
        "--wt-lan-url",
        default="",
        help="Optional RFC1918 LAN WebTransport URL returned to verified LAN clients (auto-derived from --wt-probe-also-allow if omitted)",
    )
    parser.add_argument("--wt-server", default="127.0.0.1:29070", help="Default target JKA server address")
    parser.add_argument(
        "--wt-hash-file",
        default=os.path.join(DEFAULT_WEB_DIR, ".wt-dev-cert-hash.json"),
        help="Optional fallback dev cert SHA-256 JSON file produced by wt_sidecar.py",
    )
    parser.add_argument(
        "--wt-probe-allow",
        action="append",
        help="Optional strict IP/CIDR/hostname allowlist for /api/wt-probe (repeatable)",
    )
    parser.add_argument(
        "--wt-probe-also-allow",
        action="append",
        help="Additional IP/CIDR/hostname permitted alongside public IPs under --wt-probe-public-only",
    )
    parser.add_argument(
        "--wt-probe-public-only",
        action="store_true",
        help="Block loopback/private targets in /api/wt-probe and /api/fetch-pk3 (recommended behind public nginx)",
    )
    parser.add_argument(
        "--wt-probe-allow-private",
        action="store_true",
        help="Allow loopback/private targets in /api/wt-probe and /api/fetch-pk3 even on non-loopback bind",
    )
    parser.add_argument(
        "--wt-probe-ttl",
        type=float,
        default=60.0,
        help="Cache TTL in seconds for /api/wt-probe results (default: 60)",
    )
    parser.add_argument(
        "--wt-probe-timeout",
        type=float,
        default=3.5,
        help="QUIC handshake timeout in seconds for /api/wt-probe (default: 3.5)",
    )
    args = parser.parse_args()

    pk3_dirs = list(args.assets_dir or []) + DEFAULT_PK3_DIRS
    demo_dirs = ([args.demos_dir] if args.demos_dir else []) + DEFAULT_DEMO_DIRS

    allow_private = (
        False
        if args.wt_probe_public_only
        else (True if args.wt_probe_allow_private else _is_loopback_bind(args.host))
    )
    wt_prober = None
    if WebTransportProber is not None:
        wt_prober = WebTransportProber(
            allow_private=allow_private,
            allowlist=args.wt_probe_allow or [],
            extra_allow=args.wt_probe_also_allow or [],
            cache_ttl=args.wt_probe_ttl,
            timeout=args.wt_probe_timeout,
        )

    wt_lan_url, wt_lan_net = _derive_wt_lan_config(
        args.wt_url,
        explicit_wt_lan_url=args.wt_lan_url,
        extra_allow=args.wt_probe_also_allow or [],
    )

    httpd = OpenJKHTTPServer(
        (args.host, args.port),
        OpenJKRequestHandler,
        web_dir=args.web_dir,
        pk3_dirs=pk3_dirs,
        demo_dirs=demo_dirs,
        wt_url=args.wt_url,
        wt_lan_url=wt_lan_url,
        wt_lan_net=wt_lan_net,
        wt_lan_explicit=bool((args.wt_lan_url or "").strip()),
        wt_server=args.wt_server,
        wt_hash_file=args.wt_hash_file,
        wt_prober=wt_prober,
        dl_cache_dir=args.dl_cache_dir,
        allow_private_fetch=allow_private,
    )
    print(f"OpenJK Web Server listening on http://{args.host}:{args.port} (pk3s={len(httpd.manifest.get('pk3s', []))})", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        if wt_prober is not None:
            wt_prober.close()
        httpd.server_close()


if __name__ == "__main__":
    main()
