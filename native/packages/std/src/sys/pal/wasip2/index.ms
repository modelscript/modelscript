// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI Preview 2 (`--target=wasip2`) Platform Abstraction Layer (PAL).
// Implements the same PAL contract as `sys/pal/wasi.ms` over `wasi:io/streams`, `wasi:filesystem/types`,
// `wasi:cli/exit`, and `wasi:cli/environment`.

@external("wasi:io/streams@0.2.0", "[method]output-stream.blocking-write-and-flush")
declare function wasip2StreamWrite(stream: i32, ptr: usize, len: i32, outResult: usize): void;

@external("wasi:io/streams@0.2.0", "[method]input-stream.blocking-read")
declare function wasip2StreamRead(stream: i32, maxLen: i64, outResult: usize): void;

@external("wasi:io/streams@0.2.0", "[resource-drop]input-stream")
declare function wasip2DropStream(stream: i32): void;

@external("wasi:io/poll@0.2.0", "poll")
declare function wasip2Poll(inPtr: usize, inLen: i32, outResult: usize): void;

@external("wasi:filesystem/preopens@0.2.0", "get-directories")
declare function wasip2GetDirectories(outResult: usize): void;

@external("wasi:filesystem/types@0.2.0", "[method]descriptor.open-at")
declare function wasip2OpenAt(
  dirFd: i32,
  pathFlags: i32,
  pathPtr: usize,
  pathLen: i32,
  openFlags: i32,
  descFlags: i32,
  outResult: usize
): void;

@external("wasi:filesystem/types@0.2.0", "[method]descriptor.read-via-stream")
declare function wasip2ReadViaStream(desc: i32, offset: i64, outResult: usize): void;

@external("wasi:filesystem/types@0.2.0", "[method]descriptor.write-via-stream")
declare function wasip2WriteViaStream(desc: i32, offset: i64, outResult: usize): void;

@external("wasi:clocks/monotonic-clock@0.2.0", "now")
declare function wasip2MonotonicNow(): i64;

@external("wasi:cli/environment@0.2.0", "get-arguments")
declare function wasip2GetArguments(outResult: usize): void;

@external("wasi:cli/environment@0.2.0", "get-environment")
declare function wasip2GetEnvironment(outResult: usize): void;

@external("wasi:cli/stdout@0.2.0", "get-stdout")
declare function wasip2GetStdout(): i32;

@external("wasi:cli/stderr@0.2.0", "get-stderr")
declare function wasip2GetStderr(): i32;

@external("wasi:cli/exit@0.2.0", "exit")
declare function wasip2Exit(status: i32): void;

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
export const POLL_READ: i32 = 1;
export const POLL_WRITE: i32 = 2;
export const POLL_ERROR: i32 = 4;

export enum OpenFlags {
  Read = 1,
  Write = 2,
  Create = 4,
  Truncate = 8,
  Append = 16,
  Directory = 32,
  Exclusive = 64,
}

// WASI-P2 `wasi:filesystem/types` bit flags.
const P2_PATH_SYMLINK_FOLLOW: i32 = 1;
const P2_OPEN_CREATE: i32 = 1;
const P2_OPEN_DIRECTORY: i32 = 2;
const P2_OPEN_TRUNCATE: i32 = 8;
const P2_DESC_READ: i32 = 1;
const P2_DESC_WRITE: i32 = 2;

const ERR_EIO: i32 = 5;
const ERR_EINVAL: i32 = 22;

export function writeDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  let stream = descriptor;
  unsafe {
    if (descriptor == STDOUT_DESCRIPTOR) stream = wasip2GetStdout();
    else if (descriptor == STDERR_DESCRIPTOR) stream = wasip2GetStderr();
    wasip2StreamWrite(stream, ptr, len as i32, SCRATCH_RECORD);
    if ((SCRATCH_RECORD as u8*)[0] != 0u8) return -ERR_EIO;
  }
  return len as i32;
}

// Reads bytes via `input-stream.blocking-read`, copying from the canonical-ABI
// `result<list<u8>, stream-error>` layout at `SCRATCH_RECORD` (tag u8 @0, ptr u32 @4, len u32 @8).
export function readDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  if (len == 0) return 0;
  let copyLen: usize = 0;
  unsafe {
    wasip2StreamRead(descriptor, len as i64, SCRATCH_RECORD);
    if ((SCRATCH_RECORD as u8*)[0] != 0u8) return -ERR_EIO;
    let retPtr = ((SCRATCH_RECORD + 4) as u32*)[0] as usize;
    let retLen = ((SCRATCH_RECORD + 8) as u32*)[0] as usize;
    copyLen = retLen;
    if (copyLen > len) copyLen = len;
    if (copyLen > 0 && retPtr != 0) {
      let src = retPtr as u8*;
      let dst = ptr as u8*;
      let i: usize = 0;
      while (i < copyLen) {
        dst[i] = src[i];
        i += 1;
      }
    }
  }
  return copyLen as i32;
}

export function closeDescriptor(descriptor: i32): i32 {
  unsafe {
    wasip2DropStream(descriptor);
  }
  return 0;
}

