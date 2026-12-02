// SPDX-License-Identifier: AGPL-3.0-or-later

import { ChunkedFloat64Array, ChunkedUint32Array, createChunkedFloat64Array, createChunkedUint32Array } from "../core/array";
import { UnmanagedMap64, UnmanagedMap64To64 } from "../core/hashmap";
import {
  ASTNode,
  debugLog,
  isLeafNode,
  LEAF_NODE_SIZE,
  NODE_SIZE,
  OVERRIDE_NODEREF,
} from "./node_types";
import { getAllocDocument, PAGE_STAMP_CAPACITY, S } from "./shared_state";

export function ast_markDirty(ptr: u32): void {
  // No-op placeholder preserved for API compatibility.
}

let _nodeOverrideType: UnmanagedMap64 = changetype<UnmanagedMap64>(0);
let _nodeOverrideStrings: UnmanagedMap64 = changetype<UnmanagedMap64>(0);
let _nodeOverrideFloats: UnmanagedMap64To64 = changetype<UnmanagedMap64To64>(0);
let _nodeOverrideInts: UnmanagedMap64 = changetype<UnmanagedMap64>(0);
let _nodeOverrideRefs: UnmanagedMap64 = changetype<UnmanagedMap64>(0);
let _nodeFlags: UnmanagedMap64 = changetype<UnmanagedMap64>(0);
let _nodeProvenance: UnmanagedMap64 = changetype<UnmanagedMap64>(0);
let _nodeTensorHandles: UnmanagedMap64 = changetype<UnmanagedMap64>(0);
let _nodeScopes: UnmanagedMap64 = changetype<UnmanagedMap64>(0);

@inline
export function getNodeOverrideType(ptr: u32): u8 {
  return changetype<usize>(_nodeOverrideType) == 0 ? 0 : (_nodeOverrideType.get(ptr as u64) as u8);
}
@inline
export function setNodeOverrideType(ptr: u32, val: u8): void {
  if (val == 0) {
    if (changetype<usize>(_nodeOverrideType) != 0) _nodeOverrideType.delete(ptr as u64);
    return;
  }
  if (changetype<usize>(_nodeOverrideType) == 0) _nodeOverrideType = changetype<UnmanagedMap64>(UnmanagedMap64.create());
  _nodeOverrideType.set(ptr as u64, val as u32);
}

@inline
export function getNodeOverrideString(ptr: u32): u32 {
  return changetype<usize>(_nodeOverrideStrings) == 0 ? 0 : _nodeOverrideStrings.get(ptr as u64);
}
@inline
export function setNodeOverrideString(ptr: u32, val: u32): void {
  if (val == 0) {
    if (changetype<usize>(_nodeOverrideStrings) != 0) _nodeOverrideStrings.delete(ptr as u64);
    return;
  }
  if (changetype<usize>(_nodeOverrideStrings) == 0)
    _nodeOverrideStrings = changetype<UnmanagedMap64>(UnmanagedMap64.create());
  _nodeOverrideStrings.set(ptr as u64, val);
}

@inline
export function getNodeOverrideFloat(ptr: u32): f64 {
  return changetype<usize>(_nodeOverrideFloats) == 0 ? 0.0 : reinterpret<f64>(_nodeOverrideFloats.get(ptr as u64));
}
@inline
export function setNodeOverrideFloat(ptr: u32, val: f64): void {
  if (changetype<usize>(_nodeOverrideFloats) == 0)
    _nodeOverrideFloats = changetype<UnmanagedMap64To64>(UnmanagedMap64To64.create());
  _nodeOverrideFloats.set(ptr as u64, reinterpret<u64>(val));
}

@inline
export function getNodeOverrideInt(ptr: u32): i32 {
  return changetype<usize>(_nodeOverrideInts) == 0 ? 0 : (_nodeOverrideInts.get(ptr as u64) as i32);
}
@inline
export function setNodeOverrideInt(ptr: u32, val: i32): void {
  if (changetype<usize>(_nodeOverrideInts) == 0) _nodeOverrideInts = changetype<UnmanagedMap64>(UnmanagedMap64.create());
  _nodeOverrideInts.set(ptr as u64, val as u32);
}

@inline
export function getNodeOverrideRef(ptr: u32): u32 {
  return changetype<usize>(_nodeOverrideRefs) == 0 ? 0 : _nodeOverrideRefs.get(ptr as u64);
}
@inline
export function setNodeOverrideRef(ptr: u32, val: u32): void {
  if (val == 0) {
    if (changetype<usize>(_nodeOverrideRefs) != 0) _nodeOverrideRefs.delete(ptr as u64);
    return;
  }
  if (changetype<usize>(_nodeOverrideRefs) == 0) _nodeOverrideRefs = changetype<UnmanagedMap64>(UnmanagedMap64.create());
  _nodeOverrideRefs.set(ptr as u64, val);
}

