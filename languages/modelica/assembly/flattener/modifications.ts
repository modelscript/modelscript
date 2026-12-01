// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { atomicChunkAlloc } from "../arena";
import { ChunkedUint32Array, createChunkedUint32Array, SourceTextView } from "../array";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import {
  FLAG_MOD_FINAL,
  FLAG_MOD_EACH,
  FLAG_MOD_REDECLARE,
  FLAG_MOD_REPLACEABLE,
  EXPR_BREAK_SENTINEL,
  EXPR_BREAK_COMPONENT_SENTINEL,
  MOD_ENTRY_SLOTS,
  MOD_ENTRY_MASK,
} from "./constants";
import { isActiveUtf16, nextModEntryIdx, getModEntryBuf, setModEntryBuf } from "./state";
import {
  locIsNull,
  locType,
  locLen,
  locByteLen,
  locBytes,
  locFirstChild,
  locNextSibling,
  locFirstNonEmptyChild,
  locFindChild,
  locFindDescendant,
  locIntern,
  locInternCompact,
  locMatches,
  locChildCount,
} from "./cst";
import { findDotInStringPool, internPoolSlice, internStaticString } from "./strings";
import { findCompositionLoc } from "./cst-lookup";
import { WasmExprVisitor } from "./expr-visitor";
import { ModelicaFlattener } from "./kernel";

export function modHasEach(modLoc: u64): bool {
  if (locIsNull(modLoc)) return false;
  let ch = locFirstChild(modLoc);
  while (!locIsNull(ch)) {
    if (locMatches(ch, "each")) return true;
    ch = locNextSibling(ch);
  }
  return false;
}

export function findFieldBindingInClassMod(classModLoc: u64, fieldNameId: u32, pool: ArenaStringPool, depth: i32 = 64): u64 {
  if (locIsNull(classModLoc) || fieldNameId == 0 || depth <= 0) return 0;
  let arg = locFirstChild(classModLoc);
  while (!locIsNull(arg)) {
    let t = locType(arg);
    if (t == SyntaxType.ELEMENT_MODIFICATION) {
      let nameLoc = locFindChild(arg, SyntaxType.NAME);
      if (locIsNull(nameLoc)) nameLoc = locFindChild(arg, SyntaxType.IDENTIFIER);
      if (locIsNull(nameLoc)) nameLoc = locFindDescendant(arg, SyntaxType.NAME);
      if (!locIsNull(nameLoc) && locIntern(pool, nameLoc) == fieldNameId) {
        let mod = locFindChild(arg, SyntaxType.MODIFICATION);
        if (locIsNull(mod)) mod = locFindDescendant(arg, SyntaxType.MODIFICATION);
        return findBindingExpressionLoc(mod);
      }
    } else if (
      t != SyntaxType.CLASS_MODIFICATION &&
      t != SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION &&
      t != SyntaxType.MODIFICATION &&
      t != SyntaxType.EXPRESSION
    ) {
      let sub = findFieldBindingInClassMod(arg, fieldNameId, pool, depth - 1);
      if (!locIsNull(sub)) return sub;
    }
    arg = locNextSibling(arg);
  }
  return 0;
}

export function locMatchesTrimmed(loc: u64, str: string): boolean {
  let len = locByteLen(loc);
  if (len == 0) return str.length == 0;
  let text = SourceTextView.at(locBytes(loc), len, isActiveUtf16());
  let start: u32 = 0;
  let end: u32 = text.charCount;
  while (start < end && text.charAt(start) <= 32) start++;
  while (end > start && text.charAt(end - 1) <= 32) end--;
  let wantLen = str.length as u32;
  if ((end - start) != wantLen) return false;
  for (let i: u32 = 0; i < wantLen; i++) {
    if (text.charAt(start + i) != (str.charCodeAt(i as i32) as u32)) return false;
  }
  return true;
}

export function classModHasEvaluateTrue(nodeLoc: u64, depth: i32 = 16): boolean {
  if (locIsNull(nodeLoc) || depth <= 0) return false;
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    if (locLen(ch) > 0) {
      let ct = locType(ch);
      if (ct == SyntaxType.ELEMENT_MODIFICATION) {
        let nameLoc = locFindChild(ch, SyntaxType.NAME);
        if (locIsNull(nameLoc)) nameLoc = locFindDescendant(ch, SyntaxType.NAME);
        if (locIsNull(nameLoc)) nameLoc = locFindDescendant(ch, SyntaxType.IDENTIFIER);
        if (!locIsNull(nameLoc) && locMatchesTrimmed(nameLoc, "Evaluate")) {
          let mod = locFindChild(ch, SyntaxType.MODIFICATION);
          if (locIsNull(mod)) mod = locFindDescendant(ch, SyntaxType.MODIFICATION);
          let bExpr = findBindingExpressionLoc(mod);
          if (!locIsNull(bExpr) && locMatchesTrimmed(bExpr, "true")) {
            return true;
          }
        }
      } else if (ct != SyntaxType.CLASS_MODIFICATION && ct != SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION) {
        if (classModHasEvaluateTrue(ch, depth - 1)) return true;
      }
    }
    ch = locNextSibling(ch);
  }
  return false;
}

export function hasEvaluateTrueAnnotation(descLoc: u64, clauseLoc: u64 = 0): boolean {
  for (let pass: i32 = 0; pass < 2; pass++) {
    let curDesc = pass == 0 ? descLoc : (!locIsNull(clauseLoc) ? locFindChild(clauseLoc, SyntaxType.DESCRIPTION) : 0);
    if (locIsNull(curDesc)) continue;
    let ann = locFindChild(curDesc, SyntaxType.ANNOTATION_CLAUSE);
    if (locIsNull(ann)) ann = locFindDescendant(curDesc, SyntaxType.ANNOTATION_CLAUSE);
    if (locIsNull(ann)) continue;
    let classMod = locFindChild(ann, SyntaxType.CLASS_MODIFICATION);
    if (locIsNull(classMod)) classMod = locFindDescendant(ann, SyntaxType.CLASS_MODIFICATION);
    if (!locIsNull(classMod) && classModHasEvaluateTrue(classMod, 16)) {
      return true;
    }
  }
  return false;
}

export function findBindingExpressionLoc(modLoc: u64): u64 {
  if (locIsNull(modLoc)) return 0;
  let selfType = locType(modLoc);
  if (
    selfType == SyntaxType.CLASS_MODIFICATION ||
    selfType == SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION ||
    selfType == SyntaxType.ARGUMENT_LIST ||
    selfType == SyntaxType.ARGUMENT
  ) {
    return 0;
  }
  if (selfType == SyntaxType.MODIFICATION_EXPRESSION || selfType == SyntaxType.EXPRESSION || selfType == SyntaxType.PRIMARY) {
    if (selfType == SyntaxType.MODIFICATION_EXPRESSION) {
      let inner = locFirstNonEmptyChild(modLoc);
      if (!locIsNull(inner)) return inner;
    }
    return modLoc;
  }
  let ch = locFirstChild(modLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (
      t == SyntaxType.CLASS_MODIFICATION ||
      t == SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION ||
      t == SyntaxType.ARGUMENT_LIST ||
      t == SyntaxType.ARGUMENT
    ) {
      ch = locNextSibling(ch);
      continue;
    }
    if (t == SyntaxType.MODIFICATION_EXPRESSION || t == SyntaxType.EXPRESSION || t == SyntaxType.PRIMARY) {
      if (t == SyntaxType.MODIFICATION_EXPRESSION) {
        let inner = locFirstNonEmptyChild(ch);
        if (!locIsNull(inner)) return inner;
      }
      return ch;
    }
    let found = findBindingExpressionLoc(ch);
    if (!locIsNull(found)) return found;
    ch = locNextSibling(ch);
  }
  return 0;
}

export function findClassModificationLoc(modLoc: u64): u64 {
  if (locIsNull(modLoc)) return 0;
  let t = locType(modLoc);
  if (t == SyntaxType.CLASS_MODIFICATION || t == SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION) return modLoc;
  if (t == SyntaxType.EXTENDS_CLAUSE) {
    let extMod = locFindDescendant(modLoc, SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION);
    if (!locIsNull(extMod)) return extMod;
  }
  let res = locFindChild(modLoc, SyntaxType.CLASS_MODIFICATION);
  if (locIsNull(res)) res = locFindChild(modLoc, SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION);
  if (locIsNull(res)) res = locFindDescendant(modLoc, SyntaxType.CLASS_MODIFICATION);
  if (locIsNull(res)) res = locFindDescendant(modLoc, SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION);
  return res;
}


