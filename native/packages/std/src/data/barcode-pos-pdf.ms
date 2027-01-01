// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure-ModelScript 1D Barcode encoders (Code128B, EAN-13), ESC/POS thermal printer command
// builder, Arabic contextual glyph shaper (Presentation Forms-B + Lam-Alef ligatures + RTL),
// and PDF/A-3b invoice generator (`@modelscript/std/data/barcode-pos-pdf`).
// Zero external/FFI dependencies — runs on C23, WASM, and elf-x64.
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String, utf8DecodeAt, utf8EncodeChar, utf8SeqLen } from "@modelscript/std/text/string";
import { QrEccLevel, encodeQrCode } from "./zatca-qr";

function bpErr(msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString(msg as usize));
}

function byteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

// ---------------------------------------------------------------------------
// 1D Barcodes (Code128B & EAN-13)
// ---------------------------------------------------------------------------

export struct Barcode1D {
  format: String;
  text: String;
  modules: Vector<u8>;
  moduleCount: i32;

  toSvg(modulePx: i32, heightPx: i32, quietModules: i32): String {
    let px = modulePx if modulePx > 0 else 2;
    let h = heightPx if heightPx > 0 else 64;
    let qz = quietModules if quietModules >= 0 else 10;
    let totalW = (this.moduleCount + 2 * qz) * px;
    let buf = new ByteBuffer(256 + (this.moduleCount as isize) * 16);

    buf.writeString("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 " as u8*);
    buf.writeDecimalI32(totalW);
    buf.writeByte(32);
    buf.writeDecimalI32(h);
    buf.writeString("\" width=\"" as u8*);
    buf.writeDecimalI32(totalW);
    buf.writeString("\" height=\"" as u8*);
    buf.writeDecimalI32(h);
    buf.writeString("\"><rect width=\"" as u8*);
    buf.writeDecimalI32(totalW);
    buf.writeString("\" height=\"" as u8*);
    buf.writeDecimalI32(h);
    buf.writeString("\" fill=\"#ffffff\"/>" as u8*);

    let i: i32 = 0;
    while (i < this.moduleCount) {
      if (this.modules.get(i as isize) != 0u8) {
        let start = i;
        while (i < this.moduleCount && this.modules.get(i as isize) != 0u8) {
          i += 1;
        }
        let rx = (start + qz) * px;
        let rw = (i - start) * px;
        buf.writeString("<rect x=\"" as u8*);
        buf.writeDecimalI32(rx);
        buf.writeString("\" y=\"0\" width=\"" as u8*);
        buf.writeDecimalI32(rw);
        buf.writeString("\" height=\"" as u8*);
        buf.writeDecimalI32(h);
        buf.writeString("\" fill=\"#000000\"/>" as u8*);
      } else {
        i += 1;
      }
    }

    buf.writeString("</svg>" as u8*);
    return buf.toView();
  }
}

function code128Pattern(code: i32): u8* {
  switch (code) {
    case 0: return "212222" as u8*;
    case 1: return "222122" as u8*;
    case 2: return "222221" as u8*;
    case 3: return "121223" as u8*;
    case 4: return "121322" as u8*;
    case 5: return "131222" as u8*;
    case 6: return "122213" as u8*;
    case 7: return "122312" as u8*;
    case 8: return "132212" as u8*;
    case 9: return "221213" as u8*;
    case 10: return "221312" as u8*;
    case 11: return "231212" as u8*;
    case 12: return "112232" as u8*;
    case 13: return "122132" as u8*;
    case 14: return "122231" as u8*;
    case 15: return "113222" as u8*;
    case 16: return "123122" as u8*;
    case 17: return "123221" as u8*;
    case 18: return "223211" as u8*;
    case 19: return "221132" as u8*;
    case 20: return "221231" as u8*;
    case 21: return "213212" as u8*;
    case 22: return "223112" as u8*;
    case 23: return "312131" as u8*;
    case 24: return "311222" as u8*;
    case 25: return "321122" as u8*;
    case 26: return "321221" as u8*;
    case 27: return "312212" as u8*;
    case 28: return "322112" as u8*;
    case 29: return "322211" as u8*;
    case 30: return "212123" as u8*;
    case 31: return "212321" as u8*;
    case 32: return "232121" as u8*;
    case 33: return "111323" as u8*;
    case 34: return "131123" as u8*;
    case 35: return "131321" as u8*;
    case 36: return "112313" as u8*;
    case 37: return "132113" as u8*;
    case 38: return "132311" as u8*;
    case 39: return "211313" as u8*;
    case 40: return "231113" as u8*;
    case 41: return "231311" as u8*;
    case 42: return "112133" as u8*;
    case 43: return "112331" as u8*;
    case 44: return "132131" as u8*;
    case 45: return "113123" as u8*;
    case 46: return "113321" as u8*;
    case 47: return "133121" as u8*;
    case 48: return "313121" as u8*;
    case 49: return "211331" as u8*;
    case 50: return "231131" as u8*;
    case 51: return "213113" as u8*;
    case 52: return "213311" as u8*;
    case 53: return "213131" as u8*;
    case 54: return "311123" as u8*;
    case 55: return "311321" as u8*;
    case 56: return "331121" as u8*;
    case 57: return "312113" as u8*;
    case 58: return "312311" as u8*;
    case 59: return "332111" as u8*;
    case 60: return "314111" as u8*;
    case 61: return "221411" as u8*;
    case 62: return "431111" as u8*;
    case 63: return "111224" as u8*;
    case 64: return "111422" as u8*;
    case 65: return "121124" as u8*;
    case 66: return "121421" as u8*;
    case 67: return "141122" as u8*;
    case 68: return "141221" as u8*;
    case 69: return "112214" as u8*;
    case 70: return "112412" as u8*;
    case 71: return "122114" as u8*;
    case 72: return "122411" as u8*;
    case 73: return "142112" as u8*;
    case 74: return "142211" as u8*;
    case 75: return "241211" as u8*;
    case 76: return "221114" as u8*;
    case 77: return "413111" as u8*;
    case 78: return "241112" as u8*;
    case 79: return "134111" as u8*;
    case 80: return "111242" as u8*;
    case 81: return "121142" as u8*;
    case 82: return "121241" as u8*;
    case 83: return "114212" as u8*;
    case 84: return "124112" as u8*;
    case 85: return "124211" as u8*;
    case 86: return "411212" as u8*;
    case 87: return "421112" as u8*;
    case 88: return "421211" as u8*;
    case 89: return "212141" as u8*;
    case 90: return "214121" as u8*;
    case 91: return "412121" as u8*;
    case 92: return "111143" as u8*;
    case 93: return "111341" as u8*;
    case 94: return "131141" as u8*;
    case 95: return "114113" as u8*;
    case 96: return "114311" as u8*;
    case 97: return "411113" as u8*;
    case 98: return "411311" as u8*;
    case 99: return "113141" as u8*;
    case 100: return "114131" as u8*;
    case 101: return "311141" as u8*;
    case 102: return "411131" as u8*;
    case 103: return "211412" as u8*;
    case 104: return "211214" as u8*;
    case 105: return "211232" as u8*;
    default: return "2331112" as u8*; // 106 = STOP
  }
}

