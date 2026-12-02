// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  VarType,
  Variability,
  Causality,
  FLAG_VAR_FLOW,
  FLAG_VAR_STREAM,
} from "../dae";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import { EXPR_BREAK_SENTINEL, EXPR_BREAK_COMPONENT_SENTINEL } from "./constants";
import { getLastParsedDim3, getLastParsedDim4, getLastParsedNDims } from "./state";
import { internStaticString } from "./strings";
import {
  locMakeRoot,
  locIsNull,
  locLen,
  locType,
  locFirstChild,
  locNextSibling,
  locFindChild,
  locFindDescendant,
  locFindLastDescendant,
  locIntern,
  locMatches,
  locStartsWith,
  CstNodeView,
  findOwnLongClassSpecifier,
  isClassExtendsLoc,
  findDirectCompClauseInElement,
  findFirstLeafLoc,
  findClassModBeforeComp,
  findDirectClassDefInElement,
  elementHasKeyword,
} from "./cst";
import {
  findCompositionLoc,
  getClassNameIdLoc,
  isTypeClassLoc,
  findDirectNestedClassByName,
  getExprDimensions,
} from "./cst-lookup";
import { parseArrayDimensionsLoc } from "./dimensions";
import {
  findBindingExpressionLoc,
  findClassModificationLoc,
  populateEnvFromClassModLoc,
  findElementModClassModLoc,
  extractModUnit,
  extractModStart,
  extractModFixed,
  extractModMin,
  extractModMax,
  extractModNominal,
  extractModDisplayUnit,
  extractModQuantity,
  ModificationEnvironment,
  ScopeStack,
} from "./modifications";
import { ModelicaFlattener } from "./kernel";

export function ki_instantiateClass(self: ModelicaFlattener, classNodePtr: u32, prefixPathId: u32, isTopLevelInterface: boolean = false, parentCausality: i32 = 0): u32 {
  return self.instantiateClassLoc(locMakeRoot(classNodePtr), prefixPathId, isTopLevelInterface, parentCausality);
}

export function ki_instantiateClassLoc(self: ModelicaFlattener, classLoc: u64, prefixPathId: u32, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isBaseProtected: boolean = false): u32 {
  if (locIsNull(classLoc)) return 0;
  let pool = self.dae.getStringPool();
  let prevClassLoc = self.currentClassLoc;
  self.currentClassLoc = classLoc;

  let compLoc = findCompositionLoc(classLoc);
  if (locIsNull(compLoc)) {
    let shortSpec = self.findShortClassSpecifier(classLoc);
    if (!locIsNull(shortSpec)) {
      let baseTypeSpec = locFindDescendant(shortSpec, SyntaxType.TYPE_SPECIFIER);
      if (!locIsNull(baseTypeSpec)) {
        let targetId = locIntern(pool, baseTypeSpec);
        let targetClassLoc: u64 = self.findClassLoc(self.currentClassLoc, targetId, pool);
        if (locIsNull(targetClassLoc)) {
          let baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.IDENTIFIER);
          if (locIsNull(baseIdLoc)) baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.TOKEN_IDENTIFIER_ALT);
          if (locIsNull(baseIdLoc)) baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.NAME);
          if (!locIsNull(baseIdLoc)) {
            targetId = locIntern(pool, baseIdLoc);
            targetClassLoc = self.findClassLoc(self.currentClassLoc, targetId, pool);
          }
        }
        if (!locIsNull(targetClassLoc) && targetClassLoc != classLoc) {
          let shortEnvPtr: u32 = 0;
          let shortMod = locFindDescendant(shortSpec, SyntaxType.CLASS_MODIFICATION);
          if (locIsNull(shortMod)) shortMod = locFindDescendant(shortSpec, SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION);
          if (!locIsNull(shortMod)) {
            shortEnvPtr = ModificationEnvironment.create(self.scopeStack.currentEnvPtrForPrefix(prefixPathId));
            populateEnvFromClassModLoc(shortEnvPtr, shortMod, pool, self.exprVisitor, true);
          }
          self.scopeStack.push(0, shortEnvPtr, prefixPathId, 0);
          let added = self.instantiateClassLoc(targetClassLoc, prefixPathId, isTopLevelInterface, parentCausality, isBaseProtected);
          self.scopeStack.pop();
          self.currentClassLoc = prevClassLoc;
          return added;
        }
      }
    }

    self.currentClassLoc = prevClassLoc;
    return 0;
  }

  let varCountBefore = self.dae.varCount;

  // 1. Class-extends (`redeclare model extends B ... end B;`): inherit base class `B` from enclosing class's `extends` chain.
  let longSpec = findOwnLongClassSpecifier(classLoc);
  if (!locIsNull(longSpec)) {
    let firstLeaf = findFirstLeafLoc(longSpec, 8);
    if (!locIsNull(firstLeaf) && locMatches(firstLeaf, "extends")) {
      let baseNameLoc = locFindDescendant(longSpec, SyntaxType.IDENTIFIER);
      if (locIsNull(baseNameLoc)) baseNameLoc = locFindDescendant(longSpec, SyntaxType.TOKEN_IDENTIFIER_ALT);
      let classMod = findClassModBeforeComp(longSpec, 8);
      if (!locIsNull(baseNameLoc)) {
      let baseNameId = locIntern(pool, baseNameLoc);
      let enclosingClassLoc: u64 = 0;
      let canonId = self.getCanonicalClassName(classLoc, pool);
      if (canonId != 0 && pool.hasDot(canonId)) {
        let parentNameId = pool.getParentPrefix(canonId);
        enclosingClassLoc = self.findClassLoc(self.rootProgramLoc, parentNameId, pool);
      }
      if (locIsNull(enclosingClassLoc) && !locIsNull(prevClassLoc) && prevClassLoc != classLoc) {
        enclosingClassLoc = prevClassLoc;
      }
      if (!locIsNull(enclosingClassLoc)) {
        let baseBClassLoc = self.findInheritedNestedClass(enclosingClassLoc, baseNameId, classLoc, pool, 12);
        if (!locIsNull(baseBClassLoc) && baseBClassLoc != classLoc) {
          let extEnvPtr: u32 = 0;
          if (!locIsNull(classMod)) {
            extEnvPtr = ModificationEnvironment.create(self.scopeStack.currentEnvPtrForPrefix(prefixPathId));
            populateEnvFromClassModLoc(extEnvPtr, classMod, pool, self.exprVisitor, true);
          }
          let encCompLoc = findCompositionLoc(enclosingClassLoc);
          if (!locIsNull(encCompLoc)) {
            extEnvPtr = self.collectBodyClassRedeclarations(encCompLoc, pool, extEnvPtr, 24);
          }
          if (extEnvPtr != 0) {
            self.scopeStack.push(0, extEnvPtr, prefixPathId, 0);
          }
          self.instantiateClassLoc(baseBClassLoc, prefixPathId, isTopLevelInterface, parentCausality, isBaseProtected);
          if (extEnvPtr != 0) {
            self.scopeStack.pop();
          }
        }
      }
      }
    }
  }

  // 2. Propagate class-body `redeclare` nested class definitions (e.g. `redeclare model extends B`) into `extends` clauses.
  let bodyRedeclEnvPtr = self.collectBodyClassRedeclarations(compLoc, pool, 0, 24);
  if (bodyRedeclEnvPtr != 0) {
    self.scopeStack.push(0, bodyRedeclEnvPtr, prefixPathId, 0);
  }
  self.instantiateCompositionElements(compLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected);
  if (bodyRedeclEnvPtr != 0) {
    self.scopeStack.pop();
  }
  self.currentClassLoc = prevClassLoc;
  return self.dae.varCount - varCountBefore;
}

