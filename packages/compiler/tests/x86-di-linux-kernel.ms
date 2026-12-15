// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimalist DI-wired Linux-compatible x86-64 Kernel:
//   - Uses `kernelBootX64` (std/sys/rtos/kernel_boot.ms) & `linux_*` (std/sys/posix/linux_kernel.ms)
//   - Uses `@Provide` + auto-synthesized `diBootAll()` for subsystem bring-up
//   - Uses `@Syscall(nr)` + auto-synthesized `diSyscallDispatch()` for Linux ABI syscalls
//   - Uses `@Irq(14)` + auto-synthesized `diInstallIrqs(idt)` for demand-paging #PF
//   - Uses `callPtr(...)` for indirect vtable dispatch
import { alloc } from "../stage0/arena";
import { OS_TARGET_KERNEL64, osWriteConsole } from "../std/os/os";
import { idtSetGate } from "../std/sys/rtos/x86_idt";
import { KernelBootState, kernelBootX64 } from "../std/sys/rtos/kernel_boot";
import { virtioPciFindDevice, VirtqRing } from "../std/sys/drv/virtio";
import { VirtioBlkDev, virtioBlkInit } from "../std/sys/drv/virtio_blk";
import { Fat32Fs, fat32Mount, fat32ReadFile } from "../std/fs/fat32";
import { vfsInit, VfsState } from "../std/fs/vfs";
import {
  linuxCtx,
  linuxDropToUserIsr,
  linuxExitUserIsr,
  linuxKernelInit,
  linuxPageFaultIsr,
  linuxRunElf64,
  linuxSysArchPrctl,
  linuxSysBrk,
  linuxSysChdir,
  linuxSysClockGettime,
  linuxSysClose,
  linuxSysDup2,
  linuxSysExecve,
  linuxSysExit,
  linuxSysFaccessat,
  linuxSysFork,
  linuxSysFstat,
  linuxSysGetcwd,
  linuxSysGetdents64,
  linuxSysGetpid,
  linuxSysGetppid,
  linuxSysGetrandom,
  linuxSysIoctl,
  linuxSysLseek,
  linuxSysMmap,
  linuxSysMunmap,
  linuxSysNewfstatat,
  linuxSysOpen,
  linuxSysOpenat,
  linuxSysPipe,
  linuxSysPipe2,
  linuxSysRead,
  linuxSysRtSigaction,
  linuxSysRtSigprocmask,
  linuxSysSetTidAddress,
  linuxSysUname,
  linuxSysWait4,
  linuxSysWrite,
  linuxSysWritev,
} from "../std/sys/posix/linux_kernel";

let gBootPtr: usize = 0;
let gFatFs: usize = 0;
let gVfsPtr: usize = 0;

struct BootBean { ok: i32; }
struct StorageBean { ok: i32; }
struct LinuxBean { ok: i32; }

@Provide
fn provideBoot(): BootBean {
  gBootPtr = kernelBootX64(
    0x00800000 as usize,
    8192,
    fnAddr(diSyscallDispatch),
    fnAddr(linuxDropToUserIsr),
    fnAddr(linuxExitUserIsr)
  );
  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  diInstallIrqs(bs.idt);
  return changetype<BootBean>(alloc(8));
}

@Provide
fn provideStorage(): StorageBean {
  let blkSlot: i32 = virtioPciFindDevice(0x1001);
  let blkDev: usize = alloc(sizeof(VirtioBlkDev));
  let blkRing: usize = alloc(sizeof(VirtqRing));
  let rawBlkQ: usize = alloc(24576);
  let blkQMem: usize = (rawBlkQ + (4095 as usize)) & ~(4095 as usize);
  let blkScratch: usize = alloc(64);
  if (blkSlot >= 0) {
    virtioBlkInit(blkDev, blkSlot, blkRing, blkQMem, blkScratch);
    gFatFs = alloc(sizeof(Fat32Fs));
    fat32Mount(gFatFs, blkDev, alloc(512));
    gVfsPtr = alloc(sizeof(VfsState));
    vfsInit(gVfsPtr, gFatFs, alloc(4096));
  }
  return changetype<StorageBean>(alloc(8));
}

@Provide
fn provideLinux(): LinuxBean {
  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  linuxKernelInit(gBootPtr, gVfsPtr, bs.kPml4, bs.cpu0PerCpu, bs.syscallStackTop);
  return changetype<LinuxBean>(alloc(8));
}

@Irq(14) fn irqPageFault(): void { linuxPageFaultIsr(); }

