use crate::policy::{peer_ip_to_ipv4_bytes, unwrap_ipv4_mapped};
use anyhow::{Context as _, Result};
use dashmap::DashMap;
use quinn::udp::{RecvMeta, Transmit};
use quinn::{AsyncUdpSocket, ConnectionId, ConnectionIdGenerator, UdpPoller};
use ring::rand::{SecureRandom, SystemRandom};
use socket2::{Domain, Protocol, SockRef, Socket, Type};
use std::collections::VecDeque;
use std::fmt;
use std::future::Future;
use std::io::{self, IoSliceMut};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4, SocketAddrV6};
use std::os::fd::{AsRawFd, RawFd};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{ready, Context, Poll};
use std::time::{Duration, Instant};

/// QUIC v1 (RFC 9000) and QUIC v2 (RFC 9369) wire version identifiers.
pub const QUIC_V1: u32 = 0x0000_0001;
pub const QUIC_V2: u32 = 0x6b33_43cf;

/// RFC 9000 §14.1: Client Initial UDP datagrams MUST be at least 1200 bytes.
pub const QUIC_INITIAL_MIN_LEN: usize = 1200;

/// Fixed 8-byte server-issued QUIC Destination Connection ID length.
pub const SERVER_CID_LEN: usize = 8;

/// QUIC CID rotation lifetime (Quinn rotates & retires CIDs automatically).
pub const SERVER_CID_LIFETIME: Duration = Duration::from_secs(3600);

/// Maximum buffered packets in the unified native+WT RX queue before dropping oldest.
const MAX_RX_QUEUE_LEN: usize = 4096;

/// Fairness cap for consecutive native packets drained in a single `poll_recv` call.
const MAX_NATIVE_BURST_PER_POLL: usize = 256;

/// Stale handshake-only QUIC peer timeout (peers whose Initial never became an accepted conn).
const STALE_HANDSHAKE_PEER_TTL: Duration = Duration::from_secs(15);

/// TTL for imported migrated DCIDs routed to Quinn for 1-RTT RFC 9000 Stateless Reset.
const MIGRATED_RESET_DCID_TTL: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DemuxKind {
    NativeOob,
    NativeJka,
    Quic,
}

#[derive(Debug, Clone)]
pub struct InboundPacket {
    pub ipv4: [u8; 4],
    pub port: u16,
    pub data: Vec<u8>,
}

#[derive(Debug, Default)]
pub struct DemuxCounters {
    pub demux_oob: AtomicU64,
    pub demux_jka: AtomicU64,
    pub demux_quic: AtomicU64,
    pub udp_tx: AtomicU64,
    pub rx_dropped: AtomicU64,
    pub errors: AtomicU64,
}

/// Normalize IPv4-mapped IPv6 `SocketAddr` (`[::ffff:a.b.c.d]:port`) to `SocketAddr::V4(a.b.c.d:port)`.
#[inline]
pub fn normalize_sockaddr(addr: SocketAddr) -> SocketAddr {
    SocketAddr::new(unwrap_ipv4_mapped(addr.ip()), addr.port())
}

/// RAII wrapper around a non-blocking Linux `eventfd` used to wake `openjkded`'s `NET_Sleep` `select()`.
#[derive(Debug)]
pub struct EventFd {
    fd: RawFd,
}

impl EventFd {
    pub fn new() -> io::Result<Self> {
        let fd = unsafe { libc::eventfd(0, libc::EFD_NONBLOCK | libc::EFD_CLOEXEC) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { fd })
    }

    #[inline]
    pub fn raw_fd(&self) -> RawFd {
        self.fd
    }

    #[inline]
    pub fn signal(&self) {
        let val: u64 = 1;
        unsafe {
            let _ = libc::write(
                self.fd,
                (&val as *const u64).cast::<libc::c_void>(),
                std::mem::size_of::<u64>(),
            );
        }
    }

    #[inline]
    pub fn clear(&self) {
        let mut val: u64 = 0;
        unsafe {
            let _ = libc::read(
                self.fd,
                (&mut val as *mut u64).cast::<libc::c_void>(),
                std::mem::size_of::<u64>(),
            );
        }
    }
}

impl Drop for EventFd {
    fn drop(&mut self) {
        if self.fd >= 0 {
            unsafe {
                libc::close(self.fd);
            }
            self.fd = -1;
        }
    }
}

/// Unified non-blocking RX queue fed by both native UDP demux and WebTransport sessions.
#[derive(Debug)]
pub struct RxQueue {
    queue: Mutex<VecDeque<InboundPacket>>,
    eventfd: EventFd,
}

impl RxQueue {
    pub fn new() -> io::Result<Self> {
        Ok(Self {
            queue: Mutex::new(VecDeque::with_capacity(256)),
            eventfd: EventFd::new()?,
        })
    }

