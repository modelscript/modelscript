// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI Preview 1 Platform Abstraction Layer (PAL): core capability (stdio, descriptors, paths, arguments, exit).
// Selected via `@modelscript/std/sys/pal` when targeting WebAssembly (`wasm`).
// Other targets (linux, darwin, win32, baremetal) implement the same contract.
//
// Contract: every function returns a non-negative count / descriptor on success and `-errno` on failure.
// This module has no dependency on the allocator, so the allocator may depend on it (no import cycle).
// Optional capabilities (time, random, environment, extended files, sockets) live in sibling modules
// (`wasi-time`, `wasi-random`, `wasi-env`, `wasi-fs`, `wasi-net`) so a program only imports the host
// functions it actually uses.

@external("wasi_snapshot_preview1", "fd_write")
@alloc(NoRetain)
declare function wasiFdWrite(fd: i32, iovs: usize, iovsLen: i32, nwritten: usize): i32;

@external("wasi_snapshot_preview1", "fd_read")
@alloc(NoRetain)
declare function wasiFdRead(fd: i32, iovs: usize, iovsLen: i32, nread: usize): i32;

@external("wasi_snapshot_preview1", "fd_close")
@alloc(NoRetain)
declare function wasiFdClose(fd: i32): i32;

@external("wasi_snapshot_preview1", "path_open")
@alloc(NoRetain)
declare function wasiPathOpen(
  dirfd: i32,
  dirflags: i32,
  pathPtr: usize,
  pathLen: i32,
  oflags: i32,
  rightsBase: i64,
  rightsInheriting: i64,
  fdflags: i32,
  outFd: usize
): i32;

@external("wasi_snapshot_preview1", "args_sizes_get")
@alloc(NoRetain)
declare function wasiArgsSizesGet(argcPtr: usize, argvBufSizePtr: usize): i32;

@external("wasi_snapshot_preview1", "args_get")
@alloc(NoRetain)
declare function wasiArgsGet(argvPtr: usize, argvBufPtr: usize): i32;

@external("wasi_snapshot_preview1", "proc_exit")
@alloc(NoRetain)
declare function wasiProcExit(code: i32): void;

// Fixed low-memory syscall scratch area (addresses 16..256, below the data segment at 1024).
// Shared with the sibling `wasi_*` modules through the exported constants below.
export const SCRATCH_IOVEC: usize = 16;
export const SCRATCH_COUNT: usize = 24;
export const SCRATCH_DESCRIPTOR: usize = 28;
export const SCRATCH_SIZES: usize = 32;
export const SCRATCH_WIDE: usize = 40;
export const SCRATCH_RECORD: usize = 64;

export newtype Descriptor = i32;
export const INVALID_DESCRIPTOR: Descriptor = -1 as Descriptor;
export const STDIN_DESCRIPTOR: i32 = 0;
export const STDOUT_DESCRIPTOR: i32 = 1;
export const STDERR_DESCRIPTOR: i32 = 2;
export const PREOPEN_DIRECTORY_DESCRIPTOR: i32 = 3;

// Portable open flags (translated to WASI `oflags` / rights / `fdflags` by `openPath`).
export enum OpenFlags {
  Read = 1,
  Write = 2,
  Create = 4,
  Truncate = 8,
  Append = 16,
  Directory = 32,
  Exclusive = 64,
}

const LOOKUPFLAGS_SYMLINK_FOLLOW: i32 = 1;

// WASI rights bits used by `openPath`.
const RIGHT_READ: i32 = 2;
const RIGHT_SEEK: i32 = 4;
const RIGHT_TELL: i32 = 32;
const RIGHT_WRITE: i32 = 64;
const RIGHT_FD_READDIR: i32 = 16384;
const RIGHT_SET_SIZE: i32 = 4194304;

// Writes the whole range, retrying partial writes. Returns bytes written or `-errno`.
export function writeDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  let written: usize = 0;
  unsafe {
    let iovAddr = __stackAlloc(16);
    let countAddr = iovAddr + 8;
    let iov = iovAddr as i32*;
    let count = countAddr as i32*;
    while (written < len) {
      iov[0] = (ptr + written) as i32;
      iov[1] = (len - written) as i32;
      let err = wasiFdWrite(descriptor, iovAddr, 1, countAddr);
      if (err != 0) return -err;
      let n = count[0];
      if (n <= 0) break;
      written += n as usize;
    }
  }
  return written as i32;
}

// Reads at most `len` bytes with a single call. Returns bytes read (0 = end of stream) or `-errno`.
export function readDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  if (len == 0) return 0;
  unsafe {
    let iovAddr = __stackAlloc(16);
    let countAddr = iovAddr + 8;
    let iov = iovAddr as i32*;
    iov[0] = ptr as i32;
    iov[1] = len as i32;
    let err = wasiFdRead(descriptor, iovAddr, 1, countAddr);
    if (err != 0) return -err;
    return (countAddr as i32*)[0];
  }
}

