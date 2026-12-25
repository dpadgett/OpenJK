use crate::backend::{
    create_raw_udp_socket, path_requests_dgram_frag, write_jkwt_header, BrowserSink,
    DynamicSessionLimiter, EnvelopeBackend, JKWT_HEADER_LEN,
};
use crate::config::RouteTarget;
use crate::policy::{
    peer_ip_to_ipv4_bytes, resolve_and_validate_proxy_host, unwrap_ipv4_mapped, RouteResolution,
    RoutingPolicy,
};
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::net::UdpSocket;
use tokio::sync::{mpsc, Semaphore};
use wtransport::endpoint::IncomingSession;
use wtransport::Connection;

const MAX_UNI_STREAM_PAYLOAD: usize = 65536;
const MAX_CONCURRENT_INBOUND_UNI: usize = 64;
const MAX_QUEUED_OUTBOUND_UNI: usize = 128;

pub struct SidecarState {
    pub policy: RoutingPolicy,
    pub backend: Arc<EnvelopeBackend>,
    pub limiter: Arc<DynamicSessionLimiter>,
}

async fn resolve_socket_addr(host: &str, port: u16) -> Result<SocketAddr, std::io::Error> {
    if let Ok(ip) = host.parse() {
        return Ok(SocketAddr::new(ip, port));
    }
    let mut addrs = tokio::net::lookup_host((host, port)).await?;
    let mut chosen: Option<SocketAddr> = None;
    for addr in &mut addrs {
        if chosen.is_none() || addr.is_ipv4() {
            chosen = Some(addr);
        }
    }
    chosen.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("No address resolved for {host}:{port}"),
        )
    })
}

