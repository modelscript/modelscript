// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared identifier joining, mangling, and decimal-formatting utilities for compiler passes.
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";

export function joinName(base: StringView, suffix: StringView): StringView {
  let bLen = base.len as i32;
  let sLen = suffix.len as i32;
  let total = bLen + sLen;
  let buf = alloc((total + 1) as usize) as u8*;
  for (let i = 0; i < bLen; i += 1) buf[i] = base.data[i];
  for (let j = 0; j < sLen; j += 1) buf[bLen + j] = suffix.data[j];
  buf[total] = 0 as u8;
  return StringView.fromBytes(buf, total as isize);
}

export function mangleJoin3(a: StringView, mid: StringView, b: StringView): StringView {
  let aLen = a.len as i32;
  let mLen = mid.len as i32;
  let bLen = b.len as i32;
  let total = aLen + mLen + bLen;
  let buf = alloc((total + 1) as usize) as u8*;
  for (let i = 0; i < aLen; i += 1) buf[i] = a.data[i];
  for (let j = 0; j < mLen; j += 1) buf[aLen + j] = mid.data[j];
  for (let k = 0; k < bLen; k += 1) buf[aLen + mLen + k] = b.data[k];
  buf[total] = 0 as u8;
  return StringView.fromBytes(buf, total as isize);
}

export function joinTypeMethodName(cls: StringView, method: StringView): StringView {
  let cLen = cls.len as i32;
  let mLen = method.len as i32;
  let total = cLen + 1 + mLen;
  let buf = alloc((total + 1) as usize) as u8*;
  for (let i = 0; i < cLen; i += 1) buf[i] = cls.data[i];
  buf[cLen] = '_' as u8;
  for (let j = 0; j < mLen; j += 1) buf[cLen + 1 + j] = method.data[j];
  buf[total] = 0 as u8;
  return StringView.fromBytes(buf, total as isize);
}

export function joinWithDoubleUnderscore(a: StringView, b: StringView): StringView {
  return mangleJoin3(a, StringView.fromCString("__" as usize), b);
}

export function joinImplMethodName(traitName: StringView, typeName: StringView, method: StringView): StringView {
  let trLen = traitName.len as i32;
  let tyLen = typeName.len as i32;
  let mLen = method.len as i32;
  let total = trLen + 2 + tyLen + 2 + mLen;
  let buf = alloc((total + 1) as usize) as u8*;
  let pos = 0;
  for (let i = 0; i < trLen; i += 1) {
    buf[pos] = traitName.data[i];
    pos += 1;
  }
  buf[pos] = '_' as u8; pos += 1;
  buf[pos] = '_' as u8; pos += 1;
  for (let j = 0; j < tyLen; j += 1) {
    buf[pos] = typeName.data[j];
    pos += 1;
  }
  buf[pos] = '_' as u8; pos += 1;
  buf[pos] = '_' as u8; pos += 1;
  for (let k = 0; k < mLen; k += 1) {
    buf[pos] = method.data[k];
    pos += 1;
  }
  buf[pos] = 0 as u8;
  return StringView.fromBytes(buf, pos as isize);
}

export function writeDecInto(buf: u8*, pos: i32, val: i32): i32 {
  let p = pos;
  let u: u32 = val as u32;
  if (val < 0) {
    buf[p] = '-' as u8;
    p += 1;
    u = (0 as u32) - (val as u32);
  }
  if (u == (0 as u32)) {
    buf[p] = '0' as u8;
    return p + 1;
  }
  let start = p;
  let v = u;
  while (v > (0 as u32)) {
    let digit = v % (10 as u32);
    buf[p] = ((48 as u32) + digit) as u8;
    p += 1;
    v = v / (10 as u32);
  }
  let lo = start;
  let hi = p - 1;
  while (lo < hi) {
    let tmp = buf[lo];
    buf[lo] = buf[hi];
    buf[hi] = tmp;
    lo += 1;
    hi -= 1;
  }
  return p;
}

export function writeDecimalI32(buf: ByteBuffer, val: i32): void {
  buf.writeDecimalI32(val);
}

export function freshIndexedName(prefix: StringView, idx: i32): StringView {
  let b = new ByteBuffer(prefix.len + 12);
  b.writeView(prefix);
  b.writeDecimalI32(idx);
  return b.toView();
}
