// SPDX-License-Identifier: AGPL-3.0-or-later
// GC-free Linear-Memory Workspace Symbol Index, Symbol-Level Diffing,
// Polyglot Cross-Domain Resolution, Correspondence Slots, & Lazy FQN Indexing.
// Ported from `packages/runtime/src/workspace/query_engine/{invalidation,polyglot_resolution,cst_access}.ts`.
import { stdAlloc, sliceEq } from "../alloc/arena";
import {
  QUERY_DUR_HIGH,
  QUERY_DUR_LOW,
  queryHashLo,
  queryInvalidateByName,
  queryRemoveInput,
  querySetInput,
} from "./query";

export const WS_DOMAIN_DEFAULT: i32 = 0;
export const WS_DOMAIN_MODELICA: i32 = 1;
export const WS_DOMAIN_SYSML: i32 = 2;
export const WS_DOMAIN_CAD: i32 = 3;
export const WS_DOMAIN_FEA: i32 = 4;
export const WS_DOMAIN_SPICE: i32 = 5;
export const WS_DOMAIN_MS: i32 = 6;

const WS_MAX_SYMBOLS: i32 = 512;
const WS_MAX_CORR_LINKS: i32 = 256;
const WS_MAX_LAZY: i32 = 64;

export struct WsSymbol {
  used: i32;
  seen: i32;
  id: i32;
  parentId: i32;
  domainId: i32;
  resourceId: i32;
  ruleKind: i32;
  startOffset: i32;
  endOffset: i32;
  nameOff: i32;
  nameLen: i32;
  fqnOff: i32;
  fqnLen: i32;
  metaHash: i32;
  fingerprint: i32;
  corrSlot: i32;
  traitsMask: i32;
}

export struct WsCorrLink {
  used: i32;
  slotA: i32;
  slotB: i32;
  relKind: i32;
}

export struct WsLazyLoader {
  used: i32;
  prefixOff: i32;
  prefixLen: i32;
  domainId: i32;
  loaded: i32;
  targetSymId: i32;
}

export struct WorkspaceIndex {
  dbPtr: usize;
  symbolsPtr: usize;
  symbolCount: i32;
  symbolCap: i32;
  strSlabPtr: usize;
  strSlabOff: i32;
  strSlabCap: i32;
  corrLinksPtr: usize;
  corrLinkCount: i32;
  lazyPtr: usize;
  lazyCount: i32;
  nextLazySeq: i32;
  lastChanged: i32;
  lastUnchanged: i32;
  lastRemoved: i32;
}

function wsSymAt(ws: WorkspaceIndex, idx: i32): WsSymbol {
  return changetype<WsSymbol>(ws.symbolsPtr + ((idx * sizeof(WsSymbol)) as usize));
}

function wsCorrAt(ws: WorkspaceIndex, idx: i32): WsCorrLink {
  return changetype<WsCorrLink>(ws.corrLinksPtr + ((idx * sizeof(WsCorrLink)) as usize));
}

function wsLazyAt(ws: WorkspaceIndex, idx: i32): WsLazyLoader {
  return changetype<WsLazyLoader>(ws.lazyPtr + ((idx * sizeof(WsLazyLoader)) as usize));
}

function wsInternStr(ws: WorkspaceIndex, ptr: usize, len: i32): i32 {
  if (ptr == 0 || len <= 0) return -1;
  if (ws.strSlabOff + len + 1 > ws.strSlabCap) return -1;
  let off: i32 = ws.strSlabOff;
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(ws.strSlabPtr + ((off + i) as usize), load<u8>(ptr + (i as usize)));
  }
  store<u8>(ws.strSlabPtr + ((off + len) as usize), 0);
  ws.strSlabOff = off + len + 1;
  return off;
}

