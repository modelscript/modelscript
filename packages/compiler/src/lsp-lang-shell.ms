// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic TBLB+LEXT Language WASM Shell (patched by `msx build-lang` into `<name>.wasm`).
// Provides GLR parsing, CST error diagnostics, symbol auto-indexing, WorkspaceIndex lookup, & formatting.
import { alloc, arenaInit } from "../stage0/arena";
import { Buf, bufByte, bufBytes, bufI32, bufLen, bufNew, bufStr } from "./buf";
import { dslNewLexer, dslTokenize, LEX_IDENT } from "../dsl/automata";
import { cstIndexRootIntoWorkspace, cstSchemaAddDecl, cstSchemaNew } from "../dsl/cst-indexer";
import { glrParse, GlrTable } from "../dsl/glr-runtime";
import { CST_ERROR, CstArena, CstNode, cstNewArena, cstNodePtr } from "../dsl/linear-cst";
import { glrLoadTablesBlob, glrLoadTablesBlobLexer } from "../dsl/tables-blob";
import { unparseCst } from "../dsl/unparser";
import { queryNew } from "../std/incremental/query";
import {
  WS_DOMAIN_DEFAULT,
  WorkspaceIndex,
  WsSymbol,
  wsBeginResourceUpdate,
  wsFinishResourceUpdate,
  wsNew,
  wsResolvePolyglotSymbol,
  wsSymbolAtIndex,
  wsSymbolCount,
  wsUpsertSymbol,
} from "../std/incremental/workspace-index";

export const TBLB_LEN_ADDR: usize = 524284;
export const TBLB_DATA_ADDR: usize = 524288;
const MAX_LANG_FILES: i32 = 64;

struct LangFileSlot {
  fileId: i32;
  active: i32;
  srcPtr: usize;
  srcLen: i32;
  arenaPtr: usize;
  rootId: i32;
  errCount: i32;
}

let gInit: i32 = 0;
let gQdbPtr: usize = 0;
let gWsPtr: usize = 0;
let gSchemaPtr: usize = 0;
let gRegRuleCount: i32 = 0;
let gTblPtr: usize = 0;
let gTermMapPtr: usize = 0;
let gCachedBlobLen: i32 = 0;
let gFilesPtr: usize = 0;

function ensureShellInit(): void {
  arenaInit(32);
  if (gInit != 0) return;
  gInit = 1;
  gQdbPtr = queryNew(131072);
  gWsPtr = wsNew(gQdbPtr, 16384);
  gSchemaPtr = cstSchemaNew(64);
  gRegRuleCount = 0;
  gFilesPtr = alloc(MAX_LANG_FILES * sizeof(LangFileSlot));
  for (let i: i32 = 0; i < MAX_LANG_FILES; i++) {
    changetype<LangFileSlot>(gFilesPtr + ((i * sizeof(LangFileSlot)) as usize)).active = 0;
  }
}

function ensureTblLoaded(): bool {
  let blobLen: i32 = load<i32>(TBLB_LEN_ADDR);
  if (blobLen <= 0) return false;
  if (gTblPtr == 0 || gCachedBlobLen != blobLen) {
    let tmOut: usize = alloc(8);
    gTblPtr = glrLoadTablesBlob(TBLB_DATA_ADDR, blobLen, tmOut);
    if (gTblPtr == 0) return false;
    gTermMapPtr = load<usize>(tmOut);
    gCachedBlobLen = blobLen;
  }
  return true;
}

function slotByIdx(i: i32): LangFileSlot {
  return changetype<LangFileSlot>(gFilesPtr + ((i * sizeof(LangFileSlot)) as usize));
}

function findOrAllocFileSlot(fileId: i32, create: bool): usize {
  let freeIdx: i32 = -1;
  for (let i: i32 = 0; i < MAX_LANG_FILES; i++) {
    let s: LangFileSlot = slotByIdx(i);
    if (s.active != 0 && s.fileId == fileId) return gFilesPtr + ((i * sizeof(LangFileSlot)) as usize);
    if (s.active == 0 && freeIdx < 0) freeIdx = i;
  }
  if (!create || freeIdx < 0) return 0;
  let sp: usize = gFilesPtr + ((freeIdx * sizeof(LangFileSlot)) as usize);
  let sn: LangFileSlot = changetype<LangFileSlot>(sp);
  sn.fileId = fileId;
  sn.active = 1;
  sn.srcPtr = 0;
  sn.srcLen = 0;
  sn.arenaPtr = 0;
  sn.rootId = -1;
  sn.errCount = 0;
  return sp;
}

