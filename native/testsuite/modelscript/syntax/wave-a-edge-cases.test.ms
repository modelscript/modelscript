// SPDX-License-Identifier: AGPL-3.0-or-later
// Pass S2B regression tests: multi-statement switch expression block arms,
// scrutinee enum inference on struct fields and function calls, OR-pattern bindings,
// tag-aware tagged-enum == / != / clone, raw strings ending in backslash + \xNN escapes,
// inclusive/OOB fat slices, inclusive range comprehensions, for..in destructuring over
// Vector/Slice, wildcard destructuring side effects, and contextual keyword GLR safety.
import { String } from "@modelscript/std/text/string";
import { Vector } from "@modelscript/std/coll/vector";

struct Point {
  x: i32;
  y: i32;
}

enum Either<L, R> {
  Left(L),
  Right(R),
}

enum Cmd {
  Stop,
  Move(dx: i32, dy: i32),
  Jump(i32),
}

// Decoy enum sharing variant names with Cmd to verify field/call enum resolution.
enum Decoy {
  Stop,
  Jump(f64),
}

struct CmdHolder {
  id: i32;
  cmd: Cmd;
}

function makeCmd(kind: i32): Cmd {
  if (kind == 0) return Cmd.Stop;
  if (kind == 1) return Cmd.Move(3, 4);
  return Cmd.Jump(9);
}

function makeEither(left: bool, v: i32): Either<i32, i32> {
  if (left) return Either<i32, i32>.Left(v);
  return Either<i32, i32>.Right(v);
}

enum PairChoice {
  A(i32),
  B(i32),
  C,
}

enum SwappedPair {
  Ordered(i32, i32),
  Reversed(i32, i32),
}

enum TaggedVal {
  Empty,
  Num(i32),
  Pt(Point),
}

enum RecList {
  Nil,
  Cons(i32, RecList),
}

let gSideEffectCount: i32 = 0;

function bump(): i32 {
  gSideEffectCount += 1;
  return gSideEffectCount * 10;
}

export function test_switch_expr_block_arms(): i32 {
  let l = Either<i32, i32>.Left(5);
  let r = Either<i32, i32>.Right(7);

  let v1 = switch (l) {
    Left(x) => {
      let y = x + 1;
      y * 2;
    },
    Right(x) => {
      let y = x + 10;
      let z = y * 3;
      z - 1;
    },
  };
  if (v1 != 12) return 1;

  let v2 = switch (r) {
    Left(x) => {
      let y = x + 1;
      y * 2;
    },
    Right(x) => {
      let y = x + 10;
      let z = y * 3;
      z - 1;
    },
  };
  if (v2 != 50) return 2;

  let v3 = switch (l) {
    Left(x) => do { let y = x + 2; y * 3 },
    Right(x) => x,
  };
  if (v3 != 21) return 3;

  return 0;
}

export function test_switch_scrutinee_field_and_call(): i32 {
  let h0 = CmdHolder { id: 0, cmd: Cmd.Stop };
  let h1 = CmdHolder { id: 1, cmd: Cmd.Move(3, 4) };
  let h2 = CmdHolder { id: 2, cmd: Cmd.Jump(7) };

  let r0 = switch (h0.cmd) {
    Stop => 10,
    Move(dx, dy) => dx * 10 + dy,
    Jump(n) => n + 100,
  };
  if (r0 != 10) return 1;

  let r1 = switch (h1.cmd) {
    Stop => 10,
    Move(dx, dy) => dx * 10 + dy,
    Jump(n) => n + 100,
  };
  if (r1 != 34) return 2;

  let r2 = switch (h2.cmd) {
    Stop => 10,
    Move(dx, dy) => dx * 10 + dy,
    Jump(n) => n + 100,
  };
  if (r2 != 107) return 3;

  let c1 = switch (makeCmd(1)) {
    Stop => 0,
    Move(dx, dy) => dx + dy,
    Jump(n) => n,
  };
  if (c1 != 7) return 4;

  let c2 = switch (makeCmd(2)) {
    Stop => 0,
    Move(dx, dy) => dx + dy,
    Jump(n) => n,
  };
  if (c2 != 9) return 5;

  let e1 = switch (makeEither(true, 11)) {
    Left(x) => x + 1,
    Right(y) => y - 1,
  };
  if (e1 != 12) return 6;

  let e2 = switch (makeEither(false, 11)) {
    Left(x) => x + 1,
    Right(y) => y - 1,
  };
  if (e2 != 10) return 7;

  return 0;
}

export function test_or_pattern_bindings(): i32 {
  let pa = PairChoice.A(6);
  let pb = PairChoice.B(15);
  let pc = PairChoice.C;

  // Expression switch with OR-pattern bindings and guard
  let e1 = switch (pa) {
    A(x) | B(x) if x > 10 => x + 100,
    A(x) | B(x) => x * 2,
    C => -1,
  };
  if (e1 != 12) return 1;

  let e2 = switch (pb) {
    A(x) | B(x) if x > 10 => x + 100,
    A(x) | B(x) => x * 2,
    C => -1,
  };
  if (e2 != 115) return 2;

  let e3 = switch (pc) {
    A(x) | B(x) => x,
    C => -1,
  };
  if (e3 != -1) return 3;

  // Statement switch with OR-pattern bindings
  let out = 0;
  switch (pb) {
    A(x) | B(x) => { out = x * 3; }
    C => { out = -1; }
  }
  if (out != 45) return 4;

  // Multi-field OR-pattern with swapped binding order
  let s1 = SwappedPair.Ordered(10, 3);
  let s2 = SwappedPair.Reversed(3, 10);
  let d1 = switch (s1) {
    Ordered(a, b) | Reversed(b, a) => a - b,
  };
  let d2 = switch (s2) {
    Ordered(a, b) | Reversed(b, a) => a - b,
  };
  if (d1 != 7 || d2 != 7) return 5;

  return 0;
}

