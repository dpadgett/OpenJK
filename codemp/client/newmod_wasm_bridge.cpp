/*
===========================================================================
NewJK WebAssembly Bridge for Statically Recompiled NewMod v1.12.4 DLLs
(cgamex86.dll + uix86.dll)

Integrates:
  - libnewmod_cgame_recomp.a  (cgamex86.dll, nm_recomp_*)
  - libnewmod_ui_recomp.a     (uix86.dll,    nm_ui_recomp_*)
  - libnewmod_shim_engine.a   (PE32 loader + Win32 shim, disjoint thunks)

into NewJK's legacy VM_CreateLegacy(VM_CGAME / VM_UI) paths with:
  - Zero-copy wasm32 pointer identity across NewJK <-> cgame <-> ui
  - Bidirectional cross-DLL indirect-call dispatch (cgame <-> ui IPC 1500..1509)
  - Native NewJK currentVM->slot syscall routing: ALL traps (including native
    NewJK cgame traps 5000..5034 and UI traps 5001..5011) forward directly to
    NewJK's real CL_CgameSystemCalls / CL_UISystemCalls with zero hijacking
  - Option A synthetic uiexport fallback if uix86.dll is absent or disabled
  - Asyncify & C++ Com_Error(ERR_DROP) RAII unwind guards
===========================================================================
*/

#if defined(__EMSCRIPTEN__) && defined(OPENJK_WASM_NEWMOD)

#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <math.h>
#include <sys/stat.h>

#include <emscripten.h>
#include <SDL.h>

#include "client/client.h"
#include "client/cl_uiapi.h"
#include "client/keys.h"
#include "client/snd_public.h"
#include "cgame/cg_public.h"
#include "ui/ui_public.h"
#include "client/newmod_wasm_bridge.h"

#include "shim_runtime.h"
#include "newmod_recomp.h"
#include "newmod_ui_recomp.h"

#ifndef SDL_HINT_EMSCRIPTEN_ASYNCIFY
#define SDL_HINT_EMSCRIPTEN_ASYNCIFY "SDL_EMSCRIPTEN_ASYNCIFY"
#endif

static_assert( sizeof( intptr_t ) == sizeof( int32_t ),
               "NewMod Wasm bridge requires 32-bit wasm32 pointers" );

/* Expected SHA-256 digests of NewMod v1.12.4 PE32 binaries */
static const char NEWMOD_CGAME_1124_SHA256[] =
	"b455e4eabc62268cb7b128a2193cbab6102d1ebd5f3edb05e5f3f1f76e5e6e6b";
static const char NEWMOD_UI_1124_SHA256[] =
	"9440d9b6e2229e7e4cf225891b64dfd8757464797774d552d634685eaac68916";

/* Disjoint 64 KiB synthetic thunk VA ranges per concurrent ShimRuntime */
static const uint32_t NEWMOD_CGAME_THUNK_BASE = 0xF0000000u;
static const uint32_t NEWMOD_UI_THUNK_BASE    = 0xF0010000u;

/* RVA of detected engine clientType global in NewMod v1.12.4 cgamex86.dll
 * (preferred VA 0x118c0bc0 - preferred ImageBase 0x10000000 = 0x018c0bc0):
 * 0 = jamp2003, 1 = jamp, 2 = jaMME, 3 = NewJK, 4 = OpenJK */
static const uint32_t NEWMOD_CGAME_CLIENTTYPE_RVA = 0x018c0bc0u;

/* Verified v1.12.4 guest RVAs (preferred ImageBase = 0x10000000) for syncing
 * cached glconfig_t & aspect globals on dynamic Wasm canvas resize/rotation.
 * Both DLLs are SHA-256 verified before load, and every RVA is bounds-checked
 * against rt->image_size before access. Note: JKA glconfig_t (76 B) has NO
 * windowAspect field (+0x40 is displayFrequency, left untouched). */
static const uint32_t NEWMOD_CGAME_GLCONFIG_VIDWIDTH_RVA  = 0x018de32cu; /* cgs.glconfig.vidWidth */
static const uint32_t NEWMOD_CGAME_GLCONFIG_VIDHEIGHT_RVA = 0x018de330u; /* cgs.glconfig.vidHeight */
static const uint32_t NEWMOD_CGAME_SCREENXSCALE_RVA       = 0x018de340u; /* cgs.screenXScale */
static const uint32_t NEWMOD_CGAME_SCREENYSCALE_RVA       = 0x018de344u; /* cgs.screenYScale */
static const uint32_t NEWMOD_CGAME_WIDTHRATIOCOEF_RVA     = 0x0194feb4u; /* cgs.widthRatioCoef */
static const uint32_t NEWMOD_CGAME_UW_HUD_CVAR_INT_RVA    = 0x0167cc4cu; /* cg_ultrawideCenteredHUD.integer */
static const uint32_t NEWMOD_CGAME_UW_HUD_OFFSET_RVA      = 0x018c0c08u; /* ultrawide HUD X offset (82 or 0) */
static const uint32_t NEWMOD_CGAME_LAZY_RATIO_RVAS[4] = {
	0x003dc6f4u, /* lazy ratio cache @ 0x10027b6d */
	0x003dc6f8u, /* lazy ratio cache @ 0x10027c67 */
	0x00408be8u, /* lazy ratio cache @ 0x1006ac62 */
	0x004076e4u  /* lazy ratio cache @ 0x1006b088 */
};

static const uint32_t NEWMOD_UI_GLCONFIG_VIDWIDTH_RVA  = 0x01cf54a4u; /* uiInfo.uiDC.glconfig.vidWidth */
static const uint32_t NEWMOD_UI_GLCONFIG_VIDHEIGHT_RVA = 0x01cf54a8u; /* uiInfo.uiDC.glconfig.vidHeight */
static const uint32_t NEWMOD_UI_YSCALE_RVA             = 0x01cf5344u; /* uiInfo.uiDC.yscale */
static const uint32_t NEWMOD_UI_XSCALE_RVA             = 0x01cf5348u; /* uiInfo.uiDC.xscale */
static const uint32_t NEWMOD_UI_BIAS_RVA               = 0x01cf534cu; /* uiInfo.uiDC.bias */
static const uint32_t NEWMOD_UI_WIDTHRATIOCOEF_RVA     = 0x0593e53cu; /* ui_widthRatioCoef */

/* Verified NewMod v1.12.4 cgamex86.dll vchat download manager RVAs
 * (preferred ImageBase = 0x10000000). On single-threaded Wasm, CreateThread
 * returns a fake handle and WS2_32 is stubbed, so cgamex86.dll's background
 * libcurl worker never runs; the bridge drives these fields asynchronously
 * via /api/fetch-pk3?direct=1&stream=1 and WasmPK3. */
static const uint32_t NEWMOD_CGAME_VCHAT_DL_ACTIVE_RVA    = 0x018d54a8u; /* int32_t active */
static const uint32_t NEWMOD_CGAME_VCHAT_DL_TMPPATH_RVA   = 0x018d54b0u; /* char[256] "<home>/<game>/<file>.pk3.tmp" */
static const uint32_t NEWMOD_CGAME_VCHAT_DL_FILENAME_RVA  = 0x018d56b4u; /* char[64]  "<file>" (without .pk3) */
static const uint32_t NEWMOD_CGAME_VCHAT_DL_JOBPTR_RVA    = 0x018d57f8u; /* uint32_t  thread_job_t* */
static const uint32_t NEWMOD_CGAME_VCHAT_DL_BASEURL_RVA   = 0x018d57fcu; /* char[1024] download_base */
static const uint32_t NEWMOD_CGAME_CRT_CLOCK_RVA          = 0x001cc357u; /* int32_t clock(void) (ms) */

extern "C" qboolean FS_WasmRegisterRemotePk3Line( const char *manifestLine );

EM_JS(int, nm_js_vchat_start, (int jobId, const char *pk3NamePtr, const char *baseUrlPtr), {
	try {
		if (typeof window !== "undefined" && typeof window.__jkStartVChatDownload === "function") {
			var pk3Name = pk3NamePtr ? UTF8ToString(pk3NamePtr) : "";
			var baseUrl = baseUrlPtr ? UTF8ToString(baseUrlPtr) : "";
			return window.__jkStartVChatDownload(jobId, pk3Name, baseUrl) ? 1 : 0;
		}
	} catch (e) {
		console.error("nm_js_vchat_start failed:", e);
	}
	return 0;
});

EM_JS(int, nm_js_vchat_poll, (int jobId, double *outDownloaded, double *outTotal, char *outBuf, int outCap), {
	try {
		if (typeof window === "undefined" || !window.__jkVChatJobs) return 0;
		var job = window.__jkVChatJobs[jobId];
		if (!job) return 0;
		if (outDownloaded) HEAPF64[outDownloaded >> 3] = Number(job.downloaded || 0);
		if (outTotal) HEAPF64[outTotal >> 3] = Number(job.total || 0);
		if (job.status === "downloading") return 1;
		var text = "";
		var code = 0;
		if (job.status === "done") {
			text = String(job.manifestLine || "");
			code = 2;
		} else if (job.status === "error") {
			text = String(job.error || "download failed");
			code = -1;
		} else {
			return 0;
		}
		if (outBuf && outCap > 0) {
			var bytes = new TextEncoder().encode(text);
			var copyLen = Math.min(bytes.length, outCap - 1);
			HEAPU8.set(bytes.subarray(0, copyLen), outBuf);
			HEAPU8[outBuf + copyLen] = 0;
		}
		return code;
	} catch (e) {
		console.error("nm_js_vchat_poll failed:", e);
		return -1;
	}
});

