// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86-64 DOS-like Kernel + COMMAND.ELF Shell:
//   - DI-wired boot (`diBootAll`, `@Provide`, `@Syscall` -> `diSyscallDispatch`)
//   - Dual VGA 80x25 Text Mode (0xB8000) + COM1 (0x3F8) console
//   - Dual PS/2 Keyboard (0x60) + COM1 RX input
//   - FAT32 DIR, TYPE, COPY, DEL, REN + PIT sleep/beep + foreground EXEC
import { alloc } from "../stage0/arena";
import { OS_TARGET_KERNEL64, osWriteConsole } from "../std/os/os";
import { KernelBootState, kernelBootX64 } from "../std/sys/rtos/kernel_boot";
import { idtLoad, idtSetGate, picRemap, pitInitHz } from "../std/sys/rtos/x86_idt";
import { pmmAllocPage, pmmFreePage, vmmCloneKernelPml4, vmmFreeUserSpace, vmmMapPage4k } from "../std/sys/mp/vmm";
import { buildInitialTrapFrame, elf64BuildLinuxStack, elf64LoadSegments } from "../std/sys/mp/elf_loader";
import {
  gdtInstallFull64,
  IA32_KERNEL_GS_BASE,
  lapicEnable,
  lapicEoi,
  lapicId,
  lapicTimerInit,
  perCpuInstallGs,
  smpBootAp,
  x86InitSyscallMsrs,
} from "../std/sys/rtos/x86_smp";
import { vgaClear, vgaWrite } from "../std/sys/drv/vga_text";
import { ps2Init, ps2PollChar } from "../std/sys/drv/ps2_kbd";
import { PciDev, pciEnableAndMapBar, pciFindByClass } from "../std/sys/drv/pci";
import {
  XhciDev,
  XhciTrb,
  XHCI_TRB_TRANSFER_EVENT,
  xhciBridgeHidTransferTrb,
  xhciInitAt,
  xhciMscInit,
  xhciPollEventTrb,
  xhciRequiredBytes,
} from "../std/sys/drv/xhci";
import { HidPs2State, hidPs2Init, hidPs2PollPresentEvent, hidPs2QueueBytes } from "../std/sys/drv/hid_ps2";
import { INPUT_EV_KEY_DOWN, PresentInputEvent } from "../std/present/input";
import { pcSpeakerBeep, pitSleepMs } from "../std/sys/rtos/pit";
import { virtioPciFindDevice, VirtqRing } from "../std/sys/drv/virtio";
import { VirtioBlkDev, virtioBlkInit } from "../std/sys/drv/virtio_blk";
import { VirtioNetDev, virtioNetInit, virtioNetPollRecv, virtioNetSendFrame } from "../std/sys/drv/virtio_net";
import { NvmeDev, nvmeInit, nvmeReadSector, nvmeWriteSector } from "../std/sys/drv/nvme";
import { AhciDev, ahciInitDev } from "../std/sys/drv/ahci";
import { BLK_KIND_AHCI, BLK_KIND_NVME, BLK_KIND_XHCI, BlockDev, blockInit, gptFindPartition } from "../std/sys/drv/block";
import {
  Fat32Fs,
  fat32Chdir,
  fat32ChdirPath,
  fat32DeleteFile,
  fat32ListDir,
  fat32ListDirLfn,
  fat32Mkdir,
  fat32Mount,
  fat32MountBlock,
  fat32ReadFile,
  fat32ReadFileLfn,
  fat32RenameFile,
  fat32Rmdir,
  fat32WriteFile,
  fat32WriteFileLfn,
} from "../std/fs/fat32";
import { fbClear, fbDrawGlyph8x16, vbeInit } from "../std/sys/drv/vbe_fb";
import { arabicShapeAndReorder } from "../std/text/arabic";
import { fontLookup8x16 } from "../std/text/font8x16";
import { ttfInit } from "../std/text/ttf";
import { glyphAtlasInit, ttfDrawText32 } from "../std/text/atlas";

let gBootPtr: usize = 0;
let gFatFs: usize = 0;
let gFatFsC: usize = 0;
let gFatFsD: usize = 0;
let gFatFsE: usize = 0;
let gCurDrive: i32 = 0;
let gKernelFrame: usize = 0;
let gUserFrame: usize = 0;
let gExecDepth: i32 = 0;
let gChildExitCode: i64 = 0;
let gShellExitCode: i64 = -1;
let gShellPml4: usize = 0;
let gCodePage: i32 = 437;
let gVbeReady: i32 = 0;
let gVbeLfb: usize = 0;
let gFbCol: i32 = 0;
let gFbRow: i32 = 0;
let gFbFgColor: i32 = 0x00FFFFFF;
let gGuiTermEnabled: i32 = 0;
let gGuiTermX: i32 = 0;
let gGuiTermY: i32 = 0;
let gLfnScratch: usize = 0;
let gArabicScratch: usize = 0;
let gArabicRunes: usize = 0;
let gGlyph16: usize = 0;
let gTtfReady: i32 = 0;
let gTtfFont: usize = 0;
let gTtfAtlas: usize = 0;
let gTtfDrawScr: usize = 0;
let gExecElfBuf: usize = 0;
let gExecN11: usize = 0;
let gNetDev: usize = 0;
let gNetFrame: usize = 0;
let gNetRxFrame: usize = 0;
let gNetDstMac: usize = 0;
let gLocalIp: i32 = 0x0A00020F; // 10.0.2.15
let gChildPml4: usize = 0;
let gChildBrk: usize = 0;
let gNvmeDev: usize = 0;
let gNvmeSecBuf: usize = 0;

const TASK_MAX: i32 = 8;
const TASK_FREE: i32 = 0;
const TASK_READY: i32 = 1;
const TASK_RUNNING: i32 = 2;
const TASK_ZOMBIE: i32 = 3;

const ABI_DOS: i32 = 0;
const ABI_LINUX: i32 = 1;
const IA32_FS_BASE: i32 = 0xC0000100 as i32;

struct Task {
  pid: i32;
  state: i32;
  abi: i32;
  pml4: usize;
  brk: usize;
  namePtr: usize;
  savedFrame: usize;
  kStackPage: usize;
  kStackTop: usize;
  fsBase: i64;
  parentSlot: i32;
  exitCode: i64;
  sharedPml4: i32;
}

const CPU_MAX: i32 = 8;

struct CpuState {
  currentTask: i32;
  switchingTask: i32;
  switchFromTask: i32;
  _pad: i32;
  userFrame: usize;
  kernelFrame: usize;
  childPml4: usize;
  childBrk: usize;
  perCpu: usize;
  syscallStackTop: usize;
  gdtBuf: usize;
  gdtrBuf: usize;
  tssBuf: usize;
  idtrBuf: usize;
  rsp0Top: usize;
}

let gTasks: usize = 0;
let gCurrentTask: i32 = 0;
let gNextPid: i32 = 1;
let gYieldTicks: i64 = 0;
let gTimerTicks: i64 = 0;
let gTimerPreemptEnabled: i32 = 0;
let gTaskIrqFrames: usize = 0;
let gSwitchingTask: i32 = 0;
let gSwitchFromTask: i32 = -1;
let gXhciDev: usize = 0;
let gXhciReady: i32 = 0;
let gXhciInitDone: i32 = 0;
let gXhciEvTrb: usize = 0;
let gXhciHidState: usize = 0;
let gXhciInEv: usize = 0;
let gOnlineCpus: i32 = 1;
let gApTicks: i64 = 0;
let gApTasksRun: i32 = 0;
let gApReadyPtr: usize = 0;
let gKernelLockPtr: usize = 0;
let gCpuStatePtr: usize = 0;

@isr_safe
function kernelSpinLock(lockPtr: usize): void {
  if (lockPtr == 0) return;
  while (atomicExchange<i32>(lockPtr, 1, 1) != 0) {
    ioBarrier();
  }
}

@isr_safe
function kernelSpinUnlock(lockPtr: usize): void {
  if (lockPtr == 0) return;
  atomicStore<i32>(lockPtr, 0, 2);
}

function kAlloc(sz: usize): usize {
  let lp: usize = gKernelLockPtr;
  kernelSpinLock(lp);
  let p: usize = alloc(sz);
  kernelSpinUnlock(lp);
  return p;
}

@isr_safe
function curCpuId(): i32 {
  if (gBootPtr == 0) return 0;
  return lapicId() & 7;
}

@isr_safe
function cpuSlot(cpu: i32): CpuState {
  return changetype<CpuState>(gCpuStatePtr + (((cpu & 7) * (sizeof(CpuState) as i32)) as usize));
}

@isr_safe
function currentTaskIdx(): i32 {
  if (gCpuStatePtr != 0) {
    return cpuSlot(curCpuId()).currentTask;
  }
  return gCurrentTask;
}

@isr_safe
function setCurrentTaskIdx(idx: i32): void {
  let c: i32 = curCpuId();
  if (gCpuStatePtr != 0) {
    cpuSlot(c).currentTask = idx;
  }
  if (c == 0) gCurrentTask = idx;
}

const FD_MAX: i32 = 8;
const FD_KIND_FILE: i32 = 0;
const FD_KIND_PIPE_R: i32 = 1;
const FD_KIND_PIPE_W: i32 = 2;
const FD_KIND_STDIO: i32 = 3;

struct FileDesc {
  used: i32;
  flags: i32;
  offset: i32;
  size: i32;
  dirty: i32;
  kind: i32;
  pipeId: i32;
  dataBuf: usize;
  name11: usize;
}

const PIPE_MAX: i32 = 8;
const PIPE_BUF_SIZE: i32 = 4096;

struct KernelPipe {
  used: i32;
  readPos: i32;
  writePos: i32;
  count: i32;
  readers: i32;
  writers: i32;
  buf: usize;
}

let gPipes: usize = 0;
let gFdTable: usize = 0;

function fdSlot(taskIdx: i32, fd: i32): FileDesc {
  return changetype<FileDesc>(gFdTable + (((taskIdx * FD_MAX + fd) * (sizeof(FileDesc) as i32)) as usize));
}

function fdClearTask(taskIdx: i32): void {
  if (gFdTable == 0) {
    gFdTable = kAlloc(((TASK_MAX * FD_MAX) as usize) * sizeof(FileDesc));
  }
  if (taskIdx < 0 || taskIdx >= TASK_MAX) return;
  for (let i: i32 = 0; i < FD_MAX; i++) {
    let f: FileDesc = fdSlot(taskIdx, i);
    f.used = 0;
    f.flags = 0;
    f.offset = 0;
    f.size = 0;
    f.dirty = 0;
    f.kind = FD_KIND_FILE;
    f.pipeId = -1;
  }
}

@isr_safe
function taskSlot(idx: i32): Task {
  return changetype<Task>(gTasks + ((idx * (sizeof(Task) as i32)) as usize));
}

function currentTaskAbi(): i32 {
  let cur: i32 = currentTaskIdx();
  if (gTasks != 0 && cur >= 0 && cur < TASK_MAX) {
    return taskSlot(cur).abi;
  }
  return ABI_DOS;
}

function taskSetName(t: Task, srcPtr: usize): void {
  if (t.namePtr == 0) t.namePtr = kAlloc(16);
  let i: i32 = 0;
  if (srcPtr != 0) {
    while (i < 15) {
      let ch: u8 = load<u8>(srcPtr + (i as usize));
      if (ch == (0 as u8)) break;
      store<u8>(t.namePtr + (i as usize), ch);
      i += 1;
    }
  }
  store<u8>(t.namePtr + (i as usize), 0 as u8);
}

function taskInitTable(shellPml4: usize): void {
  if (gTasks == 0) {
    gTasks = kAlloc((TASK_MAX as usize) * sizeof(Task));
  }
  for (let i: i32 = 0; i < TASK_MAX; i++) {
    let t: Task = taskSlot(i);
    t.pid = 0;
    t.state = TASK_FREE;
    t.abi = ABI_DOS;
    t.pml4 = 0;
    t.brk = 0;
    t.namePtr = 0;
    t.savedFrame = 0;
    t.kStackPage = 0;
    t.kStackTop = 0;
    t.fsBase = 0 as i64;
    t.parentSlot = -1;
    t.exitCode = 0 as i64;
    t.sharedPml4 = 0;
    fdClearTask(i);
  }
  let t0: Task = taskSlot(0);
  t0.pid = 1;
  t0.state = TASK_RUNNING;
  t0.abi = ABI_DOS;
  t0.pml4 = shellPml4;
  t0.brk = 0x00800000 as usize;
  t0.savedFrame = 0;
  t0.kStackPage = 0;
  t0.kStackTop = gBootPtr != 0 ? changetype<KernelBootState>(gBootPtr).syscallStackTop : 0;
  t0.fsBase = 0 as i64;
  t0.parentSlot = -1;
  t0.exitCode = 0 as i64;
  t0.sharedPml4 = 0;
  taskSetName(t0, "COMMAND.ELF" as ptr<u8> as usize);
  setCurrentTaskIdx(0);
  gNextPid = 2;
}

function taskAlloc(pml4: usize, brk: usize, namePtr: usize): i32 {
  if (gTasks == 0) return -1;
  let lk: usize = gKernelLockPtr != 0 ? (gKernelLockPtr + 4) : 0;
  kernelSpinLock(lk);
  for (let i: i32 = 0; i < TASK_MAX; i++) {
    let t: Task = taskSlot(i);
    if (t.state == TASK_FREE) {
      t.pid = gNextPid;
      gNextPid += 1;
      t.state = TASK_RUNNING;
      t.abi = ABI_DOS;
      t.pml4 = pml4;
      t.brk = brk;
      t.savedFrame = 0;
      t.kStackPage = 0;
      t.kStackTop = 0;
      t.fsBase = 0 as i64;
      t.parentSlot = -1;
      t.exitCode = 0 as i64;
      t.sharedPml4 = 0;
      fdClearTask(i);
      taskSetName(t, namePtr);
      kernelSpinUnlock(lk);
      return i;
    }
  }
  kernelSpinUnlock(lk);
  return -1;
}

function taskFree(idx: i32): void {
  if (gTasks == 0 || idx < 0 || idx >= TASK_MAX) return;
  let lk: usize = gKernelLockPtr != 0 ? (gKernelLockPtr + 4) : 0;
  kernelSpinLock(lk);
  let t: Task = taskSlot(idx);
  t.pid = 0;
  t.state = TASK_FREE;
  t.abi = ABI_DOS;
  t.pml4 = 0;
  t.brk = 0;
  t.savedFrame = 0;
  t.kStackPage = 0;
  t.kStackTop = 0;
  t.fsBase = 0 as i64;
  t.parentSlot = -1;
  t.exitCode = 0 as i64;
  t.sharedPml4 = 0;
  fdClearTask(idx);
  kernelSpinUnlock(lk);
}

struct BootBean { ok: i32; }
struct ConsoleBean { ok: i32; }
struct DiskBean { ok: i32; }

@Provide
fn provideBoot(): BootBean {
  gBootPtr = kernelBootX64(
    0x00A00000 as usize,
    4096,
    fnAddr(diSyscallDispatch),
    fnAddr(dosDropToUserIsr),
    fnAddr(dosExitUserIsr)
  );
  gKernelLockPtr = alloc(64);
  for (let i: i32 = 0; i < 64; i += 4) store<i32>(gKernelLockPtr + (i as usize), 0);
  let cpuBytes: usize = (CPU_MAX as usize) * sizeof(CpuState);
  gCpuStatePtr = alloc(cpuBytes);
  for (let i: usize = 0; i < cpuBytes; i += (8 as usize)) store<i64>(gCpuStatePtr + i, 0 as i64);
  for (let c: i32 = 0; c < CPU_MAX; c++) {
    let cs: CpuState = cpuSlot(c);
    cs.currentTask = -1;
    cs.switchFromTask = -1;
  }
  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  let c0: CpuState = cpuSlot(0);
  c0.currentTask = 0;
  c0.perCpu = bs.cpu0PerCpu;
  c0.syscallStackTop = bs.syscallStackTop;
  return changetype<BootBean>(alloc(8));
}

@Provide
fn provideConsole(): ConsoleBean {
  vgaClear();
  ps2Init(alloc(64));
  return changetype<ConsoleBean>(alloc(8));
}

@Provide
fn provideDisk(): DiskBean {
  let blkSlot: i32 = virtioPciFindDevice(0x1001);
  if (blkSlot >= 0) {
    let blkDev: usize = alloc(sizeof(VirtioBlkDev));
    let blkRing: usize = alloc(sizeof(VirtqRing));
    let rawBlkQ: usize = alloc(40960);
    let blkQMem: usize = (rawBlkQ + (4095 as usize)) & ((~(4095 as i64)) as usize);
    if (virtioBlkInit(blkDev, blkSlot, blkRing, blkQMem, alloc(64)) == 0) {
      gFatFsC = alloc(sizeof(Fat32Fs));
      fat32Mount(gFatFsC, blkDev, alloc(512));
      gFatFs = gFatFsC;
      gCurDrive = 0;
    }
  }
  return changetype<DiskBean>(alloc(8));
}

function mountDriveD(): void {
  if (gBootPtr == 0 || gFatFsD != 0) return;
  let secBuf: usize = alloc(512);
  let startLbaPtr: usize = alloc(8);
  let cntPtr: usize = alloc(8);

  if (ensureNvmeInit() == 0) {
    let blkD: usize = alloc(sizeof(BlockDev));
    blockInit(blkD, BLK_KIND_NVME, gNvmeDev, 0 as i64, 0 as i64);
    if (gptFindPartition(blkD, secBuf, 0, startLbaPtr, cntPtr) == 0) {
      blockInit(blkD, BLK_KIND_NVME, gNvmeDev, load<i64>(startLbaPtr), load<i64>(cntPtr));
    }
    let fsD: usize = alloc(sizeof(Fat32Fs));
    if (fat32MountBlock(fsD, blkD, alloc(512)) == 0) {
      gFatFsD = fsD;
      return;
    }
  }

  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  let activePml4: usize = gShellPml4 != 0 ? gShellPml4 : bs.kPml4;
  let ahciDev: usize = alloc(sizeof(AhciDev));
  let pciBuf: usize = alloc(64);
  let rawMem: usize = alloc(16384);
  let mem12k: usize = (rawMem + (4095 as usize)) & ((~(4095 as i64)) as usize);
  if (ahciInitDev(ahciDev, activePml4, bs.ecamBase, pciBuf, mem12k) == 0) {
    let blkD: usize = alloc(sizeof(BlockDev));
    blockInit(blkD, BLK_KIND_AHCI, ahciDev, 0 as i64, 0 as i64);
    if (gptFindPartition(blkD, secBuf, 0, startLbaPtr, cntPtr) == 0) {
      blockInit(blkD, BLK_KIND_AHCI, ahciDev, load<i64>(startLbaPtr), load<i64>(cntPtr));
    }
    let fsD: usize = alloc(sizeof(Fat32Fs));
    if (fat32MountBlock(fsD, blkD, alloc(512)) == 0) {
      gFatFsD = fsD;
    }
  }
}

function mountDriveE(): void {
  if (gBootPtr == 0 || gFatFsE != 0 || gXhciReady == 0 || gXhciDev == 0) return;
  if (xhciMscInit(gXhciDev) != 0) return;
  let secBuf: usize = alloc(512);
  let startLbaPtr: usize = alloc(8);
  let cntPtr: usize = alloc(8);
  let blkE: usize = alloc(sizeof(BlockDev));
  blockInit(blkE, BLK_KIND_XHCI, gXhciDev, 0 as i64, 0 as i64);
  if (gptFindPartition(blkE, secBuf, 0, startLbaPtr, cntPtr) == 0) {
    blockInit(blkE, BLK_KIND_XHCI, gXhciDev, load<i64>(startLbaPtr), load<i64>(cntPtr));
  }
  let fsE: usize = alloc(sizeof(Fat32Fs));
  if (fat32MountBlock(fsE, blkE, alloc(512)) == 0) {
    gFatFsE = fsE;
  }
}

