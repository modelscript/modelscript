// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 / KerML Compact SoA Expression Arena, Constant/Interval Evaluator, & ISQ Unit Inference.

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import { powF64 } from "../../std/math/elementary";
import { Interval } from "../../std/solve/interval";
import { unitLookup } from "../../std/units/units";
import { LEX_FLOAT, LEX_INT, LEX_STR } from "../../dsl/automata";
import { CST_ANON_LIST, CstArena, CstNode, cstNodePtr } from "../../dsl/linear-cst";
import {
  CST_R_ADD_EXPR,
  CST_R_AND_EXPR,
  CST_R_ARG_LIST,
  CST_R_CALL_ARG,
  CST_R_CAST_EXPR,
  CST_R_COALESCE_EXPR,
  CST_R_COND_EXPR,
  CST_R_CONSTRAINT_ASSERT_STMT,
  CST_R_EQ_EXPR,
  CST_R_EXPR,
  CST_R_IMPLIES_EXPR,
  CST_R_MEMBER_IDENT,
  CST_R_MUL_EXPR,
  CST_R_NAME_IDENT,
  CST_R_NAMESPACE_MEMBER,
  CST_R_OR_EXPR,
  CST_R_POSTFIX_EXPR,
  CST_R_POW_EXPR,
  CST_R_PRIMARY_EXPR,
  CST_R_QNAME,
  CST_R_RANGE_EXPR,
  CST_R_REL_EXPR,
  CST_R_UNARY_EXPR,
  CST_R_UNIT_REF,
  CST_R_VALUE_INIT,
  CST_R_XOR_EXPR,
  cstField_unit,
  cstField_value,
  sysmlGlrIsNamedRule,
} from "./glr-tables";

export const SE_NONE: i32 = 0;
export const SE_NUM: i32 = 1;
export const SE_BOOL: i32 = 2;
export const SE_STR: i32 = 3;
export const SE_IDENT: i32 = 4;
export const SE_MEMBER: i32 = 5;
export const SE_UNARY: i32 = 6;
export const SE_BIN: i32 = 7;
export const SE_CALL: i32 = 8;
export const SE_UNIT: i32 = 9;
export const SE_IF: i32 = 10;

// Operator tags for SE_UNARY / SE_BIN
export const SOP_NEG: i32 = 1;
export const SOP_NOT: i32 = 2;
export const SOP_POS: i32 = 3;
export const SOP_ADD: i32 = 10;
export const SOP_SUB: i32 = 11;
export const SOP_MUL: i32 = 12;
export const SOP_DIV: i32 = 13;
export const SOP_MOD: i32 = 14;
export const SOP_POW: i32 = 15;
export const SOP_EQ: i32 = 16;
export const SOP_NEQ: i32 = 17;
export const SOP_LT: i32 = 18;
export const SOP_LE: i32 = 19;
export const SOP_GT: i32 = 20;
export const SOP_GE: i32 = 21;
export const SOP_AND: i32 = 22;
export const SOP_OR: i32 = 23;
export const SOP_XOR: i32 = 24;
export const SOP_IMPLIES: i32 = 25;
export const SOP_RANGE: i32 = 26;

export struct SysmlExprNode {
  kind: i32;
  op: i32;
  left: i32;
  right: i32;
  extra: i32;
  start: i32;
  end: i32;
  numVal: f64;
  boolVal: i32;
  textPtr: usize;
  textLen: i32;
}

export struct SysmlExprArena {
  nodesPtr: usize;
  count: i32;
  cap: i32;
}

export fn sysmlExprArenaNew(initCap: i32): usize {
  let c: i32 = initCap > 32 ? initCap : 128;
  let ap: usize = stdAlloc(sizeof(SysmlExprArena));
  let a: SysmlExprArena = changetype<SysmlExprArena>(ap);
  a.cap = c;
  a.count = 0;
  a.nodesPtr = stdAlloc(c * sizeof(SysmlExprNode));
  return ap;
}

@unsafe
export fn sysmlExprPtr(ap: usize, id: i32): usize {
  let a: SysmlExprArena = changetype<SysmlExprArena>(ap);
  return a.nodesPtr + ((id * sizeof(SysmlExprNode)) as usize);
}

