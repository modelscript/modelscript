// SPDX-License-Identifier: AGPL-3.0-or-later
// Lossless CST-Span Transactional Source Writeback for SysML v2 / KerML.
// Reuses dsl/unparser.ms (EditSession) & dsl/unparser-tx.ms (UnparseTx) to apply
// surgical byte-range edits while preserving all comments, formatting, and untouched lines verbatim.

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import { Buf as InternalBuf, bufByte, bufBytes, bufLen, bufNew } from "../../src/buf";
import { StdBuf as Buf, stdBufSlice } from "../../std/text/buf";
import { unparseSessionNew } from "../../dsl/unparser";
import {
  unparseSessionEmit,
  unparseTxBegin,
  unparseTxCommit,
  unparseTxInsertAt,
  unparseTxReplaceRange,
} from "../../dsl/unparser-tx";
import { CstArena, CstNode, cstChildByField, cstNodePtr } from "../../dsl/linear-cst";
import {
  CST_F_NAME,
  CST_F_OP,
  CST_F_VALUE,
  CST_R_BLOCK_BODY,
  CST_R_CTX_BARE_IDENT,
  CST_R_EXPR,
  CST_R_MEMBER_IDENT,
  CST_R_NAME_IDENT,
  CST_R_REL_IDENT,
  CST_R_REL_PART,
  CST_R_REL_TARGET,
  sysmlGlrCountCstErrors,
  sysmlGlrParseArena,
} from "./glr-tables";
import {
  REL_TYPED_BY,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlIndexProgram,
  sysmlIntern,
  sysmlLookupByName,
  sysmlLookupByQName,
  sysmlLookupChild,
  sysmlRelPtr,
  sysmlResolveName,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymPtr,
} from "./indexer";
import { sysmlResolveMember } from "./queries";

function trimStart(srcPtr: usize, s: i32, e: i32): i32 {
  let i: i32 = s;
  while (i < e) {
    let c: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) i += 1;
    else break;
  }
  return i;
}

function trimEnd(srcPtr: usize, s: i32, e: i32): i32 {
  let i: i32 = e;
  while (i > s) {
    let c: i32 = load<u8>(srcPtr + ((i - 1) as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) i -= 1;
    else break;
  }
  return i;
}

@unsafe
function copyIntoOut(tmpBuf: usize, out: ptr<Buf>): void {
  let tb: InternalBuf = changetype<InternalBuf>(tmpBuf);
  if (tb.len > 0 && (tb.data as usize) != 0) {
    stdBufSlice(out as usize, tb.data as usize, tb.len);
  }
}

@unsafe
function resolveFlexibleSym(tp: usize, namePtr: usize, nameLen: i32): i32 {
  if (tp == 0 || namePtr == 0 || nameLen <= 0) return -1;
  let nid: i32 = sysmlIntern(tp, namePtr, nameLen);
  let s: i32 = sysmlLookupByQName(tp, nid);
  if (s >= 0) return s;
  s = sysmlResolveName(tp, -1, nid);
  if (s >= 0) return s;

  // Try splitting on `.` or `::` segment by segment
  let cur: i32 = -1;
  let segStart: i32 = 0;
  let segIdx: i32 = 0;
  let i: i32 = 0;
  while (i <= nameLen) {
    let isEnd: bool = i == nameLen;
    let isDot: bool = !isEnd && (load<u8>(namePtr + (i as usize)) as i32) == 46;
    let isCC: bool = !isEnd && i + 1 < nameLen &&
      (load<u8>(namePtr + (i as usize)) as i32) == 58 &&
      (load<u8>(namePtr + ((i + 1) as usize)) as i32) == 58;
    if (!isEnd && !isDot && !isCC) {
      i += 1;
      continue;
    }
    let sl: i32 = i - segStart;
    if (sl > 0) {
      let segId: i32 = sysmlIntern(tp, namePtr + (segStart as usize), sl);
      if (segIdx == 0) {
        cur = sysmlLookupByName(tp, segId);
      } else if (cur >= 0) {
        let ch: i32 = sysmlLookupChild(tp, cur, segId);
        cur = ch >= 0 ? ch : sysmlResolveMember(tp, cur, segId);
      }
      segIdx += 1;
    }
    if (isCC) i += 2;
    else i += 1;
    segStart = i;
  }
  return cur;
}

@unsafe
function findDeepFieldNoBlock(arenaPtr: usize, nodeId: i32, fieldId: i32, depth: i32): i32 {
  if (nodeId < 0 || depth > 10) return -1;
  let d: i32 = cstChildByField(arenaPtr, nodeId, fieldId);
  if (d >= 0) return d;
  let ch: i32 = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId)).firstChild;
  while (ch >= 0) {
    let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, ch));
    if (cn.kind != CST_R_BLOCK_BODY) {
      let sub: i32 = findDeepFieldNoBlock(arenaPtr, ch, fieldId, depth + 1);
      if (sub >= 0) return sub;
    }
    ch = cn.nextSibling;
  }
  return -1;
}

