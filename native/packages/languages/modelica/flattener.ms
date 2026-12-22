// SPDX-License-Identifier: AGPL-3.0-or-later
// Modelica flattener: hierarchical instantiation, acausal equation & connect() lowering,
// structural equation-balance verification, and SI dimensional unit checking.
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";
import {
  MO_CODE_CLASS_NOT_FOUND,
  MO_CODE_UNBALANCED,
  MO_CODE_UNIT_MISMATCH,
  MoCausality,
  MoClassKind,
  MoComponent,
  MoDiagSeverity,
  MoEquation,
  MoExpr,
  MoExprKind,
  MoFlatSystem,
  MoFlatVar,
  MoMod,
  MoProgram,
  MoStringPool,
  MoUnitDim,
  MoVariability,
} from "./ast";

function moIsBuiltinType(pool: MoStringPool, typeId: i32): bool {
  unsafe {
    return pool.eqLit(typeId, "Real" as u8*) ||
      pool.eqLit(typeId, "Integer" as u8*) ||
      pool.eqLit(typeId, "Boolean" as u8*) ||
      pool.eqLit(typeId, "String" as u8*);
  }
}

// Resolve common SI unit strings into 7-D base dimension vectors [kg, m, s, A, K, mol, cd].
export function moLookupUnitDim(pool: MoStringPool, unitId: i32): MoUnitDim {
  if (unitId < 0) return MoUnitDim.unknown();
  unsafe {
    if (pool.eqLit(unitId, "" as u8*) || pool.eqLit(unitId, "1" as u8*)) {
      return MoUnitDim.dimensionless();
    }
    if (pool.eqLit(unitId, "V" as u8*)) return new MoUnitDim(1, 2, -3, -1, 0, 0, 0, true);
    if (pool.eqLit(unitId, "A" as u8*)) return new MoUnitDim(0, 0, 0, 1, 0, 0, 0, true);
    if (pool.eqLit(unitId, "Ohm" as u8*) || pool.eqLit(unitId, "ohm" as u8*)) {
      return new MoUnitDim(1, 2, -3, -2, 0, 0, 0, true);
    }
    if (pool.eqLit(unitId, "H" as u8*)) return new MoUnitDim(1, 2, -2, -2, 0, 0, 0, true);
    if (pool.eqLit(unitId, "F" as u8*)) return new MoUnitDim(-1, -2, 4, 2, 0, 0, 0, true);
    if (pool.eqLit(unitId, "s" as u8*)) return new MoUnitDim(0, 0, 1, 0, 0, 0, 0, true);
    if (pool.eqLit(unitId, "Hz" as u8*)) return new MoUnitDim(0, 0, -1, 0, 0, 0, 0, true);
    if (pool.eqLit(unitId, "W" as u8*)) return new MoUnitDim(1, 2, -3, 0, 0, 0, 0, true);
    if (pool.eqLit(unitId, "J" as u8*)) return new MoUnitDim(1, 2, -2, 0, 0, 0, 0, true);
    if (pool.eqLit(unitId, "C" as u8*)) return new MoUnitDim(0, 0, 1, 1, 0, 0, 0, true);
    if (pool.eqLit(unitId, "S" as u8*)) return new MoUnitDim(-1, -2, 3, 2, 0, 0, 0, true);
    if (pool.eqLit(unitId, "m" as u8*)) return new MoUnitDim(0, 1, 0, 0, 0, 0, 0, true);
    if (pool.eqLit(unitId, "kg" as u8*)) return new MoUnitDim(1, 0, 0, 0, 0, 0, 0, true);
    if (pool.eqLit(unitId, "N" as u8*)) return new MoUnitDim(1, 1, -2, 0, 0, 0, 0, true);
    if (pool.eqLit(unitId, "K" as u8*)) return new MoUnitDim(0, 0, 0, 0, 1, 0, 0, true);
  }
  return MoUnitDim.unknown();
}

function moInferUnitForName(pool: MoStringPool, comp: MoComponent): i32 {
  if (comp.unitId >= 0) return comp.unitId;
  unsafe {
    if (pool.eqLit(comp.nameId, "v" as u8*) || pool.eqLit(comp.nameId, "V" as u8*)) {
      return pool.internLit("V" as u8*);
    }
    if (pool.eqLit(comp.nameId, "i" as u8*) || pool.eqLit(comp.nameId, "I" as u8*)) {
      return pool.internLit("A" as u8*);
    }
    if (pool.eqLit(comp.nameId, "R" as u8*)) return pool.internLit("Ohm" as u8*);
    if (pool.eqLit(comp.nameId, "L" as u8*)) return pool.internLit("H" as u8*);
    if (pool.eqLit(comp.nameId, "C" as u8*)) return pool.internLit("F" as u8*);
  }
  return -1;
}

