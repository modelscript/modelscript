// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 Variation Point SAT Configuration Resolver & State/Action/Event Trace Explorer.
// Pure GC-free linear-memory ModelScript composing std/formal/sat.ms & std/text/buf.ms.

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import { StdBuf as Buf, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../../std/text/buf";
import { satAddClause, satModelVal, satNew, satSolve } from "../../std/formal/sat";
import { CST_ANON_LIST, CstArena, CstNode, cstNodePtr } from "../../dsl/linear-cst";
import {
  CST_R_BLOCK_BODY,
  CST_R_CONSTRAINT_ASSERT_STMT,
  CST_R_EXPR,
  CST_R_NAMESPACE_MEMBER,
  CST_R_PREFIX_KW,
  CST_R_PREFIX_LIST,
  CST_R_STMT_END,
  CST_R_VALUE_INIT,
  sysmlGlrIsNamedRule,
} from "./glr-tables";
import {
  REL_DISJOINT,
  REL_TRANSITIONS,
  SYM_DEF,
  SYM_USAGE,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlIntern,
  sysmlRelPtr,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymArena,
  sysmlSymPtr,
} from "./indexer";
import {
  SE_BIN,
  SE_BOOL,
  SE_IDENT,
  SE_MEMBER,
  SE_NUM,
  SE_UNARY,
  SOP_AND,
  SOP_EQ,
  SOP_IMPLIES,
  SOP_NEQ,
  SOP_NOT,
  SOP_OR,
  SOP_XOR,
  SysmlExprNode,
  sysmlExprArenaNew,
  sysmlExprPtr,
  sysmlLowerCstExpr,
} from "./expr-ir";
import { sysmlQueryResolve } from "./queries";

@inline
function emitQuote(out: usize): void {
  stdBufByte(out, 34);
}

@unsafe
function emitJsonKey(out: usize, key: ptr<u8>): void {
  emitQuote(out);
  stdBufStr(out, key);
  emitQuote(out);
  stdBufByte(out, 58);
}

@unsafe
function emitJsonStrLit(out: usize, s: ptr<u8>): void {
  emitQuote(out);
  stdBufStr(out, s);
  emitQuote(out);
}

@unsafe
function emitJsonStrSlice(out: usize, p: usize, len: i32): void {
  emitQuote(out);
  if (p != 0 && len > 0) {
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = load<u8>(p + (i as usize)) as i32;
      if (c == 34 || c == 92) {
        stdBufByte(out, 92);
        stdBufByte(out, c);
      } else if (c == 10) {
        stdBufByte(out, 92);
        stdBufByte(out, 110);
      } else if (c == 13) {
        stdBufByte(out, 92);
        stdBufByte(out, 114);
      } else if (c == 9) {
        stdBufByte(out, 92);
        stdBufByte(out, 116);
      } else if (c >= 32) {
        stdBufByte(out, c);
      }
    }
  }
  emitQuote(out);
}

@inline
function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

@unsafe
function isWsByte(c: i32): bool {
  return c == 32 || c == 9 || c == 10 || c == 13;
}

@unsafe
function cstSpanEqLit(srcPtr: usize, s: i32, e: i32, lit: ptr<u8>, len: i32): bool {
  let s0: i32 = s;
  let e0: i32 = e;
  while (s0 < e0 && isWsByte(load<u8>(srcPtr + (s0 as usize)) as i32)) s0 += 1;
  while (e0 > s0 && isWsByte(load<u8>(srcPtr + ((e0 - 1) as usize)) as i32)) e0 -= 1;
  return stdSliceEq(srcPtr + (s0 as usize), e0 - s0, lit as usize, len);
}

@unsafe
function hasCstPrefixKw(arenaPtr: usize, nodeId: i32, lit: ptr<u8>, len: i32, depth: i32): bool {
  if (arenaPtr == 0 || nodeId < 0 || depth > 12) return false;
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let rn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (rn.kind == CST_R_PREFIX_KW) {
    return cstSpanEqLit(a.srcPtr, rn.start, rn.end, lit, len);
  }
  if (depth == 0 || rn.kind == CST_R_PREFIX_LIST || rn.kind == CST_ANON_LIST || (rn.firstChild >= 0 && !sysmlGlrIsNamedRule(rn.kind))) {
    let ch: i32 = rn.firstChild;
    while (ch >= 0) {
      let chn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, ch));
      if (chn.kind != CST_R_BLOCK_BODY) {
        if (hasCstPrefixKw(arenaPtr, ch, lit, len, depth + 1)) return true;
      }
      ch = chn.nextSibling;
    }
  }
  return false;
}

@unsafe
function symIsVariation(tp: usize, symId: i32): bool {
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, symId));
  if (kwIs(tp, se.elemKwId, "variation" as ptr<u8>, 9)) return true;
  return hasCstPrefixKw(sysmlSymArena(tp, symId), se.cstNodeId, "variation" as ptr<u8>, 9, 0);
}

