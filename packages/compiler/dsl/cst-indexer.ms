// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared Grammar Token Registration & Declarative CST -> WorkspaceIndex Auto-Indexer.
import { alloc } from "../stage0/arena";
import { CstArena, CstNode, CST_ERROR, cstNodePtr, cstChildByField } from "./linear-cst";
import { LEX_IDENT, LEX_KW_BASE, LEX_OP_BASE, dslAddKeyword, dslAddOp } from "./automata";
import {
  wsBeginResourceUpdate,
  wsUpsertSymbol,
  wsFinishResourceUpdate,
} from "../std/incremental/workspace-index";

function cstrLen(sPtr: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(sPtr + (n as usize)) != 0) n += 1;
  return n;
}

function addKwStr(lexPtr: usize, p: usize, kind: i32): void {
  dslAddKeyword(lexPtr, p, cstrLen(p), kind);
}

function addOpStr(lexPtr: usize, p: usize, kind: i32): void {
  dslAddOp(lexPtr, p, cstrLen(p), kind);
}

// Registers shared C-like engineering language keywords & multi-char operators onto DslLexer.
export function dslAddSharedCLikeTokens(lexPtr: usize): void {
  if (lexPtr == 0) return;
  addKwStr(lexPtr, "if" as usize, LEX_KW_BASE + 0);
  addKwStr(lexPtr, "else" as usize, LEX_KW_BASE + 1);
  addKwStr(lexPtr, "while" as usize, LEX_KW_BASE + 2);
  addKwStr(lexPtr, "for" as usize, LEX_KW_BASE + 3);
  addKwStr(lexPtr, "return" as usize, LEX_KW_BASE + 4);
  addKwStr(lexPtr, "fn" as usize, LEX_KW_BASE + 5);
  addKwStr(lexPtr, "let" as usize, LEX_KW_BASE + 6);
  addKwStr(lexPtr, "const" as usize, LEX_KW_BASE + 7);
  addKwStr(lexPtr, "struct" as usize, LEX_KW_BASE + 8);
  addKwStr(lexPtr, "enum" as usize, LEX_KW_BASE + 9);
  addKwStr(lexPtr, "true" as usize, LEX_KW_BASE + 10);
  addKwStr(lexPtr, "false" as usize, LEX_KW_BASE + 11);

  addOpStr(lexPtr, "==" as usize, LEX_OP_BASE + 0);
  addOpStr(lexPtr, "!=" as usize, LEX_OP_BASE + 1);
  addOpStr(lexPtr, "<=" as usize, LEX_OP_BASE + 2);
  addOpStr(lexPtr, ">=" as usize, LEX_OP_BASE + 3);
  addOpStr(lexPtr, "&&" as usize, LEX_OP_BASE + 4);
  addOpStr(lexPtr, "||" as usize, LEX_OP_BASE + 5);
  addOpStr(lexPtr, "->" as usize, LEX_OP_BASE + 6);
  addOpStr(lexPtr, "::" as usize, LEX_OP_BASE + 7);
}

// Registers shared RFC 8259 JSON keywords onto DslLexer.
export function dslAddSharedJsonKeywords(lexPtr: usize): void {
  if (lexPtr == 0) return;
  addKwStr(lexPtr, "true" as usize, LEX_KW_BASE + 20);
  addKwStr(lexPtr, "false" as usize, LEX_KW_BASE + 21);
  addKwStr(lexPtr, "null" as usize, LEX_KW_BASE + 22);
}

// 12 bytes per declarative CST schema rule entry
export struct CstDeclSchemaEntry {
  cstKind: i32;
  symRuleKind: i32;
  nameFieldId: i32;
}

export struct CstIndexSchema {
  entriesPtr: usize;
  count: i32;
  cap: i32;
  identCstKind: i32;
}

export function cstSchemaNew(maxRules: i32): usize {
  let rc: i32 = maxRules > 4 ? maxRules : 32;
  let sp: usize = alloc(sizeof(CstIndexSchema));
  let s: CstIndexSchema = changetype<CstIndexSchema>(sp);
  s.cap = rc;
  s.count = 0;
  s.entriesPtr = alloc(rc * 12);
  s.identCstKind = LEX_IDENT;
  return sp;
}

