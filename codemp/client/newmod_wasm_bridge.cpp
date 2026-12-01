/*
===========================================================================
OpenJK WebAssembly Bridge for Statically Recompiled NewMod v1.12.4 DLLs
(cgamex86.dll + uix86.dll)

Integrates:
  - libnewmod_cgame_recomp.a  (cgamex86.dll, nm_recomp_*)
  - libnewmod_ui_recomp.a     (uix86.dll,    nm_ui_recomp_*)
  - libnewmod_shim_engine.a   (PE32 loader + Win32 shim, disjoint thunks)

into OpenJK's legacy VM_CreateLegacy(VM_CGAME / VM_UI) paths with:
  - Zero-copy wasm32 pointer identity across OpenJK <-> cgame <-> ui
  - Bidirectional cross-DLL indirect-call dispatch (cgame <-> ui IPC 1500..1509)
  - Native OpenJK currentVM->slot syscall routing (so dual-mode wrappers in
    both DLLs always reach CL_CgameSystemCalls vs CL_UISystemCalls accurately)
  - Option A synthetic uiexport fallback if uix86.dll is absent or disabled
  - NewJK extended traps (5000..5005 cgame, 5001..5011 UI)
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

/* NewJK v1.12.4 extended cgame traps */
enum {
	NEWJK_CG_CVAR_FLAGS                = 5000,
	NEWJK_CG_R_FONT_DRAWSTRING_FLOAT   = 5001,
	NEWJK_CG_R_FONT_STRLENPIXELS_FLOAT = 5002,
	NEWJK_CG_S_SOUNDLENGTH             = 5003,
	NEWJK_CG_SETWINDOWTITLE            = 5004,
	NEWJK_CG_KEYCATCHLOCK              = 5005
};

/* NewJK extended UI traps */
enum {
	NEWJK_UI_R_FONT_DRAWSTRING_FLOAT   = 5001,
	NEWJK_UI_DEMOSCAN_SUBMIT           = 5002,
	NEWJK_UI_DEMOSCAN_POLL             = 5003,
	NEWJK_UI_DEMOSCAN_FETCH            = 5004,
	NEWJK_UI_DEMOSCAN_CONTROL          = 5005,
	NEWJK_UI_SETWINDOWTITLE            = 5006,
	NEWJK_UI_CAPTURE_GETCAPS           = 5007,
	NEWJK_UI_SETRENDERER               = 5008,
	NEWJK_UI_FLASHWINDOW               = 5009,
	NEWJK_UI_R_DRAWSTRETCHRAW          = 5010,
	NEWJK_UI_GET_MONITORS              = 5011
};

/* =========================================================================
 * Self-contained RFC 6234 SHA-256 (for verifying DLLs in newmod.pk3)
 * ========================================================================= */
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
				SDL_SetHint( SDL_HINT_EMSCRIPTEN_ASYNCIFY, "1" );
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