@inline
export function getNodeSideFlags(ptr: u32): u32 {
  return changetype<usize>(_nodeFlags) == 0 ? 0 : _nodeFlags.get(ptr as u64);
}
@inline
export function setNodeSideFlags(ptr: u32, val: u32): void {
  if (val == 0) {
    if (changetype<usize>(_nodeFlags) != 0) _nodeFlags.delete(ptr as u64);
    return;
  }
  if (changetype<usize>(_nodeFlags) == 0) _nodeFlags = changetype<UnmanagedMap64>(UnmanagedMap64.create());
  _nodeFlags.set(ptr as u64, val);
}

@inline
export function getNodeProvenance(ptr: u32): u32 {
  return changetype<usize>(_nodeProvenance) == 0 ? 0 : _nodeProvenance.get(ptr as u64);
}
@inline
export function setNodeProvenance(ptr: u32, val: u32): void {
  if (val == 0) {
    if (changetype<usize>(_nodeProvenance) != 0) _nodeProvenance.delete(ptr as u64);
    return;
  }
  if (changetype<usize>(_nodeProvenance) == 0) _nodeProvenance = changetype<UnmanagedMap64>(UnmanagedMap64.create());
  _nodeProvenance.set(ptr as u64, val);
}

@inline
export function getNodeTensorHandle(ptr: u32): u32 {
  return changetype<usize>(_nodeTensorHandles) == 0 ? 0 : _nodeTensorHandles.get(ptr as u64);
}
@inline
export function setNodeTensorHandle(ptr: u32, val: u32): void {
  if (val == 0) {
    if (changetype<usize>(_nodeTensorHandles) != 0) _nodeTensorHandles.delete(ptr as u64);
    return;
  }
  if (changetype<usize>(_nodeTensorHandles) == 0)
    _nodeTensorHandles = changetype<UnmanagedMap64>(UnmanagedMap64.create());
  _nodeTensorHandles.set(ptr as u64, val);
}

@inline
export function getNodeScopeOffset(ptr: u32): u32 {
  return changetype<usize>(_nodeScopes) == 0 ? 0 : _nodeScopes.get(ptr as u64);
}
@inline
export function setNodeScopeOffset(ptr: u32, val: u32): void {
  if (val == 0) {
    if (changetype<usize>(_nodeScopes) != 0) _nodeScopes.delete(ptr as u64);
    return;
  }
  if (changetype<usize>(_nodeScopes) == 0) _nodeScopes = changetype<UnmanagedMap64>(UnmanagedMap64.create());
  _nodeScopes.set(ptr as u64, val);
}

export function hasAnySideTableEntries(): boolean {
  return (
    (changetype<usize>(_nodeOverrideType) != 0 && _nodeOverrideType.size > 0) ||
    (changetype<usize>(_nodeOverrideStrings) != 0 && _nodeOverrideStrings.size > 0) ||
    (changetype<usize>(_nodeOverrideFloats) != 0 && _nodeOverrideFloats.size > 0) ||
    (changetype<usize>(_nodeOverrideInts) != 0 && _nodeOverrideInts.size > 0) ||
    (changetype<usize>(_nodeOverrideRefs) != 0 && _nodeOverrideRefs.size > 0) ||
    (changetype<usize>(_nodeFlags) != 0 && _nodeFlags.size > 0) ||
    (changetype<usize>(_nodeProvenance) != 0 && _nodeProvenance.size > 0) ||
    (changetype<usize>(_nodeTensorHandles) != 0 && _nodeTensorHandles.size > 0) ||
    (changetype<usize>(_nodeScopes) != 0 && _nodeScopes.size > 0)
  );
}

export function clearSideTablesForRange(startPtr: u32, endPtr: u32): void {
  let hasOv = changetype<usize>(_nodeOverrideType) != 0 && _nodeOverrideType.size > 0;
  let hasStr = changetype<usize>(_nodeOverrideStrings) != 0 && _nodeOverrideStrings.size > 0;
  let hasFlt = changetype<usize>(_nodeOverrideFloats) != 0 && _nodeOverrideFloats.size > 0;
  let hasInt = changetype<usize>(_nodeOverrideInts) != 0 && _nodeOverrideInts.size > 0;
  let hasRef = changetype<usize>(_nodeOverrideRefs) != 0 && _nodeOverrideRefs.size > 0;
  let hasFlg = changetype<usize>(_nodeFlags) != 0 && _nodeFlags.size > 0;
  let hasPrv = changetype<usize>(_nodeProvenance) != 0 && _nodeProvenance.size > 0;
  let hasTns = changetype<usize>(_nodeTensorHandles) != 0 && _nodeTensorHandles.size > 0;
  let hasScp = changetype<usize>(_nodeScopes) != 0 && _nodeScopes.size > 0;

  let p = startPtr;
  while (p < endPtr) {
    let step = isLeafNode(p) ? LEAF_NODE_SIZE : NODE_SIZE;
    let k = p as u64;
    if (hasOv) _nodeOverrideType.delete(k);
    if (hasStr) _nodeOverrideStrings.delete(k);
    if (hasFlt) _nodeOverrideFloats.delete(k);
    if (hasInt) _nodeOverrideInts.delete(k);
    if (hasRef) _nodeOverrideRefs.delete(k);
    if (hasFlg) _nodeFlags.delete(k);
    if (hasPrv) _nodeProvenance.delete(k);
    if (hasTns) _nodeTensorHandles.delete(k);
    if (hasScp) _nodeScopes.delete(k);
    p += step;
  }
}