export function cstSchemaSetIdentKind(schemaPtr: usize, identCstKind: i32): void {
  if (schemaPtr == 0) return;
  changetype<CstIndexSchema>(schemaPtr).identCstKind = identCstKind;
}

export function cstSchemaAddDecl(
  schemaPtr: usize,
  cstKind: i32,
  symRuleKind: i32,
  nameFieldId: i32
): i32 {
  if (schemaPtr == 0) return -1;
  let s: CstIndexSchema = changetype<CstIndexSchema>(schemaPtr);
  if (s.count >= s.cap) return -1;
  let idx: i32 = s.count;
  s.count += 1;
  let e: CstDeclSchemaEntry = changetype<CstDeclSchemaEntry>(s.entriesPtr + ((idx * 12) as usize));
  e.cstKind = cstKind;
  e.symRuleKind = symRuleKind;
  e.nameFieldId = nameFieldId;
  return idx;
}

function cstFindSchemaRule(schemaPtr: usize, cstKind: i32): usize {
  let s: CstIndexSchema = changetype<CstIndexSchema>(schemaPtr);
  for (let i: i32 = 0; i < s.count; i++) {
    let ep: usize = s.entriesPtr + ((i * 12) as usize);
    let e: CstDeclSchemaEntry = changetype<CstDeclSchemaEntry>(ep);
    if (e.cstKind == cstKind) return ep;
  }
  return 0;
}

function cstFindNameChild(arenaPtr: usize, parentId: i32, nameFieldId: i32, identCstKind: i32): i32 {
  if (nameFieldId >= 0) {
    let byField: i32 = cstChildByField(arenaPtr, parentId, nameFieldId);
    if (byField >= 0) return byField;
  }
  let c: i32 = changetype<CstNode>(cstNodePtr(arenaPtr, parentId)).firstChild;
  while (c >= 0) {
    let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, c));
    if (cn.kind == identCstKind && cn.end > cn.start) return c;
    c = cn.nextSibling;
  }
  return -1;
}

function cstHashBytes(ptr: usize, len: i32): i32 {
  let h: i32 = 5381;
  for (let i: i32 = 0; i < len; i++) {
    h = (((h << 5) + h) ^ (load<u8>(ptr + (i as usize)) as i32)) & 0x7fffffff;
  }
  return h;
}

