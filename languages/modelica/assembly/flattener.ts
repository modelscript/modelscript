// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { DaeBuilder, ExprAccessor } from "./dae";
import { ModificationEnvironment } from "./flattener/modifications";
import { ModelicaFlattener } from "./flattener/kernel";
import {
  getActiveFlattenerPtr,
  setActiveFlattenerPtr,
  setOmcNewInst,
  setUseLocalDirection,
} from "./flattener/state";

export {
  FLAG_MOD_FINAL,
  FLAG_MOD_EACH,
  FLAG_MOD_REDECLARE,
  FLAG_MOD_REPLACEABLE,
  FLAG_VAR_REMOVED,
  FLAG_VAR_PROTECTED,
  FLAG_VAR_FINAL,
  FLAG_VAR_VIRTUAL,
  FLAG_VAR_EVALUATE,
} from "./flattener/constants";

export {
  locMake,
  locPtr,
  locOffset,
  locIsNull,
  locPad,
  locLen,
  locByteLen,
  locType,
  locBytes,
  locFirstChild,
  locNextSibling,
  locMakeRoot,
  locIntern,
  locInternCompact,
  locMatches,
  locStartsWith,
  locParseInt,
  locParseReal,
  locHasDotOrExp,
  locChild,
  locChildCount,
  locNonEmptyChildCount,
  locFirstNonEmptyChild,
  locLastNonEmptyChild,
  locNextNonEmptySibling,
  locFindChild,
  locFindDescendant,
  locFindLastDescendant,
  locFindMatchingDescendant,
} from "./flattener/cst";

export {
  getArrayCtorElement,
  getArrayCtorCount,
  isRank2ArrayCtor,
  isRank1ArrayCtor,
  sliceAttrCallExpr,
  sliceAttrExpr1D,
  sliceAttrExpr2D,
  sliceAttrExpr3D,
  collectAllArrayCtorLeaves,
  addArrayCtorFromChunked,
  addArrayCtorFromStatic,
  expandColonToArrayCtor,
  resolveVarToArrayCtor,
  mapDerOverArrayCtor,
} from "./flattener/arrays";

export { poolMatchesSimple } from "./flattener/strings";

export {
  g_lastParsedDim3,
  g_lastParsedDim4,
  g_lastParsedNDims,
  g_hasExplicitZeroDim,
  g_isOmcNewInst,
  g_useLocalDirection,
  g_activeFlattenerPtr,
} from "./flattener/state";

// ─────────────────────────────────────────────────────────────────────────────
// C-Style WASM Bridge Exports
// ─────────────────────────────────────────────────────────────────────────────

export function flattener_create(daePtr: u32): u32 {
  let flattener = ModelicaFlattener.create(changetype<DaeBuilder>(daePtr));
  return changetype<usize>(flattener) as u32;
}

export function flattener_destroy(flattenerPtr: u32): void {
  if (flattenerPtr != 0) {
    changetype<ModelicaFlattener>(flattenerPtr).destroy();
  }
}

export function flattener_flattenEquationSection(flattenerPtr: u32, sectionNodePtr: u32, isInitial: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).flattenEquationSection(sectionNodePtr, isInitial == 1);
}

export function flattener_flattenInitialEquationSection(flattenerPtr: u32, sectionNodePtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).flattenInitialEquationSection(sectionNodePtr);
}

export function flattener_lowerExpr(flattenerPtr: u32, exprNodePtr: u32): u32 {
  if (flattenerPtr == 0) return 0xffffffff;
  return changetype<ModelicaFlattener>(flattenerPtr).exprVisitor.visit(exprNodePtr);
}

export function flattener_lowerExprLoc(flattenerPtr: u32, exprLoc: u64): u32 {
  if (flattenerPtr == 0) return 0xffffffff;
  return changetype<ModelicaFlattener>(flattenerPtr).exprVisitor.visitLoc(exprLoc);
}

export function flattener_addConnection(flattenerPtr: u32, p1VarId: u32, p2VarId: u32, isFlow: u32, isBoundary: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).addConnection(p1VarId, p2VarId, isFlow == 1, isBoundary == 1);
}

