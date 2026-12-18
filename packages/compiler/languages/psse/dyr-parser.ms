// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC PSS/E .dyr GLR CST Walker (62 Canonical Models via DyrModelBank + Legacy Typed Arrays).

import { ScratchPool } from "../../std/alloc/scratch-pool";
import { Esst1aState, GenrouState, Pss2aState, Regca1State, Tgov1State } from "../../std/domain/power/power-systems";
import {
  DyrModelBank,
  DyrModelKind,
  dyrBankAddRecord,
  dyrModelBankNew,
  dyrResolveModelKind,
} from "../../std/domain/power/models/registry";
import { CstArena, CstNode, cstNodePtr } from "../../dsl/linear-cst";
import {
  CST_R_DYR_RECORD,
  CST_R_RECORD_VAL,
  psseGlrLastArena,
  psseParseWithAotGlrFormat,
} from "./generated-glr-table";

export struct PsseDyrCase {
  nGenrou: i32;
  nEsst1a: i32;
  nTgov1: i32;
  nPss2a: i32;
  nRegca1: i32;
  genrous: ptr<GenrouState>;
  esst1as: ptr<Esst1aState>;
  tgov1s: ptr<Tgov1State>;
  pss2as: ptr<Pss2aState>;
  regca1s: ptr<Regca1State>;
  bank: ptr<DyrModelBank>;
  nTotalModels: i32;
}

function matchModelName(src: usize, s: i32, e: i32, lit: ptr<u8>, litLen: i32): bool {
  let p: i32 = s;
  while (p < e) {
    let ch: u8 = load<u8>(src + (p as usize));
    if (ch == 39 || ch == 34 || ch == 32 || ch == 9) p += 1;
    else break;
  }
  let end: i32 = e;
  while (end > p) {
    let ch: u8 = load<u8>(src + ((end - 1) as usize));
    if (ch == 39 || ch == 34 || ch == 32 || ch == 9) end -= 1;
    else break;
  }
  if (end - p != litLen) return false;
  for (let i: i32 = 0; i < litLen; i += 1) {
    let a: u8 = load<u8>(src + ((p + i) as usize));
    let b: u8 = load<u8>((lit as usize) + (i as usize));
    if (a >= 97 && a <= 122) a -= 32;
    if (b >= 97 && b <= 122) b -= 32;
    if (a != b) return false;
  }
  return true;
}

function spanLooksFloat(src: usize, s: i32, e: i32): bool {
  for (let i: i32 = s; i < e; i += 1) {
    let c: u8 = load<u8>(src + (i as usize));
    if (c == 39 || c == 34) return false;
    if (c == 46) return true;
  }
  return false;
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
  if (p < e) {
    let ec: u8 = load<u8>(src + (p as usize));
    if (ec == 101 || ec == 69 || ec == 100 || ec == 68) {
      p += 1;
      let expNeg: bool = false;
      if (p < e && load<u8>(src + (p as usize)) == 45) { expNeg = true; p += 1; }
      else if (p < e && load<u8>(src + (p as usize)) == 43) { p += 1; }
      let expVal: i32 = 0;
      while (p < e) {
        let c: u8 = load<u8>(src + (p as usize));
        if (c >= 48 && c <= 57) { expVal = expVal * 10 + ((c - 48) as i32); p += 1; }
        else break;
      }
      if (expVal > 300) expVal = 300;
      while (expVal > 0) {
        if (expNeg) val *= 0.1;
        else val *= 10.0;
        expVal -= 1;
      }
    }
  }
  return -val if neg else val;
}

function collectRecordVals(arenaPtr: usize, nid: i32, tokS: ptr<i32>, tokE: ptr<i32>, cntPtr: ptr<i32>): void {
  if (nid < 0 || cntPtr[0] >= 64) return;
  let n: CstNode = ((cstNodePtr(arenaPtr, nid)) as CstNode);
  if (n.kind == CST_R_RECORD_VAL) {
    let k: i32 = cntPtr[0];
    tokS[k] = n.start;
    tokE[k] = n.end;
    cntPtr[0] = k + 1;
    return;
  }
  let ch: i32 = n.firstChild;
  while (ch >= 0 && cntPtr[0] < 64) {
    collectRecordVals(arenaPtr, ch, tokS, tokE, cntPtr);
    ch = ((cstNodePtr(arenaPtr, ch)) as CstNode).nextSibling;
  }
}