@unsafe
function findBlockBodyNode(arenaPtr: usize, nodeId: i32, depth: i32): i32 {
  if (nodeId < 0 || depth > 6) return -1;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (cn.kind == CST_R_BLOCK_BODY) return nodeId;
  let ch: i32 = cn.firstChild;
  while (ch >= 0) {
    let sub: i32 = findBlockBodyNode(arenaPtr, ch, depth + 1);
    if (sub >= 0) return sub;
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
  return -1;
}

@unsafe
function detectLineIndent(srcPtr: usize, byteOff: i32, outIndentLen: ptr<i32>): usize {
  let ls: i32 = byteOff;
  while (ls > 0) {
    let prev: i32 = load<u8>(srcPtr + ((ls - 1) as usize)) as i32;
    if (prev == 10 || prev == 13) break;
    ls -= 1;
  }
  let p: i32 = ls;
  while (p < byteOff) {
    let ch: i32 = load<u8>(srcPtr + (p as usize)) as i32;
    if (ch != 32 && ch != 9) break;
    p += 1;
  }
  outIndentLen[0] = p - ls;
  return srcPtr + (ls as usize);
}

@unsafe
function emitSlice(bufPtr: usize, ptr: usize, len: i32): void {
  if (ptr == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i += 1) {
    bufByte(bufPtr, load<u8>(ptr + (i as usize)) as i32);
  }
}

@unsafe
function emitCstr(bufPtr: usize, s: ptr<u8>): void {
  let i: i32 = 0;
  while (true) {
    let c: i32 = load<u8>((s as usize) + (i as usize)) as i32;
    if (c == 0) break;
    bufByte(bufPtr, c);
    i += 1;
  }
}

@unsafe
function insertStmtIntoParent(
  txPtr: usize,
  srcPtr: usize,
  srcLen: i32,
  arenaPtr: usize,
  parentSym: SysmlSymEntry,
  stmtPtr: usize,
  stmtLen: i32
): bool {
  let pIndLenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let pIndPtr: usize = detectLineIndent(srcPtr, parentSym.startByte, pIndLenBox);
  let pIndLen: i32 = pIndLenBox[0];

  let bodyNode: i32 = findBlockBodyNode(arenaPtr, parentSym.cstNodeId, 0);
  if (bodyNode >= 0) {
    let bn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, bodyNode));
    let braceOff: i32 = bn.end - 1;
    if (braceOff >= srcLen) braceOff = srcLen - 1;
    while (braceOff > bn.start && (load<u8>(srcPtr + (braceOff as usize)) as i32) != 125) {
      braceOff -= 1;
    }
    if ((load<u8>(srcPtr + (braceOff as usize)) as i32) != 125) return false;

    // Scan back across spaces/tabs on closing brace line
    let lineStart: i32 = braceOff;
    while (lineStart > bn.start) {
      let c: i32 = load<u8>(srcPtr + ((lineStart - 1) as usize)) as i32;
      if (c == 32 || c == 9) lineStart -= 1;
      else break;
    }
    let hasNewlineBeforeBrace: bool = lineStart > bn.start &&
      ((load<u8>(srcPtr + ((lineStart - 1) as usize)) as i32) == 10 ||
       (load<u8>(srcPtr + ((lineStart - 1) as usize)) as i32) == 13);

    let frag: usize = bufNew(stmtLen + pIndLen + 32);
    if (hasNewlineBeforeBrace) {
      emitSlice(frag, pIndPtr, pIndLen);
      emitCstr(frag, "  " as ptr<u8>);
      emitSlice(frag, stmtPtr, stmtLen);
      bufByte(frag, 10);
      let fb: InternalBuf = changetype<InternalBuf>(frag);
      return unparseTxInsertAt(txPtr, lineStart, fb.data as usize, fb.len);
    } else {
      bufByte(frag, 10);
      emitSlice(frag, pIndPtr, pIndLen);
      emitCstr(frag, "  " as ptr<u8>);
      emitSlice(frag, stmtPtr, stmtLen);
      bufByte(frag, 10);
      emitSlice(frag, pIndPtr, pIndLen);
      let fb: InternalBuf = changetype<InternalBuf>(frag);
      return unparseTxInsertAt(txPtr, braceOff, fb.data as usize, fb.len);
    }
  }

  // Bodyless declaration ending with `;` -> expand into `{ ... }`
  let semiOff: i32 = parentSym.endByte - 1;
  if (semiOff >= srcLen) semiOff = srcLen - 1;
  while (semiOff > parentSym.startByte && (load<u8>(srcPtr + (semiOff as usize)) as i32) != 59) {
    semiOff -= 1;
  }
  if ((load<u8>(srcPtr + (semiOff as usize)) as i32) != 59) return false;
  let frag: usize = bufNew(stmtLen + pIndLen * 2 + 32);
  emitCstr(frag, " {" as ptr<u8>);
  bufByte(frag, 10);
  emitSlice(frag, pIndPtr, pIndLen);
  emitCstr(frag, "  " as ptr<u8>);
  emitSlice(frag, stmtPtr, stmtLen);
  bufByte(frag, 10);
  emitSlice(frag, pIndPtr, pIndLen);
  bufByte(frag, 125);
  let fb: InternalBuf = changetype<InternalBuf>(frag);
  return unparseTxReplaceRange(txPtr, semiOff, semiOff + 1, fb.data as usize, fb.len);
}

