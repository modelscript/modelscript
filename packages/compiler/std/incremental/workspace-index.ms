// SPDX-License-Identifier: AGPL-3.0-or-later
// GC-free Linear-Memory Workspace Symbol Index, Symbol-Level Diffing,
// Polyglot Cross-Domain Resolution, Correspondence Slots, & Lazy FQN Indexing.
// Ported from `packages/runtime/src/workspace/query_engine/{invalidation,polyglot_resolution,cst_access}.ts`.
import { stdAlloc, stdArenaMark, stdArenaReset, sliceEq } from "../alloc/arena";
import {
  QUERY_DUR_HIGH,
  QUERY_DUR_LOW,
  queryBumpStructureRevision,
  queryGetDomainDurability,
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
const WS_INIT_HASH_CAP: i32 = 1024;
const WS_MAX_CORR_LINKS: i32 = 256;
const WS_MAX_LAZY: i32 = 64;
const WS_INIT_VIRTUALS: i32 = 128;
const WS_INIT_DOCS: i32 = 64;
const WS_MAX_RESOURCES: i32 = 256;
const WS_INIT_TAX: i32 = 128;

export struct WsDocSlot {
  used: i32;
  resourceId: i32;
  srcPtr: usize;
  srcLen: i32;
  arenaPtr: usize;
  rootId: i32;
}

export struct WsTaxEntry {
  used: i32;
  symId: i32;
  parentTaxId: i32;
}

struct WsCstNodeView {
  kind: i32;
  start: i32;
  end: i32;
  firstChild: i32;
  lastChild: i32;
  nextSibling: i32;
  fieldId: i32;
}

struct WsCstArenaView {
  nodesPtr: usize;
  nodeCount: i32;
  nodeCap: i32;
  srcPtr: usize;
  srcLen: i32;
}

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
  structFp: i32;
  corrSlot: i32;
  traitsMask: i32;
}

export struct WsVirtualSym {
  used: i32;
  virtId: i32;
  baseSymId: i32;
  argsHash: i32;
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
  liveSymbolCount: i32;
  symHashPtr: usize;
  symHashCap: i32;
  nameHashPtr: usize;
  nameHashCap: i32;
  nextByNamePtr: usize;
  strSlabPtr: usize;
  strSlabOff: i32;
  strSlabCap: i32;
  corrLinksPtr: usize;
  corrLinkCount: i32;
  lazyPtr: usize;
  lazyCount: i32;
  nextLazySeq: i32;
  virtualsPtr: usize;
  virtualCount: i32;
  virtualCap: i32;
  nextVirtualId: i32;
  docsPtr: usize;
  docCount: i32;
  docCap: i32;
  docHashPtr: usize;
  docHashCap: i32;
  resDurPtr: usize;
  taxPtr: usize;
  taxCount: i32;
  taxCap: i32;
  taxHashPtr: usize;
  taxHashCap: i32;
  packScratchPtr: usize;
  lastChanged: i32;
  lastUnchanged: i32;
  lastRemoved: i32;
  lastStructuralChanged: i32;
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

function wsVirtualAt(ws: WorkspaceIndex, idx: i32): WsVirtualSym {
  return changetype<WsVirtualSym>(ws.virtualsPtr + ((idx * sizeof(WsVirtualSym)) as usize));
}

function wsDocAt(ws: WorkspaceIndex, idx: i32): WsDocSlot {
  return changetype<WsDocSlot>(ws.docsPtr + ((idx * sizeof(WsDocSlot)) as usize));
}

function wsTaxAt(ws: WorkspaceIndex, idx: i32): WsTaxEntry {
  return changetype<WsTaxEntry>(ws.taxPtr + ((idx * sizeof(WsTaxEntry)) as usize));
}

function wsZeroI32(p: usize, count: i32, val: i32): void {
  let arr: ptr<i32> = p as ptr<i32>;
  for (let i: i32 = 0; i < count; i++) arr[i] = val;
}

function wsFindSlotById(ws: WorkspaceIndex, symId: i32): i32 {
  let cap: i32 = ws.symHashCap;
  let mask: i32 = cap - 1;
  let tbl: ptr<i32> = ws.symHashPtr as ptr<i32>;
  let slot: i32 = (symId * 2654435761) & mask;
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32 = tbl[slot];
    if (e == 0) return -1;
    if (e > 0) {
      let idx: i32 = e - 1;
      let s: WsSymbol = wsSymAt(ws, idx);
      if (s.used != 0 && s.id == symId) return idx;
    }
    slot = (slot + 1) & mask;
  }
  return -1;
}

