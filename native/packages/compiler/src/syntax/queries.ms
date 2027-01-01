// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct CstNode-tree to AstNode lowering (zero token-stream re-parsing).
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { AstNode, NodeKind, appendChild, newNode } from "../ir/ast";
import { TK_IN } from "../parse/tokens";
import { LEX_IDENT, LEX_STR } from "../parse/lexer";
import {
  CST_F_EXPR,
  CST_F_FILTER,
  CST_F_NAME,
  CST_F_TAG,
  CST_F_VALUE,
  CST_R_ARRAY_ELEM,
  CST_R_COMP_CLAUSE,
  CST_R_EXPR,
  CST_R_MATRIX_ROW,
  CST_R_MSX_ATTR,
  CST_R_MSX_CHILD,
  CST_R_MSX_ELEM,
  CST_R_QNAME,
  CST_R_RECORD_ITEM,
  CST_R_TYPE_ARG,
  CST_R_TYPE_PRIMARY,
  CST_R_TYPE_REF,
  TOK_KW_FOR,
  TOK_KW_IF,
  TOK_OP_DOTDOTDOT,
  TOK_OP_LTGT,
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
    idn.endSpan = unitStr.endSpan;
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
      let scMark = scratchMark();
      unsafe { let rhsBox = scratchAlloc(sizeof(ExprBox)) as ExprBox;
      rhsBox.node = null;
      detachedId = splitTrailingSpacedQty(rn, rhsBox);
      if (detachedId != null) expr.right = rhsBox.node; }
      scratchReset(scMark);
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
    // [ expr, ("for", ident, "in", bin_expr)+, ("if", bin_expr)? ]
    let bodyExprId = this.childByField(compId, CST_F_EXPR);
    let exprNode: AstNode? = this.lowerExprCst(bodyExprId) if bodyExprId >= 0 else null;
    let scMark = scratchMark();
    unsafe { let varIds = scratchAlloc(64 * 4) as i32*;
    let iterIds = scratchAlloc(64 * 4) as i32*;
    let clauseCount = 0;
    let filterId = this.childByField(compId, CST_F_FILTER);
    let i = 0;
    while (i < cv.count) {
      if (this.tokIs(cv.items[i], TOK_KW_FOR) && i + 3 < cv.count) {
        if (clauseCount < 64) {
          varIds[clauseCount] = cv.items[i + 1];
          iterIds[clauseCount] = cv.items[i + 3];
          clauseCount += 1;
        }
        i += 4;
      } else if (this.tokIs(cv.items[i], TOK_KW_IF) && i + 1 < cv.count) {
        if (filterId < 0) filterId = cv.items[i + 1];
        i += 2;
      } else {
        i += 1;
      }
    }
    if (clauseCount == 0) {
      scratchReset(scMark);
      let cn = newNode(NodeKind.Comp, 1, 1);
      this.setNodeSpan(cn, compId);
      cn.left = exprNode;
      return cn;
    }
    let curBody: AstNode? = exprNode;
    let filterExpr: AstNode? = this.lowerExprCst(filterId) if filterId >= 0 else null;
    let ci = clauseCount - 1;
    while (ci >= 0) {
      let cn = newNode(NodeKind.Comp, 1, 1);
      this.setNodeSpan(cn, compId);
      cn.left = curBody;
      cn.namePtr = this.textPtr(varIds[ci]);
      cn.nameLen = this.textLen(varIds[ci]);
      cn.right = this.lowerExprCst(iterIds[ci]);
      if (ci == clauseCount - 1 && filterExpr != null) {
        cn.extra = filterExpr;
      }
      curBody = cn;
      ci -= 1;
    }
    scratchReset(scMark);
    if (curBody != null) return curBody; }
    return newNode(NodeKind.Comp, 1, 1);
  }

  lowerArrayLitCst(arrId: i32): AstNode {
    let cv = this.children(arrId);
    // Check for comprehension `[ expr for x in xs ]`
    for (let i = 0; i < cv.count; i++) {
      unsafe { if (this.node(cv.items[i]).kind == CST_R_COMP_CLAUSE) {
        return this.lowerCompClauseCst(cv.items[i]);
      } }
    }
    let hasSemi = false;
    let rowCount = 0;
    for (let i = 0; i < cv.count; i++) {
      unsafe {
        let cid = cv.items[i];
        if (this.litEq(cid, ";" as usize)) hasSemi = true;
        else if (this.node(cid).kind == CST_R_MATRIX_ROW) rowCount += 1;
      }
    }
    if (hasSemi || rowCount > 1) {
      let matNode = newNode(NodeKind.MatrixLit, 1, 1);
      this.setNodeSpan(matNode, arrId);
      let firstCols = 0;
      let actualRows = 0;
      for (let i = 0; i < cv.count; i++) {
        unsafe {
          let cid = cv.items[i];
          if (this.node(cid).kind == CST_R_MATRIX_ROW) {
            let rowNode = newNode(NodeKind.ArrayLit, 1, 1);
            this.setNodeSpan(rowNode, cid);
            let rv = this.children(cid);
            let colCount = 0;
            for (let j = 0; j < rv.count; j++) {
              let eid = rv.items[j];
              if (this.node(eid).kind == CST_R_ARRAY_ELEM) {
                let ev = this.children(eid);
                let valId = this.childByField(eid, CST_F_VALUE);
                if (ev.count == 2 && this.tokIs(ev.items[0], TOK_OP_DOTDOTDOT) && valId >= 0) {
                  let sp = newNode(NodeKind.Spread, 1, 1);
                  this.setNodeSpan(sp, eid);
                  sp.left = this.lowerExprCst(valId);
                  appendChild(rowNode, sp);
                  colCount += 1;
                } else if (valId >= 0) {
                  appendChild(rowNode, this.lowerExprCst(valId));
                  colCount += 1;
                }
              }
            }
            if (actualRows == 0) firstCols = colCount;
            rowNode.intVal = colCount;
            appendChild(matNode, rowNode);
            actualRows += 1;
          }
        }
      }
      matNode.intVal = actualRows;
      matNode.op = firstCols;
      return matNode;
    }
    let arrNode = newNode(NodeKind.ArrayLit, 1, 1);
    this.setNodeSpan(arrNode, arrId);
    for (let i = 0; i < cv.count; i++) {
      unsafe { let cid = cv.items[i];
      if (this.node(cid).kind == CST_R_MATRIX_ROW) {
        let rv = this.children(cid);
        for (let j = 0; j < rv.count; j++) {
          let eid = rv.items[j];
          if (this.node(eid).kind == CST_R_ARRAY_ELEM) {
            let ev = this.children(eid);
            let valId = this.childByField(eid, CST_F_VALUE);
            if (ev.count == 2 && this.tokIs(ev.items[0], TOK_OP_DOTDOTDOT) && valId >= 0) {
              let sp = newNode(NodeKind.Spread, 1, 1);
              this.setNodeSpan(sp, eid);
              sp.left = this.lowerExprCst(valId);
              appendChild(arrNode, sp);
            } else if (valId >= 0) {
              appendChild(arrNode, this.lowerExprCst(valId));
            }
          }
        }
      } else if (this.node(cid).kind == CST_R_ARRAY_ELEM) {
        let ev = this.children(cid);
        let valId = this.childByField(cid, CST_F_VALUE);
        if (ev.count == 2 && this.tokIs(ev.items[0], TOK_OP_DOTDOTDOT) && valId >= 0) {
          let sp = newNode(NodeKind.Spread, 1, 1);
          this.setNodeSpan(sp, cid);
          sp.left = this.lowerExprCst(valId);
          appendChild(arrNode, sp);
        } else if (valId >= 0) {
          appendChild(arrNode, this.lowerExprCst(valId));
        }
      } }
    }
    return arrNode;
  }

  lowerRecordLitCst(recId: i32): AstNode {
    let cv = this.children(recId);
    let rec = newNode(NodeKind.RecordLit, 1, 1);
    this.setNodeSpan(rec, recId);
    let i = 0;
    unsafe { if (i < cv.count && (this.node(cv.items[i]).kind == CST_R_TYPE_REF || this.node(cv.items[i]).kind == CST_R_TYPE_PRIMARY)) {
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
    } }
    while (i < cv.count) {
      unsafe { let cid = cv.items[i];
      if (this.node(cid).kind == CST_R_RECORD_ITEM) {
        let iv = this.children(cid);
        let kId = this.childByField(cid, CST_F_NAME);
        let vId = this.childByField(cid, CST_F_VALUE);
        if (iv.count >= 2 && this.tokIs(iv.items[0], TOK_OP_DOTDOTDOT) && vId >= 0) {
          let sp = newNode(NodeKind.Spread, 1, 1);
          this.setNodeSpan(sp, cid);
          sp.left = this.lowerExprCst(vId);
          appendChild(rec, sp);
        } else if (kId >= 0 && vId >= 0) {
          let pn = newNode(NodeKind.Prop, 1, 1);
          this.setNodeSpan(pn, cid);
          if (this.node(kId).kind == LEX_STR) {
            let lenOut = (this.lcBuf + 20) as i32*;
            pn.namePtr = this.unquote(kId, lenOut);
            pn.nameLen = lenOut[0];
          } else {
            pn.namePtr = this.textPtr(kId);
            pn.nameLen = this.textLen(kId);
          }
          pn.right = this.lowerExprCst(vId);
          appendChild(rec, pn);
        } else if (kId >= 0) {
          let pn = newNode(NodeKind.Prop, 1, 1);
          this.setNodeSpan(pn, cid);
          pn.namePtr = this.textPtr(kId);
          pn.nameLen = this.textLen(kId);
          let valId = newNode(NodeKind.Ident, 1, 1);
          this.setNodeSpan(valId, kId);
          valId.namePtr = pn.namePtr;
          valId.nameLen = pn.nameLen;
          pn.right = valId;
          appendChild(rec, pn);
        }
      } }
      i += 1;
    }
    return rec;
  }


  lowerMsxElemCst(msxId: i32): AstNode {
    let cv = this.children(msxId);
    unsafe { let isFrag = cv.count > 0 && this.tokIs(cv.items[0], TOK_OP_LTGT);

    let propTail: MsxPropRev? = null;
    let propCount = 0;

    let childTail: MsxChildRev? = null;
    let childCount = 0;
    let textStart = -1;
    let textEnd = -1;

    for (let i = 0; i < cv.count; i++) {
      let cid = cv.items[i];
      let ck = this.node(cid).kind;
      if (ck == CST_R_MSX_ATTR) {
        let av = this.children(cid);
        if (
          av.count >= 4 &&
          this.tokIs(av.items[1], TOK_OP_DOTDOTDOT) &&
          this.node(av.items[2]).kind == CST_R_EXPR &&
          propCount < 128
        ) {
          propTail = MsxPropRev {
            keyPtr: "..." as usize,
            keyLen: 3,
            val: this.lowerExprCst(av.items[2]),
            prev: propTail,
          };
          propCount += 1;
        } else if (av.count >= 1 && propCount < 128) {
          let valExpr: AstNode? = null;
          if (av.count >= 3 && this.node(av.items[2]).kind == LEX_STR) {
            let lenOut = (this.lcBuf + 20) as i32*;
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
        if (chv.count == 1 && this.node(chv.items[0]).kind == LEX_IDENT) {
          if (textStart < 0) textStart = this.nodeStart(chv.items[0]);
          textEnd = this.nodeEnd(chv.items[0]);
        } else {
          if (textStart >= 0 && textEnd >= textStart && childCount < 256) {
            let sn = newNode(NodeKind.Str, 1, 1);
            sn.namePtr = this.srcPtr + (textStart as usize);
            sn.nameLen = textEnd - textStart;
            let tn = makeMsxCall3("msxText" as usize, 7, sn, null, null, 1);
            childTail = MsxChildRev { node: tn, prev: childTail };
            childCount += 1;
            textStart = -1;
            textEnd = -1;
          }
          let cNode: AstNode? = null;
          if (chv.count == 1 && this.node(chv.items[0]).kind == CST_R_MSX_ELEM) {
            cNode = this.lowerMsxElemCst(chv.items[0]);
          } else if (chv.count >= 3 && this.node(chv.items[1]).kind == CST_R_EXPR) {
            cNode = this.lowerExprCst(chv.items[1]);
          } else if (chv.count == 1 && this.node(chv.items[0]).kind == LEX_STR) {
            let lenOut = (this.lcBuf + 20) as i32*;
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
    }
    if (textStart >= 0 && textEnd >= textStart && childCount < 256) {
      let sn = newNode(NodeKind.Str, 1, 1);
      sn.namePtr = this.srcPtr + (textStart as usize);
      sn.nameLen = textEnd - textStart;
      let tn = makeMsxCall3("msxText" as usize, 7, sn, null, null, 1);
      childTail = MsxChildRev { node: tn, prev: childTail };
      childCount += 1;
    }

    let childrenList = newNode(NodeKind.Null, 1, 1);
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

    let propsList = newNode(NodeKind.Null, 1, 1);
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
    let tagId = this.childByField(msxId, CST_F_TAG);
    if (tagId >= 0) {
      tagPtr = this.textPtr(tagId);
      tagLen = this.textLen(tagId);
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
    return callNode; }
  }
}
