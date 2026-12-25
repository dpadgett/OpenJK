/*
===========================================================================
Copyright (C) 1999 - 2005, Id Software, Inc.
Copyright (C) 2000 - 2013, Raven Software, Inc.
Copyright (C) 2001 - 2013, Activision, Inc.
Copyright (C) 2005 - 2015, ioquake3 contributors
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

#include "qcommon/qcommon.h"

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#endif

#if defined(OPENJK_DED_WEBTRANSPORT) && defined(DEDICATED)
#include "openjk_wt.h"
#endif

#ifdef _WIN32
	#include <winsock.h>

	typedef int socklen_t;

	#undef EAGAIN
	#undef EADDRNOTAVAIL
	#undef EAFNOSUPPORT
	#undef ECONNRESET

	#define EAGAIN WSAEWOULDBLOCK
	#define EADDRNOTAVAIL WSAEADDRNOTAVAIL
	#define EAFNOSUPPORT WSAEAFNOSUPPORT
	#define ECONNRESET WSAECONNRESET

	#define socketError WSAGetLastError( )

	static WSADATA	winsockdata;
	static qboolean	winsockInitialized = qfalse;
#else

#if MAC_OS_X_VERSION_MIN_REQUIRED == 1020
        // needed for socklen_t on OSX 10.2
#        define _BSD_SOCKLEN_T_
#endif

#include <arpa/inet.h>
#include <errno.h>
#include <netdb.h>
#include <netinet/in.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/time.h>
#include <unistd.h>

#ifdef MACOS_X
#include <sys/sockio.h>
#include <net/if.h>
#include <net/if_types.h>
#include <net/if_dl.h>         // for 'struct sockaddr_dl'
#endif

#ifdef __sun
#include <sys/filio.h>
#endif

typedef int SOCKET;
#define INVALID_SOCKET                -1
#define SOCKET_ERROR                        -1
#define closesocket                                close
#define ioctlsocket                                ioctl
#define socketError                                errno

#endif

static qboolean usingSocks = qfalse;
static qboolean networkingEnabled = qfalse;

static cvar_t	*net_enabled;
static cvar_t	*net_forcenonlocal;

static cvar_t	*net_socksEnabled;
static cvar_t	*net_socksServer;
static cvar_t	*net_socksPort;
static cvar_t	*net_socksUsername;
static cvar_t	*net_socksPassword;

static cvar_t	*net_ip;
static cvar_t	*net_port;
#ifndef __EMSCRIPTEN__
static cvar_t	*net_wtProxyPort;
#endif
#if defined(OPENJK_DED_WEBTRANSPORT) && defined(DEDICATED)
static cvar_t	*net_wtEnable;
static cvar_t	*net_wtCert;
static cvar_t	*net_wtKey;
static cvar_t	*net_wtDevCert;
static cvar_t	*net_wtDevKey;
static cvar_t	*net_wtDevHashFile;
static cvar_t	*net_wtSanIps;
static cvar_t	*net_wtSanDns;
static cvar_t	*net_wtAllowOrigins;
static cvar_t	*net_wtMaxSessions;
static cvar_t	*net_wtResetKey;

static OpenJkWtHandle	*wt_handle = NULL;
static SOCKET			wt_wake_fd = INVALID_SOCKET;

static void NET_WTStatus_f( void ) {
	if ( !wt_handle ) {
		Com_Printf( "wt_status: disabled (net_wtEnable=%i)\n", net_wtEnable ? net_wtEnable->integer : 0 );
		return;
	}
	OpenJkWtStats st;
	memset( &st, 0, sizeof( st ) );
	if ( openjk_wt_get_stats( wt_handle, &st ) != 0 ) {
		Com_Printf( "wt_status: failed to query embedded WebTransport stats\n" );
		return;
	}
	Com_Printf(
		"wt_status: enabled single_socket=1 port=%u sessions=%u/%u max_dgram=%u cert_sha256=%s\n"
		"  demux: oob=%llu jka=%llu quic=%llu\n"
		"  wt: rx=%llu tx=%llu streams_in=%llu streams_out=%llu\n"
		"  udp: tx=%llu dropped=%llu errors=%llu\n",
		(unsigned)st.bound_port,
		(unsigned)st.active_sessions,
		(unsigned)st.max_sessions,
		(unsigned)st.max_dgram,
		st.cert_sha256_b64,
		(unsigned long long)st.demux_oob,
		(unsigned long long)st.demux_jka,
		(unsigned long long)st.demux_quic,
		(unsigned long long)st.wt_rx,
		(unsigned long long)st.wt_tx,
		(unsigned long long)st.wt_streams_in,
		(unsigned long long)st.wt_streams_out,
		(unsigned long long)st.udp_tx,
		(unsigned long long)st.rx_dropped,
		(unsigned long long)st.errors
	);
}
#endif

static cvar_t	*net_dropsim;

static struct sockaddr_in	socksRelayAddr;

static SOCKET	ip_socket = INVALID_SOCKET;
static SOCKET	socks_socket = INVALID_SOCKET;
#ifndef __EMSCRIPTEN__
static SOCKET	wt_proxy_socket = INVALID_SOCKET;
char *NET_ErrorString( void );

static const byte WT_PROXY_MAGIC[4] = { 'J', 'K', 'W', 'T' };

#define MAX_WT_PEERS 256
typedef struct wtPeer_s {
	qboolean			inUse;
	byte				ip[4];
	unsigned short		port;
	struct sockaddr_in	proxyAddr;
	int					lastSeenMs;
} wtPeer_t;

static wtPeer_t wtPeers[MAX_WT_PEERS];

static wtPeer_t *WT_FindPeer( const byte ip[4], unsigned short port ) {
	for ( int i = 0; i < MAX_WT_PEERS; i++ ) {
		if ( wtPeers[i].inUse && wtPeers[i].port == port && memcmp( wtPeers[i].ip, ip, 4 ) == 0 ) {
			return &wtPeers[i];
		}
	}
	return NULL;
}

static void WT_UpsertPeer( const byte ip[4], unsigned short port, const struct sockaddr_in *proxyAddr ) {
	int now = Sys_Milliseconds();
	wtPeer_t *slot = WT_FindPeer( ip, port );
	if ( !slot ) {
		int oldestIdx = 0;
		for ( int i = 0; i < MAX_WT_PEERS; i++ ) {
			if ( !wtPeers[i].inUse ) {
				slot = &wtPeers[i];
				break;
			}
			if ( wtPeers[i].lastSeenMs < wtPeers[oldestIdx].lastSeenMs ) {
				oldestIdx = i;
			}
		}
		if ( !slot ) {
			slot = &wtPeers[oldestIdx];
		}
		slot->inUse = qtrue;
		memcpy( slot->ip, ip, 4 );
		slot->port = port;
	}
	slot->proxyAddr = *proxyAddr;
	slot->lastSeenMs = now;
}

static SOCKET NET_WTProxySocket( int port, int *err ) {
	SOCKET				newsocket;
	struct sockaddr_in	address;
	u_long				_true = 1;
	int					reuse = 1;

	*err = 0;
	Com_Printf( "Opening WebTransport loopback proxy socket: 127.0.0.1:%i\n", port );

	if ( ( newsocket = socket( AF_INET, SOCK_DGRAM, IPPROTO_UDP ) ) == INVALID_SOCKET ) {
		*err = socketError;
		Com_Printf( "WARNING: NET_WTProxySocket: socket: %s\n", NET_ErrorString() );
		return INVALID_SOCKET;
	}

	if ( ioctlsocket( newsocket, FIONBIO, &_true ) == SOCKET_ERROR ) {
		*err = socketError;
		Com_Printf( "WARNING: NET_WTProxySocket: ioctl FIONBIO: %s\n", NET_ErrorString() );
		closesocket( newsocket );
		return INVALID_SOCKET;
	}

	setsockopt( newsocket, SOL_SOCKET, SO_REUSEADDR, (const char *)&reuse, sizeof( reuse ) );

	memset( &address, 0, sizeof( address ) );
	address.sin_family = AF_INET;
	address.sin_addr.s_addr = htonl( INADDR_LOOPBACK );
	address.sin_port = htons( (unsigned short)port );

	if ( bind( newsocket, (const struct sockaddr *)&address, sizeof( address ) ) == SOCKET_ERROR ) {
		*err = socketError;
		Com_Printf( "WARNING: NET_WTProxySocket: bind 127.0.0.1:%i failed: %s\n", port, NET_ErrorString() );
		closesocket( newsocket );
		return INVALID_SOCKET;
	}

	return newsocket;
}
#endif

#ifdef __EMSCRIPTEN__
#define WASM_NET_QUEUE_SIZE 256
typedef struct wasmNetPacket_s {
	byte			ip[4];
	unsigned short	port;
	int				len;
	byte			data[MAX_MSGLEN];
} wasmNetPacket_t;

static wasmNetPacket_t s_wasmNetQueue[WASM_NET_QUEUE_SIZE];
static int s_wasmNetHead = 0;
static int s_wasmNetTail = 0;

#define MAX_WASM_HOSTS 64
typedef struct wasmHostEntry_s {
	char	hostname[MAX_QPATH];
	byte	ip[4];
} wasmHostEntry_t;

static wasmHostEntry_t s_wasmHosts[MAX_WASM_HOSTS];
static int s_numWasmHosts = 0;

EM_JS(void, wasm_js_net_send, (int ip0, int ip1, int ip2, int ip3, int port, const byte *data, int len), {
	try {
		if (typeof window !== 'undefined' && typeof window.__jkNetSend === 'function') {
			var ipStr = ip0 + '.' + ip1 + '.' + ip2 + '.' + ip3;
			var copy = HEAPU8.slice(data, data + len);
			window.__jkNetSend(ipStr, port, copy);
		}
	} catch (e) {
		console.error('[OpenJK Net] wasm_js_net_send error:', e);
	}
});

EM_JS(void, wasm_js_net_register_host, (const char *hostPtr, int ip0, int ip1, int ip2, int ip3), {
	try {
		if (typeof window !== 'undefined' && typeof window.__jkNetRegisterHost === 'function') {
			var host = UTF8ToString(hostPtr);
			var ipStr = ip0 + '.' + ip1 + '.' + ip2 + '.' + ip3;
			window.__jkNetRegisterHost(host, ipStr);
		}
	} catch (e) {}
});

extern "C" {

EMSCRIPTEN_KEEPALIVE int JK_NetPushPacket( int ip0, int ip1, int ip2, int ip3, int portHostOrder, const byte *data, int len ) {
	if ( !data || len <= 0 || len > MAX_MSGLEN ) {
		return 0;
	}
	int nextHead = ( s_wasmNetHead + 1 ) % WASM_NET_QUEUE_SIZE;
	if ( nextHead == s_wasmNetTail ) {
		// Queue full: drop oldest packet to keep latest state fresh
		s_wasmNetTail = ( s_wasmNetTail + 1 ) % WASM_NET_QUEUE_SIZE;
	}
	wasmNetPacket_t *pkt = &s_wasmNetQueue[s_wasmNetHead];
	pkt->ip[0] = (byte)(ip0 & 0xff);
	pkt->ip[1] = (byte)(ip1 & 0xff);
	pkt->ip[2] = (byte)(ip2 & 0xff);
	pkt->ip[3] = (byte)(ip3 & 0xff);
	pkt->port = htons( (unsigned short)(portHostOrder & 0xffff) );
	pkt->len = len;
	memcpy( pkt->data, data, len );
	s_wasmNetHead = nextHead;
	return 1;
}

EMSCRIPTEN_KEEPALIVE int JK_NetRegisterHost( const char *hostname, int ip0, int ip1, int ip2, int ip3 ) {
	if ( !hostname || !hostname[0] ) {
		return 0;
	}
	for ( int i = 0; i < s_numWasmHosts; i++ ) {
		if ( !Q_stricmp( s_wasmHosts[i].hostname, hostname ) ) {
			s_wasmHosts[i].ip[0] = (byte)(ip0 & 0xff);
			s_wasmHosts[i].ip[1] = (byte)(ip1 & 0xff);
			s_wasmHosts[i].ip[2] = (byte)(ip2 & 0xff);
			s_wasmHosts[i].ip[3] = (byte)(ip3 & 0xff);
			return 1;
		}
	}
	if ( s_numWasmHosts >= MAX_WASM_HOSTS ) {
		return 0;
	}
	wasmHostEntry_t *entry = &s_wasmHosts[s_numWasmHosts++];
	Q_strncpyz( entry->hostname, hostname, sizeof( entry->hostname ) );
	entry->ip[0] = (byte)(ip0 & 0xff);
	entry->ip[1] = (byte)(ip1 & 0xff);
	entry->ip[2] = (byte)(ip2 & 0xff);
	entry->ip[3] = (byte)(ip3 & 0xff);
	return 1;
}

} // extern "C"

void NET_PumpWebPackets( void ) {
	static byte bufData[MAX_MSGLEN + 1];
	netadr_t from;
	msg_t netmsg;

	while ( s_wasmNetTail != s_wasmNetHead ) {
		wasmNetPacket_t *pkt = &s_wasmNetQueue[s_wasmNetTail];
		int copyLen = pkt->len;
		if ( copyLen > MAX_MSGLEN ) {
			copyLen = MAX_MSGLEN;
		}
		memset( &from, 0, sizeof( from ) );
		from.type = NA_IP;
		memcpy( from.ip, pkt->ip, 4 );
		from.port = pkt->port;
		memcpy( bufData, pkt->data, copyLen );
		s_wasmNetTail = ( s_wasmNetTail + 1 ) % WASM_NET_QUEUE_SIZE;

		if ( net_dropsim && net_dropsim->value > 0.0f && net_dropsim->value <= 100.0f ) {
			if ( rand() < (int)(((double)RAND_MAX) / 100.0 * (double)net_dropsim->value) ) {
				continue;
			}
		}

		MSG_Init( &netmsg, bufData, sizeof( bufData ) );
		netmsg.cursize = copyLen;
		netmsg.readcount = 0;
		CL_PacketEvent( &from, &netmsg );
	}
}
#endif

#define	MAX_IPS		16
static	int		numIP;
static	byte	localIP[MAX_IPS][4];

//=============================================================================

/*
====================
NET_ErrorString
====================
*/
char *NET_ErrorString( void ) {
#ifdef _WIN32
	switch( socketError ) {
	case WSAEINTR: return "WSAEINTR";
	case WSAEBADF: return "WSAEBADF";
	case WSAEACCES: return "WSAEACCES";
	case WSAEDISCON: return "WSAEDISCON";
	case WSAEFAULT: return "WSAEFAULT";
	case WSAEINVAL: return "WSAEINVAL";
	case WSAEMFILE: return "WSAEMFILE";
	case WSAEWOULDBLOCK: return "WSAEWOULDBLOCK";
	case WSAEINPROGRESS: return "WSAEINPROGRESS";
	case WSAEALREADY: return "WSAEALREADY";
	case WSAENOTSOCK: return "WSAENOTSOCK";
	case WSAEDESTADDRREQ: return "WSAEDESTADDRREQ";
	case WSAEMSGSIZE: return "WSAEMSGSIZE";
	case WSAEPROTOTYPE: return "WSAEPROTOTYPE";
	case WSAENOPROTOOPT: return "WSAENOPROTOOPT";
	case WSAEPROTONOSUPPORT: return "WSAEPROTONOSUPPORT";
	case WSAESOCKTNOSUPPORT: return "WSAESOCKTNOSUPPORT";
	case WSAEOPNOTSUPP: return "WSAEOPNOTSUPP";
	case WSAEPFNOSUPPORT: return "WSAEPFNOSUPPORT";
	case WSAEAFNOSUPPORT: return "WSAEAFNOSUPPORT";
	case WSAEADDRINUSE: return "WSAEADDRINUSE";
	case WSAEADDRNOTAVAIL: return "WSAEADDRNOTAVAIL";
	case WSAENETDOWN: return "WSAENETDOWN";
	case WSAENETUNREACH: return "WSAENETUNREACH";
	case WSAENETRESET: return "WSAENETRESET";
	case WSAECONNABORTED: return "WSWSAECONNABORTEDAEINTR";
	case WSAECONNRESET: return "WSAECONNRESET";
	case WSAENOBUFS: return "WSAENOBUFS";
	case WSAEISCONN: return "WSAEISCONN";
	case WSAENOTCONN: return "WSAENOTCONN";
	case WSAESHUTDOWN: return "WSAESHUTDOWN";
	case WSAETOOMANYREFS: return "WSAETOOMANYREFS";
	case WSAETIMEDOUT: return "WSAETIMEDOUT";
	case WSAECONNREFUSED: return "WSAECONNREFUSED";
	case WSAELOOP: return "WSAELOOP";
	case WSAENAMETOOLONG: return "WSAENAMETOOLONG";
	case WSAEHOSTDOWN: return "WSAEHOSTDOWN";
	case WSASYSNOTREADY: return "WSASYSNOTREADY";
	case WSAVERNOTSUPPORTED: return "WSAVERNOTSUPPORTED";
	case WSANOTINITIALISED: return "WSANOTINITIALISED";
	case WSAHOST_NOT_FOUND: return "WSAHOST_NOT_FOUND";
	case WSATRY_AGAIN: return "WSATRY_AGAIN";
	case WSANO_RECOVERY: return "WSANO_RECOVERY";
	case WSANO_DATA: return "WSANO_DATA";
	case WSAEHOSTUNREACH: return "WSAEHOSTUNREACH";
	default: return "NO ERROR";
	}
#else
	return strerror ( socketError );
#endif
}

