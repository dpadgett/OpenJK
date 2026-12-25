use crate::demux::SERVER_CID_LEN;
use crate::embedded::{parse_cvar_list, EmbeddedWtConfig, EmbeddedWtServer};
use std::ffi::CStr;
use std::os::raw::{c_char, c_int};
use std::panic::{catch_unwind, AssertUnwindSafe};

#[repr(C)]
pub struct OpenJkWtConfig {
    pub bind_ip: *const c_char,
    pub port: u16,
    pub cert_path: *const c_char,
    pub key_path: *const c_char,
    pub dev_cert_path: *const c_char,
    pub dev_key_path: *const c_char,
    pub dev_hash_file: *const c_char,
    pub san_ips: *const c_char,
    pub san_dns: *const c_char,
    pub allow_origins: *const c_char,
    pub max_sessions: u32,
    pub stateless_reset_key: *const c_char,
}

#[repr(C)]
pub struct OpenJkWtStats {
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
    pub cert_sha256_b64: [c_char; 64],
}

pub struct OpenJkWtHandle {
    server: EmbeddedWtServer,
}

unsafe fn cstr_to_string(ptr: *const c_char) -> String {
    if ptr.is_null() {
        return String::new();
    }
    CStr::from_ptr(ptr).to_string_lossy().into_owned()
}

unsafe fn write_err_buf(err_buf: *mut c_char, err_buf_len: usize, msg: &str) {
    if err_buf.is_null() || err_buf_len == 0 {
        return;
    }
    let bytes = msg.as_bytes();
    let copy_len = bytes.len().min(err_buf_len - 1);
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), err_buf.cast::<u8>(), copy_len);
    *err_buf.add(copy_len) = 0;
}

#[no_mangle]
pub unsafe extern "C" fn openjk_wt_start(
    cfg: *const OpenJkWtConfig,
    err_buf: *mut c_char,
    err_buf_len: usize,
) -> *mut OpenJkWtHandle {
    let res = catch_unwind(AssertUnwindSafe(|| {
        if cfg.is_null() {
            write_err_buf(err_buf, err_buf_len, "cfg pointer is NULL");
            return std::ptr::null_mut();
        }
        let c = &*cfg;
        let reset_key_raw = cstr_to_string(c.stateless_reset_key);
        let stateless_reset_key = if reset_key_raw.trim().is_empty() {
            None
        } else {
            Some(reset_key_raw)
        };
        let rust_cfg = EmbeddedWtConfig {
            bind_ip: cstr_to_string(c.bind_ip),
            port: c.port,
            cert_path: cstr_to_string(c.cert_path),
            key_path: cstr_to_string(c.key_path),
            dev_cert_path: cstr_to_string(c.dev_cert_path),
            dev_key_path: cstr_to_string(c.dev_key_path),
            dev_hash_file: cstr_to_string(c.dev_hash_file),
            san_ips: parse_cvar_list(&cstr_to_string(c.san_ips)),
            san_dns: parse_cvar_list(&cstr_to_string(c.san_dns)),
            allow_origins: parse_cvar_list(&cstr_to_string(c.allow_origins)),
            max_sessions: c.max_sessions as usize,
            stateless_reset_key,
        };

        match EmbeddedWtServer::start(rust_cfg) {
            Ok(server) => Box::into_raw(Box::new(OpenJkWtHandle { server })),
            Err(e) => {
                write_err_buf(err_buf, err_buf_len, &format!("{e:#}"));
                std::ptr::null_mut()
            }
        }
    }));

    match res {
        Ok(ptr) => ptr,
        Err(_) => {
            write_err_buf(err_buf, err_buf_len, "panic in openjk_wt_start");
            std::ptr::null_mut()
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn openjk_wt_stop(handle: *mut OpenJkWtHandle) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() {
            return;
        }
        let boxed = Box::from_raw(handle);
        boxed.server.stop();
    }));
}

#[no_mangle]
pub unsafe extern "C" fn openjk_wt_wake_fd(handle: *const OpenJkWtHandle) -> c_int {
    catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() {
            return -1;
        }
        (*handle).server.wake_fd() as c_int
    }))
    .unwrap_or(-1)
}

#[no_mangle]
pub unsafe extern "C" fn openjk_wt_clear_wake(handle: *const OpenJkWtHandle) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() {
            return;
        }
        (*handle).server.clear_wake();
    }));
}

#[no_mangle]
pub unsafe extern "C" fn openjk_wt_recv(
    handle: *mut OpenJkWtHandle,
    out_ipv4: *mut u8,
    out_port: *mut u16,
    out_buf: *mut u8,
    max_len: usize,
) -> c_int {
    catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null()
            || out_ipv4.is_null()
            || out_port.is_null()
            || out_buf.is_null()
            || max_len == 0
        {
            return -1;
        }
        let srv = &(*handle).server;
        loop {
            let Some(pkt) = srv.recv_packet() else {
                return 0;
            };
            // Match OpenJK NET_GetPacket semantics: drop oversize packets (>= max_len) without stalling queue
            if pkt.data.len() >= max_len {
                srv.record_error();
                continue;
            }
            let len = pkt.data.len();
            std::ptr::copy_nonoverlapping(pkt.ipv4.as_ptr(), out_ipv4, 4);
            *out_port = pkt.port;
            std::ptr::copy_nonoverlapping(pkt.data.as_ptr(), out_buf, len);
            return len as c_int;
        }
    }))
    .unwrap_or(-1)
}