function appendCode128Symbol(modules: Vector<u8>, code: i32): void {
  let pat = code128Pattern(code);
  let i: isize = 0;
  unsafe {
    while (pat[i] != 0u8) {
      let width = (pat[i] as i32) - 48;
      let dark: u8 = 1u8 if ((i & 1) == 0) else 0u8;
      for (let k = 0; k < width; k += 1) {
        modules.push(dark);
      }
      i += 1;
    }
  }
}

// Encodes printable ASCII (`32..126`) as Code 128B (Start-B 104, mod-103 checksum, Stop 106).
export function encodeCode128B(text: String): Barcode1D throws Error {
  if (text.len <= 0) {
    throw bpErr("code128b: empty input" as u8*);
  }
  for (let i: isize = 0; i < text.len; i += 1) {
    let ch = byteAt(text, i) as i32;
    if (ch < 32 || ch > 126) {
      throw bpErr("code128b: character outside printable ASCII 32..126" as u8*);
    }
  }

  let estModules = (text.len + 2) * 11 + 13;
  let modules = new Vector<u8>(estModules);

  // Start Code B = 104
  appendCode128Symbol(modules, 104);
  let checksum = 104;
  for (let i: isize = 0; i < text.len; i += 1) {
    let val = (byteAt(text, i) as i32) - 32;
    appendCode128Symbol(modules, val);
    checksum += val * ((i as i32) + 1);
  }
  let checkCode = checksum % 103;
  appendCode128Symbol(modules, checkCode);
  // Stop = 106 (13 modules)
  appendCode128Symbol(modules, 106);

  return Barcode1D {
    format: String.fromCString("CODE128B" as usize),
    text: text,
    modules: modules,
    moduleCount: modules.len as i32,
  };
}

// Computes the GS1 EAN-13 check digit for a 12-digit numeric string.
export function computeEan13CheckDigit(digits12: String): i32 throws Error {
  if (digits12.len != 12) {
    throw bpErr("ean13: expected exactly 12 digits for check digit calculation" as u8*);
  }
  let sum = 0;
  for (let i: isize = 0; i < 12; i += 1) {
    let ch = byteAt(digits12, i) as i32;
    if (ch < 48 || ch > 57) {
      throw bpErr("ean13: non-digit character" as u8*);
    }
    let d = ch - 48;
    let weight = 1 if ((i & 1) == 0) else 3;
    sum += d * weight;
  }
  return (10 - (sum % 10)) % 10;
}

function eanLCode(d: i32): i32 {
  switch (d) {
    case 0: return 0x0D; // 0001101
    case 1: return 0x19; // 0011001
    case 2: return 0x13; // 0010011
    case 3: return 0x3D; // 0111101
    case 4: return 0x23; // 0100011
    case 5: return 0x31; // 0110001
    case 6: return 0x2F; // 0101111
    case 7: return 0x3B; // 0111011
    case 8: return 0x37; // 0110111
    default: return 0x0B; // 0001011
  }
}