// 1. Add a `part <partName> : <typeName>;` declaration inside `parentName`.
@unsafe
export fn sysmlWbAddPart(
  srcPtr: ptr<u8>,
  srcLen: i32,
  parentNamePtr: ptr<u8>,
  parentNameLen: i32,
  partNamePtr: ptr<u8>,
  partNameLen: i32,
  typeNamePtr: ptr<u8>,
  typeNameLen: i32,
  out: ptr<Buf>
): i32 {
  if ((srcPtr as usize) == 0 || srcLen <= 0 || (partNamePtr as usize) == 0 || partNameLen <= 0 || (out as usize) == 0) {
    return -1;
  }
  let srcAddr: usize = srcPtr as usize;
  let arenaPtr: usize = sysmlGlrParseArena(srcAddr, srcLen);
  if (arenaPtr == 0) return -1;
  let tp: usize = sysmlIndexProgram(arenaPtr, 1);

  let parentSymId: i32 = resolveFlexibleSym(tp, parentNamePtr as usize, parentNameLen);
  if (parentSymId < 0) return -1;
  let parentSym: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, parentSymId));

  let stmt: usize = bufNew(partNameLen + typeNameLen + 16);
  emitCstr(stmt, "part " as ptr<u8>);
  emitSlice(stmt, partNamePtr as usize, partNameLen);
  if ((typeNamePtr as usize) != 0 && typeNameLen > 0) {
    emitCstr(stmt, " : " as ptr<u8>);
    emitSlice(stmt, typeNamePtr as usize, typeNameLen);
  }
  bufByte(stmt, 59); // ';'
  let sb: InternalBuf = changetype<InternalBuf>(stmt);

  let sess: usize = unparseSessionNew(srcAddr, srcLen);
  let tx: usize = unparseTxBegin(sess);
  if (!insertStmtIntoParent(tx, srcAddr, srcLen, arenaPtr, parentSym, sb.data as usize, sb.len)) {
    return -1;
  }
  unparseTxCommit(tx);
  let tmpOut: usize = bufNew(srcLen + sb.len + 64);
  unparseSessionEmit(sess, tmpOut);
  copyIntoOut(tmpOut, out);
  return 0;
}