EM_JS(void, nm_js_vchat_cancel, (int jobId), {
	try {
		if (typeof window !== "undefined" && typeof window.__jkCancelVChatDownload === "function") {
			window.__jkCancelVChatDownload(jobId);
		}
	} catch (e) {}
});

EM_JS(void, nm_js_schedule_idbfs_flush, (void), {
	try {
		if (typeof window !== "undefined" && typeof window.__jkScheduleIdbfsFlush === "function") {
			window.__jkScheduleIdbfsFlush();
		}
	} catch (e) {}
});

/* =========================================================================
 * Self-contained RFC 6234 SHA-256 (for verifying DLLs in newmod.pk3)
 * ========================================================================= */
extern void CL_WasmGetCGameStats( int *cgameHz, int *renderHz, int *simHz, uint64_t *skipTicks, uint64_t *renderTicks, double *avgSkipUs );

namespace {

struct Sha256Ctx {
	uint32_t state[8];
	uint64_t bitlen;
	uint8_t  buf[64];
	size_t   buflen;
};

static inline uint32_t sha256_rotr( uint32_t x, uint32_t n ) {
	return ( x >> n ) | ( x << ( 32u - n ) );
}

static const uint32_t kSha256K[64] = {
	0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u,
	0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
	0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u,
	0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
	0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu,
	0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
	0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u,
	0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
	0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u,
	0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
	0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u,
	0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
	0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u,
	0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
	0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u,
	0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u
};

static void sha256_transform( Sha256Ctx *ctx, const uint8_t block[64] ) {
	uint32_t w[64];
	for ( int i = 0; i < 16; ++i ) {
		w[i] = ( (uint32_t)block[i * 4 + 0] << 24 ) |
		       ( (uint32_t)block[i * 4 + 1] << 16 ) |
		       ( (uint32_t)block[i * 4 + 2] << 8 )  |
		       ( (uint32_t)block[i * 4 + 3] );
	}
	for ( int i = 16; i < 64; ++i ) {
		uint32_t s0 = sha256_rotr( w[i - 15], 7 ) ^ sha256_rotr( w[i - 15], 18 ) ^ ( w[i - 15] >> 3 );
		uint32_t s1 = sha256_rotr( w[i - 2], 17 ) ^ sha256_rotr( w[i - 2], 19 ) ^ ( w[i - 2] >> 10 );
		w[i] = w[i - 16] + s0 + w[i - 7] + s1;
	}

	uint32_t a = ctx->state[0];
	uint32_t b = ctx->state[1];
	uint32_t c = ctx->state[2];
	uint32_t d = ctx->state[3];
	uint32_t e = ctx->state[4];
	uint32_t f = ctx->state[5];
	uint32_t g = ctx->state[6];
	uint32_t h = ctx->state[7];

	for ( int i = 0; i < 64; ++i ) {
		uint32_t S1 = sha256_rotr( e, 6 ) ^ sha256_rotr( e, 11 ) ^ sha256_rotr( e, 25 );
		uint32_t ch = ( e & f ) ^ ( ( ~e ) & g );
		uint32_t temp1 = h + S1 + ch + kSha256K[i] + w[i];
		uint32_t S0 = sha256_rotr( a, 2 ) ^ sha256_rotr( a, 13 ) ^ sha256_rotr( a, 22 );
		uint32_t maj = ( a & b ) ^ ( a & c ) ^ ( b & c );
		uint32_t temp2 = S0 + maj;

		h = g;
		g = f;
		f = e;
		e = d + temp1;
		d = c;
		c = b;
		b = a;
		a = temp1 + temp2;
	}

	ctx->state[0] += a;
	ctx->state[1] += b;
	ctx->state[2] += c;
	ctx->state[3] += d;
	ctx->state[4] += e;
	ctx->state[5] += f;
	ctx->state[6] += g;
	ctx->state[7] += h;
}

static void sha256_hex( const uint8_t *data, size_t len, char outHex[65] ) {
	Sha256Ctx ctx;
	ctx.state[0] = 0x6a09e667u;
	ctx.state[1] = 0xbb67ae85u;
	ctx.state[2] = 0x3c6ef372u;
	ctx.state[3] = 0xa54ff53au;
	ctx.state[4] = 0x510e527fu;
	ctx.state[5] = 0x9b05688cu;
	ctx.state[6] = 0x1f83d9abu;
	ctx.state[7] = 0x5be0cd19u;
	ctx.bitlen = (uint64_t)len * 8ULL;
	ctx.buflen = 0;

	size_t off = 0;
	while ( off + 64 <= len ) {
		sha256_transform( &ctx, data + off );
		off += 64;
	}
	size_t rem = len - off;
	if ( rem > 0 ) {
		memcpy( ctx.buf, data + off, rem );
	}
	ctx.buf[rem++] = 0x80u;
	if ( rem > 56 ) {
		memset( ctx.buf + rem, 0, 64 - rem );
		sha256_transform( &ctx, ctx.buf );
		rem = 0;
	}
	memset( ctx.buf + rem, 0, 56 - rem );
	for ( int i = 0; i < 8; ++i ) {
		ctx.buf[56 + i] = (uint8_t)( ( ctx.bitlen >> ( 56 - i * 8 ) ) & 0xffu );
	}
	sha256_transform( &ctx, ctx.buf );

	static const char kHex[] = "0123456789abcdef";
	for ( int i = 0; i < 8; ++i ) {
		uint32_t v = ctx.state[i];
		outHex[i * 8 + 0] = kHex[( v >> 28 ) & 0xf];
		outHex[i * 8 + 1] = kHex[( v >> 24 ) & 0xf];
		outHex[i * 8 + 2] = kHex[( v >> 20 ) & 0xf];
		outHex[i * 8 + 3] = kHex[( v >> 16 ) & 0xf];
		outHex[i * 8 + 4] = kHex[( v >> 12 ) & 0xf];
		outHex[i * 8 + 5] = kHex[( v >> 8  ) & 0xf];
		outHex[i * 8 + 6] = kHex[( v >> 4  ) & 0xf];
		outHex[i * 8 + 7] = kHex[( v       ) & 0xf];
	}
	outHex[64] = '\0';
}

/* =========================================================================
 * Bridge State & RAII Guards
 * ========================================================================= */

static cvar_t      *vm_newmod    = NULL;
static cvar_t      *vm_newmod_ui = NULL;

static ShimRuntime *g_cgame_rt = NULL;
static ShimRuntime *g_ui_rt    = NULL;

static intptr_t ( *g_cgame_engine_syscalls )( intptr_t * ) = NULL;
static intptr_t ( *g_ui_engine_syscalls )( intptr_t * )    = NULL;

/* Last unloaded image bounds so teardown-order cross-DLL calls (e.g. vid_restart
 * shutting down UI before CGame) swallow cleanly without faulting or aborting. */
static uint32_t     g_last_cgame_base = 0;
static uint32_t     g_last_cgame_size = 0;
static uint32_t     g_last_ui_base    = 0;
static uint32_t     g_last_ui_size    = 0;

static uint64_t     g_cross_dll_cg_to_ui = 0;
static uint64_t     g_cross_dll_ui_to_cg = 0;

static char         g_vfs_root[MAX_OSPATH] = "/persist/base";

/* Verified DLL buffers staged between ShouldUseLegacy*() and Create*VM() */
static uint8_t     *g_staged_cgame_buf = NULL;
static size_t       g_staged_cgame_len = 0;
static uint8_t     *g_staged_ui_buf    = NULL;
static size_t       g_staged_ui_len    = 0;

/* Re-entrant Option A uiexport fallback state (only used if uix86.dll inactive) */
static bool         g_uiexport_active = false;
static char         g_uiexport_ptr_hex[32] = { 0 };

/* Nesting guard for SDL Asyncify hint + dual recompiler depth unwind on Com_Error */
static int          g_call_nesting = 0;
static bool         g_saved_asyncify_hint_valid = false;
static char         g_saved_asyncify_hint[16] = { 0 };

static int          g_last_logged_cg_abort = 0;
static uint32_t     g_last_logged_cg_abort_va = 0;
static int          g_last_logged_ui_abort = 0;
static uint32_t     g_last_logged_ui_abort_va = 0;

/* Active async browser-driven vchat pack download state */
static uint32_t     g_vchat_dl_job_va = 0;
static int          g_vchat_dl_js_id  = 0;
static bool         g_vchat_dl_pending_idbfs_flush = false;
static char         g_vchat_dl_tmp_path[256] = { 0 };
static char         g_vchat_dl_file_name[64] = { 0 };

static void FreeStagedCGameDll( void ) {
	if ( g_staged_cgame_buf ) {
		free( g_staged_cgame_buf );
		g_staged_cgame_buf = NULL;
		g_staged_cgame_len = 0;
	}
}

static void FreeStagedUIDll( void ) {
	if ( g_staged_ui_buf ) {
		free( g_staged_ui_buf );
		g_staged_ui_buf = NULL;
		g_staged_ui_len = 0;
	}
}

struct NewModCallGuard {
	int saved_cg_depth;
	int saved_ui_depth;

