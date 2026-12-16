// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic Language-Agnostic Key-Value Extractor over Linear CstArena.
// Extracts `key = value` and `Key(...)` entries from any CST subtree without hardcoding node kinds.

import { stdAlloc, stdSliceEq } from "../std/alloc/arena";
import { CstArena, CstNode, cstNodePtr } from "./linear-cst";

export struct KvEntry {
  keyStart: i32;
  keyLen: i32;
  valStart: i32;
  valLen: i32;
  valNodeId: i32;
  isNested: i32;
}

export struct KvMap {
  arenaPtr: usize;
  count: i32;
  cap: i32;
  entriesPtr: ptr<KvEntry>;
}

export fn kvMapNew(cstArenaPtr: usize, initCap: i32): usize {
  let c: i32 = initCap > 8 ? initCap : 16;
  let mp: usize = stdAlloc(sizeof(KvMap));
  let m: KvMap = changetype<KvMap>(mp);
  m.arenaPtr = cstArenaPtr;
  m.count = 0;
  m.cap = c;
  m.entriesPtr = stdAlloc(c * sizeof(KvEntry)) as ptr<KvEntry>;
  return mp;
}

export function kvAdd(
  m: KvMap,
  keyStart: i32,
  keyLen: i32,
  valStart: i32,
  valLen: i32,
  valNodeId: i32,
  isNested: i32
): void {
  if (m.count >= m.cap) {
    let nc: i32 = m.cap * 2;
    let ne: ptr<KvEntry> = stdAlloc(nc * sizeof(KvEntry)) as ptr<KvEntry>;
    memory.copy(ne as usize, m.entriesPtr as usize, m.count * sizeof(KvEntry));
    m.entriesPtr = ne;
    m.cap = nc;
  }
  let e: KvEntry = changetype<KvEntry>((m.entriesPtr as usize) + ((m.count * sizeof(KvEntry)) as usize));
  e.keyStart = keyStart;
  e.keyLen = keyLen;
  e.valStart = valStart;
  e.valLen = valLen;
  e.valNodeId = valNodeId;
  e.isNested = isNested;
  m.count += 1;
}

function trimSpan(srcPtr: usize, start: i32, end: i32, outStart: ptr<i32>, outLen: ptr<i32>): void {
  let s: i32 = start;
  let e: i32 = end;
  while (s < e) {
    let ch: i32 = load<u8>(srcPtr + (s as usize)) as i32;
    if (ch != 32 && ch != 9 && ch != 10 && ch != 13) break;
    s += 1;
  }
  while (e > s) {
    let ch: i32 = load<u8>(srcPtr + ((e - 1) as usize)) as i32;
    if (ch != 32 && ch != 9 && ch != 10 && ch != 13) break;
    e -= 1;
  }
  outStart[0] = s;
  outLen[0] = e - s;
}

