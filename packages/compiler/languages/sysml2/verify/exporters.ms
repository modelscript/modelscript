// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 Formal Model Exporters (SMT-LIB2 QF_NRA & nuXmv .smv).
// Pure GC-free linear-memory ModelScript operating directly on SysmlTable & expr-ir AST.

import { stdAlloc, stdSliceEq } from "../../../std/alloc/arena";
import { stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../../../std/text/buf";
import { fabs } from "../../../std/math/elementary";
import { floorF64 } from "../../../std/math/ad-dual-unboxed";
import { CST_ANON_LIST, CstNode, cstNodePtr } from "../../../dsl/linear-cst";
import {
  CST_R_BLOCK_BODY,
  CST_R_CONSTRAINT_ASSERT_STMT,
  CST_R_EXPR,
  CST_R_NAMESPACE_MEMBER,
  CST_R_STMT_END,
  CST_R_VALUE_INIT,
} from "../glr-tables";
import {
  REL_TRANSITIONS,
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
} from "../indexer";
import {
  SE_BIN,
  SE_BOOL,
  SE_CALL,
  SE_IDENT,
  SE_IF,
  SE_MEMBER,
  SE_NUM,
  SE_UNARY,
  SE_UNIT,
  SOP_ADD,
  SOP_AND,
  SOP_DIV,
  SOP_EQ,
  SOP_GE,
  SOP_GT,
  SOP_IMPLIES,
  SOP_LE,
  SOP_LT,
  SOP_MOD,
  SOP_MUL,
  SOP_NEG,
  SOP_NEQ,
  SOP_NOT,
  SOP_OR,
  SOP_POS,
  SOP_POW,
  SOP_RANGE,
  SOP_SUB,
  SOP_XOR,
  SysmlExprNode,
  sysmlEvalExpr,
  sysmlExprArenaNew,
  sysmlExprPtr,
  sysmlLowerCstExpr,
} from "../expr-ir";

function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

function symArena(tp: usize, symId: i32): usize {
  let a: usize = symId >= 0 ? sysmlSymArena(tp, symId) : 0;
  return a != 0 ? a : changetype<SysmlTable>(tp).arenaPtr;
}

@unsafe
function collectConstraintExprs(
  cstArenaPtr: usize,
  nodeId: i32,
  outIds: ptr<i32>,
  cntPtr: ptr<i32>,
  maxOut: i32,
  depth: i32
): void {
  if (cstArenaPtr == 0 || nodeId < 0 || depth > 24 || cntPtr[0] >= maxOut) return;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, nodeId));
  let k: i32 = cn.kind;
  if (k == CST_R_EXPR) {
    outIds[cntPtr[0]] = nodeId;
    cntPtr[0] = cntPtr[0] + 1;
    return;
  }
  if (k == CST_R_NAMESPACE_MEMBER) {
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      let chn: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, ch));
      if (chn.kind == CST_R_EXPR) {
        outIds[cntPtr[0]] = ch;
        cntPtr[0] = cntPtr[0] + 1;
        return;
      }
      ch = chn.nextSibling;
    }
    return;
  }
  if (
    depth == 0 ||
    k == CST_R_BLOCK_BODY ||
    k == CST_R_STMT_END ||
    k == CST_R_VALUE_INIT ||
    k == CST_R_CONSTRAINT_ASSERT_STMT ||
    k == CST_ANON_LIST
  ) {
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      collectConstraintExprs(cstArenaPtr, ch, outIds, cntPtr, maxOut, depth + 1);
      ch = changetype<CstNode>(cstNodePtr(cstArenaPtr, ch)).nextSibling;
    }
  }
}

function pushSanitizedIdent(buf: usize, p: usize, len: i32): void {
  if (p == 0 || len <= 0) {
    stdBufStr(buf, "_anon" as ptr<u8>);
    return;
  }
  let wrote: i32 = 0;
  let prevUnderscore: bool = false;
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c == 46 || c == 58 || c == 32 || c == 45) {
      if (!prevUnderscore && wrote > 0) {
        stdBufByte(buf, 95); // '_'
        prevUnderscore = true;
        wrote += 1;
      }
    } else if (c == 39 || c == 34) {
      continue;
    } else {
      stdBufByte(buf, c);
      prevUnderscore = false;
      wrote += 1;
    }
  }
  if (wrote == 0) stdBufStr(buf, "_anon" as ptr<u8>);
}

function internSanitizedIdent(tp: usize, p: usize, len: i32): i32 {
  let tmp: usize = stdBufNew(64);
  pushSanitizedIdent(tmp, p, len);
  return sysmlIntern(tp, stdBufDataPtr(tmp), stdBufLen(tmp));
}

