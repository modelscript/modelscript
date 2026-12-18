// SPDX-License-Identifier: AGPL-3.0-or-later
// GLR-backed multi-file Tier-1 module loader using generated-glr-table + cst-to-ast.
import {
  alloc,
  arenaMark,
  arenaReset,
  host_eprint,
  host_exit,
  host_read_file,
  scratchAlloc,
  scratchMark,
  scratchReset,
  sliceEq,
} from "../stage0/arena";
import {
  AstNode,
  newNode,
  NK_ARRAY_LIT,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_CALL,
  NK_CAST,
  NK_CLASS,
  NK_COALESCE,
  NK_COMP,
  NK_COMPTIME_IF,
  NK_DEFER,
  NK_ENTITY,
  NK_ENUM,
  NK_EXPR_STMT,
  NK_FIELD,
  NK_FN,
  NK_FOR,
  NK_FOR_IN,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_IMPL,
  NK_IMPORT,
  NK_INDEX,
  NK_IS,
  NK_JUMP,
  NK_LAMBDA,
  NK_LET,
  NK_MACRO_FN,
  NK_MATCH,
  NK_MEMBER,
  NK_METACLASS,
  NK_NEWTYPE,
  NK_OPT_MEMBER,
  NK_PARAM,
  NK_PATH_INV,
  NK_PATH_REC,
  NK_PROGRAM,
  NK_PROP,
  NK_QUERY,
  NK_RANGE,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_SLICE,
  NK_SPREAD,
  NK_STRUCT,
  NK_SYM_BLOCK,
  NK_TERNARY,
  NK_TRAIT,
  NK_TYPE_NAMED,
  NK_UNARY,
  NK_WHILE,
  NK_WITH,
} from "../stage0/ast";
import { TK_IN } from "../stage0/lexer";
import { CST_ERROR, CstNode, cstNodePtr } from "../dsl/linear-cst";
import { Buf, bufByte, bufBytes, bufI32, bufNew, bufStr } from "./buf";
import { glrLowerErrorCount, hasTopExecStmts, lowerGlrCstToAst, synthesizeMainFromTopStmts } from "./cst-to-ast";
import { aotGlrLastArena, parseWithAotGlr } from "./generated-glr-table";
import { resolvePackageImportGlr } from "./pkg";

struct GlrLoadedPath {
  ptr: usize;
  len: i32;
  expHead: usize;
  next: usize;
}

struct GlrPrivSym {
  oldPtr: usize;
  oldLen: i32;
  newPtr: usize;
  newLen: i32;
  next: usize;
}

struct GlrShadowSym {
  ptr: usize;
  len: i32;
  next: usize;
}

let firstLoadedGlr: usize = 0;
let firstExportedSymGlr: usize = 0;
let nextModuleIdGlr: i32 = 0;
let mergedTailGlr: usize = 0;

function findLoadedGlr(ptr: usize, len: i32): usize {
  let cur: usize = firstLoadedGlr;
  while (cur != 0) {
    let lp: GlrLoadedPath = cur as GlrLoadedPath;
    if (sliceEq(lp.ptr, lp.len, ptr, len)) return cur;
    cur = lp.next;
  }
  return 0;
}

@unsafe
function markLoadedGlr(ptr: usize, len: i32): usize {
  let lpPtr: usize = alloc(sizeof(GlrLoadedPath));
  let lp: GlrLoadedPath = lpPtr as GlrLoadedPath;
  lp.ptr = ptr;
  lp.len = len;
  lp.expHead = 0;
  lp.next = firstLoadedGlr;
  firstLoadedGlr = lpPtr;
  return lpPtr;
}

@unsafe
function claimExportedSymGlr(ptr: usize, len: i32): void {
  let ssPtr: usize = alloc(sizeof(GlrShadowSym));
  let ss: GlrShadowSym = ssPtr as GlrShadowSym;
  ss.ptr = ptr;
  ss.len = len;
  ss.next = firstExportedSymGlr;
  firstExportedSymGlr = ssPtr;
}

@unsafe
function dirnameLenGlr(pathPtr: usize, pathLen: i32): i32 {
  let i: i32 = pathLen - 1;
  while (i >= 0) {
    let ch: i32 = load<u8>(pathPtr + (i as usize)) as i32;
    if (ch == 47 || ch == 92) return i + 1;
    i -= 1;
  }
  return 0;
}

@unsafe
function isDotDotGlr(ptr: usize, start: i32, len: i32): bool {
  return len == 2 && load<u8>(ptr + (start as usize)) == 46 && load<u8>(ptr + ((start + 1) as usize)) == 46;
}