	NewModCallGuard()
		: saved_cg_depth( nm_recomp_get_depth() ),
		  saved_ui_depth( nm_ui_recomp_get_depth() )
	{
		if ( g_call_nesting == 0 ) {
			const char *prev = SDL_GetHint( SDL_HINT_EMSCRIPTEN_ASYNCIFY );
			g_saved_asyncify_hint_valid = ( prev != NULL );
			if ( prev ) {
				Q_strncpyz( g_saved_asyncify_hint, prev, sizeof( g_saved_asyncify_hint ) );
			} else {
				g_saved_asyncify_hint[0] = '\0';
			}
			/* Prevent SDL_GL_SwapWindow (called via CG_UPDATESCREEN / UI_UPDATESCREEN)
			 * from triggering emscripten_sleep(0) while uninstrumented nm_recomp_* /
			 * nm_ui_recomp_* frames are on the Wasm call stack. */
			SDL_SetHint( SDL_HINT_EMSCRIPTEN_ASYNCIFY, "0" );
		}
		++g_call_nesting;
	}

	~NewModCallGuard() {
		/* Unwind both recompiler context stacks cleanly if Com_Error(ERR_DROP) threw */
		nm_recomp_unwind_to( saved_cg_depth );
		nm_ui_recomp_unwind_to( saved_ui_depth );
		--g_call_nesting;
		if ( g_call_nesting == 0 ) {
			if ( g_saved_asyncify_hint_valid ) {
				SDL_SetHint( SDL_HINT_EMSCRIPTEN_ASYNCIFY, g_saved_asyncify_hint );
			} else {
				SDL_SetHint( SDL_HINT_EMSCRIPTEN_ASYNCIFY, "0" );
			}
		}
	}
};

struct UiExportGuard {
	bool prev;
	UiExportGuard() : prev( g_uiexport_active ) { g_uiexport_active = true; }
	~UiExportGuard() { g_uiexport_active = prev; }
};

static inline void *nm_vma( const int32_t *args, int idx ) {
	return VM_ArgPtr( (intptr_t)args[idx] );
}

static const char *NewMod_ClientTypeName( int32_t clientType ) {
	switch ( clientType ) {
	case 0: return "jamp2003";
	case 1: return "jamp";
	case 2: return "jaMME";
	case 3: return "NewJK";
	case 4: return "OpenJK";
	default: return "unknown";
	}
}

static int32_t NewMod_ReadCGameClientType( const ShimRuntime *rt ) {
	if ( !rt || rt->image_base == 0 ||
	     rt->image_size < NEWMOD_CGAME_CLIENTTYPE_RVA + sizeof( int32_t ) ) {
		return -1;
	}
	int32_t clientType = -1;
	uint32_t va = rt->image_base + NEWMOD_CGAME_CLIENTTYPE_RVA;
	memcpy( &clientType, (const void *)(uintptr_t)va, sizeof( clientType ) );
	return clientType;
}

static inline bool NewMod_ReadGuestI32( const ShimRuntime *rt, uint32_t rva, int32_t *out ) {
	if ( !rt || !out || rt->image_base == 0 || rva > rt->image_size ||
	     rt->image_size - rva < sizeof( int32_t ) ) {
		return false;
	}
	uint32_t va = rt->image_base + rva;
	memcpy( out, (const void *)(uintptr_t)va, sizeof( int32_t ) );
	return true;
}

static inline void NewMod_WriteGuestI32( const ShimRuntime *rt, uint32_t rva, int32_t val ) {
	if ( !rt || rt->image_base == 0 || rva > rt->image_size ||
	     rt->image_size - rva < sizeof( int32_t ) ) {
		return;
	}
	uint32_t va = rt->image_base + rva;
	memcpy( (void *)(uintptr_t)va, &val, sizeof( int32_t ) );
}

static inline void NewMod_WriteGuestF32( const ShimRuntime *rt, uint32_t rva, float val ) {
	if ( !rt || rt->image_base == 0 || rva > rt->image_size ||
	     rt->image_size - rva < sizeof( float ) ) {
		return;
	}
	uint32_t va = rt->image_base + rva;
	memcpy( (void *)(uintptr_t)va, &val, sizeof( float ) );
}

static void NewMod_SyncCGameViewport( int width, int height ) {
	if ( !g_cgame_rt || g_cgame_rt->exited || width <= 0 || height <= 0 ) {
		return;
	}
	int32_t curW = 0, curH = 0;
	if ( !NewMod_ReadGuestI32( g_cgame_rt, NEWMOD_CGAME_GLCONFIG_VIDWIDTH_RVA, &curW ) ||
	     !NewMod_ReadGuestI32( g_cgame_rt, NEWMOD_CGAME_GLCONFIG_VIDHEIGHT_RVA, &curH ) ) {
		return;
	}
	/* Skip before CG_Init has populated cgs.glconfig, and no-op when already in sync. */
	if ( curW <= 0 || curH <= 0 || ( curW == width && curH == height ) ) {
		return;
	}

	const float screenXScale   = (float)( (double)width / 640.0 );
	const float screenYScale   = (float)( (double)height / 480.0 );
	/* Unclamped to match CG_Init (0x2e718..0x2e73f): compensates 640x480 virtual
	 * stretching in both widescreen (<1) and mobile portrait (>1, e.g. 2.885f at 390x844). */
	const float widthRatioCoef = (float)( (int64_t)width > 0
		? ( (double)( (int64_t)height * 640 ) / (double)( (int64_t)width * 480 ) )
		: 1.0 );

	NewMod_WriteGuestI32( g_cgame_rt, NEWMOD_CGAME_GLCONFIG_VIDWIDTH_RVA,  (int32_t)width );
	NewMod_WriteGuestI32( g_cgame_rt, NEWMOD_CGAME_GLCONFIG_VIDHEIGHT_RVA, (int32_t)height );
	NewMod_WriteGuestF32( g_cgame_rt, NEWMOD_CGAME_SCREENXSCALE_RVA,       screenXScale );
	NewMod_WriteGuestF32( g_cgame_rt, NEWMOD_CGAME_SCREENYSCALE_RVA,       screenYScale );
	NewMod_WriteGuestF32( g_cgame_rt, NEWMOD_CGAME_WIDTHRATIOCOEF_RVA,     widthRatioCoef );

	/* Invalidate all 4 lazy-cached ratio globals (each re-queries when == 0.0f). */
	for ( size_t i = 0; i < sizeof( NEWMOD_CGAME_LAZY_RATIO_RVAS ) / sizeof( NEWMOD_CGAME_LAZY_RATIO_RVAS[0] ); ++i ) {
		NewMod_WriteGuestF32( g_cgame_rt, NEWMOD_CGAME_LAZY_RATIO_RVAS[i], 0.0f );
	}

	/* Resync cg_ultrawideCenteredHUD derived X offset (82 iff enabled && ratio <= 0.6). */
	int32_t uwHudInt = 0;
	if ( NewMod_ReadGuestI32( g_cgame_rt, NEWMOD_CGAME_UW_HUD_CVAR_INT_RVA, &uwHudInt ) ) {
		const int32_t uwOffset = ( uwHudInt != 0 && (double)widthRatioCoef <= 0.6 ) ? 82 : 0;
		NewMod_WriteGuestI32( g_cgame_rt, NEWMOD_CGAME_UW_HUD_OFFSET_RVA, uwOffset );
	}
}

static void NewMod_SyncUIViewport( int width, int height ) {
	if ( !g_ui_rt || g_ui_rt->exited || width <= 0 || height <= 0 ) {
		return;
	}
	int32_t curW = 0, curH = 0;
	if ( !NewMod_ReadGuestI32( g_ui_rt, NEWMOD_UI_GLCONFIG_VIDWIDTH_RVA, &curW ) ||
	     !NewMod_ReadGuestI32( g_ui_rt, NEWMOD_UI_GLCONFIG_VIDHEIGHT_RVA, &curH ) ) {
		return;
	}
	/* Skip before UI_Init has populated uiInfo.uiDC.glconfig, and no-op when already in sync. */
	if ( curW <= 0 || curH <= 0 || ( curW == width && curH == height ) ) {
		return;
	}

	const float yscale = (float)( (double)height * ( 1.0 / 480.0 ) );
	const float xscale = (float)( (double)width  * ( 1.0 / 640.0 ) );
	const float bias   = ( (int64_t)width * 480 > (int64_t)height * 640 )
		? (float)( 0.5 * ( (double)width - (double)height * ( 4.0 / 3.0 ) ) )
		: 0.0f;
	const float widthRatioCoef = (float)( (double)( (int64_t)height * 640 ) / (double)( (int64_t)width * 480 ) );

	NewMod_WriteGuestI32( g_ui_rt, NEWMOD_UI_GLCONFIG_VIDWIDTH_RVA,  (int32_t)width );
	NewMod_WriteGuestI32( g_ui_rt, NEWMOD_UI_GLCONFIG_VIDHEIGHT_RVA, (int32_t)height );
	NewMod_WriteGuestF32( g_ui_rt, NEWMOD_UI_YSCALE_RVA,             yscale );
	NewMod_WriteGuestF32( g_ui_rt, NEWMOD_UI_XSCALE_RVA,             xscale );
	NewMod_WriteGuestF32( g_ui_rt, NEWMOD_UI_BIAS_RVA,               bias );
	NewMod_WriteGuestF32( g_ui_rt, NEWMOD_UI_WIDTHRATIOCOEF_RVA,     widthRatioCoef );
}

static bool NewMod_ReadGuestCStr( const ShimRuntime *rt, uint32_t rva, char *dst, size_t dstCap ) {
	if ( !dst || dstCap == 0 ) {
		return false;
	}
	dst[0] = '\0';
	if ( !rt || rt->image_base == 0 || rva >= rt->image_size ) {
		return false;
	}
	const size_t avail = (size_t)( rt->image_size - rva );
	const size_t maxCopy = ( dstCap - 1 < avail ) ? ( dstCap - 1 ) : avail;
	const char *src = (const char *)(uintptr_t)( rt->image_base + rva );
	size_t i = 0;
	for ( ; i < maxCopy && src[i] != '\0'; ++i ) {
		dst[i] = src[i];
	}
	dst[i] = '\0';
	return ( i > 0 );
}

static int32_t NewMod_ReadGuestClock( ShimRuntime *rt ) {
	if ( !rt || rt->exited || rt->image_base == 0 ||
	     NEWMOD_CGAME_CRT_CLOCK_RVA >= rt->image_size ) {
		return 1;
	}
	NewModCallGuard guard;
	int32_t clk = (int32_t)nm_recomp_call_guest_stdcall(
		rt, rt->image_base + NEWMOD_CGAME_CRT_CLOCK_RVA, NULL, 0, NULL );
	return ( clk >= 0 ) ? clk : 1;
}

static bool NewMod_WriteVChatStubFile( const char *path, const char *fileName ) {
	if ( !path || !path[0] || !fileName || !fileName[0] ) {
		return false;
	}
	if ( strstr( path, ".." ) != NULL ) {
		return false;
	}
	/* Ensure parent directories exist (e.g. /persist and /persist/base) */
	char dirBuf[256];
	Q_strncpyz( dirBuf, path, sizeof( dirBuf ) );
	for ( char *p = dirBuf + 1; *p; ++p ) {
		if ( *p == '/' ) {
			*p = '\0';
			mkdir( dirBuf, 0755 );
			*p = '/';
		}
	}
	FILE *fp = fopen( path, "wb" );
	if ( !fp ) {
		return false;
	}
	const int written = fprintf( fp, "OPENJK_WASM_PK3_STUB\n%s.pk3\n", fileName );
	const int closed = fclose( fp );
	return ( written > 0 && closed == 0 );
}

static void NewMod_CancelVChatDownload( void ) {
	if ( g_vchat_dl_js_id > 0 ) {
		nm_js_vchat_cancel( g_vchat_dl_js_id );
	}
	g_vchat_dl_job_va = 0;
	g_vchat_dl_pending_idbfs_flush = false;
	g_vchat_dl_tmp_path[0] = '\0';
	g_vchat_dl_file_name[0] = '\0';
}

static void NewMod_FinishGuestVChatJob(
	ShimRuntime *rt,
	uint32_t jobVa,
	uint32_t dlCtxVa,
	int64_t totalBytes,
	int64_t downloadedBytes,
	bool success )
{
	int32_t nowClk = NewMod_ReadGuestClock( rt );
	int32_t doneClk = ( nowClk != 0 ) ? nowClk : 1;
	if ( success ) {
		int64_t sz = ( totalBytes >= 1 ) ? totalBytes : ( ( downloadedBytes >= 1 ) ? downloadedBytes : 1 );
		shim_w64( rt, dlCtxVa + 0x10u, (uint64_t)sz );
		shim_w64( rt, dlCtxVa + 0x18u, (uint64_t)sz );
		shim_w32( rt, jobVa + 0x30u, 0u ); /* running = 0 */
		shim_w32( rt, jobVa + 0x34u, 0u ); /* retcode = CURLE_OK */
		shim_w32( rt, dlCtxVa + 0x0cu, (uint32_t)doneClk );
	} else {
		shim_w64( rt, dlCtxVa + 0x10u, 0ULL );
		shim_w64( rt, dlCtxVa + 0x18u, 0ULL );
		shim_w32( rt, jobVa + 0x30u, 0u ); /* running = 0 */
		shim_w32( rt, jobVa + 0x34u, 1u ); /* retcode = error */
		shim_w32( rt, dlCtxVa + 0x0cu, (uint32_t)doneClk );
	}
}

static void NewMod_TickVChatDownloadPre( void ) {
	if ( !g_cgame_rt || g_cgame_rt->exited || g_vchat_dl_job_va == 0 ) {
		return;
	}

	int32_t curJobI32 = 0;
	if ( !NewMod_ReadGuestI32( g_cgame_rt, NEWMOD_CGAME_VCHAT_DL_JOBPTR_RVA, &curJobI32 ) ||
	     (uint32_t)curJobI32 != g_vchat_dl_job_va ) {
		NewMod_CancelVChatDownload();
		return;
	}

	if ( !shim_g2h_checked( g_cgame_rt, g_vchat_dl_job_va, 0x38u ) ) {
		NewMod_CancelVChatDownload();
		return;
	}
	uint32_t dlCtxVa = shim_r32( g_cgame_rt, g_vchat_dl_job_va + 0x28u );
	if ( dlCtxVa == 0 || !shim_g2h_checked( g_cgame_rt, dlCtxVa, 0x28u ) ) {
		NewMod_CancelVChatDownload();
		return;
	}

	/* Already completed */
	if ( shim_r32( g_cgame_rt, dlCtxVa + 0x0cu ) != 0 ) {
		return;
	}

	alignas( 8 ) double downloaded = 0.0;
	alignas( 8 ) double total = 0.0;
	char msgBuf[2048];
	msgBuf[0] = '\0';

	int st = nm_js_vchat_poll( g_vchat_dl_js_id, &downloaded, &total, msgBuf, (int)sizeof( msgBuf ) );
	if ( st == 1 ) {
		int64_t dlTotal = ( total > 0.0 ) ? (int64_t)total : 0;
		int64_t dlNow = ( downloaded > 0.0 ) ? (int64_t)downloaded : 0;
		if ( dlTotal > 0 && dlNow > dlTotal ) {
			dlNow = dlTotal;
		}
		shim_w64( g_cgame_rt, dlCtxVa + 0x10u, (uint64_t)dlTotal );
		shim_w64( g_cgame_rt, dlCtxVa + 0x18u, (uint64_t)dlNow );
		return;
	}

	if ( st == 2 ) {
		qboolean regOk = FS_WasmRegisterRemotePk3Line( msgBuf );
		bool stubOk = ( regOk != qfalse ) && NewMod_WriteVChatStubFile( g_vchat_dl_tmp_path, g_vchat_dl_file_name );
		if ( !stubOk ) {
			Com_Printf( S_COLOR_RED "NewMod vchat: failed to register/stage %s.pk3\n", g_vchat_dl_file_name );
		}
		NewMod_FinishGuestVChatJob(
			g_cgame_rt, g_vchat_dl_job_va, dlCtxVa,
			(int64_t)total, (int64_t)downloaded, stubOk );
		nm_js_vchat_cancel( g_vchat_dl_js_id );
		g_vchat_dl_job_va = 0;
		g_vchat_dl_pending_idbfs_flush = stubOk;
		return;
	}

	if ( st == -1 ) {
		Com_Printf( S_COLOR_RED "NewMod vchat: download failed for %s.pk3: %s\n",
		            g_vchat_dl_file_name, msgBuf[0] ? msgBuf : "unavailable" );
		NewMod_FinishGuestVChatJob( g_cgame_rt, g_vchat_dl_job_va, dlCtxVa, 0, 0, false );
		nm_js_vchat_cancel( g_vchat_dl_js_id );
		g_vchat_dl_job_va = 0;
		g_vchat_dl_pending_idbfs_flush = false;
	}
}

static void NewMod_TickVChatDownloadPost( void ) {
	if ( g_vchat_dl_pending_idbfs_flush ) {
		g_vchat_dl_pending_idbfs_flush = false;
		nm_js_schedule_idbfs_flush();
	}

	if ( !g_cgame_rt || g_cgame_rt->exited || g_vchat_dl_job_va != 0 ) {
		return;
	}

	int32_t active = 0;
	int32_t jobI32 = 0;
	if ( !NewMod_ReadGuestI32( g_cgame_rt, NEWMOD_CGAME_VCHAT_DL_ACTIVE_RVA, &active ) ||
	     !NewMod_ReadGuestI32( g_cgame_rt, NEWMOD_CGAME_VCHAT_DL_JOBPTR_RVA, &jobI32 ) ) {
		return;
	}
	uint32_t jobVa = (uint32_t)jobI32;
	if ( active == 0 || jobVa == 0 ) {
		return;
	}

	if ( !shim_g2h_checked( g_cgame_rt, jobVa, 0x38u ) ) {
		return;
	}
	uint32_t dlCtxVa = shim_r32( g_cgame_rt, jobVa + 0x28u );
	if ( dlCtxVa == 0 || !shim_g2h_checked( g_cgame_rt, dlCtxVa, 0x28u ) ) {
		return;
	}
	/* Skip if already marked finished */
	if ( shim_r32( g_cgame_rt, dlCtxVa + 0x0cu ) != 0 ) {
		return;
	}

	char baseUrl[1024];
	char fileName[64];
	char tmpPath[256];
	if ( !NewMod_ReadGuestCStr( g_cgame_rt, NEWMOD_CGAME_VCHAT_DL_BASEURL_RVA, baseUrl, sizeof( baseUrl ) ) ||
	     !NewMod_ReadGuestCStr( g_cgame_rt, NEWMOD_CGAME_VCHAT_DL_FILENAME_RVA, fileName, sizeof( fileName ) ) ||
	     !NewMod_ReadGuestCStr( g_cgame_rt, NEWMOD_CGAME_VCHAT_DL_TMPPATH_RVA, tmpPath, sizeof( tmpPath ) ) ) {
		NewMod_FinishGuestVChatJob( g_cgame_rt, jobVa, dlCtxVa, 0, 0, false );
		return;
	}

	char pk3Name[96];
	size_t fnLen = strlen( fileName );
	if ( fnLen > 4 && !Q_stricmp( fileName + fnLen - 4, ".pk3" ) ) {
		Q_strncpyz( pk3Name, fileName, sizeof( pk3Name ) );
	} else {
		Com_sprintf( pk3Name, sizeof( pk3Name ), "%s.pk3", fileName );
	}

	int32_t nowClk = NewMod_ReadGuestClock( g_cgame_rt );
	int32_t startClk = ( nowClk > 0 ) ? ( nowClk - 1 ) : 0;
	shim_w32( g_cgame_rt, dlCtxVa + 0x08u, (uint32_t)startClk );

	int jobId = ++g_vchat_dl_js_id;
	if ( !nm_js_vchat_start( jobId, pk3Name, baseUrl ) ) {
		Com_Printf( S_COLOR_RED "NewMod vchat: browser download helper unavailable for %s\n", pk3Name );
		NewMod_FinishGuestVChatJob( g_cgame_rt, jobVa, dlCtxVa, 0, 0, false );
		return;
	}

	g_vchat_dl_job_va = jobVa;
	Q_strncpyz( g_vchat_dl_tmp_path, tmpPath, sizeof( g_vchat_dl_tmp_path ) );
	Q_strncpyz( g_vchat_dl_file_name, fileName, sizeof( g_vchat_dl_file_name ) );
}

static void NewMod_ResolveVfsRoot( void ) {
	const char *homepath = Cvar_VariableString( "fs_homepath" );
	const char *gamedir  = Cvar_VariableString( "fs_game" );
	if ( !homepath || !homepath[0] ) homepath = "/persist";
	if ( !gamedir  || !gamedir[0]  ) gamedir  = BASEGAME;
	Com_sprintf( g_vfs_root, sizeof( g_vfs_root ), "%s/%s", homepath, gamedir );
	mkdir( homepath, 0755 );
	mkdir( g_vfs_root, 0755 );
}

static qboolean NewMod_CheckSafeVersionCvar( const char *dllName ) {
	const char *verStr = Cvar_VariableString( "version" );
	if ( verStr && strstr( verStr, "jamp" ) && strstr( verStr, "2003" ) ) {
		Com_Printf( S_COLOR_RED "NewMod: unsafe version cvar '%s' would activate jamp.exe 2003 pokes in %s; aborting\n",
		            verStr, dllName );
		return qfalse;
	}
	return qtrue;
}

static qboolean LoadAndVerifyNewModDll(
	const char *dllName,
	const char *expectedSha256,
	const char *fallbackLabel,
	uint8_t **outBuf,
	size_t *outLen,
	qboolean verbose )
{
	*outBuf = NULL;
	*outLen = 0;

	void *rawBuf = NULL;
	long rawLen = FS_ReadFile( dllName, &rawBuf );
	if ( rawLen <= 0 || !rawBuf ) {
		if ( verbose ) {
			Com_Printf( S_COLOR_YELLOW "NewMod: %s not found in active PK3s\n", dllName );
		}
		return qfalse;
	}

	char gotHex[65];
	sha256_hex( (const uint8_t *)rawBuf, (size_t)rawLen, gotHex );
	if ( strcmp( gotHex, expectedSha256 ) != 0 ) {
		Com_Printf( S_COLOR_YELLOW "NewMod: %s SHA256 mismatch (got %s, expected NewMod 1.12.4 %s); using %s\n",
		            dllName, gotHex, expectedSha256, fallbackLabel );
		FS_FreeFile( rawBuf );
		return qfalse;
	}

	uint8_t *copy = (uint8_t *)malloc( (size_t)rawLen );
	if ( !copy ) {
		FS_FreeFile( rawBuf );
		Com_Printf( S_COLOR_RED "NewMod: out of memory copying %s (%ld bytes)\n", dllName, rawLen );
		return qfalse;
	}
	memcpy( copy, rawBuf, (size_t)rawLen );
	/* Release Hunk_AllocateTempMemory immediately to preserve LIFO hunk discipline */
	FS_FreeFile( rawBuf );

	*outBuf = copy;
	*outLen = (size_t)rawLen;
	return qtrue;
}

static int32_t NewMod_ForwardToEngineSyscalls(
	intptr_t ( *engine_syscalls )( intptr_t * ),
	const int32_t *args,
	int nargs )
{
	if ( !engine_syscalls ) {
		return 0;
	}
	intptr_t call_args[16];
	int count = ( nargs < 16 ) ? nargs : 16;
	for ( int i = 0; i < count; ++i ) {
		call_args[i] = (intptr_t)args[i];
	}
	for ( int i = count; i < 16; ++i ) {
		call_args[i] = 0;
	}
	return (int32_t)engine_syscalls( call_args );
}

/* =========================================================================
 * Bidirectional Cross-DLL External Dispatch (cgamex86.dll <-> uix86.dll)
 *
 * Keeps NewJK's `currentVM` UNCHANGED during direct cross-DLL calls, matching
 * native x86 NewJK's VM_DllSyscall -> currentVM->legacy.syscall semantics.
 * ========================================================================= */
static int newmod_external_dispatch(
	ShimRuntime *caller_rt,
	uint32_t target_va,
	const uint32_t *args,
	int nargs,
	uint32_t *eax_out,
	void * /*userdata*/ )
{
	if ( !eax_out ) {
		return 0;
	}

	int32_t a[13];
	for ( int i = 0; i < 13; ++i ) {
		a[i] = ( args && i < nargs ) ? (int32_t)args[i] : 0;
	}

	/* Route cgame -> ui */
	if ( caller_rt == g_cgame_rt ) {
		if ( g_ui_rt && !g_ui_rt->exited && shim_is_in_image( g_ui_rt, target_va ) ) {
			++g_cross_dll_cg_to_ui;
			NewModCallGuard guard;
			if ( target_va == g_ui_rt->vm_main_va ) {
				*eax_out = (uint32_t)nm_ui_recomp_call_vmmain(
					g_ui_rt,
					a[0], a[1], a[2], a[3], a[4], a[5], a[6],
					a[7], a[8], a[9], a[10], a[11], a[12]
				);
			} else {
				*eax_out = nm_ui_recomp_call_guest_stdcall( g_ui_rt, target_va, args, nargs, NULL );
			}
			return 1;
		}
		if ( g_last_ui_size > 0 && target_va >= g_last_ui_base &&
		     ( target_va - g_last_ui_base ) < g_last_ui_size ) {
			/* uix86.dll already unloaded during vid_restart/shutdown */
			*eax_out = 0;
			return 1;
		}
		return 0;
	}

	/* Route ui -> cgame */
	if ( caller_rt == g_ui_rt ) {
		if ( g_cgame_rt && !g_cgame_rt->exited && shim_is_in_image( g_cgame_rt, target_va ) ) {
			++g_cross_dll_ui_to_cg;
			NewModCallGuard guard;
			if ( target_va == g_cgame_rt->vm_main_va ) {
				*eax_out = (uint32_t)nm_recomp_call_vmmain(
					g_cgame_rt,
					a[0], a[1], a[2], a[3], a[4], a[5], a[6],
					a[7], a[8], a[9], a[10], a[11], a[12]
				);
			} else {
				*eax_out = nm_recomp_call_guest_stdcall( g_cgame_rt, target_va, args, nargs, NULL );
			}
			return 1;
		}
		if ( g_last_cgame_size > 0 && target_va >= g_last_cgame_base &&
		     ( target_va - g_last_cgame_base ) < g_last_cgame_size ) {
			/* cgamex86.dll already unloaded during disconnect/shutdown */
			*eax_out = 0;
			return 1;
		}
		return 0;
	}

	return 0;
}

/* =========================================================================
 * Zero-Copy JKA / NewJK Syscall Bridge (guest x86 -> CL_{Cgame,UI}SystemCalls)
 *
 * CRITICAL:
 * 1. Both cgamex86.dll (IPC 1501..1506) and uix86.dll (IPC 1501..1509) switch
 *    their emitted trap IDs to match the active outermost engine VM
 *    (`currentVM->slot`). Routing by `currentVM->slot` matches native NewJK's
 *    `VM_DllSyscall -> currentVM->legacy.syscall` 1:1.
 * 2. NewJK natively implements ALL extended cgame traps (5000..5034:
 *    CG_CVAR_FLAGS, CG_R_FONT_DRAWSTRING_FLOAT, CG_R_FONT_STRLENPIXELS_FLOAT,
 *    CG_S_SOUNDLENGTH, CG_SETWINDOWTITLE, CG_KEYCATCHLOCK, etc.) and ALL
 *    extended UI traps (5001..5011) directly in CL_CgameSystemCalls /
 *    CL_UISystemCalls. We forward them straight through without hijacking!
 * ========================================================================= */
static int32_t newmod_openjk_syscall_bridge( ShimRuntime *rt, const int32_t *args, int nargs, void *userdata ) {
	if ( !args || nargs <= 0 ) {
		return 0;
	}

	const int32_t trap = args[0];

	vmSlots_t activeSlot = ( rt == g_ui_rt ) ? VM_UI : VM_CGAME;
	if ( currentVM && currentVM->isLegacy &&
	     ( currentVM->slot == VM_CGAME || currentVM->slot == VM_UI ) ) {
		activeSlot = currentVM->slot;
	}

	if ( activeSlot == VM_CGAME ) {
		/* Serve synthetic argv={"uiexport", "<hex ui_vmMain>"} cleanly during Option A
		 * fallback handshake without clobbering NewJK's Cmd_TokenizeString buffer. */
		if ( g_uiexport_active ) {
			if ( trap == CG_ARGC ) {
				return 2;
			}
			if ( trap == CG_ARGV ) {
				const char *val = "";
				if ( args[1] == 0 ) val = "uiexport";
				else if ( args[1] == 1 ) val = g_uiexport_ptr_hex;
				char *buf = (char *)nm_vma( args, 2 );
				if ( buf && args[3] > 0 ) {
					Q_strncpyz( buf, val, args[3] );
				}
				return 0;
			}
			if ( trap == CG_ARGS ) {
				char *buf = (char *)nm_vma( args, 1 );
				if ( buf && args[2] > 0 ) {
					Q_strncpyz( buf, g_uiexport_ptr_hex, args[2] );
				}
				return 0;
			}
		}

		/* 1. NewMod mandatory uix86.dll handshake (CG_OPENUIMENU(1337)):
		 *    - Option B (live uix86.dll active): forward natively to NewJK's
		 *      CL_OpenUIMenu(1337) -> UIVM_SetActiveMenu(1337) -> real uiexport!
		 *    - Option A fallback (uix86.dll absent/disabled): synthetic uiexport. */
		if ( trap == CG_OPENUIMENU && nargs >= 2 && args[1] == 1337 ) {
			if ( g_ui_rt && !g_ui_rt->exited && cls.uiStarted ) {
				intptr_t ( *cg_sys )( intptr_t * ) = g_cgame_engine_syscalls
					? g_cgame_engine_syscalls
					: (intptr_t ( * )( intptr_t * ))userdata;
				int32_t ret = NewMod_ForwardToEngineSyscalls( cg_sys, args, nargs );
				Com_Printf( "NewMod: real cross-DLL uiexport handshake complete (ui_vmMain=0x%08X, cg_vmMain=0x%08X, cg->ui=%llu, ui->cg=%llu)\n",
				            g_ui_rt->vm_main_va,
				            g_cgame_rt ? g_cgame_rt->vm_main_va : 0u,
				            (unsigned long long)g_cross_dll_cg_to_ui,
				            (unsigned long long)g_cross_dll_ui_to_cg );
				return ret;
			}

			ShimRuntime *cgRt = g_cgame_rt ? g_cgame_rt : rt;
			Com_sprintf( g_uiexport_ptr_hex, sizeof( g_uiexport_ptr_hex ), "%08X", cgRt->ui_vmmain_thunk_va );
			{
				UiExportGuard hsGuard;
				NewModCallGuard callGuard;
				nm_recomp_call_vmmain( cgRt, CG_CONSOLE_COMMAND, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 );
			}
			Com_Printf( "NewMod: Option-A fallback uiexport handshake complete (ui_vmMain=0x%08X, registered cg_vmMain=0x%08X)\n",
			            cgRt->ui_vmmain_thunk_va, cgRt->ui_registered_cg_vmmain );
			return 0;
		}

		/* 2. Zero-copy direct forward into NewJK's native CL_CgameSystemCalls
		 *    (including all NewJK 5000..5034 extended traps). */
		intptr_t ( *cg_sys )( intptr_t * ) = ( currentVM && currentVM->isLegacy && currentVM->slot == VM_CGAME && currentVM->legacy.syscall )
			? currentVM->legacy.syscall
			: ( g_cgame_engine_syscalls ? g_cgame_engine_syscalls : (intptr_t ( * )( intptr_t * ))userdata );
		return NewMod_ForwardToEngineSyscalls( cg_sys, args, nargs );
	}

	/* VM_UI path: zero-copy direct forward into NewJK's native CL_UISystemCalls
	 * (including all NewJK 5001..5011 extended UI traps). */
	intptr_t ( *ui_sys )( intptr_t * ) = ( currentVM && currentVM->isLegacy && currentVM->slot == VM_UI && currentVM->legacy.syscall )
		? currentVM->legacy.syscall
		: ( g_ui_engine_syscalls ? g_ui_engine_syscalls : (intptr_t ( * )( intptr_t * ))userdata );
	return NewMod_ForwardToEngineSyscalls( ui_sys, args, nargs );
}

/* =========================================================================
 * Legacy VMMainProc Trampolines (NewJK VM_Call -> Recompiler vmMain)
 * ========================================================================= */
static intptr_t QDECL NewMod_CGameVMMainTrampoline(
	int callnum,
	intptr_t arg0, intptr_t arg1, intptr_t arg2, intptr_t arg3,
	intptr_t arg4, intptr_t arg5, intptr_t arg6, intptr_t arg7,
	intptr_t arg8, intptr_t arg9, intptr_t arg10, intptr_t arg11 )
{
	if ( !g_cgame_rt || g_cgame_rt->exited ) {
		return 0;
	}

	if ( callnum == CG_DRAW_ACTIVE_FRAME ) {
		if ( cls.glconfig.vidWidth > 0 && cls.glconfig.vidHeight > 0 ) {
			NewMod_SyncCGameViewport( cls.glconfig.vidWidth, cls.glconfig.vidHeight );
		}
		NewMod_TickVChatDownloadPre();
	}

	int32_t res = 0;
	{
		NewModCallGuard guard;
		res = nm_recomp_call_vmmain(
			g_cgame_rt,
			(int32_t)callnum,
			(int32_t)arg0, (int32_t)arg1, (int32_t)arg2, (int32_t)arg3,
			(int32_t)arg4, (int32_t)arg5, (int32_t)arg6, (int32_t)arg7,
			(int32_t)arg8, (int32_t)arg9, (int32_t)arg10, (int32_t)arg11
		);
	}

	uint32_t abort_va = 0;
	int abort_code = nm_recomp_get_last_abort( &abort_va );
	if ( abort_code != 0 && ( abort_code != g_last_logged_cg_abort || abort_va != g_last_logged_cg_abort_va ) ) {
		g_last_logged_cg_abort = abort_code;
		g_last_logged_cg_abort_va = abort_va;
		Com_Printf( S_COLOR_RED "NewMod: cgame recompiler abort=%d at va=0x%08X during vmMain(%d)\n",
		            abort_code, abort_va, callnum );
	}

	if ( g_cgame_rt && g_cgame_rt->exited ) {
		uint32_t code = g_cgame_rt->exit_code;
		Com_Printf( S_COLOR_RED "NewMod: cgamex86.dll called ExitProcess(%u) during vmMain(%d)\n",
		            code, callnum );
		Com_Error( ERR_DROP, "NewMod cgamex86.dll exited (%u)", code );
	}

	if ( callnum == CG_DRAW_ACTIVE_FRAME && g_cgame_rt && !g_cgame_rt->exited ) {
		NewMod_TickVChatDownloadPost();
	}

	return (intptr_t)res;
}

static intptr_t QDECL NewMod_UIVMMainTrampoline(
	int callnum,
	intptr_t arg0, intptr_t arg1, intptr_t arg2, intptr_t arg3,
	intptr_t arg4, intptr_t arg5, intptr_t arg6, intptr_t arg7,
	intptr_t arg8, intptr_t arg9, intptr_t arg10, intptr_t arg11 )
{
	if ( !g_ui_rt || g_ui_rt->exited ) {
		return 0;
	}

	if ( ( callnum == UI_REFRESH || callnum == UI_MOUSE_EVENT || callnum == UI_DRAW_CONNECT_SCREEN ) &&
	     cls.glconfig.vidWidth > 0 && cls.glconfig.vidHeight > 0 ) {
		NewMod_SyncUIViewport( cls.glconfig.vidWidth, cls.glconfig.vidHeight );
	}

	NewModCallGuard guard;
	int32_t res = nm_ui_recomp_call_vmmain(
		g_ui_rt,
		(int32_t)callnum,
		(int32_t)arg0, (int32_t)arg1, (int32_t)arg2, (int32_t)arg3,
		(int32_t)arg4, (int32_t)arg5, (int32_t)arg6, (int32_t)arg7,
		(int32_t)arg8, (int32_t)arg9, (int32_t)arg10, (int32_t)arg11
	);

	uint32_t abort_va = 0;
	int abort_code = nm_ui_recomp_get_last_abort( &abort_va );
	if ( abort_code != 0 && ( abort_code != g_last_logged_ui_abort || abort_va != g_last_logged_ui_abort_va ) ) {
		g_last_logged_ui_abort = abort_code;
		g_last_logged_ui_abort_va = abort_va;
		Com_Printf( S_COLOR_RED "NewMod: ui recompiler abort=%d at va=0x%08X during vmMain(%d)\n",
		            abort_code, abort_va, callnum );
	}

	if ( g_ui_rt && g_ui_rt->exited ) {
		uint32_t code = g_ui_rt->exit_code;
		Com_Printf( S_COLOR_RED "NewMod: uix86.dll called ExitProcess(%u) during vmMain(%d)\n",
		            code, callnum );
		Com_Error( ERR_DROP, "NewMod uix86.dll exited (%u)", code );
	}

	return (intptr_t)res;
}

static void NewMod_Stats_f( void ) {
	uint64_t cg_fb_calls = 0, cg_fb_insns = 0;
	uint64_t ui_fb_calls = 0, ui_fb_insns = 0;
	nm_recomp_get_stats( &cg_fb_calls, &cg_fb_insns );
	nm_ui_recomp_get_stats( &ui_fb_calls, &ui_fb_insns );

	if ( !g_cgame_rt ) {
		Com_Printf( "NewMod cgame: inactive (vm_newmod=%d, fallback_calls=%llu fallback_insns=%llu)\n",
		            vm_newmod ? vm_newmod->integer : -1,
		            (unsigned long long)cg_fb_calls,
		            (unsigned long long)cg_fb_insns );
	} else {
		int32_t clientType = NewMod_ReadCGameClientType( g_cgame_rt );
		Com_Printf( "NewMod cgame: ACTIVE v1.12.4 clientType=%d (%s) image_base=0x%08X vmMain=0x%08X vfs_root=%s fallback_calls=%llu fallback_insns=%llu\n",
		            clientType,
		            NewMod_ClientTypeName( clientType ),
		            g_cgame_rt->image_base,
		            g_cgame_rt->vm_main_va,
		            g_vfs_root,
		            (unsigned long long)cg_fb_calls,
		            (unsigned long long)cg_fb_insns );
	}

	if ( !g_ui_rt ) {
		Com_Printf( "NewMod ui: inactive (vm_newmod_ui=%d, fallback_calls=%llu fallback_insns=%llu)\n",
		            vm_newmod_ui ? vm_newmod_ui->integer : -1,
		            (unsigned long long)ui_fb_calls,
		            (unsigned long long)ui_fb_insns );
	} else {
		Com_Printf( "NewMod ui: ACTIVE v1.12.4 image_base=0x%08X vmMain=0x%08X fallback_calls=%llu fallback_insns=%llu cross_dll(cg->ui=%llu, ui->cg=%llu)\n",
		            g_ui_rt->image_base,
		            g_ui_rt->vm_main_va,
		            (unsigned long long)ui_fb_calls,
		            (unsigned long long)ui_fb_insns,
		            (unsigned long long)g_cross_dll_cg_to_ui,
		            (unsigned long long)g_cross_dll_ui_to_cg );
	}

	int cgameHz = 0, renderHz = 0, simHz = 0;
	uint64_t skipTicks = 0, renderTicks = 0;
	double avgSkipUs = 0.0;
	CL_WasmGetCGameStats( &cgameHz, &renderHz, &simHz, &skipTicks, &renderTicks, &avgSkipUs );
	Com_Printf( "NewMod perf: cgameHz=%d renderHz=%d simHz=%d cgameSkipTicks=%llu cgameRenderTicks=%llu avgSkipCgameUs=%.1f\n",
	            cgameHz, renderHz, simHz,
	            (unsigned long long)skipTicks,
	            (unsigned long long)renderTicks,
	            avgSkipUs );
}

} // anonymous namespace

