// SPDX-License-Identifier: AGPL-3.0-or-later
// Reusable Linux x86-64 Kernel Syscall Subsystem:
//   - Per-process 16-FD table with VFS refcounting across fork()
//   - Demand-paging #PF handler (`linuxPageFaultIsr`) for lazy mmap/brk
//   - mmap, brk, fork, execve, wait4, uname, arch_prctl, writev, openat, fstat, ioctl, clock_gettime, getrandom
import { stdAlloc } from "../../alloc/arena";
import { OS_TARGET_KERNEL64, osWriteConsole } from "../../os/os";
import { pmmAllocPage, vmmCloneKernelPml4, vmmCloneUserSpaceCow, vmmFreeUserSpace, vmmHandleCowFault, vmmMapPage4k } from "../mp/vmm";
import { buildInitialTrapFrame, elf64BuildLinuxStack, elf64LoadSegments } from "../mp/elf_loader";
import { IA32_KERNEL_GS_BASE } from "../rtos/x86_smp";
import { virtioBlkReadSector } from "../drv/virtio_blk";
import { Fat32Fs, fat32ReadFile } from "../../fs/fat32";
import { vfsClose, vfsOpen, vfsPipe, vfsRead, vfsWrite, VfsFd, VfsState } from "../../fs/vfs";
import { MAX_PROCS, Process, SchedState, schedExitProc, schedInit, schedReapChild, schedSpawn } from "../rtos/sched";
import { ARCH_SET_FS, linuxWriteUtsname } from "./linux_abi";

const IA32_FS_BASE: i32 = 0xC0000100;
const PROC_MAX_FDS: i32 = 16;
const PFD_NONE: i32 = 0;
const PFD_TTY_IN: i32 = 1;
const PFD_TTY_OUT: i32 = 2;
const PFD_VFS: i32 = 3;
const PFD_DIR: i32 = 4;

export struct LinuxKernelCtx {
  kPml4: usize;
  schedPtr: usize;
  vfsPtr: usize;
  fatFs: usize;
  cpu0PerCpu: usize;
  syscallStackTop: usize;
  userFrame: usize;
  parentFrame: usize;
  childFrame: usize;
  activePid: i32;
  inForkChild: i32;
  mainExitVal: i64;
  procFdKinds: usize;   // MAX_PROCS * PROC_MAX_FDS * 4
  procFdTargets: usize; // MAX_PROCS * PROC_MAX_FDS * 4
  vfsRefCounts: usize;  // 16 * 4
  mmapNextVa: usize;
  pfMappedCount: i32;
}

let gLkCtx: usize = 0;

function initProcStdFds(c: LinuxKernelCtx, pid: i32): void {
  let base: i32 = pid * PROC_MAX_FDS;
  for (let i: i32 = 0; i < PROC_MAX_FDS; i++) {
    store<i32>(c.procFdKinds + (((base + i) * 4) as usize), PFD_NONE);
    store<i32>(c.procFdTargets + (((base + i) * 4) as usize), -1);
  }
  store<i32>(c.procFdKinds + (((base + 0) * 4) as usize), PFD_TTY_IN);
  store<i32>(c.procFdKinds + (((base + 1) * 4) as usize), PFD_TTY_OUT);
  store<i32>(c.procFdKinds + (((base + 2) * 4) as usize), PFD_TTY_OUT);
}

function cloneProcFds(c: LinuxKernelCtx, srcPid: i32, dstPid: i32): void {
  let sBase: i32 = srcPid * PROC_MAX_FDS;
  let dBase: i32 = dstPid * PROC_MAX_FDS;
  for (let i: i32 = 0; i < PROC_MAX_FDS; i++) {
    let kind: i32 = load<i32>(c.procFdKinds + (((sBase + i) * 4) as usize));
    let tgt: i32 = load<i32>(c.procFdTargets + (((sBase + i) * 4) as usize));
    store<i32>(c.procFdKinds + (((dBase + i) * 4) as usize), kind);
    store<i32>(c.procFdTargets + (((dBase + i) * 4) as usize), tgt);
    if (kind == PFD_VFS && tgt >= 0 && tgt < 16) {
      let rc: i32 = load<i32>(c.vfsRefCounts + ((tgt * 4) as usize));
      store<i32>(c.vfsRefCounts + ((tgt * 4) as usize), rc + 1);
    }
  }
}

function allocProcFd(c: LinuxKernelCtx, pid: i32): i32 {
  let base: i32 = pid * PROC_MAX_FDS;
  for (let i: i32 = 3; i < PROC_MAX_FDS; i++) {
    if (load<i32>(c.procFdKinds + (((base + i) * 4) as usize)) == PFD_NONE) return i;
  }
  return -1;
}

