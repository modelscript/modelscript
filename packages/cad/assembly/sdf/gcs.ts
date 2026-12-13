// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * In-WASM 2D Geometric Constraint Solver (Levenberg-Marquardt + Analytical Jacobians).
 *
 * Operates in flat StaticArray / heap arenas with zero GC allocations, solving
 * constrained 2D engineering sketches and computing exact numerical rank & DOF
 * diagnostics (`well_constrained`, `under_constrained`, `over_constrained`, `inconsistent`).
 */

export const GCS_MAX_VARS: i32 = 256;
export const GCS_MAX_CONSTRAINTS: i32 = 512;
export const GCS_MAX_EQS: i32 = 512;

export const GCS_FIXED_VAL: u8 = 1;
export const GCS_COINCIDENT: u8 = 2;
export const GCS_HORIZONTAL: u8 = 3;
export const GCS_VERTICAL: u8 = 4;
export const GCS_DISTANCE: u8 = 5;
export const GCS_HORIZ_DIST: u8 = 6;
export const GCS_VERT_DIST: u8 = 7;
export const GCS_PARALLEL: u8 = 8;
export const GCS_PERPENDICULAR: u8 = 9;
export const GCS_EQUAL_LENGTH: u8 = 10;
export const GCS_POINT_ON_LINE: u8 = 11;
export const GCS_MIDPOINT: u8 = 12;
export const GCS_TANGENT_LINE_CIRCLE: u8 = 13;
export const GCS_ANGLE: u8 = 14;

// Status codes
export const GCS_STATUS_WELL_CONSTRAINED: i32 = 0;
export const GCS_STATUS_UNDER_CONSTRAINED: i32 = 1;
export const GCS_STATUS_OVER_CONSTRAINED: i32 = 2;
export const GCS_STATUS_INCONSISTENT: i32 = 3;

const gcsVars = new StaticArray<f64>(GCS_MAX_VARS);
const gcsTrialVars = new StaticArray<f64>(GCS_MAX_VARS);
const gcsFixed = new StaticArray<u8>(GCS_MAX_VARS);
const gcsFreeVars = new StaticArray<i32>(GCS_MAX_VARS);
const gcsVarToCol = new StaticArray<i32>(GCS_MAX_VARS);

const gcsKind = new StaticArray<u8>(GCS_MAX_CONSTRAINTS);
const gcsI0 = new StaticArray<u32>(GCS_MAX_CONSTRAINTS);
const gcsI1 = new StaticArray<u32>(GCS_MAX_CONSTRAINTS);
const gcsI2 = new StaticArray<u32>(GCS_MAX_CONSTRAINTS);
const gcsI3 = new StaticArray<u32>(GCS_MAX_CONSTRAINTS);
const gcsI4 = new StaticArray<u32>(GCS_MAX_CONSTRAINTS);
const gcsI5 = new StaticArray<u32>(GCS_MAX_CONSTRAINTS);
const gcsI6 = new StaticArray<u32>(GCS_MAX_CONSTRAINTS);
const gcsI7 = new StaticArray<u32>(GCS_MAX_CONSTRAINTS);
const gcsVal = new StaticArray<f64>(GCS_MAX_CONSTRAINTS);

const gcsRes = new StaticArray<f64>(GCS_MAX_EQS);
const gcsTrialRes = new StaticArray<f64>(GCS_MAX_EQS);

// Dense scratch buffers resized on demand via heap.alloc / heap.realloc
let jacPtr: usize = 0;
let jacCap: i32 = 0;
let matPtr: usize = 0;
let matCap: i32 = 0;
let rhsPtr: usize = 0;
let stepPtr: usize = 0;
let vecCap: i32 = 0;

let varCount: u32 = 0;
let constraintCount: u32 = 0;
let outResidual: f64 = 0.0;
let outIterations: u32 = 0;
let outRank: u32 = 0;
let outDof: i32 = 0;
let outEqCount: u32 = 0;
let outStatus: i32 = GCS_STATUS_WELL_CONSTRAINED;