/* =========================================================================
 * Public Engine Entrypoints (called by codemp/qcommon/vm.cpp & cl_cgame.cpp)
 * ========================================================================= */

void NewMod_InitCvars( void ) {
	vm_newmod    = Cvar_Get( "vm_newmod",    "2", 0 );
	vm_newmod_ui = Cvar_Get( "vm_newmod_ui", "1", 0 );
	Cmd_AddCommand( "newmod_stats", NewMod_Stats_f );
}

qboolean NewMod_IsCGameActive( void ) {
	return ( g_cgame_rt && !g_cgame_rt->exited ) ? qtrue : qfalse;
}

qboolean NewMod_IsUIActive( void ) {
	return ( g_ui_rt && !g_ui_rt->exited ) ? qtrue : qfalse;
}

qboolean NewMod_IsAnyLegacyActive( void ) {
	return ( NewMod_IsCGameActive() || NewMod_IsUIActive() ) ? qtrue : qfalse;
}

void NewMod_OnViewportResize( int width, int height ) {
	if ( width <= 0 || height <= 0 ) {
		return;
	}
	NewMod_SyncCGameViewport( width, height );
	NewMod_SyncUIViewport( width, height );
}

qboolean NewMod_ShouldUseLegacyCGame( void ) {
	if ( !vm_newmod ) {
		vm_newmod = Cvar_Get( "vm_newmod", "2", 0 );
	}
	if ( vm_newmod->integer == 0 ) {
		FreeStagedCGameDll();
		return qfalse;
	}

	FreeStagedCGameDll();
	const qboolean verbose = ( vm_newmod->integer == 1 ) ? qtrue : qfalse;
	uint8_t *buf = NULL;
	size_t len = 0;
	if ( !LoadAndVerifyNewModDll( "cgamex86.dll", NEWMOD_CGAME_1124_SHA256,
	                              "NewJK static cgame", &buf, &len, verbose ) ) {
		if ( vm_newmod->integer == 1 ) {
			Com_Printf( S_COLOR_YELLOW "NewMod: vm_newmod=1 requested but verified NewMod 1.12.4 cgamex86.dll unavailable; falling back to NewJK static cgame\n" );
		}
		return qfalse;
	}

	g_staged_cgame_buf = buf;
	g_staged_cgame_len = len;
	return qtrue;
}

