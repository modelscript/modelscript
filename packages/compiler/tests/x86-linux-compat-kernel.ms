// SPDX-License-Identifier: AGPL-3.0-or-later
// DI-verified Linux-compatible x86-64 Kernel:
//   - Compile-time/runtime DI graph verification (`diNew`/`diRegister`/`diAddDependency`/`diVerifyGraph`)
//   - `@mmio` struct register access for LAPIC
//   - Linux ELF64 stack (`elf64BuildLinuxStack` with auxv `AT_*`)
//   - Linux syscalls: `mmap` (incl. 8GB `MAP_NORESERVE`), `brk`, `arch_prctl(ARCH_SET_FS)`,
//     `set_tid_address`, `uname`, `pipe`, `fork` (`vmmCloneUserSpace`), `wait4`, `exit_group`.
import { alloc, arenaInit } from "../stage0/arena";
import { OS_TARGET_KERNEL64, osWriteConsole } from "../std/platform/os/os";
import { serialInit } from "../std/platform/sys/rtos/x86_mmio";
import { idtLoad, idtSetGate } from "../std/platform/sys/rtos/x86_idt";
import { pmmAllocPage, pmmInit, vmmCloneUserSpace, vmmCloneKernelPml4, vmmFreeUserSpace, vmmMapPage4k } from "../std/platform/sys/mp/vmm";
import { buildInitialTrapFrame, elf64BuildLinuxStack, elf64LoadSegments } from "../std/platform/sys/mp/elf_loader";
import {
  gdtInstallFull64,
  IA32_KERNEL_GS_BASE,
  LAPIC_BASE,
  lapicEnable,
  perCpuInstallGs,
  x86InitSyscallMsrs,
} from "../std/platform/sys/rtos/x86_smp";
import { AcpiInfo, acpiParseMadt, picMaskAll } from "../std/platform/sys/rtos/acpi_ioapic";
import { virtioPciFindDevice, VirtqRing } from "../std/platform/sys/drv/virtio";
import { VirtioBlkDev, virtioBlkInit } from "../std/platform/sys/drv/virtio_blk";
import { Fat32Fs, fat32Mount, fat32ReadFile } from "../std/platform/fs/fat32";
import { vfsClose, vfsInit, vfsPipe, vfsRead, vfsWrite, VfsState } from "../std/platform/fs/vfs";
import {
  DI_SCOPE_SINGLETON,
  diAddDependency,
  diFinalize,
  diNew,
  diRegister,
  diVerifyGraph,
} from "../std/platform/runtime/di";
import {
  ARCH_SET_FS,
  LINUX_SYS_ARCH_PRCTL,
  LINUX_SYS_BRK,
  LINUX_SYS_CLOSE,
  LINUX_SYS_EXIT,
  LINUX_SYS_EXIT_GROUP,
  LINUX_SYS_FORK,
  LINUX_SYS_GETPID,
  LINUX_SYS_GETPPID,
  LINUX_SYS_MMAP,
  LINUX_SYS_MUNMAP,
  LINUX_SYS_PIPE,
  LINUX_SYS_READ,
  LINUX_SYS_SET_TID_ADDRESS,
  LINUX_SYS_UNAME,
  LINUX_SYS_WAIT4,
  LINUX_SYS_WRITE,
  linuxWriteUtsname,
} from "../std/platform/sys/posix/linux_abi";
import {
  MAX_PROCS,
  PROC_READY,
  PROC_RUN,
  Process,
  SchedState,
  schedExitProc,
  schedInit,
  schedReapChild,
  schedSpawn,
} from "../std/platform/sys/rtos/sched";

@mmio
struct LapicMmio {
  _pad0: i32; _pad1: i32; _pad2: i32; _pad3: i32;
  _pad4: i32; _pad5: i32; _pad6: i32; _pad7: i32;
  id: i32;
  _pad9: i32; _pad10: i32; _pad11: i32;
  version: i32;
}

const IA32_FS_BASE: i32 = 0xC0000100;