export function populateRedeclareLoc(env: ModificationEnvironment, redeclLoc: u64, pool: ArenaStringPool, exprVisitor: WasmExprVisitor, isFinalMod: boolean, isEachMod: boolean, isInherited: boolean): void {
  let ch = locFirstChild(redeclLoc);
  while (!locIsNull(ch)) {
    let ct = locType(ch);
    if (locMatches(ch, "final") || ct == SyntaxType.TOKEN_FINAL) isFinalMod = true;
    else if (locMatches(ch, "each") || ct == SyntaxType.TOKEN_EACH) isEachMod = true;
    ch = locNextSibling(ch);
  }

  // Case 1: redeclare of a component (COMPONENT_CLAUSE1 or COMPONENT_CLAUSE)
  let compClause = locFindChild(redeclLoc, SyntaxType.COMPONENT_CLAUSE1);
  if (locIsNull(compClause)) compClause = locFindDescendant(redeclLoc, SyntaxType.COMPONENT_CLAUSE1);
  if (locIsNull(compClause)) compClause = locFindDescendant(redeclLoc, SyntaxType.COMPONENT_CLAUSE);
  if (!locIsNull(compClause)) {
    let typeSpecLoc = locFindDescendant(compClause, SyntaxType.TYPE_SPECIFIER);
    let declLoc = locFindDescendant(compClause, SyntaxType.DECLARATION);
    if (locIsNull(declLoc)) declLoc = locFindDescendant(compClause, SyntaxType.COMPONENT_DECLARATION1);
    if (locIsNull(declLoc)) declLoc = locFindDescendant(compClause, SyntaxType.COMPONENT_DECLARATION);
    if (!locIsNull(typeSpecLoc) && !locIsNull(declLoc)) {
      let idLoc = locFirstNonEmptyChild(declLoc);
      if (!locIsNull(idLoc)) {
        let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
        if (!locIsNull(innerId)) idLoc = innerId;
        let compNameId = locIntern(pool, idLoc);
        let newTypeId = locIntern(pool, typeSpecLoc);
        if (
          isInherited &&
          compNameId != 0 &&
          exprVisitor.scopeStackPtr != 0 &&
          changetype<ScopeStack>(exprVisitor.scopeStackPtr).lookupRedeclareCurrentPrefix(compNameId) != 0
        ) {
          return;
        }
        if (compNameId != 0 && newTypeId != 0) {
          env.bindRedeclarePath(pool, compNameId, newTypeId, 0xffffffff, isFinalMod, isEachMod);
        }
        let modLoc = locFindDescendant(declLoc, SyntaxType.MODIFICATION);
        if (!locIsNull(modLoc)) {
          let exprLoc = findBindingExpressionLoc(modLoc);
          if (!locIsNull(exprLoc)) {
            let valExprId = exprVisitor.visitLoc(exprLoc);
            if (valExprId != 0xffffffff) {
              env.bindPath(pool, compNameId, valExprId, isFinalMod, isEachMod);
            }
          }
          let subModLoc = findClassModificationLoc(modLoc);
          if (!locIsNull(subModLoc)) {
            let childEnvPtr = env.lookupNested(compNameId);
            if (childEnvPtr == 0) {
              let parentChildPtr: u32 = 0;
              if (env.parentEnvPtr != 0) {
                parentChildPtr = changetype<ModificationEnvironment>(env.parentEnvPtr).lookupNested(compNameId);
              }
              childEnvPtr = ModificationEnvironment.create(parentChildPtr);
              env.bindNested(compNameId, childEnvPtr, isFinalMod, isEachMod);
            }
            populateEnvRecursive(changetype<ModificationEnvironment>(childEnvPtr), subModLoc, pool, exprVisitor, isInherited);
          }
        }
        let constrLoc = locFindDescendant(redeclLoc, SyntaxType.CONSTRAINING_CLAUSE);
        if (!locIsNull(constrLoc)) {
          let constrModLoc = findClassModificationLoc(constrLoc);
          if (!locIsNull(constrModLoc)) {
            let childEnvPtr = env.lookupNested(compNameId);
            if (childEnvPtr == 0) {
              let parentChildPtr: u32 = 0;
              if (env.parentEnvPtr != 0) {
                parentChildPtr = changetype<ModificationEnvironment>(env.parentEnvPtr).lookupNested(compNameId);
              }
              childEnvPtr = ModificationEnvironment.create(parentChildPtr);
              env.bindNested(compNameId, childEnvPtr, isFinalMod, isEachMod);
            }
            populateEnvRecursive(changetype<ModificationEnvironment>(childEnvPtr), constrModLoc, pool, exprVisitor, isInherited);
          }
        }
      }
    }
    return;
  }

  // Case 2: redeclare of a class/type (SHORT_CLASS_DEFINITION or CLASS_DEFINITION)
  let shortDef = locFindChild(redeclLoc, SyntaxType.SHORT_CLASS_DEFINITION);
  if (locIsNull(shortDef)) shortDef = locFindDescendant(redeclLoc, SyntaxType.SHORT_CLASS_DEFINITION);
  if (locIsNull(shortDef)) shortDef = locFindDescendant(redeclLoc, SyntaxType.CLASS_DEFINITION);
  if (!locIsNull(shortDef)) {
    let specLoc = locFindChild(shortDef, SyntaxType.SHORT_CLASS_SPECIFIER);
    if (locIsNull(specLoc)) specLoc = locFindDescendant(shortDef, SyntaxType.SHORT_CLASS_SPECIFIER);
    if (locIsNull(specLoc)) specLoc = locFindDescendant(shortDef, SyntaxType.CLASS_SPECIFIER);
    if (!locIsNull(specLoc)) {
      let classIdLoc = locFirstNonEmptyChild(specLoc);
      while (!locIsNull(classIdLoc) && locType(classIdLoc) != SyntaxType.IDENTIFIER && locType(classIdLoc) != SyntaxType.TOKEN_IDENTIFIER_ALT) {
        let inner = locFindDescendant(classIdLoc, SyntaxType.IDENTIFIER);
        if (!locIsNull(inner)) {
          classIdLoc = inner;
          break;
        }
        classIdLoc = locNextSibling(classIdLoc);
      }
      let targetSpecLoc = locFindDescendant(specLoc, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(targetSpecLoc)) targetSpecLoc = locFindDescendant(specLoc, SyntaxType.NAME);
      if (!locIsNull(classIdLoc) && !locIsNull(targetSpecLoc)) {
        let oldClassId = locIntern(pool, classIdLoc);
        let newClassId = locIntern(pool, targetSpecLoc);
        if (
          isInherited &&
          oldClassId != 0 &&
          exprVisitor.scopeStackPtr != 0 &&
          changetype<ScopeStack>(exprVisitor.scopeStackPtr).lookupRedeclare(oldClassId) != 0
        ) {
          return;
        }
        if (newClassId != 0 && exprVisitor.scopeStackPtr != 0) {
          let ssR = changetype<ScopeStack>(exprVisitor.scopeStackPtr);
          let resolvedOuter = ssR.lookupRedeclare(newClassId);
          if (resolvedOuter == 0) resolvedOuter = ssR.lookupRedeclarePath(pool, newClassId);
          if (resolvedOuter != 0) newClassId = resolvedOuter;
        }
        if (oldClassId != 0 && newClassId != 0) {
          env.bindRedeclarePath(pool, oldClassId, newClassId, 0xffffffff, isFinalMod, isEachMod);
        }
        let subModLoc = locFindDescendant(specLoc, SyntaxType.CLASS_MODIFICATION);
        if (!locIsNull(subModLoc) && oldClassId != 0) {
          let childEnvPtr = env.lookupNested(oldClassId);
          if (childEnvPtr == 0) {
            let parentChildPtr: u32 = 0;
            if (env.parentEnvPtr != 0) {
              parentChildPtr = changetype<ModificationEnvironment>(env.parentEnvPtr).lookupNested(oldClassId);
            }
            childEnvPtr = ModificationEnvironment.create(parentChildPtr);
            env.bindNested(oldClassId, childEnvPtr, isFinalMod, isEachMod);
          }
          populateEnvRecursive(changetype<ModificationEnvironment>(childEnvPtr), subModLoc, pool, exprVisitor, isInherited);
        }
      }
    }
  }
}

