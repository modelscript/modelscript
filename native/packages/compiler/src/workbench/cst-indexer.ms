// SPDX-License-Identifier: AGPL-3.0-or-later
// Declarative CST -> WorkspaceIndex Auto-Indexer for 20 B relative-span `CstArena`.
// Uses `CstArena.fillAbsStarts` (single iterative top-down pass) + TBLB v2 `LSPT` `@symbol` metadata.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  CST_ERROR,
  CstArena,
  CstNode,
  cstNodeFieldId,
  cstNodeKind,
} from "../parse/cst";
import { LEX_IDENT } from "../parse/lexer";
import { GlrLsptSymRule, GlrLsptTable, glrLoadTablesBlobLspt } from "../parse/table-codec";
import {
  WorkspaceIndex,
  wsBeginResourceUpdate,
  wsFinishResourceUpdate,
  wsUpsertSymbol,
} from "@modelscript/query/workspace-index";

// 16 bytes per declarative CST schema rule entry
export class WbCstDeclRule {
  cstKind: i32;
  symRuleKind: i32;
  nameFieldId: i32;
  flags: i32;
}

export class WbCstIndexSchema {
  entriesPtr: usize;
  count: i32;
  cap: i32;
  identCstKind: i32;

  constructor(maxRules: i32) {
    let rc = maxRules if maxRules > 4 else 32;
    this.cap = rc;
    this.count = 0;
    this.entriesPtr = alloc((rc as usize) * (sizeof(WbCstDeclRule) as usize));
    this.identCstKind = LEX_IDENT;
  }
}

function wbSchemaRuleAt(schema: WbCstIndexSchema, idx: i32): WbCstDeclRule {
  unsafe {
    return (schema.entriesPtr + (idx as usize) * (sizeof(WbCstDeclRule) as usize)) as WbCstDeclRule;
  }
}

function wbSchemaGrow(schema: WbCstIndexSchema): void {
  let newCap = schema.cap * 2;
  let sz = sizeof(WbCstDeclRule) as usize;
  let newBuf = alloc((newCap as usize) * sz);
  unsafe {
    let oldBytes = (schema.count as usize) * sz;
    let dst = newBuf as u8*;
    let src = schema.entriesPtr as u8*;
    for (let i: usize = 0; i < oldBytes; i += 1) {
      dst[i] = src[i];
    }
  }
  schema.entriesPtr = newBuf;
  schema.cap = newCap;
}

export function wbCstSchemaNew(maxRules: i32): WbCstIndexSchema {
  return new WbCstIndexSchema(maxRules);
}

export function wbCstSchemaSetIdentKind(schema: WbCstIndexSchema, identCstKind: i32): void {
  if ((schema as usize) == 0) return;
  schema.identCstKind = identCstKind;
}

export function wbCstSchemaAddDeclFlags(
  schema: WbCstIndexSchema,
  cstKind: i32,
  symRuleKind: i32,
  nameFieldId: i32,
  flags: i32
): i32 {
  if ((schema as usize) == 0) return -1;
  if (schema.count >= schema.cap) wbSchemaGrow(schema);
  let idx = schema.count;
  schema.count += 1;
  let e = wbSchemaRuleAt(schema, idx);
  e.cstKind = cstKind;
  e.symRuleKind = symRuleKind;
  e.nameFieldId = nameFieldId;
  e.flags = flags;
  return idx;
}

export function wbCstSchemaAddDecl(
  schema: WbCstIndexSchema,
  cstKind: i32,
  symRuleKind: i32,
  nameFieldId: i32
): i32 {
  return wbCstSchemaAddDeclFlags(schema, cstKind, symRuleKind, nameFieldId, 0);
}

// Build a `WbCstIndexSchema` directly from a decoded TBLB v2 `LSPT` section (`GlrLsptTable`).
export function wbCstSchemaFromLspt(lsptPtr: usize, identCstKind: i32): WbCstIndexSchema {
  let cap = 16;
  let symCount = 0;
  let symsPtr: usize = 0;
  if (lsptPtr != 0) {
    unsafe {
      let lt = lsptPtr as GlrLsptTable;
      symCount = lt.symCount;
      symsPtr = lt.symsPtr;
    }
    if (symCount > cap) cap = symCount;
  }
  let schema = new WbCstIndexSchema(cap);
  schema.identCstKind = identCstKind if identCstKind > 0 else LEX_IDENT;
  if (symsPtr != 0 && symCount > 0) {
    let sSz = sizeof(GlrLsptSymRule) as usize;
    for (let i = 0; i < symCount; i += 1) {
      let cstKind = 0;
      let lspKind = 0;
      let nameFld = -1;
      let flags = 0;
      unsafe {
        let se = (symsPtr + (i as usize) * sSz) as GlrLsptSymRule;
        cstKind = se.cstKind;
        lspKind = se.lspSymKind;
        nameFld = se.nameFieldId;
        flags = se.flags;
      }
      // Decode u16 sentinel 0xffff / 1023 as -1 (auto-detect first ident child)
      if (nameFld == 65535 || nameFld == 1023) nameFld = -1;
      wbCstSchemaAddDeclFlags(schema, cstKind, lspKind, nameFld, flags);
    }
  }
  return schema;
}

