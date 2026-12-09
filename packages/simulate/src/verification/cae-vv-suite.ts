// SPDX-License-Identifier: AGPL-3.0-or-later

import { CompressibleFieldArena } from "../cfd/compressible-arena.js";
import { CompressibleFvmSolver } from "../cfd/compressible-fvm.js";
import { FeaSolver } from "../fea/fea-solver.js";
import { Tet4Mesher } from "../fea/tet4-mesher.js";
import { Tet4Element } from "../fea/tet4-stiffness.js";
import type { FeaBoundaryConditions, MaterialProperties, Tet4Mesh } from "../fea/tet4-types.js";

/**
 * ASME V&V 20-2009 Grid Convergence Index (GCI) and Richardson extrapolation result.
 */
export interface RichardsonGciResult {
  /** Observed order of spatial/temporal convergence `p`. */
  observedOrder: number;
  /** Richardson-extrapolated continuum estimate `f_ext`. */
  extrapolatedValue: number;
  /** Fine-grid Grid Convergence Index `GCI_fine^{21}` (fractional relative uncertainty). */
  gciFine: number;
  /** Coarse-grid Grid Convergence Index `GCI_coarse^{32}` (fractional relative uncertainty). */
  gciCoarse: number;
  /** Asymptotic range ratio `GCI_32 / (r21^p * GCI_21)`, approaching `1.0` in the asymptotic range. */
  asymptoticRatio: number;
  /** Whether `(f3 - f2) * (f2 - f1) > 0` (monotonic grid convergence). */
  convergedMonotonically: boolean;
}

export interface CaeVvCaseDiagnostic {
  id: string;
  standard: "ASME V&V 10" | "ASME V&V 20";
  name: string;
  passed: boolean;
  durationMs: number;
  summary: string;
  metrics: Record<string, number | boolean | string>;
  gci?: RichardsonGciResult | undefined;
}

export interface CaeFormalVvSuiteReport {
  timestamp: string;
  allPassed: boolean;
  passedCount: number;
  totalCount: number;
  cases: CaeVvCaseDiagnostic[];
}

/**
 * Computes observed convergence order `p`, Richardson-extrapolated value, and Grid Convergence
 * Indices (`GCI_fine`, `GCI_coarse`) per ASME V&V 20-2009 (Celik et al., 2008).
 *
 * Solves `p * ln(r21) = ln(|eps32 / eps21|) + ln((r21^p - s) / (r32^p - s))` via safeguarded
 * Newton-Raphson for arbitrary refinement ratios `r21 > 1, r32 > 1`, closing directly to
 * `ln(|eps32 / eps21|) / ln(r)` when `r21 === r32`.
 */
export function computeRichardsonGci(
  f1: number,
  f2: number,
  f3: number,
  r21: number,
  r32: number,
  Fs: number = 1.25,
): RichardsonGciResult {
  if (!Number.isFinite(f1) || !Number.isFinite(f2) || !Number.isFinite(f3)) {
    throw new Error(`computeRichardsonGci: grid solutions must be finite (${f1}, ${f2}, ${f3})`);
  }
  if (!(r21 > 1.0) || !(r32 > 1.0) || !Number.isFinite(r21) || !Number.isFinite(r32)) {
    throw new Error(`computeRichardsonGci: refinement ratios must be > 1 (got r21=${r21}, r32=${r32})`);
  }
  if (!(Fs > 0.0) || !Number.isFinite(Fs)) {
    throw new Error(`computeRichardsonGci: safety factor Fs must be > 0 (got ${Fs})`);
  }

  const eps21 = f2 - f1;
  const eps32 = f3 - f2;
  const tolZero = 1e-15 * Math.max(1.0, Math.abs(f1), Math.abs(f2), Math.abs(f3));

  if (Math.abs(eps21) <= tolZero && Math.abs(eps32) <= tolZero) {
    return {
      observedOrder: 0.0,
      extrapolatedValue: f1,
      gciFine: 0.0,
      gciCoarse: 0.0,
      asymptoticRatio: 1.0,
      convergedMonotonically: true,
    };
  }

  if (Math.abs(eps21) <= 1e-30) {
    return {
      observedOrder: 0.0,
      extrapolatedValue: f1,
      gciFine: 0.0,
      gciCoarse: 0.0,
      asymptoticRatio: 1.0,
      convergedMonotonically: false,
    };
  }

  const ratio = eps32 / eps21;
  const convergedMonotonically = ratio > 0.0;
  const s = ratio >= 0.0 ? 1.0 : -1.0;
  const absRatio = Math.max(Math.abs(ratio), 1e-30);
  const lnR21 = Math.log(r21);
  const lnR32 = Math.log(r32);
  const target = Math.log(absRatio);

  let p: number;
  if (Math.abs(r21 - r32) <= 1e-12 * r21) {
    p = target / lnR21;
  } else {
    // F(p) = p * ln(r21) - target - ln((r21^p - s) / (r32^p - s)) is strictly increasing on (0, +inf).
    const evalF = (pv: number): number => {
      const a = Math.pow(r21, pv) - s;
      const b = Math.pow(r32, pv) - s;
      return pv * lnR21 - target - Math.log(a / b);
    };
    const evalDf = (pv: number): number => {
      const r21p = Math.pow(r21, pv);
      const r32p = Math.pow(r32, pv);
      return (r32p * lnR32) / (r32p - s) - (s * lnR21) / (r21p - s);
    };

    let pLo = 1e-4;
    let pHi = 30.0;
    while (evalF(pLo) > 0.0 && pLo > 1e-10) {
      pLo *= 0.1;
    }
    while (evalF(pHi) < 0.0 && pHi < 200.0) {
      pHi *= 2.0;
    }

    if (evalF(pLo) > 0.0) {
      // Degenerate non-converging case (|eps32| < |eps21| with q(0) > 0)
      p = target / lnR21;
    } else {
      p = Math.min(Math.max(Math.abs(target) / lnR21, pLo * 1.1), pHi * 0.9);
      for (let iter = 0; iter < 60; iter++) {
        const fv = evalF(p);
        if (Math.abs(fv) < 1e-13) break;
        if (fv < 0.0) pLo = p;
        else pHi = p;

        const dfv = evalDf(p);
        const pNew = Math.abs(dfv) > 1e-30 ? p - fv / dfv : 0.5 * (pLo + pHi);
        if (pNew > pLo && pNew < pHi) {
          if (Math.abs(pNew - p) <= 1e-13 * (1.0 + Math.abs(p))) {
            p = pNew;
            break;
          }
          p = pNew;
        } else {
          p = 0.5 * (pLo + pHi);
        }
      }
    }
  }

  const r21p = Math.pow(r21, p);
  const r32p = Math.pow(r32, p);
  const denom21 = r21p - 1.0;
  const denom32 = r32p - 1.0;

  if (Math.abs(denom21) <= 1e-15 || !Number.isFinite(r21p)) {
    return {
      observedOrder: p,
      extrapolatedValue: f1,
      gciFine: 0.0,
      gciCoarse: 0.0,
      asymptoticRatio: 1.0,
      convergedMonotonically,
    };
  }

  const extrapolatedValue = (r21p * f1 - f2) / denom21;
  const scale1 = Math.abs(f1) > 1e-30 ? Math.abs(f1) : 1.0;
  const scale2 = Math.abs(f2) > 1e-30 ? Math.abs(f2) : 1.0;
  const ea21 = Math.abs(f1 - f2) / scale1;
  const ea32 = Math.abs(f2 - f3) / scale2;

  const gciFine = (Fs * ea21) / Math.abs(denom21);
  const gciCoarse = Math.abs(denom32) > 1e-15 ? (Fs * ea32) / Math.abs(denom32) : 0.0;
  const asymptoticRatio = gciFine > 1e-30 ? gciCoarse / (r21p * gciFine) : 1.0;

  return {
    observedOrder: p,
    extrapolatedValue,
    gciFine,
    gciCoarse,
    asymptoticRatio,
    convergedMonotonically,
  };
}