export function linuxKernelInit(
  bootStatePtr: usize,
  vfsPtr: usize,
  kPml4: usize,
  cpu0PerCpu: usize,
  syscallStackTop: usize
): usize {
  let ctxPtr: usize = stdAlloc(sizeof(LinuxKernelCtx));
  let c: LinuxKernelCtx = changetype<LinuxKernelCtx>(ctxPtr);
  c.kPml4 = kPml4;
  c.schedPtr = schedInit();
  c.vfsPtr = vfsPtr;
  c.fatFs = vfsPtr != 0 ? changetype<VfsState>(vfsPtr).fatFs : 0;
  c.cpu0PerCpu = cpu0PerCpu;
  c.syscallStackTop = syscallStackTop;
  c.userFrame = 0;
  c.parentFrame = 0;
  c.childFrame = 0;
  c.activePid = 1;
  c.inForkChild = 0;
  c.mainExitVal = -1 as i64;
  c.procFdKinds = stdAlloc(MAX_PROCS * PROC_MAX_FDS * 4);
  c.procFdTargets = stdAlloc(MAX_PROCS * PROC_MAX_FDS * 4);
  c.vfsRefCounts = stdAlloc(16 * 4);
  for (let i: i32 = 0; i < 16; i++) store<i32>(c.vfsRefCounts + ((i * 4) as usize), 0);
  c.mmapNextVa = 0x04000000 as usize;
  c.pfMappedCount = 0;
  gLkCtx = ctxPtr;
  return ctxPtr;
}

export function linuxCtx(): LinuxKernelCtx {
  return changetype<LinuxKernelCtx>(gLkCtx);
}

function getProc(c: LinuxKernelCtx, pid: i32): Process {
  let st: SchedState = changetype<SchedState>(c.schedPtr);
  return changetype<Process>(st.procsPtr + ((pid * sizeof(Process)) as usize));
}

@interrupt
export fn linuxDropToUserIsr(frame: usize): usize {
  let c: LinuxKernelCtx = linuxCtx();
  c.parentFrame = frame;
  if (c.inForkChild != 0) return c.childFrame;
  return c.userFrame;
}

@interrupt
export fn linuxExitUserIsr(frame: usize): usize {
  return linuxCtx().parentFrame;
}

export fn linuxPageFaultIsr(): void {
  let faultVa: usize = readCr2() as usize;
  let c: LinuxKernelCtx = linuxCtx();
  let p: Process = getProc(c, c.activePid);
  if (vmmHandleCowFault(p.pml4Phys, faultVa) == 1) {
    c.pfMappedCount += 1;
    return;
  }
  // Demand-page anonymous mmap/brk region (0x01800000 .. 0x20000000)
  if (faultVa >= (0x01800000 as usize) && faultVa < (0x20000000 as usize)) {
    let pageVa: usize = faultVa & ~(4095 as usize);
    let phys: usize = pmmAllocPage();
    if (phys != 0) {
      vmmMapPage4k(p.pml4Phys, pageVa, phys, 0x07 as i64);
      c.pfMappedCount += 1;
      return;
    }
  }
  cli();
  hlt();
}

function toUpperAscii(ch: i32): i32 {
  if (ch >= 97 && ch <= 122) return ch - 32;
  return ch;
}

function normalizeName83(pathPtr: usize, out11: usize): void {
  for (let i: i32 = 0; i < 11; i++) store<u8>(out11 + (i as usize), 32 as u8);
  let p: usize = pathPtr;
  if (load<u8>(p) == (47 as u8)) p += 1;
  let len: i32 = 0;
  while (load<u8>(p + (len as usize)) != (0 as u8) && len < 64) len += 1;
  if (len == 11) {
    let hasDot: bool = false;
    for (let i: i32 = 0; i < 11; i++) {
      if (load<u8>(p + (i as usize)) == (46 as u8)) hasDot = true;
    }
    if (!hasDot) {
      for (let i: i32 = 0; i < 11; i++) {
        store<u8>(out11 + (i as usize), toUpperAscii(load<u8>(p + (i as usize)) as i32) as u8);
      }
      return;
    }
  }
  let nameIdx: i32 = 0;
  let extIdx: i32 = 8;
  let inExt: bool = false;
  for (let i: i32 = 0; i < len; i++) {
    let ch: i32 = load<u8>(p + (i as usize)) as i32;
    if (ch == 46) { inExt = true; continue; }
    if (!inExt) {
      if (nameIdx < 8) { store<u8>(out11 + (nameIdx as usize), toUpperAscii(ch) as u8); nameIdx += 1; }
    } else {
      if (extIdx < 11) { store<u8>(out11 + (extIdx as usize), toUpperAscii(ch) as u8); extIdx += 1; }
    }
  }
}

