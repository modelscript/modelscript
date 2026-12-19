// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct CstNode-tree to AstNode lowering (zero token-stream re-parsing).
import { scratchAlloc } from "@modelscript/std/mem/arena";
import { AstNode, NodeKind, appendChild, newNode } from "../ir/ast";
import { TK_IN } from "../parse/tokens";
import { LEX_IDENT, LEX_STR } from "../parse/lexer";
import {
  CST_R_ARRAY_ELEM,
  CST_R_COMP_CLAUSE,
  CST_R_EXPR,
  CST_R_FROM_CLAUSE,
  CST_R_MSX_ATTR,
  CST_R_MSX_CHILD,
  CST_R_MSX_ELEM,
  CST_R_QNAME,
  CST_R_RECORD_ITEM,
  CST_R_TYPE_ARG,
  CST_R_TYPE_PRIMARY,
  CST_R_TYPE_REF,
  TOK_KW_DISTINCT,
  TOK_KW_FROM,
  TOK_KW_INTO,
  TOK_KW_JOIN,
  TOK_KW_LET,
  TOK_KW_SELECT,
  TOK_KW_WHERE,
} from "../../gen/cst-kinds";

import { CstLoweringContext } from "./helpers";
import {} from "./exprs";
import {} from "./types";

class ExprBox {
  node: AstNode?;
  constructor(node: AstNode?) {
    this.node = node;
  }
}

class MsxPropRev {
  keyPtr: usize;
  keyLen: i32;
  val: AstNode?;
  prev: MsxPropRev?;
}

class MsxChildRev {
  node: AstNode;
  prev: MsxChildRev?;
}

function isSpacedQtyCall(expr: AstNode?): bool {
  if (expr == null) return false;
  if (expr.kind != NodeKind.Call || expr.intVal != 1) return false;
  let cal = expr.left;
  if (cal == null) return false;
  let fc = expr.firstChild;
  if (fc == null) return false;
  if (cal.kind != NodeKind.Ident || cal.nameView() != "__qty") return false;
  let unitPtr = fc.next;
  return unitPtr != null && unitPtr.kind == NodeKind.Str;
}

function splitTrailingSpacedQty(expr: AstNode?, outBox: ExprBox): AstNode? {
  outBox.node = expr;
  if (expr == null) return null;
  if (isSpacedQtyCall(expr)) {
    let valNode = expr.firstChild;
    if (valNode == null) return null;
    let unitStr = valNode.next;
    if (unitStr == null) return null;
    valNode.next = null;
    let idn = newNode(NodeKind.Ident, unitStr.line, unitStr.col);
    idn.endLine = unitStr.endLine;
    idn.endCol = unitStr.endCol;
    idn.namePtr = unitStr.namePtr;
    idn.nameLen = unitStr.nameLen;
    outBox.node = valNode;
    return idn;
  }
  if (expr.kind == NodeKind.Range || expr.kind == NodeKind.Binary) {
    let idNode = splitTrailingSpacedQty(expr.right, outBox);
    if (idNode != null) {
      expr.right = outBox.node;
      outBox.node = expr;
      return idNode;
    }
    outBox.node = expr;
    return null;
  }
  if (expr.kind == NodeKind.Unary) {
    let idNode = splitTrailingSpacedQty(expr.left, outBox);
    if (idNode != null) {
      expr.left = outBox.node;
      outBox.node = expr;
      return idNode;
    }
    outBox.node = expr;
    return null;
  }
  return null;
}

