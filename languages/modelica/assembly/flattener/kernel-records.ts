// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { EqKind, ExprKind, FLAG_EQ_INITIAL } from "../dae";
import { ChunkedUint32Array } from "../array";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import { isOmcNewInst } from "./state";
import {
  internStaticString,
  poolMatchesSimple,
  concatArrayIndex1D,
  stripTrailingSubscriptsId,
  extractTrailingSubscript1D,
  getPathLastPart,
} from "./strings";
import {
  locIsNull,
  locLen,
  locType,
  locFirstChild,
  locNextSibling,
  locFirstNonEmptyChild,
  locFindChild,
  locFindDescendant,
  locFindLastDescendant,
  locIntern,
  locMatches,
  locStartsWith,
  locChildCount,
} from "./cst";
import { getArrayCtorElement, getArrayCtorCount } from "./arrays";
import {
  findCompositionLoc,
  getClassNameIdLoc,
  findComponentDeclInClass,
  findFunctionOutputCompDecl,
  findEnclosingClassDefinitionLoc,
  isRecordClassLoc,
  isOperatorRecordClassLoc,
  getExprDimensions,
} from "./cst-lookup";
import {
  findBindingExpressionLoc,
  findClassModificationLoc,
  populateEnvFromClassModLoc,
  ModificationEnvironment,
} from "./modifications";
import { ModelicaFlattener } from "./kernel";

export function kr_collectRecordFieldsUnder(self: ModelicaFlattener, parentLoc: u64, outNames: ChunkedUint32Array, pool: ArenaStringPool): void {
  let ch = locFirstChild(parentLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.COMPONENT_DECLARATION || t == SyntaxType.COMPONENT_DECLARATION1) {
      let declLoc = locFindChild(ch, SyntaxType.DECLARATION);
      if (locIsNull(declLoc)) declLoc = locFindDescendant(ch, SyntaxType.DECLARATION);
      if (!locIsNull(declLoc)) {
        let idLoc = locFirstNonEmptyChild(declLoc);
        let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
        if (!locIsNull(innerId)) idLoc = innerId;
        let fieldNameId = locIntern(pool, idLoc);
        if (fieldNameId != 0) {
          outNames.push(fieldNameId);
        }
      }
    } else if (t == SyntaxType.DECLARATION) {
      let idLoc = locFirstNonEmptyChild(ch);
      let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
      if (!locIsNull(innerId)) idLoc = innerId;
      let fieldNameId = locIntern(pool, idLoc);
      if (fieldNameId != 0) {
        outNames.push(fieldNameId);
      }
    } else if (
      t != SyntaxType.TYPE_SPECIFIER &&
      t != SyntaxType.TYPE_PREFIX &&
      t != SyntaxType.CONDITION_ATTRIBUTE &&
      t != SyntaxType.DESCRIPTION
    ) {
      self.collectRecordFieldsUnder(ch, outNames, pool);
    }
    ch = locNextSibling(ch);
  }
}

export function kr_collectRecordElements(self: ModelicaFlattener, parentLoc: u64, outNames: ChunkedUint32Array, pool: ArenaStringPool, isProtected: boolean = false, maxDepth: i32 = 30): void {
  if (locIsNull(parentLoc) || maxDepth <= 0) return;
  let ch = locFirstChild(parentLoc);
  let curProtected = isProtected;
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.TOKEN_PROTECTED || locMatches(ch, "protected")) {
      curProtected = true;
    } else if (t == SyntaxType.TOKEN_PUBLIC || locMatches(ch, "public")) {
      curProtected = false;
    } else if (!curProtected) {
      if (t == SyntaxType.EXTENDS_CLAUSE) {
        let baseNameNode = locFindChild(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindChild(ch, SyntaxType.NAME);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
        if (!locIsNull(baseNameNode)) {
          let baseNameId = locIntern(pool, baseNameNode);
          let baseClassLoc = self.findClassLoc(parentLoc, baseNameId, pool);
          if (locIsNull(baseClassLoc)) {
            baseClassLoc = self.findClassLoc(self.rootProgramLoc, baseNameId, pool);
          }
          if (!locIsNull(baseClassLoc)) {
            self.collectRecordInputFields(baseClassLoc, outNames, pool);
          }
        }
      } else if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
        if (!self.isComponentClauseConstant(ch)) {
          self.collectRecordFieldsUnder(ch, outNames, pool);
        }
      } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION) {
        self.collectRecordElements(ch, outNames, pool, curProtected, maxDepth - 1);
      }
    }
    ch = locNextSibling(ch);
  }
}

export function kr_resolveRecordClassLoc(self: ModelicaFlattener, classLoc: u64, pool: ArenaStringPool, maxDepth: i32 = 10): u64 {
  if (locIsNull(classLoc) || maxDepth <= 0) return 0;
  let compLoc = findCompositionLoc(classLoc);
  if (!locIsNull(compLoc)) return classLoc;
  let shortSpec = self.findShortClassSpecifier(classLoc);
  if (!locIsNull(shortSpec)) {
    let baseTypeSpec = locFindDescendant(shortSpec, SyntaxType.TYPE_SPECIFIER);
    if (!locIsNull(baseTypeSpec)) {
      let targetId = locIntern(pool, baseTypeSpec);
      let targetClassLoc: u64 = self.findClassLoc(classLoc, targetId, pool);
      if (locIsNull(targetClassLoc) && !locIsNull(self.rootProgramLoc)) {
        let encCls = findEnclosingClassDefinitionLoc(self.rootProgramLoc, classLoc);
        if (!locIsNull(encCls)) targetClassLoc = self.findClassLoc(encCls, targetId, pool);
      }
      if (locIsNull(targetClassLoc) && !locIsNull(self.rootClassLoc)) {
        targetClassLoc = self.findClassLoc(self.rootClassLoc, targetId, pool);
      }
      if (locIsNull(targetClassLoc)) {
        let baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.IDENTIFIER);
        if (locIsNull(baseIdLoc)) baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.TOKEN_IDENTIFIER_ALT);
        if (locIsNull(baseIdLoc)) baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.NAME);
        if (!locIsNull(baseIdLoc)) {
          targetId = locIntern(pool, baseIdLoc);
          targetClassLoc = self.findClassLoc(classLoc, targetId, pool);
        }
      }
      if (locIsNull(targetClassLoc)) {
        targetClassLoc = self.findClassLoc(self.rootProgramLoc, targetId, pool);
      }
      if (!locIsNull(targetClassLoc) && targetClassLoc != classLoc) {
        return self.resolveRecordClassLoc(targetClassLoc, pool, maxDepth - 1);
      }
    }
  }
  return classLoc;
}

