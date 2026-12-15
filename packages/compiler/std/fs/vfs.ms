// SPDX-License-Identifier: AGPL-3.0-or-later
// Virtual File System (16-FD table) with FAT32 file I/O and POSIX-style pipes.
import { stdAlloc } from "../alloc/arena";
import { fat32ReadFile, fat32WriteFile } from "./fat32";

export const VFS_FD_FREE: i32 = 0;
export const VFS_FD_FILE_RD: i32 = 1;
export const VFS_FD_FILE_WR: i32 = 2;
export const VFS_FD_PIPE_RD: i32 = 3;
export const VFS_FD_PIPE_WR: i32 = 4;

export const VFS_O_RDONLY: i32 = 0;
export const VFS_O_WRONLY: i32 = 1;

const VFS_MAX_FDS: i32 = 16;
const VFS_FILE_BUF_CAP: i32 = 512;
const VFS_PIPE_BUF_CAP: i32 = 512;

export struct VfsFd {
  kind: i32;
  pos: i32;
  len: i32;
  cap: i32;
  dirty: i32;
  bufPtr: usize;
  pipePtr: usize;
  nameBuf: usize;
}

export struct VfsPipe {
  bufPtr: usize;
  readPos: i32;
  writePos: i32;
  count: i32;
  cap: i32;
  readers: i32;
  writers: i32;
}

export struct VfsState {
  fatFs: usize;
  scratchBuf: usize;
  fdsPtr: usize;
}

function getFd(v: VfsState, fd: i32): VfsFd {
  let ptr: usize = v.fdsPtr + ((fd as usize) * sizeof(VfsFd));
  return changetype<VfsFd>(ptr);
}

function findFreeFd(v: VfsState, startFd: i32): i32 {
  for (let i: i32 = startFd; i < VFS_MAX_FDS; i++) {
    let f: VfsFd = getFd(v, i);
    if (f.kind == VFS_FD_FREE) {
      return i;
    }
  }
  return -1;
}

export function vfsInit(vfsPtr: usize, fatFs: usize, scratchBuf: usize): void {
  if (vfsPtr == 0) {
    return;
  }
  let v: VfsState = changetype<VfsState>(vfsPtr);
  v.fatFs = fatFs;
  v.scratchBuf = scratchBuf;
  v.fdsPtr = stdAlloc((VFS_MAX_FDS as usize) * sizeof(VfsFd));
  let nameBufs: usize = stdAlloc((VFS_MAX_FDS * 16) as usize);

  for (let i: i32 = 0; i < VFS_MAX_FDS; i++) {
    let f: VfsFd = getFd(v, i);
    f.kind = VFS_FD_FREE;
    f.pos = 0;
    f.len = 0;
    f.cap = 0;
    f.dirty = 0;
    f.bufPtr = 0;
    f.pipePtr = 0;
    f.nameBuf = nameBufs + ((i * 16) as usize);
  }
}

export function vfsOpen(vfsPtr: usize, name11: usize, flags: i32): i32 {
  if (vfsPtr == 0 || name11 == 0) {
    return -1;
  }
  let v: VfsState = changetype<VfsState>(vfsPtr);
  if (v.fatFs == 0 || v.fdsPtr == 0) {
    return -1;
  }

  let fd: i32 = findFreeFd(v, 3);
  if (fd < 3) {
    return -1;
  }
  let f: VfsFd = getFd(v, fd);
  if (f.bufPtr == 0) {
    if (v.scratchBuf != 0) {
      f.bufPtr = v.scratchBuf + (((fd - 3) * VFS_FILE_BUF_CAP) as usize);
    } else {
      f.bufPtr = stdAlloc(VFS_FILE_BUF_CAP);
    }
    f.cap = VFS_FILE_BUF_CAP;
  }

  if (flags == VFS_O_RDONLY) {
    let n: i32 = fat32ReadFile(v.fatFs, name11, f.bufPtr, f.cap);
    if (n < 0) {
      return -1;
    }
    f.kind = VFS_FD_FILE_RD;
    f.pos = 0;
    f.len = n;
    f.dirty = 0;
    f.pipePtr = 0;
    return fd;
  }

  if (flags == VFS_O_WRONLY) {
    for (let i: i32 = 0; i < 11; i++) {
      store<u8>(f.nameBuf + (i as usize), load<u8>(name11 + (i as usize)));
    }
    for (let i: i32 = 0; i < f.cap; i++) {
      store<u8>(f.bufPtr + (i as usize), 0 as u8);
    }
    f.kind = VFS_FD_FILE_WR;
    f.pos = 0;
    f.len = 0;
    f.dirty = 1;
    f.pipePtr = 0;
    return fd;
  }

  return -1;
}

export function vfsPipe(vfsPtr: usize, outFdsPtr: usize): i32 {
  if (vfsPtr == 0 || outFdsPtr == 0) {
    return -1;
  }
  let v: VfsState = changetype<VfsState>(vfsPtr);
  if (v.fdsPtr == 0) {
    return -1;
  }

  let rfd: i32 = findFreeFd(v, 3);
  if (rfd < 3) {
    return -1;
  }
  let wfd: i32 = findFreeFd(v, rfd + 1);
  if (wfd < 3) {
    return -1;
  }

  let pipePtr: usize = stdAlloc(sizeof(VfsPipe));
  let pBuf: usize = stdAlloc(VFS_PIPE_BUF_CAP);
  let p: VfsPipe = changetype<VfsPipe>(pipePtr);
  p.bufPtr = pBuf;
  p.readPos = 0;
  p.writePos = 0;
  p.count = 0;
  p.cap = VFS_PIPE_BUF_CAP;
  p.readers = 1;
  p.writers = 1;

  let rf: VfsFd = getFd(v, rfd);
  rf.kind = VFS_FD_PIPE_RD;
  rf.pos = 0;
  rf.len = 0;
  rf.dirty = 0;
  rf.pipePtr = pipePtr;

  let wf: VfsFd = getFd(v, wfd);
  wf.kind = VFS_FD_PIPE_WR;
  wf.pos = 0;
  wf.len = 0;
  wf.dirty = 0;
  wf.pipePtr = pipePtr;

  store<i32>(outFdsPtr + 0, rfd);
  store<i32>(outFdsPtr + 4, wfd);
  return 0;
}

