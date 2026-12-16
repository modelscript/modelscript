// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable OS Abstraction Layer for WASM, Linux, Windows, Bare-Metal UART, and GPU targets.
import { host_exit, host_print, host_read_file, host_write_file } from "../alloc/arena";
import { nesPpuIsReady, nesPpuWrite } from "../sys/bsp/nes_ppu";

export const OS_TARGET_WASM: i32 = 1;
export const OS_TARGET_LINUX: i32 = 2;
export const OS_TARGET_WINDOWS: i32 = 3;
export const OS_TARGET_BARE_UART: i32 = 4;
export const OS_TARGET_GPU: i32 = 5;
export const OS_TARGET_MSX_USER: i32 = 6;
export const OS_TARGET_KERNEL64: i32 = 7;
export const OS_TARGET_6502: i32 = 8;

export function osAutoTarget(): i32 {
  let m: i32 = targetMode();
  if (m == 4 || m == 5) return OS_TARGET_6502;
  if (m == 3) return OS_TARGET_KERNEL64;
  if (m == 2) return OS_TARGET_MSX_USER;
  if (m == 1) return OS_TARGET_LINUX;
  return OS_TARGET_WASM;
}

export const OS_CAP_ALLOC: i32 = 1;
export const OS_CAP_CONSOLE: i32 = 2;
export const OS_CAP_FS: i32 = 4;
export const OS_CAP_CLOCK: i32 = 8;
export const OS_CAP_GPU: i32 = 16;
export const OS_CAP_PROCESS: i32 = 32;

// Optional MMIO / staging ring buffer bound by bare-metal or GPU targets (zero-stdAlloc).
let osStubBufPtr: usize = 0;
let osStubBufCap: i32 = 0;
let osStubBufLen: i32 = 0;
let osUartMmioAddr: usize = 0;
let osMonotonicTickNs: i64 = 0;

export function osCapabilities(target: i32): i32 {
  if (target == OS_TARGET_WASM || target == OS_TARGET_LINUX || target == OS_TARGET_WINDOWS || target == OS_TARGET_MSX_USER) {
    return OS_CAP_ALLOC | OS_CAP_CONSOLE | OS_CAP_FS | OS_CAP_CLOCK | OS_CAP_PROCESS;
  }
  if (target == OS_TARGET_BARE_UART || target == OS_TARGET_KERNEL64 || target == OS_TARGET_6502) {
    return OS_CAP_ALLOC | OS_CAP_CONSOLE | OS_CAP_CLOCK;
  }
  if (target == OS_TARGET_GPU) {
    return OS_CAP_GPU;
  }
  return 0;
}

export function osHasCapability(target: i32, cap: i32): bool {
  if (cap == 0) return false;
  return (osCapabilities(target) & cap) == cap;
}

export function osBindConsoleStub(bufPtr: usize, cap: i32, mmioAddr: usize): void {
  osStubBufPtr = bufPtr;
  osStubBufCap = cap > 0 ? cap : 0;
  osStubBufLen = 0;
  osUartMmioAddr = mmioAddr;
}

export function osConsoleStubLen(): i32 {
  return osStubBufLen;
}

export function osWriteConsole(target: i32, ptr: usize, len: i32): i32 {
  if (ptr == 0 || len <= 0) return 0;
  if (targetMode() == 3) {
    for (let i: i32 = 0; i < len; i++) {
      let ch: u8 = load<u8>(ptr + (i as usize));
      if (ch == (10 as u8)) {
        let s0: i32 = 0;
        while (((inb(0x3FD) as i32) & 0x20) == 0 && s0 < 100000) s0 += 1;
        outb(0x3F8, 13 as u8);
      }
      let s1: i32 = 0;
      while (((inb(0x3FD) as i32) & 0x20) == 0 && s1 < 100000) s1 += 1;
      outb(0x3F8, ch);
    }
    return len;
  }
  if (targetMode() == 4) {
    host_print(ptr, len);
    if (nesPpuIsReady()) {
      nesPpuWrite(ptr, len);
    }
    return len;
  }
  if (target == OS_TARGET_WASM || target == OS_TARGET_LINUX || target == OS_TARGET_WINDOWS || target == OS_TARGET_MSX_USER || target == OS_TARGET_6502) {
    host_print(ptr, len);
    return len;
  }
  if (target == OS_TARGET_BARE_UART || target == OS_TARGET_GPU) {
    let written: i32 = 0;
    for (let i: i32 = 0; i < len; i++) {
      let b: u8 = load<u8>(ptr + (i as usize));
      if (target == OS_TARGET_BARE_UART && osUartMmioAddr != 0) {
        store<u8>(osUartMmioAddr, b);
      }
      if (osStubBufPtr != 0 && osStubBufLen < osStubBufCap) {
        store<u8>(osStubBufPtr + (osStubBufLen as usize), b);
        osStubBufLen += 1;
        written += 1;
      } else if (target == OS_TARGET_BARE_UART) {
        written += 1;
      }
    }
    return written;
  }
  return 0;
}

export function osAllocPages(target: i32, pages: i32): usize {
  if (pages <= 0) return 0;
  if (!osHasCapability(target, OS_CAP_ALLOC)) return 0;
  let prevPages: i32 = memory.grow(pages);
  if (prevPages < 0) return 0;
  return (prevPages as usize) << 16;
}

export function osTimeNs(target: i32): i64 {
  if (!osHasCapability(target, OS_CAP_CLOCK)) {
    return 0 as i64;
  }
  osMonotonicTickNs = osMonotonicTickNs + (1000 as i64);
  return osMonotonicTickNs;
}

export function osReadFile(target: i32, pathPtr: usize, pathLen: i32, outPtr: usize, maxLen: i32): i32 {
  if (targetMode() == 3) return -1;
  if (!osHasCapability(target, OS_CAP_FS)) return -1;
  if (pathPtr == 0 || pathLen <= 0 || outPtr == 0 || maxLen <= 0) return -1;
  return host_read_file(pathPtr, pathLen, outPtr, maxLen);
}

export function osWriteFile(target: i32, pathPtr: usize, pathLen: i32, dataPtr: usize, dataLen: i32): i32 {
  if (targetMode() == 3) return -1;
  if (!osHasCapability(target, OS_CAP_FS)) return -1;
  if (pathPtr == 0 || pathLen <= 0 || dataLen < 0 || (dataLen > 0 && dataPtr == 0)) return -1;
  return host_write_file(pathPtr, pathLen, dataPtr, dataLen);
}

export function osExit(target: i32, code: i32): void {
  if (targetMode() == 3) {
    cli();
    hlt();
    return;
  }
  if (!osHasCapability(target, OS_CAP_PROCESS)) return;
  host_exit(code);
}
