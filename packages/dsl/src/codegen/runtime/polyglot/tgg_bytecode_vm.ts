// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */

/**
 * @fileoverview Bytecode VM for Declarative Triple Graph Grammar (TGG) Rules
 *
 * Interprets compact `MTGB` TGG rule bytecode loaded from `.tables.bin` inside
 * `modelscript-core.wasm` without per-language AssemblyScript compilation.
 */

import { getNodeFirstChild, getNodeNextSibling, getNodeType } from "../arena";
import { stringPool_concatRawIds, stringPool_internUtf8, stringPool_stripPrefixId } from "../core/string_pool";
import { graph } from "../graph";
import { CORR_FLAG_SYNCED, CorrespondenceIndex } from "../indexing/correspondence";
import { PolyglotArena } from "./polyglot_arena";
import { tgg_reconcile_physics_simplex, tgg_reconcile_scalar } from "./tgg_reconciler";

const TGG_MAGIC: u32 = 0x4247544d; // "MTGB"
const RULE_REC_BYTES: usize = 72;
const OP_BYTES: usize = 24;
const HEADER_BYTES: usize = 24;

const OP_GUARD_SRC_U32: u32 = 1;
const OP_GUARD_SRC_F64: u32 = 2;
const OP_GUARD_TGT_U32: u32 = 3;
const OP_GUARD_TGT_F64: u32 = 4;
const OP_NAC_SRC_CHILD: u32 = 5;
const OP_COPY_BIND_U32: u32 = 6;
const OP_COPY_BIND_F64: u32 = 7;
const OP_SET_SRC_CONST_U32: u32 = 8;
const OP_SET_SRC_CONST_F64: u32 = 9;
const OP_SET_TGT_CONST_U32: u32 = 10;
const OP_SET_TGT_CONST_F64: u32 = 11;
const OP_EQ_U32: u32 = 12;
const OP_EQ_F64: u32 = 13;
const OP_DEFAULT_TGT_U32: u32 = 14;
const OP_DEFAULT_TGT_F64: u32 = 15;
const OP_TYPE_MAP_ENTRY: u32 = 16;
const OP_FORMAT_URI: u32 = 17;
const OP_MAP_LIST: u32 = 18;
const OP_COMPUTE: u32 = 19;
const OP_PATH_HOP: u32 = 20;
const OP_PATH_FINISH: u32 = 21;
const OP_FOREACH_CHILD: u32 = 22;
const OP_FOREACH_EQ: u32 = 23;
const OP_INVERTIBLE_AFFINE: u32 = 24;
const OP_INVERTIBLE_OFFSET: u32 = 25;
const OP_INVERTIBLE_PREFIX: u32 = 26;
const OP_COMPLEMENT_FIELD: u32 = 27;

let g_tggBase: usize = 0;
let g_tggLen: u32 = 0;
let g_ruleCount: u32 = 0;
let g_rulesPtr: usize = 0;
let g_opsPtr: usize = 0;
let g_strPoolPtr: usize = 0;

export function tgg_init_bytecode(ptr: usize, len: u32): i32 {
  if (ptr == 0 || len < HEADER_BYTES) {
    g_tggBase = 0;
    g_tggLen = 0;
    g_ruleCount = 0;
    g_rulesPtr = 0;
    g_opsPtr = 0;
    g_strPoolPtr = 0;
    return len == 0 ? 0 : -1;
  }
  let magic = load<u32>(ptr);
  let version = load<u32>(ptr + 4);
  if (magic != TGG_MAGIC || version != 1) return -2;

  let ruleCount = load<u32>(ptr + 8);
  let opStreamOff = load<u32>(ptr + 12) as usize;
  let strPoolOff = load<u32>(ptr + 16) as usize;
  let rulesOff = load<u32>(ptr + 20) as usize;
  if (opStreamOff > (len as usize) || strPoolOff > (len as usize) || rulesOff > (len as usize)) {
    return -3;
  }

  g_tggBase = ptr;
  g_tggLen = len;
  g_ruleCount = ruleCount;
  g_rulesPtr = ptr + rulesOff;
  g_opsPtr = ptr + opStreamOff;
  g_strPoolPtr = ptr + strPoolOff;
  return 0;
}

@inline
function rulePtr(ruleId: u32): usize {
  return g_rulesPtr + (ruleId as usize) * RULE_REC_BYTES;
}