@unsafe
function addUniqueSpan(
  starts: ptr<i32>,
  ends: ptr<i32>,
  cntPtr: ptr<i32>,
  maxOut: i32,
  s: i32,
  e: i32
): void {
  if (s < 0 || e <= s || cntPtr[0] >= maxOut) return;
  for (let i: i32 = 0; i < cntPtr[0]; i += 1) {
    if (starts[i] == s && ends[i] == e) return;
  }
  starts[cntPtr[0]] = s;
  ends[cntPtr[0]] = e;
  cntPtr[0] = cntPtr[0] + 1;
}

@unsafe
function collectIdentMatchesInSubtree(
  arenaPtr: usize,
  nodeId: i32,
  targetPtr: usize,
  targetLen: i32,
  starts: ptr<i32>,
  ends: ptr<i32>,
  cntPtr: ptr<i32>,
  maxOut: i32,
  depth: i32
): void {
  if (nodeId < 0 || depth > 32 || cntPtr[0] >= maxOut) return;
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  let k: i32 = cn.kind;
  if (
    k == CST_R_NAME_IDENT ||
    k == CST_R_MEMBER_IDENT ||
    k == CST_R_REL_IDENT ||
    k == CST_R_CTX_BARE_IDENT
  ) {
    let s: i32 = trimStart(a.srcPtr, cn.start, cn.end);
    let e: i32 = trimEnd(a.srcPtr, s, cn.end);
    if (e - s == targetLen && stdSliceEq(a.srcPtr + (s as usize), e - s, targetPtr, targetLen)) {
      addUniqueSpan(starts, ends, cntPtr, maxOut, s, e);
    }
    return;
  }
  let ch: i32 = cn.firstChild;
  while (ch >= 0) {
    collectIdentMatchesInSubtree(arenaPtr, ch, targetPtr, targetLen, starts, ends, cntPtr, maxOut, depth + 1);
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
}

@unsafe
function isAmbiguousLeafName(tp: usize, leafId: i32, targetSymId: i32): bool {
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    if (i == targetSymId) continue;
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (se.nameId == leafId) return true;
  }
  return false;
}

@unsafe
function enclosingSymAtOffset(tp: usize, off: i32): i32 {
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let best: i32 = -1;
  let bestSpan: i32 = 0x7FFFFFFF;
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (off >= se.startByte && off <= se.endByte) {
      let sp: i32 = se.endByte - se.startByte;
      if (sp < bestSpan) {
        bestSpan = sp;
        best = i;
      }
    }
  }
  return best;
}

