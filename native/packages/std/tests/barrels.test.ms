// SPDX-License-Identifier: AGPL-3.0-or-later
// Smoke test verifying namespace barrel exports (`@modelscript/std/{core,mem,text,coll,fs,net,sync}`).
import { Error, ErrorKind, hashSlice } from "@modelscript/std/core";
import {
  Arena,
  arenaInit,
  bytesEqual,
  compareBytes,
  cStringLength,
  fillBytes,
  findByte,
  swapBytes,
  zeroBytes,
} from "@modelscript/std/mem";
import { ASCII_SLASH, ByteBuffer, StringView, isAsciiDigit, isAsciiSpace } from "@modelscript/std/text";
import { Deque, Vector, binarySearchSlice, sort } from "@modelscript/std/coll";
import { Path } from "@modelscript/std/fs";
import { SocketAddress } from "@modelscript/std/net";
import { Mutex, MutexGuard, Once, OnceState } from "@modelscript/std/sync";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

export function test_namespace_barrels(): i32 {
  arenaInit(16);

  let o: i32? = 42;
  if (assertEqual(o ?? 0, 42) != 0) return 1;
  let n: i32? = null;
  if (assertEqual(n ?? 7, 7) != 0) return 2;
  let err = Error.new(ErrorKind.NotFound, 44);
  if (assertEqual(err.kind, ErrorKind.NotFound as i32) != 0) return 21;
  if (assertTrue(hashSlice(b"abc") != hashSlice(b"xyz")) != 0) return 22;

  if (assertTrue(isAsciiDigit(53u8)) != 0) return 3;
  if (assertFalse(isAsciiDigit(ASCII_SLASH)) != 0) return 4;
  if (assertTrue(isAsciiSpace(32u8)) != 0) return 5;

  let b = new<Arena> ByteBuffer(16);
  b.writeString("hi" as u8*);
  if (assertTrue(b.toView().equals(StringView.fromCString("hi" as usize))) != 0) return 6;

  let v = new Vector<i32>(4);
  v.push(3);
  v.push(1);
  v.push(2);
  sort<i32>(v.asSlice());
  if (assertEqual(binarySearchSlice<i32>(v.asSlice(), 2), 1 as isize) != 0) return 7;
  let dq = new Deque<i32>(4);
  dq.pushBack(10);
  dq.pushBack(20);
  let dqSum = 0;
  for (let x in dq) dqSum += x;
  if (assertEqual(dqSum, 30) != 0) return 23;

  let joined = Path.join(StringView.fromCString("/tmp" as usize), StringView.fromCString("a.ms" as usize));
  if (assertTrue(Path.extension(joined).equals(StringView.fromCString("ms" as usize))) != 0) return 8;

  let addr = SocketAddress.loopback(8080);
  if (assertEqual(addr.octet(0), 127) != 0) return 9;
  if (assertEqual(addr.port, 8080) != 0) return 13;

  let m = new Mutex();
  {
    let _g = new MutexGuard(m);
    if (assertTrue(m.isLocked()) != 0) return 10;
  }
  if (assertFalse(m.isLocked()) != 0) return 20;

  let once = new Once();
  if (assertTrue(OnceState.Uninit != OnceState.Done) != 0) return 24;
  if (assertTrue(once.begin()) != 0) return 11;
  if (assertFalse(once.begin()) != 0) return 12;

  let bufA = "abcd" as usize;
  if (assertEqual(cStringLength(bufA), 4 as usize) != 0) return 14;
  if (assertEqual(findByte(bufA, 4, 99u8), 2 as isize) != 0) return 15;
  if (assertTrue(bytesEqual(bufA, bufA, 4)) != 0) return 16;
  if (assertEqual(compareBytes(bufA, 4, bufA, 4), 0) != 0) return 17;
  let tmp1 = Arena.allocate(4);
  let tmp2 = Arena.allocate(4);
  fillBytes(tmp1, 7u8, 4);
  zeroBytes(tmp2, 4);
  swapBytes(tmp1, tmp2, 4);
  if (assertEqual((tmp2 as u8*)[0], 7u8) != 0) return 18;
  if (assertEqual((tmp1 as u8*)[0], 0u8) != 0) return 19;

  return 0;
}
