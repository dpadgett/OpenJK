use anyhow::{anyhow, Context, Result};
use dashmap::DashMap;
use socket2::{Domain, Protocol, Socket, Type};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;
use wtransport::error::SendDatagramError;
use wtransport::Connection;

pub const WT_PROXY_MAGIC: [u8; 4] = *b"JKWT";
pub const JKWT_HEADER_LEN: usize = 10;
/// 4-byte sentinel for WebTransport datagram fragmentation (`-2` little-endian;
/// never collides with Q3 OOB `-1` or realistic Q3 netchan sequence numbers).
pub const WT_FRAG_MAGIC: [u8; 4] = [0xFE, 0xFF, 0xFF, 0xFF];
pub const WT_FRAG_HEADER_LEN: usize = 8;
/// Payloads up to this size are split across QUIC datagrams (when the browser
/// opted in via `?frag=1`) instead of falling back to `open_uni()` streams.
/// Larger payloads (e.g. 8–14 KB `GAMESTATE`) stay on a single reliable `open_uni()` stream.
pub const MAX_DGRAM_FRAG_PAYLOAD: usize = 6144;
pub const MAX_DGRAM_FRAGS: usize = 16;
pub const MIN_DGRAM_FRAG_CHUNK: usize = 256;
const MAX_FRAG_DGRAM_BUF: usize = 4096;
const SESSION_PORT_MIN: u16 = 10000;
const SESSION_PORT_MAX: u16 = 60000;

/// Return true if the WebTransport CONNECT path query string includes `frag=1` or `frag=true`.
pub fn path_requests_dgram_frag(path: &str) -> bool {
    let Some((_, query)) = path.split_once('?') else {
        return false;
    };
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k.eq_ignore_ascii_case("frag") && (v == "1" || v.eq_ignore_ascii_case("true")) {
                return true;
            }
        }
    }
    false
}

/// Encode one WebTransport datagram fragment directly into `out`.
/// Header layout (8 bytes):
///   `[0..4] = 0xFE, 0xFF, 0xFF, 0xFF`
///   `[4..6] = msg_id (u16 big-endian)`
///   `[6]    = frag_idx (0..frag_count-1)`
///   `[7]    = frag_count (2..=MAX_DGRAM_FRAGS)`
#[inline]
pub fn encode_dgram_fragment(
    out: &mut [u8],
    msg_id: u16,
    frag_idx: u8,
    frag_count: u8,
    chunk: &[u8],
) -> usize {
    let total = WT_FRAG_HEADER_LEN + chunk.len();
    debug_assert!(out.len() >= total);
    out[0..4].copy_from_slice(&WT_FRAG_MAGIC);
    out[4..6].copy_from_slice(&msg_id.to_be_bytes());
    out[6] = frag_idx;
    out[7] = frag_count;
    out[WT_FRAG_HEADER_LEN..total].copy_from_slice(chunk);
    total
}

/// Compute a balanced per-fragment chunk size for `payload_len` given `max_dgram`,
/// or `None` if datagram fragmentation is not applicable for this size/MTU.
#[inline]
pub fn compute_dgram_frag_chunk_size(payload_len: usize, max_dgram: usize) -> Option<(usize, usize)> {
    if payload_len == 0 || payload_len > MAX_DGRAM_FRAG_PAYLOAD {
        return None;
    }
    let eff_max = max_dgram.min(MAX_FRAG_DGRAM_BUF);
    let chunk_cap = eff_max.checked_sub(WT_FRAG_HEADER_LEN)?;
    if chunk_cap < MIN_DGRAM_FRAG_CHUNK {
        return None;
    }
    let min_frags = payload_len.div_ceil(chunk_cap);
    if min_frags < 2 || min_frags > MAX_DGRAM_FRAGS {
        return None;
    }
    let balanced_cap = payload_len.div_ceil(min_frags).min(chunk_cap).max(1);
    let actual_frags = payload_len.div_ceil(balanced_cap);
    if actual_frags < 2 || actual_frags > MAX_DGRAM_FRAGS {
        return None;
    }
    Some((balanced_cap, actual_frags))
}

