// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  VarType,
  Variability,
  Causality,
  EqKind,
  ExprKind,
  BinOp,
  UnaryOp,
  StmtKind,
  VarAttrKind,
  FLAG_VAR_FLOW,
  FLAG_VAR_STREAM,
  FLAG_EQ_STREAM_CONNECT,
  FLAG_EQ_OVERCONSTRAINED,
  EQ_STRIDE,
  EQ_KIND,
  EQ_LHS,
  EQ_RHS,
  EXPR_STRIDE,
  EXPR_KIND,
  EXPR_DATA1,
  EXPR_LEFT,
  EXPR_RIGHT,
  VAR_STRIDE,
  VAR_FLAGS,
  VarAccessor,
  ExprAccessor,
  EqAccessor,
} from "../dae";
import { ChunkedInt32Array, createChunkedInt32Array, createChunkedUint32Array } from "../array";
import { createMap64To64, UnmanagedMap64To64, createMap64, UnmanagedMap64 } from "../hashmap";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import { WasmBailReason, FLAG_VAR_VIRTUAL, FLAG_VAR_REMOVED } from "./constants";
import { isOmcNewInst } from "./state";
import { locIsNull, locType, locFirstChild, locNextSibling, locFindChild, locFindDescendant, locFindMatchingDescendant, locParseInt } from "./cst";
import { ConnectionPairView } from "./connections";
import {
  internStaticString,
  poolMatchesSimple,
  concatArrayIndex1D,
  concatArrayIndex2D,
  stripTrailingSubscriptsId,
  findLastDotInStringPool,
} from "./strings";
import { getArrayCtorCount, getArrayCtorElement } from "./arrays";
import { findClassDefinitionLoc } from "./cst-lookup";
import { ModelicaFlattener } from "./kernel";

export function kc_registerExpandableBus(self: ModelicaFlattener, busPrefixId: u32) : void {
    for (let i: u32 = 0; i < self.expandableBusCount; i++) {
      if (self.expandableBuses.get(i) == busPrefixId) return;
    }
    let idx = self.expandableBusCount++;
    self.expandableBuses.set(idx, busPrefixId);
    self.busParent.set(idx, idx);
  }

export function kc_isInsideExpandableBus(self: ModelicaFlattener, prefixId: u32, pool: ArenaStringPool) : boolean {
    if (self.expandableBusCount == 0) return false;
    for (let i: u32 = 0; i < self.expandableBusCount; i++) {
      let b = self.expandableBuses.get(i);
      if (b == 0) return true;
      if (prefixId == b || pool.hasPrefix(prefixId, b)) return true;
    }
    return false;
  }

export function kc_matchBus(self: ModelicaFlattener, nameId: u32, pool: ArenaStringPool) : boolean {
    if (self.expandableBusCount == 0 || nameId == 0) return false;
    let found = false;
    let bestBus: u32 = 0;
    let bestRel: u32 = 0;
    let maxPrefLen: u32 = 0;

    for (let i: u32 = 0; i < self.expandableBusCount; i++) {
      let b = self.expandableBuses.get(i);
      if (b == 0) {
        if (!found) {
          found = true;
          bestBus = 0;
          bestRel = nameId;
          maxPrefLen = 0;
        }
      } else if (nameId == b) {
        let bLen = pool.getLength(b);
        if (!found || bLen > maxPrefLen) {
          found = true;
          bestBus = b;
          bestRel = 0;
          maxPrefLen = bLen;
        }
      } else if (pool.hasPrefix(nameId, b)) {
        let bLen = pool.getLength(b);
        if (!found || bLen > maxPrefLen) {
          found = true;
          bestBus = b;
          bestRel = pool.getSuffixAfterPrefix(nameId, b);
          maxPrefLen = bLen;
        }
      }
    }

    if (found) {
      self.matchedBusPrefix = bestBus;
      self.matchedRelPath = bestRel;
      return true;
    }
    return false;
  }

export function kc_markBusSignalReferenced(self: ModelicaFlattener, busIdx: u32, relId: u32) : void {
    if (relId == 0) return;
    for (let i: u32 = 0; i < self.busRefSignalCount; i++) {
      if (self.busRefSignalsBusIdx.get(i) == busIdx && self.busRefSignalsRelId.get(i) == relId) {
        return;
      }
    }
    let idx = self.busRefSignalCount++;
    self.busRefSignalsBusIdx.set(idx, busIdx);
    self.busRefSignalsRelId.set(idx, relId);
  }

export function kc_markSignalReferencedByName(self: ModelicaFlattener, nameId: u32, pool: ArenaStringPool) : void {
    if (nameId == 0 || self.expandableBusCount == 0) return;
    for (let b: u32 = 0; b < self.expandableBusCount; b++) {
      let busPrefix = self.expandableBuses.get(b);
      if (busPrefix == 0) {
        self.markBusSignalReferenced(b, nameId);
      } else if (nameId == busPrefix) {
        // Direct reference to bus itself
      } else if (pool.hasPrefix(nameId, busPrefix)) {
        let rel = pool.getSuffixAfterPrefix(nameId, busPrefix);
        self.markBusSignalReferenced(b, rel);
      }
    }
  }

export function kc_recordExprReferencedNames(self: ModelicaFlattener, exprId: u32, pool: ArenaStringPool) : void {
    if (exprId == 0xffffffff || exprId >= self.dae.exprCount) return;
    let ek = self.dae.getExprKind(exprId);
    if (ek == ExprKind.Name) {
      let nameId = self.dae.getExprData().get(exprId * EXPR_STRIDE + EXPR_DATA1) as u32;
      self.markSignalReferencedByName(nameId, pool);
    } else if (ek == ExprKind.Binary) {
      self.recordExprReferencedNames(self.dae.getExprLeft(exprId), pool);
      self.recordExprReferencedNames(self.dae.getExprRight(exprId), pool);
    } else if (ek == ExprKind.Unary || ek == ExprKind.Negate || ek == ExprKind.Der || ek == ExprKind.Pre) {
      self.recordExprReferencedNames(self.dae.getExprLeft(exprId), pool);
    } else if (ek == ExprKind.Call || ek == ExprKind.Tuple) {
      let argCount = self.dae.getExprRight(exprId);
      for (let a: u32 = 0; a < argCount; a++) {
        let argExprId = a == 0 ? self.dae.getExprLeft(exprId) : self.dae.getExprLeft(exprId + a);
        self.recordExprReferencedNames(argExprId, pool);
      }
    } else if (ek == ExprKind.IfElse) {
      self.recordExprReferencedNames(self.dae.getExprLeft(exprId), pool);
      self.recordExprReferencedNames(self.dae.getExprRight(exprId), pool);
      let elseExpr = self.dae.getExprData().get(exprId * EXPR_STRIDE + EXPR_DATA1) as u32;
      self.recordExprReferencedNames(elseExpr, pool);
    } else if (ek == ExprKind.ArrayCtor) {
      let count = getArrayCtorCount(self.dae, exprId);
      for (let i: u32 = 0; i < count; i++) {
        self.recordExprReferencedNames(getArrayCtorElement(self.dae, exprId, i), pool);
      }
    } else if (ek == ExprKind.Subscript) {
      let baseId = self.dae.getExprData().get(exprId * EXPR_STRIDE + EXPR_DATA1) as u32;
      self.recordExprReferencedNames(baseId, pool);
      let subCount = self.dae.getExprRight(exprId);
      for (let s: u32 = 0; s < subCount; s++) {
        let subExprId = s == 0 ? self.dae.getExprLeft(exprId) : self.dae.getExprLeft(exprId + s);
        self.recordExprReferencedNames(subExprId, pool);
      }
    } else if (ek == ExprKind.Range) {
      let startExpr = self.dae.getExprData().get(exprId * EXPR_STRIDE + EXPR_DATA1) as u32;
      self.recordExprReferencedNames(startExpr, pool);
      self.recordExprReferencedNames(self.dae.getExprLeft(exprId), pool);
      let stepExpr = self.dae.getExprRight(exprId);
      if (stepExpr != 0xffffffff) {
        self.recordExprReferencedNames(stepExpr, pool);
      }
    }
  }

export function kc_findBus(self: ModelicaFlattener, b: u32) : u32 {
    let p = self.busParent.get(b);
    if (p != b) {
      p = self.findBus(p);
      self.busParent.set(b, p);
    }
    return p;
  }

export function kc_unionBuses(self: ModelicaFlattener, b1: u32, b2: u32) : void {
    let r1 = self.findBus(b1);
    let r2 = self.findBus(b2);
    if (r1 != r2) {
      self.busParent.set(r1, r2);
    }
  }

export function kc_findBusIndex(self: ModelicaFlattener, prefixId: u32) : i32 {
    for (let i: u32 = 0; i < self.expandableBusCount; i++) {
      if (self.expandableBuses.get(i) == prefixId) return i as i32;
    }
    return -1;
  }

