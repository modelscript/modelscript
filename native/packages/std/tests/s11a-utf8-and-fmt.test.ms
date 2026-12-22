// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { StringBuffer } from "@modelscript/std/text/string-buffer";
import {
  Utf8CharIter,
  countCodePoints,
  decodeCodePoint,
  isValidUtf8,
  isValidUtf8Bytes,
  utf8ByteOffsetOfChar,
  utf8CharCount,
  utf8DecodeAt,
  utf8EncodeChar,
  utf8SeqLen,
  utf8SequenceLength,
} from "@modelscript/std/text/utf8";
import { Formatter, fmtFloat, fmtInt, fmtStr, fmtU64 } from "@modelscript/std/fmt";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

function sv(s: u8*): String {
  return String.fromCString(s as usize);
}

function makeBuf1(b0: i32): ByteBuffer {
  let b = new ByteBuffer(4);
  b.writeByte(b0);
  return b;
}

function makeBuf2(b0: i32, b1: i32): ByteBuffer {
  let b = new ByteBuffer(4);
  b.writeByte(b0);
  b.writeByte(b1);
  return b;
}

function makeBuf3(b0: i32, b1: i32, b2: i32): ByteBuffer {
  let b = new ByteBuffer(4);
  b.writeByte(b0);
  b.writeByte(b1);
  b.writeByte(b2);
  return b;
}

function makeBuf4(b0: i32, b1: i32, b2: i32, b3: i32): ByteBuffer {
  let b = new ByteBuffer(8);
  b.writeByte(b0);
  b.writeByte(b1);
  b.writeByte(b2);
  b.writeByte(b3);
  return b;
}

