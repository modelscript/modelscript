// SPDX-License-Identifier: AGPL-3.0-or-later
// Bochs / QEMU std-vga VBE Linear Framebuffer driver (0x1CE/0x1CF) + 8x16 glyph renderer.
import { stdAlloc } from "../../../alloc/arena";
import { vmmMapMmioRange } from "../mp/vmm";
import { pciEnableAndMapBar, pciFindDevice, PciDev } from "./pci";

const VBE_IOPORT_INDEX: i32 = 0x01CE;
const VBE_IOPORT_DATA: i32 = 0x01CF;

let gFbBase: usize = 0;
let gFbWidth: i32 = 0;
let gFbHeight: i32 = 0;

function vbeWriteReg(idx: i32, val: i32): void {
  outw(VBE_IOPORT_INDEX, idx);
  outw(VBE_IOPORT_DATA, val);
  ioBarrier();
}

function vbeReadReg(idx: i32): i32 {
  outw(VBE_IOPORT_INDEX, idx);
  ioBarrier();
  return inw(VBE_IOPORT_DATA);
}

export function vbeInit(pml4: usize, ecamBase: usize, width: i32, height: i32): usize {
  let id: i32 = vbeReadReg(0);
  if (id < 0xB0C0 || id > 0xB0C6) return 0;

  let pciDev: usize = stdAlloc(sizeof(PciDev));
  if (pciFindDevice(ecamBase, 0x1234, 0x1111, pciDev) != 1) return 0;
  let lfbPhys: usize = pciEnableAndMapBar(pml4, pciDev, 0, 0);
  if (lfbPhys == 0) return 0;
  vmmMapMmioRange(pml4, lfbPhys, ((width * height * 4) as usize));

  vbeWriteReg(4, 0);        // VBE_DISPI_DISABLED
  vbeWriteReg(1, width);    // XRES
  vbeWriteReg(2, height);   // YRES
  vbeWriteReg(3, 32);       // BPP = 32
  vbeWriteReg(4, 0x41);     // VBE_DISPI_ENABLED | VBE_DISPI_LFB_ENABLED

  gFbBase = lfbPhys;
  gFbWidth = width;
  gFbHeight = height;
  return lfbPhys;
}

export function fbWidth(): i32 { return gFbWidth; }
export function fbHeight(): i32 { return gFbHeight; }

export function fbPutPixel(x: i32, y: i32, rgb: i32): void {
  if (gFbBase == 0 || x < 0 || y < 0 || x >= gFbWidth || y >= gFbHeight) return;
  let off: usize = (((y * gFbWidth + x) * 4) as usize);
  volatileStore<i32>(gFbBase + off, rgb);
}

export function fbFillRect(x: i32, y: i32, w: i32, h: i32, rgb: i32): void {
  if (gFbBase == 0) return;
  for (let dy: i32 = 0; dy < h; dy++) {
    let py: i32 = y + dy;
    if (py < 0 || py >= gFbHeight) continue;
    for (let dx: i32 = 0; dx < w; dx++) {
      let px: i32 = x + dx;
      if (px >= 0 && px < gFbWidth) {
        volatileStore<i32>(gFbBase + (((py * gFbWidth + px) * 4) as usize), rgb);
      }
    }
  }
}

export function fbClear(rgb: i32): void {
  fbFillRect(0, 0, gFbWidth, gFbHeight, rgb);
}

// Draw an 8x16 monochrome glyph (16 bytes, MSB = leftmost pixel) at text cell (col, row)
export function fbDrawGlyph8x16(col: i32, row: i32, glyph16: usize, fgRgb: i32, bgRgb: i32): void {
  if (gFbBase == 0 || glyph16 == 0) return;
  let px0: i32 = col * 8;
  let py0: i32 = row * 16;
  for (let dy: i32 = 0; dy < 16; dy++) {
    let bits: i32 = load<u8>(glyph16 + (dy as usize)) as i32;
    let py: i32 = py0 + dy;
    if (py < 0 || py >= gFbHeight) continue;
    for (let dx: i32 = 0; dx < 8; dx++) {
      let px: i32 = px0 + dx;
      if (px >= 0 && px < gFbWidth) {
        let on: bool = ((bits >> (7 - dx)) & 1) != 0;
        volatileStore<i32>(gFbBase + (((py * gFbWidth + px) * 4) as usize), fgRgb if on else bgRgb);
      }
    }
  }
}