static inline float nm_vmf( const int32_t *args, int idx ) {
	return _vmf( (intptr_t)args[idx] );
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

static void NewMod_SetBrowserTitle( const char *title ) {
	if ( !title || !title[0] ) {
		return;
	}
	char clean[129];
	size_t out = 0;
	for ( size_t i = 0; title[i] && out + 1 < sizeof( clean ); ++i ) {
		unsigned char ch = (unsigned char)title[i];
		if ( ch >= 0x20u && ch != 0x7fu ) {
			clean[out++] = (char)ch;
		}
	}
	clean[out] = '\0';
	if ( out > 0 ) {
		EM_ASM( {
			if ( typeof document !== "undefined" ) {
				document.title = UTF8ToString( $0 );
			}
		}, clean );
	}
}

/* =========================================================================
 * NewJK Extended Syscalls (CGame 5000..5005 and UI 5001..5011)
 * ========================================================================= */
static int32_t NewMod_HandleNewJKCGameSyscall( const int32_t *args ) {
	switch ( args[0] ) {
	case NEWJK_CG_CVAR_FLAGS: {
		const char *name = (const char *)nm_vma( args, 1 );
		return name ? (int32_t)Cvar_Flags( name ) : 0;
	}

	case NEWJK_CG_R_FONT_DRAWSTRING_FLOAT: {
		if ( re && re->Font_DrawString ) {
			re->Font_DrawString(
				(int)floorf( nm_vmf( args, 1 ) + 0.5f ),
				(int)floorf( nm_vmf( args, 2 ) + 0.5f ),
				(const char *)nm_vma( args, 3 ),
				(const float *)nm_vma( args, 4 ),
				(int)args[5],
				(int)args[6],
				nm_vmf( args, 7 )
			);
		}
		return 0;
	}

	case NEWJK_CG_R_FONT_STRLENPIXELS_FLOAT: {
		const char *text = (const char *)nm_vma( args, 1 );
		if ( re && re->ext.Font_StrLenPixels ) {
			return (int32_t)FloatAsInt( re->ext.Font_StrLenPixels( text, (int)args[2], nm_vmf( args, 3 ) ) );
		}
		if ( re && re->Font_StrLenPixels ) {
			return (int32_t)FloatAsInt( (float)re->Font_StrLenPixels( text, (int)args[2], nm_vmf( args, 3 ) ) );
		}
		return 0;
	}

	case NEWJK_CG_S_SOUNDLENGTH: {
		return (int32_t)S_GetSampleLengthInMilliSeconds( (sfxHandle_t)args[1] );
	}

	case NEWJK_CG_SETWINDOWTITLE: {
		NewMod_SetBrowserTitle( (const char *)nm_vma( args, 1 ) );
		return 0;
	}

	case NEWJK_CG_KEYCATCHLOCK: {
		if ( cls.uiStarted && ( Key_GetCatcher() & KEYCATCH_UI ) ) {
			UIVM_SetActiveMenu( UIMENU_NONE );
		}
		if ( Key_GetCatcher() & KEYCATCH_MESSAGE ) {
			Key_SetCatcher( Key_GetCatcher() & ~KEYCATCH_MESSAGE );
			Field_Clear( &chatField );
		}
		return 0;
	}

	default:
		return 0;
	}
}

static int32_t NewMod_HandleNewJKUISyscall( const int32_t *args ) {
	switch ( args[0] ) {
	case NEWJK_UI_R_FONT_DRAWSTRING_FLOAT: {
		if ( re && re->Font_DrawString ) {
			re->Font_DrawString(
				(int)floorf( nm_vmf( args, 1 ) + 0.5f ),
				(int)floorf( nm_vmf( args, 2 ) + 0.5f ),
				(const char *)nm_vma( args, 3 ),
				(const float *)nm_vma( args, 4 ),
				(int)args[5],
				(int)args[6],
				nm_vmf( args, 7 )
			);
		}
		return 0;
	}

	case NEWJK_UI_SETWINDOWTITLE: {
		NewMod_SetBrowserTitle( (const char *)nm_vma( args, 1 ) );
		return 0;
	}

	case NEWJK_UI_R_DRAWSTRETCHRAW: {
		if ( re && re->DrawStretchRaw ) {
			re->DrawStretchRaw(
				(int)args[1], (int)args[2], (int)args[3], (int)args[4],
				(int)args[5], (int)args[6], (const byte *)nm_vma( args, 7 ),
				(int)args[8], (qboolean)args[9]
			);
		}
		return 0;
	}

	case NEWJK_UI_DEMOSCAN_SUBMIT:
	case NEWJK_UI_DEMOSCAN_POLL:
	case NEWJK_UI_DEMOSCAN_FETCH:
	case NEWJK_UI_DEMOSCAN_CONTROL:
	case NEWJK_UI_CAPTURE_GETCAPS:
	case NEWJK_UI_SETRENDERER:
	case NEWJK_UI_FLASHWINDOW:
	case NEWJK_UI_GET_MONITORS:
	default:
		return 0;
	}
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
 * Keeps OpenJK's `currentVM` UNCHANGED during direct cross-DLL calls, matching
 * native x86 OpenJK's VM_DllSyscall -> currentVM->legacy.syscall semantics.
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
 * Zero-Copy JKA Syscall Bridge (guest x86 -> OpenJK CL_{Cgame,UI}SystemCalls)
 *
 * CRITICAL: Both cgamex86.dll (IPC 1501..1506) and uix86.dll (IPC 1501..1509)
 * switch their emitted trap IDs to match the active outermost OpenJK VM
 * (`currentVM->slot`). Routing by `currentVM->slot` matches native OpenJK's
 * `VM_DllSyscall -> currentVM->legacy.syscall` 1:1.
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
		 * fallback handshake without clobbering OpenJK's Cmd_TokenizeString buffer. */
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
		 *    - Option B (live uix86.dll active): forward natively to OpenJK's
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

		/* 2. NewJK v1.12.4 extended cgame traps 5000..5005 */
		if ( trap >= NEWJK_CG_CVAR_FLAGS && trap <= NEWJK_CG_KEYCATCHLOCK ) {
			return NewMod_HandleNewJKCGameSyscall( args );
		}

		/* 3. Zero-copy direct forward into OpenJK's CL_CgameSystemCalls */
		intptr_t ( *cg_sys )( intptr_t * ) = ( currentVM && currentVM->isLegacy && currentVM->slot == VM_CGAME && currentVM->legacy.syscall )
			? currentVM->legacy.syscall
			: ( g_cgame_engine_syscalls ? g_cgame_engine_syscalls : (intptr_t ( * )( intptr_t * ))userdata );
		return NewMod_ForwardToEngineSyscalls( cg_sys, args, nargs );
	}

	/* VM_UI path */
	if ( trap >= NEWJK_UI_R_FONT_DRAWSTRING_FLOAT && trap <= NEWJK_UI_GET_MONITORS ) {
		return NewMod_HandleNewJKUISyscall( args );
	}

	intptr_t ( *ui_sys )( intptr_t * ) = ( currentVM && currentVM->isLegacy && currentVM->slot == VM_UI && currentVM->legacy.syscall )
		? currentVM->legacy.syscall
		: ( g_ui_engine_syscalls ? g_ui_engine_syscalls : (intptr_t ( * )( intptr_t * ))userdata );
	return NewMod_ForwardToEngineSyscalls( ui_sys, args, nargs );
}