static void NetadrToSockadr( const netadr_t *a, struct sockaddr_in *s ) {
	memset( s, 0, sizeof(*s) );

	if( a->type == NA_BROADCAST ) {
		s->sin_family = AF_INET;
		s->sin_port = a->port;
		s->sin_addr.s_addr = INADDR_BROADCAST;
	}
	else if( a->type == NA_IP ) {
		s->sin_family = AF_INET;
		memcpy( &s->sin_addr, a->ip, sizeof(s->sin_addr) );
		s->sin_port = a->port;
	}
}

static void SockadrToNetadr( struct sockaddr_in *s, netadr_t *a ) {
	assert(s->sin_family == AF_INET);
	a->type = NA_IP;
	memcpy( a->ip, &s->sin_addr, sizeof(a->ip) );
	a->port = s->sin_port;
}

/*
=============
Sys_StringToSockaddr
=============
*/
static qboolean Sys_StringToSockaddr( const char *s, struct sockaddr_in *sadr )
{
#ifdef __EMSCRIPTEN__
	memset( sadr, 0, sizeof( *sadr ) );
	sadr->sin_family = AF_INET;
	sadr->sin_port = 0;

	if ( !s || !s[0] ) {
		return qfalse;
	}
	if ( !Q_stricmp( s, "localhost" ) ) {
		byte ip[4] = { 127, 0, 0, 1 };
		memcpy( &sadr->sin_addr.s_addr, ip, 4 );
		return qtrue;
	}
	if ( s[0] >= '0' && s[0] <= '9' ) {
		in_addr_t parsed = inet_addr( s );
		if ( parsed != INADDR_NONE ) {
			sadr->sin_addr.s_addr = parsed;
			return qtrue;
		}
	}
	// Check registered hostname->IP table
	for ( int i = 0; i < s_numWasmHosts; i++ ) {
		if ( !Q_stricmp( s_wasmHosts[i].hostname, s ) ) {
			memcpy( &sadr->sin_addr.s_addr, s_wasmHosts[i].ip, 4 );
			return qtrue;
		}
	}
	// Auto-assign deterministic synthetic IPv4 in RFC 2544 (198.18.x.y) so JS WebTransport maps it without blocking DNS
	if ( s_numWasmHosts < MAX_WASM_HOSTS ) {
		int idx = s_numWasmHosts;
		byte ip[4] = { 198, 18, (byte)((idx >> 8) & 0xff), (byte)((idx & 0xff) + 1) };
		JK_NetRegisterHost( s, ip[0], ip[1], ip[2], ip[3] );
		wasm_js_net_register_host( s, ip[0], ip[1], ip[2], ip[3] );
		memcpy( &sadr->sin_addr.s_addr, ip, 4 );
		return qtrue;
	}
	return qfalse;
#else
	struct hostent	*h;

	memset( sadr, 0, sizeof( *sadr ) );

	sadr->sin_family = AF_INET;
	sadr->sin_port = 0;

	if( s[0] >= '0' && s[0] <= '9' )
	{
		sadr->sin_addr.s_addr = inet_addr(s);
	}
	else
	{
		if( ( h = gethostbyname( s ) ) == 0 )
			return qfalse;
		sadr->sin_addr.s_addr = *(uint32_t *)h->h_addr_list[0];
	}

	return qtrue;
#endif
}

