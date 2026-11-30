/*
===========================================================================
Copyright (C) 1999 - 2005, Id Software, Inc.
Copyright (C) 2000 - 2013, Raven Software, Inc.
Copyright (C) 2001 - 2013, Activision, Inc.
Copyright (C) 2013 - 2015, OpenJK contributors

This file is part of the OpenJK source code.

OpenJK is free software; you can redistribute it and/or modify it
under the terms of the GNU General Public License version 2 as
published by the Free Software Foundation.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program; if not, see <http://www.gnu.org/licenses/>.
===========================================================================
*/

// cg_snapshot.c -- things that happen on snapshot transition,
// not necessarily every single rendered frame

#include "cg_local.h"



/*
==================
CG_ResetEntity
==================
*/
static void CG_ResetEntity( centity_t *cent ) {
	// if the previous snapshot this entity was updated in is at least
	// an event window back in time then we can reset the previous event
	if ( cent->snapShotTime < cg.time - EVENT_VALID_MSEC ) {
		cent->previousEvent = 0;
	}

	cent->trailTime = cg.snap->serverTime;

	VectorCopy (cent->currentState.origin, cent->lerpOrigin);
	VectorCopy (cent->currentState.angles, cent->lerpAngles);

	if (cent->currentState.eFlags & EF_G2ANIMATING)
	{ //reset the animation state
		cent->pe.torso.animationNumber = -1;
		cent->pe.legs.animationNumber = -1;
	}

#if 0
	if (cent->isRagging && (cent->currentState.eFlags & EF_DEAD))
	{
		VectorAdd(cent->lerpOrigin, cent->lerpOriginOffset, cent->lerpOrigin);
	}
#endif

	if ( cent->currentState.eType == ET_PLAYER || cent->currentState.eType == ET_NPC ) {
		CG_ResetPlayerEntity( cent );
	}
}

/*
===============
CG_TransitionEntity

cent->nextState is moved to cent->currentState and events are fired
===============
*/
static void CG_TransitionEntity( centity_t *cent ) {
	cent->currentState = cent->nextState;
	cent->currentValid = qtrue;

	// reset if the entity wasn't in the last frame or was teleported
	if ( !cent->interpolate ) {
		CG_ResetEntity( cent );
	}

	// clear the next state.  if will be set by the next CG_SetNextSnap
	cent->interpolate = qfalse;

	// check for events
	CG_CheckEvents( cent );
}


/*
==================
CG_SetInitialSnapshot

This will only happen on the very first snapshot, or
on tourney restarts.  All other times will use
CG_TransitionSnapshot instead.

FIXME: Also called by map_restart?
==================
*/
void CG_SetInitialSnapshot( snapshot_t *snap ) {
	int				i;
	centity_t		*cent;
	entityState_t	*state;

	cg.snap = snap;

	if ((cg_entities[snap->ps.clientNum].ghoul2 == NULL) && trap->G2_HaveWeGhoul2Models(cgs.clientinfo[snap->ps.clientNum].ghoul2Model))
	{
		trap->G2API_DuplicateGhoul2Instance(cgs.clientinfo[snap->ps.clientNum].ghoul2Model, &cg_entities[snap->ps.clientNum].ghoul2);
		CG_CopyG2WeaponInstance(&cg_entities[snap->ps.clientNum], FIRST_WEAPON, cg_entities[snap->ps.clientNum].ghoul2);

		if (trap->G2API_AddBolt(cg_entities[snap->ps.clientNum].ghoul2, 0, "face") == -1)
		{ //check now to see if we have this bone for setting anims and such
			cg_entities[snap->ps.clientNum].noFace = qtrue;
		}
	}
	BG_PlayerStateToEntityState( &snap->ps, &cg_entities[ snap->ps.clientNum ].currentState, qfalse );
	cg_entities[ snap->ps.clientNum ].interpolate = qfalse;
	cg_entities[ snap->ps.clientNum ].currentValid = qtrue;
	CG_ResetEntity( &cg_entities[ snap->ps.clientNum ] );

	// sort out solid entities
	CG_BuildSolidList();

	CG_ExecuteNewServerCommands( snap->serverCommandSequence );

	// set our local weapon selection pointer to
	// what the server has indicated the current weapon is
	CG_Respawn();

	// init force selection to SPEED
	cg.forceSelect = cg.snap->ps.fd.forcePowerSelected = FP_SPEED;
	trap->SetUserCmdValue( cg.weaponSelect, cg.zoomSensitivity, 0.0f, 0.0f, 0.0f, cg.forceSelect, cg.itemSelect, qfalse );
	
	for ( i = 0 ; i < cg.snap->numEntities ; i++ ) {
		state = &cg.snap->entities[ i ];
		cent = &cg_entities[ state->number ];

		memcpy(&cent->currentState, state, sizeof(entityState_t));
		//cent->currentState = *state;
		cent->interpolate = qfalse;
		cent->currentValid = qtrue;

		CG_ResetEntity( cent );

		// check for events
		CG_CheckEvents( cent );
	}
	
	if ( !cg_noAutoDemo.integer && !cg.demoPlayback )
	{
		CG_autoRecord_f( );
		trap->SendConsoleCommand( "fixdemo;" );
	}
}