export function kr_isClassDerivedFrom(self: ModelicaFlattener, derivedLoc: u64, targetLoc: u64, pool: ArenaStringPool, maxDepth: i32 = 10): boolean {
  if (derivedLoc == targetLoc) return true;
  if (locIsNull(derivedLoc) || locIsNull(targetLoc) || maxDepth <= 0) return false;
  let dResolved = self.resolveRecordClassLoc(derivedLoc, pool);
  let tResolved = self.resolveRecordClassLoc(targetLoc, pool);
  if (dResolved == tResolved && !locIsNull(dResolved)) return true;
  let compLoc = findCompositionLoc(dResolved);
  if (locIsNull(compLoc)) return false;
  return self.isClassDerivedFromRecursive(compLoc, tResolved, pool, maxDepth);
}

export function kr_isClassDerivedFromRecursive(self: ModelicaFlattener, parentLoc: u64, targetLoc: u64, pool: ArenaStringPool, maxDepth: i32): boolean {
  if (locIsNull(parentLoc) || maxDepth <= 0) return false;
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
        let baseClassLoc = self.findClassLoc(parentLoc, baseNameId, pool);
        if (locIsNull(baseClassLoc)) {
          baseClassLoc = self.findClassLoc(self.rootProgramLoc, baseNameId, pool);
        }
        if (!locIsNull(baseClassLoc)) {
          let baseResolved = self.resolveRecordClassLoc(baseClassLoc, pool);
          if (baseResolved == targetLoc) return true;
          if (self.isClassDerivedFrom(baseResolved, targetLoc, pool, maxDepth - 1)) return true;
        }
      }
    } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION) {
      if (self.isClassDerivedFromRecursive(ch, targetLoc, pool, maxDepth)) return true;
    }
    ch = locNextSibling(ch);
  }
  return false;
}

export function kr_findComponentDeclInClassOrExtends(self: ModelicaFlattener, classLoc: u64, fieldNameId: u32, pool: ArenaStringPool, maxDepth: i32 = 10): u64 {
  if (locIsNull(classLoc) || fieldNameId == 0 || maxDepth <= 0) return 0;
  let decl = findComponentDeclInClass(classLoc, fieldNameId, pool);
  if (!locIsNull(decl)) return decl;
  let resolved = self.resolveRecordClassLoc(classLoc, pool);
  let compLoc = findCompositionLoc(resolved);
  if (locIsNull(compLoc)) return 0;
  return self.findComponentDeclInCompositionOrExtends(compLoc, fieldNameId, pool, maxDepth);
}

export function kr_findComponentTypeIdRecursive(self: ModelicaFlattener, classLoc: u64, compNameId: u32, pool: ArenaStringPool): u32 {
  let cid = self.findComponentTypeIdInClass(classLoc, compNameId, pool);
  if (cid != 0 || locIsNull(self.rootProgramLoc) || locIsNull(classLoc)) return cid;
  let enc = findEnclosingClassDefinitionLoc(self.rootProgramLoc, classLoc);
  while (!locIsNull(enc)) {
    cid = self.findComponentTypeIdInClass(enc, compNameId, pool);
    if (cid != 0) return cid;
    enc = findEnclosingClassDefinitionLoc(self.rootProgramLoc, enc);
  }
  return 0;
}

export function kr_evalBindingExprDims(self: ModelicaFlattener, ownerLoc: u64, bLoc: u64, dimVal: i32, pool: ArenaStringPool): i32 {
  if (locIsNull(bLoc) || self.evalDimDepth >= 8) return -1;
  self.evalDimDepth++;
  let prevClass = self.currentClassLoc;
  self.currentClassLoc = ownerLoc;
  let prevErr = self.hasError;
  let prevCode = self.errorCode;
  let prevS = self.errorStartByte;
  let prevE = self.errorEndByte;
  let exprId = self.exprVisitor.visitLoc(bLoc);
  if (self.hasError && !prevErr) {
    self.hasError = false;
    self.errorCode = prevCode;
    self.errorStartByte = prevS;
    self.errorEndByte = prevE;
  }
  let res: i32 = -1;
  if (exprId != 0xffffffff) {
    if (self.dae.getExprKind(exprId) == ExprKind.ArrayCtor) {
      let c0 = getArrayCtorCount(self.dae, exprId);
      if (dimVal == 1) res = c0 as i32;
      else if (dimVal == 2) {
        let c1: u32 = 0;
        if (c0 > 0) {
          let e0 = getArrayCtorElement(self.dae, exprId, 0);
          if (self.dae.getExprKind(e0) == ExprKind.ArrayCtor) c1 = getArrayCtorCount(self.dae, e0);
        }
        res = c1 as i32;
      }
    } else {
      let dims = getExprDimensions(self.dae, exprId, pool, changetype<usize>(self));
      if (dims != 0) {
        res = dimVal == 1 ? ((dims >> 32) as i32) : (dimVal == 2 ? ((dims & 0xffffffff) as i32) : 0);
      }
    }
  }
  self.evalDimDepth--;
  self.currentClassLoc = prevClass;
  return res;
}