export function test_utf8_valid_multibyte(): i32 {
  arenaInit(16);
  // "Aé中😀" => 1 + 2 + 3 + 4 = 10 bytes, 4 code points
  let buf = new ByteBuffer(16);
  buf.writeByte(0x41); // 'A' (U+0041)
  buf.writeByte(0xC3); // 'é' (U+00E9)
  buf.writeByte(0xA9);
  buf.writeByte(0xE4); // '中' (U+4E2D)
  buf.writeByte(0xB8);
  buf.writeByte(0xAD);
  buf.writeByte(0xF0); // '😀' (U+1F600)
  buf.writeByte(0x9F);
  buf.writeByte(0x98);
  buf.writeByte(0x80);

  let s = buf.toView();
  if (assertEqual(s.len, 10 as isize) != 0) return 1;
  if (assertTrue(isValidUtf8Bytes(s.data, s.len)) != 0) return 2;
  if (assertTrue(isValidUtf8(s)) != 0) return 3;
  if (assertTrue(s.isValidUtf8()) != 0) return 4;
  if (assertEqual(utf8CharCount(s.data, s.len), 4 as isize) != 0) return 5;
  if (assertEqual(countCodePoints(s), 4 as isize) != 0) return 6;
  if (assertEqual(s.charCount(), 4 as isize) != 0) return 7;

  if (assertEqual(utf8SeqLen(s.data, s.len, 0), 1 as isize) != 0) return 8;
  if (assertEqual(utf8SeqLen(s.data, s.len, 1), 2 as isize) != 0) return 9;
  if (assertEqual(utf8SeqLen(s.data, s.len, 3), 3 as isize) != 0) return 10;
  if (assertEqual(utf8SeqLen(s.data, s.len, 6), 4 as isize) != 0) return 11;
  if (assertEqual(utf8SeqLen(s.data, s.len, 10), 0 as isize) != 0) return 12;
  if (assertEqual(utf8SequenceLength(0xF0u8), 4) != 0) return 13;

  if (assertEqual(utf8DecodeAt(s.data, s.len, 0), 0x41) != 0) return 14;
  if (assertEqual(utf8DecodeAt(s.data, s.len, 1), 0xE9) != 0) return 15;
  if (assertEqual(utf8DecodeAt(s.data, s.len, 3), 0x4E2D) != 0) return 16;
  if (assertEqual(utf8DecodeAt(s.data, s.len, 6), 0x1F600) != 0) return 17;
  if (assertEqual(decodeCodePoint(s, 3), 0x4E2D) != 0) return 18;
  if (assertEqual(utf8DecodeAt(s.data, s.len, 10), -1) != 0) return 19;
  if (assertEqual(utf8DecodeAt(s.data, s.len, -1), -1) != 0) return 20;

  if (assertEqual(utf8ByteOffsetOfChar(s.data, s.len, 0), 0 as isize) != 0) return 21;
  if (assertEqual(utf8ByteOffsetOfChar(s.data, s.len, 1), 1 as isize) != 0) return 22;
  if (assertEqual(utf8ByteOffsetOfChar(s.data, s.len, 2), 3 as isize) != 0) return 23;
  if (assertEqual(utf8ByteOffsetOfChar(s.data, s.len, 3), 6 as isize) != 0) return 24;
  if (assertEqual(utf8ByteOffsetOfChar(s.data, s.len, 4), 10 as isize) != 0) return 25;
  if (assertEqual(utf8ByteOffsetOfChar(s.data, s.len, 99), 10 as isize) != 0) return 26;

  if (assertEqual(s.codePointAt(0), 0x41) != 0) return 27;
  if (assertEqual(s.codePointAt(1), 0xE9) != 0) return 28;
  if (assertEqual(s.codePointAt(2), 0x4E2D) != 0) return 29;
  if (assertEqual(s.codePointAt(3), 0x1F600) != 0) return 30;
  if (assertEqual(s.codePointAt(4), -1) != 0) return 31;
  if (assertEqual(s.codePointAt(-1), -1) != 0) return 32;

  // sliceChars("Aé中😀", 1, 3) => "é中" (bytes 1..6, len 5)
  let mid = s.sliceChars(1, 3);
  if (assertEqual(mid.len, 5 as isize) != 0) return 33;
  if (assertEqual(mid.charCount(), 2 as isize) != 0) return 34;
  if (assertEqual(mid.codePointAt(0), 0xE9) != 0) return 35;
  if (assertEqual(mid.codePointAt(1), 0x4E2D) != 0) return 36;

  // Clamping edge cases
  let clamped = s.sliceChars(-5, 99);
  if (assertTrue(clamped.equals(s)) != 0) return 37;
  let empty = s.sliceChars(3, 1);
  if (assertEqual(empty.len, 0 as isize) != 0) return 38;
  let empty2 = s.sliceChars(10, 20);
  if (assertEqual(empty2.len, 0 as isize) != 0) return 39;

  // Iterator
  let it: Utf8CharIter = s.chars();
  if (assertTrue(it.hasNext()) != 0) return 40;
  if (assertEqual(it.next(), 0x41) != 0) return 41;
  if (assertEqual(it.next(), 0xE9) != 0) return 42;
  if (assertEqual(it.next(), 0x4E2D) != 0) return 43;
  if (assertEqual(it.next(), 0x1F600) != 0) return 44;
  if (assertFalse(it.hasNext()) != 0) return 45;
  if (assertEqual(it.next(), -1) != 0) return 46;

  // Empty string
  let emptyView = sv("" as u8*);
  if (assertTrue(emptyView.isValidUtf8()) != 0) return 47;
  if (assertEqual(emptyView.charCount(), 0 as isize) != 0) return 48;
  if (assertEqual(emptyView.codePointAt(0), -1) != 0) return 49;
  if (assertFalse(emptyView.chars().hasNext()) != 0) return 50;

  return 0;
}