export function kc_hasArrayPrefix(self: ModelicaFlattener, id: u32, baseId: u32, pool: ArenaStringPool) : boolean {
    let len = pool.getLength(id);
    let baseLen = pool.getLength(baseId);
    if (len <= baseLen) return false;
    let off = pool.getOffset(id);
    let baseOff = pool.getOffset(baseId);
    for (let i: u32 = 0; i < baseLen; i++) {
      if (pool.charBuffer.get(off + i) != pool.charBuffer.get(baseOff + i)) return false;
    }
    return pool.charBuffer.get(off + baseLen) == 91; // '['
  }

export function kc_isBusSignalReferenced(self: ModelicaFlattener, busIdx: u32, relId: u32, pool: ArenaStringPool) : boolean {
    for (let i: u32 = 0; i < self.busRefSignalCount; i++) {
      if (self.busRefSignalsBusIdx.get(i) == busIdx) {
        let sId = self.busRefSignalsRelId.get(i);
        if (sId == relId) return true;
        if (pool.hasPrefix(sId, relId) || pool.hasPrefix(relId, sId)) return true;
        if (self.hasArrayPrefix(sId, relId, pool) || self.hasArrayPrefix(relId, sId, pool)) return true;
      }
    }
    return false;
  }

export function kc_augmentDynamicSignal(self: ModelicaFlattener, busPrefixId: u32, relPathId: u32, otherEndpointNameId: u32, pool: ArenaStringPool) : void {
    let targetNameId = busPrefixId != 0 ? pool.concatIds(busPrefixId, relPathId) : relPathId;
    if (self.dae.lookupVariableByName(targetNameId) >= 0) return;

    let otherIdx = self.dae.lookupVariableByName(otherEndpointNameId);
    if (otherIdx >= 0) {
      let varType = self.dae.getVarType(otherIdx);
      let isFlow = self.dae.isVarFlow(otherIdx);
      let flags = FLAG_VAR_VIRTUAL;
      if (isFlow) flags |= FLAG_VAR_FLOW;
      self.dae.addVariable(targetNameId, varType, Variability.Continuous, Causality.Local, 0.0, flags);
      self.markSignalReferencedByName(targetNameId, pool);
      return;
    }

    // Check composite otherEndpoint (e.g. connector with sub-variables)
    let matchedAny = false;
    let totalVars = self.dae.varCount;
    for (let v: u32 = 0; v < totalVars; v++) {
      if (self.dae.isVarRemoved(v)) continue;
      let vNameId = self.dae.getVarNameId(v);
      if (pool.hasPrefix(vNameId, otherEndpointNameId)) {
        matchedAny = true;
        let subRel = pool.getSuffixAfterPrefix(vNameId, otherEndpointNameId);
        let subTargetId = pool.concatIds(targetNameId, subRel);
        if (self.dae.lookupVariableByName(subTargetId) < 0) {
          let varType = self.dae.getVarType(v);
          let isFlow = self.dae.isVarFlow(v);
          let flags = FLAG_VAR_VIRTUAL;
          if (isFlow) flags |= FLAG_VAR_FLOW;
          self.dae.addVariable(subTargetId, varType, Variability.Continuous, Causality.Local, 0.0, flags);
          self.markSignalReferencedByName(subTargetId, pool);
        }
      }
    }

    if (!matchedAny) {
      let flags = FLAG_VAR_VIRTUAL;
      self.dae.addVariable(targetNameId, VarType.Real, Variability.Continuous, Causality.Local, 0.0, flags);
      self.markSignalReferencedByName(targetNameId, pool);
    }
  }

export function kc_poolSignalsBetweenBuses(self: ModelicaFlattener, srcBusIdx: u32, dstBusIdx: u32, pool: ArenaStringPool) : void {
    let srcPrefix = self.expandableBuses.get(srcBusIdx);
    let dstPrefix = self.expandableBuses.get(dstBusIdx);

    let totalRef = self.busRefSignalCount;
    for (let i: u32 = 0; i < totalRef; i++) {
      if (self.busRefSignalsBusIdx.get(i) == srcBusIdx) {
        let relId = self.busRefSignalsRelId.get(i);
        self.markBusSignalReferenced(dstBusIdx, relId);

        let targetNameId = dstPrefix != 0 ? pool.concatIds(dstPrefix, relId) : relId;
        self.markSignalReferencedByName(targetNameId, pool);

        if (self.dae.lookupVariableByName(targetNameId) < 0) {
          let srcNameId = srcPrefix != 0 ? pool.concatIds(srcPrefix, relId) : relId;
          let srcIdx = self.dae.lookupVariableByName(srcNameId);
          let varType = srcIdx >= 0 ? self.dae.getVarType(srcIdx) : VarType.Real;
          let isFlow = srcIdx >= 0 ? self.dae.isVarFlow(srcIdx) : false;
          let flags = FLAG_VAR_VIRTUAL;
          if (isFlow) flags |= FLAG_VAR_FLOW;
          self.dae.addVariable(targetNameId, varType, Variability.Continuous, Causality.Local, 0.0, flags);
        }
      }
    }
  }

