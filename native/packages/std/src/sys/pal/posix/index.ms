// SPDX-License-Identifier: AGPL-3.0-or-later
// POSIX / Linux (`--target=posix`) Platform Abstraction Layer (PAL) over libc.
// Selected via `@modelscript/std/sys/pal` when compiling with `--target=posix`.
//
// Contract: every function returns a non-negative count / descriptor on success and `-errno` on failure.
// This module has zero allocator dependency so `mem/arena.ms` can import `sys/pal` without import cycles.

// ---------------------------------------------------------------------------
// Core libc imports
// ---------------------------------------------------------------------------

@external("libc", "read")
@alloc(NoRetain)
declare function libcRead(fd: i32, buf: usize, count: usize): isize;

@external("libc", "write")
@alloc(NoRetain)
declare function libcWrite(fd: i32, buf: usize, count: usize): isize;

@external("libc", "close")
@alloc(NoRetain)
declare function libcClose(fd: i32): i32;

@external("libc", "open")
@alloc(NoRetain)
declare function libcOpen(path: usize, flags: i32, mode: i32): i32;

@external("libc", "_exit")
@alloc(NoRetain)
declare function libcExit(code: i32): void;

// ---------------------------------------------------------------------------
// Extended filesystem libc imports
// ---------------------------------------------------------------------------

@external("libc", "lseek")
@alloc(NoRetain)
declare function libcLseek(fd: i32, offset: i64, whence: i32): i64;

@external("libc", "unlink")
@alloc(NoRetain)
declare function libcUnlink(path: usize): i32;

@external("libc", "mkdir")
@alloc(NoRetain)
declare function libcMkdir(path: usize, mode: i32): i32;

@external("libc", "rmdir")
@alloc(NoRetain)
declare function libcRmdir(path: usize): i32;

// ---------------------------------------------------------------------------
// Time & randomness libc imports
// ---------------------------------------------------------------------------

@external("libc", "clock_gettime")
@alloc(NoRetain)
declare function libcClockGettime(clockId: i32, timespecPtr: usize): i32;

@external("libc", "getrandom")
@alloc(NoRetain)
declare function libcGetrandom(buf: usize, len: usize, flags: i32): isize;

// ---------------------------------------------------------------------------
// Socket libc imports
// ---------------------------------------------------------------------------

@external("libc", "accept")
@alloc(NoRetain)
declare function libcAccept(fd: i32, addr: usize, addrlen: usize): i32;

@external("libc", "recv")
@alloc(NoRetain)
declare function libcRecv(fd: i32, buf: usize, len: usize, flags: i32): isize;

@external("libc", "send")
@alloc(NoRetain)
declare function libcSend(fd: i32, buf: usize, len: usize, flags: i32): isize;

@external("libc", "shutdown")
@alloc(NoRetain)
declare function libcShutdown(fd: i32, how: i32): i32;

@external("libc", "poll")
@alloc(NoRetain)
declare function libcPoll(fds: usize, nfds: i32, timeoutMs: i32): i32;