@unsafe
function symIsVariant(tp: usize, symId: i32): bool {
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, symId));
  if (kwIs(tp, se.elemKwId, "variant" as ptr<u8>, 7)) return true;
  return hasCstPrefixKw(sysmlSymArena(tp, symId), se.cstNodeId, "variant" as ptr<u8>, 7, 0);
}

@unsafe
function hasNotPrefixToken(arenaPtr: usize, nodeId: i32): bool {
  if (arenaPtr == 0 || nodeId < 0) return false;
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let rn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  let ch: i32 = rn.firstChild;
  while (ch >= 0) {
    let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, ch));
    if (cn.firstChild < 0 && cstSpanEqLit(a.srcPtr, cn.start, cn.end, "not" as ptr<u8>, 3)) {
      return true;
    }
    ch = cn.nextSibling;
  }
  return false;
}

@unsafe
function collectConstraintExprs(arenaPtr: usize, nodeId: i32, outIds: ptr<i32>, cntPtr: ptr<i32>, maxOut: i32, depth: i32): void {
  if (arenaPtr == 0 || nodeId < 0 || depth > 20 || cntPtr[0] >= maxOut) return;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  let k: i32 = cn.kind;
  if (k == CST_R_EXPR) {
    outIds[cntPtr[0]] = nodeId;
    cntPtr[0] = cntPtr[0] + 1;
    return;
  }
  if (depth == 0 || k == CST_R_BLOCK_BODY || k == CST_R_NAMESPACE_MEMBER || k == CST_R_STMT_END || k == CST_R_VALUE_INIT || k == CST_R_CONSTRAINT_ASSERT_STMT || k == CST_ANON_LIST || (cn.firstChild >= 0 && !sysmlGlrIsNamedRule(k))) {
    let ch: i32 = rnFirst(arenaPtr, nodeId);
    while (ch >= 0) {
      collectConstraintExprs(arenaPtr, ch, outIds, cntPtr, maxOut, depth + 1);
      ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
    }
  }
}

@inline
function rnFirst(arenaPtr: usize, nodeId: i32): i32 {
  return changetype<CstNode>(cstNodePtr(arenaPtr, nodeId)).firstChild;
}

struct ClauseBuf {
  lits: ptr<i32>;
  lens: ptr<i32>;
  offs: ptr<i32>;
  litCount: i32;
  litCap: i32;
  clauseCount: i32;
  clauseCap: i32;
}

function clauseBufNew(): ClauseBuf {
  let p: usize = stdAlloc(sizeof(ClauseBuf) as i32);
  let cb: ClauseBuf = changetype<ClauseBuf>(p);
  cb.litCap = 1024;
  cb.litCount = 0;
  cb.lits = stdAlloc(cb.litCap * 4) as ptr<i32>;
  cb.clauseCap = 512;
  cb.clauseCount = 0;
  cb.lens = stdAlloc(cb.clauseCap * 4) as ptr<i32>;
  cb.offs = stdAlloc(cb.clauseCap * 4) as ptr<i32>;
  return cb;
}

@unsafe
function cbPush1(cb: ClauseBuf, a: i32): void {
  if (cb.clauseCount >= cb.clauseCap || cb.litCount + 1 > cb.litCap) return;
  cb.offs[cb.clauseCount] = cb.litCount;
  cb.lens[cb.clauseCount] = 1;
  cb.lits[cb.litCount] = a;
  cb.litCount += 1;
  cb.clauseCount += 1;
}

@unsafe
function cbPush2(cb: ClauseBuf, a: i32, b: i32): void {
  if (cb.clauseCount >= cb.clauseCap || cb.litCount + 2 > cb.litCap) return;
  cb.offs[cb.clauseCount] = cb.litCount;
  cb.lens[cb.clauseCount] = 2;
  cb.lits[cb.litCount] = a;
  cb.lits[cb.litCount + 1] = b;
  cb.litCount += 2;
  cb.clauseCount += 1;
}

@unsafe
function cbPush3(cb: ClauseBuf, a: i32, b: i32, c: i32): void {
  if (cb.clauseCount >= cb.clauseCap || cb.litCount + 3 > cb.litCap) return;
  cb.offs[cb.clauseCount] = cb.litCount;
  cb.lens[cb.clauseCount] = 3;
  cb.lits[cb.litCount] = a;
  cb.lits[cb.litCount + 1] = b;
  cb.lits[cb.litCount + 2] = c;
  cb.litCount += 3;
  cb.clauseCount += 1;
}

@unsafe
function cbPushSlice(cb: ClauseBuf, arr: ptr<i32>, len: i32): void {
  if (len <= 0 || cb.clauseCount >= cb.clauseCap || cb.litCount + len > cb.litCap) return;
  cb.offs[cb.clauseCount] = cb.litCount;
  cb.lens[cb.clauseCount] = len;
  for (let i: i32 = 0; i < len; i += 1) {
    cb.lits[cb.litCount + i] = arr[i];
  }
  cb.litCount += len;
  cb.clauseCount += 1;
}