export function kc_processExpandableConnectors(self: ModelicaFlattener) : void {
    if (self.expandableBusCount == 0) return;
    let pool = self.dae.getStringPool();

    for (let i: u32 = 0; i < self.expandableBusCount; i++) {
      self.busParent.set(i, i);
    }

    let totalEqs = self.dae.eqCount;
    for (let i: u32 = 0; i < totalEqs; i++) {
      let ek = self.dae.getEqData().get(i * EQ_STRIDE + EQ_KIND);
      let lhs = self.dae.getEqData().get(i * EQ_STRIDE + EQ_LHS) as u32;
      let rhs = self.dae.getEqData().get(i * EQ_STRIDE + EQ_RHS) as u32;

      if (ek == EqKind.Connect) {
        let lhsNameId: u32 = 0;
        let rhsNameId: u32 = 0;
        if (lhs != 0xffffffff && self.dae.getExprKind(lhs) == ExprKind.Name) {
          lhsNameId = self.dae.getExprData().get(lhs * EXPR_STRIDE + EXPR_DATA1) as u32;
        }
        if (rhs != 0xffffffff && self.dae.getExprKind(rhs) == ExprKind.Name) {
          rhsNameId = self.dae.getExprData().get(rhs * EXPR_STRIDE + EXPR_DATA1) as u32;
        }

        let matchL = self.matchBus(lhsNameId, pool);
        let busL = self.matchedBusPrefix;
        let relL = self.matchedRelPath;

        let matchR = self.matchBus(rhsNameId, pool);
        let busR = self.matchedBusPrefix;
        let relR = self.matchedRelPath;

        if (matchL && relL == 0 && matchR && relR == 0) {
          let idxL = self.findBusIndex(busL);
          let idxR = self.findBusIndex(busR);
          if (idxL >= 0 && idxR >= 0) {
            self.unionBuses(idxL as u32, idxR as u32);

            for (let b: u32 = 0; b < self.expandableBusCount; b++) {
              let bPfx = self.expandableBuses.get(b);
              if (busL != 0 && pool.hasPrefix(bPfx, busL)) {
                let subRel = pool.getSuffixAfterPrefix(bPfx, busL);
                let paired = busR != 0 ? pool.concatIds(busR, subRel) : subRel;
                let pairedIdx = self.findBusIndex(paired);
                if (pairedIdx >= 0) {
                  self.unionBuses(b, pairedIdx as u32);
                }
              } else if (busR != 0 && pool.hasPrefix(bPfx, busR)) {
                let subRel = pool.getSuffixAfterPrefix(bPfx, busR);
                let paired = busL != 0 ? pool.concatIds(busL, subRel) : subRel;
                let pairedIdx = self.findBusIndex(paired);
                if (pairedIdx >= 0) {
                  self.unionBuses(b, pairedIdx as u32);
                }
              }
            }
          }
        } else if (
          isOmcNewInst() &&
          ((matchL && relL == 0 && matchR && relR != 0 && self.dae.lookupVariableByName(rhsNameId) >= 0) ||
           (matchR && relR == 0 && matchL && relL != 0 && self.dae.lookupVariableByName(lhsNameId) >= 0))
        ) {
          self.setError(WasmBailReason.ConnectRefExpr);
          return;
        } else {
          if (matchL && relL != 0) {
            self.markSignalReferencedByName(lhsNameId, pool);
            self.augmentDynamicSignal(busL, relL, rhsNameId, pool);
          }
          if (matchR && relR != 0) {
            self.markSignalReferencedByName(rhsNameId, pool);
            self.augmentDynamicSignal(busR, relR, lhsNameId, pool);
          }
        }
      } else {
        self.recordExprReferencedNames(lhs, pool);
        self.recordExprReferencedNames(rhs, pool);
      }
    }

    for (let v: u32 = 0; v < self.dae.varCount; v++) {
      if (self.dae.isVarRemoved(v)) continue;
      let bExpr = self.dae.getVarAttrExpr(v, VarAttrKind.Binding as u32);
      if (bExpr != 0xffffffff) {
        self.recordExprReferencedNames(bExpr, pool);
      }
    }

    for (let s: u32 = 0; s < self.dae.stmtCount; s++) {
      let sk = self.dae.getStmtData().get(s * 4) as u32;
      let d1 = self.dae.getStmtData().get(s * 4 + 1) as u32;
      let sLeft = self.dae.getStmtData().get(s * 4 + 2) as u32;
      if (sk == (StmtKind.Assignment as u32)) {
        self.recordExprReferencedNames(d1, pool);
        self.recordExprReferencedNames(sLeft, pool);
      } else if (sk == (StmtKind.For as u32) || sk == (StmtKind.ComplexAssignment as u32)) {
        self.recordExprReferencedNames(sLeft, pool);
      } else if (
        sk == (StmtKind.While as u32) ||
        sk == (StmtKind.If as u32) ||
        sk == (StmtKind.When as u32) ||
        sk == (StmtKind.ProcedureCall as u32) ||
        sk == (StmtKind.Block as u32)
      ) {
        if (d1 != 0xffffffff) {
          self.recordExprReferencedNames(d1, pool);
        }
      }
    }

    let wPos: u32 = 0;
    for (let w: u32 = 0; w < self.whenRecordCount && wPos < self.whenRecords.length; w++) {
      wPos++; // whenEqIdx
      let condId = self.whenRecords.get(wPos++) as u32;
      self.recordExprReferencedNames(condId, pool);
      let bodyCount = self.whenRecords.get(wPos++) as u32;
      for (let b: u32 = 0; b < bodyCount; b++) {
        wPos++; // kind
        let bLhs = self.whenRecords.get(wPos++) as u32;
        let bRhs = self.whenRecords.get(wPos++) as u32;
        self.recordExprReferencedNames(bLhs, pool);
        self.recordExprReferencedNames(bRhs, pool);
      }
      let ewCount = self.whenRecords.get(wPos++) as u32;
      for (let ew: u32 = 0; ew < ewCount; ew++) {
        let ewCond = self.whenRecords.get(wPos++) as u32;
        self.recordExprReferencedNames(ewCond, pool);
        let ewBodyCount = self.whenRecords.get(wPos++) as u32;
        for (let b: u32 = 0; b < ewBodyCount; b++) {
          wPos++; // kind
          let bLhs = self.whenRecords.get(wPos++) as u32;
          let bRhs = self.whenRecords.get(wPos++) as u32;
          self.recordExprReferencedNames(bLhs, pool);
          self.recordExprReferencedNames(bRhs, pool);
        }
      }
    }

    let iPos: u32 = 0;
    for (let ir: u32 = 0; ir < self.ifRecordCount && iPos < self.ifRecords.length; ir++) {
      iPos++; // ifEqIdx
      let condId = self.ifRecords.get(iPos++) as u32;
      self.recordExprReferencedNames(condId, pool);
      let thenCount = self.ifRecords.get(iPos++) as u32;
      for (let b: u32 = 0; b < thenCount; b++) {
        iPos++; // kind
        let bLhs = self.ifRecords.get(iPos++) as u32;
        let bRhs = self.ifRecords.get(iPos++) as u32;
        self.recordExprReferencedNames(bLhs, pool);
        self.recordExprReferencedNames(bRhs, pool);
      }
      let eiCount = self.ifRecords.get(iPos++) as u32;
      for (let ei: u32 = 0; ei < eiCount; ei++) {
        let eiCond = self.ifRecords.get(iPos++) as u32;
        self.recordExprReferencedNames(eiCond, pool);
        let eiBodyCount = self.ifRecords.get(iPos++) as u32;
        for (let b: u32 = 0; b < eiBodyCount; b++) {
          iPos++; // kind
          let bLhs = self.ifRecords.get(iPos++) as u32;
          let bRhs = self.ifRecords.get(iPos++) as u32;
          self.recordExprReferencedNames(bLhs, pool);
          self.recordExprReferencedNames(bRhs, pool);
        }
      }
      let elseCount = self.ifRecords.get(iPos++) as u32;
      for (let b: u32 = 0; b < elseCount; b++) {
        iPos++; // kind
        let bLhs = self.ifRecords.get(iPos++) as u32;
        let bRhs = self.ifRecords.get(iPos++) as u32;
        self.recordExprReferencedNames(bLhs, pool);
        self.recordExprReferencedNames(bRhs, pool);
      }
    }

    for (let b1: u32 = 0; b1 < self.expandableBusCount; b1++) {
      let r1 = self.findBus(b1);
      for (let b2: u32 = b1 + 1; b2 < self.expandableBusCount; b2++) {
        let r2 = self.findBus(b2);
        if (r1 == r2) {
          self.poolSignalsBetweenBuses(b1, b2, pool);
          self.poolSignalsBetweenBuses(b2, b1, pool);
        }
      }
    }

    for (let b: u32 = 0; b < self.expandableBusCount; b++) {
      let busPrefix = self.expandableBuses.get(b);
      let totalVars = self.dae.varCount;
      for (let v: u32 = 0; v < totalVars; v++) {
        if (self.dae.isVarRemoved(v)) continue;
        let vNameId = self.dae.getVarNameId(v);

        let relId: u32 = 0;
        let isOnBus = false;
        if (busPrefix == 0) {
          isOnBus = true;
          relId = vNameId;
        } else if (pool.hasPrefix(vNameId, busPrefix)) {
          isOnBus = true;
          relId = pool.getSuffixAfterPrefix(vNameId, busPrefix);
        }

        if (isOnBus && relId != 0) {
          if (!self.isBusSignalReferenced(b, relId, pool)) {
            let vFlagsOffset = v * VAR_STRIDE + VAR_FLAGS;
            let flags = self.dae.getVarData().get(vFlagsOffset);
            self.dae.getVarData().set(vFlagsOffset, flags | FLAG_VAR_REMOVED);
          }
        }
      }
    }
  }

@inline export function kc_getCardinality(self: ModelicaFlattener, varId: u32) : u32 {
    return self.disjointSet.getCardinality(varId);
  }

@inline export function kc_ensureUfCapacity(self: ModelicaFlattener, varId: u32) : void {
    self.disjointSet.ensureCapacity(varId);
  }

@inline export function kc_findRoot(self: ModelicaFlattener, v: u32) : u32 {
    return self.disjointSet.find(v);
  }

@inline export function kc_unionSets(self: ModelicaFlattener, v1: u32, v2: u32) : void {
    self.disjointSet.union(v1, v2);
  }

export function kc_addConnection(self: ModelicaFlattener, p1VarId: u32, p2VarId: u32, isFlow: boolean, isBoundary: boolean = false) : u32 {
    let idx = self.connectionCount++;
    ConnectionPairView.at(self.connectionPairs, idx).set(p1VarId, p2VarId, isFlow, isBoundary);

    self.disjointSet.incrementCardinality(p1VarId);
    self.disjointSet.incrementCardinality(p2VarId);

    self.disjointSet.union(p1VarId, p2VarId);
    return idx;
  }

export function kc_addStreamConnection(self: ModelicaFlattener, h1VarId: u32, mdot1VarId: u32, h2VarId: u32, mdot2VarId: u32) : u32 {
    let idx = self.streamCount++;
    let offset = idx * 4;

    self.streamPairs.set(offset + 0, h1VarId);
    self.streamPairs.set(offset + 1, mdot1VarId);
    self.streamPairs.set(offset + 2, h2VarId);
    self.streamPairs.set(offset + 3, mdot2VarId);

    let pool = self.dae.getStringPool();
    let inStreamId = internStaticString(pool, "inStream");
    let eh1 = self.dae.addExpression(ExprKind.Name, h1VarId);
    let eh2 = self.dae.addExpression(ExprKind.Name, h2VarId);

    // 1-to-1 inside-to-inside stream connection semantics (MLS §15.2):
    // inStream(h1) = h2 and inStream(h2) = h1
    let inStreamH1 = self.dae.addExpression(ExprKind.Call, inStreamId, eh1, 1);
    let inStreamH2 = self.dae.addExpression(ExprKind.Call, inStreamId, eh2, 1);
    self.dae.addEquation(EqKind.Simple, inStreamH1, eh2, FLAG_EQ_STREAM_CONNECT as u32);
    self.dae.addEquation(EqKind.Simple, inStreamH2, eh1, FLAG_EQ_STREAM_CONNECT as u32);

    return idx;
  }

