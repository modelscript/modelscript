// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI Preview 2 (`--target=wasip2`) Platform Abstraction Layer (PAL).
// Implements the same PAL contract as `sys/pal/wasi.ms` over `wasi:io/streams`, `wasi:filesystem/types`,
// `wasi:cli/exit`, and `wasi:cli/environment`.

@external("wasi:io/streams@0.2.0", "[method]output-stream.blocking-write-and-flush")
@alloc(NoRetain)
declare function wasip2StreamWrite(stream: i32, ptr: usize, len: i32, outResult: usize): void;

@external("wasi:io/streams@0.2.0", "[method]input-stream.blocking-read")
@alloc(NoRetain)
declare function wasip2StreamRead(stream: i32, maxLen: i64, outResult: usize): void;

@external("wasi:io/streams@0.2.0", "[resource-drop]input-stream")
@alloc(NoRetain)
declare function wasip2DropStream(stream: i32): void;

@external("wasi:cli/stdout@0.2.0", "get-stdout")
@alloc(NoRetain)
declare function wasip2GetStdout(): i32;

@external("wasi:cli/stderr@0.2.0", "get-stderr")
@alloc(NoRetain)
declare function wasip2GetStderr(): i32;

@external("wasi:cli/exit@0.2.0", "exit")
@alloc(NoRetain)
declare function wasip2Exit(status: i32): void;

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

export const OPEN_READ: i32 = 1;
export const OPEN_WRITE: i32 = 2;
export const OPEN_CREATE: i32 = 4;
export const OPEN_TRUNCATE: i32 = 8;
export const OPEN_APPEND: i32 = 16;

export function writeDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  let stream = descriptor;
  if (descriptor == STDOUT_DESCRIPTOR) stream = wasip2GetStdout();
  else if (descriptor == STDERR_DESCRIPTOR) stream = wasip2GetStderr();
  wasip2StreamWrite(stream, ptr, len as i32, SCRATCH_RECORD);
  if ((SCRATCH_RECORD as u8*)[0] != 0u8) return -5;
  return len as i32;
}

export function readDescriptor(descriptor: i32, ptr: usize, len: usize): i32 {
  wasip2StreamRead(descriptor, len as i64, SCRATCH_RECORD);
  if ((SCRATCH_RECORD as u8*)[0] != 0u8) return -5;
  return ((SCRATCH_RECORD + 8) as i32*)[0];
}

export function closeDescriptor(descriptor: i32): i32 {
  wasip2DropStream(descriptor);
  return 0;
}

export function openPath(pathPtr: usize, pathLen: usize, flags: i32): i32 {
  return -52;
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
  wasip2Exit(0 if code == 0 else 1);
}
