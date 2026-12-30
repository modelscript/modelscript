// SPDX-License-Identifier: AGPL-3.0-or-later
// Native Windows (`--target=win32` / `--target=windows`) Platform Abstraction Layer (PAL).
// Selected via `@modelscript/std/sys/pal` when targeting Win32.
//
// Contract: every function returns a non-negative count / descriptor on success and `-errno`
// (WASI errno numbers matching `Error.fromErrno`) on failure. Zero allocator dependency.

// ---------------------------------------------------------------------------
// Kernel32 / BCrypt / Winsock2 FFI declarations
// ---------------------------------------------------------------------------

@external("kernel32", "GetStdHandle")
@alloc(NoRetain)
declare function winGetStdHandle(nStdHandle: i32): i64;

@external("kernel32", "ReadFile")
@alloc(NoRetain)
declare function winReadFile(
  hFile: i64,
  lpBuffer: usize,
  nNumberOfBytesToRead: u32,
  lpNumberOfBytesRead: usize,
  lpOverlapped: usize
): i32;

@external("kernel32", "WriteFile")
@alloc(NoRetain)
declare function winWriteFile(
  hFile: i64,
  lpBuffer: usize,
  nNumberOfBytesToWrite: u32,
  lpNumberOfBytesWritten: usize,
  lpOverlapped: usize
): i32;

@external("kernel32", "CloseHandle")
@alloc(NoRetain)
declare function winCloseHandle(hObject: i64): i32;

@external("kernel32", "CreateFileA")
@alloc(NoRetain)
declare function winCreateFileA(
  lpFileName: usize,
  dwDesiredAccess: u32,
  dwShareMode: u32,
  lpSecurityAttributes: usize,
  dwCreationDisposition: u32,
  dwFlagsAndAttributes: u32,
  hTemplateFile: i64
): i64;

@external("kernel32", "SetFilePointerEx")
@alloc(NoRetain)
declare function winSetFilePointerEx(
  hFile: i64,
  liDistanceToMove: i64,
  lpNewFilePointer: usize,
  dwMoveMethod: u32
): i32;

@external("kernel32", "DeleteFileA")
@alloc(NoRetain)
declare function winDeleteFileA(lpFileName: usize): i32;

@external("kernel32", "CreateDirectoryA")
@alloc(NoRetain)
declare function winCreateDirectoryA(lpPathName: usize, lpSecurityAttributes: usize): i32;

@external("kernel32", "RemoveDirectoryA")
@alloc(NoRetain)
declare function winRemoveDirectoryA(lpPathName: usize): i32;

@external("kernel32", "GetFileAttributesA")
@alloc(NoRetain)
declare function winGetFileAttributesA(lpFileName: usize): u32;

@external("kernel32", "GetFileSizeEx")
@alloc(NoRetain)
declare function winGetFileSizeEx(hFile: i64, lpFileSize: usize): i32;

@external("kernel32", "GetLastError")
@alloc(NoRetain)
declare function winGetLastError(): u32;

@external("kernel32", "ExitProcess")
@alloc(NoRetain)
declare function winExitProcess(uExitCode: u32): void;

@external("kernel32", "QueryPerformanceCounter")
@alloc(NoRetain)
declare function winQueryPerformanceCounter(lpPerformanceCount: usize): i32;

@external("kernel32", "QueryPerformanceFrequency")
@alloc(NoRetain)
declare function winQueryPerformanceFrequency(lpFrequency: usize): i32;

@external("kernel32", "GetSystemTimeAsFileTime")
@alloc(NoRetain)
declare function winGetSystemTimeAsFileTime(lpSystemTimeAsFileTime: usize): void;

@external("bcrypt", "BCryptGenRandom")
@alloc(NoRetain)
declare function winBCryptGenRandom(hAlgorithm: usize, pbBuffer: usize, cbBuffer: u32, dwFlags: u32): i32;

@external("ws2_32", "recv")
@alloc(NoRetain)
declare function winRecv(s: i64, buf: usize, len: i32, flags: i32): i32;

@external("ws2_32", "send")
@alloc(NoRetain)
declare function winSend(s: i64, buf: usize, len: i32, flags: i32): i32;

@external("ws2_32", "accept")
@alloc(NoRetain)
declare function winAccept(s: i64, addr: usize, addrlen: usize): i64;

@external("ws2_32", "shutdown")
@alloc(NoRetain)
declare function winShutdown(s: i64, how: i32): i32;