export function kr_findComponentDeclInCompositionOrExtends(self: ModelicaFlattener, parentLoc: u64, fieldNameId: u32, pool: ArenaStringPool, maxDepth: i32): u64 {
  if (locIsNull(parentLoc) || maxDepth <= 0) return 0;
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
        let baseClassLoc = self.findClassLoc(parentLoc, baseNameId, pool);
        if (locIsNull(baseClassLoc)) {
          baseClassLoc = self.findClassLoc(self.rootProgramLoc, baseNameId, pool);
        }
        if (!locIsNull(baseClassLoc)) {
          let found = self.findComponentDeclInClassOrExtends(baseClassLoc, fieldNameId, pool, maxDepth - 1);
          if (!locIsNull(found)) return found;
        }
      }
    } else if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      let decl = findComponentDeclInClass(ch, fieldNameId, pool);
      if (!locIsNull(decl)) return decl;
    } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION) {
      let found = self.findComponentDeclInCompositionOrExtends(ch, fieldNameId, pool, maxDepth - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function kr_populateEnvFromRecordExtendsDefaults(self: ModelicaFlattener, env: ModificationEnvironment, classLoc: u64, pool: ArenaStringPool, maxDepth: i32 = 5): void {
  if (locIsNull(classLoc) || maxDepth <= 0) return;
  let shortSpec = self.findShortClassSpecifier(classLoc);
  if (!locIsNull(shortSpec) && locIsNull(findCompositionLoc(classLoc))) {
    let shortMod = locFindDescendant(shortSpec, SyntaxType.CLASS_MODIFICATION);
    if (locIsNull(shortMod)) shortMod = locFindDescendant(shortSpec, SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION);
    if (!locIsNull(shortMod)) {
      let prevClass = self.currentClassLoc;
      self.currentClassLoc = classLoc;
      populateEnvFromClassModLoc(changetype<usize>(env) as u32, shortMod, pool, self.exprVisitor, true);
      self.currentClassLoc = prevClass;
    }
  }
  let resolved = self.resolveRecordClassLoc(classLoc, pool);
  let compLoc = findCompositionLoc(resolved);
  if (locIsNull(compLoc)) return;
  self.populateEnvFromRecordExtendsDefaultsRecursive(env, compLoc, resolved, pool, maxDepth);
}

export function kr_populateEnvFromRecordExtendsDefaultsRecursive(self: ModelicaFlattener, env: ModificationEnvironment, parentLoc: u64, ownerClassLoc: u64, pool: ArenaStringPool, maxDepth: i32): void {
  if (locIsNull(parentLoc) || maxDepth <= 0) return;
  let ch = locFirstChild(parentLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.EXTENDS_CLAUSE) {
      let extMod = findClassModificationLoc(ch);
      if (!locIsNull(extMod)) {
        let prevClass = self.currentClassLoc;
        self.currentClassLoc = ownerClassLoc;
        populateEnvFromClassModLoc(changetype<usize>(env) as u32, extMod, pool, self.exprVisitor, true);
        self.currentClassLoc = prevClass;
      }
      let baseNameNode = locFindChild(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindChild(ch, SyntaxType.NAME);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
      if (!locIsNull(baseNameNode)) {
        let baseNameId = locIntern(pool, baseNameNode);
        let baseClassLoc = self.findClassLoc(ownerClassLoc, baseNameId, pool);
        if (locIsNull(baseClassLoc)) baseClassLoc = self.findClassLoc(parentLoc, baseNameId, pool);
        if (locIsNull(baseClassLoc)) {
          baseClassLoc = self.findClassLoc(self.rootProgramLoc, baseNameId, pool);
        }
        if (!locIsNull(baseClassLoc)) {
          self.populateEnvFromRecordExtendsDefaults(env, baseClassLoc, pool, maxDepth - 1);
        }
      }
    } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION) {
      self.populateEnvFromRecordExtendsDefaultsRecursive(env, ch, ownerClassLoc, pool, maxDepth);
    }
    ch = locNextSibling(ch);
  }
}

export function kr_collectRecordInputFields(self: ModelicaFlattener, classLoc: u64, outNames: ChunkedUint32Array, pool: ArenaStringPool): u32 {
  let resolved = self.resolveRecordClassLoc(classLoc, pool);
  let compLoc = findCompositionLoc(resolved);
  if (locIsNull(compLoc)) return 0;
  let startLen = outNames.length;
  self.collectRecordElements(compLoc, outNames, pool, false, 30);
  return outNames.length - startLen;
}

export function kr_countPositionalCallArgs(self: ModelicaFlattener, nodeLoc: u64): u32 {
  if (locIsNull(nodeLoc)) return 0;
  let count: u32 = 0;
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    if (locLen(ch) > 0) {
      let t = locType(ch);
      if (t == SyntaxType.NAMED_ARGUMENT || t == SyntaxType.NAMED_ARGUMENTS) {
        // Skip named arguments
      } else if (t == SyntaxType.EXPRESSION) {
        count++;
      } else if (t == SyntaxType.FUNCTION_ARGUMENT) {
        if (locIsNull(locFindChild(ch, SyntaxType.NAMED_ARGUMENT))) {
          count++;
        }
      } else if (
        t == SyntaxType.FUNCTION_CALL_ARGS ||
        t == SyntaxType.FUNCTION_ARGUMENTS ||
        t == SyntaxType.FUNCTION_ARGUMENTS_NON_FIRST ||
        (locChildCount(ch) > 0 && !locMatches(ch, "(") && !locMatches(ch, ")") && !locMatches(ch, ","))
      ) {
        count += self.countPositionalCallArgs(ch);
      }
    }
    ch = locNextSibling(ch);
  }
  return count;
}

export function kr_populateEnvNamedArgs(self: ModelicaFlattener, env: ModificationEnvironment, nodeLoc: u64, pool: ArenaStringPool): void {
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.NAMED_ARGUMENT) {
      let idLoc = locFirstNonEmptyChild(ch);
      let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
      if (!locIsNull(innerId)) idLoc = innerId;
      let argNameId = locIntern(pool, idLoc);
      let exprLoc = locFindChild(ch, SyntaxType.EXPRESSION);
      if (locIsNull(exprLoc)) exprLoc = locFindDescendant(ch, SyntaxType.EXPRESSION);
      if (!locIsNull(exprLoc)) {
        let eid = self.exprVisitor.visitLoc(exprLoc);
        if (eid != 0xffffffff && argNameId != 0) {
          env.bind(argNameId, eid, false, false);
        }
      }
    } else if (t != SyntaxType.EXPRESSION && locChildCount(ch) > 0) {
      self.populateEnvNamedArgs(env, ch, pool);
    }
    ch = locNextSibling(ch);
  }
}