pub async fn handle_incoming_session(incoming: IncomingSession, state: Arc<SidecarState>) {
    let request = match incoming.await {
        Ok(req) => req,
        Err(_) => {
            // Normal for wt_probe.py (1-RTT TLS cert probe that disconnects before CONNECT)
            // or aborted QUIC handshakes.
            return;
        }
    };

    let path = request.path().to_string();
    let origin = request.origin().map(|s| s.to_string());
    let peer_ip = unwrap_ipv4_mapped(request.remote_address().ip());

    // 1. Enforce --allow-origin
    if !state.policy.is_origin_allowed(origin.as_deref()) {
        println!(
            "[WT] Rejected origin: client={peer_ip} origin={:?} path={path}",
            origin.as_deref().unwrap_or("")
        );
        request.forbidden().await;
        return;
    }

    // 2. Resolve route / dynamic proxy target
    let client_is_lan = state.policy.is_lan_client(peer_ip);
    let target: RouteTarget = match state.policy.resolve_target(&path, client_is_lan) {
        RouteResolution::Target(t) => t,
        RouteResolution::Reject { status, reason } => {
            if status == 403 {
                println!(
                    "[WT] Rejected session: client={peer_ip} path={path} reason={reason}"
                );
            }
            match status {
                404 => request.not_found().await,
                429 => request.too_many_requests().await,
                _ => request.forbidden().await,
            }
            return;
        }
        RouteResolution::ResolveHostname { host, port } => {
            match resolve_and_validate_proxy_host(&host, port, state.policy.proxy_allow_private)
                .await
            {
                Ok(resolved_ip) => {
                    let key = port.to_string();
                    if state.policy.self_hosts.contains(&resolved_ip.to_ascii_lowercase()) {
                        if let Some(routed) = state.policy.routes.get(&key) {
                            routed.clone()
                        } else {
                            RouteTarget::new(resolved_ip, port, true, true)
                        }
                    } else {
                        RouteTarget::new(resolved_ip, port, true, true)
                    }
                }
                Err(reason) => {
                    println!(
                        "[WT] Rejected hostname target: client={peer_ip} path={path} reason={reason}"
                    );
                    request.forbidden().await;
                    return;
                }
            }
        }
    };

    // 3. Final remote->remote defense-in-depth check
    if !state.policy.check_remote_client_allowed(client_is_lan, &target) {
        println!(
            "[WT] Rejected remote->remote session: client={peer_ip} -> {}:{} path={path}",
            target.host, target.port
        );
        request.forbidden().await;
        return;
    }

    // 4. Per-IP dynamic session quota (RAII guard releases on drop)
    let client_ipv4 = peer_ip_to_ipv4_bytes(peer_ip);
    let _dynamic_guard = if target.is_dynamic {
        match state
            .limiter
            .try_acquire(client_ipv4, state.policy.proxy_max_sessions_per_ip)
        {
            Some(guard) => Some(guard),
            None => {
                println!(
                    "[WT] Rejected session (429): client={peer_ip} exceeded max dynamic sessions ({})",
                    state.policy.proxy_max_sessions_per_ip
                );
                request.too_many_requests().await;
                return;
            }
        }
    } else {
        None
    };

    // 5. Resolve backend SocketAddr before accepting so broken routes fail fast
    let target_addr = match resolve_socket_addr(&target.host, target.port).await {
        Ok(addr) => addr,
        Err(e) => {
            eprintln!(
                "[WT] Failed to resolve target {}:{}: {e}",
                target.host, target.port
            );
            request.not_found().await;
            return;
        }
    };

    // 6. Allocate synthetic session port (used for JKWT envelope & logging)
    let session_port = match state.backend.allocate_port(client_ipv4) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("[WT] Failed to allocate session port: {e}");
            request.too_many_requests().await;
            return;
        }
    };

    // 7. Accept WebTransport session (sends HTTP/3 200)
    let conn = match request.accept().await {
        Ok(c) => Arc::new(c),
        Err(_) => return,
    };

    let sid = conn.stable_id();
    let mode_tag = if target.is_dynamic {
        "dynamic-proxy"
    } else if target.raw_udp {
        "raw-udp"
    } else {
        "jkwt-envelope"
    };
    let init_max_dgram = conn.max_datagram_size().unwrap_or(0);
    let dgram_frag = path_requests_dgram_frag(&path);
    println!(
        "[WT] Session {sid} connected: {peer_ip}:{session_port} -> {}:{} ({mode_tag}, init_max_dgram={init_max_dgram}B, frag={}) path={path}",
        target.host,
        target.port,
        if dgram_frag { "on" } else { "off" }
    );

    // 8. Spawn per-session Server -> Browser unidirectional stream fallback worker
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

    let sink = Arc::new(BrowserSink::with_dgram_frag(
        Arc::clone(&conn),
        uni_tx,
        dgram_frag,
    ));
    let packets_in = Arc::new(AtomicU64::new(0));

    // 9. Attach backend transport (either per-session connected raw UDP or shared JKWT envelope)
    let (raw_udp_opt, raw_rx_task) = if target.raw_udp {
        match create_raw_udp_socket(target_addr).await {
            Ok(udp) => {
                let udp = Arc::new(udp);
                let udp_rx = Arc::clone(&udp);
                let sink_rx = Arc::clone(&sink);
                let task = tokio::spawn(async move {
                    let mut buf = vec![0u8; 65536];
                    loop {
                        match udp_rx.recv(&mut buf).await {
                            Ok(n) if n > 0 => {
                                sink_rx.send_to_browser(&buf[..n]);
                            }
                            Ok(_) => {}
                            Err(e) => {
                                if matches!(
                                    e.kind(),
                                    std::io::ErrorKind::ConnectionRefused
                                        | std::io::ErrorKind::WouldBlock
                                        | std::io::ErrorKind::Interrupted
                                ) {
                                    continue;
                                }
                                break;
                            }
                        }
                    }
                });
                (Some(udp), Some(task))
            }
            Err(e) => {
                eprintln!(
                    "[WT] Failed to open raw UDP socket to {target_addr}: {e}"
                );
                uni_out_task.abort();
                conn.close(wtransport::VarInt::from_u32(1), b"udp backend error");
                return;
            }
        }
    } else {
        state.backend.register(client_ipv4, session_port, Arc::clone(&sink));
        (None, None)
    };

    // 10. Browser -> Server unidirectional stream fallback RX loop
    let uni_in_conn = Arc::clone(&conn);
    let uni_in_raw = raw_udp_opt.clone();
    let uni_in_backend = Arc::clone(&state.backend);
    let uni_in_packets = Arc::clone(&packets_in);
    let uni_in_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_INBOUND_UNI));
    let uni_in_task = tokio::spawn(async move {
        while let Ok(mut recv_stream) = uni_in_conn.accept_uni().await {
            let Ok(permit) = Arc::clone(&uni_in_sem).acquire_owned().await else {
                break;
            };
            let raw_opt = uni_in_raw.clone();
            let backend = Arc::clone(&uni_in_backend);
            let pkt_cnt = Arc::clone(&uni_in_packets);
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
                                return;
                            }
                        }
                        Ok(None) => break,
                        Err(_) => return,
                    }
                }
                if !assembled.is_empty() {
                    pkt_cnt.fetch_add(1, Ordering::Relaxed);
                    if let Some(udp) = raw_opt {
                        let _ = udp.send(&assembled).await;
                    } else {
                        let mut env = vec![0u8; JKWT_HEADER_LEN + assembled.len()];
                        write_jkwt_header(&mut env, client_ipv4, session_port);
                        env[JKWT_HEADER_LEN..].copy_from_slice(&assembled);
                        let _ = backend.socket.send_to(&env, target_addr).await;
                    }
                }
            });
        }
    });

    // 11. Hot-path Browser -> Server QUIC datagram RX loop (zero per-packet heap allocation!)
    run_datagram_rx_loop(
        &conn,
        raw_udp_opt.as_deref(),
        &state.backend.socket,
        target_addr,
        client_ipv4,
        session_port,
        &packets_in,
    )
    .await;

    // 12. Clean teardown
    if let Some(t) = raw_rx_task {
        t.abort();
    }
    uni_in_task.abort();
    uni_out_task.abort();
    if !target.raw_udp {
        state.backend.unregister(client_ipv4, session_port, &sink);
    }

    let ip_v4_str = Ipv4Addr::from(client_ipv4);
    let final_max_dgram = conn.max_datagram_size().unwrap_or(0);
    println!(
        "[WT] Session {sid} closed: {ip_v4_str}:{session_port} (in={}, out={}, frag_msgs={}, frags={}, streams_out={}, max_dgram={final_max_dgram}B)",
        packets_in.load(Ordering::Relaxed),
        sink.packets_out.load(Ordering::Relaxed),
        sink.frag_msgs_out.load(Ordering::Relaxed),
        sink.frags_out.load(Ordering::Relaxed),
        sink.streams_out.load(Ordering::Relaxed),
    );
}

