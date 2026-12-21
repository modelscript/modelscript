// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { Vector, Deque } from "@modelscript/std/coll";
import { Channel } from "@modelscript/std/sync/channel";

enum Color {
  Red = 0,
  Green = 1,
  Blue = 2,
}

function maybeInt(present: bool, v: i32): i32? {
  if (!present) return null;
  return v;
}

function maybeU8(present: bool, v: u8): u8? {
  if (!present) return null;
  return v;
}

function maybeF64(present: bool, v: f64): f64? {
  if (!present) return null;
  return v;
}

function maybeBool(present: bool, v: bool): bool? {
  if (!present) return null;
  return v;
}

function maybeColor(present: bool, v: Color): Color? {
  if (!present) return null;
  return v;
}

function earlyExitRead(x: i32?): i32 {
  if (x == null) return -100;
  return x + 5;
}

function takesOptI32(x: i32?): i32 {
  if (x == null) return -99;
  return x;
}

function sizeOfType<T>(): isize {
  return sizeof(T) as isize;
}

export function test_scalar_zero_vs_null_all_types(): i32 {
  // i32? with 0 vs null
  let iZero: i32? = maybeInt(true, 0);
  let iNull: i32? = maybeInt(false, 0);
  if (iZero == null) return 1;
  if (iNull != null) return 2;
  if ((iZero ?? -1) != 0) return 3;
  if ((iNull ?? -1) != -1) return 4;
  if (iZero != 0) return 5;
  if (iNull == 0) return 6;
  if (iZero == iNull) return 7;
  if (!(iZero != iNull)) return 8;
  if (earlyExitRead(iZero) != 5) return 9;
  if (earlyExitRead(iNull) != -100) return 10;
  if (takesOptI32(0) != 0) return 11;
  if (takesOptI32(null) != -99) return 12;

  // u8? with 0 vs 255 vs null
  let uZero: u8? = maybeU8(true, 0);
  let uMax: u8? = maybeU8(true, 255);
  let uNull: u8? = maybeU8(false, 0);
  if (uZero == null) return 13;
  if (uNull != null) return 14;
  if ((uZero ?? (9 as u8)) != (0 as u8)) return 15;
  if ((uMax ?? (9 as u8)) != (255 as u8)) return 16;
  if ((uNull ?? (9 as u8)) != (9 as u8)) return 17;

  // f64? with 0.0 vs null
  let fZero: f64? = maybeF64(true, 0.0);
  let fVal: f64? = maybeF64(true, 3.25);
  let fNull: f64? = maybeF64(false, 0.0);
  if (fZero == null) return 18;
  if (fNull != null) return 19;
  if ((fZero ?? -1.5) != 0.0) return 20;
  if ((fVal ?? -1.5) != 3.25) return 21;
  if ((fNull ?? -1.5) != -1.5) return 22;

  // bool? with false vs true vs null
  let bFalse: bool? = maybeBool(true, false);
  let bTrue: bool? = maybeBool(true, true);
  let bNull: bool? = maybeBool(false, false);
  if (bFalse == null) return 23;
  if (bTrue == null) return 24;
  if (bNull != null) return 25;
  if ((bFalse ?? true) != false) return 26;
  if ((bTrue ?? false) != true) return 27;
  if ((bNull ?? true) != true) return 28;
  if (bFalse != false) return 29;
  if (bTrue != true) return 30;

  // plain int enum? with variant 0 vs null
  let cRed: Color? = maybeColor(true, Color.Red);
  let cBlue: Color? = maybeColor(true, Color.Blue);
  let cNull: Color? = maybeColor(false, Color.Red);
  if (cRed == null) return 31;
  if (cNull != null) return 32;
  if ((cRed ?? Color.Green) != Color.Red) return 33;
  if ((cBlue ?? Color.Green) != Color.Blue) return 34;
  if ((cNull ?? Color.Green) != Color.Green) return 35;

  // sizeof(T?) matches tagged value struct size
  if (sizeOfType<i32?>() != 8) return 36;
  if (sizeOfType<f64?>() != 16) return 37;
  if (sizeOfType<bool?>() != 8) return 38;

  // Narrowing inside if/else, &&, ||, and ternary
  let sum = 0;
  if (iZero != null && iZero == 0) sum += 10;
  if (iNull == null || iNull == 99) sum += 20;
  let picked = (iZero + 7) if iZero != null else -1;
  sum += picked;
  if (sum != 37) return 39;

  // Reassignment invalidates prior narrowing safely
  let r: i32? = 42;
  if (r != null) {
    if (r != 42) return 40;
    r = null;
    if (r != null) return 41;
    r = 0;
    if (r == null) return 42;
    if ((r ?? -1) != 0) return 43;
  }

  return 0;
}

export function test_scalar_opt_pointer_arrays(): i32 {
  arenaInit(16);
  // Properly sized buffer using sizeof(T) via generic helper
  unsafe {
    let slot = alloc(2 * sizeOfType<i32?>()) as i32?*;
    slot[0] = null;
    slot[1] = 55;
    let pp = alloc(sizeOfType<i32?*>()) as i32?**;
    pp[0] = slot;
    if (pp[0][0] != null) return 1;
    if (pp[0][1] != 55) return 2;
    let ppOpt: i32?**? = null;
    if (ppOpt != null) return 3;
    ppOpt = pp;
    if (ppOpt == null) return 4;
    if (ppOpt[0][1] != 55) return 5;
  }
  return 0;
}

export function test_scalar_opt_containers(): i32 {
  arenaInit(16);

  // Vector<i32?> storing null, 0, and non-zero values
  let v = new Vector<i32?>(4);
  v.push(null);
  v.push(0);
  v.push(42);
  v.push(null);
  if (v.len != 4 as isize) return 1;
  if (v.get(0) != null) return 2;
  if (v.get(1) == null) return 3;
  if ((v.get(1) ?? -1) != 0) return 4;
  if ((v.get(2) ?? -1) != 42) return 5;
  if (v.get(3) != null) return 6;

  // Deque<i32> popping 0 must NOT compare == null
  let d = new Deque<i32>(4);
  d.pushBack(0);
  d.pushBack(7);
  let p0 = d.popFront();
  if (p0 == null) return 7;
  if ((p0 ?? -1) != 0) return 8;
  let p1 = d.popFront();
  if (p1 == null) return 9;
  if ((p1 ?? -1) != 7) return 10;
  if (d.popFront() != null) return 11;

  // Channel<i32> tryReceive() returning 0 must NOT compare == null
  let ch = new Channel<i32>();
  ch.send(0);
  ch.send(99);
  if (ch.tryReceive() == null) return 12;
  ch.send(0);
  if ((ch.tryReceive() ?? -1) != 99) return 13;
  if ((ch.tryReceive() ?? -1) != 0) return 14;
  if (ch.tryReceive() != null) return 15;

  return 0;
}