export function wsNew(dbPtr: usize, strSlabCap: i32): usize {
  let cap: i32 = strSlabCap > 4096 ? strSlabCap : 4096;
  let wsPtr: usize = stdAlloc(sizeof(WorkspaceIndex));
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  ws.dbPtr = dbPtr;
  ws.symbolCap = WS_MAX_SYMBOLS;
  ws.symbolsPtr = stdAlloc(WS_MAX_SYMBOLS * sizeof(WsSymbol));
  ws.symbolCount = 0;
  ws.strSlabCap = cap;
  ws.strSlabPtr = stdAlloc(cap);
  ws.strSlabOff = 0;
  ws.corrLinksPtr = stdAlloc(WS_MAX_CORR_LINKS * sizeof(WsCorrLink));
  ws.corrLinkCount = 0;
  ws.lazyPtr = stdAlloc(WS_MAX_LAZY * sizeof(WsLazyLoader));
  ws.lazyCount = 0;
  ws.nextLazySeq = 0;
  ws.lastChanged = 0;
  ws.lastUnchanged = 0;
  ws.lastRemoved = 0;
  return wsPtr;
}

export function wsComputeSymbolFingerprint(
  parentId: i32,
  domainId: i32,
  resourceId: i32,
  ruleKind: i32,
  startOffset: i32,
  endOffset: i32,
  namePtr: usize,
  nameLen: i32,
  fqnPtr: usize,
  fqnLen: i32,
  metaHash: i32
): i32 {
  let h: i32 = -2128831035;
  h = (h ^ parentId) * 16777619;
  h = (h ^ domainId) * 16777619;
  h = (h ^ resourceId) * 16777619;
  h = (h ^ ruleKind) * 16777619;
  h = (h ^ startOffset) * 16777619;
  h = (h ^ endOffset) * 16777619;
  h = (h ^ metaHash) * 16777619;
  if (namePtr != 0 && nameLen > 0) h = (h ^ queryHashLo(namePtr, nameLen)) * 16777619;
  if (fqnPtr != 0 && fqnLen > 0) h = (h ^ queryHashLo(fqnPtr, fqnLen)) * 16777619;
  return h == 0 ? 1 : h;
}

export function wsGetSymbolById(wsPtr: usize, symId: i32): usize {
  if (wsPtr == 0) return 0;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  for (let i: i32 = 0; i < ws.symbolCount; i++) {
    let s: WsSymbol = wsSymAt(ws, i);
    if (s.used != 0 && s.id == symId) return s as usize;
  }
  return 0;
}

export function wsSymbolCount(wsPtr: usize): i32 {
  if (wsPtr == 0) return 0;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  let cnt: i32 = 0;
  for (let i: i32 = 0; i < ws.symbolCount; i++) {
    if (wsSymAt(ws, i).used != 0) cnt += 1;
  }
  return cnt;
}

export function wsSymbolAtIndex(wsPtr: usize, idx: i32): usize {
  if (wsPtr == 0 || idx < 0) return 0;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  if (idx >= ws.symbolCount) return 0;
  let s: WsSymbol = wsSymAt(ws, idx);
  return s.used != 0 ? (s as usize) : 0;
}

export function wsBeginResourceUpdate(wsPtr: usize, resourceId: i32): void {
  if (wsPtr == 0) return;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  ws.lastChanged = 0;
  ws.lastUnchanged = 0;
  ws.lastRemoved = 0;
  for (let i: i32 = 0; i < ws.symbolCount; i++) {
    let s: WsSymbol = wsSymAt(ws, i);
    if (s.used != 0 && s.resourceId == resourceId) {
      s.seen = 0;
    }
  }
}