export function kr_populateEnvFromFunctionReturnRecord(self: ModelicaFlattener, env: ModificationEnvironment, fnClassLoc: u64, recClassLoc: u64, valExprId: u32, fieldsStart: u32, fieldCount: u32, pool: ArenaStringPool): boolean {
  if (self.dae.getExprRight(valExprId) > 0) return false;
  let outDecl = findFunctionOutputCompDecl(fnClassLoc, pool);
  if (locIsNull(outDecl)) return false;

  let idLoc = locFindDescendant(outDecl, SyntaxType.IDENTIFIER);
  if (locIsNull(idLoc)) idLoc = locFindDescendant(outDecl, SyntaxType.TOKEN_IDENTIFIER_ALT);
  let outVarNameId = !locIsNull(idLoc) ? locIntern(pool, idLoc) : 0;

  let effectiveDecl = outDecl;

  let prevClassLoc = self.currentClassLoc;
  self.currentClassLoc = fnClassLoc;

  let algSec = locFindDescendant(fnClassLoc, SyntaxType.ALGORITHM_SECTION);
  if (!locIsNull(algSec) && outVarNameId != 0) {
    let start = self.stmtItems.length;
    self.collectStmtItems(algSec);
    let end = self.stmtItems.length;
    for (let i = start; i < end; i += 2) {
      let it = self.stmtItemAt(i);
      let asgLoc: u64 = 0;
      if (locType(it) == SyntaxType.ASSIGNMENT_STATEMENT) {
        asgLoc = it;
      } else {
        asgLoc = locFindDescendant(it, SyntaxType.ASSIGNMENT_STATEMENT);
      }
      if (!locIsNull(asgLoc)) {
        let asgStart = self.stmtItems.length;
        self.collectStmtItems(asgLoc);
        let asgEnd = self.stmtItems.length;
        let targetLoc: u64 = 0;
        let valueLoc: u64 = 0;
        let seenAssign = false;
        for (let j = asgStart; j < asgEnd; j += 2) {
          let item = self.stmtItemAt(j);
          let tt = locType(item);
          if (locMatches(item, ":=")) seenAssign = true;
          else if (!seenAssign && tt == SyntaxType.COMPONENT_REFERENCE) targetLoc = item;
          else if (seenAssign && valueLoc == 0) valueLoc = item;
        }
        self.stmtItems.length = asgStart;

        if (targetLoc != 0 && valueLoc != 0) {
          let tBaseLoc = locFindDescendant(targetLoc, SyntaxType.IDENTIFIER);
          if (locIsNull(tBaseLoc)) tBaseLoc = locFindDescendant(targetLoc, SyntaxType.TOKEN_IDENTIFIER_ALT);
          let tBaseNameId = !locIsNull(tBaseLoc) ? locIntern(pool, tBaseLoc) : 0;
          if (tBaseNameId == outVarNameId) {
            let matchedLocalDecl = false;
            let vFirstCh = locFirstNonEmptyChild(valueLoc);
            let vt = locType(valueLoc);
            if (vt == SyntaxType.COMPONENT_REFERENCE || (!locIsNull(vFirstCh) && locType(vFirstCh) == SyntaxType.COMPONENT_REFERENCE)) {
              let vIdLoc = locFindDescendant(valueLoc, SyntaxType.IDENTIFIER);
              if (locIsNull(vIdLoc)) vIdLoc = locFindDescendant(valueLoc, SyntaxType.TOKEN_IDENTIFIER_ALT);
              let vNameId = !locIsNull(vIdLoc) ? locIntern(pool, vIdLoc) : 0;
              if (vNameId != 0) {
                let rhsDecl = findComponentDeclInClass(fnClassLoc, vNameId, pool);
                if (!locIsNull(rhsDecl)) {
                  effectiveDecl = rhsDecl;
                  matchedLocalDecl = true;
                }
              }
            }
            if (!matchedLocalDecl) {
              let prevDeferRet = self.allowDeferredComprehension;
              self.allowDeferredComprehension = false;
              let rhsExprId = self.exprVisitor.visitLoc(valueLoc);
              self.allowDeferredComprehension = prevDeferRet;
              if (rhsExprId != 0xffffffff) {
                self.populateEnvFromRecordBinding(env, recClassLoc, rhsExprId, outDecl, valueLoc, pool);
              }
            }
          }
        }
      }
    }
    self.stmtItems.length = start;
  }

  let modLoc = locFindDescendant(effectiveDecl, SyntaxType.MODIFICATION);
  if (!locIsNull(modLoc)) {
    let classModLoc = findClassModificationLoc(modLoc);
    if (!locIsNull(classModLoc)) {
      populateEnvFromClassModLoc(changetype<usize>(env) as u32, classModLoc, pool, self.exprVisitor);
    }
    let bExprLoc = findBindingExpressionLoc(modLoc);
    if (!locIsNull(bExprLoc)) {
      let bExprId = self.exprVisitor.visitLoc(bExprLoc);
      if (bExprId != 0xffffffff) {
        self.populateEnvFromRecordBinding(env, recClassLoc, bExprId, effectiveDecl, modLoc, pool);
      }
    }
  }

  for (let i: u32 = 0; i < fieldCount; i++) {
    let fieldNameId = self.tempBuffer.get(fieldsStart + i);
    if (env.lookup(fieldNameId) == 0xffffffff && !locIsNull(recClassLoc)) {
      let fieldDecl = self.findComponentDeclInClassOrExtends(recClassLoc, fieldNameId, pool);
      if (!locIsNull(fieldDecl)) {
        let fModLoc = locFindDescendant(fieldDecl, SyntaxType.MODIFICATION);
        let fBinding = findBindingExpressionLoc(fModLoc);
        if (!locIsNull(fBinding)) {
          let declClassLoc = findEnclosingClassDefinitionLoc(self.rootProgramLoc, fieldDecl);
          if (!locIsNull(declClassLoc)) self.currentClassLoc = declClassLoc;
          let defExprId = self.exprVisitor.visitLoc(fBinding);
          self.currentClassLoc = fnClassLoc;
          if (defExprId != 0xffffffff) {
            let typeSpecLoc = locFindDescendant(fieldDecl, SyntaxType.TYPE_SPECIFIER);
            if (!locIsNull(typeSpecLoc) && locMatches(typeSpecLoc, "Real") && !self.exprVisitor.isRealExpr(defExprId)) {
              defExprId = self.exprVisitor.castToReal(defExprId);
            }
            env.bind(fieldNameId, defExprId, false, false);
          }
        }
      }
    }
  }

  let anyBound = false;
  for (let i: u32 = 0; i < fieldCount; i++) {
    if (env.lookup(self.tempBuffer.get(fieldsStart + i)) != 0xffffffff) {
      anyBound = true;
      break;
    }
  }
  self.currentClassLoc = prevClassLoc;
  return anyBound;
}