export function kc_flattenArrayComponent(self: ModelicaFlattener, baseNameHash: u32, dim1: u32, dim2: u32 = 0, varType: u16 = VarType.Real, variability: u16 = Variability.Continuous, causality: u16 = Causality.Local, startVal: f64 = 0.0) : u32 {
    let count: u32 = 0;
    let pool = self.dae.getStringPool();
    if (dim2 == 0) {
      for (let i: u32 = 1; i <= dim1; i++) {
        let elemNameId = concatArrayIndex1D(pool, baseNameHash, i);
        self.dae.addVariable(elemNameId, varType, variability, causality, startVal);
        count++;
      }
    } else {
      for (let i: u32 = 1; i <= dim1; i++) {
        for (let j: u32 = 1; j <= dim2; j++) {
          let elemNameId = concatArrayIndex2D(pool, baseNameHash, i, j);
          self.dae.addVariable(elemNameId, varType, variability, causality, startVal);
          count++;
        }
      }
    }
    return count;
  }

export function kc_connectPorts(self: ModelicaFlattener, port1VarId: u32, port2VarId: u32, memberCount: u32, isBoundary: boolean = false) : u32 {
    let connected: u32 = 0;
    for (let m: u32 = 0; m < memberCount; m++) {
      let v1 = port1VarId + m;
      let v2 = port2VarId + m;
      let isFlow: boolean = self.dae.isVarFlow(v1);
      self.addConnection(v1, v2, isFlow, isBoundary);
      connected++;
    }
    return connected;
  }

export function kc_expandConnector(self: ModelicaFlattener, busVarId: u32, memberNameHash: u32, varType: u32 = 0) : u32 {
    let newVarId = self.dae.addVariable(memberNameHash, varType as u16, Variability.Continuous, Causality.Local, 0.0);
    self.ensureUfCapacity(newVarId);
    return newVarId;
  }

@inline export function kc_isVarStream(self: ModelicaFlattener, varIdx: u32) : boolean {
    if (varIdx >= self.dae.varCount) return false;
    return VarAccessor.at(self.dae.getVarData(), varIdx).isStream;
  }

  /**
   * Finalizes all connection graphs, emitting zero-sum Kirchhoff equations for flow variable sets
   * and potential equality equations.
   */
export function kc_findConnectorFlowVar(self: ModelicaFlattener, streamVarIdx: u32) : i32 {
    if (streamVarIdx >= self.dae.varCount) return -1;
    let pool = self.dae.getStringPool();
    let nameId = self.dae.getVarNameId(streamVarIdx);
    let prefixId = pool.getParentPrefix(nameId);
    if (prefixId == 0) return -1;

    let varCount = self.dae.varCount;
    for (let v: u32 = 0; v < varCount; v++) {
      if (self.dae.isVarRemoved(v)) continue;
      if (self.dae.isVarFlow(v) && !self.isVarStream(v)) {
        let vNameId = self.dae.getVarNameId(v);
        if (pool.hasPrefix(vNameId, prefixId)) {
          return v as i32;
        }
      }
    }
    return -1;
  }

export function kc_rewriteStreamExpr(self: ModelicaFlattener, exprId: u32, inStreamExprs: ChunkedInt32Array, pool: ArenaStringPool, zeroExpr: u32) : u32 {
    if (exprId >= self.dae.exprCount) return exprId;
    let offset = exprId * EXPR_STRIDE;
    let kind = self.dae.getExprData().get(offset + EXPR_KIND);
    let data1 = self.dae.getExprData().get(offset + EXPR_DATA1) as u32;
    let left = self.dae.getExprData().get(offset + EXPR_LEFT) as u32;
    let right = self.dae.getExprData().get(offset + EXPR_RIGHT) as u32;

    if (kind == ExprKind.Call) {
      let funcNameId = data1;
      let argCount = right;
      let firstArg = left;

      let isInstream = false;
      let isActualstream = false;

      let fLen = pool.getLength(funcNameId);
      let fOff = pool.getOffset(funcNameId);
      if (fLen == 8) {
        if (
          pool.charBuffer.get(fOff) == 105 && pool.charBuffer.get(fOff + 1) == 110 &&
          pool.charBuffer.get(fOff + 2) == 83 && pool.charBuffer.get(fOff + 3) == 116 &&
          pool.charBuffer.get(fOff + 4) == 114 && pool.charBuffer.get(fOff + 5) == 101 &&
          pool.charBuffer.get(fOff + 6) == 97 && pool.charBuffer.get(fOff + 7) == 109
        ) {
          isInstream = true;
        }
      } else if (fLen == 12) {
        if (
          pool.charBuffer.get(fOff) == 97 && pool.charBuffer.get(fOff + 1) == 99 &&
          pool.charBuffer.get(fOff + 2) == 116 && pool.charBuffer.get(fOff + 3) == 117 &&
          pool.charBuffer.get(fOff + 4) == 97 && pool.charBuffer.get(fOff + 5) == 108 &&
          pool.charBuffer.get(fOff + 6) == 83 && pool.charBuffer.get(fOff + 7) == 116 &&
          pool.charBuffer.get(fOff + 8) == 114 && pool.charBuffer.get(fOff + 9) == 101 &&
          pool.charBuffer.get(fOff + 10) == 97 && pool.charBuffer.get(fOff + 11) == 109
        ) {
          isActualstream = true;
        }
      }

      if (isInstream && argCount >= 1 && firstArg < self.dae.exprCount) {
        let argKind = self.dae.getExprData().get(firstArg * EXPR_STRIDE + EXPR_KIND);
        if (argKind == ExprKind.Name) {
          let vNameId = self.dae.getExprData().get(firstArg * EXPR_STRIDE + EXPR_DATA1) as u32;
          let vIdx = self.dae.lookupVariableByName(vNameId);
          if (vIdx >= 0 && (vIdx as u32) < self.dae.varCount) {
            let repl = inStreamExprs.get(vIdx as u32);
            if (repl >= 0) return repl as u32;
            return firstArg;
          }
        }
      }

      if (isActualstream && argCount >= 1 && firstArg < self.dae.exprCount) {
        let argKind = self.dae.getExprData().get(firstArg * EXPR_STRIDE + EXPR_KIND);
        if (argKind == ExprKind.Name) {
          let vNameId = self.dae.getExprData().get(firstArg * EXPR_STRIDE + EXPR_DATA1) as u32;
          let vIdx = self.dae.lookupVariableByName(vNameId);
          if (vIdx >= 0 && (vIdx as u32) < self.dae.varCount) {
            let flowIdx = self.findConnectorFlowVar(vIdx as u32);
            let inStrExpr: u32 = firstArg;
            let repl = inStreamExprs.get(vIdx as u32);
            if (repl >= 0) inStrExpr = repl as u32;

            if (flowIdx >= 0) {
              let fExpr = self.dae.addExpression(ExprKind.Name, self.dae.getVarNameId(flowIdx as u32));
              let cond = self.dae.addBinaryExpr(BinOp.Gt as u16, fExpr, zeroExpr);
              let selfExpr = self.dae.addExpression(ExprKind.Name, vNameId);
              return self.dae.addIfElse(cond, inStrExpr, selfExpr);
            }
            return inStrExpr;
          }
        }
      }

      let isIsRoot = poolMatchesSimple(pool, funcNameId, "Connections.isRoot") || poolMatchesSimple(pool, funcNameId, "isRoot");
      let isRooted = poolMatchesSimple(pool, funcNameId, "Connections.rooted") || poolMatchesSimple(pool, funcNameId, "rooted");
      if ((isIsRoot || isRooted) && argCount >= 1 && firstArg < self.dae.exprCount) {
        let argKind = self.dae.getExprData().get(firstArg * EXPR_STRIDE + EXPR_KIND);
        let connNameId: u32 = 0;
        if (argKind == ExprKind.Name) {
          connNameId = self.dae.getExprData().get(firstArg * EXPR_STRIDE + EXPR_DATA1) as u32;
        } else if (argKind == ExprKind.ArrayCtor) {
          let ctorCount = self.dae.getExprData().get(firstArg * EXPR_STRIDE + EXPR_DATA1) as u32;
          if (ctorCount > 0) {
            let firstEl = self.dae.getExprData().get(firstArg * EXPR_STRIDE + EXPR_LEFT) as u32;
            if (firstEl < self.dae.exprCount && self.dae.getExprKind(firstEl) == ExprKind.Name) {
              let elNameId = self.dae.getExprData().get(firstEl * EXPR_STRIDE + EXPR_DATA1) as u32;
              connNameId = stripTrailingSubscriptsId(pool, elNameId);
            }
          }
        }
        if (connNameId != 0) {
          let isRoot = self.selectedRoots.has(connNameId);
          if (!isRoot) {
            for (let r: u32 = 0; r < self.ocRootCount; r++) {
              if (self.ocRoots.get(r) == connNameId) {
                isRoot = true;
                break;
              }
            }
          }
          return self.dae.addExpression(ExprKind.BoolLiteral, isRoot ? 1 : 0);
        }
      }

      let clonedArgs = new Array<u32>(argCount as i32);
      let changed = false;
      for (let a: u32 = 0; a < argCount; a++) {
        let argId = a == 0 ? firstArg : self.dae.getCallArgExprId(exprId, a);
        let rw = self.rewriteStreamExpr(argId, inStreamExprs, pool, zeroExpr);
        clonedArgs[a as i32] = rw;
        if (rw != argId) changed = true;
      }
      if (changed) {
        let callId = self.dae.addCall(data1 as i32, clonedArgs[0], argCount);
        for (let a: u32 = 1; a < argCount; a++) {
          self.dae.addExpression(ExprKind.Tuple, 0, clonedArgs[a as i32], 0);
        }
        return callId;
      }
      return exprId;
    }

    if (kind == ExprKind.ArrayCtor) {
      let count = data1;
      let firstElem = left;
      let changed = false;
      let cloned = new Array<u32>(count as i32);
      for (let i: u32 = 0; i < count; i++) {
        let el = i == 0 ? firstElem : self.dae.getExprData().get((exprId + i) * EXPR_STRIDE + EXPR_LEFT) as u32;
        let rw = self.rewriteStreamExpr(el, inStreamExprs, pool, zeroExpr);
        cloned[i as i32] = rw;
        if (rw != el) changed = true;
      }
      if (changed) {
        let ctorId = self.dae.addExpression(ExprKind.ArrayCtor, count, cloned[0], 0xffffffff);
        for (let i: u32 = 1; i < count; i++) {
          self.dae.addExpression(ExprKind.Tuple, 0, cloned[i as i32], 0xffffffff);
        }
        return ctorId;
      }
      return exprId;
    }

    if (kind == ExprKind.Binary) {
      let rwLeft = self.rewriteStreamExpr(left, inStreamExprs, pool, zeroExpr);
      let rwRight = self.rewriteStreamExpr(right, inStreamExprs, pool, zeroExpr);
      if (rwLeft != left || rwRight != right) {
        return self.dae.addBinaryExpr(data1 as u16, rwLeft, rwRight);
      }
      return exprId;
    }

    if (kind == ExprKind.Unary || kind == ExprKind.Negate) {
      let rwLeft = self.rewriteStreamExpr(left, inStreamExprs, pool, zeroExpr);
      if (rwLeft != left) {
        return self.dae.addExpression(kind, data1, rwLeft, right);
      }
      return exprId;
    }

    if (kind == ExprKind.IfElse) {
      let rwCond = self.rewriteStreamExpr(data1, inStreamExprs, pool, zeroExpr);
      let rwThen = self.rewriteStreamExpr(left, inStreamExprs, pool, zeroExpr);
      let rwElse = self.rewriteStreamExpr(right, inStreamExprs, pool, zeroExpr);
      if (rwCond != data1 || rwThen != left || rwElse != right) {
        return self.dae.addIfElse(rwCond, rwThen, rwElse);
      }
      return exprId;
    }

    if (kind == ExprKind.Der || kind == ExprKind.Pre) {
      let inner = data1 != 0 && data1 != 0xffffffff ? data1 : left;
      let rwInner = self.rewriteStreamExpr(inner, inStreamExprs, pool, zeroExpr);
      if (rwInner != inner) {
        if (kind == ExprKind.Der) {
          if (rwInner < self.dae.exprCount && self.dae.getExprKind(rwInner) == ExprKind.Name) {
            let targetVar = self.dae.getExprData().get(rwInner * EXPR_STRIDE + EXPR_DATA1) as u32;
            return self.dae.addDer(targetVar);
          }
          return self.dae.addExpression(ExprKind.Der, rwInner);
        }
        return self.dae.addExpression(ExprKind.Pre, rwInner, 0xffffffff, 0xffffffff);
      }
      return exprId;
    }

    return exprId;
  }

