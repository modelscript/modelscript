// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { DaeBuilder, ExprKind, BinOp, EXPR_STRIDE, EXPR_DATA1 } from "../dae";
import { createMap64To64, UnmanagedMap64To64 } from "../hashmap";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import {
  getClassByPtrCachePtr,
  setClassByPtrCachePtr,
  getEnclosingClassCachePtr,
  setEnclosingClassCachePtr,
  getClassDefByNameCachePtr,
  setClassDefByNameCachePtr,
} from "./state";
import {
  locIsNull,
  locType,
  locPtr,
  locOffset,
  locLen,
  locFirstChild,
  locNextSibling,
  locFirstNonEmptyChild,
  locFindChild,
  locFindDescendant,
  locFindMatchingDescendant,
  locIntern,
  locInternCompact,
  locMatches,
  locStartsWith,
  locChildCount,
} from "./cst";
import { poolMatchesSimple, stripPathPrefix, getPathLastPart, concatArrayIndex1D, concatArrayIndex2D, stripTrailingSubscriptsId } from "./strings";
import { getArrayCtorCount, getArrayCtorElement, getArrayCtorRank } from "./arrays";
import { parseArrayDimensionsLoc } from "./dimensions";
import { findBindingExpressionLoc, ScopeStack } from "./modifications";
import { ModelicaFlattener } from "./kernel";

export function findCompositionLoc(loc: u64, maxDepth: i32 = 120): u64 {
  if (locIsNull(loc) || maxDepth <= 0) return 0;
  if (locType(loc) == SyntaxType.COMPOSITION) return loc;

  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    if (locType(ch) == SyntaxType.COMPOSITION) return ch;
    let comp = findCompositionLoc(ch, maxDepth - 1);
    if (!locIsNull(comp)) return comp;
    ch = locNextSibling(ch);
  }
  return 0;
}

export function getClassNameIdLoc(pool: ArenaStringPool, classLoc: u64): u32 {
  if (locIsNull(classLoc)) return 0;
  let idLoc = locFindDescendant(classLoc, SyntaxType.IDENTIFIER);
  if (locIsNull(idLoc)) idLoc = locFindDescendant(classLoc, SyntaxType.TOKEN_IDENTIFIER_ALT);
  if (locIsNull(idLoc)) idLoc = locFindDescendant(classLoc, SyntaxType.NAME);
  if (!locIsNull(idLoc)) {
    return locIntern(pool, idLoc);
  }
  return 0;
}

