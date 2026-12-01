/*
===========================================================================
OpenJK WebAssembly Bridge for Statically Recompiled NewMod cgamex86.dll

Integrates libnewmod_cgame_recomp.a + libnewmod_shim_engine.a into OpenJK's
legacy VM_CreateLegacy(VM_CGAME, CL_CgameSystemCalls) path with zero-copy
wasm32 pointer identity, Option A uiexport handshake, NewJK 5000..5005 traps,
and Asyncify/exception-safe RAII guards.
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
#include "client/newmod_wasm_bridge.h"

#include "shim_runtime.h"
#include "newmod_recomp.h"

#ifndef SDL_HINT_EMSCRIPTEN_ASYNCIFY
#define SDL_HINT_EMSCRIPTEN_ASYNCIFY "SDL_EMSCRIPTEN_ASYNCIFY"
#endif

static_assert( sizeof( intptr_t ) == sizeof( int32_t ),
               "NewMod Wasm bridge requires 32-bit wasm32 pointers" );

/* Expected SHA-256 of NewMod v1.12.4 cgamex86.dll (4,164,096 bytes) */
static const char NEWMOD_1124_SHA256[] =
	"b455e4eabc62268cb7b128a2193cbab6102d1ebd5f3edb05e5f3f1f76e5e6e6b";

/* NewJK v1.12.4 extended cgame traps */
enum {
	NEWJK_CG_CVAR_FLAGS                = 5000,
	NEWJK_CG_R_FONT_DRAWSTRING_FLOAT   = 5001,
	NEWJK_CG_R_FONT_STRLENPIXELS_FLOAT = 5002,
	NEWJK_CG_S_SOUNDLENGTH             = 5003,
	NEWJK_CG_SETWINDOWTITLE            = 5004,
	NEWJK_CG_KEYCATCHLOCK              = 5005
};

/* =========================================================================
 * Self-contained RFC 6234 SHA-256 (for verifying cgamex86.dll in newmod.pk3)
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

static cvar_t      *vm_newmod = NULL;
static ShimRuntime *g_active_rt = NULL;
static char         g_vfs_root[MAX_OSPATH] = "/persist/base";

/* Verified DLL buffer staged between NewMod_ShouldUseLegacyCGame() and NewMod_CreateCGameVM() */
static uint8_t     *g_staged_dll_buf = NULL;
static size_t       g_staged_dll_len = 0;

/* Re-entrant Option A uiexport handshake state */
static bool         g_uiexport_active = false;
static char         g_uiexport_ptr_hex[32] = { 0 };

/* Nesting guard for SDL Asyncify hint + recompiler depth unwind on Com_Error(ERR_DROP) */
static int          g_call_nesting = 0;
static bool         g_saved_asyncify_hint_valid = false;
static char         g_saved_asyncify_hint[16] = { 0 };
static int          g_last_logged_abort = 0;
static uint32_t     g_last_logged_abort_va = 0;

static void FreeStagedDll( void ) {
	if ( g_staged_dll_buf ) {
		free( g_staged_dll_buf );
		g_staged_dll_buf = NULL;
		g_staged_dll_len = 0;
	}
}

struct NewModCallGuard {
	int saved_recomp_depth;

	NewModCallGuard() : saved_recomp_depth( nm_recomp_get_depth() ) {
		if ( g_call_nesting == 0 ) {
			const char *prev = SDL_GetHint( SDL_HINT_EMSCRIPTEN_ASYNCIFY );
			g_saved_asyncify_hint_valid = ( prev != NULL );
			if ( prev ) {
				Q_strncpyz( g_saved_asyncify_hint, prev, sizeof( g_saved_asyncify_hint ) );
			} else {
				g_saved_asyncify_hint[0] = '\0';
			}
			/* Prevent SDL_GL_SwapWindow (called via CG_UPDATESCREEN inside CG_Init)
			 * from triggering emscripten_sleep(0) while uninstrumented nm_recomp_*
			 * frames are on the Wasm call stack. */
			SDL_SetHint( SDL_HINT_EMSCRIPTEN_ASYNCIFY, "0" );
		}
		++g_call_nesting;
	}