export function ki_collectBodyClassRedeclarations(self: ModelicaFlattener, nodeLoc: u64, pool: ArenaStringPool, envPtr: u32, maxDepth: i32): u32 {
  if (locIsNull(nodeLoc) || maxDepth <= 0) return envPtr;
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.ELEMENT) {
      let redeclCls = findDirectClassDefInElement(ch, 8);
      if (!locIsNull(redeclCls) && (elementHasKeyword(ch, "redeclare", 6) || isClassExtendsLoc(redeclCls))) {
        let rNameId = getClassNameIdLoc(pool, redeclCls);
        let rFqnId = self.getCanonicalClassName(redeclCls, pool);
        if (rNameId != 0 && rFqnId != 0 && self.scopeStack.lookupRedeclare(rNameId) == 0) {
          if (envPtr == 0) {
            envPtr = ModificationEnvironment.create(self.scopeStack.currentEnvPtrForPrefix(self.scopeStack.currentPrefixPathId));
          }
          changetype<ModificationEnvironment>(envPtr).bindRedeclare(rNameId, rFqnId, 0xffffffff, false, false);
        }
      }
    } else if (
      t != SyntaxType.CLASS_DEFINITION &&
      t != SyntaxType.COMPONENT_CLAUSE &&
      t != SyntaxType.COMPONENT_CLAUSE1 &&
      t != SyntaxType.EQUATION_SECTION &&
      t != SyntaxType.ALGORITHM_SECTION &&
      t != SyntaxType.EXTERNAL_FUNCTION_CALL
    ) {
      envPtr = self.collectBodyClassRedeclarations(ch, pool, envPtr, maxDepth - 1);
    }
    ch = locNextSibling(ch);
  }
  return envPtr;
}

export function ki_collectBodyCompRedeclareBreaks(self: ModelicaFlattener, classLoc: u64, pool: ArenaStringPool, envPtr: u32): u32 {
  if (locIsNull(classLoc)) return envPtr;
  let compLoc = findCompositionLoc(classLoc);
  if (locIsNull(compLoc)) return envPtr;
  return self.scanBodyCompRedeclareBreaks(compLoc, pool, envPtr, 24);
}

export function ki_scanBodyCompRedeclareBreaks(self: ModelicaFlattener, nodeLoc: u64, pool: ArenaStringPool, envPtr: u32, maxDepth: i32): u32 {
  if (locIsNull(nodeLoc) || maxDepth <= 0) return envPtr;
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.ELEMENT) {
      if (elementHasKeyword(ch, "redeclare", 6)) {
        let compClause = findDirectCompClauseInElement(ch, 8);
        if (!locIsNull(compClause)) {
          let decl = locFindDescendant(compClause, SyntaxType.COMPONENT_DECLARATION);
          if (!locIsNull(decl)) {
            let idLoc = locFindDescendant(decl, SyntaxType.IDENTIFIER);
            if (locIsNull(idLoc)) idLoc = locFindDescendant(decl, SyntaxType.TOKEN_IDENTIFIER_ALT);
            if (!locIsNull(idLoc)) {
              let compNameId = locIntern(pool, idLoc);
              if (compNameId != 0) {
                if (envPtr == 0) {
                  envPtr = ModificationEnvironment.create(self.scopeStack.currentEnvPtrForPrefix(self.scopeStack.currentPrefixPathId));
                }
                changetype<ModificationEnvironment>(envPtr).bind(compNameId, EXPR_BREAK_COMPONENT_SENTINEL, false, false);
              }
            }
          }
        }
      }
    } else if (
      t != SyntaxType.CLASS_DEFINITION &&
      t != SyntaxType.COMPONENT_CLAUSE &&
      t != SyntaxType.COMPONENT_CLAUSE1 &&
      t != SyntaxType.EQUATION_SECTION &&
      t != SyntaxType.ALGORITHM_SECTION &&
      t != SyntaxType.EXTERNAL_FUNCTION_CALL
    ) {
      envPtr = self.scanBodyCompRedeclareBreaks(ch, pool, envPtr, maxDepth - 1);
    }
    ch = locNextSibling(ch);
  }
  return envPtr;
}

export function ki_findInheritedNestedClass(self: ModelicaFlattener, enclosingClassLoc: u64, baseNameId: u32, excludeLoc: u64, pool: ArenaStringPool, depth: i32 = 12): u64 {
  if (locIsNull(enclosingClassLoc) || depth <= 0) return 0;
  let encComp = findCompositionLoc(enclosingClassLoc);
  if (locIsNull(encComp)) return 0;
  return self.scanExtendsForNestedClass(encComp, enclosingClassLoc, baseNameId, excludeLoc, pool, depth, 24);
}

export function ki_scanExtendsForNestedClass(self: ModelicaFlattener, nodeLoc: u64, enclosingClassLoc: u64, baseNameId: u32, excludeLoc: u64, pool: ArenaStringPool, depth: i32, maxWalk: i32): u64 {
  if (locIsNull(nodeLoc) || maxWalk <= 0) return 0;
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.EXTENDS_CLAUSE) {
      let ts = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
      if (!locIsNull(ts)) {
        let extTypeId = locIntern(pool, ts);
        let parentBaseLoc = self.findClassLoc(enclosingClassLoc, extTypeId, pool);
        if (!locIsNull(parentBaseLoc) && parentBaseLoc != enclosingClassLoc) {
          let pComp = findCompositionLoc(parentBaseLoc);
          if (!locIsNull(pComp)) {
            let direct = findDirectNestedClassByName(pComp, baseNameId, excludeLoc, pool, 24);
            if (!locIsNull(direct)) return direct;
          }
          let recNested = self.findInheritedNestedClass(parentBaseLoc, baseNameId, excludeLoc, pool, depth - 1);
          if (!locIsNull(recNested)) return recNested;
        }
      }
    } else if (
      t != SyntaxType.CLASS_DEFINITION &&
      t != SyntaxType.COMPONENT_CLAUSE &&
      t != SyntaxType.COMPONENT_CLAUSE1 &&
      t != SyntaxType.EQUATION_SECTION &&
      t != SyntaxType.ALGORITHM_SECTION &&
      t != SyntaxType.EXTERNAL_FUNCTION_CALL
    ) {
      let found = self.scanExtendsForNestedClass(ch, enclosingClassLoc, baseNameId, excludeLoc, pool, depth, maxWalk - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function ki_checkTrailingExtends(self: ModelicaFlattener, loc: u64, maxDepth: i32 = 12): boolean {
  if (locIsNull(loc) || maxDepth <= 0) return false;
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      self.hasTrailingExtendsSeenComp = true;
    } else if (t == SyntaxType.EXTENDS_CLAUSE) {
      if (self.hasTrailingExtendsSeenComp) return true;
    } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION) {
      if (self.checkTrailingExtends(ch, maxDepth - 1)) return true;
    }
    ch = locNextSibling(ch);
  }
  return false;
}

