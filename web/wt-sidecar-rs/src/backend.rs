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
const SESSION_PORT_MIN: u16 = 10000;
const SESSION_PORT_MAX: u16 = 60000;

/// Fast non-blocking handle for pushing server -> browser payloads.
pub struct BrowserSink {
    pub conn: Arc<Connection>,
    pub uni_tx: mpsc::Sender<Vec<u8>>,
    pub packets_out: AtomicU64,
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
        Self {
            conn,
            uni_tx,
            packets_out: AtomicU64::new(0),
            streams_out: AtomicU64::new(0),
        }
    }

    /// Hot-path Server -> Browser dispatch:
    /// - Attempts zero-alloc non-blocking QUIC datagram send when payload fits `max_datagram_size()`.
    /// - Cleanly falls back to a WebTransport unidirectional stream for oversized payloads.
    #[inline]
    pub fn send_to_browser(&self, payload: &[u8]) -> BrowserSendOutcome {
        if payload.is_empty() {
            return BrowserSendOutcome::Dropped;
        }
        self.packets_out.fetch_add(1, Ordering::Relaxed);

        let fits_dgram = self
            .conn
            .max_datagram_size()
            .is_some_and(|max_sz| payload.len() <= max_sz);

        if fits_dgram {
            match self.conn.send_datagram(payload) {
                Ok(()) => return BrowserSendOutcome::Datagram,
                Err(SendDatagramError::TooLarge | SendDatagramError::UnsupportedByPeer) => {
                    // Fall through to unidirectional stream fallback (e.g. PMTUD shrink race)
                }
                Err(_) => {
                    // Connection already closed or error
                    return BrowserSendOutcome::Dropped;
                }
            }
        }

        // Oversized packet (e.g. > max_datagram_size() gamestate/OOB burst):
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
}
