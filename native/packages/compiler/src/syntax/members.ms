// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct CstNode-tree to AstNode lowering (zero token-stream re-parsing).
import { alloc } from "@modelscript/std/mem/arena";
import { AstNode, NodeKind, appendChild, newNode } from "../ir/ast";
import { TK_EQ } from "../parse/tokens";
import { LEX_IDENT, LEX_INT, LEX_STR } from "../parse/lexer";
import {
  CST_F_KW,
  CST_F_NAME,
  CST_F_NAMES,
  CST_F_TYPE,
  CST_F_VALUE,
  CST_R_ANNOTATED_PROP_DECL,
  CST_R_ANNOTATION,
  CST_R_BLOCK_DECL,
  CST_R_EXPR,
  CST_R_FN_DECL,
  CST_R_FN_TYPE,
  CST_R_FOR_STMT,
  CST_R_IF_STMT,
  CST_R_LET_STMT,
  CST_R_METHOD_DECL,
  CST_R_PROP_DECL,
  CST_R_PROP_TYPED_INIT,
  CST_R_QNAME,
  CST_R_RECORD_ITEM,
  CST_R_RECORD_LIT,
  CST_R_RECORD_MEMBER,
  CST_R_SYMBOLIC_BLOCK,
  CST_R_TUPLE_TYPE,
  CST_R_TYPE_ARG,
  CST_R_TYPE_LIST,
  CST_R_TYPE_PRIMARY,
  CST_R_TYPE_REF,
  CST_R_WHEN_STMT,
  TOK_OP_STARSTAR,
} from "../../gen/cst-kinds";

import { CstLoweringContext } from "./helpers";
import {} from "./types";
import {} from "./queries";
import {} from "./exprs";
import {} from "./stmts";
import {} from "./lower";