@Syscall(0)   fn scRead(fd: i64, buf: i64, cnt: i64): i64 { return linuxSysRead(fd, buf, cnt); }
@Syscall(1)   fn scWrite(fd: i64, buf: i64, cnt: i64): i64 { return linuxSysWrite(fd, buf, cnt); }
@Syscall(2)   fn scOpen(p: i64, f: i64): i64 { return linuxSysOpen(p, f); }
@Syscall(3)   fn scClose(fd: i64): i64 { return linuxSysClose(fd); }
@Syscall(5)   fn scFstat(fd: i64, sb: i64): i64 { return linuxSysFstat(fd, sb); }
@Syscall(8)   fn scLseek(fd: i64, o: i64, w: i64): i64 { return linuxSysLseek(fd, o, w); }
@Syscall(9)   fn scMmap(a: i64, l: i64, p: i64, f: i64): i64 { return linuxSysMmap(a, l, p, f); }
@Syscall(11)  fn scMunmap(a: i64, l: i64): i64 { return linuxSysMunmap(a, l); }
@Syscall(12)  fn scBrk(b: i64): i64 { return linuxSysBrk(b); }
@Syscall(13)  fn scSigAct(s: i64, a: i64, o: i64): i64 { return linuxSysRtSigaction(s, a, o); }
@Syscall(14)  fn scSigMask(h: i64, s: i64, o: i64): i64 { return linuxSysRtSigprocmask(h, s, o); }
@Syscall(16)  fn scIoctl(fd: i64, r: i64, a: i64): i64 { return linuxSysIoctl(fd, r, a); }
@Syscall(20)  fn scWritev(fd: i64, iov: i64, cnt: i64): i64 { return linuxSysWritev(fd, iov, cnt); }
@Syscall(21)  fn scAccess(p: i64, m: i64): i64 { return linuxSysFaccessat(-100 as i64, p, m); }
@Syscall(22)  fn scPipe(fds: i64): i64 { return linuxSysPipe(fds); }
@Syscall(33)  fn scDup2(o: i64, n: i64): i64 { return linuxSysDup2(o, n); }
@Syscall(39)  fn scGetpid(): i64 { return linuxSysGetpid(); }
@Syscall(57)  fn scFork(): i64 { return linuxSysFork(); }
@Syscall(59)  fn scExecve(p: i64, a: i64, e: i64): i64 { return linuxSysExecve(p, a, e); }
@Syscall(60)  fn scExit(c: i64): i64 { return linuxSysExit(c); }
@Syscall(61)  fn scWait4(p: i64, st: i64, o: i64, r: i64): i64 { return linuxSysWait4(p, st, o, r); }
@Syscall(63)  fn scUname(b: i64): i64 { return linuxSysUname(b); }
@Syscall(79)  fn scGetcwd(b: i64, s: i64): i64 { return linuxSysGetcwd(b, s); }
@Syscall(80)  fn scChdir(p: i64): i64 { return linuxSysChdir(p); }
@Syscall(110) fn scGetppid(): i64 { return linuxSysGetppid(); }
@Syscall(158) fn scArchPrctl(c: i64, a: i64): i64 { return linuxSysArchPrctl(c, a); }
@Syscall(217) fn scGetdents64(fd: i64, d: i64, c: i64): i64 { return linuxSysGetdents64(fd, d, c); }
@Syscall(218) fn scSetTid(t: i64): i64 { return linuxSysSetTidAddress(t); }
@Syscall(228) fn scClockGettime(c: i64, tp: i64): i64 { return linuxSysClockGettime(c, tp); }
@Syscall(231) fn scExitGroup(c: i64): i64 { return linuxSysExit(c); }
@Syscall(257) fn scOpenat(d: i64, p: i64, f: i64): i64 { return linuxSysOpenat(d, p, f); }
@Syscall(262) fn scNewfstatat(d: i64, p: i64, sb: i64, f: i64): i64 { return linuxSysNewfstatat(d, p, sb, f); }
@Syscall(269) fn scFaccessat(d: i64, p: i64, m: i64): i64 { return linuxSysFaccessat(d, p, m); }
@Syscall(293) fn scPipe2(fds: i64, f: i64): i64 { return linuxSysPipe2(fds, f); }
@Syscall(318) fn scGetrandom(b: i64, l: i64, f: i64): i64 { return linuxSysGetrandom(b, l, f); }

function kprint(s: ptr<u8>, len: i32): void {
  osWriteConsole(OS_TARGET_KERNEL64, s as usize, len);
}

export fn main(): i32 {
  diBootAll();
  if (gFatFs == 0) return 1;

  let kprintFn: usize = fnAddr(kprint);
  callPtr(kprintFn, "MSX-DI-LINUX-KERNEL BOOT\n" as ptr<u8> as i64, 25 as i64);

  let binName: usize = alloc(16);
  let nm: ptr<u8> = "LINUX   ELF" as ptr<u8>;
  for (let i: i32 = 0; i < 11; i++) store<u8>(binName + (i as usize), load<u8>((nm as usize) + (i as usize)));
  let elfBuf: usize = alloc(65536);
  let elfLen: i32 = fat32ReadFile(gFatFs, binName, elfBuf, 65536);
  if (elfLen <= 64) return 2;

  let rc: i64 = linuxRunElf64(elfBuf, elfLen);
  if (rc != (0 as i64)) {
    let eb: usize = alloc(4);
    store<u8>(eb + 0, (48 + ((rc as i32) / 10)) as u8);
    store<u8>(eb + 1, (48 + ((rc as i32) % 10)) as u8);
    store<u8>(eb + 2, 10 as u8);
    osWriteConsole(OS_TARGET_KERNEL64, eb, 3);
    return 3;
  }
  kprint("MSX-DI-LINUX-KERNEL OK\n" as ptr<u8>, 23);
  return 0;
}