@inline
function internPoolString(arena: PolyglotArena, strOff: u32): u32 {
  if (strOff == 0xffffffff || arena.stringPoolPtr == 0) return 0;
  let entryPtr = g_strPoolPtr + (strOff as usize);
  let byteLen = load<u32>(entryPtr);
  if (byteLen == 0) return 0;
  return stringPool_internUtf8(arena.stringPoolPtr, entryPtr + 4, byteLen);
}

function execForwardRule(
  ruleId: u32,
  sourceNodeId: u32,
  corr: CorrespondenceIndex,
  arena: PolyglotArena,
  parentSlot: u32,
): u32 {
  if (sourceNodeId == 0 || ruleId >= g_ruleCount) return 0;
  let rp = rulePtr(ruleId);
  let ctxSrcHash16 = load<u32>(rp + 12);
  if (ctxSrcHash16 != 0 && parentSlot != 0xffffffff) {
    let ctxNode = corr.getSource(parentSlot);
    if (ctxNode == 0 || getNodeType(ctxNode) != (ctxSrcHash16 as u16)) return 0;
  }

  let existingTarget = corr.findBySource(sourceNodeId);
  if (existingTarget != 0) return existingTarget;

  let targetTypeHash16 = load<u32>(rp + 8) as u16;
  let opStartPtr = g_opsPtr + (load<u32>(rp + 60) as usize);
  let opCount = load<u32>(rp + 64);

  // Pass 1: Preconditions (literal source guards & NACs) BEFORE node allocation
  let compCount: u32 = 0;
  for (let i: u32 = 0; i < opCount; i++) {
    let opPtr = opStartPtr + (i as usize) * OP_BYTES;
    let op = load<u32>(opPtr);
    if (op == OP_GUARD_SRC_U32) {
      let propHash = load<u32>(opPtr + 4);
      let expected = load<u32>(opPtr + 8);
      if (graph.model.getProperty<u32>(sourceNodeId, propHash) != expected) return 0;
    } else if (op == OP_GUARD_SRC_F64) {
      let propHash = load<u32>(opPtr + 4);
      let expected = load<f64>(opPtr + 16);
      if (graph.model.getProperty<f64>(sourceNodeId, propHash) != expected) return 0;
    } else if (op == OP_NAC_SRC_CHILD) {
      let forbidden = load<u32>(opPtr + 4) as u16;
      let ch = getNodeFirstChild(sourceNodeId);
      while (ch != 0) {
        if (getNodeType(ch) == forbidden) return 0;
        ch = getNodeNextSibling(ch);
      }
    } else if (op == OP_COMPLEMENT_FIELD) {
      compCount++;
    }
  }

  let targetNodeId = graph.model.create(targetTypeHash16);
  let pathCurr: u32 = sourceNodeId;
  let pathActive = false;

  // Pass 2: Property mappings, constraints & child sub-transformations
  for (let i: u32 = 0; i < opCount; i++) {
    let opPtr = opStartPtr + (i as usize) * OP_BYTES;
    let op = load<u32>(opPtr);
    let a = load<u32>(opPtr + 4);
    let b = load<u32>(opPtr + 8);
    let c = load<u32>(opPtr + 12);

    if (op == OP_COPY_BIND_U32) {
      graph.model.setProperty<u32>(targetNodeId, b, graph.model.getProperty<u32>(sourceNodeId, a));
    } else if (op == OP_COPY_BIND_F64) {
      graph.model.setProperty<f64>(targetNodeId, b, graph.model.getProperty<f64>(sourceNodeId, a));
    } else if (op == OP_SET_TGT_CONST_U32) {
      graph.model.setProperty<u32>(targetNodeId, a, b);
    } else if (op == OP_SET_TGT_CONST_F64) {
      graph.model.setProperty<f64>(targetNodeId, a, load<f64>(opPtr + 16));
    } else if (op == OP_EQ_U32) {
      let v = graph.model.getProperty<u32>(sourceNodeId, a);
      if (v != 0) graph.model.setProperty<u32>(targetNodeId, b, v);
    } else if (op == OP_EQ_F64) {
      let v = graph.model.getProperty<f64>(sourceNodeId, a);
      if (!isNaN(v)) graph.model.setProperty<f64>(targetNodeId, b, v);
    } else if (op == OP_DEFAULT_TGT_U32) {
      if (graph.model.getProperty<u32>(targetNodeId, a) == 0) {
        graph.model.setProperty<u32>(targetNodeId, a, b);
      }
    } else if (op == OP_DEFAULT_TGT_F64) {
      if (graph.model.getProperty<f64>(targetNodeId, a) == 0.0) {
        graph.model.setProperty<f64>(targetNodeId, a, load<f64>(opPtr + 16));
      }
    } else if (op == OP_TYPE_MAP_ENTRY) {
      let srcType = graph.model.getProperty<u32>(sourceNodeId, a);
      if (srcType == c) {
        graph.model.setProperty<u32>(targetNodeId, b, load<u32>(opPtr + 16));
      } else if (graph.model.getProperty<u32>(targetNodeId, b) == 0) {
        graph.model.setProperty<u32>(targetNodeId, b, srcType);
      }
    } else if (op == OP_FORMAT_URI || op == OP_INVERTIBLE_PREFIX) {
      let idVal = graph.model.getProperty<u32>(sourceNodeId, a);
      let uriVal: u32 = 0;
      if (idVal != 0) {
        if (arena.stringPoolPtr != 0) {
          let prefId = internPoolString(arena, c);
          uriVal = prefId != 0 ? stringPool_concatRawIds(arena.stringPoolPtr, prefId, idVal) : idVal;
        } else {
          uriVal = idVal ^ load<u32>(opPtr + 16);
        }
      }
      graph.model.setProperty<u32>(targetNodeId, b, uriVal);
    } else if (op == OP_INVERTIBLE_AFFINE) {
      let scale = load<f64>(opPtr + 16);
      let offset: f64 = 0.0;
      if (i + 1 < opCount && load<u32>(opPtr + OP_BYTES) == OP_INVERTIBLE_OFFSET) {
        offset = load<f64>(opPtr + OP_BYTES + 16);
        i++;
      }
      let srcVal = graph.model.getProperty<f64>(sourceNodeId, a);
      graph.model.setProperty<f64>(targetNodeId, b, srcVal * scale + offset);
    } else if (op == OP_COMPUTE) {
      let compVal = graph.model.compute(sourceNodeId, c);
      if (compVal == 0) compVal = graph.model.getProperty<u32>(sourceNodeId, a);
      graph.model.setProperty<u32>(targetNodeId, b, compVal);
    } else if (op == OP_PATH_HOP) {
      if (!pathActive) {
        pathCurr = sourceNodeId;
        pathActive = true;
      }
      if (pathCurr != 0) {
        let nextHop = graph.model.resolveHash(pathCurr, a);
        if (nextHop == 0) nextHop = graph.model.getProperty<u32>(pathCurr, a);
        pathCurr = nextHop;
      }
    } else if (op == OP_PATH_FINISH) {
      let resolved = pathActive ? pathCurr : sourceNodeId;
      if (resolved == 0 || resolved == sourceNodeId) {
        resolved = graph.model.getProperty<u32>(sourceNodeId, a);
      }
      if (resolved != 0) graph.model.setProperty<u32>(targetNodeId, b, resolved);
      pathActive = false;
      pathCurr = sourceNodeId;
    } else if (op == OP_MAP_LIST) {
      let listVal = graph.model.getProperty<u32>(sourceNodeId, a);
      if (listVal != 0) graph.model.setProperty<u32>(targetNodeId, b, listVal);
      let item = getNodeFirstChild(sourceNodeId);
      while (item != 0) {
        let mapped =
          c != 0xffffffff
            ? execForwardRule(c, item, corr, arena, parentSlot)
            : tgg_forward_dispatch(getNodeType(item) as u32, item, corr, arena, 0, parentSlot);
        if (mapped == 0) mapped = graph.model.clone(item, true);
        if (mapped != 0) graph.model.appendChild(targetNodeId, mapped);
        item = getNodeNextSibling(item);
      }
    } else if (op == OP_FOREACH_CHILD) {
      let collVal = graph.model.getProperty<u32>(sourceNodeId, a);
      if (collVal != 0) graph.model.setProperty<u32>(targetNodeId, b, collVal);
      let child = getNodeFirstChild(sourceNodeId);
      while (child != 0) {
        let mappedChild = tgg_forward_dispatch(getNodeType(child) as u32, child, corr, arena, 0, parentSlot);
        if (mappedChild == 0) mappedChild = graph.model.clone(child, true);
        for (let bi: u32 = 1; bi <= c && i + bi < opCount; bi++) {
          let bPtr = opPtr + (bi as usize) * OP_BYTES;
          if (load<u32>(bPtr) == OP_FOREACH_EQ) {
            let propA = load<u32>(bPtr + 4);
            let propB = load<u32>(bPtr + 8);
            let bVal = graph.model.getProperty<u32>(child, propA);
            if (bVal != 0) graph.model.setProperty<u32>(mappedChild, propB, bVal);
          }
        }
        if (mappedChild != 0) graph.model.appendChild(targetNodeId, mappedChild);
        child = getNodeNextSibling(child);
      }
      i += c;
    }
  }

  let corrSlot = corr.addLink(sourceNodeId, targetNodeId, ruleId as u16, CORR_FLAG_SYNCED, 0, parentSlot);
  if (compCount > 0) {
    let compPtr = corr.allocComplement(compCount * 8);
    if (compPtr != 0) {
      let fIdx: usize = 0;
      for (let i: u32 = 0; i < opCount; i++) {
        let opPtr = opStartPtr + (i as usize) * OP_BYTES;
        if (load<u32>(opPtr) == OP_COMPLEMENT_FIELD) {
          let fHash = load<u32>(opPtr + 4);
          store<u32>((compPtr as usize) + fIdx * 8, fHash);
          store<u32>((compPtr as usize) + fIdx * 8 + 4, graph.model.getProperty<u32>(sourceNodeId, fHash));
          fIdx++;
        }
      }
      corr.updateComplement(corrSlot, compPtr);
    }
  }
  return targetNodeId;
}