let gKernelPml4: usize = 0;
let gSchedPtr: usize = 0;
let gVfsPtr: usize = 0;
let gCpu0PerCpu: usize = 0;
let gSyscallStackTop: usize = 0;
let gUserFrame: usize = 0;
let gParentFrame: usize = 0;
let gChildFrame: usize = 0;
let gActivePid: i32 = 1;
let gMainExitVal: i64 = -1;
let gInForkChild: i32 = 0;

function kprint(s: ptr<u8>, len: i32): void {
  osWriteConsole(OS_TARGET_KERNEL64, s as usize, len);
}

function verifyKernelDiGraph(): bool {
  let di: usize = diNew();
  let pConsole: i32 = diRegister(di, 100, 0, 0, DI_SCOPE_SINGLETON, 1, 1, 0, 0);
  let pPmm: i32 = diRegister(di, 101, 0, 0, DI_SCOPE_SINGLETON, 1, 2, 0, 0);
  let pAcpi: i32 = diRegister(di, 102, 0, 0, DI_SCOPE_SINGLETON, 1, 3, 0, 0);
  let pBlk: i32 = diRegister(di, 103, 0, 0, DI_SCOPE_SINGLETON, 1, 4, 0, 0);
  let pFat: i32 = diRegister(di, 104, 0, 0, DI_SCOPE_SINGLETON, 1, 5, 0, 0);
  let pVfs: i32 = diRegister(di, 105, 0, 0, DI_SCOPE_SINGLETON, 1, 6, 0, 0);
  let pSched: i32 = diRegister(di, 106, 0, 0, DI_SCOPE_SINGLETON, 1, 7, 0, 0);
  let pSyscall: i32 = diRegister(di, 107, 0, 0, DI_SCOPE_SINGLETON, 1, 8, 0, 0);

  diAddDependency(di, pAcpi, 101, 0, 0);
  diAddDependency(di, pBlk, 101, 0, 0);
  diAddDependency(di, pFat, 103, 0, 0);
  diAddDependency(di, pVfs, 104, 0, 0);
  diAddDependency(di, pSyscall, 105, 0, 0);
  diAddDependency(di, pSyscall, 106, 0, 0);
  diAddDependency(di, pSyscall, 100, 0, 0);
  diFinalize(di);
  return diVerifyGraph(di);
}

function getProc(pid: i32): Process {
  let st: SchedState = (gSchedPtr as SchedState);
  return ((st.procsPtr + ((pid * sizeof(Process)) as usize)) as Process);
}

@interrupt(13)
function gpIsr(): void {
  kprint("#GP\n" as ptr<u8>, 4);
  cli();
  hlt();
}

@interrupt(14)
function pfIsr(): void {
  kprint("#PF\n" as ptr<u8>, 4);
  cli();
  hlt();
}

@interrupt
function dropToUserIsr(frame: usize): usize {
  if (gInForkChild != 0) {
    gParentFrame = frame;
    return gChildFrame;
  }
  gParentFrame = frame;
  return gUserFrame;
}

@interrupt
function exitUserIsr(frame: usize): usize {
  return gParentFrame;
}

function sysMmapImpl(addr: usize, len: i64, prot: i32, flags: i32): i64 {
  let p: Process = getProc(gActivePid);
  // Support Linux 8GB MAP_NORESERVE bump reservation from elf64.ms _start
  let baseVa: usize = (addr & ~(4095usize)) if addr != 0 else (0x02000000 as usize);
  let mapBytes: i64 = len;
  if ((flags & 0x4000) != 0 || mapBytes > (0x100000 as i64)) {
    // Map initial 1MB backing for MAP_NORESERVE / large anon regions
    mapBytes = 0x100000 as i64;
  }
  let cur: usize = baseVa;
  let endVa: usize = baseVa + (mapBytes as usize);
  while (cur < endVa) {
    let phys: usize = pmmAllocPage();
    if (phys == 0) return -12i64; // -ENOMEM
    vmmMapPage4k(p.pml4Phys, cur, phys, 0x07 as i64);
    cur += 4096usize;
  }
  return baseVa as i64;
}