@alloc(ManualScratch)
function appendGraphQueryClause(qNode: AstNode, expr: AstNode?, hasOuterIn: bool): AstNode? {
  if (expr == null) return null;
  if (expr.kind == NodeKind.Binary && expr.op == TK_IN) {
    let ln = expr.left;
    if (ln != null && ln.kind == NodeKind.Binary && ln.op == TK_IN) {
      let nextId = appendGraphQueryClause(qNode, ln, true);
      if (nextId != null) expr.left = nextId;
    }
  }
  let detachedId: AstNode? = null;
  if (hasOuterIn && expr.kind == NodeKind.Binary && expr.op == TK_IN) {
    let rn = expr.right;
    if (rn != null) {
      let rhsBox = scratchAlloc(sizeof(ExprBox)) as ExprBox;
      rhsBox.node = null;
      detachedId = splitTrailingSpacedQty(rn, rhsBox);
      if (detachedId != null) expr.right = rhsBox.node;
    }
  }
  let cl = newNode(NodeKind.Prop, 1, 1);
  cl.op = 6;
  cl.left = expr;
  appendChild(qNode, cl);
  return detachedId;
}

function makeMsxIdent(namePtr: usize, nameLen: i32): AstNode {
  let id = newNode(NodeKind.Ident, 1, 1);
  id.namePtr = namePtr;
  id.nameLen = nameLen;
  return id;
}

function makeMsxCall3(fnPtr: usize, fnLen: i32, a: AstNode?, b: AstNode?, c: AstNode?, arity: i32): AstNode {
  let cp = newNode(NodeKind.Call, 1, 1);
  cp.left = makeMsxIdent(fnPtr, fnLen);
  if (arity >= 1) appendChild(cp, a);
  if (arity >= 2) appendChild(cp, b);
  if (arity >= 3) appendChild(cp, c);
  return cp;
}


