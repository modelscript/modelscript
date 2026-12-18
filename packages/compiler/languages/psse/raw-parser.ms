// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC PSS/E .raw (v33/v34/v35) GLR CST Walker & PowerFlow Lowerer.

import { ScratchPool } from "../../std/alloc/scratch-pool";
import { MATH_PI } from "../../std/math/elementary";
import { PowerFlowResult, PowerFlowSolver } from "../../std/domain/power/power-systems";
import { powerLowerTablesToPowerFlow, powerSolveAcCase } from "../../domains/power-lowerer";
import { CstArena, CstNode, cstNodePtr } from "../../dsl/linear-cst";
import {
  CST_R_DATA_ROW,
  CST_R_END_MARKER,
  CST_R_RECORD_VAL,
  CST_R_SECTION_SENTINEL,
  psseGlrLastArena,
  psseParseWithAotGlrFormat,
} from "./generated-glr-table";

export struct PsseRawCase {
  sbase: f64;
  nBuses: i32;
  nBranches: i32;
  busIds: ptr<i32>;
  busTypes: ptr<i32>;
  busVm: ptr<f64>;
  busVaRad: ptr<f64>;
  busPMw: ptr<f64>;
  busQMvar: ptr<f64>;
  busGShuntPu: ptr<f64>;
  busBShuntPu: ptr<f64>;
  brFrom: ptr<i32>;
  brTo: ptr<i32>;
  brR: ptr<f64>;
  brX: ptr<f64>;
  brB: ptr<f64>;
  brTap: ptr<f64>;
}

struct RawWalkState {
  c: ptr<PsseRawCase>;
  maxBuses: i32;
  maxBranches: i32;
  section: i32;
  xfmrSubLine: i32;
  xfmrFrom: i32;
  xfmrTo: i32;
  xfmrK: i32;
  xfmrIs3W: bool;
  xfmrCw: i32;
  xfmrCz: i32;
  xfmrStat: i32;
  xfmrR: f64;
  xfmrX: f64;
  xfmrR23: f64;
  xfmrX23: f64;
  xfmrR31: f64;
  xfmrX31: f64;
  xfmrTap1: f64;
  xfmrTap2: f64;
  xfmrTap3: f64;
  tokS: ptr<i32>;
  tokE: ptr<i32>;
  cntPtr: ptr<i32>;
  rowStk: ptr<i32>;
  busHashKeys: ptr<i32>;
  busHashVals: ptr<i32>;
  busHashMask: i32;
  busBaseKv: ptr<f64>;
}

function parseF64Token(src: usize, start: i32, end: i32): f64 {
  let p: i32 = start;
  while (p < end && (load<u8>(src + (p as usize)) == 32 || load<u8>(src + (p as usize)) == 9)) p += 1;
  if (p >= end) return 0.0;
  let neg: bool = false;
  let ch0: u8 = load<u8>(src + (p as usize));
  if (ch0 == 45) { neg = true; p += 1; }
  else if (ch0 == 43) { p += 1; }
  while (p < end && (load<u8>(src + (p as usize)) == 32 || load<u8>(src + (p as usize)) == 9)) p += 1;
  let val: f64 = 0.0;
  while (p < end) {
    let c: u8 = load<u8>(src + (p as usize));
    if (c >= 48 && c <= 57) { val = val * 10.0 + ((c - 48) as f64); p += 1; }
    else break;
  }
  if (p < end && load<u8>(src + (p as usize)) == 46) {
    p += 1;
    let scale: f64 = 0.1;
    while (p < end) {
      let c: u8 = load<u8>(src + (p as usize));
      if (c >= 48 && c <= 57) { val += ((c - 48) as f64) * scale; scale *= 0.1; p += 1; }
      else break;
    }
  }
  return -val if neg else val;
}

function parseI32Token(src: usize, start: i32, end: i32): i32 {
  return parseF64Token(src, start, end) as i32;
}

