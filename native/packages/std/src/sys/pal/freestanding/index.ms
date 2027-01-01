// SPDX-License-Identifier: AGPL-3.0-or-later
// Freestanding / bare-metal (`--target=freestanding|embedded|kernel|baremetal|bare-metal`) PAL.
// Implements every `@modelscript/std/sys/pal*` capability subpath in one self-contained module:
// zero host imports, zero OS dependencies, and zero allocator dependencies.
//
// Platform/BSP integrators plug in console output via `setFreestandingWriteHook` or
// `setFreestandingUartAddr`, exit handling via `setFreestandingExitHook`, clocks via
// `setFreestandingMonotonicClockHook` / `setFreestandingRealtimeClockHook`, CSPRNG via
// `setFreestandingRandomHook`, and static RAM via `freestandingStaticPoolInit`.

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
// Core types, descriptors, and flags (matches `wasi.ms` / `posix/index.ms`)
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

export enum SeekWhence {
  Start = 0,
  Current = 1,
  End = 2,
}

export enum FileKind {
  Directory = 3,
  Regular = 4,
  Symlink = 7,
}

export enum ShutdownHow {
  Read = 1,
  Write = 2,
  Both = 3,
}

export const POLL_READ: i32 = 1;
export const POLL_WRITE: i32 = 2;
export const POLL_ERROR: i32 = 4;

const ERR_ENOSYS: i32 = 38;

// ---------------------------------------------------------------------------
// Pluggable bare-metal hardware hooks & static pool state
// ---------------------------------------------------------------------------

let gWriteHook: ((i32, usize, usize) => i32)? = null;
let gUartAddr: usize = 0;
let gExitHook: ((i32) => void)? = null;
let gMonotonicClockHook: (() => i64)? = null;
let gRealtimeClockHook: (() => i64)? = null;
let gRandomHook: ((usize, usize) => i32)? = null;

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

// Registers a monotonic nanosecond clock callback for `monotonicNanoseconds()`.
export function setFreestandingMonotonicClockHook(fn: () => i64): void {
  gMonotonicClockHook = fn;
}

// Registers a wall-clock nanosecond callback for `realtimeNanoseconds()`.
export function setFreestandingRealtimeClockHook(fn: () => i64): void {
  gRealtimeClockHook = fn;
}

// Registers a hardware RNG / CSPRNG callback for `fillRandomBytes(ptr, len)`.
export function setFreestandingRandomHook(fn: (usize, usize) => i32): void {
  gRandomHook = fn;
}

// Performs a single volatile byte store to a memory-mapped UART TX register.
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
// Core PAL (`@modelscript/std/sys/pal`)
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

export function readDescriptor(_descriptor: i32, _ptr: usize, _len: usize): i32 {
  return -ERR_ENOSYS;
}

export function closeDescriptor(_descriptor: i32): i32 {
  return -ERR_ENOSYS;
}

