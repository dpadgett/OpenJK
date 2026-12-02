use anyhow::{bail, Result};
use clap::{ArgAction, Parser};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteTarget {
    pub host: String,
    pub port: u16,
    pub raw_udp: bool,
    pub is_dynamic: bool,
}

impl RouteTarget {
    pub fn new(host: impl Into<String>, port: u16, raw_udp: bool, is_dynamic: bool) -> Self {
        Self {
            host: host.into(),
            port,
            raw_udp,
            is_dynamic,
        }
    }
}

#[derive(Parser, Debug, Clone)]
#[command(
    name = "wt-sidecar-rs",
    about = "OpenJK WebTransport Sidecar (Rust drop-in replacement for wt_sidecar.py)"
)]
pub struct CliArgs {
    /// QUIC/UDP bind host (default: 127.0.0.1; use 0.0.0.0 on remote servers)
    #[arg(long, default_value = "127.0.0.1")]
    pub host: String,

    /// QUIC/UDP bind port (default: 4433; use 443 or 29071 in prod)
    #[arg(long, default_value_t = 4433)]
    pub port: u16,

    /// Optional CA-signed TLS fullchain.pem (e.g. Let's Encrypt)
    #[arg(long, default_value = "")]
    pub cert: String,

    /// Optional CA-signed TLS privkey.pem (e.g. Let's Encrypt)
    #[arg(long, default_value = "")]
    pub key: String,

    /// Self-signed ECDSA cert path
    #[arg(long, default_value = ".wt-dev-cert.pem")]
    pub dev_cert: String,

    /// Self-signed ECDSA key path
    #[arg(long, default_value = ".wt-dev-key.pem")]
    pub dev_key: String,

    /// Where to write self-signed cert SHA-256 JSON (empty disables writing)
    #[arg(long, default_value = ".wt-dev-cert-hash.json")]
    pub dev_hash_file: String,

    /// Self-signed cert validity in days (max 13.8 for WebTransport)
    #[arg(long, default_value_t = 13.0)]
    pub cert_days: f64,

    /// Auto-rotate self-signed cert when < N days remain
    #[arg(long, default_value_t = 5.0)]
    pub rotate_before_days: f64,

    /// Rotation check interval in seconds (SIGHUP rotates immediately)
    #[arg(long, default_value_t = 1800.0)]
    pub rotate_check_interval: f64,

    /// External --cert/--key mtime hot-reload poll interval in seconds
    #[arg(long, default_value_t = 2.0)]
    pub cert_reload_interval: f64,

    /// Extra IP SAN for self-signed cert (repeatable)
    #[arg(long = "san-ip", action = ArgAction::Append)]
    pub san_ip: Vec<String>,

    /// Extra DNS SAN for self-signed cert (repeatable)
    #[arg(long = "san-dns", action = ArgAction::Append)]
    pub san_dns: Vec<String>,

    /// Default openjkded wtProxy loopback target (host:port, or raw:host:port)
    #[arg(long, default_value = "127.0.0.1:29071")]
    pub default_target: String,

    /// Named route mapping <name>=[raw:]<host>:<port> (repeatable, e.g. 29070=127.0.0.1:29071)
    #[arg(long = "route", action = ArgAction::Append)]
    pub route: Vec<String>,

    /// Optional allowed browser Origin header (repeatable; empty allows any)
    #[arg(long = "allow-origin", action = ArgAction::Append)]
    pub allow_origin: Vec<String>,

    /// Allow /jk/proxy/<host>/<port> dynamic raw UDP proxying to remote JKA servers (LAN clients only by default)
    #[arg(long, action = ArgAction::SetTrue)]
    pub allow_dynamic_proxy: bool,

    /// Allow remote (non-LAN) clients to proxy to remote servers (default: forbidden; LAN clients only)
    #[arg(long, action = ArgAction::SetTrue)]
    pub proxy_allow_remote_clients: bool,

    /// Additional CIDR range to treat as LAN/trusted (repeatable, e.g. 100.64.0.0/10 for Tailscale)
    #[arg(long = "lan-cidr", action = ArgAction::Append)]
    pub lan_cidr: Vec<String>,

    /// Minimum allowed UDP destination port for dynamic proxy (default: 27000)
    #[arg(long, default_value_t = 27000)]
    pub proxy_port_min: u16,

    /// Maximum allowed UDP destination port for dynamic proxy (default: 30000)
    #[arg(long, default_value_t = 30000)]
    pub proxy_port_max: u16,

    /// Allow private/loopback targets in dynamic proxy (default: public IPs only)
    #[arg(long, action = ArgAction::SetTrue)]
    pub proxy_allow_private: bool,

