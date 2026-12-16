// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC PSS/E .rawx (JSON GLR CST Walker via psse.grammar.ms) & .sav (Binary Codec Schema).

import {
  BC_LE,
  BinaryCodecSchema,
  bcAddArrayF64,
  bcAddArrayI32,
  bcAddBitfieldU32,
  bcAddFixedStr,
  bcAddMagic,
  bcAddU32,
  bcSchemaNew,
} from "../../dsl/binary-codec";
import { CstArena, CstNode, cstNodePtr } from "../../dsl/linear-cst";
import { ScratchPool } from "../../std/alloc/scratch-pool";
import { MATH_PI } from "../../std/math/elementary";
import {
  CST_R_JSON_ARR,
  CST_R_JSON_OBJ,
  CST_R_JSON_PAIR,
  CST_R_JSON_VAL,
  psseGlrLastArena,
  psseParseWithAotGlrFormat,
} from "./generated-glr-table";
import { PsseRawCase } from "./raw-parser";

export struct PsseRawxMeta {
  valid: bool;
  hasNetwork: bool;
  hasBus: bool;
  hasBranch: bool;
}

fn sliceLitEq(p: usize, len: i32, lit: ptr<u8>, litLen: i32): bool {
  if (len != litLen) return false;
  for (let i: i32 = 0; i < len; i += 1) {
    if (load<u8>(p + (i as usize)) != load<u8>((lit as usize) + (i as usize))) return false;
  }
  return true;
}

fn parseF64Span(src: usize, s: i32, e: i32): f64 {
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
  return neg ? -val : val;
}

fn findFirstKind(arenaPtr: usize, nid: i32, targetKind: i32): i32 {
  if (nid < 0) return -1;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nid));
  if (n.kind == targetKind) return nid;
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    let found: i32 = findFirstKind(arenaPtr, ch, targetKind);
    if (found >= 0) return found;
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
  return -1;
}

fn findPairInObj(arenaPtr: usize, cSrc: usize, nid: i32, keyPtr: usize, keyLen: i32): i32 {
  if (nid < 0) return -1;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nid));
  if (n.kind == CST_R_JSON_PAIR) {
    let kNodeId: i32 = n.firstChild;
    if (kNodeId >= 0) {
      let kn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, kNodeId));
      let ks: i32 = kn.start;
      let ke: i32 = kn.end;
      if (ke - ks >= 2 && load<u8>(cSrc + (ks as usize)) == 34) { ks += 1; ke -= 1; }
      if (sliceLitEq(cSrc + (ks as usize), ke - ks, keyPtr as ptr<u8>, keyLen)) {
        return n.lastChild; // CST_R_JSON_VAL
      }
    }
    return -1;
  }
  if (n.kind == CST_R_JSON_ARR) return -1;
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, ch));
    if (cn.kind != CST_R_JSON_OBJ) {
      let r: i32 = findPairInObj(arenaPtr, cSrc, ch, keyPtr, keyLen);
      if (r >= 0) return r;
    }
    ch = cn.nextSibling;
  }
  return -1;
}

fn cstJsonObjGet(arenaPtr: usize, cSrc: usize, objId: i32, keyPtr: usize, keyLen: i32): i32 {
  if (objId < 0) return -1;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, objId));
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    let r: i32 = findPairInObj(arenaPtr, cSrc, ch, keyPtr, keyLen);
    if (r >= 0) return r;
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
  return -1;
}

fn unwrapValInner(arenaPtr: usize, valId: i32, kind: i32): i32 {
  if (valId < 0) return -1;
  let vn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, valId));
  if (vn.kind == kind) return valId;
  if (vn.kind == CST_R_JSON_VAL && vn.firstChild >= 0) {
    let ch: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, vn.firstChild));
    if (ch.kind == kind) return vn.firstChild;
  }
  return -1;
}

fn rawxHashBusId(id: i32, mask: i32): i32 {
  let h: u32 = (id as u32) * (2654435761 as u32);
  return ((h ^ (h >> 16)) as i32) & mask;
}

fn rawxBusMapInsert(keys: ptr<i32>, vals: ptr<i32>, mask: i32, id: i32, idx: i32): void {
  let slot: i32 = rawxHashBusId(id, mask);
  while (vals[slot] >= 0) {
    if (keys[slot] == id) { vals[slot] = idx; return; }
    slot = (slot + 1) & mask;
  }
  keys[slot] = id;
  vals[slot] = idx;
}