@unsafe
function allocExprNode(ap: usize, kind: i32, start: i32, end: i32): i32 {
  let a: SysmlExprArena = changetype<SysmlExprArena>(ap);
  if (a.count >= a.cap) {
    let nc: i32 = a.cap * 2;
    let nb: usize = stdAlloc(nc * sizeof(SysmlExprNode));
    memory.copy(nb, a.nodesPtr, a.count * sizeof(SysmlExprNode));
    a.nodesPtr = nb;
    a.cap = nc;
  }
  let id: i32 = a.count;
  a.count += 1;
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ap, id));
  n.kind = kind;
  n.op = 0;
  n.left = -1;
  n.right = -1;
  n.extra = -1;
  n.start = start;
  n.end = end;
  n.numVal = 0.0;
  n.boolVal = 0;
  n.textPtr = 0;
  n.textLen = 0;
  return id;
}

export fn sysmlParseF64Slice(p: usize, len: i32): f64 {
  if (p == 0 || len <= 0) return 0.0;
  let i: i32 = 0;
  let neg: bool = false;
  let c0: i32 = load<u8>(p) as i32;
  if (c0 == 45) { neg = true; i = 1; }
  else if (c0 == 43) { i = 1; }
  let intP: f64 = 0.0;
  while (i < len) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c >= 48 && c <= 57) {
      intP = intP * 10.0 + ((c - 48) as f64);
      i += 1;
    } else {
      break;
    }
  }
  let fracP: f64 = 0.0;
  let fracDiv: f64 = 1.0;
  if (i < len && (load<u8>(p + (i as usize)) as i32) == 46) {
    i += 1;
    while (i < len) {
      let c: i32 = load<u8>(p + (i as usize)) as i32;
      if (c >= 48 && c <= 57) {
        fracDiv = fracDiv * 10.0;
        fracP = fracP + ((c - 48) as f64) / fracDiv;
        i += 1;
      } else {
        break;
      }
    }
  }
  let val: f64 = intP + fracP;
  if (i < len && ((load<u8>(p + (i as usize)) as i32) == 101 || (load<u8>(p + (i as usize)) as i32) == 69)) {
    i += 1;
    let eneg: bool = false;
    if (i < len && (load<u8>(p + (i as usize)) as i32) == 45) { eneg = true; i += 1; }
    else if (i < len && (load<u8>(p + (i as usize)) as i32) == 43) { i += 1; }
    let exp: i32 = 0;
    while (i < len) {
      let c: i32 = load<u8>(p + (i as usize)) as i32;
      if (c >= 48 && c <= 57) { exp = exp * 10 + (c - 48); i += 1; }
      else break;
    }
    let scale: f64 = powF64(10.0, eneg ? -(exp as f64) : (exp as f64));
    val = val * scale;
  }
  return neg ? -val : val;
}

function classifyOp(p: usize, len: i32): i32 {
  if (len == 1) {
    let c: i32 = load<u8>(p) as i32;
    if (c == 43) return SOP_ADD;
    if (c == 45) return SOP_SUB;
    if (c == 42) return SOP_MUL;
    if (c == 47) return SOP_DIV;
    if (c == 37) return SOP_MOD;
    if (c == 94) return SOP_POW;
    if (c == 60) return SOP_LT;
    if (c == 62) return SOP_GT;
    if (c == 38) return SOP_AND;
    if (c == 124) return SOP_OR;
    if (c == 33) return SOP_NOT;
  }
  if (stdSliceEq(p, len, "==" as usize, 2) || stdSliceEq(p, len, "===" as usize, 3)) return SOP_EQ;
  if (stdSliceEq(p, len, "!=" as usize, 2) || stdSliceEq(p, len, "!==" as usize, 3)) return SOP_NEQ;
  if (stdSliceEq(p, len, "<=" as usize, 2)) return SOP_LE;
  if (stdSliceEq(p, len, ">=" as usize, 2)) return SOP_GE;
  if (stdSliceEq(p, len, "**" as usize, 2)) return SOP_POW;
  if (stdSliceEq(p, len, ".." as usize, 2)) return SOP_RANGE;
  if (stdSliceEq(p, len, "and" as usize, 3)) return SOP_AND;
  if (stdSliceEq(p, len, "or" as usize, 2)) return SOP_OR;
  if (stdSliceEq(p, len, "xor" as usize, 3)) return SOP_XOR;
  if (stdSliceEq(p, len, "not" as usize, 3)) return SOP_NOT;
  if (stdSliceEq(p, len, "implies" as usize, 7)) return SOP_IMPLIES;
  return 0;
}