export function isBreakModificationLoc(modLoc: u64): boolean {
  if (locIsNull(modLoc)) return false;
  let ch = locFirstChild(modLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.CLASS_MODIFICATION || t == SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION) {
      ch = locNextSibling(ch);
      continue;
    }
    if (t == SyntaxType.TOKEN_BREAK || locMatches(ch, "break")) return true;
    if (locChildCount(ch) > 0 && isBreakModificationLoc(ch)) return true;
    ch = locNextSibling(ch);
  }
  return false;
}

export function populateEnvRecursive(env: ModificationEnvironment, modLoc: u64, pool: ArenaStringPool, exprVisitor: WasmExprVisitor, isInherited: boolean = false): void {
  let ch = locFirstChild(modLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.INHERITANCE_MODIFICATION) {
      let connEq = locFindDescendant(ch, SyntaxType.CONNECT_EQUATION);
      if (!locIsNull(connEq)) {
        let ref1: u64 = 0;
        let ref2: u64 = 0;
        let stk = new Array<u64>();
        stk.push(connEq);
        while (stk.length > 0 && locIsNull(ref2)) {
          let cur = stk.pop();
          if (locType(cur) == SyntaxType.COMPONENT_REFERENCE) {
            if (locIsNull(ref1)) ref1 = cur;
            else ref2 = cur;
            continue;
          }
          let sibs = new Array<u64>();
          let c = locFirstChild(cur);
          while (!locIsNull(c)) {
            sibs.push(c);
            c = locNextSibling(c);
          }
          for (let si = sibs.length - 1; si >= 0; si--) stk.push(sibs[si]);
        }
        if (!locIsNull(ref1) && !locIsNull(ref2)) {
          let r1Id = locInternCompact(pool, ref1);
          let r2Id = locInternCompact(pool, ref2);
          let bcPrefix = internStaticString(pool, "__break_connect__");
          let k1 = pool.concatIds(bcPrefix, pool.concatIds(r1Id, r2Id));
          let k2 = pool.concatIds(bcPrefix, pool.concatIds(r2Id, r1Id));
          env.bind(k1, EXPR_BREAK_COMPONENT_SENTINEL, false, false);
          env.bind(k2, EXPR_BREAK_COMPONENT_SENTINEL, false, false);
        }
      } else {
        let idLoc = locFindDescendant(ch, SyntaxType.IDENTIFIER);
        if (locIsNull(idLoc)) idLoc = locFindDescendant(ch, SyntaxType.TOKEN_IDENTIFIER_ALT);
        if (!locIsNull(idLoc)) {
          let keyNameId = locIntern(pool, idLoc);
          env.bindPath(pool, keyNameId, EXPR_BREAK_COMPONENT_SENTINEL, false, false);
        }
      }
      ch = locNextSibling(ch);
      continue;
    }
    if (t == SyntaxType.ELEMENT_REDECLARATION || t == SyntaxType.ELEMENT_REPLACEABLE) {
      populateRedeclareLoc(env, ch, pool, exprVisitor, false, false, isInherited);
      ch = locNextSibling(ch);
      continue;
    }
    if (t == SyntaxType.ELEMENT_MODIFICATION || t == SyntaxType.ELEMENT_MODIFICATION_OR_REPLACEABLE) {
      let isFinalMod: boolean = false;
      let isEachMod: boolean = false;
      let isBreakPrefix: boolean = false;
      let redeclChild: u64 = 0;
      let elemModNode: u64 = t == SyntaxType.ELEMENT_MODIFICATION ? ch : 0;
      let mCh = locFirstChild(ch);
      while (!locIsNull(mCh)) {
        let mt = locType(mCh);
        if (locMatches(mCh, "final") || mt == SyntaxType.TOKEN_FINAL) isFinalMod = true;
        else if (locMatches(mCh, "each") || mt == SyntaxType.TOKEN_EACH) isEachMod = true;
        else if (locMatches(mCh, "break") || mt == SyntaxType.TOKEN_BREAK) isBreakPrefix = true;
        else if (mt == SyntaxType.ELEMENT_REDECLARATION || mt == SyntaxType.ELEMENT_REPLACEABLE) redeclChild = mCh;
        else if (mt == SyntaxType.ELEMENT_MODIFICATION) elemModNode = mCh;
        else {
          let innerRedecl = locFindChild(mCh, SyntaxType.ELEMENT_REPLACEABLE);
          if (locIsNull(innerRedecl)) innerRedecl = locFindChild(mCh, SyntaxType.ELEMENT_REDECLARATION);
          if (!locIsNull(innerRedecl)) redeclChild = innerRedecl;
          if (locIsNull(elemModNode)) {
            let innerEm = locFindChild(mCh, SyntaxType.ELEMENT_MODIFICATION);
            if (!locIsNull(innerEm)) elemModNode = innerEm;
          }
        }
        mCh = locNextSibling(mCh);
      }
      if (!locIsNull(redeclChild)) {
        populateRedeclareLoc(env, redeclChild, pool, exprVisitor, isFinalMod, isEachMod, isInherited);
        ch = locNextSibling(ch);
        continue;
      }
      if (locIsNull(elemModNode)) elemModNode = ch;
      let nameCur: u64 = 0;
      let emCh = locFirstChild(elemModNode);
      while (!locIsNull(emCh)) {
        let emt = locType(emCh);
        if (emt == SyntaxType.MODIFICATION || emt == SyntaxType.DESCRIPTION || emt == SyntaxType.DESCRIPTION_STRING) break;
        if (locMatches(emCh, "break") || emt == SyntaxType.TOKEN_BREAK) {
          isBreakPrefix = true;
        } else if (emt == SyntaxType.NAME || emt == SyntaxType.IDENTIFIER || emt == SyntaxType.TOKEN_IDENTIFIER_ALT) {
          nameCur = emCh;
          break;
        }
        emCh = locNextSibling(emCh);
      }
      if (locIsNull(nameCur)) nameCur = locFindChild(elemModNode, SyntaxType.NAME);
      if (locIsNull(nameCur)) nameCur = locFindDescendant(elemModNode, SyntaxType.IDENTIFIER);
      if (locIsNull(nameCur)) nameCur = locFindDescendant(elemModNode, SyntaxType.TOKEN_IDENTIFIER_ALT);
      if (locIsNull(nameCur)) nameCur = locFindDescendant(elemModNode, SyntaxType.NAME);

      if (!locIsNull(nameCur)) {
        let keyNameId = locIntern(pool, nameCur);
        let overridden = false;
        if (isInherited) {
          if (env.lookupPath(pool, keyNameId) != 0xffffffff) overridden = true;
        }
        let exprLoc = findBindingExpressionLoc(ch);
        if (!overridden) {
          if (isBreakPrefix && locIsNull(exprLoc)) {
            env.bindPath(pool, keyNameId, EXPR_BREAK_COMPONENT_SENTINEL, isFinalMod, isEachMod);
          } else if (!locIsNull(exprLoc)) {
            if (locMatches(exprLoc, "break") || locType(exprLoc) == SyntaxType.TOKEN_BREAK) {
              env.bindPath(pool, keyNameId, EXPR_BREAK_SENTINEL, isFinalMod, isEachMod);
            } else {
              let valExprId = exprVisitor.visitLoc(exprLoc);
              if (valExprId != 0xffffffff) {
                env.bindPath(pool, keyNameId, valExprId, isFinalMod, isEachMod);
              }
            }
          } else {
            let directModLoc = locFindChild(elemModNode, SyntaxType.MODIFICATION);
            if (locIsNull(directModLoc)) directModLoc = locFindDescendant(elemModNode, SyntaxType.MODIFICATION);
            if (!locIsNull(directModLoc) && isBreakModificationLoc(directModLoc)) {
              env.bindPath(pool, keyNameId, EXPR_BREAK_SENTINEL, isFinalMod, isEachMod);
            }
          }
        }
        let subModLoc = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
        if (!locIsNull(subModLoc)) {
          let childEnvPtr = env.lookupNested(keyNameId);
          if (childEnvPtr == 0) {
            let parentChildPtr: u32 = 0;
            if (env.parentEnvPtr != 0) {
              parentChildPtr = changetype<ModificationEnvironment>(env.parentEnvPtr).lookupNested(keyNameId);
            }
            childEnvPtr = ModificationEnvironment.create(parentChildPtr);
            env.bindNested(keyNameId, childEnvPtr, isFinalMod, isEachMod);
          }
          populateEnvRecursive(changetype<ModificationEnvironment>(childEnvPtr), subModLoc, pool, exprVisitor, isInherited);
        }
      }
      ch = locNextSibling(ch);
      continue;
    }
    populateEnvRecursive(env, ch, pool, exprVisitor, isInherited);
    ch = locNextSibling(ch);
  }
}