@unsafe
function canonicalizePathGlr(rawPtr: usize, rawLen: i32, outLenPtr: usize): usize {
  if (rawLen <= 0) {
    store<i32>(outLenPtr, 0);
    return alloc(1);
  }
  let mark: usize = scratchMark();
  let firstCh: i32 = load<u8>(rawPtr) as i32;
  let isAbs: bool = firstCh == 47 || firstCh == 92;
  let maxSegs: i32 = rawLen + 1;
  let segStarts: ptr<i32> = scratchAlloc(maxSegs * 4) as ptr<i32>;
  let segLens: ptr<i32> = scratchAlloc(maxSegs * 4) as ptr<i32>;
  let segCount: i32 = 0;

  let i: i32 = 0;
  while (i < rawLen) {
    while (i < rawLen) {
      let ch: i32 = load<u8>(rawPtr + (i as usize)) as i32;
      if (ch != 47 && ch != 92) break;
      i += 1;
    }
    if (i >= rawLen) break;
    let sStart: i32 = i;
    while (i < rawLen) {
      let ch: i32 = load<u8>(rawPtr + (i as usize)) as i32;
      if (ch == 47 || ch == 92) break;
      i += 1;
    }
    let sLen: i32 = i - sStart;
    if (sLen == 1 && (load<u8>(rawPtr + (sStart as usize)) as i32) == 46) {
      continue;
    }
    if (isDotDotGlr(rawPtr, sStart, sLen)) {
      if (segCount > 0 && !isDotDotGlr(rawPtr, segStarts[segCount - 1], segLens[segCount - 1])) {
        segCount -= 1;
      } else if (!isAbs) {
        segStarts[segCount] = sStart;
        segLens[segCount] = 2;
        segCount += 1;
      }
      continue;
    }
    segStarts[segCount] = sStart;
    segLens[segCount] = sLen;
    segCount += 1;
  }

  if (segCount == 0) {
    scratchReset(mark);
    let buf: usize = alloc(2);
    store<u8>(buf, 47 if isAbs else 46);
    store<i32>(outLenPtr, 1);
    return buf;
  }

  let totalLen: i32 = 1 if isAbs else 0;
  for (let k: i32 = 0; k < segCount; k++) {
    if (k > 0) totalLen += 1;
    totalLen += segLens[k];
  }

  let outBuf: usize = alloc(totalLen + 1);
  let pos: i32 = 0;
  if (isAbs) {
    store<u8>(outBuf, 47);
    pos = 1;
  }
  for (let k: i32 = 0; k < segCount; k++) {
    if (k > 0) {
      store<u8>(outBuf + (pos as usize), 47);
      pos += 1;
    }
    let ss: i32 = segStarts[k];
    let sl: i32 = segLens[k];
    for (let j: i32 = 0; j < sl; j++) {
      store<u8>(outBuf + ((pos + j) as usize), load<u8>(rawPtr + ((ss + j) as usize)));
    }
    pos += sl;
  }
  store<i32>(outLenPtr, totalLen);
  scratchReset(mark);
  return outBuf;
}

@unsafe
function lowerAsciiGlr(c: i32): i32 {
  if (c >= 65 && c <= 90) return c + 32;
  return c;
}

@unsafe
function endsWithExtGlr(pathPtr: usize, pathLen: i32, extPtr: usize, extLen: i32): bool {
  if (pathPtr == 0 || pathLen < extLen) return false;
  let off: i32 = pathLen - extLen;
  for (let i: i32 = 0; i < extLen; i++) {
    let a: i32 = lowerAsciiGlr(load<u8>(pathPtr + ((off + i) as usize)) as i32);
    let b: i32 = lowerAsciiGlr(load<u8>(extPtr + (i as usize)) as i32);
    if (a != b) return false;
  }
  return true;
}

@unsafe
function detectPolyglotExtGlr(p: usize, len: i32): i32 {
  if (endsWithExtGlr(p, len, ".mo" as usize, 3)) return 1;
  if (endsWithExtGlr(p, len, ".sysml" as usize, 6)) return 2;
  if (endsWithExtGlr(p, len, ".kerml" as usize, 6)) return 2;
  if (endsWithExtGlr(p, len, ".raw" as usize, 4)) return 3;
  if (endsWithExtGlr(p, len, ".dyr" as usize, 4)) return 3;
  if (endsWithExtGlr(p, len, ".pscx" as usize, 5)) return 4;
  return 0;
}

@unsafe
function buildExactImportPathGlr(
  basePtr: usize,
  baseLen: i32,
  relPtr: usize,
  relLen: i32,
  outLenPtr: usize
): usize {
  if (relLen > 0 && (load<u8>(relPtr) as i32) == 47) {
    return canonicalizePathGlr(relPtr, relLen, outLenPtr);
  }
  let dirLen: i32 = dirnameLenGlr(basePtr, baseLen);
  let rawLen: i32 = dirLen + relLen;
  let mark: usize = scratchMark();
  let rawBuf: usize = scratchAlloc(rawLen + 1);
  for (let i: i32 = 0; i < dirLen; i++) {
    store<u8>(rawBuf + (i as usize), load<u8>(basePtr + (i as usize)));
  }
  for (let i: i32 = 0; i < relLen; i++) {
    store<u8>(rawBuf + ((dirLen + i) as usize), load<u8>(relPtr + (i as usize)));
  }
  let outBuf: usize = canonicalizePathGlr(rawBuf, rawLen, outLenPtr);
  scratchReset(mark);
  return outBuf;
}

