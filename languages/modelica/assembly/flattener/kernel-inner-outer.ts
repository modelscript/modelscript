// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { UnmanagedSet64 } from "../hashmap";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import {
  locIsNull,
  locLen,
  locType,
  locFirstChild,
  locNextSibling,
  locFirstNonEmptyChild,
  locFindDescendant,
  locIntern,
  locMatches,
} from "./cst";
import { ScopeStack } from "./modifications";
import { ModelicaFlattener } from "./kernel";

export function kio_registerInner(self: ModelicaFlattener, nameHash: u32, varId: u32): void {
  let idx = self.innerCount++;
  self.innerKeys.set(idx, nameHash);
  self.innerVars.set(idx, varId);
}

export function kio_resolveOuter(self: ModelicaFlattener, nameHash: u32): u32 {
  for (let i: i32 = self.innerCount - 1; i >= 0; i--) {
    if (self.innerKeys.get(i) == nameHash) {
      return self.innerVars.get(i);
    }
  }
  return 0xffffffff;
}

export function kio_registerInnerDeclaration(self: ModelicaFlattener, scopePrefixId: u32, compNameId: u32, fullPrefixId: u32): void {
  let idx = self.innerRegCount++;
  self.innerScopePrefixes.set(idx, scopePrefixId);
  self.innerNames.set(idx, compNameId);
  self.innerFullPaths.set(idx, fullPrefixId);
}

export function kio_registerOuterMapping(self: ModelicaFlattener, outerPrefixId: u32, targetInnerPrefixId: u32): void {
  let idx = self.outerMapCount++;
  self.outerPaths.set(idx, outerPrefixId);
  self.targetInnerPaths.set(idx, targetInnerPrefixId);
}

export function kio_registerSimInnerOuter(self: ModelicaFlattener, ownerPrefixId: u32, declFullId: u32, targetInnerPrefixId: u32): void {
  let idx = self.simInnerOuterCount++;
  self.simInnerOuterOwners.set(idx, ownerPrefixId);
  self.simInnerOuterDecls.set(idx, declFullId);
  self.simInnerOuterTargets.set(idx, targetInnerPrefixId);
}

export function kio_removeOuterMapping(self: ModelicaFlattener, outerPrefixId: u32): void {
  for (let i: u32 = 0; i < self.outerMapCount; i++) {
    if (self.outerPaths.get(i) == outerPrefixId) {
      for (let j: u32 = i; j < self.outerMapCount - 1; j++) {
        self.outerPaths.set(j, self.outerPaths.get(j + 1));
        self.targetInnerPaths.set(j, self.targetInnerPaths.get(j + 1));
      }
      self.outerMapCount--;
      return;
    }
  }
}

export function kio_findMatchingInner(self: ModelicaFlattener, pool: ArenaStringPool, currentPrefixId: u32, compNameId: u32): u32 {
  let searchPrefixId = pool.getParentPrefix(currentPrefixId);
  while (true) {
    for (let i: i32 = self.innerRegCount - 1; i >= 0; i--) {
      if (self.innerNames.get(i) == compNameId && self.innerScopePrefixes.get(i) == searchPrefixId) {
        return self.innerFullPaths.get(i);
      }
    }
    if (searchPrefixId == 0) break;
    searchPrefixId = pool.getParentPrefix(searchPrefixId);
  }
  return 0xffffffff;
}

