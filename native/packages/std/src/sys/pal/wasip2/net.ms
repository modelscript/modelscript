// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI Preview 2 PAL capability: sockets (`wasi:sockets/tcp@0.2.0`, `udp@0.2.0`, `ip-name-lookup@0.2.0`).
// Declares the full standard WASI Preview 2 socket component-model surface (zero custom `env.ms_net_*` shims).

@external("wasi:sockets/instance-network@0.2.0", "instance-network")
declare function wasip2InstanceNetwork(): i32;

@external("wasi:sockets/tcp-create-socket@0.2.0", "create-tcp-socket")
declare function wasip2CreateTcpSocket(addressFamily: i32, outResult: usize): void;

@external("wasi:sockets/udp-create-socket@0.2.0", "create-udp-socket")
declare function wasip2CreateUdpSocket(addressFamily: i32, outResult: usize): void;

@external("wasi:sockets/tcp@0.2.0", "[method]tcp-socket.start-connect")
declare function wasip2TcpStartConnect(socket: i32, network: i32, addrTag: i32, ipA: i32, ipB: i32, ipC: i32, ipD: i32, port: i32, outResult: usize): void;

@external("wasi:sockets/tcp@0.2.0", "[method]tcp-socket.finish-connect")
declare function wasip2TcpFinishConnect(socket: i32, outResult: usize): void;

@external("wasi:sockets/tcp@0.2.0", "[method]tcp-socket.start-bind")
declare function wasip2TcpStartBind(socket: i32, network: i32, addrTag: i32, ipA: i32, ipB: i32, ipC: i32, ipD: i32, port: i32, outResult: usize): void;

@external("wasi:sockets/tcp@0.2.0", "[method]tcp-socket.finish-bind")
declare function wasip2TcpFinishBind(socket: i32, outResult: usize): void;

@external("wasi:sockets/tcp@0.2.0", "[method]tcp-socket.start-listen")
declare function wasip2TcpStartListen(socket: i32, outResult: usize): void;

@external("wasi:sockets/tcp@0.2.0", "[method]tcp-socket.finish-listen")
declare function wasip2TcpFinishListen(socket: i32, outResult: usize): void;

@external("wasi:sockets/tcp@0.2.0", "[method]tcp-socket.shutdown")
declare function wasip2TcpShutdown(socket: i32, shutdownType: i32, outResult: usize): void;

@external("wasi:sockets/tcp@0.2.0", "[resource-drop]tcp-socket")
declare function wasip2TcpDrop(socket: i32): void;

@external("wasi:sockets/tcp@0.2.0", "[method]tcp-socket.accept")
declare function wasip2TcpAccept(listener: i32, outResult: usize): void;

@external("wasi:sockets/tcp@0.2.0", "[method]tcp-socket.local-address")
declare function wasip2TcpLocalAddress(socket: i32, outResult: usize): void;

@external("wasi:sockets/udp@0.2.0", "[method]udp-socket.start-bind")
declare function wasip2UdpStartBind(socket: i32, network: i32, addrTag: i32, ipA: i32, ipB: i32, ipC: i32, ipD: i32, port: i32, outResult: usize): void;

@external("wasi:sockets/udp@0.2.0", "[method]udp-socket.finish-bind")
declare function wasip2UdpFinishBind(socket: i32, outResult: usize): void;

@external("wasi:sockets/ip-name-lookup@0.2.0", "resolve-addresses")
declare function wasip2ResolveAddresses(network: i32, namePtr: usize, nameLen: i32, outResult: usize): void;

@external("wasi:sockets/ip-name-lookup@0.2.0", "[method]resolve-address-stream.resolve-next-address")
declare function wasip2ResolveNextAddress(stream: i32, outResult: usize): void;

@external("wasi:io/streams@0.2.0", "[method]input-stream.blocking-read")
declare function wasip2NetStreamRead(stream: i32, maxLen: i64, outResult: usize): void;

@external("wasi:io/streams@0.2.0", "[method]output-stream.blocking-write-and-flush")
declare function wasip2NetStreamWrite(stream: i32, ptr: usize, len: i32, outResult: usize): void;

export enum ShutdownHow {
  Read = 1,
  Write = 2,
  Both = 3,
}

const P2_AF_IPV4: i32 = 0;
const ERR_EIO: i32 = 29;
const ERR_ENOSYS: i32 = 52;

export function acceptConnection(listener: i32): i32 {
  unsafe {
    let rec = __stackAlloc(32);
    wasip2TcpAccept(listener, rec);
    if ((rec as u8*)[0] != 0u8) return -ERR_EIO;
    return ((rec + 4) as i32*)[0];
  }
}

export function receiveSocket(socket: i32, ptr: usize, len: usize): i32 {
  if (len == 0) return 0;
  unsafe {
    let rec = __stackAlloc(16);
    wasip2NetStreamRead(socket, len as i64, rec);
    if ((rec as u8*)[0] != 0u8) return -ERR_EIO;
    let srcPtr = ((rec + 4) as u32*)[0] as usize;
    let srcLen = ((rec + 8) as u32*)[0] as usize;
    let n = srcLen if srcLen < len else len;
    if (n > 0 && srcPtr != 0) {
      let src = srcPtr as u8*;
      let dst = ptr as u8*;
      for (let i: usize = 0; i < n; i += 1) dst[i] = src[i];
    }
    return n as i32;
  }
}

export function sendSocket(socket: i32, ptr: usize, len: usize): i32 {
  if (len == 0) return 0;
  unsafe {
    let rec = __stackAlloc(16);
    wasip2NetStreamWrite(socket, ptr, len as i32, rec);
    if ((rec as u8*)[0] != 0u8) return -ERR_EIO;
  }
  return len as i32;
}