@unsafe
function buildImportPathGlr(
  basePtr: usize,
  baseLen: i32,
  relPtr: usize,
  relLen: i32,
  ext0: i32,
  ext1: i32,
  ext2: i32,
  outLenPtr: usize
): usize {
  let dirLen: i32 = dirnameLenGlr(basePtr, baseLen);
  let rawLen: i32 = dirLen + relLen + 3;
  let mark: usize = scratchMark();
  let rawBuf: usize = scratchAlloc(rawLen + 1);
  for (let i: i32 = 0; i < dirLen; i++) {
    store<u8>(rawBuf + (i as usize), load<u8>(basePtr + (i as usize)));
  }
  for (let i: i32 = 0; i < relLen; i++) {
    store<u8>(rawBuf + ((dirLen + i) as usize), load<u8>(relPtr + (i as usize)));
  }
  store<u8>(rawBuf + ((dirLen + relLen) as usize), ext0 as u8);
  store<u8>(rawBuf + ((dirLen + relLen + 1) as usize), ext1 as u8);
  store<u8>(rawBuf + ((dirLen + relLen + 2) as usize), ext2 as u8);
  let outBuf: usize = canonicalizePathGlr(rawBuf, rawLen, outLenPtr);
  scratchReset(mark);
  return outBuf;
}

@unsafe
function readWholeFileGlr(pathPtr: usize, pathLen: i32, outLenPtr: usize): usize {
  let cap: i32 = 524288;
  let mark: usize = scratchMark();
  while (true) {
    let tmpBuf: usize = scratchAlloc(cap);
    let n: i32 = host_read_file(pathPtr, pathLen, tmpBuf, cap);
    if (n == -2 || n >= cap) {
      scratchReset(mark);
      cap = cap * 2;
      continue;
    }
    store<i32>(outLenPtr, n);
    if (n < 0) {
      scratchReset(mark);
      return 0;
    }
    let outBuf: usize = alloc(n + 1);
    for (let i: i32 = 0; i < n; i++) {
      store<u8>(outBuf + (i as usize), load<u8>(tmpBuf + (i as usize)));
    }
    scratchReset(mark);
    return outBuf;
  }
  return 0;
}

@unsafe
function makeMangledNameGlr(modId: i32, ptr: usize, len: i32, outLenPtr: usize): usize {
  let buf: usize = alloc(len + 16);
  store<u8>(buf, 95);
  store<u8>(buf + 1, 109);
  let pos: i32 = 2;
  if (modId == 0) {
    store<u8>(buf + 2, 48);
    pos = 3;
  } else {
    let tmp: usize = alloc(12);
    let ti: i32 = 0;
    let v: i32 = modId;
    while (v > 0) {
      store<u8>(tmp + (ti as usize), (48 + (v % 10)) as u8);
      ti += 1;
      v = v / 10;
    }
    while (ti > 0) {
      ti -= 1;
      store<u8>(buf + (pos as usize), load<u8>(tmp + (ti as usize)));
      pos += 1;
    }
  }
  store<u8>(buf + (pos as usize), 95);
  pos += 1;
  for (let i: i32 = 0; i < len; i++) store<u8>(buf + ((pos + i) as usize), load<u8>(ptr + (i as usize)));
  store<i32>(outLenPtr, pos + len);
  return buf;
}

function findPrivSymGlr(head: usize, ptr: usize, len: i32): usize {
  let cur: usize = head;
  while (cur != 0) {
    let ps: GlrPrivSym = cur as GlrPrivSym;
    if (sliceEq(ps.oldPtr, ps.oldLen, ptr, len)) return cur;
    cur = ps.next;
  }
  return 0;
}

function isShadowedGlr(shadowHead: usize, ptr: usize, len: i32): bool {
  let cur: usize = shadowHead;
  while (cur != 0) {
    let ss: GlrShadowSym = cur as GlrShadowSym;
    if (sliceEq(ss.ptr, ss.len, ptr, len)) return true;
    cur = ss.next;
  }
  return false;
}

function pushShadowGlr(shadowHead: usize, ptr: usize, len: i32): usize {
  if (len <= 0 || ptr == 0) return shadowHead;
  let ssPtr: usize = scratchAlloc(sizeof(GlrShadowSym));
  let ss: GlrShadowSym = ssPtr as GlrShadowSym;
  ss.ptr = ptr;
  ss.len = len;
  ss.next = shadowHead;
  return ssPtr;
}