// Generic extraction over CST subtree `nodeId`:
// - If `assignKind >= 0` and node.kind == assignKind (or if `assignKind < 0` and node has '=' between children),
//   extracts `key = value` from its first and last meaningful children.
// - Otherwise recurses into children, and if `callKind >= 0` & node.kind == callKind, also records `Callee(...)`.
export fn kvExtractFromCst(mp: usize, nodeId: i32, assignKind: i32, callKind: i32): i32 {
  if (mp == 0 || nodeId < 0) return 0;
  let m: KvMap = changetype<KvMap>(mp);
  let arena: CstArena = changetype<CstArena>(m.arenaPtr);
  let n: CstNode = changetype<CstNode>(cstNodePtr(m.arenaPtr, nodeId));
  let added: i32 = 0;

  let isAssign: bool = assignKind >= 0 && n.kind == assignKind;
  if (!isAssign && assignKind < 0 && n.firstChild >= 0 && n.lastChild >= 0 && n.firstChild != n.lastChild) {
    // Structural fallback: check if '=' (61) appears between firstChild.end and lastChild.start
    let fc: CstNode = changetype<CstNode>(cstNodePtr(m.arenaPtr, n.firstChild));
    let lc: CstNode = changetype<CstNode>(cstNodePtr(m.arenaPtr, n.lastChild));
    for (let pos: i32 = fc.end; pos < lc.start; pos += 1) {
      if (load<u8>(arena.srcPtr + (pos as usize)) == (61 as u8)) {
        isAssign = true;
        break;
      }
    }
  }

  if (isAssign && n.firstChild >= 0 && n.lastChild >= 0) {
    let fc: CstNode = changetype<CstNode>(cstNodePtr(m.arenaPtr, n.firstChild));
    let lc: CstNode = changetype<CstNode>(cstNodePtr(m.arenaPtr, n.lastChild));
    let ks: ptr<i32> = stdAlloc(8) as ptr<i32>;
    let kl: ptr<i32> = ((ks as usize) + 4) as ptr<i32>;
    let vs: ptr<i32> = stdAlloc(8) as ptr<i32>;
    let vl: ptr<i32> = ((vs as usize) + 4) as ptr<i32>;
    trimSpan(arena.srcPtr, fc.start, fc.end, ks, kl);
    trimSpan(arena.srcPtr, lc.start, lc.end, vs, vl);
    if (kl[0] > 0) {
      kvAdd(m, ks[0], kl[0], vs[0], vl[0], n.lastChild, 0);
      added += 1;
    }
    return added;
  }

  if (callKind >= 0 && n.kind == callKind && n.firstChild >= 0) {
    let fc: CstNode = changetype<CstNode>(cstNodePtr(m.arenaPtr, n.firstChild));
    let ks: ptr<i32> = stdAlloc(8) as ptr<i32>;
    let kl: ptr<i32> = ((ks as usize) + 4) as ptr<i32>;
    trimSpan(arena.srcPtr, fc.start, fc.end, ks, kl);
    if (kl[0] > 0) {
      kvAdd(m, ks[0], kl[0], n.start, n.end - n.start, nodeId, 1);
      added += 1;
    }
  }

  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    added += kvExtractFromCst(mp, ch, assignKind, callKind);
    ch = changetype<CstNode>(cstNodePtr(m.arenaPtr, ch)).nextSibling;
  }
  return added;
}

export fn kvCount(mp: usize): i32 {
  return mp != 0 ? changetype<KvMap>(mp).count : 0;
}

export fn kvLookup(mp: usize, keyPtr: usize, keyLen: i32): i32 {
  if (mp == 0 || keyPtr == 0 || keyLen <= 0) return -1;
  let m: KvMap = changetype<KvMap>(mp);
  let arena: CstArena = changetype<CstArena>(m.arenaPtr);
  for (let i: i32 = 0; i < m.count; i += 1) {
    let e: KvEntry = changetype<KvEntry>((m.entriesPtr as usize) + ((i * sizeof(KvEntry)) as usize));
    if (stdSliceEq(arena.srcPtr + (e.keyStart as usize), e.keyLen, keyPtr, keyLen)) return i;
  }
  return -1;
}

export fn kvValPtr(mp: usize, idx: i32): usize {
  if (mp == 0 || idx < 0) return 0;
  let m: KvMap = changetype<KvMap>(mp);
  if (idx >= m.count) return 0;
  let arena: CstArena = changetype<CstArena>(m.arenaPtr);
  let e: KvEntry = changetype<KvEntry>((m.entriesPtr as usize) + ((idx * sizeof(KvEntry)) as usize));
  return arena.srcPtr + (e.valStart as usize);
}

export fn kvValLen(mp: usize, idx: i32): i32 {
  if (mp == 0 || idx < 0) return 0;
  let m: KvMap = changetype<KvMap>(mp);
  if (idx >= m.count) return 0;
  return changetype<KvEntry>((m.entriesPtr as usize) + ((idx * sizeof(KvEntry)) as usize)).valLen;
}

export fn kvValNodeId(mp: usize, idx: i32): i32 {
  if (mp == 0 || idx < 0) return -1;
  let m: KvMap = changetype<KvMap>(mp);
  if (idx >= m.count) return -1;
  return changetype<KvEntry>((m.entriesPtr as usize) + ((idx * sizeof(KvEntry)) as usize)).valNodeId;
}