@unsafe
function trimExprStart(srcPtr: usize, s: i32, e: i32): i32 {
  let i: i32 = s;
  while (i < e) {
    let c: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) i += 1;
    else break;
  }
  return i;
}

@unsafe
function trimExprEnd(srcPtr: usize, s: i32, e: i32): i32 {
  let i: i32 = e;
  while (i > s) {
    let c: i32 = load<u8>(srcPtr + ((i - 1) as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) i -= 1;
    else break;
  }
  return i;
}

@unsafe
function collectFlatExprItems(
  cstArenaPtr: usize,
  nodeId: i32,
  outIds: ptr<i32>,
  cntPtr: ptr<i32>,
  cap: i32,
  depth: i32
): void {
  if (nodeId < 0 || depth > 64) return;
  let c: i32 = changetype<CstNode>(cstNodePtr(cstArenaPtr, nodeId)).firstChild;
  while (c >= 0) {
    let cn: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, c));
    if (cn.firstChild < 0) {
      if (cn.end > cn.start && cntPtr[0] < cap) {
        outIds[cntPtr[0]] = c;
        cntPtr[0] = cntPtr[0] + 1;
      }
    } else if (cn.kind != CST_ANON_LIST && sysmlGlrIsNamedRule(cn.kind)) {
      if (cntPtr[0] < cap) {
        outIds[cntPtr[0]] = c;
        cntPtr[0] = cntPtr[0] + 1;
      }
    } else {
      collectFlatExprItems(cstArenaPtr, c, outIds, cntPtr, cap, depth + 1);
    }
    c = cn.nextSibling;
  }
}

@unsafe
function lowerCallArgs(
  exprArenaPtr: usize,
  cstArenaPtr: usize,
  argListId: i32,
  arg0Out: ptr<i32>,
  arg1Out: ptr<i32>
): void {
  arg0Out[0] = -1;
  arg1Out[0] = -1;
  let items: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
  let cntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  cntBox[0] = 0;
  collectFlatExprItems(cstArenaPtr, argListId, items, cntBox, 32, 0);
  let placed: i32 = 0;
  for (let i: i32 = 0; i < cntBox[0] && placed < 2; i += 1) {
    let cn: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, items[i]));
    if (cn.kind == CST_R_CALL_ARG) {
      let eid: i32 = sysmlLowerCstExpr(exprArenaPtr, cstArenaPtr, items[i]);
      if (eid >= 0) {
        if (placed == 0) arg0Out[0] = eid;
        else arg1Out[0] = eid;
        placed += 1;
      }
    }
  }
}