export function kc_finalizeConnections(self: ModelicaFlattener, omcCompatibility: boolean = false) : u32 {
    let varCount = self.dae.varCount;
    if (varCount == 0) return 0;
    let pool = self.dae.getStringPool();

    let head = createChunkedInt32Array(varCount);
    let next = createChunkedInt32Array(varCount);
    let groupSize = createChunkedUint32Array(varCount);
    let inStreamExprs = createChunkedInt32Array(varCount);
    for (let i: u32 = 0; i < varCount; i++) {
      head.set(i, -1);
      next.set(i, -1);
      groupSize.set(i, 0);
      inStreamExprs.set(i, -1);
    }

    for (let v: u32 = 0; v < varCount; v++) {
      if (self.dae.isVarRemoved(v)) continue;
      let root = self.findRoot(v);
      let prevHead = head.get(root);
      next.set(v, prevHead);
      head.set(root, v as i32);
      groupSize.set(root, groupSize.get(root) + 1);
    }

    let generatedEqs: u32 = 0;
    let zeroExpr = self.dae.addRealLiteral(0.0);

    for (let r: u32 = 0; r < varCount; r++) {
      if (self.dae.isVarRemoved(r)) continue;
      let size = groupSize.get(r);
      if (size == 0) continue;

      let isStream = self.isVarStream(r);
      let isFlow = self.dae.isVarFlow(r) && !isStream;

      if (isFlow) {
        if (size == 1) {
          let vIdx = head.get(r) as u32;
          let vExpr = self.dae.addExpression(ExprKind.Name, self.dae.getVarNameId(vIdx));
          self.dae.addEquation(EqKind.Simple, vExpr, zeroExpr);
          generatedEqs++;
        } else {
          let sumExpr: u32 = 0;
          let count: u32 = 0;
          let curr = head.get(r);
          while (curr >= 0) {
            let vIdx = curr as u32;
            let vExpr = self.dae.addExpression(ExprKind.Name, self.dae.getVarNameId(vIdx));
            if (count == 0) {
              sumExpr = vExpr;
            } else {
              sumExpr = self.dae.addBinaryExpr(BinOp.Add as u16, sumExpr, vExpr);
            }
            count++;
            curr = next.get(vIdx);
          }
          self.dae.addEquation(EqKind.Simple, sumExpr, zeroExpr);
          generatedEqs++;
        }
      } else if (!isStream) {
        if (size > 1) {
          let rootVar = r;
          let rootExpr = self.dae.addExpression(ExprKind.Name, self.dae.getVarNameId(rootVar));
          let curr = head.get(r);
          while (curr >= 0) {
            let vIdx = curr as u32;
            if (vIdx != rootVar) {
              let vExpr = self.dae.addExpression(ExprKind.Name, self.dae.getVarNameId(vIdx));
              self.dae.addEquation(EqKind.Simple, rootExpr, vExpr);
              generatedEqs++;
            }
            curr = next.get(vIdx);
          }
        }
      } else {
        // Stream connection set resolution (MLS §15.2)
        if (size == 1) {
          let vIdx = head.get(r) as u32;
          let vExpr = self.dae.addExpression(ExprKind.Name, self.dae.getVarNameId(vIdx));
          inStreamExprs.set(vIdx, vExpr as i32);
        } else if (size == 2) {
          let v1 = head.get(r) as u32;
          let v2 = next.get(v1) as u32;
          let e1 = self.dae.addExpression(ExprKind.Name, self.dae.getVarNameId(v1));
          let e2 = self.dae.addExpression(ExprKind.Name, self.dae.getVarNameId(v2));
          inStreamExprs.set(v1, e2 as i32);
          inStreamExprs.set(v2, e1 as i32);
        } else {
          let members = new Array<u32>(size as i32);
          let flows = new Array<i32>(size as i32);
          let count: u32 = 0;
          let curr = head.get(r);
          while (curr >= 0) {
            let vIdx = curr as u32;
            members[count] = vIdx;
            flows[count] = self.findConnectorFlowVar(vIdx);
            count++;
            curr = next.get(vIdx);
          }

          let posMaxId = internStaticString(pool, "$OMC$PositiveMax");
          let epsExpr = self.dae.addRealLiteral(1e-7);

          for (let i: u32 = 0; i < size; i++) {
            let allHaveFlow = true;
            for (let j: u32 = 0; j < size; j++) {
              if (j != i && flows[j] == -1) {
                allHaveFlow = false;
                break;
              }
            }

            if (allHaveFlow) {
              let numExpr: u32 = 0;
              let denExpr: u32 = 0;
              let first: boolean = true;
              let firstPeerStreamExpr: u32 = 0xffffffff;
              for (let j: u32 = 0; j < size; j++) {
                if (j == i) continue;
                let sPeer = members[j];
                let fPeer = flows[j] as u32;

                let sPeerExpr = self.dae.addExpression(ExprKind.Name, self.dae.getVarNameId(sPeer));
                if (firstPeerStreamExpr == 0xffffffff) firstPeerStreamExpr = sPeerExpr;
                let fPeerExpr = self.dae.addExpression(ExprKind.Name, self.dae.getVarNameId(fPeer));

                let inflowExpr = self.dae.addExpression(ExprKind.Negate, 0, fPeerExpr);
                let posMaxExpr = self.dae.addCall(posMaxId as i32, inflowExpr, 2);
                self.dae.addExpression(ExprKind.Tuple, 0, epsExpr, 0);

                let termExpr = self.dae.addBinaryExpr(BinOp.Mul as u16, posMaxExpr, sPeerExpr);

                if (first) {
                  numExpr = termExpr;
                  denExpr = posMaxExpr;
                  first = false;
                } else {
                  numExpr = self.dae.addBinaryExpr(BinOp.Add as u16, numExpr, termExpr);
                  denExpr = self.dae.addBinaryExpr(BinOp.Add as u16, denExpr, posMaxExpr);
                }
              }
              let mixExpr = self.dae.addBinaryExpr(BinOp.Div as u16, numExpr, denExpr);
              if (omcCompatibility && firstPeerStreamExpr != 0xffffffff) {
                let divId = internStaticString(pool, "$OMC$inStreamDiv");
                let callDiv = self.dae.addCall(divId as i32, mixExpr, 2);
                self.dae.addExpression(ExprKind.Tuple, 0, firstPeerStreamExpr, 0);
                mixExpr = callDiv;
              }
              inStreamExprs.set(members[i], mixExpr as i32);
            } else {
              let sumExpr: u32 = 0;
              let first: boolean = true;
              for (let j: u32 = 0; j < size; j++) {
                if (j == i) continue;
                let sPeer = members[j];
                let sPeerExpr = self.dae.addExpression(ExprKind.Name, self.dae.getVarNameId(sPeer));
                if (first) {
                  sumExpr = sPeerExpr;
                  first = false;
                } else {
                  sumExpr = self.dae.addBinaryExpr(BinOp.Add as u16, sumExpr, sPeerExpr);
                }
              }
              let countExpr = self.dae.addRealLiteral((size - 1) as f64);
              let avgExpr = self.dae.addBinaryExpr(BinOp.Div as u16, sumExpr, countExpr);
              inStreamExprs.set(members[i], avgExpr as i32);
            }
          }
        }
      }
    }

    // Rewrite inStream and actualStream operator calls across all equations
    let totalEqs = self.dae.eqCount;
    for (let e: u32 = 0; e < totalEqs; e++) {
      let eqOffset = e * EQ_STRIDE;
      let lhs = self.dae.getEqData().get(eqOffset + EQ_LHS) as u32;
      let rhs = self.dae.getEqData().get(eqOffset + EQ_RHS) as u32;
      if (lhs < self.dae.exprCount) {
        let rwLhs = self.rewriteStreamExpr(lhs, inStreamExprs, pool, zeroExpr);
        if (rwLhs != lhs) {
          self.dae.getEqData().set(eqOffset + EQ_LHS, rwLhs as i32);
        }
      }
      if (rhs < self.dae.exprCount) {
        let rwRhs = self.rewriteStreamExpr(rhs, inStreamExprs, pool, zeroExpr);
        if (rwRhs != rhs) {
          self.dae.getEqData().set(eqOffset + EQ_RHS, rwRhs as i32);
        }
      }
    }

    // Rewrite variable bindings as well
    for (let v: u32 = 0; v < varCount; v++) {
      if (self.dae.isVarRemoved(v)) continue;
      let b = self.dae.getVarAttrExpr(v, VarAttrKind.Binding as u32);
      if (b < self.dae.exprCount && b != 0xffffffff) {
        let rwB = self.rewriteStreamExpr(b, inStreamExprs, pool, zeroExpr);
        if (rwB != b) {
          self.dae.setVarAttrExpr(v, VarAttrKind.Binding as u32, rwB);
        }
      }
    }

    return generatedEqs;
  }

