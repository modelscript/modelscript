// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimalist x86-64 POSIX Kernel booting a real compiled Ring-3 `.ms` shell (`posix-sh.elf`)
// over COM1 serial TTY, ACPI MADT+MCFG PCIe ECAM, VirtIO-Blk FAT32, VFS (/dev/pci + pipes + dup2).
import { alloc, arenaInit } from "../stage0/arena";
import { OS_TARGET_KERNEL64, osWriteConsole } from "../std/os/os";
import { serialInit } from "../std/sys/rtos/x86_mmio";
import { idtLoad, idtSetGate } from "../std/sys/rtos/x86_idt";
import { pmmAllocPage, pmmInit, vmmCloneKernelPml4, vmmMapPage4k } from "../std/sys/mp/vmm";
import { buildInitialTrapFrame, elf64LoadSegments } from "../std/sys/mp/elf_loader";
import {
  gdtInstallFull64,
  IA32_KERNEL_GS_BASE,
  LAPIC_BASE,
  lapicEnable,
  perCpuInstallGs,
  x86InitSyscallMsrs,
} from "../std/sys/rtos/x86_smp";
import { AcpiInfo, acpiParseMadt, acpiParseMcfg, McfgInfo, picMaskAll } from "../std/sys/rtos/acpi_ioapic";
import { pciEnableAndMapBar, pciEnableMsi, pciFindDevice, PciDev } from "../std/sys/drv/pci";
import { virtioPciFindDevice, VirtqRing } from "../std/sys/drv/virtio";
import { VirtioBlkDev, virtioBlkInit, virtioBlkReadSector } from "../std/sys/drv/virtio_blk";
import { Fat32Fs, fat32Mount, fat32ReadFile } from "../std/fs/fat32";
import { vfsClose, vfsInit, vfsOpen, vfsPipe, vfsRead, vfsWrite, VfsState } from "../std/fs/vfs";

const FD_NONE: i32 = 0;
const FD_TTY_IN: i32 = 1;
const FD_TTY_OUT: i32 = 2;
const FD_DEV_PCI: i32 = 3;
const FD_VFS: i32 = 4;

const MAX_PROC_FDS: i32 = 16;

let gKernelFrame: usize = 0;
let gUserFrame: usize = 0;
let gUserExitVal: i64 = -1;
let gVfsPtr: usize = 0;
let gFatFs: usize = 0;
let gKernelPml4: usize = 0;
let gCurrentPid: i32 = 1;
let gNextPid: i32 = 2;
let gPciInfoBuf: usize = 0;
let gPciInfoLen: i32 = 0;

// Per-process FD mapping (fdKind[fd], fdTarget[fd], fdPos[fd])
let gFdKind: usize = 0;
let gFdTarget: usize = 0;
let gFdPos: usize = 0;

function initProcFds(): void {
  gFdKind = alloc(MAX_PROC_FDS * 4);
  gFdTarget = alloc(MAX_PROC_FDS * 4);
  gFdPos = alloc(MAX_PROC_FDS * 4);
  for (let i: i32 = 0; i < MAX_PROC_FDS; i++) {
    store<i32>(gFdKind + ((i * 4) as usize), FD_NONE);
    store<i32>(gFdTarget + ((i * 4) as usize), -1);
    store<i32>(gFdPos + ((i * 4) as usize), 0);
  }
  store<i32>(gFdKind + 0, FD_TTY_IN);
  store<i32>(gFdKind + 4, FD_TTY_OUT);
  store<i32>(gFdKind + 8, FD_TTY_OUT);
}

function allocProcFd(): i32 {
  for (let i: i32 = 3; i < MAX_PROC_FDS; i++) {
    if (load<i32>(gFdKind + ((i * 4) as usize)) == FD_NONE) return i;
  }
  return -1;
}

function com1ReadCharBlocking(): u8 {
  while (((inb(0x3FD) as i32) & 0x01) == 0) {
    ioBarrier();
  }
  return inb(0x3F8);
}

function kprint(s: ptr<u8>, len: i32): void {
  osWriteConsole(OS_TARGET_KERNEL64, s as usize, len);
}