    /// Maximum concurrent dynamic proxy sessions per client IP (default: 8)
    #[arg(long, default_value_t = 8)]
    pub proxy_max_sessions_per_ip: usize,
}

/// Parse `[raw:]<host>:<port>` (supports IPv4, hostnames, and `[ipv6]:port`).
pub fn parse_target_spec(spec: &str) -> Result<RouteTarget> {
    let mut rhs = spec.trim();
    let mut raw = false;
    if let Some(rest) = rhs.strip_prefix("raw:") {
        raw = true;
        rhs = rest.trim();
    }
    let Some((host_raw, port_s)) = rhs.rsplit_once(':') else {
        bail!("Invalid target '{spec}', expected [raw:]host:port");
    };
    let host_trimmed = host_raw.trim();
    let host = if host_trimmed.starts_with('[') && host_trimmed.ends_with(']') {
        &host_trimmed[1..host_trimmed.len() - 1]
    } else {
        host_trimmed
    };
    if host.is_empty() {
        bail!("Empty host in target '{spec}'");
    }
    let port: u16 = port_s
        .trim()
        .parse()
        .map_err(|_| anyhow::anyhow!("Invalid port '{port_s}' in target '{spec}'"))?;
    if port == 0 {
        bail!("Invalid port 0 in target '{spec}'");
    }
    Ok(RouteTarget::new(host, port, raw, false))
}

/// Parse `<key>=[raw:]<host>:<port>` (e.g. `29070=127.0.0.1:29071` or `29070=raw:127.0.0.1:29070`).
pub fn parse_route_spec(spec: &str) -> Result<(String, RouteTarget)> {
    let Some((key, rhs)) = spec.split_once('=') else {
        bail!("Invalid --route '{spec}', expected key=host:port");
    };
    let key = key.trim().to_string();
    if key.is_empty() {
        bail!("Empty route key in --route '{spec}'");
    }
    let target = parse_target_spec(rhs)?;
    Ok((key, target))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_route_spec_envelope() {
        let (k, t) = parse_route_spec("29070=127.0.0.1:29071").unwrap();
        assert_eq!(k, "29070");
        assert_eq!(t, RouteTarget::new("127.0.0.1", 29071, false, false));
    }

    #[test]
    fn test_parse_route_spec_raw_and_ipv6() {
        let (k, t) = parse_route_spec("29070=raw:127.0.0.1:29070").unwrap();
        assert_eq!(k, "29070");
        assert_eq!(t, RouteTarget::new("127.0.0.1", 29070, true, false));

        let (k2, t2) = parse_route_spec("v6=raw:[::1]:29070").unwrap();
        assert_eq!(k2, "v6");
        assert_eq!(t2, RouteTarget::new("::1", 29070, true, false));
    }

    #[test]
    fn test_parse_route_spec_invalid() {
        assert!(parse_route_spec("29070:127.0.0.1:29071").is_err());
        assert!(parse_route_spec("=127.0.0.1:29071").is_err());
        assert!(parse_route_spec("29070=127.0.0.1:notaport").is_err());
        assert!(parse_route_spec("29070=127.0.0.1:0").is_err());
    }

    #[test]
    fn test_cli_parses_docker_compose_flags() {
        let args = CliArgs::try_parse_from([
            "wt-sidecar-rs",
            "--host", "0.0.0.0",
            "--port", "4433",
            "--dev-cert", "/certs/wt-cert.pem",
            "--dev-key", "/certs/wt-key.pem",
            "--dev-hash-file", "/certs/wt-cert-hash.json",
            "--san-ip", "135.180.106.215",
            "--san-ip", "192.168.86.8",
            "--san-dns", "live.jactf.com",
            "--route", "29070=raw:127.0.0.1:29070",
            "--default-target", "raw:127.0.0.1:29070",
            "--allow-origin", "https://live.jactf.com",
            "--allow-origin", "http://127.0.0.1:8086",
            "--allow-dynamic-proxy",
        ])
        .unwrap();
        assert_eq!(args.host, "0.0.0.0");
        assert_eq!(args.port, 4433);
        assert_eq!(args.san_ip, vec!["135.180.106.215", "192.168.86.8"]);
        assert_eq!(args.san_dns, vec!["live.jactf.com"]);
        assert_eq!(args.allow_origin, vec!["https://live.jactf.com", "http://127.0.0.1:8086"]);
        assert!(args.allow_dynamic_proxy);
        assert!(!args.proxy_allow_remote_clients);
        assert_eq!(args.proxy_port_min, 27000);
        assert_eq!(args.proxy_port_max, 30000);
        assert_eq!(args.proxy_max_sessions_per_ip, 8);
    }
}