function mangleAstRefsGlr(nodePtr: usize, privHead: usize, shadowHead: usize): void {
  if (nodePtr == 0 || privHead == 0) return;
  let node: AstNode = nodePtr as AstNode;
  let k: i32 = node.kind;
  if (k == NK_IDENT) {
    if (node.nameLen > 0 && !isShadowedGlr(shadowHead, node.namePtr, node.nameLen)) {
      let psPtr: usize = findPrivSymGlr(privHead, node.namePtr, node.nameLen);
      if (psPtr != 0) {
        let ps: GlrPrivSym = psPtr as GlrPrivSym;
        node.namePtr = ps.newPtr;
        node.nameLen = ps.newLen;
      }
    }
    return;
  }
  if (k == NK_TYPE_NAMED) {
    if (node.op == 0 && node.nameLen > 0 && !isShadowedGlr(shadowHead, node.namePtr, node.nameLen)) {
      let psPtr: usize = findPrivSymGlr(privHead, node.namePtr, node.nameLen);
      if (psPtr != 0) {
        let ps: GlrPrivSym = psPtr as GlrPrivSym;
        node.namePtr = ps.newPtr;
        node.nameLen = ps.newLen;
      }
    }
    let tc: usize = node.firstChild;
    while (tc != 0) { mangleAstRefsGlr(tc, privHead, shadowHead); tc = (tc as AstNode).next; }
    return;
  }
  if (k == NK_PARAM) {
    mangleAstRefsGlr(node.typeNode, privHead, shadowHead);
    return;
  }
  if (k == NK_NEWTYPE) {
    mangleAstRefsGlr(node.typeNode, privHead, shadowHead);
    return;
  }
  if (k == NK_FN || k == NK_MACRO_FN) {
    mangleAstRefsGlr(node.extra, privHead, shadowHead);
    mangleAstRefsGlr(node.typeNode, privHead, shadowHead);
    let mark: usize = scratchMark();
    let fnShadow: usize = shadowHead;
    let p: usize = node.firstChild;
    while (p != 0) {
      mangleAstRefsGlr(p, privHead, shadowHead);
      let pn: AstNode = p as AstNode;
      if (pn.kind == NK_PARAM && pn.nameLen > 0) {
        fnShadow = pushShadowGlr(fnShadow, pn.namePtr, pn.nameLen);
      }
      p = pn.next;
    }
    mangleAstRefsGlr(node.right, privHead, fnShadow);
    scratchReset(mark);
    return;
  }
  if (k == NK_LAMBDA) {
    let mark: usize = scratchMark();
    let lamShadow: usize = shadowHead;
    let p: usize = node.firstChild;
    while (p != 0) {
      mangleAstRefsGlr(p, privHead, shadowHead);
      let pn: AstNode = p as AstNode;
      if (pn.kind == NK_PARAM && pn.nameLen > 0) {
        lamShadow = pushShadowGlr(lamShadow, pn.namePtr, pn.nameLen);
      }
      p = pn.next;
    }
    mangleAstRefsGlr(node.right, privHead, lamShadow);
    scratchReset(mark);
    return;
  }
  if (k == NK_BLOCK) {
    let mark: usize = scratchMark();
    let blkShadow: usize = shadowHead;
    let c: usize = node.firstChild;
    while (c != 0) {
      mangleAstRefsGlr(c, privHead, blkShadow);
      let cn: AstNode = c as AstNode;
      if (cn.kind == NK_LET && cn.nameLen > 0) {
        blkShadow = pushShadowGlr(blkShadow, cn.namePtr, cn.nameLen);
      }
      c = cn.next;
    }
    scratchReset(mark);
    return;
  }
  if (k == NK_RECORD_LIT) {
    if (node.nameLen > 0 && !isShadowedGlr(shadowHead, node.namePtr, node.nameLen)) {
      let psPtr: usize = findPrivSymGlr(privHead, node.namePtr, node.nameLen);
      if (psPtr != 0) {
        let ps: GlrPrivSym = psPtr as GlrPrivSym;
        node.namePtr = ps.newPtr;
        node.nameLen = ps.newLen;
      }
    }
    mangleAstRefsGlr(node.left, privHead, shadowHead);
    mangleAstRefsGlr(node.extra, privHead, shadowHead);
    let c: usize = node.firstChild;
    while (c != 0) { mangleAstRefsGlr(c, privHead, shadowHead); c = (c as AstNode).next; }
    return;
  }
  if (k == NK_ARRAY_LIT || k == NK_SYM_BLOCK || k == NK_STRUCT || k == NK_CLASS || k == NK_TRAIT || k == NK_ENUM) {
    let c: usize = node.firstChild;
    while (c != 0) { mangleAstRefsGlr(c, privHead, shadowHead); c = (c as AstNode).next; }
    return;
  }
  if (k == NK_IMPL) {
    mangleAstRefsGlr(node.typeNode, privHead, shadowHead);
    let c: usize = node.firstChild;
    while (c != 0) { mangleAstRefsGlr(c, privHead, shadowHead); c = (c as AstNode).next; }
    return;
  }
  if (k == NK_METACLASS || k == NK_ENTITY) {
    mangleAstRefsGlr(node.typeNode, privHead, shadowHead);
    mangleAstRefsGlr(node.left, privHead, shadowHead);
    let c: usize = node.firstChild;
    while (c != 0) { mangleAstRefsGlr(c, privHead, shadowHead); c = (c as AstNode).next; }
    return;
  }
  if (k == NK_MATCH) {
    mangleAstRefsGlr(node.left, privHead, shadowHead);
    let c: usize = node.firstChild;
    while (c != 0) {
      let arm: AstNode = c as AstNode;
      if (arm.kind == NK_PROP && arm.extLen > 0) {
        let mark: usize = scratchMark();
        let armShadow: usize = pushShadowGlr(shadowHead, arm.extPtr, arm.extLen);
        mangleAstRefsGlr(arm.typeNode, privHead, armShadow);
        mangleAstRefsGlr(arm.left, privHead, armShadow);
        mangleAstRefsGlr(arm.right, privHead, armShadow);
        scratchReset(mark);
      } else {
        mangleAstRefsGlr(c, privHead, shadowHead);
      }
      c = arm.next;
    }
    return;
  }
  if (k == NK_PROP) {
    mangleAstRefsGlr(node.typeNode, privHead, shadowHead);
    mangleAstRefsGlr(node.left, privHead, shadowHead);
    mangleAstRefsGlr(node.right, privHead, shadowHead);
    return;
  }
  if (k == NK_GLOBAL_LET || k == NK_LET || k == NK_FIELD) {
    mangleAstRefsGlr(node.typeNode, privHead, shadowHead);
    mangleAstRefsGlr(node.right, privHead, shadowHead);
    return;
  }
  if (k == NK_CAST || k == NK_IS) {
    mangleAstRefsGlr(node.left, privHead, shadowHead);
    mangleAstRefsGlr(node.typeNode, privHead, shadowHead);
    return;
  }
  if (k == NK_RETURN || k == NK_EXPR_STMT || k == NK_UNARY || k == NK_MEMBER || k == NK_OPT_MEMBER || k == NK_DEFER || k == NK_SPREAD || k == NK_PATH_REC || k == NK_PATH_INV) {
    mangleAstRefsGlr(node.left, privHead, shadowHead);
    return;
  }
  if (k == NK_IF || k == NK_TERNARY || k == NK_COMPTIME_IF || k == NK_SLICE) {
    mangleAstRefsGlr(node.left, privHead, shadowHead);
    mangleAstRefsGlr(node.right, privHead, shadowHead);
    mangleAstRefsGlr(node.extra, privHead, shadowHead);
    return;
  }
  if (k == NK_COMP) {
    mangleAstRefsGlr(node.right, privHead, shadowHead);
    let mark: usize = scratchMark();
    let cShadow: usize = shadowHead;
    if (node.nameLen > 0) cShadow = pushShadowGlr(cShadow, node.namePtr, node.nameLen);
    mangleAstRefsGlr(node.left, privHead, cShadow);
    mangleAstRefsGlr(node.extra, privHead, cShadow);
    scratchReset(mark);
    return;
  }
  if (k == NK_QUERY) {
    mangleAstRefsGlr(node.left, privHead, shadowHead);
    let mark: usize = scratchMark();
    let qShadow: usize = shadowHead;
    if (node.nameLen > 0) qShadow = pushShadowGlr(qShadow, node.namePtr, node.nameLen);
    let qc: usize = node.firstChild;
    while (qc != 0) {
      let qn: AstNode = qc as AstNode;
      mangleAstRefsGlr(qn.typeNode, privHead, qShadow);
      if (qn.op == 6 && qn.nameLen == 0 && qn.left != 0) {
        let e6: AstNode = qn.left as AstNode;
        if (e6.kind == NK_BINARY && e6.op == TK_IN && e6.left != 0 && (e6.left as AstNode).kind == NK_IDENT) {
          mangleAstRefsGlr(e6.right, privHead, qShadow);
          let vId: AstNode = e6.left as AstNode;
          if (vId.nameLen > 0) qShadow = pushShadowGlr(qShadow, vId.namePtr, vId.nameLen);
          qc = qn.next;
          continue;
        }
      }
      mangleAstRefsGlr(qn.left, privHead, qShadow);
      if ((qn.op == 2 || qn.op == 8) && qn.nameLen > 0) {
        qShadow = pushShadowGlr(qShadow, qn.namePtr, qn.nameLen);
      }
      mangleAstRefsGlr(qn.right, privHead, qShadow);
      if (qn.nameLen > 0 && (qn.op == 6 || qn.op == 7)) {
        qShadow = pushShadowGlr(qShadow, qn.namePtr, qn.nameLen);
      }
      qc = qn.next;
    }
    mangleAstRefsGlr(node.right, privHead, qShadow);
    scratchReset(mark);
    return;
  }
  if (k == NK_FOR_IN) {
    mangleAstRefsGlr(node.left, privHead, shadowHead);
    let mark: usize = scratchMark();
    let fiShadow: usize = shadowHead;
    if (node.nameLen > 0) fiShadow = pushShadowGlr(fiShadow, node.namePtr, node.nameLen);
    mangleAstRefsGlr(node.right, privHead, fiShadow);
    scratchReset(mark);
    return;
  }
  if (k == NK_WHILE || k == NK_BINARY || k == NK_ASSIGN || k == NK_INDEX || k == NK_WITH || k == NK_COALESCE || k == NK_RANGE) {
    mangleAstRefsGlr(node.left, privHead, shadowHead);
    mangleAstRefsGlr(node.right, privHead, shadowHead);
    return;
  }
  if (k == NK_FOR) {
    let mark: usize = scratchMark();
    let forShadow: usize = shadowHead;
    mangleAstRefsGlr(node.extra, privHead, forShadow);
    if (node.extra != 0) {
      let ex: AstNode = node.extra as AstNode;
      if (ex.kind == NK_LET && ex.nameLen > 0) {
        forShadow = pushShadowGlr(forShadow, ex.namePtr, ex.nameLen);
      }
    }
    mangleAstRefsGlr(node.left, privHead, forShadow);
    mangleAstRefsGlr(node.right, privHead, forShadow);
    mangleAstRefsGlr(node.firstChild, privHead, forShadow);
    scratchReset(mark);
    return;
  }
  if (k == NK_CALL || k == NK_JUMP) {
    mangleAstRefsGlr(node.left, privHead, shadowHead);
    mangleAstRefsGlr(node.extra, privHead, shadowHead);
    let a: usize = node.firstChild;
    while (a != 0) { mangleAstRefsGlr(a, privHead, shadowHead); a = (a as AstNode).next; }
    if (k == NK_JUMP && node.right != 0) mangleAstRefsGlr(node.right, privHead, shadowHead);
  }
}