    #[inline]
    pub fn wake_fd(&self) -> RawFd {
        self.eventfd.raw_fd()
    }

    #[inline]
    pub fn clear_wake(&self) {
        self.eventfd.clear();
    }

    pub fn push(&self, pkt: InboundPacket, rx_dropped: &AtomicU64) {
        {
            let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
            if q.len() >= MAX_RX_QUEUE_LEN {
                q.pop_front();
                rx_dropped.fetch_add(1, Ordering::Relaxed);
            }
            q.push_back(pkt);
        }
        self.eventfd.signal();
    }

    #[inline]
    pub fn pop(&self) -> Option<InboundPacket> {
        self.queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pop_front()
    }
}

#[derive(Debug, Clone, Copy)]
struct QuicPeerEntry {
    active_conns: usize,
    last_seen: Instant,
}

/// Shared demultiplexer routing tables, RX queue, and counters.
#[derive(Debug)]
pub struct DemuxState {
    active_quic_peers: DashMap<SocketAddr, QuicPeerEntry>,
    active_dcids: DashMap<[u8; SERVER_CID_LEN], Instant>,
    migrated_reset_dcids: DashMap<[u8; SERVER_CID_LEN], Instant>,
    native_v6_peers: DashMap<([u8; 4], u16), SocketAddr>,
    pub rx_queue: RxQueue,
    pub counters: DemuxCounters,
}

/// RAII guard holding an active QUIC connection reference for a peer address.
/// Automatically evicts `peer_addr` from `active_quic_peers` once all QUIC connections
/// from that peer close so a reused ephemeral port works cleanly for native UDP clients.
pub struct QuicPeerGuard {
    state: Arc<DemuxState>,
    peer_key: SocketAddr,
}

impl Drop for QuicPeerGuard {
    fn drop(&mut self) {
        let mut should_remove = false;
        if let Some(mut entry) = self.state.active_quic_peers.get_mut(&self.peer_key) {
            entry.active_conns = entry.active_conns.saturating_sub(1);
            entry.last_seen = Instant::now();
            if entry.active_conns == 0 {
                should_remove = true;
            }
        }
        if should_remove {
            self.state
                .active_quic_peers
                .remove_if(&self.peer_key, |_, v| v.active_conns == 0);
        }
    }
}

impl DemuxState {
    pub fn new() -> io::Result<Arc<Self>> {
        Ok(Arc::new(Self {
            active_quic_peers: DashMap::new(),
            active_dcids: DashMap::new(),
            migrated_reset_dcids: DashMap::new(),
            native_v6_peers: DashMap::new(),
            rx_queue: RxQueue::new()?,
            counters: DemuxCounters::default(),
        }))
    }

    /// Register a newly issued 8-byte server DCID so QUIC Short Headers (and migrated
    /// Long Headers) are recognized unambiguously even after client IP/port migration.
    pub fn register_dcid(&self, dcid: [u8; SERVER_CID_LEN]) {
        self.active_dcids.insert(dcid, Instant::now());
    }

    pub fn has_dcid(&self, dcid: &[u8; SERVER_CID_LEN]) -> bool {
        self.active_dcids.contains_key(dcid)
    }

    /// Export all currently tracked 8-byte server-issued DCIDs for live migration handoff.
    pub fn export_active_dcids(&self) -> Vec<[u8; SERVER_CID_LEN]> {
        self.active_dcids.iter().map(|e| *e.key()).collect()
    }

    /// Import 8-byte DCIDs exported from a source migration host so incoming 1-RTT Short
    /// Header packets are routed to Quinn to emit an RFC 9000 Stateless Reset (60s TTL).
    pub fn import_reset_dcids(&self, dcids: &[[u8; SERVER_CID_LEN]]) {
        let now = Instant::now();
        for &dcid in dcids {
            self.migrated_reset_dcids.insert(dcid, now);
        }
    }

    pub fn is_active_quic_peer(&self, addr: SocketAddr) -> bool {
        let key = normalize_sockaddr(addr);
        self.active_quic_peers.contains_key(&key)
    }

    fn touch_quic_peer(&self, peer_key: SocketAddr) {
        let now = Instant::now();
        self.active_quic_peers
            .entry(peer_key)
            .and_modify(|e| e.last_seen = now)
            .or_insert(QuicPeerEntry {
                active_conns: 0,
                last_seen: now,
            });
    }

    /// Increment active connection refcount for a QUIC peer, returning an RAII guard
    /// that removes the peer on close/timeout.
    pub fn enter_quic_conn(self: &Arc<Self>, peer_addr: SocketAddr) -> QuicPeerGuard {
        let peer_key = normalize_sockaddr(peer_addr);
        let now = Instant::now();
        self.active_quic_peers
            .entry(peer_key)
            .and_modify(|e| {
                e.active_conns += 1;
                e.last_seen = now;
            })
            .or_insert(QuicPeerEntry {
                active_conns: 1,
                last_seen: now,
            });
        QuicPeerGuard {
            state: Arc::clone(self),
            peer_key,
        }
    }