export function resetSideTables(): void {
  if (changetype<usize>(_nodeOverrideType) != 0) _nodeOverrideType.clear();
  if (changetype<usize>(_nodeOverrideStrings) != 0) _nodeOverrideStrings.clear();
  if (changetype<usize>(_nodeOverrideFloats) != 0) _nodeOverrideFloats.clear();
  if (changetype<usize>(_nodeOverrideInts) != 0) _nodeOverrideInts.clear();
  if (changetype<usize>(_nodeOverrideRefs) != 0) _nodeOverrideRefs.clear();
  if (changetype<usize>(_nodeFlags) != 0) _nodeFlags.clear();
  if (changetype<usize>(_nodeProvenance) != 0) _nodeProvenance.clear();
  if (changetype<usize>(_nodeTensorHandles) != 0) _nodeTensorHandles.clear();
  if (changetype<usize>(_nodeScopes) != 0) _nodeScopes.clear();
}

export function ast_getProvenance(nodeId: u32): u32 {
  if (nodeId == 0) return 0;
  let origin = getNodeProvenance(nodeId);
  return origin != 0 ? origin : nodeId;
}

export function ast_setNodeFlag(nodeId: u32, flag: u32): void {
  if (nodeId != 0) {
    let prev = getNodeSideFlags(nodeId);
    logSideTableMutation(nodeId, 5, prev);
    setNodeSideFlags(nodeId, prev | flag);
    ast_markDirty(nodeId);
  }
}

export function ast_clearNodeFlag(nodeId: u32, flag: u32): void {
  if (nodeId != 0) {
    let prev = getNodeSideFlags(nodeId);
    logSideTableMutation(nodeId, 5, prev);
    setNodeSideFlags(nodeId, prev & ~flag);
    ast_markDirty(nodeId);
  }
}

export function ast_hasNodeFlag(nodeId: u32, flag: u32): boolean {
  if (nodeId == 0) return false;
  return (getNodeSideFlags(nodeId) & flag) !== 0;
}

export function ast_setLiteralNodeRef(ptr: u32, targetId: u32): void {
  if (ptr != 0) {
    logSideTableMutation(ptr, 1, getNodeOverrideType(ptr));
    logSideTableMutation(ptr, 4, getNodeOverrideRef(ptr));
    setNodeOverrideRef(ptr, targetId);
    setNodeOverrideType(ptr, OVERRIDE_NODEREF);
    ast_markDirty(ptr);
  }
}

export function ast_getLiteralNodeRef(ptr: u32): u32 {
  if (getNodeOverrideType(ptr) != OVERRIDE_NODEREF) return 0;
  return getNodeOverrideRef(ptr);
}

// --- Generation Assertion & Undo Log ---

export let t_sideTableUndoLog: ChunkedUint32Array = changetype<ChunkedUint32Array>(0);
export let t_floatUndoLog: ChunkedFloat64Array = changetype<ChunkedFloat64Array>(0);

export function initUndoLog(): void {
  if (changetype<usize>(t_sideTableUndoLog) == 0) {
    t_sideTableUndoLog = createChunkedUint32Array();
    t_floatUndoLog = createChunkedFloat64Array();
  }
}

export let g_parseStartChunk: u32 = 0;
export let g_parseStartOffset: u32 = 0;
export let g_parseStartSeq: u32 = 0;

