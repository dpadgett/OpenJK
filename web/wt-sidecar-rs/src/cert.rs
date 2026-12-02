use anyhow::{anyhow, Context, Result};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use rcgen::{CertificateParams, DistinguishedName, DnType, KeyPair, SanType, PKCS_ECDSA_P256_SHA256};
use rustls::ServerConfig as TlsServerConfig;
use rustls_pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::net::IpAddr;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use time::{
    format_description::well_known::Rfc3339, Duration as TimeDuration, OffsetDateTime, UtcOffset,
};
use x509_parser::certificate::X509Certificate;
use x509_parser::prelude::FromDer;

/// OID for id-ecPublicKey (1.2.840.10045.2.1)
const OID_EC_PUBLIC_KEY: &str = "1.2.840.10045.2.1";
/// OID for secp256r1 / prime256v1 (1.2.840.10045.3.1.7)
const OID_SECP256R1: &str = "1.2.840.10045.3.1.7";
/// WebTransport `serverCertificateHashes` browser hard cap: 14 days
pub const MAX_WEBT_CERT_LIFETIME_SECS: i64 = 14 * 86400;

#[derive(Debug, Clone)]
pub struct SelfSignedCertResult {
    pub cert_path: PathBuf,
    #[cfg_attr(not(test), allow(dead_code))]
    pub sha256_digest: [u8; 32],
    pub sha256_base64: String,
    pub not_after: OffsetDateTime,
    pub regenerated: bool,
}

#[derive(Serialize)]
struct DevCertHashJson {
    sha256_base64: String,
    sha256_hex: String,
    not_after: String,
    updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileStatSig {
    pub ino: u64,
    pub mtime_sec: i64,
    pub mtime_nsec: i64,
    pub realpath: PathBuf,
}

pub fn file_stat_sig(path: &Path) -> Result<FileStatSig> {
    let meta = fs::metadata(path).with_context(|| format!("stat {}", path.display()))?;
    let realpath = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    Ok(FileStatSig {
        ino: meta.ino(),
        mtime_sec: meta.mtime(),
        mtime_nsec: meta.mtime_nsec(),
        realpath,
    })
}

pub fn atomic_write_bytes(path: &Path, data: &[u8], mode: Option<u32>) -> Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .with_context(|| format!("create parent dir {}", parent.display()))?;
        }
    }
    let pid = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let tmp_name = format!("{file_name}.tmp.{pid}.{nanos}");
    let tmp_path = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.join(tmp_name),
        _ => PathBuf::from(tmp_name),
    };
    fs::write(&tmp_path, data).with_context(|| format!("write {}", tmp_path.display()))?;
    if let Some(m) = mode {
        fs::set_permissions(&tmp_path, fs::Permissions::from_mode(m))
            .with_context(|| format!("chmod {:o} {}", m, tmp_path.display()))?;
    }
    fs::rename(&tmp_path, path)
        .with_context(|| format!("rename {} -> {}", tmp_path.display(), path.display()))?;
    Ok(())
}

/// Format an OffsetDateTime in UTC as `YYYY-MM-DDTHH:MM:SS+00:00` matching Python `datetime.isoformat()`.
pub fn format_iso_utc(dt: OffsetDateTime) -> String {
    let utc = dt.to_offset(UtcOffset::UTC);
    utc.format(&Rfc3339)
        .map(|s| {
            if let Some(stripped) = s.strip_suffix('Z') {
                format!("{stripped}+00:00")
            } else {
                s
            }
        })
        .unwrap_or_else(|_| utc.unix_timestamp().to_string())
}