export function populateEnvFromClassModLoc(envPtr: u32, modLoc: u64, pool: ArenaStringPool, exprVisitor: WasmExprVisitor, isInherited: boolean = false): void {
  if (envPtr == 0 || locIsNull(modLoc)) return;
  let env = changetype<ModificationEnvironment>(envPtr);
  let flPtr = exprVisitor.flattenerPtr;
  if (flPtr != 0) changetype<ModelicaFlattener>(flPtr).inPopulateEnvDepth++;
  populateEnvRecursive(env, modLoc, pool, exprVisitor, isInherited);
  if (flPtr != 0) changetype<ModelicaFlattener>(flPtr).inPopulateEnvDepth--;
}

export function extractModAttr(modLoc: u64, attrName: string, exprVisitor: WasmExprVisitor): u32 {
  if (locIsNull(modLoc)) return 0xffffffff;
  let ch = locFirstChild(modLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.CLASS_MODIFICATION) {
      ch = locNextSibling(ch);
      continue;
    }
    if (t == SyntaxType.ELEMENT_MODIFICATION || t == SyntaxType.ELEMENT_MODIFICATION_OR_REPLACEABLE) {
      let nameCur = locFindDescendant(ch, SyntaxType.IDENTIFIER);
      if (locIsNull(nameCur)) nameCur = locFindDescendant(ch, SyntaxType.TOKEN_IDENTIFIER_ALT);
      if (locIsNull(nameCur)) nameCur = locFindDescendant(ch, SyntaxType.NAME);
      if (!locIsNull(nameCur) && locMatches(nameCur, attrName)) {
        let exprLoc = findBindingExpressionLoc(ch);
        if (!locIsNull(exprLoc)) {
          let uid = exprVisitor.visitLoc(exprLoc);
          if (uid != 0xffffffff) return uid;
        }
      }
      ch = locNextSibling(ch);
      continue;
    }
    let sub = extractModAttr(ch, attrName, exprVisitor);
    if (sub != 0xffffffff) return sub;
    ch = locNextSibling(ch);
  }
  return 0xffffffff;
}

export function extractModAttrById(modLoc: u64, attrNameId: u32, pool: ArenaStringPool, exprVisitor: WasmExprVisitor): u32 {
  if (locIsNull(modLoc) || attrNameId == 0) return 0xffffffff;
  let classMod = findClassModificationLoc(modLoc);
  if (!locIsNull(classMod) && classMod != modLoc) {
    return extractModAttrById(classMod, attrNameId, pool, exprVisitor);
  }
  let ch = locFirstChild(modLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.CLASS_MODIFICATION) {
      ch = locNextSibling(ch);
      continue;
    }
    if (t == SyntaxType.ELEMENT_MODIFICATION || t == SyntaxType.ELEMENT_MODIFICATION_OR_REPLACEABLE) {
      let nameCur = locFindDescendant(ch, SyntaxType.IDENTIFIER);
      if (locIsNull(nameCur)) nameCur = locFindDescendant(ch, SyntaxType.TOKEN_IDENTIFIER_ALT);
      if (locIsNull(nameCur)) nameCur = locFindDescendant(ch, SyntaxType.NAME);
      if (!locIsNull(nameCur) && locIntern(pool, nameCur) == attrNameId) {
        let exprLoc = findBindingExpressionLoc(ch);
        if (!locIsNull(exprLoc)) {
          let uid = exprVisitor.visitLoc(exprLoc);
          if (uid != 0xffffffff) return uid;
        }
      }
      ch = locNextSibling(ch);
      continue;
    }
    let sub = extractModAttrById(ch, attrNameId, pool, exprVisitor);
    if (sub != 0xffffffff) return sub;
    ch = locNextSibling(ch);
  }
  return 0xffffffff;
}

export function findElementModClassModLoc(modLoc: u64, targetNameId: u32, pool: ArenaStringPool): u64 {
  if (locIsNull(modLoc)) return 0;
  let ch = locFirstChild(modLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.CLASS_MODIFICATION) {
      ch = locNextSibling(ch);
      continue;
    }
    if (t == SyntaxType.ELEMENT_MODIFICATION || t == SyntaxType.ELEMENT_MODIFICATION_OR_REPLACEABLE) {
      let nameCur = locFindDescendant(ch, SyntaxType.IDENTIFIER);
      if (locIsNull(nameCur)) nameCur = locFindDescendant(ch, SyntaxType.TOKEN_IDENTIFIER_ALT);
      if (locIsNull(nameCur)) nameCur = locFindDescendant(ch, SyntaxType.NAME);
      if (!locIsNull(nameCur) && locIntern(pool, nameCur) == targetNameId) {
        let subMod = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
        if (!locIsNull(subMod)) return subMod;
      }
      ch = locNextSibling(ch);
      continue;
    }
    let sub = findElementModClassModLoc(ch, targetNameId, pool);
    if (!locIsNull(sub)) return sub;
    ch = locNextSibling(ch);
  }
  return 0;
}

export function extractModUnit(modLoc: u64, exprVisitor: WasmExprVisitor): u32 {
  return extractModAttr(modLoc, "unit", exprVisitor);
}

export function extractModStart(modLoc: u64, exprVisitor: WasmExprVisitor): u32 {
  return extractModAttr(modLoc, "start", exprVisitor);
}

export function extractModFixed(modLoc: u64, exprVisitor: WasmExprVisitor): u32 {
  return extractModAttr(modLoc, "fixed", exprVisitor);
}

export function extractModMin(modLoc: u64, exprVisitor: WasmExprVisitor): u32 {
  return extractModAttr(modLoc, "min", exprVisitor);
}

export function extractModMax(modLoc: u64, exprVisitor: WasmExprVisitor): u32 {
  return extractModAttr(modLoc, "max", exprVisitor);
}

export function extractModNominal(modLoc: u64, exprVisitor: WasmExprVisitor): u32 {
  return extractModAttr(modLoc, "nominal", exprVisitor);
}

export function extractModDisplayUnit(modLoc: u64, exprVisitor: WasmExprVisitor): u32 {
  return extractModAttr(modLoc, "displayUnit", exprVisitor);
}

export function extractModQuantity(modLoc: u64, exprVisitor: WasmExprVisitor): u32 {
  return extractModAttr(modLoc, "quantity", exprVisitor);
}




/**
 * Zero-cost unmanaged view over an entry in ModificationEnvironment.
 */
@unmanaged
export class ModEntryView {
  /** Owning `ModificationEnvironment` containing the parallel struct-of-arrays columns. */
  private _env: ModificationEnvironment;
  /** Row index (`0 <= _idx < _env.count`) within `_env`. */
  private _idx: u32;

  /** Allocates or reuses a ring-buffer `ModEntryView` slot pointing to entry `idx` of `env`. */
  @inline static at(env: ModificationEnvironment, idx: u32): ModEntryView {
    if (getModEntryBuf() == 0) {
      setModEntryBuf(atomicChunkAlloc(MOD_ENTRY_SLOTS * (sizeof<usize>() * 2)));
    }
    let slot = (nextModEntryIdx()) & MOD_ENTRY_MASK;
    let a = changetype<ModEntryView>(getModEntryBuf() + slot * (sizeof<usize>() * 2));
    a._env = env;
    a._idx = idx;
    return a;
  }

  /** Interned string pool ID (`u32`) of the modified component or attribute name. */
  @inline get keyHash(): u32 { return this._env.keyHashes.get(this._idx); }
  @inline set keyHash(v: u32) { this._env.keyHashes.set(this._idx, v); }

  /** DAE arena expression ID (`u32`) of the value binding (`= expr`), or `0xffffffff` if none. */
  @inline get valExprId(): u32 { return this._env.valExprIds.get(this._idx); }
  @inline set valExprId(v: u32) { this._env.valExprIds.set(this._idx, v); }

  /** Linear memory pointer (`u32`) to a nested `ModificationEnvironment` for sub-modifications, or `0` if none. */
  @inline get childEnvPtr(): u32 { return this._env.childEnvPtrs.get(this._idx); }
  @inline set childEnvPtr(v: u32) { this._env.childEnvPtrs.set(this._idx, v); }

