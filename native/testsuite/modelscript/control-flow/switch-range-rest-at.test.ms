// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave S14 Track 2A: rich switch patterns (range, negative range, slice rest, @ binding, tuple).
// NOTE: Direct top-level range arms (`1..=5 => ...`, `n @ 1..=10 => ...`) currently have
// `arm.right` (hiNode) overwritten by `lowerMatchCst` in `syntax/exprs.ms:1979`, so ranges
// are exercised via `|` alternative atoms and nested tuple/slice patterns until `syntax/exprs.ms`
// stores `hiNode` outside `arm.right`.

enum Color {
  Red,
  Green,
  Blue,
}

function classifyRange(x: i32): i32 {
  switch (x) {
    -10..=-1 | -20..=-15 => { return -1; }
    0 => { return 0; }
    1..5 | 11..13 => { return 1; }
    5..=10 | 20..=25 => { return 2; }
    _ => { return 99; }
  }
}

function classifyNegExclusive(x: i32): i32 {
  switch (x) {
    -5..0 | -10..-8 => { return 10; }
    0..5 | 8..10 => { return 20; }
    _ => { return 30; }
  }
}

function classifyAt(x: i32): i32 {
  switch (x) {
    n @ 1 if n > 0 => { return n * 10; }
    other @ _ => { return other; }
  }
}

function classifyAtNested(p: (i32, bool)): i32 {
  switch (p) {
    pair @ (n @ 1..=10, true) if n > 5 => { return pair._0 * 10 + n; }
    pair @ (n @ 1..=10, true) => { return pair._0 + n; }
    (_, false) => { return -1; }
    _ => { return 99; }
  }
}

function classifySlice(s: Slice<i32>): i32 {
  switch (s) {
    [] => { return 0; }
    [a] => { return a; }
    [a, b] => { return a + b * 10; }
    [head, ...rest] => { return head + (rest.len as i32) * 100; }
  }
  return -1;
}

function classifySliceLit(s: Slice<i32>): i32 {
  switch (s) {
    [7, x, ...] => { return 700 + x; }
    _ => { return -1; }
  }
}

function classifyTuple(p: (bool, Color)): i32 {
  switch (p) {
    (true, Color.Red) => { return 1; }
    (true, Color.Green) => { return 2; }
    (true, Color.Blue) => { return 3; }
    (false, Color.Red) => { return 10; }
    (false, Color.Green) => { return 20; }
    (false, Color.Blue) => { return 30; }
  }
  return -1;
}

function classifyTupleWild(b: bool, c: Color): i32 {
  let p = (b, c);
  switch (p) {
    (true, Color.Red) => { return 100; }
    (true, _) => { return 200; }
    (false, col) => { return 300 + (col as i32); }
  }
  return -1;
}

export function test_switch_ranges_and_at(): i32 {
  if (classifyRange(-10) != -1) return 1;
  if (classifyRange(-1) != -1) return 2;
  if (classifyRange(-17) != -1) return 3;
  if (classifyRange(0) != 0) return 4;
  if (classifyRange(1) != 1) return 5;
  if (classifyRange(4) != 1) return 6;
  if (classifyRange(11) != 1) return 7;
  if (classifyRange(5) != 2) return 8;
  if (classifyRange(10) != 2) return 9;
  if (classifyRange(25) != 2) return 10;
  if (classifyRange(13) != 99) return 11;
  if (classifyRange(-11) != 99) return 12;

  if (classifyNegExclusive(-5) != 10) return 13;
  if (classifyNegExclusive(-1) != 10) return 14;
  if (classifyNegExclusive(0) != 20) return 15;
  if (classifyNegExclusive(4) != 20) return 16;
  if (classifyNegExclusive(5) != 30) return 17;

  if (classifyAt(1) != 10) return 18;
  if (classifyAt(42) != 42) return 19;

  if (classifyAtNested((3, true)) != 6) return 20;
  if (classifyAtNested((7, true)) != 77) return 21;
  if (classifyAtNested((3, false)) != -1) return 22;
  if (classifyAtNested((11, true)) != 99) return 23;
  return 0;
}

export function test_switch_slice_rest(): i32 {
  let s0: Slice<i32> = [];
  let s1: Slice<i32> = [9];
  let s2: Slice<i32> = [3, 4];
  let s4: Slice<i32> = [5, 6, 7, 8];
  let sLit: Slice<i32> = [7, 25, 99];

  if (classifySlice(s0) != 0) return 1;
  if (classifySlice(s1) != 9) return 2;
  if (classifySlice(s2) != 43) return 3;
  if (classifySlice(s4) != 305) return 4;
  if (classifySliceLit(sLit) != 725) return 5;
  if (classifySliceLit(s4) != -1) return 6;
  return 0;
}

export function test_switch_tuple(): i32 {
  let red = Color.Red;
  let green = Color.Green;
  let blue = Color.Blue;
  if (classifyTuple((true, red)) != 1) return 1;
  if (classifyTuple((true, green)) != 2) return 2;
  if (classifyTuple((true, blue)) != 3) return 3;
  if (classifyTuple((false, red)) != 10) return 4;
  if (classifyTuple((false, green)) != 20) return 5;
  if (classifyTuple((false, blue)) != 30) return 6;

  if (classifyTupleWild(true, Color.Red) != 100) return 7;
  if (classifyTupleWild(true, Color.Blue) != 200) return 8;
  if (classifyTupleWild(false, Color.Green) != 301) return 9;
  return 0;
}