function execBackwardRule(
  ruleId: u32,
  targetNodeId: u32,
  corr: CorrespondenceIndex,
  arena: PolyglotArena,
  parentSlot: u32,
): u32 {
  if (targetNodeId == 0 || ruleId >= g_ruleCount) return 0;
  let rp = rulePtr(ruleId);
  let ctxTgtHash16 = load<u32>(rp + 16);
  if (ctxTgtHash16 != 0 && parentSlot != 0xffffffff) {
    let ctxNode = corr.getTarget(parentSlot);
    if (ctxNode == 0 || getNodeType(ctxNode) != (ctxTgtHash16 as u16)) return 0;
  }

  let existingSource = corr.findByTarget(targetNodeId);
  if (existingSource != 0) return existingSource;

  let sourceTypeHash16 = load<u32>(rp + 4) as u16;
  let opStartPtr = g_opsPtr + (load<u32>(rp + 60) as usize);
  let opCount = load<u32>(rp + 64);

  let compCount: u32 = 0;
  for (let i: u32 = 0; i < opCount; i++) {
    let opPtr = opStartPtr + (i as usize) * OP_BYTES;
    let op = load<u32>(opPtr);
    if (op == OP_GUARD_TGT_U32) {
      if (graph.model.getProperty<u32>(targetNodeId, load<u32>(opPtr + 4)) != load<u32>(opPtr + 8)) return 0;
    } else if (op == OP_GUARD_TGT_F64) {
      if (graph.model.getProperty<f64>(targetNodeId, load<u32>(opPtr + 4)) != load<f64>(opPtr + 16)) return 0;
    } else if (op == OP_COMPLEMENT_FIELD) {
      compCount++;
    }
  }

  let sourceNodeId = graph.model.create(sourceTypeHash16);

  for (let i: u32 = 0; i < opCount; i++) {
    let opPtr = opStartPtr + (i as usize) * OP_BYTES;
    let op = load<u32>(opPtr);
    let a = load<u32>(opPtr + 4);
    let b = load<u32>(opPtr + 8);
    let c = load<u32>(opPtr + 12);

    if (op == OP_COPY_BIND_U32) {
      graph.model.setProperty<u32>(sourceNodeId, a, graph.model.getProperty<u32>(targetNodeId, b));
    } else if (op == OP_COPY_BIND_F64) {
      graph.model.setProperty<f64>(sourceNodeId, a, graph.model.getProperty<f64>(targetNodeId, b));
    } else if (op == OP_SET_SRC_CONST_U32) {
      graph.model.setProperty<u32>(sourceNodeId, a, b);
    } else if (op == OP_SET_SRC_CONST_F64) {
      graph.model.setProperty<f64>(sourceNodeId, a, load<f64>(opPtr + 16));
    } else if (op == OP_EQ_U32) {
      let v = graph.model.getProperty<u32>(targetNodeId, b);
      if (v != 0) graph.model.setProperty<u32>(sourceNodeId, a, v);
    } else if (op == OP_EQ_F64) {
      let v = graph.model.getProperty<f64>(targetNodeId, b);
      if (!isNaN(v)) graph.model.setProperty<f64>(sourceNodeId, a, v);
    } else if (op == OP_TYPE_MAP_ENTRY) {
      let tgtType = graph.model.getProperty<u32>(targetNodeId, b);
      if (tgtType == load<u32>(opPtr + 16)) {
        graph.model.setProperty<u32>(sourceNodeId, a, c);
      } else if (graph.model.getProperty<u32>(sourceNodeId, a) == 0) {
        graph.model.setProperty<u32>(sourceNodeId, a, tgtType);
      }
    } else if (op == OP_FORMAT_URI || op == OP_INVERTIBLE_PREFIX) {
      let uriVal = graph.model.getProperty<u32>(targetNodeId, b);
      let idVal: u32 = 0;
      if (uriVal != 0) {
        if (arena.stringPoolPtr != 0) {
          let prefId = internPoolString(arena, c);
          idVal = prefId != 0 ? stringPool_stripPrefixId(arena.stringPoolPtr, uriVal, prefId) : uriVal;
        } else {
          idVal = uriVal ^ load<u32>(opPtr + 16);
        }
      }
      graph.model.setProperty<u32>(sourceNodeId, a, idVal);
    } else if (op == OP_INVERTIBLE_AFFINE) {
      let scale = load<f64>(opPtr + 16);
      let offset: f64 = 0.0;
      if (i + 1 < opCount && load<u32>(opPtr + OP_BYTES) == OP_INVERTIBLE_OFFSET) {
        offset = load<f64>(opPtr + OP_BYTES + 16);
        i++;
      }
      let tgtVal = graph.model.getProperty<f64>(targetNodeId, b);
      let srcVal = scale != 0.0 ? (tgtVal - offset) / scale : tgtVal;
      graph.model.setProperty<f64>(sourceNodeId, a, srcVal);
    } else if (op == OP_COMPUTE) {
      let compVal = graph.model.getProperty<u32>(targetNodeId, b);
      if (compVal != 0) graph.model.setProperty<u32>(sourceNodeId, a, compVal);
    } else if (op == OP_PATH_FINISH) {
      let pathVal = graph.model.getProperty<u32>(targetNodeId, b);
      if (pathVal != 0) {
        graph.model.setProperty<u32>(sourceNodeId, a, pathVal);
        if (c != 0) graph.model.setProperty<u32>(sourceNodeId, c, pathVal);
      }
    } else if (op == OP_MAP_LIST) {
      let listVal = graph.model.getProperty<u32>(targetNodeId, b);
      if (listVal != 0) graph.model.setProperty<u32>(sourceNodeId, a, listVal);
      let item = getNodeFirstChild(targetNodeId);
      while (item != 0) {
        let mapped =
          c != 0xffffffff
            ? execBackwardRule(c, item, corr, arena, parentSlot)
            : tgg_backward_dispatch(getNodeType(item) as u32, item, corr, arena, 0, parentSlot);
        if (mapped == 0) mapped = graph.model.clone(item, true);
        if (mapped != 0) graph.model.appendChild(sourceNodeId, mapped);
        item = getNodeNextSibling(item);
      }
    } else if (op == OP_FOREACH_CHILD) {
      let collVal = graph.model.getProperty<u32>(targetNodeId, b);
      if (collVal != 0) graph.model.setProperty<u32>(sourceNodeId, a, collVal);
      let child = getNodeFirstChild(targetNodeId);
      while (child != 0) {
        let mappedChild = tgg_backward_dispatch(getNodeType(child) as u32, child, corr, arena, 0, parentSlot);
        if (mappedChild == 0) mappedChild = graph.model.clone(child, true);
        for (let bi: u32 = 1; bi <= c && i + bi < opCount; bi++) {
          let bPtr = opPtr + (bi as usize) * OP_BYTES;
          if (load<u32>(bPtr) == OP_FOREACH_EQ) {
            let propA = load<u32>(bPtr + 4);
            let propB = load<u32>(bPtr + 8);
            let bVal = graph.model.getProperty<u32>(child, propB);
            if (bVal != 0) graph.model.setProperty<u32>(mappedChild, propA, bVal);
          }
        }
        if (mappedChild != 0) graph.model.appendChild(sourceNodeId, mappedChild);
        child = getNodeNextSibling(child);
      }
      i += c;
    }
  }

  let existingCompPtr: u32 = 0;
  if (compCount > 0) {
    let targetSlotPlusOne = corr.targetToSlot.get(targetNodeId as u64);
    if (targetSlotPlusOne != 0) {
      existingCompPtr = corr.getComplement((targetSlotPlusOne - 1) as u32);
    }
  }
  let corrSlot = corr.addLink(sourceNodeId, targetNodeId, ruleId as u16, CORR_FLAG_SYNCED, 0, parentSlot);
  if (compCount > 0 && existingCompPtr != 0) {
    corr.setComplement(corrSlot, existingCompPtr);
    for (let fIdx: u32 = 0; fIdx < compCount; fIdx++) {
      let fHash = load<u32>((existingCompPtr as usize) + (fIdx as usize) * 8);
      let fVal = load<u32>((existingCompPtr as usize) + (fIdx as usize) * 8 + 4);
      graph.model.setProperty<u32>(sourceNodeId, fHash, fVal);
    }
  }
  return sourceNodeId;
}