async fn run_datagram_rx_loop(
    conn: &Connection,
    raw_udp: Option<&UdpSocket>,
    envelope_sock: &UdpSocket,
    target_addr: SocketAddr,
    client_ipv4: [u8; 4],
    session_port: u16,
    packets_in: &AtomicU64,
) {
    if let Some(udp) = raw_udp {
        // Zero-copy raw UDP forward
        while let Ok(dgram) = conn.receive_datagram().await {
            let payload: &[u8] = &dgram;
            if payload.is_empty() {
                continue;
            }
            packets_in.fetch_add(1, Ordering::Relaxed);
            if let Err(e) = udp.send(payload).await {
                if !matches!(
                    e.kind(),
                    std::io::ErrorKind::ConnectionRefused
                        | std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::Interrupted
                ) {
                    break;
                }
            }
        }
    } else {
        // Zero-allocation JKWT envelope forward: pre-fill 10-byte header once!
        let mut tx_buf = vec![0u8; JKWT_HEADER_LEN + 65536];
        write_jkwt_header(&mut tx_buf, client_ipv4, session_port);
        while let Ok(dgram) = conn.receive_datagram().await {
            let payload: &[u8] = &dgram;
            if payload.is_empty() || payload.len() > 65536 {
                continue;
            }
            packets_in.fetch_add(1, Ordering::Relaxed);
            let total = JKWT_HEADER_LEN + payload.len();
            tx_buf[JKWT_HEADER_LEN..total].copy_from_slice(payload);
            let _ = envelope_sock.send_to(&tx_buf[..total], target_addr).await;
        }
    }
}
