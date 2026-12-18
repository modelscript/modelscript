// SPDX-License-Identifier: AGPL-3.0-or-later
// Smoke test verifying namespace barrel exports (`@modelscript/std/{core,mem,str,coll,fs,net,sync}`).
import { Option, none, some } from "@modelscript/std/core";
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
import { Vector, binarySearch, sortSlice } from "@modelscript/std/coll";
import { Path } from "@modelscript/std/fs";
import { SocketAddress } from "@modelscript/std/net";
import { Mutex, MutexGuard, Once } from "@modelscript/std/sync";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

export function test_namespace_barrels(): i32 {
  arenaInit(16);

  let o: Option<i32> = some<i32>(42);
  if (assertEqual(o.unwrapOr(0), 42) != 0) return 1;
  let n: Option<i32> = none<i32>();
  if (assertEqual(n.unwrapOr(7), 7) != 0) return 2;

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
  sortSlice<i32>(v.data, v.len);
  if (assertEqual(binarySearch<i32>(v.data, v.len, 2), 1 as isize) != 0) return 7;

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