@external("ws2_32", "closesocket")
@alloc(NoRetain)
declare function winCloseSocket(s: i64): i32;

@external("ws2_32", "WSAGetLastError")
@alloc(NoRetain)
declare function winWSAGetLastError(): i32;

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

// Fixed low-memory scratch slots (below data segment at 1024).
export const SCRATCH_COUNT: usize = 24;
export const SCRATCH_RECORD: usize = 64;
const SCRATCH_PATH: usize = 576;
const SCRATCH_PATH_MAX: usize = 447;

// Win32 constants
const STD_INPUT_HANDLE: i32 = -10;
const STD_OUTPUT_HANDLE: i32 = -11;
const STD_ERROR_HANDLE: i32 = -12;
const GENERIC_READ: u32 = 0x80000000u32;
const GENERIC_WRITE: u32 = 0x40000000u32;
const FILE_SHARE_ALL: u32 = 7u32;
const CREATE_NEW: u32 = 1u32;
const CREATE_ALWAYS: u32 = 2u32;
const OPEN_EXISTING: u32 = 3u32;
const OPEN_ALWAYS: u32 = 4u32;
const TRUNCATE_EXISTING: u32 = 5u32;
const FILE_ATTRIBUTE_NORMAL: u32 = 0x80u32;
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10u32;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400u32;
const INVALID_FILE_ATTRIBUTES: u32 = 0xffffffffu32;
const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x00000002u32;
const WIN32_UNIX_EPOCH_DIFF_100NS: i64 = 116444736000000000 as i64;

// WASI errno constants
const ERR_PERMISSION: i32 = 2;
const ERR_WOULD_BLOCK: i32 = 6;
const ERR_BADF: i32 = 8;
const ERR_CONN_REFUSED: i32 = 14;
const ERR_CONN_RESET: i32 = 15;
const ERR_EXISTS: i32 = 20;
const ERR_INVAL: i32 = 28;
const ERR_IO: i32 = 29;
const ERR_NAMETOOLONG: i32 = 37;
const ERR_NOENT: i32 = 44;
const ERR_NOSYS: i32 = 52;
const ERR_TIMEDOUT: i32 = 73;

// Low-memory spinlock guarding scratch buffers (matches `posix/index.ms`).
const WIN32_SCRATCH_LOCK_ADDR: usize = 508;

function acquireWin32Lock(): void {
  unsafe {
    let lockPtr = WIN32_SCRATCH_LOCK_ADDR as i32*;
    while (atomicCas<i32>(lockPtr, 0, 1, 0) != 0) {}
  }
}

function releaseWin32Lock(): void {
  unsafe {
    atomicStore<i32>(WIN32_SCRATCH_LOCK_ADDR as i32*, 0, 0);
  }
}

// Maps Win32 / Winsock2 error codes to portable WASI errno values.
export function win32ErrToWasi(err: u32): i32 {
  if (err == 0u32) return 0;
  if (err == 2u32 || err == 3u32) return ERR_NOENT;        // ERROR_FILE_NOT_FOUND / PATH_NOT_FOUND
  if (err == 5u32) return ERR_PERMISSION;                   // ERROR_ACCESS_DENIED
  if (err == 6u32) return ERR_BADF;                         // ERROR_INVALID_HANDLE
  if (err == 80u32 || err == 183u32) return ERR_EXISTS;     // ERROR_FILE_EXISTS / ALREADY_EXISTS
  if (err == 87u32) return ERR_INVAL;                       // ERROR_INVALID_PARAMETER
  if (err == 206u32) return ERR_NAMETOOLONG;                // ERROR_FILENAME_EXCED_RANGE
  if (err == 10035u32) return ERR_WOULD_BLOCK;              // WSAEWOULDBLOCK
  if (err == 10054u32) return ERR_CONN_RESET;               // WSAECONNRESET
  if (err == 10060u32) return ERR_TIMEDOUT;                 // WSAETIMEDOUT
  if (err == 10061u32) return ERR_CONN_REFUSED;             // WSAECONNREFUSED
  return ERR_IO;
}

function lastWin32ErrWasi(): i32 {
  let e: u32 = 0u32;
  unsafe {
    e = winGetLastError();
  }
  return win32ErrToWasi(e);
}

function lastWsaErrWasi(): i32 {
  let e: i32 = 0;
  unsafe {
    e = winWSAGetLastError();
  }
  return win32ErrToWasi(e as u32);
}

