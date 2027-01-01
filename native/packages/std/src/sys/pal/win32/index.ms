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
declare function winGetStdHandle(nStdHandle: i32): i64;

@external("kernel32", "ReadFile")
declare function winReadFile(
  hFile: i64,
  lpBuffer: usize,
  nNumberOfBytesToRead: u32,
  lpNumberOfBytesRead: usize,
  lpOverlapped: usize
): i32;

@external("kernel32", "WriteFile")
declare function winWriteFile(
  hFile: i64,
  lpBuffer: usize,
  nNumberOfBytesToWrite: u32,
  lpNumberOfBytesWritten: usize,
  lpOverlapped: usize
): i32;

@external("kernel32", "CloseHandle")
declare function winCloseHandle(hObject: i64): i32;

@external("kernel32", "CreateFileA")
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
declare function winSetFilePointerEx(
  hFile: i64,
  liDistanceToMove: i64,
  lpNewFilePointer: usize,
  dwMoveMethod: u32
): i32;

@external("kernel32", "DeleteFileA")
declare function winDeleteFileA(lpFileName: usize): i32;

@external("kernel32", "CreateDirectoryA")
declare function winCreateDirectoryA(lpPathName: usize, lpSecurityAttributes: usize): i32;

@external("kernel32", "RemoveDirectoryA")
declare function winRemoveDirectoryA(lpPathName: usize): i32;

@external("kernel32", "GetFileAttributesA")
declare function winGetFileAttributesA(lpFileName: usize): u32;

@external("kernel32", "GetFileSizeEx")
declare function winGetFileSizeEx(hFile: i64, lpFileSize: usize): i32;

@external("kernel32", "GetLastError")
declare function winGetLastError(): u32;

@external("kernel32", "ExitProcess")
declare function winExitProcess(uExitCode: u32): void;

@external("kernel32", "QueryPerformanceCounter")
declare function winQueryPerformanceCounter(lpPerformanceCount: usize): i32;

@external("kernel32", "QueryPerformanceFrequency")
declare function winQueryPerformanceFrequency(lpFrequency: usize): i32;

@external("kernel32", "GetSystemTimeAsFileTime")
declare function winGetSystemTimeAsFileTime(lpSystemTimeAsFileTime: usize): void;

@external("bcrypt", "BCryptGenRandom")
declare function winBCryptGenRandom(hAlgorithm: usize, pbBuffer: usize, cbBuffer: u32, dwFlags: u32): i32;

@external("ws2_32", "recv")
declare function winRecv(s: i64, buf: usize, len: i32, flags: i32): i32;

@external("ws2_32", "send")
declare function winSend(s: i64, buf: usize, len: i32, flags: i32): i32;

@external("ws2_32", "accept")
declare function winAccept(s: i64, addr: usize, addrlen: usize): i64;

@external("ws2_32", "shutdown")
declare function winShutdown(s: i64, how: i32): i32;

@external("ws2_32", "closesocket")
declare function winCloseSocket(s: i64): i32;

@external("ws2_32", "WSAGetLastError")
declare function winWSAGetLastError(): i32;

@external("ws2_32", "WSAStartup")
declare function winWSAStartup(wVersionRequested: u32, lpWSAData: usize): i32;

@external("ws2_32", "socket")
declare function winSocket(af: i32, sockType: i32, protocol: i32): i64;

@external("ws2_32", "connect")
declare function winConnect(s: i64, addr: usize, namelen: i32): i32;

@external("ws2_32", "bind")
declare function winBind(s: i64, addr: usize, namelen: i32): i32;

@external("ws2_32", "listen")
declare function winListen(s: i64, backlog: i32): i32;

@external("ws2_32", "getsockname")
declare function winGetsockname(s: i64, addr: usize, namelen: usize): i32;

@external("ws2_32", "sendto")
declare function winSendto(s: i64, buf: usize, len: i32, flags: i32, to: usize, tolen: i32): i32;