function ensureScratch(eqs: i32, cols: i32): void {
  const jacLen = eqs * cols;
  if (jacLen > jacCap) {
    let next = jacCap == 0 ? 4096 : jacCap;
    while (next < jacLen) next <<= 1;
    jacPtr = jacPtr == 0 ? heap.alloc(next * 8) : heap.realloc(jacPtr, next * 8);
    jacCap = next;
  }
  const matLen = (eqs > cols ? eqs : cols) * cols;
  if (matLen > matCap) {
    let next = matCap == 0 ? 4096 : matCap;
    while (next < matLen) next <<= 1;
    matPtr = matPtr == 0 ? heap.alloc(next * 8) : heap.realloc(matPtr, next * 8);
    matCap = next;
  }
  if (cols > vecCap) {
    let next = vecCap == 0 ? 256 : vecCap;
    while (next < cols) next <<= 1;
    rhsPtr = rhsPtr == 0 ? heap.alloc(next * 8) : heap.realloc(rhsPtr, next * 8);
    stepPtr = stepPtr == 0 ? heap.alloc(next * 8) : heap.realloc(stepPtr, next * 8);
    vecCap = next;
  }
}

export function gcsReset(): void {
  varCount = 0;
  constraintCount = 0;
  outResidual = 0.0;
  outIterations = 0;
  outRank = 0;
  outDof = 0;
  outEqCount = 0;
  outStatus = GCS_STATUS_WELL_CONSTRAINED;
}

export function gcsAllocVar(initialValue: f64, isFixed: u8): u32 {
  if (varCount >= <u32>GCS_MAX_VARS) return 0xffffffff;
  const idx = varCount;
  varCount = idx + 1;
  unchecked((gcsVars[idx] = initialValue));
  unchecked((gcsFixed[idx] = isFixed));
  return idx;
}

export function gcsSetVar(idx: u32, value: f64): void {
  if (idx < varCount) {
    unchecked((gcsVars[idx] = value));
  }
}

export function gcsGetVar(idx: u32): f64 {
  if (idx >= varCount) return 0.0;
  return unchecked(gcsVars[idx]);
}

export function gcsAddConstraint(
  kind: u8,
  i0: u32,
  i1: u32,
  i2: u32,
  i3: u32,
  i4: u32,
  i5: u32,
  i6: u32,
  i7: u32,
  targetVal: f64,
): u32 {
  if (constraintCount >= <u32>GCS_MAX_CONSTRAINTS) return 0xffffffff;
  const idx = constraintCount;
  constraintCount = idx + 1;
  unchecked((gcsKind[idx] = kind));
  unchecked((gcsI0[idx] = i0));
  unchecked((gcsI1[idx] = i1));
  unchecked((gcsI2[idx] = i2));
  unchecked((gcsI3[idx] = i3));
  unchecked((gcsI4[idx] = i4));
  unchecked((gcsI5[idx] = i5));
  unchecked((gcsI6[idx] = i6));
  unchecked((gcsI7[idx] = i7));
  unchecked((gcsVal[idx] = targetVal));
  return idx;
}

@inline
function addJac(row: i32, freeCols: i32, varIdx: u32, coeff: f64): void {
  if (varIdx >= varCount) return;
  const col = unchecked(gcsVarToCol[varIdx]);
  if (col < 0) return;
  const off = <usize>(row * freeCols + col) << 3;
  store<f64>(jacPtr + off, load<f64>(jacPtr + off) + coeff);
}

