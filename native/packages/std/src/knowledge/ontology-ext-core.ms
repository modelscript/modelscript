// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared core helpers for extended ontology modules (BFO/SHACL, SWRL, Policy, Temporal).
// Stage-0 compatible (no generics, class records, strictly unsafe-audited).
import { StdBuf, stdBufByte, stdBufI32 } from "./support";
import { OntologyModel, ontoIntern } from "./ontology";

export newtype BfoTermId = i32;
export newtype SwrlTermId = i32;
export newtype PolicyId = i32;
export newtype SnapshotId = i32;
export newtype DossierAxiomId = i32;

export function extStrLen(s: u8*): i32 {
  unsafe {
    if ((s as usize) == 0) return 0;
    let n: i32 = 0;
    while (s[n] != 0u8) n += 1;
    return n;
  }
}

export function extBytesEq(a: usize, aLen: i32, b: usize, bLen: i32): bool {
  if (aLen != bLen) return false;
  if (aLen <= 0) return true;
  if (a == 0 || b == 0) return false;
  unsafe {
    let ap = a as u8*;
    let bp = b as u8*;
    for (let i: i32 = 0; i < aLen; i += 1) {
      if (ap[i] != bp[i]) return false;
    }
  }
  return true;
}

export function extStartsWith(sPtr: usize, sLen: i32, pfxPtr: usize, pfxLen: i32): bool {
  if (sLen < pfxLen || sPtr == 0 || pfxPtr == 0) return false;
  unsafe {
    let sp = sPtr as u8*;
    let pp = pfxPtr as u8*;
    for (let i: i32 = 0; i < pfxLen; i += 1) {
      if (sp[i] != pp[i]) return false;
    }
  }
  return true;
}

export function extHash1(a: i32): i32 {
  return (a * 73856093) & 0x7fffffff;
}

export function extHash2(a: i32, b: i32): i32 {
  return ((a * 73856093) ^ (b * 19349663)) & 0x7fffffff;
}

export function extHash3(a: i32, b: i32, c: i32): i32 {
  return ((a * 73856093) ^ (b * 19349663) ^ (c * 83492791)) & 0x7fffffff;
}

export function extNextPow2(v: i32): i32 {
  let p: i32 = 64;
  while (p < v && p < 1048576) p = p * 2;
  return p;
}

export function internLit(onto: OntologyModel, s: u8*): i32 {
  unsafe {
    return ontoIntern(onto as usize, s as usize, extStrLen(s));
  }
}

export function bufWriteF64(bPtr: usize, val: f64): void {
  unsafe {
    let b = bPtr as StdBuf;
    let v: f64 = val;
    if (v < 0.0) {
      stdBufByte(b, 45);
      v = -v;
    }
    let scaled: i64 = (v * 10000.0 + 0.5) as i64;
    let ip: i64 = scaled / 10000;
    let fp: i64 = scaled % 10000;
    stdBufI32(b, ip as i32);
    if (fp > 0) {
      stdBufByte(b, 46);
      if (fp < 1000) stdBufByte(b, 48);
      if (fp < 100) stdBufByte(b, 48);
      if (fp < 10) stdBufByte(b, 48);
      stdBufI32(b, fp as i32);
    }
  }
}