function resolveHandle(descriptor: i32): i64 {
  unsafe {
    if (descriptor == STDIN_DESCRIPTOR) return winGetStdHandle(STD_INPUT_HANDLE);
    if (descriptor == STDOUT_DESCRIPTOR) return winGetStdHandle(STD_OUTPUT_HANDLE);
    if (descriptor == STDERR_DESCRIPTOR) return winGetStdHandle(STD_ERROR_HANDLE);
  }
  return descriptor as i64;
}

function stageWin32Path(pathPtr: usize, pathLen: usize): i32 {
  if (pathLen > SCRATCH_PATH_MAX) return -ERR_NAMETOOLONG;
  unsafe {
    let src = pathPtr as u8*;
    let dst = SCRATCH_PATH as u8*;
    let i: usize = 0;
    while (i < pathLen) {
      dst[i] = src[i];
      i += 1;
    }
    dst[pathLen] = 0u8;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Core PAL functions
// ---------------------------------------------------------------------------

export function writeDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  let h = resolveHandle(descriptor);
  let written: u32 = 0u32;
  acquireWin32Lock();
  let ok: i32 = 0;
  unsafe {
    ok = winWriteFile(h, ptr, len as u32, SCRATCH_COUNT, 0 as usize);
    if (ok != 0) written = (SCRATCH_COUNT as u32*)[0];
  }
  let err = lastWin32ErrWasi() if ok == 0 else 0;
  releaseWin32Lock();
  if (ok == 0) return -err;
  return written as i32;
}

export function readDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  if (len == 0) return 0;
  let h = resolveHandle(descriptor);
  let nRead: u32 = 0u32;
  acquireWin32Lock();
  let ok: i32 = 0;
  unsafe {
    ok = winReadFile(h, ptr, len as u32, SCRATCH_COUNT, 0 as usize);
    if (ok != 0) nRead = (SCRATCH_COUNT as u32*)[0];
  }
  let err = lastWin32ErrWasi() if ok == 0 else 0;
  releaseWin32Lock();
  if (ok == 0) return -err;
  return nRead as i32;
}

export function closeDescriptor(descriptor: i32): i32 {
  let ok: i32 = 0;
  unsafe {
    ok = winCloseHandle(descriptor as i64);
  }
  if (ok == 0) return -lastWin32ErrWasi();
  return 0;
}

export function openPath(pathPtr: usize, pathLen: usize, flags: i32): i32 {
  let access: u32 = 0u32;
  if ((flags & OpenFlags.Read) != 0) access = access | GENERIC_READ;
  if ((flags & OpenFlags.Write) != 0) access = access | GENERIC_WRITE;
  if (access == 0u32) access = GENERIC_READ;

  let disp: u32 = OPEN_EXISTING;
  let hasCreate = (flags & OpenFlags.Create) != 0;
  let hasTrunc = (flags & OpenFlags.Truncate) != 0;
  let hasExcl = (flags & OpenFlags.Exclusive) != 0;
  if (hasCreate && hasExcl) disp = CREATE_NEW;
  else if (hasCreate && hasTrunc) disp = CREATE_ALWAYS;
  else if (hasCreate) disp = OPEN_ALWAYS;
  else if (hasTrunc) disp = TRUNCATE_EXISTING;

  acquireWin32Lock();
  let stageErr = stageWin32Path(pathPtr, pathLen);
  if (stageErr != 0) {
    releaseWin32Lock();
    return stageErr;
  }
  let h: i64 = -1 as i64;
  unsafe {
    h = winCreateFileA(SCRATCH_PATH, access, FILE_SHARE_ALL, 0 as usize, disp, FILE_ATTRIBUTE_NORMAL, 0 as i64);
  }
  let err = lastWin32ErrWasi() if h == (-1 as i64) else 0;
  releaseWin32Lock();
  if (h == (-1 as i64)) return -err;
  return h as i32;
}

export function writeStdout(ptr: usize, len: usize): i32 {
  return writeDescriptor(STDOUT_DESCRIPTOR, ptr, len);
}

export function writeStderr(ptr: usize, len: usize): i32 {
  return writeDescriptor(STDERR_DESCRIPTOR, ptr, len);
}

export function exitProcess(code: i32): void {
  unsafe {
    winExitProcess(code as u32);
  }
}

// ---------------------------------------------------------------------------
// Extended filesystem PAL functions
// ---------------------------------------------------------------------------