// ---------------------------------------------------------------------------
// ASME V&V 10: Structural Mechanics (FEA) Verification
// ---------------------------------------------------------------------------

/** Attaches exact Float64 node coordinates and optionally perturbs strictly interior corner nodes. */
function preparePatchMesh(mesh: Tet4Mesh, perturbAmount: number): { coords64: Float64Array; boundarySet: Set<number> } {
  const coords64 = new Float64Array(mesh.nodeCoords);
  const boundarySet = new Set<number>();
  for (const nodes of mesh.boundaryNodes.values()) {
    for (const n of nodes) boundarySet.add(n);
  }

  if (perturbAmount > 0.0) {
    // Only perturb interior corner vertices before quadratic midside recomputation, or perturb all interior nodes smoothly
    const isQuad = mesh.elementOrder === "quadratic" || mesh.nodesPerElement === 10;
    const cornerLimit = isQuad ? Math.min(mesh.numNodes, Math.floor(mesh.numNodes)) : mesh.numNodes;
    for (let i = 0; i < cornerLimit; i++) {
      if (boundarySet.has(i)) continue;
      // Deterministic small perturbation keeping all tets strictly positive
      const phase = (i + 1) * 1.61803398875;
      coords64[i * 3 + 0] = coords64[i * 3 + 0]! + perturbAmount * Math.sin(phase);
      coords64[i * 3 + 1] = coords64[i * 3 + 1]! + perturbAmount * Math.cos(phase * 1.3);
      coords64[i * 3 + 2] = coords64[i * 3 + 2]! + perturbAmount * Math.sin(phase * 0.7);
    }
  }

  mesh.nodeCoords64 = coords64;
  mesh.nodeCoords.set(coords64);
  return { coords64, boundarySet };
}

function runAffinePatchTest(order: "linear" | "quadratic"): {
  maxDispRelErr: number;
  maxStressRelErr: number;
  interiorNodesChecked: number;
} {
  const L = 0.4;
  const H = 0.3;
  const D = 0.25;
  const mesh = Tet4Mesher.createBoxMesh({
    width: L,
    height: H,
    depth: D,
    nx: order === "linear" ? 3 : 2,
    ny: 2,
    nz: 2,
    order,
    faceTags: {
      minX: "minX",
      maxX: "maxX",
      minY: "minY",
      maxY: "maxY",
      minZ: "minZ",
      maxZ: "maxZ",
    },
  });

  // For linear Tet4, perturb interior vertices; for Tet10 keep straight-sided affine edges (since quadratic midside nodes must stay at edge midpoints for constant strain under straight-edge isoparametric mapping).
  const { coords64, boundarySet } = preparePatchMesh(mesh, order === "linear" ? 0.005 : 0.0);

  // General 3D affine displacement field with constant normal + shear strains
  const a = [1.2e-4, 0.35e-3, -0.22e-3, 0.18e-3];
  const b = [-0.8e-4, 0.41e-3, 0.55e-3, -0.14e-3];
  const c = [0.5e-4, -0.19e-3, 0.27e-3, 0.62e-3];

  const evalExactDisp = (x: number, y: number, z: number): [number, number, number] => [
    a[0]! + a[1]! * x + a[2]! * y + a[3]! * z,
    b[0]! + b[1]! * x + b[2]! * y + b[3]! * z,
    c[0]! + c[1]! * x + c[2]! * y + c[3]! * z,
  ];

  // Exact Voigt engineering strain: [exx, eyy, ezz, gxy, gyz, gzx]
  const strain = [a[1]!, b[2]!, c[3]!, a[2]! + b[1]!, b[3]! + c[2]!, c[1]! + a[3]!];
  const mat: MaterialProperties = { E: 70e9, nu: 0.33 };
  const Dmat = Tet4Element.computeConstitutiveMatrix(mat);
  const stress = new Float64Array(6);
  for (let r = 0; r < 6; r++) {
    let s = 0.0;
    for (let col = 0; col < 6; col++) {
      s += Dmat[r * 6 + col]! * strain[col]!;
    }
    stress[r] = s;
  }
  const d1 = stress[0]! - stress[1]!;
  const d2 = stress[1]! - stress[2]!;
  const d3 = stress[2]! - stress[0]!;
  const exactVonMises = Math.sqrt(
    0.5 * (d1 * d1 + d2 * d2 + d3 * d3) +
      3.0 * (stress[3]! * stress[3]! + stress[4]! * stress[4]! + stress[5]! * stress[5]!),
  );

  const prescribedDisplacements = new Map<number, number>();
  for (const n of boundarySet) {
    const [ux, uy, uz] = evalExactDisp(coords64[n * 3]!, coords64[n * 3 + 1]!, coords64[n * 3 + 2]!);
    prescribedDisplacements.set(n * 3 + 0, ux);
    prescribedDisplacements.set(n * 3 + 1, uy);
    prescribedDisplacements.set(n * 3 + 2, uz);
  }

  const solver = new FeaSolver(mesh, mat);
  const res = solver.step(
    {
      fixedNodes: new Set(),
      prescribedDisplacements,
      nodalLoads: new Map(),
    },
    1e-11,
    10000,
  );

  const u = res.displacements64!;
  let maxDispErr = 0.0;
  let maxDispRef = 1e-12;
  let interiorNodesChecked = 0;
  for (let n = 0; n < mesh.numNodes; n++) {
    const [ex, ey, ez] = evalExactDisp(coords64[n * 3]!, coords64[n * 3 + 1]!, coords64[n * 3 + 2]!);
    const refMag = Math.hypot(ex, ey, ez);
    if (refMag > maxDispRef) maxDispRef = refMag;
    if (!boundarySet.has(n)) {
      interiorNodesChecked++;
      const err = Math.hypot(u[n * 3]! - ex, u[n * 3 + 1]! - ey, u[n * 3 + 2]! - ez);
      if (err > maxDispErr) maxDispErr = err;
    }
  }

  const elemVm = res.elementVonMises64!;
  let maxStressRelErr = 0.0;
  for (let e = 0; e < mesh.numElements; e++) {
    const relErr = Math.abs(elemVm[e]! - exactVonMises) / exactVonMises;
    if (relErr > maxStressRelErr) maxStressRelErr = relErr;
  }

  return {
    maxDispRelErr: maxDispErr / maxDispRef,
    maxStressRelErr,
    interiorNodesChecked,
  };
}