    /// Classify an inbound UDP datagram from the single shared socket:
    /// 1. `len >= 4 && pkt[0..4] == [0xFF, 0xFF, 0xFF, 0xFF]` -> Native JKA OOB (`demux_oob++`)
    /// 2. Active QUIC peer OR valid QUIC v1/v2 Long Header (Initial requiring `len >= 1200`,
    ///    or migrated Handshake/0-RTT matching an active 8-byte DCID) OR QUIC Short Header
    ///    (`len >= 9 && (pkt[0] & 0xC0) == 0x40`) whose `pkt[1..9]` matches an active DCID -> QUIC (`demux_quic++`)
    /// 3. Everything else -> Native JKA `netchan` (`demux_jka++`)
    pub fn classify_packet(&self, peer_addr: SocketAddr, pkt: &[u8]) -> DemuxKind {
        // 1. Native JKA Out-of-Band (0xFFFFFFFF prefix) — zero overlap with QUIC v1/v2.
        if pkt.len() >= 4 && pkt[0..4] == [0xFF, 0xFF, 0xFF, 0xFF] {
            self.counters.demux_oob.fetch_add(1, Ordering::Relaxed);
            return DemuxKind::NativeOob;
        }

        let peer_key = normalize_sockaddr(peer_addr);

        // 2a. Already-active QUIC peer (covers Handshake, 0-RTT, 1-RTT Short Headers, ACKs, etc.).
        if let Some(mut entry) = self.active_quic_peers.get_mut(&peer_key) {
            entry.last_seen = Instant::now();
            self.counters.demux_quic.fetch_add(1, Ordering::Relaxed);
            return DemuxKind::Quic;
        }

        // 2b. QUIC Long Header (v1 / v2):
        //     - Initial packets MUST be >= 1200 B (RFC 9000 §14.1) with valid CID lengths (<= 20).
        //     - Non-Initial Long Headers (e.g. migrated Handshake / 0-RTT) MUST carry a known
        //       server-issued 8-byte DCID so native JKA netchan packets with seq byte0 in 0xD0..0xFF
        //       and qport_lo == 1 are NEVER misclassified as QUIC.
        if pkt.len() >= 5 && (pkt[0] & 0xC0) == 0xC0 {
            let version = u32::from_be_bytes([pkt[1], pkt[2], pkt[3], pkt[4]]);
            if version == QUIC_V1 || version == QUIC_V2 {
                let ptype = pkt[0] & 0xF0;
                let is_initial = (version == QUIC_V1 && ptype == 0xC0)
                    || (version == QUIC_V2 && ptype == 0xD0);
                if is_initial {
                    if pkt.len() >= QUIC_INITIAL_MIN_LEN && has_valid_long_header_cids(pkt) {
                        self.touch_quic_peer(peer_key);
                        self.counters.demux_quic.fetch_add(1, Ordering::Relaxed);
                        return DemuxKind::Quic;
                    }
                } else if has_known_long_header_dcid(pkt, &self.active_dcids) {
                    self.touch_quic_peer(peer_key);
                    self.counters.demux_quic.fetch_add(1, Ordering::Relaxed);
                    return DemuxKind::Quic;
                }
            }
        }

        // 2c. QUIC Short Header (1-RTT) from a migrated client IP/port matching an active 8-byte DCID
        //     or an imported migrated DCID (routed to Quinn for 1-RTT RFC 9000 Stateless Reset).
        if pkt.len() >= 1 + SERVER_CID_LEN && (pkt[0] & 0xC0) == 0x40 {
            let mut dcid = [0u8; SERVER_CID_LEN];
            dcid.copy_from_slice(&pkt[1..1 + SERVER_CID_LEN]);
            if self.active_dcids.contains_key(&dcid) {
                self.touch_quic_peer(peer_key);
                self.counters.demux_quic.fetch_add(1, Ordering::Relaxed);
                return DemuxKind::Quic;
            }
            if self.migrated_reset_dcids.contains_key(&dcid) {
                self.counters.demux_quic.fetch_add(1, Ordering::Relaxed);
                return DemuxKind::Quic;
            }
        }

        // 3. Native JKA netchan packet.
        self.counters.demux_jka.fetch_add(1, Ordering::Relaxed);
        DemuxKind::NativeJka
    }

