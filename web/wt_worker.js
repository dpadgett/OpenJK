/*
 * OpenJK Dedicated WebTransport Worker (Phase 8 Ping Reduction)
 *
 * Runs WebTransport datagram & unidirectional-stream TX/RX on a dedicated OS
 * thread off the Renderer Main Thread so heavy WebGL / Wasm Com_Frame() ticks
 * never stall outgoing writer.write() promises or inbound datagram reads.
 *
 * Uses zero-copy ArrayBuffer transferables in both directions and tunes
 * Chromium WebTransport datagram watermarks & maxAge to eliminate
 * outgoingHighWaterMark=1 backpressure stalls.
 */
'use strict';

let activeId = 0;
let activeTransport = null;
let activeWriter = null;
let activeMaxDatagramSize = 1150;
let bgKeepaliveTimer = null;
let bgKeepaliveEnabled = false;
let bgKeepaliveIntervalMs = 100;

function stopBgKeepaliveTimer() {
  if (bgKeepaliveTimer !== null) {
    clearInterval(bgKeepaliveTimer);
    bgKeepaliveTimer = null;
  }
}

function applyDatagramMaxAge(tr, isBackground) {
  const dg = tr && tr.datagrams;
  if (!dg) return;
  const ageMs = isBackground ? 1000 : 100;
  try {
    dg.outgoingMaxAge = ageMs;
  } catch (_) {}
  try {
    dg.incomingMaxAge = ageMs;
  } catch (_) {}
}

function setBgKeepalive(enabled, intervalMs) {
  bgKeepaliveEnabled = Boolean(enabled);
  const parsed = Number(intervalMs);
  if (Number.isFinite(parsed) && parsed > 0) {
    bgKeepaliveIntervalMs = Math.max(25, Math.min(1000, Math.round(parsed)));
  }
  if (activeTransport) {
    applyDatagramMaxAge(activeTransport, bgKeepaliveEnabled);
  }
  stopBgKeepaliveTimer();
  if (bgKeepaliveEnabled) {
    bgKeepaliveTimer = setInterval(() => {
      if (bgKeepaliveEnabled && activeId > 0) {
        self.postMessage({ type: 'bgTick', id: activeId });
      }
    }, bgKeepaliveIntervalMs);
  }
}

function closeCurrent(expectedId) {
  if (expectedId && expectedId !== activeId) return;
  const tr = activeTransport;
  activeTransport = null;
  activeWriter = null;
  activeMaxDatagramSize = 1150;
  if (tr) {
    try {
      tr.close();
    } catch (_) {}
  }
}

function openDatagramWriter(tr) {
  const dg = tr && tr.datagrams;
  if (!dg) {
    throw new Error('WebTransport datagrams interface unavailable');
  }
  const writable =
    typeof dg.createWritable === 'function' ? dg.createWritable() : dg.writable;
  if (!writable || typeof writable.getWriter !== 'function') {
    throw new Error('WebTransport datagram writable stream unavailable');
  }
  return writable.getWriter();
}

function tuneDatagrams(tr) {
  let hwmApplied = false;
  const dg = tr && tr.datagrams;
  if (!dg) return false;
  if ('outgoingMaxBufferedDatagrams' in dg) {
    try {
      dg.outgoingMaxBufferedDatagrams = 32;
      hwmApplied = true;
    } catch (_) {}
  } else {
    try {
      dg.outgoingHighWaterMark = 32;
      hwmApplied = true;
    } catch (_) {}
  }
  if ('incomingMaxBufferedDatagrams' in dg) {
    try {
      dg.incomingMaxBufferedDatagrams = 32;
    } catch (_) {}
  } else {
    try {
      dg.incomingHighWaterMark = 32;
    } catch (_) {}
  }
  applyDatagramMaxAge(tr, bgKeepaliveEnabled);
  return hwmApplied;
}

function transferRxBytes(u8, sessionId, viaStream) {
  if (!u8 || u8.byteLength === 0 || sessionId !== activeId) return;
  const view =
    u8 instanceof Uint8Array
      ? u8
      : ArrayBuffer.isView(u8)
        ? new Uint8Array(u8.buffer, u8.byteOffset, u8.byteLength)
        : new Uint8Array(u8);
  let ab;
  if (view.byteOffset === 0 && view.byteLength === view.buffer.byteLength) {
    ab = view.buffer;
  } else {
    ab = view.slice().buffer;
  }
  self.postMessage(
    {
      type: 'rx',
      id: sessionId,
      buf: ab,
      viaStream: Boolean(viaStream),
      workerRxTs: performance.timeOrigin + performance.now(),
    },
    [ab]
  );
}

async function readDatagramsLoop(tr, sessionId) {
  const reader = tr.datagrams.readable.getReader();
  try {
    while (activeTransport === tr && sessionId === activeId) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        transferRxBytes(value, sessionId, false);
      }
    }
  } catch (_) {
    // Session closed or aborted
  } finally {
    try {
      reader.releaseLock();
    } catch (_) {}
  }
}

async function readIncomingUniStreamsLoop(tr, sessionId) {
  const streamReader = tr.incomingUnidirectionalStreams.getReader();
  try {
    while (activeTransport === tr && sessionId === activeId) {
      const { value: readable, done } = await streamReader.read();
      if (done) break;
      (async (rs) => {
        const r = rs.getReader();
        const chunks = [];
        let total = 0;
        try {
          while (true) {
            const step = await r.read();
            if (step.done) break;
            if (step.value && step.value.byteLength > 0) {
              chunks.push(step.value);
              total += step.value.byteLength;
              if (total > 65536) break;
            }
          }
          if (total > 0 && activeTransport === tr && sessionId === activeId) {
            const assembled = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) {
              assembled.set(c, off);
              off += c.byteLength;
            }
            transferRxBytes(assembled, sessionId, true);
          }
        } catch (_) {
        } finally {
          try {
            r.releaseLock();
          } catch (_) {}
        }
      })(readable);
    }
  } catch (_) {
  } finally {
    try {
      streamReader.releaseLock();
    } catch (_) {}
  }
}