function isZeroOnlyRow(src: usize, s: i32, e: i32): bool {
  let p: i32 = s;
  while (p < e && (load<u8>(src + (p as usize)) as i32) <= 32) p += 1;
  let q: i32 = e;
  while (q > p && (load<u8>(src + ((q - 1) as usize)) as i32) <= 32) q -= 1;
  return q - p == 1 && load<u8>(src + (p as usize)) == 48;
}

function hashBusId(id: i32, mask: i32): i32 {
  let h: u32 = (id as u32) * (2654435761u32);
  return ((h ^ (h >> 16)) as i32) & mask;
}

function busMapInsert(keys: ptr<i32>, vals: ptr<i32>, mask: i32, id: i32, idx: i32): void {
  let slot: i32 = hashBusId(id, mask);
  while (vals[slot] >= 0) {
    if (keys[slot] == id) { vals[slot] = idx; return; }
    slot = (slot + 1) & mask;
  }
  keys[slot] = id;
  vals[slot] = idx;
}

function busMapFind(keys: ptr<i32>, vals: ptr<i32>, mask: i32, id: i32): i32 {
  let slot: i32 = hashBusId(id, mask);
  while (vals[slot] >= 0) {
    if (keys[slot] == id) return vals[slot];
    slot = (slot + 1) & mask;
  }
  return -1;
}

function normalizeXfmrTapRaw(windv: f64, cw: i32, busBaseKv: f64, nomv: f64): f64 {
  if (cw == 2 && windv > 0.0 && busBaseKv > 0.0) {
    return windv / busBaseKv;
  }
  if (cw == 3 && windv > 0.0 && busBaseKv > 0.0) {
    let nom: f64 = nomv if nomv > 0.0 else busBaseKv;
    return (windv * nom) / busBaseKv;
  }
  return windv if windv > 0.0 else 1.0;
}

function collectRowFields(arenaPtr: usize, rootId: i32, tokS: ptr<i32>, tokE: ptr<i32>, cntPtr: ptr<i32>, rowStk: ptr<i32>): void {
  if (rootId < 0 || cntPtr[0] >= 32) return;
  let sp: i32 = 1;
  rowStk[0] = rootId;
  while (sp > 0 && cntPtr[0] < 32) {
    sp -= 1;
    let nid: i32 = rowStk[sp];
    if (nid < 0) continue;
    let n: CstNode = ((cstNodePtr(arenaPtr, nid)) as CstNode);
    if (n.kind == CST_R_RECORD_VAL) {
      let k: i32 = cntPtr[0];
      tokS[k] = n.start;
      tokE[k] = n.end;
      cntPtr[0] = k + 1;
      continue;
    }
    let chCnt: i32 = 0;
    let ch: i32 = n.firstChild;
    while (ch >= 0) {
      chCnt += 1;
      ch = ((cstNodePtr(arenaPtr, ch)) as CstNode).nextSibling;
    }
    if (chCnt > 0) {
      let avail: i32 = 256 - sp;
      let pushCnt: i32 = chCnt if chCnt < avail else avail;
      if (pushCnt > 0) {
        ch = n.firstChild;
        let idx: i32 = sp + pushCnt - 1;
        for (let m: i32 = 0; m < pushCnt; m += 1) {
          rowStk[idx] = ch;
          idx -= 1;
          ch = ((cstNodePtr(arenaPtr, ch)) as CstNode).nextSibling;
        }
        sp += pushCnt;
      }
    }
  }
}

