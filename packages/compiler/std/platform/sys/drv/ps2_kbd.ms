// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86 PS/2 Keyboard (Set-1 scancodes, port 0x60/0x64) with shift state & ring buffer.

let gPs2Shift: i32 = 0;
let gPs2Alt: i32 = 0;
let gPs2Arabic: i32 = 0;
let gPs2Buf: usize = 0;
let gPs2Head: i32 = 0;
let gPs2Tail: i32 = 0;

export function ps2Init(ringBuf64: usize): void {
  gPs2Buf = ringBuf64;
  gPs2Head = 0;
  gPs2Tail = 0;
  gPs2Shift = 0;
  gPs2Alt = 0;
  gPs2Arabic = 0;
}

export function ps2SetArabicMode(enabled: i32): void {
  gPs2Arabic = 1 if enabled != 0 else 0;
}

export function ps2IsArabicMode(): i32 {
  return gPs2Arabic;
}

function scancodeToArabicRune(sc: i32): i32 {
  // Standard Arabic 101/102 layout (Set-1 scancodes -> Unicode U+06xx)
  if (sc == 0x10) return 0x0636; // Q -> ض
  if (sc == 0x11) return 0x0635; // W -> ص
  if (sc == 0x12) return 0x062B; // E -> ث
  if (sc == 0x13) return 0x0642; // R -> ق
  if (sc == 0x14) return 0x0641; // T -> ف
  if (sc == 0x15) return 0x063A; // Y -> غ
  if (sc == 0x16) return 0x0639; // U -> ع
  if (sc == 0x17) return 0x0647; // I -> ه
  if (sc == 0x18) return 0x062E; // O -> خ
  if (sc == 0x19) return 0x062D; // P -> ح
  if (sc == 0x1A) return 0x062C; // [ -> ج
  if (sc == 0x1B) return 0x062F; // ] -> د
  if (sc == 0x1E) return 0x0634; // A -> ش
  if (sc == 0x1F) return 0x0633; // S -> س
  if (sc == 0x20) return 0x064A; // D -> ي
  if (sc == 0x21) return 0x0628; // F -> ب
  if (sc == 0x22) return 0x0644; // G -> ل
  if (sc == 0x23) return 0x0623 if gPs2Shift != 0 else 0x0627; // H -> ا / أ
  if (sc == 0x24) return 0x062A; // J -> ت
  if (sc == 0x25) return 0x0646; // K -> ن
  if (sc == 0x26) return 0x0645; // L -> م
  if (sc == 0x27) return 0x0643; // ; -> ك
  if (sc == 0x28) return 0x0637; // ' -> ط
  if (sc == 0x2C) return 0x0626; // Z -> ئ
  if (sc == 0x2D) return 0x0621; // X -> ء
  if (sc == 0x2E) return 0x0624; // C -> ؤ
  if (sc == 0x2F) return 0x0631; // V -> ر
  if (sc == 0x31) return 0x0649; // N -> ى
  if (sc == 0x32) return 0x0629; // M -> ة
  if (sc == 0x33) return 0x0648; // , -> و
  if (sc == 0x34) return 0x0632; // . -> ز
  if (sc == 0x35) return 0x0638; // / -> ظ
  return 0;
}

