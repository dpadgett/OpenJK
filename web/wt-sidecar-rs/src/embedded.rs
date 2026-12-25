use crate::backend::{path_requests_dgram_frag, BrowserSendOutcome, BrowserSink};
use crate::cert::{
    cert_sha256_base64_from_pem, ensure_self_signed_ecdsa_cert, file_stat_sig, format_iso_utc,
    load_tls_server_config_from_pem,
};
use crate::demux::{
    DemuxState, DemuxUdpSocket, InboundPacket, TrackingCidGenerator, SERVER_CID_LEN,
};
use crate::policy::{is_origin_in_allowlist, peer_ip_to_ipv4_bytes, unwrap_ipv4_mapped};
use anyhow::{anyhow, Context, Result};
use dashmap::DashMap;
use rustls::ServerConfig as TlsServerConfig;
use sha2::{Digest, Sha256};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::os::fd::RawFd;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::runtime::{Builder as RuntimeBuilder, Runtime};
use tokio::sync::{mpsc, watch, Semaphore};
use wtransport::endpoint::IncomingSessionFuture;
use wtransport::Connection;

const DEFAULT_MAX_SESSIONS: usize = 128;
const MAX_UNI_STREAM_PAYLOAD: usize = 65536;
const MAX_CONCURRENT_INBOUND_UNI: usize = 64;
const MAX_QUEUED_OUTBOUND_UNI: usize = 128;
const FALLBACK_PORT_MIN: u16 = 10000;
const FALLBACK_PORT_MAX: u16 = 60000;
pub const MIGRATE_CLOSE_CODE: u32 = 0x4D4947;
pub const MIGRATE_CLOSE_REASON: &[u8] = b"MIGRATE";

#[derive(Debug, Clone)]
pub struct EmbeddedWtConfig {
    pub bind_ip: String,
    pub port: u16,
    pub cert_path: String,
    pub key_path: String,
    pub dev_cert_path: String,
    pub dev_key_path: String,
    pub dev_hash_file: String,
    pub san_ips: Vec<String>,
    pub san_dns: Vec<String>,
    pub allow_origins: Vec<String>,
    pub max_sessions: usize,
    pub stateless_reset_key: Option<String>,
}

