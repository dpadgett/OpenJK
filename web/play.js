(function () {
  'use strict';

  // Ensure popover fallback styling/polyfill only if native support is missing
  if (typeof HTMLElement !== 'undefined' && !Object.hasOwn(HTMLElement.prototype, 'popover')) {
    console.warn('[OpenJK] Native Popover API not supported in this browser.');
  }

  const DEFAULT_SERVER_PASSWORD = 'ctfpug';
  const RECENT_SERVERS_STORAGE_KEY = 'openjk_recent_servers_v1';
  const LAST_IMPORTED_CFG_KEY = 'openjk_last_cfg_import_v1';
  const CLIENT_MOD_NEWMOD = 'newmod';
  const CLIENT_MOD_OPENJK = 'openjk';
  const MOD_SWITCH_CONNECT_KEY = 'openjk_mod_switch_connect_v1';

  const CONN_STATE_NAMES = {
    0: 'Uninitialized',
    1: 'Disconnected',
    2: 'Authorizing',
    3: 'Connecting',
    4: 'Challenging',
    5: 'Connected',
    6: 'Loading Map',
    7: 'Primed',
    8: 'Active (In-Game)',
    9: 'Cinematic',
  };

  const state = {
    engineReady: false,
    idbfsMounted: false,
    syncTimer: null,
    pointerLocked: false,
    pointerLockUnadjusted: false,
    pointerLockAtMs: 0,
    allowPointerLockCall: false,
    rawMouse: false,
    consoleDirty: false,
    desktopMouse: {
      dx: 0,
      dy: 0,
      events: 0,
      rawEvents: 0,
      lastRawTs: 0,
    },
    wheel: {
      accum: 0,
      lastEventMs: 0,
      lastSign: 0,
      triggeredCount: 0,
    },
    keyboard: {
      gameplayKeysOnly: false,
      repeatDropped: 0,
      sdlKeypressListener: null,
      sdlKeypressTarget: null,
      swallowedPasteCode: '',
      lastPasteEventMs: 0,
    },
    macDeaccel: {
      enabled: false, // initialized to detectMacPlatform() in loadInitialConfig unless overridden in prefs
      trackingNotch: 6, // 1..10 matching macOS System Settings -> Mouse (6 = 1.0 default)
      effectiveRateHz: 125, // 50..2000 Hz effective HID report rate (mouse DPI cancels out)
      lastTs: 0,
      lastDx: 0,
      lastDy: 0,
      emaV: 0,
      frameMs: 16.67,
    },
    defaultWtConfig: {
      wtUrl: 'https://127.0.0.1:4433/jk/29070',
      wtUrlFallback: '',
      wtLanUrl: '',
      lanBypass: false,
      lanGatewayAvailable: false,
      serverAddr: '127.0.0.1:29070',
    },
    customLanGatewayUrl: '',
    explicitWtOrHostParam: false,
    explicitServerParam: false,
    explicitHashParam: false,
    userEditedWtUrl: false,
    lastConnState: 0,
    uiMenuOpen: false,
    mobileMode: false,
    mobileOverride: null, // null = auto (coarse pointer + touch), true/false = ?mobile=1/0
    isPortrait: false,
    portraitDismissed: false,
    pendingConnectDialog: false,
    touchSens: 1.3,
    autoDemo: true,
    prefetchEnabled: true,
    clientMod: CLIENT_MOD_NEWMOD,
    selectedClientMod: CLIENT_MOD_NEWMOD,
    useNewmod: true,
    thirdPerson: 1,
    appliedGamma: 1.0,
    lastTouchMove: { forward: 0, right: 0 },
    touchLookAccum: { dx: 0, dy: 0, count: 0 },
    activeTouchButtons: new Map(), // pointerId -> { el, holdCmd, dragLook, lastX, lastY }
    audioContexts: [],
    consoleLines: [],
    pendingCommands: [],
    joinUi: {
      mode: 'boot', // 'boot' | 'joining' | 'mapchange' | 'hidden'
      gen: 0,
      startedAt: typeof performance !== 'undefined' ? performance.now() : Date.now(),
      abortCtrl: null,
      serverName: '',
      serverAddr: '',
      mapName: '',
      step: 'transport', // 'transport' | 'mapcache' | 'handshake' | 'loading' | 'entering'
      pct: 10,
      statusText: 'Initializing…',
      subdetail: '',
      fastDlFile: '',
      syncBytesAtStart: 0,
      rafId: 0,
      lastPollMs: 0,
      lastElapsedText: '',
    },
    demo: {
      sessionId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      active: null,
      checkpointTimer: null,
      intermissionTimer: null,
      lastIntermission: 0,
      db: null,
      dbPromise: null,
      recovered: [],
      lastDownloads: [],
      lastStopDownloadAt: 0,
      lastStopDownloadBytes: 0,
      pendingToasts: [],
    },
    wtConfig: {
      wtUrl: 'https://127.0.0.1:4433/jk/29070',
      serverAddr: '127.0.0.1:29070',
      certHashBase64: '',
      fallbackCertHashBase64: '',
      probeAvailable: true,
      playerName: 'WebPadawan',
      password: DEFAULT_SERVER_PASSWORD,
    },
    serverBrowser: {
      servers: [],
      recent: [],
      filter: 'ctf',
      query: '',
      showUnavailable: false,
      wtProbePending: false,
      wtGatewayCount: 0,
      wtPollCount: 0,
      wtPollTimer: null,
      clientPings: Object.create(null),
      pingGen: 0,
      pingWorker: null,
      pingWorkerFailed: false,
      pingReqSeq: 0,
      activePingRequests: new Map(),
      activePingTransports: new Set(),
      pingAbortResolvers: new Set(),
      directPingQueue: [],
      lanPingQueue: [],
      directPingActive: 0,
      lanPingActive: 0,
      pingRenderTimer: null,
      lanProbeCache: Object.create(null),
      loading: false,
      error: '',
      selectedAddr: '',
      selectedLabel: '',
      updatedAt: 0,
    },
    cfgImport: {
      filename: '',
      parsed: null,
      applying: false,
    },
    autoexec: {
      savedText: '',
      loaded: false,
      dirty: false,
      saving: false,
    },
    net: {
      transport: null,
      worker: null,
      workerSessionId: 0,
      usingWorker: false,
      workerUnsupported: false,
      maxDatagramSize: 1150,
      hwmApplied: false,
      lanBypassActive: false,
      lanFallbackUsed: false,
      ready: false,
      connecting: false,
      manualClose: false,
      wasReady: false,
      effectiveHash: '',
      manualHash: '',
      redialing: false,
      redialGen: 0,
      redialTimer: null,
      redialCount: 0,
      redialSuccessCount: 0,
      lastRedialMs: 0,
      lastCloseCode: null,
      lastCloseReason: '',
      wtUrl: '',
      targetAddr: '',
      targetIp: [127, 0, 0, 1],
      targetPort: 29070,
      hostMap: new Map(), // synthetic IP string -> hostname
      outboundQueue: [],
      packetsSent: 0,
      packetsRecv: 0,
      streamsSent: 0,
      streamsRecv: 0,
      bytesSent: 0,
      bytesRecv: 0,
      lastError: '',
      lastProbe: null,
      writer: null,
    },
  };

  // =========================================================================
  // 1. Intercept AudioContext so user gestures cleanly unlock WebAudio
  // =========================================================================
  const OrigAudioContext = window.AudioContext || window.webkitAudioContext;
  if (OrigAudioContext) {
    const WrappedAudioContext = function (...args) {
      let ctx;
      if (args.length === 0) {
        try {
          ctx = new OrigAudioContext({ sampleRate: 44100, latencyHint: 'interactive' });
        } catch (_) {
          ctx = new OrigAudioContext();
        }
      } else {
        ctx = new OrigAudioContext(...args);
      }
      state.audioContexts.push(ctx);
      return ctx;
    };
    WrappedAudioContext.prototype = OrigAudioContext.prototype;
    Object.setPrototypeOf(WrappedAudioContext, OrigAudioContext);
    window.AudioContext = WrappedAudioContext;
    if (window.webkitAudioContext) window.webkitAudioContext = WrappedAudioContext;
  }

  function unlockAudio() {
    for (const ctx of state.audioContexts) {
      if (ctx && ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        ctx.resume().catch(() => {});
      }
    }
  }

  // Request high-performance, compositor-synchronized WebGL context for the game canvas.
  // Avoid `desynchronized: true` — on Windows Chrome (ANGLE/D3D11) it enables front-buffer
  // presentation that tears mid-frame, flickers the 2D HUD, flashes black after glClear,
  // and breaks DWM swapchain pacing.
  const origCanvasGetContext = HTMLCanvasElement.prototype.getContext;
  if (origCanvasGetContext) {
    HTMLCanvasElement.prototype.getContext = function (type, attrs) {
      if (
        this &&
        this.id === 'canvas' &&
        (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl')
      ) {
        const merged = Object.assign({}, attrs || {}, {
          alpha: false,
          antialias: false,
          preserveDrawingBuffer: false,
          powerPreference: 'high-performance',
        });
        delete merged.desynchronized;
        return origCanvasGetContext.call(this, type, merged);
      }
      return origCanvasGetContext.call(this, type, attrs);
    };
  }

  // Prevent SDL2's rAF loop from calling requestPointerLock() outside user gestures
  const origRequestPointerLock = Element.prototype.requestPointerLock;
  if (origRequestPointerLock) {
    Element.prototype.requestPointerLock = function (...args) {
      if (!state.allowPointerLockCall) {
        return;
      }
      try {
        const res = origRequestPointerLock.apply(this, args);
        if (res && typeof res.catch === 'function') {
          res.catch(() => {});
        }
        return res;
      } catch (_) {
        return;
      }
    };
  }

  // =========================================================================
  // 2. IndexedDB PK3 Chunk Cache & Async MP Asset Prefetcher
  // =========================================================================
  const IDB_NAME = 'openjk_pk3_cache_v1';
  const IDB_STORE_CHUNKS = 'pk3_chunks';
  const PK3_CHUNK_SIZE = 262144;
  const PK3_MEM_CAP_DESKTOP = 1792; // ~448 MiB (fits pinned Tier 1 + Tier 2 + several full maps)
  const PK3_MEM_CAP_CONSTRAINED = 384; // ~96 MiB safe budget for mobile / <=4 GiB devices
  const memCdCache = new Map();
  const memChunkCache = new Map();
  const pinnedTier1Keys = new Set(); // Combat-critical Tier 1 chunks protected from map-chunk LRU eviction
  const idbKnownChunkKeys = new Map(); // normKey -> raw IDB key (supports legacy mixed-case stored keys)
  const pk3CacheBudget = {
    memCapChunks: PK3_MEM_CAP_DESKTOP,
    mobileConstrained: false,
  };
  let cacheDb = null;

  const prefetchState = {
    state: 'idle', // 'idle' | 'fetching-manifest' | 'tier1' | 'tier2' | 'done' | 'paused' | 'disabled' | 'error'
    mod: CLIENT_MOD_NEWMOD,
    tier1Done: 0,
    tier1Total: 0,
    tier2Done: 0,
    tier2Total: 0,
    bytesFetched: 0,
    bytesSkippedCached: 0,
    idbHydratedChunks: 0,
    spansCompleted: 0,
    syncRangeBefore: 0,
    syncRangeDuringPlay: 0,
    abortCtrl: null,
    runGen: 0,
    error: '',
  };

  function normPk3Name(name) {
    return String(name || '').trim().toLowerCase();
  }

  function makeChunkKey(name, chunkIdx) {
    return `ck:${normPk3Name(name)}:${chunkIdx}`;
  }

  function makeCdKey(name, start, end) {
    return `cd:${normPk3Name(name)}:${start}:${end}`;
  }

  function normalizeStoredPk3Key(rawKey) {
    const k = String(rawKey || '');
    if (k.startsWith('ck:')) {
      const rest = k.slice(3);
      const lastColon = rest.lastIndexOf(':');
      if (lastColon > 0) {
        return `ck:${rest.slice(0, lastColon).toLowerCase()}:${rest.slice(lastColon + 1)}`;
      }
    } else if (k.startsWith('cd:')) {
      const parts = k.split(':');
      if (parts.length >= 4) {
        const endPart = parts.pop();
        const startPart = parts.pop();
        const namePart = parts.slice(1).join(':').toLowerCase();
        return `cd:${namePart}:${startPart}:${endPart}`;
      }
    }
    return k;
  }

  function evictOneChunkFromMemCache() {
    for (const key of memChunkCache.keys()) {
      if (!pinnedTier1Keys.has(key)) {
        memChunkCache.delete(key);
        return true;
      }
    }
    const oldestKey = memChunkCache.keys().next().value;
    if (oldestKey === undefined) return false;
    memChunkCache.delete(oldestKey);
    pinnedTier1Keys.delete(oldestKey);
    return true;
  }

  function trimMemChunkCacheToCap() {
    const cap = Math.max(64, pk3CacheBudget.memCapChunks);
    const maxPins = Math.max(0, cap - 96);
    if (pinnedTier1Keys.size > maxPins) {
      // On constrained/mobile budgets, keep earliest pinned (hot combat) keys and unpin excess
      let keep = maxPins;
      for (const k of pinnedTier1Keys) {
        if (keep > 0) {
          keep -= 1;
        } else {
          pinnedTier1Keys.delete(k);
        }
      }
    }
    while (memChunkCache.size > cap) {
      if (!evictOneChunkFromMemCache()) break;
    }
  }

  function refreshPk3CacheBudget() {
    const devMem =
      typeof navigator !== 'undefined' && typeof navigator.deviceMemory === 'number'
        ? navigator.deviceMemory
        : 0;
    const coarsePointer =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches;
    const hasTouch =
      typeof navigator !== 'undefined' &&
      ((navigator.maxTouchPoints || 0) > 0 || (typeof window !== 'undefined' && 'ontouchstart' in window));
    const narrowViewport =
      typeof window !== 'undefined' &&
      Math.min(window.innerWidth || 9999, window.innerHeight || 9999) <= 600;
    const mobileUA =
      typeof navigator !== 'undefined' &&
      /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
    const lowMem = devMem > 0 && devMem <= 4;
    const constrained = Boolean(
      lowMem ||
        state.mobileMode ||
        state.mobileOverride === true ||
        (coarsePointer && hasTouch) ||
        (narrowViewport && hasTouch) ||
        mobileUA
    );
    pk3CacheBudget.mobileConstrained = constrained;
    pk3CacheBudget.memCapChunks = constrained ? PK3_MEM_CAP_CONSTRAINED : PK3_MEM_CAP_DESKTOP;
    trimMemChunkCacheToCap();
    return pk3CacheBudget;
  }

  function pinChunkKey(normKey) {
    if (!normKey) return;
    const cap = Math.max(64, pk3CacheBudget.memCapChunks);
    const maxPins = Math.max(0, cap - 96);
    if (pinnedTier1Keys.has(normKey) || pinnedTier1Keys.size < maxPins) {
      pinnedTier1Keys.add(normKey);
    }
  }

  function lruPutChunkByKey(normKey, bytes, { pin = false } = {}) {
    if (!normKey || !bytes) return;
    if (pin) {
      pinChunkKey(normKey);
    }
    if (memChunkCache.has(normKey)) {
      memChunkCache.delete(normKey);
    }
    const cap = Math.max(64, pk3CacheBudget.memCapChunks);
    while (memChunkCache.size >= cap) {
      if (!evictOneChunkFromMemCache()) break;
    }
    memChunkCache.set(normKey, bytes);
  }

  function lruHasChunk(name, chunkIdx) {
    const key = makeChunkKey(name, chunkIdx);
    if (memChunkCache.has(key)) return true;
    const rawKey = `ck:${name}:${chunkIdx}`;
    return rawKey !== key && memChunkCache.has(rawKey);
  }

  function lruGetChunk(name, chunkIdx) {
    const key = makeChunkKey(name, chunkIdx);
    let bytes = memChunkCache.get(key);
    if (bytes) {
      // Touch LRU order (delete + re-insert at MRU tail)
      memChunkCache.delete(key);
      memChunkCache.set(key, bytes);
      return bytes;
    }
    const rawKey = `ck:${name}:${chunkIdx}`;
    if (rawKey !== key) {
      bytes = memChunkCache.get(rawKey);
      if (bytes) {
        memChunkCache.delete(rawKey);
        lruPutChunkByKey(key, bytes);
        return bytes;
      }
    }
    return null;
  }

  function openCacheDB() {
    return new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = (ev) => {
          const db = ev.target.result;
          if (!db.objectStoreNames.contains(IDB_STORE_CHUNKS)) {
            db.createObjectStore(IDB_STORE_CHUNKS);
          }
          if (!db.objectStoreNames.contains('demos')) {
            db.createObjectStore('demos');
          }
        };
        req.onsuccess = (ev) => {
          cacheDb = ev.target.result;
          resolve(cacheDb);
        };
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
  }

  function toUint8Bytes(val) {
    if (val instanceof Uint8Array) return val;
    if (val instanceof ArrayBuffer) return new Uint8Array(val);
    if (ArrayBuffer.isView(val)) return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
    return null;
  }

  async function hydratePk3CacheFromIDB() {
    refreshPk3CacheBudget();
    const db = await openCacheDB();
    if (!db) return;
    const cdKeys = [];
    // Fast metadata-only key scan (~15-30 ms even with thousands of cached map chunks)
    // so boot doesn't stall loading stale maps ahead of Tier 1 weapons/sounds/effects.
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE_CHUNKS, 'readonly');
        const store = tx.objectStore(IDB_STORE_CHUNKS);
        const req = typeof store.openKeyCursor === 'function' ? store.openKeyCursor() : store.openCursor();
        req.onsuccess = (ev) => {
          const cursor = ev.target.result;
          if (cursor) {
            const rawKey = String(cursor.key);
            const normKey = normalizeStoredPk3Key(rawKey);
            if (normKey.startsWith('cd:')) {
              cdKeys.push([rawKey, normKey]);
            } else if (normKey.startsWith('ck:')) {
              idbKnownChunkKeys.set(normKey, rawKey);
            }
            cursor.continue();
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (_) {
        resolve();
      }
    });

    // Hydrate all small ZIP Central Directory headers immediately so WasmPK3 opens pk3s with 0 XHRs
    if (cdKeys.length > 0) {
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(IDB_STORE_CHUNKS, 'readonly');
          const store = tx.objectStore(IDB_STORE_CHUNKS);
          for (const [rawKey, normKey] of cdKeys) {
            const gReq = store.get(rawKey);
            gReq.onsuccess = () => {
              const bytes = toUint8Bytes(gReq.result);
              if (bytes) memCdCache.set(normKey, bytes);
            };
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch (_) {
          resolve();
        }
      });
    }
  }

  function loadChunksFromIDB(normKeys) {
    if (!cacheDb || !Array.isArray(normKeys) || normKeys.length === 0) {
      return Promise.resolve(new Map());
    }
    return new Promise((resolve) => {
      const results = new Map();
      try {
        const tx = cacheDb.transaction(IDB_STORE_CHUNKS, 'readonly');
        const store = tx.objectStore(IDB_STORE_CHUNKS);
        for (const normKey of normKeys) {
          const rawKey = idbKnownChunkKeys.get(normKey) || normKey;
          const req = store.get(rawKey);
          req.onsuccess = () => {
            const bytes = toUint8Bytes(req.result);
            if (bytes && bytes.length > 0) {
              results.set(normKey, bytes);
            }
          };
        }
        tx.oncomplete = () => resolve(results);
        tx.onerror = () => resolve(results);
        tx.onabort = () => resolve(results);
      } catch (_) {
        resolve(results);
      }
    });
  }

  async function hydrateRemainingIdbChunks(signal, gen) {
    if (!cacheDb || idbKnownChunkKeys.size === 0) return;
    const cap = Math.max(64, pk3CacheBudget.memCapChunks);
    if (memChunkCache.size >= cap) return;
    const toLoad = [];
    for (const normKey of idbKnownChunkKeys.keys()) {
      if (memChunkCache.size + toLoad.length >= cap) break;
      if (!memChunkCache.has(normKey)) {
        toLoad.push(normKey);
      }
    }
    // Load in 32-chunk batches (8 MiB each) so previously played maps also warm into RAM
    for (let i = 0; i < toLoad.length; i += 32) {
      if (signal && signal.aborted) return;
      if (typeof gen === 'number' && gen !== prefetchState.runGen) return;
      if (memChunkCache.size >= cap) return;
      const batchKeys = toLoad.slice(i, i + 32);
      const loaded = await loadChunksFromIDB(batchKeys);
      for (const [k, bytes] of loaded.entries()) {
        if (memChunkCache.size >= cap) break;
        if (!memChunkCache.has(k)) {
          lruPutChunkByKey(k, bytes, { pin: false });
          prefetchState.idbHydratedChunks += 1;
        }
      }
    }
  }

  function storeChunksInIDB(entries) {
    if (!entries || entries.length === 0) return Promise.resolve();
    for (const [key] of entries) {
      if (key && key.startsWith('ck:')) {
        idbKnownChunkKeys.set(key, key);
      }
    }
    if (!cacheDb) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        const tx = cacheDb.transaction(IDB_STORE_CHUNKS, 'readwrite');
        const store = tx.objectStore(IDB_STORE_CHUNKS);
        for (const [key, bytes] of entries) {
          if (key && bytes && bytes.length > 0) {
            store.put(bytes.slice(), key);
          }
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  }

  function storeChunkInIDB(key, bytes) {
    return storeChunksInIDB([[key, bytes]]);
  }

  const pendingIdbWrites = new Set();

  function enqueueIdbStore(entries) {
    if (!entries || entries.length === 0) return Promise.resolve();
    const p = storeChunksInIDB(entries);
    pendingIdbWrites.add(p);
    p.finally(() => pendingIdbWrites.delete(p));
    return p;
  }

  async function flushPendingIdbWrites() {
    while (pendingIdbWrites.size > 0) {
      await Promise.all(Array.from(pendingIdbWrites));
    }
  }

  function findManifestPk3Size(name) {
    const manifest = window.__jkPk3Manifest;
    if (!manifest || !Array.isArray(manifest.pk3s)) return 0;
    const nl = normPk3Name(name);
    for (const p of manifest.pk3s) {
      if (p && typeof p.name === 'string' && p.name.toLowerCase() === nl) {
        return Number(p.size || 0);
      }
    }
    return 0;
  }

  window.__jkPk3GetCachedCD = function (name, start, end, dst) {
    if (!window.Module || !window.Module.HEAPU8) return 0;
    const key = makeCdKey(name, start, end);
    let bytes = memCdCache.get(key);
    if (!bytes) {
      const rawKey = `cd:${name}:${start}:${end}`;
      bytes = memCdCache.get(rawKey) || memChunkCache.get(key) || memChunkCache.get(rawKey);
    }
    if (!bytes) return 0;
    const copyLen = Math.min(bytes.length, (end - start) + 1);
    window.Module.HEAPU8.set(bytes.subarray(0, copyLen), dst);
    return copyLen;
  };

  window.__jkPk3HasCachedChunk = function (name, chunkIdx) {
    return lruHasChunk(name, chunkIdx);
  };

  window.__jkPk3GetCachedChunk = function (name, chunkIdx, dst, maxLen) {
    if (!window.Module || !window.Module.HEAPU8) return 0;
    const bytes = lruGetChunk(name, chunkIdx);
    if (!bytes) return 0;
    const copyLen = Math.min(bytes.length, maxLen);
    window.Module.HEAPU8.set(bytes.subarray(0, copyLen), dst);
    return copyLen;
  };

  window.__jkPk3OnRangeFetched = function (name, start, end, subarray) {
    if (!subarray || subarray.length === 0) return;
    if (state.net && state.net.ready) {
      prefetchState.syncRangeDuringPlay += 1;
    } else {
      prefetchState.syncRangeBefore += 1;
    }
    const manifestSize = findManifestPk3Size(name);
    const isAlignedFinalChunk =
      start % PK3_CHUNK_SIZE === 0 &&
      manifestSize > 0 &&
      end + 1 === manifestSize &&
      subarray.length <= PK3_CHUNK_SIZE;
    if (
      start % PK3_CHUNK_SIZE === 0 &&
      (subarray.length >= PK3_CHUNK_SIZE || isAlignedFinalChunk)
    ) {
      const firstChunk = Math.floor(start / PK3_CHUNK_SIZE);
      const batch = [];
      for (let off = 0; off < subarray.length; off += PK3_CHUNK_SIZE) {
        const cIdx = firstChunk + Math.floor(off / PK3_CHUNK_SIZE);
        const slice = subarray.slice(off, Math.min(off + PK3_CHUNK_SIZE, subarray.length));
        const key = makeChunkKey(name, cIdx);
        lruPutChunkByKey(key, slice);
        batch.push([key, slice]);
      }
      storeChunksInIDB(batch);
    } else {
      const key = makeCdKey(name, start, end);
      const copy = subarray.slice();
      memCdCache.set(key, copy);
      storeChunkInIDB(key, copy);
    }
  };

  function getPrefetchStats() {
    return {
      state: prefetchState.state,
      enabled: Boolean(state.prefetchEnabled),
      mod: prefetchState.mod,
      tier1Done: prefetchState.tier1Done,
      tier1Total: prefetchState.tier1Total,
      tier2Done: prefetchState.tier2Done,
      tier2Total: prefetchState.tier2Total,
      bytesFetched: prefetchState.bytesFetched,
      bytesSkippedCached: prefetchState.bytesSkippedCached,
      spansCompleted: prefetchState.spansCompleted,
      syncRangeBefore: prefetchState.syncRangeBefore,
      syncRangeDuringPlay: prefetchState.syncRangeDuringPlay,
      syncRangeTotal: (window.Module && Number(window.Module._pk3RangeRequests)) || 0,
      syncBytesTotal: (window.Module && Number(window.Module._pk3BytesTransferred)) || 0,
      memChunks: memChunkCache.size,
      pinnedTier1Chunks: pinnedTier1Keys.size,
      idbKnownChunks: idbKnownChunkKeys.size,
      idbHydratedChunks: prefetchState.idbHydratedChunks,
      memCapChunks: pk3CacheBudget.memCapChunks,
      mobileConstrained: pk3CacheBudget.mobileConstrained,
    };
  }

  function updatePrefetchStatusUI() {
    const wrap = document.getElementById('prefetch-status');
    const txt = document.getElementById('prefetch-status-text');
    if (!wrap || !txt) return;

    const st = prefetchState.state;
    wrap.classList.toggle('is-done', st === 'done');
    wrap.classList.toggle('is-paused', st === 'paused');

    if (st === 'idle' || st === 'disabled' || st === 'error') {
      wrap.hidden = true;
      return;
    }

    wrap.hidden = false;
    if (st === 'fetching-manifest') {
      txt.textContent = 'Checking cached MP sounds & models… (you can join anytime)';
    } else if (st === 'paused') {
      txt.textContent = 'MP asset preloading paused while tab is hidden';
    } else if (st === 'tier1') {
      const pct =
        prefetchState.tier1Total > 0
          ? Math.min(99, Math.floor((prefetchState.tier1Done / prefetchState.tier1Total) * 100))
          : 0;
      txt.textContent = `Preloading MP sounds & models… ${pct}% (you can join anytime)`;
    } else if (st === 'tier2') {
      const pct =
        prefetchState.tier2Total > 0
          ? Math.min(99, Math.floor((prefetchState.tier2Done / prefetchState.tier2Total) * 100))
          : 0;
      txt.textContent = `Core MP assets ready · preloading extra models… ${pct}%`;
    } else if (st === 'done') {
      txt.textContent = pk3CacheBudget.mobileConstrained
        ? 'Core MP sounds & models cached (instant play)'
        : 'MP sounds & models cached (instant play)';
    }
  }

  function sleepAbortable(ms, signal) {
    if (signal && signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const tid = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(tid);
        resolve();
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function waitWhileDocumentHidden(signal, resumeState) {
    if (!document.hidden || (signal && signal.aborted)) return Promise.resolve();
    prefetchState.state = 'paused';
    updatePrefetchStatusUI();
    return new Promise((resolve) => {
      function done() {
        document.removeEventListener('visibilitychange', onVis);
        if (signal) signal.removeEventListener('abort', done);
        if (!signal || !signal.aborted) {
          prefetchState.state = resumeState;
          updatePrefetchStatusUI();
        }
        resolve();
      }
      function onVis() {
        if (!document.hidden) done();
      }
      document.addEventListener('visibilitychange', onVis);
      if (signal) signal.addEventListener('abort', done, { once: true });
    });
  }

  function stopMpAssetPrefetch(nextState = 'disabled') {
    prefetchState.runGen += 1;
    if (prefetchState.abortCtrl) {
      try {
        prefetchState.abortCtrl.abort();
      } catch (_) {}
      prefetchState.abortCtrl = null;
    }
    prefetchState.state = nextState;
    updatePrefetchStatusUI();
  }

  async function fetchAndCachePrefetchSpan(span, tierNum, gen, signal) {
    if (!span || !span.pk3) return false;
    const isTier1 = tierNum === 1;
    const sC = Number(span.startChunk);
    const eC = Number(span.endChunk);
    const spanEndByte = Number(span.endByte);

    // 1. Classify chunks: in-RAM (pin if Tier 1) vs in-IDB (hydrate to RAM) vs missing (HTTP Range)
    const idbToHydrate = []; // [chunkIdx, normKey]
    const missingSet = new Set();
    let skippedChunks = 0;
    let skippedBytes = 0;

    const countCachedChunk = (c) => {
      const cStartB = c * PK3_CHUNK_SIZE;
      const cEndB = Math.min(spanEndByte, (c + 1) * PK3_CHUNK_SIZE - 1);
      skippedChunks += 1;
      skippedBytes += Math.max(0, cEndB - cStartB + 1);
    };

    for (let c = sC; c <= eC; c++) {
      const key = makeChunkKey(span.pk3, c);
      if (lruHasChunk(span.pk3, c)) {
        if (isTier1) pinChunkKey(key);
        countCachedChunk(c);
      } else if (idbKnownChunkKeys.has(key)) {
        idbToHydrate.push([c, key]);
      } else {
        missingSet.add(c);
      }
    }

    // 2. Hydrate IDB-resident chunks directly into memChunkCache (0 network bytes)
    if (idbToHydrate.length > 0) {
      const loaded = await loadChunksFromIDB(idbToHydrate.map(([, key]) => key));
      if (signal.aborted || gen !== prefetchState.runGen) return false;
      for (const [c, key] of idbToHydrate) {
        const bytes = loaded.get(key);
        if (bytes && bytes.length > 0) {
          lruPutChunkByKey(key, bytes, { pin: isTier1 });
          prefetchState.idbHydratedChunks += 1;
          countCachedChunk(c);
        } else {
          idbKnownChunkKeys.delete(key);
          missingSet.add(c);
        }
      }
    }

    // 3. Coalesce truly missing chunks into contiguous HTTP Range sub-spans
    const missingRanges = [];
    let curStart = -1;
    let curEnd = -1;
    for (let c = sC; c <= eC; c++) {
      if (missingSet.has(c)) {
        if (curStart === -1) curStart = c;
        curEnd = c;
      } else if (curStart !== -1) {
        missingRanges.push([curStart, curEnd]);
        curStart = -1;
        curEnd = -1;
      }
    }
    if (curStart !== -1) {
      missingRanges.push([curStart, curEnd]);
    }

    if (skippedChunks > 0) {
      prefetchState.bytesSkippedCached += skippedBytes;
      if (isTier1) prefetchState.tier1Done += skippedChunks;
      else prefetchState.tier2Done += skippedChunks;
    }

    if (missingRanges.length === 0) {
      prefetchState.spansCompleted += 1;
      updatePrefetchStatusUI();
      return false;
    }

    const encodedPk3 = encodeURIComponent(span.pk3);
    let didNetworkFetch = false;
    for (const [subStart, subEnd] of missingRanges) {
      if (signal.aborted || gen !== prefetchState.runGen) return didNetworkFetch;
      await waitWhileDocumentHidden(signal, isTier1 ? 'tier1' : 'tier2');
      if (signal.aborted || gen !== prefetchState.runGen) return didNetworkFetch;

      const reqStart = subStart * PK3_CHUNK_SIZE;
      const reqEnd = Math.min(spanEndByte, (subEnd + 1) * PK3_CHUNK_SIZE - 1);
      didNetworkFetch = true;
      const resp = await fetch(`/base/${encodedPk3}`, {
        headers: { Range: `bytes=${reqStart}-${reqEnd}` },
        signal,
      });
      if (!resp.ok && resp.status !== 206) {
        throw new Error(`HTTP ${resp.status} for ${span.pk3} (${reqStart}-${reqEnd})`);
      }
      const arrBuf = await resp.arrayBuffer();
      if (signal.aborted || gen !== prefetchState.runGen) return didNetworkFetch;

      const raw = new Uint8Array(arrBuf);
      const batch = [];
      let chunksStored = 0;
      for (let c = subStart; c <= subEnd; c++) {
        const off = (c - subStart) * PK3_CHUNK_SIZE;
        if (off >= raw.length) break;
        const endOff = Math.min(off + PK3_CHUNK_SIZE, raw.length);
        const slice = raw.slice(off, endOff);
        const key = makeChunkKey(span.pk3, c);
        lruPutChunkByKey(key, slice, { pin: isTier1 });
        batch.push([key, slice]);
        chunksStored += 1;
      }
      enqueueIdbStore(batch);
      if (pendingIdbWrites.size >= 6) {
        await Promise.race(Array.from(pendingIdbWrites));
      }

      prefetchState.bytesFetched += raw.byteLength;
      if (isTier1) prefetchState.tier1Done += chunksStored;
      else prefetchState.tier2Done += chunksStored;
      updatePrefetchStatusUI();
    }

    prefetchState.spansCompleted += 1;
    updatePrefetchStatusUI();
    return didNetworkFetch;
  }

  async function runPrefetchTier(spans, tierNum, baseConcurrency, gen, signal) {
    if (!Array.isArray(spans) || spans.length === 0) return;
    let nextIdx = 0;
    let activeCount = 0;
    const tierStateName = tierNum === 1 ? 'tier1' : 'tier2';

    async function worker() {
      while (true) {
        if (signal.aborted || gen !== prefetchState.runGen) return;
        await waitWhileDocumentHidden(signal, tierStateName);
        if (signal.aborted || gen !== prefetchState.runGen) return;

        // While actively connected in-game, throttle background fetches to protect ping & frame pacing,
        // while keeping Tier 1 combat assets moving fast enough for cold-start joins.
        const inGame = Boolean(state.net && state.net.ready);
        const maxInGameConcurrency = tierNum === 1 ? 2 : 1;
        if (inGame && activeCount >= maxInGameConcurrency) {
          await sleepAbortable(tierNum === 1 ? 15 : 40, signal);
          continue;
        }

        const idx = nextIdx++;
        if (idx >= spans.length) return;

        activeCount += 1;
        let didNetworkFetch = false;
        try {
          didNetworkFetch = await fetchAndCachePrefetchSpan(spans[idx], tierNum, gen, signal);
        } catch (err) {
          if (signal.aborted || gen !== prefetchState.runGen) return;
          // Non-fatal: continue remaining spans even if one span hits a transient network error
          console.warn('[OpenJK Prefetch] Span warning:', err && err.message ? err.message : err);
        } finally {
          activeCount -= 1;
        }

        if (didNetworkFetch && state.net && state.net.ready && !signal.aborted) {
          await sleepAbortable(tierNum === 1 ? 15 : 40, signal);
        }
      }
    }

    const workers = [];
    const count = Math.max(1, Math.min(baseConcurrency, spans.length));
    for (let i = 0; i < count; i++) {
      workers.push(worker());
    }
    await Promise.all(workers);
  }

  async function startMpAssetPrefetch({ useNewmod = state.useNewmod } = {}) {
    refreshPk3CacheBudget();
    const prevMod = prefetchState.mod;
    const modLabel = useNewmod ? CLIENT_MOD_NEWMOD : CLIENT_MOD_OPENJK;
    if (prevMod && prevMod !== modLabel) {
      pinnedTier1Keys.clear();
    }
    prefetchState.mod = modLabel;

    if (!state.prefetchEnabled) {
      stopMpAssetPrefetch('disabled');
      return;
    }

    const gen = ++prefetchState.runGen;
    if (prefetchState.abortCtrl) {
      try {
        prefetchState.abortCtrl.abort();
      } catch (_) {}
    }
    const abortCtrl = new AbortController();
    prefetchState.abortCtrl = abortCtrl;
    const signal = abortCtrl.signal;

    prefetchState.state = 'fetching-manifest';
    prefetchState.tier1Done = 0;
    prefetchState.tier1Total = 0;
    prefetchState.tier2Done = 0;
    prefetchState.tier2Total = 0;
    prefetchState.bytesFetched = 0;
    prefetchState.bytesSkippedCached = 0;
    prefetchState.idbHydratedChunks = 0;
    prefetchState.spansCompleted = 0;
    prefetchState.error = '';
    updatePrefetchStatusUI();

    try {
      const apiUrl = useNewmod ? '/api/mp-prefetch-ranges?mod=newmod' : '/api/mp-prefetch-ranges?mod=openjk';
      const resp = await fetch(apiUrl, { cache: 'no-store', signal });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const data = await resp.json();
      if (signal.aborted || gen !== prefetchState.runGen) return;
      if (!data || !data.ok) {
        throw new Error((data && data.error) || 'Invalid prefetch manifest');
      }

      const t1Spans = (data.tier1 && Array.isArray(data.tier1.spans)) ? data.tier1.spans : [];
      const t2Spans = (data.tier2 && Array.isArray(data.tier2.spans)) ? data.tier2.spans : [];
      prefetchState.tier1Total = Number((data.tier1 && data.tier1.totalChunks) || 0);
      prefetchState.tier2Total = Number((data.tier2 && data.tier2.totalChunks) || 0);

      // Tier 1: Combat-first MP weapons, sounds, effects, decals, core models (+ NewMod assets), pinned in RAM
      prefetchState.state = 'tier1';
      updatePrefetchStatusUI();
      await runPrefetchTier(t1Spans, 1, 4, gen, signal);
      if (signal.aborted || gen !== prefetchState.runGen) return;

      // Tier 2: Remaining MP models & character voices (desktop budget only; skip on constrained/mobile)
      const skipTier2 = pk3CacheBudget.mobileConstrained || pk3CacheBudget.memCapChunks <= PK3_MEM_CAP_CONSTRAINED;
      if (!skipTier2 && t2Spans.length > 0) {
        prefetchState.state = 'tier2';
        updatePrefetchStatusUI();
        await runPrefetchTier(t2Spans, 2, 2, gen, signal);
        if (signal.aborted || gen !== prefetchState.runGen) return;
      }

      await flushPendingIdbWrites();
      if (signal.aborted || gen !== prefetchState.runGen) return;

      prefetchState.state = 'done';
      updatePrefetchStatusUI();
      const fetchedMb = (prefetchState.bytesFetched / 1048576).toFixed(1);
      const cachedMb = (prefetchState.bytesSkippedCached / 1048576).toFixed(1);
      appendConsole(
        `[Prefetch] Ready (${modLabel}): T1=${prefetchState.tier1Done}/${prefetchState.tier1Total} (pinned=${pinnedTier1Keys.size}), ` +
          `T2=${prefetchState.tier2Done}/${prefetchState.tier2Total}, fetched=${fetchedMb} MiB, cached=${cachedMb} MiB, ` +
          `hydrated=${prefetchState.idbHydratedChunks}, mem=${memChunkCache.size}/${pk3CacheBudget.memCapChunks} chunks`
      );

      // Warm any remaining cached map chunks from IndexedDB into leftover RAM slots in the background
      hydrateRemainingIdbChunks(signal, gen);
    } catch (err) {
      if (signal.aborted || gen !== prefetchState.runGen) return;
      prefetchState.error = String(err && err.message ? err.message : err);
      prefetchState.state = 'error';
      updatePrefetchStatusUI();
      console.warn('[OpenJK Prefetch] Error:', prefetchState.error);
    }
  }

  window.__jkOnPk3DownloadStatus = function (phase, pk3Name, detail) {
    if (!pk3Name) return;
    if (phase === 'start') {
      state.joinUi.fastDlFile = pk3Name;
      if (state.joinUi.mode === 'joining' || state.joinUi.mode === 'mapchange') {
        state.joinUi.step = 'loading';
        state.joinUi.pct = Math.max(state.joinUi.pct || 0, 80);
        state.joinUi.statusText = `Downloading ${pk3Name} from server FastDL…`;
        renderJoinOverlay();
      }
      appendConsole(`[FastDL] Downloading ${pk3Name}...`);
      showToast(`Downloading map ${pk3Name}...`, 'info', 2500);
    } else if (phase === 'done') {
      if (state.joinUi.fastDlFile === pk3Name) {
        state.joinUi.fastDlFile = '';
      }
      if (state.joinUi.mode === 'joining' || state.joinUi.mode === 'mapchange') {
        state.joinUi.statusText = `Loaded ${pk3Name} — initializing map & shaders…`;
        renderJoinOverlay();
      }
      appendConsole(`[FastDL] Ready: ${pk3Name}${detail ? ` (${detail})` : ''}`);
      showToast(`Map ready: ${pk3Name}`, 'ok', 2200);
    } else if (phase === 'error') {
      if (state.joinUi.fastDlFile === pk3Name) {
        state.joinUi.fastDlFile = '';
      }
      appendConsole(`[FastDL] Failed to fetch ${pk3Name}: ${detail || 'unavailable'}`);
    }
  };

  window.__jkVChatJobs = {};
  const vchatJobControllers = new Map();

  window.__jkCancelVChatDownload = function (jobId) {
    const ctrl = vchatJobControllers.get(jobId);
    if (ctrl) {
      try {
        ctrl.abort();
      } catch (_) {}
      vchatJobControllers.delete(jobId);
    }
    if (window.__jkVChatJobs && Object.prototype.hasOwnProperty.call(window.__jkVChatJobs, jobId)) {
      delete window.__jkVChatJobs[jobId];
    }
  };

  window.__jkStartVChatDownload = function (jobId, pk3Name, baseUrl) {
    if (!pk3Name || !baseUrl) return false;
    window.__jkCancelVChatDownload(jobId);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const signal = controller ? controller.signal : undefined;
    if (controller) vchatJobControllers.set(jobId, controller);

    const job = {
      status: 'downloading',
      downloaded: 0,
      total: 0,
      manifestLine: '',
      error: '',
    };
    window.__jkVChatJobs[jobId] = job;
    appendConsole(`[VChat] Downloading ${pk3Name}...`);

    (async () => {
      try {
        const qs =
          'file=' +
          encodeURIComponent(pk3Name) +
          '&base=' +
          encodeURIComponent(baseUrl) +
          '&direct=1&stream=1';
        const resp = await fetch('/api/fetch-pk3?' + qs, {
          credentials: 'same-origin',
          cache: 'no-store',
          signal,
        });
        if (!resp.ok) {
          let errMsg = `HTTP ${resp.status}`;
          try {
            const errObj = await resp.json();
            if (errObj && errObj.error) errMsg = errObj.error;
          } catch (_) {}
          throw new Error(errMsg);
        }

        let finalResult = null;
        const handleLine = (rawLine) => {
          const trimmed = rawLine.trim();
          if (!trimmed) return;
          const msg = JSON.parse(trimmed);
          if (!msg || typeof msg !== 'object') return;
          if (msg.phase === 'progress') {
            if (typeof msg.downloaded === 'number') job.downloaded = msg.downloaded;
            if (typeof msg.total === 'number') job.total = msg.total;
          } else if (msg.phase === 'done' || (msg.ok === true && msg.pk3)) {
            finalResult = msg;
          } else if (msg.phase === 'error' || msg.ok === false) {
            throw new Error(msg.error || `HTTP ${msg.status || 502}`);
          }
        };

        if (resp.body && typeof resp.body.getReader === 'function') {
          const reader = resp.body.getReader();
          const decoder = new TextDecoder('utf-8');
          let buf = '';
          while (true) {
            const { value, done } = await reader.read();
            if (value) {
              buf += decoder.decode(value, { stream: !done });
              let nlIdx = buf.indexOf('\n');
              while (nlIdx !== -1) {
                const line = buf.slice(0, nlIdx);
                buf = buf.slice(nlIdx + 1);
                handleLine(line);
                nlIdx = buf.indexOf('\n');
              }
            }
            if (done) break;
          }
          if (buf.trim()) handleLine(buf);
        } else {
          const fullText = await resp.text();
          for (const line of fullText.split('\n')) {
            handleLine(line);
          }
        }

        if (!finalResult || !finalResult.ok || !finalResult.pk3 || !finalResult.pk3.name) {
          throw new Error('Incomplete download response');
        }

        const p = finalResult.pk3;
        if (!window.__jkPk3Manifest) window.__jkPk3Manifest = { pk3s: [], demos: [] };
        if (Array.isArray(window.__jkPk3Manifest.pk3s)) {
          const nameL = p.name.toLowerCase();
          const idx = window.__jkPk3Manifest.pk3s.findIndex(
            (x) => x && x.name && x.name.toLowerCase() === nameL
          );
          if (idx >= 0) window.__jkPk3Manifest.pk3s[idx] = p;
          else window.__jkPk3Manifest.pk3s.push(p);
        }

        // Prefetch the PK3 Central Directory asynchronously so WasmPK3 mounts with zero sync XHR stall
        const pSize = Number(p.size || 0);
        const cdOffRaw = Number(p.cd_offset || 0);
        let tailOff = cdOffRaw;
        if (pSize - tailOff < 2048) {
          tailOff = pSize > 2048 ? pSize - 2048 : 0;
        }
        if (pSize > 0 && tailOff < pSize) {
          try {
            const cdResp = await fetch('/base/' + encodeURIComponent(p.name), {
              headers: { Range: `bytes=${tailOff}-${pSize - 1}` },
              credentials: 'same-origin',
              signal,
            });
            if (cdResp.ok) {
              const cdBytes = new Uint8Array(await cdResp.arrayBuffer());
              if (cdBytes.length > 0) {
                const cdKey = makeCdKey(p.name, tailOff, pSize - 1);
                memCdCache.set(cdKey, cdBytes);
                storeChunkInIDB(cdKey, cdBytes);
              }
            }
          } catch (_) {}
        }

        const base = p.basename || p.name.replace(/[.](?:dis_)?pk_?3?.*$/i, '').toLowerCase();
        const sum = typeof p.checksum === 'number' ? p.checksum | 0 : 0;
        const mapsStr = Array.isArray(p.maps) ? p.maps.join(',') : p.maps || '';
        const line = `${p.name}|${base}|${sum}|${pSize}|${p.cd_offset}|${p.cd_size}|0|${mapsStr}`;

        if ((!signal || !signal.aborted) && window.__jkVChatJobs[jobId] === job) {
          job.downloaded = pSize;
          job.total = pSize;
          job.manifestLine = line;
          job.status = 'done';
          appendConsole(`[VChat] Ready: ${p.name}${finalResult.cached ? ' (cached)' : ''}`);
        }
      } catch (err) {
        if ((!signal || !signal.aborted) && window.__jkVChatJobs[jobId] === job) {
          job.error = String(err && err.message ? err.message : err);
          job.status = 'error';
          appendConsole(`[VChat] Failed to fetch ${pk3Name}: ${job.error}`);
        }
      } finally {
        vchatJobControllers.delete(jobId);
      }
    })();

    return true;
  };

  // =========================================================================
  // 3. SDL2 Input Gating (allow typing in modals/inputs without game capture)
  // =========================================================================
  let interceptingSDL = false;
  const origWinAddEventListener = window.addEventListener;
  const origDocAddEventListener = document.addEventListener;
  const origCanvasAddEventListener = HTMLCanvasElement.prototype.addEventListener;

  function isEditableElement(el) {
    if (!el || typeof el !== 'object') return false;
    const tag = (el.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el.isContentEditable;
  }

  function isModalOrConsoleOpen() {
    const dlg = document.getElementById('connect-dialog');
    if (dlg && dlg.open) return true;
    const calDlg = document.getElementById('deaccel-cal-dialog');
    if (calDlg && calDlg.open) return true;
    const consolePanel = document.getElementById('console-panel');
    if (consolePanel && consolePanel.matches(':popover-open')) return true;
    return false;
  }

  function syncGameplayKeysOnly(activeLiveHint) {
    if (!state.engineReady || state.uiMenuOpen || isModalOrConsoleOpen() || activeLiveHint === false) {
      state.keyboard.gameplayKeysOnly = false;
      return false;
    }
    const mod = window.Module;
    if (!mod || typeof mod._JK_IsPointerLockWanted !== 'function') {
      state.keyboard.gameplayKeysOnly = false;
      return false;
    }
    const wanted = mod._JK_IsPointerLockWanted() === 1;
    state.keyboard.gameplayKeysOnly = wanted;
    return wanted;
  }

  function shouldBlockSDLInput(ev) {
    if (!ev) return false;
    const type = ev.type || '';
    if (isModalOrConsoleOpen()) {
      return true;
    }
    if (type === 'touchstart' || type === 'touchmove' || type === 'touchend' || type === 'touchcancel') {
      if (state.mobileMode || state.uiMenuOpen) {
        return true;
      }
    }
    if (type === 'keydown' || type === 'keyup' || type === 'keypress') {
      if (isEditableElement(ev.target) || isEditableElement(document.activeElement)) {
        return true;
      }
      if (!state.pointerLocked && ev.code === 'Escape') {
        return true;
      }
    }
    if (type === 'wheel' || type === 'mousewheel') {
      if (!state.pointerLocked && !state.uiMenuOpen) {
        return true;
      }
    } else if (type === 'mousedown' || type === 'mouseup' || type === 'mousemove') {
      if (!state.pointerLocked) {
        return true;
      }
    }
    return false;
  }

  function isEngineTextInputActive() {
    if (!state.engineReady || isModalOrConsoleOpen()) return false;
    const st = getLiveStatus();
    // KEYCATCH_CONSOLE (1) | KEYCATCH_UI (2) | KEYCATCH_MESSAGE (4) | KEYCATCH_CGAME (8),
    // or CA_DISCONNECTED (state === 1) where CL_CharEvent routes directly to g_consoleField.
    return Boolean(st && ((st.keyCatcher & 0x0f) || st.state === 1));
  }

  function sanitizeEnginePasteText(raw) {
    if (typeof raw !== 'string' || !raw) return '';
    // Strip leading/trailing line breaks (e.g. passwords copied from terminal/managers)
    // and collapse internal newlines/tabs into single spaces for JKA's 1-line edit fields.
    const normalized = raw.replace(/^[\r\n]+|[\r\n]+$/g, '').replace(/[\r\n\t]+/g, ' ');
    let out = '';
    for (let i = 0; i < normalized.length && out.length < 255; i++) {
      const code = normalized.charCodeAt(i);
      if (code >= 32 && code <= 255 && code !== 127) {
        out += normalized[i];
      }
    }
    return out;
  }

  function injectTextIntoEngine(rawText) {
    const listener = state.keyboard.sdlKeypressListener;
    if (!listener || !isEngineTextInputActive()) return 0;
    const clean = sanitizeEnginePasteText(rawText);
    if (!clean) return 0;
    const target = state.keyboard.sdlKeypressTarget || window;
    const CHUNK_SIZE = 64;
    const sendRange = (startIdx) => {
      if (!state.keyboard.sdlKeypressListener || !isEngineTextInputActive()) return;
      const endIdx = Math.min(clean.length, startIdx + CHUNK_SIZE);
      const now = performance.now();
      for (let i = startIdx; i < endIdx; i++) {
        const ch = clean[i];
        const code = clean.charCodeAt(i);
        listener.call(target, {
          type: 'keypress',
          timeStamp: now,
          location: 0,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          metaKey: false,
          repeat: false,
          charCode: code,
          keyCode: code,
          which: code,
          key: ch,
          code: '',
          char: ch,
          locale: '',
          preventDefault() {},
        });
      }
      if (endIdx < clean.length) {
        requestAnimationFrame(() => sendRange(endIdx));
      }
    };
    sendRange(0);
    return clean.length;
  }

  function isPasteShortcutEvent(ev) {
    if (!ev) return false;
    const code = ev.code || '';
    const key = typeof ev.key === 'string' ? ev.key.toLowerCase() : '';
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && (code === 'KeyV' || key === 'v')) {
      return true;
    }
    if (ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey && (code === 'Insert' || key === 'insert')) {
      return true;
    }
    return false;
  }

  function wrapEventTargetAdd(origFn, isCanvasProto = false) {
    return function (type, listener, options) {
      if (isCanvasProto && (!this || this.id !== 'canvas')) {
        return origFn.call(this, type, listener, options);
      }
      if (interceptingSDL && typeof listener === 'function' && type === 'mousemove') {
        // Bypass Emscripten SDL2's mousemove handler completely: it triggers 2x
        // getBoundingClientRect() layout reflows per event and truncates fractional
        // movementX/Y to int32 (HEAP32). Our direct mousemove float accumulator
        // feeds Wasm cleanly with zero reflows and full precision.
        return;
      }
      if (interceptingSDL && typeof listener === 'function' && type === 'wheel') {
        // Emscripten SDL2 divides DOM_DELTA_PIXEL by 100, which forces macOS notched
        // wheels (deltaY = 4..25px per click) to take 4+ clicks for a single step.
        // Normalize discrete wheel clicks to trigger immediately on the 1st notch
        // while still thresholding continuous 60-120Hz trackpad/inertial streams.
        const wrappedWheel = function (ev) {
          if (shouldBlockSDLInput(ev)) {
            return;
          }
          if (typeof ev.preventDefault === 'function') {
            ev.preventDefault();
          }
          const rawDy = Number(ev.deltaY);
          if (!Number.isFinite(rawDy) || rawDy === 0) {
            return;
          }
          const mode = ev.deltaMode | 0;
          const px = mode === 1 ? rawDy * 33.33 : mode === 2 ? rawDy * 100 : rawDy;
          const sign = px > 0 ? 1 : -1;
          const now = performance.now();
          const dt = now - state.wheel.lastEventMs;
          let trigger = false;
          if (sign !== state.wheel.lastSign || dt >= 45) {
            trigger = true;
            state.wheel.accum = 0;
          } else {
            state.wheel.accum += Math.abs(px);
            if (state.wheel.accum >= 40) {
              trigger = true;
              state.wheel.accum = 0;
            }
          }
          state.wheel.lastEventMs = now;
          state.wheel.lastSign = sign;
          if (!trigger) {
            return;
          }
          state.wheel.triggeredCount++;
          const synth = {
            type: 'wheel',
            timeStamp: ev.timeStamp || now,
            screenX: ev.screenX || 0,
            screenY: ev.screenY || 0,
            clientX: ev.clientX || 0,
            clientY: ev.clientY || 0,
            pageX: ev.pageX || 0,
            pageY: ev.pageY || 0,
            ctrlKey: Boolean(ev.ctrlKey),
            shiftKey: Boolean(ev.shiftKey),
            altKey: Boolean(ev.altKey),
            metaKey: Boolean(ev.metaKey),
            button: ev.button || 0,
            buttons: ev.buttons || 0,
            movementX: 0,
            movementY: 0,
            deltaX: 0,
            deltaY: sign * 100,
            deltaZ: 0,
            deltaMode: 0,
            preventDefault() {
              try {
                ev.preventDefault();
              } catch (_) {}
            },
          };
          return listener.call(this, synth);
        };
        const capture = Boolean(typeof options === 'boolean' ? options : options && options.capture);
        return origFn.call(this, type, wrappedWheel, { capture, passive: false });
      }
      if (
        interceptingSDL &&
        typeof listener === 'function' &&
        (type === 'keydown' ||
          type === 'keyup' ||
          type === 'keypress' ||
          type === 'mousedown' ||
          type === 'mouseup' ||
          type === 'mousewheel' ||
          type === 'touchstart' ||
          type === 'touchmove' ||
          type === 'touchend' ||
          type === 'touchcancel')
      ) {
        if (type === 'keypress') {
          state.keyboard.sdlKeypressListener = listener;
          state.keyboard.sdlKeypressTarget = this;
        }
        const wrapped = function (ev) {
          if (shouldBlockSDLInput(ev)) {
            return;
          }
          if (type === 'keydown') {
            const k = ev.code || '';
            const inGameplay =
              state.pointerLocked &&
              state.keyboard.gameplayKeysOnly &&
              !state.uiMenuOpen &&
              !isModalOrConsoleOpen();
            if (!inGameplay && isPasteShortcutEvent(ev) && !isEditableElement(ev.target) && isEngineTextInputActive()) {
              // Let the browser's native 'paste' event fire without SDL2 calling preventDefault(),
              // and prevent SDL2 from typing a stray 'v' on macOS Cmd+V or calling empty SDL_GetClipboardText().
              state.keyboard.swallowedPasteCode = k;
              if (!ev.repeat) {
                const shortcutTs = performance.now();
                setTimeout(() => {
                  if (state.keyboard.lastPasteEventMs >= shortcutTs - 5) return;
                  if (!isEngineTextInputActive()) return;
                  if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
                    navigator.clipboard
                      .readText()
                      .then((txt) => {
                        if (txt && state.keyboard.lastPasteEventMs < shortcutTs - 5) {
                          injectTextIntoEngine(txt);
                        }
                      })
                      .catch(() => {});
                  }
                }, 40);
              }
              return;
            }
            if (inGameplay) {
              // Strictly in gameplay (keyCatcher == 0): drop OS key repeats in JS
              // with zero Wasm re-entry while calling preventDefault() to suppress
              // macOS Press-and-Hold and browser shortcuts on both NewMod & vanilla builds.
              if (ev.repeat) {
                ev.preventDefault();
                state.keyboard.repeatDropped++;
                return;
              }
              // Keys that can open in-game console, chat, or UI immediately clear
              // the cached gameplay-only flag until the next rAF re-verifies keyCatcher == 0.
              if (k === 'Backquote' || k === 'Escape' || k === 'KeyT' || k === 'KeyY' || k === 'Enter') {
                state.keyboard.gameplayKeysOnly = false;
              }
              // Suppress macOS Press-and-Hold / browser defaults on gameplay keys
              // (including Space/WASD) without affecting console or chat text entry.
              if (k !== 'Backquote' && k !== 'Escape') {
                ev.preventDefault();
              }
            } else if (state.pointerLocked) {
              // Console/chat/UI is active (keyCatcher != 0): never preventDefault() on
              // Space or printable keys so browsers still fire keypress -> SDL_TEXTINPUT -> SE_CHAR.
              if (
                k === 'Tab' ||
                k.startsWith('Arrow') ||
                /^F([1-9]|1[0-2])$/.test(k)
              ) {
                ev.preventDefault();
              }
            }
          } else if (type === 'keyup' && state.keyboard.swallowedPasteCode && ev.code === state.keyboard.swallowedPasteCode) {
            state.keyboard.swallowedPasteCode = '';
            return;
          } else if (state.pointerLocked && type === 'keyup' && ev.code === 'Space') {
            // Prevent Space keyup from activating any focused button without affecting keypress.
            ev.preventDefault();
          }
          return listener.apply(this, arguments);
        };
        return origFn.call(this, type, wrapped, options);
      }
      return origFn.call(this, type, listener, options);
    };
  }

  window.addEventListener = wrapEventTargetAdd(origWinAddEventListener);
  document.addEventListener = wrapEventTargetAdd(origDocAddEventListener);
  HTMLCanvasElement.prototype.addEventListener = wrapEventTargetAdd(origCanvasAddEventListener, true);

  origWinAddEventListener.call(window, 'paste', (ev) => {
    if (
      !state.engineReady ||
      isModalOrConsoleOpen() ||
      isEditableElement(ev.target) ||
      isEditableElement(document.activeElement)
    ) {
      return;
    }
    if (!isEngineTextInputActive()) {
      return;
    }
    const text = ev.clipboardData ? ev.clipboardData.getData('text/plain') : '';
    if (!text) return;
    state.keyboard.lastPasteEventMs = performance.now();
    ev.preventDefault();
    injectTextIntoEngine(text);
  });

  function detectMacPlatform() {
    try {
      if (navigator.userAgentData && typeof navigator.userAgentData.platform === 'string') {
        return /mac/i.test(navigator.userAgentData.platform);
      }
    } catch (_) {}
    const plat = navigator.platform || navigator.userAgent || '';
    return /Mac/i.test(plat) && !/iPhone|iPad|iPod/i.test(plat);
  }

  // Exact macOS mouse pointer acceleration curves from Apple's open-source IOHIDFamily
  // (IOHIDEventDriverSafeBoot.plist HIDAccelCurves + IOHIDParametricAcceleration).
  // All 10 entries correspond 1:1 to the 10 Tracking Speed notches in macOS System Settings -> Mouse.
  const APPLE_CURSOR_SCALE = 96.0 / 67.0;
  const APPLE_HID_ACCEL_RAW = [
    // [index16, gLin16, gPar16, gCub16, tLin16, tRoot16, label]
    [0,      65536, 0,      0,     524288, 0,       '0.0'],
    [8192,   60293, 26214,  5243,  537395, 1245184, '0.125'],
    [32768,  60948, 36045,  6554,  543949, 1179648, '0.5'],
    [45056,  61604, 46531,  7864,  550502, 1114112, '0.6875'],
    [57344,  62259, 57672,  9830,  557056, 1048576, '0.875'],
    [65536,  62915, 69468,  11796, 563610, 983040,  '1.0'],
    [98304,  63570, 81920,  14418, 570163, 917504,  '1.5'],
    [131072, 64225, 95027,  17695, 576717, 851968,  '2.0'],
    [163840, 64881, 108790, 21627, 583270, 786432,  '2.5'],
    [196608, 65536, 123208, 26214, 589824, 786432,  '3.0'],
  ];

  const APPLE_ACCEL_MODELS = APPLE_HID_ACCEL_RAW.map((row, idx) => {
    const scale = row[0] / 65536;
    const g1 = row[1] / 65536;
    const g2 = row[2] / 65536;
    const g3 = row[3] / 65536;
    const tLin = row[4] / 65536;
    const tRoot = row[5] / 65536;
    const g2_2 = g2 * g2;
    const g3_3 = g3 * g3 * g3;
    const y0 = g1 * tLin + g2_2 * tLin * tLin + g3_3 * tLin * tLin * tLin;
    const m0 = g1 + 2 * tLin * g2_2 + 3 * tLin * tLin * g3_3;
    const b0 = y0 - m0 * tLin;
    const y1 = tRoot > 0 ? m0 * tRoot + b0 : Infinity;
    const m1 = tRoot > 0 ? 2 * y1 * m0 : 0;
    const b1 = tRoot > 0 ? y1 * y1 - m1 * tRoot : 0;
    return {
      notch: idx + 1,
      scale,
      label: row[6],
      isLinear: g2_2 === 0 && g3_3 === 0,
      g1,
      g2_2,
      g3_3,
      tLin,
      tRoot,
      y0,
      m0,
      b0,
      y1,
      m1,
      b1,
    };
  });

  function clampMacTrackingNotch(n) {
    const v = Math.round(Number(n));
    return Number.isFinite(v) ? Math.max(1, Math.min(10, v)) : 6;
  }

  function clampMacRateHz(hz) {
    const v = Number(hz);
    return Number.isFinite(v) ? Math.max(50, Math.min(2000, v)) : 125;
  }

  function getAppleAccelModel(notch) {
    return APPLE_ACCEL_MODELS[clampMacTrackingNotch(notch) - 1];
  }

  function formatMacNotchLabel(notch) {
    const m = getAppleAccelModel(notch);
    return `${m.notch}/10 (${m.label})`;
  }

  // Forward evaluation F(u) of Apple's IOHIDParametricAcceleration (before kCursorScale)
  function appleAccelForward(u, notch) {
    if (!Number.isFinite(u) || u <= 0) return 0;
    const m = getAppleAccelModel(notch);
    if (m.isLinear) return m.g1 * u;
    if (u <= m.tLin) {
      return m.g1 * u + m.g2_2 * u * u + m.g3_3 * u * u * u;
    }
    if (u <= m.tRoot || m.tRoot === 0) {
      return m.m0 * u + m.b0;
    }
    return Math.sqrt(Math.max(0, m.m1 * u + m.b1));
  }

  // Exact inverse F^-1(w) of Apple's IOHIDParametricAcceleration (~1e-16 accuracy across all speeds)
  function appleAccelInverse(w, notch) {
    if (!Number.isFinite(w) || w <= 0) return 0;
    const m = getAppleAccelModel(notch);
    if (m.isLinear) return w / m.g1;
    if (w <= m.y0) {
      // Strictly convex cubic g1*u + g2^2*u^2 + g3^3*u^3 = w; 8 Newton steps hit float64 precision
      let u = Math.min(m.tLin, w / m.g1);
      for (let i = 0; i < 8; i++) {
        const u2 = u * u;
        const f = m.g1 * u + m.g2_2 * u2 + m.g3_3 * u2 * u - w;
        const df = m.g1 + 2 * m.g2_2 * u + 3 * m.g3_3 * u2;
        u -= f / df;
        if (u < 0) u = 0;
        else if (u > m.tLin) u = m.tLin;
      }
      return u;
    }
    if (w <= m.y1 || m.tRoot === 0) {
      return (w - m.b0) / m.m0;
    }
    return (w * w - m.b1) / m.m1;
  }

  // Invert macOS accelerated output speed vOut (browser px/ms) back to proportional raw speed.
  // Physical mouse DPI cancels out completely in IOHIDPointerAccelerator; only Tracking Speed
  // notch (1..10) and effective HID report rate (Hz) enter w = vOut * (67/96) * (1000/rateHz).
  // Normalized at 1.0 px/ms so changing notch or report rate preserves mid-speed sensitivity.
  function invertMacAccelSpeed(vOut, trackingNotch, effectiveRateHz) {
    if (!Number.isFinite(vOut) || vOut <= 0) return 0;
    const m = getAppleAccelModel(trackingNotch);
    if (m.isLinear) return vOut;
    const rate = clampMacRateHz(effectiveRateHz);
    const wPerV = (1000.0 / rate) / APPLE_CURSOR_SCALE;
    const w = vOut * wPerV;
    const u = appleAccelInverse(w, m.notch);
    const wRef = wPerV; // vRef = 1.0 px/ms
    const uRef = appleAccelInverse(wRef, m.notch);
    const normRatio = wRef > 1e-9 ? uRef / wRef : 1.0;
    return normRatio > 1e-9 ? (u / normRatio) / wPerV : vOut;
  }

  function buildDeaccelVelocityStream(events) {
    let lastTs = 0;
    let lastDx = 0;
    let lastDy = 0;
    let emaV = 0;
    let frameMs = 16.67;
    const out = [];
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!ev || !Number.isFinite(ev.dx) || !Number.isFinite(ev.dy)) continue;
      const dist = Math.hypot(ev.dx, ev.dy);
      if (dist <= 0) continue;
      const ts = typeof ev.ts === 'number' && Number.isFinite(ev.ts) && ev.ts > 0 ? ev.ts : lastTs + frameMs;
      const rawDt = lastTs > 0 ? ts - lastTs : frameMs;
      lastTs = ts;
      if (rawDt >= 4 && rawDt <= 24) {
        frameMs = frameMs * 0.9 + rawDt * 0.1;
      }
      const isFresh = rawDt > 60 || rawDt <= 0;
      const dt = isFresh ? frameMs : Math.max(Math.min(4.0, frameMs * 0.5), Math.min(45.0, rawDt));
      const instV = dist / dt;
      const rev = ev.dx * lastDx + ev.dy * lastDy < 0;
      lastDx = ev.dx;
      lastDy = ev.dy;
      const jumped = emaV > 0 && (instV > emaV * 1.6 || instV < emaV * 0.55);
      const vOut =
        isFresh || rev || jumped || emaV <= 0
          ? instV
          : emaV + (1.0 - Math.exp(-dt / 8.0)) * (instV - emaV);
      emaV = vOut;
      out.push({ dx: ev.dx, dy: ev.dy, vOut });
    }
    return out;
  }

  function evalDeaccelNetDistance(stream, trackingNotch, effectiveRateHz) {
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < stream.length; i++) {
      const pt = stream[i];
      const vRaw = invertMacAccelSpeed(pt.vOut, trackingNotch, effectiveRateHz);
      const scale = pt.vOut > 1e-6 ? vRaw / pt.vOut : 1.0;
      sx += pt.dx * scale;
      sy += pt.dy * scale;
    }
    return Math.hypot(sx, sy);
  }

  function fitEffectiveRateForNotch(orderedStreams, notch) {
    const [sSlow, sMed, sFast] = orderedStreams;
    const score = (r) => {
      const d1 = evalDeaccelNetDistance(sSlow.stream, notch, r);
      const d2 = evalDeaccelNetDistance(sMed.stream, notch, r);
      const d3 = evalDeaccelNetDistance(sFast.stream, notch, r);
      if (d1 <= 1e-3 || d2 <= 1e-3 || d3 <= 1e-3) return 1e9;
      const e1 = Math.log(d3 / d1);
      const e2 = Math.log(d2 / d1);
      const e3 = Math.log(d3 / d2);
      return e1 * e1 + e2 * e2 + e3 * e3;
    };

    // 1D log-spaced search over effective report rate [50..2000 Hz], then local refinement
    let bestR = 125;
    let bestErr = score(bestR);
    const minR = 50;
    const maxR = 2000;
    const logSpan = Math.log(maxR / minR);
    for (let i = 0; i <= 200; i++) {
      const r = minR * Math.exp((logSpan * i) / 200);
      const err = score(r);
      if (err < bestErr) {
        bestErr = err;
        bestR = r;
      }
    }
    const lo = Math.max(minR, bestR * 0.85);
    const hi = Math.min(maxR, bestR * 1.15);
    for (let i = 0; i <= 60; i++) {
      const r = lo + ((hi - lo) * i) / 60;
      const err = score(r);
      if (err < bestErr) {
        bestErr = err;
        bestR = r;
      }
    }
    const snappedR = clampMacRateHz(Math.round(bestR / 5) * 5);
    const fitSlow = evalDeaccelNetDistance(sSlow.stream, notch, snappedR);
    const fitMed = evalDeaccelNetDistance(sMed.stream, notch, snappedR);
    const fitFast = evalDeaccelNetDistance(sFast.stream, notch, snappedR);
    const afterRatio = fitFast / Math.max(1e-3, fitSlow);
    const afterSpreadPct =
      (Math.max(fitSlow, fitMed, fitFast) / Math.max(1e-3, Math.min(fitSlow, fitMed, fitFast)) - 1) * 100;
    return {
      rateHz: snappedR,
      exactRateHz: bestR,
      err: bestErr,
      afterRatio,
      afterSpreadPct,
      fitDists: [fitSlow, fitMed, fitFast],
    };
  }

  function fitMacDeaccelFromSwipes(rawSwipes, trackingNotch) {
    const notch = clampMacTrackingNotch(
      trackingNotch !== undefined ? trackingNotch : state.macDeaccel.trackingNotch
    );
    const streams = (rawSwipes || []).map((evs) => {
      const st = buildDeaccelVelocityStream(evs || []);
      let sumV = 0;
      let sumW = 0;
      for (const pt of st) {
        const w = Math.hypot(pt.dx, pt.dy);
        sumV += pt.vOut * w;
        sumW += w;
      }
      const weightedV = sumW > 0 ? sumV / sumW : 0;
      return { stream: st, weightedV, rawDist: evalDeaccelNetDistance(st, 1, 125) };
    });

    if (streams.length < 3 || streams.some((x) => x.stream.length < 2 || x.rawDist < 10)) {
      return { ok: false, error: 'Not enough movement captured in one or more swipes.' };
    }

    // Order by actual measured speed so swipe order mistakes don't break fitting
    streams.sort((a, b) => a.weightedV - b.weightedV);
    const [sSlow, sMed, sFast] = streams;
    if (sFast.weightedV < sSlow.weightedV * 1.45) {
      return {
        ok: false,
        error: `Slow (${sSlow.weightedV.toFixed(2)} px/ms) and fast (${sFast.weightedV.toFixed(2)} px/ms) speeds were too similar—try a slower 1st swipe and quicker 3rd flick.`,
      };
    }

    const beforeRatio = sFast.rawDist / Math.max(1e-3, sSlow.rawDist);
    const rawSpreadPct =
      (Math.max(sSlow.rawDist, sMed.rawDist, sFast.rawDist) /
        Math.max(1e-3, Math.min(sSlow.rawDist, sMed.rawDist, sFast.rawDist)) - 1) * 100;
    if (beforeRatio <= 1.08 && rawSpreadPct <= 10) {
      return {
        ok: true,
        enabled: false,
        trackingNotch: notch,
        effectiveRateHz: state.macDeaccel.effectiveRateHz,
        beforeRatio,
        afterRatio: beforeRatio,
        afterSpreadPct: rawSpreadPct,
        rawDists: [sSlow.rawDist, sMed.rawDist, sFast.rawDist],
        fitDists: [sSlow.rawDist, sMed.rawDist, sFast.rawDist],
        speeds: [sSlow.weightedV, sMed.weightedV, sFast.weightedV],
        suggestedNotch: null,
      };
    }

    if (getAppleAccelModel(notch).isLinear) {
      return {
        ok: false,
        error: 'Tracking Speed notch 1 (0.0) is linear in macOS—set the Tracking Speed slider (2–10) to match System Settings → Mouse, then retry.',
      };
    }

    const chosen = fitEffectiveRateForNotch(streams, notch);

    // Non-intrusively check if a different Tracking Speed notch fits significantly tighter
    let suggestedNotch = null;
    if (chosen.afterSpreadPct > 4.0) {
      let bestAlt = null;
      for (let alt = 2; alt <= 10; alt++) {
        if (alt === notch) continue;
        const cand = fitEffectiveRateForNotch(streams, alt);
        if (!bestAlt || cand.afterSpreadPct < bestAlt.spreadPct) {
          bestAlt = { notch: alt, rateHz: cand.rateHz, spreadPct: cand.afterSpreadPct };
        }
      }
      if (bestAlt && bestAlt.spreadPct + 3.0 < chosen.afterSpreadPct) {
        suggestedNotch = bestAlt;
      }
    }

    return {
      ok: true,
      enabled: true,
      trackingNotch: notch,
      effectiveRateHz: chosen.rateHz,
      beforeRatio,
      afterRatio: chosen.afterRatio,
      afterSpreadPct: chosen.afterSpreadPct,
      rawDists: [sSlow.rawDist, sMed.rawDist, sFast.rawDist],
      fitDists: chosen.fitDists,
      speeds: [sSlow.weightedV, sMed.weightedV, sFast.weightedV],
      suggestedNotch,
    };
  }

  function applyMacDeaccel(dx, dy, ts) {
    const cfg = state.macDeaccel;
    if (!cfg.enabled || state.pointerLockUnadjusted || getAppleAccelModel(cfg.trackingNotch).isLinear) {
      return { dx, dy };
    }
    const now = typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? ts : performance.now();
    const rawDt = cfg.lastTs > 0 ? now - cfg.lastTs : cfg.frameMs;
    cfg.lastTs = now;

    // Auto-adapt to 60Hz / 120Hz ProMotion / 144Hz+ mousemove cadence
    if (rawDt >= 4 && rawDt <= 24) {
      cfg.frameMs = cfg.frameMs * 0.9 + rawDt * 0.1;
    }
    const isFreshStart = rawDt > 60 || rawDt <= 0;
    const dt = isFreshStart
      ? cfg.frameMs
      : Math.max(Math.min(4.0, cfg.frameMs * 0.5), Math.min(45.0, rawDt));

    const dist = Math.hypot(dx, dy);
    const instV = dist / dt; // output px/ms

    // Reset velocity EMA on fresh motion, >90deg direction reversal, or sudden flick step
    const reversed = dx * cfg.lastDx + dy * cfg.lastDy < 0;
    cfg.lastDx = dx;
    cfg.lastDy = dy;
    const jumped = cfg.emaV > 0 && (instV > cfg.emaV * 1.6 || instV < cfg.emaV * 0.55);

    let vOut;
    if (isFreshStart || reversed || jumped || cfg.emaV <= 0) {
      vOut = instV;
    } else {
      const alpha = 1.0 - Math.exp(-dt / 8.0);
      vOut = cfg.emaV + alpha * (instV - cfg.emaV);
    }
    cfg.emaV = vOut;

    const vRaw = invertMacAccelSpeed(vOut, cfg.trackingNotch, cfg.effectiveRateHz);
    const scale = vOut > 1e-6 ? vRaw / vOut : 1.0;
    return { dx: dx * scale, dy: dy * scale };
  }

  // Direct zero-reflow, full-precision floating-point desktop mouse capture
  function recordDesktopMouseDelta(dx, dy, isRaw, ts) {
    if (!state.pointerLocked || state.mobileMode || state.uiMenuOpen || isModalOrConsoleOpen()) {
      return;
    }
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) {
      return;
    }
    // Suppress Chromium's occasional pointer-lock entry coordinate jump spike
    if (performance.now() - state.pointerLockAtMs < 120 && (Math.abs(dx) > 250 || Math.abs(dy) > 250)) {
      return;
    }
    // Feed event deltas at 1:1 without multiplying by devicePixelRatio, optionally
    // applying the monotonic inverse of macOS's pointer acceleration curve.
    const adj = applyMacDeaccel(dx, dy, ts);
    state.desktopMouse.dx += adj.dx;
    state.desktopMouse.dy += adj.dy;
    state.desktopMouse.events++;
    if (isRaw) state.desktopMouse.rawEvents++;
  }

  window.__jkTakeDesktopMouse = function () {
    const dx = state.desktopMouse.dx;
    const dy = state.desktopMouse.dy;
    if (dx === 0 && dy === 0) return null;
    state.desktopMouse.dx = 0;
    state.desktopMouse.dy = 0;
    return { dx, dy };
  };

  // Use direct zero-reflow `mousemove` rather than `pointerrawupdate`:
  // Blink exposes MouseEvent/PointerEvent `movementX`/`movementY` as integers, so
  // uncoalesced `pointerrawupdate` events can truncate slow sub-pixel macOS drags
  // (< 1.0 per raw HID packet) to 0 on every packet, whereas `mousemove` coalesces
  // sub-pixel deltas across the frame before integer rounding with zero extra frame latency.
  origDocAddEventListener.call(
    document,
    'mousemove',
    (ev) => {
      if (!state.pointerLocked) return;
      recordDesktopMouseDelta(ev.movementX, ev.movementY, false, ev.timeStamp);
    },
    { passive: true }
  );

  // =========================================================================
  // 4. Safe Wasm Helpers (read HEAPU8 fresh after malloc/memory growth)
  // =========================================================================
  function callWasm(fnName, returnType, argTypes, args) {
    const mod = window.Module;
    if (!mod || typeof mod.ccall !== 'function') return null;
    if (mod.Asyncify && mod.Asyncify.state !== 0) return null;
    try {
      return mod.ccall(fnName, returnType, argTypes, args);
    } catch (e) {
      console.warn('[OpenJK] callWasm failed:', fnName, e);
      return null;
    }
  }

  function execCommand(cmd) {
    if (!cmd) return;
    const cleanCmd = String(cmd).trim().replace(/^[\\/]+/, '').trim();
    if (!cleanCmd) return;
    if (!state.engineReady) {
      state.pendingCommands.push(cleanCmd);
      return;
    }
    if (/\b(toggleconsole2?|messagemode\d?|togglemenu)\b/i.test(cleanCmd)) {
      state.keyboard.gameplayKeysOnly = false;
    }
    callWasm('JK_DemoExecCommand', 'number', ['string'], [cleanCmd]);
  }

  function pushPacketToWasm(ipTuple, port, bytes) {
    const mod = window.Module;
    if (!mod || !state.engineReady || !bytes || bytes.byteLength === 0) return false;
    if (typeof mod._malloc !== 'function' || typeof mod._JK_NetPushPacket !== 'function') return false;
    const len = bytes.byteLength;
    const ptr = mod._malloc(len);
    if (!ptr) return false;
    try {
      // Read HEAPU8 fresh after _malloc in case ALLOW_MEMORY_GROWTH resized the buffer
      mod.HEAPU8.set(bytes, ptr);
      const ok = mod._JK_NetPushPacket(
        ipTuple[0] & 0xff,
        ipTuple[1] & 0xff,
        ipTuple[2] & 0xff,
        ipTuple[3] & 0xff,
        port & 0xffff,
        ptr,
        len
      );
      if (ok) {
        onInboundPacketPushed(performance.now());
      }
      return Boolean(ok);
    } finally {
      mod._free(ptr);
    }
  }

  function getLiveStatus() {
    const raw = callWasm('JK_GetLiveStatusJSON', 'string', [], []);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        parsed.wtWorker = Boolean(state.net.usingWorker);
        return parsed;
      } catch (_) {}
    }
    return {
      state: 0,
      demoplaying: 0,
      servername: '',
      mapname: '',
      ping: -1,
      clientNum: -1,
      serverTime: 0,
      snapValid: 0,
      pure: 0,
      keyCatcher: 0,
      connectPacketCount: 0,
      serverMessage: '',
      errorMessage: '',
      frameCount: 0,
      wtWorker: Boolean(state.net.usingWorker),
    };
  }

  // =========================================================================
  // 5. WebTransport Networking Bridge
  // =========================================================================
  function decodeBase64Bytes(b64) {
    const clean = String(b64 || '').trim();
    if (!clean) return null;
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i) & 0xff;
    }
    return out;
  }

  function parseServerAddress(addrStr) {
    const trimmed = String(addrStr || '127.0.0.1:29070').trim();
    const parts = trimmed.split(':');
    const host = parts[0] || '127.0.0.1';
    const port = parts[1] ? parseInt(parts[1], 10) || 29070 : 29070;
    let ipTuple = [127, 0, 0, 1];
    if (host.toLowerCase() === 'localhost') {
      ipTuple = [127, 0, 0, 1];
    } else if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      ipTuple = host.split('.').map((n) => parseInt(n, 10) & 0xff);
    } else {
      // Synthetic RFC 2544 IPv4 registered with Wasm
      ipTuple = [198, 18, 0, 1];
      callWasm('JK_NetRegisterHost', 'number', ['string', 'number', 'number', 'number', 'number'], [
        host,
        ipTuple[0],
        ipTuple[1],
        ipTuple[2],
        ipTuple[3],
      ]);
      state.net.hostMap.set(ipTuple.join('.'), host);
    }
    return { host, port, ipTuple, canonical: `${host}:${port}` };
  }

  const WT_WORKER_URL = '/wt_worker.js?v=live-wt-5';
  const WT_FRAG_HEADER_LEN = 8;
  const WT_FRAG_MAX_PARTS = 16;
  const WT_FRAG_MAX_BYTES = 16384;
  const WT_FRAG_MAX_INFLIGHT = 16;
  const WT_FRAG_TTL_MS = 1000;

  function createDatagramFragReassembler() {
    const inflight = new Map();

    function evictStale(now, maxAllowed) {
      for (const [key, entry] of inflight) {
        if (now - entry.ts > WT_FRAG_TTL_MS) {
          inflight.delete(key);
        }
      }
      while (inflight.size > maxAllowed) {
        const oldestKey = inflight.keys().next().value;
        inflight.delete(oldestKey);
      }
    }

    return {
      clear() {
        inflight.clear();
      },
      feed(raw) {
        if (!raw || raw.byteLength === 0) return null;
        const u8 =
          raw instanceof Uint8Array
            ? raw
            : ArrayBuffer.isView(raw)
              ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
              : new Uint8Array(raw);
        if (
          u8.byteLength < WT_FRAG_HEADER_LEN ||
          u8[0] !== 0xfe ||
          u8[1] !== 0xff ||
          u8[2] !== 0xff ||
          u8[3] !== 0xff
        ) {
          return u8;
        }
        const msgId = (u8[4] << 8) | u8[5];
        const fragIdx = u8[6];
        const fragCount = u8[7];
        const payloadLen = u8.byteLength - WT_FRAG_HEADER_LEN;
        if (
          fragCount < 2 ||
          fragCount > WT_FRAG_MAX_PARTS ||
          fragIdx >= fragCount ||
          payloadLen <= 0
        ) {
          return null;
        }
        const now = performance.now();
        let entry = inflight.get(msgId);
        if (!entry || entry.fragCount !== fragCount || now - entry.ts > WT_FRAG_TTL_MS) {
          if (entry) {
            inflight.delete(msgId);
          }
          if (inflight.size >= WT_FRAG_MAX_INFLIGHT) {
            evictStale(now, WT_FRAG_MAX_INFLIGHT - 1);
          }
          entry = {
            fragCount,
            parts: new Array(fragCount),
            received: 0,
            totalBytes: 0,
            ts: now,
          };
          inflight.set(msgId, entry);
        }
        if (entry.parts[fragIdx] === undefined) {
          const chunk = u8.slice(WT_FRAG_HEADER_LEN);
          entry.parts[fragIdx] = chunk;
          entry.received++;
          entry.totalBytes += chunk.byteLength;
          if (entry.totalBytes > WT_FRAG_MAX_BYTES) {
            inflight.delete(msgId);
            return null;
          }
        }
        if (entry.received < entry.fragCount) {
          return null;
        }
        inflight.delete(msgId);
        const assembled = new Uint8Array(entry.totalBytes);
        let off = 0;
        for (let i = 0; i < entry.fragCount; i++) {
          const part = entry.parts[i];
          assembled.set(part, off);
          off += part.byteLength;
        }
        return assembled;
      },
    };
  }

  const mainFragReassembler = createDatagramFragReassembler();

  function appendWtFragParam(wtUrl) {
    try {
      const u = new URL(wtUrl);
      u.searchParams.set('frag', '1');
      return u.toString();
    } catch (_) {
      return wtUrl;
    }
  }
  const WT_CONNECT_TIMEOUT_MS = 12000;
  const WT_PROBE_TIMEOUT_MS = 8000;
  const WT_REDIAL_BACKOFF_MS = [80, 100, 150, 250, 400, 600, 800, 1000, 1250, 1500, 1500, 2000];
  const WT_REDIAL_CONNECT_TIMEOUT_MS = [1200, 1800, 3000];
  const WT_REDIAL_MAX_WINDOW_MS = 15000;

  function cancelTransportRedial() {
    state.net.redialGen++;
    state.net.redialing = false;
    if (state.net.redialTimer !== null) {
      clearTimeout(state.net.redialTimer);
      state.net.redialTimer = null;
    }
  }

  function getWasmConnState() {
    try {
      const mod = window.Module;
      if (!mod || typeof mod.ccall !== 'function' || !state.engineReady) return null;
      const raw = mod.ccall('JK_GetLiveStatusJSON', 'string', [], []);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed.state === 'number' ? parsed.state : null;
    } catch (_) {
      return null;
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

  function applyDatagramTuning(tr) {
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
    try {
      dg.outgoingMaxAge = 100;
    } catch (_) {}
    try {
      dg.incomingMaxAge = 100;
    } catch (_) {}
    return hwmApplied;
  }

  async function closeTransport() {
    state.net.manualClose = true;
    state.net.wasReady = false;
    cancelTransportRedial();
    stopBackgroundKeepalive();
    cancelSimSubTicks();
    simSched.activeLive = false;
    simSched.subdivisions = 1;
    simSched.rxPacketsSinceTick = 0;
    simSched.firstPendingRxTs = 0;
    const tr = state.net.transport;
    const worker = state.net.worker;
    const prevSid = state.net.workerSessionId;
    state.net.workerSessionId = prevSid + 1;
    state.net.transport = null;
    state.net.worker = null;
    state.net.usingWorker = false;
    state.net.hwmApplied = false;
    state.net.ready = false;
    state.net.connecting = false;
    state.net.writer = null;
    state.net.outboundQueue = [];
    mainFragReassembler.clear();
    if (worker) {
      try {
        worker.postMessage({ type: 'close', id: prevSid });
      } catch (_) {}
      try {
        worker.terminate();
      } catch (_) {}
    }
    if (tr) {
      try {
        tr.close();
      } catch (_) {}
    }
  }

  function sendPayloadOverTransport(bytes) {
    if (!bytes || bytes.byteLength === 0) return;
    if (!state.net.ready || (!state.net.usingWorker && !state.net.transport)) {
      if (state.net.redialing) {
        // Keep only the newest 2 outbound packets while re-dialing so the freshest
        // Wasm netchan packet immediately hits Server B as soon as tr.ready fires.
        if (state.net.outboundQueue.length >= 2) {
          state.net.outboundQueue.splice(0, state.net.outboundQueue.length - 1);
        }
        state.net.outboundQueue.push(bytes);
      } else if (state.net.connecting && state.net.outboundQueue.length < 64) {
        state.net.outboundQueue.push(bytes);
      }
      return;
    }
    if (state.net.usingWorker && state.net.worker) {
      const len = bytes.byteLength;
      const maxDgram = state.net.maxDatagramSize || 1150;
      if (len <= maxDgram) {
        state.net.packetsSent++;
        state.net.bytesSent += len;
      }
      const ab =
        bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? bytes.buffer
          : bytes.slice().buffer;
      try {
        state.net.worker.postMessage(
          { type: 'send', id: state.net.workerSessionId, buf: ab },
          [ab]
        );
      } catch (err) {
        state.net.lastError = String(err && err.message ? err.message : err);
      }
      return;
    }
    const tr = state.net.transport;
    const maxDgram = (tr.datagrams && tr.datagrams.maxDatagramSize) || state.net.maxDatagramSize || 1150;
    if (bytes.byteLength <= maxDgram && state.net.writer) {
      try {
        // Call writer.write synchronously so Chromium hands the datagram to the
        // network service immediately without waiting for extra async microtasks.
        state.net.packetsSent++;
        state.net.bytesSent += bytes.byteLength;
        const p = state.net.writer.write(bytes);
        if (p && typeof p.catch === 'function') {
          p.catch((err) => {
            state.net.lastError = String(err && err.message ? err.message : err);
          });
        }
      } catch (err) {
        state.net.lastError = String(err && err.message ? err.message : err);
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
        state.net.streamsSent++;
        state.net.bytesSent += bytes.byteLength;
      } catch (err) {
        state.net.lastError = String(err && err.message ? err.message : err);
      }
    })();
  }

  // Fractional-accumulator rAF-anchored sim/cgame sub-tick scheduler:
  // Keeps WebGL rendering strictly synced to display VSync (rAF) while firing
  // skip-render cgame/sim ticks at exact com_maxfps (e.g., true 125 Hz = 8.000 ms
  // on both 60 Hz [60 render + 65 skip-render] and 120 Hz [120 render + 5 skip-render]).
  const simSched = {
    timerId: null,
    mcGen: 0,
    mcCallback: null,
    lastRafOrigin: 0,
    lastTickTs: 0,
    nextRafTs: 0,
    stepDeadlineTs: 0,
    minGuardMs: 3,
    isVsyncLocked: true,
    curSkipCount: 0,
    nextStepIdx: 0,
    resumeScheduleFn: null,
    rafDtRing: [],
    rafDtIdx: 0,
    rafPeriodMs: 16.67,
    subdivisions: 1,
    targetMaxFps: 125,
    activeLive: false,
    tickDebt: 0,
    avgSkipMs: 0.4,
    ticksRun: 0,
    ticksSkipped: 0,
    ticksCpuCapped: 0,
    rxEarlyEnabled: true,
    rxEarlyPending: false,
    rxEarlyTicks: 0,
    rxPacketsSinceTick: 0,
    firstPendingRxTs: 0,
    rxDwellMs: 0,
    rxDwellSamples: 0,
  };

  let simImmediateChannel = null;
  if (typeof MessageChannel !== 'undefined') {
    simImmediateChannel = new MessageChannel();
    simImmediateChannel.port1.onmessage = (ev) => {
      if (ev.data !== simSched.mcGen) return;
      const fn = simSched.mcCallback;
      simSched.mcCallback = null;
      if (typeof fn === 'function') fn();
    };
  }

  function recordRxDwell(tickStartTs) {
    if (simSched.rxPacketsSinceTick > 0 && simSched.firstPendingRxTs > 0) {
      const dwell = Math.max(0, tickStartTs - simSched.firstPendingRxTs);
      simSched.rxDwellMs =
        simSched.rxDwellSamples === 0 ? dwell : simSched.rxDwellMs * 0.85 + dwell * 0.15;
      simSched.rxDwellSamples++;
    }
    simSched.rxPacketsSinceTick = 0;
    simSched.firstPendingRxTs = 0;
  }

  function cancelSimSubTicks() {
    simSched.mcGen++;
    simSched.mcCallback = null;
    simSched.rxEarlyPending = false;
    simSched.resumeScheduleFn = null;
    if (simSched.timerId !== null) {
      clearTimeout(simSched.timerId);
      simSched.timerId = null;
    }
  }

  function onInboundPacketPushed(pushTs) {
    if (simSched.rxPacketsSinceTick === 0) {
      simSched.firstPendingRxTs = pushTs;
    }
    simSched.rxPacketsSinceTick++;
    maybeScheduleEarlyRxTick(pushTs);
  }

  function maybeScheduleEarlyRxTick(pushTs) {
    if (
      !simSched.rxEarlyEnabled ||
      !simSched.activeLive ||
      document.hidden ||
      simSched.rxEarlyPending ||
      simSched.targetMaxFps <= 0
    ) {
      return;
    }
    const mod = window.Module;
    if (!mod || !state.engineReady || typeof mod._JK_RunSimTick !== 'function') {
      return;
    }
    if (mod.Asyncify && mod.Asyncify.state !== 0) {
      return;
    }
    const elapsed = pushTs - simSched.lastTickTs;
    const minElapsed = Math.max(3.0, simSched.minGuardMs + 0.2);
    if (elapsed < minElapsed) {
      return;
    }
    if (simSched.isVsyncLocked && simSched.stepDeadlineTs > 0 && pushTs >= simSched.stepDeadlineTs) {
      return;
    }
    // Only wake early when a skip-render tick is owed in this VSync window and CPU budget allows
    if (simSched.tickDebt < 0.45 || simSched.avgSkipMs >= 6.0) {
      return;
    }

    // Cancel any pending delayed sub-tick timer and coalesce onto a single MessageChannel hop
    if (simSched.timerId !== null) {
      clearTimeout(simSched.timerId);
      simSched.timerId = null;
    }
    simSched.rxEarlyPending = true;
    const runEarly = () => {
      simSched.rxEarlyPending = false;
      if (!simSched.activeLive || document.hidden) return;
      const curNow = performance.now();
      if (simSched.isVsyncLocked && simSched.stepDeadlineTs > 0 && curNow >= simSched.stepDeadlineTs) {
        return;
      }
      if (mod.Asyncify && mod.Asyncify.state !== 0) {
        return;
      }
      try {
        const t0 = performance.now();
        const ran = mod._JK_RunSimTick(3);
        const dtSkip = performance.now() - t0;
        if (ran) {
          recordRxDwell(t0);
          simSched.lastTickTs = t0;
          simSched.ticksRun++;
          simSched.rxEarlyTicks++;
          simSched.tickDebt = Math.max(-1.0, simSched.tickDebt - 1.0);
          simSched.nextStepIdx++;
          if (Number.isFinite(dtSkip) && dtSkip >= 0) {
            const clampedDt = Math.min(5.0, dtSkip);
            simSched.avgSkipMs = simSched.avgSkipMs * 0.8 + clampedDt * 0.2;
          }
        }
      } catch (_) {}
      if (
        simSched.resumeScheduleFn &&
        simSched.nextStepIdx < simSched.curSkipCount &&
        simSched.tickDebt >= 0.999
      ) {
        simSched.resumeScheduleFn(simSched.nextStepIdx, false);
      }
    };

    if (simImmediateChannel) {
      const gen = ++simSched.mcGen;
      simSched.mcCallback = runEarly;
      simImmediateChannel.port2.postMessage(gen);
    } else {
      simSched.timerId = setTimeout(runEarly, 0);
    }
  }

  // Background-tab 10 Hz keepalive (with burst drain up to ~50 Hz under heavy RX):
  // Emscripten drives Com_Frame() from requestAnimationFrame, which browsers pause
  // when a tab/app is backgrounded (document.hidden === true). At 1 Hz (> 725 ms
  // PACKET_BACKUP window at 40 Hz), servers fall back to full non-delta snapshots
  // and smaller paced reliable-command budgets, causing "Server command overflow".
  // Ticking _JK_RunSimTick at ~10 Hz — driven by both inbound WebTransport RX and
  // a Dedicated Worker 100 ms heartbeat (exempt from main-thread 1 Hz / 1-per-min
  // timer clamping) — keeps delta snapshots intact, ACKs reliable commands promptly,
  // and completes map changes / live-migration handoffs while backgrounded.
  const BG_KEEPALIVE_INTERVAL_MS = 100;
  const BG_KEEPALIVE_MIN_GAP_MS = 85;
  const BG_KEEPALIVE_BURST_MIN_GAP_MS = 20;
  const BG_KEEPALIVE_BURST_RX_THRESHOLD = 8;
  const bgKeepalive = {
    timerId: null,
    workerEnabled: false,
    lastTickTs: 0,
    ticksRun: 0,
    workerTicks: 0,
    rxTicks: 0,
    redialKicks: 0,
  };

  function syncWorkerBgKeepalive(enabled) {
    const want = Boolean(enabled);
    bgKeepalive.workerEnabled = want;
    if (state.net.worker) {
      try {
        state.net.worker.postMessage({
          type: 'setBgKeepalive',
          enabled: want,
          intervalMs: BG_KEEPALIVE_INTERVAL_MS,
        });
      } catch (_) {}
    }
    if (!state.net.usingWorker && state.net.transport && state.net.transport.datagrams) {
      const ageMs = want ? 1000 : 100;
      try {
        state.net.transport.datagrams.outgoingMaxAge = ageMs;
      } catch (_) {}
      try {
        state.net.transport.datagrams.incomingMaxAge = ageMs;
      } catch (_) {}
    }
  }

  function stopBackgroundKeepalive() {
    if (bgKeepalive.timerId !== null) {
      clearInterval(bgKeepalive.timerId);
      bgKeepalive.timerId = null;
    }
    if (bgKeepalive.workerEnabled || state.net.worker) {
      syncWorkerBgKeepalive(false);
    }
  }

  function runBackgroundKeepaliveTick({ force = false, source = 'timer' } = {}) {
    if (!state.engineReady || state.net.manualClose) return false;
    if (!force && !document.hidden) return false;
    if (!state.net.ready && !state.net.redialing) return false;

    const mod = window.Module;
    if (!mod || typeof mod._JK_RunSimTick !== 'function') return false;
    if (mod.Asyncify && mod.Asyncify.state !== 0) return false;

    const now = performance.now();
    const rxBurst = simSched.rxPacketsSinceTick >= BG_KEEPALIVE_BURST_RX_THRESHOLD;
    const minGapMs = rxBurst ? BG_KEEPALIVE_BURST_MIN_GAP_MS : BG_KEEPALIVE_MIN_GAP_MS;
    if (!force && bgKeepalive.lastTickTs > 0 && now - bgKeepalive.lastTickTs < minGapMs) {
      return false;
    }
    try {
      const ran = mod._JK_RunSimTick(2);
      if (ran) {
        bgKeepalive.lastTickTs = now;
        bgKeepalive.ticksRun++;
        if (source === 'worker') {
          bgKeepalive.workerTicks++;
        } else if (source === 'rx') {
          bgKeepalive.rxTicks++;
        } else if (source === 'redial') {
          bgKeepalive.redialKicks++;
        }
        recordRxDwell(now);
        simSched.lastTickTs = now;
        return true;
      }
    } catch (_) {}
    return false;
  }

  function syncBackgroundKeepaliveTimer() {
    const shouldRun =
      document.hidden &&
      state.engineReady &&
      !state.net.manualClose &&
      (state.net.ready || state.net.redialing);
    if (!shouldRun) {
      stopBackgroundKeepalive();
      return;
    }
    syncWorkerBgKeepalive(true);
    if (bgKeepalive.timerId === null) {
      bgKeepalive.timerId = setInterval(() => {
        runBackgroundKeepaliveTick({ source: 'timer' });
      }, BG_KEEPALIVE_INTERVAL_MS);
    }
  }

  origDocAddEventListener.call(document, 'visibilitychange', () => {
    if (document.hidden) {
      simSched.tickDebt = 0;
      cancelSimSubTicks();
      syncBackgroundKeepaliveTimer();
      runBackgroundKeepaliveTick({ force: true, source: 'hide' });
    } else {
      simSched.tickDebt = 0;
      stopBackgroundKeepalive();
    }
  });

  window.__jkOnRenderFrame = function (activeLive, targetMaxFps, frameElapsedMs) {
    cancelSimSubTicks();
    const now = performance.now();
    const renderMs =
      typeof frameElapsedMs === 'number' && Number.isFinite(frameElapsedMs)
        ? Math.max(0, Math.min(200, frameElapsedMs))
        : 0;
    const rafOrigin = now - renderMs;
    recordRxDwell(rafOrigin);
    if (simSched.lastRafOrigin > 0) {
      const dt = rafOrigin - simSched.lastRafOrigin;
      if (dt >= 3.0 && dt <= 500.0) {
        // 15-sample rolling median locks onto true display VSync period while
        // rejecting both dropped-frame spikes (2x VSync) and short catch-up intervals.
        const ring = simSched.rafDtRing;
        if (ring.length < 15) {
          ring.push(dt);
        } else {
          ring[simSched.rafDtIdx] = dt;
          simSched.rafDtIdx = (simSched.rafDtIdx + 1) % 15;
        }
        if (ring.length >= 3) {
          const sorted = ring.slice().sort((a, b) => a - b);
          simSched.rafPeriodMs = sorted[sorted.length >> 1];
        }
      }
    }
    simSched.lastRafOrigin = rafOrigin;
    simSched.lastTickTs = rafOrigin;
    simSched.activeLive = Boolean(activeLive);
    syncGameplayKeysOnly(simSched.activeLive);
    const maxFps = Number.isFinite(targetMaxFps)
      ? Math.max(0, Math.min(333, Math.round(targetMaxFps)))
      : 0;
    if (maxFps !== simSched.targetMaxFps) {
      simSched.tickDebt = 0;
    }
    simSched.targetMaxFps = maxFps;

    if (!simSched.activeLive || maxFps <= 0 || document.hidden) {
      simSched.subdivisions = 1;
      simSched.tickDebt = 0;
      simSched.curSkipCount = 0;
      simSched.nextStepIdx = 0;
      return;
    }
    const mod = window.Module;
    if (!mod || !state.engineReady || typeof mod._JK_RunSimTick !== 'function') {
      simSched.subdivisions = 1;
      simSched.tickDebt = 0;
      simSched.curSkipCount = 0;
      simSched.nextStepIdx = 0;
      return;
    }

    const targetPeriodMs = 1000.0 / maxFps;
    const period = Math.max(3.0, simSched.rafPeriodMs);
    if (period <= targetPeriodMs * 1.005 && renderMs < targetPeriodMs) {
      simSched.subdivisions = 1;
      simSched.tickDebt = 0;
      simSched.curSkipCount = 0;
      simSched.nextStepIdx = 0;
      return;
    }

    // Fractional-accumulator scheduling across VSync windows:
    // Each rAF render contributes 1 tick; accumulate the exact fractional
    // remainder (windowMs / targetPeriodMs - 1) so 60 Hz displays run
    // 60 render + 65 skip-render = 125 Hz, and 120 Hz displays run
    // 120 render + 5 skip-render = 125 Hz.
    const isVsyncLocked = period <= 22.0;
    const vsyncSlots = isVsyncLocked ? Math.max(1, Math.ceil(renderMs / period)) : 1;
    const windowMs = vsyncSlots * period;
    const nextRafTs = rafOrigin + windowMs;
    const preRafGuardMs = isVsyncLocked
      ? Math.min(2.5, Math.max(1.2, targetPeriodMs * 0.25))
      : 0.5;
    simSched.isVsyncLocked = isVsyncLocked;
    simSched.nextRafTs = nextRafTs;
    simSched.stepDeadlineTs = nextRafTs - preRafGuardMs;

    const exactSkipNeeded = Math.max(0, windowMs / targetPeriodMs - 1.0);
    const debtCap = Math.max(3.5, Math.min(10.0, exactSkipNeeded + 1.5));
    simSched.tickDebt = Math.min(debtCap, Math.max(-1.0, simSched.tickDebt + exactSkipNeeded));

    let skipCount = Math.floor(simSched.tickDebt + 1e-6);
    if (skipCount <= 0) {
      simSched.subdivisions = 1;
      simSched.curSkipCount = 0;
      simSched.nextStepIdx = 0;
      return;
    }

    const deadlineTs = nextRafTs - preRafGuardMs;
    const availMs = Math.max(0, deadlineTs - now);
    if (isVsyncLocked && availMs <= 0.25) {
      simSched.subdivisions = 1;
      simSched.curSkipCount = 0;
      simSched.nextStepIdx = 0;
      return;
    }

    const freeMs = Math.max(availMs, windowMs - renderMs);
    const cpuBudgetMs = Math.max(2.0, freeMs * 0.72);
    let maxByCpu = Math.max(0, Math.floor(cpuBudgetMs / Math.max(0.2, simSched.avgSkipMs)));
    if (maxByCpu === 0) {
      // Decay avgSkipMs gently so a single GC/JIT spike can never permanently deadlock scheduling.
      simSched.avgSkipMs = Math.max(0.4, simSched.avgSkipMs * 0.85);
      if (availMs >= 3.0 || !isVsyncLocked) {
        maxByCpu = 1;
      }
    }
    const minSlotMs = Math.max(2.5, Math.min(targetPeriodMs * 0.55, simSched.avgSkipMs + 0.5));
    const maxByTime = isVsyncLocked
      ? 1 + Math.floor(Math.max(0, availMs - 0.5) / minSlotMs)
      : Math.max(1, Math.min(8, Math.ceil(windowMs / targetPeriodMs)));
    const maxSkip = Math.min(10, maxByCpu, maxByTime);
    if (skipCount > maxSkip) {
      simSched.ticksCpuCapped += skipCount - maxSkip;
      skipCount = maxSkip;
      simSched.tickDebt = Math.min(simSched.tickDebt, skipCount + 0.5);
    }

    if (skipCount <= 0) {
      simSched.subdivisions = 1;
      simSched.curSkipCount = 0;
      simSched.nextStepIdx = 0;
      return;
    }

    const subdivisions = skipCount + 1;
    simSched.subdivisions = subdivisions;
    const stepMs = windowMs / subdivisions;
    const stepPreRafGuardMs = isVsyncLocked
      ? Math.min(preRafGuardMs, Math.max(1.0, stepMs * 0.35))
      : 0.25;
    const stepDeadlineTs = nextRafTs - stepPreRafGuardMs;
    simSched.stepDeadlineTs = stepDeadlineTs;

    // Place skip-render sub-ticks uniformly across the VSync window when renderMs <= stepMs
    // (the normal 60/120/144 Hz GPU case); if a heavy render overshot ideal slot 1, pack the
    // remaining ticks cleanly across [now, stepDeadlineTs] so slot 2+ aren't pushed past rAF.
    const slotTimes = new Array(skipCount);
    let effectiveSpacingMs = stepMs;
    if (rafOrigin + stepMs >= now - 0.5) {
      for (let i = 0; i < skipCount; i++) {
        slotTimes[i] = Math.min(stepDeadlineTs - 0.25, rafOrigin + (i + 1) * stepMs);
      }
    } else {
      const packedStepMs =
        skipCount > 1 ? Math.max(2.5, (stepDeadlineTs - now - 0.5) / skipCount) : stepMs;
      effectiveSpacingMs = Math.min(stepMs, packedStepMs);
      for (let i = 0; i < skipCount; i++) {
        slotTimes[i] = Math.min(stepDeadlineTs - 0.25, now + i * packedStepMs);
      }
    }

    const minGuardMs = Math.max(
      2,
      Math.min(4, Math.floor(Math.min(effectiveSpacingMs, targetPeriodMs) * 0.55))
    );
    simSched.minGuardMs = minGuardMs;
    simSched.curSkipCount = skipCount;
    simSched.nextStepIdx = 0;

    const scheduleStep = (idx, fromAsync) => {
      if (idx >= skipCount || !simSched.activeLive || document.hidden) {
        simSched.timerId = null;
        return;
      }
      const curCheck = performance.now();
      const floorTs = idx > 0 ? simSched.lastTickTs + minGuardMs + 0.6 : rafOrigin + minGuardMs + 0.5;
      const targetTs = Math.max(slotTimes[idx], floorTs);
      const remainingMs = targetTs - curCheck;

      const runStep = () => {
        simSched.timerId = null;
        if (!simSched.activeLive || document.hidden) return;
        const curNow = performance.now();
        if (isVsyncLocked && curNow >= stepDeadlineTs) {
          simSched.ticksSkipped++;
          return;
        }
        if (mod.Asyncify && mod.Asyncify.state !== 0) {
          simSched.ticksSkipped++;
          return;
        }
        try {
          const t0 = performance.now();
          const ran = mod._JK_RunSimTick(minGuardMs);
          const dtSkip = performance.now() - t0;
          if (ran) {
            recordRxDwell(t0);
            simSched.lastTickTs = t0;
            simSched.ticksRun++;
            simSched.nextStepIdx = idx + 1;
            simSched.tickDebt = Math.max(-1.0, simSched.tickDebt - 1.0);
            if (Number.isFinite(dtSkip) && dtSkip >= 0) {
              const clampedDt = Math.min(5.0, dtSkip);
              simSched.avgSkipMs = simSched.avgSkipMs * 0.8 + clampedDt * 0.2;
            }
          } else {
            simSched.ticksSkipped++;
          }
        } catch (_) {}
        if (idx + 1 < skipCount) {
          scheduleStep(idx + 1, false);
        }
      };

      // In Chromium, setTimeout(fn, 1..4) is subject to a ~4.5ms floor + rAF priority
      // starvation behind compositor commit, whereas MessageChannel and setTimeout(fn, 0)
      // execute promptly once commit finishes without being starved past the next rAF.
      const useImmediateMc =
        remainingMs <= 1.5 ||
        (curCheck >= floorTs &&
          remainingMs <= 3.5 &&
          (curCheck + 4.5 >= stepDeadlineTs || !isVsyncLocked));
      if (useImmediateMc) {
        if (fromAsync) {
          runStep();
        } else if (simImmediateChannel) {
          const gen = ++simSched.mcGen;
          simSched.mcCallback = runStep;
          simImmediateChannel.port2.postMessage(gen);
        } else {
          simSched.timerId = setTimeout(runStep, 0);
        }
      } else if (remainingMs <= 4.5) {
        simSched.timerId = setTimeout(runStep, 0);
      } else {
        const delay = Math.max(1, Math.floor(remainingMs - 1.5));
        simSched.timerId = setTimeout(runStep, delay);
      }
    };
    simSched.resumeScheduleFn = scheduleStep;

    // Defer initial scheduling past Blink's post-rAF WebGL commit via a single zero-cost
    // MessageChannel hop so slot timing sees the true post-commit clock instead of racing
    // delayed timers against BeginMainFrame.
    if (simImmediateChannel) {
      const gen = ++simSched.mcGen;
      simSched.mcCallback = () => scheduleStep(0, true);
      simImmediateChannel.port2.postMessage(gen);
    } else if (!isVsyncLocked || now < stepDeadlineTs) {
      scheduleStep(0, false);
    }
  };

  async function readDatagramsLoop(tr, ipTuple, port) {
    const reader = tr.datagrams.readable.getReader();
    try {
      while (state.net.transport === tr) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          const pkt = mainFragReassembler.feed(value);
          if (pkt && pkt.byteLength > 0) {
            state.net.packetsRecv++;
            state.net.bytesRecv += pkt.byteLength;
            pushPacketToWasm(ipTuple, port, pkt);
            if (document.hidden) {
              runBackgroundKeepaliveTick({ source: 'rx' });
            }
          }
        }
      }
    } catch (_) {
      // Closed cleanly or aborted
    } finally {
      try {
        reader.releaseLock();
      } catch (_) {}
    }
  }

  async function readIncomingUniStreamsLoop(tr, ipTuple, port) {
    const streamReader = tr.incomingUnidirectionalStreams.getReader();
    try {
      while (state.net.transport === tr) {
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
            if (total > 0 && state.net.transport === tr) {
              const assembled = new Uint8Array(total);
              let off = 0;
              for (const c of chunks) {
                assembled.set(c, off);
                off += c.byteLength;
              }
              state.net.streamsRecv++;
              state.net.bytesRecv += total;
              pushPacketToWasm(ipTuple, port, assembled);
              if (document.hidden) {
                runBackgroundKeepaliveTick({ source: 'rx' });
              }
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

  window.__jkNetRegisterHost = function (host, ipStr) {
    state.net.hostMap.set(ipStr, host);
  };

  window.__jkNetSend = function (ipStr, port, bytesCopy) {
    sendPayloadOverTransport(bytesCopy);
  };

  function normalizeWtUrl(rawUrl, fallbackGamePort) {
    let s = (rawUrl || '').trim();
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) {
      s = 'https://' + s;
    }
    try {
      const u = new URL(s);
      if (!u.pathname || u.pathname === '/') {
        const gp = fallbackGamePort || 29070;
        u.pathname = `/jk/${gp}`;
      }
      return u.toString();
    } catch (_) {
      return s;
    }
  }

  function deriveServerAddrFromWtUrl(wtUrl) {
    try {
      const u = new URL(wtUrl);
      const pm = u.pathname.match(/^\/jk\/proxy\/([^/]+)\/(\d{2,5})\/?$/);
      if (pm) {
        const pHost = decodeURIComponent(pm[1]).replace(/^\[|\]$/g, '');
        return `${pHost}:${parseInt(pm[2], 10)}`;
      }
      const host = u.hostname.replace(/^\[|\]$/g, '');
      const m = u.pathname.match(/^\/jk\/(\d{2,5})\/?$/);
      const gamePort = m ? parseInt(m[1], 10) : 29070;
      return `${host}:${gamePort}`;
    } catch (_) {
      return '127.0.0.1:29070';
    }
  }

  function isBareGameAddress(str) {
    const s = (str || '').trim();
    if (!s || /^https?:\/\//i.test(s) || s.includes('/')) return false;
    const m = s.match(/^([^:\s]+):(\d{2,5})$/);
    if (m) {
      const p = parseInt(m[2], 10);
      return p >= 26000 && p <= 30000;
    }
    return !s.includes(':');
  }

  function isLocalOrLanHost(rawHost) {
    let h = String(rawHost || '').trim().toLowerCase();
    if (!h) return false;
    if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
    if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local')) {
      return true;
    }
    const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return false;
    const a = parseInt(m[1], 10);
    const b = parseInt(m[2], 10);
    const c = parseInt(m[3], 10);
    const d = parseInt(m[4], 10);
    if (a > 255 || b > 255 || c > 255 || d > 255) return false;
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    return false;
  }

  function isLocalOrLanWtUrl(rawUrl) {
    const s = String(rawUrl || '').trim();
    if (!s || isBareGameAddress(s)) return false;
    try {
      const norm = normalizeWtUrl(s, 29070);
      if (!norm) return false;
      const u = new URL(norm);
      return isLocalOrLanHost(u.hostname);
    } catch (_) {
      return false;
    }
  }

  function replaceUrlHost(rawUrl, newHost) {
    try {
      const u = new URL(rawUrl);
      const h = String(newHost || '').trim();
      if (!h) return rawUrl;
      u.hostname = h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
      return u.toString();
    } catch (_) {
      return rawUrl;
    }
  }

  function getEffectiveLanGatewayUrl() {
    if (state.customLanGatewayUrl && isLocalOrLanWtUrl(state.customLanGatewayUrl)) {
      return state.customLanGatewayUrl;
    }
    if (state.defaultWtConfig.wtLanUrl && isLocalOrLanWtUrl(state.defaultWtConfig.wtLanUrl)) {
      return state.defaultWtConfig.wtLanUrl;
    }
    if (state.defaultWtConfig.wtUrl && isLocalOrLanWtUrl(state.defaultWtConfig.wtUrl)) {
      return state.defaultWtConfig.wtUrl;
    }
    const wtInput = document.getElementById('input-wt-url');
    const currentVal = (wtInput ? wtInput.value : state.wtConfig.wtUrl || '').trim();
    if (currentVal && isLocalOrLanWtUrl(currentVal)) {
      return normalizeWtUrl(currentVal, 29070);
    }
    return '';
  }

  function hasLanGateway() {
    if (state.defaultWtConfig.lanGatewayAvailable) return true;
    return Boolean(getEffectiveLanGatewayUrl());
  }

  function isServerJoinable(srv) {
    if (!srv) return false;
    if (srv.hasOwnGateway && srv.wtUrl) return true;
    return hasLanGateway();
  }

  function getPreferredGatewayForServer(srv) {
    if (srv && srv.hasOwnGateway && srv.wtUrl) {
      if (srv.isLocal && state.defaultWtConfig.lanBypass && state.defaultWtConfig.wtLanUrl) {
        try {
          const lanHost = new URL(normalizeWtUrl(state.defaultWtConfig.wtLanUrl, 29070)).hostname;
          if (lanHost) {
            return replaceUrlHost(srv.wtUrl, lanHost);
          }
        } catch (_) {}
      }
      return srv.wtUrl;
    }
    const lanUrl = getEffectiveLanGatewayUrl();
    if (lanUrl) return lanUrl;
    return state.defaultWtConfig.wtUrl || '';
  }

  function findBrowserServerByAddr(addr) {
    const target = String(addr || '').trim().toLowerCase();
    if (!target) return null;
    return (
      state.serverBrowser.servers.find((s) => (s.address || '').trim().toLowerCase() === target) ||
      null
    );
  }

  function isDefaultOrLanGatewayUrl(rawUrl) {
    const norm = normalizeWtUrl(rawUrl, 29070);
    if (!norm) return false;
    const candidates = [
      state.defaultWtConfig.wtUrl,
      state.defaultWtConfig.wtUrlFallback,
      state.defaultWtConfig.wtLanUrl,
      state.customLanGatewayUrl,
    ];
    for (const c of candidates) {
      if (!c) continue;
      if (normalizeWtUrl(c, 29070) === norm) return true;
    }
    return false;
  }

  function resolveConnectionPlan(rawWtUrl, rawServerAddr, opts = {}) {
    const fallbackDefaultWt = normalizeWtUrl(
      getEffectiveLanGatewayUrl() || state.defaultWtConfig.wtUrl || state.wtConfig.wtUrl,
      29070
    );
    let wtInput = (rawWtUrl || '').trim();
    let srvInput = (rawServerAddr || '').trim();

    // If the user pasted a bare JKA game server (e.g. 192.248.161.177:29070) into the
    // gateway URL input, automatically route it through the default WebTransport gateway.
    if (wtInput && isBareGameAddress(wtInput)) {
      if (!srvInput || srvInput === state.defaultWtConfig.serverAddr) {
        srvInput = wtInput;
      }
      wtInput = fallbackDefaultWt;
    }

    const matchedSrv = srvInput ? findBrowserServerByAddr(srvInput) : null;
    if (
      opts.preferServerOwnGateway !== false &&
      matchedSrv &&
      matchedSrv.hasOwnGateway &&
      matchedSrv.wtUrl &&
      (!wtInput ||
        (!state.userEditedWtUrl && !state.explicitWtOrHostParam && isDefaultOrLanGatewayUrl(wtInput)))
    ) {
      wtInput = getPreferredGatewayForServer(matchedSrv);
    }

    const fallbackPort = srvInput ? parseServerAddress(srvInput).port : 29070;
    const baseWtUrl = normalizeWtUrl(wtInput || fallbackDefaultWt, fallbackPort);
    if (!baseWtUrl) {
      throw new Error('Missing WebTransport gateway URL.');
    }

    const effectiveServerAddr = srvInput || deriveServerAddrFromWtUrl(baseWtUrl);
    const parsedServer = parseServerAddress(effectiveServerAddr);
    const serverEntry = matchedSrv || findBrowserServerByAddr(effectiveServerAddr);

    let defaultWtOrigin = '';
    let defaultWtHost = '';
    let fallbackWtOrigin = '';
    let fallbackWtHost = '';
    try {
      if (state.defaultWtConfig.wtUrl) {
        const defU = new URL(normalizeWtUrl(state.defaultWtConfig.wtUrl, 29070));
        defaultWtOrigin = defU.origin;
        defaultWtHost = defU.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      }
      if (state.defaultWtConfig.wtUrlFallback) {
        const fbU = new URL(normalizeWtUrl(state.defaultWtConfig.wtUrlFallback, 29070));
        fallbackWtOrigin = fbU.origin;
        fallbackWtHost = fbU.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      }
    } catch (_) {}

    let isOwnServerGateway = false;
    if (serverEntry && serverEntry.hasOwnGateway && serverEntry.wtUrl) {
      const ownNorm = normalizeWtUrl(serverEntry.wtUrl, parsedServer.port);
      const prefNorm = normalizeWtUrl(getPreferredGatewayForServer(serverEntry), parsedServer.port);
      if (baseWtUrl === ownNorm || baseWtUrl === prefNorm) {
        isOwnServerGateway = true;
      }
    }

    let finalWtUrl = baseWtUrl;
    let fallbackWtUrl = '';
    let lanBypass = false;
    let viaProxy = false;
    try {
      const u = new URL(baseWtUrl);
      const wtHost = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      const srvHost = parsedServer.host.replace(/^\[|\]$/g, '').toLowerCase();
      const isAlreadyProxy = u.pathname.startsWith('/jk/proxy/');
      const routeMatch = u.pathname.match(/^\/jk\/(\d{2,5})\/?$/);
      const routePort = routeMatch ? parseInt(routeMatch[1], 10) : 29070;
      const isLocalLoopback = srvHost === '127.0.0.1' || srvHost === 'localhost';
      const usingDefaultLanGateway =
        Boolean(fallbackWtHost) &&
        Boolean(defaultWtHost) &&
        wtHost === defaultWtHost &&
        wtHost !== fallbackWtHost &&
        (state.defaultWtConfig.lanBypass || u.origin === defaultWtOrigin);
      const matchesSidecarLocal =
        isOwnServerGateway ||
        srvHost === wtHost ||
        (usingDefaultLanGateway && fallbackWtHost && srvHost === fallbackWtHost) ||
        (isLocalLoopback && (wtHost === '127.0.0.1' || wtHost === 'localhost'));

      if (!isAlreadyProxy && (!matchesSidecarLocal || (!isOwnServerGateway && parsedServer.port !== routePort))) {
        const hostSegment =
          parsedServer.host.includes(':') && !parsedServer.host.startsWith('[')
            ? `[${parsedServer.host}]`
            : parsedServer.host;
        u.pathname = `/jk/proxy/${encodeURIComponent(hostSegment)}/${parsedServer.port}`;
        finalWtUrl = u.toString();
        viaProxy = true;
      }

      if (usingDefaultLanGateway) {
        lanBypass = true;
        const fbUrlObj = new URL(finalWtUrl);
        const fbBaseObj = new URL(fallbackWtOrigin);
        fbUrlObj.protocol = fbBaseObj.protocol;
        fbUrlObj.hostname = fbBaseObj.hostname;
        if (u.origin === defaultWtOrigin && fbBaseObj.port) {
          fbUrlObj.port = fbBaseObj.port;
        }
        fallbackWtUrl = fbUrlObj.toString();
      }
    } catch (_) {}

    return { wtUrl: finalWtUrl, fallbackWtUrl, lanBypass, parsedServer, viaProxy };
  }

  async function probeWtCertificate(wtUrl, { refresh = false } = {}) {
    const params = new URLSearchParams();
    params.set('url', wtUrl);
    if (refresh) params.set('refresh', '1');
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), WT_PROBE_TIMEOUT_MS) : null;
    let resp;
    try {
      resp = await fetch(`/api/wt-probe?${params.toString()}`, {
        cache: 'no-store',
        signal: ac ? ac.signal : undefined,
      });
    } catch (err) {
      if (ac && ac.signal.aborted) {
        throw new Error(`Certificate probe timed out after ${WT_PROBE_TIMEOUT_MS}ms`);
      }
      throw err;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    let data = null;
    try {
      data = await resp.json();
    } catch (_) {
      data = null;
    }
    if (resp.status === 404 || resp.status === 501) {
      return { unavailable: true, status: resp.status, error: (data && data.error) || 'Probe endpoint unavailable' };
    }
    if (!resp.ok || !data || !data.ok) {
      const msg = (data && data.error) || `Cert probe failed (HTTP ${resp.status})`;
      throw new Error(msg);
    }
    return data;
  }

  function buildWebTransportOptions(certHashBase64) {
    const wtOptions = {};
    const hashBytes = decodeBase64Bytes(certHashBase64);
    if (hashBytes && hashBytes.byteLength === 32) {
      wtOptions.serverCertificateHashes = [
        {
          algorithm: 'sha-256',
          value: hashBytes,
        },
      ];
    }
    return wtOptions;
  }

  function openWorkerWebTransportSession(wtUrl, certHashBase64, ipTuple, port, timeoutMs, reuseWorker = null) {
    return new Promise((resolve, reject) => {
      const reused = Boolean(reuseWorker && state.net.worker === reuseWorker);
      let worker = reused ? reuseWorker : null;
      if (!worker) {
        try {
          worker = new Worker(WT_WORKER_URL);
        } catch (err) {
          state.net.workerUnsupported = true;
          reject({ workerUnsupported: true, error: err });
          return;
        }
      }

      const sid = ++state.net.workerSessionId;
      state.net.worker = worker;
      state.net.transport = null;
      state.net.usingWorker = true;

      let settled = false;
      let timer = null;
      const cleanupTimer = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };

      const failPendingConnect = (errObj, terminateWorker) => {
        if (settled) return;
        settled = true;
        cleanupTimer();
        if (terminateWorker) {
          if (state.net.worker === worker && state.net.workerSessionId === sid) {
            state.net.worker = null;
            state.net.usingWorker = false;
          }
          try {
            worker.postMessage({ type: 'close', id: sid });
          } catch (_) {}
          try {
            worker.terminate();
          } catch (_) {}
        } else {
          try {
            worker.postMessage({ type: 'close', id: sid });
          } catch (_) {}
        }
        reject(errObj);
      };

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          failPendingConnect(new Error(`WebTransport connect timed out after ${timeoutMs}ms`), !reused);
        }, timeoutMs);
      }

      worker.onerror = (ev) => {
        const msg = (ev && ev.message) || 'Worker script error';
        if (!settled) {
          state.net.workerUnsupported = true;
          failPendingConnect({ workerUnsupported: true, error: new Error(msg) }, true);
        } else if (state.net.worker === worker && state.net.workerSessionId === sid) {
          state.net.ready = false;
          state.net.connecting = false;
          state.net.lastError = msg;
          appendConsole(`[WT] Worker error: ${msg}`);
        }
      };

      worker.onmessage = (ev) => {
        const msg = ev && ev.data;
        if (!msg || msg.id !== sid) return;
        if (msg.type === 'rx') {
          if (state.net.worker !== worker || state.net.workerSessionId !== sid) return;
          const u8 = new Uint8Array(msg.buf);
          if (u8.byteLength > 0) {
            if (msg.viaStream) {
              state.net.streamsRecv++;
            } else {
              state.net.packetsRecv++;
            }
            state.net.bytesRecv += u8.byteLength;
            pushPacketToWasm(ipTuple, port, u8);
            if (document.hidden) {
              runBackgroundKeepaliveTick({ source: 'rx' });
            }
          }
          return;
        }
        if (msg.type === 'bgTick') {
          if (state.net.worker === worker && state.net.workerSessionId === sid && document.hidden) {
            runBackgroundKeepaliveTick({ source: 'worker' });
          }
          return;
        }
        if (msg.type === 'txStream') {
          if (state.net.worker === worker && state.net.workerSessionId === sid) {
            state.net.streamsSent++;
            state.net.bytesSent += msg.byteLength || 0;
          }
          return;
        }
        if (msg.type === 'ready') {
          if (settled) return;
          settled = true;
          cleanupTimer();
          if (state.net.worker !== worker || state.net.workerSessionId !== sid) {
            if (!reused) {
              try {
                worker.terminate();
              } catch (_) {}
            }
            reject(new Error('WebTransport session superseded'));
            return;
          }
          const maxDgram = msg.maxDatagramSize || 1150;
          state.net.maxDatagramSize = maxDgram;
          state.net.hwmApplied = Boolean(msg.hwmApplied);
          resolve({
            handle: worker,
            sid,
            maxDatagramSize: maxDgram,
            usingWorker: true,
            hwmApplied: Boolean(msg.hwmApplied),
          });
          return;
        }
        if (msg.type === 'unsupported') {
          state.net.workerUnsupported = true;
          failPendingConnect(
            { workerUnsupported: true, error: new Error(msg.message || 'Worker WebTransport unsupported') },
            true
          );
          return;
        }
        if (msg.type === 'closed') {
          if (state.net.worker === worker && state.net.workerSessionId === sid) {
            state.net.ready = false;
            state.net.connecting = false;
            state.net.lastCloseCode = typeof msg.closeCode === 'number' ? msg.closeCode : null;
            state.net.lastCloseReason = msg.reason ? String(msg.reason) : '';
            const codeDesc = state.net.lastCloseCode !== null ? `code=${state.net.lastCloseCode}` : 'code=none';
            const reasonDesc = state.net.lastCloseReason ? ` reason="${state.net.lastCloseReason}"` : '';
            appendConsole(`[WT] WebTransport session closed (${codeDesc}${reasonDesc}).`);
            maybeStartTransportRedial('closed', `${codeDesc}${reasonDesc}`);
          }
          return;
        }
        if (msg.type === 'error') {
          if (!settled && msg.phase === 'connect') {
            failPendingConnect(new Error(msg.message || 'WebTransport connection failed'), !reused);
          } else if (state.net.worker === worker && state.net.workerSessionId === sid) {
            state.net.lastError = String(msg.message || 'WebTransport error');
            if (msg.phase === 'session') {
              state.net.ready = false;
              state.net.connecting = false;
              state.net.lastCloseCode = null;
              state.net.lastCloseReason = state.net.lastError;
              appendConsole(`[WT] WebTransport error: ${state.net.lastError}`);
              maybeStartTransportRedial('error', state.net.lastError);
            }
          }
        }
      };

      const hashBytes = decodeBase64Bytes(certHashBase64);
      const transfer = [];
      let hashPayload = null;
      if (hashBytes && hashBytes.byteLength === 32) {
        hashPayload = hashBytes.buffer;
        transfer.push(hashPayload);
      }
      worker.postMessage({ type: 'connect', id: sid, wtUrl, hashBytes: hashPayload }, transfer);
    });
  }

  async function openMainWebTransportSession(wtUrl, certHashBase64, ipTuple, port, timeoutMs) {
    const wtOptions = buildWebTransportOptions(certHashBase64);
    const tr = new WebTransport(wtUrl, wtOptions);
    state.net.transport = tr;
    state.net.usingWorker = false;
    let readySettled = false;

    tr.closed
      .then((info) => {
        if (state.net.transport === tr) {
          state.net.ready = false;
          state.net.connecting = false;
          state.net.writer = null;
          if (readySettled) {
            state.net.lastCloseCode = info && typeof info.closeCode === 'number' ? info.closeCode : null;
            state.net.lastCloseReason = info && info.reason ? String(info.reason) : '';
            const codeDesc = state.net.lastCloseCode !== null ? `code=${state.net.lastCloseCode}` : 'code=none';
            const reasonDesc = state.net.lastCloseReason ? ` reason="${state.net.lastCloseReason}"` : '';
            appendConsole(`[WT] WebTransport session closed (${codeDesc}${reasonDesc}).`);
            maybeStartTransportRedial('closed', `${codeDesc}${reasonDesc}`);
          }
        }
      })
      .catch((err) => {
        if (state.net.transport === tr) {
          state.net.ready = false;
          state.net.connecting = false;
          state.net.writer = null;
          state.net.lastError = String(err && err.message ? err.message : err);
          if (readySettled) {
            state.net.lastCloseCode = null;
            state.net.lastCloseReason = state.net.lastError;
            appendConsole(`[WT] WebTransport error: ${state.net.lastError}`);
            maybeStartTransportRedial('error', state.net.lastError);
          }
        }
      });

    if (timeoutMs > 0) {
      let timer = null;
      try {
        await Promise.race([
          tr.ready,
          new Promise((_, rej) => {
            timer = setTimeout(() => rej(new Error(`WebTransport connect timed out after ${timeoutMs}ms`)), timeoutMs);
          }),
        ]);
      } catch (err) {
        if (timer !== null) clearTimeout(timer);
        if (state.net.transport === tr) {
          state.net.transport = null;
        }
        try {
          tr.close();
        } catch (_) {}
        throw err;
      }
      if (timer !== null) clearTimeout(timer);
    } else {
      await tr.ready;
    }

    if (state.net.transport !== tr) {
      try {
        tr.close();
      } catch (_) {}
      throw new Error('WebTransport session superseded');
    }

    let hwmApplied = false;
    let maxDgram = 1150;
    try {
      hwmApplied = applyDatagramTuning(tr);
      maxDgram = (tr.datagrams && tr.datagrams.maxDatagramSize) || 1150;
      state.net.maxDatagramSize = maxDgram;
      state.net.hwmApplied = hwmApplied;
      state.net.writer = openDatagramWriter(tr);
      mainFragReassembler.clear();
      readySettled = true;
      readDatagramsLoop(tr, ipTuple, port);
      readIncomingUniStreamsLoop(tr, ipTuple, port);
    } catch (err) {
      if (state.net.transport === tr) {
        state.net.transport = null;
        state.net.writer = null;
      }
      try {
        tr.close();
      } catch (_) {}
      throw err;
    }

    return {
      handle: tr,
      sid: 0,
      maxDatagramSize: maxDgram,
      usingWorker: false,
      hwmApplied,
    };
  }

  async function openWebTransportSession(wtUrl, certHashBase64, ipTuple, port, timeoutMs = 0, reuseWorker = null) {
    const connectUrl = appendWtFragParam(wtUrl);
    const wantWorker = typeof Worker === 'function' && !state.net.workerUnsupported;
    if (wantWorker) {
      try {
        return await openWorkerWebTransportSession(connectUrl, certHashBase64, ipTuple, port, timeoutMs, reuseWorker);
      } catch (err) {
        if (err && err.workerUnsupported) {
          appendConsole('[WT] Dedicated WebTransport worker unavailable; falling back to main thread.');
        } else {
          throw err;
        }
      }
    }
    return openMainWebTransportSession(connectUrl, certHashBase64, ipTuple, port, timeoutMs);
  }

  function maybeStartTransportRedial(triggerType, detail) {
    if (state.net.manualClose || !state.net.wasReady || state.net.redialing) {
      return;
    }
    if (!state.net.wtUrl || !state.net.targetAddr) {
      return;
    }
    const wasmState = getWasmConnState();
    if (wasmState !== null && wasmState <= 1) {
      return;
    }
    const gen = ++state.net.redialGen;
    state.net.redialing = true;
    appendConsole(
      `[WT] Starting transparent in-place WebTransport redial (${triggerType}: ${detail}) to ${state.net.wtUrl}...`
    );
    redialTransportInPlace(gen);
  }

  async function redialTransportInPlace(gen) {
    const startedAt = performance.now();
    const targetWtUrl = state.net.wtUrl;
    const ipTuple = state.net.targetIp;
    const port = state.net.targetPort;
    let curHash = state.net.effectiveHash || '';
    let reprobed = false;

    for (let i = 0; i < WT_REDIAL_BACKOFF_MS.length; i++) {
      const delayMs = WT_REDIAL_BACKOFF_MS[i];
      await new Promise((resolve) => {
        state.net.redialTimer = setTimeout(() => {
          state.net.redialTimer = null;
          resolve();
        }, delayMs);
      });

      if (gen !== state.net.redialGen || state.net.manualClose || !state.net.redialing) {
        return;
      }
      const wasmState = getWasmConnState();
      if (wasmState !== null && wasmState <= 1) {
        state.net.redialing = false;
        appendConsole('[WT] Stopping redial: OpenJK client disconnected.');
        return;
      }
      if (performance.now() - startedAt > WT_REDIAL_MAX_WINDOW_MS) {
        break;
      }

      const attempt = i + 1;
      const connectTimeoutMs =
        WT_REDIAL_CONNECT_TIMEOUT_MS[Math.min(i, WT_REDIAL_CONNECT_TIMEOUT_MS.length - 1)];
      state.net.redialCount++;
      try {
        const reuseWorker = state.net.usingWorker ? state.net.worker : null;
        const session = await openWebTransportSession(
          targetWtUrl,
          curHash,
          ipTuple,
          port,
          connectTimeoutMs,
          reuseWorker
        );
        if (gen !== state.net.redialGen || state.net.manualClose) {
          return;
        }
        const stillCurrent = session.usingWorker
          ? state.net.worker === session.handle && state.net.workerSessionId === session.sid
          : state.net.transport === session.handle;
        if (!stillCurrent) {
          return;
        }
        state.net.ready = true;
        state.net.connecting = false;
        state.net.redialing = false;
        state.net.redialSuccessCount++;
        state.net.lastRedialMs = Math.round(performance.now() - startedAt);
        state.net.lastError = '';
        state.net.effectiveHash = curHash;
        appendConsole(
          `[WT] Transparent redial succeeded in ${state.net.lastRedialMs}ms (attempt #${attempt}, maxDatagramSize=${session.maxDatagramSize}B, hwm=${session.hwmApplied ? '32' : 'default'}).`
        );

        // Flush newest queued Wasm netchan packets immediately so Server B receives our qport right away
        const queued = state.net.outboundQueue.splice(0);
        for (const pkt of queued) {
          sendPayloadOverTransport(pkt);
        }
        // If backgrounded (rAF paused) or nothing was queued, force an immediate skip-render
        // sim tick so Wasm emits a fresh netchan packet on the new session right away.
        if (queued.length === 0 || document.hidden) {
          runBackgroundKeepaliveTick({ force: true, source: 'redial' });
        }
        syncBackgroundKeepaliveTimer();
        return;
      } catch (err) {
        if (gen !== state.net.redialGen || state.net.manualClose) {
          return;
        }
        const errMsg = String(err && err.message ? err.message : err);
        state.net.lastError = errMsg;
        appendConsole(`[WT] Redial attempt #${attempt} failed (${errMsg}); retrying...`);

        // Refresh certificate hash once if self-signed cert rotated / differs on target host.
        // If the attempt failed due to connect timeout (e.g. Fly Anycast route convergence),
        // run the probe in the background so attempt #2 fires immediately instead of stalling.
        if (!state.net.manualHash && !reprobed) {
          reprobed = true;
          const isTimeout = /timed out/i.test(errMsg);
          const runReprobe = async () => {
            try {
              const fresh = await probeWtCertificate(targetWtUrl, { refresh: true });
              if (gen !== state.net.redialGen || state.net.manualClose) return;
              if (fresh && !fresh.unavailable) {
                state.net.lastProbe = fresh;
                const freshHash = fresh.requiresHash ? (fresh.certHashBase64 || '') : '';
                if (freshHash !== curHash) {
                  curHash = freshHash;
                  state.net.effectiveHash = curHash;
                  appendConsole('[WT] Updated certificate hash from on-demand probe during redial.');
                }
              }
            } catch (_) {
              // Probe failure is non-fatal; keep retrying with existing hash
            }
          };
          if (isTimeout) {
            runReprobe();
          } else {
            await runReprobe();
          }
        }
      }
    }

    if (gen === state.net.redialGen) {
      state.net.redialing = false;
      appendConsole('[WT] Transparent WebTransport redial exhausted retry window.');
    }
  }

  async function openTransportWithProbe(targetWtUrl, manualHash, parsed, viaProxy, timeoutMs) {
    let effectiveHash = manualHash;
    let probeResult = null;
    if (!manualHash) {
      appendConsole(`[WT] Probing TLS certificate for ${targetWtUrl}...`);
      probeResult = await probeWtCertificate(targetWtUrl, { refresh: false });
      if (probeResult && !probeResult.unavailable) {
        state.net.lastProbe = probeResult;
        if (probeResult.warning) {
          appendConsole(`[WT] Probe warning: ${probeResult.warning}`);
        }
        if (probeResult.requiresHash && probeResult.certHashBase64) {
          effectiveHash = probeResult.certHashBase64;
          const daysLeft = (probeResult.remainingSeconds / 86400).toFixed(1);
          appendConsole(
            `[WT] Probed ${probeResult.keyType} cert (${probeResult.cached ? 'cached' : `${probeResult.probeRttMs}ms`}, ${daysLeft}d left)`
          );
        } else {
          effectiveHash = '';
          appendConsole(`[WT] Remote sidecar uses CA-signed/standard TLS (${probeResult.keyType}); skipping cert hash pinning.`);
        }
      } else if (
        state.wtConfig.fallbackCertHashBase64 &&
        (targetWtUrl === normalizeWtUrl(state.wtConfig.wtUrl) ||
          (state.defaultWtConfig.wtUrlFallback &&
            targetWtUrl.startsWith(new URL(normalizeWtUrl(state.defaultWtConfig.wtUrlFallback, 29070)).origin)))
      ) {
        effectiveHash = state.wtConfig.fallbackCertHashBase64;
      }
    }

    state.net.effectiveHash = effectiveHash;
    appendConsole(`[WT] Opening WebTransport session to ${targetWtUrl}...`);
    try {
      return await openWebTransportSession(
        targetWtUrl,
        effectiveHash,
        parsed.ipTuple,
        parsed.port,
        timeoutMs
      );
    } catch (firstErr) {
      // If a cached probed hash just went stale due to sidecar cert rotation, re-probe once.
      if (!manualHash && probeResult && !probeResult.unavailable && probeResult.cached) {
        appendConsole('[WT] Cached cert hash rejected; refreshing on-demand probe...');
        const freshProbe = await probeWtCertificate(targetWtUrl, { refresh: true });
        if (freshProbe && !freshProbe.unavailable) {
          state.net.lastProbe = freshProbe;
          const freshHash = freshProbe.requiresHash ? (freshProbe.certHashBase64 || '') : '';
          if (freshHash !== effectiveHash) {
            appendConsole('[WT] Detected rotated remote certificate; retrying WebTransport...');
            effectiveHash = freshHash;
            state.net.effectiveHash = effectiveHash;
            return await openWebTransportSession(
              targetWtUrl,
              effectiveHash,
              parsed.ipTuple,
              parsed.port,
              timeoutMs
            );
          }
        }
      }
      if (viaProxy) {
        const err = new Error(
          'Gateway rejected remote server proxy (remote-to-remote proxying is LAN-only; connect to a local server or use that server\'s own WebTransport sidecar URL).'
        );
        err.cause = firstErr;
        throw err;
      }
      throw firstErr;
    }
  }

  const JOIN_STEP_ORDER = ['transport', 'mapcache', 'handshake', 'loading', 'entering'];

  function waitNextPaint() {
    return new Promise((resolve) => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => setTimeout(resolve, 0));
      } else {
        setTimeout(resolve, 16);
      }
    });
  }

  function formatMbShort(bytes) {
    const mb = Math.max(0, Number(bytes) || 0) / 1048576;
    return mb >= 10 ? `${mb.toFixed(1)} MB` : `${mb.toFixed(2)} MB`;
  }

  function buildJoinSubdetail(st) {
    const j = state.joinUi;
    const parts = [];
    if (j.subdetail) {
      parts.push(j.subdetail);
    } else if (j.mode === 'boot') {
      if (prefetchState.tier1Total > 0) {
        parts.push(`Core assets: ${prefetchState.tier1Done}/${prefetchState.tier1Total}`);
      } else if (idbKnownChunkKeys.size > 0) {
        parts.push(`Local cache: ${idbKnownChunkKeys.size} chunks`);
      }
    } else {
      const modBytesNow = (window.Module && Number(window.Module._pk3BytesTransferred)) || 0;
      const deltaBytes = Math.max(0, modBytesNow - (j.syncBytesAtStart || 0));
      if (deltaBytes > 0) {
        parts.push(`Streamed ${formatMbShort(deltaBytes)}`);
      } else if (prefetchState.tier1Total > 0) {
        parts.push(`Core assets: ${prefetchState.tier1Done}/${prefetchState.tier1Total}`);
      }
      if (state.net.packetsSent > 0 || state.net.packetsRecv > 0) {
        parts.push(`WT TX:${state.net.packetsSent} RX:${state.net.packetsRecv}`);
      }
    }
    if (j.mode !== 'boot' && state.pointerLocked) {
      parts.push('Press Esc to unlock & cancel');
    }
    return parts.join(' · ');
  }

  function renderJoinOverlay(stOpt) {
    const overlay = document.getElementById('join-overlay');
    if (!overlay) return;
    const j = state.joinUi;
    const visible = j.mode !== 'hidden';
    overlay.hidden = !visible;
    if (!visible) return;

    const titleEl = document.getElementById('join-overlay-title');
    const subEl = document.getElementById('join-overlay-subtitle');
    const modPill = document.getElementById('join-mod-pill');
    const barEl = document.getElementById('join-progress-bar');
    const statusEl = document.getElementById('join-status-text');
    const pctEl = document.getElementById('join-pct-text');
    const elapsedEl = document.getElementById('join-elapsed-text');
    const stepsEl = document.getElementById('join-steps');
    const subdetailEl = document.getElementById('join-subdetail');
    const cancelBtn = document.getElementById('btn-join-cancel');

    if (modPill) {
      const activeMod = state.clientMod === CLIENT_MOD_OPENJK ? CLIENT_MOD_OPENJK : CLIENT_MOD_NEWMOD;
      modPill.textContent = getClientModDisplayName(activeMod);
      modPill.classList.toggle('is-openjk', activeMod === CLIENT_MOD_OPENJK);
    }

    if (titleEl) {
      titleEl.textContent = '';
      if (j.mode === 'boot') {
        titleEl.textContent = `Loading ${getClientModDisplayName(state.clientMod)}`;
      } else if (j.mode === 'mapchange') {
        titleEl.textContent = j.mapName ? `Loading ${j.mapName}` : 'Loading Next Map';
      } else if (j.serverName) {
        appendJkaColoredText(titleEl, j.serverName);
      } else if (j.serverAddr) {
        titleEl.textContent = j.serverAddr;
      } else {
        titleEl.textContent = 'Joining Server';
      }
    }

    if (subEl) {
      if (j.mode === 'boot') {
        subEl.textContent = 'Preparing WebAssembly engine & cached assets';
      } else {
        const subParts = [];
        if (j.mapName) subParts.push(`Map: ${j.mapName}`);
        if (j.serverAddr) subParts.push(j.serverAddr);
        subEl.textContent = subParts.join(' · ') || 'Connecting via WebTransport…';
      }
    }

    if (barEl) {
      if (typeof j.pct === 'number' && Number.isFinite(j.pct)) {
        const clamped = Math.max(0, Math.min(100, Math.round(j.pct)));
        barEl.value = clamped;
        if (pctEl) pctEl.textContent = `${clamped}%`;
      } else {
        barEl.removeAttribute('value');
        if (pctEl) pctEl.textContent = '';
      }
    }

    if (statusEl) {
      statusEl.textContent = j.statusText || 'Loading…';
    }

    if (elapsedEl) {
      const sec = Math.max(0, (performance.now() - j.startedAt) / 1000).toFixed(1);
      const txt = `${sec}s`;
      if (j.lastElapsedText !== txt) {
        j.lastElapsedText = txt;
        elapsedEl.textContent = txt;
      }
    }

    if (stepsEl) {
      const showSteps = j.mode === 'joining' || j.mode === 'mapchange';
      stepsEl.hidden = !showSteps;
      if (showSteps) {
        const curIdx = JOIN_STEP_ORDER.indexOf(j.step);
        for (const li of stepsEl.querySelectorAll('li[data-join-step]')) {
          const stepId = li.getAttribute('data-join-step') || '';
          const idx = JOIN_STEP_ORDER.indexOf(stepId);
          li.classList.toggle('is-done', idx >= 0 && curIdx >= 0 && idx < curIdx);
          li.classList.toggle('is-active', idx >= 0 && idx === curIdx);
        }
      }
    }

    if (subdetailEl) {
      subdetailEl.textContent = buildJoinSubdetail(stOpt);
    }

    if (cancelBtn) {
      cancelBtn.hidden = j.mode === 'boot';
      cancelBtn.textContent = j.mode === 'mapchange' ? 'Disconnect' : 'Cancel';
    }
  }

  function stopJoinOverlayLoop() {
    if (state.joinUi.rafId) {
      cancelAnimationFrame(state.joinUi.rafId);
      state.joinUi.rafId = 0;
    }
  }

  function syncJoinOverlayWithEngine(st) {
    const j = state.joinUi;
    if (!st || (j.mode !== 'joining' && j.mode !== 'mapchange')) return;

    if (st.mapname && st.state >= 5) {
      j.mapName = st.mapname;
    }

    // Only let engine states drive progress once transport + map pre-cache have handed off
    // to JK_ConnectServer (or during mid-match map changes).
    const engineDriven =
      j.mode === 'mapchange' ||
      j.step === 'handshake' ||
      j.step === 'loading' ||
      j.step === 'entering';
    if (!engineDriven) {
      renderJoinOverlay(st);
      return;
    }

    if (st.state === 3) {
      j.step = 'handshake';
      j.pct = Math.max(j.pct || 0, 64);
      const tries = st.connectPacketCount > 1 ? ` (attempt #${st.connectPacketCount})` : '';
      j.statusText = `Connecting to server${tries}…`;
      j.subdetail = '';
    } else if (st.state === 4) {
      j.step = 'handshake';
      j.pct = Math.max(j.pct || 0, 70);
      j.statusText = 'Authenticating server challenge…';
      j.subdetail = '';
    } else if (st.state === 5) {
      j.step = 'loading';
      j.pct = Math.max(j.pct || 0, 76);
      j.statusText = j.mapName
        ? `Connected — receiving gamestate & loading ${j.mapName}…`
        : 'Connected — receiving gamestate & loading map…';
      j.subdetail = '';
    } else if (st.state === 6) {
      j.step = 'loading';
      j.pct = Math.max(j.pct || 0, j.fastDlFile ? 80 : 86);
      j.statusText = j.fastDlFile
        ? `Downloading ${j.fastDlFile} from server FastDL…`
        : j.mapName
          ? `Loading ${j.mapName}, textures & WebGL shaders…`
          : 'Loading map, textures & WebGL shaders…';
      j.subdetail = '';
    } else if (st.state === 7) {
      j.step = 'entering';
      j.pct = Math.max(j.pct || 0, 94);
      j.statusText = 'Entering match — waiting for first snapshot…';
      j.subdetail = '';
    } else if (st.state === 8 && (st.snapValid || st.frameCount > 0)) {
      j.step = 'entering';
      j.pct = 100;
      j.statusText = 'In match!';
      hideJoinOverlay();
      updateResumeBanner(st);
      return;
    }

    renderJoinOverlay(st);
  }

  function startJoinOverlayLoop() {
    if (state.joinUi.rafId) return;
    const tick = (now) => {
      const j = state.joinUi;
      if (j.mode === 'hidden') {
        j.rafId = 0;
        return;
      }
      const elapsedEl = document.getElementById('join-elapsed-text');
      if (elapsedEl) {
        const txt = `${Math.max(0, (now - j.startedAt) / 1000).toFixed(1)}s`;
        if (j.lastElapsedText !== txt) {
          j.lastElapsedText = txt;
          elapsedEl.textContent = txt;
        }
      }
      if ((j.mode === 'joining' || j.mode === 'mapchange') && state.engineReady) {
        if (now - j.lastPollMs >= 60) {
          j.lastPollMs = now;
          const st = getLiveStatus();
          syncJoinOverlayWithEngine(st);
        }
      }
      if (state.joinUi.mode !== 'hidden') {
        j.rafId = requestAnimationFrame(tick);
      } else {
        j.rafId = 0;
      }
    };
    state.joinUi.rafId = requestAnimationFrame(tick);
  }

  function showBootProgress(pct, statusText, subdetail = '') {
    const j = state.joinUi;
    if (j.mode === 'joining' || j.mode === 'mapchange') return;
    if (j.mode !== 'boot') {
      j.mode = 'boot';
      j.startedAt = performance.now();
    }
    j.pct = pct;
    j.statusText = statusText;
    j.subdetail = subdetail;
    renderJoinOverlay();
    startJoinOverlayLoop();
  }

  function beginJoinOverlay({ mode = 'joining', serverName = '', serverAddr = '', mapName = '', step = 'transport', pct = 6, statusText = 'Connecting…' } = {}) {
    const j = state.joinUi;
    j.mode = mode;
    j.startedAt = performance.now();
    j.lastPollMs = 0;
    j.lastElapsedText = '';
    j.serverName = serverName || '';
    j.serverAddr = serverAddr || '';
    j.mapName = mapName || '';
    j.step = step;
    j.pct = pct;
    j.statusText = statusText;
    j.subdetail = '';
    j.fastDlFile = '';
    j.syncBytesAtStart = (window.Module && Number(window.Module._pk3BytesTransferred)) || 0;
    renderJoinOverlay();
    startJoinOverlayLoop();
    updateResumeBanner();
  }

  function updateJoinOverlay(patch) {
    const j = state.joinUi;
    if (j.mode === 'hidden') return;
    if (patch && typeof patch === 'object') {
      if (patch.step !== undefined) j.step = patch.step;
      if (patch.pct !== undefined) j.pct = patch.pct;
      if (patch.statusText !== undefined) j.statusText = patch.statusText;
      if (patch.subdetail !== undefined) j.subdetail = patch.subdetail;
      if (patch.mapName !== undefined) j.mapName = patch.mapName;
      if (patch.serverName !== undefined) j.serverName = patch.serverName;
      if (patch.serverAddr !== undefined) j.serverAddr = patch.serverAddr;
    }
    renderJoinOverlay();
  }

  function hideJoinOverlay() {
    const j = state.joinUi;
    j.mode = 'hidden';
    j.fastDlFile = '';
    j.subdetail = '';
    stopJoinOverlayLoop();
    const overlay = document.getElementById('join-overlay');
    if (overlay) overlay.hidden = true;
  }

  async function cancelActiveJoin() {
    const j = state.joinUi;
    j.gen += 1;
    if (j.abortCtrl) {
      try {
        j.abortCtrl.abort();
      } catch (_) {}
      j.abortCtrl = null;
    }
    hideJoinOverlay();
    state.net.lastError = '';
    try {
      await disconnectFromServer();
    } catch (_) {}
    openConnectDialog();
  }

  async function prefetchMapBeforeJoin(mapName, signal, joinGen) {
    const cleanMap = String(mapName || '').trim();
    if (!cleanMap || (signal && signal.aborted) || state.joinUi.gen !== joinGen) return;

    updateJoinOverlay({
      step: 'mapcache',
      pct: 22,
      statusText: `Checking cache for ${cleanMap}…`,
      subdetail: '',
    });
    await waitNextPaint();
    if ((signal && signal.aborted) || state.joinUi.gen !== joinGen) return;

    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const onParentAbort = () => {
      if (ac) ac.abort();
    };
    if (signal && ac) signal.addEventListener('abort', onParentAbort, { once: true });
    const metaTimer = ac ? setTimeout(() => ac.abort(), 2500) : null;

    let data = null;
    try {
      const resp = await fetch(`/api/map-prefetch-ranges?map=${encodeURIComponent(cleanMap)}`, {
        cache: 'no-store',
        signal: ac ? ac.signal : signal,
      });
      if (resp.ok) {
        data = await resp.json();
      }
    } catch (_) {
      data = null;
    } finally {
      if (metaTimer !== null) clearTimeout(metaTimer);
      if (signal && ac) signal.removeEventListener('abort', onParentAbort);
    }

    if ((signal && signal.aborted) || state.joinUi.gen !== joinGen) return;

    if (!data || !data.ok || !data.found || !Array.isArray(data.spans) || data.spans.length === 0) {
      updateJoinOverlay({
        step: 'mapcache',
        pct: 58,
        statusText: `Map ${cleanMap} will stream from server on join`,
        subdetail: '',
      });
      return;
    }

    const pk3Name = String(data.pk3 || '');
    const totalChunksAll = Number(data.totalChunks || 0);
    const totalBytesAll = Number(data.totalBytes || 0);
    const mapLabel = data.isCustomPk3 ? pk3Name : `${data.map || cleanMap}`;

    // 1. Pre-cache the PK3 Central Directory if not yet in memCdCache (saves a sync XHR on open)
    if (pk3Name && data.cdSize > 0 && data.cdOffset >= 0) {
      const cdStart = Number(data.cdOffset);
      const cdEnd = cdStart + Number(data.cdSize) - 1;
      const cdKey = makeCdKey(pk3Name, cdStart, cdEnd);
      if (!memCdCache.has(cdKey)) {
        try {
          const cdResp = await fetch(`/base/${encodeURIComponent(pk3Name)}`, {
            headers: { Range: `bytes=${cdStart}-${cdEnd}` },
            signal,
          });
          if (cdResp.ok || cdResp.status === 206) {
            const cdBytes = new Uint8Array(await cdResp.arrayBuffer());
            if (cdBytes.length > 0) {
              memCdCache.set(cdKey, cdBytes);
              enqueueIdbStore([[cdKey, cdBytes]]);
            }
          }
        } catch (_) {}
      }
    }
    if ((signal && signal.aborted) || state.joinUi.gen !== joinGen) return;

    // 2. Respect unpinned RAM headroom so we never evict pinned Tier 1 combat chunks
    const maxMapChunks = Math.max(48, pk3CacheBudget.memCapChunks - pinnedTier1Keys.size - 8);
    const idbKeys = [];
    const missingByPk3 = new Map(); // pk3 -> [{ startChunk, endChunk, endByte }]
    let inRamChunks = 0;
    let plannedChunks = 0;

    for (const sp of data.spans) {
      if (!sp || !sp.pk3) continue;
      const sC = Number(sp.startChunk);
      const eC = Number(sp.endChunk);
      const spEndByte = Number(sp.endByte);
      let runStart = -1;
      let runEnd = -1;
      const flushRun = () => {
        if (runStart === -1) return;
        let arr = missingByPk3.get(sp.pk3);
        if (!arr) {
          arr = [];
          missingByPk3.set(sp.pk3, arr);
        }
        arr.push({ pk3: sp.pk3, startChunk: runStart, endChunk: runEnd, endByte: spEndByte });
        runStart = -1;
        runEnd = -1;
      };

      for (let c = sC; c <= eC; c++) {
        if (plannedChunks >= maxMapChunks) break;
        plannedChunks += 1;
        const key = makeChunkKey(sp.pk3, c);
        if (lruHasChunk(sp.pk3, c)) {
          flushRun();
          inRamChunks += 1;
        } else if (idbKnownChunkKeys.has(key)) {
          flushRun();
          idbKeys.push(key);
        } else {
          if (runStart === -1) runStart = c;
          runEnd = c;
        }
      }
      flushRun();
      if (plannedChunks >= maxMapChunks) break;
    }

    const totalWorkChunks = Math.max(1, plannedChunks);
    let doneChunks = inRamChunks;
    let fetchedBytes = 0;
    let hydratedCount = 0;

    const reportMapPct = (verb) => {
      const frac = Math.min(1, doneChunks / totalWorkChunks);
      const pct = 22 + frac * 36; // 22% -> 58%
      const doneBytesEst = Math.min(totalBytesAll, Math.round(frac * totalBytesAll));
      const detail =
        totalBytesAll > 0
          ? `${formatMbShort(doneBytesEst)} / ${formatMbShort(totalBytesAll)} (${Math.round(frac * 100)}%)`
          : `${doneChunks}/${totalWorkChunks} chunks`;
      updateJoinOverlay({
        step: 'mapcache',
        pct,
        statusText: `${verb} ${mapLabel}…`,
        subdetail: detail,
      });
    };

    // 3. Hydrate IDB-resident map chunks into RAM
    if (idbKeys.length > 0) {
      reportMapPct('Loading cached');
      for (let i = 0; i < idbKeys.length; i += 16) {
        if ((signal && signal.aborted) || state.joinUi.gen !== joinGen) return;
        const sliceKeys = idbKeys.slice(i, i + 16);
        const loaded = await loadChunksFromIDB(sliceKeys);
        if ((signal && signal.aborted) || state.joinUi.gen !== joinGen) return;
        for (const k of sliceKeys) {
          const bytes = loaded.get(k);
          if (bytes && bytes.length > 0) {
            lruPutChunkByKey(k, bytes, { pin: false });
            hydratedCount += 1;
          }
          doneChunks += 1;
        }
        reportMapPct('Loading cached');
      }
    }

    // 4. Download missing map spans in 4-way parallel async fetch()
    const downloadJobs = [];
    for (const spansArr of missingByPk3.values()) {
      for (const item of spansArr) {
        downloadJobs.push(item);
      }
    }

    if (downloadJobs.length > 0) {
      reportMapPct('Downloading');
      let nextIdx = 0;
      const workerFn = async () => {
        while (true) {
          if ((signal && signal.aborted) || state.joinUi.gen !== joinGen) return;
          const idx = nextIdx++;
          if (idx >= downloadJobs.length) return;
          const job = downloadJobs[idx];
          const reqStart = job.startChunk * PK3_CHUNK_SIZE;
          const reqEnd = Math.min(job.endByte, (job.endChunk + 1) * PK3_CHUNK_SIZE - 1);
          try {
            const resp = await fetch(`/base/${encodeURIComponent(job.pk3)}`, {
              headers: { Range: `bytes=${reqStart}-${reqEnd}` },
              signal,
            });
            if (!resp.ok && resp.status !== 206) continue;
            const raw = new Uint8Array(await resp.arrayBuffer());
            if ((signal && signal.aborted) || state.joinUi.gen !== joinGen) return;
            const batch = [];
            for (let c = job.startChunk; c <= job.endChunk; c++) {
              const off = (c - job.startChunk) * PK3_CHUNK_SIZE;
              if (off >= raw.length) break;
              const slice = raw.slice(off, Math.min(off + PK3_CHUNK_SIZE, raw.length));
              const key = makeChunkKey(job.pk3, c);
              lruPutChunkByKey(key, slice, { pin: false });
              batch.push([key, slice]);
              doneChunks += 1;
            }
            fetchedBytes += raw.byteLength;
            enqueueIdbStore(batch);
            reportMapPct('Downloading');
          } catch (_) {
            if (signal && signal.aborted) return;
          }
        }
      };
      const workers = [];
      const conc = Math.min(4, downloadJobs.length);
      for (let i = 0; i < conc; i++) workers.push(workerFn());
      await Promise.all(workers);
    }

    if ((signal && signal.aborted) || state.joinUi.gen !== joinGen) return;

    const summary =
      fetchedBytes > 0
        ? `Downloaded ${formatMbShort(fetchedBytes)} for ${mapLabel}`
        : hydratedCount > 0 || inRamChunks > 0
          ? `${mapLabel} ready from cache (${totalChunksAll} chunks)`
          : `${mapLabel} ready`;
    appendConsole(`[MapCache] ${summary}`);
    updateJoinOverlay({
      step: 'mapcache',
      pct: 58,
      statusText: summary,
      subdetail: '',
    });
  }

  async function connectToServer(opts) {
    abortClientPings();
    const merged = Object.assign({}, state.wtConfig, opts || {});
    if (typeof WebTransport === 'undefined') {
      throw new Error('This browser does not support WebTransport.');
    }

    const joinGen = ++state.joinUi.gen;
    if (state.joinUi.abortCtrl) {
      try {
        state.joinUi.abortCtrl.abort();
      } catch (_) {}
    }
    const joinAbortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
    state.joinUi.abortCtrl = joinAbortCtrl;
    const joinSignal = joinAbortCtrl ? joinAbortCtrl.signal : null;

    await closeTransport();

    const plan = resolveConnectionPlan(merged.wtUrl, merged.serverAddr);
    let activeWtUrl = plan.wtUrl;
    const parsed = plan.parsedServer;
    const knownSrv = state.serverBrowser.servers.find(
      (s) => s.address.toLowerCase() === parsed.canonical.toLowerCase()
    );
    const displayServerName = (opts && opts.serverName) || (knownSrv && (knownSrv.name || knownSrv.cleanName)) || parsed.canonical;
    const initialMapName = (opts && opts.mapName) || (knownSrv && knownSrv.map) || '';

    beginJoinOverlay({
      mode: 'joining',
      serverName: displayServerName,
      serverAddr: parsed.canonical,
      mapName: initialMapName,
      step: 'transport',
      pct: 8,
      statusText: `Probing TLS certificate for ${parsed.canonical}…`,
    });
    await waitNextPaint();
    if ((joinSignal && joinSignal.aborted) || state.joinUi.gen !== joinGen) {
      throw Object.assign(new Error('Join cancelled'), { cancelled: true });
    }

    const manualHash = (opts && typeof opts.certHashBase64 === 'string')
      ? opts.certHashBase64.trim()
      : (state.wtConfig.certHashBase64 || '').trim();
    const playerName = merged.playerName;

    state.net.manualClose = false;
    state.net.wasReady = false;
    state.net.manualHash = manualHash;
    state.net.effectiveHash = manualHash;
    state.net.redialCount = 0;
    state.net.redialSuccessCount = 0;
    state.net.lastRedialMs = 0;
    state.net.lastCloseCode = null;
    state.net.lastCloseReason = '';
    state.net.wtUrl = activeWtUrl;
    state.net.targetAddr = parsed.canonical;
    state.net.targetIp = parsed.ipTuple;
    state.net.targetPort = parsed.port;
    state.net.viaProxy = plan.viaProxy;
    state.net.lanBypassActive = Boolean(plan.lanBypass);
    state.net.lanFallbackUsed = false;
    state.net.packetsSent = 0;
    state.net.packetsRecv = 0;
    state.net.streamsSent = 0;
    state.net.streamsRecv = 0;
    state.net.bytesSent = 0;
    state.net.bytesRecv = 0;
    state.net.lastError = '';
    state.net.lastProbe = null;
    state.net.connecting = true;

    let session;
    const hasFallback = Boolean(plan.fallbackWtUrl && plan.fallbackWtUrl !== activeWtUrl);
    try {
      updateJoinOverlay({
        step: 'transport',
        pct: 14,
        statusText: `Opening WebTransport session…`,
      });
      session = await openTransportWithProbe(
        activeWtUrl,
        manualHash,
        parsed,
        plan.viaProxy,
        hasFallback ? 3500 : WT_CONNECT_TIMEOUT_MS
      );
    } catch (primaryErr) {
      if (!hasFallback) {
        state.net.connecting = false;
        hideJoinOverlay();
        throw primaryErr;
      }
      const reason = primaryErr && primaryErr.message ? primaryErr.message : String(primaryErr);
      appendConsole(`[WT] LAN gateway unreachable (${activeWtUrl}: ${reason}); falling back to ${plan.fallbackWtUrl}...`);
      updateJoinOverlay({
        step: 'transport',
        pct: 16,
        statusText: 'LAN gateway unreachable; trying public gateway…',
      });
      await closeTransport();
      state.net.manualClose = false;
      state.net.wasReady = false;
      activeWtUrl = plan.fallbackWtUrl;
      state.net.wtUrl = activeWtUrl;
      state.net.lanBypassActive = false;
      state.net.lanFallbackUsed = true;
      state.net.connecting = true;
      try {
        session = await openTransportWithProbe(
          activeWtUrl,
          manualHash,
          parsed,
          plan.viaProxy,
          WT_CONNECT_TIMEOUT_MS
        );
      } catch (fallbackErr) {
        state.net.connecting = false;
        hideJoinOverlay();
        throw fallbackErr;
      }
    }

    if ((joinSignal && joinSignal.aborted) || state.joinUi.gen !== joinGen) {
      await closeTransport();
      throw Object.assign(new Error('Join cancelled'), { cancelled: true });
    }

    const stillCurrent = session.usingWorker
      ? state.net.worker === session.handle && state.net.workerSessionId === session.sid
      : state.net.transport === session.handle;
    if (!stillCurrent) {
      hideJoinOverlay();
      return;
    }

    state.net.ready = true;
    state.net.wasReady = true;
    state.net.connecting = false;
    state.net.sessionStartedAt = Date.now();
    syncBackgroundKeepaliveTimer();

    const modeTag = session.usingWorker ? 'worker' : 'main-thread';
    appendConsole(
      `[WT] Session ready (${modeTag}, maxDatagramSize=${session.maxDatagramSize}B, hwm=${session.hwmApplied ? '32' : 'default'}). Connecting OpenJK to ${parsed.canonical}...`
    );

    // Pre-cache the target server's map PK3 / BSP chunks asynchronously in parallel before
    // JK_ConnectServer triggers CG_Init so the progress bar animates smoothly and CG_Init
    // avoids blocking sequential sync XHRs.
    await prefetchMapBeforeJoin(initialMapName, joinSignal, joinGen);

    if ((joinSignal && joinSignal.aborted) || state.joinUi.gen !== joinGen) {
      await closeTransport();
      throw Object.assign(new Error('Join cancelled'), { cancelled: true });
    }

    state.joinUi.syncBytesAtStart = (window.Module && Number(window.Module._pk3BytesTransferred)) || 0;
    updateJoinOverlay({
      step: 'handshake',
      pct: 62,
      statusText: `Connecting to ${parsed.canonical}…`,
      subdetail: '',
    });
    await waitNextPaint();
    if ((joinSignal && joinSignal.aborted) || state.joinUi.gen !== joinGen) {
      await closeTransport();
      throw Object.assign(new Error('Join cancelled'), { cancelled: true });
    }

    // Flush any queued packets
    const queued = state.net.outboundQueue.splice(0);
    for (const pkt of queued) {
      sendPayloadOverTransport(pkt);
    }

    if (playerName && playerName.trim()) {
      const safeName = playerName.trim().replace(/[";\r\n]/g, '');
      execCommand(`name "${safeName}"`);
    }
    const serverPassword = (typeof merged.password === 'string' ? merged.password : '').replace(/[";\r\n]/g, '');
    if (serverPassword) {
      execCommand(`password "${serverPassword}"`);
    } else if (opts && typeof opts.password === 'string') {
      execCommand('password ""');
    }

    // Issue OpenJK connect command
    callWasm('JK_ConnectServer', 'number', ['string'], [parsed.canonical]);

    // Remember server in Recent Servers list
    recordRecentServer({
      address: parsed.canonical,
      name: knownSrv ? knownSrv.name : parsed.canonical,
      cleanName: knownSrv ? knownSrv.cleanName : parsed.canonical,
      map: knownSrv ? knownSrv.map : '',
      gametypeLabel: knownSrv ? knownSrv.gametypeLabel : '',
    });
  }

  async function disconnectFromServer() {
    state.net.manualClose = true;
    state.net.wasReady = false;
    cancelTransportRedial();
    releaseAllTouchInputs();
    callWasm('JK_Disconnect', null, [], []);
    // Allow 2-3 Com_Frame ticks so CL_Disconnect can transmit its reliable
    // "disconnect" commands to the server before tearing down the QUIC session.
    await new Promise((resolve) => setTimeout(resolve, 90));
    await closeTransport();
    hideJoinOverlay();
    exitPointerLockSafe();
    updateHud();
  }

  // =========================================================================
  // 6. Pointer Lock, Fullscreen, Resize, Mobile Orientation & Touch Controls
  // =========================================================================
  let touchMovePointerId = null;
  let touchMoveOriginX = 0;
  let touchMoveOriginY = 0;
  let touchLookPointerId = null;
  let touchLookLastX = 0;
  let touchLookLastY = 0;
  const STICK_MAX_RADIUS = 46;
  const STICK_DEADZONE = 0.12;

  function normalizeClientMod(raw) {
    const val = String(raw || '').trim().toLowerCase();
    if (val === 'newmod') return CLIENT_MOD_NEWMOD;
    if (val === 'openjk' || val === 'vanilla' || val === 'custom' || val === 'client' || val === 'dan' || val === 'base') {
      return CLIENT_MOD_OPENJK;
    }
    return '';
  }

  function getClientModDisplayName(mod) {
    return mod === CLIENT_MOD_OPENJK ? "OpenJK (Dan's Mod)" : 'NewMod';
  }

  function resolveInitialClientMod(urlParams) {
    const explicitMod = normalizeClientMod(urlParams.get('mod'));
    if (explicitMod) return explicitMod;

    const legacyNewmod = (urlParams.get('newmod') || '').trim().toLowerCase();
    if (legacyNewmod === '1' || legacyNewmod === 'true' || legacyNewmod === 'yes') {
      return CLIENT_MOD_NEWMOD;
    }
    if (legacyNewmod === '0' || legacyNewmod === 'false' || legacyNewmod === 'no') {
      return CLIENT_MOD_OPENJK;
    }

    try {
      const saved = JSON.parse(localStorage.getItem('openjk_live_prefs_v1') || 'null');
      const savedMod = normalizeClientMod(saved && saved.clientMod);
      if (savedMod) return savedMod;
    } catch (_) {}

    return CLIENT_MOD_NEWMOD;
  }

  function peekPendingModSwitchConnect() {
    try {
      const raw = sessionStorage.getItem(MOD_SWITCH_CONNECT_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object') return null;
      if (typeof data.ts === 'number' && Date.now() - data.ts > 45000) {
        sessionStorage.removeItem(MOD_SWITCH_CONNECT_KEY);
        return null;
      }
      return data;
    } catch (_) {
      return null;
    }
  }

  function consumePendingModSwitchConnect() {
    const data = peekPendingModSwitchConnect();
    try {
      sessionStorage.removeItem(MOD_SWITCH_CONNECT_KEY);
    } catch (_) {}
    return data;
  }

  function syncClientModUI() {
    const activeMod = state.clientMod === CLIENT_MOD_OPENJK ? CLIENT_MOD_OPENJK : CLIENT_MOD_NEWMOD;
    const selectedMod = state.selectedClientMod === CLIENT_MOD_OPENJK ? CLIENT_MOD_OPENJK : CLIENT_MOD_NEWMOD;
    const optNewmod = document.getElementById('mod-opt-newmod');
    const optOpenjk = document.getElementById('mod-opt-openjk');
    if (optNewmod) optNewmod.checked = selectedMod === CLIENT_MOD_NEWMOD;
    if (optOpenjk) optOpenjk.checked = selectedMod === CLIENT_MOD_OPENJK;

    const badge = document.getElementById('dialog-mod-badge');
    if (badge) {
      badge.textContent = getClientModDisplayName(activeMod);
      badge.classList.toggle('is-openjk', activeMod === CLIENT_MOD_OPENJK);
    }

    const statusEl = document.getElementById('mod-picker-status');
    const switchBtn = document.getElementById('btn-switch-mod');
    const isPendingSwitch = selectedMod !== activeMod;
    if (statusEl) {
      statusEl.textContent = isPendingSwitch ? 'Reloads client, or click Join' : 'Active runtime';
      statusEl.classList.toggle('is-active', !isPendingSwitch);
      statusEl.classList.toggle('is-pending', isPendingSwitch);
    }
    if (switchBtn) {
      switchBtn.hidden = !isPendingSwitch;
      switchBtn.textContent =
        selectedMod === CLIENT_MOD_OPENJK ? 'Switch to OpenJK' : 'Switch to NewMod';
    }
  }

  function switchClientMod(
    targetMod,
    { autoConnect = false, serverAddr = '', wtUrl = '', certHashBase64 = '' } = {}
  ) {
    const nextMod = normalizeClientMod(targetMod) || CLIENT_MOD_NEWMOD;
    state.selectedClientMod = nextMod;
    savePreferences({ clientMod: nextMod });

    try {
      if (autoConnect) {
        sessionStorage.setItem(
          MOD_SWITCH_CONNECT_KEY,
          JSON.stringify({
            serverAddr: String(serverAddr || state.wtConfig.serverAddr || '').trim(),
            wtUrl: String(wtUrl || state.wtConfig.wtUrl || '').trim(),
            certHashBase64: String(certHashBase64 || state.wtConfig.certHashBase64 || '').trim(),
            ts: Date.now(),
          })
        );
      } else {
        sessionStorage.removeItem(MOD_SWITCH_CONNECT_KEY);
      }
    } catch (_) {}

    try {
      checkpointActiveDemo({ sync: true });
      scheduleIdbfsFlush();
    } catch (_) {}

    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.delete('newmod');
    nextUrl.searchParams.delete('autoconnect');
    if (nextMod === CLIENT_MOD_NEWMOD) {
      nextUrl.searchParams.delete('mod');
    } else {
      nextUrl.searchParams.set('mod', CLIENT_MOD_OPENJK);
      nextUrl.searchParams.delete('vm_newmod');
    }

    const nextHref = nextUrl.toString();
    if (nextHref === window.location.href) {
      window.location.reload();
    } else {
      window.location.assign(nextHref);
    }
  }

  function savePreferences({ clientMod } = {}) {
    try {
      const wtUrl = (document.getElementById('input-wt-url')?.value || state.wtConfig.wtUrl || '').trim();
      const serverAddr = (document.getElementById('input-server-addr')?.value || state.wtConfig.serverAddr || '').trim();
      const playerName = (document.getElementById('input-player-name')?.value || state.wtConfig.playerName || 'WebPadawan').trim();
      const passEl = document.getElementById('input-password');
      const password = passEl ? passEl.value.trim() : state.wtConfig.password;
      const savedMod = normalizeClientMod(clientMod) || state.clientMod || CLIENT_MOD_NEWMOD;
      state.wtConfig.wtUrl = wtUrl;
      state.wtConfig.serverAddr = serverAddr;
      state.wtConfig.playerName = playerName;
      state.wtConfig.password = password;
      localStorage.setItem('openjk_default_pw_v1', '1');
      localStorage.setItem(
        'openjk_live_prefs_v1',
        JSON.stringify({
          wtUrl,
          serverAddr,
          playerName,
          password,
          clientMod: savedMod,
          touchSens: state.touchSens,
          autoDemo: state.autoDemo,
          prefetchEnabled: state.prefetchEnabled,
          rawMouse: state.rawMouse,
          macDeaccel: state.macDeaccel.enabled,
          macTrackingNotch: state.macDeaccel.trackingNotch,
          macEffectiveRateHz: state.macDeaccel.effectiveRateHz,
        })
      );
    } catch (_) {}
  }

  function detectMobileMode() {
    if (state.mobileOverride !== null) {
      return state.mobileOverride;
    }
    const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    const hasTouch = (navigator.maxTouchPoints || 0) > 0 || 'ontouchstart' in window;
    return Boolean(coarse && hasTouch);
  }

  function isViewportPortrait() {
    const w = (window.visualViewport && window.visualViewport.width) || window.innerWidth || 0;
    const h = (window.visualViewport && window.visualViewport.height) || window.innerHeight || 0;
    return h > w;
  }

  function resetStickVisual() {
    touchMovePointerId = null;
    const stickBase = document.getElementById('touch-stick-base');
    const stickKnob = document.getElementById('touch-stick-knob');
    if (stickBase) {
      stickBase.classList.remove('active');
      stickBase.style.left = '';
      stickBase.style.top = '';
      stickBase.style.bottom = '';
    }
    if (stickKnob) {
      stickKnob.style.transform = 'translate3d(0px, 0px, 0)';
    }
  }

  function releaseAllTouchInputs() {
    resetStickVisual();
    touchLookPointerId = null;
    if (state.activeTouchButtons.size > 0) {
      const cmdsToRelease = new Set();
      for (const entry of state.activeTouchButtons.values()) {
        if (entry.el) entry.el.classList.remove('pressed');
        if (entry.holdCmd) cmdsToRelease.add(entry.holdCmd);
      }
      state.activeTouchButtons.clear();
      for (const cmd of cmdsToRelease) {
        execCommand(`-${cmd}`);
      }
    }
    callWasm('JK_TouchReset', null, [], []);
  }

  function sendTouchMove(forward, right) {
    state.lastTouchMove.forward = forward;
    state.lastTouchMove.right = right;
    callWasm('JK_TouchMove', null, ['number', 'number'], [forward, right]);
  }

  function sendTouchLookDelta(dx, dy) {
    const clampedX = Math.max(-240, Math.min(240, dx));
    const clampedY = Math.max(-240, Math.min(240, dy));
    state.touchLookAccum.dx += clampedX;
    state.touchLookAccum.dy += clampedY;
    state.touchLookAccum.count += 1;
    const scaleX = state.touchSens * 2.6;
    const scaleY = state.touchSens * 2.0;
    callWasm('JK_TouchLook', null, ['number', 'number'], [clampedX * scaleX, clampedY * scaleY]);
  }

  async function tryLockLandscapeFullscreen() {
    unlockAudio();
    const root = document.documentElement;
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (!fsEl && root) {
      try {
        if (typeof root.requestFullscreen === 'function') {
          try {
            await root.requestFullscreen({ navigationUI: 'hide' });
          } catch (_) {
            await root.requestFullscreen();
          }
        } else if (typeof root.webkitRequestFullscreen === 'function') {
          root.webkitRequestFullscreen();
        }
      } catch (_) {}
    }
    if (screen.orientation && typeof screen.orientation.lock === 'function') {
      try {
        await screen.orientation.lock('landscape');
      } catch (_) {}
    }
    updateOrientationUI();
    setTimeout(() => {
      updateOrientationUI();
    }, 120);
  }

  function updateMobileControlsVisibility(statusOpt) {
    const mc = document.getElementById('mobile-controls');
    if (!mc) return;
    const rotateOverlay = document.getElementById('rotate-overlay');
    const rotateShown = Boolean(rotateOverlay && !rotateOverlay.hidden);
    const st = statusOpt || (state.engineReady ? getLiveStatus() : { state: 0, keyCatcher: 0 });
    const show =
      state.mobileMode &&
      st.state === 8 &&
      !isModalOrConsoleOpen() &&
      !rotateShown &&
      st.keyCatcher === 0;
    const wasVisible = !mc.hidden;
    mc.hidden = !show;
    if (!show && wasVisible) {
      releaseAllTouchInputs();
    }
  }

  function updateOrientationUI(statusOpt, { skipResize = false } = {}) {
    const portrait = isViewportPortrait();
    const wasPortrait = state.isPortrait;
    state.isPortrait = portrait;
    document.body.classList.toggle('is-portrait', portrait);

    if (!portrait) {
      state.portraitDismissed = false;
    } else if (!wasPortrait && state.mobileMode) {
      releaseAllTouchInputs();
    }

    // Defer portrait rotate-to-landscape & fullscreen prompt until the user has
    // submitted the Connect form (connecting or in-game), so filling out the
    // initial join screen is never covered by Chrome's fullscreen toast.
    const st = statusOpt || (state.engineReady ? getLiveStatus() : { state: 0 });
    const inSession = state.net.connecting || state.net.ready || st.state >= 3;
    const showRotate =
      state.mobileMode &&
      portrait &&
      !state.portraitDismissed &&
      inSession &&
      !isModalOrConsoleOpen();
    const rotateOverlay = document.getElementById('rotate-overlay');
    if (rotateOverlay) {
      rotateOverlay.hidden = !showRotate;
    }
    if (showRotate) {
      releaseAllTouchInputs();
    }

    updateMobileControlsVisibility(st);
    if (!skipResize || lastWasmViewportW === 0 || lastWasmViewportH === 0) {
      resizeCanvasToViewport();
    }
  }

  function applyMobileMode(enabled) {
    const next = Boolean(enabled);
    state.mobileMode = next;
    refreshPk3CacheBudget();
    document.body.classList.toggle('mobile-mode', next);
    if (!next) {
      releaseAllTouchInputs();
    }
    updateOrientationUI();
    updateResumeBanner();
  }

  function wireMobileControls() {
    const mobileControls = document.getElementById('mobile-controls');
    const moveZone = document.getElementById('touch-move-zone');
    const stickBase = document.getElementById('touch-stick-base');
    const stickKnob = document.getElementById('touch-stick-knob');
    const lookZone = document.getElementById('touch-look-zone');
    const btnLockLandscape = document.getElementById('btn-lock-landscape');
    const btnDismissRotate = document.getElementById('btn-dismiss-rotate');
    const touchSensInput = document.getElementById('input-touch-sens');
    const touchSensOutput = document.getElementById('output-touch-sens');

    // Suppress Android Chrome / iOS Safari long-press haptic vibration, context menu,
    // and text-selection callouts on all in-game touch zones and buttons.
    // Calling preventDefault() on non-passive touchstart cancels the OS GestureDetector
    // long-press timer (preventing the 500ms vibrate buzz) while Pointer Events still fire.
    if (mobileControls) {
      mobileControls.addEventListener(
        'touchstart',
        (ev) => {
          if (!state.mobileMode) return;
          ev.preventDefault();
        },
        { passive: false }
      );
      mobileControls.addEventListener(
        'touchmove',
        (ev) => {
          if (!state.mobileMode) return;
          ev.preventDefault();
        },
        { passive: false }
      );
      mobileControls.addEventListener('contextmenu', (ev) => ev.preventDefault());
      mobileControls.addEventListener('selectstart', (ev) => ev.preventDefault());
      mobileControls.addEventListener('dragstart', (ev) => ev.preventDefault());
    }
    const hudBar = document.getElementById('hud-bar');
    if (hudBar) hudBar.addEventListener('contextmenu', (ev) => ev.preventDefault());
    const inGameMenuBar = document.getElementById('ingame-menu-bar');
    if (inGameMenuBar) inGameMenuBar.addEventListener('contextmenu', (ev) => ev.preventDefault());

    if (moveZone && stickBase && stickKnob) {
      moveZone.addEventListener('pointerdown', (ev) => {
        if (!state.mobileMode || touchMovePointerId !== null) return;
        ev.preventDefault();
        unlockAudio();
        touchMovePointerId = ev.pointerId;
        try {
          moveZone.setPointerCapture(ev.pointerId);
        } catch (_) {}

        const rect = moveZone.getBoundingClientRect();
        const half = 62;
        const relX = Math.max(half, Math.min(Math.max(half, rect.width - half), ev.clientX - rect.left));
        const relY = Math.max(half, Math.min(Math.max(half, rect.height - half), ev.clientY - rect.top));
        touchMoveOriginX = rect.left + relX;
        touchMoveOriginY = rect.top + relY;

        stickBase.style.left = `${(relX - half).toFixed(1)}px`;
        stickBase.style.top = `${(relY - half).toFixed(1)}px`;
        stickBase.style.bottom = 'auto';
        stickBase.classList.add('active');
        stickKnob.style.transform = 'translate3d(0px, 0px, 0)';
        sendTouchMove(0, 0);
      });

      moveZone.addEventListener('pointermove', (ev) => {
        if (ev.pointerId !== touchMovePointerId) return;
        ev.preventDefault();
        const rawDx = ev.clientX - touchMoveOriginX;
        const rawDy = ev.clientY - touchMoveOriginY;
        const dist = Math.hypot(rawDx, rawDy);
        const ux = dist > 0.001 ? rawDx / dist : 0;
        const uy = dist > 0.001 ? rawDy / dist : 0;
        const clampedDist = Math.min(dist, STICK_MAX_RADIUS);
        const knobX = ux * clampedDist;
        const knobY = uy * clampedDist;
        stickKnob.style.transform = `translate3d(${knobX.toFixed(1)}px, ${knobY.toFixed(1)}px, 0)`;

        const rawMag = Math.min(1, dist / STICK_MAX_RADIUS);
        let forward = 0;
        let right = 0;
        if (rawMag > STICK_DEADZONE && dist > 0.001) {
          const scaled = (rawMag - STICK_DEADZONE) / (1 - STICK_DEADZONE);
          right = ux * scaled;
          forward = -uy * scaled;
        }
        sendTouchMove(forward, right);
      });

      const endMovePointer = (ev) => {
        if (ev.pointerId !== touchMovePointerId) return;
        ev.preventDefault();
        resetStickVisual();
        sendTouchMove(0, 0);
      };
      moveZone.addEventListener('pointerup', endMovePointer);
      moveZone.addEventListener('pointercancel', endMovePointer);
      moveZone.addEventListener('lostpointercapture', endMovePointer);
    }

    if (lookZone) {
      lookZone.addEventListener('pointerdown', (ev) => {
        if (!state.mobileMode || touchLookPointerId !== null) return;
        ev.preventDefault();
        unlockAudio();
        touchLookPointerId = ev.pointerId;
        touchLookLastX = ev.clientX;
        touchLookLastY = ev.clientY;
        try {
          lookZone.setPointerCapture(ev.pointerId);
        } catch (_) {}
      });

      lookZone.addEventListener('pointermove', (ev) => {
        if (ev.pointerId !== touchLookPointerId) return;
        ev.preventDefault();
        const dx = ev.clientX - touchLookLastX;
        const dy = ev.clientY - touchLookLastY;
        touchLookLastX = ev.clientX;
        touchLookLastY = ev.clientY;
        if (dx !== 0 || dy !== 0) {
          sendTouchLookDelta(dx, dy);
        }
      });

      const endLookPointer = (ev) => {
        if (ev.pointerId !== touchLookPointerId) return;
        touchLookPointerId = null;
      };
      lookZone.addEventListener('pointerup', endLookPointer);
      lookZone.addEventListener('pointercancel', endLookPointer);
      lookZone.addEventListener('lostpointercapture', endLookPointer);
    }

    function releaseTouchButtonPointer(pointerId) {
      const entry = state.activeTouchButtons.get(pointerId);
      if (!entry) return;
      state.activeTouchButtons.delete(pointerId);

      let sameElStillHeld = false;
      let sameCmdStillHeld = false;
      for (const other of state.activeTouchButtons.values()) {
        if (other.el === entry.el) sameElStillHeld = true;
        if (other.holdCmd === entry.holdCmd) sameCmdStillHeld = true;
      }
      if (!sameElStillHeld && entry.el) {
        entry.el.classList.remove('pressed');
      }
      if (!sameCmdStillHeld && entry.holdCmd) {
        execCommand(`-${entry.holdCmd}`);
      }
    }

    document.querySelectorAll('.touch-btn[data-hold-cmd]').forEach((btn) => {
      const holdCmd = btn.dataset.holdCmd;
      const dragLook = btn.dataset.dragLook === '1';

      btn.addEventListener('pointerdown', (ev) => {
        if (!state.mobileMode || !holdCmd) return;
        ev.preventDefault();
        ev.stopPropagation();
        unlockAudio();
        try {
          btn.setPointerCapture(ev.pointerId);
        } catch (_) {}

        let alreadyHeld = false;
        for (const other of state.activeTouchButtons.values()) {
          if (other.holdCmd === holdCmd) {
            alreadyHeld = true;
            break;
          }
        }
        state.activeTouchButtons.set(ev.pointerId, {
          el: btn,
          holdCmd,
          dragLook,
          lastX: ev.clientX,
          lastY: ev.clientY,
        });
        btn.classList.add('pressed');
        if (!alreadyHeld) {
          execCommand(`+${holdCmd}`);
        }
      });

      btn.addEventListener('pointermove', (ev) => {
        const entry = state.activeTouchButtons.get(ev.pointerId);
        if (!entry || !entry.dragLook) return;
        ev.preventDefault();
        const dx = ev.clientX - entry.lastX;
        const dy = ev.clientY - entry.lastY;
        entry.lastX = ev.clientX;
        entry.lastY = ev.clientY;
        if (dx !== 0 || dy !== 0) {
          sendTouchLookDelta(dx, dy);
        }
      });

      const endBtn = (ev) => {
        releaseTouchButtonPointer(ev.pointerId);
      };
      btn.addEventListener('pointerup', endBtn);
      btn.addEventListener('pointercancel', endBtn);
      btn.addEventListener('lostpointercapture', endBtn);
    });

    document.querySelectorAll('.touch-btn[data-tap-cmd]').forEach((btn) => {
      const tapCmd = btn.dataset.tapCmd;
      const dragLook = btn.dataset.dragLook === '1';
      btn.addEventListener('pointerdown', (ev) => {
        if (!state.mobileMode || !tapCmd) return;
        ev.preventDefault();
        ev.stopPropagation();
        unlockAudio();
        if (dragLook) {
          try {
            btn.setPointerCapture(ev.pointerId);
          } catch (_) {}
          state.activeTouchButtons.set(ev.pointerId, {
            el: btn,
            holdCmd: null,
            dragLook: true,
            lastX: ev.clientX,
            lastY: ev.clientY,
          });
        }
        btn.classList.add('pressed');
        execCommand(tapCmd);
      });
      if (dragLook) {
        btn.addEventListener('pointermove', (ev) => {
          const entry = state.activeTouchButtons.get(ev.pointerId);
          if (!entry || !entry.dragLook) return;
          ev.preventDefault();
          const dx = ev.clientX - entry.lastX;
          const dy = ev.clientY - entry.lastY;
          entry.lastX = ev.clientX;
          entry.lastY = ev.clientY;
          if (dx !== 0 || dy !== 0) {
            sendTouchLookDelta(dx, dy);
          }
        });
        const endTap = (ev) => releaseTouchButtonPointer(ev.pointerId);
        btn.addEventListener('pointerup', endTap);
        btn.addEventListener('pointercancel', endTap);
        btn.addEventListener('lostpointercapture', endTap);
      } else {
        const clearPressed = () => btn.classList.remove('pressed');
        btn.addEventListener('pointerup', clearPressed);
        btn.addEventListener('pointercancel', clearPressed);
        btn.addEventListener('pointerleave', clearPressed);
      }
    });

    document.querySelectorAll('.touch-btn[data-toggle-3p]').forEach((btn) => {
      const dragLook = btn.dataset.dragLook === '1';
      btn.addEventListener('pointerdown', (ev) => {
        if (!state.mobileMode) return;
        ev.preventDefault();
        ev.stopPropagation();
        unlockAudio();
        if (dragLook) {
          try {
            btn.setPointerCapture(ev.pointerId);
          } catch (_) {}
          state.activeTouchButtons.set(ev.pointerId, {
            el: btn,
            holdCmd: null,
            dragLook: true,
            lastX: ev.clientX,
            lastY: ev.clientY,
          });
        }
        btn.classList.add('pressed');
        state.thirdPerson = state.thirdPerson ? 0 : 1;
        execCommand(`cg_thirdPerson ${state.thirdPerson}`);
        btn.textContent = state.thirdPerson ? '3P' : '1P';
      });
      if (dragLook) {
        btn.addEventListener('pointermove', (ev) => {
          const entry = state.activeTouchButtons.get(ev.pointerId);
          if (!entry || !entry.dragLook) return;
          ev.preventDefault();
          const dx = ev.clientX - entry.lastX;
          const dy = ev.clientY - entry.lastY;
          entry.lastX = ev.clientX;
          entry.lastY = ev.clientY;
          if (dx !== 0 || dy !== 0) {
            sendTouchLookDelta(dx, dy);
          }
        });
        const endToggle = (ev) => releaseTouchButtonPointer(ev.pointerId);
        btn.addEventListener('pointerup', endToggle);
        btn.addEventListener('pointercancel', endToggle);
        btn.addEventListener('lostpointercapture', endToggle);
      } else {
        const clearPressed = () => btn.classList.remove('pressed');
        btn.addEventListener('pointerup', clearPressed);
        btn.addEventListener('pointercancel', clearPressed);
        btn.addEventListener('pointerleave', clearPressed);
      }
    });

    if (btnLockLandscape) {
      btnLockLandscape.addEventListener('click', () => {
        tryLockLandscapeFullscreen();
      });
    }

    if (btnDismissRotate) {
      btnDismissRotate.addEventListener('click', () => {
        state.portraitDismissed = true;
        updateOrientationUI();
      });
    }

    if (touchSensInput) {
      const syncSens = () => {
        const val = parseFloat(touchSensInput.value);
        if (Number.isFinite(val)) {
          state.touchSens = Math.max(0.4, Math.min(3.0, val));
          if (touchSensOutput) touchSensOutput.textContent = state.touchSens.toFixed(1);
          savePreferences();
        }
      };
      touchSensInput.addEventListener('input', syncSens);
    }

    // Listen to capability changes (e.g. tablet docking/detaching keyboard) & orientation changes
    if (typeof window.matchMedia === 'function') {
      const coarseMql = window.matchMedia('(pointer: coarse)');
      const onPointerChange = () => {
        if (state.mobileOverride === null) {
          applyMobileMode(detectMobileMode());
        }
      };
      if (typeof coarseMql.addEventListener === 'function') {
        coarseMql.addEventListener('change', onPointerChange);
      }
    }

    if (screen.orientation && typeof screen.orientation.addEventListener === 'function') {
      screen.orientation.addEventListener('change', () => updateOrientationUI());
    }
    origWinAddEventListener.call(window, 'orientationchange', () => {
      updateOrientationUI();
      setTimeout(() => updateOrientationUI(), 120);
    });
    if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
      window.visualViewport.addEventListener('resize', () => updateOrientationUI());
    }
    origDocAddEventListener.call(document, 'visibilitychange', () => {
      if (document.hidden) {
        releaseAllTouchInputs();
        callWasm('JK_ClearKeyStates', null, [], []);
        checkpointActiveDemo({ sync: true });
      }
    });
  }

  function requestPointerLockOnCanvas() {
    const canvas = document.getElementById('canvas');
    if (!canvas) return;
    unlockAudio();
    if (state.mobileMode) {
      tryLockLandscapeFullscreen();
      return;
    }
    canvas.focus();
    state.allowPointerLockCall = true;
    try {
      if (state.rawMouse) {
        state.pointerLockUnadjusted = true;
        const promise = canvas.requestPointerLock({ unadjustedMovement: true });
        if (promise && typeof promise.catch === 'function') {
          promise.catch((err) => {
            appendConsole(
              `[Mouse] unadjustedMovement rejected (${err && err.name ? err.name : err}); falling back to standard pointer lock`
            );
            state.pointerLockUnadjusted = false;
            state.allowPointerLockCall = true;
            try {
              const fb = canvas.requestPointerLock();
              if (fb && typeof fb.catch === 'function') fb.catch(() => {});
            } finally {
              state.allowPointerLockCall = false;
            }
          });
        }
      } else {
        state.pointerLockUnadjusted = false;
        const p = canvas.requestPointerLock();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    } catch (_) {
      state.pointerLockUnadjusted = false;
      try {
        const fb = canvas.requestPointerLock();
        if (fb && typeof fb.catch === 'function') fb.catch(() => {});
      } catch (_2) {}
    } finally {
      state.allowPointerLockCall = false;
    }
  }

  function exitPointerLockSafe() {
    try {
      if (document.pointerLockElement && typeof document.exitPointerLock === 'function') {
        document.exitPointerLock();
      }
    } catch (_) {}
  }

  function onPointerLockChange() {
    const canvas = document.getElementById('canvas');
    const locked = Boolean(canvas && document.pointerLockElement === canvas);
    state.pointerLocked = locked;
    state.desktopMouse.dx = 0;
    state.desktopMouse.dy = 0;
    state.wheel.accum = 0;
    state.wheel.lastSign = 0;
    state.macDeaccel.lastTs = 0;
    state.macDeaccel.lastDx = 0;
    state.macDeaccel.lastDy = 0;
    state.macDeaccel.emaV = 0;
    if (locked) {
      state.pointerLockAtMs = performance.now();
      const deaccelActive = state.macDeaccel.enabled && !state.pointerLockUnadjusted;
      appendConsole(
        `[Mouse] Pointer locked (unadjustedMovement=${state.pointerLockUnadjusted}, macDeaccel=${deaccelActive ? `on notch=${formatMacNotchLabel(state.macDeaccel.trackingNotch)} rate=${Math.round(state.macDeaccel.effectiveRateHz)}Hz` : 'off'})`
      );
    }
    document.body.classList.toggle('pointer-locked', locked);
    callWasm('JK_DemoSetInteractive', 'number', ['number'], [locked ? 1 : 0]);
    if (!locked) {
      state.keyboard.gameplayKeysOnly = false;
      callWasm('JK_ClearKeyStates', null, [], []);
      updateHud();
    } else {
      syncGameplayKeysOnly(true);
      updateResumeBanner();
    }
    if (state.joinUi.mode !== 'hidden') {
      renderJoinOverlay();
    }
  }

  let lastWasmViewportW = 0;
  let lastWasmViewportH = 0;

  function resizeCanvasToViewport({ force = false } = {}) {
    const canvas = document.getElementById('canvas');
    const wrap = document.getElementById('viewport-wrap');
    if (!canvas || !wrap) return { width: 1280, height: 720 };
    const rect = wrap.getBoundingClientRect();
    const minW = state.mobileMode ? 320 : 640;
    const minH = state.mobileMode ? 240 : 360;
    const width = Math.max(minW, Math.round(rect.width)) & ~1;
    const height = Math.max(minH, Math.round(rect.height)) & ~1;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    if (state.engineReady && (force || width !== lastWasmViewportW || height !== lastWasmViewportH)) {
      const applied = callWasm('JK_DemoResizeViewport', 'number', ['number', 'number'], [width, height]);
      if (applied === 1) {
        lastWasmViewportW = width;
        lastWasmViewportH = height;
      }
    }
    return { width, height };
  }

  function flushConsoleDOM() {
    const logEl = document.getElementById('console-log');
    if (!logEl) return;
    logEl.textContent = state.consoleLines.join('\n');
    logEl.scrollTop = logEl.scrollHeight;
    state.consoleDirty = false;
  }

  function appendConsole(line) {
    const str = String(line || '').replace(/\r/g, '');
    if (!str) return;
    state.consoleLines.push(str);
    if (state.consoleLines.length > 400) {
      state.consoleLines.splice(0, state.consoleLines.length - 400);
    }
    const consolePanel = document.getElementById('console-panel');
    if (consolePanel && consolePanel.matches(':popover-open')) {
      flushConsoleDOM();
    } else {
      state.consoleDirty = true;
    }
  }

  function updateResumeBanner(statusOpt) {
    const banner = document.getElementById('resume-banner');
    const dlg = document.getElementById('connect-dialog');
    const st = statusOpt || (state.engineReady ? getLiveStatus() : { state: 0, keyCatcher: 0 });
    if (banner) {
      if (state.mobileMode || state.joinUi.mode !== 'hidden') {
        banner.hidden = true;
      } else {
        const show =
          st.state === 8 &&
          !state.pointerLocked &&
          !(dlg && dlg.open) &&
          st.keyCatcher === 0;
        banner.hidden = !show;
      }
    }
    updateMobileControlsVisibility(st);
  }

  function uiPointerMove(normX, normY) {
    const nx = Math.max(0, Math.min(1, normX));
    const ny = Math.max(0, Math.min(1, normY));
    callWasm('JK_UIPointerMove', null, ['number', 'number'], [nx, ny]);
  }

  function uiPointerButton(normX, normY, down, button = 0) {
    const nx = Math.max(0, Math.min(1, normX));
    const ny = Math.max(0, Math.min(1, normY));
    if (button !== 0 && window.Module && typeof window.Module._JK_UIPointerButtonEx === 'function') {
      callWasm('JK_UIPointerButtonEx', null, ['number', 'number', 'number', 'number'], [nx, ny, button | 0, down ? 1 : 0]);
      return;
    }
    callWasm('JK_UIPointerButton', null, ['number', 'number', 'number'], [nx, ny, down ? 1 : 0]);
  }

  function syncUiMenuState(st) {
    const open = Boolean(st && st.state === 8 && (st.keyCatcher & 2));
    const wasOpen = state.uiMenuOpen;
    state.uiMenuOpen = open;
    document.body.classList.toggle('ui-menu-open', open);

    const bar = document.getElementById('ingame-menu-bar');
    if (bar) bar.hidden = !open;
    const btnInGame = document.getElementById('btn-ingame-menu');
    if (btnInGame) btnInGame.hidden = !(st && st.state === 8);

    if (open && !wasOpen) {
      releaseAllTouchInputs();
      exitPointerLockSafe();
    }
  }

  function toggleInGameMenu() {
    if (!state.engineReady) return 0;
    const st = getLiveStatus();
    if (st.state !== 8) return 0;
    unlockAudio();
    releaseAllTouchInputs();
    exitPointerLockSafe();
    const res = callWasm('JK_ToggleInGameMenu', 'number', [], []);
    updateHud();
    syncGameplayKeysOnly();
    return res ? 1 : 0;
  }

  function sendUiEscape() {
    if (!state.engineReady || !state.uiMenuOpen) return 0;
    const res = callWasm('JK_UISendEscape', 'number', [], []);
    updateHud();
    syncGameplayKeysOnly();
    return res ? 1 : 0;
  }

  function wireInGameMenuInput() {
    const canvas = document.getElementById('canvas');
    const btnInGame = document.getElementById('btn-ingame-menu');
    const btnDialogInGame = document.getElementById('btn-dialog-ingame-menu');
    const btnUiBack = document.getElementById('btn-ui-back');
    const btnUiClose = document.getElementById('btn-ui-close');
    const dlg = document.getElementById('connect-dialog');

    let uiPointerId = null;
    let uiPointerBtn = 0;

    function getCanvasNormCoords(ev) {
      const rect = canvas.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return { nx: 0.5, ny: 0.5 };
      return {
        nx: Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)),
        ny: Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height)),
      };
    }

    if (canvas) {
      canvas.addEventListener('contextmenu', (ev) => {
        if (state.uiMenuOpen && !isModalOrConsoleOpen()) {
          ev.preventDefault();
        }
      });

      canvas.addEventListener('pointermove', (ev) => {
        if (!state.uiMenuOpen || isModalOrConsoleOpen()) return;
        if (uiPointerId !== null && ev.pointerId !== uiPointerId) return;
        const { nx, ny } = getCanvasNormCoords(ev);
        uiPointerMove(nx, ny);
      });

      canvas.addEventListener('pointerdown', (ev) => {
        if (!state.uiMenuOpen || isModalOrConsoleOpen()) return;
        if (ev.pointerType === 'mouse' && ev.button !== 0 && ev.button !== 2) return;
        ev.preventDefault();
        unlockAudio();
        uiPointerId = ev.pointerId;
        uiPointerBtn = ev.pointerType === 'mouse' ? ev.button : 0;
        try {
          canvas.setPointerCapture(ev.pointerId);
        } catch (_) {}
        const { nx, ny } = getCanvasNormCoords(ev);
        uiPointerButton(nx, ny, 1, uiPointerBtn);
        setTimeout(() => updateHud(), 40);
      });

      const endUiPointer = (ev) => {
        if (ev.pointerId !== uiPointerId) return;
        const btn = uiPointerBtn;
        uiPointerId = null;
        uiPointerBtn = 0;
        if (!state.uiMenuOpen) return;
        const { nx, ny } = getCanvasNormCoords(ev);
        uiPointerButton(nx, ny, 0, btn);
        setTimeout(() => updateHud(), 40);
      };
      canvas.addEventListener('pointerup', endUiPointer);
      canvas.addEventListener('pointercancel', endUiPointer);
      canvas.addEventListener('lostpointercapture', endUiPointer);
    }

    if (btnInGame) {
      btnInGame.addEventListener('click', () => {
        toggleInGameMenu();
      });
    }

    if (btnDialogInGame) {
      btnDialogInGame.addEventListener('click', () => {
        if (dlg && dlg.open) {
          dlg.close('ingame-menu');
        }
        toggleInGameMenu();
      });
    }

    if (btnUiBack) {
      btnUiBack.addEventListener('click', () => {
        sendUiEscape();
      });
    }

    if (btnUiClose) {
      btnUiClose.addEventListener('click', () => {
        if (state.uiMenuOpen) {
          toggleInGameMenu();
        }
      });
    }

    origWinAddEventListener.call(window, 'keydown', (ev) => {
      if (ev.code !== 'Escape' || isModalOrConsoleOpen() || !state.engineReady) return;
      if (state.uiMenuOpen) {
        ev.preventDefault();
        sendUiEscape();
      } else if (!state.pointerLocked) {
        const st = getLiveStatus();
        if (st.state === 8) {
          ev.preventDefault();
          toggleInGameMenu();
        }
      }
    });
  }

  function syncCanvasGamma(gammaVal) {
    const g = typeof gammaVal === 'number' && Number.isFinite(gammaVal)
      ? Math.max(0.5, Math.min(3.0, gammaVal))
      : 1.0;
    if (Math.abs(g - state.appliedGamma) < 0.005) return;
    state.appliedGamma = g;
    const canvas = document.getElementById('canvas');
    if (!canvas) return;
    if (Math.abs(g - 1.0) < 0.01) {
      canvas.style.filter = '';
      return;
    }
    const exp = (1.0 / g).toFixed(4);
    for (const id of ['jk-gamma-func-r', 'jk-gamma-func-g', 'jk-gamma-func-b']) {
      const fn = document.getElementById(id);
      if (fn) fn.setAttribute('exponent', exp);
    }
    canvas.style.filter = 'url(#jk-gamma-filter)';
  }

  function updateHud() {
    const dot = document.getElementById('status-dot');
    const hudState = document.getElementById('hud-state');
    const hudMap = document.getElementById('hud-map');
    const hudPing = document.getElementById('hud-ping');
    const hudNet = document.getElementById('hud-net');
    const btnDisconnect = document.getElementById('btn-disconnect');
    const btnResume = document.getElementById('btn-resume');
    const teamActions = document.getElementById('team-actions');

    if (!state.engineReady) {
      if (hudState) hudState.textContent = 'Booting OpenJK Wasm...';
      return;
    }

    const st = getLiveStatus();
    const prevConnState = state.lastConnState;
    state.lastConnState = st.state;

    // If the engine dropped from a connected/connecting state back to CA_DISCONNECTED
    // (e.g. /disconnect, /quit, server kick, or timeout), close WebTransport and return
    // cleanly to the connect dialog.
    const droppedFromActive = prevConnState >= 3 && st.state === 1;
    const staleIdleTransport =
      st.state === 1 &&
      state.net.ready &&
      Date.now() - (state.net.sessionStartedAt || 0) > 3000;
    if (!state.net.connecting && (droppedFromActive || staleIdleTransport)) {
      hideJoinOverlay();
      releaseAllTouchInputs();
      closeTransport();
      exitPointerLockSafe();
      const reason = st.errorMessage || st.serverMessage || '';
      if (reason) {
        state.net.lastError = reason;
      }
      openConnectDialog();
    } else if (
      state.joinUi.mode === 'hidden' &&
      state.net.ready &&
      !state.net.manualClose &&
      (st.state === 6 || st.state === 7)
    ) {
      // Mid-match map change (CA_LOADING / CA_PRIMED) — show map loading overlay instead of black screen
      beginJoinOverlay({
        mode: 'mapchange',
        serverName: state.joinUi.serverName || state.net.targetAddr,
        serverAddr: state.net.targetAddr,
        mapName: st.mapname || '',
        step: st.state === 7 ? 'entering' : 'loading',
        pct: st.state === 7 ? 94 : 84,
        statusText:
          st.state === 7
            ? 'Entering match — waiting for first snapshot…'
            : st.mapname
              ? `Loading ${st.mapname}, textures & WebGL shaders…`
              : 'Loading next map…',
      });
    } else if (state.joinUi.mode === 'joining' || state.joinUi.mode === 'mapchange') {
      syncJoinOverlayWithEngine(st);
    }

    if (!state.pointerLocked) {
      const stateLabel = CONN_STATE_NAMES[st.state] || `State ${st.state}`;
      if (hudState) {
        const pureTag = st.state >= 6 ? (st.pure ? ' [Pure]' : ' [Unpure]') : '';
        hudState.textContent = `${stateLabel}${pureTag}`;
      }
      if (dot) {
        dot.className = 'status-dot ' + (st.state === 8 ? 'ok' : st.state >= 3 ? 'warn' : state.net.lastError ? 'err' : '');
      }
      if (hudMap) {
        hudMap.textContent = st.mapname && st.state >= 6 ? `Map: ${st.mapname}` : '';
      }
      if (hudPing) {
        const displayPing =
          typeof st.serverPing === 'number' && st.serverPing >= 0 && st.serverPing < 999
            ? st.serverPing
            : st.ping;
        hudPing.textContent = st.state === 8 && displayPing >= 0 ? `Ping: ${displayPing} ms` : '';
      }
      if (hudNet) {
        if (state.net.ready || state.net.packetsSent > 0) {
          hudNet.textContent = `WT TX:${state.net.packetsSent} RX:${state.net.packetsRecv}` +
            (state.net.streamsRecv > 0 ? ` (S:${state.net.streamsRecv})` : '');
        } else {
          hudNet.textContent = '';
        }
      }
      if (btnDisconnect) btnDisconnect.hidden = st.state < 3 && !state.net.ready;
      if (btnResume) btnResume.hidden = st.state !== 8;
      if (teamActions) teamActions.hidden = st.state !== 8;
    }

    syncCanvasGamma(st.gamma);
    syncUiMenuState(st);
    syncAutoDemoHud(st);
    updateOrientationUI(st, { skipResize: true });
    updateResumeBanner(st);
  }

  // =========================================================================
  // 7. IDBFS Sync & Auto-Demo Download / Page-Kill Recovery (IndexedDB)
  // =========================================================================
  const DEMO_DB_NAME = 'openjk-demos-v1';
  const DEMO_DB_VERSION = 1;
  const DEMO_META_STORE = 'pending_meta';
  const DEMO_CHUNK_STORE = 'pending_chunks';
  const DEMO_EOF_TRAILER = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  const DEMO_CHECKPOINT_MS = 2500;
  const DEMO_INTERMISSION_DELAY_MS = 1500;
  const DEMO_STALE_MS = 7 * 24 * 60 * 60 * 1000;

  let toastSeq = 0;

  function announceNotification(message, hasExtraActions) {
    const announcement = hasExtraActions ? `${message} Actions available` : message;
    if (typeof document.ariaNotify === 'function') {
      try {
        document.ariaNotify(announcement);
        return;
      } catch (_) {}
    }
    const live = document.getElementById('aria-live-region');
    if (live) {
      live.textContent = '';
      setTimeout(() => {
        live.textContent = announcement;
      }, 20);
    }
  }

  function layoutToasts() {
    const region = document.getElementById('toast-region');
    if (!region) return;
    const hud = document.getElementById('hud-bar');
    const hudBottom = hud && hud.getBoundingClientRect().height > 0
      ? Math.round(hud.getBoundingClientRect().bottom + 8)
      : 56;
    // On mobile, sit below the top utility pill row (CROUCH/TAB/KILL & WEAP/PWR/STYLE/3P)
    let top = state.mobileMode ? Math.max(hudBottom + 52, 108) : hudBottom;
    const items = Array.from(region.querySelectorAll('.toast-item'));
    for (const el of items) {
      el.style.setProperty('--toast-top', `${top}px`);
      const h = el.getBoundingClientRect().height || 46;
      top += Math.round(h + 8);
    }
  }

  function removeToastElement(toastEl, restoreFocus) {
    if (!toastEl || !toastEl.isConnected) return;
    if (toastEl._dismissTimer) {
      clearTimeout(toastEl._dismissTimer);
      toastEl._dismissTimer = null;
    }
    const wasFocused = toastEl.contains(document.activeElement);
    const prevFocus = toastEl._prevFocus;
    const region = document.getElementById('toast-region');
    try {
      if (typeof toastEl.hidePopover === 'function' && toastEl.matches(':popover-open')) {
        toastEl.hidePopover();
      }
    } catch (_) {}
    toastEl.classList.remove(':popover-open');
    toastEl.remove();
    layoutToasts();

    if (restoreFocus && wasFocused) {
      const nextBtn = region && region.querySelector('.toast-item button');
      if (nextBtn && typeof nextBtn.focus === 'function') {
        nextBtn.focus();
      } else if (prevFocus && prevFocus.isConnected && typeof prevFocus.focus === 'function') {
        prevFocus.focus();
      }
    }
  }

  function showToast({ text, tone = 'info', autoHideMs = 5000, actions = [] }) {
    if (!text) return null;
    const dlg = document.getElementById('connect-dialog');
    if (dlg && dlg.open) {
      // Per persistent-toast-notifications: suppress toasts while a modal dialog is open.
      state.demo.pendingToasts.push({ text, tone, autoHideMs, actions });
      if (state.demo.pendingToasts.length > 4) state.demo.pendingToasts.shift();
      return null;
    }

    const region = document.getElementById('toast-region');
    if (!region) return null;

    const id = `jk-toast-${++toastSeq}`;
    const el = document.createElement('div');
    el.id = id;
    el.className = `toast-item toast-${tone}`;
    el.setAttribute('popover', 'manual');
    el._prevFocus = document.activeElement;

    const body = document.createElement('div');
    body.className = 'toast-body';
    body.textContent = text;
    el.appendChild(body);

    const actionsWrap = document.createElement('div');
    actionsWrap.className = 'toast-actions';
    for (const act of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      if (act.primary) btn.className = 'primary';
      btn.textContent = act.label;
      btn.addEventListener('click', () => {
        try {
          act.onClick();
        } finally {
          if (act.dismiss !== false) {
            removeToastElement(el, true);
          }
        }
      });
      actionsWrap.appendChild(btn);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = 'Close';
    closeBtn.setAttribute('popovertarget', id);
    closeBtn.setAttribute('popovertargetaction', 'hide');
    closeBtn.addEventListener('click', () => {
      removeToastElement(el, true);
    });
    actionsWrap.appendChild(closeBtn);
    el.appendChild(actionsWrap);

    el.addEventListener('toggle', (ev) => {
      if (ev.newState === 'closed' && el.isConnected) {
        removeToastElement(el, true);
      }
    });

    region.appendChild(el);
    try {
      if (typeof el.showPopover === 'function') {
        el.showPopover();
      } else {
        el.classList.add(':popover-open');
      }
    } catch (_) {
      el.classList.add(':popover-open');
    }
    layoutToasts();
    announceNotification(text, actions.length > 0);

    if (autoHideMs > 0) {
      const scheduleHide = () => {
        if (el._dismissTimer) clearTimeout(el._dismissTimer);
        el._dismissTimer = setTimeout(() => {
          if (!el.isConnected) return;
          if (el.contains(document.activeElement)) {
            scheduleHide();
            return;
          }
          removeToastElement(el, false);
        }, autoHideMs);
      };
      el.addEventListener('focusout', () => {
        if (el.isConnected && !el.contains(document.activeElement)) {
          scheduleHide();
        }
      });
      scheduleHide();
    }

    return el;
  }

  function suppressActiveToastsForModal() {
    const region = document.getElementById('toast-region');
    if (!region) return;
    const items = Array.from(region.querySelectorAll('.toast-item'));
    for (const el of items) {
      removeToastElement(el, false);
    }
  }

  function flushSuppressedToasts() {
    const dlg = document.getElementById('connect-dialog');
    if (dlg && dlg.open) return;
    const queued = state.demo.pendingToasts.splice(0);
    for (const item of queued) {
      showToast(item);
    }
  }

  function formatBytesCompact(bytes) {
    const n = Math.max(0, Number(bytes) || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatMapTimeParts(ms) {
    const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return {
      token: `${String(mins).padStart(2, '0')}m${String(secs).padStart(2, '0')}s`,
      label: `${mins}:${String(secs).padStart(2, '0')}`,
    };
  }

  function sanitizeFilenamePart(str) {
    return String(str || '')
      .replace(/^.*[\\/]/, '')
      .replace(/\.dm_\d+$/i, '')
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 96);
  }

  function buildDemoDownloadFilename(rec) {
    const now = new Date();
    const fallbackStamp =
      `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}-` +
      `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
    const mapShort = sanitizeFilenamePart(rec && rec.mapname) || 'match';
    const base = sanitizeFilenamePart(rec && rec.demoName) || `${fallbackStamp}-${mapShort}`;
    const marks = Array.isArray(rec && rec.marks) ? rec.marks.filter(Boolean).slice(0, 6) : [];
    const suffix = marks.length > 0 ? `_${marks.join('_')}` : '';
    return `${base}${suffix}.dm_26`;
  }

  // Validates Quake3/OpenJK .dm_26 message framing ([seq:i32][len:i32][data:len])
  // and ensures a clean [-1, -1] 8-byte EOF trailer so recovered crash/reload demos
  // always play back cleanly in OpenJK and jaMME.
  function ensureValidDm26(bytes) {
    if (!bytes || bytes.byteLength < 8) {
      return bytes || new Uint8Array(0);
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let off = 0;
    let hasCleanEof = false;
    while (off + 8 <= bytes.byteLength) {
      const seq = dv.getInt32(off, true);
      const len = dv.getInt32(off + 4, true);
      if (seq === -1 && len === -1) {
        hasCleanEof = true;
        off += 8;
        break;
      }
      if (len < 0 || len > 0x200000 || off + 8 + len > bytes.byteLength) {
        break;
      }
      off += 8 + len;
    }
    if (hasCleanEof) {
      return off === bytes.byteLength ? bytes : bytes.slice(0, off);
    }
    const out = new Uint8Array(off + 8);
    out.set(bytes.subarray(0, off), 0);
    out.set(DEMO_EOF_TRAILER, off);
    return out;
  }

  function triggerBrowserDownload(bytes, filename) {
    if (!bytes || bytes.byteLength === 0) return false;
    const blob = new Blob([bytes], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      state.demo.lastDownloads.push({
        filename,
        bytes: bytes.byteLength,
        at: Date.now(),
      });
      if (state.demo.lastDownloads.length > 10) state.demo.lastDownloads.shift();
      return true;
    } catch (e) {
      console.warn('[OpenJK] Demo download trigger failed:', e);
      return false;
    } finally {
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch (_) {}
      }, 30000);
    }
  }

  function openDemoDb() {
    if (state.demo.db) return Promise.resolve(state.demo.db);
    if (state.demo.dbPromise) return state.demo.dbPromise;
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    state.demo.dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DEMO_DB_NAME, DEMO_DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(DEMO_META_STORE)) {
            db.createObjectStore(DEMO_META_STORE, { keyPath: 'key' });
          }
          if (!db.objectStoreNames.contains(DEMO_CHUNK_STORE)) {
            db.createObjectStore(DEMO_CHUNK_STORE, { keyPath: ['key', 'idx'] });
          }
        };
        req.onsuccess = () => {
          state.demo.db = req.result;
          resolve(req.result);
        };
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
    return state.demo.dbPromise;
  }

  function deletePendingDemoFromDb(storageKey) {
    if (!storageKey) return Promise.resolve();
    return openDemoDb().then((db) => {
      if (!db) return;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction([DEMO_META_STORE, DEMO_CHUNK_STORE], 'readwrite');
          tx.objectStore(DEMO_META_STORE).delete(storageKey);
          const range = IDBKeyRange.bound([storageKey, 0], [storageKey, 0x7fffffff]);
          tx.objectStore(DEMO_CHUNK_STORE).delete(range);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch (_) {
          resolve();
        }
      });
    });
  }

  function writeActiveDemoDeltaToDb(db, active, delta, meta) {
    try {
      const tx = db.transaction([DEMO_META_STORE, DEMO_CHUNK_STORE], 'readwrite');
      if (delta && delta.byteLength > 0) {
        tx.objectStore(DEMO_CHUNK_STORE).put({
          key: active.storageKey,
          idx: active.chunkCount,
          data: delta,
        });
        active.chunkCount += 1;
        meta.chunkCount = active.chunkCount;
      }
      tx.objectStore(DEMO_META_STORE).put(meta);
      return true;
    } catch (e) {
      console.warn('[OpenJK] Demo checkpoint IDB write failed:', e);
      return false;
    }
  }

  function checkpointActiveDemo({ metaOnly = false, sync = false } = {}) {
    const active = state.demo.active;
    if (!active || !active.marked || !active.osPath) return false;
    const mod = window.Module;
    if (!mod || !mod.FS) return false;

    callWasm('JK_DemoRecFlush', 'number', [], []);

    let raw;
    try {
      raw = mod.FS.readFile(active.osPath);
    } catch (_) {
      return false;
    }
    if (!raw || raw.byteLength === 0) return false;

    let delta = null;
    if (raw.byteLength > active.lastCheckpointedBytes) {
      delta = raw.slice(active.lastCheckpointedBytes);
      active.lastCheckpointedBytes = raw.byteLength;
    } else if (!metaOnly) {
      return true;
    }

    const meta = {
      key: active.storageKey,
      filename: buildDemoDownloadFilename(active),
      demoName: active.demoName,
      mapname: active.mapname,
      marks: active.marks.slice(),
      markLabels: active.markLabels.slice(),
      totalBytes: active.lastCheckpointedBytes,
      chunkCount: active.chunkCount,
      autoDownloadAttempted: false,
      updatedAt: Date.now(),
    };

    if (state.demo.db) {
      return writeActiveDemoDeltaToDb(state.demo.db, active, delta, meta);
    }
    if (sync) return false;
    openDemoDb().then((db) => {
      if (db && state.demo.active === active && active.marked) {
        writeActiveDemoDeltaToDb(db, active, delta, meta);
      }
    });
    return true;
  }

  function startDemoCheckpointLoop() {
    if (state.demo.checkpointTimer) return;
    state.demo.checkpointTimer = setInterval(() => {
      if (!state.demo.active || !state.demo.active.marked) {
        stopDemoCheckpointLoop();
        return;
      }
      checkpointActiveDemo();
    }, DEMO_CHECKPOINT_MS);
  }

  function stopDemoCheckpointLoop() {
    if (state.demo.checkpointTimer) {
      clearInterval(state.demo.checkpointTimer);
      state.demo.checkpointTimer = null;
    }
  }

  function clearIntermissionDemoTimer() {
    if (state.demo.intermissionTimer) {
      clearTimeout(state.demo.intermissionTimer);
      state.demo.intermissionTimer = null;
    }
  }

  function loadAndReassemblePendingDemo(db, meta) {
    return new Promise((resolve) => {
      try {
        const tx = db.transaction([DEMO_CHUNK_STORE], 'readonly');
        const range = IDBKeyRange.bound([meta.key, 0], [meta.key, 0x7fffffff]);
        const req = tx.objectStore(DEMO_CHUNK_STORE).getAll(range);
        req.onsuccess = () => {
          const rows = (req.result || []).sort((a, b) => a.idx - b.idx);
          let total = 0;
          for (const r of rows) {
            if (r && r.data) total += r.data.byteLength;
          }
          if (total < 16) {
            resolve(null);
            return;
          }
          const merged = new Uint8Array(total);
          let off = 0;
          for (const r of rows) {
            if (!r || !r.data) continue;
            const u8 = r.data instanceof Uint8Array ? r.data : new Uint8Array(r.data);
            merged.set(u8, off);
            off += u8.byteLength;
          }
          resolve(ensureValidDm26(merged));
        };
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
  }

  function renderRecoveredDemosPanel() {
    const panel = document.getElementById('demo-recovery-panel');
    const list = document.getElementById('demo-recovery-list');
    const subtitle = document.getElementById('demo-recovery-subtitle');
    if (!panel || !list) return;

    const items = state.demo.recovered;
    if (!items || items.length === 0) {
      panel.hidden = true;
      list.textContent = '';
      return;
    }

    const hasCrashRecovered = items.some((it) => !it.fromSession);
    if (subtitle) {
      subtitle.textContent = hasCrashRecovered
        ? 'Recovered from previous session'
        : 'Saved during this session';
    }

    list.textContent = '';
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'demo-recovery-row';

      const metaDiv = document.createElement('div');
      metaDiv.className = 'demo-recovery-meta';
      metaDiv.textContent = item.filename;
      const small = document.createElement('small');
      small.textContent = `${formatBytesCompact(item.bytes ? item.bytes.byteLength : item.totalBytes)}` +
        (item.fromSession ? ' • Downloaded at match end' : ' • Recovered after page reload');
      metaDiv.appendChild(small);

      const btns = document.createElement('div');
      btns.className = 'demo-panel-actions';

      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'primary';
      dlBtn.textContent = 'Download';
      dlBtn.addEventListener('click', () => {
        downloadRecoveredDemo(item.key);
      });

      const dismissBtn = document.createElement('button');
      dismissBtn.type = 'button';
      dismissBtn.textContent = 'Dismiss';
      dismissBtn.addEventListener('click', () => {
        dismissRecoveredDemo(item.key);
      });

      btns.appendChild(dlBtn);
      btns.appendChild(dismissBtn);
      row.appendChild(metaDiv);
      row.appendChild(btns);
      list.appendChild(row);
    }

    panel.hidden = false;
  }

  function downloadRecoveredDemo(key) {
    const idx = state.demo.recovered.findIndex((it) => it.key === key);
    if (idx === -1) return false;
    const item = state.demo.recovered[idx];
    if (!item.bytes || item.bytes.byteLength === 0) return false;
    const ok = triggerBrowserDownload(item.bytes, item.filename);
    if (ok) {
      appendConsole(`[Demo] Downloaded ${item.filename} (${formatBytesCompact(item.bytes.byteLength)}).`);
      if (!item.fromSession) {
        deletePendingDemoFromDb(item.key);
        state.demo.recovered.splice(idx, 1);
        renderRecoveredDemosPanel();
      }
    }
    return ok;
  }

  function dismissRecoveredDemo(key) {
    const idx = state.demo.recovered.findIndex((it) => it.key === key);
    if (idx === -1) return;
    const [removed] = state.demo.recovered.splice(idx, 1);
    if (removed && !removed.fromSession) {
      deletePendingDemoFromDb(removed.key);
    }
    renderRecoveredDemosPanel();
  }

  async function recoverPendingDemosOnBoot({ willOpenModal = false } = {}) {
    const db = await openDemoDb();
    if (!db) return;

    const metas = await new Promise((resolve) => {
      try {
        const tx = db.transaction([DEMO_META_STORE], 'readonly');
        const req = tx.objectStore(DEMO_META_STORE).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      } catch (_) {
        resolve([]);
      }
    });

    if (!metas.length) return;

    const now = Date.now();
    metas.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    for (const meta of metas) {
      if (!meta || !meta.key) continue;
      if (now - (meta.updatedAt || 0) > DEMO_STALE_MS) {
        await deletePendingDemoFromDb(meta.key);
        continue;
      }
      const validBytes = await loadAndReassemblePendingDemo(db, meta);
      if (!validBytes || validBytes.byteLength < 16) {
        await deletePendingDemoFromDb(meta.key);
        continue;
      }

      const entry = {
        key: meta.key,
        filename: meta.filename || buildDemoDownloadFilename(meta),
        totalBytes: validBytes.byteLength,
        marks: meta.marks || [],
        mapname: meta.mapname || '',
        updatedAt: meta.updatedAt || now,
        bytes: validBytes,
        fromSession: false,
      };
      state.demo.recovered.push(entry);

      if (!meta.autoDownloadAttempted) {
        meta.autoDownloadAttempted = true;
        try {
          const tx = db.transaction([DEMO_META_STORE], 'readwrite');
          tx.objectStore(DEMO_META_STORE).put(meta);
        } catch (_) {}

        triggerBrowserDownload(validBytes, entry.filename);
        appendConsole(`[Demo] Recovered demo after reload and triggered download: ${entry.filename} (${formatBytesCompact(validBytes.byteLength)}).`);
        if (!willOpenModal) {
          showToast({
            text: `Recovered demo saved: ${entry.filename} (${formatBytesCompact(validBytes.byteLength)})`,
            tone: 'ok',
            autoHideMs: 0,
            actions: [
              {
                label: 'Download Again',
                primary: true,
                onClick: () => downloadRecoveredDemo(entry.key),
              },
            ],
          });
        }
      }
    }

    renderRecoveredDemosPanel();
  }

  function markCurrentDemoForDownload({ mapTimeMs = null, fromEngine = false } = {}) {
    if (!state.engineReady) return null;
    const st = getLiveStatus();
    if (st.state !== 8) return null;

    if (!state.demo.active) {
      if (!st.demoRecording) {
        appendConsole('[Demo] No active demo recording to mark.');
        return null;
      }
      state.demo.active = {
        recId: st.demoRecId || 1,
        storageKey: `rec:${state.demo.sessionId}:${st.demoRecId || 1}`,
        demoName: st.demoRecName || '',
        osPath: '',
        mapname: st.mapname || '',
        marks: [],
        markLabels: [],
        marked: false,
        lastCheckpointedBytes: 0,
        chunkCount: 0,
        restartAfterStop: false,
      };
    }

    const active = state.demo.active;
    let timeMs = typeof mapTimeMs === 'number' && Number.isFinite(mapTimeMs) ? mapTimeMs : null;
    if (timeMs === null) {
      if (!fromEngine) {
        const ret = callWasm('JK_DemoRecMark', 'number', [], []);
        timeMs = typeof ret === 'number' && ret >= 0 ? ret : (st.mapTimeMs || 0);
      } else {
        timeMs = st.mapTimeMs || 0;
      }
    }

    const { token, label } = formatMapTimeParts(timeMs);
    const isNewMark = !active.marks.includes(token);
    if (isNewMark) {
      active.marks.push(token);
      active.markLabels.push(label);
    }
    active.marked = true;

    checkpointActiveDemo({ metaOnly: true });
    startDemoCheckpointLoop();

    const targetFilename = buildDemoDownloadFilename(active);
    appendConsole(`[Demo] Marked at map time ${label} -> ${targetFilename} (will download at match end or reload).`);

    // If match is already in intermission, finalize & download immediately!
    if (st.intermission === 1) {
      callWasm('JK_DemoRecStop', 'number', ['string'], ['intermission']);
    } else {
      syncAutoDemoHud(st);
      showToast({
        text: `Demo marked at ${label} — saves automatically at match end (or reload).`,
        tone: 'ok',
        autoHideMs: 4500,
      });
    }

    return {
      recId: active.recId,
      token,
      label,
      filename: targetFilename,
      marks: active.marks.slice(),
    };
  }

  function downloadCurrentDemoNow() {
    if (!state.engineReady) return false;
    const active = state.demo.active;
    if (!active) return false;
    if (!active.marked) {
      markCurrentDemoForDownload();
    }
    if (!state.demo.active) return true; // already finalized (e.g. intermission)
    state.demo.active.restartAfterStop = true;
    callWasm('JK_DemoRecStop', 'number', ['string'], ['download_now']);
    return true;
  }

  function cancelQueuedDemo() {
    const active = state.demo.active;
    if (!active || !active.marked) return;
    active.marked = false;
    active.marks = [];
    active.markLabels = [];
    active.lastCheckpointedBytes = 0;
    active.chunkCount = 0;
    stopDemoCheckpointLoop();
    clearIntermissionDemoTimer();
    deletePendingDemoFromDb(active.storageKey);
    execCommand('set cg_demoData ""');
    appendConsole('[Demo] Cancelled queued auto-demo download.');
    syncAutoDemoHud(getLiveStatus());
  }

  function buildFreshRecordName(mapname) {
    const d = new Date();
    const mapShort = sanitizeFilenamePart(mapname) || 'match';
    return (
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}-` +
      `${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}-${mapShort}`
    );
  }

  function syncAutoDemoHud(st) {
    const btnHud = document.getElementById('btn-save-demo');
    const lblHud = document.getElementById('btn-save-demo-label');
    const panel = document.getElementById('demo-match-panel');
    const statusEl = document.getElementById('demo-match-status');
    const btnDlgSave = document.getElementById('btn-dialog-save-demo');
    const btnDlgNow = document.getElementById('btn-dialog-download-now');
    const btnDlgCancel = document.getElementById('btn-dialog-cancel-demo');

    const inGame = Boolean(st && st.state === 8);
    const recording = Boolean(inGame && st.demoRecording && state.demo.active);
    const active = state.demo.active;

    if (btnHud) {
      btnHud.hidden = !recording;
      if (recording && active) {
        const armed = Boolean(active.marked);
        btnHud.classList.toggle('demo-armed', armed);
        btnHud.setAttribute('aria-pressed', armed ? 'true' : 'false');
        if (lblHud) {
          if (armed && active.markLabels.length > 0) {
            const first = active.markLabels[0];
            const extra = active.markLabels.length > 1 ? ` +${active.markLabels.length - 1}` : '';
            lblHud.textContent = state.mobileMode ? `${first}${extra}` : `Demo ${first}${extra}`;
          } else {
            lblHud.textContent = state.mobileMode ? 'Save' : 'Save Demo';
          }
        }
      }
    }

    if (panel) {
      panel.hidden = !inGame;
      if (inGame) {
        const { label: curTime } = formatMapTimeParts(st.mapTimeMs || 0);
        if (recording && active) {
          const sizeStr = formatBytesCompact(st.demoRecBytes || 0);
          if (statusEl) {
            statusEl.textContent = active.marked
              ? `Queued (${active.markLabels.join(', ')}) • ${sizeStr}`
              : `Recording • ${sizeStr}`;
          }
          if (btnDlgSave) {
            btnDlgSave.disabled = false;
            btnDlgSave.textContent = active.marked
              ? `Add Mark (${curTime})`
              : `Save Demo (${curTime})`;
          }
          if (btnDlgNow) btnDlgNow.disabled = false;
          if (btnDlgCancel) btnDlgCancel.hidden = !active.marked;
        } else {
          if (statusEl) {
            statusEl.textContent = st.autoDemo ? 'Starting recording...' : 'Auto-record disabled';
          }
          if (btnDlgSave) {
            btnDlgSave.disabled = true;
            btnDlgSave.textContent = 'Save Demo';
          }
          if (btnDlgNow) btnDlgNow.disabled = true;
          if (btnDlgCancel) btnDlgCancel.hidden = true;
        }
      }
    }

    // Match-end intermission detection: finalize & auto-download 1.5s after entering PM_INTERMISSION
    const inIntermission = inGame && st.intermission === 1 ? 1 : 0;
    if (inIntermission && !state.demo.lastIntermission) {
      if (active && active.marked && !state.demo.intermissionTimer) {
        const targetRecId = active.recId;
        state.demo.intermissionTimer = setTimeout(() => {
          state.demo.intermissionTimer = null;
          if (state.demo.active && state.demo.active.recId === targetRecId && state.demo.active.marked) {
            const cur = getLiveStatus();
            if (cur.state === 8 && cur.intermission === 1 && cur.demoRecording) {
              callWasm('JK_DemoRecStop', 'number', ['string'], ['intermission']);
            }
          }
        }, DEMO_INTERMISSION_DELAY_MS);
      }
    } else if (!inIntermission && state.demo.lastIntermission) {
      clearIntermissionDemoTimer();
    }
    state.demo.lastIntermission = inIntermission;
  }

  window.__jkOnDemoRecStarted = function (recId, demoName, osPath, mapname) {
    stopDemoCheckpointLoop();
    clearIntermissionDemoTimer();
    state.demo.active = {
      recId,
      storageKey: `rec:${state.demo.sessionId}:${recId}`,
      demoName: demoName || '',
      osPath: osPath || '',
      mapname: mapname || '',
      marks: [],
      markLabels: [],
      marked: false,
      lastCheckpointedBytes: 0,
      chunkCount: 0,
      restartAfterStop: false,
    };
    syncAutoDemoHud(getLiveStatus());
  };

  window.__jkOnDemoMark = function (mapTimeMs) {
    markCurrentDemoForDownload({ mapTimeMs, fromEngine: true });
  };

  window.__jkOnDemoRecStopped = function (recId, demoName, osPath, byteSize, reason) {
    stopDemoCheckpointLoop();
    clearIntermissionDemoTimer();
    const active = state.demo.active && state.demo.active.recId === recId ? state.demo.active : null;
    if (active) {
      state.demo.active = null;
    }

    if (active && active.marked && osPath && window.Module && window.Module.FS) {
      try {
        const raw = window.Module.FS.readFile(osPath);
        if (raw && raw.byteLength >= 16) {
          const validBytes = ensureValidDm26(raw);
          const filename = buildDemoDownloadFilename(active);
          triggerBrowserDownload(validBytes, filename);
          state.demo.lastStopDownloadAt = Date.now();
          state.demo.lastStopDownloadBytes = validBytes.byteLength;
          appendConsole(`[Demo] Saved ${filename} (${formatBytesCompact(validBytes.byteLength)}, trigger: ${reason || 'end'}).`);

          // Keep a session-only re-download entry in memory (not IDB) in case browser blocked background download
          state.demo.recovered.unshift({
            key: `session:${active.storageKey}`,
            filename,
            totalBytes: validBytes.byteLength,
            marks: active.marks.slice(),
            mapname: active.mapname,
            updatedAt: Date.now(),
            bytes: validBytes,
            fromSession: true,
          });
          if (state.demo.recovered.length > 5) state.demo.recovered.pop();
          renderRecoveredDemosPanel();

          showToast({
            text: `Demo downloaded: ${filename} (${formatBytesCompact(validBytes.byteLength)})`,
            tone: 'ok',
            autoHideMs: 6500,
          });
        }
      } catch (e) {
        console.warn('[OpenJK] Failed to read finalized demo:', e);
      } finally {
        deletePendingDemoFromDb(active.storageKey);
      }

      if (active.restartAfterStop && state.autoDemo) {
        setTimeout(() => {
          const cur = getLiveStatus();
          if (cur.state === 8 && !cur.intermission && !cur.demoRecording && cur.autoDemo) {
            const nextRecName = state.useNewmod
              ? 'LastDemo/LastDemo_recording'
              : buildFreshRecordName(cur.mapname);
            execCommand(`record ${nextRecName}`);
          }
        }, 120);
      }
    } else if (active) {
      deletePendingDemoFromDb(active.storageKey);
    }

    syncAutoDemoHud(getLiveStatus());
  };

  window.__jkOnDemoSavedFile = function (qpath, osPath) {
    if (!osPath || !window.Module || !window.Module.FS) return;
    try {
      const raw = window.Module.FS.readFile(osPath);
      if (!raw || raw.byteLength < 16) return;
      const validBytes = ensureValidDm26(raw);
      // Avoid double-downloading if the web HUD Save Demo flow just downloaded
      // the exact same recording on CL_StopRecord_f a moment earlier.
      if (
        state.demo.lastStopDownloadAt > 0 &&
        Date.now() - state.demo.lastStopDownloadAt < 3000 &&
        Math.abs(validBytes.byteLength - state.demo.lastStopDownloadBytes) <= 16
      ) {
        return;
      }
      let rel = String(qpath || osPath || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/^demos\//i, '');
      const extMatch = rel.match(/(\.dm_\d+)$/i);
      const ext = extMatch ? extMatch[1].toLowerCase() : '.dm_26';
      const stem = (extMatch ? rel.slice(0, -extMatch[1].length) : rel)
        .replace(/\//g, '_')
        .replace(/[^A-Za-z0-9._() -]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 96);
      const filename = `${stem || buildFreshRecordName(getLiveStatus().mapname)}${ext}`;

      triggerBrowserDownload(validBytes, filename);
      appendConsole(`[Demo] Saved ${filename} (${formatBytesCompact(validBytes.byteLength)}, via cgame).`);

      state.demo.recovered.unshift({
        key: `saved:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 6)}`,
        filename,
        totalBytes: validBytes.byteLength,
        marks: [],
        mapname: getLiveStatus().mapname || '',
        updatedAt: Date.now(),
        bytes: validBytes,
        fromSession: true,
      });
      if (state.demo.recovered.length > 5) state.demo.recovered.pop();
      renderRecoveredDemosPanel();

      showToast({
        text: `Demo downloaded: ${filename} (${formatBytesCompact(validBytes.byteLength)})`,
        tone: 'ok',
        autoHideMs: 6500,
      });
    } catch (e) {
      console.warn('[OpenJK] Failed to read cgame-saved demo:', e);
    }
  };

  let idbfsSyncPromise = Promise.resolve(true);

  function flushIdbfsNow() {
    if (!state.idbfsMounted || !window.Module || !window.Module.FS) {
      return Promise.resolve(false);
    }
    if (state.syncTimer) {
      clearTimeout(state.syncTimer);
      state.syncTimer = null;
    }
    const next = idbfsSyncPromise.then(
      () =>
        new Promise((resolve) => {
          try {
            window.Module.FS.syncfs(false, (err) => {
              if (err) console.warn('[OpenJK] IDBFS flush failed:', err);
              resolve(!err);
            });
          } catch (_) {
            resolve(false);
          }
        })
    );
    idbfsSyncPromise = next.catch(() => false);
    return next;
  }

  function scheduleIdbfsFlush() {
    if (!state.idbfsMounted || !window.Module || !window.Module.FS) return;
    if (state.syncTimer) clearTimeout(state.syncTimer);
    state.syncTimer = setTimeout(() => {
      state.syncTimer = null;
      flushIdbfsNow();
    }, 400);
  }

  window.__jkOnConfigWritten = scheduleIdbfsFlush;
  window.__jkScheduleIdbfsFlush = scheduleIdbfsFlush;
  window.__jkOnQuitRequested = function () {
    // Immediately unlock pointer, clear touch state, and show the connect screen,
    // while giving CL_Disconnect's 3 reliable disconnect packets 60ms to flush over QUIC.
    releaseAllTouchInputs();
    exitPointerLockSafe();
    state.net.lastError = '';
    state.lastConnState = 1;
    openConnectDialog();
    setTimeout(() => {
      closeTransport();
      updateHud();
    }, 60);
  };

  // =========================================================================
  // 8. UI Wiring & Engine Boot
  // =========================================================================
  // =========================================================================
  // 8b. Live Server Browser & Desktop jampconfig.cfg Importer
  // =========================================================================
  function loadRecentServers() {
    try {
      const raw = JSON.parse(localStorage.getItem(RECENT_SERVERS_STORAGE_KEY) || '[]');
      if (Array.isArray(raw)) {
        state.serverBrowser.recent = raw
          .filter((x) => x && typeof x.address === 'string' && x.address.trim())
          .slice(0, 12);
      }
    } catch (_) {
      state.serverBrowser.recent = [];
    }
  }

  function recordRecentServer(entry) {
    if (!entry || !entry.address) return;
    const addrLower = entry.address.trim().toLowerCase();
    const next = state.serverBrowser.recent.filter(
      (x) => (x.address || '').toLowerCase() !== addrLower
    );
    next.unshift({
      address: entry.address.trim(),
      name: entry.name || entry.address.trim(),
      cleanName: entry.cleanName || entry.address.trim(),
      map: entry.map || '',
      gametypeLabel: entry.gametypeLabel || '',
      hasOwnGateway: Boolean(entry.hasOwnGateway && entry.wtUrl),
      wtUrl: entry.wtUrl || '',
      wtMode: entry.wtMode || '',
      lastJoinedAt: Date.now(),
    });
    state.serverBrowser.recent = next.slice(0, 12);
    try {
      localStorage.setItem(RECENT_SERVERS_STORAGE_KEY, JSON.stringify(state.serverBrowser.recent));
    } catch (_) {}
  }

  function appendJkaColoredText(parentEl, rawText) {
    const str = String(rawText || '');
    const re = /\^([0-7])/g;
    let lastIdx = 0;
    let curColor = null;
    let match;
    while ((match = re.exec(str)) !== null) {
      if (match.index > lastIdx) {
        const chunk = str.slice(lastIdx, match.index);
        if (curColor !== null) {
          const span = document.createElement('span');
          span.className = `jka-c${curColor}`;
          span.appendChild(document.createTextNode(chunk));
          parentEl.appendChild(span);
        } else {
          parentEl.appendChild(document.createTextNode(chunk));
        }
      }
      curColor = match[1];
      lastIdx = match.index + 2;
    }
    if (lastIdx < str.length) {
      const tail = str.slice(lastIdx);
      if (curColor !== null) {
        const span = document.createElement('span');
        span.className = `jka-c${curColor}`;
        span.appendChild(document.createTextNode(tail));
        parentEl.appendChild(span);
      } else {
        parentEl.appendChild(document.createTextNode(tail));
      }
    }
  }

  function updateSelectedServerSummary() {
    const summaryEl = document.getElementById('server-selected-summary');
    const addrInput = document.getElementById('input-server-addr');
    const addr = (addrInput ? addrInput.value : state.wtConfig.serverAddr || '').trim();
    state.serverBrowser.selectedAddr = addr;
    if (!summaryEl) return;
    if (!addr) {
      summaryEl.textContent = 'Select a server below';
      return;
    }
    const found = state.serverBrowser.servers.find(
      (s) => s.address.toLowerCase() === addr.toLowerCase()
    );
    if (found) {
      const mapPart = found.map ? ` · ${found.map}` : '';
      summaryEl.textContent = `Selected: ${found.cleanName}${mapPart}`;
    } else {
      summaryEl.textContent = `Selected: ${addr}`;
    }
  }

  function syncSelectedServerRowUI() {
    const tbody = document.getElementById('server-table-body');
    if (!tbody) return;
    const selectedLower = (state.serverBrowser.selectedAddr || '').trim().toLowerCase();
    for (const tr of tbody.querySelectorAll('tr[data-server-addr]')) {
      const unavailable = tr.classList.contains('srv-unavailable');
      const isSelected = !unavailable && (tr.dataset.serverAddr || '').toLowerCase() === selectedLower;
      tr.classList.toggle('selected', isSelected);
      if (isSelected) {
        tr.setAttribute('aria-selected', 'true');
      } else {
        tr.removeAttribute('aria-selected');
      }
      const btn = tr.querySelector('.btn-row-join');
      if (btn) btn.classList.toggle('primary', isSelected && !btn.disabled);
    }
  }

  function selectServerEntry(srv, { connectNow = false } = {}) {
    if (!srv || !srv.address) return;
    if (!isServerJoinable(srv)) return;
    const srvInput = document.getElementById('input-server-addr');
    const wtInput = document.getElementById('input-wt-url');
    const hashInput = document.getElementById('input-cert-hash');
    const prevAddr = (state.serverBrowser.selectedAddr || state.wtConfig.serverAddr || '').trim().toLowerCase();
    const nextAddr = srv.address.trim().toLowerCase();
    if (srvInput) {
      srvInput.value = srv.address;
      srvInput.removeAttribute('aria-invalid');
    }
    const preferredWt = getPreferredGatewayForServer(srv);
    if (preferredWt) {
      if (wtInput) wtInput.value = preferredWt;
      state.wtConfig.wtUrl = preferredWt;
    }
    if (prevAddr !== nextAddr) {
      if (hashInput) hashInput.value = '';
      state.wtConfig.certHashBase64 = '';
    }
    state.wtConfig.serverAddr = srv.address;
    state.serverBrowser.selectedAddr = srv.address;
    updateSelectedServerSummary();
    syncSelectedServerRowUI();

    if (connectNow) {
      const form = document.getElementById('connect-form');
      const connectBtn = document.getElementById('btn-connect');
      if (form && typeof form.requestSubmit === 'function') {
        form.requestSubmit(connectBtn || undefined);
      } else if (connectBtn) {
        connectBtn.click();
      }
    }
  }

  // --- Browser-Side Direct WebTransport Ping Measurement ---
  const WT_PING_WORKER_URL = '/wt_ping_worker.js?v=live-ping-2';
  const CLIENT_PING_TTL_MS = 30000;
  const CLIENT_PING_TIMEOUT_MS = 2500;
  const CLIENT_PING_DIRECT_CONCURRENCY = 4;
  const CLIENT_PING_LAN_CONCURRENCY = 3;
  const CLIENT_PING_LAN_MAX_ROWS = 12;
  const CLIENT_PING_LAN_PROBE_TTL_MS = 60000;

  function ensurePingWorker() {
    const sb = state.serverBrowser;
    if (sb.pingWorkerFailed || typeof Worker !== 'function') return null;
    if (sb.pingWorker) return sb.pingWorker;
    try {
      const worker = new Worker(WT_PING_WORKER_URL);
      worker.onmessage = (ev) => {
        const msg = ev && ev.data;
        if (!msg || msg.type !== 'pingResult') return;
        const resolve = sb.activePingRequests.get(msg.reqId);
        if (resolve) {
          sb.activePingRequests.delete(msg.reqId);
          resolve({
            aborted: Boolean(msg.aborted),
            ok: Boolean(msg.ok),
            handshakeFailed: Boolean(msg.handshakeFailed),
            rtt: typeof msg.rtt === 'number' ? msg.rtt : null,
          });
        }
      };
      worker.onerror = () => {
        sb.pingWorkerFailed = true;
        if (sb.pingWorker === worker) {
          sb.pingWorker = null;
        }
        try {
          worker.terminate();
        } catch (_) {}
        for (const [reqId, resolve] of sb.activePingRequests.entries()) {
          sb.activePingRequests.delete(reqId);
          try {
            resolve({ workerFallback: true });
          } catch (_) {}
        }
      };
      sb.pingWorker = worker;
      return worker;
    } catch (_) {
      sb.pingWorkerFailed = true;
      return null;
    }
  }

  function probeWtDatagramPingViaWorker(wtUrl, certHashBase64, timeoutMs, gen) {
    const sb = state.serverBrowser;
    const worker = ensurePingWorker();
    if (!worker) return null;
    if (gen !== sb.pingGen || !canRunClientPings()) {
      return Promise.resolve({ aborted: true, ok: false, handshakeFailed: false, rtt: null });
    }
    return new Promise((resolve) => {
      const reqId = ++sb.pingReqSeq;
      let settled = false;
      let guardTimer = null;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        if (guardTimer !== null) {
          clearTimeout(guardTimer);
          guardTimer = null;
        }
        sb.activePingRequests.delete(reqId);
        resolve(res);
      };
      sb.activePingRequests.set(reqId, finish);
      // Worker enforces its own exact timeoutMs off the main thread; this guard only
      // prevents leaked promises if the worker dies silently, and must outlive initial
      // Wasm/WebGL main-thread startup hitches (which can stall main-thread timers >4s).
      guardTimer = setTimeout(() => {
        finish({ aborted: gen !== sb.pingGen, ok: false, handshakeFailed: true, rtt: null });
      }, Math.max(5000, timeoutMs + 12000));

      let hashPayload = null;
      const transfer = [];
      const hashBytes = decodeBase64Bytes(certHashBase64);
      if (hashBytes && hashBytes.byteLength === 32) {
        hashPayload = hashBytes.buffer;
        transfer.push(hashPayload);
      }
      try {
        worker.postMessage(
          { type: 'ping', reqId, gen, wtUrl, hashBytes: hashPayload, timeoutMs },
          transfer
        );
      } catch (_) {
        finish({ aborted: false, ok: false, handshakeFailed: true, rtt: null });
      }
    });
  }

  let _pingLatin1Decoder = null;
  try {
    if (typeof TextDecoder === 'function') {
      _pingLatin1Decoder = new TextDecoder('latin1');
    }
  } catch (_) {
    try {
      if (typeof TextDecoder === 'function') {
        _pingLatin1Decoder = new TextDecoder();
      }
    } catch (_e2) {}
  }

  function isConnectDialogOpen() {
    const dlg = document.getElementById('connect-dialog');
    return Boolean(dlg && dlg.open);
  }

  function canRunClientPings() {
    return (
      typeof WebTransport === 'function' &&
      isConnectDialogOpen() &&
      !state.net.connecting &&
      !state.net.ready
    );
  }

  function getClientPingEntry(addr) {
    const key = String(addr || '').trim().toLowerCase();
    if (!key) return null;
    return state.serverBrowser.clientPings[key] || null;
  }

  function getServerSortPing(srv) {
    const cp = getClientPingEntry(srv && srv.address);
    if (cp && cp.status === 'ok' && typeof cp.rtt === 'number' && cp.rtt > 0) {
      return cp.rtt;
    }
    if (cp && cp.status === 'unreachable') {
      return 99998;
    }
    if (srv && typeof srv.ping === 'number' && srv.ping > 0) {
      return 10000 + srv.ping;
    }
    return 99999;
  }

  function sortBrowserServersForDisplay(list) {
    return list.slice().sort((a, b) => {
      const aJoin = isServerJoinable(a) ? 0 : 1;
      const bJoin = isServerJoinable(b) ? 0 : 1;
      if (aJoin !== bJoin) return aJoin - bJoin;

      const aOwn = a && a.hasOwnGateway && a.wtUrl ? 0 : 1;
      const bOwn = b && b.hasOwnGateway && b.wtUrl ? 0 : 1;
      if (aOwn !== bOwn) return aOwn - bOwn;

      const aHum = Number((a && a.humans) || 0);
      const bHum = Number((b && b.humans) || 0);
      if (aHum !== bHum) return bHum - aHum;

      const aPing = getServerSortPing(a);
      const bPing = getServerSortPing(b);
      if (aPing !== bPing) return aPing - bPing;

      const aFeat = a && a.isFeatured ? 0 : 1;
      const bFeat = b && b.isFeatured ? 0 : 1;
      if (aFeat !== bFeat) return aFeat - bFeat;

      const aName = String((a && (a.cleanName || a.address)) || '').toLowerCase();
      const bName = String((b && (b.cleanName || b.address)) || '').toLowerCase();
      return aName.localeCompare(bName);
    });
  }

  function schedulePingTableRender() {
    const sb = state.serverBrowser;
    if (sb.pingRenderTimer !== null) return;
    sb.pingRenderTimer = setTimeout(() => {
      sb.pingRenderTimer = null;
      if (isConnectDialogOpen()) {
        renderServerTable();
      }
    }, 35);
  }

  function abortClientPings({ clearCache = false } = {}) {
    const sb = state.serverBrowser;
    sb.pingGen += 1;
    sb.directPingQueue = [];
    sb.lanPingQueue = [];
    if (sb.pingRenderTimer !== null) {
      clearTimeout(sb.pingRenderTimer);
      sb.pingRenderTimer = null;
    }
    if (sb.pingWorker) {
      try {
        sb.pingWorker.postMessage({ type: 'abort', gen: sb.pingGen });
      } catch (_) {}
    }
    for (const [reqId, resolve] of sb.activePingRequests.entries()) {
      sb.activePingRequests.delete(reqId);
      try {
        resolve({ aborted: true, ok: false, handshakeFailed: false, rtt: null });
      } catch (_) {}
    }
    for (const resolveAbort of sb.pingAbortResolvers) {
      try {
        resolveAbort();
      } catch (_) {}
    }
    sb.pingAbortResolvers.clear();
    for (const tr of sb.activePingTransports) {
      try {
        tr.close({ closeCode: 0, reason: 'abort' });
      } catch (_) {}
    }
    sb.activePingTransports.clear();
    if (clearCache) {
      sb.clientPings = Object.create(null);
    } else {
      for (const k of Object.keys(sb.clientPings)) {
        if (sb.clientPings[k] && sb.clientPings[k].status === 'measuring') {
          delete sb.clientPings[k];
        }
      }
    }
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
    if (_pingLatin1Decoder) {
      text = _pingLatin1Decoder.decode(bytes.subarray(4));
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
    const sb = state.serverBrowser;
    if (gen !== sb.pingGen || !canRunClientPings()) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        sb.pingAbortResolvers.delete(onAbort);
        resolve(ok);
      };
      const onAbort = () => finish(false);
      sb.pingAbortResolvers.add(onAbort);
      const timer = setTimeout(() => finish(gen === sb.pingGen && canRunClientPings()), Math.max(0, ms));
    });
  }

  function raceTimeoutAndAbort(promise, timeoutMs, gen) {
    const sb = state.serverBrowser;
    if (gen !== sb.pingGen || !canRunClientPings()) {
      if (promise && typeof promise.catch === 'function') promise.catch(() => {});
      return Promise.reject(new Error('aborted'));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        sb.pingAbortResolvers.delete(onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('aborted'));
      };
      sb.pingAbortResolvers.add(onAbort);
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

  async function probeSingleWtDatagramPing(wtUrl, certHashBase64, deadlineMs, gen) {
    const sb = state.serverBrowser;
    if (gen !== sb.pingGen || !canRunClientPings()) {
      return { aborted: true, ok: false, rtt: null };
    }
    const remReady = deadlineMs - performance.now();
    if (remReady < 80) {
      return { aborted: false, ok: false, handshakeFailed: true, rtt: null };
    }

    const workerPromise = probeWtDatagramPingViaWorker(wtUrl, certHashBase64, remReady, gen);
    if (workerPromise) {
      const workerRes = await workerPromise;
      if (!workerRes || !workerRes.workerFallback) {
        return workerRes;
      }
    }

    let tr = null;
    let reader = null;
    let writer = null;
    try {
      const wtOptions = buildWebTransportOptions(certHashBase64);
      tr = new WebTransport(wtUrl, wtOptions);
      // Always attach silent rejection handlers so failed/aborted probes never emit console errors
      tr.closed.catch(() => {});
      tr.ready.catch(() => {});
      sb.activePingTransports.add(tr);

      try {
        await raceTimeoutAndAbort(tr.ready, remReady, gen);
      } catch (err) {
        if (gen !== sb.pingGen || !canRunClientPings()) {
          return { aborted: true, ok: false, rtt: null };
        }
        return { aborted: false, ok: false, handshakeFailed: true, rtt: null };
      }

      if (gen !== sb.pingGen || !canRunClientPings()) {
        return { aborted: true, ok: false, rtt: null };
      }

      reader = tr.datagrams.readable.getReader();
      writer = openDatagramWriter(tr);

      const samples = [];
      for (let attempt = 0; attempt < 2; attempt++) {
        if (gen !== sb.pingGen || !canRunClientPings()) {
          return { aborted: true, ok: false, rtt: null };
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
          if (gen !== sb.pingGen || !canRunClientPings()) {
            return { aborted: true, ok: false, rtt: null };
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
            return { aborted: true, ok: false, rtt: null };
          }
        }
      }

      if (samples.length > 0) {
        return {
          aborted: false,
          ok: true,
          handshakeFailed: false,
          rtt: Math.max(1, Math.round(Math.min(...samples))),
        };
      }
      return { aborted: false, ok: false, handshakeFailed: false, rtt: null };
    } catch (_) {
      if (gen !== sb.pingGen || !canRunClientPings()) {
        return { aborted: true, ok: false, rtt: null };
      }
      return { aborted: false, ok: false, handshakeFailed: true, rtt: null };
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
        sb.activePingTransports.delete(tr);
        try {
          tr.close({ closeCode: 0, reason: 'ping' });
        } catch (_) {}
      }
    }
  }

  function resolveClientPingTarget(srv, viaLan) {
    try {
      if (!viaLan && srv && srv.hasOwnGateway && srv.wtUrl) {
        const prefUrl = getPreferredGatewayForServer(srv);
        const plan = resolveConnectionPlan(prefUrl, srv.address, { preferServerOwnGateway: true });
        const ownNorm = normalizeWtUrl(srv.wtUrl, plan.parsedServer.port);
        const fallbackUrl = ownNorm && ownNorm !== plan.wtUrl ? ownNorm : '';
        return { wtUrl: plan.wtUrl, fallbackUrl, viaLan: false };
      }
      if (viaLan && hasLanGateway()) {
        const lanUrl = getEffectiveLanGatewayUrl();
        const plan = resolveConnectionPlan(lanUrl, srv.address, { preferServerOwnGateway: false });
        return { wtUrl: plan.wtUrl, fallbackUrl: '', viaLan: true };
      }
    } catch (_) {}
    return null;
  }

  async function resolveLanGatewayCertHash(wtUrl, { refresh = false } = {}) {
    const sb = state.serverBrowser;
    let originKey = wtUrl;
    try {
      originKey = new URL(wtUrl).origin;
    } catch (_) {}
    const now = Date.now();
    const cached = sb.lanProbeCache[originKey];
    if (!refresh && cached && now - cached.fetchedAt < CLIENT_PING_LAN_PROBE_TTL_MS) {
      return cached.requiresHash ? cached.certHashBase64 : '';
    }
    try {
      const probe = await probeWtCertificate(wtUrl, { refresh });
      if (probe && !probe.unavailable && probe.ok) {
        const entry = {
          requiresHash: Boolean(probe.requiresHash),
          certHashBase64: String(probe.certHashBase64 || ''),
          fetchedAt: Date.now(),
        };
        sb.lanProbeCache[originKey] = entry;
        return entry.requiresHash ? entry.certHashBase64 : '';
      }
    } catch (_) {}
    return '';
  }

  async function runClientPingTask(task) {
    const sb = state.serverBrowser;
    const { srv, addrKey, wtUrl, fallbackUrl, viaLan, gen } = task;
    if (gen !== sb.pingGen || !canRunClientPings()) return;

    const deadlineMs = performance.now() + CLIENT_PING_TIMEOUT_MS;
    let usedHash = '';
    try {
      if (viaLan) {
        usedHash = await resolveLanGatewayCertHash(wtUrl, { refresh: false });
      } else if (srv.wtRequiresHash) {
        usedHash = String(srv.wtCertHash || '').trim();
        if (!usedHash && deadlineMs - performance.now() > 600) {
          try {
            const p = await probeWtCertificate(wtUrl, { refresh: false });
            if (p && p.ok && p.certHashBase64) {
              usedHash = String(p.certHashBase64);
              srv.wtCertHash = usedHash;
            }
          } catch (_) {}
        }
      }
    } catch (_) {}

    if (gen !== sb.pingGen || !canRunClientPings()) return;

    let res = await probeSingleWtDatagramPing(wtUrl, usedHash, deadlineMs, gen);
    if (res.aborted || gen !== sb.pingGen || !canRunClientPings()) return;

    // One cert-hash refresh retry on TLS handshake failure when self-signed cert may have rotated
    if (!res.ok && res.handshakeFailed && deadlineMs - performance.now() > 450) {
      if (viaLan || srv.wtRequiresHash) {
        let refreshedHash = '';
        try {
          if (viaLan) {
            refreshedHash = await resolveLanGatewayCertHash(wtUrl, { refresh: true });
          } else {
            const p2 = await probeWtCertificate(wtUrl, { refresh: true });
            if (p2 && p2.ok && p2.certHashBase64) {
              refreshedHash = String(p2.certHashBase64);
              srv.wtCertHash = refreshedHash;
            }
          }
        } catch (_) {}
        if (
          gen === sb.pingGen &&
          canRunClientPings() &&
          refreshedHash &&
          refreshedHash !== usedHash &&
          deadlineMs - performance.now() > 250
        ) {
          usedHash = refreshedHash;
          res = await probeSingleWtDatagramPing(wtUrl, usedHash, deadlineMs, gen);
        }
      }
      if (
        !res.ok &&
        !res.aborted &&
        !viaLan &&
        fallbackUrl &&
        fallbackUrl !== wtUrl &&
        gen === sb.pingGen &&
        canRunClientPings() &&
        deadlineMs - performance.now() > 250
      ) {
        res = await probeSingleWtDatagramPing(fallbackUrl, usedHash, deadlineMs, gen);
      }
    }

    if (res.aborted || gen !== sb.pingGen || !canRunClientPings()) return;

    sb.clientPings[addrKey] = {
      status: res.ok && typeof res.rtt === 'number' && res.rtt > 0 ? 'ok' : 'unreachable',
      rtt: res.ok && typeof res.rtt === 'number' && res.rtt > 0 ? res.rtt : null,
      via: viaLan ? 'lan' : 'direct',
      measuredAt: Date.now(),
      wtUrl,
      gen,
    };
    schedulePingTableRender();
  }

  function drainClientPingPool(isLan) {
    const sb = state.serverBrowser;
    const queue = isLan ? sb.lanPingQueue : sb.directPingQueue;
    const maxConc = isLan ? CLIENT_PING_LAN_CONCURRENCY : CLIENT_PING_DIRECT_CONCURRENCY;
    while (queue.length > 0 && canRunClientPings()) {
      const active = isLan ? sb.lanPingActive : sb.directPingActive;
      if (active >= maxConc) break;
      const task = queue.shift();
      if (!task || task.gen !== sb.pingGen) continue;
      if (isLan) sb.lanPingActive += 1;
      else sb.directPingActive += 1;
      runClientPingTask(task)
        .catch(() => {})
        .finally(() => {
          if (isLan) sb.lanPingActive = Math.max(0, sb.lanPingActive - 1);
          else sb.directPingActive = Math.max(0, sb.directPingActive - 1);
          drainClientPingPool(isLan);
        });
    }
  }

  function scheduleClientPings() {
    const sb = state.serverBrowser;
    if (!canRunClientPings()) return;
    const gen = sb.pingGen;
    const now = Date.now();
    const { visible, lanAvail } = getFilteredServerView();

    const needsProbe = (addrKey, targetWtUrl) => {
      const existing = sb.clientPings[addrKey];
      if (!existing) return true;
      if (existing.wtUrl !== targetWtUrl) return true;
      if (existing.status === 'measuring' && existing.gen === gen) return false;
      if ((existing.status === 'ok' || existing.status === 'unreachable') && now - existing.measuredAt < CLIENT_PING_TTL_MS) {
        return false;
      }
      return true;
    };

    // 1. All direct hasOwnGateway servers (prioritize currently visible ones first)
    const directCandidates = [];
    const seenDirect = new Set();
    for (const srv of visible) {
      if (srv && srv.hasOwnGateway && srv.wtUrl && !srv.offline) {
        const k = String(srv.address || '').trim().toLowerCase();
        if (k && !seenDirect.has(k)) {
          seenDirect.add(k);
          directCandidates.push(srv);
        }
      }
    }
    for (const srv of sb.servers) {
      if (srv && srv.hasOwnGateway && srv.wtUrl && !srv.offline) {
        const k = String(srv.address || '').trim().toLowerCase();
        if (k && !seenDirect.has(k)) {
          seenDirect.add(k);
          directCandidates.push(srv);
        }
      }
    }

    let enqueuedAny = false;
    for (const srv of directCandidates) {
      const addrKey = String(srv.address || '').trim().toLowerCase();
      const target = resolveClientPingTarget(srv, false);
      if (!target || !needsProbe(addrKey, target.wtUrl)) continue;
      sb.clientPings[addrKey] = {
        status: 'measuring',
        rtt: null,
        via: 'direct',
        measuredAt: 0,
        wtUrl: target.wtUrl,
        gen,
      };
      sb.directPingQueue.push({
        srv,
        addrKey,
        wtUrl: target.wtUrl,
        fallbackUrl: target.fallbackUrl,
        viaLan: false,
        gen,
      });
      enqueuedAny = true;
    }

    // 2. When LAN gateway is available, also probe top 12 visible non-WT servers via LAN gateway
    if (lanAvail) {
      let lanCount = 0;
      for (const srv of visible) {
        if (lanCount >= CLIENT_PING_LAN_MAX_ROWS) break;
        if (!srv || srv.offline || (srv.hasOwnGateway && srv.wtUrl)) continue;
        lanCount += 1;
        const addrKey = String(srv.address || '').trim().toLowerCase();
        const target = resolveClientPingTarget(srv, true);
        if (!target || !needsProbe(addrKey, target.wtUrl)) continue;
        sb.clientPings[addrKey] = {
          status: 'measuring',
          rtt: null,
          via: 'lan',
          measuredAt: 0,
          wtUrl: target.wtUrl,
          gen,
        };
        sb.lanPingQueue.push({
          srv,
          addrKey,
          wtUrl: target.wtUrl,
          fallbackUrl: '',
          viaLan: true,
          gen,
        });
        enqueuedAny = true;
      }
    }

    if (enqueuedAny) {
      schedulePingTableRender();
    }
    drainClientPingPool(false);
    drainClientPingPool(true);
  }

  function getFilteredServerView() {
    const sb = state.serverBrowser;
    const q = (sb.query || '').trim().toLowerCase();
    const lanAvail = hasLanGateway();
    let list;
    if (sb.filter === 'recent') {
      const byAddr = new Map(sb.servers.map((s) => [s.address.toLowerCase(), s]));
      list = sb.recent.map((r) => {
        const live = byAddr.get((r.address || '').toLowerCase());
        if (live) return live;
        return {
          address: r.address,
          name: r.name || r.address,
          cleanName: r.cleanName || r.address,
          map: r.map || '—',
          gametype: -1,
          gametypeLabel: r.gametypeLabel || 'Recent',
          humans: 0,
          bots: 0,
          players: 0,
          maxPlayers: 0,
          needPass: false,
          ping: -1,
          isLocal: r.address.toLowerCase() === (state.defaultWtConfig.serverAddr || '').toLowerCase(),
          isFeatured: false,
          hasOwnGateway: Boolean(r.hasOwnGateway && r.wtUrl),
          wtUrl: r.wtUrl || '',
          wtMode: r.wtMode || '',
          offline: true,
        };
      });
    } else if (sb.filter === 'ctf') {
      list = sb.servers.filter((s) => s.gametype === 8 || s.gametype === 9 || s.isLocal);
    } else if (sb.filter === 'populated') {
      list = sb.servers.filter((s) => s.humans > 0);
    } else {
      list = sb.servers.slice();
    }

    if (q) {
      list = list.filter((s) => {
        const hay = `${s.cleanName || ''} ${s.map || ''} ${s.gametypeLabel || ''} ${s.mod || ''} ${s.address || ''}`.toLowerCase();
        return hay.includes(q);
      });
    }

    let hiddenUnavailableCount = 0;
    let visible = list;
    if (!lanAvail && !sb.showUnavailable && sb.filter !== 'recent') {
      visible = list.filter((s) => isServerJoinable(s));
      hiddenUnavailableCount = list.length - visible.length;
    }

    if (sb.filter !== 'recent') {
      visible = sortBrowserServersForDisplay(visible);
    }

    return { visible, hiddenUnavailableCount, totalMatched: list.length, lanAvail };
  }

  function getFilteredServers() {
    return getFilteredServerView().visible;
  }

  function renderServerTable() {
    const tbody = document.getElementById('server-table-body');
    const metaEl = document.getElementById('server-browser-meta');
    if (!tbody) return;

    const sb = state.serverBrowser;
    const { visible: filtered, hiddenUnavailableCount, lanAvail } = getFilteredServerView();
    const selectedLower = (sb.selectedAddr || '').trim().toLowerCase();

    const showUnavailWrap = document.getElementById('server-show-unavailable-wrap');
    const showUnavailChk = document.getElementById('chk-show-unavailable');
    if (showUnavailWrap) showUnavailWrap.hidden = lanAvail;
    if (showUnavailChk) showUnavailChk.checked = Boolean(sb.showUnavailable);

    if (metaEl) {
      const pendingSuffix = sb.wtProbePending
        ? ' (checking gateways…)'
        : sb.loading
          ? ' (updating…)'
          : '';
      if (sb.loading && sb.servers.length === 0) {
        metaEl.textContent = 'Refreshing live servers…';
      } else if (sb.error && sb.servers.length === 0) {
        metaEl.textContent = 'Could not reach server list — use Direct Connect below';
      } else if (!lanAvail && !sb.showUnavailable && sb.filter !== 'recent' && hiddenUnavailableCount > 0) {
        metaEl.textContent = `${filtered.length} playable server${filtered.length === 1 ? '' : 's'} · ${hiddenUnavailableCount} without WebTransport hidden${pendingSuffix}`;
      } else if (!lanAvail && (sb.showUnavailable || sb.filter === 'recent')) {
        const playableCount = filtered.filter((s) => isServerJoinable(s)).length;
        const unavailCount = filtered.length - playableCount;
        if (unavailCount > 0) {
          metaEl.textContent = `${playableCount} playable · ${unavailCount} unavailable${pendingSuffix}`;
        } else {
          metaEl.textContent = `${filtered.length} playable server${filtered.length === 1 ? '' : 's'}${pendingSuffix}`;
        }
      } else {
        const modeLabel =
          sb.filter === 'ctf'
            ? 'CTF'
            : sb.filter === 'populated'
              ? 'active'
              : sb.filter === 'recent'
                ? 'recent'
                : 'online';
        metaEl.textContent = `${filtered.length} ${modeLabel} server${filtered.length === 1 ? '' : 's'}${pendingSuffix}`;
      }
    }

    tbody.textContent = '';

    if (filtered.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.className = 'server-empty-state';
      if (sb.loading) {
        td.textContent = 'Scanning live Jedi Academy servers…';
      } else if (!lanAvail && hiddenUnavailableCount > 0 && sb.wtProbePending) {
        td.textContent = 'Checking servers for WebTransport gateways…';
      } else if (!lanAvail && hiddenUnavailableCount > 0) {
        td.textContent = sb.query
          ? `No playable servers match "${sb.query}" (${hiddenUnavailableCount} without WebTransport hidden). Enable "Show unavailable" or configure a LAN gateway in Advanced Connection.`
          : `No servers with WebTransport found in this filter (${hiddenUnavailableCount} without WebTransport hidden). Enable "Show unavailable" or configure a LAN gateway in Advanced Connection.`;
      } else if (sb.filter === 'recent') {
        td.textContent = 'No recent servers yet. Join a server from CTF or All Modes to save it here.';
      } else if (sb.query) {
        td.textContent = `No servers match "${sb.query}". Try clearing the search or switching to All Modes.`;
      } else {
        td.textContent = 'No servers found for this filter. Try Refresh or Direct Connect below.';
      }
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    const UNAVAIL_TOOLTIP =
      'This server does not expose a WebTransport gateway and no LAN gateway is configured';

    const frag = document.createDocumentFragment();
    for (const srv of filtered) {
      const tr = document.createElement('tr');
      const joinable = isServerJoinable(srv);
      const isSelected = joinable && Boolean(selectedLower && srv.address.toLowerCase() === selectedLower);
      if (isSelected) {
        tr.classList.add('selected');
        tr.setAttribute('aria-selected', 'true');
      }
      if (!joinable) {
        tr.classList.add('srv-unavailable');
        tr.setAttribute('aria-disabled', 'true');
        tr.title = UNAVAIL_TOOLTIP;
      }
      tr.dataset.serverAddr = srv.address;

      // Column 1: Server name (<th scope="row">)
      const th = document.createElement('th');
      th.scope = 'row';
      const nameWrap = document.createElement('div');
      nameWrap.className = 'srv-name-line';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'srv-name-text';
      nameSpan.title = `${srv.cleanName} (${srv.address})`;
      appendJkaColoredText(nameSpan, srv.name || srv.cleanName);
      nameWrap.appendChild(nameSpan);
      if (srv.isLocal) {
        const badge = document.createElement('span');
        badge.className = 'srv-badge local';
        badge.textContent = 'Local';
        nameWrap.appendChild(badge);
      }
      if (srv.hasOwnGateway && srv.wtUrl) {
        const wtBadge = document.createElement('span');
        wtBadge.className = 'srv-badge wt';
        wtBadge.textContent = 'WT';
        wtBadge.title =
          srv.wtMode === 'embedded'
            ? 'Direct embedded WebTransport gateway on game port'
            : srv.wtMode === 'sidecar'
              ? 'Direct co-hosted WebTransport sidecar gateway'
              : srv.wtMode === 'advertised'
                ? 'Server-advertised direct WebTransport gateway'
                : 'Direct WebTransport gateway';
        nameWrap.appendChild(wtBadge);
      }
      if (srv.needPass) {
        const lock = document.createElement('span');
        lock.className = 'srv-badge lock';
        lock.textContent = 'Pass';
        lock.title = 'Password required';
        nameWrap.appendChild(lock);
      }
      th.appendChild(nameWrap);
      tr.appendChild(th);

      // Column 2: Map
      const tdMap = document.createElement('td');
      tdMap.className = 'srv-map-cell';
      tdMap.textContent = srv.map || '—';
      tr.appendChild(tdMap);

      // Column 3: Players (humans + bots)
      const tdPlayers = document.createElement('td');
      tdPlayers.className = 'srv-players-cell';
      if (srv.maxPlayers > 0) {
        const humSpan = document.createElement('span');
        if (srv.humans > 0) humSpan.className = 'srv-players-active';
        humSpan.textContent = `${srv.humans} / ${srv.maxPlayers}`;
        tdPlayers.appendChild(humSpan);
        if (srv.bots > 0) {
          const botSpan = document.createElement('span');
          botSpan.className = 'srv-bots-tag';
          botSpan.textContent = `+${srv.bots}b`;
          botSpan.title = `${srv.bots} bot${srv.bots === 1 ? '' : 's'}`;
          tdPlayers.appendChild(botSpan);
        }
      } else {
        tdPlayers.textContent = '—';
      }
      tr.appendChild(tdPlayers);

      // Column 4: Mode
      const tdMode = document.createElement('td');
      tdMode.className = 'srv-mode-cell';
      tdMode.textContent = srv.gametypeLabel || '—';
      tr.appendChild(tdMode);

      // Column 5: Client-measured Ping (never display web server's srv.ping as client ping)
      const tdPing = document.createElement('td');
      tdPing.className = 'srv-ping-cell';
      const clientPing = getClientPingEntry(srv.address);
      if (!joinable) {
        tdPing.classList.add('ping-muted');
        tdPing.textContent = '—';
        tdPing.title =
          typeof srv.ping === 'number' && srv.ping > 0
            ? `Ping requires WebTransport or a LAN gateway (web server ping: ${srv.ping} ms)`
            : 'Ping requires WebTransport or a LAN gateway';
      } else if (clientPing && clientPing.status === 'ok' && typeof clientPing.rtt === 'number' && clientPing.rtt > 0) {
        tdPing.classList.add(clientPing.rtt < 60 ? 'ping-good' : clientPing.rtt < 120 ? 'ping-mid' : 'ping-high');
        tdPing.textContent = `${clientPing.rtt} ms`;
        tdPing.title =
          clientPing.via === 'lan'
            ? 'Ping from your browser via LAN gateway'
            : 'Direct ping from your browser via WebTransport';
      } else if (clientPing && clientPing.status === 'unreachable') {
        tdPing.classList.add('ping-muted');
        tdPing.textContent = '—';
        tdPing.title = 'Unreachable from your browser';
      } else if (
        typeof WebTransport === 'function' &&
        !srv.offline &&
        ((clientPing && clientPing.status === 'measuring') ||
          (!clientPing && srv.hasOwnGateway && srv.wtUrl && canRunClientPings()))
      ) {
        tdPing.classList.add('ping-muted');
        tdPing.textContent = '…';
        tdPing.title =
          srv.hasOwnGateway && srv.wtUrl
            ? 'Measuring direct ping from your browser…'
            : 'Measuring ping from your browser via LAN gateway…';
      } else {
        tdPing.classList.add('ping-muted');
        tdPing.textContent = '—';
        tdPing.title = srv.offline
          ? 'Server offline'
          : typeof WebTransport !== 'function'
            ? 'WebTransport unsupported in this browser'
            : !srv.hasOwnGateway
              ? 'Filter or search to measure ping via LAN gateway'
              : 'Open server browser to measure ping';
      }
      tr.appendChild(tdPing);

      // Column 6: One-click Join button (or disabled No WT state)
      const tdAct = document.createElement('td');
      tdAct.className = 'srv-action-cell';
      const joinBtn = document.createElement('button');
      joinBtn.type = 'button';
      if (joinable) {
        joinBtn.className = isSelected ? 'btn-row-join primary' : 'btn-row-join';
        joinBtn.textContent = 'Join';
        joinBtn.setAttribute('aria-label', `Join ${srv.cleanName}`);
        joinBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          selectServerEntry(srv, { connectNow: true });
        });
      } else {
        joinBtn.className = 'btn-row-join';
        joinBtn.textContent = 'No WT';
        joinBtn.disabled = true;
        joinBtn.setAttribute('aria-disabled', 'true');
        joinBtn.title = UNAVAIL_TOOLTIP;
        joinBtn.setAttribute('aria-label', `${srv.cleanName} unavailable — no WebTransport gateway`);
      }
      tdAct.appendChild(joinBtn);
      tr.appendChild(tdAct);

      if (joinable) {
        tr.addEventListener('click', () => {
          selectServerEntry(srv, { connectNow: false });
        });
        tr.addEventListener('dblclick', () => {
          selectServerEntry(srv, { connectNow: true });
        });
      }

      frag.appendChild(tr);
    }
    tbody.appendChild(frag);
  }

  async function fetchServerBrowser({ force = false, bypassClientCache = false } = {}) {
    const sb = state.serverBrowser;
    if (sb.loading) return sb.servers;
    if (sb.wtPollTimer) {
      clearTimeout(sb.wtPollTimer);
      sb.wtPollTimer = null;
    }
    if (force) {
      sb.wtPollCount = 0;
      abortClientPings({ clearCache: true });
    }
    const ageMs = Date.now() - (sb.updatedAt || 0);
    if (!force && !bypassClientCache && !sb.wtProbePending && sb.servers.length > 0 && ageMs < 15000) {
      renderServerTable();
      scheduleClientPings();
      return sb.servers;
    }
    sb.loading = true;
    sb.error = '';
    const refreshBtn = document.getElementById('btn-refresh-servers');
    if (refreshBtn) refreshBtn.disabled = true;
    renderServerTable();

    try {
      const url = force ? '/api/servers?refresh=1' : '/api/servers';
      const resp = await fetch(url, { cache: 'no-store' });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const data = await resp.json();
      if (data && Array.isArray(data.servers)) {
        sb.servers = data.servers;
        sb.updatedAt = data.updatedAt || Date.now();
        sb.wtProbePending = Boolean(data.wtProbePending);
        sb.wtGatewayCount = Number(data.wtGatewayCount || 0);

        if (!state.explicitWtOrHostParam && !state.userEditedWtUrl) {
          const curAddr = (
            document.getElementById('input-server-addr')?.value ||
            state.wtConfig.serverAddr ||
            ''
          ).trim();
          const curMatch = curAddr ? findBrowserServerByAddr(curAddr) : null;
          if (curMatch && curMatch.hasOwnGateway && curMatch.wtUrl) {
            const preferredWt = getPreferredGatewayForServer(curMatch);
            if (preferredWt) {
              state.wtConfig.wtUrl = preferredWt;
              const wtInput = document.getElementById('input-wt-url');
              if (wtInput) wtInput.value = preferredWt;
            }
          } else if (!hasLanGateway() && !state.explicitServerParam && (!curMatch || !isServerJoinable(curMatch))) {
            const firstPlayable = sb.servers.find((s) => isServerJoinable(s));
            if (firstPlayable) {
              selectServerEntry(firstPlayable, { connectNow: false });
            }
          }
        }
      }
    } catch (err) {
      sb.error = String(err && err.message ? err.message : err);
    } finally {
      sb.loading = false;
      if (refreshBtn) refreshBtn.disabled = false;
      updateSelectedServerSummary();
      renderServerTable();
      scheduleClientPings();
      const connectDlg = document.getElementById('connect-dialog');
      const dialogOpenOrBooting = !state.engineReady || !connectDlg || connectDlg.open;
      if (sb.wtProbePending && sb.wtPollCount < 25 && dialogOpenOrBooting) {
        sb.wtPollTimer = setTimeout(() => {
          sb.wtPollTimer = null;
          const dlgNow = document.getElementById('connect-dialog');
          if (state.engineReady && dlgNow && !dlgNow.open) return;
          sb.wtPollCount += 1;
          fetchServerBrowser({ force: false, bypassClientCache: true });
        }, 2000);
      } else if (!sb.wtProbePending) {
        sb.wtPollCount = 0;
      }
    }
    return sb.servers;
  }

  // --- Desktop jampconfig.cfg / openjk.cfg Safe Parser & Importer ---
  const CFG_BLOCKED_EXACT = new Set([
    'r_mode',
    'r_customwidth',
    'r_customheight',
    'r_customaspect',
    'r_fullscreen',
    'r_gldriver',
    'r_colorbits',
    'r_depthbits',
    'r_stencilbits',
    'r_texturebits',
    'r_smp',
    'r_swapinterval',
    'r_gammashaders',
    'r_primitives',
    'r_allowextensions',
    'r_displayrefresh',
    'r_centerwindow',
    'r_noborder',
    'r_stereo',
    'r_ignorehwgamma',
    'r_finish',
    'r_glignorewicked3d',
    'r_lastvalidrenderer',
    'r_ignoreglerrors',
    'r_texturemode',
    's_khz',
    's_driver',
    's_initsound',
    's_useopenal',
    's_mixahead',
    's_mixprestep',
    's_separation',
    's_mutewhenunfocused',
    's_mutewhenminimized',
    'in_mouse',
    'in_nograb',
    'in_joystick',
    'in_interactivemode',
    'in_joyballscale',
    'in_logitechbug',
    'com_hunkmegs',
    'com_zonemegs',
    'com_soundmegs',
    'com_bootlogo',
    'com_introplayed',
    'com_affinity',
    'cl_allowdownload',
    'cl_skipmenu',
    'ui_bypassmainmenuload',
    'password',
    'rconpassword',
  ]);

  const CFG_BLOCKED_PREFIXES = [
    'r_ext_',
    'r_dynamicglow',
    's_sdl',
    's_al',
    'joy_',
    'fs_',
    'net_',
    'sv_',
    'vm_',
    'vid_',
    'sys_',
    'g_',
    'bot_',
    'com_wasm',
    'cl_wasm',
  ];

  const CFG_CONTROLS_EXACT = new Set([
    'sensitivity',
    'm_pitch',
    'm_yaw',
    'm_forward',
    'm_side',
    'm_filter',
    'cl_mouseaccel',
    'cl_mouseaccelstyle',
    'cl_mouseacceloffset',
    'cl_mousesenscap',
    'cl_yawspeed',
    'cl_pitchspeed',
    'cl_freelook',
    'cl_run',
    'cl_anglespeedkey',
    'cl_autolookcenter',
    'in_shiftedkeys',
  ]);

  const CFG_PLAYER_EXACT = new Set([
    'name',
    'model',
    'saber1',
    'saber2',
    'color1',
    'color2',
    'char_color_red',
    'char_color_green',
    'char_color_blue',
    'forcepowers',
    'sex',
    'team_model',
    'team_headmodel',
    'snaps',
    'rate',
    'com_maxfps',
    'cl_maxpackets',
    'cl_packetdup',
    'cl_timenudge',
  ]);

  const CFG_AV_EXACT = new Set([
    'r_gamma',
    'r_overbrightbits',
    'r_mapoverbrightbits',
    'r_picmip',
    's_volume',
    's_musicvolume',
    's_doppler',
    's_volumevoice',
  ]);

  const CFG_UI_RENDER_SAFE = new Set([
    'r_wideui',
    'r_drawfog',
    'r_dynamiclight',
    'r_noportals',
    'r_lodbias',
    'r_subdivisions',
    'r_detailtextures',
    'r_fastsky',
    'r_vertexlight',
    'r_ambientscale',
    'r_directedscale',
    'r_intensity',
    'r_shadows',
    'r_simplemipmaps',
    'r_showsky',
  ]);

  function tokenizeJkaCfgLine(line) {
    // Strip // comments outside quotes, then split ; commands outside quotes
    let stripped = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
        stripped += ch;
      } else if (!inQuotes && ch === '/' && line[i + 1] === '/') {
        break;
      } else {
        stripped += ch;
      }
    }

    const statements = [];
    let cur = '';
    inQuotes = false;
    for (let i = 0; i < stripped.length; i++) {
      const ch = stripped[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
        cur += ch;
      } else if (!inQuotes && ch === ';') {
        if (cur.trim()) statements.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) statements.push(cur.trim());

    const result = [];
    for (const stmt of statements) {
      const tokens = [];
      let tok = '';
      let q = false;
      let hasToken = false;
      for (let i = 0; i < stmt.length; i++) {
        const ch = stmt[i];
        if (ch === '"') {
          q = !q;
          hasToken = true;
        } else if (!q && /\s/.test(ch)) {
          if (hasToken) {
            tokens.push(tok);
            tok = '';
            hasToken = false;
          }
        } else {
          tok += ch;
          hasToken = true;
        }
      }
      if (hasToken) tokens.push(tok);
      if (tokens.length > 0) result.push(tokens);
    }
    return result;
  }

  function classifyDesktopCvar(cvarName) {
    const lower = String(cvarName || '').toLowerCase();
    if (!lower || !/^[a-z0-9_.-]+$/.test(lower)) return 'skip';
    if (CFG_BLOCKED_EXACT.has(lower)) return 'skip';
    for (const prefix of CFG_BLOCKED_PREFIXES) {
      if (lower.startsWith(prefix)) return 'skip';
    }
    if (CFG_CONTROLS_EXACT.has(lower)) return 'controls';
    if (CFG_PLAYER_EXACT.has(lower)) return 'player';
    if (CFG_AV_EXACT.has(lower)) return 'av';
    if (
      lower.startsWith('cg_') ||
      lower.startsWith('ui_') ||
      lower.startsWith('con_') ||
      lower.startsWith('scr_') ||
      lower.startsWith('mov_') ||
      lower.startsWith('cl_draw') ||
      CFG_UI_RENDER_SAFE.has(lower)
    ) {
      return 'ui';
    }
    return 'skip';
  }

  function sanitizeCfgVal(val) {
    return String(val ?? '')
      .replace(/[\r\n]/g, ' ')
      .replace(/"/g, "'")
      .trim();
  }

  function parseDesktopJkaConfig(text) {
    const bindsMap = new Map();
    const categories = {
      ui: new Map(),
      controls: new Map(),
      player: new Map(),
      av: new Map(),
    };
    const skipped = [];
    let sawUnbindAll = false;

    const lines = String(text || '').split(/\r?\n/);
    for (const rawLine of lines) {
      const stmts = tokenizeJkaCfgLine(rawLine);
      for (const tokens of stmts) {
        const cmd = (tokens[0] || '').toLowerCase();
        if (cmd === 'unbindall') {
          sawUnbindAll = true;
          continue;
        }
        if (cmd === 'bind' && tokens.length >= 3) {
          const key = tokens[1].replace(/[\r\n";\s]/g, '');
          const action = sanitizeCfgVal(tokens.slice(2).join(' '));
          if (key && action) {
            bindsMap.set(key.toLowerCase(), { key, action });
          }
          continue;
        }
        if ((cmd === 'seta' || cmd === 'set' || cmd === 'setu' || cmd === 'sets') && tokens.length >= 3) {
          const cvar = tokens[1];
          const val = sanitizeCfgVal(tokens.slice(2).join(' '));
          const cat = classifyDesktopCvar(cvar);
          if (cat === 'skip') {
            skipped.push(cvar);
          } else {
            categories[cat].set(cvar.toLowerCase(), { cvar, val });
          }
          continue;
        }
      }
    }

    return {
      sawUnbindAll,
      binds: Array.from(bindsMap.values()),
      ui: Array.from(categories.ui.values()),
      controls: Array.from(categories.controls.values()),
      player: Array.from(categories.player.values()),
      av: Array.from(categories.av.values()),
      skipped: Array.from(new Set(skipped)),
    };
  }

  function buildDesktopImportCommands(parsed, opts) {
    if (!parsed) return [];
    const o = Object.assign(
      {
        binds: true,
        ui: true,
        controls: true,
        player: true,
        av: true,
        unbindall: true,
      },
      opts || {}
    );
    const cmds = [];
    if (o.binds && parsed.binds.length > 0) {
      if (o.unbindall) cmds.push('unbindall');
      for (const b of parsed.binds) {
        cmds.push(`bind ${b.key} "${b.action}"`);
      }
    }
    for (const cat of ['ui', 'controls', 'player', 'av']) {
      if (!o[cat]) continue;
      for (const item of parsed[cat]) {
        cmds.push(`seta ${item.cvar} "${item.val}"`);
      }
    }
    return cmds;
  }

  function getImportCheckOptions() {
    return {
      binds: Boolean(document.getElementById('cfg-cat-binds')?.checked),
      ui: Boolean(document.getElementById('cfg-cat-ui')?.checked),
      controls: Boolean(document.getElementById('cfg-cat-controls')?.checked),
      player: Boolean(document.getElementById('cfg-cat-player')?.checked),
      av: Boolean(document.getElementById('cfg-cat-av')?.checked),
      unbindall: Boolean(document.getElementById('cfg-opt-unbindall')?.checked),
    };
  }

  function renderDesktopImportPreview() {
    const previewEl = document.getElementById('cfg-import-preview');
    const parsed = state.cfgImport.parsed;
    if (!previewEl) return;
    if (!parsed) {
      previewEl.hidden = true;
      return;
    }
    previewEl.hidden = false;

    const nameEl = document.getElementById('cfg-preview-filename');
    const skippedEl = document.getElementById('cfg-preview-skipped');
    const codeEl = document.getElementById('cfg-preview-commands');
    const applyBtn = document.getElementById('btn-cfg-apply');

    if (nameEl) nameEl.textContent = state.cfgImport.filename || 'jampconfig.cfg';
    if (skippedEl) {
      skippedEl.textContent =
        parsed.skipped.length > 0
          ? `Safely skipped ${parsed.skipped.length} desktop-only display/driver cvars`
          : 'All entries browser-safe';
    }

    const labelMap = [
      ['cfg-cat-binds-label', `Key Binds (${parsed.binds.length})`],
      ['cfg-cat-ui-label', `HUD, UI & Camera (${parsed.ui.length})`],
      ['cfg-cat-controls-label', `Mouse & Controls (${parsed.controls.length})`],
      ['cfg-cat-player-label', `Player, Model & Saber (${parsed.player.length})`],
      ['cfg-cat-av-label', `Brightness & Audio (${parsed.av.length})`],
    ];
    for (const [id, text] of labelMap) {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    }

    const cmds = buildDesktopImportCommands(parsed, getImportCheckOptions());
    if (codeEl) {
      codeEl.textContent =
        cmds.length > 0
          ? cmds.join('\n')
          : '(No categories selected — check at least one option above.)';
    }
    if (applyBtn) {
      applyBtn.disabled = state.cfgImport.applying || cmds.length === 0;
    }
  }

  async function applyDesktopConfigImport(parsedOpt, optsOpt, filenameOpt) {
    const parsed = parsedOpt || state.cfgImport.parsed;
    if (!parsed) return { ok: false, applied: 0 };
    const opts = optsOpt || getImportCheckOptions();
    const filename = filenameOpt || state.cfgImport.filename || 'jampconfig.cfg';
    const cmds = buildDesktopImportCommands(parsed, opts);
    if (cmds.length === 0) return { ok: false, applied: 0 };

    const statusEl = document.getElementById('cfg-import-status');
    const applyBtn = document.getElementById('btn-cfg-apply');
    state.cfgImport.applying = true;
    if (applyBtn) applyBtn.disabled = true;
    if (statusEl) {
      statusEl.classList.remove('err');
      statusEl.textContent = `Applying ${cmds.length} commands…`;
    }

    try {
      // Execute in safe 25-command chunks so OpenJK's 16 KB Cbuf never overflows
      const BATCH_SIZE = 25;
      for (let i = 0; i < cmds.length; i += BATCH_SIZE) {
        const chunk = cmds.slice(i, i + BATCH_SIZE);
        for (const cmd of chunk) {
          execCommand(cmd);
        }
        if (i + BATCH_SIZE < cmds.length) {
          await new Promise((r) => setTimeout(r, 30));
        }
      }

      // Sync Player Name input & gamma preview if imported
      if (opts.player) {
        const nameEntry = parsed.player.find((x) => x.cvar.toLowerCase() === 'name');
        if (nameEntry && nameEntry.val) {
          state.wtConfig.playerName = nameEntry.val;
          const nameInput = document.getElementById('input-player-name');
          if (nameInput) nameInput.value = nameEntry.val;
          savePreferences();
        }
      }
      if (opts.av) {
        const gammaEntry = parsed.av.find((x) => x.cvar.toLowerCase() === 'r_gamma');
        if (gammaEntry) {
          const gVal = parseFloat(gammaEntry.val);
          if (Number.isFinite(gVal)) syncCanvasGamma(gVal);
        }
      }

      execCommand('writeconfig openjk.cfg');
      scheduleIdbfsFlush();

      const bindCount = opts.binds ? parsed.binds.length : 0;
      const settingCount = cmds.length - bindCount - (opts.binds && opts.unbindall && bindCount > 0 ? 1 : 0);
      const summary = `Imported ${bindCount} bind${bindCount === 1 ? '' : 's'} and ${settingCount} setting${settingCount === 1 ? '' : 's'} from ${filename} (saved to browser storage).`;
      if (statusEl) {
        statusEl.classList.remove('err');
        statusEl.textContent = summary;
      }
      const lastMeta = { filename, bindCount, settingCount, at: Date.now() };
      try {
        localStorage.setItem(LAST_IMPORTED_CFG_KEY, JSON.stringify(lastMeta));
      } catch (_) {}
      updateLastImportedCfgLabel();
      showToast(`Imported ${filename} (${bindCount} binds, ${settingCount} settings)`);
      return { ok: true, applied: cmds.length, bindCount, settingCount };
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      if (statusEl) {
        statusEl.classList.add('err');
        statusEl.textContent = `Import failed: ${msg}`;
      }
      return { ok: false, error: msg };
    } finally {
      state.cfgImport.applying = false;
      renderDesktopImportPreview();
    }
  }

  function updateLastImportedCfgLabel() {
    const el = document.getElementById('cfg-last-imported');
    if (!el) return;
    try {
      const meta = JSON.parse(localStorage.getItem(LAST_IMPORTED_CFG_KEY) || 'null');
      if (meta && meta.filename) {
        el.textContent = `Last imported: ${meta.filename} (${meta.bindCount} binds, ${meta.settingCount} settings)`;
        return;
      }
    } catch (_) {}
    el.textContent = '';
  }

  async function handleDesktopConfigFile(file) {
    const statusEl = document.getElementById('cfg-import-status');
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      if (statusEl) {
        statusEl.classList.add('err');
        statusEl.textContent = 'File is too large (> 2 MB). Please select a JKA .cfg text file.';
      }
      return;
    }
    try {
      const text = await file.text();
      const parsed = parseDesktopJkaConfig(text);
      const totalUsable =
        parsed.binds.length + parsed.ui.length + parsed.controls.length + parsed.player.length + parsed.av.length;
      if (totalUsable === 0) {
        state.cfgImport.parsed = null;
        renderDesktopImportPreview();
        if (statusEl) {
          statusEl.classList.add('err');
          statusEl.textContent = `No recognizable JKA binds or settings found in ${file.name}.`;
        }
        return;
      }
      state.cfgImport.filename = file.name;
      state.cfgImport.parsed = parsed;
      const unbindEl = document.getElementById('cfg-opt-unbindall');
      if (unbindEl) unbindEl.checked = parsed.sawUnbindAll || parsed.binds.length >= 10;
      if (statusEl) {
        statusEl.classList.remove('err');
        statusEl.textContent = `Ready to import from ${file.name} — review categories below and click Apply & Save Config.`;
      }
      renderDesktopImportPreview();
    } catch (err) {
      if (statusEl) {
        statusEl.classList.add('err');
        statusEl.textContent = `Could not read file: ${err && err.message ? err.message : err}`;
      }
    }
  }

  // --- Persistent autoexec.cfg Editor (IDBFS /persist/base/autoexec.cfg) ---
  const AUTOEXEC_FS_PATH = '/persist/base/autoexec.cfg';

  function normalizeAutoexecText(raw) {
    return String(raw == null ? '' : raw).replace(/\r\n?/g, '\n');
  }

  function countNonEmptyLines(text) {
    if (!text) return 0;
    return text.split('\n').filter((line) => line.trim().length > 0).length;
  }

  function readAutoexecFromFS() {
    const mod = window.Module;
    if (!mod || !mod.FS) return state.autoexec.savedText || '';
    try {
      if (mod.FS.analyzePath(AUTOEXEC_FS_PATH).exists) {
        return normalizeAutoexecText(mod.FS.readFile(AUTOEXEC_FS_PATH, { encoding: 'utf8' }));
      }
    } catch (e) {
      console.warn('[OpenJK] Failed to read autoexec.cfg:', e);
    }
    return '';
  }

  function updateAutoexecMeta(currentText) {
    const metaEl = document.getElementById('autoexec-meta');
    if (!metaEl) return;
    const text = normalizeAutoexecText(currentText);
    const lines = countNonEmptyLines(text);
    const dirty = text !== normalizeAutoexecText(state.autoexec.savedText);
    state.autoexec.dirty = dirty;
    if (dirty) {
      metaEl.textContent = `${lines} line${lines === 1 ? '' : 's'} · Unsaved changes`;
    } else if (lines > 0) {
      metaEl.textContent = `${lines} line${lines === 1 ? '' : 's'} · Saved (runs on startup)`;
    } else {
      metaEl.textContent = 'Runs automatically on startup';
    }
  }

  function loadAutoexecIntoEditor({ force = false } = {}) {
    const editor = document.getElementById('textarea-autoexec');
    if (!editor) return;
    if (!force && state.autoexec.dirty) return;
    const text = readAutoexecFromFS();
    state.autoexec.savedText = text;
    state.autoexec.loaded = true;
    state.autoexec.dirty = false;
    editor.value = text;
    updateAutoexecMeta(text);
  }

  async function saveAutoexecConfig(rawText, { exec = true } = {}) {
    if (state.autoexec.saving) return { ok: false, error: 'Already saving' };
    const editor = document.getElementById('textarea-autoexec');
    const statusEl = document.getElementById('autoexec-status');
    const saveBtn = document.getElementById('btn-autoexec-save');
    const mod = window.Module;

    if (!mod || !mod.FS) {
      if (statusEl) {
        statusEl.classList.add('err');
        statusEl.textContent = 'Engine filesystem is still loading — try again in a moment.';
      }
      return { ok: false, error: 'Engine FS not ready' };
    }

    const normalized = normalizeAutoexecText(rawText != null ? rawText : editor ? editor.value : '');
    const toWrite = normalized.length > 0 && !normalized.endsWith('\n') ? normalized + '\n' : normalized;
    const activeLines = countNonEmptyLines(normalized);

    state.autoexec.saving = true;
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
    }
    if (statusEl) {
      statusEl.classList.remove('err');
      statusEl.textContent = 'Saving autoexec.cfg…';
    }

    try {
      try {
        mod.FS.mkdir('/persist');
      } catch (_) {}
      try {
        mod.FS.mkdir('/persist/base');
      } catch (_) {}

      mod.FS.writeFile(AUTOEXEC_FS_PATH, toWrite);
      state.autoexec.savedText = toWrite;
      state.autoexec.loaded = true;
      state.autoexec.dirty = false;
      if (editor && editor.value !== toWrite) {
        editor.value = toWrite;
      }
      updateAutoexecMeta(toWrite);

      let executed = false;
      if (exec && state.engineReady && activeLines > 0) {
        execCommand('exec autoexec.cfg');
        executed = true;
        // Refresh HUD / gamma / status after commands execute on next frame
        setTimeout(() => {
          updateHud();
        }, 150);
      }

      await flushIdbfsNow();

      if (statusEl) {
        statusEl.classList.remove('err');
        if (activeLines === 0) {
          statusEl.textContent = 'Cleared autoexec.cfg and saved to browser storage.';
        } else if (executed) {
          statusEl.textContent = `Saved & ran autoexec.cfg (${activeLines} line${activeLines === 1 ? '' : 's'}).`;
        } else {
          statusEl.textContent = `Saved autoexec.cfg (${activeLines} line${activeLines === 1 ? '' : 's'}) — will run automatically on startup.`;
        }
      }
      appendConsole(`[Autoexec] Saved ${AUTOEXEC_FS_PATH} (${activeLines} line${activeLines === 1 ? '' : 's'}${executed ? ', executed live' : ''}).`);
      return { ok: true, lines: activeLines, executed };
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      if (statusEl) {
        statusEl.classList.add('err');
        statusEl.textContent = `Failed to save autoexec.cfg: ${msg}`;
      }
      return { ok: false, error: msg };
    } finally {
      state.autoexec.saving = false;
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save & Run';
      }
    }
  }

  async function handleAutoexecFileUpload(file) {
    const editor = document.getElementById('textarea-autoexec');
    const statusEl = document.getElementById('autoexec-status');
    if (!file || !editor) return;
    if (file.size > 1024 * 1024) {
      if (statusEl) {
        statusEl.classList.add('err');
        statusEl.textContent = 'File is too large (max 1 MB). Choose a plain-text .cfg file.';
      }
      return;
    }
    try {
      const text = normalizeAutoexecText(await file.text());
      editor.value = text;
      updateAutoexecMeta(text);
      editor.focus();
      if (statusEl) {
        statusEl.classList.remove('err');
        const lines = countNonEmptyLines(text);
        statusEl.textContent = `Loaded ${file.name} (${lines} line${lines === 1 ? '' : 's'}) into editor — click Save & Run to apply.`;
      }
    } catch (err) {
      if (statusEl) {
        statusEl.classList.add('err');
        statusEl.textContent = `Could not read file: ${err && err.message ? err.message : err}`;
      }
    }
  }

  function downloadAutoexecFile() {
    const editor = document.getElementById('textarea-autoexec');
    const text = normalizeAutoexecText(editor ? editor.value : readAutoexecFromFS());
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'autoexec.cfg';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function wireDialogTabs() {
    const tablist = document.querySelector('#connect-dialog .dialog-tablist');
    if (!tablist) return;
    const tabs = Array.from(tablist.querySelectorAll('button[role="tab"]'));
    const panels = tabs.map((t) => document.querySelector(`#connect-dialog [role="tabpanel"][aria-labelledby="${t.id}"]`));

    const selectTab = (selectedTab, { focus = false } = {}) => {
      tabs.forEach((tab, idx) => {
        const isSel = tab === selectedTab;
        tab.setAttribute('aria-selected', String(isSel));
        tab.toggleAttribute('focusgroupstart', isSel);
        if (!Object.hasOwn(HTMLElement.prototype, 'focusGroup')) {
          tab.tabIndex = isSel ? 0 : -1;
        }
        const panel = panels[idx];
        if (panel) {
          panel.hidden = isSel ? false : 'until-found';
        }
      });
      if (focus) {
        selectedTab.focus();
      }
      if (typeof selectedTab.scrollIntoView === 'function') {
        try {
          selectedTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        } catch (_) {}
      }
    };

    // Sync initial roving tabindex fallback where native focusgroup isn't supported
    if (!Object.hasOwn(HTMLElement.prototype, 'focusGroup')) {
      const initial = tabs.find((t) => t.getAttribute('aria-selected') === 'true') || tabs[0];
      tabs.forEach((t) => {
        t.tabIndex = t === initial ? 0 : -1;
      });
    }

    tabs.forEach((tab, idx) => {
      tab.addEventListener('click', () => selectTab(tab));
      // Selection follows focus (matches tabs guide & native focusgroup)
      tab.addEventListener('focus', () => selectTab(tab));

      if (!Object.hasOwn(HTMLElement.prototype, 'focusGroup')) {
        tab.addEventListener('keydown', (ev) => {
          let targetIdx = -1;
          if (ev.key === 'ArrowRight') targetIdx = (idx + 1) % tabs.length;
          else if (ev.key === 'ArrowLeft') targetIdx = (idx - 1 + tabs.length) % tabs.length;
          else if (ev.key === 'Home') targetIdx = 0;
          else if (ev.key === 'End') targetIdx = tabs.length - 1;
          if (targetIdx >= 0) {
            ev.preventDefault();
            selectTab(tabs[targetIdx], { focus: true });
          }
        });
      }

      const panel = panels[idx];
      if (panel) {
        // Sync tab state when browser find-in-page matches text inside hidden="until-found"
        panel.addEventListener('beforematch', () => selectTab(tab));
      }
    });
  }

  function openConnectDialog() {
    const dlg = document.getElementById('connect-dialog');
    if (!dlg || dlg.open) return;
    if (state.joinUi.mode === 'boot') {
      hideJoinOverlay();
    }
    state.pendingConnectDialog = false;
    releaseAllTouchInputs();
    exitPointerLockSafe();
    callWasm('JK_ClearKeyStates', null, [], []);
    const errEl = document.getElementById('connect-error');
    if (errEl) {
      errEl.classList.remove('is-status');
      errEl.textContent = state.net.lastError || '';
    }
    suppressActiveToastsForModal();
    dlg.showModal();
    updateOrientationUI();
    updateMobileControlsVisibility();
    syncClientModUI();
    updateSelectedServerSummary();
    loadAutoexecIntoEditor({ force: false });
    fetchServerBrowser({ force: false });
    scheduleClientPings();
  }

  function wireUI() {
    const canvas = document.getElementById('canvas');
    const dlg = document.getElementById('connect-dialog');
    const form = document.getElementById('connect-form');
    const resumeBanner = document.getElementById('resume-banner');
    const btnOpenConnect = document.getElementById('btn-open-connect');
    const btnDisconnect = document.getElementById('btn-disconnect');
    const btnFullscreen = document.getElementById('btn-fullscreen');
    const consoleForm = document.getElementById('console-form');
    const consoleInput = document.getElementById('console-input');

    const urlParams = new URLSearchParams(window.location.search);
    const mobileParam = urlParams.get('mobile');
    if (mobileParam === '1' || mobileParam === 'true') {
      state.mobileOverride = true;
    } else if (mobileParam === '0' || mobileParam === 'false') {
      state.mobileOverride = false;
    }
    wireMobileControls();
    wireInGameMenuInput();
    applyMobileMode(detectMobileMode());

    document.addEventListener('pointerlockchange', onPointerLockChange);
    origWinAddEventListener.call(window, 'blur', () => {
      releaseAllTouchInputs();
      callWasm('JK_ClearKeyStates', null, [], []);
    });
    origWinAddEventListener.call(window, 'pagehide', () => {
      abortClientPings();
      releaseAllTouchInputs();
      checkpointActiveDemo({ sync: true });
      scheduleIdbfsFlush();
    });
    origWinAddEventListener.call(window, 'beforeunload', () => {
      abortClientPings();
      checkpointActiveDemo({ sync: true });
    });
    origWinAddEventListener.call(window, 'resize', () => {
      updateOrientationUI();
      layoutToasts();
    });
    const viewportWrap = document.getElementById('viewport-wrap');
    if (viewportWrap && typeof ResizeObserver === 'function') {
      new ResizeObserver(() => {
        updateOrientationUI();
      }).observe(viewportWrap);
    }
    origDocAddEventListener.call(document, 'fullscreenchange', () => {
      updateOrientationUI();
      setTimeout(() => updateOrientationUI(), 80);
    });

    if (canvas) {
      canvas.addEventListener('contextmenu', (e) => e.preventDefault());
      canvas.addEventListener('mousedown', (e) => {
        if (state.mobileMode || state.uiMenuOpen) return;
        if (e.button === 3 || e.button === 4) {
          e.preventDefault();
        }
        const st = state.engineReady ? getLiveStatus() : { state: 0 };
        if (st.state === 8 && st.keyCatcher === 0 && !state.pointerLocked && !isModalOrConsoleOpen()) {
          requestPointerLockOnCanvas();
        }
      });
    }

    if (resumeBanner) {
      resumeBanner.addEventListener('click', () => {
        requestPointerLockOnCanvas();
      });
    }

    if (btnOpenConnect) {
      btnOpenConnect.addEventListener('click', () => openConnectDialog({ force: true }));
    }

    const btnSaveDemo = document.getElementById('btn-save-demo');
    const btnDialogSaveDemo = document.getElementById('btn-dialog-save-demo');
    const btnDialogDownloadNow = document.getElementById('btn-dialog-download-now');
    const btnDialogCancelDemo = document.getElementById('btn-dialog-cancel-demo');
    const autoDemoInput = document.getElementById('input-auto-demo');
    const mpPrefetchInput = document.getElementById('input-mp-prefetch');
    const rawMouseInput = document.getElementById('input-raw-mouse');
    const macDeaccelInput = document.getElementById('input-mac-deaccel');
    const macDeaccelControls = document.getElementById('mac-deaccel-controls');
    const macNotchInput = document.getElementById('input-mac-tracking-notch');
    const macNotchOutput = document.getElementById('output-mac-tracking-notch');
    const macRateInput = document.getElementById('input-mac-rate-hz');
    const macRateOutput = document.getElementById('output-mac-rate-hz');
    const macRatePresetBtns = Array.from(document.querySelectorAll('.rate-preset-btn[data-mac-rate]'));
    const calNotchInput = document.getElementById('input-cal-tracking-notch');
    const calNotchOutput = document.getElementById('output-cal-tracking-notch');

    function syncRangeProgress(el) {
      if (!el) return;
      const min = parseFloat(el.min) || 0;
      const max = parseFloat(el.max) || 100;
      const val = parseFloat(el.value) || 0;
      const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
      el.style.setProperty('--progress', `${pct.toFixed(1)}%`);
    }

    function syncMacDeaccelUI() {
      const notch = clampMacTrackingNotch(state.macDeaccel.trackingNotch);
      const rateHz = Math.round(clampMacRateHz(state.macDeaccel.effectiveRateHz));
      const notchLabel = formatMacNotchLabel(notch);
      if (macDeaccelInput) macDeaccelInput.checked = state.macDeaccel.enabled;
      if (macDeaccelControls) {
        macDeaccelControls.hidden = !state.macDeaccel.enabled || state.rawMouse;
      }
      if (macNotchInput) {
        macNotchInput.value = String(notch);
        syncRangeProgress(macNotchInput);
      }
      if (macNotchOutput) {
        macNotchOutput.textContent = notchLabel;
      }
      if (calNotchInput) {
        calNotchInput.value = String(notch);
        syncRangeProgress(calNotchInput);
      }
      if (calNotchOutput) {
        calNotchOutput.textContent = notchLabel;
      }
      if (macRateInput) {
        macRateInput.value = String(rateHz);
        syncRangeProgress(macRateInput);
      }
      if (macRateOutput) {
        macRateOutput.textContent = `${rateHz} Hz`;
      }
      for (const btn of macRatePresetBtns) {
        const presetVal = parseInt(btn.dataset.macRate || '0', 10);
        btn.setAttribute('aria-pressed', String(presetVal === rateHz));
      }
    }

    if (rawMouseInput) {
      rawMouseInput.addEventListener('change', () => {
        state.rawMouse = Boolean(rawMouseInput.checked);
        try {
          localStorage.setItem('openjk_rawmouse_v2_migrated', '1');
        } catch (_) {}
        syncMacDeaccelUI();
        savePreferences();
      });
    }

    if (macDeaccelInput) {
      macDeaccelInput.addEventListener('change', () => {
        state.macDeaccel.enabled = Boolean(macDeaccelInput.checked);
        state.macDeaccel.emaV = 0;
        state.macDeaccel.lastTs = 0;
        syncMacDeaccelUI();
        savePreferences();
      });
    }
    if (macNotchInput) {
      macNotchInput.addEventListener('input', () => {
        const v = parseInt(macNotchInput.value, 10);
        if (Number.isFinite(v)) {
          state.macDeaccel.trackingNotch = clampMacTrackingNotch(v);
          syncMacDeaccelUI();
          savePreferences();
        }
      });
    }
    if (macRateInput) {
      macRateInput.addEventListener('input', () => {
        const v = parseFloat(macRateInput.value);
        if (Number.isFinite(v)) {
          state.macDeaccel.effectiveRateHz = clampMacRateHz(v);
          syncMacDeaccelUI();
          savePreferences();
        }
      });
    }
    for (const btn of macRatePresetBtns) {
      btn.addEventListener('click', () => {
        const v = parseFloat(btn.dataset.macRate || '125');
        if (Number.isFinite(v)) {
          state.macDeaccel.effectiveRateHz = clampMacRateHz(v);
          syncMacDeaccelUI();
          savePreferences();
        }
      });
    }
    if (calNotchInput) {
      calNotchInput.addEventListener('input', () => {
        const v = parseInt(calNotchInput.value, 10);
        if (Number.isFinite(v)) {
          state.macDeaccel.trackingNotch = clampMacTrackingNotch(v);
          syncMacDeaccelUI();
          savePreferences();
          // If calibration swipes are already captured, re-fit immediately for the newly picked notch
          if (cal.phase === 'done' && cal.swipes.every((s) => s.length >= 2)) {
            const refit = fitMacDeaccelFromSwipes(cal.swipes, state.macDeaccel.trackingNotch);
            if (refit.ok) {
              cal.result = refit;
              renderCalResult(refit);
              if (calErrorEl) calErrorEl.textContent = '';
            } else if (calErrorEl) {
              calErrorEl.textContent = refit.error || '';
            }
          }
        }
      });
    }

    // Guided 3-swipe Auto-Calibrator for macOS mouse acceleration inversion
    const btnAutoCal = document.getElementById('btn-auto-calibrate');
    const calDlg = document.getElementById('deaccel-cal-dialog');
    const calPad = document.getElementById('deaccel-cal-pad');
    const calPrompt = document.getElementById('cal-prompt');
    const calSubprompt = document.getElementById('cal-subprompt');
    const calMetric = document.getElementById('cal-live-metric');
    const calResultEl = document.getElementById('cal-result');
    const calErrorEl = document.getElementById('cal-error');
    const btnCalStart = document.getElementById('btn-cal-start');
    const btnCalRetry = document.getElementById('btn-cal-retry');
    const btnCalApply = document.getElementById('btn-cal-apply');
    const btnCalCancel = document.getElementById('btn-cal-cancel');
    const calPills = [
      document.getElementById('cal-pill-0'),
      document.getElementById('cal-pill-1'),
      document.getElementById('cal-pill-2'),
    ];

    const CAL_STEPS = [
      {
        title: 'Step 1/3: Drag SLOWLY right (A → B)',
        sub: 'Move smoothly across ~4 inches at slow aiming speed, then Left-Click (or press Space) at B.',
      },
      {
        title: 'Step 2/3: Drag MEDIUM speed left (B → A)',
        sub: 'Return at normal tracking speed back to spot A, then Left-Click (or press Space) at A.',
      },
      {
        title: 'Step 3/3: FLICK FAST right (A → B)',
        sub: 'Swipe quickly back to spot B, then Left-Click (or press Space) at B.',
      },
    ];

    const cal = {
      phase: 'idle', // 'idle' | 'running' | 'paused' | 'done'
      stepIdx: 0,
      stepStartMs: 0,
      swipes: [[], [], []],
      curSumX: 0,
      curSumY: 0,
      result: null,
    };

    function renderCalUI() {
      for (let i = 0; i < calPills.length; i++) {
        const pill = calPills[i];
        if (!pill) continue;
        pill.classList.toggle('done', cal.phase === 'done' || i < cal.stepIdx);
        pill.classList.toggle('active', cal.phase === 'running' && i === cal.stepIdx);
      }
      if (calPad) {
        calPad.classList.toggle('locked', cal.phase === 'running' && document.pointerLockElement === calPad);
      }
      if (cal.phase === 'idle') {
        if (calPrompt) calPrompt.textContent = 'Place mouse at spot A (left), then click Start';
        if (calSubprompt) calSubprompt.textContent = 'Uses standard OS pointer lock (no raw mode needed). Press Esc anytime to cancel.';
        if (calMetric) calMetric.textContent = '';
        if (calResultEl) calResultEl.hidden = true;
        if (btnCalStart) { btnCalStart.hidden = false; btnCalStart.textContent = 'Start Calibration'; }
        if (btnCalRetry) btnCalRetry.hidden = true;
        if (btnCalApply) btnCalApply.hidden = true;
      } else if (cal.phase === 'running') {
        const meta = CAL_STEPS[cal.stepIdx] || CAL_STEPS[0];
        if (calPrompt) calPrompt.textContent = meta.title;
        if (calSubprompt) calSubprompt.textContent = meta.sub;
        if (calResultEl) calResultEl.hidden = true;
        if (btnCalStart) btnCalStart.hidden = true;
        if (btnCalRetry) btnCalRetry.hidden = false;
        if (btnCalApply) btnCalApply.hidden = true;
      } else if (cal.phase === 'paused') {
        if (calPrompt) calPrompt.textContent = 'Pointer lock paused';
        if (calSubprompt) calSubprompt.textContent = 'Place mouse at the start of the current swipe and click Resume, or Retry from scratch.';
        if (btnCalStart) { btnCalStart.hidden = false; btnCalStart.textContent = 'Resume Calibration'; }
        if (btnCalRetry) btnCalRetry.hidden = false;
        if (btnCalApply) btnCalApply.hidden = true;
      } else if (cal.phase === 'done') {
        if (calPrompt) calPrompt.textContent = 'Calibration complete!';
        if (calSubprompt) calSubprompt.textContent = 'Review your fitted macOS de-acceleration curve below.';
        if (calMetric) calMetric.textContent = '';
        if (btnCalStart) btnCalStart.hidden = true;
        if (btnCalRetry) btnCalRetry.hidden = false;
        if (btnCalApply) btnCalApply.hidden = false;
      }
    }

    function resetCalState() {
      cal.phase = 'idle';
      cal.stepIdx = 0;
      cal.stepStartMs = 0;
      cal.swipes = [[], [], []];
      cal.curSumX = 0;
      cal.curSumY = 0;
      cal.result = null;
      if (calErrorEl) calErrorEl.textContent = '';
      if (calResultEl) {
        calResultEl.textContent = '';
        calResultEl.hidden = true;
      }
      renderCalUI();
    }

    function lockCalPad() {
      if (!calPad) return;
      state.allowPointerLockCall = true;
      try {
        const p = calPad.requestPointerLock();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) {} finally {
        state.allowPointerLockCall = false;
      }
    }

    function renderCalResult(fit) {
      if (!calResultEl || !fit) return;
      calResultEl.textContent = '';
      const line1 = document.createElement('div');
      line1.textContent = `Measured OS swipes: Slow ${Math.round(fit.rawDists[0])} px (${fit.speeds[0].toFixed(2)} px/ms) · Med ${Math.round(fit.rawDists[1])} px · Fast ${Math.round(fit.rawDists[2])} px (${fit.speeds[2].toFixed(2)} px/ms)`;
      const line2 = document.createElement('div');
      if (!fit.enabled) {
        line2.textContent = `Fast vs. slow ratio is already ${fit.beforeRatio.toFixed(2)}× (minimal OS acceleration detected)—recommending De-Accel OFF.`;
      } else {
        line2.textContent = `Apple Notch ${formatMacNotchLabel(fit.trackingNotch)}: Before fast turned ${fit.beforeRatio.toFixed(2)}× farther than slow → Fitted Rate = ${Math.round(fit.effectiveRateHz)} Hz → After: ${fit.afterRatio.toFixed(2)}× (${fit.afterSpreadPct.toFixed(1)}% max spread).`;
      }
      calResultEl.appendChild(line1);
      calResultEl.appendChild(line2);
      if (fit.suggestedNotch) {
        const line3 = document.createElement('div');
        line3.style.color = '#93c5fd';
        line3.textContent = `Tip: Notch ${formatMacNotchLabel(fit.suggestedNotch.notch)} @ ${Math.round(fit.suggestedNotch.rateHz)} Hz fits your swipes even closer (${fit.suggestedNotch.spreadPct.toFixed(1)}% spread)—slide Tracking Speed above to preview.`;
        calResultEl.appendChild(line3);
      }
      calResultEl.hidden = false;
    }

    function finishCalStep() {
      const evs = cal.swipes[cal.stepIdx];
      const netDist = Math.hypot(cal.curSumX, cal.curSumY);
      if (evs.length < 2 || netDist < 15) {
        if (calErrorEl) {
          calErrorEl.textContent = 'Swipe too short—slide smoothly between your two spots, then click again.';
        }
        cal.swipes[cal.stepIdx] = [];
        cal.curSumX = 0;
        cal.curSumY = 0;
        cal.stepStartMs = performance.now();
        if (calMetric) calMetric.textContent = 'Moved: 0 px';
        return;
      }
      if (calErrorEl) calErrorEl.textContent = '';
      cal.stepIdx += 1;
      cal.curSumX = 0;
      cal.curSumY = 0;
      cal.stepStartMs = performance.now();
      if (calMetric) calMetric.textContent = 'Moved: 0 px';

      if (cal.stepIdx >= 3) {
        exitPointerLockSafe();
        const fit = fitMacDeaccelFromSwipes(cal.swipes, state.macDeaccel.trackingNotch);
        if (!fit.ok) {
          cal.phase = 'idle';
          cal.stepIdx = 0;
          cal.swipes = [[], [], []];
          if (calErrorEl) calErrorEl.textContent = fit.error || 'Calibration failed—please try again.';
          renderCalUI();
          return;
        }
        cal.result = fit;
        cal.phase = 'done';
        renderCalResult(fit);
        renderCalUI();
        if (btnCalApply) btnCalApply.focus();
        return;
      }
      renderCalUI();
    }

    if (btnAutoCal && calDlg) {
      btnAutoCal.addEventListener('click', () => {
        resetCalState();
        syncMacDeaccelUI();
        if (!calDlg.open) {
          calDlg.showModal();
        }
      });
    }
    if (btnCalStart && calDlg) {
      btnCalStart.addEventListener('click', () => {
        if (calErrorEl) calErrorEl.textContent = '';
        if (cal.phase === 'paused') {
          cal.swipes[cal.stepIdx] = [];
          cal.curSumX = 0;
          cal.curSumY = 0;
        }
        cal.phase = 'running';
        cal.stepStartMs = performance.now();
        if (calMetric) calMetric.textContent = 'Moved: 0 px';
        renderCalUI();
        lockCalPad();
      });
    }
    if (btnCalRetry) {
      btnCalRetry.addEventListener('click', () => {
        resetCalState();
        cal.phase = 'running';
        cal.stepStartMs = performance.now();
        if (calMetric) calMetric.textContent = 'Moved: 0 px';
        renderCalUI();
        lockCalPad();
      });
    }
    if (btnCalApply && calDlg) {
      btnCalApply.addEventListener('click', () => {
        if (cal.result && cal.result.ok) {
          state.macDeaccel.enabled = Boolean(cal.result.enabled);
          if (cal.result.enabled) {
            state.macDeaccel.trackingNotch = clampMacTrackingNotch(cal.result.trackingNotch);
            state.macDeaccel.effectiveRateHz = clampMacRateHz(cal.result.effectiveRateHz);
          }
          state.macDeaccel.emaV = 0;
          state.macDeaccel.lastTs = 0;
          syncMacDeaccelUI();
          savePreferences();
          const msg = cal.result.enabled
            ? `Calibrated Apple curve: Notch ${formatMacNotchLabel(cal.result.trackingNotch)} @ ${Math.round(cal.result.effectiveRateHz)} Hz (${cal.result.beforeRatio.toFixed(2)}× → ${cal.result.afterRatio.toFixed(2)}×)`
            : `Auto-calibrate detected linear input (${cal.result.beforeRatio.toFixed(2)}×); macOS de-accel disabled`;
          appendConsole(`[Mouse] ${msg}`);
          showToast(msg, 'ok', 3500);
        }
        calDlg.close('apply');
      });
    }
    if (btnCalCancel && calDlg) {
      btnCalCancel.addEventListener('click', () => {
        exitPointerLockSafe();
        calDlg.close('cancel');
      });
    }
    if (calDlg) {
      calDlg.addEventListener('close', () => {
        calDlg.returnValue = '';
        if (document.pointerLockElement === calPad) {
          exitPointerLockSafe();
        }
        cal.phase = 'idle';
      });
    }

    origDocAddEventListener.call(
      document,
      'mousemove',
      (ev) => {
        if (!calDlg || !calDlg.open || cal.phase !== 'running') return;
        if (document.pointerLockElement !== calPad) return;
        const now = performance.now();
        if (now - cal.stepStartMs < 60) return;
        const dx = ev.movementX;
        const dy = ev.movementY;
        if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) return;
        // Suppress Chromium's pointer-lock entry jump without dropping genuine fast macOS flicks
        if (now - cal.stepStartMs < 120 && (Math.abs(dx) > 350 || Math.abs(dy) > 350)) return;
        if (Math.abs(dx) > 5000 || Math.abs(dy) > 5000) return;
        cal.swipes[cal.stepIdx].push({ dx, dy, ts: ev.timeStamp || now });
        cal.curSumX += dx;
        cal.curSumY += dy;
        if (calMetric) {
          const dist = Math.round(Math.hypot(cal.curSumX, cal.curSumY));
          calMetric.textContent = `Moved: ${dist} px (${cal.swipes[cal.stepIdx].length} samples) · Click at endpoint`;
        }
      },
      { passive: true }
    );

    origDocAddEventListener.call(document, 'mousedown', (ev) => {
      if (!calDlg || !calDlg.open || cal.phase !== 'running') return;
      if (document.pointerLockElement !== calPad) return;
      if (ev.button !== 0) return;
      if (performance.now() - cal.stepStartMs < 140) return;
      ev.preventDefault();
      finishCalStep();
    });

    origDocAddEventListener.call(document, 'keydown', (ev) => {
      if (!calDlg || !calDlg.open || cal.phase !== 'running') return;
      if (document.pointerLockElement !== calPad) return;
      if (ev.code === 'Space' || ev.code === 'Enter') {
        ev.preventDefault();
        if (performance.now() - cal.stepStartMs >= 140) {
          finishCalStep();
        }
      }
    });

    origDocAddEventListener.call(document, 'pointerlockchange', () => {
      if (!calDlg || !calDlg.open) return;
      if (document.pointerLockElement === calPad) {
        if (cal.phase === 'running') {
          cal.stepStartMs = performance.now();
        }
        renderCalUI();
      } else if (cal.phase === 'running') {
        cal.phase = 'paused';
        renderCalUI();
      }
    });

    if (btnSaveDemo) {
      btnSaveDemo.addEventListener('click', (ev) => {
        ev.preventDefault();
        markCurrentDemoForDownload();
      });
    }
    if (btnDialogSaveDemo) {
      btnDialogSaveDemo.addEventListener('click', () => {
        markCurrentDemoForDownload();
      });
    }
    if (btnDialogDownloadNow) {
      btnDialogDownloadNow.addEventListener('click', () => {
        downloadCurrentDemoNow();
      });
    }
    if (btnDialogCancelDemo) {
      btnDialogCancelDemo.addEventListener('click', () => {
        cancelQueuedDemo();
      });
    }
    if (autoDemoInput) {
      autoDemoInput.addEventListener('change', () => {
        state.autoDemo = Boolean(autoDemoInput.checked);
        savePreferences();
        try {
          localStorage.setItem('openjk_autodemo_v1_migrated', '1');
        } catch (_) {}
        execCommand(`cg_noAutoDemo ${state.autoDemo ? 0 : 1}`);
        if (state.useNewmod) {
          execCommand(`cg_demoAutoRecord ${state.autoDemo ? 1 : 0}`);
        }
        if (state.engineReady) {
          const st = getLiveStatus();
          if (state.autoDemo && st.state === 8 && !st.demoRecording && !st.intermission) {
            const nextRecName = state.useNewmod
              ? 'LastDemo/LastDemo_recording'
              : buildFreshRecordName(st.mapname);
            execCommand(`record ${nextRecName}`);
          } else if (!state.autoDemo && st.demoRecording && state.demo.active && !state.demo.active.marked) {
            callWasm('JK_DemoRecStop', 'number', ['string'], ['disabled']);
          }
          syncAutoDemoHud(st);
        }
      });
    }
    if (mpPrefetchInput) {
      mpPrefetchInput.addEventListener('change', () => {
        state.prefetchEnabled = Boolean(mpPrefetchInput.checked);
        savePreferences();
        if (state.prefetchEnabled) {
          startMpAssetPrefetch({ useNewmod: state.useNewmod });
        } else {
          stopMpAssetPrefetch('disabled');
        }
      });
    }

    const btnJoinCancel = document.getElementById('btn-join-cancel');
    if (btnJoinCancel) {
      btnJoinCancel.addEventListener('click', () => {
        cancelActiveJoin();
      });
    }

    if (btnDisconnect) {
      btnDisconnect.addEventListener('click', async () => {
        await disconnectFromServer();
      });
    }

    document.querySelectorAll('[data-team-cmd]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cmd = btn.dataset.teamCmd;
        if (!cmd) return;
        execCommand(cmd);
        if (dlg && dlg.open) {
          dlg.close('team');
        }
        requestPointerLockOnCanvas();
      });
    });

    if (btnFullscreen) {
      btnFullscreen.addEventListener('click', async () => {
        const root = document.documentElement;
        if (!root) return;
        try {
          if (document.fullscreenElement || document.webkitFullscreenElement) {
            if (typeof document.exitFullscreen === 'function') {
              await document.exitFullscreen();
            } else if (typeof document.webkitExitFullscreen === 'function') {
              document.webkitExitFullscreen();
            }
            if (navigator.keyboard && typeof navigator.keyboard.unlock === 'function') {
              navigator.keyboard.unlock();
            }
          } else {
            if (state.mobileMode) {
              await tryLockLandscapeFullscreen();
            } else {
              await root.requestFullscreen();
              if (navigator.keyboard && typeof navigator.keyboard.lock === 'function') {
                navigator.keyboard.lock(['Escape', 'Tab', 'KeyW']).catch(() => {});
              }
            }
          }
        } catch (_) {}
      });
    }

    const wtUrlInput = document.getElementById('input-wt-url');
    const serverAddrInput = document.getElementById('input-server-addr');
    const passInputEl = document.getElementById('input-password');
    const btnTogglePassword = document.getElementById('btn-toggle-password');
    const serverSearchInput = document.getElementById('input-server-search');
    const btnRefreshServers = document.getElementById('btn-refresh-servers');
    const importCfgInput = document.getElementById('input-import-cfg');
    const cfgDropzone = document.getElementById('cfg-dropzone');
    const btnCfgApply = document.getElementById('btn-cfg-apply');
    const btnCfgCancel = document.getElementById('btn-cfg-cancel');

    wireDialogTabs();
    loadRecentServers();
    updateLastImportedCfgLabel();

    if (btnTogglePassword && passInputEl) {
      btnTogglePassword.addEventListener('click', () => {
        const showing = passInputEl.type === 'text';
        passInputEl.type = showing ? 'password' : 'text';
        btnTogglePassword.setAttribute('aria-pressed', String(!showing));
        btnTogglePassword.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
        btnTogglePassword.textContent = showing ? 'Show' : 'Hide';
      });
    }

    for (const radio of document.querySelectorAll('input[name="clientMod"]')) {
      radio.addEventListener('change', () => {
        if (!radio.checked) return;
        state.selectedClientMod = normalizeClientMod(radio.value) || CLIENT_MOD_NEWMOD;
        syncClientModUI();
      });
    }

    const btnSwitchMod = document.getElementById('btn-switch-mod');
    if (btnSwitchMod) {
      btnSwitchMod.addEventListener('click', () => {
        if (state.selectedClientMod === state.clientMod) return;
        btnSwitchMod.disabled = true;
        switchClientMod(state.selectedClientMod, { autoConnect: false });
      });
    }

    for (const btn of document.querySelectorAll('.server-filter-btn[data-server-filter]')) {
      btn.addEventListener('click', () => {
        const nextFilter = btn.dataset.serverFilter || 'ctf';
        state.serverBrowser.filter = nextFilter;
        for (const other of document.querySelectorAll('.server-filter-btn[data-server-filter]')) {
          other.setAttribute('aria-pressed', String(other === btn));
        }
        renderServerTable();
        scheduleClientPings();
        const wrap = document.getElementById('server-table-wrapper');
        if (wrap) wrap.scrollTop = 0;
      });
    }

    if (serverSearchInput) {
      serverSearchInput.addEventListener('input', () => {
        state.serverBrowser.query = serverSearchInput.value || '';
        renderServerTable();
        scheduleClientPings();
        const wrap = document.getElementById('server-table-wrapper');
        if (wrap) wrap.scrollTop = 0;
      });
      serverSearchInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.isComposing) {
          ev.preventDefault();
        }
      });
    }

    if (btnRefreshServers) {
      btnRefreshServers.addEventListener('click', () => {
        fetchServerBrowser({ force: true });
      });
    }

    const showUnavailChk = document.getElementById('chk-show-unavailable');
    if (showUnavailChk) {
      showUnavailChk.addEventListener('change', () => {
        state.serverBrowser.showUnavailable = Boolean(showUnavailChk.checked);
        renderServerTable();
      });
    }

    if (importCfgInput) {
      importCfgInput.addEventListener('change', () => {
        const file = importCfgInput.files && importCfgInput.files[0];
        if (file) handleDesktopConfigFile(file);
        importCfgInput.value = '';
      });
    }

    if (cfgDropzone) {
      const stop = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      };
      cfgDropzone.addEventListener('dragenter', (ev) => {
        stop(ev);
        cfgDropzone.classList.add('drag-over');
      });
      cfgDropzone.addEventListener('dragover', (ev) => {
        stop(ev);
        cfgDropzone.classList.add('drag-over');
      });
      cfgDropzone.addEventListener('dragleave', (ev) => {
        stop(ev);
        cfgDropzone.classList.remove('drag-over');
      });
      cfgDropzone.addEventListener('drop', (ev) => {
        stop(ev);
        cfgDropzone.classList.remove('drag-over');
        const file = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
        if (file) handleDesktopConfigFile(file);
      });
    }

    for (const id of ['cfg-cat-binds', 'cfg-cat-ui', 'cfg-cat-controls', 'cfg-cat-player', 'cfg-cat-av', 'cfg-opt-unbindall']) {
      const cb = document.getElementById(id);
      if (cb) cb.addEventListener('change', renderDesktopImportPreview);
    }

    if (btnCfgCancel) {
      btnCfgCancel.addEventListener('click', () => {
        state.cfgImport.parsed = null;
        state.cfgImport.filename = '';
        renderDesktopImportPreview();
        const statusEl = document.getElementById('cfg-import-status');
        if (statusEl) statusEl.textContent = '';
      });
    }

    if (btnCfgApply) {
      btnCfgApply.addEventListener('click', () => {
        applyDesktopConfigImport();
      });
    }

    const autoexecEditor = document.getElementById('textarea-autoexec');
    const autoexecFileInput = document.getElementById('input-autoexec-file');
    const btnAutoexecSave = document.getElementById('btn-autoexec-save');
    const btnAutoexecDownload = document.getElementById('btn-autoexec-download');

    if (autoexecEditor) {
      autoexecEditor.addEventListener('input', () => {
        updateAutoexecMeta(autoexecEditor.value);
      });
      autoexecEditor.addEventListener('keydown', (ev) => {
        if ((ev.ctrlKey || ev.metaKey) && (ev.key === 's' || ev.key === 'S')) {
          ev.preventDefault();
          saveAutoexecConfig(autoexecEditor.value, { exec: true });
        }
      });
    }

    if (autoexecFileInput) {
      autoexecFileInput.addEventListener('change', () => {
        const file = autoexecFileInput.files && autoexecFileInput.files[0];
        if (file) handleAutoexecFileUpload(file);
        autoexecFileInput.value = '';
      });
    }

    if (btnAutoexecSave) {
      btnAutoexecSave.addEventListener('click', () => {
        saveAutoexecConfig(autoexecEditor ? autoexecEditor.value : '', { exec: true });
      });
    }

    if (btnAutoexecDownload) {
      btnAutoexecDownload.addEventListener('click', () => {
        downloadAutoexecFile();
      });
    }

    let serverAddrTouched = false;
    if (serverAddrInput) {
      serverAddrInput.addEventListener('input', () => {
        serverAddrTouched = serverAddrInput.value.trim().length > 0;
        serverAddrInput.removeAttribute('aria-invalid');
        updateSelectedServerSummary();
        syncSelectedServerRowUI();
      });
    }
    if (wtUrlInput && serverAddrInput) {
      const onWtUrlManualEdit = () => {
        wtUrlInput.removeAttribute('aria-invalid');
        const rawVal = (wtUrlInput.value || '').trim();
        state.userEditedWtUrl = true;
        if (rawVal && isLocalOrLanWtUrl(rawVal)) {
          state.customLanGatewayUrl = normalizeWtUrl(rawVal, 29070);
        } else {
          state.customLanGatewayUrl = '';
        }
        if (!serverAddrTouched && !serverAddrInput.value.trim() && rawVal && !isBareGameAddress(rawVal)) {
          const norm = normalizeWtUrl(rawVal);
          if (norm) serverAddrInput.value = deriveServerAddrFromWtUrl(norm);
        }
        renderServerTable();
        scheduleClientPings();
      };
      wtUrlInput.addEventListener('input', onWtUrlManualEdit);
      wtUrlInput.addEventListener('change', onWtUrlManualEdit);
    }

    if (form && dlg) {
      form.addEventListener('submit', async (ev) => {
        const submitter = ev.submitter;
        const action = submitter ? submitter.value : 'connect';
        if (action === 'resume') {
          dlg.close('resume');
          requestPointerLockOnCanvas();
          return;
        }
        ev.preventDefault();
        const errEl = document.getElementById('connect-error');
        const wtUrl = (document.getElementById('input-wt-url')?.value || '').trim();
        const serverAddr = (document.getElementById('input-server-addr')?.value || '').trim();
        const certHashBase64 = (document.getElementById('input-cert-hash')?.value || '').trim();
        const playerName = (document.getElementById('input-player-name')?.value || 'WebPadawan').trim();
        const password = (document.getElementById('input-password')?.value || '').trim();

        if (!wtUrl && !serverAddr) {
          if (errEl) errEl.textContent = 'Please select a server above or enter a server address.';
          const adv = document.getElementById('advanced-connect-details');
          if (adv) adv.open = true;
          if (serverAddrInput) {
            serverAddrInput.setAttribute('aria-invalid', 'true');
            serverAddrInput.focus();
          }
          return;
        }
        if (state.selectedClientMod !== state.clientMod) {
          if (errEl) {
            errEl.classList.add('is-status');
            errEl.textContent = `Switching to ${getClientModDisplayName(state.selectedClientMod)} and connecting…`;
          }
          const connectBtnEl = document.getElementById('btn-connect');
          if (connectBtnEl) connectBtnEl.disabled = true;
          switchClientMod(state.selectedClientMod, {
            autoConnect: true,
            serverAddr,
            wtUrl,
            certHashBase64,
          });
          return;
        }

        if (errEl) {
          errEl.classList.remove('is-status');
          errEl.textContent = '';
        }
        const connectBtnEl = document.getElementById('btn-connect');
        if (connectBtnEl) connectBtnEl.disabled = true;

        unlockAudio();
        savePreferences();
        dlg.close('joining');

        try {
          await connectToServer({ wtUrl, serverAddr, certHashBase64, playerName, password });
          if (state.mobileMode) {
            tryLockLandscapeFullscreen();
          } else {
            requestPointerLockOnCanvas();
          }
        } catch (err) {
          hideJoinOverlay();
          if (!(err && err.cancelled)) {
            const msg = String(err && err.message ? err.message : err);
            state.net.lastError = `Connection failed: ${msg}`;
          }
          openConnectDialog();
        } finally {
          if (connectBtnEl) connectBtnEl.disabled = false;
        }
      });

      // Reset returnValue on close per dialog guide so stale values don't leak
      dlg.addEventListener('close', () => {
        abortClientPings();
        dlg.returnValue = '';
        state.selectedClientMod = state.clientMod;
        syncClientModUI();
        updateOrientationUI();
        updateResumeBanner();
        flushSuppressedToasts();
      });
    }

    const consolePanel = document.getElementById('console-panel');
    if (consolePanel && consoleInput) {
      consolePanel.addEventListener('toggle', (ev) => {
        if (ev.newState === 'open') {
          releaseAllTouchInputs();
          exitPointerLockSafe();
          callWasm('JK_ClearKeyStates', null, [], []);
          if (state.consoleDirty) {
            flushConsoleDOM();
          }
          consoleInput.focus();
        }
        updateMobileControlsVisibility();
      });
    }

    if (consoleForm && consoleInput) {
      consoleForm.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const rawCmd = consoleInput.value.trim();
        const cmd = rawCmd.replace(/^[\\/]+/, '').trim();
        if (!cmd) {
          consoleInput.value = '';
          return;
        }
        appendConsole(`] ${rawCmd}`);
        execCommand(cmd);
        consoleInput.value = '';
      });
    }

    setInterval(updateHud, 250);
  }

  async function loadInitialConfig() {
    const params = new URLSearchParams(window.location.search);
    state.macDeaccel.enabled = detectMacPlatform();
    try {
      const saved = JSON.parse(localStorage.getItem('openjk_live_prefs_v1') || 'null');
      if (saved) {
        if (saved.wtUrl) state.wtConfig.wtUrl = saved.wtUrl;
        if (saved.serverAddr) state.wtConfig.serverAddr = saved.serverAddr;
        if (saved.playerName) state.wtConfig.playerName = saved.playerName;
        if (typeof saved.password === 'string' && localStorage.getItem('openjk_default_pw_v1') === '1') {
          state.wtConfig.password = saved.password;
        } else {
          state.wtConfig.password = DEFAULT_SERVER_PASSWORD;
        }
        if (typeof saved.touchSens === 'number' && Number.isFinite(saved.touchSens)) {
          state.touchSens = Math.max(0.4, Math.min(3.0, saved.touchSens));
        }
        if (typeof saved.autoDemo === 'boolean') {
          state.autoDemo = saved.autoDemo;
        }
        if (typeof saved.prefetchEnabled === 'boolean') {
          state.prefetchEnabled = saved.prefetchEnabled;
        }
        if (typeof saved.rawMouse === 'boolean') {
          let migrated = false;
          try {
            migrated = localStorage.getItem('openjk_rawmouse_v2_migrated') === '1';
          } catch (_) {}
          if (migrated) {
            state.rawMouse = saved.rawMouse;
          } else {
            // One-time migration from the old rawMouse=true default to standard pointer lock
            state.rawMouse = false;
            try {
              localStorage.setItem('openjk_rawmouse_v2_migrated', '1');
            } catch (_) {}
          }
        }
        if (typeof saved.macDeaccel === 'boolean') {
          state.macDeaccel.enabled = saved.macDeaccel;
        }
        if (typeof saved.macTrackingNotch === 'number' && Number.isFinite(saved.macTrackingNotch)) {
          state.macDeaccel.trackingNotch = clampMacTrackingNotch(saved.macTrackingNotch);
        }
        if (typeof saved.macEffectiveRateHz === 'number' && Number.isFinite(saved.macEffectiveRateHz)) {
          state.macDeaccel.effectiveRateHz = clampMacRateHz(saved.macEffectiveRateHz);
        }
      }
    } catch (_) {}

    const prefetchParam = (params.get('prefetch') || '').trim().toLowerCase();
    if (prefetchParam === '0' || prefetchParam === 'false') {
      state.prefetchEnabled = false;
    } else if (prefetchParam === '1' || prefetchParam === 'true') {
      state.prefetchEnabled = true;
    }

    const touchSensInput = document.getElementById('input-touch-sens');
    const touchSensOutput = document.getElementById('output-touch-sens');
    const autoDemoInput = document.getElementById('input-auto-demo');
    const mpPrefetchInput = document.getElementById('input-mp-prefetch');
    const rawMouseInput = document.getElementById('input-raw-mouse');
    const macDeaccelInput = document.getElementById('input-mac-deaccel');
    const macDeaccelControls = document.getElementById('mac-deaccel-controls');
    const macNotchInput = document.getElementById('input-mac-tracking-notch');
    const macNotchOutput = document.getElementById('output-mac-tracking-notch');
    const macRateInput = document.getElementById('input-mac-rate-hz');
    const macRateOutput = document.getElementById('output-mac-rate-hz');
    const calNotchInput = document.getElementById('input-cal-tracking-notch');
    const calNotchOutput = document.getElementById('output-cal-tracking-notch');
    const notch = clampMacTrackingNotch(state.macDeaccel.trackingNotch);
    const rateHz = Math.round(clampMacRateHz(state.macDeaccel.effectiveRateHz));
    const notchLabel = formatMacNotchLabel(notch);
    if (touchSensInput) touchSensInput.value = state.touchSens.toFixed(1);
    if (touchSensOutput) touchSensOutput.textContent = state.touchSens.toFixed(1);
    if (autoDemoInput) autoDemoInput.checked = state.autoDemo;
    if (mpPrefetchInput) mpPrefetchInput.checked = state.prefetchEnabled;
    if (rawMouseInput) rawMouseInput.checked = state.rawMouse;
    if (macDeaccelInput) macDeaccelInput.checked = state.macDeaccel.enabled;
    if (macDeaccelControls) macDeaccelControls.hidden = !state.macDeaccel.enabled || state.rawMouse;
    if (macNotchInput) {
      macNotchInput.value = String(notch);
      macNotchInput.style.setProperty('--progress', `${(((notch - 1) / 9) * 100).toFixed(1)}%`);
    }
    if (macNotchOutput) macNotchOutput.textContent = notchLabel;
    if (calNotchInput) {
      calNotchInput.value = String(notch);
      calNotchInput.style.setProperty('--progress', `${(((notch - 1) / 9) * 100).toFixed(1)}%`);
    }
    if (calNotchOutput) calNotchOutput.textContent = notchLabel;
    if (macRateInput) {
      macRateInput.value = String(rateHz);
      macRateInput.style.setProperty('--progress', `${(((rateHz - 50) / 1950) * 100).toFixed(1)}%`);
    }
    if (macRateOutput) macRateOutput.textContent = `${rateHz} Hz`;
    for (const btn of document.querySelectorAll('.rate-preset-btn[data-mac-rate]')) {
      btn.setAttribute('aria-pressed', String(parseInt(btn.dataset.macRate || '0', 10) === rateHz));
    }

    state.explicitWtOrHostParam = Boolean(params.get('wt') || params.get('host'));
    state.explicitServerParam = Boolean(params.get('server') || params.get('host'));
    state.explicitHashParam = Boolean(params.get('hash'));

    try {
      const lanParam = (params.get('lan') || '').trim().toLowerCase();
      const wtConfigPath =
        lanParam === '1' || lanParam === 'true' ? '/api/wt-config?lan=1' : '/api/wt-config';
      const resp = await fetch(wtConfigPath, { cache: 'no-store' });
      if (resp.ok) {
        const cfg = await resp.json();
        if (cfg.wtUrl) state.defaultWtConfig.wtUrl = cfg.wtUrl;
        state.defaultWtConfig.wtUrlFallback = cfg.wtUrlFallback || '';
        state.defaultWtConfig.wtLanUrl = cfg.wtLanUrl || '';
        state.defaultWtConfig.lanBypass = Boolean(cfg.lanBypass);
        state.defaultWtConfig.lanGatewayAvailable =
          typeof cfg.lanGatewayAvailable === 'boolean'
            ? cfg.lanGatewayAvailable
            : Boolean(cfg.lanBypass || isLocalOrLanWtUrl(cfg.wtUrl));
        if (cfg.serverAddr) state.defaultWtConfig.serverAddr = cfg.serverAddr;
        if (cfg.wtUrl && !params.get('wt') && !params.get('host')) state.wtConfig.wtUrl = cfg.wtUrl;
        if (cfg.serverAddr && !params.get('server') && !params.get('host')) state.wtConfig.serverAddr = cfg.serverAddr;
        state.wtConfig.probeAvailable = cfg.probeAvailable !== false;
        if (cfg.certHashBase64) {
          state.wtConfig.fallbackCertHashBase64 = cfg.certHashBase64;
          if (!state.wtConfig.probeAvailable) {
            state.wtConfig.certHashBase64 = cfg.certHashBase64;
          }
        }
      }
    } catch (_) {}

    if (params.get('wtworker') === '0') {
      state.net.workerUnsupported = true;
    }
    if (params.get('earlyrx') === '0') {
      simSched.rxEarlyEnabled = false;
    }

    // Support direct-IP URL shorthand: ?host=203.0.113.10&wtport=4433&port=29070
    if (params.get('host')) {
      const h = params.get('host').trim();
      const wtPort = (params.get('wtport') || '4433').trim();
      const gamePort = (params.get('port') || '29070').trim();
      const hostBracketed = h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
      state.wtConfig.wtUrl = `https://${hostBracketed}:${wtPort}/jk/${gamePort}`;
      state.wtConfig.serverAddr = `${h}:${gamePort}`;
    }
    if (params.get('wt')) {
      state.wtConfig.wtUrl = normalizeWtUrl(params.get('wt'));
      if (isLocalOrLanWtUrl(state.wtConfig.wtUrl)) {
        state.customLanGatewayUrl = state.wtConfig.wtUrl;
      }
      if (!params.get('server')) {
        state.wtConfig.serverAddr = deriveServerAddrFromWtUrl(state.wtConfig.wtUrl);
      }
    }
    if (params.get('server')) state.wtConfig.serverAddr = params.get('server');
    if (params.get('hash')) state.wtConfig.certHashBase64 = params.get('hash');
    if (params.get('name')) state.wtConfig.playerName = params.get('name');
    if (params.get('password')) state.wtConfig.password = params.get('password');

    const pendingModConnect = consumePendingModSwitchConnect();
    if (pendingModConnect) {
      if (pendingModConnect.serverAddr) state.wtConfig.serverAddr = pendingModConnect.serverAddr;
      if (pendingModConnect.wtUrl) state.wtConfig.wtUrl = pendingModConnect.wtUrl;
      if (typeof pendingModConnect.certHashBase64 === 'string') {
        state.wtConfig.certHashBase64 = pendingModConnect.certHashBase64;
      }
    }

    const wtInput = document.getElementById('input-wt-url');
    const srvInput = document.getElementById('input-server-addr');
    const hashInput = document.getElementById('input-cert-hash');
    const nameInput = document.getElementById('input-player-name');
    const passInput = document.getElementById('input-password');
    if (wtInput) wtInput.value = state.wtConfig.wtUrl;
    if (srvInput) srvInput.value = state.wtConfig.serverAddr;
    if (hashInput) hashInput.value = state.wtConfig.certHashBase64;
    if (nameInput) nameInput.value = state.wtConfig.playerName;
    if (passInput) passInput.value = state.wtConfig.password;
    updateSelectedServerSummary();
    fetchServerBrowser({ force: false });

    return params.get('autoconnect') === '1' || Boolean(pendingModConnect);
  }

  async function preloadNewModManifest() {
    try {
      const resp = await fetch('/base/manifest.json?mod=newmod', { cache: 'no-store' });
      if (!resp.ok) return;
      const manifest = await resp.json();
      if (manifest && Array.isArray(manifest.pk3s)) {
        const newmodPk3s = new Set(['newmod.pk3', 'assetsnewmod.pk3']);
        for (const p of manifest.pk3s) {
          if (p && typeof p.name === 'string' && newmodPk3s.has(p.name.toLowerCase())) {
            p.base_init = true;
          }
        }
        window.__jkPk3Manifest = manifest;
      }
    } catch (e) {
      console.warn('[OpenJK] NewMod manifest preload warning:', e);
    }
  }

  async function boot() {
    wireUI();
    if (typeof WebTransport === 'function') {
      ensurePingWorker();
    }
    const urlParams = new URLSearchParams(window.location.search);
    const autoConnectParam = urlParams.get('autoconnect') === '1';
    const willAutoConnect = autoConnectParam || Boolean(peekPendingModSwitchConnect());
    const clientMod = resolveInitialClientMod(urlParams);
    const useNewmod = clientMod === CLIENT_MOD_NEWMOD;
    state.clientMod = clientMod;
    state.selectedClientMod = clientMod;
    state.useNewmod = useNewmod;
    syncClientModUI();
    showBootProgress(18, 'Checking cached assets in IndexedDB…');
    document.title = useNewmod
      ? 'OpenJK Web Client — NewMod'
      : "OpenJK Web Client — Dan's Mod";
    const vmNewmodParam = urlParams.get('vm_newmod');
    const [autoConnect] = await Promise.all([
      loadInitialConfig(),
      hydratePk3CacheFromIDB(),
      recoverPendingDemosOnBoot({ willOpenModal: !willAutoConnect }),
      useNewmod ? preloadNewModManifest() : Promise.resolve(),
    ]);
    showBootProgress(42, `Downloading & compiling ${getClientModDisplayName(clientMod)} WebAssembly…`);

    // Kick off non-blocking Tier 1 + Tier 2 MP model & sound prefetching in the background
    if (state.prefetchEnabled) {
      startMpAssetPrefetch({ useNewmod });
    } else {
      prefetchState.mod = useNewmod ? CLIENT_MOD_NEWMOD : CLIENT_MOD_OPENJK;
      stopMpAssetPrefetch('disabled');
      hydrateRemainingIdbChunks();
    }

    const canvas = document.getElementById('canvas');
    const dims = resizeCanvasToViewport();

    const engineArgs = [
      '+set', 'fs_basepath', '.',
      '+set', 'fs_homepath', '/persist',
      '+set', 'cl_wasmLiveMode', '1',
      '+set', 'com_wasmPersistConfig', '1',
      '+set', 'com_bootlogo', '0',
      '+set', 'ui_bypassMainMenuLoad', '1',
      '+set', 'cl_skipMenu', '1',
      '+set', 'cl_allowDownload', '0',
      '+set', 'cg_noAutoDemo', state.autoDemo ? '0' : '1',
      '+set', 'r_primitives', '2',
      '+set', 'r_fullscreen', '0',
      '+set', 'r_mode', '-1',
      '+set', 'r_customwidth', String(dims.width),
      '+set', 'r_customheight', String(dims.height),
      '+set', 'in_InteractiveMode', '0',
      '+set', 'in_nograb', '0',
      '+set', 's_khz', '44',
      '+set', 'name', state.wtConfig.playerName || 'WebPadawan',
    ];
    if (useNewmod) {
      const vmMode = vmNewmodParam === '0' || vmNewmodParam === '1' || vmNewmodParam === '2' ? vmNewmodParam : '2';
      engineArgs.push('+set', 'vm_newmod', vmMode);
      engineArgs.push('+set', 'cg_demoAutoRecord', state.autoDemo ? '1' : '0');
      appendConsole(`[OpenJK] Loading NewMod Wasm runtime (vm_newmod=${vmMode}).`);
    }

    window.Module = {
      canvas: canvas,
      noInitialRun: false,
      _pk3RangeRequests: 0,
      _pk3BytesTransferred: 0,
      arguments: engineArgs,
      locateFile: function (path) {
        return '/' + path + (useNewmod ? '?v=live-newmod-11' : '?v=live-mvp-14');
      },
      preRun: [
        function () {
          showBootProgress(76, 'Mounting persistent config & starting OpenJK…');
          const mod = window.Module;
          if (!mod || !mod.FS) return;
          try {
            mod.FS.mkdir('/persist');
          } catch (_) {}
          try {
            if (mod.IDBFS) {
              mod.FS.mount(mod.IDBFS, {}, '/persist');
              state.idbfsMounted = true;
              const hasDep = typeof mod.addRunDependency === 'function' && typeof mod.removeRunDependency === 'function';
              if (hasDep) mod.addRunDependency('idbfs-hydrate');
              mod.FS.syncfs(true, (err) => {
                if (err) console.warn('[OpenJK] IDBFS initial hydrate warning:', err);
                try {
                  mod.FS.mkdir('/persist/base');
                } catch (_) {}
                // One-time migration: switch previously auto-saved r_wideUI "0" in openjk.cfg
                // to "1" (proportional 1:1 widescreen HUD anchored to edges + full-width console)
                // before Com_ExecuteCfg runs openjk.cfg and autoexec.cfg.
                try {
                  if (localStorage.getItem('openjk_wideui_v2_migrated') !== '1') {
                    localStorage.setItem('openjk_wideui_v2_migrated', '1');
                    const cfgPath = '/persist/base/openjk.cfg';
                    if (mod.FS.analyzePath(cfgPath).exists) {
                      const rawCfg = mod.FS.readFile(cfgPath, { encoding: 'utf8' });
                      const updated = rawCfg.replace(
                        /^[ \t]*seta?[ \t]+r_wideUI[ \t]+"?0"?[ \t]*$/gim,
                        'seta r_wideUI "1"'
                      );
                      if (updated !== rawCfg) {
                        mod.FS.writeFile(cfgPath, updated);
                        scheduleIdbfsFlush();
                      }
                    }
                  }
                } catch (_) {}
                loadAutoexecIntoEditor({ force: false });
                if (hasDep) {
                  mod.removeRunDependency('idbfs-hydrate');
                } else if (state.engineReady) {
                  try {
                    if (mod.FS.analyzePath('/persist/base/openjk.cfg').exists) {
                      execCommand('exec openjk.cfg');
                    }
                    if (mod.FS.analyzePath(AUTOEXEC_FS_PATH).exists) {
                      execCommand('exec autoexec.cfg');
                    }
                  } catch (_) {}
                }
              });
            }
          } catch (e) {
            console.warn('[OpenJK] IDBFS mount skipped:', e);
          }
        },
      ],
      onRuntimeInitialized: function () {
        state.engineReady = true;
        appendConsole('[OpenJK] Wasm engine ready.');
        resizeCanvasToViewport({ force: true });

        const queued = state.pendingCommands.splice(0);
        for (const cmd of queued) {
          callWasm('JK_DemoExecCommand', 'number', ['string'], [cmd]);
        }

        // One-time migration for auto-demo default and low-latency cl_maxpackets 125
        try {
          if (localStorage.getItem('openjk_autodemo_v1_migrated') !== '1') {
            localStorage.setItem('openjk_autodemo_v1_migrated', '1');
            if (state.autoDemo) {
              callWasm('JK_DemoExecCommand', 'number', ['string'], ['cg_noAutoDemo 0']);
            }
          }
          if (localStorage.getItem('openjk_maxpackets_v1_migrated') !== '1') {
            localStorage.setItem('openjk_maxpackets_v1_migrated', '1');
            callWasm('JK_DemoExecCommand', 'number', ['string'], ['cl_maxpackets 125']);
          }
        } catch (_) {}

        // Flush qkey generated at startup into IndexedDB
        scheduleIdbfsFlush();
        updateHud();

        if (autoConnect) {
          connectToServer(state.wtConfig).catch((err) => {
            hideJoinOverlay();
            if (!(err && err.cancelled)) {
              state.net.lastError = String(err && err.message ? err.message : err);
            }
            openConnectDialog();
          });
        } else {
          hideJoinOverlay();
          openConnectDialog();
        }
      },
      print: function (text) {
        if (text) {
          console.log('[OpenJK]', text);
          appendConsole(text);
        }
      },
      printErr: function (text) {
        if (text) {
          console.warn('[OpenJK]', text);
          appendConsole(text);
        }
      },
    };

    interceptingSDL = true;
    const script = document.createElement('script');
    script.src = useNewmod ? '/openjk-newmod.js?v=live-newmod-11' : '/openjk.js?v=live-mvp-14';
    script.async = true;
    document.body.appendChild(script);
  }

  // Public automation / debug API
  window.JKLiveClient = {
    connect: connectToServer,
    disconnect: disconnectFromServer,
    probe: probeWtCertificate,
    resolveConnectionPlan,
    exec: execCommand,
    pasteText: injectTextIntoEngine,
    getStatus: getLiveStatus,
    refreshServers: (force = true) => fetchServerBrowser({ force }),
    getServers: () => state.serverBrowser.servers.slice(),
    hasLanGateway,
    getPreferredGatewayForServer,
    isServerJoinable,
    getServerBrowserState: () => {
      const clientPings = {};
      for (const [k, v] of Object.entries(state.serverBrowser.clientPings)) {
        if (v) {
          clientPings[k] = {
            status: v.status,
            rtt: v.rtt,
            via: v.via,
            measuredAt: v.measuredAt,
          };
        }
      }
      return {
        lanGatewayAvailable: state.defaultWtConfig.lanGatewayAvailable,
        hasLanGateway: hasLanGateway(),
        customLanGatewayUrl: state.customLanGatewayUrl,
        showUnavailable: state.serverBrowser.showUnavailable,
        wtProbePending: state.serverBrowser.wtProbePending,
        wtGatewayCount: state.serverBrowser.wtGatewayCount,
        selectedAddr: state.serverBrowser.selectedAddr,
        wtUrl: document.getElementById('input-wt-url')?.value || state.wtConfig.wtUrl,
        clientPings,
        activePingTransports:
          state.serverBrowser.activePingTransports.size + state.serverBrowser.activePingRequests.size,
      };
    },
    parseDesktopJkaConfig,
    importDesktopConfigText: async (text, opts, filename = 'jampconfig.cfg') => {
      const parsed = parseDesktopJkaConfig(text);
      return applyDesktopConfigImport(parsed, opts, filename);
    },
    getAutoexec: readAutoexecFromFS,
    saveAutoexec: saveAutoexecConfig,
    getPrefetchStats,
    startMpAssetPrefetch,
    stopMpAssetPrefetch,
    getSimStats: () => ({
      rafPeriodMs: Number(simSched.rafPeriodMs.toFixed(3)),
      subdivisions: simSched.subdivisions,
      targetMaxFps: simSched.targetMaxFps,
      activeLive: simSched.activeLive,
      tickDebt: Number(simSched.tickDebt.toFixed(3)),
      avgSkipMs: Number(simSched.avgSkipMs.toFixed(3)),
      ticksRun: simSched.ticksRun,
      ticksSkipped: simSched.ticksSkipped,
      ticksCpuCapped: simSched.ticksCpuCapped,
      rxEarlyEnabled: Boolean(simSched.rxEarlyEnabled),
      rxEarlyTicks: simSched.rxEarlyTicks,
      rxDwellMs: Number(simSched.rxDwellMs.toFixed(3)),
    }),
    setRxEarlyEnabled: (enabled) => {
      simSched.rxEarlyEnabled = Boolean(enabled);
    },
    getInputDebug: () => {
      const raw = callWasm('JK_GetInputDebugJSON', 'string', [], []);
      if (raw) {
        try {
          return JSON.parse(raw);
        } catch (_) {}
      }
      return null;
    },
    getDesktopMouseStats: () => Object.assign({
      rawMouse: state.rawMouse,
      pointerLockUnadjusted: state.pointerLockUnadjusted,
      wheelTriggeredCount: state.wheel.triggeredCount,
      macDeaccel: {
        enabled: state.macDeaccel.enabled,
        trackingNotch: state.macDeaccel.trackingNotch,
        trackingScale: getAppleAccelModel(state.macDeaccel.trackingNotch).scale,
        effectiveRateHz: state.macDeaccel.effectiveRateHz,
        emaV: state.macDeaccel.emaV,
        frameMs: state.macDeaccel.frameMs,
      },
    }, state.desktopMouse),
    getKeyboardStats: () => Object.assign({}, state.keyboard),
    setMacDeaccel: (opts) => {
      if (opts && typeof opts.enabled === 'boolean') state.macDeaccel.enabled = opts.enabled;
      if (opts && typeof opts.trackingNotch === 'number') {
        state.macDeaccel.trackingNotch = clampMacTrackingNotch(opts.trackingNotch);
      }
      if (opts && typeof opts.effectiveRateHz === 'number') {
        state.macDeaccel.effectiveRateHz = clampMacRateHz(opts.effectiveRateHz);
      }
      state.macDeaccel.emaV = 0;
      state.macDeaccel.lastTs = 0;
    },
    appleAccelForward,
    appleAccelInverse,
    invertMacAccelSpeed,
    fitMacDeaccelFromSwipes,
    injectDesktopMouse: (dx, dy, ts) => recordDesktopMouseDelta(dx, dy, false, ts),
    getNetStats: () => ({
      ready: state.net.ready,
      connecting: state.net.connecting,
      redialing: Boolean(state.net.redialing),
      redialCount: state.net.redialCount,
      redialSuccessCount: state.net.redialSuccessCount,
      lastRedialMs: state.net.lastRedialMs,
      lastCloseCode: state.net.lastCloseCode,
      lastCloseReason: state.net.lastCloseReason,
      bgKeepaliveActive: bgKeepalive.timerId !== null,
      bgKeepaliveWorkerEnabled: bgKeepalive.workerEnabled,
      bgKeepaliveTicks: bgKeepalive.ticksRun,
      bgKeepaliveWorkerTicks: bgKeepalive.workerTicks,
      bgKeepaliveRxTicks: bgKeepalive.rxTicks,
      bgKeepaliveRedialKicks: bgKeepalive.redialKicks,
      wtWorker: Boolean(state.net.usingWorker),
      maxDatagramSize: state.net.maxDatagramSize,
      hwmApplied: Boolean(state.net.hwmApplied),
      lanBypassActive: Boolean(state.net.lanBypassActive),
      lanFallbackUsed: Boolean(state.net.lanFallbackUsed),
      wtUrlFallback: state.defaultWtConfig.wtUrlFallback || '',
      wtUrl: state.net.wtUrl,
      targetAddr: state.net.targetAddr,
      packetsSent: state.net.packetsSent,
      packetsRecv: state.net.packetsRecv,
      streamsSent: state.net.streamsSent,
      streamsRecv: state.net.streamsRecv,
      bytesSent: state.net.bytesSent,
      bytesRecv: state.net.bytesRecv,
      lastError: state.net.lastError,
      lastProbe: state.net.lastProbe,
      pointerLocked: state.pointerLocked,
      engineReady: state.engineReady,
      mobileMode: state.mobileMode,
      isPortrait: state.isPortrait,
      uiMenuOpen: state.uiMenuOpen,
      appliedGamma: state.appliedGamma,
      autoDemo: state.autoDemo,
    }),
    getTouchState: () => ({
      forward: state.lastTouchMove.forward,
      right: state.lastTouchMove.right,
      lookAccum: Object.assign({}, state.touchLookAccum),
    }),
    getDemoState: () => ({
      autoDemo: state.autoDemo,
      active: state.demo.active
        ? {
            recId: state.demo.active.recId,
            demoName: state.demo.active.demoName,
            mapname: state.demo.active.mapname,
            marked: state.demo.active.marked,
            marks: state.demo.active.marks.slice(),
            markLabels: state.demo.active.markLabels.slice(),
            filename: buildDemoDownloadFilename(state.demo.active),
            lastCheckpointedBytes: state.demo.active.lastCheckpointedBytes,
            chunkCount: state.demo.active.chunkCount,
          }
        : null,
      recovered: state.demo.recovered.map((r) => ({
        key: r.key,
        filename: r.filename,
        totalBytes: r.bytes ? r.bytes.byteLength : r.totalBytes,
        marks: r.marks,
        fromSession: Boolean(r.fromSession),
      })),
      lastDownloads: state.demo.lastDownloads.slice(),
    }),
    markDemo: markCurrentDemoForDownload,
    downloadDemoNow: downloadCurrentDemoNow,
    cancelDemoQueue: cancelQueuedDemo,
    checkpointDemoSync: () => checkpointActiveDemo({ sync: true }),
    getConsoleLog: () => state.consoleLines.slice(),
    getClientMod: () => ({
      active: state.clientMod,
      selected: state.selectedClientMod,
      useNewmod: state.useNewmod,
      displayName: getClientModDisplayName(state.clientMod),
    }),
    getJoinOverlayState: () => ({
      mode: state.joinUi.mode,
      step: state.joinUi.step,
      pct: state.joinUi.pct,
      statusText: state.joinUi.statusText,
      subdetail: state.joinUi.subdetail,
      serverAddr: state.joinUi.serverAddr,
      mapName: state.joinUi.mapName,
      hidden: Boolean(document.getElementById('join-overlay')?.hidden),
    }),
    cancelJoin: cancelActiveJoin,
    switchClientMod,
    lockPointer: requestPointerLockOnCanvas,
    openConnectDialog,
    toggleInGameMenu,
    sendUiEscape,
    uiPointerMove,
    uiPointerButton,
    isMobile: () => state.mobileMode,
    setMobileMode: (enabled) => {
      state.mobileOverride = Boolean(enabled);
      applyMobileMode(enabled);
    },
    touchMove: sendTouchMove,
    touchLook: sendTouchLookDelta,
    releaseAllTouchInputs,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