qboolean NewMod_ShouldUseLegacyUI( void ) {
	if ( !vm_newmod ) {
		vm_newmod = Cvar_Get( "vm_newmod", "2", 0 );
	}
	if ( !vm_newmod_ui ) {
		vm_newmod_ui = Cvar_Get( "vm_newmod_ui", "1", 0 );
	}
	if ( vm_newmod->integer == 0 || vm_newmod_ui->integer == 0 ) {
		FreeStagedUIDll();
		return qfalse;
	}

	/* If already staged by CL_InitCGame right before CL_InitUI, reuse without re-reading */
	if ( g_staged_ui_buf && g_staged_ui_len > 0 ) {
		return qtrue;
	}

	const qboolean verbose = ( vm_newmod->integer == 1 ) ? qtrue : qfalse;
	uint8_t *buf = NULL;
	size_t len = 0;
	if ( !LoadAndVerifyNewModDll( "uix86.dll", NEWMOD_UI_1124_SHA256,
	                              "NewJK static ui", &buf, &len, verbose ) ) {
		if ( vm_newmod->integer == 1 ) {
			Com_Printf( S_COLOR_YELLOW "NewMod: vm_newmod=1 requested but verified NewMod 1.12.4 uix86.dll unavailable; falling back to NewJK static ui\n" );
		}
		return qfalse;
	}

	g_staged_ui_buf = buf;
	g_staged_ui_len = len;
	return qtrue;
}