export function flattener_addStreamConnection(flattenerPtr: u32, h1VarId: u32, mdot1VarId: u32, h2VarId: u32, mdot2VarId: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).addStreamConnection(h1VarId, mdot1VarId, h2VarId, mdot2VarId);
}

export function flattener_connectPorts(flattenerPtr: u32, port1VarId: u32, port2VarId: u32, memberCount: u32, isBoundary: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).connectPorts(port1VarId, port2VarId, memberCount, isBoundary == 1);
}

export function flattener_finalizeConnections(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).finalizeConnections();
}

export function flattener_expandConnections(flattenerPtr: u32, omcCompatibility: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).expandConnections(omcCompatibility == 1);
}

export function flattener_findRoot(flattenerPtr: u32, varId: u32): u32 {
  if (flattenerPtr == 0) return varId;
  return changetype<ModelicaFlattener>(flattenerPtr).findRoot(varId);
}

export function flattener_unionSets(flattenerPtr: u32, v1: u32, v2: u32): void {
  if (flattenerPtr != 0) {
    changetype<ModelicaFlattener>(flattenerPtr).unionSets(v1, v2);
  }
}

export function flattener_getCardinality(flattenerPtr: u32, varId: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).getCardinality(varId);
}

export function flattener_getDebugVal(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let fl = changetype<ModelicaFlattener>(flattenerPtr);
  if (idx == 1) return fl.debugVal1;
  if (idx == 2) return fl.debugVal2;
  if (idx == 3) return fl.debugVal3;
  if (idx == 4) return fl.debugVal4;
  return 0;
}

export function flattener_getDebugField(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let fl = changetype<ModelicaFlattener>(flattenerPtr);
  if (idx < (fl.tempBuffer.length as u32)) {
    return fl.tempBuffer.get(idx);
  }
  return 0;
}

export function flattener_getDebugBufferLen(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).tempBuffer.length as u32;
}

export function flattener_expandConnector(flattenerPtr: u32, busVarId: u32, memberNameHash: u32, varType: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).expandConnector(busVarId, memberNameHash, varType);
}

export function flattener_flattenArrayComponent(flattenerPtr: u32, baseNameHash: u32, dim1: u32, dim2: u32, varType: u32, variability: u32, causality: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).flattenArrayComponent(baseNameHash, dim1, dim2, varType as u16, variability as u16, causality as u16);
}

export function flattener_registerInner(flattenerPtr: u32, nameHash: u32, varId: u32): void {
  if (flattenerPtr != 0) {
    changetype<ModelicaFlattener>(flattenerPtr).registerInner(nameHash, varId);
  }
}

export function flattener_resolveOuter(flattenerPtr: u32, nameHash: u32): u32 {
  if (flattenerPtr == 0) return 0xffffffff;
  return changetype<ModelicaFlattener>(flattenerPtr).resolveOuter(nameHash);
}

export function flattener_envCreate(parentPtr: u32): u32 {
  return ModificationEnvironment.create(parentPtr);
}

export function flattener_createEnv(parentPtr: u32): u32 {
  return ModificationEnvironment.create(parentPtr);
}

export function flattener_flattenClass(_flattenerPtr: u32, _classNodePtr: u32): u32 {
  return 0;
}

export function flattener_flattenClassWithMods(
  _flattenerPtr: u32,
  _classNodePtr: u32,
  _prefixPathId: u32,
  _envPtr: u32,
): u32 {
  return 0;
}

export function flattener_envBind(envPtr: u32, keyHash: u32, valExprId: u32, isFinal: u32, isEach: u32): void {
  if (envPtr != 0) {
    changetype<ModificationEnvironment>(envPtr).bind(keyHash, valExprId, isFinal == 1, isEach == 1);
  }
}

export function flattener_envBindNested(envPtr: u32, keyHash: u32, childEnvPtr: u32, isFinal: u32, isEach: u32): void {
  if (envPtr != 0) {
    changetype<ModificationEnvironment>(envPtr).bindNested(keyHash, childEnvPtr, isFinal == 1, isEach == 1);
  }
}

