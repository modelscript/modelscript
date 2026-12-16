// SPDX-License-Identifier: AGPL-3.0-or-later
// Method-of-Lines (MOL) 1D PDE-to-DAE Discretization Helper for DaeBuilder.

import { stdAlloc } from "../alloc/arena";
import { stdBufI32, stdBufNew, stdBufSlice, stdBufStr, stdBufDataPtr, stdBufLen } from "../text/buf";
import { DAE_TYPE_REAL, DAE_VAR_CONTINUOUS } from "./dae-model";
import {
  DAE_CAUS_LOCAL,
  DAE_VFLAG_NONE,
  DB_EQ_SIMPLE,
  DB_OP_ADD,
  DB_OP_MUL,
  DB_OP_SUB,
  DaeBuilder,
  VarId,
  dbAddEq,
  dbAddVar,
  dbExprBin,
  dbExprDer,
  dbExprReal,
  dbExprVar,
} from "./dae-builder";

// Discretizes 1D Heat Equation dT/dt = alpha * d^2T/dx^2 on nCells interior nodes
// with Dirichlet boundaries (tLeft, tRight) directly into DaeBuilder. Returns first cell varId.
export fn molHeat1D(
  bp: usize,
  prefixPtr: usize,
  prefixLen: i32,
  nCells: i32,
  alpha: f64,
  dx: f64,
  tLeft: f64,
  tRight: f64,
  tInit: f64
): i32 {
  if (nCells <= 0 || dx <= 0.0) return -1;
  let invDx2: f64 = alpha / (dx * dx);
  let firstId: i32 = -1;

  for (let i: i32 = 0; i < nCells; i += 1) {
    let nb: usize = stdBufNew(prefixLen + 16);
    stdBufSlice(nb, prefixPtr, prefixLen);
    stdBufStr(nb, "_" as ptr<u8>);
    stdBufI32(nb, i);
    let vid: i32 = dbAddVar(bp, stdBufDataPtr(nb), stdBufLen(nb), DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, tInit);
    if (i == 0) firstId = vid;
  }

  for (let i: i32 = 0; i < nCells; i += 1) {
    let tCur: i32 = dbExprVar(bp, firstId + i);
    let tPrev: i32 = i == 0 ? dbExprReal(bp, tLeft) : dbExprVar(bp, firstId + i - 1);
    let tNext: i32 = i == nCells - 1 ? dbExprReal(bp, tRight) : dbExprVar(bp, firstId + i + 1);
    let twoTCur: i32 = dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, 2.0), tCur);
    let lap: i32 = dbExprBin(bp, DB_OP_ADD, dbExprBin(bp, DB_OP_SUB, tPrev, twoTCur), tNext);
    let rhs: i32 = dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, invDx2), lap);
    dbAddEq(bp, DB_EQ_SIMPLE, dbExprDer(bp, tCur), rhs, 0);
  }
  return firstId;
}

export newtype CellIdx = i32;

export enum PdeBcKind {
  Dirichlet = 0,
  NeumannZeroFlux = 1,
}

export enum PdeEquationKind {
  Heat1D = 0,
}

export struct PdeMolBuilder {
  daePtr: usize;
  nCells: i32;
  dx: f64;
  firstVarId: i32;
  bcKind: i32;

  fn create(daePtr: usize, nCells: i32, dx: f64): ptr<PdeMolBuilder> {
    let p: usize = stdAlloc(sizeof(PdeMolBuilder));
    let m: ptr<PdeMolBuilder> = p as ptr<PdeMolBuilder>;
    m.daePtr = daePtr;
    m.nCells = nCells > 0 ? nCells : 0;
    m.dx = dx;
    m.firstVarId = -1;
    m.bcKind = PdeBcKind.Dirichlet as i32;
    return m;
  }

  fn fromBuilder(b: ptr<DaeBuilder>, nCells: i32, dx: f64): ptr<PdeMolBuilder> {
    return PdeMolBuilder.create(b as usize, nCells, dx);
  }

  fn setBcKind(self: ptr<PdeMolBuilder>, bc: PdeBcKind): void {
    if ((self as usize) == 0) return;
    self.bcKind = bc as i32;
  }

  fn buildHeat1D(
    self: ptr<PdeMolBuilder>,
    prefixPtr: usize,
    prefixLen: i32,
    alpha: f64,
    tLeft: f64,
    tRight: f64,
    tInit: f64
  ): VarId {
    if ((self as usize) == 0 || self.nCells <= 0 || self.dx <= 0.0) return (-1) as VarId;
    if (self.bcKind == (PdeBcKind.Dirichlet as i32)) {
      let fid: i32 = molHeat1D(
        self.daePtr,
        prefixPtr,
        prefixLen,
        self.nCells,
        alpha,
        self.dx,
        tLeft,
        tRight,
        tInit
      );
      self.firstVarId = fid;
      return fid as VarId;
    }
    let bp: usize = self.daePtr;
    let n: i32 = self.nCells;
    let invDx2: f64 = alpha / (self.dx * self.dx);
    let firstId: i32 = -1;
    for (let i: i32 = 0; i < n; i += 1) {
      let nb: usize = stdBufNew(prefixLen + 16);
      stdBufSlice(nb, prefixPtr, prefixLen);
      stdBufStr(nb, "_" as ptr<u8>);
      stdBufI32(nb, i);
      let vid: i32 = dbAddVar(bp, stdBufDataPtr(nb), stdBufLen(nb), DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, tInit);
      if (i == 0) firstId = vid;
    }
    for (let i: i32 = 0; i < n; i += 1) {
      let tCur: i32 = dbExprVar(bp, firstId + i);
      let tPrev: i32 = i == 0 ? tCur : dbExprVar(bp, firstId + i - 1);
      let tNext: i32 = i == n - 1 ? tCur : dbExprVar(bp, firstId + i + 1);
      let twoTCur: i32 = dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, 2.0), tCur);
      let lap: i32 = dbExprBin(bp, DB_OP_ADD, dbExprBin(bp, DB_OP_SUB, tPrev, twoTCur), tNext);
      let rhs: i32 = dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, invDx2), lap);
      dbAddEq(bp, DB_EQ_SIMPLE, dbExprDer(bp, tCur), rhs, 0);
    }
    self.firstVarId = firstId;
    return firstId as VarId;
  }

  fn cellVar(self: ptr<PdeMolBuilder>, cell: CellIdx): VarId {
    let c: i32 = cell as i32;
    if ((self as usize) == 0 || self.firstVarId < 0 || c < 0 || c >= self.nCells) return (-1) as VarId;
    return (self.firstVarId + c) as VarId;
  }

  fn cellCount(self: ptr<PdeMolBuilder>): i32 {
    if ((self as usize) == 0) return 0;
    return self.nCells;
  }
}