function eanGCode(d: i32): i32 {
  switch (d) {
    case 0: return 0x27; // 0100111
    case 1: return 0x33; // 0110011
    case 2: return 0x1B; // 0011011
    case 3: return 0x21; // 0100001
    case 4: return 0x1D; // 0011101
    case 5: return 0x39; // 0111001
    case 6: return 0x05; // 0000101
    case 7: return 0x11; // 0010001
    case 8: return 0x09; // 0001001
    default: return 0x17; // 0010111
  }
}

function eanParityMask(firstDigit: i32): i32 {
  switch (firstDigit) {
    case 0: return 0x00; // LLLLLL
    case 1: return 0x0B; // LLGLGG
    case 2: return 0x0D; // LLGGLG
    case 3: return 0x0E; // LLGGGL
    case 4: return 0x13; // LGLLGG
    case 5: return 0x19; // LGGLLG
    case 6: return 0x1C; // LGGGLL
    case 7: return 0x15; // LGLGLG
    case 8: return 0x16; // LGLGGL
    default: return 0x1A; // LGGLGL
  }
}

function pushBits7(modules: Vector<u8>, bits: i32): void {
  for (let s = 6; s >= 0; s -= 1) {
    modules.push(1u8 if (((bits >> s) & 1) != 0) else 0u8);
  }
}

// Encodes a 12- or 13-digit EAN-13 barcode into the standard 95-module L/G/R pattern.
export function encodeEan13(digits12or13: String): Barcode1D throws Error {
  if (digits12or13.len != 12 && digits12or13.len != 13) {
    throw bpErr("ean13: expected 12 or 13 digits" as u8*);
  }
  let base12 = digits12or13.slice(0, 12);
  let check = computeEan13CheckDigit(base12);
  let fullText = base12;
  if (digits12or13.len == 13) {
    let ch = byteAt(digits12or13, 12) as i32;
    if (ch < 48 || ch > 57) {
      throw bpErr("ean13: non-digit check character" as u8*);
    }
    if (ch - 48 != check) {
      throw bpErr("ean13: invalid check digit" as u8*);
    }
    fullText = digits12or13;
  } else {
    let tb = new ByteBuffer(13);
    tb.writeView(base12);
    tb.writeByte(48 + check);
    fullText = tb.toView();
  }

  let modules = new Vector<u8>(95);
  // Left guard: 101
  modules.push(1u8);
  modules.push(0u8);
  modules.push(1u8);

  let first = (byteAt(fullText, 0) as i32) - 48;
  let mask = eanParityMask(first);
  for (let i: i32 = 0; i < 6; i += 1) {
    let d = (byteAt(fullText, (i + 1) as isize) as i32) - 48;
    let useG = ((mask >> (5 - i)) & 1) != 0;
    pushBits7(modules, eanGCode(d) if useG else eanLCode(d));
  }

  // Center guard: 01010
  modules.push(0u8);
  modules.push(1u8);
  modules.push(0u8);
  modules.push(1u8);
  modules.push(0u8);

  // Right 6 digits using R-code = (~L) & 0x7F
  for (let i: i32 = 0; i < 6; i += 1) {
    let d = (byteAt(fullText, (i + 7) as isize) as i32) - 48;
    pushBits7(modules, (~eanLCode(d)) & 0x7F);
  }

  // Right guard: 101
  modules.push(1u8);
  modules.push(0u8);
  modules.push(1u8);

  return Barcode1D {
    format: String.fromCString("EAN13" as usize),
    text: fullText,
    modules: modules,
    moduleCount: 95,
  };
}

// ---------------------------------------------------------------------------
// ESC/POS Thermal Printer Command Builder
// ---------------------------------------------------------------------------

export class EscPosBuilder {
  buf: ByteBuffer;

  constructor(initialCap: isize = 256) {
    this.buf = new ByteBuffer(initialCap);
  }

  // ESC @ (0x1B 0x40)
  init(): EscPosBuilder {
    this.buf.writeByte(0x1B);
    this.buf.writeByte(0x40);
    return this;
  }

  // ESC a n (0 = left, 1 = center, 2 = right)
  align(mode: i32): EscPosBuilder {
    let m = mode;
    if (m < 0) m = 0;
    if (m > 2) m = 2;
    this.buf.writeByte(0x1B);
    this.buf.writeByte(0x61);
    this.buf.writeByte(m);
    return this;
  }

  // ESC E n
  bold(on: bool): EscPosBuilder {
    this.buf.writeByte(0x1B);
    this.buf.writeByte(0x45);
    this.buf.writeByte(1 if on else 0);
    return this;
  }

  // ESC ! n (bit 4 = double-height)
  doubleHeight(on: bool): EscPosBuilder {
    this.buf.writeByte(0x1B);
    this.buf.writeByte(0x21);
    this.buf.writeByte(0x10 if on else 0x00);
    return this;
  }

  text(s: String): EscPosBuilder {
    this.buf.writeView(s);
    return this;
  }