function runUniaxialStressParity(): {
  maxDispRelErr: number;
  maxStressRelErr: number;
  poissonTransverseRelErr: number;
} {
  const L = 0.4;
  const H = 0.1;
  const D = 0.1;
  const E = 210e9;
  const nu = 0.3;
  const eps0 = 2e-4;
  const sigmaAnalytical = E * eps0;

  const mesh = Tet4Mesher.createBoxMesh({
    width: L,
    height: H,
    depth: D,
    nx: 4,
    ny: 2,
    nz: 2,
    order: "quadratic",
    faceTags: {
      minX: "minX",
      maxX: "maxX",
      minY: "minY",
      maxY: "maxY",
      minZ: "minZ",
      maxZ: "maxZ",
    },
  });
  const coords64 = new Float64Array(mesh.nodeCoords);
  mesh.nodeCoords64 = coords64;

  const prescribedDisplacements = new Map<number, number>();
  for (const n of mesh.boundaryNodes.get("minX") ?? []) {
    prescribedDisplacements.set(n * 3 + 0, 0.0);
  }
  for (const n of mesh.boundaryNodes.get("maxX") ?? []) {
    prescribedDisplacements.set(n * 3 + 0, eps0 * L);
  }
  for (const n of mesh.boundaryNodes.get("minY") ?? []) {
    prescribedDisplacements.set(n * 3 + 1, 0.0);
  }
  for (const n of mesh.boundaryNodes.get("minZ") ?? []) {
    prescribedDisplacements.set(n * 3 + 2, 0.0);
  }

  const solver = new FeaSolver(mesh, { E, nu });
  const res = solver.step(
    {
      fixedNodes: new Set(),
      prescribedDisplacements,
      nodalLoads: new Map(),
    },
    1e-11,
    10000,
  );

  const u = res.displacements64!;
  let maxDispErr = 0.0;
  let maxDispRef = 1e-12;
  for (let n = 0; n < mesh.numNodes; n++) {
    const x = coords64[n * 3]!;
    const y = coords64[n * 3 + 1]!;
    const z = coords64[n * 3 + 2]!;
    const uxExact = eps0 * x;
    const uyExact = -nu * eps0 * y;
    const uzExact = -nu * eps0 * z;
    const refMag = Math.hypot(uxExact, uyExact, uzExact);
    if (refMag > maxDispRef) maxDispRef = refMag;
    const err = Math.hypot(u[n * 3]! - uxExact, u[n * 3 + 1]! - uyExact, u[n * 3 + 2]! - uzExact);
    if (err > maxDispErr) maxDispErr = err;
  }

  const maxYNodes = mesh.boundaryNodes.get("maxY") ?? [];
  let sumUy = 0.0;
  for (const n of maxYNodes) sumUy += u[n * 3 + 1]!;
  const avgUy = sumUy / maxYNodes.length;
  const exactUy = -nu * eps0 * H;
  const poissonTransverseRelErr = Math.abs(avgUy - exactUy) / Math.abs(exactUy);

  const elemVm = res.elementVonMises64!;
  let maxStressRelErr = 0.0;
  for (let e = 0; e < mesh.numElements; e++) {
    const relErr = Math.abs(elemVm[e]! - sigmaAnalytical) / sigmaAnalytical;
    if (relErr > maxStressRelErr) maxStressRelErr = relErr;
  }

  return {
    maxDispRelErr: maxDispErr / maxDispRef,
    maxStressRelErr,
    poissonTransverseRelErr,
  };
}

/**
 * ASME V&V 10 FEA Verification:
 * 1. 3D constant-strain patch tests (Tet4 with perturbed interior nodes & Tet10) + uniaxial stress parity.
 * 2. 3-grid Tet10 cantilever bending mesh refinement (`4x1x1`, `8x2x2`, `16x4x4`) with Richardson/GCI analysis.
 */
export function verifyFeaPatchAndCantileverGci(): CaeVvCaseDiagnostic[] {
  const results: CaeVvCaseDiagnostic[] = [];

  // 1. Constant-strain patch test & uniaxial stress parity
  {
    const t0 = performance.now();
    const tet4Patch = runAffinePatchTest("linear");
    const tet10Patch = runAffinePatchTest("quadratic");
    const uniaxial = runUniaxialStressParity();
    const dtMs = performance.now() - t0;

    const passed =
      tet4Patch.interiorNodesChecked > 0 &&
      tet10Patch.interiorNodesChecked > 0 &&
      tet4Patch.maxDispRelErr < 1e-7 &&
      tet4Patch.maxStressRelErr < 1e-6 &&
      tet10Patch.maxDispRelErr < 1e-7 &&
      tet10Patch.maxStressRelErr < 1e-6 &&
      uniaxial.maxDispRelErr < 1e-7 &&
      uniaxial.maxStressRelErr < 1e-6 &&
      uniaxial.poissonTransverseRelErr < 1e-6;

    results.push({
      id: "VV10-FEA-01-PatchAndUniaxial",
      standard: "ASME V&V 10",
      name: "3D Constant-Strain Patch Test (Tet4/Tet10) & Uniaxial Stress Parity",
      passed,
      durationMs: Number(dtMs.toFixed(2)),
      summary: `Tet4 dispErr=${tet4Patch.maxDispRelErr.toExponential(2)}, Tet10 dispErr=${tet10Patch.maxDispRelErr.toExponential(2)}, uniaxial stressErr=${uniaxial.maxStressRelErr.toExponential(2)}`,
      metrics: {
        tet4PatchDispRelErr: tet4Patch.maxDispRelErr,
        tet4PatchStressRelErr: tet4Patch.maxStressRelErr,
        tet10PatchDispRelErr: tet10Patch.maxDispRelErr,
        tet10PatchStressRelErr: tet10Patch.maxStressRelErr,
        uniaxialDispRelErr: uniaxial.maxDispRelErr,
        uniaxialStressRelErr: uniaxial.maxStressRelErr,
        poissonTransverseRelErr: uniaxial.poissonTransverseRelErr,
      },
    });
  }

  // 2. 3-grid Tet10 cantilever bending refinement (4x1x1, 8x2x2, 16x4x4) with Richardson/GCI
  {
    const t0 = performance.now();
    const L = 1.0;
    const w = 0.08;
    const h = 0.08;
    const E = 70e9;
    const nu = 0.33;
    const FTotal = -1000.0;
    const I = (w * Math.pow(h, 3)) / 12.0;
    const deltaEulerBernoulli = Math.abs((FTotal * Math.pow(L, 3)) / (3.0 * E * I));

    const solveCantilever = (nx: number, ny: number, nz: number): { tipDeflection: number; dofs: number } => {
      const mesh = Tet4Mesher.createBoxMesh({
        width: L,
        height: h,
        depth: w,
        nx,
        ny,
        nz,
        order: "quadratic",
        faceTags: { minX: "fixed_root", maxX: "tip_load" },
      });
      mesh.nodeCoords64 = new Float64Array(mesh.nodeCoords);
      const fixedNodes = new Set(mesh.boundaryNodes.get("fixed_root") ?? []);
      const tipNodes = mesh.boundaryNodes.get("tip_load") ?? [];
      const nodalLoads = new Map<number, [number, number, number]>();
      const fPerNode = FTotal / tipNodes.length;
      for (const n of tipNodes) {
        nodalLoads.set(n, [0.0, fPerNode, 0.0]);
      }
      const solver = new FeaSolver(mesh, { E, nu });
      const bcs: FeaBoundaryConditions = {
        fixedNodes,
        nodalLoads,
        preconditioner: nx >= 16 ? "amg" : "jacobi",
      };
      const res = solver.step(bcs, 1e-8, 12000);
      let tipSum = 0.0;
      const u = res.displacements64!;
      for (const n of tipNodes) {
        tipSum += u[n * 3 + 1]!;
      }
      return { tipDeflection: Math.abs(tipSum / tipNodes.length), dofs: solver.numDofs };
    };

    const g3 = solveCantilever(4, 1, 1); // coarse
    const g2 = solveCantilever(8, 2, 2); // medium
    const g1 = solveCantilever(16, 4, 4); // fine
    const dtMs = performance.now() - t0;

    const gci = computeRichardsonGci(g1.tipDeflection, g2.tipDeflection, g3.tipDeflection, 2.0, 2.0, 1.25);
    const fineRelErrVsEulerBernoulli = Math.abs(g1.tipDeflection - deltaEulerBernoulli) / deltaEulerBernoulli;
    const passed =
      gci.convergedMonotonically && gci.observedOrder >= 1.5 && gci.gciFine < 0.02 && fineRelErrVsEulerBernoulli < 0.03;

    results.push({
      id: "VV10-FEA-02-CantileverTet10Gci",
      standard: "ASME V&V 10",
      name: "3-Grid Tet10 Cantilever Bending Refinement (4x1x1, 8x2x2, 16x4x4)",
      passed,
      durationMs: Number(dtMs.toFixed(2)),
      summary: `p=${gci.observedOrder.toFixed(3)}, GCI_fine=${(gci.gciFine * 100).toFixed(4)}%, asymptoticRatio=${gci.asymptoticRatio.toFixed(4)}`,
      gci,
      metrics: {
        coarseTipDeflectionM: g3.tipDeflection,
        mediumTipDeflectionM: g2.tipDeflection,
        fineTipDeflectionM: g1.tipDeflection,
        eulerBernoulliTipDeflectionM: deltaEulerBernoulli,
        fineRelErrVsEulerBernoulli,
        fineDofs: g1.dofs,
      },
    });
  }

  return results;
}