function wsHashInsertSym(ws: WorkspaceIndex, symId: i32, idx: i32): void {
  let cap: i32 = ws.symHashCap;
  let mask: i32 = cap - 1;
  let tbl: ptr<i32> = ws.symHashPtr as ptr<i32>;
  let slot: i32 = (symId * 2654435761) & mask;
  let firstTomb: i32 = -1;
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32 = tbl[slot];
    if (e == 0) {
      tbl[firstTomb >= 0 ? firstTomb : slot] = idx + 1;
      return;
    }
    if (e < 0) {
      if (firstTomb < 0) firstTomb = slot;
    } else if (e - 1 == idx) {
      return;
    } else {
      let cur: WsSymbol = wsSymAt(ws, e - 1);
      if (cur.used != 0 && cur.id == symId) {
        tbl[slot] = idx + 1;
        return;
      }
    }
    slot = (slot + 1) & mask;
  }
  if (firstTomb >= 0) tbl[firstTomb] = idx + 1;
}

function wsHashDeleteSym(ws: WorkspaceIndex, symId: i32): void {
  let cap: i32 = ws.symHashCap;
  let mask: i32 = cap - 1;
  let tbl: ptr<i32> = ws.symHashPtr as ptr<i32>;
  let slot: i32 = (symId * 2654435761) & mask;
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32 = tbl[slot];
    if (e == 0) return;
    if (e > 0) {
      let cur: WsSymbol = wsSymAt(ws, e - 1);
      if (cur.id == symId) {
        tbl[slot] = -1;
        return;
      }
    }
    slot = (slot + 1) & mask;
  }
}

function wsHashInsertName(ws: WorkspaceIndex, idx: i32): void {
  let s: WsSymbol = wsSymAt(ws, idx);
  if (s.used == 0 || s.nameOff < 0 || s.nameLen <= 0) return;
  let h: i32 = queryHashLo(ws.strSlabPtr + (s.nameOff as usize), s.nameLen);
  let bucket: i32 = h & (ws.nameHashCap - 1);
  let heads: ptr<i32> = ws.nameHashPtr as ptr<i32>;
  let nexts: ptr<i32> = ws.nextByNamePtr as ptr<i32>;
  nexts[idx] = heads[bucket];
  heads[bucket] = idx;
}

function wsRebuildHashes(ws: WorkspaceIndex): void {
  wsZeroI32(ws.symHashPtr, ws.symHashCap, 0);
  wsZeroI32(ws.nameHashPtr, ws.nameHashCap, -1);
  wsZeroI32(ws.nextByNamePtr, ws.symbolCap, -1);
  let live: i32 = 0;
  for (let i: i32 = 0; i < ws.symbolCount; i++) {
    let s: WsSymbol = wsSymAt(ws, i);
    if (s.used != 0) {
      live += 1;
      wsHashInsertSym(ws, s.id, i);
      wsHashInsertName(ws, i);
    }
  }
  ws.liveSymbolCount = live;
}

function wsGrowSymbols(ws: WorkspaceIndex): void {
  let newCap: i32 = ws.symbolCap * 2;
  let newSyms: usize = stdAlloc(newCap * sizeof(WsSymbol));
  let oldBytes: i32 = ws.symbolCount * sizeof(WsSymbol);
  for (let i: i32 = 0; i < oldBytes; i++) {
    store<u8>(newSyms + (i as usize), load<u8>(ws.symbolsPtr + (i as usize)));
  }
  ws.symbolsPtr = newSyms;
  ws.symbolCap = newCap;
  ws.symHashCap = newCap * 2;
  ws.symHashPtr = stdAlloc(ws.symHashCap * 4);
  ws.nameHashCap = newCap * 2;
  ws.nameHashPtr = stdAlloc(ws.nameHashCap * 4);
  ws.nextByNamePtr = stdAlloc(newCap * 4);
  wsRebuildHashes(ws);
}

