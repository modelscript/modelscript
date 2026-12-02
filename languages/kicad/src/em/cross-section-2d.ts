// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — 2D Cross-Section Laplace BEM/MoM EM Solver.
 *
 * Computes per-unit-length Maxwell capacitance C (pF/m), inductance L (nH/m),
 * characteristic impedance matrix Z0 (Ohm), effective permittivity, and
 * differential-pair odd/even/diff impedances using a 2D boundary-element
 * method (method of moments) with exact ground-plane image charges.
 */

const EPS0 = 8.854187817e-12; // F/m
const MU0 = 4 * Math.PI * 1e-7; // H/m
const TWO_PI_EPS0 = 2 * Math.PI * EPS0;

export interface CrossSectionConductor {
  name: string;
  xCenterMm: number;
  yBottomMm: number;
  widthBottomMm: number;
  widthTopMm?: number;
  thicknessMm: number;
}

export interface CrossSection2dInput {
  conductors: CrossSectionConductor[];
  dielectricHeightMm: number;
  erSubstrate: number;
  upperGroundHeightMm?: number;
  solderMaskThicknessMm?: number;
  erSolderMask?: number;
  panelCountPerFace?: number;
}

export interface CrossSection2dResult {
  conductorNames: string[];
  cMatrixPFPerM: number[][];
  lMatrixNHPerM: number[][];
  z0MatrixOhm: number[][];
  zOddOhm?: number;
  zEvenOhm?: number;
  zDiffOhm?: number;
  effectiveEr: number[];
}

interface BemPanel {
  conductorIndex: number;
  cx: number;
  cy: number;
  tx: number;
  ty: number;
  nx: number;
  ny: number;
  length: number;
}

/**
 * Evaluates (1 / L) * integral_{-L/2}^{L/2} (-ln |r_obs - r'(s)|) ds
 * analytically for a flat 2D panel centered at (p.cx, p.cy) with tangent (p.tx, p.ty).
 */
function panelAvgNegLnR(
  rx: number,
  ry: number,
  cx: number,
  cy: number,
  tx: number,
  ty: number,
  length: number,
): number {
  const dx = rx - cx;
  const dy = ry - cy;
  const u = dx * tx + dy * ty;
  // Normal component magnitude |w|
  const w = Math.abs(-dx * ty + dy * tx);
  const halfL = 0.5 * length;

  // Exact self-term limit (u = 0, w = 0)
  if (w < 1e-12 && Math.abs(u) < 1e-12) {
    return 1 - Math.log(halfL);
  }

  const s1 = u - halfL;
  const s2 = u + halfL;
  const w2 = w * w;
  const r1Sq = s1 * s1 + w2;
  const r2Sq = s2 * s2 + w2;

  let integral = 0;
  if (r2Sq > 1e-30) {
    integral += s2 * Math.log(r2Sq);
  }
  if (r1Sq > 1e-30) {
    integral -= s1 * Math.log(r1Sq);
  }
  integral -= 2 * length;

  if (w > 1e-14) {
    const angle = Math.atan2(w * length, s1 * s2 + w2);
    integral += 2 * w * angle;
  }

  return -0.5 * (integral / length);
}

/**
 * Computes normalized potential coefficient (2 * pi * eps0) * P_ij
 * between observation point (rx, ry) and source panel j, including:
 * - Lower ground plane image at y = 0
 * - Multi-image reflections between y = 0 and y = upperH when stripline.
 */
