// SPDX-License-Identifier: AGPL-3.0-or-later
// POSIX PAL capability: dynamic library loading (`@modelscript/std/sys/pal/dynlib`).
// Routes through `@external("dl", ...)` bridged by `emit/c23-runtime.ms` (dlopen/dlsym/dlclose).

@external("dl", "dlopen")
declare function dlopenRaw(path: usize, flags: i32): usize;

@external("dl", "dlsym")
declare function dlsymRaw(handle: usize, symbol: usize): usize;

@external("dl", "dlclose")
declare function dlcloseRaw(handle: usize): i32;

@external("dl", "dlcall0_i32")
declare function dlcall0I32Raw(sym: usize): i32;

@external("dl", "dlcall1_i32")
declare function dlcall1I32Raw(sym: usize, a0: i32): i32;

@external("dl", "dlcall2_i32")
declare function dlcall2I32Raw(sym: usize, a0: i32, a1: i32): i32;

@external("dl", "dlcall1_f64")
declare function dlcall1F64Raw(sym: usize, a0: f64): f64;

@external("dl", "dlcall2_f64")
declare function dlcall2F64Raw(sym: usize, a0: f64, a1: f64): f64;

@external("dl", "dlcall1_ptr_i32")
declare function dlcall1PtrI32Raw(sym: usize, p0: usize, a1: i32): i32;

@external("dl", "dlcall0_void")
declare function dlcall0VoidRaw(sym: usize): void;

@external("dl", "dlcall1_void")
declare function dlcall1VoidRaw(sym: usize, p0: usize): void;

export function palDlopen(path: usize, flags: i32): usize {
  unsafe { return dlopenRaw(path, flags); }
}

export function palDlsym(handle: usize, symbol: usize): usize {
  unsafe { return dlsymRaw(handle, symbol); }
}

export function palDlclose(handle: usize): i32 {
  unsafe { return dlcloseRaw(handle); }
}

export function palDlcall0I32(sym: usize): i32 {
  unsafe { return dlcall0I32Raw(sym); }
}

export function palDlcall1I32(sym: usize, a0: i32): i32 {
  unsafe { return dlcall1I32Raw(sym, a0); }
}

export function palDlcall2I32(sym: usize, a0: i32, a1: i32): i32 {
  unsafe { return dlcall2I32Raw(sym, a0, a1); }
}

export function palDlcall1F64(sym: usize, a0: f64): f64 {
  unsafe { return dlcall1F64Raw(sym, a0); }
}

export function palDlcall2F64(sym: usize, a0: f64, a1: f64): f64 {
  unsafe { return dlcall2F64Raw(sym, a0, a1); }
}

export function palDlcall1PtrI32(sym: usize, p0: usize, a1: i32): i32 {
  unsafe { return dlcall1PtrI32Raw(sym, p0, a1); }
}

export function palDlcall0Void(sym: usize): void {
  unsafe { dlcall0VoidRaw(sym); }
}

export function palDlcall1Void(sym: usize, p0: usize): void {
  unsafe { dlcall1VoidRaw(sym, p0); }
}
