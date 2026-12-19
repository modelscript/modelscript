// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { StringView } from "@modelscript/std/text/string-view";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { Atomic, fence } from "@modelscript/std/sync/atomic";
import { Mutex, MutexGuard } from "@modelscript/std/sync/mutex";
import { Once } from "@modelscript/std/sync/once";
import { Channel } from "@modelscript/std/sync/channel";
import { SocketAddress } from "@modelscript/std/net/address";
import { TcpListener, TcpStream } from "@modelscript/std/net/tcp";
import { UdpSocket } from "@modelscript/std/net/udp";
import { ErrorKind } from "@modelscript/std/core/error";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

export function test_sync(): i32 {
  arenaInit(16);
  let a: Atomic<i32> = new Atomic<i32>(5);
  if (assertEqual(a.fetchAdd(3), 5) != 0) return 1;
  if (assertEqual(a.load(), 8) != 0) return 2;
  if (assertTrue(a.compareExchange(8, 1)) != 0) return 3;
  if (assertFalse(a.compareExchange(8, 2)) != 0) return 4;
  if (assertEqual(a.swap(9), 1) != 0) return 5;

  let m: Mutex = new Mutex();
  if (assertTrue(m.tryLock()) != 0) return 6;
  if (assertFalse(m.tryLock()) != 0) return 7;
  m.unlock();
  m.lock();
  if (assertTrue(m.isLocked()) != 0) return 8;
  m.unlock();

  let once: Once = new Once();
  if (assertTrue(once.begin()) != 0) return 9;
  if (assertFalse(once.begin()) != 0) return 10;
  once.finish();
  if (assertTrue(once.isDone()) != 0) return 15;

  let c: Channel<i32> = new Channel<i32>();
  for (let i = 0; i < 20; i += 1) c.send(i);
  if (assertEqual(c.tryReceive() ?? -1, 0) != 0) return 11;
  c.close();
  if (assertFalse(c.send(99)) != 0) return 12;
  for (let i = 1; i < 20; i += 1) c.tryReceive();
  if (assertTrue(c.isFinished()) != 0) return 13;
  if (assertTrue(c.tryReceive() == null) != 0) return 14;
  return 0;
}

export function test_atomic_ops_and_fence(): i32 {
  arenaInit(16);
  let a: Atomic<i32> = new Atomic<i32>(10);
  if (assertEqual(a.load(), 10) != 0) return 1;
  a.store(12);
  if (assertEqual(a.load(), 12) != 0) return 2;
  if (assertEqual(a.fetchAdd(5), 12) != 0) return 3;
  if (assertEqual(a.load(), 17) != 0) return 4;
  if (assertEqual(a.fetchSub(7), 17) != 0) return 5;
  if (assertEqual(a.load(), 10) != 0) return 6;
  // Bitwise ops: 10 (0b1010) & 0b1100 = 8 (0b1000)
  if (assertEqual(a.fetchAnd(12), 10) != 0) return 7;
  if (assertEqual(a.load(), 8) != 0) return 8;
  // 8 (0b1000) | 0b0101 = 13 (0b1101)
  if (assertEqual(a.fetchOr(5), 8) != 0) return 9;
  if (assertEqual(a.load(), 13) != 0) return 10;
  // 13 (0b1101) ^ 0b1011 = 6 (0b0110)
  if (assertEqual(a.fetchXor(11), 13) != 0) return 11;
  if (assertEqual(a.load(), 6) != 0) return 12;
  if (assertEqual(a.swap(20), 6) != 0) return 13;
  if (assertEqual(a.swap(30), 20) != 0) return 14;
  if (assertTrue(a.compareExchange(30, 42)) != 0) return 15;
  if (assertFalse(a.compareExchange(30, 99)) != 0) return 16;
  if (assertEqual(a.load(), 42) != 0) return 17;
  fence();
  return 0;
}

export function test_mutex_lifecycle(): i32 {
  arenaInit(16);
  let m: Mutex = new Mutex();
  if (assertFalse(m.isLocked()) != 0) return 1;
  m.lock();
  if (assertTrue(m.isLocked()) != 0) return 2;
  if (assertFalse(m.tryLock()) != 0) return 3;
  m.unlock();
  if (assertFalse(m.isLocked()) != 0) return 4;
  if (assertTrue(m.tryLock()) != 0) return 5;
  if (assertFalse(m.tryLock()) != 0) return 6;
  m.unlock();
  m.lock();
  if (assertTrue(m.isLocked()) != 0) return 7;
  m.unlock();
  if (assertFalse(m.isLocked()) != 0) return 8;
  return 0;
}

function mutexGuardHelper(m: Mutex, early: bool): i32 {
  let _guard = new MutexGuard(m);
  if (!m.isLocked()) return -1;
  if (m.tryLock()) return -2;
  if (early) return 1;
  return 2;
}

export function test_mutex_guard_raii(): i32 {
  arenaInit(16);
  let m: Mutex = new Mutex();
  if (assertFalse(m.isLocked()) != 0) return 1;

  let before = arenaAllocatedBytes();
  {
    let _guard = new MutexGuard(m);
    if (assertTrue(m.isLocked()) != 0) return 2;
    if (assertFalse(m.tryLock()) != 0) return 3;
  }
  if (assertFalse(m.isLocked()) != 0) return 4;

  if (assertEqual(mutexGuardHelper(m, true), 1) != 0) return 5;
  if (assertFalse(m.isLocked()) != 0) return 6;
  if (assertEqual(mutexGuardHelper(m, false), 2) != 0) return 7;
  if (assertFalse(m.isLocked()) != 0) return 8;

  let after = arenaAllocatedBytes();
  if (assertEqual(after, before) != 0) return 9;
  return 0;
}