@unsafe
function findVariantSatVarByText(
  tp: usize,
  textPtr: usize,
  textLen: i32,
  varSymIds: ptr<i32>,
  varCount: i32
): i32 {
  if (textPtr == 0 || textLen <= 0) return 0;
  for (let i: i32 = 0; i < varCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, varSymIds[i]));
    if (se.nameId >= 0 && stdSliceEq(sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId), textPtr, textLen)) {
      return i + 1;
    }
    if (se.qNameId >= 0 && stdSliceEq(sysmlStrPtr(tp, se.qNameId), sysmlStrLen(tp, se.qNameId), textPtr, textLen)) {
      return i + 1;
    }
  }
  return 0;
}

@unsafe
function encodeVariantBoolExpr(
  cb: ClauseBuf,
  ea: usize,
  eid: i32,
  tp: usize,
  varSymIds: ptr<i32>,
  varCount: i32,
  nextVarPtr: ptr<i32>
): i32 {
  if (eid < 0) return 0;
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (en.kind == SE_IDENT) {
    return findVariantSatVarByText(tp, en.textPtr, en.textLen, varSymIds, varCount);
  }
  if (en.kind == SE_MEMBER) {
    let v: i32 = findVariantSatVarByText(tp, en.textPtr, en.textLen, varSymIds, varCount);
    if (v != 0) return v;
    return encodeVariantBoolExpr(cb, ea, en.right, tp, varSymIds, varCount, nextVarPtr);
  }
  if (en.kind == SE_BOOL) {
    let aux: i32 = nextVarPtr[0];
    nextVarPtr[0] = aux + 1;
    cbPush1(cb, en.boolVal != 0 ? aux : -aux);
    return aux;
  }
  if (en.kind == SE_UNARY && en.op == SOP_NOT) {
    let sub: i32 = encodeVariantBoolExpr(cb, ea, en.left, tp, varSymIds, varCount, nextVarPtr);
    return -sub;
  }
  if (en.kind == SE_BIN) {
    if (en.op == SOP_AND || en.op == SOP_OR || en.op == SOP_IMPLIES || en.op == SOP_XOR || en.op == SOP_EQ || en.op == SOP_NEQ) {
      // Allow `variant == true` / `variant == false` / `variant == 1` / `variant == 0`
      let rn: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, en.right));
      if ((en.op == SOP_EQ || en.op == SOP_NEQ) && (rn.kind == SE_BOOL || rn.kind == SE_NUM)) {
        let lv: i32 = encodeVariantBoolExpr(cb, ea, en.left, tp, varSymIds, varCount, nextVarPtr);
        if (lv == 0) return 0;
        let isTrueVal: bool = rn.kind == SE_BOOL ? (rn.boolVal != 0) : (rn.numVal != 0.0);
        if (en.op == SOP_NEQ) isTrueVal = !isTrueVal;
        return isTrueVal ? lv : -lv;
      }
      let a: i32 = encodeVariantBoolExpr(cb, ea, en.left, tp, varSymIds, varCount, nextVarPtr);
      let b: i32 = encodeVariantBoolExpr(cb, ea, en.right, tp, varSymIds, varCount, nextVarPtr);
      if (a == 0 || b == 0) return 0;
      let outV: i32 = nextVarPtr[0];
      nextVarPtr[0] = outV + 1;
      if (en.op == SOP_AND) {
        cbPush2(cb, -outV, a);
        cbPush2(cb, -outV, b);
        cbPush3(cb, outV, -a, -b);
      } else if (en.op == SOP_OR) {
        cbPush2(cb, outV, -a);
        cbPush2(cb, outV, -b);
        cbPush3(cb, -outV, a, b);
      } else if (en.op == SOP_IMPLIES) {
        cbPush2(cb, outV, a);
        cbPush2(cb, outV, -b);
        cbPush3(cb, -outV, -a, b);
      } else if (en.op == SOP_XOR || en.op == SOP_NEQ) {
        cbPush3(cb, -outV, a, b);
        cbPush3(cb, -outV, -a, -b);
        cbPush3(cb, outV, -a, b);
        cbPush3(cb, outV, a, -b);
      } else {
        // SOP_EQ (iff)
        cbPush3(cb, -outV, -a, b);
        cbPush3(cb, -outV, a, -b);
        cbPush3(cb, outV, a, b);
        cbPush3(cb, outV, -a, -b);
      }
      return outV;
    }
  }
  return 0;
}

