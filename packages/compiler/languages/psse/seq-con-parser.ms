// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC PSS/E .seq (Sequence Impedance) & .con (Contingency) GLR CST Walkers.

import { ScratchPool } from "../../std/alloc/scratch-pool";
import { CstArena, CstNode, cstNodePtr } from "../../dsl/linear-cst";
import {
  CST_R_CON_ACTION,
  CST_R_DATA_ROW,
  CST_R_RECORD_VAL,
  psseGlrLastArena,
  psseParseWithAotGlrFormat,
} from "./generated-glr-table";

export struct PsseContingencyCase {
  nOutages: i32;
  outFromBus: ptr<i32>;
  outToBus: ptr<i32>;
}

function matchWord(src: usize, s: i32, e: i32, lit: ptr<u8>, litLen: i32): bool {
  if (e - s != litLen) return false;
  for (let i: i32 = 0; i < litLen; i += 1) {
    let a: u8 = load<u8>(src + ((s + i) as usize));
    let b: u8 = load<u8>((lit as usize) + (i as usize));
    if (a >= 97 && a <= 122) a -= 32;
    if (b >= 97 && b <= 122) b -= 32;
    if (a != b) return false;
  }
  return true;
}

function parseIntSpan(src: usize, s: i32, e: i32): i32 {
  let v: i32 = 0;
  for (let i: i32 = s; i < e; i += 1) {
    let c: u8 = load<u8>(src + (i as usize));
    if (c >= 48 && c <= 57) v = v * 10 + ((c - 48) as i32);
  }
  return v;
}

function parseF64Span(src: usize, s: i32, e: i32): f64 {
  let p: i32 = s;
  while (p < e && (load<u8>(src + (p as usize)) == 32 || load<u8>(src + (p as usize)) == 9)) p += 1;
  let neg: bool = false;
  if (p < e && load<u8>(src + (p as usize)) == 45) { neg = true; p += 1; }
  else if (p < e && load<u8>(src + (p as usize)) == 43) { p += 1; }
  while (p < e && (load<u8>(src + (p as usize)) == 32 || load<u8>(src + (p as usize)) == 9)) p += 1;
  let val: f64 = 0.0;
  while (p < e) {
    let c: u8 = load<u8>(src + (p as usize));
    if (c >= 48 && c <= 57) { val = val * 10.0 + ((c - 48) as f64); p += 1; }
    else break;
  }
  if (p < e && load<u8>(src + (p as usize)) == 46) {
    p += 1;
    let sc: f64 = 0.1;
    while (p < e) {
      let c: u8 = load<u8>(src + (p as usize));
      if (c >= 48 && c <= 57) { val += ((c - 48) as f64) * sc; sc *= 0.1; p += 1; }
      else break;
    }
  }
  return -val if neg else val;
}

function collectLeafSpans(arenaPtr: usize, nid: i32, tokS: ptr<i32>, tokE: ptr<i32>, cntPtr: ptr<i32>, cap: i32): void {
  if (nid < 0 || cntPtr[0] >= cap) return;
  let n: CstNode = ((cstNodePtr(arenaPtr, nid)) as CstNode);
  if (n.firstChild < 0) {
    let k: i32 = cntPtr[0];
    tokS[k] = n.start;
    tokE[k] = n.end;
    cntPtr[0] = k + 1;
    return;
  }
  let ch: i32 = n.firstChild;
  while (ch >= 0 && cntPtr[0] < cap) {
    collectLeafSpans(arenaPtr, ch, tokS, tokE, cntPtr, cap);
    ch = ((cstNodePtr(arenaPtr, ch)) as CstNode).nextSibling;
  }
}

function walkConCst(
  arenaPtr: usize,
  cSrc: usize,
  nid: i32,
  res: ptr<PsseContingencyCase>,
  maxOut: i32,
  tokS: ptr<i32>,
  tokE: ptr<i32>,
  cntPtr: ptr<i32>
): void {
  if (nid < 0) return;
  let n: CstNode = ((cstNodePtr(arenaPtr, nid)) as CstNode);
  if (n.kind == CST_R_CON_ACTION) {
    cntPtr[0] = 0;
    collectLeafSpans(arenaPtr, nid, tokS, tokE, cntPtr, 32);
    let nt: i32 = cntPtr[0];
    let curFrom: i32 = -1;
    let curTo: i32 = -1;
    for (let i: i32 = 0; i + 2 < nt; i += 1) {
      if (matchWord(cSrc, tokS[i], tokE[i], "FROM" as ptr<u8>, 4) &&
          matchWord(cSrc, tokS[i + 1], tokE[i + 1], "BUS" as ptr<u8>, 3)) {
        curFrom = parseIntSpan(cSrc, tokS[i + 2], tokE[i + 2]);
      } else if (matchWord(cSrc, tokS[i], tokE[i], "TO" as ptr<u8>, 2) &&
                 matchWord(cSrc, tokS[i + 1], tokE[i + 1], "BUS" as ptr<u8>, 3)) {
        curTo = parseIntSpan(cSrc, tokS[i + 2], tokE[i + 2]);
      }
    }
    if (curFrom >= 0 && curTo >= 0 && res.nOutages < maxOut) {
      let idx: i32 = res.nOutages;
      res.outFromBus[idx] = curFrom;
      res.outToBus[idx] = curTo;
      res.nOutages = idx + 1;
    }
    return;
  }
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    walkConCst(arenaPtr, cSrc, ch, res, maxOut, tokS, tokE, cntPtr);
    ch = ((cstNodePtr(arenaPtr, ch)) as CstNode).nextSibling;
  }
}