export function findClassDefinitionLocUncached(rootLoc: u64, targetNameId: u32, pool: ArenaStringPool, maxDepth: i32): u64 {
  if (locIsNull(rootLoc) || maxDepth <= 0) return 0;
  let ch = locFirstChild(rootLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.CLASS_DEFINITION) {
      let nameId = getClassNameIdLoc(pool, ch);
      if (nameId == targetNameId) return ch;
    }
    if (
      t != SyntaxType.EQUATION_SECTION &&
      t != SyntaxType.ALGORITHM_SECTION &&
      t != SyntaxType.COMPONENT_CLAUSE &&
      t != SyntaxType.COMPONENT_CLAUSE1 &&
      t != SyntaxType.EXTENDS_CLAUSE &&
      t != SyntaxType.IMPORT_CLAUSE &&
      t != SyntaxType.ANNOTATION_CLAUSE &&
      t != SyntaxType.DESCRIPTION &&
      t != SyntaxType.STRING_LITERAL &&
      t != SyntaxType.EXTERNAL_FUNCTION_CALL &&
      t != SyntaxType.CONSTRAINING_CLAUSE
    ) {
      let found = findClassDefinitionLocUncached(ch, targetNameId, pool, maxDepth - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function findClassDefinitionLoc(rootLoc: u64, targetNameId: u32, pool: ArenaStringPool, maxDepth: i32 = 120): u64 {
  if (locIsNull(rootLoc) || targetNameId == 0 || maxDepth <= 0 || pool.hasDot(targetNameId)) return 0;
  if (maxDepth != 120) {
    return findClassDefinitionLocUncached(rootLoc, targetNameId, pool, maxDepth);
  }
  if (getClassDefByNameCachePtr() == 0) {
    setClassDefByNameCachePtr(changetype<usize>(createMap64To64()));
  }
  let cache = changetype<UnmanagedMap64To64>(getClassDefByNameCachePtr());
  let key: u64 = ((locPtr(rootLoc) as u64) << 32) | (targetNameId as u64);
  if (cache.has(key)) {
    let cached = cache.get(key);
    return cached == 0xffffffffffffffff ? 0 : cached;
  }
  let res = findClassDefinitionLocUncached(rootLoc, targetNameId, pool, maxDepth);
  cache.set(key, locIsNull(res) ? 0xffffffffffffffff : res);
  return res;
}

export function findComponentDeclInClass(classLoc: u64, compNameId: u32, pool: ArenaStringPool, maxDepth: i32 = 120): u64 {
  if (locIsNull(classLoc) || compNameId == 0 || maxDepth <= 0) return 0;
  let ch = locFirstChild(classLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      let decl = locFindDescendant(ch, SyntaxType.COMPONENT_DECLARATION);
      while (!locIsNull(decl)) {
        let idLoc = locFindDescendant(decl, SyntaxType.IDENTIFIER);
        if (locIsNull(idLoc)) idLoc = locFindDescendant(decl, SyntaxType.TOKEN_IDENTIFIER_ALT);
        if (!locIsNull(idLoc) && locIntern(pool, idLoc) == compNameId) {
          return decl;
        }
        decl = locNextSibling(decl);
      }
    } else if (t != SyntaxType.CLASS_DEFINITION) {
      let found = findComponentDeclInClass(ch, compNameId, pool, maxDepth - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function findComponentSubscriptsInClass(classLoc: u64, compNameId: u32, pool: ArenaStringPool, flattener: ModelicaFlattener, maxDepth: i32 = 120): u64 {
  if (locIsNull(classLoc) || compNameId == 0 || maxDepth <= 0) return 0;
  let ch = locFirstChild(classLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      let decl = locFindDescendant(ch, SyntaxType.COMPONENT_DECLARATION);
      while (!locIsNull(decl)) {
        let idLoc = locFindDescendant(decl, SyntaxType.IDENTIFIER);
        if (locIsNull(idLoc)) idLoc = locFindDescendant(decl, SyntaxType.TOKEN_IDENTIFIER_ALT);
        if (!locIsNull(idLoc) && locIntern(pool, idLoc) == compNameId) {
          let declSub = flattener.findDeclarationSubscripts(decl);
          if (!locIsNull(declSub)) return declSub;
          return flattener.findClauseSubscripts(ch);
        }
        decl = locNextSibling(decl);
      }
    } else if (t != SyntaxType.CLASS_DEFINITION) {
      let found = findComponentSubscriptsInClass(ch, compNameId, pool, flattener, maxDepth - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function findConstantDeclInClass(classLoc: u64, compNameId: u32, pool: ArenaStringPool, maxDepth: i32 = 120): u64 {
  if (locIsNull(classLoc) || compNameId == 0 || maxDepth <= 0) return 0;
  let ch = locFirstChild(classLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      let tpLoc = locFindDescendant(ch, SyntaxType.TYPE_PREFIX);
      let isConst = false;
      if (!locIsNull(tpLoc)) {
        let tpChild = locFirstChild(tpLoc);
        while (!locIsNull(tpChild)) {
          let tt = locType(tpChild);
          if (tt == SyntaxType.TOKEN_CONSTANT || locMatches(tpChild, "constant")) {
            isConst = true;
            break;
          }
          tpChild = locNextSibling(tpChild);
        }
      }
      if (isConst) {
        let decl = locFindDescendant(ch, SyntaxType.COMPONENT_DECLARATION);
        while (!locIsNull(decl)) {
          let idLoc = locFindDescendant(decl, SyntaxType.IDENTIFIER);
          if (locIsNull(idLoc)) idLoc = locFindDescendant(decl, SyntaxType.TOKEN_IDENTIFIER_ALT);
          if (!locIsNull(idLoc) && locIntern(pool, idLoc) == compNameId) {
            return decl;
          }
          decl = locNextSibling(decl);
        }
      }
    } else if (t != SyntaxType.CLASS_DEFINITION) {
      let found = findConstantDeclInClass(ch, compNameId, pool, maxDepth - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function findFunctionOutputCompClause(fnClassLoc: u64, maxDepth: i32 = 120): u64 {
  if (locIsNull(fnClassLoc) || maxDepth <= 0) return 0;
  let ch = locFirstChild(fnClassLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      let isOutput = false;
      let tpLoc = locFindDescendant(ch, SyntaxType.TYPE_PREFIX);
      if (!locIsNull(tpLoc)) {
        if (locMatches(tpLoc, "output")) {
          isOutput = true;
        } else {
          let tpChild = locFirstChild(tpLoc);
          while (!locIsNull(tpChild)) {
            let tt = locType(tpChild);
            if (tt == SyntaxType.TOKEN_OUTPUT || locMatches(tpChild, "output")) {
              isOutput = true;
              break;
            }
            tpChild = locNextSibling(tpChild);
          }
        }
      }
      if (!isOutput && (locStartsWith(ch, "output") || locMatches(ch, "output") || !locIsNull(locFindDescendant(ch, SyntaxType.TOKEN_OUTPUT)))) {
        isOutput = true;
      }
      if (isOutput) return ch;
    } else if (t != SyntaxType.CLASS_DEFINITION) {
      let found = findFunctionOutputCompClause(ch, maxDepth - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function findFunctionOutputCompDecl(fnClassLoc: u64, pool: ArenaStringPool, maxDepth: i32 = 120): u64 {
  let clause = findFunctionOutputCompClause(fnClassLoc, maxDepth);
  if (locIsNull(clause)) return 0;
  let decl = locFindDescendant(clause, SyntaxType.COMPONENT_DECLARATION);
  if (!locIsNull(decl)) return decl;
  return clause;
}


export function findClassByPtrUncached(rootLoc: u64, targetPtr: u32, maxDepth: i32): u64 {
  if (locPtr(rootLoc) == targetPtr) return rootLoc;
  if (maxDepth <= 0) return 0;
  let ch = locFirstChild(rootLoc);
  while (!locIsNull(ch)) {
    let cp = locPtr(ch);
    if (cp == targetPtr) return ch;
    let t = locType(ch);
    if (
      t != SyntaxType.EQUATION_SECTION &&
      t != SyntaxType.ALGORITHM_SECTION &&
      t != SyntaxType.COMPONENT_CLAUSE &&
      t != SyntaxType.COMPONENT_CLAUSE1 &&
      t != SyntaxType.EXTENDS_CLAUSE &&
      t != SyntaxType.IMPORT_CLAUSE &&
      t != SyntaxType.ANNOTATION_CLAUSE &&
      t != SyntaxType.DESCRIPTION &&
      t != SyntaxType.STRING_LITERAL &&
      t != SyntaxType.EXTERNAL_FUNCTION_CALL
    ) {
      let found = findClassByPtrUncached(ch, targetPtr, maxDepth - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function findClassByPtr(rootLoc: u64, targetPtr: u32, maxDepth: i32 = 120): u64 {
  if (locIsNull(rootLoc) || targetPtr == 0) return 0;
  if (locPtr(rootLoc) == targetPtr) return rootLoc;
  if (maxDepth != 120) {
    return findClassByPtrUncached(rootLoc, targetPtr, maxDepth);
  }
  if (getClassByPtrCachePtr() == 0) {
    setClassByPtrCachePtr(changetype<usize>(createMap64To64()));
  }
  let cache = changetype<UnmanagedMap64To64>(getClassByPtrCachePtr());
  let key: u64 = ((locPtr(rootLoc) as u64) << 32) | (targetPtr as u64);
  if (cache.has(key)) {
    let cached = cache.get(key);
    return cached == 0xffffffffffffffff ? 0 : cached;
  }
  let res = findClassByPtrUncached(rootLoc, targetPtr, maxDepth);
  cache.set(key, locIsNull(res) ? 0xffffffffffffffff : res);
  return res;
}

export function findEnclosingClassDefinitionLocUncached(parentLoc: u64, targetLoc: u64, targetOff: u32, targetEnd: u32, targetPtr: u32): u64 {
  let ch = locFirstChild(parentLoc);
  while (!locIsNull(ch)) {
    let off = locOffset(ch);
    let len = locLen(ch);
    if (off <= targetOff && off + len >= targetEnd) {
      let ct = locType(ch);
      if (ct == SyntaxType.CLASS_DEFINITION) {
        if (locPtr(ch) != targetPtr && (off < targetOff || off + len > targetEnd)) {
          let inner = findEnclosingClassDefinitionLocUncached(ch, targetLoc, targetOff, targetEnd, targetPtr);
          return !locIsNull(inner) ? inner : ch;
        } else {
          return 0;
        }
      }
      if (ct != SyntaxType.EQUATION_SECTION && ct != SyntaxType.ALGORITHM_SECTION && ct != SyntaxType.ANNOTATION_CLAUSE && ct != SyntaxType.STRING_LITERAL) {
        let inner = findEnclosingClassDefinitionLocUncached(ch, targetLoc, targetOff, targetEnd, targetPtr);
        if (!locIsNull(inner)) return inner;
      }
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function findEnclosingClassDefinitionLoc(parentLoc: u64, targetLoc: u64): u64 {
  if (locIsNull(parentLoc) || locIsNull(targetLoc)) return 0;
  if (getEnclosingClassCachePtr() == 0) {
    setEnclosingClassCachePtr(changetype<usize>(createMap64To64()));
  }
  let cache = changetype<UnmanagedMap64To64>(getEnclosingClassCachePtr());
  let targetPtr = locPtr(targetLoc);
  let key: u64 = ((locPtr(parentLoc) as u64) << 32) | (targetPtr as u64);
  if (cache.has(key)) {
    let cached = cache.get(key);
    return cached == 0xffffffffffffffff ? 0 : cached;
  }
  let targetOff = locOffset(targetLoc);
  let targetEnd = targetOff + locLen(targetLoc);
  let res = findEnclosingClassDefinitionLocUncached(parentLoc, targetLoc, targetOff, targetEnd, targetPtr);
  cache.set(key, locIsNull(res) ? 0xffffffffffffffff : res);
  return res;
}

export function isConnectorClassLoc(classLoc: u64): boolean {
  if (locIsNull(classLoc)) return false;
  let prefixes = locFindChild(classLoc, SyntaxType.CLASS_PREFIXES);
  if (locIsNull(prefixes)) prefixes = locFindDescendant(classLoc, SyntaxType.CLASS_PREFIXES);
  if (!locIsNull(prefixes)) {
    return !locIsNull(locFindDescendant(prefixes, SyntaxType.TOKEN_CONNECTOR));
  }
  return !locIsNull(locFindDescendant(classLoc, SyntaxType.TOKEN_CONNECTOR));
}

export function isRecordClassLoc(classLoc: u64): boolean {
  if (locIsNull(classLoc)) return false;
  let prefixes = locFindChild(classLoc, SyntaxType.CLASS_PREFIXES);
  if (locIsNull(prefixes)) prefixes = locFindDescendant(classLoc, SyntaxType.CLASS_PREFIXES);
  if (!locIsNull(prefixes)) {
    return !locIsNull(locFindDescendant(prefixes, SyntaxType.TOKEN_RECORD));
  }
  return !locIsNull(locFindDescendant(classLoc, SyntaxType.TOKEN_RECORD));
}

export function isOperatorRecordClassLoc(classLoc: u64): boolean {
  if (locIsNull(classLoc)) return false;
  let prefixes = locFindChild(classLoc, SyntaxType.CLASS_PREFIXES);
  if (locIsNull(prefixes)) prefixes = locFindDescendant(classLoc, SyntaxType.CLASS_PREFIXES);
  if (!locIsNull(prefixes)) {
    return !locIsNull(locFindDescendant(prefixes, SyntaxType.TOKEN_OPERATOR)) || locMatches(prefixes, "operator");
  }
  return !locIsNull(locFindDescendant(classLoc, SyntaxType.TOKEN_OPERATOR));
}

export function isPackageClassLoc(classLoc: u64): boolean {
  if (locIsNull(classLoc)) return false;
  let prefixes = locFindChild(classLoc, SyntaxType.CLASS_PREFIXES);
  if (locIsNull(prefixes)) prefixes = locFindDescendant(classLoc, SyntaxType.CLASS_PREFIXES);
  if (!locIsNull(prefixes)) {
    return !locIsNull(locFindDescendant(prefixes, SyntaxType.TOKEN_PACKAGE)) || locMatches(prefixes, "package");
  }
  return !locIsNull(locFindDescendant(classLoc, SyntaxType.TOKEN_PACKAGE));
}

export function isFunctionClassLoc(classLoc: u64): boolean {
  if (locIsNull(classLoc)) return false;
  let prefixes = locFindChild(classLoc, SyntaxType.CLASS_PREFIXES);
  if (locIsNull(prefixes)) prefixes = locFindDescendant(classLoc, SyntaxType.CLASS_PREFIXES);
  if (!locIsNull(prefixes)) {
    return !locIsNull(locFindDescendant(prefixes, SyntaxType.TOKEN_FUNCTION)) || locMatches(prefixes, "function");
  }
  return !locIsNull(locFindDescendant(classLoc, SyntaxType.TOKEN_FUNCTION));
}

export function extractStoredDefWithinPrefix(storedDefLoc: u64, pool: ArenaStringPool): u32 {
  if (locIsNull(storedDefLoc) || locType(storedDefLoc) != SyntaxType.STORED_DEFINITION) return 0;
  let wCh = locFirstChild(storedDefLoc);
  let checked: i32 = 0;
  while (!locIsNull(wCh) && checked < 4) {
    let wt = locType(wCh);
    if (wt == SyntaxType.CLASS_DEFINITION) break;
    if (wt == SyntaxType.WITHIN_CLAUSE || wt == SyntaxType._WITHIN_CLAUSE_) {
      let withinLoc = wt == SyntaxType.WITHIN_CLAUSE ? wCh : locFindDescendant(wCh, SyntaxType.WITHIN_CLAUSE);
      if (!locIsNull(withinLoc)) {
        let wName = locFindDescendant(withinLoc, SyntaxType.NAME);
        if (locIsNull(wName)) wName = locFindDescendant(withinLoc, SyntaxType.IDENTIFIER);
        if (!locIsNull(wName)) {
          return locInternCompact(pool, wName);
        }
      }
      break;
    }
    wCh = locNextSibling(wCh);
    checked++;
  }
  return 0;
}


export function findDeclBindingInConstClause(nodeLoc: u64, constNameId: u32, pool: ArenaStringPool, depth: i32 = 16): u64 {
  if (locIsNull(nodeLoc) || depth <= 0) return 0;
  let t = locType(nodeLoc);
  if (t == SyntaxType.COMPONENT_DECLARATION || t == SyntaxType.COMPONENT_DECLARATION1 || t == SyntaxType.DECLARATION) {
    let decl = t == SyntaxType.DECLARATION ? nodeLoc : locFindChild(nodeLoc, SyntaxType.DECLARATION);
    if (locIsNull(decl) && t != SyntaxType.DECLARATION) decl = locFindDescendant(nodeLoc, SyntaxType.DECLARATION);
    let idSource = !locIsNull(decl) ? decl : nodeLoc;
    let idLoc = locFirstNonEmptyChild(idSource);
    if (!locIsNull(idLoc)) {
      let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
      if (!locIsNull(innerId)) idLoc = innerId;
      if (locIntern(pool, idLoc) == constNameId) {
        let modLoc = locFindChild(idSource, SyntaxType.MODIFICATION);
        if (locIsNull(modLoc)) modLoc = locFindDescendant(idSource, SyntaxType.MODIFICATION);
        if (!locIsNull(modLoc)) return findBindingExpressionLoc(modLoc);
      }
    }
    return 0;
  }
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    let ct = locType(ch);
    if (ct != SyntaxType.TYPE_SPECIFIER && ct != SyntaxType.TYPE_PREFIX && ct != SyntaxType.DESCRIPTION && ct != SyntaxType.MODIFICATION) {
      let found = findDeclBindingInConstClause(ch, constNameId, pool, depth - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function findConstantBindingLocInPackage(pkgLoc: u64, constNameId: u32, pool: ArenaStringPool, maxDepth: i32 = 32): u64 {
  if (locIsNull(pkgLoc) || constNameId == 0 || maxDepth <= 0) return 0;
  let ch = locFirstChild(pkgLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      if (!locIsNull(locFindDescendant(ch, SyntaxType.TOKEN_CONSTANT)) || !locIsNull(locFindMatchingDescendant(ch, "constant"))) {
        let found = findDeclBindingInConstClause(ch, constNameId, pool, 16);
        if (!locIsNull(found)) return found;
      }
    } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION && t != SyntaxType.ANNOTATION_CLAUSE) {
      let found = findConstantBindingLocInPackage(ch, constNameId, pool, maxDepth - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}


export function isTypeClassLoc(classLoc: u64): boolean {
  if (locIsNull(classLoc)) return false;
  let prefixes = locFindChild(classLoc, SyntaxType.CLASS_PREFIXES);
  if (locIsNull(prefixes)) prefixes = locFindDescendant(classLoc, SyntaxType.CLASS_PREFIXES);
  if (!locIsNull(prefixes)) {
    return !locIsNull(locFindDescendant(prefixes, SyntaxType.TOKEN_TYPE)) || locMatches(prefixes, "type");
  }
  return !locIsNull(locFindDescendant(classLoc, SyntaxType.TOKEN_TYPE)) || locMatches(classLoc, "type");
}

export function isExpandableConnectorClassLoc(classLoc: u64, rootLoc: u64 = 0, pool: ArenaStringPool | null = null): boolean {
  if (locIsNull(classLoc)) return false;
  let prefixes = locFindChild(classLoc, SyntaxType.CLASS_PREFIXES);
  if (locIsNull(prefixes)) prefixes = locFindDescendant(classLoc, SyntaxType.CLASS_PREFIXES);
  if (!locIsNull(prefixes)) {
    let exp = locFindDescendant(prefixes, SyntaxType.TOKEN_EXPANDABLE);
    let conn = locFindDescendant(prefixes, SyntaxType.TOKEN_CONNECTOR);
    if (!locIsNull(exp) && locLen(exp) > 0 && !locIsNull(conn) && locLen(conn) > 0) return true;
    if (locMatches(prefixes, "expandable") && (locMatches(prefixes, "connector") || (!locIsNull(conn) && locLen(conn) > 0))) return true;
  }
  let exp = locFindDescendant(classLoc, SyntaxType.TOKEN_EXPANDABLE);
  let conn = locFindDescendant(classLoc, SyntaxType.TOKEN_CONNECTOR);
  if (!locIsNull(exp) && locLen(exp) > 0 && !locIsNull(conn) && locLen(conn) > 0) return true;
  if (locMatches(classLoc, "expandable") && locMatches(classLoc, "connector")) return true;

  if (rootLoc != 0 && pool != null) {
    let compLoc = findCompositionLoc(classLoc);
    if (!locIsNull(compLoc)) {
      let ch = locFirstChild(compLoc);
      while (!locIsNull(ch)) {
        if (locType(ch) == SyntaxType.EXTENDS_CLAUSE) {
          let nameLoc = locFindDescendant(ch, SyntaxType.NAME);
          if (locIsNull(nameLoc)) nameLoc = locFindDescendant(ch, SyntaxType.IDENTIFIER);
          if (!locIsNull(nameLoc)) {
            let baseId = locIntern(pool, nameLoc);
            let baseLoc = findClassDefinitionLoc(rootLoc, baseId, pool);
            if (!locIsNull(baseLoc) && baseLoc != classLoc && isExpandableConnectorClassLoc(baseLoc, rootLoc, pool)) {
              return true;
            }
          }
        }
        ch = locNextSibling(ch);
      }
    }
  }

  return false;
}

export function functionDeclHasArrayInput(fnLoc: u64, pool: ArenaStringPool | null = null, flattener: ModelicaFlattener | null = null): boolean {
  let comp = findCompositionLoc(fnLoc);
  if (locIsNull(comp)) return false;
  let ch = locFirstChild(comp);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    let clauseLoc = t == SyntaxType.ELEMENT ? locFirstChild(ch) : ch;
    while (!locIsNull(clauseLoc)) {
      let ct = locType(clauseLoc);
      if (ct == SyntaxType.COMPONENT_CLAUSE || ct == SyntaxType.COMPONENT_CLAUSE1) {
        let tp = locFindDescendant(clauseLoc, SyntaxType.TYPE_PREFIX);
        if (!locIsNull(tp) && (!locIsNull(locFindDescendant(tp, SyntaxType.TOKEN_INPUT)) || !locIsNull(locFindMatchingDescendant(tp, "input")))) {
          if (!locIsNull(locFindDescendant(clauseLoc, SyntaxType.ARRAY_SUBSCRIPTS))) return true;
          if (pool != null && flattener != null) {
            let tsLoc = locFindDescendant(clauseLoc, SyntaxType.TYPE_SPECIFIER);
            if (!locIsNull(tsLoc) &&
                !locMatches(tsLoc, "Real") && !locMatches(tsLoc, "Integer") &&
                !locMatches(tsLoc, "Boolean") && !locMatches(tsLoc, "String")) {
              let tsId = locIntern(pool, tsLoc);
              let typeCls = flattener.findClassLoc(fnLoc, tsId, pool);
              if (locIsNull(typeCls)) typeCls = flattener.findClassLoc(flattener.rootProgramLoc, tsId, pool);
              if (!locIsNull(typeCls) && !locIsNull(flattener.findTypeArraySubscriptsLoc(typeCls, pool, 6))) return true;
            }
          }
        }
        break;
      }
      if (ct == SyntaxType.TOKEN_PUBLIC || ct == SyntaxType.TOKEN_PROTECTED) {
        clauseLoc = locNextSibling(clauseLoc);
        continue;
      }
      break;
    }
    ch = locNextSibling(ch);
  }
  return false;
}

export function getExprDimensions(dae: DaeBuilder, exprId: u32, pool: ArenaStringPool | null = null, flattenerPtr: usize = 0): u64 {
  if (exprId >= dae.exprCount) return 0;
  let kind = dae.getExprKind(exprId);
  if (kind == ExprKind.ArrayCtor) {
    let d1 = dae.getExprData1(exprId);
    let d2: u32 = 0;
    let firstElem = d1 > 0 ? getArrayCtorElement(dae, exprId, 0) : dae.getExprLeft(exprId);
    if (firstElem != 0xffffffff && dae.getExprKind(firstElem) == ExprKind.ArrayCtor) {
      d2 = dae.getExprData1(firstElem);
    }
    return ((d1 as u64) << 32) | (d2 as u64);
  }
  if (kind == ExprKind.Unary || kind == ExprKind.Negate) {
    return getExprDimensions(dae, dae.getExprLeft(exprId), pool, flattenerPtr);
  }
  if (kind == ExprKind.Binary) {
    let dl = getExprDimensions(dae, dae.getExprLeft(exprId), pool, flattenerPtr);
    let dr = getExprDimensions(dae, dae.getExprRight(exprId), pool, flattenerPtr);
    let op = dae.getExprData1(exprId);
    if (op == (BinOp.Mul as u32)) {
      if (dl == 0) return dr;
      if (dr == 0) return dl;
      let l1 = (dl >> 32) as u32;
      let l2 = (dl & 0xffffffff) as u32;
      let r1 = (dr >> 32) as u32;
      let r2 = (dr & 0xffffffff) as u32;
      if (l2 == 0 && r2 == 0) return 0;
      if (l2 > 0 && r2 == 0) return (l1 as u64) << 32;
      if (l2 == 0 && r2 > 0) return (r2 as u64) << 32;
      return ((l1 as u64) << 32) | (r2 as u64);
    }
    if (dl != 0) return dl;
    return dr;
  }
  if (kind == ExprKind.Name && pool != null) {
    let nameId = dae.getExprData1(exprId);
    if (dae.lookupVariableByName(nameId) >= 0) return 0;
    let nLen = pool.stringLengths.get(nameId);
    if (nLen > 0 && pool.charBuffer.get(pool.stringOffsets.get(nameId) + nLen - 1) == 93) {
      if (flattenerPtr == 0 || !changetype<ModelicaFlattener>(flattenerPtr).hasArrayShape(nameId)) {
        return 0;
      }
    }
    if (flattenerPtr != 0) {
      let flattener = changetype<ModelicaFlattener>(flattenerPtr);
      let shapeId: u32 = 0;
      if (flattener.hasArrayShape(nameId)) {
        shapeId = nameId;
      } else if (flattener.scopeStackPtr != 0) {
        let pfx = changetype<ScopeStack>(flattener.scopeStackPtr).currentPrefixPathId;
        if (pfx != 0) {
          let prefixed = pool.concatIds(pfx, nameId);
          if (flattener.hasArrayShape(prefixed)) shapeId = prefixed;
          else if (dae.lookupVariableByName(concatArrayIndex1D(pool, prefixed, 1)) >= 0 ||
                   dae.lookupVariableByName(concatArrayIndex2D(pool, prefixed, 1, 1)) >= 0) {
            nameId = prefixed;
          }
        }
      }
      if (shapeId != 0) {
        let d1 = flattener.getArrayShapeDim(shapeId, 1);
        let d2 = flattener.getArrayShapeDim(shapeId, 2);
        if (d1 > 0) {
          return ((d1 as u64) << 32) | (d2 as u64);
        }
      }
    }
    let test2 = concatArrayIndex2D(pool, nameId, 1, 1);
    if (dae.lookupVariableByName(test2) >= 0) {
      let d1: u32 = 1;
      while (dae.lookupVariableByName(concatArrayIndex2D(pool, nameId, d1 + 1, 1)) >= 0) d1++;
      let d2: u32 = 1;
      while (dae.lookupVariableByName(concatArrayIndex2D(pool, nameId, 1, d2 + 1)) >= 0) d2++;
      return ((d1 as u64) << 32) | (d2 as u64);
    }
    let test1 = concatArrayIndex1D(pool, nameId, 1);
    if (dae.lookupVariableByName(test1) >= 0) {
      let d1: u32 = 1;
      while (dae.lookupVariableByName(concatArrayIndex1D(pool, nameId, d1 + 1)) >= 0) d1++;
      return (d1 as u64) << 32;
    }
    let isPrefix1 = false;
    for (let v: u32 = 0; v < dae.varCount; v++) {
      if (pool.hasPrefix(dae.getVarNameId(v), test1)) {
        isPrefix1 = true;
        break;
      }
    }
    if (isPrefix1) {
      let d1: u32 = 1;
      while (d1 < 10000) {
        let nextTest = concatArrayIndex1D(pool, nameId, d1 + 1);
        let hasNext = false;
        for (let v: u32 = 0; v < dae.varCount; v++) {
          if (pool.hasPrefix(dae.getVarNameId(v), nextTest)) {
            hasNext = true;
            break;
          }
        }
        if (hasNext) d1++;
        else break;
      }
      return (d1 as u64) << 32;
    }
    if (flattenerPtr != 0 && changetype<ModelicaFlattener>(flattenerPtr).evalDimDepth < 8) {
      let flattener = changetype<ModelicaFlattener>(flattenerPtr);
      flattener.evalDimDepth++;
      let baseSrcNameId = stripTrailingSubscriptsId(pool, nameId);
      let declSub: u64 = 0;
      if (pool.hasDot(baseSrcNameId)) {
        let pkgId = pool.getParentPrefix(baseSrcNameId);
        let compId = getPathLastPart(pool, baseSrcNameId);
        let pkgLoc = flattener.findClassLoc(flattener.currentClassLoc, pkgId, pool);
        if (locIsNull(pkgLoc)) pkgLoc = flattener.findClassLoc(flattener.rootProgramLoc, pkgId, pool);
        if (locIsNull(pkgLoc)) {
          let recTypeId = flattener.findComponentTypeIdRecursive(flattener.currentClassLoc, pkgId, pool);
          if (recTypeId == 0 && !locIsNull(flattener.rootClassLoc) && flattener.rootClassLoc != flattener.currentClassLoc) {
            recTypeId = flattener.findComponentTypeIdRecursive(flattener.rootClassLoc, pkgId, pool);
          }
          if (recTypeId == 0 && !locIsNull(flattener.rootProgramLoc) && !locIsNull(flattener.currentClassLoc)) {
            let encLoc = findEnclosingClassDefinitionLoc(flattener.rootProgramLoc, flattener.currentClassLoc);
            while (!locIsNull(encLoc) && recTypeId == 0) {
              recTypeId = flattener.findComponentTypeIdRecursive(encLoc, pkgId, pool);
              encLoc = findEnclosingClassDefinitionLoc(flattener.rootProgramLoc, encLoc);
            }
          }
          if (recTypeId != 0) {
            pkgLoc = flattener.findClassLoc(flattener.currentClassLoc, recTypeId, pool);
            if (locIsNull(pkgLoc) && !locIsNull(flattener.rootClassLoc)) pkgLoc = flattener.findClassLoc(flattener.rootClassLoc, recTypeId, pool);
            if (locIsNull(pkgLoc)) pkgLoc = flattener.findClassLoc(flattener.rootProgramLoc, recTypeId, pool);
          }
        }
        if (!locIsNull(pkgLoc)) {
          let modBindDims = flattener.resolveComponentBindingDimsInClass(pkgLoc, compId, pool);
          if (modBindDims != 0) {
            flattener.evalDimDepth--;
            return modBindDims;
          }
          declSub = findComponentSubscriptsInClass(pkgLoc, compId, pool, flattener);
        }
      } else {
        declSub = findComponentSubscriptsInClass(flattener.currentClassLoc, baseSrcNameId, pool, flattener);
        if (locIsNull(declSub)) declSub = findComponentSubscriptsInClass(flattener.rootProgramLoc, baseSrcNameId, pool, flattener);
      }
      if (!locIsNull(declSub)) {
        let dims = parseArrayDimensionsLoc(declSub, dae, pool);
        if (dims != 0 && dims != 0xffffffffffffffff) {
          flattener.evalDimDepth--;
          return dims;
        }
      }
      flattener.evalDimDepth--;
    }
  }
  if (kind == ExprKind.Comprehension) {
    let iterCount = dae.getExprRight(exprId);
    if (iterCount == 1 && exprId + 1 < dae.exprCount && dae.getExprKind(exprId + 1) == ExprKind.Tuple) {
      let rangeId = dae.getExprLeft(exprId + 1);
      if (rangeId != 0xffffffff) return getExprDimensions(dae, rangeId, pool, flattenerPtr);
    }
  }
  if (kind == ExprKind.Range) {
    let startId = dae.getExprData1(exprId);
    let stepId = dae.getExprLeft(exprId);
    let stopId = dae.getExprRight(exprId);
    let sVal: i32 = -1;
    let eVal: i32 = -1;
    let stVal: i32 = 1;
    if (startId < dae.exprCount && (dae.getExprKind(startId) == ExprKind.IntLiteral || dae.getExprKind(startId) == ExprKind.EnumLiteral)) sVal = dae.getExprData1(startId) as i32;
    else if (flattenerPtr != 0) sVal = changetype<ModelicaFlattener>(flattenerPtr).evalConstIntArg(startId);
    if (stopId < dae.exprCount && (dae.getExprKind(stopId) == ExprKind.IntLiteral || dae.getExprKind(stopId) == ExprKind.EnumLiteral)) eVal = dae.getExprData1(stopId) as i32;
    else if (flattenerPtr != 0) eVal = changetype<ModelicaFlattener>(flattenerPtr).evalConstIntArg(stopId);
    if (stepId != 0xffffffff) {
      if (stepId < dae.exprCount && dae.getExprKind(stepId) == ExprKind.IntLiteral) stVal = dae.getExprData1(stepId) as i32;
      else if (flattenerPtr != 0) stVal = changetype<ModelicaFlattener>(flattenerPtr).evalConstIntArg(stepId);
    }
    if (stVal != 0 && sVal != -1 && eVal != -1) {
      let count = ((eVal - sVal) / stVal) + 1;
      if (count > 0) return (count as u64) << 32;
    }
    return 0;
  }
  if (kind == ExprKind.IfElse) {
    let condId = dae.getExprData1(exprId);
    let thenId = dae.getExprLeft(exprId);
    let elseId = dae.getExprRight(exprId);
    if (condId < dae.exprCount && dae.getExprKind(condId) == ExprKind.BoolLiteral) {
      return dae.getExprData1(condId) != 0
        ? getExprDimensions(dae, thenId, pool, flattenerPtr)
        : getExprDimensions(dae, elseId, pool, flattenerPtr);
    }
    let td = getExprDimensions(dae, thenId, pool, flattenerPtr);
    let ed = getExprDimensions(dae, elseId, pool, flattenerPtr);
    if (td != 0 && td == ed) return td;
    return td != 0 ? td : ed;
  }
  if (kind == ExprKind.Call && pool != null) {
    let fnId = dae.getExprData1(exprId);
    let argCount = dae.getExprRight(exprId);
    if (poolMatchesSimple(pool, fnId, "zeros") || poolMatchesSimple(pool, fnId, "ones")) {
      if (argCount == 1) {
        let leftId = dae.getExprLeft(exprId);
        let d1: i32 = -1;
        if (flattenerPtr != 0) {
          d1 = changetype<ModelicaFlattener>(flattenerPtr).evalConstIntArg(leftId);
        }
        if (d1 < 0 && leftId < dae.exprCount && dae.getExprKind(leftId) == ExprKind.IntLiteral) {
          d1 = dae.getExprData1(leftId) as i32;
        }
        return d1 > 0 ? ((d1 as u64) << 32) : 0;
      } else if (argCount == 2) {
        let leftId = dae.getExprLeft(exprId);
        let d1: i32 = -1;
        if (flattenerPtr != 0) d1 = changetype<ModelicaFlattener>(flattenerPtr).evalConstIntArg(leftId);
        if (d1 < 0 && leftId < dae.exprCount && dae.getExprKind(leftId) == ExprKind.IntLiteral) d1 = dae.getExprData1(leftId) as i32;
        let rightTupleId = exprId + 1;
        let d2: i32 = -1;
        if (rightTupleId < dae.exprCount && dae.getExprKind(rightTupleId) == ExprKind.Tuple) {
          let tArg = dae.getExprLeft(rightTupleId);
          if (flattenerPtr != 0) d2 = changetype<ModelicaFlattener>(flattenerPtr).evalConstIntArg(tArg);
          if (d2 < 0 && tArg < dae.exprCount && dae.getExprKind(tArg) == ExprKind.IntLiteral) d2 = dae.getExprData1(tArg) as i32;
        }
        return ((d1 > 0 ? (d1 as u64) : 0) << 32) | (d2 > 0 ? (d2 as u64) : 0);
      }
    } else if (poolMatchesSimple(pool, fnId, "fill")) {
      if (argCount >= 2) {
        let arg1 = dae.getCallArgExprId(exprId, 1);
        let d1: i32 = flattenerPtr != 0 ? changetype<ModelicaFlattener>(flattenerPtr).evalConstIntArg(arg1) : -1;
        if (d1 < 0 && arg1 < dae.exprCount && dae.getExprKind(arg1) == ExprKind.IntLiteral) d1 = dae.getExprData1(arg1) as i32;
        let d2: i32 = 0;
        if (argCount >= 3) {
          let arg2 = dae.getCallArgExprId(exprId, 2);
          d2 = flattenerPtr != 0 ? changetype<ModelicaFlattener>(flattenerPtr).evalConstIntArg(arg2) : -1;
          if (d2 < 0 && arg2 < dae.exprCount && dae.getExprKind(arg2) == ExprKind.IntLiteral) d2 = dae.getExprData1(arg2) as i32;
        }
        if (d1 > 0) return ((d1 as u64) << 32) | (d2 > 0 ? (d2 as u64) : 0);
      }
    } else if (poolMatchesSimple(pool, fnId, "identity") && argCount == 1) {
      let arg0 = dae.getExprLeft(exprId);
      let d1: i32 = flattenerPtr != 0 ? changetype<ModelicaFlattener>(flattenerPtr).evalConstIntArg(arg0) : -1;
      if (d1 < 0 && arg0 < dae.exprCount && dae.getExprKind(arg0) == ExprKind.IntLiteral) d1 = dae.getExprData1(arg0) as i32;
      if (d1 > 0) return ((d1 as u64) << 32) | (d1 as u64);
    } else if (poolMatchesSimple(pool, fnId, "linspace") && argCount == 3) {
      let arg2 = dae.getCallArgExprId(exprId, 2);
      let d1: i32 = flattenerPtr != 0 ? changetype<ModelicaFlattener>(flattenerPtr).evalConstIntArg(arg2) : -1;
      if (d1 < 0 && arg2 < dae.exprCount && dae.getExprKind(arg2) == ExprKind.IntLiteral) d1 = dae.getExprData1(arg2) as i32;
      if (d1 > 0) return (d1 as u64) << 32;
    } else if (poolMatchesSimple(pool, fnId, "diagonal") && argCount == 1) {
      let sub = getExprDimensions(dae, dae.getExprLeft(exprId), pool, flattenerPtr);
      let d1 = (sub >> 32) as u32;
      if (d1 > 0) return ((d1 as u64) << 32) | (d1 as u64);
    } else if (poolMatchesSimple(pool, fnId, "transpose") && argCount == 1) {
      let sub = getExprDimensions(dae, dae.getExprLeft(exprId), pool, flattenerPtr);
      let d1 = (sub >> 32) as u32;
      let d2 = (sub & 0xffffffff) as u32;
      if (d1 > 0 && d2 > 0) return ((d2 as u64) << 32) | (d1 as u64);
      if (d1 > 0) return (1 as u64) << 32 | (d1 as u64);
    } else if (poolMatchesSimple(pool, fnId, "vector") && argCount == 1) {
      let sub = getExprDimensions(dae, dae.getExprLeft(exprId), pool, flattenerPtr);
      let d1 = (sub >> 32) as u32;
      let d2 = (sub & 0xffffffff) as u32;
      if (d1 > 0) return ((d1 * (d2 > 0 ? d2 : 1)) as u64) << 32;
    } else if (
      poolMatchesSimple(pool, fnId, "sum") || poolMatchesSimple(pool, fnId, "product") ||
      poolMatchesSimple(pool, fnId, "scalar") || poolMatchesSimple(pool, fnId, "ndims") ||
      poolMatchesSimple(pool, fnId, "cardinality") || poolMatchesSimple(pool, fnId, "edge") ||
      poolMatchesSimple(pool, fnId, "change") || poolMatchesSimple(pool, fnId, "initial") ||
      poolMatchesSimple(pool, fnId, "terminal") || poolMatchesSimple(pool, fnId, "inStream") ||
      poolMatchesSimple(pool, fnId, "actualStream") || poolMatchesSimple(pool, fnId, "semiLinear") ||
      poolMatchesSimple(pool, fnId, "anyTrue") || poolMatchesSimple(pool, fnId, "andTrue") ||
      poolMatchesSimple(pool, fnId, "allTrue") || poolMatchesSimple(pool, fnId, "oneTrue") ||
      poolMatchesSimple(pool, fnId, "countTrue") || poolMatchesSimple(pool, fnId, "firstTrueIndex") ||
      (poolMatchesSimple(pool, fnId, "size") && argCount >= 2) ||
      ((poolMatchesSimple(pool, fnId, "min") || poolMatchesSimple(pool, fnId, "max")) && argCount == 1)
    ) {
      return 0;
    } else if (flattenerPtr != 0 && changetype<ModelicaFlattener>(flattenerPtr).evalDimDepth < 8) {
      let flattener = changetype<ModelicaFlattener>(flattenerPtr);
      flattener.evalDimDepth++;
      let fnLoc = flattener.findClassLoc(flattener.currentClassLoc, fnId, pool);
      if (locIsNull(fnLoc)) fnLoc = flattener.findClassLoc(flattener.rootProgramLoc, fnId, pool);
      if (!locIsNull(fnLoc)) {
        let outDecl = findFunctionOutputCompDecl(fnLoc, pool);
        if (!locIsNull(outDecl)) {
          let declSub = flattener.findDeclarationSubscripts(outDecl);
          let outClause: u64 = 0;
          if (locIsNull(declSub)) {
            outClause = findFunctionOutputCompClause(fnLoc);
            if (!locIsNull(outClause)) declSub = flattener.findClauseSubscripts(outClause);
          }
          if (locIsNull(declSub)) {
            if (locIsNull(outClause)) outClause = findFunctionOutputCompClause(fnLoc);
            if (!locIsNull(outClause)) {
              let outTsLoc = locFindDescendant(outClause, SyntaxType.TYPE_SPECIFIER);
              if (!locIsNull(outTsLoc) &&
                  !locMatches(outTsLoc, "Real") && !locMatches(outTsLoc, "Integer") &&
                  !locMatches(outTsLoc, "Boolean") && !locMatches(outTsLoc, "String")) {
                let outTsId = locIntern(pool, outTsLoc);
                let outTypeCls = flattener.findClassLoc(fnLoc, outTsId, pool);
                if (locIsNull(outTypeCls)) outTypeCls = flattener.findClassLoc(flattener.rootProgramLoc, outTsId, pool);
                if (!locIsNull(outTypeCls)) {
                  declSub = flattener.findTypeArraySubscriptsLoc(outTypeCls, pool, 6);
                }
              }
            }
          }
          if (!locIsNull(declSub)) {
            let outDims = flattener.resolveFunctionOutputDim(fnLoc, declSub, exprId, pool);
            if (outDims != 0) {
              flattener.evalDimDepth--;
              return outDims;
            }
          }
          let outDims = flattener.resolveFunctionOutputDimsFromBinding(fnLoc, outDecl, exprId, pool);
          if (outDims != 0) {
            flattener.evalDimDepth--;
            return outDims;
          }
          if (locIsNull(declSub) && functionDeclHasArrayInput(fnLoc, pool, flattener)) {
            flattener.evalDimDepth--;
            return 0;
          }
        }
      }
      for (let a: u32 = 0; a < argCount; a++) {
        let aId = a == 0 ? dae.getExprLeft(exprId) : (exprId + a < dae.exprCount ? dae.getExprLeft(exprId + a) : 0xffffffff);
        if (aId != 0xffffffff) {
          let argDims = getExprDimensions(dae, aId, pool, flattenerPtr);
          if (argDims > 0) {
            flattener.evalDimDepth--;
            return argDims;
          }
        }
      }
      flattener.evalDimDepth--;
    }
  }
  return 0;
}



export function findSubscriptedArrayForVar(loc: u64, varNameId: u32, pool: ArenaStringPool): u32 {
  if (locIsNull(loc)) return 0;
  let t = locType(loc);
  if (t == SyntaxType.COMPONENT_REFERENCE) {
    let subsLoc = locFindDescendant(loc, SyntaxType.ARRAY_SUBSCRIPTS);
    if (!locIsNull(subsLoc)) {
      let subId = locFindDescendant(subsLoc, SyntaxType.IDENTIFIER);
      if (locIsNull(subId)) subId = locFindDescendant(subsLoc, SyntaxType.TOKEN_IDENTIFIER_ALT);
      if (!locIsNull(subId) && locIntern(pool, subId) == varNameId) {
        let baseIdLoc = locFindDescendant(loc, SyntaxType.IDENTIFIER);
        if (locIsNull(baseIdLoc)) baseIdLoc = locFindDescendant(loc, SyntaxType.TOKEN_IDENTIFIER_ALT);
        if (!locIsNull(baseIdLoc)) return locIntern(pool, baseIdLoc);
      }
    }
  }
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    let found = findSubscriptedArrayForVar(ch, varNameId, pool);
    if (found != 0) return found;
    ch = locNextSibling(ch);
  }
  return 0;
}


export function findDirectNestedClassByName(nodeLoc: u64, targetNameId: u32, excludeLoc: u64, pool: ArenaStringPool, maxDepth: i32): u64 {
  if (locIsNull(nodeLoc) || maxDepth <= 0) return 0;
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.CLASS_DEFINITION) {
      if (ch != excludeLoc && getClassNameIdLoc(pool, ch) == targetNameId) return ch;
    } else if (
      t != SyntaxType.COMPONENT_CLAUSE &&
      t != SyntaxType.COMPONENT_CLAUSE1 &&
      t != SyntaxType.EQUATION_SECTION &&
      t != SyntaxType.ALGORITHM_SECTION &&
      t != SyntaxType.EXTERNAL_FUNCTION_CALL
    ) {
      let found = findDirectNestedClassByName(ch, targetNameId, excludeLoc, pool, maxDepth - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