// Resolve SysML v2 variation points and valid configurations via DPLL SAT solver.
@unsafe
export fn sysmlResolveVariations(tp: ptr<SysmlTable>, out: ptr<Buf>): i32 {
  let tpAddr: usize = tp as usize;
  let outAddr: usize = out as usize;
  if (tpAddr == 0 || outAddr == 0) return -1;
  let tbl: SysmlTable = changetype<SysmlTable>(tpAddr);

  let maxGroups: i32 = 64;
  let maxVariants: i32 = 128;
  let grpSymIds: ptr<i32> = stdAlloc(maxGroups * 4) as ptr<i32>;
  let grpIsImplicit: ptr<u8> = stdAlloc(maxGroups) as ptr<u8>;
  let grpParentKey: ptr<i32> = stdAlloc(maxGroups * 4) as ptr<i32>;
  let grpVarCounts: ptr<i32> = stdAlloc(maxGroups * 4) as ptr<i32>;
  let grpCount: i32 = 0;

  let varSymIds: ptr<i32> = stdAlloc(maxVariants * 4) as ptr<i32>;
  let varGroupIdx: ptr<i32> = stdAlloc(maxVariants * 4) as ptr<i32>;
  let varCount: i32 = 0;

  // 1. Collect explicit variation points
  for (let i: i32 = 0; i < tbl.symCount && grpCount < maxGroups; i += 1) {
    if (symIsVariation(tpAddr, i)) {
      grpSymIds[grpCount] = i;
      grpIsImplicit[grpCount] = 0;
      grpParentKey[grpCount] = i;
      grpVarCounts[grpCount] = 0;
      grpCount += 1;
    }
  }

  // 2. Collect variant choices and map each to its owning variation group
  for (let i: i32 = 0; i < tbl.symCount && varCount < maxVariants; i += 1) {
    if (!symIsVariant(tpAddr, i)) continue;
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, i));
    let gIdx: i32 = -1;

    // Match ancestor variation group
    let curP: i32 = se.parentId;
    let hop: i32 = 0;
    while (curP >= 0 && hop < 8) {
      for (let g: i32 = 0; g < grpCount; g += 1) {
        if (grpIsImplicit[g] == 0 && grpSymIds[g] == curP) {
          gIdx = g;
          break;
        }
      }
      if (gIdx >= 0) break;
      curP = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, curP)).parentId;
      hop += 1;
    }

    // Or match typed/specialized variation group
    if (gIdx < 0 && (se.typeNameId >= 0 || se.superNameId >= 0)) {
      let targetNameId: i32 = se.typeNameId >= 0 ? se.typeNameId : se.superNameId;
      let tSym: i32 = sysmlQueryResolve(tpAddr, se.parentId, targetNameId);
      if (tSym >= 0) {
        for (let g: i32 = 0; g < grpCount; g += 1) {
          if (grpIsImplicit[g] == 0 && grpSymIds[g] == tSym) {
            gIdx = g;
            break;
          }
        }
      }
    }

    // Fallback: implicit variation group by parentId
    if (gIdx < 0) {
      for (let g: i32 = 0; g < grpCount; g += 1) {
        if (grpIsImplicit[g] != 0 && grpParentKey[g] == se.parentId) {
          gIdx = g;
          break;
        }
      }
      if (gIdx < 0 && grpCount < maxGroups) {
        gIdx = grpCount;
        grpSymIds[grpCount] = se.parentId >= 0 ? se.parentId : i;
        grpIsImplicit[grpCount] = 1;
        grpParentKey[grpCount] = se.parentId;
        grpVarCounts[grpCount] = 0;
        grpCount += 1;
      }
    }

    if (gIdx >= 0) {
      varSymIds[varCount] = i;
      varGroupIdx[varCount] = gIdx;
      grpVarCounts[gIdx] = grpVarCounts[gIdx] + 1;
      varCount += 1;
    }
  }

  // 3. Encode variation space into SAT clauses
  let cb: ClauseBuf = clauseBufNew();
  let nextVarBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  nextVarBox[0] = varCount + 1;

  // At-least-1 & at-most-1 per variation group (having >= 1 variants)
  let grpLits: ptr<i32> = stdAlloc(maxVariants * 4) as ptr<i32>;
  for (let g: i32 = 0; g < grpCount; g += 1) {
    let cnt: i32 = 0;
    for (let v: i32 = 0; v < varCount; v += 1) {
      if (varGroupIdx[v] == g) {
        grpLits[cnt] = v + 1;
        cnt += 1;
      }
    }
    if (cnt == 0) continue;
    // At-least-1
    cbPushSlice(cb, grpLits, cnt);
    // At-most-1 (pairwise mutual exclusion)
    for (let a: i32 = 0; a < cnt; a += 1) {
      for (let b: i32 = a + 1; b < cnt; b += 1) {
        cbPush2(cb, -grpLits[a], -grpLits[b]);
      }
    }
  }

  // Disjoint edges between variants/variations
  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tpAddr, ri));
    if (r.kind != REL_DISJOINT || r.ownerSymId < 0 || r.tgtNameId < 0) continue;
    let vA: i32 = 0;
    for (let v: i32 = 0; v < varCount; v += 1) {
      if (varSymIds[v] == r.ownerSymId) { vA = v + 1; break; }
    }
    let ownerSe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, r.ownerSymId));
    let tgtSym: i32 = sysmlQueryResolve(tpAddr, ownerSe.parentId, r.tgtNameId);
    let vB: i32 = 0;
    if (tgtSym >= 0) {
      for (let v: i32 = 0; v < varCount; v += 1) {
        if (varSymIds[v] == tgtSym) { vB = v + 1; break; }
      }
    }
    if (vA > 0 && vB > 0 && vA != vB) {
      cbPush2(cb, -vA, -vB);
    }
  }

  // Require / assume / assert / constraint boolean expressions over variant choices
  let ea: usize = sysmlExprArenaNew(64);
  let exprCstBuf: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let exprCntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, i));
    let isConstraintNode: bool = (
      kwIs(tpAddr, se.elemKwId, "require" as ptr<u8>, 7) ||
      kwIs(tpAddr, se.elemKwId, "assume" as ptr<u8>, 6) ||
      kwIs(tpAddr, se.elemKwId, "assert" as ptr<u8>, 6) ||
      kwIs(tpAddr, se.elemKwId, "constraint" as ptr<u8>, 10) ||
      kwIs(tpAddr, se.elemKwId, "inv" as ptr<u8>, 3)
    );
    if (!isConstraintNode) continue;
    let seArena: usize = sysmlSymArena(tpAddr, i);
    exprCntBox[0] = 0;
    collectConstraintExprs(seArena, se.cstNodeId, exprCstBuf, exprCntBox, 64, 0);
    let negStmt: bool = hasNotPrefixToken(seArena, se.cstNodeId);
    for (let ei: i32 = 0; ei < exprCntBox[0]; ei += 1) {
      let eid: i32 = sysmlLowerCstExpr(ea, seArena, exprCstBuf[ei]);
      if (eid >= 0) {
        let rootLit: i32 = encodeVariantBoolExpr(cb, ea, eid, tpAddr, varSymIds, varCount, nextVarBox);
        if (rootLit != 0) {
          cbPush1(cb, negStmt ? -rootLit : rootLit);
        }
      }
    }
  }

  // 4. Enumerate up to 32 valid configurations via blocking clauses
  let maxConfigs: i32 = 32;
  let cfgChoices: ptr<i32> = stdAlloc(maxConfigs * maxVariants * 4) as ptr<i32>;
  let cfgLens: ptr<i32> = stdAlloc(maxConfigs * 4) as ptr<i32>;
  let cfgCount: i32 = 0;

  if (varCount > 0) {
    let totalVars: i32 = nextVarBox[0] - 1;
    let sPtr: usize = satNew(totalVars);
    let tmpClause: ptr<i32> = stdAlloc(maxVariants * 4) as ptr<i32>;
    for (let ci: i32 = 0; ci < cb.clauseCount; ci += 1) {
      let off: i32 = cb.offs[ci];
      let clen: i32 = cb.lens[ci];
      for (let k: i32 = 0; k < clen; k += 1) {
        tmpClause[k] = cb.lits[off + k];
      }
      satAddClause(sPtr, tmpClause, clen);
    }

    let blockClause: ptr<i32> = stdAlloc(varCount * 4) as ptr<i32>;
    while (cfgCount < maxConfigs) {
      if (satSolve(sPtr) != 1) break;
      let selCnt: i32 = 0;
      for (let v: i32 = 0; v < varCount; v += 1) {
        let val: i32 = satModelVal(sPtr, v + 1);
        if (val == 1) {
          cfgChoices[cfgCount * maxVariants + selCnt] = v;
          selCnt += 1;
          blockClause[v] = -(v + 1);
        } else {
          blockClause[v] = v + 1;
        }
      }
      cfgLens[cfgCount] = selCnt;
      cfgCount += 1;
      satAddClause(sPtr, blockClause, varCount);
    }
  }

  // 5. Emit JSON
  stdBufByte(outAddr, 123);
  emitJsonKey(outAddr, "variations" as ptr<u8>);
  stdBufByte(outAddr, 91);
  for (let g: i32 = 0; g < grpCount; g += 1) {
    if (g > 0) stdBufByte(outAddr, 44);
    stdBufByte(outAddr, 123);
    emitJsonKey(outAddr, "name" as ptr<u8>);
    let gSe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, grpSymIds[g]));
    if (gSe.nameId >= 0) {
      emitJsonStrSlice(outAddr, sysmlStrPtr(tpAddr, gSe.nameId), sysmlStrLen(tpAddr, gSe.nameId));
    } else {
      emitJsonStrLit(outAddr, "<variation>" as ptr<u8>);
    }
    stdBufByte(outAddr, 44);
    emitJsonKey(outAddr, "variants" as ptr<u8>);
    stdBufByte(outAddr, 91);
    let emittedV: i32 = 0;
    for (let v: i32 = 0; v < varCount; v += 1) {
      if (varGroupIdx[v] != g) continue;
      if (emittedV > 0) stdBufByte(outAddr, 44);
      let vSe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, varSymIds[v]));
      if (vSe.nameId >= 0) {
        emitJsonStrSlice(outAddr, sysmlStrPtr(tpAddr, vSe.nameId), sysmlStrLen(tpAddr, vSe.nameId));
      } else {
        emitJsonStrLit(outAddr, "<variant>" as ptr<u8>);
      }
      emittedV += 1;
    }
    stdBufByte(outAddr, 93);
    stdBufByte(outAddr, 125);
  }
  stdBufByte(outAddr, 93);
  stdBufByte(outAddr, 44);

  emitJsonKey(outAddr, "validConfigs" as ptr<u8>);
  stdBufByte(outAddr, 91);
  for (let c: i32 = 0; c < cfgCount; c += 1) {
    if (c > 0) stdBufByte(outAddr, 44);
    stdBufByte(outAddr, 91);
    let clen: i32 = cfgLens[c];
    for (let k: i32 = 0; k < clen; k += 1) {
      if (k > 0) stdBufByte(outAddr, 44);
      let vIdx: i32 = cfgChoices[c * maxVariants + k];
      let vSe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, varSymIds[vIdx]));
      if (vSe.nameId >= 0) {
        emitJsonStrSlice(outAddr, sysmlStrPtr(tpAddr, vSe.nameId), sysmlStrLen(tpAddr, vSe.nameId));
      } else {
        emitJsonStrLit(outAddr, "<variant>" as ptr<u8>);
      }
    }
    stdBufByte(outAddr, 93);
  }
  stdBufByte(outAddr, 93);
  stdBufByte(outAddr, 44);

  emitJsonKey(outAddr, "configCount" as ptr<u8>);
  stdBufI32(outAddr, cfgCount);
  stdBufByte(outAddr, 44);

  emitJsonKey(outAddr, "satStatus" as ptr<u8>);
  if (varCount == 0 || cfgCount > 0) {
    emitJsonStrLit(outAddr, "SAT" as ptr<u8>);
  } else {
    emitJsonStrLit(outAddr, "UNSAT" as ptr<u8>);
  }
  stdBufByte(outAddr, 125);

  return cfgCount;
}