function pushF64Decimal(buf: usize, val: f64, forceDot: bool): void {
  if (val != val || val > 1.0e308 || val < -1.0e308) {
    stdBufStr(buf, forceDot ? ("0.0" as ptr<u8>) : ("0" as ptr<u8>));
    return;
  }
  if (val == 0.0) {
    stdBufStr(buf, forceDot ? ("0.0" as ptr<u8>) : ("0" as ptr<u8>));
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    stdBufByte(buf, 45);
    v = -v;
  }
  let av: f64 = fabs(v);
  if (av >= 1.0e9 || (av > 0.0 && av < 1.0e-5)) {
    let exp: i32 = 0;
    let m: f64 = av;
    while (m >= 10.0 && exp < 308) {
      m *= 0.1;
      exp += 1;
    }
    while (m < 1.0 && exp > -308) {
      m *= 10.0;
      exp -= 1;
    }
    let scale: f64 = 1.0;
    for (let k: i32 = 0; k < 6; k += 1) scale *= 10.0;
    let r: i32 = floorF64(m * scale + 0.5) as i32;
    let lead: i32 = r / 1000000;
    let frac: i32 = r % 1000000;
    stdBufI32(buf, lead);
    stdBufByte(buf, 46);
    if (frac == 0) {
      stdBufByte(buf, 48);
    } else {
      let div: i32 = 100000;
      while (div >= 1) {
        stdBufByte(buf, 48 + ((frac / div) % 10));
        if (frac % div == 0) break;
        div /= 10;
      }
    }
    stdBufByte(buf, 101); // 'e'
    if (exp < 0) {
      stdBufByte(buf, 45);
      exp = -exp;
    }
    stdBufI32(buf, exp);
    return;
  }

  let rVal: f64 = v + 0.5e-6;
  let intPart: i64 = floorF64(rVal) as i64;
  let fracVal: f64 = rVal - (intPart as f64);
  if (intPart == 0) {
    stdBufByte(buf, 48);
  } else {
    let tmp: ptr<u8> = stdAlloc(24) as ptr<u8>;
    let k: i32 = 0;
    let n: i64 = intPart;
    while (n > 0) {
      store<u8>((tmp as usize) + (k as usize), (48 + ((n % 10) as i32)) as u8);
      k += 1;
      n = n / 10;
    }
    while (k > 0) {
      k -= 1;
      stdBufByte(buf, load<u8>((tmp as usize) + (k as usize)) as i32);
    }
  }
  let scaled: i32 = (fracVal * 1000000.0) as i32;
  if (scaled <= 0) {
    if (forceDot) stdBufStr(buf, ".0" as ptr<u8>);
    return;
  }
  if (scaled > 999999) scaled = 999999;
  stdBufByte(buf, 46); // '.'
  let div: i32 = 100000;
  while (div >= 1) {
    stdBufByte(buf, 48 + ((scaled / div) % 10));
    if (scaled % div == 0) break;
    div /= 10;
  }
}

function pushSmtNum(buf: usize, val: f64, isInt: bool): void {
  if (val < 0.0) {
    stdBufStr(buf, "(- " as ptr<u8>);
    pushF64Decimal(buf, -val, !isInt);
    stdBufByte(buf, 41);
  } else {
    pushF64Decimal(buf, val, !isInt);
  }
}

function pushSmtMember(buf: usize, ea: usize, exprId: i32): void {
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, exprId));
  if (n.kind == SE_IDENT) {
    pushSanitizedIdent(buf, n.textPtr, n.textLen);
    return;
  }
  if (n.kind == SE_MEMBER) {
    if (n.left >= 0) {
      pushSmtMember(buf, ea, n.left);
      stdBufByte(buf, 95);
    }
    pushSanitizedIdent(buf, n.textPtr, n.textLen);
    return;
  }
  stdBufStr(buf, "_expr" as ptr<u8>);
}

function collectExprIdents(
  tp: usize,
  ea: usize,
  exprId: i32,
  declIds: ptr<i32>,
  declCountPtr: ptr<i32>,
  maxDecl: i32,
  newIds: ptr<i32>,
  newCountPtr: ptr<i32>,
  depth: i32
): void {
  if (ea == 0 || exprId < 0 || depth > 32) return;
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, exprId));
  if (n.kind == SE_IDENT) {
    let iid: i32 = internSanitizedIdent(tp, n.textPtr, n.textLen);
    if (iid >= 0) {
      let found: bool = false;
      for (let i: i32 = 0; i < declCountPtr[0]; i += 1) {
        if (declIds[i] == iid) {
          found = true;
          break;
        }
      }
      if (!found && declCountPtr[0] < maxDecl) {
        declIds[declCountPtr[0]] = iid;
        declCountPtr[0] = declCountPtr[0] + 1;
        newIds[newCountPtr[0]] = iid;
        newCountPtr[0] = newCountPtr[0] + 1;
      }
    }
    return;
  }
  if (n.kind == SE_MEMBER) {
    let tmp: usize = stdBufNew(64);
    pushSmtMember(tmp, ea, exprId);
    let iid: i32 = sysmlIntern(tp, stdBufDataPtr(tmp), stdBufLen(tmp));
    if (iid >= 0) {
      let found: bool = false;
      for (let i: i32 = 0; i < declCountPtr[0]; i += 1) {
        if (declIds[i] == iid) {
          found = true;
          break;
        }
      }
      if (!found && declCountPtr[0] < maxDecl) {
        declIds[declCountPtr[0]] = iid;
        declCountPtr[0] = declCountPtr[0] + 1;
        newIds[newCountPtr[0]] = iid;
        newCountPtr[0] = newCountPtr[0] + 1;
      }
    }
    return;
  }
  if (n.left >= 0) collectExprIdents(tp, ea, n.left, declIds, declCountPtr, maxDecl, newIds, newCountPtr, depth + 1);
  if (n.right >= 0) collectExprIdents(tp, ea, n.right, declIds, declCountPtr, maxDecl, newIds, newCountPtr, depth + 1);
  if (n.extra >= 0) collectExprIdents(tp, ea, n.extra, declIds, declCountPtr, maxDecl, newIds, newCountPtr, depth + 1);
}