// 2. Rename symbol `oldName` and all CST identifier references to `newName` while preserving comments/formatting.
@unsafe
export fn sysmlWbRename(
  srcPtr: ptr<u8>,
  srcLen: i32,
  oldNamePtr: ptr<u8>,
  oldNameLen: i32,
  newNamePtr: ptr<u8>,
  newNameLen: i32,
  out: ptr<Buf>
): i32 {
  if (
    (srcPtr as usize) == 0 ||
    srcLen <= 0 ||
    (oldNamePtr as usize) == 0 ||
    oldNameLen <= 0 ||
    (newNamePtr as usize) == 0 ||
    newNameLen <= 0 ||
    (out as usize) == 0
  ) {
    return -1;
  }
  let srcAddr: usize = srcPtr as usize;
  let arenaPtr: usize = sysmlGlrParseArena(srcAddr, srcLen);
  if (arenaPtr == 0) return -1;
  let tp: usize = sysmlIndexProgram(arenaPtr, 1);

  let targetSymId: i32 = resolveFlexibleSym(tp, oldNamePtr as usize, oldNameLen);
  if (targetSymId < 0) return -1;
  let targetSym: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, targetSymId));

  let leafPtr: usize = targetSym.nameId >= 0 ? sysmlStrPtr(tp, targetSym.nameId) : (oldNamePtr as usize);
  let leafLen: i32 = targetSym.nameId >= 0 ? sysmlStrLen(tp, targetSym.nameId) : oldNameLen;
  let leafId: i32 = sysmlIntern(tp, leafPtr, leafLen);
  let ambiguous: bool = isAmbiguousLeafName(tp, leafId, targetSymId);

  let starts: ptr<i32> = stdAlloc(512 * 4) as ptr<i32>;
  let ends: ptr<i32> = stdAlloc(512 * 4) as ptr<i32>;
  let cntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  cntBox[0] = 0;

  // Declaration name span
  let declNameNode: i32 = findDeepFieldNoBlock(arenaPtr, targetSym.cstNodeId, CST_F_NAME, 0);
  if (declNameNode >= 0) {
    let dn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, declNameNode));
    let ds: i32 = trimStart(srcAddr, dn.start, dn.end);
    let de: i32 = trimEnd(srcAddr, ds, dn.end);
    if (de - ds == leafLen && stdSliceEq(srcAddr + (ds as usize), de - ds, leafPtr, leafLen)) {
      addUniqueSpan(starts, ends, cntBox, 512, ds, de);
    }
  }

  // Walk all CST identifier tokens (strictly excludes comments & string literals)
  let ca: CstArena = changetype<CstArena>(arenaPtr);
  for (let ni: i32 = 0; ni < ca.nodeCount && cntBox[0] < 512; ni += 1) {
    let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, ni));
    let k: i32 = cn.kind;
    if (
      k != CST_R_NAME_IDENT &&
      k != CST_R_MEMBER_IDENT &&
      k != CST_R_REL_IDENT &&
      k != CST_R_CTX_BARE_IDENT
    ) {
      continue;
    }
    let s: i32 = trimStart(srcAddr, cn.start, cn.end);
    let e: i32 = trimEnd(srcAddr, s, cn.end);
    if (e - s != leafLen || !stdSliceEq(srcAddr + (s as usize), e - s, leafPtr, leafLen)) continue;

    if (!ambiguous) {
      addUniqueSpan(starts, ends, cntBox, 512, s, e);
    } else {
      let encSym: i32 = enclosingSymAtOffset(tp, s);
      if (encSym == targetSymId) {
        addUniqueSpan(starts, ends, cntBox, 512, s, e);
      } else {
        let scopeId: i32 = encSym >= 0 ? encSym : -1;
        let resSym: i32 = sysmlResolveName(tp, scopeId, leafId);
        if (resSym == targetSymId) {
          addUniqueSpan(starts, ends, cntBox, 512, s, e);
        } else if (targetSym.parentId >= 0) {
          let chSym: i32 = sysmlResolveMember(tp, targetSym.parentId, leafId);
          if (chSym == targetSymId) {
            addUniqueSpan(starts, ends, cntBox, 512, s, e);
          }
        }
      }
    }
  }

  if (cntBox[0] <= 0) return -1;

  let sess: usize = unparseSessionNew(srcAddr, srcLen);
  let tx: usize = unparseTxBegin(sess);
  for (let i: i32 = 0; i < cntBox[0]; i += 1) {
    unparseTxReplaceRange(tx, starts[i], ends[i], newNamePtr as usize, newNameLen);
  }
  unparseTxCommit(tx);
  let tmpOut: usize = bufNew(srcLen + cntBox[0] * newNameLen + 64);
  unparseSessionEmit(sess, tmpOut);
  copyIntoOut(tmpOut, out);
  return 0;
}

@unsafe
function findTypedRelTargetNode(arenaPtr: usize, srcPtr: usize, nodeId: i32, depth: i32): i32 {
  if (nodeId < 0 || depth > 10) return -1;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (cn.kind == CST_R_REL_PART) {
    let opC: i32 = cstChildByField(arenaPtr, nodeId, CST_F_OP);
    if (opC >= 0) {
      let opn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, opC));
      let os: i32 = trimStart(srcPtr, opn.start, opn.end);
      let oe: i32 = trimEnd(srcPtr, os, opn.end);
      let ol: i32 = oe - os;
      if (
        stdSliceEq(srcPtr + (os as usize), ol, ":" as usize, 1) ||
        (ol >= 5 && stdSliceEq(srcPtr + (os as usize), 5, "typed" as usize, 5)) ||
        (ol >= 7 && stdSliceEq(srcPtr + (os as usize), 7, "defined" as usize, 7))
      ) {
        let ch: i32 = cn.firstChild;
        while (ch >= 0) {
          let chn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, ch));
          if (chn.kind == CST_R_REL_TARGET) return ch;
          ch = chn.nextSibling;
        }
      }
    }
    return -1;
  }
  if (cn.kind == CST_R_BLOCK_BODY) return -1;
  let ch: i32 = cn.firstChild;
  while (ch >= 0) {
    let sub: i32 = findTypedRelTargetNode(arenaPtr, srcPtr, ch, depth + 1);
    if (sub >= 0) return sub;
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
  return -1;
}