impl Default for EmbeddedWtConfig {
    fn default() -> Self {
        Self {
            bind_ip: "0.0.0.0".to_string(),
            port: 29070,
            cert_path: String::new(),
            key_path: String::new(),
            dev_cert_path: ".wt-dev-cert.pem".to_string(),
            dev_key_path: ".wt-dev-key.pem".to_string(),
            dev_hash_file: ".wt-dev-cert-hash.json".to_string(),
            san_ips: Vec::new(),
            san_dns: Vec::new(),
            allow_origins: Vec::new(),
            max_sessions: DEFAULT_MAX_SESSIONS,
            stateless_reset_key: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct EmbeddedStatsSnapshot {
    pub demux_oob: u64,
    pub demux_jka: u64,
    pub demux_quic: u64,
    pub wt_rx: u64,
    pub wt_tx: u64,
    pub wt_streams_in: u64,
    pub wt_streams_out: u64,
    pub udp_tx: u64,
    pub rx_dropped: u64,
    pub errors: u64,
    pub active_sessions: u32,
    pub max_sessions: u32,
    pub max_dgram: u32,
    pub bound_port: u16,
    pub cert_sha256_b64: String,
}

struct EmbeddedStats {
    wt_rx: AtomicU64,
    wt_tx: AtomicU64,
    wt_streams_in: AtomicU64,
    wt_streams_out: AtomicU64,
    active_sessions: AtomicUsize,
    max_sessions: usize,
    last_max_dgram: AtomicU32,
    bound_port: u16,
    cert_sha256_b64: RwLock<String>,
}

struct SessionSlotGuard {
    stats: Arc<EmbeddedStats>,
}

impl SessionSlotGuard {
    fn try_acquire(stats: &Arc<EmbeddedStats>) -> Option<Self> {
        let limit = stats.max_sessions.max(1);
        loop {
            let cur = stats.active_sessions.load(Ordering::Acquire);
            if cur >= limit {
                return None;
            }
            if stats
                .active_sessions
                .compare_exchange_weak(cur, cur + 1, Ordering::AcqRel, Ordering::Relaxed)
                .is_ok()
            {
                return Some(Self {
                    stats: Arc::clone(stats),
                });
            }
        }
    }
}

impl Drop for SessionSlotGuard {
    fn drop(&mut self) {
        self.stats.active_sessions.fetch_sub(1, Ordering::AcqRel);
    }
}

struct EmbeddedSession {
    sink: Arc<BrowserSink>,
}

struct EmbeddedRuntimeState {
    demux_state: Arc<DemuxState>,
    sessions: Arc<DashMap<([u8; 4], u16), Arc<EmbeddedSession>>>,
    allow_origins: Arc<Vec<String>>,
    stats: Arc<EmbeddedStats>,
    next_fallback_port: AtomicU16,
    migrate_frozen: Arc<AtomicBool>,
}

/// Derive a deterministic 32-byte QUIC stateless reset HMAC key from a shared secret string.
/// Returns `None` if empty/whitespace (caller falls back to random ephemeral key).
pub fn derive_stateless_reset_key_bytes(secret: &str) -> Option<[u8; 32]> {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return None;
    }
    let digest = Sha256::digest(trimmed.as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    Some(out)
}

fn build_endpoint_config(stateless_reset_key: Option<&str>) -> (quinn::EndpointConfig, bool) {
    if let Some(key_bytes) = stateless_reset_key.and_then(derive_stateless_reset_key_bytes) {
        let hmac_key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &key_bytes);
        (quinn::EndpointConfig::new(Arc::new(hmac_key)), true)
    } else {
        (quinn::EndpointConfig::default(), false)
    }
}

/// Split a comma/semicolon/whitespace-separated cvar list into trimmed non-empty strings.
pub fn parse_cvar_list(raw: &str) -> Vec<String> {
    raw.split(|c: char| c == ',' || c == ';' || c.is_whitespace())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect()
}

/// Accept WebTransport CONNECT on `/jk` or `/jk/<anything>` (e.g. `/jk/29070`),
/// rejecting non-`/jk` paths and dynamic-proxy paths (`/jk/proxy/...`).
pub fn is_embedded_wt_path_allowed(path: &str) -> bool {
    let clean = path.split('?').next().unwrap_or("").trim_end_matches('/');
    if clean == "/jk" {
        return true;
    }
    if let Some(rest) = clean.strip_prefix("/jk/") {
        return !rest.is_empty() && rest != "proxy" && !rest.starts_with("proxy/");
    }
    false
}

fn resolve_embedded_bind_ip(host: &str) -> Result<IpAddr> {
    let trimmed = host.trim();
    if trimmed.is_empty() {
        return Ok(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    }
    let clean = if trimmed.starts_with('[') && trimmed.ends_with(']') {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    };
    if let Ok(ip) = clean.parse::<IpAddr>() {
        return Ok(ip);
    }
    if clean.eq_ignore_ascii_case("localhost") {
        return Ok(IpAddr::V4(Ipv4Addr::LOCALHOST));
    }
    use std::net::ToSocketAddrs;
    let mut addrs = (clean, 0u16)
        .to_socket_addrs()
        .with_context(|| format!("resolve bind_ip '{host}'"))?;
    addrs
        .next()
        .map(|s| s.ip())
        .ok_or_else(|| anyhow!("No IP resolved for bind_ip '{host}'"))
}

fn build_quic_server_config(tls_config: TlsServerConfig) -> Result<quinn::ServerConfig> {
    let mut transport = quinn::TransportConfig::default();

    // PMTUD up to 1452 B (Ethernet 1500 - IPv4 20 - UDP 8) starting at RFC-safe 1200 B.
    // Raises server->browser max_datagram_size to ~1421 B (0% uni-stream fallback for JKA <= 1400 B).
    let mut mtu_cfg = quinn::MtuDiscoveryConfig::default();
    mtu_cfg
        .upper_bound(1452)
        .interval(Duration::from_secs(600))
        .minimum_change(20)
        .black_hole_cooldown(Duration::from_secs(60));

    transport
        .initial_mtu(1200)
        .min_mtu(1200)
        .mtu_discovery_config(Some(mtu_cfg))
        .datagram_receive_buffer_size(Some(2 * 1024 * 1024))
        .datagram_send_buffer_size(2 * 1024 * 1024)
        .max_concurrent_uni_streams(quinn::VarInt::from_u32(1024))
        .max_concurrent_bidi_streams(quinn::VarInt::from_u32(64))
        .send_window(4 * 1024 * 1024)
        .receive_window(quinn::VarInt::from_u32(4 * 1024 * 1024))
        .stream_receive_window(quinn::VarInt::from_u32(256 * 1024))
        .max_idle_timeout(Some(
            quinn::IdleTimeout::try_from(Duration::from_secs(60))
                .context("set QUIC max_idle_timeout")?,
        ))
        .keep_alive_interval(Some(Duration::from_secs(15)))
        .enable_segmentation_offload(false);

    let crypto = Arc::new(
        quinn::crypto::rustls::QuicServerConfig::try_from(tls_config)
            .context("build Quinn rustls QuicServerConfig")?,
    );
    let mut quic_cfg = quinn::ServerConfig::with_crypto(crypto);
    quic_cfg.transport_config(Arc::new(transport));
    quic_cfg.migration(true);
    Ok(quic_cfg)
}

fn allocate_session_port(
    sessions: &DashMap<([u8; 4], u16), Arc<EmbeddedSession>>,
    next_fallback: &AtomicU16,
    client_ipv4: [u8; 4],
    preferred_port: u16,
) -> Option<u16> {
    if preferred_port != 0 && !sessions.contains_key(&(client_ipv4, preferred_port)) {
        return Some(preferred_port);
    }
    for _ in 0..50000 {
        let p = loop {
            let cur = next_fallback.load(Ordering::Relaxed);
            let next = if cur >= FALLBACK_PORT_MAX {
                FALLBACK_PORT_MIN
            } else {
                cur + 1
            };
            if next_fallback
                .compare_exchange_weak(cur, next, Ordering::Relaxed, Ordering::Relaxed)
                .is_ok()
            {
                break cur;
            }
        };
        if !sessions.contains_key(&(client_ipv4, p)) {
            return Some(p);
        }
    }
    None
}

async fn handle_embedded_incoming(
    quic_incoming: quinn::Incoming,
    rt_state: Arc<EmbeddedRuntimeState>,
) {
    let incoming_addr = quic_incoming.remote_address();
    let _quic_peer_guard = rt_state.demux_state.enter_quic_conn(incoming_addr);

    let request = match IncomingSessionFuture::with_quic_incoming(quic_incoming).await {
        Ok(req) => req,
        Err(_) => {
            // Normal for wt_probe.py (1-RTT TLS cert probe disconnecting before CONNECT)
            // or aborted QUIC handshakes.
            return;
        }
    };

    let path = request.path().to_string();
    let origin = request.origin().map(ToString::to_string);
    let peer_addr = request.remote_address();
    let peer_ip = unwrap_ipv4_mapped(peer_addr.ip());

    // 1. Enforce Origin allowlist (403 on unauthorized/missing Origin when non-empty)
    if !is_origin_in_allowlist(&rt_state.allow_origins, origin.as_deref()) {
        println!(
            "[WT-DED] Rejected origin: client={peer_ip} origin={:?} path={path}",
            origin.as_deref().unwrap_or("")
        );
        request.forbidden().await;
        return;
    }

    // 2. Enforce /jk or /jk/<anything> path
    if !is_embedded_wt_path_allowed(&path) {
        println!("[WT-DED] Rejected path (404): client={peer_ip} path={path}");
        request.not_found().await;
        return;
    }

    // 2b. Reject new WebTransport sessions while source host is migration-frozen so
    //     re-dialing browsers never re-stick to the frozen source server.
    if rt_state.migrate_frozen.load(Ordering::Acquire) {
        println!("[WT-DED] Rejected session (migrate frozen): client={peer_ip} path={path}");
        request.not_found().await;
        return;
    }

    // 3. Enforce max_sessions limit atomically (429 when full)
    let Some(_slot_guard) = SessionSlotGuard::try_acquire(&rt_state.stats) else {
        println!(
            "[WT-DED] Rejected session (429): max_sessions={} reached (client={peer_ip})",
            rt_state.stats.max_sessions
        );
        request.too_many_requests().await;
        return;
    };

    // 4. Accept WebTransport session (HTTP/3 200)
    let conn: Arc<Connection> = match request.accept().await {
        Ok(c) => Arc::new(c),
        Err(_) => return,
    };

    // Guard against freeze racing with request.accept().await
    if rt_state.migrate_frozen.load(Ordering::Acquire) {
        conn.close(
            wtransport::VarInt::from_u32(MIGRATE_CLOSE_CODE),
            MIGRATE_CLOSE_REASON,
        );
        return;
    }

    let client_ipv4 = peer_ip_to_ipv4_bytes(peer_ip);
    let Some(session_port) = allocate_session_port(
        &rt_state.sessions,
        &rt_state.next_fallback_port,
        client_ipv4,
        peer_addr.port(),
    ) else {
        conn.close(wtransport::VarInt::from_u32(1), b"no session port");
        return;
    };

    let sid = conn.stable_id();
    let init_max_dgram = conn.max_datagram_size().unwrap_or(0);
    if init_max_dgram > 0 {
        rt_state
            .stats
            .last_max_dgram
            .store(init_max_dgram as u32, Ordering::Relaxed);
    }

    // 5. Per-session Server -> Browser unidirectional stream fallback worker
    let (uni_tx, mut uni_rx) = mpsc::channel::<Vec<u8>>(MAX_QUEUED_OUTBOUND_UNI);
    let uni_conn = Arc::clone(&conn);
    let uni_out_task = tokio::spawn(async move {
        while let Some(payload) = uni_rx.recv().await {
            let c = Arc::clone(&uni_conn);
            tokio::spawn(async move {
                if let Ok(opening) = c.open_uni().await {
                    if let Ok(mut stream) = opening.await {
                        if stream.write_all(&payload).await.is_ok() {
                            let _ = stream.finish().await;
                        }
                    }
                }
            });
        }
    });

    let dgram_frag = path_requests_dgram_frag(&path);
    let sink = Arc::new(BrowserSink::with_dgram_frag(
        Arc::clone(&conn),
        uni_tx,
        dgram_frag,
    ));
    let session_entry = Arc::new(EmbeddedSession {
        sink: Arc::clone(&sink),
    });
    rt_state
        .sessions
        .insert((client_ipv4, session_port), Arc::clone(&session_entry));

    println!(
        "[WT-DED] Session {sid} connected: {}:{session_port} (init_max_dgram={init_max_dgram}B, frag={}) path={path}",
        Ipv4Addr::from(client_ipv4),
        if dgram_frag { "on" } else { "off" }
    );

    // 6. Browser -> Server unidirectional stream fallback RX loop
    let uni_in_conn = Arc::clone(&conn);
    let uni_in_state = Arc::clone(&rt_state);
    let uni_in_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_INBOUND_UNI));
    let uni_in_task = tokio::spawn(async move {
        while let Ok(mut recv_stream) = uni_in_conn.accept_uni().await {
            let Ok(permit) = Arc::clone(&uni_in_sem).acquire_owned().await else {
                break;
            };
            let st = Arc::clone(&uni_in_state);
            tokio::spawn(async move {
                let _permit = permit;
                let mut assembled = Vec::with_capacity(2048);
                let mut chunk = [0u8; 4096];
                loop {
                    match recv_stream.read(&mut chunk).await {
                        Ok(Some(n)) => {
                            if assembled.len() + n <= MAX_UNI_STREAM_PAYLOAD {
                                assembled.extend_from_slice(&chunk[..n]);
                            } else {
                                recv_stream.stop(wtransport::VarInt::from_u32(0));
                                st.demux_state.counters.errors.fetch_add(1, Ordering::Relaxed);
                                return;
                            }
                        }
                        Ok(None) => break,
                        Err(_) => return,
                    }
                }
                if !assembled.is_empty() {
                    st.stats.wt_rx.fetch_add(1, Ordering::Relaxed);
                    st.stats.wt_streams_in.fetch_add(1, Ordering::Relaxed);
                    st.demux_state
                        .push_wt_packet(client_ipv4, session_port, assembled);
                }
            });
        }
    });

    // 7. Hot-path Browser -> Server QUIC datagram RX loop
    let mut rx_count: u64 = 0;
    while let Ok(dgram) = conn.receive_datagram().await {
        let payload: &[u8] = &dgram;
        if payload.is_empty() {
            continue;
        }
        rx_count += 1;
        if let Some(m) = conn.max_datagram_size() {
            rt_state
                .stats
                .last_max_dgram
                .store(m as u32, Ordering::Relaxed);
        }
        rt_state.stats.wt_rx.fetch_add(1, Ordering::Relaxed);
        rt_state
            .demux_state
            .push_wt_packet(client_ipv4, session_port, payload.to_vec());
    }

    // 8. Clean session teardown
    uni_in_task.abort();
    uni_out_task.abort();
    rt_state
        .sessions
        .remove_if(&(client_ipv4, session_port), |_, v| {
            Arc::ptr_eq(v, &session_entry)
        });

    let final_max_dgram = conn.max_datagram_size().unwrap_or(0);
    if final_max_dgram > 0 {
        rt_state
            .stats
            .last_max_dgram
            .store(final_max_dgram as u32, Ordering::Relaxed);
    }

    println!(
        "[WT-DED] Session {sid} closed: {}:{session_port} (rx={rx_count}, tx={}, frag_msgs={}, frags={}, streams_out={}, max_dgram={final_max_dgram}B)",
        Ipv4Addr::from(client_ipv4),
        sink.packets_out.load(Ordering::Relaxed),
        sink.frag_msgs_out.load(Ordering::Relaxed),
        sink.frags_out.load(Ordering::Relaxed),
        sink.streams_out.load(Ordering::Relaxed),
    );
}

/// Embedded single-socket UDP + WebTransport server owned by `openjkded`.
pub struct EmbeddedWtServer {
    runtime: Option<Runtime>,
    shutdown_tx: Option<watch::Sender<bool>>,
    quinn_endpoint: Option<quinn::Endpoint>,
    demux_socket: Arc<DemuxUdpSocket>,
    demux_state: Arc<DemuxState>,
    sessions: Arc<DashMap<([u8; 4], u16), Arc<EmbeddedSession>>>,
    stats: Arc<EmbeddedStats>,
    migrate_frozen: Arc<AtomicBool>,
}

impl EmbeddedWtServer {
    pub fn start(cfg: EmbeddedWtConfig) -> Result<Self> {
        // 1. Collect SAN IPs & DNS (including non-unspecified bind_ip)
        let bind_ip = resolve_embedded_bind_ip(&cfg.bind_ip)?;
        let mut san_ips = cfg.san_ips.clone();
        if !bind_ip.is_unspecified() {
            san_ips.push(bind_ip.to_string());
        }
        let san_dns = cfg.san_dns.clone();

        // 2. Load external PEM cert OR ensure <=14d self-signed ECDSA P-256 dev cert
        let using_external_cert = !cfg.cert_path.trim().is_empty() && !cfg.key_path.trim().is_empty();
        let (cert_path, key_path, initial_sha256_b64) = if using_external_cert {
            let cp = PathBuf::from(cfg.cert_path.trim());
            let kp = PathBuf::from(cfg.key_path.trim());
            let sha = cert_sha256_base64_from_pem(&cp)?;
            (cp, kp, sha)
        } else {
            let dev_cert = if cfg.dev_cert_path.trim().is_empty() {
                ".wt-dev-cert.pem"
            } else {
                cfg.dev_cert_path.trim()
            };
            let dev_key = if cfg.dev_key_path.trim().is_empty() {
                ".wt-dev-key.pem"
            } else {
                cfg.dev_key_path.trim()
            };
            let cp = PathBuf::from(dev_cert);
            let kp = PathBuf::from(dev_key);
            let hp = if cfg.dev_hash_file.trim().is_empty() {
                None
            } else {
                Some(PathBuf::from(cfg.dev_hash_file.trim()))
            };
            let res = ensure_self_signed_ecdsa_cert(
                &cp,
                &kp,
                hp.as_deref(),
                &san_ips,
                &san_dns,
                13.0,
                5.0,
                false,
            )
            .context("ensure self-signed ECDSA P-256 certificate")?;
            println!(
                "[WT-DED] ECDSA dev cert: {} (SHA-256={}, valid until {})",
                res.cert_path.display(),
                res.sha256_base64,
                format_iso_utc(res.not_after)
            );
            (cp, kp, res.sha256_base64)
        };

        let tls_config = load_tls_server_config_from_pem(&cert_path, &key_path)
            .context("load initial TLS certificate and private key")?;
        let quic_server_config = build_quic_server_config(tls_config)?;

        // 3. Create demux state + Tokio runtime
        let demux_state = DemuxState::new().context("create demux state and eventfd")?;
        let runtime = RuntimeBuilder::new_multi_thread()
            .worker_threads(2)
            .thread_name("openjk-wt")
            .enable_all()
            .build()
            .context("start embedded Tokio runtime")?;

        let bind_addr = SocketAddr::new(bind_ip, cfg.port);
        let max_sessions = if cfg.max_sessions == 0 {
            DEFAULT_MAX_SESSIONS
        } else {
            cfg.max_sessions
        };
        let sessions = Arc::new(DashMap::new());
        let migrate_frozen = Arc::new(AtomicBool::new(false));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let (demux_socket, quinn_endpoint, stats) = runtime.block_on(async {
            let demux_socket = DemuxUdpSocket::bind(bind_addr, Arc::clone(&demux_state))?;
            let bound_port = demux_socket.bound_addr().port();

            let (mut endpoint_cfg, reset_key_configured) =
                build_endpoint_config(cfg.stateless_reset_key.as_deref());
            println!(
                "[WT-DED] QUIC stateless reset key: {}",
                if reset_key_configured {
                    "configured"
                } else {
                    "ephemeral"
                }
            );
            let cid_state = Arc::clone(&demux_state);
            endpoint_cfg
                .cid_generator(move || Box::new(TrackingCidGenerator::new(Arc::clone(&cid_state))))
                .grease_quic_bit(false);

            let endpoint = quinn::Endpoint::new_with_abstract_socket(
                endpoint_cfg,
                Some(quic_server_config),
                Arc::clone(&demux_socket) as Arc<dyn quinn::AsyncUdpSocket>,
                Arc::new(quinn::TokioRuntime),
            )
            .context("start single-socket Quinn QUIC endpoint")?;

            let stats = Arc::new(EmbeddedStats {
                wt_rx: AtomicU64::new(0),
                wt_tx: AtomicU64::new(0),
                wt_streams_in: AtomicU64::new(0),
                wt_streams_out: AtomicU64::new(0),
                active_sessions: AtomicUsize::new(0),
                max_sessions,
                last_max_dgram: AtomicU32::new(0),
                bound_port,
                cert_sha256_b64: RwLock::new(initial_sha256_b64),
            });

            let rt_state = Arc::new(EmbeddedRuntimeState {
                demux_state: Arc::clone(&demux_state),
                sessions: Arc::clone(&sessions),
                allow_origins: Arc::new(cfg.allow_origins.clone()),
                stats: Arc::clone(&stats),
                next_fallback_port: AtomicU16::new(FALLBACK_PORT_MIN),
                migrate_frozen: Arc::clone(&migrate_frozen),
            });

            // Accept loop task
            let ep_accept = endpoint.clone();
            let mut rx_accept = shutdown_rx.clone();
            let st_accept = Arc::clone(&rt_state);
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        incoming_opt = ep_accept.accept() => {
                            let Some(incoming) = incoming_opt else {
                                break;
                            };
                            let st = Arc::clone(&st_accept);
                            tokio::spawn(handle_embedded_incoming(incoming, st));
                        }
                        _ = rx_accept.changed() => {
                            if *rx_accept.borrow() {
                                break;
                            }
                        }
                    }
                }
            });