function emitSmtExpr(buf: usize, ea: usize, exprId: i32, isIntCtx: bool, depth: i32): void {
  if (ea == 0 || exprId < 0 || depth > 48) {
    stdBufStr(buf, isIntCtx ? ("0" as ptr<u8>) : ("0.0" as ptr<u8>));
    return;
  }
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, exprId));
  if (n.kind == SE_NUM) {
    pushSmtNum(buf, n.numVal, isIntCtx);
    return;
  }
  if (n.kind == SE_BOOL) {
    stdBufStr(buf, n.boolVal != 0 ? ("true" as ptr<u8>) : ("false" as ptr<u8>));
    return;
  }
  if (n.kind == SE_STR) {
    stdBufByte(buf, 34);
    stdBufSlice(buf, n.textPtr, n.textLen);
    stdBufByte(buf, 34);
    return;
  }
  if (n.kind == SE_IDENT) {
    pushSanitizedIdent(buf, n.textPtr, n.textLen);
    return;
  }
  if (n.kind == SE_MEMBER) {
    pushSmtMember(buf, ea, exprId);
    return;
  }
  if (n.kind == SE_UNIT) {
    emitSmtExpr(buf, ea, n.left, isIntCtx, depth + 1);
    return;
  }
  if (n.kind == SE_UNARY) {
    if (n.op == SOP_POS) {
      emitSmtExpr(buf, ea, n.left, isIntCtx, depth + 1);
      return;
    }
    stdBufByte(buf, 40);
    if (n.op == SOP_NEG) stdBufStr(buf, "- " as ptr<u8>);
    else if (n.op == SOP_NOT) stdBufStr(buf, "not " as ptr<u8>);
    else stdBufStr(buf, "- " as ptr<u8>);
    emitSmtExpr(buf, ea, n.left, isIntCtx, depth + 1);
    stdBufByte(buf, 41);
    return;
  }
  if (n.kind == SE_IF) {
    stdBufStr(buf, "(ite " as ptr<u8>);
    emitSmtExpr(buf, ea, n.left, false, depth + 1);
    stdBufByte(buf, 32);
    emitSmtExpr(buf, ea, n.right, isIntCtx, depth + 1);
    stdBufByte(buf, 32);
    emitSmtExpr(buf, ea, n.extra, isIntCtx, depth + 1);
    stdBufByte(buf, 41);
    return;
  }
  if (n.kind == SE_CALL) {
    if (n.left < 0 && n.right < 0) {
      pushSanitizedIdent(buf, n.textPtr, n.textLen);
      return;
    }
    stdBufByte(buf, 40);
    pushSanitizedIdent(buf, n.textPtr, n.textLen);
    if (n.left >= 0) {
      stdBufByte(buf, 32);
      emitSmtExpr(buf, ea, n.left, false, depth + 1);
    }
    if (n.right >= 0) {
      stdBufByte(buf, 32);
      emitSmtExpr(buf, ea, n.right, false, depth + 1);
    }
    stdBufByte(buf, 41);
    return;
  }
  if (n.kind == SE_BIN) {
    if (n.op == SOP_POW && n.right >= 0) {
      let rn: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, n.right));
      if (rn.kind == SE_NUM && rn.numVal == 2.0) {
        stdBufStr(buf, "(* " as ptr<u8>);
        emitSmtExpr(buf, ea, n.left, isIntCtx, depth + 1);
        stdBufByte(buf, 32);
        emitSmtExpr(buf, ea, n.left, isIntCtx, depth + 1);
        stdBufByte(buf, 41);
        return;
      }
    }
    stdBufByte(buf, 40);
    if (n.op == SOP_ADD) stdBufStr(buf, "+ " as ptr<u8>);
    else if (n.op == SOP_SUB) stdBufStr(buf, "- " as ptr<u8>);
    else if (n.op == SOP_MUL) stdBufStr(buf, "* " as ptr<u8>);
    else if (n.op == SOP_DIV) stdBufStr(buf, isIntCtx ? ("div " as ptr<u8>) : ("/ " as ptr<u8>));
    else if (n.op == SOP_MOD) stdBufStr(buf, "mod " as ptr<u8>);
    else if (n.op == SOP_POW) stdBufStr(buf, "^ " as ptr<u8>);
    else if (n.op == SOP_EQ) stdBufStr(buf, "= " as ptr<u8>);
    else if (n.op == SOP_NEQ) stdBufStr(buf, "distinct " as ptr<u8>);
    else if (n.op == SOP_LT) stdBufStr(buf, "< " as ptr<u8>);
    else if (n.op == SOP_LE) stdBufStr(buf, "<= " as ptr<u8>);
    else if (n.op == SOP_GT) stdBufStr(buf, "> " as ptr<u8>);
    else if (n.op == SOP_GE) stdBufStr(buf, ">= " as ptr<u8>);
    else if (n.op == SOP_AND) stdBufStr(buf, "and " as ptr<u8>);
    else if (n.op == SOP_OR) stdBufStr(buf, "or " as ptr<u8>);
    else if (n.op == SOP_XOR) stdBufStr(buf, "xor " as ptr<u8>);
    else if (n.op == SOP_IMPLIES) stdBufStr(buf, "=> " as ptr<u8>);
    else stdBufStr(buf, "= " as ptr<u8>);
    emitSmtExpr(buf, ea, n.left, isIntCtx, depth + 1);
    stdBufByte(buf, 32);
    emitSmtExpr(buf, ea, n.right, isIntCtx, depth + 1);
    stdBufByte(buf, 41);
    return;
  }
  stdBufStr(buf, "true" as ptr<u8>);
}

