// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  getInputBuffer,
  getNodeByteLength,
  getNodeFirstChild,
  getNodeNextSibling,
  getNodePadding,
  getNodeType,
  inputEncoding,
} from "../arena";

@inline
function isActiveUtf16(): boolean {
  return inputEncoding == 1 || inputEncoding == 2;
}

@inline
function bytesMatch(ptr: usize, len: u32, str: string): boolean {
  if (ptr == 0) return false;
  let strLen = str.length as u32;
  if (isActiveUtf16()) {
    if (len != strLen * 2) return false;
    for (let i = 0; i < str.length; i++) {
      if (load<u16>(ptr + (i as usize) * 2) != str.charCodeAt(i)) return false;
    }
    return true;
  }
  if (len == strLen) {
    for (let i = 0; i < str.length; i++) {
      if (load<u8>(ptr + (i as usize)) != (str.charCodeAt(i) as u8)) return false;
    }
    return true;
  }
  return false;
}

@inline
function bytesStartsWith(ptr: usize, len: u32, str: string): boolean {
  if (ptr == 0) return false;
  let strLen = str.length as u32;
  if (isActiveUtf16()) {
    let charCount = len >> 1;
    let i: u32 = 0;
    while (i < charCount) {
      let ch = load<u16>(ptr + (i as usize) * 2);
      if (ch != 32 && ch != 9 && ch != 10 && ch != 13) break;
      i++;
    }
    if (charCount - i < strLen) return false;
    for (let j = 0; j < str.length; j++) {
      if (load<u16>(ptr + ((i + (j as u32)) as usize) * 2) != str.charCodeAt(j)) return false;
    }
    return true;
  }
  let i: u32 = 0;
  while (i < len) {
    let ch = load<u8>(ptr + (i as usize));
    if (ch != 32 && ch != 9 && ch != 10 && ch != 13) break;
    i++;
  }
  if (len - i < strLen) return false;
  for (let j = 0; j < str.length; j++) {
    if (load<u8>(ptr + ((i + (j as u32)) as usize)) != (str.charCodeAt(j) as u8)) return false;
  }
  return true;
}

@inline
export function locMake(ptr: u32, offset: u32): u64 {
  return ((offset as u64) << 32) | (ptr as u64);
}

@inline
export function locPtr(loc: u64): u32 {
  return (loc & 0xffffffff) as u32;
}

@inline
export function locOffset(loc: u64): u32 {
  return (loc >> 32) as u32;
}

@inline
export function locIsNull(loc: u64): boolean {
  return (loc & 0xffffffff) == 0;
}

@inline
export function locLen(loc: u64): u32 {
  let p = locPtr(loc);
  if (p == 0) return 0;
  return getNodeByteLength(p);
}

@inline
export function locByteLen(loc: u64): u32 {
  let len = locLen(loc);
  return isActiveUtf16() ? (len << 1) : len;
}

@inline
export function locType(loc: u64): u16 {
  let p = locPtr(loc);
  if (p == 0) return 0;
  return getNodeType(p);
}

@inline
export function locBytes(loc: u64): usize {
  let p = locPtr(loc);
  if (p == 0) return 0;
  let off = locOffset(loc) as usize;
  return getInputBuffer() + (isActiveUtf16() ? (off << 1) : off);
}

@inline
export function locFirstChild(loc: u64): u64 {
  let p = locPtr(loc);
  if (p == 0) return 0;
  let ch = getNodeFirstChild(p);
  if (ch == 0) return 0;
  return locMake(ch, locOffset(loc));
}

@inline
export function locNextSibling(loc: u64): u64 {
  let p = locPtr(loc);
  if (p == 0) return 0;
  let next = getNodeNextSibling(p);
  if (next == 0) return 0;
  let nextPad = getNodePadding(next);
  let nextOffset = locOffset(loc) + locLen(loc) + nextPad;
  return locMake(next, nextOffset);
}

@inline
export function locMatches(loc: u64, str: string): boolean {
  return bytesMatch(locBytes(loc), locByteLen(loc), str);
}

@inline
export function locStartsWith(loc: u64, str: string): boolean {
  return bytesStartsWith(locBytes(loc), locByteLen(loc), str);
}

export function locFindChild(loc: u64, type: u32): u64 {
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    if ((locType(ch) as u32) == type) return ch;
    ch = locNextSibling(ch);
  }
  return 0;
}

export function locFindDescendant(loc: u64, type: u32): u64 {
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    if ((locType(ch) as u32) == type) return ch;
    let found = locFindDescendant(ch, type);
    if (!locIsNull(found)) return found;
    ch = locNextSibling(ch);
  }
  return 0;
}

export function locFindLastDescendant(loc: u64, type: u32): u64 {
  let ch = locFirstChild(loc);
  let last: u64 = 0;
  while (!locIsNull(ch)) {
    if ((locType(ch) as u32) == type) last = ch;
    let found = locFindLastDescendant(ch, type);
    if (!locIsNull(found)) last = found;
    ch = locNextSibling(ch);
  }
  return last;
}