function copyArenaBytes(srcPtr: usize, len: i32): usize {
  let dst: usize = alloc(len + 1);
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(dst + (i as usize), load<u8>(srcPtr + (i as usize)));
  }
  store<u8>(dst + (len as usize), 0);
  return dst;
}

function countErrNodes(arenaPtr: usize, nid: i32, depth: i32): i32 {
  if (arenaPtr == 0 || nid < 0 || depth > 512) return 0;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nid));
  let cnt: i32 = n.kind == CST_ERROR ? 1 : 0;
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    cnt += countErrNodes(arenaPtr, ch, depth + 1);
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
  return cnt;
}

function collectErrJson(arenaPtr: usize, nid: i32, out: usize, firstPtr: usize, depth: i32): void {
  if (arenaPtr == 0 || nid < 0 || depth > 512) return;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nid));
  if (n.kind == CST_ERROR) {
    if (load<i32>(firstPtr) == 0) bufByte(out, 44);
    store<i32>(firstPtr, 0);
    bufStr(out, "{");
    bufByte(out, 34); bufStr(out, "start"); bufByte(out, 34); bufByte(out, 58); bufI32(out, n.start); bufByte(out, 44);
    bufByte(out, 34); bufStr(out, "end"); bufByte(out, 34); bufByte(out, 58); bufI32(out, n.end); bufByte(out, 44);
    bufByte(out, 34); bufStr(out, "message"); bufByte(out, 34); bufByte(out, 58);
    bufByte(out, 34); bufStr(out, "Syntax error"); bufByte(out, 34);
    bufByte(out, 125);
    return;
  }
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    collectErrJson(arenaPtr, ch, out, firstPtr, depth + 1);
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
}

function hashSlice(ptr: usize, len: i32): i32 {
  let h: i32 = 5381;
  for (let i: i32 = 0; i < len; i++) {
    h = (((h << 5) + h) ^ (load<u8>(ptr + (i as usize)) as i32)) & 0x7fffffff;
  }
  return h;
}

// Generic fallback indexer: indexes non-root CST nodes (`kind >= 100`) that directly hold a LEX_IDENT name.
function autoIndexGenericCst(arenaPtr: usize, rootId: i32, wsPtr: usize, resourceId: i32): i32 {
  let arena: CstArena = changetype<CstArena>(arenaPtr);
  if (arena.nodeCount <= 0 || rootId < 0) return 0;
  wsBeginResourceUpdate(wsPtr, resourceId);

  let stackCap: i32 = arena.nodeCount * 2 + 16;
  let stkNode: ptr<i32> = alloc(stackCap * 4) as ptr<i32>;
  let childScratch: ptr<i32> = alloc((arena.nodeCount + 8) * 4) as ptr<i32>;
  let sp: i32 = 1;
  stkNode[0] = rootId;
  let seqId: i32 = 1;
  let count: i32 = 0;

  while (sp > 0) {
    sp -= 1;
    let nid: i32 = stkNode[sp];
    if (nid < 0 || nid >= arena.nodeCount) continue;
    let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nid));
    if (n.kind == CST_ERROR) continue;

    if (nid != rootId && n.kind >= 100) {
      let c: i32 = n.firstChild;
      let identId: i32 = -1;
      while (c >= 0) {
        let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, c));
        if (cn.kind == LEX_IDENT && cn.end > cn.start) {
          identId = c;
          break;
        }
        c = cn.nextSibling;
      }
      if (identId >= 0) {
        let inn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, identId));
        let nPtr: usize = arena.srcPtr + (inn.start as usize);
        let nLen: i32 = inn.end - inn.start;
        let symId: i32 = (resourceId * 4096) + seqId;
        seqId += 1;
        let mh: i32 = hashSlice(nPtr, nLen) ^ (n.kind * 31) ^ ((n.end - n.start) * 17);
        wsUpsertSymbol(wsPtr, symId, 0, WS_DOMAIN_DEFAULT, resourceId, n.kind, n.start, n.end, nPtr, nLen, nPtr, nLen, mh, 1);
        count += 1;
      }
    }

    let cc: i32 = 0;
    let ch: i32 = n.firstChild;
    while (ch >= 0 && cc < arena.nodeCount + 8) {
      childScratch[cc] = ch;
      cc += 1;
      ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
    }
    for (let i: i32 = cc - 1; i >= 0 && sp < stackCap; i--) {
      stkNode[sp] = childScratch[i];
      sp += 1;
    }
  }

  wsFinishResourceUpdate(wsPtr, resourceId);
  return count;
}