@unsafe
function hasCstErrorNode(arenaPtr: usize, nodeId: i32, depth: i32): bool {
  if (arenaPtr == 0 || depth > 1024 || nodeId < 0) return false;
  let n: CstNode = cstNodePtr(arenaPtr, nodeId) as CstNode;
  if (n.kind == CST_ERROR) return true;
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    if (hasCstErrorNode(arenaPtr, ch, depth + 1)) return true;
    ch = (cstNodePtr(arenaPtr, ch) as CstNode).nextSibling;
  }
  return false;
}

@unsafe
function emitSimpleLoaderError(pathPtr: usize, pathLen: i32, msg: ptr<u8>): void {
  let b: usize = bufNew(256);
  bufBytes(b, pathPtr as ptr<u8>, pathLen);
  bufStr(b, msg);
  let ob: Buf = b as Buf;
  host_eprint(ob.data as usize, ob.len);
}

@unsafe
function reportCstErrorGlr(
  pathPtr: usize,
  pathLen: i32,
  arenaPtr: usize,
  nodeId: i32,
  srcBuf: usize,
  srcLen: i32,
  depth: i32
): bool {
  if (arenaPtr == 0 || depth > 1024 || nodeId < 0) return false;
  let n: CstNode = cstNodePtr(arenaPtr, nodeId) as CstNode;
  if (n.kind == CST_ERROR) {
    let start: i32 = n.start;
    if (start < 0) start = 0;
    if (start > srcLen) start = srcLen;
    let end: i32 = n.end;
    if (end < start) end = start;
    if (end > srcLen) end = srcLen;
    let line: i32 = 1;
    let col: i32 = 1;
    for (let i: i32 = 0; i < start; i++) {
      if ((load<u8>(srcBuf + (i as usize)) as i32) == 10) {
        line += 1;
        col = 1;
      } else {
        col += 1;
      }
    }
    let snipLen: i32 = end - start;
    if (snipLen > 32) snipLen = 32;
    let clippedLen: i32 = 0;
    while (clippedLen < snipLen) {
      let ch: i32 = load<u8>(srcBuf + ((start + clippedLen) as usize)) as i32;
      if (ch == 10 || ch == 13) break;
      clippedLen += 1;
    }
    let b: usize = bufNew(256);
    bufBytes(b, pathPtr as ptr<u8>, pathLen);
    bufByte(b, 58);
    bufI32(b, line);
    bufByte(b, 58);
    bufI32(b, col);
    bufStr(b, ": error: ");
    if (clippedLen > 0) {
      bufStr(b, "unexpected '");
      bufBytes(b, (srcBuf + (start as usize)) as ptr<u8>, clippedLen);
      bufStr(b, "'\n");
    } else {
      bufStr(b, "unexpected syntax\n");
    }
    let ob: Buf = b as Buf;
    host_eprint(ob.data as usize, ob.len);
    return true;
  }
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    if (reportCstErrorGlr(pathPtr, pathLen, arenaPtr, ch, srcBuf, srcLen, depth + 1)) return true;
    ch = (cstNodePtr(arenaPtr, ch) as CstNode).nextSibling;
  }
  return false;
}