/*
=============
Sys_StringToAdr
=============
*/
qboolean Sys_StringToAdr( const char *s, netadr_t *a ) {
	struct sockaddr_in sadr;

	if ( !Sys_StringToSockaddr( s, &sadr ) ) {
		return qfalse;
	}

	SockadrToNetadr( &sadr, a );
	return qtrue;
}

//=============================================================================

/*
==================
NET_GetPacket

Receive one packet
==================
*/
#ifdef _DEBUG
int	recvfromCount;
#endif

qboolean NET_GetPacket( netadr_t *net_from, msg_t *net_message, fd_set *fdr ) {
#ifdef __EMSCRIPTEN__
	(void)net_from;
	(void)net_message;
	(void)fdr;
	return qfalse;
#else
	int ret, err;
	socklen_t fromlen;
	struct sockaddr_in from;

#if defined(OPENJK_DED_WEBTRANSPORT) && defined(DEDICATED)
	if ( wt_handle != NULL && wt_wake_fd != INVALID_SOCKET && FD_ISSET( wt_wake_fd, fdr ) ) {
		uint8_t ip[4];
		uint16_t hostPort = 0;
		int n = openjk_wt_recv( wt_handle, ip, &hostPort, (uint8_t *)net_message->data, (size_t)net_message->maxsize );
		if ( n > 0 ) {
			memset( net_from, 0, sizeof( *net_from ) );
			net_from->type = NA_IP;
			memcpy( net_from->ip, ip, 4 );
			net_from->port = htons( hostPort );
			net_message->readcount = 0;
			net_message->cursize = n;
			return qtrue;
		}
	}
#endif

	if ( ip_socket != INVALID_SOCKET && FD_ISSET(ip_socket, fdr) ) {
		fromlen = sizeof( from );
#ifdef _DEBUG
		recvfromCount++;		// performance check
#endif
		ret = recvfrom( ip_socket, (char *)net_message->data, net_message->maxsize, 0, (struct sockaddr *)&from, &fromlen );

		if ( ret == SOCKET_ERROR ) {
			err = socketError;

			if( err != EAGAIN && err != ECONNRESET ) {
				Com_Printf( "NET_GetPacket: %s\n", NET_ErrorString() );
			}
		} else {
			memset( from.sin_zero, 0, 8 );

			if ( usingSocks && memcmp( &from, &socksRelayAddr, fromlen ) == 0 ) {
				if ( ret < 10 || net_message->data[0] != 0 || net_message->data[1] != 0 || net_message->data[2] != 0 || net_message->data[3] != 1 ) {
					return qfalse;
				}
				net_from->type = NA_IP;
				net_from->ip[0] = net_message->data[4];
				net_from->ip[1] = net_message->data[5];
				net_from->ip[2] = net_message->data[6];
				net_from->ip[3] = net_message->data[7];
				memcpy( &net_from->port, &net_message->data[8], 2 );
				net_message->readcount = 10;
			}
			else {
				SockadrToNetadr( &from, net_from );
				net_message->readcount = 0;
			}

			if( ret >= net_message->maxsize ) {
				Com_Printf( "Oversize packet from %s\n", NET_AdrToString (net_from) );
				return qfalse;
			}

			net_message->cursize = ret;
			return qtrue;
		}
	}

	if ( wt_proxy_socket != INVALID_SOCKET && FD_ISSET(wt_proxy_socket, fdr) ) {
		static byte wtRecvBuf[MAX_MSGLEN + 32];
		fromlen = sizeof( from );
		ret = recvfrom( wt_proxy_socket, (char *)wtRecvBuf, sizeof( wtRecvBuf ), 0, (struct sockaddr *)&from, &fromlen );
		if ( ret == SOCKET_ERROR ) {
			err = socketError;
			if ( err != EAGAIN && err != ECONNRESET ) {
				Com_Printf( "NET_GetPacket(wtProxy): %s\n", NET_ErrorString() );
			}
			return qfalse;
		}

		// Strictly trust localhost only
		if ( from.sin_family != AF_INET || from.sin_addr.s_addr != htonl( INADDR_LOOPBACK ) ) {
			return qfalse;
		}
		if ( ret < 10 || memcmp( wtRecvBuf, WT_PROXY_MAGIC, 4 ) != 0 ) {
			return qfalse;
		}

		int payloadLen = ret - 10;
		if ( payloadLen >= net_message->maxsize ) {
			Com_Printf( "Oversize WebTransport packet (%i bytes)\n", payloadLen );
			return qfalse;
		}

		byte clientIp[4];
		unsigned short clientPort;
		memcpy( clientIp, &wtRecvBuf[4], 4 );
		memcpy( &clientPort, &wtRecvBuf[8], 2 );

		WT_UpsertPeer( clientIp, clientPort, &from );

		memset( net_from, 0, sizeof( *net_from ) );
		net_from->type = NA_IP;
		memcpy( net_from->ip, clientIp, 4 );
		net_from->port = clientPort;

		memcpy( net_message->data, &wtRecvBuf[10], payloadLen );
		net_message->readcount = 0;
		net_message->cursize = payloadLen;
		return qtrue;
	}

	return qfalse;
#endif
}

