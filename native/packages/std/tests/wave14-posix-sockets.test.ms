// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads --shared-memory
// Track 14A — Hosted C23 POSIX TCP/UDP Sockets loopback tests.
// On WASI Preview 1 hosts without socket creation, binds throw `ErrorKind.Unsupported` and skip cleanly.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { Atomic } from "@modelscript/std/sync/atomic";
import { SocketAddress } from "@modelscript/std/net/address";
import { TcpListener, TcpStream } from "@modelscript/std/net/tcp";
import { UdpSocket } from "@modelscript/std/net/udp";
import { ErrorKind } from "@modelscript/std/core/error";

function bytesEq(a: u8*, b: u8*, len: usize): bool {
  for (let i: usize = 0; i < len; i += 1) {
    unsafe { if (a[i] != b[i]) return false; }
  }
  return true;
}

class TcpClientState {
  port: i32;
  done: Atomic<i32>;
  err: Atomic<i32>;

  constructor(port: i32) {
    this.port = port;
    this.done = new Atomic<i32>(0);
    this.err = new Atomic<i32>(0);
  }
}

function tcpClientWorker(arg: usize): void {
  let st: TcpClientState;
  unsafe { st = arg as TcpClientState; }
  let rx: u8*;
  unsafe { rx = alloc(16) as u8*; }
  let stream = TcpStream.connect(SocketAddress.loopback(st.port)) catch (e) {
    st.err.store(100 + e.kind);
    st.done.store(1);
    atomicNotify(st.done.cell, 1);
    return;
  };
  let msg = "ping1234" as u8*;
  let sent = stream.write(msg, 8) catch (e) {
    st.err.store(110 + e.kind);
    stream.close() catch (ce) {};
    st.done.store(1);
    atomicNotify(st.done.cell, 1);
    return;
  };
  if (sent != 8) {
    st.err.store(1);
  } else {
    let got: i32 = 0;
    let readFailed = false;
    while (got < 8) {
      let n = stream.read(rx + (got as usize), (8 - got) as usize) catch (e) {
        st.err.store(120 + e.kind);
        readFailed = true;
        break;
      };
      if (n <= 0) break;
      got += n;
    }
    if (!readFailed && (got != 8 || !bytesEq(rx, "pong5678" as u8*, 8))) {
      st.err.store(2);
    }
  }
  stream.close() catch (e) {
    if (st.err.load() == 0) st.err.store(130 + e.kind);
  };
  st.done.store(1);
  atomicNotify(st.done.cell, 1);
}

export function test_tcp_loopback_echo(): i32 {
  arenaInit(16);
  let l = TcpListener.bind(SocketAddress.loopback(0)) catch (e) {
    if (e.kind == ErrorKind.Unsupported as i32) return 0;
    return 1;
  };
  let port = l.localPort() catch (e) {
    l.close() catch (ce) {};
    return 2;
  };
  if (port <= 0) {
    l.close() catch (ce) {};
    return 2;
  }

  let st = new TcpClientState(port);
  let tid = threadSpawn(tcpClientWorker, 0, st);
  if (tid <= 0) {
    l.close() catch (ce) {};
    return 3;
  }

  let serverErr = 0;
  let rx: u8*;
  unsafe { rx = alloc(16) as u8*; }
  let conn = l.accept() catch (e) {
    serverErr = 6;
    l.close() catch (ce) {};
    while (true) {
      let cur = st.done.load();
      if (cur != 0) break;
      atomicWait32(st.done.cell, cur, -1);
    }
    return serverErr;
  };
  let got: i32 = 0;
  while (got < 8) {
    let n = conn.read(rx + (got as usize), (8 - got) as usize) catch (e) {
      serverErr = 6;
      break;
    };
    if (n <= 0) break;
    got += n;
  }
  if (serverErr == 0) {
    if (got != 8 || !bytesEq(rx, "ping1234" as u8*, 8)) {
      serverErr = 4;
    } else {
      let sent = conn.write("pong5678" as u8*, 8) catch (e) {
        serverErr = 5;
        0;
      };
      if (serverErr == 0 && sent != 8) serverErr = 5;
    }
  }
  conn.close() catch (e) {
    if (serverErr == 0) serverErr = 6;
  };
  l.close() catch (e) {
    if (serverErr == 0) serverErr = 6;
  };

  while (true) {
    let cur = st.done.load();
    if (cur != 0) break;
    atomicWait32(st.done.cell, cur, -1);
  }
  if (serverErr != 0) return serverErr;
  if (st.err.load() != 0) return 7;
  return 0;
}

export function test_udp_loopback_datagram(): i32 {
  arenaInit(16);
  unsafe {
    let rx = alloc(32) as u8*;
    let s1 = UdpSocket.bind(SocketAddress.loopback(0)) catch (e) {
      if (e.kind == ErrorKind.Unsupported as i32) return 0;
      return 1;
    };
    let s2 = UdpSocket.bind(SocketAddress.loopback(0)) catch (e) {
      s1.close() catch (ce) {};
      if (e.kind == ErrorKind.Unsupported as i32) return 0;
      return 1;
    };
    let p2 = s2.localPort() catch (e) {
      s1.close() catch (ce) {};
      s2.close() catch (ce) {};
      return 2;
    };
    if (p2 <= 0) {
      s1.close() catch (ce) {};
      s2.close() catch (ce) {};
      return 2;
    }
    let payload = "hello-udp" as u8*;
    let sent = s1.sendTo(payload, 9, SocketAddress.loopback(p2)) catch (e) {
      s1.close() catch (ce) {};
      s2.close() catch (ce) {};
      return 3;
    };
    if (sent != 9) {
      s1.close() catch (ce) {};
      s2.close() catch (ce) {};
      return 3;
    }
    let got = s2.receiveFrom(rx, 32) catch (e) {
      s1.close() catch (ce) {};
      s2.close() catch (ce) {};
      return 4;
    };
    if (got != 9 || !bytesEq(rx, payload, 9)) {
      s1.close() catch (ce) {};
      s2.close() catch (ce) {};
      return 4;
    }
    s1.close() catch (ce) {};
    s2.close() catch (ce) {};
  }
  return 0;
}