export function test_utf8_invalid_sequences(): i32 {
  arenaInit(16);

  // Overlong 2-byte: C0 AF (overlong '/'), C1 BF
  let ov2a = makeBuf2(0xC0, 0xAF).toView();
  let ov2b = makeBuf2(0xC1, 0xBF).toView();
  if (assertFalse(isValidUtf8Bytes(ov2a.data, ov2a.len)) != 0) return 1;
  if (assertFalse(isValidUtf8Bytes(ov2b.data, ov2b.len)) != 0) return 2;
  if (assertEqual(utf8DecodeAt(ov2a.data, ov2a.len, 0), -1) != 0) return 3;
  if (assertEqual(utf8SeqLen(ov2a.data, ov2a.len, 0), 1 as isize) != 0) return 4;

  // Overlong 3-byte: E0 80 AF, E0 9F BF
  let ov3a = makeBuf3(0xE0, 0x80, 0xAF).toView();
  let ov3b = makeBuf3(0xE0, 0x9F, 0xBF).toView();
  if (assertFalse(ov3a.isValidUtf8()) != 0) return 5;
  if (assertFalse(ov3b.isValidUtf8()) != 0) return 6;
  if (assertEqual(utf8DecodeAt(ov3a.data, ov3a.len, 0), -1) != 0) return 7;

  // Overlong 4-byte: F0 80 80 AF, F0 8F BF BF
  let ov4a = makeBuf4(0xF0, 0x80, 0x80, 0xAF).toView();
  let ov4b = makeBuf4(0xF0, 0x8F, 0xBF, 0xBF).toView();
  if (assertFalse(ov4a.isValidUtf8()) != 0) return 8;
  if (assertFalse(ov4b.isValidUtf8()) != 0) return 9;

  // UTF-16 surrogates: U+D800 (ED A0 80), U+DFFF (ED BF BF)
  let surLo = makeBuf3(0xED, 0xA0, 0x80).toView();
  let surHi = makeBuf3(0xED, 0xBF, 0xBF).toView();
  if (assertFalse(surLo.isValidUtf8()) != 0) return 10;
  if (assertFalse(surHi.isValidUtf8()) != 0) return 11;
  if (assertEqual(utf8DecodeAt(surLo.data, surLo.len, 0), -1) != 0) return 12;

  // > U+10FFFF: F4 90 80 80 (U+110000), F5 80 80 80, FF
  let overMax = makeBuf4(0xF4, 0x90, 0x80, 0x80).toView();
  let f5 = makeBuf4(0xF5, 0x80, 0x80, 0x80).toView();
  let ff = makeBuf1(0xFF).toView();
  if (assertFalse(overMax.isValidUtf8()) != 0) return 13;
  if (assertFalse(f5.isValidUtf8()) != 0) return 14;
  if (assertFalse(ff.isValidUtf8()) != 0) return 15;

  // Truncated sequences
  let tr2 = makeBuf1(0xC3).toView();
  let tr3 = makeBuf2(0xE4, 0xB8).toView();
  let tr4 = makeBuf3(0xF0, 0x9F, 0x98).toView();
  if (assertFalse(tr2.isValidUtf8()) != 0) return 16;
  if (assertFalse(tr3.isValidUtf8()) != 0) return 17;
  if (assertFalse(tr4.isValidUtf8()) != 0) return 18;
  if (assertEqual(tr4.charCount(), 3 as isize) != 0) return 19;

  // Mixed valid + invalid byte: 'A', 0xFF, 'é' => 3 steps: 0x41, -1, 0xE9
  let mixed = new ByteBuffer(8);
  mixed.writeByte(0x41);
  mixed.writeByte(0xFF);
  mixed.writeByte(0xC3);
  mixed.writeByte(0xA9);
  let mv = mixed.toView();
  if (assertFalse(mv.isValidUtf8()) != 0) return 20;
  if (assertEqual(mv.charCount(), 3 as isize) != 0) return 21;
  if (assertEqual(mv.codePointAt(0), 0x41) != 0) return 22;
  if (assertEqual(mv.codePointAt(1), -1) != 0) return 23;
  if (assertEqual(mv.codePointAt(2), 0xE9) != 0) return 24;

  // Invalid continuation byte: 0xC3 0x28 ('(') => 2 replacement steps
  let badCont = makeBuf2(0xC3, 0x28).toView();
  if (assertFalse(badCont.isValidUtf8()) != 0) return 25;
  if (assertEqual(badCont.charCount(), 2 as isize) != 0) return 26;
  if (assertEqual(utf8SeqLen(badCont.data, badCont.len, 0), 1 as isize) != 0) return 27;

  // Lone continuation byte
  let loneCont = makeBuf1(0x80).toView();
  if (assertFalse(loneCont.isValidUtf8()) != 0) return 28;

  return 0;
}