function smtSortTag(tp: usize, typeNameId: i32): i32 {
  // 0 = Real, 1 = Int, 2 = Bool
  if (typeNameId < 0) return 0;
  let p: usize = sysmlStrPtr(tp, typeNameId);
  let l: i32 = sysmlStrLen(tp, typeNameId);
  if (stdSliceEq(p, l, "Integer" as usize, 7) || stdSliceEq(p, l, "Natural" as usize, 7) || stdSliceEq(p, l, "Positive" as usize, 8)) {
    return 1;
  }
  if (stdSliceEq(p, l, "Boolean" as usize, 7)) {
    return 2;
  }
  return 0;
}

function emitNl(buf: usize): void {
  stdBufByte(buf, 10);
}

function emitLine(buf: usize, s: ptr<u8>): void {
  stdBufStr(buf, s);
  stdBufByte(buf, 10);
}

// Export SysML v2 attributes & lowered constraints to SMT-LIB2 (QF_NRA)
export fn sysmlExportSmtLib(tp: usize): usize {
  let out: usize = stdBufNew(4096);
  emitLine(out, "; SMT-LIB v2 generated by ModelScript SysML2 Formal Exporter" as ptr<u8>);
  emitLine(out, "(set-logic QF_NRA)" as ptr<u8>);
  emitLine(out, "(set-option :produce-models true)" as ptr<u8>);
  emitNl(out);

  if (tp == 0) {
    emitLine(out, "(check-sat)" as ptr<u8>);
    emitLine(out, "(get-model)" as ptr<u8>);
    return out;
  }

  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let ea: usize = sysmlExprArenaNew(128);
  let maxDecl: i32 = 512;
  let declIds: ptr<i32> = stdAlloc(maxDecl * 4) as ptr<i32>;
  let declSorts: ptr<i32> = stdAlloc(maxDecl * 4) as ptr<i32>;
  let declCountPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  declCountPtr[0] = 0;

  // 1. Declare all SysML attributes/features
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (se.nameId < 0) continue;
    let isAttr: bool = kwIs(tp, se.elemKwId, "attribute" as ptr<u8>, 9) || kwIs(tp, se.elemKwId, "feature" as ptr<u8>, 7);
    if (!isAttr) continue;
    let iid: i32 = internSanitizedIdent(tp, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
    if (iid < 0) continue;
    let seen: bool = false;
    for (let k: i32 = 0; k < declCountPtr[0]; k += 1) {
      if (declIds[k] == iid) {
        seen = true;
        break;
      }
    }
    if (!seen && declCountPtr[0] < maxDecl) {
      let sTag: i32 = smtSortTag(tp, se.typeNameId);
      declIds[declCountPtr[0]] = iid;
      declSorts[declCountPtr[0]] = sTag;
      declCountPtr[0] = declCountPtr[0] + 1;
      stdBufStr(out, "(declare-const " as ptr<u8>);
      stdBufSlice(out, sysmlStrPtr(tp, iid), sysmlStrLen(tp, iid));
      if (sTag == 1) emitLine(out, " Int)" as ptr<u8>);
      else if (sTag == 2) emitLine(out, " Bool)" as ptr<u8>);
      else emitLine(out, " Real)" as ptr<u8>);
    }
  }

  // 2. Lower constraint expressions and declare any free identifiers referenced
  let maxC: i32 = 512;
  let cExprIds: ptr<i32> = stdAlloc(maxC * 4) as ptr<i32>;
  let cCount: i32 = 0;
  let exprBuf: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let exprCntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let newIds: ptr<i32> = stdAlloc(128 * 4) as ptr<i32>;
  let newCountPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  newCountPtr[0] = 0;

  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    let isCstSym: bool =
      kwIs(tp, se.elemKwId, "assert" as ptr<u8>, 6) ||
      kwIs(tp, se.elemKwId, "require" as ptr<u8>, 7) ||
      kwIs(tp, se.elemKwId, "assume" as ptr<u8>, 6) ||
      kwIs(tp, se.elemKwId, "constraint" as ptr<u8>, 10) ||
      kwIs(tp, se.elemKwId, "inv" as ptr<u8>, 3);
    if (!isCstSym) continue;
    let aPtr: usize = symArena(tp, i);
    exprCntBox[0] = 0;
    collectConstraintExprs(aPtr, se.cstNodeId, exprBuf, exprCntBox, 64, 0);
    if (exprCntBox[0] == 0 && se.valCstId >= 0) {
      exprBuf[0] = se.valCstId;
      exprCntBox[0] = 1;
    }
    for (let j: i32 = 0; j < exprCntBox[0] && cCount < maxC; j += 1) {
      let eid: i32 = sysmlLowerCstExpr(ea, aPtr, exprBuf[j]);
      if (eid >= 0) {
        cExprIds[cCount] = eid;
        cCount += 1;
        collectExprIdents(tp, ea, eid, declIds, declCountPtr, maxDecl, newIds, newCountPtr, 0);
      }
    }
  }

  for (let k: i32 = 0; k < newCountPtr[0]; k += 1) {
    let nid: i32 = newIds[k];
    stdBufStr(out, "(declare-const " as ptr<u8>);
    stdBufSlice(out, sysmlStrPtr(tp, nid), sysmlStrLen(tp, nid));
    emitLine(out, " Real)" as ptr<u8>);
  }

  if (declCountPtr[0] > 0) emitNl(out);

  // 3. Emit attribute value bindings as assertions
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (se.nameId < 0 || se.valCstId < 0) continue;
    let isAttr: bool = kwIs(tp, se.elemKwId, "attribute" as ptr<u8>, 9) || kwIs(tp, se.elemKwId, "feature" as ptr<u8>, 7);
    if (!isAttr) continue;
    let aPtr: usize = symArena(tp, i);
    let veid: i32 = sysmlLowerCstExpr(ea, aPtr, se.valCstId);
    if (veid < 0) continue;
    let ven: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, veid));
    let sTag: i32 = smtSortTag(tp, se.typeNameId);
    let isInt: bool = sTag == 1;
    if (ven.kind == SE_BIN && ven.op == SOP_RANGE) {
      stdBufStr(out, "(assert (and (>= " as ptr<u8>);
      pushSanitizedIdent(out, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
      stdBufByte(out, 32);
      emitSmtExpr(out, ea, ven.left, isInt, 0);
      stdBufStr(out, ") (<= " as ptr<u8>);
      pushSanitizedIdent(out, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
      stdBufByte(out, 32);
      emitSmtExpr(out, ea, ven.right, isInt, 0);
      emitLine(out, ")))" as ptr<u8>);
    } else {
      stdBufStr(out, "(assert (= " as ptr<u8>);
      pushSanitizedIdent(out, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
      stdBufByte(out, 32);
      emitSmtExpr(out, ea, veid, isInt, 0);
      emitLine(out, "))" as ptr<u8>);
    }
  }

  // 4. Emit lowered constraint assertions
  for (let i: i32 = 0; i < cCount; i += 1) {
    let eid: i32 = cExprIds[i];
    let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
    if (en.kind == SE_BIN && en.op == SOP_RANGE) continue;
    stdBufStr(out, "(assert " as ptr<u8>);
    emitSmtExpr(out, ea, eid, false, 0);
    emitLine(out, ")" as ptr<u8>);
  }

  emitNl(out);
  emitLine(out, "(check-sat)" as ptr<u8>);
  emitLine(out, "(get-model)" as ptr<u8>);
  return out;
}

function emitNuXmvMember(buf: usize, ea: usize, exprId: i32): void {
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, exprId));
  if (n.kind == SE_IDENT) {
    pushSanitizedIdent(buf, n.textPtr, n.textLen);
    return;
  }
  if (n.kind == SE_MEMBER) {
    if (n.left >= 0) {
      emitNuXmvMember(buf, ea, n.left);
      stdBufByte(buf, 95);
    }
    pushSanitizedIdent(buf, n.textPtr, n.textLen);
    return;
  }
  stdBufStr(buf, "_expr" as ptr<u8>);
}

