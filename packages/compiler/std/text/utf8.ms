// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-alloc UTF-8 decoder & encoder for WASM and bare-metal x86-64.

export function utf8DecodeAt(ptr: usize, len: i32, posPtr: usize): i32 {
  let pos: i32 = load<i32>(posPtr);
  if (ptr == 0 || pos < 0 || pos >= len) return -1;
  let b0: i32 = load<u8>(ptr + (pos as usize)) as i32;
  if ((b0 & 0x80) == 0) {
    store<i32>(posPtr, pos + 1);
    return b0;
  }
  if ((b0 & 0xE0) == 0xC0 && pos + 1 < len) {
    let b1: i32 = load<u8>(ptr + ((pos + 1) as usize)) as i32;
    store<i32>(posPtr, pos + 2);
    return ((b0 & 0x1F) << 6) | (b1 & 0x3F);
  }
  if ((b0 & 0xF0) == 0xE0 && pos + 2 < len) {
    let b1: i32 = load<u8>(ptr + ((pos + 1) as usize)) as i32;
    let b2: i32 = load<u8>(ptr + ((pos + 2) as usize)) as i32;
    store<i32>(posPtr, pos + 3);
    return ((b0 & 0x0F) << 12) | ((b1 & 0x3F) << 6) | (b2 & 0x3F);
  }
  if ((b0 & 0xF8) == 0xF0 && pos + 3 < len) {
    let b1: i32 = load<u8>(ptr + ((pos + 1) as usize)) as i32;
    let b2: i32 = load<u8>(ptr + ((pos + 2) as usize)) as i32;
    let b3: i32 = load<u8>(ptr + ((pos + 3) as usize)) as i32;
    store<i32>(posPtr, pos + 4);
    return ((b0 & 0x07) << 18) | ((b1 & 0x3F) << 12) | ((b2 & 0x3F) << 6) | (b3 & 0x3F);
  }
  store<i32>(posPtr, pos + 1);
  return 0xFFFD;
}

export function utf8EncodeRune(cp: i32, outBuf: usize): i32 {
  if (outBuf == 0 || cp < 0) return 0;
  if (cp < 0x80) {
    store<u8>(outBuf, cp as u8);
    return 1;
  }
  if (cp < 0x800) {
    store<u8>(outBuf + 0, (0xC0 | (cp >> 6)) as u8);
    store<u8>(outBuf + 1, (0x80 | (cp & 0x3F)) as u8);
    return 2;
  }
  if (cp < 0x10000) {
    store<u8>(outBuf + 0, (0xE0 | (cp >> 12)) as u8);
    store<u8>(outBuf + 1, (0x80 | ((cp >> 6) & 0x3F)) as u8);
    store<u8>(outBuf + 2, (0x80 | (cp & 0x3F)) as u8);
    return 3;
  }
  store<u8>(outBuf + 0, (0xF0 | (cp >> 18)) as u8);
  store<u8>(outBuf + 1, (0x80 | ((cp >> 12) & 0x3F)) as u8);
  store<u8>(outBuf + 2, (0x80 | ((cp >> 6) & 0x3F)) as u8);
  store<u8>(outBuf + 3, (0x80 | (cp & 0x3F)) as u8);
  return 4;
}

export function utf8RuneCount(ptr: usize, len: i32): i32 {
  let pos: i32 = 0;
  let cnt: i32 = 0;
  while (pos < len) {
    let b: i32 = load<u8>(ptr + (pos as usize)) as i32;
    if ((b & 0xC0) != 0x80) cnt += 1;
    pos += 1;
  }
  return cnt;
}
