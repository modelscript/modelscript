// SPDX-License-Identifier: AGPL-3.0-or-later
// iOS PAL capability: dynamic library loading (disallowed for unsigned libraries in iOS App Store apps).

export function palDlopen(_path: usize, _flags: i32): usize {
  return 0 as usize;
}

export function palDlsym(_handle: usize, _symbol: usize): usize {
  return 0 as usize;
}

export function palDlclose(_handle: usize): i32 {
  return -38;
}

export function palDlcall0I32(_sym: usize): i32 {
  return 0;
}

export function palDlcall1I32(_sym: usize, _a0: i32): i32 {
  return 0;
}

export function palDlcall2I32(_sym: usize, _a0: i32, _a1: i32): i32 {
  return 0;
}

export function palDlcall1F64(_sym: usize, _a0: f64): f64 {
  return 0.0;
}

export function palDlcall2F64(_sym: usize, _a0: f64, _a1: f64): f64 {
  return 0.0;
}

export function palDlcall1PtrI32(_sym: usize, _p0: usize, _a1: i32): i32 {
  return 0;
}

export function palDlcall0Void(_sym: usize): void {}

export function palDlcall1Void(_sym: usize, _p0: usize): void {}
