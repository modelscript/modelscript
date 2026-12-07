// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/febio — Nonlinear Total-Lagrangian `tet4` Finite-Element Solver.
 *
 * Assembles exact 3D constant-strain tetrahedral (`tet4`) deformation gradients `F`,
 * evaluates biological hyperelastic constitutive stress (`P`, `S`, `sigma`) via
 * `evaluateHyperelasticStress`, computes consistent `12x12` element tangent stiffness
 * matrices, enforces incremental Dirichlet boundary conditions and Neumann surface
 * pressure/nodal loads, and solves via damped Newton-Raphson (`solveDenseLinear`).
 */

import { solveDenseLinear } from "@modelscript/runtime";
import type { FebioDocument, FebioMaterial } from "../types.js";
import { evaluateHyperelasticStress, type Mat3, mat3Det, mat3Inv } from "./constitutive.js";
import type { FebioNodalDisplacement } from "./index.js";

export interface FebioFemOptions {
  readonly loadSteps?: number | undefined;
  readonly maxNewtonIter?: number | undefined;
  readonly residualTol?: number | undefined;
}

export interface FebioElementStressState {
  readonly elementId: string;
  readonly materialId: string;
  readonly volume0: number;
  readonly jacobianJ: number;
  readonly strainEnergyDensityW: number;
  readonly cauchyStress: Mat3;
  readonly vonMisesStress: number;
}

export interface FebioFemResult {
  readonly converged: boolean;
  readonly totalIterations: number;
  readonly loadSteps: number;
  readonly residualNorm: number;
  readonly nodalDisplacements: FebioNodalDisplacement[];
  readonly elementStates: FebioElementStressState[];
  readonly maxDisplacementMagnitude: number;
  readonly maxVonMisesStress: number;
  readonly totalStrainEnergy: number;
}

interface PreparedTet4 {
  readonly elementId: string;
  readonly materialId: string;
  readonly material: FebioMaterial;
  readonly nodeIndices: [number, number, number, number];
  readonly volume0: number;
  /** Reference shape-function gradients gradN[a] = [dNa/dX, dNa/dY, dNa/dZ] for a=0..3 */
  readonly gradN: [
    [number, number, number],
    [number, number, number],
    [number, number, number],
    [number, number, number],
  ];
}