/*
===================
CG_TransitionSnapshot

The transition point from snap to nextSnap has passed
===================
*/
extern qboolean CG_UsingEWeb(void); //cg_predict.c
static void CG_TransitionSnapshot( void ) {
	centity_t			*cent;
	snapshot_t			*oldFrame;
	int					i;

	if ( !cg.snap ) {
		trap->Error( ERR_DROP, "CG_TransitionSnapshot: NULL cg.snap" );
	}
	if ( !cg.nextSnap ) {
		trap->Error( ERR_DROP, "CG_TransitionSnapshot: NULL cg.nextSnap" );
	}

	// execute any server string commands before transitioning entities
	CG_ExecuteNewServerCommands( cg.nextSnap->serverCommandSequence );

	// if we had a map_restart, set everthing with initial
	if ( !cg.snap ) {
	}

	// clear the currentValid flag for all entities in the existing snapshot
	for ( i = 0 ; i < cg.snap->numEntities ; i++ ) {
		cent = &cg_entities[ cg.snap->entities[ i ].number ];
		cent->currentValid = qfalse;
	}

	// move nextSnap to snap and do the transitions
	oldFrame = cg.snap;
	cg.snap = cg.nextSnap;

	//CG_CheckPlayerG2Weapons(&cg.snap->ps, &cg_entities[cg.snap->ps.clientNum]);
	//CG_CheckPlayerG2Weapons(&cg.snap->ps, &cg.predictedPlayerEntity);
	BG_PlayerStateToEntityState( &cg.snap->ps, &cg_entities[ cg.snap->ps.clientNum ].currentState, qfalse );
	cg_entities[ cg.snap->ps.clientNum ].interpolate = qfalse;

	for ( i = 0 ; i < cg.snap->numEntities ; i++ ) {
		cent = &cg_entities[ cg.snap->entities[ i ].number ];
		CG_TransitionEntity( cent );

		// remember time of snapshot this entity was last updated in
		cent->snapShotTime = cg.snap->serverTime;
	}

	cg.nextSnap = NULL;

	// check for playerstate transition events
	if ( oldFrame ) {
		playerState_t	*ops, *ps;

		ops = &oldFrame->ps;
		ps = &cg.snap->ps;
		// teleporting checks are irrespective of prediction
		if ( ( ps->eFlags ^ ops->eFlags ) & EF_TELEPORT_BIT ) {
			cg.thisFrameTeleport = qtrue;	// will be cleared by prediction code
		}

		// if we are not doing client side movement prediction for any
		// reason, then the client events and view changes will be issued now
		if ( cg.demoPlayback || (cg.snap->ps.pm_flags & PMF_FOLLOW)
			|| cg_noPredict.integer || g_synchronousClients.integer || CG_UsingEWeb() ) {
			CG_TransitionPlayerState( ps, ops );
		}
	}

}