            // Periodic stale QUIC peer / retired DCID sweep task
            let sweep_state = Arc::clone(&demux_state);
            let mut rx_sweep = shutdown_rx.clone();
            tokio::spawn(async move {
                let mut ticker = tokio::time::interval(Duration::from_secs(10));
                ticker.tick().await;
                loop {
                    tokio::select! {
                        _ = ticker.tick() => sweep_state.sweep_stale(),
                        _ = rx_sweep.changed() => {
                            if *rx_sweep.borrow() {
                                break;
                            }
                        }
                    }
                }
            });

            // Certificate hot-reload (external PEM) OR auto-rotation (dev cert) watcher task
            let ep_cert = endpoint.clone();
            let stats_cert = Arc::clone(&stats);
            let mut rx_cert = shutdown_rx.clone();
            if using_external_cert {
                let cp = cert_path.clone();
                let kp = key_path.clone();
                tokio::spawn(async move {
                    let mut last_sig = (file_stat_sig(&cp).ok(), file_stat_sig(&kp).ok());
                    let mut ticker = tokio::time::interval(Duration::from_secs(2));
                    ticker.tick().await;
                    loop {
                        tokio::select! {
                            _ = ticker.tick() => {
                                let cur_sig = (file_stat_sig(&cp).ok(), file_stat_sig(&kp).ok());
                                if cur_sig.0.is_some() && cur_sig.1.is_some() && cur_sig != last_sig {
                                    match load_tls_server_config_from_pem(&cp, &kp)
                                        .and_then(build_quic_server_config)
                                    {
                                        Ok(new_cfg) => {
                                            ep_cert.set_server_config(Some(new_cfg));
                                            if let Ok(new_sha) = cert_sha256_base64_from_pem(&cp) {
                                                if let Ok(mut w) = stats_cert.cert_sha256_b64.write() {
                                                    *w = new_sha;
                                                }
                                            }
                                            last_sig = cur_sig;
                                            println!("[WT-DED] Hot-reloaded TLS cert from {}", cp.display());
                                        }
                                        Err(e) => {
                                            eprintln!("[WT-DED] Certificate reload warning: {e}");
                                        }
                                    }
                                }
                            }
                            _ = rx_cert.changed() => {
                                if *rx_cert.borrow() {
                                    break;
                                }
                            }
                        }
                    }
                });
            } else {
                let cp = cert_path.clone();
                let kp = key_path.clone();
                let hp = if cfg.dev_hash_file.trim().is_empty() {
                    None
                } else {
                    Some(PathBuf::from(cfg.dev_hash_file.trim()))
                };
                let san_ips_w = san_ips.clone();
                let san_dns_w = san_dns.clone();
                tokio::spawn(async move {
                    let mut ticker = tokio::time::interval(Duration::from_secs(1800));
                    ticker.tick().await;
                    loop {
                        tokio::select! {
                            _ = ticker.tick() => {
                                match ensure_self_signed_ecdsa_cert(
                                    &cp,
                                    &kp,
                                    hp.as_deref(),
                                    &san_ips_w,
                                    &san_dns_w,
                                    13.0,
                                    5.0,
                                    false,
                                ) {
                                    Ok(res) if res.regenerated => {
                                        match load_tls_server_config_from_pem(&cp, &kp)
                                            .and_then(build_quic_server_config)
                                        {
                                            Ok(new_cfg) => {
                                                ep_cert.set_server_config(Some(new_cfg));
                                                if let Ok(mut w) = stats_cert.cert_sha256_b64.write() {
                                                    *w = res.sha256_base64.clone();
                                                }
                                                println!(
                                                    "[WT-DED] Rotated self-signed ECDSA cert; SHA-256={}",
                                                    res.sha256_base64
                                                );
                                            }
                                            Err(e) => {
                                                eprintln!("[WT-DED] Dev cert rotation warning: {e}");
                                            }
                                        }
                                    }
                                    Ok(_) => {}
                                    Err(e) => {
                                        eprintln!("[WT-DED] Dev cert rotation warning: {e}");
                                    }
                                }
                            }
                            _ = rx_cert.changed() => {
                                if *rx_cert.borrow() {
                                    break;
                                }
                            }
                        }
                    }
                });
            }