export function openPath(_pathPtr: usize, _pathLen: usize, _flags: i32): i32 {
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

export function copyArgument(_index: i32, _outPtr: usize, _maxLen: usize): i32 {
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

// ---------------------------------------------------------------------------
// Filesystem capability (`@modelscript/std/sys/pal/fs`)
// ---------------------------------------------------------------------------

export function seekDescriptor(_descriptor: i32, _offset: i64, _whence: i32): i64 {
  return -(ERR_ENOSYS as i64);
}

export function pathKind(_pathPtr: usize, _pathLen: usize): i32 {
  return -ERR_ENOSYS;
}

export function pathSize(_pathPtr: usize, _pathLen: usize): i64 {
  return -(ERR_ENOSYS as i64);
}

export function pathStat(_pathPtr: usize, _pathLen: usize, _followSymlinks: bool, _outPtr: usize): i32 {
  return -ERR_ENOSYS;
}

export function unlinkPath(_pathPtr: usize, _pathLen: usize): i32 {
  return -ERR_ENOSYS;
}

export function makeDirectory(_pathPtr: usize, _pathLen: usize): i32 {
  return -ERR_ENOSYS;
}

export function removeDirectory(_pathPtr: usize, _pathLen: usize): i32 {
  return -ERR_ENOSYS;
}

export function openDirectory(_pathPtr: usize, _pathLen: usize): i32 {
  return -ERR_ENOSYS;
}

export function readDirectoryRaw(_descriptor: i32, _bufPtr: usize, _bufLen: usize, _cookie: i64): i32 {
  return -ERR_ENOSYS;
}

export function renamePath(_oldPtr: usize, _oldLen: usize, _newPtr: usize, _newLen: usize): i32 {
  return -ERR_ENOSYS;
}

export function truncateDescriptor(_descriptor: i32, _size: i64): i32 {
  return -ERR_ENOSYS;
}

export function symlinkPath(_targetPtr: usize, _targetLen: usize, _linkPtr: usize, _linkLen: usize): i32 {
  return -ERR_ENOSYS;
}

export function readLinkPath(_pathPtr: usize, _pathLen: usize, _outPtr: usize, _maxLen: usize): i32 {
  return -ERR_ENOSYS;
}

// ---------------------------------------------------------------------------
// Network capability (`@modelscript/std/sys/pal/net`)
// ---------------------------------------------------------------------------

export function acceptConnection(_listener: i32): i32 {
  return -ERR_ENOSYS;
}

export function receiveSocket(_socket: i32, _ptr: usize, _len: usize): i32 {
  return -ERR_ENOSYS;
}

export function sendSocket(_socket: i32, _ptr: usize, _len: usize): i32 {
  return -ERR_ENOSYS;
}

export function shutdownSocket(_socket: i32, _how: i32): i32 {
  return -ERR_ENOSYS;
}

export function closeSocket(_socket: i32): i32 {
  return -ERR_ENOSYS;
}

export function connectTcp(_ip: u32, _port: i32): i32 {
  return -ERR_ENOSYS;
}

export function bindTcp(_ip: u32, _port: i32, _backlog: i32): i32 {
  return -ERR_ENOSYS;
}

export function getSocketLocalPort(_fd: i32): i32 {
  return -ERR_ENOSYS;
}

export function bindUdp(_ip: u32, _port: i32): i32 {
  return -ERR_ENOSYS;
}

export function sendUdpTo(_fd: i32, _ptr: usize, _len: usize, _ip: u32, _port: i32): i32 {
  return -ERR_ENOSYS;
}

export function receiveUdpFrom(_fd: i32, _ptr: usize, _len: usize, _outIpPtr: usize, _outPortPtr: usize): i32 {
  return -ERR_ENOSYS;
}

export function resolveIpv4(_hostPtr: usize, _hostLen: usize): i64 {
  return -(ERR_ENOSYS as i64);
}

// ---------------------------------------------------------------------------
// Environment capability (`@modelscript/std/sys/pal/env`)
// ---------------------------------------------------------------------------

export function countEnvironmentEntries(): i32 {
  return 0;
}

export function copyEnvironmentEntry(_index: i32, _outPtr: usize, _maxLen: usize): i32 {
  return -1;
}

// ---------------------------------------------------------------------------
// Time capability (`@modelscript/std/sys/pal/time`)
// ---------------------------------------------------------------------------

export function monotonicNanoseconds(): i64 {
  let hook = gMonotonicClockHook;
  if (hook != null) return hook();
  return 0 as i64;
}

export function realtimeNanoseconds(): i64 {
  let hook = gRealtimeClockHook;
  if (hook != null) return hook();
  return 0 as i64;
}

// ---------------------------------------------------------------------------
// Randomness capability (`@modelscript/std/sys/pal/random`)
// ---------------------------------------------------------------------------

export function fillRandomBytes(ptr: usize, len: usize): i32 {
  let hook = gRandomHook;
  if (hook != null) return hook(ptr, len);
  return -ERR_ENOSYS;
}

// ---------------------------------------------------------------------------
// Poll capability (`@modelscript/std/sys/pal/poll`)
// ---------------------------------------------------------------------------

export function pollFdReadiness(_fd: i32, _events: i32, _timeoutNs: u64): i32 {
  return -ERR_ENOSYS;
}

export function pollDescriptor(_fd: i32, _events: i32, _timeoutMs: i32): i32 {
  return -ERR_ENOSYS;
}

// ---------------------------------------------------------------------------
// Process capability (`@modelscript/std/sys/pal/process`)
// ---------------------------------------------------------------------------

export function palProcessSpawn(_pathPtr: usize, _pathLen: usize, _argvPtr: usize, _argvCount: i32): i32 {
  return -ERR_ENOSYS;
}

export function palProcessWait(_pid: i32, _outStatusPtr: usize): i32 {
  return -ERR_ENOSYS;
}

export function palProcessTryWait(_pid: i32, _outStatusPtr: usize): i32 {
  return -ERR_ENOSYS;
}

export function palProcessKill(_pid: i32, _sig: i32): i32 {
  return -ERR_ENOSYS;
}

export function palProcessSpawnIo(
  _pathPtr: usize,
  _pathLen: usize,
  _argvPtr: usize,
  _argvCount: i32,
  _cwdPtr: usize,
  _cwdLen: usize,
  _outPtr: usize,
  _outLen: usize,
  _errPtr: usize,
  _errLen: usize
): i32 {
  return -ERR_ENOSYS;
}

export function palProcessSpawnPiped(
  _pathPtr: usize,
  _pathLen: usize,
  _argvPtr: usize,
  _argvCount: i32,
  _cwdPtr: usize,
  _cwdLen: usize,
  _outFdsPtr: usize
): i32 {
  return -ERR_ENOSYS;
}

export function palProcessReadPipe(_fd: i32, _ptr: usize, _len: usize): i32 {
  return -ERR_ENOSYS;
}

export function palProcessWritePipe(_fd: i32, _ptr: usize, _len: usize): i32 {
  return -ERR_ENOSYS;
}

export function palProcessClosePipe(_fd: i32): i32 {
  return -ERR_ENOSYS;
}

// ---------------------------------------------------------------------------
// Dynamic library capability (`@modelscript/std/sys/pal/dynlib`)
// ---------------------------------------------------------------------------

export function palDlopen(_path: usize, _flags: i32): usize {
  return 0 as usize;
}

export function palDlsym(_handle: usize, _symbol: usize): usize {
  return 0 as usize;
}

export function palDlclose(_handle: usize): i32 {
  return -ERR_ENOSYS;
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

// ---------------------------------------------------------------------------
// Native fiber capability (`@modelscript/std/sys/pal/fiber`)
// ---------------------------------------------------------------------------

export function palNativeFiberSupported(): i32 {
  return 0;
}

export function palNativeFiberCreate(_stackBytes: i32, _fnIdx: i32, _arg: i32): i32 {
  return -ERR_ENOSYS;
}

export function palNativeFiberResume(_id: i32): i32 {
  return -ERR_ENOSYS;
}

export function palNativeFiberYield(): void {}

export function palNativeFiberDestroy(_id: i32): void {}

// ---------------------------------------------------------------------------
// TLS CA store capability (`@modelscript/std/sys/pal/tls-ca`)
// ---------------------------------------------------------------------------

export function systemCaBundlePathCount(): i32 {
  return 0;
}

export function copySystemCaBundlePath(_index: i32, _outPtr: usize, _maxLen: usize): i32 {
  return 0;
}

export function systemCaDirPath(_outPtr: usize, _maxLen: usize): i32 {
  return 0;
}

export function hasSystemCaStore(): bool {
  return false;
}

// ---------------------------------------------------------------------------
// Shared-memory IPC capability (`@modelscript/std/sys/pal/shm`)
// ---------------------------------------------------------------------------

export function shmAlloc(_size: i32): i32 {
  return -ERR_ENOSYS;
}

export function shmWrite(_id: i32, _off: i32, _srcPtr: usize, _len: i32): i32 {
  return -ERR_ENOSYS;
}

export function shmRead(_id: i32, _off: i32, _dstPtr: usize, _len: i32): i32 {
  return -ERR_ENOSYS;
}

export function shmClose(_id: i32): i32 {
  return -ERR_ENOSYS;
}

// ---------------------------------------------------------------------------
// OS metadata capability (`@modelscript/std/sys/pal/os`)
// ---------------------------------------------------------------------------

export function palPlatformName(): u8* {
  return "freestanding" as u8*;
}

export function palArchName(): u8* {
  return "baremetal" as u8*;
}

export function palPathSeparator(): u8* {
  return "/" as u8*;
}

export function palNewline(): u8* {
  return "\n" as u8*;
}

export function palDefaultTempDir(): u8* {
  return "/tmp" as u8*;
}

export function palHomeEnvVar(): u8* {
  return "HOME" as u8*;
}

export function palCwdEnvVar(): u8* {
  return "PWD" as u8*;
}