//=============================================================================

static char socksBuf[4096];

/*
==================
Sys_SendPacket
==================
*/
void Sys_SendPacket( int length, const void *data, const netadr_t *to ) {
#ifdef __EMSCRIPTEN__
	if ( to->type != NA_BROADCAST && to->type != NA_IP ) {
		Com_Error( ERR_FATAL, "Sys_SendPacket: bad address type" );
		return;
	}
	if ( length <= 0 || !data ) {
		return;
	}
	wasm_js_net_send( to->ip[0], to->ip[1], to->ip[2], to->ip[3], ntohs( to->port ), (const byte *)data, length );
	return;
#else
	int					ret;
	struct sockaddr_in	addr;

	if ( to->type != NA_BROADCAST && to->type != NA_IP ) {
		Com_Error( ERR_FATAL, "Sys_SendPacket: bad address type" );
		return;
	}

#if defined(OPENJK_DED_WEBTRANSPORT) && defined(DEDICATED)
	if ( wt_handle != NULL ) {
		if ( length <= 0 || !data ) {
			return;
		}
		uint8_t destIp[4];
		if ( to->type == NA_BROADCAST ) {
			destIp[0] = 255;
			destIp[1] = 255;
			destIp[2] = 255;
			destIp[3] = 255;
		} else {
			memcpy( destIp, to->ip, 4 );
		}
		if ( openjk_wt_send( wt_handle, destIp, ntohs( to->port ), (const uint8_t *)data, (size_t)length ) < 0 ) {
			Com_Printf( "NET_SendPacket(embeddedWT): send failed\n" );
		}
		return;
	}
#endif

	if ( wt_proxy_socket != INVALID_SOCKET && to->type == NA_IP ) {
		wtPeer_t *peer = WT_FindPeer( to->ip, to->port );
		if ( peer ) {
			static byte wtSendBuf[MAX_MSGLEN + 32];
			if ( length < 0 || length + 10 > (int)sizeof( wtSendBuf ) ) {
				return;
			}
			memcpy( &wtSendBuf[0], WT_PROXY_MAGIC, 4 );
			memcpy( &wtSendBuf[4], to->ip, 4 );
			memcpy( &wtSendBuf[8], &to->port, 2 );
			memcpy( &wtSendBuf[10], data, length );
			ret = sendto( wt_proxy_socket, (const char *)wtSendBuf, length + 10, 0,
				(const struct sockaddr *)&peer->proxyAddr, sizeof( peer->proxyAddr ) );
			if ( ret == SOCKET_ERROR ) {
				int err = socketError;
				if ( err != EAGAIN ) {
					Com_Printf( "NET_SendPacket(wtProxy): %s\n", NET_ErrorString() );
				}
			}
			return;
		}
	}

	if ( ip_socket == INVALID_SOCKET ) {
		return;
	}

	NetadrToSockadr( to, &addr );

	if( usingSocks && to->type == NA_IP ) {
		socksBuf[0] = 0;	// reserved
		socksBuf[1] = 0;
		socksBuf[2] = 0;	// fragment (not fragmented)
		socksBuf[3] = 1;	// address type: IPV4
		memcpy( &socksBuf[4], &addr.sin_addr, 4 );
		memcpy( &socksBuf[8], &addr.sin_port, 2 );
		memcpy( &socksBuf[10], data, length );
		ret = sendto( ip_socket, socksBuf, length+10, 0, (sockaddr *)&socksRelayAddr, sizeof(socksRelayAddr) );
	}
	else {
		ret = sendto( ip_socket, (const char *)data, length, 0, (sockaddr *)&addr, sizeof(addr) );
	}
	if( ret == SOCKET_ERROR ) {
		int err = socketError;

		// wouldblock is silent
		if( err == EAGAIN ) {
			return;
		}

		// some PPP links do not allow broadcasts and return an error
		if( err == EADDRNOTAVAIL && to->type == NA_BROADCAST ) {
			return;
		}

		Com_Printf( "NET_SendPacket: %s\n", NET_ErrorString() );
	}
#endif
}

//=============================================================================

/*
==================
Sys_IsLANAddress

LAN clients will have their rate var ignored
==================
*/
qboolean Sys_IsLANAddress( const netadr_t *adr ) {
	if ( !net_forcenonlocal )
		net_forcenonlocal = Cvar_Get( "net_forcenonlocal", "0", 0 );

	if ( net_forcenonlocal && net_forcenonlocal->integer )
		return qfalse;

	if( adr->type == NA_LOOPBACK )
		return qtrue;

	if( adr->type != NA_IP )
		return qfalse;

	// RFC1918:
	// 10.0.0.0        -   10.255.255.255  (10/8 prefix)
	// 172.16.0.0      -   172.31.255.255  (172.16/12 prefix)
	// 192.168.0.0     -   192.168.255.255 (192.168/16 prefix)
	if ( adr->ip[0] == 10 )
		return qtrue;
	if ( adr->ip[0] == 172 && (adr->ip[1]&0xf0) == 16 )
		return qtrue;
	if ( adr->ip[0] == 192 && adr->ip[1] == 168 )
		return qtrue;

	if ( adr->ip[0] == 127 )
		return qtrue;

	// choose which comparison to use based on the class of the address being tested
	// any local adresses of a different class than the address being tested will fail based on the first byte

	// Class C
	for ( int i=0; i<numIP; i++ ) {
		if( memcmp( adr->ip, localIP[i], 3 ) == 0 )
			return qtrue;
	}
	return qfalse;
}