export function linuxSysRead(fd: i64, buf: i64, count: i64): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  let f: i32 = fd as i32;
  if (f < 0 || f >= PROC_MAX_FDS) return -9 as i64;
  let idx: i32 = c.activePid * PROC_MAX_FDS + f;
  let kind: i32 = load<i32>(c.procFdKinds + ((idx * 4) as usize));
  if (kind == PFD_TTY_IN) {
    while (((inb(0x3FD) as i32) & 0x01) == 0) ioBarrier();
    store<u8>(buf as usize, inb(0x3F8));
    return 1 as i64;
  }
  if (kind == PFD_VFS) {
    let vfd: i32 = load<i32>(c.procFdTargets + ((idx * 4) as usize));
    return vfsRead(c.vfsPtr, vfd, buf as usize, count as i32) as i64;
  }
  return -9 as i64;
}

export function linuxSysWrite(fd: i64, buf: i64, count: i64): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  let f: i32 = fd as i32;
  if (f < 0 || f >= PROC_MAX_FDS) return -9 as i64;
  let idx: i32 = c.activePid * PROC_MAX_FDS + f;
  let kind: i32 = load<i32>(c.procFdKinds + ((idx * 4) as usize));
  if (kind == PFD_TTY_OUT) {
    return osWriteConsole(OS_TARGET_KERNEL64, buf as usize, count as i32) as i64;
  }
  if (kind == PFD_VFS) {
    let vfd: i32 = load<i32>(c.procFdTargets + ((idx * 4) as usize));
    return vfsWrite(c.vfsPtr, vfd, buf as usize, count as i32) as i64;
  }
  return -9 as i64;
}

export function linuxSysWritev(fd: i64, iovPtr: i64, iovcnt: i64): i64 {
  let cnt: i32 = iovcnt as i32;
  if (iovPtr == (0 as i64) || cnt < 0) return -22 as i64;
  let total: i64 = 0;
  for (let i: i32 = 0; i < cnt; i++) {
    let ent: usize = (iovPtr as usize) + ((i * 16) as usize);
    let base: i64 = load<i64>(ent + 0);
    let len: i64 = load<i64>(ent + 8);
    if (len > (0 as i64) && base != (0 as i64)) {
      let w: i64 = linuxSysWrite(fd, base, len);
      if (w < (0 as i64)) return w;
      total += w;
    }
  }
  return total;
}

export function linuxSysOpen(pathPtr: i64, flags: i64): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  if (pathPtr == (0 as i64)) return -14 as i64;
  let fd: i32 = allocProcFd(c, c.activePid);
  if (fd < 0) return -24 as i64;
  let pp: usize = pathPtr as usize;
  let b0: u8 = load<u8>(pp);
  let b1: u8 = load<u8>(pp + 1);
  if ((b0 == (47 as u8) && b1 == (0 as u8)) || (b0 == (46 as u8) && b1 == (0 as u8))) {
    let idxDir: i32 = c.activePid * PROC_MAX_FDS + fd;
    store<i32>(c.procFdKinds + ((idxDir * 4) as usize), PFD_DIR);
    store<i32>(c.procFdTargets + ((idxDir * 4) as usize), 0);
    return fd as i64;
  }
  let name11: usize = stdAlloc(16);
  normalizeName83(pathPtr as usize, name11);
  let vfd: i32 = vfsOpen(c.vfsPtr, name11, (flags as i32) & 3);
  if (vfd < 0) return -2 as i64; // -ENOENT
  let idx: i32 = c.activePid * PROC_MAX_FDS + fd;
  store<i32>(c.procFdKinds + ((idx * 4) as usize), PFD_VFS);
  store<i32>(c.procFdTargets + ((idx * 4) as usize), vfd);
  store<i32>(c.vfsRefCounts + ((vfd * 4) as usize), 1);
  return fd as i64;
}

export function linuxSysOpenat(dirfd: i64, pathPtr: i64, flags: i64): i64 {
  return linuxSysOpen(pathPtr, flags);
}

export function linuxSysClose(fd: i64): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  let f: i32 = fd as i32;
  if (f < 0 || f >= PROC_MAX_FDS) return -9 as i64;
  let idx: i32 = c.activePid * PROC_MAX_FDS + f;
  let kind: i32 = load<i32>(c.procFdKinds + ((idx * 4) as usize));
  let tgt: i32 = load<i32>(c.procFdTargets + ((idx * 4) as usize));
  store<i32>(c.procFdKinds + ((idx * 4) as usize), PFD_NONE);
  store<i32>(c.procFdTargets + ((idx * 4) as usize), -1);
  if (kind == PFD_VFS && tgt >= 0 && tgt < 16) {
    let rc: i32 = load<i32>(c.vfsRefCounts + ((tgt * 4) as usize)) - 1;
    store<i32>(c.vfsRefCounts + ((tgt * 4) as usize), rc > 0 ? rc : 0);
    if (rc <= 0) vfsClose(c.vfsPtr, tgt);
  }
  return 0 as i64;
}