  line(s: String): EscPosBuilder {
    this.buf.writeView(s);
    this.buf.writeByte(0x0A);
    return this;
  }

  // ESC d n
  feed(lines: i32): EscPosBuilder {
    let n = lines;
    if (n < 0) n = 0;
    if (n > 255) n = 255;
    this.buf.writeByte(0x1B);
    this.buf.writeByte(0x64);
    this.buf.writeByte(n);
    return this;
  }

  // Epson QR Code sequence via GS ( k (Model 2, ECC M).
  qrCode(data: String, moduleSize: i32): EscPosBuilder {
    let sz = moduleSize;
    if (sz < 1) sz = 1;
    if (sz > 16) sz = 16;

    // Select model 2
    this.buf.writeByte(0x1D); this.buf.writeByte(0x28); this.buf.writeByte(0x6B);
    this.buf.writeByte(0x04); this.buf.writeByte(0x00);
    this.buf.writeByte(0x31); this.buf.writeByte(0x41); this.buf.writeByte(0x32); this.buf.writeByte(0x00);

    // Module size
    this.buf.writeByte(0x1D); this.buf.writeByte(0x28); this.buf.writeByte(0x6B);
    this.buf.writeByte(0x03); this.buf.writeByte(0x00);
    this.buf.writeByte(0x31); this.buf.writeByte(0x43); this.buf.writeByte(sz);

    // Error correction level M (49 = '1')
    this.buf.writeByte(0x1D); this.buf.writeByte(0x28); this.buf.writeByte(0x6B);
    this.buf.writeByte(0x03); this.buf.writeByte(0x00);
    this.buf.writeByte(0x31); this.buf.writeByte(0x45); this.buf.writeByte(0x31);

    // Store data in symbol storage area
    let storeLen = (data.len as i32) + 3;
    this.buf.writeByte(0x1D); this.buf.writeByte(0x28); this.buf.writeByte(0x6B);
    this.buf.writeByte(storeLen & 0xFF);
    this.buf.writeByte((storeLen >> 8) & 0xFF);
    this.buf.writeByte(0x31); this.buf.writeByte(0x50); this.buf.writeByte(0x30);
    this.buf.writeView(data);

    // Print symbol
    this.buf.writeByte(0x1D); this.buf.writeByte(0x28); this.buf.writeByte(0x6B);
    this.buf.writeByte(0x03); this.buf.writeByte(0x00);
    this.buf.writeByte(0x31); this.buf.writeByte(0x51); this.buf.writeByte(0x30);
    return this;
  }

  // Code 128B barcode via GS h / GS w / GS k (m=73).
  barcodeCode128(data: String, heightDots: i32): EscPosBuilder {
    let h = heightDots;
    if (h < 1) h = 1;
    if (h > 255) h = 255;

    this.buf.writeByte(0x1D); this.buf.writeByte(0x68); this.buf.writeByte(h);
    this.buf.writeByte(0x1D); this.buf.writeByte(0x77); this.buf.writeByte(0x02);

    let len = (data.len as i32) + 2;
    if (len > 255) len = 255;
    this.buf.writeByte(0x1D); this.buf.writeByte(0x6B); this.buf.writeByte(0x49);
    this.buf.writeByte(len);
    this.buf.writeByte(0x7B); // '{'
    this.buf.writeByte(0x42); // 'B' (Code B)
    let copyLen = (len - 2) as isize;
    if (copyLen > 0) {
      this.buf.writeBytes(data.data, copyLen);
    }
    return this;
  }

  // GS V 66 0 (partial cut with feed)
  cutPartial(): EscPosBuilder {
    this.buf.writeByte(0x1D);
    this.buf.writeByte(0x56);
    this.buf.writeByte(0x42);
    this.buf.writeByte(0x00);
    return this;
  }

  // GS V 65 0 (full cut with feed)
  cutFull(): EscPosBuilder {
    this.buf.writeByte(0x1D);
    this.buf.writeByte(0x56);
    this.buf.writeByte(0x41);
    this.buf.writeByte(0x00);
    return this;
  }

  // ESC p 0 25 250 (drawer kick pulse on pin 2)
  openCashDrawer(): EscPosBuilder {
    this.buf.writeByte(0x1B);
    this.buf.writeByte(0x70);
    this.buf.writeByte(0x00);
    this.buf.writeByte(0x19);
    this.buf.writeByte(0xFA);
    return this;
  }

  toBytes(): ByteBuffer {
    return this.buf;
  }
}

// ---------------------------------------------------------------------------
// Arabic Contextual Glyph Shaping (Presentation Forms-B + Lam-Alef + RTL)
// ---------------------------------------------------------------------------

struct ArabicForms {
  isolated: i32;
  finalForm: i32;
  initial: i32;
  medial: i32;
}

