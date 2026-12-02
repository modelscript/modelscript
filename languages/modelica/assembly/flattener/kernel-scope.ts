// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { UnmanagedMap64To64 } from "../hashmap";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import {
  internStaticString,
  internPoolSlice,
  stripTrailingSubscriptsId,
  findDotInStringPool,
  findLastDotInStringPool,
  getPathLastPart,
  stripPathPrefix,
} from "./strings";
import {
  locMake,
  locMakeRoot,
  locPtr,
  locOffset,
  locIsNull,
  locLen,
  locType,
  locFirstChild,
  locNextSibling,
  locNextNonEmptySibling,
  locFindChild,
  locFindDescendant,
  locFindMatchingDescendant,
  locIntern,
  locMatches,
  locChildCount,
} from "./cst";
import {
  findCompositionLoc,
  getClassNameIdLoc,
  findClassDefinitionLoc,
  findClassByPtr,
  findEnclosingClassDefinitionLoc,
  extractStoredDefWithinPrefix,
  findDirectNestedClassByName,
} from "./cst-lookup";
import {
  findClassModificationLoc,
  populateEnvFromClassModLoc,
  ModificationEnvironment,
  ScopeStack,
} from "./modifications";
import { ModelicaFlattener } from "./kernel";

export function ks_registerScopeResolution(self: ModelicaFlattener, scopeClassNodePtr: u32, nameId: u32, targetClassNodePtr: u32, targetOffset: u32): void {
  if (self.scopeResolutionsPtr == 0 || nameId == 0 || targetClassNodePtr == 0) return;
  let map = changetype<UnmanagedMap64To64>(self.scopeResolutionsPtr);
  let key: u64 = ((scopeClassNodePtr as u64) << 32) | (nameId as u64);
  let val: u64 = targetOffset != 0 ? locMake(targetClassNodePtr, targetOffset) : (targetClassNodePtr as u64);
  map.set(key, val);
}

export function ks_clearScopeResolutions(self: ModelicaFlattener): void {
  if (self.scopeResolutionsPtr != 0) {
    changetype<UnmanagedMap64To64>(self.scopeResolutionsPtr).clear();
  }
}

export function ks_registerEnumLiteral(self: ModelicaFlattener, nameId: u32, ordinal: u32, fullPathId: u32): void {
  if (self.enumLiteralsPtr == 0 || nameId == 0) return;
  let map = changetype<UnmanagedMap64To64>(self.enumLiteralsPtr);
  let val: u64 = ((ordinal as u64) << 32) | (fullPathId as u64);
  map.set(nameId as u64, val);
}

export function ks_clearEnumLiterals(self: ModelicaFlattener): void {
  if (self.enumLiteralsPtr != 0) {
    changetype<UnmanagedMap64To64>(self.enumLiteralsPtr).clear();
  }
}

export function ks_lookupEnumLiteral(self: ModelicaFlattener, nameId: u32): u64 {
  if (self.enumLiteralsPtr == 0 || nameId == 0) return 0;
  let map = changetype<UnmanagedMap64To64>(self.enumLiteralsPtr);
  if (map.has(nameId as u64)) {
    return map.get(nameId as u64);
  }
  return 0;
}

export function ks_registerScopeConstReal(self: ModelicaFlattener, scopeClassNodePtr: u32, nameId: u32, val: f64): void {
  if (self.scopeConstRealsPtr == 0 || nameId == 0) return;
  let map = changetype<UnmanagedMap64To64>(self.scopeConstRealsPtr);
  let key: u64 = ((scopeClassNodePtr as u64) << 32) | (nameId as u64);
  map.set(key, reinterpret<u64>(val));
}

export function ks_clearScopeConstReals(self: ModelicaFlattener): void {
  if (self.scopeConstRealsPtr != 0) {
    changetype<UnmanagedMap64To64>(self.scopeConstRealsPtr).clear();
  }
}

export function ks_lookupScopeConstReal(self: ModelicaFlattener, scopeClassLoc: u64, nameId: u32): bool {
  if (self.scopeConstRealsPtr == 0 || nameId == 0) return false;
  let map = changetype<UnmanagedMap64To64>(self.scopeConstRealsPtr);
  let scopePtr = locPtr(scopeClassLoc);
  if (scopePtr != 0) {
    let key: u64 = ((scopePtr as u64) << 32) | (nameId as u64);
    if (map.has(key)) {
      self.scalarOutVal = reinterpret<f64>(map.get(key));
      return true;
    }
  }
  if (map.has(nameId as u64)) {
    self.scalarOutVal = reinterpret<f64>(map.get(nameId as u64));
    return true;
  }
  return false;
}