export function test_tagged_enum_eq_and_clone(): i32 {
  let e0 = TaggedVal.Empty;
  let e1 = TaggedVal.Empty;
  let n1 = TaggedVal.Num(42);
  let n2 = TaggedVal.Num(42);
  let n3 = TaggedVal.Num(7);
  let p1 = TaggedVal.Pt(Point { x: 3, y: 4 });
  let p2 = TaggedVal.Pt(Point { x: 3, y: 4 });
  let p3 = TaggedVal.Pt(Point { x: 3, y: 9 });

  if (!(e0 == e1)) return 1;
  if (e0 != e1) return 2;
  if (e0 == n1) return 3;
  if (!(e0 != n1)) return 4;
  if (!(n1 == n2)) return 5;
  if (n1 == n3) return 6;
  if (!(p1 == p2)) return 7;
  if (p1 == p3) return 8;
  if (e0 == p1) return 9;
  if (n1 == p1) return 10;

  // Value-clone active variant only
  let eCopy = e0;
  let nCopy = n1;
  let pCopy = p1;
  if (!(eCopy == TaggedVal.Empty)) return 11;
  if (!(nCopy == TaggedVal.Num(42))) return 12;
  if (!(pCopy == TaggedVal.Pt(Point { x: 3, y: 4 }))) return 13;

  // Pollute inactive payload slot of Empty; tag-aware == and clone must ignore it.
  unsafe {
    let rawE1 = (e1 as usize) as i32*;
    rawE1[1] = 12345;
  }
  if (!(e0 == e1)) return 14;
  let e1Cloned = e1;
  unsafe {
    let rawE1Cloned = (e1Cloned as usize) as i32*;
    if (rawE1Cloned[1] != 0) return 15;
  }

  // Recursive enum Nil must clone and compare without infinite recursion.
  let nil0 = RecList.Nil;
  let nil1 = nil0;
  if (!(nil0 == nil1)) return 16;

  return 0;
}

export function test_raw_string_and_hex_escapes(): i32 {
  let path: String = r"C:\";
  if (path.len != 3) return 1;
  if (path[0] != 'C' || path[1] != ':' || path[2] != '\\') return 2;

  let emptyRaw: String = r"";
  if (emptyRaw.len != 0) return 3;

  let hexA: String = "\x41";
  if (hexA.len != 1) return 4;
  if (hexA[0] != 'A') return 5;

  let hexBytes: u8[] = b"\x00\x41\x7f\xff";
  if (hexBytes.len != 4) return 6;
  if (hexBytes[0] != 0u8 || hexBytes[1] != 65u8 || hexBytes[2] != 127u8 || hexBytes[3] != 255u8) return 7;

  return 0;
}

export function test_inclusive_and_oob_slices(): i32 {
  let arr = [10, 20, 30, 40, 50];
  let inc: i32[] = arr[1..=3];
  if (inc.len != 3) return 1;
  if (inc[0] != 20 || inc[1] != 30 || inc[2] != 40) return 2;

  let s: String = "hello";
  let sub = s[1..=3];
  if (sub.len != 3 || !sub.equals("ell")) return 3;

  let oob = s[100..200];
  if (oob.len != 0) return 4;
  if ((oob.data as usize) != (s.data as usize) + 5) return 5;

  let oobArr: i32[] = arr[100..200];
  if (oobArr.len != 0) return 6;

  return 0;
}

export function test_inclusive_range_comprehension(): i32 {
  let s = sum(x for x in 1..=5);
  if (s != 15) return 1;

  let c = count(x for x in 1..=5 if x % 2 == 1);
  if (c != 3) return 2;

  let m = max(x for x in 1..=5);
  if (m != 5) return 3;

  return 0;
}

export function test_for_in_destructuring_and_wildcard_side_effects(): i32 {
  let vec: Vector<Point> = new Vector<Point>(4);
  vec.push(Point { x: 1, y: 10 });
  vec.push(Point { x: 2, y: 20 });
  vec.push(Point { x: 3, y: 30 });

  let sumX = 0;
  let sumY = 0;
  for (Point { x, y } in vec) {
    sumX += x;
    sumY += y;
  }
  if (sumX != 6 || sumY != 60) return 1;

  let sliceSum = 0;
  let sl: Point[] = vec.asSlice();
  for (Point { x: px, y: py } in sl) {
    sliceSum += px * 100 + py;
  }
  if (sliceSum != 660) return 2;

  let pairs: Vector<(i32, i32)> = new Vector<(i32, i32)>(4);
  pairs.push((4, 5));
  pairs.push((6, 7));
  let pairSum = 0;
  for ((a, b) in pairs) {
    pairSum += a * b;
  }
  if (pairSum != 62) return 3;

  gSideEffectCount = 0;
  let (_, b) = (bump(), 2);
  if (b != 2 || gSideEffectCount != 1) return 4;

  let (_, c) = [bump(), 9];
  if (c != 9 || gSideEffectCount != 2) return 5;

  return 0;
}

export function test_contextual_keywords_consecutive(): i32 {
  let signal = 1;
  let derived = 2;
  let effect = 3;
  let critical = 4;
  let reg = 5;
  let mmio = 6;
  let rw = 7;
  let ro = 8;
  let wo = 9;
  let total = signal + derived + effect + critical + reg + mmio + rw + ro + wo;
  if (total != 45) return 1;
  return 0;
}