export function wsUpsertSymbol(
  wsPtr: usize,
  symId: i32,
  parentId: i32,
  domainId: i32,
  resourceId: i32,
  ruleKind: i32,
  startOffset: i32,
  endOffset: i32,
  namePtr: usize,
  nameLen: i32,
  fqnPtr: usize,
  fqnLen: i32,
  metaHash: i32,
  durability: i32
): i32 {
  if (wsPtr == 0 || symId <= 0) return 0;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  let fp: i32 = wsComputeSymbolFingerprint(
    parentId, domainId, resourceId, ruleKind, startOffset, endOffset, namePtr, nameLen, fqnPtr, fqnLen, metaHash
  );

  let existing: i32 = -1;
  let freeSlot: i32 = -1;
  for (let i: i32 = 0; i < ws.symbolCount; i++) {
    let s: WsSymbol = wsSymAt(ws, i);
    if (s.used != 0 && s.id == symId) {
      existing = i;
      break;
    }
    if (s.used == 0 && freeSlot < 0) freeSlot = i;
  }

  if (existing >= 0) {
    let es: WsSymbol = wsSymAt(ws, existing);
    es.seen = 1;
    if (es.fingerprint == fp) {
      ws.lastUnchanged += 1;
      return 0;
    }
    // Name might have changed -> invalidate old & new name dependencies in QueryDb
    if (ws.dbPtr != 0 && es.nameOff >= 0 && es.nameLen > 0) {
      queryInvalidateByName(ws.dbPtr, ws.strSlabPtr + (es.nameOff as usize), es.nameLen);
    }
  } else {
    if (freeSlot >= 0) {
      existing = freeSlot;
    } else if (ws.symbolCount < ws.symbolCap) {
      existing = ws.symbolCount;
      ws.symbolCount += 1;
    } else {
      return 0;
    }
  }

  let s: WsSymbol = wsSymAt(ws, existing);
  s.used = 1;
  s.seen = 1;
  s.id = symId;
  s.parentId = parentId;
  s.domainId = domainId;
  s.resourceId = resourceId;
  s.ruleKind = ruleKind;
  s.startOffset = startOffset;
  s.endOffset = endOffset;
  s.nameOff = wsInternStr(ws, namePtr, nameLen);
  s.nameLen = nameLen > 0 ? nameLen : 0;
  s.fqnOff = wsInternStr(ws, fqnPtr, fqnLen);
  s.fqnLen = fqnLen > 0 ? fqnLen : 0;
  s.metaHash = metaHash;
  s.fingerprint = fp;

  if (ws.dbPtr != 0) {
    let pack: usize = stdAlloc(16);
    store<i32>(pack, fp);
    store<i32>(pack + 4, startOffset);
    store<i32>(pack + 8, endOffset);
    store<i32>(pack + 12, metaHash);
    querySetInput(ws.dbPtr, symId, pack, 16, durability >= 0 ? durability : QUERY_DUR_LOW);
    if (namePtr != 0 && nameLen > 0) {
      queryInvalidateByName(ws.dbPtr, namePtr, nameLen);
    }
  }
  ws.lastChanged += 1;
  return 1;
}

export function wsFinishResourceUpdate(wsPtr: usize, resourceId: i32): i32 {
  if (wsPtr == 0) return 0;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  let removed: i32 = 0;
  for (let i: i32 = 0; i < ws.symbolCount; i++) {
    let s: WsSymbol = wsSymAt(ws, i);
    if (s.used != 0 && s.resourceId == resourceId && s.seen == 0) {
      if (ws.dbPtr != 0) {
        queryRemoveInput(ws.dbPtr, s.id);
        if (s.nameOff >= 0 && s.nameLen > 0) {
          queryInvalidateByName(ws.dbPtr, ws.strSlabPtr + (s.nameOff as usize), s.nameLen);
        }
      }
      s.used = 0;
      removed += 1;
    }
  }
  ws.lastRemoved = removed;
  return removed;
}

export function wsDisposeResource(wsPtr: usize, resourceId: i32): i32 {
  wsBeginResourceUpdate(wsPtr, resourceId);
  return wsFinishResourceUpdate(wsPtr, resourceId);
}

export function wsLastChangedCount(wsPtr: usize): i32 {
  return wsPtr == 0 ? 0 : changetype<WorkspaceIndex>(wsPtr).lastChanged;
}

export function wsLastUnchangedCount(wsPtr: usize): i32 {
  return wsPtr == 0 ? 0 : changetype<WorkspaceIndex>(wsPtr).lastUnchanged;
}