export function flattener_envBindRedeclare(envPtr: u32, keyHash: u32, newTypeHash: u32, valExprId: u32, isFinal: u32, isEach: u32): void {
  if (envPtr != 0) {
    changetype<ModificationEnvironment>(envPtr).bindRedeclare(keyHash, newTypeHash, valExprId, isFinal == 1, isEach == 1);
  }
}

export function flattener_envBindPath(flattenerPtr: u32, envPtr: u32, pathId: u32, valExprId: u32, isFinal: u32, isEach: u32): void {
  if (flattenerPtr != 0 && envPtr != 0) {
    let flattener = changetype<ModelicaFlattener>(flattenerPtr);
    let pool = flattener.dae.getStringPool();
    changetype<ModificationEnvironment>(envPtr).bindPath(pool, pathId, valExprId, isFinal == 1, isEach == 1);
  }
}

export function flattener_envBindRedeclarePath(flattenerPtr: u32, envPtr: u32, pathId: u32, newTypeHash: u32, valExprId: u32, isFinal: u32, isEach: u32): void {
  if (flattenerPtr != 0 && envPtr != 0) {
    let flattener = changetype<ModelicaFlattener>(flattenerPtr);
    let pool = flattener.dae.getStringPool();
    changetype<ModificationEnvironment>(envPtr).bindRedeclarePath(pool, pathId, newTypeHash, valExprId, isFinal == 1, isEach == 1);
  }
}

export function flattener_envLookup(envPtr: u32, keyHash: u32): u32 {
  if (envPtr == 0) return 0xffffffff;
  return changetype<ModificationEnvironment>(envPtr).lookup(keyHash);
}

export function flattener_envLookupNested(envPtr: u32, keyHash: u32): u32 {
  if (envPtr == 0) return 0;
  return changetype<ModificationEnvironment>(envPtr).lookupNested(keyHash);
}

export function flattener_envLookupRedeclare(envPtr: u32, keyHash: u32): u32 {
  if (envPtr == 0) return 0;
  return changetype<ModificationEnvironment>(envPtr).lookupRedeclare(keyHash);
}

export function flattener_envLookupFlags(envPtr: u32, keyHash: u32): u32 {
  if (envPtr == 0) return 0;
  return changetype<ModificationEnvironment>(envPtr).lookupFlags(keyHash);
}

export function flattener_envLookupPath(flattenerPtr: u32, envPtr: u32, pathId: u32): u32 {
  if (flattenerPtr == 0 || envPtr == 0) return 0xffffffff;
  let flattener = changetype<ModelicaFlattener>(flattenerPtr);
  let pool = flattener.dae.getStringPool();
  return changetype<ModificationEnvironment>(envPtr).lookupPath(pool, pathId);
}

export function flattener_envLookupNestedPath(flattenerPtr: u32, envPtr: u32, pathId: u32): u32 {
  if (flattenerPtr == 0 || envPtr == 0) return 0;
  let flattener = changetype<ModelicaFlattener>(flattenerPtr);
  let pool = flattener.dae.getStringPool();
  return changetype<ModificationEnvironment>(envPtr).lookupNestedPath(pool, pathId);
}

export function flattener_envLookupRedeclarePath(flattenerPtr: u32, envPtr: u32, pathId: u32): u32 {
  if (flattenerPtr == 0 || envPtr == 0) return 0;
  let flattener = changetype<ModelicaFlattener>(flattenerPtr);
  let pool = flattener.dae.getStringPool();
  return changetype<ModificationEnvironment>(envPtr).lookupRedeclarePath(pool, pathId);
}

export function flattener_envLookupWithEach(envPtr: u32, baseNameHash: u32, elementKeyHash: u32): u32 {
  if (envPtr == 0) return 0xffffffff;
  return changetype<ModificationEnvironment>(envPtr).lookupWithEach(baseNameHash, elementKeyHash);
}

export function flattener_envLookupNestedWithEach(envPtr: u32, baseNameHash: u32, elementKeyHash: u32): u32 {
  if (envPtr == 0) return 0;
  return changetype<ModificationEnvironment>(envPtr).lookupNestedWithEach(baseNameHash, elementKeyHash);
}