export function setParseWatermark(isIncremental: boolean): void {
  let s = S();
  if (!isIncremental) {
    g_parseStartChunk = 0;
    g_parseStartOffset = 0;
    g_parseStartSeq = 0;
    s.parseStartSeq = 0;
    s.parseStartOffset = 0;
  } else {
    let docId = getAllocDocument();
    if (docId != 0) {
      let chunk: u32 = changetype<usize>(s.docActiveChunk) != 0 ? s.docActiveChunk.get(docId as u64) : 0;
      let offset: u32 = changetype<usize>(s.docActiveOffset) != 0 ? s.docActiveOffset.get(docId as u64) : 0;
      if (chunk != 0) {
        let page = chunk >>> 16;
        let table = s.pageStampTable;
        let stamp = changetype<usize>(table) != 0 && page < PAGE_STAMP_CAPACITY ? table[page] : 0;
        let seq = stamp & 0x00ffffff;
        g_parseStartChunk = 0;
        g_parseStartOffset = offset;
        g_parseStartSeq = seq;
        s.parseStartSeq = seq;
        s.parseStartOffset = offset;
      } else {
        g_parseStartChunk = 0;
        g_parseStartOffset = 0;
        g_parseStartSeq = s.chunkSequence;
        s.parseStartSeq = s.chunkSequence;
        s.parseStartOffset = 0;
      }
    } else {
      g_parseStartChunk = s.gen1_active_chunk;
      g_parseStartOffset = s.gen1_offset;
      let chunkBase =
        s.gen1_chunk_count > 0 && s.gen1_active_chunk < s.gen1_chunk_count
          ? s.gen1_chunks[s.gen1_active_chunk]
          : s.gen1_offset;
      let page = chunkBase >>> 16;
      let table = s.pageStampTable;
      let stamp = changetype<usize>(table) != 0 && page < PAGE_STAMP_CAPACITY ? table[page] : 0;
      let seq = stamp & 0x00ffffff;
      g_parseStartSeq = seq;
      s.parseStartSeq = seq;
      s.parseStartOffset = s.gen1_offset;
    }
  }
}

export function isCurrentParseNode(ptr: u32, oldTree: u32 = 0): boolean {
  if (ptr == 0) return false;
  if (oldTree == 0) return true;
  let s = S();
  let table = s.pageStampTable;
  if (changetype<usize>(table) == 0) return true;
  let page = ptr >>> 16;
  if (page >= PAGE_STAMP_CAPACITY) return false;
  let stamp = table[page];
  let gen = stamp >>> 24;
  if (gen == 2) return true;
  if (gen != 1) return false;
  let seq = stamp & 0x00ffffff;
  if (seq > s.parseStartSeq) return true;
  if (seq == s.parseStartSeq && ptr >= s.parseStartOffset) return true;
  return false;
}

export function isNodeGen2(ptr: u32): boolean {
  if (ptr == 0) return false;
  let s = S();
  let table = s.pageStampTable;
  if (changetype<usize>(table) == 0) return false;
  let page = ptr >>> 16;
  if (page >= PAGE_STAMP_CAPACITY) return false;
  return (table[page] >>> 24) == 2;
}

export function assertGen(parent: u32, child: u32): void {
  if (parent == 0 || child == 0) return;
  if (S().activeGeneration != 2) return;
  if (!isNodeGen2(parent) && isNodeGen2(child)) {
    debugLog(999999, parent, child, changetype<ASTNode>(parent).type);
  }
}

export function logSideTableMutation(nodeId: u32, tableId: u32, oldValue: u32): void {
  if (S().activeGeneration == 2 && !isNodeGen2(nodeId)) {
    initUndoLog();
    t_sideTableUndoLog.push(nodeId);
    t_sideTableUndoLog.push(tableId);
    t_sideTableUndoLog.push(oldValue);
  }
}

export function logFloatMutation(nodeId: u32, oldValue: f64): void {
  if (S().activeGeneration == 2 && !isNodeGen2(nodeId)) {
    initUndoLog();
    t_sideTableUndoLog.push(nodeId);
    t_sideTableUndoLog.push(8);
    t_sideTableUndoLog.push(t_floatUndoLog.length);
    t_floatUndoLog.push(oldValue);
  }
}

export function replayUndoLog(): void {
  if (changetype<usize>(t_sideTableUndoLog) == 0) return;

  let len = t_sideTableUndoLog.length;
  while (len >= 3) {
    len -= 3;
    let oldValue = t_sideTableUndoLog.get(len + 2);
    let tableId = t_sideTableUndoLog.get(len + 1);
    let nodeId = t_sideTableUndoLog.get(len);

    if (tableId == 1) setNodeOverrideType(nodeId, oldValue as u8);
    else if (tableId == 2) setNodeOverrideString(nodeId, oldValue);
    else if (tableId == 3) setNodeOverrideInt(nodeId, oldValue as i32);
    else if (tableId == 4) setNodeOverrideRef(nodeId, oldValue);
    else if (tableId == 5) setNodeSideFlags(nodeId, oldValue);
    else if (tableId == 6) setNodeProvenance(nodeId, oldValue);
    else if (tableId == 7) setNodeTensorHandle(nodeId, oldValue);
    else if (tableId == 8) setNodeOverrideFloat(nodeId, t_floatUndoLog.get(oldValue));
  }

  t_sideTableUndoLog.clear();
  t_floatUndoLog.clear();
}
