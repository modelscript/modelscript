// SPDX-License-Identifier: AGPL-3.0-or-later
import { setProcessHooks, setProcessIoBackend, setProcessPipedBackend } from "@modelscript/std/sys/process";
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

@external("libc", "rename")
@alloc(NoRetain)
declare function libcRename(oldPath: usize, newPath: usize): i32;

@external("libc", "ftruncate")
@alloc(NoRetain)
declare function libcFtruncate(fd: i32, length: i64): i32;

@external("libc", "symlink")
@alloc(NoRetain)
declare function libcSymlink(target: usize, linkPath: usize): i32;

@external("libc", "readlink")
@alloc(NoRetain)
declare function libcReadlink(path: usize, buf: usize, bufSize: usize): isize;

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
// - `ms_posix_spawn_io(pathPtr, pathLen, argvPtr, argvCount, cwdPtr, cwdLen, outPtr, outLen, errPtr, errLen): i32`
//     Spawns executable `pathPtr[0..pathLen]` via `fork`/`execvp`, optionally changing working
//     directory to `cwdPtr[0..cwdLen]` (when `cwdLen > 0`) and redirecting stdout/stderr to the
//     files `outPtr[0..outLen]` / `errPtr[0..errLen]` (or `/dev/null` when length is 0).
//     Returns child PID (> 0) or `-errno`.
// - `ms_posix_waitpid(pid: i32, outStatusPtr: usize): i32`
//     Calls `waitpid(pid, &rawStatus, 0)`. If `outStatusPtr != 0`, stores normalized `i32` exit
//     code (`WIFEXITED ? WEXITSTATUS : (WIFSIGNALED ? 128 + WTERMSIG : rawStatus)`).
//     Returns waited PID (> 0) or `-errno`.
// - `ms_thread_spawn` / `ms_thread_join` / `ms_thread_yield` / `ms_thread_id`
//     Exposed through the compiler thread intrinsics (`threadSpawn`, `threadJoin`, `threadYield`,
//     `threadId`), which lower directly to the static inline helpers in `c23-runtime.ms` on POSIX
//     C23 builds and to `env.host_thread_*` imports on shared-memory WASM builds.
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

@external("env", "ms_posix_spawn_io")
@alloc(NoRetain)
declare function msPosixSpawnIo(
  pathPtr: usize,
  pathLen: i32,
  argvPtr: usize,
  argvCount: i32,
  cwdPtr: usize,
  cwdLen: i32,
  outPtr: usize,
  outLen: i32,
  errPtr: usize,
  errLen: i32
): i32;

@external("env", "ms_posix_waitpid")
@alloc(NoRetain)
declare function msPosixWaitpid(pid: i32, outStatusPtr: usize): i32;

@external("env", "ms_posix_spawn_piped")
@alloc(NoRetain)
declare function msPosixSpawnPiped(
  pathPtr: usize,
  pathLen: i32,
  argvPtr: usize,
  argvCount: i32,
  cwdPtr: usize,
  cwdLen: i32,
  outFdsPtr: usize
): i32;

@external("env", "ms_posix_kill")
@alloc(NoRetain)
declare function msPosixKill(pid: i32, sig: i32): i32;

@external("env", "ms_posix_try_waitpid")
@alloc(NoRetain)
declare function msPosixTryWaitpid(pid: i32, outStatusPtr: usize): i32;

@external("env", "ms_posix_stat")
@alloc(NoRetain)
declare function msPosixStat(pathPtr: usize, pathLen: i32, followSymlinks: i32, outPtr: usize): i32;

@external("env", "ms_posix_poll_batch")
@alloc(NoRetain)
declare function msPosixPollBatch(fds: usize, count: i32, timeoutMs: i32): i32;

@external("env", "ms_posix_epoll_create")
@alloc(NoRetain)
declare function msPosixEpollCreate(): i32;