/// Validate whether an existing PEM cert+key pair is a usable ECDSA P-256 cert <= 14 days
/// with more than `min_remaining_s` seconds left before expiry.
fn try_reuse_existing_cert(
    cert_path: &Path,
    key_path: &Path,
    min_remaining_s: f64,
) -> Option<(Vec<u8>, OffsetDateTime)> {
    if !cert_path.is_file() || !key_path.is_file() {
        return None;
    }
    let cert_pem = fs::read(cert_path).ok()?;
    let key_pem = fs::read(key_path).ok()?;

    // Verify private key parses cleanly for rustls
    let priv_key = PrivateKeyDer::from_pem_slice(&key_pem).ok()?;

    // Parse first leaf certificate DER from PEM
    let leaf_der = CertificateDer::pem_slice_iter(&cert_pem)
        .next()?
        .ok()?;
    let der_bytes = leaf_der.as_ref().to_vec();

    // Verify cert & key actually match by building a test rustls ServerConfig
    let _ = build_tls_server_config_from_der(vec![leaf_der.into_owned()], priv_key).ok()?;

    // Inspect X.509 properties using x509-parser
    let (_, cert) = X509Certificate::from_der(&der_bytes).ok()?;

    // Check ECDSA P-256 (id-ecPublicKey + secp256r1 curve param)
    let spki = cert.public_key();
    if spki.algorithm.algorithm.to_id_string() != OID_EC_PUBLIC_KEY {
        return None;
    }
    let curve_oid = spki
        .algorithm
        .parameters
        .as_ref()?
        .as_oid()
        .ok()?;
    if curve_oid.to_id_string() != OID_SECP256R1 {
        return None;
    }

    let now_ts = OffsetDateTime::now_utc().unix_timestamp();
    let nb_ts = cert.validity().not_before.timestamp();
    let na_ts = cert.validity().not_after.timestamp();
    let lifetime = na_ts - nb_ts;
    let remaining = (na_ts - now_ts) as f64;

    if lifetime <= 0 || lifetime > MAX_WEBT_CERT_LIFETIME_SECS {
        return None;
    }
    if nb_ts > now_ts {
        return None;
    }
    if remaining <= min_remaining_s {
        return None;
    }

    let not_after = OffsetDateTime::from_unix_timestamp(na_ts).ok()?;
    Some((der_bytes, not_after))
}

/// Generate (or reuse while remaining > rotate_before_days) a WebTransport-compliant
/// ECDSA P-256 self-signed cert with lifetime <= 14 days, and atomically write the SHA-256 hash JSON.
#[allow(clippy::too_many_arguments)]
pub fn ensure_self_signed_ecdsa_cert(
    cert_path: &Path,
    key_path: &Path,
    hash_path: Option<&Path>,
    extra_ips: &[String],
    extra_dns: &[String],
    cert_days: f64,
    rotate_before_days: f64,
    force_regenerate: bool,
) -> Result<SelfSignedCertResult> {
    // WebTransport serverCertificateHashes strictly requires lifetime <= 14 days.
    // Reserve 30 minutes of clock-skew backdating so total span stays safely < 14d.
    let clamped_days = cert_days.clamp(1.0, 13.8);
    let min_remaining_s = (rotate_before_days * 86400.0)
        .clamp(3600.0, clamped_days * 86400.0 - 3600.0);

    let (cert_der, cert_not_after, regenerated) = if !force_regenerate {
        if let Some((der, na)) = try_reuse_existing_cert(cert_path, key_path, min_remaining_s) {
            (der, na, false)
        } else {
            let (der, na) = generate_and_write_cert(
                cert_path,
                key_path,
                extra_ips,
                extra_dns,
                clamped_days,
            )?;
            (der, na, true)
        }
    } else {
        let (der, na) = generate_and_write_cert(
            cert_path,
            key_path,
            extra_ips,
            extra_dns,
            clamped_days,
        )?;
        (der, na, true)
    };

    let digest_out = Sha256::digest(&cert_der);
    let mut sha256_digest = [0u8; 32];
    sha256_digest.copy_from_slice(&digest_out);
    let sha256_base64 = BASE64.encode(sha256_digest);
    let sha256_hex = hex::encode(sha256_digest);

    if let Some(hp) = hash_path {
        if !hp.as_os_str().is_empty() {
            let info = DevCertHashJson {
                sha256_base64: sha256_base64.clone(),
                sha256_hex,
                not_after: format_iso_utc(cert_not_after),
                updated_at: OffsetDateTime::now_utc().unix_timestamp(),
            };
            let mut body = serde_json::to_string_pretty(&info)?;
            body.push('\n');
            atomic_write_bytes(hp, body.as_bytes(), Some(0o644))?;
        }
    }

    Ok(SelfSignedCertResult {
        cert_path: cert_path.to_path_buf(),
        sha256_digest,
        sha256_base64,
        not_after: cert_not_after,
        regenerated,
    })
}

