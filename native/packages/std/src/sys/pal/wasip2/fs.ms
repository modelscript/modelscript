// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI Preview 2 PAL capability: filesystem (`wasi:filesystem/types@0.2.0`).

import { PREOPEN_DIRECTORY_DESCRIPTOR, OpenFlags, SCRATCH_RECORD, openPath } from "@modelscript/std/sys/pal";

@external("wasi:filesystem/types@0.2.0", "[method]descriptor.stat-at")
declare function wasip2StatAt(dirFd: i32, pathFlags: i32, pathPtr: usize, pathLen: i32, outResult: usize): void;

@external("wasi:filesystem/types@0.2.0", "[method]descriptor.unlink-file-at")
declare function wasip2UnlinkFileAt(dirFd: i32, pathPtr: usize, pathLen: i32, outResult: usize): void;

@external("wasi:filesystem/types@0.2.0", "[method]descriptor.create-directory-at")
declare function wasip2CreateDirAt(dirFd: i32, pathPtr: usize, pathLen: i32, outResult: usize): void;

@external("wasi:filesystem/types@0.2.0", "[method]descriptor.remove-directory-at")
declare function wasip2RemoveDirAt(dirFd: i32, pathPtr: usize, pathLen: i32, outResult: usize): void;

@external("wasi:filesystem/types@0.2.0", "[method]descriptor.rename-at")
declare function wasip2RenameAt(dirFd: i32, oldPtr: usize, oldLen: i32, newDirFd: i32, newPtr: usize, newLen: i32, outResult: usize): void;

@external("wasi:filesystem/types@0.2.0", "[method]descriptor.set-size")
declare function wasip2SetSize(fd: i32, size: i64, outResult: usize): void;

@external("wasi:filesystem/types@0.2.0", "[method]descriptor.symlink-at")
declare function wasip2SymlinkAt(dirFd: i32, oldPtr: usize, oldLen: i32, newPtr: usize, newLen: i32, outResult: usize): void;

@external("wasi:filesystem/types@0.2.0", "[method]descriptor.readlink-at")
declare function wasip2ReadlinkAt(dirFd: i32, pathPtr: usize, pathLen: i32, outResult: usize): void;

@external("wasi:filesystem/types@0.2.0", "[method]descriptor.read-directory")
declare function wasip2ReadDirectory(dirFd: i32, outResult: usize): void;

@external("wasi:filesystem/types@0.2.0", "[method]directory-entry-stream.read-directory-entry")
declare function wasip2ReadDirectoryEntry(stream: i32, outResult: usize): void;

@external("wasi:filesystem/types@0.2.0", "[resource-drop]directory-entry-stream")
declare function wasip2DropDirStream(stream: i32): void;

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

const ERR_EIO: i32 = 29;
const ERR_ENOSYS: i32 = 52;

export function seekDescriptor(_descriptor: i32, _offset: i64, _whence: i32): i64 {
  return -(ERR_ENOSYS as i64);
}

export function pathKind(pathPtr: usize, pathLen: usize): i32 {
  unsafe {
    let rec = __stackAlloc(128);
    wasip2StatAt(PREOPEN_DIRECTORY_DESCRIPTOR, 1, pathPtr, pathLen as i32, rec);
    if ((rec as u8*)[0] != 0u8) return -ERR_EIO;
    let ty = ((rec + 8) as u8*)[0] as i32;
    if (ty == 3) return FileKind.Directory;
    if (ty == 6) return FileKind.Regular;
    if (ty == 7) return FileKind.Symlink;
    return 0;
  }
}

export function pathSize(pathPtr: usize, pathLen: usize): i64 {
  unsafe {
    let rec = __stackAlloc(128);
    wasip2StatAt(PREOPEN_DIRECTORY_DESCRIPTOR, 1, pathPtr, pathLen as i32, rec);
    if ((rec as u8*)[0] != 0u8) return -(ERR_EIO as i64);
    return ((rec + 24) as i64*)[0];
  }
}

export function pathStat(pathPtr: usize, pathLen: usize, followSymlinks: bool, outPtr: usize): i32 {
  let pf = 1 if followSymlinks else 0;
  unsafe {
    let rec = __stackAlloc(128);
    wasip2StatAt(PREOPEN_DIRECTORY_DESCRIPTOR, pf, pathPtr, pathLen as i32, rec);
    if ((rec as u8*)[0] != 0u8) return -ERR_EIO;
    let ty = ((rec + 8) as u8*)[0] as i32;
    let kind: i64 = (FileKind.Directory as i64) if ty == 3 else (
      (FileKind.Regular as i64) if ty == 6 else ((FileKind.Symlink as i64) if ty == 7 else (0 as i64))
    );
    let out = outPtr as i64*;
    out[0] = kind;
    out[1] = ((rec + 24) as i64*)[0];
    out[2] = 0 as i64;
    out[3] = 0 as i64;
    out[4] = 0 as i64;
  }
  return 0;
}

export function unlinkPath(pathPtr: usize, pathLen: usize): i32 {
  unsafe {
    wasip2UnlinkFileAt(PREOPEN_DIRECTORY_DESCRIPTOR, pathPtr, pathLen as i32, SCRATCH_RECORD);
    return -ERR_EIO if (SCRATCH_RECORD as u8*)[0] != 0u8 else 0;
  }
}