#[no_mangle]
pub unsafe extern "C" fn openjk_wt_send(
    handle: *mut OpenJkWtHandle,
    ipv4: *const u8,
    port: u16,
    data: *const u8,
    len: usize,
) -> c_int {
    catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() || ipv4.is_null() || (len > 0 && data.is_null()) {
            return -1;
        }
        if len == 0 {
            return 0;
        }
        let ip = [
            *ipv4,
            *ipv4.add(1),
            *ipv4.add(2),
            *ipv4.add(3),
        ];
        let payload = std::slice::from_raw_parts(data, len);
        match (*handle).server.send_packet(ip, port, payload) {
            Ok(n) => n as c_int,
            Err(_) => -1,
        }
    }))
    .unwrap_or(-1)
}

#[no_mangle]
pub unsafe extern "C" fn openjk_wt_get_stats(
    handle: *const OpenJkWtHandle,
    out_stats: *mut OpenJkWtStats,
) -> c_int {
    catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() || out_stats.is_null() {
            return -1;
        }
        let snap = (*handle).server.snapshot_stats();
        let mut sha_buf = [0 as c_char; 64];
        let bytes = snap.cert_sha256_b64.as_bytes();
        let copy_len = bytes.len().min(sha_buf.len() - 1);
        for (i, &b) in bytes[..copy_len].iter().enumerate() {
            sha_buf[i] = b as c_char;
        }
        *out_stats = OpenJkWtStats {
            demux_oob: snap.demux_oob,
            demux_jka: snap.demux_jka,
            demux_quic: snap.demux_quic,
            wt_rx: snap.wt_rx,
            wt_tx: snap.wt_tx,
            wt_streams_in: snap.wt_streams_in,
            wt_streams_out: snap.wt_streams_out,
            udp_tx: snap.udp_tx,
            rx_dropped: snap.rx_dropped,
            errors: snap.errors,
            active_sessions: snap.active_sessions,
            max_sessions: snap.max_sessions,
            max_dgram: snap.max_dgram,
            bound_port: snap.bound_port,
            cert_sha256_b64: sha_buf,
        };
        0
    }))
    .unwrap_or(-1)
}

#[no_mangle]
pub unsafe extern "C" fn openjk_wt_export_active_dcids(
    handle: *const OpenJkWtHandle,
    out_buf: *mut u8,
    max_dcids: usize,
) -> c_int {
    catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() || (max_dcids > 0 && out_buf.is_null()) {
            return -1;
        }
        let dcids = (*handle).server.export_active_dcids();
        let n = dcids.len().min(max_dcids);
        for (i, dcid) in dcids.iter().take(n).enumerate() {
            std::ptr::copy_nonoverlapping(
                dcid.as_ptr(),
                out_buf.add(i * SERVER_CID_LEN),
                SERVER_CID_LEN,
            );
        }
        n as c_int
    }))
    .unwrap_or(-1)
}

#[no_mangle]
pub unsafe extern "C" fn openjk_wt_import_reset_dcids(
    handle: *mut OpenJkWtHandle,
    dcid_buf: *const u8,
    count: usize,
) -> c_int {
    catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() || (count > 0 && dcid_buf.is_null()) {
            return -1;
        }
        if count == 0 {
            return 0;
        }
        let raw = std::slice::from_raw_parts(dcid_buf, count * SERVER_CID_LEN);
        let mut dcids = Vec::with_capacity(count);
        for chunk in raw.chunks_exact(SERVER_CID_LEN) {
            let mut arr = [0u8; SERVER_CID_LEN];
            arr.copy_from_slice(chunk);
            dcids.push(arr);
        }
        (*handle).server.import_reset_dcids(&dcids);
        dcids.len() as c_int
    }))
    .unwrap_or(-1)
}

#[no_mangle]
pub unsafe extern "C" fn openjk_wt_is_session(
    handle: *const OpenJkWtHandle,
    ipv4: *const u8,
    port: u16,
) -> c_int {
    catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() || ipv4.is_null() {
            return 0;
        }
        let ip = [*ipv4, *ipv4.add(1), *ipv4.add(2), *ipv4.add(3)];
        (*handle).server.is_session(ip, port) as c_int
    }))
    .unwrap_or(0)
}

#[no_mangle]
pub unsafe extern "C" fn openjk_wt_supports_dgram_frag(
    handle: *const OpenJkWtHandle,
    ipv4: *const u8,
    port: u16,
) -> c_int {
    catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() || ipv4.is_null() {
            return 0;
        }
        let ip = [*ipv4, *ipv4.add(1), *ipv4.add(2), *ipv4.add(3)];
        (*handle).server.supports_dgram_frag(ip, port) as c_int
    }))
    .unwrap_or(0)
}

#[no_mangle]
pub unsafe extern "C" fn openjk_wt_set_migrate_frozen(
    handle: *mut OpenJkWtHandle,
    frozen: c_int,
) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() {
            return;
        }
        (*handle).server.set_migrate_frozen(frozen != 0);
    }));
}
