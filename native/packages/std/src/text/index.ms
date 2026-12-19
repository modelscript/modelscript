// SPDX-License-Identifier: AGPL-3.0-or-later
// String namespace barrel (`@modelscript/std/text`).
export { StringView } from "./string-view";
export { String } from "./string";
export { StringBuffer } from "./string-buffer";
export { ByteBuffer } from "./byte-buffer";
export { parseF64, parseI32, parseI64 } from "./parse";
export {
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
} from "./utf8";
export { joinViews, replace, split, splitByte, toLowerAscii, toUpperAscii } from "./ops";
export {
  ASCII_APOS,
  ASCII_BACKSLASH,
  ASCII_COLON,
  ASCII_CR,
  ASCII_DOT,
  ASCII_LF,
  ASCII_MINUS,
  ASCII_NINE,
  ASCII_NUL,
  ASCII_QUOTE,
  ASCII_SLASH,
  ASCII_SPACE,
  ASCII_TAB,
  ASCII_UNDERSCORE,
  ASCII_ZERO,
  isAsciiAlpha,
  isAsciiAlphaNum,
  isAsciiDigit,
  isAsciiHexDigit,
  isAsciiLower,
  isAsciiSpace,
  isAsciiUpper,
} from "./ascii";