function apSchedulerEntry(): void {
  lapicEnable();
  let cpu: i32 = curCpuId();
  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  if (gCpuStatePtr != 0) {
    let cs: CpuState = cpuSlot(cpu);
    if (cs.gdtBuf != 0 && cs.gdtrBuf != 0 && cs.tssBuf != 0 && cs.rsp0Top != 0) {
      gdtInstallFull64(cs.gdtBuf, cs.gdtrBuf, cs.tssBuf, cs.rsp0Top);
    }
    if (cs.idtrBuf != 0 && bs.idt != 0) {
      idtLoad(cs.idtrBuf, bs.idt, 4095);
    }
    writeCr3(bs.kPml4 as i64);
    perCpuInstallGs(0);
    if (cs.perCpu != 0) {
      wrmsr(IA32_KERNEL_GS_BASE, cs.perCpu as i64);
    }
    x86InitSyscallMsrs(fnAddr(diSyscallDispatch));
  }
  lapicTimerInit(0x20, 100000, 1);
  if (gApReadyPtr != 0) {
    volatileStore<i32>(gApReadyPtr, 1);
  }
  ioBarrier();
  sti();
  while (true) {
    gApTicks += 1;
    ioBarrier();
    if (gTasks != 0 && gCpuStatePtr != 0 && gExecDepth == 0) {
      let lk: usize = gKernelLockPtr != 0 ? (gKernelLockPtr + 4) : 0;
      let picked: i32 = -1;
      let pickedFrame: usize = 0;
      let pickedPml4: usize = 0;
      let pickedFsBase: i64 = 0 as i64;
      kernelSpinLock(lk);
      for (let cand: i32 = 1; cand < TASK_MAX; cand++) {
        let t: Task = taskSlot(cand);
        if (t.state == TASK_READY && t.savedFrame != 0) {
          t.state = TASK_RUNNING;
          gApTasksRun += 1;
          let cs: CpuState = cpuSlot(cpu);
          cs.currentTask = cand;
          cs.userFrame = t.savedFrame;
          cs.childPml4 = t.pml4;
          cs.childBrk = t.brk;
          cs.switchingTask = 0;
          cs.switchFromTask = -1;
          if (cs.perCpu != 0) {
            let stTop: usize = t.kStackTop != 0 ? t.kStackTop : cs.syscallStackTop;
            store<i64>(cs.perCpu + 0, stTop as i64);
          }
          picked = cand;
          pickedFrame = t.savedFrame;
          pickedPml4 = t.pml4;
          pickedFsBase = t.fsBase;
          break;
        }
      }
      kernelSpinUnlock(lk);
      if (picked >= 0 && pickedFrame != 0 && pickedPml4 != 0) {
        let cs2: CpuState = cpuSlot(cpu);
        if (cs2.perCpu != 0) {
          wrmsr(IA32_KERNEL_GS_BASE, cs2.perCpu as i64);
        }
        wrmsr(IA32_FS_BASE, pickedFsBase);
        writeCr3(pickedPml4 as i64);
        intTrigger(0x21);
        writeCr3(bs.kPml4 as i64);
        kernelSpinLock(lk);
        if (cs2.currentTask >= 0 && cs2.currentTask < TASK_MAX) {
          taskSlot(cs2.currentTask).state = TASK_ZOMBIE;
        }
        cs2.currentTask = -1;
        kernelSpinUnlock(lk);
      }
    }
    for (let d: i32 = 0; d < 50000; d++) {
      ioBarrier();
    }
  }
}

function initSmpScheduler(): void {
  if (gBootPtr == 0) return;
  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  if (bs.idt != 0) {
    idtSetGate(bs.idt, 32, fnAddr(timerPreemptIsr), 0x8E as u8);
  }
  lapicEnable();
  let bspId: i32 = lapicId();
  gOnlineCpus = 1;
  if (gApReadyPtr == 0) gApReadyPtr = kAlloc(8);
  for (let apId: i32 = 0; apId < 4; apId++) {
    if (apId == bspId) continue;
    volatileStore<i32>(gApReadyPtr, 0);
    ioBarrier();
    let apStack: usize = pmmAllocPage();
    if (apStack == 0) break;
    if (gCpuStatePtr != 0) {
      let cs: CpuState = cpuSlot(apId);
      cs.currentTask = -1;
      cs.switchFromTask = -1;
      cs.gdtBuf = kAlloc(64);
      cs.gdtrBuf = kAlloc(16);
      cs.tssBuf = kAlloc(128);
      cs.idtrBuf = kAlloc(16);
      cs.perCpu = kAlloc(64);
      let apRsp0Page: usize = pmmAllocPage();
      let apSysPage: usize = pmmAllocPage();
      cs.rsp0Top = apRsp0Page != 0 ? (apRsp0Page + (4096 as usize)) : 0;
      cs.syscallStackTop = apSysPage != 0 ? (apSysPage + (4096 as usize)) : 0;
      if (cs.perCpu != 0) {
        store<i64>(cs.perCpu + 0, cs.syscallStackTop as i64);
        store<i64>(cs.perCpu + 8, 0 as i64);
      }
    }
    smpBootAp(apId, fnAddr(apSchedulerEntry), apStack + 4096);
    let ok: i32 = 0;
    for (let w: i32 = 0; w < 500000; w++) {
      if (volatileLoad<i32>(gApReadyPtr) != 0) {
        ok = 1;
        break;
      }
      ioBarrier();
    }
    if (ok != 0) {
      gOnlineCpus += 1;
    } else {
      pmmFreePage(apStack);
      break;
    }
  }
}

@interrupt
fn dosDropToUserIsr(frame: usize): usize {
  let cpu: i32 = curCpuId();
  if (gCpuStatePtr != 0) {
    let cs: CpuState = cpuSlot(cpu);
    let uf: usize = cs.userFrame;
    if (cs.switchingTask != 0) {
      if (gTasks != 0 && cs.switchFromTask >= 0 && cs.switchFromTask < TASK_MAX) {
        taskSlot(cs.switchFromTask).savedFrame = frame;
      }
      cs.switchingTask = 0;
      cs.switchFromTask = -1;
      if (cpu == 0) { gSwitchingTask = 0; gSwitchFromTask = -1; }
      if (uf != 0) {
        let rf: i64 = load<i64>(uf + (136 as usize));
        if (gTimerPreemptEnabled != 0) {
          store<i64>(uf + (136 as usize), rf | (0x200 as i64));
        } else {
          store<i64>(uf + (136 as usize), rf & (~(0x200 as i64)));
        }
      }
      return uf;
    }
    cs.kernelFrame = frame;
    if (cpu == 0) gKernelFrame = frame;
    if (uf != 0) {
      let rf: i64 = load<i64>(uf + (136 as usize));
      if (gTimerPreemptEnabled != 0) {
        store<i64>(uf + (136 as usize), rf | (0x200 as i64));
      } else {
        store<i64>(uf + (136 as usize), rf & (~(0x200 as i64)));
      }
    }
    return uf;
  }
  if (gSwitchingTask != 0) {
    if (gTasks != 0 && gSwitchFromTask >= 0 && gSwitchFromTask < TASK_MAX) {
      taskSlot(gSwitchFromTask).savedFrame = frame;
    }
    gSwitchingTask = 0;
    gSwitchFromTask = -1;
    if (gUserFrame != 0) {
      let rf: i64 = load<i64>(gUserFrame + (136 as usize));
      if (gTimerPreemptEnabled != 0) {
        store<i64>(gUserFrame + (136 as usize), rf | (0x200 as i64));
      } else {
        store<i64>(gUserFrame + (136 as usize), rf & (~(0x200 as i64)));
      }
    }
    return gUserFrame;
  }
  gKernelFrame = frame;
  if (gUserFrame != 0) {
    let rf: i64 = load<i64>(gUserFrame + (136 as usize));
    if (gTimerPreemptEnabled != 0) {
      store<i64>(gUserFrame + (136 as usize), rf | (0x200 as i64));
    } else {
      store<i64>(gUserFrame + (136 as usize), rf & (~(0x200 as i64)));
    }
  }
  return gUserFrame;
}

@interrupt
fn timerPreemptIsr(frame: usize): usize {
  let cpu: i32 = curCpuId();
  if (cpu == 0) {
    gTimerTicks += 1;
    outb(0x20, 0x20 as u8);
  } else {
    gApTicks += 1;
    lapicEoi();
  }
  ioBarrier();

  if (gTimerPreemptEnabled == 0 || gTasks == 0 || gExecDepth != 0) {
    return frame;
  }
  let csReg: i64 = load<i64>(frame + (128 as usize));
  if ((csReg & (3 as i64)) != (3 as i64)) {
    return frame;
  }
  let curIdx: i32 = currentTaskIdx();
  if (curIdx < 0 || curIdx >= TASK_MAX) {
    return frame;
  }

  let lk: usize = gKernelLockPtr != 0 ? (gKernelLockPtr + 4) : 0;
  kernelSpinLock(lk);
  for (let step: i32 = 1; step < TASK_MAX; step++) {
    let cand: i32 = (curIdx + step) % TASK_MAX;
    if (cpu != 0 && cand == 0) continue;
    let t: Task = taskSlot(cand);
    if (t.state == TASK_READY && t.savedFrame != 0) {
      let prev: i32 = curIdx;
      let cur: Task = taskSlot(prev);
      let curBrk: usize = gCpuStatePtr != 0 ? cpuSlot(cpu).childBrk : gChildBrk;
      if (curBrk != 0) cur.brk = curBrk;
      if (gTaskIrqFrames != 0) {
        let tfDst: usize = gTaskIrqFrames + ((prev * 160) as usize);
        for (let q: i32 = 0; q < 20; q++) {
          store<i64>(tfDst + ((q * 8) as usize), load<i64>(frame + ((q * 8) as usize)));
        }
        cur.savedFrame = tfDst;
      } else {
        cur.savedFrame = frame;
      }
      if (cur.state == TASK_RUNNING) cur.state = TASK_READY;
      t.state = TASK_RUNNING;
      setCurrentTaskIdx(cand);
      if (cpu == 0) {
        gUserFrame = t.savedFrame;
        gChildPml4 = t.pml4;
        gChildBrk = t.brk;
      }
      if (gCpuStatePtr != 0) {
        let cs: CpuState = cpuSlot(cpu);
        cs.userFrame = t.savedFrame;
        cs.childPml4 = t.pml4;
        cs.childBrk = t.brk;
      }
      let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
      let perCpuPtr: usize = gCpuStatePtr != 0 ? cpuSlot(cpu).perCpu : bs.cpu0PerCpu;
      let defSysTop: usize = gCpuStatePtr != 0 ? cpuSlot(cpu).syscallStackTop : bs.syscallStackTop;
      if (t.kStackTop != 0) {
        store<i64>(perCpuPtr + 0, t.kStackTop as i64);
      } else {
        store<i64>(perCpuPtr + 0, defSysTop as i64);
      }
      wrmsr(IA32_KERNEL_GS_BASE, perCpuPtr as i64);
      wrmsr(IA32_FS_BASE, t.fsBase);
      writeCr3(t.pml4 as i64);
      let nextRf: i64 = load<i64>(t.savedFrame + (136 as usize));
      store<i64>(t.savedFrame + (136 as usize), nextRf | (0x200 as i64));
      kernelSpinUnlock(lk);
      return t.savedFrame;
    }
  }
  kernelSpinUnlock(lk);
  return frame;
}

function initTimerPreempt(): void {
  if (gBootPtr == 0 || gTimerPreemptEnabled != 0) return;
  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  if (gTaskIrqFrames == 0) {
    gTaskIrqFrames = alloc((TASK_MAX * 160) as usize);
  }
  picRemap(0x20, 0x28);
  pitInitHz(100);
  idtSetGate(bs.idt, 32, fnAddr(timerPreemptIsr), 0x8E as u8);
  outb(0x21, 0xFE as u8);
  outb(0xA1, 0xFF as u8);
  ioBarrier();
  gTimerPreemptEnabled = 1;
}

function initXhci(): void {
  if (gBootPtr == 0 || gXhciInitDone != 0) return;
  gXhciInitDone = 1;
  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  let activePml4: usize = gShellPml4 != 0 ? gShellPml4 : bs.kPml4;
  let pciDev: usize = alloc(sizeof(PciDev));
  if (pciFindByClass(bs.ecamBase, 0x0C, 0x03, 0x30, pciDev) != 1) return;
  let barSizeOut: usize = alloc(8);
  let mmioBase: usize = pciEnableAndMapBar(activePml4, pciDev, 0, barSizeOut);
  if (mmioBase == 0) return;
  let xd: usize = alloc(sizeof(XhciDev));
  let ringBytes: i32 = xhciRequiredBytes(16);
  let rawRing: usize = alloc((ringBytes + 4096) as usize);
  let ringMem: usize = (rawRing + (4095 as usize)) & ((~(4095 as i64)) as usize);
  if (xhciInitAt(xd, mmioBase, ringMem, 16) != 0) return;
  gXhciEvTrb = alloc(sizeof(XhciTrb));
  gXhciHidState = alloc(sizeof(HidPs2State));
  hidPs2Init(gXhciHidState, alloc(hidPs2QueueBytes()), 640, 480);
  gXhciInEv = alloc(sizeof(PresentInputEvent));
  gXhciDev = xd;
  gXhciReady = 1;
}

function xhciPollChar(): i32 {
  if (gXhciReady == 0 || gXhciDev == 0 || gXhciEvTrb == 0) return 0;
  if (xhciPollEventTrb(gXhciDev, gXhciEvTrb) == 1) {
    let evTrb: XhciTrb = changetype<XhciTrb>(gXhciEvTrb);
    let trbType: i32 = (evTrb.control >> 10) & 0x3F;
    if (trbType == XHCI_TRB_TRANSFER_EVENT && evTrb.paramLo != 0 && gXhciHidState != 0) {
      xhciBridgeHidTransferTrb(gXhciDev, (evTrb.paramLo as i64) as usize, gXhciHidState, 0);
    }
  }
  if (gXhciHidState != 0 && gXhciInEv != 0) {
    if (hidPs2PollPresentEvent(gXhciHidState, gXhciInEv, gTimerTicks) == 1) {
      let inEv: PresentInputEvent = changetype<PresentInputEvent>(gXhciInEv);
      if (inEv.kind == INPUT_EV_KEY_DOWN) {
        let k: i32 = inEv.keyOrBtn;
        if (k >= 30 && k <= 55) return 97 + (k - 30);
        if (k == 40) return 10;
        if (k == 42) return 8;
        if (k == 44) return 32;
      }
    }
  }
  return 0;
}

@interrupt
fn dosExitUserIsr(frame: usize): usize {
  if (gCpuStatePtr != 0) {
    return cpuSlot(curCpuId()).kernelFrame;
  }
  return gKernelFrame;
}

function strLenZMax(p: usize, maxN: i32): i32 {
  let n: i32 = 0;
  while (n < maxN && load<u8>(p + (n as usize)) != (0 as u8)) n += 1;
  return n;
}

function isLfnPath(p: usize, len: i32): bool {
  if (len > 12) return true;
  for (let i: i32 = 0; i < len; i++) {
    if ((load<u8>(p + (i as usize)) as i32) >= 128) return true;
  }
  return false;
}

function fbScrollUp(): void {
  if (gVbeLfb == 0) return;
  let rowBytes: i32 = 640 * 4 * 16;
  let copyBytes: i32 = rowBytes * 29;
  for (let i: i32 = 0; i < copyBytes; i += 8) {
    store<i64>(gVbeLfb + (i as usize), load<i64>(gVbeLfb + ((i + rowBytes) as usize)));
  }
  let botBase: usize = gVbeLfb + (copyBytes as usize);
  for (let i: i32 = 0; i < rowBytes; i += 4) {
    store<i32>(botBase + (i as usize), 0x00001020);
  }
  gFbRow = 29;
}

function fbAdvanceRow(): void {
  gFbCol = 0;
  gFbRow += 1;
  if (gFbRow >= 30) fbScrollUp();
}

function ansiColorFromCode(c: i32): i32 {
  if (c == 0 || c == 37 || c == 39) return 0x00FFFFFF;
  if (c == 30) return 0x00000000;
  if (c == 31 || c == 91) return 0x00FF5555;
  if (c == 32 || c == 92) return 0x0055FF55;
  if (c == 33 || c == 93) return 0x00FFFF55;
  if (c == 34 || c == 94) return 0x005555FF;
  if (c == 35 || c == 95) return 0x00FF55FF;
  if (c == 36 || c == 96) return 0x0055FFFF;
  return 0x00FFFFFF;
}

function fbRenderLine(ptr: usize, len: i32): void {
  if (gVbeReady == 0) return;
  if (gTtfReady != 0 && gVbeLfb != 0) {
    if (gTtfDrawScr == 0) gTtfDrawScr = alloc(8192);
    // Strip/apply ANSI CSI sequences and wrap/scroll proportionally
    let cleanBuf: usize = gTtfDrawScr + 6144;
    let cLen: i32 = 0;
    let i: i32 = 0;
    while (i < len && cLen < 255) {
      let ch: i32 = load<u8>(ptr + (i as usize)) as i32;
      if (ch == 27 && i + 1 < len && load<u8>(ptr + ((i + 1) as usize)) == (91 as u8)) {
        let p: i32 = i + 2;
        let val: i32 = 0;
        while (p < len) {
          let c: i32 = load<u8>(ptr + (p as usize)) as i32;
          if (c >= 48 && c <= 57) { val = val * 10 + (c - 48); p += 1; }
          else if (c == 59) { gFbFgColor = ansiColorFromCode(val); val = 0; p += 1; }
          else {
            if (c == 109) gFbFgColor = ansiColorFromCode(val);
            else if (c == 74 && val == 2) { fbClear(0x00001020); gFbCol = 0; gFbRow = 0; }
            else if (c == 72) { gFbCol = 0; gFbRow = 0; }
            p += 1; break;
          }
        }
        i = p; continue;
      }
      store<u8>(cleanBuf + (cLen as usize), ch as u8);
      cLen += 1; i += 1;
    }
    if (cLen > 0) {
      let nextX: i32 = ttfDrawText32(
        gTtfAtlas, gVbeLfb, 640 * 4, 640, 480,
        gFbCol * 8, gFbRow * 16, cleanBuf, cLen,
        (gCodePage == 720 || isLfnPath(cleanBuf, cLen)) ? 1 : 0,
        gFbFgColor, gTtfDrawScr
      );
      gFbCol = nextX / 8;
      if (gFbCol >= 80 || load<u8>(cleanBuf + ((cLen - 1) as usize)) == (10 as u8)) {
        fbAdvanceRow();
      }
    }
    return;
  }
  if (gArabicScratch == 0) gArabicScratch = alloc(1024);
  if (gArabicRunes == 0) gArabicRunes = alloc(512);
  if (gGlyph16 == 0) gGlyph16 = alloc(16);
  if (gCodePage == 720 || isLfnPath(ptr, len)) {
    let nRunes: i32 = arabicShapeAndReorder(ptr, len, gArabicRunes, 128, 1, gArabicScratch);
    for (let i: i32 = 0; i < nRunes; i++) {
      let cp: i32 = load<i32>(gArabicRunes + ((i * 4) as usize));
      if (cp == 10) { fbAdvanceRow(); continue; }
      if (cp == 13) { gFbCol = 0; continue; }
      fontLookup8x16(cp, gGlyph16);
      fbDrawGlyph8x16(gFbCol, gFbRow, gGlyph16, gFbFgColor, 0x00001020);
      gFbCol += 1;
      if (gFbCol >= 80) fbAdvanceRow();
    }
    return;
  }
  let idx: i32 = 0;
  while (idx < len) {
    let ch: i32 = load<u8>(ptr + (idx as usize)) as i32;
    if (ch == 27 && idx + 1 < len && load<u8>(ptr + ((idx + 1) as usize)) == (91 as u8)) {
      // Parse ANSI CSI escape sequence: \x1b[<param><cmd>
      let p: i32 = idx + 2;
      let val: i32 = 0;
      while (p < len) {
        let c: i32 = load<u8>(ptr + (p as usize)) as i32;
        if (c >= 48 && c <= 57) { val = val * 10 + (c - 48); p += 1; }
        else if (c == 59) { gFbFgColor = ansiColorFromCode(val); val = 0; p += 1; }
        else {
          if (c == 109) gFbFgColor = ansiColorFromCode(val); // 'm' SGR
          else if (c == 74 && val == 2) { fbClear(0x00001020); gFbCol = 0; gFbRow = 0; } // 'J' ED
          else if (c == 72) { gFbCol = 0; gFbRow = 0; } // 'H' CUP home
          p += 1;
          break;
        }
      }
      idx = p;
      continue;
    }
    if (ch == 10) { fbAdvanceRow(); idx += 1; continue; }
    if (ch == 13) { gFbCol = 0; idx += 1; continue; }
    if (ch == 8) { if (gFbCol > 0) gFbCol -= 1; idx += 1; continue; }
    fontLookup8x16(ch, gGlyph16);
    fbDrawGlyph8x16(gFbCol, gFbRow, gGlyph16, gFbFgColor, 0x00001020);
    gFbCol += 1;
    if (gFbCol >= 80) fbAdvanceRow();
    idx += 1;
  }
}

