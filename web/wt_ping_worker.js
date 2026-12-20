/*
 * OpenJK Dedicated Server-Browser WebTransport Ping Worker
 *
 * Measures real browser -> game server RTT off the main thread so Wasm boot,
 * shader compilation, and WebGL Com_Frame() ticks never stall tr.ready or
 * inflate getinfo datagram RTT measurements.
 */
'use strict';

let currentGen = 0;
const activeTransports = new Set();
const abortResolvers = new Set();

let latin1Decoder = null;
try {
  if (typeof TextDecoder === 'function') {
    latin1Decoder = new TextDecoder('latin1');
  }
} catch (_) {
  try {
    if (typeof TextDecoder === 'function') {
      latin1Decoder = new TextDecoder();
    }
  } catch (_e2) {}
}

function encodeJkaGetInfoPacket(token) {
  const body = `getinfo ${token}\n`;
  const out = new Uint8Array(4 + body.length);
  out[0] = 0xff;
  out[1] = 0xff;
  out[2] = 0xff;
  out[3] = 0xff;
  for (let i = 0; i < body.length; i++) {
    out[4 + i] = body.charCodeAt(i) & 0x7f;
  }
  return out;
}

function isMatchingInfoResponse(bytes, token) {
  if (!bytes || bytes.byteLength < 16) return false;
  if (bytes[0] !== 0xff || bytes[1] !== 0xff || bytes[2] !== 0xff || bytes[3] !== 0xff) {
    return false;
  }
  let text = '';
  if (latin1Decoder) {
    text = latin1Decoder.decode(bytes.subarray(4));
  } else {
    for (let i = 4; i < bytes.byteLength; i++) text += String.fromCharCode(bytes[i]);
  }
  if (!text.startsWith('infoResponse')) return false;
  if (!token) return true;
  const lower = text.toLowerCase();
  if (!lower.includes('\\challenge\\')) return true;
  return text.includes(`\\challenge\\${token}`);
}

function waitWithAbort(ms, gen) {
  if (gen < currentGen) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      abortResolvers.delete(onAbort);
      resolve(ok);
    };
    const onAbort = () => finish(false);
    abortResolvers.add(onAbort);
    const timer = setTimeout(() => finish(gen >= currentGen), Math.max(0, ms));
  });
}

function raceTimeoutAndAbort(promise, timeoutMs, gen) {
  if (gen < currentGen) {
    if (promise && typeof promise.catch === 'function') promise.catch(() => {});
    return Promise.reject(new Error('aborted'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      abortResolvers.delete(onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('aborted'));
    };
    abortResolvers.add(onAbort);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('timeout'));
    }, Math.max(10, timeoutMs));

    Promise.resolve(promise).then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