export function kc_isConnectionsOp(self: ModelicaFlattener, fnNameId: u32) : boolean {
    let pool = self.dae.getStringPool();
    return (
      poolMatchesSimple(pool, fnNameId, "Connections.branch") ||
      poolMatchesSimple(pool, fnNameId, "branch") ||
      poolMatchesSimple(pool, fnNameId, "Connections.root") ||
      poolMatchesSimple(pool, fnNameId, "Connections.uniqueRoot") ||
      poolMatchesSimple(pool, fnNameId, "root") ||
      poolMatchesSimple(pool, fnNameId, "uniqueRoot") ||
      poolMatchesSimple(pool, fnNameId, "Connections.potentialRoot") ||
      poolMatchesSimple(pool, fnNameId, "potentialRoot") ||
      poolMatchesSimple(pool, fnNameId, "Connections.isRoot") ||
      poolMatchesSimple(pool, fnNameId, "isRoot")
    );
  }

export function kc_resolveOverconstrainedArgName(self: ModelicaFlattener, exprId: u32) : u32 {
    if (exprId >= self.dae.exprCount) return 0;
    let pool = self.dae.getStringPool();
    let k = self.dae.getExprKind(exprId);
    if (k == ExprKind.Name) {
      return self.dae.getExprData1(exprId);
    }
    if (k == ExprKind.ArrayCtor) {
      let count = self.dae.getExprData1(exprId);
      if (count > 0) {
        let firstElem = self.dae.getExprData().get(exprId * EXPR_STRIDE + EXPR_LEFT) as u32;
        if (firstElem < self.dae.exprCount && self.dae.getExprKind(firstElem) == ExprKind.Name) {
          return stripTrailingSubscriptsId(pool, self.dae.getExprData1(firstElem));
        }
      }
    }
    return 0;
  }

export function kc_handleConnectionsOp(self: ModelicaFlattener, nodeLoc: u64, fnNameId: u32) : void {
    let callArgsLoc = locFindChild(nodeLoc, SyntaxType.FUNCTION_CALL_ARGS);
    if (locIsNull(callArgsLoc)) return;
    let pool = self.dae.getStringPool();

    let argStart = self.exprVisitor.tempBuffer.length;
    self.exprVisitor.collectFunctionArguments(callArgsLoc, self.exprVisitor.tempBuffer);
    let argCount = self.exprVisitor.tempBuffer.length - argStart;
    if (argCount == 0) return;

    let isBranch = poolMatchesSimple(pool, fnNameId, "Connections.branch") || poolMatchesSimple(pool, fnNameId, "branch");
    let isRoot = poolMatchesSimple(pool, fnNameId, "Connections.root") || poolMatchesSimple(pool, fnNameId, "Connections.uniqueRoot") ||
                 poolMatchesSimple(pool, fnNameId, "root") || poolMatchesSimple(pool, fnNameId, "uniqueRoot");
    let isPotentialRoot = poolMatchesSimple(pool, fnNameId, "Connections.potentialRoot") || poolMatchesSimple(pool, fnNameId, "potentialRoot");
    let isIsRoot = poolMatchesSimple(pool, fnNameId, "Connections.isRoot") || poolMatchesSimple(pool, fnNameId, "isRoot");

    if (isBranch && argCount >= 2) {
      let aNameId = self.resolveOverconstrainedArgName(self.exprVisitor.tempBuffer.get(argStart));
      let bNameId = self.resolveOverconstrainedArgName(self.exprVisitor.tempBuffer.get(argStart + 1));
      if (aNameId != 0 && bNameId != 0) {
        self.ocBranchA.push(aNameId);
        self.ocBranchB.push(bNameId);
        self.ocBranchCount++;
      }
    } else if (isRoot && argCount >= 1) {
      let aNameId = self.resolveOverconstrainedArgName(self.exprVisitor.tempBuffer.get(argStart));
      if (aNameId != 0) {
        self.ocRoots.push(aNameId);
        self.ocRootCount++;
      }
    } else if (isPotentialRoot && argCount >= 1) {
      let aNameId = self.resolveOverconstrainedArgName(self.exprVisitor.tempBuffer.get(argStart));
      let prio: i32 = 0;
      if (argCount >= 2) {
        let pExpr = self.exprVisitor.tempBuffer.get(argStart + 1);
        let pk = self.dae.getExprKind(pExpr);
        if (pk == ExprKind.IntLiteral) {
          prio = self.dae.getExprData1(pExpr) as i32;
        } else if (pk == ExprKind.RealLiteral) {
          prio = self.dae.getExprRealValue(pExpr) as i32;
        }
      }
      if (aNameId != 0) {
        self.ocPotentialRoots.push(aNameId);
        self.ocPotentialRootPrios.push(prio);
        self.ocPotentialRootCount++;
      }
    } else if (isIsRoot && argCount >= 1) {
      let aNameId = self.resolveOverconstrainedArgName(self.exprVisitor.tempBuffer.get(argStart));
      if (aNameId != 0) {
        self.ocQueriedRoots.push(aNameId);
        self.ocQueriedRootCount++;
      }
    }

    self.exprVisitor.tempBuffer.length = argStart;
  }