export extend CstLoweringContext {
  recordLitUsesEq(recId: i32): bool {
    let cv = this.children(recId);
    let hasEq = false;
    for (let i = 0; i < cv.count; i++) {
      unsafe { let cid = cv.items[i];
      if (this.node(cid).kind == CST_R_RECORD_ITEM) {
        let iv = this.children(cid);
        if (iv.count >= 3 && this.litEq(iv.items[1], "=" as usize)) {
          hasEq = true;
        } else {
          return false;
        }
      } }
    }
    return hasEq;
  }

  lowerPropOrSymMember(memId: i32): AstNode? {
    let k = this.node(memId).kind;
    if (k == CST_R_BLOCK_DECL) {
      let kwId = this.childByField(memId, CST_F_KW);
      if (kwId < 0 || !this.litEq(kwId, "block" as usize)) return null;
      let pNode = newNode(NodeKind.Prop, 1, 1);
      this.setNodeSpan(pNode, memId);
      pNode.op = 9;
      let namesId = this.childByField(memId, CST_F_NAMES);
      if (namesId >= 0) {
        let iv = this.children(namesId);
        for (let ii = 0; ii < iv.count; ii++) {
          unsafe { if (this.node(iv.items[ii]).kind == LEX_IDENT) {
            let idP = newNode(NodeKind.Ident, 1, 1);
            this.setNodeSpan(idP, iv.items[ii]);
            idP.namePtr = this.textPtr(iv.items[ii]);
            idP.nameLen = this.textLen(iv.items[ii]);
            appendChild(pNode, idP);
          } }
        }
      }
      return pNode;
    }
    if (k == CST_R_SYMBOLIC_BLOCK) {
      let sv = this.children(memId);
      let i = 0;
      let annList: AstNode? = null;
      unsafe { while (i < sv.count && this.node(sv.items[i]).kind == CST_R_ANNOTATION) {
        let ap = this.lowerAnnotationCst(sv.items[i]);
        if (ap != null) {
          ap.next = annList;
          annList = ap;
        }
        i += 1;
      } }
      let nameId = this.childByField(memId, CST_F_NAME);
      if (nameId < 0) return null;
      let blk = newNode(NodeKind.SymBlock, 1, 1);
      this.setNodeSpan(blk, memId);
      blk.namePtr = this.textPtr(nameId);
      blk.nameLen = this.textLen(nameId);
      if (annList != null) blk.extra = annList;
      while (i < sv.count) {
        unsafe { let cid = sv.items[i];
        let ck = this.node(cid).kind;
        if (ck == CST_R_IF_STMT) {
          appendChild(blk, this.lowerIfStmtCst(cid));
        } else if (ck == CST_R_FOR_STMT || ck == CST_R_WHEN_STMT || ck == CST_R_LET_STMT) {
          appendChild(blk, this.lowerStmtCst(cid));
        } else if (ck == CST_R_EXPR) {
          appendChild(blk, this.lowerExprCst(cid));
        } }
        i += 1;
      }
      return blk;
    }
    if (k == CST_R_FN_DECL || k == CST_R_METHOD_DECL) {
      let savedAnn = this.annPtr;
      let savedExtPtr = this.extPtr;
      let savedExtLen = this.extLen;
      this.annPtr = null;
      this.extPtr = 0;
      this.extLen = 0;
      let fnNode = this.lowerFnDeclCst(memId);
      this.annPtr = savedAnn;
      this.extPtr = savedExtPtr;
      this.extLen = savedExtLen;
      return fnNode;
    }
    if (k == CST_R_ANNOTATED_PROP_DECL || k == CST_R_PROP_DECL) {
      let pv = this.children(memId);
      let i = 0;
      let annList: AstNode? = null;
      let isUnitProp = false;
      unsafe { while (i < pv.count && this.node(pv.items[i]).kind == CST_R_ANNOTATION) {
        let an = this.lowerAnnotationCst(pv.items[i]);
        if (an != null) {
          let nameBytes = (an.namePtr as u8*);
          if (an.nameLen == 4 && nameBytes[0] == 117 && nameBytes[1] == 110 && nameBytes[2] == 105 && nameBytes[3] == 116) {
            isUnitProp = true;
          }
          an.next = annList;
          annList = an;
        }
        i += 1;
      } }
      let nameId = this.childByField(memId, CST_F_NAME);
      if (nameId < 0) return null;
      let pr = newNode(NodeKind.Prop, 1, 1);
      this.setNodeSpan(pr, memId);
      if (this.node(nameId).kind == LEX_STR) {
        unsafe { let lenOut = (this.lcBuf + 20) as i32*;
        pr.namePtr = this.unquote(nameId, lenOut);
        pr.nameLen = lenOut[0]; }
      } else {
        pr.namePtr = this.textPtr(nameId);
        pr.nameLen = this.textLen(nameId);
      }
      if (annList != null) pr.extra = annList;
      if (isUnitProp) pr.intVal = 1;
      unsafe { while (i < pv.count && pv.items[i] != nameId) i += 1; }
      i += 1;
      while (i < pv.count) {
        unsafe { let cid = pv.items[i];
        let ck = this.node(cid).kind;
        if (ck == CST_R_PROP_TYPED_INIT) {
          let tid = this.childByField(cid, CST_F_TYPE);
          if (tid >= 0) pr.typeNode = this.lowerTypeRefCst(tid);
          let vid = this.childByField(cid, CST_F_VALUE);
          if (vid >= 0) {
            if (this.node(vid).kind == CST_R_RECORD_LIT) pr.right = this.lowerRecordLitCst(vid);
            else pr.right = this.lowerExprCst(vid);
          }
        } else if (ck == CST_R_TYPE_REF) {
          pr.typeNode = this.lowerTypeRefCst(cid);
        } else if (ck == CST_R_FN_TYPE) {
          let fn2 = newNode(NodeKind.TypeNamed, 1, 1);
          this.setNodeSpan(fn2, cid);
          fn2.namePtr = "Fn" as usize;
          fn2.nameLen = 2;
          let fv = this.children(cid);
          for (let fi = 0; fi < fv.count; fi++) {
            let fk2 = this.node(fv.items[fi]).kind;
            if (fk2 == CST_R_TYPE_LIST) {
              let lv = this.children(fv.items[fi]);
              for (let lj = 0; lj < lv.count; lj++) {
                if (this.node(lv.items[lj]).kind == CST_R_TYPE_REF) appendChild(fn2, this.lowerTypeRefCst(lv.items[lj]));
              }
            } else if (fk2 == CST_R_TYPE_REF) {
              fn2.right = this.lowerTypeRefCst(fv.items[fi]);
            }
          }
          pr.typeNode = fn2;
        } else if (ck == CST_R_TUPLE_TYPE) {
          let tn = newNode(NodeKind.TypeNamed, 1, 1);
          this.setNodeSpan(tn, cid);
          tn.namePtr = "Tuple" as usize;
          tn.nameLen = 5;
          let tv = this.children(cid);
          for (let ti = 0; ti < tv.count; ti++) {
            let tk2 = this.node(tv.items[ti]).kind;
            if (tk2 == CST_R_TYPE_REF) appendChild(tn, this.lowerTypeRefCst(tv.items[ti]));
            else if (tk2 == CST_R_TYPE_LIST) {
              let lv = this.children(tv.items[ti]);
              for (let lj = 0; lj < lv.count; lj++) {
                if (this.node(lv.items[lj]).kind == CST_R_TYPE_REF) appendChild(tn, this.lowerTypeRefCst(lv.items[lj]));
              }
            }
          }
          pr.typeNode = tn;
        } else if (ck == CST_R_TYPE_PRIMARY) {
          let baseTy = this.lowerTypeRefCst(cid);
          if (i + 1 < pv.count && this.litEq(pv.items[i + 1], "*" as usize)) {
            let pn = newNode(NodeKind.TypeNamed, 1, 1);
            this.setNodeSpan(pn, memId);
            pn.namePtr = "ptr" as usize;
            pn.nameLen = 3;
            appendChild(pn, baseTy);
            pr.typeNode = pn;
            i += 1;
          } else if (i + 1 < pv.count && this.tokIs(pv.items[i + 1], TOK_OP_STARSTAR)) {
            let innerPtr = newNode(NodeKind.TypeNamed, 1, 1);
            this.setNodeSpan(innerPtr, memId);
            innerPtr.namePtr = "ptr" as usize;
            innerPtr.nameLen = 3;
            appendChild(innerPtr, baseTy);
            let outerPtr = newNode(NodeKind.TypeNamed, 1, 1);
            this.setNodeSpan(outerPtr, memId);
            outerPtr.namePtr = "ptr" as usize;
            outerPtr.nameLen = 3;
            appendChild(outerPtr, innerPtr);
            pr.typeNode = outerPtr;
            i += 1;
          } else if (i + 1 < pv.count && this.litEq(pv.items[i + 1], "?" as usize)) {
            let on = newNode(NodeKind.TypeNamed, 1, 1);
            this.setNodeSpan(on, memId);
            on.namePtr = "opt" as usize;
            on.nameLen = 3;
            appendChild(on, baseTy);
            pr.typeNode = on;
            i += 1;
          } else if (i + 2 < pv.count && this.litEq(pv.items[i + 1], "[" as usize) && this.litEq(pv.items[i + 2], "]" as usize)) {
            let sn = newNode(NodeKind.TypeNamed, 1, 1);
            this.setNodeSpan(sn, memId);
            sn.namePtr = "Slice" as usize;
            sn.nameLen = 5;
            appendChild(sn, baseTy);
            pr.typeNode = sn;
            i += 2;
          } else if (i + 3 < pv.count && this.litEq(pv.items[i + 1], "[" as usize) && this.litEq(pv.items[i + 3], "]" as usize)) {
            let an = newNode(NodeKind.TypeNamed, 1, 1);
            this.setNodeSpan(an, memId);
            an.namePtr = "__array" as usize;
            an.nameLen = 7;
            appendChild(an, baseTy);
            let lenTok = pv.items[i + 2];
            if (this.node(lenTok).kind == LEX_INT) {
              let ln = newNode(NodeKind.Int, 1, 1);
              this.setNodeSpan(ln, lenTok);
              let v64 = this.parseInt64(lenTok);
              ln.intVal = v64 as i32;
              ln.intVal64 = v64;
              ln.namePtr = this.textPtr(lenTok);
              ln.nameLen = this.textLen(lenTok);
              an.right = ln;
            } else {
              let ln = newNode(NodeKind.Ident, 1, 1);
              this.setNodeSpan(ln, lenTok);
              ln.namePtr = this.textPtr(lenTok);
              ln.nameLen = this.textLen(lenTok);
              an.right = ln;
            }
            pr.typeNode = an;
            i += 3;
          } else {
            pr.typeNode = baseTy;
          }
        } else if (
          pr.typeNode == null &&
          (ck == LEX_IDENT || ck == CST_R_QNAME) &&
          i + 1 < pv.count &&
          this.litEq(pv.items[i + 1], "<" as usize)
        ) {
          let gn = newNode(NodeKind.TypeNamed, 1, 1);
          this.setNodeSpan(gn, cid);
          if (ck == CST_R_QNAME) {
            let qv = this.children(cid);
            if (qv.count >= 3) {
              gn.extPtr = this.textPtr(qv.items[0]);
              gn.extLen = this.textLen(qv.items[0]);
              gn.namePtr = this.textPtr(qv.items[2]);
              gn.nameLen = this.textLen(qv.items[2]);
            }
          } else {
            gn.namePtr = this.textPtr(cid);
            gn.nameLen = this.textLen(cid);
          }
          i += 2; // skip `<`
          while (i < pv.count && !this.litEq(pv.items[i], ">" as usize)) {
            if (this.node(pv.items[i]).kind == CST_R_TYPE_ARG) {
              appendChild(gn, this.lowerTypeArgCst(pv.items[i]));
            }
            i += 1;
          }
          pr.typeNode = gn;
        } else if (ck == CST_R_RECORD_LIT) {
          if (pr.typeNode == null && this.recordLitUsesEq(cid)) {
            let blk = newNode(NodeKind.SymBlock, 1, 1);
            this.setNodeSpan(blk, memId);
            blk.namePtr = pr.namePtr;
            blk.nameLen = pr.nameLen;
            let rv = this.children(cid);
            for (let ri = 0; ri < rv.count; ri++) {
              let rcid = rv.items[ri];
              if (this.node(rcid).kind == CST_R_RECORD_ITEM) {
                let iv = this.children(rcid);
                if (iv.count >= 3) {
                  let idNode = newNode(NodeKind.Ident, 1, 1);
                  this.setNodeSpan(idNode, iv.items[0]);
                  idNode.namePtr = this.textPtr(iv.items[0]);
                  idNode.nameLen = this.textLen(iv.items[0]);
                  let an = newNode(NodeKind.Assign, 1, 1);
                  this.setNodeSpan(an, rcid);
                  an.op = TK_EQ;
                  an.left = idNode;
                  an.right = this.lowerExprCst(iv.items[2]);
                  appendChild(blk, an);
                }
              }
            }
            return blk;
          }
          pr.right = this.lowerRecordLitCst(cid);
        } else if (ck == CST_R_EXPR) {
          let eNode = this.lowerExprCst(cid);
          pr.right = eNode;
          if (pr.typeNode == null && eNode != null) {
            if (eNode.kind == NodeKind.Ident) {
              let tn = newNode(NodeKind.TypeNamed, eNode.line, eNode.col);
              tn.fileId = eNode.fileId;
              tn.namePtr = eNode.namePtr;
              tn.nameLen = eNode.nameLen;
              pr.typeNode = tn;
            } else if (eNode.kind == NodeKind.Qname) {
              let tn = newNode(NodeKind.TypeNamed, eNode.line, eNode.col);
              tn.fileId = eNode.fileId;
              tn.extPtr = eNode.extPtr;
              tn.extLen = eNode.extLen;
              tn.namePtr = eNode.namePtr;
              tn.nameLen = eNode.nameLen;
              pr.typeNode = tn;
            }
          }
        } }
        i += 1;
      }
      return pr;
    }
    return null;
  }

  lowerRecordBodyInto(bodyId: i32, targetNode: AstNode): void {
    let bv = this.children(bodyId);
    for (let i = 0; i < bv.count; i++) {
      unsafe { let mid = bv.items[i];
      if (this.node(mid).kind == CST_R_RECORD_MEMBER) {
        let mv = this.children(mid);
        if (mv.count > 0) {
          let childAst = this.lowerPropOrSymMember(mv.items[0]);
          if (childAst != null) appendChild(targetNode, childAst);
        }
      } }
    }
  }

  lowerPrefixDeclCst(id: i32): AstNode? {
    let nameId = this.childByField(id, CST_F_NAME);
    let valId = this.childByField(id, CST_F_VALUE);
    if (nameId < 0 || valId < 0) return null;
    let n = newNode(NodeKind.Prefix, 1, 1);
    this.setNodeSpan(n, id);
    n.namePtr = this.textPtr(nameId);
    n.nameLen = this.textLen(nameId);
    unsafe { let lenOut = (this.lcBuf + 20) as i32*;
    n.extPtr = this.unquote(valId, lenOut);
    n.extLen = lenOut[0]; }
    return n;
  }
}