export function test_utf8_encode_and_string_buffer(): i32 {
  arenaInit(16);
  let out = new ByteBuffer(8);

  if (assertEqual(utf8EncodeChar(0x41, out.data), 1 as isize) != 0) return 1;
  unsafe { if (assertEqual(out.data[0], 0x41u8) != 0) return 2; }

  if (assertEqual(utf8EncodeChar(0xE9, out.data), 2 as isize) != 0) return 3;
  unsafe {
    if (assertEqual(out.data[0], 0xC3u8) != 0) return 4;
    if (assertEqual(out.data[1], 0xA9u8) != 0) return 5;
  }

  if (assertEqual(utf8EncodeChar(0x4E2D, out.data), 3 as isize) != 0) return 6;
  if (assertEqual(utf8DecodeAt(out.data, 3, 0), 0x4E2D) != 0) return 7;

  if (assertEqual(utf8EncodeChar(0x10FFFF, out.data), 4 as isize) != 0) return 8;
  if (assertEqual(utf8DecodeAt(out.data, 4, 0), 0x10FFFF) != 0) return 9;

  // Boundary valid surrogates neighbors
  if (assertEqual(utf8EncodeChar(0xD7FF, out.data), 3 as isize) != 0) return 10;
  if (assertEqual(utf8EncodeChar(0xE000, out.data), 3 as isize) != 0) return 11;

  // Rejected scalar values
  if (assertEqual(utf8EncodeChar(-1, out.data), 0 as isize) != 0) return 12;
  if (assertEqual(utf8EncodeChar(0xD800, out.data), 0 as isize) != 0) return 13;
  if (assertEqual(utf8EncodeChar(0xDFFF, out.data), 0 as isize) != 0) return 14;
  if (assertEqual(utf8EncodeChar(0x110000, out.data), 0 as isize) != 0) return 15;
  if (assertEqual(utf8EncodeChar(0x41, 0 as u8*), 0 as isize) != 0) return 16;

  // StringBuffer UTF-8 methods
  let sb = new StringBuffer(4);
  if (assertTrue(sb.appendChar(0x41)) != 0) return 17;
  if (assertTrue(sb.appendChar(0xE9)) != 0) return 18;
  if (assertTrue(sb.appendChar(0x4E2D)) != 0) return 19;
  if (assertTrue(sb.appendChar(0x1F600)) != 0) return 20;
  if (assertFalse(sb.appendChar(0xD800)) != 0) return 21;
  if (assertTrue(sb.isValidUtf8()) != 0) return 22;
  if (assertEqual(sb.len(), 10 as isize) != 0) return 23;
  if (assertEqual(sb.charCount(), 4 as isize) != 0) return 24;
  if (assertEqual(sb.codePointAt(2), 0x4E2D) != 0) return 25;
  if (assertEqual(sb.sliceChars(2, 4).charCount(), 2 as isize) != 0) return 26;
  if (assertEqual(sb.sliceChars(2, 4).codePointAt(1), 0x1F600) != 0) return 27;
  unsafe { if (assertEqual(sb.cString()[10], 0u8) != 0) return 28; }
  let sit = sb.chars();
  if (assertEqual(sit.next(), 0x41) != 0) return 29;
  if (assertEqual(sit.next(), 0xE9) != 0) return 30;
  if (assertEqual(sit.next(), 0x4E2D) != 0) return 31;
  if (assertEqual(sit.next(), 0x1F600) != 0) return 32;
  if (assertFalse(sit.hasNext()) != 0) return 33;

  return 0;
}

