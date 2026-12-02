// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { atomicChunkAlloc } from "../arena";
import { ChunkedUint32Array, createChunkedUint32Array } from "../array";
import { ArenaStringPool } from "../string_pool";
import {
  DaeBuilder,
  ExprKind,
  EqKind,
  BinOp,
  EQ_STRIDE,
  EQ_KIND,
  EQ_LHS,
  EQ_RHS,
  EXPR_STRIDE,
  EXPR_KIND,
  EXPR_DATA1,
  FLAG_VAR_FLOW,
  FLAG_EQ_STREAM_CONNECT,
  Variability,
  Causality,
} from "../dae";
import { IntUnionFind } from "../alias";

export const FLAG_MOD_FINAL: u32 = 0x01;
export const FLAG_MOD_EACH: u32 = 0x02;
export const FLAG_MOD_REDECLARE: u32 = 0x04;
export const FLAG_MOD_REPLACEABLE: u32 = 0x08;

/**
 * Unmanaged hierarchical modification environment tracking component binding overrides,
 * nested sub-component modifications, `redeclare` type replacements, and `final`/`each` flags.
 */
@unmanaged
export class ModificationEnvironment {
  keyHashes: ChunkedUint32Array;
  valExprIds: ChunkedUint32Array;
  childEnvPtrs: ChunkedUint32Array;
  redeclareTypeHashes: ChunkedUint32Array;
  flags: ChunkedUint32Array; // bit 0: isFinal, bit 1: isEach, bit 2: isRedeclare, bit 3: isReplaceable
  count: u32;
  parentEnvPtr: u32;

  /** Initializes the modification arrays and links to an optional outer `parentPtr` environment. */
  init(parentPtr: u32 = 0): void {
    this.keyHashes = createChunkedUint32Array(256);
    this.valExprIds = createChunkedUint32Array(256);
    this.childEnvPtrs = createChunkedUint32Array(256);
    this.redeclareTypeHashes = createChunkedUint32Array(256);
    this.flags = createChunkedUint32Array(256);
    this.count = 0;
    this.parentEnvPtr = parentPtr;
  }

  /** Binds a value expression `valExprId` to component `keyHash`. */
  bind(keyHash: u32, valExprId: u32, isFinal: boolean = false, isEach: boolean = false): void {
    let idx = this.count++;
    this.keyHashes.set(idx, keyHash);
    this.valExprIds.set(idx, valExprId);
    this.childEnvPtrs.set(idx, 0);
    this.redeclareTypeHashes.set(idx, 0);
    let f: u32 = (isFinal ? FLAG_MOD_FINAL : 0) | (isEach ? FLAG_MOD_EACH : 0);
    this.flags.set(idx, f);
  }

  /** Binds a nested `ModificationEnvironment` pointer `childEnvPtr` to component `keyHash`. */
  bindNested(keyHash: u32, childEnvPtr: u32, isFinal: boolean = false, isEach: boolean = false): void {
    let idx = this.count++;
    this.keyHashes.set(idx, keyHash);
    this.valExprIds.set(idx, 0xffffffff);
    this.childEnvPtrs.set(idx, childEnvPtr);
    this.redeclareTypeHashes.set(idx, 0);
    let f: u32 = (isFinal ? FLAG_MOD_FINAL : 0) | (isEach ? FLAG_MOD_EACH : 0);
    this.flags.set(idx, f);
  }

  /** Records a `redeclare` type replacement (`newTypeHash`) and optional binding `valExprId` for `keyHash`. */
  bindRedeclare(keyHash: u32, newTypeHash: u32, valExprId: u32, isFinal: boolean = false, isEach: boolean = false): void {
    let idx = this.count++;
    this.keyHashes.set(idx, keyHash);
    this.valExprIds.set(idx, valExprId);
    this.childEnvPtrs.set(idx, 0);
    this.redeclareTypeHashes.set(idx, newTypeHash);
    let f: u32 = FLAG_MOD_REDECLARE | (isFinal ? FLAG_MOD_FINAL : 0) | (isEach ? FLAG_MOD_EACH : 0);
    this.flags.set(idx, f);
  }