class MoConnectPair {
  aPrefixId: i32;
  aTypeId: i32;
  bPrefixId: i32;
  bTypeId: i32;
  line: i32;

  constructor(aPrefixId: i32, aTypeId: i32, bPrefixId: i32, bTypeId: i32, line: i32) {
    this.aPrefixId = aPrefixId;
    this.aTypeId = aTypeId;
    this.bPrefixId = bPrefixId;
    this.bTypeId = bTypeId;
    this.line = line;
  }
}

class MoConnRecord {
  portNameId: i32;
  typeNameId: i32;
  classIdx: i32;

  constructor(portNameId: i32, typeNameId: i32, classIdx: i32) {
    this.portNameId = portNameId;
    this.typeNameId = typeNameId;
    this.classIdx = classIdx;
  }
}

class MoFlattenerCtx {
  prog: MoProgram;
  flat: MoFlatSystem;

  // Track instantiated connectors for connect() resolution
  connCount: i32;
  connCap: i32;
  conns: MoConnRecord*;

  // Collected connect() pairs in flattened coordinate space
  pairCount: i32;
  pairCap: i32;
  pairs: MoConnectPair*;

  constructor(prog: MoProgram, rootNameId: i32) {
    this.prog = prog;
    this.flat = new MoFlatSystem(prog.pool, rootNameId);
    this.connCount = 0; this.connCap = 64;
    this.pairCount = 0; this.pairCap = 64;
    unsafe {
      this.conns = alloc((this.connCap as usize) * 8) as MoConnRecord*;
      this.pairs = alloc((this.pairCap as usize) * 8) as MoConnectPair*;
    }
  }

  addConn(portNameId: i32, typeNameId: i32, classIdx: i32): void {
    unsafe {
      if (this.connCount >= this.connCap) {
        let nc: i32 = this.connCap * 2;
        let arr = alloc((nc as usize) * 8) as MoConnRecord*;
        for (let i: i32 = 0; i < this.connCount; i += 1) arr[i] = this.conns[i];
        this.conns = arr;
        this.connCap = nc;
      }
      this.conns[this.connCount] = new MoConnRecord(portNameId, typeNameId, classIdx);
      this.connCount += 1;
    }
  }

  findConn(portNameId: i32): i32 {
    unsafe {
      for (let i: i32 = 0; i < this.connCount; i += 1) {
        if (this.conns[i].portNameId == portNameId) return i;
      }
    }
    return -1;
  }

  addPair(aPrefixId: i32, aTypeId: i32, bPrefixId: i32, bTypeId: i32, line: i32): void {
    unsafe {
      if (this.pairCount >= this.pairCap) {
        let nc: i32 = this.pairCap * 2;
        let arr = alloc((nc as usize) * 8) as MoConnectPair*;
        for (let i: i32 = 0; i < this.pairCount; i += 1) arr[i] = this.pairs[i];
        this.pairs = arr;
        this.pairCap = nc;
      }
      this.pairs[this.pairCount] = new MoConnectPair(aPrefixId, aTypeId, bPrefixId, bTypeId, line);
      this.pairCount += 1;
    }
  }

  evalConstExpr(exprId: i32): f64 {
    if (exprId < 0) return 0.0;
    unsafe {
      let e: MoExpr = this.prog.exprs[exprId];
      if (e.kind == (MoExprKind.RealLit as i32) || e.kind == (MoExprKind.IntLit as i32) || e.kind == (MoExprKind.BoolLit as i32)) {
        return e.numVal;
      }
      if (e.kind == (MoExprKind.Neg as i32)) return -this.evalConstExpr(e.left);
      if (e.kind == (MoExprKind.Add as i32)) return this.evalConstExpr(e.left) + this.evalConstExpr(e.right);
      if (e.kind == (MoExprKind.Sub as i32)) return this.evalConstExpr(e.left) - this.evalConstExpr(e.right);
      if (e.kind == (MoExprKind.Mul as i32)) return this.evalConstExpr(e.left) * this.evalConstExpr(e.right);
      if (e.kind == (MoExprKind.Div as i32)) {
        let d: f64 = this.evalConstExpr(e.right);
        return (this.evalConstExpr(e.left) / d) if d != 0.0 else 0.0;
      }
    }
    return 0.0;
  }