function cstrEq(a: usize, b: ptr<u8>): bool {
  let bp: usize = b as usize;
  let i: i32 = 0;
  while (true) {
    let ca: u8 = load<u8>(a + (i as usize));
    let cb: u8 = load<u8>(bp + (i as usize));
    if (ca != cb) return false;
    if (ca == (0 as u8)) return true;
    i += 1;
  }
  return false;
}

function toUpperAscii(ch: i32): i32 {
  if (ch >= 97 && ch <= 122) return ch - 32;
  return ch;
}

// Convert "hello.txt" or "HELLO   TXT" -> 11-byte FAT32 8.3 name
function normalizeName83(pathPtr: usize, out11: usize): void {
  for (let i: i32 = 0; i < 11; i++) store<u8>(out11 + (i as usize), 32 as u8);
  let p: usize = pathPtr;
  if (load<u8>(p) == (47 as u8)) p += 1; // skip leading '/'
  let len: i32 = 0;
  while (load<u8>(p + (len as usize)) != (0 as u8) && len < 32) len += 1;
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
    if (ch == 46) {
      inExt = true;
      continue;
    }
    if (!inExt) {
      if (nameIdx < 8) {
        store<u8>(out11 + (nameIdx as usize), toUpperAscii(ch) as u8);
        nameIdx += 1;
      }
    } else {
      if (extIdx < 11) {
        store<u8>(out11 + (extIdx as usize), toUpperAscii(ch) as u8);
        extIdx += 1;
      }
    }
  }
}

@interrupt
fn dropToUserIsr(frame: usize): usize {
  gKernelFrame = frame;
  return gUserFrame;
}

@interrupt
fn exitUserIsr(frame: usize): usize {
  return gKernelFrame;
}

function sysReadImpl(fd: i32, buf: usize, count: i32): i64 {
  if (fd < 0 || fd >= MAX_PROC_FDS || buf == 0 || count <= 0) return -1 as i64;
  let kind: i32 = load<i32>(gFdKind + ((fd * 4) as usize));
  if (kind == FD_TTY_IN) {
    let ch: u8 = com1ReadCharBlocking();
    store<u8>(buf, ch);
    return 1 as i64;
  }
  if (kind == FD_DEV_PCI) {
    let pos: i32 = load<i32>(gFdPos + ((fd * 4) as usize));
    if (pos >= gPciInfoLen) return 0 as i64;
    let avail: i32 = gPciInfoLen - pos;
    let n: i32 = count < avail ? count : avail;
    for (let i: i32 = 0; i < n; i++) {
      store<u8>(buf + (i as usize), load<u8>(gPciInfoBuf + ((pos + i) as usize)));
    }
    store<i32>(gFdPos + ((fd * 4) as usize), pos + n);
    return n as i64;
  }
  if (kind == FD_VFS) {
    let vfd: i32 = load<i32>(gFdTarget + ((fd * 4) as usize));
    return vfsRead(gVfsPtr, vfd, buf, count) as i64;
  }
  return -1 as i64;
}

function sysWriteImpl(fd: i32, buf: usize, count: i32): i64 {
  if (fd < 0 || fd >= MAX_PROC_FDS || buf == 0 || count < 0) return -1 as i64;
  if (count == 0) return 0 as i64;
  let kind: i32 = load<i32>(gFdKind + ((fd * 4) as usize));
  if (kind == FD_TTY_OUT) {
    return osWriteConsole(OS_TARGET_KERNEL64, buf, count) as i64;
  }
  if (kind == FD_VFS) {
    let vfd: i32 = load<i32>(gFdTarget + ((fd * 4) as usize));
    return vfsWrite(gVfsPtr, vfd, buf, count) as i64;
  }
  return -1 as i64;
}

