mod backend;
mod cert;
mod config;
mod policy;
mod session;

use anyhow::{Context, Result};
use backend::{create_tuned_std_udp_socket, DynamicSessionLimiter, EnvelopeBackend};
use cert::{
    ensure_self_signed_ecdsa_cert, file_stat_sig, format_iso_utc, load_tls_server_config_from_pem,
};
use clap::Parser;
use config::{parse_route_spec, parse_target_spec, CliArgs};
use policy::{parse_lan_cidrs, RoutingPolicy};
use rustls::ServerConfig as TlsServerConfig;
use session::{handle_incoming_session, SidecarState};
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::signal::unix::{signal, SignalKind};
use wtransport::{Endpoint, ServerConfig, VarInt};

fn build_wt_server_config(
    bind_socket: Option<std::net::UdpSocket>,
    tls_config: TlsServerConfig,
) -> Result<ServerConfig> {
    let mut transport = quinn::TransportConfig::default();

    // PMTUD up to 1452 B (Ethernet 1500 - IPv4 20 - UDP 8) starting at RFC-safe 1200 B.
    // Raises server->browser max_datagram_size from ~1157 B (aioquic) to ~1400+ B!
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
        // Generous QUIC datagram buffers -> large advertised max_datagram_frame_size for Chrome
        .datagram_receive_buffer_size(Some(2 * 1024 * 1024))
        .datagram_send_buffer_size(2 * 1024 * 1024)
        // High concurrency for oversized uni-stream fallback bursts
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
        .enable_segmentation_offload(true);

    let builder = match bind_socket {
        Some(sock) => ServerConfig::builder().with_bind_socket(sock),
        None => ServerConfig::builder().with_bind_default(0),
    };

    let cfg = builder
        .with_custom_tls_and_transport(tls_config, transport)
        .allow_migration(true)
        .build();
    Ok(cfg)
}