function evalSystem(
  vars: StaticArray<f64>,
  resOut: StaticArray<f64>,
  fillJac: bool,
  freeCols: i32,
): i32 {
  let row: i32 = 0;
  const cc: i32 = <i32>constraintCount;
  if (fillJac && freeCols > 0) {
    // Zero needed Jacobian rows lazily per row below, or estimate up to GCS_MAX_EQS
    // We clear each row right before filling it.
  }

  for (let c: i32 = 0; c < cc; c++) {
    const kind = unchecked(gcsKind[c]);
    const i0 = unchecked(gcsI0[c]);
    const i1 = unchecked(gcsI1[c]);
    const i2 = unchecked(gcsI2[c]);
    const i3 = unchecked(gcsI3[c]);
    const i4 = unchecked(gcsI4[c]);
    const i5 = unchecked(gcsI5[c]);
    const i6 = unchecked(gcsI6[c]);
    const i7 = unchecked(gcsI7[c]);
    const tval = unchecked(gcsVal[c]);

    const eqsForConstraint: i32 =
      kind == GCS_COINCIDENT || kind == GCS_MIDPOINT ? 2 : 1;
    if (row + eqsForConstraint > GCS_MAX_EQS) break;

    if (fillJac && freeCols > 0) {
      for (let r = row; r < row + eqsForConstraint; r++) {
        memory.fill(jacPtr + (<usize>(r * freeCols) << 3), 0, <usize>(freeCols * 8));
      }
    }

    if (kind == GCS_FIXED_VAL) {
      unchecked((resOut[row] = unchecked(vars[i0]) - tval));
      if (fillJac) addJac(row, freeCols, i0, 1.0);
      row++;
    } else if (kind == GCS_COINCIDENT) {
      unchecked((resOut[row] = unchecked(vars[i0]) - unchecked(vars[i2])));
      if (fillJac) {
        addJac(row, freeCols, i0, 1.0);
        addJac(row, freeCols, i2, -1.0);
      }
      row++;
      unchecked((resOut[row] = unchecked(vars[i1]) - unchecked(vars[i3])));
      if (fillJac) {
        addJac(row, freeCols, i1, 1.0);
        addJac(row, freeCols, i3, -1.0);
      }
      row++;
    } else if (kind == GCS_HORIZONTAL || kind == GCS_VERTICAL) {
      unchecked((resOut[row] = unchecked(vars[i0]) - unchecked(vars[i1])));
      if (fillJac) {
        addJac(row, freeCols, i0, 1.0);
        addJac(row, freeCols, i1, -1.0);
      }
      row++;
    } else if (kind == GCS_DISTANCE) {
      const dx = unchecked(vars[i2]) - unchecked(vars[i0]);
      const dy = unchecked(vars[i3]) - unchecked(vars[i1]);
      const len = Math.sqrt(dx * dx + dy * dy);
      unchecked((resOut[row] = len - tval));
      if (fillJac) {
        if (len > 1e-12) {
          const ux = dx / len;
          const uy = dy / len;
          addJac(row, freeCols, i0, -ux);
          addJac(row, freeCols, i1, -uy);
          addJac(row, freeCols, i2, ux);
          addJac(row, freeCols, i3, uy);
        } else {
          addJac(row, freeCols, i0, -1.0);
          addJac(row, freeCols, i2, 1.0);
        }
      }
      row++;
    } else if (kind == GCS_HORIZ_DIST || kind == GCS_VERT_DIST) {
      unchecked((resOut[row] = unchecked(vars[i1]) - unchecked(vars[i0]) - tval));
      if (fillJac) {
        addJac(row, freeCols, i0, -1.0);
        addJac(row, freeCols, i1, 1.0);
      }
      row++;
    } else if (kind == GCS_PARALLEL) {
      const ux = unchecked(vars[i2]) - unchecked(vars[i0]);
      const uy = unchecked(vars[i3]) - unchecked(vars[i1]);
      const vx = unchecked(vars[i6]) - unchecked(vars[i4]);
      const vy = unchecked(vars[i7]) - unchecked(vars[i5]);
      unchecked((resOut[row] = ux * vy - uy * vx));
      if (fillJac) {
        addJac(row, freeCols, i0, -vy);
        addJac(row, freeCols, i1, vx);
        addJac(row, freeCols, i2, vy);
        addJac(row, freeCols, i3, -vx);
        addJac(row, freeCols, i4, uy);
        addJac(row, freeCols, i5, -ux);
        addJac(row, freeCols, i6, -uy);
        addJac(row, freeCols, i7, ux);
      }
      row++;
    } else if (kind == GCS_PERPENDICULAR) {
      const ux = unchecked(vars[i2]) - unchecked(vars[i0]);
      const uy = unchecked(vars[i3]) - unchecked(vars[i1]);
      const vx = unchecked(vars[i6]) - unchecked(vars[i4]);
      const vy = unchecked(vars[i7]) - unchecked(vars[i5]);
      unchecked((resOut[row] = ux * vx + uy * vy));
      if (fillJac) {
        addJac(row, freeCols, i0, -vx);
        addJac(row, freeCols, i1, -vy);
        addJac(row, freeCols, i2, vx);
        addJac(row, freeCols, i3, vy);
        addJac(row, freeCols, i4, -ux);
        addJac(row, freeCols, i5, -uy);
        addJac(row, freeCols, i6, ux);
        addJac(row, freeCols, i7, uy);
      }
      row++;
    } else if (kind == GCS_EQUAL_LENGTH) {
      const ux = unchecked(vars[i2]) - unchecked(vars[i0]);
      const uy = unchecked(vars[i3]) - unchecked(vars[i1]);
      const vx = unchecked(vars[i6]) - unchecked(vars[i4]);
      const vy = unchecked(vars[i7]) - unchecked(vars[i5]);
      const l1 = Math.sqrt(ux * ux + uy * uy);
      const l2 = Math.sqrt(vx * vx + vy * vy);
      unchecked((resOut[row] = l1 - l2));
      if (fillJac) {
        if (l1 > 1e-12) {
          const uxh = ux / l1;
          const uyh = uy / l1;
          addJac(row, freeCols, i0, -uxh);
          addJac(row, freeCols, i1, -uyh);
          addJac(row, freeCols, i2, uxh);
          addJac(row, freeCols, i3, uyh);
        }
        if (l2 > 1e-12) {
          const vxh = vx / l2;
          const vyh = vy / l2;
          addJac(row, freeCols, i4, vxh);
          addJac(row, freeCols, i5, vyh);
          addJac(row, freeCols, i6, -vxh);
          addJac(row, freeCols, i7, -vyh);
        }
      }
      row++;
    } else if (kind == GCS_POINT_ON_LINE) {
      const xp = unchecked(vars[i0]);
      const yp = unchecked(vars[i1]);
      const xa = unchecked(vars[i2]);
      const ya = unchecked(vars[i3]);
      const xb = unchecked(vars[i4]);
      const yb = unchecked(vars[i5]);
      const dx = xb - xa;
      const dy = yb - ya;
      const px = xp - xa;
      const py = yp - ya;
      unchecked((resOut[row] = px * dy - py * dx));
      if (fillJac) {
        addJac(row, freeCols, i0, dy);
        addJac(row, freeCols, i1, -dx);
        addJac(row, freeCols, i2, yp - yb);
        addJac(row, freeCols, i3, xb - xp);
        addJac(row, freeCols, i4, -py);
        addJac(row, freeCols, i5, px);
      }
      row++;
    } else if (kind == GCS_MIDPOINT) {
      unchecked((resOut[row] = unchecked(vars[i0]) - 0.5 * (unchecked(vars[i2]) + unchecked(vars[i4]))));
      if (fillJac) {
        addJac(row, freeCols, i0, 1.0);
        addJac(row, freeCols, i2, -0.5);
        addJac(row, freeCols, i4, -0.5);
      }
      row++;
      unchecked((resOut[row] = unchecked(vars[i1]) - 0.5 * (unchecked(vars[i3]) + unchecked(vars[i5]))));
      if (fillJac) {
        addJac(row, freeCols, i1, 1.0);
        addJac(row, freeCols, i3, -0.5);
        addJac(row, freeCols, i5, -0.5);
      }
      row++;
    } else if (kind == GCS_TANGENT_LINE_CIRCLE) {
      const xa = unchecked(vars[i0]);
      const ya = unchecked(vars[i1]);
      const xb = unchecked(vars[i2]);
      const yb = unchecked(vars[i3]);
      const xc = unchecked(vars[i4]);
      const yc = unchecked(vars[i5]);
      const r = i6 != 0xffffffff && i6 < varCount ? unchecked(vars[i6]) : tval;
      const ux = xb - xa;
      const uy = yb - ya;
      const len = Math.sqrt(ux * ux + uy * uy);
      const wx = xc - xa;
      const wy = yc - ya;
      const cross = wx * uy - wy * ux;
      const s: f64 = cross >= 0.0 ? 1.0 : -1.0;
      if (len > 1e-12) {
        const invL = 1.0 / len;
        const invL3 = invL * invL * invL;
        unchecked((resOut[row] = s * cross * invL - r));
        if (fillJac) {
          addJac(row, freeCols, i0, s * ((yc - yb) * invL + cross * ux * invL3));
          addJac(row, freeCols, i1, s * ((xb - xc) * invL + cross * uy * invL3));
          addJac(row, freeCols, i2, s * (-wy * invL - cross * ux * invL3));
          addJac(row, freeCols, i3, s * (wx * invL - cross * uy * invL3));
          addJac(row, freeCols, i4, s * uy * invL);
          addJac(row, freeCols, i5, -s * ux * invL);
          if (i6 != 0xffffffff && i6 < varCount) {
            addJac(row, freeCols, i6, -1.0);
          }
        }
      } else {
        unchecked((resOut[row] = -r));
        if (fillJac && i6 != 0xffffffff && i6 < varCount) {
          addJac(row, freeCols, i6, -1.0);
        }
      }
      row++;
    } else if (kind == GCS_ANGLE) {
      const ux = unchecked(vars[i2]) - unchecked(vars[i0]);
      const uy = unchecked(vars[i3]) - unchecked(vars[i1]);
      const vx = unchecked(vars[i6]) - unchecked(vars[i4]);
      const vy = unchecked(vars[i7]) - unchecked(vars[i5]);
      const l1 = Math.sqrt(ux * ux + uy * uy);
      const l2 = Math.sqrt(vx * vx + vy * vy);
      const sa = Math.sin(tval);
      const ca = Math.cos(tval);
      if (l1 > 1e-12 && l2 > 1e-12) {
        const uxh = ux / l1;
        const uyh = uy / l1;
        const vxh = vx / l2;
        const vyh = vy / l2;
        const dotH = uxh * vxh + uyh * vyh;
        const crossH = uxh * vyh - uyh * vxh;
        unchecked((resOut[row] = dotH * sa - crossH * ca));
        if (fillJac) {
          const guxh = vxh * sa - vyh * ca;
          const guyh = vyh * sa + vxh * ca;
          const gvxh = uxh * sa + uyh * ca;
          const gvyh = uyh * sa - uxh * ca;
          const projU = guxh * uxh + guyh * uyh;
          const projV = gvxh * vxh + gvyh * vyh;
          const gux = (guxh - projU * uxh) / l1;
          const guy = (guyh - projU * uyh) / l1;
          const gvx = (gvxh - projV * vxh) / l2;
          const gvy = (gvyh - projV * vyh) / l2;
          addJac(row, freeCols, i0, -gux);
          addJac(row, freeCols, i1, -guy);
          addJac(row, freeCols, i2, gux);
          addJac(row, freeCols, i3, guy);
          addJac(row, freeCols, i4, -gvx);
          addJac(row, freeCols, i5, -gvy);
          addJac(row, freeCols, i6, gvx);
          addJac(row, freeCols, i7, gvy);
        }
      } else {
        unchecked((resOut[row] = 0.0));
      }
      row++;
    }
  }

  return row;
}