// ---------------------------------------------------------------------------
// Hosted C23 runtime bridge imports (`emit/c23-runtime.ms`)
//
// Exact ABI contract:
// - `ms_posix_errno(): i32`
//     Returns positive `errno` from the last failed libc call, or 0 if unset.
// - `ms_posix_readdir(fd: i32, bufPtr: usize, bufLen: i32, cookie: i64): i32`
//     Reads directory entries starting at entry index `cookie` into `[bufPtr, bufPtr + bufLen)`
//     using the 24-byte WASI `dirent` layout (little-endian):
//       [0..7]   d_next: u64   (next entry cookie)
//       [8..15]  d_ino: u64    (inode number or 0)
//       [16..19] d_namlen: u32 (entry name length in bytes, no NUL)
//       [20]     d_type: u8    (3 = Directory, 4 = Regular, 0 = Unknown)
//       [21..23] padding (0)
//       [24..24+d_namlen-1] UTF-8 entry name bytes (not NUL-terminated)
//     Skips "." and "..". Returns bytes written (0 = EOF) or negative `-errno`.
// - `ms_posix_environ_count(): i32`
//     Returns count of entries in `extern char **environ` (>= 0).
// - `ms_posix_environ_get(index: i32, outPtr: usize, maxLen: i32): i32`
//     Copies `environ[index]` ("KEY=VALUE") into `[outPtr, outPtr + maxLen)` (NUL-terminated if
//     `n < maxLen`). Returns bytes copied excluding NUL (>= 0), or -1 if out of range / invalid.
// - `ms_posix_args_count(): i32`
//     Returns `argc - 1` (argument count excluding `argv[0]`), or 0 when `argc <= 1`.
// - `ms_posix_args_get(index: i32, outPtr: usize, maxLen: i32): i32`
//     Copies `argv[index + 1]` into `[outPtr, outPtr + maxLen)` (NUL-terminated if `n < maxLen`).
//     Returns bytes copied excluding NUL (>= 0), or 0 if out of range / invalid.
// - `ms_posix_spawn(pathPtr: usize, pathLen: i32, argvPtr: usize, argvCount: i32): i32`
//     Spawns executable `pathPtr[0..pathLen]`. `argvPtr` points to `argvCount` contiguous 8-byte
//     `(ptr: u32, len: u32)` little-endian linear-memory slice pairs for `argv[0..argvCount-1]`;
//     if `argvCount == 0`, passes `{ path, NULL }`. Returns child PID (> 0) or `-errno`.
// - `ms_posix_waitpid(pid: i32, outStatusPtr: usize): i32`
//     Calls `waitpid(pid, &rawStatus, 0)`. If `outStatusPtr != 0`, stores normalized `i32` exit
//     code (`WIFEXITED ? WEXITSTATUS : (WIFSIGNALED ? 128 + WTERMSIG : rawStatus)`).
//     Returns waited PID (> 0) or `-errno`.
// - `ms_net_resolve_ipv4(hostPtr: usize, hostLen: i32): i64`
//     Resolves hostname or dotted-quad IPv4 `hostPtr[0..hostLen]` via `inet_pton`/`getaddrinfo`.
//     Returns host-byte-order `u32` zero-extended into low 32 bits (`>= 0`) or negative `-errno`.
// ---------------------------------------------------------------------------

@external("env", "ms_posix_errno")
@alloc(NoRetain)
declare function msPosixErrno(): i32;

@external("env", "ms_posix_readdir")
@alloc(NoRetain)
declare function msPosixReaddir(fd: i32, bufPtr: usize, bufLen: i32, cookie: i64): i32;

@external("env", "ms_posix_environ_count")
@alloc(NoRetain)
declare function msPosixEnvironCount(): i32;

@external("env", "ms_posix_environ_get")
@alloc(NoRetain)
declare function msPosixEnvironGet(index: i32, outPtr: usize, maxLen: i32): i32;

@external("env", "ms_posix_args_count")
@alloc(NoRetain)
declare function msPosixArgsCount(): i32;

@external("env", "ms_posix_args_get")
@alloc(NoRetain)
declare function msPosixArgsGet(index: i32, outPtr: usize, maxLen: i32): i32;

@external("env", "ms_posix_spawn")
@alloc(NoRetain)
declare function msPosixSpawn(pathPtr: usize, pathLen: i32, argvPtr: usize, argvCount: i32): i32;

@external("env", "ms_posix_waitpid")
@alloc(NoRetain)
declare function msPosixWaitpid(pid: i32, outStatusPtr: usize): i32;

@external("env", "ms_net_resolve_ipv4")
@alloc(NoRetain)
declare function msNetResolveIpv4(hostPtr: usize, hostLen: i32): i64;

// ---------------------------------------------------------------------------
// Fixed low-memory scratch area (matches `wasi.ms`; below data segment at 1024)
// ---------------------------------------------------------------------------

