use crate::config::RouteTarget;
use anyhow::Result;
use ipnet::IpNet;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::time::Duration;

/// Check whether an optional HTTP `Origin` header matches an allowlist.
/// Empty allowlist permits any origin (including missing Origin).
pub fn is_origin_in_allowlist(allowed_origins: &[String], origin: Option<&str>) -> bool {
    if allowed_origins.is_empty() {
        return true;
    }
    let orig = origin.unwrap_or("");
    allowed_origins.iter().any(|allowed| allowed == orig)
}

/// Convert IPv4-mapped IPv6 (`::ffff:a.b.c.d`) to plain IPv4.
#[inline]
pub fn unwrap_ipv4_mapped(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
        v4 => v4,
    }
}

/// Convert peer IPv4 or IPv6 address into 4 IPv4 bytes for OpenJK `netadr_t`.
/// Exact byte-for-byte parity with `wt_sidecar.py:peer_ip_to_ipv4_bytes`.
pub fn peer_ip_to_ipv4_bytes(ip: IpAddr) -> [u8; 4] {
    match unwrap_ipv4_mapped(ip) {
        IpAddr::V4(v4) => v4.octets(),
        IpAddr::V6(v6) => {
            if v6.is_loopback() {
                return [127, 0, 0, 1];
            }
            // Deterministic RFC 6598 CGNAT mapping (100.64.x.y) for pure IPv6 peers
            let h = Sha256::digest(v6.octets());
            [100, 64 + (h[0] & 0x3F), h[1], h[2].max(1)]
        }
    }
}

pub fn parse_lan_cidrs(cidrs: &[String]) -> Result<Vec<IpNet>> {
    let mut nets = Vec::new();
    for raw in cidrs {
        let s = raw.trim();
        if s.is_empty() {
            continue;
        }
        // trunc() mirrors Python ipaddress.ip_network(s, strict=False)
        let net: IpNet = s
            .parse::<IpNet>()
            .map_err(|e| anyhow::anyhow!("Invalid --lan-cidr '{s}': {e}"))?
            .trunc();
        nets.push(net);
    }
    Ok(nets)
}

fn is_default_lan_ip(ip: IpAddr) -> bool {
    match unwrap_ipv4_mapped(ip) {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 127                                      // 127.0.0.0/8
                || o[0] == 10                                // 10.0.0.0/8
                || (o[0] == 172 && (16..=31).contains(&o[1])) // 172.16.0.0/12
                || (o[0] == 192 && o[1] == 168)              // 192.168.0.0/16
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            v6.is_loopback()                    // ::1/128
                || (s[0] & 0xfe00) == 0xfc00    // fc00::/7
                || (s[0] & 0xffc0) == 0xfe80    // fe80::/10
        }
    }
}

/// Return true iff `addr_str` is a loopback/RFC1918/ULA/link-local/extra-LAN address (fail-closed).
pub fn is_lan_ip_str(addr_str: &str, extra_lan_nets: &[IpNet]) -> bool {
    let mut s = addr_str.trim();
    if s.is_empty() {
        return false;
    }
    if s.starts_with('[') && s.ends_with(']') {
        s = &s[1..s.len() - 1];
    }
    if s.eq_ignore_ascii_case("localhost") {
        return true;
    }
    let Ok(ip) = s.parse::<IpAddr>() else {
        return false;
    };
    is_lan_ip(ip, extra_lan_nets)
}

pub fn is_lan_ip(ip: IpAddr, extra_lan_nets: &[IpNet]) -> bool {
    let ip = unwrap_ipv4_mapped(ip);
    if is_default_lan_ip(ip) {
        return true;
    }
    extra_lan_nets.iter().any(|net| net.contains(&ip))
}