@inline
function execPropagateRule(slot: u32, corr: CorrespondenceIndex, stringPoolPtr: usize, direction: u32): void {
  let sourceNodeId = corr.getSource(slot);
  let targetNodeId = corr.getTarget(slot);
  if (sourceNodeId == 0 || targetNodeId == 0 || corr.isRemoved(slot)) return;

  let ruleId = corr.getRule(slot);
  if (ruleId >= g_ruleCount) return;
  let rp = rulePtr(ruleId);
  let rFlags = load<u32>(rp + 56);
  let recSrcHash = load<u32>(rp + 48);
  let recTgtHash = load<u32>(rp + 52);

  if (corr.isConflicted(slot)) {
    if ((rFlags & 1) != 0) {
      let srcVal = graph.model.getProperty<f64>(sourceNodeId, recSrcHash);
      let tgtVal = graph.model.getProperty<f64>(targetNodeId, recTgtHash);
      let recVal = tgg_reconcile_physics_simplex(slot, srcVal, tgtVal, load<f64>(rp + 32), load<f64>(rp + 40), corr);
      if (corr.isConflicted(slot)) return;
      graph.model.setProperty<f64>(sourceNodeId, recSrcHash, recVal);
      graph.model.setProperty<f64>(targetNodeId, recTgtHash, recVal);
    } else if ((rFlags & 2) != 0) {
      let strat = load<u32>(rp + 28);
      let srcVal = graph.model.getProperty<f64>(sourceNodeId, recSrcHash);
      let tgtVal = graph.model.getProperty<f64>(targetNodeId, recTgtHash);
      let recVal = tgg_reconcile_scalar(slot, srcVal, tgtVal, strat, corr);
      if (corr.isConflicted(slot)) return;
      graph.model.setProperty<f64>(sourceNodeId, recSrcHash, recVal);
      graph.model.setProperty<f64>(targetNodeId, recTgtHash, recVal);
    } else {
      return;
    }
    return;
  }

  let opStartPtr = g_opsPtr + (load<u32>(rp + 60) as usize);
  let opCount = load<u32>(rp + 64);

  if (direction == 1) {
    for (let i: u32 = 0; i < opCount; i++) {
      let opPtr = opStartPtr + (i as usize) * OP_BYTES;
      let op = load<u32>(opPtr);
      let a = load<u32>(opPtr + 4);
      let b = load<u32>(opPtr + 8);
      let c = load<u32>(opPtr + 12);
      if (op == OP_COPY_BIND_U32 || op == OP_EQ_U32) {
        let v = graph.model.getProperty<u32>(targetNodeId, b);
        if (op == OP_COPY_BIND_U32 || v != 0) graph.model.setProperty<u32>(sourceNodeId, a, v);
      } else if (op == OP_COPY_BIND_F64 || op == OP_EQ_F64) {
        let v = graph.model.getProperty<f64>(targetNodeId, b);
        if (op == OP_COPY_BIND_F64 || !isNaN(v)) graph.model.setProperty<f64>(sourceNodeId, a, v);
      } else if (op == OP_FORMAT_URI || op == OP_INVERTIBLE_PREFIX) {
        let uriVal = graph.model.getProperty<u32>(targetNodeId, b);
        if (uriVal != 0 && stringPoolPtr != 0) {
          let prefId = c != 0xffffffff ? stringPool_internUtf8(stringPoolPtr, g_strPoolPtr + (c as usize) + 4, load<u32>(g_strPoolPtr + (c as usize))) : 0;
          let stripped = prefId != 0 ? stringPool_stripPrefixId(stringPoolPtr, uriVal, prefId) : uriVal;
          graph.model.setProperty<u32>(sourceNodeId, a, stripped);
        }
      } else if (op == OP_INVERTIBLE_AFFINE) {
        let scale = load<f64>(opPtr + 16);
        let offset: f64 = 0.0;
        if (i + 1 < opCount && load<u32>(opPtr + OP_BYTES) == OP_INVERTIBLE_OFFSET) {
          offset = load<f64>(opPtr + OP_BYTES + 16);
          i++;
        }
        let tgtVal = graph.model.getProperty<f64>(targetNodeId, b);
        let srcVal = scale != 0.0 ? (tgtVal - offset) / scale : tgtVal;
        graph.model.setProperty<f64>(sourceNodeId, a, srcVal);
      }
    }
  } else {
    for (let i: u32 = 0; i < opCount; i++) {
      let opPtr = opStartPtr + (i as usize) * OP_BYTES;
      let op = load<u32>(opPtr);
      let a = load<u32>(opPtr + 4);
      let b = load<u32>(opPtr + 8);
      let c = load<u32>(opPtr + 12);
      if (op == OP_COPY_BIND_U32 || op == OP_EQ_U32) {
        let v = graph.model.getProperty<u32>(sourceNodeId, a);
        if (op == OP_COPY_BIND_U32 || v != 0) graph.model.setProperty<u32>(targetNodeId, b, v);
      } else if (op == OP_COPY_BIND_F64 || op == OP_EQ_F64) {
        let v = graph.model.getProperty<f64>(sourceNodeId, a);
        if (op == OP_COPY_BIND_F64 || !isNaN(v)) graph.model.setProperty<f64>(targetNodeId, b, v);
      } else if (op == OP_FORMAT_URI || op == OP_INVERTIBLE_PREFIX) {
        let idVal = graph.model.getProperty<u32>(sourceNodeId, a);
        if (idVal != 0 && stringPoolPtr != 0) {
          let prefId = c != 0xffffffff ? stringPool_internUtf8(stringPoolPtr, g_strPoolPtr + (c as usize) + 4, load<u32>(g_strPoolPtr + (c as usize))) : 0;
          let joined = prefId != 0 ? stringPool_concatRawIds(stringPoolPtr, prefId, idVal) : idVal;
          graph.model.setProperty<u32>(targetNodeId, b, joined);
        }
      } else if (op == OP_INVERTIBLE_AFFINE) {
        let scale = load<f64>(opPtr + 16);
        let offset: f64 = 0.0;
        if (i + 1 < opCount && load<u32>(opPtr + OP_BYTES) == OP_INVERTIBLE_OFFSET) {
          offset = load<f64>(opPtr + OP_BYTES + 16);
          i++;
        }
        let srcVal = graph.model.getProperty<f64>(sourceNodeId, a);
        graph.model.setProperty<f64>(targetNodeId, b, srcVal * scale + offset);
      }
    }
  }
  corr.clearStale(slot);
}

