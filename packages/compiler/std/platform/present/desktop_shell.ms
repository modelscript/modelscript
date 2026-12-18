// SPDX-License-Identifier: AGPL-3.0-or-later
// Runnable Reference Desktop Shell & Window Manager Renderer.
// Zero-allocation: renders wallpaper, decorated windows, 5x7 bitmap text, media blit, taskbar, & cursor.

import { KERR_INVAL, KERR_NOSPC, KERR_OK, memZero } from "../sys/core/types";

export const DESKTOP_MAX_WINDOWS: i32 = 4;

export struct DesktopWindow {
  used: i32;
  active: i32;
  x: i32;
  y: i32;
  w: i32;
  h: i32;
  bodyRgba8: i32;
  hasMedia: i32;
  titlePtr: usize;
  titleLen: i32;
  _pad0: i32;
}

export struct DesktopShell {
  fbPtr: usize;
  windowsPtr: usize;
  maxWindows: i32;
  winCount: i32;
  width: i32;
  height: i32;
  strideBytes: i32;
  taskbarH: i32;
  cursorX: i32;
  cursorY: i32;
  framesRendered: i64;
}

export function desktopWindowsRequiredBytes(maxWindows: i32): i32 {
  if (maxWindows <= 0) return 0;
  return maxWindows * (sizeof(DesktopWindow) as i32);
}

@no_alloc
export function desktopInit(
  dsPtr: usize,
  winMemPtr: usize,
  maxWindows: i32,
  fbPtr: usize,
  width: i32,
  height: i32,
  strideBytes: i32
): i32 {
  if (dsPtr == 0 || winMemPtr == 0 || fbPtr == 0 || maxWindows <= 0 || width <= 0 || height <= 0 || strideBytes < width * 4) {
    return KERR_INVAL;
  }
  memZero(dsPtr, sizeof(DesktopShell));
  memZero(winMemPtr, desktopWindowsRequiredBytes(maxWindows));
  let d: DesktopShell = (dsPtr as DesktopShell);
  d.fbPtr = fbPtr;
  d.windowsPtr = winMemPtr;
  d.maxWindows = maxWindows;
  d.width = width;
  d.height = height;
  d.strideBytes = strideBytes;
  d.taskbarH = 12 if height >= 64 else 6;
  d.cursorX = width >> 1;
  d.cursorY = height >> 1;
  return KERR_OK;
}

@no_alloc
export function desktopAddWindow(
  dsPtr: usize,
  x: i32,
  y: i32,
  w: i32,
  h: i32,
  titlePtr: usize,
  titleLen: i32,
  bodyRgba8: i32,
  hasMedia: i32,
  active: i32
): i32 {
  if (dsPtr == 0 || w <= 0 || h <= 0) return KERR_INVAL;
  let d: DesktopShell = (dsPtr as DesktopShell);
  if (d.winCount >= d.maxWindows) return KERR_NOSPC;
  let id: i32 = d.winCount;
  d.winCount = id + 1;
  let wp: usize = d.windowsPtr + ((id * (sizeof(DesktopWindow) as i32)) as usize);
  let win: DesktopWindow = (wp as DesktopWindow);
  win.used = 1;
  win.active = 1 if active != 0 else 0;
  win.x = x;
  win.y = y;
  win.w = w;
  win.h = h;
  win.titlePtr = titlePtr;
  win.titleLen = titleLen;
  win.bodyRgba8 = bodyRgba8;
  win.hasMedia = 1 if hasMedia != 0 else 0;
  return id;
}

@no_alloc
function putPx(d: DesktopShell, x: i32, y: i32, rgba8: i32): void {
  if (x < 0 || y < 0 || x >= d.width || y >= d.height) return;
  let off: usize = ((y * d.strideBytes) + (x * 4)) as usize;
  store<i32>(d.fbPtr + off, rgba8);
}

@no_alloc
function fillRect(d: DesktopShell, x: i32, y: i32, w: i32, h: i32, rgba8: i32): void {
  let x0: i32 = 0 if x < 0 else x;
  let y0: i32 = 0 if y < 0 else y;
  let x1: i32 = d.width if (x + w) > d.width else (x + w);
  let y1: i32 = d.height if (y + h) > d.height else (y + h);
  for (let yy: i32 = y0; yy < y1; yy++) {
    let rowBase: usize = d.fbPtr + ((yy * d.strideBytes) as usize);
    for (let xx: i32 = x0; xx < x1; xx++) {
      store<i32>(rowBase + ((xx * 4) as usize), rgba8);
    }
  }
}