export function kr_populateEnvFromRecordBinding(self: ModelicaFlattener, env: ModificationEnvironment, recClassLoc: u64, valExprId: u32, declLoc: u64, modLoc: u64, pool: ArenaStringPool, depth: i32 = 0): boolean {
  if (valExprId == 0xffffffff || depth > 8) return false;
  let fieldsStart = self.tempBuffer.length;
  let fieldCount = self.collectRecordInputFields(recClassLoc, self.tempBuffer, pool);

  let k = self.dae.getExprKind(valExprId);
  if (k == ExprKind.Call) {
    let fnNameId = self.dae.getExprData1(valExprId);
    let fnClassLoc = self.findClassLoc(self.currentClassLoc, fnNameId, pool);
    if (locIsNull(fnClassLoc)) {
      fnClassLoc = self.findClassLoc(self.rootProgramLoc, fnNameId, pool);
    }
    let resolvedRec = self.resolveRecordClassLoc(recClassLoc, pool);
    let resolvedFn = self.resolveRecordClassLoc(fnClassLoc, pool);
    let isRecCtor = (
      resolvedFn == resolvedRec ||
      self.isClassDerivedFrom(resolvedFn, resolvedRec, pool) ||
      (!locIsNull(resolvedFn) && isRecordClassLoc(resolvedFn)) ||
      (!locIsNull(fnClassLoc) && isRecordClassLoc(fnClassLoc)) ||
      (locIsNull(fnClassLoc) && !locIsNull(resolvedRec) && getPathLastPart(pool, fnNameId) == getClassNameIdLoc(pool, resolvedRec))
    );
    if (isRecCtor) {
      if (!locIsNull(fnClassLoc)) {
        self.populateEnvFromRecordExtendsDefaults(env, fnClassLoc, pool);
      }
      let callArgsLoc = self.getCallArgsLoc(valExprId);
      if (locIsNull(callArgsLoc) && depth == 0) {
        let bExprLoc = findBindingExpressionLoc(modLoc);
        if (!locIsNull(bExprLoc) && !locStartsWith(bExprLoc, "{")) {
          let fcLoc = locType(bExprLoc) == SyntaxType.FUNCTION_CALL ? bExprLoc : locFindDescendant(bExprLoc, SyntaxType.FUNCTION_CALL);
          if (!locIsNull(fcLoc)) {
            let fnRefLoc = locFirstNonEmptyChild(fcLoc);
            let refId = !locIsNull(fnRefLoc) ? locIntern(pool, fnRefLoc) : 0;
            if (refId != 0 && getPathLastPart(pool, refId) == getPathLastPart(pool, fnNameId)) {
              callArgsLoc = locFindDescendant(fcLoc, SyntaxType.FUNCTION_CALL_ARGS);
            }
          }
        }
      }
      let argCount = self.dae.getExprRight(valExprId);
      let posArgCount = !locIsNull(callArgsLoc) ? self.countPositionalCallArgs(callArgsLoc) : argCount;
      if (posArgCount > argCount) posArgCount = argCount;

      let ctorFieldsStart = self.tempBuffer.length;
      let ctorFieldCount = !locIsNull(fnClassLoc)
        ? self.collectRecordInputFields(fnClassLoc, self.tempBuffer, pool)
        : 0;
      let useFieldsStart = ctorFieldCount > 0 ? ctorFieldsStart : fieldsStart;
      let useFieldCount = ctorFieldCount > 0 ? ctorFieldCount : fieldCount;
      let maxArgs = posArgCount < useFieldCount ? posArgCount : useFieldCount;
      for (let i: u32 = 0; i < maxArgs; i++) {
        let argExprId = self.dae.getCallArgExprId(valExprId, i);
        let fieldNameId = self.tempBuffer.get(useFieldsStart + i);
        env.bind(fieldNameId, argExprId, false, false);
      }
      self.tempBuffer.length = ctorFieldsStart;
      if (!locIsNull(callArgsLoc)) {
        self.populateEnvNamedArgs(env, callArgsLoc, pool);
      }

      let prevClassLoc = self.currentClassLoc;
      self.scopeStack.push(0, changetype<usize>(env) as u32);

      for (let i: u32 = 0; i < fieldCount; i++) {
        let fieldNameId = self.tempBuffer.get(fieldsStart + i);
        if (env.lookup(fieldNameId) == 0xffffffff) {
          let fieldDecl: u64 = 0;
          if (!locIsNull(fnClassLoc)) fieldDecl = self.findComponentDeclInClassOrExtends(fnClassLoc, fieldNameId, pool);
          if (locIsNull(fieldDecl) && !locIsNull(recClassLoc)) fieldDecl = self.findComponentDeclInClassOrExtends(recClassLoc, fieldNameId, pool);
          if (!locIsNull(fieldDecl)) {
            let fModLoc = locFindDescendant(fieldDecl, SyntaxType.MODIFICATION);
            let fBinding = findBindingExpressionLoc(fModLoc);
            if (!locIsNull(fBinding)) {
              let declClassLoc = findEnclosingClassDefinitionLoc(self.rootProgramLoc, fieldDecl);
              if (!locIsNull(declClassLoc)) self.currentClassLoc = declClassLoc;
              let defExprId = self.exprVisitor.visitLoc(fBinding);
              if (defExprId != 0xffffffff) {
                let typeSpecLoc = locFindDescendant(fieldDecl, SyntaxType.TYPE_SPECIFIER);
                if (!locIsNull(typeSpecLoc) && locMatches(typeSpecLoc, "Real") && !self.exprVisitor.isRealExpr(defExprId)) {
                  defExprId = self.exprVisitor.castToReal(defExprId);
                }
                env.bind(fieldNameId, defExprId, false, false);
              }
              self.currentClassLoc = !locIsNull(fnClassLoc) ? fnClassLoc : recClassLoc;
            }
          }
        }
      }

      self.scopeStack.pop();
      self.currentClassLoc = prevClassLoc;
      self.tempBuffer.length = fieldsStart;
      return true;
    } else if (!locIsNull(fnClassLoc)) {
      let res = self.populateEnvFromFunctionReturnRecord(env, fnClassLoc, recClassLoc, valExprId, fieldsStart, fieldCount, pool);
      self.tempBuffer.length = fieldsStart;
      return res;
    }
    self.tempBuffer.length = fieldsStart;
    return false;
  } else if (k == ExprKind.Name) {
    let srcRecordNameId = self.dae.getExprData1(valExprId);
    let baseSrcNameId = stripTrailingSubscriptsId(pool, srcRecordNameId);
    let srcCompDecl: u64 = 0;
    let isSrcLocalVar = false;
    if (pool.hasDot(baseSrcNameId)) {
      let pkgId = pool.getParentPrefix(baseSrcNameId);
      let compId = getPathLastPart(pool, baseSrcNameId);
      let pkgLoc = self.findClassLoc(self.currentClassLoc, pkgId, pool);
      if (locIsNull(pkgLoc)) pkgLoc = self.findClassLoc(self.rootProgramLoc, pkgId, pool);
      if (!locIsNull(pkgLoc)) {
        srcCompDecl = findComponentDeclInClass(pkgLoc, compId, pool);
      }
    } else {
      srcCompDecl = self.findComponentDeclInClassOrExtends(self.currentClassLoc, baseSrcNameId, pool);
      if (!locIsNull(srcCompDecl)) {
        isSrcLocalVar = true;
      } else {
        srcCompDecl = findComponentDeclInClass(self.rootProgramLoc, baseSrcNameId, pool);
      }
    }

    let srcEnvPtr: u32 = 0;
    if (!isSrcLocalVar && !locIsNull(srcCompDecl)) {
      let srcModLoc = locFindDescendant(srcCompDecl, SyntaxType.MODIFICATION);
      if (!locIsNull(srcModLoc)) {
        let srcClassMod = findClassModificationLoc(srcModLoc);
        if (!locIsNull(srcClassMod)) {
          srcEnvPtr = ModificationEnvironment.create(0);
          populateEnvFromClassModLoc(srcEnvPtr, srcClassMod, pool, self.exprVisitor);
        } else {
          let bExprLoc = findBindingExpressionLoc(srcModLoc);
          if (!locIsNull(bExprLoc)) {
            let bExprId = self.exprVisitor.visitLoc(bExprLoc);
            if (bExprId != 0xffffffff) {
              srcEnvPtr = ModificationEnvironment.create(0);
              self.populateEnvFromRecordBinding(changetype<ModificationEnvironment>(srcEnvPtr), recClassLoc, bExprId, declLoc, modLoc, pool, depth + 1);
            }
          }
        }
      }
    }

    let subIdx: i32 = -1;
    if (srcRecordNameId != baseSrcNameId) {
      subIdx = extractTrailingSubscript1D(pool, srcRecordNameId);
    }

    for (let i: u32 = 0; i < fieldCount; i++) {
      let fieldNameId = self.tempBuffer.get(fieldsStart + i);
      let bound = false;
      if (srcEnvPtr != 0) {
        let modVal = changetype<ModificationEnvironment>(srcEnvPtr).lookup(fieldNameId);
        if (modVal == 0xffffffff) {
          modVal = changetype<ModificationEnvironment>(srcEnvPtr).lookupPath(pool, fieldNameId);
        }
        if (modVal != 0xffffffff) {
          if (subIdx > 0 && self.dae.getExprKind(modVal) == ExprKind.ArrayCtor) {
            let ctorCount = getArrayCtorCount(self.dae, modVal);
            if (subIdx <= (ctorCount as i32)) {
              modVal = getArrayCtorElement(self.dae, modVal, (subIdx - 1) as u32);
            }
          }
          env.bind(fieldNameId, modVal, false, false);
          bound = true;
        } else {
          // Field not explicitly overridden in package constant record; look up default in recClassLoc
          let fieldDecl = self.findComponentDeclInClassOrExtends(recClassLoc, fieldNameId, pool);
          if (!locIsNull(fieldDecl)) {
            let fModLoc = locFindDescendant(fieldDecl, SyntaxType.MODIFICATION);
            let fBinding = findBindingExpressionLoc(fModLoc);
            if (!locIsNull(fBinding)) {
              let declClassLoc = findEnclosingClassDefinitionLoc(self.rootProgramLoc, fieldDecl);
              let prevClassLoc = self.currentClassLoc;
              if (!locIsNull(declClassLoc)) self.currentClassLoc = declClassLoc;
              let defExprId = self.exprVisitor.visitLoc(fBinding);
              self.currentClassLoc = prevClassLoc;
              if (defExprId != 0xffffffff) {
                let typeSpecLoc = locFindDescendant(fieldDecl, SyntaxType.TYPE_SPECIFIER);
                if (!locIsNull(typeSpecLoc) && locMatches(typeSpecLoc, "Real") && !self.exprVisitor.isRealExpr(defExprId)) {
                  defExprId = self.exprVisitor.castToReal(defExprId);
                }
                env.bind(fieldNameId, defExprId, false, false);
                bound = true;
              }
            }
          }
        }
      }
      if (!bound && env.lookup(fieldNameId) != 0xffffffff) {
        bound = true;
      }
      if (!bound) {
        let srcFieldId = pool.concatIds(srcRecordNameId, fieldNameId);
        let srcExprId = self.dae.addExpression(ExprKind.Name, srcFieldId);
        env.bind(fieldNameId, srcExprId, false, false);
        bound = true;
      }
    }
    self.tempBuffer.length = fieldsStart;
    return true;
  } else if (k == ExprKind.IfElse) {
    let condId = self.dae.getExprData1(valExprId);
    let thenId = self.dae.getExprLeft(valExprId);
    let elseId = self.dae.getExprRight(valExprId);
    let condVal = self.evalCondExpr(condId, 0, false);
    if (condVal == 1) {
      self.tempBuffer.length = fieldsStart;
      return self.populateEnvFromRecordBinding(env, recClassLoc, thenId, declLoc, modLoc, pool, depth + 1);
    } else if (condVal == 0) {
      self.tempBuffer.length = fieldsStart;
      return self.populateEnvFromRecordBinding(env, recClassLoc, elseId, declLoc, modLoc, pool, depth + 1);
    }
    let wm = ModificationEnvironment.getWatermark();
    let tEnvPtr = ModificationEnvironment.create(0);
    let eEnvPtr = ModificationEnvironment.create(0);
    let tEnv = changetype<ModificationEnvironment>(tEnvPtr);
    let eEnv = changetype<ModificationEnvironment>(eEnvPtr);
    let okT = self.populateEnvFromRecordBinding(tEnv, recClassLoc, thenId, declLoc, modLoc, pool, depth + 1);
    let okE = self.populateEnvFromRecordBinding(eEnv, recClassLoc, elseId, declLoc, modLoc, pool, depth + 1);
    let boundAny = false;
    if (okT && okE) {
      for (let i: u32 = 0; i < fieldCount; i++) {
        let fId = self.tempBuffer.get(fieldsStart + i);
        let tv = tEnv.lookup(fId);
        let ev = eEnv.lookup(fId);
        if (tv != 0xffffffff && ev != 0xffffffff) {
          let combined = tv == ev ? tv : self.dae.addExpression(ExprKind.IfElse, condId, tv, ev);
          env.bind(fId, combined, false, false);
          boundAny = true;
        }
      }
    }
    ModificationEnvironment.restoreWatermark(wm);
    self.tempBuffer.length = fieldsStart;
    return boundAny;
  }
  self.tempBuffer.length = fieldsStart;
  return false;
}