fn is_ipv4_private_or_reserved(v4: Ipv4Addr) -> bool {
    let o = v4.octets();
    v4.is_loopback()                                         // 127.0.0.0/8
        || v4.is_private()                                   // 10/8, 172.16/12, 192.168/16
        || v4.is_broadcast()                                 // 255.255.255.255
        || o[0] == 0                                         // 0.0.0.0/8
        || (o[0] == 100 && (o[1] & 0xC0) == 64)              // 100.64.0.0/10 CGNAT
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)           // 192.0.0.0/24 IETF protocol assignments
        || (o[0] == 192 && o[1] == 0 && o[2] == 2)           // 192.0.2.0/24 TEST-NET-1
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19))       // 198.18.0.0/15 benchmarking
        || (o[0] == 198 && o[1] == 51 && o[2] == 100)        // 198.51.100.0/24 TEST-NET-2
        || (o[0] == 203 && o[1] == 0 && o[2] == 113)         // 203.0.113.0/24 TEST-NET-3
        || o[0] >= 240                                       // 240.0.0.0/4 reserved
}

fn is_ipv6_private_or_reserved(v6: Ipv6Addr) -> bool {
    let s = v6.segments();
    v6.is_loopback()                                         // ::1
        || (s[0] & 0xfe00) == 0xfc00                         // fc00::/7 ULA
        || (s[0] == 0x2001 && s[1] == 0x0db8)                // 2001:db8::/32 documentation
        || (s[0] == 0x0100 && s[1] == 0 && s[2] == 0 && s[3] == 0) // 100::/64 discard
        || (s[0] == 0x0064 && s[1] == 0xff9b)                // 64:ff9b::/96 NAT64
        || (s[0] == 0 && s[1] == 0 && s[2] == 0 && s[3] == 0 && s[4] == 0 && s[5] == 0) // ::/96 deprecated
}

/// SSRF validation matching `wt_sidecar.py:is_public_proxy_ip`.
pub fn is_public_proxy_ip(ip: IpAddr, allow_private: bool) -> Result<(), String> {
    let ip = unwrap_ipv4_mapped(ip);
    let is_link_local = match ip {
        IpAddr::V4(v4) => v4.is_link_local(),
        IpAddr::V6(v6) => (v6.segments()[0] & 0xffc0) == 0xfe80,
    };
    if is_link_local || ip.is_multicast() || ip.is_unspecified() {
        return Err(format!(
            "Disallowed target IP {ip} (link-local/multicast/unspecified)"
        ));
    }
    if !allow_private {
        match ip {
            IpAddr::V4(v4) => {
                let o = v4.octets();
                if o[0] == 100 && (o[1] & 0xC0) == 64 {
                    return Err(format!("Disallowed CGNAT target IP {v4}"));
                }
                if is_ipv4_private_or_reserved(v4) {
                    return Err(format!("Disallowed private/loopback target IP {v4}"));
                }
            }
            IpAddr::V6(v6) => {
                if is_ipv6_private_or_reserved(v6) {
                    return Err(format!("Disallowed private/loopback target IP {v6}"));
                }
            }
        }
    }
    Ok(())
}