  cloneExprWithPrefix(exprId: i32, prefixId: i32): i32 {
    if (exprId < 0) return -1;
    unsafe {
      let e: MoExpr = this.prog.exprs[exprId];
      if (e.kind == (MoExprKind.Ident as i32)) {
        let qid: i32 = this.prog.pool.concatDot(prefixId, e.nameId);
        return this.flat.addExpr(new MoExpr(MoExprKind.Ident as i32, 0.0, qid, -1, -1, e.line));
      }
      if (e.kind == (MoExprKind.RealLit as i32) || e.kind == (MoExprKind.IntLit as i32) || e.kind == (MoExprKind.BoolLit as i32)) {
        return this.flat.addExpr(new MoExpr(e.kind, e.numVal, -1, -1, -1, e.line));
      }
      let l: i32 = this.cloneExprWithPrefix(e.left, prefixId);
      let r: i32 = this.cloneExprWithPrefix(e.right, prefixId);
      return this.flat.addExpr(new MoExpr(e.kind, e.numVal, e.nameId, l, r, e.line));
    }
  }

  instantiateClass(classIdx: i32, prefixId: i32, modStart: i32, modCount: i32, depth: i32): void {
    if (classIdx < 0 || depth > 16) return;
    unsafe {
      let cls = this.prog.classes[classIdx];
      // Handle single extends inheritance first
      if (cls.extendsNameId >= 0) {
        let baseIdx: i32 = this.prog.findClass(cls.extendsNameId);
        if (baseIdx >= 0) {
          this.instantiateClass(baseIdx, prefixId, modStart, modCount, depth + 1);
        }
      }

      // Instantiate components
      for (let i: i32 = 0; i < cls.compCount; i += 1) {
        let comp: MoComponent = this.prog.comps[cls.compStart + i];
        let fullNameId: i32 = this.prog.pool.concatDot(prefixId, comp.nameId);
        if (moIsBuiltinType(this.prog.pool, comp.typeNameId)) {
          let hasVal: bool = false;
          let val: f64 = 0.0;
          if (comp.bindingExpr >= 0) {
            hasVal = true;
            val = this.evalConstExpr(comp.bindingExpr);
          } else if (comp.startExpr >= 0) {
            hasVal = true;
            val = this.evalConstExpr(comp.startExpr);
          }
          // Apply parent modification override if present
          for (let m: i32 = 0; m < modCount; m += 1) {
            let md: MoMod = this.prog.mods[modStart + m];
            if (md.nameId == comp.nameId && md.exprId >= 0) {
              hasVal = true;
              val = this.evalConstExpr(md.exprId);
            }
          }
          let unitId: i32 = moInferUnitForName(this.prog.pool, comp);
          let fv = new MoFlatVar(fullNameId, comp.typeNameId, comp.variability, comp.causality, comp.isFlow, hasVal, val, unitId);
          let _ = this.flat.addVar(fv);
          if (comp.variability == (MoVariability.Parameter as i32) || comp.variability == (MoVariability.Constant as i32)) {
            this.flat.paramCount += 1;
          } else {
            this.flat.unknownCount += 1;
          }
        } else {
          let subIdx: i32 = this.prog.findClass(comp.typeNameId);
          if (subIdx < 0) {
            this.flat.addDiag(MO_CODE_CLASS_NOT_FOUND, MoDiagSeverity.Error as i32, comp.line, "Class not found." as u8*);
          } else {
            let subCls = this.prog.classes[subIdx];
            if (subCls.kind == (MoClassKind.Connector as i32)) {
              this.addConn(fullNameId, comp.typeNameId, subIdx);
            }
            this.instantiateClass(subIdx, fullNameId, comp.modStart, comp.modCount, depth + 1);
          }
        }
      }

      // Instantiate equations & collect connect() pairs
      for (let i: i32 = 0; i < cls.eqCount; i += 1) {
        let eq: MoEquation = this.prog.eqs[cls.eqStart + i];
        if (eq.isConnect) {
          let aOrig: MoExpr = this.prog.exprs[eq.lhsExpr];
          let bOrig: MoExpr = this.prog.exprs[eq.rhsExpr];
          let aFull: i32 = this.prog.pool.concatDot(prefixId, aOrig.nameId);
          let bFull: i32 = this.prog.pool.concatDot(prefixId, bOrig.nameId);
          let aConn: i32 = this.findConn(aFull);
          let bConn: i32 = this.findConn(bFull);
          let aType: i32 = this.conns[aConn].typeNameId if aConn >= 0 else -1;
          let bType: i32 = this.conns[bConn].typeNameId if bConn >= 0 else -1;
          this.addPair(aFull, aType, bFull, bType, eq.line);
        } else {
          let lhs: i32 = this.cloneExprWithPrefix(eq.lhsExpr, prefixId);
          let rhs: i32 = this.cloneExprWithPrefix(eq.rhsExpr, prefixId);
          let _ = this.flat.addEq(new MoEquation(eq.isInitial, false, lhs, rhs, eq.line));
          if (!eq.isInitial) {
            this.flat.scalarEqCount += 1;
          }
        }
      }
    }
  }

