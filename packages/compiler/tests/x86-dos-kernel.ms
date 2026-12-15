// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86-64 DOS-like Kernel + COMMAND.ELF Shell:
//   - DI-wired boot (`diBootAll`, `@Provide`, `@Syscall` -> `diSyscallDispatch`)
//   - Dual VGA 80x25 Text Mode (0xB8000) + COM1 (0x3F8) console
//   - Dual PS/2 Keyboard (0x60) + COM1 RX input
//   - FAT32 DIR, TYPE, COPY, DEL, REN + PIT sleep/beep + foreground EXEC
import { alloc } from "../stage0/arena";
import { OS_TARGET_KERNEL64, osWriteConsole } from "../std/os/os";
import { KernelBootState, kernelBootX64 } from "../std/sys/rtos/kernel_boot";
import { pmmAllocPage, vmmCloneKernelPml4, vmmFreeUserSpace, vmmMapPage4k } from "../std/sys/mp/vmm";
import { buildInitialTrapFrame, elf64LoadSegments } from "../std/sys/mp/elf_loader";
import { IA32_KERNEL_GS_BASE } from "../std/sys/rtos/x86_smp";
import { vgaClear, vgaWrite } from "../std/sys/drv/vga_text";
import { ps2Init, ps2PollChar } from "../std/sys/drv/ps2_kbd";
import { pcSpeakerBeep, pitSleepMs } from "../std/sys/rtos/pit";
import { virtioPciFindDevice, VirtqRing } from "../std/sys/drv/virtio";
import { VirtioBlkDev, virtioBlkInit } from "../std/sys/drv/virtio_blk";
import {
  Fat32Fs,
  fat32Chdir,
  fat32DeleteFile,
  fat32ListDir,
  fat32ListDirLfn,
  fat32Mkdir,
  fat32Mount,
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
let gLfnScratch: usize = 0;
let gArabicScratch: usize = 0;
let gArabicRunes: usize = 0;
let gGlyph16: usize = 0;
let gTtfReady: i32 = 0;
let gTtfFont: usize = 0;
let gTtfAtlas: usize = 0;
let gTtfDrawScr: usize = 0;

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
    let blkQMem: usize = (rawBlkQ + (4095 as usize)) & ~(4095 as usize);
    if (virtioBlkInit(blkDev, blkSlot, blkRing, blkQMem, alloc(64)) == 0) {
      gFatFs = alloc(sizeof(Fat32Fs));
      fat32Mount(gFatFs, blkDev, alloc(512));
    }
  }
  return changetype<DiskBean>(alloc(8));
}

@interrupt
fn dosDropToUserIsr(frame: usize): usize {
  gKernelFrame = frame;
  return gUserFrame;
}

