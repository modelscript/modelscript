// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression tests for `own T` RAII move tracking:
// 1. Passing `own Handle` to a `throws` function (normal and error paths -> destroyed once).
// 2. Reassigning `h1 = h2;` between two `own Handle` locals (both declaration orders -> 2 destructions, not 3).
// 3. Passing `own Handle` to instance methods (`sink.take(h)`), static methods (`Sink.takeStatic(h)`),
//    and throwing methods (`sink.takeThrowing(h, ...)`).
import { arenaInit } from "@modelscript/std/mem/arena";

let gDestroyedCount: i32 = 0;
let gLastDestroyedId: i32 = 0;

class Handle {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  read(): i32 {
    return this.id;
  }

  destructor() {
    gDestroyedCount += 1;
    gLastDestroyedId = this.id;
  }
}

class Sink {
  accum: i32;

  constructor() {
    this.accum = 0;
  }

  take(h: own Handle): i32 {
    this.accum += h.read();
    return this.accum;
  }

  takeNoThis(h: own Handle): i32 {
    return h.read() + 1;
  }

  takeThrowing(h: own Handle, fail: bool): i32 throws i32 {
    if (fail) throw -5;
    this.accum += h.read();
    return this.accum;
  }

  static takeStatic(h: own Handle): i32 {
    return h.read() * 2;
  }
}

function consumeThrowing(h: own Handle, fail: bool): i32 throws i32 {
  if (fail) throw 99;
  return h.read();
}

function callThrowingPropagate(fail: bool): i32 throws i32 {
  let h: own Handle = new Handle(33);
  return try consumeThrowing(h, fail);
}

export function test_own_raii_throws_consume(): i32 {
  arenaInit(4);

  // Normal path: `consumeThrowing` destroys `h` once; caller does NOT double-destroy.
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let h: own Handle = new Handle(10);
    let r = try consumeThrowing(h, false) catch -1;
    if (r != 10) return 1;
    if (gDestroyedCount != 1) return 2;
    if (gLastDestroyedId != 10) return 3;
  }
  if (gDestroyedCount != 1) return 4;

  // Error path via `try ... catch fallback`: `consumeThrowing` destroys `h` once on throw; caller does NOT double-destroy.
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let h: own Handle = new Handle(20);
    let r = try consumeThrowing(h, true) catch -1;
    if (r != -1) return 5;
    if (gDestroyedCount != 1) return 6;
    if (gLastDestroyedId != 20) return 7;
  }
  if (gDestroyedCount != 1) return 8;

  // Error propagation path: `callThrowingPropagate` propagates error from `consumeThrowing(h, true)`.
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  let propRes = try callThrowingPropagate(true) catch -7;
  if (propRes != -7) return 9;
  if (gDestroyedCount != 1) return 10;
  if (gLastDestroyedId != 33) return 11;

  // Normal propagation path.
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  let okRes = try callThrowingPropagate(false) catch -7;
  if (okRes != 33) return 12;
  if (gDestroyedCount != 1) return 13;
  if (gLastDestroyedId != 33) return 14;

  return 0;
}

export function test_own_raii_reassign_between_own_locals(): i32 {
  arenaInit(4);

  // Order 1: `h1` declared BEFORE `h2`, then `h1 = h2;`.
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let h1: own Handle = new Handle(101);
    let h2: own Handle = new Handle(202);
    h1 = h2;
    // Old `h1` (101) destroyed once during reassignment; `h2` (202) now owned by `h1`.
    if (gDestroyedCount != 1) return 1;
    if (gLastDestroyedId != 101) return 2;
    if (h1.read() != 202) return 3;
  }
  // Scope exit destroys `h1` (202) once; `h2` was disarmed so total is 2, NOT 3!
  if (gDestroyedCount != 2) return 4;
  if (gLastDestroyedId != 202) return 5;

  // Order 2: `h2` declared BEFORE `h1`, then `h1 = h2;`.
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let h2: own Handle = new Handle(404);
    let h1: own Handle = new Handle(303);
    h1 = h2;
    if (gDestroyedCount != 1) return 6;
    if (gLastDestroyedId != 303) return 7;
    if (h1.read() != 404) return 8;
  }
  if (gDestroyedCount != 2) return 9;
  if (gLastDestroyedId != 404) return 10;

  return 0;
}

export function test_own_raii_method_moves(): i32 {
  arenaInit(4);
  let sink = new Sink();

  // Instance method using `this`
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let h: own Handle = new Handle(15);
    let total = sink.take(h);
    if (total != 15) return 1;
    if (gDestroyedCount != 1) return 2;
    if (gLastDestroyedId != 15) return 3;
  }
  if (gDestroyedCount != 1) return 4;

  // Instance method NOT using `this`
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let h: own Handle = new Handle(25);
    let v = sink.takeNoThis(h);
    if (v != 26) return 5;
    if (gDestroyedCount != 1) return 6;
    if (gLastDestroyedId != 25) return 7;
  }
  if (gDestroyedCount != 1) return 8;

  // Static method
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let h: own Handle = new Handle(30);
    let v = Sink.takeStatic(h);
    if (v != 60) return 9;
    if (gDestroyedCount != 1) return 10;
    if (gLastDestroyedId != 30) return 11;
  }
  if (gDestroyedCount != 1) return 12;

  // Throwing instance method (error path + normal path)
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let h: own Handle = new Handle(45);
    let v = try sink.takeThrowing(h, true) catch -9;
    if (v != -9) return 13;
    if (gDestroyedCount != 1) return 14;
    if (gLastDestroyedId != 45) return 15;
  }
  if (gDestroyedCount != 1) return 16;

  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let h: own Handle = new Handle(5);
    let v = try sink.takeThrowing(h, false) catch -9;
    if (v != 20) return 17;
    if (gDestroyedCount != 1) return 18;
    if (gLastDestroyedId != 5) return 19;
  }
  if (gDestroyedCount != 1) return 20;

  return 0;
}