export function ki_checkLateArrayOrExtendsDependency(self: ModelicaFlattener, loc: u64, maxDepth: i32 = 12): boolean {
  if (locIsNull(loc) || maxDepth <= 0) return false;
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      let isParam = self.isComponentClauseParamOrConst(ch);
      if (!isParam) {
        self.lateDepSeenNonParam = true;
        if (!locIsNull(locFindDescendant(ch, SyntaxType.ARRAY_SUBSCRIPTS)) ||
            !locIsNull(locFindDescendant(ch, SyntaxType.CONDITION_ATTRIBUTE))) {
          self.lateDepSeenNonParamNeedsParam = true;
        } else if (!locIsNull(locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION))) {
          self.lateDepSeenNonParamMod = true;
        }
      } else {
        if (self.lateDepSeenNonParamNeedsParam) {
          return true;
        }
        if (self.lateDepSeenNonParamMod) {
          let ts = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
          if (
            !locIsNull(ts) &&
            !locMatches(ts, "Real") &&
            !locMatches(ts, "Integer") &&
            !locMatches(ts, "Boolean") &&
            !locMatches(ts, "String")
          ) {
            return true;
          }
        }
      }
    } else if (t == SyntaxType.EXTENDS_CLAUSE) {
      if (self.lateDepSeenNonParam) return true;
    } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION) {
      if (self.checkLateArrayOrExtendsDependency(ch, maxDepth - 1)) return true;
    }
    ch = locNextSibling(ch);
  }
  return false;
}

export function ki_hasLateArrayOrExtendsDependency(self: ModelicaFlattener, parentLoc: u64): boolean {
  if (locIsNull(parentLoc)) return false;
  let prev1 = self.lateDepSeenNonParam;
  let prev2 = self.lateDepSeenNonParamNeedsParam;
  let prev3 = self.lateDepSeenNonParamMod;
  self.lateDepSeenNonParam = false;
  self.lateDepSeenNonParamNeedsParam = false;
  self.lateDepSeenNonParamMod = false;
  let res = self.checkLateArrayOrExtendsDependency(parentLoc);
  self.lateDepSeenNonParam = prev1;
  self.lateDepSeenNonParamNeedsParam = prev2;
  self.lateDepSeenNonParamMod = prev3;
  return res;
}

export function ki_hasTrailingExtends(self: ModelicaFlattener, parentLoc: u64): boolean {
  if (locIsNull(parentLoc)) return false;
  let prev = self.hasTrailingExtendsSeenComp;
  self.hasTrailingExtendsSeenComp = false;
  let res = self.checkTrailingExtends(parentLoc);
  self.hasTrailingExtendsSeenComp = prev;
  return res;
}

export function ki_preScanLocalArrayShapes(self: ModelicaFlattener, loc: u64, prefixPathId: u32, pool: ArenaStringPool, maxDepth: i32 = 32): void {
  if (locIsNull(loc) || maxDepth <= 0) return;
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      let clauseSubLoc = self.findClauseSubscripts(ch);
      let clauseDim1: u32 = 0;
      let clauseDim2: u32 = 0;
      let clauseDim3: u32 = 0;
      let clauseDim4: u32 = 0;
      let clauseNDims: u32 = 0;
      if (!locIsNull(clauseSubLoc)) {
        let cDims = parseArrayDimensionsLoc(clauseSubLoc, self.dae, pool, prefixPathId, self.scopeStackPtr);
        if (cDims != 0xffffffffffffffff) {
          clauseDim1 = (cDims >> 32) as u32;
          clauseDim2 = (cDims & 0xffffffff) as u32;
          clauseDim3 = getLastParsedDim3();
          clauseDim4 = getLastParsedDim4();
          clauseNDims = getLastParsedNDims();
        }
      }
      let declIter = locFindDescendant(ch, SyntaxType.COMPONENT_DECLARATION);
      if (locIsNull(declIter)) declIter = locFindDescendant(ch, SyntaxType.DECLARATION);
      while (!locIsNull(declIter)) {
        let it = locType(declIter);
        if (it == SyntaxType.COMPONENT_DECLARATION || it == SyntaxType.DECLARATION) {
          let declLoc = declIter;
          let identLoc = locFindDescendant(declLoc, SyntaxType.IDENTIFIER);
          if (locIsNull(identLoc)) identLoc = locFindDescendant(declLoc, SyntaxType.TOKEN_IDENTIFIER_ALT);
          let declSubLoc = self.findDeclarationSubscripts(declLoc);
          if (!locIsNull(identLoc) && (!locIsNull(declSubLoc) || !locIsNull(clauseSubLoc))) {
            let compNameId = locIntern(pool, identLoc);
            let fullVarNameId = prefixPathId != 0 ? pool.concatIds(prefixPathId, compNameId) : compNameId;
            let dim1: u32 = 0;
            let dim2: u32 = 0;
            let dim3: u32 = 0;
            let dim4: u32 = 0;
            let declNDims: u32 = 0;
            if (!locIsNull(declSubLoc)) {
              let dDims = parseArrayDimensionsLoc(declSubLoc, self.dae, pool, prefixPathId, self.scopeStackPtr);
              if (dDims != 0xffffffffffffffff) {
                dim1 = (dDims >> 32) as u32;
                dim2 = (dDims & 0xffffffff) as u32;
                dim3 = getLastParsedDim3();
                dim4 = getLastParsedDim4();
                declNDims = getLastParsedNDims();
              }
            }
            if (dim1 == 0 && clauseDim1 > 0) {
              dim1 = clauseDim1;
              dim2 = clauseDim2;
              dim3 = clauseDim3;
              dim4 = clauseDim4;
            }
            if (dim1 == 0 || dim2 == 0) {
              let valExprId: u32 = 0xffffffff;
              if (self.scopeStackPtr != 0) {
                valExprId = changetype<ScopeStack>(self.scopeStackPtr).lookup(compNameId);
                if (valExprId == 0xffffffff && prefixPathId != 0) {
                  valExprId = changetype<ScopeStack>(self.scopeStackPtr).lookupPath(pool, fullVarNameId);
                }
              }
              if (valExprId == 0xffffffff) {
                let modLoc = locFindDescendant(declLoc, SyntaxType.MODIFICATION);
                let bExprLoc = findBindingExpressionLoc(modLoc);
                if (!locIsNull(bExprLoc)) {
                  let prevPrefix = self.exprVisitor.prefixHash;
                  let prevErr = self.hasError;
                  let prevCode = self.errorCode;
                  let prevStart = self.errorStartByte;
                  let prevEnd = self.errorEndByte;
                  self.exprVisitor.prefixHash = prefixPathId;
                  valExprId = self.exprVisitor.visitLoc(bExprLoc);
                  self.exprVisitor.prefixHash = prevPrefix;
                  if (self.hasError && !prevErr) {
                    self.hasError = false;
                    self.errorCode = prevCode;
                    self.errorStartByte = prevStart;
                    self.errorEndByte = prevEnd;
                    valExprId = 0xffffffff;
                  }
                }
              }
              if (valExprId != 0xffffffff) {
                let inferred = getExprDimensions(self.dae, valExprId, pool, changetype<usize>(self));
                let infD1 = (inferred >> 32) as u32;
                let infD2 = (inferred & 0xffffffff) as u32;
                if (dim1 == 0 && infD1 > 0) dim1 = infD1;
                if (dim2 == 0 && infD2 > 0) dim2 = infD2;
              }
            }
            if (dim1 > 0) {
              let nDims: u32 = 1;
              if (dim4 > 0) nDims = 4;
              else if (dim3 > 0) nDims = 3;
              else if (dim2 > 0 || clauseDim2 > 0) nDims = 2;
              else if (declNDims > 0) nDims = declNDims;
              else if (clauseNDims > 0) nDims = clauseNDims;
              self.registerArrayShape(fullVarNameId, dim1, dim2, dim3, nDims, dim4);
              if (prefixPathId != 0) {
                self.registerArrayShape(compNameId, dim1, dim2, dim3, nDims, dim4);
              }
            }
          }
        }
        declIter = locNextSibling(declIter);
      }
    } else if (t == SyntaxType.EXTENDS_CLAUSE && maxDepth > 4) {
      let baseNameNode = locFindChild(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindChild(ch, SyntaxType.NAME);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
      if (!locIsNull(baseNameNode)) {
        let baseNameId = locIntern(pool, baseNameNode);
        let baseClassLoc = self.findClassLoc(self.currentClassLoc, baseNameId, pool);
        if (locIsNull(baseClassLoc)) baseClassLoc = self.findClassLoc(self.rootProgramLoc, baseNameId, pool);
        if (!locIsNull(baseClassLoc)) {
          let baseCompLoc = locFindDescendant(baseClassLoc, SyntaxType.COMPOSITION);
          if (!locIsNull(baseCompLoc)) {
            let prevCls = self.currentClassLoc;
            self.currentClassLoc = baseClassLoc;
            self.preScanLocalArrayShapes(baseCompLoc, prefixPathId, pool, maxDepth - 2);
            self.currentClassLoc = prevCls;
          }
        }
      }
    } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION && t != SyntaxType.EXTENDS_CLAUSE) {
      self.preScanLocalArrayShapes(ch, prefixPathId, pool, maxDepth - 1);
    }
    ch = locNextSibling(ch);
  }
}

