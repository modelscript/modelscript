// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared identifier joining, mangling, and decimal-formatting utilities for compiler passes.
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind } from "./ast";
import { writeCanonicalAstTypeKey } from "./visit";

export function joinName(base: String, suffix: String): String {
  let bLen = base.len as i32;
  let sLen = suffix.len as i32;
  let total = bLen + sLen;
  unsafe { let buf = alloc((total + 1) as usize) as u8*;
  for (let i = 0; i < bLen; i += 1) buf[i] = base.data[i];
  for (let j = 0; j < sLen; j += 1) buf[bLen + j] = suffix.data[j];
  buf[total] = 0 as u8;
  return String.fromBytes(buf, total as isize); }
}

export function mangleJoin3(a: String, mid: String, b: String): String {
  let aLen = a.len as i32;
  let mLen = mid.len as i32;
  let bLen = b.len as i32;
  let total = aLen + mLen + bLen;
  unsafe { let buf = alloc((total + 1) as usize) as u8*;
  for (let i = 0; i < aLen; i += 1) buf[i] = a.data[i];
  for (let j = 0; j < mLen; j += 1) buf[aLen + j] = mid.data[j];
  for (let k = 0; k < bLen; k += 1) buf[aLen + mLen + k] = b.data[k];
  buf[total] = 0 as u8;
  return String.fromBytes(buf, total as isize); }
}

export function joinTypeMethodName(cls: String, method: String): String {
  let cLen = cls.len as i32;
  let mLen = method.len as i32;
  let total = cLen + 1 + mLen;
  unsafe { let buf = alloc((total + 1) as usize) as u8*;
  for (let i = 0; i < cLen; i += 1) buf[i] = cls.data[i];
  buf[cLen] = '_' as u8;
  for (let j = 0; j < mLen; j += 1) buf[cLen + 1 + j] = method.data[j];
  buf[total] = 0 as u8;
  return String.fromBytes(buf, total as isize); }
}

export function joinWithDoubleUnderscore(a: String, b: String): String {
  return mangleJoin3(a, String.fromCString("__" as usize), b);
}

export function joinImplMethodName(traitName: String, typeName: String, method: String): String {
  let trLen = traitName.len as i32;
  let tyLen = typeName.len as i32;
  let mLen = method.len as i32;
  let total = trLen + 2 + tyLen + 2 + mLen;
  unsafe { let buf = alloc((total + 1) as usize) as u8*;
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
  return String.fromBytes(buf, pos as isize); }
}

export function writeDecInto(buf: u8*, pos: i32, val: i32): i32 {
  let p = pos;
  let u: u32 = val as u32;
  if (val < 0) {
    unsafe { buf[p] = '-' as u8; }
    p += 1;
    u = (0 as u32) - (val as u32);
  }
  if (u == (0 as u32)) {
    unsafe { buf[p] = '0' as u8; }
    return p + 1;
  }
  let start = p;
  let v = u;
  while (v > (0 as u32)) {
    let digit = v % (10 as u32);
    unsafe { buf[p] = ((48 as u32) + digit) as u8; }
    p += 1;
    v = v / (10 as u32);
  }
  let lo = start;
  let hi = p - 1;
  while (lo < hi) {
    unsafe { let tmp = buf[lo];
    buf[lo] = buf[hi];
    buf[hi] = tmp; }
    lo += 1;
    hi -= 1;
  }
  return p;
}

export function writeDecimalI32(buf: ByteBuffer, val: i32): void {
  buf.writeDecimalI32(val);
}

export function freshIndexedName(prefix: String, idx: i32): String {
  let b = new ByteBuffer(prefix.len + 12);
  b.writeView(prefix);
  b.writeDecimalI32(idx);
  return b.toView();
}

export function mangleTypeKey(ty: AstNode?): String {
  let b = new ByteBuffer(32);
  writeCanonicalAstTypeKey(b, ty, 0);
  return b.toView();
}

export function joinOverloadName(baseName: String, params: AstNode?, skipReceiver: bool): String {
  let b = new ByteBuffer(baseName.len + 32);
  b.writeView(baseName);
  b.writeString("__ov__" as u8*);
  let p = params;
  if (skipReceiver && p != null) {
    let thisSv = String.fromCString("this" as usize);
    let selfSv = String.fromCString("self" as usize);
    if (p.hasName(thisSv) || p.hasName(selfSv)) {
      p = p.next;
    }
  }
  if (p == null) {
    b.writeByte('0' as u8);
    return b.toView();
  }
  let count = 0;
  while (p != null) {
    if (count > 0) b.writeString("__" as u8*);
    if (p.kind == NodeKind.Param) {
      writeCanonicalAstTypeKey(b, p.typeNode, 0);
    } else {
      writeCanonicalAstTypeKey(b, p, 0);
    }
    count += 1;
    p = p.next;
  }
  return b.toView();
}

export function joinMdispatchName(baseName: String, argTypes: AstNode?): String {
  let b = new ByteBuffer(baseName.len + 40);
  b.writeView(baseName);
  b.writeString("__vdispatch_ov__" as u8*);
  if (argTypes == null) {
    b.writeByte('0' as u8);
    return b.toView();
  }
  let cur: AstNode? = argTypes;
  let count = 0;
  while (cur != null) {
    if (count > 0) b.writeString("__" as u8*);
    writeCanonicalAstTypeKey(b, cur, 0);
    count += 1;
    cur = cur.next;
  }
  return b.toView();
}

export function joinGenericImplMethodName(traitName: String, traitArgs: AstNode?, typeName: String, method: String): String {
  let b = new ByteBuffer(traitName.len + typeName.len + method.len + 32);
  b.writeView(traitName);
  let ta = traitArgs;
  while (ta != null) {
    b.writeString("_" as u8*);
    writeCanonicalAstTypeKey(b, ta, 0);
    ta = ta.next;
  }
  b.writeString("__" as u8*);
  b.writeView(typeName);
  b.writeString("__" as u8*);
  b.writeView(method);
  return b.toView();
}