@external("env", "ms_posix_epoll_ctl")
@alloc(NoRetain)
declare function msPosixEpollCtl(epfd: i32, op: i32, fd: i32, events: i32): i32;

@external("env", "ms_posix_epoll_wait")
@alloc(NoRetain)
declare function msPosixEpollWait(epfd: i32, outPtr: usize, maxEvents: i32, timeoutMs: i32): i32;

@external("env", "ms_posix_shm_alloc")
@alloc(NoRetain)
declare function msPosixShmAlloc(size: i32): i32;

@external("env", "ms_posix_shm_write")
@alloc(NoRetain)
declare function msPosixShmWrite(id: i32, off: i32, srcPtr: usize, len: i32): i32;

@external("env", "ms_posix_shm_read")
@alloc(NoRetain)
declare function msPosixShmRead(id: i32, off: i32, dstPtr: usize, len: i32): i32;

@external("env", "ms_posix_shm_close")
@alloc(NoRetain)
declare function msPosixShmClose(id: i32): i32;

@external("env", "ms_net_resolve_ipv4")
@alloc(NoRetain)
declare function msNetResolveIpv4(hostPtr: usize, hostLen: i32): i64;

@external("env", "ms_net_tcp_connect")
@alloc(NoRetain)
declare function hostNetTcpConnect(ip: u32, port: i32): i32;

@external("env", "ms_net_tcp_bind")
@alloc(NoRetain)
declare function hostNetTcpBind(ip: u32, port: i32, backlog: i32): i32;

@external("env", "ms_net_local_port")
@alloc(NoRetain)
declare function hostNetLocalPort(fd: i32): i32;

@external("env", "ms_net_udp_bind")
@alloc(NoRetain)
declare function hostNetUdpBind(ip: u32, port: i32): i32;

@external("env", "ms_net_udp_send_to")
@alloc(NoRetain)
declare function hostNetUdpSendTo(fd: i32, ptr: usize, len: usize, ip: u32, port: i32): i32;

@external("env", "ms_net_udp_recv_from")
@alloc(NoRetain)
declare function hostNetUdpRecvFrom(fd: i32, ptr: usize, len: usize, outIpPtr: usize, outPortPtr: usize): i32;

// ---------------------------------------------------------------------------
// Fixed low-memory scratch area (matches `wasi.ms`; below data segment at 1024)
// ---------------------------------------------------------------------------

export const SCRATCH_IOVEC: usize = 16;
export const SCRATCH_COUNT: usize = 24;
export const SCRATCH_DESCRIPTOR: usize = 28;
export const SCRATCH_SIZES: usize = 32;
export const SCRATCH_WIDE: usize = 40;
export const SCRATCH_RECORD: usize = 64;

// Legacy low-memory path scratch constants kept for backwards compatibility;
// runtime PAL operations now stage paths and syscall structs on the caller shadow stack (`__stackAlloc`).
const SCRATCH_PATH_MAX: usize = 4095;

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

// WASI errno values returned negated on failure (matching `ms_errno_to_wasi` and `Error.fromErrno`).
const ERR_ENOENT: i32 = 44;
const ERR_EIO: i32 = 29;
const ERR_EBADF: i32 = 8;
const ERR_EINVAL: i32 = 28;
const ERR_ENAMETOOLONG: i32 = 37;
const ERR_ENOSYS: i32 = 52;

// POSIX open(2) flags (Linux values).
const POSIX_O_RDONLY: i32 = 0;
const POSIX_O_WRONLY: i32 = 1;
const POSIX_O_RDWR: i32 = 2;
const POSIX_O_CREAT: i32 = 64;
const POSIX_O_EXCL: i32 = 128;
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

// Returns the last captured POSIX `errno` (translated to WASI errno) if positive, or `fallback`.
function lastErrno(fallback: i32): i32 {
  let e: i32 = 0;
  unsafe {
    e = msPosixErrno();
  }
  return e if e > 0 else fallback;
}