@external("ws2_32", "recvfrom")
declare function winRecvfrom(s: i64, buf: usize, len: i32, flags: i32, fromAddr: usize, fromlen: usize): i32;

@external("ws2_32", "WSAPoll")
declare function winWSAPoll(fdArray: usize, fds: u32, timeout: i32): i32;

@external("kernel32", "MoveFileExA")
declare function winMoveFileExA(lpExistingFileName: usize, lpNewFileName: usize, dwFlags: u32): i32;

@external("kernel32", "SetEndOfFile")
declare function winSetEndOfFile(hFile: i64): i32;

@external("kernel32", "CreateSymbolicLinkA")
declare function winCreateSymbolicLinkA(lpSymlinkFileName: usize, lpTargetFileName: usize, dwFlags: u32): u32;

@external("kernel32", "FindFirstFileA")
declare function winFindFirstFileA(lpFileName: usize, lpFindFileData: usize): i64;

@external("kernel32", "FindNextFileA")
declare function winFindNextFileA(hFindFile: i64, lpFindFileData: usize): i32;

@external("kernel32", "FindClose")
declare function winFindClose(hFindFile: i64): i32;

@external("env", "ms_posix_args_count")
declare function winArgsCount(): i32;

@external("env", "ms_posix_args_get")
declare function winArgsGet(index: i32, outPtr: usize, maxLen: i32): i32;

@external("env", "ms_posix_environ_count")
declare function winEnvironCount(): i32;

@external("env", "ms_posix_environ_get")
declare function winEnvironGet(index: i32, outPtr: usize, maxLen: i32): i32;

@external("env", "ms_net_resolve_ipv4")
declare function winResolveIpv4Bridge(hostPtr: usize, hostLen: i32): i64;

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

// Fixed low-memory scratch slots (matches `wasi.ms` / `posix/index.ms`; below data segment at 1024).
export const SCRATCH_IOVEC: usize = 16;
export const SCRATCH_COUNT: usize = 24;
export const SCRATCH_DESCRIPTOR: usize = 28;
export const SCRATCH_SIZES: usize = 32;
export const SCRATCH_WIDE: usize = 40;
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
  if (gWinDirHandles != 0 && descriptor >= WIN32_DIR_BASE_FD && descriptor < WIN32_DIR_BASE_FD + WIN32_MAX_DIR_HANDLES) {
    let slot = descriptor - WIN32_DIR_BASE_FD;
    unsafe {
      let base = getWinDirSlotAddr(slot);
      let h = (base as i64*)[0];
      if (h != (0 as i64) && h != (-1 as i64)) {
        let _ = winFindClose(h);
      }
      (base as i64*)[0] = 0 as i64;
    }
    return 0;
  }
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

let gWinsockStarted: bool = false;

function ensureWinsockInit(): i32 {
  if (gWinsockStarted) return 0;
  let rc: i32 = 0;
  unsafe {
    let wsaData = __stackAlloc(512);
    rc = winWSAStartup(0x0202u32, wsaData);
  }
  if (rc != 0) return -win32ErrToWasi(rc as u32);
  gWinsockStarted = true;
  return 0;
}

function writeSockaddrIn(addrPtr: usize, ipHostOrder: u32, port: i32): void {
  unsafe {
    let b = addrPtr as u8*;
    for (let i: usize = 0; i < 16; i += 1) b[i] = 0u8;
    // AF_INET = 2 (little-endian u16)
    b[0] = 2u8;
    b[1] = 0u8;
    // port (network byte order / big-endian u16)
    b[2] = ((port >> 8) & 0xff) as u8;
    b[3] = (port & 0xff) as u8;
    // IPv4 address (network byte order from host-order u32)
    b[4] = ((ipHostOrder >> 24) & 0xffu32) as u8;
    b[5] = ((ipHostOrder >> 16) & 0xffu32) as u8;
    b[6] = ((ipHostOrder >> 8) & 0xffu32) as u8;
    b[7] = (ipHostOrder & 0xffu32) as u8;
  }
}