@interrupt
fn dosExitUserIsr(frame: usize): usize {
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
    let nextX: i32 = ttfDrawText32(
      gTtfAtlas, gVbeLfb, 640 * 4, 640, 480,
      gFbCol * 8, gFbRow * 16, ptr, len,
      (gCodePage == 720 || isLfnPath(ptr, len)) ? 1 : 0,
      gFbFgColor, gTtfDrawScr
    );
    gFbCol = nextX / 8;
    if (gFbCol >= 80 || load<u8>(ptr + ((len - 1) as usize)) == (10 as u8)) {
      fbAdvanceRow();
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

function dosConsoleOut(ptr: usize, len: i32): void {
  if (ptr == 0 || len <= 0) return;
  vgaWrite(ptr, len);
  osWriteConsole(OS_TARGET_KERNEL64, ptr, len);
  fbRenderLine(ptr, len);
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

@Syscall(0)
fn scReadKey(): i64 {
  while (true) {
    if (((inb(0x3FD) as i32) & 0x01) != 0) {
      return (inb(0x3F8) as i32) as i64;
    }
    let pk: i32 = ps2PollChar();
    if (pk != 0) return pk as i64;
    ioBarrier();
  }
  return 0 as i64;
}

@Syscall(1)
fn scWrite(ptr: i64, len: i64): i64 {
  dosConsoleOut(ptr as usize, len as i32);
  return len;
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
fn scDelete(pathPtr: i64): i64 {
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

@Syscall(7)
fn scExec(pathPtr: i64): i64 {
  if (gFatFs == 0 || pathPtr == (0 as i64)) return -1 as i64;
  let n11: usize = alloc(16);
  normalizeName83(pathPtr as usize, n11);
  let elfBuf: usize = alloc(65536);
  let elfLen: i32 = fat32ReadFile(gFatFs, n11, elfBuf, 65536);
  if (elfLen <= 64) return -1 as i64;

  let bs: KernelBootState = changetype<KernelBootState>(gBootPtr);
  let childPml4: usize = vmmCloneKernelPml4(bs.kPml4);
  let entry: usize = elf64LoadSegments(elfBuf, elfLen, childPml4);
  if (entry == 0) { osWriteConsole(OS_TARGET_KERNEL64, "X2\n" as ptr<u8> as usize, 3); return -1 as i64; }

  for (let sp: usize = 0; sp < (16384 as usize); sp += (4096 as usize)) {
    vmmMapPage4k(childPml4, (0x00700000 as usize) + sp, pmmAllocPage(), 0x07 as i64);
  }
  let dropStack: usize = pmmAllocPage();
  let savedKernelFrame: usize = gKernelFrame;
  let savedUserFrame: usize = gUserFrame;
  let childSysStack: usize = pmmAllocPage() + (4096 as usize);

  gUserFrame = buildInitialTrapFrame(dropStack + 4096, entry, 0x00703FF0 as usize, 1);
  gExecDepth += 1;
  gChildExitCode = 0;
  store<i64>(bs.cpu0PerCpu + 0, childSysStack as i64);
  wrmsr(IA32_KERNEL_GS_BASE, bs.cpu0PerCpu as i64);
  writeCr3(childPml4 as i64);
  intTrigger(0x21);

  // Child exited -> restore COMMAND.ELF state
  store<i64>(bs.cpu0PerCpu + 0, bs.syscallStackTop as i64);
  gExecDepth -= 1;
  gKernelFrame = savedKernelFrame;
  gUserFrame = savedUserFrame;
  writeCr3(gShellPml4 as i64);
  vmmFreeUserSpace(childPml4);
  return gChildExitCode;
}

@Syscall(8)
fn scCls(): i64 {
  vgaClear();
  if (gVbeReady != 0) {
    fbClear(0x00001020);
    gFbCol = 0;
    gFbRow = 0;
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
  normalizeName83(p, n11);
  return fat32Chdir(gFatFs, n11) as i64;
}

@Syscall(12)
fn scMkdir(pathPtr: i64): i64 {
  if (gFatFs == 0 || pathPtr == (0 as i64)) return -1 as i64;
  let n11: usize = alloc(16);
  normalizeName83(pathPtr as usize, n11);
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
fn scSleep(ms: i64): i64 {
  pitSleepMs(ms as i32);
  return 0 as i64;
}

@Syscall(10)
fn scBeep(freq: i64, ms: i64): i64 {
  pcSpeakerBeep(freq as i32, ms as i32);
  return 0 as i64;
}

@Syscall(60)
fn scExit(code: i64): i64 {
  if (gExecDepth > 0) {
    gChildExitCode = code;
    intTrigger(0x22);
    return 0 as i64;
  }
  gShellExitCode = code;
  intTrigger(0x22);
  return 0 as i64;
}

export fn main(): i32 {
  diBootAll();
  if (gFatFs == 0) return 1;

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

  dosConsoleOut("MSX-DOS-KERNEL BOOT\n" as ptr<u8> as usize, 20);
  writeCr3(gShellPml4 as i64);
  intTrigger(0x21);
  writeCr3(bs.kPml4 as i64);

  dosConsoleOut("MSX-DOS-KERNEL EXIT OK\n" as ptr<u8> as usize, 23);
  return 0;
}
