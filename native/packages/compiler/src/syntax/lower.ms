// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct CstNode-tree to AstNode lowering (zero token-stream re-parsing).
import { ScratchGuard, alloc, scratchAlloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import {
  AstNode,
  CONTRACT_IMPLEMENTS,
  CONTRACT_REQUIRE,
  DECL_FLAG_ASYNC,
  DECL_FLAG_CALLABLE,
  DECL_FLAG_DECLARE,
  DECL_FLAG_EXPORT,
  DECL_FLAG_GETTER,
  DECL_FLAG_OVERRIDE,
  DECL_FLAG_PRIVATE,
  DECL_FLAG_PROTECTED,
  DECL_FLAG_READONLY,
  DECL_FLAG_ABSTRACT,
  DECL_FLAG_RETHROWS,
  DECL_FLAG_SETTER,
  DECL_FLAG_STATIC,
  NodeKind,
  appendChild,
  newNode,
} from "../ir/ast";
import { LEX_IDENT, LEX_INT, LEX_STR } from "../parse/lexer";
import { CST_ERROR, CstArena } from "../parse/cst";
import {
  cstIsNamedRule,
  CST_R_BLOCK,
  CST_R_CLASS_DECL,
  CST_R_COMPTIME_IF_STMT,
  CST_R_ENTITY_DECL,
  CST_R_ENUM_DECL,
  CST_R_ENUM_VARIANT,
  CST_R_ENUM_VARIANT_FIELD,
  CST_R_EXPR,
  CST_R_EXTEND_DECL,
  CST_R_FIELD_DECL,
  CST_R_FN_DECL,
  CST_R_FOR_STMT,
  CST_R_GLOBAL_LET,
  CST_R_IF_STMT,
  CST_R_IMPORT_DECL,
  CST_R_IMPORT_SCOPED_PATH,
  CST_R_REEXPORT_DECL,
  CST_R_REEXPORT_LIST,
  CST_R_REEXPORT_SPEC,
  CST_R_IMPORT_LIST,
  CST_R_IMPORT_SPEC,
  CST_R_INTERFACE_DECL,
  CST_R_MACRO_FN_DECL,
  CST_R_METHOD_DECL,
  CST_R_MODIFIERS,
  CST_R_META_DECL,
  CST_R_MMIO_ACCESS,
  CST_R_MMIO_DECL,
  CST_R_MMIO_FIELD_DECL,
  CST_R_MMIO_REG_DECL,
  CST_R_NEWTYPE_DECL,
  CST_R_PARAM_LIST,
  CST_R_PREFIX_DECL,
  CST_R_RECORD_BODY,
  CST_R_REQUIRE_STMT,
  CST_R_RETURN_STMT,
  CST_R_SIG_CONTRACT_CLAUSE,
  CST_R_STMT_EXPR,
  CST_R_STRUCT_DECL,
  CST_R_SWITCH_STMT,
  CST_R_TOP_DECL,
  CST_R_TYPE_ALIAS_DECL,
  CST_R_TYPE_LIST,
  CST_R_TYPE_PARAMS,
  CST_R_THROWS_CLAUSE,
  CST_R_TYPE_REF,
  CST_R_WHERE_CLAUSE,
  CST_R_WHILE_STMT,
  CST_R_WITH_STMT,
  TOK_KW_AS,
  TOK_KW_ASYNC,
  TOK_KW_CONST,
  TOK_KW_DECLARE,
  TOK_KW_ENTITY,
  TOK_KW_EXPORT,
  TOK_KW_FROM,
  TOK_KW_FUNCTION,
  TOK_KW_IMPLEMENTS,
  TOK_KW_MACRO,
  TOK_KW_RETHROWS,
  TOK_KW_RO,
  TOK_KW_WO,
} from "../../gen/cst-kinds";

import { String } from "@modelscript/std/text/string";
import { CstLoweringContext, currentLowerFileId, glrResetLowerErrors } from "./helpers";
import {} from "./types";
import {} from "./stmts";
import {} from "./exprs";
import {} from "./members";

export extend CstLoweringContext {
  lowerModifiersCst(modId: i32): i32 {
    let mv = this.children(modId);
    let flags = 0;
    for (let i = 0; i < mv.count; i++) {
      let cid = mv.items[i];
      if (this.tokIs(cid, TOK_KW_EXPORT)) flags = flags | DECL_FLAG_EXPORT;
      else if (this.tokIs(cid, TOK_KW_DECLARE)) flags = flags | DECL_FLAG_DECLARE;
      else if (this.litEq(cid, "static" as usize)) flags = flags | DECL_FLAG_STATIC;
      else if (this.litEq(cid, "private" as usize)) flags = flags | DECL_FLAG_PRIVATE;
      else if (this.litEq(cid, "protected" as usize)) flags = flags | DECL_FLAG_PROTECTED;
      else if (this.litEq(cid, "override" as usize)) flags = flags | DECL_FLAG_OVERRIDE;
      else if (this.litEq(cid, "readonly" as usize)) flags = flags | DECL_FLAG_READONLY;
      else if (this.litEq(cid, "abstract" as usize)) flags = flags | DECL_FLAG_ABSTRACT;
    }
    return flags;
  }

  lowerFnDeclCst(fnId: i32): AstNode {
    let cv = this.children(fnId);
    let fk = this.node(fnId).kind;
    let fnNode = newNode(NodeKind.MacroFn if fk == CST_R_MACRO_FN_DECL else NodeKind.Fn, 1, 1);
    this.setNodeSpan(fnNode, fnId);

    let flags = 0;
    let i = 0;
    while (i < cv.count) {
      let cid = cv.items[i];
      if (this.node(cid).kind == CST_R_ANNOTATION) {
        let an = this.lowerAnnotationCst(cid);
        if (an != null) {
          an.next = this.annPtr;
          this.annPtr = an;
        }
        i += 1;
      }
      else if (this.node(cid).kind == CST_R_MODIFIERS) { flags = flags | this.lowerModifiersCst(cid); i += 1; }
      else if (this.tokIs(cid, TOK_KW_EXPORT)) { flags = flags | DECL_FLAG_EXPORT; i += 1; }
      else if (this.tokIs(cid, TOK_KW_DECLARE)) { flags = flags | DECL_FLAG_DECLARE; i += 1; }
      else if (
        (this.tokIs(cid, TOK_KW_ASYNC) || this.litEq(cid, "async" as usize)) &&
        !(i + 1 < cv.count && (this.litEq(cv.items[i + 1], "(" as usize) || this.node(cv.items[i + 1]).kind == CST_R_TYPE_PARAMS))
      ) {
        flags = flags | DECL_FLAG_ASYNC;
        i += 1;
      }
      else if (
        this.litEq(cid, "get" as usize) &&
        !(i + 1 < cv.count && (this.litEq(cv.items[i + 1], "(" as usize) || this.node(cv.items[i + 1]).kind == CST_R_TYPE_PARAMS))
      ) {
        flags = flags | DECL_FLAG_GETTER;
        i += 1;
      }
      else if (
        this.litEq(cid, "set" as usize) &&
        !(i + 1 < cv.count && (this.litEq(cv.items[i + 1], "(" as usize) || this.node(cv.items[i + 1]).kind == CST_R_TYPE_PARAMS))
      ) {
        flags = flags | DECL_FLAG_SETTER;
        i += 1;
      }
      else if (this.tokIs(cid, TOK_KW_MACRO)) { i += 1; }
      else if (this.tokIs(cid, TOK_KW_FUNCTION)) {
        i += 1;
        break;
      } else {
        break;
      }
    }
    if (i < cv.count) {
      fnNode.namePtr = this.textPtr(cv.items[i]);
      fnNode.nameLen = this.textLen(cv.items[i]);
      i += 1;
    }
    if (i < cv.count && this.node(cv.items[i]).kind == CST_R_TYPE_PARAMS) {
      fnNode.left = this.lowerTypeParamsList(cv.items[i]);
      i += 1;
    }
    let contractHead: AstNode? = null;
    let contractTail: AstNode? = null;
    while (i < cv.count) {
      let cid = cv.items[i];
      let ck = this.node(cid).kind;
      if (ck == CST_R_PARAM_LIST) {
        this.lowerParamListInto(cid, fnNode);
      } else if (ck == CST_R_TYPE_REF) {
        fnNode.extra = this.lowerTypeRefCst(cid);
      } else if (ck == CST_R_THROWS_CLAUSE) {
        let tv = this.children(cid);
        for (let ti = 0; ti < tv.count; ti++) {
          if (this.node(tv.items[ti]).kind == CST_R_TYPE_REF) {
            fnNode.throwsType = this.lowerTypeRefCst(tv.items[ti]);
            break;
          } else if (this.tokIs(tv.items[ti], TOK_KW_RETHROWS) || this.litEq(tv.items[ti], "rethrows" as usize)) {
            flags = flags | DECL_FLAG_RETHROWS;
          }
        }
      } else if (ck == CST_R_WHERE_CLAUSE) {
        this.applyWhereClauseBounds(cid, fnNode.left);
      } else if (ck == CST_R_TYPE_LIST) {
        // `implements FuncInterface1, FuncInterface2` on `fn_decl`.
        let tlv = this.children(cid);
        for (let ti = 0; ti < tlv.count; ti++) {
          if (this.node(tlv.items[ti]).kind == CST_R_TYPE_REF) {
            let implTy = this.lowerTypeRefCst(tlv.items[ti]);
            if (implTy != null) {
              let cn = newNode(NodeKind.Contract, 1, 1);
              this.setNodeSpan(cn, tlv.items[ti]);
              cn.op = CONTRACT_IMPLEMENTS;
              cn.left = implTy;
              if (contractTail == null) contractHead = cn;
              else contractTail.next = cn;
              contractTail = cn;
            }
          }
        }
      } else if (ck == CST_R_SIG_CONTRACT_CLAUSE) {
        let cn = this.lowerSigContractClauseCst(cid);
        if (cn != null) {
          if (contractTail == null) contractHead = cn;
          else contractTail.next = cn;
          contractTail = cn;
        }
      } else if (ck == CST_R_BLOCK) {
        fnNode.right = this.lowerBlockCst(cid);
      }
      i += 1;
    }
    if (this.modFlags != 0) flags = flags | this.modFlags;
    let annHead = this.annPtr;
    if (annHead != null) {
      fnNode.typeNode = annHead;
    }
    if (contractHead != null) {
      if (fnNode.typeNode == null) {
        fnNode.typeNode = contractHead;
      } else {
        let tail = fnNode.typeNode;
        while (tail != null) {
          let nxt = tail.next;
          if (nxt == null) {
            tail.next = contractHead;
            break;
          }
          tail = nxt;
        }
      }
    }
    fnNode.op = flags;
    fnNode.extPtr = this.extPtr;
    fnNode.extLen = this.extLen;
    return fnNode;
  }

  lowerStructDeclCst(stId: i32): AstNode {
    let cv = this.children(stId);
    let isClass = this.node(stId).kind == CST_R_CLASS_DECL;
    let sn = newNode(NodeKind.Class if isClass else NodeKind.Struct, 1, 1);
    this.setNodeSpan(sn, stId);
    let i = 0;
    if (i < cv.count && this.node(cv.items[i]).kind == CST_R_MODIFIERS) { sn.op = this.lowerModifiersCst(cv.items[i]) & (DECL_FLAG_EXPORT | DECL_FLAG_ABSTRACT); i += 1; }
    else if (i < cv.count && this.tokIs(cv.items[i], TOK_KW_EXPORT)) { sn.op = DECL_FLAG_EXPORT; i += 1; }
    if (i < cv.count) i += 1; // skip `struct` / `class`
    if (i < cv.count) {
      sn.namePtr = this.textPtr(cv.items[i]);
      sn.nameLen = this.textLen(cv.items[i]);
      i += 1;
    }
    if (i < cv.count && this.node(cv.items[i]).kind == CST_R_TYPE_PARAMS) {
      sn.left = this.lowerTypeParamsList(cv.items[i]);
      i += 1;
    }
    let packedFlags = 0;
    let annHead = this.annPtr;
    if (annHead != null) {
      sn.extra = annHead;
      let aCur: AstNode? = annHead;
      while (aCur != null) {
        let aName = aCur.nameView();
        if (aName == "packed") {
          packedFlags = packedFlags | 1;
        } else if (aName == "align" && aCur.intVal > 0) {
          packedFlags = packedFlags | ((aCur.intVal & 255) << 8);
        }
        aCur = aCur.next;
      }
    }
    sn.intVal = packedFlags;

    let savedAnn = this.annPtr;
    let savedExtPtr = this.extPtr;
    let savedExtLen = this.extLen;
    while (i < cv.count) {
      let cid = cv.items[i];
      let ck = this.node(cid).kind;
      if (ck == CST_R_FN_DECL || ck == CST_R_METHOD_DECL) {
        this.annPtr = null; this.extPtr = 0; this.extLen = 0;
        appendChild(sn, this.lowerFnDeclCst(cid));
      } else if (ck == CST_R_REQUIRE_STMT) {
        appendChild(sn, this.lowerContractStmtCst(cid, CONTRACT_REQUIRE));
      } else if (ck == CST_R_TYPE_REF && sn.right == null) {
        sn.right = this.lowerTypeRefCst(cid);
      } else if (ck == CST_R_WHERE_CLAUSE) {
        this.applyWhereClauseBounds(cid, sn.left);
      } else if (ck == CST_R_TYPE_LIST) {
        // `implements A, B`: kept as a chain of type nodes in `typeNode` (used by interface-value lowering).
        let tlv = this.children(cid);
        let tailImpl: AstNode? = null;
        for (let ti = 0; ti < tlv.count; ti++) {
          if (this.node(tlv.items[ti]).kind == CST_R_TYPE_REF) {
            let implTy = this.lowerTypeRefCst(tlv.items[ti]);
            if (implTy != null) {
              if (tailImpl == null) sn.typeNode = implTy;
              else tailImpl.next = implTy;
              tailImpl = implTy;
            }
          }
        }
      } else if (ck == CST_R_FIELD_DECL) {
        let fv = this.children(cid);
        let fi = this.collectTopAnnotations(fv, 0);
        let fieldFlags = 0;
        if (fi < fv.count && this.node(fv.items[fi]).kind == CST_R_MODIFIERS) {
          fieldFlags = this.lowerModifiersCst(fv.items[fi]);
          fi += 1;
        }
        if (fi < fv.count) {
          let fn2 = newNode(NodeKind.Field, 1, 1);
          this.setNodeSpan(fn2, cid);
          fn2.op = fieldFlags;
          fn2.namePtr = this.textPtr(fv.items[fi]);
          fn2.nameLen = this.textLen(fv.items[fi]);
          if (this.annPtr != null) fn2.extra = this.annPtr;
          for (let k = fi + 1; k < fv.count; k++) {
            let fck = this.node(fv.items[k]).kind;
            if (fck == CST_R_TYPE_REF) fn2.typeNode = this.lowerTypeRefCst(fv.items[k]);
            else if (fck == CST_R_EXPR) fn2.right = this.lowerExprCst(fv.items[k]);
          }
          appendChild(sn, fn2);
        }
      }
      i += 1;
    }
    this.annPtr = savedAnn;
    this.extPtr = savedExtPtr;
    this.extLen = savedExtLen;
    return sn;
  }

  lowerMmioFieldCst(fId: i32): AstNode {
    let fv = this.children(fId);
    let fn2 = newNode(NodeKind.MmioField, 1, 1);
    this.setNodeSpan(fn2, fId);
    if (fv.count > 0) {
      fn2.namePtr = this.textPtr(fv.items[0]);
      fn2.nameLen = this.textLen(fv.items[0]);
    }
    if (fv.count > 2) {
      let tyId = fv.items[2];
      let tn = newNode(NodeKind.TypeNamed, 1, 1);
      this.setNodeSpan(tn, tyId);
      if (this.litEq(tyId, "bit" as usize)) {
        tn.namePtr = "u32" as usize;
        tn.nameLen = 3;
      } else {
        tn.namePtr = this.textPtr(tyId);
        tn.nameLen = this.textLen(tyId);
      }
      fn2.typeNode = tn;
    }
    let lo = 0;
    let hi = 0;
    let hasLo = false;
    let hasHi = false;
    for (let k = 3; k < fv.count; k++) {
      let cid = fv.items[k];
      if (this.node(cid).kind == LEX_INT) {
        if (!hasLo) {
          lo = this.parseInt(cid);
          hasLo = true;
        } else if (!hasHi) {
          hi = this.parseInt(cid);
          hasHi = true;
        }
      }
    }
    fn2.intVal = lo;
    fn2.op = (hi - lo) if (hasHi && hi > lo) else 1;
    return fn2;
  }

  lowerMmioRegCst(rId: i32): AstNode {
    let rv = this.children(rId);
    let rn = newNode(NodeKind.MmioReg, 1, 1);
    this.setNodeSpan(rn, rId);
    if (rv.count > 1) {
      rn.namePtr = this.textPtr(rv.items[1]);
      rn.nameLen = this.textLen(rv.items[1]);
    }
    for (let k = 2; k < rv.count; k++) {
      let cid = rv.items[k];
      let ck = this.node(cid).kind;
      if (ck == CST_R_TYPE_REF) {
        rn.typeNode = this.lowerTypeRefCst(cid);
      } else if (ck == LEX_INT) {
        rn.intVal = this.parseInt(cid);
      } else if (ck == CST_R_MMIO_ACCESS) {
        let av = this.children(cid);
        if (av.count > 0) {
          let aid = av.items[0];
          if (this.tokIs(aid, TOK_KW_RO) || this.litEq(aid, "ro" as usize)) rn.op = 1;
          else if (this.tokIs(aid, TOK_KW_WO) || this.litEq(aid, "wo" as usize)) rn.op = 2;
          else rn.op = 0;
        }
      } else if (ck == CST_R_MMIO_FIELD_DECL) {
        appendChild(rn, this.lowerMmioFieldCst(cid));
      }
    }
    return rn;
  }

  lowerMmioDeclCst(mId: i32): AstNode {
    let mv = this.children(mId);
    let mn = newNode(NodeKind.Mmio, 1, 1);
    this.setNodeSpan(mn, mId);
    let j = 0;
    if (j < mv.count && this.node(mv.items[j]).kind == CST_R_MODIFIERS) {
      mn.op = this.lowerModifiersCst(mv.items[j]) & DECL_FLAG_EXPORT;
      j += 1;
    } else if (j < mv.count && this.tokIs(mv.items[j], TOK_KW_EXPORT)) {
      mn.op = DECL_FLAG_EXPORT;
      j += 1;
    }
    j += 1; // skip `mmio`
    if (j < mv.count) {
      mn.namePtr = this.textPtr(mv.items[j]);
      mn.nameLen = this.textLen(mv.items[j]);
      j += 1;
    }
    for (let k = j; k < mv.count; k++) {
      let cid = mv.items[k];
      let ck = this.node(cid).kind;
      if (ck == LEX_INT) {
        mn.intVal = 1;
        mn.intVal64 = this.parseInt64(cid);
      } else if (ck == CST_R_MMIO_REG_DECL) {
        appendChild(mn, this.lowerMmioRegCst(cid));
      }
    }
    return mn;
  }

  lowerTopDeclCst(topId: i32): AstNode? {
    let cv = this.children(topId);
    let i = this.collectTopAnnotations(cv, 0);
    if (i >= cv.count) return null;
    let dId = cv.items[i];
    let dk = this.node(dId).kind;

    switch (dk) {
      case CST_R_FN_DECL:
      case CST_R_MACRO_FN_DECL:
        return this.lowerFnDeclCst(dId);
      case CST_R_STRUCT_DECL:
      case CST_R_CLASS_DECL:
        return this.lowerStructDeclCst(dId);
      case CST_R_IMPORT_DECL:
      case CST_R_REEXPORT_DECL: {
        let iv = this.children(dId);
        let imp = newNode(NodeKind.Import, 1, 1);
        this.setNodeSpan(imp, dId);
        if (dk == CST_R_REEXPORT_DECL) {
          imp.intVal = 1;
        }
        let sawFrom = false;
        for (let j = 0; j < iv.count; j++) {
          let cid = iv.items[j];
          let ck = this.node(cid).kind;
          if (this.tokIs(cid, TOK_KW_FROM)) {
            sawFrom = true;
          } else if (ck == CST_R_IMPORT_LIST || ck == CST_R_REEXPORT_LIST) {
            let lv = this.children(cid);
            for (let k = 0; k < lv.count; k++) {
              let sk = this.node(lv.items[k]).kind;
              if (sk == CST_R_IMPORT_SPEC || sk == CST_R_REEXPORT_SPEC) {
                let sv = this.children(lv.items[k]);
                if (sv.count >= 3 && this.tokIs(sv.items[1], TOK_KW_AS)) {
                  let an = newNode(NodeKind.Prop, 1, 1);
                  an.extPtr = this.textPtr(sv.items[0]);
                  an.extLen = this.textLen(sv.items[0]);
                  an.namePtr = this.textPtr(sv.items[2]);
                  an.nameLen = this.textLen(sv.items[2]);
                  appendChild(imp, an);
                } else if (sv.count >= 1) {
                  let an = newNode(NodeKind.Prop, 1, 1);
                  an.extPtr = this.textPtr(sv.items[0]);
                  an.extLen = this.textLen(sv.items[0]);
                  an.namePtr = 0;
                  an.nameLen = 0;
                  appendChild(imp, an);
                }
              }
            }
          } else if (this.litEq(cid, "*" as usize) && j + 2 < iv.count && this.tokIs(iv.items[j + 1], TOK_KW_AS)) {
            imp.intVal = 2;
            imp.extPtr = this.textPtr(iv.items[j + 2]);
            imp.extLen = this.textLen(iv.items[j + 2]);
            j += 2;
          } else if (ck == LEX_STR) {
            let lenOut = (this.lcBuf + 20) as i32*;
            imp.namePtr = this.unquote(cid, lenOut);
            imp.nameLen = lenOut[0];
          } else if (ck == CST_R_IMPORT_SCOPED_PATH) {
            let sv = this.children(cid);
            let scopeId = sv.items[0];
            let pkgId = sv.items[2];
            let sPtr = this.textPtr(scopeId);
            let sLen = this.textLen(scopeId);
            let pPtr = this.textPtr(pkgId);
            let pLen = this.textLen(pkgId);
            let total = sLen + 1 + pLen;
            let buf = alloc((total + 1) as isize) as u8*;
            copyBytes(buf as usize, sPtr, sLen as usize);
            buf[sLen as isize] = ':' as u8;
            copyBytes((buf as usize) + ((sLen + 1) as usize), pPtr, pLen as usize);
            buf[total as isize] = 0 as u8;
            imp.namePtr = buf as usize;
            imp.nameLen = total;
            if (!sawFrom && dk == CST_R_IMPORT_DECL) {
              imp.intVal = 2;
              imp.extPtr = pPtr;
              imp.extLen = pLen;
              if (j + 2 < iv.count && this.tokIs(iv.items[j + 1], TOK_KW_AS)) {
                imp.extPtr = this.textPtr(iv.items[j + 2]);
                imp.extLen = this.textLen(iv.items[j + 2]);
                j += 2;
              }
            }
          } else if (ck == LEX_IDENT && imp.nameLen == 0) {
            let idPtr = this.textPtr(cid);
            let idLen = this.textLen(cid);
            imp.namePtr = idPtr;
            imp.nameLen = idLen;
            if (!sawFrom && dk == CST_R_IMPORT_DECL) {
              imp.intVal = 2;
              imp.extPtr = idPtr;
              imp.extLen = idLen;
              if (j + 2 < iv.count && this.tokIs(iv.items[j + 1], TOK_KW_AS)) {
                imp.extPtr = this.textPtr(iv.items[j + 2]);
                imp.extLen = this.textLen(iv.items[j + 2]);
                j += 2;
              }
            }
          }
        }
        return imp;
      }
      case CST_R_NEWTYPE_DECL:
      case CST_R_TYPE_ALIAS_DECL: {
        let nv = this.children(dId);
        let nt = newNode(NodeKind.Newtype, 1, 1);
        this.setNodeSpan(nt, dId);
        nt.intVal = 1 if dk == CST_R_TYPE_ALIAS_DECL else 0;
        let j = 0;
        if (j < nv.count && this.node(nv.items[j]).kind == CST_R_MODIFIERS) { nt.op = this.lowerModifiersCst(nv.items[j]) & DECL_FLAG_EXPORT; j += 1; }
        else if (j < nv.count && this.tokIs(nv.items[j], TOK_KW_EXPORT)) { nt.op = DECL_FLAG_EXPORT; j += 1; }
        j += 1; // skip `newtype`
        if (j < nv.count) {
          nt.namePtr = this.textPtr(nv.items[j]);
          nt.nameLen = this.textLen(nv.items[j]);
        }
        for (let k = j + 1; k < nv.count; k++) {
          let nck = this.node(nv.items[k]).kind;
          if (nck == CST_R_TYPE_REF && nt.typeNode == null) {
            nt.typeNode = this.lowerTypeRefCst(nv.items[k]);
          } else if (nck == CST_R_EXPR) {
            nt.right = this.lowerExprCst(nv.items[k]);
          }
        }
        let annCur = this.annPtr;
        while (annCur != null) {
          if (annCur.nameView() == "unit") {
            nt.extPtr = annCur.extPtr;
            nt.extLen = annCur.extLen;
          }
          annCur = annCur.next;
        }
        return nt;
      }
      case CST_R_ENUM_DECL: {
        let ev = this.children(dId);
        let en = newNode(NodeKind.Enum, 1, 1);
        this.setNodeSpan(en, dId);
        let j = 0;
        if (j < ev.count && this.node(ev.items[j]).kind == CST_R_MODIFIERS) { en.op = this.lowerModifiersCst(ev.items[j]) & DECL_FLAG_EXPORT; j += 1; }
        else if (j < ev.count && this.tokIs(ev.items[j], TOK_KW_EXPORT)) { en.op = DECL_FLAG_EXPORT; j += 1; }
        j += 1; // skip `enum`
        if (j < ev.count) {
          en.namePtr = this.textPtr(ev.items[j]);
          en.nameLen = this.textLen(ev.items[j]);
          j += 1;
        }
        if (j < ev.count && this.node(ev.items[j]).kind == CST_R_TYPE_PARAMS) {
          en.left = this.lowerTypeParamsList(ev.items[j]);
          j += 1;
        }
        if (this.annPtr != null) en.extra = this.annPtr;
        for (let k = j; k < ev.count; k++) {
          if (this.node(ev.items[k]).kind == CST_R_ENUM_VARIANT) {
            let vv = this.children(ev.items[k]);
            if (vv.count >= 1) {
              let vn = newNode(NodeKind.Prop, 1, 1);
              this.setNodeSpan(vn, ev.items[k]);
              vn.namePtr = this.textPtr(vv.items[0]);
              vn.nameLen = this.textLen(vv.items[0]);
              for (let m = 1; m < vv.count; m++) {
                let mk = this.node(vv.items[m]).kind;
                if (mk == CST_R_EXPR) vn.right = this.lowerExprCst(vv.items[m]);
                else if (mk == CST_R_TYPE_REF) {
                  let fn2 = newNode(NodeKind.Field, 1, 1);
                  this.setNodeSpan(fn2, vv.items[m]);
                  fn2.typeNode = this.lowerTypeRefCst(vv.items[m]);
                  appendChild(vn, fn2);
                } else if (mk == CST_R_ENUM_VARIANT_FIELD) {
                  let fv = this.children(vv.items[m]);
                  let fn2 = newNode(NodeKind.Field, 1, 1);
                  this.setNodeSpan(fn2, vv.items[m]);
                  if (fv.count >= 3 && this.litEq(fv.items[1], ":" as usize)) {
                    fn2.namePtr = this.textPtr(fv.items[0]);
                    fn2.nameLen = this.textLen(fv.items[0]);
                    fn2.typeNode = this.lowerTypeRefCst(fv.items[2]);
                  } else if (fv.count >= 1 && this.node(fv.items[0]).kind == CST_R_TYPE_REF) {
                    fn2.typeNode = this.lowerTypeRefCst(fv.items[0]);
                  }
                  appendChild(vn, fn2);
                }
              }
              appendChild(en, vn);
            }
          }
        }
        return en;
      }
      case CST_R_INTERFACE_DECL: {
        let tv = this.children(dId);
        let tr = newNode(NodeKind.Trait, 1, 1);
        this.setNodeSpan(tr, dId);
        let j = 0;
        if (j < tv.count && this.node(tv.items[j]).kind == CST_R_MODIFIERS) { tr.op = this.lowerModifiersCst(tv.items[j]) & DECL_FLAG_EXPORT; j += 1; }
        else if (j < tv.count && this.tokIs(tv.items[j], TOK_KW_EXPORT)) { tr.op = DECL_FLAG_EXPORT; j += 1; }
        j += 1;
        if (j < tv.count) {
          tr.namePtr = this.textPtr(tv.items[j]);
          tr.nameLen = this.textLen(tv.items[j]);
        }
        let savedAnn = this.annPtr;
        let savedExtPtr = this.extPtr;
        let savedExtLen = this.extLen;
        let tailBase: AstNode? = null;
        for (let k = j + 1; k < tv.count; k++) {
          let tid = tv.items[k];
          let tk = this.node(tid).kind;
          if (this.litEq(tid, "(" as usize)) {
            tr.op = tr.op | DECL_FLAG_CALLABLE;
          } else if (tk == CST_R_TYPE_PARAMS && tr.left == null) {
            tr.left = this.lowerTypeParamsList(tid);
          } else if (tk == CST_R_PARAM_LIST) {
            tr.op = tr.op | DECL_FLAG_CALLABLE;
            this.lowerParamListInto(tid, tr);
          } else if (tk == CST_R_TYPE_REF) {
            tr.extra = this.lowerTypeRefCst(tid);
          } else if (tk == CST_R_THROWS_CLAUSE) {
            let thv = this.children(tid);
            for (let ti = 0; ti < thv.count; ti++) {
              if (this.node(thv.items[ti]).kind == CST_R_TYPE_REF) {
                tr.throwsType = this.lowerTypeRefCst(thv.items[ti]);
                break;
              } else if (this.tokIs(thv.items[ti], TOK_KW_RETHROWS) || this.litEq(thv.items[ti], "rethrows" as usize)) {
                tr.op = tr.op | DECL_FLAG_RETHROWS;
              }
            }
          } else if (tk == CST_R_SIG_CONTRACT_CLAUSE) {
            let cn = this.lowerSigContractClauseCst(tid);
            if (cn != null) {
              if (tailBase == null) tr.typeNode = cn;
              else tailBase.next = cn;
              tailBase = cn;
            }
          } else if (tk == CST_R_TYPE_LIST) {
            let tlv = this.children(tid);
            for (let ti = 0; ti < tlv.count; ti++) {
              if (this.node(tlv.items[ti]).kind == CST_R_TYPE_REF) {
                let baseTy = this.lowerTypeRefCst(tlv.items[ti]);
                if (baseTy != null) {
                  if (tailBase == null) tr.typeNode = baseTy;
                  else tailBase.next = baseTy;
                  tailBase = baseTy;
                }
              }
            }
          } else if (tk == CST_R_FN_DECL || tk == CST_R_METHOD_DECL) {
            this.annPtr = null; this.extPtr = 0; this.extLen = 0;
            appendChild(tr, this.lowerFnDeclCst(tid));
          } else if (tk == CST_R_REQUIRE_STMT) {
            let cn = this.lowerContractStmtCst(tid, CONTRACT_REQUIRE);
            if (tailBase == null) tr.typeNode = cn;
            else tailBase.next = cn;
            tailBase = cn;
          }
        }
        this.annPtr = savedAnn;
        this.extPtr = savedExtPtr;
        this.extLen = savedExtLen;
        return tr;
      }
      case CST_R_EXTEND_DECL: {
        let ev = this.children(dId);
        let im = newNode(NodeKind.Impl, 1, 1);
        this.setNodeSpan(im, dId);
        let j = 0;
        let tpCstId = -1;
        let targetTyCstId = -1;
        let extraTail: AstNode = im;
        if (j < ev.count && this.node(ev.items[j]).kind == CST_R_MODIFIERS) { im.op = this.lowerModifiersCst(ev.items[j]) & DECL_FLAG_EXPORT; j += 1; }
        else if (j < ev.count && this.tokIs(ev.items[j], TOK_KW_EXPORT)) { im.op = DECL_FLAG_EXPORT; j += 1; }
        j += 1; // skip `extend`
        if (j < ev.count && this.node(ev.items[j]).kind == CST_R_TYPE_PARAMS) {
          tpCstId = ev.items[j];
          im.left = this.lowerTypeParamsList(tpCstId);
          j += 1;
        }
        if (j < ev.count && this.node(ev.items[j]).kind == CST_R_TYPE_REF) {
          targetTyCstId = ev.items[j];
          im.typeNode = this.lowerTypeRefCst(targetTyCstId);
          j += 1;
        }
        let savedAnn = this.annPtr;
        let savedExtPtr = this.extPtr;
        let savedExtLen = this.extLen;
        while (j < ev.count) {
          let ck = this.node(ev.items[j]).kind;
          if (ck == CST_R_TYPE_LIST && im.nameLen == 0) {
            let tv = this.children(ev.items[j]);
            let ifaceIdx = 0;
            for (let ti = 0; ti < tv.count; ti += 1) {
              if (this.node(tv.items[ti]).kind == CST_R_TYPE_REF) {
                let fn0 = this.lowerTypeRefCst(tv.items[ti]);
                if (fn0 != null) {
                  if (ifaceIdx == 0) {
                    im.namePtr = fn0.namePtr;
                    im.nameLen = fn0.nameLen;
                    im.extra = fn0;
                  } else if (targetTyCstId >= 0) {
                    let extraIm = newNode(NodeKind.Impl, 1, 1);
                    this.setNodeSpan(extraIm, tv.items[ti]);
                    extraIm.op = im.op;
                    extraIm.namePtr = fn0.namePtr;
                    extraIm.nameLen = fn0.nameLen;
                    extraIm.extra = fn0;
                    extraIm.typeNode = this.lowerTypeRefCst(targetTyCstId);
                    if (tpCstId >= 0) extraIm.left = this.lowerTypeParamsList(tpCstId);
                    extraTail.next = extraIm;
                    extraTail = extraIm;
                  }
                  ifaceIdx += 1;
                }
              }
            }
          } else if (ck == CST_R_WHERE_CLAUSE) {
            this.applyWhereClauseBounds(ev.items[j], im.left);
          } else if (ck == CST_R_FN_DECL || ck == CST_R_METHOD_DECL) {
            this.annPtr = null; this.extPtr = 0; this.extLen = 0;
            appendChild(im, this.lowerFnDeclCst(ev.items[j]));
          }
          j += 1;
        }
        this.annPtr = savedAnn;
        this.extPtr = savedExtPtr;
        this.extLen = savedExtLen;
        return im;
      }
      case CST_R_MMIO_DECL:
        return this.lowerMmioDeclCst(dId);
      case CST_R_GLOBAL_LET: {
        let gv = this.children(dId);
        let gn = newNode(NodeKind.GlobalLet, 1, 1);
        this.setNodeSpan(gn, dId);
        let j = 0;
        if (j < gv.count && this.node(gv.items[j]).kind == CST_R_MODIFIERS) { gn.op = this.lowerModifiersCst(gv.items[j]) & DECL_FLAG_EXPORT; j += 1; }
        else if (j < gv.count && this.tokIs(gv.items[j], TOK_KW_EXPORT)) { gn.op = DECL_FLAG_EXPORT; j += 1; }
        if (j < gv.count) {
          if (this.tokIs(gv.items[j], TOK_KW_CONST)) gn.intVal = 1;
          j += 1;
        }
        if (j < gv.count) {
          gn.namePtr = this.textPtr(gv.items[j]);
          gn.nameLen = this.textLen(gv.items[j]);
          j += 1;
        }
        for (let k = j; k < gv.count; k++) {
          let ck = this.node(gv.items[k]).kind;
          if (ck == CST_R_TYPE_REF) gn.typeNode = this.lowerTypeRefCst(gv.items[k]);
          else if (ck == CST_R_EXPR) gn.right = this.lowerExprCst(gv.items[k]);
        }
        if (this.annPtr != null) gn.extra = this.annPtr;
        return gn;
      }
      case CST_R_META_DECL: {
        let mv = this.children(dId);
        let mn = newNode(NodeKind.Metaclass, 1, 1);
        this.setNodeSpan(mn, dId);
        let j = 0;
        if (j < mv.count && this.node(mv.items[j]).kind == CST_R_MODIFIERS) { mn.op = this.lowerModifiersCst(mv.items[j]) & DECL_FLAG_EXPORT; j += 1; }
        else if (j < mv.count && this.tokIs(mv.items[j], TOK_KW_EXPORT)) { mn.op = DECL_FLAG_EXPORT; j += 1; }
        j += 1; // skip `meta`
        if (j < mv.count) {
          mn.namePtr = this.textPtr(mv.items[j]);
          mn.nameLen = this.textLen(mv.items[j]);
          j += 1;
        }
        if (this.annPtr != null) mn.extra = this.annPtr;
        for (let k = j; k < mv.count; k++) {
          let ck = this.node(mv.items[k]).kind;
          if (ck == CST_R_TYPE_REF) mn.left = this.lowerTypeRefCst(mv.items[k]);
          else if (ck == CST_R_RECORD_BODY) this.lowerRecordBodyInto(mv.items[k], mn);
        }
        return mn;
      }
      case CST_R_ENTITY_DECL: {
        let ev = this.children(dId);
        let en = newNode(NodeKind.Entity, 1, 1);
        this.setNodeSpan(en, dId);
        let j = 0;
        if (j < ev.count && this.node(ev.items[j]).kind == CST_R_MODIFIERS) { en.op = this.lowerModifiersCst(ev.items[j]) & DECL_FLAG_EXPORT; j += 1; }
        else if (j < ev.count && this.tokIs(ev.items[j], TOK_KW_EXPORT)) { en.op = DECL_FLAG_EXPORT; j += 1; }
        if (j < ev.count && !this.tokIs(ev.items[j], TOK_KW_ENTITY)) {
          let metaTy = newNode(NodeKind.TypeNamed, 1, 1);
          this.setNodeSpan(metaTy, ev.items[j]);
          metaTy.namePtr = this.textPtr(ev.items[j]);
          metaTy.nameLen = this.textLen(ev.items[j]);
          en.typeNode = metaTy;
        }
        j += 1;
        if (j < ev.count) {
          en.namePtr = this.textPtr(ev.items[j]);
          en.nameLen = this.textLen(ev.items[j]);
          j += 1;
        }
        if (this.annPtr != null) en.extra = this.annPtr;
        for (let k = j; k < ev.count; k++) {
          let ck = this.node(ev.items[k]).kind;
          if (ck == CST_R_TYPE_REF) en.left = this.lowerTypeRefCst(ev.items[k]);
          else if (ck == CST_R_RECORD_BODY) this.lowerRecordBodyInto(ev.items[k], en);
        }
        return en;
      }
      case CST_R_PREFIX_DECL:
        return this.lowerPrefixDeclCst(dId);
      case CST_R_COMPTIME_IF_STMT:
        return this.lowerIfStmtCst(dId);
      case CST_R_IF_STMT:
      case CST_R_WHILE_STMT:
      case CST_R_FOR_STMT:
      case CST_R_SWITCH_STMT:
      case CST_R_WITH_STMT:
      case CST_R_RETURN_STMT:
        return this.lowerStmtCst(dId);
      case CST_R_EXPR:
      case CST_R_STMT_EXPR: {
        let eNode = this.lowerExprCst(dId);
        if (i + 1 < cv.count && this.node(cv.items[i + 1]).firstChild < 0 && this.litEq(cv.items[i + 1], ";" as usize)) {
          let esNode = newNode(NodeKind.ExprStmt, 1, 1);
          this.setNodeSpan(esNode, dId);
          esNode.left = eNode;
          return esNode;
        }
        return eNode;
      }
      default:
        return null;
    }
  }

  lowerTopDeclsInto(nodeId: i32, progNode: AstNode): void {
    let ch = this.node(nodeId).firstChild;
    while (ch >= 0) {
      let cn = this.node(ch);
      if (cn.kind == CST_R_TOP_DECL) {
        let d = this.lowerTopDeclCst(ch);
        let aCur = this.annPtr;
        while (aCur != null) {
          let aName = aCur.nameView();
          let isModAnn = aName == "module";
          let isImpProf =
            d != null &&
            d.kind == NodeKind.Import &&
            (aName == "profile" || aName == "effects");
          if (isModAnn || isImpProf) {
            let modAnn = newNode(NodeKind.Annotation, aCur.line, aCur.col);
            modAnn.fileId = aCur.fileId;
            modAnn.namePtr = aCur.namePtr;
            modAnn.nameLen = aCur.nameLen;
            modAnn.extPtr = aCur.extPtr;
            modAnn.extLen = aCur.extLen;
            modAnn.intVal = aCur.intVal;
            modAnn.firstChild = aCur.firstChild;
            appendChild(progNode, modAnn);
          }
          aCur = aCur.next;
        }
        if (d != null) appendChild(progNode, d);
      } else if (cn.kind != CST_ERROR && cn.firstChild >= 0 && !cstIsNamedRule(cn.kind)) {
        this.lowerTopDeclsInto(ch, progNode);
      }
      ch = cn.nextSibling;
    }
  }
}

export function isTopExecStmtKind(kind: i32): bool {
  switch (kind) {
    case NodeKind.ExprStmt:
    case NodeKind.If:
    case NodeKind.While:
    case NodeKind.For:
    case NodeKind.ForIn:
    case NodeKind.Match:
    case NodeKind.With:
    case NodeKind.Return:
    case NodeKind.Defer:
    case NodeKind.Block:
      return true;
    default:
      return false;
  }
}

function isStaticAssertStmt(node: AstNode): bool {
  if (node.kind != NodeKind.ExprStmt) return false;
  let e = node.left;
  if (e == null || e.kind != NodeKind.Call) return false;
  let cal = e.left;
  if (cal == null || cal.kind != NodeKind.Ident) return false;
  return cal.nameView() == "static_assert";
}

export function hasTopExecStmts(prog: AstNode?): bool {
  if (prog == null) return false;
  let cur = prog.firstChild;
  while (cur != null) {
    if (isTopExecStmtKind(cur.kind) && !isStaticAssertStmt(cur)) return true;
    cur = cur.next;
  }
  return false;
}

export function synthesizeMainFromTopStmts(prog: AstNode?): i32 {
  if (prog == null) return 0;
  let hasMain = false;
  let hasExec = false;
  let firstLine = 1;
  let firstCol = 1;

  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.nameView() == "main") {
      hasMain = true;
    } else if (isTopExecStmtKind(cur.kind) && !isStaticAssertStmt(cur)) {
      if (!hasExec) {
        firstLine = cur.line;
        firstCol = cur.col;
      }
      hasExec = true;
    }
    cur = cur.next;
  }

  if (!hasExec) return 0;
  if (hasMain) return -1;

  let blkNode = newNode(NodeKind.Block, firstLine, firstCol);
  let declHead: AstNode? = null;
  let declTail: AstNode? = null;

  cur = prog.firstChild;
  while (cur != null) {
    let nxt = cur.next;
    cur.next = null;
    if (isTopExecStmtKind(cur.kind) && !isStaticAssertStmt(cur)) {
      appendChild(blkNode, cur);
    } else {
      if (declTail == null) declHead = cur;
      else declTail.next = cur;
      declTail = cur;
    }
    cur = nxt;
  }
  prog.firstChild = declHead;

  // Append implicit `return 0;` so `main(): i32` always returns a valid exit code.
  let retZero = newNode(NodeKind.Int, firstLine, firstCol);
  let retStmt = newNode(NodeKind.Return, firstLine, firstCol);
  retStmt.left = retZero;
  appendChild(blkNode, retStmt);

  let retTyNode = newNode(NodeKind.TypeNamed, firstLine, firstCol);
  retTyNode.namePtr = "i32" as usize;
  retTyNode.nameLen = 3;

  let fnNode = newNode(NodeKind.Fn, firstLine, firstCol);
  fnNode.namePtr = "main" as usize;
  fnNode.nameLen = 4;
  fnNode.op = DECL_FLAG_EXPORT;
  fnNode.extra = retTyNode;
  fnNode.right = blkNode;
  appendChild(prog, fnNode);
  return 1;
}

@alloc(ManualScratch)
export function lowerGlrCstToAst(arena: CstArena, rootId: i32, srcPtr: usize): AstNode {
  glrResetLowerErrors();
  let _scGuard = new ScratchGuard(0);
  let ctx = (scratchAlloc(sizeof(CstLoweringContext))) as CstLoweringContext;
  ctx.arena = arena;
  ctx.srcPtr = srcPtr;
  ctx.lcBuf = scratchAlloc(24);
  ctx.extPtr = 0;
  ctx.extLen = 0;
  ctx.annPtr = null;
  ctx.modFlags = 0;
  ctx.scMark = 0;
  ctx.fileId = currentLowerFileId();
  let a = arena;
  let maxOff = a.srcLen;
  if (rootId >= 0) {
    let rn = ctx.node(rootId);
    if (rn.end > maxOff) maxOff = rn.end;
  }
  ctx.buildLineStarts(maxOff);
  let prog = newNode(NodeKind.Program, 1, 1);
  if (rootId >= 0) {
    ctx.lowerTopDeclsInto(rootId, prog);
  }
  return prog;
}