/*
===================
CG_SetNextSnap

A new snapshot has just been read in from the client system.
===================
*/
static void CG_SetNextSnap( snapshot_t *snap ) {
	int					num;
	entityState_t		*es;
	centity_t			*cent;

	cg.nextSnap = snap;

	//CG_CheckPlayerG2Weapons(&cg.snap->ps, &cg_entities[cg.snap->ps.clientNum]);
	//CG_CheckPlayerG2Weapons(&cg.snap->ps, &cg.predictedPlayerEntity);
	BG_PlayerStateToEntityState( &snap->ps, &cg_entities[ snap->ps.clientNum ].nextState, qfalse );
	//cg_entities[ cg.snap->ps.clientNum ].interpolate = qtrue;
	//No longer want to do this, as the cg_entities[clnum] and cg.predictedPlayerEntity are one in the same.

	if (0) {
		Com_Printf("Snapshot transition - delta %d, time %d to %d - missing delta %d, command time %d\n", cg.nextSnap->serverTime - cg.snap->serverTime, cg.snap->serverTime, cg.nextSnap->serverTime,
			cg.nextSnap->serverTime - cg.nextSnap->ps.commandTime, cg.nextSnap->ps.commandTime);
		{
			vec3_t diff;
			float actualVelocity, expectedVelocity;
			VectorSubtract(cg.nextSnap->ps.origin, cg.snap->ps.origin, diff);
			//diff[2] = 0; // only do XYVel
			actualVelocity = VectorLength(diff) * 1000 / (cg.nextSnap->serverTime - cg.snap->serverTime);
			expectedVelocity = VectorLength(cg.snap->ps.velocity);
			Com_Printf("Velocity: %f\nActual velocity: %f\n", expectedVelocity, actualVelocity);
			if (0) /*if (expectedVelocity > 10.0f && abs(actualVelocity - expectedVelocity) > expectedVelocity * 0.5f)*/ {
				// interpolate
				vec3_t delta, newOrigin, newDelta;
				float scale = (cg.nextSnap->serverTime - cg.nextSnap->ps.commandTime) / 1000.0f;
				VectorScale(cg.nextSnap->ps.velocity, scale, delta);
				VectorAdd(cg.nextSnap->ps.origin, delta, newOrigin);
				VectorSubtract(newOrigin, cg.nextSnap->ps.origin, newDelta);
				if (VectorLength(newDelta) < 3 * VectorLength(delta)) {
					// use the interpolation if it's not really far off
					VectorCopy(newOrigin, cg.nextSnap->ps.origin);
				}
			}
		}
	}

	// check for extrapolation errors
	for ( num = 0 ; num < snap->numEntities ; num++ )
	{
		es = &snap->entities[num];
		cent = &cg_entities[ es->number ];

		memcpy(&cent->nextState, es, sizeof(entityState_t));
		//cent->nextState = *es;

		// if this frame is a teleport, or the entity wasn't in the
		// previous frame, don't interpolate
		if ( !cent->currentValid || ( ( cent->currentState.eFlags ^ es->eFlags ) & EF_TELEPORT_BIT )  ) {
			cent->interpolate = qfalse;
		} else {
			cent->interpolate = qtrue;
		}
	}

	// if the next frame is a teleport for the playerstate, we
	// can't interpolate during demos
	if ( cg.snap && ( ( snap->ps.eFlags ^ cg.snap->ps.eFlags ) & EF_TELEPORT_BIT ) ) {
		cg.nextFrameTeleport = qtrue;
	} else {
		cg.nextFrameTeleport = qfalse;
	}

	// if changing follow mode, don't interpolate
	if ( cg.nextSnap->ps.clientNum != cg.snap->ps.clientNum ) {
		cg.nextFrameTeleport = qtrue;
	}

	// if changing server restarts, don't interpolate
	if ( ( cg.nextSnap->snapFlags ^ cg.snap->snapFlags ) & SNAPFLAG_SERVERCOUNT ) {
		cg.nextFrameTeleport = qtrue;
	}

	// sort out solid entities
	CG_BuildSolidList();
}