@unsafe
export fn sysmlLowerCstExpr(exprArenaPtr: usize, cstArenaPtr: usize, cstNodeId: i32): i32 {
  if (cstArenaPtr == 0 || cstNodeId < 0) return -1;
  let ca: CstArena = changetype<CstArena>(cstArenaPtr);
  let cn: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, cstNodeId));
  let k: i32 = cn.kind;

  if (k == CST_R_VALUE_INIT || k == CST_R_CONSTRAINT_ASSERT_STMT) {
    let vC: i32 = cstField_value(cstArenaPtr, cstNodeId);
    if (vC >= 0) return sysmlLowerCstExpr(exprArenaPtr, cstArenaPtr, vC);
  }
  if (k == CST_R_EXPR || k == CST_R_NAMESPACE_MEMBER || k == CST_ANON_LIST) {
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      let chn: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, ch));
      if (chn.firstChild >= 0 || chn.kind == LEX_INT || chn.kind == LEX_FLOAT || chn.kind == LEX_STR) {
        let res: i32 = sysmlLowerCstExpr(exprArenaPtr, cstArenaPtr, ch);
        if (res >= 0) return res;
      }
      ch = chn.nextSibling;
    }
    return -1;
  }
  if (k == CST_R_CALL_ARG) {
    let ch: i32 = cn.firstChild;
    let firstE: i32 = -1;
    let lastE: i32 = -1;
    while (ch >= 0) {
      let chn: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, ch));
      if (chn.kind == CST_R_EXPR) {
        if (firstE < 0) firstE = ch;
        lastE = ch;
      }
      ch = chn.nextSibling;
    }
    let pick: i32 = lastE >= 0 ? lastE : firstE;
    return pick >= 0 ? sysmlLowerCstExpr(exprArenaPtr, cstArenaPtr, pick) : -1;
  }

  if (k == CST_R_COND_EXPR) {
    let items: ptr<i32> = stdAlloc(16 * 4) as ptr<i32>;
    let cntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
    cntBox[0] = 0;
    collectFlatExprItems(cstArenaPtr, cstNodeId, items, cntBox, 16, 0);
    let exprs: ptr<i32> = stdAlloc(4 * 4) as ptr<i32>;
    let ec: i32 = 0;
    for (let i: i32 = 0; i < cntBox[0] && ec < 3; i += 1) {
      let inN: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, items[i]));
      if (inN.firstChild >= 0) {
        exprs[ec] = items[i];
        ec += 1;
      }
    }
    if (ec == 1) return sysmlLowerCstExpr(exprArenaPtr, cstArenaPtr, exprs[0]);
    if (ec >= 3) {
      let e0: i32 = sysmlLowerCstExpr(exprArenaPtr, cstArenaPtr, exprs[0]);
      let e1: i32 = sysmlLowerCstExpr(exprArenaPtr, cstArenaPtr, exprs[1]);
      let e2: i32 = sysmlLowerCstExpr(exprArenaPtr, cstArenaPtr, exprs[2]);
      let id: i32 = allocExprNode(exprArenaPtr, SE_IF, cn.start, cn.end);
      let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, id));
      en.left = e0;
      en.right = e1;
      en.extra = e2;
      return id;
    }
    return -1;
  }

  if (
    k == CST_R_COALESCE_EXPR ||
    k == CST_R_IMPLIES_EXPR ||
    k == CST_R_OR_EXPR ||
    k == CST_R_XOR_EXPR ||
    k == CST_R_AND_EXPR ||
    k == CST_R_EQ_EXPR ||
    k == CST_R_CAST_EXPR ||
    k == CST_R_REL_EXPR ||
    k == CST_R_RANGE_EXPR ||
    k == CST_R_ADD_EXPR ||
    k == CST_R_MUL_EXPR ||
    k == CST_R_POW_EXPR
  ) {
    let items: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let cntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
    cntBox[0] = 0;
    collectFlatExprItems(cstArenaPtr, cstNodeId, items, cntBox, 64, 0);
    let curId: i32 = -1;
    let pendingOp: i32 = -1;
    for (let i: i32 = 0; i < cntBox[0]; i += 1) {
      let cid: i32 = items[i];
      let subN: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, cid));
      if (subN.firstChild < 0) {
        pendingOp = cid;
      } else {
        let rhsId: i32 = sysmlLowerCstExpr(exprArenaPtr, cstArenaPtr, cid);
        if (curId < 0) {
          curId = rhsId;
        } else if (rhsId >= 0 && pendingOp >= 0) {
          let on: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, pendingOp));
          let ln: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, curId));
          let rn: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, rhsId));
          let id: i32 = allocExprNode(exprArenaPtr, SE_BIN, ln.start, rn.end);
          let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, id));
          en.left = curId;
          en.right = rhsId;
          let os: i32 = trimExprStart(ca.srcPtr, on.start, on.end);
          let oe: i32 = trimExprEnd(ca.srcPtr, os, on.end);
          en.op = classifyOp(ca.srcPtr + (os as usize), oe - os);
          curId = id;
          pendingOp = -1;
        }
      }
    }
    return curId;
  }

  if (k == CST_R_UNARY_EXPR) {
    let items: ptr<i32> = stdAlloc(8 * 4) as ptr<i32>;
    let cntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
    cntBox[0] = 0;
    collectFlatExprItems(cstArenaPtr, cstNodeId, items, cntBox, 8, 0);
    if (cntBox[0] == 1) return sysmlLowerCstExpr(exprArenaPtr, cstArenaPtr, items[0]);
    if (cntBox[0] >= 2) {
      let on: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, items[0]));
      let lid: i32 = sysmlLowerCstExpr(exprArenaPtr, cstArenaPtr, items[1]);
      let id: i32 = allocExprNode(exprArenaPtr, SE_UNARY, on.start, cn.end);
      let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, id));
      en.left = lid;
      let os: i32 = trimExprStart(ca.srcPtr, on.start, on.end);
      let oe: i32 = trimExprEnd(ca.srcPtr, os, on.end);
      let op: i32 = classifyOp(ca.srcPtr + (os as usize), oe - os);
      if (op == SOP_SUB) op = SOP_NEG;
      else if (op == SOP_ADD) op = SOP_POS;
      en.op = op;
      return id;
    }
    return -1;
  }

  if (k == CST_R_POSTFIX_EXPR) {
    let items: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let cntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
    cntBox[0] = 0;
    collectFlatExprItems(cstArenaPtr, cstNodeId, items, cntBox, 64, 0);
    if (cntBox[0] <= 0) return -1;
    let curId: i32 = sysmlLowerCstExpr(exprArenaPtr, cstArenaPtr, items[0]);
    if (curId < 0) return -1;
    let i: i32 = 1;
    while (i < cntBox[0]) {
      let cid: i32 = items[i];
      let subN: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, cid));
      if (subN.kind == CST_R_UNIT_REF) {
        let uNode: i32 = cstField_unit(cstArenaPtr, cid);
        if (uNode < 0) uNode = cid;
        let un: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, uNode));
        let us: i32 = trimExprStart(ca.srcPtr, un.start, un.end);
        let ue: i32 = trimExprEnd(ca.srcPtr, us, un.end);
        let curStart: i32 = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, curId)).start;
        let id: i32 = allocExprNode(exprArenaPtr, SE_UNIT, curStart, subN.end);
        let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, id));
        en.left = curId;
        en.textPtr = ca.srcPtr + (us as usize);
        en.textLen = ue - us;
        curId = id;
        i += 1;
      } else if (subN.firstChild < 0 && stdSliceEq(ca.srcPtr + (subN.start as usize), subN.end - subN.start, "." as usize, 1)) {
        if (i + 1 < cntBox[0]) {
          let rn: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, items[i + 1]));
          if (rn.kind == CST_R_MEMBER_IDENT || rn.kind == CST_R_NAME_IDENT) {
            let rs: i32 = trimExprStart(ca.srcPtr, rn.start, rn.end);
            let re: i32 = trimExprEnd(ca.srcPtr, rs, rn.end);
            let curStart: i32 = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, curId)).start;
            let id: i32 = allocExprNode(exprArenaPtr, SE_MEMBER, curStart, re);
            let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, id));
            en.left = curId;
            en.textPtr = ca.srcPtr + (rs as usize);
            en.textLen = re - rs;
            curId = id;
            i += 2;
            continue;
          }
        }
        i += 1;
      } else if (subN.firstChild < 0 && stdSliceEq(ca.srcPtr + (subN.start as usize), subN.end - subN.start, "->" as usize, 2)) {
        let curStart: i32 = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, curId)).start;
        let id: i32 = allocExprNode(exprArenaPtr, SE_CALL, curStart, subN.end);
        let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, id));
        en.left = curId;
        if (i + 1 < cntBox[0]) {
          let mn: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, items[i + 1]));
          let ms: i32 = trimExprStart(ca.srcPtr, mn.start, mn.end);
          let me: i32 = trimExprEnd(ca.srcPtr, ms, mn.end);
          en.textPtr = ca.srcPtr + (ms as usize);
          en.textLen = me - ms;
          i += 2;
          if (i < cntBox[0] && changetype<CstNode>(cstNodePtr(cstArenaPtr, items[i])).kind == CST_R_ARG_LIST) {
            let a0Box: ptr<i32> = stdAlloc(4) as ptr<i32>;
            let a1Box: ptr<i32> = stdAlloc(4) as ptr<i32>;
            lowerCallArgs(exprArenaPtr, cstArenaPtr, items[i], a0Box, a1Box);
            if (a0Box[0] >= 0) en.right = a0Box[0];
            i += 1;
          }
        } else {
          i += 1;
        }
        curId = id;
      } else if (subN.kind == CST_R_ARG_LIST) {
        let prevEn: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, curId));
        let a0Box: ptr<i32> = stdAlloc(4) as ptr<i32>;
        let a1Box: ptr<i32> = stdAlloc(4) as ptr<i32>;
        lowerCallArgs(exprArenaPtr, cstArenaPtr, cid, a0Box, a1Box);
        let id: i32 = allocExprNode(exprArenaPtr, SE_CALL, prevEn.start, subN.end);
        let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, id));
        en.left = a0Box[0];
        en.right = a1Box[0];
        en.textPtr = prevEn.textPtr;
        en.textLen = prevEn.textLen;
        curId = id;
        i += 1;
      } else {
        i += 1;
      }
    }
    return curId;
  }

  if (k == CST_R_PRIMARY_EXPR) {
    let items: ptr<i32> = stdAlloc(16 * 4) as ptr<i32>;
    let cntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
    cntBox[0] = 0;
    collectFlatExprItems(cstArenaPtr, cstNodeId, items, cntBox, 16, 0);
    let qRaw: i32 = -1;
    let alRaw: i32 = -1;
    let firstLeaf: i32 = -1;
    for (let i: i32 = 0; i < cntBox[0]; i += 1) {
      let cid: i32 = items[i];
      let subN: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, cid));
      if (subN.firstChild < 0) {
        if (firstLeaf < 0) firstLeaf = cid;
      } else if (subN.kind == CST_R_QNAME) {
        qRaw = cid;
      } else if (subN.kind == CST_R_ARG_LIST) {
        alRaw = cid;
      }
    }
    if (qRaw >= 0) {
      let qn: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, qRaw));
      let qs: i32 = trimExprStart(ca.srcPtr, qn.start, qn.end);
      let qe: i32 = trimExprEnd(ca.srcPtr, qs, qn.end);
      if (alRaw >= 0) {
        let a0Box: ptr<i32> = stdAlloc(4) as ptr<i32>;
        let a1Box: ptr<i32> = stdAlloc(4) as ptr<i32>;
        lowerCallArgs(exprArenaPtr, cstArenaPtr, alRaw, a0Box, a1Box);
        let id: i32 = allocExprNode(exprArenaPtr, SE_CALL, cn.start, cn.end);
        let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, id));
        en.left = a0Box[0];
        en.right = a1Box[0];
        en.textPtr = ca.srcPtr + (qs as usize);
        en.textLen = qe - qs;
        return id;
      }
      let id: i32 = allocExprNode(exprArenaPtr, SE_IDENT, qs, qe);
      let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, id));
      en.textPtr = ca.srcPtr + (qs as usize);
      en.textLen = qe - qs;
      return id;
    }
    if (firstLeaf >= 0) {
      let fn0: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, firstLeaf));
      let fs: i32 = trimExprStart(ca.srcPtr, fn0.start, fn0.end);
      let fe: i32 = trimExprEnd(ca.srcPtr, fs, fn0.end);
      if (fn0.kind == LEX_INT || fn0.kind == LEX_FLOAT) {
        let id: i32 = allocExprNode(exprArenaPtr, SE_NUM, fs, fe);
        let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, id));
        en.numVal = sysmlParseF64Slice(ca.srcPtr + (fs as usize), fe - fs);
        en.textPtr = ca.srcPtr + (fs as usize);
        en.textLen = fe - fs;
        return id;
      }
      if (fn0.kind == LEX_STR) {
        let id: i32 = allocExprNode(exprArenaPtr, SE_STR, fs, fe);
        let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, id));
        en.textPtr = ca.srcPtr + (fs as usize);
        en.textLen = fe - fs;
        return id;
      }
      if (stdSliceEq(ca.srcPtr + (fs as usize), fe - fs, "true" as usize, 4) || stdSliceEq(ca.srcPtr + (fs as usize), fe - fs, "false" as usize, 5)) {
        let id: i32 = allocExprNode(exprArenaPtr, SE_BOOL, fs, fe);
        let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, id));
        en.boolVal = stdSliceEq(ca.srcPtr + (fs as usize), fe - fs, "true" as usize, 4) ? 1 : 0;
        en.numVal = en.boolVal != 0 ? 1.0 : 0.0;
        return id;
      }
      if ((stdSliceEq(ca.srcPtr + (fs as usize), fe - fs, "(" as usize, 1) || stdSliceEq(ca.srcPtr + (fs as usize), fe - fs, "[" as usize, 1)) && alRaw >= 0) {
        let a0Box: ptr<i32> = stdAlloc(4) as ptr<i32>;
        let a1Box: ptr<i32> = stdAlloc(4) as ptr<i32>;
        lowerCallArgs(exprArenaPtr, cstArenaPtr, alRaw, a0Box, a1Box);
        return a0Box[0];
      }
      let id: i32 = allocExprNode(exprArenaPtr, SE_IDENT, fs, fe);
      let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(exprArenaPtr, id));
      en.textPtr = ca.srcPtr + (fs as usize);
      en.textLen = fe - fs;
      return id;
    }
    return -1;
  }

  if (cn.firstChild >= 0 && !sysmlGlrIsNamedRule(k)) {
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      let res: i32 = sysmlLowerCstExpr(exprArenaPtr, cstArenaPtr, ch);
      if (res >= 0) return res;
      ch = changetype<CstNode>(cstNodePtr(cstArenaPtr, ch)).nextSibling;
    }
  }
  return -1;
}