function emitNuXmvExpr(buf: usize, ea: usize, exprId: i32, depth: i32): void {
  if (ea == 0 || exprId < 0 || depth > 48) {
    stdBufStr(buf, "TRUE" as ptr<u8>);
    return;
  }
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, exprId));
  if (n.kind == SE_NUM) {
    pushF64Decimal(buf, n.numVal, false);
    return;
  }
  if (n.kind == SE_BOOL) {
    stdBufStr(buf, n.boolVal != 0 ? ("TRUE" as ptr<u8>) : ("FALSE" as ptr<u8>));
    return;
  }
  if (n.kind == SE_IDENT) {
    pushSanitizedIdent(buf, n.textPtr, n.textLen);
    return;
  }
  if (n.kind == SE_MEMBER) {
    emitNuXmvMember(buf, ea, exprId);
    return;
  }
  if (n.kind == SE_UNIT) {
    emitNuXmvExpr(buf, ea, n.left, depth + 1);
    return;
  }
  if (n.kind == SE_UNARY) {
    if (n.op == SOP_POS) {
      emitNuXmvExpr(buf, ea, n.left, depth + 1);
      return;
    }
    if (n.op == SOP_NOT) stdBufByte(buf, 33); // '!'
    else stdBufByte(buf, 45); // '-'
    stdBufByte(buf, 40);
    emitNuXmvExpr(buf, ea, n.left, depth + 1);
    stdBufByte(buf, 41);
    return;
  }
  if (n.kind == SE_IF) {
    stdBufByte(buf, 40);
    emitNuXmvExpr(buf, ea, n.left, depth + 1);
    stdBufStr(buf, " ? " as ptr<u8>);
    emitNuXmvExpr(buf, ea, n.right, depth + 1);
    stdBufStr(buf, " : " as ptr<u8>);
    emitNuXmvExpr(buf, ea, n.extra, depth + 1);
    stdBufByte(buf, 41);
    return;
  }
  if (n.kind == SE_BIN) {
    if (depth > 0) stdBufByte(buf, 40);
    emitNuXmvExpr(buf, ea, n.left, depth + 1);
    if (n.op == SOP_ADD) stdBufStr(buf, " + " as ptr<u8>);
    else if (n.op == SOP_SUB) stdBufStr(buf, " - " as ptr<u8>);
    else if (n.op == SOP_MUL) stdBufStr(buf, " * " as ptr<u8>);
    else if (n.op == SOP_DIV) stdBufStr(buf, " / " as ptr<u8>);
    else if (n.op == SOP_MOD) stdBufStr(buf, " mod " as ptr<u8>);
    else if (n.op == SOP_EQ) stdBufStr(buf, " = " as ptr<u8>);
    else if (n.op == SOP_NEQ) stdBufStr(buf, " != " as ptr<u8>);
    else if (n.op == SOP_LT) stdBufStr(buf, " < " as ptr<u8>);
    else if (n.op == SOP_LE) stdBufStr(buf, " <= " as ptr<u8>);
    else if (n.op == SOP_GT) stdBufStr(buf, " > " as ptr<u8>);
    else if (n.op == SOP_GE) stdBufStr(buf, " >= " as ptr<u8>);
    else if (n.op == SOP_AND) stdBufStr(buf, " & " as ptr<u8>);
    else if (n.op == SOP_OR) stdBufStr(buf, " | " as ptr<u8>);
    else if (n.op == SOP_XOR) stdBufStr(buf, " xor " as ptr<u8>);
    else if (n.op == SOP_IMPLIES) stdBufStr(buf, " -> " as ptr<u8>);
    else stdBufStr(buf, " = " as ptr<u8>);
    emitNuXmvExpr(buf, ea, n.right, depth + 1);
    if (depth > 0) stdBufByte(buf, 41);
    return;
  }
  if (n.kind == SE_CALL) {
    pushSanitizedIdent(buf, n.textPtr, n.textLen);
    if (n.left >= 0) {
      stdBufByte(buf, 40);
      emitNuXmvExpr(buf, ea, n.left, depth + 1);
      if (n.right >= 0) {
        stdBufStr(buf, ", " as ptr<u8>);
        emitNuXmvExpr(buf, ea, n.right, depth + 1);
      }
      stdBufByte(buf, 41);
    }
    return;
  }
  stdBufStr(buf, "TRUE" as ptr<u8>);
}