@unsafe
function isTerminalStateName(tp: usize, nameId: i32): bool {
  if (nameId < 0) return false;
  let p: usize = sysmlStrPtr(tp, nameId);
  let len: i32 = sysmlStrLen(tp, nameId);
  return (
    stdSliceEq(p, len, "done" as usize, 4) ||
    stdSliceEq(p, len, "Done" as usize, 4) ||
    stdSliceEq(p, len, "final" as usize, 5) ||
    stdSliceEq(p, len, "Final" as usize, 5) ||
    stdSliceEq(p, len, "end" as usize, 3) ||
    stdSliceEq(p, len, "End" as usize, 3) ||
    stdSliceEq(p, len, "terminate" as usize, 9)
  );
}

@unsafe
function hasChildBehaviorSyms(tp: usize, symId: i32): bool {
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (ch.parentId != symId) continue;
    if (kwIs(tp, ch.elemKwId, "state" as ptr<u8>, 5) || kwIs(tp, ch.elemKwId, "action" as ptr<u8>, 6)) {
      return true;
    }
  }
  return false;
}

@unsafe
function getOrAddTraceNode(
  tp: usize,
  nodeNameIds: ptr<i32>,
  nodeSymIds: ptr<i32>,
  nodeTerminal: ptr<u8>,
  nodeCountPtr: ptr<i32>,
  maxNodes: i32,
  nameId: i32,
  symId: i32
): i32 {
  if (nameId < 0) return -1;
  let n: i32 = nodeCountPtr[0];
  let np: usize = sysmlStrPtr(tp, nameId);
  let nl: i32 = sysmlStrLen(tp, nameId);
  for (let i: i32 = 0; i < n; i += 1) {
    if (nodeNameIds[i] == nameId || stdSliceEq(sysmlStrPtr(tp, nodeNameIds[i]), sysmlStrLen(tp, nodeNameIds[i]), np, nl)) {
      if (nodeSymIds[i] < 0 && symId >= 0) nodeSymIds[i] = symId;
      return i;
    }
  }
  if (n >= maxNodes) return -1;
  nodeNameIds[n] = nameId;
  nodeSymIds[n] = symId;
  nodeTerminal[n] = isTerminalStateName(tp, nameId) ? 1 : 0;
  nodeCountPtr[0] = n + 1;
  return n;
}

