// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests heterogeneous multi-field tagged enums, qualified Enum.Variant patterns,
// OR-patterns, guards, negative integer patterns, disambiguating shared variant names,
// and enum switch inside generic class methods.
import { StringView } from "@modelscript/std/text/string-view";

enum Cmd {
  Stop,
  Move(dx: i32, dy: i32),
  Label(msg: StringView),
  Scale(f64),
}

enum Color {
  Red,
  Green,
  Blue,
}

enum BoxA {
  None,
  Val(i32),
}

enum BoxB {
  None,
  Val(f64),
}

function evalCmd(c: Cmd): i32 {
  switch (c) {
    Cmd.Stop => { return 0; }
    Cmd.Move(dx, dy) if dx > 0 => { return dx * 10 + dy; }
    Move(dx, dy) => { return dx - dy; }
    Label(msg) => { return msg.len as i32; }
    Scale(s) => { return (s * 100.0) as i32; }
  }
  return -999;
}

function evalCmdCase(c: Cmd): i32 {
  switch (c) {
    case Cmd.Stop: return 100;
    case Cmd.Move(dx, dy) if dy > 5: return dx + dy;
    case Cmd.Move(dx, dy): return dx * dy;
    case Cmd.Label(s): return (s.len as i32) + 1;
    case Cmd.Scale(k): return k as i32;
  }
  return -1;
}

function classifyColor(c: Color): i32 {
  return switch (c) {
    Red | Blue => 1,
    Green => 2,
  };
}

function classifyInt(n: i32): i32 {
  switch (n) {
    -1 => { return 11; }
    -2 | -3 => { return 22; }
    0 => { return 33; }
    1 | 2 => { return 44; }
    _ => { return 55; }
  }
  return 0;
}

function readA(a: BoxA): i32 {
  switch (a) {
    None => { return -1; }
    Val(x) => { return x + 10; }
  }
  return 0;
}

function readB(b: BoxB): i32 {
  switch (b) {
    BoxB.None => { return -2; }
    BoxB.Val(y) => { return (y * 10.0) as i32; }
  }
  return 0;
}

struct Wrapper<T> {
  bias: T;
  score(c: Color): i32 {
    switch (c) {
      Red | Green => { return (this.bias as i32) + 1; }
      Blue => { return (this.bias as i32) + 2; }
    }
    return 0;
  }
}

export function test_tagged_enum_payloads(): i32 {
  // Heterogeneous payloads + guards + qualified/unqualified patterns
  if (evalCmd(Cmd.Stop) != 0) return 1;
  if (evalCmd(Cmd.Stop()) != 0) return 2;
  if (evalCmd(Cmd.Move(3, 4)) != 34) return 3;
  if (evalCmd(Cmd.Move(-2, 5)) != -7) return 4;
  if (evalCmd(Cmd.Label(StringView.fromCString("hello" as usize))) != 5) return 5;
  if (evalCmd(Cmd.Scale(1.25)) != 125) return 6;

  // case-style switch with guards & multi-field destructuring
  if (evalCmdCase(Cmd.Stop) != 100) return 7;
  if (evalCmdCase(Cmd.Move(3, 10)) != 13) return 8;
  if (evalCmdCase(Cmd.Move(3, 2)) != 6) return 9;
  if (evalCmdCase(Cmd.Label(StringView.fromCString("hi" as usize))) != 3) return 10;
  if (evalCmdCase(Cmd.Scale(7.9)) != 7) return 11;

  // OR-patterns on enums (expression switch)
  if (classifyColor(Color.Red) != 1) return 12;
  if (classifyColor(Color.Blue) != 1) return 13;
  if (classifyColor(Color.Green) != 2) return 14;

  // Negative integer patterns + integer OR-patterns
  if (classifyInt(-1) != 11) return 15;
  if (classifyInt(-2) != 22) return 16;
  if (classifyInt(-3) != 22) return 17;
  if (classifyInt(0) != 33) return 18;
  if (classifyInt(2) != 44) return 19;
  if (classifyInt(99) != 55) return 20;

  // Two enums sharing variant names (`None`, `Val`) without collision
  if (readA(BoxA.None) != -1) return 21;
  if (readA(BoxA.Val(32)) != 42) return 22;
  if (readB(BoxB.None) != -2) return 23;
  if (readB(BoxB.Val(4.5)) != 45) return 24;

  // Enum switch inside generic struct method
  let w = Wrapper<i32> { bias: 10 };
  if (w.score(Color.Red) != 11) return 25;
  if (w.score(Color.Blue) != 12) return 26;

  return 0;
}