            Ok::<_, anyhow::Error>((demux_socket, endpoint, stats))
        })?;

        Ok(Self {
            runtime: Some(runtime),
            shutdown_tx: Some(shutdown_tx),
            quinn_endpoint: Some(quinn_endpoint),
            demux_socket,
            demux_state,
            sessions,
            stats,
            migrate_frozen,
        })
    }

    pub fn export_active_dcids(&self) -> Vec<[u8; SERVER_CID_LEN]> {
        self.demux_state.export_active_dcids()
    }

    pub fn import_reset_dcids(&self, dcids: &[[u8; SERVER_CID_LEN]]) {
        self.demux_state.import_reset_dcids(dcids);
    }

    pub fn is_session(&self, ipv4: [u8; 4], port: u16) -> bool {
        self.sessions.contains_key(&(ipv4, port))
    }

    pub fn supports_dgram_frag(&self, ipv4: [u8; 4], port: u16) -> bool {
        self.sessions
            .get(&(ipv4, port))
            .is_some_and(|s| s.sink.dgram_frag_enabled)
    }

    pub fn set_migrate_frozen(&self, frozen: bool) {
        self.migrate_frozen.store(frozen, Ordering::Release);
        if frozen {
            let conns: Vec<Arc<Connection>> = self
                .sessions
                .iter()
                .map(|entry| Arc::clone(&entry.value().sink.conn))
                .collect();
            let n = conns.len();
            for conn in conns {
                conn.close(
                    wtransport::VarInt::from_u32(MIGRATE_CLOSE_CODE),
                    MIGRATE_CLOSE_REASON,
                );
            }
            println!(
                "[WT-DED] Migration freeze enabled (closed {n} active WebTransport session(s) with MIGRATE)"
            );
        } else {
            println!("[WT-DED] Migration freeze cleared (accepting WebTransport sessions)");
        }
    }

    #[inline]
    pub fn wake_fd(&self) -> RawFd {
        self.demux_state.rx_queue.wake_fd()
    }

    #[inline]
    pub fn clear_wake(&self) {
        self.demux_state.rx_queue.clear_wake();
    }

    #[inline]
    pub fn recv_packet(&self) -> Option<InboundPacket> {
        self.demux_state.rx_queue.pop()
    }

    pub fn record_error(&self) {
        self.demux_state.counters.errors.fetch_add(1, Ordering::Relaxed);
    }

    /// Unified single-socket TX:
    /// - Active WebTransport session -> `send_datagram()` (or `open_uni()` fallback if > `max_datagram_size()`)
    /// - Native JKA client -> direct non-blocking `sendto()` on the exact same single UDP socket FD
    pub fn send_packet(&self, ipv4: [u8; 4], port: u16, data: &[u8]) -> std::io::Result<usize> {
        if data.is_empty() {
            return Ok(0);
        }
        if let Some(sess) = self.sessions.get(&(ipv4, port)) {
            if let Some(m) = sess.sink.conn.max_datagram_size() {
                self.stats
                    .last_max_dgram
                    .store(m as u32, Ordering::Relaxed);
            }
            match sess.sink.send_to_browser(data) {
                BrowserSendOutcome::Datagram => {
                    self.stats.wt_tx.fetch_add(1, Ordering::Relaxed);
                    return Ok(data.len());
                }
                BrowserSendOutcome::UniStream => {
                    self.stats.wt_tx.fetch_add(1, Ordering::Relaxed);
                    self.stats.wt_streams_out.fetch_add(1, Ordering::Relaxed);
                    return Ok(data.len());
                }
                BrowserSendOutcome::Dropped => {
                    self.demux_state.counters.errors.fetch_add(1, Ordering::Relaxed);
                    return Ok(0);
                }
            }
        }

        match self.demux_socket.send_raw_udp(ipv4, port, data) {
            Ok(n) => {
                self.demux_state.counters.udp_tx.fetch_add(1, Ordering::Relaxed);
                Ok(n)
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => Ok(0),
            Err(e) => Err(e),
        }
    }

    pub fn snapshot_stats(&self) -> EmbeddedStatsSnapshot {
        let mut live_max_dgram: u32 = 0;
        for entry in self.sessions.iter() {
            if let Some(m) = entry.value().sink.conn.max_datagram_size() {
                live_max_dgram = live_max_dgram.max(m as u32);
            }
        }
        let max_dgram = if live_max_dgram > 0 {
            self.stats
                .last_max_dgram
                .store(live_max_dgram, Ordering::Relaxed);
            live_max_dgram
        } else {
            self.stats.last_max_dgram.load(Ordering::Relaxed)
        };

        let cert_sha256_b64 = self
            .stats
            .cert_sha256_b64
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();

        EmbeddedStatsSnapshot {
            demux_oob: self.demux_state.counters.demux_oob.load(Ordering::Relaxed),
            demux_jka: self.demux_state.counters.demux_jka.load(Ordering::Relaxed),
            demux_quic: self.demux_state.counters.demux_quic.load(Ordering::Relaxed),
            wt_rx: self.stats.wt_rx.load(Ordering::Relaxed),
            wt_tx: self.stats.wt_tx.load(Ordering::Relaxed),
            wt_streams_in: self.stats.wt_streams_in.load(Ordering::Relaxed),
            wt_streams_out: self.stats.wt_streams_out.load(Ordering::Relaxed),
            udp_tx: self.demux_state.counters.udp_tx.load(Ordering::Relaxed),
            rx_dropped: self.demux_state.counters.rx_dropped.load(Ordering::Relaxed),
            errors: self.demux_state.counters.errors.load(Ordering::Relaxed),
            active_sessions: self.stats.active_sessions.load(Ordering::Relaxed) as u32,
            max_sessions: self.stats.max_sessions as u32,
            max_dgram,
            bound_port: self.stats.bound_port,
            cert_sha256_b64,
        }
    }

    pub fn stop(mut self) {
        self.shutdown_inner();
    }

    fn shutdown_inner(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(true);
        }
        if let Some(ep) = self.quinn_endpoint.take() {
            ep.close(0u32.into(), b"shutdown");
        }
        self.sessions.clear();
        if let Some(rt) = self.runtime.take() {
            rt.shutdown_timeout(Duration::from_secs(2));
        }
    }
}