export function kc_matchOcEndpoint(self: ModelicaFlattener, pool: ArenaStringPool, nameId: u32, targetId: u32) : boolean {
    if (nameId == targetId) return true;
    if (pool.hasPrefix(nameId, targetId)) {
      let tLen = pool.getLength(targetId);
      let nOff = pool.getOffset(nameId);
      let nextChar = pool.charBuffer.get(nOff + tLen);
      if (nextChar == 91 || nextChar == 46) return true;
    }
    return false;
  }

export function kc_isBrokenOcPair(self: ModelicaFlattener, nameAId: u32, nameBId: u32) : boolean {
    if (self.brokenOcConnCount == 0) return false;
    let pool = self.dae.getStringPool();
    for (let i: u32 = 0; i < self.brokenOcConnCount; i++) {
      let uId = self.brokenOcConnU.get(i);
      let vId = self.brokenOcConnV.get(i);
      let matchAB = self.matchOcEndpoint(pool, nameAId, uId) && self.matchOcEndpoint(pool, nameBId, vId);
      let matchBA = self.matchOcEndpoint(pool, nameAId, vId) && self.matchOcEndpoint(pool, nameBId, uId);
      if (matchAB || matchBA) return true;
    }
    return false;
  }

export function kc_resolveOverconstrainedGraph(self: ModelicaFlattener) : void {
    if (self.ocBranchCount == 0 && self.ocRootCount == 0 && self.ocPotentialRootCount == 0) {
      return;
    }

    let pool = self.dae.getStringPool();
    let initialEqCount = self.dae.eqCount;

    let nodeMap = changetype<UnmanagedMap64>(createMap64(64));
    let nodeList = new Array<u32>();

    for (let i: u32 = 0; i < self.ocRoots.length && i < self.ocRootCount; i++) {
      let n = self.ocRoots.get(i);
      if (!nodeMap.has(n)) {
        nodeMap.set(n, nodeList.length);
        nodeList.push(n);
      }
    }
    for (let i: u32 = 0; i < self.ocPotentialRoots.length && i < self.ocPotentialRootCount; i++) {
      let n = self.ocPotentialRoots.get(i);
      if (!nodeMap.has(n)) {
        nodeMap.set(n, nodeList.length);
        nodeList.push(n);
      }
    }
    for (let i: u32 = 0; i < self.ocBranchCount; i++) {
      let na = self.ocBranchA.get(i);
      let nb = self.ocBranchB.get(i);
      if (!nodeMap.has(na)) {
        nodeMap.set(na, nodeList.length);
        nodeList.push(na);
      }
      if (!nodeMap.has(nb)) {
        nodeMap.set(nb, nodeList.length);
        nodeList.push(nb);
      }
    }
    for (let i: u32 = 0; i < self.ocQueriedRoots.length && i < self.ocQueriedRootCount; i++) {
      let n = self.ocQueriedRoots.get(i);
      if (!nodeMap.has(n)) {
        nodeMap.set(n, nodeList.length);
        nodeList.push(n);
      }
    }

    if (nodeList.length == 0) return;

    let suffixes = new Array<u32>();
    let hasEmptySuffix = false;

    for (let e: u32 = 0; e < initialEqCount; e++) {
      let eq = EqAccessor.at(self.dae.getEqData(), e);
      if (eq.isConnect) {
        let lhsExpr = eq.lhs;
        let rhsExpr = eq.rhs;
        if (lhsExpr < self.dae.exprCount && rhsExpr < self.dae.exprCount) {
          let lhs = ExprAccessor.at(self.dae.getExprData(), lhsExpr);
          let rhs = ExprAccessor.at(self.dae.getExprData(), rhsExpr);
          if (lhs.isName && rhs.isName) {
            let fromNameId = lhs.varId;
            let toNameId = rhs.varId;
            for (let i = 0; i < nodeList.length; i++) {
              let n = nodeList[i];
              if (n == fromNameId || n == toNameId) {
                hasEmptySuffix = true;
              } else {
                if (pool.hasPrefix(n, fromNameId)) {
                  let suff = pool.getSuffixAfterPrefix(n, fromNameId);
                  if (suff != 0) {
                    let found = false;
                    for (let s = 0; s < suffixes.length; s++) {
                      if (suffixes[s] == suff) { found = true; break; }
                    }
                    if (!found) suffixes.push(suff);
                  }
                }
                if (pool.hasPrefix(n, toNameId)) {
                  let suff = pool.getSuffixAfterPrefix(n, toNameId);
                  if (suff != 0) {
                    let found = false;
                    for (let s = 0; s < suffixes.length; s++) {
                      if (suffixes[s] == suff) { found = true; break; }
                    }
                    if (!found) suffixes.push(suff);
                  }
                }
              }
            }
          }
        }
      }
    }
    if (suffixes.length == 0 && !hasEmptySuffix) {
      hasEmptySuffix = true;
    }

    let uf = new Array<i32>(nodeList.length);
    for (let i = 0; i < nodeList.length; i++) uf[i] = i;

    // Union all branch edges first
    for (let i: u32 = 0; i < self.ocBranchCount; i++) {
      let na = self.ocBranchA.get(i);
      let nb = self.ocBranchB.get(i);
      let idxA = nodeMap.get(na) as i32;
      let idxB = nodeMap.get(nb) as i32;
      let ra = idxA;
      while (uf[ra] != ra) ra = uf[ra];
      let rb = idxB;
      while (uf[rb] != rb) rb = uf[rb];
      if (ra != rb) {
        uf[rb] = ra;
      }
    }

    // Process connect equations in reverse order
    for (let e: i32 = (initialEqCount as i32) - 1; e >= 0; e--) {
      let eq = EqAccessor.at(self.dae.getEqData(), e as u32);
      if (eq.isConnect) {
        let lhsExpr = eq.lhs;
        let rhsExpr = eq.rhs;
        if (lhsExpr < self.dae.exprCount && rhsExpr < self.dae.exprCount) {
          let lhs = ExprAccessor.at(self.dae.getExprData(), lhsExpr);
          let rhs = ExprAccessor.at(self.dae.getExprData(), rhsExpr);
          if (lhs.isName && rhs.isName) {
            let fromNameId = lhs.varId;
            let toNameId = rhs.varId;

            let maxSfx = suffixes.length + (hasEmptySuffix ? 1 : 0);
            for (let s = 0; s < maxSfx; s++) {
              let sfx = (s < suffixes.length) ? suffixes[s] : 0;
              let u = sfx != 0 ? pool.concatIds(fromNameId, sfx) : fromNameId;
              let v = sfx != 0 ? pool.concatIds(toNameId, sfx) : toNameId;

              let hasU = nodeMap.has(u) || (self.componentTypesPtr != 0 && self.componentTypes.has(u)) || self.dae.lookupVariableByName(u) >= 0;
              let hasV = nodeMap.has(v) || (self.componentTypesPtr != 0 && self.componentTypes.has(v)) || self.dae.lookupVariableByName(v) >= 0;
              if (!hasU || !hasV) continue;

              if (!nodeMap.has(u)) {
                nodeMap.set(u, nodeList.length);
                nodeList.push(u);
                uf.push((nodeList.length - 1) as i32);
              }
              if (!nodeMap.has(v)) {
                nodeMap.set(v, nodeList.length);
                nodeList.push(v);
                uf.push((nodeList.length - 1) as i32);
              }

              let idxU = nodeMap.get(u) as i32;
              let idxV = nodeMap.get(v) as i32;
              let ru = idxU;
              while (uf[ru] != ru) ru = uf[ru];
              let rv = idxV;
              while (uf[rv] != rv) rv = uf[rv];

              if (ru == rv) {
                if (self.ocBranchCount > 0) {
                  self.brokenOcConnU.push(u);
                  self.brokenOcConnV.push(v);
                  self.brokenOcConnCount++;
                }
              } else {
                uf[rv] = ru;
              }
            }
          }
        }
      }
    }

    // Select roots per connected component
    for (let r = 0; r < nodeList.length; r++) {
      if (uf[r] != r) continue;
      let explicitRoot: u32 = 0;
      let bestPotentialRoot: u32 = 0;
      let bestPrio: i32 = 0x7fffffff;
      let firstNode: u32 = 0;

      for (let i = 0; i < nodeList.length; i++) {
        let rootOfI = i;
        while (uf[rootOfI] != rootOfI) rootOfI = uf[rootOfI];
        if (rootOfI == r) {
          let nodeNameId = nodeList[i];
          if (firstNode == 0) firstNode = nodeNameId;
          for (let er: u32 = 0; er < self.ocRootCount; er++) {
            if (self.ocRoots.get(er) == nodeNameId) {
              explicitRoot = nodeNameId;
              self.selectedRoots.add(nodeNameId);
              break;
            }
          }
          for (let pr: u32 = 0; pr < self.ocPotentialRootCount; pr++) {
            if (self.ocPotentialRoots.get(pr) == nodeNameId) {
              let p = self.ocPotentialRootPrios.get(pr);
              if (p < bestPrio) {
                bestPrio = p;
                bestPotentialRoot = nodeNameId;
              }
            }
          }
        }
      }

      if (explicitRoot == 0) {
        if (bestPotentialRoot != 0) {
          self.selectedRoots.add(bestPotentialRoot);
        } else if (firstNode != 0) {
          self.selectedRoots.add(firstNode);
        }
      }
    }
  }