export function ks_resolveScopeClass(self: ModelicaFlattener, scopeClassLoc: u64, nameId: u32): u64 {
  if (self.scopeResolutionsPtr == 0 || nameId == 0) return 0;
  let map = changetype<UnmanagedMap64To64>(self.scopeResolutionsPtr);
  let scopePtr = locPtr(scopeClassLoc);
  let targetLoc: u64 = 0;
  if (scopePtr != 0) {
    let key: u64 = ((scopePtr as u64) << 32) | (nameId as u64);
    if (map.has(key)) {
      targetLoc = map.get(key);
    }
  }
  if (targetLoc == 0 && map.has(nameId as u64)) {
    targetLoc = map.get(nameId as u64);
  }
  if (targetLoc != 0) {
    if (locOffset(targetLoc) != 0) return targetLoc;
    let targetPtr = locPtr(targetLoc);
    if (!locIsNull(self.rootProgramLoc)) {
      let found = findClassByPtr(self.rootProgramLoc, targetPtr);
      if (!locIsNull(found)) return found;
    }
    return locMakeRoot(targetPtr);
  }
  return 0;
}

export function ks_findClassLoc(self: ModelicaFlattener, scopeLoc: u64, targetNameId: u32, pool: ArenaStringPool): u64 {
  if (targetNameId != 0 && pool.getLength(targetNameId) > 1 && pool.charBuffer.get(pool.getOffset(targetNameId)) == 46) {
    let strippedId = pool.internChunk(pool.getOffset(targetNameId) + 1, pool.getLength(targetNameId) - 1);
    let dotScopeHit = self.resolveScopeClass(scopeLoc, targetNameId);
    if (!locIsNull(dotScopeHit)) return dotScopeHit;
    let strippedScopeHit = self.resolveScopeClass(scopeLoc, strippedId);
    if (!locIsNull(strippedScopeHit)) return strippedScopeHit;
    if (!locIsNull(self.rootProgramLoc)) {
      let topHit = findClassDefinitionLoc(self.rootProgramLoc, strippedId, pool);
      if (!locIsNull(topHit)) return topHit;
      return self.findClassLoc(self.rootProgramLoc, strippedId, pool);
    }
    targetNameId = strippedId;
  }
  if (self.scopeStackPtr != 0) {
    let ss = changetype<ScopeStack>(self.scopeStackPtr);
    let redeclId = ss.lookupRedeclare(targetNameId);
    if (redeclId == 0) redeclId = ss.lookupRedeclarePath(pool, targetNameId);
    if (redeclId != 0 && redeclId != targetNameId) {
      targetNameId = redeclId;
    }
  }
  let resolved = self.resolveScopeClass(scopeLoc, targetNameId);
  if (!locIsNull(resolved)) return resolved;
  if (pool.hasDot(targetNameId)) {
    let pkgId = pool.getParentPrefix(targetNameId);
    let childNameId = getPathLastPart(pool, targetNameId);
    let pkgLoc = self.findClassLoc(scopeLoc, pkgId, pool);
    if (locIsNull(pkgLoc) && !locIsNull(self.rootProgramLoc) && scopeLoc != self.rootProgramLoc) {
      pkgLoc = self.findClassLoc(self.rootProgramLoc, pkgId, pool);
    }
    if (locIsNull(pkgLoc)) {
      pkgLoc = self.resolveComponentTypeClassLoc(scopeLoc, pkgId, pool, 4);
    }
    if (!locIsNull(pkgLoc)) {
      let pComp = findCompositionLoc(pkgLoc);
      if (!locIsNull(pComp)) {
        let directChild = findDirectNestedClassByName(pComp, childNameId, 0, pool, 24);
        if (!locIsNull(directChild)) return directChild;
      }
      let childLoc = self.findClassLoc(pkgLoc, childNameId, pool);
      if (!locIsNull(childLoc)) return childLoc;
      childLoc = self.findClassInExtends(pkgLoc, childNameId, pool, pkgLoc, 6);
      if (!locIsNull(childLoc)) return childLoc;
    }
  }
  if (pool.hasDot(targetNameId) && !locIsNull(self.rootProgramLoc)) {
    let cur = scopeLoc;
    for (let hop: i32 = 0; hop < 16 && !locIsNull(cur); hop++) {
      let canon = self.getCanonicalClassName(cur, pool);
      if (canon == targetNameId) return cur;
      if (canon != 0) {
        let tailId = stripPathPrefix(pool, targetNameId, canon);
        if (tailId != 0) {
          let foundTail = self.findClassLoc(cur, tailId, pool);
          if (!locIsNull(foundTail)) return foundTail;
        }
      }
      cur = findEnclosingClassDefinitionLoc(self.rootProgramLoc, cur);
    }
    if (locType(self.rootProgramLoc) == SyntaxType.STORED_DEFINITION) {
      let wId = extractStoredDefWithinPrefix(self.rootProgramLoc, pool);
      if (wId != 0) {
        let tailId = stripPathPrefix(pool, targetNameId, wId);
        if (tailId != 0) {
          let curSearch = self.rootProgramLoc;
          let rem = tailId;
          while (rem != 0 && !locIsNull(curSearch)) {
            if (pool.hasDot(rem)) {
              let dotIdx = findDotInStringPool(pool, rem);
              if (dotIdx <= 0) { curSearch = 0; break; }
              let remOff = pool.stringOffsets.get(rem);
              let remLen = pool.stringLengths.get(rem);
              let head = internPoolSlice(pool, remOff, dotIdx as u32);
              let nextRem = internPoolSlice(pool, remOff + (dotIdx as u32) + 1, remLen - (dotIdx as u32) - 1);
              curSearch = findDirectNestedClassByName(curSearch, head, 0, pool, 16);
              rem = nextRem;
            } else {
              curSearch = findDirectNestedClassByName(curSearch, rem, 0, pool, 16);
              rem = 0;
            }
          }
          if (!locIsNull(curSearch) && rem == 0) return curSearch;
        }
      }
    } else {
      let sdCh = locFirstChild(self.rootProgramLoc);
      while (!locIsNull(sdCh)) {
        if (locType(sdCh) == SyntaxType.STORED_DEFINITION) {
          let wId = extractStoredDefWithinPrefix(sdCh, pool);
          if (wId != 0) {
            let tailId = stripPathPrefix(pool, targetNameId, wId);
            if (tailId != 0) {
              let curSearch = sdCh;
              let rem = tailId;
              while (rem != 0 && !locIsNull(curSearch)) {
                if (pool.hasDot(rem)) {
                  let dotIdx = findDotInStringPool(pool, rem);
                  if (dotIdx <= 0) { curSearch = 0; break; }
                  let remOff = pool.stringOffsets.get(rem);
                  let remLen = pool.stringLengths.get(rem);
                  let head = internPoolSlice(pool, remOff, dotIdx as u32);
                  let nextRem = internPoolSlice(pool, remOff + (dotIdx as u32) + 1, remLen - (dotIdx as u32) - 1);
                  curSearch = findDirectNestedClassByName(curSearch, head, 0, pool, 16);
                  rem = nextRem;
                } else {
                  curSearch = findDirectNestedClassByName(curSearch, rem, 0, pool, 16);
                  rem = 0;
                }
              }
              if (!locIsNull(curSearch) && rem == 0) return curSearch;
            }
          }
        }
        sdCh = locNextSibling(sdCh);
      }
    }
  }
  if (!locIsNull(scopeLoc)) {
    resolved = findClassDefinitionLoc(scopeLoc, targetNameId, pool);
    if (!locIsNull(resolved)) return resolved;
  }
  if (!locIsNull(self.rootProgramLoc) && scopeLoc != self.rootProgramLoc) {
    resolved = findClassDefinitionLoc(self.rootProgramLoc, targetNameId, pool);
    if (!locIsNull(resolved)) return resolved;
  }
  return 0;
}