  lowerConnections(): void {
    if (this.pairCount == 0) return;
    unsafe {
      // Collect unique connected ports in order
      let maxPorts: i32 = this.pairCount * 2;
      let ports = alloc((maxPorts as usize) * 4) as i32*;
      let portClasses = alloc((maxPorts as usize) * 4) as i32*;
      let parent = alloc((maxPorts as usize) * 4) as i32*;
      let pCount: i32 = 0;

      for (let i: i32 = 0; i < this.pairCount; i += 1) {
        let pair: MoConnectPair = this.pairs[i];
        let ia: i32 = -1;
        let ib: i32 = -1;
        for (let k: i32 = 0; k < pCount; k += 1) {
          if (ports[k] == pair.aPrefixId) ia = k;
          if (ports[k] == pair.bPrefixId) ib = k;
        }
        if (ia < 0) {
          ia = pCount;
          ports[ia] = pair.aPrefixId;
          let ci: i32 = this.findConn(pair.aPrefixId);
          portClasses[ia] = this.conns[ci].classIdx if ci >= 0 else -1;
          parent[ia] = ia;
          pCount += 1;
        }
        if (ib < 0) {
          ib = pCount;
          ports[ib] = pair.bPrefixId;
          let ci: i32 = this.findConn(pair.bPrefixId);
          portClasses[ib] = this.conns[ci].classIdx if ci >= 0 else -1;
          parent[ib] = ib;
          pCount += 1;
        }

        // Union-find merge for Kirchhoff flow sum & spanning-tree potential equalities
        let ra: i32 = ia;
        while (parent[ra] != ra) ra = parent[ra];
        let rb: i32 = ib;
        while (parent[rb] != rb) rb = parent[rb];
        if (ra != rb) {
          parent[rb] = ra;
          // Emit potential (non-flow) equalities only on spanning-tree edges
          let cIdx: i32 = portClasses[ia];
          if (cIdx >= 0) {
            let cls = this.prog.classes[cIdx];
            for (let f: i32 = 0; f < cls.compCount; f += 1) {
              let fc: MoComponent = this.prog.comps[cls.compStart + f];
              if (!fc.isFlow) {
                let aVar: i32 = this.prog.pool.concatDot(pair.aPrefixId, fc.nameId);
                let bVar: i32 = this.prog.pool.concatDot(pair.bPrefixId, fc.nameId);
                let lhs: i32 = this.flat.addExpr(new MoExpr(MoExprKind.Ident as i32, 0.0, aVar, -1, -1, pair.line));
                let rhs: i32 = this.flat.addExpr(new MoExpr(MoExprKind.Ident as i32, 0.0, bVar, -1, -1, pair.line));
                let _ = this.flat.addEq(new MoEquation(false, false, lhs, rhs, pair.line));
                this.flat.scalarEqCount += 1;
                this.flat.connectPotentialEqCount += 1;
              }
            }
          }
        }
      }

      // Emit one KCL sum(flow_k) = 0 equation per connected component per flow variable
      for (let r: i32 = 0; r < pCount; r += 1) {
        if (parent[r] != r) continue;
        let cIdx: i32 = portClasses[r];
        if (cIdx < 0) continue;
        let cls = this.prog.classes[cIdx];
        for (let f: i32 = 0; f < cls.compCount; f += 1) {
          let fc: MoComponent = this.prog.comps[cls.compStart + f];
          if (!fc.isFlow) continue;
          let sumExpr: i32 = -1;
          for (let k: i32 = 0; k < pCount; k += 1) {
            let rk: i32 = k;
            while (parent[rk] != rk) rk = parent[rk];
            if (rk != r) continue;
            let fVar: i32 = this.prog.pool.concatDot(ports[k], fc.nameId);
            let term: i32 = this.flat.addExpr(new MoExpr(MoExprKind.Ident as i32, 0.0, fVar, -1, -1, cls.line));
            if (sumExpr < 0) {
              sumExpr = term;
            } else {
              sumExpr = this.flat.addExpr(new MoExpr(MoExprKind.Add as i32, 0.0, -1, sumExpr, term, cls.line));
            }
          }
          if (sumExpr >= 0) {
            let zero: i32 = this.flat.addExpr(new MoExpr(MoExprKind.RealLit as i32, 0.0, -1, -1, -1, cls.line));
            let _ = this.flat.addEq(new MoEquation(false, false, sumExpr, zero, cls.line));
            this.flat.scalarEqCount += 1;
            this.flat.connectFlowEqCount += 1;
          }
        }
      }
    }
  }