export function linuxSysLseek(fd: i64, offset: i64, whence: i64): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  let f: i32 = fd as i32;
  if (f < 0 || f >= PROC_MAX_FDS) return -9 as i64;
  let idx: i32 = c.activePid * PROC_MAX_FDS + f;
  if (load<i32>(c.procFdKinds + ((idx * 4) as usize)) != PFD_VFS) return -29 as i64;
  let vfd: i32 = load<i32>(c.procFdTargets + ((idx * 4) as usize));
  let vs: VfsState = changetype<VfsState>(c.vfsPtr);
  let vf: VfsFd = changetype<VfsFd>(vs.fdsPtr + ((vfd as usize) * sizeof(VfsFd)));
  let newPos: i32 = vf.pos;
  if (whence == (0 as i64)) newPos = offset as i32;
  else if (whence == (1 as i64)) newPos = vf.pos + (offset as i32);
  else if (whence == (2 as i64)) newPos = vf.len + (offset as i32);
  if (newPos < 0) return -22 as i64;
  vf.pos = newPos;
  return newPos as i64;
}

export function linuxSysFstat(fd: i64, statBuf: i64): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  let f: i32 = fd as i32;
  if (f < 0 || f >= PROC_MAX_FDS || statBuf == (0 as i64)) return -9 as i64;
  let sb: usize = statBuf as usize;
  for (let i: i32 = 0; i < 144; i++) store<u8>(sb + (i as usize), 0 as u8);
  let idx: i32 = c.activePid * PROC_MAX_FDS + f;
  let kind: i32 = load<i32>(c.procFdKinds + ((idx * 4) as usize));
  if (kind == PFD_NONE) return -9 as i64;
  if (kind == PFD_TTY_IN || kind == PFD_TTY_OUT) {
    store<i32>(sb + 24, 0x2190); // S_IFCHR | 0620
    store<i64>(sb + 56, 4096 as i64); // st_blksize
    return 0 as i64;
  }
  let vfd: i32 = load<i32>(c.procFdTargets + ((idx * 4) as usize));
  let vs: VfsState = changetype<VfsState>(c.vfsPtr);
  let vf: VfsFd = changetype<VfsFd>(vs.fdsPtr + ((vfd as usize) * sizeof(VfsFd)));
  store<i32>(sb + 24, 0x81A4); // S_IFREG | 0644
  store<i64>(sb + 48, vf.len as i64); // st_size
  store<i64>(sb + 56, 4096 as i64); // st_blksize
  return 0 as i64;
}

export function linuxSysIoctl(fd: i64, req: i64, arg: i64): i64 {
  if (req == (0x5401 as i64)) return 0 as i64; // TCGETS
  if (req == (0x5413 as i64) && arg != (0 as i64)) {
    // TIOCGWINSZ: rows=24, cols=80
    let p: usize = arg as usize;
    store<u8>(p + 0, 24 as u8); store<u8>(p + 1, 0 as u8);
    store<u8>(p + 2, 80 as u8); store<u8>(p + 3, 0 as u8);
    store<i32>(p + 4, 0);
    return 0 as i64;
  }
  return -25 as i64; // -ENOTTY
}

export function linuxSysMmap(addr: i64, len: i64, prot: i64, flags: i64): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  let p: Process = getProc(c, c.activePid);
  if (addr != (0 as i64) && ((flags as i32) & 0x4000) != 0) {
    // MAP_NORESERVE reservation: map first 256KB eagerly, rest demand-paged via #PF
    let baseVa: usize = (addr as usize) & ~(4095 as usize);
    for (let off: usize = 0; off < (0x40000 as usize); off += (4096 as usize)) {
      let phys: usize = pmmAllocPage();
      if (phys == 0) return -12 as i64;
      vmmMapPage4k(p.pml4Phys, baseVa + off, phys, 0x07 as i64);
    }
    return baseVa as i64;
  }
  // Lazy anonymous mmap: reserve virtual range and let #PF (vector 14) map pages on demand!
  let base: usize = addr != (0 as i64) ? ((addr as usize) & ~(4095 as usize)) : c.mmapNextVa;
  if (addr == (0 as i64)) {
    let alignedLen: usize = (((len as usize) + (4095 as usize)) & ~(4095 as usize));
    if (alignedLen < (4096 as usize)) alignedLen = 4096 as usize;
    c.mmapNextVa = base + alignedLen;
  }
  return base as i64;
}

export function linuxSysMunmap(addr: i64, len: i64): i64 {
  return 0 as i64;
}