function getArabicForms(cp: i32): ArabicForms {
  switch (cp) {
    case 0x0621: return ArabicForms { isolated: 0xFE80, finalForm: 0, initial: 0, medial: 0 };
    case 0x0622: return ArabicForms { isolated: 0xFE81, finalForm: 0xFE82, initial: 0, medial: 0 };
    case 0x0623: return ArabicForms { isolated: 0xFE83, finalForm: 0xFE84, initial: 0, medial: 0 };
    case 0x0624: return ArabicForms { isolated: 0xFE85, finalForm: 0xFE86, initial: 0, medial: 0 };
    case 0x0625: return ArabicForms { isolated: 0xFE87, finalForm: 0xFE88, initial: 0, medial: 0 };
    case 0x0626: return ArabicForms { isolated: 0xFE89, finalForm: 0xFE8A, initial: 0xFE8B, medial: 0xFE8C };
    case 0x0627: return ArabicForms { isolated: 0xFE8D, finalForm: 0xFE8E, initial: 0, medial: 0 };
    case 0x0628: return ArabicForms { isolated: 0xFE8F, finalForm: 0xFE90, initial: 0xFE91, medial: 0xFE92 };
    case 0x0629: return ArabicForms { isolated: 0xFE93, finalForm: 0xFE94, initial: 0, medial: 0 };
    case 0x062A: return ArabicForms { isolated: 0xFE95, finalForm: 0xFE96, initial: 0xFE97, medial: 0xFE98 };
    case 0x062B: return ArabicForms { isolated: 0xFE99, finalForm: 0xFE9A, initial: 0xFE9B, medial: 0xFE9C };
    case 0x062C: return ArabicForms { isolated: 0xFE9D, finalForm: 0xFE9E, initial: 0xFE9F, medial: 0xFEA0 };
    case 0x062D: return ArabicForms { isolated: 0xFEA1, finalForm: 0xFEA2, initial: 0xFEA3, medial: 0xFEA4 };
    case 0x062E: return ArabicForms { isolated: 0xFEA5, finalForm: 0xFEA6, initial: 0xFEA7, medial: 0xFEA8 };
    case 0x062F: return ArabicForms { isolated: 0xFEA9, finalForm: 0xFEAA, initial: 0, medial: 0 };
    case 0x0630: return ArabicForms { isolated: 0xFEAB, finalForm: 0xFEAC, initial: 0, medial: 0 };
    case 0x0631: return ArabicForms { isolated: 0xFEAD, finalForm: 0xFEAE, initial: 0, medial: 0 };
    case 0x0632: return ArabicForms { isolated: 0xFEAF, finalForm: 0xFEB0, initial: 0, medial: 0 };
    case 0x0633: return ArabicForms { isolated: 0xFEB1, finalForm: 0xFEB2, initial: 0xFEB3, medial: 0xFEB4 };
    case 0x0634: return ArabicForms { isolated: 0xFEB5, finalForm: 0xFEB6, initial: 0xFEB7, medial: 0xFEB8 };
    case 0x0635: return ArabicForms { isolated: 0xFEB9, finalForm: 0xFEBA, initial: 0xFEBB, medial: 0xFEBC };
    case 0x0636: return ArabicForms { isolated: 0xFEBD, finalForm: 0xFEBE, initial: 0xFEBF, medial: 0xFEC0 };
    case 0x0637: return ArabicForms { isolated: 0xFEC1, finalForm: 0xFEC2, initial: 0xFEC3, medial: 0xFEC4 };
    case 0x0638: return ArabicForms { isolated: 0xFEC5, finalForm: 0xFEC6, initial: 0xFEC7, medial: 0xFEC8 };
    case 0x0639: return ArabicForms { isolated: 0xFEC9, finalForm: 0xFECA, initial: 0xFECB, medial: 0xFECC };
    case 0x063A: return ArabicForms { isolated: 0xFECD, finalForm: 0xFECE, initial: 0xFECF, medial: 0xFED0 };
    case 0x0640: return ArabicForms { isolated: 0x0640, finalForm: 0x0640, initial: 0x0640, medial: 0x0640 };
    case 0x0641: return ArabicForms { isolated: 0xFED1, finalForm: 0xFED2, initial: 0xFED3, medial: 0xFED4 };
    case 0x0642: return ArabicForms { isolated: 0xFED5, finalForm: 0xFED6, initial: 0xFED7, medial: 0xFED8 };
    case 0x0643: return ArabicForms { isolated: 0xFED9, finalForm: 0xFEDA, initial: 0xFEDB, medial: 0xFEDC };
    case 0x0644: return ArabicForms { isolated: 0xFEDD, finalForm: 0xFEDE, initial: 0xFEDF, medial: 0xFEE0 };
    case 0x0645: return ArabicForms { isolated: 0xFEE1, finalForm: 0xFEE2, initial: 0xFEE3, medial: 0xFEE4 };
    case 0x0646: return ArabicForms { isolated: 0xFEE5, finalForm: 0xFEE6, initial: 0xFEE7, medial: 0xFEE8 };
    case 0x0647: return ArabicForms { isolated: 0xFEE9, finalForm: 0xFEEA, initial: 0xFEEB, medial: 0xFEEC };
    case 0x0648: return ArabicForms { isolated: 0xFEED, finalForm: 0xFEEE, initial: 0, medial: 0 };
    case 0x0649: return ArabicForms { isolated: 0xFEEF, finalForm: 0xFEF0, initial: 0, medial: 0 };
    case 0x064A: return ArabicForms { isolated: 0xFEF1, finalForm: 0xFEF2, initial: 0xFEF3, medial: 0xFEF4 };
    default: return ArabicForms { isolated: 0, finalForm: 0, initial: 0, medial: 0 };
  }
}