// Evaluate constant/numeric expression (with optional single-variable binding table)
export fn sysmlEvalExpr(
  ap: usize,
  exprId: i32,
  varNamesPtr: usize,
  varNameLensPtr: ptr<i32>,
  varValsPtr: ptr<f64>,
  varCount: i32,
  okOut: ptr<i32>
): f64 {
  if (ap == 0 || exprId < 0) {
    if ((okOut as usize) != 0) okOut[0] = 0;
    return 0.0;
  }
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ap, exprId));
  if (n.kind == SE_NUM || n.kind == SE_BOOL) {
    if ((okOut as usize) != 0) okOut[0] = 1;
    return n.numVal;
  }
  if (n.kind == SE_IDENT) {
    for (let i: i32 = 0; i < varCount; i += 1) {
      let vp: usize = load<usize>(varNamesPtr + ((i * sizeof(usize)) as usize));
      if (stdSliceEq(n.textPtr, n.textLen, vp, varNameLensPtr[i])) {
        if ((okOut as usize) != 0) okOut[0] = 1;
        return varValsPtr[i];
      }
    }
    if ((okOut as usize) != 0) okOut[0] = 0;
    return 0.0;
  }
  if (n.kind == SE_UNIT) {
    return sysmlEvalExpr(ap, n.left, varNamesPtr, varNameLensPtr, varValsPtr, varCount, okOut);
  }
  if (n.kind == SE_UNARY) {
    let v: f64 = sysmlEvalExpr(ap, n.left, varNamesPtr, varNameLensPtr, varValsPtr, varCount, okOut);
    if ((okOut as usize) != 0 && okOut[0] == 0) return 0.0;
    if (n.op == SOP_NEG) return -v;
    if (n.op == SOP_NOT) return v == 0.0 ? 1.0 : 0.0;
    return v;
  }
  if (n.kind == SE_BIN) {
    let l: f64 = sysmlEvalExpr(ap, n.left, varNamesPtr, varNameLensPtr, varValsPtr, varCount, okOut);
    if ((okOut as usize) != 0 && okOut[0] == 0) return 0.0;
    let r: f64 = sysmlEvalExpr(ap, n.right, varNamesPtr, varNameLensPtr, varValsPtr, varCount, okOut);
    if ((okOut as usize) != 0 && okOut[0] == 0) return 0.0;
    if (n.op == SOP_ADD) return l + r;
    if (n.op == SOP_SUB) return l - r;
    if (n.op == SOP_MUL) return l * r;
    if (n.op == SOP_DIV) return r != 0.0 ? l / r : 0.0;
    if (n.op == SOP_POW) return powF64(l, r);
    if (n.op == SOP_EQ) return l == r ? 1.0 : 0.0;
    if (n.op == SOP_NEQ) return l != r ? 1.0 : 0.0;
    if (n.op == SOP_LT) return l < r ? 1.0 : 0.0;
    if (n.op == SOP_LE) return l <= r ? 1.0 : 0.0;
    if (n.op == SOP_GT) return l > r ? 1.0 : 0.0;
    if (n.op == SOP_GE) return l >= r ? 1.0 : 0.0;
    if (n.op == SOP_AND) return (l != 0.0 && r != 0.0) ? 1.0 : 0.0;
    if (n.op == SOP_OR) return (l != 0.0 || r != 0.0) ? 1.0 : 0.0;
    if (n.op == SOP_XOR) return ((l != 0.0) != (r != 0.0)) ? 1.0 : 0.0;
    if (n.op == SOP_IMPLIES) return (l == 0.0 || r != 0.0) ? 1.0 : 0.0;
  }
  if (n.kind == SE_IF) {
    let cond: f64 = sysmlEvalExpr(ap, n.left, varNamesPtr, varNameLensPtr, varValsPtr, varCount, okOut);
    if ((okOut as usize) != 0 && okOut[0] == 0) return 0.0;
    return sysmlEvalExpr(ap, cond != 0.0 ? n.right : n.extra, varNamesPtr, varNameLensPtr, varValsPtr, varCount, okOut);
  }
  if ((okOut as usize) != 0) okOut[0] = 0;
  return 0.0;
}