function handleRawRow(st: ptr<RawWalkState>, cSrc: usize, nt: i32): void {
  let c: ptr<PsseRawCase> = st.c;
  let tokS: ptr<i32> = st.tokS;
  let tokE: ptr<i32> = st.tokE;
  if (st.section > 6 || nt <= 0) return;
  if (st.xfmrSubLine == 0 && nt == 1 && isZeroOnlyRow(cSrc, tokS[0], tokE[0])) {
    st.section += 1;
    return;
  }
  if (st.section == 0 && nt >= 9 && c.nBuses < st.maxBuses) {
    let bi: i32 = c.nBuses;
    let id: i32 = parseI32Token(cSrc, tokS[0], tokE[0]);
    let baseKv: f64 = parseF64Token(cSrc, tokS[2], tokE[2]);
    let ide: i32 = parseI32Token(cSrc, tokS[3], tokE[3]);
    let vm: f64 = parseF64Token(cSrc, tokS[7], tokE[7]);
    let vaDeg: f64 = parseF64Token(cSrc, tokS[8], tokE[8]);
    c.busIds[bi] = id;
    c.busTypes[bi] = 0 if ide == 3 else (1 if ide == 2 else 2);
    c.busVm[bi] = vm if vm > 0.0 else 1.0;
    c.busVaRad[bi] = vaDeg * (MATH_PI / 180.0);
    c.busPMw[bi] = 0.0;
    c.busQMvar[bi] = 0.0;
    c.busGShuntPu[bi] = 0.0;
    c.busBShuntPu[bi] = 0.0;
    st.busBaseKv[bi] = baseKv if baseKv > 0.0 else 0.0;
    busMapInsert(st.busHashKeys, st.busHashVals, st.busHashMask, id, bi);
    c.nBuses = bi + 1;
  } else if (st.section == 1 && nt >= 7) {
    let idx: i32 = busMapFind(st.busHashKeys, st.busHashVals, st.busHashMask, parseI32Token(cSrc, tokS[0], tokE[0]));
    let status: i32 = parseI32Token(cSrc, tokS[2], tokE[2]);
    if (idx >= 0 && status != 0) {
      c.busPMw[idx] -= parseF64Token(cSrc, tokS[5], tokE[5]);
      c.busQMvar[idx] -= parseF64Token(cSrc, tokS[6], tokE[6]);
    }
  } else if (st.section == 2 && nt >= 5) {
    let idx: i32 = busMapFind(st.busHashKeys, st.busHashVals, st.busHashMask, parseI32Token(cSrc, tokS[0], tokE[0]));
    let status: i32 = parseI32Token(cSrc, tokS[2], tokE[2]);
    if (idx >= 0 && status != 0) {
      c.busGShuntPu[idx] += parseF64Token(cSrc, tokS[3], tokE[3]) / c.sbase;
      c.busBShuntPu[idx] += parseF64Token(cSrc, tokS[4], tokE[4]) / c.sbase;
    }
  } else if (st.section == 3 && nt >= 4) {
    let idx: i32 = busMapFind(st.busHashKeys, st.busHashVals, st.busHashMask, parseI32Token(cSrc, tokS[0], tokE[0]));
    let stat: i32 = parseI32Token(cSrc, tokS[14], tokE[14]) if nt >= 15 else 1;
    if (idx >= 0 && stat != 0) {
      c.busPMw[idx] += parseF64Token(cSrc, tokS[2], tokE[2]);
      c.busQMvar[idx] += parseF64Token(cSrc, tokS[3], tokE[3]);
    }
  } else if (st.section == 4 && nt >= 6 && c.nBranches < st.maxBranches) {
    let fIdx: i32 = busMapFind(st.busHashKeys, st.busHashVals, st.busHashMask, parseI32Token(cSrc, tokS[0], tokE[0]));
    let tIdx: i32 = busMapFind(st.busHashKeys, st.busHashVals, st.busHashMask, parseI32Token(cSrc, tokS[1], tokE[1]));
    let stat: i32 = parseI32Token(cSrc, tokS[13], tokE[13]) if nt >= 14 else 1;
    if (fIdx >= 0 && tIdx >= 0 && stat != 0) {
      let ki: i32 = c.nBranches;
      c.brFrom[ki] = fIdx;
      c.brTo[ki] = tIdx;
      c.brR[ki] = parseF64Token(cSrc, tokS[3], tokE[3]);
      c.brX[ki] = parseF64Token(cSrc, tokS[4], tokE[4]);
      c.brB[ki] = parseF64Token(cSrc, tokS[5], tokE[5]);
      c.brTap[ki] = 1.0;
      c.nBranches = ki + 1;
    }
  } else if (st.section == 5 && c.nBranches < st.maxBranches) {
    if (st.xfmrSubLine == 0 && nt >= 3) {
      st.xfmrFrom = busMapFind(st.busHashKeys, st.busHashVals, st.busHashMask, parseI32Token(cSrc, tokS[0], tokE[0]));
      st.xfmrTo = busMapFind(st.busHashKeys, st.busHashVals, st.busHashMask, parseI32Token(cSrc, tokS[1], tokE[1]));
      let kBusRaw: i32 = parseI32Token(cSrc, tokS[2], tokE[2]);
      st.xfmrIs3W = kBusRaw != 0;
      st.xfmrK = busMapFind(st.busHashKeys, st.busHashVals, st.busHashMask, kBusRaw) if st.xfmrIs3W else -1;
      st.xfmrCw = parseI32Token(cSrc, tokS[4], tokE[4]) if nt >= 5 else 1;
      st.xfmrCz = parseI32Token(cSrc, tokS[5], tokE[5]) if nt >= 6 else 1;
      st.xfmrStat = parseI32Token(cSrc, tokS[11], tokE[11]) if nt >= 12 else 1;
      st.xfmrSubLine = 1;
    } else if (st.xfmrSubLine == 1 && nt >= 2) {
      st.xfmrR = parseF64Token(cSrc, tokS[0], tokE[0]);
      st.xfmrX = parseF64Token(cSrc, tokS[1], tokE[1]);
      if (st.xfmrCz == 2 && nt >= 3) {
        let sbase12: f64 = parseF64Token(cSrc, tokS[2], tokE[2]);
        if (sbase12 > 0.0) {
          let sc: f64 = c.sbase / sbase12;
          st.xfmrR *= sc;
          st.xfmrX *= sc;
        }
      }
      if (st.xfmrIs3W && nt >= 7) {
        st.xfmrR23 = parseF64Token(cSrc, tokS[3], tokE[3]);
        st.xfmrX23 = parseF64Token(cSrc, tokS[4], tokE[4]);
        st.xfmrR31 = parseF64Token(cSrc, tokS[6], tokE[6]);
        st.xfmrX31 = parseF64Token(cSrc, tokS[7], tokE[7]) if nt >= 8 else 0.1;
      }
      st.xfmrSubLine = 2;
    } else if (st.xfmrSubLine == 2 && nt >= 1) {
      let w1: f64 = parseF64Token(cSrc, tokS[0], tokE[0]);
      let nom1: f64 = parseF64Token(cSrc, tokS[1], tokE[1]) if nt >= 2 else 0.0;
      let kv1: f64 = st.busBaseKv[st.xfmrFrom] if st.xfmrFrom >= 0 else 0.0;
      st.xfmrTap1 = normalizeXfmrTapRaw(w1, st.xfmrCw, kv1, nom1);
      st.xfmrSubLine = 3;
    } else if (st.xfmrSubLine == 3) {
      let w2: f64 = parseF64Token(cSrc, tokS[0], tokE[0]) if nt >= 1 else 1.0;
      let nom2: f64 = parseF64Token(cSrc, tokS[1], tokE[1]) if nt >= 2 else 0.0;
      let kv2: f64 = st.busBaseKv[st.xfmrTo] if st.xfmrTo >= 0 else 0.0;
      st.xfmrTap2 = normalizeXfmrTapRaw(w2, st.xfmrCw, kv2, nom2);
      if (st.xfmrIs3W) {
        st.xfmrSubLine = 4;
      } else {
        if (st.xfmrStat != 0 && st.xfmrFrom >= 0 && st.xfmrTo >= 0) {
          let ki: i32 = c.nBranches;
          c.brFrom[ki] = st.xfmrFrom;
          c.brTo[ki] = st.xfmrTo;
          c.brR[ki] = st.xfmrR;
          c.brX[ki] = st.xfmrX;
          c.brB[ki] = 0.0;
          c.brTap[ki] = st.xfmrTap1 / st.xfmrTap2;
          c.nBranches = ki + 1;
        }
        st.xfmrSubLine = 0;
      }
    } else if (st.xfmrSubLine == 4) {
      let w3: f64 = parseF64Token(cSrc, tokS[0], tokE[0]) if nt >= 1 else 1.0;
      let nom3: f64 = parseF64Token(cSrc, tokS[1], tokE[1]) if nt >= 2 else 0.0;
      let kv3: f64 = st.busBaseKv[st.xfmrK] if st.xfmrK >= 0 else 0.0;
      st.xfmrTap3 = normalizeXfmrTapRaw(w3, st.xfmrCw, kv3, nom3);
      if (st.xfmrStat != 0 && st.xfmrFrom >= 0 && st.xfmrTo >= 0 && st.xfmrK >= 0 && c.nBuses < st.maxBuses && c.nBranches + 3 <= st.maxBranches) {
        let starIdx: i32 = c.nBuses;
        let starId: i32 = 900000 + starIdx;
        c.busIds[starIdx] = starId;
        c.busTypes[starIdx] = 2;
        c.busVm[starIdx] = 1.0;
        c.busVaRad[starIdx] = 0.0;
        c.busPMw[starIdx] = 0.0;
        c.busQMvar[starIdx] = 0.0;
        c.busGShuntPu[starIdx] = 0.0;
        c.busBShuntPu[starIdx] = 0.0;
        st.busBaseKv[starIdx] = 0.0;
        busMapInsert(st.busHashKeys, st.busHashVals, st.busHashMask, starId, starIdx);
        c.nBuses = starIdx + 1;

        let r1: f64 = 0.5 * (st.xfmrR + st.xfmrR31 - st.xfmrR23);
        let x1: f64 = 0.5 * (st.xfmrX + st.xfmrX31 - st.xfmrX23);
        let r2: f64 = 0.5 * (st.xfmrR + st.xfmrR23 - st.xfmrR31);
        let x2: f64 = 0.5 * (st.xfmrX + st.xfmrX23 - st.xfmrX31);
        let r3: f64 = 0.5 * (st.xfmrR23 + st.xfmrR31 - st.xfmrR);
        let x3: f64 = 0.5 * (st.xfmrX23 + st.xfmrX31 - st.xfmrX);

        let k1: i32 = c.nBranches;
        c.brFrom[k1] = st.xfmrFrom; c.brTo[k1] = starIdx; c.brR[k1] = r1; c.brX[k1] = x1; c.brB[k1] = 0.0; c.brTap[k1] = st.xfmrTap1;
        c.brFrom[k1 + 1] = st.xfmrTo; c.brTo[k1 + 1] = starIdx; c.brR[k1 + 1] = r2; c.brX[k1 + 1] = x2; c.brB[k1 + 1] = 0.0; c.brTap[k1 + 1] = st.xfmrTap2;
        c.brFrom[k1 + 2] = st.xfmrK; c.brTo[k1 + 2] = starIdx; c.brR[k1 + 2] = r3; c.brX[k1 + 2] = x3; c.brB[k1 + 2] = 0.0; c.brTap[k1 + 2] = st.xfmrTap3;
        c.nBranches = k1 + 3;
      }
      st.xfmrSubLine = 0;
    }
  } else if (st.section == 6 && nt >= 10) {
    let idx: i32 = busMapFind(st.busHashKeys, st.busHashVals, st.busHashMask, parseI32Token(cSrc, tokS[0], tokE[0]));
    if (idx >= 0) {
      c.busBShuntPu[idx] += parseF64Token(cSrc, tokS[9], tokE[9]) / c.sbase;
    }
  }
}

