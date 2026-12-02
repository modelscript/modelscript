// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  VarType,
  Variability,
  Causality,
  EqKind,
  ExprKind,
  VarAttrKind,
  FLAG_VAR_FLOW,
  FLAG_VAR_STREAM,
  EXPR_STRIDE,
  EXPR_DATA1,
  VarAccessor,
  ExprAccessor,
} from "../dae";
import { UnmanagedSet64 } from "../hashmap";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import {
  FLAG_MOD_FINAL,
  FLAG_MOD_EACH,
  FLAG_MOD_REDECLARE,
  FLAG_MOD_REPLACEABLE,
  FLAG_VAR_PROTECTED,
  FLAG_VAR_FINAL,
  FLAG_VAR_EVALUATE,
  WasmBailReason,
  EXPR_BREAK_SENTINEL,
  EXPR_BREAK_COMPONENT_SENTINEL,
} from "./constants";
import {
  getLastParsedDim3,
  getLastParsedDim4,
  getLastParsedNDims,
  getHasExplicitZeroDim,
  isOmcNewInst,
  isUseLocalDirection,
} from "./state";
import {
  internStaticString,
  poolMatchesSimple,
  concatArrayIndex1D,
  concatArrayIndex2D,
  concatArrayIndex3D,
  getPathLastPart,
} from "./strings";
import {
  locMakeRoot,
  locIsNull,
  locLen,
  locType,
  locFirstChild,
  locNextSibling,
  locFirstNonEmptyChild,
  locFindChild,
  locFindDescendant,
  locFindLastDescendant,
  locFindMatchingDescendant,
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
  getArrayCtorElement,
  getArrayCtorCount,
  sliceAttrExpr1D,
  sliceAttrExpr2D,
  sliceAttrExpr3D,
  addArrayCtorFromChunked,
} from "./arrays";
import {
  findCompositionLoc,
  getClassNameIdLoc,
  isConnectorClassLoc,
  isRecordClassLoc,
  isTypeClassLoc,
  isExpandableConnectorClassLoc,
  findDirectNestedClassByName,
  getExprDimensions,
} from "./cst-lookup";
import { parseArrayDimensionsLoc } from "./dimensions";
import {
  modHasEach,
  hasEvaluateTrueAnnotation,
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
import { ki_instantiateCompositeDeclaration } from "./kernel-instantiate-composite";
export {
  ki_trySliceArrayExpr1D,
  ki_trySliceArrayExpr2D,
  ki_sliceEnvForArrayElem,
  ki_sliceEnvForArrayElem1D,
  ki_sliceEnvForArrayElem2D,
} from "./kernel-array-slice";


export function ki_instantiateComponentClause(self: ModelicaFlattener, clauseLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isSectionProtected: boolean = false, isFinal: boolean = false, isInner: boolean = false, isOuter: boolean = false): u32 {
  let typePrefixLoc = locFindDescendant(clauseLoc, SyntaxType.TYPE_PREFIX);
  let typeSpecLoc = locFindDescendant(clauseLoc, SyntaxType.TYPE_SPECIFIER);
  let clauseSubscriptsLoc = self.findClauseSubscripts(clauseLoc);

  let prevSubtypeStartId = self.curSubtypeStartId;
  let prevSubtypeFixedId = self.curSubtypeFixedId;
  let prevSubtypeMinId = self.curSubtypeMinId;
  let prevSubtypeMaxId = self.curSubtypeMaxId;
  let prevSubtypeNominalId = self.curSubtypeNominalId;
  let prevSubtypeDisplayUnitId = self.curSubtypeDisplayUnitId;
  let prevSubtypeQuantityId = self.curSubtypeQuantityId;
  let prevSubtypeUnitId = self.curSubtypeUnitId;

  self.curSubtypeStartId = 0xffffffff;
  self.curSubtypeFixedId = 0xffffffff;
  self.curSubtypeMinId = 0xffffffff;
  self.curSubtypeMaxId = 0xffffffff;
  self.curSubtypeNominalId = 0xffffffff;
  self.curSubtypeDisplayUnitId = 0xffffffff;
  self.curSubtypeQuantityId = 0xffffffff;
  self.curSubtypeUnitId = 0xffffffff;

  self.clauseVarType = VarType.Real;
  self.clauseVariability = Variability.Continuous;
  self.clauseCausality = Causality.Local;
  self.clauseVarFlags = self.parentFlowFlags;
  self.clauseTypeNameId = 0;
  self.clauseComplexCanonTypeId = 0;
  self.clauseIsPrimitive = false;
  self.clauseAliasDim1 = 0;
  self.clauseAliasDim2 = 0;
  self.clauseAliasDim3 = 0;

  if (isSectionProtected) {
    self.clauseVarFlags |= FLAG_VAR_PROTECTED;
    isTopLevelInterface = false;
  }
  if (isFinal) {
    self.clauseVarFlags |= FLAG_VAR_FINAL;
  }

  self.applyClausePrefixNodes(typePrefixLoc, false, false);

  if (!locIsNull(typeSpecLoc)) {
    let idLoc = locFindLastDescendant(typeSpecLoc, SyntaxType.IDENTIFIER);
    if (locIsNull(idLoc)) idLoc = locFindLastDescendant(typeSpecLoc, SyntaxType.TOKEN_IDENTIFIER_ALT);
    if (locIsNull(idLoc)) idLoc = locFindLastDescendant(typeSpecLoc, SyntaxType.NAME);
    if (locIsNull(idLoc)) idLoc = typeSpecLoc;
    self.clauseTypeNameId = locIntern(pool, idLoc);

    let hasDefinedClass = false;
    if (locMatches(idLoc, "TypeReal") || locMatches(idLoc, "TypeInteger") || locMatches(idLoc, "TypeBoolean") || locMatches(idLoc, "TypeString")) {
      hasDefinedClass = !locIsNull(self.findClassLoc(self.currentClassLoc, self.clauseTypeNameId, pool));
    }
    if (!hasDefinedClass && (locMatches(idLoc, "Real") || locMatches(idLoc, "TypeReal"))) {
      self.clauseVarType = VarType.Real;
      self.clauseIsPrimitive = true;
    } else if (!hasDefinedClass && (locMatches(idLoc, "Integer") || locMatches(idLoc, "TypeInteger"))) {
      self.clauseVarType = VarType.Integer;
      self.clauseIsPrimitive = true;
    } else if (!hasDefinedClass && (locMatches(idLoc, "Boolean") || locMatches(idLoc, "TypeBoolean"))) {
      self.clauseVarType = VarType.Boolean;
      self.clauseIsPrimitive = true;
    } else if (!hasDefinedClass && (locMatches(idLoc, "String") || locMatches(idLoc, "TypeString"))) {
      self.clauseVarType = VarType.String;
      self.clauseIsPrimitive = true;
    } else if (locMatches(idLoc, "enumeration") || locMatches(typeSpecLoc, "enumeration") || !locIsNull(locFindDescendant(typeSpecLoc, SyntaxType.ENUM_LIST))) {
      self.clauseVarType = VarType.Enumeration;
      self.clauseIsPrimitive = true;
    } else if (locMatches(idLoc, "Clock") && (locMatches(typeSpecLoc, ".Clock") || locIsNull(self.findClassLoc(self.currentClassLoc, self.clauseTypeNameId, pool)))) {
      self.clauseVarType = VarType.Clock;
      self.clauseIsPrimitive = true;
    } else if (locMatches(idLoc, "StateSelect") || locMatches(idLoc, "AssertionLevel")) {
      self.clauseVarType = VarType.Enumeration;
      self.clauseIsPrimitive = true;
    } else if (locMatches(idLoc, "ExternalObject")) {
      self.clauseVarType = VarType.Integer;
      self.clauseIsPrimitive = true;
    } else {
      self.resolveClauseTypeAlias(typeSpecLoc, idLoc, prefixPathId, pool);
    }
  }

  let clauseDims = parseArrayDimensionsLoc(clauseSubscriptsLoc, self.dae, pool, prefixPathId, self.scopeStackPtr);
  let clauseHasExplicitZero = getHasExplicitZeroDim();
  let clauseNDims = getLastParsedNDims();
  if (clauseDims == 0xffffffffffffffff) {
    self.curSubtypeStartId = prevSubtypeStartId;
    self.curSubtypeFixedId = prevSubtypeFixedId;
    self.curSubtypeMinId = prevSubtypeMinId;
    self.curSubtypeMaxId = prevSubtypeMaxId;
    self.curSubtypeNominalId = prevSubtypeNominalId;
    self.curSubtypeDisplayUnitId = prevSubtypeDisplayUnitId;
    self.curSubtypeQuantityId = prevSubtypeQuantityId;
    self.curSubtypeUnitId = prevSubtypeUnitId;
    self.setErrorAt(WasmBailReason.ClauseDimensions, clauseLoc);
    return 0;
  }
  let clauseDim1 = (clauseDims >> 32) as u32;
  let clauseDim2 = (clauseDims & 0xffffffff) as u32;
  let clauseDim3 = getLastParsedDim3();
  let clauseDim4 = getLastParsedDim4();

  if (clauseDim1 == 0 && self.clauseAliasDim1 > 0) {
    clauseDim1 = self.clauseAliasDim1;
    clauseDim2 = self.clauseAliasDim2;
    clauseDim3 = self.clauseAliasDim3;
  } else if (clauseDim1 > 0 && self.clauseAliasDim1 > 0) {
    if (clauseDim2 == 0) {
      clauseDim2 = self.clauseAliasDim1;
      if (self.clauseAliasDim2 > 0) {
        clauseDim3 = self.clauseAliasDim2;
        if (self.clauseAliasDim3 > 0) clauseDim4 = self.clauseAliasDim3;
      }
    } else if (clauseDim3 == 0) {
      clauseDim3 = self.clauseAliasDim1;
      if (self.clauseAliasDim2 > 0) clauseDim4 = self.clauseAliasDim2;
    } else if (clauseDim4 == 0) {
      clauseDim4 = self.clauseAliasDim1;
    }
  }

  if (self.clauseIsPrimitive) {
    self.applyScopeStackSubtypeOverrides(self.clauseTypeNameId, pool);
  }

  let isPrimitive = self.clauseIsPrimitive;
  let varType = self.clauseVarType;
  let variability = self.clauseVariability;
  let causality = self.clauseCausality;
  let varFlags = self.clauseVarFlags;
  let typeNameId = self.clauseTypeNameId;
  let complexCanonTypeId = self.clauseComplexCanonTypeId;
  let subtypeUnitId = self.curSubtypeUnitId;

  let res = self.instantiateDeclarationsUnder(clauseLoc, isPrimitive, varType, variability, causality, varFlags, typeNameId, clauseDim1, clauseDim2, clauseDim3, prefixPathId, pool, isTopLevelInterface, parentCausality, subtypeUnitId, clauseHasExplicitZero, isInner, isOuter, clauseNDims, clauseDim4, complexCanonTypeId);

  self.curSubtypeStartId = prevSubtypeStartId;
  self.curSubtypeFixedId = prevSubtypeFixedId;
  self.curSubtypeMinId = prevSubtypeMinId;
  self.curSubtypeMaxId = prevSubtypeMaxId;
  self.curSubtypeNominalId = prevSubtypeNominalId;
  self.curSubtypeDisplayUnitId = prevSubtypeDisplayUnitId;
  self.curSubtypeQuantityId = prevSubtypeQuantityId;
  self.curSubtypeUnitId = prevSubtypeUnitId;

  return res;
}

export function ki_instantiateDeclarationsUnder(self: ModelicaFlattener, parentLoc: u64, isPrimitive: boolean, varType: i32, variability: i32, causality: i32, varFlags: i32, typeNameId: u32, clauseDim1: u32, clauseDim2: u32, clauseDim3: u32, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, subtypeUnitId: u32 = 0xffffffff, clauseHasExplicitZero: boolean = false, isInner: boolean = false, isOuter: boolean = false, clauseNDims: u32 = 0, clauseDim4: u32 = 0, complexCanonTypeId: u32 = 0): u32 {
  let ch = locFirstChild(parentLoc);
  let count: u32 = 0;
  while (!locIsNull(ch)) {
    if (self.hasError) return 0;
    let t = locType(ch);
    if (t == SyntaxType.COMPONENT_DECLARATION) {
      let condLoc = locFindChild(ch, SyntaxType.CONDITION_ATTRIBUTE);
      if (locIsNull(condLoc)) condLoc = locFindDescendant(ch, SyntaxType.CONDITION_ATTRIBUTE);
      let declLoc = locFindChild(ch, SyntaxType.DECLARATION);
      if (locIsNull(declLoc)) declLoc = locFindDescendant(ch, SyntaxType.DECLARATION);

      if (!locIsNull(condLoc)) {
        let condVal = self.evalConditionLoc(condLoc);
        if (condVal == 0) {
          if (!locIsNull(declLoc)) {
            let idLoc = locFirstNonEmptyChild(declLoc);
            if (!locIsNull(idLoc)) {
              let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
              if (!locIsNull(innerId)) idLoc = innerId;
              let compNameId = locIntern(pool, idLoc);
              let fullVarNameId = prefixPathId != 0 ? pool.concatIds(prefixPathId, compNameId) : compNameId;
              self.markComponentDisabled(fullVarNameId);
            }
          }
          ch = locNextSibling(ch);
          continue;
        }
      }

      let declDescId: u32 = 0xffffffff;
      let descLoc = locFindChild(ch, SyntaxType.DESCRIPTION);
      if (locIsNull(descLoc)) descLoc = locFindDescendant(ch, SyntaxType.DESCRIPTION);
      if (!locIsNull(descLoc)) {
        let dsLoc = locFindChild(descLoc, SyntaxType.DESCRIPTION_STRING);
        if (locIsNull(dsLoc)) dsLoc = locFindDescendant(descLoc, SyntaxType.DESCRIPTION_STRING);
        if (!locIsNull(dsLoc)) {
          let strLoc = locFindDescendant(dsLoc, SyntaxType.STRING_LITERAL);
          if (!locIsNull(strLoc)) {
            declDescId = self.exprVisitor.visitLoc(strLoc);
          }
        }
      }

      if (!locIsNull(declLoc)) {
        let effFlags = varFlags;
        if (variability == (Variability.Parameter as i32) && isOmcNewInst() && hasEvaluateTrueAnnotation(descLoc, parentLoc)) {
          effFlags |= FLAG_VAR_EVALUATE | FLAG_VAR_FINAL;
        }
        count += self.instantiateDeclaration(declLoc, isPrimitive, varType, variability, causality, effFlags, typeNameId, clauseDim1, clauseDim2, clauseDim3, prefixPathId, pool, isTopLevelInterface, parentCausality, subtypeUnitId, clauseHasExplicitZero, isInner, isOuter, declDescId, clauseNDims, clauseDim4, complexCanonTypeId);
        if (self.hasError) return 0;
      }
    } else if (t == SyntaxType.DECLARATION) {
      let effFlags = varFlags;
      if (variability == (Variability.Parameter as i32) && isOmcNewInst() && hasEvaluateTrueAnnotation(0, parentLoc)) {
        effFlags |= FLAG_VAR_EVALUATE | FLAG_VAR_FINAL;
      }
      count += self.instantiateDeclaration(ch, isPrimitive, varType, variability, causality, effFlags, typeNameId, clauseDim1, clauseDim2, clauseDim3, prefixPathId, pool, isTopLevelInterface, parentCausality, subtypeUnitId, clauseHasExplicitZero, isInner, isOuter, 0xffffffff, clauseNDims, clauseDim4, complexCanonTypeId);
      if (self.hasError) return 0;
    } else if (t != SyntaxType.TYPE_SPECIFIER && t != SyntaxType.TYPE_PREFIX && t != SyntaxType.CONDITION_ATTRIBUTE && t != SyntaxType.DESCRIPTION) {
      count += self.instantiateDeclarationsUnder(ch, isPrimitive, varType, variability, causality, varFlags, typeNameId, clauseDim1, clauseDim2, clauseDim3, prefixPathId, pool, isTopLevelInterface, parentCausality, subtypeUnitId, clauseHasExplicitZero, isInner, isOuter, clauseNDims, clauseDim4, complexCanonTypeId);
      if (self.hasError) return 0;
    }
    ch = locNextSibling(ch);
  }
  return count;
}

/**
 * Instantiates a single `component_declaration` CST node into the WebAssembly DAE arena.
 *
 * Resolves component/type redeclarations and `inner`/`outer` dynamic scoping bindings, merges
 * declaration-level and clause-level array dimensions (1D through 4D), evaluates binding expressions
 * and attribute modifiers (`start`, `fixed`, `min`, `max`, `nominal`, `unit`, `displayUnit`, `quantity`)
 * with `ScopeStack` override lookup, and either emits scalarized primitive arena variables or
 * recursively flattens composite sub-component hierarchies.
 *
 * @param declLoc - Packed 64-bit CST location of the `component_declaration` node.
 * @param isPrimitive - Whether the component type resolves to a built-in scalar (`Real`, `Integer`, `Boolean`, `String`, `Enumeration`).
 * @param varType - Target `VarType` enum code for primitive variables.
 * @param variability - Variability level (`Continuous`, `Discrete`, `Parameter`, `Constant`).
 * @param causality - Causality direction (`Local`, `Input`, `Output`).
 * @param varFlags - Bitmask of variable flags (`FLAG_VAR_FLOW`, `FLAG_VAR_STREAM`, `FLAG_VAR_FINAL`, `FLAG_VAR_PROTECTED`, etc.).
 * @param typeNameId - Interned string ID of the component's type specifier.
 * @param clauseDim1 - First array dimension inherited from the enclosing `component_clause` (or `0`).
 * @param clauseDim2 - Second array dimension inherited from the enclosing `component_clause` (or `0`).
 * @param clauseDim3 - Third array dimension inherited from the enclosing `component_clause` (or `0`).
 * @param prefixPathId - Interned string ID of the enclosing hierarchical instance prefix (or `0` at root).
 * @param pool - Arena string pool for zero-copy identifier concatenation and interning.
 * @param isTopLevelInterface - Whether self declaration is a top-level `input`/`output` interface variable.
 * @param parentCausality - Inherited causality from an enclosing composite connector or block.
 * @param subtypeUnitId - Default `unit` attribute expression ID inherited from a `type` alias.
 * @param clauseHasExplicitZero - Whether the enclosing `component_clause` has an explicit zero dimension `[0]`.
 * @param isInner - Whether the declaration carries the `inner` prefix.
 * @param isOuter - Whether the declaration carries the `outer` prefix.
 * @param declDescId - Interned expression ID of the declaration description string, or `0xffffffff`.
 * @param clauseNDims - Number of array dimensions on the enclosing `component_clause`.
 * @param clauseDim4 - Fourth array dimension inherited from the enclosing `component_clause` (or `0`).
 * @returns Total number of leaf variables emitted into the DAE arena.
 */
export function ki_instantiateDeclaration(self: ModelicaFlattener, declLoc: u64, isPrimitive: boolean, varType: i32, variability: i32, causality: i32, varFlags: i32, typeNameId: u32, clauseDim1: u32, clauseDim2: u32, clauseDim3: u32, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, subtypeUnitId: u32 = 0xffffffff, clauseHasExplicitZero: boolean = false, isInner: boolean = false, isOuter: boolean = false, declDescId: u32 = 0xffffffff, clauseNDims: u32 = 0, clauseDim4: u32 = 0, complexCanonTypeId: u32 = 0): u32 {
  let idLoc = locFirstNonEmptyChild(declLoc);
  if (locIsNull(idLoc)) return 0;
  let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
  if (!locIsNull(innerId)) idLoc = innerId;

  let compNameId = locIntern(pool, idLoc);
  let fullVarNameId = prefixPathId != 0 ? pool.concatIds(prefixPathId, compNameId) : compNameId;
  let origTypeNameId: u32 = typeNameId;

  let redeclSubtypeModLoc: u64 = 0;

  // 1. Resolve component-level or type-level redeclare from enclosing modification environments
  if (self.scopeStackPtr != 0) {
    let ss = changetype<ScopeStack>(self.scopeStackPtr);
    let redeclCompTypeId = ss.lookupRedeclareCurrentPrefix(compNameId);
    if (redeclCompTypeId == 0 && prefixPathId != 0) {
      redeclCompTypeId = ss.lookupRedeclareRootPath(pool, fullVarNameId);
    }
    if (redeclCompTypeId != 0) {
      let rReal = internStaticString(pool, "Real");
      let rInt = internStaticString(pool, "Integer");
      let rBool = internStaticString(pool, "Boolean");
      let rStr = internStaticString(pool, "String");
      if (redeclCompTypeId == rReal) {
        isPrimitive = true;
        varType = VarType.Real;
        typeNameId = redeclCompTypeId;
      } else if (redeclCompTypeId == rInt) {
        isPrimitive = true;
        varType = VarType.Integer;
        typeNameId = redeclCompTypeId;
      } else if (redeclCompTypeId == rBool) {
        isPrimitive = true;
        varType = VarType.Boolean;
        typeNameId = redeclCompTypeId;
      } else if (redeclCompTypeId == rStr) {
        isPrimitive = true;
        varType = VarType.String;
        typeNameId = redeclCompTypeId;
      } else {
        typeNameId = redeclCompTypeId;
        let rClassLoc = self.findClassLoc(self.currentClassLoc, redeclCompTypeId, pool);
        if (locIsNull(rClassLoc)) rClassLoc = self.findClassLoc(self.rootProgramLoc, redeclCompTypeId, pool);
        let resolvedPrim = false;
        let curRLoc = rClassLoc;
        for (let rDepth: i32 = 0; rDepth < 6 && !locIsNull(curRLoc); rDepth++) {
          let rClassSpec = locFindChild(curRLoc, SyntaxType.CLASS_SPECIFIER);
          if (locIsNull(rClassSpec)) rClassSpec = curRLoc;
          let rShortSpec = self.findShortClassSpecifier(rClassSpec);
          if (locIsNull(rShortSpec)) {
            let extClause = locFindDescendant(curRLoc, SyntaxType.EXTENDS_CLAUSE);
            if (!locIsNull(extClause)) {
              let extTs = locFindDescendant(extClause, SyntaxType.NAME);
              if (locIsNull(extTs)) extTs = locFindDescendant(extClause, SyntaxType.IDENTIFIER);
              if (!locIsNull(extTs)) {
                let extId = locIntern(pool, extTs);
                if (extId == rReal || extId == rInt || extId == rBool || extId == rStr) {
                  isPrimitive = true;
                  resolvedPrim = true;
                  if (extId == rReal) varType = VarType.Real;
                  else if (extId == rInt) varType = VarType.Integer;
                  else if (extId == rBool) varType = VarType.Boolean;
                  else varType = VarType.String;
                  break;
                }
                if (isTypeClassLoc(curRLoc)) {
                  let nextLoc = self.findClassLoc(curRLoc, extId, pool);
                  if (locIsNull(nextLoc)) nextLoc = self.findClassLoc(self.rootProgramLoc, extId, pool);
                  if (!locIsNull(nextLoc) && nextLoc != curRLoc) {
                    curRLoc = nextLoc;
                    continue;
                  }
                }
              }
            }
            break;
          }
          if (locMatches(rShortSpec, "enumeration") || !locIsNull(locFindDescendant(rShortSpec, SyntaxType.ENUM_LIST))) {
            isPrimitive = true;
            resolvedPrim = true;
            varType = VarType.Enumeration;
            break;
          }
          let rBaseTs = locFindDescendant(rShortSpec, SyntaxType.TYPE_SPECIFIER);
          if (locIsNull(rBaseTs)) break;
          let rBaseIdLoc = locFindLastDescendant(rBaseTs, SyntaxType.IDENTIFIER);
          if (locIsNull(rBaseIdLoc)) rBaseIdLoc = locFindLastDescendant(rBaseTs, SyntaxType.TOKEN_IDENTIFIER_ALT);
          if (locIsNull(rBaseIdLoc)) rBaseIdLoc = rBaseTs;
          let rBaseId = locIntern(pool, rBaseIdLoc);
          if (rBaseId == rReal || rBaseId == rInt || rBaseId == rBool || rBaseId == rStr) {
            isPrimitive = true;
            resolvedPrim = true;
            if (rBaseId == rReal) varType = VarType.Real;
            else if (rBaseId == rInt) varType = VarType.Integer;
            else if (rBaseId == rBool) varType = VarType.Boolean;
            else varType = VarType.String;
            if (redeclSubtypeModLoc == 0) redeclSubtypeModLoc = findClassModificationLoc(rShortSpec);
            break;
          }
          if (locIsNull(self.findClassLoc(curRLoc, locIntern(pool, rBaseTs), pool)) &&
              !locStartsWith(rBaseIdLoc, "Complex") &&
              (locStartsWith(rBaseTs, "SI.") ||
               locStartsWith(rBaseTs, "Modelica.Units.SI.") ||
               locStartsWith(rBaseTs, "Modelica.SIunits.") ||
               locStartsWith(rBaseTs, "NonSI.") ||
               locStartsWith(rBaseTs, "Modelica.Units.NonSI."))) {
            isPrimitive = true;
            resolvedPrim = true;
            varType = VarType.Real;
            if (redeclSubtypeModLoc == 0) redeclSubtypeModLoc = findClassModificationLoc(rShortSpec);
            break;
          }
          let fullNextLoc = self.findClassLoc(curRLoc, locIntern(pool, rBaseTs), pool);
          if (locIsNull(fullNextLoc)) fullNextLoc = self.findClassLoc(self.rootProgramLoc, locIntern(pool, rBaseTs), pool);
          if (locIsNull(fullNextLoc)) fullNextLoc = self.findClassLoc(curRLoc, rBaseId, pool);
          if (locIsNull(fullNextLoc)) fullNextLoc = self.findClassLoc(self.rootProgramLoc, rBaseId, pool);
          if (locIsNull(fullNextLoc) || fullNextLoc == curRLoc) break;
          if (redeclSubtypeModLoc == 0) redeclSubtypeModLoc = findClassModificationLoc(rShortSpec);
          curRLoc = fullNextLoc;
        }
        if (!resolvedPrim) {
          isPrimitive = false;
        }
      }
    } else if (!isPrimitive && typeNameId != 0) {
      let redeclClassId = ss.lookupRedeclare(typeNameId);
      if (redeclClassId == 0) redeclClassId = ss.lookupRedeclarePath(pool, typeNameId);
      if (redeclClassId != 0) {
        typeNameId = redeclClassId;
      }
    }
  }

  if (self.componentTypesPtr != 0 && typeNameId != 0) {
    let recTypeId = complexCanonTypeId != 0 ? complexCanonTypeId : typeNameId;
    if (self.isComplexTypeId(recTypeId) && !pool.hasDot(recTypeId) && recTypeId != internStaticString(pool, "Complex")) {
      let cLoc = self.findClassLoc(self.currentClassLoc, recTypeId, pool);
      if (locIsNull(cLoc)) cLoc = self.findClassLoc(self.rootProgramLoc, recTypeId, pool);
      if (!locIsNull(cLoc)) {
        let cCanon = self.getCanonicalClassName(cLoc, pool);
        if (cCanon != 0) {
          self.registerComplexType(cCanon);
          recTypeId = cCanon;
        }
      }
    }
    self.componentTypes.set(fullVarNameId, recTypeId);
  }

  if (declDescId == 0xffffffff) {
    let descLoc = locFindChild(declLoc, SyntaxType.DESCRIPTION);
    if (locIsNull(descLoc)) descLoc = locFindDescendant(declLoc, SyntaxType.DESCRIPTION);
    if (!locIsNull(descLoc)) {
      let dsLoc = locFindChild(descLoc, SyntaxType.DESCRIPTION_STRING);
      if (locIsNull(dsLoc)) dsLoc = locFindDescendant(descLoc, SyntaxType.DESCRIPTION_STRING);
      if (!locIsNull(dsLoc)) {
        let strLoc = locFindDescendant(dsLoc, SyntaxType.STRING_LITERAL);
        if (!locIsNull(strLoc)) {
          declDescId = self.exprVisitor.visitLoc(strLoc);
        }
      }
    }
  }

  if (self.scopeStackPtr != 0) {
    let breakCheck = changetype<ScopeStack>(self.scopeStackPtr).lookupCurrentPrefix(compNameId, prefixPathId);
    if (breakCheck == EXPR_BREAK_COMPONENT_SENTINEL) {
      if (variability == (Variability.Parameter as i32) || variability == (Variability.Constant as i32)) {
        let foundIdx: i32 = -1;
        for (let ri: u32 = 0; ri < self.redeclBaseVarCount; ri++) {
          if (self.redeclBaseVarNames.get(ri) == fullVarNameId) {
            foundIdx = ri as i32;
            break;
          }
        }
        if (foundIdx >= 0) {
          self.redeclBaseVarKinds.set(foundIdx as u32, variability as u32);
        } else {
          let idx = self.redeclBaseVarCount++;
          self.redeclBaseVarNames.set(idx, fullVarNameId);
          self.redeclBaseVarKinds.set(idx, variability as u32);
        }
      }
      return 0;
    }
  }

  if (variability == (Variability.Continuous as i32) && self.redeclBaseVarCount > 0) {
    for (let ri: u32 = 0; ri < self.redeclBaseVarCount; ri++) {
      if (self.redeclBaseVarNames.get(ri) == fullVarNameId) {
        let inhVar = self.redeclBaseVarKinds.get(ri) as i32;
        if (inhVar == (Variability.Parameter as i32) || inhVar == (Variability.Constant as i32)) {
          variability = inhVar;
        }
        break;
      }
    }
  }

  if (self.isComponentDisabled(fullVarNameId, pool)) {
    return 0;
  }

  // 2. Register `inner` declarations and bind `outer` references to their enclosing `inner` target
  let isSimultaneousInnerOuter = isInner && isOuter;
  let isAutoOuterAtRoot = false;
  if (isInner && !isOuter) {
    self.registerInnerDeclaration(prefixPathId, compNameId, fullVarNameId);
  }

  if (isInner && isOuter) {
    let targetInner = self.findMatchingInner(pool, prefixPathId, compNameId);
    if (targetInner != 0xffffffff) {
      self.registerSimInnerOuter(prefixPathId, fullVarNameId, targetInner);
    }
  } else if (isOuter) {
    let targetInner = self.findMatchingInner(pool, prefixPathId, compNameId);
    if (targetInner != 0xffffffff) {
      self.registerOuterMapping(fullVarNameId, targetInner);
      return 0;
    } else {
      self.registerInnerDeclaration(0, compNameId, compNameId);
      self.registerOuterMapping(fullVarNameId, compNameId);
      fullVarNameId = compNameId;
      prefixPathId = 0;
      isAutoOuterAtRoot = true;
    }
  }

  // 3. Parse declaration-level array subscripts and merge with clause-level dimensions (up to 4D)
  let declSubscripts = self.findDeclarationSubscripts(declLoc);
  let declDims = parseArrayDimensionsLoc(declSubscripts, self.dae, pool, prefixPathId, self.scopeStackPtr);
  let declHasExplicitZero = getHasExplicitZeroDim();
  let declNDims = getLastParsedNDims();
  if (declDims == 0xffffffffffffffff) {
    self.setErrorAt(WasmBailReason.DeclarationDimensions, declLoc);
    return 0;
  }
  let dim1 = (declDims >> 32) as u32;
  let dim2 = (declDims & 0xffffffff) as u32;
  let dim3 = getLastParsedDim3();
  let dim4 = getLastParsedDim4();
  if (dim1 == 0 && clauseDim1 > 0) {
    dim1 = clauseDim1;
    dim2 = clauseDim2;
    dim3 = clauseDim3;
    dim4 = clauseDim4;
  } else if (dim1 > 0 && clauseDim1 > 0) {
    if (dim2 == 0) {
      dim2 = clauseDim1;
      if (clauseDim2 > 0) {
        dim3 = clauseDim2;
        if (clauseDim3 > 0) dim4 = clauseDim3;
      }
    } else if (dim3 == 0) {
      dim3 = clauseDim1;
      if (clauseDim2 > 0) dim4 = clauseDim2;
    } else if (dim4 == 0) {
      dim4 = clauseDim1;
    }
  }

  if (dim1 == 0 && !isInner && !isOuter && isPrimitive) {
    if (self.dae.lookupVariableByName(fullVarNameId) >= 0) return 0;
  }

  if (dim1 > 0) {
    self.registerArrayShape(fullVarNameId, dim1, dim2, dim3, 0, dim4);
    if (prefixPathId != 0) {
      self.registerArrayShape(compNameId, dim1, dim2, dim3, 0, dim4);
    }
  }

  // 4. Lower declaration binding expression, extract attribute modifiers, and apply `ScopeStack` overrides
  let modLoc = locFindDescendant(declLoc, SyntaxType.MODIFICATION);
  let valExprId: u32 = 0xffffffff;
  let bExprLoc = findBindingExpressionLoc(modLoc);
  if (!locIsNull(bExprLoc)) {
    let prevDeferDecl = self.allowDeferredComprehension;
    self.allowDeferredComprehension =
      self.isOmcCompatibility &&
      isOmcNewInst() &&
      (dim1 > 0 || !locIsNull(declSubscripts) || clauseDim1 > 0) &&
      variability != (Variability.Parameter as i32) &&
      variability != (Variability.Constant as i32);
    valExprId = self.exprVisitor.visitLoc(bExprLoc);
    self.allowDeferredComprehension = prevDeferDecl;
    if (valExprId == 0xffffffff) {
      self.setErrorAt(WasmBailReason.BindingExpr, bExprLoc);
      return 0;
    }
    if (varType == VarType.Integer && self.exprVisitor.isRealExpr(valExprId)) {
      if (
        locStartsWith(bExprLoc, "identity") ||
        locStartsWith(bExprLoc, "zeros") ||
        locStartsWith(bExprLoc, "ones") ||
        locStartsWith(bExprLoc, "sum") ||
        locStartsWith(bExprLoc, "product")
      ) {
        valExprId = self.exprVisitor.castToInt(valExprId);
      }
    }
    if (varType == VarType.Integer && self.exprVisitor.isRealExpr(valExprId)) {
      self.setErrorAt(WasmBailReason.IntegerRealBinding, bExprLoc);
      return 0;
    }
    if (varType == VarType.Real && !self.exprVisitor.isRealExpr(valExprId)) {
      valExprId = self.exprVisitor.wrapRealCast(valExprId);
    }
  }

  if (isSimultaneousInnerOuter) {
    self.registerInnerDeclaration(prefixPathId, compNameId, fullVarNameId);
  }

  let declModLoc = findClassModificationLoc(modLoc);
  let declStartId: u32 = 0xffffffff;
  let declFixedId: u32 = 0xffffffff;
  let declMinId: u32 = 0xffffffff;
  let declMaxId: u32 = 0xffffffff;
  let declNominalId: u32 = 0xffffffff;
  let declDisplayUnitId: u32 = 0xffffffff;
  let declQuantityId: u32 = 0xffffffff;
  if (!locIsNull(declModLoc)) {
    let declUnitId = extractModUnit(declModLoc, self.exprVisitor);
    if (declUnitId != 0xffffffff) {
      subtypeUnitId = declUnitId;
    }
    let dq = extractModQuantity(declModLoc, self.exprVisitor);
    if (dq != 0xffffffff) {
      declQuantityId = dq;
    }
    declStartId = extractModStart(declModLoc, self.exprVisitor);
    declFixedId = extractModFixed(declModLoc, self.exprVisitor);
    declMinId = extractModMin(declModLoc, self.exprVisitor);
    declMaxId = extractModMax(declModLoc, self.exprVisitor);
    declNominalId = extractModNominal(declModLoc, self.exprVisitor);
    declDisplayUnitId = extractModDisplayUnit(declModLoc, self.exprVisitor);
  }

  if (self.curConstrainingModLoc != 0) {
    if (subtypeUnitId == 0xffffffff) {
      let cu = extractModUnit(self.curConstrainingModLoc, self.exprVisitor);
      if (cu != 0xffffffff) subtypeUnitId = cu;
    }
    if (declQuantityId == 0xffffffff) declQuantityId = extractModQuantity(self.curConstrainingModLoc, self.exprVisitor);
    if (declStartId == 0xffffffff) declStartId = extractModStart(self.curConstrainingModLoc, self.exprVisitor);
    if (declFixedId == 0xffffffff) declFixedId = extractModFixed(self.curConstrainingModLoc, self.exprVisitor);
    if (declMinId == 0xffffffff) declMinId = extractModMin(self.curConstrainingModLoc, self.exprVisitor);
    if (declMaxId == 0xffffffff) declMaxId = extractModMax(self.curConstrainingModLoc, self.exprVisitor);
    if (declNominalId == 0xffffffff) declNominalId = extractModNominal(self.curConstrainingModLoc, self.exprVisitor);
    if (declDisplayUnitId == 0xffffffff) declDisplayUnitId = extractModDisplayUnit(self.curConstrainingModLoc, self.exprVisitor);
  }

  if (redeclSubtypeModLoc != 0) {
    let ru = extractModUnit(redeclSubtypeModLoc, self.exprVisitor);
    if (ru != 0xffffffff) subtypeUnitId = ru;
    if (declQuantityId == 0xffffffff) declQuantityId = extractModQuantity(redeclSubtypeModLoc, self.exprVisitor);
    if (declStartId == 0xffffffff) declStartId = extractModStart(redeclSubtypeModLoc, self.exprVisitor);
    if (declFixedId == 0xffffffff) declFixedId = extractModFixed(redeclSubtypeModLoc, self.exprVisitor);
    if (declMinId == 0xffffffff) declMinId = extractModMin(redeclSubtypeModLoc, self.exprVisitor);
    if (declMaxId == 0xffffffff) declMaxId = extractModMax(redeclSubtypeModLoc, self.exprVisitor);
    if (declNominalId == 0xffffffff) declNominalId = extractModNominal(redeclSubtypeModLoc, self.exprVisitor);
    if (declDisplayUnitId == 0xffffffff) declDisplayUnitId = extractModDisplayUnit(redeclSubtypeModLoc, self.exprVisitor);
  }

  if (declQuantityId == 0xffffffff) declQuantityId = self.curSubtypeQuantityId;
  if (declStartId == 0xffffffff) declStartId = self.curSubtypeStartId;
  if (declFixedId == 0xffffffff) declFixedId = self.curSubtypeFixedId;
  if (declMinId == 0xffffffff) declMinId = self.curSubtypeMinId;
  if (declMaxId == 0xffffffff) declMaxId = self.curSubtypeMaxId;
  if (declNominalId == 0xffffffff) declNominalId = self.curSubtypeNominalId;
  if (declDisplayUnitId == 0xffffffff) declDisplayUnitId = self.curSubtypeDisplayUnitId;

  let hasEnvEachMod = false;
  if (self.scopeStackPtr != 0) {
    let modFlags = changetype<ScopeStack>(self.scopeStackPtr).lookupFlags(compNameId);
    if ((modFlags & (FLAG_MOD_REDECLARE | FLAG_MOD_REPLACEABLE)) != 0) {
      varFlags &= ~FLAG_VAR_PROTECTED;
    }
    if ((modFlags & FLAG_MOD_FINAL) != 0 && (!self.isOmcCompatibility || isOmcNewInst())) {
      varFlags |= FLAG_VAR_FINAL;
    }
    if ((modFlags & FLAG_MOD_EACH) != 0) {
      hasEnvEachMod = true;
    }

    let childEnv = changetype<ScopeStack>(self.scopeStackPtr).lookupNestedCurrentPrefix(compNameId);
    if (childEnv == 0 && prefixPathId != 0) {
      childEnv = changetype<ScopeStack>(self.scopeStackPtr).lookupNestedRootPath(pool, fullVarNameId);
    }
    if (childEnv != 0) {
      let childEnvObj = changetype<ModificationEnvironment>(childEnv);
      let quantKey = internStaticString(pool, "quantity");
      let overrideQuant = childEnvObj.lookup(quantKey);
      if (overrideQuant != 0xffffffff) declQuantityId = overrideQuant == EXPR_BREAK_SENTINEL ? 0xffffffff : overrideQuant;
      let unitKey = internStaticString(pool, "unit");
      let overrideUnit = childEnvObj.lookup(unitKey);
      if (overrideUnit != 0xffffffff) subtypeUnitId = overrideUnit == EXPR_BREAK_SENTINEL ? 0xffffffff : overrideUnit;
      let startKey = internStaticString(pool, "start");
      let overrideStart = childEnvObj.lookup(startKey);
      if (overrideStart != 0xffffffff) declStartId = overrideStart == EXPR_BREAK_SENTINEL ? 0xffffffff : overrideStart;
      let fixedKey = internStaticString(pool, "fixed");
      let overrideFixed = childEnvObj.lookup(fixedKey);
      if (overrideFixed != 0xffffffff) declFixedId = overrideFixed == EXPR_BREAK_SENTINEL ? 0xffffffff : overrideFixed;
      let minKey = internStaticString(pool, "min");
      let overrideMin = childEnvObj.lookup(minKey);
      if (overrideMin != 0xffffffff) declMinId = overrideMin == EXPR_BREAK_SENTINEL ? 0xffffffff : overrideMin;
      let maxKey = internStaticString(pool, "max");
      let overrideMax = childEnvObj.lookup(maxKey);
      if (overrideMax != 0xffffffff) declMaxId = overrideMax == EXPR_BREAK_SENTINEL ? 0xffffffff : overrideMax;
      let nomKey = internStaticString(pool, "nominal");
      let overrideNom = childEnvObj.lookup(nomKey);
      if (overrideNom != 0xffffffff) declNominalId = overrideNom == EXPR_BREAK_SENTINEL ? 0xffffffff : overrideNom;
      let duKey = internStaticString(pool, "displayUnit");
      let overrideDu = childEnvObj.lookup(duKey);
      if (overrideDu != 0xffffffff) declDisplayUnitId = overrideDu == EXPR_BREAK_SENTINEL ? 0xffffffff : overrideDu;
    }

    let modOverride = changetype<ScopeStack>(self.scopeStackPtr).lookup(compNameId);
    if (modOverride == 0xffffffff && prefixPathId != 0) {
      modOverride = changetype<ScopeStack>(self.scopeStackPtr).lookupRootPath(pool, fullVarNameId);
    }
    if (modOverride == EXPR_BREAK_SENTINEL) {
      valExprId = 0xffffffff;
    } else if (modOverride != 0xffffffff) {
      valExprId = modOverride;
      if (varType == VarType.Integer && self.exprVisitor.isRealExpr(valExprId)) {
        self.setErrorAt(WasmBailReason.IntegerRealModifier, declLoc);
        return 0;
      }
      if (varType == VarType.Real && !self.exprVisitor.isRealExpr(valExprId)) {
        valExprId = self.exprVisitor.wrapRealCast(valExprId);
      }
    }
  }

  if (varType == VarType.Real) {
    if (declStartId != 0xffffffff && !self.exprVisitor.isRealExpr(declStartId)) {
      declStartId = self.exprVisitor.castToReal(declStartId);
    }
    if (declMinId != 0xffffffff && !self.exprVisitor.isRealExpr(declMinId)) {
      declMinId = self.exprVisitor.castToReal(declMinId);
    }
    if (declMaxId != 0xffffffff && !self.exprVisitor.isRealExpr(declMaxId)) {
      declMaxId = self.exprVisitor.castToReal(declMaxId);
    }
    if (declNominalId != 0xffffffff && !self.exprVisitor.isRealExpr(declNominalId)) {
      declNominalId = self.exprVisitor.castToReal(declNominalId);
    }
  }

  // 5. Infer flexible (`:`) array dimensions from binding expressions and validate array/binding shape consistency
  if (valExprId != 0xffffffff && self.dae.getExprKind(valExprId) == ExprKind.IfElse) {
    valExprId = self.distributeIfElseOverArrays(valExprId, pool);
    if (self.hasError) return 0;
  }
  let hasSubscripts = declNDims > 0 || clauseNDims > 0 || !locIsNull(declSubscripts) || clauseDim1 > 0 || declHasExplicitZero || clauseHasExplicitZero;
  let isExplicitZero = declHasExplicitZero || clauseHasExplicitZero;
  let isArrayCtor = valExprId != 0xffffffff && self.dae.getExprKind(valExprId) == ExprKind.ArrayCtor;
  let ctorCount: u32 = isArrayCtor ? getArrayCtorCount(self.dae, valExprId) : 0;

  if (hasSubscripts) {
    let allowDim2Infer = dim2 == 0 && (declNDims >= 2 || clauseNDims >= 2 || (dim1 == 0 && declNDims == 0 && clauseNDims == 0));
    if ((dim1 == 0 || allowDim2Infer) && valExprId != 0xffffffff) {
      let inferred = getExprDimensions(self.dae, valExprId, pool, changetype<usize>(self));
      let infD1 = (inferred >> 32) as u32;
      let infD2 = (inferred & 0xffffffff) as u32;
      if (dim1 == 0 && (infD1 > 0 || isArrayCtor)) dim1 = infD1;
      if (allowDim2Infer && (infD2 > 0 || (isArrayCtor && ctorCount > 0))) dim2 = infD2;
    }
    if (dim3 == 0 && isArrayCtor && dim1 > 0 && dim2 > 0) {
      let firstRow = getArrayCtorElement(self.dae, valExprId, 0);
      if (self.dae.getExprKind(firstRow) == ExprKind.ArrayCtor && getArrayCtorCount(self.dae, firstRow) > 0) {
        let firstCol = getArrayCtorElement(self.dae, firstRow, 0);
        if (self.dae.getExprKind(firstCol) == ExprKind.ArrayCtor) {
          dim3 = getArrayCtorCount(self.dae, firstCol);
        }
      }
    }
    let nDims: u32 = 0;
    if (dim4 > 0) {
      nDims = 4;
    } else if (dim3 > 0) {
      nDims = 3;
    } else if (dim2 > 0 || clauseDim2 > 0) {
      nDims = 2;
    } else if (declNDims > 0) {
      nDims = declNDims;
    } else if (clauseNDims > 0) {
      nDims = clauseNDims;
    } else if (!locIsNull(declSubscripts)) {
      let commaLoc = locFindMatchingDescendant(declSubscripts, ",");
      nDims = !locIsNull(commaLoc) ? 2 : 1;
    } else {
      nDims = 1;
    }
    self.registerArrayShape(fullVarNameId, dim1, dim2, dim3, nDims, dim4);
    if (prefixPathId != 0) {
      self.registerArrayShape(compNameId, dim1, dim2, dim3, nDims, dim4);
    }

    let totalElements: u32 = dim1;
    if (nDims == 2) totalElements = dim1 * dim2;
    else if (nDims == 3) totalElements = dim1 * dim2 * dim3;
    else if (nDims == 4) totalElements = dim1 * dim2 * dim3 * dim4;

    if (isExplicitZero && totalElements == 0) {
      self.markArrayExplicitZero(fullVarNameId);
      if (prefixPathId != 0) {
        self.markArrayExplicitZero(compNameId);
      }
      return 0;
    }
    if (totalElements == 0) {
      if (!isArrayCtor) {
        self.setErrorAt(WasmBailReason.DeclarationDimensions, declLoc);
      }
      return 0;
    }
    if (dim1 == 0) {
      dim1 = 1;
    }
  } else if (dim1 > 0) {
    self.registerArrayShape(fullVarNameId, dim1, dim2, dim3, 0, dim4);
    if (prefixPathId != 0) {
      self.registerArrayShape(compNameId, dim1, dim2, dim3, 0, dim4);
    }
  }

  // Scalar variable with ArrayCtor binding is invalid
  if (!hasSubscripts && isArrayCtor) {
    self.setErrorAt(WasmBailReason.ArrayBindingShape, declLoc);
    return 0;
  }

  // Array variable with mismatched ArrayCtor length
  if (hasSubscripts && dim1 > 0 && isArrayCtor && ctorCount != dim1) {
    self.setErrorAt(WasmBailReason.ArrayBindingShape, declLoc);
    return 0;
  }

  // Array variable with incompatible element types
  if (isArrayCtor && ctorCount > 0) {
    let firstElemId = getArrayCtorElement(self.dae, valExprId, 0);
    if (firstElemId != 0xffffffff) {
      let firstKind = self.dae.getExprKind(firstElemId);
      if (varType == VarType.Real || varType == VarType.Integer || varType == VarType.Enumeration) {
        if (firstKind == ExprKind.StringLiteral) {
          self.setErrorAt(WasmBailReason.ArrayBindingShape, declLoc);
          return 0;
        }
      }
    }
  }

  // Array variable with scalar literal modification without each
  if (hasSubscripts && dim1 > 0 && valExprId != 0xffffffff && !isArrayCtor) {
    let ek = self.dae.getExprKind(valExprId);
    let isScalarLiteral = ek == ExprKind.RealLiteral || ek == ExprKind.IntLiteral || ek == ExprKind.BoolLiteral || ek == ExprKind.StringLiteral;
    if (isScalarLiteral && !modHasEach(modLoc) && !hasEnvEachMod) {
      self.setErrorAt(WasmBailReason.ArrayBindingShape, declLoc);
      return 0;
    }
  }

  let startVal: f64 = 0.0;
  if (declStartId != 0xffffffff) {
    let expr = ExprAccessor.at(self.dae.getExprData(), declStartId);
    if (expr.kind == ExprKind.RealLiteral) {
      startVal = expr.realValue;
    } else if (expr.kind == ExprKind.IntLiteral) {
      startVal = expr.intValue as f64;
    } else if (expr.kind == ExprKind.BoolLiteral) {
      startVal = expr.intValue != 0 ? 1.0 : 0.0;
    } else if (expr.kind == ExprKind.EnumLiteral) {
      startVal = expr.data1 as f64;
    }
  } else if (valExprId != 0xffffffff) {
    let expr = ExprAccessor.at(self.dae.getExprData(), valExprId);
    if (expr.kind == ExprKind.RealLiteral) {
      startVal = expr.realValue;
    } else if (expr.kind == ExprKind.IntLiteral) {
      startVal = expr.intValue as f64;
    } else if (expr.kind == ExprKind.BoolLiteral) {
      startVal = expr.intValue != 0 ? 1.0 : 0.0;
    } else if (expr.kind == ExprKind.EnumLiteral) {
      startVal = expr.data1 as f64;
    }
  }

  let count: u32 = 0;
  if (causality == (Causality.Local as i32) && parentCausality != (Causality.Local as i32)) {
    causality = parentCausality;
  }
  let isParamOrConst = variability == (Variability.Parameter as i32) || variability == (Variability.Constant as i32);
  if (
    variability == (Variability.Parameter as i32) &&
    isOmcNewInst() &&
    self.deferredFinalSetPtr != 0 &&
    changetype<UnmanagedSet64>(self.deferredFinalSetPtr).has(fullVarNameId as u64)
  ) {
    varFlags |= FLAG_VAR_FINAL | FLAG_VAR_EVALUATE;
  }
  let isEachArrayMod = modHasEach(modLoc) || hasEnvEachMod;
  let setElemBinding = isParamOrConst || (isEachArrayMod && !(isOmcNewInst() && self.isOmcCompatibility));
  let effectiveCausality = causality;
  if (prefixPathId != 0 && !isTopLevelInterface && !isUseLocalDirection()) {
    effectiveCausality = Causality.Local;
  } else if (isOmcNewInst() && effectiveCausality == (Causality.Input as i32) && valExprId != 0xffffffff && !isParamOrConst) {
    effectiveCausality = Causality.Local;
  }

  if (
    isOmcNewInst() &&
    self.isOmcCompatibility &&
    isPrimitive &&
    varType == VarType.Real &&
    dim1 > 0 &&
    valExprId != 0xffffffff &&
    self.dae.getExprKind(valExprId) == ExprKind.Name
  ) {
    let rArrId = self.dae.getExprData1(valExprId);
    let firstElName = dim2 > 0 ? concatArrayIndex2D(pool, rArrId, 1, 1) : concatArrayIndex1D(pool, rArrId, 1);
    let firstElIdx = self.dae.lookupVariableByName(firstElName);
    if (firstElIdx < 0 && self.scopeStackPtr != 0) {
      let resolvedArr = self.exprVisitor.resolveVarName(rArrId);
      if (resolvedArr != rArrId) {
        firstElName = dim2 > 0 ? concatArrayIndex2D(pool, resolvedArr, 1, 1) : concatArrayIndex1D(pool, resolvedArr, 1);
        firstElIdx = self.dae.lookupVariableByName(firstElName);
      }
    }
    if (firstElIdx >= 0 && self.dae.getVarType(firstElIdx) == (VarType.Integer as i32)) {
      let castLabel = dim2 > 0
        ? "/*Real[" + dim1.toString() + "," + dim2.toString() + "]*/"
        : "/*Real[" + dim1.toString() + "]*/";
      let castFnId = internStaticString(pool, castLabel);
      valExprId = self.dae.addExpression(ExprKind.Call, castFnId, valExprId, 1);
    }
  }

  // 6. Emit primitive variables (1D, 2D, 3D, 4D scalarized array elements or scalar) into the DAE arena
  if (isPrimitive) {
    if (!isInner && !isOuter && dim1 > 0) {
      let firstElemNameId: u32 = 0;
      if (dim2 == 0 && dim3 == 0 && dim4 == 0) {
        firstElemNameId = concatArrayIndex1D(pool, fullVarNameId, 1);
      } else if (dim2 > 0 && dim3 == 0 && dim4 == 0) {
        firstElemNameId = concatArrayIndex2D(pool, fullVarNameId, 1, 1);
      } else if (dim2 > 0 && dim3 > 0 && dim4 == 0) {
        firstElemNameId = concatArrayIndex3D(pool, fullVarNameId, 1, 1, 1);
      } else if (dim2 > 0 && dim3 > 0 && dim4 > 0) {
        let p3 = concatArrayIndex3D(pool, fullVarNameId, 1, 1, 1);
        firstElemNameId = concatArrayIndex1D(pool, p3, 1);
      }
      if (firstElemNameId != 0 && self.dae.lookupVariableByName(firstElemNameId) >= 0) {
        return 0;
      }
    }
    if (dim1 > 0 && dim2 == 0 && dim3 == 0 && dim4 == 0) {
      let isArrayCtor = valExprId != 0xffffffff && self.dae.getExprKind(valExprId) == ExprKind.ArrayCtor;
      let ctorCount = isArrayCtor ? getArrayCtorCount(self.dae, valExprId) : 0;
      let srcArr1DNameId: u32 = 0;
      if (!isArrayCtor && valExprId != 0xffffffff && self.dae.getExprKind(valExprId) == ExprKind.Name && !hasEnvEachMod && !modHasEach(modLoc)) {
        let candNameId = self.dae.getExprData1(valExprId);
        if (self.dae.lookupVariableByName(concatArrayIndex1D(pool, candNameId, 1)) >= 0 || self.hasArrayShape(candNameId)) {
          srcArr1DNameId = candNameId;
        }
      }
      for (let i: u32 = 1; i <= dim1; i++) {
        let elemNameId = concatArrayIndex1D(pool, fullVarNameId, i);
        let elemExprId = isArrayCtor && (i - 1) < ctorCount
          ? getArrayCtorElement(self.dae, valExprId, i - 1)
          : (srcArr1DNameId != 0 ? self.dae.addExpression(ExprKind.Name, concatArrayIndex1D(pool, srcArr1DNameId, i)) : valExprId);
        let isRealAttr = varType == (VarType.Real as i32);
        let elemStartId = sliceAttrExpr1D(self.dae, declStartId, i - 1, isRealAttr);
        let elemFixedId = sliceAttrExpr1D(self.dae, declFixedId, i - 1);
        let elemMinId = sliceAttrExpr1D(self.dae, declMinId, i - 1, isRealAttr);
        let elemMaxId = sliceAttrExpr1D(self.dae, declMaxId, i - 1, isRealAttr);
        let elemNominalId = sliceAttrExpr1D(self.dae, declNominalId, i - 1, isRealAttr);
        let elemDisplayUnitId = sliceAttrExpr1D(self.dae, declDisplayUnitId, i - 1);
        let elemQuantityId = sliceAttrExpr1D(self.dae, declQuantityId, i - 1);

        let isParamOrConst = variability == (Variability.Parameter as i32) || variability == (Variability.Constant as i32);
        let elemStartVal: f64 = 0.0;
        if (elemStartId != 0xffffffff) {
          let ek = self.dae.getExprKind(elemStartId);
          if (ek == (ExprKind.RealLiteral as i32)) {
            elemStartVal = self.dae.getExprRealValue(elemStartId);
          } else if (ek == (ExprKind.IntLiteral as i32)) {
            elemStartVal = self.dae.getExprData().get(elemStartId * EXPR_STRIDE + EXPR_DATA1) as f64;
          }
        } else if (elemExprId != 0xffffffff && isParamOrConst) {
          let ek = self.dae.getExprKind(elemExprId);
          if (ek == (ExprKind.RealLiteral as i32)) {
            elemStartVal = self.dae.getExprRealValue(elemExprId);
          } else if (ek == (ExprKind.IntLiteral as i32)) {
            elemStartVal = self.dae.getExprData().get(elemExprId * EXPR_STRIDE + EXPR_DATA1) as f64;
          }
        }
        let elemVarIdx = self.dae.addVariable(elemNameId, varType, variability, effectiveCausality, elemStartVal, varFlags);
        if (elemExprId != 0xffffffff && setElemBinding) {
          self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Binding as u32, elemExprId);
        }
        if (elemStartId != 0xffffffff) {
          self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Start as u32, elemStartId);
        } else if (elemExprId != 0xffffffff && isParamOrConst) {
          self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Start as u32, elemExprId);
        }
        if (elemFixedId != 0xffffffff) {
          self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Fixed as u32, elemFixedId);
        }
        if (elemMinId != 0xffffffff) {
          self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Min as u32, elemMinId);
        }
        if (elemMaxId != 0xffffffff) {
          self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Max as u32, elemMaxId);
        }
        if (elemNominalId != 0xffffffff) {
          self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Nominal as u32, elemNominalId);
        }
        if (elemDisplayUnitId != 0xffffffff) {
          self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.DisplayUnit as u32, elemDisplayUnitId);
        }
        if (subtypeUnitId != 0xffffffff) {
          self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Unit as u32, subtypeUnitId);
        }
        if (elemQuantityId != 0xffffffff) {
          self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Quantity as u32, elemQuantityId);
        }
        if (declDescId != 0xffffffff) {
          self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Description as u32, declDescId);
        }
        count++;
      }
    } else if (dim1 > 0 && dim2 > 0 && dim3 == 0 && dim4 == 0) {
      let isArrayCtor = valExprId != 0xffffffff && self.dae.getExprKind(valExprId) == ExprKind.ArrayCtor;
      let rowCount = isArrayCtor ? getArrayCtorCount(self.dae, valExprId) : 0;
      let srcArr2DNameId: u32 = 0;
      if (!isArrayCtor && valExprId != 0xffffffff && self.dae.getExprKind(valExprId) == ExprKind.Name && !hasEnvEachMod && !modHasEach(modLoc)) {
        let candNameId = self.dae.getExprData1(valExprId);
        if (self.dae.lookupVariableByName(concatArrayIndex2D(pool, candNameId, 1, 1)) >= 0) {
          srcArr2DNameId = candNameId;
        }
      }
      for (let i: u32 = 1; i <= dim1; i++) {
        let rowExprId = isArrayCtor && (i - 1) < rowCount
          ? getArrayCtorElement(self.dae, valExprId, i - 1)
          : valExprId;
        let isRowCtor = rowExprId != 0xffffffff && self.dae.getExprKind(rowExprId) == ExprKind.ArrayCtor;
        let colCount = isRowCtor ? getArrayCtorCount(self.dae, rowExprId) : 0;
        let srcRow1DNameId: u32 = 0;
        if (!isRowCtor && srcArr2DNameId == 0 && rowExprId != 0xffffffff && self.dae.getExprKind(rowExprId) == ExprKind.Name) {
          let rCand = self.dae.getExprData1(rowExprId);
          if (self.dae.lookupVariableByName(concatArrayIndex1D(pool, rCand, 1)) >= 0 || self.hasArrayShape(rCand)) {
            srcRow1DNameId = rCand;
          }
        }
        for (let j: u32 = 1; j <= dim2; j++) {
          let elemNameId = concatArrayIndex2D(pool, fullVarNameId, i, j);
          let elemExprId = isRowCtor && (j - 1) < colCount
            ? getArrayCtorElement(self.dae, rowExprId, j - 1)
            : (srcArr2DNameId != 0
              ? self.dae.addExpression(ExprKind.Name, concatArrayIndex2D(pool, srcArr2DNameId, i, j))
              : (srcRow1DNameId != 0
                ? self.dae.addExpression(ExprKind.Name, concatArrayIndex1D(pool, srcRow1DNameId, j))
                : rowExprId));
          let elemStartId = sliceAttrExpr2D(self.dae, declStartId, i - 1, j - 1);
          let elemFixedId = sliceAttrExpr2D(self.dae, declFixedId, i - 1, j - 1);
          let elemMinId = sliceAttrExpr2D(self.dae, declMinId, i - 1, j - 1);
          let elemMaxId = sliceAttrExpr2D(self.dae, declMaxId, i - 1, j - 1);
          let elemNominalId = sliceAttrExpr2D(self.dae, declNominalId, i - 1, j - 1);
          let elemDisplayUnitId = sliceAttrExpr2D(self.dae, declDisplayUnitId, i - 1, j - 1);
          let elemQuantityId = sliceAttrExpr2D(self.dae, declQuantityId, i - 1, j - 1);

          let isParamOrConst = variability == (Variability.Parameter as i32) || variability == (Variability.Constant as i32);
          let elemStartVal: f64 = 0.0;
          if (elemStartId != 0xffffffff) {
            let ek = self.dae.getExprKind(elemStartId);
            if (ek == (ExprKind.RealLiteral as i32)) {
              elemStartVal = self.dae.getExprRealValue(elemStartId);
            } else if (ek == (ExprKind.IntLiteral as i32)) {
              elemStartVal = self.dae.getExprData().get(elemStartId * EXPR_STRIDE + EXPR_DATA1) as f64;
            }
          } else if (elemExprId != 0xffffffff && isParamOrConst) {
            let ek = self.dae.getExprKind(elemExprId);
            if (ek == (ExprKind.RealLiteral as i32)) {
              elemStartVal = self.dae.getExprRealValue(elemExprId);
            } else if (ek == (ExprKind.IntLiteral as i32)) {
              elemStartVal = self.dae.getExprData().get(elemExprId * EXPR_STRIDE + EXPR_DATA1) as f64;
            }
          }
          let elemVarIdx = self.dae.addVariable(elemNameId, varType, variability, effectiveCausality, elemStartVal, varFlags);
          if (elemExprId != 0xffffffff && setElemBinding) {
            self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Binding as u32, elemExprId);
          }
          if (elemStartId != 0xffffffff) {
            self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Start as u32, elemStartId);
          } else if (elemExprId != 0xffffffff && isParamOrConst) {
            self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Start as u32, elemExprId);
          }
          if (elemFixedId != 0xffffffff) {
            self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Fixed as u32, elemFixedId);
          }
          if (elemMinId != 0xffffffff) {
            self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Min as u32, elemMinId);
          }
          if (elemMaxId != 0xffffffff) {
            self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Max as u32, elemMaxId);
          }
          if (elemNominalId != 0xffffffff) {
            self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Nominal as u32, elemNominalId);
          }
          if (elemDisplayUnitId != 0xffffffff) {
            self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.DisplayUnit as u32, elemDisplayUnitId);
          }
          if (subtypeUnitId != 0xffffffff) {
            self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Unit as u32, subtypeUnitId);
          }
          if (elemQuantityId != 0xffffffff) {
            self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Quantity as u32, elemQuantityId);
          }
          if (declDescId != 0xffffffff) {
            self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Description as u32, declDescId);
          }
          count++;
        }
      }
    } else if (dim1 > 0 && dim2 > 0 && dim3 > 0 && dim4 == 0) {
      let isArrayCtor = valExprId != 0xffffffff && self.dae.getExprKind(valExprId) == ExprKind.ArrayCtor;
      let d1Count = isArrayCtor ? getArrayCtorCount(self.dae, valExprId) : 0;
      for (let i: u32 = 1; i <= dim1; i++) {
        let m2ExprId = isArrayCtor && (i - 1) < d1Count
          ? getArrayCtorElement(self.dae, valExprId, i - 1)
          : valExprId;
        let isM2Ctor = m2ExprId != 0xffffffff && self.dae.getExprKind(m2ExprId) == ExprKind.ArrayCtor;
        let d2Count = isM2Ctor ? getArrayCtorCount(self.dae, m2ExprId) : 0;
        for (let j: u32 = 1; j <= dim2; j++) {
          let rowExprId = isM2Ctor && (j - 1) < d2Count
            ? getArrayCtorElement(self.dae, m2ExprId, j - 1)
            : m2ExprId;
          let isRowCtor = rowExprId != 0xffffffff && self.dae.getExprKind(rowExprId) == ExprKind.ArrayCtor;
          let d3Count = isRowCtor ? getArrayCtorCount(self.dae, rowExprId) : 0;
          for (let k: u32 = 1; k <= dim3; k++) {
            let elemNameId = concatArrayIndex3D(pool, fullVarNameId, i, j, k);
            let elemExprId = isRowCtor && (k - 1) < d3Count
              ? getArrayCtorElement(self.dae, rowExprId, k - 1)
              : rowExprId;
            let elemStartId = sliceAttrExpr3D(self.dae, declStartId, i - 1, j - 1, k - 1);
            let elemFixedId = sliceAttrExpr3D(self.dae, declFixedId, i - 1, j - 1, k - 1);
            let elemMinId = sliceAttrExpr3D(self.dae, declMinId, i - 1, j - 1, k - 1);
            let elemMaxId = sliceAttrExpr3D(self.dae, declMaxId, i - 1, j - 1, k - 1);
            let elemNominalId = sliceAttrExpr3D(self.dae, declNominalId, i - 1, j - 1, k - 1);
            let elemDisplayUnitId = sliceAttrExpr3D(self.dae, declDisplayUnitId, i - 1, j - 1, k - 1);
            let elemQuantityId = sliceAttrExpr3D(self.dae, declQuantityId, i - 1, j - 1, k - 1);

            let isParamOrConst = variability == (Variability.Parameter as i32) || variability == (Variability.Constant as i32);
            let elemStartVal: f64 = 0.0;
            if (elemStartId != 0xffffffff) {
              let ek = self.dae.getExprKind(elemStartId);
              if (ek == (ExprKind.RealLiteral as i32)) {
                elemStartVal = self.dae.getExprRealValue(elemStartId);
              } else if (ek == (ExprKind.IntLiteral as i32)) {
                elemStartVal = self.dae.getExprData().get(elemStartId * EXPR_STRIDE + EXPR_DATA1) as f64;
              }
            } else if (elemExprId != 0xffffffff && isParamOrConst) {
              let ek = self.dae.getExprKind(elemExprId);
              if (ek == (ExprKind.RealLiteral as i32)) {
                elemStartVal = self.dae.getExprRealValue(elemExprId);
              } else if (ek == (ExprKind.IntLiteral as i32)) {
                elemStartVal = self.dae.getExprData().get(elemExprId * EXPR_STRIDE + EXPR_DATA1) as f64;
              }
            }
            let elemVarIdx = self.dae.addVariable(elemNameId, varType, variability, effectiveCausality, elemStartVal, varFlags);
            if (elemExprId != 0xffffffff && setElemBinding) {
              self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Binding as u32, elemExprId);
            }
            if (elemStartId != 0xffffffff) {
              self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Start as u32, elemStartId);
            } else if (elemExprId != 0xffffffff && isParamOrConst) {
              self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Start as u32, elemExprId);
            }
            if (elemFixedId != 0xffffffff) {
              self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Fixed as u32, elemFixedId);
            }
            if (elemMinId != 0xffffffff) {
              self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Min as u32, elemMinId);
            }
            if (elemMaxId != 0xffffffff) {
              self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Max as u32, elemMaxId);
            }
            if (elemNominalId != 0xffffffff) {
              self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Nominal as u32, elemNominalId);
            }
            if (elemDisplayUnitId != 0xffffffff) {
              self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.DisplayUnit as u32, elemDisplayUnitId);
            }
            if (subtypeUnitId != 0xffffffff) {
              self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Unit as u32, subtypeUnitId);
            }
            if (elemQuantityId != 0xffffffff) {
              self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Quantity as u32, elemQuantityId);
            }
            if (declDescId != 0xffffffff) {
              self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Description as u32, declDescId);
            }
            count++;
          }
        }
      }
    } else if (dim1 > 0 && dim2 > 0 && dim3 > 0 && dim4 > 0) {
      let isArrayCtor = valExprId != 0xffffffff && self.dae.getExprKind(valExprId) == ExprKind.ArrayCtor;
      let d1Count = isArrayCtor ? getArrayCtorCount(self.dae, valExprId) : 0;
      for (let i: u32 = 1; i <= dim1; i++) {
        let m2ExprId = isArrayCtor && (i - 1) < d1Count
          ? getArrayCtorElement(self.dae, valExprId, i - 1)
          : valExprId;
        let isM2Ctor = m2ExprId != 0xffffffff && self.dae.getExprKind(m2ExprId) == ExprKind.ArrayCtor;
        let d2Count = isM2Ctor ? getArrayCtorCount(self.dae, m2ExprId) : 0;
        for (let j: u32 = 1; j <= dim2; j++) {
          let m3ExprId = isM2Ctor && (j - 1) < d2Count
            ? getArrayCtorElement(self.dae, m2ExprId, j - 1)
            : m2ExprId;
          let isM3Ctor = m3ExprId != 0xffffffff && self.dae.getExprKind(m3ExprId) == ExprKind.ArrayCtor;
          let d3Count = isM3Ctor ? getArrayCtorCount(self.dae, m3ExprId) : 0;
          for (let k: u32 = 1; k <= dim3; k++) {
            let prefix3DId = concatArrayIndex3D(pool, fullVarNameId, i, j, k);
            let rowExprId = isM3Ctor && (k - 1) < d3Count
              ? getArrayCtorElement(self.dae, m3ExprId, k - 1)
              : m3ExprId;
            let isRowCtor = rowExprId != 0xffffffff && self.dae.getExprKind(rowExprId) == ExprKind.ArrayCtor;
            let d4Count = isRowCtor ? getArrayCtorCount(self.dae, rowExprId) : 0;
            for (let l: u32 = 1; l <= dim4; l++) {
              let elemNameId = concatArrayIndex1D(pool, prefix3DId, l);
              let elemExprId = isRowCtor && (l - 1) < d4Count
                ? getArrayCtorElement(self.dae, rowExprId, l - 1)
                : rowExprId;
              let elemStartId = sliceAttrExpr1D(self.dae, sliceAttrExpr3D(self.dae, declStartId, i - 1, j - 1, k - 1), l - 1);
              let elemFixedId = sliceAttrExpr1D(self.dae, sliceAttrExpr3D(self.dae, declFixedId, i - 1, j - 1, k - 1), l - 1);
              let elemMinId = sliceAttrExpr1D(self.dae, sliceAttrExpr3D(self.dae, declMinId, i - 1, j - 1, k - 1), l - 1);
              let elemMaxId = sliceAttrExpr1D(self.dae, sliceAttrExpr3D(self.dae, declMaxId, i - 1, j - 1, k - 1), l - 1);
              let elemNominalId = sliceAttrExpr1D(self.dae, sliceAttrExpr3D(self.dae, declNominalId, i - 1, j - 1, k - 1), l - 1);
              let elemDisplayUnitId = sliceAttrExpr1D(self.dae, sliceAttrExpr3D(self.dae, declDisplayUnitId, i - 1, j - 1, k - 1), l - 1);
              let elemQuantityId = sliceAttrExpr1D(self.dae, sliceAttrExpr3D(self.dae, declQuantityId, i - 1, j - 1, k - 1), l - 1);

              let isParamOrConst = variability == (Variability.Parameter as i32) || variability == (Variability.Constant as i32);
              let elemStartVal: f64 = 0.0;
              if (elemStartId != 0xffffffff) {
                let ek = self.dae.getExprKind(elemStartId);
                if (ek == (ExprKind.RealLiteral as i32)) {
                  elemStartVal = self.dae.getExprRealValue(elemStartId);
                } else if (ek == (ExprKind.IntLiteral as i32)) {
                  elemStartVal = self.dae.getExprData().get(elemStartId * EXPR_STRIDE + EXPR_DATA1) as f64;
                }
              } else if (elemExprId != 0xffffffff && isParamOrConst) {
                let ek = self.dae.getExprKind(elemExprId);
                if (ek == (ExprKind.RealLiteral as i32)) {
                  elemStartVal = self.dae.getExprRealValue(elemExprId);
                } else if (ek == (ExprKind.IntLiteral as i32)) {
                  elemStartVal = self.dae.getExprData().get(elemExprId * EXPR_STRIDE + EXPR_DATA1) as f64;
                }
              }
              let elemVarIdx = self.dae.addVariable(elemNameId, varType, variability, effectiveCausality, elemStartVal, varFlags);
              if (elemExprId != 0xffffffff && setElemBinding) {
                self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Binding as u32, elemExprId);
              }
              if (elemStartId != 0xffffffff) {
                self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Start as u32, elemStartId);
              } else if (elemExprId != 0xffffffff && isParamOrConst) {
                self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Start as u32, elemExprId);
              }
              if (elemFixedId != 0xffffffff) {
                self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Fixed as u32, elemFixedId);
              }
              if (elemMinId != 0xffffffff) {
                self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Min as u32, elemMinId);
              }
              if (elemMaxId != 0xffffffff) {
                self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Max as u32, elemMaxId);
              }
              if (elemNominalId != 0xffffffff) {
                self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Nominal as u32, elemNominalId);
              }
              if (elemDisplayUnitId != 0xffffffff) {
                self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.DisplayUnit as u32, elemDisplayUnitId);
              }
              if (subtypeUnitId != 0xffffffff) {
                self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Unit as u32, subtypeUnitId);
              }
              if (elemQuantityId != 0xffffffff) {
                self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Quantity as u32, elemQuantityId);
              }
              if (declDescId != 0xffffffff) {
                self.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Description as u32, declDescId);
              }
              count++;
            }
          }
        }
      }
    } else {
      let isParamOrConst = variability == (Variability.Parameter as i32) || variability == (Variability.Constant as i32);
      let varIdx = self.dae.addVariable(fullVarNameId, varType, variability, effectiveCausality, (isParamOrConst || declStartId != 0xffffffff) ? startVal : 0.0, varFlags);
      if (valExprId != 0xffffffff) {
        self.dae.setVarAttrExpr(varIdx, VarAttrKind.Binding as u32, valExprId);
      }
      if (declStartId != 0xffffffff) {
        self.dae.setVarAttrExpr(varIdx, VarAttrKind.Start as u32, declStartId);
      } else if (valExprId != 0xffffffff && isParamOrConst) {
        self.dae.setVarAttrExpr(varIdx, VarAttrKind.Start as u32, valExprId);
      }
      if (declFixedId != 0xffffffff) {
        self.dae.setVarAttrExpr(varIdx, VarAttrKind.Fixed as u32, declFixedId);
      }
      if (declMinId != 0xffffffff) {
        self.dae.setVarAttrExpr(varIdx, VarAttrKind.Min as u32, declMinId);
      }
      if (declMaxId != 0xffffffff) {
        self.dae.setVarAttrExpr(varIdx, VarAttrKind.Max as u32, declMaxId);
      }
      if (declNominalId != 0xffffffff) {
        self.dae.setVarAttrExpr(varIdx, VarAttrKind.Nominal as u32, declNominalId);
      }
      if (declDisplayUnitId != 0xffffffff) {
        self.dae.setVarAttrExpr(varIdx, VarAttrKind.DisplayUnit as u32, declDisplayUnitId);
      }
      if (subtypeUnitId != 0xffffffff) {
        self.dae.setVarAttrExpr(varIdx, VarAttrKind.Unit as u32, subtypeUnitId);
      }
      if (declQuantityId != 0xffffffff) {
        self.dae.setVarAttrExpr(varIdx, VarAttrKind.Quantity as u32, declQuantityId);
      }
      if (declDescId != 0xffffffff) {
        self.dae.setVarAttrExpr(varIdx, VarAttrKind.Description as u32, declDescId);
      }
      count++;
    }

    if (dim1 > 0 && valExprId != 0xffffffff && !setElemBinding) {
      let lhsNameExpr = self.dae.addExpression(ExprKind.Name, fullVarNameId);
      let pIdx = self.pendingArrayCount++;
      self.pendingArrayLhs.set(pIdx, lhsNameExpr);
      self.pendingArrayRhs.set(pIdx, valExprId);
    }
  } else if (typeNameId != 0) {
    return ki_instantiateCompositeDeclaration(
      self,
      declLoc,
      variability,
      causality,
      varFlags,
      typeNameId,
      origTypeNameId,
      dim1,
      dim2,
      dim3,
      dim4,
      prefixPathId,
      fullVarNameId,
      compNameId,
      modLoc,
      valExprId,
      isTopLevelInterface,
      parentCausality,
      isAutoOuterAtRoot,
      complexCanonTypeId,
      pool,
    );
  }

  return count;
}