/**
 * ASME V&V 10 FEA Modal Frequency Verification:
 * Undamped Newmark-beta free-vibration release of a slender Tet10 cantilever beam,
 * extracting fundamental frequency `f1` from interpolated displacement zero-crossings
 * and comparing against the Euler-Bernoulli analytical eigenvalue `f1`.
 */
export function verifyFeaModalFrequency(): CaeVvCaseDiagnostic {
  const t0 = performance.now();
  const L = 0.6;
  const w = 0.04;
  const h = 0.04;
  const E = 70e9;
  const nu = 0.33;
  const rho = 2700.0;

  const A = w * h;
  const I = (w * Math.pow(h, 3)) / 12.0;
  // First root of cos(beta*L)*cosh(beta*L) + 1 = 0: beta1*L = 1.875104068711961
  const lambda1Sq = Math.pow(1.875104068711961, 2);
  const omega1Analytical = lambda1Sq * Math.sqrt((E * I) / (rho * A * Math.pow(L, 4)));
  const f1Analytical = omega1Analytical / (2.0 * Math.PI);
  const T1Analytical = 1.0 / f1Analytical;

  const mesh = Tet4Mesher.createBoxMesh({
    width: L,
    height: h,
    depth: w,
    nx: 8,
    ny: 2,
    nz: 1,
    order: "quadratic",
    faceTags: { minX: "fixed_root", maxX: "tip" },
  });
  mesh.nodeCoords64 = new Float64Array(mesh.nodeCoords);

  const fixedNodes = new Set(mesh.boundaryNodes.get("fixed_root") ?? []);
  const tipNodes = mesh.boundaryNodes.get("tip") ?? [];
  const solver = new FeaSolver(mesh, { E, nu, rho, alphaM: 0.0, betaK: 0.0 });

  // 1. Static preload to establish a clean Mode-1 initial deflected shape with zero initial velocity
  const staticLoads = new Map<number, [number, number, number]>();
  const fPreload = -200.0;
  for (const n of tipNodes) {
    staticLoads.set(n, [0.0, fPreload / tipNodes.length, 0.0]);
  }
  const initRes = solver.step({ fixedNodes, nodalLoads: staticLoads }, 1e-7, 5000);
  const evalAvgTipY = (disp: Float64Array): number => {
    let s = 0.0;
    for (const n of tipNodes) s += disp[n * 3 + 1]!;
    return s / tipNodes.length;
  };

  // 2. Free-vibration release (undamped Newmark-beta: beta = 0.25, gamma = 0.5)
  const stepsPerPeriod = 32;
  const dt = T1Analytical / stepsPerPeriod;
  const totalSteps = Math.round(2.5 * stepsPerPeriod);
  const times: number[] = [0.0];
  const tipY: number[] = [evalAvgTipY(initRes.displacements64!)];
  const zeroCrossTimes: number[] = [];

  const freeLoads = new Map<number, [number, number, number]>();
  for (let s = 1; s <= totalSteps; s++) {
    const res = solver.step(
      {
        fixedNodes,
        nodalLoads: freeLoads,
        transient: true,
        dt,
      },
      1e-7,
      5000,
    );
    const yCur = evalAvgTipY(res.displacements64!);
    const yPrev = tipY[tipY.length - 1]!;
    const tCur = s * dt;
    const tPrev = times[times.length - 1]!;
    times.push(tCur);
    tipY.push(yCur);

    if ((yPrev < 0.0 && yCur >= 0.0) || (yPrev > 0.0 && yCur <= 0.0)) {
      const frac = Math.abs(yCur - yPrev) > 1e-30 ? -yPrev / (yCur - yPrev) : 0.5;
      zeroCrossTimes.push(tPrev + frac * (tCur - tPrev));
    }
  }

  const dtMs = performance.now() - t0;
  const numHalfPeriods = Math.max(0, zeroCrossTimes.length - 1);
  const measuredPeriod =
    numHalfPeriods >= 2
      ? (2.0 * (zeroCrossTimes[zeroCrossTimes.length - 1]! - zeroCrossTimes[0]!)) / numHalfPeriods
      : Infinity;
  const f1Measured = 1.0 / measuredPeriod;
  const relErr = Math.abs(f1Measured - f1Analytical) / f1Analytical;
  const passed = numHalfPeriods >= 4 && Number.isFinite(f1Measured) && relErr < 0.05;

  return {
    id: "VV10-FEA-03-CantileverModalF1",
    standard: "ASME V&V 10",
    name: "Undamped Cantilever Free-Vibration Fundamental Frequency (Newmark-beta)",
    passed,
    durationMs: Number(dtMs.toFixed(2)),
    summary: `f1_measured=${f1Measured.toFixed(3)} Hz vs f1_analytical=${f1Analytical.toFixed(3)} Hz (err=${(relErr * 100).toFixed(2)}%)`,
    metrics: {
      f1MeasuredHz: f1Measured,
      f1AnalyticalHz: f1Analytical,
      relativeError: relErr,
      zeroCrossings: zeroCrossTimes.length,
      dtSec: dt,
    },
  };
}

// ---------------------------------------------------------------------------
// ASME V&V 20: Compressible Navier-Stokes + Spalart-Allmaras MMS (3D)
// ---------------------------------------------------------------------------

/** First-order 3D spatial Jet `(val, dx, dy, dz)` for machine-precision analytical flux divergence. */
interface Jet1 {
  v: number;
  x: number;
  y: number;
  z: number;
}

/** Second-order 3D spatial Jet `(val, 1st derivs, 2nd derivs)` for primitive MMS fields. */
interface Jet2 {
  v: number;
  x: number;
  y: number;
  z: number;
  xx: number;
  yy: number;
  zz: number;
  xy: number;
  xz: number;
  yz: number;
}