export function wsCompactStrings(wsPtr: usize): i32 {
  if (wsPtr == 0) return 0;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  let mark: usize = stdArenaMark();
  let tmpPtr: usize = stdAlloc(ws.strSlabCap);
  let newOff: i32 = 0;

  for (let i: i32 = 0; i < ws.symbolCount; i++) {
    let s: WsSymbol = wsSymAt(ws, i);
    if (s.used == 0) continue;
    if (s.nameOff >= 0 && s.nameLen > 0 && newOff + s.nameLen + 1 <= ws.strSlabCap) {
      for (let k: i32 = 0; k < s.nameLen; k++) {
        store<u8>(tmpPtr + ((newOff + k) as usize), load<u8>(ws.strSlabPtr + ((s.nameOff + k) as usize)));
      }
      store<u8>(tmpPtr + ((newOff + s.nameLen) as usize), 0);
      s.nameOff = newOff;
      newOff += s.nameLen + 1;
    }
    if (s.fqnOff >= 0 && s.fqnLen > 0 && newOff + s.fqnLen + 1 <= ws.strSlabCap) {
      for (let k: i32 = 0; k < s.fqnLen; k++) {
        store<u8>(tmpPtr + ((newOff + k) as usize), load<u8>(ws.strSlabPtr + ((s.fqnOff + k) as usize)));
      }
      store<u8>(tmpPtr + ((newOff + s.fqnLen) as usize), 0);
      s.fqnOff = newOff;
      newOff += s.fqnLen + 1;
    }
  }
  for (let i: i32 = 0; i < ws.lazyCount; i++) {
    let lz: WsLazyLoader = wsLazyAt(ws, i);
    if (lz.used != 0 && lz.prefixOff >= 0 && lz.prefixLen > 0 && newOff + lz.prefixLen + 1 <= ws.strSlabCap) {
      for (let k: i32 = 0; k < lz.prefixLen; k++) {
        store<u8>(tmpPtr + ((newOff + k) as usize), load<u8>(ws.strSlabPtr + ((lz.prefixOff + k) as usize)));
      }
      store<u8>(tmpPtr + ((newOff + lz.prefixLen) as usize), 0);
      lz.prefixOff = newOff;
      newOff += lz.prefixLen + 1;
    }
  }

  for (let i: i32 = 0; i < newOff; i++) {
    store<u8>(ws.strSlabPtr + (i as usize), load<u8>(tmpPtr + (i as usize)));
  }
  ws.strSlabOff = newOff;
  stdArenaReset(mark);
  return newOff;
}

function wsInternStr(ws: WorkspaceIndex, ptr: usize, len: i32): i32 {
  if (ptr == 0 || len <= 0) return -1;
  if (ws.strSlabOff + len + 1 > ws.strSlabCap) {
    wsCompactStrings(ws as usize);
  }
  if (ws.strSlabOff + len + 1 > ws.strSlabCap) {
    let newCap: i32 = ws.strSlabCap * 2;
    while (newCap < ws.strSlabOff + len + 1) newCap *= 2;
    let newSlab: usize = stdAlloc(newCap);
    for (let i: i32 = 0; i < ws.strSlabOff; i++) {
      store<u8>(newSlab + (i as usize), load<u8>(ws.strSlabPtr + (i as usize)));
    }
    ws.strSlabPtr = newSlab;
    ws.strSlabCap = newCap;
  }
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
  ws.liveSymbolCount = 0;
  ws.symHashCap = WS_INIT_HASH_CAP;
  ws.symHashPtr = stdAlloc(WS_INIT_HASH_CAP * 4);
  wsZeroI32(ws.symHashPtr, WS_INIT_HASH_CAP, 0);
  ws.nameHashCap = WS_INIT_HASH_CAP;
  ws.nameHashPtr = stdAlloc(WS_INIT_HASH_CAP * 4);
  wsZeroI32(ws.nameHashPtr, WS_INIT_HASH_CAP, -1);
  ws.nextByNamePtr = stdAlloc(WS_MAX_SYMBOLS * 4);
  wsZeroI32(ws.nextByNamePtr, WS_MAX_SYMBOLS, -1);
  ws.strSlabCap = cap;
  ws.strSlabPtr = stdAlloc(cap);
  ws.strSlabOff = 0;
  ws.corrLinksPtr = stdAlloc(WS_MAX_CORR_LINKS * sizeof(WsCorrLink));
  ws.corrLinkCount = 0;
  ws.lazyPtr = stdAlloc(WS_MAX_LAZY * sizeof(WsLazyLoader));
  ws.lazyCount = 0;
  ws.nextLazySeq = 0;
  ws.virtualCap = WS_INIT_VIRTUALS;
  ws.virtualsPtr = stdAlloc(WS_INIT_VIRTUALS * sizeof(WsVirtualSym));
  ws.virtualCount = 0;
  ws.nextVirtualId = -1;
  ws.docCap = WS_INIT_DOCS;
  ws.docsPtr = stdAlloc(WS_INIT_DOCS * sizeof(WsDocSlot));
  ws.docCount = 0;
  ws.docHashCap = WS_INIT_DOCS * 2;
  ws.docHashPtr = stdAlloc(ws.docHashCap * 4);
  wsZeroI32(ws.docHashPtr, ws.docHashCap, 0);
  ws.resDurPtr = stdAlloc(WS_MAX_RESOURCES * 4);
  wsZeroI32(ws.resDurPtr, WS_MAX_RESOURCES, -1);
  ws.taxCap = WS_INIT_TAX;
  ws.taxPtr = stdAlloc(WS_INIT_TAX * sizeof(WsTaxEntry));
  ws.taxCount = 0;
  ws.taxHashCap = WS_INIT_TAX * 2;
  ws.taxHashPtr = stdAlloc(ws.taxHashCap * 4);
  wsZeroI32(ws.taxHashPtr, ws.taxHashCap, 0);
  ws.packScratchPtr = stdAlloc(16);
  ws.lastChanged = 0;
  ws.lastUnchanged = 0;
  ws.lastRemoved = 0;
  ws.lastStructuralChanged = 0;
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
  let idx: i32 = wsFindSlotById(ws, symId);
  return idx >= 0 ? (wsSymAt(ws, idx) as usize) : 0;
}