// Explore state/action/event transition graph via bounded BFS up to maxDepth (1..32).
@unsafe
export fn sysmlExploreEventTrace(tp: ptr<SysmlTable>, maxDepth: i32, out: ptr<Buf>): i32 {
  let tpAddr: usize = tp as usize;
  let outAddr: usize = out as usize;
  if (tpAddr == 0 || outAddr == 0) return -1;
  let tbl: SysmlTable = changetype<SysmlTable>(tpAddr);

  let depthLim: i32 = maxDepth < 1 ? 1 : (maxDepth > 32 ? 32 : maxDepth);
  let maxNodes: i32 = 256;
  let nodeNameIds: ptr<i32> = stdAlloc(maxNodes * 4) as ptr<i32>;
  let nodeSymIds: ptr<i32> = stdAlloc(maxNodes * 4) as ptr<i32>;
  let nodeTerminal: ptr<u8> = stdAlloc(maxNodes) as ptr<u8>;
  let inDeg: ptr<i32> = stdAlloc(maxNodes * 4) as ptr<i32>;
  let outDeg: ptr<i32> = stdAlloc(maxNodes * 4) as ptr<i32>;
  let nodeCountBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  nodeCountBox[0] = 0;
  for (let i: i32 = 0; i < maxNodes; i += 1) {
    inDeg[i] = 0;
    outDeg[i] = 0;
  }

  // 1. Collect leaf state / action / event symbols
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, i));
    if (se.nameId < 0) continue;
    let isState: bool = kwIs(tpAddr, se.elemKwId, "state" as ptr<u8>, 5);
    let isAction: bool = kwIs(tpAddr, se.elemKwId, "action" as ptr<u8>, 6);
    let isEvent: bool = kwIs(tpAddr, se.elemKwId, "event" as ptr<u8>, 5);
    if (!isState && !isAction && !isEvent) continue;
    // Skip container state/action definitions that hold child states/actions
    if (se.kind == SYM_DEF && hasChildBehaviorSyms(tpAddr, i)) continue;
    if (se.kind == SYM_USAGE && isState && hasChildBehaviorSyms(tpAddr, i)) continue;
    getOrAddTraceNode(tpAddr, nodeNameIds, nodeSymIds, nodeTerminal, nodeCountBox, maxNodes, se.nameId, i);
  }

  // 2. Build flat SoA adjacency list from REL_TRANSITIONS edges
  let maxEdges: i32 = 512;
  let edgeSrc: ptr<i32> = stdAlloc(maxEdges * 4) as ptr<i32>;
  let edgeTgt: ptr<i32> = stdAlloc(maxEdges * 4) as ptr<i32>;
  let adjHead: ptr<i32> = stdAlloc(maxNodes * 4) as ptr<i32>;
  let adjNext: ptr<i32> = stdAlloc(maxEdges * 4) as ptr<i32>;
  for (let i: i32 = 0; i < maxNodes; i += 1) adjHead[i] = -1;
  let edgeCount: i32 = 0;

  for (let ri: i32 = 0; ri < tbl.relCount && edgeCount < maxEdges; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tpAddr, ri));
    if (r.kind != REL_TRANSITIONS || r.srcNameId < 0 || r.tgtNameId < 0) continue;
    let u: i32 = getOrAddTraceNode(tpAddr, nodeNameIds, nodeSymIds, nodeTerminal, nodeCountBox, maxNodes, r.srcNameId, -1);
    let v: i32 = getOrAddTraceNode(tpAddr, nodeNameIds, nodeSymIds, nodeTerminal, nodeCountBox, maxNodes, r.tgtNameId, -1);
    if (u < 0 || v < 0) continue;
    edgeSrc[edgeCount] = u;
    edgeTgt[edgeCount] = v;
    adjNext[edgeCount] = adjHead[u];
    adjHead[u] = edgeCount;
    outDeg[u] = outDeg[u] + 1;
    inDeg[v] = inDeg[v] + 1;
    edgeCount += 1;
  }

  let nNodes: i32 = nodeCountBox[0];

  // 3. BFS exploration up to depthLim, recording reachable states and traces
  let visited: ptr<u8> = stdAlloc(maxNodes) as ptr<u8>;
  for (let i: i32 = 0; i < nNodes; i += 1) visited[i] = 0;

  let maxQueue: i32 = 256;
  let qNode: ptr<i32> = stdAlloc(maxQueue * 4) as ptr<i32>;
  let qDepth: ptr<i32> = stdAlloc(maxQueue * 4) as ptr<i32>;
  let qParent: ptr<i32> = stdAlloc(maxQueue * 4) as ptr<i32>;
  let qHead: i32 = 0;
  let qTail: i32 = 0;

  // Seed BFS with non-terminal zero-in-degree nodes (or node 0 if cyclic)
  for (let i: i32 = 0; i < nNodes && qTail < maxQueue; i += 1) {
    if (inDeg[i] == 0 && nodeTerminal[i] == 0) {
      visited[i] = 1;
      qNode[qTail] = i;
      qDepth[qTail] = 0;
      qParent[qTail] = -1;
      qTail += 1;
    }
  }
  if (qTail == 0 && nNodes > 0) {
    visited[0] = 1;
    qNode[0] = 0;
    qDepth[0] = 0;
    qParent[0] = -1;
    qTail = 1;
  }

  let maxTraces: i32 = 64;
  let maxTraceLen: i32 = 34;
  let traceNodes: ptr<i32> = stdAlloc(maxTraces * maxTraceLen * 4) as ptr<i32>;
  let traceLens: ptr<i32> = stdAlloc(maxTraces * 4) as ptr<i32>;
  let traceCount: i32 = 0;
  let pathTmp: ptr<i32> = stdAlloc(maxTraceLen * 4) as ptr<i32>;

  while (qHead < qTail) {
    let curQ: i32 = qHead;
    qHead += 1;
    let u: i32 = qNode[curQ];
    let d: i32 = qDepth[curQ];

    // Record trace ending at leaf, depth limit, or cycle edge
    let expanded: bool = false;
    if (d < depthLim) {
      let ei: i32 = adjHead[u];
      while (ei >= 0) {
        let v: i32 = edgeTgt[ei];
        if (visited[v] == 0 && qTail < maxQueue) {
          visited[v] = 1;
          qNode[qTail] = v;
          qDepth[qTail] = d + 1;
          qParent[qTail] = curQ;
          qTail += 1;
          expanded = true;
        }
        ei = adjNext[ei];
      }
    }

    if (!expanded && traceCount < maxTraces) {
      let pLen: i32 = 0;
      let walkQ: i32 = curQ;
      while (walkQ >= 0 && pLen < maxTraceLen) {
        pathTmp[pLen] = qNode[walkQ];
        pLen += 1;
        walkQ = qParent[walkQ];
      }
      for (let k: i32 = 0; k < pLen; k += 1) {
        traceNodes[traceCount * maxTraceLen + k] = pathTmp[pLen - 1 - k];
      }
      traceLens[traceCount] = pLen;
      traceCount += 1;
    }
  }

  let reachableCount: i32 = 0;
  for (let i: i32 = 0; i < nNodes; i += 1) {
    if (visited[i] != 0) reachableCount += 1;
  }

  // 4. Emit JSON: {"states":[...],"traces":[...],"deadEnds":[...],"reachableCount":N}
  stdBufByte(outAddr, 123);
  emitJsonKey(outAddr, "states" as ptr<u8>);
  stdBufByte(outAddr, 91);
  for (let i: i32 = 0; i < nNodes; i += 1) {
    if (i > 0) stdBufByte(outAddr, 44);
    emitJsonStrSlice(outAddr, sysmlStrPtr(tpAddr, nodeNameIds[i]), sysmlStrLen(tpAddr, nodeNameIds[i]));
  }
  stdBufByte(outAddr, 93);
  stdBufByte(outAddr, 44);

  emitJsonKey(outAddr, "traces" as ptr<u8>);
  stdBufByte(outAddr, 91);
  for (let t: i32 = 0; t < traceCount; t += 1) {
    if (t > 0) stdBufByte(outAddr, 44);
    stdBufByte(outAddr, 91);
    let tlen: i32 = traceLens[t];
    for (let k: i32 = 0; k < tlen; k += 1) {
      if (k > 0) stdBufByte(outAddr, 44);
      let ni: i32 = traceNodes[t * maxTraceLen + k];
      emitJsonStrSlice(outAddr, sysmlStrPtr(tpAddr, nodeNameIds[ni]), sysmlStrLen(tpAddr, nodeNameIds[ni]));
    }
    stdBufByte(outAddr, 93);
  }
  stdBufByte(outAddr, 93);
  stdBufByte(outAddr, 44);

  emitJsonKey(outAddr, "deadEnds" as ptr<u8>);
  stdBufByte(outAddr, 91);
  let deadCount: i32 = 0;
  for (let i: i32 = 0; i < nNodes; i += 1) {
    if (outDeg[i] == 0 && nodeTerminal[i] == 0) {
      if (deadCount > 0) stdBufByte(outAddr, 44);
      emitJsonStrSlice(outAddr, sysmlStrPtr(tpAddr, nodeNameIds[i]), sysmlStrLen(tpAddr, nodeNameIds[i]));
      deadCount += 1;
    }
  }
  stdBufByte(outAddr, 93);
  stdBufByte(outAddr, 44);

  emitJsonKey(outAddr, "reachableCount" as ptr<u8>);
  stdBufI32(outAddr, reachableCount);
  stdBufByte(outAddr, 125);

  return reachableCount;
}