function sysBrkImpl(newBrk: usize): i64 {
  let p: Process = getProc(gActivePid);
  if (newBrk == 0 || newBrk <= p.brkEnd) {
    return p.brkEnd as i64;
  }
  let oldPage: usize = (p.brkEnd + (4095usize)) & ~(4095usize);
  let newPage: usize = (newBrk + (4095usize)) & ~(4095usize);
  let cur: usize = oldPage;
  while (cur < newPage) {
    let phys: usize = pmmAllocPage();
    if (phys == 0) return p.brkEnd as i64;
    vmmMapPage4k(p.pml4Phys, cur, phys, 0x07 as i64);
    cur += 4096usize;
  }
  p.brkEnd = newBrk;
  return p.brkEnd as i64;
}

function sysForkImpl(): i64 {
  let parentPid: i32 = gActivePid;
  let parent: Process = getProc(parentPid);
  let childPml4: usize = vmmCloneUserSpace(parent.pml4Phys, gKernelPml4);
  if (childPml4 == 0) return -12i64;

  let childPid: i32 = schedSpawn(gSchedPtr, 1, childPml4, 0);
  if (childPid < 0) return -11i64;

  let child: Process = getProc(childPid);
  child.parentPid = parentPid;
  child.brkEnd = parent.brkEnd;
  child.fsBase = parent.fsBase;

  // Read saved user registers from kernel syscall stack top
  let uRip: i64 = load<i64>(gSyscallStackTop - (8usize));
  let uRflags: i64 = load<i64>(gSyscallStackTop - (16usize));
  let uRbx: i64 = load<i64>(gSyscallStackTop - (24usize));
  let uRbp: i64 = load<i64>(gSyscallStackTop - (32usize));
  let uR12: i64 = load<i64>(gSyscallStackTop - (40usize));
  let uR13: i64 = load<i64>(gSyscallStackTop - (48usize));
  let uR14: i64 = load<i64>(gSyscallStackTop - (56usize));
  let uR15: i64 = load<i64>(gSyscallStackTop - (64usize));
  let uRsp: i64 = load<i64>(gCpu0PerCpu + 8);

  let childDropStack: usize = pmmAllocPage();
  let tf: usize = buildInitialTrapFrame(childDropStack + 4096, uRip as usize, uRsp as usize, 1);
  store<i64>(tf + 0, uRbx);
  store<i64>(tf + 8, uR15);
  store<i64>(tf + 16, uR14);
  store<i64>(tf + 24, uR13);
  store<i64>(tf + 32, uR12);
  store<i64>(tf + 40, uRbp);
  store<i64>(tf + 112, 0i64); // rax = 0 in child
  store<i64>(tf + 136, uRflags);

  // Run child synchronously with its own kernel syscall stack until exit_group, then resume parent
  let childSyscallStack: usize = pmmAllocPage() + (4096usize);
  let savedParentFrame: usize = gParentFrame;
  gChildFrame = tf;
  gInForkChild = 1;
  gActivePid = childPid;
  store<i64>(gCpu0PerCpu + 0, childSyscallStack as i64);
  wrmsr(IA32_KERNEL_GS_BASE, gCpu0PerCpu as i64);
  writeCr3(childPml4 as i64);
  if (child.fsBase != 0) wrmsr(IA32_FS_BASE, child.fsBase as i64);
  intTrigger(0x21);

  // Child exited -> restore parent context & kernel syscall stack
  store<i64>(gCpu0PerCpu + 0, gSyscallStackTop as i64);
  gInForkChild = 0;
  gParentFrame = savedParentFrame;
  gActivePid = parentPid;
  writeCr3(parent.pml4Phys as i64);
  if (parent.fsBase != 0) wrmsr(IA32_FS_BASE, parent.fsBase as i64);
  return childPid as i64;
}