export function pollFdReadiness(fd: i32, events: i32, timeoutNs: u64): i32 {
  let initErr = ensureWinsockInit();
  if (initErr != 0) return initErr;
  let wsaEvents: i32 = 0;
  // POLLRDNORM = 0x0100, POLLWRNORM = 0x0010, POLLERR = 0x0001, POLLHUP = 0x0002, POLLNVAL = 0x0004
  if ((events & POLL_READ) != 0) wsaEvents = wsaEvents | 0x0100;
  if ((events & POLL_WRITE) != 0) wsaEvents = wsaEvents | 0x0010;
  let timeoutMs = (timeoutNs / (1000000 as u64)) as i32;
  let r: i32 = 0;
  let rev: i32 = 0;
  unsafe {
    // WSAPOLLFD on 64-bit Windows: SOCKET fd (8 bytes @0), SHORT events (2 bytes @8), SHORT revents (2 bytes @10)
    let pfd = __stackAlloc(16);
    (pfd as i64*)[0] = fd as i64;
    let pb = pfd as u8*;
    pb[8] = (wsaEvents & 0xff) as u8;
    pb[9] = ((wsaEvents >> 8) & 0xff) as u8;
    pb[10] = 0u8;
    pb[11] = 0u8;
    r = winWSAPoll(pfd, 1u32, timeoutMs);
    if (r > 0) rev = (pb[10] as i32) | ((pb[11] as i32) << 8);
  }
  if (r < 0) return -lastWsaErrWasi();
  if (r == 0) return 0;
  let out: i32 = 0;
  if ((rev & 0x0300) != 0) out = out | POLL_READ;
  if ((rev & 0x0010) != 0) out = out | POLL_WRITE;
  if ((rev & 0x0007) != 0) out = out | POLL_ERROR;
  return out;
}