function guiTermScrollUp(): void {
  if (gVbeLfb == 0) return;
  let lineBytes: i32 = 640 * 4 * 16;
  let copyBytes: i32 = lineBytes * 29;
  for (let i: i32 = 0; i < copyBytes; i += 8) {
    store<i64>(gVbeLfb + (i as usize), load<i64>(gVbeLfb + ((i + lineBytes) as usize)));
  }
  let botBase: usize = gVbeLfb + (copyBytes as usize);
  for (let i: i32 = 0; i < lineBytes; i += 4) {
    store<i32>(botBase + (i as usize), 0x00001020);
  }
  gGuiTermY = 29 * 16;
}

function guiTermNewLine(): void {
  gGuiTermX = 0;
  gGuiTermY += 16;
  if (gGuiTermY >= 480) {
    guiTermScrollUp();
  }
}

function guiTermWrite(ptr: usize, len: i32): void {
  if (gGuiTermEnabled == 0 || gVbeLfb == 0 || gTtfReady == 0 || ptr == 0 || len <= 0) return;
  if (gTtfDrawScr == 0) gTtfDrawScr = kAlloc(8192);
  let cleanBuf: usize = gTtfDrawScr + 6144;
  let cLen: i32 = 0;
  let i: i32 = 0;
  while (i < len) {
    let ch: i32 = load<u8>(ptr + (i as usize)) as i32;
    if (ch == 27 && i + 1 < len && load<u8>(ptr + ((i + 1) as usize)) == (91 as u8)) {
      if (cLen > 0) {
        if (gGuiTermY >= 480) guiTermScrollUp();
        gGuiTermX = ttfDrawText32(
          gTtfAtlas, gVbeLfb, 640 * 4, 640, 480,
          gGuiTermX, gGuiTermY, cleanBuf, cLen,
          (gCodePage == 720 || isLfnPath(cleanBuf, cLen)) ? 1 : 0,
          gFbFgColor, gTtfDrawScr
        );
        cLen = 0;
        if (gGuiTermX >= 632) guiTermNewLine();
      }
      let p: i32 = i + 2;
      let val: i32 = 0;
      while (p < len) {
        let c: i32 = load<u8>(ptr + (p as usize)) as i32;
        if (c >= 48 && c <= 57) { val = val * 10 + (c - 48); p += 1; }
        else if (c == 59) { gFbFgColor = ansiColorFromCode(val); val = 0; p += 1; }
        else {
          if (c == 109) gFbFgColor = ansiColorFromCode(val);
          else if (c == 74 && val == 2) {
            for (let k: i32 = 0; k < 640 * 480 * 4; k += 4) store<i32>(gVbeLfb + (k as usize), 0x00001020);
            gGuiTermX = 0;
            gGuiTermY = 0;
          } else if (c == 72) {
            gGuiTermX = 0;
            gGuiTermY = 0;
          }
          p += 1;
          break;
        }
      }
      i = p;
      continue;
    }
    if (ch == 10 || ch == 13 || ch == 8 || cLen >= 80) {
      if (cLen > 0) {
        if (gGuiTermY >= 480) guiTermScrollUp();
        gGuiTermX = ttfDrawText32(
          gTtfAtlas, gVbeLfb, 640 * 4, 640, 480,
          gGuiTermX, gGuiTermY, cleanBuf, cLen,
          (gCodePage == 720 || isLfnPath(cleanBuf, cLen)) ? 1 : 0,
          gFbFgColor, gTtfDrawScr
        );
        cLen = 0;
        if (gGuiTermX >= 632) guiTermNewLine();
      }
      if (ch == 10) { guiTermNewLine(); i += 1; continue; }
      if (ch == 13) { gGuiTermX = 0; i += 1; continue; }
      if (ch == 8) {
        if (gGuiTermX >= 8) gGuiTermX -= 8; else gGuiTermX = 0;
        i += 1;
        continue;
      }
    }
    store<u8>(cleanBuf + (cLen as usize), ch as u8);
    cLen += 1;
    i += 1;
  }
  if (cLen > 0) {
    if (gGuiTermY >= 480) guiTermScrollUp();
    gGuiTermX = ttfDrawText32(
      gTtfAtlas, gVbeLfb, 640 * 4, 640, 480,
      gGuiTermX, gGuiTermY, cleanBuf, cLen,
      (gCodePage == 720 || isLfnPath(cleanBuf, cLen)) ? 1 : 0,
      gFbFgColor, gTtfDrawScr
    );
    if (gGuiTermX >= 632) guiTermNewLine();
  }
}

function dosConsoleOut(ptr: usize, len: i32): void {
  if (ptr == 0 || len <= 0) return;
  vgaWrite(ptr, len);
  osWriteConsole(OS_TARGET_KERNEL64, ptr, len);
  if (gGuiTermEnabled != 0) {
    guiTermWrite(ptr, len);
  } else {
    fbRenderLine(ptr, len);
  }
}

function toUpperAscii(ch: i32): i32 {
  if (ch >= 97 && ch <= 122) return ch - 32;
  return ch;
}