function bufJsonBytes(out: usize, ptr: usize, len: i32): void {
  bufByte(out, 34);
  for (let i: i32 = 0; i < len; i++) {
    let ch: i32 = load<u8>(ptr + (i as usize)) as i32;
    if (ch == 34 || ch == 92) {
      bufByte(out, 92);
      bufByte(out, ch);
    } else if (ch >= 32) {
      bufByte(out, ch);
    }
  }
  bufByte(out, 34);
}

function copyBufOut(b: usize, outPtr: usize, outCap: i32): i32 {
  let ob: Buf = changetype<Buf>(b);
  let n: i32 = ob.len < outCap ? ob.len : outCap;
  for (let i: i32 = 0; i < n; i++) {
    store<u8>(outPtr + (i as usize), load<u8>((ob.data as usize) + (i as usize)));
  }
  return n;
}

export fn langAlloc(bytes: i32): usize {
  ensureShellInit();
  return alloc(bytes);
}

export fn langRegisterDeclRule(cstKind: i32, symRuleKind: i32, nameFieldId: i32): i32 {
  ensureShellInit();
  gRegRuleCount += 1;
  return cstSchemaAddDecl(gSchemaPtr, cstKind, symRuleKind, nameFieldId);
}

export fn langOpenFile(fileId: i32, srcPtr: usize, srcLen: i32): i32 {
  ensureShellInit();
  if (!ensureTblLoaded()) return -1;
  let sp: usize = findOrAllocFileSlot(fileId, true);
  if (sp == 0) return -2;
  let slot: LangFileSlot = changetype<LangFileSlot>(sp);

  let copySrc: usize = copyArenaBytes(srcPtr, srcLen);
  let lexPtr: usize = dslNewLexer(copySrc, srcLen);
  let blobLen: i32 = load<i32>(TBLB_LEN_ADDR);
  glrLoadTablesBlobLexer(TBLB_DATA_ADDR, blobLen, lexPtr);
  dslTokenize(lexPtr);

  let tbl: GlrTable = changetype<GlrTable>(gTblPtr);
  let arenaPtr: usize = cstNewArena(copySrc, srcLen, 1024);
  let rootId: i32 = glrParse(gTblPtr, lexPtr, arenaPtr, gTermMapPtr, tbl.numTerms);

  slot.srcPtr = copySrc;
  slot.srcLen = srcLen;
  slot.arenaPtr = arenaPtr;
  slot.rootId = rootId;
  slot.errCount = rootId < 0 ? 1 : countErrNodes(arenaPtr, rootId, 0);

  if (rootId < 0) return 0;
  if (gRegRuleCount > 0) {
    return cstIndexRootIntoWorkspace(arenaPtr, rootId, gSchemaPtr, gWsPtr, fileId, WS_DOMAIN_DEFAULT);
  }
  return autoIndexGenericCst(arenaPtr, rootId, gWsPtr, fileId);
}

// Multi-format dispatch entrypoint: prepends `__FMT_<fmt>__ ` marker and delegates to GLR `langOpenFile`.
export fn langOpenFileFormat(fileId: i32, fmtPtr: usize, fmtLen: i32, srcPtr: usize, srcLen: i32): i32 {
  ensureShellInit();
  if (fmtLen <= 0 || fmtLen > 64) {
    return langOpenFile(fileId, srcPtr, srcLen);
  }
  let totalLen: i32 = 6 + fmtLen + 3 + srcLen;
  let tmp: usize = alloc(totalLen + 1);
  // "__FMT_"
  store<u8>(tmp, 95);
  store<u8>(tmp + 1, 95);
  store<u8>(tmp + 2, 70);
  store<u8>(tmp + 3, 77);
  store<u8>(tmp + 4, 84);
  store<u8>(tmp + 5, 95);
  for (let i: i32 = 0; i < fmtLen; i += 1) {
    store<u8>(tmp + (6 + i) as usize, load<u8>(fmtPtr + (i as usize)));
  }
  // "__ "
  store<u8>(tmp + (6 + fmtLen) as usize, 95);
  store<u8>(tmp + (7 + fmtLen) as usize, 95);
  store<u8>(tmp + (8 + fmtLen) as usize, 32);
  let off: i32 = 9 + fmtLen;
  for (let i: i32 = 0; i < srcLen; i += 1) {
    store<u8>(tmp + (off + i) as usize, load<u8>(srcPtr + (i as usize)));
  }
  store<u8>(tmp + (totalLen as usize), 0);
  return langOpenFile(fileId, tmp, totalLen);
}