export function wbCstSchemaFromTblb(blob: String, identCstKind: i32): WbCstIndexSchema {
  let lsptPtr = glrLoadTablesBlobLspt(blob);
  return wbCstSchemaFromLspt(lsptPtr, identCstKind);
}

function wbFindSchemaRuleIdx(schema: WbCstIndexSchema, cstKind: i32): i32 {
  for (let i = 0; i < schema.count; i += 1) {
    if (wbSchemaRuleAt(schema, i).cstKind == cstKind) return i;
  }
  return -1;
}

export function wbCstFindChildByField(arena: CstArena, parentId: i32, fieldId: i32): i32 {
  if ((arena as usize) == 0 || parentId < 0 || parentId >= arena.nodeCount || fieldId < 0) return -1;
  let c = -1;
  unsafe { c = (arena.nodePtr(parentId) as CstNode).firstChild; }
  while (c >= 0 && c < arena.nodeCount) {
    let cn: CstNode;
    unsafe { cn = arena.nodePtr(c) as CstNode; }
    if (cstNodeFieldId(cn) == fieldId) return c;
    c = cn.nextSibling;
  }
  return -1;
}

function wbFindNameChild(
  arena: CstArena,
  parentId: i32,
  nameFieldId: i32,
  identCstKind: i32,
  absStarts: i32*
): i32 {
  if (nameFieldId >= 0) {
    let byField = wbCstFindChildByField(arena, parentId, nameFieldId);
    if (byField >= 0) {
      let bn: CstNode;
      let bs = -1;
      unsafe {
        bn = arena.nodePtr(byField) as CstNode;
        bs = absStarts[byField];
      }
      if (bs >= 0 && bn.byteLen > 0) return byField;
    }
  }
  let c = -1;
  unsafe { c = (arena.nodePtr(parentId) as CstNode).firstChild; }
  while (c >= 0 && c < arena.nodeCount) {
    let cn: CstNode;
    let cs = -1;
    unsafe {
      cn = arena.nodePtr(c) as CstNode;
      cs = absStarts[c];
    }
    if (cstNodeKind(cn) == identCstKind && cs >= 0 && cn.byteLen > 0) return c;
    c = cn.nextSibling;
  }
  return -1;
}

function wbHashBytes(ptr: usize, len: i32): i32 {
  let h: i32 = 5381;
  unsafe {
    let b = ptr as u8*;
    for (let i = 0; i < len; i += 1) {
      h = (((h << 5) + h) ^ (b[i] as i32)) & 0x7fffffff;
    }
  }
  return h;
}