function scancodeToAscii(sc: i32): i32 {
  if (sc == 0x38) { gPs2Alt = 1; return 0; }
  if (sc == 0xB8) { gPs2Alt = 0; return 0; }
  if (sc == 0x2A || sc == 0x36) {
    gPs2Shift = 1;
    if (gPs2Alt != 0) gPs2Arabic = 0 if gPs2Arabic != 0 else 1;
    return 0;
  }
  if (sc == 0xAA || sc == 0xB6) { gPs2Shift = 0; return 0; }
  if ((sc & 0x80) != 0) return 0; // key release

  if (sc == 0x1C) return 10; // Enter
  if (sc == 0x0E) return 8;  // Backspace
  if (sc == 0x39) return 32; // Space
  if (sc == 0x0F) return 9;  // Tab
  if (gPs2Arabic != 0) {
    let ar: i32 = scancodeToArabicRune(sc);
    if (ar != 0) return ar;
  }

  // Number row 1..0 (0x02..0x0B)
  if (sc >= 0x02 && sc <= 0x0B) {
    let idx: i32 = 0 if sc == 0x0B else (sc - 1);
    if (gPs2Shift != 0) {
      if (idx == 0) return 41; // )
      if (idx == 1) return 33; // !
      if (idx == 2) return 64; // @
      if (idx == 3) return 35; // #
      if (idx == 4) return 36; // $
      if (idx == 5) return 37; // %
      if (idx == 6) return 94; // ^
      if (idx == 7) return 38; // &
      if (idx == 8) return 42; // *
      if (idx == 9) return 40; // (
    }
    return 48 + idx;
  }

  // Letters Q..P (0x10..0x19)
  let base: i32 = 0;
  if (sc == 0x10) base = 113; else if (sc == 0x11) base = 119; else if (sc == 0x12) base = 101;
  else if (sc == 0x13) base = 114; else if (sc == 0x14) base = 116; else if (sc == 0x15) base = 121;
  else if (sc == 0x16) base = 117; else if (sc == 0x17) base = 105; else if (sc == 0x18) base = 111;
  else if (sc == 0x19) base = 112;
  // A..L (0x1E..0x26)
  else if (sc == 0x1E) base = 97;  else if (sc == 0x1F) base = 115; else if (sc == 0x20) base = 100;
  else if (sc == 0x21) base = 102; else if (sc == 0x22) base = 103; else if (sc == 0x23) base = 104;
  else if (sc == 0x24) base = 106; else if (sc == 0x25) base = 107; else if (sc == 0x26) base = 108;
  // Z..M (0x2C..0x32)
  else if (sc == 0x2C) base = 122; else if (sc == 0x2D) base = 120; else if (sc == 0x2E) base = 99;
  else if (sc == 0x2F) base = 118; else if (sc == 0x30) base = 98;  else if (sc == 0x31) base = 110;
  else if (sc == 0x32) base = 109;
  if (base != 0) return (base - 32) if gPs2Shift != 0 else base;

  if (sc == 0x0C) return 95 if gPs2Shift != 0 else 45; // - / _
  if (sc == 0x0D) return 43 if gPs2Shift != 0 else 61; // = / +
  if (sc == 0x33) return 60 if gPs2Shift != 0 else 44; // , / <
  if (sc == 0x34) return 62 if gPs2Shift != 0 else 46; // . / >
  if (sc == 0x35) return 63 if gPs2Shift != 0 else 47; // / / ?
  if (sc == 0x27) return 58 if gPs2Shift != 0 else 59; // ; / :
  if (sc == 0x2B) return 124 if gPs2Shift != 0 else 92; // \ / |
  return 0;
}

export function ps2IrqHandle(): void {
  let sc: i32 = inb(0x60) as i32;
  let ch: i32 = scancodeToAscii(sc);
  if (ch != 0 && gPs2Buf != 0) {
    let nxt: i32 = (gPs2Head + 1) & 63;
    if (nxt != gPs2Tail) {
      store<u8>(gPs2Buf + (gPs2Head as usize), ch as u8);
      gPs2Head = nxt;
    }
  }
}

export function ps2PollChar(): i32 {
  if (gPs2Buf != 0 && gPs2Head != gPs2Tail) {
    let ch: i32 = load<u8>(gPs2Buf + (gPs2Tail as usize)) as i32;
    gPs2Tail = (gPs2Tail + 1) & 63;
    return ch;
  }
  if (((inb(0x64) as i32) & 0x01) != 0) {
    let sc: i32 = inb(0x60) as i32;
    return scancodeToAscii(sc);
  }
  return 0;
}