    pub fn push_native_packet(&self, src_addr: SocketAddr, payload: &[u8]) {
        if payload.is_empty() {
            return;
        }
        let norm_ip = unwrap_ipv4_mapped(src_addr.ip());
        let ipv4 = peer_ip_to_ipv4_bytes(norm_ip);
        let port = src_addr.port();
        if matches!(norm_ip, IpAddr::V6(_)) {
            self.native_v6_peers.insert((ipv4, port), src_addr);
        }
        self.rx_queue.push(
            InboundPacket {
                ipv4,
                port,
                data: payload.to_vec(),
            },
            &self.counters.rx_dropped,
        );
    }

    pub fn push_wt_packet(&self, ipv4: [u8; 4], port: u16, data: Vec<u8>) {
        if data.is_empty() {
            return;
        }
        self.rx_queue.push(
            InboundPacket { ipv4, port, data },
            &self.counters.rx_dropped,
        );
    }

    /// Periodic cleanup of timed-out handshake-only QUIC peers and retired DCIDs.
    pub fn sweep_stale(&self) {
        let now = Instant::now();
        self.active_quic_peers.retain(|_, entry| {
            entry.active_conns > 0
                || now.saturating_duration_since(entry.last_seen) < STALE_HANDSHAKE_PEER_TTL
        });
        let cid_max_age = SERVER_CID_LIFETIME + Duration::from_secs(120);
        self.active_dcids
            .retain(|_, created| now.saturating_duration_since(*created) < cid_max_age);
        self.migrated_reset_dcids
            .retain(|_, imported| now.saturating_duration_since(*imported) < MIGRATED_RESET_DCID_TTL);
    }
}

#[inline]
fn has_valid_long_header_cids(pkt: &[u8]) -> bool {
    if pkt.len() < 7 {
        return false;
    }
    let dcid_len = pkt[5] as usize;
    if dcid_len > 20 || pkt.len() < 7 + dcid_len {
        return false;
    }
    let scid_len = pkt[6 + dcid_len] as usize;
    scid_len <= 20 && pkt.len() >= 7 + dcid_len + scid_len
}

#[inline]
fn has_known_long_header_dcid(
    pkt: &[u8],
    active_dcids: &DashMap<[u8; SERVER_CID_LEN], Instant>,
) -> bool {
    if pkt.len() < 6 + SERVER_CID_LEN || pkt[5] as usize != SERVER_CID_LEN {
        return false;
    }
    let mut dcid = [0u8; SERVER_CID_LEN];
    dcid.copy_from_slice(&pkt[6..6 + SERVER_CID_LEN]);
    active_dcids.contains_key(&dcid)
}

/// Custom 8-byte cryptographically random QUIC ConnectionIdGenerator that registers every
/// server-issued DCID with `DemuxState` for unambiguous Short Header demuxing across migration.
pub struct TrackingCidGenerator {
    state: Arc<DemuxState>,
    rng: SystemRandom,
}

impl TrackingCidGenerator {
    pub fn new(state: Arc<DemuxState>) -> Self {
        Self {
            state,
            rng: SystemRandom::new(),
        }
    }
}

impl ConnectionIdGenerator for TrackingCidGenerator {
    fn generate_cid(&mut self) -> ConnectionId {
        let mut bytes = [0u8; SERVER_CID_LEN];
        self.rng
            .fill(&mut bytes)
            .expect("OS CSPRNG unavailable for QUIC CID generation");
        self.state.register_dcid(bytes);
        ConnectionId::new(&bytes)
    }

    fn cid_len(&self) -> usize {
        SERVER_CID_LEN
    }

    fn cid_lifetime(&self) -> Option<Duration> {
        Some(SERVER_CID_LIFETIME)
    }
}

/// Configure DF / PMTUD socket options on Linux WITHOUT enabling `UDP_GRO`
/// (so native JKA packets are NEVER coalesced by the kernel).
/// Returns `true` if fragmentation is disabled (`may_fragment == false` for Quinn PMTUD).
fn configure_socket_pmtud_no_gro(sock: &Socket, is_ipv4: bool) -> bool {
    #[cfg(target_os = "linux")]
    {
        let fd = sock.as_raw_fd();
        let mut df_ok = true;

        // IPv4 DF / PMTUD probe mode (also applies to IPv4-mapped IPv6 on dual-stack sockets).
        let v4_probe: libc::c_int = libc::IP_PMTUDISC_PROBE;
        let rc4 = unsafe {
            libc::setsockopt(
                fd,
                libc::IPPROTO_IP,
                libc::IP_MTU_DISCOVER,
                (&v4_probe as *const libc::c_int).cast::<libc::c_void>(),
                std::mem::size_of::<libc::c_int>() as libc::socklen_t,
            )
        };
        if rc4 != 0 {
            df_ok = false;
        }

        if !is_ipv4 {
            let v6_probe: libc::c_int = libc::IPV6_PMTUDISC_PROBE;
            let rc6 = unsafe {
                libc::setsockopt(
                    fd,
                    libc::IPPROTO_IPV6,
                    libc::IPV6_MTU_DISCOVER,
                    (&v6_probe as *const libc::c_int).cast::<libc::c_void>(),
                    std::mem::size_of::<libc::c_int>() as libc::socklen_t,
                )
            };
            let dontfrag: libc::c_int = 1;
            let rc_df = unsafe {
                libc::setsockopt(
                    fd,
                    libc::IPPROTO_IPV6,
                    libc::IPV6_DONTFRAG,
                    (&dontfrag as *const libc::c_int).cast::<libc::c_void>(),
                    std::mem::size_of::<libc::c_int>() as libc::socklen_t,
                )
            };
            if rc6 != 0 || rc_df != 0 {
                df_ok = false;
            }
        }

        df_ok
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (sock, is_ipv4);
        false
    }
}