@unsafe
function loadModuleGlr(pathPtr: usize, pathLen: i32, mergedProg: usize): usize {
  let existingLp: usize = findLoadedGlr(pathPtr, pathLen);
  if (existingLp != 0) return existingLp;
  let lpPtr: usize = markLoadedGlr(pathPtr, pathLen);

  let lenOut: usize = alloc(4);
  let srcBuf: usize = readWholeFileGlr(pathPtr, pathLen, lenOut);
  let srcLen: i32 = load<i32>(lenOut);
  if (srcLen < 0) {
    host_eprint(pathPtr, pathLen);
    host_exit(2);
    return lpPtr;
  }

  let root: i32 = parseWithAotGlr(srcBuf, srcLen);
  if (root < 0) {
    emitSimpleLoaderError(pathPtr, pathLen, ":1:1: error: parse failed\n");
    host_exit(1);
    return lpPtr;
  }
  if (hasCstErrorNode(aotGlrLastArena(), root, 0)) {
    if (!reportCstErrorGlr(pathPtr, pathLen, aotGlrLastArena(), root, srcBuf, srcLen, 0)) {
      emitSimpleLoaderError(pathPtr, pathLen, ":1:1: error: syntax error\n");
    }
    host_exit(1);
    return lpPtr;
  }
  let progPtr: usize = lowerGlrCstToAst(aotGlrLastArena(), root, srcBuf);
  if (glrLowerErrorCount() > 0) {
    emitSimpleLoaderError(pathPtr, pathLen, ":1:1: error: CST lowering failed\n");
    host_exit(1);
    return lpPtr;
  }
  let prog: AstNode = progPtr as AstNode;
  let modId: i32 = nextModuleIdGlr;
  nextModuleIdGlr += 1;
  if (modId == 0) {
    if (synthesizeMainFromTopStmts(progPtr) < 0) {
      emitSimpleLoaderError(pathPtr, pathLen, ":1:1: error: cannot define both top-level statements and 'main()'\n");
      host_exit(1);
      return lpPtr;
    }
  } else if (hasTopExecStmts(progPtr)) {
    emitSimpleLoaderError(pathPtr, pathLen, ":1:1: error: top-level statements are only allowed in the entry module\n");
    host_exit(1);
    return lpPtr;
  }

  let privHead: usize = 0;
  let expHead: usize = 0;
  let mCur: usize = prog.firstChild;
  while (mCur != 0) {
    let md: AstNode = mCur as AstNode;
    let isPriv: bool =
      (
        (md.kind == NK_FN && (md.op & 3) == 0) ||
        (md.kind == NK_GLOBAL_LET && (md.op & 1) == 0) ||
        ((md.kind == NK_STRUCT || md.kind == NK_CLASS || md.kind == NK_ENUM || md.kind == NK_NEWTYPE) && (md.op & 1) == 0 && modId > 0)
      ) &&
      md.nameLen > 0;
    let isExp: bool =
      !isPriv &&
      md.nameLen > 0 &&
      (md.kind == NK_FN || md.kind == NK_GLOBAL_LET || md.kind == NK_STRUCT || md.kind == NK_CLASS || md.kind == NK_ENUM || md.kind == NK_NEWTYPE) &&
      (md.op & 1) != 0;

    if (isPriv) {
      let newLenOut: usize = alloc(4);
      let newPtr: usize = makeMangledNameGlr(modId, md.namePtr, md.nameLen, newLenOut);
      let newLen: i32 = load<i32>(newLenOut);
      let psPtr: usize = alloc(sizeof(GlrPrivSym));
      let ps: GlrPrivSym = psPtr as GlrPrivSym;
      ps.oldPtr = md.namePtr;
      ps.oldLen = md.nameLen;
      ps.newPtr = newPtr;
      ps.newLen = newLen;
      ps.next = privHead;
      privHead = psPtr;
      md.namePtr = newPtr;
      md.nameLen = newLen;
    } else if (isExp) {
      if (modId > 0 && isShadowedGlr(firstExportedSymGlr, md.namePtr, md.nameLen)) {
        let newLenOut: usize = alloc(4);
        let newPtr: usize = makeMangledNameGlr(modId, md.namePtr, md.nameLen, newLenOut);
        let newLen: i32 = load<i32>(newLenOut);

        let psPtr: usize = alloc(sizeof(GlrPrivSym));
        let ps: GlrPrivSym = psPtr as GlrPrivSym;
        ps.oldPtr = md.namePtr;
        ps.oldLen = md.nameLen;
        ps.newPtr = newPtr;
        ps.newLen = newLen;
        ps.next = privHead;
        privHead = psPtr;

        let esPtr: usize = alloc(sizeof(GlrPrivSym));
        let es: GlrPrivSym = esPtr as GlrPrivSym;
        es.oldPtr = md.namePtr;
        es.oldLen = md.nameLen;
        es.newPtr = newPtr;
        es.newLen = newLen;
        es.next = expHead;
        expHead = esPtr;

        md.namePtr = newPtr;
        md.nameLen = newLen;
        if (md.kind == NK_FN) {
          md.op = md.op & (~1);
        }
      } else {
        claimExportedSymGlr(md.namePtr, md.nameLen);
      }
    }
    mCur = md.next;
  }
  (lpPtr as GlrLoadedPath).expHead = expHead;

  if (privHead != 0) {
    mCur = prog.firstChild;
    while (mCur != 0) {
      mangleAstRefsGlr(mCur, privHead, 0);
      mCur = (mCur as AstNode).next;
    }
  }

  let impHead: usize = 0;
  let cur: usize = prog.firstChild;
  while (cur != 0) {
    let decl: AstNode = cur as AstNode;
    if (decl.kind == NK_IMPORT) {
      let langKind: i32 = detectPolyglotExtGlr(decl.namePtr, decl.nameLen);
      if (langKind > 0) {
        let exactPath: usize = buildExactImportPathGlr(pathPtr, pathLen, decl.namePtr, decl.nameLen, lenOut);
        let exactLen: i32 = load<i32>(lenOut);
        decl.extPtr = exactPath;
        decl.extLen = exactLen;
        decl.resolvedIdx = langKind;
        cur = decl.next;
        continue;
      }
      let targetLpPtr: usize = 0;
      let firstCh: i32 = (load<u8>(decl.namePtr) as i32) if decl.nameLen > 0 else 0;
      if (firstCh != 46 && firstCh != 47 && firstCh != 0) {
        let pkgPath: usize = resolvePackageImportGlr(pathPtr, pathLen, decl.namePtr, decl.nameLen, lenOut);
        let pkgLen: i32 = load<i32>(lenOut);
        if (pkgPath != 0 && pkgLen > 0) {
          let canonPkg: usize = canonicalizePathGlr(pkgPath, pkgLen, lenOut);
          targetLpPtr = loadModuleGlr(canonPkg, load<i32>(lenOut), mergedProg);
        }
      }
      if (targetLpPtr == 0) {
        let pMark: usize = scratchMark();
        let probeBuf: usize = scratchAlloc(16);
        let msPath: usize = buildImportPathGlr(pathPtr, pathLen, decl.namePtr, decl.nameLen, 46, 109, 115, lenOut);
        let msLen: i32 = load<i32>(lenOut);
        let probe: i32 = host_read_file(msPath, msLen, probeBuf, 16);
        scratchReset(pMark);
        if (probe >= 0 || probe == -2) {
          targetLpPtr = loadModuleGlr(msPath, msLen, mergedProg);
        } else {
          let tsPath: usize = buildImportPathGlr(pathPtr, pathLen, decl.namePtr, decl.nameLen, 46, 116, 115, lenOut);
          let tsLen: i32 = load<i32>(lenOut);
          targetLpPtr = loadModuleGlr(tsPath, tsLen, mergedProg);
        }
      }
      let targetExpHead: usize = (targetLpPtr as GlrLoadedPath).expHead if targetLpPtr != 0 else 0;
      if (decl.intVal == 1) {
        if (decl.firstChild == 0) {
          let te: usize = targetExpHead;
          while (te != 0) {
            let ten: GlrPrivSym = te as GlrPrivSym;
            let esPtr: usize = alloc(sizeof(GlrPrivSym));
            let es: GlrPrivSym = esPtr as GlrPrivSym;
            es.oldPtr = ten.oldPtr;
            es.oldLen = ten.oldLen;
            es.newPtr = ten.newPtr;
            es.newLen = ten.newLen;
            es.next = (lpPtr as GlrLoadedPath).expHead;
            (lpPtr as GlrLoadedPath).expHead = esPtr;
            te = ten.next;
          }
        } else {
          let aChild: usize = decl.firstChild;
          while (aChild != 0) {
            let an: AstNode = aChild as AstNode;
            if (an.kind == NK_PROP && an.extLen > 0) {
              let localPtr: usize = an.namePtr if an.nameLen > 0 else an.extPtr;
              let localLen: i32 = an.nameLen if an.nameLen > 0 else an.extLen;
              let mappedPtr: usize = an.extPtr;
              let mappedLen: i32 = an.extLen;
              if (targetExpHead != 0) {
                let expPsPtr: usize = findPrivSymGlr(targetExpHead, an.extPtr, an.extLen);
                if (expPsPtr != 0) {
                  let expPs: GlrPrivSym = expPsPtr as GlrPrivSym;
                  mappedPtr = expPs.newPtr;
                  mappedLen = expPs.newLen;
                }
              }
              if (!sliceEq(localPtr, localLen, mappedPtr, mappedLen)) {
                let esPtr: usize = alloc(sizeof(GlrPrivSym));
                let es: GlrPrivSym = esPtr as GlrPrivSym;
                es.oldPtr = localPtr;
                es.oldLen = localLen;
                es.newPtr = mappedPtr;
                es.newLen = mappedLen;
                es.next = (lpPtr as GlrLoadedPath).expHead;
                (lpPtr as GlrLoadedPath).expHead = esPtr;
              }
            }
            aChild = an.next;
          }
        }
        cur = decl.next;
        continue;
      }
      let aChild: usize = decl.firstChild;
      while (aChild != 0) {
        let an: AstNode = aChild as AstNode;
        if (an.kind == NK_PROP && an.extLen > 0) {
          let localPtr: usize = an.namePtr if an.nameLen > 0 else an.extPtr;
          let localLen: i32 = an.nameLen if an.nameLen > 0 else an.extLen;
          let mappedPtr: usize = an.extPtr;
          let mappedLen: i32 = an.extLen;
          if (targetExpHead != 0) {
            let expPsPtr: usize = findPrivSymGlr(targetExpHead, an.extPtr, an.extLen);
            if (expPsPtr != 0) {
              let expPs: GlrPrivSym = expPsPtr as GlrPrivSym;
              mappedPtr = expPs.newPtr;
              mappedLen = expPs.newLen;
            }
          }
          if (!sliceEq(localPtr, localLen, mappedPtr, mappedLen)) {
            let psPtr: usize = alloc(sizeof(GlrPrivSym));
            let ps: GlrPrivSym = psPtr as GlrPrivSym;
            ps.oldPtr = localPtr;
            ps.oldLen = localLen;
            ps.newPtr = mappedPtr;
            ps.newLen = mappedLen;
            ps.next = impHead;
            impHead = psPtr;
          }
        }
        aChild = an.next;
      }
    }
    cur = decl.next;
  }

  if (impHead != 0) {
    mCur = prog.firstChild;
    while (mCur != 0) {
      mangleAstRefsGlr(mCur, impHead, 0);
      mCur = (mCur as AstNode).next;
    }
  }

  let tail: usize = mergedTailGlr;
  if (tail == 0) {
    tail = (mergedProg as AstNode).firstChild;
    if (tail != 0) {
      while ((tail as AstNode).next != 0) {
        tail = (tail as AstNode).next;
      }
    }
  }
  cur = prog.firstChild;
  while (cur != 0) {
    let decl: AstNode = cur as AstNode;
    let nextDecl: usize = decl.next;
    if (decl.kind != NK_IMPORT || decl.resolvedIdx > 0) {
      decl.next = 0;
      if (tail == 0) {
        (mergedProg as AstNode).firstChild = cur;
      } else {
        (tail as AstNode).next = cur;
      }
      tail = cur;
    }
    cur = nextDecl;
  }
  mergedTailGlr = tail;
  return lpPtr;
}

@unsafe
export function loadEntryProgramGlr(inPath: usize, inLen: i32): usize {
  firstLoadedGlr = 0;
  firstExportedSymGlr = 0;
  nextModuleIdGlr = 0;
  mergedTailGlr = 0;
  let mergedProg: usize = newNode(NK_PROGRAM, 1, 1);
  let lenOut: usize = alloc(4);
  let canonIn: usize = canonicalizePathGlr(inPath, inLen, lenOut);
  let canonLen: i32 = load<i32>(lenOut);
  loadModuleGlr(canonIn, canonLen, mergedProg);
  return mergedProg;
}