export function flattener_envMerge(targetEnvPtr: u32, otherEnvPtr: u32): void {
  if (targetEnvPtr != 0 && otherEnvPtr != 0) {
    changetype<ModificationEnvironment>(targetEnvPtr).merge(otherEnvPtr);
  }
}

export function flattener_scopePush(flattenerPtr: u32, scopeId: u32, envPtr: u32, prefixPathId: u32, flags: u32): void {
  if (flattenerPtr != 0) {
    changetype<ModelicaFlattener>(flattenerPtr).scopeStack.push(scopeId, envPtr, prefixPathId, flags);
  }
}

export function flattener_scopePop(flattenerPtr: u32): void {
  if (flattenerPtr != 0) {
    changetype<ModelicaFlattener>(flattenerPtr).scopeStack.pop();
  }
}

export function flattener_scopeCurrentScope(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).scopeStack.currentScopeId;
}

export function flattener_scopeCurrentEnv(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).scopeStack.currentEnvPtr;
}

export function flattener_scopeCurrentPrefix(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).scopeStack.currentPrefixPathId;
}

export function flattener_scopeLookup(flattenerPtr: u32, keyHash: u32): u32 {
  if (flattenerPtr == 0) return 0xffffffff;
  return changetype<ModelicaFlattener>(flattenerPtr).scopeStack.lookup(keyHash);
}

export function flattener_scopeLookupNested(flattenerPtr: u32, keyHash: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).scopeStack.lookupNested(keyHash);
}

export function flattener_scopeLookupRedeclare(flattenerPtr: u32, keyHash: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).scopeStack.lookupRedeclare(keyHash);
}

export function flattener_scopeLookupFlags(flattenerPtr: u32, keyHash: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).scopeStack.lookupFlags(keyHash);
}

export function flattener_instantiateClass(flattenerPtr: u32, classNodePtr: u32, prefixPathId: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).instantiateClass(classNodePtr, prefixPathId);
}

export function flattener_lowerAllClassEquations(flattenerPtr: u32, classNodePtr: u32, prefixPathId: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).lowerAllClassEquations(classNodePtr, prefixPathId);
}

export function flattener_flatten(flattenerPtr: u32, rootClassNodePtr: u32, programRootNodePtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let prev = getActiveFlattenerPtr();
  setActiveFlattenerPtr(flattenerPtr as usize);
  let res = changetype<ModelicaFlattener>(flattenerPtr).flatten(rootClassNodePtr, programRootNodePtr);
  setActiveFlattenerPtr(prev);
  return res;
}

export function flattener_getErrorCode(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).errorCode;
}

/** Start byte of the CST node that triggered the bail-out (0xffffffff if unknown). */
export function flattener_getErrorStartByte(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0xffffffff;
  return changetype<ModelicaFlattener>(flattenerPtr).errorStartByte;
}

/** End byte of the CST node that triggered the bail-out (0xffffffff if unknown). */
export function flattener_getErrorEndByte(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0xffffffff;
  return changetype<ModelicaFlattener>(flattenerPtr).errorEndByte;
}

export function flattener_getAlgorithmSectionCount(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).algSectionCount;
}

export function flattener_getAlgorithmSectionStart(flattenerPtr: u32, index: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).algSections.get(index * 3);
}

export function flattener_getAlgorithmSectionLength(flattenerPtr: u32, index: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).algSections.get(index * 3 + 1);
}

export function flattener_getAlgorithmSectionIsInitial(flattenerPtr: u32, index: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).algSections.get(index * 3 + 2);
}

export function flattener_getExpandableBusCount(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).expandableBusCount;
}

export function flattener_getExpandableBus(flattenerPtr: u32, index: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let flattener = changetype<ModelicaFlattener>(flattenerPtr);
  if (index >= flattener.expandableBusCount) return 0;
  return flattener.expandableBuses.get(index);
}

export function flattener_getDisabledCount(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).disabledCount;
}

export function flattener_getDisabledNameId(flattenerPtr: u32, index: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let fl = changetype<ModelicaFlattener>(flattenerPtr);
  if (index >= fl.disabledCount) return 0;
  return fl.disabledNames.get(index);
}

export function flattener_getWhenRecordCount(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).whenRecordCount;
}

