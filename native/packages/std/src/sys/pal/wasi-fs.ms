// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI PAL capability: extended file operations (seek, metadata, unlink, directories).
import {
  PREOPEN_DIRECTORY_DESCRIPTOR,
  OpenFlags,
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

@external("wasi_snapshot_preview1", "path_rename")
@alloc(NoRetain)
declare function wasiPathRename(oldDirfd: i32, oldPtr: usize, oldLen: i32, newDirfd: i32, newPtr: usize, newLen: i32): i32;

@external("wasi_snapshot_preview1", "fd_filestat_set_size")
@alloc(NoRetain)
declare function wasiFdFilestatSetSize(fd: i32, size: i64): i32;

@external("wasi_snapshot_preview1", "path_symlink")
@alloc(NoRetain)
declare function wasiPathSymlink(targetPtr: usize, targetLen: i32, dirfd: i32, linkPtr: usize, linkLen: i32): i32;

@external("wasi_snapshot_preview1", "path_readlink")
@alloc(NoRetain)
declare function wasiPathReadlink(dirfd: i32, pathPtr: usize, pathLen: i32, bufPtr: usize, bufLen: i32, bufUsedPtr: usize): i32;

// Repositions the descriptor. Returns the new absolute offset, or `-errno`.
export function seekDescriptor(descriptor: i32, offset: i64, whence: i32): i64 {
  unsafe {
    let outAddr = __stackAlloc(8);
    let err = wasiFdSeek(descriptor, offset, whence, outAddr);
    if (err != 0) return -(err as i64);
    return (outAddr as i64*)[0];
  }
}

// File kind (`FILE_KIND_*`, or another WASI filetype) of `path`, or `-errno`.
export function pathKind(pathPtr: usize, pathLen: usize): i32 {
  unsafe {
    let recAddr = __stackAlloc(64);
    let err = wasiPathFilestatGet(PREOPEN_DIRECTORY_DESCRIPTOR, 1, pathPtr, pathLen as i32, recAddr);
    if (err != 0) return -err;
    return ((recAddr + 16) as u8*)[0] as i32;
  }
}

// Size in bytes of `path`, or `-errno`.
export function pathSize(pathPtr: usize, pathLen: usize): i64 {
  unsafe {
    let recAddr = __stackAlloc(64);
    let err = wasiPathFilestatGet(PREOPEN_DIRECTORY_DESCRIPTOR, 1, pathPtr, pathLen as i32, recAddr);
    if (err != 0) return -(err as i64);
    return ((recAddr + 32) as i64*)[0];
  }
}

export function unlinkPath(pathPtr: usize, pathLen: usize): i32 {
  unsafe {
    return -wasiPathUnlinkFile(PREOPEN_DIRECTORY_DESCRIPTOR, pathPtr, pathLen as i32);
  }
}

export function makeDirectory(pathPtr: usize, pathLen: usize): i32 {
  unsafe {
    return -wasiPathCreateDirectory(PREOPEN_DIRECTORY_DESCRIPTOR, pathPtr, pathLen as i32);
  }
}

export function removeDirectory(pathPtr: usize, pathLen: usize): i32 {
  unsafe {
    return -wasiPathRemoveDirectory(PREOPEN_DIRECTORY_DESCRIPTOR, pathPtr, pathLen as i32);
  }
}

@external("wasi_snapshot_preview1", "fd_readdir")
@alloc(NoRetain)
declare function wasiFdReaddir(fd: i32, bufPtr: usize, bufLen: i32, cookie: i64, outUsed: usize): i32;

export function openDirectory(pathPtr: usize, pathLen: usize): i32 {
  return openPath(pathPtr, pathLen, OpenFlags.Read | OpenFlags.Directory);
}

// Reads WASI dirent records into `[bufPtr, bufPtr+bufLen)`. Returns bytes written or `-errno`.
export function readDirectoryRaw(descriptor: i32, bufPtr: usize, bufLen: usize, cookie: i64): i32 {
  unsafe {
    let countAddr = __stackAlloc(8);
    let err = wasiFdReaddir(descriptor, bufPtr, bufLen as i32, cookie, countAddr);
    if (err != 0) return -err;
    return (countAddr as i32*)[0];
  }
}

// Writes stat tuple `(kind: i64, size: i64, atimeNs: i64, mtimeNs: i64, ctimeNs: i64)` (40 bytes) to `outPtr`.
// Returns 0 on success or `-errno`.
export function pathStat(pathPtr: usize, pathLen: usize, followSymlinks: bool, outPtr: usize): i32 {
  let flags = 1 if followSymlinks else 0;
  unsafe {
    let recAddr = __stackAlloc(64);
    let err = wasiPathFilestatGet(PREOPEN_DIRECTORY_DESCRIPTOR, flags, pathPtr, pathLen as i32, recAddr);
    if (err != 0) return -err;
    let out = outPtr as i64*;
    out[0] = ((recAddr + 16) as u8*)[0] as i64;
    out[1] = ((recAddr + 32) as i64*)[0];
    out[2] = ((recAddr + 40) as i64*)[0];
    out[3] = ((recAddr + 48) as i64*)[0];
    out[4] = ((recAddr + 56) as i64*)[0];
  }
  return 0;
}

export function renamePath(oldPtr: usize, oldLen: usize, newPtr: usize, newLen: usize): i32 {
  unsafe {
    return -wasiPathRename(PREOPEN_DIRECTORY_DESCRIPTOR, oldPtr, oldLen as i32, PREOPEN_DIRECTORY_DESCRIPTOR, newPtr, newLen as i32);
  }
}

export function truncateDescriptor(descriptor: i32, size: i64): i32 {
  unsafe {
    return -wasiFdFilestatSetSize(descriptor, size);
  }
}

export function symlinkPath(targetPtr: usize, targetLen: usize, linkPtr: usize, linkLen: usize): i32 {
  unsafe {
    return -wasiPathSymlink(targetPtr, targetLen as i32, PREOPEN_DIRECTORY_DESCRIPTOR, linkPtr, linkLen as i32);
  }
}

export function readLinkPath(pathPtr: usize, pathLen: usize, outPtr: usize, maxLen: usize): i32 {
  unsafe {
    let countAddr = __stackAlloc(8);
    let err = wasiPathReadlink(PREOPEN_DIRECTORY_DESCRIPTOR, pathPtr, pathLen as i32, outPtr, maxLen as i32, countAddr);
    if (err != 0) return -err;
    return (countAddr as i32*)[0];
  }
}