export function seekDescriptor(descriptor: i32, offset: i64, whence: i32): i64 {
  let pos: i64 = 0 as i64;
  acquireWin32Lock();
  let ok: i32 = 0;
  unsafe {
    ok = winSetFilePointerEx(descriptor as i64, offset, SCRATCH_RECORD, whence as u32);
    if (ok != 0) pos = (SCRATCH_RECORD as i64*)[0];
  }
  let err = lastWin32ErrWasi() if ok == 0 else 0;
  releaseWin32Lock();
  if (ok == 0) return -(err as i64);
  return pos;
}

export function unlinkPath(pathPtr: usize, pathLen: usize): i32 {
  acquireWin32Lock();
  let stageErr = stageWin32Path(pathPtr, pathLen);
  if (stageErr != 0) {
    releaseWin32Lock();
    return stageErr;
  }
  let ok: i32 = 0;
  unsafe {
    ok = winDeleteFileA(SCRATCH_PATH);
  }
  let err = lastWin32ErrWasi() if ok == 0 else 0;
  releaseWin32Lock();
  return -err if ok == 0 else 0;
}

export function makeDirectory(pathPtr: usize, pathLen: usize): i32 {
  acquireWin32Lock();
  let stageErr = stageWin32Path(pathPtr, pathLen);
  if (stageErr != 0) {
    releaseWin32Lock();
    return stageErr;
  }
  let ok: i32 = 0;
  unsafe {
    ok = winCreateDirectoryA(SCRATCH_PATH, 0 as usize);
  }
  let err = lastWin32ErrWasi() if ok == 0 else 0;
  releaseWin32Lock();
  return -err if ok == 0 else 0;
}

export function removeDirectory(pathPtr: usize, pathLen: usize): i32 {
  acquireWin32Lock();
  let stageErr = stageWin32Path(pathPtr, pathLen);
  if (stageErr != 0) {
    releaseWin32Lock();
    return stageErr;
  }
  let ok: i32 = 0;
  unsafe {
    ok = winRemoveDirectoryA(SCRATCH_PATH);
  }
  let err = lastWin32ErrWasi() if ok == 0 else 0;
  releaseWin32Lock();
  return -err if ok == 0 else 0;
}

export function pathKind(pathPtr: usize, pathLen: usize): i32 {
  acquireWin32Lock();
  let stageErr = stageWin32Path(pathPtr, pathLen);
  if (stageErr != 0) {
    releaseWin32Lock();
    return stageErr;
  }
  let attrs: u32 = INVALID_FILE_ATTRIBUTES;
  unsafe {
    attrs = winGetFileAttributesA(SCRATCH_PATH);
  }
  let err = lastWin32ErrWasi() if attrs == INVALID_FILE_ATTRIBUTES else 0;
  releaseWin32Lock();
  if (attrs == INVALID_FILE_ATTRIBUTES) return -err;
  if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0u32) return FileKind.Symlink;
  if ((attrs & FILE_ATTRIBUTE_DIRECTORY) != 0u32) return FileKind.Directory;
  return FileKind.Regular;
}

export function pathSize(pathPtr: usize, pathLen: usize): i64 {
  let fd = openPath(pathPtr, pathLen, OpenFlags.Read);
  if (fd < 0) return fd as i64;
  let sz: i64 = 0 as i64;
  acquireWin32Lock();
  let ok: i32 = 0;
  unsafe {
    ok = winGetFileSizeEx(fd as i64, SCRATCH_RECORD);
    if (ok != 0) sz = (SCRATCH_RECORD as i64*)[0];
  }
  let err = lastWin32ErrWasi() if ok == 0 else 0;
  releaseWin32Lock();
  let _cr = closeDescriptor(fd);
  if (ok == 0) return -(err as i64);
  return sz;
}