function walkDyrCst(
  arenaPtr: usize,
  cSrc: usize,
  nid: i32,
  d: ptr<PsseDyrCase>,
  maxMods: i32,
  tokS: ptr<i32>,
  tokE: ptr<i32>,
  cntPtr: ptr<i32>,
  pBuf: ptr<f64>
): void {
  if (nid < 0) return;
  let n: CstNode = ((cstNodePtr(arenaPtr, nid)) as CstNode);
  if (n.kind == CST_R_DYR_RECORD) {
    let busNode: i32 = n.firstChild;
    let modNode: i32 = ((cstNodePtr(arenaPtr, busNode)) as CstNode).nextSibling if busNode >= 0 else -1;
    let restNode: i32 = ((cstNodePtr(arenaPtr, modNode)) as CstNode).nextSibling if modNode >= 0 else -1;
    if (busNode >= 0 && modNode >= 0) {
      let bn: CstNode = ((cstNodePtr(arenaPtr, busNode)) as CstNode);
      let mn: CstNode = ((cstNodePtr(arenaPtr, modNode)) as CstNode);
      tokS[0] = bn.start; tokE[0] = bn.end;
      tokS[1] = mn.start; tokE[1] = mn.end;
      cntPtr[0] = 2;
      if (restNode >= 0) collectRecordVals(arenaPtr, restNode, tokS, tokE, cntPtr);
      let nt: i32 = cntPtr[0];
      if (nt >= 2) {
        let busNum: i32 = parseF64Span(cSrc, tokS[0], tokE[0]) as i32;
        let kind: i32 = dyrResolveModelKind(cSrc + (tokS[1] as usize), tokE[1] - tokS[1]);
        if (kind > 0) {
          let paramStart: i32 = 3;
          if (nt <= 2) {
            paramStart = 2;
          } else if (kind == (DyrModelKind.BUSFRQ as i32) || spanLooksFloat(cSrc, tokS[2], tokE[2])) {
            paramStart = 2;
          }
          let pCount: i32 = nt - paramStart;
          if (pCount < 0) pCount = 0;
          if (pCount > 60) pCount = 60;
          for (let pi: i32 = 0; pi < pCount; pi += 1) {
            let ti: i32 = paramStart + pi;
            pBuf[pi] = parseF64Span(cSrc, tokS[ti], tokE[ti]);
          }
          dyrBankAddRecord(d.bank, busNum, kind, pCount, pBuf);
          d.nTotalModels = d.bank.count;
        }
      }
      if (nt >= 4) {
        if (matchModelName(cSrc, tokS[1], tokE[1], "GENROU" as ptr<u8>, 6) && d.nGenrou < maxMods) {
          let g: ptr<GenrouState> = ((d.genrous as usize) + ((d.nGenrou * (sizeof(GenrouState) as i32)) as usize)) as ptr<GenrouState>;
          g.td0p = parseF64Span(cSrc, tokS[3], tokE[3]) if nt > 3 else 5.0;
          g.tq0p = parseF64Span(cSrc, tokS[5], tokE[5]) if nt > 5 else 0.5;
          g.hSec = parseF64Span(cSrc, tokS[7], tokE[7]) if nt > 7 else 3.5;
          g.dPu = parseF64Span(cSrc, tokS[8], tokE[8]) if nt > 8 else 1.0;
          g.xd = parseF64Span(cSrc, tokS[9], tokE[9]) if nt > 9 else 1.8;
          g.xq = parseF64Span(cSrc, tokS[10], tokE[10]) if nt > 10 else 1.7;
          g.xdp = parseF64Span(cSrc, tokS[11], tokE[11]) if nt > 11 else 0.3;
          g.xqp = parseF64Span(cSrc, tokS[12], tokE[12]) if nt > 12 else 0.5;
          g.xdpp = parseF64Span(cSrc, tokS[13], tokE[13]) if nt > 13 else 0.2;
          g.delta = 0.0; g.omegaPu = 1.0; g.eqp = 1.0; g.edp = 0.0; g.pePu = 0.0;
          d.nGenrou += 1;
        } else if (matchModelName(cSrc, tokS[1], tokE[1], "ESST1A" as ptr<u8>, 6) && d.nEsst1a < maxMods) {
          let e: ptr<Esst1aState> = ((d.esst1as as usize) + ((d.nEsst1a * (sizeof(Esst1aState) as i32)) as usize)) as ptr<Esst1aState>;
          e.ka = parseF64Span(cSrc, tokS[7], tokE[7]) if nt > 7 else 200.0;
          e.ta = parseF64Span(cSrc, tokS[8], tokE[8]) if nt > 8 else 0.02;
          e.vrMax = 5.0; e.vrMin = -5.0; e.vRef = 1.0; e.efd = 1.0;
          d.nEsst1a += 1;
        } else if (matchModelName(cSrc, tokS[1], tokE[1], "TGOV1" as ptr<u8>, 5) && d.nTgov1 < maxMods) {
          let g2: ptr<Tgov1State> = ((d.tgov1s as usize) + ((d.nTgov1 * (sizeof(Tgov1State) as i32)) as usize)) as ptr<Tgov1State>;
          g2.rDroop = parseF64Span(cSrc, tokS[3], tokE[3]) if nt > 3 else 0.05;
          g2.t1 = parseF64Span(cSrc, tokS[4], tokE[4]) if nt > 4 else 0.5;
          g2.vMax = parseF64Span(cSrc, tokS[5], tokE[5]) if nt > 5 else 1.2;
          g2.vMin = parseF64Span(cSrc, tokS[6], tokE[6]) if nt > 6 else 0.0;
          g2.t2 = parseF64Span(cSrc, tokS[7], tokE[7]) if nt > 7 else 1.0;
          g2.t3 = parseF64Span(cSrc, tokS[8], tokE[8]) if nt > 8 else 2.0;
          g2.pRef = 0.8; g2.valve = 0.8; g2.pm = 0.8;
          d.nTgov1 += 1;
        } else if (matchModelName(cSrc, tokS[1], tokE[1], "PSS2A" as ptr<u8>, 5) && d.nPss2a < maxMods) {
          let p2: ptr<Pss2aState> = ((d.pss2as as usize) + ((d.nPss2a * (sizeof(Pss2aState) as i32)) as usize)) as ptr<Pss2aState>;
          p2.tw1 = parseF64Span(cSrc, tokS[5], tokE[5]) if nt > 5 else 5.0;
          p2.ks1 = parseF64Span(cSrc, tokS[11], tokE[11]) if nt > 11 else 10.0;
          p2.t1 = parseF64Span(cSrc, tokS[13], tokE[13]) if nt > 13 else 0.2;
          p2.t2 = parseF64Span(cSrc, tokS[14], tokE[14]) if nt > 14 else 0.05;
          p2.vsMax = 0.1; p2.vsMin = -0.1; p2.washout = 0.0; p2.leadLag = 0.0; p2.vStab = 0.0;
          d.nPss2a += 1;
        } else if (matchModelName(cSrc, tokS[1], tokE[1], "REGCA1" as ptr<u8>, 6) && d.nRegca1 < maxMods) {
          let r1: ptr<Regca1State> = ((d.regca1s as usize) + ((d.nRegca1 * (sizeof(Regca1State) as i32)) as usize)) as ptr<Regca1State>;
          r1.tg = parseF64Span(cSrc, tokS[4], tokE[4]) if nt > 4 else 0.02;
          r1.iqrmax = parseF64Span(cSrc, tokS[6], tokE[6]) if nt > 6 else 10.0;
          r1.iqrmin = parseF64Span(cSrc, tokS[7], tokE[7]) if nt > 7 else -10.0;
          r1.ipCmd = 0.8; r1.iqCmd = 0.0; r1.ipOut = 0.8; r1.iqOut = 0.0;
          d.nRegca1 += 1;
        }
      }
    }
    return;
  }
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    walkDyrCst(arenaPtr, cSrc, ch, d, maxMods, tokS, tokE, cntPtr, pBuf);
    ch = ((cstNodePtr(arenaPtr, ch)) as CstNode).nextSibling;
  }
}