function addUniqueIntId(arr: ptr<i32>, cntPtr: ptr<i32>, maxCap: i32, id: i32): bool {
  if (id < 0) return false;
  for (let i: i32 = 0; i < cntPtr[0]; i += 1) {
    if (arr[i] == id) return false;
  }
  if (cntPtr[0] < maxCap) {
    arr[cntPtr[0]] = id;
    cntPtr[0] = cntPtr[0] + 1;
    return true;
  }
  return false;
}

// Export SysML v2 state machines, variables, transitions, & safety specs to nuXmv (.smv)
export fn sysmlExportNuXmv(tp: usize): usize {
  let out: usize = stdBufNew(4096);
  emitLine(out, "-- nuXmv (.smv) model generated by ModelScript SysML2 Formal Exporter" as ptr<u8>);
  emitLine(out, "MODULE main" as ptr<u8>);
  emitNl(out);

  if (tp == 0) {
    emitLine(out, "VAR" as ptr<u8>);
    emitLine(out, "  state : { Idle, Active, Error };" as ptr<u8>);
    emitNl(out);
    emitLine(out, "ASSIGN" as ptr<u8>);
    emitLine(out, "  init(state) := Idle;" as ptr<u8>);
    emitLine(out, "  next(state) := state;" as ptr<u8>);
    return out;
  }

  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let ea: usize = sysmlExprArenaNew(128);

  // 1. Collect state enum values
  let maxStates: i32 = 128;
  let stateIds: ptr<i32> = stdAlloc(maxStates * 4) as ptr<i32>;
  let stateCountPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  stateCountPtr[0] = 0;

  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (se.kind == SYM_USAGE && se.nameId >= 0 && kwIs(tp, se.elemKwId, "state" as ptr<u8>, 5)) {
      let sid: i32 = internSanitizedIdent(tp, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
      addUniqueIntId(stateIds, stateCountPtr, maxStates, sid);
    }
  }
  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (r.kind != REL_TRANSITIONS) continue;
    if (r.srcNameId >= 0) {
      let sid: i32 = internSanitizedIdent(tp, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId));
      addUniqueIntId(stateIds, stateCountPtr, maxStates, sid);
    }
    if (r.tgtNameId >= 0) {
      let tid: i32 = internSanitizedIdent(tp, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId));
      addUniqueIntId(stateIds, stateCountPtr, maxStates, tid);
    }
  }
  if (stateCountPtr[0] == 0) {
    addUniqueIntId(stateIds, stateCountPtr, maxStates, sysmlIntern(tp, "Idle" as usize, 4));
    addUniqueIntId(stateIds, stateCountPtr, maxStates, sysmlIntern(tp, "Active" as usize, 6));
    addUniqueIntId(stateIds, stateCountPtr, maxStates, sysmlIntern(tp, "Error" as usize, 5));
  }

  // 2. Collect numerical/boolean variables + constraints + transition guards
  let maxVars: i32 = 256;
  let varIds: ptr<i32> = stdAlloc(maxVars * 4) as ptr<i32>;
  let varSorts: ptr<i32> = stdAlloc(maxVars * 4) as ptr<i32>;
  let varInitOk: ptr<i32> = stdAlloc(maxVars * 4) as ptr<i32>;
  let varInitVal: ptr<f64> = stdAlloc(maxVars * 8) as ptr<f64>;
  let varCountPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  varCountPtr[0] = 0;
  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  let stateVarId: i32 = sysmlIntern(tp, "state" as usize, 5);
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (se.nameId < 0) continue;
    let isAttr: bool = kwIs(tp, se.elemKwId, "attribute" as ptr<u8>, 9) || kwIs(tp, se.elemKwId, "feature" as ptr<u8>, 7);
    if (!isAttr) continue;
    let vid: i32 = internSanitizedIdent(tp, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
    if (vid == stateVarId) continue;
    if (addUniqueIntId(varIds, varCountPtr, maxVars, vid)) {
      let idx: i32 = varCountPtr[0] - 1;
      varSorts[idx] = smtSortTag(tp, se.typeNameId);
      varInitOk[idx] = 0;
      varInitVal[idx] = 0.0;
      if (se.valCstId >= 0) {
        let veid: i32 = sysmlLowerCstExpr(ea, symArena(tp, i), se.valCstId);
        let v: f64 = sysmlEvalExpr(ea, veid, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
        if (okBox[0] != 0) {
          varInitOk[idx] = 1;
          varInitVal[idx] = v;
        }
      }
    }
  }

  let maxSpecs: i32 = 256;
  let specExprs: ptr<i32> = stdAlloc(maxSpecs * 4) as ptr<i32>;
  let specIsLtl: ptr<i32> = stdAlloc(maxSpecs * 4) as ptr<i32>;
  let specCount: i32 = 0;
  let exprBuf: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let exprCntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  let guardVars: ptr<i32> = stdAlloc(256 * 4) as ptr<i32>;
  let guardVarCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;
  guardVarCnt[0] = 0;
  let tmpDummy: ptr<i32> = stdAlloc(256 * 4) as ptr<i32>;
  let tmpDummyCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;
  tmpDummyCnt[0] = 0;

  // Seed tmpDummy with already declared varIds + stateVarId
  addUniqueIntId(tmpDummy, tmpDummyCnt, 256, stateVarId);
  for (let i: i32 = 0; i < varCountPtr[0]; i += 1) {
    addUniqueIntId(tmpDummy, tmpDummyCnt, 256, varIds[i]);
  }

  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (r.kind != REL_TRANSITIONS || r.guardCstId < 0) continue;
    let geid: i32 = sysmlLowerCstExpr(ea, symArena(tp, r.ownerSymId), r.guardCstId);
    if (geid >= 0) {
      collectExprIdents(tp, ea, geid, tmpDummy, tmpDummyCnt, 256, guardVars, guardVarCnt, 0);
    }
  }

  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    let isReq: bool = kwIs(tp, se.elemKwId, "require" as ptr<u8>, 7);
    let isInv: bool =
      kwIs(tp, se.elemKwId, "assert" as ptr<u8>, 6) ||
      kwIs(tp, se.elemKwId, "assume" as ptr<u8>, 6) ||
      kwIs(tp, se.elemKwId, "constraint" as ptr<u8>, 10) ||
      kwIs(tp, se.elemKwId, "inv" as ptr<u8>, 3);
    if (!isReq && !isInv) continue;
    let aPtr: usize = symArena(tp, i);
    exprCntBox[0] = 0;
    collectConstraintExprs(aPtr, se.cstNodeId, exprBuf, exprCntBox, 64, 0);
    if (exprCntBox[0] == 0 && se.valCstId >= 0) {
      exprBuf[0] = se.valCstId;
      exprCntBox[0] = 1;
    }
    for (let j: i32 = 0; j < exprCntBox[0] && specCount < maxSpecs; j += 1) {
      let eid: i32 = sysmlLowerCstExpr(ea, aPtr, exprBuf[j]);
      if (eid >= 0) {
        specExprs[specCount] = eid;
        specIsLtl[specCount] = isReq ? 1 : 0;
        specCount += 1;
        collectExprIdents(tp, ea, eid, tmpDummy, tmpDummyCnt, 256, guardVars, guardVarCnt, 0);
      }
    }
  }

  for (let i: i32 = 0; i < guardVarCnt[0]; i += 1) {
    if (addUniqueIntId(varIds, varCountPtr, maxVars, guardVars[i])) {
      let idx: i32 = varCountPtr[0] - 1;
      varSorts[idx] = 0;
      varInitOk[idx] = 0;
      varInitVal[idx] = 0.0;
    }
  }

  // 3. Emit VAR section
  emitLine(out, "VAR" as ptr<u8>);
  stdBufStr(out, "  state : { " as ptr<u8>);
  for (let i: i32 = 0; i < stateCountPtr[0]; i += 1) {
    if (i > 0) stdBufStr(out, ", " as ptr<u8>);
    stdBufSlice(out, sysmlStrPtr(tp, stateIds[i]), sysmlStrLen(tp, stateIds[i]));
  }
  emitLine(out, " };" as ptr<u8>);

  for (let i: i32 = 0; i < varCountPtr[0]; i += 1) {
    stdBufStr(out, "  " as ptr<u8>);
    stdBufSlice(out, sysmlStrPtr(tp, varIds[i]), sysmlStrLen(tp, varIds[i]));
    if (varSorts[i] == 1) emitLine(out, " : integer;" as ptr<u8>);
    else if (varSorts[i] == 2) emitLine(out, " : boolean;" as ptr<u8>);
    else emitLine(out, " : real;" as ptr<u8>);
  }

  // 4. Emit ASSIGN section
  emitNl(out);
  emitLine(out, "ASSIGN" as ptr<u8>);
  stdBufStr(out, "  init(state) := " as ptr<u8>);
  stdBufSlice(out, sysmlStrPtr(tp, stateIds[0]), sysmlStrLen(tp, stateIds[0]));
  emitLine(out, ";" as ptr<u8>);
  emitLine(out, "  next(state) := case" as ptr<u8>);

  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (r.kind != REL_TRANSITIONS || r.srcNameId < 0 || r.tgtNameId < 0) continue;
    let sid: i32 = internSanitizedIdent(tp, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId));
    let tid: i32 = internSanitizedIdent(tp, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId));
    stdBufStr(out, "    state = " as ptr<u8>);
    stdBufSlice(out, sysmlStrPtr(tp, sid), sysmlStrLen(tp, sid));
    if (r.guardCstId >= 0) {
      let geid: i32 = sysmlLowerCstExpr(ea, symArena(tp, r.ownerSymId), r.guardCstId);
      if (geid >= 0) {
        stdBufStr(out, " & (" as ptr<u8>);
        emitNuXmvExpr(out, ea, geid, 0);
        stdBufByte(out, 41);
      }
    }
    stdBufStr(out, " : " as ptr<u8>);
    stdBufSlice(out, sysmlStrPtr(tp, tid), sysmlStrLen(tp, tid));
    emitLine(out, ";" as ptr<u8>);
  }
  emitLine(out, "    TRUE : state;" as ptr<u8>);
  emitLine(out, "  esac;" as ptr<u8>);

  for (let i: i32 = 0; i < varCountPtr[0]; i += 1) {
    if (varInitOk[i] != 0) {
      stdBufStr(out, "  init(" as ptr<u8>);
      stdBufSlice(out, sysmlStrPtr(tp, varIds[i]), sysmlStrLen(tp, varIds[i]));
      stdBufStr(out, ") := " as ptr<u8>);
      if (varSorts[i] == 2) {
        stdBufStr(out, varInitVal[i] != 0.0 ? ("TRUE" as ptr<u8>) : ("FALSE" as ptr<u8>));
      } else {
        pushF64Decimal(out, varInitVal[i], false);
      }
      emitLine(out, ";" as ptr<u8>);
    }
  }

  // 5. Emit INVARSPEC / LTLSPEC
  if (specCount > 0) emitNl(out);
  for (let i: i32 = 0; i < specCount; i += 1) {
    let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, specExprs[i]));
    if (en.kind == SE_BIN && en.op == SOP_RANGE) continue;
    if (specIsLtl[i] != 0) {
      stdBufStr(out, "LTLSPEC G (" as ptr<u8>);
      emitNuXmvExpr(out, ea, specExprs[i], 0);
      emitLine(out, ")" as ptr<u8>);
    } else {
      stdBufStr(out, "INVARSPEC " as ptr<u8>);
      emitNuXmvExpr(out, ea, specExprs[i], 0);
      emitNl(out);
    }
  }

  return out;
}
