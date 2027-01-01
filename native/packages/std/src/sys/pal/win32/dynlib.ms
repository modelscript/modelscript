// SPDX-License-Identifier: AGPL-3.0-or-later
// Win32 PAL capability: dynamic library loading (`LoadLibraryA` / `GetProcAddress` / `FreeLibrary`).

@external("kernel32", "LoadLibraryA")
declare function winLoadLibraryA(lpLibFileName: usize): usize;

@external("kernel32", "GetProcAddress")
declare function winGetProcAddress(hModule: usize, lpProcName: usize): usize;

@external("kernel32", "FreeLibrary")
declare function winFreeLibrary(hLibModule: usize): i32;

@external("dl", "dlcall0_i32")
declare function winDlcall0I32(sym: usize): i32;

@external("dl", "dlcall1_i32")
declare function winDlcall1I32(sym: usize, a0: i32): i32;

@external("dl", "dlcall2_i32")
declare function winDlcall2I32(sym: usize, a0: i32, a1: i32): i32;

@external("dl", "dlcall1_f64")
declare function winDlcall1F64(sym: usize, a0: f64): f64;

@external("dl", "dlcall2_f64")
declare function winDlcall2F64(sym: usize, a0: f64, a1: f64): f64;

@external("dl", "dlcall1_ptr_i32")
declare function winDlcall1PtrI32(sym: usize, p0: usize, a1: i32): i32;

@external("dl", "dlcall0_void")
declare function winDlcall0Void(sym: usize): void;

@external("dl", "dlcall1_void")
declare function winDlcall1Void(sym: usize, p0: usize): void;

export function palDlopen(path: usize, _flags: i32): usize {
  unsafe { return winLoadLibraryA(path); }
}

export function palDlsym(handle: usize, symbol: usize): usize {
  unsafe { return winGetProcAddress(handle, symbol); }
}

export function palDlclose(handle: usize): i32 {
  let ok: i32 = 0;
  unsafe { ok = winFreeLibrary(handle); }
  return 0 if ok != 0 else -1;
}

export function palDlcall0I32(sym: usize): i32 {
  unsafe { return winDlcall0I32(sym); }
}

export function palDlcall1I32(sym: usize, a0: i32): i32 {
  unsafe { return winDlcall1I32(sym, a0); }
}

export function palDlcall2I32(sym: usize, a0: i32, a1: i32): i32 {
  unsafe { return winDlcall2I32(sym, a0, a1); }
}

export function palDlcall1F64(sym: usize, a0: f64): f64 {
  unsafe { return winDlcall1F64(sym, a0); }
}

export function palDlcall2F64(sym: usize, a0: f64, a1: f64): f64 {
  unsafe { return winDlcall2F64(sym, a0, a1); }
}

export function palDlcall1PtrI32(sym: usize, p0: usize, a1: i32): i32 {
  unsafe { return winDlcall1PtrI32(sym, p0, a1); }
}

export function palDlcall0Void(sym: usize): void {
  unsafe { winDlcall0Void(sym); }
}

export function palDlcall1Void(sym: usize, p0: usize): void {
  unsafe { winDlcall1Void(sym, p0); }
}