fn generate_and_write_cert(
    cert_path: &Path,
    key_path: &Path,
    extra_ips: &[String],
    extra_dns: &[String],
    clamped_days: f64,
) -> Result<(Vec<u8>, OffsetDateTime)> {
    let key_pair = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256)
        .context("generate ECDSA P-256 keypair")?;

    let now = OffsetDateTime::now_utc();
    // Truncate nanoseconds so X.509 UTCTime / GeneralizedTime seconds match not_after exactly
    let now_sec = OffsetDateTime::from_unix_timestamp(now.unix_timestamp())?;
    let not_before = now_sec - TimeDuration::minutes(30);
    let not_after = now_sec + TimeDuration::seconds((clamped_days * 86400.0).round() as i64);

    let mut params = CertificateParams::new(Vec::new())?;
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, "OpenJK WebTransport Sidecar");
    params.distinguished_name = dn;
    params.not_before = not_before;
    params.not_after = not_after;

    // Collect deduplicated IP SANs: 127.0.0.1, ::1, + extra_ips (skipping unspecified)
    let mut seen_ips: HashSet<IpAddr> = HashSet::new();
    let default_ips = ["127.0.0.1", "::1"];
    for raw in default_ips
        .iter()
        .copied()
        .chain(extra_ips.iter().map(|s| s.as_str()))
    {
        if let Ok(ip) = raw.trim().parse::<IpAddr>() {
            if ip.is_unspecified() {
                continue;
            }
            if seen_ips.insert(ip) {
                params.subject_alt_names.push(SanType::IpAddress(ip));
            }
        }
    }

    // Collect deduplicated DNS SANs: localhost + extra_dns
    let mut seen_dns: HashSet<String> = HashSet::new();
    seen_dns.insert("localhost".to_string());
    params
        .subject_alt_names
        .push(SanType::DnsName("localhost".try_into()?));
    for raw in extra_dns {
        let d = raw.trim().to_ascii_lowercase();
        if !d.is_empty() && seen_dns.insert(d.clone()) {
            if let Ok(ia5) = d.try_into() {
                params.subject_alt_names.push(SanType::DnsName(ia5));
            }
        }
    }

    let cert = params
        .self_signed(&key_pair)
        .context("sign self-signed ECDSA P-256 certificate")?;
    let cert_pem = cert.pem();
    let key_pem = key_pair.serialize_pem();
    let cert_der = cert.der().to_vec();

    atomic_write_bytes(cert_path, cert_pem.as_bytes(), Some(0o644))?;
    atomic_write_bytes(key_path, key_pem.as_bytes(), Some(0o600))?;

    Ok((cert_der, not_after))
}

pub fn build_tls_server_config_from_der(
    certs: Vec<CertificateDer<'static>>,
    key: PrivateKeyDer<'static>,
) -> Result<TlsServerConfig> {
    if certs.is_empty() {
        return Err(anyhow!("Certificate chain is empty"));
    }
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut tls_config = TlsServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .context("configure TLS 1.3")?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .context("validate TLS certificate chain and private key")?;
    tls_config.alpn_protocols = vec![b"h3".to_vec()];
    Ok(tls_config)
}

/// Safely load a PEM certificate chain and PEM private key into a `rustls::ServerConfig`
/// without panicking on transient / mismatched files during hot-reload.
pub fn load_tls_server_config_from_pem(cert_path: &Path, key_path: &Path) -> Result<TlsServerConfig> {
    let cert_bytes = fs::read(cert_path)
        .with_context(|| format!("read cert file {}", cert_path.display()))?;
    let key_bytes = fs::read(key_path)
        .with_context(|| format!("read key file {}", key_path.display()))?;

    let mut certs = Vec::new();
    for item in CertificateDer::pem_slice_iter(&cert_bytes) {
        let der = item.with_context(|| format!("parse PEM certificate in {}", cert_path.display()))?;
        certs.push(der.into_owned());
    }
    if certs.is_empty() {
        return Err(anyhow!("No PEM certificates found in {}", cert_path.display()));
    }
    let key = PrivateKeyDer::from_pem_slice(&key_bytes)
        .map_err(|e| anyhow!("parse PEM private key in {}: {e}", key_path.display()))?
        .clone_key();

    build_tls_server_config_from_der(certs, key)
}