/// Fast non-blocking handle for pushing server -> browser payloads.
pub struct BrowserSink {
    pub conn: Arc<Connection>,
    pub uni_tx: mpsc::Sender<Vec<u8>>,
    pub dgram_frag_enabled: bool,
    next_frag_msg_id: AtomicU16,
    pub packets_out: AtomicU64,
    pub frag_msgs_out: AtomicU64,
    pub frags_out: AtomicU64,
    pub streams_out: AtomicU64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserSendOutcome {
    Datagram,
    UniStream,
    Dropped,
}

impl BrowserSink {
    pub fn new(conn: Arc<Connection>, uni_tx: mpsc::Sender<Vec<u8>>) -> Self {
        Self::with_dgram_frag(conn, uni_tx, false)
    }

    pub fn with_dgram_frag(
        conn: Arc<Connection>,
        uni_tx: mpsc::Sender<Vec<u8>>,
        dgram_frag_enabled: bool,
    ) -> Self {
        Self {
            conn,
            uni_tx,
            dgram_frag_enabled,
            next_frag_msg_id: AtomicU16::new(1),
            packets_out: AtomicU64::new(0),
            frag_msgs_out: AtomicU64::new(0),
            frags_out: AtomicU64::new(0),
            streams_out: AtomicU64::new(0),
        }
    }

    /// Hot-path Server -> Browser dispatch:
    /// - Attempts zero-alloc non-blocking QUIC datagram send when payload fits `max_datagram_size()`.
    /// - When `dgram_frag_enabled` and `payload.len() <= MAX_DGRAM_FRAG_PAYLOAD`, splits across
    ///   balanced QUIC datagrams sized to live `max_datagram_size()` (avoiding stream/datagram
    ///   reordering drops during gameplay).
    /// - Cleanly falls back to a WebTransport unidirectional stream for huge payloads (e.g. GAMESTATE)
    ///   or legacy clients without `?frag=1`.
    #[inline]
    pub fn send_to_browser(&self, payload: &[u8]) -> BrowserSendOutcome {
        if payload.is_empty() {
            return BrowserSendOutcome::Dropped;
        }
        self.packets_out.fetch_add(1, Ordering::Relaxed);

        let max_dgram = self.conn.max_datagram_size().unwrap_or(0);
        let mut unsupported_by_peer = false;
        let mut too_large_attempted: Option<usize> = None;

        if max_dgram > 0 && payload.len() <= max_dgram {
            match self.conn.send_datagram(payload) {
                Ok(()) => return BrowserSendOutcome::Datagram,
                Err(SendDatagramError::TooLarge) => {
                    // PMTUD shrink or QUIC frame coalescing race: split via datagram frags if enabled
                    too_large_attempted = Some(payload.len());
                }
                Err(SendDatagramError::UnsupportedByPeer) => {
                    unsupported_by_peer = true;
                }
                Err(_) => {
                    // Connection already closed or error
                    return BrowserSendOutcome::Dropped;
                }
            }
        }

        if self.dgram_frag_enabled
            && !unsupported_by_peer
            && payload.len() <= MAX_DGRAM_FRAG_PAYLOAD
        {
            let cur_max = self.conn.max_datagram_size().unwrap_or(0);
            let eff_max = match too_large_attempted {
                Some(attempted) => cur_max.min(attempted.saturating_sub(32)),
                None => cur_max,
            };
            if let Some((chunk_size, expected_frags)) =
                compute_dgram_frag_chunk_size(payload.len(), eff_max)
            {
                let msg_id = self.next_frag_msg_id.fetch_add(1, Ordering::Relaxed);
                let mut frag_buf = [0u8; MAX_FRAG_DGRAM_BUF];
                let mut all_ok = true;
                let chunks = payload.chunks(chunk_size);
                let frag_count = chunks.len();
                debug_assert_eq!(frag_count, expected_frags);
                for (idx, chunk) in chunks.enumerate() {
                    let n = encode_dgram_fragment(
                        &mut frag_buf,
                        msg_id,
                        idx as u8,
                        frag_count as u8,
                        chunk,
                    );
                    match self.conn.send_datagram(&frag_buf[..n]) {
                        Ok(()) => {}
                        Err(SendDatagramError::TooLarge | SendDatagramError::UnsupportedByPeer) => {
                            all_ok = false;
                            break;
                        }
                        Err(_) => {
                            return BrowserSendOutcome::Dropped;
                        }
                    }
                }
                if all_ok {
                    self.frag_msgs_out.fetch_add(1, Ordering::Relaxed);
                    self.frags_out.fetch_add(frag_count as u64, Ordering::Relaxed);
                    return BrowserSendOutcome::Datagram;
                }
            }
        }

        // Oversized packet (e.g. > MAX_DGRAM_FRAG_PAYLOAD gamestate or legacy client):
        // enqueue to per-session unidirectional stream sender without blocking UDP RX loop.
        if self.uni_tx.try_send(payload.to_vec()).is_ok() {
            self.streams_out.fetch_add(1, Ordering::Relaxed);
            BrowserSendOutcome::UniStream
        } else {
            BrowserSendOutcome::Dropped
        }
    }
}

/// Encode a 10-byte `JKWT` header directly into `out[0..10]`.
#[inline]
pub fn write_jkwt_header(out: &mut [u8], client_ipv4: [u8; 4], session_port: u16) {
    debug_assert!(out.len() >= JKWT_HEADER_LEN);
    out[0..4].copy_from_slice(&WT_PROXY_MAGIC);
    out[4..8].copy_from_slice(&client_ipv4);
    out[8..10].copy_from_slice(&session_port.to_be_bytes());
}

/// Parse a 10-byte `JKWT` envelope packet into `(client_ipv4, session_port, payload)`.
#[inline]
pub fn parse_jkwt_envelope(data: &[u8]) -> Option<([u8; 4], u16, &[u8])> {
    if data.len() < JKWT_HEADER_LEN || data[0..4] != WT_PROXY_MAGIC {
        return None;
    }
    let ipv4 = [data[4], data[5], data[6], data[7]];
    let port = u16::from_be_bytes([data[8], data[9]]);
    Some((ipv4, port, &data[JKWT_HEADER_LEN..]))
}

/// Create a tuned non-blocking UDP socket with generous OS send/recv buffers.
pub fn create_tuned_std_udp_socket(bind_addr: SocketAddr, buf_size: usize) -> Result<std::net::UdpSocket> {
    let domain = match bind_addr {
        SocketAddr::V4(_) => Domain::IPV4,
        SocketAddr::V6(_) => Domain::IPV6,
    };
    let sock = Socket::new(domain, Type::DGRAM, Some(Protocol::UDP))
        .context("create UDP socket")?;
    if bind_addr.is_ipv6() && bind_addr.ip().is_unspecified() {
        // Dual-stack bind when binding :: so both IPv4 and IPv6 clients work
        let _ = sock.set_only_v6(false);
    }
    // Best-effort OS buffer sizing (kernel rmem_max/wmem_max may clamp silently)
    let _ = sock.set_recv_buffer_size(buf_size);
    let _ = sock.set_send_buffer_size(buf_size);
    sock.set_nonblocking(true).context("set UDP nonblocking")?;
    sock.bind(&bind_addr.into())
        .with_context(|| format!("bind UDP socket on {bind_addr}"))?;
    Ok(sock.into())
}

/// Create a connected per-session raw UDP socket matching target's address family.
pub async fn create_raw_udp_socket(target_addr: SocketAddr) -> Result<UdpSocket> {
    let bind_addr = match target_addr {
        SocketAddr::V4(_) => SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0),
        SocketAddr::V6(_) => SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 0),
    };
    let std_sock = create_tuned_std_udp_socket(bind_addr, 2 * 1024 * 1024)?;
    let udp = UdpSocket::from_std(std_sock).context("wrap raw UDP socket in tokio")?;
    udp.connect(target_addr)
        .await
        .with_context(|| format!("connect raw UDP socket to {target_addr}"))?;
    Ok(udp)
}