export function linuxSysBrk(newBrk: i64): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  let p: Process = getProc(c, c.activePid);
  let nb: usize = newBrk as usize;
  if (nb == 0 || nb <= p.brkEnd) return p.brkEnd as i64;
  let oldPage: usize = (p.brkEnd + (4095 as usize)) & ~(4095 as usize);
  let newPage: usize = (nb + (4095 as usize)) & ~(4095 as usize);
  let cur: usize = oldPage;
  while (cur < newPage) {
    let phys: usize = pmmAllocPage();
    if (phys == 0) return p.brkEnd as i64;
    vmmMapPage4k(p.pml4Phys, cur, phys, 0x07 as i64);
    cur += 4096 as usize;
  }
  p.brkEnd = nb;
  return p.brkEnd as i64;
}

export function linuxSysPipe(fdsPtr: i64): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  if (fdsPtr == (0 as i64)) return -14 as i64;
  let tmp: usize = stdAlloc(8);
  if (vfsPipe(c.vfsPtr, tmp) != 0) return -24 as i64;
  let v0: i32 = load<i32>(tmp + 0);
  let v1: i32 = load<i32>(tmp + 4);
  let fd0: i32 = allocProcFd(c, c.activePid);
  if (fd0 < 0) return -24 as i64;
  let i0: i32 = c.activePid * PROC_MAX_FDS + fd0;
  store<i32>(c.procFdKinds + ((i0 * 4) as usize), PFD_VFS);
  store<i32>(c.procFdTargets + ((i0 * 4) as usize), v0);
  store<i32>(c.vfsRefCounts + ((v0 * 4) as usize), 1);

  let fd1: i32 = allocProcFd(c, c.activePid);
  if (fd1 < 0) {
    store<i32>(c.procFdKinds + ((i0 * 4) as usize), PFD_NONE);
    return -24 as i64;
  }
  let i1: i32 = c.activePid * PROC_MAX_FDS + fd1;
  store<i32>(c.procFdKinds + ((i1 * 4) as usize), PFD_VFS);
  store<i32>(c.procFdTargets + ((i1 * 4) as usize), v1);
  store<i32>(c.vfsRefCounts + ((v1 * 4) as usize), 1);

  store<i32>((fdsPtr as usize) + 0, fd0);
  store<i32>((fdsPtr as usize) + 4, fd1);
  return 0 as i64;
}

export function linuxSysPipe2(fdsPtr: i64, flags: i64): i64 {
  return linuxSysPipe(fdsPtr);
}

export function linuxSysDup2(oldFd: i64, newFd: i64): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  let of: i32 = oldFd as i32;
  let nf: i32 = newFd as i32;
  if (of < 0 || of >= PROC_MAX_FDS || nf < 0 || nf >= PROC_MAX_FDS) return -9 as i64;
  if (of == nf) return nf as i64;
  linuxSysClose(newFd);
  let sIdx: i32 = c.activePid * PROC_MAX_FDS + of;
  let dIdx: i32 = c.activePid * PROC_MAX_FDS + nf;
  let kind: i32 = load<i32>(c.procFdKinds + ((sIdx * 4) as usize));
  let tgt: i32 = load<i32>(c.procFdTargets + ((sIdx * 4) as usize));
  store<i32>(c.procFdKinds + ((dIdx * 4) as usize), kind);
  store<i32>(c.procFdTargets + ((dIdx * 4) as usize), tgt);
  if (kind == PFD_VFS && tgt >= 0 && tgt < 16) {
    let rc: i32 = load<i32>(c.vfsRefCounts + ((tgt * 4) as usize));
    store<i32>(c.vfsRefCounts + ((tgt * 4) as usize), rc + 1);
  }
  return nf as i64;
}

export function linuxSysGetpid(): i64 {
  return linuxCtx().activePid as i64;
}

export function linuxSysGetppid(): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  return getProc(c, c.activePid).parentPid as i64;
}

export function linuxSysGetcwd(buf: i64, size: i64): i64 {
  if (buf == (0 as i64) || size < (2 as i64)) return -22 as i64;
  store<u8>(buf as usize, 47 as u8);
  store<u8>((buf as usize) + 1, 0 as u8);
  return buf;
}

export function linuxSysChdir(path: i64): i64 {
  return 0 as i64;
}

export function linuxSysClockGettime(clkId: i64, tp: i64): i64 {
  if (tp == (0 as i64)) return -14 as i64;
  let tsc: i64 = rdtsc();
  store<i64>(tp as usize, tsc / (1000000000 as i64));
  store<i64>((tp as usize) + 8, tsc % (1000000000 as i64));
  return 0 as i64;
}

