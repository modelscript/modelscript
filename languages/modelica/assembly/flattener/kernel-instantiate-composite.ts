// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  Variability,
  Causality,
  EqKind,
  ExprKind,
  VarAttrKind,
  FLAG_VAR_FLOW,
  FLAG_VAR_STREAM,
  VarAccessor,
} from "../dae";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import {
  FLAG_VAR_PROTECTED,
  FLAG_VAR_FINAL,
  FLAG_VAR_EVALUATE,
  WasmBailReason,
} from "./constants";
import { isOmcNewInst } from "./state";
import { internStaticString, concatArrayIndex1D, concatArrayIndex2D, getPathLastPart } from "./strings";
import { locIsNull, locFindDescendant } from "./cst";
import { getArrayCtorElement, getArrayCtorCount } from "./arrays";
import {
  getClassNameIdLoc,
  isConnectorClassLoc,
  isRecordClassLoc,
  isExpandableConnectorClassLoc,
} from "./cst-lookup";
import {
  findClassModificationLoc,
  populateEnvFromClassModLoc,
  findElementModClassModLoc,
  ModificationEnvironment,
  ScopeStack,
} from "./modifications";
import { ModelicaFlattener } from "./kernel";

export function ki_instantiateCompositeDeclaration(
  self: ModelicaFlattener,
  declLoc: u64,
  variability: i32,
  causality: i32,
  varFlags: i32,
  typeNameId: u32,
  origTypeNameId: u32,
  dim1: u32,
  dim2: u32,
  dim3: u32,
  dim4: u32,
  prefixPathId: u32,
  fullVarNameId: u32,
  compNameId: u32,
  modLoc: u64,
  valExprId: u32,
  isTopLevelInterface: boolean,
  parentCausality: i32,
  isAutoOuterAtRoot: boolean,
  complexCanonTypeId: u32,
  pool: ArenaStringPool,
): u32 {
  let count: u32 = 0;
    let subClassLoc: u64 = self.findClassLoc(self.currentClassLoc, typeNameId, pool);
    if (locIsNull(subClassLoc) && typeNameId == internStaticString(pool, "Complex")) {
      subClassLoc = self.findClassLoc(self.rootProgramLoc, typeNameId, pool);
    }
    if (!locIsNull(subClassLoc)) {
      let isConn = isConnectorClassLoc(subClassLoc);
      let isRec = isRecordClassLoc(subClassLoc);
      let isExpandable = isExpandableConnectorClassLoc(subClassLoc, self.rootProgramLoc, pool);
      if (isExpandable) {
        if (dim1 > 0 && dim2 == 0) {
          for (let i: u32 = 1; i <= dim1; i++) {
            let subPrefix = concatArrayIndex1D(pool, fullVarNameId, i);
            self.registerExpandableBus(subPrefix);
          }
        } else {
          self.registerExpandableBus(fullVarNameId);
        }
      }
      let nextIsTopLevelInterface = false;
      let nextParentCausality = Causality.Local;
      if (prefixPathId == 0) {
        if (isConn) {
          nextIsTopLevelInterface = true;
          nextParentCausality = causality;
        } else if (isRec && causality != (Causality.Local as i32)) {
          nextIsTopLevelInterface = true;
          nextParentCausality = causality;
        }
      } else if (isTopLevelInterface) {
        if (isConn) {
          nextIsTopLevelInterface = true;
        } else if (isRec && parentCausality != (Causality.Local as i32)) {
          nextIsTopLevelInterface = true;
          nextParentCausality = parentCausality;
        }
      }

      if (valExprId != 0xffffffff && !isRec) {
        self.setErrorAt(WasmBailReason.BindingExpr, declLoc);
        return 0;
      }
      let subEnvPtr: u32 = 0;
      if (origTypeNameId != 0 && origTypeNameId != typeNameId) {
        subEnvPtr = self.applyRedeclareShortMods(origTypeNameId, typeNameId, subEnvPtr, pool);
      }
      let classModLoc = findClassModificationLoc(modLoc);
      if (!locIsNull(classModLoc)) {
        if (subEnvPtr == 0) {
          subEnvPtr = ModificationEnvironment.create(0);
        }
        populateEnvFromClassModLoc(subEnvPtr, classModLoc, pool, self.exprVisitor);
      }
      if (self.curConstrainingModLoc != 0) {
        if (subEnvPtr == 0) {
          subEnvPtr = ModificationEnvironment.create(0);
        }
        populateEnvFromClassModLoc(subEnvPtr, self.curConstrainingModLoc, pool, self.exprVisitor, true);
      }
      if (!locIsNull(self.currentClassLoc) && typeNameId != 0) {
        let extLoc = locFindDescendant(self.currentClassLoc, SyntaxType.EXTENDS_CLAUSE);
        if (!locIsNull(extLoc)) {
          let extModLoc = findClassModificationLoc(extLoc);
          if (!locIsNull(extModLoc)) {
            let nestedTypeModLoc = findElementModClassModLoc(extModLoc, typeNameId, pool);
            if (!locIsNull(nestedTypeModLoc)) {
              if (subEnvPtr == 0) {
                subEnvPtr = ModificationEnvironment.create(0);
              }
              populateEnvFromClassModLoc(subEnvPtr, nestedTypeModLoc, pool, self.exprVisitor, true);
            }
          }
        }
      }
      let recCallEquation = false;
      if (isRec && valExprId != 0xffffffff && dim1 == 0) {
        if (subEnvPtr == 0) {
          subEnvPtr = ModificationEnvironment.create(0);
        }
        let resolvedRecBinding = self.populateEnvFromRecordBinding(changetype<ModificationEnvironment>(subEnvPtr), subClassLoc, valExprId, declLoc, modLoc, pool);
        if (!resolvedRecBinding) {
          recCallEquation = true;
        }
      }
      if (self.scopeStackPtr != 0) {
        let ssScope = changetype<ScopeStack>(self.scopeStackPtr);
        if (origTypeNameId != 0 && origTypeNameId != typeNameId) {
          let origTypeEnv = ssScope.lookupNested(origTypeNameId);
          if (origTypeEnv == 0) {
            origTypeEnv = ssScope.lookupNestedPath(pool, origTypeNameId);
          }
          if (origTypeEnv != 0) {
            if (subEnvPtr == 0) {
              subEnvPtr = ModificationEnvironment.create(0);
            }
            changetype<ModificationEnvironment>(subEnvPtr).mergeDefaultsFrom(changetype<ModificationEnvironment>(origTypeEnv));
          }
        }
        let typeEnv = ssScope.lookupNested(typeNameId);
        if (typeEnv == 0) {
          typeEnv = ssScope.lookupNestedPath(pool, typeNameId);
        }
        if (typeEnv != 0) {
          if (subEnvPtr == 0) {
            subEnvPtr = ModificationEnvironment.create(0);
          }
          changetype<ModificationEnvironment>(subEnvPtr).mergeDefaultsFrom(changetype<ModificationEnvironment>(typeEnv));
        }
        let outerChildEnv = ssScope.lookupNestedCurrentPrefix(compNameId);
        if (outerChildEnv == 0 && prefixPathId != 0) {
          outerChildEnv = ssScope.lookupNestedRootPath(pool, fullVarNameId);
        }
        if (outerChildEnv != 0) {
          if (subEnvPtr == 0) {
            subEnvPtr = ModificationEnvironment.create(0);
          }
          if (isRec && valExprId != 0xffffffff) {
            changetype<ModificationEnvironment>(subEnvPtr).mergeDefaultsFrom(changetype<ModificationEnvironment>(outerChildEnv));
          } else {
            changetype<ModificationEnvironment>(subEnvPtr).mergeFrom(changetype<ModificationEnvironment>(outerChildEnv));
          }
        }
      }
      let isCompProtected = (varFlags & FLAG_VAR_PROTECTED) != 0;
      if (dim1 > 0) {
        self.registerArrayShape(fullVarNameId, dim1, dim2, dim3, 0, dim4);
        if (prefixPathId != 0) {
          self.registerArrayShape(compNameId, dim1, dim2, dim3, 0, dim4);
        }
      }
      let prevParentFlowFlags = self.parentFlowFlags;
      if (isConnectorClassLoc(self.currentClassLoc) || (isOmcNewInst() && isConnectorClassLoc(subClassLoc))) {
        self.parentFlowFlags |= varFlags & (FLAG_VAR_FLOW | FLAG_VAR_STREAM);
      }
      let connVarStart = self.dae.varCount;
      let recArrayCallEq = false;
      if (isRec && dim1 > 0 && valExprId != 0xffffffff && self.dae.getExprKind(valExprId) == ExprKind.Call) {
        let callFnId = self.dae.getExprData1(valExprId);
        let fnClsLoc = self.findClassLoc(self.currentClassLoc, callFnId, pool);
        if (locIsNull(fnClsLoc)) fnClsLoc = self.findClassLoc(self.rootProgramLoc, callFnId, pool);
        let resRecCls = self.resolveRecordClassLoc(subClassLoc, pool);
        let resFnCls = self.resolveRecordClassLoc(fnClsLoc, pool);
        let isCallRecCtor = (
          resFnCls == resRecCls ||
          self.isClassDerivedFrom(resFnCls, resRecCls, pool) ||
          (!locIsNull(resFnCls) && isRecordClassLoc(resFnCls)) ||
          (!locIsNull(fnClsLoc) && isRecordClassLoc(fnClsLoc)) ||
          (locIsNull(fnClsLoc) && !locIsNull(resRecCls) && getPathLastPart(pool, callFnId) == getClassNameIdLoc(pool, resRecCls))
        );
        if (!isCallRecCtor) recArrayCallEq = true;
      }
      let elemRecTypeId: u32 = (self.componentTypesPtr != 0 && self.componentTypes.has(fullVarNameId))
        ? (self.componentTypes.get(fullVarNameId) as u32)
        : (complexCanonTypeId != 0 ? complexCanonTypeId : typeNameId);
      if (dim1 > 0 && dim2 == 0) {
        for (let i: u32 = 1; i <= dim1; i++) {
          let elemWatermark = ModificationEnvironment.getWatermark();
          let subPrefix = concatArrayIndex1D(pool, fullVarNameId, i);
          if (self.componentTypesPtr != 0 && elemRecTypeId != 0) {
            self.componentTypes.set(subPrefix, elemRecTypeId);
          }
          let elemEnvPtr = subEnvPtr != 0 ? self.sliceEnvForArrayElem1D(subEnvPtr, i, prefixPathId, pool) : 0;
          let elemRecEqExpr: u32 = 0xffffffff;
          if (isRec && valExprId != 0xffffffff && !recArrayCallEq) {
            if (elemEnvPtr == 0 || elemEnvPtr == subEnvPtr) {
              elemEnvPtr = ModificationEnvironment.create(0);
              if (subEnvPtr != 0) {
                changetype<ModificationEnvironment>(elemEnvPtr).mergeFrom(changetype<ModificationEnvironment>(subEnvPtr));
              }
            }
            let k = self.dae.getExprKind(valExprId);
            if (k == ExprKind.ArrayCtor) {
              let ctorCount = getArrayCtorCount(self.dae, valExprId);
              if (i <= ctorCount) {
                let slicedVal = getArrayCtorElement(self.dae, valExprId, i - 1);
                if (!self.populateEnvFromRecordBinding(changetype<ModificationEnvironment>(elemEnvPtr), subClassLoc, slicedVal, declLoc, modLoc, pool)) {
                  elemRecEqExpr = slicedVal;
                }
              }
            } else if (k == ExprKind.Name) {
              let srcArrayNameId = self.dae.getExprData1(valExprId);
              let elemSrcNameId = concatArrayIndex1D(pool, srcArrayNameId, i);
              let elemValExprId = self.dae.addExpression(ExprKind.Name, elemSrcNameId);
              if (!self.populateEnvFromRecordBinding(changetype<ModificationEnvironment>(elemEnvPtr), subClassLoc, elemValExprId, declLoc, modLoc, pool)) {
                elemRecEqExpr = elemValExprId;
              }
            } else if (k == ExprKind.Call) {
              let fnNameId = self.dae.getExprData1(valExprId);
              let argCount = self.dae.getExprRight(valExprId);
              let aStart = self.tempBuffer.length;
              for (let a: u32 = 0; a < argCount; a++) {
                let aExprId = self.dae.getCallArgExprId(valExprId, a);
                let slicedArg = aExprId;
                if (aExprId != 0xffffffff && self.dae.getExprKind(aExprId) == ExprKind.ArrayCtor) {
                  let cCount = getArrayCtorCount(self.dae, aExprId);
                  if (i <= cCount) {
                    slicedArg = getArrayCtorElement(self.dae, aExprId, i - 1);
                  }
                }
                self.tempBuffer.push(slicedArg);
              }
              let slicedCallId = self.dae.addExpression(ExprKind.Call, fnNameId, argCount > 0 ? self.tempBuffer.get(aStart) : 0xffffffff, argCount);
              for (let a: u32 = 1; a < argCount; a++) {
                self.dae.addExpression(ExprKind.Tuple, 0, self.tempBuffer.get(aStart + a), 0);
              }
              self.tempBuffer.length = aStart;
              if (!self.populateEnvFromRecordBinding(changetype<ModificationEnvironment>(elemEnvPtr), subClassLoc, slicedCallId, declLoc, modLoc, pool)) {
                elemRecEqExpr = slicedCallId;
              }
            }
          }
          let varStartIdx = self.dae.varCount;
          self.scopeStack.push(0, elemEnvPtr, subPrefix, 0);
          count += self.instantiateClassLoc(subClassLoc, subPrefix, nextIsTopLevelInterface, nextParentCausality, isCompProtected);
          self.scopeStack.pop();
          ModificationEnvironment.restoreWatermark(elemWatermark);
          let varEndIdx = self.dae.varCount;
          if (isRec) {
            if (variability == (Variability.Constant as i32)) {
              for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                let vAcc = VarAccessor.at(self.dae.getVarData(), v);
                vAcc.variability = Variability.Constant as i32;
                if ((varFlags & FLAG_VAR_FINAL) != 0) vAcc.setFlag(FLAG_VAR_FINAL);
              }
            } else if (variability == (Variability.Parameter as i32)) {
              let propFlags = varFlags & (FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
              for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                let vAcc = VarAccessor.at(self.dae.getVarData(), v);
                if (vAcc.variability == (Variability.Continuous as i32) || vAcc.variability == (Variability.Discrete as i32)) {
                  vAcc.variability = Variability.Parameter as i32;
                }
                if (propFlags != 0 && vAcc.variability == (Variability.Parameter as i32)) vAcc.setFlag(propFlags);
              }
            } else if (variability == (Variability.Discrete as i32)) {
              for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                let vAcc = VarAccessor.at(self.dae.getVarData(), v);
                if (vAcc.variability == (Variability.Continuous as i32)) {
                  vAcc.variability = Variability.Discrete as i32;
                }
              }
            } else {
              for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                let vVar = VarAccessor.at(self.dae.getVarData(), v).variability;
                if (vVar == (Variability.Continuous as i32) || vVar == (Variability.Discrete as i32)) {
                  let bExpr = self.dae.getVarAttrExpr(v, VarAttrKind.Binding as u32);
                  if (bExpr != 0xffffffff && (self.isOmcCompatibility ? self.exprContainsTime(bExpr, pool) : self.exprDependsOnContinuous(bExpr, pool))) {
                    self.dae.setVarAttrExpr(v, VarAttrKind.Binding as u32, 0xffffffff);
                    let lhsNameExpr = self.dae.addExpression(ExprKind.Name, self.dae.getVarNameId(v));
                    self.dae.addEquation(EqKind.Simple, lhsNameExpr, bExpr, 0);
                  }
                }
              }
            }
          }
          if (elemRecEqExpr != 0xffffffff) {
            self.emitExpandedEquation(self.dae.addExpression(ExprKind.Name, subPrefix), elemRecEqExpr, false);
          }
        }
        if (recArrayCallEq) {
          let lhsNameExpr = self.dae.addExpression(ExprKind.Name, fullVarNameId);
          if (
            self.isOmcCompatibility &&
            isOmcNewInst() &&
            self.isComplexComponent(concatArrayIndex1D(pool, fullVarNameId, 1)) &&
            self.dae.getExprKind(valExprId) == ExprKind.Call
          ) {
            let pIdx = self.pendingArrayCount++;
            self.pendingArrayLhs.set(pIdx, lhsNameExpr);
            self.pendingArrayRhs.set(pIdx, valExprId);
          } else {
            self.dae.addEquation(EqKind.Simple, lhsNameExpr, valExprId, 0);
          }
        }
      } else if (dim1 > 0 && dim2 > 0) {
        for (let i: u32 = 1; i <= dim1; i++) {
          for (let j: u32 = 1; j <= dim2; j++) {
            let elemWatermark = ModificationEnvironment.getWatermark();
            let subPrefix = concatArrayIndex2D(pool, fullVarNameId, i, j);
            if (self.componentTypesPtr != 0 && elemRecTypeId != 0) {
              self.componentTypes.set(subPrefix, elemRecTypeId);
            }
            let elemEnvPtr = subEnvPtr != 0 ? self.sliceEnvForArrayElem2D(subEnvPtr, i, j, dim2, prefixPathId, pool) : 0;
            let elemRecEqExpr: u32 = 0xffffffff;
            if (isRec && valExprId != 0xffffffff && !recArrayCallEq) {
              if (elemEnvPtr == 0 || elemEnvPtr == subEnvPtr) {
                elemEnvPtr = ModificationEnvironment.create(0);
                if (subEnvPtr != 0) {
                  changetype<ModificationEnvironment>(elemEnvPtr).mergeFrom(changetype<ModificationEnvironment>(subEnvPtr));
                }
              }
              let k = self.dae.getExprKind(valExprId);
              if (k == ExprKind.ArrayCtor) {
                let rowCount = getArrayCtorCount(self.dae, valExprId);
                if (i <= rowCount) {
                  let rowElem = getArrayCtorElement(self.dae, valExprId, i - 1);
                  if (rowElem != 0xffffffff && self.dae.getExprKind(rowElem) == ExprKind.ArrayCtor) {
                    let colCount = getArrayCtorCount(self.dae, rowElem);
                    if (j <= colCount) {
                      let slicedVal = getArrayCtorElement(self.dae, rowElem, j - 1);
                      if (!self.populateEnvFromRecordBinding(changetype<ModificationEnvironment>(elemEnvPtr), subClassLoc, slicedVal, declLoc, modLoc, pool)) {
                        elemRecEqExpr = slicedVal;
                      }
                    }
                  } else if (dim2 == 1 && j == 1) {
                    if (!self.populateEnvFromRecordBinding(changetype<ModificationEnvironment>(elemEnvPtr), subClassLoc, rowElem, declLoc, modLoc, pool)) {
                      elemRecEqExpr = rowElem;
                    }
                  }
                }
              } else if (k == ExprKind.Name) {
                let srcArrayNameId = self.dae.getExprData1(valExprId);
                let elemSrcNameId = concatArrayIndex2D(pool, srcArrayNameId, i, j);
                let elemValExprId = self.dae.addExpression(ExprKind.Name, elemSrcNameId);
                if (!self.populateEnvFromRecordBinding(changetype<ModificationEnvironment>(elemEnvPtr), subClassLoc, elemValExprId, declLoc, modLoc, pool)) {
                  elemRecEqExpr = elemValExprId;
                }
              }
            }
            let varStartIdx = self.dae.varCount;
            self.scopeStack.push(0, elemEnvPtr, subPrefix, 0);
            count += self.instantiateClassLoc(subClassLoc, subPrefix, nextIsTopLevelInterface, nextParentCausality, isCompProtected);
            self.scopeStack.pop();
            ModificationEnvironment.restoreWatermark(elemWatermark);
            let varEndIdx = self.dae.varCount;
            if (isRec) {
              if (variability == (Variability.Constant as i32)) {
                for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                  let vAcc = VarAccessor.at(self.dae.getVarData(), v);
                  vAcc.variability = Variability.Constant as i32;
                  if ((varFlags & FLAG_VAR_FINAL) != 0) vAcc.setFlag(FLAG_VAR_FINAL);
                }
              } else if (variability == (Variability.Parameter as i32)) {
                let propFlags = varFlags & (FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
                for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                  let vAcc = VarAccessor.at(self.dae.getVarData(), v);
                  if (vAcc.variability == (Variability.Continuous as i32) || vAcc.variability == (Variability.Discrete as i32)) {
                    vAcc.variability = Variability.Parameter as i32;
                  }
                  if (propFlags != 0 && vAcc.variability == (Variability.Parameter as i32)) vAcc.setFlag(propFlags);
                }
              } else if (variability == (Variability.Discrete as i32)) {
                for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                  let vAcc = VarAccessor.at(self.dae.getVarData(), v);
                  if (vAcc.variability == (Variability.Continuous as i32)) {
                    vAcc.variability = Variability.Discrete as i32;
                  }
                }
              } else {
                for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                  let vVar = VarAccessor.at(self.dae.getVarData(), v).variability;
                  if (vVar == (Variability.Continuous as i32) || vVar == (Variability.Discrete as i32)) {
                    let bExpr = self.dae.getVarAttrExpr(v, VarAttrKind.Binding as u32);
                    if (bExpr != 0xffffffff && (self.isOmcCompatibility ? self.exprContainsTime(bExpr, pool) : self.exprDependsOnContinuous(bExpr, pool))) {
                      self.dae.setVarAttrExpr(v, VarAttrKind.Binding as u32, 0xffffffff);
                      let lhsNameExpr = self.dae.addExpression(ExprKind.Name, self.dae.getVarNameId(v));
                      self.dae.addEquation(EqKind.Simple, lhsNameExpr, bExpr, 0);
                    }
                  }
                }
              }
            }
            if (elemRecEqExpr != 0xffffffff) {
              self.emitExpandedEquation(self.dae.addExpression(ExprKind.Name, subPrefix), elemRecEqExpr, false);
            }
          }
        }
        if (recArrayCallEq) {
          let lhsNameExpr = self.dae.addExpression(ExprKind.Name, fullVarNameId);
          self.dae.addEquation(EqKind.Simple, lhsNameExpr, valExprId, 0);
        }
      } else {
        let varStartIdx = self.dae.varCount;
        self.scopeStack.push(0, subEnvPtr, fullVarNameId, 0);
        count += self.instantiateClassLoc(subClassLoc, fullVarNameId, nextIsTopLevelInterface, nextParentCausality, isCompProtected);
        self.scopeStack.pop();
        if (isAutoOuterAtRoot) {
          self.registerAutoOuterEq(subClassLoc, fullVarNameId);
        }
        let varEndIdx = self.dae.varCount;
        if (variability == (Variability.Constant as i32)) {
          for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
            let vAcc = VarAccessor.at(self.dae.getVarData(), v);
            vAcc.variability = Variability.Constant as i32;
            if ((varFlags & FLAG_VAR_FINAL) != 0) vAcc.setFlag(FLAG_VAR_FINAL);
          }
        } else if (variability == (Variability.Parameter as i32)) {
          let propFlags = varFlags & (FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
          for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
            let vAcc = VarAccessor.at(self.dae.getVarData(), v);
            if (vAcc.variability == (Variability.Continuous as i32) || vAcc.variability == (Variability.Discrete as i32)) {
              vAcc.variability = Variability.Parameter as i32;
            }
            if (propFlags != 0 && vAcc.variability == (Variability.Parameter as i32)) vAcc.setFlag(propFlags);
          }
        } else if (variability == (Variability.Discrete as i32)) {
          for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
            let vAcc = VarAccessor.at(self.dae.getVarData(), v);
            if (vAcc.variability == (Variability.Continuous as i32)) {
              vAcc.variability = Variability.Discrete as i32;
            }
          }
        }
        if (isRec) {
          if (variability != (Variability.Constant as i32) && variability != (Variability.Parameter as i32) && variability != (Variability.Discrete as i32)) {
            for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
              let vVar = VarAccessor.at(self.dae.getVarData(), v).variability;
              if (vVar == (Variability.Continuous as i32) || vVar == (Variability.Discrete as i32)) {
                let bExpr = self.dae.getVarAttrExpr(v, VarAttrKind.Binding as u32);
                if (bExpr != 0xffffffff && (self.isOmcCompatibility ? self.exprContainsTime(bExpr, pool) : self.exprDependsOnContinuous(bExpr, pool))) {
                  self.dae.setVarAttrExpr(v, VarAttrKind.Binding as u32, 0xffffffff);
                  let lhsNameExpr = self.dae.addExpression(ExprKind.Name, self.dae.getVarNameId(v));
                  self.dae.addEquation(EqKind.Simple, lhsNameExpr, bExpr, 0);
                }
              }
            }
            if (valExprId != 0xffffffff && !isRec) {
              let k = self.dae.getExprKind(valExprId);
              if (k == ExprKind.Call) {
                let fnNameId = self.dae.getExprData1(valExprId);
                let calledClassLoc = self.findClassLoc(self.currentClassLoc, fnNameId, pool);
                if (locIsNull(calledClassLoc)) {
                  calledClassLoc = self.findClassLoc(self.rootProgramLoc, fnNameId, pool);
                }
                if (locIsNull(calledClassLoc) || !isRecordClassLoc(calledClassLoc)) {
                  let lhsNameExpr = self.dae.addExpression(ExprKind.Name, fullVarNameId);
                  self.dae.addEquation(EqKind.Simple, lhsNameExpr, valExprId, 0);
                }
              }
            }
          }
          if (recCallEquation) {
            let lhsNameExpr = self.dae.addExpression(ExprKind.Name, fullVarNameId);
            self.dae.addEquation(EqKind.Simple, lhsNameExpr, valExprId, 0);
          }
        }
      }
      self.parentFlowFlags = prevParentFlowFlags;
      if (isConn) {
        let connVarEnd = self.dae.varCount;
        for (let cv: u32 = connVarStart; cv < connVarEnd; cv++) {
          let cIdx = self.connectorBoundVarCount++;
          self.connectorBoundVars.set(cIdx, cv);
        }
      }
    }

  return count;
}