export function wsSymbolCount(wsPtr: usize): i32 {
  if (wsPtr == 0) return 0;
  return changetype<WorkspaceIndex>(wsPtr).liveSymbolCount;
}

export function wsSymbolAtIndex(wsPtr: usize, idx: i32): usize {
  if (wsPtr == 0 || idx < 0) return 0;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  if (idx >= ws.symbolCount) return 0;
  let s: WsSymbol = wsSymAt(ws, idx);
  return s.used != 0 ? (s as usize) : 0;
}

function wsComputeStructuralFingerprint(
  parentId: i32,
  domainId: i32,
  resourceId: i32,
  ruleKind: i32,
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
  h = (h ^ metaHash) * 16777619;
  if (namePtr != 0 && nameLen > 0) h = (h ^ queryHashLo(namePtr, nameLen)) * 16777619;
  if (fqnPtr != 0 && fqnLen > 0) h = (h ^ queryHashLo(fqnPtr, fqnLen)) * 16777619;
  return h == 0 ? 1 : h;
}

function wsHashRemoveName(ws: WorkspaceIndex, idx: i32): void {
  let s: WsSymbol = wsSymAt(ws, idx);
  if (s.nameOff < 0 || s.nameLen <= 0) return;
  let h: i32 = queryHashLo(ws.strSlabPtr + (s.nameOff as usize), s.nameLen);
  let bucket: i32 = h & (ws.nameHashCap - 1);
  let heads: ptr<i32> = ws.nameHashPtr as ptr<i32>;
  let nexts: ptr<i32> = ws.nextByNamePtr as ptr<i32>;
  let cur: i32 = heads[bucket];
  let prev: i32 = -1;
  while (cur >= 0) {
    if (cur == idx) {
      if (prev < 0) heads[bucket] = nexts[cur];
      else nexts[prev] = nexts[cur];
      nexts[cur] = -1;
      return;
    }
    prev = cur;
    cur = nexts[cur];
  }
}

function wsInvalidateVirtualsForBase(ws: WorkspaceIndex, baseSymId: i32, remove: bool): void {
  if (ws.dbPtr == 0) return;
  for (let i: i32 = 0; i < ws.virtualCount; i++) {
    let v: WsVirtualSym = wsVirtualAt(ws, i);
    if (v.used != 0 && v.baseSymId == baseSymId) {
      if (remove) {
        queryRemoveInput(ws.dbPtr, v.virtId);
        v.used = 0;
      } else {
        store<i32>(ws.packScratchPtr, baseSymId);
        store<i32>(ws.packScratchPtr + 4, v.argsHash);
        store<i32>(ws.packScratchPtr + 8, ws.lastChanged + ws.lastStructuralChanged + 1);
        store<i32>(ws.packScratchPtr + 12, 0);
        querySetInput(ws.dbPtr, v.virtId, ws.packScratchPtr, 16, QUERY_DUR_LOW);
      }
    }
  }
}