export function kr_bindFunctionInputIfAny(self: ModelicaFlattener, clauseLoc: u64, inIdx: u32, argCount: u32, callExprId: u32, fnEnv: ModificationEnvironment, pool: ArenaStringPool): u32 {
  let isInput = false;
  let tpLoc = locFindDescendant(clauseLoc, SyntaxType.TYPE_PREFIX);
  if (!locIsNull(tpLoc)) {
    if (locMatches(tpLoc, "input")) {
      isInput = true;
    } else {
      let tpChild = locFirstChild(tpLoc);
      while (!locIsNull(tpChild)) {
        let t = locType(tpChild);
        if (t == SyntaxType.TOKEN_INPUT || locMatches(tpChild, "input")) {
          isInput = true;
          break;
        }
        tpChild = locNextSibling(tpChild);
      }
    }
  }
  if (!isInput && (locStartsWith(clauseLoc, "input") || locMatches(clauseLoc, "input") || !locIsNull(locFindDescendant(clauseLoc, SyntaxType.TOKEN_INPUT)))) {
    isInput = true;
  }
  if (!isInput) return inIdx;
  let listLoc = locFindDescendant(clauseLoc, SyntaxType.COMPONENT_LIST);
  let target = !locIsNull(listLoc) ? locFirstChild(listLoc) : locFindDescendant(clauseLoc, SyntaxType.COMPONENT_DECLARATION);
  while (!locIsNull(target)) {
    let tt = locType(target);
    if (tt == SyntaxType.COMPONENT_DECLARATION || tt == SyntaxType.COMPONENT_DECLARATION1) {
      let idLoc = locFindDescendant(target, SyntaxType.IDENTIFIER);
      if (locIsNull(idLoc)) idLoc = locFindDescendant(target, SyntaxType.TOKEN_IDENTIFIER_ALT);
      let inIdentId = !locIsNull(idLoc) ? locIntern(pool, idLoc) : 0;
      if (inIdentId != 0 && inIdx < argCount) {
        let argExprId = self.dae.getCallArgExprId(callExprId, inIdx);
        if (argExprId != 0xffffffff) {
          if (self.dae.getExprKind(argExprId) != ExprKind.IntLiteral) {
            let constVal = self.evalConstIntArg(argExprId);
            if (constVal >= 0) {
              argExprId = self.dae.addIntLiteral(constVal);
            }
          }
          fnEnv.bind(inIdentId, argExprId, false, false);
        }
        inIdx++;
      }
    }
    target = locNextSibling(target);
  }
  return inIdx;
}