impl Drop for EmbeddedWtServer {
    fn drop(&mut self) {
        self.shutdown_inner();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
    use tempfile::tempdir;
    use wtransport::tls::Sha256Digest;
    use wtransport::{ClientConfig, Endpoint};

    #[test]
    fn test_parse_cvar_list_and_path_filter() {
        assert_eq!(
            parse_cvar_list("https://live.jactf.com, http://127.0.0.1:8086 ; https://a.b"),
            vec!["https://live.jactf.com", "http://127.0.0.1:8086", "https://a.b"]
        );
        assert!(is_embedded_wt_path_allowed("/jk"));
        assert!(is_embedded_wt_path_allowed("/jk/"));
        assert!(is_embedded_wt_path_allowed("/jk/29070"));
        assert!(is_embedded_wt_path_allowed("/jk/29170?v=1"));
        assert!(is_embedded_wt_path_allowed("/jk/custom/sub"));
        assert!(!is_embedded_wt_path_allowed("/"));
        assert!(!is_embedded_wt_path_allowed("/other"));
        assert!(!is_embedded_wt_path_allowed("/jk/proxy"));
        assert!(!is_embedded_wt_path_allowed("/jk/proxy/1.2.3.4/29070"));
    }

    #[test]
    fn test_single_socket_simultaneous_native_and_webtransport() {
        let dir = tempdir().unwrap();
        let cfg = EmbeddedWtConfig {
            bind_ip: "127.0.0.1".to_string(),
            port: 0, // OS assigns free ephemeral UDP port
            dev_cert_path: dir.path().join("cert.pem").to_string_lossy().into_owned(),
            dev_key_path: dir.path().join("key.pem").to_string_lossy().into_owned(),
            dev_hash_file: dir.path().join("hash.json").to_string_lossy().into_owned(),
            allow_origins: vec!["http://127.0.0.1:9999".to_string()],
            max_sessions: 16,
            ..Default::default()
        };

        let srv = EmbeddedWtServer::start(cfg).unwrap();
        let snap0 = srv.snapshot_stats();
        let port = snap0.bound_port;
        assert!(port > 0);
        assert!(srv.wake_fd() >= 0);

        let hash_bytes = BASE64.decode(&snap0.cert_sha256_b64).unwrap();
        assert_eq!(hash_bytes.len(), 32);
        let mut digest = [0u8; 32];
        digest.copy_from_slice(&hash_bytes);

        // 1. Native UDP client: send OOB + 300 netchan packets cycling byte 0 through 0x00..0xFF
        let native_sock = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        native_sock
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let native_port = native_sock.local_addr().unwrap().port();
        let srv_addr: SocketAddr = format!("127.0.0.1:{port}").parse().unwrap();

        native_sock
            .send_to(b"\xff\xff\xff\xffgetstatus\n", srv_addr)
            .unwrap();
        for seq in 0u32..300 {
            let mut pkt = vec![0u8; 48];
            pkt[0..4].copy_from_slice(&seq.to_le_bytes());
            pkt[4..6].copy_from_slice(&0x1201u16.to_le_bytes()); // adversarial qport_lo == 1
            native_sock.send_to(&pkt, srv_addr).unwrap();
        }

        // Wait & drain 301 native packets from unified RX queue, echoing back OOB via single socket
        let mut native_seen = 0usize;
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while native_seen < 301 && std::time::Instant::now() < deadline {
            if let Some(pkt) = srv.recv_packet() {
                assert_eq!(pkt.ipv4, [127, 0, 0, 1]);
                assert_eq!(pkt.port, native_port);
                if native_seen == 0 {
                    assert_eq!(pkt.data, b"\xff\xff\xff\xffgetstatus\n");
                    // Reply back over the EXACT same single socket!
                    srv.send_packet(pkt.ipv4, pkt.port, b"\xff\xff\xff\xffstatusResponse\n")
                        .unwrap();
                }
                native_seen += 1;
            } else {
                std::thread::sleep(Duration::from_millis(2));
            }
        }
        assert_eq!(native_seen, 301);
        let mut reply_buf = [0u8; 128];
        let (rn, from) = native_sock.recv_from(&mut reply_buf).unwrap();
        assert_eq!(from, srv_addr);
        assert_eq!(&reply_buf[..rn], b"\xff\xff\xff\xffstatusResponse\n");

        // 2. Real WebTransport client on the EXACT SAME single UDP port!
        let client_rt = RuntimeBuilder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        client_rt.block_on(async {
            let client_cfg = ClientConfig::builder()
                .with_bind_default()
                .with_server_certificate_hashes([Sha256Digest::new(digest)])
                .build();
            let ep = Endpoint::client(client_cfg).unwrap();

            // 2a. Unauthorized origin must be rejected (403)
            let bad_opts = wtransport::endpoint::ConnectOptions::builder(format!(
                "https://127.0.0.1:{port}/jk/{port}"
            ))
            .add_header("origin", "https://evil.example")
            .build();
            assert!(ep.connect(bad_opts).await.is_err());

            // 2b. Authorized origin succeeds on /jk/<port>
            let ok_opts = wtransport::endpoint::ConnectOptions::builder(format!(
                "https://127.0.0.1:{port}/jk/{port}"
            ))
            .add_header("origin", "http://127.0.0.1:9999")
            .build();
            let conn = ep.connect(ok_opts).await.unwrap();

            // Send WT datagram browser -> server
            conn.send_datagram(b"\xff\xff\xff\xffgetinfo\n").unwrap();
            let rx_pkt = loop {
                if let Some(p) = srv.recv_packet() {
                    break p;
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            };
            assert_eq!(rx_pkt.ipv4, [127, 0, 0, 1]);
            assert_eq!(rx_pkt.data, b"\xff\xff\xff\xffgetinfo\n");

            // Send server -> browser datagram (normal <= max_dgram)
            let wt_ip = rx_pkt.ipv4;
            let wt_port = rx_pkt.port;
            srv.send_packet(wt_ip, wt_port, b"\xff\xff\xff\xffinfoResponse\n")
                .unwrap();
            let dgram = tokio::time::timeout(Duration::from_secs(2), conn.receive_datagram())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&dgram[..], b"\xff\xff\xff\xffinfoResponse\n");

            // Send oversized 4000 B packet server -> browser (must cleanly use uni-stream fallback!)
            let big_out: Vec<u8> = (0..4000).map(|i| ((i * 13 + 7) & 0xff) as u8).collect();
            srv.send_packet(wt_ip, wt_port, &big_out).unwrap();
            let mut uni_rx = tokio::time::timeout(Duration::from_secs(2), conn.accept_uni())
                .await
                .unwrap()
                .unwrap();
            let mut got_big = Vec::new();
            let mut tmp = [0u8; 2048];
            while let Some(n) = uni_rx.read(&mut tmp).await.unwrap() {
                got_big.extend_from_slice(&tmp[..n]);
            }
            assert_eq!(got_big, big_out);

            // Send oversized 4000 B packet browser -> server via uni-stream!
            let big_in: Vec<u8> = (0..4000).map(|i| ((i * 7 + 3) & 0xff) as u8).collect();
            let mut uni_tx = conn.open_uni().await.unwrap().await.unwrap();
            uni_tx.write_all(&big_in).await.unwrap();
            uni_tx.finish().await.unwrap();
            let rx_big = loop {
                if let Some(p) = srv.recv_packet() {
                    break p;
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            };
            assert_eq!(rx_big.data, big_in);

            let snap = srv.snapshot_stats();
            assert_eq!(snap.demux_oob, 1);
            assert_eq!(snap.demux_jka, 300);
            assert!(snap.demux_quic > 0);
            assert_eq!(snap.wt_rx, 2);
            assert_eq!(snap.wt_tx, 2);
            assert_eq!(snap.wt_streams_in, 1);
            assert_eq!(snap.wt_streams_out, 1);
            assert_eq!(snap.active_sessions, 1);
            assert_eq!(snap.errors, 0);
            assert_eq!(snap.rx_dropped, 0);

            conn.close(0u32.into(), b"done");
        });

        srv.stop();
    }

    #[test]
    fn test_stateless_reset_key_derivation_and_migrate_freeze_lifecycle() {
        // 1. Key derivation determinism & empty fallback
        assert!(derive_stateless_reset_key_bytes("").is_none());
        assert!(derive_stateless_reset_key_bytes("   ").is_none());
        let k1 = derive_stateless_reset_key_bytes("shared-cluster-secret").unwrap();
        let k2 = derive_stateless_reset_key_bytes("  shared-cluster-secret  ").unwrap();
        let k3 = derive_stateless_reset_key_bytes("different-secret").unwrap();
        assert_eq!(k1, k2);
        assert_ne!(k1, k3);
        let (_, cfg_none) = build_endpoint_config(None);
        let (_, cfg_empty) = build_endpoint_config(Some("   "));
        let (_, cfg_set) = build_endpoint_config(Some("shared-cluster-secret"));
        assert!(!cfg_none);
        assert!(!cfg_empty);
        assert!(cfg_set);

        // 2. End-to-end migrate_frozen close + reject + unfreeze re-accept + DCID export/import
        let dir = tempdir().unwrap();
        let cfg = EmbeddedWtConfig {
            bind_ip: "127.0.0.1".to_string(),
            port: 0,
            dev_cert_path: dir.path().join("cert.pem").to_string_lossy().into_owned(),
            dev_key_path: dir.path().join("key.pem").to_string_lossy().into_owned(),
            dev_hash_file: dir.path().join("hash.json").to_string_lossy().into_owned(),
            allow_origins: vec!["http://127.0.0.1:9999".to_string()],
            max_sessions: 16,
            stateless_reset_key: Some("shared-cluster-secret".to_string()),
            ..Default::default()
        };
        let srv = EmbeddedWtServer::start(cfg).unwrap();
        let snap = srv.snapshot_stats();
        let port = snap.bound_port;
        let hash_bytes = BASE64.decode(&snap.cert_sha256_b64).unwrap();
        let mut digest = [0u8; 32];
        digest.copy_from_slice(&hash_bytes);

        let client_rt = RuntimeBuilder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        client_rt.block_on(async {
            let client_cfg = ClientConfig::builder()
                .with_bind_default()
                .with_server_certificate_hashes([Sha256Digest::new(digest)])
                .build();
            let ep = Endpoint::client(client_cfg).unwrap();
            let opts = wtransport::endpoint::ConnectOptions::builder(format!(
                "https://127.0.0.1:{port}/jk/{port}"
            ))
            .add_header("origin", "http://127.0.0.1:9999")
            .build();
            let conn = ep.connect(opts.clone()).await.unwrap();

            // Active DCIDs must be non-empty once connected
            let exported = srv.export_active_dcids();
            assert!(!exported.is_empty());

            // Enable migrate freeze -> active session must close promptly with MIGRATE
            srv.set_migrate_frozen(true);
            let close_err = tokio::time::timeout(Duration::from_secs(2), conn.closed())
                .await
                .expect("active WT session should close immediately on migrate freeze");
            let err_str = format!("{close_err:?}");
            assert!(
                err_str.contains("MIGRATE") || err_str.contains("5065031") || err_str.contains("ApplicationClosed"),
                "unexpected close error: {err_str}"
            );

            // New connects while frozen must be rejected
            assert!(ep.connect(opts.clone()).await.is_err());

            // Unfreeze -> new connects immediately succeed again
            srv.set_migrate_frozen(false);
            let conn2 = ep.connect(opts).await.unwrap();
            conn2.close(0u32.into(), b"done");
        });

        srv.stop();
    }

    #[test]
    fn test_dgram_frag_end_to_end_and_gamestate_unistream() {
        use crate::backend::{WT_FRAG_HEADER_LEN, WT_FRAG_MAGIC};
        use base64::engine::general_purpose::STANDARD as BASE64;
        use base64::Engine as _;
        use tempfile::tempdir;
        use tokio::runtime::Builder as RuntimeBuilder;
        use wtransport::tls::Sha256Digest;
        use wtransport::{ClientConfig, Endpoint};

        let dir = tempdir().unwrap();
        let cfg = EmbeddedWtConfig {
            bind_ip: "127.0.0.1".to_string(),
            port: 0,
            dev_cert_path: dir.path().join("cert.pem").to_string_lossy().into_owned(),
            dev_key_path: dir.path().join("key.pem").to_string_lossy().into_owned(),
            dev_hash_file: dir.path().join("hash.json").to_string_lossy().into_owned(),
            allow_origins: vec!["http://127.0.0.1:9999".to_string()],
            max_sessions: 16,
            ..Default::default()
        };
        let srv = EmbeddedWtServer::start(cfg).unwrap();
        let snap = srv.snapshot_stats();
        let port = snap.bound_port;
        let hash_bytes = BASE64.decode(&snap.cert_sha256_b64).unwrap();
        let mut digest = [0u8; 32];
        digest.copy_from_slice(&hash_bytes);

        let client_rt = RuntimeBuilder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        client_rt.block_on(async {
            let client_cfg = ClientConfig::builder()
                .with_bind_default()
                .with_server_certificate_hashes([Sha256Digest::new(digest)])
                .build();
            let ep = Endpoint::client(client_cfg).unwrap();

            // Connect WITH ?frag=1 opt-in
            let opts = wtransport::endpoint::ConnectOptions::builder(format!(
                "https://127.0.0.1:{port}/jk/{port}?frag=1"
            ))
            .add_header("origin", "http://127.0.0.1:9999")
            .build();
            let conn = ep.connect(opts).await.unwrap();

            conn.send_datagram(b"\xff\xff\xff\xffgetinfo\n").unwrap();
            let rx_pkt = loop {
                if let Some(p) = srv.recv_packet() {
                    break p;
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            };
            let wt_ip = rx_pkt.ipv4;
            let wt_port = rx_pkt.port;
            assert!(srv.is_session(wt_ip, wt_port));
            assert!(srv.supports_dgram_frag(wt_ip, wt_port));

            // 1. Small packet -> raw datagram (no WT_FRAG_MAGIC)
            srv.send_packet(wt_ip, wt_port, b"\xff\xff\xff\xffinfoResponse\n")
                .unwrap();
            let small = tokio::time::timeout(Duration::from_secs(2), conn.receive_datagram())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&small[..], b"\xff\xff\xff\xffinfoResponse\n");

            // 2. Medium packets (3324B map_restart + 6144B max) -> fragmented QUIC datagrams, 0 uni-streams!
            for &(len, expected_msg_id) in &[(3324usize, 1u16), (6144usize, 2u16)] {
                let payload: Vec<u8> = (0..len).map(|i| ((i * 19 + 5) & 0xff) as u8).collect();
                srv.send_packet(wt_ip, wt_port, &payload).unwrap();

                let mut parts: Vec<Option<Vec<u8>>> = Vec::new();
                let mut total_frags: usize = 0;
                let mut got_frags: usize = 0;
                loop {
                    let dg = tokio::time::timeout(Duration::from_secs(2), conn.receive_datagram())
                        .await
                        .unwrap()
                        .unwrap();
                    assert!(dg.len() > WT_FRAG_HEADER_LEN);
                    assert_eq!(&dg[0..4], &WT_FRAG_MAGIC);
                    let msg_id = u16::from_be_bytes([dg[4], dg[5]]);
                    let idx = dg[6] as usize;
                    let count = dg[7] as usize;
                    assert_eq!(msg_id, expected_msg_id);
                    assert!(count >= 2 && idx < count);
                    if parts.is_empty() {
                        total_frags = count;
                        parts = vec![None; count];
                    }
                    assert_eq!(count, total_frags);
                    assert!(parts[idx].is_none());
                    parts[idx] = Some(dg[WT_FRAG_HEADER_LEN..].to_vec());
                    got_frags += 1;
                    if got_frags == total_frags {
                        break;
                    }
                }
                let mut reassembled = Vec::with_capacity(len);
                for p in parts {
                    reassembled.extend_from_slice(&p.unwrap());
                }
                assert_eq!(reassembled, payload);
            }

            // Still zero uni-streams sent!
            assert_eq!(srv.snapshot_stats().wt_streams_out, 0);

            // 3. Huge 10000B GAMESTATE (> MAX_DGRAM_FRAG_PAYLOAD) -> single reliable uni-stream!
            let gamestate: Vec<u8> = (0..10000).map(|i| ((i * 23 + 11) & 0xff) as u8).collect();
            srv.send_packet(wt_ip, wt_port, &gamestate).unwrap();
            let mut uni_rx = tokio::time::timeout(Duration::from_secs(2), conn.accept_uni())
                .await
                .unwrap()
                .unwrap();
            let mut got_gs = Vec::new();
            let mut tmp = [0u8; 4096];
            while let Some(n) = uni_rx.read(&mut tmp).await.unwrap() {
                got_gs.extend_from_slice(&tmp[..n]);
            }
            assert_eq!(got_gs, gamestate);
            assert_eq!(srv.snapshot_stats().wt_streams_out, 1);

            conn.close(0u32.into(), b"done");
        });

        srv.stop();
    }
}