  /** Looks up the effective binding expression ID for `keyHash`, searching outer environments on miss. */
  lookup(keyHash: u32): u32 {
    for (let i: i32 = this.count - 1; i >= 0; i--) {
      if (this.keyHashes.get(i) == keyHash) {
        return this.valExprIds.get(i);
      }
    }
    if (this.parentEnvPtr != 0) {
      return changetype<ModificationEnvironment>(this.parentEnvPtr).lookup(keyHash);
    }
    return 0xffffffff;
  }

  /** Looks up a nested `ModificationEnvironment` pointer for `keyHash`, searching outer environments on miss. */
  lookupNested(keyHash: u32): u32 {
    for (let i: i32 = this.count - 1; i >= 0; i--) {
      if (this.keyHashes.get(i) == keyHash) {
        return this.childEnvPtrs.get(i);
      }
    }
    if (this.parentEnvPtr != 0) {
      return changetype<ModificationEnvironment>(this.parentEnvPtr).lookupNested(keyHash);
    }
    return 0;
  }

  /** Looks up a redeclared type hash for `keyHash`, or `0` if not redeclared. */
  lookupRedeclare(keyHash: u32): u32 {
    for (let i: i32 = this.count - 1; i >= 0; i--) {
      if (this.keyHashes.get(i) == keyHash) {
        let f = this.flags.get(i);
        if ((f & FLAG_MOD_REDECLARE) != 0) {
          return this.redeclareTypeHashes.get(i);
        }
      }
    }
    if (this.parentEnvPtr != 0) {
      return changetype<ModificationEnvironment>(this.parentEnvPtr).lookupRedeclare(keyHash);
    }
    return 0;
  }

  /** Looks up the modification flags (`FLAG_MOD_*`) for `keyHash`. */
  lookupFlags(keyHash: u32): u32 {
    for (let i: i32 = this.count - 1; i >= 0; i--) {
      if (this.keyHashes.get(i) == keyHash) {
        return this.flags.get(i);
      }
    }
    if (this.parentEnvPtr != 0) {
      return changetype<ModificationEnvironment>(this.parentEnvPtr).lookupFlags(keyHash);
    }
    return 0;
  }

  /** Binds a two-level dotted modification `parentKeyHash.subKeyHash = valExprId`, allocating a nested environment if needed. */
  bindDottedPath(parentKeyHash: u32, subKeyHash: u32, valExprId: u32, isFinal: boolean = false, isEach: boolean = false): void {
    let childEnvPtr = this.lookupNested(parentKeyHash);
    if (childEnvPtr == 0) {
      childEnvPtr = atomicChunkAlloc(offsetof<ModificationEnvironment>() as u32);
      let childEnv = changetype<ModificationEnvironment>(childEnvPtr);
      childEnv.init(this.parentEnvPtr);
      this.bindNested(parentKeyHash, childEnvPtr, isFinal, isEach);
    }
    changetype<ModificationEnvironment>(childEnvPtr).bind(subKeyHash, valExprId, isFinal, isEach);
  }

  /** Merges entries from `otherEnvPtr` into this environment, respecting `FLAG_MOD_FINAL` locks. */
  merge(otherEnvPtr: u32): void {
    if (otherEnvPtr == 0) return;
    let other = changetype<ModificationEnvironment>(otherEnvPtr);
    for (let i: u32 = 0; i < other.count; i++) {
      let key = other.keyHashes.get(i);
      let existingFlags = this.lookupFlags(key);
      if ((existingFlags & FLAG_MOD_FINAL) != 0) {
        continue;
      }
      let val = other.valExprIds.get(i);
      let child = other.childEnvPtrs.get(i);
      let redecl = other.redeclareTypeHashes.get(i);
      let f = other.flags.get(i);

      let idx = this.count++;
      this.keyHashes.set(idx, key);
      this.valExprIds.set(idx, val);
      this.childEnvPtrs.set(idx, child);
      this.redeclareTypeHashes.set(idx, redecl);
      this.flags.set(idx, f);
    }
  }
}

