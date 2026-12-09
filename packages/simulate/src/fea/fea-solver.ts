// SPDX-License-Identifier: AGPL-3.0-or-later

import { dotFloat64, getDefaultWasmExports } from "@modelscript/runtime";
import { computeOrthotropicConstitutiveMatrix, returnMapJ2Plasticity } from "./aerospace-materials.js";
import { SmoothedAggregationAmg } from "./amg-preconditioner.js";
import { Tet10Element } from "./tet10-stiffness.js";
import { Tet4Element } from "./tet4-stiffness.js";
import {
  InvertedElementError,
  type FeaBoundaryConditions,
  type FeaStepResult,
  type MaterialProperties,
  type Tet4Mesh,
} from "./tet4-types.js";

/**
 * High-Performance Sparse Linear & Quadratic (Tet4 / Tet10) Finite Element Solver.
 * Supports corotational kinematics for large-rotation invariance and sub-5ms interactive time steps.
 */
export class FeaSolver {
  public readonly mesh: Tet4Mesh;
  public readonly material: MaterialProperties;
  public readonly numDofs: number;
  public readonly isQuadratic: boolean;
  public readonly nodesPerElement: number;

  private D: Float64Array;
  private elementB: (Float64Array | Float64Array[])[];
  private elementKe: Float64Array[];
  private elementMe: Float64Array[];

  // Sparse matrix in Compressed Sparse Row / Coordinate format for fast SpMV
  private rowOffsets!: Int32Array;
  private colIndices!: Int32Array;
  private values!: Float64Array;
  private diagInv!: Float64Array;

  // State vectors for dynamic stepping & warm-starting
  private readonly nodeCoords64: Float64Array;
  private lastDisplacements: Float64Array;
  private currentVelocities: Float64Array;
  private currentAccelerations: Float64Array;
  private hasSteppedTransient = false;

  // Precomputed element-connected components for rigid-body singularity detection
  private nodeComponentId!: Int32Array;
  private numMeshComponents = 0;
  private componentNodeCounts!: Int32Array;

  constructor(mesh: Tet4Mesh, material: MaterialProperties) {
    this.mesh = mesh;
    this.material = material;
    this.isQuadratic = mesh.elementOrder === "quadratic" || mesh.nodesPerElement === 10;
    this.nodesPerElement = this.isQuadratic ? 10 : 4;
    this.numDofs = mesh.numNodes * 3;
    this.nodeCoords64 = mesh.nodeCoords64 ? new Float64Array(mesh.nodeCoords64) : new Float64Array(mesh.nodeCoords);
    this.lastDisplacements = new Float64Array(this.numDofs);
    this.currentVelocities = new Float64Array(this.numDofs);
    this.currentAccelerations = new Float64Array(this.numDofs);

    this.pcgR = new Float64Array(this.numDofs);
    this.pcgZ = new Float64Array(this.numDofs);
    this.pcgP = new Float64Array(this.numDofs);
    this.pcgAp = new Float64Array(this.numDofs);
    this.scratchFInt = new Float64Array(this.numDofs);
    this.scratchNlRes = new Float64Array(this.numDofs);
    this.scratchNodalStress6 = new Float64Array(mesh.numNodes * 6);
    this.scratchNodeCounts = new Uint32Array(mesh.numNodes);

    this.D = material.orthotropic
      ? computeOrthotropicConstitutiveMatrix(material.orthotropic)
      : Tet4Element.computeConstitutiveMatrix(material);
    this.elementB = new Array(mesh.numElements);
    this.elementKe = new Array(mesh.numElements);
    this.elementMe = new Array(mesh.numElements);

    const edof = this.nodesPerElement * 3;
    this.scratchKeRot = new Float64Array(edof * edof);
    this.scratchKeEff = new Float64Array(edof * edof);
    this.scratchGe = new Float64Array(edof);
    this.scratchFLocal = new Float64Array(edof);
    this.scratchRotResult = { KeRot: this.scratchKeRot, R: this.scratchR };

    if (material.plasticity) {
      const numGp = this.isQuadratic ? 4 : 1;
      const totalGp = mesh.numElements * numGp;
      this.gpEqPlasticStrain = new Float64Array(totalGp);
      this.gpPlasticStrain6 = new Float64Array(totalGp * 6);
      this.gpStress6 = new Float64Array(totalGp * 6);
      this.gpVolume = new Float64Array(totalGp);
      this.trialEqPlasticStrain = new Float64Array(totalGp);
      this.trialDeltaPlasticStrain6 = new Float64Array(totalGp * 6);
      this.trialStress6 = new Float64Array(totalGp * 6);
      this.tangentKe = Array.from({ length: mesh.numElements }, () => new Float64Array(edof * edof));
      this.lastElementPlasticStress6 = new Float64Array(mesh.numElements * 6);
      this.lastElementPlasticVonMises = new Float64Array(mesh.numElements);
    }

    this.precomputeConnectedComponents();
    this.precomputeElementMatrices();
    this.assembleSparsityPattern();
  }

  // Optional J2 plasticity Gauss-point state (allocated only when material.plasticity is defined)
  private gpEqPlasticStrain?: Float64Array;
  private gpPlasticStrain6?: Float64Array;
  private gpStress6?: Float64Array;
  private gpVolume?: Float64Array;
  private trialEqPlasticStrain?: Float64Array;
  private trialDeltaPlasticStrain6?: Float64Array;
  private trialStress6?: Float64Array;
  private tangentKe?: Float64Array[];
  private lastElementPlasticStress6?: Float64Array;
  private lastElementPlasticVonMises?: Float64Array;
  private hasPlasticSolveResult = false;
  private flatKeDirty = false;

  // Pre-allocated scratch buffers to eliminate per-element GC allocations
  private scratchM = new Float64Array(9);
  private scratchRM = new Float64Array(9);
  private scratchR = new Float64Array(9);
  private scratchRPrev = new Float64Array(9);
  private scratchInvE0 = new Float64Array(9);
  private scratchF = new Float64Array(9);
  private scratchInvR_T = new Float64Array(9);
  private scratchRotResult: { KeRot: Float64Array; R: Float64Array };
  private scratchGe: Float64Array;
  private scratchFLocal: Float64Array;
  private scratchKeRot: Float64Array;
  private scratchKeEff: Float64Array;
  private pcgR: Float64Array;
  private pcgZ: Float64Array;
  private pcgP: Float64Array;
  private pcgAp: Float64Array;
  private scratchFInt: Float64Array;
  private scratchNlRes: Float64Array;
  private scratchNodalStress6: Float64Array;
  private scratchNodeCounts: Uint32Array;
  private elementCsrMap!: Int32Array;
  private diagCsrIndices!: Int32Array;
  private flatKe!: Float64Array;
  private fixedMask!: Uint8Array;
  private prescribedDisp!: Float64Array;

  private precomputeConnectedComponents(): void {
    const { elements, numElements, numNodes } = this.mesh;
    const npe = this.nodesPerElement;
    this.nodeComponentId = new Int32Array(numNodes).fill(-1);
    if (numNodes === 0 || numElements === 0) {
      this.numMeshComponents = 0;
      this.componentNodeCounts = new Int32Array(0);
      return;
    }

    const parent = new Int32Array(numNodes);
    const inElem = new Uint8Array(numNodes);
    for (let i = 0; i < numNodes; i++) parent[i] = i;

    const find = (x: number): number => {
      let r = x;
      while (parent[r] !== r) r = parent[r]!;
      let cur = x;
      while (cur !== r) {
        const nxt = parent[cur]!;
        parent[cur] = r;
        cur = nxt;
      }
      return r;
    };

    for (let e = 0; e < numElements; e++) {
      const base = e * npe;
      const n0 = elements[base]!;
      inElem[n0] = 1;
      const r0 = find(n0);
      for (let i = 1; i < npe; i++) {
        const ni = elements[base + i]!;
        inElem[ni] = 1;
        const ri = find(ni);
        if (ri !== r0) parent[ri] = r0;
      }
    }

    const rootToComp = new Int32Array(numNodes).fill(-1);
    let numComps = 0;
    for (let i = 0; i < numNodes; i++) {
      if (!inElem[i]) continue;
      const r = find(i);
      if (rootToComp[r] === -1) {
        rootToComp[r] = numComps++;
      }
      this.nodeComponentId[i] = rootToComp[r]!;
    }

    this.numMeshComponents = numComps;
    this.componentNodeCounts = new Int32Array(numComps);
    for (let i = 0; i < numNodes; i++) {
      const c = this.nodeComponentId[i]!;
      if (c >= 0) {
        this.componentNodeCounts[c] = this.componentNodeCounts[c]! + 1;
      }
    }
  }

  private verifyRigidBodyConstraints(fixedDofs: Set<number>): void {
    if (this.numMeshComponents === 0) return;
    const compConstrained = new Int32Array(this.numMeshComponents);
    for (const dof of fixedDofs) {
      if (dof < 0 || dof >= this.numDofs) continue;
      const node = Math.floor(dof / 3);
      const comp = this.nodeComponentId[node]!;
      if (comp >= 0) {
        compConstrained[comp] = compConstrained[comp]! + 1;
      }
    }
    for (let c = 0; c < this.numMeshComponents; c++) {
      const count = compConstrained[c]!;
      if (count < 6) {
        throw new Error(
          `Rigid-body / underconstrained system detected: connected mesh component ${c} ` +
            `(${this.componentNodeCounts[c]} nodes) has only ${count} constrained DOFs ` +
            `(minimum 6 required to suppress 3D rigid-body modes). Pass allowUnconstrained: true to override.`,
        );
      }
    }
  }