// Copies `pathPtr[0..pathLen]` into `dstAddr` and appends a NUL byte.
// Returns 0 on success or `-36` (`-ENAMETOOLONG`) if the path exceeds `maxLen`.
function stageCStringPathAt(dstAddr: usize, maxLen: usize, pathPtr: usize, pathLen: usize): i32 {
  if (pathLen > maxLen) return -ERR_ENAMETOOLONG;
  unsafe {
    let src = pathPtr as u8*;
    let dst = dstAddr as u8*;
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
// Core PAL functions (matches `wasi.ms`)
// ---------------------------------------------------------------------------

// Writes the whole range, retrying partial writes. Returns bytes written or `-errno`.
export function writeDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  let written: usize = 0;
  while (written < len) {
    let n: isize = 0;
    unsafe {
      n = libcWrite(descriptor, ptr + written, len - written);
    }
    if (n < 0) return -lastErrno(ERR_EIO);
    if (n == 0) break;
    written += n as usize;
  }
  return written as i32;
}

// Reads at most `len` bytes with a single call. Returns bytes read (0 = end of stream) or `-errno`.
export function readDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  if (len == 0) return 0;
  let n: isize = 0;
  unsafe {
    n = libcRead(descriptor, ptr, len);
  }
  if (n < 0) return -lastErrno(ERR_EIO);
  return n as i32;
}

export function closeDescriptor(descriptor: i32): i32 {
  let r: i32 = 0;
  unsafe {
    r = libcClose(descriptor);
  }
  return -lastErrno(ERR_EBADF) if r < 0 else 0;
}

// Opens `path` (NUL-terminated on the caller shadow stack before calling libc `open`).
// Returns a descriptor or `-errno` (`-36` if `pathLen` exceeds `SCRATCH_PATH_MAX`).
export function openPath(pathPtr: usize, pathLen: usize, flags: i32): i32 {
  if (pathLen > SCRATCH_PATH_MAX) return -ERR_ENAMETOOLONG;
  let oflags = POSIX_O_RDONLY;
  if ((flags & OpenFlags.Read) != 0 && (flags & OpenFlags.Write) != 0) oflags = POSIX_O_RDWR;
  else if ((flags & OpenFlags.Write) != 0) oflags = POSIX_O_WRONLY;
  if ((flags & OpenFlags.Create) != 0) oflags = oflags | POSIX_O_CREAT;
  if ((flags & OpenFlags.Exclusive) != 0) oflags = oflags | POSIX_O_EXCL;
  if ((flags & OpenFlags.Truncate) != 0) oflags = oflags | POSIX_O_TRUNC;
  if ((flags & OpenFlags.Append) != 0) oflags = oflags | POSIX_O_APPEND;
  if ((flags & OpenFlags.Directory) != 0) oflags = oflags | POSIX_O_DIRECTORY;
  let fd: i32 = 0;
  unsafe {
    let pathBuf = __stackAlloc(pathLen + 1);
    let stageErr = stageCStringPathAt(pathBuf, SCRATCH_PATH_MAX, pathPtr, pathLen);
    if (stageErr != 0) return stageErr;
    fd = libcOpen(pathBuf, oflags, 420);
  }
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
  unsafe {
    return msPosixArgsCount();
  }
}

// Copies argument `index` (0 = first after `argv[0]`) into `outPtr`, NUL-terminated when it fits.
// Returns the number of bytes copied (excluding the terminator), or 0 if absent.
export function copyArgument(index: i32, outPtr: usize, maxLen: usize): i32 {
  unsafe {
    return msPosixArgsGet(index, outPtr, maxLen as i32);
  }
}

export function exitProcess(code: i32): void {
  unsafe {
    libcExit(code);
  }
}

// ---------------------------------------------------------------------------
// Extended filesystem PAL functions (matches `wasi-fs.ms`)
// ---------------------------------------------------------------------------

