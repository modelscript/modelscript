// SPDX-License-Identifier: AGPL-3.0-or-later
// 1D & 2D Method-of-Lines (MOL) Finite-Difference PDE-to-DAE Discretization.
import { String } from "../text/string";
import { StringBuffer } from "../text/string-buffer";
import { DAE_OP_ADD, DAE_OP_MUL, DAE_OP_SUB, DaeModel } from "./dae-model";
import { daeAddSimpleEq, daeAddStateVar, daeExprBin, daeExprDerVar, daeExprReal, daeExprVar } from "./dae-builder";

function molCellName1D(prefix: String, idx: i32): String {
  let sb: StringBuffer = new StringBuffer(prefix.len + 16);
  let sep: String = "_";
  sb.append(prefix);
  sb.append(sep);
  sb.appendI32(idx);
  return sb.toString();
}

function molCellName2D(prefix: String, ix: i32, iy: i32): String {
  let sb: StringBuffer = new StringBuffer(prefix.len + 24);
  let sep: String = "_";
  sb.append(prefix);
  sb.append(sep);
  sb.appendI32(ix);
  sb.append(sep);
  sb.appendI32(iy);
  return sb.toString();
}

// 1D Heat equation: dT/dt = alpha * d^2T/dx^2 on `nCells` interior nodes with Dirichlet BCs.
// Returns varId of first cell.
export function daeMolHeat1D(
  m: DaeModel,
  prefix: String,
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
    let vid: i32 = daeAddStateVar(m, molCellName1D(prefix, i), tInit);
    if (i == 0) firstId = vid;
  }
  for (let i: i32 = 0; i < nCells; i += 1) {
    let tCur: i32 = daeExprVar(m, firstId + i);
    let tPrev: i32 = daeExprReal(m, tLeft) if i == 0 else daeExprVar(m, firstId + i - 1);
    let tNext: i32 = daeExprReal(m, tRight) if i == nCells - 1 else daeExprVar(m, firstId + i + 1);
    let twoTCur: i32 = daeExprBin(m, DAE_OP_MUL, daeExprReal(m, 2.0), tCur);
    let lap: i32 = daeExprBin(m, DAE_OP_ADD, daeExprBin(m, DAE_OP_SUB, tPrev, twoTCur), tNext);
    let rhs: i32 = daeExprBin(m, DAE_OP_MUL, daeExprReal(m, invDx2), lap);
    daeAddSimpleEq(m, daeExprDerVar(m, firstId + i), rhs);
  }
  return firstId;
}

// 1D Heat equation with zero-flux Neumann boundary conditions (conserves total thermal energy!).
export function daeMolHeat1DNeumann(
  m: DaeModel,
  prefix: String,
  nCells: i32,
  alpha: f64,
  dx: f64,
  tInit: f64
): i32 {
  if (nCells <= 0 || dx <= 0.0) return -1;
  let invDx2: f64 = alpha / (dx * dx);
  let firstId: i32 = -1;
  for (let i: i32 = 0; i < nCells; i += 1) {
    let vid: i32 = daeAddStateVar(m, molCellName1D(prefix, i), tInit);
    if (i == 0) firstId = vid;
  }
  for (let i: i32 = 0; i < nCells; i += 1) {
    let tCur: i32 = daeExprVar(m, firstId + i);
    let tPrev: i32 = daeExprVar(m, firstId + i) if i == 0 else daeExprVar(m, firstId + i - 1);
    let tNext: i32 = daeExprVar(m, firstId + i) if i == nCells - 1 else daeExprVar(m, firstId + i + 1);
    let twoTCur: i32 = daeExprBin(m, DAE_OP_MUL, daeExprReal(m, 2.0), tCur);
    let lap: i32 = daeExprBin(m, DAE_OP_ADD, daeExprBin(m, DAE_OP_SUB, tPrev, twoTCur), tNext);
    let rhs: i32 = daeExprBin(m, DAE_OP_MUL, daeExprReal(m, invDx2), lap);
    daeAddSimpleEq(m, daeExprDerVar(m, firstId + i), rhs);
  }
  return firstId;
}