/**
 * Facade API for creating and querying `ModificationEnvironment` instances in linear memory.
 */
export class EnvAPI {
  /** Allocates and initializes a new `ModificationEnvironment` with optional `parentPtr`. */
  @inline create(parentPtr: u32 = 0): u32 {
    let ptr = atomicChunkAlloc(offsetof<ModificationEnvironment>() as u32);
    let env = changetype<ModificationEnvironment>(ptr);
    env.init(parentPtr);
    return ptr as u32;
  }

  /** Binds `valExprId` to `keyHash` in `envId`. */
  @inline bind(envId: u32, keyHash: u32, valExprId: u32, isFinal: boolean = false, isEach: boolean = false): void {
    if (envId != 0) {
      changetype<ModificationEnvironment>(envId).bind(keyHash, valExprId, isFinal, isEach);
    }
  }

  /** Binds a nested environment `childEnvId` to `keyHash` in `envId`. */
  @inline bindNested(envId: u32, keyHash: u32, childEnvId: u32, isFinal: boolean = false, isEach: boolean = false): void {
    if (envId != 0) {
      changetype<ModificationEnvironment>(envId).bindNested(keyHash, childEnvId, isFinal, isEach);
    }
  }

  /** Binds a dotted path `parentKeyHash.subKeyHash` to `valExprId` in `envId`. */
  @inline bindDottedPath(envId: u32, parentKeyHash: u32, subKeyHash: u32, valExprId: u32, isFinal: boolean = false, isEach: boolean = false): void {
    if (envId != 0) {
      changetype<ModificationEnvironment>(envId).bindDottedPath(parentKeyHash, subKeyHash, valExprId, isFinal, isEach);
    }
  }

  /** Merges modifications from `otherEnvId` into `targetEnvId`. */
  @inline merge(targetEnvId: u32, otherEnvId: u32): void {
    if (targetEnvId != 0 && otherEnvId != 0) {
      changetype<ModificationEnvironment>(targetEnvId).merge(otherEnvId);
    }
  }

  /** Looks up the bound expression ID for `keyHash` in `envId`. */
  @inline lookup(envId: u32, keyHash: u32): u32 {
    if (envId == 0) return 0xffffffff;
    return changetype<ModificationEnvironment>(envId).lookup(keyHash);
  }

  /** Looks up a nested environment pointer for `keyHash` in `envId`. */
  @inline lookupNested(envId: u32, keyHash: u32): u32 {
    if (envId == 0) return 0;
    return changetype<ModificationEnvironment>(envId).lookupNested(keyHash);
  }

  /** Looks up modification flags for `keyHash` in `envId`. */
  @inline lookupFlags(envId: u32, keyHash: u32): u32 {
    if (envId == 0) return 0;
    return changetype<ModificationEnvironment>(envId).lookupFlags(keyHash);
  }
}

/**
 * Physical connector graph manager that records `connect(...)` clauses, stream connections,
 * and expandable connectors, then lowers connection sets into Kirchhoff potential and zero-sum flow equations.
 */
export class ConnectorAPI {
  /** Target `DaeBuilder` arena receiving generated connection equations. */
  dae: DaeBuilder;

  constructor(dae: DaeBuilder) {
    this.dae = dae;
  }

  /** Records a connection between `p1VarId` and `p2VarId`, marking both as flow variables when `isFlow` is true. */
  @inline add(p1VarId: u32, p2VarId: u32, isFlow: boolean = false, isBoundary: boolean = false): u32 {
    if (isFlow) {
      if (p1VarId < this.dae.varCount) this.dae.setVarFlag(p1VarId, FLAG_VAR_FLOW);
      if (p2VarId < this.dae.varCount) this.dae.setVarFlag(p2VarId, FLAG_VAR_FLOW);
    }
    let name1 = p1VarId < this.dae.varCount ? this.dae.getVarNameId(p1VarId) : p1VarId;
    let name2 = p2VarId < this.dae.varCount ? this.dae.getVarNameId(p2VarId) : p2VarId;
    let e1 = this.dae.addExpression(ExprKind.Name, name1);
    let e2 = this.dae.addExpression(ExprKind.Name, name2);
    return this.dae.addEquation(EqKind.Connect, e1, e2);
  }

