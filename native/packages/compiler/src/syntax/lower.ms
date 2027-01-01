// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct CstNode-tree to AstNode lowering (zero token-stream re-parsing).
import { ScratchGuard, alloc, scratchAlloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import {
  AstNode,
  BLOCK_FLAG_THREADED,
  CONTRACT_IMPLEMENTS,
  CONTRACT_REQUIRE,
  DECL_FLAG_ASYNC,
  DECL_FLAG_CALLABLE,
  DECL_FLAG_DECLARE,
  DECL_FLAG_EXPORT,
  DECL_FLAG_GENERATOR,
  DECL_FLAG_GETTER,
  DECL_FLAG_OVERRIDE,
  DECL_FLAG_PRIVATE,
  DECL_FLAG_PROTECTED,
  DECL_FLAG_READONLY,
  DECL_FLAG_ABSTRACT,
  DECL_FLAG_RETHROWS,
  DECL_FLAG_SETTER,
  DECL_FLAG_STATIC,
  DECL_FLAG_UNSAFE,
  DECL_FLAG_UNTAGGED_UNION,
  NodeKind,
  appendChild,
  invalidateAppendChildCache,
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
  CST_R_TEST_DECL,
  CST_R_MMIO_FIELD_DECL,
  CST_R_MMIO_REG_DECL,
  CST_R_NEWTYPE_DECL,
  CST_R_PARAM_LIST,
  CST_R_PREFIX_DECL,
  CST_R_RECORD_BODY,
  CST_R_REQUIRE_STMT,
  CST_R_RETURN_STMT,
  CST_R_YIELD_STMT,
  CST_R_SIG_CONTRACT_CLAUSE,
  CST_R_STMT_EXPR,
  CST_R_STRUCT_DECL,
  CST_R_UNION_DECL,
  CST_R_SWITCH_STMT,
  CST_R_TOP_DECL,
  CST_R_TYPE_ALIAS_DECL,
  CST_R_TYPE_LIST,
  CST_R_TYPE_PARAMS,
  CST_R_THROWS_CLAUSE,
  CST_R_TYPE_REF,
  CST_R_UNSAFE_STMT,
  CST_R_WHERE_CLAUSE,
  CST_R_WHILE_STMT,
  CST_F_ACCESS,
  CST_F_ALIAS,
  CST_F_BASE,
  CST_F_BODY,
  CST_F_ERROR_TYPE,
  CST_F_EXTENDS,
  CST_F_HI,
  CST_F_IMPLEMENTS,
  CST_F_ITEMS,
  CST_F_LO,
  CST_F_LOCAL,
  CST_F_METACLASS,
  CST_F_MODIFIERS,
  CST_F_NAME,
  CST_F_OFFSET,
  CST_F_PARAMS,
  CST_F_PATH,
  CST_F_PKG,
  CST_F_PREDICATE,
  CST_F_RETURN_TYPE,
  CST_F_SCOPE,
  CST_F_TARGET,
  CST_F_THROWS,
  CST_F_TYPE,
  CST_F_TYPE_PARAMS,
  CST_F_VALUE,
  CST_F_WHERE,
  TOK_KW_ABSTRACT,
  TOK_KW_AS,
  TOK_KW_ASYNC,
  TOK_KW_CONST,
  TOK_KW_DECLARE,
  TOK_KW_ENTITY,
  TOK_KW_EXPORT,
  TOK_KW_FROM,
  TOK_KW_FUNCTION,
  TOK_KW_GET,
  TOK_KW_IMPLEMENTS,
  TOK_KW_MACRO,
  TOK_KW_OVERRIDE,
  TOK_KW_PRIVATE,
  TOK_KW_PROTECTED,
  TOK_KW_READONLY,
  TOK_KW_RETHROWS,
  TOK_KW_RO,
  TOK_KW_SET,
  TOK_KW_STATIC,
  TOK_KW_UNSAFE,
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
      unsafe { let cid = mv.items[i];
      if (this.tokIs(cid, TOK_KW_EXPORT)) flags = flags | DECL_FLAG_EXPORT;
      else if (this.tokIs(cid, TOK_KW_DECLARE)) flags = flags | DECL_FLAG_DECLARE;
      else if (this.tokIs(cid, TOK_KW_STATIC)) flags = flags | DECL_FLAG_STATIC;
      else if (this.tokIs(cid, TOK_KW_PRIVATE)) flags = flags | DECL_FLAG_PRIVATE;
      else if (this.tokIs(cid, TOK_KW_PROTECTED)) flags = flags | DECL_FLAG_PROTECTED;
      else if (this.tokIs(cid, TOK_KW_OVERRIDE)) flags = flags | DECL_FLAG_OVERRIDE;
      else if (this.tokIs(cid, TOK_KW_READONLY)) flags = flags | DECL_FLAG_READONLY;
      else if (this.tokIs(cid, TOK_KW_ABSTRACT)) flags = flags | DECL_FLAG_ABSTRACT; }
    }
    return flags;
  }

  lowerFnDeclCst(fnId: i32): AstNode {
    let cv = this.children(fnId);
    let fk = this.node(fnId).kind;
    let fnNode = newNode(NodeKind.MacroFn if fk == CST_R_MACRO_FN_DECL else NodeKind.Fn, 1, 1);
    this.setNodeSpan(fnNode, fnId);

    let nameId = this.childByField(fnId, CST_F_NAME);
    let flags = 0;
    for (let i = 0; i < cv.count; i++) {
      unsafe { let cid = cv.items[i];
      if (cid == nameId) break;
      let ck = this.node(cid).kind;
      if (ck == CST_R_ANNOTATION) {
        let an = this.lowerAnnotationCst(cid);
        if (an != null) {
          an.next = this.annPtr;
          this.annPtr = an;
        }
      } else if (ck == CST_R_MODIFIERS) {
        flags = flags | this.lowerModifiersCst(cid);
      } else if (this.tokIs(cid, TOK_KW_EXPORT)) {
        flags = flags | DECL_FLAG_EXPORT;
      } else if (this.tokIs(cid, TOK_KW_DECLARE)) {
        flags = flags | DECL_FLAG_DECLARE;
      } else if (this.tokIs(cid, TOK_KW_ASYNC)) {
        flags = flags | DECL_FLAG_ASYNC;
      } else if (this.tokIs(cid, TOK_KW_UNSAFE)) {
        flags = flags | DECL_FLAG_UNSAFE;
      } else if (this.tokIs(cid, TOK_KW_GET)) {
        flags = flags | DECL_FLAG_GETTER;
      } else if (this.tokIs(cid, TOK_KW_SET)) {
        flags = flags | DECL_FLAG_SETTER;
      } else if (this.tokIs(cid, TOK_KW_MACRO) || this.tokIs(cid, TOK_KW_FUNCTION)) {
        // marker keyword before name
      } else if (this.node(cid).firstChild < 0 && this.litEq(cid, "*" as usize)) {
        flags = flags | DECL_FLAG_GENERATOR;
      } else if (nameId < 0) {
        nameId = cid;
        break;
      } }
    }
    if (nameId >= 0) {
      fnNode.namePtr = this.textPtr(nameId);
      fnNode.nameLen = this.textLen(nameId);
    }
    let tpId = this.childByField(fnId, CST_F_TYPE_PARAMS);
    if (tpId >= 0) fnNode.left = this.lowerTypeParamsList(tpId);
    let paramsId = this.childByField(fnId, CST_F_PARAMS);
    if (paramsId >= 0) this.lowerParamListInto(paramsId, fnNode);
    let retId = this.childByField(fnId, CST_F_RETURN_TYPE);
    if (retId >= 0) fnNode.extra = this.lowerTypeRefCst(retId);
    let throwsId = this.childByField(fnId, CST_F_THROWS);
    if (throwsId >= 0) {
      let errTyId = this.childByField(throwsId, CST_F_ERROR_TYPE);
      if (errTyId >= 0) {
        fnNode.throwsType = this.lowerTypeRefCst(errTyId);
      } else {
        let tv = this.children(throwsId);
        for (let ti = 0; ti < tv.count; ti++) {
          unsafe { if (this.tokIs(tv.items[ti], TOK_KW_RETHROWS)) {
            flags = flags | DECL_FLAG_RETHROWS;
          } }
        }
      }
    }
    let whereId = this.childByField(fnId, CST_F_WHERE);
    if (whereId >= 0) this.applyWhereClauseBounds(whereId, fnNode.left);

    let contractHead: AstNode? = null;
    let contractTail: AstNode? = null;
    if (paramsId >= 0) {
      let paramReq = this.lowerParamContractsCst(paramsId);
      while (paramReq != null) {
        let nxtReq = paramReq.next;
        paramReq.next = null;
        if (contractTail == null) contractHead = paramReq;
        else contractTail.next = paramReq;
        contractTail = paramReq;
        paramReq = nxtReq;
      }
    }
    let implListId = this.childByField(fnId, CST_F_IMPLEMENTS);
    if (implListId >= 0) {
      let tlv = this.children(implListId);
      for (let ti = 0; ti < tlv.count; ti++) {
        unsafe { if (this.node(tlv.items[ti]).kind == CST_R_TYPE_REF) {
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
        } }
      }
    }
    for (let i = 0; i < cv.count; i++) {
      unsafe { let cid = cv.items[i];
      if (this.node(cid).kind == CST_R_SIG_CONTRACT_CLAUSE) {
        let cn = this.lowerSigContractClauseCst(cid);
        if (cn != null) {
          if (contractTail == null) contractHead = cn;
          else contractTail.next = cn;
          contractTail = cn;
        }
      } }
    }
    let bodyId = this.childByField(fnId, CST_F_BODY);
    if (bodyId >= 0) fnNode.right = this.lowerBlockCst(bodyId);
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
    fnNode.op = fnNode.op | flags;
    fnNode.extPtr = this.extPtr;
    fnNode.extLen = this.extLen;
    return fnNode;
  }

  lowerStructDeclCst(stId: i32): AstNode {
    let cv = this.children(stId);
    let dk = this.node(stId).kind;
    let isClass = dk == CST_R_CLASS_DECL;
    let isUnion = dk == CST_R_UNION_DECL;
    let sn = newNode(NodeKind.Class if isClass else NodeKind.Struct, 1, 1);
    this.setNodeSpan(sn, stId);
    let modId = this.childByField(stId, CST_F_MODIFIERS);
    if (modId >= 0) sn.op = this.lowerModifiersCst(modId) & (DECL_FLAG_EXPORT | DECL_FLAG_ABSTRACT);
    if (isUnion) sn.op = sn.op | DECL_FLAG_UNTAGGED_UNION;
    let nameId = this.childByField(stId, CST_F_NAME);
    if (nameId >= 0) {
      sn.namePtr = this.textPtr(nameId);
      sn.nameLen = this.textLen(nameId);
    }
    let tpId = this.childByField(stId, CST_F_TYPE_PARAMS);
    if (tpId >= 0) sn.left = this.lowerTypeParamsList(tpId);
    let baseId = this.childByField(stId, CST_F_BASE);
    if (baseId >= 0) sn.right = this.lowerTypeRefCst(baseId);
    let whereId = this.childByField(stId, CST_F_WHERE);
    if (whereId >= 0) this.applyWhereClauseBounds(whereId, sn.left);
    let implListId = this.childByField(stId, CST_F_IMPLEMENTS);
    if (implListId >= 0) {
      let tlv = this.children(implListId);
      let tailImpl: AstNode? = null;
      for (let ti = 0; ti < tlv.count; ti++) {
        unsafe { if (this.node(tlv.items[ti]).kind == CST_R_TYPE_REF) {
          let implTy = this.lowerTypeRefCst(tlv.items[ti]);
          if (implTy != null) {
            if (tailImpl == null) sn.typeNode = implTy;
            else tailImpl.next = implTy;
            tailImpl = implTy;
          }
        } }
      }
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
    for (let i = 0; i < cv.count; i++) {
      unsafe { let cid = cv.items[i];
      let ck = this.node(cid).kind;
      if (ck == CST_R_FN_DECL || ck == CST_R_METHOD_DECL) {
        this.annPtr = null; this.extPtr = 0; this.extLen = 0;
        appendChild(sn, this.lowerFnDeclCst(cid));
      } else if (ck == CST_R_REQUIRE_STMT) {
        appendChild(sn, this.lowerContractStmtCst(cid, CONTRACT_REQUIRE));
      } else if (ck == CST_R_FIELD_DECL) {
        let fv = this.children(cid);
        this.collectTopAnnotations(fv, 0);
        let fModId = this.childByField(cid, CST_F_MODIFIERS);
        let fieldFlags = this.lowerModifiersCst(fModId) if fModId >= 0 else 0;
        let fNameId = this.childByField(cid, CST_F_NAME);
        if (fNameId >= 0) {
          let fn2 = newNode(NodeKind.Field, 1, 1);
          this.setNodeSpan(fn2, cid);
          fn2.op = fieldFlags;
          fn2.namePtr = this.textPtr(fNameId);
          fn2.nameLen = this.textLen(fNameId);
          if (this.annPtr != null) fn2.extra = this.annPtr;
          let fTyId = this.childByField(cid, CST_F_TYPE);
          if (fTyId >= 0) fn2.typeNode = this.lowerTypeRefCst(fTyId);
          let fValId = this.childByField(cid, CST_F_VALUE);
          if (fValId >= 0) fn2.right = this.lowerExprCst(fValId);
          for (let bi = 0; bi < fv.count; bi++) {
            if (this.node(fv.items[bi]).kind == CST_R_MMIO_FIELD_DECL) {
              appendChild(fn2, this.lowerMmioFieldCst(fv.items[bi]));
            }
          }
          appendChild(sn, fn2);
        }
      } }
    }
    this.annPtr = savedAnn;
    this.extPtr = savedExtPtr;
    this.extLen = savedExtLen;
    return sn;
  }

  lowerMmioFieldCst(fId: i32): AstNode {
    let fn2 = newNode(NodeKind.MmioField, 1, 1);
    this.setNodeSpan(fn2, fId);
    let nameId = this.childByField(fId, CST_F_NAME);
    if (nameId >= 0) {
      fn2.namePtr = this.textPtr(nameId);
      fn2.nameLen = this.textLen(nameId);
    }
    let tyId = this.childByField(fId, CST_F_TYPE);
    if (tyId >= 0) {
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
    let loId = this.childByField(fId, CST_F_LO);
    let hiId = this.childByField(fId, CST_F_HI);
    let lo = this.parseInt(loId) if loId >= 0 else 0;
    let hi = this.parseInt(hiId) if hiId >= 0 else 0;
    fn2.intVal = lo;
    fn2.op = (hi - lo) if (hiId >= 0 && hi > lo) else 1;
    return fn2;
  }

  lowerMmioRegCst(rId: i32): AstNode {
    let rv = this.children(rId);
    let rn = newNode(NodeKind.MmioReg, 1, 1);
    this.setNodeSpan(rn, rId);
    let nameId = this.childByField(rId, CST_F_NAME);
    if (nameId >= 0) {
      rn.namePtr = this.textPtr(nameId);
      rn.nameLen = this.textLen(nameId);
    }
    let tyId = this.childByField(rId, CST_F_TYPE);
    if (tyId >= 0) rn.typeNode = this.lowerTypeRefCst(tyId);
    let offId = this.childByField(rId, CST_F_OFFSET);
    if (offId >= 0) rn.intVal = this.parseInt(offId);
    let accId = this.childByField(rId, CST_F_ACCESS);
    if (accId >= 0) {
      let av = this.children(accId);
      if (av.count > 0) {
        unsafe { let aid = av.items[0];
        if (this.tokIs(aid, TOK_KW_RO)) rn.op = 1;
        else if (this.tokIs(aid, TOK_KW_WO)) rn.op = 2;
        else rn.op = 0; }
      }
    }
    for (let k = 0; k < rv.count; k++) {
      unsafe { let cid = rv.items[k];
      if (this.node(cid).kind == CST_R_MMIO_FIELD_DECL) {
        appendChild(rn, this.lowerMmioFieldCst(cid));
      } }
    }
    return rn;
  }

  lowerMmioDeclCst(mId: i32): AstNode {
    let mv = this.children(mId);
    let mn = newNode(NodeKind.Mmio, 1, 1);
    this.setNodeSpan(mn, mId);
    let modId = this.childByField(mId, CST_F_MODIFIERS);
    if (modId >= 0) mn.op = this.lowerModifiersCst(modId) & DECL_FLAG_EXPORT;
    let nameId = this.childByField(mId, CST_F_NAME);
    if (nameId >= 0) {
      mn.namePtr = this.textPtr(nameId);
      mn.nameLen = this.textLen(nameId);
    }
    let baseId = this.childByField(mId, CST_F_BASE);
    if (baseId >= 0) {
      mn.intVal = 1;
      mn.intVal64 = this.parseInt64(baseId);
    }
    for (let k = 0; k < mv.count; k++) {
      unsafe { let cid = mv.items[k];
      if (this.node(cid).kind == CST_R_MMIO_REG_DECL) {
        appendChild(mn, this.lowerMmioRegCst(cid));
      } }
    }
    return mn;
  }

  lowerTopDeclCst(topId: i32): AstNode? {
    let cv = this.children(topId);
    let i = this.collectTopAnnotations(cv, 0);
    if (i >= cv.count) return null;
    unsafe { let dId = cv.items[i];
    let dk = this.node(dId).kind;

    switch (dk) {
      case CST_R_FN_DECL:
      case CST_R_MACRO_FN_DECL:
        return this.lowerFnDeclCst(dId);
      case CST_R_TEST_DECL: {
        let tn = newNode(NodeKind.SymBlock, 1, 1);
        this.setNodeSpan(tn, dId);
        tn.extPtr = "test" as usize;
        tn.extLen = 4;
        let nameId = this.childByField(dId, CST_F_NAME);
        if (nameId >= 0) {
          let lenOut = (this.lcBuf + 20) as i32*;
          tn.namePtr = this.unquote(nameId, lenOut);
          tn.nameLen = lenOut[0];
        }
        let bodyId = this.childByField(dId, CST_F_BODY);
        if (bodyId >= 0) appendChild(tn, this.lowerBlockCst(bodyId));
        return tn;
      }
      case CST_R_STRUCT_DECL:
      case CST_R_UNION_DECL:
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
        let hasFrom = false;
        for (let j = 0; j < iv.count; j++) {
          if (this.tokIs(iv.items[j], TOK_KW_FROM)) { hasFrom = true; break; }
        }
        let itemsId = this.childByField(dId, CST_F_ITEMS);
        if (itemsId >= 0) {
          let lv = this.children(itemsId);
          for (let k = 0; k < lv.count; k++) {
            let sid = lv.items[k];
            let sk = this.node(sid).kind;
            if (sk == CST_R_IMPORT_SPEC || sk == CST_R_REEXPORT_SPEC) {
              let specNameId = this.childByField(sid, CST_F_NAME);
              let specAliasId = this.childByField(sid, CST_F_ALIAS);
              if (specNameId >= 0) {
                let an = newNode(NodeKind.Prop, 1, 1);
                an.extPtr = this.textPtr(specNameId);
                an.extLen = this.textLen(specNameId);
                if (specAliasId >= 0) {
                  an.namePtr = this.textPtr(specAliasId);
                  an.nameLen = this.textLen(specAliasId);
                } else {
                  an.namePtr = 0;
                  an.nameLen = 0;
                }
                appendChild(imp, an);
              }
            }
          }
        }
        let aliasId = this.childByField(dId, CST_F_ALIAS);
        if (hasFrom && aliasId >= 0) {
          imp.intVal = 2;
          imp.extPtr = this.textPtr(aliasId);
          imp.extLen = this.textLen(aliasId);
        }
        let pathId = this.childByField(dId, CST_F_PATH);
        if (pathId >= 0) {
          let pk = this.node(pathId).kind;
          if (pk == LEX_STR) {
            let lenOut = (this.lcBuf + 20) as i32*;
            imp.namePtr = this.unquote(pathId, lenOut);
            imp.nameLen = lenOut[0];
          } else if (pk == CST_R_IMPORT_SCOPED_PATH) {
            let scopeId = this.childByField(pathId, CST_F_SCOPE);
            let pkgId = this.childByField(pathId, CST_F_PKG);
            if (scopeId >= 0 && pkgId >= 0) {
              let sPtr = this.textPtr(scopeId);
              let sLen = this.textLen(scopeId);
              let pPtr: usize = 0;
              let pLen: i32 = 0;
              if (this.node(pkgId).kind == LEX_STR) {
                let lenOut = (this.lcBuf + 20) as i32*;
                pPtr = this.unquote(pkgId, lenOut);
                pLen = lenOut[0];
              } else {
                pPtr = this.textPtr(pkgId);
                pLen = this.textLen(pkgId);
              }
              let total = sLen + 1 + pLen;
              let buf = alloc((total + 1) as isize) as u8*;
              copyBytes(buf as usize, sPtr, sLen as usize);
              buf[sLen as isize] = ':' as u8;
              copyBytes((buf as usize) + ((sLen + 1) as usize), pPtr, pLen as usize);
              buf[total as isize] = 0 as u8;
              imp.namePtr = buf as usize;
              imp.nameLen = total;
              if (!hasFrom && dk == CST_R_IMPORT_DECL) {
                imp.intVal = 2;
                if (aliasId >= 0) {
                  imp.extPtr = this.textPtr(aliasId);
                  imp.extLen = this.textLen(aliasId);
                } else {
                  imp.extPtr = pPtr;
                  imp.extLen = pLen;
                }
              }
            }
          } else if (pk == LEX_IDENT) {
            let idPtr = this.textPtr(pathId);
            let idLen = this.textLen(pathId);
            imp.namePtr = idPtr;
            imp.nameLen = idLen;
            if (!hasFrom && dk == CST_R_IMPORT_DECL) {
              imp.intVal = 2;
              if (aliasId >= 0) {
                imp.extPtr = this.textPtr(aliasId);
                imp.extLen = this.textLen(aliasId);
              } else {
                imp.extPtr = idPtr;
                imp.extLen = idLen;
              }
            }
          }
        }
        return imp;
      }
      case CST_R_NEWTYPE_DECL:
      case CST_R_TYPE_ALIAS_DECL: {
        let nt = newNode(NodeKind.Newtype, 1, 1);
        this.setNodeSpan(nt, dId);
        nt.intVal = 1 if dk == CST_R_TYPE_ALIAS_DECL else 0;
        let modId = this.childByField(dId, CST_F_MODIFIERS);
        if (modId >= 0) nt.op = this.lowerModifiersCst(modId) & DECL_FLAG_EXPORT;
        let nameId = this.childByField(dId, CST_F_NAME);
        if (nameId >= 0) {
          nt.namePtr = this.textPtr(nameId);
          nt.nameLen = this.textLen(nameId);
        }
        let targetId = this.childByField(dId, CST_F_TARGET if dk == CST_R_TYPE_ALIAS_DECL else CST_F_BASE);
        if (targetId >= 0) nt.typeNode = this.lowerTypeRefCst(targetId);
        let predId = this.childByField(dId, CST_F_PREDICATE);
        if (predId >= 0) nt.right = this.lowerExprCst(predId);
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
        let modId = this.childByField(dId, CST_F_MODIFIERS);
        if (modId >= 0) en.op = this.lowerModifiersCst(modId) & DECL_FLAG_EXPORT;
        let nameId = this.childByField(dId, CST_F_NAME);
        if (nameId >= 0) {
          en.namePtr = this.textPtr(nameId);
          en.nameLen = this.textLen(nameId);
        }
        let tpId = this.childByField(dId, CST_F_TYPE_PARAMS);
        if (tpId >= 0) en.left = this.lowerTypeParamsList(tpId);
        if (this.annPtr != null) en.extra = this.annPtr;
        for (let k = 0; k < ev.count; k++) {
          let vId = ev.items[k];
          if (this.node(vId).kind == CST_R_ENUM_VARIANT) {
            let vNameId = this.childByField(vId, CST_F_NAME);
            if (vNameId >= 0) {
              let vn = newNode(NodeKind.Prop, 1, 1);
              this.setNodeSpan(vn, vId);
              vn.namePtr = this.textPtr(vNameId);
              vn.nameLen = this.textLen(vNameId);
              let valId = this.childByField(vId, CST_F_VALUE);
              if (valId >= 0) vn.right = this.lowerExprCst(valId);
              let vv = this.children(vId);
              for (let m = 0; m < vv.count; m++) {
                let fId = vv.items[m];
                let mk = this.node(fId).kind;
                if (mk == CST_R_ENUM_VARIANT_FIELD) {
                  let fn2 = newNode(NodeKind.Field, 1, 1);
                  this.setNodeSpan(fn2, fId);
                  let fnNameId = this.childByField(fId, CST_F_NAME);
                  if (fnNameId >= 0) {
                    fn2.namePtr = this.textPtr(fnNameId);
                    fn2.nameLen = this.textLen(fnNameId);
                  }
                  let fnTyId = this.childByField(fId, CST_F_TYPE);
                  if (fnTyId >= 0) fn2.typeNode = this.lowerTypeRefCst(fnTyId);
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
        let modId = this.childByField(dId, CST_F_MODIFIERS);
        if (modId >= 0) tr.op = this.lowerModifiersCst(modId) & DECL_FLAG_EXPORT;
        let nameId = this.childByField(dId, CST_F_NAME);
        if (nameId >= 0) {
          tr.namePtr = this.textPtr(nameId);
          tr.nameLen = this.textLen(nameId);
        }
        let tpId = this.childByField(dId, CST_F_TYPE_PARAMS);
        if (tpId >= 0) tr.left = this.lowerTypeParamsList(tpId);
        let paramsId = this.childByField(dId, CST_F_PARAMS);
        if (paramsId >= 0) {
          tr.op = tr.op | DECL_FLAG_CALLABLE;
          this.lowerParamListInto(paramsId, tr);
        }
        let retId = this.childByField(dId, CST_F_RETURN_TYPE);
        if (retId >= 0) tr.extra = this.lowerTypeRefCst(retId);
        let throwsId = this.childByField(dId, CST_F_THROWS);
        if (throwsId >= 0) {
          let errTyId = this.childByField(throwsId, CST_F_ERROR_TYPE);
          if (errTyId >= 0) {
            tr.throwsType = this.lowerTypeRefCst(errTyId);
          } else {
            let thv = this.children(throwsId);
            for (let ti = 0; ti < thv.count; ti++) {
              if (this.tokIs(thv.items[ti], TOK_KW_RETHROWS)) {
                tr.op = tr.op | DECL_FLAG_RETHROWS;
              }
            }
          }
        }
        let savedAnn = this.annPtr;
        let savedExtPtr = this.extPtr;
        let savedExtLen = this.extLen;
        let tailBase: AstNode? = null;
        let extListId = this.childByField(dId, CST_F_EXTENDS);
        if (extListId >= 0) {
          let tlv = this.children(extListId);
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
        }
        for (let k = 0; k < tv.count; k++) {
          let tid = tv.items[k];
          let tk = this.node(tid).kind;
          if (this.litEq(tid, "(" as usize)) {
            tr.op = tr.op | DECL_FLAG_CALLABLE;
          } else if (tk == CST_R_SIG_CONTRACT_CLAUSE) {
            let cn = this.lowerSigContractClauseCst(tid);
            if (cn != null) {
              if (tailBase == null) tr.typeNode = cn;
              else tailBase.next = cn;
              tailBase = cn;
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
        let extraTail: AstNode = im;
        let modId = this.childByField(dId, CST_F_MODIFIERS);
        if (modId >= 0) im.op = this.lowerModifiersCst(modId) & DECL_FLAG_EXPORT;
        let tpCstId = this.childByField(dId, CST_F_TYPE_PARAMS);
        if (tpCstId >= 0) im.left = this.lowerTypeParamsList(tpCstId);
        let targetTyCstId = this.childByField(dId, CST_F_TARGET);
        if (targetTyCstId >= 0) im.typeNode = this.lowerTypeRefCst(targetTyCstId);
        let implListId = this.childByField(dId, CST_F_IMPLEMENTS);
        if (implListId >= 0) {
          let tv = this.children(implListId);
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
        }
        let whereId = this.childByField(dId, CST_F_WHERE);
        if (whereId >= 0) this.applyWhereClauseBounds(whereId, im.left);
        let savedAnn = this.annPtr;
        let savedExtPtr = this.extPtr;
        let savedExtLen = this.extLen;
        for (let j = 0; j < ev.count; j++) {
          let ck = this.node(ev.items[j]).kind;
          if (ck == CST_R_FN_DECL || ck == CST_R_METHOD_DECL) {
            this.annPtr = null; this.extPtr = 0; this.extLen = 0;
            appendChild(im, this.lowerFnDeclCst(ev.items[j]));
          }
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
        let modId = this.childByField(dId, CST_F_MODIFIERS);
        if (modId >= 0) gn.op = this.lowerModifiersCst(modId) & DECL_FLAG_EXPORT;
        for (let j = 0; j < gv.count; j++) {
          if (this.tokIs(gv.items[j], TOK_KW_CONST)) { gn.intVal = 1; break; }
        }
        let nameId = this.childByField(dId, CST_F_NAME);
        if (nameId >= 0) {
          gn.namePtr = this.textPtr(nameId);
          gn.nameLen = this.textLen(nameId);
        }
        let tyId = this.childByField(dId, CST_F_TYPE);
        if (tyId >= 0) gn.typeNode = this.lowerTypeRefCst(tyId);
        let valId = this.childByField(dId, CST_F_VALUE);
        if (valId >= 0) gn.right = this.lowerExprCst(valId);
        if (this.annPtr != null) gn.extra = this.annPtr;
        return gn;
      }
      case CST_R_META_DECL: {
        let mn = newNode(NodeKind.Metaclass, 1, 1);
        this.setNodeSpan(mn, dId);
        let modId = this.childByField(dId, CST_F_MODIFIERS);
        if (modId >= 0) mn.op = this.lowerModifiersCst(modId) & DECL_FLAG_EXPORT;
        let nameId = this.childByField(dId, CST_F_NAME);
        if (nameId >= 0) {
          mn.namePtr = this.textPtr(nameId);
          mn.nameLen = this.textLen(nameId);
        }
        if (this.annPtr != null) mn.extra = this.annPtr;
        let baseId = this.childByField(dId, CST_F_BASE);
        if (baseId >= 0) mn.left = this.lowerTypeRefCst(baseId);
        let bodyId = this.childByField(dId, CST_F_BODY);
        if (bodyId >= 0) this.lowerRecordBodyInto(bodyId, mn);
        return mn;
      }
      case CST_R_ENTITY_DECL: {
        let en = newNode(NodeKind.Entity, 1, 1);
        this.setNodeSpan(en, dId);
        let modId = this.childByField(dId, CST_F_MODIFIERS);
        if (modId >= 0) en.op = this.lowerModifiersCst(modId) & DECL_FLAG_EXPORT;
        let metaId = this.childByField(dId, CST_F_METACLASS);
        if (metaId >= 0) {
          let metaTy = newNode(NodeKind.TypeNamed, 1, 1);
          this.setNodeSpan(metaTy, metaId);
          metaTy.namePtr = this.textPtr(metaId);
          metaTy.nameLen = this.textLen(metaId);
          en.typeNode = metaTy;
        }
        let nameId = this.childByField(dId, CST_F_NAME);
        if (nameId >= 0) {
          en.namePtr = this.textPtr(nameId);
          en.nameLen = this.textLen(nameId);
        }
        if (this.annPtr != null) en.extra = this.annPtr;
        let baseId = this.childByField(dId, CST_F_BASE);
        if (baseId >= 0) en.left = this.lowerTypeRefCst(baseId);
        let bodyId = this.childByField(dId, CST_F_BODY);
        if (bodyId >= 0) this.lowerRecordBodyInto(bodyId, en);
        return en;
      }
      case CST_R_PREFIX_DECL:
        return this.lowerPrefixDeclCst(dId);
      case CST_R_COMPTIME_IF_STMT:
        return this.lowerIfStmtCst(dId);
      case CST_R_IF_STMT:
      case CST_R_WHILE_STMT:
      case CST_R_FOR_STMT:
      case CST_R_SYNC_STMT:
      case CST_R_UNSAFE_STMT:
      case CST_R_RETURN_STMT:
      case CST_R_YIELD_STMT:
        return this.lowerStmtCst(dId);
      case CST_R_SWITCH_STMT: {
        let sw = this.lowerStmtCst(dId);
        let ap = this.annPtr;
        while (ap != null) {
          if (ap.nameLen == 8 && bytesSliceEqual(ap.namePtr, 8, "threaded" as usize, 8)) {
            if (sw != null && sw.kind == NodeKind.Block) sw.op = sw.op | BLOCK_FLAG_THREADED;
            break;
          }
          ap = ap.next;
        }
        return sw;
      }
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
    } }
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
    case NodeKind.SyncStmt:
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
  invalidateAppendChildCache();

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

export function lowerGlrCstToAst(arena: CstArena, rootId: i32, srcPtr: usize): AstNode {
  glrResetLowerErrors();
  let _scGuard = new ScratchGuard(0);
  unsafe { let ctx = (scratchAlloc(sizeof(CstLoweringContext))) as CstLoweringContext;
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
  let absCap = a.nodeCount if a.nodeCount > 1 else 1;
  let absBuf = scratchAlloc((absCap as usize) * 4usize) as i32*;
  ctx.absStartsPtr = absBuf;
  if (rootId >= 0) {
    a.fillAbsStarts(rootId, absBuf);
  }
  let maxOff = a.srcLen;
  if (rootId >= 0) {
    let rEnd = ctx.nodeEnd(rootId);
    if (rEnd > maxOff) maxOff = rEnd;
  }
  ctx.buildLineStarts(maxOff);
  let prog = newNode(NodeKind.Program, 1, 1);
  if (rootId >= 0) {
    ctx.lowerTopDeclsInto(rootId, prog);
  }
  return prog; }
}

