// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser WASM32 (`--target=browser`) Platform Abstraction Layer (PAL).
// Implements the complete `@modelscript/std/sys/pal*` surface with minimal `ms_browser` host imports
// for console I/O, monotonic/wall clocks, Web Crypto random bytes, and exit.
// Raw filesystem, sockets, subprocesses, dynamic libraries, and native fibers return `-ERR_ENOSYS` / `0` / `false`.

@external("ms_browser", "write")
declare function msBrowserWrite(fd: i32, ptr: usize, len: usize): i32;

@external("ms_browser", "monotonic_ns")
declare function msBrowserMonotonicNs(): i64;

@external("ms_browser", "realtime_ns")
declare function msBrowserRealtimeNs(): i64;

@external("ms_browser", "random_bytes")
declare function msBrowserRandom(ptr: usize, len: usize): i32;

@external("ms_browser", "exit")
declare function msBrowserExit(code: i32): void;

export const SCRATCH_IOVEC: usize = 16;
export const SCRATCH_COUNT: usize = 24;
export const SCRATCH_DESCRIPTOR: usize = 28;
export const SCRATCH_SIZES: usize = 32;
export const SCRATCH_WIDE: usize = 40;
export const SCRATCH_RECORD: usize = 64;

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

// Core PAL
export function writeDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  if (descriptor == STDOUT_DESCRIPTOR || descriptor == STDERR_DESCRIPTOR) {
    unsafe { return msBrowserWrite(descriptor, ptr, len); }
  }
  return -ERR_ENOSYS;
}

export function readDescriptor(_descriptor: i32, _ptr: usize, _len: usize): i32 { return -ERR_ENOSYS; }
export function closeDescriptor(_descriptor: i32): i32 { return -ERR_ENOSYS; }
export function openPath(_pathPtr: usize, _pathLen: usize, _flags: i32): i32 { return -ERR_ENOSYS; }

export function writeStdout(ptr: usize, len: usize): i32 {
  return writeDescriptor(STDOUT_DESCRIPTOR, ptr, len);
}

export function writeStderr(ptr: usize, len: usize): i32 {
  return writeDescriptor(STDERR_DESCRIPTOR, ptr, len);
}

export function countArguments(): i32 { return 0; }
export function copyArgument(_index: i32, _outPtr: usize, _maxLen: usize): i32 { return 0; }

export function exitProcess(code: i32): void {
  unsafe { msBrowserExit(code); }
}

// Filesystem (`sys/pal/fs`)
export function seekDescriptor(_descriptor: i32, _offset: i64, _whence: i32): i64 { return -(ERR_ENOSYS as i64); }
export function pathKind(_pathPtr: usize, _pathLen: usize): i32 { return -ERR_ENOSYS; }
export function pathSize(_pathPtr: usize, _pathLen: usize): i64 { return -(ERR_ENOSYS as i64); }
export function pathStat(_pathPtr: usize, _pathLen: usize, _followSymlinks: bool, _outPtr: usize): i32 { return -ERR_ENOSYS; }
export function unlinkPath(_pathPtr: usize, _pathLen: usize): i32 { return -ERR_ENOSYS; }
export function makeDirectory(_pathPtr: usize, _pathLen: usize): i32 { return -ERR_ENOSYS; }
export function removeDirectory(_pathPtr: usize, _pathLen: usize): i32 { return -ERR_ENOSYS; }
export function openDirectory(_pathPtr: usize, _pathLen: usize): i32 { return -ERR_ENOSYS; }
export function readDirectoryRaw(_descriptor: i32, _bufPtr: usize, _bufLen: usize, _cookie: i64): i32 { return -ERR_ENOSYS; }
export function renamePath(_oldPtr: usize, _oldLen: usize, _newPtr: usize, _newLen: usize): i32 { return -ERR_ENOSYS; }
export function truncateDescriptor(_descriptor: i32, _size: i64): i32 { return -ERR_ENOSYS; }
export function symlinkPath(_targetPtr: usize, _targetLen: usize, _linkPtr: usize, _linkLen: usize): i32 { return -ERR_ENOSYS; }
export function readLinkPath(_pathPtr: usize, _pathLen: usize, _outPtr: usize, _maxLen: usize): i32 { return -ERR_ENOSYS; }

// Network (`sys/pal/net`)
export function acceptConnection(_listener: i32): i32 { return -ERR_ENOSYS; }
export function receiveSocket(_socket: i32, _ptr: usize, _len: usize): i32 { return -ERR_ENOSYS; }
export function sendSocket(_socket: i32, _ptr: usize, _len: usize): i32 { return -ERR_ENOSYS; }
export function shutdownSocket(_socket: i32, _how: i32): i32 { return -ERR_ENOSYS; }
export function closeSocket(_socket: i32): i32 { return -ERR_ENOSYS; }
export function connectTcp(_ip: u32, _port: i32): i32 { return -ERR_ENOSYS; }
export function bindTcp(_ip: u32, _port: i32, _backlog: i32): i32 { return -ERR_ENOSYS; }
export function getSocketLocalPort(_fd: i32): i32 { return -ERR_ENOSYS; }
export function bindUdp(_ip: u32, _port: i32): i32 { return -ERR_ENOSYS; }
export function sendUdpTo(_fd: i32, _ptr: usize, _len: usize, _ip: u32, _port: i32): i32 { return -ERR_ENOSYS; }
export function receiveUdpFrom(_fd: i32, _ptr: usize, _len: usize, _outIpPtr: usize, _outPortPtr: usize): i32 { return -ERR_ENOSYS; }
export function resolveIpv4(_hostPtr: usize, _hostLen: usize): i64 { return -(ERR_ENOSYS as i64); }