export const SCRATCH_IOVEC: usize = 16;
export const SCRATCH_COUNT: usize = 24;
export const SCRATCH_DESCRIPTOR: usize = 28;
export const SCRATCH_SIZES: usize = 32;
export const SCRATCH_WIDE: usize = 40;
export const SCRATCH_RECORD: usize = 64;

// Dedicated NUL-terminated path scratch buffer (addresses 576..1023, safely above
// arena.ms 512..527, heap.ms 528..543, region.ms 544..547, rc.ms 548..551, and below data segment at 1024).
const SCRATCH_PATH: usize = 576;
const SCRATCH_PATH_MAX: usize = 447;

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
}

export enum SeekWhence {
  Start = 0,
  Current = 1,
  End = 2,
}

export enum FileKind {
  Directory = 3,
  Regular = 4,
}

export enum ShutdownHow {
  Read = 1,
  Write = 2,
  Both = 3,
}

// POSIX/Linux errno values returned negated on failure.
const ERR_ENOENT: i32 = 2;
const ERR_EIO: i32 = 5;
const ERR_EBADF: i32 = 9;
const ERR_EINVAL: i32 = 22;
const ERR_ENAMETOOLONG: i32 = 36;
const ERR_ENOSYS: i32 = 38;

// POSIX open(2) flags (Linux values).
const POSIX_O_RDONLY: i32 = 0;
const POSIX_O_WRONLY: i32 = 1;
const POSIX_O_RDWR: i32 = 2;
const POSIX_O_CREAT: i32 = 64;
const POSIX_O_TRUNC: i32 = 512;
const POSIX_O_APPEND: i32 = 1024;
const POSIX_O_DIRECTORY: i32 = 65536;

// POSIX clock_gettime(2) IDs (Linux values).
const POSIX_CLOCK_REALTIME: i32 = 0;
const POSIX_CLOCK_MONOTONIC: i32 = 1;

// POSIX shutdown(2) values.
const POSIX_SHUT_RD: i32 = 0;
const POSIX_SHUT_WR: i32 = 1;
const POSIX_SHUT_RDWR: i32 = 2;

// POSIX poll(2) event bits (Linux values).
export const POSIX_POLLIN: i32 = 1;
export const POSIX_POLLOUT: i32 = 4;
export const POSIX_POLLERR: i32 = 8;
export const POSIX_POLLHUP: i32 = 16;
export const POSIX_POLLNVAL: i32 = 32;

// Returns the last captured POSIX `errno` if positive, or `fallback`.
function lastErrno(fallback: i32): i32 {
  let e = msPosixErrno();
  return e if e > 0 else fallback;
}

// Copies `pathPtr[0..pathLen]` into `SCRATCH_PATH` and appends a NUL byte.
// Returns 0 on success or `-36` (`-ENAMETOOLONG`) if the path does not fit.
function stageCStringPath(pathPtr: usize, pathLen: usize): i32 {
  if (pathLen > SCRATCH_PATH_MAX) return -ERR_ENAMETOOLONG;
  let src = pathPtr as u8*;
  let dst = SCRATCH_PATH as u8*;
  let i: usize = 0;
  while (i < pathLen) {
    dst[i] = src[i];
    i += 1;
  }
  dst[pathLen] = 0u8;
  return 0;
}

// ---------------------------------------------------------------------------
// Core PAL functions (matches `wasi.ms`)
// ---------------------------------------------------------------------------

// Writes the whole range, retrying partial writes. Returns bytes written or `-errno`.
export function writeDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  let written: usize = 0;
  while (written < len) {
    let n = libcWrite(descriptor, ptr + written, len - written);
    if (n < 0) return -lastErrno(ERR_EIO);
    if (n == 0) break;
    written += n as usize;
  }
  return written as i32;
}

// Reads at most `len` bytes with a single call. Returns bytes read (0 = end of stream) or `-errno`.
export function readDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  if (len == 0) return 0;
  let n = libcRead(descriptor, ptr, len);
  if (n < 0) return -lastErrno(ERR_EIO);
  return n as i32;
}

