// 8x16 bitmap font for bare-metal VBE framebuffer rendering.
// Each glyph is 16 bytes (1 byte per row, bit 7 = leftmost pixel),
// packed as two little-endian i64 values: top8 (rows 0..7) and bot8 (rows 8..15).

function writeGlyph(out16: usize, top8: i64, bot8: i64): void {
  store<i64>(out16, top8);
  store<i64>(out16 + 8, bot8);
}

// Pack 8 row bytes (r0..r7) into a little-endian i64.
function pack8(r0: i32, r1: i32, r2: i32, r3: i32, r4: i32, r5: i32, r6: i32, r7: i32): i64 {
  let lo: i64 = ((r0 & 255) as i64)
    | (((r1 & 255) as i64) << 8)
    | (((r2 & 255) as i64) << 16)
    | (((r3 & 255) as i64) << 24);
  let hi: i64 = ((r4 & 255) as i64)
    | (((r5 & 255) as i64) << 8)
    | (((r6 & 255) as i64) << 16)
    | (((r7 & 255) as i64) << 24);
  return lo | (hi << 32);
}

function lookupAscii(cp: i32, out16: usize): i32 {
  if (cp == 32) { writeGlyph(out16, 0, 0); return 1; } // ' '
  if (cp == 33) { writeGlyph(out16, pack8(0, 0, 24, 24, 24, 24, 24, 24), pack8(24, 0, 0, 24, 24, 0, 0, 0)); return 1; } // '!'
  if (cp == 34) { writeGlyph(out16, pack8(0, 102, 102, 102, 36, 0, 0, 0), 0); return 1; } // '"'
  if (cp == 35) { writeGlyph(out16, pack8(0, 0, 108, 108, 254, 108, 108, 108), pack8(254, 108, 108, 0, 0, 0, 0, 0)); return 1; } // '#'
  if (cp == 36) { writeGlyph(out16, pack8(0, 24, 24, 126, 192, 192, 124, 6), pack8(6, 6, 252, 24, 24, 0, 0, 0)); return 1; } // '$'
  if (cp == 37) { writeGlyph(out16, pack8(0, 0, 0, 198, 204, 24, 48, 96), pack8(198, 134, 0, 0, 0, 0, 0, 0)); return 1; } // '%'
  if (cp == 38) { writeGlyph(out16, pack8(0, 0, 56, 108, 108, 56, 118, 220), pack8(204, 204, 118, 0, 0, 0, 0, 0)); return 1; } // '&'
  if (cp == 39) { writeGlyph(out16, pack8(0, 24, 24, 24, 48, 0, 0, 0), 0); return 1; } // '''
  if (cp == 40) { writeGlyph(out16, pack8(0, 12, 24, 48, 48, 48, 48, 48), pack8(48, 48, 24, 12, 0, 0, 0, 0)); return 1; } // '('
  if (cp == 41) { writeGlyph(out16, pack8(0, 48, 24, 12, 12, 12, 12, 12), pack8(12, 12, 24, 48, 0, 0, 0, 0)); return 1; } // ')'
  if (cp == 42) { writeGlyph(out16, pack8(0, 0, 0, 0, 102, 60, 255, 60), pack8(102, 0, 0, 0, 0, 0, 0, 0)); return 1; } // '*'
  if (cp == 43) { writeGlyph(out16, pack8(0, 0, 0, 0, 24, 24, 126, 24), pack8(24, 0, 0, 0, 0, 0, 0, 0)); return 1; } // '+'
  if (cp == 44) { writeGlyph(out16, 0, pack8(0, 0, 24, 24, 48, 0, 0, 0)); return 1; } // ','
  if (cp == 45) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 0, 126, 0), 0); return 1; } // '-'
  if (cp == 46) { writeGlyph(out16, 0, pack8(0, 0, 24, 24, 0, 0, 0, 0)); return 1; } // '.'
  if (cp == 47) { writeGlyph(out16, pack8(0, 0, 6, 12, 24, 48, 96, 192), pack8(128, 0, 0, 0, 0, 0, 0, 0)); return 1; } // '/'
  if (cp == 48) { writeGlyph(out16, pack8(0, 0, 124, 198, 206, 222, 246, 230), pack8(198, 198, 124, 0, 0, 0, 0, 0)); return 1; } // '0'
  if (cp == 49) { writeGlyph(out16, pack8(0, 0, 24, 56, 120, 24, 24, 24), pack8(24, 24, 126, 0, 0, 0, 0, 0)); return 1; } // '1'
  if (cp == 50) { writeGlyph(out16, pack8(0, 0, 124, 198, 6, 12, 24, 48), pack8(96, 198, 254, 0, 0, 0, 0, 0)); return 1; } // '2'
  if (cp == 51) { writeGlyph(out16, pack8(0, 0, 124, 198, 6, 6, 60, 6), pack8(6, 198, 124, 0, 0, 0, 0, 0)); return 1; } // '3'
  if (cp == 52) { writeGlyph(out16, pack8(0, 0, 12, 28, 60, 108, 204, 254), pack8(12, 12, 30, 0, 0, 0, 0, 0)); return 1; } // '4'
  if (cp == 53) { writeGlyph(out16, pack8(0, 0, 254, 192, 192, 252, 6, 6), pack8(6, 198, 124, 0, 0, 0, 0, 0)); return 1; } // '5'
  if (cp == 54) { writeGlyph(out16, pack8(0, 0, 56, 96, 192, 252, 198, 198), pack8(198, 198, 124, 0, 0, 0, 0, 0)); return 1; } // '6'
  if (cp == 55) { writeGlyph(out16, pack8(0, 0, 254, 198, 6, 12, 24, 48), pack8(48, 48, 48, 0, 0, 0, 0, 0)); return 1; } // '7'
  if (cp == 56) { writeGlyph(out16, pack8(0, 0, 124, 198, 198, 124, 198, 198), pack8(198, 198, 124, 0, 0, 0, 0, 0)); return 1; } // '8'
  if (cp == 57) { writeGlyph(out16, pack8(0, 0, 124, 198, 198, 198, 126, 6), pack8(6, 12, 120, 0, 0, 0, 0, 0)); return 1; } // '9'
  if (cp == 58) { writeGlyph(out16, pack8(0, 0, 0, 0, 24, 24, 0, 0), pack8(0, 24, 24, 0, 0, 0, 0, 0)); return 1; } // ':'
  if (cp == 59) { writeGlyph(out16, pack8(0, 0, 0, 0, 24, 24, 0, 0), pack8(0, 24, 24, 48, 0, 0, 0, 0)); return 1; } // ';'
  if (cp == 60) { writeGlyph(out16, pack8(0, 0, 0, 12, 24, 48, 96, 48), pack8(24, 12, 0, 0, 0, 0, 0, 0)); return 1; } // '<'
  if (cp == 61) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 126, 0, 126), 0); return 1; } // '='
  if (cp == 62) { writeGlyph(out16, pack8(0, 0, 0, 96, 48, 24, 12, 24), pack8(48, 96, 0, 0, 0, 0, 0, 0)); return 1; } // '>'
  if (cp == 63) { writeGlyph(out16, pack8(0, 0, 124, 198, 198, 12, 24, 24), pack8(24, 0, 24, 24, 0, 0, 0, 0)); return 1; } // '?'
  if (cp == 64) { writeGlyph(out16, pack8(0, 0, 124, 198, 198, 222, 222, 222), pack8(220, 192, 124, 0, 0, 0, 0, 0)); return 1; } // '@'
  if (cp == 65) { writeGlyph(out16, pack8(0, 0, 16, 56, 108, 198, 198, 254), pack8(198, 198, 198, 0, 0, 0, 0, 0)); return 1; } // 'A'
  if (cp == 66) { writeGlyph(out16, pack8(0, 0, 252, 102, 102, 124, 102, 102), pack8(102, 102, 252, 0, 0, 0, 0, 0)); return 1; } // 'B'
  if (cp == 67) { writeGlyph(out16, pack8(0, 0, 60, 102, 192, 192, 192, 192), pack8(192, 102, 60, 0, 0, 0, 0, 0)); return 1; } // 'C'
  if (cp == 68) { writeGlyph(out16, pack8(0, 0, 248, 108, 102, 102, 102, 102), pack8(102, 108, 248, 0, 0, 0, 0, 0)); return 1; } // 'D'
  if (cp == 69) { writeGlyph(out16, pack8(0, 0, 254, 98, 96, 120, 96, 96), pack8(96, 98, 254, 0, 0, 0, 0, 0)); return 1; } // 'E'
  if (cp == 70) { writeGlyph(out16, pack8(0, 0, 254, 98, 96, 120, 96, 96), pack8(96, 96, 240, 0, 0, 0, 0, 0)); return 1; } // 'F'
  if (cp == 71) { writeGlyph(out16, pack8(0, 0, 60, 102, 192, 192, 206, 198), pack8(198, 102, 62, 0, 0, 0, 0, 0)); return 1; } // 'G'
  if (cp == 72) { writeGlyph(out16, pack8(0, 0, 198, 198, 198, 254, 198, 198), pack8(198, 198, 198, 0, 0, 0, 0, 0)); return 1; } // 'H'
  if (cp == 73) { writeGlyph(out16, pack8(0, 0, 60, 24, 24, 24, 24, 24), pack8(24, 24, 60, 0, 0, 0, 0, 0)); return 1; } // 'I'
  if (cp == 74) { writeGlyph(out16, pack8(0, 0, 30, 12, 12, 12, 12, 12), pack8(204, 204, 120, 0, 0, 0, 0, 0)); return 1; } // 'J'
  if (cp == 75) { writeGlyph(out16, pack8(0, 0, 230, 102, 108, 120, 120, 108), pack8(102, 102, 230, 0, 0, 0, 0, 0)); return 1; } // 'K'
  if (cp == 76) { writeGlyph(out16, pack8(0, 0, 240, 96, 96, 96, 96, 96), pack8(96, 98, 254, 0, 0, 0, 0, 0)); return 1; } // 'L'
  if (cp == 77) { writeGlyph(out16, pack8(0, 0, 198, 238, 254, 214, 198, 198), pack8(198, 198, 198, 0, 0, 0, 0, 0)); return 1; } // 'M'
  if (cp == 78) { writeGlyph(out16, pack8(0, 0, 198, 230, 246, 254, 222, 206), pack8(198, 198, 198, 0, 0, 0, 0, 0)); return 1; } // 'N'
  if (cp == 79) { writeGlyph(out16, pack8(0, 0, 56, 108, 198, 198, 198, 198), pack8(198, 108, 56, 0, 0, 0, 0, 0)); return 1; } // 'O'
  if (cp == 80) { writeGlyph(out16, pack8(0, 0, 252, 102, 102, 102, 124, 96), pack8(96, 96, 240, 0, 0, 0, 0, 0)); return 1; } // 'P'
  if (cp == 81) { writeGlyph(out16, pack8(0, 0, 124, 198, 198, 198, 198, 198), pack8(214, 124, 14, 0, 0, 0, 0, 0)); return 1; } // 'Q'
  if (cp == 82) { writeGlyph(out16, pack8(0, 0, 252, 102, 102, 124, 108, 102), pack8(102, 102, 230, 0, 0, 0, 0, 0)); return 1; } // 'R'
  if (cp == 83) { writeGlyph(out16, pack8(0, 0, 124, 198, 192, 124, 6, 6), pack8(6, 198, 124, 0, 0, 0, 0, 0)); return 1; } // 'S'
  if (cp == 84) { writeGlyph(out16, pack8(0, 0, 254, 146, 24, 24, 24, 24), pack8(24, 24, 60, 0, 0, 0, 0, 0)); return 1; } // 'T'
  if (cp == 85) { writeGlyph(out16, pack8(0, 0, 198, 198, 198, 198, 198, 198), pack8(198, 198, 124, 0, 0, 0, 0, 0)); return 1; } // 'U'
  if (cp == 86) { writeGlyph(out16, pack8(0, 0, 198, 198, 198, 198, 198, 108), pack8(56, 16, 0, 0, 0, 0, 0, 0)); return 1; } // 'V'
  if (cp == 87) { writeGlyph(out16, pack8(0, 0, 198, 198, 198, 198, 214, 254), pack8(238, 198, 130, 0, 0, 0, 0, 0)); return 1; } // 'W'
  if (cp == 88) { writeGlyph(out16, pack8(0, 0, 198, 198, 108, 56, 56, 108), pack8(198, 198, 198, 0, 0, 0, 0, 0)); return 1; } // 'X'
  if (cp == 89) { writeGlyph(out16, pack8(0, 0, 102, 102, 102, 60, 24, 24), pack8(24, 24, 60, 0, 0, 0, 0, 0)); return 1; } // 'Y'
  if (cp == 90) { writeGlyph(out16, pack8(0, 0, 254, 198, 12, 24, 48, 96), pack8(192, 198, 254, 0, 0, 0, 0, 0)); return 1; } // 'Z'
  if (cp == 91) { writeGlyph(out16, pack8(0, 60, 48, 48, 48, 48, 48, 48), pack8(48, 48, 48, 60, 0, 0, 0, 0)); return 1; } // '['
  if (cp == 92) { writeGlyph(out16, pack8(0, 0, 192, 96, 48, 24, 12, 6), pack8(2, 0, 0, 0, 0, 0, 0, 0)); return 1; } // '\'
  if (cp == 93) { writeGlyph(out16, pack8(0, 60, 12, 12, 12, 12, 12, 12), pack8(12, 12, 12, 60, 0, 0, 0, 0)); return 1; } // ']'
  if (cp == 94) { writeGlyph(out16, pack8(0, 16, 56, 108, 198, 0, 0, 0), 0); return 1; } // '^'
  if (cp == 95) { writeGlyph(out16, 0, pack8(0, 0, 0, 255, 0, 0, 0, 0)); return 1; } // '_'
  if (cp == 96) { writeGlyph(out16, pack8(0, 48, 24, 12, 0, 0, 0, 0), 0); return 1; } // '`'
  if (cp >= 97 && cp <= 122) {
    // Lowercase ASCII: reuse clean lowercase shapes for common letters
    if (cp == 97) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 120, 12, 124), pack8(204, 204, 118, 0, 0, 0, 0, 0)); return 1; } // 'a'
    if (cp == 98) { writeGlyph(out16, pack8(0, 0, 224, 96, 96, 124, 102, 102), pack8(102, 102, 220, 0, 0, 0, 0, 0)); return 1; } // 'b'
    if (cp == 99) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 124, 198, 192), pack8(192, 198, 124, 0, 0, 0, 0, 0)); return 1; } // 'c'
    if (cp == 100) { writeGlyph(out16, pack8(0, 0, 28, 12, 12, 124, 204, 204), pack8(204, 204, 118, 0, 0, 0, 0, 0)); return 1; } // 'd'
    if (cp == 101) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 124, 198, 254), pack8(192, 198, 124, 0, 0, 0, 0, 0)); return 1; } // 'e'
    if (cp == 102) { writeGlyph(out16, pack8(0, 0, 56, 108, 96, 248, 96, 96), pack8(96, 96, 240, 0, 0, 0, 0, 0)); return 1; } // 'f'
    if (cp == 103) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 118, 204, 204), pack8(204, 124, 12, 204, 120, 0, 0, 0)); return 1; } // 'g'
    if (cp == 104) { writeGlyph(out16, pack8(0, 0, 224, 96, 96, 108, 118, 102), pack8(102, 102, 230, 0, 0, 0, 0, 0)); return 1; } // 'h'
    if (cp == 105) { writeGlyph(out16, pack8(0, 0, 24, 24, 0, 56, 24, 24), pack8(24, 24, 60, 0, 0, 0, 0, 0)); return 1; } // 'i'
    if (cp == 106) { writeGlyph(out16, pack8(0, 0, 12, 12, 0, 28, 12, 12), pack8(12, 204, 204, 120, 0, 0, 0, 0)); return 1; } // 'j'
    if (cp == 107) { writeGlyph(out16, pack8(0, 0, 224, 96, 96, 102, 108, 120), pack8(108, 102, 230, 0, 0, 0, 0, 0)); return 1; } // 'k'
    if (cp == 108) { writeGlyph(out16, pack8(0, 0, 56, 24, 24, 24, 24, 24), pack8(24, 24, 60, 0, 0, 0, 0, 0)); return 1; } // 'l'
    if (cp == 109) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 236, 254, 214), pack8(214, 214, 198, 0, 0, 0, 0, 0)); return 1; } // 'm'
    if (cp == 110) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 220, 102, 102), pack8(102, 102, 102, 0, 0, 0, 0, 0)); return 1; } // 'n'
    if (cp == 111) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 124, 198, 198), pack8(198, 198, 124, 0, 0, 0, 0, 0)); return 1; } // 'o'
    if (cp == 112) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 220, 102, 102), pack8(124, 96, 96, 240, 0, 0, 0, 0)); return 1; } // 'p'
    if (cp == 113) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 118, 204, 204), pack8(124, 12, 12, 30, 0, 0, 0, 0)); return 1; } // 'q'
    if (cp == 114) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 220, 118, 96), pack8(96, 96, 240, 0, 0, 0, 0, 0)); return 1; } // 'r'
    if (cp == 115) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 124, 198, 96), pack8(28, 198, 124, 0, 0, 0, 0, 0)); return 1; } // 's'
    if (cp == 116) { writeGlyph(out16, pack8(0, 0, 16, 48, 48, 252, 48, 48), pack8(48, 54, 28, 0, 0, 0, 0, 0)); return 1; } // 't'
    if (cp == 117) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 204, 204, 204), pack8(204, 204, 118, 0, 0, 0, 0, 0)); return 1; } // 'u'
    if (cp == 118) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 198, 198, 198), pack8(108, 56, 16, 0, 0, 0, 0, 0)); return 1; } // 'v'
    if (cp == 119) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 198, 214, 214), pack8(254, 108, 108, 0, 0, 0, 0, 0)); return 1; } // 'w'
    if (cp == 120) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 198, 108, 56), pack8(56, 108, 198, 0, 0, 0, 0, 0)); return 1; } // 'x'
    if (cp == 121) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 198, 198, 198), pack8(198, 126, 6, 12, 120, 0, 0, 0)); return 1; } // 'y'
    if (cp == 122) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 254, 12, 24), pack8(48, 96, 254, 0, 0, 0, 0, 0)); return 1; } // 'z'
  }
  if (cp == 123) { writeGlyph(out16, pack8(0, 28, 48, 48, 48, 96, 48, 48), pack8(48, 48, 48, 28, 0, 0, 0, 0)); return 1; } // '{'
  if (cp == 124) { writeGlyph(out16, pack8(0, 24, 24, 24, 24, 24, 0, 24), pack8(24, 24, 24, 24, 0, 0, 0, 0)); return 1; } // '|'
  if (cp == 125) { writeGlyph(out16, pack8(0, 112, 24, 24, 24, 12, 24, 24), pack8(24, 24, 24, 112, 0, 0, 0, 0)); return 1; } // '}'
  if (cp == 126) { writeGlyph(out16, pack8(0, 118, 220, 0, 0, 0, 0, 0), 0); return 1; } // '~'
  return 0;
}

