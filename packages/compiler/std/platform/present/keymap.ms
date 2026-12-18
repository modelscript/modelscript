// SPDX-License-Identifier: AGPL-3.0-or-later
// Keyboard Layout, Modifier State, & UTF-8 / IME Input Translation.
// Zero-allocation: operates strictly on caller-provided KeymapState and output buffers.

import { KERR_INVAL, KERR_NOSPC, KERR_OK } from "../sys/core/types";

export const MOD_SHIFT: i32 = 1;
export const MOD_CTRL: i32 = 2;
export const MOD_ALT: i32 = 4;
export const MOD_SUPER: i32 = 8;
export const MOD_CAPS: i32 = 16;

export const KEY_ESC: i32 = 1;
export const KEY_1: i32 = 2;
export const KEY_2: i32 = 3;
export const KEY_3: i32 = 4;
export const KEY_4: i32 = 5;
export const KEY_5: i32 = 6;
export const KEY_6: i32 = 7;
export const KEY_7: i32 = 8;
export const KEY_8: i32 = 9;
export const KEY_9: i32 = 10;
export const KEY_0: i32 = 11;
export const KEY_BACKSPACE: i32 = 14;
export const KEY_TAB: i32 = 15;
export const KEY_Q: i32 = 16;
export const KEY_W: i32 = 17;
export const KEY_E: i32 = 18;
export const KEY_R: i32 = 19;
export const KEY_T: i32 = 20;
export const KEY_Y: i32 = 21;
export const KEY_U: i32 = 22;
export const KEY_I: i32 = 23;
export const KEY_O: i32 = 24;
export const KEY_P: i32 = 25;
export const KEY_ENTER: i32 = 28;
export const KEY_LEFTCTRL: i32 = 29;
export const KEY_A: i32 = 30;
export const KEY_S: i32 = 31;
export const KEY_D: i32 = 32;
export const KEY_F: i32 = 33;
export const KEY_G: i32 = 34;
export const KEY_H: i32 = 35;
export const KEY_J: i32 = 36;
export const KEY_K: i32 = 37;
export const KEY_L: i32 = 38;
export const KEY_LEFTSHIFT: i32 = 42;
export const KEY_Z: i32 = 44;
export const KEY_X: i32 = 45;
export const KEY_C: i32 = 46;
export const KEY_V: i32 = 47;
export const KEY_B: i32 = 48;
export const KEY_N: i32 = 49;
export const KEY_M: i32 = 50;
export const KEY_RIGHTSHIFT: i32 = 54;
export const KEY_LEFTALT: i32 = 56;
export const KEY_SPACE: i32 = 57;
export const KEY_CAPSLOCK: i32 = 58;

export struct KeymapState {
  mods: i32;
  repeatKey: i32;
  imeActive: i32;
  imePreeditLen: i32;
  repeatDelayNs: i64;
  repeatPeriodNs: i64;
  lastKeyNs: i64;
}

export function keymapInit(ksPtr: usize, repeatDelayNs: i64, repeatPeriodNs: i64): i32 {
  if (ksPtr == 0) return KERR_INVAL;
  let ks: KeymapState = (ksPtr as KeymapState);
  ks.mods = 0;
  ks.repeatKey = 0;
  ks.imeActive = 0;
  ks.imePreeditLen = 0;
  ks.repeatDelayNs = repeatDelayNs if repeatDelayNs > (0i64) else (400000000i64);
  ks.repeatPeriodNs = repeatPeriodNs if repeatPeriodNs > (0i64) else (40000000i64);
  ks.lastKeyNs = 0i64;
  return KERR_OK;
}