/* =========================================================================
 * Legacy VMMainProc Trampolines (OpenJK VM_Call -> Recompiler vmMain)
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

	NewModCallGuard guard;
	int32_t res = nm_recomp_call_vmmain(
		g_cgame_rt,
		(int32_t)callnum,
		(int32_t)arg0, (int32_t)arg1, (int32_t)arg2, (int32_t)arg3,
		(int32_t)arg4, (int32_t)arg5, (int32_t)arg6, (int32_t)arg7,
		(int32_t)arg8, (int32_t)arg9, (int32_t)arg10, (int32_t)arg11
	);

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
		Com_Printf( "NewMod cgame: ACTIVE v1.12.4 image_base=0x%08X vmMain=0x%08X vfs_root=%s fallback_calls=%llu fallback_insns=%llu\n",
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
}

} // anonymous namespace

/* =========================================================================
 * Public Engine Entrypoints (called by codemp/qcommon/vm.cpp & cl_cgame.cpp)
 * ========================================================================= */

void NewMod_InitCvars( void ) {
	vm_newmod    = Cvar_Get( "vm_newmod",    "2", 0 );
	vm_newmod_ui = Cvar_Get( "vm_newmod_ui", "2", 0 );
	Cmd_AddCommand( "newmod_stats", NewMod_Stats_f );
}

qboolean NewMod_IsCGameActive( void ) {
	return ( g_cgame_rt && !g_cgame_rt->exited ) ? qtrue : qfalse;
}

qboolean NewMod_IsUIActive( void ) {
	return ( g_ui_rt && !g_ui_rt->exited ) ? qtrue : qfalse;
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
	                              "OpenJK static cgame", &buf, &len, verbose ) ) {
		if ( vm_newmod->integer == 1 ) {
			Com_Printf( S_COLOR_YELLOW "NewMod: vm_newmod=1 requested but verified NewMod 1.12.4 cgamex86.dll unavailable; falling back to OpenJK static cgame\n" );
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
		vm_newmod_ui = Cvar_Get( "vm_newmod_ui", "2", 0 );
	}
	if ( vm_newmod->integer == 0 || vm_newmod_ui->integer == 0 ) {
		FreeStagedUIDll();
		return qfalse;
	}

	/* If already staged by CL_InitCGame right before CL_InitUI, reuse without re-reading */
	if ( g_staged_ui_buf && g_staged_ui_len > 0 ) {
		return qtrue;
	}

	const qboolean verbose = ( vm_newmod->integer == 1 || vm_newmod_ui->integer == 1 ) ? qtrue : qfalse;
	uint8_t *buf = NULL;
	size_t len = 0;
	if ( !LoadAndVerifyNewModDll( "uix86.dll", NEWMOD_UI_1124_SHA256,
	                              "OpenJK static ui", &buf, &len, verbose ) ) {
		if ( vm_newmod_ui->integer == 1 ) {
			Com_Printf( S_COLOR_YELLOW "NewMod: vm_newmod_ui=1 requested but verified NewMod 1.12.4 uix86.dll unavailable; falling back to OpenJK static ui\n" );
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
		                              "OpenJK static cgame", &dllBuf, &dllLen, qtrue ) ) {
			return NULL;
		}
	}

	/* Ensure cg_autodl defaults to 0 (FastDL is handled natively by OpenJK Wasm) */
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
		                              "OpenJK static ui", &dllBuf, &dllLen, qtrue ) ) {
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
