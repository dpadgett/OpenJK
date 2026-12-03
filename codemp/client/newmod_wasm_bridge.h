/*
===========================================================================
NewJK WebAssembly Bridge for Statically Recompiled NewMod DLLs
(cgamex86.dll + uix86.dll)
===========================================================================
*/
#pragma once

#if defined(__EMSCRIPTEN__) && defined(OPENJK_WASM_NEWMOD)

#include "qcommon/qcommon.h"

void     NewMod_InitCvars( void );

qboolean NewMod_ShouldUseLegacyCGame( void );
qboolean NewMod_IsCGameActive( void );
void    *NewMod_CreateCGameVM( VMMainProc **entryPoint, intptr_t ( *systemCalls )( intptr_t * ) );
void     NewMod_DestroyCGameVM( void *dllHandle );

qboolean NewMod_ShouldUseLegacyUI( void );
qboolean NewMod_IsUIActive( void );
qboolean NewMod_IsAnyLegacyActive( void );
void    *NewMod_CreateUIVM( VMMainProc **entryPoint, intptr_t ( *systemCalls )( intptr_t * ) );
void     NewMod_DestroyUIVM( void *dllHandle );

void     NewMod_OnViewportResize( int width, int height );

#endif /* defined(__EMSCRIPTEN__) && defined(OPENJK_WASM_NEWMOD) */