function isArabicDiacritic(cp: i32): bool {
  return cp >= 0x064B && cp <= 0x065F;
}

function isArabicRtlCodepoint(cp: i32): bool {
  return (cp >= 0x0621 && cp <= 0x064A) ||
    (cp >= 0x064B && cp <= 0x065F) ||
    (cp >= 0xFE70 && cp <= 0xFEFC);
}

function lamAlefLigature(alefCp: i32, joinPrev: bool): i32 {
  if (alefCp == 0x0622) return 0xFEF6 if joinPrev else 0xFEF5;
  if (alefCp == 0x0623) return 0xFEF8 if joinPrev else 0xFEF7;
  if (alefCp == 0x0625) return 0xFEFA if joinPrev else 0xFEF9;
  if (alefCp == 0x0627) return 0xFEFC if joinPrev else 0xFEFB;
  return 0;
}

function prevNonDiacritic(cps: Vector<i32>, idx: isize): i32 {
  let j = idx - 1;
  while (j >= 0) {
    let c = cps.get(j);
    if (!isArabicDiacritic(c)) return c;
    j -= 1;
  }
  return 0;
}

function nextNonDiacritic(cps: Vector<i32>, idx: isize): i32 {
  let j = idx + 1;
  while (j < cps.len) {
    let c = cps.get(j);
    if (!isArabicDiacritic(c)) return c;
    j += 1;
  }
  return 0;
}

function appendCpUtf8(buf: ByteBuffer, cp: i32): void {
  buf.ensure(4);
  let n: isize = 0;
  unsafe {
    n = utf8EncodeChar(cp, ((buf.data as usize) + (buf.len as usize)) as u8*);
  }
  buf.len += n;
}

// Shapes Arabic UTF-8 text into Presentation Forms-B with Lam-Alef ligatures and reverses
// Arabic RTL runs for visual left-to-right rendering inside PDF content streams.
export function shapeArabicText(utf8: String): String {
  if (utf8.len <= 0) return utf8;

  let cps = new Vector<i32>(utf8.len);
  let off: isize = 0;
  let hasArabic = false;
  while (off < utf8.len) {
    let cp = utf8DecodeAt(utf8.data, utf8.len, off);
    let step = utf8SeqLen(utf8.data, utf8.len, off);
    if (step <= 0) break;
    if (cp >= 0) {
      if (isArabicRtlCodepoint(cp)) hasArabic = true;
      cps.push(cp);
    }
    off += step;
  }
  if (!hasArabic) return utf8;

  // Step 1: Contextual shaping + Lam-Alef ligatures
  let shaped = new Vector<i32>(cps.len);
  let i: isize = 0;
  while (i < cps.len) {
    let cp = cps.get(i);
    let forms = getArabicForms(cp);
    if (forms.isolated == 0) {
      shaped.push(cp);
      i += 1;
      continue;
    }

    let prev = prevNonDiacritic(cps, i);
    let prevForms = getArabicForms(prev);
    let joinPrev = forms.finalForm != 0 && prevForms.initial != 0;

    // Check Lam-Alef ligature (U+0644 followed immediately by Alef variant)
    if (cp == 0x0644 && i + 1 < cps.len) {
      let lig = lamAlefLigature(cps.get(i + 1), joinPrev);
      if (lig != 0) {
        shaped.push(lig);
        i += 2;
        continue;
      }
    }

    let next = nextNonDiacritic(cps, i);
    let nextForms = getArabicForms(next);
    let joinNext = forms.initial != 0 && nextForms.finalForm != 0;

    if (joinPrev && joinNext && forms.medial != 0) {
      shaped.push(forms.medial);
    } else if (joinPrev && forms.finalForm != 0) {
      shaped.push(forms.finalForm);
    } else if (joinNext && forms.initial != 0) {
      shaped.push(forms.initial);
    } else {
      shaped.push(forms.isolated);
    }
    i += 1;
  }

  // Step 2: Reverse contiguous RTL Arabic runs (including spaces between Arabic chars)
  let visual = new Vector<i32>(shaped.len);
  let k: isize = 0;
  while (k < shaped.len) {
    if (isArabicRtlCodepoint(shaped.get(k))) {
      let start = k;
      let lastArabic = k;
      while (k < shaped.len) {
        let c = shaped.get(k);
        if (isArabicRtlCodepoint(c)) {
          lastArabic = k;
          k += 1;
        } else if (c == 32) {
          k += 1;
        } else {
          break;
        }
      }
      let end = lastArabic + 1;
      let r = end - 1;
      while (r >= start) {
        visual.push(shaped.get(r));
        r -= 1;
      }
      k = end;
    } else {
      visual.push(shaped.get(k));
      k += 1;
    }
  }

  let out = new ByteBuffer(utf8.len + 32);
  for (let idx: isize = 0; idx < visual.len; idx += 1) {
    appendCpUtf8(out, visual.get(idx));
  }
  return out.toView();
}