export function kr_bindFunctionInputs(self: ModelicaFlattener, loc: u64, inIdx: u32, argCount: u32, callExprId: u32, fnEnv: ModificationEnvironment, pool: ArenaStringPool, maxDepth: i32 = 120): u32 {
  if (locIsNull(loc) || maxDepth <= 0 || inIdx >= argCount) return inIdx;
  let ch = locFirstChild(loc);
  while (!locIsNull(ch) && inIdx < argCount) {
    let t = locType(ch);
    if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      inIdx = self.bindFunctionInputIfAny(ch, inIdx, argCount, callExprId, fnEnv, pool);
    } else if (t != SyntaxType.CLASS_DEFINITION) {
      inIdx = self.bindFunctionInputs(ch, inIdx, argCount, callExprId, fnEnv, pool, maxDepth - 1);
    }
    ch = locNextSibling(ch);
  }
  return inIdx;
}

export function kr_isRecordPrefix(self: ModelicaFlattener, prefixId: u32): boolean {
  if (prefixId == 0) return false;
  let pool = self.dae.getStringPool();
  let vCount = self.dae.varCount;
  for (let i: u32 = 0; i < vCount; i++) {
    let vNameId = self.dae.getVarNameId(i);
    if (pool.hasPrefix(vNameId, prefixId)) {
      return true;
    }
  }
  return false;
}

