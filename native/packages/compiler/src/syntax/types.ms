// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct CstNode-tree to AstNode lowering (zero token-stream re-parsing).
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { AstNode, CONTRACT_REQUIRE, DECL_FLAG_INFERRED_PARAMS, DECL_FLAG_VARIADIC, NodeKind, PARAM_FLAG_NOALIAS, PARAM_FLAG_PACK, TYPE_ARG_FLAG_PACK, TYPE_PARAM_FLAG_CONST, TYPE_PARAM_FLAG_PACK, appendChild, newNode } from "../ir/ast";
import { LEX_IDENT, LEX_INT } from "../parse/lexer";
import {
  CST_F_ARGS,
  CST_F_BOUND,
  CST_F_DEFAULT,
  CST_F_ERROR_TYPE,
  CST_F_NAME,
  CST_F_PREDICATE,
  CST_F_TYPE,
  CST_F_VALUE,
  CST_R_ANNOTATION,
  CST_R_ARG_LIST,
  CST_R_CAST_PTR_TYPE,
  CST_R_CAST_TYPE_PRIMARY,
  CST_R_CAST_TYPE_REF,
  CST_R_CAST_UNION_MEMBER,
  CST_R_EXPR,
  CST_R_FN_TYPE,
  CST_R_FN_TYPE_PARAM,
  CST_R_FN_TYPE_PARAMS,
  CST_R_PARAM,
  CST_R_QNAME,
  CST_R_TUPLE_TYPE,
  CST_R_TYPE_ARG,
  CST_R_TYPE_BASE,
  CST_R_TYPE_BOUND,
  CST_R_TYPE_LIST,
  CST_R_TYPE_PARAM,
  CST_R_TYPE_PRIMARY,
  CST_R_TYPE_REF,
  CST_R_UNION_MEMBER,
  CST_R_UNIT_TYPE_EXPR,
  CST_R_WHERE_PRED,
  TOK_KW_CONST,
  TOK_KW_NULL,
  TOK_OP_DOTDOTDOT,
  TOK_OP_STARSTAR,
} from "../../gen/cst-kinds";

import { CstLoweringContext, CstNodeList, glrIncLowerError, setNormalizedTypeName } from "./helpers";
import {} from "./exprs";

