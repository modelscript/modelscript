// SPDX-License-Identifier: AGPL-3.0-or-later
// Named ASCII byte constants and character-classification helpers (`@modelscript/std/text/ascii`).

export const ASCII_NUL: u8 = 0;
export const ASCII_TAB: u8 = 9;
export const ASCII_LF: u8 = 10;
export const ASCII_CR: u8 = 13;
export const ASCII_SPACE: u8 = 32;
export const ASCII_QUOTE: u8 = 34;
export const ASCII_APOS: u8 = 39;
export const ASCII_MINUS: u8 = 45;
export const ASCII_DOT: u8 = 46;
export const ASCII_SLASH: u8 = 47;
export const ASCII_ZERO: u8 = 48;
export const ASCII_NINE: u8 = 57;
export const ASCII_COLON: u8 = 58;
export const ASCII_BACKSLASH: u8 = 92;
export const ASCII_UNDERSCORE: u8 = 95;

export function isAsciiDigit(ch: u8): bool {
  return ch >= 48 && ch <= 57;
}

export function isAsciiUpper(ch: u8): bool {
  return ch >= 65 && ch <= 90;
}

export function isAsciiLower(ch: u8): bool {
  return ch >= 97 && ch <= 122;
}

export function isAsciiAlpha(ch: u8): bool {
  return isAsciiUpper(ch) || isAsciiLower(ch);
}

export function isAsciiAlphaNum(ch: u8): bool {
  return isAsciiAlpha(ch) || isAsciiDigit(ch);
}

export function isAsciiSpace(ch: u8): bool {
  return ch == ASCII_SPACE || ch == ASCII_TAB || ch == ASCII_LF || ch == ASCII_CR;
}

export function isAsciiHexDigit(ch: u8): bool {
  return isAsciiDigit(ch) || (ch >= 65 && ch <= 70) || (ch >= 97 && ch <= 102);
}