export function closeDescriptor(descriptor: i32): i32 {
  let r = libcClose(descriptor);
  return -lastErrno(ERR_EBADF) if r < 0 else 0;
}

// Opens `path` (NUL-terminated into `SCRATCH_PATH` before calling libc `open`).
// Returns a descriptor or `-errno` (`-36` if `pathLen` exceeds `SCRATCH_PATH_MAX`).
export function openPath(pathPtr: usize, pathLen: usize, flags: i32): i32 {
  let stageErr = stageCStringPath(pathPtr, pathLen);
  if (stageErr != 0) return stageErr;
  let oflags = POSIX_O_RDONLY;
  if ((flags & OpenFlags.Read) != 0 && (flags & OpenFlags.Write) != 0) oflags = POSIX_O_RDWR;
  else if ((flags & OpenFlags.Write) != 0) oflags = POSIX_O_WRONLY;
  if ((flags & OpenFlags.Create) != 0) oflags = oflags | POSIX_O_CREAT;
  if ((flags & OpenFlags.Truncate) != 0) oflags = oflags | POSIX_O_TRUNC;
  if ((flags & OpenFlags.Append) != 0) oflags = oflags | POSIX_O_APPEND;
  if ((flags & OpenFlags.Directory) != 0) oflags = oflags | POSIX_O_DIRECTORY;
  let fd = libcOpen(SCRATCH_PATH, oflags, 420);
  if (fd < 0) return -lastErrno(ERR_ENOENT);
  return fd;
}

export function writeStdout(ptr: usize, len: usize): i32 {
  return writeDescriptor(STDOUT_DESCRIPTOR, ptr, len);
}

export function writeStderr(ptr: usize, len: usize): i32 {
  return writeDescriptor(STDERR_DESCRIPTOR, ptr, len);
}

// Number of program arguments, excluding the program name (`argv[0]`).
export function countArguments(): i32 {
  return msPosixArgsCount();
}

// Copies argument `index` (0 = first after `argv[0]`) into `outPtr`, NUL-terminated when it fits.
// Returns the number of bytes copied (excluding the terminator), or 0 if absent.
export function copyArgument(index: i32, outPtr: usize, maxLen: usize): i32 {
  return msPosixArgsGet(index, outPtr, maxLen as i32);
}

export function exitProcess(code: i32): void {
  libcExit(code);
}

// ---------------------------------------------------------------------------
// Extended filesystem PAL functions (matches `wasi-fs.ms`)
// ---------------------------------------------------------------------------

// Repositions the descriptor. Returns the new absolute offset, or `-errno`.
export function seekDescriptor(descriptor: i32, offset: i64, whence: i32): i64 {
  let pos = libcLseek(descriptor, offset, whence);
  if (pos < (0 as i64)) return -(lastErrno(ERR_EINVAL) as i64);
  return pos;
}

export function unlinkPath(pathPtr: usize, pathLen: usize): i32 {
  let stageErr = stageCStringPath(pathPtr, pathLen);
  if (stageErr != 0) return stageErr;
  let r = libcUnlink(SCRATCH_PATH);
  return -lastErrno(ERR_ENOENT) if r < 0 else 0;
}

export function makeDirectory(pathPtr: usize, pathLen: usize): i32 {
  let stageErr = stageCStringPath(pathPtr, pathLen);
  if (stageErr != 0) return stageErr;
  let r = libcMkdir(SCRATCH_PATH, 493); // 0o755
  return -lastErrno(ERR_EIO) if r < 0 else 0;
}

export function removeDirectory(pathPtr: usize, pathLen: usize): i32 {
  let stageErr = stageCStringPath(pathPtr, pathLen);
  if (stageErr != 0) return stageErr;
  let r = libcRmdir(SCRATCH_PATH);
  return -lastErrno(ERR_EIO) if r < 0 else 0;
}