const DEFAULT_MAT: FebioMaterial = {
  id: "default",
  name: "DefaultSoftTissue",
  type: "Mooney-Rivlin",
  c1: 1.0,
  c2: 0.2,
  k: 50.0,
  range: { startOffset: 0, endOffset: 0, startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
};

function dofOffsetFromName(dofName: string): number[] {
  const lower = dofName.trim().toLowerCase();
  if (lower === "x" || lower === "ux" || lower === "dx" || lower === "x_dof") return [0];
  if (lower === "y" || lower === "uy" || lower === "dy" || lower === "y_dof") return [1];
  if (lower === "z" || lower === "uz" || lower === "dz" || lower === "z_dof") return [2];
  return [0, 1, 2];
}

function prepareTet4Elements(doc: FebioDocument, nodeIndexById: ReadonlyMap<string, number>): PreparedTet4[] {
  const matById = new Map<string, FebioMaterial>();
  for (const m of doc.materials) matById.set(m.id, m);
  const domainMatByName = new Map<string, string>();
  for (const sd of doc.solidDomains) domainMatByName.set(sd.name, sd.materialId);
  const fallbackMat = doc.materials[0] ?? DEFAULT_MAT;

  const prepared: PreparedTet4[] = [];
  for (const el of doc.elements) {
    if (el.type !== "tet4" || el.nodeIds.length < 4) continue;
    const n0 = nodeIndexById.get(el.nodeIds[0]!);
    const n1 = nodeIndexById.get(el.nodeIds[1]!);
    const n2 = nodeIndexById.get(el.nodeIds[2]!);
    const n3 = nodeIndexById.get(el.nodeIds[3]!);
    if (n0 === undefined || n1 === undefined || n2 === undefined || n3 === undefined) continue;

    const X0 = doc.nodes[n0]!;
    const X1 = doc.nodes[n1]!;
    const X2 = doc.nodes[n2]!;
    const X3 = doc.nodes[n3]!;

    // Edge matrix Dm = [X1 - X0, X2 - X0, X3 - X0] (columns)
    const Dm: Mat3 = [
      X1.x - X0.x,
      X2.x - X0.x,
      X3.x - X0.x,
      X1.y - X0.y,
      X2.y - X0.y,
      X3.y - X0.y,
      X1.z - X0.z,
      X2.z - X0.z,
      X3.z - X0.z,
    ];
    const detDm = mat3Det(Dm);
    const volume0 = Math.abs(detDm) / 6.0;
    if (volume0 < 1e-18) continue;

    // Rows of Dm^{-1} are gradN1, gradN2, gradN3
    const DmInv = mat3Inv(Dm);
    const g1: [number, number, number] = [DmInv[0], DmInv[1], DmInv[2]];
    const g2: [number, number, number] = [DmInv[3], DmInv[4], DmInv[5]];
    const g3: [number, number, number] = [DmInv[6], DmInv[7], DmInv[8]];
    const g0: [number, number, number] = [-(g1[0] + g2[0] + g3[0]), -(g1[1] + g2[1] + g3[1]), -(g1[2] + g2[2] + g3[2])];

    const resolvedMatId =
      el.materialId ?? (el.domainName ? domainMatByName.get(el.domainName) : undefined) ?? fallbackMat.id;
    const material = matById.get(resolvedMatId) ?? fallbackMat;

    prepared.push({
      elementId: el.id,
      materialId: material.id,
      material,
      nodeIndices: [n0, n1, n2, n3],
      volume0,
      gradN: [g0, g1, g2, g3],
    });
  }

  return prepared;
}

function evalTet4InternalForce(
  tet: PreparedTet4,
  uElem: ArrayLike<number>,
): { fInt: Float64Array; stress: ReturnType<typeof evaluateHyperelasticStress> } {
  // F = I + sum_a u_a (x) gradN_a
  const F: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  for (let a = 0; a < 4; a++) {
    const ux = uElem[a * 3]!;
    const uy = uElem[a * 3 + 1]!;
    const uz = uElem[a * 3 + 2]!;
    const g = tet.gradN[a]!;
    F[0] += ux * g[0];
    F[1] += ux * g[1];
    F[2] += ux * g[2];
    F[3] += uy * g[0];
    F[4] += uy * g[1];
    F[5] += uy * g[2];
    F[6] += uz * g[0];
    F[7] += uz * g[1];
    F[8] += uz * g[2];
  }

  const stress = evaluateHyperelasticStress(F, tet.material);
  const P = stress.P;
  const fInt = new Float64Array(12);
  for (let a = 0; a < 4; a++) {
    const g = tet.gradN[a]!;
    fInt[a * 3] = tet.volume0 * (P[0] * g[0] + P[1] * g[1] + P[2] * g[2]);
    fInt[a * 3 + 1] = tet.volume0 * (P[3] * g[0] + P[4] * g[1] + P[5] * g[2]);
    fInt[a * 3 + 2] = tet.volume0 * (P[6] * g[0] + P[7] * g[1] + P[8] * g[2]);
  }
  return { fInt, stress };
}

function computeExternalForceVector(
  doc: FebioDocument,
  nodeIndexById: ReadonlyMap<string, number>,
  nDof: number,
): Float64Array {
  const fExt = new Float64Array(nDof);
  const nodeSetMap = new Map<string, string[]>();
  for (const ns of doc.nodeSets) nodeSetMap.set(ns.name, ns.nodeIds);
  const surfaceMap = new Map(doc.surfaces.map((s) => [s.name, s]));

  const addTriPressure = (n0Idx: number, n1Idx: number, n2Idx: number, pressure: number): void => {
    const p0 = doc.nodes[n0Idx]!;
    const p1 = doc.nodes[n1Idx]!;
    const p2 = doc.nodes[n2Idx]!;
    const ax = p1.x - p0.x;
    const ay = p1.y - p0.y;
    const az = p1.z - p0.z;
    const bx = p2.x - p0.x;
    const by = p2.y - p0.y;
    const bz = p2.z - p0.z;
    // Area vector = 0.5 * (a x b); inward traction -p * A distributed equally to 3 vertices
    const nx = 0.5 * (ay * bz - az * by);
    const ny = 0.5 * (az * bx - ax * bz);
    const nz = 0.5 * (ax * by - ay * bx);
    const fx = (-pressure * nx) / 3.0;
    const fy = (-pressure * ny) / 3.0;
    const fz = (-pressure * nz) / 3.0;
    for (const idx of [n0Idx, n1Idx, n2Idx]) {
      fExt[idx * 3] = fExt[idx * 3]! + fx;
      fExt[idx * 3 + 1] = fExt[idx * 3 + 1]! + fy;
      fExt[idx * 3 + 2] = fExt[idx * 3 + 2]! + fz;
    }
  };

  for (const load of doc.loads) {
    if (load.type === "pressure" && load.surface) {
      const surf = surfaceMap.get(load.surface);
      if (!surf) continue;
      for (const facet of surf.facets) {
        if (facet.nodeIds.length >= 3) {
          const i0 = nodeIndexById.get(facet.nodeIds[0]!);
          const i1 = nodeIndexById.get(facet.nodeIds[1]!);
          const i2 = nodeIndexById.get(facet.nodeIds[2]!);
          if (i0 !== undefined && i1 !== undefined && i2 !== undefined) {
            addTriPressure(i0, i1, i2, load.value);
          }
          if (facet.type === "quad4" && facet.nodeIds.length >= 4) {
            const i3 = nodeIndexById.get(facet.nodeIds[3]!);
            if (i0 !== undefined && i2 !== undefined && i3 !== undefined) {
              addTriPressure(i0, i2, i3, load.value);
            }
          }
        }
      }
    } else if (load.nodeSet) {
      const ids = nodeSetMap.get(load.nodeSet) ?? [];
      const offsets = load.dof ? dofOffsetFromName(load.dof) : [2];
      for (const nid of ids) {
        const idx = nodeIndexById.get(nid);
        if (idx === undefined) continue;
        for (const off of offsets) {
          fExt[idx * 3 + off] = fExt[idx * 3 + off]! + load.value;
        }
      }
    }
  }
  return fExt;
}

/**
 * Solves nonlinear Total-Lagrangian 3D `tet4` finite-element equilibrium `f_int(u) = f_ext`
 * using incremental load stepping and damped Newton-Raphson.
 */
export function solveFebioNonlinearFem(doc: FebioDocument, options?: FebioFemOptions): FebioFemResult {
  const nNodes = doc.nodes.length;
  const nDof = nNodes * 3;
  const loadSteps = Math.max(1, options?.loadSteps ?? 5);
  const maxNewtonIter = Math.max(1, options?.maxNewtonIter ?? 25);
  const residualTol = options?.residualTol ?? 1e-7;

  const nodeIndexById = new Map<string, number>();
  for (let i = 0; i < nNodes; i++) {
    nodeIndexById.set(doc.nodes[i]!.id, i);
  }

  const tets = prepareTet4Elements(doc, nodeIndexById);
  if (nNodes === 0 || tets.length === 0) {
    return {
      converged: true,
      totalIterations: 0,
      loadSteps: 0,
      residualNorm: 0,
      nodalDisplacements: doc.nodes.map((n) => ({ nodeId: n.id, ux: 0, uy: 0, uz: 0, magnitude: 0 })),
      elementStates: [],
      maxDisplacementMagnitude: 0,
      maxVonMisesStress: 0,
      totalStrainEnergy: 0,
    };
  }

  // Collect Dirichlet constraints (target final displacement per DOF)
  const nodeSetMap = new Map<string, string[]>();
  for (const ns of doc.nodeSets) nodeSetMap.set(ns.name, ns.nodeIds);

  const isConstrained = new Uint8Array(nDof);
  const targetPrescribed = new Float64Array(nDof);
  for (const bc of doc.boundaryConditions) {
    const ids = nodeSetMap.get(bc.nodeSet) ?? [];
    const val = bc.type === "prescribed displacement" ? (bc.value ?? 0) * (bc.scale ?? 1) : 0;
    const offsets = new Set<number>();
    for (const d of bc.dofs) {
      for (const off of dofOffsetFromName(d)) offsets.add(off);
    }
    for (const nid of ids) {
      const idx = nodeIndexById.get(nid);
      if (idx === undefined) continue;
      for (const off of offsets) {
        isConstrained[idx * 3 + off] = 1;
        targetPrescribed[idx * 3 + off] = val;
      }
    }
  }

  const freeDofs: number[] = [];
  const freeIndexByGlobal = new Int32Array(nDof).fill(-1);
  for (let d = 0; d < nDof; d++) {
    if (!isConstrained[d]) {
      freeIndexByGlobal[d] = freeDofs.length;
      freeDofs.push(d);
    }
  }
  const nFree = freeDofs.length;

  const fExtFull = computeExternalForceVector(doc, nodeIndexById, nDof);
  const u = new Float64Array(nDof);

  const assembleResidualAndTangent = (
    uVec: Float64Array,
    alpha: number,
    buildTangent: boolean,
  ): { residualFull: Float64Array; KFull?: Float64Array } => {
    const fIntFull = new Float64Array(nDof);
    const KFull = buildTangent ? new Float64Array(nDof * nDof) : undefined;
    const eps = 1e-7;

    for (const tet of tets) {
      const uElem = new Float64Array(12);
      const dofMap = new Int32Array(12);
      for (let a = 0; a < 4; a++) {
        const ni = tet.nodeIndices[a]!;
        dofMap[a * 3] = ni * 3;
        dofMap[a * 3 + 1] = ni * 3 + 1;
        dofMap[a * 3 + 2] = ni * 3 + 2;
        uElem[a * 3] = uVec[ni * 3]!;
        uElem[a * 3 + 1] = uVec[ni * 3 + 1]!;
        uElem[a * 3 + 2] = uVec[ni * 3 + 2]!;
      }

      const { fInt } = evalTet4InternalForce(tet, uElem);
      for (let i = 0; i < 12; i++) {
        const gd = dofMap[i]!;
        fIntFull[gd] = fIntFull[gd]! + fInt[i]!;
      }

      if (KFull) {
        for (let col = 0; col < 12; col++) {
          const orig = uElem[col]!;
          uElem[col] = orig + eps;
          const fPlus = evalTet4InternalForce(tet, uElem).fInt;
          uElem[col] = orig - eps;
          const fMinus = evalTet4InternalForce(tet, uElem).fInt;
          uElem[col] = orig;

          const gc = dofMap[col]!;
          const inv2Eps = 1.0 / (2.0 * eps);
          for (let row = 0; row < 12; row++) {
            const gr = dofMap[row]!;
            KFull[gr * nDof + gc] = KFull[gr * nDof + gc]! + (fPlus[row]! - fMinus[row]!) * inv2Eps;
          }
        }
      }
    }

    const residualFull = new Float64Array(nDof);
    for (let d = 0; d < nDof; d++) {
      residualFull[d] = fIntFull[d]! - alpha * fExtFull[d]!;
    }
    return KFull ? { residualFull, KFull } : { residualFull };
  };

  const freeResidualNorm = (resFull: Float64Array): number => {
    let maxVal = 0;
    for (let i = 0; i < nFree; i++) {
      const val = Math.abs(resFull[freeDofs[i]!]!);
      if (!Number.isFinite(val)) return Infinity;
      if (val > maxVal) maxVal = val;
    }
    return maxVal;
  };

  let totalIterations = 0;
  let lastResidualNorm = 0;
  let converged = true;

  for (let step = 1; step <= loadSteps; step++) {
    const alpha = step / loadSteps;
    for (let d = 0; d < nDof; d++) {
      if (isConstrained[d]) {
        u[d] = alpha * targetPrescribed[d]!;
      }
    }

    if (nFree === 0) continue;

    let stepConverged = false;
    for (let iter = 0; iter < maxNewtonIter; iter++) {
      const { residualFull, KFull } = assembleResidualAndTangent(u, alpha, true);
      const rNorm = freeResidualNorm(residualFull);
      lastResidualNorm = rNorm;
      if (rNorm <= residualTol) {
        stepConverged = true;
        break;
      }

      totalIterations++;
      const KRed = new Float64Array(nFree * nFree);
      const rhsRed = new Float64Array(nFree);
      for (let i = 0; i < nFree; i++) {
        const gi = freeDofs[i]!;
        rhsRed[i] = -residualFull[gi]!;
        for (let j = 0; j < nFree; j++) {
          const gj = freeDofs[j]!;
          KRed[i * nFree + j] = KFull![gi * nDof + gj]!;
        }
      }

      const duRed = solveDenseLinear(KRed, rhsRed, nFree);

      // Backtracking line search
      let lsScale = 1.0;
      let accepted = false;
      for (let ls = 0; ls < 8; ls++) {
        const uCand = new Float64Array(u);
        for (let i = 0; i < nFree; i++) {
          uCand[freeDofs[i]!] = u[freeDofs[i]!]! + lsScale * duRed[i]!;
        }
        const candRes = assembleResidualAndTangent(uCand, alpha, false).residualFull;
        const candNorm = freeResidualNorm(candRes);
        if (candNorm < rNorm || candNorm <= residualTol) {
          u.set(uCand);
          lastResidualNorm = candNorm;
          accepted = true;
          break;
        }
        lsScale *= 0.5;
      }

      if (!accepted) {
        for (let i = 0; i < nFree; i++) {
          u[freeDofs[i]!] = u[freeDofs[i]!]! + 0.1 * duRed[i]!;
        }
      }

      let stepDispNorm = 0;
      for (let i = 0; i < nFree; i++) {
        stepDispNorm = Math.max(stepDispNorm, Math.abs(lsScale * duRed[i]!));
      }
      if (lastResidualNorm <= residualTol || stepDispNorm < 1e-11) {
        stepConverged = lastResidualNorm <= Math.max(residualTol, 1e-5);
        if (stepConverged) break;
      }
    }

    if (!stepConverged) {
      converged = false;
    }
  }

  // Final post-processing: nodal displacements & element stresses
  const nodalDisplacements: FebioNodalDisplacement[] = [];
  let maxDisplacementMagnitude = 0;
  for (let i = 0; i < nNodes; i++) {
    const ux = u[i * 3]!;
    const uy = u[i * 3 + 1]!;
    const uz = u[i * 3 + 2]!;
    const magnitude = Math.hypot(ux, uy, uz);
    if (magnitude > maxDisplacementMagnitude) maxDisplacementMagnitude = magnitude;
    nodalDisplacements.push({ nodeId: doc.nodes[i]!.id, ux, uy, uz, magnitude });
  }

  const elementStates: FebioElementStressState[] = [];
  let maxVonMisesStress = 0;
  let totalStrainEnergy = 0;

  for (const tet of tets) {
    const uElem = new Float64Array(12);
    for (let a = 0; a < 4; a++) {
      const ni = tet.nodeIndices[a]!;
      uElem[a * 3] = u[ni * 3]!;
      uElem[a * 3 + 1] = u[ni * 3 + 1]!;
      uElem[a * 3 + 2] = u[ni * 3 + 2]!;
    }
    const { stress } = evalTet4InternalForce(tet, uElem);
    if (stress.vonMises > maxVonMisesStress) maxVonMisesStress = stress.vonMises;
    totalStrainEnergy += stress.W * tet.volume0;

    elementStates.push({
      elementId: tet.elementId,
      materialId: tet.materialId,
      volume0: tet.volume0,
      jacobianJ: stress.J,
      strainEnergyDensityW: stress.W,
      cauchyStress: stress.sigma,
      vonMisesStress: stress.vonMises,
    });
  }

  return {
    converged,
    totalIterations,
    loadSteps,
    residualNorm: lastResidualNorm,
    nodalDisplacements,
    elementStates,
    maxDisplacementMagnitude,
    maxVonMisesStress,
    totalStrainEnergy,
  };
}