/// Shared loopback UDP socket speaking the 10-byte `JKWT` envelope to patched `openjkded`.
pub struct EnvelopeBackend {
    pub socket: Arc<UdpSocket>,
    sessions: DashMap<([u8; 4], u16), Arc<BrowserSink>>,
    next_port: AtomicU16,
}

impl EnvelopeBackend {
    pub fn bind_loopback() -> Result<Arc<Self>> {
        let std_sock = create_tuned_std_udp_socket(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            4 * 1024 * 1024,
        )?;
        let socket = Arc::new(UdpSocket::from_std(std_sock)?);
        let backend = Arc::new(Self {
            socket,
            sessions: DashMap::new(),
            next_port: AtomicU16::new(SESSION_PORT_MIN),
        });
        Ok(backend)
    }

    pub fn spawn_recv_loop(self: &Arc<Self>) -> tokio::task::JoinHandle<()> {
        let backend = Arc::clone(self);
        tokio::spawn(async move {
            let mut buf = vec![0u8; 65536];
            loop {
                match backend.socket.recv(&mut buf).await {
                    Ok(n) => {
                        if let Some((client_ipv4, session_port, payload)) =
                            parse_jkwt_envelope(&buf[..n])
                        {
                            if let Some(sink) = backend.sessions.get(&(client_ipv4, session_port)) {
                                sink.send_to_browser(payload);
                            }
                        }
                    }
                    Err(e) => {
                        if matches!(
                            e.kind(),
                            std::io::ErrorKind::ConnectionRefused
                                | std::io::ErrorKind::WouldBlock
                                | std::io::ErrorKind::Interrupted
                        ) {
                            continue;
                        }
                        eprintln!("[WT] Envelope backend recv error: {e}");
                        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                    }
                }
            }
        })
    }