function handleSend(sessionId, buf) {
  if (sessionId !== activeId || !activeTransport || !buf) return;
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.byteLength === 0) return;

  const tr = activeTransport;
  const maxDgram = activeMaxDatagramSize || 1150;
  if (bytes.byteLength <= maxDgram && activeWriter) {
    try {
      const p = activeWriter.write(bytes);
      if (p && typeof p.catch === 'function') {
        p.catch((err) => {
          if (sessionId === activeId) {
            self.postMessage({
              type: 'error',
              id: sessionId,
              phase: 'send',
              message: String(err && err.message ? err.message : err),
            });
          }
        });
      }
    } catch (err) {
      self.postMessage({
        type: 'error',
        id: sessionId,
        phase: 'send',
        message: String(err && err.message ? err.message : err),
      });
    }
    return;
  }

  // Fallback to a unidirectional WebTransport stream for oversized packets
  (async () => {
    try {
      const uni = await tr.createUnidirectionalStream();
      const w = uni.getWriter();
      await w.write(bytes);
      await w.close();
      if (sessionId === activeId) {
        self.postMessage({
          type: 'txStream',
          id: sessionId,
          byteLength: bytes.byteLength,
        });
      }
    } catch (err) {
      if (sessionId === activeId) {
        self.postMessage({
          type: 'error',
          id: sessionId,
          phase: 'send',
          message: String(err && err.message ? err.message : err),
        });
      }
    }
  })();
}

async function handleConnect(msg) {
  const sessionId = msg.id;
  if (typeof WebTransport === 'undefined') {
    self.postMessage({
      type: 'unsupported',
      id: sessionId,
      message: 'WebTransport is not available in DedicatedWorkerGlobalScope',
    });
    return;
  }

  closeCurrent(0);
  activeId = sessionId;

  const wtOptions = {};
  if (msg.hashBytes && msg.hashBytes.byteLength === 32) {
    const hashU8 =
      msg.hashBytes instanceof Uint8Array ? msg.hashBytes : new Uint8Array(msg.hashBytes);
    wtOptions.serverCertificateHashes = [
      {
        algorithm: 'sha-256',
        value: hashU8,
      },
    ];
  }

  let tr;
  try {
    tr = new WebTransport(msg.wtUrl, wtOptions);
  } catch (err) {
    if (sessionId === activeId) {
      self.postMessage({
        type: 'error',
        id: sessionId,
        phase: 'connect',
        message: String(err && err.message ? err.message : err),
      });
    }
    return;
  }

  activeTransport = tr;

  let readySettled = false;
  tr.closed
    .then((info) => {
      if (activeTransport === tr && sessionId === activeId) {
        activeTransport = null;
        activeWriter = null;
        if (readySettled) {
          self.postMessage({
            type: 'closed',
            id: sessionId,
            closeCode: info && typeof info.closeCode === 'number' ? info.closeCode : null,
            reason: info && info.reason ? String(info.reason) : '',
          });
        }
      }
    })
    .catch((err) => {
      if (activeTransport === tr && sessionId === activeId) {
        activeTransport = null;
        activeWriter = null;
        if (readySettled) {
          self.postMessage({
            type: 'error',
            id: sessionId,
            phase: 'session',
            message: String(err && err.message ? err.message : err),
          });
        }
      }
    });

  try {
    await tr.ready;
  } catch (err) {
    if (activeTransport === tr && sessionId === activeId) {
      activeTransport = null;
      activeWriter = null;
      self.postMessage({
        type: 'error',
        id: sessionId,
        phase: 'connect',
        message: String(err && err.message ? err.message : err),
      });
    }
    return;
  }

  if (activeTransport !== tr || sessionId !== activeId) {
    try {
      tr.close();
    } catch (_) {}
    return;
  }

  let hwmApplied = false;
  try {
    hwmApplied = tuneDatagrams(tr);
    activeMaxDatagramSize = (tr.datagrams && tr.datagrams.maxDatagramSize) || 1150;
    activeWriter = openDatagramWriter(tr);
    readySettled = true;
    readDatagramsLoop(tr, sessionId);
    readIncomingUniStreamsLoop(tr, sessionId);
  } catch (err) {
    if (activeTransport === tr && sessionId === activeId) {
      activeTransport = null;
      activeWriter = null;
      try {
        tr.close();
      } catch (_) {}
      self.postMessage({
        type: 'error',
        id: sessionId,
        phase: 'connect',
        message: String(err && err.message ? err.message : err),
      });
    }
    return;
  }

  self.postMessage({
    type: 'ready',
    id: sessionId,
    maxDatagramSize: activeMaxDatagramSize,
    hwmApplied,
  });
}

self.onmessage = function (ev) {
  const msg = ev && ev.data;
  if (!msg || !msg.type) return;
  if (msg.type === 'send') {
    handleSend(msg.id, msg.buf);
  } else if (msg.type === 'setBgKeepalive') {
    setBgKeepalive(msg.enabled, msg.intervalMs);
  } else if (msg.type === 'connect') {
    handleConnect(msg).catch((err) => {
      if (msg.id === activeId) {
        closeCurrent(msg.id);
        self.postMessage({
          type: 'error',
          id: msg.id,
          phase: 'connect',
          message: String(err && err.message ? err.message : err),
        });
      }
    });
  } else if (msg.type === 'close') {
    closeCurrent(msg.id || 0);
  }
};