export function ks_matchImportClauseAlias(self: ModelicaFlattener, nodeLoc: u64, aliasId: u32, pool: ArenaStringPool, depth: i32 = 12): u32 {
  if (locIsNull(nodeLoc) || depth <= 0) return 0;
  let ch = locFirstChild(nodeLoc);
  let prev: u64 = 0;
  let sawEq = false;
  while (!locIsNull(ch)) {
    if (locLen(ch) > 0) {
      if (locMatches(ch, "=")) {
        sawEq = true;
        if (!locIsNull(prev) && locIntern(pool, prev) == aliasId) {
          let targetLoc = locNextNonEmptySibling(ch);
          if (!locIsNull(targetLoc)) return locIntern(pool, targetLoc);
        }
        return 0;
      }
      let ct = locType(ch);
      if (ct != SyntaxType.NAME && locChildCount(ch) > 0) {
        let nested = self.matchImportClauseAlias(ch, aliasId, pool, depth - 1);
        if (nested != 0) return nested;
      }
      prev = ch;
    }
    ch = locNextSibling(ch);
  }
  if (
    !sawEq &&
    depth == 12 &&
    locIsNull(locFindMatchingDescendant(nodeLoc, "=")) &&
    locIsNull(locFindMatchingDescendant(nodeLoc, "{"))
  ) {
    let nameLoc = locFindDescendant(nodeLoc, SyntaxType.NAME);
    if (!locIsNull(nameLoc)) {
      let targetId = locIntern(pool, nameLoc);
      if (targetId != 0 && (targetId == aliasId || getPathLastPart(pool, targetId) == aliasId)) {
        return targetId;
      }
    }
  }
  return 0;
}