    /// Allocate a synthetic port in 10000..=60000 unique for `client_ipv4`.
    pub fn allocate_port(&self, client_ipv4: [u8; 4]) -> Result<u16> {
        for _ in 0..50000 {
            let p = loop {
                let cur = self.next_port.load(Ordering::Relaxed);
                let next = if cur >= SESSION_PORT_MAX {
                    SESSION_PORT_MIN
                } else {
                    cur + 1
                };
                if self
                    .next_port
                    .compare_exchange_weak(cur, next, Ordering::Relaxed, Ordering::Relaxed)
                    .is_ok()
                {
                    break cur;
                }
            };
            if !self.sessions.contains_key(&(client_ipv4, p)) {
                return Ok(p);
            }
        }
        Err(anyhow!("No free synthetic session ports"))
    }

    pub fn register(&self, client_ipv4: [u8; 4], session_port: u16, sink: Arc<BrowserSink>) {
        self.sessions.insert((client_ipv4, session_port), sink);
    }

    pub fn unregister(&self, client_ipv4: [u8; 4], session_port: u16, expected: &Arc<BrowserSink>) {
        self.sessions
            .remove_if(&(client_ipv4, session_port), |_, v| Arc::ptr_eq(v, expected));
    }
}

/// Per-IP concurrent dynamic-proxy session limiter with RAII drop release.
#[derive(Default)]
pub struct DynamicSessionLimiter {
    counts: Mutex<HashMap<[u8; 4], usize>>,
}

pub struct DynamicSlotGuard {
    limiter: Arc<DynamicSessionLimiter>,
    client_ipv4: [u8; 4],
}

impl Drop for DynamicSlotGuard {
    fn drop(&mut self) {
        let mut map = self.limiter.counts.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cnt) = map.get_mut(&self.client_ipv4) {
            if *cnt <= 1 {
                map.remove(&self.client_ipv4);
            } else {
                *cnt -= 1;
            }
        }
    }
}

impl DynamicSessionLimiter {
    pub fn try_acquire(
        self: &Arc<Self>,
        client_ipv4: [u8; 4],
        max_per_ip: usize,
    ) -> Option<DynamicSlotGuard> {
        let limit = max_per_ip.max(1);
        let mut map = self.counts.lock().unwrap_or_else(|e| e.into_inner());
        let cur = map.get(&client_ipv4).copied().unwrap_or(0);
        if cur >= limit {
            return None;
        }
        map.insert(client_ipv4, cur + 1);
        Some(DynamicSlotGuard {
            limiter: Arc::clone(self),
            client_ipv4,
        })
    }

    #[cfg(test)]
    pub fn count_for(&self, client_ipv4: [u8; 4]) -> usize {
        self.counts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&client_ipv4)
            .copied()
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_jkwt_envelope_roundtrip() {
        let payload = b"\xff\xff\xff\xffgetstatus\n";
        let mut pkt = vec![0u8; JKWT_HEADER_LEN + payload.len()];
        write_jkwt_header(&mut pkt, [192, 168, 86, 42], 12345);
        pkt[JKWT_HEADER_LEN..].copy_from_slice(payload);

        assert_eq!(&pkt[0..4], b"JKWT");
        assert_eq!(&pkt[4..8], &[192, 168, 86, 42]);
        assert_eq!(&pkt[8..10], &12345u16.to_be_bytes());

        let (ip, port, body) = parse_jkwt_envelope(&pkt).unwrap();
        assert_eq!(ip, [192, 168, 86, 42]);
        assert_eq!(port, 12345);
        assert_eq!(body, payload);

        // Short or bad magic rejected
        assert!(parse_jkwt_envelope(&pkt[..9]).is_none());
        let mut bad = pkt.clone();
        bad[0] = b'X';
        assert!(parse_jkwt_envelope(&bad).is_none());
    }