// 5x7 compact bitmap rows (5 bits per row, LSB on right; 7 rows packed as 7 * 5 bits -> i64 or 2 i32s)
@no_alloc
function glyphRowBits(ch: i32, row: i32): i32 {
  // Normalize lowercase 'a'..'z' to 'A'..'Z'
  let c: i32 = (ch - 32) if (ch >= 97 && ch <= 122) else ch;
  if (c == 77) { // 'M'
    if (row == 0 || row == 4 || row == 5 || row == 6) return 17; // 10001
    if (row == 1) return 27; // 11011
    if (row == 2 || row == 3) return 21; // 10101
  }
  if (c == 83) { // 'S'
    if (row == 0 || row == 3 || row == 6) return 14;
    if (row == 1 || row == 2) return 16;
    return 1;
  }
  if (c == 88) { // 'X'
    if (row == 0 || row == 1 || row == 5 || row == 6) return 17;
    if (row == 2 || row == 4) return 10;
    return 4;
  }
  if (c == 68) { // 'D'
    if (row == 0 || row == 6) return 30;
    return 17;
  }
  if (c == 69) { // 'E'
    if (row == 0 || row == 6) return 31;
    if (row == 3) return 28;
    return 16;
  }
  if (c == 79) { // 'O'
    if (row == 0 || row == 6) return 14;
    return 17;
  }
  if (c == 84) { // 'T'
    if (row == 0) return 31;
    return 4;
  }
  if (c == 80) { // 'P'
    if (row == 0 || row == 3) return 30;
    if (row == 1 || row == 2) return 17;
    return 16;
  }
  if (c == 65) { // 'A'
    if (row == 0) return 14;
    if (row == 3) return 31;
    return 17;
  }
  if (c == 73) { // 'I'
    if (row == 0 || row == 6) return 14;
    return 4;
  }
  if (c == 76) { // 'L'
    if (row == 6) return 31;
    return 16;
  }
  if (c == 86) { // 'V'
    if (row < 5) return 17;
    if (row == 5) return 10;
    return 4;
  }
  if (c >= 48 && c <= 57) { // '0'..'9' fallback box / digit bar
    if (row == 0 || row == 6) return 14;
    if (row == 3) return 4 if (c & 1) != 0 else 14;
    return 17;
  }
  if (c == 58) { // ':'
    return 4 if (row == 2 || row == 4) else 0;
  }
  if (c == 45) { // '-'
    return 14 if row == 3 else 0;
  }
  if (c == 32) return 0;
  // Generic recognizable glyph fallback for any other printable ASCII
  if (row == 0 || row == 6) return 31;
  return 17 if (row & 1) == 0 else 21;
}

@no_alloc
export function desktopDrawGlyph(dsPtr: usize, x: i32, y: i32, ch: i32, fgRgba8: i32): void {
  if (dsPtr == 0) return;
  let d: DesktopShell = (dsPtr as DesktopShell);
  for (let r: i32 = 0; r < 7; r++) {
    let bits: i32 = glyphRowBits(ch, r);
    for (let c: i32 = 0; c < 5; c++) {
      if ((bits & (1 << (4 - c))) != 0) {
        putPx(d, x + c, y + r, fgRgba8);
      }
    }
  }
}

@no_alloc
export function desktopDrawText(
  dsPtr: usize,
  x: i32,
  y: i32,
  textPtr: usize,
  textLen: i32,
  fgRgba8: i32
): void {
  if (dsPtr == 0 || textPtr == 0 || textLen <= 0) return;
  for (let i: i32 = 0; i < textLen; i++) {
    let ch: i32 = load<u8>(textPtr + (i as usize)) as i32;
    desktopDrawGlyph(dsPtr, x + i * 6, y, ch, fgRgba8);
  }
}