export function makeDirectory(pathPtr: usize, pathLen: usize): i32 {
  unsafe {
    wasip2CreateDirAt(PREOPEN_DIRECTORY_DESCRIPTOR, pathPtr, pathLen as i32, SCRATCH_RECORD);
    return -ERR_EIO if (SCRATCH_RECORD as u8*)[0] != 0u8 else 0;
  }
}

export function removeDirectory(pathPtr: usize, pathLen: usize): i32 {
  unsafe {
    wasip2RemoveDirAt(PREOPEN_DIRECTORY_DESCRIPTOR, pathPtr, pathLen as i32, SCRATCH_RECORD);
    return -ERR_EIO if (SCRATCH_RECORD as u8*)[0] != 0u8 else 0;
  }
}

export function openDirectory(pathPtr: usize, pathLen: usize): i32 {
  return openPath(pathPtr, pathLen, OpenFlags.Read | OpenFlags.Directory);
}

export function readDirectoryRaw(descriptor: i32, bufPtr: usize, bufLen: usize, cookie: i64): i32 {
  unsafe {
    let rec = __stackAlloc(32);
    wasip2ReadDirectory(descriptor, rec);
    if ((rec as u8*)[0] != 0u8) return -ERR_EIO;
    let stream = ((rec + 4) as i32*)[0];
    let outPos: usize = 0;
    let idx: i64 = 0 as i64;
    while (true) {
      wasip2ReadDirectoryEntry(stream, rec);
      if ((rec as u8*)[0] != 0u8) break;
      if (((rec + 4) as u8*)[0] == 0u8) break; // None (EOF)
      let ty = ((rec + 8) as u8*)[0] as i32;
      let namePtr = ((rec + 12) as u32*)[0] as usize;
      let nameLen = ((rec + 16) as u32*)[0] as usize;
      idx += 1 as i64;
      if (idx <= cookie) continue;
      let recSize: usize = (24 as usize) + nameLen;
      if (outPos + recSize > bufLen) break;
      let out = bufPtr + outPos;
      (out as i64*)[0] = idx;
      ((out + 8) as i64*)[0] = 0 as i64;
      ((out + 16) as u32*)[0] = nameLen as u32;
      let kind: u8 = (FileKind.Directory as u8) if ty == 3 else ((FileKind.Regular as u8) if ty == 6 else (0u8));
      ((out + 20) as u8*)[0] = kind;
      ((out + 21) as u8*)[0] = 0u8;
      ((out + 22) as u8*)[0] = 0u8;
      ((out + 23) as u8*)[0] = 0u8;
      if (nameLen > 0 && namePtr != 0) {
        let src = namePtr as u8*;
        let dst = (out + 24) as u8*;
        for (let i: usize = 0; i < nameLen; i += 1) dst[i] = src[i];
      }
      outPos += recSize;
    }
    wasip2DropDirStream(stream);
    return outPos as i32;
  }
}

export function renamePath(oldPtr: usize, oldLen: usize, newPtr: usize, newLen: usize): i32 {
  unsafe {
    wasip2RenameAt(PREOPEN_DIRECTORY_DESCRIPTOR, oldPtr, oldLen as i32, PREOPEN_DIRECTORY_DESCRIPTOR, newPtr, newLen as i32, SCRATCH_RECORD);
    return -ERR_EIO if (SCRATCH_RECORD as u8*)[0] != 0u8 else 0;
  }
}

export function truncateDescriptor(descriptor: i32, size: i64): i32 {
  unsafe {
    wasip2SetSize(descriptor, size, SCRATCH_RECORD);
    return -ERR_EIO if (SCRATCH_RECORD as u8*)[0] != 0u8 else 0;
  }
}

export function symlinkPath(targetPtr: usize, targetLen: usize, linkPtr: usize, linkLen: usize): i32 {
  unsafe {
    wasip2SymlinkAt(PREOPEN_DIRECTORY_DESCRIPTOR, targetPtr, targetLen as i32, linkPtr, linkLen as i32, SCRATCH_RECORD);
    return -ERR_EIO if (SCRATCH_RECORD as u8*)[0] != 0u8 else 0;
  }
}

export function readLinkPath(pathPtr: usize, pathLen: usize, outPtr: usize, maxLen: usize): i32 {
  unsafe {
    wasip2ReadlinkAt(PREOPEN_DIRECTORY_DESCRIPTOR, pathPtr, pathLen as i32, SCRATCH_RECORD);
    if ((SCRATCH_RECORD as u8*)[0] != 0u8) return -ERR_EIO;
    let srcPtr = ((SCRATCH_RECORD + 4) as u32*)[0] as usize;
    let srcLen = ((SCRATCH_RECORD + 8) as u32*)[0] as usize;
    let n = srcLen if srcLen < maxLen else maxLen;
    let src = srcPtr as u8*;
    let dst = outPtr as u8*;
    for (let i: usize = 0; i < n; i += 1) dst[i] = src[i];
    return n as i32;
  }
}