export extend CstLoweringContext {
  private isTypeCstKind(k: i32): bool {
    switch (k) {
      case CST_R_TYPE_REF:
      case CST_R_UNION_MEMBER:
      case CST_R_TYPE_PRIMARY:
      case CST_R_CAST_TYPE_REF:
      case CST_R_CAST_UNION_MEMBER:
      case CST_R_CAST_PTR_TYPE:
      case CST_R_CAST_TYPE_PRIMARY:
        return true;
      default:
        return false;
    }
  }

  lowerTypeRefCst(nodeId: i32): AstNode? {
    if (nodeId < 0) return null;
    let cv = this.children(nodeId);
    if (cv.count == 0) return null;
    unsafe { let first = cv.items[0];
    let fk = this.node(first).kind;
    if (
      cv.count == 1 &&
      (fk == CST_R_TYPE_REF ||
        fk == CST_R_TYPE_PRIMARY ||
        fk == CST_R_UNION_MEMBER ||
        fk == CST_R_CAST_PTR_TYPE ||
        fk == CST_R_CAST_TYPE_PRIMARY ||
        fk == CST_R_CAST_UNION_MEMBER)
    ) {
      return this.lowerTypeRefCst(first);
    }
    if (cv.count >= 3 && (fk == CST_R_TYPE_REF || fk == CST_R_UNION_MEMBER || fk == CST_R_CAST_UNION_MEMBER)) {
      let hasNull = false;
      let nonNullHead: AstNode? = null;
      let nonNullTail: AstNode? = null;
      let nonNullCount = 0;
      let memberDepth = 0;
      let curRef = nodeId;
      while (curRef >= 0 && this.node(curRef).kind == CST_R_TYPE_REF) {
        let rcv = this.children(curRef);
        if (rcv.count >= 3 && this.node(rcv.items[0]).kind == CST_R_TYPE_REF) {
          memberDepth += 1;
          curRef = rcv.items[0];
        } else {
          break;
        }
      }
      if (memberDepth > 0) {
        let totalU = memberDepth + 1;
        let scMark = scratchMark();
        let uIds = scratchAlloc((totalU * 4) as usize) as i32*;
        let w = totalU - 1;
        let walk = nodeId;
        while (w > 0 && walk >= 0) {
          let rcv = this.children(walk);
          if (rcv.count >= 3 && this.node(rcv.items[0]).kind == CST_R_TYPE_REF) {
            uIds[w] = rcv.items[2];
            walk = rcv.items[0];
            w -= 1;
          } else {
            break;
          }
        }
        let bcv = this.children(walk);
        uIds[0] = bcv.items[0] if bcv.count > 0 else walk;
        for (let ui = 0; ui < totalU; ui += 1) {
          let ucid = uIds[ui];
          let umv = this.children(ucid);
          if (umv.count > 0 && this.tokIs(umv.items[0], TOK_KW_NULL)) {
            hasNull = true;
          } else {
            let mNode = this.lowerTypeRefCst(ucid);
            if (mNode != null) {
              mNode.next = null;
              if (nonNullTail == null) nonNullHead = mNode;
              else nonNullTail.next = mNode;
              nonNullTail = mNode;
              nonNullCount += 1;
            }
          }
        }
        scratchReset(scMark);
      } else {
        for (let ui = 0; ui < cv.count; ui += 1) {
          let ucid = cv.items[ui];
          let uck = this.node(ucid).kind;
          if (uck == CST_R_UNION_MEMBER || uck == CST_R_CAST_UNION_MEMBER) {
            let umv = this.children(ucid);
            if (umv.count > 0 && this.tokIs(umv.items[0], TOK_KW_NULL)) {
              hasNull = true;
            } else {
              let mNode = this.lowerTypeRefCst(ucid);
              if (mNode != null) {
                mNode.next = null;
                if (nonNullTail == null) nonNullHead = mNode;
                else nonNullTail.next = mNode;
                nonNullTail = mNode;
                nonNullCount += 1;
              }
            }
          }
        }
      }
      if (nonNullCount == 0) {
        let nn = newNode(NodeKind.TypeNamed, 1, 1);
        this.setNodeSpan(nn, nodeId);
        nn.namePtr = "null" as usize;
        nn.nameLen = 4;
        return nn;
      }
      if (nonNullCount == 1) {
        if (hasNull) {
          let on = newNode(NodeKind.TypeNamed, 1, 1);
          this.setNodeSpan(on, nodeId);
          on.namePtr = "opt" as usize;
          on.nameLen = 3;
          appendChild(on, nonNullHead);
          return on;
        }
        return nonNullHead;
      }
      let un = newNode(NodeKind.TypeNamed, 1, 1);
      this.setNodeSpan(un, nodeId);
      un.namePtr = "__union" as usize;
      un.nameLen = 7;
      un.firstChild = nonNullHead;
      if (hasNull) {
        let on = newNode(NodeKind.TypeNamed, 1, 1);
        this.setNodeSpan(on, nodeId);
        on.namePtr = "opt" as usize;
        on.nameLen = 3;
        appendChild(on, un);
        return on;
      }
      return un;
    }
    if (cv.count == 3 && this.litEq(first, "readonly" as usize) && this.isTypeCstKind(this.node(cv.items[1]).kind) && this.litEq(cv.items[2], "*" as usize)) {
      let pn = newNode(NodeKind.TypeNamed, 1, 1);
      this.setNodeSpan(pn, nodeId);
      pn.namePtr = "ro_ptr" as usize;
      pn.nameLen = 6;
      appendChild(pn, this.lowerTypeRefCst(cv.items[1]));
      return pn;
    }
    let isInnerType = this.isTypeCstKind(fk);
    if (cv.count == 4 && isInnerType && this.litEq(cv.items[1], "[" as usize) && this.litEq(cv.items[2], "..." as usize) && this.litEq(cv.items[3], "]" as usize)) {
      let pn = newNode(NodeKind.TypeNamed, 1, 1);
      this.setNodeSpan(pn, nodeId);
      pn.namePtr = "fam" as usize;
      pn.nameLen = 3;
      appendChild(pn, this.lowerTypeRefCst(first));
      return pn;
    }
    if (cv.count == 2 && isInnerType && this.litEq(cv.items[1], "*" as usize)) {
      let pn = newNode(NodeKind.TypeNamed, 1, 1);
      this.setNodeSpan(pn, nodeId);
      pn.namePtr = "ptr" as usize;
      pn.nameLen = 3;
      appendChild(pn, this.lowerTypeRefCst(first));
      return pn;
    }
    if (cv.count == 2 && isInnerType && this.tokIs(cv.items[1], TOK_OP_STARSTAR)) {
      let innerPtr = newNode(NodeKind.TypeNamed, 1, 1);
      this.setNodeSpan(innerPtr, nodeId);
      innerPtr.namePtr = "ptr" as usize;
      innerPtr.nameLen = 3;
      appendChild(innerPtr, this.lowerTypeRefCst(first));
      let outerPtr = newNode(NodeKind.TypeNamed, 1, 1);
      this.setNodeSpan(outerPtr, nodeId);
      outerPtr.namePtr = "ptr" as usize;
      outerPtr.nameLen = 3;
      appendChild(outerPtr, innerPtr);
      return outerPtr;
    }
    if (cv.count == 2 && isInnerType && this.litEq(cv.items[1], "?" as usize)) {
      let on = newNode(NodeKind.TypeNamed, 1, 1);
      this.setNodeSpan(on, nodeId);
      on.namePtr = "opt" as usize;
      on.nameLen = 3;
      appendChild(on, this.lowerTypeRefCst(first));
      return on;
    }
    if (
      cv.count == 3 &&
      isInnerType &&
      this.litEq(cv.items[1], "[" as usize) &&
      this.litEq(cv.items[2], "]" as usize)
    ) {
      let sn = newNode(NodeKind.TypeNamed, 1, 1);
      this.setNodeSpan(sn, nodeId);
      sn.namePtr = "Slice" as usize;
      sn.nameLen = 5;
      appendChild(sn, this.lowerTypeRefCst(first));
      return sn;
    }
    if (
      cv.count == 4 &&
      isInnerType &&
      this.litEq(cv.items[1], "[" as usize) &&
      this.litEq(cv.items[3], "]" as usize)
    ) {
      let an = newNode(NodeKind.TypeNamed, 1, 1);
      this.setNodeSpan(an, nodeId);
      an.namePtr = "__array" as usize;
      an.nameLen = 7;
      appendChild(an, this.lowerTypeRefCst(first));
      let lenTok = cv.items[2];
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
      return an;
    }
    if (this.node(first).kind == CST_R_TYPE_BASE) {
      let bv = this.children(first);
      if (bv.count == 0) return null;
      if (bv.count == 3 && this.node(bv.items[1]).kind == CST_R_TYPE_REF) {
        return this.lowerTypeRefCst(bv.items[1]);
      }
      let b0 = bv.items[0];
      let bk = this.node(b0).kind;
      if (bk == CST_R_FN_TYPE) {
        let fn2 = newNode(NodeKind.TypeNamed, 1, 1);
        this.setNodeSpan(fn2, b0);
        fn2.namePtr = "Fn" as usize;
        fn2.nameLen = 2;
        let fv = this.children(b0);
        for (let i = 0; i < fv.count; i++) {
          let fk2 = this.node(fv.items[i]).kind;
          if (fk2 == CST_R_TYPE_LIST) {
            let lv = this.children(fv.items[i]);
            for (let j = 0; j < lv.count; j++) {
              if (this.node(lv.items[j]).kind == CST_R_TYPE_REF) appendChild(fn2, this.lowerTypeRefCst(lv.items[j]));
            }
          } else if (fk2 == CST_R_FN_TYPE_PARAMS) {
            let lv = this.children(fv.items[i]);
            for (let j = 0; j < lv.count; j++) {
              if (this.node(lv.items[j]).kind == CST_R_FN_TYPE_PARAM) {
                let pv = this.children(lv.items[j]);
                let isPackFnParam = pv.count >= 1 && this.tokIs(pv.items[0], TOK_OP_DOTDOTDOT);
                let hasTyRef = false;
                for (let k = 0; k < pv.count; k++) {
                  if (this.node(pv.items[k]).kind == CST_R_TYPE_REF) {
                    let pt = this.lowerTypeRefCst(pv.items[k]);
                    if (pt != null && isPackFnParam) {
                      pt.op = pt.op | TYPE_ARG_FLAG_PACK;
                    }
                    appendChild(fn2, pt);
                    hasTyRef = true;
                  }
                }
                if (isPackFnParam && !hasTyRef) {
                  for (let k = 0; k < pv.count; k++) {
                    if (this.node(pv.items[k]).kind == LEX_IDENT) {
                      let pt = newNode(NodeKind.TypeNamed, 1, 1);
                      this.setNodeSpan(pt, pv.items[k]);
                      pt.namePtr = this.textPtr(pv.items[k]);
                      pt.nameLen = this.textLen(pv.items[k]);
                      pt.op = TYPE_ARG_FLAG_PACK;
                      appendChild(fn2, pt);
                      break;
                    }
                  }
                }
              }
            }
          } else if (fk2 == CST_R_TYPE_REF) {
            fn2.right = this.lowerTypeRefCst(fv.items[i]);
          } else if (fk2 == CST_R_TYPE_PRIMARY || fk2 == CST_R_TYPE_BASE) {
            if (this.fieldOf(fv.items[i]) == CST_F_ERROR_TYPE) {
              fn2.throwsType = this.lowerTypeRefCst(fv.items[i]);
            } else {
              fn2.right = this.lowerTypeRefCst(fv.items[i]);
            }
          }
        }
        return fn2;
      }
      if (bk == CST_R_TUPLE_TYPE) {
        let tn = newNode(NodeKind.TypeNamed, 1, 1);
        this.setNodeSpan(tn, b0);
        tn.namePtr = "Tuple" as usize;
        tn.nameLen = 5;
        let tv = this.children(b0);
        for (let i = 0; i < tv.count; i++) {
          let tk = this.node(tv.items[i]).kind;
          if (tk == CST_R_TYPE_REF) appendChild(tn, this.lowerTypeRefCst(tv.items[i]));
          else if (tk == CST_R_TYPE_LIST) {
            let lv = this.children(tv.items[i]);
            for (let j = 0; j < lv.count; j++) {
              if (this.node(lv.items[j]).kind == CST_R_TYPE_REF) appendChild(tn, this.lowerTypeRefCst(lv.items[j]));
            }
          }
        }
        return tn;
      }
      first = b0;
    }
    let n = newNode(NodeKind.TypeNamed, 1, 1);
    this.setNodeSpan(n, nodeId);
    if (this.node(first).kind == CST_R_QNAME) {
      let qv = this.children(first);
      if (qv.count >= 3) {
        n.extPtr = this.textPtr(qv.items[0]);
        n.extLen = this.textLen(qv.items[0]);
        n.namePtr = this.textPtr(qv.items[2]);
        n.nameLen = this.textLen(qv.items[2]);
        n.op = 2;
      }
    } else {
      setNormalizedTypeName(n, this.textPtr(first), this.textLen(first));
    }
    let i = 1;
    while (i < cv.count) {
      let cid = cv.items[i];
      let ck = this.node(cid).kind;
      if (ck == CST_R_TYPE_REF) {
        appendChild(n, this.lowerTypeRefCst(cid));
      } else if (ck == CST_R_TYPE_ARG) {
        appendChild(n, this.lowerTypeArgCst(cid));
      }
      i += 1;
    }
    return n; }
  }

  lowerTypeArgCst(argId: i32): AstNode? {
    let av = this.children(argId);
    if (av.count == 0) return null;
    unsafe { let c0 = av.items[0];
    if (av.count >= 2 && this.tokIs(c0, TOK_OP_DOTDOTDOT)) {
      let c1 = av.items[1];
      let pn = this.lowerTypeRefCst(c1);
      if (pn != null) {
        pn.op = pn.op | TYPE_ARG_FLAG_PACK;
      }
      return pn;
    }
    let ck = this.node(c0).kind;
    let callNameId = this.childByField(argId, CST_F_NAME);
    if (callNameId >= 0) {
      let callN = newNode(NodeKind.Call, 1, 1);
      this.setNodeSpan(callN, argId);
      let calId = newNode(NodeKind.Ident, 1, 1);
      this.setNodeSpan(calId, callNameId);
      calId.namePtr = this.textPtr(callNameId);
      calId.nameLen = this.textLen(callNameId);
      callN.left = calId;
      let argsId = this.childByField(argId, CST_F_ARGS);
      if (argsId >= 0) {
        this.lowerArgListInto(argsId, callN);
      }
      return callN;
    }
    if (ck == CST_R_TYPE_REF) {
      return this.lowerTypeRefCst(c0);
    }
    if (ck == LEX_INT) {
      let cn = newNode(NodeKind.Int, 1, 1);
      this.setNodeSpan(cn, c0);
      let v64 = this.parseInt64(c0);
      cn.intVal = v64 as i32;
      cn.intVal64 = v64;
      cn.namePtr = this.textPtr(c0);
      cn.nameLen = this.textLen(c0);
      return cn;
    }
    if (ck == CST_R_UNIT_TYPE_EXPR) {
      let un = newNode(NodeKind.TypeNamed, 1, 1);
      this.setNodeSpan(un, c0);
      un.namePtr = this.textPtr(c0);
      un.nameLen = this.textLen(c0);
      return un;
    }
    return this.lowerTypeRefCst(c0); }
  }

  lowerAnnotationCst(annId: i32): AstNode? {
    let nameId = this.childByField(annId, CST_F_NAME);
    if (nameId < 0) return null;
    let ann = newNode(NodeKind.Annotation, 1, 1);
    this.setNodeSpan(ann, annId);
    ann.namePtr = this.textPtr(nameId);
    ann.nameLen = this.textLen(nameId);

    let isExtAnn = this.litEq(nameId, "external" as usize) || this.litEq(nameId, "extern" as usize) || this.litEq(nameId, "خارجي" as usize);
    let isWgSizeAnn = this.litEq(nameId, "workgroup_size" as usize);
    let hasInt = false;
    let sawFirstStr = false;

    let argsId = this.childByField(annId, CST_F_ARGS);
    if (argsId >= 0) {
      let tmpCall = newNode(NodeKind.Call, 1, 1);
      this.lowerArgListInto(argsId, tmpCall);
      let argExpr = tmpCall.firstChild;
      while (argExpr != null) {
        let nextArg = argExpr.next;
        argExpr.next = null;
        if (argExpr.kind == NodeKind.Prop) {
          let r = argExpr.right;
          if (r != null && r.kind == NodeKind.Str) {
            argExpr.extPtr = r.namePtr;
            argExpr.extLen = r.nameLen;
          }
          appendChild(ann, argExpr);
        } else if (argExpr.kind == NodeKind.Assign) {
          let l = argExpr.left;
          let r = argExpr.right;
          if (l != null && r != null && l.kind == NodeKind.Ident) {
            glrIncLowerError();
          }
        } else if (argExpr.kind == NodeKind.Str) {
          if (isExtAnn) {
            this.extPtr = argExpr.namePtr;
            this.extLen = argExpr.nameLen;
          }
          if (!sawFirstStr) {
            ann.extPtr = argExpr.namePtr;
            ann.extLen = argExpr.nameLen;
            sawFirstStr = true;
          }
        } else if (argExpr.kind == NodeKind.Int) {
          if (!hasInt) {
            ann.intVal = argExpr.intVal;
            hasInt = true;
          }
          appendChild(ann, argExpr);
        } else if (argExpr.kind == NodeKind.Unary && argExpr.left != null && argExpr.left.kind == NodeKind.Int) {
          appendChild(ann, argExpr);
        } else if (argExpr.kind == NodeKind.Ident || argExpr.kind == NodeKind.Member || argExpr.kind == NodeKind.Call) {
          appendChild(ann, argExpr);
        }
        argExpr = nextArg;
      }
    }
    return ann;
  }

  collectTopAnnotations(cv: CstNodeList, startIdx: i32): i32 {
    this.extPtr = 0;
    this.extLen = 0;
    this.annPtr = null;
    let i = startIdx;
    unsafe { while (i < cv.count && this.node(cv.items[i]).kind == CST_R_ANNOTATION) {
      let ap = this.lowerAnnotationCst(cv.items[i]);
      if (ap != null) {
        ap.next = this.annPtr;
        this.annPtr = ap;
      }
      i += 1;
    } }
    return i;
  }

  lowerParamListInto(paramListId: i32, fnNode: AstNode): void {
    let pv = this.children(paramListId);
    let seenVariadic = false;
    for (let i = 0; i < pv.count; i++) {
      unsafe { let pid = pv.items[i];
      if (this.node(pid).kind == CST_R_PARAM) {
        let nameId = this.childByField(pid, CST_F_NAME);
        let tyId = this.childByField(pid, CST_F_TYPE);
        let pcv = this.children(pid);
        let isPackParam = pcv.count >= 1 && this.tokIs(pcv.items[0], TOK_OP_DOTDOTDOT);
        if (nameId < 0 && tyId < 0 && isPackParam) {
          fnNode.op = fnNode.op | DECL_FLAG_VARIADIC;
          seenVariadic = true;
          continue;
        }
        if (seenVariadic) {
          glrIncLowerError();
          continue;
        }
        if (nameId >= 0) {
          let pn = newNode(NodeKind.Param, 1, 1);
          this.setNodeSpan(pn, pid);
          pn.namePtr = this.textPtr(nameId);
          pn.nameLen = this.textLen(nameId);
          if (tyId >= 0) {
            pn.typeNode = this.lowerTypeRefCst(tyId);
          } else if (!isPackParam) {
            fnNode.op = fnNode.op | DECL_FLAG_INFERRED_PARAMS;
          }
          if (isPackParam) {
            pn.op = pn.op | PARAM_FLAG_PACK;
          }
          for (let j = 0; j < pcv.count; j++) {
            let aid = pcv.items[j];
            if (this.node(aid).kind == CST_R_ANNOTATION) {
              let an = this.lowerAnnotationCst(aid);
              if (an != null && an.nameLen == 7 && this.litEq(this.childByField(aid, CST_F_NAME), "noalias" as usize)) {
                pn.op = pn.op | PARAM_FLAG_NOALIAS;
              }
            }
          }
          let defId = this.childByField(pid, CST_F_DEFAULT);
          if (defId >= 0) {
            pn.right = this.lowerExprCst(defId);
          }
          appendChild(fnNode, pn);
        }
      } }
    }
  }

  lowerParamContractsCst(paramListId: i32): AstNode? {
    let head: AstNode? = null;
    let tail: AstNode? = null;
    let pv = this.children(paramListId);
    for (let i = 0; i < pv.count; i++) {
      unsafe { let pid = pv.items[i];
      if (this.node(pid).kind == CST_R_PARAM) {
        let predId = this.childByField(pid, CST_F_PREDICATE);
        if (predId >= 0) {
          let cn = newNode(NodeKind.Contract, 1, 1);
          this.setNodeSpan(cn, pid);
          cn.op = CONTRACT_REQUIRE;
          cn.intVal = 0;
          cn.left = this.lowerExprCst(predId);
          if (tail == null) head = cn;
          else tail.next = cn;
          tail = cn;
        }
      } }
    }
    return head;
  }

  lowerTypeBoundChain(boundId: i32): AstNode? {
    let bv = this.children(boundId);
    let head: AstNode? = null;
    let tail: AstNode? = null;
    for (let j = 0; j < bv.count; j++) {
      unsafe { if (this.node(bv.items[j]).kind == CST_R_TYPE_REF) {
        let bt = this.lowerTypeRefCst(bv.items[j]);
        if (bt != null) {
          bt.next = null;
          if (tail == null) head = bt;
          else tail.next = bt;
          tail = bt;
        }
      } }
    }
    return head;
  }

  lowerTypeParamsList(tpId: i32): AstNode? {
    let tv = this.children(tpId);
    let head: AstNode? = null;
    let tail: AstNode? = null;
    for (let i = 0; i < tv.count; i++) {
      unsafe { let tid = tv.items[i];
      let tn = this.node(tid);
      if (tn.kind == CST_R_TYPE_PARAM) {
        let nameId = this.childByField(tid, CST_F_NAME);
        let constTyId = this.childByField(tid, CST_F_TYPE);
        let valId = this.childByField(tid, CST_F_VALUE);
        let tcv = this.children(tid);
        let isPackTp = tcv.count >= 1 && this.tokIs(tcv.items[0], TOK_OP_DOTDOTDOT);
        if (isPackTp && nameId >= 0) {
          let tpa = newNode(NodeKind.Param, 1, 1);
          this.setNodeSpan(tpa, tid);
          tpa.op = TYPE_PARAM_FLAG_PACK;
          tpa.namePtr = this.textPtr(nameId);
          tpa.nameLen = this.textLen(nameId);
          if (tail == null) head = tpa;
          else tail.next = tpa;
          tail = tpa;
        } else if (valId >= 0) {
          let cn = newNode(NodeKind.Int, 1, 1);
          this.setNodeSpan(cn, valId);
          let v64 = this.parseInt64(valId);
          cn.intVal = v64 as i32;
          cn.intVal64 = v64;
          cn.namePtr = this.textPtr(valId);
          cn.nameLen = this.textLen(valId);
          if (tail == null) head = cn;
          else tail.next = cn;
          tail = cn;
        } else if (nameId >= 0 && constTyId >= 0) {
          let tpa = newNode(NodeKind.Param, 1, 1);
          this.setNodeSpan(tpa, tid);
          tpa.op = TYPE_PARAM_FLAG_CONST;
          tpa.namePtr = this.textPtr(nameId);
          tpa.nameLen = this.textLen(nameId);
          tpa.typeNode = this.lowerTypeRefCst(constTyId);
          if (tail == null) head = tpa;
          else tail.next = tpa;
          tail = tpa;
        } else if (nameId >= 0) {
          let tpa = newNode(NodeKind.Param, 1, 1);
          this.setNodeSpan(tpa, tid);
          tpa.namePtr = this.textPtr(nameId);
          tpa.nameLen = this.textLen(nameId);
          let boundId = this.childByField(tid, CST_F_BOUND);
          if (boundId >= 0) {
            tpa.typeNode = this.lowerTypeBoundChain(boundId);
          }
          if (tail == null) head = tpa;
          else tail.next = tpa;
          tail = tpa;
        }
      } else if (tn.firstChild < 0 && tn.kind == LEX_IDENT) {
        let tpa = newNode(NodeKind.Param, 1, 1);
        this.setNodeSpan(tpa, tid);
        tpa.namePtr = this.textPtr(tid);
        tpa.nameLen = this.textLen(tid);
        if (tail == null) head = tpa;
        else tail.next = tpa;
        tail = tpa;
      } }
    }
    return head;
  }

  applyWhereClauseBounds(wcId: i32, tpHead: AstNode?): void {
    if (tpHead == null) return;
    let wv = this.children(wcId);
    for (let i = 0; i < wv.count; i++) {
      unsafe { let pid = wv.items[i];
      if (this.node(pid).kind == CST_R_WHERE_PRED) {
        let nameId = this.childByField(pid, CST_F_NAME);
        let boundId = this.childByField(pid, CST_F_BOUND);
        if (nameId >= 0 && boundId >= 0) {
          let boundHead = this.lowerTypeBoundChain(boundId);
          if (boundHead != null) {
            let tPtr = this.textPtr(nameId);
            let tLen = this.textLen(nameId);
            let cur: AstNode? = tpHead;
            while (cur != null) {
              let nxt = cur.next;
              if (cur.nameLen == tLen) {
                let eq = true;
                for (let k = 0; k < tLen; k++) {
                  if ((cur.namePtr as u8*)[k] != (tPtr as u8*)[k]) { eq = false; break; }
                }
                if (eq) {
                  let existing = cur.typeNode;
                  if (existing == null) {
                    cur.typeNode = boundHead;
                  } else {
                    let bt = existing;
                    while (true) {
                      let bn = bt.next;
                      if (bn == null) break;
                      bt = bn;
                    }
                    bt.next = boundHead;
                  }
                  break;
                }
              }
              cur = nxt;
            }
          }
        }
      } }
    }
  }
}