export function test_fmt_rich_specifiers(): i32 {
  arenaInit(16);

  // Backwards compatibility with existing hex(i32, minDigits)
  let f0 = new Formatter();
  f0.hex(255, 4);
  if (assertTrue(f0.toView().equals(sv("00ff" as u8*))) != 0) return 1;

  // hexU64, hexUpper, hexI32, hexPadded
  let f1 = new Formatter();
  f1.hexU64(0xDEADBEEF as u64).text(" ").hexUpper(0xDEADBEEF as u64).text(" ").hexU64(0 as u64).text(" ").hexI32(-1);
  if (assertTrue(f1.toView().equals(sv("deadbeef DEADBEEF 0 ffffffff" as u8*))) != 0) return 2;

  let f1b = new Formatter();
  f1b.hexU64(0x0123456789ABCDEF as u64).text(" ").hexPadded(0x2a as u64, 6, true);
  if (assertTrue(f1b.toView().equals(sv("123456789abcdef 00002A" as u8*))) != 0) return 3;

  // fixed
  let f2 = new Formatter();
  f2.fixed(3.14159, 2).text(" ").fixed(-2.5, 3);
  if (assertTrue(f2.toView().equals(sv("3.14 -2.500" as u8*))) != 0) return 4;

  // padLeft / padRight (including UTF-8 char width)
  let eAcute = makeBuf2(0xC3, 0xA9).toView(); // "é" (2 bytes, 1 char)
  let f3 = new Formatter();
  f3.padLeft(sv("hi" as u8*), 5, 32u8).text("|").padRight(sv("hi" as u8*), 5, 46u8).text("|").padLeft(eAcute, 3, 95u8);
  let exp3 = new ByteBuffer(32);
  exp3.writeString("   hi|hi...|__" as u8*);
  exp3.writeView(eAcute);
  if (assertTrue(f3.toView().equals(exp3.toView())) != 0) return 5;

  // intPadded (positive, negative zero-pad, negative space-pad, INT64_MIN)
  let f4 = new Formatter();
  f4.intPadded(42 as i64, 5, 48u8)
    .text(" ")
    .intPadded(-42 as i64, 5, 48u8)
    .text(" ")
    .intPadded(-42 as i64, 5, 32u8)
    .text(" ")
    .intPadded(123456 as i64, 4, 48u8);
  if (assertTrue(f4.toView().equals(sv("00042 -0042   -42 123456" as u8*))) != 0) return 6;

  // fmtInt / fmtU64 specifiers
  if (assertTrue(fmtInt(255 as i64, sv(":x" as u8*)).equals(sv("ff" as u8*))) != 0) return 7;
  if (assertTrue(fmtInt(255 as i64, sv(":X" as u8*)).equals(sv("FF" as u8*))) != 0) return 8;
  if (assertTrue(fmtU64(0x2a as u64, sv(":08x" as u8*)).equals(sv("0000002a" as u8*))) != 0) return 9;
  if (assertTrue(fmtU64(0x2a as u64, sv(":08X" as u8*)).equals(sv("0000002A" as u8*))) != 0) return 10;
  if (assertTrue(fmtInt(42 as i64, sv(":05" as u8*)).equals(sv("00042" as u8*))) != 0) return 11;
  if (assertTrue(fmtInt(42 as i64, sv(":05d" as u8*)).equals(sv("00042" as u8*))) != 0) return 12;
  if (assertTrue(fmtInt(-42 as i64, sv(":05d" as u8*)).equals(sv("-0042" as u8*))) != 0) return 13;
  if (assertTrue(fmtInt(42 as i64, sv(":5" as u8*)).equals(sv("   42" as u8*))) != 0) return 14;
  if (assertTrue(fmtInt(42 as i64, sv(":<5" as u8*)).equals(sv("42   " as u8*))) != 0) return 15;

  // fmtFloat specifiers
  if (assertTrue(fmtFloat(3.14159, sv(":.2f" as u8*)).equals(sv("3.14" as u8*))) != 0) return 16;
  if (assertTrue(fmtFloat(3.14159, sv(":8.2f" as u8*)).equals(sv("    3.14" as u8*))) != 0) return 17;
  if (assertTrue(fmtFloat(-3.5, sv(":07.2f" as u8*)).equals(sv("-003.50" as u8*))) != 0) return 18;
  if (assertTrue(fmtFloat(2.5, sv(".3f" as u8*)).equals(sv("2.500" as u8*))) != 0) return 19;

  // fmtStr specifiers
  if (assertTrue(fmtStr(sv("hi" as u8*), sv(":5" as u8*)).equals(sv("hi   " as u8*))) != 0) return 20;
  if (assertTrue(fmtStr(sv("hi" as u8*), sv(":>5" as u8*)).equals(sv("   hi" as u8*))) != 0) return 21;
  if (assertTrue(fmtStr(sv("hi" as u8*), sv(":<5" as u8*)).equals(sv("hi   " as u8*))) != 0) return 22;

  return 0;
}