// ---------------------------------------------------------------------------
// Pure-ModelScript PDF/A-3b Invoice Generator
// ---------------------------------------------------------------------------

export struct PdfInvoiceDoc {
  title: String;
  invoiceNumber: String;
  sellerName: String;
  totalText: String;
  qrPayload: String;
  ublXmlAttachment: String;
  ublFilename: String;
}

function writePdfLiteralString(buf: ByteBuffer, s: String): void {
  buf.writeByte(40); // '('
  for (let i: isize = 0; i < s.len; i += 1) {
    let c = byteAt(s, i);
    if (c == 40u8 || c == 41u8 || c == 92u8) {
      buf.writeByte(92);
      buf.writeByte(c as i32);
    } else if (c == 10u8) {
      buf.writeString("\\n" as u8*);
    } else if (c == 13u8) {
      buf.writeString("\\r" as u8*);
    } else {
      buf.writeByte(c as i32);
    }
  }
  buf.writeByte(41); // ')'
}

function writeXrefOffset(buf: ByteBuffer, offset: isize): void {
  let v = offset as i64;
  let div: i64 = 1000000000 as i64;
  for (let i = 0; i < 10; i += 1) {
    let d = (v / div) % (10 as i64);
    buf.writeByte(48 + (d as i32));
    div = div / (10 as i64);
  }
  buf.writeString(" 00000 n \n" as u8*);
}

function beginPdfObj(buf: ByteBuffer, offsets: Vector<isize>, objNum: i32): void {
  offsets.push(buf.len);
  buf.writeDecimalI32(objNum);
  buf.writeString(" 0 obj\n" as u8*);
}