type WritableFut = Pin<Box<dyn Future<Output = io::Result<()>> + Send>>;

struct DemuxUdpPoller {
    sock: Arc<tokio::net::UdpSocket>,
    fut: Mutex<Option<WritableFut>>,
}

impl fmt::Debug for DemuxUdpPoller {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DemuxUdpPoller").finish_non_exhaustive()
    }
}

impl UdpPoller for DemuxUdpPoller {
    fn poll_writable(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let mut guard = self.fut.lock().unwrap_or_else(|e| e.into_inner());
        let fut = guard.get_or_insert_with(|| {
            let s = Arc::clone(&self.sock);
            Box::pin(async move { s.writable().await })
        });
        let res = fut.as_mut().poll(cx);
        if res.is_ready() {
            *guard = None;
        }
        res
    }
}

/// Single shared UDP socket implementing `quinn::AsyncUdpSocket` that multiplexes BOTH
/// native Quake3/JKA UDP traffic and QUIC/WebTransport traffic on ONE OS UDP socket.
pub struct DemuxUdpSocket {
    io: Arc<tokio::net::UdpSocket>,
    local_addr: SocketAddr,
    may_fragment: bool,
    state: Arc<DemuxState>,
    recv_scratch: Mutex<Box<[u8; 65536]>>,
}

impl fmt::Debug for DemuxUdpSocket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DemuxUdpSocket")
            .field("local_addr", &self.local_addr)
            .field("may_fragment", &self.may_fragment)
            .finish()
    }
}

impl DemuxUdpSocket {
    /// Bind ONE real UDP socket on `bind_addr` with `SO_REUSEADDR`, large OS buffers,
    /// DF PMTUD (so Quinn probes up to 1452 B / ~1421 B datagrams), and NO `UDP_GRO`.
    pub fn bind(bind_addr: SocketAddr, state: Arc<DemuxState>) -> Result<Arc<Self>> {
        let is_ipv4 = bind_addr.is_ipv4();
        let domain = if is_ipv4 { Domain::IPV4 } else { Domain::IPV6 };
        let sock = Socket::new(domain, Type::DGRAM, Some(Protocol::UDP))
            .context("create single-socket UDP")?;

        sock.set_reuse_address(true)
            .context("set SO_REUSEADDR on single UDP socket")?;
        if is_ipv4 {
            let _ = sock.set_broadcast(true);
        } else if bind_addr.ip().is_unspecified() {
            let _ = sock.set_only_v6(false);
        }

        // Generous 4 MiB OS send/recv buffers (kernel may clamp to rmem_max/wmem_max)
        let _ = sock.set_recv_buffer_size(4 * 1024 * 1024);
        let _ = sock.set_send_buffer_size(4 * 1024 * 1024);

        // Enable DF/PMTUD without enabling UDP_GRO so JKA packets are never coalesced
        let df_ok = configure_socket_pmtud_no_gro(&sock, is_ipv4);

        sock.set_nonblocking(true)
            .context("set nonblocking on single UDP socket")?;
        sock.bind(&bind_addr.into())
            .with_context(|| format!("bind single UDP socket on {bind_addr}"))?;

        let std_sock: std::net::UdpSocket = sock.into();
        let local_addr = std_sock.local_addr().context("query single UDP local_addr")?;
        let tokio_sock = tokio::net::UdpSocket::from_std(std_sock)
            .context("wrap single UDP socket in Tokio")?;

        Ok(Arc::new(Self {
            io: Arc::new(tokio_sock),
            local_addr,
            may_fragment: !df_ok,
            state,
            recv_scratch: Mutex::new(Box::new([0u8; 65536])),
        }))
    }

    #[inline]
    pub fn bound_addr(&self) -> SocketAddr {
        self.local_addr
    }