// 3. Change (or add) the declared `: Type` of `elemName` to `newType`.
@unsafe
export fn sysmlWbRetype(
  srcPtr: ptr<u8>,
  srcLen: i32,
  elemNamePtr: ptr<u8>,
  elemNameLen: i32,
  newTypePtr: ptr<u8>,
  newTypeLen: i32,
  out: ptr<Buf>
): i32 {
  if (
    (srcPtr as usize) == 0 ||
    srcLen <= 0 ||
    (elemNamePtr as usize) == 0 ||
    elemNameLen <= 0 ||
    (newTypePtr as usize) == 0 ||
    newTypeLen <= 0 ||
    (out as usize) == 0
  ) {
    return -1;
  }
  let srcAddr: usize = srcPtr as usize;
  let arenaPtr: usize = sysmlGlrParseArena(srcAddr, srcLen);
  if (arenaPtr == 0) return -1;
  let tp: usize = sysmlIndexProgram(arenaPtr, 1);

  let targetSymId: i32 = resolveFlexibleSym(tp, elemNamePtr as usize, elemNameLen);
  if (targetSymId < 0) return -1;
  let targetSym: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, targetSymId));

  let sess: usize = unparseSessionNew(srcAddr, srcLen);
  let tx: usize = unparseTxBegin(sess);

  let tgtNode: i32 = findTypedRelTargetNode(arenaPtr, srcAddr, targetSym.cstNodeId, 0);
  if (tgtNode >= 0) {
    let tn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, tgtNode));
    let s: i32 = trimStart(srcAddr, tn.start, tn.end);
    let e: i32 = trimEnd(srcAddr, s, tn.end);
    unparseTxReplaceRange(tx, s, e, newTypePtr as usize, newTypeLen);
  } else {
    // Fallback: check REL_TYPED_BY edge in SysmlTable
    let tbl: SysmlTable = changetype<SysmlTable>(tp);
    let foundRel: bool = false;
    for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
      let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
      if (r.ownerSymId == targetSymId && r.kind == REL_TYPED_BY) {
        let s: i32 = trimStart(srcAddr, r.startByte, r.endByte);
        let e: i32 = trimEnd(srcAddr, s, r.endByte);
        unparseTxReplaceRange(tx, s, e, newTypePtr as usize, newTypeLen);
        foundRel = true;
        break;
      }
    }
    if (!foundRel) {
      // Insert ` : <newType>` after the element name
      let nameNode: i32 = findDeepFieldNoBlock(arenaPtr, targetSym.cstNodeId, CST_F_NAME, 0);
      if (nameNode < 0) return -1;
      let nn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nameNode));
      let insPos: i32 = trimEnd(srcAddr, nn.start, nn.end);
      let frag: usize = bufNew(newTypeLen + 8);
      emitCstr(frag, " : " as ptr<u8>);
      emitSlice(frag, newTypePtr as usize, newTypeLen);
      let fb: InternalBuf = changetype<InternalBuf>(frag);
      unparseTxInsertAt(tx, insPos, fb.data as usize, fb.len);
    }
  }

  unparseTxCommit(tx);
  let tmpOut: usize = bufNew(srcLen + newTypeLen + 32);
  unparseSessionEmit(sess, tmpOut);
  copyIntoOut(tmpOut, out);
  return 0;
}