export function pollDescriptor(fd: i32, events: i32, timeoutMs: i32): i32 {
  let ns: u64 = (timeoutMs as u64) * (1000000 as u64) if timeoutMs > 0 else (0 as u64);
  return pollFdReadiness(fd, events, ns);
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

export function connectTcp(ip: u32, port: i32): i32 {
  let initErr = ensureWinsockInit();
  if (initErr != 0) return initErr;
  let s: i64 = -1 as i64;
  let rc: i32 = 0;
  unsafe {
    // AF_INET = 2, SOCK_STREAM = 1, IPPROTO_TCP = 6
    s = winSocket(2, 1, 6);
    if (s == (-1 as i64)) return -lastWsaErrWasi();
    let addr = __stackAlloc(16);
    writeSockaddrIn(addr, ip, port);
    rc = winConnect(s, addr, 16);
    if (rc != 0) {
      let err = lastWsaErrWasi();
      let _ = winCloseSocket(s);
      return -err;
    }
  }
  return s as i32;
}

export function bindTcp(ip: u32, port: i32, backlog: i32): i32 {
  let initErr = ensureWinsockInit();
  if (initErr != 0) return initErr;
  let s: i64 = -1 as i64;
  unsafe {
    s = winSocket(2, 1, 6);
    if (s == (-1 as i64)) return -lastWsaErrWasi();
    let addr = __stackAlloc(16);
    writeSockaddrIn(addr, ip, port);
    if (winBind(s, addr, 16) != 0 || winListen(s, backlog) != 0) {
      let err = lastWsaErrWasi();
      let _ = winCloseSocket(s);
      return -err;
    }
  }
  return s as i32;
}

export function getSocketLocalPort(fd: i32): i32 {
  let initErr = ensureWinsockInit();
  if (initErr != 0) return initErr;
  unsafe {
    let addr = __stackAlloc(16);
    let lenPtr = __stackAlloc(4);
    (lenPtr as i32*)[0] = 16;
    if (winGetsockname(fd as i64, addr, lenPtr) != 0) return -lastWsaErrWasi();
    let b = addr as u8*;
    return ((b[2] as i32) << 8) | (b[3] as i32);
  }
}

export function bindUdp(ip: u32, port: i32): i32 {
  let initErr = ensureWinsockInit();
  if (initErr != 0) return initErr;
  unsafe {
    // AF_INET = 2, SOCK_DGRAM = 2, IPPROTO_UDP = 17
    let s = winSocket(2, 2, 17);
    if (s == (-1 as i64)) return -lastWsaErrWasi();
    let addr = __stackAlloc(16);
    writeSockaddrIn(addr, ip, port);
    if (winBind(s, addr, 16) != 0) {
      let err = lastWsaErrWasi();
      let _ = winCloseSocket(s);
      return -err;
    }
    return s as i32;
  }
}

export function sendUdpTo(fd: i32, ptr: usize, len: usize, ip: u32, port: i32): i32 {
  let initErr = ensureWinsockInit();
  if (initErr != 0) return initErr;
  unsafe {
    let addr = __stackAlloc(16);
    writeSockaddrIn(addr, ip, port);
    let n = winSendto(fd as i64, ptr, len as i32, 0, addr, 16);
    if (n < 0) return -lastWsaErrWasi();
    return n;
  }
}

export function receiveUdpFrom(fd: i32, ptr: usize, len: usize, outIpPtr: usize, outPortPtr: usize): i32 {
  let initErr = ensureWinsockInit();
  if (initErr != 0) return initErr;
  unsafe {
    let addr = __stackAlloc(16);
    let lenPtr = __stackAlloc(4);
    (lenPtr as i32*)[0] = 16;
    let n = winRecvfrom(fd as i64, ptr, len as i32, 0, addr, lenPtr);
    if (n < 0) return -lastWsaErrWasi();
    let b = addr as u8*;
    if (outIpPtr != 0) {
      let ip: u32 = ((b[4] as u32) << 24) | ((b[5] as u32) << 16) | ((b[6] as u32) << 8) | (b[7] as u32);
      (outIpPtr as u32*)[0] = ip;
    }
    if (outPortPtr != 0) {
      let port: i32 = ((b[2] as i32) << 8) | (b[3] as i32);
      (outPortPtr as i32*)[0] = port;
    }
    return n;
  }
}

export function resolveIpv4(hostPtr: usize, hostLen: usize): i64 {
  unsafe {
    return winResolveIpv4Bridge(hostPtr, hostLen as i32);
  }
}

export function renamePath(oldPtr: usize, oldLen: usize, newPtr: usize, newLen: usize): i32 {
  if (oldLen > SCRATCH_PATH_MAX || newLen > SCRATCH_PATH_MAX) return -ERR_NAMETOOLONG;
  let ok: i32 = 0;
  unsafe {
    let oldBuf = __stackAlloc(oldLen + 1);
    let newBuf = __stackAlloc(newLen + 1);
    let s1 = oldPtr as u8*;
    let d1 = oldBuf as u8*;
    for (let i: usize = 0; i < oldLen; i += 1) d1[i] = s1[i];
    d1[oldLen] = 0u8;
    let s2 = newPtr as u8*;
    let d2 = newBuf as u8*;
    for (let i: usize = 0; i < newLen; i += 1) d2[i] = s2[i];
    d2[newLen] = 0u8;
    // MOVEFILE_REPLACE_EXISTING = 1
    ok = winMoveFileExA(oldBuf, newBuf, 1u32);
  }
  return -lastWin32ErrWasi() if ok == 0 else 0;
}

export function truncateDescriptor(descriptor: i32, size: i64): i32 {
  let pos = seekDescriptor(descriptor, size, SeekWhence.Start);
  if (pos < (0 as i64)) return pos as i32;
  let ok: i32 = 0;
  unsafe {
    ok = winSetEndOfFile(resolveHandle(descriptor));
  }
  return -lastWin32ErrWasi() if ok == 0 else 0;
}

export function symlinkPath(targetPtr: usize, targetLen: usize, linkPtr: usize, linkLen: usize): i32 {
  if (targetLen > SCRATCH_PATH_MAX || linkLen > SCRATCH_PATH_MAX) return -ERR_NAMETOOLONG;
  let ok: u32 = 0u32;
  unsafe {
    let tBuf = __stackAlloc(targetLen + 1);
    let lBuf = __stackAlloc(linkLen + 1);
    let ts = targetPtr as u8*;
    let td = tBuf as u8*;
    for (let i: usize = 0; i < targetLen; i += 1) td[i] = ts[i];
    td[targetLen] = 0u8;
    let ls = linkPtr as u8*;
    let ld = lBuf as u8*;
    for (let i: usize = 0; i < linkLen; i += 1) ld[i] = ls[i];
    ld[linkLen] = 0u8;
    ok = winCreateSymbolicLinkA(lBuf, tBuf, 0u32);
  }
  return -lastWin32ErrWasi() if ok == 0u32 else 0;
}

export function readLinkPath(_pathPtr: usize, _pathLen: usize, _outPtr: usize, _maxLen: usize): i32 {
  return -ERR_NOSYS;
}

// Win32 directory iteration table backed by FindFirstFileA / FindNextFileA / FindClose.
// Each slot stores the search HANDLE (`0` = unused), plus a single-entry pending WIN32_FIND_DATAA flag
// for the entry returned by FindFirstFileA.
const WIN32_MAX_DIR_HANDLES: i32 = 16;
const WIN32_DIR_BASE_FD: i32 = 10000;
const WIN32_FIND_DATA_SIZE: usize = 320;
const WIN32_FIND_NAME_OFF: usize = 44;
const WIN32_DIR_HANDLE_SLOT_SIZE: usize = 8;

let gWinDirHandles: usize = 0;

function getWinDirSlotAddr(slot: i32): usize {
  return gWinDirHandles + (slot as usize) * (WIN32_DIR_HANDLE_SLOT_SIZE + WIN32_FIND_DATA_SIZE + 8);
}

export function openDirectory(pathPtr: usize, pathLen: usize): i32 {
  if (pathLen == 0 || pathLen > SCRATCH_PATH_MAX - 2) return -ERR_INVAL;
  unsafe {
    if (gWinDirHandles == 0) {
      let pages = 1;
      let prev = memory.grow(pages);
      if (prev < 0) return -ERR_IO;
      gWinDirHandles = (prev as usize) << 16;
      let bytes = (WIN32_MAX_DIR_HANDLES as usize) * (WIN32_DIR_HANDLE_SLOT_SIZE + WIN32_FIND_DATA_SIZE + 8);
      let z = gWinDirHandles as u8*;
      for (let i: usize = 0; i < bytes; i += 1) z[i] = 0u8;
    }
    let slot = -1;
    for (let s = 0; s < WIN32_MAX_DIR_HANDLES; s += 1) {
      if ((getWinDirSlotAddr(s) as i64*)[0] == (0 as i64)) {
        slot = s;
        break;
      }
    }
    if (slot < 0) return -ERR_IO;
    let base = getWinDirSlotAddr(slot);
    let dataPtr = base + WIN32_DIR_HANDLE_SLOT_SIZE + 8;
    let patBuf = __stackAlloc(pathLen + 4);
    let src = pathPtr as u8*;
    let dst = patBuf as u8*;
    for (let i: usize = 0; i < pathLen; i += 1) dst[i] = src[i];
    let pos = pathLen;
    if (pos > 0 && dst[pos - 1] != ('\\' as u8) && dst[pos - 1] != ('/' as u8)) {
      dst[pos] = '\\' as u8;
      pos += 1;
    }
    dst[pos] = '*' as u8;
    dst[pos + 1] = 0u8;
    let h = winFindFirstFileA(patBuf, dataPtr);
    if (h == (-1 as i64)) return -lastWin32ErrWasi();
    (base as i64*)[0] = h;
    ((base + WIN32_DIR_HANDLE_SLOT_SIZE) as i32*)[0] = 1; // pending FindFirstFileA entry
    ((base + WIN32_DIR_HANDLE_SLOT_SIZE + 4) as i32*)[0] = 0; // cookie counter
    return WIN32_DIR_BASE_FD + slot;
  }
}

export function readDirectoryRaw(descriptor: i32, bufPtr: usize, bufLen: usize, _cookie: i64): i32 {
  let slot = descriptor - WIN32_DIR_BASE_FD;
  if (gWinDirHandles == 0 || slot < 0 || slot >= WIN32_MAX_DIR_HANDLES) return -ERR_BADF;
  unsafe {
    let base = getWinDirSlotAddr(slot);
    let h = (base as i64*)[0];
    if (h == (0 as i64) || h == (-1 as i64)) return -ERR_BADF;
    let pendingPtr = (base + WIN32_DIR_HANDLE_SLOT_SIZE) as i32*;
    let nextCookiePtr = (base + WIN32_DIR_HANDLE_SLOT_SIZE + 4) as i32*;
    let dataPtr = base + WIN32_DIR_HANDLE_SLOT_SIZE + 8;
    let outPos: usize = 0;
    while (true) {
      let hasEntry = false;
      if (pendingPtr[0] != 0) {
        pendingPtr[0] = 0;
        hasEntry = true;
      } else {
        if (winFindNextFileA(h, dataPtr) != 0) {
          hasEntry = true;
        }
      }
      if (!hasEntry) break;
      let attrs = (dataPtr as u32*)[0];
      let namePtr = (dataPtr + WIN32_FIND_NAME_OFF) as u8*;
      let nameLen: usize = 0;
      while (nameLen < 260 && namePtr[nameLen] != 0u8) nameLen += 1;
      let isDot = nameLen == 1 && namePtr[0] == ('.' as u8);
      let isDotDot = nameLen == 2 && namePtr[0] == ('.' as u8) && namePtr[1] == ('.' as u8);
      if (isDot || isDotDot) continue;
      let recSize: usize = (24 as usize) + nameLen;
      if (outPos + recSize > bufLen) {
        pendingPtr[0] = 1; // keep entry for next call
        break;
      }
      let nextCookie = nextCookiePtr[0] + 1;
      nextCookiePtr[0] = nextCookie;
      let rec = bufPtr + outPos;
      (rec as i64*)[0] = nextCookie as i64;
      ((rec + 8) as i64*)[0] = 0 as i64;
      ((rec + 16) as u32*)[0] = nameLen as u32;
      let kind: u8 = (FileKind.Directory as u8) if ((attrs & FILE_ATTRIBUTE_DIRECTORY) != 0u32) else (FileKind.Regular as u8);
      ((rec + 20) as u8*)[0] = kind;
      ((rec + 21) as u8*)[0] = 0u8;
      ((rec + 22) as u8*)[0] = 0u8;
      ((rec + 23) as u8*)[0] = 0u8;
      let dst = (rec + 24) as u8*;
      for (let i: usize = 0; i < nameLen; i += 1) dst[i] = namePtr[i];
      outPos += recSize;
    }
    return outPos as i32;
  }
}

export function shmAlloc(_size: i32): i32 {
  return -ERR_NOSYS;
}

export function shmWrite(_id: i32, _off: i32, _srcPtr: usize, _len: i32): i32 {
  return -ERR_NOSYS;
}

export function shmRead(_id: i32, _off: i32, _dstPtr: usize, _len: i32): i32 {
  return -ERR_NOSYS;
}

export function shmClose(_id: i32): i32 {
  return -ERR_NOSYS;
}

export function countArguments(): i32 {
  unsafe { return winArgsCount(); }
}

export function copyArgument(index: i32, outPtr: usize, maxLen: usize): i32 {
  unsafe { return winArgsGet(index, outPtr, maxLen as i32); }
}

export function countEnvironmentEntries(): i32 {
  unsafe { return winEnvironCount(); }
}

export function copyEnvironmentEntry(index: i32, outPtr: usize, maxLen: usize): i32 {
  unsafe { return winEnvironGet(index, outPtr, maxLen as i32); }
}