function sysOpenImpl(pathPtr: usize, flags: i32): i64 {
  if (pathPtr == 0) return -1 as i64;
  let fd: i32 = allocProcFd();
  if (fd < 0) return -1 as i64;
  if (cstrEq(pathPtr, "/dev/pci" as ptr<u8>)) {
    store<i32>(gFdKind + ((fd * 4) as usize), FD_DEV_PCI);
    store<i32>(gFdPos + ((fd * 4) as usize), 0);
    return fd as i64;
  }
  let name11: usize = alloc(16);
  normalizeName83(pathPtr, name11);
  let vfd: i32 = vfsOpen(gVfsPtr, name11, flags);
  if (vfd < 0) return -1 as i64;
  store<i32>(gFdKind + ((fd * 4) as usize), FD_VFS);
  store<i32>(gFdTarget + ((fd * 4) as usize), vfd);
  return fd as i64;
}

function sysCloseImpl(fd: i32): i64 {
  if (fd < 0 || fd >= MAX_PROC_FDS) return -1 as i64;
  let kind: i32 = load<i32>(gFdKind + ((fd * 4) as usize));
  if (kind == FD_VFS) {
    let vfd: i32 = load<i32>(gFdTarget + ((fd * 4) as usize));
    vfsClose(gVfsPtr, vfd);
  }
  store<i32>(gFdKind + ((fd * 4) as usize), FD_NONE);
  store<i32>(gFdTarget + ((fd * 4) as usize), -1);
  return 0 as i64;
}

function sysPipeImpl(fdsPtr: usize): i64 {
  if (fdsPtr == 0) return -1 as i64;
  let tmp: usize = alloc(8);
  if (vfsPipe(gVfsPtr, tmp) != 0) return -1 as i64;
  let fd0: i32 = allocProcFd();
  if (fd0 < 0) return -1 as i64;
  store<i32>(gFdKind + ((fd0 * 4) as usize), FD_VFS);
  store<i32>(gFdTarget + ((fd0 * 4) as usize), load<i32>(tmp + 0));
  let fd1: i32 = allocProcFd();
  if (fd1 < 0) {
    store<i32>(gFdKind + ((fd0 * 4) as usize), FD_NONE);
    return -1 as i64;
  }
  store<i32>(gFdKind + ((fd1 * 4) as usize), FD_VFS);
  store<i32>(gFdTarget + ((fd1 * 4) as usize), load<i32>(tmp + 4));
  store<i32>(fdsPtr + 0, fd0);
  store<i32>(fdsPtr + 4, fd1);
  return 0 as i64;
}

function sysDup2Impl(oldFd: i32, newFd: i32): i64 {
  if (oldFd < 0 || oldFd >= MAX_PROC_FDS || newFd < 0 || newFd >= MAX_PROC_FDS) return -1 as i64;
  store<i32>(gFdKind + ((newFd * 4) as usize), load<i32>(gFdKind + ((oldFd * 4) as usize)));
  store<i32>(gFdTarget + ((newFd * 4) as usize), load<i32>(gFdTarget + ((oldFd * 4) as usize)));
  store<i32>(gFdPos + ((newFd * 4) as usize), load<i32>(gFdPos + ((oldFd * 4) as usize)));
  return newFd as i64;
}

function sysReaddirImpl(outBuf: usize, maxLen: i32): i64 {
  if (outBuf == 0 || maxLen <= 0 || gFatFs == 0) return -1 as i64;
  let fs: Fat32Fs = changetype<Fat32Fs>(gFatFs);
  let rootLba: i32 = fs.dataStartLba + (fs.rootClus - 2) * fs.secPerClus;
  let sec: usize = alloc(512);
  if (virtioBlkReadSector(fs.blkDev, rootLba, sec) != 0) return -1 as i64;
  let pos: i32 = 0;
  for (let i: i32 = 0; i < 16; i++) {
    let ent: usize = sec + ((i * 32) as usize);
    let first: i32 = load<u8>(ent) as i32;
    if (first == 0) break;
    if (first == 0xE5) continue;
    let attr: i32 = load<u8>(ent + 11) as i32;
    if ((attr & 0x0F) == 0x0F || (attr & 0x08) != 0) continue;
    for (let k: i32 = 0; k < 8; k++) {
      let c: u8 = load<u8>(ent + (k as usize));
      if (c != (32 as u8) && pos < maxLen - 1) {
        store<u8>(outBuf + (pos as usize), c);
        pos += 1;
      }
    }
    if (load<u8>(ent + 8) != (32 as u8) && pos < maxLen - 1) {
      store<u8>(outBuf + (pos as usize), 46 as u8);
      pos += 1;
      for (let k: i32 = 8; k < 11; k++) {
        let c: u8 = load<u8>(ent + (k as usize));
        if (c != (32 as u8) && pos < maxLen - 1) {
          store<u8>(outBuf + (pos as usize), c);
          pos += 1;
        }
      }
    }
    if (pos < maxLen - 1) {
      store<u8>(outBuf + (pos as usize), 10 as u8);
      pos += 1;
    }
  }
  return pos as i64;
}