export function kc_getEqualityConstraintResidueLen(self: ModelicaFlattener, typeNameId: u32) : u32 {
    let pool = self.dae.getStringPool();
    let classLoc = self.findClassLoc(self.currentClassLoc, typeNameId, pool);
    if (locIsNull(classLoc)) return 1;

    let eqConstId = internStaticString(pool, "equalityConstraint");
    let fnLoc = findClassDefinitionLoc(classLoc, eqConstId, pool);
    if (locIsNull(fnLoc)) return 1;

    let stk = new Array<u64>();
    stk.push(fnLoc);
    while (stk.length > 0) {
      let cur = stk.pop();
      let ct = locType(cur);
      if (cur != fnLoc && ct == SyntaxType.CLASS_DEFINITION) continue;
      if (ct == SyntaxType.COMPONENT_CLAUSE) {
        let isOutput = !locIsNull(locFindChild(cur, SyntaxType.TOKEN_OUTPUT)) ||
                       !locIsNull(locFindMatchingDescendant(cur, "output"));
        if (isOutput) {
          let compDecl = locFindDescendant(cur, SyntaxType.COMPONENT_DECLARATION);
          if (!locIsNull(compDecl)) {
            let arrSub = locFindDescendant(compDecl, SyntaxType.ARRAY_SUBSCRIPTS);
            if (!locIsNull(arrSub)) {
              let subCh = locFindDescendant(arrSub, SyntaxType.SUBSCRIPT);
              if (locIsNull(subCh)) subCh = arrSub;
              let numLoc = locFindDescendant(subCh, SyntaxType.UNSIGNED_INTEGER);
              if (locIsNull(numLoc)) numLoc = locFindDescendant(subCh, SyntaxType.TOKEN_UNSIGNED_INT_ALT);
              if (locIsNull(numLoc)) numLoc = locFindDescendant(subCh, SyntaxType.UNSIGNED_NUMBER);
              if (!locIsNull(numLoc)) {
                return locParseInt(numLoc) as u32;
              }
            }
            return 1;
          }
        }
        continue;
      }
      if (ct == SyntaxType.EQUATION_SECTION || ct == SyntaxType.ALGORITHM_SECTION || ct == SyntaxType.ANNOTATION_CLAUSE) {
        continue;
      }
      let sibs = new Array<u64>();
      let ch = locFirstChild(cur);
      while (!locIsNull(ch)) {
        sibs.push(ch);
        ch = locNextSibling(ch);
      }
      for (let si = sibs.length - 1; si >= 0; si--) stk.push(sibs[si]);
    }
    return 1;
  }

  /**
   * Expands connect() equations from the DAE into potential equalities and flow balances.
   */
export function kc_expandConnections(self: ModelicaFlattener, omcCompatibility: boolean = false) : u32 {
    let pool = self.dae.getStringPool();
    let initialEqCount = self.dae.eqCount;
    let varCount = self.dae.varCount;

    self.resolveOverconstrainedGraph();

    let compStart = self.tempBuffer.length;
    for (let i: u32 = 0; i < initialEqCount; i++) {
      let eq = EqAccessor.at(self.dae.getEqData(), i);
      if (eq.isConnect) {
        let lhsExpr = eq.lhs;
        let rhsExpr = eq.rhs;
        if (lhsExpr < self.dae.exprCount && rhsExpr < self.dae.exprCount) {
          let lhs = ExprAccessor.at(self.dae.getExprData(), lhsExpr);
          let rhs = ExprAccessor.at(self.dae.getExprData(), rhsExpr);
          if (lhs.isName && rhs.isName) {
            let fromNameId = lhs.varId;
            let toNameId = rhs.varId;

            let fromExact = self.dae.lookupVariableByName(fromNameId);
            let toExact = self.dae.lookupVariableByName(toNameId);
            if (fromExact >= 0 && toExact >= 0) {
              if (!self.dae.isVarRemoved(fromExact as u32) && !self.dae.isVarRemoved(toExact as u32)) {
                if (!self.isBrokenOcPair(fromNameId, toNameId)) {
                  self.ensureUfCapacity(fromExact as u32);
                  self.ensureUfCapacity(toExact as u32);
                  self.unionSets(fromExact as u32, toExact as u32);
                  self.disjointSet.incrementCardinality(fromExact as u32);
                  self.disjointSet.incrementCardinality(toExact as u32);
                }
              }
            } else {
              self.tempBuffer.push(fromNameId);
              self.tempBuffer.push(toNameId);
            }
          }
        }
      }
    }

    let compPairs = (self.tempBuffer.length - compStart) / 2;
    if (compPairs > 0) {
      for (let v: u32 = 0; v < varCount; v++) {
        if (self.dae.isVarRemoved(v)) continue;
        let vNameId = self.dae.getVarNameId(v);
        for (let p: u32 = 0; p < compPairs; p++) {
          let fromNameId = self.tempBuffer.get(compStart + p * 2);
          let toNameId = self.tempBuffer.get(compStart + p * 2 + 1);
          if (pool.hasPrefix(vNameId, fromNameId)) {
            let suffId = pool.getSuffixAfterPrefix(vNameId, fromNameId);
            if (suffId != 0) {
              let targetNameId = pool.concatIds(toNameId, suffId);
              let toVar = self.dae.lookupVariableByName(targetNameId);
              if (toVar >= 0 && !self.dae.isVarRemoved(toVar as u32)) {
                if (!self.isBrokenOcPair(vNameId, targetNameId)) {
                  self.ensureUfCapacity(v);
                  self.ensureUfCapacity(toVar as u32);
                  self.unionSets(v, toVar as u32);
                  self.disjointSet.incrementCardinality(v);
                  self.disjointSet.incrementCardinality(toVar as u32);
                }
              }
            }
          }
        }
      }
    }
    self.tempBuffer.length = compStart;

    // Emit equalityConstraint(u, v) = {0.0, ...} for broken overconstrained connection loops
    if (self.brokenOcConnCount > 0) {
      let dotEqConstraintId = internStaticString(pool, ".equalityConstraint");
      let plainEqConstraintId = internStaticString(pool, "equalityConstraint");

      for (let i: u32 = 0; i < self.brokenOcConnCount; i++) {
        let uNameId = self.brokenOcConnU.get(i);
        let vNameId = self.brokenOcConnV.get(i);

        let typeNameId: u32 = 0;
        if (self.componentTypesPtr != 0) {
          if (self.componentTypes.has(uNameId)) {
            typeNameId = self.componentTypes.get(uNameId) as u32;
          } else if (self.componentTypes.has(vNameId)) {
            typeNameId = self.componentTypes.get(vNameId) as u32;
          }
        }

        let residueLen = typeNameId != 0 ? self.getEqualityConstraintResidueLen(typeNameId) : 1;
        if (residueLen > 0) {
          let fnNameId = typeNameId != 0 ? pool.concatIds(typeNameId, dotEqConstraintId) : plainEqConstraintId;
          let uExpr = self.dae.addExpression(ExprKind.Name, uNameId);
          let vExpr = self.dae.addExpression(ExprKind.Name, vNameId);
          let callExpr = self.dae.addCall(fnNameId as i32, uExpr, 2);
          self.dae.addExpression(ExprKind.Tuple, 0, vExpr, 0);

          let zeroExpr = self.dae.addRealLiteral(0.0);
          let rhsCtor = self.dae.addExpression(ExprKind.ArrayCtor, residueLen, zeroExpr, 0xffffffff);
          for (let z: u32 = 1; z < residueLen; z++) {
            self.dae.addExpression(ExprKind.Tuple, 0, zeroExpr, 0xffffffff);
          }
          self.dae.addEquation(EqKind.Simple, callExpr, rhsCtor, FLAG_EQ_OVERCONSTRAINED);
        }
      }
    }

    return self.finalizeConnections(omcCompatibility);
  }