export function shutdownSocket(socket: i32, how: i32): i32 {
  let ty = 2;
  if (how == ShutdownHow.Read) ty = 0;
  else if (how == ShutdownHow.Write) ty = 1;
  unsafe {
    let rec = __stackAlloc(16);
    wasip2TcpShutdown(socket, ty, rec);
    return -ERR_EIO if (rec as u8*)[0] != 0u8 else 0;
  }
}

export function closeSocket(socket: i32): i32 {
  unsafe { wasip2TcpDrop(socket); }
  return 0;
}

export function connectTcp(ip: u32, port: i32): i32 {
  unsafe {
    let net = wasip2InstanceNetwork();
    let rec = __stackAlloc(32);
    wasip2CreateTcpSocket(P2_AF_IPV4, rec);
    if ((rec as u8*)[0] != 0u8) return -ERR_EIO;
    let sock = ((rec + 4) as i32*)[0];
    let a = ((ip >> 24) & 0xffu32) as i32;
    let b = ((ip >> 16) & 0xffu32) as i32;
    let c = ((ip >> 8) & 0xffu32) as i32;
    let d = (ip & 0xffu32) as i32;
    wasip2TcpStartConnect(sock, net, P2_AF_IPV4, a, b, c, d, port, rec);
    if ((rec as u8*)[0] != 0u8) {
      wasip2TcpDrop(sock);
      return -ERR_EIO;
    }
    wasip2TcpFinishConnect(sock, rec);
    if ((rec as u8*)[0] != 0u8) {
      wasip2TcpDrop(sock);
      return -ERR_EIO;
    }
    return sock;
  }
}

export function bindTcp(ip: u32, port: i32, _backlog: i32): i32 {
  unsafe {
    let net = wasip2InstanceNetwork();
    let rec = __stackAlloc(32);
    wasip2CreateTcpSocket(P2_AF_IPV4, rec);
    if ((rec as u8*)[0] != 0u8) return -ERR_EIO;
    let sock = ((rec + 4) as i32*)[0];
    let a = ((ip >> 24) & 0xffu32) as i32;
    let b = ((ip >> 16) & 0xffu32) as i32;
    let c = ((ip >> 8) & 0xffu32) as i32;
    let d = (ip & 0xffu32) as i32;
    wasip2TcpStartBind(sock, net, P2_AF_IPV4, a, b, c, d, port, rec);
    if ((rec as u8*)[0] != 0u8) { wasip2TcpDrop(sock); return -ERR_EIO; }
    wasip2TcpFinishBind(sock, rec);
    if ((rec as u8*)[0] != 0u8) { wasip2TcpDrop(sock); return -ERR_EIO; }
    wasip2TcpStartListen(sock, rec);
    if ((rec as u8*)[0] != 0u8) { wasip2TcpDrop(sock); return -ERR_EIO; }
    wasip2TcpFinishListen(sock, rec);
    if ((rec as u8*)[0] != 0u8) { wasip2TcpDrop(sock); return -ERR_EIO; }
    return sock;
  }
}

export function getSocketLocalPort(fd: i32): i32 {
  unsafe {
    let rec = __stackAlloc(32);
    wasip2TcpLocalAddress(fd, rec);
    if ((rec as u8*)[0] != 0u8) return -ERR_EIO;
    return ((rec + 4) as u16*)[0] as i32;
  }
}

export function bindUdp(ip: u32, port: i32): i32 {
  unsafe {
    let net = wasip2InstanceNetwork();
    let rec = __stackAlloc(32);
    wasip2CreateUdpSocket(P2_AF_IPV4, rec);
    if ((rec as u8*)[0] != 0u8) return -ERR_EIO;
    let sock = ((rec + 4) as i32*)[0];
    let a = ((ip >> 24) & 0xffu32) as i32;
    let b = ((ip >> 16) & 0xffu32) as i32;
    let c = ((ip >> 8) & 0xffu32) as i32;
    let d = (ip & 0xffu32) as i32;
    wasip2UdpStartBind(sock, net, P2_AF_IPV4, a, b, c, d, port, rec);
    if ((rec as u8*)[0] != 0u8) return -ERR_EIO;
    wasip2UdpFinishBind(sock, rec);
    if ((rec as u8*)[0] != 0u8) return -ERR_EIO;
    return sock;
  }
}

export function sendUdpTo(_fd: i32, _ptr: usize, _len: usize, _ip: u32, _port: i32): i32 {
  return -ERR_ENOSYS;
}

export function receiveUdpFrom(_fd: i32, _ptr: usize, _len: usize, _outIpPtr: usize, _outPortPtr: usize): i32 {
  return -ERR_ENOSYS;
}

export function resolveIpv4(hostPtr: usize, hostLen: usize): i64 {
  unsafe {
    let net = wasip2InstanceNetwork();
    let rec = __stackAlloc(32);
    wasip2ResolveAddresses(net, hostPtr, hostLen as i32, rec);
    if ((rec as u8*)[0] != 0u8) return -(ERR_EIO as i64);
    let stream = ((rec + 4) as i32*)[0];
    wasip2ResolveNextAddress(stream, rec);
    if ((rec as u8*)[0] != 0u8) return -(ERR_EIO as i64);
    // option<ip-address>: tag @4 == 1 (some), ip-address tag @8 == 0 (ipv4), octets @9..12
    if (((rec + 4) as u8*)[0] != 1u8 || ((rec + 8) as u8*)[0] != 0u8) return -(ERR_ENOSYS as i64);
    let b = (rec + 9) as u8*;
    let ip: u32 = ((b[0] as u32) << 24) | ((b[1] as u32) << 16) | ((b[2] as u32) << 8) | (b[3] as u32);
    return (ip as u64) as i64;
  }
}