    #[inline]
    fn adapt_dest_addr(&self, dest: SocketAddr) -> SocketAddr {
        match (self.local_addr, dest) {
            (SocketAddr::V6(_), SocketAddr::V4(v4)) => SocketAddr::V6(SocketAddrV6::new(
                v4.ip().to_ipv6_mapped(),
                v4.port(),
                0,
                0,
            )),
            _ => dest,
        }
    }

    /// Direct non-blocking `sendto()` on the exact same single UDP socket FD for native JKA clients.
    /// Calls the OS syscall directly via `SockRef` so synchronous C++ sends are never gated by
    /// Tokio's edge-triggered `WRITABLE` readiness cache.
    pub fn send_raw_udp(&self, ipv4: [u8; 4], port: u16, payload: &[u8]) -> io::Result<usize> {
        let target = if self.local_addr.is_ipv4() {
            SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::from(ipv4), port))
        } else if let Some(v6) = self.state.native_v6_peers.get(&(ipv4, port)) {
            *v6
        } else {
            SocketAddr::V6(SocketAddrV6::new(
                Ipv4Addr::from(ipv4).to_ipv6_mapped(),
                port,
                0,
                0,
            ))
        };
        let sock_ref = SockRef::from(&*self.io);
        sock_ref.send_to(payload, &target.into())
    }
}

impl AsyncUdpSocket for DemuxUdpSocket {
    fn create_io_poller(self: Arc<Self>) -> Pin<Box<dyn UdpPoller>> {
        Box::pin(DemuxUdpPoller {
            sock: Arc::clone(&self.io),
            fut: Mutex::new(None),
        })
    }

    fn try_send(&self, transmit: &Transmit) -> io::Result<()> {
        let dest = self.adapt_dest_addr(transmit.destination);
        let seg_size = transmit.segment_size.unwrap_or(transmit.contents.len()).max(1);
        for chunk in transmit.contents.chunks(seg_size) {
            match self.io.try_send_to(chunk, dest) {
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Err(e),
                Err(e) if e.raw_os_error() == Some(libc::EMSGSIZE) => {
                    // Expected for Quinn Path MTU Discovery probes; swallow cleanly.
                    return Ok(());
                }
                Err(_) => {
                    // Transient per-peer UDP errors must never terminate Quinn's EndpointDriver.
                    return Ok(());
                }
            }
        }
        Ok(())
    }