  private precomputeElementMatrices(): void {
    const nodeCoords = this.nodeCoords64;
    const { elements, numElements } = this.mesh;
    const rho = this.material.rho ?? 2700.0;
    const edof = this.nodesPerElement * 3;
    this.flatKe = new Float64Array(numElements * edof * edof);
    this.fixedMask = new Uint8Array(this.numDofs);
    this.prescribedDisp = new Float64Array(this.numDofs);

    const alpha = (5.0 + 3.0 * Math.sqrt(5.0)) / 20.0;
    const beta = (5.0 - Math.sqrt(5.0)) / 20.0;
    const tet10Gp: [number, number, number, number][] = [
      [alpha, beta, beta, beta],
      [beta, alpha, beta, beta],
      [beta, beta, alpha, beta],
      [beta, beta, beta, alpha],
    ];

    for (let e = 0; e < numElements; e++) {
      if (this.isQuadratic) {
        const pts: [number, number, number][] = [];
        for (let i = 0; i < 10; i++) {
          const n = elements[e * 10 + i]!;
          pts.push([nodeCoords[n * 3]!, nodeCoords[n * 3 + 1]!, nodeCoords[n * 3 + 2]!]);
        }
        const { Ke, B_gauss } = Tet10Element.computeElementStiffness(pts, this.D);
        const { Me } = Tet10Element.computeElementMass(pts, rho);
        this.elementKe[e] = Ke;
        this.elementB[e] = B_gauss;
        this.elementMe[e] = Me;
        this.flatKe.set(Ke, e * edof * edof);
        if (this.tangentKe) {
          this.tangentKe[e]!.set(Ke);
        }
        if (this.gpVolume) {
          for (let g = 0; g < 4; g++) {
            const [L0, L1, L2, L3] = tet10Gp[g]!;
            const { dNdr, dNds, dNdt } = Tet10Element.computeNaturalDerivatives(L0, L1, L2, L3);
            let J11 = 0,
              J12 = 0,
              J13 = 0;
            let J21 = 0,
              J22 = 0,
              J23 = 0;
            let J31 = 0,
              J32 = 0,
              J33 = 0;
            for (let i = 0; i < 10; i++) {
              const [x, y, z] = pts[i]!;
              J11 += dNdr[i]! * x;
              J12 += dNdr[i]! * y;
              J13 += dNdr[i]! * z;
              J21 += dNds[i]! * x;
              J22 += dNds[i]! * y;
              J23 += dNds[i]! * z;
              J31 += dNdt[i]! * x;
              J32 += dNdt[i]! * y;
              J33 += dNdt[i]! * z;
            }
            const detJ = J11 * (J22 * J33 - J23 * J32) - J12 * (J21 * J33 - J23 * J31) + J13 * (J21 * J32 - J22 * J31);
            this.gpVolume[e * 4 + g] = detJ / 24.0;
          }
        }
      } else {
        const n0 = elements[e * 4 + 0]!;
        const n1 = elements[e * 4 + 1]!;
        const n2 = elements[e * 4 + 2]!;
        const n3 = elements[e * 4 + 3]!;

        const p0: [number, number, number] = [nodeCoords[n0 * 3]!, nodeCoords[n0 * 3 + 1]!, nodeCoords[n0 * 3 + 2]!];
        const p1: [number, number, number] = [nodeCoords[n1 * 3]!, nodeCoords[n1 * 3 + 1]!, nodeCoords[n1 * 3 + 2]!];
        const p2: [number, number, number] = [nodeCoords[n2 * 3]!, nodeCoords[n2 * 3 + 1]!, nodeCoords[n2 * 3 + 2]!];
        const p3: [number, number, number] = [nodeCoords[n3 * 3]!, nodeCoords[n3 * 3 + 1]!, nodeCoords[n3 * 3 + 2]!];

        const { Ke, B, volume } = Tet4Element.computeElementStiffness(p0, p1, p2, p3, this.D);
        const { Me } = Tet4Element.computeElementMass(p0, p1, p2, p3, rho);
        this.elementKe[e] = Ke;
        this.elementB[e] = B;
        this.elementMe[e] = Me;
        this.flatKe.set(Ke, e * edof * edof);
        if (this.tangentKe) {
          this.tangentKe[e]!.set(Ke);
        }
        if (this.gpVolume) {
          this.gpVolume[e] = volume;
        }
      }
    }
  }

  private assembleSparsityPattern(): void {
    const { elements, numElements, numNodes } = this.mesh;
    const numDofs = this.numDofs;
    const npe = this.nodesPerElement;

    // 1. Invert element-node connectivity (node-to-element CSR)
    const nodeElemCounts = new Int32Array(numNodes);
    const totalElemRefs = numElements * npe;
    for (let i = 0; i < totalElemRefs; i++) {
      const n = elements[i]!;
      if (n >= 0 && n < numNodes) {
        nodeElemCounts[n] = (nodeElemCounts[n] ?? 0) + 1;
      }
    }

    const nodeElemOffsets = new Int32Array(numNodes + 1);
    for (let n = 0; n < numNodes; n++) {
      nodeElemOffsets[n + 1] = (nodeElemOffsets[n] ?? 0) + (nodeElemCounts[n] ?? 0);
    }

    const nodeElemIndices = new Int32Array(totalElemRefs);
    const fillPtrs = new Int32Array(nodeElemOffsets);
    for (let e = 0; e < numElements; e++) {
      const base = e * npe;
      for (let i = 0; i < npe; i++) {
        const n = elements[base + i]!;
        if (n >= 0 && n < numNodes) {
          const ptr = fillPtrs[n]!;
          nodeElemIndices[ptr] = e;
          fillPtrs[n] = ptr + 1;
        }
      }
    }

    // 2. Count unique neighbor nodes per node without heap allocations
    const neighborCounts = new Int32Array(numNodes);
    const visited = new Int32Array(numNodes);
    let currentTag = 1;
    let totalNnz = 0;

    for (let n = 0; n < numNodes; n++) {
      currentTag++;
      visited[n] = currentTag;
      let count = 1;

      const eStart = nodeElemOffsets[n]!;
      const eEnd = nodeElemOffsets[n + 1]!;
      for (let ep = eStart; ep < eEnd; ep++) {
        const e = nodeElemIndices[ep]!;
        const base = e * npe;
        for (let i = 0; i < npe; i++) {
          const neighbor = elements[base + i]!;
          if (visited[neighbor] !== currentTag) {
            visited[neighbor] = currentTag;
            count++;
          }
        }
      }
      neighborCounts[n] = count;
      totalNnz += count * 9; // 3 rows * (count * 3 cols)
    }

    this.rowOffsets = new Int32Array(numDofs + 1);
    let offset = 0;
    for (let n = 0; n < numNodes; n++) {
      const rowLen = neighborCounts[n]! * 3;
      for (let d = 0; d < 3; d++) {
        this.rowOffsets[n * 3 + d] = offset;
        offset += rowLen;
      }
    }
    this.rowOffsets[numDofs] = totalNnz;

    this.colIndices = new Int32Array(totalNnz);
    this.values = new Float64Array(totalNnz);
    this.diagInv = new Float64Array(numDofs);

    // 3. Populate sorted colIndices for all 3 DOFs per node
    const neighborBuf = new Int32Array(numNodes);
    currentTag++;
    for (let n = 0; n < numNodes; n++) {
      currentTag++;
      visited[n] = currentTag;
      neighborBuf[0] = n;
      let count = 1;

      const eStart = nodeElemOffsets[n]!;
      const eEnd = nodeElemOffsets[n + 1]!;
      for (let ep = eStart; ep < eEnd; ep++) {
        const e = nodeElemIndices[ep]!;
        const base = e * npe;
        for (let i = 0; i < npe; i++) {
          const neighbor = elements[base + i]!;
          if (visited[neighbor] !== currentTag) {
            visited[neighbor] = currentTag;
            neighborBuf[count++] = neighbor;
          }
        }
      }

      neighborBuf.subarray(0, count).sort();

      const baseRow = n * 3;
      const startPtr0 = this.rowOffsets[baseRow]!;
      const startPtr1 = this.rowOffsets[baseRow + 1]!;
      const startPtr2 = this.rowOffsets[baseRow + 2]!;

      for (let k = 0; k < count; k++) {
        const c0 = neighborBuf[k]! * 3;
        const c1 = c0 + 1;
        const c2 = c0 + 2;
        const idx = k * 3;

        this.colIndices[startPtr0 + idx] = c0;
        this.colIndices[startPtr0 + idx + 1] = c1;
        this.colIndices[startPtr0 + idx + 2] = c2;

        this.colIndices[startPtr1 + idx] = c0;
        this.colIndices[startPtr1 + idx + 1] = c1;
        this.colIndices[startPtr1 + idx + 2] = c2;

        this.colIndices[startPtr2 + idx] = c0;
        this.colIndices[startPtr2 + idx + 1] = c1;
        this.colIndices[startPtr2 + idx + 2] = c2;
      }
    }

    // 4. Precompute static element DOF to CSR column index pointers
    const edof = npe * 3;
    this.elementCsrMap = new Int32Array(numElements * edof * edof);
    const findColIndex = (row: number, col: number): number => {
      const start = this.rowOffsets[row]!;
      const end = this.rowOffsets[row + 1]!;
      for (let p = start; p < end; p++) {
        if (this.colIndices[p] === col) return p;
      }
      return -1;
    };

    for (let e = 0; e < numElements; e++) {
      const eBase = e * npe;
      const mapBase = e * edof * edof;
      for (let i = 0; i < npe; i++) {
        const ni = elements[eBase + i]!;
        for (let di = 0; di < 3; di++) {
          const row = ni * 3 + di;
          const locRow = i * 3 + di;
          for (let j = 0; j < npe; j++) {
            const nj = elements[eBase + j]!;
            for (let dj = 0; dj < 3; dj++) {
              const col = nj * 3 + dj;
              const locCol = j * 3 + dj;
              this.elementCsrMap[mapBase + locRow * edof + locCol] = findColIndex(row, col);
            }
          }
        }
      }
    }

    this.diagCsrIndices = new Int32Array(this.numDofs);
    for (let i = 0; i < this.numDofs; i++) {
      this.diagCsrIndices[i] = findColIndex(i, i);
    }
  }

