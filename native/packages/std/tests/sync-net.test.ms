// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaInit } from "@modelscript/std/mem/arena";
import { StringView } from "@modelscript/std/text/string-view";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { Atomic } from "@modelscript/std/sync/atomic";
import { Mutex } from "@modelscript/std/sync/mutex";
import { Once } from "@modelscript/std/sync/once";
import { Channel } from "@modelscript/std/sync/channel";
import { SocketAddress } from "@modelscript/std/net/address";
import { TcpListener, TcpStream } from "@modelscript/std/net/tcp";
import { UdpSocket } from "@modelscript/std/net/udp";
import { ERROR_KIND_UNSUPPORTED } from "@modelscript/std/core/error";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

function view(text: u8*): StringView {
  return StringView.fromCString(text as usize);
}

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

  let once: Once = new Once();
  if (assertTrue(once.begin()) != 0) return 9;
  if (assertFalse(once.begin()) != 0) return 10;

  let c: Channel<i32> = new Channel<i32>();
  for (let i = 0; i < 20; i += 1) c.send(i);
  if (assertEqual(c.tryReceive().unwrapOr(-1), 0) != 0) return 11;
  c.close();
  if (assertFalse(c.send(99)) != 0) return 12;
  for (let i = 1; i < 20; i += 1) c.tryReceive();
  if (assertTrue(c.isFinished()) != 0) return 13;
  if (assertTrue(c.tryReceive().isNone()) != 0) return 14;
  return 0;
}

export function test_net_address_and_unsupported(): i32 {
  arenaInit(16);
  let parsed = try SocketAddress.parse(view("192.168.1.20:8080" as u8*)) catch (e) { return 1; };
  if (assertEqual(parsed.port, 8080) != 0) return 2;
  if (assertEqual(parsed.octet(0), 192) != 0) return 3;
  if (assertEqual(parsed.octet(3), 20) != 0) return 4;
  let out: ByteBuffer = new ByteBuffer(8);
  parsed.write(out);
  if (assertTrue(out.toView().equals(view("192.168.1.20:8080" as u8*))) != 0) return 5;

  let bad1 = false;
  try SocketAddress.parse(view("1.2.3:80" as u8*)) catch (e) { bad1 = true; };
  if (assertTrue(bad1) != 0) return 6;
  let bad2 = false;
  try SocketAddress.parse(view("1.2.3.256:80" as u8*)) catch (e) { bad2 = true; };
  if (assertTrue(bad2) != 0) return 7;
  let bad3 = false;
  try SocketAddress.parse(view("1.2.3.4" as u8*)) catch (e) { bad3 = true; };
  if (assertTrue(bad3) != 0) return 8;

  let connErr = 0;
  try TcpStream.connect(SocketAddress.loopback(1)) catch (e) { connErr = e.kind; };
  if (assertEqual(connErr, ERROR_KIND_UNSUPPORTED) != 0) return 9;

  let listener: TcpListener = TcpListener.fromPreopened(4);
  let accErr = 0;
  try listener.accept() catch (e) { accErr = e.kind; };
  if (assertEqual(accErr, ERROR_KIND_UNSUPPORTED) != 0) return 10;

  let udpErr = 0;
  try UdpSocket.bind(SocketAddress.loopback(9000)) catch (e) { udpErr = e.kind; };
  if (assertEqual(udpErr, ERROR_KIND_UNSUPPORTED) != 0) return 11;
  return 0;
}
