// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI PAL capability: extended file operations (seek, metadata, unlink, directories).
import {
  PREOPEN_DIRECTORY_DESCRIPTOR,
  OPEN_DIRECTORY,
  OPEN_READ,
  SCRATCH_COUNT,
  SCRATCH_RECORD,
  SCRATCH_WIDE,
  openPath
} from "@modelscript/std/sys/pal";

@external("wasi_snapshot_preview1", "fd_seek")
@alloc(NoRetain)
declare function wasiFdSeek(fd: i32, offset: i64, whence: i32, outPtr: usize): i32;

@external("wasi_snapshot_preview1", "path_filestat_get")
@alloc(NoRetain)
declare function wasiPathFilestatGet(dirfd: i32, flags: i32, pathPtr: usize, pathLen: i32, outPtr: usize): i32;

@external("wasi_snapshot_preview1", "path_unlink_file")
@alloc(NoRetain)
declare function wasiPathUnlinkFile(dirfd: i32, pathPtr: usize, pathLen: i32): i32;

@external("wasi_snapshot_preview1", "path_create_directory")
@alloc(NoRetain)
declare function wasiPathCreateDirectory(dirfd: i32, pathPtr: usize, pathLen: i32): i32;

@external("wasi_snapshot_preview1", "path_remove_directory")
@alloc(NoRetain)
declare function wasiPathRemoveDirectory(dirfd: i32, pathPtr: usize, pathLen: i32): i32;

export const SEEK_START: i32 = 0;
export const SEEK_CURRENT: i32 = 1;
export const SEEK_END: i32 = 2;

export const FILE_KIND_DIRECTORY: i32 = 3;
export const FILE_KIND_REGULAR: i32 = 4;

// Repositions the descriptor. Returns the new absolute offset, or `-errno`.
export function seekDescriptor(descriptor: i32, offset: i64, whence: i32): i64 {
  let err = wasiFdSeek(descriptor, offset, whence, SCRATCH_WIDE);
  if (err != 0) return -(err as i64);
  return (SCRATCH_WIDE as i64*)[0];
}

// File kind (`FILE_KIND_*`, or another WASI filetype) of `path`, or `-errno`.
export function pathKind(pathPtr: usize, pathLen: usize): i32 {
  let err = wasiPathFilestatGet(PREOPEN_DIRECTORY_DESCRIPTOR, 1, pathPtr, pathLen as i32, SCRATCH_RECORD);
  if (err != 0) return -err;
  return ((SCRATCH_RECORD + 16) as u8*)[0] as i32;
}

// Size in bytes of `path`, or `-errno`.
export function pathSize(pathPtr: usize, pathLen: usize): i64 {
  let err = wasiPathFilestatGet(PREOPEN_DIRECTORY_DESCRIPTOR, 1, pathPtr, pathLen as i32, SCRATCH_RECORD);
  if (err != 0) return -(err as i64);
  return ((SCRATCH_RECORD + 32) as i64*)[0];
}

export function unlinkPath(pathPtr: usize, pathLen: usize): i32 {
  return -wasiPathUnlinkFile(PREOPEN_DIRECTORY_DESCRIPTOR, pathPtr, pathLen as i32);
}

export function makeDirectory(pathPtr: usize, pathLen: usize): i32 {
  return -wasiPathCreateDirectory(PREOPEN_DIRECTORY_DESCRIPTOR, pathPtr, pathLen as i32);
}

export function removeDirectory(pathPtr: usize, pathLen: usize): i32 {
  return -wasiPathRemoveDirectory(PREOPEN_DIRECTORY_DESCRIPTOR, pathPtr, pathLen as i32);
}

@external("wasi_snapshot_preview1", "fd_readdir")
@alloc(NoRetain)
declare function wasiFdReaddir(fd: i32, bufPtr: usize, bufLen: i32, cookie: i64, outUsed: usize): i32;

export function openDirectory(pathPtr: usize, pathLen: usize): i32 {
  return openPath(pathPtr, pathLen, OPEN_READ | OPEN_DIRECTORY);
}

// Reads WASI dirent records into `[bufPtr, bufPtr+bufLen)`. Returns bytes written or `-errno`.
export function readDirectoryRaw(descriptor: i32, bufPtr: usize, bufLen: usize, cookie: i64): i32 {
  let err = wasiFdReaddir(descriptor, bufPtr, bufLen as i32, cookie, SCRATCH_COUNT);
  if (err != 0) return -err;
  return (SCRATCH_COUNT as i32*)[0];
}