export function ki_instantiateCompositionElements(self: ModelicaFlattener, parentLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isBaseProtected: boolean = false): u32 {
  let count: u32 = 0;
  self.preScanInnerDeclarations(parentLoc, prefixPathId, pool);
  self.preScanLocalArrayShapes(parentLoc, prefixPathId, pool);
  if (self.hasTrailingExtends(parentLoc)) {
    count += self.instantiateCompositionElementsPass(parentLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected, 3);
    if (self.hasError) return 0;
    if (self.hasLateArrayOrExtendsDependency(parentLoc)) {
      count += self.instantiateCompositionElementsPass(parentLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected, 5);
      if (self.hasError) return 0;
      count += self.instantiateCompositionElementsPass(parentLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected, 2);
    } else {
      count += self.instantiateCompositionElementsPass(parentLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected, 4);
    }
    return count;
  }
  if (!self.hasLateArrayOrExtendsDependency(parentLoc)) {
    return self.instantiateCompositionElementsPass(parentLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected, 0);
  }
  // Pass 1: Parameters, Constants, and Extends clauses
  count += self.instantiateCompositionElementsPass(parentLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected, 1);
  if (self.hasError) return 0;
  // Pass 2: Non-parameters (Variables and Sub-components)
  count += self.instantiateCompositionElementsPass(parentLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected, 2);
  return count;
}

export function ki_instantiateCompositionElementsPass(self: ModelicaFlattener, parentLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isBaseProtected: boolean = false, pass: i32 = 0): u32 {
  let parent = CstNodeView.at(parentLoc);
  let chLoc = parent.firstChildLoc;
  let count: u32 = 0;
  let isSectionProtected: boolean = isBaseProtected;
  while (!locIsNull(chLoc)) {
    if (self.hasError) return 0;
    let t = locType(chLoc);
    if (t == SyntaxType.TOKEN_PROTECTED || locMatches(chLoc, "protected")) {
      isSectionProtected = true;
    } else if (t == SyntaxType.TOKEN_PUBLIC || locMatches(chLoc, "public")) {
      isSectionProtected = isBaseProtected;
    } else {
      count += self.instantiateCompositionElement(chLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isSectionProtected, false, false, false, 30, pass);
    }
    if (self.hasError) return 0;
    chLoc = locNextSibling(chLoc);
  }
  return count;
}

export function ki_instantiateCompositionElement(self: ModelicaFlattener, elementLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isSectionProtected: boolean = false, isFinal: boolean = false, isInner: boolean = false, isOuter: boolean = false, maxDepth: i32 = 120, pass: i32 = 0): u32 {
  let el = CstNodeView.at(elementLoc);
  if (el.isNull || maxDepth <= 0) return 0;
  if (self.hasError) return 0;
  let t = el.type;

  if (t == SyntaxType.TOKEN_PROTECTED || locMatches(elementLoc, "protected")) {
    return 0;
  }
  if (t == SyntaxType.TOKEN_PUBLIC || locMatches(elementLoc, "public")) {
    return 0;
  }

  if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
    if (pass == 3) return 0;
    let isParam = self.isComponentClauseParamOrConst(elementLoc);
    if ((pass == 1 || pass == 5) && !isParam) return 0;
    if (pass == 2 && isParam) return 0;
    return self.instantiateComponentClause(elementLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isSectionProtected, isFinal, isInner, isOuter);
  }

  if (t == SyntaxType.EXTENDS_CLAUSE) {
    if (pass == 2 || pass == 4 || pass == 5) return 0; // extends clauses instantiated in pass 1 or pass 3
    return self.instantiateExtendsClause(elementLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isSectionProtected);
  }

  if (t == SyntaxType.ALGORITHM_SECTION) {
    // Statements are lowered together with equations (lowerElementEquationsLoc).
    return 0;
  }

  if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION) {
    let prevConstrModLoc = self.curConstrainingModLoc;
    let hasConstrMod = false;
    if (t == SyntaxType.ELEMENT) {
      let constrLoc = locFindDescendant(elementLoc, SyntaxType.CONSTRAINING_CLAUSE);
      if (!locIsNull(constrLoc)) {
        let constrMod = findClassModificationLoc(constrLoc);
        if (!locIsNull(constrMod)) {
          self.curConstrainingModLoc = constrMod;
          hasConstrMod = true;
        }
      }
    }
    let subLoc = el.firstChildLoc;
    let count: u32 = 0;
    let curProtected: boolean = isSectionProtected;
    let curFinal: boolean = isFinal;
    let curInner: boolean = isInner;
    let curOuter: boolean = isOuter;
    while (!locIsNull(subLoc)) {
      let st = locType(subLoc);
      if (st == SyntaxType.TOKEN_PROTECTED || locMatches(subLoc, "protected")) {
        curProtected = true;
      } else if (st == SyntaxType.TOKEN_PUBLIC || locMatches(subLoc, "public")) {
        curProtected = false;
      } else if (locMatches(subLoc, "final")) {
        curFinal = true;
      } else if (locMatches(subLoc, "inner") || (st == SyntaxType.TOKEN_INNER && locLen(subLoc) > 0)) {
        curInner = true;
      } else if (locMatches(subLoc, "outer") || (st == SyntaxType.TOKEN_OUTER && locLen(subLoc) > 0)) {
        curOuter = true;
      } else if (st != SyntaxType.CONSTRAINING_CLAUSE) {
        count += self.instantiateCompositionElement(subLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, curProtected, curFinal, curInner, curOuter, maxDepth - 1, pass);
      }
      if (self.hasError) {
        if (hasConstrMod) self.curConstrainingModLoc = prevConstrModLoc;
        return 0;
      }
      subLoc = locNextSibling(subLoc);
    }
    if (hasConstrMod) self.curConstrainingModLoc = prevConstrModLoc;
    return count;
  }

  return 0;
}