export function vfsRead(vfsPtr: usize, fd: i32, buf: usize, len: i32): i32 {
  if (vfsPtr == 0 || fd < 3 || fd >= VFS_MAX_FDS || len < 0 || (len > 0 && buf == 0)) {
    return -1;
  }
  if (len == 0) {
    return 0;
  }
  let v: VfsState = changetype<VfsState>(vfsPtr);
  if (v.fdsPtr == 0) {
    return -1;
  }
  let f: VfsFd = getFd(v, fd);

  if (f.kind == VFS_FD_FILE_RD) {
    let avail: i32 = f.len - f.pos;
    if (avail <= 0) {
      return 0;
    }
    let n: i32 = len < avail ? len : avail;
    for (let i: i32 = 0; i < n; i++) {
      store<u8>(buf + (i as usize), load<u8>(f.bufPtr + ((f.pos + i) as usize)));
    }
    f.pos += n;
    return n;
  }

  if (f.kind == VFS_FD_PIPE_RD && f.pipePtr != 0) {
    let p: VfsPipe = changetype<VfsPipe>(f.pipePtr);
    if (p.count <= 0) {
      return 0;
    }
    let n: i32 = len < p.count ? len : p.count;
    for (let i: i32 = 0; i < n; i++) {
      store<u8>(buf + (i as usize), load<u8>(p.bufPtr + (p.readPos as usize)));
      p.readPos = (p.readPos + 1) % p.cap;
      p.count -= 1;
    }
    return n;
  }

  return -1;
}

export function vfsWrite(vfsPtr: usize, fd: i32, buf: usize, len: i32): i32 {
  if (vfsPtr == 0 || fd < 3 || fd >= VFS_MAX_FDS || len < 0 || (len > 0 && buf == 0)) {
    return -1;
  }
  if (len == 0) {
    return 0;
  }
  let v: VfsState = changetype<VfsState>(vfsPtr);
  if (v.fdsPtr == 0) {
    return -1;
  }
  let f: VfsFd = getFd(v, fd);

  if (f.kind == VFS_FD_FILE_WR) {
    let space: i32 = f.cap - f.pos;
    if (space <= 0) {
      return -1;
    }
    let n: i32 = len < space ? len : space;
    for (let i: i32 = 0; i < n; i++) {
      store<u8>(f.bufPtr + ((f.pos + i) as usize), load<u8>(buf + (i as usize)));
    }
    f.pos += n;
    if (f.pos > f.len) {
      f.len = f.pos;
    }
    let wr: i32 = fat32WriteFile(v.fatFs, f.nameBuf, f.bufPtr, f.len);
    if (wr < 0) {
      f.dirty = 1;
      return -1;
    }
    f.dirty = 0;
    return n;
  }

  if (f.kind == VFS_FD_PIPE_WR && f.pipePtr != 0) {
    let p: VfsPipe = changetype<VfsPipe>(f.pipePtr);
    let space: i32 = p.cap - p.count;
    if (space <= 0) {
      return 0;
    }
    let n: i32 = len < space ? len : space;
    for (let i: i32 = 0; i < n; i++) {
      store<u8>(p.bufPtr + (p.writePos as usize), load<u8>(buf + (i as usize)));
      p.writePos = (p.writePos + 1) % p.cap;
      p.count += 1;
    }
    return n;
  }

  return -1;
}

export function vfsClose(vfsPtr: usize, fd: i32): i32 {
  if (vfsPtr == 0 || fd < 3 || fd >= VFS_MAX_FDS) {
    return -1;
  }
  let v: VfsState = changetype<VfsState>(vfsPtr);
  if (v.fdsPtr == 0) {
    return -1;
  }
  let f: VfsFd = getFd(v, fd);
  if (f.kind == VFS_FD_FREE) {
    return -1;
  }

  if (f.kind == VFS_FD_FILE_WR && f.dirty != 0) {
    if (fat32WriteFile(v.fatFs, f.nameBuf, f.bufPtr, f.len) < 0) {
      return -1;
    }
    f.dirty = 0;
  }

  if (f.kind == VFS_FD_PIPE_RD && f.pipePtr != 0) {
    let p: VfsPipe = changetype<VfsPipe>(f.pipePtr);
    if (p.readers > 0) {
      p.readers -= 1;
    }
  } else if (f.kind == VFS_FD_PIPE_WR && f.pipePtr != 0) {
    let p: VfsPipe = changetype<VfsPipe>(f.pipePtr);
    if (p.writers > 0) {
      p.writers -= 1;
    }
  }

  f.kind = VFS_FD_FREE;
  f.pos = 0;
  f.len = 0;
  f.pipePtr = 0;
  f.dirty = 0;
  return 0;
}
