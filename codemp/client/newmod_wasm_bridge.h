/*
===========================================================================
OpenJK WebAssembly Bridge for Statically Recompiled NewMod cgamex86.dll
===========================================================================
*/
#pragma once

#if defined(__EMSCRIPTEN__) && defined(OPENJK_WASM_NEWMOD)

#include "qcommon/qcommon.h"

void     NewMod_InitCvars( void );
qboolean NewMod_ShouldUseLegacyCGame( void );
void    *NewMod_CreateCGameVM( VMMainProc **entryPoint, intptr_t ( *systemCalls )( intptr_t * ) );
void     NewMod_DestroyCGameVM( void *dllHandle );

#endif /* defined(__EMSCRIPTEN__) && defined(OPENJK_WASM_NEWMOD) */