export function ki_isComponentClauseParamOrConst(self: ModelicaFlattener, clauseLoc: u64): boolean {
  let typePrefixLoc = locFindDescendant(clauseLoc, SyntaxType.TYPE_PREFIX);
  if (locIsNull(typePrefixLoc)) return false;
  let ch = locFirstChild(typePrefixLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.TOKEN_PARAMETER || locMatches(ch, "parameter") ||
        t == SyntaxType.TOKEN_CONSTANT || locMatches(ch, "constant")) {
      return true;
    }
    ch = locNextSibling(ch);
  }
  return false;
}

export function ki_isComponentClauseConstant(self: ModelicaFlattener, clauseLoc: u64): boolean {
  let typePrefixLoc = locFindDescendant(clauseLoc, SyntaxType.TYPE_PREFIX);
  if (locIsNull(typePrefixLoc)) return false;
  let ch = locFirstChild(typePrefixLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.TOKEN_CONSTANT || locMatches(ch, "constant")) {
      return true;
    }
    ch = locNextSibling(ch);
  }
  return false;
}

export function ki_instantiateExtendsClause(self: ModelicaFlattener, extLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isSectionProtected: boolean = false): u32 {
  let ext = CstNodeView.at(extLoc);
  let baseNameNode = locFindChild(extLoc, SyntaxType.TYPE_SPECIFIER);
  if (locIsNull(baseNameNode)) baseNameNode = locFindChild(extLoc, SyntaxType.NAME);
  if (locIsNull(baseNameNode)) baseNameNode = ext.findDescendantLoc(SyntaxType.TYPE_SPECIFIER);
  if (locIsNull(baseNameNode)) baseNameNode = ext.findDescendantLoc(SyntaxType.NAME);
  if (!locIsNull(baseNameNode)) {
    let baseNameId = locIntern(pool, baseNameNode);
    let baseClassLoc: u64 = self.findClassLoc(self.currentClassLoc, baseNameId, pool);
    if (!locIsNull(baseClassLoc)) {
      let extEnvPtr: u32 = 0;
      let extModCur = findClassModificationLoc(extLoc);
      if (!locIsNull(extModCur)) {
        extEnvPtr = ModificationEnvironment.create(self.scopeStack.currentEnvPtrForPrefix(prefixPathId));
        let prevExtPrefix = self.exprVisitor.prefixHash;
        self.exprVisitor.prefixHash = prefixPathId;
        populateEnvFromClassModLoc(extEnvPtr, extModCur, pool, self.exprVisitor, true);
        self.exprVisitor.prefixHash = prevExtPrefix;
      }
      extEnvPtr = self.collectBodyCompRedeclareBreaks(self.currentClassLoc, pool, extEnvPtr);

      self.derivedClassLocStackLo.push(self.currentClassLoc as u32);
      self.derivedClassLocStackHi.push((self.currentClassLoc >> 32) as u32);
      self.scopeStack.push(0, extEnvPtr, prefixPathId, 0);
      let added = self.instantiateClassLoc(baseClassLoc, prefixPathId, isTopLevelInterface, parentCausality, isSectionProtected);
      self.scopeStack.pop();
      self.derivedClassLocStackLo.length--;
      self.derivedClassLocStackHi.length--;
      return added;
    }
  }
  return 0;
}

export function ki_findClauseSubscripts(self: ModelicaFlattener, clauseLoc: u64, maxDepth: i32 = 6): u64 {
  if (locIsNull(clauseLoc) || maxDepth <= 0) return 0;
  let curr = locFirstChild(clauseLoc);
  while (!locIsNull(curr)) {
    let t = locType(curr);
    if (
      t == SyntaxType.COMPONENT_LIST ||
      t == SyntaxType.COMPONENT_DECLARATION ||
      t == SyntaxType.COMPONENT_DECLARATION1 ||
      t == SyntaxType.DECLARATION
    ) {
      return 0;
    }
    if (t == SyntaxType.ARRAY_SUBSCRIPTS) {
      return curr;
    }
    let found = self.findClauseSubscripts(curr, maxDepth - 1);
    if (!locIsNull(found)) return found;
    curr = locNextSibling(curr);
  }
  return 0;
}