// Portable file-kind probe without depending on platform-specific `struct stat` layouts:
// tries opening with `O_DIRECTORY` first, then falls back to a regular read-only open.
export function pathKind(pathPtr: usize, pathLen: usize): i32 {
  let dirFd = openPath(pathPtr, pathLen, OpenFlags.Read | OpenFlags.Directory);
  if (dirFd >= 0) {
    libcClose(dirFd);
    return FileKind.Directory;
  }
  if (dirFd == -ERR_ENAMETOOLONG) return dirFd;
  let fileFd = openPath(pathPtr, pathLen, OpenFlags.Read);
  if (fileFd >= 0) {
    libcClose(fileFd);
    return FileKind.Regular;
  }
  return fileFd;
}

// Portable file-size query via `open` + `lseek(..., 0, SEEK_END)` + `close`, avoiding `struct stat` ABI variance.
export function pathSize(pathPtr: usize, pathLen: usize): i64 {
  let fd = openPath(pathPtr, pathLen, OpenFlags.Read);
  if (fd < 0) return fd as i64;
  let size = seekDescriptor(fd, 0 as i64, SeekWhence.End);
  libcClose(fd);
  return size;
}

export function openDirectory(pathPtr: usize, pathLen: usize): i32 {
  return openPath(pathPtr, pathLen, OpenFlags.Read | OpenFlags.Directory);
}

// Reads directory records in the 24-byte WASI `dirent` layout via the hosted C23 bridge.
// Returns total bytes written (0 = EOF) or `-errno`.
export function readDirectoryRaw(descriptor: i32, bufPtr: usize, bufLen: usize, cookie: i64): i32 {
  return msPosixReaddir(descriptor, bufPtr, bufLen as i32, cookie);
}

// ---------------------------------------------------------------------------
// Time & randomness PAL functions (matches `wasi-time.ms` / `wasi-random.ms`)
// ---------------------------------------------------------------------------

// Reads `struct timespec { i64 tv_sec; i64 tv_nsec; }` into `SCRATCH_RECORD`.
function readClockNanoseconds(clockId: i32): i64 {
  let r = libcClockGettime(clockId, SCRATCH_RECORD);
  if (r != 0) return -(ERR_EINVAL as i64);
  let fields = SCRATCH_RECORD as i64*;
  return fields[0] * (1000000000 as i64) + fields[1];
}

// Nanoseconds from an arbitrary fixed origin; never goes backwards. Returns `-errno` on failure.
export function monotonicNanoseconds(): i64 {
  return readClockNanoseconds(POSIX_CLOCK_MONOTONIC);
}

// Nanoseconds since the Unix epoch (wall clock). Returns `-errno` on failure.
export function realtimeNanoseconds(): i64 {
  return readClockNanoseconds(POSIX_CLOCK_REALTIME);
}

// Fallback reader using `/dev/urandom` when `getrandom` is unavailable.
function fillRandomFromUrandom(ptr: usize, len: usize): i32 {
  let fd = libcOpen("/dev/urandom" as usize, POSIX_O_RDONLY, 0);
  if (fd < 0) return -ERR_ENOENT;
  let filled: usize = 0;
  while (filled < len) {
    let n = libcRead(fd, ptr + filled, len - filled);
    if (n <= 0) {
      libcClose(fd);
      return -ERR_EIO;
    }
    filled += n as usize;
  }
  libcClose(fd);
  return 0;
}