// Walks a 20 B relative-span `CstArena` iteratively from `rootId` in source order.
// Computes absolute spans once via `arena.fillAbsStarts`, then extracts schema-matched
// symbols with parent IDs and dotted FQNs into `WorkspaceIndex`.
@alloc(ManualScratch)
export function wbCstIndexRootIntoWorkspace(
  arena: CstArena,
  rootId: i32,
  schema: WbCstIndexSchema,
  ws: WorkspaceIndex,
  resourceId: i32,
  domainId: i32
): i32 {
  if ((arena as usize) == 0 || (schema as usize) == 0 || (ws as usize) == 0) return 0;
  let cnt = arena.nodeCount;
  if (cnt <= 0) return 0;
  let startNode = rootId if (rootId >= 0 && rootId < cnt) else 0;

  wsBeginResourceUpdate(ws, resourceId);

  let scMk = scratchMark();
  let absStarts: i32*;
  let stkNode: i32*;
  let stkPhase: i32*;
  let kidsBuf: i32*;
  let symIdStk: i32*;
  let fqnLenStk: i32*;
  let fqnBuf: usize;
  let stackCap = cnt * 2 + 16;
  let kidsCap = cnt + 8;
  let symDepthCap = 64;
  unsafe {
    absStarts = scratchAlloc((cnt as usize) * 4) as i32*;
    stkNode = scratchAlloc((stackCap as usize) * 4) as i32*;
    stkPhase = scratchAlloc((stackCap as usize) * 4) as i32*;
    kidsBuf = scratchAlloc((kidsCap as usize) * 4) as i32*;
    symIdStk = scratchAlloc((symDepthCap as usize) * 4) as i32*;
    fqnLenStk = scratchAlloc((symDepthCap as usize) * 4) as i32*;
    fqnBuf = scratchAlloc(4096);
  }

  arena.fillAbsStarts(startNode, absStarts);

  let fqnLen = 0;
  let symDepth = 0;
  let sp = 1;
  unsafe {
    stkNode[0] = startNode;
    stkPhase[0] = 0;
  }

  let nextLocalId = 1;
  let indexedCount = 0;

  while (sp > 0) {
    sp -= 1;
    let nodeId = 0;
    let phase = 0;
    unsafe {
      nodeId = stkNode[sp];
      phase = stkPhase[sp];
    }

    if (phase == 1) {
      if (symDepth > 0) {
        symDepth -= 1;
        unsafe { fqnLen = fqnLenStk[symDepth]; }
      }
      continue;
    }

    if (nodeId < 0 || nodeId >= cnt) continue;
    let n: CstNode;
    let nAbsStart = -1;
    unsafe {
      n = arena.nodePtr(nodeId) as CstNode;
      nAbsStart = absStarts[nodeId];
    }
    let nKind = cstNodeKind(n);
    if (nKind == CST_ERROR) continue;

    let pushedScope = false;
    let ruleIdx = wbFindSchemaRuleIdx(schema, nKind);
    if (ruleIdx >= 0 && nAbsStart >= 0 && n.byteLen >= 0) {
      let entry = wbSchemaRuleAt(schema, ruleIdx);
      let nameNodeId = wbFindNameChild(arena, nodeId, entry.nameFieldId, schema.identCstKind, absStarts);
      if (nameNodeId >= 0) {
        let nn: CstNode;
        let nnStart = -1;
        unsafe {
          nn = arena.nodePtr(nameNodeId) as CstNode;
          nnStart = absStarts[nameNodeId];
        }
        let nLen = nn.byteLen;
        if (nnStart >= 0 && nLen > 0 && nnStart + nLen <= arena.srcLen &&
            symDepth < symDepthCap && (fqnLen + nLen + 2) < 4096) {
          let namePtr = arena.srcPtr + (nnStart as usize);
          let parentSymId = -1;
          if (symDepth > 0) {
            unsafe { parentSymId = symIdStk[symDepth - 1]; }
          }
          let symId = (resourceId * 4096) + nextLocalId;
          nextLocalId += 1;

          let prevFqnLen = fqnLen;
          unsafe {
            let fb = fqnBuf as u8*;
            let nb = namePtr as u8*;
            if (fqnLen > 0) {
              fb[fqnLen] = 46u8; // '.'
              fqnLen += 1;
            }
            for (let i = 0; i < nLen; i += 1) {
              fb[fqnLen + i] = nb[i];
            }
            fqnLen += nLen;
          }

          let nEnd = nAbsStart + n.byteLen;
          let metaHash = wbHashBytes(namePtr, nLen) ^ (entry.symRuleKind * 31) ^ (n.byteLen * 17);
          wsUpsertSymbol(
            ws,
            symId,
            parentSymId,
            domainId,
            resourceId,
            entry.symRuleKind,
            nAbsStart,
            nEnd,
            namePtr,
            nLen,
            fqnBuf,
            fqnLen,
            metaHash,
            1
          );
          indexedCount += 1;

          unsafe {
            symIdStk[symDepth] = symId;
            fqnLenStk[symDepth] = prevFqnLen;
          }
          symDepth += 1;
          pushedScope = true;
        }
      }
    }

    if (pushedScope && sp < stackCap) {
      unsafe {
        stkNode[sp] = nodeId;
        stkPhase[sp] = 1;
      }
      sp += 1;
    }

    let cCount = 0;
    let c = n.firstChild;
    while (c >= 0 && c < cnt && cCount < kidsCap) {
      unsafe {
        kidsBuf[cCount] = c;
        c = (arena.nodePtr(c) as CstNode).nextSibling;
      }
      cCount += 1;
    }
    for (let i = cCount - 1; i >= 0; i -= 1) {
      if (sp >= stackCap) break;
      unsafe {
        stkNode[sp] = kidsBuf[i];
        stkPhase[sp] = 0;
      }
      sp += 1;
    }
  }

  scratchReset(scMk);
  wsFinishResourceUpdate(ws, resourceId);
  return indexedCount;
}

export function wbCstIndexIntoWorkspace(
  arena: CstArena,
  schema: WbCstIndexSchema,
  ws: WorkspaceIndex,
  resourceId: i32,
  domainId: i32
): i32 {
  return wbCstIndexRootIntoWorkspace(arena, 0, schema, ws, resourceId, domainId);
}