	~NewModCallGuard() {
		/* Unwind recompiler context stack cleanly if Com_Error(ERR_DROP) threw */
		nm_recomp_unwind_to( saved_recomp_depth );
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

static qboolean LoadAndVerifyNewModDll( uint8_t **outBuf, size_t *outLen, qboolean verbose ) {
	*outBuf = NULL;
	*outLen = 0;

	void *rawBuf = NULL;
	long rawLen = FS_ReadFile( "cgamex86.dll", &rawBuf );
	if ( rawLen <= 0 || !rawBuf ) {
		if ( verbose ) {
			Com_Printf( S_COLOR_YELLOW "NewMod: cgamex86.dll not found in active PK3s\n" );
		}
		return qfalse;
	}

	char gotHex[65];
	sha256_hex( (const uint8_t *)rawBuf, (size_t)rawLen, gotHex );
	if ( strcmp( gotHex, NEWMOD_1124_SHA256 ) != 0 ) {
		Com_Printf( S_COLOR_YELLOW "NewMod: cgamex86.dll SHA256 mismatch (got %s, expected NewMod 1.12.4 %s); using OpenJK static cgame\n",
		            gotHex, NEWMOD_1124_SHA256 );
		FS_FreeFile( rawBuf );
		return qfalse;
	}

	uint8_t *copy = (uint8_t *)malloc( (size_t)rawLen );
	if ( !copy ) {
		FS_FreeFile( rawBuf );
		Com_Printf( S_COLOR_RED "NewMod: out of memory copying cgamex86.dll (%ld bytes)\n", rawLen );
		return qfalse;
	}
	memcpy( copy, rawBuf, (size_t)rawLen );
	/* Release Hunk_AllocateTempMemory immediately to preserve LIFO hunk discipline */
	FS_FreeFile( rawBuf );

	*outBuf = copy;
	*outLen = (size_t)rawLen;
	return qtrue;
}

/* =========================================================================
 * NewJK v1.12.4 Extended Syscalls (5000..5005)
 * ========================================================================= */
static int32_t NewMod_HandleNewJKSyscall( const int32_t *args ) {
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
		const char *title = (const char *)nm_vma( args, 1 );
		if ( title && title[0] ) {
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

/* =========================================================================
 * Zero-Copy JKA Syscall Bridge (guest x86 -> OpenJK CL_CgameSystemCalls)
 * ========================================================================= */
static int32_t newmod_openjk_syscall_bridge( ShimRuntime *rt, const int32_t *args, int nargs, void *userdata ) {
	if ( !args || nargs <= 0 ) {
		return 0;
	}

	const int32_t trap = args[0];

	/* Serve synthetic argv={"uiexport", "<hex ui_vmMain>"} cleanly during Option A
	 * re-entrant handshake without clobbering OpenJK's global Cmd_TokenizeString buffer. */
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

	/* 1. Intercept NewMod mandatory uix86.dll handshake (CG_OPENUIMENU(1337)) */
	if ( trap == CG_OPENUIMENU && nargs >= 2 && args[1] == 1337 ) {
		Com_sprintf( g_uiexport_ptr_hex, sizeof( g_uiexport_ptr_hex ), "%08X", rt->ui_vmmain_thunk_va );
		{
			UiExportGuard hsGuard;
			NewModCallGuard callGuard;
			nm_recomp_call_vmmain( rt, CG_CONSOLE_COMMAND, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 );
		}
		Com_Printf( "NewMod: uiexport handshake complete (ui_vmMain=0x%08X, registered cg_vmMain=0x%08X)\n",
		            rt->ui_vmmain_thunk_va, rt->ui_registered_cg_vmmain );
		return 0;
	}

	/* 2. Handle NewJK v1.12.4 extended traps 5000..5005 */
	if ( trap >= NEWJK_CG_CVAR_FLAGS && trap <= NEWJK_CG_KEYCATCHLOCK ) {
		return NewMod_HandleNewJKSyscall( args );
	}

	/* 3. Zero-copy direct forward into OpenJK's CL_CgameSystemCalls */
	intptr_t ( *engine_syscalls )( intptr_t * ) = (intptr_t ( * )( intptr_t * ))userdata;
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
 * Legacy VMMainProc Trampoline (OpenJK VM_Call -> nm_recomp_call_vmmain)
 * ========================================================================= */
static intptr_t QDECL NewMod_VMMainTrampoline(
	int callnum,
	intptr_t arg0, intptr_t arg1, intptr_t arg2, intptr_t arg3,
	intptr_t arg4, intptr_t arg5, intptr_t arg6, intptr_t arg7,
	intptr_t arg8, intptr_t arg9, intptr_t arg10, intptr_t arg11 )
{
	if ( !g_active_rt || g_active_rt->exited ) {
		return 0;
	}

	NewModCallGuard guard;
	int32_t res = nm_recomp_call_vmmain(
		g_active_rt,
		(int32_t)callnum,
		(int32_t)arg0, (int32_t)arg1, (int32_t)arg2, (int32_t)arg3,
		(int32_t)arg4, (int32_t)arg5, (int32_t)arg6, (int32_t)arg7,
		(int32_t)arg8, (int32_t)arg9, (int32_t)arg10, (int32_t)arg11
	);

	uint32_t abort_va = 0;
	int abort_code = nm_recomp_get_last_abort( &abort_va );
	if ( abort_code != 0 && ( abort_code != g_last_logged_abort || abort_va != g_last_logged_abort_va ) ) {
		g_last_logged_abort = abort_code;
		g_last_logged_abort_va = abort_va;
		Com_Printf( S_COLOR_RED "NewMod: recompiler abort=%d at va=0x%08X during vmMain(%d)\n",
		            abort_code, abort_va, callnum );
	}

	if ( g_active_rt && g_active_rt->exited ) {
		uint32_t code = g_active_rt->exit_code;
		Com_Printf( S_COLOR_RED "NewMod: cgamex86.dll called ExitProcess(%u) during vmMain(%d)\n",
		            code, callnum );
		Com_Error( ERR_DROP, "NewMod cgamex86.dll exited (%u)", code );
	}

	return (intptr_t)res;
}

static void NewMod_Stats_f( void ) {
	uint64_t fb_calls = 0, fb_insns = 0;
	nm_recomp_get_stats( &fb_calls, &fb_insns );
	if ( !g_active_rt ) {
		Com_Printf( "NewMod: inactive (vm_newmod=%d, cumulative fallback_calls=%llu fallback_insns=%llu)\n",
		            vm_newmod ? vm_newmod->integer : -1,
		            (unsigned long long)fb_calls,
		            (unsigned long long)fb_insns );
		return;
	}
	Com_Printf( "NewMod: ACTIVE v1.12.4 image_base=0x%08X vmMain=0x%08X ui_cg=0x%08X vfs_root=%s fallback_calls=%llu fallback_insns=%llu\n",
	            g_active_rt->image_base,
	            g_active_rt->vm_main_va,
	            g_active_rt->ui_registered_cg_vmmain,
	            g_vfs_root,
	            (unsigned long long)fb_calls,
	            (unsigned long long)fb_insns );
}

} // anonymous namespace

/* =========================================================================
 * Public Engine Entrypoints (called by codemp/qcommon/vm.cpp)
 * ========================================================================= */

void NewMod_InitCvars( void ) {
	vm_newmod = Cvar_Get( "vm_newmod", "2", 0 );
	Cmd_AddCommand( "newmod_stats", NewMod_Stats_f );
}

qboolean NewMod_ShouldUseLegacyCGame( void ) {
	if ( !vm_newmod ) {
		vm_newmod = Cvar_Get( "vm_newmod", "2", 0 );
	}
	if ( vm_newmod->integer == 0 ) {
		FreeStagedDll();
		return qfalse;
	}

	FreeStagedDll();
	const qboolean verbose = ( vm_newmod->integer == 1 ) ? qtrue : qfalse;
	uint8_t *buf = NULL;
	size_t len = 0;
	if ( !LoadAndVerifyNewModDll( &buf, &len, verbose ) ) {
		if ( vm_newmod->integer == 1 ) {
			Com_Printf( S_COLOR_YELLOW "NewMod: vm_newmod=1 requested but verified NewMod 1.12.4 cgamex86.dll unavailable; falling back to OpenJK static cgame\n" );
		}
		return qfalse;
	}

	g_staged_dll_buf = buf;
	g_staged_dll_len = len;
	return qtrue;
}

void *NewMod_CreateCGameVM( VMMainProc **entryPoint, intptr_t ( *systemCalls )( intptr_t * ) ) {
	if ( !entryPoint || !systemCalls ) {
		return NULL;
	}
	*entryPoint = NULL;

	if ( g_active_rt ) {
		NewMod_DestroyCGameVM( g_active_rt );
	}

	uint8_t *dllBuf = g_staged_dll_buf;
	size_t dllLen = g_staged_dll_len;
	g_staged_dll_buf = NULL;
	g_staged_dll_len = 0;

	if ( !dllBuf || dllLen == 0 ) {
		if ( !LoadAndVerifyNewModDll( &dllBuf, &dllLen, qtrue ) ) {
			return NULL;
		}
	}

	/* Ensure cg_autodl defaults to 0 (FastDL is handled natively by OpenJK Wasm) */
	Cvar_Get( "cg_autodl", "0", 0 );

	/* Sanity check: OpenJK's version string must NOT trigger jamp.exe clientType=0 */
	const char *verStr = Cvar_VariableString( "version" );
	if ( verStr && strstr( verStr, "jamp" ) && strstr( verStr, "2003" ) ) {
		Com_Printf( S_COLOR_RED "NewMod: unsafe version cvar '%s' would activate jamp.exe 2003 pokes; aborting\n", verStr );
		free( dllBuf );
		return NULL;
	}

	/* Resolve persistent VFS root for SQLite3 newmoduserdata (<fs_homepath>/<fs_game>) */
	const char *homepath = Cvar_VariableString( "fs_homepath" );
	const char *gamedir  = Cvar_VariableString( "fs_game" );
	if ( !homepath || !homepath[0] ) homepath = "/persist";
	if ( !gamedir  || !gamedir[0]  ) gamedir  = BASEGAME;
	Com_sprintf( g_vfs_root, sizeof( g_vfs_root ), "%s/%s", homepath, gamedir );
	mkdir( homepath, 0755 );
	mkdir( g_vfs_root, 0755 );

	ShimConfig cfg;
	shim_config_default( &cfg );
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
	cfg.ui_vmmain_cb         = NULL; /* Use shim built-in SHIM_THUNK_UI_VMMAIN (0xF0000080) */

	ShimRuntime *rt = shim_init_from_memory( dllBuf, dllLen, &cfg );
	free( dllBuf );
	dllBuf = NULL;

	if ( !rt ) {
		Com_Printf( S_COLOR_RED "NewMod: shim_init_from_memory failed\n" );
		return NULL;
	}

	if ( nm_recomp_init( rt ) != 0 ) {
		Com_Printf( S_COLOR_RED "NewMod: nm_recomp_init failed\n" );
		shim_destroy( rt );
		return NULL;
	}

	g_active_rt = rt;
	g_uiexport_active = false;
	g_last_logged_abort = 0;
	g_last_logged_abort_va = 0;

	int32_t dmRet = 0;
	{
		NewModCallGuard guard;
		dmRet = nm_recomp_call_dllmain( rt, 1 /* DLL_PROCESS_ATTACH */ );
		if ( dmRet != 0 && !rt->exited ) {
			nm_recomp_call_dllentry( rt, rt->syscall_thunk_va );
		}
	}

	if ( dmRet == 0 || rt->exited ) {
		Com_Printf( S_COLOR_RED "NewMod: DllMain(DLL_PROCESS_ATTACH) failed (ret=%d exited=%d)\n",
		            dmRet, rt->exited );
		nm_recomp_shutdown( rt );
		shim_destroy( rt );
		g_active_rt = NULL;
		return NULL;
	}

	Com_Printf( "NewMod: loaded cgamex86.dll v1.12.4 (image_base=0x%08X size=0x%X vmMain=0x%08X vfs_root=%s)\n",
	            rt->image_base, rt->image_size, rt->vm_main_va, g_vfs_root );

	*entryPoint = NewMod_VMMainTrampoline;
	return (void *)rt;
}

void NewMod_DestroyCGameVM( void *dllHandle ) {
	FreeStagedDll();
	if ( !dllHandle || dllHandle != (void *)g_active_rt ) {
		return;
	}

	uint64_t fb_calls = 0, fb_insns = 0;
	nm_recomp_get_stats( &fb_calls, &fb_insns );
	Com_Printf( "NewMod: unloading cgamex86.dll (image_base=0x%08X fallback_calls=%llu fallback_insns=%llu)\n",
	            g_active_rt->image_base,
	            (unsigned long long)fb_calls,
	            (unsigned long long)fb_insns );

	/* Clear engine pointer into guest PE .data/BSS before freeing the image */
	cl.mSharedMemory = NULL;

	ShimRuntime *rt = g_active_rt;
	g_active_rt = NULL;
	g_uiexport_active = false;

	nm_recomp_shutdown( rt );
	shim_destroy( rt );
}

#endif /* defined(__EMSCRIPTEN__) && defined(OPENJK_WASM_NEWMOD) */
