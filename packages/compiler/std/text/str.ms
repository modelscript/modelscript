// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Linear-Memory String, Slice, & Formatting Utilities.
import { stdAlloc } from "../alloc/arena";

export function strLen(p: usize): i32 {
  if (p == 0) return 0;
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != 0) n += 1;
  return n;
}

function toLowerAscii(b: i32): i32 {
  if (b >= 65 && b <= 90) return b + 32;
  return b;
}

export function strEq(a: usize, aLen: i32, b: usize, bLen: i32): bool {
  if (aLen != bLen) return false;
  if (aLen <= 0) return true;
  if (a == 0 || b == 0) return false;
  for (let i: i32 = 0; i < aLen; i++) {
    if (load<u8>(a + (i as usize)) != load<u8>(b + (i as usize))) return false;
  }
  return true;
}

export function strEqIgnoreCase(a: usize, aLen: i32, b: usize, bLen: i32): bool {
  if (aLen != bLen) return false;
  if (aLen <= 0) return true;
  if (a == 0 || b == 0) return false;
  for (let i: i32 = 0; i < aLen; i++) {
    let ca: i32 = toLowerAscii(load<u8>(a + (i as usize)) as i32);
    let cb: i32 = toLowerAscii(load<u8>(b + (i as usize)) as i32);
    if (ca != cb) return false;
  }
  return true;
}

export function strStartsWith(s: usize, sLen: i32, pfx: usize, pfxLen: i32): bool {
  if (pfxLen <= 0) return true;
  if (pfxLen > sLen || s == 0 || pfx == 0) return false;
  for (let i: i32 = 0; i < pfxLen; i++) {
    if (load<u8>(s + (i as usize)) != load<u8>(pfx + (i as usize))) return false;
  }
  return true;
}

export function strEndsWith(s: usize, sLen: i32, sfx: usize, sfxLen: i32): bool {
  if (sfxLen <= 0) return true;
  if (sfxLen > sLen || s == 0 || sfx == 0) return false;
  let off: i32 = sLen - sfxLen;
  for (let i: i32 = 0; i < sfxLen; i++) {
    if (load<u8>(s + ((off + i) as usize)) != load<u8>(sfx + (i as usize))) return false;
  }
  return true;
}