export function openPath(pathPtr: usize, pathLen: usize, flags: i32): i32 {
  let dirFd = PREOPEN_DIRECTORY_DESCRIPTOR;
  unsafe {
    wasip2GetDirectories(SCRATCH_RECORD);
    let preopenListPtr = (SCRATCH_RECORD as u32*)[0] as usize;
    let preopenCount = ((SCRATCH_RECORD + 4) as u32*)[0];
    if (preopenCount > (0 as u32) && preopenListPtr != 0) {
      dirFd = (preopenListPtr as i32*)[0];
    }
  }
  let oflags = 0;
  let dflags = 0;
  if ((flags & OpenFlags.Read) != 0) dflags = dflags | P2_DESC_READ;
  if ((flags & OpenFlags.Write) != 0) dflags = dflags | P2_DESC_WRITE;
  if ((flags & OpenFlags.Create) != 0) oflags = oflags | P2_OPEN_CREATE;
  if ((flags & OpenFlags.Exclusive) != 0) oflags = oflags | 4;
  if ((flags & OpenFlags.Truncate) != 0) oflags = oflags | P2_OPEN_TRUNCATE;
  if ((flags & OpenFlags.Directory) != 0) oflags = oflags | P2_OPEN_DIRECTORY;
  unsafe {
    wasip2OpenAt(dirFd, P2_PATH_SYMLINK_FOLLOW, pathPtr, pathLen as i32, oflags, dflags, SCRATCH_RECORD);
    if ((SCRATCH_RECORD as u8*)[0] != 0u8) {
      let errCode = ((SCRATCH_RECORD + 4) as u8*)[0] as i32;
      return -errCode if errCode > 0 else -ERR_EIO;
    }
    return ((SCRATCH_RECORD + 4) as i32*)[0];
  }
}

export function writeStdout(ptr: usize, len: usize): i32 {
  return writeDescriptor(STDOUT_DESCRIPTOR, ptr, len);
}

export function writeStderr(ptr: usize, len: usize): i32 {
  return writeDescriptor(STDERR_DESCRIPTOR, ptr, len);
}

// Monotonic clock nanoseconds from `wasi:clocks/monotonic-clock@0.2.0.now`.
export function monotonicNanoseconds(): i64 {
  unsafe {
    return wasip2MonotonicNow();
  }
}

// Polls a WASI-P2 `pollable` handle via `wasi:io/poll@0.2.0.poll`.
// Returns `events` when the handle is reported ready, 0 if not ready, or `-EINVAL` on negative handle.
// Callers needing a bounded timeout compose a monotonic-clock `subscribe-duration` pollable.
export function pollDescriptor(fd: i32, events: i32, timeoutMs: i32): i32 {
  if (fd < 0) return -ERR_EINVAL;
  if (timeoutMs < 0) return -ERR_EINVAL;
  let readyCount: u32 = 0 as u32;
  unsafe {
    (SCRATCH_WIDE as i32*)[0] = fd;
    wasip2Poll(SCRATCH_WIDE, 1, SCRATCH_RECORD);
    readyCount = ((SCRATCH_RECORD + 4) as u32*)[0];
  }
  if (readyCount > (0 as u32)) return events;
  return 0;
}

export function pollFdReadiness(fd: i32, events: i32, timeoutNs: u64): i32 {
  let timeoutMs = (timeoutNs / (1000000 as u64)) as i32;
  return pollDescriptor(fd, events, timeoutMs);
}

// Number of program arguments, excluding the program name (`argv[0]`).
export function countArguments(): i32 {
  let count: i32 = 0;
  unsafe {
    wasip2GetArguments(SCRATCH_RECORD);
    count = ((SCRATCH_RECORD + 4) as u32*)[0] as i32;
  }
  return (count - 1) if count > 0 else 0;
}

// Copies argument `index` (0 = first after the program name) into `outPtr`, NUL-terminated when it fits.
// Returns the number of bytes copied (excluding the terminator), or 0 if absent.
export function copyArgument(index: i32, outPtr: usize, maxLen: usize): i32 {
  if (index < 0 || maxLen == 0) return 0;
  unsafe {
    wasip2GetArguments(SCRATCH_RECORD);
    let listPtr = (SCRATCH_RECORD as u32*)[0] as usize;
    let count = ((SCRATCH_RECORD + 4) as u32*)[0] as i32;
    let target = index + 1;
    if (listPtr == 0 || target >= count) return 0;
    // Canonical ABI `list<string>`: array of 8-byte `(ptr: u32, len: u32)` entries.
    let entry = (listPtr + (target as usize) * 8) as u32*;
    let srcPtr = entry[0] as usize;
    let srcLen = entry[1] as usize;
    if (srcPtr == 0 && srcLen > 0) return 0;
    let copyLen = srcLen;
    if (copyLen > maxLen) copyLen = maxLen;
    let src = srcPtr as u8*;
    let dst = outPtr as u8*;
    let n: usize = 0;
    while (n < copyLen) {
      dst[n] = src[n];
      n += 1;
    }
    if (n < maxLen) dst[n] = 0u8;
    return n as i32;
  }
}

export function exitProcess(code: i32): void {
  unsafe {
    wasip2Exit(0 if code == 0 else 1);
  }
}