// Walks CST iteratively from `rootId` in source order, extracting schema-matched symbols with parent IDs and dotted FQNs into WorkspaceIndex.
export function cstIndexRootIntoWorkspace(
  arenaPtr: usize,
  rootId: i32,
  schemaPtr: usize,
  wsPtr: usize,
  resourceId: i32,
  domainId: i32
): i32 {
  if (arenaPtr == 0 || schemaPtr == 0 || wsPtr == 0) return 0;
  let arena: CstArena = changetype<CstArena>(arenaPtr);
  if (arena.nodeCount <= 0) return 0;
  let schema: CstIndexSchema = changetype<CstIndexSchema>(schemaPtr);

  wsBeginResourceUpdate(wsPtr, resourceId);

  let stackCap: i32 = arena.nodeCount * 2 + 16;
  let stkNodePtr: usize = alloc(stackCap * 4);
  let stkPhasePtr: usize = alloc(stackCap * 4);
  let childScratchCap: i32 = arena.nodeCount + 8;
  let childScratch: usize = alloc(childScratchCap * 4);

  let symDepthCap: i32 = 64;
  let symIdStack: usize = alloc(symDepthCap * 4);
  let fqnLenStack: usize = alloc(symDepthCap * 4);
  let fqnBuf: usize = alloc(4096);
  let fqnLen: i32 = 0;
  let symDepth: i32 = 0;

  let startNode: i32 = (rootId >= 0 && rootId < arena.nodeCount) ? rootId : 0;
  let sp: i32 = 0;
  store<i32>(stkNodePtr, startNode);
  store<i32>(stkPhasePtr, 0);
  sp = 1;

  let nextLocalId: i32 = 1;
  let indexedCount: i32 = 0;

  while (sp > 0) {
    sp -= 1;
    let nodeId: i32 = load<i32>(stkNodePtr + ((sp * 4) as usize));
    let phase: i32 = load<i32>(stkPhasePtr + ((sp * 4) as usize));

    if (phase == 1) {
      if (symDepth > 0) {
        symDepth -= 1;
        fqnLen = load<i32>(fqnLenStack + ((symDepth * 4) as usize));
      }
      continue;
    }

    if (nodeId < 0 || nodeId >= arena.nodeCount) continue;
    let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
    if (n.kind == CST_ERROR) continue;

    let pushedScope: bool = false;
    let ep: usize = cstFindSchemaRule(schemaPtr, n.kind);
    if (ep != 0) {
      let entry: CstDeclSchemaEntry = changetype<CstDeclSchemaEntry>(ep);
      let nameNodeId: i32 = cstFindNameChild(arenaPtr, nodeId, entry.nameFieldId, schema.identCstKind);
      if (nameNodeId >= 0) {
        let nn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nameNodeId));
        let nLen: i32 = nn.end - nn.start;
        if (nLen > 0 && symDepth < symDepthCap && (fqnLen + nLen + 2) < 4096) {
          let namePtr: usize = arena.srcPtr + (nn.start as usize);
          let parentSymId: i32 = symDepth > 0 ? load<i32>(symIdStack + (((symDepth - 1) * 4) as usize)) : -1;
          let symId: i32 = (resourceId * 4096) + nextLocalId;
          nextLocalId += 1;

          let prevFqnLen: i32 = fqnLen;
          if (fqnLen > 0) {
            store<u8>(fqnBuf + (fqnLen as usize), 46); // '.'
            fqnLen += 1;
          }
          for (let i: i32 = 0; i < nLen; i++) {
            store<u8>(fqnBuf + ((fqnLen + i) as usize), load<u8>(namePtr + (i as usize)));
          }
          fqnLen += nLen;

          let metaHash: i32 = cstHashBytes(namePtr, nLen) ^ (entry.symRuleKind * 31) ^ ((n.end - n.start) * 17);
          wsUpsertSymbol(
            wsPtr,
            symId,
            parentSymId,
            domainId,
            resourceId,
            entry.symRuleKind,
            n.start,
            n.end,
            namePtr,
            nLen,
            fqnBuf,
            fqnLen,
            metaHash,
            1
          );
          indexedCount += 1;

          store<i32>(symIdStack + ((symDepth * 4) as usize), symId);
          store<i32>(fqnLenStack + ((symDepth * 4) as usize), prevFqnLen);
          symDepth += 1;
          pushedScope = true;
        }
      }
    }

    if (pushedScope && sp < stackCap) {
      store<i32>(stkNodePtr + ((sp * 4) as usize), nodeId);
      store<i32>(stkPhasePtr + ((sp * 4) as usize), 1);
      sp += 1;
    }

    // Collect children and push in reverse so left-to-right source order is preserved
    let cCount: i32 = 0;
    let c: i32 = n.firstChild;
    while (c >= 0 && cCount < childScratchCap) {
      store<i32>(childScratch + ((cCount * 4) as usize), c);
      cCount += 1;
      c = changetype<CstNode>(cstNodePtr(arenaPtr, c)).nextSibling;
    }
    for (let i: i32 = cCount - 1; i >= 0; i--) {
      if (sp >= stackCap) break;
      store<i32>(stkNodePtr + ((sp * 4) as usize), load<i32>(childScratch + ((i * 4) as usize)));
      store<i32>(stkPhasePtr + ((sp * 4) as usize), 0);
      sp += 1;
    }
  }

  wsFinishResourceUpdate(wsPtr, resourceId);
  return indexedCount;
}

export function cstIndexIntoWorkspace(
  arenaPtr: usize,
  schemaPtr: usize,
  wsPtr: usize,
  resourceId: i32,
  domainId: i32
): i32 {
  return cstIndexRootIntoWorkspace(arenaPtr, 0, schemaPtr, wsPtr, resourceId, domainId);
}