export function tgg_forward_dispatch(
  sourceNodeTypeHash: u32,
  sourceNodeId: u32,
  corr: CorrespondenceIndex,
  arena: PolyglotArena,
  targetLangId: u16 = 0,
  parentSlot: u32 = 0xffffffff,
): u32 {
  if (g_tggBase == 0 || g_ruleCount == 0 || sourceNodeId == 0) return 0;
  let wantHash16 = sourceNodeTypeHash & 0xffff;
  for (let pi: u32 = 0; pi < g_ruleCount; pi++) {
    let ruleId = load<u32>(g_tggBase + HEADER_BYTES + (pi as usize) * 4);
    let rp = rulePtr(ruleId);
    if (load<u32>(rp + 4) != wantHash16) continue;
    let tgtLang = load<u32>(rp + 24);
    if (tgtLang != 0 && targetLangId != 0 && tgtLang != (targetLangId as u32)) continue;
    let res = execForwardRule(ruleId, sourceNodeId, corr, arena, parentSlot);
    if (res != 0) return res;
  }
  return 0;
}

export function tgg_backward_dispatch(
  targetNodeTypeHash: u32,
  targetNodeId: u32,
  corr: CorrespondenceIndex,
  arena: PolyglotArena,
  sourceLangId: u16 = 0,
  parentSlot: u32 = 0xffffffff,
): u32 {
  if (g_tggBase == 0 || g_ruleCount == 0 || targetNodeId == 0) return 0;
  let wantHash16 = targetNodeTypeHash & 0xffff;
  for (let pi: u32 = 0; pi < g_ruleCount; pi++) {
    let ruleId = load<u32>(g_tggBase + HEADER_BYTES + (pi as usize) * 4);
    let rp = rulePtr(ruleId);
    if (load<u32>(rp + 8) != wantHash16) continue;
    let srcLang = load<u32>(rp + 20);
    if (srcLang != 0 && sourceLangId != 0 && srcLang != (sourceLangId as u32)) continue;
    let res = execBackwardRule(ruleId, targetNodeId, corr, arena, parentSlot);
    if (res != 0) return res;
  }
  return 0;
}