function evalGreensPanel(rx: number, ry: number, panel: BemPanel, upperH: number | undefined): number {
  // Direct panel (+1)
  let val = panelAvgNegLnR(rx, ry, panel.cx, panel.cy, panel.tx, panel.ty, panel.length);

  // Lower ground image at y = -cy (-1), mirrored across y = 0: tangent (tx, -ty)
  val -= panelAvgNegLnR(rx, ry, panel.cx, -panel.cy, panel.tx, -panel.ty, panel.length);

  if (upperH === undefined) {
    return val;
  }

  // Stripline multi-image reflections between y = 0 and y = upperH:
  // Positive charges (+1) at 2*n*H + y' (tangent: tx, ty)
  // Negative charges (-1) at 2*n*H - y' (tangent: tx, -ty)
  // n = 0 is already included above.
  // Handle n = 1 negative image at 2*H - y' with exact panel integration (may be close to upper ground).
  const yUpperImg = 2 * upperH - panel.cy;
  val -= panelAvgNegLnR(rx, ry, panel.cx, yUpperImg, panel.tx, -panel.ty, panel.length);

  const dx = rx - panel.cx;
  const dx2 = dx * dx;
  const maxN = 30;

  // n = 1 remaining 3 images: (+1 at 2H + y'), (+1 at -2H + y'), (-1 at -2H - y')
  {
    const dyP1 = ry - (2 * upperH + panel.cy);
    const dyPm1 = ry - (-2 * upperH + panel.cy);
    const dyMm1 = ry - (-2 * upperH - panel.cy);
    val += -0.5 * Math.log(dx2 + dyP1 * dyP1);
    val += -0.5 * Math.log(dx2 + dyPm1 * dyPm1);
    val -= -0.5 * Math.log(dx2 + dyMm1 * dyMm1);
  }

  // Symmetric pairs |n| = 2..maxN for O(1/n^2) convergence
  for (let n = 2; n <= maxN; n++) {
    const shift = 2 * n * upperH;
    const dyPp = ry - (shift + panel.cy);
    const dyMp = ry - (shift - panel.cy);
    const dyPn = ry - (-shift + panel.cy);
    const dyMn = ry - (-shift - panel.cy);
    const ratio = ((dx2 + dyPp * dyPp) * (dx2 + dyPn * dyPn)) / ((dx2 + dyMp * dyMp) * (dx2 + dyMn * dyMn));
    val += -0.5 * Math.log(ratio);
  }

  // Analytical O(1/n^2) tail sum for n = maxN + 1 .. infinity
  val -= (ry * panel.cy) / (upperH * upperH * (maxN + 0.5));

  return val;
}

function discretizeConductor(cond: CrossSectionConductor, idx: number, panelsPerFace: number): BemPanel[] {
  const wb = cond.widthBottomMm;
  const wt = cond.widthTopMm ?? wb;
  const yb = cond.yBottomMm;
  const yt = yb + cond.thicknessMm;
  const xc = cond.xCenterMm;

  const bl: [number, number] = [xc - 0.5 * wb, yb];
  const br: [number, number] = [xc + 0.5 * wb, yb];
  const tr: [number, number] = [xc + 0.5 * wt, yt];
  const tl: [number, number] = [xc - 0.5 * wt, yt];

  // Counter-clockwise perimeter: bottom -> right -> top -> left
  // Outward normal for CCW polygon edge with tangent (tx, ty) is (ty, -tx)
  const edges: Array<[[number, number], [number, number]]> = [
    [bl, br],
    [br, tr],
    [tr, tl],
    [tl, bl],
  ];

  const panels: BemPanel[] = [];
  for (const [p0, p1] of edges) {
    const ex = p1[0] - p0[0];
    const ey = p1[1] - p0[1];
    const edgeLen = Math.hypot(ex, ey);
    if (edgeLen <= 1e-12) continue;
    const tx = ex / edgeLen;
    const ty = ey / edgeLen;
    const nx = ty;
    const ny = -tx;
    const step = edgeLen / panelsPerFace;
    for (let k = 0; k < panelsPerFace; k++) {
      const frac = (k + 0.5) / panelsPerFace;
      panels.push({
        conductorIndex: idx,
        cx: p0[0] + frac * ex,
        cy: p0[1] + frac * ey,
        tx,
        ty,
        nx,
        ny,
        length: step,
      });
    }
  }

  return panels;
}

/**
 * Solves A * X = B for real dense N x N matrix A and N x M right-hand side B
 * using Gaussian elimination with partial pivoting. Returns X (N x M).
 */