    fn poll_recv(
        &self,
        cx: &mut Context<'_>,
        bufs: &mut [IoSliceMut<'_>],
        meta: &mut [RecvMeta],
    ) -> Poll<io::Result<usize>> {
        let max_batch = bufs.len().min(meta.len());
        if max_batch == 0 {
            return Poll::Ready(Ok(0));
        }

        let mut scratch = self.recv_scratch.lock().unwrap_or_else(|e| e.into_inner());

        loop {
            ready!(self.io.poll_recv_ready(cx))?;

            let mut filled = 0usize;
            let mut native_burst = 0usize;

            while filled < max_batch {
                match self.io.try_recv_from(&mut scratch[..]) {
                    Ok((n, src_addr)) => {
                        let pkt = &scratch[..n];
                        match self.state.classify_packet(src_addr, pkt) {
                            DemuxKind::Quic => {
                                let dst = &mut bufs[filled];
                                if n <= dst.len() {
                                    dst[..n].copy_from_slice(pkt);
                                    meta[filled] = RecvMeta {
                                        addr: src_addr,
                                        len: n,
                                        stride: n,
                                        ecn: None,
                                        dst_ip: None,
                                    };
                                    filled += 1;
                                } else {
                                    self.state.counters.errors.fetch_add(1, Ordering::Relaxed);
                                }
                            }
                            DemuxKind::NativeOob | DemuxKind::NativeJka => {
                                self.state.push_native_packet(src_addr, pkt);
                                native_burst += 1;
                                if native_burst >= MAX_NATIVE_BURST_PER_POLL && filled == 0 {
                                    cx.waker().wake_by_ref();
                                    return Poll::Pending;
                                }
                            }
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        break;
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => {
                        continue;
                    }
                    Err(_) => {
                        // Transient ICMP / per-peer errors must never kill Quinn's EndpointDriver.
                        continue;
                    }
                }
            }

            if filled > 0 {
                return Poll::Ready(Ok(filled));
            }
        }
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        Ok(self.local_addr)
    }

    fn max_transmit_segments(&self) -> usize {
        1
    }

    fn max_receive_segments(&self) -> usize {
        1
    }

    fn may_fragment(&self) -> bool {
        self.may_fragment
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn peer(port: u16) -> SocketAddr {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 10)), port)
    }

    fn make_quic_initial(version: u32, len: usize) -> Vec<u8> {
        let mut pkt = vec![0u8; len];
        pkt[0] = if version == QUIC_V2 { 0xD0 } else { 0xC0 };
        pkt[1..5].copy_from_slice(&version.to_be_bytes());
        pkt[5] = 8; // dcid_len
        pkt[6..14].copy_from_slice(&[1, 2, 3, 4, 5, 6, 7, 8]);
        pkt[14] = 8; // scid_len
        pkt[15..23].copy_from_slice(&[9, 10, 11, 12, 13, 14, 15, 16]);
        pkt
    }

    #[test]
    fn test_demux_jka_oob_packets() {
        let state = DemuxState::new().unwrap();
        let p = peer(29070);

        let oob = b"\xff\xff\xff\xffgetstatus\n";
        assert_eq!(state.classify_packet(p, oob), DemuxKind::NativeOob);
        assert_eq!(state.counters.demux_oob.load(Ordering::Relaxed), 1);

        // Even if peer is active QUIC, 0xFFFFFFFF OOB prefix is always NativeOob
        let _guard = state.enter_quic_conn(p);
        assert_eq!(state.classify_packet(p, oob), DemuxKind::NativeOob);
        assert_eq!(state.counters.demux_oob.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn test_demux_jka_netchan_all_256_first_bytes_and_adversarial_qport() {
        let state = DemuxState::new().unwrap();
        // Register some active DCIDs to verify zero false positives
        let mut gen = TrackingCidGenerator::new(Arc::clone(&state));
        for _ in 0..32 {
            let cid = gen.generate_cid();
            assert_eq!(cid.len(), SERVER_CID_LEN);
            let cid_arr: [u8; SERVER_CID_LEN] = cid.as_ref().try_into().unwrap();
            assert!(state.has_dcid(&cid_arr));
        }

        let p = peer(31000);
        // Sweep all 256 values of sequence byte 0 (including 0x40..0x7F and 0xC0..0xFF),
        // specifically testing adversarial qport_lo == 1 (so bytes 1..5 == 0x00000001 = QUIC v1!)
        for seq in 0u32..512 {
            for qport in [0x1201u16, 0x43cfu16, 0xBEEFu16] {
                let mut pkt = vec![0u8; 64];
                pkt[0..4].copy_from_slice(&seq.to_le_bytes());
                pkt[4..6].copy_from_slice(&qport.to_le_bytes());
                assert_eq!(
                    state.classify_packet(p, &pkt),
                    DemuxKind::NativeJka,
                    "seq={seq:#x} qport={qport:#x} was misclassified!"
                );
            }
        }
        assert_eq!(state.counters.demux_jka.load(Ordering::Relaxed), 512 * 3);
        assert_eq!(state.counters.demux_quic.load(Ordering::Relaxed), 0);

        // Also test a short (<1200B) packet with 0xC0 + QUIC_V1 version — must NOT trigger QUIC Initial!
        let short_fake_initial = make_quic_initial(QUIC_V1, 512);
        assert_eq!(state.classify_packet(p, &short_fake_initial), DemuxKind::NativeJka);

        // Fragmented JKA netchan packet >= 1200B (bit 31 FRAGMENT_BIT set in byte 3 -> 0x80 != 0x00)
        let mut frag_pkt = vec![0x55u8; 1300];
        let frag_seq: u32 = 0x8000_00C0;
        frag_pkt[0..4].copy_from_slice(&frag_seq.to_le_bytes());
        frag_pkt[4..6].copy_from_slice(&0x1201u16.to_le_bytes());
        assert_eq!(state.classify_packet(p, &frag_pkt), DemuxKind::NativeJka);
    }

    #[test]
    fn test_demux_quic_v1_v2_initial_and_short_header_dcid() {
        let state = DemuxState::new().unwrap();
        let mut gen = TrackingCidGenerator::new(Arc::clone(&state));
        let issued_cid = gen.generate_cid();

        // QUIC v1 Initial >= 1200 B -> QUIC
        let p1 = peer(40001);
        let init_v1 = make_quic_initial(QUIC_V1, 1200);
        assert_eq!(state.classify_packet(p1, &init_v1), DemuxKind::Quic);
        assert!(state.is_active_quic_peer(p1));

        // QUIC v2 Initial >= 1200 B -> QUIC
        let p2 = peer(40002);
        let init_v2 = make_quic_initial(QUIC_V2, 1280);
        assert_eq!(state.classify_packet(p2, &init_v2), DemuxKind::Quic);
        assert!(state.is_active_quic_peer(p2));

        // Short Header from brand new migrated IP/port with matching server-issued 8-byte DCID -> QUIC!
        let p_migrated = peer(55555);
        assert!(!state.is_active_quic_peer(p_migrated));
        let mut short_hdr = vec![0u8; 40];
        short_hdr[0] = 0x43; // Short header (01xx_xxxx)
        short_hdr[1..9].copy_from_slice(issued_cid.as_ref());
        assert_eq!(state.classify_packet(p_migrated, &short_hdr), DemuxKind::Quic);
        assert!(state.is_active_quic_peer(p_migrated));

        // Short Header from unknown IP/port with UNKNOWN 8-byte DCID -> Native JKA!
        let p_unknown = peer(55556);
        let mut bad_short = vec![0u8; 40];
        bad_short[0] = 0x43;
        bad_short[1..9].copy_from_slice(&[0xDE, 0xAD, 0xBE, 0xEF, 1, 2, 3, 4]);
        assert_eq!(state.classify_packet(p_unknown, &bad_short), DemuxKind::NativeJka);
        assert!(!state.is_active_quic_peer(p_unknown));
    }

    #[test]
    fn test_demux_active_quic_peer_cleanup_and_port_reuse() {
        let state = DemuxState::new().unwrap();
        let reused_peer = peer(49152);

        {
            let _guard = state.enter_quic_conn(reused_peer);
            assert!(state.is_active_quic_peer(reused_peer));
            // Any non-OOB payload from active QUIC peer routes to QUIC
            let pkt = [0x41u8; 32];
            assert_eq!(state.classify_packet(reused_peer, &pkt), DemuxKind::Quic);
        }

        // Guard dropped -> peer evicted from active_quic_peers!
        assert!(!state.is_active_quic_peer(reused_peer));

        // Native JKA client reusing that exact ephemeral port now routes cleanly to NativeJka!
        let mut jka_pkt = vec![0u8; 48];
        jka_pkt[0..4].copy_from_slice(&0x0000_0042u32.to_le_bytes());
        assert_eq!(state.classify_packet(reused_peer, &jka_pkt), DemuxKind::NativeJka);
    }

    #[test]
    fn test_ipv4_mapped_ipv6_normalization_in_demux() {
        let state = DemuxState::new().unwrap();
        let v6_mapped: SocketAddr = "[::ffff:203.0.113.77]:27960".parse().unwrap();
        let v4_plain: SocketAddr = "203.0.113.77:27960".parse().unwrap();

        assert_eq!(normalize_sockaddr(v6_mapped), v4_plain);

        let _guard = state.enter_quic_conn(v6_mapped);
        assert!(state.is_active_quic_peer(v4_plain));
        assert!(state.is_active_quic_peer(v6_mapped));

        state.push_native_packet(v6_mapped, b"\xff\xff\xff\xffgetinfo");
        let pkt = state.rx_queue.pop().unwrap();
        assert_eq!(pkt.ipv4, [203, 0, 113, 77]);
        assert_eq!(pkt.port, 27960);
        assert_eq!(pkt.data, b"\xff\xff\xff\xffgetinfo");
    }

    #[test]
    fn test_export_import_migrated_reset_dcids_and_short_header_routing() {
        let srv_a = DemuxState::new().unwrap();
        let mut gen_a = TrackingCidGenerator::new(Arc::clone(&srv_a));
        let cid1 = gen_a.generate_cid();
        let cid2 = gen_a.generate_cid();

        let exported = srv_a.export_active_dcids();
        assert_eq!(exported.len(), 2);
        let c1: [u8; SERVER_CID_LEN] = cid1.as_ref().try_into().unwrap();
        let c2: [u8; SERVER_CID_LEN] = cid2.as_ref().try_into().unwrap();
        assert!(exported.contains(&c1));
        assert!(exported.contains(&c2));

        let srv_b = DemuxState::new().unwrap();
        let p = peer(51234);
        let mut short_hdr = vec![0u8; 64];
        short_hdr[0] = 0x43; // 1-RTT QUIC Short Header
        short_hdr[1..9].copy_from_slice(&c1);

        // Before import: unknown Short Header routes as NativeJka
        assert_eq!(srv_b.classify_packet(p, &short_hdr), DemuxKind::NativeJka);

        // After import: routes to Quic for 1-RTT Stateless Reset WITHOUT adding to active_quic_peers
        srv_b.import_reset_dcids(&exported);
        assert_eq!(srv_b.classify_packet(p, &short_hdr), DemuxKind::Quic);
        assert!(!srv_b.is_active_quic_peer(p));
        assert_eq!(srv_b.counters.demux_quic.load(Ordering::Relaxed), 1);

        // Unrelated Short Header DCID still routes cleanly to NativeJka
        let mut other = vec![0u8; 64];
        other[0] = 0x43;
        other[1..9].copy_from_slice(&[9, 8, 7, 6, 5, 4, 3, 2]);
        assert_eq!(srv_b.classify_packet(p, &other), DemuxKind::NativeJka);

        // Sweep preserves freshly imported DCIDs (< 60s TTL)
        srv_b.sweep_stale();
        assert_eq!(srv_b.classify_packet(p, &short_hdr), DemuxKind::Quic);
    }
}