export function kio_resolveOuterToInner(self: ModelicaFlattener, pool: ArenaStringPool, id: u32): u32 {
  if (id == 0 || (self.outerMapCount == 0 && self.simInnerOuterCount == 0)) return id;
  let cur = id;
  if (self.simInnerOuterCount > 0 && self.scopeStackPtr != 0) {
    let curPrefix = changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId;
    for (let i: u32 = 0; i < self.simInnerOuterCount; i++) {
      if (self.simInnerOuterOwners.get(i) != curPrefix) continue;
      let declFull = self.simInnerOuterDecls.get(i);
      let targetIn = self.simInnerOuterTargets.get(i);
      if (declFull == targetIn) continue;
      if (cur == declFull) {
        cur = targetIn;
        break;
      }
      if (pool.hasPrefix(cur, declFull)) {
        let suffix = pool.getSuffixAfterPrefix(cur, declFull);
        cur = targetIn != 0 ? pool.concatIds(targetIn, suffix) : suffix;
        break;
      }
    }
  }
  if (self.outerMapCount == 0) return cur;
  for (let hop: u32 = 0; hop < 8; hop++) {
    let changed = false;
    for (let i: u32 = 0; i < self.outerMapCount; i++) {
      let outPfx = self.outerPaths.get(i);
      let inPfx = self.targetInnerPaths.get(i);
      if (outPfx == inPfx) continue;
      if (cur == outPfx) {
        cur = inPfx;
        changed = true;
        break;
      }
      if (pool.hasPrefix(cur, outPfx)) {
        let suffix = pool.getSuffixAfterPrefix(cur, outPfx);
        cur = inPfx != 0 ? pool.concatIds(inPfx, suffix) : suffix;
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  return cur;
}

export function kio_markComponentDisabled(self: ModelicaFlattener, nameId: u32): void {
  if (nameId == 0) return;
  let idx = self.disabledCount++;
  self.disabledNames.set(idx, nameId);
  if (self.disabledSetPtr != 0) {
    changetype<UnmanagedSet64>(self.disabledSetPtr).add(nameId as u64);
  }
}

export function kio_isComponentDisabled(self: ModelicaFlattener, nameId: u32, pool: ArenaStringPool): boolean {
  if (self.disabledCount == 0 || nameId == 0) return false;
  if (self.disabledSetPtr != 0 && changetype<UnmanagedSet64>(self.disabledSetPtr).has(nameId as u64)) {
    return true;
  }
  for (let i: u32 = 0; i < self.disabledCount; i++) {
    let disId = self.disabledNames.get(i);
    if (nameId == disId) return true;
    let len = pool.stringLengths.get(nameId);
    let prefLen = pool.stringLengths.get(disId);
    if (len > prefLen) {
      let off = pool.stringOffsets.get(nameId);
      let prefOff = pool.stringOffsets.get(disId);
      let match = true;
      for (let j: u32 = 0; j < prefLen; j++) {
        if (pool.charBuffer.get(off + j) != pool.charBuffer.get(prefOff + j)) {
          match = false;
          break;
        }
      }
      if (match) {
        let nextChar = pool.charBuffer.get(off + prefLen);
        if (nextChar == 46 || nextChar == 91) return true; // '.' or '['
      }
    }
  }
  return false;
}

export function kio_markArrayExplicitZero(self: ModelicaFlattener, nameId: u32): void {
  if (nameId == 0 || self.explicitZeroArraySetPtr == 0) return;
  changetype<UnmanagedSet64>(self.explicitZeroArraySetPtr).add(nameId as u64);
}

export function kio_isArrayExplicitZero(self: ModelicaFlattener, nameId: u32): boolean {
  if (nameId == 0 || self.explicitZeroArraySetPtr == 0) return false;
  let set = changetype<UnmanagedSet64>(self.explicitZeroArraySetPtr);
  if (set.has(nameId as u64)) return true;
  let pool = self.dae.getStringPool();
  let cur = nameId;
  while (pool.hasDot(cur)) {
    cur = pool.getParentPrefix(cur);
    if (cur == 0) break;
    if (set.has(cur as u64)) return true;
  }
  return false;
}

export function kio_markDeferredFinal(self: ModelicaFlattener, nameId: u32): void {
  if (nameId == 0 || self.deferredFinalSetPtr == 0) return;
  changetype<UnmanagedSet64>(self.deferredFinalSetPtr).add(nameId as u64);
}

export function kio_registerAutoOuterEq(self: ModelicaFlattener, clsLoc: u64, prefixId: u32): void {
  if (locIsNull(clsLoc) || prefixId == 0) return;
  for (let i: u32 = 0; i < self.autoOuterEqCount; i++) {
    if (self.autoOuterEqPrefixes.get(i) == prefixId) return;
  }
  let idx = self.autoOuterEqCount++;
  self.autoOuterEqClsLo.set(idx, (clsLoc & 0xffffffff) as u32);
  self.autoOuterEqClsHi.set(idx, (clsLoc >> 32) as u32);
  self.autoOuterEqPrefixes.set(idx, prefixId);
}

export function kio_preScanInnerDeclarations(self: ModelicaFlattener, parentLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isInner: boolean = false, maxDepth: i32 = 120): void {
  if (locIsNull(parentLoc) || maxDepth <= 0) return;
  let t = locType(parentLoc);
  if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
    let isClauseInner = isInner;
    if (!isClauseInner) {
      let tp = locFindDescendant(parentLoc, SyntaxType.TYPE_PREFIX);
      if (!locIsNull(tp) && (locMatches(tp, "inner") || !locIsNull(locFindDescendant(tp, SyntaxType.TOKEN_INNER)))) {
        isClauseInner = true;
      }
    }
    if (isClauseInner) {
      self.registerInnersFromClause(parentLoc, prefixPathId, pool);
    }
    return;
  }
  if (t == SyntaxType.CLASS_DEFINITION || t == SyntaxType.EQUATION_SECTION || t == SyntaxType.ALGORITHM_SECTION) {
    return;
  }
  let ch = locFirstChild(parentLoc);
  let curInner = isInner;
  while (!locIsNull(ch)) {
    let st = locType(ch);
    if (locMatches(ch, "inner") || (st == SyntaxType.TOKEN_INNER && locLen(ch) > 0)) {
      curInner = true;
    } else {
      self.preScanInnerDeclarations(ch, prefixPathId, pool, curInner, maxDepth - 1);
    }
    ch = locNextSibling(ch);
  }
}

export function kio_registerInnersFromClause(self: ModelicaFlattener, clauseLoc: u64, prefixPathId: u32, pool: ArenaStringPool): void {
  let ch = locFirstChild(clauseLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.DECLARATION) {
      let idLoc = locFirstNonEmptyChild(ch);
      if (!locIsNull(idLoc)) {
        let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
        if (!locIsNull(innerId)) idLoc = innerId;
        let compNameId = locIntern(pool, idLoc);
        let fullVarNameId = prefixPathId != 0 ? pool.concatIds(prefixPathId, compNameId) : compNameId;
        self.registerInnerDeclaration(prefixPathId, compNameId, fullVarNameId);
      }
    } else if (t != SyntaxType.TYPE_SPECIFIER && t != SyntaxType.TYPE_PREFIX) {
      self.registerInnersUnder(ch, prefixPathId, pool);
    }
    ch = locNextSibling(ch);
  }
}

export function kio_registerInnersUnder(self: ModelicaFlattener, parentLoc: u64, prefixPathId: u32, pool: ArenaStringPool): void {
  let ch = locFirstChild(parentLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.DECLARATION) {
      let idLoc = locFirstNonEmptyChild(ch);
      if (!locIsNull(idLoc)) {
        let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
        if (!locIsNull(innerId)) idLoc = innerId;
        let compNameId = locIntern(pool, idLoc);
        let fullVarNameId = prefixPathId != 0 ? pool.concatIds(prefixPathId, compNameId) : compNameId;
        self.registerInnerDeclaration(prefixPathId, compNameId, fullVarNameId);
      }
    } else if (t != SyntaxType.TYPE_SPECIFIER && t != SyntaxType.TYPE_PREFIX) {
      self.registerInnersUnder(ch, prefixPathId, pool);
    }
    ch = locNextSibling(ch);
  }
}