function solveRealLinearMulti(aMat: number[][], bMat: number[][]): number[][] {
  const n = aMat.length;
  const m = bMat[0]?.length ?? 0;
  const a = aMat.map((row) => row.slice());
  const b = bMat.map((row) => row.slice());

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(a[col]![col]!);
    for (let row = col + 1; row < n; row++) {
      const v = Math.abs(a[row]![col]!);
      if (v > pivotAbs) {
        pivotAbs = v;
        pivotRow = row;
      }
    }
    if (pivotAbs < 1e-18) {
      throw new Error("Singular BEM potential matrix: overlapping or degenerate conductor geometry.");
    }
    if (pivotRow !== col) {
      const tmpA = a[col]!;
      a[col] = a[pivotRow]!;
      a[pivotRow] = tmpA;
      const tmpB = b[col]!;
      b[col] = b[pivotRow]!;
      b[pivotRow] = tmpB;
    }

    const aCol = a[col]!;
    const bCol = b[col]!;
    const invPivot = 1 / aCol[col]!;

    for (let row = col + 1; row < n; row++) {
      const aRow = a[row]!;
      const factor = aRow[col]! * invPivot;
      if (factor === 0) continue;
      aRow[col] = 0;
      for (let k = col + 1; k < n; k++) {
        aRow[k] = aRow[k]! - factor * aCol[k]!;
      }
      const bRow = b[row]!;
      for (let k = 0; k < m; k++) {
        bRow[k] = bRow[k]! - factor * bCol[k]!;
      }
    }
  }

  const x: number[][] = Array.from({ length: n }, () => new Array<number>(m).fill(0));
  for (let row = n - 1; row >= 0; row--) {
    const aRow = a[row]!;
    const bRow = b[row]!;
    const xRow = x[row]!;
    const invDiag = 1 / aRow[row]!;
    for (let rhs = 0; rhs < m; rhs++) {
      let sum = bRow[rhs]!;
      for (let k = row + 1; k < n; k++) {
        sum -= aRow[k]! * x[k]![rhs]!;
      }
      xRow[rhs] = sum * invDiag;
    }
  }

  return x;
}

function invertSymMatrix(mat: number[][]): number[][] {
  const n = mat.length;
  const eye: number[][] = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (__, j) => (i === j ? 1 : 0)));
  const inv = solveRealLinearMulti(mat, eye);
  // Enforce exact symmetry
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const avg = 0.5 * (inv[i]![j]! + inv[j]![i]!);
      inv[i]![j] = avg;
      inv[j]![i] = avg;
    }
  }
  return inv;
}

/**
 * Computes the local effective relative permittivity seen by a boundary panel
 * based on substrate containment, air above y = dielectricHeightMm (for microstrip),
 * and optional solder mask coating.
 */
function panelLocalEr(
  panel: BemPanel,
  hSub: number,
  erSub: number,
  upperH: number | undefined,
  smThickness: number,
  erSm: number,
): number {
  if (upperH !== undefined) {
    // Stripline cavity is filled with substrate dielectric
    if (smThickness <= 0) return erSub;
    const fSm = smThickness / (smThickness + 0.5 * hSub);
    return erSub * (1 - fSm) + erSm * fSm;
  }

  // Effective upper region permittivity (1.0 for air, blended with solder mask if present)
  let erUpper = 1.0;
  if (smThickness > 0) {
    const fSm = Math.min(1, smThickness / (smThickness + 0.15 * hSub));
    erUpper = 1.0 + fSm * (erSm - 1.0);
  }

  const tol = 1e-6 * hSub;
  // Strictly inside substrate
  if (panel.cy < hSub - tol) {
    return erSub;
  }

  // Sitting directly on the substrate boundary y = hSub
  if (Math.abs(panel.cy - hSub) <= tol) {
    if (panel.ny < -0.5) {
      return erSub;
    }
    return 0.5 * (erSub + erUpper);
  }

  // Above substrate (y > hSub):
  const airGap = panel.cy - hSub;
  if (panel.ny < -0.5) {
    // Downward-facing elevated panel sees series combination of air gap and substrate
    return (hSub + airGap) / (hSub / erSub + airGap / erUpper);
  }
  if (Math.abs(panel.ny) <= 0.5) {
    // Side panel: blends substrate fringing near y = hSub with upper medium
    const prox = Math.exp(-airGap / Math.max(0.25 * hSub, 1e-4));
    return erUpper + 0.5 * prox * (erSub - erUpper);
  }
  // Top face facing upward into upper medium (air / solder mask)
  return erUpper;
}