export function flattener_getWhenRecordLength(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).whenRecords.length;
}

export function flattener_getWhenRecordData(flattenerPtr: u32, idx: u32): i32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).whenRecords.get(idx);
}

export function flattener_getEqDescCount(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).eqDescCount;
}

export function flattener_getEqDescEqIdx(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let fl = changetype<ModelicaFlattener>(flattenerPtr);
  if (idx >= fl.eqDescCount) return 0;
  return fl.eqDescIndices.get(idx);
}

export function flattener_getEqDescStrId(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let fl = changetype<ModelicaFlattener>(flattenerPtr);
  if (idx >= fl.eqDescCount) return 0;
  return fl.eqDescStrIds.get(idx);
}

export function flattener_getIfRecordCount(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).ifRecordCount;
}

export function flattener_getIfRecordLength(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).ifRecords.length;
}

export function flattener_getIfRecordData(flattenerPtr: u32, idx: u32): i32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).ifRecords.get(idx);
}

export function flattener_registerScopeResolution(flattenerPtr: u32, scopeClassNodePtr: u32, nameId: u32, targetClassNodePtr: u32, targetOffset: u32): void {
  if (flattenerPtr == 0) return;
  changetype<ModelicaFlattener>(flattenerPtr).registerScopeResolution(scopeClassNodePtr, nameId, targetClassNodePtr, targetOffset);
}

export function flattener_clearScopeResolutions(flattenerPtr: u32): void {
  if (flattenerPtr == 0) return;
  changetype<ModelicaFlattener>(flattenerPtr).clearScopeResolutions();
}

export function flattener_registerEnumLiteral(flattenerPtr: u32, nameId: u32, ordinal: u32, fullPathId: u32): void {
  if (flattenerPtr == 0) return;
  changetype<ModelicaFlattener>(flattenerPtr).registerEnumLiteral(nameId, ordinal, fullPathId);
}

export function flattener_clearEnumLiterals(flattenerPtr: u32): void {
  if (flattenerPtr == 0) return;
  changetype<ModelicaFlattener>(flattenerPtr).clearEnumLiterals();
}

export function flattener_registerScopeConstReal(flattenerPtr: u32, scopeClassNodePtr: u32, nameId: u32, value: f64): void {
  if (flattenerPtr == 0) return;
  changetype<ModelicaFlattener>(flattenerPtr).registerScopeConstReal(scopeClassNodePtr, nameId, value);
}

export function flattener_setOmcCompatibility(flattenerPtr: u32, omc: u32): void {
  if (flattenerPtr == 0) return;
  let mode = omc & 3;
  changetype<ModelicaFlattener>(flattenerPtr).isOmcCompatibility = (mode != 0);
  setOmcNewInst((mode == 2));
  setUseLocalDirection((omc & 4) != 0);
}

export function flattener_getArrayCount(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).arrayCount;
}

export function flattener_getArrayName(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let f = changetype<ModelicaFlattener>(flattenerPtr);
  if (idx >= f.arrayCount) return 0;
  return f.arrayNames.get(idx);
}

export function flattener_getArrayDim1(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let f = changetype<ModelicaFlattener>(flattenerPtr);
  if (idx >= f.arrayCount) return 0;
  return f.arrayDim1.get(idx);
}

export function flattener_getArrayDim2(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let f = changetype<ModelicaFlattener>(flattenerPtr);
  if (idx >= f.arrayCount) return 0;
  return f.arrayDim2.get(idx);
}

export function flattener_getArrayDim3(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let f = changetype<ModelicaFlattener>(flattenerPtr);
  if (idx >= f.arrayCount) return 0;
  return f.arrayDim3.get(idx);
}

export function flattener_getArrayDim4(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let f = changetype<ModelicaFlattener>(flattenerPtr);
  if (idx >= f.arrayCount) return 0;
  return f.arrayDim4.get(idx);
}

export function flattener_getArrayDim(flattenerPtr: u32, idx: u32, dim: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let f = changetype<ModelicaFlattener>(flattenerPtr);
  if (idx >= f.arrayCount) return 0;
  if (dim == 1) return f.arrayDim1.get(idx);
  if (dim == 2) return f.arrayDim2.get(idx);
  if (dim == 3) return f.arrayDim3.get(idx);
  if (dim == 4) return f.arrayDim4.get(idx);
  return 0;
}