export extend CstLoweringContext {
  lowerCompClauseCst(compId: i32): AstNode {
    let cv = this.children(compId);
    // [ expr, "for", ident, "in", expr, ("if", expr)? ]
    let cn = newNode(NodeKind.Comp, 1, 1);
    this.setNodeSpan(cn, compId);
    if (cv.count >= 5) {
      cn.left = this.lowerExprCst(cv.items[0]);
      cn.namePtr = this.textPtr(cv.items[2]);
      cn.nameLen = this.textLen(cv.items[2]);
      cn.right = this.lowerExprCst(cv.items[4]);
      if (cv.count >= 7) {
        cn.extra = this.lowerExprCst(cv.items[6]);
      }
    }
    return cn;
  }

  lowerArrayLitCst(arrId: i32): AstNode {
    let cv = this.children(arrId);
    // Check for comprehension `[ expr for x in xs ]`
    for (let i = 0; i < cv.count; i++) {
      if (this.node(cv.items[i]).kind == CST_R_COMP_CLAUSE) {
        return this.lowerCompClauseCst(cv.items[i]);
      }
    }
    let arrNode = newNode(NodeKind.ArrayLit, 1, 1);
    this.setNodeSpan(arrNode, arrId);
    for (let i = 0; i < cv.count; i++) {
      let cid = cv.items[i];
      if (this.node(cid).kind == CST_R_ARRAY_ELEM) {
        let ev = this.children(cid);
        if (ev.count == 2 && this.litEq(ev.items[0], "..." as usize)) {
          let sp = newNode(NodeKind.Spread, 1, 1);
          this.setNodeSpan(sp, cid);
          sp.left = this.lowerExprCst(ev.items[1]);
          appendChild(arrNode, sp);
        } else if (ev.count >= 1 && this.node(ev.items[0]).kind == CST_R_EXPR) {
          appendChild(arrNode, this.lowerExprCst(ev.items[0]));
        }
      }
    }
    return arrNode;
  }

  @alloc(ManualScratch)
  lowerRecordLitCst(recId: i32): AstNode {
    let cv = this.children(recId);
    let rec = newNode(NodeKind.RecordLit, 1, 1);
    this.setNodeSpan(rec, recId);
    let i = 0;
    if (i < cv.count && (this.node(cv.items[i]).kind == CST_R_TYPE_REF || this.node(cv.items[i]).kind == CST_R_TYPE_PRIMARY)) {
      let trN = this.lowerTypeRefCst(cv.items[i]);
      if (trN != null) {
        let idNode = newNode(NodeKind.Ident, 1, 1);
        this.setNodeSpan(idNode, cv.items[i]);
        idNode.namePtr = trN.namePtr;
        idNode.nameLen = trN.nameLen;
        rec.left = idNode;
        rec.extra = trN.firstChild;
      }
      i += 1;
    } else if (i < cv.count && this.node(cv.items[i]).kind == CST_R_QNAME) {
      let qv = this.children(cv.items[i]);
      let qn = newNode(NodeKind.Qname, 1, 1);
      this.setNodeSpan(qn, cv.items[i]);
      if (qv.count >= 3) {
        qn.extPtr = this.textPtr(qv.items[0]);
        qn.extLen = this.textLen(qv.items[0]);
        qn.namePtr = this.textPtr(qv.items[2]);
        qn.nameLen = this.textLen(qv.items[2]);
      }
      rec.left = qn;
      i += 1;
    } else if (i < cv.count && this.node(cv.items[i]).firstChild < 0 && this.node(cv.items[i]).kind == LEX_IDENT) {
      let idNode = newNode(NodeKind.Ident, 1, 1);
      this.setNodeSpan(idNode, cv.items[i]);
      idNode.namePtr = this.textPtr(cv.items[i]);
      idNode.nameLen = this.textLen(cv.items[i]);
      rec.left = idNode;
      i += 1;
    }
    if (i < cv.count && this.litEq(cv.items[i], "<" as usize)) {
      i += 1;
      let tHead: AstNode? = null;
      let tTail: AstNode? = null;
      while (i < cv.count && !this.litEq(cv.items[i], ">" as usize)) {
        let ck = this.node(cv.items[i]).kind;
        let tArg: AstNode? = null;
        if (ck == CST_R_TYPE_ARG) tArg = this.lowerTypeArgCst(cv.items[i]);
        else if (ck == CST_R_TYPE_REF) tArg = this.lowerTypeRefCst(cv.items[i]);
        if (tArg != null) {
          tArg.next = null;
          if (tHead == null) tHead = tArg;
          else if (tTail != null) tTail.next = tArg;
          tTail = tArg;
        }
        i += 1;
      }
      rec.extra = tHead;
      if (i < cv.count && this.litEq(cv.items[i], ">" as usize)) i += 1;
    }
    while (i < cv.count) {
      let cid = cv.items[i];
      if (this.node(cid).kind == CST_R_RECORD_ITEM) {
        let iv = this.children(cid);
        if (iv.count >= 2 && this.litEq(iv.items[0], "..." as usize)) {
          let sp = newNode(NodeKind.Spread, 1, 1);
          this.setNodeSpan(sp, cid);
          sp.left = this.lowerExprCst(iv.items[1]);
          appendChild(rec, sp);
        } else if (iv.count >= 3) {
          let kId = iv.items[0];
          let pn = newNode(NodeKind.Prop, 1, 1);
          this.setNodeSpan(pn, cid);
          if (this.node(kId).kind == LEX_STR) {
            let lenOut = scratchAlloc(4) as i32*;
            pn.namePtr = this.unquote(kId, lenOut);
            pn.nameLen = lenOut[0];
          } else {
            pn.namePtr = this.textPtr(kId);
            pn.nameLen = this.textLen(kId);
          }
          pn.right = this.lowerExprCst(iv.items[2]);
          appendChild(rec, pn);
        }
      }
      i += 1;
    }
    return rec;
  }

  lowerGraphQueryCst(gqId: i32): AstNode? {
    let cv = this.children(gqId);
    if (cv.count == 0) return null;
    let headIdx = 0;
    if (this.litEq(cv.items[0], "graph" as usize) && cv.count >= 2) headIdx = 1;
    let headId = cv.items[headIdx];
    // Check if `query { ... }`
    if (this.litEq(headId, "query" as usize) || this.litEq(headId, "استعلام" as usize)) {
      let qNode = newNode(NodeKind.Query, 1, 1);
      this.setNodeSpan(qNode, gqId);
      qNode.intVal = 1;
      let i = headIdx + 2; // skip `{`
      while (i < cv.count) {
        let cid = cv.items[i];
        if (this.litEq(cid, "}" as usize)) break;
        if (this.tokIs(cid, TOK_KW_WHERE) && i + 1 < cv.count && this.node(cv.items[i + 1]).kind == CST_R_EXPR) {
          let cl = newNode(NodeKind.Prop, 1, 1);
          cl.op = 1;
          cl.left = this.lowerExprCst(cv.items[i + 1]);
          appendChild(qNode, cl);
          i += 2;
          continue;
        }
        if (this.tokIs(cid, TOK_KW_SELECT) && i + 1 < cv.count && this.node(cv.items[i + 1]).kind == CST_R_EXPR) {
          qNode.right = this.lowerExprCst(cv.items[i + 1]);
          i += 2;
          continue;
        }
        if (this.node(cid).kind == CST_R_EXPR) {
          appendGraphQueryClause(qNode, this.lowerExprCst(cid), false);
        }
        i += 1;
      }
      return qNode;
    }

    // Disambiguate `Point { x: 1, y: 2 }` (record_lit) vs `match { ... }` graph query:
    // If children inside `{ ... }` are `ident ":" expr` pairs (no `->` or `-` or `(`), lower as NodeKind.RecordLit!
    let isRecord = true;
    let hasArrowOrParen = false;
    for (let k = 2; k < cv.count; k++) {
      let cid = cv.items[k];
      if (this.litEq(cid, "(" as usize) && k >= 4 && this.litEq(cv.items[k - 2], ":" as usize) && this.node(cv.items[k - 1]).kind == LEX_IDENT) {
        // `name: callee(arg)` — the call-shaped value of a single-field record literal (see below).
        continue;
      }
      if (this.litEq(cid, "->" as usize) || this.litEq(cid, "-" as usize) || this.litEq(cid, "(" as usize) || this.litEq(cid, "[" as usize)) {
        hasArrowOrParen = true;
        isRecord = false;
        break;
      }
    }
    if (isRecord && !hasArrowOrParen) {
      let recNode = newNode(NodeKind.RecordLit, 1, 1);
      this.setNodeSpan(recNode, gqId);
      let idNode = newNode(NodeKind.Ident, 1, 1);
      this.setNodeSpan(idNode, headId);
      idNode.namePtr = this.textPtr(headId);
      idNode.nameLen = this.textLen(headId);
      recNode.left = idNode;
      let i = 2;
      while (i < cv.count) {
        let cid = cv.items[i];
        if (this.litEq(cid, "}" as usize)) break;
        if (i + 2 < cv.count && (this.litEq(cv.items[i + 1], ":" as usize) || this.litEq(cv.items[i + 1], "=" as usize))) {
          let pn = newNode(NodeKind.Prop, 1, 1);
          this.setNodeSpan(pn, cid);
          pn.namePtr = this.textPtr(cid);
          pn.nameLen = this.textLen(cid);
          let valId = cv.items[i + 2];
          if (i + 5 < cv.count && this.node(valId).kind == LEX_IDENT && this.litEq(cv.items[i + 3], "(" as usize) && this.node(cv.items[i + 4]).kind == CST_R_EXPR && this.litEq(cv.items[i + 5], ")" as usize)) {
            // `name: callee(arg)` was split into tokens by the permissive graph-query rule: rebuild the call.
            let callNode = newNode(NodeKind.Call, 1, 1);
            this.setNodeSpan(callNode, valId);
            let calleeNode = newNode(NodeKind.Ident, 1, 1);
            this.setNodeSpan(calleeNode, valId);
            calleeNode.namePtr = this.textPtr(valId);
            calleeNode.nameLen = this.textLen(valId);
            callNode.left = calleeNode;
            appendChild(callNode, this.lowerExprCst(cv.items[i + 4]));
            pn.right = callNode;
            appendChild(recNode, pn);
            i += 6;
            continue;
          }
          if (this.node(valId).kind == CST_R_EXPR) {
            pn.right = this.lowerExprCst(valId);
          } else if (this.node(valId).kind == LEX_IDENT) {
            let vn = newNode(NodeKind.Ident, 1, 1);
            this.setNodeSpan(vn, valId);
            vn.namePtr = this.textPtr(valId);
            vn.nameLen = this.textLen(valId);
            pn.right = vn;
          }
          appendChild(recNode, pn);
          i += 3;
          continue;
        }
        i += 1;
      }
      return recNode;
    }

    let gqNode = newNode(NodeKind.Query, 1, 1);
    this.setNodeSpan(gqNode, gqId);
    gqNode.intVal = 1;
    return gqNode;
  }

  lowerFromQueryCst(fqId: i32): AstNode {
    let cv = this.children(fqId);
    let qn = newNode(NodeKind.Query, 1, 1);
    this.setNodeSpan(qn, fqId);
    if (cv.count >= 4) {
      qn.namePtr = this.textPtr(cv.items[1]);
      qn.nameLen = this.textLen(cv.items[1]);
      qn.left = this.lowerExprCst(cv.items[3]);
    }
    for (let i = 4; i < cv.count; i++) {
      let cid = cv.items[i];
      if (this.node(cid).kind == CST_R_FROM_CLAUSE) {
        let fv = this.children(cid);
        if (fv.count == 0) continue;
        let kw = fv.items[0];
        if (this.tokIs(kw, TOK_KW_WHERE) && fv.count >= 2) {
          let cl = newNode(NodeKind.Prop, 1, 1);
          cl.op = 1;
          cl.left = this.lowerExprCst(fv.items[1]);
          appendChild(qn, cl);
        } else if (this.tokIs(kw, TOK_KW_LET) && fv.count >= 4) {
          let cn = newNode(NodeKind.Prop, 1, 1);
          cn.op = 7;
          cn.namePtr = this.textPtr(fv.items[1]);
          cn.nameLen = this.textLen(fv.items[1]);
          cn.left = this.lowerExprCst(fv.items[3]);
          appendChild(qn, cn);
        } else if (this.tokIs(kw, TOK_KW_FROM) && fv.count >= 4) {
          let cn = newNode(NodeKind.Prop, 1, 1);
          cn.op = 6;
          cn.namePtr = this.textPtr(fv.items[1]);
          cn.nameLen = this.textLen(fv.items[1]);
          cn.left = this.lowerExprCst(fv.items[3]);
          appendChild(qn, cn);
        } else if (this.tokIs(kw, TOK_KW_JOIN) && fv.count >= 6) {
          let cn = newNode(NodeKind.Prop, 1, 1);
          cn.op = 2;
          cn.namePtr = this.textPtr(fv.items[1]);
          cn.nameLen = this.textLen(fv.items[1]);
          cn.left = this.lowerExprCst(fv.items[3]);
          cn.right = this.lowerExprCst(fv.items[5]);
          appendChild(qn, cn);
        } else if (this.tokIs(kw, TOK_KW_JOIN) && fv.count == 2) {
          let je = this.lowerExprCst(fv.items[1]);
          if (je != null && je.kind == NodeKind.Binary && je.op == TK_IN) {
            let jl = je.left;
            if (jl != null && jl.kind == NodeKind.Ident) {
              let cn = newNode(NodeKind.Prop, 1, 1);
              cn.op = 2;
              cn.namePtr = jl.namePtr;
              cn.nameLen = jl.nameLen;
              cn.left = je.right;
              if (i + 1 < cv.count && this.node(cv.items[i + 1]).kind == CST_R_FROM_CLAUSE) {
                let nv = this.children(cv.items[i + 1]);
                if (nv.count >= 2 && (this.litEq(nv.items[0], "on" as usize) || this.litEq(nv.items[0], "على" as usize))) {
                  cn.right = this.lowerExprCst(nv.items[1]);
                  i += 1;
                }
              }
              appendChild(qn, cn);
            }
          }
        } else if ((this.litEq(kw, "optional" as usize) || this.litEq(kw, "اختياري" as usize)) && fv.count >= 7 && this.tokIs(fv.items[1], TOK_KW_JOIN)) {
          let cn = newNode(NodeKind.Prop, 1, 1);
          cn.op = 8;
          cn.namePtr = this.textPtr(fv.items[2]);
          cn.nameLen = this.textLen(fv.items[2]);
          cn.left = this.lowerExprCst(fv.items[4]);
          cn.right = this.lowerExprCst(fv.items[6]);
          appendChild(qn, cn);
        } else if ((this.litEq(kw, "order" as usize) || this.litEq(kw, "رتب" as usize)) && fv.count >= 3) {
          let cn = newNode(NodeKind.Prop, 1, 1);
          cn.op = 4;
          cn.left = this.lowerExprCst(fv.items[2]);
          if (fv.count >= 4 && (this.litEq(fv.items[3], "desc" as usize) || this.litEq(fv.items[3], "descending" as usize) || this.litEq(fv.items[3], "تنازلي" as usize))) cn.intVal = 1;
          appendChild(qn, cn);
        } else if ((this.litEq(kw, "group" as usize) || this.litEq(kw, "جمع" as usize) || this.litEq(kw, "جمّع" as usize)) && fv.count >= 3) {
          let cn = newNode(NodeKind.Prop, 1, 1);
          cn.op = 3;
          cn.left = this.lowerExprCst(fv.items[2]);
          if (fv.count >= 5 && this.tokIs(fv.items[3], TOK_KW_INTO)) {
            cn.namePtr = this.textPtr(fv.items[4]);
            cn.nameLen = this.textLen(fv.items[4]);
          }
          appendChild(qn, cn);
        } else if ((this.litEq(kw, "having" as usize) || this.litEq(kw, "بشرط" as usize)) && fv.count >= 2) {
          let cl = newNode(NodeKind.Prop, 1, 1);
          cl.op = 9;
          cl.left = this.lowerExprCst(fv.items[1]);
          appendChild(qn, cl);
        } else if ((this.litEq(kw, "offset" as usize) || this.litEq(kw, "تخطى" as usize)) && fv.count >= 2) {
          let cl = newNode(NodeKind.Prop, 1, 1);
          cl.op = 10;
          cl.left = this.lowerExprCst(fv.items[1]);
          appendChild(qn, cl);
        } else if ((this.litEq(kw, "limit" as usize) || this.litEq(kw, "حد" as usize)) && fv.count >= 2) {
          let cl = newNode(NodeKind.Prop, 1, 1);
          cl.op = 5;
          cl.left = this.lowerExprCst(fv.items[1]);
          appendChild(qn, cl);
        } else if (this.tokIs(kw, TOK_KW_SELECT) && fv.count >= 2) {
          if (fv.count >= 3 && this.tokIs(fv.items[1], TOK_KW_DISTINCT)) {
            qn.intVal = 2;
            qn.right = this.lowerExprCst(fv.items[2]);
          } else {
            qn.right = this.lowerExprCst(fv.items[1]);
          }
        }
      }
    }
    return qn;
  }

  @alloc(ManualScratch)
  lowerMsxElemCst(msxId: i32): AstNode {
    let cv = this.children(msxId);
    let isFrag = cv.count > 0 && this.litEq(cv.items[0], "<>" as usize);

    let propTail: MsxPropRev? = null;
    let propCount = 0;

    let childTail: MsxChildRev? = null;
    let childCount = 0;

    for (let i = 0; i < cv.count; i++) {
      let cid = cv.items[i];
      let ck = this.node(cid).kind;
      if (ck == CST_R_MSX_ATTR) {
        let av = this.children(cid);
        if (av.count >= 1 && propCount < 128) {
          let valExpr: AstNode? = null;
          if (av.count >= 3 && this.node(av.items[2]).kind == LEX_STR) {
            let lenOut = scratchAlloc(4) as i32*;
            let sn = newNode(NodeKind.Str, 1, 1);
            sn.namePtr = this.unquote(av.items[2], lenOut);
            sn.nameLen = lenOut[0];
            valExpr = sn;
          } else if (av.count >= 4 && this.node(av.items[3]).kind == CST_R_EXPR) {
            valExpr = this.lowerExprCst(av.items[3]);
          } else {
            let sn = newNode(NodeKind.Str, 1, 1);
            sn.namePtr = "true" as usize;
            sn.nameLen = 4;
            valExpr = sn;
          }
          propTail = MsxPropRev {
            keyPtr: this.textPtr(av.items[0]),
            keyLen: this.textLen(av.items[0]),
            val: valExpr,
            prev: propTail,
          };
          propCount += 1;
        }
      } else if (ck == CST_R_MSX_CHILD) {
        let chv = this.children(cid);
        let cNode: AstNode? = null;
        if (chv.count == 1 && this.node(chv.items[0]).kind == CST_R_MSX_ELEM) {
          cNode = this.lowerMsxElemCst(chv.items[0]);
        } else if (chv.count >= 3 && this.node(chv.items[1]).kind == CST_R_EXPR) {
          cNode = this.lowerExprCst(chv.items[1]);
        } else if (chv.count == 1 && this.node(chv.items[0]).kind == LEX_STR) {
          let lenOut = scratchAlloc(4) as i32*;
          let sn = newNode(NodeKind.Str, 1, 1);
          sn.namePtr = this.unquote(chv.items[0], lenOut);
          sn.nameLen = lenOut[0];
          cNode = makeMsxCall3("msxText" as usize, 7, sn, null, null, 1);
        }
        if (cNode != null && childCount < 256) {
          childTail = MsxChildRev { node: cNode, prev: childTail };
          childCount += 1;
        }
      }
    }

    let childrenList = newNode(NodeKind.Int, 1, 1);
    let cc = childTail;
    while (cc != null) {
      childrenList = makeMsxCall3("msxChild" as usize, 8, cc.node, childrenList, null, 2);
      cc = cc.prev;
    }

    if (isFrag) {
      let fragCall = makeMsxCall3("msxFragment" as usize, 11, childrenList, null, null, 1);
      this.setNodeSpan(fragCall, msxId);
      return fragCall;
    }

    let propsList = newNode(NodeKind.Int, 1, 1);
    let pc = propTail;
    while (pc != null) {
      let ks = newNode(NodeKind.Str, 1, 1);
      ks.namePtr = pc.keyPtr;
      ks.nameLen = pc.keyLen;
      propsList = makeMsxCall3("msxProp" as usize, 7, ks, pc.val, propsList, 3);
      pc = pc.prev;
    }

    let tagPtr: usize = 0;
    let tagLen = 0;
    if (cv.count >= 2) {
      tagPtr = this.textPtr(cv.items[1]);
      tagLen = this.textLen(cv.items[1]);
    }
    let firstCh = ((tagPtr as u8*)[0] as i32) if (tagPtr != 0 && tagLen > 0) else 0;
    if (firstCh >= 'A' && firstCh <= 'Z') {
      let callNode = makeMsxCall3(tagPtr, tagLen, propsList, childrenList, null, 2);
      this.setNodeSpan(callNode, msxId);
      return callNode;
    }
    let tagNode = newNode(NodeKind.Str, 1, 1);
    tagNode.namePtr = tagPtr;
    tagNode.nameLen = tagLen;
    let callNode = makeMsxCall3("msx" as usize, 3, tagNode, propsList, childrenList, 3);
    this.setNodeSpan(callNode, msxId);
    return callNode;
  }
}
