// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable dynamic library loader (`@modelscript/std/sys/dynlib`).
// Delegates loading and symbol invocation to `@modelscript/std/sys/pal/dynlib`.
import { Closeable } from "@modelscript/std/core/closeable";
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import {
  palDlcall0I32,
  palDlcall0Void,
  palDlcall1F64,
  palDlcall1I32,
  palDlcall1PtrI32,
  palDlcall1Void,
  palDlcall2F64,
  palDlcall2I32,
  palDlclose,
  palDlopen,
  palDlsym,
} from "@modelscript/std/sys/pal/dynlib";
import { String } from "@modelscript/std/text/string";

export const RTLD_LAZY: i32 = 1;
export const RTLD_NOW: i32 = 2;
export const RTLD_LOCAL: i32 = 0;
export const RTLD_GLOBAL: i32 = 256;

function dlopenRaw(path: usize, flags: i32): usize {
  return palDlopen(path, flags);
}

function dlsymRaw(handle: usize, symbol: usize): usize {
  return palDlsym(handle, symbol);
}

function dlcloseRaw(handle: usize): i32 {
  return palDlclose(handle);
}

function dlcall0I32Raw(sym: usize): i32 {
  return palDlcall0I32(sym);
}

function dlcall1I32Raw(sym: usize, a0: i32): i32 {
  return palDlcall1I32(sym, a0);
}

function dlcall2I32Raw(sym: usize, a0: i32, a1: i32): i32 {
  return palDlcall2I32(sym, a0, a1);
}

function dlcall1F64Raw(sym: usize, a0: f64): f64 {
  return palDlcall1F64(sym, a0);
}

function dlcall2F64Raw(sym: usize, a0: f64, a1: f64): f64 {
  return palDlcall2F64(sym, a0, a1);
}

function dlcall1PtrI32Raw(sym: usize, p0: usize, a1: i32): i32 {
  return palDlcall1PtrI32(sym, p0, a1);
}

function dlcall0VoidRaw(sym: usize): void {
  palDlcall0Void(sym);
}

function dlcall1VoidRaw(sym: usize, p0: usize): void {
  palDlcall1Void(sym, p0);
}

function copyToScratchCStr(s: String): usize {
  let len = s.len as usize;
  let buf = scratchAlloc(len + 1);
  if (len > 0) copyBytes(buf, s.data as usize, len);
  unsafe {
    (buf as u8*)[len] = 0u8;
  }
  return buf;
}

export class DynamicLib implements Closeable {
  private handle: usize;

  constructor(handle: usize) {
    this.handle = handle;
  }

  static open(path: String): DynamicLib? {
    return DynamicLib.openWithFlags(path, RTLD_LAZY);
  }

  static openWithFlags(path: String, flags: i32): DynamicLib? {
    if (path.len <= 0) return null;
    let mark = scratchMark();
    let cPath = copyToScratchCStr(path);
    let h: usize = 0;
    unsafe { h = dlopenRaw(cPath, flags); }
    scratchReset(mark);
    if (h == (0 as usize)) return null;
    return new DynamicLib(h);
  }

  isOpen(): bool {
    return this.handle != (0 as usize);
  }

  rawHandle(): usize {
    return this.handle;
  }

  rawSymbol(name: String): usize {
    if (this.handle == (0 as usize) || name.len <= 0) return 0 as usize;
    let mark = scratchMark();
    let cName = copyToScratchCStr(name);
    let sym: usize = 0;
    unsafe { sym = dlsymRaw(this.handle, cName); }
    scratchReset(mark);
    return sym;
  }

  callI32_0(sym: usize): i32 {
    if (this.handle == (0 as usize) || sym == (0 as usize)) return 0;
    let res: i32 = 0;
    unsafe { res = dlcall0I32Raw(sym); }
    return res;
  }

  callI32_1(sym: usize, a0: i32): i32 {
    if (this.handle == (0 as usize) || sym == (0 as usize)) return 0;
    let res: i32 = 0;
    unsafe { res = dlcall1I32Raw(sym, a0); }
    return res;
  }

  callI32_2(sym: usize, a0: i32, a1: i32): i32 {
    if (this.handle == (0 as usize) || sym == (0 as usize)) return 0;
    let res: i32 = 0;
    unsafe { res = dlcall2I32Raw(sym, a0, a1); }
    return res;
  }

  callF64_1(sym: usize, a0: f64): f64 {
    if (this.handle == (0 as usize) || sym == (0 as usize)) return 0.0;
    let res: f64 = 0.0;
    unsafe { res = dlcall1F64Raw(sym, a0); }
    return res;
  }

  callF64_2(sym: usize, a0: f64, a1: f64): f64 {
    if (this.handle == (0 as usize) || sym == (0 as usize)) return 0.0;
    let res: f64 = 0.0;
    unsafe { res = dlcall2F64Raw(sym, a0, a1); }
    return res;
  }

  callPtrI32_i32(sym: usize, p0: usize, a1: i32): i32 {
    if (this.handle == (0 as usize) || sym == (0 as usize)) return 0;
    let res: i32 = 0;
    unsafe { res = dlcall1PtrI32Raw(sym, p0, a1); }
    return res;
  }

  callVoid_0(sym: usize): void {
    if (this.handle == (0 as usize) || sym == (0 as usize)) return;
    unsafe { dlcall0VoidRaw(sym); }
  }

  callVoid_1(sym: usize, p0: usize): void {
    if (this.handle == (0 as usize) || sym == (0 as usize)) return;
    unsafe { dlcall1VoidRaw(sym, p0); }
  }

  close(): void {
    if (this.handle != (0 as usize)) {
      unsafe { let _rc = dlcloseRaw(this.handle); }
      this.handle = 0 as usize;
    }
  }
}