export function ki_findDeclarationSubscripts(self: ModelicaFlattener, declLoc: u64): u64 {
  if (locIsNull(declLoc)) return 0;
  if (locType(declLoc) == SyntaxType.COMPONENT_DECLARATION || locType(declLoc) == SyntaxType.COMPONENT_DECLARATION1) {
    let innerDecl = locFindChild(declLoc, SyntaxType.DECLARATION);
    if (locIsNull(innerDecl)) innerDecl = locFindDescendant(declLoc, SyntaxType.DECLARATION);
    if (!locIsNull(innerDecl)) declLoc = innerDecl;
  }
  let ch = locFirstChild(declLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.MODIFICATION || t == SyntaxType.MODIFICATION_EXPRESSION || t == SyntaxType._MODIFICATION_) {
      return 0;
    }
    if (t == SyntaxType.ARRAY_SUBSCRIPTS && locLen(ch) > 0) {
      return ch;
    }
    if (t == SyntaxType._ARRAY_SUBSCRIPTS_ && locLen(ch) > 0) {
      let sub = locFindChild(ch, SyntaxType.ARRAY_SUBSCRIPTS);
      return !locIsNull(sub) ? sub : ch;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function ki_findShortClassSpecifier(self: ModelicaFlattener, specLoc: u64, maxDepth: i32 = 4): u64 {
  if (locIsNull(specLoc) || maxDepth <= 0) return 0;
  let curr = locFirstChild(specLoc);
  while (!locIsNull(curr)) {
    let t = locType(curr);
    if (t == SyntaxType.SHORT_CLASS_SPECIFIER) {
      return curr;
    }
    if (t == SyntaxType.LONG_CLASS_SPECIFIER || t == SyntaxType.COMPOSITION) {
      return 0;
    }
    let found = self.findShortClassSpecifier(curr, maxDepth - 1);
    if (!locIsNull(found)) return found;
    curr = locNextSibling(curr);
  }
  return 0;
}

export function ki_mergeSubtypeAttributesFromMod(self: ModelicaFlattener, modLoc: u64): void {
  let qid = extractModQuantity(modLoc, self.exprVisitor);
  if (qid != 0xffffffff && self.curSubtypeQuantityId == 0xffffffff) self.curSubtypeQuantityId = qid;
  let uid = extractModUnit(modLoc, self.exprVisitor);
  if (uid != 0xffffffff && self.curSubtypeUnitId == 0xffffffff) self.curSubtypeUnitId = uid;
  let sid = extractModStart(modLoc, self.exprVisitor);
  if (sid != 0xffffffff && self.curSubtypeStartId == 0xffffffff) self.curSubtypeStartId = sid;
  let fid = extractModFixed(modLoc, self.exprVisitor);
  if (fid != 0xffffffff && self.curSubtypeFixedId == 0xffffffff) self.curSubtypeFixedId = fid;
  let minId = extractModMin(modLoc, self.exprVisitor);
  if (minId != 0xffffffff && self.curSubtypeMinId == 0xffffffff) self.curSubtypeMinId = minId;
  let maxId = extractModMax(modLoc, self.exprVisitor);
  if (maxId != 0xffffffff && self.curSubtypeMaxId == 0xffffffff) self.curSubtypeMaxId = maxId;
  let nomId = extractModNominal(modLoc, self.exprVisitor);
  if (nomId != 0xffffffff && self.curSubtypeNominalId == 0xffffffff) self.curSubtypeNominalId = nomId;
  let duId = extractModDisplayUnit(modLoc, self.exprVisitor);
  if (duId != 0xffffffff && self.curSubtypeDisplayUnitId == 0xffffffff) self.curSubtypeDisplayUnitId = duId;
}

export function ki_applyClausePrefixNodes(self: ModelicaFlattener, prefixLoc: u64, onlyIfLocalCausality: boolean, checkSelfText: boolean): void {
  if (locIsNull(prefixLoc)) return;
  let child = locFirstChild(prefixLoc);
  while (!locIsNull(child)) {
    let t = locType(child);
    if (t == SyntaxType.TOKEN_PARAMETER || locMatches(child, "parameter")) {
      self.clauseVariability = Variability.Parameter;
    } else if (t == SyntaxType.TOKEN_CONSTANT || locMatches(child, "constant")) {
      self.clauseVariability = Variability.Constant;
    } else if (t == SyntaxType.TOKEN_DISCRETE || locMatches(child, "discrete")) {
      self.clauseVariability = Variability.Discrete;
    } else if (t == SyntaxType.TOKEN_INPUT || locMatches(child, "input")) {
      if (!onlyIfLocalCausality || self.clauseCausality == (Causality.Local as i32)) self.clauseCausality = Causality.Input;
    } else if (t == SyntaxType.TOKEN_OUTPUT || locMatches(child, "output")) {
      if (!onlyIfLocalCausality || self.clauseCausality == (Causality.Local as i32)) self.clauseCausality = Causality.Output;
    } else if (t == SyntaxType.TOKEN_FLOW || locMatches(child, "flow")) {
      self.clauseVarFlags |= FLAG_VAR_FLOW;
    } else if (t == SyntaxType.TOKEN_STREAM || locMatches(child, "stream")) {
      self.clauseVarFlags |= FLAG_VAR_STREAM;
    }
    child = locNextSibling(child);
  }
  if (checkSelfText) {
    if (locMatches(prefixLoc, "parameter")) {
      self.clauseVariability = Variability.Parameter;
    } else if (locMatches(prefixLoc, "constant")) {
      self.clauseVariability = Variability.Constant;
    } else if (locMatches(prefixLoc, "discrete")) {
      self.clauseVariability = Variability.Discrete;
    } else if (locMatches(prefixLoc, "input")) {
      if (!onlyIfLocalCausality || self.clauseCausality == (Causality.Local as i32)) self.clauseCausality = Causality.Input;
    } else if (locMatches(prefixLoc, "output")) {
      if (!onlyIfLocalCausality || self.clauseCausality == (Causality.Local as i32)) self.clauseCausality = Causality.Output;
    } else if (locMatches(prefixLoc, "flow")) {
      self.clauseVarFlags |= FLAG_VAR_FLOW;
    } else if (locMatches(prefixLoc, "stream")) {
      self.clauseVarFlags |= FLAG_VAR_STREAM;
    }
  }
}

export function ki_collectScopeSubtypeAttributes(self: ModelicaFlattener, firstId: u32, typeNameId: u32, pool: ArenaStringPool): void {
  let scopeClassLoc: u64 = self.findClassLoc(self.currentClassLoc, firstId, pool);
  let scopeDepth: i32 = 6;
  while (!locIsNull(scopeClassLoc) && scopeDepth > 0) {
    scopeDepth--;
    let shortScopeSpec = self.findShortClassSpecifier(scopeClassLoc);
    if (!locIsNull(shortScopeSpec)) {
      let shortModLoc = findClassModificationLoc(shortScopeSpec);
      if (!locIsNull(shortModLoc)) {
        let subModLoc = findElementModClassModLoc(shortModLoc, typeNameId, pool);
        if (!locIsNull(subModLoc)) {
          self.mergeSubtypeAttributesFromMod(subModLoc);
        }
      }
      let baseTs = locFindDescendant(shortScopeSpec, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseTs)) break;
      let nextScopeId = locIntern(pool, baseTs);
      scopeClassLoc = self.findClassLoc(self.currentClassLoc, nextScopeId, pool);
      continue;
    }
    let extClause = locFindDescendant(scopeClassLoc, SyntaxType.EXTENDS_CLAUSE);
    if (locIsNull(extClause)) break;
    let extModLoc = locFindDescendant(extClause, SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION);
    if (locIsNull(extModLoc)) extModLoc = locFindDescendant(extClause, SyntaxType.CLASS_MODIFICATION);
    if (!locIsNull(extModLoc)) {
      let subModLoc = findElementModClassModLoc(extModLoc, typeNameId, pool);
      if (!locIsNull(subModLoc)) {
        self.mergeSubtypeAttributesFromMod(subModLoc);
      }
    }
    let extNameLoc = locFindDescendant(extClause, SyntaxType.NAME);
    if (locIsNull(extNameLoc)) extNameLoc = locFindDescendant(extClause, SyntaxType.IDENTIFIER);
    if (locIsNull(extNameLoc)) break;
    let nextScopeId = locIntern(pool, extNameLoc);
    scopeClassLoc = self.findClassLoc(self.currentClassLoc, nextScopeId, pool);
  }
}

export function ki_resolveClauseTypeAlias(self: ModelicaFlattener, typeSpecLoc: u64, idLoc: u64, prefixPathId: u32, pool: ArenaStringPool): void {
  // Resolve type alias / short class definition (e.g. type Angle = Real(unit="rad"), type Color = Modelica.Icons.TypeInteger[3])
  let typeNameId = self.clauseTypeNameId;
  let fullTypeId = locIntern(pool, typeSpecLoc);
  let defLoc: u64 = self.findClassLoc(self.currentClassLoc, fullTypeId, pool);
  if (locIsNull(defLoc)) {
    defLoc = self.findClassLoc(self.currentClassLoc, typeNameId, pool);
  }
  let firstIdLoc = locFindDescendant(typeSpecLoc, SyntaxType.IDENTIFIER);
  if (!locIsNull(firstIdLoc)) {
    let firstId = locIntern(pool, firstIdLoc);
    if (firstId != typeNameId && firstId != fullTypeId) {
      if (locIsNull(defLoc)) {
        defLoc = self.findClassLoc(self.currentClassLoc, firstId, pool);
      }
      self.collectScopeSubtypeAttributes(firstId, typeNameId, pool);
    }
  }
  let complexSymId = internStaticString(pool, "Complex");
  let resolvedToComplex =
    self.isComplexTypeId(typeNameId) ||
    self.isComplexTypeId(fullTypeId) ||
    (!locIsNull(defLoc) && getClassNameIdLoc(pool, defLoc) == complexSymId);
  let curDefLoc: u64 = defLoc;
  let resolveDepth: i32 = 6;
  while (!locIsNull(curDefLoc) && !self.clauseIsPrimitive && resolveDepth > 0) {
    if (getClassNameIdLoc(pool, curDefLoc) == complexSymId) {
      resolvedToComplex = true;
    }
    resolveDepth--;
    let classSpecLoc = locFindChild(curDefLoc, SyntaxType.CLASS_SPECIFIER);
    if (locIsNull(classSpecLoc)) classSpecLoc = curDefLoc;
    let shortSpec = self.findShortClassSpecifier(classSpecLoc);
    if (locIsNull(shortSpec)) {
      // Check if curDefLoc is a TYPE or CLASS definition with extends clause to a primitive or ExternalObject
      let extClause = locFindDescendant(curDefLoc, SyntaxType.EXTENDS_CLAUSE);
      if (!locIsNull(extClause)) {
        let extNameLoc = locFindDescendant(extClause, SyntaxType.NAME);
        if (locIsNull(extNameLoc)) extNameLoc = locFindDescendant(extClause, SyntaxType.IDENTIFIER);
        if (!locIsNull(extNameLoc)) {
          let isPrimitiveExt = locMatches(extNameLoc, "Real") ||
            locMatches(extNameLoc, "Integer") ||
            locMatches(extNameLoc, "Boolean") ||
            locMatches(extNameLoc, "String") ||
            locMatches(extNameLoc, "Clock") ||
            locMatches(extNameLoc, "ExternalObject");
          if (isPrimitiveExt) {
            self.clauseIsPrimitive = true;
            if (locMatches(extNameLoc, "Real")) self.clauseVarType = VarType.Real;
            else if (locMatches(extNameLoc, "Integer") || locMatches(extNameLoc, "ExternalObject")) self.clauseVarType = VarType.Integer;
            else if (locMatches(extNameLoc, "Boolean")) self.clauseVarType = VarType.Boolean;
            else if (locMatches(extNameLoc, "String")) self.clauseVarType = VarType.String;
            else if (locMatches(extNameLoc, "Clock")) self.clauseVarType = VarType.Clock;
          }
          let extModLoc = locFindDescendant(extClause, SyntaxType.CLASS_MODIFICATION);
          if (locIsNull(extModLoc)) extModLoc = locFindDescendant(extClause, SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION);
          if (!locIsNull(extModLoc)) {
            self.mergeSubtypeAttributesFromMod(extModLoc);
          }
          if (!isPrimitiveExt && isTypeClassLoc(curDefLoc)) {
            // Follow extends alias chain (e.g. type MyReal2 extends MyReal)
            let nextExtId = locIntern(pool, extNameLoc);
            curDefLoc = self.findClassLoc(self.currentClassLoc, nextExtId, pool);
            continue;
          }
          if (self.clauseIsPrimitive) {
            break;
          }
        }
      }
      if (!self.clauseIsPrimitive) {
        if (locMatches(idLoc, "TypeReal")) { self.clauseVarType = VarType.Real; self.clauseIsPrimitive = true; }
        else if (locMatches(idLoc, "TypeInteger")) { self.clauseVarType = VarType.Integer; self.clauseIsPrimitive = true; }
        else if (locMatches(idLoc, "TypeBoolean")) { self.clauseVarType = VarType.Boolean; self.clauseIsPrimitive = true; }
        else if (locMatches(idLoc, "TypeString")) { self.clauseVarType = VarType.String; self.clauseIsPrimitive = true; }
      }
      break;
    }
    let shortOwnerLoc = curDefLoc;
    let baseTypeSpec = locFindDescendant(shortSpec, SyntaxType.TYPE_SPECIFIER);
    if (!locIsNull(baseTypeSpec)) {
      let baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.IDENTIFIER);
      if (locIsNull(baseIdLoc)) baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.TOKEN_IDENTIFIER_ALT);
      if (locIsNull(baseIdLoc)) baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.NAME);
      if (locIsNull(baseIdLoc)) baseIdLoc = baseTypeSpec;
      if (locMatches(baseIdLoc, "Real") || locMatches(baseIdLoc, "TypeReal")) {
        self.clauseVarType = VarType.Real;
        self.clauseIsPrimitive = true;
      } else if (locMatches(baseIdLoc, "Integer") || locMatches(baseIdLoc, "TypeInteger")) {
        self.clauseVarType = VarType.Integer;
        self.clauseIsPrimitive = true;
      } else if (locMatches(baseIdLoc, "Boolean") || locMatches(baseIdLoc, "TypeBoolean")) {
        self.clauseVarType = VarType.Boolean;
        self.clauseIsPrimitive = true;
      } else if (locMatches(baseIdLoc, "String") || locMatches(baseIdLoc, "TypeString")) {
        self.clauseVarType = VarType.String;
        self.clauseIsPrimitive = true;
      } else if (locMatches(baseIdLoc, "Clock")) {
        self.clauseVarType = VarType.Clock;
        self.clauseIsPrimitive = true;
      } else {
        // Follow alias chain first; fall back to Real for unresolved SI/NonSI unit types
        let nextTargetId = locIntern(pool, baseTypeSpec);
        let nextDefLoc = self.findClassLoc(curDefLoc, nextTargetId, pool);
        if (locIsNull(nextDefLoc) && locStartsWith(baseIdLoc, "Complex")) {
          let complexId = internStaticString(pool, "Complex");
          nextDefLoc = self.findClassLoc(self.rootProgramLoc, complexId, pool);
          resolvedToComplex = true;
          if (!locIsNull(nextDefLoc)) {
            self.clauseTypeNameId = complexId;
            curDefLoc = nextDefLoc;
          } else {
            curDefLoc = 0;
          }
        } else if (locIsNull(nextDefLoc) &&
            !locStartsWith(baseIdLoc, "Complex") &&
            (locStartsWith(baseTypeSpec, "SI.") ||
             locStartsWith(baseTypeSpec, "Modelica.Units.SI.") ||
             locStartsWith(baseTypeSpec, "Modelica.SIunits.") ||
             locStartsWith(baseTypeSpec, "NonSI.") ||
             locStartsWith(baseTypeSpec, "Modelica.Units.NonSI."))) {
          self.clauseVarType = VarType.Real;
          self.clauseIsPrimitive = true;
        } else {
          if (locIsNull(nextDefLoc)) {
            let baseId = locIntern(pool, baseIdLoc);
            nextDefLoc = self.findClassLoc(curDefLoc, baseId, pool);
          }
          curDefLoc = nextDefLoc;
        }
      }
    } else if (locMatches(shortSpec, "enumeration") || !locIsNull(locFindDescendant(shortSpec, SyntaxType.ENUM_LIST))) {
      self.clauseVarType = VarType.Enumeration;
      self.clauseIsPrimitive = true;
      break;
    } else {
      break;
    }
    let shortSubLoc = locFindDescendant(shortSpec, SyntaxType.ARRAY_SUBSCRIPTS);
    if (!locIsNull(shortSubLoc)) {
      let prevCurForShort = self.currentClassLoc;
      if (!locIsNull(shortOwnerLoc)) self.currentClassLoc = shortOwnerLoc;
      let shortDims = parseArrayDimensionsLoc(shortSubLoc, self.dae, pool, prefixPathId, self.scopeStackPtr);
      self.currentClassLoc = prevCurForShort;
      if (shortDims != 0xffffffffffffffff && shortDims != 0) {
        let sd1 = (shortDims >> 32) as u32;
        let sd2 = (shortDims & 0xffffffff) as u32;
        let sd3 = getLastParsedDim3();
        if (sd1 > 0) {
          if (self.clauseAliasDim1 == 0) {
            self.clauseAliasDim1 = sd1;
            self.clauseAliasDim2 = sd2;
            self.clauseAliasDim3 = sd3;
          } else if (self.clauseAliasDim2 == 0) {
            self.clauseAliasDim2 = sd1;
            if (sd2 > 0) self.clauseAliasDim3 = sd2;
          } else if (self.clauseAliasDim3 == 0) {
            self.clauseAliasDim3 = sd1;
          }
        }
      }
    }
    let classModLoc = locFindDescendant(shortSpec, SyntaxType.CLASS_MODIFICATION);
    if (!locIsNull(classModLoc)) {
      self.mergeSubtypeAttributesFromMod(classModLoc);
    }
    let basePrefixLoc = locFindDescendant(shortSpec, SyntaxType.BASE_PREFIX);
    if (!locIsNull(basePrefixLoc)) {
      self.applyClausePrefixNodes(basePrefixLoc, true, true);
    }
  }
  if (!self.clauseIsPrimitive && locIsNull(curDefLoc)) {
    if (locStartsWith(idLoc, "Complex")) {
      resolvedToComplex = true;
      let complexId = internStaticString(pool, "Complex");
      let complexLoc = self.findClassLoc(self.rootProgramLoc, complexId, pool);
      if (!locIsNull(complexLoc)) {
        curDefLoc = complexLoc;
        self.clauseTypeNameId = complexId;
      }
    } else if (locStartsWith(typeSpecLoc, "SI.") ||
        locStartsWith(typeSpecLoc, "Modelica.Units.SI.") ||
        locStartsWith(typeSpecLoc, "Modelica.SIunits.") ||
        locStartsWith(typeSpecLoc, "NonSI.") ||
        locStartsWith(typeSpecLoc, "Modelica.Units.NonSI.")) {
      self.clauseVarType = VarType.Real;
      self.clauseIsPrimitive = true;
    }
  }
  let hasOwnMod = false;
  let defShortSpec = self.findShortClassSpecifier(defLoc);
  if (!locIsNull(defShortSpec)) {
    hasOwnMod = !locIsNull(locFindDescendant(defShortSpec, SyntaxType.CLASS_MODIFICATION)) ||
                !locIsNull(locFindDescendant(defShortSpec, SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION));
  } else {
    hasOwnMod = !locIsNull(locFindDescendant(defLoc, SyntaxType.CLASS_MODIFICATION)) ||
                !locIsNull(locFindDescendant(defLoc, SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION));
  }
  if (!self.clauseIsPrimitive) {
    let canonSubId = !locIsNull(defLoc) ? self.getCanonicalClassName(defLoc, pool) : 0;
    if (self.isComplexTypeId(canonSubId) || (!locIsNull(curDefLoc) && getClassNameIdLoc(pool, curDefLoc) == complexSymId)) {
      resolvedToComplex = true;
    }
    if (resolvedToComplex) {
      let chosenComplexId: u32 = canonSubId;
      if (chosenComplexId == 0 && fullTypeId != 0) {
        let impAlias = self.resolveImportAlias(self.currentClassLoc, fullTypeId, pool);
        chosenComplexId = impAlias != 0 ? impAlias : fullTypeId;
      }
      if (chosenComplexId == 0) chosenComplexId = typeNameId != 0 ? typeNameId : complexSymId;
      self.registerComplexType(chosenComplexId);
      self.clauseComplexCanonTypeId = chosenComplexId;
      self.clauseTypeNameId = complexSymId;
    } else if (!locIsNull(curDefLoc) && curDefLoc != defLoc && !hasOwnMod) {
      let resolvedTargetId = getClassNameIdLoc(pool, curDefLoc);
      if (resolvedTargetId != 0 && !locIsNull(self.findClassLoc(self.currentClassLoc, resolvedTargetId, pool))) {
        self.clauseTypeNameId = resolvedTargetId;
      } else if (fullTypeId != 0 && !locIsNull(self.findClassLoc(self.currentClassLoc, fullTypeId, pool))) {
        self.clauseTypeNameId = fullTypeId;
      }
    } else if (
      fullTypeId != 0 &&
      fullTypeId != typeNameId &&
      !locIsNull(self.findClassLoc(self.currentClassLoc, fullTypeId, pool))
    ) {
      self.clauseTypeNameId = fullTypeId;
    }
  }
}