@no_alloc
function drawCursor(d: DesktopShell, cx: i32, cy: i32): void {
  // 5x7 white arrow pointer with dark outline
  for (let dy: i32 = 0; dy < 7; dy++) {
    let span: i32 = (dy + 1) if dy < 5 else (7 - dy);
    for (let dx: i32 = 0; dx < span; dx++) {
      let edge: bool = dx == 0 || dx == span - 1 || dy == 6;
      putPx(d, cx + dx, cy + dy, (0xFF101010 as i32) if edge else (0xFFFFFFFF as i32));
    }
  }
}

@no_alloc
export function desktopRenderFrame(
  dsPtr: usize,
  mediaPixelsPtr: usize,
  mediaW: i32,
  mediaH: i32
): i32 {
  if (dsPtr == 0) return KERR_INVAL;
  let d: DesktopShell = (dsPtr as DesktopShell);
  if (d.fbPtr == 0 || d.width <= 0 || d.height <= 0) return KERR_INVAL;

  // 1) Desktop gradient wallpaper
  for (let y: i32 = 0; y < d.height - d.taskbarH; y++) {
    let t: i32 = (y * 64) / d.height;
    let r: i32 = 20 + t;
    let g: i32 = 34 + t;
    let b: i32 = 72 + t;
    let bg: i32 = r | (g << 8) | (b << 16) | (-16777216); // alpha 0xFF
    let rowBase: usize = d.fbPtr + ((y * d.strideBytes) as usize);
    for (let x: i32 = 0; x < d.width; x++) {
      store<i32>(rowBase + ((x * 4) as usize), bg);
    }
  }

  // 2) Draw inactive windows then active window on top
  for (let pass: i32 = 0; pass < 2; pass++) {
    for (let i: i32 = 0; i < d.winCount; i++) {
      let wp: usize = d.windowsPtr + ((i * (sizeof(DesktopWindow) as i32)) as usize);
      let win: DesktopWindow = (wp as DesktopWindow);
      if (win.used == 0 || win.active != pass) continue;

      let titleH: i32 = 10 if win.h >= 24 else 6;
      let borderCol: i32 = (0xFF55A0FF as i32) if win.active != 0 else (0xFF555566 as i32);
      let titleCol: i32 = (0xFF2B5B9E as i32) if win.active != 0 else (0xFF3A3A48 as i32);

      // Outer border + titlebar + body
      fillRect(d, win.x, win.y, win.w, win.h, borderCol);
      fillRect(d, win.x + 1, win.y + 1, win.w - 2, titleH, titleCol);
      fillRect(d, win.x + 1, win.y + 1 + titleH, win.w - 2, win.h - titleH - 2, win.bodyRgba8);

      // Close button (top-right)
      if (win.w >= 12) {
        fillRect(d, win.x + win.w - 6, win.y + 2, 4, 4, 0xFFE04848 as i32);
      }
      if (win.titlePtr != 0 && win.titleLen > 0) {
        desktopDrawText(dsPtr, win.x + 3, win.y + 2, win.titlePtr, win.titleLen, 0xFFFFFFFF as i32);
      }

      // Blit live media frame into client area if enabled
      if (win.hasMedia != 0 && mediaPixelsPtr != 0 && mediaW > 0 && mediaH > 0) {
        let cx: i32 = win.x + 2;
        let cy: i32 = win.y + titleH + 2;
        let maxW: i32 = win.w - 4;
        let maxH: i32 = win.h - titleH - 4;
        let bw: i32 = mediaW if mediaW < maxW else maxW;
        let bh: i32 = mediaH if mediaH < maxH else maxH;
        for (let my: i32 = 0; my < bh; my++) {
          for (let mx: i32 = 0; mx < bw; mx++) {
            let mpx: i32 = load<i32>(mediaPixelsPtr + (((my * mediaW + mx) * 4) as usize));
            putPx(d, cx + mx, cy + my, mpx);
          }
        }
      }
    }
  }

  // 3) Taskbar + MSX label at bottom
  fillRect(d, 0, d.height - d.taskbarH, d.width, d.taskbarH, 0xFF181A24 as i32);
  desktopDrawText(dsPtr, 4, d.height - d.taskbarH + 2, "MSX OS" as usize, 6, 0xFFE8EEF8 as i32);

  // 4) Hardware-like pointer cursor overlay
  drawCursor(d, d.cursorX, d.cursorY);
  d.framesRendered = d.framesRendered + (1i64);
  return KERR_OK;
}
