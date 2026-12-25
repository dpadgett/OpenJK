#ifndef OPENJK_WT_H
#define OPENJK_WT_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct OpenJkWtHandle OpenJkWtHandle;

typedef struct OpenJkWtConfig {
    /* Bind IP string (e.g. "0.0.0.0", "127.0.0.1", "::"). NULL or "" -> "0.0.0.0". */
    const char *bind_ip;
    /* UDP port to bind (host byte order, e.g. 29070). */
    uint16_t port;

    /* Optional external CA-signed TLS PEM certificate & key paths (mtime hot-reloaded). */
    const char *cert_path;
    const char *key_path;

    /* Auto-generated <=14d ECDSA P-256 dev cert, key, and optional SHA-256 JSON hash file. */
    const char *dev_cert_path;
    const char *dev_key_path;
    const char *dev_hash_file;

    /* Comma- or whitespace-separated extra SAN IPs, SAN DNS names, and allowed Origins. */
    const char *san_ips;
    const char *san_dns;
    const char *allow_origins;

    /* Maximum simultaneous WebTransport sessions (0 -> default 128). */
    uint32_t max_sessions;

    /* Optional shared secret for QUIC RFC 9000 Stateless Reset across migration hosts.
     * NULL or "" uses a random ephemeral key. Never logged. */
    const char *stateless_reset_key;
} OpenJkWtConfig;

typedef struct OpenJkWtStats {
    uint64_t demux_oob;
    uint64_t demux_jka;
    uint64_t demux_quic;
    uint64_t wt_rx;
    uint64_t wt_tx;
    uint64_t wt_streams_in;
    uint64_t wt_streams_out;
    uint64_t udp_tx;
    uint64_t rx_dropped;
    uint64_t errors;
    uint32_t active_sessions;
    uint32_t max_sessions;
    uint32_t max_dgram;
    uint16_t bound_port;
    char cert_sha256_b64[64];
} OpenJkWtStats;

/*
 * Start the embedded single-socket UDP + WebTransport server.
 * On failure returns NULL and writes a NUL-terminated error message into err_buf (if non-NULL).
 */
OpenJkWtHandle *openjk_wt_start(
    const OpenJkWtConfig *cfg,
    char *err_buf,
    size_t err_buf_len
);

/*
 * Stop the server, close all WebTransport sessions and the single UDP socket,
 * shut down the background Tokio runtime, and free the handle. Safe to call with NULL.
 */
void openjk_wt_stop(OpenJkWtHandle *handle);

/*
 * Return the non-blocking Linux eventfd signaled whenever a native UDP or WebTransport
 * packet is queued for openjkded, or -1 if invalid.
 */
int openjk_wt_wake_fd(const OpenJkWtHandle *handle);

/*
 * Drain/clear the eventfd counter. Call BEFORE looping openjk_wt_recv() so no
 * concurrent packet arrival wakeup can be lost.
 */
void openjk_wt_clear_wake(const OpenJkWtHandle *handle);

/*
 * Pop one inbound packet (native UDP or WebTransport) from the unified RX queue.
 * - out_ipv4: receives 4 IPv4 octets
 * - out_port: receives source port in HOST byte order
 * - out_buf / max_len: receives payload bytes (packets with len >= max_len are dropped)
 * Returns:
 *   > 0 : payload length in bytes
 *     0 : queue empty
 *    -1 : invalid argument / handle error
 */
int openjk_wt_recv(
    OpenJkWtHandle *handle,
    uint8_t out_ipv4[4],
    uint16_t *out_port,
    uint8_t *out_buf,
    size_t max_len
);

/*
 * Send one outbound packet to (ipv4, port) (port in HOST byte order):
 * - If (ipv4, port) is an active WebTransport session: sends via QUIC datagram
 *   (or WebTransport unidirectional stream fallback if len > max_datagram_size()).
 * - Otherwise: sends raw UDP directly via sendto() on the EXACT SAME single socket FD.
 * Returns:
 *   >= 0 : bytes sent/queued
 *     -1 : error
 */
int openjk_wt_send(
    OpenJkWtHandle *handle,
    const uint8_t ipv4[4],
    uint16_t port,
    const uint8_t *data,
    size_t len
);

/*
 * Populate current status and packet/demux counters into out_stats.
 * Returns 0 on success, -1 on error.
 */
int openjk_wt_get_stats(
    const OpenJkWtHandle *handle,
    OpenJkWtStats *out_stats
);

/*
 * Export currently tracked 8-byte server-issued QUIC DCIDs into out_buf
 * (at most max_dcids entries, 8 bytes each).
 * Returns number of DCIDs written (>= 0), or -1 on error.
 */
int openjk_wt_export_active_dcids(
    const OpenJkWtHandle *handle,
    uint8_t *out_buf,
    size_t max_dcids
);

/*
 * Import 8-byte QUIC DCIDs exported from a source migration host so incoming
 * 1-RTT QUIC Short Header packets for those DCIDs are routed to Quinn for an
 * immediate RFC 9000 Stateless Reset (60s TTL).
 * Returns number of DCIDs imported (>= 0), or -1 on error.
 */
int openjk_wt_import_reset_dcids(
    OpenJkWtHandle *handle,
    const uint8_t *dcid_buf,
    size_t count
);

/*
 * 1 if (ipv4, port) (port in HOST byte order) is an active WebTransport session, else 0.
 */
int openjk_wt_is_session(
    const OpenJkWtHandle *handle,
    const uint8_t ipv4[4],
    uint16_t port
);

/*
 * 1 if (ipv4, port) (port in HOST byte order) is an active WebTransport session whose
 * browser client opted into datagram fragmentation (?frag=1), else 0.
 */
int openjk_wt_supports_dgram_frag(
    const OpenJkWtHandle *handle,
    const uint8_t ipv4[4],
    uint16_t port
);

/*
 * Control live-migration WebTransport freeze state:
 * - frozen != 0: reject new WebTransport CONNECTs and immediately close all
 *   active WebTransport sessions with error code 0x4D4947 ("MIGRATE").
 * - frozen == 0: re-enable incoming WebTransport sessions (import / unfreeze).
 */
void openjk_wt_set_migrate_frozen(
    OpenJkWtHandle *handle,
    int frozen
);

#ifdef __cplusplus
}
#endif

#endif /* OPENJK_WT_H */