export function wsBeginResourceUpdate(wsPtr: usize, resourceId: i32): void {
  if (wsPtr == 0) return;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  ws.lastChanged = 0;
  ws.lastUnchanged = 0;
  ws.lastRemoved = 0;
  ws.lastStructuralChanged = 0;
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
  let sfp: i32 = wsComputeStructuralFingerprint(
    parentId, domainId, resourceId, ruleKind, namePtr, nameLen, fqnPtr, fqnLen, metaHash
  );

  let existing: i32 = wsFindSlotById(ws, symId);
  let isNew: bool = existing < 0;
  let isStructural: bool = isNew;

  if (existing >= 0) {
    let es: WsSymbol = wsSymAt(ws, existing);
    es.seen = 1;
    if (es.fingerprint == fp) {
      ws.lastUnchanged += 1;
      return 0;
    }
    if (es.structFp != sfp) {
      isStructural = true;
    }
    wsHashRemoveName(ws, existing);
    // Name might have changed -> invalidate old & new name dependencies in QueryDb
    if (ws.dbPtr != 0 && es.nameOff >= 0 && es.nameLen > 0) {
      queryInvalidateByName(ws.dbPtr, ws.strSlabPtr + (es.nameOff as usize), es.nameLen);
    }
  } else {
    let freeSlot: i32 = -1;
    for (let i: i32 = 0; i < ws.symbolCount; i++) {
      if (wsSymAt(ws, i).used == 0) {
        freeSlot = i;
        break;
      }
    }
    if (freeSlot >= 0) {
      existing = freeSlot;
    } else {
      if (ws.symbolCount >= ws.symbolCap) wsGrowSymbols(ws);
      existing = ws.symbolCount;
      ws.symbolCount += 1;
    }
    ws.liveSymbolCount += 1;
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
  s.structFp = sfp;

  wsHashInsertSym(ws, symId, existing);
  wsHashInsertName(ws, existing);

  if (ws.dbPtr != 0) {
    let effDur: i32 = durability;
    if (effDur < 0 && resourceId >= 0 && resourceId < WS_MAX_RESOURCES) {
      effDur = (ws.resDurPtr as ptr<i32>)[resourceId];
    }
    if (effDur < 0) {
      effDur = queryGetDomainDurability(ws.dbPtr, domainId);
    }
    if (effDur < 0) effDur = QUERY_DUR_LOW;
    let pack: usize = ws.packScratchPtr;
    store<i32>(pack, fp);
    store<i32>(pack + 4, startOffset);
    store<i32>(pack + 8, endOffset);
    store<i32>(pack + 12, metaHash);
    querySetInput(ws.dbPtr, symId, pack, 16, effDur);
    if (namePtr != 0 && nameLen > 0) {
      queryInvalidateByName(ws.dbPtr, namePtr, nameLen);
    }
    if (isStructural) {
      queryBumpStructureRevision(ws.dbPtr);
    }
    wsInvalidateVirtualsForBase(ws, symId, false);
  }
  ws.lastChanged += 1;
  if (isStructural) ws.lastStructuralChanged += 1;
  return 1;
}

export function wsFinishResourceUpdate(wsPtr: usize, resourceId: i32): i32 {
  if (wsPtr == 0) return 0;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  let removed: i32 = 0;
  for (let i: i32 = 0; i < ws.symbolCount; i++) {
    let s: WsSymbol = wsSymAt(ws, i);
    if (s.used != 0 && s.resourceId == resourceId && s.seen == 0) {
      wsHashRemoveName(ws, i);
      wsHashDeleteSym(ws, s.id);
      if (ws.dbPtr != 0) {
        queryRemoveInput(ws.dbPtr, s.id);
        if (s.nameOff >= 0 && s.nameLen > 0) {
          queryInvalidateByName(ws.dbPtr, ws.strSlabPtr + (s.nameOff as usize), s.nameLen);
        }
        wsInvalidateVirtualsForBase(ws, s.id, true);
      }
      s.used = 0;
      if (ws.liveSymbolCount > 0) ws.liveSymbolCount -= 1;
      removed += 1;
    }
  }
  if (removed > 0 && ws.dbPtr != 0) {
    queryBumpStructureRevision(ws.dbPtr);
    ws.lastStructuralChanged += removed;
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

export function wsLastStructuralChangedCount(wsPtr: usize): i32 {
  return wsPtr == 0 ? 0 : changetype<WorkspaceIndex>(wsPtr).lastStructuralChanged;
}

export function wsSpecializeSymbol(wsPtr: usize, baseSymId: i32, argsHash: i32): i32 {
  if (wsPtr == 0 || baseSymId <= 0) return 0;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  for (let i: i32 = 0; i < ws.virtualCount; i++) {
    let v: WsVirtualSym = wsVirtualAt(ws, i);
    if (v.used != 0 && v.baseSymId == baseSymId && v.argsHash == argsHash) {
      return v.virtId;
    }
  }
  if (ws.virtualCount >= ws.virtualCap) {
    let newCap: i32 = ws.virtualCap * 2;
    let newBuf: usize = stdAlloc(newCap * sizeof(WsVirtualSym));
    let oldBytes: i32 = ws.virtualCount * sizeof(WsVirtualSym);
    for (let i: i32 = 0; i < oldBytes; i++) {
      store<u8>(newBuf + (i as usize), load<u8>(ws.virtualsPtr + (i as usize)));
    }
    ws.virtualsPtr = newBuf;
    ws.virtualCap = newCap;
  }
  let virtId: i32 = ws.nextVirtualId;
  ws.nextVirtualId -= 1;
  let v: WsVirtualSym = wsVirtualAt(ws, ws.virtualCount);
  v.used = 1;
  v.virtId = virtId;
  v.baseSymId = baseSymId;
  v.argsHash = argsHash;
  ws.virtualCount += 1;
  if (ws.dbPtr != 0) {
    store<i32>(ws.packScratchPtr, baseSymId);
    store<i32>(ws.packScratchPtr + 4, argsHash);
    store<i32>(ws.packScratchPtr + 8, 1);
    store<i32>(ws.packScratchPtr + 12, 0);
    querySetInput(ws.dbPtr, virtId, ws.packScratchPtr, 16, QUERY_DUR_LOW);
  }
  return virtId;
}

export function wsVirtualBase(wsPtr: usize, virtId: i32): i32 {
  if (wsPtr == 0 || virtId >= 0) return 0;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  for (let i: i32 = 0; i < ws.virtualCount; i++) {
    let v: WsVirtualSym = wsVirtualAt(ws, i);
    if (v.used != 0 && v.virtId == virtId) return v.baseSymId;
  }
  return 0;
}

export function wsVirtualArgsHash(wsPtr: usize, virtId: i32): i32 {
  if (wsPtr == 0 || virtId >= 0) return 0;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  for (let i: i32 = 0; i < ws.virtualCount; i++) {
    let v: WsVirtualSym = wsVirtualAt(ws, i);
    if (v.used != 0 && v.virtId == virtId) return v.argsHash;
  }
  return 0;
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

  // 1a. O(1) Exact name match via nameHashPtr
  let nameHeads: ptr<i32> = ws.nameHashPtr as ptr<i32>;
  let nameNexts: ptr<i32> = ws.nextByNamePtr as ptr<i32>;
  let pathBucket: i32 = queryHashLo(pathPtr, pathLen) & (ws.nameHashCap - 1);
  let nc: i32 = nameHeads[pathBucket];
  while (nc >= 0) {
    let s: WsSymbol = wsSymAt(ws, nc);
    if (
      s.used != 0 &&
      (domain < 0 || s.domainId == domain) &&
      s.nameOff >= 0 &&
      sliceEq(ws.strSlabPtr + (s.nameOff as usize), s.nameLen, pathPtr, pathLen)
    ) {
      return s.id;
    }
    nc = nameNexts[nc];
  }

  // 1b. Exact FQN match
  for (let i: i32 = 0; i < ws.symbolCount; i++) {
    let s: WsSymbol = wsSymAt(ws, i);
    if (s.used == 0) continue;
    if (domain >= 0 && s.domainId != domain) continue;
    if (s.fqnOff >= 0 && sliceEq(ws.strSlabPtr + (s.fqnOff as usize), s.fqnLen, pathPtr, pathLen)) {
      return s.id;
    }
  }

  // 2. Hierarchical segment walk (`A.B.C` or `A::B::C`)
  let mark: usize = stdArenaMark();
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
  if (segCnt == 0) {
    stdArenaReset(mark);
    return -1;
  }

  let rootBucket: i32 = queryHashLo(pathPtr + (segStarts[0] as usize), segLens[0]) & (ws.nameHashCap - 1);
  let rc: i32 = nameHeads[rootBucket];
  while (rc >= 0) {
    let cand: WsSymbol = wsSymAt(ws, rc);
    if (
      cand.used != 0 &&
      (domain < 0 || cand.domainId == domain) &&
      cand.nameOff >= 0 &&
      sliceEq(ws.strSlabPtr + (cand.nameOff as usize), cand.nameLen, pathPtr + (segStarts[0] as usize), segLens[0])
    ) {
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
      if (ok) {
        stdArenaReset(mark);
        return curId;
      }
    }
    rc = nameNexts[rc];
  }
  stdArenaReset(mark);
  return -1;
}

// ---------------------------------------------------------------------------
// Resource Durability, Document/CST Backing Store, & Taxonomy Registry
// ---------------------------------------------------------------------------

export function wsSetResourceDurability(wsPtr: usize, resourceId: i32, durability: i32): void {
  if (wsPtr == 0 || resourceId < 0 || resourceId >= WS_MAX_RESOURCES) return;
  (changetype<WorkspaceIndex>(wsPtr).resDurPtr as ptr<i32>)[resourceId] = durability;
}

export function wsGetResourceDurability(wsPtr: usize, resourceId: i32): i32 {
  if (wsPtr == 0 || resourceId < 0 || resourceId >= WS_MAX_RESOURCES) return QUERY_DUR_LOW;
  let d: i32 = (changetype<WorkspaceIndex>(wsPtr).resDurPtr as ptr<i32>)[resourceId];
  return d >= 0 ? d : QUERY_DUR_LOW;
}

function wsDocHashInsert(ws: WorkspaceIndex, resourceId: i32, idx: i32): void {
  let cap: i32 = ws.docHashCap;
  let mask: i32 = cap - 1;
  let tbl: ptr<i32> = ws.docHashPtr as ptr<i32>;
  let slot: i32 = (resourceId * 2654435761) & mask;
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32 = tbl[slot];
    if (e == 0 || e - 1 == idx) {
      tbl[slot] = idx + 1;
      return;
    }
    slot = (slot + 1) & mask;
  }
}

function wsFindDoc(ws: WorkspaceIndex, resourceId: i32): i32 {
  let cap: i32 = ws.docHashCap;
  let mask: i32 = cap - 1;
  let tbl: ptr<i32> = ws.docHashPtr as ptr<i32>;
  let slot: i32 = (resourceId * 2654435761) & mask;
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32 = tbl[slot];
    if (e == 0) return -1;
    let d: WsDocSlot = wsDocAt(ws, e - 1);
    if (d.used != 0 && d.resourceId == resourceId) return e - 1;
    slot = (slot + 1) & mask;
  }
  return -1;
}

export function wsRegisterDocument(
  wsPtr: usize,
  resourceId: i32,
  srcPtr: usize,
  srcLen: i32,
  arenaPtr: usize,
  rootId: i32
): i32 {
  if (wsPtr == 0 || resourceId < 0) return -1;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  let idx: i32 = wsFindDoc(ws, resourceId);
  if (idx < 0) {
    if (ws.docCount >= ws.docCap) {
      let newCap: i32 = ws.docCap * 2;
      let newBuf: usize = stdAlloc(newCap * sizeof(WsDocSlot));
      let oldBytes: i32 = ws.docCount * sizeof(WsDocSlot);
      for (let i: i32 = 0; i < oldBytes; i++) {
        store<u8>(newBuf + (i as usize), load<u8>(ws.docsPtr + (i as usize)));
      }
      ws.docsPtr = newBuf;
      ws.docCap = newCap;
      ws.docHashCap = newCap * 2;
      ws.docHashPtr = stdAlloc(ws.docHashCap * 4);
      wsZeroI32(ws.docHashPtr, ws.docHashCap, 0);
      for (let i: i32 = 0; i < ws.docCount; i++) {
        let d0: WsDocSlot = wsDocAt(ws, i);
        if (d0.used != 0) wsDocHashInsert(ws, d0.resourceId, i);
      }
    }
    idx = ws.docCount;
    ws.docCount += 1;
  }
  let d: WsDocSlot = wsDocAt(ws, idx);
  d.used = 1;
  d.resourceId = resourceId;
  d.srcPtr = srcPtr;
  d.srcLen = srcLen;
  d.arenaPtr = arenaPtr;
  d.rootId = rootId;
  wsDocHashInsert(ws, resourceId, idx);
  return idx;
}

export function wsGetCstText(
  wsPtr: usize,
  symId: i32,
  startOff: i32,
  endOff: i32,
  outPtrPtr: ptr<usize>,
  outLenPtr: ptr<i32>
): i32 {
  if (wsPtr == 0 || outPtrPtr == 0 || outLenPtr == 0) return 0;
  let sp: usize = wsGetSymbolById(wsPtr, symId);
  if (sp == 0) return 0;
  let sym: WsSymbol = changetype<WsSymbol>(sp);
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  let dIdx: i32 = wsFindDoc(ws, sym.resourceId);
  if (dIdx < 0) return 0;
  let doc: WsDocSlot = wsDocAt(ws, dIdx);
  if (doc.srcPtr == 0 || doc.srcLen <= 0) return 0;
  let st: i32 = startOff >= 0 ? startOff : sym.startOffset;
  let en: i32 = endOff >= 0 ? endOff : sym.endOffset;
  if (st < 0) st = 0;
  if (en > doc.srcLen) en = doc.srcLen;
  if (en < st) en = st;
  outPtrPtr[0] = doc.srcPtr + (st as usize);
  outLenPtr[0] = en - st;
  return 1;
}

function wsFindEnclosingCstNodeRec(
  arena: WsCstArenaView,
  nodeId: i32,
  startOff: i32,
  endOff: i32,
  depth: i32
): i32 {
  if (nodeId < 0 || nodeId >= arena.nodeCount || depth > 256) return -1;
  let n: WsCstNodeView = changetype<WsCstNodeView>(arena.nodesPtr + ((nodeId * 28) as usize));
  if (n.start > startOff || n.end < endOff) return -1;
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    let found: i32 = wsFindEnclosingCstNodeRec(arena, ch, startOff, endOff, depth + 1);
    if (found >= 0) return found;
    ch = changetype<WsCstNodeView>(arena.nodesPtr + ((ch * 28) as usize)).nextSibling;
  }
  return nodeId;
}