fn rawxBusMapFind(keys: ptr<i32>, vals: ptr<i32>, mask: i32, id: i32): i32 {
  let slot: i32 = rawxHashBusId(id, mask);
  while (vals[slot] >= 0) {
    if (keys[slot] == id) return vals[slot];
    slot = (slot + 1) & mask;
  }
  return -1;
}

fn collectArrVals(pool: ptr<ScratchPool>, arenaPtr: usize, rootId: i32, outVals: ptr<i32>, cntPtr: ptr<i32>, maxVals: i32): void {
  if (rootId < 0 || cntPtr[0] >= maxVals) return;
  let stkCap: i32 = 4096;
  let stk: ptr<i32> = pool.allocI32(stkCap);
  let sp: i32 = 1;
  stk[0] = rootId;
  while (sp > 0 && cntPtr[0] < maxVals) {
    sp -= 1;
    let nid: i32 = stk[sp];
    if (nid < 0) continue;
    let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nid));
    if (n.kind == CST_R_JSON_VAL) {
      let k: i32 = cntPtr[0];
      outVals[k] = nid;
      cntPtr[0] = k + 1;
      continue;
    }
    if (n.kind == CST_R_JSON_OBJ) continue;
    let chCnt: i32 = 0;
    let ch: i32 = n.firstChild;
    while (ch >= 0) {
      let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, ch));
      if (cn.kind != CST_R_JSON_ARR) chCnt += 1;
      ch = cn.nextSibling;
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
        let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, ch));
        if (cn.kind != CST_R_JSON_ARR) {
          stk[idx] = ch;
          idx -= 1;
        }
        ch = cn.nextSibling;
      }
      sp += chCnt;
    }
  }
}

fn cstJsonValF64(arenaPtr: usize, cSrc: usize, valId: i32, defVal: f64): f64 {
  if (valId < 0) return defVal;
  let vn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, valId));
  if (vn.end <= vn.start) return defVal;
  let firstCh: u8 = load<u8>(cSrc + (vn.start as usize));
  if (firstCh != 45 && firstCh != 43 && (firstCh < 48 || firstCh > 57)) return defVal;
  return parseF64Span(cSrc, vn.start, vn.end);
}

fn cstJsonValI32(arenaPtr: usize, cSrc: usize, valId: i32, defVal: i32): i32 {
  if (valId < 0) return defVal;
  return cstJsonValF64(arenaPtr, cSrc, valId, defVal as f64) as i32;
}

export fn psseParseRawxMeta(pool: ptr<ScratchPool>, srcPtr: usize, srcLen: i32): ptr<PsseRawxMeta> {
  let res: ptr<PsseRawxMeta> = pool.allocBytes(sizeof(PsseRawxMeta) as i32) as ptr<PsseRawxMeta>;
  res.valid = false;
  res.hasNetwork = false;
  res.hasBus = false;
  res.hasBranch = false;

  let rootId: i32 = psseParseWithAotGlrFormat("rawx" as ptr<u8> as usize, 4, srcPtr, srcLen);
  let arenaPtr: usize = psseGlrLastArena();
  if (rootId < 0 || arenaPtr == 0) return res;
  let arena: CstArena = changetype<CstArena>(arenaPtr);

  let rootObj: i32 = findFirstKind(arenaPtr, rootId, CST_R_JSON_OBJ);
  if (rootObj < 0) return res;
  res.valid = true;
  let netVal: i32 = cstJsonObjGet(arenaPtr, arena.srcPtr, rootObj, "network" as ptr<u8> as usize, 7);
  let netObj: i32 = unwrapValInner(arenaPtr, netVal, CST_R_JSON_OBJ);
  if (netObj >= 0) {
    res.hasNetwork = true;
    res.hasBus = cstJsonObjGet(arenaPtr, arena.srcPtr, netObj, "bus" as ptr<u8> as usize, 3) >= 0;
    res.hasBranch = cstJsonObjGet(arenaPtr, arena.srcPtr, netObj, "acline" as ptr<u8> as usize, 6) >= 0;
  }
  return res;
}

export struct PsseSavHeader {
  valid: bool;
  version: i32;
  byteLen: i32;
}