// Generates a PDF 1.7 / PDF/A-3b binary invoice with XMP metadata, embedded UBL XML
// associated file (`/AF` + `/EmbeddedFiles`), vector table layout, text, and vector QR matrix.
export function buildPdfA3Invoice(doc: PdfInvoiceDoc): ByteBuffer throws Error {
  let filename = doc.ublFilename if doc.ublFilename.len > 0 else String.fromCString("invoice.xml" as usize);

  // Build XMP PDF/A-3b metadata packet
  let xmpBuf = new ByteBuffer(768);
  xmpBuf.writeString("<?xpacket begin=\"" as u8*);
  xmpBuf.writeByte(0xEF);
  xmpBuf.writeByte(0xBB);
  xmpBuf.writeByte(0xBF);
  xmpBuf.writeString("\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>" as u8*);
  xmpBuf.writeString(
    "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\"><rdf:Description rdf:about=\"\" xmlns:pdfaid=\"http://www.aiim.org/pdfa/ns/id/\"><pdfaid:part>3</pdfaid:part><pdfaid:conformance>B</pdfaid:conformance></rdf:Description></rdf:RDF></x:xmpmeta>" as u8*
  );
  xmpBuf.writeString("<?xpacket end=\"w\"?>" as u8*);
  let xmp = xmpBuf.toView();

  // Build page content stream (A4: 595 x 842 pt)
  let shapedSeller = shapeArabicText(doc.sellerName);
  let cs = new ByteBuffer(1024);
  cs.writeString("0.1 0.1 0.1 rg\n" as u8*);
  cs.writeString("0.2 0.2 0.2 RG 1 w\n" as u8*);
  // Outer invoice header & summary table rectangle
  cs.writeString("50 610 495 180 re S\n" as u8*);
  cs.writeString("50 740 m 545 740 l S\n" as u8*);
  cs.writeString("50 660 m 545 660 l S\n" as u8*);

  cs.writeString("BT /F1 18 Tf 66 756 Td " as u8*);
  writePdfLiteralString(cs, doc.title);
  cs.writeString(" Tj ET\n" as u8*);

  cs.writeString("BT /F1 12 Tf 66 712 Td " as u8*);
  writePdfLiteralString(cs, String.fromCString("Invoice: " as usize).add(doc.invoiceNumber));
  cs.writeString(" Tj ET\n" as u8*);

  cs.writeString("BT /F1 12 Tf 66 686 Td " as u8*);
  writePdfLiteralString(cs, String.fromCString("Seller: " as usize).add(shapedSeller));
  cs.writeString(" Tj ET\n" as u8*);

  cs.writeString("BT /F1 14 Tf 66 628 Td " as u8*);
  writePdfLiteralString(cs, String.fromCString("Total: " as usize).add(doc.totalText));
  cs.writeString(" Tj ET\n" as u8*);

  // Vector QR code matrix in lower-left box
  if (doc.qrPayload.len > 0) {
    let qr = encodeQrCode(doc.qrPayload, QrEccLevel.M);
    let modPt: i32 = 3;
    let ox: i32 = 50;
    let topY: i32 = 560;
    cs.writeString("0 0 0 rg\n" as u8*);
    for (let y: i32 = 0; y < qr.size; y += 1) {
      let x: i32 = 0;
      while (x < qr.size) {
        if (qr.get(x, y)) {
          let runStart = x;
          while (x < qr.size && qr.get(x, y)) {
            x += 1;
          }
          let rx = ox + runStart * modPt;
          let ry = topY - (y + 1) * modPt;
          let rw = (x - runStart) * modPt;
          cs.writeDecimalI32(rx);
          cs.writeByte(32);
          cs.writeDecimalI32(ry);
          cs.writeByte(32);
          cs.writeDecimalI32(rw);
          cs.writeByte(32);
          cs.writeDecimalI32(modPt);
          cs.writeString(" re f\n" as u8*);
        } else {
          x += 1;
        }
      }
    }
  }

  let pdf = new ByteBuffer(xmp.len + doc.ublXmlAttachment.len + cs.len + 1024);
  // PDF 1.7 header + 4-byte binary marker comment
  pdf.writeString("%PDF-1.7\n%" as u8*);
  pdf.writeByte(0xE2);
  pdf.writeByte(0xE3);
  pdf.writeByte(0xCF);
  pdf.writeByte(0xD3);
  pdf.writeByte(10);

  let offsets = new Vector<isize>(8);

  // 1 0 obj: Catalog with /Metadata, /Names/EmbeddedFiles, and /AF
  beginPdfObj(pdf, offsets, 1);
  pdf.writeString("<< /Type /Catalog /Pages 2 0 R /Metadata 3 0 R /Names << /EmbeddedFiles << /Names [" as u8*);
  writePdfLiteralString(pdf, filename);
  pdf.writeString(" 5 0 R] >> >> /AF [5 0 R] >>\nendobj\n" as u8*);

  // 2 0 obj: Pages
  beginPdfObj(pdf, offsets, 2);
  pdf.writeString("<< /Type /Pages /Kids [6 0 R] /Count 1 >>\nendobj\n" as u8*);

  // 3 0 obj: XMP Metadata stream (PDF/A-3b)
  beginPdfObj(pdf, offsets, 3);
  pdf.writeString("<< /Type /Metadata /Subtype /XML /Length " as u8*);
  pdf.writeDecimalI32(xmp.len as i32);
  pdf.writeString(" >>\nstream\n" as u8*);
  pdf.writeView(xmp);
  pdf.writeString("\nendstream\nendobj\n" as u8*);

  // 4 0 obj: Embedded UBL XML stream
  beginPdfObj(pdf, offsets, 4);
  pdf.writeString("<< /Type /EmbeddedFile /Subtype /text#2Fxml /Params << /Size " as u8*);
  pdf.writeDecimalI32(doc.ublXmlAttachment.len as i32);
  pdf.writeString(" >> /Length " as u8*);
  pdf.writeDecimalI32(doc.ublXmlAttachment.len as i32);
  pdf.writeString(" >>\nstream\n" as u8*);
  pdf.writeView(doc.ublXmlAttachment);
  pdf.writeString("\nendstream\nendobj\n" as u8*);

  // 5 0 obj: Filespec
  beginPdfObj(pdf, offsets, 5);
  pdf.writeString("<< /Type /Filespec /F " as u8*);
  writePdfLiteralString(pdf, filename);
  pdf.writeString(" /UF " as u8*);
  writePdfLiteralString(pdf, filename);
  pdf.writeString(" /AFRelationship /Source /Desc (UBL 2.1 Invoice XML) /EF << /F 4 0 R /UF 4 0 R >> >>\nendobj\n" as u8*);

  // 6 0 obj: Page
  beginPdfObj(pdf, offsets, 6);
  pdf.writeString("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 8 0 R >> >> /Contents 7 0 R >>\nendobj\n" as u8*);

  // 7 0 obj: Content stream
  beginPdfObj(pdf, offsets, 7);
  pdf.writeString("<< /Length " as u8*);
  pdf.writeDecimalI32(cs.len as i32);
  pdf.writeString(" >>\nstream\n" as u8*);
  pdf.writeBytes(cs.data, cs.len);
  pdf.writeString("\nendstream\nendobj\n" as u8*);

  // 8 0 obj: Standard Type1 Helvetica font
  beginPdfObj(pdf, offsets, 8);
  pdf.writeString("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n" as u8*);

  // Cross-reference table
  let xrefStart = pdf.len;
  let objCount = (offsets.len as i32) + 1;
  pdf.writeString("xref\n0 " as u8*);
  pdf.writeDecimalI32(objCount);
  pdf.writeString("\n0000000000 65535 f \n" as u8*);
  for (let i: isize = 0; i < offsets.len; i += 1) {
    writeXrefOffset(pdf, offsets.get(i));
  }

  pdf.writeString("trailer\n<< /Size " as u8*);
  pdf.writeDecimalI32(objCount);
  pdf.writeString(" /Root 1 0 R >>\nstartxref\n" as u8*);
  pdf.writeDecimalI32(xrefStart as i32);
  pdf.writeString("\n%%EOF\n" as u8*);
  return pdf;
}