  /** Interned string pool ID (`u32`) of the replacement type name for `redeclare` modifications, or `0` if none. */
  @inline get redeclareTypeHash(): u32 { return this._env.redeclareTypeHashes.get(this._idx); }
  @inline set redeclareTypeHash(v: u32) { this._env.redeclareTypeHashes.set(this._idx, v); }

  /** Packed `FLAG_MOD_*` bitmask (`final`, `each`, `redeclare`, `replaceable`) for this modification entry. */
  @inline get flags(): u32 { return this._env.flags.get(this._idx); }
  @inline set flags(v: u32) { this._env.flags.set(this._idx, v); }

  /** `true` if `FLAG_MOD_FINAL` is set on this entry. */
  @inline get isFinal(): bool { return (this.flags & FLAG_MOD_FINAL) != 0; }
  /** `true` if `FLAG_MOD_EACH` is set on this entry. */
  @inline get isEach(): bool { return (this.flags & FLAG_MOD_EACH) != 0; }
  /** `true` if `FLAG_MOD_REDECLARE` is set on this entry. */
  @inline get isRedeclare(): bool { return (this.flags & FLAG_MOD_REDECLARE) != 0; }
  /** `true` if `FLAG_MOD_REPLACEABLE` is set on this entry. */
  @inline get isReplaceable(): bool { return (this.flags & FLAG_MOD_REPLACEABLE) != 0; }
}

/**
 * Modification and Parameter Binding Environment in Linear Memory.
 *
 * Stores hierarchical component/class modifications `(x = expr, sub(y = expr2), redeclare type T = ...)`
 * as a struct-of-arrays table with parent-pointer chaining.
 */
@unmanaged
export class ModificationEnvironment {
  /** Linear memory pointer to a `ChunkedUint32Array` pooling allocated `ModificationEnvironment` instances. */
  static poolPtrs: usize = 0;
  /** High-water index in `poolPtrs` tracking currently active `ModificationEnvironment` instances. */
  static poolIdx: u32 = 0;

  /** Parallel column: interned string pool IDs of modified element names. */
  keyHashes: ChunkedUint32Array;
  /** Parallel column: DAE expression IDs (`ExprId`) for value bindings (`0xffffffff` if none). */
  valExprIds: ChunkedUint32Array;
  /** Parallel column: pointers to nested `ModificationEnvironment` instances for sub-component modifications (`0` if none). */
  childEnvPtrs: ChunkedUint32Array;
  /** Parallel column: interned string pool IDs of replacement type names for `redeclare` clauses (`0` if none). */
  redeclareTypeHashes: ChunkedUint32Array;
  /** Parallel column: bitwise OR of `FLAG_MOD_*` flags (`FINAL`, `EACH`, `REDECLARE`, `REPLACEABLE`). */
  flags: ChunkedUint32Array;
  /** Number of active modification entries currently stored in this environment. */
  count: u32;
  /** Linear memory pointer (`u32`) to the enclosing parent `ModificationEnvironment`, or `0` if root. */
  parentEnvPtr: u32;

  /** Returns current high-water mark for pooling ModificationEnvironment instances. */
  @inline static getWatermark(): u32 {
    return ModificationEnvironment.poolIdx;
  }

  /** Restores high-water mark, recycling environments allocated beyond the mark. */
  @inline static restoreWatermark(mark: u32): void {
    if (mark <= ModificationEnvironment.poolIdx) {
      ModificationEnvironment.poolIdx = mark;
    }
  }

  @inline static create(parentPtr: u32 = 0): u32 {
    if (ModificationEnvironment.poolPtrs == 0) {
      ModificationEnvironment.poolPtrs = changetype<usize>(createChunkedUint32Array(256));
    }
    let pool = changetype<ChunkedUint32Array>(ModificationEnvironment.poolPtrs);
    if (ModificationEnvironment.poolIdx < pool.length) {
      let ptr = pool.get(ModificationEnvironment.poolIdx++);
      let env = changetype<ModificationEnvironment>(ptr);
      env.count = 0;
      env.parentEnvPtr = parentPtr;
      return ptr;
    }
    let ptr = atomicChunkAlloc(offsetof<ModificationEnvironment>());
    changetype<ModificationEnvironment>(ptr).init(parentPtr);
    pool.push(ptr);
    ModificationEnvironment.poolIdx = pool.length;
    return ptr;
  }

  @inline getEntry(idx: u32): ModEntryView {
    return ModEntryView.at(this, idx);
  }

  init(parentPtr: u32 = 0): void {
    this.keyHashes = createChunkedUint32Array(256);
    this.valExprIds = createChunkedUint32Array(256);
    this.childEnvPtrs = createChunkedUint32Array(256);
    this.redeclareTypeHashes = createChunkedUint32Array(256);
    this.flags = createChunkedUint32Array(256);
    this.count = 0;
    this.parentEnvPtr = parentPtr;
  }

  bind(keyHash: u32, valExprId: u32, isFinal: boolean = false, isEach: boolean = false): void {
    let f: u32 = 0;
    if (isFinal) f |= FLAG_MOD_FINAL;
    if (isEach) f |= FLAG_MOD_EACH;

    for (let i: u32 = 0; i < this.count; i++) {
      let entry = this.getEntry(i);
      if (entry.keyHash == keyHash) {
        let existingFlags = entry.flags;
        if (entry.isFinal && !isFinal) {
          return;
        }
        entry.valExprId = valExprId;
        entry.flags = f | (existingFlags & (FLAG_MOD_FINAL | FLAG_MOD_REDECLARE | FLAG_MOD_REPLACEABLE));
        return;
      }
    }

    let idx = this.count++;
    let entry = this.getEntry(idx);
    entry.keyHash = keyHash;
    entry.valExprId = valExprId;
    entry.childEnvPtr = 0;
    entry.redeclareTypeHash = 0;
    entry.flags = f;
  }

  bindNested(keyHash: u32, childEnvPtr: u32, isFinal: boolean = false, isEach: boolean = false): void {
    let f: u32 = 0;
    if (isFinal) f |= FLAG_MOD_FINAL;
    if (isEach) f |= FLAG_MOD_EACH;

    for (let i: u32 = 0; i < this.count; i++) {
      let entry = this.getEntry(i);
      if (entry.keyHash == keyHash) {
        let existingFlags = entry.flags;
        if (entry.isFinal && !isFinal) {
          return;
        }
        entry.childEnvPtr = childEnvPtr;
        entry.flags = f | (existingFlags & (FLAG_MOD_FINAL | FLAG_MOD_REDECLARE | FLAG_MOD_REPLACEABLE));
        return;
      }
    }

    let idx = this.count++;
    let entry = this.getEntry(idx);
    entry.keyHash = keyHash;
    entry.valExprId = 0xffffffff;
    entry.childEnvPtr = childEnvPtr;
    entry.redeclareTypeHash = 0;
    entry.flags = f;
  }

  bindRedeclare(keyHash: u32, newTypeHash: u32, valExprId: u32 = 0xffffffff, isFinal: boolean = false, isEach: boolean = false): void {
    let f: u32 = FLAG_MOD_REDECLARE;
    if (isFinal) f |= FLAG_MOD_FINAL;
    if (isEach) f |= FLAG_MOD_EACH;

    for (let i: u32 = 0; i < this.count; i++) {
      let entry = this.getEntry(i);
      if (entry.keyHash == keyHash) {
        let existingFlags = entry.flags;
        if (entry.isFinal && !isFinal) {
          return;
        }
        entry.redeclareTypeHash = newTypeHash;
        entry.valExprId = valExprId;
        entry.flags = f | (existingFlags & FLAG_MOD_FINAL);
        return;
      }
    }

    let idx = this.count++;
    let entry = this.getEntry(idx);
    entry.keyHash = keyHash;
    entry.valExprId = valExprId;
    entry.childEnvPtr = 0;
    entry.redeclareTypeHash = newTypeHash;
    entry.flags = f;
  }

  mergeFrom(other: ModificationEnvironment): void {
    for (let i: u32 = 0; i < other.count; i++) {
      let entry = other.getEntry(i);
      let isFinal = entry.isFinal;
      let isEach = entry.isEach;
      let isRedeclare = entry.isRedeclare;
      let keyHash = entry.keyHash;
      let valExprId = entry.valExprId;
      let childEnvPtr = entry.childEnvPtr;
      let redeclareTypeHash = entry.redeclareTypeHash;
      if (valExprId != 0xffffffff) {
        this.bind(keyHash, valExprId, isFinal, isEach);
      }
      if (childEnvPtr != 0) {
        let existingChildPtr = this.lookupNested(keyHash);
        if (existingChildPtr != 0) {
          changetype<ModificationEnvironment>(existingChildPtr).mergeFrom(changetype<ModificationEnvironment>(childEnvPtr));
        } else {
          this.bindNested(keyHash, childEnvPtr, isFinal, isEach);
        }
      }
      if (isRedeclare) {
        this.bindRedeclare(keyHash, redeclareTypeHash, valExprId, isFinal, isEach);
      }
    }
  }