void *NewMod_CreateCGameVM( VMMainProc **entryPoint, intptr_t ( *systemCalls )( intptr_t * ) ) {
	if ( !entryPoint || !systemCalls ) {
		return NULL;
	}
	*entryPoint = NULL;

	if ( g_cgame_rt ) {
		NewMod_DestroyCGameVM( g_cgame_rt );
	}

	uint8_t *dllBuf = g_staged_cgame_buf;
	size_t dllLen = g_staged_cgame_len;
	g_staged_cgame_buf = NULL;
	g_staged_cgame_len = 0;

	if ( !dllBuf || dllLen == 0 ) {
		if ( !LoadAndVerifyNewModDll( "cgamex86.dll", NEWMOD_CGAME_1124_SHA256,
		                              "NewJK static cgame", &dllBuf, &dllLen, qtrue ) ) {
			return NULL;
		}
	}

	/* Ensure cg_autodl defaults to 0 (FastDL is handled natively by NewJK Wasm) */
	Cvar_Get( "cg_autodl", "0", 0 );

	if ( !NewMod_CheckSafeVersionCvar( "cgamex86.dll" ) ) {
		free( dllBuf );
		return NULL;
	}

	NewMod_ResolveVfsRoot();

	ShimConfig cfg;
	shim_config_default( &cfg );
	cfg.thunk_base           = NEWMOD_CGAME_THUNK_BASE;
	cfg.module_name          = "cgamex86.dll";
	cfg.deterministic_time   = 0;
	cfg.deterministic_rng    = 0;
	cfg.trace_win32          = 0;
	cfg.trace_win32_stubs    = 1;
	cfg.trace_syscalls       = 0;
	cfg.thread_mode          = SHIM_THREAD_FAKE_HANDLE;
	cfg.vfs_root             = g_vfs_root;
	cfg.jka_syscall_cb       = newmod_openjk_syscall_bridge;
	cfg.jka_syscall_userdata = (void *)systemCalls;
	cfg.guest_call_cb        = nm_recomp_call_guest_stdcall;
	cfg.guest_call_userdata  = NULL;
	cfg.ui_vmmain_cb         = NULL; /* Option A fallback thunk (0xF0000080) */

	ShimRuntime *rt = shim_init_from_memory( dllBuf, dllLen, &cfg );
	free( dllBuf );
	dllBuf = NULL;

	if ( !rt ) {
		Com_Printf( S_COLOR_RED "NewMod: shim_init_from_memory(cgamex86.dll) failed\n" );
		return NULL;
	}

	if ( nm_recomp_init( rt ) != 0 ) {
		Com_Printf( S_COLOR_RED "NewMod: nm_recomp_init failed\n" );
		shim_destroy( rt );
		return NULL;
	}

	g_cgame_rt = rt;
	g_cgame_engine_syscalls = systemCalls;
	g_last_cgame_base = 0;
	g_last_cgame_size = 0;
	g_uiexport_active = false;
	g_last_logged_cg_abort = 0;
	g_last_logged_cg_abort_va = 0;

	nm_recomp_set_external_dispatch( newmod_external_dispatch, NULL );

	int32_t dmRet = 0;
	{
		NewModCallGuard guard;
		dmRet = nm_recomp_call_dllmain( rt, 1 /* DLL_PROCESS_ATTACH */ );
		if ( dmRet != 0 && !rt->exited ) {
			nm_recomp_call_dllentry( rt, rt->syscall_thunk_va );
		}
	}

	if ( dmRet == 0 || rt->exited ) {
		Com_Printf( S_COLOR_RED "NewMod: cgamex86.dll DllMain(ATTACH) failed (ret=%d exited=%d)\n",
		            dmRet, rt->exited );
		nm_recomp_set_external_dispatch( NULL, NULL );
		nm_recomp_shutdown( rt );
		shim_destroy( rt );
		g_cgame_rt = NULL;
		return NULL;
	}

	Com_Printf( "NewMod: loaded cgamex86.dll v1.12.4 (image_base=0x%08X size=0x%X vmMain=0x%08X thunk_base=0x%08X vfs_root=%s)\n",
	            rt->image_base, rt->image_size, rt->vm_main_va, rt->thunk_base, g_vfs_root );

	*entryPoint = NewMod_CGameVMMainTrampoline;
	return (void *)rt;
}