export function tgg_retract_dispatch(
  sourceNodeTypeHash: u32,
  sourceNodeId: u32,
  corr: CorrespondenceIndex,
  _arena: PolyglotArena,
): u32 {
  if (g_tggBase == 0 || g_ruleCount == 0 || sourceNodeId == 0) return 0;
  let wantHash16 = sourceNodeTypeHash & 0xffff;
  let retracted: u32 = 0;
  for (let ri: u32 = 0; ri < g_ruleCount; ri++) {
    if (load<u32>(rulePtr(ri) + 4) == wantHash16) {
      let t = corr.retractBySource(sourceNodeId);
      if (t != 0) retracted += t;
    }
  }
  return retracted;
}

export function tgg_propagate_all_stale(
  corr: CorrespondenceIndex,
  stringPoolPtr: usize = 0,
  direction: u32 = 0,
): u32 {
  if (g_tggBase == 0 || g_ruleCount == 0) return 0;
  let updatedCount: u32 = 0;
  let qCount = corr.getStaleQueueCount();
  if (qCount > 0) {
    for (let qi: u32 = 0; qi < qCount; qi++) {
      let slot = corr.getStaleQueueSlot(qi);
      if (slot < corr.count && corr.isStale(slot) && !corr.isRemoved(slot)) {
        execPropagateRule(slot, corr, stringPoolPtr, direction);
        updatedCount++;
      }
    }
    corr.clearStaleQueue();
    return updatedCount;
  }
  for (let slot: u32 = 0; slot < corr.count; slot++) {
    if (corr.isStale(slot) && !corr.isRemoved(slot)) {
      execPropagateRule(slot, corr, stringPoolPtr, direction);
      updatedCount++;
    }
  }
  return updatedCount;
}