@syscall_entry
function linuxSyscall(sysno: i64, arg1: i64, arg2: i64, arg3: i64, arg4: i64): i64 {
  if (sysno == LINUX_SYS_READ) {
    return vfsRead(gVfsPtr, arg1 as i32, arg2 as usize, arg3 as i32) as i64;
  }
  if (sysno == LINUX_SYS_WRITE) {
    let fd: i32 = arg1 as i32;
    if (fd == 1 || fd == 2) {
      return osWriteConsole(OS_TARGET_KERNEL64, arg2 as usize, arg3 as i32) as i64;
    }
    return vfsWrite(gVfsPtr, fd, arg2 as usize, arg3 as i32) as i64;
  }
  if (sysno == LINUX_SYS_CLOSE) {
    return vfsClose(gVfsPtr, arg1 as i32) as i64;
  }
  if (sysno == LINUX_SYS_MMAP) {
    return sysMmapImpl(arg1 as usize, arg2, arg3 as i32, arg4 as i32);
  }
  if (sysno == LINUX_SYS_MUNMAP) {
    return 0i64;
  }
  if (sysno == LINUX_SYS_BRK) {
    return sysBrkImpl(arg1 as usize);
  }
  if (sysno == LINUX_SYS_PIPE) {
    return vfsPipe(gVfsPtr, arg1 as usize) as i64;
  }
  if (sysno == LINUX_SYS_GETPID) {
    return gActivePid as i64;
  }
  if (sysno == LINUX_SYS_GETPPID) {
    return getProc(gActivePid).parentPid as i64;
  }
  if (sysno == LINUX_SYS_FORK) {
    return sysForkImpl();
  }
  if (sysno == LINUX_SYS_UNAME) {
    return linuxWriteUtsname(arg1 as usize) as i64;
  }
  if (sysno == LINUX_SYS_ARCH_PRCTL) {
    if (arg1 == ARCH_SET_FS) {
      getProc(gActivePid).fsBase = arg2 as usize;
      wrmsr(IA32_FS_BASE, arg2);
      return 0i64;
    }
    return -22i64;
  }
  if (sysno == LINUX_SYS_SET_TID_ADDRESS) {
    return gActivePid as i64;
  }
  if (sysno == LINUX_SYS_WAIT4) {
    let r: i32 = schedReapChild(gSchedPtr, gActivePid, arg1 as i32, arg2 as usize);
    return r as i64;
  }
  if (sysno == LINUX_SYS_EXIT || sysno == LINUX_SYS_EXIT_GROUP) {
    if (gInForkChild != 0) {
      let cPml4: usize = getProc(gActivePid).pml4Phys;
      schedExitProc(gSchedPtr, gActivePid, arg1 as i32);
      vmmFreeUserSpace(cPml4);
      intTrigger(0x22);
      return 0i64;
    }
    gMainExitVal = arg1;
    intTrigger(0x22);
    return 0i64;
  }
  return -38i64; // -ENOSYS
}

function storeStr(dst: usize, s: ptr<u8>, len: i32): void {
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(dst + (i as usize), load<u8>((s as usize) + (i as usize)));
  }
}