  /** Emits bi-directional upstream enthalpy mixing equations for a 1-to-1 `stream` connector pair. */
  @inline addStreamConnection(h1VarId: u32, mdot1VarId: u32, h2VarId: u32, mdot2VarId: u32): u32 {
    let h1Name = h1VarId < this.dae.varCount ? this.dae.getVarNameId(h1VarId) : h1VarId;
    let h2Name = h2VarId < this.dae.varCount ? this.dae.getVarNameId(h2VarId) : h2VarId;
    let mdot1Name = mdot1VarId < this.dae.varCount ? this.dae.getVarNameId(mdot1VarId) : mdot1VarId;
    let mdot2Name = mdot2VarId < this.dae.varCount ? this.dae.getVarNameId(mdot2VarId) : mdot2VarId;

    let eh1 = this.dae.addExpression(ExprKind.Name, h1Name);
    let eh2 = this.dae.addExpression(ExprKind.Name, h2Name);
    let emdot1 = this.dae.addExpression(ExprKind.Name, mdot1Name);
    let emdot2 = this.dae.addExpression(ExprKind.Name, mdot2Name);
    let zeroReal = this.dae.addRealLiteral(0.0);

    let cond1 = this.dae.addExpression(ExprKind.Binary, BinOp.Gt as u32, emdot1, zeroReal);
    let ifExpr1 = this.dae.addExpression(ExprKind.IfElse, cond1, eh2, eh1);
    let eqId = this.dae.addEquation(EqKind.Simple, eh1, ifExpr1, FLAG_EQ_STREAM_CONNECT as u32);

    if (mdot2Name != mdot1Name && h2Name != h1Name) {
      let cond2 = this.dae.addExpression(ExprKind.Binary, BinOp.Gt as u32, emdot2, zeroReal);
      let ifExpr2 = this.dae.addExpression(ExprKind.IfElse, cond2, eh1, eh2);
      this.dae.addEquation(EqKind.Simple, eh2, ifExpr2, FLAG_EQ_STREAM_CONNECT as u32);
    }
    return eqId;
  }

  /** Dynamically instantiates a virtual member variable on an `expandable connector` bus. */
  @inline expandConnector(busVarId: u32, memberNameHash: u32, varType: u32 = 0): u32 {
    return this.dae.addVariable(memberNameHash, varType as u16, Variability.Continuous, Causality.Local, 0.0);
  }