function walkRawCst(pool: ptr<ScratchPool>, arenaPtr: usize, cSrc: usize, rootId: i32, st: ptr<RawWalkState>): void {
  if (rootId < 0 || st.section > 6) return;
  let stkCap: i32 = 16384;
  let stk: ptr<i32> = pool.allocI32(stkCap);
  let sp: i32 = 1;
  stk[0] = rootId;

  while (sp > 0 && st.section <= 6) {
    sp -= 1;
    let nid: i32 = stk[sp];
    if (nid < 0) continue;
    let n: CstNode = ((cstNodePtr(arenaPtr, nid)) as CstNode);
    if (n.kind == CST_R_SECTION_SENTINEL) {
      if (st.xfmrSubLine == 0) st.section += 1;
      continue;
    }
    if (n.kind == CST_R_END_MARKER) {
      st.section = 99;
      break;
    }
    if (n.kind == CST_R_DATA_ROW) {
      st.cntPtr[0] = 0;
      collectRowFields(arenaPtr, nid, st.tokS, st.tokE, st.cntPtr, st.rowStk);
      handleRawRow(st, cSrc, st.cntPtr[0]);
      continue;
    }
    let chCnt: i32 = 0;
    let ch: i32 = n.firstChild;
    while (ch >= 0) {
      chCnt += 1;
      ch = ((cstNodePtr(arenaPtr, ch)) as CstNode).nextSibling;
    }
    if (chCnt > 0) {
      while (sp + chCnt > stkCap) {
        let newCap: i32 = stkCap * 2;
        let nStk: ptr<i32> = pool.allocI32(newCap);
        for (let k: i32 = 0; k < sp; k += 1) nStk[k] = stk[k];
        stk = nStk;
        stkCap = newCap;
      }
      ch = n.firstChild;
      let idx: i32 = sp + chCnt - 1;
      while (ch >= 0) {
        stk[idx] = ch;
        idx -= 1;
        ch = ((cstNodePtr(arenaPtr, ch)) as CstNode).nextSibling;
      }
      sp += chCnt;
    }
  }
}