function abortAll(nextGen) {
  if (typeof nextGen === 'number' && nextGen > currentGen) {
    currentGen = nextGen;
  } else {
    currentGen += 1;
  }
  for (const fn of abortResolvers) {
    try {
      fn();
    } catch (_) {}
  }
  abortResolvers.clear();
  for (const tr of activeTransports) {
    try {
      tr.close({ closeCode: 0, reason: 'abort' });
    } catch (_) {}
  }
  activeTransports.clear();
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

async function runPing(reqId, gen, wtUrl, hashBytesBuf, timeoutMs) {
  if (gen < currentGen) {
    self.postMessage({ type: 'pingResult', reqId, gen, aborted: true, ok: false, handshakeFailed: false, rtt: null });
    return;
  }
  if (typeof WebTransport !== 'function') {
    self.postMessage({ type: 'pingResult', reqId, gen, aborted: false, ok: false, handshakeFailed: true, rtt: null });
    return;
  }

  const deadlineMs = performance.now() + Math.max(250, Number(timeoutMs) || 2500);
  let tr = null;
  let reader = null;
  let writer = null;
  let readyCompleted = false;
  try {
    const wtOptions = {};
    if (hashBytesBuf && hashBytesBuf.byteLength === 32) {
      wtOptions.serverCertificateHashes = [
        { algorithm: 'sha-256', value: new Uint8Array(hashBytesBuf) },
      ];
    }
    tr = new WebTransport(wtUrl, wtOptions);
    tr.closed.catch(() => {});
    tr.ready.catch(() => {});
    activeTransports.add(tr);

    const remReady = deadlineMs - performance.now();
    if (remReady < 80) {
      self.postMessage({ type: 'pingResult', reqId, gen, aborted: false, ok: false, handshakeFailed: true, rtt: null });
      return;
    }

    try {
      await raceTimeoutAndAbort(tr.ready, remReady, gen);
    } catch (_) {
      const aborted = gen < currentGen;
      self.postMessage({ type: 'pingResult', reqId, gen, aborted, ok: false, handshakeFailed: !aborted, rtt: null });
      return;
    }
    readyCompleted = true;

    if (gen < currentGen) {
      self.postMessage({ type: 'pingResult', reqId, gen, aborted: true, ok: false, handshakeFailed: false, rtt: null });
      return;
    }

    reader = tr.datagrams.readable.getReader();
    writer = openDatagramWriter(tr);

    const samples = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      if (gen < currentGen) {
        self.postMessage({ type: 'pingResult', reqId, gen, aborted: true, ok: false, handshakeFailed: false, rtt: null });
        return;
      }
      const remAttempt = deadlineMs - performance.now();
      if (remAttempt < 80) break;

      const token = `p${attempt}_${Math.random().toString(36).slice(2, 7)}`;
      const pkt = encodeJkaGetInfoPacket(token);
      const tSend = performance.now();
      try {
        await raceTimeoutAndAbort(writer.write(pkt), Math.min(remAttempt, 800), gen);
      } catch (_) {
        break;
      }

      const attemptDeadline = Math.min(deadlineMs, tSend + 1100);
      let matched = false;
      while (true) {
        if (gen < currentGen) {
          self.postMessage({ type: 'pingResult', reqId, gen, aborted: true, ok: false, handshakeFailed: false, rtt: null });
          return;
        }
        const remRead = attemptDeadline - performance.now();
        if (remRead < 15) break;
        let readRes;
        try {
          readRes = await raceTimeoutAndAbort(reader.read(), remRead, gen);
        } catch (_) {
          break;
        }
        if (!readRes || readRes.done) break;
        if (isMatchingInfoResponse(readRes.value, token)) {
          const rttMs = Math.max(0.5, performance.now() - tSend);
          samples.push(rttMs);
          matched = true;
          break;
        }
      }

      if (attempt === 0 && matched && deadlineMs - performance.now() > 140) {
        const okWait = await waitWithAbort(30, gen);
        if (!okWait) {
          self.postMessage({ type: 'pingResult', reqId, gen, aborted: true, ok: false, handshakeFailed: false, rtt: null });
          return;
        }
      }
    }

    if (samples.length > 0) {
      self.postMessage({
        type: 'pingResult',
        reqId,
        gen,
        aborted: false,
        ok: true,
        handshakeFailed: false,
        rtt: Math.max(1, Math.round(Math.min(...samples))),
      });
    } else {
      self.postMessage({
        type: 'pingResult',
        reqId,
        gen,
        aborted: gen < currentGen,
        ok: false,
        handshakeFailed: false,
        rtt: null,
      });
    }
  } catch (_) {
    const aborted = gen < currentGen;
    self.postMessage({
      type: 'pingResult',
      reqId,
      gen,
      aborted,
      ok: false,
      handshakeFailed: !aborted && !readyCompleted,
      rtt: null,
    });
  } finally {
    if (reader) {
      try {
        reader.cancel().catch(() => {});
      } catch (_) {}
      try {
        reader.releaseLock();
      } catch (_) {}
    }
    if (writer) {
      try {
        writer.releaseLock();
      } catch (_) {}
    }
    if (tr) {
      activeTransports.delete(tr);
      try {
        tr.close({ closeCode: 0, reason: 'ping' });
      } catch (_) {}
    }
  }
}

self.onmessage = (ev) => {
  const msg = ev && ev.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'abort') {
    abortAll(msg.gen);
  } else if (msg.type === 'ping') {
    if (typeof msg.gen === 'number' && msg.gen > currentGen) {
      currentGen = msg.gen;
    }
    runPing(msg.reqId, msg.gen, msg.wtUrl, msg.hashBytes || null, msg.timeoutMs).catch(() => {
      self.postMessage({
        type: 'pingResult',
        reqId: msg.reqId,
        gen: msg.gen,
        aborted: false,
        ok: false,
        handshakeFailed: true,
        rtt: null,
      });
    });
  }
};