function normalizeName83(pathPtr: usize, out11: usize): void {
  for (let i: i32 = 0; i < 11; i++) store<u8>(out11 + (i as usize), 32 as u8);
  let p: usize = pathPtr;
  if (load<u8>(p) == (47 as u8) || load<u8>(p) == (92 as u8)) p += 1;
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

function dosReadKeyRaw(): i64 {
  while (true) {
    if (((inb(0x3FD) as i32) & 0x01) != 0) {
      return (inb(0x3F8) as i32) as i64;
    }
    let pk: i32 = ps2PollChar();
    if (pk != 0) return pk as i64;
    if (gXhciReady != 0) {
      let xk: i32 = xhciPollChar();
      if (xk != 0) return xk as i64;
    }
    ioBarrier();
  }
  return 0 as i64;
}

function dosWriteRaw(ptr: i64, len: i64): i64 {
  dosConsoleOut(ptr as usize, len as i32);
  if (gExecDepth > 0) {
    let brkCh: i32 = 0;
    if ((inb(0x3F8 + 5) & (1 as u8)) != (0 as u8)) brkCh = inb(0x3F8) as i32;
    else brkCh = ps2PollChar();
    if (brkCh == 3) {
      dosConsoleOut("^C\n" as ptr<u8> as usize, 3);
      gChildExitCode = -130 as i64;
      intTrigger(0x22);
    }
  }
  return len;
}

@Syscall(0)
fn scReadKey(a0: i64, a1: i64, a2: i64): i64 {
  if (currentTaskAbi() == ABI_LINUX) return linuxShimRead(a0, a1, a2);
  return dosReadKeyRaw();
}

@Syscall(1)
fn scWrite(a0: i64, a1: i64, a2: i64): i64 {
  if (currentTaskAbi() == ABI_LINUX) return linuxShimWrite(a0, a1, a2);
  return dosWriteRaw(a0, a1);
}

@Syscall(2)
fn scReadFile(pathPtr: i64, outBuf: i64, maxLen: i64): i64 {
  if (gFatFs == 0 || pathPtr == (0 as i64)) return -1 as i64;
  let plen: i32 = strLenZMax(pathPtr as usize, 128);
  if (isLfnPath(pathPtr as usize, plen)) {
    if (gLfnScratch == 0) gLfnScratch = alloc(256);
    return fat32ReadFileLfn(gFatFs, pathPtr as usize, plen, outBuf as usize, maxLen as i32, gLfnScratch) as i64;
  }
  let n11: usize = alloc(16);
  normalizeName83(pathPtr as usize, n11);
  return fat32ReadFile(gFatFs, n11, outBuf as usize, maxLen as i32) as i64;
}

@Syscall(3)
fn scWriteFile(pathPtr: i64, dataPtr: i64, len: i64): i64 {
  if (currentTaskAbi() == ABI_LINUX) return linuxShimClose(pathPtr);
  if (gFatFs == 0 || pathPtr == (0 as i64)) return -1 as i64;
  let plen: i32 = strLenZMax(pathPtr as usize, 128);
  if (isLfnPath(pathPtr as usize, plen)) {
    if (gLfnScratch == 0) gLfnScratch = alloc(256);
    return fat32WriteFileLfn(gFatFs, pathPtr as usize, plen, dataPtr as usize, len as i32, gLfnScratch) as i64;
  }
  let n11: usize = alloc(16);
  normalizeName83(pathPtr as usize, n11);
  return fat32WriteFile(gFatFs, n11, dataPtr as usize, len as i32) as i64;
}

@Syscall(4)
fn scDir(outBuf: i64, maxLen: i64): i64 {
  if (gFatFs == 0) return -1 as i64;
  if (gLfnScratch == 0) gLfnScratch = alloc(256);
  return fat32ListDirLfn(gFatFs, outBuf as usize, maxLen as i32, gLfnScratch) as i64;
}

@Syscall(5)
fn scDelete(pathPtr: i64, statBuf: i64): i64 {
  if (currentTaskAbi() == ABI_LINUX) return linuxShimFstat(pathPtr, statBuf);
  if (gFatFs == 0 || pathPtr == (0 as i64)) return -1 as i64;
  let n11: usize = alloc(16);
  normalizeName83(pathPtr as usize, n11);
  return fat32DeleteFile(gFatFs, n11) as i64;
}

@Syscall(6)
fn scRename(oldPtr: i64, newPtr: i64): i64 {
  if (gFatFs == 0 || oldPtr == (0 as i64) || newPtr == (0 as i64)) return -1 as i64;
  let o11: usize = alloc(16);
  let n11: usize = alloc(16);
  normalizeName83(oldPtr as usize, o11);
  normalizeName83(newPtr as usize, n11);
  return fat32RenameFile(gFatFs, o11, n11) as i64;
}

function readElfFromFat(pathPtr: i64): i32 {
  if (gFatFs == 0 || pathPtr == (0 as i64)) return -1;
  if (gExecN11 == 0) gExecN11 = alloc(16);
  if (gExecElfBuf == 0) gExecElfBuf = alloc(65536);
  let plen: i32 = strLenZMax(pathPtr as usize, 128);
  if (isLfnPath(pathPtr as usize, plen)) {
    if (gLfnScratch == 0) gLfnScratch = alloc(256);
    return fat32ReadFileLfn(gFatFs, pathPtr as usize, plen, gExecElfBuf, 65536, gLfnScratch);
  }
  normalizeName83(pathPtr as usize, gExecN11);
  return fat32ReadFile(gFatFs, gExecN11, gExecElfBuf, 65536);
}

function vmmTranslateVa(pml4: usize, va: usize): usize {
  let mask: i64 = 0x000FFFFFFFFFF000 as i64;
  let v: i64 = va as i64;
  let e4: i64 = load<i64>(pml4 + ((((v >> (39 as i64)) & (0x1FF as i64)) * (8 as i64)) as usize));
  if ((e4 & (1 as i64)) == (0 as i64)) return 0;
  let pdpt: usize = (e4 & mask) as usize;
  let e3: i64 = load<i64>(pdpt + ((((v >> (30 as i64)) & (0x1FF as i64)) * (8 as i64)) as usize));
  if ((e3 & (1 as i64)) == (0 as i64)) return 0;
  if ((e3 & (0x80 as i64)) != (0 as i64)) return ((e3 & mask) as usize) + (va & (0x3FFFFFFF as usize));
  let pd: usize = (e3 & mask) as usize;
  let e2: i64 = load<i64>(pd + ((((v >> (21 as i64)) & (0x1FF as i64)) * (8 as i64)) as usize));
  if ((e2 & (1 as i64)) == (0 as i64)) return 0;
  if ((e2 & (0x80 as i64)) != (0 as i64)) return ((e2 & mask) as usize) + (va & (0x1FFFFF as usize));
  let pt: usize = (e2 & mask) as usize;
  let e1: i64 = load<i64>(pt + ((((v >> (12 as i64)) & (0x1FF as i64)) * (8 as i64)) as usize));
  if ((e1 & (1 as i64)) == (0 as i64)) return 0;
  return ((e1 & mask) as usize) + (va & (4095 as usize));
}

function elf64LoadAtBias(buf: usize, len: i32, pml4: usize, bias: usize, outPhdrVa: usize): usize {
  if (buf == 0 || len < 64 || pml4 == 0) return 0;
  if (load<u8>(buf + 0) != (0x7F as u8) || load<u8>(buf + 1) != (0x45 as u8) ||
      load<u8>(buf + 2) != (0x4C as u8) || load<u8>(buf + 3) != (0x46 as u8)) return 0;
  if (load<u8>(buf + 4) != (2 as u8)) return 0;
  let rawEntry: usize = load<i64>(buf + 24) as usize;
  let phoff: i64 = load<i64>(buf + 32);
  let phentsize: i32 = (load<u8>(buf + 54) as i32) | ((load<u8>(buf + 55) as i32) << 8);
  let phnum: i32 = (load<u8>(buf + 56) as i32) | ((load<u8>(buf + 57) as i32) << 8);
  if (phoff <= 0 || phentsize < 56) return 0;

  let phdrVa: usize = bias + (phoff as usize);
  let dynOff: i64 = 0 as i64;
  let dynSz: i64 = 0 as i64;

  for (let i: i32 = 0; i < phnum; i++) {
    let offI: i32 = (phoff as i32) + i * phentsize;
    if (offI < 0 || offI + 56 > len) break;
    let ph: usize = buf + (offI as usize);
    let pType: i32 = load<i32>(ph + 0);
    let pOffset: i64 = load<i64>(ph + 8);
    let pVaddr: i64 = load<i64>(ph + 16);
    let pFilesz: i64 = load<i64>(ph + 32);
    let pMemsz: i64 = load<i64>(ph + 40);

    if (pType == 2) { // PT_DYNAMIC
      dynOff = pOffset;
      dynSz = pFilesz;
      continue;
    }
    if (pType != 1 || pMemsz <= 0) continue; // PT_LOAD

    let adjVa: i64 = pVaddr + (bias as i64);
    if (phoff >= pOffset && phoff < pOffset + pFilesz) {
      phdrVa = (adjVa + (phoff - pOffset)) as usize;
    }

    let pageVa: i64 = adjVa & ~(4095 as i64);
    let segEnd: i64 = adjVa + pMemsz;
    let fileEnd: i64 = adjVa + pFilesz;
    while (pageVa < segEnd) {
      let physPage: usize = pmmAllocPage();
      if (physPage == 0) return 0;
      for (let z: usize = 0; z < (4096 as usize); z += (8 as usize)) store<i64>(physPage + z, 0 as i64);
      let pageEnd: i64 = pageVa + (4096 as i64);
      let copyStart: i64 = pageVa > adjVa ? pageVa : adjVa;
      let copyEnd: i64 = pageEnd < fileEnd ? pageEnd : fileEnd;
      if (copyEnd > copyStart) {
        let dstOff: usize = (copyStart - pageVa) as usize;
        let srcOff: i64 = pOffset + (copyStart - adjVa);
        let count: i64 = copyEnd - copyStart;
        if (srcOff >= 0 && srcOff + count <= (len as i64)) {
          let srcPtr: usize = buf + (srcOff as usize);
          let dstPtr: usize = physPage + dstOff;
          let cntI: i32 = count as i32;
          for (let bi: i32 = 0; bi < cntI; bi++) {
            store<u8>(dstPtr + (bi as usize), load<u8>(srcPtr + (bi as usize)));
          }
        }
      }
      vmmMapPage4k(pml4, pageVa as usize, physPage, 0x07 as i64);
      pageVa = pageEnd;
    }
  }

  // Apply DT_RELA / R_X86_64_RELATIVE relocations for ET_DYN at non-zero load bias
  if (bias != 0 && dynOff > (0 as i64) && dynSz >= (16 as i64) && dynOff + dynSz <= (len as i64)) {
    let relaVa: usize = 0;
    let relaSz: i64 = 0 as i64;
    let relaEnt: i64 = 24 as i64;
    let dPos: i64 = 0 as i64;
    while (dPos + (16 as i64) <= dynSz) {
      let ent: usize = buf + ((dynOff + dPos) as usize);
      let tag: i64 = load<i64>(ent + 0);
      let val: i64 = load<i64>(ent + 8);
      if (tag == (0 as i64)) break;
      if (tag == (7 as i64)) relaVa = (val as usize) + bias;       // DT_RELA
      else if (tag == (8 as i64)) relaSz = val;                    // DT_RELASZ
      else if (tag == (9 as i64) && val > (0 as i64)) relaEnt = val; // DT_RELAENT
      dPos += 16 as i64;
    }
    if (relaVa != 0 && relaSz > (0 as i64)) {
      let rOff: i64 = 0 as i64;
      while (rOff + (24 as i64) <= relaSz) {
        let physEnt: usize = vmmTranslateVa(pml4, relaVa + (rOff as usize));
        if (physEnt != 0) {
          let rOffset: i64 = load<i64>(physEnt + 0);
          let rInfo: i64 = load<i64>(physEnt + 8);
          let rAddend: i64 = load<i64>(physEnt + 16);
          if ((rInfo & (0xFFFFFFFF as i64)) == (8 as i64)) { // R_X86_64_RELATIVE
            let targetPhys: usize = vmmTranslateVa(pml4, (rOffset as usize) + bias);
            if (targetPhys != 0) {
              store<i64>(targetPhys, rAddend + (bias as i64));
            }
          }
        }
        rOff += relaEnt;
      }
    }
  }

  if (outPhdrVa != 0) store<i64>(outPhdrVa, phdrVa as i64);
  return rawEntry + bias;
}

function elf64LoadLinuxWithInterp(buf: usize, len: i32, pml4: usize, outInfo: usize): usize {
  let eType: i32 = (load<u8>(buf + 16) as i32) | ((load<u8>(buf + 17) as i32) << 8);
  let bias: usize = eType == 3 ? (0x00400000 as usize) : (0 as usize);
  let phdrOut: usize = kAlloc(16);
  let mainEntry: usize = elf64LoadAtBias(buf, len, pml4, bias, phdrOut);
  if (mainEntry == 0) return 0;
  let phdrVa: usize = load<i64>(phdrOut) as usize;
  let startRip: usize = mainEntry;

  // Check for PT_INTERP (p_type == 3)
  let phoff: i64 = load<i64>(buf + 32);
  let phentsize: i32 = (load<u8>(buf + 54) as i32) | ((load<u8>(buf + 55) as i32) << 8);
  let phnum: i32 = (load<u8>(buf + 56) as i32) | ((load<u8>(buf + 57) as i32) << 8);
  for (let i: i32 = 0; i < phnum; i++) {
    let offI: i32 = (phoff as i32) + i * phentsize;
    if (offI < 0 || offI + 56 > len) break;
    let ph: usize = buf + (offI as usize);
    if (load<i32>(ph + 0) == 3) { // PT_INTERP
      let pOffset: i64 = load<i64>(ph + 8);
      let pFilesz: i64 = load<i64>(ph + 32);
      if (pOffset > (0 as i64) && pFilesz > (1 as i64) && pOffset + pFilesz <= (len as i64) && gFatFs != 0) {
        let interpPath: usize = buf + (pOffset as usize);
        let pLen: i32 = strLenZMax(interpPath, 127);
        // Try basename after last '/'
        let baseStart: i32 = 0;
        for (let k: i32 = 0; k < pLen; k++) {
          if (load<u8>(interpPath + (k as usize)) == (47 as u8)) baseStart = k + 1;
        }
        let interpBuf: usize = kAlloc(65536);
        let interpN11: usize = kAlloc(16);
        normalizeName83(interpPath + (baseStart as usize), interpN11);
        let iLen: i32 = fat32ReadFile(gFatFs, interpN11, interpBuf, 65536);
        if (iLen > 64) {
          let iEntry: usize = elf64LoadAtBias(interpBuf, iLen, pml4, 0x00600000 as usize, 0 as usize);
          if (iEntry != 0) startRip = iEntry;
        }
      }
      break;
    }
  }

  if (outInfo != 0) {
    store<i64>(outInfo + 0, mainEntry as i64);
    store<i64>(outInfo + 8, phdrVa as i64);
  }
  return startRip;
}

function execElfWithAbi(pathPtr: i64, abiMode: i32): i64 {
  let elfLen: i32 = readElfFromFat(pathPtr);
  if (elfLen <= 64) return -1 as i64;

  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  let childPml4: usize = vmmCloneKernelPml4(bs.kPml4);
  let infoBuf: usize = kAlloc(16);
  let entry: usize = 0;
  let mainEntry: usize = 0;
  let phdrVa: usize = 0;
  if (abiMode == ABI_LINUX) {
    entry = elf64LoadLinuxWithInterp(gExecElfBuf, elfLen, childPml4, infoBuf);
    mainEntry = load<i64>(infoBuf + 0) as usize;
    phdrVa = load<i64>(infoBuf + 8) as usize;
  } else {
    entry = elf64LoadSegments(gExecElfBuf, elfLen, childPml4);
    mainEntry = entry;
  }
  if (entry == 0) {
    vmmFreeUserSpace(childPml4);
    osWriteConsole(OS_TARGET_KERNEL64, "X2\n" as ptr<u8> as usize, 3);
    return -1 as i64;
  }

  let topStackPhys: usize = 0;
  for (let sp: usize = 0; sp < (16384 as usize); sp += (4096 as usize)) {
    let pg: usize = pmmAllocPage();
    vmmMapPage4k(childPml4, (0x00700000 as usize) + sp, pg, 0x07 as i64);
    if (sp == (12288 as usize)) topStackPhys = pg;
  }
  let userRsp: usize = 0x00703FF0 as usize;
  if (abiMode == ABI_LINUX && topStackPhys != 0) {
    let phent: i32 = (load<u8>(gExecElfBuf + 54) as i32) | ((load<u8>(gExecElfBuf + 55) as i32) << 8);
    let phnum: i32 = (load<u8>(gExecElfBuf + 56) as i32) | ((load<u8>(gExecElfBuf + 57) as i32) << 8);
    userRsp = elf64BuildLinuxStack(
      topStackPhys + (4096 as usize),
      0x00704000 as usize,
      0,
      0 as usize,
      mainEntry,
      phdrVa,
      phent,
      phnum
    );
  }

  let dropStack: usize = pmmAllocPage();
  let savedKernelFrame: usize = gKernelFrame;
  let savedUserFrame: usize = gUserFrame;
  let childSysPage: usize = pmmAllocPage();
  let childSysStack: usize = childSysPage + (4096 as usize);

  gUserFrame = buildInitialTrapFrame(dropStack + 4096, entry, userRsp, 1);
  if (gCpuStatePtr != 0) cpuSlot(0).userFrame = gUserFrame;
  let savedTask: i32 = currentTaskIdx();
  let savedAbi: i32 = ABI_DOS;
  let savedFsBase: i64 = 0 as i64;
  if (gTasks != 0 && savedTask >= 0 && savedTask < TASK_MAX) {
    let st: Task = taskSlot(savedTask);
    savedAbi = st.abi;
    savedFsBase = st.fsBase;
    st.state = TASK_READY;
  }
  let childSlot: i32 = taskAlloc(childPml4, 0x00800000 as usize, pathPtr as usize);
  if (childSlot >= 0) {
    let ct: Task = taskSlot(childSlot);
    ct.abi = abiMode;
    ct.savedFrame = gUserFrame;
    ct.kStackPage = dropStack;
    ct.kStackTop = childSysStack;
    ct.fsBase = 0 as i64;
    ct.parentSlot = savedTask;
    ct.exitCode = 0 as i64;
    setCurrentTaskIdx(childSlot);
  }
  gExecDepth += 1;
  gChildExitCode = 0;
  gChildPml4 = childPml4;
  gChildBrk = 0x00800000 as usize;
  if (gCpuStatePtr != 0) {
    let c0: CpuState = cpuSlot(0);
    c0.childPml4 = childPml4;
    c0.childBrk = 0x00800000 as usize;
  }
  store<i64>(bs.cpu0PerCpu + 0, childSysStack as i64);
  wrmsr(IA32_KERNEL_GS_BASE, bs.cpu0PerCpu as i64);
  writeCr3(childPml4 as i64);
  intTrigger(0x21);

  // Child exited -> restore parent state & reclaim child kernel/user pages
  if (abiMode == ABI_LINUX) {
    wrmsr(IA32_FS_BASE, savedFsBase);
  }
  if (childSlot >= 0) taskFree(childSlot);
  setCurrentTaskIdx(savedTask);
  if (gTasks != 0 && savedTask >= 0 && savedTask < TASK_MAX) {
    let st2: Task = taskSlot(savedTask);
    st2.state = TASK_RUNNING;
    st2.abi = savedAbi;
  }
  gChildPml4 = 0;
  store<i64>(bs.cpu0PerCpu + 0, bs.syscallStackTop as i64);
  gExecDepth -= 1;
  gKernelFrame = savedKernelFrame;
  gUserFrame = savedUserFrame;
  if (gCpuStatePtr != 0) {
    let c0b: CpuState = cpuSlot(0);
    c0b.kernelFrame = savedKernelFrame;
    c0b.userFrame = savedUserFrame;
    c0b.childPml4 = 0;
  }
  writeCr3(gShellPml4 as i64);
  vmmFreeUserSpace(childPml4);
  pmmFreePage(dropStack);
  pmmFreePage(childSysPage);
  return gChildExitCode;
}

@Syscall(7)
fn scExec(pathPtr: i64): i64 {
  return execElfWithAbi(pathPtr, ABI_DOS);
}

function ipChecksum(ptr: usize, len: i32): i32 {
  let sum: i32 = 0;
  for (let i: i32 = 0; i + 1 < len; i += 2) {
    let w: i32 = ((load<u8>(ptr + (i as usize)) as i32) << 8) | (load<u8>(ptr + ((i + 1) as usize)) as i32);
    sum += w;
  }
  if ((len & 1) != 0) sum += (load<u8>(ptr + ((len - 1) as usize)) as i32) << 8;
  while ((sum >> 16) != 0) sum = (sum & 0xFFFF) + (sum >> 16);
  return (~sum) & 0xFFFF;
}

function netInitAndArp(dstIp: i32): i32 {
  if (gNetDev == 0) {
    let slot: i32 = virtioPciFindDevice(0x1000);
    if (slot < 0) return -1;
    let nd: usize = alloc(sizeof(VirtioNetDev));
    let rxR: usize = alloc(sizeof(VirtqRing));
    let txR: usize = alloc(sizeof(VirtqRing));
    let rawRxQ: usize = alloc(40960);
    let rawTxQ: usize = alloc(40960);
    let rxQ: usize = (rawRxQ + (4095 as usize)) & ((~(4095 as i64)) as usize);
    let txQ: usize = (rawTxQ + (4095 as usize)) & ((~(4095 as i64)) as usize);
    let rxB: usize = alloc(2048);
    let txB: usize = alloc(2048);
    if (virtioNetInit(nd, slot, rxR, txR, rxQ, txQ, rxB, txB) != 0) return -2;
    gNetDev = nd;
    gNetFrame = alloc(1024);
    gNetRxFrame = alloc(1024);
    gNetDstMac = alloc(8);
  }
  let nd: VirtioNetDev = changetype<VirtioNetDev>(gNetDev);
  let f: usize = gNetFrame;
  for (let i: i32 = 0; i < 6; i++) store<u8>(f + (i as usize), 0xFF as u8);
  store<u8>(f + 6, nd.mac0); store<u8>(f + 7, nd.mac1); store<u8>(f + 8, nd.mac2);
  store<u8>(f + 9, nd.mac3); store<u8>(f + 10, nd.mac4); store<u8>(f + 11, nd.mac5);
  store<u8>(f + 12, 0x08 as u8); store<u8>(f + 13, 0x06 as u8);
  store<u8>(f + 14, 0 as u8); store<u8>(f + 15, 1 as u8);
  store<u8>(f + 16, 0x08 as u8); store<u8>(f + 17, 0x00 as u8);
  store<u8>(f + 18, 6 as u8); store<u8>(f + 19, 4 as u8);
  store<u8>(f + 20, 0 as u8); store<u8>(f + 21, 1 as u8);
  store<u8>(f + 22, nd.mac0); store<u8>(f + 23, nd.mac1); store<u8>(f + 24, nd.mac2);
  store<u8>(f + 25, nd.mac3); store<u8>(f + 26, nd.mac4); store<u8>(f + 27, nd.mac5);
  store<u8>(f + 28, 10 as u8); store<u8>(f + 29, 0 as u8); store<u8>(f + 30, 2 as u8); store<u8>(f + 31, 15 as u8);
  for (let i: i32 = 32; i < 38; i++) store<u8>(f + (i as usize), 0 as u8);
  store<u8>(f + 38, ((dstIp >> 24) & 255) as u8); store<u8>(f + 39, ((dstIp >> 16) & 255) as u8);
  store<u8>(f + 40, ((dstIp >> 8) & 255) as u8); store<u8>(f + 41, (dstIp & 255) as u8);
  virtioNetSendFrame(gNetDev, f, 42);

  store<u8>(gNetDstMac + 0, 0x52 as u8); store<u8>(gNetDstMac + 1, 0x55 as u8); store<u8>(gNetDstMac + 2, 0x0A as u8);
  store<u8>(gNetDstMac + 3, 0x00 as u8); store<u8>(gNetDstMac + 4, 0x02 as u8); store<u8>(gNetDstMac + 5, 0x02 as u8);
  for (let t: i32 = 0; t < 200; t++) {
    let rxN: i32 = virtioNetPollRecv(gNetDev, gNetRxFrame, 1024);
    if (rxN >= 42 && load<u8>(gNetRxFrame + 12) == (0x08 as u8) && load<u8>(gNetRxFrame + 13) == (0x06 as u8) && load<u8>(gNetRxFrame + 21) == (2 as u8)) {
      for (let i: i32 = 0; i < 6; i++) store<u8>(gNetDstMac + (i as usize), load<u8>(gNetRxFrame + ((22 + i) as usize)));
      break;
    }
    pitSleepMs(1);
  }
  return 0;
}

function netWriteEthIpv4(dstIp: i32, proto: i32, payloadLen: i32): void {
  let nd: VirtioNetDev = changetype<VirtioNetDev>(gNetDev);
  let f: usize = gNetFrame;
  for (let i: i32 = 0; i < 6; i++) store<u8>(f + (i as usize), load<u8>(gNetDstMac + (i as usize)));
  store<u8>(f + 6, nd.mac0); store<u8>(f + 7, nd.mac1); store<u8>(f + 8, nd.mac2);
  store<u8>(f + 9, nd.mac3); store<u8>(f + 10, nd.mac4); store<u8>(f + 11, nd.mac5);
  store<u8>(f + 12, 0x08 as u8); store<u8>(f + 13, 0x00 as u8);
  let ip: usize = f + 14;
  let totLen: i32 = 20 + payloadLen;
  store<u8>(ip + 0, 0x45 as u8); store<u8>(ip + 1, 0 as u8);
  store<u8>(ip + 2, ((totLen >> 8) & 255) as u8); store<u8>(ip + 3, (totLen & 255) as u8);
  store<u8>(ip + 4, 0 as u8); store<u8>(ip + 5, 1 as u8);
  store<u8>(ip + 6, 0 as u8); store<u8>(ip + 7, 0 as u8);
  store<u8>(ip + 8, 64 as u8); store<u8>(ip + 9, proto as u8);
  store<u8>(ip + 10, 0 as u8); store<u8>(ip + 11, 0 as u8);
  store<u8>(ip + 12, 10 as u8); store<u8>(ip + 13, 0 as u8); store<u8>(ip + 14, 2 as u8); store<u8>(ip + 15, 15 as u8);
  store<u8>(ip + 16, ((dstIp >> 24) & 255) as u8); store<u8>(ip + 17, ((dstIp >> 16) & 255) as u8);
  store<u8>(ip + 18, ((dstIp >> 8) & 255) as u8); store<u8>(ip + 19, (dstIp & 255) as u8);
  let ipCsum: i32 = ipChecksum(ip, 20);
  store<u8>(ip + 10, ((ipCsum >> 8) & 255) as u8);
  store<u8>(ip + 11, (ipCsum & 255) as u8);
}

@Syscall(16)
fn scNetPing(ipBe: i64, req: i64, arg: i64): i64 {
  if (currentTaskAbi() == ABI_LINUX) return linuxShimIoctl(ipBe, req, arg);
  let dstIp: i32 = ipBe as i32;
  let initRc: i32 = netInitAndArp(dstIp);
  if (initRc < 0) return initRc as i64;
  netWriteEthIpv4(dstIp, 1, 16);
  let icmp: usize = gNetFrame + 34;
  store<u8>(icmp + 0, 8 as u8); store<u8>(icmp + 1, 0 as u8);
  store<u8>(icmp + 2, 0 as u8); store<u8>(icmp + 3, 0 as u8);
  store<u8>(icmp + 4, 0 as u8); store<u8>(icmp + 5, 1 as u8);
  store<u8>(icmp + 6, 0 as u8); store<u8>(icmp + 7, 1 as u8);
  for (let i: i32 = 8; i < 16; i++) store<u8>(icmp + (i as usize), (0x41 + i - 8) as u8);
  let icCsum: i32 = ipChecksum(icmp, 16);
  store<u8>(icmp + 2, ((icCsum >> 8) & 255) as u8);
  store<u8>(icmp + 3, (icCsum & 255) as u8);
  virtioNetSendFrame(gNetDev, gNetFrame, 50);

  for (let t: i32 = 0; t < 400; t++) {
    let rxN: i32 = virtioNetPollRecv(gNetDev, gNetRxFrame, 1024);
    if (rxN >= 42 && load<u8>(gNetRxFrame + 12) == (0x08 as u8) && load<u8>(gNetRxFrame + 13) == (0x00 as u8) && load<u8>(gNetRxFrame + 23) == (1 as u8) && load<u8>(gNetRxFrame + 34) == (0 as u8)) {
      return t as i64;
    }
    pitSleepMs(1);
  }
  return -3 as i64;
}

@Syscall(17)
fn scBrk(newEnd: i64): i64 {
  if (gChildPml4 == 0) return -1 as i64;
  let req: usize = newEnd as usize;
  if (req == 0) return gChildBrk as i64;
  if (req > (0x01000000 as usize) || req < (0x00800000 as usize)) return -1 as i64;
  let aligned: usize = (req + (4095 as usize)) & ((~(4095 as i64)) as usize);
  while (gChildBrk < aligned) {
    vmmMapPage4k(gChildPml4, gChildBrk, pmmAllocPage(), 0x07 as i64);
    gChildBrk += 4096 as usize;
  }
  if (gTasks != 0 && gCurrentTask >= 0 && gCurrentTask < TASK_MAX) {
    taskSlot(gCurrentTask).brk = gChildBrk;
  }
  return gChildBrk as i64;
}

@Syscall(18)
fn scNetTftpGet(ipBe: i64, remotePtr: i64, outBuf: i64, maxLen: i64): i64 {
  if (remotePtr == (0 as i64) || outBuf == (0 as i64) || maxLen <= (0 as i64)) return -1 as i64;
  let dstIp: i32 = ipBe as i32;
  let initRc: i32 = netInitAndArp(dstIp);
  if (initRc < 0) return initRc as i64;

  // Build TFTP RRQ packet: opcode(2=1) + filename + 0 + "octet" + 0
  let rLen: i32 = strLenZMax(remotePtr as usize, 128);
  let tftpLen: i32 = 2 + rLen + 1 + 5 + 1;
  let udpLen: i32 = 8 + tftpLen;
  netWriteEthIpv4(dstIp, 17, udpLen);
  let udp: usize = gNetFrame + 34;
  let srcPort: i32 = 49152;
  store<u8>(udp + 0, ((srcPort >> 8) & 255) as u8); store<u8>(udp + 1, (srcPort & 255) as u8);
  store<u8>(udp + 2, 0 as u8); store<u8>(udp + 3, 69 as u8);
  store<u8>(udp + 4, ((udpLen >> 8) & 255) as u8); store<u8>(udp + 5, (udpLen & 255) as u8);
  store<u8>(udp + 6, 0 as u8); store<u8>(udp + 7, 0 as u8); // UDP checksum 0 allowed in IPv4
  let tp: usize = udp + 8;
  store<u8>(tp + 0, 0 as u8); store<u8>(tp + 1, 1 as u8); // RRQ
  for (let i: i32 = 0; i < rLen; i++) store<u8>(tp + ((2 + i) as usize), load<u8>((remotePtr as usize) + (i as usize)));
  store<u8>(tp + ((2 + rLen) as usize), 0 as u8);
  let modeStr: ptr<u8> = "octet" as ptr<u8>;
  for (let i: i32 = 0; i < 5; i++) store<u8>(tp + ((3 + rLen + i) as usize), load<u8>((modeStr as usize) + (i as usize)));
  store<u8>(tp + ((8 + rLen) as usize), 0 as u8);
  virtioNetSendFrame(gNetDev, gNetFrame, 34 + udpLen);

  let totalOut: i32 = 0;
  let cap: i32 = maxLen as i32;
  let expectedBlk: i32 = 1;
  for (let t: i32 = 0; t < 600; t++) {
    let rxN: i32 = virtioNetPollRecv(gNetDev, gNetRxFrame, 1024);
    if (rxN >= 46 && load<u8>(gNetRxFrame + 12) == (0x08 as u8) && load<u8>(gNetRxFrame + 13) == (0x00 as u8) && load<u8>(gNetRxFrame + 23) == (17 as u8)) {
      let rxUdp: usize = gNetRxFrame + 34;
      let dstP: i32 = ((load<u8>(rxUdp + 2) as i32) << 8) | (load<u8>(rxUdp + 3) as i32);
      if (dstP != srcPort) continue;
      let srvPort: i32 = ((load<u8>(rxUdp + 0) as i32) << 8) | (load<u8>(rxUdp + 1) as i32);
      let rxUdpLen: i32 = ((load<u8>(rxUdp + 4) as i32) << 8) | (load<u8>(rxUdp + 5) as i32);
      let op: i32 = ((load<u8>(rxUdp + 8) as i32) << 8) | (load<u8>(rxUdp + 9) as i32);
      if (op == 5) return -4 as i64; // TFTP ERROR
      if (op == 3) {
        let blk: i32 = ((load<u8>(rxUdp + 10) as i32) << 8) | (load<u8>(rxUdp + 11) as i32);
        let dataLen: i32 = rxUdpLen - 12;
        if (blk == expectedBlk) {
          for (let i: i32 = 0; i < dataLen && totalOut < cap; i++) {
            store<u8>((outBuf as usize) + (totalOut as usize), load<u8>(rxUdp + ((12 + i) as usize)));
            totalOut += 1;
          }
          expectedBlk += 1;
          // Send TFTP ACK
          netWriteEthIpv4(dstIp, 17, 12);
          let ackU: usize = gNetFrame + 34;
          store<u8>(ackU + 0, ((srcPort >> 8) & 255) as u8); store<u8>(ackU + 1, (srcPort & 255) as u8);
          store<u8>(ackU + 2, ((srvPort >> 8) & 255) as u8); store<u8>(ackU + 3, (srvPort & 255) as u8);
          store<u8>(ackU + 4, 0 as u8); store<u8>(ackU + 5, 12 as u8);
          store<u8>(ackU + 6, 0 as u8); store<u8>(ackU + 7, 0 as u8);
          store<u8>(ackU + 8, 0 as u8); store<u8>(ackU + 9, 4 as u8);
          store<u8>(ackU + 10, ((blk >> 8) & 255) as u8); store<u8>(ackU + 11, (blk & 255) as u8);
          virtioNetSendFrame(gNetDev, gNetFrame, 46);
          if (dataLen < 512) return totalOut as i64;
        }
      }
    }
    pitSleepMs(1);
  }
  return totalOut > 0 ? (totalOut as i64) : (-3 as i64);
}

@Syscall(19)
fn scNetDhcp(): i64 {
  let initRc: i32 = netInitAndArp(0x0A000202);
  if (initRc < 0) return initRc as i64;
  let nd: VirtioNetDev = changetype<VirtioNetDev>(gNetDev);
  let f: usize = gNetFrame;
  for (let i: i32 = 0; i < 6; i++) store<u8>(f + (i as usize), 0xFF as u8);
  store<u8>(f + 6, nd.mac0); store<u8>(f + 7, nd.mac1); store<u8>(f + 8, nd.mac2);
  store<u8>(f + 9, nd.mac3); store<u8>(f + 10, nd.mac4); store<u8>(f + 11, nd.mac5);
  store<u8>(f + 12, 0x08 as u8); store<u8>(f + 13, 0x00 as u8);
  let ip: usize = f + 14;
  let udpLen: i32 = 8 + 248;
  let totLen: i32 = 20 + udpLen;
  for (let i: i32 = 0; i < totLen; i++) store<u8>(ip + (i as usize), 0 as u8);
  store<u8>(ip + 0, 0x45 as u8);
  store<u8>(ip + 2, ((totLen >> 8) & 255) as u8); store<u8>(ip + 3, (totLen & 255) as u8);
  store<u8>(ip + 8, 64 as u8); store<u8>(ip + 9, 17 as u8);
  for (let i: i32 = 16; i < 20; i++) store<u8>(ip + (i as usize), 0xFF as u8); // 255.255.255.255
  let ipCsum: i32 = ipChecksum(ip, 20);
  store<u8>(ip + 10, ((ipCsum >> 8) & 255) as u8); store<u8>(ip + 11, (ipCsum & 255) as u8);
  let udp: usize = f + 34;
  store<u8>(udp + 0, 0 as u8); store<u8>(udp + 1, 68 as u8);
  store<u8>(udp + 2, 0 as u8); store<u8>(udp + 3, 67 as u8);
  store<u8>(udp + 4, ((udpLen >> 8) & 255) as u8); store<u8>(udp + 5, (udpLen & 255) as u8);
  let bp: usize = udp + 8;
  store<u8>(bp + 0, 1 as u8); store<u8>(bp + 1, 1 as u8); store<u8>(bp + 2, 6 as u8); // BOOTREQUEST
  store<u8>(bp + 4, 0x12 as u8); store<u8>(bp + 5, 0x34 as u8); store<u8>(bp + 6, 0x56 as u8); store<u8>(bp + 7, 0x78 as u8);
  store<u8>(bp + 28, nd.mac0); store<u8>(bp + 29, nd.mac1); store<u8>(bp + 30, nd.mac2);
  store<u8>(bp + 31, nd.mac3); store<u8>(bp + 32, nd.mac4); store<u8>(bp + 33, nd.mac5);
  // DHCP magic cookie 99.130.83.99 + Option 53 (DISCOVER=1) + Option 255 (END)
  store<u8>(bp + 236, 99 as u8); store<u8>(bp + 237, 130 as u8); store<u8>(bp + 238, 83 as u8); store<u8>(bp + 239, 99 as u8);
  store<u8>(bp + 240, 53 as u8); store<u8>(bp + 241, 1 as u8); store<u8>(bp + 242, 1 as u8); store<u8>(bp + 243, 255 as u8);
  virtioNetSendFrame(gNetDev, f, 14 + totLen);

  for (let t: i32 = 0; t < 400; t++) {
    let rxN: i32 = virtioNetPollRecv(gNetDev, gNetRxFrame, 1024);
    if (rxN >= 42 + 240 && load<u8>(gNetRxFrame + 12) == (0x08 as u8) && load<u8>(gNetRxFrame + 13) == (0x00 as u8) && load<u8>(gNetRxFrame + 23) == (17 as u8)) {
      let rxU: usize = gNetRxFrame + 34;
      let dp: i32 = ((load<u8>(rxU + 2) as i32) << 8) | (load<u8>(rxU + 3) as i32);
      if (dp == 68 && load<u8>(rxU + 8) == (2 as u8)) {
        let yiaddr: i32 = ((load<u8>(rxU + 24) as i32) << 24) | ((load<u8>(rxU + 25) as i32) << 16) | ((load<u8>(rxU + 26) as i32) << 8) | (load<u8>(rxU + 27) as i32);
        gLocalIp = yiaddr;
        return yiaddr as i64;
      }
    }
    pitSleepMs(1);
  }
  return -3 as i64;
}

@Syscall(20)
fn scNetDnsResolve(hostPtr: i64, iovPtr: i64, iovcnt: i64): i64 {
  if (currentTaskAbi() == ABI_LINUX) return linuxShimWritev(hostPtr, iovPtr, iovcnt);
  if (hostPtr == (0 as i64)) return -1 as i64;
  let dnsIp: i32 = 0x0A000203; // 10.0.2.3
  let initRc: i32 = netInitAndArp(dnsIp);
  if (initRc < 0) return initRc as i64;
  let udp: usize = gNetFrame + 34;
  let dns: usize = udp + 8;
  for (let i: i32 = 0; i < 128; i++) store<u8>(dns + (i as usize), 0 as u8);
  store<u8>(dns + 0, 0xAB as u8); store<u8>(dns + 1, 0xCD as u8);
  store<u8>(dns + 2, 1 as u8); store<u8>(dns + 5, 1 as u8); // RD=1, QDCOUNT=1
  let qp: i32 = 12;
  let hLen: i32 = strLenZMax(hostPtr as usize, 120);
  let lblStart: i32 = 0;
  for (let i: i32 = 0; i <= hLen; i++) {
    let ch: i32 = (i < hLen) ? (load<u8>((hostPtr as usize) + (i as usize)) as i32) : 46;
    if (ch == 46) {
      let l: i32 = i - lblStart;
      store<u8>(dns + (qp as usize), l as u8); qp += 1;
      for (let k: i32 = 0; k < l; k++) {
        store<u8>(dns + (qp as usize), load<u8>((hostPtr as usize) + ((lblStart + k) as usize))); qp += 1;
      }
      lblStart = i + 1;
    }
  }
  store<u8>(dns + (qp as usize), 0 as u8); qp += 1;
  store<u8>(dns + (qp as usize), 0 as u8); store<u8>(dns + ((qp + 1) as usize), 1 as u8); // QTYPE=A
  store<u8>(dns + ((qp + 2) as usize), 0 as u8); store<u8>(dns + ((qp + 3) as usize), 1 as u8); // QCLASS=IN
  let dnsLen: i32 = qp + 4;
  let udpLen: i32 = 8 + dnsLen;
  netWriteEthIpv4(dnsIp, 17, udpLen);
  let srcPort: i32 = 49153;
  store<u8>(udp + 0, ((srcPort >> 8) & 255) as u8); store<u8>(udp + 1, (srcPort & 255) as u8);
  store<u8>(udp + 2, 0 as u8); store<u8>(udp + 3, 53 as u8);
  store<u8>(udp + 4, ((udpLen >> 8) & 255) as u8); store<u8>(udp + 5, (udpLen & 255) as u8);
  store<u8>(udp + 6, 0 as u8); store<u8>(udp + 7, 0 as u8);
  virtioNetSendFrame(gNetDev, gNetFrame, 34 + udpLen);

  for (let t: i32 = 0; t < 400; t++) {
    let rxN: i32 = virtioNetPollRecv(gNetDev, gNetRxFrame, 1024);
    if (rxN >= 42 + dnsLen && load<u8>(gNetRxFrame + 12) == (0x08 as u8) && load<u8>(gNetRxFrame + 13) == (0x00 as u8) && load<u8>(gNetRxFrame + 23) == (17 as u8)) {
      let rxU: usize = gNetRxFrame + 34;
      let dp: i32 = ((load<u8>(rxU + 2) as i32) << 8) | (load<u8>(rxU + 3) as i32);
      let rxDns: usize = rxU + 8;
      if (dp == srcPort && load<u8>(rxDns + 0) == (0xAB as u8) && load<u8>(rxDns + 1) == (0xCD as u8)) {
        let anCount: i32 = ((load<u8>(rxDns + 6) as i32) << 8) | (load<u8>(rxDns + 7) as i32);
        if (anCount > 0) {
          let ap: i32 = dnsLen;
          if ((load<u8>(rxDns + (ap as usize)) & (0xC0 as u8)) == (0xC0 as u8)) ap += 2;
          else { while (load<u8>(rxDns + (ap as usize)) != (0 as u8) && ap < 256) ap += 1; ap += 1; }
          let rIp: i32 = ((load<u8>(rxDns + ((ap + 10) as usize)) as i32) << 24) | ((load<u8>(rxDns + ((ap + 11) as usize)) as i32) << 16) | ((load<u8>(rxDns + ((ap + 12) as usize)) as i32) << 8) | (load<u8>(rxDns + ((ap + 13) as usize)) as i32);
          return rIp as i64;
        }
        return -4 as i64;
      }
    }
    pitSleepMs(1);
  }
  return -3 as i64;
}

function netTcpChecksum(srcIp: i32, dstIp: i32, tcpPtr: usize, tcpLen: i32): i32 {
  let sum: i32 = 0;
  sum += ((srcIp >> 16) & 0xFFFF) + (srcIp & 0xFFFF);
  sum += ((dstIp >> 16) & 0xFFFF) + (dstIp & 0xFFFF);
  sum += 6 + tcpLen;
  for (let i: i32 = 0; i + 1 < tcpLen; i += 2) {
    sum += ((load<u8>(tcpPtr + (i as usize)) as i32) << 8) | (load<u8>(tcpPtr + ((i + 1) as usize)) as i32);
  }
  if ((tcpLen & 1) != 0) sum += (load<u8>(tcpPtr + ((tcpLen - 1) as usize)) as i32) << 8;
  while ((sum >> 16) != 0) sum = (sum & 0xFFFF) + (sum >> 16);
  return (~sum) & 0xFFFF;
}

function netTcpSend(dstIp: i32, srcPort: i32, dstPort: i32, seq: i32, ack: i32, flags: i32, dataPtr: usize, dataLen: i32): void {
  let tcpLen: i32 = 20 + dataLen;
  netWriteEthIpv4(dstIp, 6, tcpLen);
  let t: usize = gNetFrame + 34;
  store<u8>(t + 0, ((srcPort >> 8) & 255) as u8); store<u8>(t + 1, (srcPort & 255) as u8);
  store<u8>(t + 2, ((dstPort >> 8) & 255) as u8); store<u8>(t + 3, (dstPort & 255) as u8);
  store<u8>(t + 4, ((seq >> 24) & 255) as u8); store<u8>(t + 5, ((seq >> 16) & 255) as u8);
  store<u8>(t + 6, ((seq >> 8) & 255) as u8); store<u8>(t + 7, (seq & 255) as u8);
  store<u8>(t + 8, ((ack >> 24) & 255) as u8); store<u8>(t + 9, ((ack >> 16) & 255) as u8);
  store<u8>(t + 10, ((ack >> 8) & 255) as u8); store<u8>(t + 11, (ack & 255) as u8);
  store<u8>(t + 12, 0x50 as u8); store<u8>(t + 13, flags as u8);
  store<u8>(t + 14, 0x20 as u8); store<u8>(t + 15, 0x00 as u8); // window 8192
  store<u8>(t + 16, 0 as u8); store<u8>(t + 17, 0 as u8);
  store<u8>(t + 18, 0 as u8); store<u8>(t + 19, 0 as u8);
  for (let i: i32 = 0; i < dataLen; i++) store<u8>(t + ((20 + i) as usize), load<u8>(dataPtr + (i as usize)));
  let csum: i32 = netTcpChecksum(gLocalIp, dstIp, t, tcpLen);
  store<u8>(t + 16, ((csum >> 8) & 255) as u8); store<u8>(t + 17, (csum & 255) as u8);
  virtioNetSendFrame(gNetDev, gNetFrame, 34 + tcpLen);
}

@Syscall(21)
fn scNetHttpGet(ipAndPort: i64, pathPtr: i64, outBuf: i64, maxLen: i64): i64 {
  if (pathPtr == (0 as i64) || outBuf == (0 as i64) || maxLen <= (0 as i64)) return -1 as i64;
  let dstIp: i32 = (ipAndPort >> 32) as i32;
  let dstPort: i32 = (ipAndPort & (0xFFFF as i64)) as i32;
  let initRc: i32 = netInitAndArp(dstIp);
  if (initRc < 0) return initRc as i64;

  let srcPort: i32 = 49154;
  let seq: i32 = 0x1000;
  let ack: i32 = 0;
  netTcpSend(dstIp, srcPort, dstPort, seq, 0, 0x02, 0, 0); // SYN
  let connected: bool = false;
  for (let t: i32 = 0; t < 400; t++) {
    let rxN: i32 = virtioNetPollRecv(gNetDev, gNetRxFrame, 1024);
    if (rxN >= 54 && load<u8>(gNetRxFrame + 12) == (0x08 as u8) && load<u8>(gNetRxFrame + 13) == (0x00 as u8) && load<u8>(gNetRxFrame + 23) == (6 as u8)) {
      let rt: usize = gNetRxFrame + 34;
      let dp: i32 = ((load<u8>(rt + 2) as i32) << 8) | (load<u8>(rt + 3) as i32);
      if (dp == srcPort && (load<u8>(rt + 13) & (0x12 as u8)) == (0x12 as u8)) {
        let srvSeq: i32 = ((load<u8>(rt + 4) as i32) << 24) | ((load<u8>(rt + 5) as i32) << 16) | ((load<u8>(rt + 6) as i32) << 8) | (load<u8>(rt + 7) as i32);
        seq += 1;
        ack = srvSeq + 1;
        netTcpSend(dstIp, srcPort, dstPort, seq, ack, 0x10, 0, 0); // ACK
        connected = true;
        break;
      }
    }
    pitSleepMs(1);
  }
  if (!connected) return -3 as i64;

  // Send "GET <path> HTTP/1.0\r\nHost: 10.0.2.2\r\n\r\n"
  let reqBuf: usize = alloc(256);
  let rLen: i32 = 0;
  let p1: ptr<u8> = "GET " as ptr<u8>;
  for (let i: i32 = 0; i < 4; i++) { store<u8>(reqBuf + (rLen as usize), load<u8>((p1 as usize) + (i as usize))); rLen += 1; }
  let pLen: i32 = strLenZMax(pathPtr as usize, 128);
  for (let i: i32 = 0; i < pLen; i++) { store<u8>(reqBuf + (rLen as usize), load<u8>((pathPtr as usize) + (i as usize))); rLen += 1; }
  let p2: ptr<u8> = " HTTP/1.0\r\nHost: 10.0.2.2\r\n\r\n" as ptr<u8>;
  let p2Len: i32 = strLenZMax(p2 as usize, 64);
  for (let i: i32 = 0; i < p2Len; i++) { store<u8>(reqBuf + (rLen as usize), load<u8>((p2 as usize) + (i as usize))); rLen += 1; }
  netTcpSend(dstIp, srcPort, dstPort, seq, ack, 0x18, reqBuf, rLen); // PSH|ACK
  seq += rLen;

  let totalRaw: i32 = 0;
  let rawBuf: usize = alloc(2048);
  for (let t: i32 = 0; t < 600; t++) {
    let rxN: i32 = virtioNetPollRecv(gNetDev, gNetRxFrame, 1024);
    if (rxN >= 54 && load<u8>(gNetRxFrame + 12) == (0x08 as u8) && load<u8>(gNetRxFrame + 13) == (0x00 as u8) && load<u8>(gNetRxFrame + 23) == (6 as u8)) {
      let ipTot: i32 = ((load<u8>(gNetRxFrame + 16) as i32) << 8) | (load<u8>(gNetRxFrame + 17) as i32);
      let rt: usize = gNetRxFrame + 34;
      let dp: i32 = ((load<u8>(rt + 2) as i32) << 8) | (load<u8>(rt + 3) as i32);
      if (dp != srcPort) continue;
      let hdrBytes: i32 = ((load<u8>(rt + 12) as i32) >> 4) * 4;
      let segLen: i32 = ipTot - 20 - hdrBytes;
      let fl: i32 = load<u8>(rt + 13) as i32;
      if (segLen > 0) {
        for (let i: i32 = 0; i < segLen && totalRaw < 2048; i++) {
          store<u8>(rawBuf + (totalRaw as usize), load<u8>(rt + ((hdrBytes + i) as usize)));
          totalRaw += 1;
        }
        ack += segLen;
        netTcpSend(dstIp, srcPort, dstPort, seq, ack, 0x10, 0, 0);
      }
      if ((fl & 1) != 0) { // FIN
        ack += 1;
        netTcpSend(dstIp, srcPort, dstPort, seq, ack, 0x11, 0, 0);
        break;
      }
    }
    pitSleepMs(1);
  }

  // Strip HTTP headers ("\r\n\r\n") and copy body into outBuf
  let bodyStart: i32 = 0;
  for (let i: i32 = 0; i + 3 < totalRaw; i++) {
    if (load<u8>(rawBuf + (i as usize)) == (13 as u8) && load<u8>(rawBuf + ((i + 1) as usize)) == (10 as u8) &&
        load<u8>(rawBuf + ((i + 2) as usize)) == (13 as u8) && load<u8>(rawBuf + ((i + 3) as usize)) == (10 as u8)) {
      bodyStart = i + 4; break;
    }
  }
  let cap: i32 = maxLen as i32;
  let outLen: i32 = 0;
  for (let i: i32 = bodyStart; i < totalRaw && outLen < cap; i++) {
    store<u8>((outBuf as usize) + (outLen as usize), load<u8>(rawBuf + (i as usize)));
    outLen += 1;
  }
  return outLen as i64;
}

@Syscall(22)
fn scYield(a0: i64, a1: i64): i64 {
  if (currentTaskAbi() == ABI_LINUX) return linuxShimPipe(a0, 0 as i64);
  gYieldTicks += 1;
  ioBarrier();
  let cpu: i32 = curCpuId();
  let curIdx: i32 = currentTaskIdx();
  if (gTasks != 0 && gExecDepth == 0 && curIdx >= 0 && curIdx < TASK_MAX) {
    let lk: usize = gKernelLockPtr != 0 ? (gKernelLockPtr + 4) : 0;
    kernelSpinLock(lk);
    for (let step: i32 = 1; step < TASK_MAX; step++) {
      let cand: i32 = (curIdx + step) % TASK_MAX;
      if (cpu != 0 && cand == 0) continue;
      let t: Task = taskSlot(cand);
      if (t.state == TASK_READY && t.savedFrame != 0) {
        let prev: i32 = curIdx;
        let cur: Task = taskSlot(prev);
        let curBrk: usize = gCpuStatePtr != 0 ? cpuSlot(cpu).childBrk : gChildBrk;
        if (curBrk != 0) cur.brk = curBrk;
        if (cur.state == TASK_RUNNING) cur.state = TASK_READY;
        t.state = TASK_RUNNING;
        setCurrentTaskIdx(cand);
        let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
        let perCpuPtr: usize = gCpuStatePtr != 0 ? cpuSlot(cpu).perCpu : bs.cpu0PerCpu;
        let defSysTop: usize = gCpuStatePtr != 0 ? cpuSlot(cpu).syscallStackTop : bs.syscallStackTop;
        if (gCpuStatePtr != 0) {
          let cs: CpuState = cpuSlot(cpu);
          cs.userFrame = t.savedFrame;
          cs.childPml4 = t.pml4;
          cs.childBrk = t.brk;
          cs.switchFromTask = prev;
          cs.switchingTask = 1;
        }
        if (cpu == 0) {
          gUserFrame = t.savedFrame;
          gChildPml4 = t.pml4;
          gChildBrk = t.brk;
          gSwitchFromTask = prev;
          gSwitchingTask = 1;
        }
        if (t.kStackTop != 0) {
          store<i64>(perCpuPtr + 0, t.kStackTop as i64);
        } else {
          store<i64>(perCpuPtr + 0, defSysTop as i64);
        }
        kernelSpinUnlock(lk);
        wrmsr(IA32_KERNEL_GS_BASE, perCpuPtr as i64);
        wrmsr(IA32_FS_BASE, t.fsBase);
        writeCr3(t.pml4 as i64);
        intTrigger(0x21);
        return 0 as i64;
      }
    }
    kernelSpinUnlock(lk);
  }
  return 0 as i64;
}

function ensureNvmeInit(): i32 {
  if (gNvmeDev != 0) return 0;
  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  let nd: usize = alloc(sizeof(NvmeDev));
  let pDev: usize = alloc(64);
  let rawQ: usize = alloc(24576);
  let qMem: usize = (rawQ + (4095 as usize)) & ((~(4095 as i64)) as usize);
  let activePml4: usize = gShellPml4 != 0 ? gShellPml4 : bs.kPml4;
  writeCr3(activePml4 as i64);
  let rc: i32 = nvmeInit(nd, activePml4, 0 as usize, pDev, qMem);
  writeCr3(activePml4 as i64);
  if (rc != 0) return rc;
  gNvmeDev = nd;
  let rawS: usize = alloc(8192);
  gNvmeSecBuf = (rawS + (4095 as usize)) & ((~(4095 as i64)) as usize);
  return 0;
}

@Syscall(23)
fn scNvmeRead(lba: i64, outBuf: i64): i64 {
  if (outBuf == (0 as i64)) return -1 as i64;
  let initRc: i32 = ensureNvmeInit();
  if (initRc != 0) return initRc as i64;
  let rc2: i32 = nvmeReadSector(gNvmeDev, lba, gNvmeSecBuf);
  if (rc2 != 0) return rc2 as i64;
  for (let i: i32 = 0; i < 512; i++) {
    store<u8>((outBuf as usize) + (i as usize), load<u8>(gNvmeSecBuf + (i as usize)));
  }
  return 0 as i64;
}

@Syscall(24)
fn scNvmeWrite(lba: i64, inBuf: i64): i64 {
  if (inBuf == (0 as i64)) return -1 as i64;
  let initRc: i32 = ensureNvmeInit();
  if (initRc != 0) return initRc as i64;
  for (let i: i32 = 0; i < 512; i++) {
    store<u8>(gNvmeSecBuf + (i as usize), load<u8>((inBuf as usize) + (i as usize)));
  }
  let rc2: i32 = nvmeWriteSector(gNvmeDev, lba, gNvmeSecBuf);
  return rc2 as i64;
}

@Syscall(25)
fn scGetPid(): i64 {
  let cur: i32 = currentTaskIdx();
  if (gTasks != 0 && cur >= 0 && cur < TASK_MAX) {
    let pid: i32 = taskSlot(cur).pid;
    if (pid > 0) return pid as i64;
  }
  return 1 as i64;
}

@Syscall(26)
fn scExecLinux(pathPtr: i64): i64 {
  return execElfWithAbi(pathPtr, ABI_LINUX);
}

@Syscall(27)
fn scSpawn(pathPtr: i64): i64 {
  let elfLen: i32 = readElfFromFat(pathPtr);
  if (elfLen <= 64) return -1 as i64;

  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  let childPml4: usize = vmmCloneKernelPml4(bs.kPml4);
  let entry: usize = elf64LoadSegments(gExecElfBuf, elfLen, childPml4);
  if (entry == 0) {
    vmmFreeUserSpace(childPml4);
    return -1 as i64;
  }

  for (let sp: usize = 0; sp < (16384 as usize); sp += (4096 as usize)) {
    vmmMapPage4k(childPml4, (0x00700000 as usize) + sp, pmmAllocPage(), 0x07 as i64);
  }
  let dropStack: usize = pmmAllocPage();
  let childSysPage: usize = pmmAllocPage();
  let childSysStack: usize = childSysPage + (4096 as usize);
  let tf: usize = buildInitialTrapFrame(dropStack + (4096 as usize), entry, 0x00703FF0 as usize, 1);

  let slot: i32 = taskAlloc(childPml4, 0x00800000 as usize, pathPtr as usize);
  if (slot < 0) {
    vmmFreeUserSpace(childPml4);
    pmmFreePage(dropStack);
    pmmFreePage(childSysPage);
    return -1 as i64;
  }
  let lk: usize = gKernelLockPtr != 0 ? (gKernelLockPtr + 4) : 0;
  kernelSpinLock(lk);
  let t: Task = taskSlot(slot);
  t.abi = ABI_DOS;
  t.savedFrame = tf;
  t.kStackPage = dropStack;
  t.kStackTop = childSysStack;
  t.fsBase = 0 as i64;
  t.parentSlot = currentTaskIdx();
  t.exitCode = 0 as i64;
  t.sharedPml4 = 0;
  t.state = TASK_READY;
  let pid: i32 = t.pid;
  kernelSpinUnlock(lk);
  return pid as i64;
}

@Syscall(28)
fn scKill(pid: i64): i64 {
  let targetPid: i32 = pid as i32;
  if (gTasks == 0 || targetPid <= 0) return -1 as i64;
  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  let curIdx: i32 = currentTaskIdx();
  for (let i: i32 = 0; i < TASK_MAX; i++) {
    let t: Task = taskSlot(i);
    if (t.state != TASK_FREE && t.pid == targetPid) {
      if (i == curIdx) return -1 as i64;
      let pml4: usize = t.pml4;
      let ksp: usize = t.kStackPage;
      let sysTop: usize = t.kStackTop;
      let isShared: i32 = t.sharedPml4;
      taskFree(i);
      if (isShared == 0 && pml4 != 0 && pml4 != gShellPml4) {
        vmmFreeUserSpace(pml4);
      }
      if (ksp != 0) {
        pmmFreePage(ksp);
      }
      if (sysTop != 0 && sysTop != bs.syscallStackTop) {
        pmmFreePage(sysTop - (4096 as usize));
      }
      return 0 as i64;
    }
  }
  return -1 as i64;
}

@Syscall(30)
fn scWaitPid(pid: i64): i64 {
  let targetPid: i32 = pid as i32;
  if (gTasks == 0 || targetPid <= 0) return -1 as i64;
  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  for (let i: i32 = 0; i < TASK_MAX; i++) {
    let t: Task = taskSlot(i);
    if (t.state != TASK_FREE && t.pid == targetPid) {
      if (t.state != TASK_ZOMBIE) return -2 as i64;
      let code: i64 = t.exitCode;
      let pml4: usize = t.pml4;
      let ksp: usize = t.kStackPage;
      let sysTop: usize = t.kStackTop;
      let isShared: i32 = t.sharedPml4;
      taskFree(i);
      if (isShared == 0 && pml4 != 0 && pml4 != gShellPml4) {
        vmmFreeUserSpace(pml4);
      }
      if (ksp != 0) {
        pmmFreePage(ksp);
      }
      if (sysTop != 0 && sysTop != bs.syscallStackTop) {
        pmmFreePage(sysTop - (4096 as usize));
      }
      return code;
    }
  }
  return -1 as i64;
}

@Syscall(31)
fn scSetDrive(drv: i64): i64 {
  let d: i32 = drv as i32;
  if (d == 0) {
    if (gFatFsC == 0) return -1 as i64;
    gFatFs = gFatFsC;
    gCurDrive = 0;
    return 0 as i64;
  }
  if (d == 1) {
    if (gFatFsD == 0) return -1 as i64;
    gFatFs = gFatFsD;
    gCurDrive = 1;
    return 0 as i64;
  }
  if (d == 2) {
    if (gFatFsE == 0) return -1 as i64;
    gFatFs = gFatFsE;
    gCurDrive = 2;
    return 0 as i64;
  }
  return -1 as i64;
}

@Syscall(32)
fn scGetTicks(): i64 {
  return gTimerTicks;
}

@Syscall(33)
fn scXhciStatus(a0: i64, a1: i64): i64 {
  if (currentTaskAbi() == ABI_LINUX) return linuxShimDup2(a0, a1);
  return gXhciReady as i64;
}

@Syscall(34)
fn scGetCpuCount(): i64 {
  return gOnlineCpus as i64;
}

@Syscall(35)
fn scGetApTasksRun(): i64 {
  return gApTasksRun as i64;
}

@Syscall(36)
fn scGetApTicks(): i64 {
  return gApTicks;
}

function psAppendStr(buf: usize, pos: i32, maxLen: i32, s: ptr<u8>): i32 {
  let p: usize = s as usize;
  let i: i32 = 0;
  while (pos < maxLen) {
    let ch: u8 = load<u8>(p + (i as usize));
    if (ch == (0 as u8)) break;
    store<u8>(buf + (pos as usize), ch);
    pos += 1;
    i += 1;
  }
  return pos;
}

function psAppendDec(buf: usize, pos: i32, maxLen: i32, val: i32): i32 {
  let rev: usize = alloc(16);
  let v: i32 = val;
  if (v <= 0) {
    if (pos < maxLen) { store<u8>(buf + (pos as usize), 48 as u8); pos += 1; }
    return pos;
  }
  let n: i32 = 0;
  while (v > 0 && n < 15) {
    store<u8>(rev + (n as usize), (48 + (v % 10)) as u8);
    v = v / 10;
    n += 1;
  }
  for (let i: i32 = 0; i < n && pos < maxLen; i++) {
    store<u8>(buf + (pos as usize), load<u8>(rev + ((n - 1 - i) as usize)));
    pos += 1;
  }
  return pos;
}

@Syscall(29)
fn scPs(outBuf: i64, maxLen: i64): i64 {
  if (gTasks == 0 || outBuf == (0 as i64) || maxLen <= (0 as i64)) return -1 as i64;
  let buf: usize = outBuf as usize;
  let cap: i32 = maxLen as i32;
  let pos: i32 = 0;
  for (let i: i32 = 0; i < TASK_MAX; i++) {
    let t: Task = taskSlot(i);
    if (t.state == TASK_FREE) continue;
    let startPos: i32 = pos;
    pos = psAppendDec(buf, pos, cap, t.pid);
    let pad: i32 = 5 - (pos - startPos);
    if (pad < 1) pad = 1;
    for (let k: i32 = 0; k < pad && pos < cap; k++) {
      store<u8>(buf + (pos as usize), 32 as u8);
      pos += 1;
    }
    if (t.state == TASK_RUNNING) pos = psAppendStr(buf, pos, cap, "RUNNING  " as ptr<u8>);
    else if (t.state == TASK_READY) pos = psAppendStr(buf, pos, cap, "READY    " as ptr<u8>);
    else pos = psAppendStr(buf, pos, cap, "ZOMBIE   " as ptr<u8>);
    if (t.namePtr != 0) pos = psAppendStr(buf, pos, cap, t.namePtr as ptr<u8>);
    else pos = psAppendStr(buf, pos, cap, "?" as ptr<u8>);
    if (pos < cap) {
      store<u8>(buf + (pos as usize), 10 as u8);
      pos += 1;
    }
  }
  return pos as i64;
}

@Syscall(8)
fn scCls(fd: i64, offset: i64, whence: i64): i64 {
  if (currentTaskAbi() == ABI_LINUX) return linuxShimLseek(fd, offset, whence);
  vgaClear();
  if (gVbeReady != 0) {
    fbClear(0x00001020);
    gFbCol = 0;
    gFbRow = 0;
  }
  if (gGuiTermEnabled != 0 && gVbeLfb != 0) {
    for (let i: i32 = 0; i < 640 * 480 * 4; i += 4) {
      store<i32>(gVbeLfb + (i as usize), 0x00001020);
    }
    gGuiTermX = 0;
    gGuiTermY = 0;
  }
  return 0 as i64;
}

@Syscall(11)
fn scChdir(pathPtr: i64): i64 {
  if (gFatFs == 0 || pathPtr == (0 as i64)) return -1 as i64;
  let p: usize = pathPtr as usize;
  let c0: u8 = load<u8>(p);
  let n11: usize = alloc(16);
  if (c0 == (47 as u8) || c0 == (92 as u8)) {
    store<u8>(n11, c0);
    return fat32Chdir(gFatFs, n11) as i64;
  }
  if (c0 == (46 as u8) && load<u8>(p + 1) == (46 as u8)) {
    for (let i: i32 = 0; i < 11; i++) store<u8>(n11 + (i as usize), 32 as u8);
    store<u8>(n11 + 0, 46 as u8);
    store<u8>(n11 + 1, 46 as u8);
    return fat32Chdir(gFatFs, n11) as i64;
  }
  let plen: i32 = strLenZMax(p, 128);
  for (let i: i32 = 1; i < plen; i++) {
    let ch: i32 = load<u8>(p + (i as usize)) as i32;
    if (ch == 47 || ch == 92) return fat32ChdirPath(gFatFs, p, plen, n11) as i64;
  }
  normalizeName83(p, n11);
  return fat32Chdir(gFatFs, n11) as i64;
}

@Syscall(12)
fn scMkdir(a0: i64): i64 {
  if (currentTaskAbi() == ABI_LINUX) return linuxShimBrk(a0);
  if (gFatFs == 0 || a0 == (0 as i64)) return -1 as i64;
  let n11: usize = alloc(16);
  normalizeName83(a0 as usize, n11);
  return fat32Mkdir(gFatFs, n11) as i64;
}

@Syscall(13)
fn scRmdir(pathPtr: i64): i64 {
  if (gFatFs == 0 || pathPtr == (0 as i64)) return -1 as i64;
  let n11: usize = alloc(16);
  normalizeName83(pathPtr as usize, n11);
  return fat32Rmdir(gFatFs, n11) as i64;
}

@Syscall(14)
fn scChcp(cp: i64): i64 {
  let code: i32 = cp as i32;
  if (code != 437 && code != 720 && code != 65001) return -1 as i64;
  gCodePage = code == 65001 ? 720 : code;
  if (gCodePage == 720 && gVbeReady == 0 && gBootPtr != 0) {
    let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
    let activePml4: usize = gShellPml4 != 0 ? gShellPml4 : bs.kPml4;
    let lfb: usize = vbeInit(activePml4, 0, 640, 480);
    if (lfb != 0) {
      gVbeLfb = lfb;
      gVbeReady = 1;
      fbClear(0x00001020);
      gFbCol = 0;
      gFbRow = 0;
      if (gTtfReady == 0 && gFatFs != 0) {
        let fn11: usize = alloc(16);
        let fnm: ptr<u8> = "FONT    TTF" as ptr<u8>;
        for (let i: i32 = 0; i < 11; i++) store<u8>(fn11 + (i as usize), load<u8>((fnm as usize) + (i as usize)));
        let fBuf: usize = alloc(65536);
        let fLen: i32 = fat32ReadFile(gFatFs, fn11, fBuf, 65536);
        if (fLen > 12) scSetFont(fBuf as i64, fLen as i64);
      }
    }
  }
  return gCodePage as i64;
}

@Syscall(15)
fn scSetFont(ttfBufPtr: i64, ttfLen: i64): i64 {
  if (ttfBufPtr == (0 as i64) || ttfLen <= (12 as i64)) return -1 as i64;
  if (gTtfFont == 0) gTtfFont = alloc(128);
  if (ttfInit(gTtfFont, ttfBufPtr as usize, ttfLen as i32) != 0) return -2 as i64;
  if (gTtfAtlas == 0) gTtfAtlas = alloc(64);
  let keys: usize = alloc(128);
  let pool: usize = alloc(32 * 24 * 24);
  let rScr: usize = alloc(32768);
  glyphAtlasInit(gTtfAtlas, gTtfFont, 16, 24, 24, 32, keys, pool, rScr);
  gTtfReady = 1;
  return 0 as i64;
}

@Syscall(9)
fn scSleep(a0: i64, a1: i64, a2: i64, a3: i64): i64 {
  if (currentTaskAbi() == ABI_LINUX) return linuxShimMmap(a0, a1, a2, a3);
  pitSleepMs(a0 as i32);
  return 0 as i64;
}

@Syscall(10)
fn scBeep(freq: i64, ms: i64): i64 {
  pcSpeakerBeep(freq as i32, ms as i32);
  return 0 as i64;
}

@Syscall(60)
fn scExit(code: i64): i64 {
  let cpu: i32 = curCpuId();
  if (cpu == 0 && gExecDepth > 0) {
    gChildExitCode = code;
    intTrigger(0x22);
    return 0 as i64;
  }
  let curIdx: i32 = currentTaskIdx();
  if (gTasks != 0 && curIdx > 0 && curIdx < TASK_MAX) {
    let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
    let lk: usize = gKernelLockPtr != 0 ? (gKernelLockPtr + 4) : 0;
    kernelSpinLock(lk);
    let cur: Task = taskSlot(curIdx);
    cur.exitCode = code;
    if (cpu != 0) {
      cur.state = TASK_ZOMBIE;
      setCurrentTaskIdx(-1);
      kernelSpinUnlock(lk);
      writeCr3(bs.kPml4 as i64);
      intTrigger(0x22);
      return 0 as i64;
    }
    cur.state = TASK_ZOMBIE;
    let nextSlot: i32 = cur.parentSlot;
    if (nextSlot < 0 || nextSlot >= TASK_MAX || taskSlot(nextSlot).state == TASK_FREE || taskSlot(nextSlot).state == TASK_ZOMBIE) {
      nextSlot = 0;
    }
    let next: Task = taskSlot(nextSlot);
    next.state = TASK_RUNNING;
    setCurrentTaskIdx(nextSlot);
    if (gCpuStatePtr != 0) {
      let c0: CpuState = cpuSlot(0);
      c0.userFrame = next.savedFrame;
      c0.childPml4 = next.pml4;
      c0.childBrk = next.brk;
      c0.switchFromTask = -1;
      c0.switchingTask = 1;
    }
    gUserFrame = next.savedFrame;
    gChildPml4 = next.pml4;
    gChildBrk = next.brk;
    if (next.kStackTop != 0) {
      store<i64>(bs.cpu0PerCpu + 0, next.kStackTop as i64);
    } else {
      store<i64>(bs.cpu0PerCpu + 0, bs.syscallStackTop as i64);
    }
    gSwitchFromTask = -1;
    gSwitchingTask = 1;
    kernelSpinUnlock(lk);
    wrmsr(IA32_KERNEL_GS_BASE, bs.cpu0PerCpu as i64);
    wrmsr(IA32_FS_BASE, next.fsBase);
    writeCr3(next.pml4 as i64);
    intTrigger(0x21);
    return 0 as i64;
  }
  gShellExitCode = code;
  intTrigger(0x22);
  return 0 as i64;
}

// Linux x86-64 ABI compatibility shims (dispatched per-task on syscalls 0/1/3/5/8/9/12/16/20/22/33 when task.abi == ABI_LINUX,
// plus direct @Syscall registrations for non-colliding Linux syscalls 39, 56, 60, 61, 158, 218, 231, 257, 293).
function pipeSlot(idx: i32): KernelPipe {
  return changetype<KernelPipe>(gPipes + ((idx * (sizeof(KernelPipe) as i32)) as usize));
}

function ensurePipesInit(): void {
  if (gPipes != 0) return;
  let lk: usize = gKernelLockPtr != 0 ? (gKernelLockPtr + 8) : 0;
  kernelSpinLock(lk);
  if (gPipes == 0) {
    let sz: usize = (PIPE_MAX as usize) * sizeof(KernelPipe);
    gPipes = kAlloc(sz);
    for (let i: i32 = 0; i < PIPE_MAX; i++) {
      let p: KernelPipe = pipeSlot(i);
      p.used = 0;
      p.readPos = 0;
      p.writePos = 0;
      p.count = 0;
      p.readers = 0;
      p.writers = 0;
      p.buf = 0;
    }
  }
  kernelSpinUnlock(lk);
}

function pipeReadBytes(pipeId: i32, dst: usize, cnt: i32): i64 {
  if (gPipes == 0 || pipeId < 0 || pipeId >= PIPE_MAX) return -9 as i64;
  let lk: usize = gKernelLockPtr != 0 ? (gKernelLockPtr + 8) : 0;
  let p: KernelPipe = pipeSlot(pipeId);
  let spins: i32 = 0;
  while (true) {
    kernelSpinLock(lk);
    if (p.used == 0) { kernelSpinUnlock(lk); return -9 as i64; }
    if (p.count > 0) {
      let n: i32 = cnt < p.count ? cnt : p.count;
      for (let i: i32 = 0; i < n; i++) {
        store<u8>(dst + (i as usize), load<u8>(p.buf + (p.readPos as usize)));
        p.readPos = (p.readPos + 1) % PIPE_BUF_SIZE;
      }
      p.count -= n;
      kernelSpinUnlock(lk);
      return n as i64;
    }
    if (p.writers <= 0) {
      kernelSpinUnlock(lk);
      return 0 as i64;
    }
    kernelSpinUnlock(lk);
    spins += 1;
    if (spins > 64) return -11 as i64; // -EAGAIN
    scYield(0 as i64, 0 as i64);
  }
  return 0 as i64;
}

function pipeWriteBytes(pipeId: i32, src: usize, cnt: i32): i64 {
  if (gPipes == 0 || pipeId < 0 || pipeId >= PIPE_MAX) return -9 as i64;
  let lk: usize = gKernelLockPtr != 0 ? (gKernelLockPtr + 8) : 0;
  kernelSpinLock(lk);
  let p: KernelPipe = pipeSlot(pipeId);
  if (p.used == 0) { kernelSpinUnlock(lk); return -9 as i64; }
  if (p.readers <= 0) { kernelSpinUnlock(lk); return -32 as i64; } // -EPIPE
  let space: i32 = PIPE_BUF_SIZE - p.count;
  let n: i32 = cnt < space ? cnt : space;
  if (n < 0) n = 0;
  for (let i: i32 = 0; i < n; i++) {
    store<u8>(p.buf + (p.writePos as usize), load<u8>(src + (i as usize)));
    p.writePos = (p.writePos + 1) % PIPE_BUF_SIZE;
  }
  p.count += n;
  kernelSpinUnlock(lk);
  return n as i64;
}

function linuxShimPipe(pipefdPtr: i64, flags: i64): i64 {
  let curIdx: i32 = currentTaskIdx();
  if (pipefdPtr == (0 as i64) || curIdx < 0 || curIdx >= TASK_MAX) return -22 as i64;
  if (gFdTable == 0) fdClearTask(curIdx);
  ensurePipesInit();

  let lk: usize = gKernelLockPtr != 0 ? (gKernelLockPtr + 8) : 0;
  kernelSpinLock(lk);
  let pIdx: i32 = -1;
  for (let i: i32 = 0; i < PIPE_MAX; i++) {
    if (pipeSlot(i).used == 0) { pIdx = i; break; }
  }
  if (pIdx < 0) { kernelSpinUnlock(lk); return -24 as i64; }
  let p: KernelPipe = pipeSlot(pIdx);
  if (p.buf == 0) p.buf = kAlloc(PIPE_BUF_SIZE as usize);
  p.used = 1;
  p.readPos = 0;
  p.writePos = 0;
  p.count = 0;
  p.readers = 1;
  p.writers = 1;
  kernelSpinUnlock(lk);

  let rfd: i32 = -1;
  let wfd: i32 = -1;
  for (let i: i32 = 3; i < FD_MAX; i++) {
    if (fdSlot(curIdx, i).used == 0) {
      if (rfd < 0) rfd = i;
      else { wfd = i; break; }
    }
  }
  if (rfd < 0 || wfd < 0) {
    p.used = 0;
    return -24 as i64;
  }
  let rf: FileDesc = fdSlot(curIdx, rfd);
  rf.used = 1;
  rf.flags = flags as i32;
  rf.offset = 0;
  rf.size = 0;
  rf.dirty = 0;
  rf.kind = FD_KIND_PIPE_R;
  rf.pipeId = pIdx;

  let wf: FileDesc = fdSlot(curIdx, wfd);
  wf.used = 1;
  wf.flags = flags as i32;
  wf.offset = 0;
  wf.size = 0;
  wf.dirty = 0;
  wf.kind = FD_KIND_PIPE_W;
  wf.pipeId = pIdx;

  store<i32>(pipefdPtr as usize, rfd);
  store<i32>((pipefdPtr as usize) + (4 as usize), wfd);
  return 0 as i64;
}

function linuxShimDup2(oldfd: i64, newfd: i64): i64 {
  let curIdx: i32 = currentTaskIdx();
  let o: i32 = oldfd as i32;
  let n: i32 = newfd as i32;
  if (curIdx < 0 || curIdx >= TASK_MAX || o < 0 || o >= FD_MAX || n < 0 || n >= FD_MAX) return -9 as i64;
  if (gFdTable == 0) fdClearTask(curIdx);
  let ofd: FileDesc = fdSlot(curIdx, o);
  if (o >= 3 && ofd.used == 0) return -9 as i64;
  if (o == n) return n as i64;

  let nfd: FileDesc = fdSlot(curIdx, n);
  if (nfd.used != 0) linuxShimClose(n as i64);

  nfd.used = 1;
  if (o <= 2 && ofd.used == 0) {
    nfd.kind = FD_KIND_STDIO;
    nfd.pipeId = o;
    nfd.flags = 0;
    nfd.offset = 0;
    nfd.size = 0;
    nfd.dirty = 0;
  } else {
    nfd.kind = ofd.kind;
    nfd.pipeId = ofd.pipeId;
    nfd.flags = ofd.flags;
    nfd.offset = ofd.offset;
    nfd.size = ofd.size;
    nfd.dirty = ofd.dirty;
    nfd.dataBuf = ofd.dataBuf;
    nfd.name11 = ofd.name11;
    if (nfd.kind == FD_KIND_PIPE_R && gPipes != 0 && nfd.pipeId >= 0 && nfd.pipeId < PIPE_MAX) {
      pipeSlot(nfd.pipeId).readers += 1;
    } else if (nfd.kind == FD_KIND_PIPE_W && gPipes != 0 && nfd.pipeId >= 0 && nfd.pipeId < PIPE_MAX) {
      pipeSlot(nfd.pipeId).writers += 1;
    }
  }
  return n as i64;
}

function linuxShimRead(fd: i64, buf: i64, cnt: i64): i64 {
  if (buf == (0 as i64) || cnt < (0 as i64)) return -9 as i64;
  let curIdx: i32 = currentTaskIdx();
  let fdi: i32 = fd as i32;
  if (fdi >= 0 && fdi < FD_MAX && gFdTable != 0 && curIdx >= 0 && curIdx < TASK_MAX) {
    let f: FileDesc = fdSlot(curIdx, fdi);
    if (f.used != 0) {
      if (f.kind == FD_KIND_PIPE_R) return pipeReadBytes(f.pipeId, buf as usize, cnt as i32);
      if (f.kind == FD_KIND_PIPE_W) return -9 as i64;
      if (f.kind == FD_KIND_STDIO) {
        if (f.pipeId != 0) return -9 as i64;
        if (cnt == (0 as i64)) return 0 as i64;
        let ch: i64 = dosReadKeyRaw();
        store<u8>(buf as usize, ch as u8);
        return 1 as i64;
      }
      let avail: i32 = f.size - f.offset;
      if (avail <= 0) return 0 as i64;
      let n: i32 = (cnt as i32) < avail ? (cnt as i32) : avail;
      let dst: usize = buf as usize;
      let src: usize = f.dataBuf + (f.offset as usize);
      for (let i: i32 = 0; i < n; i++) {
        store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
      }
      f.offset += n;
      return n as i64;
    }
  }
  if (fd == (0 as i64)) {
    if (cnt == (0 as i64)) return 0 as i64;
    let ch: i64 = dosReadKeyRaw();
    store<u8>(buf as usize, ch as u8);
    return 1 as i64;
  }
  return -9 as i64;
}

function linuxShimWrite(fd: i64, buf: i64, cnt: i64): i64 {
  if (buf == (0 as i64) || cnt < (0 as i64)) return -9 as i64;
  let curIdx: i32 = currentTaskIdx();
  let fdi: i32 = fd as i32;
  if (fdi >= 0 && fdi < FD_MAX && gFdTable != 0 && curIdx >= 0 && curIdx < TASK_MAX) {
    let f: FileDesc = fdSlot(curIdx, fdi);
    if (f.used != 0) {
      if (f.kind == FD_KIND_PIPE_W) return pipeWriteBytes(f.pipeId, buf as usize, cnt as i32);
      if (f.kind == FD_KIND_PIPE_R) return -9 as i64;
      if (f.kind == FD_KIND_STDIO) {
        if (f.pipeId == 1 || f.pipeId == 2) return dosWriteRaw(buf, cnt);
        return -9 as i64;
      }
      let n: i32 = cnt as i32;
      if (f.offset + n > 65536) n = 65536 - f.offset;
      if (n < 0) n = 0;
      let dst: usize = f.dataBuf + (f.offset as usize);
      let src: usize = buf as usize;
      for (let i: i32 = 0; i < n; i++) {
        store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
      }
      f.offset += n;
      if (f.offset > f.size) f.size = f.offset;
      f.dirty = 1;
      return n as i64;
    }
  }
  if (fd == (1 as i64) || fd == (2 as i64)) {
    return dosWriteRaw(buf, cnt);
  }
  return -9 as i64;
}

function linuxShimClose(fd: i64): i64 {
  let curIdx: i32 = currentTaskIdx();
  let fdi: i32 = fd as i32;
  if (fdi >= 0 && fdi < FD_MAX && gFdTable != 0 && curIdx >= 0 && curIdx < TASK_MAX) {
    let f: FileDesc = fdSlot(curIdx, fdi);
    if (f.used != 0) {
      if (f.kind == FD_KIND_PIPE_R && gPipes != 0 && f.pipeId >= 0 && f.pipeId < PIPE_MAX) {
        let p: KernelPipe = pipeSlot(f.pipeId);
        if (p.readers > 0) p.readers -= 1;
        if (p.readers <= 0 && p.writers <= 0) p.used = 0;
      } else if (f.kind == FD_KIND_PIPE_W && gPipes != 0 && f.pipeId >= 0 && f.pipeId < PIPE_MAX) {
        let p: KernelPipe = pipeSlot(f.pipeId);
        if (p.writers > 0) p.writers -= 1;
        if (p.readers <= 0 && p.writers <= 0) p.used = 0;
      } else if (f.kind == FD_KIND_FILE && f.dirty != 0 && gFatFs != 0) {
        fat32WriteFile(gFatFs, f.name11, f.dataBuf, f.size);
      }
      f.used = 0;
      f.offset = 0;
      f.size = 0;
      f.dirty = 0;
      f.kind = FD_KIND_FILE;
      f.pipeId = -1;
      return 0 as i64;
    }
  }
  if (fd >= (0 as i64) && fd <= (2 as i64)) return 0 as i64;
  return -9 as i64;
}

function linuxShimFstat(fd: i64, statBuf: i64): i64 {
  if (statBuf == (0 as i64)) return -14 as i64;
  let sb: usize = statBuf as usize;
  for (let i: i32 = 0; i < 144; i++) {
    store<u8>(sb + (i as usize), 0 as u8);
  }
  let curIdx: i32 = currentTaskIdx();
  let fdi: i32 = fd as i32;
  if (fdi >= 0 && fdi < FD_MAX && gFdTable != 0 && curIdx >= 0 && curIdx < TASK_MAX) {
    let f: FileDesc = fdSlot(curIdx, fdi);
    if (f.used != 0) {
      if (f.kind == FD_KIND_PIPE_R || f.kind == FD_KIND_PIPE_W) {
        store<i32>(sb + 24, 0x1180); // S_IFIFO | 0600
        return 0 as i64;
      }
      if (f.kind == FD_KIND_STDIO) {
        store<i32>(sb + 24, 0x2190);
        return 0 as i64;
      }
      store<i32>(sb + 24, 0x81A4); // S_IFREG | 0644
      store<i64>(sb + 48, f.size as i64);
      return 0 as i64;
    }
  }
  if (fd >= (0 as i64) && fd <= (2 as i64)) {
    store<i32>(sb + 24, 0x2190); // S_IFCHR | 0620
    return 0 as i64;
  }
  return -9 as i64;
}

function linuxShimLseek(fd: i64, offset: i64, whence: i64): i64 {
  if (fd >= (0 as i64) && fd <= (2 as i64)) return -29 as i64;
  let curIdx: i32 = currentTaskIdx();
  if (fd >= (3 as i64) && fd < (FD_MAX as i64)) {
    if (gFdTable == 0 || curIdx < 0 || curIdx >= TASK_MAX) return -9 as i64;
    let f: FileDesc = fdSlot(curIdx, fd as i32);
    if (f.used == 0 || f.kind != FD_KIND_FILE) return -29 as i64;
    let base: i32 = 0;
    if (whence == (0 as i64)) base = 0;
    else if (whence == (1 as i64)) base = f.offset;
    else if (whence == (2 as i64)) base = f.size;
    else return -22 as i64;
    let newOff: i32 = base + (offset as i32);
    if (newOff < 0 || newOff > 65536) return -22 as i64;
    f.offset = newOff;
    return newOff as i64;
  }
  return -9 as i64;
}

function linuxShimIoctl(fd: i64, req: i64, arg: i64): i64 {
  return -25 as i64; // -ENOTTY
}

function linuxShimWritev(fd: i64, iovPtr: i64, iovcnt: i64): i64 {
  if (iovPtr == (0 as i64) || iovcnt < (0 as i64)) return -22 as i64;
  let total: i64 = 0 as i64;
  let cnt: i32 = iovcnt as i32;
  for (let i: i32 = 0; i < cnt; i++) {
    let ent: usize = (iovPtr as usize) + ((i * 16) as usize);
    let iovBase: i64 = load<i64>(ent + 0);
    let iovLen: i64 = load<i64>(ent + 8);
    if (iovLen > (0 as i64) && iovBase != (0 as i64)) {
      let w: i64 = linuxShimWrite(fd, iovBase, iovLen);
      if (w < (0 as i64)) return total > (0 as i64) ? total : w;
      total += w;
    }
  }
  return total;
}

function linuxShimMmap(addr: i64, len: i64, prot: i64, flags: i64): i64 {
  let cpu: i32 = curCpuId();
  let curIdx: i32 = currentTaskIdx();
  let pml4: usize = gCpuStatePtr != 0 ? cpuSlot(cpu).childPml4 : gChildPml4;
  if (pml4 == 0 && gTasks != 0 && curIdx >= 0 && curIdx < TASK_MAX) {
    pml4 = taskSlot(curIdx).pml4;
  }
  if (pml4 == 0 || len <= (0 as i64)) return -22 as i64;
  let alignedLen: usize = ((len as usize) + (4095 as usize)) & ((~(4095 as i64)) as usize);
  if (alignedLen > (0x00400000 as usize)) return -12 as i64;

  let base: usize = 0;
  if (addr != (0 as i64)) {
    base = (addr as usize) & ((~(4095 as i64)) as usize);
  } else {
    base = gCpuStatePtr != 0 ? cpuSlot(cpu).childBrk : gChildBrk;
    if (base == 0 && gTasks != 0 && curIdx >= 0 && curIdx < TASK_MAX) {
      base = taskSlot(curIdx).brk;
    }
    if (base == 0) base = 0x00800000 as usize;
  }

  let off: usize = 0;
  while (off < alignedLen) {
    let phys: usize = pmmAllocPage();
    if (phys == 0) return -12 as i64;
    for (let z: usize = 0; z < (4096 as usize); z += (8 as usize)) {
      store<i64>(phys + z, 0 as i64);
    }
    vmmMapPage4k(pml4, base + off, phys, 0x07 as i64);
    off += 4096 as usize;
  }

  let newEnd: usize = base + alignedLen;
  let curBrk: usize = gCpuStatePtr != 0 ? cpuSlot(cpu).childBrk : gChildBrk;
  if (addr == (0 as i64) && newEnd > curBrk) {
    if (gCpuStatePtr != 0) cpuSlot(cpu).childBrk = newEnd;
    if (cpu == 0) gChildBrk = newEnd;
    if (gTasks != 0 && curIdx >= 0 && curIdx < TASK_MAX) {
      taskSlot(curIdx).brk = newEnd;
    }
  }
  return base as i64;
}

function linuxShimBrk(newEnd: i64): i64 {
  return scBrk(newEnd);
}

@Syscall(39)
fn scLinuxGetpid(): i64 {
  return scGetPid();
}

@Syscall(56)
fn scLinuxClone(flags: i64, childStack: i64, ptid: i64, ctid: i64): i64 {
  let curIdx: i32 = currentTaskIdx();
  if (gTasks == 0 || curIdx < 0 || curIdx >= TASK_MAX) return -1 as i64;
  let cpu: i32 = curCpuId();
  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  let parent: Task = taskSlot(curIdx);
  let perCpuPtr: usize = gCpuStatePtr != 0 ? cpuSlot(cpu).perCpu : bs.cpu0PerCpu;
  let kSysTop: usize = load<i64>(perCpuPtr + 0) as usize;
  let callerRsp: usize = load<i64>(perCpuPtr + 8) as usize;
  let callerRip: usize = load<i64>(kSysTop - (8 as usize)) as usize;
  let childRsp: usize = childStack != (0 as i64) ? (childStack as usize) : callerRsp;

  let dropStack: usize = pmmAllocPage();
  let childSysPage: usize = pmmAllocPage();
  if (dropStack == 0 || childSysPage == 0) return -12 as i64;
  let childSysStack: usize = childSysPage + (4096 as usize);
  let tf: usize = buildInitialTrapFrame(dropStack + (4096 as usize), callerRip, childRsp, 1);

  let slot: i32 = taskAlloc(parent.pml4, parent.brk, parent.namePtr);
  if (slot < 0) {
    pmmFreePage(dropStack);
    pmmFreePage(childSysPage);
    return -11 as i64; // -EAGAIN
  }

  let lk: usize = gKernelLockPtr != 0 ? (gKernelLockPtr + 4) : 0;
  kernelSpinLock(lk);
  let ct: Task = taskSlot(slot);
  ct.abi = ABI_LINUX;
  ct.savedFrame = tf;
  ct.kStackPage = dropStack;
  ct.kStackTop = childSysStack;
  ct.fsBase = parent.fsBase;
  ct.parentSlot = curIdx;
  ct.exitCode = 0 as i64;
  ct.sharedPml4 = 1;

  // Duplicate parent's open FDs
  if (gFdTable != 0) {
    for (let i: i32 = 0; i < FD_MAX; i++) {
      let pf: FileDesc = fdSlot(curIdx, i);
      if (pf.used != 0) {
        let cf: FileDesc = fdSlot(slot, i);
        cf.used = pf.used;
        cf.flags = pf.flags;
        cf.offset = pf.offset;
        cf.size = pf.size;
        cf.dirty = pf.dirty;
        cf.kind = pf.kind;
        cf.pipeId = pf.pipeId;
        cf.dataBuf = pf.dataBuf;
        cf.name11 = pf.name11;
        if (cf.kind == FD_KIND_PIPE_R && gPipes != 0 && cf.pipeId >= 0 && cf.pipeId < PIPE_MAX) {
          pipeSlot(cf.pipeId).readers += 1;
        } else if (cf.kind == FD_KIND_PIPE_W && gPipes != 0 && cf.pipeId >= 0 && cf.pipeId < PIPE_MAX) {
          pipeSlot(cf.pipeId).writers += 1;
        }
      }
    }
  }

  let cpid: i32 = ct.pid;
  if ((flags & (0x100000 as i64)) != (0 as i64) && ptid != (0 as i64)) {
    store<i32>(ptid as usize, cpid);
  }
  if ((flags & (0x1000000 as i64)) != (0 as i64) && ctid != (0 as i64)) {
    store<i32>(ctid as usize, cpid);
  }
  ct.state = TASK_READY;
  kernelSpinUnlock(lk);
  return cpid as i64;
}

@Syscall(61)
fn scLinuxWait4(pid: i64, wstatusPtr: i64, options: i64, rusage: i64): i64 {
  if (gTasks == 0) return -10 as i64;
  let curIdx: i32 = currentTaskIdx();
  let targetPid: i32 = pid as i32;
  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  let lk: usize = gKernelLockPtr != 0 ? (gKernelLockPtr + 4) : 0;

  for (let attempt: i32 = 0; attempt < 256; attempt++) {
    let hasChild: i32 = 0;
    kernelSpinLock(lk);
    for (let i: i32 = 0; i < TASK_MAX; i++) {
      let t: Task = taskSlot(i);
      if (t.state == TASK_FREE || i == curIdx) continue;
      let matches: bool = targetPid > 0 ? (t.pid == targetPid) : (t.parentSlot == curIdx);
      if (!matches) continue;
      hasChild = 1;
      if (t.state == TASK_ZOMBIE) {
        let foundPid: i32 = t.pid;
        let code: i64 = t.exitCode;
        let pml4: usize = t.pml4;
        let ksp: usize = t.kStackPage;
        let sysTop: usize = t.kStackTop;
        let isShared: i32 = t.sharedPml4;
        kernelSpinUnlock(lk);
        taskFree(i);
        if (isShared == 0 && pml4 != 0 && pml4 != gShellPml4) {
          vmmFreeUserSpace(pml4);
        }
        if (ksp != 0) pmmFreePage(ksp);
        if (sysTop != 0 && sysTop != bs.syscallStackTop) pmmFreePage(sysTop - (4096 as usize));
        if (wstatusPtr != (0 as i64)) {
          store<i32>(wstatusPtr as usize, ((code as i32) & 0xFF) << 8);
        }
        return foundPid as i64;
      }
    }
    kernelSpinUnlock(lk);
    if (hasChild == 0) return -10 as i64; // -ECHILD
    if ((options & (1 as i64)) != (0 as i64)) return 0 as i64; // WNOHANG
    scYield(0 as i64, 0 as i64);
  }
  return 0 as i64;
}

@Syscall(158)
fn scLinuxArchPrctl(code: i64, addr: i64): i64 {
  let curIdx: i32 = currentTaskIdx();
  if (code == (0x1002 as i64)) { // ARCH_SET_FS
    wrmsr(IA32_FS_BASE, addr);
    if (gTasks != 0 && curIdx >= 0 && curIdx < TASK_MAX) {
      taskSlot(curIdx).fsBase = addr;
    }
    return 0 as i64;
  }
  if (code == (0x1003 as i64) && addr != (0 as i64)) { // ARCH_GET_FS
    store<i64>(addr as usize, rdmsr(IA32_FS_BASE));
    return 0 as i64;
  }
  return -22 as i64;
}

@Syscall(218)
fn scLinuxSetTidAddress(tidptr: i64): i64 {
  return scGetPid();
}

@Syscall(231)
fn scLinuxExitGroup(code: i64): i64 {
  return scExit(code);
}

@Syscall(257)
fn scLinuxOpenAt(dirfd: i64, pathPtr: i64, flags: i64, mode: i64): i64 {
  let curIdx: i32 = currentTaskIdx();
  if (gFatFs == 0 || pathPtr == (0 as i64) || curIdx < 0 || curIdx >= TASK_MAX) return -2 as i64;
  if (gFdTable == 0) fdClearTask(curIdx);
  let fd: i32 = -1;
  for (let i: i32 = 3; i < FD_MAX; i++) {
    if (fdSlot(curIdx, i).used == 0) {
      fd = i;
      break;
    }
  }
  if (fd < 0) return -24 as i64; // -EMFILE

  let f: FileDesc = fdSlot(curIdx, fd);
  if (f.name11 == 0) f.name11 = kAlloc(16);
  if (f.dataBuf == 0) f.dataBuf = kAlloc(65536);

  let p: usize = pathPtr as usize;
  if (load<u8>(p) == (47 as u8)) p += 1 as usize;
  normalizeName83(p, f.name11);

  let fl: i32 = flags as i32;
  let rc: i32 = -1;
  if ((fl & 512) != 0) { // O_TRUNC
    rc = 0;
  } else {
    rc = fat32ReadFile(gFatFs, f.name11, f.dataBuf, 65536);
  }
  if (rc < 0) {
    if ((fl & 64) != 0) { // O_CREAT
      f.size = 0;
      f.dirty = 1;
    } else {
      return -2 as i64; // -ENOENT
    }
  } else {
    f.size = rc;
    f.dirty = (fl & 512) != 0 ? 1 : 0;
  }
  f.used = 1;
  f.flags = fl;
  f.kind = FD_KIND_FILE;
  f.pipeId = -1;
  f.offset = (fl & 1024) != 0 ? f.size : 0; // O_APPEND
  return fd as i64;
}

function writeBe16(p: usize, v: i32): void {
  store<u8>(p + 0, ((v >> 8) & 0xFF) as u8);
  store<u8>(p + 1, (v & 0xFF) as u8);
}

function writeBe32(p: usize, v: i32): void {
  store<u8>(p + 0, ((v >> 24) & 0xFF) as u8);
  store<u8>(p + 1, ((v >> 16) & 0xFF) as u8);
  store<u8>(p + 2, ((v >> 8) & 0xFF) as u8);
  store<u8>(p + 3, (v & 0xFF) as u8);
}

function buildBuiltinTtf(buf: usize): i32 {
  // Minimal valid TrueType SFNT with 96 glyphs (glyph 0 = .notdef, glyphs 1..95 = ASCII 0x20..0x7E)
  for (let i: i32 = 0; i < 4096; i += 8) store<i64>(buf + (i as usize), 0 as i64);
  let numGlyphs: i32 = 96;
  let headOff: i32 = 128;
  let maxpOff: i32 = 184;
  let hheaOff: i32 = 192;
  let hmtxOff: i32 = 228;
  let cmapOff: i32 = 236;
  let locaOff: i32 = 280;
  let glyfOff: i32 = 480;
  let glyfPerGlyph: i32 = 36; // 10 header + 2 endPts + 2 instLen + 4 flags + 8 dx + 8 dy + 2 pad
  let glyfLen: i32 = (numGlyphs - 1) * glyfPerGlyph;
  let totalLen: i32 = glyfOff + glyfLen;

  writeBe32(buf + 0, 0x00010000);
  writeBe16(buf + 4, 7); // numTables

  // Table directory (7 * 16 = 112 bytes starting at 12)
  let tags: i32 = 0;
  // 0: head
  writeBe32(buf + 12, 0x68656164); writeBe32(buf + 20, headOff); writeBe32(buf + 24, 54);
  // 1: maxp
  writeBe32(buf + 28, 0x6D617870); writeBe32(buf + 36, maxpOff); writeBe32(buf + 40, 6);
  // 2: hhea
  writeBe32(buf + 44, 0x68686561); writeBe32(buf + 52, hheaOff); writeBe32(buf + 56, 36);
  // 3: hmtx
  writeBe32(buf + 60, 0x686D7478); writeBe32(buf + 68, hmtxOff); writeBe32(buf + 72, 4);
  // 4: cmap
  writeBe32(buf + 76, 0x636D6170); writeBe32(buf + 84, cmapOff); writeBe32(buf + 88, 40);
  // 5: loca
  writeBe32(buf + 92, 0x6C6F6361); writeBe32(buf + 100, locaOff); writeBe32(buf + 104, (numGlyphs + 1) * 2);
  // 6: glyf
  writeBe32(buf + 108, 0x676C7966); writeBe32(buf + 116, glyfOff); writeBe32(buf + 120, glyfLen);

  // head
  writeBe32(buf + (headOff as usize), 0x00010000);
  writeBe16(buf + ((headOff + 18) as usize), 1000); // unitsPerEm
  writeBe16(buf + ((headOff + 50) as usize), 0);    // indexToLocFormat = 0 (short)

  // maxp
  writeBe32(buf + (maxpOff as usize), 0x00005000);
  writeBe16(buf + ((maxpOff + 4) as usize), numGlyphs);

  // hhea
  writeBe16(buf + ((hheaOff + 4) as usize), 800);    // ascent
  writeBe16(buf + ((hheaOff + 6) as usize), -200);   // descent
  writeBe16(buf + ((hheaOff + 34) as usize), 1);     // numberOfHMetrics

  // hmtx
  writeBe16(buf + (hmtxOff as usize), 600);          // advanceWidth
  writeBe16(buf + ((hmtxOff + 2) as usize), 50);     // lsb

  // cmap: 1 subtable (3, 1) -> format 4 at +12 with 2 segments (0x20..0x7E, 0xFFFF)
  writeBe16(buf + ((cmapOff + 2) as usize), 1);
  writeBe16(buf + ((cmapOff + 4) as usize), 3);
  writeBe16(buf + ((cmapOff + 6) as usize), 1);
  writeBe32(buf + ((cmapOff + 8) as usize), 12);
  let s4: usize = buf + ((cmapOff + 12) as usize);
  writeBe16(s4 + 0, 4);   // format
  writeBe16(s4 + 2, 28);  // length
  writeBe16(s4 + 6, 4);   // segCountX2 = 4 (2 segs)
  writeBe16(s4 + 14, 0x7E);
  writeBe16(s4 + 16, 0xFFFF);
  writeBe16(s4 + 20, 0x20);
  writeBe16(s4 + 22, 0xFFFF);
  writeBe16(s4 + 24, (1 - 0x20) & 0xFFFF);
  writeBe16(s4 + 26, 1);

  // loca & glyf: glyph 0 empty, glyphs 1..95 each have a simple 4-point box contour
  writeBe16(buf + (locaOff as usize), 0);
  for (let g: i32 = 1; g < numGlyphs; g++) {
    let gOff: i32 = (g - 1) * glyfPerGlyph;
    writeBe16(buf + ((locaOff + g * 2) as usize), gOff >> 1);
    let gp: usize = buf + ((glyfOff + gOff) as usize);
    writeBe16(gp + 0, 1);     // numberOfContours = 1
    writeBe16(gp + 2, 50);    // xMin
    writeBe16(gp + 4, 0);     // yMin
    writeBe16(gp + 6, 550);   // xMax
    writeBe16(gp + 8, 700);   // yMax
    writeBe16(gp + 10, 3);    // endPtsOfContours[0] = 3 (4 points)
    writeBe16(gp + 12, 0);    // instructionLength = 0
    // 4 flags (all on-curve=1, x/y short=0x02|0x04 -> 0x07? No: 0x01=on-curve, 0x00=16-bit signed dx/dy)
    store<u8>(gp + 14, 1 as u8);
    store<u8>(gp + 15, 1 as u8);
    store<u8>(gp + 16, 1 as u8);
    store<u8>(gp + 17, 1 as u8);
    // dx (4 * 2 bytes = 8 bytes): +50, +500, 0, -500 -> gp+18..25
    writeBe16(gp + 18, 50);
    writeBe16(gp + 20, 500);
    writeBe16(gp + 22, 0);
    writeBe16(gp + 24, -500);
    // dy (4 * 2 bytes = 8 bytes): 0, 0, +700, -700 -> gp+26..33
    writeBe16(gp + 26, 0);
    writeBe16(gp + 28, 0);
    writeBe16(gp + 30, 700);
    writeBe16(gp + 32, -700);
  }
  writeBe16(buf + ((locaOff + numGlyphs * 2) as usize), glyfLen >> 1);
  return totalLen;
}

function ensureGuiReady(): i32 {
  if (gBootPtr == 0) return -1;
  if (gVbeLfb == 0) {
    let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
    let activePml4: usize = gShellPml4 != 0 ? gShellPml4 : bs.kPml4;
    let lfb: usize = vbeInit(activePml4, 0, 640, 480);
    if (lfb != 0) {
      gVbeLfb = lfb;
      gVbeReady = 1;
      fbClear(0x00001020);
    } else {
      // Headless fallback 640x480x32bpp LFB
      gVbeLfb = kAlloc((640 * 480 * 4) as usize);
      gVbeReady = 1;
      for (let i: i32 = 0; i < 640 * 480 * 4; i += 4) {
        store<i32>(gVbeLfb + (i as usize), 0x00001020);
      }
    }
  }
  if (gTtfReady == 0) {
    let loaded: i32 = 0;
    if (gFatFs != 0) {
      let fn11: usize = kAlloc(16);
      let fnm: ptr<u8> = "FONT    TTF" as ptr<u8>;
      for (let i: i32 = 0; i < 11; i++) store<u8>(fn11 + (i as usize), load<u8>((fnm as usize) + (i as usize)));
      let fBuf: usize = kAlloc(65536);
      let fLen: i32 = fat32ReadFile(gFatFs, fn11, fBuf, 65536);
      if (fLen > 12 && scSetFont(fBuf as i64, fLen as i64) == (0 as i64)) loaded = 1;
    }
    if (loaded == 0) {
      let ttfMem: usize = kAlloc(4096);
      let ttfSz: i32 = buildBuiltinTtf(ttfMem);
      if (scSetFont(ttfMem as i64, ttfSz as i64) != (0 as i64)) return -2;
    }
  }
  return 0;
}

@Syscall(37)
fn scGfxText(strPtr: i64, len: i64, xyPacked: i64, color: i64): i64 {
  if (strPtr == (0 as i64) || len <= (0 as i64) || gBootPtr == 0) return -1 as i64;
  let x: i32 = (xyPacked >> (32 as i64)) as i32;
  let y: i32 = (xyPacked & (0xFFFFFFFF as i64)) as i32;
  if (ensureGuiReady() != 0) return -2 as i64;
  if (gTtfDrawScr == 0) gTtfDrawScr = kAlloc(8192);
  let nextX: i32 = ttfDrawText32(
    gTtfAtlas, gVbeLfb, 640 * 4, 640, 480,
    x, y, strPtr as usize, len as i32,
    0, color as i32, gTtfDrawScr
  );
  return nextX as i64;
}

@Syscall(38)
fn scGuiTerm(enable: i64): i64 {
  if (enable != (0 as i64)) {
    if (ensureGuiReady() != 0) return -1 as i64;
    if (gGuiTermEnabled == 0) {
      for (let i: i32 = 0; i < 640 * 480 * 4; i += 4) {
        store<i32>(gVbeLfb + (i as usize), 0x00001020);
      }
      gGuiTermX = 0;
      gGuiTermY = 0;
    }
    gGuiTermEnabled = 1;
    return 0 as i64;
  }
  gGuiTermEnabled = 0;
  return 0 as i64;
}

@Syscall(293)
fn scLinuxPipe2(pipefdPtr: i64, flags: i64): i64 {
  return linuxShimPipe(pipefdPtr, flags);
}

export fn main(): i32 {
  diBootAll();
  if (gFatFs == 0) return 1;
  mountDriveD();
  initXhci();
  mountDriveE();
  initSmpScheduler();

  let cmdName: usize = alloc(16);
  let nm: ptr<u8> = "COMMAND ELF" as ptr<u8>;
  for (let i: i32 = 0; i < 11; i++) store<u8>(cmdName + (i as usize), load<u8>((nm as usize) + (i as usize)));
  let elfBuf: usize = alloc(65536);
  let elfLen: i32 = fat32ReadFile(gFatFs, cmdName, elfBuf, 65536);
  if (elfLen <= 64) return 2;

  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  gShellPml4 = vmmCloneKernelPml4(bs.kPml4);
  let entry: usize = elf64LoadSegments(elfBuf, elfLen, gShellPml4);
  if (entry == 0) return 3;

  for (let sp: usize = 0; sp < (16384 as usize); sp += (4096 as usize)) {
    vmmMapPage4k(gShellPml4, (0x00700000 as usize) + sp, pmmAllocPage(), 0x07 as i64);
  }
  let dropStack: usize = pmmAllocPage();
  gUserFrame = buildInitialTrapFrame(dropStack + 4096, entry, 0x00703FF0 as usize, 1);
  if (gCpuStatePtr != 0) cpuSlot(0).userFrame = gUserFrame;
  taskInitTable(gShellPml4);

  dosConsoleOut("MSX-DOS-KERNEL BOOT\n" as ptr<u8> as usize, 20);
  initTimerPreempt();
  writeCr3(gShellPml4 as i64);
  intTrigger(0x21);
  writeCr3(bs.kPml4 as i64);

  dosConsoleOut("MSX-DOS-KERNEL EXIT OK\n" as ptr<u8> as usize, 23);
  return 0;
}