export function psseParseCon(pool: ptr<ScratchPool>, src: usize, len: i32): ptr<PsseContingencyCase> {
  let maxOut: i32 = 512;
  let res: ptr<PsseContingencyCase> = pool.allocBytes(sizeof(PsseContingencyCase) as i32) as ptr<PsseContingencyCase>;
  res.nOutages = 0;
  res.outFromBus = pool.allocI32(maxOut);
  res.outToBus = pool.allocI32(maxOut);

  let rootId: i32 = psseParseWithAotGlrFormat("con" as ptr<u8> as usize, 3, src, len);
  let arenaPtr: usize = psseGlrLastArena();
  if (rootId < 0 || arenaPtr == 0) return res;
  let arena: CstArena = (arenaPtr as CstArena);

  let tokS: ptr<i32> = pool.allocI32(32);
  let tokE: ptr<i32> = pool.allocI32(32);
  let cntPtr: ptr<i32> = pool.allocI32(1);
  walkConCst(arenaPtr, arena.srcPtr, rootId, res, maxOut, tokS, tokE, cntPtr);
  return res;
}

export struct PsseSeqCase {
  nBranches: i32;
  brFrom: ptr<i32>;
  brTo: ptr<i32>;
  brR0: ptr<f64>;
  brX0: ptr<f64>;
}

function collectDataVals(arenaPtr: usize, nid: i32, tokS: ptr<i32>, tokE: ptr<i32>, cntPtr: ptr<i32>, cap: i32): void {
  if (nid < 0 || cntPtr[0] >= cap) return;
  let n: CstNode = ((cstNodePtr(arenaPtr, nid)) as CstNode);
  if (n.kind == CST_R_RECORD_VAL) {
    let k: i32 = cntPtr[0];
    tokS[k] = n.start;
    tokE[k] = n.end;
    cntPtr[0] = k + 1;
    return;
  }
  let ch: i32 = n.firstChild;
  while (ch >= 0 && cntPtr[0] < cap) {
    collectDataVals(arenaPtr, ch, tokS, tokE, cntPtr, cap);
    ch = ((cstNodePtr(arenaPtr, ch)) as CstNode).nextSibling;
  }
}

function walkSeqCst(
  arenaPtr: usize,
  cSrc: usize,
  nid: i32,
  seq: ptr<PsseSeqCase>,
  maxBr: i32,
  tokS: ptr<i32>,
  tokE: ptr<i32>,
  cntPtr: ptr<i32>
): void {
  if (nid < 0 || seq.nBranches >= maxBr) return;
  let n: CstNode = ((cstNodePtr(arenaPtr, nid)) as CstNode);
  if (n.kind == CST_R_DATA_ROW) {
    cntPtr[0] = 0;
    collectDataVals(arenaPtr, nid, tokS, tokE, cntPtr, 32);
    let nt: i32 = cntPtr[0];
    if (nt >= 2) {
      let fBus: i32 = parseIntSpan(cSrc, tokS[0], tokE[0]);
      let tBus: i32 = parseIntSpan(cSrc, tokS[1], tokE[1]);
      if (fBus > 0 && tBus > 0) {
        let idx: i32 = seq.nBranches;
        seq.brFrom[idx] = fBus;
        seq.brTo[idx] = tBus;
        seq.brR0[idx] = parseF64Span(cSrc, tokS[3], tokE[3]) if nt >= 5 else 0.03;
        seq.brX0[idx] = parseF64Span(cSrc, tokS[4], tokE[4]) if nt >= 5 else 0.30;
        seq.nBranches = idx + 1;
      }
    }
    return;
  }
  let ch: i32 = n.firstChild;
  while (ch >= 0 && seq.nBranches < maxBr) {
    walkSeqCst(arenaPtr, cSrc, ch, seq, maxBr, tokS, tokE, cntPtr);
    ch = ((cstNodePtr(arenaPtr, ch)) as CstNode).nextSibling;
  }
}

export function psseParseSeq(pool: ptr<ScratchPool>, src: usize, len: i32): ptr<PsseSeqCase> {
  let maxBr: i32 = 1024;
  let seq: ptr<PsseSeqCase> = pool.allocBytes(sizeof(PsseSeqCase) as i32) as ptr<PsseSeqCase>;
  seq.nBranches = 0;
  seq.brFrom = pool.allocI32(maxBr);
  seq.brTo = pool.allocI32(maxBr);
  seq.brR0 = pool.allocF64(maxBr);
  seq.brX0 = pool.allocF64(maxBr);

  // Skip first line (`0, 33 / ...` sequence header) past newline so free-text `/ title` doesn't inject false branch rows
  let bodyOff: i32 = 0;
  while (bodyOff < len && load<u8>(src + (bodyOff as usize)) != 10) bodyOff += 1;
  if (bodyOff < len) bodyOff += 1;
  let rootId: i32 = psseParseWithAotGlrFormat("seq" as ptr<u8> as usize, 3, src + (bodyOff as usize), len - bodyOff);
  let arenaPtr: usize = psseGlrLastArena();
  if (rootId < 0 || arenaPtr == 0) return seq;
  let arena: CstArena = (arenaPtr as CstArena);

  let tokS: ptr<i32> = pool.allocI32(32);
  let tokE: ptr<i32> = pool.allocI32(32);
  let cntPtr: ptr<i32> = pool.allocI32(1);
  walkSeqCst(arenaPtr, arena.srcPtr, rootId, seq, maxBr, tokS, tokE, cntPtr);
  return seq;
}