export function ki_applyScopeStackSubtypeOverrides(self: ModelicaFlattener, typeNameId: u32, pool: ArenaStringPool): void {
  if (self.scopeStackPtr == 0 || typeNameId == 0) return;
  let typeEnvPtr = changetype<ScopeStack>(self.scopeStackPtr).lookupNested(typeNameId);
  if (typeEnvPtr == 0) return;
  let typeEnvObj = changetype<ModificationEnvironment>(typeEnvPtr);
  let qv = typeEnvObj.lookup(internStaticString(pool, "quantity"));
  if (qv != 0xffffffff) self.curSubtypeQuantityId = qv == EXPR_BREAK_SENTINEL ? 0xffffffff : qv;
  let uv = typeEnvObj.lookup(internStaticString(pool, "unit"));
  if (uv != 0xffffffff) self.curSubtypeUnitId = uv == EXPR_BREAK_SENTINEL ? 0xffffffff : uv;
  let sv = typeEnvObj.lookup(internStaticString(pool, "start"));
  if (sv != 0xffffffff) self.curSubtypeStartId = sv == EXPR_BREAK_SENTINEL ? 0xffffffff : sv;
  let fv = typeEnvObj.lookup(internStaticString(pool, "fixed"));
  if (fv != 0xffffffff) self.curSubtypeFixedId = fv == EXPR_BREAK_SENTINEL ? 0xffffffff : fv;
  let mnv = typeEnvObj.lookup(internStaticString(pool, "min"));
  if (mnv != 0xffffffff) self.curSubtypeMinId = mnv == EXPR_BREAK_SENTINEL ? 0xffffffff : mnv;
  let mxv = typeEnvObj.lookup(internStaticString(pool, "max"));
  if (mxv != 0xffffffff) self.curSubtypeMaxId = mxv == EXPR_BREAK_SENTINEL ? 0xffffffff : mxv;
  let nv = typeEnvObj.lookup(internStaticString(pool, "nominal"));
  if (nv != 0xffffffff) self.curSubtypeNominalId = nv == EXPR_BREAK_SENTINEL ? 0xffffffff : nv;
  let duv = typeEnvObj.lookup(internStaticString(pool, "displayUnit"));
  if (duv != 0xffffffff) self.curSubtypeDisplayUnitId = duv == EXPR_BREAK_SENTINEL ? 0xffffffff : duv;
}