// Emit JSON-escaped string bytes into `outBuf`.
function wbWriteJsonEscaped(out: ByteBuffer, ptr: usize, len: i32): void {
  out.writeByte(34); // '"'
  unsafe {
    let b = ptr as u8*;
    for (let i = 0; i < len; i += 1) {
      let ch = b[i] as i32;
      if (ch == 34 || ch == 92) {
        out.writeByte(92);
        out.writeByte(ch);
      } else if (ch == 10) {
        out.writeByte(92);
        out.writeByte(110);
      } else if (ch == 13) {
        out.writeByte(92);
        out.writeByte(114);
      } else if (ch == 9) {
        out.writeByte(92);
        out.writeByte(116);
      } else if (ch >= 32) {
        out.writeByte(ch);
      }
    }
  }
  out.writeByte(34);
}

// Emit a JSON outline array directly from a 20 B relative-span `CstArena` + `WbCstIndexSchema`.
@alloc(ManualScratch)
export function wbCstCollectOutline(
  arena: CstArena,
  rootId: i32,
  schema: WbCstIndexSchema,
  out: ByteBuffer
): i32 {
  out.writeByte(91); // '['
  if ((arena as usize) == 0 || (schema as usize) == 0 || arena.nodeCount <= 0) {
    out.writeByte(93);
    return 0;
  }
  let cnt = arena.nodeCount;
  let startNode = rootId if (rootId >= 0 && rootId < cnt) else 0;

  let scMk = scratchMark();
  let absStarts: i32*;
  let stkNode: i32*;
  let stkDepth: i32*;
  let kidsBuf: i32*;
  let stackCap = cnt * 2 + 16;
  let kidsCap = cnt + 8;
  unsafe {
    absStarts = scratchAlloc((cnt as usize) * 4) as i32*;
    stkNode = scratchAlloc((stackCap as usize) * 4) as i32*;
    stkDepth = scratchAlloc((stackCap as usize) * 4) as i32*;
    kidsBuf = scratchAlloc((kidsCap as usize) * 4) as i32*;
    stkNode[0] = startNode;
    stkDepth[0] = 0;
  }
  arena.fillAbsStarts(startNode, absStarts);

  let sp = 1;
  let emitted = 0;
  while (sp > 0) {
    sp -= 1;
    let nodeId = 0;
    let depth = 0;
    unsafe {
      nodeId = stkNode[sp];
      depth = stkDepth[sp];
    }
    if (nodeId < 0 || nodeId >= cnt) continue;
    let n: CstNode;
    let nStart = -1;
    unsafe {
      n = arena.nodePtr(nodeId) as CstNode;
      nStart = absStarts[nodeId];
    }
    let nKind = cstNodeKind(n);
    if (nKind == CST_ERROR) continue;

    let nextDepth = depth;
    let ruleIdx = wbFindSchemaRuleIdx(schema, nKind);
    if (ruleIdx >= 0 && nStart >= 0 && n.byteLen >= 0) {
      let entry = wbSchemaRuleAt(schema, ruleIdx);
      let nameId = wbFindNameChild(arena, nodeId, entry.nameFieldId, schema.identCstKind, absStarts);
      if (nameId >= 0) {
        let nn: CstNode;
        let nnStart = -1;
        unsafe {
          nn = arena.nodePtr(nameId) as CstNode;
          nnStart = absStarts[nameId];
        }
        if (nnStart >= 0 && nn.byteLen > 0 && nnStart + nn.byteLen <= arena.srcLen) {
          if (emitted > 0) out.writeByte(44);
          out.writeString("{\"name\":" as u8*);
          wbWriteJsonEscaped(out, arena.srcPtr + (nnStart as usize), nn.byteLen);
          out.writeString(",\"kind\":" as u8*);
          out.writeDecimalI32(entry.symRuleKind);
          out.writeString(",\"start\":" as u8*);
          out.writeDecimalI32(nStart);
          out.writeString(",\"end\":" as u8*);
          out.writeDecimalI32(nStart + n.byteLen);
          out.writeString(",\"depth\":" as u8*);
          out.writeDecimalI32(depth);
          out.writeByte(125); // '}'
          emitted += 1;
          nextDepth = depth + 1;
        }
      }
    }

    let cCount = 0;
    let c = n.firstChild;
    while (c >= 0 && c < cnt && cCount < kidsCap) {
      unsafe {
        kidsBuf[cCount] = c;
        c = (arena.nodePtr(c) as CstNode).nextSibling;
      }
      cCount += 1;
    }
    for (let i = cCount - 1; i >= 0; i -= 1) {
      if (sp >= stackCap) break;
      unsafe {
        stkNode[sp] = kidsBuf[i];
        stkDepth[sp] = nextDepth;
      }
      sp += 1;
    }
  }
  scratchReset(scMk);
  out.writeByte(93); // ']'
  return emitted;
}