function j1Const(c: number): Jet1 {
  return { v: c, x: 0, y: 0, z: 0 };
}

function j1Add(a: Jet1, b: Jet1): Jet1 {
  return { v: a.v + b.v, x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

function j1Sub(a: Jet1, b: Jet1): Jet1 {
  return { v: a.v - b.v, x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function j1Scale(a: Jet1, c: number): Jet1 {
  return { v: a.v * c, x: a.x * c, y: a.y * c, z: a.z * c };
}

function j1Mul(a: Jet1, b: Jet1): Jet1 {
  return {
    v: a.v * b.v,
    x: a.x * b.v + a.v * b.x,
    y: a.y * b.v + a.v * b.y,
    z: a.z * b.v + a.v * b.z,
  };
}

function j1Div(a: Jet1, b: Jet1): Jet1 {
  const inv = 1.0 / b.v;
  const inv2 = inv * inv;
  return {
    v: a.v * inv,
    x: (a.x * b.v - a.v * b.x) * inv2,
    y: (a.y * b.v - a.v * b.y) * inv2,
    z: (a.z * b.v - a.v * b.z) * inv2,
  };
}

function j1Pow(a: Jet1, exp: number): Jet1 {
  const val = Math.pow(a.v, exp);
  const d = exp * Math.pow(a.v, exp - 1.0);
  return { v: val, x: d * a.x, y: d * a.y, z: d * a.z };
}

function j1ToVal(a: Jet2): Jet1 {
  return { v: a.v, x: a.x, y: a.y, z: a.z };
}

function j1Dx(a: Jet2): Jet1 {
  return { v: a.x, x: a.xx, y: a.xy, z: a.xz };
}

function j1Dy(a: Jet2): Jet1 {
  return { v: a.y, x: a.xy, y: a.yy, z: a.yz };
}

function j1Dz(a: Jet2): Jet1 {
  return { v: a.z, x: a.xz, y: a.yz, z: a.zz };
}

/**
 * Evaluates a trigonometric mode `base + amp * sin(kx*x + phx) * cos(ky*y + phy) * sin(kz*z + phz)`
 * (or separable sum of 3D harmonics) as an exact second-order spatial Jet.
 */
function evalTrigJet2(
  x: number,
  y: number,
  z: number,
  base: number,
  terms: ReadonlyArray<{ amp: number; ax: number; ay: number; az: number; px: number; py: number; pz: number }>,
): Jet2 {
  let v = base;
  let dx = 0.0;
  let dy = 0.0;
  let dz = 0.0;
  let xx = 0.0;
  let yy = 0.0;
  let zz = 0.0;
  let xy = 0.0;
  let xz = 0.0;
  let yz = 0.0;

  for (const t of terms) {
    const sx = Math.sin(t.ax * x + t.px);
    const cx = Math.cos(t.ax * x + t.px);
    const sy = Math.sin(t.ay * y + t.py);
    const cy = Math.cos(t.ay * y + t.py);
    const sz = Math.sin(t.az * z + t.pz);
    const cz = Math.cos(t.az * z + t.pz);

    v += t.amp * sx * sy * sz;
    dx += t.amp * t.ax * cx * sy * sz;
    dy += t.amp * t.ay * sx * cy * sz;
    dz += t.amp * t.az * sx * sy * cz;
    xx += -t.amp * t.ax * t.ax * sx * sy * sz;
    yy += -t.amp * t.ay * t.ay * sx * sy * sz;
    zz += -t.amp * t.az * t.az * sx * sy * sz;
    xy += t.amp * t.ax * t.ay * cx * cy * sz;
    xz += t.amp * t.ax * t.az * cx * sy * cz;
    yz += t.amp * t.ay * t.az * sx * cy * cz;
  }

  return { v, x: dx, y: dy, z: dz, xx, yy, zz, xy, xz, yz };
}

function evalMmsStateJet2(
  x: number,
  y: number,
  z: number,
): {
  rho: Jet2;
  u: Jet2;
  v: Jet2;
  w: Jet2;
  p: Jet2;
  nuTilde: Jet2;
} {
  const k = 2.0 * Math.PI;
  const h = 0.5 * Math.PI;
  return {
    rho: evalTrigJet2(x, y, z, 1.2, [
      { amp: 0.12, ax: k, ay: k, az: k, px: 0.2, py: h + 0.3, pz: 0.1 },
      { amp: 0.05, ax: k, ay: 0, az: k, px: 0.7, py: h, pz: h + 0.4 },
    ]),
    u: evalTrigJet2(x, y, z, 65.0, [
      { amp: 12.0, ax: k, ay: k, az: k, px: 0.1, py: 0.5, pz: h },
      { amp: 6.0, ax: 0, ay: k, az: k, px: h, py: 0.2, pz: 0.8 },
    ]),
    v: evalTrigJet2(x, y, z, -25.0, [
      { amp: 10.0, ax: k, ay: k, az: k, px: h + 0.2, py: 0.1, pz: 0.4 },
      { amp: 5.0, ax: k, ay: 0, az: k, px: 0.3, py: h, pz: 0.9 },
    ]),
    w: evalTrigJet2(x, y, z, 18.0, [
      { amp: 9.0, ax: k, ay: k, az: k, px: 0.4, py: h + 0.1, pz: 0.3 },
      { amp: 4.0, ax: k, ay: k, az: 0, px: 0.6, py: 0.7, pz: h },
    ]),
    p: evalTrigJet2(x, y, z, 101325.0, [
      { amp: 8500.0, ax: k, ay: k, az: k, px: 0.5, py: 0.2, pz: h + 0.2 },
      { amp: 3000.0, ax: k, ay: k, az: 0, px: h, py: 0.8, pz: h },
    ]),
    nuTilde: evalTrigJet2(x, y, z, 6e-4, [
      { amp: 2.2e-4, ax: k, ay: k, az: k, px: 0.3, py: h + 0.4, pz: 0.6 },
      { amp: 0.8e-4, ax: 0, ay: k, az: k, px: h, py: 0.5, pz: 0.2 },
    ]),
  };
}

/**
 * Evaluates the exact analytical continuous PDE residual `R_exact(U)` for the 3D compressible
 * Navier-Stokes + Spalart-Allmaras equations matching `CompressibleFvmSolver`.
 */
function evalExactNsSaPdeResidual(
  x: number,
  y: number,
  z: number,
  gamma: number,
  gasConstantR: number,
  prandtl: number,
  prandtlTurb: number,
  muRef: number,
  tRef: number,
  suthS: number,
  dWall: number,
): [number, number, number, number, number, number] {
  const mms = evalMmsStateJet2(x, y, z);
  const rho = j1ToVal(mms.rho);
  const u = j1ToVal(mms.u);
  const v = j1ToVal(mms.v);
  const w = j1ToVal(mms.w);
  const p = j1ToVal(mms.p);
  const nuTilde = j1ToVal(mms.nuTilde);

  const duDx = j1Dx(mms.u);
  const duDy = j1Dy(mms.u);
  const duDz = j1Dz(mms.u);
  const dvDx = j1Dx(mms.v);
  const dvDy = j1Dy(mms.v);
  const dvDz = j1Dz(mms.v);
  const dwDx = j1Dx(mms.w);
  const dwDy = j1Dy(mms.w);
  const dwDz = j1Dz(mms.w);
  const dNuDx = j1Dx(mms.nuTilde);
  const dNuDy = j1Dy(mms.nuTilde);
  const dNuDz = j1Dz(mms.nuTilde);

  // Temperature T = p / (rho * R) as Jet1
  const T = j1Div(p, j1Scale(rho, gasConstantR));
  const dTDx = T.x;
  const dTDy = T.y;
  const dTDz = T.z;
  // Wait: for div(kEff * grad(T)), we need grad(T) as Jet1, i.e., 2nd derivatives of T!
  // Compute T and its 1st/2nd derivatives from p and rho Jet2 directly via quotient rule on grad(p / (rho*R)):
  const evalTGrad = (
    pD: number,
    rD: number,
    pDD: number,
    rDD: number,
    pA: number,
    rA: number,
    pDA: number,
    rDA: number,
  ): number => {
    // d/da [ (p_d * rho - p * rho_d) / (R * rho^2) ]
    const r = mms.rho.v;
    const pv = mms.p.v;
    const num = pD * r - pv * rD;
    const dNumDa = pDD * r + pD * rA - pA * rD - pv * rDD;
    // Actually when a !== d, pDD is mixed derivative p_{d,a} and pA is p_a!
    void pDA;
    void rDA;
    return (dNumDa * r - 2.0 * num * rA) / (gasConstantR * r * r * r);
  };
  const TxJet: Jet1 = {
    v: T.x,
    x: evalTGrad(mms.p.x, mms.rho.x, mms.p.xx, mms.rho.xx, mms.p.x, mms.rho.x, mms.p.xx, mms.rho.xx),
    y: evalTGrad(mms.p.x, mms.rho.x, mms.p.xy, mms.rho.xy, mms.p.y, mms.rho.y, mms.p.xy, mms.rho.xy),
    z: evalTGrad(mms.p.x, mms.rho.x, mms.p.xz, mms.rho.xz, mms.p.z, mms.rho.z, mms.p.xz, mms.rho.xz),
  };
  const TyJet: Jet1 = {
    v: T.y,
    x: evalTGrad(mms.p.y, mms.rho.y, mms.p.xy, mms.rho.xy, mms.p.x, mms.rho.x, mms.p.xy, mms.rho.xy),
    y: evalTGrad(mms.p.y, mms.rho.y, mms.p.yy, mms.rho.yy, mms.p.y, mms.rho.y, mms.p.yy, mms.rho.yy),
    z: evalTGrad(mms.p.y, mms.rho.y, mms.p.yz, mms.rho.yz, mms.p.z, mms.rho.z, mms.p.yz, mms.rho.yz),
  };
  const TzJet: Jet1 = {
    v: T.z,
    x: evalTGrad(mms.p.z, mms.rho.z, mms.p.xz, mms.rho.xz, mms.p.x, mms.rho.x, mms.p.xz, mms.rho.xz),
    y: evalTGrad(mms.p.z, mms.rho.z, mms.p.yz, mms.rho.yz, mms.p.y, mms.rho.y, mms.p.yz, mms.rho.yz),
    z: evalTGrad(mms.p.z, mms.rho.z, mms.p.zz, mms.rho.zz, mms.p.z, mms.rho.z, mms.p.zz, mms.rho.zz),
  };
  void dTDx;
  void dTDy;
  void dTDz;

  // Sutherland viscosity muLam(T) = muRef * (T/tRef)^1.5 * (tRef + S)/(T + S)
  const tr = j1Scale(T, 1.0 / tRef);
  const muLam = j1Div(j1Scale(j1Pow(tr, 1.5), muRef * (tRef + suthS)), j1Add(T, j1Const(suthS)));
  const nuLam = j1Div(muLam, rho);

  // SA eddy viscosity muTurb = rho * nuTilde * fv1
  const SA_CV1 = 7.1;
  const SA_SIGMA = 2.0 / 3.0;
  const SA_CB1 = 0.1355;
  const SA_CB2 = 0.622;
  const SA_KAPPA = 0.41;
  const SA_CW1 = SA_CB1 / (SA_KAPPA * SA_KAPPA) + (1.0 + SA_CB2) / SA_SIGMA;
  const SA_CW2 = 0.3;
  const SA_CW3 = 2.0;

  const chi = j1Div(nuTilde, nuLam);
  const chi3 = j1Mul(chi, j1Mul(chi, chi));
  const cv1Pow3 = SA_CV1 * SA_CV1 * SA_CV1;
  const fv1 = j1Div(chi3, j1Add(chi3, j1Const(cv1Pow3)));
  const muTurb = j1Mul(rho, j1Mul(nuTilde, fv1));
  const muEff = j1Add(muLam, muTurb);

  const cp = (gamma * gasConstantR) / (gamma - 1.0);
  const kEff = j1Scale(j1Add(j1Scale(muLam, 1.0 / prandtl), j1Scale(muTurb, 1.0 / prandtlTurb)), cp);

  // Stress tensor tau_ij as Jet1
  const divU = j1Add(duDx, j1Add(dvDy, dwDz));
  const twoThirdDiv = j1Scale(divU, 2.0 / 3.0);
  const tauXX = j1Mul(muEff, j1Sub(j1Scale(duDx, 2.0), twoThirdDiv));
  const tauYY = j1Mul(muEff, j1Sub(j1Scale(dvDy, 2.0), twoThirdDiv));
  const tauZZ = j1Mul(muEff, j1Sub(j1Scale(dwDz, 2.0), twoThirdDiv));
  const tauXY = j1Mul(muEff, j1Add(duDy, dvDx));
  const tauXZ = j1Mul(muEff, j1Add(duDz, dwDx));
  const tauYZ = j1Mul(muEff, j1Add(dvDz, dwDy));

  // Conserved energy rhoE = p/(gamma - 1) + 0.5*rho*(u^2 + v^2 + w^2)
  const q2 = j1Add(j1Mul(u, u), j1Add(j1Mul(v, v), j1Mul(w, w)));
  const rhoE = j1Add(j1Scale(p, 1.0 / (gamma - 1.0)), j1Scale(j1Mul(rho, q2), 0.5));
  const rhoH = j1Add(rhoE, p);

  const rhoU = j1Mul(rho, u);
  const rhoV = j1Mul(rho, v);
  const rhoW = j1Mul(rho, w);

  // Total fluxes F_total = F_inv - F_visc (so PDE residual dU/dt = -div(F_total) + S)
  const r0 = -(rhoU.x + rhoV.y + rhoW.z);

  const fx1 = j1Sub(j1Add(j1Mul(rhoU, u), p), tauXX);
  const fy1 = j1Sub(j1Mul(rhoU, v), tauXY);
  const fz1 = j1Sub(j1Mul(rhoU, w), tauXZ);
  const r1 = -(fx1.x + fy1.y + fz1.z);

  const fx2 = j1Sub(j1Mul(rhoV, u), tauXY);
  const fy2 = j1Sub(j1Add(j1Mul(rhoV, v), p), tauYY);
  const fz2 = j1Sub(j1Mul(rhoV, w), tauYZ);
  const r2 = -(fx2.x + fy2.y + fz2.z);

  const fx3 = j1Sub(j1Mul(rhoW, u), tauXZ);
  const fy3 = j1Sub(j1Mul(rhoW, v), tauYZ);
  const fz3 = j1Sub(j1Add(j1Mul(rhoW, w), p), tauZZ);
  const r3 = -(fx3.x + fy3.y + fz3.z);

  const workX = j1Add(j1Mul(u, tauXX), j1Add(j1Mul(v, tauXY), j1Mul(w, tauXZ)));
  const workY = j1Add(j1Mul(u, tauXY), j1Add(j1Mul(v, tauYY), j1Mul(w, tauYZ)));
  const workZ = j1Add(j1Mul(u, tauXZ), j1Add(j1Mul(v, tauYZ), j1Mul(w, tauZZ)));

  const fx4 = j1Sub(j1Mul(rhoH, u), j1Add(workX, j1Mul(kEff, TxJet)));
  const fy4 = j1Sub(j1Mul(rhoH, v), j1Add(workY, j1Mul(kEff, TyJet)));
  const fz4 = j1Sub(j1Mul(rhoH, w), j1Add(workZ, j1Mul(kEff, TzJet)));
  const r4 = -(fx4.x + fy4.y + fz4.z);

  // SA flux: rho*nuTilde*u - (rho*(nuLam+nuTilde)/sigma)*grad(nuTilde)
  const rhoNu = j1Mul(rho, nuTilde);
  const diffCoeff = j1Scale(j1Mul(rho, j1Add(nuLam, nuTilde)), 1.0 / SA_SIGMA);
  const fx5 = j1Sub(j1Mul(rhoNu, u), j1Mul(diffCoeff, dNuDx));
  const fy5 = j1Sub(j1Mul(rhoNu, v), j1Mul(diffCoeff, dNuDy));
  const fz5 = j1Sub(j1Mul(rhoNu, w), j1Mul(diffCoeff, dNuDz));

  // SA algebraic source terms at (x, y, z)
  const omegaX = dwDy.v - dvDz.v;
  const omegaY = duDz.v - dwDx.v;
  const omegaZ = dvDx.v - duDy.v;
  const omegaMag = Math.hypot(omegaX, omegaY, omegaZ);
  const fv2 = 1.0 - chi.v / (1.0 + chi.v * fv1.v);
  const sTilde = Math.max(omegaMag + (nuTilde.v / (SA_KAPPA * SA_KAPPA * dWall * dWall)) * fv2, 0.3 * omegaMag + 1e-12);
  const rLim = Math.min(nuTilde.v / Math.max(sTilde * SA_KAPPA * SA_KAPPA * dWall * dWall, 1e-16), 10.0);
  const gVal = rLim + SA_CW2 * (Math.pow(rLim, 6.0) - rLim);
  const cw3Pow6 = Math.pow(SA_CW3, 6.0);
  const fw = gVal * Math.pow((1.0 + cw3Pow6) / (Math.pow(gVal, 6.0) + cw3Pow6), 1.0 / 6.0);
  const production = SA_CB1 * sTilde * nuTilde.v;
  const destruction = SA_CW1 * fw * (nuTilde.v / dWall) * (nuTilde.v / dWall);
  const gradNuSq = dNuDx.v * dNuDx.v + dNuDy.v * dNuDy.v + dNuDz.v * dNuDz.v;
  const crossDiffusion = (SA_CB2 / SA_SIGMA) * gradNuSq;
  const saSource = rho.v * (production - destruction + crossDiffusion);

  const r5 = -(fx5.x + fy5.y + fz5.z) + saSource;
  return [r0, r1, r2, r3, r4, r5];
}

/**
 * ASME V&V 20 CFD Verification:
 * Method of Manufactured Solutions (MMS) for the 3D Compressible Navier-Stokes +
 * Spalart-Allmaras operator (`CompressibleFvmSolver.computeResidual`) across 3 grids (`N = 8, 16, 32`).
 * Exercises all 3D convective fluxes, full 3D viscous stress cross-derivatives, Sutherland viscosity,
 * Fourier heat conduction, and 3D Spalart-Allmaras diffusion, vorticity production, destruction, and cross-diffusion.
 */
export function verifyCfdNavierStokesSaMms(): CaeVvCaseDiagnostic {
  const t0 = performance.now();
  const gamma = 1.4;
  const gasConstantR = 287.05;
  const prandtl = 0.72;
  const prandtlTurb = 0.9;
  const muRef = 1.716e-5;
  const tRef = 273.15;
  const suthS = 110.4;
  const dWall = 0.25;

  const evalGridResidualError = (n: number): { combinedRelL2: number; perVarOrderErr: number[] } => {
    const h = 1.0 / n;
    const arena = new CompressibleFieldArena({
      nx: n,
      ny: n,
      nz: n,
      dx: h,
      dy: h,
      dz: h,
      gamma,
      gasConstantR,
      includeSpalartAllmaras: true,
    });
    arena.initCustom((x, y, z) => {
      const s = evalMmsStateJet2(x, y, z);
      return {
        rho: s.rho.v,
        u: s.u.v,
        v: s.v.v,
        w: s.w.v,
        p: s.p.v,
        nuTilde: s.nuTilde.v,
      };
    });

    const wallDistance = new Float64Array(arena.totalCells).fill(dWall);
    const solver = new CompressibleFvmSolver(arena, {
      flux: "hllc",
      limiter: "none",
      reconstructionOrder: 2,
      bcX: "periodic",
      bcY: "periodic",
      bcZ: "periodic",
      viscous: true,
      prandtl,
      prandtlTurb,
      sutherlandMuRef: muRef,
      sutherlandTRef: tRef,
      sutherlandS: suthS,
      turbulence: "spalart-allmaras",
      wallDistance,
    });

    const rhs = new Float64Array(arena.stateBuffer.length);
    solver.computeResidual(arena.stateBuffer, rhs);

    const errSq = new Float64Array(6);
    const refSq = new Float64Array(6);
    const cellVol = h * h * h;
    const tc = arena.totalCells;

    for (let k = 0; k < n; k++) {
      const z = (k + 0.5) * h;
      for (let j = 0; j < n; j++) {
        const y = (j + 0.5) * h;
        for (let i = 0; i < n; i++) {
          const x = (i + 0.5) * h;
          const idx = (k * n + j) * n + i;
          const exact = evalExactNsSaPdeResidual(
            x,
            y,
            z,
            gamma,
            gasConstantR,
            prandtl,
            prandtlTurb,
            muRef,
            tRef,
            suthS,
            dWall,
          );
          for (let m = 0; m < 6; m++) {
            const numVal = rhs[m * tc + idx]!;
            const exVal = exact[m]!;
            const diff = numVal - exVal;
            errSq[m] = errSq[m]! + diff * diff * cellVol;
            refSq[m] = refSq[m]! + exVal * exVal * cellVol;
          }
        }
      }
    }

    const perVarRelL2: number[] = [];
    let sumRelSq = 0.0;
    for (let m = 0; m < 6; m++) {
      const rel = Math.sqrt(errSq[m]! / Math.max(refSq[m]!, 1e-30));
      perVarRelL2.push(rel);
      sumRelSq += rel * rel;
    }
    return {
      combinedRelL2: Math.sqrt(sumRelSq / 6.0),
      perVarOrderErr: perVarRelL2,
    };
  };

  const e8 = evalGridResidualError(8);
  const e16 = evalGridResidualError(16);
  const e32 = evalGridResidualError(32);
  const dtMs = performance.now() - t0;

  const perVarOrders = e32.perVarOrderErr.map((errFine, m) => Math.log2(e16.perVarOrderErr[m]! / errFine));
  const minVarOrder = Math.min(...perVarOrders);
  const gci = computeRichardsonGci(e32.combinedRelL2, e16.combinedRelL2, e8.combinedRelL2, 2.0, 2.0, 1.25);
  const order16To32 = Math.log2(e16.combinedRelL2 / e32.combinedRelL2);
  const passed =
    gci.convergedMonotonically &&
    order16To32 >= 1.7 &&
    minVarOrder >= 1.7 &&
    e32.combinedRelL2 < e16.combinedRelL2 &&
    e16.combinedRelL2 < e8.combinedRelL2;

  return {
    id: "VV20-CFD-01-NsSa3DMms",
    standard: "ASME V&V 20",
    name: "3D Compressible Navier-Stokes + Spalart-Allmaras MMS (N=8, 16, 32)",
    passed,
    durationMs: Number(dtMs.toFixed(2)),
    summary: `Combined order p=${order16To32.toFixed(3)}, minEqOrder=${minVarOrder.toFixed(3)}, relL2(32)=${e32.combinedRelL2.toExponential(2)}`,
    gci,
    metrics: {
      relL2N8: e8.combinedRelL2,
      relL2N16: e16.combinedRelL2,
      relL2N32: e32.combinedRelL2,
      order16To32,
      minEquationOrder16To32: minVarOrder,
      orderContinuity: perVarOrders[0]!,
      orderMomX: perVarOrders[1]!,
      orderMomY: perVarOrders[2]!,
      orderMomZ: perVarOrders[3]!,
      orderEnergy: perVarOrders[4]!,
      orderSpalartAllmaras: perVarOrders[5]!,
    },
  };
}

/**
 * ASME V&V 20 CFD Verification:
 * 3-grid 2D isentropic Euler vortex advection (`N = 16, 32, 64`) on `[0, 10]^2` with
 * periodic BCs, verifying 2nd-order L2 convergence and Richardson/GCI uncertainty quantification.
 */
export function verifyCfdCompressibleVortexGci(): CaeVvCaseDiagnostic {
  const t0 = performance.now();
  const domainL = 10.0;
  const gamma = 1.4;
  const rhoInf = 1.0;
  const uInf = 1.0;
  const vInf = 0.5;
  const pInf = 1.0;
  const beta = 5.0;
  const x0 = 5.0;
  const y0 = 5.0;
  const tEnd = 1.0;

  const evalExactVortex = (x: number, y: number, t: number): { rho: number; u: number; v: number; p: number } => {
    let dx = (x - (x0 + uInf * t)) % domainL;
    if (dx > 0.5 * domainL) dx -= domainL;
    if (dx < -0.5 * domainL) dx += domainL;
    let dy = (y - (y0 + vInf * t)) % domainL;
    if (dy > 0.5 * domainL) dy -= domainL;
    if (dy < -0.5 * domainL) dy += domainL;

    const r2 = dx * dx + dy * dy;
    const factor = (beta / (2.0 * Math.PI)) * Math.exp(0.5 * (1.0 - r2));
    const u = uInf - factor * dy;
    const v = vInf + factor * dx;
    const dT = (-((gamma - 1.0) * beta * beta) / (8.0 * gamma * Math.PI * Math.PI)) * Math.exp(1.0 - r2);
    const T = 1.0 + dT;
    const rho = Math.pow(T, 1.0 / (gamma - 1.0));
    const p = Math.pow(rho, gamma);
    return { rho, u, v, p };
  };

  const runVortex = (n: number): { densityL2Error: number; densityPerturbationNorm: number } => {
    const h = domainL / n;
    const arena = new CompressibleFieldArena({
      nx: n,
      ny: n,
      nz: 1,
      dx: h,
      dy: h,
      dz: h,
      gamma,
    });
    arena.initCustom((x, y) => {
      const ex = evalExactVortex(x, y, 0.0);
      return { rho: ex.rho, u: ex.u, v: ex.v, w: 0.0, p: ex.p };
    });

    const solver = new CompressibleFvmSolver(arena, {
      flux: "hllc",
      limiter: "none",
      reconstructionOrder: 2,
      bcX: "periodic",
      bcY: "periodic",
      cfl: 0.4,
    });

    solver.advanceToTime(tEnd, 50000);

    let errSq = 0.0;
    let pertSq = 0.0;
    const area = h * h;
    for (let j = 0; j < n; j++) {
      const y = (j + 0.5) * h;
      for (let i = 0; i < n; i++) {
        const x = (i + 0.5) * h;
        const idx = j * n + i;
        const rhoNum = arena.rho[idx]!;
        const rhoEx = evalExactVortex(x, y, tEnd).rho;
        const diff = rhoNum - rhoEx;
        const pert = rhoNum - rhoInf;
        errSq += diff * diff * area;
        pertSq += pert * pert * area;
      }
    }

    return {
      densityL2Error: Math.sqrt(errSq),
      densityPerturbationNorm: Math.sqrt(pertSq),
    };
  };

  const r16 = runVortex(16);
  const r32 = runVortex(32);
  const r64 = runVortex(64);
  const dtMs = performance.now() - t0;

  // Apply Richardson GCI to the conserved physical QoI (density perturbation L2 norm)
  const gci = computeRichardsonGci(
    r64.densityPerturbationNorm,
    r32.densityPerturbationNorm,
    r16.densityPerturbationNorm,
    2.0,
    2.0,
    1.25,
  );
  const solutionOrder32To64 = Math.log2(r32.densityL2Error / r64.densityL2Error);
  const passed =
    gci.convergedMonotonically &&
    gci.observedOrder >= 1.5 &&
    gci.gciFine < 0.02 &&
    solutionOrder32To64 >= 1.7 &&
    r64.densityL2Error < r32.densityL2Error &&
    r32.densityL2Error < r16.densityL2Error;

  return {
    id: "VV20-CFD-02-IsentropicVortexGci",
    standard: "ASME V&V 20",
    name: "3-Grid 2D Isentropic Vortex Advection (N=16, 32, 64)",
    passed,
    durationMs: Number(dtMs.toFixed(2)),
    summary: `L2 error order=${solutionOrder32To64.toFixed(3)}, QoI p=${gci.observedOrder.toFixed(3)}, GCI_fine=${(gci.gciFine * 100).toFixed(4)}%`,
    gci,
    metrics: {
      l2ErrN16: r16.densityL2Error,
      l2ErrN32: r32.densityL2Error,
      l2ErrN64: r64.densityL2Error,
      solutionOrder32To64,
      qoiN16: r16.densityPerturbationNorm,
      qoiN32: r32.densityPerturbationNorm,
      qoiN64: r64.densityPerturbationNorm,
      pInf,
    },
  };
}

/**
 * Runs the complete ASME V&V 10 (structural FEA) and ASME V&V 20 (compressible CFD)
 * formal verification suite and returns structured pass/fail diagnostics.
 */
export function runCaeFormalVvSuite(): CaeFormalVvSuiteReport {
  const cases: CaeVvCaseDiagnostic[] = [
    ...verifyFeaPatchAndCantileverGci(),
    verifyFeaModalFrequency(),
    verifyCfdNavierStokesSaMms(),
    verifyCfdCompressibleVortexGci(),
  ];
  const passedCount = cases.filter((c) => c.passed).length;
  return {
    timestamp: new Date().toISOString(),
    allPassed: passedCount === cases.length,
    passedCount,
    totalCount: cases.length,
    cases,
  };
}