export function wsLastRemovedCount(wsPtr: usize): i32 {
  return wsPtr == 0 ? 0 : changetype<WorkspaceIndex>(wsPtr).lastRemoved;
}

// ---------------------------------------------------------------------------
// Cross-domain interop traits, CorrespondenceIndex bindings, & Lazy FQN indexing
// ---------------------------------------------------------------------------

export function wsSetSymbolTraits(wsPtr: usize, symId: i32, traitsMask: i32): i32 {
  let sp: usize = wsGetSymbolById(wsPtr, symId);
  if (sp == 0) return -1;
  changetype<WsSymbol>(sp).traitsMask = traitsMask;
  return 0;
}

export function wsGetSymbolTraits(wsPtr: usize, symId: i32): i32 {
  let sp: usize = wsGetSymbolById(wsPtr, symId);
  return sp == 0 ? 0 : changetype<WsSymbol>(sp).traitsMask;
}

export function wsMapSymbolToCorrSlot(wsPtr: usize, symId: i32, slot: i32): i32 {
  let sp: usize = wsGetSymbolById(wsPtr, symId);
  if (sp == 0 || slot <= 0) return -1;
  changetype<WsSymbol>(sp).corrSlot = slot;
  return 0;
}

export function wsLinkCorrSlots(wsPtr: usize, slotA: i32, slotB: i32, relKind: i32): i32 {
  if (wsPtr == 0 || slotA <= 0 || slotB <= 0) return -1;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  if (ws.corrLinkCount >= WS_MAX_CORR_LINKS) return -1;
  let cl: WsCorrLink = wsCorrAt(ws, ws.corrLinkCount);
  cl.used = 1;
  cl.slotA = slotA;
  cl.slotB = slotB;
  cl.relKind = relKind;
  ws.corrLinkCount += 1;
  return 0;
}

export function wsCrossDomainBinding(
  wsPtr: usize,
  symId: i32,
  outSymIds: ptr<i32>,
  maxOut: i32
): i32 {
  if (wsPtr == 0 || outSymIds == 0 || maxOut <= 0) return 0;
  let sp: usize = wsGetSymbolById(wsPtr, symId);
  if (sp == 0) return 0;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  let targetSlot: i32 = changetype<WsSymbol>(sp).corrSlot;
  if (targetSlot <= 0) return 0;

  let cnt: i32 = 0;
  // Same-slot peers + linked corrSlots
  for (let i: i32 = 0; i < ws.symbolCount && cnt < maxOut; i++) {
    let s: WsSymbol = wsSymAt(ws, i);
    if (s.used == 0 || s.id == symId || s.corrSlot <= 0) continue;
    let matched: bool = s.corrSlot == targetSlot;
    if (!matched) {
      for (let l: i32 = 0; l < ws.corrLinkCount; l++) {
        let cl: WsCorrLink = wsCorrAt(ws, l);
        if (cl.used != 0 && ((cl.slotA == targetSlot && cl.slotB == s.corrSlot) || (cl.slotB == targetSlot && cl.slotA == s.corrSlot))) {
          matched = true;
          break;
        }
      }
    }
    if (matched) {
      outSymIds[cnt] = s.id;
      cnt += 1;
    }
  }
  return cnt;
}

export function wsRegisterLazyFqn(
  wsPtr: usize,
  prefixPtr: usize,
  prefixLen: i32,
  domainId: i32,
  targetSymId: i32
): i32 {
  if (wsPtr == 0 || prefixPtr == 0 || prefixLen <= 0 || targetSymId <= 0) return -1;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  if (ws.lazyCount >= WS_MAX_LAZY) return -1;
  let ll: WsLazyLoader = wsLazyAt(ws, ws.lazyCount);
  ll.used = 1;
  ll.prefixOff = wsInternStr(ws, prefixPtr, prefixLen);
  ll.prefixLen = prefixLen;
  ll.domainId = domainId;
  ll.loaded = 0;
  ll.targetSymId = targetSymId;
  ws.lazyCount += 1;
  return 0;
}