// Inspect PSS/E .sav binary record header (Fortran unformatted record length + rev marker).
export fn psseInspectSavHeader(pool: ptr<ScratchPool>, bufPtr: usize, bufLen: i32): ptr<PsseSavHeader> {
  let h: ptr<PsseSavHeader> = pool.allocBytes(sizeof(PsseSavHeader) as i32) as ptr<PsseSavHeader>;
  h.valid = false;
  h.version = 0;
  h.byteLen = bufLen;
  if (bufLen >= 16) {
    let recLen: i32 = load<i32>(bufPtr);
    if (recLen > 0 && recLen < bufLen) {
      h.valid = true;
      let rev: i32 = load<i32>(bufPtr + 4);
      h.version = (rev >= 25 && rev <= 36) ? rev : 33;
    }
  }
  return h;
}

// Unpack PSS/E v35 .rawx JSON GLR CST network.{bus, acline} arrays into PsseRawCase.
export fn psseParseRawxToCase(pool: ptr<ScratchPool>, srcPtr: usize, srcLen: i32): ptr<PsseRawCase> {
  let maxBuses: i32 = 16384;
  let maxBranches: i32 = 32768;
  let hashCap: i32 = 65536;
  let hashMask: i32 = hashCap - 1;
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

  let rootId: i32 = psseParseWithAotGlrFormat("rawx" as ptr<u8> as usize, 4, srcPtr, srcLen);
  let arenaPtr: usize = psseGlrLastArena();
  if (rootId < 0 || arenaPtr == 0) return c;
  let arena: CstArena = changetype<CstArena>(arenaPtr);
  let cSrc: usize = arena.srcPtr;

  let rootObj: i32 = findFirstKind(arenaPtr, rootId, CST_R_JSON_OBJ);
  if (rootObj < 0) return c;
  let netVal: i32 = cstJsonObjGet(arenaPtr, cSrc, rootObj, "network" as ptr<u8> as usize, 7);
  let netObj: i32 = unwrapValInner(arenaPtr, netVal, CST_R_JSON_OBJ);
  if (netObj < 0) return c;

  let elemIds: ptr<i32> = pool.allocI32(maxBranches);
  let cntPtr: ptr<i32> = pool.allocI32(1);
  let busHashKeys: ptr<i32> = pool.allocI32(hashCap);
  let busHashVals: ptr<i32> = pool.allocI32(hashCap);
  for (let hi: i32 = 0; hi < hashCap; hi += 1) busHashVals[hi] = -1;

  let busArrVal: i32 = cstJsonObjGet(arenaPtr, cSrc, netObj, "bus" as ptr<u8> as usize, 3);
  let busArr: i32 = unwrapValInner(arenaPtr, busArrVal, CST_R_JSON_ARR);
  if (busArr >= 0) {
    cntPtr[0] = 0;
    let ch: i32 = changetype<CstNode>(cstNodePtr(arenaPtr, busArr)).firstChild;
    while (ch >= 0 && cntPtr[0] < maxBuses) {
      collectArrVals(pool, arenaPtr, ch, elemIds, cntPtr, maxBuses);
      ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
    }
    let nb: i32 = cntPtr[0];
    for (let i: i32 = 0; i < nb && c.nBuses < maxBuses; i += 1) {
      let row: i32 = unwrapValInner(arenaPtr, elemIds[i], CST_R_JSON_OBJ);
      if (row < 0) continue;
      let bi: i32 = c.nBuses;
      let id: i32 = cstJsonValI32(arenaPtr, cSrc, cstJsonObjGet(arenaPtr, cSrc, row, "ibus" as ptr<u8> as usize, 4), i + 1);
      c.busIds[bi] = id;
      rawxBusMapInsert(busHashKeys, busHashVals, hashMask, id, bi);
      let ide: i32 = cstJsonValI32(arenaPtr, cSrc, cstJsonObjGet(arenaPtr, cSrc, row, "ide" as ptr<u8> as usize, 3), 1);
      c.busTypes[bi] = ide == 3 ? 0 : (ide == 2 ? 1 : 2);
      c.busVm[bi] = cstJsonValF64(arenaPtr, cSrc, cstJsonObjGet(arenaPtr, cSrc, row, "vm" as ptr<u8> as usize, 2), 1.0);
      c.busVaRad[bi] = cstJsonValF64(arenaPtr, cSrc, cstJsonObjGet(arenaPtr, cSrc, row, "va" as ptr<u8> as usize, 2), 0.0) * (MATH_PI / 180.0);
      c.busPMw[bi] = cstJsonValF64(arenaPtr, cSrc, cstJsonObjGet(arenaPtr, cSrc, row, "pg" as ptr<u8> as usize, 2), 0.0) - cstJsonValF64(arenaPtr, cSrc, cstJsonObjGet(arenaPtr, cSrc, row, "pl" as ptr<u8> as usize, 2), 0.0);
      c.busQMvar[bi] = cstJsonValF64(arenaPtr, cSrc, cstJsonObjGet(arenaPtr, cSrc, row, "qg" as ptr<u8> as usize, 2), 0.0) - cstJsonValF64(arenaPtr, cSrc, cstJsonObjGet(arenaPtr, cSrc, row, "ql" as ptr<u8> as usize, 2), 0.0);
      c.busGShuntPu[bi] = 0.0;
      c.busBShuntPu[bi] = 0.0;
      c.nBuses = bi + 1;
    }
  }

  let brArrVal: i32 = cstJsonObjGet(arenaPtr, cSrc, netObj, "acline" as ptr<u8> as usize, 6);
  let brArr: i32 = unwrapValInner(arenaPtr, brArrVal, CST_R_JSON_ARR);
  if (brArr >= 0) {
    cntPtr[0] = 0;
    let ch: i32 = changetype<CstNode>(cstNodePtr(arenaPtr, brArr)).firstChild;
    while (ch >= 0 && cntPtr[0] < maxBranches) {
      collectArrVals(pool, arenaPtr, ch, elemIds, cntPtr, maxBranches);
      ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
    }
    let nBr: i32 = cntPtr[0];
    for (let k: i32 = 0; k < nBr && c.nBranches < maxBranches; k += 1) {
      let row: i32 = unwrapValInner(arenaPtr, elemIds[k], CST_R_JSON_OBJ);
      if (row < 0) continue;
      let fId: i32 = cstJsonValI32(arenaPtr, cSrc, cstJsonObjGet(arenaPtr, cSrc, row, "ibus" as ptr<u8> as usize, 4), -1);
      let tId: i32 = cstJsonValI32(arenaPtr, cSrc, cstJsonObjGet(arenaPtr, cSrc, row, "jbus" as ptr<u8> as usize, 4), -1);
      let fIdx: i32 = rawxBusMapFind(busHashKeys, busHashVals, hashMask, fId);
      let tIdx: i32 = rawxBusMapFind(busHashKeys, busHashVals, hashMask, tId);
      if (fIdx >= 0 && tIdx >= 0) {
        let ki: i32 = c.nBranches;
        c.brFrom[ki] = fIdx;
        c.brTo[ki] = tIdx;
        c.brR[ki] = cstJsonValF64(arenaPtr, cSrc, cstJsonObjGet(arenaPtr, cSrc, row, "rpu" as ptr<u8> as usize, 3), 0.01);
        c.brX[ki] = cstJsonValF64(arenaPtr, cSrc, cstJsonObjGet(arenaPtr, cSrc, row, "xpu" as ptr<u8> as usize, 3), 0.1);
        c.brB[ki] = cstJsonValF64(arenaPtr, cSrc, cstJsonObjGet(arenaPtr, cSrc, row, "bpu" as ptr<u8> as usize, 3), 0.0);
        c.brTap[ki] = 1.0;
        c.nBranches = ki + 1;
      }
    }
  }
  return c;
}

// Declarative Binary-to-SoA schema matching legacy PSS/E .sav binary snapshot layout.
export fn psseSavCodecSchema(pool: ptr<ScratchPool>): ptr<BinaryCodecSchema> {
  let s: ptr<BinaryCodecSchema> = bcSchemaNew(pool, 8, BC_LE);
  bcAddMagic(s, "PSSE" as ptr<u8> as usize, 4); // 0: magic
  bcAddU32(s);                                   // 1: version (e.g. 35)
  bcAddBitfieldU32(s, 0, 255);                   // 2: flags bitfield
  bcAddFixedStr(s, 16);                          // 3: caseTitle (16B)
  let nbIdx: i32 = bcAddU32(s);                  // 4: nBuses
  bcAddArrayI32(s, nbIdx);                       // 5: busIds[nBuses]
  bcAddArrayF64(s, nbIdx);                       // 6: busVm[nBuses]
  return s;
}