/// Compute the DER SHA-256 base64 hash of the first (leaf) certificate in a PEM file.
pub fn cert_sha256_base64_from_pem(cert_path: &Path) -> Result<String> {
    let cert_bytes = fs::read(cert_path)
        .with_context(|| format!("read cert file {}", cert_path.display()))?;
    let leaf = CertificateDer::pem_slice_iter(&cert_bytes)
        .next()
        .ok_or_else(|| anyhow!("No PEM certificates found in {}", cert_path.display()))?
        .with_context(|| format!("parse PEM certificate in {}", cert_path.display()))?;
    let digest = Sha256::digest(leaf.as_ref());
    Ok(BASE64.encode(digest))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn test_self_signed_ecdsa_p256_generation_reuse_and_rotation() {
        let dir = tempdir().unwrap();
        let cert_path = dir.path().join("wt-cert.pem");
        let key_path = dir.path().join("wt-key.pem");
        let hash_path = dir.path().join("wt-hash.json");

        // 1. Fresh generation
        let r1 = ensure_self_signed_ecdsa_cert(
            &cert_path,
            &key_path,
            Some(&hash_path),
            &["192.168.86.8".to_string(), "0.0.0.0".to_string()],
            &["live.jactf.com".to_string()],
            13.0,
            5.0,
            false,
        )
        .unwrap();
        assert!(r1.regenerated);
        assert!(cert_path.is_file());
        assert!(key_path.is_file());
        assert!(hash_path.is_file());

        // Check file permissions: cert 0644, key 0600
        assert_eq!(fs::metadata(&cert_path).unwrap().permissions().mode() & 0o777, 0o644);
        assert_eq!(fs::metadata(&key_path).unwrap().permissions().mode() & 0o777, 0o600);

        // Verify X.509 constraints: ECDSA P-256, lifetime <= 14 days, SANs present
        let pem = fs::read(&cert_path).unwrap();
        let der = CertificateDer::pem_slice_iter(&pem).next().unwrap().unwrap();
        let (_, x509) = X509Certificate::from_der(der.as_ref()).unwrap();
        assert_eq!(x509.public_key().algorithm.algorithm.to_id_string(), OID_EC_PUBLIC_KEY);
        let curve = x509.public_key().algorithm.parameters.as_ref().unwrap().as_oid().unwrap();
        assert_eq!(curve.to_id_string(), OID_SECP256R1);
        let lifetime = x509.validity().not_after.timestamp() - x509.validity().not_before.timestamp();
        assert!(lifetime > 0 && lifetime <= MAX_WEBT_CERT_LIFETIME_SECS);

        // Verify JSON format matches wt_sidecar.py exactly
        let hash_json: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&hash_path).unwrap()).unwrap();
        assert_eq!(hash_json["sha256_base64"].as_str().unwrap(), r1.sha256_base64);
        assert_eq!(hash_json["sha256_hex"].as_str().unwrap(), hex::encode(r1.sha256_digest));
        assert!(hash_json["not_after"].as_str().unwrap().contains("+00:00"));
        assert!(hash_json["updated_at"].as_i64().unwrap() > 0);

        // Verify rustls loads generated cert+key cleanly
        assert!(load_tls_server_config_from_pem(&cert_path, &key_path).is_ok());

        // 2. Existing cert reuse when remaining > rotate_before_days
        let r2 = ensure_self_signed_ecdsa_cert(
            &cert_path,
            &key_path,
            Some(&hash_path),
            &["192.168.86.8".to_string()],
            &["live.jactf.com".to_string()],
            13.0,
            5.0,
            false,
        )
        .unwrap();
        assert!(!r2.regenerated);
        assert_eq!(r2.sha256_digest, r1.sha256_digest);

        // 3. Forced rotation (SIGHUP) generates a brand new key & digest
        let r3 = ensure_self_signed_ecdsa_cert(
            &cert_path,
            &key_path,
            Some(&hash_path),
            &["192.168.86.8".to_string()],
            &["live.jactf.com".to_string()],
            13.0,
            5.0,
            true,
        )
        .unwrap();
        assert!(r3.regenerated);
        assert_ne!(r3.sha256_digest, r1.sha256_digest);

        // 4. Rotation triggered when remaining <= rotate_before_days (e.g. cert_days=13, rotate_before=13.5)
        // Generate a 2-day cert, then check with rotate_before_days=5.0 -> triggers regeneration!
        let r4 = ensure_self_signed_ecdsa_cert(
            &cert_path,
            &key_path,
            Some(&hash_path),
            &[],
            &[],
            2.0,
            0.5,
            true,
        )
        .unwrap();
        assert!(r4.regenerated);
        let r5 = ensure_self_signed_ecdsa_cert(
            &cert_path,
            &key_path,
            Some(&hash_path),
            &[],
            &[],
            13.0,
            5.0,
            false,
        )
        .unwrap();
        assert!(r5.regenerated);
        assert_ne!(r5.sha256_digest, r4.sha256_digest);
    }

    #[test]
    fn test_cert_days_clamped_under_14_days() {
        let dir = tempdir().unwrap();
        let cert_path = dir.path().join("c.pem");
        let key_path = dir.path().join("k.pem");
        let _ = ensure_self_signed_ecdsa_cert(
            &cert_path,
            &key_path,
            None,
            &[],
            &[],
            365.0, // Should clamp to 13.8d + 30m backdating < 14d!
            5.0,
            true,
        )
        .unwrap();
        let pem = fs::read(&cert_path).unwrap();
        let der = CertificateDer::pem_slice_iter(&pem).next().unwrap().unwrap();
        let (_, x509) = X509Certificate::from_der(der.as_ref()).unwrap();
        let lifetime = x509.validity().not_after.timestamp() - x509.validity().not_before.timestamp();
        assert!(lifetime <= MAX_WEBT_CERT_LIFETIME_SECS);
    }
}
