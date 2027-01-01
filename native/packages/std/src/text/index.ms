// SPDX-License-Identifier: AGPL-3.0-or-later
// String namespace barrel (`@modelscript/std/text`).
export { String } from "./string";
export { StringBuffer } from "./string-buffer";
export { ByteBuffer, writeToBuffer } from "./byte-buffer";
export {
  latin1Decode,
  latin1Encode,
  utf16BeDecode,
  utf16BeEncode,
  utf16LeDecode,
  utf16LeEncode,
} from "./codec";
export { parseF64, parseI32, parseI64, parseI64Radix, parseU64, parseU64Radix } from "./parse";
export { formatF64Ecma, formatF64Shortest } from "./float-fmt";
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
  combiningClass,
  composeCanonical,
  decodeUtf8WithNext,
  decomposeCanonical,
  encodeUtf8Into,
  equalsIgnoreCaseUtf8,
  graphemeClusterCount,
  isCombiningMark,
  isRegionalIndicator,
  isUnicodeAlphabetic,
  isUnicodeAlphanumeric,
  isUnicodeLowercase,
  isUnicodeNumeric,
  isUnicodeUppercase,
  isUnicodeWhitespace,
  normalizeNfcUtf8,
  normalizeNfdUtf8,
  toLowerCodepoint,
  toLowerUtf8,
  toUpperCodepoint,
  toUpperUtf8,
} from "./unicode";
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