  mergeDefaultsFrom(other: ModificationEnvironment): void {
    for (let i: u32 = 0; i < other.count; i++) {
      let entry = other.getEntry(i);
      let isFinal = entry.isFinal;
      let isEach = entry.isEach;
      let isRedeclare = entry.isRedeclare;
      let keyHash = entry.keyHash;
      let valExprId = entry.valExprId;
      let childEnvPtr = entry.childEnvPtr;
      let redeclareTypeHash = entry.redeclareTypeHash;
      if (valExprId != 0xffffffff && this.lookup(keyHash) == 0xffffffff) {
        this.bind(keyHash, valExprId, isFinal, isEach);
      }
      if (childEnvPtr != 0) {
        let existingChildPtr = this.lookupNested(keyHash);
        if (existingChildPtr != 0) {
          changetype<ModificationEnvironment>(existingChildPtr).mergeDefaultsFrom(changetype<ModificationEnvironment>(childEnvPtr));
        } else {
          this.bindNested(keyHash, childEnvPtr, isFinal, isEach);
        }
      }
      if (isRedeclare && this.lookupRedeclare(keyHash) == 0) {
        this.bindRedeclare(keyHash, redeclareTypeHash, valExprId, isFinal, isEach);
      }
    }
  }

  bindPath(pool: ArenaStringPool, pathId: u32, valExprId: u32, isFinal: boolean = false, isEach: boolean = false): void {
    let dotIdx = findDotInStringPool(pool, pathId);
    if (dotIdx < 0) {
      this.bind(pathId, valExprId, isFinal, isEach);
      return;
    }

    this.bind(pathId, valExprId, isFinal, isEach);

    let off = pool.getOffset(pathId);
    let len = pool.getLength(pathId);
    let headId = internPoolSlice(pool, off, dotIdx as u32);
    let tailId = internPoolSlice(pool, off + (dotIdx as u32) + 1, (len - (dotIdx as u32) - 1) as u32);

    let headFlags = this.lookupFlags(headId);
    if ((headFlags & FLAG_MOD_FINAL) != 0 && !isFinal) {
      return;
    }

    let childPtr = this.lookupNested(headId);
    if (childPtr == 0) {
      let parentChildPtr: u32 = this.parentEnvPtr != 0 ? changetype<ModificationEnvironment>(this.parentEnvPtr).lookupNested(headId) : 0;
      childPtr = ModificationEnvironment.create(parentChildPtr);
      this.bindNested(headId, childPtr, isFinal, isEach);
    }
    changetype<ModificationEnvironment>(childPtr).bindPath(pool, tailId, valExprId, isFinal, isEach);
  }

  bindRedeclarePath(pool: ArenaStringPool, pathId: u32, newTypeHash: u32, valExprId: u32 = 0xffffffff, isFinal: boolean = false, isEach: boolean = false): void {
    let dotIdx = findDotInStringPool(pool, pathId);
    if (dotIdx < 0) {
      this.bindRedeclare(pathId, newTypeHash, valExprId, isFinal, isEach);
      return;
    }

    this.bindRedeclare(pathId, newTypeHash, valExprId, isFinal, isEach);

    let off = pool.getOffset(pathId);
    let len = pool.getLength(pathId);
    let headId = internPoolSlice(pool, off, dotIdx as u32);
    let tailId = internPoolSlice(pool, off + (dotIdx as u32) + 1, (len - (dotIdx as u32) - 1) as u32);

    let childPtr = this.lookupNested(headId);
    if (childPtr == 0) {
      let parentChildPtr: u32 = this.parentEnvPtr != 0 ? changetype<ModificationEnvironment>(this.parentEnvPtr).lookupNested(headId) : 0;
      childPtr = ModificationEnvironment.create(parentChildPtr);
      this.bindNested(headId, childPtr, isFinal, isEach);
    }
    changetype<ModificationEnvironment>(childPtr).bindRedeclarePath(pool, tailId, newTypeHash, valExprId, isFinal, isEach);
  }

  lookup(keyHash: u32): u32 {
    for (let i: i32 = this.count - 1; i >= 0; i--) {
      let entry = this.getEntry(i as u32);
      if (entry.keyHash == keyHash) {
        if (entry.valExprId != 0xffffffff) {
          return entry.valExprId;
        }
      }
    }
    if (this.parentEnvPtr != 0) {
      return changetype<ModificationEnvironment>(this.parentEnvPtr).lookup(keyHash);
    }
    return 0xffffffff;
  }

  lookupNested(keyHash: u32): u32 {
    for (let i: i32 = this.count - 1; i >= 0; i--) {
      let entry = this.getEntry(i as u32);
      if (entry.keyHash == keyHash) {
        if (entry.childEnvPtr != 0) {
          return entry.childEnvPtr;
        }
      }
    }
    if (this.parentEnvPtr != 0) {
      return changetype<ModificationEnvironment>(this.parentEnvPtr).lookupNested(keyHash);
    }
    return 0;
  }

  lookupRedeclare(keyHash: u32): u32 {
    for (let i: i32 = this.count - 1; i >= 0; i--) {
      let entry = this.getEntry(i as u32);
      if (entry.keyHash == keyHash) {
        if (entry.redeclareTypeHash != 0) {
          return entry.redeclareTypeHash;
        }
      }
    }
    if (this.parentEnvPtr != 0) {
      return changetype<ModificationEnvironment>(this.parentEnvPtr).lookupRedeclare(keyHash);
    }
    return 0;
  }

  lookupFlags(keyHash: u32): u32 {
    for (let i: i32 = this.count - 1; i >= 0; i--) {
      let entry = this.getEntry(i as u32);
      if (entry.keyHash == keyHash) {
        return entry.flags;
      }
    }
    if (this.parentEnvPtr != 0) {
      return changetype<ModificationEnvironment>(this.parentEnvPtr).lookupFlags(keyHash);
    }
    return 0;
  }

  lookupPath(pool: ArenaStringPool, pathId: u32): u32 {
    let direct = this.lookup(pathId);
    if (direct != 0xffffffff) return direct;

    let dotIdx = findDotInStringPool(pool, pathId);
    if (dotIdx >= 0) {
      let off = pool.getOffset(pathId);
      let len = pool.getLength(pathId);
      let headId = internPoolSlice(pool, off, dotIdx as u32);
      let tailId = internPoolSlice(pool, off + (dotIdx as u32) + 1, (len - (dotIdx as u32) - 1) as u32);

      let childPtr = this.lookupNested(headId);
      if (childPtr != 0) {
        let val = changetype<ModificationEnvironment>(childPtr).lookupPath(pool, tailId);
        if (val != 0xffffffff) return val;
      }
    }
    if (this.parentEnvPtr != 0) {
      return changetype<ModificationEnvironment>(this.parentEnvPtr).lookupPath(pool, pathId);
    }
    return 0xffffffff;
  }

  lookupNestedPath(pool: ArenaStringPool, pathId: u32): u32 {
    let dotIdx = findDotInStringPool(pool, pathId);
    if (dotIdx < 0) {
      return this.lookupNested(pathId);
    }
    let off = pool.getOffset(pathId);
    let len = pool.getLength(pathId);
    let headId = internPoolSlice(pool, off, dotIdx as u32);
    let tailId = internPoolSlice(pool, off + (dotIdx as u32) + 1, (len - (dotIdx as u32) - 1) as u32);

    let childPtr = this.lookupNested(headId);
    if (childPtr != 0) {
      return changetype<ModificationEnvironment>(childPtr).lookupNestedPath(pool, tailId);
    }
    if (this.parentEnvPtr != 0) {
      return changetype<ModificationEnvironment>(this.parentEnvPtr).lookupNestedPath(pool, pathId);
    }
    return 0;
  }