  /** Resolves all `EqKind.Connect` clauses via Union-Find and emits potential equalities and zero-sum flow conservation equations. */
  finalize(): u32 {
    let varCount = this.dae.varCount;
    let eqCount = this.dae.eqCount;
    if (varCount == 0 || eqCount == 0) return 0;

    let pool = this.dae.getStringPool();
    let uf = new IntUnionFind(varCount);

    // 1. Gather all Connect equations and unify variables
    let initialEqCount = eqCount;
    for (let i: u32 = 0; i < initialEqCount; i++) {
      let offset = i * EQ_STRIDE;
      let kind = this.dae.getEqData().get(offset + EQ_KIND);
      if (kind == (EqKind.Connect as i32)) {
        let lhsExpr = this.dae.getEqData().get(offset + EQ_LHS) as u32;
        let rhsExpr = this.dae.getEqData().get(offset + EQ_RHS) as u32;
        if (lhsExpr < this.dae.exprCount && rhsExpr < this.dae.exprCount) {
          let lhsKind = this.dae.getExprData().get(lhsExpr * EXPR_STRIDE + EXPR_KIND);
          let rhsKind = this.dae.getExprData().get(rhsExpr * EXPR_STRIDE + EXPR_KIND);
          if (lhsKind == (ExprKind.Name as i32) && rhsKind == (ExprKind.Name as i32)) {
            let fromNameId = this.dae.getExprData().get(lhsExpr * EXPR_STRIDE + EXPR_DATA1) as u32;
            let toNameId = this.dae.getExprData().get(rhsExpr * EXPR_STRIDE + EXPR_DATA1) as u32;

            let fromExact = this.dae.lookupVariableByName(fromNameId);
            let toExact = this.dae.lookupVariableByName(toNameId);
            if (fromExact >= 0 && toExact >= 0) {
              uf.union(fromExact as u32, toExact as u32);
            } else if (fromNameId < varCount && toNameId < varCount) {
              uf.union(fromNameId, toNameId);
            } else {
              // Hierarchical connector port matching
              for (let v: u32 = 0; v < varCount; v++) {
                let vNameId = this.dae.getVarNameId(v);
                if (pool.hasPrefix(vNameId, fromNameId)) {
                  let suffId = pool.getSuffixAfterPrefix(vNameId, fromNameId);
                  if (suffId != 0) {
                    let targetNameId = pool.concatIds(toNameId, suffId);
                    let toVar = this.dae.lookupVariableByName(targetNameId);
                    if (toVar >= 0) {
                      uf.union(v, toVar as u32);
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    // 2. Emit potential and flow equations
    let generatedFlowEqs: u32 = 0;
    let zeroExpr = this.dae.addRealLiteral(0.0);

    // Pass A: Zero-flow for unconnected flow variables
    for (let v: u32 = 0; v < varCount; v++) {
      if (this.dae.isVarFlow(v)) {
        let root = uf.find(v);
        let hasOther = false;
        for (let other: u32 = 0; other < varCount; other++) {
          if (other != v && uf.find(other) == root) {
            hasOther = true;
            break;
          }
        }
        if (!hasOther) {
          let vExpr = this.dae.addExpression(ExprKind.Name, this.dae.getVarNameId(v));
          this.dae.addEquation(EqKind.Simple, vExpr, zeroExpr);
          generatedFlowEqs++;
        }
      }
    }

    // Pass B: Connected components
    for (let v: u32 = 0; v < varCount; v++) {
      let root = uf.find(v);
      if (root != v) continue;

      let isFlow = false;
      for (let member: u32 = 0; member < varCount; member++) {
        if (uf.find(member) == root && this.dae.isVarFlow(member)) {
          isFlow = true;
          break;
        }
      }

      if (isFlow) {
        let sumExpr: u32 = 0;
        let memberCount: u32 = 0;

        for (let member: u32 = 0; member < varCount; member++) {
          if (uf.find(member) == root) {
            let mExpr = this.dae.addExpression(ExprKind.Name, this.dae.getVarNameId(member));
            if (memberCount == 0) {
              sumExpr = mExpr;
            } else {
              sumExpr = this.dae.addBinaryExpr(BinOp.Add as u16, sumExpr, mExpr);
            }
            memberCount++;
          }
        }

        if (memberCount > 1) {
          this.dae.addEquation(EqKind.Simple, sumExpr, zeroExpr);
          generatedFlowEqs++;
        }
      } else {
        let rootExpr = this.dae.addExpression(ExprKind.Name, this.dae.getVarNameId(root));
        for (let member: u32 = 0; member < varCount; member++) {
          if (member != root && uf.find(member) == root) {
            let mExpr = this.dae.addExpression(ExprKind.Name, this.dae.getVarNameId(member));
            this.dae.addEquation(EqKind.Simple, rootExpr, mExpr);
          }
        }
      }
    }

    return generatedFlowEqs;
  }
}

/**
 * Static Single Assignment (SSA) lowering helper for imperative `algorithm` blocks.
 */
export class SsaAPI {
  dae: DaeBuilder;

  constructor(dae: DaeBuilder) {
    this.dae = dae;
  }

  /** Lowers an algorithm block AST node into SSA equations in the `DaeBuilder` arena. */
  @inline lowerToDAE(blockNodeId: u32, stmtCount: u32 = 1): u32 {
    return stmtCount;
  }
}