// Environment (`sys/pal/env`)
export function countEnvironmentEntries(): i32 { return 0; }
export function copyEnvironmentEntry(_index: i32, _outPtr: usize, _maxLen: usize): i32 { return -1; }

// Time (`sys/pal/time`)
export function monotonicNanoseconds(): i64 {
  unsafe { return msBrowserMonotonicNs(); }
}

export function realtimeNanoseconds(): i64 {
  unsafe { return msBrowserRealtimeNs(); }
}

// Randomness (`sys/pal/random`)
export function fillRandomBytes(ptr: usize, len: usize): i32 {
  unsafe { return msBrowserRandom(ptr, len); }
}

// Poll (`sys/pal/poll`)
export function pollFdReadiness(_fd: i32, _events: i32, _timeoutNs: u64): i32 { return -ERR_ENOSYS; }
export function pollDescriptor(_fd: i32, _events: i32, _timeoutMs: i32): i32 { return -ERR_ENOSYS; }

// Process (`sys/pal/process`)
export function palProcessSpawn(_pathPtr: usize, _pathLen: usize, _argvPtr: usize, _argvCount: i32): i32 { return -ERR_ENOSYS; }
export function palProcessWait(_pid: i32, _outStatusPtr: usize): i32 { return -ERR_ENOSYS; }
export function palProcessTryWait(_pid: i32, _outStatusPtr: usize): i32 { return -ERR_ENOSYS; }
export function palProcessKill(_pid: i32, _sig: i32): i32 { return -ERR_ENOSYS; }
export function palProcessSpawnIo(_pp: usize, _pl: usize, _ap: usize, _ac: i32, _cp: usize, _cl: usize, _op: usize, _ol: usize, _ep: usize, _el: usize): i32 { return -ERR_ENOSYS; }
export function palProcessSpawnPiped(_pp: usize, _pl: usize, _ap: usize, _ac: i32, _cp: usize, _cl: usize, _ofp: usize): i32 { return -ERR_ENOSYS; }
export function palProcessReadPipe(_fd: i32, _ptr: usize, _len: usize): i32 { return -ERR_ENOSYS; }
export function palProcessWritePipe(_fd: i32, _ptr: usize, _len: usize): i32 { return -ERR_ENOSYS; }
export function palProcessClosePipe(_fd: i32): i32 { return -ERR_ENOSYS; }

// Dynamic library (`sys/pal/dynlib`)
export function palDlopen(_path: usize, _flags: i32): usize { return 0 as usize; }
export function palDlsym(_handle: usize, _symbol: usize): usize { return 0 as usize; }
export function palDlclose(_handle: usize): i32 { return -ERR_ENOSYS; }
export function palDlcall0I32(_sym: usize): i32 { return 0; }
export function palDlcall1I32(_sym: usize, _a0: i32): i32 { return 0; }
export function palDlcall2I32(_sym: usize, _a0: i32, _a1: i32): i32 { return 0; }
export function palDlcall1F64(_sym: usize, _a0: f64): f64 { return 0.0; }
export function palDlcall2F64(_sym: usize, _a0: f64, _a1: f64): f64 { return 0.0; }
export function palDlcall1PtrI32(_sym: usize, _p0: usize, _a1: i32): i32 { return 0; }
export function palDlcall0Void(_sym: usize): void {}
export function palDlcall1Void(_sym: usize, _p0: usize): void {}

// Native fibers (`sys/pal/fiber`)
export function palNativeFiberSupported(): i32 { return 0; }
export function palNativeFiberCreate(_stackBytes: i32, _fnIdx: i32, _arg: i32): i32 { return -ERR_ENOSYS; }
export function palNativeFiberResume(_id: i32): i32 { return -ERR_ENOSYS; }
export function palNativeFiberYield(): void {}
export function palNativeFiberDestroy(_id: i32): void {}

// TLS CA trust store (`sys/pal/tls-ca`)
export function systemCaBundlePathCount(): i32 { return 0; }
export function copySystemCaBundlePath(_index: i32, _outPtr: usize, _maxLen: usize): i32 { return 0; }
export function systemCaDirPath(_outPtr: usize, _maxLen: usize): i32 { return 0; }
export function hasSystemCaStore(): bool { return false; }

// Shared-memory IPC (`sys/pal/shm`)
export function shmAlloc(_size: i32): i32 { return -ERR_ENOSYS; }
export function shmWrite(_id: i32, _off: i32, _srcPtr: usize, _len: i32): i32 { return -ERR_ENOSYS; }
export function shmRead(_id: i32, _off: i32, _dstPtr: usize, _len: i32): i32 { return -ERR_ENOSYS; }
export function shmClose(_id: i32): i32 { return -ERR_ENOSYS; }
