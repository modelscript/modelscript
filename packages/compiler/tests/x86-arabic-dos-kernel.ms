// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86-64 Arabic DOS Kernel Verification:
//   - Bochs/QEMU VBE 640x480x32bpp Linear Framebuffer (`vbeInit` + `fbDrawGlyph8x16`)
//   - Arabic Contextual Shaping + Lam-Alif Ligatures + RTL/LTR BiDi (`arabicShapeAndReorder`)
//   - VFAT Long Filename (0x0F) UTF-8 directory listing (`fat32ListDirLfn`)
//   - Arabic PS/2 keyboard mode (`ps2SetArabicMode` / `ps2IsArabicMode`)
import { alloc } from "../stage0/arena";
import { OS_TARGET_KERNEL64, osWriteConsole } from "../std/platform/os/os";
import { KernelBootState, kernelBootX64 } from "../std/platform/sys/rtos/kernel_boot";
import { fbClear, fbDrawGlyph8x16, fbFillRect, vbeInit } from "../std/platform/sys/drv/vbe_fb";
import { ps2Init, ps2IsArabicMode, ps2SetArabicMode } from "../std/platform/sys/drv/ps2_kbd";
import { arabicShapeAndReorder } from "../std/text/arabic";
import { virtioPciFindDevice, VirtqRing } from "../std/platform/sys/drv/virtio";
import { VirtioBlkDev, virtioBlkInit } from "../std/platform/sys/drv/virtio_blk";
import { Fat32Fs, fat32ListDirLfn, fat32Mount } from "../std/platform/fs/fat32";

function kprint(s: ptr<u8>, len: i32): void {
  osWriteConsole(OS_TARGET_KERNEL64, s as usize, len);
}

function bytesContain(buf: usize, len: i32, pat: ptr<u8>, patLen: i32): bool {
  let pp: usize = pat as usize;
  for (let i: i32 = 0; i <= len - patLen; i++) {
    let ok: bool = true;
    for (let j: i32 = 0; j < patLen; j++) {
      if (load<u8>(buf + ((i + j) as usize)) != load<u8>(pp + (j as usize))) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

export function main(): i32 {
  let bsPtr: usize = kernelBootX64(0x00800000 as usize, 4096, 0, 0, 0);
  let bs: KernelBootState = (bsPtr as KernelBootState);

  // 1. Initialize VBE 640x480x32bpp Linear Framebuffer
  let lfb: usize = vbeInit(bs.kPml4, bs.ecamBase, 640, 480);
  if (lfb == 0) return 1;
  fbClear(0x00102030);
  fbFillRect(16, 16, 200, 32, 0x00224466);

  // 2. Shape Arabic UTF-8 + Lam-Alif + BiDi ("لا 12" -> "12 " + shaped Lam-Alif 0xFEFB)
  let inUtf8: usize = alloc(32);
  // UTF-8: ل (D9 84) + ا (D8 A7) + ' ' (20) + '1' (31) + '2' (32)
  store<u8>(inUtf8 + 0, 0xD9 as u8); store<u8>(inUtf8 + 1, 0x84 as u8);
  store<u8>(inUtf8 + 2, 0xD8 as u8); store<u8>(inUtf8 + 3, 0xA7 as u8);
  store<u8>(inUtf8 + 4, 0x20 as u8);
  store<u8>(inUtf8 + 5, 0x31 as u8);
  store<u8>(inUtf8 + 6, 0x32 as u8);

  let outRunes: usize = alloc(64);
  let scratch: usize = alloc(64);
  let nRunes: i32 = arabicShapeAndReorder(inUtf8, 7, outRunes, 16, 1, scratch);
  if (nRunes != 4) return 2;
  // RTL BiDi order: '1', '2', ' ', 0xFEFB (Lam-Alif isolated ligature)
  if (load<i32>(outRunes + 0) != 0x31) return 3;
  if (load<i32>(outRunes + 4) != 0x32) return 4;
  if (load<i32>(outRunes + 8) != 0x20) return 5;
  if (load<i32>(outRunes + 12) != 0xFEFB) return 6;

  // Render shaped glyph onto VBE LFB & verify pixel write
  let glyph: usize = alloc(16);
  for (let i: i32 = 0; i < 16; i++) store<u8>(glyph + (i as usize), 0xAA as u8);
  fbDrawGlyph8x16(2, 2, glyph, 0x00FFFFFF, 0x00102030);
  if (volatileLoad<i32>(lfb + (((2 * 16) * 640 + (2 * 8)) * 4) as usize) != 0x00FFFFFF) return 7;

  // 3. PS/2 Arabic mode toggle
  ps2Init(alloc(64));
  ps2SetArabicMode(1);
  if (ps2IsArabicMode() != 1) return 8;

  // 4. VFAT Long Filename (0x0F) UTF-8 directory listing on VirtIO-Blk FAT32
  let blkSlot: i32 = virtioPciFindDevice(0x1001);
  if (blkSlot < 0) return 9;
  let blkDev: usize = alloc(sizeof(VirtioBlkDev));
  let blkRing: usize = alloc(sizeof(VirtqRing));
  let rawBlkQ: usize = alloc(24576);
  let blkQMem: usize = (rawBlkQ + (4095usize)) & ((~(4095i64)) as usize);
  if (virtioBlkInit(blkDev, blkSlot, blkRing, blkQMem, alloc(64)) != 0) return 10;

  let fatFs: usize = alloc(sizeof(Fat32Fs));
  if (fat32Mount(fatFs, blkDev, alloc(512)) != 0) return 11;
  let dirBuf: usize = alloc(512);
  let lfnScratch: usize = alloc(256);
  let dirLen: i32 = fat32ListDirLfn(fatFs, dirBuf, 512, lfnScratch);
  if (dirLen <= 0) return 12;

  // Check for UTF-8 "مرحبا" (D9 85 D8 B1 D8 AD D8 A8 D8 A7) in LFN listing
  let arPat: usize = alloc(16);
  store<u8>(arPat + 0, 0xD9 as u8); store<u8>(arPat + 1, 0x85 as u8);
  store<u8>(arPat + 2, 0xD8 as u8); store<u8>(arPat + 3, 0xB1 as u8);
  store<u8>(arPat + 4, 0xD8 as u8); store<u8>(arPat + 5, 0xAD as u8);
  store<u8>(arPat + 6, 0xD8 as u8); store<u8>(arPat + 7, 0xA8 as u8);
  store<u8>(arPat + 8, 0xD8 as u8); store<u8>(arPat + 9, 0xA7 as u8);
  if (!bytesContain(dirBuf, dirLen, arPat as ptr<u8>, 10)) return 13;

  kprint("MSX-ARABIC-DOS OK\n" as ptr<u8>, 18);
  return 0;
}