export function linuxSysGetrandom(buf: i64, len: i64, flags: i64): i64 {
  if (buf == (0 as i64) || len < (0 as i64)) return -14 as i64;
  let n: i32 = len as i32;
  let s: i64 = rdtsc() ^ (0x9E3779B97F4A7C15 as i64);
  for (let i: i32 = 0; i < n; i++) {
    s = s * (6364136223846793005 as i64) + (1 as i64);
    store<u8>((buf as usize) + (i as usize), ((s >> 32) & 0xFF) as u8);
  }
  return len;
}

export function linuxSysRtSigaction(sig: i64, act: i64, oldact: i64): i64 {
  return 0 as i64;
}

export function linuxSysRtSigprocmask(how: i64, set: i64, oldset: i64): i64 {
  return 0 as i64;
}

export function linuxSysGetdents64(fd: i64, dirp: i64, count: i64): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  let f: i32 = fd as i32;
  if (f < 0 || f >= PROC_MAX_FDS || dirp == (0 as i64) || count <= (0 as i64)) return -22 as i64;
  let idx: i32 = c.activePid * PROC_MAX_FDS + f;
  if (load<i32>(c.procFdKinds + ((idx * 4) as usize)) != PFD_DIR) return -20 as i64;
  let off: i32 = load<i32>(c.procFdTargets + ((idx * 4) as usize));
  if (off > 0 || c.fatFs == 0) return 0 as i64;

  let fs: Fat32Fs = changetype<Fat32Fs>(c.fatFs);
  let rootLba: i32 = fs.dataStartLba + (fs.rootClus - 2) * fs.secPerClus;
  let sec: usize = stdAlloc(512);
  if (virtioBlkReadSector(fs.blkDev, rootLba, sec) != 0) return -5 as i64;

  let out: usize = dirp as usize;
  let pos: i32 = 0;
  let maxBytes: i32 = count as i32;
  for (let i: i32 = 0; i < 16; i++) {
    let ent: usize = sec + ((i * 32) as usize);
    let first: i32 = load<u8>(ent) as i32;
    if (first == 0) break;
    if (first == 0xE5) continue;
    let attr: i32 = load<u8>(ent + 11) as i32;
    if ((attr & 0x0F) == 0x0F || (attr & 0x08) != 0) continue;

    let nameBuf: usize = stdAlloc(16);
    let nlen: i32 = 0;
    for (let k: i32 = 0; k < 8; k++) {
      let ch: u8 = load<u8>(ent + (k as usize));
      if (ch != (32 as u8)) { store<u8>(nameBuf + (nlen as usize), ch); nlen += 1; }
    }
    if (load<u8>(ent + 8) != (32 as u8)) {
      store<u8>(nameBuf + (nlen as usize), 46 as u8);
      nlen += 1;
      for (let k: i32 = 8; k < 11; k++) {
        let ch: u8 = load<u8>(ent + (k as usize));
        if (ch != (32 as u8)) { store<u8>(nameBuf + (nlen as usize), ch); nlen += 1; }
      }
    }
    store<u8>(nameBuf + (nlen as usize), 0 as u8);

    let reclen: i32 = (19 + nlen + 1 + 7) & ~7;
    if (pos + reclen > maxBytes) break;
    let d: usize = out + (pos as usize);
    store<i64>(d + 0, (i + 1) as i64); // d_ino
    store<i64>(d + 8, (i + 1) as i64); // d_off
    store<u8>(d + 16, (reclen & 0xFF) as u8);
    store<u8>(d + 17, ((reclen >> 8) & 0xFF) as u8);
    store<u8>(d + 18, 8 as u8); // DT_REG
    for (let k: i32 = 0; k <= nlen; k++) {
      store<u8>(d + ((19 + k) as usize), load<u8>(nameBuf + (k as usize)));
    }
    pos += reclen;
  }
  store<i32>(c.procFdTargets + ((idx * 4) as usize), 1);
  return pos as i64;
}

export function linuxSysNewfstatat(dirfd: i64, pathPtr: i64, statBuf: i64, flags: i64): i64 {
  let fd: i64 = linuxSysOpen(pathPtr, 0 as i64);
  if (fd < (0 as i64)) return fd;
  let r: i64 = linuxSysFstat(fd, statBuf);
  linuxSysClose(fd);
  return r;
}

export function linuxSysFaccessat(dirfd: i64, pathPtr: i64, mode: i64): i64 {
  let fd: i64 = linuxSysOpen(pathPtr, 0 as i64);
  if (fd < (0 as i64)) return fd;
  linuxSysClose(fd);
  return 0 as i64;
}