export function psseParseRaw(pool: ptr<ScratchPool>, src: usize, len: i32): ptr<PsseRawCase> {
  let maxBuses: i32 = 16384;
  let maxBranches: i32 = 32768;
  let hashCap: i32 = 65536;
  let c: ptr<PsseRawCase> = pool.allocBytes(sizeof(PsseRawCase) as i32) as ptr<PsseRawCase>;
  c.sbase = 100.0;
  c.nBuses = 0;
  c.nBranches = 0;
  c.busIds = pool.allocI32(maxBuses);
  c.busTypes = pool.allocI32(maxBuses);
  c.busVm = pool.allocF64(maxBuses);
  c.busVaRad = pool.allocF64(maxBuses);
  c.busPMw = pool.allocF64(maxBuses);
  c.busQMvar = pool.allocF64(maxBuses);
  c.busGShuntPu = pool.allocF64(maxBuses);
  c.busBShuntPu = pool.allocF64(maxBuses);
  c.brFrom = pool.allocI32(maxBranches);
  c.brTo = pool.allocI32(maxBranches);
  c.brR = pool.allocF64(maxBranches);
  c.brX = pool.allocF64(maxBranches);
  c.brB = pool.allocF64(maxBranches);
  c.brTap = pool.allocF64(maxBranches);

  let tokS: ptr<i32> = pool.allocI32(32);
  let tokE: ptr<i32> = pool.allocI32(32);
  let cntPtr: ptr<i32> = pool.allocI32(1);
  let rowStk: ptr<i32> = pool.allocI32(256);
  let busHashKeys: ptr<i32> = pool.allocI32(hashCap);
  let busHashVals: ptr<i32> = pool.allocI32(hashCap);
  for (let hi: i32 = 0; hi < hashCap; hi += 1) busHashVals[hi] = -1;
  let busBaseKv: ptr<f64> = pool.allocF64(maxBuses);

  // Line 1: IC, SBASE, REV... (before '/') parsed via GLR `raw` format
  let l1End: i32 = 0;
  let l1Slash: i32 = -1;
  while (l1End < len && load<u8>(src + (l1End as usize)) != 10) {
    if (l1Slash < 0 && load<u8>(src + (l1End as usize)) == 47) l1Slash = l1End;
    l1End += 1;
  }
  let hdrLen: i32 = l1Slash if l1Slash >= 0 else l1End;
  if (hdrLen > 0) {
    let hdrRoot: i32 = psseParseWithAotGlrFormat("raw" as ptr<u8> as usize, 3, src, hdrLen);
    let hArena: usize = psseGlrLastArena();
    if (hdrRoot >= 0 && hArena != 0) {
      let rowNode: i32 = -1;
      // Locate first CST_R_DATA_ROW
      let stack: ptr<i32> = pool.allocI32(64);
      let sp: i32 = 1;
      stack[0] = hdrRoot;
      while (sp > 0) {
        sp -= 1;
        let curId: i32 = stack[sp];
        let cn: CstNode = ((cstNodePtr(hArena, curId)) as CstNode);
        if (cn.kind == CST_R_DATA_ROW) { rowNode = curId; break; }
        let ch: i32 = cn.firstChild;
        while (ch >= 0 && sp < 64) {
          stack[sp] = ch; sp += 1;
          ch = ((cstNodePtr(hArena, ch)) as CstNode).nextSibling;
        }
      }
      if (rowNode >= 0) {
        cntPtr[0] = 0;
        collectRowFields(hArena, rowNode, tokS, tokE, cntPtr, rowStk);
        if (cntPtr[0] >= 2) {
          let sb: f64 = parseF64Token((hArena as CstArena).srcPtr, tokS[1], tokE[1]);
          if (sb > 0.0) c.sbase = sb;
        }
      }
    }
  }

  // Skip lines 2–3 (PSS/E 2-line free-text case titles) and parse body via GLR
  let pos: i32 = l1End + 1;
  for (let t: i32 = 0; t < 2 && pos < len; t += 1) {
    while (pos < len && load<u8>(src + (pos as usize)) != 10) pos += 1;
    if (pos < len) pos += 1;
  }
  if (pos >= len) return c;

  let bodyRoot: i32 = psseParseWithAotGlrFormat("raw" as ptr<u8> as usize, 3, src + (pos as usize), len - pos);
  let arenaPtr: usize = psseGlrLastArena();
  if (bodyRoot < 0 || arenaPtr == 0) return c;
  let arena: CstArena = (arenaPtr as CstArena);

  let st: ptr<RawWalkState> = pool.allocBytes(sizeof(RawWalkState) as i32) as ptr<RawWalkState>;
  st.c = c;
  st.maxBuses = maxBuses;
  st.maxBranches = maxBranches;
  st.section = 0;
  st.xfmrSubLine = 0;
  st.xfmrFrom = -1; st.xfmrTo = -1; st.xfmrK = -1; st.xfmrIs3W = false;
  st.xfmrCw = 1; st.xfmrCz = 1; st.xfmrStat = 1;
  st.xfmrR = 0.0; st.xfmrX = 0.1; st.xfmrR23 = 0.0; st.xfmrX23 = 0.1; st.xfmrR31 = 0.0; st.xfmrX31 = 0.1;
  st.xfmrTap1 = 1.0; st.xfmrTap2 = 1.0; st.xfmrTap3 = 1.0;
  st.tokS = tokS;
  st.tokE = tokE;
  st.cntPtr = cntPtr;
  st.rowStk = rowStk;
  st.busHashKeys = busHashKeys;
  st.busHashVals = busHashVals;
  st.busHashMask = hashCap - 1;
  st.busBaseKv = busBaseKv;

  walkRawCst(pool, arenaPtr, arena.srcPtr, bodyRoot, st);
  return c;
}

export function psseSolveRawCase(pool: ptr<ScratchPool>, raw: ptr<PsseRawCase>): PowerFlowResult {
  let pf: ptr<PowerFlowSolver> = powerLowerTablesToPowerFlow(
    pool,
    raw.nBuses,
    raw.busTypes,
    raw.busVm,
    raw.busVaRad,
    raw.busPMw,
    raw.busQMvar,
    raw.nBranches,
    raw.brFrom,
    raw.brTo,
    raw.brR,
    raw.brX,
    raw.brB,
    raw.brTap,
    raw.sbase
  );
  for (let i: i32 = 0; i < raw.nBuses; i += 1) {
    if (raw.busGShuntPu[i] != 0.0 || raw.busBShuntPu[i] != 0.0) {
      pf.gShuntPu[i] = raw.busGShuntPu[i];
      pf.bShuntPu[i] = raw.busBShuntPu[i];
    }
  }
  pf.buildYbus(pool);
  return powerSolveAcCase(pool, pf, 1.0e-6, 30);
}