export function psseParseDyr(pool: ptr<ScratchPool>, src: usize, len: i32): ptr<PsseDyrCase> {
  let maxMods: i32 = 256;
  let d: ptr<PsseDyrCase> = pool.allocBytes(sizeof(PsseDyrCase) as i32) as ptr<PsseDyrCase>;
  d.nGenrou = 0;
  d.nEsst1a = 0;
  d.nTgov1 = 0;
  d.nPss2a = 0;
  d.nRegca1 = 0;
  d.genrous = pool.allocBytes(maxMods * (sizeof(GenrouState) as i32)) as ptr<GenrouState>;
  d.esst1as = pool.allocBytes(maxMods * (sizeof(Esst1aState) as i32)) as ptr<Esst1aState>;
  d.tgov1s = pool.allocBytes(maxMods * (sizeof(Tgov1State) as i32)) as ptr<Tgov1State>;
  d.pss2as = pool.allocBytes(maxMods * (sizeof(Pss2aState) as i32)) as ptr<Pss2aState>;
  d.regca1s = pool.allocBytes(maxMods * (sizeof(Regca1State) as i32)) as ptr<Regca1State>;
  d.bank = dyrModelBankNew(pool, maxMods);
  d.nTotalModels = 0;

  let rootId: i32 = psseParseWithAotGlrFormat("dyr" as ptr<u8> as usize, 3, src, len);
  let arenaPtr: usize = psseGlrLastArena();
  if (rootId < 0 || arenaPtr == 0) return d;
  let arena: CstArena = (arenaPtr as CstArena);

  let tokS: ptr<i32> = pool.allocI32(64);
  let tokE: ptr<i32> = pool.allocI32(64);
  let cntPtr: ptr<i32> = pool.allocI32(1);
  let pBuf: ptr<f64> = pool.allocF64(64);
  walkDyrCst(arenaPtr, arena.srcPtr, rootId, d, maxMods, tokS, tokE, cntPtr, pBuf);
  return d;
}