export function kr_emitRecordExpandedEquation(self: ModelicaFlattener, lNameId: u32, rhs: u32, isInitial: boolean): u32 {
  let pool = self.dae.getStringPool();
  let rKind = self.dae.getExprKind(rhs);
  let count: u32 = 0;

  if (self.isOmcCompatibility && isOmcNewInst() && self.isComplexComponent(lNameId) && rKind != ExprKind.ArrayCtor) {
    let rhsEmit = rhs;
    if (rKind != ExprKind.Call && rKind != ExprKind.Name && self.exprVisitor.inferComplexTypeId(rhs) == 0) {
      let isNumLit = rKind == ExprKind.RealLiteral || rKind == ExprKind.IntLiteral;
      rhsEmit = self.exprVisitor.isRealExpr(rhs) ? rhs : self.exprVisitor.castToReal(rhs);
      let zeroLit = self.dae.addRealLiteral(0.0);
      let fromRealId = isNumLit
        ? internStaticString(pool, "Complex")
        : internStaticString(pool, "Complex.'constructor'.fromReal");
      rhsEmit = self.dae.addExpression(ExprKind.Call, fromRealId, rhsEmit, 2);
      self.dae.addExpression(ExprKind.Tuple, 0, zeroLit, 0);
    }
    let eqIdx = self.dae.addEquation(
      isInitial ? EqKind.InitialSimple : EqKind.Simple,
      self.dae.addExpression(ExprKind.Name, lNameId),
      rhsEmit,
      isInitial ? (FLAG_EQ_INITIAL as u32) : 0
    );
    self.recordEqDesc(eqIdx);
    return 1;
  }

  if (rKind == ExprKind.Name) {
    let rNameId = self.dae.getExprData1(rhs);
    if (self.dae.lookupVariableByName(rNameId) == -1) {
      rNameId = self.resolveOuterToInner(pool, rNameId);
    }
    let vCount = self.dae.varCount;
    for (let v: u32 = 0; v < vCount; v++) {
      let vNameId = self.dae.getVarNameId(v);
      if (pool.hasPrefix(vNameId, lNameId)) {
        let suffId = pool.getSuffixAfterPrefix(vNameId, lNameId);
        let targetRNameId = pool.concatIds(rNameId, suffId);
        let lFieldExpr = self.dae.addExpression(ExprKind.Name, vNameId);
        let rFieldExpr = self.dae.addExpression(ExprKind.Name, targetRNameId);
        count += self.emitExpandedEquation(lFieldExpr, rFieldExpr, isInitial);
      }
    }
    return count;
  }

  if (rKind == ExprKind.Call) {
    let callFnNameId = self.dae.getExprData1(rhs);
    let recClassLoc = self.findClassLoc(self.currentClassLoc, callFnNameId, pool);
    if (locIsNull(recClassLoc)) {
      recClassLoc = self.findClassLoc(self.rootProgramLoc, callFnNameId, pool);
    }
    let complexNameId = internStaticString(pool, "Complex");
    let isComplexCtor =
      poolMatchesSimple(pool, callFnNameId, "Complex") ||
      (!locIsNull(recClassLoc) && isOperatorRecordClassLoc(recClassLoc) && getClassNameIdLoc(pool, recClassLoc) == complexNameId);
    if (self.isOmcCompatibility && isOmcNewInst() && isComplexCtor) {
      let callArgCount = self.dae.getExprRight(rhs);
      let rhsEmit = rhs;
      if (callArgCount >= 1) {
        let a0 = self.dae.getCallArgExprId(rhs, 0);
        let a1 = callArgCount >= 2 ? self.dae.getCallArgExprId(rhs, 1) : self.dae.addRealLiteral(0.0);
        let k0 = self.dae.getExprKind(a0);
        let k1 = self.dae.getExprKind(a1);
        let isLitPair =
          (k0 == ExprKind.IntLiteral || k0 == ExprKind.RealLiteral) &&
          (k1 == ExprKind.IntLiteral || k1 == ExprKind.RealLiteral);
        if (!isLitPair || callArgCount == 1) {
          let ctorFnId = internStaticString(pool, "Complex.'constructor'.fromReal");
          let r0 = self.exprVisitor.isRealExpr(a0) ? a0 : self.exprVisitor.castToReal(a0);
          let r1 = self.exprVisitor.isRealExpr(a1) ? a1 : self.exprVisitor.castToReal(a1);
          rhsEmit = self.dae.addExpression(ExprKind.Call, ctorFnId, r0, 2);
          self.dae.addExpression(ExprKind.Tuple, 0, r1, 0);
        }
      }
      self.dae.addEquation(
        isInitial ? EqKind.InitialSimple : EqKind.Simple,
        self.dae.addExpression(ExprKind.Name, lNameId),
        rhsEmit,
        isInitial ? (FLAG_EQ_INITIAL as u32) : 0
      );
      return 1;
    }
    if (!locIsNull(recClassLoc) && isRecordClassLoc(recClassLoc)) {
      let fieldsStart = self.tempBuffer.length;
      let fieldCount = self.collectRecordInputFields(recClassLoc, self.tempBuffer, pool);

      let tempEnvPtr = ModificationEnvironment.create(0);
      let tempEnvObj = changetype<ModificationEnvironment>(tempEnvPtr);
      let callArgsLoc: u64 = 0;
      if (!locIsNull(self.curEqLoc)) {
        let rhsLoc = locFindChild(self.curEqLoc, SyntaxType.EXPRESSION);
        if (!locIsNull(rhsLoc)) callArgsLoc = locFindDescendant(rhsLoc, SyntaxType.FUNCTION_CALL_ARGS);
      }
      if (!locIsNull(callArgsLoc)) {
        self.populateEnvNamedArgs(tempEnvObj, callArgsLoc, pool);
      }

      let callArgCount = self.dae.getExprRight(rhs);
      for (let i: u32 = 0; i < fieldCount; i++) {
        let fieldNameId = self.tempBuffer.get(fieldsStart + i);
        let lVarNameId = pool.concatIds(lNameId, fieldNameId);
        let argExprId = tempEnvObj.lookup(fieldNameId);
        if (argExprId == 0xffffffff && i < callArgCount) {
          argExprId = self.dae.getCallArgExprId(rhs, i);
        }
        if (argExprId != 0xffffffff) {
          let lFieldExpr = self.dae.addExpression(ExprKind.Name, lVarNameId);
          count += self.emitExpandedEquation(lFieldExpr, argExprId, isInitial);
        }
      }
      self.tempBuffer.length = fieldsStart;
      return count;
    }
    self.dae.addEquation(
      isInitial ? EqKind.InitialSimple : EqKind.Simple,
      self.dae.addExpression(ExprKind.Name, lNameId),
      rhs,
      isInitial ? (FLAG_EQ_INITIAL as u32) : 0
    );
    return 1;
  }

  if (rKind == ExprKind.ArrayCtor) {
    let ctorCount = getArrayCtorCount(self.dae, rhs);
    for (let i: u32 = 1; i <= ctorCount; i++) {
      let elemPrefix = concatArrayIndex1D(pool, lNameId, i);
      let elemRhs = getArrayCtorElement(self.dae, rhs, i - 1);
      count += self.emitRecordExpandedEquation(elemPrefix, elemRhs, isInitial);
    }
    return count;
  }

  return 0;
}