  /**
   * Computes the 3x3 rotation matrix R_e via polar decomposition of element deformation.
   */
  private computeElementRotation(e: number, u: Float64Array): Float64Array {
    const nodeCoords = this.nodeCoords64;
    const { elements } = this.mesh;
    const npe = this.nodesPerElement;

    const n0 = elements[e * npe + 0]!;
    const n1 = elements[e * npe + 1]!;
    const n2 = elements[e * npe + 2]!;
    const n3 = elements[e * npe + 3]!;

    // Undeformed edges
    const X0 = [nodeCoords[n0 * 3]!, nodeCoords[n0 * 3 + 1]!, nodeCoords[n0 * 3 + 2]!];
    const E0 = [
      nodeCoords[n1 * 3]! - X0[0]!,
      nodeCoords[n2 * 3]! - X0[0]!,
      nodeCoords[n3 * 3]! - X0[0]!,
      nodeCoords[n1 * 3 + 1]! - X0[1]!,
      nodeCoords[n2 * 3 + 1]! - X0[1]!,
      nodeCoords[n3 * 3 + 1]! - X0[1]!,
      nodeCoords[n1 * 3 + 2]! - X0[2]!,
      nodeCoords[n2 * 3 + 2]! - X0[2]!,
      nodeCoords[n3 * 3 + 2]! - X0[2]!,
    ];

    // Deformed edges
    const x0 = [X0[0]! + u[n0 * 3]!, X0[1]! + u[n0 * 3 + 1]!, X0[2]! + u[n0 * 3 + 2]!];
    const e0 = [
      nodeCoords[n1 * 3]! + u[n1 * 3]! - x0[0]!,
      nodeCoords[n2 * 3]! + u[n2 * 3]! - x0[0]!,
      nodeCoords[n3 * 3]! + u[n3 * 3]! - x0[0]!,

      nodeCoords[n1 * 3 + 1]! + u[n1 * 3 + 1]! - x0[1]!,
      nodeCoords[n2 * 3 + 1]! + u[n2 * 3 + 1]! - x0[1]!,
      nodeCoords[n3 * 3 + 1]! + u[n3 * 3 + 1]! - x0[1]!,

      nodeCoords[n1 * 3 + 2]! + u[n1 * 3 + 2]! - x0[2]!,
      nodeCoords[n2 * 3 + 2]! + u[n2 * 3 + 2]! - x0[2]!,
      nodeCoords[n3 * 3 + 2]! + u[n3 * 3 + 2]! - x0[2]!,
    ];

    // Inverse of E0
    const invE0 = this.scratchInvE0;
    const detE0 =
      E0[0]! * (E0[4]! * E0[8]! - E0[5]! * E0[7]!) -
      E0[1]! * (E0[3]! * E0[8]! - E0[5]! * E0[6]!) +
      E0[2]! * (E0[3]! * E0[7]! - E0[4]! * E0[6]!);

    if (!Number.isFinite(detE0) || detE0 <= 1e-18) {
      throw new InvertedElementError(
        `Inverted or degenerate undeformed element ${e} in corotational rotation (detE0 = ${detE0}).`,
        detE0,
      );
    }

    const invDet = 1.0 / detE0;
    invE0[0] = (E0[4]! * E0[8]! - E0[5]! * E0[7]!) * invDet;
    invE0[1] = (E0[2]! * E0[7]! - E0[1]! * E0[8]!) * invDet;
    invE0[2] = (E0[1]! * E0[5]! - E0[2]! * E0[4]!) * invDet;
    invE0[3] = (E0[5]! * E0[6]! - E0[3]! * E0[8]!) * invDet;
    invE0[4] = (E0[0]! * E0[8]! - E0[2]! * E0[6]!) * invDet;
    invE0[5] = (E0[2]! * E0[3]! - E0[0]! * E0[5]!) * invDet;
    invE0[6] = (E0[3]! * E0[7]! - E0[4]! * E0[6]!) * invDet;
    invE0[7] = (E0[1]! * E0[6]! - E0[0]! * E0[7]!) * invDet;
    invE0[8] = (E0[0]! * E0[4]! - E0[1]! * E0[3]!) * invDet;

    // Deformation gradient F = e0 * inv(E0)
    const F = this.scratchF;
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        let sum = 0.0;
        for (let k = 0; k < 3; k++) {
          sum += e0[r * 3 + k]! * invE0[k * 3 + c]!;
        }
        F[r * 3 + c] = sum;
      }
    }

    const detF =
      F[0]! * (F[4]! * F[8]! - F[5]! * F[7]!) -
      F[1]! * (F[3]! * F[8]! - F[5]! * F[6]!) +
      F[2]! * (F[3]! * F[7]! - F[4]! * F[6]!);
    if (!Number.isFinite(detF) || detF <= 0.0) {
      throw new InvertedElementError(
        `Element ${e} inverted under deformation in corotational solve (det(F) = ${detF}).`,
        detF,
      );
    }

    // Polar decomposition via convergence-checked Frobenius-scaled Higham iterations
    const R = this.scratchR;
    const RPrev = this.scratchRPrev;
    const invR_T = this.scratchInvR_T;
    R.set(F);
    let converged = false;
    for (let iter = 0; iter < 20; iter++) {
      const detR =
        R[0]! * (R[4]! * R[8]! - R[5]! * R[7]!) -
        R[1]! * (R[3]! * R[8]! - R[5]! * R[6]!) +
        R[2]! * (R[3]! * R[7]! - R[4]! * R[6]!);

      if (!Number.isFinite(detR) || detR <= 0.0) {
        throw new InvertedElementError(
          `Polar decomposition encountered non-positive det(R) = ${detR} on element ${e}.`,
          detR,
        );
      }
      const iDet = 1.0 / detR;

      invR_T[0] = (R[4]! * R[8]! - R[5]! * R[7]!) * iDet;
      invR_T[1] = (R[5]! * R[6]! - R[3]! * R[8]!) * iDet;
      invR_T[2] = (R[3]! * R[7]! - R[4]! * R[6]!) * iDet;
      invR_T[3] = (R[2]! * R[7]! - R[1]! * R[8]!) * iDet;
      invR_T[4] = (R[0]! * R[8]! - R[2]! * R[6]!) * iDet;
      invR_T[5] = (R[1]! * R[6]! - R[0]! * R[7]!) * iDet;
      invR_T[6] = (R[1]! * R[5]! - R[2]! * R[4]!) * iDet;
      invR_T[7] = (R[2]! * R[3]! - R[0]! * R[5]!) * iDet;
      invR_T[8] = (R[0]! * R[4]! - R[1]! * R[3]!) * iDet;

      let normRSq = 0.0;
      let normInvSq = 0.0;
      for (let i = 0; i < 9; i++) {
        normRSq += R[i]! * R[i]!;
        normInvSq += invR_T[i]! * invR_T[i]!;
      }
      const gamma = normRSq > 0 && normInvSq > 0 ? Math.pow(normInvSq / normRSq, 0.25) : 1.0;
      const invGamma = 1.0 / gamma;

      RPrev.set(R);
      let diffSq = 0.0;
      let normNextSq = 0.0;
      for (let i = 0; i < 9; i++) {
        const nextVal = 0.5 * (gamma * RPrev[i]! + invGamma * invR_T[i]!);
        R[i] = nextVal;
        const d = nextVal - RPrev[i]!;
        diffSq += d * d;
        normNextSq += nextVal * nextVal;
      }

      if (Math.sqrt(diffSq) <= 1e-10 * Math.max(1.0, Math.sqrt(normNextSq))) {
        converged = true;
        break;
      }
    }

    if (!converged) {
      throw new Error(`Polar decomposition failed to converge within 20 Higham iterations on element ${e}.`);
    }

    return R;
  }

  /**
   * Computes the rotated element stiffness matrix K_rot = T_e * Ke * T_e^T into this.scratchKeRot.
   */
  private computeRotatedElementStiffness(e: number, u: Float64Array): { KeRot: Float64Array; R: Float64Array } {
    const KeBase = this.elementKe[e]!;
    const npe = this.nodesPerElement;
    const edof = npe * 3;
    const R = this.computeElementRotation(e, u);
    const Ke = this.scratchKeRot;
    const M = this.scratchM;
    const RM = this.scratchRM;

    for (let i = 0; i < npe; i++) {
      for (let j = 0; j < npe; j++) {
        // Extract 3x3 block M = Ke[i, j]
        for (let r = 0; r < 3; r++) {
          for (let c = 0; c < 3; c++) {
            M[r * 3 + c] = KeBase[(i * 3 + r) * edof + (j * 3 + c)]!;
          }
        }
        // Compute R * M * R^T
        for (let r = 0; r < 3; r++) {
          for (let c = 0; c < 3; c++) {
            let sum = 0.0;
            for (let k = 0; k < 3; k++) sum += R[r * 3 + k]! * M[k * 3 + c]!;
            RM[r * 3 + c] = sum;
          }
        }
        for (let r = 0; r < 3; r++) {
          for (let c = 0; c < 3; c++) {
            let sum = 0.0;
            for (let k = 0; k < 3; k++) sum += RM[r * 3 + k]! * R[c * 3 + k]!;
            Ke[(i * 3 + r) * edof + (j * 3 + c)] = sum;
          }
        }
      }
    }
    return this.scratchRotResult;
  }

  /**
   * Accumulates the corotational geometric load correction -T_e * Ke * (R_e^T - I) * (X_e - X_c) into rhs.
   */
  private accumulateCorotationalGeometricLoad(u: Float64Array, rhs: Float64Array, fixedDofs: Set<number>): void {
    const nodeCoords = this.nodeCoords64;
    const { elements, numElements } = this.mesh;
    const npe = this.nodesPerElement;
    const edof = npe * 3;
    const ge = this.scratchGe;
    const fLocal = this.scratchFLocal;

    for (let e = 0; e < numElements; e++) {
      const R = this.computeElementRotation(e, u);
      const KeBase = this.elementKe[e]!;
      const eBase = e * npe;

      let Xcx = 0.0,
        Xcy = 0.0,
        Xcz = 0.0;
      for (let i = 0; i < npe; i++) {
        const ni = elements[eBase + i]!;
        Xcx += nodeCoords[ni * 3 + 0]!;
        Xcy += nodeCoords[ni * 3 + 1]!;
        Xcz += nodeCoords[ni * 3 + 2]!;
      }
      Xcx /= npe;
      Xcy /= npe;
      Xcz /= npe;

      // g_{e,i} = (R^T - I) * (X_i - X_c)
      for (let i = 0; i < npe; i++) {
        const ni = elements[eBase + i]!;
        const dXx = nodeCoords[ni * 3 + 0]! - Xcx;
        const dXy = nodeCoords[ni * 3 + 1]! - Xcy;
        const dXz = nodeCoords[ni * 3 + 2]! - Xcz;

        ge[i * 3 + 0] = (R[0]! - 1.0) * dXx + R[3]! * dXy + R[6]! * dXz;
        ge[i * 3 + 1] = R[1]! * dXx + (R[4]! - 1.0) * dXy + R[7]! * dXz;
        ge[i * 3 + 2] = R[2]! * dXx + R[5]! * dXy + (R[8]! - 1.0) * dXz;
      }

      // fLocal = KeBase * ge
      for (let r = 0; r < edof; r++) {
        let sum = 0.0;
        const rOff = r * edof;
        for (let c = 0; c < edof; c++) {
          sum += KeBase[rOff + c]! * ge[c]!;
        }
        fLocal[r] = sum;
      }

      // Rotate to global and subtract from rhs: rhs -= T_e * fLocal
      for (let i = 0; i < npe; i++) {
        const ni = elements[eBase + i]!;
        const flx = fLocal[i * 3 + 0]!;
        const fly = fLocal[i * 3 + 1]!;
        const flz = fLocal[i * 3 + 2]!;

        const fgx = R[0]! * flx + R[1]! * fly + R[2]! * flz;
        const fgy = R[3]! * flx + R[4]! * fly + R[5]! * flz;
        const fgz = R[6]! * flx + R[7]! * fly + R[8]! * flz;

        const r0 = ni * 3 + 0;
        const r1 = ni * 3 + 1;
        const r2 = ni * 3 + 2;
        if (!fixedDofs.has(r0)) rhs[r0] = rhs[r0]! - fgx;
        if (!fixedDofs.has(r1)) rhs[r1] = rhs[r1]! - fgy;
        if (!fixedDofs.has(r2)) rhs[r2] = rhs[r2]! - fgz;
      }
    }
  }

  /**
   * Computes global corotational internal force vector f_int(u) = sum_e T_e * Ke * u_local(u)
   * into `fIntOut`.
   */
  private computeCorotationalInternalForce(u: Float64Array, fIntOut: Float64Array): void {
    const nodeCoords = this.nodeCoords64;
    const { elements, numElements } = this.mesh;
    const npe = this.nodesPerElement;
    const edof = npe * 3;
    const uLocal = this.scratchGe;
    const fLocal = this.scratchFLocal;

    fIntOut.fill(0);

    for (let e = 0; e < numElements; e++) {
      const R = this.computeElementRotation(e, u);
      const KeBase = this.elementKe[e]!;
      const eBase = e * npe;

      let Xcx = 0.0,
        Xcy = 0.0,
        Xcz = 0.0;
      let xcx = 0.0,
        xcy = 0.0,
        xcz = 0.0;
      for (let i = 0; i < npe; i++) {
        const ni = elements[eBase + i]!;
        const Xx = nodeCoords[ni * 3 + 0]!;
        const Xy = nodeCoords[ni * 3 + 1]!;
        const Xz = nodeCoords[ni * 3 + 2]!;
        Xcx += Xx;
        Xcy += Xy;
        Xcz += Xz;
        xcx += Xx + u[ni * 3 + 0]!;
        xcy += Xy + u[ni * 3 + 1]!;
        xcz += Xz + u[ni * 3 + 2]!;
      }
      Xcx /= npe;
      Xcy /= npe;
      Xcz /= npe;
      xcx /= npe;
      xcy /= npe;
      xcz /= npe;

      for (let i = 0; i < npe; i++) {
        const ni = elements[eBase + i]!;
        const Xx = nodeCoords[ni * 3 + 0]!;
        const Xy = nodeCoords[ni * 3 + 1]!;
        const Xz = nodeCoords[ni * 3 + 2]!;
        const dx = Xx + u[ni * 3 + 0]! - xcx;
        const dy = Xy + u[ni * 3 + 1]! - xcy;
        const dz = Xz + u[ni * 3 + 2]! - xcz;

        uLocal[i * 3 + 0] = R[0]! * dx + R[3]! * dy + R[6]! * dz - (Xx - Xcx);
        uLocal[i * 3 + 1] = R[1]! * dx + R[4]! * dy + R[7]! * dz - (Xy - Xcy);
        uLocal[i * 3 + 2] = R[2]! * dx + R[5]! * dy + R[8]! * dz - (Xz - Xcz);
      }

      for (let r = 0; r < edof; r++) {
        let sum = 0.0;
        const rOff = r * edof;
        for (let c = 0; c < edof; c++) {
          sum += KeBase[rOff + c]! * uLocal[c]!;
        }
        fLocal[r] = sum;
      }

      for (let i = 0; i < npe; i++) {
        const ni = elements[eBase + i]!;
        const flx = fLocal[i * 3 + 0]!;
        const fly = fLocal[i * 3 + 1]!;
        const flz = fLocal[i * 3 + 2]!;
        const r0 = ni * 3 + 0;
        fIntOut[r0] = fIntOut[r0]! + R[0]! * flx + R[1]! * fly + R[2]! * flz;
        fIntOut[r0 + 1] = fIntOut[r0 + 1]! + R[3]! * flx + R[4]! * fly + R[5]! * flz;
        fIntOut[r0 + 2] = fIntOut[r0 + 2]! + R[6]! * flx + R[7]! * fly + R[8]! * flz;
      }
    }
  }

  private validateDiagonalsAndComputeInv(): void {
    for (let i = 0; i < this.numDofs; i++) {
      const p = this.diagCsrIndices[i]!;
      const diag = p !== -1 ? this.values[p]! : 0.0;
      if (!Number.isFinite(diag) || diag <= 1e-18) {
        throw new Error(
          `Singular or non-positive stiffness diagonal at DOF ${i} (node ${Math.floor(i / 3)}, axis ${i % 3}): diag = ${diag}.`,
        );
      }
      this.diagInv[i] = 1.0 / diag;
    }
  }

  /**
   * Assembles the global stiffness values and enforces Dirichlet boundary constraints.
   * If dynFactors is provided, assembles the dynamic effective matrix KeEff = kFactor * Ke + mFactor * Me.
   */
  private assembleGlobalStiffness(
    fixedDofs: Set<number>,
    corotational: boolean = false,
    dynFactors?: { kFactor: number; mFactor: number },
    prescribedDisplacements?: Map<number, number>,
    prescribedCorr?: Float64Array,
    elementMatrices?: Float64Array[],
  ): void {
    const { elements, numElements } = this.mesh;
    const npe = this.nodesPerElement;
    const edof = npe * 3;
    const kFactor = dynFactors ? dynFactors.kFactor : 1.0;
    const mFactor = dynFactors ? dynFactors.mFactor : 0.0;
    const keSource = elementMatrices ?? this.elementKe;

    const bufs = this.ensureWasmBuffers();
    if (bufs && typeof bufs.wasm.fea_assemble_csr_values === "function") {
      const memBuf = bufs.wasm.memory.buffer;
      if (corotational || kFactor !== 1.0 || mFactor !== 0.0 || elementMatrices !== undefined) {
        this.flatKeDirty = true;
        for (let e = 0; e < numElements; e++) {
          let Ke = keSource[e]!;
          if (corotational) {
            Ke = this.computeRotatedElementStiffness(e, this.lastDisplacements).KeRot;
          }
          const base = e * edof * edof;
          if (kFactor !== 1.0 || mFactor !== 0.0) {
            const Me = this.elementMe[e]!;
            for (let i = 0; i < edof * edof; i++) {
              this.flatKe[base + i] = kFactor * Ke[i]! + mFactor * Me[i]!;
            }
          } else {
            this.flatKe.set(Ke, base);
          }
        }
      } else if (this.flatKeDirty) {
        for (let e = 0; e < numElements; e++) {
          this.flatKe.set(this.elementKe[e]!, e * edof * edof);
        }
        this.flatKeDirty = false;
      }

      new Float64Array(memBuf, bufs.keAllPtr, this.flatKe.length).set(this.flatKe);

      this.fixedMask.fill(0);
      for (const dof of fixedDofs) {
        this.fixedMask[dof] = 1;
      }
      new Uint8Array(memBuf, bufs.fixedMaskPtr, this.numDofs).set(this.fixedMask);

      let hasPrescribed = 0;
      if (prescribedDisplacements && prescribedDisplacements.size > 0) {
        hasPrescribed = 1;
        this.prescribedDisp.fill(0);
        for (const [dof, val] of prescribedDisplacements) {
          this.prescribedDisp[dof] = val;
        }
        new Float64Array(memBuf, bufs.prescribedDispPtr, this.numDofs).set(this.prescribedDisp);
      }

      bufs.wasm.fea_assemble_csr_values(
        numElements,
        npe,
        this.numDofs,
        this.values.length,
        bufs.elementsPtr,
        bufs.elementCsrMapPtr,
        bufs.keAllPtr,
        bufs.fixedMaskPtr,
        bufs.prescribedDispPtr,
        hasPrescribed,
        bufs.prescribedCorrPtr,
        bufs.diagIndicesPtr,
        bufs.valuesPtr,
        bufs.diagInvPtr,
      );

      if (hasPrescribed && prescribedCorr) {
        prescribedCorr.set(new Float64Array(memBuf, bufs.prescribedCorrPtr, this.numDofs));
      } else if (prescribedCorr) {
        prescribedCorr.fill(0);
      }

      this.values.set(new Float64Array(memBuf, bufs.valuesPtr, this.values.length));
      this.validateDiagonalsAndComputeInv();
      return;
    }

    this.values.fill(0);
    if (prescribedCorr) prescribedCorr.fill(0);

    for (let e = 0; e < numElements; e++) {
      const KeBase = keSource[e]!;
      let Ke = KeBase;

      if (corotational) {
        Ke = this.computeRotatedElementStiffness(e, this.lastDisplacements).KeRot;
      }

      let KeEff = Ke;
      if (kFactor !== 1.0 || mFactor !== 0.0) {
        const Me = this.elementMe[e]!;
        KeEff = this.scratchKeEff;
        for (let i = 0; i < edof * edof; i++) {
          KeEff[i] = kFactor * Ke[i]! + mFactor * Me[i]!;
        }
      }

      const eBase = e * npe;
      const mapBase = e * edof * edof;
      for (let i = 0; i < npe; i++) {
        const ni = elements[eBase + i]!;
        for (let di = 0; di < 3; di++) {
          const row = ni * 3 + di;
          const isRowFixed = fixedDofs.has(row);
          const locRow = i * 3 + di;

          for (let j = 0; j < npe; j++) {
            const nj = elements[eBase + j]!;
            for (let dj = 0; dj < 3; dj++) {
              const col = nj * 3 + dj;
              const isColFixed = fixedDofs.has(col);
              const locCol = j * 3 + dj;

              const keVal = KeEff[locRow * edof + locCol]!;
              const p = this.elementCsrMap[mapBase + locRow * edof + locCol]!;

              if (p !== -1) {
                if (isRowFixed || isColFixed) {
                  if (row === col) {
                    this.values[p] = 1.0;
                  } else if (!isRowFixed && isColFixed && prescribedDisplacements && prescribedCorr) {
                    const uBar = prescribedDisplacements.get(col);
                    if (uBar !== undefined && uBar !== 0.0) {
                      prescribedCorr[row] = prescribedCorr[row]! - keVal * uBar;
                    }
                  }
                } else {
                  this.values[p] = this.values[p]! + keVal;
                }
              }
            }
          }
        }
      }
    }

    // Ensure fixed DOFs have exactly 1.0 on diagonal
    for (const dof of fixedDofs) {
      const p = this.diagCsrIndices[dof]!;
      if (p !== -1) {
        this.values[p] = 1.0;
      }
    }

    this.validateDiagonalsAndComputeInv();
  }

  /**
   * Computes consistent initial acceleration a_0 = M^{-1} (F_0 - C v_0 - K u_0)
   * on free DOFs before the first Newmark-beta time step.
   */
  private computeConsistentInitialAcceleration(
    fixedDofs: Set<number>,
    baseRhs: Float64Array,
    corotational: boolean,
    alphaM: number,
    betaK: number,
    tol: number,
    maxIters: number,
    preconditioner: "jacobi" | "amg",
    allowUnconverged: boolean,
    prescribed?: Map<number, number>,
  ): void {
    const { elements, numElements } = this.mesh;
    const npe = this.nodesPerElement;
    const edof = npe * 3;

    const u0 = new Float64Array(this.lastDisplacements);
    if (prescribed) {
      for (const [dof, val] of prescribed) {
        u0[dof] = val;
      }
    }

    const rhsA0 = new Float64Array(baseRhs);
    for (const dof of fixedDofs) {
      rhsA0[dof] = 0.0;
    }

    for (let e = 0; e < numElements; e++) {
      const Me = this.elementMe[e]!;
      const Ke = corotational ? this.computeRotatedElementStiffness(e, u0).KeRot : this.elementKe[e]!;
      const eBase = e * npe;
      for (let i = 0; i < npe; i++) {
        const ni = elements[eBase + i]!;
        for (let di = 0; di < 3; di++) {
          const row = ni * 3 + di;
          if (fixedDofs.has(row)) continue;
          let sum = 0.0;
          for (let j = 0; j < npe; j++) {
            const nj = elements[eBase + j]!;
            for (let dj = 0; dj < 3; dj++) {
              const col = nj * 3 + dj;
              const idx = (i * 3 + di) * edof + (j * 3 + dj);
              const uVal = u0[col]!;
              const vVal = this.currentVelocities[col]!;
              sum += Ke[idx]! * (uVal + betaK * vVal) + alphaM * Me[idx]! * vVal;
            }
          }
          rhsA0[row] = rhsA0[row]! - sum;
        }
      }
    }

    if (dotFloat64(rhsA0, rhsA0) <= 0.0) {
      this.currentAccelerations.fill(0);
      return;
    }

    this.assembleGlobalStiffness(fixedDofs, false, { kFactor: 0.0, mFactor: 1.0 });
    this.currentAccelerations.fill(0);
    const res = this.solvePcg(
      rhsA0,
      this.currentAccelerations,
      Math.min(tol, 1e-10),
      Math.max(maxIters, 2000),
      undefined,
      preconditioner,
    );
    if (!res.converged && !allowUnconverged) {
      throw new Error(
        `Consistent initial acceleration solve (M * a_0 = F_0 - C*v_0 - K*u_0) failed: ` +
          `${res.failureReason ?? "did not converge"} (relResidual = ${res.relativeResidual.toExponential(3)}).`,
      );
    }
  }

  /**
   * Computes unconstrained internal force K_unconstrained * u directly from element stiffness matrices.
   */
  private computeLinearInternalForce(u: Float64Array, fIntOut: Float64Array): void {
    const { elements, numElements } = this.mesh;
    const npe = this.nodesPerElement;
    const edof = npe * 3;
    const ue = this.scratchGe;
    fIntOut.fill(0);

    for (let e = 0; e < numElements; e++) {
      const Ke = this.elementKe[e]!;
      const eBase = e * npe;
      for (let i = 0; i < npe; i++) {
        const ni = elements[eBase + i]!;
        ue[i * 3 + 0] = u[ni * 3 + 0]!;
        ue[i * 3 + 1] = u[ni * 3 + 1]!;
        ue[i * 3 + 2] = u[ni * 3 + 2]!;
      }
      for (let i = 0; i < npe; i++) {
        const ni = elements[eBase + i]!;
        const baseDof = ni * 3;
        for (let di = 0; di < 3; di++) {
          const rOff = (i * 3 + di) * edof;
          let sum = 0.0;
          for (let c = 0; c < edof; c++) {
            sum += Ke[rOff + c]! * ue[c]!;
          }
          const dof = baseDof + di;
          fIntOut[dof] = fIntOut[dof]! + sum;
        }
      }
    }
  }

  /**
   * Evaluates J2 elastoplastic radial return-mapping across all Gauss points for trial displacement u,
   * assembling internal force vector fIntOut and consistent elastoplastic element tangent matrices.
   */
  private evaluatePlasticityState(u: Float64Array, fIntOut: Float64Array, updateTangents: boolean): void {
    const plasticity = this.material.plasticity!;
    const { E, nu } = this.material;
    const { elements, numElements } = this.mesh;
    const npe = this.nodesPerElement;
    const edof = npe * 3;
    const numGp = this.isQuadratic ? 4 : 1;

    const ue = this.scratchGe;
    const eps = new Float64Array(6);
    const trialStress = new Float64Array(6);
    const CB = new Float64Array(6 * edof);

    fIntOut.fill(0);

    for (let e = 0; e < numElements; e++) {
      const eBase = e * npe;
      for (let i = 0; i < npe; i++) {
        const ni = elements[eBase + i]!;
        ue[i * 3 + 0] = u[ni * 3 + 0]!;
        ue[i * 3 + 1] = u[ni * 3 + 1]!;
        ue[i * 3 + 2] = u[ni * 3 + 2]!;
      }

      const KeT = updateTangents ? this.tangentKe![e]! : undefined;
      if (KeT) KeT.fill(0);

      let avgS0 = 0,
        avgS1 = 0,
        avgS2 = 0,
        avgS3 = 0,
        avgS4 = 0,
        avgS5 = 0;

      for (let g = 0; g < numGp; g++) {
        const gpIdx = e * numGp + g;
        const B = this.isQuadratic ? (this.elementB[e] as Float64Array[])[g]! : (this.elementB[e] as Float64Array);
        const dV = this.gpVolume![gpIdx]!;

        // Total strain eps = B * ue
        for (let r = 0; r < 6; r++) {
          let sum = 0.0;
          const rOff = r * edof;
          for (let c = 0; c < edof; c++) {
            sum += B[rOff + c]! * ue[c]!;
          }
          eps[r] = sum - this.gpPlasticStrain6![gpIdx * 6 + r]!;
        }

        // Elastic trial stress D * (eps - eps_p^n)
        for (let r = 0; r < 6; r++) {
          let sum = 0.0;
          const dOff = r * 6;
          for (let c = 0; c < 6; c++) {
            sum += this.D[dOff + c]! * eps[c]!;
          }
          trialStress[r] = sum;
        }

        const ret = returnMapJ2Plasticity(
          trialStress,
          this.gpEqPlasticStrain![gpIdx]!,
          E,
          nu,
          plasticity.yieldStress,
          plasticity.hardeningModulus,
        );

        this.trialEqPlasticStrain![gpIdx] = ret.eqPlasticStrain;
        this.trialStress6!.set(ret.stress, gpIdx * 6);
        this.trialDeltaPlasticStrain6!.set(ret.plasticStrainIncrement6, gpIdx * 6);

        avgS0 += ret.stress[0]! / numGp;
        avgS1 += ret.stress[1]! / numGp;
        avgS2 += ret.stress[2]! / numGp;
        avgS3 += ret.stress[3]! / numGp;
        avgS4 += ret.stress[4]! / numGp;
        avgS5 += ret.stress[5]! / numGp;

        // Scatter internal force dV * B^T * stress
        for (let i = 0; i < npe; i++) {
          const ni = elements[eBase + i]!;
          for (let di = 0; di < 3; di++) {
            const col = i * 3 + di;
            let fSum = 0.0;
            for (let r = 0; r < 6; r++) {
              fSum += B[r * edof + col]! * ret.stress[r]!;
            }
            const dof = ni * 3 + di;
            fIntOut[dof] = fIntOut[dof]! + dV * fSum;
          }
        }

        // Accumulate consistent element tangent KeT += dV * B^T * Cep * B
        if (KeT) {
          const Cep = ret.consistentTangent;
          for (let r = 0; r < 6; r++) {
            const cOff = r * 6;
            for (let c = 0; c < edof; c++) {
              let sum = 0.0;
              for (let k = 0; k < 6; k++) {
                sum += Cep[cOff + k]! * B[k * edof + c]!;
              }
              CB[r * edof + c] = sum;
            }
          }
          for (let r = 0; r < edof; r++) {
            for (let c = 0; c < edof; c++) {
              let sum = 0.0;
              for (let k = 0; k < 6; k++) {
                sum += B[k * edof + r]! * CB[k * edof + c]!;
              }
              KeT[r * edof + c] = KeT[r * edof + c]! + dV * sum;
            }
          }
        }
      }

      const sBase = e * 6;
      this.lastElementPlasticStress6![sBase + 0] = avgS0;
      this.lastElementPlasticStress6![sBase + 1] = avgS1;
      this.lastElementPlasticStress6![sBase + 2] = avgS2;
      this.lastElementPlasticStress6![sBase + 3] = avgS3;
      this.lastElementPlasticStress6![sBase + 4] = avgS4;
      this.lastElementPlasticStress6![sBase + 5] = avgS5;

      const d1 = avgS0 - avgS1;
      const d2 = avgS1 - avgS2;
      const d3 = avgS2 - avgS0;
      this.lastElementPlasticVonMises![e] = Math.sqrt(
        0.5 * (d1 * d1 + d2 * d2 + d3 * d3) + 3.0 * (avgS3 * avgS3 + avgS4 * avgS4 + avgS5 * avgS5),
      );
    }
  }

  /**
   * Solves the static equilibrium Ku = f or dynamic equations of motion Mu'' + Cu' + Ku = f
   * using Preconditioned Conjugate Gradient (PCG) with optional Newmark-beta implicit time integration.
   */
  public solve(
    bcs: FeaBoundaryConditions,
    tol: number = 1e-6,
    maxIters: number = 5000,
    onIteration?: (iter: number, relResidual: number) => void,
  ): FeaStepResult {
    return this.step(bcs, tol, maxIters, onIteration);
  }

  public step(
    bcs: FeaBoundaryConditions,
    tol: number = 1e-6,
    maxIters: number = 5000,
    onIteration?: (iter: number, relResidual: number) => void,
  ): FeaStepResult {
    if (bcs.resetDynamics) {
      this.lastDisplacements.fill(0);
      this.currentVelocities.fill(0);
      this.currentAccelerations.fill(0);
      this.hasSteppedTransient = false;
      if (this.material.plasticity) {
        this.gpEqPlasticStrain?.fill(0);
        this.gpPlasticStrain6?.fill(0);
        this.gpStress6?.fill(0);
        this.hasPlasticSolveResult = false;
        if (this.tangentKe) {
          for (let e = 0; e < this.mesh.numElements; e++) {
            this.tangentKe[e]!.set(this.elementKe[e]!);
          }
        }
      }
    }

    // 1. Identify all constrained DOFs (from fixedNodes, fixedDofs, and prescribedDisplacements)
    const fixedDofs = new Set<number>();
    for (const n of bcs.fixedNodes) {
      fixedDofs.add(n * 3 + 0);
      fixedDofs.add(n * 3 + 1);
      fixedDofs.add(n * 3 + 2);
    }
    if (bcs.fixedDofs) {
      for (const dof of bcs.fixedDofs) {
        fixedDofs.add(dof);
      }
    }
    const prescribed = bcs.prescribedDisplacements;
    if (prescribed) {
      for (const dof of prescribed.keys()) {
        fixedDofs.add(dof);
      }
    }

    // 2. Determine solver mode (static vs. transient Newmark-beta)
    const corotational = bcs.corotational ?? false;
    const isTransient = (bcs.transient ?? false) && bcs.dt !== undefined && bcs.dt > 0;
    const dt = bcs.dt ?? 0.005;
    const alphaM = this.material.alphaM ?? 0.0;
    const betaK = this.material.betaK ?? 0.0;
    const allowUnconverged = bcs.allowUnconverged ?? false;
    const preconditioner = bcs.preconditioner ?? "jacobi";
    const prescribedCorr = new Float64Array(this.numDofs);

    if (!isTransient && !bcs.allowUnconstrained) {
      this.verifyRigidBodyConstraints(fixedDofs);
    }

    // Assemble external load vector F_0 on free DOFs and full F_ext across all DOFs
    const baseRhs = new Float64Array(this.numDofs);
    const fExtFull = new Float64Array(this.numDofs);
    for (const [node, force] of bcs.nodalLoads) {
      for (let d = 0; d < 3; d++) {
        const dof = node * 3 + d;
        if (dof >= 0 && dof < this.numDofs) {
          fExtFull[dof] = fExtFull[dof]! + force[d]!;
          if (!fixedDofs.has(dof)) {
            baseRhs[dof] = baseRhs[dof]! + force[d]!;
          }
        }
      }
    }

    let a0 = 0,
      a1 = 0,
      a2 = 0,
      a3 = 0,
      a4 = 0,
      a5 = 0,
      a6 = 0,
      a7 = 0;
    if (isTransient) {
      const beta = 0.25;
      const gamma = 0.5;
      a0 = 1.0 / (beta * dt * dt);
      a1 = gamma / (beta * dt);
      a2 = 1.0 / (beta * dt);
      a3 = 1.0 / (2.0 * beta) - 1.0;
      a4 = gamma / beta - 1.0;
      a5 = (dt / 2.0) * (gamma / beta - 2.0);
      a6 = dt * (1.0 - gamma);
      a7 = gamma * dt;

      if (!this.hasSteppedTransient) {
        this.computeConsistentInitialAcceleration(
          fixedDofs,
          baseRhs,
          corotational,
          alphaM,
          betaK,
          tol,
          maxIters,
          preconditioner,
          allowUnconverged,
          prescribed,
        );
      }

      this.assembleGlobalStiffness(
        fixedDofs,
        corotational,
        {
          kFactor: 1.0 + a1 * betaK,
          mFactor: a0 + a1 * alphaM,
        },
        prescribed,
        prescribedCorr,
      );
    } else {
      this.assembleGlobalStiffness(
        fixedDofs,
        corotational,
        undefined,
        prescribed,
        prescribedCorr,
        this.material.plasticity ? this.tangentKe : undefined,
      );
    }

    // 3. Assemble RHS load vector f
    const rhs = new Float64Array(baseRhs);
    for (let i = 0; i < this.numDofs; i++) {
      rhs[i] = rhs[i]! + prescribedCorr[i]!;
    }

    if (isTransient) {
      const wM = new Float64Array(this.numDofs);
      const wK = new Float64Array(this.numDofs);
      for (let i = 0; i < this.numDofs; i++) {
        if (!fixedDofs.has(i)) {
          const un = this.lastDisplacements[i]!;
          const vn = this.currentVelocities[i]!;
          const an = this.currentAccelerations[i]!;
          const vM = a0 * un + a2 * vn + a3 * an;
          const vC = a1 * un + a4 * vn + a5 * an;
          wM[i] = vM + alphaM * vC;
          wK[i] = betaK * vC;
        }
      }

      const { elements, numElements } = this.mesh;
      const npe = this.nodesPerElement;
      const edof = npe * 3;
      for (let e = 0; e < numElements; e++) {
        const Me = this.elementMe[e]!;
        const Ke = corotational
          ? this.computeRotatedElementStiffness(e, this.lastDisplacements).KeRot
          : this.elementKe[e]!;
        for (let i = 0; i < npe; i++) {
          const ni = elements[e * npe + i]!;
          for (let di = 0; di < 3; di++) {
            const row = ni * 3 + di;
            if (fixedDofs.has(row)) continue;
            let sum = 0.0;
            for (let j = 0; j < npe; j++) {
              const nj = elements[e * npe + j]!;
              for (let dj = 0; dj < 3; dj++) {
                const col = nj * 3 + dj;
                const idx = (i * 3 + di) * edof + (j * 3 + dj);
                sum += Me[idx]! * wM[col]! + Ke[idx]! * wK[col]!;
              }
            }
            rhs[row] = rhs[row]! + sum;
          }
        }
      }

      if (corotational) {
        this.accumulateCorotationalGeometricLoad(this.lastDisplacements, rhs, fixedDofs);
      }
    } else if (corotational) {
      this.accumulateCorotationalGeometricLoad(this.lastDisplacements, rhs, fixedDofs);
    }

    for (const dof of fixedDofs) {
      rhs[dof] = prescribed?.get(dof) ?? 0.0;
    }

    // 4. Solve Ku = f via Preconditioned Conjugate Gradient (PCG)
    const u = new Float64Array(this.lastDisplacements); // warm-start from previous step
    for (const dof of fixedDofs) {
      u[dof] = prescribed?.get(dof) ?? 0.0;
    }

    let converged = true;
    let totalIters = 0;
    let finalRelResidual = 0.0;

    if (this.material.plasticity && !isTransient) {
      // Incremental J2 elastoplastic Newton-Raphson starting from previous converged state u_n
      const nlTol = tol <= 1e-5 ? Math.min(tol, 1e-7) : tol;
      const maxNrIters = 30;
      let fExtFreeSq = 0.0;
      for (let i = 0; i < this.numDofs; i++) {
        if (!fixedDofs.has(i)) fExtFreeSq += baseRhs[i]! * baseRhs[i]!;
      }
      const fExtNorm = Math.sqrt(fExtFreeSq);

      let initialZeroLoadScale = 0.0;
      const computePlasticNlResidual = (uVec: Float64Array, updateTangents: boolean): number => {
        this.evaluatePlasticityState(uVec, this.scratchFInt, updateTangents);
        let resSq = 0.0;
        let fIntAllSq = 0.0;
        for (let i = 0; i < this.numDofs; i++) {
          const fi = this.scratchFInt[i]!;
          fIntAllSq += fi * fi;
          if (!fixedDofs.has(i)) {
            const diff = baseRhs[i]! - fi;
            this.scratchNlRes[i] = diff;
            resSq += diff * diff;
          } else {
            this.scratchNlRes[i] = 0.0;
          }
        }
        const resNorm = Math.sqrt(resSq);
        if (resNorm <= 1e-30) return 0.0;
        const fIntNorm = Math.sqrt(fIntAllSq);
        if (fExtNorm > 1e-30) {
          return resNorm / fExtNorm;
        }
        if (initialZeroLoadScale === 0.0) {
          initialZeroLoadScale = Math.max(resNorm, fIntNorm);
        }
        return resNorm / Math.max(initialZeroLoadScale, fIntNorm, 1e-30);
      };

      let nlRelRes = computePlasticNlResidual(u, true);
      let nlConverged = nlRelRes <= nlTol;
      const du = new Float64Array(this.numDofs);
      const uTrial = new Float64Array(this.numDofs);

      for (let nrIter = 0; nrIter < maxNrIters && !nlConverged; nrIter++) {
        // Use elastic stiffness on nrIter === 0 as predictor (handles elastic unloading cleanly),
        // then consistent elastoplastic tangent Cep for subsequent Newton iterations.
        const stiffSource = nrIter === 0 ? this.elementKe : this.tangentKe!;
        this.assembleGlobalStiffness(fixedDofs, false, undefined, undefined, undefined, stiffSource);
        du.fill(0);
        const iterRes = this.solvePcg(
          this.scratchNlRes,
          du,
          Math.min(tol, 1e-8),
          maxIters,
          onIteration,
          preconditioner,
        );
        totalIters += iterRes.iterations;
        if (!iterRes.converged) {
          converged = false;
          finalRelResidual = iterRes.relativeResidual;
          if (!allowUnconverged) {
            throw new Error(
              `J2 plasticity FEA linear solve failed at Newton-Raphson iteration ${nrIter + 1}: ` +
                `${iterRes.failureReason ?? "max iterations reached"} (relResidual = ${iterRes.relativeResidual.toExponential(3)}).`,
            );
          }
          break;
        }

        // Backtracking line search to prevent reverse-yield overshoot on large load steps
        let accepted = false;
        let stepAlpha = 1.0;
        for (let ls = 0; ls < 5; ls++) {
          for (let i = 0; i < this.numDofs; i++) {
            uTrial[i] = fixedDofs.has(i) ? u[i]! : u[i]! + stepAlpha * du[i]!;
          }
          const trialRelRes = computePlasticNlResidual(uTrial, true);
          if (trialRelRes <= nlTol || trialRelRes < nlRelRes || ls === 4) {
            u.set(uTrial);
            nlRelRes = trialRelRes;
            accepted = true;
            break;
          }
          stepAlpha *= 0.5;
        }
        if (!accepted) {
          break;
        }
        if (nlRelRes <= nlTol) {
          nlConverged = true;
          break;
        }
      }

      finalRelResidual = nlRelRes;
      converged = converged && nlConverged;
      if (!nlConverged && !allowUnconverged) {
        throw new Error(
          `J2 plasticity Newton-Raphson failed to converge within ${maxNrIters} iterations ` +
            `(nonlinear relative residual = ${nlRelRes.toExponential(3)}, tol = ${nlTol.toExponential(3)}).`,
        );
      }

      if (nlConverged) {
        this.gpEqPlasticStrain!.set(this.trialEqPlasticStrain!);
        this.gpStress6!.set(this.trialStress6!);
        for (let i = 0; i < this.gpPlasticStrain6!.length; i++) {
          this.gpPlasticStrain6![i] = this.gpPlasticStrain6![i]! + this.trialDeltaPlasticStrain6![i]!;
        }
        this.hasPlasticSolveResult = true;
      }
    } else {
      const pcgRes = this.solvePcg(rhs, u, tol, maxIters, onIteration, preconditioner);
      converged = pcgRes.converged;
      totalIters = pcgRes.iterations;
      finalRelResidual = pcgRes.relativeResidual;

      if (!pcgRes.converged && !allowUnconverged) {
        throw new Error(
          `FEA linear solver failed to converge: ${pcgRes.failureReason ?? "max iterations reached"} ` +
            `after ${pcgRes.iterations} iterations (relative residual = ${pcgRes.relativeResidual.toExponential(3)}, tol = ${tol.toExponential(3)}).`,
        );
      }
    }

    // For static corotational solves, perform nonlinear Picard iterations with updated element rotations
    // R(u^(k)) and check the true nonlinear equilibrium residual ||f_ext - f_int(u)||_2 / ||f_ext||_2.
    if (corotational && !isTransient && !this.material.plasticity) {
      let hasNonZeroDisp = false;
      for (let i = 0; i < this.numDofs; i++) {
        if (Math.abs(u[i]!) > 1e-12) {
          hasNonZeroDisp = true;
          break;
        }
      }
      if (hasNonZeroDisp) {
        const nlTol = Math.max(tol, 1e-5);
        const maxNonlinearIters = 25;
        let fExtFreeSq = 0.0;
        for (let i = 0; i < this.numDofs; i++) {
          if (!fixedDofs.has(i)) fExtFreeSq += baseRhs[i]! * baseRhs[i]!;
        }
        const fExtNorm = Math.sqrt(fExtFreeSq);

        const computeNlRelResidual = (): number => {
          this.computeCorotationalInternalForce(u, this.scratchFInt);
          let resSq = 0.0;
          let fIntAllSq = 0.0;
          for (let i = 0; i < this.numDofs; i++) {
            const fi = this.scratchFInt[i]!;
            fIntAllSq += fi * fi;
            if (!fixedDofs.has(i)) {
              const diff = baseRhs[i]! - fi;
              this.scratchNlRes[i] = diff;
              resSq += diff * diff;
            }
          }
          const denom = fExtNorm > 1e-30 ? fExtNorm : Math.max(Math.sqrt(fIntAllSq), 1e-30);
          return Math.sqrt(resSq) / denom;
        };

        let nlRelRes = computeNlRelResidual();
        let nlConverged = nlRelRes <= nlTol;
        for (let nlIter = 0; nlIter < maxNonlinearIters && !nlConverged; nlIter++) {
          this.lastDisplacements.set(u);
          this.assembleGlobalStiffness(fixedDofs, true, undefined, prescribed, prescribedCorr);
          rhs.set(baseRhs);
          for (let i = 0; i < this.numDofs; i++) {
            rhs[i] = rhs[i]! + prescribedCorr[i]!;
          }
          this.accumulateCorotationalGeometricLoad(u, rhs, fixedDofs);
          for (const dof of fixedDofs) {
            const val = prescribed?.get(dof) ?? 0.0;
            rhs[dof] = val;
            u[dof] = val;
          }
          const iterRes = this.solvePcg(rhs, u, tol, maxIters, onIteration, preconditioner);
          totalIters += iterRes.iterations;
          if (!iterRes.converged) {
            converged = false;
            finalRelResidual = iterRes.relativeResidual;
            if (!allowUnconverged) {
              throw new Error(
                `Corotational FEA linear solve failed at nonlinear iteration ${nlIter + 1}: ` +
                  `${iterRes.failureReason ?? "max iterations reached"} (relResidual = ${iterRes.relativeResidual.toExponential(3)}).`,
              );
            }
            break;
          }

          nlRelRes = computeNlRelResidual();
          if (nlRelRes <= nlTol) {
            nlConverged = true;
            break;
          }
        }
        finalRelResidual = nlRelRes;
        converged = converged && nlConverged;
        if (!nlConverged && !allowUnconverged) {
          throw new Error(
            `Corotational static nonlinear equilibrium failed to converge within ${maxNonlinearIters} iterations ` +
              `(nonlinear relative residual = ${nlRelRes.toExponential(3)}, tol = ${nlTol.toExponential(3)}).`,
          );
        }
      }
    }

    // 5. If transient, update dynamic acceleration and velocity states
    if (isTransient) {
      for (let i = 0; i < this.numDofs; i++) {
        if (fixedDofs.has(i)) {
          this.currentAccelerations[i] = 0.0;
          this.currentVelocities[i] = 0.0;
        } else {
          const un = this.lastDisplacements[i]!;
          const un1 = u[i]!;
          const vn = this.currentVelocities[i]!;
          const an = this.currentAccelerations[i]!;
          const an1 = a0 * (un1 - un) - a2 * vn - a3 * an;
          const vn1 = vn + a6 * an + a7 * an1;
          this.currentAccelerations[i] = an1;
          this.currentVelocities[i] = vn1;
        }
      }
    }

    this.hasSteppedTransient = isTransient;
    this.lastDisplacements.set(u);

    // 5b. For static solves, reconstruct unconstrained stiffness action K_unconstrained * u
    // to compute reaction forces at constrained DOFs and global force equilibrium residual.
    let reactionForces: Float64Array | undefined;
    let equilibriumResidual: number | undefined;
    if (!isTransient) {
      if (!this.material.plasticity) {
        if (corotational) {
          this.computeCorotationalInternalForce(u, this.scratchFInt);
        } else {
          this.computeLinearInternalForce(u, this.scratchFInt);
        }
      }

      const computeReactionsAndEqRes = (): { rf: Float64Array; eqRes: number } => {
        const rf = new Float64Array(this.numDofs);
        for (const dof of fixedDofs) {
          if (dof >= 0 && dof < this.numDofs) {
            rf[dof] = this.scratchFInt[dof]! - fExtFull[dof]!;
          }
        }
        let sumFx = 0.0,
          sumFy = 0.0,
          sumFz = 0.0;
        let sumRx = 0.0,
          sumRy = 0.0,
          sumRz = 0.0;
        const numNodes = this.mesh.numNodes;
        for (let n = 0; n < numNodes; n++) {
          sumFx += fExtFull[n * 3 + 0]!;
          sumFy += fExtFull[n * 3 + 1]!;
          sumFz += fExtFull[n * 3 + 2]!;
          sumRx += rf[n * 3 + 0]!;
          sumRy += rf[n * 3 + 1]!;
          sumRz += rf[n * 3 + 2]!;
        }
        const netNorm = Math.hypot(sumFx + sumRx, sumFy + sumRy, sumFz + sumRz);
        const fExtGlobalNorm = Math.hypot(sumFx, sumFy, sumFz);
        return { rf, eqRes: netNorm / Math.max(fExtGlobalNorm, 1e-30) };
      };

      let eq = computeReactionsAndEqRes();
      if (
        converged &&
        !corotational &&
        !this.material.plasticity &&
        eq.eqRes >= 1e-6 &&
        tol <= 1e-5 &&
        totalIters < maxIters
      ) {
        const polishRes = this.solvePcg(rhs, u, Math.min(tol, 1e-8), maxIters - totalIters, undefined, preconditioner);
        totalIters += polishRes.iterations;
        if (polishRes.relativeResidual < finalRelResidual) {
          finalRelResidual = polishRes.relativeResidual;
        }
        this.lastDisplacements.set(u);
        this.computeLinearInternalForce(u, this.scratchFInt);
        eq = computeReactionsAndEqRes();
      }

      reactionForces = eq.rf;
      equilibriumResidual = eq.eqRes;
    }

    // 6. Post-process: Compute element and nodal von Mises stresses
    return this.postProcess(u, corotational, isTransient, {
      converged,
      iterations: totalIters,
      relativeResidual: finalRelResidual,
      reactionForces,
      equilibriumResidual,
    });
  }

  private static wasmBuffers?:
    | {
        wasm: {
          memory: WebAssembly.Memory;
          __new: (bytes: number, id: number) => number;
          __pin?: ((ptr: number) => void) | undefined;
          __unpin?: ((ptr: number) => void) | undefined;
          fea_solve_csr_pcg: (
            n: number,
            rowOffsetsPtr: number,
            colIndicesPtr: number,
            valuesPtr: number,
            diagInvPtr: number,
            bPtr: number,
            xPtr: number,
            rPtr: number,
            zPtr: number,
            pPtr: number,
            apPtr: number,
            tol: number,
            maxIters: number,
          ) => void;
          fea_assemble_csr_values?: (
            numElements: number,
            npe: number,
            numDofs: number,
            nnz: number,
            elementsPtr: number,
            elementCsrMapPtr: number,
            keAllPtr: number,
            fixedMaskPtr: number,
            prescribedDispPtr: number,
            hasPrescribed: number,
            prescribedCorrPtr: number,
            diagIndicesPtr: number,
            valuesOutPtr: number,
            diagInvOutPtr: number,
          ) => void;
        };
        capN: number;
        capNnz: number;
        capElements: number;
        capElemRefs: number;
        capMap: number;
        capKe: number;
        owner: FeaSolver | null;
        rowOffsetsPtr: number;
        colIndicesPtr: number;
        valuesPtr: number;
        diagInvPtr: number;
        bPtr: number;
        xPtr: number;
        rPtr: number;
        zPtr: number;
        pPtr: number;
        apPtr: number;
        elementsPtr: number;
        elementCsrMapPtr: number;
        keAllPtr: number;
        fixedMaskPtr: number;
        prescribedDispPtr: number;
        prescribedCorrPtr: number;
        diagIndicesPtr: number;
      }
    | undefined;

  private ensureWasmBuffers(): typeof FeaSolver.wasmBuffers {
    const n = this.numDofs;
    const nnz = this.values.length;
    const numElements = this.mesh.numElements;
    const elemRefsLen = this.mesh.elements.length;
    const mapLen = this.elementCsrMap.length;
    const flatKeLen = this.flatKe.length;

    const wasm = getDefaultWasmExports() as
      | {
          memory: WebAssembly.Memory;
          __new?: ((bytes: number, id: number) => number) | undefined;
          __pin?: ((ptr: number) => void) | undefined;
          __unpin?: ((ptr: number) => void) | undefined;
          fea_solve_csr_pcg?: NonNullable<typeof FeaSolver.wasmBuffers>["wasm"]["fea_solve_csr_pcg"] | undefined;
          fea_assemble_csr_values?:
            NonNullable<typeof FeaSolver.wasmBuffers>["wasm"]["fea_assemble_csr_values"] | undefined;
        }
      | null
      | undefined;

    if (
      !wasm ||
      typeof wasm.fea_solve_csr_pcg !== "function" ||
      typeof wasm.__new !== "function" ||
      n <= 0 ||
      nnz <= 0
    ) {
      return undefined;
    }

    const validWasm = wasm as NonNullable<typeof FeaSolver.wasmBuffers>["wasm"];
    const prev = FeaSolver.wasmBuffers;

    const needRealloc =
      !prev ||
      prev.wasm !== validWasm ||
      prev.capN < n ||
      prev.capNnz < nnz ||
      prev.capElements < numElements ||
      prev.capElemRefs < elemRefsLen ||
      prev.capMap < mapLen ||
      prev.capKe < flatKeLen;

    if (needRealloc) {
      if (prev && prev.wasm === validWasm && typeof validWasm.__unpin === "function") {
        validWasm.__unpin(prev.rowOffsetsPtr);
        validWasm.__unpin(prev.colIndicesPtr);
        validWasm.__unpin(prev.valuesPtr);
        validWasm.__unpin(prev.diagInvPtr);
        validWasm.__unpin(prev.bPtr);
        validWasm.__unpin(prev.xPtr);
        validWasm.__unpin(prev.rPtr);
        validWasm.__unpin(prev.zPtr);
        validWasm.__unpin(prev.pPtr);
        validWasm.__unpin(prev.apPtr);
        validWasm.__unpin(prev.elementsPtr);
        validWasm.__unpin(prev.elementCsrMapPtr);
        validWasm.__unpin(prev.keAllPtr);
        validWasm.__unpin(prev.fixedMaskPtr);
        validWasm.__unpin(prev.prescribedDispPtr);
        validWasm.__unpin(prev.prescribedCorrPtr);
        validWasm.__unpin(prev.diagIndicesPtr);
      }
      const capN = prev && prev.wasm === validWasm ? Math.max(prev.capN, n) : n;
      const capNnz = prev && prev.wasm === validWasm ? Math.max(prev.capNnz, nnz) : nnz;
      const capElements = prev && prev.wasm === validWasm ? Math.max(prev.capElements, numElements) : numElements;
      const capElemRefs = prev && prev.wasm === validWasm ? Math.max(prev.capElemRefs, elemRefsLen) : elemRefsLen;
      const capMap = prev && prev.wasm === validWasm ? Math.max(prev.capMap, mapLen) : mapLen;
      const capKe = prev && prev.wasm === validWasm ? Math.max(prev.capKe, flatKeLen) : flatKeLen;

      const alloc = (bytes: number): number => {
        const ptr = validWasm.__new(bytes, 0);
        if (typeof validWasm.__pin === "function") validWasm.__pin(ptr);
        return ptr;
      };

      FeaSolver.wasmBuffers = {
        wasm: validWasm,
        capN,
        capNnz,
        capElements,
        capElemRefs,
        capMap,
        capKe,
        owner: null,
        rowOffsetsPtr: alloc((capN + 1) * 4),
        colIndicesPtr: alloc(capNnz * 4),
        valuesPtr: alloc(capNnz * 8),
        diagInvPtr: alloc(capN * 8),
        bPtr: alloc(capN * 8),
        xPtr: alloc(capN * 8),
        rPtr: alloc(capN * 8),
        zPtr: alloc(capN * 8),
        pPtr: alloc(capN * 8),
        apPtr: alloc(capN * 8),
        elementsPtr: alloc(capElemRefs * 4),
        elementCsrMapPtr: alloc(capMap * 4),
        keAllPtr: alloc(capKe * 8),
        fixedMaskPtr: alloc(capN * 1),
        prescribedDispPtr: alloc(capN * 8),
        prescribedCorrPtr: alloc(capN * 8),
        diagIndicesPtr: alloc(capN * 4),
      };
    }

    const bufs = FeaSolver.wasmBuffers!;
    const memBuf = validWasm.memory.buffer;
    if (bufs.owner !== this) {
      new Int32Array(memBuf, bufs.rowOffsetsPtr, n + 1).set(this.rowOffsets);
      new Int32Array(memBuf, bufs.colIndicesPtr, nnz).set(this.colIndices);
      new Int32Array(memBuf, bufs.elementsPtr, elemRefsLen).set(this.mesh.elements);
      new Int32Array(memBuf, bufs.elementCsrMapPtr, mapLen).set(this.elementCsrMap);
      new Int32Array(memBuf, bufs.diagIndicesPtr, n).set(this.diagCsrIndices);
      bufs.owner = this;
    }

    return bufs;
  }

  private solvePcg(
    b: Float64Array,
    x: Float64Array,
    tol: number,
    maxIters: number,
    onIteration?: (iter: number, relResidual: number) => void,
    preconditioner: "jacobi" | "amg" = "jacobi",
  ): { converged: boolean; iterations: number; relativeResidual: number; failureReason?: string | undefined } {
    const n = this.numDofs;
    if (n === 0) {
      return { converged: true, iterations: 0, relativeResidual: 0 };
    }

    const r = this.pcgR;
    const z = this.pcgZ;
    const p = this.pcgP;
    const Ap = this.pcgAp;

    const bNorm = Math.sqrt(dotFloat64(b, b));

    // r = b - A * x
    this.spmv(x, Ap);
    for (let i = 0; i < n; i++) {
      r[i] = b[i]! - Ap[i]!;
    }

    let rNorm = Math.sqrt(dotFloat64(r, r));
    if (bNorm <= 1e-30 && rNorm <= 1e-30) {
      onIteration?.(0, 0);
      return { converged: true, iterations: 0, relativeResidual: 0 };
    }
    const refNorm = bNorm > 1e-30 ? bNorm : rNorm;
    let relRes = rNorm / refNorm;

    if (relRes <= tol) {
      onIteration?.(0, relRes);
      return { converged: true, iterations: 0, relativeResidual: relRes };
    }

    let applyPrecond: (rVec: Float64Array, zVec: Float64Array) => void;
    if (preconditioner === "amg") {
      const amg = new SmoothedAggregationAmg(
        {
          n,
          rowOffsets: this.rowOffsets,
          colIndices: this.colIndices,
          values: this.values,
        },
        {
          dofPerNode: 3,
          nodeCoords: this.nodeCoords64,
        },
      );
      applyPrecond = (rVec, zVec) => amg.applyVcycle(rVec, zVec);
    } else {
      const diagInv = this.diagInv;
      applyPrecond = (rVec, zVec) => {
        for (let i = 0; i < n; i++) {
          zVec[i] = rVec[i]! * diagInv[i]!;
        }
      };
    }

    applyPrecond(r, z);
    p.set(z);

    let rzOld = dotFloat64(r, z);
    if (!Number.isFinite(rzOld) || rzOld <= 0.0) {
      return {
        converged: false,
        iterations: 0,
        relativeResidual: relRes,
        failureReason: `non-positive preconditioned residual (r^T z = ${rzOld})`,
      };
    }

    onIteration?.(0, relRes);

    let iters = 0;
    for (let iter = 1; iter <= maxIters; iter++) {
      iters = iter;
      this.spmv(p, Ap);
      const pAp = dotFloat64(p, Ap);
      if (!Number.isFinite(pAp) || pAp <= 0.0) {
        return {
          converged: false,
          iterations: iter,
          relativeResidual: relRes,
          failureReason: `non-positive curvature (p^T A p = ${pAp})`,
        };
      }

      const alpha = rzOld / pAp;
      for (let i = 0; i < n; i++) {
        x[i] = x[i]! + alpha * p[i]!;
        r[i] = r[i]! - alpha * Ap[i]!;
      }

      rNorm = Math.sqrt(dotFloat64(r, r));
      relRes = rNorm / refNorm;

      if (relRes <= tol) {
        // Verify true residual ||b - A x||_2 / ||b||_2 directly to eliminate floating-point drift
        this.spmv(x, Ap);
        for (let i = 0; i < n; i++) {
          r[i] = b[i]! - Ap[i]!;
        }
        rNorm = Math.sqrt(dotFloat64(r, r));
        relRes = rNorm / refNorm;
        if (relRes <= tol) {
          onIteration?.(iter, relRes);
          return { converged: true, iterations: iter, relativeResidual: relRes };
        }
      }

      if (iter === 1 || iter % 10 === 0 || iter === maxIters) {
        onIteration?.(iter, relRes);
      }

      applyPrecond(r, z);
      const rzNew = dotFloat64(r, z);
      if (!Number.isFinite(rzNew) || rzNew <= 0.0) {
        return {
          converged: false,
          iterations: iter,
          relativeResidual: relRes,
          failureReason: `non-positive preconditioned residual (r^T z = ${rzNew})`,
        };
      }

      const beta = rzNew / rzOld;
      for (let i = 0; i < n; i++) {
        p[i] = z[i]! + beta * p[i]!;
      }
      rzOld = rzNew;
    }

    // Recompute exact true residual upon hitting maxIters
    this.spmv(x, Ap);
    for (let i = 0; i < n; i++) {
      r[i] = b[i]! - Ap[i]!;
    }
    relRes = Math.sqrt(dotFloat64(r, r)) / refNorm;

    return {
      converged: relRes <= tol,
      iterations: iters,
      relativeResidual: relRes,
      failureReason: relRes <= tol ? undefined : "max iterations reached",
    };
  }

  /**
   * Sparse Matrix-Vector multiplication: y = A * x using CSR format.
   */
  private spmv(x: Float64Array, y: Float64Array): void {
    const n = this.numDofs;
    for (let i = 0; i < n; i++) {
      let sum = 0.0;
      const start = this.rowOffsets[i]!;
      const end = this.rowOffsets[i + 1]!;
      for (let p = start; p < end; p++) {
        sum += this.values[p]! * x[this.colIndices[p]!]!;
      }
      y[i] = sum;
    }
  }

  /**
   * Post-processes displacements to calculate element and nodal von Mises stresses.
   * Nodal von Mises stress is computed from the averaged 6-component nodal stress tensor.
   */
  public postProcess(
    u: Float64Array,
    corotational: boolean = false,
    isTransient: boolean = false,
    solveInfo?: {
      converged: boolean;
      iterations: number;
      relativeResidual: number;
      reactionForces?: Float64Array | undefined;
      equilibriumResidual?: number | undefined;
    },
  ): FeaStepResult {
    const nodeCoords = this.nodeCoords64;
    const { elements, numNodes, numElements } = this.mesh;
    const npe = this.nodesPerElement;
    const edof = npe * 3;
    const elementVonMises64 = new Float64Array(numElements);
    const nodalVonMises64 = new Float64Array(numNodes);
    const nodalStress6 = this.scratchNodalStress6;
    const nodeCounts = this.scratchNodeCounts;
    nodalStress6.fill(0);
    nodeCounts.fill(0);

    let maxDispSq = 0.0;
    for (let i = 0; i < numNodes; i++) {
      const ux = u[i * 3 + 0]!;
      const uy = u[i * 3 + 1]!;
      const uz = u[i * 3 + 2]!;
      const magSq = ux * ux + uy * uy + uz * uz;
      if (magSq > maxDispSq) maxDispSq = magSq;
    }

    let maxStress = 0.0;
    const ue = new Float64Array(edof);

    for (let e = 0; e < numElements; e++) {
      const elNodes: number[] = [];
      for (let i = 0; i < npe; i++) {
        elNodes.push(elements[e * npe + i]!);
      }

      if (corotational) {
        const R = this.computeElementRotation(e, u);
        // Compute element centroid in undeformed and deformed states across all npe nodes
        let Xcx = 0.0,
          Xcy = 0.0,
          Xcz = 0.0;
        let xcx = 0.0,
          xcy = 0.0,
          xcz = 0.0;
        for (let i = 0; i < npe; i++) {
          const ni = elNodes[i]!;
          Xcx += nodeCoords[ni * 3 + 0]! / npe;
          Xcy += nodeCoords[ni * 3 + 1]! / npe;
          Xcz += nodeCoords[ni * 3 + 2]! / npe;
          xcx += (nodeCoords[ni * 3 + 0]! + u[ni * 3 + 0]!) / npe;
          xcy += (nodeCoords[ni * 3 + 1]! + u[ni * 3 + 1]!) / npe;
          xcz += (nodeCoords[ni * 3 + 2]! + u[ni * 3 + 2]!) / npe;
        }

        // Local displacement u_local = R^T * (x - xc) + Xc - X
        for (let i = 0; i < npe; i++) {
          const ni = elNodes[i]!;
          const dx = nodeCoords[ni * 3 + 0]! + u[ni * 3 + 0]! - xcx;
          const dy = nodeCoords[ni * 3 + 1]! + u[ni * 3 + 1]! - xcy;
          const dz = nodeCoords[ni * 3 + 2]! + u[ni * 3 + 2]! - xcz;

          const rx = R[0]! * dx + R[3]! * dy + R[6]! * dz;
          const ry = R[1]! * dx + R[4]! * dy + R[7]! * dz;
          const rz = R[2]! * dx + R[5]! * dy + R[8]! * dz;

          ue[i * 3 + 0] = rx + Xcx - nodeCoords[ni * 3 + 0]!;
          ue[i * 3 + 1] = ry + Xcy - nodeCoords[ni * 3 + 1]!;
          ue[i * 3 + 2] = rz + Xcz - nodeCoords[ni * 3 + 2]!;
        }
      } else {
        for (let i = 0; i < npe; i++) {
          const ni = elNodes[i]!;
          for (let d = 0; d < 3; d++) {
            ue[i * 3 + d] = u[ni * 3 + d]!;
          }
        }
      }

      let vonMises: number;
      let s: Float64Array | ArrayLike<number>;
      if (
        this.material.plasticity &&
        this.hasPlasticSolveResult &&
        this.lastElementPlasticStress6 &&
        this.lastElementPlasticVonMises
      ) {
        vonMises = this.lastElementPlasticVonMises[e]!;
        s = this.lastElementPlasticStress6.subarray(e * 6, e * 6 + 6);
      } else {
        const res = this.isQuadratic
          ? Tet10Element.computeElementStress(this.elementB[e] as Float64Array[], this.D, ue)
          : Tet4Element.computeElementStress(this.elementB[e] as Float64Array, this.D, ue);
        vonMises = res.vonMises;
        s = res.stress;
      }

      elementVonMises64[e] = vonMises;
      if (vonMises > maxStress) maxStress = vonMises;

      for (let i = 0; i < npe; i++) {
        const ni = elNodes[i]!;
        const base = ni * 6;
        nodalStress6[base + 0] = nodalStress6[base + 0]! + s[0]!;
        nodalStress6[base + 1] = nodalStress6[base + 1]! + s[1]!;
        nodalStress6[base + 2] = nodalStress6[base + 2]! + s[2]!;
        nodalStress6[base + 3] = nodalStress6[base + 3]! + s[3]!;
        nodalStress6[base + 4] = nodalStress6[base + 4]! + s[4]!;
        nodalStress6[base + 5] = nodalStress6[base + 5]! + s[5]!;
        nodeCounts[ni] = nodeCounts[ni]! + 1;
      }
    }

    for (let i = 0; i < numNodes; i++) {
      const cnt = nodeCounts[i]!;
      if (cnt > 0) {
        const invCnt = 1.0 / cnt;
        const base = i * 6;
        const sxx = nodalStress6[base + 0]! * invCnt;
        const syy = nodalStress6[base + 1]! * invCnt;
        const szz = nodalStress6[base + 2]! * invCnt;
        const sxy = nodalStress6[base + 3]! * invCnt;
        const syz = nodalStress6[base + 4]! * invCnt;
        const szx = nodalStress6[base + 5]! * invCnt;
        const d1 = sxx - syy;
        const d2 = syy - szz;
        const d3 = szz - sxx;
        nodalVonMises64[i] = Math.sqrt(0.5 * (d1 * d1 + d2 * d2 + d3 * d3) + 3.0 * (sxy * sxy + syz * syz + szx * szx));
      }
    }

    const safetyFactor =
      this.material.yieldStrength !== undefined
        ? maxStress < 1e-6
          ? Infinity
          : this.material.yieldStrength / maxStress
        : undefined;

    return {
      displacements: new Float32Array(u),
      displacements64: new Float64Array(u),
      velocities: isTransient ? new Float32Array(this.currentVelocities) : undefined,
      velocities64: isTransient ? new Float64Array(this.currentVelocities) : undefined,
      accelerations: isTransient ? new Float32Array(this.currentAccelerations) : undefined,
      accelerations64: isTransient ? new Float64Array(this.currentAccelerations) : undefined,
      elementVonMises: new Float32Array(elementVonMises64),
      elementVonMises64,
      nodalVonMises: new Float32Array(nodalVonMises64),
      nodalVonMises64,
      maxDisplacement: Math.sqrt(maxDispSq),
      maxVonMisesStress: maxStress,
      safetyFactor,
      converged: solveInfo?.converged,
      iterations: solveInfo?.iterations,
      relativeResidual: solveInfo?.relativeResidual,
      reactionForces: solveInfo?.reactionForces,
      equilibriumResidual: solveInfo?.equilibriumResidual,
    };
  }
}