/*
========================
CG_ReadNextSnapshot

This is the only place new snapshots are requested
This may increment cgs.processedSnapshotNum multiple
times if the client system fails to return a
valid snapshot.
========================
*/
static snapshot_t *CG_ReadNextSnapshot( void ) {
	qboolean	r;
	snapshot_t	*dest;

	if ( cg.latestSnapshotNum > cgs.processedSnapshotNum + 1000 ) {
		trap->Print( "WARNING: CG_ReadNextSnapshot: way out of range, %i > %i\n",
			cg.latestSnapshotNum, cgs.processedSnapshotNum );
	}

	while ( cgs.processedSnapshotNum < cg.latestSnapshotNum ) {
		// decide which of the two slots to load it into
		if ( cg.snap == &cg.activeSnapshots[0] ) {
			dest = &cg.activeSnapshots[1];
		} else {
			dest = &cg.activeSnapshots[0];
		}

		// try to read the snapshot from the client system
		cgs.processedSnapshotNum++;
		r = trap->GetSnapshot( cgs.processedSnapshotNum, dest );

		// FIXME: why would trap->GetSnapshot return a snapshot with the same server time
		if ( cg.snap && r && dest->serverTime == cg.snap->serverTime ) {
			//[BugFix30]
			//According to dumbledore, this situation occurs when you're playing back a demo that was record when
			//the game was running in local mode.  As such, we need to skip those snaps or the demo looks laggy.
			continue;
			//[/BugFix30]
		}

		// if it succeeded, return
		if ( r ) {
			CG_AddLagometerSnapshotInfo( dest );
			return dest;
		}

		// a GetSnapshot will return failure if the snapshot
		// never arrived, or  is so old that its entities
		// have been shoved off the end of the circular
		// buffer in the client system.

		// record as a dropped packet
		CG_AddLagometerSnapshotInfo( NULL );

		// If there are additional snapshots, continue trying to
		// read them.
	}

	// nothing left to read
	return NULL;
}


/*
============
CG_ProcessSnapshots

We are trying to set up a renderable view, so determine
what the simulated time is, and try to get snapshots
both before and after that time if available.

If we don't have a valid cg.snap after exiting this function,
then a 3D game view cannot be rendered.  This should only happen
right after the initial connection.  After cg.snap has been valid
once, it will never turn invalid.

Even if cg.snap is valid, cg.nextSnap may not be, if the snapshot
hasn't arrived yet (it becomes an extrapolating situation instead
of an interpolating one)

============
*/
extern int cameraLastFrame;
extern void CG_TransitionPermanent( void );