let onceCounter: i32 = 0;

function bumpOnceCounter(): void {
  onceCounter += 1;
}

export function test_once_three_state_and_call_once(): i32 {
  arenaInit(16);
  let o: Once = new Once();
  if (assertFalse(o.isDone()) != 0) return 1;
  if (assertTrue(o.begin()) != 0) return 2;
  // Still running: isDone() must remain false until finish() is called.
  if (assertFalse(o.isDone()) != 0) return 3;
  // Second begin() while running must fail.
  if (assertFalse(o.begin()) != 0) return 4;
  o.finish();
  if (assertTrue(o.isDone()) != 0) return 5;
  if (assertFalse(o.begin()) != 0) return 6;

  onceCounter = 0;
  let o2: Once = new Once();
  if (assertFalse(o2.isDone()) != 0) return 7;
  o2.callOnce(bumpOnceCounter);
  if (assertTrue(o2.isDone()) != 0) return 8;
  if (assertEqual(onceCounter, 1) != 0) return 9;
  o2.callOnce(bumpOnceCounter);
  if (assertEqual(onceCounter, 1) != 0) return 10;

  let o3: Once = new Once();
  o3.callOnce(() => { onceCounter += 10; });
  if (assertTrue(o3.isDone()) != 0) return 11;
  if (assertEqual(onceCounter, 11) != 0) return 12;
  o3.callOnce(() => { onceCounter += 10; });
  if (assertEqual(onceCounter, 11) != 0) return 13;
  return 0;
}

export function test_channel_synchronized(): i32 {
  arenaInit(16);
  let ch: Channel<i32> = new Channel<i32>();
  if (assertTrue(ch.isEmpty()) != 0) return 1;
  if (assertEqual(ch.len(), 0 as isize) != 0) return 2;
  if (assertTrue(ch.tryReceive() == null) != 0) return 3;

  if (assertTrue(ch.send(10)) != 0) return 4;
  if (assertTrue(ch.send(20)) != 0) return 5;
  if (assertTrue(ch.send(30)) != 0) return 6;
  if (assertFalse(ch.isEmpty()) != 0) return 7;
  if (assertEqual(ch.len(), 3 as isize) != 0) return 8;

  if (assertEqual(ch.tryReceive() ?? -1, 10) != 0) return 9;
  if (assertEqual(ch.len(), 2 as isize) != 0) return 10;
  if (assertEqual(ch.tryReceive() ?? -1, 20) != 0) return 11;
  if (assertEqual(ch.tryReceive() ?? -1, 30) != 0) return 12;
  if (assertTrue(ch.isEmpty()) != 0) return 13;
  if (assertEqual(ch.len(), 0 as isize) != 0) return 14;
  if (assertTrue(ch.tryReceive() == null) != 0) return 15;

  if (assertFalse(ch.isClosed()) != 0) return 16;
  ch.close();
  if (assertTrue(ch.isClosed()) != 0) return 17;
  if (assertTrue(ch.isFinished()) != 0) return 18;
  if (assertFalse(ch.send(40)) != 0) return 19;
  return 0;
}

export function test_net_address_and_unsupported(): i32 {
  arenaInit(16);
  let parsed = SocketAddress.parse("192.168.1.20:8080") catch (e) { return 1; };
  if (assertEqual(parsed.port, 8080) != 0) return 2;
  if (assertEqual(parsed.octet(0), 192) != 0) return 3;
  if (assertEqual(parsed.octet(3), 20) != 0) return 4;
  let out: ByteBuffer = new ByteBuffer(8);
  parsed.write(out);
  if (assertTrue(out.toView().equals("192.168.1.20:8080")) != 0) return 5;

  let bad1 = false;
  SocketAddress.parse("1.2.3:80") catch (e) { bad1 = true; };
  if (assertTrue(bad1) != 0) return 6;
  let bad2 = false;
  SocketAddress.parse("1.2.3.256:80") catch (e) { bad2 = true; };
  if (assertTrue(bad2) != 0) return 7;
  let bad3 = false;
  SocketAddress.parse("1.2.3.4") catch (e) { bad3 = true; };
  if (assertTrue(bad3) != 0) return 8;

  let connErr = 0;
  TcpStream.connect(SocketAddress.loopback(1)) catch (e) { connErr = e.kind; };
  // WASI Preview 1 stubs return Unsupported (ENOSYS); real POSIX hosts return ConnectionRefused or PermissionDenied.
  if (assertTrue(connErr == ErrorKind.Unsupported as i32 || connErr == ErrorKind.ConnectionRefused as i32 || connErr == ErrorKind.PermissionDenied as i32) != 0) return 9;

  let listener: TcpListener = TcpListener.fromPreopened(4);
  let accErr = 0;
  listener.accept() catch (e) { accErr = e.kind; };
  // WASI Preview 1 stubs return Unsupported (ENOSYS); real POSIX hosts return InvalidDescriptor (EBADF).
  if (assertTrue(accErr == ErrorKind.Unsupported as i32 || accErr == ErrorKind.InvalidDescriptor as i32) != 0) return 10;

  let udpErr = 0;
  let udpOk = false;
  try {
    let sock = UdpSocket.bind(SocketAddress.loopback(0));
    udpOk = true;
    sock.close();
  } catch (e) {
    udpErr = e.kind;
  }
  if (!udpOk && assertEqual(udpErr, ErrorKind.Unsupported as i32) != 0) return 11;
  return 0;
}