function solveLinearSystem(n: i32): bool {
  for (let k: i32 = 0; k < n; k++) {
    let pivotRow = k;
    let pivotAbs = Math.abs(load<f64>(matPtr + (<usize>(k * n + k) << 3)));
    for (let r = k + 1; r < n; r++) {
      const v = Math.abs(load<f64>(matPtr + (<usize>(r * n + k) << 3)));
      if (v > pivotAbs) {
        pivotAbs = v;
        pivotRow = r;
      }
    }
    if (pivotAbs < 1e-18) return false;

    if (pivotRow != k) {
      for (let c = k; c < n; c++) {
        const aOff = <usize>(k * n + c) << 3;
        const bOff = <usize>(pivotRow * n + c) << 3;
        const tmp = load<f64>(matPtr + aOff);
        store<f64>(matPtr + aOff, load<f64>(matPtr + bOff));
        store<f64>(matPtr + bOff, tmp);
      }
      const rkOff = <usize>k << 3;
      const rpOff = <usize>pivotRow << 3;
      const tmpR = load<f64>(rhsPtr + rkOff);
      store<f64>(rhsPtr + rkOff, load<f64>(rhsPtr + rpOff));
      store<f64>(rhsPtr + rpOff, tmpR);
    }

    const diag = load<f64>(matPtr + (<usize>(k * n + k) << 3));
    const rhsK = load<f64>(rhsPtr + (<usize>k << 3));
    for (let r = k + 1; r < n; r++) {
      const factor = load<f64>(matPtr + (<usize>(r * n + k) << 3)) / diag;
      if (factor == 0.0) continue;
      for (let c = k + 1; c < n; c++) {
        const rcOff = <usize>(r * n + c) << 3;
        store<f64>(
          matPtr + rcOff,
          load<f64>(matPtr + rcOff) - factor * load<f64>(matPtr + (<usize>(k * n + c) << 3)),
        );
      }
      const rrOff = <usize>r << 3;
      store<f64>(rhsPtr + rrOff, load<f64>(rhsPtr + rrOff) - factor * rhsK);
    }
  }

  for (let k = n - 1; k >= 0; k--) {
    let sum = load<f64>(rhsPtr + (<usize>k << 3));
    for (let c = k + 1; c < n; c++) {
      sum -= load<f64>(matPtr + (<usize>(k * n + c) << 3)) * load<f64>(stepPtr + (<usize>c << 3));
    }
    store<f64>(stepPtr + (<usize>k << 3), sum / load<f64>(matPtr + (<usize>(k * n + k) << 3)));
  }
  return true;
}