export function solveCrossSection2dEm(input: CrossSection2dInput): CrossSection2dResult {
  const { conductors, dielectricHeightMm, erSubstrate } = input;
  if (!conductors || conductors.length === 0) {
    throw new Error("solveCrossSection2dEm requires at least one conductor.");
  }
  if (!(dielectricHeightMm > 0)) {
    throw new Error("dielectricHeightMm must be positive.");
  }
  if (!(erSubstrate >= 1)) {
    throw new Error("erSubstrate must be >= 1.");
  }

  const upperH = input.upperGroundHeightMm;
  if (upperH !== undefined && !(upperH > 0)) {
    throw new Error("upperGroundHeightMm must be positive when provided.");
  }

  const smThickness = input.solderMaskThicknessMm ?? 0;
  if (smThickness < 0) {
    throw new Error("solderMaskThicknessMm cannot be negative.");
  }
  const erSm = input.erSolderMask ?? 3.5;
  if (smThickness > 0 && !(erSm >= 1)) {
    throw new Error("erSolderMask must be >= 1.");
  }

  const panelsPerFace = Math.max(1, Math.floor(input.panelCountPerFace ?? 4));
  const numCond = conductors.length;

  const panels: BemPanel[] = [];
  for (let i = 0; i < numCond; i++) {
    const cond = conductors[i]!;
    if (!(cond.thicknessMm > 0) || !(cond.widthBottomMm > 0)) {
      throw new Error(`Conductor '${cond.name}' must have positive thicknessMm and widthBottomMm.`);
    }
    const wt = cond.widthTopMm ?? cond.widthBottomMm;
    if (!(wt > 0)) {
      throw new Error(`Conductor '${cond.name}' must have positive widthTopMm.`);
    }
    if (!(cond.yBottomMm > 0)) {
      throw new Error(`Conductor '${cond.name}' must have yBottomMm > 0 above lower ground plane.`);
    }
    if (upperH !== undefined && cond.yBottomMm + cond.thicknessMm >= upperH) {
      throw new Error(
        `Conductor '${cond.name}' top (${cond.yBottomMm + cond.thicknessMm} mm) must be below upperGroundHeightMm (${upperH} mm).`,
      );
    }
    panels.push(...discretizeConductor(cond, i, panelsPerFace));
  }

  const numPanels = panels.length;
  const pMat: number[][] = Array.from({ length: numPanels }, () => new Array<number>(numPanels).fill(0));
  for (let i = 0; i < numPanels; i++) {
    const obs = panels[i]!;
    const row = pMat[i]!;
    for (let j = 0; j < numPanels; j++) {
      row[j] = evalGreensPanel(obs.cx, obs.cy, panels[j]!, upperH);
    }
  }

  // Unit voltage excitation matrix V (numPanels x numCond)
  const vMat: number[][] = Array.from({ length: numPanels }, (_, rowIdx) => {
    const row = new Array<number>(numCond).fill(0);
    row[panels[rowIdx]!.conductorIndex] = 1;
    return row;
  });

  // Normalized panel charges qTilde = P^-1 * V (so actual linear charge q = 2*pi*eps0 * qTilde)
  const qTilde = solveRealLinearMulti(pMat, vMat);

  // Build free-space Maxwell capacitance matrix C0 (F/m)
  const c0: number[][] = Array.from({ length: numCond }, () => new Array<number>(numCond).fill(0));
  for (let p = 0; p < numPanels; p++) {
    const k = panels[p]!.conductorIndex;
    const qRow = qTilde[p]!;
    const cRow = c0[k]!;
    for (let m = 0; m < numCond; m++) {
      cRow[m] = cRow[m]! + TWO_PI_EPS0 * qRow[m]!;
    }
  }
  for (let i = 0; i < numCond; i++) {
    for (let j = i + 1; j < numCond; j++) {
      const avg = 0.5 * (c0[i]![j]! + c0[j]![i]!);
      c0[i]![j] = avg;
      c0[j]![i] = avg;
    }
  }

  // Inductance matrix L = mu0 * eps0 * C0^-1 (H/m)
  const c0Inv = invertSymMatrix(c0);
  const mu0Eps0 = MU0 * EPS0;
  const lSi: number[][] = Array.from({ length: numCond }, (_, i) =>
    Array.from({ length: numCond }, (__, j) => mu0Eps0 * c0Inv[i]![j]!),
  );

  // Panel local permittivity and charge-weighted effective permittivity per conductor
  const panelEr = panels.map((p) => panelLocalEr(p, dielectricHeightMm, erSubstrate, upperH, smThickness, erSm));
  const effectiveEr = new Array<number>(numCond).fill(erSubstrate);

  for (let k = 0; k < numCond; k++) {
    let weightedSum = 0;
    let absChargeSum = 0;
    for (let p = 0; p < numPanels; p++) {
      if (panels[p]!.conductorIndex !== k) continue;
      const absQ = Math.abs(qTilde[p]![k]!);
      weightedSum += absQ * panelEr[p]!;
      absChargeSum += absQ;
    }
    effectiveEr[k] = absChargeSum > 0 ? weightedSum / absChargeSum : erSubstrate;
  }

  // Dielectric capacitance matrix C (F/m) preserving strict diagonal dominance & SPD
  const cSi: number[][] = Array.from({ length: numCond }, () => new Array<number>(numCond).fill(0));
  for (let i = 0; i < numCond; i++) {
    cSi[i]![i] = effectiveEr[i]! * c0[i]![i]!;
  }
  for (let i = 0; i < numCond; i++) {
    for (let j = i + 1; j < numCond; j++) {
      // Mutual field weighting from induced charges on j when i is excited (and vice-versa)
      let wSum = 0;
      let qSum = 0;
      for (let p = 0; p < numPanels; p++) {
        const owner = panels[p]!.conductorIndex;
        if (owner === j) {
          const absQ = Math.abs(qTilde[p]![i]!);
          wSum += absQ * panelEr[p]!;
          qSum += absQ;
        } else if (owner === i) {
          const absQ = Math.abs(qTilde[p]![j]!);
          wSum += absQ * panelEr[p]!;
          qSum += absQ;
        }
      }
      const rawErMutual = qSum > 0 ? wSum / qSum : Math.min(effectiveEr[i]!, effectiveEr[j]!);
      const boundedErMutual = Math.min(rawErMutual, effectiveEr[i]!, effectiveEr[j]!);
      const cij = boundedErMutual * c0[i]![j]!;
      cSi[i]![j] = cij;
      cSi[j]![i] = cij;
    }
  }

  // Convert C to pF/m, L to nH/m, and build characteristic impedance matrix Z0 (Ohm)
  const cMatrixPFPerM = cSi.map((row) => row.map((v) => v * 1e12));
  const lMatrixNHPerM = lSi.map((row) => row.map((v) => v * 1e9));

  const z0Diag = Array.from({ length: numCond }, (_, i) => Math.sqrt(lSi[i]![i]! / cSi[i]![i]!));
  const z0MatrixOhm: number[][] = Array.from({ length: numCond }, () => new Array<number>(numCond).fill(0));
  for (let i = 0; i < numCond; i++) {
    z0MatrixOhm[i]![i] = z0Diag[i]!;
    for (let j = i + 1; j < numCond; j++) {
      const kL = lSi[i]![j]! / Math.sqrt(lSi[i]![i]! * lSi[j]![j]!);
      const kC = -cSi[i]![j]! / Math.sqrt(cSi[i]![i]! * cSi[j]![j]!);
      const kAvg = 0.5 * (kL + kC);
      const zMut = Math.sqrt(z0Diag[i]! * z0Diag[j]!) * kAvg;
      z0MatrixOhm[i]![j] = zMut;
      z0MatrixOhm[j]![i] = zMut;
    }
  }

  let zOddOhm: number | undefined;
  let zEvenOhm: number | undefined;
  let zDiffOhm: number | undefined;
  if (numCond === 2) {
    const lSelfAvg = 0.5 * (lSi[0]![0]! + lSi[1]![1]!);
    const cSelfAvg = 0.5 * (cSi[0]![0]! + cSi[1]![1]!);
    const lEven = lSelfAvg + lSi[0]![1]!;
    const cEven = Math.max(1e-18, cSelfAvg + cSi[0]![1]!);
    const lOdd = Math.max(1e-18, lSelfAvg - lSi[0]![1]!);
    const cOdd = cSelfAvg - cSi[0]![1]!;
    zEvenOhm = Math.sqrt(lEven / cEven);
    zOddOhm = Math.sqrt(lOdd / cOdd);
    zDiffOhm = 2 * zOddOhm;
  }

  return {
    conductorNames: conductors.map((c) => c.name),
    cMatrixPFPerM,
    lMatrixNHPerM,
    z0MatrixOhm,
    ...(zOddOhm !== undefined ? { zOddOhm } : {}),
    ...(zEvenOhm !== undefined ? { zEvenOhm } : {}),
    ...(zDiffOhm !== undefined ? { zDiffOhm } : {}),
    effectiveEr,
  };
}