// Fills `[ptr, ptr+len)` with cryptographically secure random bytes. Returns 0 or `-errno`.
export function fillRandomBytes(ptr: usize, len: usize): i32 {
  let filled: usize = 0;
  while (filled < len) {
    let n = libcGetrandom(ptr + filled, len - filled, 0);
    if (n < 0) {
      return fillRandomFromUrandom(ptr + filled, len - filled);
    }
    if (n == 0) return -ERR_EIO;
    filled += n as usize;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Socket PAL functions (matches `wasi-net.ms`)
// ---------------------------------------------------------------------------

// Accepts one connection on a listening descriptor. Returns the connection descriptor or `-errno`.
export function acceptConnection(listener: i32): i32 {
  let fd = libcAccept(listener, 0, 0);
  if (fd < 0) return -ERR_EIO;
  return fd;
}

// Receives up to `len` bytes. Returns the byte count (0 = peer closed) or `-errno`.
export function receiveSocket(socket: i32, ptr: usize, len: usize): i32 {
  if (len == 0) return 0;
  let n = libcRecv(socket, ptr, len, 0);
  if (n < 0) return -ERR_EIO;
  return n as i32;
}

// Sends the whole range, retrying partial sends. Returns bytes sent or `-errno`.
export function sendSocket(socket: i32, ptr: usize, len: usize): i32 {
  let sent: usize = 0;
  while (sent < len) {
    let n = libcSend(socket, ptr + sent, len - sent, 0);
    if (n < 0) return -ERR_EIO;
    if (n == 0) break;
    sent += n as usize;
  }
  return sent as i32;
}

export function shutdownSocket(socket: i32, how: i32): i32 {
  let posixHow = -1;
  if (how == ShutdownHow.Read) posixHow = POSIX_SHUT_RD;
  else if (how == ShutdownHow.Write) posixHow = POSIX_SHUT_WR;
  else if (how == ShutdownHow.Both) posixHow = POSIX_SHUT_RDWR;
  else return -ERR_EINVAL;
  let r = libcShutdown(socket, posixHow);
  return -ERR_EBADF if r < 0 else 0;
}

// ---------------------------------------------------------------------------
// Environment PAL functions (matches `wasi-env.ms`)
// ---------------------------------------------------------------------------

export function countEnvironmentEntries(): i32 {
  return msPosixEnvironCount();
}

export function copyEnvironmentEntry(index: i32, outPtr: usize, maxLen: usize): i32 {
  return msPosixEnvironGet(index, outPtr, maxLen as i32);
}

// ---------------------------------------------------------------------------
// Readiness polling, process spawning, and DNS resolution
// ---------------------------------------------------------------------------

// Polls a single descriptor using `struct pollfd { i32 fd; i16 events; i16 revents; }` at `SCRATCH_RECORD`.
// `events` uses `POSIX_POLLIN` (1) / `POSIX_POLLOUT` (4).
// Returns `revents` bitmask on readiness, `0` on timeout, or `-errno` on failure.
export function pollDescriptor(fd: i32, events: i32, timeoutMs: i32): i32 {
  let pfd32 = SCRATCH_RECORD as i32*;
  let pfdBytes = SCRATCH_RECORD as u8*;
  pfd32[0] = fd;
  pfdBytes[4] = (events & 255) as u8;
  pfdBytes[5] = ((events >> 8) & 255) as u8;
  pfdBytes[6] = 0u8;
  pfdBytes[7] = 0u8;
  let r = libcPoll(SCRATCH_RECORD, 1, timeoutMs);
  if (r < 0) return -lastErrno(ERR_EIO);
  if (r == 0) return 0;
  return (pfdBytes[6] as i32) | ((pfdBytes[7] as i32) << 8);
}

// Spawns executable `pathPtr[0..pathLen]` with `argvCount` contiguous 8-byte `(ptr: u32, len: u32)`
// linear-memory pairs at `argvPtr`. Returns child PID (`> 0`) or `-errno`.
export function spawnProcess(pathPtr: usize, pathLen: usize, argvPtr: usize, argvCount: i32): i32 {
  return msPosixSpawn(pathPtr, pathLen as i32, argvPtr, argvCount);
}

// Waits for child `pid` and stores normalized exit status at `outStatusPtr` (when non-zero).
// Returns waited PID (`> 0`) or `-errno`.
export function waitProcess(pid: i32, outStatusPtr: usize): i32 {
  return msPosixWaitpid(pid, outStatusPtr);
}

// Resolves hostname or dotted-quad IPv4 `hostPtr[0..hostLen]`.
// Returns host-byte-order `u32` in the low 32 bits (`>= 0`) or negative `-errno`.
export function resolveIpv4(hostPtr: usize, hostLen: usize): i64 {
  return msNetResolveIpv4(hostPtr, hostLen as i32);
}