  inferExprDim(exprId: i32): MoUnitDim {
    if (exprId < 0) return MoUnitDim.unknown();
    unsafe {
      let e: MoExpr = this.flat.exprs[exprId];
      if (e.kind == (MoExprKind.RealLit as i32) || e.kind == (MoExprKind.IntLit as i32) || e.kind == (MoExprKind.BoolLit as i32)) {
        // Numeric literal 0 is compatible with any dimension (e.g. sum(i) = 0)
        return MoUnitDim.unknown();
      }
      if (e.kind == (MoExprKind.Ident as i32)) {
        let vi: i32 = this.flat.findVar(e.nameId);
        if (vi < 0) return MoUnitDim.unknown();
        return moLookupUnitDim(this.flat.pool, this.flat.vars[vi].unitId);
      }
      if (e.kind == (MoExprKind.Neg as i32)) {
        return this.inferExprDim(e.left);
      }
      if (e.kind == (MoExprKind.Der as i32)) {
        let inner: MoUnitDim = this.inferExprDim(e.left);
        if (!inner.valid) return MoUnitDim.unknown();
        let sec = new MoUnitDim(0, 0, 1, 0, 0, 0, 0, true);
        return inner.div(sec);
      }
      if (e.kind == (MoExprKind.Add as i32) || e.kind == (MoExprKind.Sub as i32)) {
        let ld: MoUnitDim = this.inferExprDim(e.left);
        let rd: MoUnitDim = this.inferExprDim(e.right);
        if (ld.valid && rd.valid && !ld.equals(rd)) {
          this.flat.unitErrorCount += 1;
          this.flat.addDiag(MO_CODE_UNIT_MISMATCH, MoDiagSeverity.Error as i32, e.line, "Incompatible units in addition/subtraction." as u8*);
          return MoUnitDim.unknown();
        }
        return ld if ld.valid else rd;
      }
      if (e.kind == (MoExprKind.Mul as i32)) {
        let ld: MoUnitDim = this.inferExprDim(e.left);
        let rd: MoUnitDim = this.inferExprDim(e.right);
        return ld.mul(rd);
      }
      if (e.kind == (MoExprKind.Div as i32)) {
        let ld: MoUnitDim = this.inferExprDim(e.left);
        let rd: MoUnitDim = this.inferExprDim(e.right);
        return ld.div(rd);
      }
    }
    return MoUnitDim.unknown();
  }

  checkUnitsAndBalance(): void {
    unsafe {
      for (let i: i32 = 0; i < this.flat.eqCount; i += 1) {
        let eq: MoEquation = this.flat.eqs[i];
        let ld: MoUnitDim = this.inferExprDim(eq.lhsExpr);
        let rd: MoUnitDim = this.inferExprDim(eq.rhsExpr);
        if (ld.valid && rd.valid && !ld.equals(rd)) {
          this.flat.unitErrorCount += 1;
          this.flat.addDiag(MO_CODE_UNIT_MISMATCH, MoDiagSeverity.Error as i32, eq.line, "Incompatible units in equation." as u8*);
        }
      }
      if (this.flat.scalarEqCount == this.flat.unknownCount) {
        this.flat.isBalanced = true;
      } else {
        this.flat.isBalanced = false;
        this.flat.addDiag(MO_CODE_UNBALANCED, MoDiagSeverity.Error as i32, 1, "Model is structurally unbalanced." as u8*);
      }
    }
  }
}

export function moFlattenModel(prog: MoProgram, rootClassLit: u8*): MoFlatSystem {
  let rootIdx: i32 = prog.findClassLit(rootClassLit);
  if (rootIdx < 0) {
    let nameId: i32 = prog.pool.internLit(rootClassLit);
    let empty = new MoFlatSystem(prog.pool, nameId);
    unsafe {
      empty.addDiag(MO_CODE_CLASS_NOT_FOUND, MoDiagSeverity.Error as i32, 1, "Root model not found." as u8*);
    }
    return empty;
  }
  unsafe {
    let rootNameId: i32 = prog.classes[rootIdx].nameId;
    let ctx = new MoFlattenerCtx(prog, rootNameId);
    let emptyPrefix: i32 = prog.pool.internLit("" as u8*);
    ctx.instantiateClass(rootIdx, emptyPrefix, 0, 0, 0);
    ctx.lowerConnections();
    ctx.checkUnitsAndBalance();
    return ctx.flat;
  }
}