export function tgg_reconcile_all_conflicts(corr: CorrespondenceIndex, strategy: u32 = 0): u32 {
  let resolvedCount: u32 = 0;
  for (let slot: u32 = 0; slot < corr.count; slot++) {
    if (corr.isConflicted(slot) && !corr.isRemoved(slot)) {
      let sourceNodeId = corr.getSource(slot);
      let targetNodeId = corr.getTarget(slot);
      let ruleId = corr.getRule(slot);
      let srcPropHash: u32 = 278495140; // djb2("value")
      let tgtPropHash: u32 = 278495140;
      let hasPhysBounds = false;
      let physMin: f64 = -1e308;
      let physMax: f64 = 1e308;
      let effectiveStrategy = strategy;
      if (g_tggBase != 0 && ruleId < g_ruleCount) {
        let rp = rulePtr(ruleId);
        let rFlags = load<u32>(rp + 56);
        srcPropHash = load<u32>(rp + 48);
        tgtPropHash = load<u32>(rp + 52);
        if ((rFlags & 1) != 0) {
          hasPhysBounds = true;
          physMin = load<f64>(rp + 32);
          physMax = load<f64>(rp + 40);
        }
        let rStrat = load<u32>(rp + 28);
        if (rStrat != 0) effectiveStrategy = rStrat;
      }
      let srcVal = sourceNodeId != 0 ? graph.model.getProperty<f64>(sourceNodeId, srcPropHash) : 0.0;
      let tgtVal = targetNodeId != 0 ? graph.model.getProperty<f64>(targetNodeId, tgtPropHash) : 0.0;
      let recVal = hasPhysBounds
        ? tgg_reconcile_physics_simplex(slot, srcVal, tgtVal, physMin, physMax, corr)
        : tgg_reconcile_scalar(slot, srcVal, tgtVal, effectiveStrategy, corr);
      if (!corr.isConflicted(slot)) {
        if (sourceNodeId != 0) graph.model.setProperty<f64>(sourceNodeId, srcPropHash, recVal);
        if (targetNodeId != 0) graph.model.setProperty<f64>(targetNodeId, tgtPropHash, recVal);
        resolvedCount++;
      }
    }
  }
  return resolvedCount;
}