export function flattener_getArrayNDims(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let f = changetype<ModelicaFlattener>(flattenerPtr);
  if (idx >= f.arrayCount) return 0;
  return f.arrayNDims.get(idx);
}

export function flattener_getInnerRegCount(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).innerRegCount;
}

export function flattener_getOuterMapCount(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).outerMapCount;
}

export function flattener_getOuterPath(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).outerPaths.get(idx);
}

export function flattener_getTargetInnerPath(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).targetInnerPaths.get(idx);
}

export function flattener_getInnerName(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).innerNames.get(idx);
}

export function flattener_getInnerScope(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).innerScopePrefixes.get(idx);
}

export function flattener_getInnerFullPath(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).innerFullPaths.get(idx);
}

export function flattener_setExprLeft(daePtr: u32, exprId: u32, leftVal: u32): void {
  if (daePtr == 0) return;
  let d = changetype<DaeBuilder>(daePtr);
  if (exprId >= d.exprCount) return;
  ExprAccessor.at(d.getExprData(), exprId).left = leftVal;
}

export function flattener_getBrokenOcConnCount(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).brokenOcConnCount;
}

export function flattener_isNodeSelectedRoot(flattenerPtr: u32, nameId: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).selectedRoots.has(nameId) ? 1 : 0;
}

export function flattener_registerCanonicalName(flattenerPtr: u32, targetPtr: u32, canonFqnId: u32): void {
  if (flattenerPtr == 0) return;
  changetype<ModelicaFlattener>(flattenerPtr).registerCanonicalName(targetPtr, canonFqnId);
}

export function flattener_registerComplexType(flattenerPtr: u32, typeId: u32): void {
  if (flattenerPtr == 0) return;
  changetype<ModelicaFlattener>(flattenerPtr).registerComplexType(typeId);
}

export function flattener_getOcRootCount(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).ocRootCount;
}

export function flattener_getOcRoot(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let f = changetype<ModelicaFlattener>(flattenerPtr);
  return idx < f.ocRootCount ? f.ocRoots.get(idx) : 0;
}

export function flattener_getOcPotentialRootCount(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).ocPotentialRootCount;
}

export function flattener_getOcPotentialRoot(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let f = changetype<ModelicaFlattener>(flattenerPtr);
  return idx < f.ocPotentialRootCount ? f.ocPotentialRoots.get(idx) : 0;
}

export function flattener_getOcPotentialRootPrio(flattenerPtr: u32, idx: u32): i32 {
  if (flattenerPtr == 0) return 0;
  let f = changetype<ModelicaFlattener>(flattenerPtr);
  return idx < f.ocPotentialRootCount ? f.ocPotentialRootPrios.get(idx) : 0;
}

export function flattener_getOcBranchCount(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).ocBranchCount;
}

export function flattener_getOcBranchA(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let f = changetype<ModelicaFlattener>(flattenerPtr);
  return idx < f.ocBranchCount ? f.ocBranchA.get(idx) : 0;
}

export function flattener_getOcBranchB(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let f = changetype<ModelicaFlattener>(flattenerPtr);
  return idx < f.ocBranchCount ? f.ocBranchB.get(idx) : 0;
}

export function flattener_getOcQueriedRootCount(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).ocQueriedRootCount;
}

export function flattener_getOcQueriedRoot(flattenerPtr: u32, idx: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let f = changetype<ModelicaFlattener>(flattenerPtr);
  return idx < f.ocQueriedRootCount ? f.ocQueriedRoots.get(idx) : 0;
}

export function flattener_allocSourceBuffer(flattenerPtr: u32, totalBytes: u32, encoding: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ModelicaFlattener>(flattenerPtr).allocSourceBuffer(totalBytes, encoding);
}

export function flattener_clearSourceBuffer(flattenerPtr: u32): void {
  if (flattenerPtr == 0) return;
  changetype<ModelicaFlattener>(flattenerPtr).clearSourceBuffer();
}