  lookupRedeclarePath(pool: ArenaStringPool, pathId: u32): u32 {
    let direct = this.lookupRedeclare(pathId);
    if (direct != 0) return direct;

    let dotIdx = findDotInStringPool(pool, pathId);
    if (dotIdx >= 0) {
      let off = pool.getOffset(pathId);
      let len = pool.getLength(pathId);
      let headId = internPoolSlice(pool, off, dotIdx as u32);
      let tailId = internPoolSlice(pool, off + (dotIdx as u32) + 1, (len - (dotIdx as u32) - 1) as u32);

      let childPtr = this.lookupNested(headId);
      if (childPtr != 0) {
        let redecl = changetype<ModificationEnvironment>(childPtr).lookupRedeclarePath(pool, tailId);
        if (redecl != 0) return redecl;
      }
    }
    if (this.parentEnvPtr != 0) {
      return changetype<ModificationEnvironment>(this.parentEnvPtr).lookupRedeclarePath(pool, pathId);
    }
    return 0;
  }

  lookupWithEach(baseNameHash: u32, elementKeyHash: u32): u32 {
    let direct = this.lookup(elementKeyHash);
    if (direct != 0xffffffff) return direct;

    let flags = this.lookupFlags(baseNameHash);
    if ((flags & FLAG_MOD_EACH) != 0) {
      return this.lookup(baseNameHash);
    }
    return 0xffffffff;
  }

  lookupNestedWithEach(baseNameHash: u32, elementKeyHash: u32): u32 {
    let direct = this.lookupNested(elementKeyHash);
    if (direct != 0) return direct;

    let flags = this.lookupFlags(baseNameHash);
    if ((flags & FLAG_MOD_EACH) != 0) {
      return this.lookupNested(baseNameHash);
    }
    return 0;
  }

  merge(otherEnvPtr: u32): void {
    if (otherEnvPtr == 0) return;
    let other = changetype<ModificationEnvironment>(otherEnvPtr);
    for (let i: u32 = 0; i < other.count; i++) {
      let otherEntry = other.getEntry(i);
      let key = otherEntry.keyHash;
      let val = otherEntry.valExprId;
      let child = otherEntry.childEnvPtr;
      let redecl = otherEntry.redeclareTypeHash;
      let f = otherEntry.flags;

      let existingFlags = this.lookupFlags(key);
      if ((existingFlags & FLAG_MOD_FINAL) != 0) {
        continue;
      }

      let existingChild = this.lookupNested(key);
      if (existingChild != 0 && child != 0) {
        changetype<ModificationEnvironment>(existingChild).merge(child);
        continue;
      }

      let found = false;
      for (let j: u32 = 0; j < this.count; j++) {
        let entry = this.getEntry(j);
        if (entry.keyHash == key) {
          if (val != 0xffffffff) entry.valExprId = val;
          if (child != 0) entry.childEnvPtr = child;
          if (redecl != 0) entry.redeclareTypeHash = redecl;
          entry.flags = f | existingFlags;
          found = true;
          break;
        }
      }
      if (!found) {
        let idx = this.count++;
        let entry = this.getEntry(idx);
        entry.keyHash = key;
        entry.valExprId = val;
        entry.childEnvPtr = child;
        entry.redeclareTypeHash = redecl;
        entry.flags = f;
      }
    }
  }
}

/**
 * Linear-Memory Lexical Scope Stack.
 *
 * Tracks active class/component scopes, associated `ModificationEnvironment` pointers,
 * hierarchical name prefixes, and scope flags during recursive instantiation.
 */
@unmanaged
export class ScopeStack {
  /** Stack column: CST node pointers or scope IDs for each active lexical frame. */
  scopeIds: ChunkedUint32Array;
  /** Stack column: linear memory pointers to `ModificationEnvironment` instances at each frame. */
  envPtrs: ChunkedUint32Array;
  /** Stack column: interned string pool IDs of hierarchical dot-prefixes (e.g., `"comp.sub"`) at each frame. */
  prefixPathIds: ChunkedUint32Array;
  /** Stack column: per-frame instantiation flags. */
  flags: ChunkedUint32Array;
  /** Current number of active frames on the scope stack. */
  depth: u32;

  /** Allocates and initializes a new `ScopeStack` in linear memory. */
  @inline static create(): ScopeStack {
    let ptr = atomicChunkAlloc(offsetof<ScopeStack>());
    let obj = changetype<ScopeStack>(ptr);
    obj.init();
    return obj;
  }

  /** Initializes the parallel chunked arrays with capacity 64 and resets `depth` to `0`. */
  init(): void {
    this.scopeIds = createChunkedUint32Array(64);
    this.envPtrs = createChunkedUint32Array(64);
    this.prefixPathIds = createChunkedUint32Array(64);
    this.flags = createChunkedUint32Array(64);
    this.depth = 0;
  }

  /** Pushes a new lexical scope frame onto the stack. */
  push(scopeId: u32, envPtr: u32, prefixPathId: u32 = 0, flags: u32 = 0): void {
    let idx = this.depth++;
    this.scopeIds.set(idx, scopeId);
    this.envPtrs.set(idx, envPtr);
    this.prefixPathIds.set(idx, prefixPathId);
    this.flags.set(idx, flags);
  }

  /** Pops the top lexical scope frame from the stack. */
  pop(): void {
    if (this.depth > 0) {
      this.depth--;
    }
  }

  /** Returns the `scopeId` of the innermost active frame, or `0` if empty. */
  get currentScopeId(): u32 {
    return this.depth > 0 ? this.scopeIds.get(this.depth - 1) : 0;
  }

  /** Returns the `ModificationEnvironment` pointer of the innermost active frame, or `0` if empty. */
  get currentEnvPtr(): u32 {
    return this.depth > 0 ? this.envPtrs.get(this.depth - 1) : 0;
  }

  /** Returns the interned prefix string ID of the innermost active frame, or `0` if empty. */
  get currentPrefixPathId(): u32 {
    return this.depth > 0 ? this.prefixPathIds.get(this.depth - 1) : 0;
  }

  /** Returns the innermost `ModificationEnvironment` pointer for `targetPrefixPathId` across contiguous top frames, or `0`. */
  currentEnvPtrForPrefix(targetPrefixPathId: u32): u32 {
    for (let i: i32 = this.depth - 1; i >= 0; i--) {
      if (this.prefixPathIds.get(i) != targetPrefixPathId) break;
      let envPtr = this.envPtrs.get(i);
      if (envPtr != 0) return envPtr;
      if ((this.flags.get(i) & 1) != 0) break;
    }
    return 0;
  }

  /** Searches contiguous innermost frames matching the active prefix for a value binding matching `keyHash` (`0xffffffff` if not found). */
  lookup(keyHash: u32): u32 {
    let topPrefix = this.currentPrefixPathId;
    for (let i: i32 = this.depth - 1; i >= 0; i--) {
      if (this.prefixPathIds.get(i) != topPrefix) break;
      let envPtr = this.envPtrs.get(i);
      if (envPtr != 0) {
        let val = changetype<ModificationEnvironment>(envPtr).lookup(keyHash);
        if (val != 0xffffffff) return val;
      }
      if ((this.flags.get(i) & 1) != 0) break;
    }
    return 0xffffffff;
  }

  /** Searches only frames matching `targetPrefixPathId` so inheritance `break` directives do not bleed into subcomponents. */
  lookupCurrentPrefix(keyHash: u32, targetPrefixPathId: u32): u32 {
    for (let i: i32 = this.depth - 1; i >= 0; i--) {
      if (this.prefixPathIds.get(i) != targetPrefixPathId) continue;
      let envPtr = this.envPtrs.get(i);
      if (envPtr != 0) {
        let val = changetype<ModificationEnvironment>(envPtr).lookup(keyHash);
        if (val != 0xffffffff) return val;
      }
    }
    return 0xffffffff;
  }

  /** Searches from innermost to outermost scope for a dotted-path value binding matching `pathId` (`0xffffffff` if not found). */
  lookupPath(pool: ArenaStringPool, pathId: u32): u32 {
    for (let i: i32 = this.depth - 1; i >= 0; i--) {
      let envPtr = this.envPtrs.get(i);
      if (envPtr != 0) {
        let val = changetype<ModificationEnvironment>(envPtr).lookupPath(pool, pathId);
        if (val != 0xffffffff) return val;
      }
    }
    return 0xffffffff;
  }

  /** Searches root frames (`prefixPathId == 0`) for a root-qualified dotted-path value binding. */
  lookupRootPath(pool: ArenaStringPool, pathId: u32): u32 {
    for (let i: i32 = this.depth - 1; i >= 0; i--) {
      if (this.prefixPathIds.get(i) != 0) continue;
      let envPtr = this.envPtrs.get(i);
      if (envPtr != 0) {
        let val = changetype<ModificationEnvironment>(envPtr).lookupPath(pool, pathId);
        if (val != 0xffffffff) return val;
      }
    }
    return 0xffffffff;
  }