void CG_ResetForDemoSeek( int serverCommandSeq, int processedSnapNum ) {
	int i, j, k;
	static char oldClientInfo[MAX_CLIENTS][MAX_STRING_CHARS];
	for ( i = 0; i < MAX_CLIENTS; i++ ) {
		Q_strncpyz( oldClientInfo[i], CG_ConfigString( CS_PLAYERS + i ), sizeof( oldClientInfo[i] ) );
	}
	cg.clientFrame = 0;
	cg.snap = NULL;
	cg.nextSnap = NULL;
	cg.latestSnapshotNum = 0;
	cg.latestSnapshotTime = 0;
	cg.validPPS = qfalse;
	cg.thisFrameTeleport = qtrue;
	cg.nextFrameTeleport = qfalse;
	cg.frametime = 0;
	cg.oldTime = 0;
	cg.physicsTime = 0;
	VectorClear( cg.predictedError );
	cg.predictedErrorTime = 0;
	cg.stepChange = 0.0f;
	cg.stepTime = 0;
	cg.duckChange = 0.0f;
	cg.duckTime = 0;
	cg.landChange = 0.0f;
	cg.landTime = 0;
	cg.zoomTime = 0;
	cg.damageTime = 0.0f;
	cg.damageX = 0.0f;
	cg.damageY = 0.0f;
	cg.damageValue = 0.0f;
	cg.v_dmg_time = 0.0f;
	cg.v_dmg_pitch = 0.0f;
	cg.v_dmg_roll = 0.0f;
	VectorClear( cg.kick_angles );
	cg.kick_time = 0;
	VectorClear( cg.kick_origin );
	cg.centerPrintTime = 0;
	cg.soundTime = 0;
	cg.soundBufferIn = 0;
	cg.soundBufferOut = 0;
	cg.voiceChatTime = 0;
	cg.voiceChatBufferIn = 0;
	cg.voiceChatBufferOut = 0;
	cg.itemPickupTime = 0;
	cg.itemPickupBlendTime = 0;
	cg.weaponSelectTime = 0;
	cg.weaponAnimationTime = 0;
	cg.headEndTime = 0;
	cg.headStartTime = 0;
	cg.nextOrbitTime = 0;
	cameraLastFrame = 0;
	memset( &cgScreenEffects, 0, sizeof( cgScreenEffects ) );
	CG_InitLocalEntities();
	CG_InitMarkPolys();
	cgs.processedSnapshotNum = (processedSnapNum >= 0) ? processedSnapNum : 0;
	if ( serverCommandSeq >= 0 ) {
		cgs.serverCommandSequence = serverCommandSeq;
	}
	trap->GetGameState( &cgs.gameState );
	for ( i = 0; i < MAX_GENTITIES; i++ ) {
		cg_entities[i].currentValid = qfalse;
		cg_entities[i].interpolate = qfalse;
		cg_entities[i].muzzleFlashTime = 0;
		cg_entities[i].previousEvent = 0;
		cg_entities[i].trailTime = 0;
		cg_entities[i].dustTrailTime = 0;
		cg_entities[i].miscTime = 0;
		cg_entities[i].damageTime = 0;
		cg_entities[i].snapShotTime = 0;
		cg_entities[i].ragLastOriginTime = 0;
		cg_entities[i].frame_minus1_refreshed = 0;
		cg_entities[i].frame_minus2_refreshed = 0;
		cg_entities[i].frame_hold_time = 0;
		cg_entities[i].frame_hold_refreshed = 0;
		cg_entities[i].trickAlpha = 0;
		cg_entities[i].trickAlphaTime = 0;
		cg_entities[i].teamPowerEffectTime = 0;
		cg_entities[i].teamPowerType = 0;
		cg_entities[i].bodyFadeTime = 0;
		cg_entities[i].serverSaberHitTime = 0;
		cg_entities[i].vChatTime = 0;
		cg_entities[i].numLoopingSounds = 0;
		VectorClear( cg_entities[i].beamEnd );
		memset( &cg_entities[i].pe, 0, sizeof( cg_entities[i].pe ) );
	}
	CG_TransitionPermanent();
	CG_SetConfigValues();
	for ( i = 0; i < MAX_CLIENTS; i++ ) {
		const char *newStr = CG_ConfigString( CS_PLAYERS + i );
		cgs.clientinfo[i].medkitUsageTime = 0;
		cgs.clientinfo[i].breathPuffTime = 0;
		cgs.clientinfo[i].corrTime = 0;
		cgs.clientinfo[i].lookTime = 0;
		cgs.clientinfo[i].superSmoothTime = 0;
		for ( j = 0; j < MAX_SABERS; j++ ) {
			for ( k = 0; k < MAX_BLADES; k++ ) {
				cgs.clientinfo[i].saber[j].blade[k].trail.lastTime = 0;
				cgs.clientinfo[i].saber[j].blade[k].trail.inAction = qfalse;
			}
		}
		if ( strcmp( oldClientInfo[i], newStr ) != 0 ) {
			CG_NewClientInfo( i, qtrue );
		}
	}
}