export function closeDescriptor(descriptor: i32): i32 {
  unsafe {
    return -wasiFdClose(descriptor);
  }
}

// Opens `path` relative to the preopened directory. Returns a descriptor or `-errno`.
export function openPath(pathPtr: usize, pathLen: usize, flags: i32): i32 {
  let oflags = 0;
  let rights = 0;
  let fdflags = 0;
  if ((flags & OpenFlags.Read) != 0) rights = rights | RIGHT_READ | RIGHT_SEEK | RIGHT_TELL;
  if ((flags & OpenFlags.Write) != 0) rights = rights | RIGHT_WRITE | RIGHT_SEEK | RIGHT_TELL;
  if ((flags & OpenFlags.Create) != 0) oflags = oflags | 1;
  if ((flags & OpenFlags.Exclusive) != 0) oflags = oflags | 4;
  if ((flags & OpenFlags.Truncate) != 0) {
    oflags = oflags | 8;
    rights = rights | RIGHT_SET_SIZE;
  }
  if ((flags & OpenFlags.Append) != 0) fdflags = 1;
  if ((flags & OpenFlags.Directory) != 0) {
    oflags = oflags | 2;
    rights = rights | RIGHT_FD_READDIR;
  }
  unsafe {
    let fdAddr = __stackAlloc(8);
    let err = wasiPathOpen(
      PREOPEN_DIRECTORY_DESCRIPTOR,
      LOOKUPFLAGS_SYMLINK_FOLLOW,
      pathPtr,
      pathLen as i32,
      oflags,
      rights as i64,
      0 as i64,
      fdflags,
      fdAddr
    );
    if (err != 0) return -err;
    return (fdAddr as i32*)[0];
  }
}

export function writeStdout(ptr: usize, len: usize): i32 {
  return writeDescriptor(STDOUT_DESCRIPTOR, ptr, len);
}

export function writeStderr(ptr: usize, len: usize): i32 {
  return writeDescriptor(STDERR_DESCRIPTOR, ptr, len);
}

// Argument vector storage owned by the PAL (grown on demand; never freed). Keeps the PAL allocator-free.
let gArgumentBuffer: usize = 0;
let gArgumentCapacity: usize = 0;

function reserveArgumentBuffer(bytes: usize): usize {
  if (bytes <= gArgumentCapacity) return gArgumentBuffer;
  let pages = ((bytes + 65535) >> 16) as i32;
  let previous = memory.grow(pages);
  if (previous < 0) return 0;
  gArgumentBuffer = (previous as usize) << 16;
  gArgumentCapacity = (pages as usize) << 16;
  return gArgumentBuffer;
}

// Number of program arguments, excluding the program name.
export function countArguments(): i32 {
  unsafe {
    let sizesAddr = __stackAlloc(8);
    let sizes = sizesAddr as i32*;
    if (wasiArgsSizesGet(sizesAddr, sizesAddr + 4) != 0) return 0;
    let argc = sizes[0];
    return (argc - 1) if argc > 0 else 0;
  }
}

// Copies argument `index` (0 = first after the program name) into `outPtr`, NUL-terminated when it fits.
// Returns the number of bytes copied (excluding the terminator), or 0 if absent.
export function copyArgument(index: i32, outPtr: usize, maxLen: usize): i32 {
  let argc: i32 = 0;
  let bufSize: i32 = 0;
  unsafe {
    let sizesAddr = __stackAlloc(8);
    let sizes = sizesAddr as i32*;
    if (wasiArgsSizesGet(sizesAddr, sizesAddr + 4) != 0) return 0;
    argc = sizes[0];
    bufSize = sizes[1];
  }
  if (index < 0 || index >= argc - 1) return 0;
  let target = index + 1;
  let argvBytes = (argc as usize) * 4;
  let base = reserveArgumentBuffer(argvBytes + (bufSize as usize) + 8);
  if (base == 0) return 0;
  let argv = base;
  let argvBuf = base + argvBytes;
  unsafe {
    if (wasiArgsGet(argv, argvBuf) != 0) return 0;
    let src = ((argv as i32*)[target]) as usize as u8*;
    let dst = outPtr as u8*;
    let n: usize = 0;
    while (n < maxLen && src[n] != 0u8) {
      dst[n] = src[n];
      n += 1;
    }
    if (n < maxLen) dst[n] = 0u8;
    return n as i32;
  }
}

export function exitProcess(code: i32): void {
  unsafe {
    wasiProcExit(code);
  }
}