export function wsGetCstNodeRange(wsPtr: usize, symId: i32, startOff: i32, endOff: i32): i32 {
  if (wsPtr == 0) return -1;
  let sp: usize = wsGetSymbolById(wsPtr, symId);
  if (sp == 0) return -1;
  let sym: WsSymbol = changetype<WsSymbol>(sp);
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  let dIdx: i32 = wsFindDoc(ws, sym.resourceId);
  if (dIdx < 0) return -1;
  let doc: WsDocSlot = wsDocAt(ws, dIdx);
  if (doc.arenaPtr == 0 || doc.rootId < 0) return -1;
  let st: i32 = startOff >= 0 ? startOff : sym.startOffset;
  let en: i32 = endOff >= 0 ? endOff : sym.endOffset;
  let arena: WsCstArenaView = changetype<WsCstArenaView>(doc.arenaPtr);
  return wsFindEnclosingCstNodeRec(arena, doc.rootId, st, en, 0);
}

function wsTaxHashInsert(ws: WorkspaceIndex, symId: i32, idx: i32): void {
  let cap: i32 = ws.taxHashCap;
  let mask: i32 = cap - 1;
  let tbl: ptr<i32> = ws.taxHashPtr as ptr<i32>;
  let slot: i32 = (symId * 2654435761) & mask;
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32 = tbl[slot];
    if (e == 0 || e - 1 == idx) {
      tbl[slot] = idx + 1;
      return;
    }
    slot = (slot + 1) & mask;
  }
}