// Arabic Presentation Forms-B (U+FE80..U+FEFC) 8x16 glyphs.
function lookupArabicPresB(cp: i32, out16: usize): i32 {
  // Hamza / Alef variants
  if (cp == 0xFE80) { writeGlyph(out16, pack8(0, 0, 0, 0, 24, 36, 32, 28), pack8(32, 0, 0, 0, 0, 0, 0, 0)); return 1; } // hamza
  if (cp == 0xFE8D || cp == 0xFE8E) { // alef iso/fin
    let conn: i32 = 24;
    if (cp == 0xFE8E) { conn = 31; }
    writeGlyph(out16, pack8(0, 0, 24, 24, 24, 24, 24, 24), pack8(24, conn, 0, 0, 0, 0, 0, 0));
    return 1;
  }
  if (cp == 0xFE81 || cp == 0xFE82) { // alef madda
    writeGlyph(out16, pack8(0, 118, 220, 24, 24, 24, 24, 24), pack8(24, 24, 0, 0, 0, 0, 0, 0));
    return 1;
  }
  if (cp == 0xFE83 || cp == 0xFE84) { // alef hamza above
    writeGlyph(out16, pack8(24, 36, 28, 24, 24, 24, 24, 24), pack8(24, 24, 0, 0, 0, 0, 0, 0));
    return 1;
  }
  if (cp == 0xFE87 || cp == 0xFE88) { // alef hamza below
    writeGlyph(out16, pack8(0, 0, 24, 24, 24, 24, 24, 24), pack8(24, 24, 0, 24, 36, 28, 0, 0));
    return 1;
  }
  if (cp == 0xFE89 || cp == 0xFE8A || cp == 0xFE8B || cp == 0xFE8C) { // yeh hamza
    writeGlyph(out16, pack8(0, 0, 0, 24, 36, 28, 0, 6), pack8(198, 254, 0, 0, 0, 0, 0, 0));
    return 1;
  }
  // Beh (FE8F..FE92)
  if (cp == 0xFE8F || cp == 0xFE90) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 0, 0, 198), pack8(198, 254, 0, 24, 24, 0, 0, 0)); return 1; }
  if (cp == 0xFE91 || cp == 0xFE92) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 0, 0, 12), pack8(12, 255, 0, 24, 24, 0, 0, 0)); return 1; }
  // Teh marbuta (FE93..FE94)
  if (cp == 0xFE93 || cp == 0xFE94) { writeGlyph(out16, pack8(0, 0, 0, 102, 0, 56, 108, 108), pack8(108, 56, 0, 0, 0, 0, 0, 0)); return 1; }
  // Teh (FE95..FE98)
  if (cp == 0xFE95 || cp == 0xFE96) { writeGlyph(out16, pack8(0, 0, 0, 0, 102, 0, 0, 198), pack8(198, 254, 0, 0, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFE97 || cp == 0xFE98) { writeGlyph(out16, pack8(0, 0, 0, 0, 102, 0, 0, 12), pack8(12, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Theh (FE99..FE9C)
  if (cp == 0xFE99 || cp == 0xFE9A) { writeGlyph(out16, pack8(0, 0, 0, 24, 102, 0, 0, 198), pack8(198, 254, 0, 0, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFE9B || cp == 0xFE9C) { writeGlyph(out16, pack8(0, 0, 0, 24, 102, 0, 0, 12), pack8(12, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Jeem (FE9D..FEA0)
  if (cp == 0xFE9D || cp == 0xFE9E) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 124, 12, 24), pack8(96, 192, 198, 124, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFE9F || cp == 0xFEA0) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 124, 12, 24), pack8(60, 255, 0, 24, 0, 0, 0, 0)); return 1; }
  // Hah (FEA1..FEA4)
  if (cp == 0xFEA1 || cp == 0xFEA2) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 124, 12, 24), pack8(96, 192, 192, 124, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFEA3 || cp == 0xFEA4) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 124, 12, 24), pack8(60, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Khah (FEA5..FEA8)
  if (cp == 0xFEA5 || cp == 0xFEA6) { writeGlyph(out16, pack8(0, 0, 0, 24, 0, 124, 12, 24), pack8(96, 192, 192, 124, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFEA7 || cp == 0xFEA8) { writeGlyph(out16, pack8(0, 0, 0, 24, 0, 124, 12, 24), pack8(60, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Dal (FEA9..FEAA)
  if (cp == 0xFEA9 || cp == 0xFEAA) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 48, 24, 12), pack8(12, 124, 0, 0, 0, 0, 0, 0)); return 1; }
  // Thal (FEAB..FEAC)
  if (cp == 0xFEAB || cp == 0xFEAC) { writeGlyph(out16, pack8(0, 0, 0, 24, 0, 48, 24, 12), pack8(12, 124, 0, 0, 0, 0, 0, 0)); return 1; }
  // Reh (FEAD..FEAE)
  if (cp == 0xFEAD || cp == 0xFEAE) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 0, 12, 12), pack8(12, 24, 48, 96, 0, 0, 0, 0)); return 1; }
  // Zain (FEAF..FEB0)
  if (cp == 0xFEAF || cp == 0xFEB0) { writeGlyph(out16, pack8(0, 0, 0, 0, 24, 0, 12, 12), pack8(12, 24, 48, 96, 0, 0, 0, 0)); return 1; }
  // Seen (FEB1..FEB4)
  if (cp == 0xFEB1 || cp == 0xFEB2) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 0, 214, 214), pack8(254, 192, 192, 124, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFEB3 || cp == 0xFEB4) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 0, 42, 42), pack8(42, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Sheen (FEB5..FEB8)
  if (cp == 0xFEB5 || cp == 0xFEB6) { writeGlyph(out16, pack8(0, 0, 24, 102, 0, 0, 214, 214), pack8(254, 192, 192, 124, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFEB7 || cp == 0xFEB8) { writeGlyph(out16, pack8(0, 0, 24, 102, 0, 0, 42, 42), pack8(42, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Sad (FEB9..FEBC)
  if (cp == 0xFEB9 || cp == 0xFEBA) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 0, 28, 38), pack8(254, 192, 192, 124, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFEBB || cp == 0xFEBC) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 0, 56, 70), pack8(70, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Dad (FEBD..FEC0)
  if (cp == 0xFEBD || cp == 0xFEBE) { writeGlyph(out16, pack8(0, 0, 0, 24, 0, 0, 28, 38), pack8(254, 192, 192, 124, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFEBF || cp == 0xFEC0) { writeGlyph(out16, pack8(0, 0, 0, 24, 0, 0, 56, 70), pack8(70, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Tah (FEC1..FEC4)
  if (cp >= 0xFEC1 && cp <= 0xFEC4) { writeGlyph(out16, pack8(0, 0, 48, 48, 48, 48, 60, 102), pack8(102, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Zah (FEC5..FEC8)
  if (cp >= 0xFEC5 && cp <= 0xFEC8) { writeGlyph(out16, pack8(0, 12, 48, 48, 48, 48, 60, 102), pack8(102, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Ain (FEC9..FECC)
  if (cp == 0xFEC9 || cp == 0xFECA) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 60, 96, 124), pack8(192, 192, 192, 124, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFECB || cp == 0xFECC) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 60, 96, 96), pack8(60, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Ghain (FECD..FED0)
  if (cp == 0xFECD || cp == 0xFECE) { writeGlyph(out16, pack8(0, 0, 0, 24, 0, 60, 96, 124), pack8(192, 192, 192, 124, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFECF || cp == 0xFED0) { writeGlyph(out16, pack8(0, 0, 0, 24, 0, 60, 96, 96), pack8(60, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Feh (FED1..FED4)
  if (cp == 0xFED1 || cp == 0xFED2) { writeGlyph(out16, pack8(0, 0, 0, 24, 0, 28, 36, 28), pack8(198, 254, 0, 0, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFED3 || cp == 0xFED4) { writeGlyph(out16, pack8(0, 0, 0, 24, 0, 56, 72, 56), pack8(8, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Qaf (FED5..FED8)
  if (cp == 0xFED5 || cp == 0xFED6) { writeGlyph(out16, pack8(0, 0, 0, 102, 0, 28, 36, 28), pack8(198, 198, 124, 0, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFED7 || cp == 0xFED8) { writeGlyph(out16, pack8(0, 0, 0, 102, 0, 56, 72, 56), pack8(8, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Kaf (FED9..FEDC)
  if (cp == 0xFED9 || cp == 0xFEDA) { writeGlyph(out16, pack8(0, 0, 12, 12, 12, 12, 12, 12), pack8(204, 254, 0, 0, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFEDB || cp == 0xFEDC) { writeGlyph(out16, pack8(0, 0, 0, 14, 24, 48, 24, 12), pack8(12, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Lam (FEDD..FEE0)
  if (cp == 0xFEDD || cp == 0xFEDE) { writeGlyph(out16, pack8(0, 0, 12, 12, 12, 12, 12, 12), pack8(204, 204, 120, 0, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFEDF || cp == 0xFEE0) { writeGlyph(out16, pack8(0, 0, 24, 24, 24, 24, 24, 24), pack8(24, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Meem (FEE1..FEE4)
  if (cp == 0xFEE1 || cp == 0xFEE2) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 0, 56, 108), pack8(124, 96, 96, 96, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFEE3 || cp == 0xFEE4) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 0, 56, 108), pack8(108, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Noon (FEE5..FEE8)
  if (cp == 0xFEE5 || cp == 0xFEE6) { writeGlyph(out16, pack8(0, 0, 0, 0, 24, 0, 0, 198), pack8(198, 198, 124, 0, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFEE7 || cp == 0xFEE8) { writeGlyph(out16, pack8(0, 0, 0, 0, 24, 0, 0, 12), pack8(12, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  // Heh (FEE9..FEEC)
  if (cp == 0xFEE9 || cp == 0xFEEA) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 56, 108, 108), pack8(108, 56, 0, 0, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFEEB) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 56, 108, 124), pack8(108, 255, 0, 0, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFEEC) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 56, 108, 124), pack8(108, 255, 108, 56, 0, 0, 0, 0)); return 1; }
  // Waw (FEED..FEEE)
  if (cp == 0xFEED || cp == 0xFEEE) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 56, 108, 108), pack8(60, 12, 24, 48, 0, 0, 0, 0)); return 1; }
  // Alef maksura (FEEF..FEF0) & Yeh (FEF1..FEF4)
  if (cp == 0xFEEF || cp == 0xFEF0) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 0, 28, 36), pack8(200, 198, 124, 0, 0, 0, 0, 0)); return 1; }
  if (cp == 0xFEF1 || cp == 0xFEF2) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 0, 28, 36), pack8(200, 198, 124, 0, 102, 0, 0, 0)); return 1; }
  if (cp == 0xFEF3 || cp == 0xFEF4) { writeGlyph(out16, pack8(0, 0, 0, 0, 0, 0, 0, 12), pack8(12, 255, 0, 102, 0, 0, 0, 0)); return 1; }
  // Lam-Alef ligatures (FEF5..FEFC)
  if (cp >= 0xFEF5 && cp <= 0xFEFC) { writeGlyph(out16, pack8(0, 0, 198, 108, 56, 24, 56, 108), pack8(198, 254, 0, 0, 0, 0, 0, 0)); return 1; }
  return 0;
}

export function fontLookup8x16(cp: i32, out16: usize): void {
  if (cp >= 32 && cp <= 126) {
    if (lookupAscii(cp, out16) != 0) { return; }
  }
  if (cp >= 0xFE80 && cp <= 0xFEFC) {
    if (lookupArabicPresB(cp, out16) != 0) { return; }
  }
  // Fallback box glyph for unknown codepoints
  writeGlyph(out16, pack8(0, 0, 126, 66, 66, 66, 66, 66), pack8(66, 66, 126, 0, 0, 0, 0, 0));
}