export function linuxSysExecve(pathPtr: i64, argvPtr: i64, envpPtr: i64): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  if (pathPtr == (0 as i64) || c.fatFs == 0) return -2 as i64;
  let name11: usize = stdAlloc(16);
  normalizeName83(pathPtr as usize, name11);
  let elfBuf: usize = stdAlloc(65536);
  let elfLen: i32 = fat32ReadFile(c.fatFs, name11, elfBuf, 65536);
  if (elfLen <= 64) return -2 as i64;

  // Copy argv strings into kernel scratch before switching PML4
  let argc: i32 = 0;
  let argStrPtrs: usize = stdAlloc(16 * 8);
  let argStrLens: usize = stdAlloc(16 * 4);
  let argTextBuf: usize = stdAlloc(512);
  let textPos: i32 = 0;
  if (argvPtr != (0 as i64)) {
    while (argc < 16) {
      let sp: usize = load<i64>((argvPtr as usize) + ((argc * 8) as usize)) as usize;
      if (sp == 0) break;
      store<i64>(argStrPtrs + ((argc * 8) as usize), (argTextBuf + (textPos as usize)) as i64);
      let sl: i32 = 0;
      while (sl < 63 && textPos + sl < 511) {
        let ch: u8 = load<u8>(sp + (sl as usize));
        store<u8>(argTextBuf + ((textPos + sl) as usize), ch);
        sl += 1;
        if (ch == (0 as u8)) break;
      }
      store<i32>(argStrLens + ((argc * 4) as usize), sl);
      textPos += sl;
      argc += 1;
    }
  }

  let newPml4: usize = vmmCloneKernelPml4(c.kPml4);
  let userEntry: usize = elf64LoadSegments(elfBuf, elfLen, newPml4);
  if (userEntry == 0) return -8 as i64;

  let topStackPhys: usize = 0;
  for (let sp: usize = 0; sp < (16384 as usize); sp += (4096 as usize)) {
    let stackPhys: usize = pmmAllocPage();
    vmmMapPage4k(newPml4, (0x00700000 as usize) + sp, stackPhys, 0x07 as i64);
    if (sp == (12288 as usize)) topStackPhys = stackPhys + 4096;
  }

  // Place argv strings & argv pointer array at top of stack below 512B boundary
  let strRegionPhys: usize = topStackPhys - (512 as usize);
  let strRegionVa: usize = (0x00704000 as usize) - (512 as usize);
  let argvArrPhys: usize = strRegionPhys - (128 as usize);
  let argvArrVa: usize = strRegionVa - (128 as usize);
  let copyOff: i32 = 0;
  for (let i: i32 = 0; i < argc; i++) {
    let srcP: usize = load<i64>(argStrPtrs + ((i * 8) as usize)) as usize;
    let sLen: i32 = load<i32>(argStrLens + ((i * 4) as usize));
    for (let k: i32 = 0; k < sLen; k++) {
      store<u8>(strRegionPhys + ((copyOff + k) as usize), load<u8>(srcP + (k as usize)));
    }
    store<i64>(argvArrPhys + ((i * 8) as usize), (strRegionVa + (copyOff as usize)) as i64);
    copyOff += sLen;
  }
  store<i64>(argvArrPhys + ((argc * 8) as usize), 0 as i64);

  let userRsp: usize = elf64BuildLinuxStack(argvArrPhys, argvArrVa, argc, argvArrPhys, userEntry, 0x00401040 as usize, 56, 1);

  let p: Process = getProc(c, c.activePid);
  p.pml4Phys = newPml4;
  p.brkEnd = 0x01800000 as usize;
  p.fsBase = 0;

  let stTop: usize = load<i64>(c.cpu0PerCpu + 0) as usize;
  store<i64>(stTop - (8 as usize), userEntry as i64);
  store<i64>(stTop - (16 as usize), 0x202 as i64);
  store<i64>(c.cpu0PerCpu + 8, userRsp as i64);
  writeCr3(newPml4 as i64);
  return 0 as i64;
}