function wsFindTaxIdx(ws: WorkspaceIndex, symId: i32): i32 {
  let cap: i32 = ws.taxHashCap;
  let mask: i32 = cap - 1;
  let tbl: ptr<i32> = ws.taxHashPtr as ptr<i32>;
  let slot: i32 = (symId * 2654435761) & mask;
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32 = tbl[slot];
    if (e == 0) return -1;
    let t: WsTaxEntry = wsTaxAt(ws, e - 1);
    if (t.used != 0 && t.symId == symId) return e - 1;
    slot = (slot + 1) & mask;
  }
  return -1;
}

export function wsRegisterTaxonomy(wsPtr: usize, symId: i32, parentTaxId: i32): i32 {
  if (wsPtr == 0 || symId <= 0) return -1;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  let existing: i32 = wsFindTaxIdx(ws, symId);
  if (existing >= 0) {
    wsTaxAt(ws, existing).parentTaxId = parentTaxId;
    return existing;
  }
  if (ws.taxCount >= ws.taxCap) {
    let newCap: i32 = ws.taxCap * 2;
    let newBuf: usize = stdAlloc(newCap * sizeof(WsTaxEntry));
    let oldBytes: i32 = ws.taxCount * sizeof(WsTaxEntry);
    for (let i: i32 = 0; i < oldBytes; i++) {
      store<u8>(newBuf + (i as usize), load<u8>(ws.taxPtr + (i as usize)));
    }
    ws.taxPtr = newBuf;
    ws.taxCap = newCap;
    ws.taxHashCap = newCap * 2;
    ws.taxHashPtr = stdAlloc(ws.taxHashCap * 4);
    wsZeroI32(ws.taxHashPtr, ws.taxHashCap, 0);
    for (let i: i32 = 0; i < ws.taxCount; i++) {
      let t0: WsTaxEntry = wsTaxAt(ws, i);
      if (t0.used != 0) wsTaxHashInsert(ws, t0.symId, i);
    }
  }
  let idx: i32 = ws.taxCount;
  let t: WsTaxEntry = wsTaxAt(ws, idx);
  t.used = 1;
  t.symId = symId;
  t.parentTaxId = parentTaxId;
  ws.taxCount += 1;
  wsTaxHashInsert(ws, symId, idx);
  return idx;
}

export function wsIsSubtypeOf(wsPtr: usize, subSymId: i32, superSymId: i32): i32 {
  if (wsPtr == 0 || subSymId <= 0 || superSymId <= 0) return 0;
  if (subSymId == superSymId) return 1;
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(wsPtr);
  let cur: i32 = subSymId;
  for (let hop: i32 = 0; hop < 32; hop++) {
    let tidx: i32 = wsFindTaxIdx(ws, cur);
    if (tidx < 0) return 0;
    let nextP: i32 = wsTaxAt(ws, tidx).parentTaxId;
    if (nextP <= 0) return 0;
    if (nextP == superSymId) return 1;
    cur = nextP;
  }
  return 0;
}
