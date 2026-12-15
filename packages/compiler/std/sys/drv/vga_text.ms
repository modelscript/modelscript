// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86 VGA 80x25 Text Mode driver (0xB8000) with scrolling and hardware cursor.

export const VGA_TEXT_BASE: usize = 0xB8000 as usize;
export const VGA_COLS: i32 = 80;
export const VGA_ROWS: i32 = 25;

let gVgaRow: i32 = 0;
let gVgaCol: i32 = 0;
let gVgaAttr: i32 = 0x07; // Light gray on black

export function vgaSetCursor(row: i32, col: i32): void {
  let pos: i32 = row * VGA_COLS + col;
  outb(0x3D4, 14 as u8);
  outb(0x3D5, ((pos >> 8) & 0xFF) as u8);
  outb(0x3D4, 15 as u8);
  outb(0x3D5, (pos & 0xFF) as u8);
}

export function vgaSetAttr(attr: i32): void {
  gVgaAttr = attr & 0xFF;
}

export function vgaClear(): void {
  let cell: i32 = (gVgaAttr << 8) | 0x20;
  for (let i: i32 = 0; i < VGA_COLS * VGA_ROWS; i++) {
    let p: usize = VGA_TEXT_BASE + ((i * 2) as usize);
    volatileStore<u8>(p + 0, (cell & 0xFF) as u8);
    volatileStore<u8>(p + 1, ((cell >> 8) & 0xFF) as u8);
  }
  gVgaRow = 0;
  gVgaCol = 0;
  vgaSetCursor(0, 0);
}

export function vgaScroll(): void {
  for (let r: i32 = 1; r < VGA_ROWS; r++) {
    for (let c: i32 = 0; c < VGA_COLS; c++) {
      let dst: usize = VGA_TEXT_BASE + (((r - 1) * VGA_COLS + c) * 2) as usize;
      let src: usize = VGA_TEXT_BASE + ((r * VGA_COLS + c) * 2) as usize;
      volatileStore<u8>(dst + 0, volatileLoad<u8>(src + 0));
      volatileStore<u8>(dst + 1, volatileLoad<u8>(src + 1));
    }
  }
  let blank: usize = VGA_TEXT_BASE + (((VGA_ROWS - 1) * VGA_COLS) * 2) as usize;
  for (let c: i32 = 0; c < VGA_COLS; c++) {
    volatileStore<u8>(blank + ((c * 2) as usize), 0x20 as u8);
    volatileStore<u8>(blank + ((c * 2 + 1) as usize), gVgaAttr as u8);
  }
  gVgaRow = VGA_ROWS - 1;
}

export function vgaPutChar(ch: u8): void {
  let c: i32 = ch as i32;
  if (c == 10) {
    gVgaCol = 0;
    gVgaRow += 1;
  } else if (c == 13) {
    gVgaCol = 0;
  } else if (c == 8) {
    if (gVgaCol > 0) {
      gVgaCol -= 1;
      let p: usize = VGA_TEXT_BASE + ((gVgaRow * VGA_COLS + gVgaCol) * 2) as usize;
      volatileStore<u8>(p + 0, 0x20 as u8);
      volatileStore<u8>(p + 1, gVgaAttr as u8);
    }
  } else {
    let p: usize = VGA_TEXT_BASE + ((gVgaRow * VGA_COLS + gVgaCol) * 2) as usize;
    volatileStore<u8>(p + 0, ch);
    volatileStore<u8>(p + 1, gVgaAttr as u8);
    gVgaCol += 1;
    if (gVgaCol >= VGA_COLS) {
      gVgaCol = 0;
      gVgaRow += 1;
    }
  }
  if (gVgaRow >= VGA_ROWS) {
    vgaScroll();
  }
  vgaSetCursor(gVgaRow, gVgaCol);
}

export function vgaWrite(ptr: usize, len: i32): void {
  if (ptr == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i++) {
    vgaPutChar(load<u8>(ptr + (i as usize)));
  }
}