// 4. Insert `connect <srcEnd> to <dstEnd>;` inside `parentName`.
@unsafe
export fn sysmlWbConnect(
  srcPtr: ptr<u8>,
  srcLen: i32,
  parentNamePtr: ptr<u8>,
  parentNameLen: i32,
  srcEndPtr: ptr<u8>,
  srcEndLen: i32,
  dstEndPtr: ptr<u8>,
  dstEndLen: i32,
  out: ptr<Buf>
): i32 {
  if (
    (srcPtr as usize) == 0 ||
    srcLen <= 0 ||
    (parentNamePtr as usize) == 0 ||
    parentNameLen <= 0 ||
    (srcEndPtr as usize) == 0 ||
    srcEndLen <= 0 ||
    (dstEndPtr as usize) == 0 ||
    dstEndLen <= 0 ||
    (out as usize) == 0
  ) {
    return -1;
  }
  let srcAddr: usize = srcPtr as usize;
  let arenaPtr: usize = sysmlGlrParseArena(srcAddr, srcLen);
  if (arenaPtr == 0) return -1;
  let tp: usize = sysmlIndexProgram(arenaPtr, 1);

  let parentSymId: i32 = resolveFlexibleSym(tp, parentNamePtr as usize, parentNameLen);
  if (parentSymId < 0) return -1;
  let parentSym: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, parentSymId));

  let stmt: usize = bufNew(srcEndLen + dstEndLen + 24);
  emitCstr(stmt, "connect " as ptr<u8>);
  emitSlice(stmt, srcEndPtr as usize, srcEndLen);
  emitCstr(stmt, " to " as ptr<u8>);
  emitSlice(stmt, dstEndPtr as usize, dstEndLen);
  bufByte(stmt, 59); // ';'
  let sb: InternalBuf = changetype<InternalBuf>(stmt);

  let sess: usize = unparseSessionNew(srcAddr, srcLen);
  let tx: usize = unparseTxBegin(sess);
  if (!insertStmtIntoParent(tx, srcAddr, srcLen, arenaPtr, parentSym, sb.data as usize, sb.len)) {
    return -1;
  }
  unparseTxCommit(tx);
  let tmpOut: usize = bufNew(srcLen + sb.len + 64);
  unparseSessionEmit(sess, tmpOut);
  copyIntoOut(tmpOut, out);
  return 0;
}

// 5. Update (or insert) the initializer expression of attribute/feature `attrName` to `newExpr`.
@unsafe
export fn sysmlWbUpdateAttr(
  srcPtr: ptr<u8>,
  srcLen: i32,
  attrNamePtr: ptr<u8>,
  attrNameLen: i32,
  newExprPtr: ptr<u8>,
  newExprLen: i32,
  out: ptr<Buf>
): i32 {
  if (
    (srcPtr as usize) == 0 ||
    srcLen <= 0 ||
    (attrNamePtr as usize) == 0 ||
    attrNameLen <= 0 ||
    (newExprPtr as usize) == 0 ||
    newExprLen <= 0 ||
    (out as usize) == 0
  ) {
    return -1;
  }
  let srcAddr: usize = srcPtr as usize;
  let arenaPtr: usize = sysmlGlrParseArena(srcAddr, srcLen);
  if (arenaPtr == 0) return -1;
  let tp: usize = sysmlIndexProgram(arenaPtr, 1);

  let attrSymId: i32 = resolveFlexibleSym(tp, attrNamePtr as usize, attrNameLen);
  if (attrSymId < 0) return -1;
  let attrSym: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, attrSymId));

  let sess: usize = unparseSessionNew(srcAddr, srcLen);
  let tx: usize = unparseTxBegin(sess);

  if (attrSym.valCstId >= 0) {
    let vn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, attrSym.valCstId));
    let s: i32 = trimStart(srcAddr, vn.start, vn.end);
    let e: i32 = trimEnd(srcAddr, s, vn.end);
    unparseTxReplaceRange(tx, s, e, newExprPtr as usize, newExprLen);
  } else {
    // Insert ` = <newExpr>` right before trailing `;` or `{`
    let insPos: i32 = attrSym.endByte - 1;
    if (insPos >= srcLen) insPos = srcLen - 1;
    while (insPos > attrSym.startByte) {
      let c: i32 = load<u8>(srcAddr + (insPos as usize)) as i32;
      if (c == 59 || c == 123) break;
      insPos -= 1;
    }
    if (insPos <= attrSym.startByte) return -1;
    while (insPos > attrSym.startByte) {
      let c: i32 = load<u8>(srcAddr + ((insPos - 1) as usize)) as i32;
      if (c == 32 || c == 9) insPos -= 1;
      else break;
    }
    let frag: usize = bufNew(newExprLen + 8);
    emitCstr(frag, " = " as ptr<u8>);
    emitSlice(frag, newExprPtr as usize, newExprLen);
    let fb: InternalBuf = changetype<InternalBuf>(frag);
    unparseTxInsertAt(tx, insPos, fb.data as usize, fb.len);
  }

  unparseTxCommit(tx);
  let tmpOut: usize = bufNew(srcLen + newExprLen + 32);
  unparseSessionEmit(sess, tmpOut);
  copyIntoOut(tmpOut, out);
  return 0;
}