    #[test]
    fn test_dynamic_session_limiter_raii() {
        let lim = Arc::new(DynamicSessionLimiter::default());
        let ip = [10, 0, 0, 5];
        let g1 = lim.try_acquire(ip, 2).unwrap();
        let g2 = lim.try_acquire(ip, 2).unwrap();
        assert!(lim.try_acquire(ip, 2).is_none());
        assert_eq!(lim.count_for(ip), 2);
        drop(g1);
        assert_eq!(lim.count_for(ip), 1);
        let g3 = lim.try_acquire(ip, 2).unwrap();
        assert_eq!(lim.count_for(ip), 2);
        drop(g2);
        drop(g3);
        assert_eq!(lim.count_for(ip), 0);
    }

    #[tokio::test]
    async fn test_envelope_port_allocation_wraps() {
        let backend = EnvelopeBackend::bind_loopback().unwrap();
        let ip = [127, 0, 0, 1];
        let p1 = backend.allocate_port(ip).unwrap();
        let p2 = backend.allocate_port(ip).unwrap();
        assert_eq!(p1, SESSION_PORT_MIN);
        assert_eq!(p2, SESSION_PORT_MIN + 1);
    }

    #[test]
    fn test_path_requests_dgram_frag() {
        assert!(!path_requests_dgram_frag("/jk"));
        assert!(!path_requests_dgram_frag("/jk/29070"));
        assert!(!path_requests_dgram_frag("/jk/29070?frag=0"));
        assert!(!path_requests_dgram_frag("/jk/29070?foo=1&bar=2"));
        assert!(path_requests_dgram_frag("/jk/29070?frag=1"));
        assert!(path_requests_dgram_frag("/jk/29070?foo=bar&frag=1"));
        assert!(path_requests_dgram_frag("/jk/proxy/1.2.3.4/29070?FRAG=true"));
    }

    #[test]
    fn test_dgram_frag_chunking_and_roundtrip() {
        // Fits in one datagram -> None (should be sent raw)
        assert!(compute_dgram_frag_chunk_size(1100, 1157).is_none());
        // Too huge (GAMESTATE) -> None (should use uni-stream)
        assert!(compute_dgram_frag_chunk_size(MAX_DGRAM_FRAG_PAYLOAD + 1, 1157).is_none());
        // Tiny MTU -> None
        assert!(compute_dgram_frag_chunk_size(1500, 200).is_none());

        // Typical 3324B map_restart packet over 1157B initial QUIC datagram MTU
        let (chunk_size, frag_count) = compute_dgram_frag_chunk_size(3324, 1157).unwrap();
        assert_eq!(frag_count, 3);
        assert_eq!(chunk_size, 1108); // balanced: 3 * 1108 = 3324, each dgram = 1116B <= 1157B!
        assert!(chunk_size + WT_FRAG_HEADER_LEN <= 1157);

        // Edge case: payload just 1 byte over max_dgram
        let (chunk_size2, frag_count2) = compute_dgram_frag_chunk_size(1158, 1157).unwrap();
        assert_eq!(frag_count2, 2);
        assert_eq!(chunk_size2, 579);

        // Roundtrip encode/decode across various lengths and MTUs
        for &(len, mtu) in &[
            (1158usize, 1157usize),
            (1308, 1157),
            (3324, 1157),
            (3900, 1150),
            (6144, 1157),
            (6144, 1400),
        ] {
            let payload: Vec<u8> = (0..len).map(|i| ((i * 31 + 17) & 0xff) as u8).collect();
            let (cs, fc) = compute_dgram_frag_chunk_size(len, mtu).unwrap();
            let chunks = payload.chunks(cs);
            assert_eq!(chunks.len(), fc);
            let mut reassembled = Vec::with_capacity(len);
            let mut buf = [0u8; MAX_FRAG_DGRAM_BUF];
            for (idx, chunk) in chunks.enumerate() {
                let n = encode_dgram_fragment(&mut buf, 0x1234, idx as u8, fc as u8, chunk);
                assert!(n <= mtu, "frag {idx} len {n} exceeded mtu {mtu}");
                assert_eq!(&buf[0..4], &WT_FRAG_MAGIC);
                assert_eq!(u16::from_be_bytes([buf[4], buf[5]]), 0x1234);
                assert_eq!(buf[6], idx as u8);
                assert_eq!(buf[7], fc as u8);
                reassembled.extend_from_slice(&buf[WT_FRAG_HEADER_LEN..n]);
            }
            assert_eq!(reassembled, payload);
        }
    }
}