export function keymapUpdateModifier(ksPtr: usize, keyCode: i32, pressed: i32): i32 {
  if (ksPtr == 0) return KERR_INVAL;
  let ks: KeymapState = (ksPtr as KeymapState);
  if (keyCode == KEY_LEFTSHIFT || keyCode == KEY_RIGHTSHIFT) {
    ks.mods = (ks.mods | MOD_SHIFT) if pressed != 0 else (ks.mods & ~MOD_SHIFT);
    return 1;
  }
  if (keyCode == KEY_LEFTCTRL) {
    ks.mods = (ks.mods | MOD_CTRL) if pressed != 0 else (ks.mods & ~MOD_CTRL);
    return 1;
  }
  if (keyCode == KEY_LEFTALT) {
    ks.mods = (ks.mods | MOD_ALT) if pressed != 0 else (ks.mods & ~MOD_ALT);
    return 1;
  }
  if (keyCode == KEY_CAPSLOCK && pressed != 0) {
    ks.mods = ks.mods ^ MOD_CAPS;
    return 1;
  }
  return 0;
}

function lookupLetterAscii(keyCode: i32): i32 {
  if (keyCode == KEY_Q) return 113;
  if (keyCode == KEY_W) return 119;
  if (keyCode == KEY_E) return 101;
  if (keyCode == KEY_R) return 114;
  if (keyCode == KEY_T) return 116;
  if (keyCode == KEY_Y) return 121;
  if (keyCode == KEY_U) return 117;
  if (keyCode == KEY_I) return 105;
  if (keyCode == KEY_O) return 111;
  if (keyCode == KEY_P) return 112;
  if (keyCode == KEY_A) return 97;
  if (keyCode == KEY_S) return 115;
  if (keyCode == KEY_D) return 100;
  if (keyCode == KEY_F) return 102;
  if (keyCode == KEY_G) return 103;
  if (keyCode == KEY_H) return 104;
  if (keyCode == KEY_J) return 106;
  if (keyCode == KEY_K) return 107;
  if (keyCode == KEY_L) return 108;
  if (keyCode == KEY_Z) return 122;
  if (keyCode == KEY_X) return 120;
  if (keyCode == KEY_C) return 99;
  if (keyCode == KEY_V) return 118;
  if (keyCode == KEY_B) return 98;
  if (keyCode == KEY_N) return 110;
  if (keyCode == KEY_M) return 109;
  return 0;
}

export function keymapTranslateUtf8(
  ksPtr: usize,
  keyCode: i32,
  outBufPtr: usize,
  outCap: i32
): i32 {
  if (ksPtr == 0 || outBufPtr == 0) return KERR_INVAL;
  if (outCap < 1) return KERR_NOSPC;
  let ks: KeymapState = (ksPtr as KeymapState);
  let shiftOn: bool = (ks.mods & MOD_SHIFT) != 0;
  let capsOn: bool = (ks.mods & MOD_CAPS) != 0;
  let upper: bool = shiftOn != capsOn;

  let ch: i32 = 0;
  if (keyCode >= KEY_1 && keyCode <= KEY_9) {
    ch = (33 + (keyCode - KEY_1)) if shiftOn else (49 + (keyCode - KEY_1));
    if (shiftOn && keyCode == KEY_2) ch = 64; // '@'
    if (shiftOn && keyCode == KEY_6) ch = 94; // '^'
    if (shiftOn && keyCode == KEY_7) ch = 38; // '&'
    if (shiftOn && keyCode == KEY_8) ch = 42; // '*'
    if (shiftOn && keyCode == KEY_9) ch = 40; // '('
  } else if (keyCode == KEY_0) {
    ch = 41 if shiftOn else 48;
  } else if (keyCode == KEY_SPACE) {
    ch = 32;
  } else if (keyCode == KEY_ENTER) {
    ch = 10;
  } else if (keyCode == KEY_TAB) {
    ch = 9;
  } else {
    let letter: i32 = lookupLetterAscii(keyCode);
    if (letter != 0) {
      if ((ks.mods & MOD_CTRL) != 0) {
        ch = letter - 96; // Ctrl+A..Z -> 1..26
      } else {
        ch = (letter - 32) if upper else letter;
      }
    }
  }

  if (ch == 0) return 0;
  store<u8>(outBufPtr, ch as u8);
  return 1;
}
