// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";

struct Point {
  x: i32;
  y: i32;
}

let gNegF64: f64 = -1.5;
let gNegI32: i32 = -7;
let gStr = "hello";
let gPoint: Point;
let gSideCount: i32 = 0;

function retI32AsI64(v: i32): i64 {
  return v;
}

function retF32AsF64(v: f32): f64 {
  return v;
}

function sideA(): void {
  gSideCount += 10;
}

function sideB(): void {
  gSideCount += 100;
}

function setGlobalPoint(x: i32, y: i32): void {
  let local = Point { x: x, y: y };
  gPoint = local;
}

function clobberStack(): i32 {
  let a = Point { x: 999, y: 888 };
  let b = Point { x: 777, y: 666 };
  return a.x + b.y;
}

export function test_return_coercions(): i32 {
  let a: i64 = retI32AsI64(-42);
  if (a != (-42 as i64)) return 1;
  let b: f64 = retF32AsF64(2.5 as f32);
  if (b != 2.5) return 2;
  return 0;
}

export function test_global_inits(): i32 {
  if (gNegF64 != -1.5) return 1;
  if (gNegI32 != -7) return 2;
  let p = gStr as u8*;
  unsafe {
    if (p[0] != 104u8 || p[1] != 101u8 || p[4] != 111u8) return 3;
  }
  return 0;
}

export function test_void_ternary(): i32 {
  gSideCount = 0;
  sideA() if true else sideB();
  if (gSideCount != 10) return 1;
  sideA() if false else sideB();
  if (gSideCount != 110) return 2;
  return 0;
}

export function test_atomic_u8_odd_offset(): i32 {
  unsafe {
    let buf = alloc(16) as u8*;
    let oddPtr = ((buf as usize) + 3) as u8*;
    atomicStore<u8>(oddPtr, 0x5au8, 0);
    let v = atomicLoad<u8>(oddPtr, 0);
    if (v != 0x5au8) return 1;
    let prev = atomicAdd<u8>(oddPtr, 3u8, 0);
    if (prev != 0x5au8) return 2;
    let after = atomicLoad<u8>(oddPtr, 0);
    if (after != 0x5du8) return 3;
  }
  return 0;
}

export function test_global_value_struct_assign(): i32 {
  setGlobalPoint(11, 22);
  let _ = clobberStack();
  if (gPoint.x != 11 || gPoint.y != 22) return 1;
  setGlobalPoint(33, 44);
  let _ = clobberStack();
  if (gPoint.x != 33 || gPoint.y != 44) return 2;
  return 0;
}