/// Minimal safe percent-decoding for URL host segments (e.g. `%5B%3A%3A1%5D` -> `[::1]`).
fn percent_decode_segment(input: &str) -> String {
    if !input.contains('%') {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (from_hex(bytes[i + 1]), from_hex(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn from_hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub async fn resolve_and_validate_proxy_host(
    host: &str,
    port: u16,
    allow_private: bool,
) -> Result<String, String> {
    let mut h = host.trim();
    if h.is_empty()
        || h.len() > 253
        || h.chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\' | '?' | '#'))
    {
        return Err("Invalid target host".to_string());
    }
    if h.starts_with('[') && h.ends_with(']') {
        h = &h[1..h.len() - 1];
    }
    if let Ok(ip) = h.parse::<IpAddr>() {
        is_public_proxy_ip(ip, allow_private)?;
        return Ok(unwrap_ipv4_mapped(ip).to_string());
    }

    let lookup = tokio::time::timeout(
        Duration::from_secs(3),
        tokio::net::lookup_host((h, port)),
    )
    .await
    .map_err(|_| format!("DNS resolution timed out for '{h}'"))?
    .map_err(|e| format!("DNS resolution failed for '{h}': {e}"))?;

    let mut chosen_ip: Option<IpAddr> = None;
    let mut saw_any = false;
    // Validate EVERY resolved IP to prevent DNS rebinding / mixed-record SSRF bypass!
    for sockaddr in lookup {
        saw_any = true;
        let ip = unwrap_ipv4_mapped(sockaddr.ip());
        is_public_proxy_ip(ip, allow_private)?;
        if chosen_ip.is_none() || ip.is_ipv4() {
            chosen_ip = Some(ip);
        }
    }
    if !saw_any {
        return Err(format!("No UDP addresses resolved for '{h}'"));
    }
    chosen_ip
        .map(|ip| ip.to_string())
        .ok_or_else(|| format!("No valid IP found for '{h}'"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouteResolution {
    Target(RouteTarget),
    ResolveHostname { host: String, port: u16 },
    Reject { status: u16, reason: String },
}

pub struct RoutingPolicy {
    pub routes: HashMap<String, RouteTarget>,
    pub default_target: RouteTarget,
    pub allowed_origins: Vec<String>,
    pub allow_dynamic_proxy: bool,
    pub proxy_port_min: u16,
    pub proxy_port_max: u16,
    pub proxy_allow_private: bool,
    pub proxy_allow_remote_clients: bool,
    pub proxy_max_sessions_per_ip: usize,
    pub self_hosts: HashSet<String>,
    pub extra_lan_nets: Vec<IpNet>,
}

impl RoutingPolicy {
    pub fn dynamic_proxy_policy_label(&self) -> &'static str {
        if !self.allow_dynamic_proxy {
            "off"
        } else if self.proxy_allow_remote_clients {
            "all"
        } else {
            "lan-only"
        }
    }

    pub fn is_origin_allowed(&self, origin: Option<&str>) -> bool {
        is_origin_in_allowlist(&self.allowed_origins, origin)
    }

    pub fn is_lan_client(&self, peer_ip: IpAddr) -> bool {
        is_lan_ip(peer_ip, &self.extra_lan_nets)
    }

    pub fn is_lan_target(&self, target: &RouteTarget) -> bool {
        is_lan_ip_str(&target.host, &self.extra_lan_nets)
    }

    pub fn check_remote_client_allowed(&self, client_is_lan: bool, target: &RouteTarget) -> bool {
        client_is_lan || self.is_lan_target(target) || self.proxy_allow_remote_clients
    }

    pub fn resolve_target(&self, path: &str, client_is_lan: bool) -> RouteResolution {
        let clean = path.split('?').next().unwrap_or("").trim_end_matches('/');

        if clean == "/jk" || clean.is_empty() {
            if !self.check_remote_client_allowed(client_is_lan, &self.default_target) {
                return RouteResolution::Reject {
                    status: 403,
                    reason: "Remote clients may only connect to local/LAN servers".to_string(),
                };
            }
            return RouteResolution::Target(self.default_target.clone());
        }

        if let Some(rest) = clean.strip_prefix("/jk/proxy/") {
            if !self.allow_dynamic_proxy {
                return RouteResolution::Reject {
                    status: 403,
                    reason: "Dynamic proxy disabled on this sidecar".to_string(),
                };
            }
            let (host_part_raw, port_part) = if let Some((h, p)) = rest.rsplit_once('/') {
                (h, p)
            } else if !rest.starts_with('[') {
                if let Some((h, p)) = rest.rsplit_once(':') {
                    (h, p)
                } else {
                    return RouteResolution::Reject {
                        status: 400,
                        reason: "Invalid proxy path; expected /jk/proxy/<host>/<port>".to_string(),
                    };
                }
            } else {
                return RouteResolution::Reject {
                    status: 400,
                    reason: "Invalid proxy path; expected /jk/proxy/<host>/<port>".to_string(),
                };
            };

            let host_decoded = percent_decode_segment(host_part_raw);
            let host_trimmed = host_decoded.trim();
            if host_trimmed.is_empty()
                || host_trimmed.len() > 253
                || host_trimmed.chars().any(|c| {
                    c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\' | '?' | '#')
                })
            {
                return RouteResolution::Reject {
                    status: 400,
                    reason: "Invalid target host".to_string(),
                };
            }

            let port: u16 = match port_part.parse::<u16>() {
                Ok(p) if p > 0 => p,
                _ => {
                    return RouteResolution::Reject {
                        status: 400,
                        reason: format!("Invalid proxy port: {port_part}"),
                    };
                }
            };

            if port < self.proxy_port_min || port > self.proxy_port_max {
                return RouteResolution::Reject {
                    status: 403,
                    reason: format!(
                        "Proxy port {port} outside allowed game port range ({}-{})",
                        self.proxy_port_min, self.proxy_port_max
                    ),
                };
            }

            let host_unbracketed = if host_trimmed.starts_with('[') && host_trimmed.ends_with(']') {
                &host_trimmed[1..host_trimmed.len() - 1]
            } else {
                host_trimmed
            };
            let host_clean = host_unbracketed.to_ascii_lowercase();
            let port_key = port.to_string();

            // Avoid hairpin NAT when client requests this gateway's own IP/DNS + locally routed port.
            if self.self_hosts.contains(&host_clean) {
                if let Some(routed) = self.routes.get(&port_key) {
                    if !self.check_remote_client_allowed(client_is_lan, routed) {
                        return RouteResolution::Reject {
                            status: 403,
                            reason: "Remote clients may only connect to local/LAN servers"
                                .to_string(),
                        };
                    }
                    return RouteResolution::Target(routed.clone());
                }
            }

            // Forbid remote clients from proxying to remote servers (or probing internal IPs/DNS).
            if !client_is_lan && !self.proxy_allow_remote_clients {
                return RouteResolution::Reject {
                    status: 403,
                    reason: "Remote clients may only connect to local/LAN servers; remote server proxying is restricted to LAN clients".to_string(),
                };
            }

            // Fast synchronous path for IP literals; hostnames resolve asynchronously.
            if let Ok(ip) = host_unbracketed.parse::<IpAddr>() {
                if let Err(reason) = is_public_proxy_ip(ip, self.proxy_allow_private) {
                    return RouteResolution::Reject {
                        status: 403,
                        reason,
                    };
                }
                let normalized = unwrap_ipv4_mapped(ip).to_string();
                return RouteResolution::Target(RouteTarget::new(normalized, port, true, true));
            }

            return RouteResolution::ResolveHostname {
                host: host_trimmed.to_string(),
                port,
            };
        }

        if let Some(key) = clean.strip_prefix("/jk/") {
            if let Some(routed) = self.routes.get(key) {
                if !self.check_remote_client_allowed(client_is_lan, routed) {
                    return RouteResolution::Reject {
                        status: 403,
                        reason: "Remote clients may only connect to local/LAN servers".to_string(),
                    };
                }
                return RouteResolution::Target(routed.clone());
            }
            return RouteResolution::Reject {
                status: 404,
                reason: "Unknown game route".to_string(),
            };
        }

        RouteResolution::Reject {
            status: 404,
            reason: "Unknown game route".to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_policy(allow_dynamic: bool, allow_remote: bool, allow_private: bool) -> RoutingPolicy {
        let mut routes = HashMap::new();
        let def = RouteTarget::new("127.0.0.1", 29071, false, false);
        routes.insert("29070".to_string(), def.clone());
        routes.insert("raw1".to_string(), RouteTarget::new("127.0.0.1", 29070, true, false));
        routes.insert("ext".to_string(), RouteTarget::new("109.105.217.46", 29070, true, false));

        let mut self_hosts = HashSet::new();
        self_hosts.insert("135.180.106.215".to_string());
        self_hosts.insert("192.168.86.8".to_string());
        self_hosts.insert("live.jactf.com".to_string());

        RoutingPolicy {
            routes,
            default_target: def,
            allowed_origins: vec![
                "https://live.jactf.com".to_string(),
                "http://127.0.0.1:8086".to_string(),
            ],
            allow_dynamic_proxy: allow_dynamic,
            proxy_port_min: 27000,
            proxy_port_max: 30000,
            proxy_allow_private: allow_private,
            proxy_allow_remote_clients: allow_remote,
            proxy_max_sessions_per_ip: 8,
            self_hosts,
            extra_lan_nets: parse_lan_cidrs(&["100.64.0.0/10".to_string()]).unwrap(),
        }
    }

    #[test]
    fn test_origin_allowlist() {
        let mut p = test_policy(false, false, false);
        assert!(p.is_origin_allowed(Some("https://live.jactf.com")));
        assert!(p.is_origin_allowed(Some("http://127.0.0.1:8086")));
        assert!(!p.is_origin_allowed(Some("https://evil.example")));
        assert!(!p.is_origin_allowed(None));

        p.allowed_origins.clear();
        assert!(p.is_origin_allowed(Some("https://anything.example")));
        assert!(p.is_origin_allowed(None));
    }

    #[test]
    fn test_ssrf_ip_classification() {
        // Public IPs allowed
        assert!(is_public_proxy_ip("109.105.217.46".parse().unwrap(), false).is_ok());
        assert!(is_public_proxy_ip("1.1.1.1".parse().unwrap(), false).is_ok());
        assert!(is_public_proxy_ip("2606:4700:4700::1111".parse().unwrap(), false).is_ok());

        // Private / loopback / CGNAT / link-local / multicast / unspecified / mapped v6 blocked
        for blocked in [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.86.8",
            "100.64.0.1",
            "169.254.169.254",
            "0.0.0.0",
            "224.0.0.1",
            "255.255.255.255",
            "240.0.0.1",
            "::1",
            "::",
            "fc00::1",
            "fd12::1",
            "fe80::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:192.168.1.1",
            "::ffff:169.254.169.254",
            "::ffff:100.64.1.2",
        ] {
            assert!(
                is_public_proxy_ip(blocked.parse().unwrap(), false).is_err(),
                "expected {blocked} to be blocked"
            );
        }

        // allow_private=true permits RFC1918/loopback/CGNAT, but STILL blocks link-local/multicast/unspecified!
        assert!(is_public_proxy_ip("127.0.0.1".parse().unwrap(), true).is_ok());
        assert!(is_public_proxy_ip("192.168.86.8".parse().unwrap(), true).is_ok());
        assert!(is_public_proxy_ip("169.254.169.254".parse().unwrap(), true).is_err());
        assert!(is_public_proxy_ip("224.0.0.1".parse().unwrap(), true).is_err());
        assert!(is_public_proxy_ip("0.0.0.0".parse().unwrap(), true).is_err());
        assert!(is_public_proxy_ip("fe80::1".parse().unwrap(), true).is_err());
    }

    #[test]
    fn test_route_resolution_and_security() {
        let p = test_policy(true, false, false);

        // Named & default routes
        assert_eq!(
            p.resolve_target("/jk/29070?v=1", false),
            RouteResolution::Target(RouteTarget::new("127.0.0.1", 29071, false, false))
        );
        assert_eq!(
            p.resolve_target("/jk/", false),
            RouteResolution::Target(RouteTarget::new("127.0.0.1", 29071, false, false))
        );
        assert!(matches!(
            p.resolve_target("/jk/unknown", true),
            RouteResolution::Reject { status: 404, .. }
        ));

        // Remote client cannot connect to non-LAN named route
        assert!(matches!(
            p.resolve_target("/jk/ext", false),
            RouteResolution::Reject { status: 403, .. }
        ));
        // LAN client CAN connect to non-LAN named route
        assert_eq!(
            p.resolve_target("/jk/ext", true),
            RouteResolution::Target(RouteTarget::new("109.105.217.46", 29070, true, false))
        );

        // Dynamic proxy: LAN client -> public IP allowed
        assert_eq!(
            p.resolve_target("/jk/proxy/109.105.217.46/29070", true),
            RouteResolution::Target(RouteTarget::new("109.105.217.46", 29070, true, true))
        );
        // host:port shorthand also works
        assert_eq!(
            p.resolve_target("/jk/proxy/109.105.217.46:29070", true),
            RouteResolution::Target(RouteTarget::new("109.105.217.46", 29070, true, true))
        );

        // Dynamic proxy: remote client blocked
        assert!(matches!(
            p.resolve_target("/jk/proxy/109.105.217.46/29070", false),
            RouteResolution::Reject { status: 403, .. }
        ));

        // Dynamic proxy: SSRF private IP blocked even for LAN client
        assert!(matches!(
            p.resolve_target("/jk/proxy/127.0.0.1/29070", true),
            RouteResolution::Reject { status: 403, .. }
        ));
        assert!(matches!(
            p.resolve_target("/jk/proxy/169.254.169.254/29070", true),
            RouteResolution::Reject { status: 403, .. }
        ));

        // Dynamic proxy: port outside 27000..30000 blocked
        assert!(matches!(
            p.resolve_target("/jk/proxy/109.105.217.46/22", true),
            RouteResolution::Reject { status: 403, .. }
        ));
        assert!(matches!(
            p.resolve_target("/jk/proxy/109.105.217.46/53", true),
            RouteResolution::Reject { status: 403, .. }
        ));

        // Hairpin avoidance: remote client requesting gateway's own IP + routed port redirects locally!
        assert_eq!(
            p.resolve_target("/jk/proxy/135.180.106.215/29070", false),
            RouteResolution::Target(RouteTarget::new("127.0.0.1", 29071, false, false))
        );
        assert_eq!(
            p.resolve_target("/jk/proxy/live.jactf.com/29070", false),
            RouteResolution::Target(RouteTarget::new("127.0.0.1", 29071, false, false))
        );

        // Disabled dynamic proxy blocks everything under /jk/proxy/
        let p_off = test_policy(false, true, true);
        assert!(matches!(
            p_off.resolve_target("/jk/proxy/109.105.217.46/29070", true),
            RouteResolution::Reject { status: 403, .. }
        ));
    }

    #[test]
    fn test_peer_ip_to_ipv4_bytes_parity() {
        assert_eq!(
            peer_ip_to_ipv4_bytes("203.0.113.42".parse().unwrap()),
            [203, 0, 113, 42]
        );
        assert_eq!(
            peer_ip_to_ipv4_bytes("::ffff:192.168.86.10".parse().unwrap()),
            [192, 168, 86, 10]
        );
        assert_eq!(
            peer_ip_to_ipv4_bytes("::1".parse().unwrap()),
            [127, 0, 0, 1]
        );
        // Pure IPv6 deterministic RFC 6598 CGNAT range 100.64.0.0/10, last octet >= 1
        let mapped = peer_ip_to_ipv4_bytes("2001:db8::1".parse().unwrap());
        assert_eq!(mapped[0], 100);
        assert!((64..=127).contains(&mapped[1]));
        assert!(mapped[3] >= 1);
    }

    #[test]
    fn test_lan_cidr_extra() {
        let p = test_policy(true, false, false);
        assert!(p.is_lan_client("192.168.86.50".parse().unwrap()));
        assert!(p.is_lan_client("100.64.12.34".parse().unwrap())); // from extra_lan_nets
        assert!(!p.is_lan_client("8.8.8.8".parse().unwrap()));
    }
}