/*
==================
Sys_ShowIP
==================
*/
void Sys_ShowIP(void) {
	for ( int i=0; i<numIP; i++ )
		Com_Printf( "IP: %i.%i.%i.%i\n", localIP[i][0], localIP[i][1], localIP[i][2], localIP[i][3] );
}

//=============================================================================

/*
====================
NET_IPSocket
====================
*/
static SOCKET NET_IPSocket( const char *net_interface, int port, int *err ) {
	SOCKET				newsocket;
	struct sockaddr_in	address;
	u_long				_true = 1;
	int					i = 1;

	*err = 0;

	if( net_interface ) {
		Com_Printf( "Opening IP socket: %s:%i\n", net_interface, port );
	}
	else {
		Com_Printf( "Opening IP socket: localhost:%i\n", port );
	}

	if( ( newsocket = socket( AF_INET, SOCK_DGRAM, IPPROTO_UDP ) ) == INVALID_SOCKET ) {
		*err = socketError;
		Com_Printf( "WARNING: NET_IPSocket: socket: %s\n", NET_ErrorString() );
		return newsocket;
	}

	// make it non-blocking
	if( ioctlsocket( newsocket, FIONBIO, &_true ) == SOCKET_ERROR ) {
		Com_Printf( "WARNING: NET_IPSocket: ioctl FIONBIO: %s\n", NET_ErrorString() );
		*err = socketError;
		closesocket( newsocket );
		return INVALID_SOCKET;
	}

	// make it broadcast capable
	if( setsockopt( newsocket, SOL_SOCKET, SO_BROADCAST, (char *)&i, sizeof(i) ) == SOCKET_ERROR ) {
		Com_Printf( "WARNING: NET_IPSocket: setsockopt SO_BROADCAST: %s\n", NET_ErrorString() );
	}

	if( !net_interface || !net_interface[0] || !Q_stricmp(net_interface, "localhost") ) {
		memset( &address, 0, sizeof( address ) );
		address.sin_family = AF_INET;
		address.sin_addr.s_addr = INADDR_ANY;
	}
	else {
		if ( !Sys_StringToSockaddr( net_interface, &address ) ) {
			closesocket( newsocket );
			return INVALID_SOCKET;
		}
	}

	if( port == PORT_ANY ) {
		address.sin_port = 0;
	}
	else {
		address.sin_port = htons( (short)port );
	}

	if( bind( newsocket, (const struct sockaddr *)&address, sizeof(address) ) == SOCKET_ERROR ) {
		Com_Printf( "WARNING: NET_IPSocket: bind: %s\n", NET_ErrorString() );
		*err = socketError;
		closesocket( newsocket );
		return INVALID_SOCKET;
	}

	return newsocket;
}

/*
====================
NET_OpenSocks
====================
*/
void NET_OpenSocks( int port ) {
	struct sockaddr_in	address;
	struct hostent		*h;
	int					len;
	qboolean			rfc1929;
	unsigned char		buf[64];

	usingSocks = qfalse;

	Com_Printf( "Opening connection to SOCKS server.\n" );

	if ( ( socks_socket = socket( AF_INET, SOCK_STREAM, IPPROTO_TCP ) ) == INVALID_SOCKET ) {
		Com_Printf( "WARNING: NET_OpenSocks: socket: %s\n", NET_ErrorString() );
		return;
	}

	h = gethostbyname( net_socksServer->string );
	if ( h == NULL ) {
		Com_Printf( "WARNING: NET_OpenSocks: gethostbyname: %s\n", NET_ErrorString() );
		return;
	}
	if ( h->h_addrtype != AF_INET ) {
		Com_Printf( "WARNING: NET_OpenSocks: gethostbyname: address type was not AF_INET\n" );
		return;
	}
	memset( &address, 0, sizeof( address ) );
	address.sin_family = AF_INET;
	address.sin_addr.s_addr = *(uint32_t *)h->h_addr_list[0];
	address.sin_port = htons( net_socksPort->integer );

	if ( connect( socks_socket, (struct sockaddr *)&address, sizeof( address ) ) == SOCKET_ERROR ) {
		Com_Printf( "NET_OpenSocks: connect: %s\n", NET_ErrorString() );
		return;
	}

	// send socks authentication handshake
	if ( *net_socksUsername->string || *net_socksPassword->string ) {
		rfc1929 = qtrue;
	}
	else {
		rfc1929 = qfalse;
	}

	buf[0] = 5;		// SOCKS version
	// method count
	if ( rfc1929 ) {
		buf[1] = 2;
		len = 4;
	}
	else {
		buf[1] = 1;
		len = 3;
	}
	buf[2] = 0;		// method #1 - method id #00: no authentication
	if ( rfc1929 ) {
		buf[2] = 2;		// method #2 - method id #02: username/password
	}
	if ( send( socks_socket, (const char *)buf, len, 0 ) == SOCKET_ERROR ) {
		Com_Printf( "NET_OpenSocks: send: %s\n", NET_ErrorString() );
		return;
	}

	// get the response
	len = recv( socks_socket, (char *)buf, 64, 0 );
	if ( len == SOCKET_ERROR ) {
		Com_Printf( "NET_OpenSocks: recv: %s\n", NET_ErrorString() );
		return;
	}
	if ( len != 2 || buf[0] != 5 ) {
		Com_Printf( "NET_OpenSocks: bad response\n" );
		return;
	}
	switch( buf[1] ) {
	case 0:	// no authentication
		break;
	case 2: // username/password authentication
		break;
	default:
		Com_Printf( "NET_OpenSocks: request denied\n" );
		return;
	}

	// do username/password authentication if needed
	if ( buf[1] == 2 ) {
		int		ulen;
		int		plen;

		// build the request
		ulen = strlen( net_socksUsername->string );
		plen = strlen( net_socksPassword->string );

		buf[0] = 1;		// username/password authentication version
		buf[1] = ulen;
		if ( ulen ) {
			memcpy( &buf[2], net_socksUsername->string, ulen );
		}
		buf[2 + ulen] = plen;
		if ( plen ) {
			memcpy( &buf[3 + ulen], net_socksPassword->string, plen );
		}

		// send it
		if ( send( socks_socket, (const char *)buf, 3 + ulen + plen, 0 ) == SOCKET_ERROR ) {
			Com_Printf( "NET_OpenSocks: send: %s\n", NET_ErrorString() );
			return;
		}

		// get the response
		len = recv( socks_socket, (char *)buf, 64, 0 );
		if ( len == SOCKET_ERROR ) {
			Com_Printf( "NET_OpenSocks: recv: %s\n", NET_ErrorString() );
			return;
		}
		if ( len != 2 || buf[0] != 1 ) {
			Com_Printf( "NET_OpenSocks: bad response\n" );
			return;
		}
		if ( buf[1] != 0 ) {
			Com_Printf( "NET_OpenSocks: authentication failed\n" );
			return;
		}
	}

	// send the UDP associate request
	buf[0] = 5;		// SOCKS version
	buf[1] = 3;		// command: UDP associate
	buf[2] = 0;		// reserved
	buf[3] = 1;		// address type: IPV4
	const uint32_t innadr = INADDR_ANY; // 0.0.0.0
	memcpy( &buf[4], &innadr, 4 );
	uint16_t networkOrderPort = htons( port );		// port
	memcpy( &buf[8], &networkOrderPort, 2 );
	if ( send( socks_socket, (const char *)buf, 10, 0 ) == SOCKET_ERROR ) {
		Com_Printf( "NET_OpenSocks: send: %s\n", NET_ErrorString() );
		return;
	}

	// get the response
	len = recv( socks_socket, (char *)buf, 64, 0 );
	if( len == SOCKET_ERROR ) {
		Com_Printf( "NET_OpenSocks: recv: %s\n", NET_ErrorString() );
		return;
	}
	if( len < 2 || buf[0] != 5 ) {
		Com_Printf( "NET_OpenSocks: bad response\n" );
		return;
	}
	// check completion code
	if( buf[1] != 0 ) {
		Com_Printf( "NET_OpenSocks: request denied: %i\n", buf[1] );
		return;
	}
	if( buf[3] != 1 ) {
		Com_Printf( "NET_OpenSocks: relay address is not IPV4: %i\n", buf[3] );
		return;
	}
	socksRelayAddr.sin_family = AF_INET;
	memcpy( &socksRelayAddr.sin_addr, &buf[4], 4 );
	memcpy( &socksRelayAddr.sin_port, &buf[8], 2 );
	memset( &socksRelayAddr.sin_zero, 0, 8 );

	usingSocks = qtrue;
}