@syscall_entry
fn posixSyscall(sysno: i64, arg1: i64, arg2: i64, arg3: i64): i64 {
  if (sysno == (0 as i64)) return sysReadImpl(arg1 as i32, arg2 as usize, arg3 as i32);
  if (sysno == (1 as i64)) return sysWriteImpl(arg1 as i32, arg2 as usize, arg3 as i32);
  if (sysno == (2 as i64)) return sysOpenImpl(arg1 as usize, arg2 as i32);
  if (sysno == (3 as i64)) return sysCloseImpl(arg1 as i32);
  if (sysno == (22 as i64)) return sysPipeImpl(arg1 as usize);
  if (sysno == (33 as i64)) return sysDup2Impl(arg1 as i32, arg2 as i32);
  if (sysno == (39 as i64)) return gCurrentPid as i64;
  if (sysno == (217 as i64)) return sysReaddirImpl(arg1 as usize, arg2 as i32);
  if (sysno == (60 as i64)) {
    gUserExitVal = arg1;
    intTrigger(0x22);
    return 0 as i64;
  }
  return -1 as i64;
}

function storeStrZ(dst: usize, s: ptr<u8>, len: i32): void {
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(dst + (i as usize), load<u8>((s as usize) + (i as usize)));
  }
  store<u8>(dst + (len as usize), 0 as u8);
}

