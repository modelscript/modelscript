// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI PAL capability: sockets. WASI Preview 1 can only accept on pre-opened listening sockets
// (e.g. `wasmtime --tcplisten`) and send / receive on connected descriptors; it cannot connect.
import { SCRATCH_COUNT, SCRATCH_DESCRIPTOR, SCRATCH_IOVEC } from "@modelscript/std/sys/pal";

@external("wasi_snapshot_preview1", "sock_accept")
@alloc(NoRetain)
declare function wasiSockAccept(fd: i32, flags: i32, outFd: usize): i32;

@external("wasi_snapshot_preview1", "sock_recv")
@alloc(NoRetain)
declare function wasiSockRecv(fd: i32, iovs: usize, iovsLen: i32, riFlags: i32, nread: usize, roFlags: usize): i32;

@external("wasi_snapshot_preview1", "sock_send")
@alloc(NoRetain)
declare function wasiSockSend(fd: i32, iovs: usize, iovsLen: i32, siFlags: i32, nwritten: usize): i32;

@external("wasi_snapshot_preview1", "sock_shutdown")
@alloc(NoRetain)
declare function wasiSockShutdown(fd: i32, how: i32): i32;

@external("env", "ms_net_tcp_connect")
@alloc(NoRetain)
declare function hostNetTcpConnect(ip: u32, port: i32): i32;

@external("env", "ms_net_tcp_bind")
@alloc(NoRetain)
declare function hostNetTcpBind(ip: u32, port: i32, backlog: i32): i32;

@external("env", "ms_net_local_port")
@alloc(NoRetain)
declare function hostNetLocalPort(fd: i32): i32;

@external("env", "ms_net_udp_bind")
@alloc(NoRetain)
declare function hostNetUdpBind(ip: u32, port: i32): i32;

@external("env", "ms_net_udp_send_to")
@alloc(NoRetain)
declare function hostNetUdpSendTo(fd: i32, ptr: usize, len: usize, ip: u32, port: i32): i32;

@external("env", "ms_net_udp_recv_from")
@alloc(NoRetain)
declare function hostNetUdpRecvFrom(fd: i32, ptr: usize, len: usize, outIpPtr: usize, outPortPtr: usize): i32;

@external("env", "ms_net_resolve_ipv4")
@alloc(NoRetain)
declare function hostNetResolveIpv4(hostPtr: usize, hostLen: i32): i64;

export enum ShutdownHow {
  Read = 1,
  Write = 2,
  Both = 3,
}

// Dedicated scratch slot for sock_recv ro_flags (above SCRATCH_WIDE at 40..47, below SCRATCH_RECORD at 64).
const SCRATCH_ROFLAGS: usize = 48;

// Accepts one connection on a listening descriptor. Returns the connection descriptor or `-errno`.
export function acceptConnection(listener: i32): i32 {
  unsafe {
    let fdAddr = __stackAlloc(8);
    let err = wasiSockAccept(listener, 0, fdAddr);
    if (err != 0) return -err;
    return (fdAddr as i32*)[0];
  }
}

// Receives up to `len` bytes. Returns the byte count (0 = peer closed) or `-errno`.
export function receiveSocket(socket: i32, ptr: usize, len: usize): i32 {
  if (len == 0) return 0;
  unsafe {
    let iovAddr = __stackAlloc(16);
    let countAddr = iovAddr + 8;
    let roFlagsAddr = iovAddr + 12;
    let iov = iovAddr as i32*;
    iov[0] = ptr as i32;
    iov[1] = len as i32;
    let err = wasiSockRecv(socket, iovAddr, 1, 0, countAddr, roFlagsAddr);
    if (err != 0) return -err;
    return (countAddr as i32*)[0];
  }
}

// Sends the whole range, retrying partial sends. Returns bytes sent or `-errno`.
export function sendSocket(socket: i32, ptr: usize, len: usize): i32 {
  let sent: usize = 0;
  unsafe {
    let iovAddr = __stackAlloc(16);
    let countAddr = iovAddr + 8;
    let iov = iovAddr as i32*;
    while (sent < len) {
      iov[0] = (ptr + sent) as i32;
      iov[1] = (len - sent) as i32;
      let err = wasiSockSend(socket, iovAddr, 1, 0, countAddr);
      if (err != 0) return -err;
      let n = (countAddr as i32*)[0];
      if (n <= 0) break;
      sent += n as usize;
    }
  }
  return sent as i32;
}

export function shutdownSocket(socket: i32, how: i32): i32 {
  unsafe {
    return -wasiSockShutdown(socket, how);
  }
}

// Opens a TCP connection to host-order IPv4 `ip` and `port`. Returns fd or `-errno`.
export function connectTcp(ip: u32, port: i32): i32 {
  unsafe {
    return hostNetTcpConnect(ip, port);
  }
}

// Binds and listens on a TCP socket at host-order IPv4 `ip` and `port`. Returns fd or `-errno`.
export function bindTcp(ip: u32, port: i32, backlog: i32): i32 {
  unsafe {
    return hostNetTcpBind(ip, port, backlog);
  }
}

// Queries the local bound port of a socket descriptor. Returns port or `-errno`.
export function getSocketLocalPort(fd: i32): i32 {
  unsafe {
    return hostNetLocalPort(fd);
  }
}

// Binds a UDP socket at host-order IPv4 `ip` and `port`. Returns fd or `-errno`.
export function bindUdp(ip: u32, port: i32): i32 {
  unsafe {
    return hostNetUdpBind(ip, port);
  }
}

// Sends a UDP datagram to host-order IPv4 `ip` and `port`. Returns byte count or `-errno`.
export function sendUdpTo(fd: i32, ptr: usize, len: usize, ip: u32, port: i32): i32 {
  unsafe {
    return hostNetUdpSendTo(fd, ptr, len, ip, port);
  }
}

// Receives a UDP datagram, optionally writing host-order sender IP/port when non-zero pointers are given.
export function receiveUdpFrom(fd: i32, ptr: usize, len: usize, outIpPtr: usize, outPortPtr: usize): i32 {
  unsafe {
    return hostNetUdpRecvFrom(fd, ptr, len, outIpPtr, outPortPtr);
  }
}

// Resolves hostname or dotted-quad IPv4 `hostPtr[0..hostLen]`. Returns host-order u32 (`>= 0`) or `-errno`.
export function resolveIpv4(hostPtr: usize, hostLen: usize): i64 {
  unsafe {
    return hostNetResolveIpv4(hostPtr, hostLen as i32);
  }
}