/*
=====================
NET_GetLocalAddress
=====================
*/
#ifdef MACOS_X
// Don't do a forward mapping from the hostname of the machine to the IP.  The reason is that we might have obtained an IP address from DHCP and there might not be any name registered for the machine.  On Mac OS X, the machine name defaults to 'localhost' and NetInfo has 127.0.0.1 listed for this name.  Instead, we want to get a list of all the IP network interfaces on the machine.
// This code adapted from OmniNetworking.

#ifdef _SIZEOF_ADDR_IFREQ
	// tjw: OSX 10.4 does not have sa_len
	#define IFR_NEXT(ifr)	\
	((struct ifreq *) ((char *) ifr + _SIZEOF_ADDR_IFREQ(*ifr)))
#else
	// tjw: assume that once upon a time some version did have sa_len
	#define IFR_NEXT(ifr)	\
	((struct ifreq *) ((char *) (ifr) + sizeof(*(ifr)) + \
	Q_max(0, (int) (ifr)->ifr_addr.sa_len - (int) sizeof((ifr)->ifr_addr))))
#endif


void NET_GetLocalAddress( void ) {
	struct ifreq requestBuffer[MAX_IPS], *linkInterface, *inetInterface;
	struct ifconf ifc;
	struct ifreq ifr;
	struct sockaddr_dl *sdl;
	int interfaceSocket;
	int family;

	// Set this early so we can just return if there is an error
	numIP = 0;

	ifc.ifc_len = sizeof(requestBuffer);
	ifc.ifc_buf = (caddr_t)requestBuffer;

	// Since we get at this info via an ioctl, we need a temporary little socket.
	// This will only get AF_INET interfaces, but we probably don't care about
	// anything else.  If we do end up caring later, we should add a
	// ONAddressFamily and at a -interfaces method to it.
	family = AF_INET;
	if ((interfaceSocket = socket(family, SOCK_DGRAM, 0)) < 0) {
		Com_Printf("NET_GetLocalAddress: Unable to create temporary socket, errno = %d\n", errno);
		return;
	}

	if (ioctl(interfaceSocket, SIOCGIFCONF, &ifc) != 0) {
		Com_Printf("NET_GetLocalAddress: Unable to get list of network interfaces, errno = %d\n", errno);
		return;
	}

	linkInterface = (struct ifreq *) ifc.ifc_buf;
	while ((char *) linkInterface < &ifc.ifc_buf[ifc.ifc_len]) {
		unsigned int nameLength;

		// The ioctl returns both the entries having the address (AF_INET)
		// and the link layer entries (AF_LINK).  The AF_LINK entry has the
		// link layer address which contains the interface type.  This is the
		// only way I can see to get this information.  We cannot assume that
		// we will get bot an AF_LINK and AF_INET entry since the interface
		// may not be configured.  For example, if you have a 10Mb port on
		// the motherboard and a 100Mb card, you may not configure the
		// motherboard port.

		// For each AF_LINK entry...
		if (linkInterface->ifr_addr.sa_family == AF_LINK) {
			// if there is a matching AF_INET entry
			inetInterface = (struct ifreq *) ifc.ifc_buf;
			while ((char *) inetInterface < &ifc.ifc_buf[ifc.ifc_len]) {
				if (inetInterface->ifr_addr.sa_family == AF_INET &&
						!strncmp(inetInterface->ifr_name, linkInterface->ifr_name,
							sizeof(linkInterface->ifr_name))) {

					for (nameLength = 0; nameLength < IFNAMSIZ; nameLength++)
						if (!linkInterface->ifr_name[nameLength])
							break;

					sdl = (struct sockaddr_dl *)&linkInterface->ifr_addr;
					// Skip loopback interfaces
					if (sdl->sdl_type != IFT_LOOP) {
						// Get the local interface address
						strncpy(ifr.ifr_name, inetInterface->ifr_name, sizeof(ifr.ifr_name));
						if (ioctl(interfaceSocket, SIOCGIFADDR, (caddr_t)&ifr) < 0) {
							Com_Printf("NET_GetLocalAddress: Unable to get local address "
									"for interface '%s', errno = %d\n", inetInterface->ifr_name, errno);
						} else {
							struct sockaddr_in *sin;
							int ip;

							sin = (struct sockaddr_in *)&ifr.ifr_addr;

							ip = ntohl(sin->sin_addr.s_addr);
							localIP[ numIP ][0] = (ip >> 24) & 0xff;
							localIP[ numIP ][1] = (ip >> 16) & 0xff;
							localIP[ numIP ][2] = (ip >>  8) & 0xff;
							localIP[ numIP ][3] = (ip >>  0) & 0xff;
							Com_Printf( "IP: %i.%i.%i.%i (%s)\n",
									localIP[ numIP ][0], localIP[ numIP ][1],
									localIP[ numIP ][2], localIP[ numIP ][3],
									inetInterface->ifr_name);
							numIP++;
						}
					}

					// We will assume that there is only one AF_INET entry per AF_LINK entry.
					// What happens when we have an interface that has multiple IP addresses, or
					// can that even happen?
					// break;
				}
				inetInterface = IFR_NEXT(inetInterface);
			}
		}
		linkInterface = IFR_NEXT(linkInterface);
	}

	close(interfaceSocket);
}
#else
void NET_GetLocalAddress( void )
{
	char				hostname[256];
	struct hostent		*hostInfo;
	char				*p;
	int					ip;
	int					n;

    // Set this early so we can just return if there is an error
	numIP = 0;

	if( gethostname( hostname, 256 ) == SOCKET_ERROR ) {
		return;
	}

	hostInfo = gethostbyname( hostname );
	if( !hostInfo ) {
		return;
	}

	Com_Printf( "Hostname: %s\n", hostInfo->h_name );
	n = 0;
	while( ( p = hostInfo->h_aliases[n++] ) != NULL ) {
		Com_Printf( "Alias: %s\n", p );
	}

	if ( hostInfo->h_addrtype != AF_INET ) {
		return;
	}

	while( ( p = hostInfo->h_addr_list[numIP] ) != NULL && numIP < MAX_IPS ) {
		ip = ntohl( *(uint32_t *)p );
		localIP[ numIP ][0] = p[0];
		localIP[ numIP ][1] = p[1];
		localIP[ numIP ][2] = p[2];
		localIP[ numIP ][3] = p[3];
		Com_Printf( "IP: %i.%i.%i.%i\n", ( ip >> 24 ) & 0xff, ( ip >> 16 ) & 0xff, ( ip >> 8 ) & 0xff, ip & 0xff );
		numIP++;
	}
}
#endif