void NewMod_DestroyCGameVM( void *dllHandle ) {
	FreeStagedCGameDll();
	if ( !dllHandle || dllHandle != (void *)g_cgame_rt ) {
		return;
	}

	NewMod_CancelVChatDownload();

	uint64_t fb_calls = 0, fb_insns = 0;
	nm_recomp_get_stats( &fb_calls, &fb_insns );
	Com_Printf( "NewMod: unloading cgamex86.dll (image_base=0x%08X fallback_calls=%llu fallback_insns=%llu)\n",
	            g_cgame_rt->image_base,
	            (unsigned long long)fb_calls,
	            (unsigned long long)fb_insns );

	/* Clear engine pointer into guest PE .data/BSS before freeing the image */
	cl.mSharedMemory = NULL;

	ShimRuntime *rt = g_cgame_rt;
	g_last_cgame_base = rt->image_base;
	g_last_cgame_size = rt->image_size;
	g_cgame_rt = NULL;
	g_uiexport_active = false;

	nm_recomp_set_external_dispatch( NULL, NULL );
	nm_recomp_shutdown( rt );
	shim_destroy( rt );
}

void *NewMod_CreateUIVM( VMMainProc **entryPoint, intptr_t ( *systemCalls )( intptr_t * ) ) {
	if ( !entryPoint || !systemCalls ) {
		return NULL;
	}
	*entryPoint = NULL;

	if ( g_ui_rt ) {
		NewMod_DestroyUIVM( g_ui_rt );
	}

	uint8_t *dllBuf = g_staged_ui_buf;
	size_t dllLen = g_staged_ui_len;
	g_staged_ui_buf = NULL;
	g_staged_ui_len = 0;

	if ( !dllBuf || dllLen == 0 ) {
		if ( !LoadAndVerifyNewModDll( "uix86.dll", NEWMOD_UI_1124_SHA256,
		                              "NewJK static ui", &dllBuf, &dllLen, qtrue ) ) {
			return NULL;
		}
	}

	if ( !NewMod_CheckSafeVersionCvar( "uix86.dll" ) ) {
		free( dllBuf );
		return NULL;
	}

	NewMod_ResolveVfsRoot();

	ShimConfig cfg;
	shim_config_default( &cfg );
	cfg.thunk_base           = NEWMOD_UI_THUNK_BASE;
	cfg.module_name          = "uix86.dll";
	cfg.deterministic_time   = 0;
	cfg.deterministic_rng    = 0;
	cfg.trace_win32          = 0;
	cfg.trace_win32_stubs    = 1;
	cfg.trace_syscalls       = 0;
	cfg.thread_mode          = SHIM_THREAD_FAKE_HANDLE;
	cfg.vfs_root             = g_vfs_root;
	cfg.jka_syscall_cb       = newmod_openjk_syscall_bridge;
	cfg.jka_syscall_userdata = (void *)systemCalls;
	cfg.guest_call_cb        = nm_ui_recomp_call_guest_stdcall;
	cfg.guest_call_userdata  = NULL;
	cfg.ui_vmmain_cb         = NULL;

	ShimRuntime *rt = shim_init_from_memory( dllBuf, dllLen, &cfg );
	free( dllBuf );
	dllBuf = NULL;

	if ( !rt ) {
		Com_Printf( S_COLOR_RED "NewMod: shim_init_from_memory(uix86.dll) failed\n" );
		return NULL;
	}

	if ( nm_ui_recomp_init( rt ) != 0 ) {
		Com_Printf( S_COLOR_RED "NewMod: nm_ui_recomp_init failed\n" );
		shim_destroy( rt );
		return NULL;
	}

	g_ui_rt = rt;
	g_ui_engine_syscalls = systemCalls;
	g_last_ui_base = 0;
	g_last_ui_size = 0;
	g_last_logged_ui_abort = 0;
	g_last_logged_ui_abort_va = 0;

	nm_ui_recomp_set_external_dispatch( newmod_external_dispatch, NULL );

	int32_t dmRet = 0;
	{
		NewModCallGuard guard;
		dmRet = nm_ui_recomp_call_dllmain( rt, 1 /* DLL_PROCESS_ATTACH */ );
		if ( dmRet != 0 && !rt->exited ) {
			nm_ui_recomp_call_dllentry( rt, rt->syscall_thunk_va );
		}
	}

	if ( dmRet == 0 || rt->exited ) {
		Com_Printf( S_COLOR_RED "NewMod: uix86.dll DllMain(ATTACH) failed (ret=%d exited=%d)\n",
		            dmRet, rt->exited );
		nm_ui_recomp_set_external_dispatch( NULL, NULL );
		nm_ui_recomp_shutdown( rt );
		shim_destroy( rt );
		g_ui_rt = NULL;
		return NULL;
	}

	Com_Printf( "NewMod: loaded uix86.dll v1.12.4 (image_base=0x%08X size=0x%X vmMain=0x%08X thunk_base=0x%08X vfs_root=%s)\n",
	            rt->image_base, rt->image_size, rt->vm_main_va, rt->thunk_base, g_vfs_root );

	*entryPoint = NewMod_UIVMMainTrampoline;
	return (void *)rt;
}

void NewMod_DestroyUIVM( void *dllHandle ) {
	FreeStagedUIDll();
	if ( !dllHandle || dllHandle != (void *)g_ui_rt ) {
		return;
	}

	uint64_t fb_calls = 0, fb_insns = 0;
	nm_ui_recomp_get_stats( &fb_calls, &fb_insns );
	Com_Printf( "NewMod: unloading uix86.dll (image_base=0x%08X fallback_calls=%llu fallback_insns=%llu)\n",
	            g_ui_rt->image_base,
	            (unsigned long long)fb_calls,
	            (unsigned long long)fb_insns );

	ShimRuntime *rt = g_ui_rt;
	g_last_ui_base = rt->image_base;
	g_last_ui_size = rt->image_size;
	g_ui_rt = NULL;

	nm_ui_recomp_set_external_dispatch( NULL, NULL );
	nm_ui_recomp_shutdown( rt );
	shim_destroy( rt );
}

#endif /* defined(__EMSCRIPTEN__) && defined(OPENJK_WASM_NEWMOD) */