export function ks_findImportAliasInClass(self: ModelicaFlattener, nodeLoc: u64, aliasId: u32, pool: ArenaStringPool, maxDepth: i32 = 120): u32 {
  if (locIsNull(nodeLoc) || maxDepth <= 0) return 0;
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.IMPORT_CLAUSE) {
      let found = self.matchImportClauseAlias(ch, aliasId, pool, 12);
      if (found != 0) return found;
    } else if (
      t != SyntaxType.CLASS_DEFINITION &&
      t != SyntaxType.EQUATION_SECTION &&
      t != SyntaxType.ALGORITHM_SECTION &&
      t != SyntaxType.COMPONENT_CLAUSE &&
      t != SyntaxType.COMPONENT_CLAUSE1 &&
      t != SyntaxType.EXTERNAL_FUNCTION_CALL
    ) {
      let found = self.findImportAliasInClass(ch, aliasId, pool, maxDepth - 1);
      if (found != 0) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function ks_resolveImportInEnclosing(self: ModelicaFlattener, nodeLoc: u64, targetPtr: u32, targetStart: u32, targetEnd: u32, aliasId: u32, pool: ArenaStringPool, depth: i32 = 120): u32 {
  if (locIsNull(nodeLoc) || depth <= 0) return 0;
  if (locPtr(nodeLoc) == targetPtr) {
    return self.findImportAliasInClass(nodeLoc, aliasId, pool, 120);
  }
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    let s = locOffset(ch);
    let e = s + locLen(ch);
    if (s <= targetStart && targetEnd <= e) {
      let inner = self.resolveImportInEnclosing(ch, targetPtr, targetStart, targetEnd, aliasId, pool, depth - 1);
      if (inner != 0) return inner;
      if (locType(nodeLoc) == SyntaxType.CLASS_DEFINITION) {
        return self.findImportAliasInClass(nodeLoc, aliasId, pool, 120);
      }
      return 0;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function ks_resolveImportAlias(self: ModelicaFlattener, scopeLoc: u64, aliasId: u32, pool: ArenaStringPool, depth: i32 = 8): u32 {
  if (aliasId == 0 || locIsNull(scopeLoc)) return 0;
  let direct = self.findImportAliasInClass(scopeLoc, aliasId, pool, 120);
  if (direct != 0) return direct;
  if (!locIsNull(self.rootProgramLoc)) {
    let tStart = locOffset(scopeLoc);
    let tEnd = tStart + locLen(scopeLoc);
    let rStart = locOffset(self.rootProgramLoc);
    let rEnd = rStart + locLen(self.rootProgramLoc);
    if (rStart <= tStart && tEnd <= rEnd) {
      let enc = self.resolveImportInEnclosing(
        self.rootProgramLoc,
        locPtr(scopeLoc),
        tStart,
        tEnd,
        aliasId,
        pool,
        120,
      );
      if (enc != 0) return enc;
    }
  }
  if (depth > 0 && pool.hasDot(aliasId)) {
    let dotIdx = findDotInStringPool(pool, aliasId);
    if (dotIdx > 0) {
      let len = pool.stringLengths.get(aliasId);
      let off = pool.stringOffsets.get(aliasId);
      let headId = internPoolSlice(pool, off, dotIdx as u32);
      let tailId = internPoolSlice(pool, off + (dotIdx as u32) + 1, len - (dotIdx as u32) - 1);
      let headTarget = self.resolveImportAlias(scopeLoc, headId, pool, depth - 1);
      if (headTarget != 0 && headTarget != headId && tailId != 0) {
        return pool.concatIds(headTarget, tailId);
      }
    }
  }
  return 0;
}

export function ks_buildCanonicalClassName(self: ModelicaFlattener, nodeLoc: u64, targetPtr: u32, targetStart: u32, targetEnd: u32, pool: ArenaStringPool, prefixId: u32, depth: i32 = 40): u32 {
  if (locIsNull(nodeLoc) || depth <= 0) return 0;
  let nextPrefix = prefixId;
  if (locType(nodeLoc) == SyntaxType.STORED_DEFINITION && prefixId == 0) {
    let wId = extractStoredDefWithinPrefix(nodeLoc, pool);
    if (wId != 0) nextPrefix = wId;
  }
  if (locType(nodeLoc) == SyntaxType.CLASS_DEFINITION) {
    let nameId = getClassNameIdLoc(pool, nodeLoc);
    if (nameId != 0) {
      nextPrefix = prefixId != 0 ? pool.concatIds(prefixId, nameId) : nameId;
    }
  }
  if (locPtr(nodeLoc) == targetPtr) {
    return nextPrefix;
  }
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    let s = locOffset(ch);
    let e = s + locLen(ch);
    if (s <= targetStart && targetEnd <= e) {
      return self.buildCanonicalClassName(ch, targetPtr, targetStart, targetEnd, pool, nextPrefix, depth - 1);
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function ks_getCanonicalClassName(self: ModelicaFlattener, classLoc: u64, pool: ArenaStringPool): u32 {
  if (locIsNull(classLoc)) return 0;
  if (!locIsNull(self.rootProgramLoc)) {
    let tStart = locOffset(classLoc);
    let tEnd = tStart + locLen(classLoc);
    let rStart = locOffset(self.rootProgramLoc);
    let rEnd = rStart + locLen(self.rootProgramLoc);
    if (rStart <= tStart && tEnd <= rEnd) {
      let localCanon = self.buildCanonicalClassName(
        self.rootProgramLoc,
        locPtr(classLoc),
        tStart,
        tEnd,
        pool,
        0,
        40,
      );
      if (localCanon != 0) return localCanon;
    }
  }
  let ptrKey = locPtr(classLoc);
  if (self.canonNamesByPtr != 0 && ptrKey != 0 && self.canonNames.has(ptrKey)) {
    return self.canonNames.get(ptrKey) as u32;
  }
  return 0;
}

export function ks_findComponentTypeIdInClass(self: ModelicaFlattener, nodeLoc: u64, compNameId: u32, pool: ArenaStringPool, maxDepth: i32 = 120): u32 {
  if (locIsNull(nodeLoc) || maxDepth <= 0) return 0;
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      let decl = locFindDescendant(ch, SyntaxType.COMPONENT_DECLARATION);
      while (!locIsNull(decl)) {
        let idLoc = locFindDescendant(decl, SyntaxType.IDENTIFIER);
        if (locIsNull(idLoc)) idLoc = locFindDescendant(decl, SyntaxType.TOKEN_IDENTIFIER_ALT);
        if (!locIsNull(idLoc) && locIntern(pool, idLoc) == compNameId) {
          let ts = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
          if (!locIsNull(ts)) return locIntern(pool, ts);
        }
        decl = locNextSibling(decl);
      }
    } else if (
      t != SyntaxType.CLASS_DEFINITION &&
      t != SyntaxType.EQUATION_SECTION &&
      t != SyntaxType.ALGORITHM_SECTION &&
      t != SyntaxType.EXTERNAL_FUNCTION_CALL
    ) {
      let found = self.findComponentTypeIdInClass(ch, compNameId, pool, maxDepth - 1);
      if (found != 0) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function ks_resolveTypeClassLocInDeclScope(self: ModelicaFlattener, declScopeLoc: u64, typeNameId: u32, pool: ArenaStringPool): u64 {
  if (typeNameId == 0) return 0;
  if (!locIsNull(declScopeLoc)) {
    let res = self.findClassLoc(declScopeLoc, typeNameId, pool);
    if (!locIsNull(res)) return res;
    let canonId = self.getCanonicalClassName(declScopeLoc, pool);
    let curId = canonId;
    for (let hop: i32 = 0; hop < 12 && curId != 0; hop++) {
      let pkgClsLoc = self.findClassLoc(self.rootProgramLoc, curId, pool);
      if (!locIsNull(pkgClsLoc) && pkgClsLoc != declScopeLoc) {
        res = self.findClassLoc(pkgClsLoc, typeNameId, pool);
        if (!locIsNull(res)) return res;
      }
      let candId = pool.concatIds(curId, typeNameId);
      res = self.findClassLoc(self.rootProgramLoc, candId, pool);
      if (!locIsNull(res)) return res;
      let lastDot = findLastDotInStringPool(pool, curId);
      if (lastDot <= 0) break;
      let off = pool.stringOffsets.get(curId);
      curId = internPoolSlice(pool, off, lastDot as u32);
    }
  }
  if (!locIsNull(self.rootProgramLoc) && declScopeLoc != self.rootProgramLoc) {
    return self.findClassLoc(self.rootProgramLoc, typeNameId, pool);
  }
  return 0;
}

export function ks_unwrapShortClassLoc(self: ModelicaFlattener, clsLoc: u64, pool: ArenaStringPool): u64 {
  let cur = clsLoc;
  for (let depth: i32 = 0; depth < 6 && !locIsNull(cur); depth++) {
    let shortSpec = self.findShortClassSpecifier(cur);
    if (locIsNull(shortSpec)) break;
    let baseTs = locFindDescendant(shortSpec, SyntaxType.TYPE_SPECIFIER);
    if (locIsNull(baseTs)) baseTs = locFindDescendant(shortSpec, SyntaxType.NAME);
    if (locIsNull(baseTs)) break;
    let baseId = locIntern(pool, baseTs);
    let next = self.resolveTypeClassLocInDeclScope(cur, baseId, pool);
    if (locIsNull(next) || next == cur) break;
    cur = next;
  }
  return cur;
}

export function ks_findComponentClassInExtendsNode(self: ModelicaFlattener, nodeLoc: u64, compNameId: u32, pool: ArenaStringPool, declScopeLoc: u64, maxExtendsDepth: i32): u64 {
  if (locIsNull(nodeLoc) || maxExtendsDepth <= 0) return 0;
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.EXTENDS_CLAUSE) {
      let baseNameNode = locFindChild(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindChild(ch, SyntaxType.NAME);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
      if (!locIsNull(baseNameNode)) {
        let baseNameId = locIntern(pool, baseNameNode);
        let baseClassLoc = self.resolveTypeClassLocInDeclScope(declScopeLoc, baseNameId, pool);
        if (!locIsNull(baseClassLoc) && baseClassLoc != declScopeLoc) {
          baseClassLoc = self.unwrapShortClassLoc(baseClassLoc, pool);
          let found = self.resolveMemberOwnerClassLoc(baseClassLoc, compNameId, pool, maxExtendsDepth - 1);
          if (!locIsNull(found)) return found;
        }
      }
    } else if (
      t != SyntaxType.CLASS_DEFINITION &&
      t != SyntaxType.EQUATION_SECTION &&
      t != SyntaxType.ALGORITHM_SECTION &&
      t != SyntaxType.COMPONENT_CLAUSE &&
      t != SyntaxType.COMPONENT_CLAUSE1
    ) {
      let found = self.findComponentClassInExtendsNode(ch, compNameId, pool, declScopeLoc, maxExtendsDepth);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function ks_resolveMemberOwnerClassLoc(self: ModelicaFlattener, scopeLoc: u64, compNameId: u32, pool: ArenaStringPool, maxExtendsDepth: i32 = 8): u64 {
  if (locIsNull(scopeLoc) || compNameId == 0) return 0;
  let tsId = self.findComponentTypeIdInClass(scopeLoc, compNameId, pool);
  if (tsId != 0) {
    let cls = self.resolveTypeClassLocInDeclScope(scopeLoc, tsId, pool);
    if (!locIsNull(cls)) return self.unwrapShortClassLoc(cls, pool);
    return 0;
  }
  if (maxExtendsDepth > 0) {
    return self.findComponentClassInExtendsNode(scopeLoc, compNameId, pool, scopeLoc, maxExtendsDepth);
  }
  return 0;
}

export function ks_findLeafComplexInExtendsNode(self: ModelicaFlattener, nodeLoc: u64, compNameId: u32, pool: ArenaStringPool, declScopeLoc: u64, maxExtendsDepth: i32): u32 {
  if (locIsNull(nodeLoc) || maxExtendsDepth <= 0) return 0;
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.EXTENDS_CLAUSE) {
      let baseNameNode = locFindChild(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindChild(ch, SyntaxType.NAME);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
      if (!locIsNull(baseNameNode)) {
        let baseNameId = locIntern(pool, baseNameNode);
        let baseClassLoc = self.resolveTypeClassLocInDeclScope(declScopeLoc, baseNameId, pool);
        if (!locIsNull(baseClassLoc) && baseClassLoc != declScopeLoc) {
          baseClassLoc = self.unwrapShortClassLoc(baseClassLoc, pool);
          let found = self.resolveLeafComplexTypeId(baseClassLoc, compNameId, pool, maxExtendsDepth - 1);
          if (found != 0) return found;
        }
      }
    } else if (
      t != SyntaxType.CLASS_DEFINITION &&
      t != SyntaxType.EQUATION_SECTION &&
      t != SyntaxType.ALGORITHM_SECTION &&
      t != SyntaxType.COMPONENT_CLAUSE &&
      t != SyntaxType.COMPONENT_CLAUSE1
    ) {
      let found = self.findLeafComplexInExtendsNode(ch, compNameId, pool, declScopeLoc, maxExtendsDepth);
      if (found != 0) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function ks_resolveLeafComplexTypeId(self: ModelicaFlattener, scopeLoc: u64, leafNameId: u32, pool: ArenaStringPool, maxExtendsDepth: i32 = 8): u32 {
  if (locIsNull(scopeLoc) || leafNameId == 0) return 0;
  let leafTsId = self.findComponentTypeIdInClass(scopeLoc, leafNameId, pool);
  if (leafTsId != 0) {
    let leafClsLoc = self.resolveTypeClassLocInDeclScope(scopeLoc, leafTsId, pool);
    if (!locIsNull(leafClsLoc)) {
      let canonId = self.getCanonicalClassName(leafClsLoc, pool);
      if (canonId != 0 && self.isComplexTypeId(canonId)) return canonId;
      let unwrapped = self.unwrapShortClassLoc(leafClsLoc, pool);
      if (unwrapped != 0 && unwrapped != leafClsLoc) {
        let uCanon = self.getCanonicalClassName(unwrapped, pool);
        if (uCanon != 0 && (self.isComplexTypeId(uCanon) || uCanon == internStaticString(pool, "Complex"))) {
          return canonId != 0 ? canonId : uCanon;
        }
      }
    }
    if (self.isComplexTypeId(leafTsId)) return leafTsId;
    return 0;
  }
  if (maxExtendsDepth > 0) {
    return self.findLeafComplexInExtendsNode(scopeLoc, leafNameId, pool, scopeLoc, maxExtendsDepth);
  }
  return 0;
}

export function ks_resolveDottedComplexTypeId(self: ModelicaFlattener, scopeLoc: u64, compPathId: u32, pool: ArenaStringPool, maxDepth: i32 = 12): u32 {
  if (maxDepth <= 0 || locIsNull(scopeLoc) || compPathId == 0 || compPathId >= pool.stringCount) return 0;
  let len = pool.stringLengths.get(compPathId);
  let off = pool.stringOffsets.get(compPathId);
  let bracketDepth: i32 = 0;
  let dotIdx: i32 = -1;
  for (let i: u32 = 0; i < len; i++) {
    let c = pool.charBuffer.get(off + i);
    if (c == 91) bracketDepth++;
    else if (c == 93 && bracketDepth > 0) bracketDepth--;
    else if (c == 46 && bracketDepth == 0) {
      dotIdx = i as i32;
      break;
    }
  }
  if (dotIdx > 0) {
    let segId = internPoolSlice(pool, off, dotIdx as u32);
    let restId = internPoolSlice(pool, off + (dotIdx as u32) + 1, len - (dotIdx as u32) - 1);
    let cleanSegId = stripTrailingSubscriptsId(pool, segId);
    if (cleanSegId == 0 || restId == 0) return 0;
    let segClsLoc = self.resolveMemberOwnerClassLoc(scopeLoc, cleanSegId, pool);
    if (locIsNull(segClsLoc)) return 0;
    return self.resolveDottedComplexTypeId(segClsLoc, restId, pool, maxDepth - 1);
  }
  let cleanLeafId = stripTrailingSubscriptsId(pool, compPathId);
  if (cleanLeafId == 0) return 0;
  return self.resolveLeafComplexTypeId(scopeLoc, cleanLeafId, pool);
}

export function ks_resolveComponentTypeClassLoc(self: ModelicaFlattener, scopeLoc: u64, compPathId: u32, pool: ArenaStringPool, maxDepth: i32): u64 {
  if (maxDepth <= 0 || compPathId == 0) return 0;
  if (self.componentTypesPtr != 0 && self.componentTypes.has(compPathId)) {
    let typeId = self.componentTypes.get(compPathId) as u32;
    if (typeId != 0) {
      let cls = self.findClassLoc(scopeLoc, typeId, pool);
      if (locIsNull(cls) && !locIsNull(self.rootProgramLoc) && scopeLoc != self.rootProgramLoc) {
        cls = self.findClassLoc(self.rootProgramLoc, typeId, pool);
      }
      if (!locIsNull(cls)) return cls;
    }
  }
  if (pool.hasDot(compPathId)) {
    let parentCompId = pool.getParentPrefix(compPathId);
    let memberNameId = getPathLastPart(pool, compPathId);
    let parentCls = self.resolveComponentTypeClassLoc(scopeLoc, parentCompId, pool, maxDepth - 1);
    if (!locIsNull(parentCls)) {
      return self.resolveComponentTypeClassLoc(parentCls, memberNameId, pool, maxDepth - 1);
    }
    return 0;
  }
  if (!locIsNull(scopeLoc)) {
    let typeId = self.findComponentTypeIdInClass(scopeLoc, compPathId, pool);
    if (typeId != 0) {
      let cls = self.findClassLoc(scopeLoc, typeId, pool);
      if (locIsNull(cls) && !locIsNull(self.rootProgramLoc) && scopeLoc != self.rootProgramLoc) {
        cls = self.findClassLoc(self.rootProgramLoc, typeId, pool);
      }
      if (!locIsNull(cls)) return cls;
    }
  }
  return 0;
}

export function ks_registerCallArgsLoc(self: ModelicaFlattener, callExprId: u32, callArgsLoc: u64): void {
  if (self.callArgsLocsPtr == 0 || callExprId == 0xffffffff || locIsNull(callArgsLoc)) return;
  changetype<UnmanagedMap64To64>(self.callArgsLocsPtr).set(callExprId as u64, callArgsLoc);
}

export function ks_getCallArgsLoc(self: ModelicaFlattener, callExprId: u32): u64 {
  if (self.callArgsLocsPtr == 0 || callExprId == 0xffffffff) return 0;
  let map = changetype<UnmanagedMap64To64>(self.callArgsLocsPtr);
  return map.has(callExprId as u64) ? map.get(callExprId as u64) : 0;
}

export function ks_findClassInExtends(self: ModelicaFlattener, parentLoc: u64, targetNameId: u32, pool: ArenaStringPool, scopeLoc: u64, maxExtendsDepth: i32): u64 {
  if (locIsNull(parentLoc) || maxExtendsDepth <= 0) return 0;
  let ch = locFirstChild(parentLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.EXTENDS_CLAUSE) {
      let baseNameNode = locFindChild(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindChild(ch, SyntaxType.NAME);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
      if (!locIsNull(baseNameNode)) {
        let baseNameId = locIntern(pool, baseNameNode);
        let baseClassLoc = self.findClassLoc(scopeLoc, baseNameId, pool);
        if (locIsNull(baseClassLoc) && !locIsNull(self.rootProgramLoc)) {
          baseClassLoc = self.findClassLoc(self.rootProgramLoc, baseNameId, pool);
        }
        if (!locIsNull(baseClassLoc) && baseClassLoc != scopeLoc) {
          let found = self.findClassLocRaw(baseClassLoc, targetNameId, pool, maxExtendsDepth - 1);
          if (!locIsNull(found)) return found;
        }
      }
    } else if (
      t != SyntaxType.CLASS_DEFINITION &&
      t != SyntaxType.EQUATION_SECTION &&
      t != SyntaxType.ALGORITHM_SECTION &&
      t != SyntaxType.COMPONENT_CLAUSE &&
      t != SyntaxType.COMPONENT_CLAUSE1
    ) {
      let found = self.findClassInExtends(ch, targetNameId, pool, scopeLoc, maxExtendsDepth - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function ks_findClassLocRaw(self: ModelicaFlattener, scopeLoc: u64, targetNameId: u32, pool: ArenaStringPool, maxExtendsDepth: i32 = 8): u64 {
  if (targetNameId == 0) return 0;
  let resolved = self.resolveScopeClass(scopeLoc, targetNameId);
  if (!locIsNull(resolved)) return resolved;
  if (pool.hasDot(targetNameId)) {
    let pkgId = pool.getParentPrefix(targetNameId);
    let childNameId = getPathLastPart(pool, targetNameId);
    let pkgLoc = self.findClassLocRaw(scopeLoc, pkgId, pool, maxExtendsDepth);
    if (locIsNull(pkgLoc) && !locIsNull(self.rootProgramLoc) && scopeLoc != self.rootProgramLoc) {
      pkgLoc = self.findClassLocRaw(self.rootProgramLoc, pkgId, pool, maxExtendsDepth);
    }
    if (!locIsNull(pkgLoc)) {
      let childLoc = self.findClassLocRaw(pkgLoc, childNameId, pool, maxExtendsDepth);
      if (!locIsNull(childLoc)) return childLoc;
    }
  }
  if (!locIsNull(scopeLoc)) {
    resolved = findClassDefinitionLoc(scopeLoc, targetNameId, pool);
    if (!locIsNull(resolved)) return resolved;
    if (maxExtendsDepth > 0) {
      resolved = self.findClassInExtends(scopeLoc, targetNameId, pool, scopeLoc, maxExtendsDepth);
      if (!locIsNull(resolved)) return resolved;
    }
  }
  if (!locIsNull(self.rootProgramLoc) && scopeLoc != self.rootProgramLoc) {
    resolved = findClassDefinitionLoc(self.rootProgramLoc, targetNameId, pool);
    if (!locIsNull(resolved)) return resolved;
  }
  return 0;
}

export function ks_applyRedeclareShortMods(self: ModelicaFlattener, origTypeNameId: u32, effectiveTypeNameId: u32, subEnvPtr: u32, pool: ArenaStringPool): u32 {
  if (origTypeNameId == 0 || origTypeNameId == effectiveTypeNameId) return subEnvPtr;
  let curNameId = origTypeNameId;
  let searchScope = self.currentClassLoc;
  for (let depth: i32 = 0; depth < 6; depth++) {
    let origClassLoc = self.findClassLocRaw(searchScope, curNameId, pool);
    if (locIsNull(origClassLoc)) break;
    let shortSpec = self.findShortClassSpecifier(origClassLoc);
    if (locIsNull(shortSpec)) break;
    let shortModLoc = findClassModificationLoc(shortSpec);
    if (!locIsNull(shortModLoc)) {
      if (subEnvPtr == 0) {
        subEnvPtr = ModificationEnvironment.create(0);
      }
      populateEnvFromClassModLoc(subEnvPtr, shortModLoc, pool, self.exprVisitor, true);
    }
    let baseNameNode = locFindDescendant(shortSpec, SyntaxType.TYPE_SPECIFIER);
    if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(shortSpec, SyntaxType.NAME);
    if (locIsNull(baseNameNode)) break;
    curNameId = locIntern(pool, baseNameNode);
    searchScope = origClassLoc;
  }
  return subEnvPtr;
}
