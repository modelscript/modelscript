// SPDX-License-Identifier: AGPL-3.0-or-later
// Freestanding / bare-metal (`--target=freestanding|embedded|kernel|baremetal|bare-metal`) PAL.
// Selected via `@modelscript/std/sys/pal` on bare-metal targets.
//
// 100% self-contained: zero host imports, zero OS dependencies, and zero allocator dependencies.
// Platform integrators plug in console output via `setFreestandingWriteHook` or `setFreestandingUartAddr`,
// exit handling via `setFreestandingExitHook`, and static RAM via `freestandingStaticPoolInit`.

// ---------------------------------------------------------------------------
// Fixed low-memory scratch area (matches `wasi.ms`; below data segment at 1024)
// ---------------------------------------------------------------------------

export const SCRATCH_IOVEC: usize = 16;
export const SCRATCH_COUNT: usize = 24;
export const SCRATCH_DESCRIPTOR: usize = 28;
export const SCRATCH_SIZES: usize = 32;
export const SCRATCH_WIDE: usize = 40;
export const SCRATCH_RECORD: usize = 64;

// ---------------------------------------------------------------------------
// Core types, descriptors, and flags (matches `wasi.ms`)
// ---------------------------------------------------------------------------

export newtype Descriptor = i32;
export const INVALID_DESCRIPTOR: Descriptor = (-1) as Descriptor;
export const STDIN_DESCRIPTOR: i32 = 0;
export const STDOUT_DESCRIPTOR: i32 = 1;
export const STDERR_DESCRIPTOR: i32 = 2;
export const PREOPEN_DIRECTORY_DESCRIPTOR: i32 = 3;

export enum OpenFlags {
  Read = 1,
  Write = 2,
  Create = 4,
  Truncate = 8,
  Append = 16,
  Directory = 32,
  Exclusive = 64,
}

const ERR_ENOSYS: i32 = 38;

// ---------------------------------------------------------------------------
// Pluggable bare-metal hardware hooks & static pool state
// ---------------------------------------------------------------------------

let gWriteHook: ((i32, usize, usize) => i32)? = null;
let gUartAddr: usize = 0;
let gExitHook: ((i32) => void)? = null;

let gStaticPoolBase: usize = 0;
let gStaticPoolSize: usize = 0;
let gStaticPoolOffset: usize = 0;

// Registers a callback for `writeDescriptor` / `writeStdout` / `writeStderr`. Takes precedence over `gUartAddr`.
export function setFreestandingWriteHook(fn: (i32, usize, usize) => i32): void {
  gWriteHook = fn;
}

// Configures a memory-mapped UART transmit byte register used when no write hook is installed.
export function setFreestandingUartAddr(addr: usize): void {
  gUartAddr = addr;
}

// Registers a callback invoked by `exitProcess`. When unset, `exitProcess` traps.
export function setFreestandingExitHook(fn: (i32) => void): void {
  gExitHook = fn;
}

// Performs a single volatile byte store to a memory-mapped UART TX register.
@effects(no_alloc, no_throws, no_block)
export function freestandingUartWriteByte(uartAddr: usize, b: u8): void {
  unsafe {
    volatileStore<u8>(uartAddr as u8*, b);
  }
}

// Initializes the static linear-memory bump pool over `[base, base + size)`.
export function freestandingStaticPoolInit(base: usize, size: usize): void {
  gStaticPoolBase = base;
  gStaticPoolSize = size;
  gStaticPoolOffset = 0;
}

// 8-byte aligned zero-initializing bump allocator over the caller-supplied static RAM slice.
// Returns 0 if the pool is uninitialized or exhausted.
@effects(no_throws, no_block)
export function freestandingStaticAlloc(bytes: usize): usize {
  if (gStaticPoolBase == 0) return 0;
  let alignMask: usize = 7;
  let cur = (gStaticPoolOffset + alignMask) & (~alignMask);
  let alignedBytes = (bytes + alignMask) & (~alignMask);
  if (cur > gStaticPoolSize || alignedBytes > gStaticPoolSize - cur) {
    return 0;
  }
  let addr = gStaticPoolBase + cur;
  gStaticPoolOffset = cur + alignedBytes;
  unsafe {
    let dst = addr as u8*;
    let i: usize = 0;
    while (i < alignedBytes) {
      dst[i] = 0u8;
      i += 1;
    }
  }
  return addr;
}

export function freestandingStaticUsedBytes(): usize {
  return gStaticPoolOffset;
}

export function freestandingStaticCapacity(): usize {
  return gStaticPoolSize;
}

// ---------------------------------------------------------------------------
// Core PAL functions (matches `wasi.ms`)
// ---------------------------------------------------------------------------

// Routes writes to the registered hook if set, else to the configured MMIO UART address, else `-ENOSYS`.
export function writeDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  let hook = gWriteHook;
  if (hook != null) {
    return hook(descriptor, ptr, len);
  }
  let uart = gUartAddr;
  if (uart != 0) {
    unsafe {
      let src = ptr as u8*;
      let i: usize = 0;
      while (i < len) {
        freestandingUartWriteByte(uart, src[i]);
        i += 1;
      }
    }
    return len as i32;
  }
  return -ERR_ENOSYS;
}

export function readDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  return -ERR_ENOSYS;
}

export function closeDescriptor(descriptor: i32): i32 {
  return -ERR_ENOSYS;
}

export function openPath(pathPtr: usize, pathLen: usize, flags: i32): i32 {
  return -ERR_ENOSYS;
}

export function writeStdout(ptr: usize, len: usize): i32 {
  return writeDescriptor(STDOUT_DESCRIPTOR, ptr, len);
}

export function writeStderr(ptr: usize, len: usize): i32 {
  return writeDescriptor(STDERR_DESCRIPTOR, ptr, len);
}

export function countArguments(): i32 {
  return 0;
}

export function copyArgument(index: i32, outPtr: usize, maxLen: usize): i32 {
  return 0;
}

export function exitProcess(code: i32): void {
  let hook = gExitHook;
  if (hook != null) {
    hook(code);
    return;
  }
  __trap();
}