/*
====================
NET_OpenIP
====================
*/
void NET_OpenIP( void )
{
#ifdef __EMSCRIPTEN__
	Com_Printf( "WebTransport browser networking initialized.\n" );
	return;
#else
	int port = net_port->integer;
	int err;

	NET_GetLocalAddress();

	// automatically scan for a valid port, so multiple
	// dedicated servers can be started without requiring
	// a different net_port for each one

	if ( net_enabled->integer & NET_ENABLEV4 ) {
#if defined(OPENJK_DED_WEBTRANSPORT) && defined(DEDICATED)
		if ( net_wtEnable && net_wtEnable->integer ) {
			const char *bindIp = "0.0.0.0";
			if ( net_ip && net_ip->string && net_ip->string[0] && Q_stricmp( net_ip->string, "localhost" ) ) {
				bindIp = net_ip->string;
			}
			for ( int i = 0; i < 10; i++ ) {
				int tryPort = ( port == PORT_ANY ) ? 0 : ( port + i );
				OpenJkWtConfig cfg;
				memset( &cfg, 0, sizeof( cfg ) );
				cfg.bind_ip = bindIp;
				cfg.port = (uint16_t)tryPort;
				cfg.cert_path = net_wtCert ? net_wtCert->string : "";
				cfg.key_path = net_wtKey ? net_wtKey->string : "";
				cfg.dev_cert_path = net_wtDevCert ? net_wtDevCert->string : "";
				cfg.dev_key_path = net_wtDevKey ? net_wtDevKey->string : "";
				cfg.dev_hash_file = net_wtDevHashFile ? net_wtDevHashFile->string : "";
				cfg.san_ips = net_wtSanIps ? net_wtSanIps->string : "";
				cfg.san_dns = net_wtSanDns ? net_wtSanDns->string : "";
				cfg.allow_origins = net_wtAllowOrigins ? net_wtAllowOrigins->string : "";
				cfg.max_sessions = ( net_wtMaxSessions && net_wtMaxSessions->integer > 0 )
					? (uint32_t)net_wtMaxSessions->integer
					: 128u;
				cfg.stateless_reset_key = net_wtResetKey ? net_wtResetKey->string : "";

				char errBuf[512];
				errBuf[0] = '\0';
				Com_Printf( "Opening single-socket UDP + WebTransport server: %s:%i\n", bindIp, tryPort );
				wt_handle = openjk_wt_start( &cfg, errBuf, sizeof( errBuf ) );
				if ( wt_handle != NULL ) {
					wt_wake_fd = openjk_wt_wake_fd( wt_handle );
					OpenJkWtStats st;
					memset( &st, 0, sizeof( st ) );
					openjk_wt_get_stats( wt_handle, &st );
					Cvar_SetValue( "net_port", st.bound_port );
					Com_Printf(
						"Embedded WebTransport active on %s:%u (single UDP socket, max_sessions=%u, cert_sha256=%s)\n",
						bindIp,
						(unsigned)st.bound_port,
						(unsigned)st.max_sessions,
						st.cert_sha256_b64
					);
					break;
				}
				Com_Printf( "WARNING: openjk_wt_start(%s:%i) failed: %s\n", bindIp, tryPort, errBuf );
				if ( port == PORT_ANY || !strstr( errBuf, "in use" ) ) {
					break;
				}
			}
			if ( wt_handle == NULL ) {
				Com_Printf( "WARNING: Couldn't start embedded single-socket WebTransport server.\n" );
			}
		} else
#endif
		{
			for ( int i=0 ; i < 10 ; i++ ) {
				ip_socket = NET_IPSocket( net_ip->string, port + i, &err );
				if ( ip_socket != INVALID_SOCKET ) {
					Cvar_SetValue( "net_port", port + i );

					if ( net_socksEnabled->integer )
						NET_OpenSocks( port + i );
					break;
				}
				else {
					if ( err == EAFNOSUPPORT )
						break;
				}
			}
			if ( ip_socket == INVALID_SOCKET )
				Com_Printf( "WARNING: Couldn't bind to a v4 ip address.\n");
		}
	}

	if ( net_wtProxyPort && net_wtProxyPort->integer > 0 && net_wtProxyPort->integer <= 65535 ) {
		wt_proxy_socket = NET_WTProxySocket( net_wtProxyPort->integer, &err );
	}
#endif
}

//===================================================================