function startsWithSlice(hayPtr: usize, hayLen: i32, prePtr: usize, preLen: i32): bool {
  if (hayLen < preLen) return false;
  return sliceEq(hayPtr, preLen, prePtr, preLen);
}

function findChildByName(ws: WorkspaceIndex, parentId: i32, namePtr: usize, nameLen: i32, targetDomain: i32): i32 {
  for (let i: i32 = 0; i < ws.symbolCount; i++) {
    let s: WsSymbol = wsSymAt(ws, i);
    if (s.used == 0 || s.parentId != parentId) continue;
    if (targetDomain >= 0 && s.domainId != targetDomain) continue;
    if (s.nameOff >= 0 && sliceEq(ws.strSlabPtr + (s.nameOff as usize), s.nameLen, namePtr, nameLen)) {
      return s.id;
    }
  }
  return -1;
}

export function wsEnsureFqnIndexed(wsPtr: usize, fqnPtr: usize, fqnLen: i32): i32 {
  if (wsPtr == 0 || fqnPtr == 0 || fqnLen <= 0) return 0;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  let loadedCount: i32 = 0;
  for (let li: i32 = 0; li < ws.lazyCount; li++) {
    let ll: WsLazyLoader = wsLazyAt(ws, li);
    if (ll.used == 0 || ll.loaded != 0 || ll.prefixOff < 0) continue;
    let pPtr: usize = ws.strSlabPtr + (ll.prefixOff as usize);
    if (startsWithSlice(fqnPtr, fqnLen, pPtr, ll.prefixLen)) {
      ll.loaded = 1;
      loadedCount += 1;
      // Materialize hierarchical segments so polyglot lookup resolves immediately on demand
      let parentId: i32 = 0;
      let pos: i32 = 0;
      while (pos < fqnLen) {
        let segStart: i32 = pos;
        while (pos < fqnLen) {
          let ch: i32 = load<u8>(fqnPtr + (pos as usize)) as i32;
          if (ch == 46 || (ch == 58 && pos + 1 < fqnLen && (load<u8>(fqnPtr + ((pos + 1) as usize)) as i32) == 58)) {
            break;
          }
          pos += 1;
        }
        let segLen: i32 = pos - segStart;
        if (segLen > 0) {
          let existingId: i32 = findChildByName(ws, parentId, fqnPtr + (segStart as usize), segLen, ll.domainId);
          if (existingId > 0) {
            parentId = existingId;
          } else {
            let newId: i32 = ll.targetSymId + ws.nextLazySeq;
            ws.nextLazySeq += 1;
            let fOff: i32 = pos;
            wsUpsertSymbol(
              wsPtr,
              newId,
              parentId,
              ll.domainId,
              9000 + ll.domainId,
              1,
              segStart,
              pos,
              fqnPtr + (segStart as usize),
              segLen,
              fqnPtr,
              fOff,
              0,
              QUERY_DUR_HIGH
            );
            parentId = newId;
          }
        }
        if (pos < fqnLen) {
          let ch: i32 = load<u8>(fqnPtr + (pos as usize)) as i32;
          pos += (ch == 58 ? 2 : 1);
        }
      }
    }
  }
  return loadedCount;
}

function parseDomainPrefix(ptr: usize, len: i32): i32 {
  if (len == 8 && sliceEq(ptr, 8, "modelica" as usize, 8)) return WS_DOMAIN_MODELICA;
  if (len == 5 && sliceEq(ptr, 5, "sysml" as usize, 5)) return WS_DOMAIN_SYSML;
  if (len == 3 && sliceEq(ptr, 3, "cad" as usize, 3)) return WS_DOMAIN_CAD;
  if (len == 3 && sliceEq(ptr, 3, "fea" as usize, 3)) return WS_DOMAIN_FEA;
  if (len == 5 && sliceEq(ptr, 5, "spice" as usize, 5)) return WS_DOMAIN_SPICE;
  if (len == 11 && sliceEq(ptr, 11, "modelscript" as usize, 11)) return WS_DOMAIN_MS;
  return -1;
}