export function pathStat(pathPtr: usize, pathLen: usize, _followSymlinks: bool, outPtr: usize): i32 {
  let k = pathKind(pathPtr, pathLen);
  if (k < 0) return k;
  let sz = pathSize(pathPtr, pathLen) if k == FileKind.Regular else (0 as i64);
  unsafe {
    let out = outPtr as i64*;
    out[0] = k as i64;
    out[1] = sz if sz >= (0 as i64) else (0 as i64);
    out[2] = 0 as i64;
    out[3] = 0 as i64;
    out[4] = 0 as i64;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Time, randomness, polling, args, env, and sockets
// ---------------------------------------------------------------------------

export function monotonicNanoseconds(): i64 {
  let count: i64 = 0 as i64;
  let freq: i64 = 0 as i64;
  acquireWin32Lock();
  let ok1: i32 = 0;
  let ok2: i32 = 0;
  unsafe {
    ok1 = winQueryPerformanceCounter(SCRATCH_RECORD);
    if (ok1 != 0) count = (SCRATCH_RECORD as i64*)[0];
    ok2 = winQueryPerformanceFrequency(SCRATCH_RECORD);
    if (ok2 != 0) freq = (SCRATCH_RECORD as i64*)[0];
  }
  releaseWin32Lock();
  if (ok1 == 0 || ok2 == 0 || freq <= (0 as i64)) return -(ERR_IO as i64);
  let secs = count / freq;
  let rem = count % freq;
  return secs * (1000000000 as i64) + (rem * (1000000000 as i64)) / freq;
}

export function realtimeNanoseconds(): i64 {
  let ft: i64 = 0 as i64;
  acquireWin32Lock();
  unsafe {
    winGetSystemTimeAsFileTime(SCRATCH_RECORD);
    ft = (SCRATCH_RECORD as i64*)[0];
  }
  releaseWin32Lock();
  if (ft < WIN32_UNIX_EPOCH_DIFF_100NS) return 0 as i64;
  return (ft - WIN32_UNIX_EPOCH_DIFF_100NS) * (100 as i64);
}

export function fillRandomBytes(ptr: usize, len: usize): i32 {
  if (len == 0) return 0;
  let status: i32 = 0;
  unsafe {
    status = winBCryptGenRandom(0 as usize, ptr, len as u32, BCRYPT_USE_SYSTEM_PREFERRED_RNG);
  }
  if (status != 0) return -ERR_IO;
  return 0;
}

export function pollFdReadiness(_fd: i32, _events: i32, _timeoutNs: u64): i32 {
  return -ERR_NOSYS;
}

export function acceptConnection(listener: i32): i32 {
  let s: i64 = -1 as i64;
  unsafe {
    s = winAccept(listener as i64, 0 as usize, 0 as usize);
  }
  if (s == (-1 as i64)) return -lastWsaErrWasi();
  return s as i32;
}

export function receiveSocket(socket: i32, ptr: usize, len: usize): i32 {
  if (len == 0) return 0;
  let n: i32 = 0;
  unsafe {
    n = winRecv(socket as i64, ptr, len as i32, 0);
  }
  if (n < 0) return -lastWsaErrWasi();
  return n;
}

export function sendSocket(socket: i32, ptr: usize, len: usize): i32 {
  let sent: usize = 0;
  while (sent < len) {
    let n: i32 = 0;
    unsafe {
      n = winSend(socket as i64, ptr + sent, (len - sent) as i32, 0);
    }
    if (n < 0) return -lastWsaErrWasi();
    if (n == 0) break;
    sent += n as usize;
  }
  return sent as i32;
}

export function shutdownSocket(socket: i32, how: i32): i32 {
  let winHow = -1;
  if (how == ShutdownHow.Read) winHow = 0;
  else if (how == ShutdownHow.Write) winHow = 1;
  else if (how == ShutdownHow.Both) winHow = 2;
  else return -ERR_INVAL;
  let r: i32 = 0;
  unsafe {
    r = winShutdown(socket as i64, winHow);
  }
  if (r != 0) return -lastWsaErrWasi();
  return 0;
}

export function closeSocket(socket: i32): i32 {
  let r: i32 = 0;
  unsafe {
    r = winCloseSocket(socket as i64);
  }
  if (r != 0) return -lastWsaErrWasi();
  return 0;
}

export function connectTcp(_ip: u32, _port: i32): i32 {
  return -ERR_NOSYS;
}

export function bindTcp(_ip: u32, _port: i32, _backlog: i32): i32 {
  return -ERR_NOSYS;
}

export function resolveIpv4(_hostPtr: usize, _hostLen: usize): i64 {
  return -(ERR_NOSYS as i64);
}

export function countArguments(): i32 {
  return 0;
}

export function copyArgument(_index: i32, _outPtr: usize, _maxLen: usize): i32 {
  return 0;
}

export function countEnvironmentEntries(): i32 {
  return 0;
}

export function copyEnvironmentEntry(_index: i32, _outPtr: usize, _maxLen: usize): i32 {
  return -1;
}