export function strIndexOf(s: usize, sLen: i32, needle: usize, nLen: i32): i32 {
  if (nLen <= 0) return 0;
  if (nLen > sLen || s == 0 || needle == 0) return -1;
  let lim: i32 = sLen - nLen;
  for (let i: i32 = 0; i <= lim; i++) {
    let ok: bool = true;
    for (let j: i32 = 0; j < nLen; j++) {
      if (load<u8>(s + ((i + j) as usize)) != load<u8>(needle + (j as usize))) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

export function strHash(p: usize, len: i32): i32 {
  let h: i32 = -2128831035; // FNV-1a 32-bit offset basis
  for (let i: i32 = 0; i < len; i++) {
    h = (h ^ (load<u8>(p + (i as usize)) as i32)) * 16777619;
  }
  return h;
}

export function strCopy(p: usize, len: i32): usize {
  let n: i32 = len > 0 ? len : 0;
  let dst: usize = stdAlloc(n + 1);
  if (p != 0 && n > 0) {
    for (let i: i32 = 0; i < n; i++) {
      store<u8>(dst + (i as usize), load<u8>(p + (i as usize)));
    }
  }
  store<u8>(dst + (n as usize), 0);
  return dst;
}

export function strConcat(a: usize, aLen: i32, b: usize, bLen: i32): usize {
  let la: i32 = aLen > 0 ? aLen : 0;
  let lb: i32 = bLen > 0 ? bLen : 0;
  let dst: usize = stdAlloc(la + lb + 1);
  if (a != 0) {
    for (let i: i32 = 0; i < la; i++) {
      store<u8>(dst + (i as usize), load<u8>(a + (i as usize)));
    }
  }
  if (b != 0) {
    for (let i: i32 = 0; i < lb; i++) {
      store<u8>(dst + ((la + i) as usize), load<u8>(b + (i as usize)));
    }
  }
  store<u8>(dst + ((la + lb) as usize), 0);
  return dst;
}

function isSpaceByte(b: i32): bool {
  return b == 32 || b == 9 || b == 10 || b == 13;
}

export function strTrimStart(p: usize, len: i32): i32 {
  if (p == 0 || len <= 0) return 0;
  let i: i32 = 0;
  while (i < len && isSpaceByte(load<u8>(p + (i as usize)) as i32)) i += 1;
  return i;
}

export function strTrimEnd(p: usize, len: i32): i32 {
  if (p == 0 || len <= 0) return 0;
  let e: i32 = len;
  while (e > 0 && isSpaceByte(load<u8>(p + ((e - 1) as usize)) as i32)) e -= 1;
  return e;
}

export function strParseI32(p: usize, len: i32): i32 {
  if (p == 0 || len <= 0) return 0;
  let i: i32 = strTrimStart(p, len);
  if (i >= len) return 0;
  let neg: bool = false;
  let c0: i32 = load<u8>(p + (i as usize)) as i32;
  if (c0 == 45) {
    neg = true;
    i += 1;
  } else if (c0 == 43) {
    i += 1;
  }
  let acc: i32 = 0;
  while (i < len) {
    let ch: i32 = load<u8>(p + (i as usize)) as i32;
    if (ch < 48 || ch > 57) break;
    acc = acc * 10 + (ch - 48);
    i += 1;
  }
  return neg ? -acc : acc;
}

export function strFmtI32(val: i32, outPtr: usize): i32 {
  if (outPtr == 0) return 0;
  if (val == 0) {
    store<u8>(outPtr, 48);
    return 1;
  }
  let tmp: usize = stdAlloc(16);
  let n: i32 = 0;
  let v: i64 = val as i64;
  let neg: bool = v < 0;
  if (neg) v = -v;
  while (v > 0) {
    let d: i32 = (v % 10) as i32;
    store<u8>(tmp + (n as usize), (48 + d) as u8);
    n += 1;
    v = v / 10;
  }
  let pos: i32 = 0;
  if (neg) {
    store<u8>(outPtr, 45);
    pos = 1;
  }
  for (let i: i32 = n - 1; i >= 0; i--) {
    store<u8>(outPtr + (pos as usize), load<u8>(tmp + (i as usize)));
    pos += 1;
  }
  return pos;
}

export struct StrBuf {
  data: usize;
  len: i32;
  cap: i32;
}

export function strBufNew(cap: i32): usize {
  let c: i32 = cap > 16 ? cap : 64;
  let bp: usize = stdAlloc(sizeof(StrBuf));
  let b: StrBuf = changetype<StrBuf>(bp);
  b.data = stdAlloc(c);
  b.len = 0;
  b.cap = c;
  return bp;
}

function strBufEnsure(b: StrBuf, extra: i32): void {
  let need: i32 = b.len + extra;
  if (need <= b.cap) return;
  let nc: i32 = b.cap * 2;
  while (nc < need) nc = nc * 2;
  let nb: usize = stdAlloc(nc);
  for (let i: i32 = 0; i < b.len; i++) {
    store<u8>(nb + (i as usize), load<u8>(b.data + (i as usize)));
  }
  b.data = nb;
  b.cap = nc;
}

export function strBufPushByte(bp: usize, byteVal: i32): void {
  if (bp == 0) return;
  let b: StrBuf = changetype<StrBuf>(bp);
  strBufEnsure(b, 1);
  store<u8>(b.data + (b.len as usize), (byteVal & 255) as u8);
  b.len += 1;
}

export function strBufPushBytes(bp: usize, src: usize, len: i32): void {
  if (bp == 0 || src == 0 || len <= 0) return;
  let b: StrBuf = changetype<StrBuf>(bp);
  strBufEnsure(b, len);
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(b.data + ((b.len + i) as usize), load<u8>(src + (i as usize)));
  }
  b.len += len;
}

export function strBufPushCstr(bp: usize, cstr: usize): void {
  if (bp == 0 || cstr == 0) return;
  strBufPushBytes(bp, cstr, strLen(cstr));
}

export function strBufPushI32(bp: usize, v: i32): void {
  if (bp == 0) return;
  let b: StrBuf = changetype<StrBuf>(bp);
  strBufEnsure(b, 16);
  let written: i32 = strFmtI32(v, b.data + (b.len as usize));
  b.len += written;
}

export function strBufPtr(bp: usize): usize {
  return bp == 0 ? 0 : changetype<StrBuf>(bp).data;
}

export function strBufLen(bp: usize): i32 {
  return bp == 0 ? 0 : changetype<StrBuf>(bp).len;
}

export function strBufReset(bp: usize): void {
  if (bp == 0) return;
  changetype<StrBuf>(bp).len = 0;
}