fn resolve_bind_ip(host: &str) -> Result<IpAddr> {
    let trimmed = host.trim();
    if trimmed.is_empty() {
        return Ok(IpAddr::V4(Ipv4Addr::LOCALHOST));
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
        .with_context(|| format!("resolve --host '{host}'"))?;
    addrs
        .next()
        .map(|s| s.ip())
        .ok_or_else(|| anyhow::anyhow!("No IP resolved for --host '{host}'"))
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = CliArgs::parse();

    // 1. Collect SAN IPs & DNS (including non-unspecified --host IP)
    let mut san_ips = args.san_ip.clone();
    if let Ok(h_ip) = args.host.trim().parse::<IpAddr>() {
        if !h_ip.is_unspecified() {
            san_ips.push(h_ip.to_string());
        }
    }
    let san_dns = args.san_dns.clone();

    let using_external_cert = !args.cert.trim().is_empty() && !args.key.trim().is_empty();
    let (cert_path, key_path) = if using_external_cert {
        let cp = PathBuf::from(args.cert.trim());
        let kp = PathBuf::from(args.key.trim());
        println!("[WT] Using TLS certificate: {}", cp.display());
        (cp, kp)
    } else {
        let cp = PathBuf::from(&args.dev_cert);
        let kp = PathBuf::from(&args.dev_key);
        let hp = if args.dev_hash_file.trim().is_empty() {
            None
        } else {
            Some(PathBuf::from(&args.dev_hash_file))
        };
        let res = ensure_self_signed_ecdsa_cert(
            &cp,
            &kp,
            hp.as_deref(),
            &san_ips,
            &san_dns,
            args.cert_days,
            args.rotate_before_days,
            false,
        )
        .context("ensure self-signed ECDSA P-256 certificate")?;
        println!(
            "[WT] Using auto-generated {}d ECDSA cert: {}\n[WT] SHA-256 hash (base64): {} (valid until {}; auto-rotates when < {}d remain)",
            args.cert_days,
            res.cert_path.display(),
            res.sha256_base64,
            format_iso_utc(res.not_after),
            args.rotate_before_days,
        );
        (cp, kp)
    };

    let tls_config = load_tls_server_config_from_pem(&cert_path, &key_path)
        .context("load initial TLS certificate and private key")?;

    // 2. Parse routes and default target
    let mut routes = HashMap::new();
    for spec in &args.route {
        let (k, tgt) = parse_route_spec(spec)?;
        routes.insert(k, tgt);
    }
    let default_target = parse_target_spec(&args.default_target)?;
    routes
        .entry("29070".to_string())
        .or_insert_with(|| default_target.clone());

    let extra_lan_nets = parse_lan_cidrs(&args.lan_cidr)?;
    let mut self_hosts: HashSet<String> = HashSet::new();
    for h in san_ips.iter().chain(san_dns.iter()) {
        let cleaned = h.trim().to_ascii_lowercase();
        if !cleaned.is_empty() {
            self_hosts.insert(cleaned);
        }
    }

    // 3. Start shared loopback JKWT envelope backend
    let backend = EnvelopeBackend::bind_loopback().context("bind JKWT envelope UDP socket")?;
    let backend_task = backend.spawn_recv_loop();

    let policy = RoutingPolicy {
        routes,
        default_target: default_target.clone(),
        allowed_origins: args.allow_origin.clone(),
        allow_dynamic_proxy: args.allow_dynamic_proxy,
        proxy_port_min: args.proxy_port_min,
        proxy_port_max: args.proxy_port_max,
        proxy_allow_private: args.proxy_allow_private,
        proxy_allow_remote_clients: args.proxy_allow_remote_clients,
        proxy_max_sessions_per_ip: args.proxy_max_sessions_per_ip.max(1),
        self_hosts,
        extra_lan_nets,
    };
    let policy_label = policy.dynamic_proxy_policy_label();
    let port_min = policy.proxy_port_min;
    let port_max = policy.proxy_port_max;

    let state = Arc::new(SidecarState {
        policy,
        backend,
        limiter: Arc::new(DynamicSessionLimiter::default()),
    });

    // 4. Bind tuned QUIC UDP socket & launch wtransport Endpoint
    let bind_ip = resolve_bind_ip(&args.host)?;
    let bind_addr = SocketAddr::new(bind_ip, args.port);
    let quic_udp = create_tuned_std_udp_socket(bind_addr, 4 * 1024 * 1024)?;
    let server_config = build_wt_server_config(Some(quic_udp), tls_config)?;
    let endpoint = Arc::new(Endpoint::server(server_config).context("start WebTransport endpoint")?);

    // 5. Start TLS cert hot-reload OR self-signed rotation watcher
    let watcher_task = if using_external_cert {
        let ep = Arc::clone(&endpoint);
        let cp = cert_path.clone();
        let kp = key_path.clone();
        let interval = Duration::from_secs_f64(args.cert_reload_interval.max(0.25));
        tokio::spawn(async move {
            let mut last_sig = (file_stat_sig(&cp).ok(), file_stat_sig(&kp).ok());
            let mut ticker = tokio::time::interval(interval);
            ticker.tick().await; // skip immediate first tick
            loop {
                ticker.tick().await;
                let cur_sig = (file_stat_sig(&cp).ok(), file_stat_sig(&kp).ok());
                if cur_sig.0.is_some() && cur_sig.1.is_some() && cur_sig != last_sig {
                    match load_tls_server_config_from_pem(&cp, &kp)
                        .and_then(|tls| build_wt_server_config(None, tls))
                    {
                        Ok(new_cfg) => {
                            if let Err(e) = ep.reload_config(new_cfg, false) {
                                eprintln!("[WT] Certificate reload warning: {e}");
                            } else {
                                last_sig = cur_sig;
                                println!(
                                    "[WT] Hot-reloaded TLS certificate from {}",
                                    cp.display()
                                );
                            }
                        }
                        Err(e) => {
                            eprintln!("[WT] Certificate reload warning: {e}");
                        }
                    }
                }
            }
        })
    } else {
        let ep = Arc::clone(&endpoint);
        let cp = cert_path.clone();
        let kp = key_path.clone();
        let hp = if args.dev_hash_file.trim().is_empty() {
            None
        } else {
            Some(PathBuf::from(&args.dev_hash_file))
        };
        let san_ips_w = san_ips.clone();
        let san_dns_w = san_dns.clone();
        let cert_days = args.cert_days;
        let rotate_before_days = args.rotate_before_days;
        let check_interval = Duration::from_secs_f64(args.rotate_check_interval.max(5.0));

        tokio::spawn(async move {
            let mut sighup = signal(SignalKind::hangup()).ok();
            let mut ticker = tokio::time::interval(check_interval);
            ticker.tick().await; // skip immediate first tick
            loop {
                let forced = tokio::select! {
                    _ = ticker.tick() => false,
                    Some(_) = async {
                        match sighup.as_mut() {
                            Some(s) => s.recv().await,
                            None => std::future::pending().await,
                        }
                    } => true,
                };
                match ensure_self_signed_ecdsa_cert(
                    &cp,
                    &kp,
                    hp.as_deref(),
                    &san_ips_w,
                    &san_dns_w,
                    cert_days,
                    rotate_before_days,
                    forced,
                ) {
                    Ok(res) if res.regenerated => {
                        match load_tls_server_config_from_pem(&cp, &kp)
                            .and_then(|tls| build_wt_server_config(None, tls))
                        {
                            Ok(new_cfg) => {
                                if let Err(e) = ep.reload_config(new_cfg, false) {
                                    eprintln!("[WT] Self-signed cert rotation warning: {e}");
                                } else {
                                    let reason = if forced { "SIGHUP" } else { "scheduled" };
                                    println!(
                                        "[WT] Rotated self-signed ECDSA cert ({reason}); new SHA-256: {} (valid until {})",
                                        res.sha256_base64,
                                        format_iso_utc(res.not_after),
                                    );
                                }
                            }
                            Err(e) => {
                                eprintln!("[WT] Self-signed cert rotation warning: {e}");
                            }
                        }
                    }
                    Ok(_) => {}
                    Err(e) => {
                        eprintln!("[WT] Self-signed cert rotation warning: {e}");
                    }
                }
            }
        })
    };

    println!(
        "[WT] OpenJK WebTransport sidecar (Rust) listening on https://{}:{}/jk/29070 (default -> {}:{}, dynamic_proxy={} [{}-{}])",
        args.host,
        args.port,
        default_target.host,
        default_target.port,
        policy_label,
        port_min,
        port_max,
    );

    // 6. Accept loop with clean SIGTERM / SIGINT shutdown
    let mut sigterm = signal(SignalKind::terminate())?;
    let mut sigint = signal(SignalKind::interrupt())?;

    loop {
        tokio::select! {
            incoming = endpoint.accept() => {
                let st = Arc::clone(&state);
                tokio::spawn(handle_incoming_session(incoming, st));
            }
            _ = sigterm.recv() => {
                println!("[WT] Received SIGTERM; shutting down cleanly.");
                break;
            }
            _ = sigint.recv() => {
                println!("[WT] Received SIGINT; shutting down cleanly.");
                break;
            }
        }
    }

    watcher_task.abort();
    backend_task.abort();
    endpoint.close(VarInt::from_u32(0), b"shutdown");
    Ok(())
}
