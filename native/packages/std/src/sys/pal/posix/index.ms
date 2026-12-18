// SPDX-License-Identifier: AGPL-3.0-or-later
// POSIX / Linux (`--target=posix`) Platform Abstraction Layer (PAL) over libc.
// Selected via `@modelscript/std/sys/pal` when compiling with `--target=posix`.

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

export const SCRATCH_IOVEC: usize = 16;
export const SCRATCH_COUNT: usize = 24;
export const SCRATCH_DESCRIPTOR: usize = 28;
export const SCRATCH_SIZES: usize = 32;
export const SCRATCH_WIDE: usize = 40;
export const SCRATCH_RECORD: usize = 64;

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

export function writeDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  let written: usize = 0;
  while (written < len) {
    let n = libcWrite(descriptor, ptr + written, len - written);
    if (n < 0) return -5;
    if (n == 0) break;
    written += n as usize;
  }
  return written as i32;
}

export function readDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  let n = libcRead(descriptor, ptr, len);
  if (n < 0) return -5;
  return n as i32;
}

export function closeDescriptor(descriptor: i32): i32 {
  let r = libcClose(descriptor);
  return -9 if r < 0 else 0;
}

export function openPath(pathPtr: usize, pathLen: usize, flags: i32): i32 {
  let oflags = 0;
  if ((flags & OpenFlags.Read) != 0 && (flags & OpenFlags.Write) != 0) oflags = 2;
  else if ((flags & OpenFlags.Write) != 0) oflags = 1;
  if ((flags & OpenFlags.Create) != 0) oflags = oflags | 64;
  if ((flags & OpenFlags.Truncate) != 0) oflags = oflags | 512;
  if ((flags & OpenFlags.Append) != 0) oflags = oflags | 1024;
  let fd = libcOpen(pathPtr, oflags, 420);
  if (fd < 0) return -44;
  return fd;
}

export function writeStdout(ptr: usize, len: usize): i32 {
  return writeDescriptor(STDOUT_DESCRIPTOR, ptr, len);
}

export function writeStderr(ptr: usize, len: usize): i32 {
  return writeDescriptor(STDERR_DESCRIPTOR, ptr, len);
}

export function countArguments(): i32 { return 0; }
export function copyArgument(index: i32, outPtr: usize, maxLen: usize): i32 { return 0; }

export function exitProcess(code: i32): void {
  libcExit(code);
}