function computeJacobianRank(rows: i32, cols: i32): u32 {
  if (rows <= 0 || cols <= 0) return 0;
  let maxEntry: f64 = 0.0;
  const total = rows * cols;
  for (let i: i32 = 0; i < total; i++) {
    const off = <usize>i << 3;
    const v = load<f64>(jacPtr + off);
    store<f64>(matPtr + off, v);
    const av = Math.abs(v);
    if (av > maxEntry) maxEntry = av;
  }
  if (maxEntry <= 1e-12) return 0;
  const thresh = 1e-7 * maxEntry;

  let rank: i32 = 0;
  const limit = rows < cols ? rows : cols;
  for (let k: i32 = 0; k < limit; k++) {
    let bestR = k;
    let bestC = k;
    let bestAbs: f64 = 0.0;
    for (let r = k; r < rows; r++) {
      for (let c = k; c < cols; c++) {
        const av = Math.abs(load<f64>(matPtr + (<usize>(r * cols + c) << 3)));
        if (av > bestAbs) {
          bestAbs = av;
          bestR = r;
          bestC = c;
        }
      }
    }
    if (bestAbs <= thresh) break;

    if (bestR != k) {
      for (let c = k; c < cols; c++) {
        const aOff = <usize>(k * cols + c) << 3;
        const bOff = <usize>(bestR * cols + c) << 3;
        const tmp = load<f64>(matPtr + aOff);
        store<f64>(matPtr + aOff, load<f64>(matPtr + bOff));
        store<f64>(matPtr + bOff, tmp);
      }
    }
    if (bestC != k) {
      for (let r = k; r < rows; r++) {
        const aOff = <usize>(r * cols + k) << 3;
        const bOff = <usize>(r * cols + bestC) << 3;
        const tmp = load<f64>(matPtr + aOff);
        store<f64>(matPtr + aOff, load<f64>(matPtr + bOff));
        store<f64>(matPtr + bOff, tmp);
      }
    }

    const piv = load<f64>(matPtr + (<usize>(k * cols + k) << 3));
    for (let r = k + 1; r < rows; r++) {
      const factor = load<f64>(matPtr + (<usize>(r * cols + k) << 3)) / piv;
      if (factor == 0.0) continue;
      for (let c = k + 1; c < cols; c++) {
        const rcOff = <usize>(r * cols + c) << 3;
        store<f64>(
          matPtr + rcOff,
          load<f64>(matPtr + rcOff) - factor * load<f64>(matPtr + (<usize>(k * cols + c) << 3)),
        );
      }
    }
    rank++;
  }
  return <u32>rank;
}