  /** Searches from innermost to outermost scope for a nested `ModificationEnvironment` pointer matching `keyHash` (class/type/package lookups). */
  lookupNested(keyHash: u32): u32 {
    for (let i: i32 = this.depth - 1; i >= 0; i--) {
      let envPtr = this.envPtrs.get(i);
      if (envPtr != 0) {
        let child = changetype<ModificationEnvironment>(envPtr).lookupNested(keyHash);
        if (child != 0) return child;
      }
    }
    return 0;
  }

  /** Searches contiguous innermost frames matching the active prefix for a nested `ModificationEnvironment` pointer matching component `keyHash`. */
  lookupNestedCurrentPrefix(keyHash: u32): u32 {
    let topPrefix = this.currentPrefixPathId;
    for (let i: i32 = this.depth - 1; i >= 0; i--) {
      if (this.prefixPathIds.get(i) != topPrefix) break;
      let envPtr = this.envPtrs.get(i);
      if (envPtr != 0) {
        let child = changetype<ModificationEnvironment>(envPtr).lookupNested(keyHash);
        if (child != 0) return child;
      }
      if ((this.flags.get(i) & 1) != 0) break;
    }
    return 0;
  }

  /** Searches from innermost to outermost scope for a nested `ModificationEnvironment` pointer matching dotted `pathId`. */
  lookupNestedPath(pool: ArenaStringPool, pathId: u32): u32 {
    for (let i: i32 = this.depth - 1; i >= 0; i--) {
      let envPtr = this.envPtrs.get(i);
      if (envPtr != 0) {
        let child = changetype<ModificationEnvironment>(envPtr).lookupNestedPath(pool, pathId);
        if (child != 0) return child;
      }
    }
    return 0;
  }

  /** Searches root frames (`prefixPathId == 0`) for a nested `ModificationEnvironment` pointer matching dotted `pathId`. */
  lookupNestedRootPath(pool: ArenaStringPool, pathId: u32): u32 {
    for (let i: i32 = this.depth - 1; i >= 0; i--) {
      if (this.prefixPathIds.get(i) != 0) continue;
      let envPtr = this.envPtrs.get(i);
      if (envPtr != 0) {
        let child = changetype<ModificationEnvironment>(envPtr).lookupNestedPath(pool, pathId);
        if (child != 0) return child;
      }
    }
    return 0;
  }

  /** Searches from innermost to outermost scope for a `redeclare` replacement type string ID matching `keyHash` (class/type/package lookups). */
  lookupRedeclare(keyHash: u32): u32 {
    for (let i: i32 = this.depth - 1; i >= 0; i--) {
      let envPtr = this.envPtrs.get(i);
      if (envPtr != 0) {
        let redecl = changetype<ModificationEnvironment>(envPtr).lookupRedeclare(keyHash);
        if (redecl != 0) return redecl;
      }
    }
    return 0;
  }

  /** Searches contiguous innermost frames matching the active prefix for a component `redeclare` replacement type string ID. */
  lookupRedeclareCurrentPrefix(keyHash: u32): u32 {
    let topPrefix = this.currentPrefixPathId;
    for (let i: i32 = this.depth - 1; i >= 0; i--) {
      if (this.prefixPathIds.get(i) != topPrefix) break;
      let envPtr = this.envPtrs.get(i);
      if (envPtr != 0) {
        let redecl = changetype<ModificationEnvironment>(envPtr).lookupRedeclare(keyHash);
        if (redecl != 0) return redecl;
      }
      if ((this.flags.get(i) & 1) != 0) break;
    }
    return 0;
  }

  /** Searches from innermost to outermost scope for a `redeclare` replacement type string ID matching dotted `pathId`. */
  lookupRedeclarePath(pool: ArenaStringPool, pathId: u32): u32 {
    for (let i: i32 = this.depth - 1; i >= 0; i--) {
      let envPtr = this.envPtrs.get(i);
      if (envPtr != 0) {
        let redecl = changetype<ModificationEnvironment>(envPtr).lookupRedeclarePath(pool, pathId);
        if (redecl != 0) return redecl;
      }
    }
    return 0;
  }

  /** Searches root frames (`prefixPathId == 0`) for a `redeclare` replacement type string ID matching dotted `pathId`. */
  lookupRedeclareRootPath(pool: ArenaStringPool, pathId: u32): u32 {
    for (let i: i32 = this.depth - 1; i >= 0; i--) {
      if (this.prefixPathIds.get(i) != 0) continue;
      let envPtr = this.envPtrs.get(i);
      if (envPtr != 0) {
        let redecl = changetype<ModificationEnvironment>(envPtr).lookupRedeclarePath(pool, pathId);
        if (redecl != 0) return redecl;
      }
    }
    return 0;
  }

  /** Searches contiguous innermost frames matching the active prefix for the `FLAG_MOD_*` bitmask matching `keyHash`. */
  lookupFlags(keyHash: u32): u32 {
    let topPrefix = this.currentPrefixPathId;
    for (let i: i32 = this.depth - 1; i >= 0; i--) {
      if (this.prefixPathIds.get(i) != topPrefix) break;
      let envPtr = this.envPtrs.get(i);
      if (envPtr != 0) {
        let f = changetype<ModificationEnvironment>(envPtr).lookupFlags(keyHash);
        if (f != 0) return f;
      }
      if ((this.flags.get(i) & 1) != 0) break;
    }
    return 0;
  }
}

export function scanExtendsNestedMod(
  nodeLoc: u64,
  pkgId: u32,
  compId: u32,
  pool: ArenaStringPool,
  exprVisitor: WasmExprVisitor,
  maxDepth: i32,
): u32 {
  if (locIsNull(nodeLoc) || maxDepth <= 0) return 0xffffffff;
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.EXTENDS_CLAUSE) {
      let modLoc = locFindDescendant(ch, SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION);
      if (locIsNull(modLoc)) modLoc = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
      if (!locIsNull(modLoc)) {
        let val = findElemModAttrRecursive(modLoc, pkgId, compId, pool, exprVisitor, 16);
        if (val != 0xffffffff) return val;
      }
    } else if (
      t != SyntaxType.CLASS_DEFINITION &&
      t != SyntaxType.COMPONENT_CLAUSE &&
      t != SyntaxType.COMPONENT_CLAUSE1 &&
      t != SyntaxType.EQUATION_SECTION &&
      t != SyntaxType.ALGORITHM_SECTION &&
      t != SyntaxType.EXTERNAL_FUNCTION_CALL
    ) {
      let found = scanExtendsNestedMod(ch, pkgId, compId, pool, exprVisitor, maxDepth - 1);
      if (found != 0xffffffff) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0xffffffff;
}

export function findElemModAttrRecursive(
  nodeLoc: u64,
  pkgId: u32,
  compId: u32,
  pool: ArenaStringPool,
  exprVisitor: WasmExprVisitor,
  maxDepth: i32,
): u32 {
  if (locIsNull(nodeLoc) || maxDepth <= 0) return 0xffffffff;
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    if (locType(ch) == SyntaxType.ELEMENT_MODIFICATION) {
      let nameLoc = locFindDescendant(ch, SyntaxType.NAME);
      if (locIsNull(nameLoc)) nameLoc = locFindDescendant(ch, SyntaxType.IDENTIFIER);
      if (!locIsNull(nameLoc) && locInternCompact(pool, nameLoc) == pkgId) {
        let innerClassMod = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
        if (!locIsNull(innerClassMod)) {
          let val = extractModAttrById(innerClassMod, compId, pool, exprVisitor);
          if (val != 0xffffffff) return val;
        }
      }
    } else {
      let found = findElemModAttrRecursive(ch, pkgId, compId, pool, exprVisitor, maxDepth - 1);
      if (found != 0xffffffff) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0xffffffff;
}

export function findExtendsNestedModValue(
  classLoc: u64,
  pkgId: u32,
  compId: u32,
  pool: ArenaStringPool,
  exprVisitor: WasmExprVisitor,
): u32 {
  let compLoc = findCompositionLoc(classLoc);
  if (locIsNull(compLoc)) return 0xffffffff;
  return scanExtendsNestedMod(compLoc, pkgId, compId, pool, exprVisitor, 24);
}

