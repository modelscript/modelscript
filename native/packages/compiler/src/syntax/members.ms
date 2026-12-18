// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct CstNode-tree to AstNode lowering (zero token-stream re-parsing).
import { scratchAlloc } from "@modelscript/std/mem/arena";
import { AstNode, NodeKind, appendChild, newNode } from "../ir/ast";
import { TK_EQ } from "../parse/tokens";
import { LEX_IDENT, LEX_STR } from "../parse/lexer";
import {
  CST_R_ANNOTATED_PROP_DECL,
  CST_R_ANNOTATION,
  CST_R_BLOCK_DECL,
  CST_R_EXPR,
  CST_R_FN_DECL,
  CST_R_FOR_STMT,
  CST_R_IF_STMT,
  CST_R_LET_STMT,
  CST_R_METHOD_DECL,
  CST_R_PROP_DECL,
  CST_R_RECORD_ITEM,
  CST_R_RECORD_LIT,
  CST_R_RECORD_MEMBER,
  CST_R_SYMBOLIC_BLOCK,
  CST_R_TABLE_DECL,
  CST_R_TABLE_ROW,
  CST_R_TYPE_REF,
  CST_R_WHEN_STMT,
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
      let cid = cv.items[i];
      if (this.node(cid).kind == CST_R_RECORD_ITEM) {
        let iv = this.children(cid);
        if (iv.count >= 3 && this.litEq(iv.items[1], "=" as usize)) {
          hasEq = true;
        } else {
          return false;
        }
      }
    }
    return hasEq;
  }

  lowerPropOrSymMember(memId: i32): AstNode? {
    let k = this.node(memId).kind;
    if (k == CST_R_BLOCK_DECL) {
      let bv = this.children(memId);
      if (bv.count == 0 || !this.litEq(bv.items[0], "block" as usize)) return null;
      let pNode = newNode(NodeKind.Prop, 1, 1);
      this.setNodeSpan(pNode, memId);
      pNode.op = 9;
      for (let bi = 0; bi < bv.count; bi++) {
        if (this.node(bv.items[bi]).kind == CST_R_IDENT_LIST) {
          let iv = this.children(bv.items[bi]);
          for (let ii = 0; ii < iv.count; ii++) {
            if (this.node(iv.items[ii]).kind == LEX_IDENT) {
              let idP = newNode(NodeKind.Ident, 1, 1);
              this.setNodeSpan(idP, iv.items[ii]);
              idP.namePtr = this.textPtr(iv.items[ii]);
              idP.nameLen = this.textLen(iv.items[ii]);
              appendChild(pNode, idP);
            }
          }
        }
      }
      return pNode;
    }
    if (k == CST_R_SYMBOLIC_BLOCK) {
      let sv = this.children(memId);
      let i = 0;
      let annList: AstNode? = null;
      while (i < sv.count && this.node(sv.items[i]).kind == CST_R_ANNOTATION) {
        let ap = this.lowerAnnotationCst(sv.items[i]);
        if (ap != null) {
          ap.next = annList;
          annList = ap;
        }
        i += 1;
      }
      if (i >= sv.count) return null;
      let nameId = sv.items[i];
      let blk = newNode(NodeKind.SymBlock, 1, 1);
      this.setNodeSpan(blk, memId);
      blk.namePtr = this.textPtr(nameId);
      blk.nameLen = this.textLen(nameId);
      if (annList != null) blk.extra = annList;
      i += 1; // skip `{`
      while (i < sv.count) {
        let cid = sv.items[i];
        let ck = this.node(cid).kind;
        if (ck == CST_R_IF_STMT) {
          appendChild(blk, this.lowerIfStmtCst(cid));
        } else if (ck == CST_R_FOR_STMT || ck == CST_R_WHEN_STMT || ck == CST_R_LET_STMT) {
          appendChild(blk, this.lowerStmtCst(cid));
        } else if (ck == CST_R_EXPR) {
          appendChild(blk, this.lowerExprCst(cid));
        }
        i += 1;
      }
      return blk;
    }
    if (k == CST_R_TABLE_DECL) {
      let tv = this.children(memId);
      let blk = newNode(NodeKind.SymBlock, 1, 1);
      this.setNodeSpan(blk, memId);
      blk.namePtr = "table" as usize;
      blk.nameLen = 5;
      if (tv.count >= 2) {
        let typeId = newNode(NodeKind.Ident, 1, 1);
        this.setNodeSpan(typeId, tv.items[1]);
        typeId.namePtr = this.textPtr(tv.items[1]);
        typeId.nameLen = this.textLen(tv.items[1]);
        appendChild(blk, typeId);
      }
      for (let ti = 2; ti < tv.count; ti++) {
        let cid = tv.items[ti];
        let ck = this.node(cid).kind;
        if (ck == CST_R_IDENT_LIST) {
          let colsNode = newNode(NodeKind.ArrayLit, 1, 1);
          this.setNodeSpan(colsNode, cid);
          let iv = this.children(cid);
          for (let j = 0; j < iv.count; j++) {
            if (this.node(iv.items[j]).kind == LEX_IDENT) {
              let colId = newNode(NodeKind.Ident, 1, 1);
              this.setNodeSpan(colId, iv.items[j]);
              colId.namePtr = this.textPtr(iv.items[j]);
              colId.nameLen = this.textLen(iv.items[j]);
              appendChild(colsNode, colId);
            }
          }
          appendChild(blk, colsNode);
        } else if (ck == CST_R_TABLE_ROW) {
          let rowNode = newNode(NodeKind.ArrayLit, 1, 1);
          this.setNodeSpan(rowNode, cid);
          let rv = this.children(cid);
          for (let j = 0; j < rv.count; j++) {
            if (this.node(rv.items[j]).kind == CST_R_EXPR) {
              appendChild(rowNode, this.lowerExprCst(rv.items[j]));
            }
          }
          appendChild(blk, rowNode);
        }
      }
      return blk;
    }
    if (k == CST_R_FN_DECL || k == CST_R_METHOD_DECL) {
      return this.lowerFnDeclCst(memId);
    }
    if (k == CST_R_ANNOTATED_PROP_DECL || k == CST_R_PROP_DECL) {
      let pv = this.children(memId);
      let i = 0;
      let annList: AstNode? = null;
      let isUnitProp = false;
      while (i < pv.count && this.node(pv.items[i]).kind == CST_R_ANNOTATION) {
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
      }
      if (i >= pv.count) return null;
      if (i + 1 < pv.count && this.node(pv.items[i + 1]).kind == LEX_IDENT) i += 1;
      let nameId = pv.items[i];
      let pr = newNode(NodeKind.Prop, 1, 1);
      this.setNodeSpan(pr, memId);
      if (this.node(nameId).kind == LEX_STR) {
        let lenOut = scratchAlloc(4) as i32*;
        pr.namePtr = this.unquote(nameId, lenOut);
        pr.nameLen = lenOut[0];
      } else {
        pr.namePtr = this.textPtr(nameId);
        pr.nameLen = this.textLen(nameId);
      }
      if (annList != null) pr.extra = annList;
      if (isUnitProp) pr.intVal = 1;
      i += 1;
      while (i < pv.count) {
        let cid = pv.items[i];
        let ck = this.node(cid).kind;
        if (ck == CST_R_TYPE_REF) {
          pr.typeNode = this.lowerTypeRefCst(cid);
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
          pr.right = this.lowerExprCst(cid);
        }
        i += 1;
      }
      return pr;
    }
    return null;
  }

  lowerRecordBodyInto(bodyId: i32, targetNode: AstNode): void {
    let bv = this.children(bodyId);
    for (let i = 0; i < bv.count; i++) {
      let mid = bv.items[i];
      if (this.node(mid).kind == CST_R_RECORD_MEMBER) {
        let mv = this.children(mid);
        if (mv.count > 0) {
          let childAst = this.lowerPropOrSymMember(mv.items[0]);
          if (childAst != null) appendChild(targetNode, childAst);
        }
      }
    }
  }

  lowerPrefixDeclCst(id: i32): AstNode? {
    let cv = this.children(id);
    // [ ident("prefix"), ident, "=", str_lit, ";"? ]
    if (cv.count < 4) return null;
    let n = newNode(NodeKind.Prefix, 1, 1);
    this.setNodeSpan(n, id);
    n.namePtr = this.textPtr(cv.items[1]);
    n.nameLen = this.textLen(cv.items[1]);
    let lenOut = scratchAlloc(4) as i32*;
    n.extPtr = this.unquote(cv.items[3], lenOut);
    n.extLen = lenOut[0];
    return n;
  }
}