void CG_GetDemoDebugState( float *outFloats, int maxCount ) {
	int clNum;
	if ( !outFloats || maxCount < 16 ) {
		return;
	}
	outFloats[0] = (float)cg.time;
	outFloats[1] = cg.snap ? (float)cg.snap->serverTime : 0.0f;
	outFloats[2] = cg.nextSnap ? (float)cg.nextSnap->serverTime : 0.0f;
	outFloats[3] = cg.snap ? (float)cg.snap->ps.clientNum : -1.0f;
	outFloats[4] = cg.snap ? cg.snap->ps.origin[0] : 0.0f;
	outFloats[5] = cg.snap ? cg.snap->ps.origin[1] : 0.0f;
	outFloats[6] = cg.snap ? cg.snap->ps.origin[2] : 0.0f;
	outFloats[7] = cg.predictedPlayerState.origin[0];
	outFloats[8] = cg.predictedPlayerState.origin[1];
	outFloats[9] = cg.predictedPlayerState.origin[2];
	outFloats[10] = cg.refdef.vieworg[0];
	outFloats[11] = cg.refdef.vieworg[1];
	outFloats[12] = cg.refdef.vieworg[2];
	clNum = cg.predictedPlayerState.clientNum;
	if ( clNum >= 0 && clNum < MAX_GENTITIES ) {
		outFloats[13] = cg_entities[clNum].lerpOrigin[0];
		outFloats[14] = cg_entities[clNum].lerpOrigin[1];
		outFloats[15] = cg_entities[clNum].lerpOrigin[2];
	} else {
		outFloats[13] = outFloats[14] = outFloats[15] = 0.0f;
	}
	if ( maxCount >= 20 ) {
		outFloats[16] = (float)cgs.media.bryarFrontFlash;
		outFloats[17] = (float)cgs.effects.bryarShotEffect;
		outFloats[18] = (float)cgs.effects.bryarPowerupShotEffect;
		outFloats[19] = (float)cg.renderingThirdPerson;
	}
}

void CG_ProcessSnapshots( void ) {
	snapshot_t		*snap;
	int				n;

	// see what the latest snapshot the client system has is
	trap->GetCurrentSnapshotNumber( &n, &cg.latestSnapshotTime );
	if ( n != cg.latestSnapshotNum ) {
		if ( n < cg.latestSnapshotNum ) {
			if ( cg.demoPlayback ) {
				CG_ResetForDemoSeek( -1, (n > 0) ? (n - 1) : 0 );
			} else {
				// this should never happen
				trap->Error( ERR_DROP, "CG_ProcessSnapshots: n < cg.latestSnapshotNum" );
			}
		}
		cg.latestSnapshotNum = n;
	}

	// If we have yet to receive a snapshot, check for it.
	// Once we have gotten the first snapshot, cg.snap will
	// always have valid data for the rest of the game
	while ( !cg.snap ) {
		snap = CG_ReadNextSnapshot();
		if ( !snap ) {
			// we can't continue until we get a snapshot
			return;
		}

		// set our weapon selection to what
		// the playerstate is currently using
		if ( !( snap->snapFlags & SNAPFLAG_NOT_ACTIVE ) ) {
			CG_SetInitialSnapshot( snap );
		}
	}

	// loop until we either have a valid nextSnap with a serverTime
	// greater than cg.time to interpolate towards, or we run
	// out of available snapshots
	do {
		// if we don't have a nextframe, try and read a new one in
		if ( !cg.nextSnap ) {
			snap = CG_ReadNextSnapshot();

			// if we still don't have a nextframe, we will just have to
			// extrapolate
			if ( !snap ) {
				break;
			}

			CG_SetNextSnap( snap );


			// if time went backwards, we have a level restart
			if ( cg.nextSnap->serverTime < cg.snap->serverTime ) {
				if ( cg.demoPlayback ) {
					CG_SetInitialSnapshot( cg.nextSnap );
					cg.nextSnap = NULL;
					break;
				}
				trap->Error( ERR_DROP, "CG_ProcessSnapshots: Server time went backwards" );
			}
		}

		// if our time is < nextFrame's, we have a nice interpolating state
		if ( cg.time >= cg.snap->serverTime && cg.time < cg.nextSnap->serverTime ) {
			break;
		}

		// we have passed the transition from nextFrame to frame
		CG_TransitionSnapshot();
	} while ( 1 );

	// assert our valid conditions upon exiting
	if ( cg.snap == NULL ) {
		trap->Error( ERR_DROP, "CG_ProcessSnapshots: cg.snap == NULL" );
	}
	if ( cg.time < cg.snap->serverTime ) {
		// this can happen right after a vid_restart
		cg.time = cg.snap->serverTime;
	}
	if ( cg.nextSnap != NULL && cg.nextSnap->serverTime <= cg.time ) {
		if ( cg.demoPlayback ) {
			cg.time = cg.nextSnap->serverTime - 1;
		} else {
			trap->Error( ERR_DROP, "CG_ProcessSnapshots: cg.nextSnap->serverTime <= cg.time" );
		}
	}

}