export fn langCloseFile(fileId: i32): i32 {
  ensureShellInit();
  wsBeginResourceUpdate(gWsPtr, fileId);
  let removed: i32 = wsFinishResourceUpdate(gWsPtr, fileId);
  let sp: usize = findOrAllocFileSlot(fileId, false);
  if (sp != 0) {
    let slot: LangFileSlot = changetype<LangFileSlot>(sp);
    slot.active = 0;
    slot.arenaPtr = 0;
    slot.rootId = -1;
    slot.errCount = 0;
  }
  return removed;
}

export fn langErrorCount(fileId: i32): i32 {
  ensureShellInit();
  let sp: usize = findOrAllocFileSlot(fileId, false);
  if (sp == 0) return 0;
  return changetype<LangFileSlot>(sp).errCount;
}

export fn langGetErrorsJson(fileId: i32, outPtr: usize, outCap: i32): i32 {
  ensureShellInit();
  let b: usize = bufNew(1024);
  bufByte(b, 91); // '['
  let sp: usize = findOrAllocFileSlot(fileId, false);
  if (sp != 0) {
    let slot: LangFileSlot = changetype<LangFileSlot>(sp);
    if (slot.arenaPtr != 0 && slot.rootId >= 0) {
      let firstBox: usize = alloc(4);
      store<i32>(firstBox, 1);
      collectErrJson(slot.arenaPtr, slot.rootId, b, firstBox, 0);
    } else if (slot.errCount > 0) {
      bufByte(b, 123);
      bufByte(b, 34); bufStr(b, "start"); bufByte(b, 34); bufStr(b, ":0,");
      bufByte(b, 34); bufStr(b, "end"); bufByte(b, 34); bufStr(b, ":0,");
      bufByte(b, 34); bufStr(b, "message"); bufByte(b, 34); bufByte(b, 58);
      bufByte(b, 34); bufStr(b, "Parse failed"); bufByte(b, 34);
      bufByte(b, 125);
    }
  }
  bufByte(b, 93); // ']'
  return copyBufOut(b, outPtr, outCap);
}

export fn langGetSymbolsJson(outPtr: usize, outCap: i32): i32 {
  ensureShellInit();
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(gWsPtr);
  let b: usize = bufNew(4096);
  bufByte(b, 91); // '['
  let first: bool = true;
  for (let i: i32 = 0; i < ws.symbolCount; i++) {
    let sp: usize = wsSymbolAtIndex(gWsPtr, i);
    if (sp == 0) continue;
    let sym: WsSymbol = changetype<WsSymbol>(sp);
    if (!first) bufByte(b, 44);
    first = false;
    bufByte(b, 123);
    bufByte(b, 34); bufStr(b, "id"); bufByte(b, 34); bufByte(b, 58); bufI32(b, sym.id); bufByte(b, 44);
    bufByte(b, 34); bufStr(b, "name"); bufByte(b, 34); bufByte(b, 58);
    bufJsonBytes(b, ws.strSlabPtr + (sym.nameOff as usize), sym.nameLen);
    bufByte(b, 44);
    bufByte(b, 34); bufStr(b, "fqn"); bufByte(b, 34); bufByte(b, 58);
    bufJsonBytes(b, ws.strSlabPtr + (sym.fqnOff as usize), sym.fqnLen);
    bufByte(b, 44);
    bufByte(b, 34); bufStr(b, "start"); bufByte(b, 34); bufByte(b, 58); bufI32(b, sym.startOffset); bufByte(b, 44);
    bufByte(b, 34); bufStr(b, "end"); bufByte(b, 34); bufByte(b, 58); bufI32(b, sym.endOffset);
    bufByte(b, 125);
  }
  bufByte(b, 93); // ']'
  return copyBufOut(b, outPtr, outCap);
}

export fn langFindSymbol(fqnPtr: usize, fqnLen: i32): i32 {
  ensureShellInit();
  return wsResolvePolyglotSymbol(gWsPtr, fqnPtr, fqnLen, WS_DOMAIN_DEFAULT);
}

export fn langSymbolCount(): i32 {
  ensureShellInit();
  return wsSymbolCount(gWsPtr);
}

export fn langFormatFile(fileId: i32, outPtr: usize, outCap: i32): i32 {
  ensureShellInit();
  let sp: usize = findOrAllocFileSlot(fileId, false);
  if (sp == 0) return -1;
  let slot: LangFileSlot = changetype<LangFileSlot>(sp);
  if (slot.arenaPtr == 0 || slot.rootId < 0) return -1;
  let b: usize = bufNew(8192);
  unparseCst(slot.arenaPtr, slot.rootId, b);
  return copyBufOut(b, outPtr, outCap);
}

export fn main(): i32 {
  return 0;
}