// Repositions the descriptor. Returns the new absolute offset, or `-errno`.
export function seekDescriptor(descriptor: i32, offset: i64, whence: i32): i64 {
  let pos: i64 = 0 as i64;
  unsafe {
    pos = libcLseek(descriptor, offset, whence);
  }
  if (pos < (0 as i64)) return -(lastErrno(ERR_EINVAL) as i64);
  return pos;
}

export function unlinkPath(pathPtr: usize, pathLen: usize): i32 {
  if (pathLen > SCRATCH_PATH_MAX) return -ERR_ENAMETOOLONG;
  let r: i32 = 0;
  unsafe {
    let pathBuf = __stackAlloc(pathLen + 1);
    let stageErr = stageCStringPathAt(pathBuf, SCRATCH_PATH_MAX, pathPtr, pathLen);
    if (stageErr != 0) return stageErr;
    r = libcUnlink(pathBuf);
  }
  return -lastErrno(ERR_ENOENT) if r < 0 else 0;
}

export function makeDirectory(pathPtr: usize, pathLen: usize): i32 {
  if (pathLen > SCRATCH_PATH_MAX) return -ERR_ENAMETOOLONG;
  let r: i32 = 0;
  unsafe {
    let pathBuf = __stackAlloc(pathLen + 1);
    let stageErr = stageCStringPathAt(pathBuf, SCRATCH_PATH_MAX, pathPtr, pathLen);
    if (stageErr != 0) return stageErr;
    r = libcMkdir(pathBuf, 493); // 0o755
  }
  return -lastErrno(ERR_EIO) if r < 0 else 0;
}

export function removeDirectory(pathPtr: usize, pathLen: usize): i32 {
  if (pathLen > SCRATCH_PATH_MAX) return -ERR_ENAMETOOLONG;
  let r: i32 = 0;
  unsafe {
    let pathBuf = __stackAlloc(pathLen + 1);
    let stageErr = stageCStringPathAt(pathBuf, SCRATCH_PATH_MAX, pathPtr, pathLen);
    if (stageErr != 0) return stageErr;
    r = libcRmdir(pathBuf);
  }
  return -lastErrno(ERR_EIO) if r < 0 else 0;
}

// Portable file-kind probe without depending on platform-specific `struct stat` layouts:
// tries opening with `O_DIRECTORY` first, then falls back to a regular read-only open.
export function pathKind(pathPtr: usize, pathLen: usize): i32 {
  let dirFd = openPath(pathPtr, pathLen, OpenFlags.Read | OpenFlags.Directory);
  if (dirFd >= 0) {
    unsafe {
      libcClose(dirFd);
    }
    return FileKind.Directory;
  }
  if (dirFd == -ERR_ENAMETOOLONG) return dirFd;
  let fileFd = openPath(pathPtr, pathLen, OpenFlags.Read);
  if (fileFd >= 0) {
    unsafe {
      libcClose(fileFd);
    }
    return FileKind.Regular;
  }
  return fileFd;
}

// Portable file-size query via `open` + `lseek(..., 0, SEEK_END)` + `close`, avoiding `struct stat` ABI variance.
export function pathSize(pathPtr: usize, pathLen: usize): i64 {
  let fd = openPath(pathPtr, pathLen, OpenFlags.Read);
  if (fd < 0) return fd as i64;
  let size = seekDescriptor(fd, 0 as i64, SeekWhence.End);
  unsafe {
    libcClose(fd);
  }
  return size;
}

export function openDirectory(pathPtr: usize, pathLen: usize): i32 {
  return openPath(pathPtr, pathLen, OpenFlags.Read | OpenFlags.Directory);
}

// Reads directory records in the 24-byte WASI `dirent` layout via the hosted C23 bridge.
// Returns total bytes written (0 = EOF) or `-errno`.
export function readDirectoryRaw(descriptor: i32, bufPtr: usize, bufLen: usize, cookie: i64): i32 {
  unsafe {
    return msPosixReaddir(descriptor, bufPtr, bufLen as i32, cookie);
  }
}