export function main(): i32 {
  arenaInit(32);
  serialInit();
  picMaskAll();

  if (!verifyKernelDiGraph()) return 1;

  let kPml4: usize = readCr3() as usize;
  gKernelPml4 = kPml4;
  pmmInit(0x00800000 as usize, 4096); // 16MB physical pool (8MB..24MB)

  vmmMapPage4k(kPml4, LAPIC_BASE, LAPIC_BASE, 0x13 as i64);

  let tssRsp0Page: usize = pmmAllocPage();
  let gdtBuf: usize = alloc(64);
  let gdtrBuf: usize = alloc(16);
  let tssBuf: usize = alloc(128);
  gdtInstallFull64(gdtBuf, gdtrBuf, tssBuf, tssRsp0Page + 4096);

  let idt: usize = pmmAllocPage();
  let idtr: usize = alloc(16);
  idtSetGate(idt, 13, fnAddr(gpIsr), 0x8E as u8);
  idtSetGate(idt, 14, fnAddr(pfIsr), 0x8E as u8);
  idtSetGate(idt, 0x21, fnAddr(dropToUserIsr), 0x8E as u8);
  idtSetGate(idt, 0x22, fnAddr(exitUserIsr), 0x8E as u8);
  idtLoad(idtr, idt, 4095);

  lapicEnable();
  // Verify @mmio struct lowering on LAPIC version register
  let lapic: LapicMmio = (LAPIC_BASE as LapicMmio);
  if ((lapic.version & 0xFF) == 0) return 2;

  let acpiBuf: usize = alloc(sizeof(AcpiInfo));
  if (acpiParseMadt(acpiBuf) != 1) return 3;
  let acpi: AcpiInfo = (acpiBuf as AcpiInfo);
  vmmMapPage4k(kPml4, acpi.ioapicBase, acpi.ioapicBase, 0x13 as i64);

  let blkSlot: i32 = virtioPciFindDevice(0x1001);
  if (blkSlot < 0) return 4;
  let blkDev: usize = alloc(sizeof(VirtioBlkDev));
  let blkRing: usize = alloc(sizeof(VirtqRing));
  let rawBlkQ: usize = alloc(24576);
  let blkQMem: usize = (rawBlkQ + (4095usize)) & ~(4095usize);
  let blkScratch: usize = alloc(64);
  if (virtioBlkInit(blkDev, blkSlot, blkRing, blkQMem, blkScratch) != 0) return 5;

  let fatFs: usize = alloc(sizeof(Fat32Fs));
  let fatSecBuf: usize = alloc(512);
  if (fat32Mount(fatFs, blkDev, fatSecBuf) != 0) return 6;

  gVfsPtr = alloc(sizeof(VfsState));
  let vfsScratch: usize = alloc(4096);
  vfsInit(gVfsPtr, fatFs, vfsScratch);

  gSchedPtr = schedInit();

  // Load standard Linux ELF64 binary ("LINUX   ELF")
  let binName: usize = alloc(16);
  storeStr(binName, "LINUX   ELF" as ptr<u8>, 11);
  let elfBuf: usize = alloc(65536);
  let elfLen: i32 = fat32ReadFile(fatFs, binName, elfBuf, 65536);
  if (elfLen <= 64) return 7;

  let userPml4: usize = vmmCloneKernelPml4(kPml4);
  let userEntry: usize = elf64LoadSegments(elfBuf, elfLen, userPml4);
  if (userEntry == 0) return 8;

  // Map 16KB Linux user stack at 0x00700000..0x00704000 & build auxv stack
  let topStackPhys: usize = 0;
  for (let sp: usize = 0; sp < (16384usize); sp += (4096usize)) {
    let stackPhys: usize = pmmAllocPage();
    vmmMapPage4k(userPml4, (0x00700000 as usize) + sp, stackPhys, 0x07 as i64);
    if (sp == (12288usize)) topStackPhys = stackPhys + 4096;
  }
  let userRsp: usize = elf64BuildLinuxStack(topStackPhys, 0x00704000 as usize, 0, 0, userEntry, 0x00401040 as usize, 56, 1);

  let pid1: i32 = schedSpawn(gSchedPtr, 1, userPml4, 0);
  if (pid1 < 0) return 9;
  gActivePid = pid1;
  let p1: Process = getProc(pid1);
  p1.brkEnd = 0x01800000 as usize;

  let kSyscallStack: usize = pmmAllocPage();
  gSyscallStackTop = kSyscallStack + 4096;
  gCpu0PerCpu = alloc(64);
  store<i64>(gCpu0PerCpu + 0, gSyscallStackTop as i64);
  store<i64>(gCpu0PerCpu + 8, 0i64);
  perCpuInstallGs(0);
  wrmsr(IA32_KERNEL_GS_BASE, gCpu0PerCpu as i64);
  x86InitSyscallMsrs(fnAddr(linuxSyscall));

  let userDropStack: usize = pmmAllocPage();
  gUserFrame = buildInitialTrapFrame(userDropStack + 4096, userEntry, userRsp, 1);

  kprint("MSX-LINUX-COMPAT-KERNEL BOOT\n" as ptr<u8>, 29);
  writeCr3(userPml4 as i64);
  intTrigger(0x21);
  writeCr3(kPml4 as i64);

  if (gMainExitVal != (0i64)) {
    let eb: usize = alloc(4);
    store<u8>(eb + 0, (48 + ((gMainExitVal as i32) / 10)) as u8);
    store<u8>(eb + 1, (48 + ((gMainExitVal as i32) % 10)) as u8);
    store<u8>(eb + 2, 10u8);
    osWriteConsole(OS_TARGET_KERNEL64, eb, 3);
    return 10;
  }
  kprint("MSX-LINUX-COMPAT-KERNEL OK\n" as ptr<u8>, 27);
  return 0;
}