// 1D Wave equation u_tt = c^2 u_xx lowered to first-order system (u_i, v_i).
// Returns varId of u_0 (v_0 sits at u_0 + nCells).
export function daeMolWave1D(
  m: DaeModel,
  prefix: String,
  nCells: i32,
  cSpeed: f64,
  dx: f64,
  uLeft: f64,
  uRight: f64,
  uInit: f64,
  vInit: f64
): i32 {
  if (nCells <= 0 || dx <= 0.0) return -1;
  let c2InvDx2: f64 = (cSpeed * cSpeed) / (dx * dx);
  let uPrefixSb: StringBuffer = new StringBuffer(prefix.len + 4);
  let uSuf: String = "_u";
  uPrefixSb.append(prefix);
  uPrefixSb.append(uSuf);
  let uPrefix: String = uPrefixSb.toString();

  let vPrefixSb: StringBuffer = new StringBuffer(prefix.len + 4);
  let vSuf: String = "_v";
  vPrefixSb.append(prefix);
  vPrefixSb.append(vSuf);
  let vPrefix: String = vPrefixSb.toString();

  let firstU: i32 = -1;
  for (let i: i32 = 0; i < nCells; i += 1) {
    let vid: i32 = daeAddStateVar(m, molCellName1D(uPrefix, i), uInit);
    if (i == 0) firstU = vid;
  }
  let firstV: i32 = -1;
  for (let i: i32 = 0; i < nCells; i += 1) {
    let vid: i32 = daeAddStateVar(m, molCellName1D(vPrefix, i), vInit);
    if (i == 0) firstV = vid;
  }
  for (let i: i32 = 0; i < nCells; i += 1) {
    daeAddSimpleEq(m, daeExprDerVar(m, firstU + i), daeExprVar(m, firstV + i));
    let uCur: i32 = daeExprVar(m, firstU + i);
    let uPrev: i32 = daeExprReal(m, uLeft) if i == 0 else daeExprVar(m, firstU + i - 1);
    let uNext: i32 = daeExprReal(m, uRight) if i == nCells - 1 else daeExprVar(m, firstU + i + 1);
    let twoUCur: i32 = daeExprBin(m, DAE_OP_MUL, daeExprReal(m, 2.0), uCur);
    let lap: i32 = daeExprBin(m, DAE_OP_ADD, daeExprBin(m, DAE_OP_SUB, uPrev, twoUCur), uNext);
    let rhs: i32 = daeExprBin(m, DAE_OP_MUL, daeExprReal(m, c2InvDx2), lap);
    daeAddSimpleEq(m, daeExprDerVar(m, firstV + i), rhs);
  }
  return firstU;
}

// 2D Heat equation: dT/dt = alpha * (d^2T/dx^2 + d^2T/dy^2) using 5-point stencil with Dirichlet BCs.
// Returns varId of cell (0, 0). Cell (ix, iy) has varId = firstId + ix * ny + iy.
export function daeMolHeat2D(
  m: DaeModel,
  prefix: String,
  nx: i32,
  ny: i32,
  alpha: f64,
  dx: f64,
  dy: f64,
  tBoundary: f64,
  tInit: f64
): i32 {
  if (nx <= 0 || ny <= 0 || dx <= 0.0 || dy <= 0.0) return -1;
  let ax: f64 = alpha / (dx * dx);
  let ay: f64 = alpha / (dy * dy);
  let firstId: i32 = -1;
  for (let ix: i32 = 0; ix < nx; ix += 1) {
    for (let iy: i32 = 0; iy < ny; iy += 1) {
      let vid: i32 = daeAddStateVar(m, molCellName2D(prefix, ix, iy), tInit);
      if (ix == 0 && iy == 0) firstId = vid;
    }
  }
  for (let ix: i32 = 0; ix < nx; ix += 1) {
    for (let iy: i32 = 0; iy < ny; iy += 1) {
      let cid: i32 = firstId + ix * ny + iy;
      let tC: i32 = daeExprVar(m, cid);
      let tL: i32 = daeExprReal(m, tBoundary) if ix == 0 else daeExprVar(m, firstId + (ix - 1) * ny + iy);
      let tR: i32 = daeExprReal(m, tBoundary) if ix == nx - 1 else daeExprVar(m, firstId + (ix + 1) * ny + iy);
      let tD: i32 = daeExprReal(m, tBoundary) if iy == 0 else daeExprVar(m, firstId + ix * ny + (iy - 1));
      let tU: i32 = daeExprReal(m, tBoundary) if iy == ny - 1 else daeExprVar(m, firstId + ix * ny + (iy + 1));
      let twoTC: i32 = daeExprBin(m, DAE_OP_MUL, daeExprReal(m, 2.0), tC);
      let lapX: i32 = daeExprBin(m, DAE_OP_ADD, daeExprBin(m, DAE_OP_SUB, tL, twoTC), tR);
      let lapY: i32 = daeExprBin(m, DAE_OP_ADD, daeExprBin(m, DAE_OP_SUB, tD, twoTC), tU);
      let termX: i32 = daeExprBin(m, DAE_OP_MUL, daeExprReal(m, ax), lapX);
      let termY: i32 = daeExprBin(m, DAE_OP_MUL, daeExprReal(m, ay), lapY);
      daeAddSimpleEq(m, daeExprDerVar(m, cid), daeExprBin(m, DAE_OP_ADD, termX, termY));
    }
  }
  return firstId;
}