export function wsResolvePolyglotSymbol(
  wsPtr: usize,
  fqnPtr: usize,
  fqnLen: i32,
  targetDomain: i32
): i32 {
  if (wsPtr == 0 || fqnPtr == 0 || fqnLen <= 0) return -1;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  let domain: i32 = targetDomain;
  let pathPtr: usize = fqnPtr;
  let pathLen: i32 = fqnLen;

  // Strip optional `domain::path` or `domain//path`
  for (let i: i32 = 0; i + 2 <= fqnLen; i++) {
    let c0: i32 = load<u8>(fqnPtr + (i as usize)) as i32;
    let c1: i32 = load<u8>(fqnPtr + ((i + 1) as usize)) as i32;
    if ((c0 == 58 && c1 == 58) || (c0 == 47 && c1 == 47)) {
      let parsedDom: i32 = parseDomainPrefix(fqnPtr, i);
      if (parsedDom >= 0) {
        domain = parsedDom;
        pathPtr = fqnPtr + ((i + 2) as usize);
        pathLen = fqnLen - (i + 2);
      }
      break;
    }
    if (c0 == 46) break;
  }

  wsEnsureFqnIndexed(wsPtr, pathPtr, pathLen);

  // 1. Exact FQN / exact name match
  for (let i: i32 = 0; i < ws.symbolCount; i++) {
    let s: WsSymbol = wsSymAt(ws, i);
    if (s.used == 0) continue;
    if (domain >= 0 && s.domainId != domain) continue;
    if (s.fqnOff >= 0 && sliceEq(ws.strSlabPtr + (s.fqnOff as usize), s.fqnLen, pathPtr, pathLen)) {
      return s.id;
    }
    if (s.nameOff >= 0 && sliceEq(ws.strSlabPtr + (s.nameOff as usize), s.nameLen, pathPtr, pathLen)) {
      return s.id;
    }
  }

  // 2. Hierarchical segment walk (`A.B.C` or `A::B::C`)
  let segStarts: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
  let segLens: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
  let segCnt: i32 = 0;
  let pos: i32 = 0;
  while (pos < pathLen && segCnt < 32) {
    let st: i32 = pos;
    while (pos < pathLen) {
      let c: i32 = load<u8>(pathPtr + (pos as usize)) as i32;
      if (c == 46 || (c == 58 && pos + 1 < pathLen && (load<u8>(pathPtr + ((pos + 1) as usize)) as i32) == 58)) {
        break;
      }
      pos += 1;
    }
    if (pos > st) {
      segStarts[segCnt] = st;
      segLens[segCnt] = pos - st;
      segCnt += 1;
    }
    if (pos < pathLen) {
      let c: i32 = load<u8>(pathPtr + (pos as usize)) as i32;
      pos += (c == 58 ? 2 : 1);
    }
  }
  if (segCnt == 0) return -1;

  for (let i: i32 = 0; i < ws.symbolCount; i++) {
    let cand: WsSymbol = wsSymAt(ws, i);
    if (cand.used == 0) continue;
    if (domain >= 0 && cand.domainId != domain) continue;
    if (cand.nameOff < 0 || !sliceEq(ws.strSlabPtr + (cand.nameOff as usize), cand.nameLen, pathPtr + (segStarts[0] as usize), segLens[0])) {
      continue;
    }
    let curId: i32 = cand.id;
    let ok: bool = true;
    for (let si: i32 = 1; si < segCnt; si++) {
      let nxt: i32 = findChildByName(ws, curId, pathPtr + (segStarts[si] as usize), segLens[si], domain);
      if (nxt < 0) {
        ok = false;
        break;
      }
      curId = nxt;
    }
    if (ok) return curId;
  }
  return -1;
}