export function linuxSysFork(): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  let parentPid: i32 = c.activePid;
  let parent: Process = getProc(c, parentPid);
  let childPml4: usize = vmmCloneUserSpaceCow(parent.pml4Phys, c.kPml4);
  if (childPml4 == 0) return -12 as i64;

  let childPid: i32 = schedSpawn(c.schedPtr, 1, childPml4, 0);
  if (childPid < 0) return -11 as i64;

  let child: Process = getProc(c, childPid);
  child.parentPid = parentPid;
  child.brkEnd = parent.brkEnd;
  child.fsBase = parent.fsBase;
  cloneProcFds(c, parentPid, childPid);

  let stTop: usize = load<i64>(c.cpu0PerCpu + 0) as usize;
  let uRip: i64 = load<i64>(stTop - (8 as usize));
  let uRflags: i64 = load<i64>(stTop - (16 as usize));
  let uRbx: i64 = load<i64>(stTop - (24 as usize));
  let uRbp: i64 = load<i64>(stTop - (32 as usize));
  let uR12: i64 = load<i64>(stTop - (40 as usize));
  let uR13: i64 = load<i64>(stTop - (48 as usize));
  let uR14: i64 = load<i64>(stTop - (56 as usize));
  let uR15: i64 = load<i64>(stTop - (64 as usize));
  let uRsp: i64 = load<i64>(c.cpu0PerCpu + 8);

  let childDropStack: usize = pmmAllocPage();
  let tf: usize = buildInitialTrapFrame(childDropStack + 4096, uRip as usize, uRsp as usize, 1);
  store<i64>(tf + 0, uRbx);
  store<i64>(tf + 8, uR15);
  store<i64>(tf + 16, uR14);
  store<i64>(tf + 24, uR13);
  store<i64>(tf + 32, uR12);
  store<i64>(tf + 40, uRbp);
  store<i64>(tf + 112, 0 as i64);
  store<i64>(tf + 136, uRflags);

  let childSyscallStack: usize = pmmAllocPage() + (4096 as usize);
  let savedParentFrame: usize = c.parentFrame;
  let savedInFork: i32 = c.inForkChild;
  c.childFrame = tf;
  c.inForkChild = 1;
  c.activePid = childPid;
  store<i64>(c.cpu0PerCpu + 0, childSyscallStack as i64);
  wrmsr(IA32_KERNEL_GS_BASE, c.cpu0PerCpu as i64);
  writeCr3(childPml4 as i64);
  if (child.fsBase != 0) wrmsr(IA32_FS_BASE, child.fsBase as i64);
  intTrigger(0x21);

  store<i64>(c.cpu0PerCpu + 0, stTop as i64);
  c.inForkChild = savedInFork;
  c.parentFrame = savedParentFrame;
  c.activePid = parentPid;
  writeCr3(parent.pml4Phys as i64);
  if (parent.fsBase != 0) wrmsr(IA32_FS_BASE, parent.fsBase as i64);
  return childPid as i64;
}

export function linuxSysUname(buf: i64): i64 {
  return linuxWriteUtsname(buf as usize) as i64;
}

export function linuxSysArchPrctl(code: i64, addr: i64): i64 {
  if (code == ARCH_SET_FS) {
    let c: LinuxKernelCtx = linuxCtx();
    getProc(c, c.activePid).fsBase = addr as usize;
    wrmsr(IA32_FS_BASE, addr);
    return 0 as i64;
  }
  return -22 as i64;
}

export function linuxSysSetTidAddress(tidPtr: i64): i64 {
  return linuxCtx().activePid as i64;
}

export function linuxSysWait4(pid: i64, statusPtr: i64, opts: i64, rusage: i64): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  return schedReapChild(c.schedPtr, c.activePid, pid as i32, statusPtr as usize) as i64;
}

export function linuxSysExit(code: i64): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  if (c.inForkChild != 0) {
    for (let f: i32 = 3; f < PROC_MAX_FDS; f++) linuxSysClose(f as i64);
    let cPml4: usize = getProc(c, c.activePid).pml4Phys;
    schedExitProc(c.schedPtr, c.activePid, code as i32);
    vmmFreeUserSpace(cPml4);
    intTrigger(0x22);
    return 0 as i64;
  }
  c.mainExitVal = code;
  intTrigger(0x22);
  return 0 as i64;
}

export function linuxRunElf64(elfBuf: usize, elfLen: i32): i64 {
  let c: LinuxKernelCtx = linuxCtx();
  let userPml4: usize = vmmCloneKernelPml4(c.kPml4);
  let userEntry: usize = elf64LoadSegments(elfBuf, elfLen, userPml4);
  if (userEntry == 0) return -1 as i64;

  let topStackPhys: usize = 0;
  for (let sp: usize = 0; sp < (16384 as usize); sp += (4096 as usize)) {
    let stackPhys: usize = pmmAllocPage();
    vmmMapPage4k(userPml4, (0x00700000 as usize) + sp, stackPhys, 0x07 as i64);
    if (sp == (12288 as usize)) topStackPhys = stackPhys + 4096;
  }
  let userRsp: usize = elf64BuildLinuxStack(topStackPhys, 0x00704000 as usize, 0, 0, userEntry, 0x00401040 as usize, 56, 1);

  let pid1: i32 = schedSpawn(c.schedPtr, 1, userPml4, 0);
  if (pid1 < 0) return -1 as i64;
  initProcStdFds(c, pid1);
  c.activePid = pid1;
  getProc(c, pid1).brkEnd = 0x01800000 as usize;

  let userDropStack: usize = pmmAllocPage();
  c.userFrame = buildInitialTrapFrame(userDropStack + 4096, userEntry, userRsp, 1);

  writeCr3(userPml4 as i64);
  intTrigger(0x21);
  writeCr3(c.kPml4 as i64);
  return c.mainExitVal;
}