// Interval evaluation over expression tree using outward-rounded std/solve/interval.ms
export fn sysmlEvalInterval(ap: usize, exprId: i32): Interval {
  if (ap == 0 || exprId < 0) return Interval.entire();
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ap, exprId));
  if (n.kind == SE_NUM) return Interval.fromPoint(n.numVal);
  if (n.kind == SE_UNIT) return sysmlEvalInterval(ap, n.left);
  if (n.kind == SE_UNARY) {
    let iv: Interval = sysmlEvalInterval(ap, n.left);
    if (n.op == SOP_NEG) return iv.neg();
    return iv;
  }
  if (n.kind == SE_BIN) {
    let a: Interval = sysmlEvalInterval(ap, n.left);
    let b: Interval = sysmlEvalInterval(ap, n.right);
    if (n.op == SOP_ADD) return a.add(b);
    if (n.op == SOP_SUB) return a.sub(b);
    if (n.op == SOP_MUL) return a.mul(b);
    if (n.op == SOP_DIV) return a.div(b);
    if (n.op == SOP_RANGE) return Interval.fromBounds(a.lo, b.hi);
  }
  return Interval.entire();
}

// Extract unit Spec pointer if expression carries an explicit unit `[unit]`
export fn sysmlExprUnitSpec(ap: usize, exprId: i32): usize {
  if (ap == 0 || exprId < 0) return 0;
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ap, exprId));
  if (n.kind == SE_UNIT && n.textPtr != 0 && n.textLen > 0) {
    return unitLookup(n.textPtr, n.textLen);
  }
  if (n.kind == SE_UNARY) return sysmlExprUnitSpec(ap, n.left);
  if (n.kind == SE_BIN) {
    let lu: usize = sysmlExprUnitSpec(ap, n.left);
    if (lu != 0) return lu;
    return sysmlExprUnitSpec(ap, n.right);
  }
  return 0;
}