/**
 * Solves the active 2D constraint system using Levenberg-Marquardt with exact
 * analytical Jacobians and computes rank / DOF diagnostics.
 */
export function gcsSolve(maxIter: u32, tol: f64): i32 {
  let freeCols: i32 = 0;
  const vc: i32 = <i32>varCount;
  for (let v: i32 = 0; v < vc; v++) {
    if (unchecked(gcsFixed[v]) == 0) {
      unchecked((gcsVarToCol[v] = freeCols));
      unchecked((gcsFreeVars[freeCols] = v));
      freeCols++;
    } else {
      unchecked((gcsVarToCol[v] = -1));
    }
  }

  ensureScratch(GCS_MAX_EQS, freeCols > 0 ? freeCols : 1);
  let eqCount = evalSystem(gcsVars, gcsRes, true, freeCols);
  outEqCount = <u32>eqCount;

  let maxAbsRes: f64 = 0.0;
  let cost: f64 = 0.0;
  for (let r: i32 = 0; r < eqCount; r++) {
    const rv = unchecked(gcsRes[r]);
    cost += 0.5 * rv * rv;
    const ar = Math.abs(rv);
    if (ar > maxAbsRes) maxAbsRes = ar;
  }

  outIterations = 0;
  if (freeCols > 0 && eqCount > 0) {
    let lambda: f64 = 1e-3;
    const maxI: i32 = <i32>maxIter;

    for (let iter: i32 = 0; iter < maxI; iter++) {
      if (maxAbsRes <= tol) break;

      // Form normal equations A = J^T * J + lambda * diag, b = -J^T * r
      for (let c1: i32 = 0; c1 < freeCols; c1++) {
        let gSum: f64 = 0.0;
        for (let r: i32 = 0; r < eqCount; r++) {
          gSum -= load<f64>(jacPtr + (<usize>(r * freeCols + c1) << 3)) * unchecked(gcsRes[r]);
        }
        store<f64>(rhsPtr + (<usize>c1 << 3), gSum);

        for (let c2 = c1; c2 < freeCols; c2++) {
          let sum: f64 = 0.0;
          for (let r: i32 = 0; r < eqCount; r++) {
            sum +=
              load<f64>(jacPtr + (<usize>(r * freeCols + c1) << 3)) *
              load<f64>(jacPtr + (<usize>(r * freeCols + c2) << 3));
          }
          if (c1 == c2) {
            const diagScale = sum > 1.0 ? sum : 1.0;
            sum += lambda * diagScale;
          }
          store<f64>(matPtr + (<usize>(c1 * freeCols + c2) << 3), sum);
          if (c1 != c2) {
            store<f64>(matPtr + (<usize>(c2 * freeCols + c1) << 3), sum);
          }
        }
      }

      if (!solveLinearSystem(freeCols)) {
        lambda = lambda * 10.0;
        if (lambda > 1e10) break;
        outIterations++;
        continue;
      }

      for (let v: i32 = 0; v < vc; v++) {
        unchecked((gcsTrialVars[v] = unchecked(gcsVars[v])));
      }
      for (let c: i32 = 0; c < freeCols; c++) {
        const vIdx = unchecked(gcsFreeVars[c]);
        unchecked((gcsTrialVars[vIdx] += load<f64>(stepPtr + (<usize>c << 3))));
      }

      evalSystem(gcsTrialVars, gcsTrialRes, false, 0);
      let trialCost: f64 = 0.0;
      let trialMaxRes: f64 = 0.0;
      for (let r: i32 = 0; r < eqCount; r++) {
        const rv = unchecked(gcsTrialRes[r]);
        trialCost += 0.5 * rv * rv;
        const ar = Math.abs(rv);
        if (ar > trialMaxRes) trialMaxRes = ar;
      }

      if (trialCost < cost || trialMaxRes <= tol) {
        for (let v: i32 = 0; v < vc; v++) {
          unchecked((gcsVars[v] = unchecked(gcsTrialVars[v])));
        }
        eqCount = evalSystem(gcsVars, gcsRes, true, freeCols);
        cost = trialCost;
        maxAbsRes = trialMaxRes;
        lambda = lambda * 0.3;
        if (lambda < 1e-12) lambda = 1e-12;
      } else {
        lambda = lambda * 5.0;
        if (lambda > 1e10) break;
      }
      outIterations++;
    }
  }

  outResidual = maxAbsRes;
  outRank = computeJacobianRank(eqCount, freeCols);
  outDof = freeCols - <i32>outRank;

  if (maxAbsRes > tol) {
    outStatus = GCS_STATUS_INCONSISTENT;
  } else if (outDof > 0) {
    outStatus = GCS_STATUS_UNDER_CONSTRAINED;
  } else if (<i32>outRank < eqCount) {
    outStatus = GCS_STATUS_OVER_CONSTRAINED;
  } else {
    outStatus = GCS_STATUS_WELL_CONSTRAINED;
  }

  return outStatus;
}

export function gcsGetResidual(): f64 {
  return outResidual;
}

export function gcsGetIterations(): u32 {
  return outIterations;
}

export function gcsGetRank(): u32 {
  return outRank;
}

export function gcsGetDof(): i32 {
  return outDof;
}

export function gcsGetEqCount(): u32 {
  return outEqCount;
}

export function gcsGetStatus(): i32 {
  return outStatus;
}