export fn main(): i32 {
  arenaInit(32);
  serialInit();
  picMaskAll();

  let kPml4: usize = readCr3() as usize;
  gKernelPml4 = kPml4;
  pmmInit(0x00800000 as usize, 4096); // 16MB pool above 6MB kernel arena

  vmmMapPage4k(kPml4, LAPIC_BASE, LAPIC_BASE, 0x13 as i64);

  let tssRsp0Page: usize = pmmAllocPage();
  let gdtBuf: usize = alloc(64);
  let gdtrBuf: usize = alloc(16);
  let tssBuf: usize = alloc(128);
  gdtInstallFull64(gdtBuf, gdtrBuf, tssBuf, tssRsp0Page + 4096);

  let idt: usize = pmmAllocPage();
  let idtr: usize = alloc(16);
  idtSetGate(idt, 0x21, fnAddr(dropToUserIsr), 0x8E as u8);
  idtSetGate(idt, 0x22, fnAddr(exitUserIsr), 0x8E as u8);
  idtLoad(idtr, idt, 4095);

  lapicEnable();

  let acpiBuf: usize = alloc(sizeof(AcpiInfo));
  if (acpiParseMadt(acpiBuf) != 1) return 1;
  let acpi: AcpiInfo = changetype<AcpiInfo>(acpiBuf);
  vmmMapPage4k(kPml4, acpi.ioapicBase, acpi.ioapicBase, 0x13 as i64);

  // Parse ACPI MCFG for PCIe ECAM & probe VirtIO-Blk via PCIe ECAM + BAR + MSI
  let mcfgBuf: usize = alloc(sizeof(McfgInfo));
  let ecamBase: usize = 0;
  if (acpiParseMcfg(mcfgBuf) == 1) {
    let mcfg: McfgInfo = changetype<McfgInfo>(mcfgBuf);
    ecamBase = mcfg.ecamBase;
    // Map bus 0 ECAM (1MB) uncacheable
    for (let off: usize = 0; off < (0x100000 as usize); off += (4096 as usize)) {
      vmmMapPage4k(kPml4, ecamBase + off, ecamBase + off, 0x1B as i64);
    }
  }

  let pciDevBuf: usize = alloc(sizeof(PciDev));
  let pciFound: i32 = pciFindDevice(ecamBase, 0x1AF4, 0x1001, pciDevBuf);
  if (pciFound == 1) {
    pciEnableAndMapBar(kPml4, pciDevBuf, 0, 0);
    pciEnableMsi(pciDevBuf, 0x25, 0);
  }
  gPciInfoBuf = alloc(64);
  if (ecamBase != 0 && pciFound == 1) {
    storeStrZ(gPciInfoBuf, "PCI 1AF4:1001 ECAM=OK\n" as ptr<u8>, 22);
    gPciInfoLen = 22;
  } else {
    storeStrZ(gPciInfoBuf, "PCI 1AF4:1001 LEGACY=OK\n" as ptr<u8>, 24);
    gPciInfoLen = 24;
  }

  // VirtIO-Blk + FAT32 + VFS
  let blkSlot: i32 = virtioPciFindDevice(0x1001);
  if (blkSlot < 0) return 2;
  let blkDev: usize = alloc(sizeof(VirtioBlkDev));
  let blkRing: usize = alloc(sizeof(VirtqRing));
  let rawBlkQ: usize = alloc(24576);
  let blkQMem: usize = (rawBlkQ + (4095 as usize)) & ~(4095 as usize);
  let blkScratch: usize = alloc(64);
  if (virtioBlkInit(blkDev, blkSlot, blkRing, blkQMem, blkScratch) != 0) return 3;

  let fatFs: usize = alloc(sizeof(Fat32Fs));
  let fatSecBuf: usize = alloc(512);
  if (fat32Mount(fatFs, blkDev, fatSecBuf) != 0) return 4;
  gFatFs = fatFs;

  gVfsPtr = alloc(sizeof(VfsState));
  let vfsScratch: usize = alloc(4096);
  vfsInit(gVfsPtr, fatFs, vfsScratch);
  initProcFds();

  // Load compiled Ring-3 ELF64 shell ("SH      ELF") from FAT32
  let shName: usize = alloc(16);
  storeStrZ(shName, "SH      ELF" as ptr<u8>, 11);
  let shBuf: usize = alloc(65536);
  let shLen: i32 = fat32ReadFile(fatFs, shName, shBuf, 65536);
  if (shLen <= 64) return 5;

  let userPml4: usize = vmmCloneKernelPml4(kPml4);
  let userEntry: usize = elf64LoadSegments(shBuf, shLen, userPml4);
  if (userEntry == 0) return 6;

  // Map 16KB user stack at 0x00810000..0x00814000
  for (let sp: usize = 0; sp < (16384 as usize); sp += (4096 as usize)) {
    let stackPhys: usize = pmmAllocPage();
    vmmMapPage4k(userPml4, (0x00810000 as usize) + sp, stackPhys, 0x07 as i64);
  }

  let kSyscallStack: usize = pmmAllocPage();
  let cpu0PerCpu: usize = alloc(64);
  store<i64>(cpu0PerCpu + 0, (kSyscallStack + 4096) as i64);
  store<i64>(cpu0PerCpu + 8, 0 as i64);
  perCpuInstallGs(0);
  wrmsr(IA32_KERNEL_GS_BASE, cpu0PerCpu as i64);
  x86InitSyscallMsrs(fnAddr(posixSyscall));

  let userDropStack: usize = pmmAllocPage();
  gUserFrame = buildInitialTrapFrame(userDropStack + 4096, userEntry, 0x00813FF0 as usize, 1);

  kprint("MSX-POSIX-KERNEL BOOT\n" as ptr<u8>, 22);
  writeCr3(userPml4 as i64);
  intTrigger(0x21);
  writeCr3(kPml4 as i64);

  kprint("MSX-POSIX-SHELL-EXIT OK\n" as ptr<u8>, 24);
  return 0;
}