/*
====================
NET_GetCvars
====================
*/
static qboolean NET_GetCvars( void ) {
	int	modified = 0;

	net_enabled = Cvar_Get( "net_enabled", "1", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified = net_enabled->modified;
	net_enabled->modified = qfalse;

	net_forcenonlocal = Cvar_Get( "net_forcenonlocal", "0", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_forcenonlocal->modified;
	net_forcenonlocal->modified = qfalse;

	net_ip = Cvar_Get( "net_ip", "localhost", CVAR_LATCH );
	modified += net_ip->modified;
	net_ip->modified = qfalse;

	net_port = Cvar_Get( "net_port", XSTRING( PORT_SERVER ), CVAR_LATCH );
	modified += net_port->modified;
	net_port->modified = qfalse;

#ifndef __EMSCRIPTEN__
	net_wtProxyPort = Cvar_Get( "net_wtProxyPort", "0", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_wtProxyPort->modified;
	net_wtProxyPort->modified = qfalse;
#endif
#if defined(OPENJK_DED_WEBTRANSPORT) && defined(DEDICATED)
	net_wtEnable = Cvar_Get( "net_wtEnable", "0", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_wtEnable->modified;
	net_wtEnable->modified = qfalse;

	net_wtCert = Cvar_Get( "net_wtCert", "", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_wtCert->modified;
	net_wtCert->modified = qfalse;

	net_wtKey = Cvar_Get( "net_wtKey", "", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_wtKey->modified;
	net_wtKey->modified = qfalse;

	net_wtDevCert = Cvar_Get( "net_wtDevCert", ".wt-dev-cert.pem", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_wtDevCert->modified;
	net_wtDevCert->modified = qfalse;

	net_wtDevKey = Cvar_Get( "net_wtDevKey", ".wt-dev-key.pem", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_wtDevKey->modified;
	net_wtDevKey->modified = qfalse;

	net_wtDevHashFile = Cvar_Get( "net_wtDevHashFile", ".wt-dev-cert-hash.json", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_wtDevHashFile->modified;
	net_wtDevHashFile->modified = qfalse;

	net_wtSanIps = Cvar_Get( "net_wtSanIps", "", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_wtSanIps->modified;
	net_wtSanIps->modified = qfalse;

	net_wtSanDns = Cvar_Get( "net_wtSanDns", "", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_wtSanDns->modified;
	net_wtSanDns->modified = qfalse;

	net_wtAllowOrigins = Cvar_Get( "net_wtAllowOrigins", "", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_wtAllowOrigins->modified;
	net_wtAllowOrigins->modified = qfalse;

	net_wtMaxSessions = Cvar_Get( "net_wtMaxSessions", "128", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_wtMaxSessions->modified;
	net_wtMaxSessions->modified = qfalse;

	net_wtResetKey = Cvar_Get( "net_wtResetKey", "", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_wtResetKey->modified;
	net_wtResetKey->modified = qfalse;
#endif

	net_socksEnabled = Cvar_Get( "net_socksEnabled", "0", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_socksEnabled->modified;
	net_socksEnabled->modified = qfalse;

	net_socksServer = Cvar_Get( "net_socksServer", "", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_socksServer->modified;
	net_socksServer->modified = qfalse;

	net_socksPort = Cvar_Get( "net_socksPort", "1080", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_socksPort->modified;
	net_socksPort->modified = qfalse;

	net_socksUsername = Cvar_Get( "net_socksUsername", "", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_socksUsername->modified;
	net_socksUsername->modified = qfalse;

	net_socksPassword = Cvar_Get( "net_socksPassword", "", CVAR_LATCH | CVAR_ARCHIVE_ND );
	modified += net_socksPassword->modified;
	net_socksPassword->modified = qfalse;

	net_dropsim = Cvar_Get( "net_dropsim", "", CVAR_TEMP);

	return modified ? qtrue : qfalse;
}

/*
====================
NET_Config
====================
*/
void NET_Config( qboolean enableNetworking ) {
	qboolean	modified;
	qboolean	stop;
	qboolean	start;

	// get any latched changes to cvars
	modified = NET_GetCvars();

	if ( !net_enabled->integer )
		enableNetworking = qfalse;

	// if enable state is the same and no cvars were modified, we have nothing to do
	if ( enableNetworking == networkingEnabled && !modified )
		return;

	if ( enableNetworking == networkingEnabled ) {
		if ( enableNetworking ) {
			stop = qtrue;
			start = qtrue;
		}
		else {
			stop = qfalse;
			start = qfalse;
		}
	}
	else {
		if ( enableNetworking ) {
			stop = qfalse;
			start = qtrue;
		}
		else {
			stop = qtrue;
			start = qfalse;
		}
		networkingEnabled = enableNetworking;
	}

	if ( stop ) {
		if ( ip_socket != INVALID_SOCKET ) {
			closesocket( ip_socket );
			ip_socket = INVALID_SOCKET;
		}

		if ( socks_socket != INVALID_SOCKET ) {
			closesocket( socks_socket );
			socks_socket = INVALID_SOCKET;
		}
#ifndef __EMSCRIPTEN__
		if ( wt_proxy_socket != INVALID_SOCKET ) {
			closesocket( wt_proxy_socket );
			wt_proxy_socket = INVALID_SOCKET;
		}
		memset( wtPeers, 0, sizeof( wtPeers ) );
#endif
#if defined(OPENJK_DED_WEBTRANSPORT) && defined(DEDICATED)
		if ( wt_handle != NULL ) {
			openjk_wt_stop( wt_handle );
			wt_handle = NULL;
			wt_wake_fd = INVALID_SOCKET;
		}
#endif
	}

	if ( start ) {
		if ( net_enabled->integer )
			NET_OpenIP();
	}
}

/*
====================
NET_Init
====================
*/
void NET_Init( void ) {
#ifdef _WIN32
	int r = WSAStartup( MAKEWORD( 1, 1 ), &winsockdata );
	if( r ) {
		Com_Printf( "WARNING: Winsock initialization failed, returned %d\n", r );
		return;
	}

	winsockInitialized = qtrue;
	Com_Printf( "Winsock Initialized\n" );
#endif

	NET_Config( qtrue );

	Cmd_AddCommand ("net_restart", NET_Restart_f, "Restart the networking sub-system" );
#if defined(OPENJK_DED_WEBTRANSPORT) && defined(DEDICATED)
	Cmd_AddCommand ("wt_status", NET_WTStatus_f, "Show embedded single-socket WebTransport status and counters" );
#endif
}

/*
====================
NET_Shutdown
====================
*/
void NET_Shutdown( void ) {
	if ( !networkingEnabled ) {
		return;
	}

	NET_Config( qfalse );
#ifdef _WIN32
	WSACleanup();
	winsockInitialized = qfalse;
#endif
}

/*
====================
NET_Event

Called from NET_Sleep which uses select() to determine which sockets have seen action.
====================
*/

void NET_Event(fd_set *fdr)
{
	byte bufData[MAX_MSGLEN + 1];
	netadr_t from;
	msg_t netmsg;

	while(1)
	{
		MSG_Init(&netmsg, bufData, sizeof(bufData));

		if(NET_GetPacket(&from, &netmsg, fdr))
		{
			if(net_dropsim->value > 0.0f && net_dropsim->value <= 100.0f)
			{
				// com_dropsim->value percent of incoming packets get dropped.
				if(rand() < (int) (((double) RAND_MAX) / 100.0 * (double) net_dropsim->value))
					continue;          // drop this packet
			}

			if(com_sv_running->integer)
				Com_RunAndTimeServerPacket(&from, &netmsg);
			else
				CL_PacketEvent(&from, &netmsg);
		}
		else
			break;
	}
}

/*
====================
NET_Sleep

sleeps msec or until net socket is ready
====================
*/
void NET_Sleep( int msec ) {
	struct timeval timeout;
	fd_set	fdset;
	int retval;
	SOCKET highestfd = INVALID_SOCKET;

	if (msec < 0)
		msec = 0;

	FD_ZERO(&fdset);
	if (ip_socket != INVALID_SOCKET) {
		FD_SET(ip_socket, &fdset); // network socket
		highestfd = ip_socket;
	}
#ifndef __EMSCRIPTEN__
	if (wt_proxy_socket != INVALID_SOCKET) {
		FD_SET(wt_proxy_socket, &fdset);
		if (wt_proxy_socket > highestfd) {
			highestfd = wt_proxy_socket;
		}
	}
#endif
#if defined(OPENJK_DED_WEBTRANSPORT) && defined(DEDICATED)
	if (wt_handle != NULL && wt_wake_fd != INVALID_SOCKET && wt_wake_fd < FD_SETSIZE) {
		FD_SET(wt_wake_fd, &fdset);
		if (wt_wake_fd > highestfd) {
			highestfd = wt_wake_fd;
		}
	}
#endif

#ifdef _WIN32
	if(highestfd == INVALID_SOCKET)
	{
		// windows ain't happy when select is called without valid FDs

		SleepEx(msec, 0);
		return;
	}
#endif

	timeout.tv_sec = msec/1000;
	timeout.tv_usec = (msec%1000)*1000;

	retval = select(highestfd + 1, &fdset, NULL, NULL, &timeout);

	if(retval == SOCKET_ERROR) {
		if (socketError != EINTR) {
			Com_Printf("Warning: select() syscall failed: %s\n", NET_ErrorString());
		}
	}
	else if(retval > 0) {
#if defined(OPENJK_DED_WEBTRANSPORT) && defined(DEDICATED)
		if (wt_handle != NULL && wt_wake_fd != INVALID_SOCKET && FD_ISSET(wt_wake_fd, &fdset)) {
			openjk_wt_clear_wake(wt_handle);
		}
#endif
		NET_Event(&fdset);
	}
}

/*
====================
NET_IsWebTransportAdr
====================
*/
qboolean NET_IsWebTransportAdr( const netadr_t *adr ) {
#ifndef __EMSCRIPTEN__
	if ( !adr || adr->type != NA_IP ) {
		return qfalse;
	}
	if ( wt_proxy_socket != INVALID_SOCKET && WT_FindPeer( adr->ip, adr->port ) ) {
		return qtrue;
	}
#if defined(OPENJK_DED_WEBTRANSPORT) && defined(DEDICATED)
	if ( wt_handle != NULL ) {
		return (qboolean)( openjk_wt_is_session( wt_handle, adr->ip, ntohs( adr->port ) ) != 0 );
	}
#endif
#else
	(void)adr;
#endif
	return qfalse;
}

/*
====================
NET_WTClientSupportsDgramFrag
====================
*/
qboolean NET_WTClientSupportsDgramFrag( const netadr_t *adr ) {
#ifndef __EMSCRIPTEN__
	if ( !adr || adr->type != NA_IP ) {
		return qfalse;
	}
#if defined(OPENJK_DED_WEBTRANSPORT) && defined(DEDICATED)
	if ( wt_handle != NULL ) {
		return (qboolean)( openjk_wt_supports_dgram_frag( wt_handle, adr->ip, ntohs( adr->port ) ) != 0 );
	}
#endif
#else
	(void)adr;
#endif
	return qfalse;
}

/*
====================
NET_WTBypassNetchanFrag
====================
*/
qboolean NET_WTBypassNetchanFrag( const netadr_t *adr ) {
#ifndef __EMSCRIPTEN__
	if ( !adr || adr->type != NA_IP ) {
		return qfalse;
	}
	if ( wt_proxy_socket != INVALID_SOCKET && WT_FindPeer( adr->ip, adr->port ) ) {
		return qtrue;
	}
#if defined(OPENJK_DED_WEBTRANSPORT) && defined(DEDICATED)
	if ( wt_handle != NULL ) {
		return (qboolean)( openjk_wt_supports_dgram_frag( wt_handle, adr->ip, ntohs( adr->port ) ) != 0 );
	}
#endif
#else
	(void)adr;
#endif
	return qfalse;
}

/*
====================
NET_Restart_f
====================
*/
void NET_Restart_f( void ) {
	NET_Config( qtrue );
}