// ---------------------------------------------------------------------------
// Time & randomness PAL functions (matches `wasi-time.ms` / `wasi-random.ms`)
// ---------------------------------------------------------------------------

// Reads `struct timespec { i64 tv_sec; i64 tv_nsec; }` on the caller shadow stack.
function readClockNanoseconds(clockId: i32): i64 {
  let r: i32 = 0;
  let ns: i64 = 0 as i64;
  unsafe {
    let tsAddr = __stackAlloc(16);
    r = libcClockGettime(clockId, tsAddr);
    if (r == 0) {
      let fields = tsAddr as i64*;
      ns = fields[0] * (1000000000 as i64) + fields[1];
    }
  }
  if (r != 0) return -(ERR_EINVAL as i64);
  return ns;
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
  unsafe {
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
  }
  return 0;
}

// Fills `[ptr, ptr+len)` with cryptographically secure random bytes. Returns 0 or `-errno`.
export function fillRandomBytes(ptr: usize, len: usize): i32 {
  let filled: usize = 0;
  while (filled < len) {
    let n: isize = 0;
    unsafe {
      n = libcGetrandom(ptr + filled, len - filled, 0);
    }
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
  let fd: i32 = 0;
  unsafe {
    fd = libcAccept(listener, 0, 0);
  }
  if (fd < 0) return -ERR_EIO;
  return fd;
}

// Receives up to `len` bytes. Returns the byte count (0 = peer closed) or `-errno`.
export function receiveSocket(socket: i32, ptr: usize, len: usize): i32 {
  if (len == 0) return 0;
  let n: isize = 0;
  unsafe {
    n = libcRecv(socket, ptr, len, 0);
  }
  if (n < 0) return -ERR_EIO;
  return n as i32;
}

// Sends the whole range, retrying partial sends. Returns bytes sent or `-errno`.
export function sendSocket(socket: i32, ptr: usize, len: usize): i32 {
  let sent: usize = 0;
  while (sent < len) {
    let n: isize = 0;
    unsafe {
      n = libcSend(socket, ptr + sent, len - sent, 0);
    }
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
  let r: i32 = 0;
  unsafe {
    r = libcShutdown(socket, posixHow);
  }
  return -ERR_EBADF if r < 0 else 0;
}

// ---------------------------------------------------------------------------
// Environment PAL functions (matches `wasi-env.ms`)
// ---------------------------------------------------------------------------

export function countEnvironmentEntries(): i32 {
  unsafe {
    return msPosixEnvironCount();
  }
}

export function copyEnvironmentEntry(index: i32, outPtr: usize, maxLen: usize): i32 {
  unsafe {
    return msPosixEnvironGet(index, outPtr, maxLen as i32);
  }
}

// ---------------------------------------------------------------------------
// Readiness polling, process spawning, and DNS resolution
// ---------------------------------------------------------------------------

// Polls an array of `count` contiguous `struct pollfd { i32 fd; i16 events; i16 revents; }` records.
// Uses OS `epoll` (Linux) / `kqueue` (macOS/BSD) with automatic fallback to `poll(2)` for regular files.
export function pollDescriptors(fdsPtr: usize, count: i32, timeoutMs: i32): i32 {
  if (count < 0) return -ERR_EINVAL;
  unsafe {
    return msPosixPollBatch(fdsPtr, count, timeoutMs);
  }
}

// Polls a single descriptor using `struct pollfd { i32 fd; i16 events; i16 revents; }` on the caller shadow stack.
// `events` uses `POSIX_POLLIN` (1) / `POSIX_POLLOUT` (4).
// Returns `revents` bitmask on readiness, `0` on timeout, or `-errno` on failure.
export function pollDescriptor(fd: i32, events: i32, timeoutMs: i32): i32 {
  let r: i32 = 0;
  let revents: i32 = 0;
  unsafe {
    let pfdAddr = __stackAlloc(8);
    let pfd32 = pfdAddr as i32*;
    let pfdBytes = pfdAddr as u8*;
    pfd32[0] = fd;
    pfdBytes[4] = (events & 255) as u8;
    pfdBytes[5] = ((events >> 8) & 255) as u8;
    pfdBytes[6] = 0u8;
    pfdBytes[7] = 0u8;
    r = libcPoll(pfdAddr, 1, timeoutMs);
    if (r > 0) {
      revents = (pfdBytes[6] as i32) | ((pfdBytes[7] as i32) << 8);
    }
  }
  if (r < 0) return -lastErrno(ERR_EIO);
  if (r == 0) return 0;
  return revents;
}

// Spawns executable `pathPtr[0..pathLen]` with `argvCount` contiguous 8-byte `(ptr: u32, len: u32)`
// linear-memory pairs at `argvPtr`. Returns child PID (`> 0`) or `-errno`.
export function spawnProcess(pathPtr: usize, pathLen: usize, argvPtr: usize, argvCount: i32): i32 {
  unsafe {
    return msPosixSpawn(pathPtr, pathLen as i32, argvPtr, argvCount);
  }
}

// Spawns executable `pathPtr[0..pathLen]` with optional working directory `cwdPtr[0..cwdLen]`
// and stdout/stderr redirection files `outPtr[0..outLen]` / `errPtr[0..errLen]` (`/dev/null` when len is 0).
// Wraps `ms_posix_spawn_io` (stubbed to return `-38` / `-ENOSYS` on WASI hosts).
// Returns child PID (`> 0`) or `-errno`.
export function spawnProcessIo(
  pathPtr: usize,
  pathLen: usize,
  argvPtr: usize,
  argvCount: i32,
  cwdPtr: usize,
  cwdLen: usize,
  outPtr: usize,
  outLen: usize,
  errPtr: usize,
  errLen: usize
): i32 {
  unsafe {
    return msPosixSpawnIo(
      pathPtr,
      pathLen as i32,
      argvPtr,
      argvCount,
      cwdPtr,
      cwdLen as i32,
      outPtr,
      outLen as i32,
      errPtr,
      errLen as i32
    );
  }
}

// Waits for child `pid` and stores normalized exit status at `outStatusPtr` (when non-zero).
// Returns waited PID (`> 0`) or `-errno`.
export function waitProcess(pid: i32, outStatusPtr: usize): i32 {
  unsafe {
    return msPosixWaitpid(pid, outStatusPtr);
  }
}

// Spawns executable with anonymous stdin/stdout/stderr pipes. Writes `[stdinFd, stdoutFd, stderrFd]`
// (3 x i32 = 12 bytes) into `outFdsPtr`. Returns child PID (`> 0`) or `-errno`.
export function spawnProcessPiped(
  pathPtr: usize,
  pathLen: usize,
  argvPtr: usize,
  argvCount: i32,
  cwdPtr: usize,
  cwdLen: usize,
  outFdsPtr: usize
): i32 {
  unsafe {
    return msPosixSpawnPiped(pathPtr, pathLen as i32, argvPtr, argvCount, cwdPtr, cwdLen as i32, outFdsPtr);
  }
}

export function killProcess(pid: i32, sig: i32): i32 {
  unsafe {
    return msPosixKill(pid, sig);
  }
}

export function tryWaitProcess(pid: i32, outStatusPtr: usize): i32 {
  unsafe {
    return msPosixTryWaitpid(pid, outStatusPtr);
  }
}

// ---------------------------------------------------------------------------
// Threading PAL wrappers (`ms_thread_*` in `c23-runtime.ms:1020-1088`).
// Named `posixThread*` to avoid shadowing the compiler's global thread
// intrinsics (`threadSpawn`, `threadJoin`, `threadYield`, `threadId`) — which
// are resolved after module functions in `check/builtins.ms` and would
// otherwise hijack `sync/mutex.ms`, `sync/pool.ms`, and `mem/arena.ms` across
// every `--target=posix` compilation unit.
// ---------------------------------------------------------------------------

// Spawns a worker thread invoking function-table entry `fnIdx` with `arg` and optional `stackTop`.
// Returns thread ID (`> 0`) on success, or `<= 0` when unsupported / failed.
export function posixThreadSpawn(fnIdx: usize, stackTop: usize, arg: usize): i32 {
  return threadSpawn(fnIdx as usize, stackTop, arg);
}

// Joins thread `tid`. Returns `0` on success or `-1` if invalid / already joined / unsupported.
export function posixThreadJoin(tid: i32): i32 {
  return threadJoin(tid);
}

// Yields the current thread's time slice (`sched_yield()` on POSIX C23; no-op on WASM).
export function posixThreadYield(): void {
  threadYield();
}

// Returns the calling thread's ID (`0` on the main thread).
export function posixThreadId(): i32 {
  return threadId();
}

// Resolves hostname or dotted-quad IPv4 `hostPtr[0..hostLen]`.
// Returns host-byte-order `u32` in the low 32 bits (`>= 0`) or negative `-errno`.
export function resolveIpv4(hostPtr: usize, hostLen: usize): i64 {
  unsafe {
    return msNetResolveIpv4(hostPtr, hostLen as i32);
  }
}

export const POLL_READ: i32 = 1;
export const POLL_WRITE: i32 = 2;
export const POLL_ERROR: i32 = 4;

export function pollFdReadiness(fd: i32, events: i32, timeoutNs: u64): i32 {
  let pevents: i32 = 0;
  if ((events & POLL_READ) != 0) pevents = pevents | POSIX_POLLIN;
  if ((events & POLL_WRITE) != 0) pevents = pevents | POSIX_POLLOUT;
  let timeoutMs = (timeoutNs / (1000000 as u64)) as i32;
  let rev = pollDescriptor(fd, pevents, timeoutMs);
  if (rev < 0) return rev;
  let out: i32 = 0;
  if ((rev & POSIX_POLLIN) != 0) out = out | POLL_READ;
  if ((rev & POSIX_POLLOUT) != 0) out = out | POLL_WRITE;
  if ((rev & (POSIX_POLLERR | POSIX_POLLHUP | POSIX_POLLNVAL)) != 0) out = out | POLL_ERROR;
  return out;
}

export function pathStat(pathPtr: usize, pathLen: usize, followSymlinks: bool, outPtr: usize): i32 {
  unsafe {
    return msPosixStat(pathPtr, pathLen as i32, 1 if followSymlinks else 0, outPtr);
  }
}

export function connectTcp(ip: u32, port: i32): i32 {
  unsafe {
    return hostNetTcpConnect(ip, port);
  }
}

export function bindTcp(ip: u32, port: i32, backlog: i32): i32 {
  unsafe {
    return hostNetTcpBind(ip, port, backlog);
  }
}

export function getSocketLocalPort(fd: i32): i32 {
  unsafe {
    return hostNetLocalPort(fd);
  }
}

export function bindUdp(ip: u32, port: i32): i32 {
  unsafe {
    return hostNetUdpBind(ip, port);
  }
}

export function sendUdpTo(fd: i32, ptr: usize, len: usize, ip: u32, port: i32): i32 {
  unsafe {
    return hostNetUdpSendTo(fd, ptr, len, ip, port);
  }
}

export function receiveUdpFrom(fd: i32, ptr: usize, len: usize, outIpPtr: usize, outPortPtr: usize): i32 {
  unsafe {
    return hostNetUdpRecvFrom(fd, ptr, len, outIpPtr, outPortPtr);
  }
}

export function renamePath(oldPtr: usize, oldLen: usize, newPtr: usize, newLen: usize): i32 {
  if (oldLen > SCRATCH_PATH_MAX || newLen > SCRATCH_PATH_MAX) return -ERR_ENAMETOOLONG;
  let r: i32 = 0;
  unsafe {
    let oldBuf = __stackAlloc(oldLen + 1);
    let newBuf = __stackAlloc(newLen + 1);
    let e1 = stageCStringPathAt(oldBuf, SCRATCH_PATH_MAX, oldPtr, oldLen);
    if (e1 != 0) return e1;
    let e2 = stageCStringPathAt(newBuf, SCRATCH_PATH_MAX, newPtr, newLen);
    if (e2 != 0) return e2;
    r = libcRename(oldBuf, newBuf);
  }
  return -lastErrno(ERR_EIO) if r < 0 else 0;
}

export function truncateDescriptor(descriptor: i32, size: i64): i32 {
  let r: i32 = 0;
  unsafe {
    r = libcFtruncate(descriptor, size);
  }
  return -lastErrno(ERR_EIO) if r < 0 else 0;
}

export function symlinkPath(targetPtr: usize, targetLen: usize, linkPtr: usize, linkLen: usize): i32 {
  if (targetLen > SCRATCH_PATH_MAX || linkLen > SCRATCH_PATH_MAX) return -ERR_ENAMETOOLONG;
  let r: i32 = 0;
  unsafe {
    let targetBuf = __stackAlloc(targetLen + 1);
    let linkBuf = __stackAlloc(linkLen + 1);
    let e1 = stageCStringPathAt(targetBuf, SCRATCH_PATH_MAX, targetPtr, targetLen);
    if (e1 != 0) return e1;
    let e2 = stageCStringPathAt(linkBuf, SCRATCH_PATH_MAX, linkPtr, linkLen);
    if (e2 != 0) return e2;
    r = libcSymlink(targetBuf, linkBuf);
  }
  return -lastErrno(ERR_EIO) if r < 0 else 0;
}

export function readLinkPath(pathPtr: usize, pathLen: usize, outPtr: usize, maxLen: usize): i32 {
  if (pathLen > SCRATCH_PATH_MAX) return -ERR_ENAMETOOLONG;
  let n: isize = 0;
  unsafe {
    let pathBuf = __stackAlloc(pathLen + 1);
    let stageErr = stageCStringPathAt(pathBuf, SCRATCH_PATH_MAX, pathPtr, pathLen);
    if (stageErr != 0) return stageErr;
    n = libcReadlink(pathBuf, outPtr, maxLen);
  }
  if (n < 0) return -lastErrno(ERR_ENOENT);
  return n as i32;
}

export function epollCreate(): i32 {
  unsafe { return msPosixEpollCreate(); }
}

export function epollCtl(epfd: i32, op: i32, fd: i32, events: i32): i32 {
  unsafe { return msPosixEpollCtl(epfd, op, fd, events); }
}

export function epollWait(epfd: i32, outPtr: usize, maxEvents: i32, timeoutMs: i32): i32 {
  unsafe { return msPosixEpollWait(epfd, outPtr, maxEvents, timeoutMs); }
}

export function shmAlloc(size: i32): i32 {
  unsafe { return msPosixShmAlloc(size); }
}

export function shmWrite(id: i32, off: i32, srcPtr: usize, len: i32): i32 {
  unsafe { return msPosixShmWrite(id, off, srcPtr, len); }
}

export function shmRead(id: i32, off: i32, dstPtr: usize, len: i32): i32 {
  unsafe { return msPosixShmRead(id, off, dstPtr, len); }
}

export function shmClose(id: i32): i32 {
  unsafe { return msPosixShmClose(id); }
}

export function initPosixProcessBackend(): void {
  setProcessHooks(spawnProcess, waitProcess);
  setProcessIoBackend(spawnProcessIo, waitProcess);
  setProcessPipedBackend(
    spawnProcessPiped,
    readDescriptor,
    writeDescriptor,
    closeDescriptor,
    waitProcess,
    tryWaitProcess,
    killProcess
  );
}
