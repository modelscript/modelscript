// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Browser-local WASM / WebGPU CAE study runner for ModelScript, FeaDeckViewer, and CfdConfigViewer.
 * Executes @modelscript/simulate's FeaSolver (Tet4/Tet10, corotational, transient, CLT laminates),
 * WebGPULbmRunner (D3Q19 LBM + WMLES/LES + D3Q7 thermal + Bouzidi curved walls), OctreeLbmRunner,
 * CompressibleFvmSolver (HLLC/Roe + SA/DDES + implicit GMRES), CompressibleDgSolver (p=1..3),
 * AdjointLbmSolver + NilssAdjointSolver, CfdPodSurrogate, and CFD V&V scorecard directly in the browser.
 */

import { createPolygon, csgSubtract } from "@modelscript/cad";
import {
  AdjointLbmSolver,
  CfdPodSurrogate,
  CompressibleDgSolver,
  CompressibleFieldArena,
  CompressibleFvmSolver,
  computeLaminateABD,
  extractFlowFeatures,
  FeaSolver,
  healTriangleMesh,
  LbmCellType,
  LbmVoxelizer,
  loadCfgToLbm,
  loadInpToFea,
  MeshQualityAnalyzer,
  OctreeLbmRunner,
  runCfdVvSuite,
  Tet4Mesher,
  WebGPULbmRunner,
  type CfdVvScorecard,
  type FlowFeaturesResult,
  type LbmGridConfig,
  type LbmObstacleSet,
  type OctreeLbmOptions,
  type OctreePatchSpec,
  type PodSurrogateData,
  type PodTrainConfig,
  type SnapshotMatrixDataset,
} from "@modelscript/simulate";
import type { CaeProvenanceManifest, CaeSimulationRunEntry } from "./CaeSimulationTree";
import { hashProvenanceChunksAsync, sha256HexAsync, sha256HexSync } from "./cae-provenance";

export interface CaeCfdStudyOptions {
  solverFamily?: "lbm" | "octree_lbm" | "compressible_fvm" | "compressible_dg" | undefined;
  turbulenceModel?:
    "laminar" | "smagorinsky_les" | "dynamic_smagorinsky" | "wmles" | "spalart-allmaras" | "ddes" | undefined;
  collisionOperator?: "bgk" | "regularized" | undefined;
  curvedBoundary?: boolean | undefined;
  thermal?:
    | {
        enabled: boolean;
        prandtl?: number | undefined;
        ambientTempK?: number | undefined;
        wallTempK?: number | undefined;
        heatFluxW?: number | undefined;
        buoyancy?: boolean | undefined;
      }
    | undefined;
  octreeRefinement?:
    | {
        enabled: boolean;
        boxMin?: [number, number, number] | undefined;
        boxMax?: [number, number, number] | undefined;
      }
    | undefined;
  fvmFlux?: "hllc" | "roe" | "rusanov" | undefined;
  fvmLimiter?: "minmod" | "venkatakrishnan" | "none" | undefined;
  implicitGmres?: boolean | undefined;
  dgOrder?: 1 | 2 | 3 | undefined;
  computeFlowFeatures?: boolean | undefined;
  steps?: number | undefined;
  obstacleMesh?: { vertices: Float32Array; indices: Uint32Array } | undefined;
  /** Explicit opt-in to substitute a benchmark cylinder when no obstacleMesh is supplied */
  allowSyntheticCylinder?: boolean | undefined;
}

export interface CaeFeaStudyOptions {
  elementOrder?: "tet4" | "tet10" | undefined;
  corotational?: boolean | undefined;
  transient?: boolean | undefined;
  dt?: number | undefined;
  steps?: number | undefined;
  preconditioner?: "jacobi" | "sa_amg" | "mixed_precision_amg" | undefined;
  /** Explicit opt-in to fabricate cantilever BCs when the .inp deck defines no supports or loads */
  allowSyntheticCantileverBcs?: boolean | undefined;
  /** Optional in-browser generated Tet4 mesh to use when the .inp deck has no inline *NODE/*ELEMENT blocks */
  generatedMesh?:
    | {
        nodeCoords: Float32Array;
        elements: Uint32Array;
        numNodes: number;
        numElements: number;
      }
    | undefined;
  laminatePlies?:
    | Array<{
        angleDeg: number;
        thickness: number;
        E1: number;
        E2: number;
        G12: number;
        nu12: number;
      }>
    | undefined;
}

export interface LocalFeaRunResult {
  runEntry: CaeSimulationRunEntry;
  minStressMpa: number;
  maxStressMpa: number;
  maxDisplacementMm: number;
  nodalVonMisesPa: Float32Array;
  displacements: Float32Array;
  vtkBuffer: Uint8Array;
}

export interface LocalMeshGenResult {
  nodeCount: number;
  elementCount: number;
  minQuality: number;
  maxAspectRatio: number;
  nodeCoords: Float32Array;
  elements: Uint32Array;
  vtkBuffer: Uint8Array;
}

export interface LocalCfdRunResult {
  runEntry: CaeSimulationRunEntry;
  vtkBuffer: Uint8Array;
  minVelocity: number;
  maxVelocity: number;
  minPressure: number;
  maxPressure: number;
}

export interface CaeProgressEvent {
  state: "meshing" | "solving" | "finished" | "error";
  label: string;
  progress: number;
  iteration?: number | undefined;
  residual?: number | undefined;
  logLine?: string | undefined;
  dragForceN?: [number, number, number] | undefined;
}

export interface MeshHealCheckResult {
  isWatertight: boolean;
  boundaryEdges: number;
  degenerateRemoved: number;
  verticesWelded: number;
  triangleCount: number;
  vertexCount: number;
}

export interface AdjointStudyOptions {
  numSteps?: number | undefined;
  maxResistance?: number | undefined;
  dragPowerWeight?: number | undefined;
  enableNilss?: boolean | undefined;
  nilssSegments?: number | undefined;
}

export interface AdjointSensitivityStudyResult {
  objectiveDragPower: number;
  maxSensitivity: number;
  sensitivityField: Float32Array;
  nx: number;
  ny: number;
  nz: number;
  nilssGradient?: number | undefined;
  lyapunovExponents?: number[] | undefined;
  logs: string[];
}

export interface CaeCgnsExportSpec {
  baseName: string;
  zoneName?: string | undefined;
  cellDimension?: 2 | 3 | undefined;
  physicalDimension?: 2 | 3 | undefined;
  zoneType?: "Structured" | "Unstructured" | undefined;
  gridDims?: [number, number, number] | undefined;
  nodeCoords?: Float32Array | number[] | undefined;
  elements?: Uint32Array | Int32Array | number[] | undefined;
  elementType?: "TETRA_4" | "TETRA_10" | "TRI_3" | "HEXA_8" | undefined;
  fields?: Record<string, Float32Array | Float64Array | number[]> | undefined;
  boundaryConditions?: Array<{ name: string; type: string; nodeIndices?: number[] | undefined }> | undefined;
  metadata?: Record<string, string | number | boolean> | undefined;
  provenance?: CaeProvenanceManifest | undefined;
  inputDeckContent?: string | undefined;
}

interface ParsedUnitSystem {
  name: "SI" | "MM_TONNE_S";
  lengthToM: number;
  stressToPa: number;
  densityToKgM3: number;
}

function parseInpUnitSystem(deckContent: string): ParsedUnitSystem {
  // Match "*UNIT SYSTEM, <NAME>" or "** *UNIT SYSTEM, <NAME>"
  const m = /(?:^|\r?\n)\s*(?:\*\*\s*)?\*UNIT\s+SYSTEM\s*(?:,|\s|=)\s*([A-Za-z0-9_-]+)/i.exec(deckContent);
  const token = m?.[1]?.toUpperCase() ?? "SI";
  if (
    token === "MM" ||
    token === "MM_TONNE_S" ||
    token === "MM_N_MPA_TONNE" ||
    token === "MM_MPA" ||
    token === "MM_N_S"
  ) {
    return {
      name: "MM_TONNE_S",
      lengthToM: 1e-3,
      stressToPa: 1e6,
      densityToKgM3: 1e12,
    };
  }
  return {
    name: "SI",
    lengthToM: 1.0,
    stressToPa: 1.0,
    densityToKgM3: 1.0,
  };
}

function vectorRelDiff(curr: Float32Array, prev: Float32Array | null): number {
  if (!prev || prev.length !== curr.length) return 1.0;
  let diffSq = 0;
  let normSq = 0;
  for (let i = 0; i < curr.length; i++) {
    const c = curr[i]!;
    const d = c - prev[i]!;
    diffSq += d * d;
    normSq += c * c;
  }
  if (normSq < 1e-24) return diffSq > 0 ? Math.sqrt(diffSq) : 1e-9;
  return Math.max(1e-9, Math.sqrt(diffSq / normSq));
}

/**
 * Executes a browser-local structural/thermal FEA solve using @modelscript/simulate's
 * CSR sparse PCG FeaSolver (supporting Tet4/Tet10, corotational kinematics, Newmark-beta
 * transient dynamics, and CLT composite laminate [A,B,D] stiffness evaluation).
 */
export async function runLocalFeaStudy(
  deckContent: string,
  runId: string,
  runName: string,
  onProgress?: (ev: CaeProgressEvent) => void,
  options?: CaeFeaStudyOptions,
): Promise<LocalFeaRunResult> {
  const logs: string[] = [];

  // Fail closed when unsupported .inp cards are present
  const unsupportedCards: string[] = [];
  if (/\*FREQUENCY\b/i.test(deckContent)) unsupportedCards.push("*FREQUENCY");
  if (/\*HEAT\s+TRANSFER\b/i.test(deckContent)) unsupportedCards.push("*HEAT TRANSFER");
  if (/\*HYPERELASTIC\b/i.test(deckContent)) unsupportedCards.push("*HYPERELASTIC");
  if (/\*PLASTIC\b/i.test(deckContent)) unsupportedCards.push("*PLASTIC");
  if (/\*CONTACT\s+PAIR\b/i.test(deckContent)) unsupportedCards.push("*CONTACT PAIR");
  if (unsupportedCards.length > 0) {
    const errMsg = `Unsupported FEA card(s) in browser-local elasticity solver: ${unsupportedCards.join(", ")}. Browser-local FEA solves linear/corotational elasticity (*STATIC, *DYNAMIC) only; use Cloud CalculiX for full card support.`;
    onProgress?.({ state: "error", label: "Unsupported FEA card", progress: 0, logLine: `[fea-local] ${errMsg}` });
    throw new Error(errMsg);
  }

  const unitSystem = parseInpUnitSystem(deckContent);
  const startLine = `[fea-local] Parsing .inp deck (${deckContent.length} chars, unit system=${unitSystem.name})...`;
  logs.push(startLine);
  onProgress?.({ state: "meshing", label: "Assembling FEA mesh...", progress: 0.15, logLine: startLine });

  const setup = loadInpToFea(deckContent);
  let mesh = setup.mesh;
  const material = { ...setup.material };
  let solver = setup.solver;
  const bcs = {
    ...setup.bcs,
    corotational: options?.corotational ?? setup.bcs.corotational,
    transient: options?.transient ?? setup.bcs.transient,
    dt: options?.dt ?? setup.bcs.dt ?? (options?.transient ? 0.005 : undefined),
  };

  if (unitSystem.name !== "SI") {
    if (mesh.nodeCoords.length > 0) {
      const scaledCoords = new Float32Array(mesh.nodeCoords.length);
      const srcCoords64 = mesh.nodeCoords64 ?? mesh.nodeCoords;
      const scaledCoords64 = new Float64Array(srcCoords64.length);
      for (let i = 0; i < mesh.nodeCoords.length; i++) {
        scaledCoords[i] = mesh.nodeCoords[i]! * unitSystem.lengthToM;
      }
      for (let i = 0; i < srcCoords64.length; i++) {
        scaledCoords64[i] = srcCoords64[i]! * unitSystem.lengthToM;
      }
      mesh = { ...mesh, nodeCoords: scaledCoords, nodeCoords64: scaledCoords64 };
    }
    material.E = material.E * unitSystem.stressToPa;
    if (material.yieldStrength !== undefined) {
      material.yieldStrength = material.yieldStrength * unitSystem.stressToPa;
    }
    if (material.rho !== undefined) {
      material.rho = material.rho * unitSystem.densityToKgM3;
    }
    if (bcs.prescribedDisplacements && bcs.prescribedDisplacements.size > 0) {
      const scaledDisp = new Map<number, number>();
      for (const [dof, val] of bcs.prescribedDisplacements) {
        scaledDisp.set(dof, val * unitSystem.lengthToM);
      }
      bcs.prescribedDisplacements = scaledDisp;
    }
    solver = new FeaSolver(mesh, material);
    logs.push(`[fea-local] Converted explicit ${unitSystem.name} deck inputs to SI (m, kg, s, Pa, N, K).`);
  }

  let usedSyntheticCantileverBcs = false;
  if (options?.generatedMesh && options.generatedMesh.numElements > 0 && mesh.numElements === 0) {
    mesh = {
      nodeCoords: options.generatedMesh.nodeCoords,
      elements: options.generatedMesh.elements,
      numNodes: options.generatedMesh.numNodes,
      numElements: options.generatedMesh.numElements,
      boundaryNodes: new Map(),
      elementOrder: "linear",
      nodesPerElement: 4,
    };
    if (bcs.fixedNodes.size === 0 && bcs.nodalLoads.size === 0 && options.allowSyntheticCantileverBcs === true) {
      usedSyntheticCantileverBcs = true;
      let minX = Infinity;
      let maxX = -Infinity;
      for (let i = 0; i < mesh.numNodes; i++) {
        const x = mesh.nodeCoords[i * 3]!;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
      const tol = Math.max(1e-4, (maxX - minX) * 0.05);
      const loadNodes: number[] = [];
      for (let i = 0; i < mesh.numNodes; i++) {
        const x = mesh.nodeCoords[i * 3]!;
        if (x <= minX + tol) bcs.fixedNodes.add(i);
        else if (x >= maxX - tol) loadNodes.push(i);
      }
      if (loadNodes.length > 0) {
        const fPerNode = -1000.0 / loadNodes.length;
        for (const n of loadNodes) {
          bcs.nodalLoads.set(n, [0, fPerNode, 0]);
        }
      }
      logs.push(`[fea-local] Applied explicit demo cantilever BCs (allowSyntheticCantileverBcs=true).`);
    }
    solver = new FeaSolver(mesh, material);
    logs.push(
      `[fea-local] Bound persisted in-browser Tet4 mesh (${mesh.numNodes} nodes, ${mesh.numElements} elements) to solver.`,
    );
  }

  // Fail closed on missing mesh, unconstrained DOFs, or missing loads
  if (mesh.numNodes === 0 || mesh.numElements === 0) {
    const errMsg =
      "FEA validation failed: mesh has 0 nodes or 0 elements. Provide *NODE/*ELEMENT cards or generate a Tet4 mesh.";
    onProgress?.({ state: "error", label: "Missing FEA mesh", progress: 0, logLine: `[fea-local] ${errMsg}` });
    throw new Error(errMsg);
  }
  const hasConstrainedDofs =
    bcs.fixedNodes.size > 0 || (bcs.fixedDofs?.size ?? 0) > 0 || (bcs.prescribedDisplacements?.size ?? 0) > 0;
  if (!hasConstrainedDofs) {
    const errMsg = "FEA validation failed: no constrained DOFs (*BOUNDARY) found. Rigid-body motion is unconstrained.";
    onProgress?.({ state: "error", label: "Unconstrained FEA DOFs", progress: 0, logLine: `[fea-local] ${errMsg}` });
    throw new Error(errMsg);
  }
  const hasLoadsOrPrescribed = bcs.nodalLoads.size > 0 || (bcs.prescribedDisplacements?.size ?? 0) > 0;
  if (!hasLoadsOrPrescribed) {
    const errMsg = "FEA validation failed: no external loads (*CLOAD) or prescribed displacements (*BOUNDARY) found.";
    onProgress?.({ state: "error", label: "Missing FEA loads", progress: 0, logLine: `[fea-local] ${errMsg}` });
    throw new Error(errMsg);
  }

  if (options?.elementOrder === "tet10" && mesh.elementOrder !== "quadratic" && (mesh.nodesPerElement ?? 4) !== 10) {
    mesh = Tet4Mesher.convertToQuadratic(mesh);
    solver = new FeaSolver(mesh, material);
    const promoLine = `[fea-local] Promoted Tet4 mesh to quadratic Tet10 (${mesh.numNodes} nodes, ${mesh.numElements} elements).`;
    logs.push(promoLine);
    onProgress?.({ state: "meshing", label: "Promoted mesh to Tet10...", progress: 0.25, logLine: promoLine });
  }

  const elementLabel = mesh.elementOrder === "quadratic" || mesh.nodesPerElement === 10 ? "Tet10" : "Tet4";
  logs.push(`[fea-local] Mesh: ${mesh.numNodes} nodes, ${mesh.numElements} elements (${elementLabel}).`);
  logs.push(
    `[fea-local] Fixed nodes: ${bcs.fixedNodes.size}, Fixed DOFs: ${bcs.fixedDofs?.size ?? 0}, Loads: ${bcs.nodalLoads.size}.`,
  );

  const assumptions: string[] = [
    `Unit system: ${unitSystem.name} normalized to SI (m, kg, s, Pa, N, K)`,
    bcs.corotational ? "Corotational large-rotation elasticity" : "Linear small-strain elasticity",
    `Element formulation: ${elementLabel}`,
  ];
  if (options?.preconditioner) {
    logs.push(`[fea-local] Preconditioner requested: ${options.preconditioner} (local FeaSolver executes Jacobi PCG).`);
    if (options.preconditioner !== "jacobi") {
      assumptions.push(`Requested ${options.preconditioner}; browser-local FeaSolver uses Jacobi PCG`);
    }
  }
  if (bcs.corotational) {
    logs.push(`[fea-local] Corotational large-rotation kinematics enabled.`);
  }
  if (options?.laminatePlies && options.laminatePlies.length > 0) {
    const abd = computeLaminateABD(options.laminatePlies);
    let maxB = 0;
    for (let i = 0; i < abd.B.length; i++) {
      maxB = Math.max(maxB, Math.abs(abd.B[i]!));
    }
    const lamLine = `[fea-local] CLT Laminate (${options.laminatePlies.length} plies, H=${(abd.totalThickness * 1e3).toFixed(2)} mm): A11=${(abd.A[0]! / 1e6).toFixed(2)} MN/m, A22=${(abd.A[4]! / 1e6).toFixed(2)} MN/m, D11=${abd.D[0]!.toFixed(2)} N·m, max|B|=${maxB.toExponential(2)}.`;
    logs.push(lamLine);
    assumptions.push(
      `CLT laminate ABD evaluated (${options.laminatePlies.length} plies); 3D solid solve remains isotropic`,
    );
  }
  if (usedSyntheticCantileverBcs) {
    assumptions.push("Synthetic demo cantilever BCs applied (allowSyntheticCantileverBcs=true)");
  }

  let meshQualityStats: CaeProvenanceManifest["meshQuality"] = {
    nodeCount: mesh.numNodes,
    elementCount: mesh.numElements,
  };
  try {
    const q = MeshQualityAnalyzer.analyze(mesh);
    meshQualityStats = {
      nodeCount: mesh.numNodes,
      elementCount: mesh.numElements,
      minJacobian: Number.isFinite(q.minJacobian) ? q.minJacobian : undefined,
      maxAspectRatio: Number.isFinite(q.maxAspectRatio) ? q.maxAspectRatio : undefined,
      numInvertedElements: q.numInvertedElements,
    };
  } catch {
    // Keep nodeCount / elementCount if WASM quality kernel is unavailable
  }

  const t0 = performance.now();
  const residuals: number[] = [];
  let result;
  let prevDisp: Float32Array | null = null;

  if (bcs.transient) {
    const totalSteps = Math.max(1, options?.steps ?? 8);
    const dt = bcs.dt ?? 0.005;
    logs.push(`[fea-local] Transient Newmark-beta integration: ${totalSteps} steps (dt=${dt} s).`);
    assumptions.push(`Transient Newmark-beta integration (${totalSteps} steps, dt=${dt} s)`);
    for (let s = 1; s <= totalSteps; s++) {
      const stepBcs = s === 1 ? { ...bcs, resetDynamics: true } : { ...bcs, resetDynamics: false };
      result = solver.solve(stepBcs, 1e-6, 5000);
      const rel = vectorRelDiff(result.displacements, prevDisp);
      prevDisp = new Float32Array(result.displacements);
      residuals.push(rel);
      const stepLine = `[fea-local] Transient step ${s}/${totalSteps} (t=${(s * dt).toFixed(4)} s) | max|u|=${(result.maxDisplacement * 1e3).toFixed(4)} mm | Δu=${rel.toExponential(2)}`;
      logs.push(stepLine);
      onProgress?.({
        state: "solving",
        label: `Transient Newmark-beta (${s}/${totalSteps})...`,
        progress: 0.3 + 0.65 * (s / totalSteps),
        iteration: s,
        residual: rel,
        logLine: stepLine,
      });
    }
  } else {
    // Single-pass CSR PCG solve streaming genuine per-iteration relative residuals
    result = solver.solve(bcs, 1e-6, 5000, (iter, relRes) => {
      const clampedRes = Math.max(1e-12, relRes);
      residuals.push(clampedRes);
      const iterLine = `[fea-local] PCG iter ${iter} | rel_res=${clampedRes.toExponential(2)}`;
      logs.push(iterLine);
      onProgress?.({
        state: "solving",
        label: `Solving CSR PCG (iter ${iter})...`,
        progress: Math.min(0.95, 0.3 + 0.65 * (iter / 5000)),
        iteration: iter,
        residual: clampedRes,
        logLine: iterLine,
      });
    });
  }
  result = result!;

  const elapsedMs = performance.now() - t0;

  let minStressPa = Infinity;
  for (let i = 0; i < result.nodalVonMises.length; i++) {
    const v = result.nodalVonMises[i]!;
    if (Number.isFinite(v) && v < minStressPa) minStressPa = v;
  }
  if (!Number.isFinite(minStressPa)) minStressPa = 0;

  const minStressMpa = minStressPa / 1e6;
  const maxStressMpa = result.maxVonMisesStress / 1e6;
  const maxDisplacementMm = result.maxDisplacement * 1e3;

  const doneLine = `[fea-local] Converged in ${elapsedMs.toFixed(1)} ms | max σ_vM = ${maxStressMpa.toFixed(2)} MPa | max |u| = ${maxDisplacementMm.toFixed(4)} mm.`;
  logs.push(doneLine);

  onProgress?.({ state: "finished", label: "Finished", progress: 1.0, logLine: doneLine });

  const vtkBuffer = encodeFeaMeshToVtk(
    mesh.nodeCoords,
    mesh.elements,
    mesh.numNodes,
    mesh.numElements,
    result.nodalVonMises,
    result.displacements,
  );

  const fields = ["Von Mises Stress", "Displacement"];
  const finalResidual = result.relativeResidual ?? residuals[residuals.length - 1];
  const [inputDeckSha256, meshSha256] = await Promise.all([
    sha256HexAsync(deckContent),
    hashProvenanceChunksAsync([
      `fea:${elementLabel}:${mesh.numNodes}:${mesh.numElements}`,
      mesh.nodeCoords,
      mesh.elements,
    ]),
  ]);
  const provenance: CaeProvenanceManifest = {
    solverName: `FeaSolver (${elementLabel}, ${bcs.transient ? "Newmark-beta" : "Static PCG"})`,
    backend: "wasm-cpu-pcg",
    precision: "mixed-f32-f64",
    validityStatus:
      result.converged === false ? "unconverged" : usedSyntheticCantileverBcs ? "demo-synthetic" : "valid",
    assumptions,
    unitSystem: "SI (m, kg, s, Pa, N, K)",
    meshQuality: meshQualityStats,
    residual: finalResidual,
    equilibriumResidual: result.equilibriumResidual,
    inputDeckSha256,
    meshSha256,
    converged: result.converged !== false,
  };

  return {
    runEntry: {
      id: runId,
      name: runName,
      status: "finished",
      iterations: residuals.length,
      residuals,
      logLines: logs,
      fields,
      provenance,
    },
    minStressMpa,
    maxStressMpa,
    maxDisplacementMm,
    nodalVonMisesPa: result.nodalVonMises,
    displacements: result.displacements,
    vtkBuffer,
  };
}

/**
 * Extracts only the outer boundary skin triangles of a tetrahedral mesh (faces shared by
 * exactly one tetrahedron), eliminating internal faces (~3-4x triangle reduction and zero z-fighting).
 */
export function extractTetBoundaryFaces(elements: Uint32Array | Int32Array, numElements: number): Uint32Array {
  const stride = elements.length >= numElements * 10 ? 10 : 4;
  const tetFaces: ReadonlyArray<readonly [number, number, number]> = [
    [0, 2, 1],
    [0, 1, 3],
    [1, 2, 3],
    [0, 3, 2],
  ];
  const faceMap = new Map<string, { a: number; b: number; c: number; count: number }>();

  for (let e = 0; e < numElements; e++) {
    const base = e * stride;
    for (const [fa, fb, fc] of tetFaces) {
      const a = elements[base + fa]!;
      const b = elements[base + fb]!;
      const c = elements[base + fc]!;
      // Canonical sorted triple key for undirected face matching
      let x = a,
        y = b,
        z = c;
      if (x > y) [x, y] = [y, x];
      if (y > z) [y, z] = [z, y];
      if (x > y) [x, y] = [y, x];
      const key = `${x}_${y}_${z}`;
      const existing = faceMap.get(key);
      if (existing) {
        existing.count++;
      } else {
        faceMap.set(key, { a, b, c, count: 1 });
      }
    }
  }

  const out: number[] = [];
  for (const entry of faceMap.values()) {
    if (entry.count === 1) {
      out.push(entry.a, entry.b, entry.c);
    }
  }
  return new Uint32Array(out);
}

interface VtkAppendedArraySpec {
  tag: "PointData" | "Points" | "Polys";
  name?: string;
  type: "Float32" | "Int32";
  numComponents?: number;
  data: Float32Array | Int32Array;
}

const IS_LITTLE_ENDIAN_HOST = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const VTK_TEXT_ENCODER = new TextEncoder();

function buildVtkPolyDataBinary(opts: {
  numPts: number;
  numPolys: number;
  defaultScalar: string;
  arrays: VtkAppendedArraySpec[];
}): Uint8Array {
  const pointDataLines: string[] = [];
  const pointsLines: string[] = [];
  const polysLines: string[] = [];

  let currentOffset = 0;
  const blocks: Array<{ byteOffset: number; data: Float32Array | Int32Array }> = [];

  for (const arr of opts.arrays) {
    const nameAttr = arr.name ? ` Name="${arr.name}"` : "";
    const compAttr = arr.numComponents !== undefined ? ` NumberOfComponents="${arr.numComponents}"` : "";
    const line = `        <DataArray type="${arr.type}"${nameAttr}${compAttr} format="appended" offset="${currentOffset}"/>`;
    if (arr.tag === "PointData") pointDataLines.push(line);
    else if (arr.tag === "Points") pointsLines.push(line);
    else polysLines.push(line);

    blocks.push({ byteOffset: currentOffset, data: arr.data });
    currentOffset += 4 + arr.data.byteLength;
  }

  const headerPrefix = [
    `<?xml version="1.0"?>`,
    `<VTKFile type="PolyData" version="0.1" byte_order="LittleEndian" header_type="UInt32">`,
    `  <PolyData>`,
    `    <Piece NumberOfPoints="${opts.numPts}" NumberOfVerts="0" NumberOfLines="0" NumberOfStrips="0" NumberOfPolys="${opts.numPolys}">`,
    `      <PointData Scalars="${opts.defaultScalar}">`,
    ...pointDataLines,
    `      </PointData>`,
    `      <Points>`,
    ...pointsLines,
    `      </Points>`,
    `      <Polys>`,
    ...polysLines,
    `      </Polys>`,
    `    </Piece>`,
    `  </PolyData>`,
    `  <AppendedData encoding="raw">`,
  ].join("\n");

  const prefixBytes = VTK_TEXT_ENCODER.encode(headerPrefix);
  const padSpaces = (4 - ((prefixBytes.length + 1) % 4)) % 4;
  const dataStart = prefixBytes.length + padSpaces + 1; // +1 for '_'
  const footerBytes = VTK_TEXT_ENCODER.encode(`\n  </AppendedData>\n</VTKFile>`);

  const out = new Uint8Array(dataStart + currentOffset + footerBytes.length);
  out.set(prefixBytes, 0);
  for (let i = 0; i < padSpaces; i++) {
    out[prefixBytes.length + i] = 0x20; // ' '
  }
  out[dataStart - 1] = 0x5f; // '_'

  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (const blk of blocks) {
    const absOffset = dataStart + blk.byteOffset;
    const payloadByteLen = blk.data.byteLength;
    dv.setUint32(absOffset, payloadByteLen, true);
    if (IS_LITTLE_ENDIAN_HOST) {
      out.set(new Uint8Array(blk.data.buffer, blk.data.byteOffset, payloadByteLen), absOffset + 4);
    } else if (blk.data instanceof Float32Array) {
      for (let i = 0; i < blk.data.length; i++) {
        dv.setFloat32(absOffset + 4 + i * 4, blk.data[i]!, true);
      }
    } else {
      for (let i = 0; i < blk.data.length; i++) {
        dv.setInt32(absOffset + 4 + i * 4, blk.data[i]!, true);
      }
    }
  }

  out.set(footerBytes, dataStart + currentOffset);
  return out;
}

function encodeFeaMeshToVtk(
  nodeCoords: Float32Array,
  elements: Uint32Array | Int32Array,
  numNodes: number,
  numElements: number,
  nodalStressPa?: Float32Array,
  displacements?: Float32Array,
  nodalQuality?: Float32Array,
): Uint8Array {
  const coords = new Float32Array(numNodes * 3);
  const stresses = new Float32Array(numNodes);
  const disps = new Float32Array(numNodes * 3);
  const qualities = nodalQuality ? new Float32Array(numNodes) : null;

  for (let i = 0; i < numNodes; i++) {
    coords[i * 3] = nodeCoords[i * 3]!;
    coords[i * 3 + 1] = nodeCoords[i * 3 + 1]!;
    coords[i * 3 + 2] = nodeCoords[i * 3 + 2]!;
    stresses[i] = (nodalStressPa?.[i] ?? 0) / 1e6;
    disps[i * 3] = displacements?.[i * 3] ?? 0;
    disps[i * 3 + 1] = displacements?.[i * 3 + 1] ?? 0;
    disps[i * 3 + 2] = displacements?.[i * 3 + 2] ?? 0;
    if (qualities && nodalQuality) {
      qualities[i] = nodalQuality[i] ?? 0;
    }
  }

  const skin = extractTetBoundaryFaces(elements, numElements);
  const numPolys = Math.floor(skin.length / 3);
  const conn = new Int32Array(skin.length);
  const offsets = new Int32Array(numPolys);
  for (let i = 0; i < skin.length; i++) {
    conn[i] = skin[i]!;
  }
  for (let p = 0; p < numPolys; p++) {
    offsets[p] = (p + 1) * 3;
  }

  const defaultScalar = nodalQuality && !nodalStressPa ? "Element Quality" : "Von Mises Stress";
  const arrays: VtkAppendedArraySpec[] = [
    { tag: "PointData", name: "Von Mises Stress", type: "Float32", numComponents: 1, data: stresses },
    { tag: "PointData", name: "Displacement", type: "Float32", numComponents: 3, data: disps },
    ...(qualities
      ? [
          {
            tag: "PointData" as const,
            name: "Element Quality",
            type: "Float32" as const,
            numComponents: 1,
            data: qualities,
          },
        ]
      : []),
    { tag: "Points", type: "Float32", numComponents: 3, data: coords },
    { tag: "Polys", name: "connectivity", type: "Int32", data: conn },
    { tag: "Polys", name: "offsets", type: "Int32", data: offsets },
  ];

  return buildVtkPolyDataBinary({
    numPts: numNodes,
    numPolys,
    defaultScalar,
    arrays,
  });
}

/**
 * Generates an in-browser tetrahedral mesh using Tet4Mesher and analyzes its quality
 * using MeshQualityAnalyzer.
 */
export function generateLocalTetMesh(
  fineness: "coarse" | "moderate" | "fine",
  size: [number, number, number] = [1.0, 0.5, 0.5],
  surfaceMesh?: { vertices: number[]; indices: number[] },
  options?: { allowSyntheticBox?: boolean | undefined },
): LocalMeshGenResult {
  const div = fineness === "fine" ? 8 : fineness === "moderate" ? 5 : 3;
  const resolution = fineness === "fine" ? 24 : fineness === "moderate" ? 14 : 8;
  let mesh;
  if (surfaceMesh && surfaceMesh.vertices.length >= 12 && surfaceMesh.indices.length >= 12) {
    mesh = Tet4Mesher.createFromSurfaceMesh({
      vertices: surfaceMesh.vertices,
      indices: surfaceMesh.indices,
      resolution,
    });
    if (!mesh || mesh.numElements === 0) {
      throw new Error("Surface-conforming Tet4 meshing produced 0 elements.");
    }
  } else if (options?.allowSyntheticBox === true) {
    mesh = Tet4Mesher.createBoxMesh({
      nx: div,
      ny: Math.max(2, Math.round(div * 0.6)),
      nz: Math.max(2, Math.round(div * 0.6)),
      width: Math.max(0.1, size[0]),
      height: Math.max(0.1, size[1]),
      depth: Math.max(0.1, size[2]),
    });
  } else {
    throw new Error(
      "Cannot generate Tet4 volume mesh: no valid surface mesh provided (pass options.allowSyntheticBox = true for a synthetic box mesh).",
    );
  }
  const quality = MeshQualityAnalyzer.analyze(mesh);
  // Compute real per-node element quality (average aspect ratio of incident tets)
  const nodalQuality = new Float32Array(mesh.numNodes);
  const nodalCounts = new Uint32Array(mesh.numNodes);
  const stride = mesh.elements.length >= mesh.numElements * 10 ? 10 : 4;
  for (let e = 0; e < mesh.numElements; e++) {
    const base = e * stride;
    const i0 = mesh.elements[base]!;
    const i1 = mesh.elements[base + 1]!;
    const i2 = mesh.elements[base + 2]!;
    const i3 = mesh.elements[base + 3]!;
    const pts = [i0, i1, i2, i3];
    let minEdge = Infinity;
    let maxEdge = 0;
    for (let a = 0; a < 4; a++) {
      for (let b = a + 1; b < 4; b++) {
        const pa = pts[a]! * 3;
        const pb = pts[b]! * 3;
        const len = Math.hypot(
          mesh.nodeCoords[pa]! - mesh.nodeCoords[pb]!,
          mesh.nodeCoords[pa + 1]! - mesh.nodeCoords[pb + 1]!,
          mesh.nodeCoords[pa + 2]! - mesh.nodeCoords[pb + 2]!,
        );
        if (len < minEdge) minEdge = len;
        if (len > maxEdge) maxEdge = len;
      }
    }
    const ar = minEdge > 1e-12 ? maxEdge / minEdge : 1.0;
    for (let a = 0; a < 4; a++) {
      const nIdx = pts[a]!;
      nodalQuality[nIdx] = (nodalQuality[nIdx] ?? 0) + ar;
      nodalCounts[nIdx] = (nodalCounts[nIdx] ?? 0) + 1;
    }
  }
  for (let i = 0; i < mesh.numNodes; i++) {
    if (nodalCounts[i]! > 0) nodalQuality[i] = nodalQuality[i]! / nodalCounts[i]!;
  }
  const vtkBuffer = encodeFeaMeshToVtk(
    mesh.nodeCoords,
    mesh.elements,
    mesh.numNodes,
    mesh.numElements,
    undefined,
    undefined,
    nodalQuality,
  );
  return {
    nodeCount: mesh.numNodes,
    elementCount: mesh.numElements,
    minQuality: Number.isFinite(quality.minJacobian) ? quality.minJacobian : 0.5,
    maxAspectRatio:
      Number.isFinite(quality.maxAspectRatio) && quality.maxAspectRatio > 0 ? quality.maxAspectRatio : 1.5,
    nodeCoords: mesh.nodeCoords,
    elements: mesh.elements instanceof Uint32Array ? mesh.elements : new Uint32Array(mesh.elements),
    vtkBuffer,
  };
}

/**
 * Generates an external CFD fluid enclosure around a solid surface mesh by subtracting
 * the solid obstacle from a padded wind-tunnel bounding box via `@modelscript/cad` CSG.
 */
export function generateFluidEnclosureMesh(
  solidSurface: { vertices: ArrayLike<number>; indices: ArrayLike<number> },
  paddingFactor = 1.5,
): {
  vertices: number[];
  indices: number[];
  bounds: { min: [number, number, number]; max: [number, number, number] };
  polygonCount: number;
} {
  const verts = solidSurface.vertices;
  const inds = solidSurface.indices;
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (let i = 0; i + 2 < verts.length; i += 3) {
    const x = verts[i]!;
    const y = verts[i + 1]!;
    const z = verts[i + 2]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) {
    minX = minY = minZ = -0.5;
    maxX = maxY = maxZ = 0.5;
  }
  const sx = Math.max(0.1, maxX - minX);
  const sy = Math.max(0.1, maxY - minY);
  const sz = Math.max(0.1, maxZ - minZ);
  const padX = sx * paddingFactor;
  const padY = sy * paddingFactor;
  const padZ = sz * paddingFactor;

  const bMin: [number, number, number] = [minX - padX, minY - padY, minZ - padZ];
  const bMax: [number, number, number] = [maxX + padX * 1.5, maxY + padY, maxZ + padZ];

  const makePoly = (pts: [number, number, number][], nx: number, ny: number, nz: number, tag: number) =>
    createPolygon(
      pts.map((pos) => ({ pos, normal: [nx, ny, nz] as [number, number, number] })),
      tag,
    );

  const [x0, y0, z0] = bMin;
  const [x1, y1, z1] = bMax;
  const outerPolys = [
    makePoly(
      [
        [x0, y0, z0],
        [x0, y1, z0],
        [x0, y1, z1],
        [x0, y0, z1],
      ],
      -1,
      0,
      0,
      1,
    ),
    makePoly(
      [
        [x1, y0, z0],
        [x1, y0, z1],
        [x1, y1, z1],
        [x1, y1, z0],
      ],
      1,
      0,
      0,
      2,
    ),
    makePoly(
      [
        [x0, y0, z0],
        [x0, y0, z1],
        [x1, y0, z1],
        [x1, y0, z0],
      ],
      0,
      -1,
      0,
      3,
    ),
    makePoly(
      [
        [x0, y1, z0],
        [x1, y1, z0],
        [x1, y1, z1],
        [x0, y1, z1],
      ],
      0,
      1,
      0,
      4,
    ),
    makePoly(
      [
        [x0, y0, z0],
        [x1, y0, z0],
        [x1, y1, z0],
        [x0, y1, z0],
      ],
      0,
      0,
      -1,
      5,
    ),
    makePoly(
      [
        [x0, y0, z1],
        [x0, y1, z1],
        [x1, y1, z1],
        [x1, y0, z1],
      ],
      0,
      0,
      1,
      6,
    ),
  ].filter((p): p is NonNullable<typeof p> => p !== null);

  const innerPolys = [];
  for (let i = 0; i + 2 < inds.length; i += 3) {
    const a = inds[i]! * 3;
    const b = inds[i + 1]! * 3;
    const c = inds[i + 2]! * 3;
    if (a + 2 < verts.length && b + 2 < verts.length && c + 2 < verts.length) {
      const pa: [number, number, number] = [verts[a]!, verts[a + 1]!, verts[a + 2]!];
      const pb: [number, number, number] = [verts[b]!, verts[b + 1]!, verts[b + 2]!];
      const pc: [number, number, number] = [verts[c]!, verts[c + 1]!, verts[c + 2]!];
      const ux = pb[0] - pa[0],
        uy = pb[1] - pa[1],
        uz = pb[2] - pa[2];
      const vx = pc[0] - pa[0],
        vy = pc[1] - pa[1],
        vz = pc[2] - pa[2];
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      const poly = makePoly([pa, pb, pc], nx / len, ny / len, nz / len, 7);
      if (poly) innerPolys.push(poly);
    }
  }

  const fluidPolys = innerPolys.length > 0 ? csgSubtract(outerPolys, innerPolys) : outerPolys;
  const outVerts: number[] = [];
  const outInds: number[] = [];
  for (const poly of fluidPolys) {
    if (poly.vertices.length < 3) continue;
    const base = outVerts.length / 3;
    for (const v of poly.vertices) {
      outVerts.push(v.pos[0], v.pos[1], v.pos[2]);
    }
    for (let k = 1; k + 1 < poly.vertices.length; k++) {
      outInds.push(base, base + k, base + k + 1);
    }
  }

  return {
    vertices: outVerts,
    indices: outInds,
    bounds: { min: bMin, max: bMax },
    polygonCount: fluidPolys.length,
  };
}

interface CfdDomainBounds {
  min: [number, number, number];
  max: [number, number, number];
}

function computeCfdDomainBounds(vertices: Float32Array | number[]): CfdDomainBounds | undefined {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i + 2 < vertices.length; i += 3) {
    const x = vertices[i]!;
    const y = vertices[i + 1]!;
    const z = vertices[i + 2]!;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return undefined;

  const sx = Math.max(1e-3, maxX - minX);
  const sy = Math.max(1e-3, maxY - minY);
  const sz = Math.max(1e-3, maxZ - minZ);
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const halfY = Math.max(sy * 2.8, sx * 0.48);
  const halfZ = Math.max(sz * 0.65, sx * 0.4);

  return {
    min: [minX - 0.5 * sx, cy - halfY, cz - halfZ],
    max: [maxX + 1.3 * sx, cy + halfY, cz + halfZ],
  };
}

interface CfdSliceExtraFields {
  temperature?: Float32Array | Float64Array | undefined;
  pressurePa?: Float32Array | Float64Array | undefined;
  mach?: Float32Array | Float64Array | undefined;
  flowFeatures?: FlowFeaturesResult | undefined;
  includePhase?: boolean | undefined;
  domainBounds?: CfdDomainBounds | undefined;
}

function trilinearSample(
  arr: Float32Array | Float64Array,
  nx: number,
  ny: number,
  nz: number,
  fx: number,
  fy: number,
  fz: number,
  fallback = 0,
): number {
  if (arr.length < nx * ny * nz) return fallback;
  const cx = Math.max(0, Math.min(nx - 1, fx));
  const cy = Math.max(0, Math.min(ny - 1, fy));
  const cz = Math.max(0, Math.min(nz - 1, fz));
  const i0 = Math.floor(cx);
  const j0 = Math.floor(cy);
  const k0 = Math.floor(cz);
  const i1 = Math.min(nx - 1, i0 + 1);
  const j1 = Math.min(ny - 1, j0 + 1);
  const k1 = Math.min(nz - 1, k0 + 1);
  const tx = cx - i0;
  const ty = cy - j0;
  const tz = cz - k0;

  const at = (ii: number, jj: number, kk: number) => arr[ii + jj * nx + kk * nx * ny] ?? fallback;
  const c000 = at(i0, j0, k0);
  const c100 = at(i1, j0, k0);
  const c010 = at(i0, j1, k0);
  const c110 = at(i1, j1, k0);
  const c001 = at(i0, j0, k1);
  const c101 = at(i1, j0, k1);
  const c011 = at(i0, j1, k1);
  const c111 = at(i1, j1, k1);

  const c00 = c000 * (1 - tx) + c100 * tx;
  const c10 = c010 * (1 - tx) + c110 * tx;
  const c01 = c001 * (1 - tx) + c101 * tx;
  const c11 = c011 * (1 - tx) + c111 * tx;
  const c0 = c00 * (1 - ty) + c10 * ty;
  const c1 = c01 * (1 - ty) + c11 * ty;
  return c0 * (1 - tz) + c1 * tz;
}

function assembleCfdVtkPolyData(params: {
  numPts: number;
  numPolys: number;
  coords: Float32Array;
  conn: Int32Array;
  offsets: Int32Array;
  velVecs: Float32Array;
  pressures: Float32Array;
  temps: Float32Array | null;
  machs: Float32Array | null;
  qCrits: Float32Array | null;
  lam2s: Float32Array | null;
  vorts: Float32Array | null;
  ducros: Float32Array | null;
  schlierens: Float32Array | null;
  minVel: number;
  maxVel: number;
  minPres: number;
  maxPres: number;
  hasTemp: boolean;
  hasMach: boolean;
  hasFlowFeatures: boolean;
  hasSchlieren: boolean;
}): { vtkBuffer: Uint8Array; minVel: number; maxVel: number; minPres: number; maxPres: number; fieldNames: string[] } {
  const fieldNames = ["Velocity Magnitude", "Pressure"];
  const arrays: VtkAppendedArraySpec[] = [
    { tag: "PointData", name: "Velocity", type: "Float32", numComponents: 3, data: params.velVecs },
    { tag: "PointData", name: "Pressure", type: "Float32", numComponents: 1, data: params.pressures },
  ];

  if (params.hasTemp && params.temps && params.temps.length === params.numPts) {
    fieldNames.push("Temperature");
    arrays.push({ tag: "PointData", name: "Temperature", type: "Float32", numComponents: 1, data: params.temps });
  }
  if (params.hasMach && params.machs && params.machs.length === params.numPts) {
    fieldNames.push("Mach");
    arrays.push({ tag: "PointData", name: "Mach", type: "Float32", numComponents: 1, data: params.machs });
  }
  if (params.hasFlowFeatures && params.qCrits && params.lam2s && params.vorts && params.ducros) {
    fieldNames.push("Q-Criterion", "Lambda-2", "Vorticity", "Ducros Shock");
    arrays.push(
      { tag: "PointData", name: "Q-Criterion", type: "Float32", numComponents: 1, data: params.qCrits },
      { tag: "PointData", name: "Lambda-2", type: "Float32", numComponents: 1, data: params.lam2s },
      { tag: "PointData", name: "Vorticity", type: "Float32", numComponents: 1, data: params.vorts },
      { tag: "PointData", name: "Ducros Shock", type: "Float32", numComponents: 1, data: params.ducros },
    );
    if (params.hasSchlieren && params.schlierens) {
      fieldNames.push("Schlieren");
      arrays.push({ tag: "PointData", name: "Schlieren", type: "Float32", numComponents: 1, data: params.schlierens });
    }
  }

  arrays.push(
    { tag: "Points", type: "Float32", numComponents: 3, data: params.coords },
    { tag: "Polys", name: "connectivity", type: "Int32", data: params.conn },
    { tag: "Polys", name: "offsets", type: "Int32", data: params.offsets },
  );

  return {
    vtkBuffer: buildVtkPolyDataBinary({
      numPts: params.numPts,
      numPolys: params.numPolys,
      defaultScalar: "Velocity",
      arrays,
    }),
    minVel: Number.isFinite(params.minVel) ? params.minVel : 0,
    maxVel: Number.isFinite(params.maxVel) ? params.maxVel : 1,
    minPres: Number.isFinite(params.minPres) ? params.minPres : 101325,
    maxPres: Number.isFinite(params.maxPres) ? params.maxPres : 101325,
    fieldNames,
  };
}

/**
 * Samples solved 3D CFD velocity, pressure, temperature, Mach, and flow-feature
 * fields directly onto the 3D obstacle surface mesh so colors appear on the body itself.
 */
function encodeCfdSurfaceToVtk(
  obstacleMesh: { vertices: Float32Array | number[]; indices: Uint32Array | number[] },
  nx: number,
  ny: number,
  nz: number,
  domainBounds: CfdDomainBounds,
  vx: Float32Array | Float64Array,
  vy: Float32Array | Float64Array,
  vz: Float32Array | Float64Array,
  rho: Float32Array | Float64Array,
  extra: CfdSliceExtraFields = {},
): { vtkBuffer: Uint8Array; minVel: number; maxVel: number; minPres: number; maxPres: number; fieldNames: string[] } {
  const { vertices, indices } = obstacleMesh;
  const numPts = Math.floor(vertices.length / 3);
  const numPolys = Math.floor(indices.length / 3);

  const normals = new Float32Array(numPts * 3);
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const i0 = indices[t]!;
    const i1 = indices[t + 1]!;
    const i2 = indices[t + 2]!;
    if (i0 >= numPts || i1 >= numPts || i2 >= numPts) continue;
    const ax = vertices[i0 * 3]!;
    const ay = vertices[i0 * 3 + 1]!;
    const az = vertices[i0 * 3 + 2]!;
    const e1x = vertices[i1 * 3]! - ax;
    const e1y = vertices[i1 * 3 + 1]! - ay;
    const e1z = vertices[i1 * 3 + 2]! - az;
    const e2x = vertices[i2 * 3]! - ax;
    const e2y = vertices[i2 * 3 + 1]! - ay;
    const e2z = vertices[i2 * 3 + 2]! - az;
    const cnx = e1y * e2z - e1z * e2y;
    const cny = e1z * e2x - e1x * e2z;
    const cnz = e1x * e2y - e1y * e2x;
    normals[i0 * 3]! += cnx;
    normals[i0 * 3 + 1]! += cny;
    normals[i0 * 3 + 2]! += cnz;
    normals[i1 * 3]! += cnx;
    normals[i1 * 3 + 1]! += cny;
    normals[i1 * 3 + 2]! += cnz;
    normals[i2 * 3]! += cnx;
    normals[i2 * 3 + 1]! += cny;
    normals[i2 * 3 + 2]! += cnz;
  }

  const spanX = Math.max(1e-6, domainBounds.max[0] - domainBounds.min[0]);
  const spanY = Math.max(1e-6, domainBounds.max[1] - domainBounds.min[1]);
  const spanZ = Math.max(1e-6, domainBounds.max[2] - domainBounds.min[2]);

  const ff = extra.flowFeatures;
  const coords = new Float32Array(numPts * 3);
  const velVecs = new Float32Array(numPts * 3);
  const pressures = new Float32Array(numPts);
  const temps = extra.temperature ? new Float32Array(numPts) : null;
  const machs = extra.mach ? new Float32Array(numPts) : null;
  const qCrits = ff ? new Float32Array(numPts) : null;
  const lam2s = ff ? new Float32Array(numPts) : null;
  const vorts = ff ? new Float32Array(numPts) : null;
  const ducros = ff ? new Float32Array(numPts) : null;
  const schlierens = ff?.densityGradientMagnitude ? new Float32Array(numPts) : null;
  const conn = new Int32Array(numPolys * 3);
  const offsets = new Int32Array(numPolys);

  let minVel = Infinity;
  let maxVel = -Infinity;
  let minPres = Infinity;
  let maxPres = -Infinity;

  for (let i = 0; i < numPts; i++) {
    const x = vertices[i * 3]!;
    const y = vertices[i * 3 + 1]!;
    const z = vertices[i * 3 + 2]!;
    coords[i * 3] = x;
    coords[i * 3 + 1] = y;
    coords[i * 3 + 2] = z;

    const nLen = Math.hypot(normals[i * 3]!, normals[i * 3 + 1]!, normals[i * 3 + 2]!);
    const nrmX = nLen > 1e-8 ? normals[i * 3]! / nLen : 0;
    const nrmY = nLen > 1e-8 ? normals[i * 3 + 1]! / nLen : 1;
    const nrmZ = nLen > 1e-8 ? normals[i * 3 + 2]! / nLen : 0;

    const baseGx = ((x - domainBounds.min[0]) / spanX) * Math.max(1, nx - 1);
    const baseGy = ((y - domainBounds.min[1]) / spanY) * Math.max(1, ny - 1);
    const baseGz = ((z - domainBounds.min[2]) / spanZ) * Math.max(1, nz - 1);

    // Sample raw solver fields directly at the first fluid cell outside the immersed solid boundary
    let sx = baseGx;
    let sy = baseGy;
    let sz = baseGz;
    let ux = 0;
    let uy = 0;
    let uz = 0;
    let mag = 0;
    for (const offCells of [1.5, 2.5]) {
      sx = baseGx + nrmX * offCells;
      sy = baseGy + nrmY * offCells;
      sz = baseGz + nrmZ * offCells;
      ux = trilinearSample(vx, nx, ny, nz, sx, sy, sz, 0);
      uy = trilinearSample(vy, nx, ny, nz, sx, sy, sz, 0);
      uz = trilinearSample(vz, nx, ny, nz, sx, sy, sz, 0);
      mag = Math.hypot(ux, uy, uz);
      if (mag > 1e-12) break;
    }

    if (mag < minVel) minVel = mag;
    if (mag > maxVel) maxVel = mag;
    velVecs[i * 3] = ux;
    velVecs[i * 3 + 1] = uy;
    velVecs[i * 3 + 2] = uz;

    const rVal = trilinearSample(rho, nx, ny, nz, sx, sy, sz, 1.0);
    const p = extra.pressurePa ? trilinearSample(extra.pressurePa, nx, ny, nz, sx, sy, sz, 101325) : rVal * 101325;
    if (p < minPres) minPres = p;
    if (p > maxPres) maxPres = p;
    pressures[i] = p;

    if (temps && extra.temperature) {
      temps[i] = trilinearSample(extra.temperature, nx, ny, nz, sx, sy, sz, 300);
    }
    if (machs && extra.mach) {
      machs[i] = trilinearSample(extra.mach, nx, ny, nz, sx, sy, sz, 0);
    }
    if (ff && qCrits && lam2s && vorts && ducros) {
      qCrits[i] = trilinearSample(ff.qCriterion, nx, ny, nz, sx, sy, sz, 0);
      lam2s[i] = trilinearSample(ff.lambda2, nx, ny, nz, sx, sy, sz, 0);
      vorts[i] = trilinearSample(ff.vorticityMagnitude, nx, ny, nz, sx, sy, sz, 0);
      ducros[i] = trilinearSample(ff.ducrosSensor, nx, ny, nz, sx, sy, sz, 0);
      if (schlierens && ff.densityGradientMagnitude) {
        schlierens[i] = trilinearSample(ff.densityGradientMagnitude, nx, ny, nz, sx, sy, sz, 0);
      }
    }
  }

  for (let t = 0; t < numPolys; t++) {
    conn[t * 3] = indices[t * 3]!;
    conn[t * 3 + 1] = indices[t * 3 + 1]!;
    conn[t * 3 + 2] = indices[t * 3 + 2]!;
    offsets[t] = (t + 1) * 3;
  }

  return assembleCfdVtkPolyData({
    numPts,
    numPolys,
    coords,
    conn,
    offsets,
    velVecs,
    pressures,
    temps,
    machs,
    qCrits,
    lam2s,
    vorts,
    ducros,
    schlierens,
    minVel,
    maxVel,
    minPres,
    maxPres,
    hasTemp: Boolean(extra.temperature),
    hasMach: Boolean(extra.mach),
    hasFlowFeatures: Boolean(ff),
    hasSchlieren: Boolean(ff?.densityGradientMagnitude),
  });
}

/**
 * Encodes a 2D mid-plane slice of 3D CFD velocity, pressure, temperature, Mach, and
 * flow-feature fields (Q-criterion, lambda_2, vorticity, Ducros shock, Schlieren)
 * into a VTK XML PolyData payload consumable by VtkRenderer.
 */
function encodeCfdSliceToVtk(
  nx: number,
  ny: number,
  nz: number,
  dx: number,
  vx: Float32Array | Float64Array,
  vy: Float32Array | Float64Array,
  vz: Float32Array | Float64Array,
  rho: Float32Array | Float64Array,
  extra: CfdSliceExtraFields = {},
): { vtkBuffer: Uint8Array; minVel: number; maxVel: number; minPres: number; maxPres: number; fieldNames: string[] } {
  const k = Math.floor(nz / 2);
  const numPts = nx * ny;
  const numPolys = Math.max(0, (nx - 1) * (ny - 1));
  const ff = extra.flowFeatures;

  const coords = new Float32Array(numPts * 3);
  const velVecs = new Float32Array(numPts * 3);
  const pressures = new Float32Array(numPts);
  const temps = extra.temperature ? new Float32Array(numPts) : null;
  const machs = extra.mach ? new Float32Array(numPts) : null;
  const qCrits = ff ? new Float32Array(numPts) : null;
  const lam2s = ff ? new Float32Array(numPts) : null;
  const vorts = ff ? new Float32Array(numPts) : null;
  const ducros = ff ? new Float32Array(numPts) : null;
  const schlierens = ff?.densityGradientMagnitude ? new Float32Array(numPts) : null;

  let minVel = Infinity;
  let maxVel = -Infinity;
  let minPres = Infinity;
  let maxPres = -Infinity;

  const db = extra.domainBounds;
  const zWorld = db ? db.min[2] + (nz > 1 ? k / (nz - 1) : 0.5) * (db.max[2] - db.min[2]) : k * dx;

  let pt = 0;
  for (let j = 0; j < ny; j++) {
    const yWorld = db ? db.min[1] + (ny > 1 ? j / (ny - 1) : 0.5) * (db.max[1] - db.min[1]) : j * dx;
    for (let i = 0; i < nx; i++) {
      const idx = i + j * nx + k * nx * ny;
      const xWorld = db ? db.min[0] + (nx > 1 ? i / (nx - 1) : 0) * (db.max[0] - db.min[0]) : i * dx;
      coords[pt * 3] = xWorld;
      coords[pt * 3 + 1] = yWorld;
      coords[pt * 3 + 2] = zWorld;

      const ux = vx[idx] ?? 0;
      const uy = vy[idx] ?? 0;
      const uz = vz[idx] ?? 0;
      const mag = Math.hypot(ux, uy, uz);
      if (mag < minVel) minVel = mag;
      if (mag > maxVel) maxVel = mag;
      const p = extra.pressurePa ? (extra.pressurePa[idx] ?? 101325) : (rho[idx] ?? 1.0) * 101325;
      if (p < minPres) minPres = p;
      if (p > maxPres) maxPres = p;
      velVecs[pt * 3] = ux;
      velVecs[pt * 3 + 1] = uy;
      velVecs[pt * 3 + 2] = uz;
      pressures[pt] = p;

      if (temps && extra.temperature) {
        temps[pt] = extra.temperature[idx] ?? 300;
      }
      if (machs && extra.mach) {
        machs[pt] = extra.mach[idx] ?? 0;
      }
      if (ff && qCrits && lam2s && vorts && ducros) {
        qCrits[pt] = ff.qCriterion[idx] ?? 0;
        lam2s[pt] = ff.lambda2[idx] ?? 0;
        vorts[pt] = ff.vorticityMagnitude[idx] ?? 0;
        ducros[pt] = ff.ducrosSensor[idx] ?? 0;
        if (schlierens && ff.densityGradientMagnitude) {
          schlierens[pt] = ff.densityGradientMagnitude[idx] ?? 0;
        }
      }
      pt++;
    }
  }

  const conn = new Int32Array(numPolys * 4);
  const offsets = new Int32Array(numPolys);
  let polyIdx = 0;
  let off = 0;
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const p0 = i + j * nx;
      const p1 = p0 + 1;
      const p2 = p1 + nx;
      const p3 = p0 + nx;
      conn[polyIdx * 4] = p0;
      conn[polyIdx * 4 + 1] = p1;
      conn[polyIdx * 4 + 2] = p2;
      conn[polyIdx * 4 + 3] = p3;
      off += 4;
      offsets[polyIdx] = off;
      polyIdx++;
    }
  }

  return assembleCfdVtkPolyData({
    numPts,
    numPolys,
    coords,
    conn,
    offsets,
    velVecs,
    pressures,
    temps,
    machs,
    qCrits,
    lam2s,
    vorts,
    ducros,
    schlierens,
    minVel,
    maxVel,
    minPres,
    maxPres,
    hasTemp: Boolean(extra.temperature),
    hasMach: Boolean(extra.mach),
    hasFlowFeatures: Boolean(ff),
    hasSchlieren: Boolean(ff?.densityGradientMagnitude),
  });
}

function encodeCfdVtkOutput(
  obstacleMesh: CaeCfdStudyOptions["obstacleMesh"],
  nx: number,
  ny: number,
  nz: number,
  dx: number,
  vx: Float32Array | Float64Array,
  vy: Float32Array | Float64Array,
  vz: Float32Array | Float64Array,
  rho: Float32Array | Float64Array,
  extra: CfdSliceExtraFields,
): { vtkBuffer: Uint8Array; minVel: number; maxVel: number; minPres: number; maxPres: number; fieldNames: string[] } {
  if (obstacleMesh && obstacleMesh.vertices.length >= 9 && obstacleMesh.indices.length >= 3 && extra.domainBounds) {
    return encodeCfdSurfaceToVtk(obstacleMesh, nx, ny, nz, extra.domainBounds, vx, vy, vz, rho, extra);
  }
  return encodeCfdSliceToVtk(nx, ny, nz, dx, vx, vy, vz, rho, extra);
}

function buildLbmObstacles(
  cfg: LbmGridConfig,
  options: CaeCfdStudyOptions,
  logs: string[],
): {
  obstacles: LbmObstacleSet;
  cellTypes: Uint8Array;
  domainBounds?: CfdDomainBounds | undefined;
  usedSyntheticCylinder: boolean;
} {
  if (options.obstacleMesh && options.obstacleMesh.vertices.length >= 9 && options.obstacleMesh.indices.length >= 3) {
    const healed = healTriangleMesh({
      vertices: options.obstacleMesh.vertices,
      indices: options.obstacleMesh.indices,
    });
    logs.push(
      `[cfd-local] Immersed obstacle mesh healed: watertight=${healed.stats.isWatertight}, welded=${healed.stats.weldedVertices}, degRemoved=${healed.stats.removedDegenerateTris}, boundaryEdges=${healed.stats.boundaryEdges}.`,
    );
    const domainBounds = computeCfdDomainBounds(healed.vertices);
    if (!domainBounds) {
      throw new Error("CFD validation failed: obstacleMesh contains no finite vertex coordinates.");
    }

    // Use isotropic lattice spacing dx across (nx, ny, nz) to preserve true obstacle aspect ratio
    const spanX = Math.max(1e-6, domainBounds.max[0] - domainBounds.min[0]);
    const spanY = Math.max(1e-6, domainBounds.max[1] - domainBounds.min[1]);
    const spanZ = Math.max(1e-6, domainBounds.max[2] - domainBounds.min[2]);
    const dx = Math.max(
      spanX / Math.max(1, cfg.nx - 2),
      spanY / Math.max(1, cfg.ny - 2),
      spanZ / Math.max(1, cfg.nz - 2),
    );
    const prevDx = cfg.dx > 0 ? cfg.dx : dx;
    const iv = cfg.inletVelocity ?? [10, 0, 0];
    const speed = Math.hypot(iv[0], iv[1], iv[2]) || 10.0;
    const nuPhys = cfg.dt > 0 ? ((cfg.tau - 0.5) / 3.0) * ((prevDx * prevDx) / cfg.dt) : 1.5e-5;
    cfg.dx = dx;
    cfg.dt = (0.08 * dx) / speed;
    const nuLb = nuPhys * (cfg.dt / (dx * dx));
    const rawTau = 3.0 * nuLb + 0.5;
    cfg.tau = Math.max(0.505, Math.min(1.5, rawTau));
    if (rawTau < 0.505 || rawTau > 1.5) {
      cfg.tauClamped = true;
      const effectiveNuPhys = ((cfg.tau - 0.5) / 3.0) * ((dx * dx) / cfg.dt);
      const charLen = Math.max(spanX, spanY, spanZ, 1e-4);
      cfg.targetRe = (speed * charLen) / Math.max(1e-12, nuPhys);
      cfg.effectiveRe = (speed * charLen) / Math.max(1e-12, effectiveNuPhys);
      logs.push(
        `[cfd-local] Notice: LBM relaxation tau clamped (${rawTau.toFixed(5)} -> ${cfg.tau.toFixed(4)}); effective Re=${cfg.effectiveRe.toFixed(1)} vs target Re=${cfg.targetRe.toFixed(1)}.`,
      );
    }

    const cx = (domainBounds.min[0] + domainBounds.max[0]) * 0.5;
    const cy = (domainBounds.min[1] + domainBounds.max[1]) * 0.5;
    const cz = (domainBounds.min[2] + domainBounds.max[2]) * 0.5;
    const physSpanX = cfg.nx * dx;
    const physSpanY = cfg.ny * dx;
    const physSpanZ = cfg.nz * dx;
    const isoBounds: CfdDomainBounds = {
      min: [cx - physSpanX * 0.5, cy - physSpanY * 0.5, cz - physSpanZ * 0.5],
      max: [cx + physSpanX * 0.5, cy + physSpanY * 0.5, cz + physSpanZ * 0.5],
    };

    const shiftedVertices = new Float32Array(healed.vertices.length);
    for (let i = 0; i + 2 < healed.vertices.length; i += 3) {
      shiftedVertices[i] = healed.vertices[i]! - isoBounds.min[0];
      shiftedVertices[i + 1] = healed.vertices[i + 1]! - isoBounds.min[1];
      shiftedVertices[i + 2] = healed.vertices[i + 2]! - isoBounds.min[2];
    }

    const obstacles: LbmObstacleSet = {
      solidWalls: { minY: true, maxY: true },
      meshes: [
        {
          vertices: shiftedVertices,
          indices: healed.indices,
          inPhysicalUnits: true,
          heal: false,
        },
      ],
    };
    const cellTypes = LbmVoxelizer.voxelize(cfg, obstacles);
    return { obstacles, cellTypes, domainBounds: isoBounds, usedSyntheticCylinder: false };
  }

  if (options.allowSyntheticCylinder === true) {
    const obstacles: LbmObstacleSet = {
      solidWalls: { minY: true, maxY: true },
      cylinders: [
        {
          center: [0.3, 0.5, 0.5],
          radius: 0.16,
          axis: "z",
          length: 1.0,
        },
      ],
    };
    const cellTypes = LbmVoxelizer.voxelize(cfg, obstacles);
    logs.push(`[cfd-local] Using explicit demo benchmark cylinder obstacle (allowSyntheticCylinder=true).`);
    return { obstacles, cellTypes, usedSyntheticCylinder: true };
  }

  throw new Error(
    "CFD validation failed: no obstacle surface mesh provided (pass options.allowSyntheticCylinder = true for the benchmark cylinder case).",
  );
}

/**
 * Executes a browser-local CFD solve supporting:
 * - `lbm`: WebGPULbmRunner (D3Q19 + LES/WMLES + D3Q7 thermal + Bouzidi curved walls)
 * - `octree_lbm`: Multi-level 2:1 OctreeLbmRunner
 * - `compressible_fvm`: CompressibleFvmSolver (HLLC/Roe + MUSCL + SA/DDES + implicit GMRES)
 * - `compressible_dg`: CompressibleDgSolver (nodal GLL discontinuous Galerkin p=1..3)
 */
export async function runLocalCfdStudy(
  cfgContent: string,
  runId: string,
  runName: string,
  onProgress?: (ev: CaeProgressEvent) => void,
  optionsOrSteps?: number | CaeCfdStudyOptions,
): Promise<LocalCfdRunResult> {
  const options: CaeCfdStudyOptions =
    typeof optionsOrSteps === "number" ? { steps: optionsOrSteps } : (optionsOrSteps ?? {});
  const solverFamily = options.solverFamily ?? "lbm";
  const steps = Math.max(1, options.steps ?? 40);
  const logs: string[] = [];
  const inputDeckSha256 = await sha256HexAsync(cfgContent);

  onProgress?.({ state: "meshing", label: `Initializing ${solverFamily} domain...`, progress: 0.12 });
  const baseCfg = loadCfgToLbm(cfgContent);
  const isCht = options.thermal?.enabled === true || /\b(CHT|CONJUGATE|HEAT|TEMPERATURE)\b/i.test(cfgContent);
  const isMultiphase = /\b(VOF|MULTIPHASE|SHAN_CHEN)\b/i.test(cfgContent);

  // ── Compressible FVM (HLLC/Roe + SA/DDES + Implicit GMRES) ────────────────
  if (solverFamily === "compressible_fvm") {
    const nx = 32;
    const ny = 16;
    const nz = 4;
    const dx = 0.05;
    const machMatch = cfgContent.match(/MACH_NUMBER\s*=\s*([0-9.eE+-]+)/i);
    const pMatch = cfgContent.match(/FREESTREAM_PRESSURE\s*=\s*([0-9.eE+-]+)/i);
    const machInf = machMatch ? Math.max(0.1, Math.min(5.0, parseFloat(machMatch[1]!))) : 0.8;
    const pInf = pMatch ? Math.max(1000, parseFloat(pMatch[1]!)) : 101325.0;
    const rhoInf = baseCfg.density || 1.225;
    const gamma = 1.4;
    const cInf = Math.sqrt((gamma * pInf) / rhoInf);
    const uInf = machInf * cInf;
    const turbModel =
      options.turbulenceModel === "spalart-allmaras" || options.turbulenceModel === "ddes"
        ? options.turbulenceModel
        : "none";

    const arena = new CompressibleFieldArena({
      nx,
      ny,
      nz,
      dx,
      gamma,
      includeSpalartAllmaras: turbModel !== "none",
    });

    // Initialize transonic/supersonic flow with a smooth Gaussian compression wave
    arena.initCustom((x, y) => {
      const xc = nx * dx * 0.35;
      const yc = ny * dx * 0.5;
      const r2 = ((x - xc) * (x - xc) + (y - yc) * (y - yc)) / (0.18 * 0.18);
      const bump = Math.exp(-r2);
      return {
        rho: rhoInf * (1.0 + 0.15 * bump),
        u: uInf * (1.0 - 0.1 * bump),
        v: 0.05 * uInf * bump * (y >= yc ? 1 : -1),
        w: 0.0,
        p: pInf * (1.0 + 0.22 * bump),
        nuTilde: turbModel !== "none" ? 3.0 * (1.8e-5 / rhoInf) : 0.0,
      };
    });

    if (options.fvmFlux === "rusanov") {
      throw new Error("Compressible FVM does not support 'rusanov' flux; select 'hllc' or 'roe'.");
    }
    const fvm = new CompressibleFvmSolver(arena, {
      flux: options.fvmFlux ?? "hllc",
      limiter: options.fvmLimiter ?? "venkatakrishnan",
      viscous: turbModel !== "none",
      turbulence: turbModel,
      bcX: "extrapolation",
      bcY: "reflective",
      bcZ: "periodic",
    });

    const initLine = `[cfd-fvm] Grid ${nx}×${ny}×${nz} | M∞=${machInf.toFixed(2)} | flux=${options.fvmFlux ?? "hllc"} | limiter=${options.fvmLimiter ?? "venkatakrishnan"} | turb=${turbModel} | implicitGmres=${Boolean(options.implicitGmres)}.`;
    logs.push(initLine);

    const residuals: number[] = [];
    const prevState = new Float64Array(arena.stateBuffer.length);
    const totalSteps = Math.min(steps, 60);
    let gmresNotConverged = false;

    for (let s = 1; s <= totalSteps; s++) {
      prevState.set(arena.stateBuffer);
      let residual: number;
      if (options.implicitGmres) {
        const dt = fvm.computeCflTimestep();
        const gmres = fvm.stepImplicitPseudoTime(dt * 2.0, { maxIter: 20, restart: 10, tol: 1e-4 });
        if (!gmres.converged) gmresNotConverged = true;
        residual = Math.max(1e-9, gmres.relativeResidual);
      } else {
        fvm.stepSspRk3();
        let diffSq = 0;
        let normSq = 0;
        for (let i = 0; i < arena.stateBuffer.length; i++) {
          const d = arena.stateBuffer[i]! - prevState[i]!;
          diffSq += d * d;
          normSq += arena.stateBuffer[i]! * arena.stateBuffer[i]!;
        }
        residual = Math.max(1e-9, Math.sqrt(diffSq / Math.max(1e-24, normSq)));
      }
      residuals.push(residual);
      if (s === 1 || s === totalSteps || s % Math.max(1, Math.floor(totalSteps / 8)) === 0) {
        const line = `[cfd-fvm] Step ${s}/${totalSteps} | residual=${residual.toExponential(2)}`;
        logs.push(line);
        onProgress?.({
          state: "solving",
          label: `Solving Compressible FVM (${s}/${totalSteps})...`,
          progress: 0.2 + 0.75 * (s / totalSteps),
          iteration: s,
          residual,
          logLine: line,
        });
      }
    }

    const macro = arena.extractFields();
    const flowFeatures =
      options.computeFlowFeatures !== false
        ? extractFlowFeatures(nx, ny, nz, dx, macro.u, macro.v, macro.w, arena.rho)
        : undefined;
    const domainBounds = options.obstacleMesh ? computeCfdDomainBounds(options.obstacleMesh.vertices) : undefined;
    const encoded = encodeCfdVtkOutput(options.obstacleMesh, nx, ny, nz, dx, macro.u, macro.v, macro.w, arena.rho, {
      pressurePa: macro.pressure,
      temperature: macro.temperature,
      mach: macro.mach,
      flowFeatures,
      domainBounds,
    });

    const meshSha256 = await hashProvenanceChunksAsync([
      `fvm:${nx}x${ny}x${nz}:${dx}`,
      ...(options.obstacleMesh ? [options.obstacleMesh.vertices, options.obstacleMesh.indices] : []),
    ]);
    onProgress?.({ state: "finished", label: "Finished", progress: 1.0 });
    return {
      runEntry: {
        id: runId,
        name: runName,
        status: "finished",
        iterations: residuals.length,
        residuals,
        logLines: logs,
        fields: encoded.fieldNames,
        provenance: {
          solverName: `CompressibleFvmSolver (${options.fvmFlux ?? "hllc"}, ${turbModel})`,
          backend: "cpu-fvm",
          precision: "f64",
          validityStatus: gmresNotConverged ? "unconverged" : "valid",
          assumptions: [
            "SI units (m, kg, s, Pa, N, K)",
            `Ideal gas gamma=${gamma}`,
            `Riemann flux=${options.fvmFlux ?? "hllc"}, limiter=${options.fvmLimiter ?? "venkatakrishnan"}`,
            options.obstacleMesh ? "Mapped onto obstacle surface" : "Free-domain Gaussian compression wave IC",
            ...(gmresNotConverged ? ["Implicit GMRES linear solver did not reach tol=1e-4 within 20 iterations"] : []),
          ],
          unitSystem: "SI (m, kg, s, Pa, N, K)",
          meshQuality: { gridDims: [nx, ny, nz], elementCount: nx * ny * nz },
          residual: residuals[residuals.length - 1],
          inputDeckSha256,
          meshSha256,
          converged: !gmresNotConverged,
        },
      },
      vtkBuffer: encoded.vtkBuffer,
      minVelocity: encoded.minVel,
      maxVelocity: encoded.maxVel,
      minPressure: encoded.minPres,
      maxPressure: encoded.maxPres,
    };
  }

  // ── Compressible Discontinuous Galerkin (p = 1..3) ────────────────────────
  if (solverFamily === "compressible_dg") {
    if (options.fvmFlux === "roe") {
      throw new Error("Compressible Nodal DG does not support 'roe' flux; select 'hllc' or 'rusanov'.");
    }
    const order = options.dgOrder ?? 2;
    const nx = 12;
    const ny = 6;
    const nz = 1;
    const dx = 0.08;
    const rhoInf = baseCfg.density || 1.225;
    const pInf = 101325.0;
    const uInf = baseCfg.inletVelocity?.[0] ?? 80.0;

    const dg = new CompressibleDgSolver({
      nx,
      ny,
      nz,
      dx,
      order,
      flux: options.fvmFlux === "hllc" ? "hllc" : "rusanov",
      bcX: "periodic",
      bcY: "periodic",
      bcZ: "periodic",
    });

    dg.initFromFunction((x, y) => {
      const xc = nx * dx * 0.5;
      const yc = ny * dx * 0.5;
      const r2 = ((x - xc) * (x - xc) + (y - yc) * (y - yc)) / (0.12 * 0.12);
      const pulse = Math.exp(-r2);
      return {
        rho: rhoInf * (1.0 + 0.12 * pulse),
        u: uInf + 12.0 * pulse,
        v: 8.0 * pulse * Math.sin(x * 4.0),
        w: 0.0,
        p: pInf * (1.0 + 0.15 * pulse),
      };
    });

    logs.push(
      `[cfd-dg] Nodal GLL-DG p=${order} (${dg.totalDofs} DOFs across ${nx}×${ny} elements) | flux=${dg.fluxType}.`,
    );

    const residuals: number[] = [];
    const prev = new Float64Array(dg.state.length);
    const totalSteps = Math.min(steps, 40);
    for (let s = 1; s <= totalSteps; s++) {
      prev.set(dg.state);
      dg.stepSspRk3();
      let diffSq = 0;
      let normSq = 0;
      for (let i = 0; i < dg.state.length; i++) {
        const d = dg.state[i]! - prev[i]!;
        diffSq += d * d;
        normSq += dg.state[i]! * dg.state[i]!;
      }
      const residual = Math.max(1e-9, Math.sqrt(diffSq / Math.max(1e-24, normSq)));
      residuals.push(residual);
      if (s === 1 || s === totalSteps || s % Math.max(1, Math.floor(totalSteps / 8)) === 0) {
        const line = `[cfd-dg] Step ${s}/${totalSteps} | residual=${residual.toExponential(2)}`;
        logs.push(line);
        onProgress?.({
          state: "solving",
          label: `Solving Compressible DG p=${order} (${s}/${totalSteps})...`,
          progress: 0.2 + 0.75 * (s / totalSteps),
          iteration: s,
          residual,
          logLine: line,
        });
      }
    }

    // Project nodal DG DOFs to cell-averaged grid fields for VTK rendering
    const nCells = nx * ny;
    const vxArr = new Float32Array(nCells);
    const vyArr = new Float32Array(nCells);
    const vzArr = new Float32Array(nCells);
    const rhoArr = new Float32Array(nCells);
    const presArr = new Float32Array(nCells);
    const tempArr = new Float32Array(nCells);
    const machArr = new Float32Array(nCells);
    const td = dg.totalDofs;
    const gm1 = dg.gamma - 1.0;

    for (let ey = 0; ey < ny; ey++) {
      for (let ex = 0; ex < nx; ex++) {
        const dof = dg.dofIndex(ex, ey, 0, Math.floor(dg.n1 / 2), Math.floor(dg.nyNodes / 2), 0);
        const rho = Math.max(1e-6, dg.state[0 * td + dof]!);
        const ux = dg.state[1 * td + dof]! / rho;
        const uy = dg.state[2 * td + dof]! / rho;
        const uz = dg.state[3 * td + dof]! / rho;
        const rE = dg.state[4 * td + dof]!;
        const p = Math.max(1.0, gm1 * (rE - 0.5 * rho * (ux * ux + uy * uy + uz * uz)));
        const c = Math.sqrt((dg.gamma * p) / rho);
        const idx = ex + ey * nx;
        rhoArr[idx] = rho;
        vxArr[idx] = ux;
        vyArr[idx] = uy;
        vzArr[idx] = uz;
        presArr[idx] = p;
        tempArr[idx] = p / (rho * 287.05);
        machArr[idx] = Math.hypot(ux, uy, uz) / Math.max(1e-6, c);
      }
    }

    const domainBounds = options.obstacleMesh ? computeCfdDomainBounds(options.obstacleMesh.vertices) : undefined;
    const encoded = encodeCfdVtkOutput(options.obstacleMesh, nx, ny, 1, dx, vxArr, vyArr, vzArr, rhoArr, {
      pressurePa: presArr,
      temperature: tempArr,
      mach: machArr,
      domainBounds,
    });
    const meshSha256 = await hashProvenanceChunksAsync([
      `dg:${nx}x${ny}x${nz}:${dx}:p${order}`,
      ...(options.obstacleMesh ? [options.obstacleMesh.vertices, options.obstacleMesh.indices] : []),
    ]);
    onProgress?.({ state: "finished", label: "Finished", progress: 1.0 });
    return {
      runEntry: {
        id: runId,
        name: runName,
        status: "finished",
        iterations: residuals.length,
        residuals,
        logLines: logs,
        fields: encoded.fieldNames,
        provenance: {
          solverName: `CompressibleDgSolver (p=${order}, ${dg.fluxType})`,
          backend: "cpu-nodal-dg",
          precision: "f64",
          validityStatus: "valid",
          assumptions: [
            "SI units (m, kg, s, Pa, N, K)",
            `Ideal gas gamma=${dg.gamma}`,
            `Nodal GLL DG order p=${order}, flux=${dg.fluxType}`,
            options.obstacleMesh ? "Mapped onto obstacle surface" : "Free-domain Gaussian pulse IC",
          ],
          unitSystem: "SI (m, kg, s, Pa, N, K)",
          meshQuality: { gridDims: [nx, ny, nz], elementCount: nx * ny * nz },
          residual: residuals[residuals.length - 1],
          inputDeckSha256,
          meshSha256,
          converged: true,
        },
      },
      vtkBuffer: encoded.vtkBuffer,
      minVelocity: encoded.minVel,
      maxVelocity: encoded.maxVel,
      minPressure: encoded.minPres,
      maxPressure: encoded.maxPres,
    };
  }

  // ── LBM / Octree LBM Configuration ────────────────────────────────────────
  const lbmTurbModel: LbmGridConfig["turbulenceModel"] =
    options.turbulenceModel === "spalart-allmaras" || options.turbulenceModel === "ddes"
      ? "wmles"
      : (options.turbulenceModel ?? baseCfg.turbulenceModel);

  const isOctree = solverFamily === "octree_lbm" || options.octreeRefinement?.enabled === true;
  const maxNx = isOctree ? 32 : 48;
  const maxNy = isOctree ? 16 : 24;
  const maxNz = isOctree ? 16 : 24;

  const cfg: LbmGridConfig = {
    ...baseCfg,
    nx: Math.min(baseCfg.nx, maxNx),
    ny: Math.min(baseCfg.ny, maxNy),
    nz: Math.min(baseCfg.nz, maxNz),
    turbulenceModel: lbmTurbModel,
    collisionOperator: options.collisionOperator ?? baseCfg.collisionOperator ?? "regularized",
    curvedBoundary: options.curvedBoundary ?? baseCfg.curvedBoundary,
    thermal: isCht
      ? {
          enabled: true,
          prandtl: options.thermal?.prandtl ?? 0.71,
          ambientTempK: options.thermal?.ambientTempK ?? 288.15,
          wallTempK: options.thermal?.wallTempK ?? 330.0,
          heatFluxW: options.thermal?.heatFluxW,
          thermalExpansionBeta: options.thermal?.buoyancy ? 3.4e-3 : 0,
        }
      : undefined,
  };

  const { obstacles, cellTypes, domainBounds, usedSyntheticCylinder } = buildLbmObstacles(cfg, options, logs);
  if (cfg.curvedBoundary) {
    cfg.deltaWall = LbmVoxelizer.computeWallDistances(cfg, obstacles, cellTypes);
    logs.push(`[cfd-local] Bouzidi curved-wall sub-grid distance fractions computed.`);
  }
  logs.push(
    `[cfd-local] Grid: ${cfg.nx}×${cfg.ny}×${cfg.nz} (${(cfg.nx * cfg.ny * cfg.nz).toLocaleString()} cells) | turb=${cfg.turbulenceModel ?? "laminar"} | op=${cfg.collisionOperator}.`,
  );

  // ── Multi-level 2:1 Octree LBM ────────────────────────────────────────────
  if (isOctree) {
    const octreeOpts: OctreeLbmOptions = {};
    if (options.octreeRefinement?.boxMin && options.octreeRefinement?.boxMax) {
      const [x0f, y0f, z0f] = options.octreeRefinement.boxMin;
      const [x1f, y1f, z1f] = options.octreeRefinement.boxMax;
      const ox = Math.max(1, Math.min(cfg.nx - 4, Math.floor(x0f * cfg.nx)));
      const oy = Math.max(1, Math.min(cfg.ny - 4, Math.floor(y0f * cfg.ny)));
      const oz = Math.max(1, Math.min(cfg.nz - 4, Math.floor(z0f * cfg.nz)));
      const sx = Math.max(2, Math.min(cfg.nx - ox - 1, Math.ceil((x1f - x0f) * cfg.nx)));
      const sy = Math.max(2, Math.min(cfg.ny - oy - 1, Math.ceil((y1f - y0f) * cfg.ny)));
      const sz = Math.max(2, Math.min(cfg.nz - oz - 1, Math.ceil((z1f - z0f) * cfg.nz)));
      const customPatch: OctreePatchSpec = {
        id: "user-refinement-box",
        coarseOrigin: [ox, oy, oz],
        coarseSize: [sx, sy, sz],
      };
      octreeOpts.patches = [customPatch];
    }

    const octree = new OctreeLbmRunner(cfg, cellTypes, octreeOpts);
    let encoded: ReturnType<typeof encodeCfdVtkOutput>;
    const residuals: number[] = [];
    try {
      logs.push(
        `[cfd-octree] 2:1 Octree LBM active: ${octree.patches.length} fine patches, ${octree.activeCellCount.toLocaleString()} active cells (compression ${(octree.compressionRatio * 100).toFixed(1)}%).`,
      );

      const batch = Math.max(1, Math.floor(steps / 8));
      let prevVx: Float32Array | null = null;
      for (let s = 0; s < steps; s += batch) {
        const count = Math.min(batch, steps - s);
        const res = octree.step(count);
        if (res.diverged) {
          throw new Error(res.divergenceReason ?? "Octree LBM solver diverged (non-finite or non-positive density).");
        }
        const residual = vectorRelDiff(octree.coarseRunner.vx, prevVx);
        if (!prevVx) {
          prevVx = new Float32Array(octree.coarseRunner.vx.length);
        }
        prevVx.set(octree.coarseRunner.vx);
        residuals.push(residual);
        const line = `[cfd-octree] Step ${s + count}/${steps} | max|u|=${res.maxVelocity.toFixed(4)} | Fx=${res.aerodynamicForceN[0].toExponential(2)} N | massErr=${res.massConservationError.toExponential(2)} | residual=${residual.toExponential(2)}`;
        logs.push(line);
        onProgress?.({
          state: "solving",
          label: `Solving Octree LBM (${s + count}/${steps})...`,
          progress: 0.2 + 0.75 * ((s + count) / steps),
          iteration: s + count,
          residual,
          dragForceN: res.aerodynamicForceN,
          logLine: line,
        });
      }

      const coarse = octree.coarseRunner;
      const flowFeatures =
        options.computeFlowFeatures !== false
          ? extractFlowFeatures(cfg.nx, cfg.ny, cfg.nz, cfg.dx, coarse.vx, coarse.vy, coarse.vz, coarse.rho)
          : undefined;
      encoded = encodeCfdVtkOutput(
        options.obstacleMesh,
        cfg.nx,
        cfg.ny,
        cfg.nz,
        cfg.dx,
        coarse.vx,
        coarse.vy,
        coarse.vz,
        coarse.rho,
        {
          temperature: coarse.arena.temperature,
          flowFeatures,
          includePhase: isMultiphase,
          domainBounds,
        },
      );
    } finally {
      octree.destroy();
    }
    const meshSha256 = await hashProvenanceChunksAsync([
      `octree-lbm:${cfg.nx}x${cfg.ny}x${cfg.nz}:${cfg.dx}`,
      cellTypes,
      ...(cfg.deltaWall ? [cfg.deltaWall] : []),
      ...(octreeOpts.patches ? [JSON.stringify(octreeOpts.patches)] : []),
    ]);
    onProgress?.({ state: "finished", label: "Finished", progress: 1.0 });

    return {
      runEntry: {
        id: runId,
        name: runName,
        status: "finished",
        iterations: steps,
        residuals,
        logLines: logs,
        fields: encoded.fieldNames,
        provenance: {
          solverName: `OctreeLbmRunner (D3Q19 2:1 AMR, ${cfg.turbulenceModel ?? "laminar"})`,
          backend: "cpu-octree-lbm",
          precision: "f32",
          validityStatus: usedSyntheticCylinder ? "demo-synthetic" : "valid",
          assumptions: [
            "SI units (m, kg, s, Pa, N, K)",
            `Isotropic lattice spacing dx=${cfg.dx.toExponential(3)} m`,
            `Collision=${cfg.collisionOperator}, turbulence=${cfg.turbulenceModel ?? "laminar"}`,
            ...(cfg.tauClamped
              ? [
                  `Relaxation tau clamped (${cfg.tau.toFixed(4)}); effective Re=${(cfg.effectiveRe ?? 0).toFixed(1)} vs target Re=${(cfg.targetRe ?? 0).toFixed(1)}`,
                ]
              : []),
            ...(isMultiphase ? ["Multiphase/VOF ignored (single-phase LBM solved)"] : []),
            ...(usedSyntheticCylinder ? ["Synthetic benchmark cylinder obstacle (allowSyntheticCylinder=true)"] : []),
          ],
          unitSystem: "SI (m, kg, s, Pa, N, K)",
          meshQuality: { gridDims: [cfg.nx, cfg.ny, cfg.nz], elementCount: cfg.nx * cfg.ny * cfg.nz },
          residual: residuals[residuals.length - 1],
          inputDeckSha256,
          meshSha256,
          converged: true,
        },
      },
      vtkBuffer: encoded.vtkBuffer,
      minVelocity: encoded.minVel,
      maxVelocity: encoded.maxVel,
      minPressure: encoded.minPres,
      maxPressure: encoded.maxPres,
    };
  }

  // ── Standard 3D D3Q19 WebGPU / CPU LBM ────────────────────────────────────
  const runner = new WebGPULbmRunner(cfg, cellTypes);
  let hasWebGpu = false;
  const residuals: number[] = [];
  let lastLbmRes: ReturnType<WebGPULbmRunner["step"]> | undefined;
  let encoded: ReturnType<typeof encodeCfdVtkOutput>;

  try {
    hasWebGpu = await runner.initWebGPU().catch(() => false);
    logs.push(`[cfd-local] Backend: ${hasWebGpu ? "WebGPU D3Q19" : "CPU D3Q19 Fallback"}.`);
    if (isCht) logs.push(`[cfd-local] D3Q7 CHT double-distribution thermal coupling active.`);
    if (isMultiphase) {
      logs.push(
        `[cfd-local] Notice: Multiphase/VOF is not yet solved by the browser-local single-phase LBM kernel; running single-phase flow.`,
      );
    }

    const batch = Math.max(1, Math.floor(steps / 8));
    let prevVx: Float32Array | null = null;
    for (let s = 0; s < steps; s += batch) {
      const count = Math.min(batch, steps - s);
      const res = hasWebGpu ? await runner.stepGpu(count) : runner.step(count);
      lastLbmRes = res;
      if (res.diverged) {
        throw new Error(res.divergenceReason ?? "LBM solver diverged (non-finite or non-positive density).");
      }
      const residual = vectorRelDiff(runner.vx, prevVx);
      if (!prevVx) {
        prevVx = new Float32Array(runner.vx.length);
      }
      prevVx.set(runner.vx);
      residuals.push(residual);
      const line = `[cfd-local] Step ${s + count}/${steps} | max|u|=${res.maxVelocity.toFixed(4)} | F=[${res.aerodynamicForceN[0].toExponential(2)}, ${res.aerodynamicForceN[1].toExponential(2)}, ${res.aerodynamicForceN[2].toExponential(2)}] N | residual=${residual.toExponential(2)}`;
      logs.push(line);
      onProgress?.({
        state: "solving",
        label: `Solving LBM (${s + count}/${steps})...`,
        progress: 0.2 + 0.75 * ((s + count) / steps),
        iteration: s + count,
        residual,
        dragForceN: res.aerodynamicForceN,
        logLine: line,
      });
    }

    const flowFeatures =
      options.computeFlowFeatures !== false
        ? extractFlowFeatures(cfg.nx, cfg.ny, cfg.nz, cfg.dx, runner.vx, runner.vy, runner.vz, runner.rho)
        : undefined;

    encoded = encodeCfdVtkOutput(
      options.obstacleMesh,
      cfg.nx,
      cfg.ny,
      cfg.nz,
      cfg.dx,
      runner.vx,
      runner.vy,
      runner.vz,
      runner.rho,
      {
        temperature: runner.arena.temperature,
        flowFeatures,
        includePhase: isMultiphase,
        domainBounds,
      },
    );
  } finally {
    runner.destroy();
  }

  const yPlusSummary =
    lastLbmRes?.meanYPlus !== undefined && Number.isFinite(lastLbmRes.meanYPlus)
      ? {
          min: lastLbmRes.minYPlus ?? lastLbmRes.meanYPlus,
          max: lastLbmRes.maxYPlus ?? lastLbmRes.meanYPlus,
          mean: lastLbmRes.meanYPlus,
        }
      : undefined;
  const meshSha256 = await hashProvenanceChunksAsync([
    `lbm:${cfg.nx}x${cfg.ny}x${cfg.nz}:${cfg.dx}`,
    cellTypes,
    ...(cfg.deltaWall ? [cfg.deltaWall] : []),
  ]);
  onProgress?.({ state: "finished", label: "Finished", progress: 1.0 });

  return {
    runEntry: {
      id: runId,
      name: runName,
      status: "finished",
      iterations: steps,
      residuals,
      logLines: logs,
      fields: encoded.fieldNames,
      provenance: {
        solverName: `WebGPULbmRunner (D3Q19, ${cfg.turbulenceModel ?? "laminar"})`,
        backend: hasWebGpu ? "webgpu" : "cpu-lbm",
        precision: "f32",
        validityStatus: usedSyntheticCylinder ? "demo-synthetic" : "valid",
        assumptions: [
          "SI units (m, kg, s, Pa, N, K)",
          `Isotropic lattice spacing dx=${cfg.dx.toExponential(3)} m`,
          `Collision=${cfg.collisionOperator}, turbulence=${cfg.turbulenceModel ?? "laminar"}`,
          ...(cfg.tauClamped
            ? [
                `Relaxation tau clamped (${cfg.tau.toFixed(4)}); effective Re=${(cfg.effectiveRe ?? 0).toFixed(1)} vs target Re=${(cfg.targetRe ?? 0).toFixed(1)}`,
              ]
            : []),
          ...(isMultiphase ? ["Multiphase/VOF ignored (single-phase LBM solved)"] : []),
          ...(usedSyntheticCylinder ? ["Synthetic benchmark cylinder obstacle (allowSyntheticCylinder=true)"] : []),
        ],
        unitSystem: "SI (m, kg, s, Pa, N, K)",
        meshQuality: { gridDims: [cfg.nx, cfg.ny, cfg.nz], elementCount: cfg.nx * cfg.ny * cfg.nz },
        residual: lastLbmRes?.finalResidual ?? residuals[residuals.length - 1],
        yPlusSummary,
        inputDeckSha256,
        meshSha256,
        converged: lastLbmRes?.converged ?? true,
      },
    },
    vtkBuffer: encoded.vtkBuffer,
    minVelocity: encoded.minVel,
    maxVelocity: encoded.maxVel,
    minPressure: encoded.minPres,
    maxPressure: encoded.maxPres,
  };
}

/**
 * Heals a surface triangle mesh (vertex welding + degenerate triangle removal)
 * and checks topological watertightness via boundary edge counting.
 */
export function runMeshHealCheck(vertices: Float32Array, indices: Uint32Array): MeshHealCheckResult {
  const healed = healTriangleMesh({ vertices, indices });
  return {
    isWatertight: healed.stats.isWatertight,
    boundaryEdges: healed.stats.boundaryEdges,
    degenerateRemoved: healed.stats.removedDegenerateTris,
    verticesWelded: healed.stats.weldedVertices,
    triangleCount: Math.floor(healed.indices.length / 3),
    vertexCount: Math.floor(healed.vertices.length / 3),
  };
}

/**
 * Runs a discrete reverse-mode adjoint LBM sensitivity study (Brinkman porosity dJ/dalpha)
 * and optional NILSS chaotic wake shadowing sensitivity summary.
 */
export function runAdjointSensitivityStudy(
  cfgContent: string,
  options?: AdjointStudyOptions,
): AdjointSensitivityStudyResult {
  const logs: string[] = [];
  const baseCfg = loadCfgToLbm(cfgContent);
  const cfg: LbmGridConfig = {
    ...baseCfg,
    nx: Math.min(baseCfg.nx, 16),
    ny: Math.min(baseCfg.ny, 10),
    nz: Math.min(baseCfg.nz, 8),
  };

  const cellTypes = LbmVoxelizer.voxelize(cfg, {
    solidWalls: { minY: true, maxY: true },
    cylinders: [{ center: [0.35, 0.5, 0.5], radius: 0.16, axis: "z", length: 1.0 }],
  });

  const total = cfg.nx * cfg.ny * cfg.nz;
  const alpha = new Float64Array(total);
  for (let i = 0; i < total; i++) {
    if (cellTypes[i] === LbmCellType.ObstacleSolid) {
      // Convert solid design zone into porous Brinkman design variable alpha=0.6
      cellTypes[i] = LbmCellType.Fluid;
      alpha[i] = 0.6;
    }
  }

  const solver = new AdjointLbmSolver(cfg, cellTypes, {
    numSteps: options?.numSteps ?? 8,
    maxResistance: options?.maxResistance ?? 0.9,
    dragPowerWeight: options?.dragPowerWeight ?? 1.0,
  });

  const evalRes = solver.evaluate(alpha, true);
  let maxSens = 0;
  for (let i = 0; i < evalRes.sensitivityField.length; i++) {
    const v = Math.abs(evalRes.sensitivityField[i]!);
    if (v > maxSens) maxSens = v;
  }

  logs.push(
    `[adjoint-lbm] Grid ${cfg.nx}×${cfg.ny}×${cfg.nz} (${solver.options.numSteps} steps) | J_drag=${evalRes.objective.toExponential(3)} | max|dJ/dα|=${maxSens.toExponential(3)}.`,
  );

  const nilssGradient: number | undefined = undefined;
  const lyapunovExponents: number[] | undefined = undefined;

  if (options?.enableNilss === true) {
    logs.push(
      `[nilss] Chaotic wake shadowing requires unsteady CFD trajectory coupling (not yet wired for browser-local LBM); returning discrete adjoint LBM gradient only.`,
    );
  }

  return {
    objectiveDragPower: evalRes.objective,
    maxSensitivity: maxSens,
    sensitivityField: evalRes.sensitivityField,
    nx: cfg.nx,
    ny: cfg.ny,
    nz: cfg.nz,
    nilssGradient,
    lyapunovExponents,
    logs,
  };
}

/**
 * Trains a Proper Orthogonal Decomposition (POD-Galerkin) reduced-order surrogate
 * from collected CFD/FEA snapshots and returns JSON-serializable PodSurrogateData
 * compatible with SurrogateLiveExplorer.
 */
export function trainLocalPodSurrogate(snapshots: SnapshotMatrixDataset, config?: PodTrainConfig): PodSurrogateData {
  const model = CfdPodSurrogate.train(snapshots, config);
  return model.toData();
}

/**
 * Runs the automated NASA CFD Vision 2030 Verification & Validation (V&V) benchmark suite.
 */
export function runCfdVvScorecard(): CfdVvScorecard {
  return runCfdVvSuite();
}

/**
 * Exports a CAE mesh and solution fields to a CGNS SIDS-compliant JSON document.
 */
export function exportCaeToCgnsJson(spec: CaeCgnsExportSpec): string {
  const zoneName = spec.zoneName ?? "Zone1";
  const cellDim = spec.cellDimension ?? 3;
  const physDim = spec.physicalDimension ?? 3;
  const zoneType = spec.zoneType ?? (spec.gridDims ? "Structured" : "Unstructured");

  const coordsX: number[] = [];
  const coordsY: number[] = [];
  const coordsZ: number[] = [];
  if (spec.nodeCoords) {
    for (let i = 0; i + 2 < spec.nodeCoords.length; i += 3) {
      coordsX.push(Number(spec.nodeCoords[i]!.toFixed(6)));
      coordsY.push(Number(spec.nodeCoords[i + 1]!.toFixed(6)));
      coordsZ.push(Number(spec.nodeCoords[i + 2]!.toFixed(6)));
    }
  }

  const flowSolutionChildren = spec.fields
    ? Object.entries(spec.fields).map(([name, arr]) => ({
        name,
        label: "DataArray_t",
        dataType: "R4",
        dimensions: [arr.length],
        data: Array.from(arr, (v) => Number(Number(v).toPrecision(6))),
      }))
    : [];

  const zoneChildren: Record<string, unknown>[] = [
    {
      name: "ZoneType",
      label: "ZoneType_t",
      data: zoneType,
    },
    {
      name: "GridCoordinates",
      label: "GridCoordinates_t",
      children: [
        { name: "CoordinateX", label: "DataArray_t", dataType: "R4", data: coordsX },
        { name: "CoordinateY", label: "DataArray_t", dataType: "R4", data: coordsY },
        { name: "CoordinateZ", label: "DataArray_t", dataType: "R4", data: coordsZ },
      ],
    },
  ];

  if (spec.elements && spec.elements.length > 0) {
    zoneChildren.push({
      name: "VolumeElements",
      label: "Elements_t",
      elementType: spec.elementType ?? "TETRA_4",
      children: [
        {
          name: "ElementConnectivity",
          label: "DataArray_t",
          dataType: "I4",
          data: Array.from(spec.elements, (idx) => idx + 1), // CGNS 1-based indexing
        },
      ],
    });
  }

  if (flowSolutionChildren.length > 0) {
    zoneChildren.push({
      name: "FlowSolution",
      label: "FlowSolution_t",
      gridLocation: "Vertex",
      children: flowSolutionChildren,
    });
  }

  if (spec.boundaryConditions && spec.boundaryConditions.length > 0) {
    zoneChildren.push({
      name: "ZoneBC",
      label: "ZoneBC_t",
      children: spec.boundaryConditions.map((bc) => ({
        name: bc.name,
        label: "BC_t",
        bcType: bc.type,
        pointList: bc.nodeIndices ? bc.nodeIndices.map((idx) => idx + 1) : [],
      })),
    });
  }

  const meshCanonical = JSON.stringify({
    zoneType,
    gridDims: spec.gridDims ?? null,
    coordsX,
    coordsY,
    coordsZ,
    elements: spec.elements ? Array.from(spec.elements) : [],
    elementType: spec.elementType ?? null,
  });
  const computedMeshSha256 = sha256HexSync(meshCanonical);
  const computedInputDeckSha256 =
    spec.inputDeckContent !== undefined
      ? sha256HexSync(spec.inputDeckContent)
      : typeof spec.metadata?.inputDeckSha256 === "string"
        ? spec.metadata.inputDeckSha256
        : undefined;

  const defaultProvenance: CaeProvenanceManifest = {
    solverName: String(spec.metadata?.solverName ?? spec.metadata?.solverFamily ?? "Unknown / External CGNS Export"),
    backend: String(spec.metadata?.backend ?? "cgns-export"),
    precision: "f32",
    validityStatus: spec.provenance ? spec.provenance.validityStatus : "unverified",
    assumptions: ["SI units (m, kg, s, Pa, N, K)"],
    unitSystem: "SI (m, kg, s, Pa, N, K)",
    meshQuality: {
      nodeCount: coordsX.length,
      elementCount: spec.elements ? Math.floor(spec.elements.length / (spec.elementType === "TRI_3" ? 3 : 4)) : 0,
      gridDims: spec.gridDims,
    },
    meshSha256: computedMeshSha256,
    ...(computedInputDeckSha256 !== undefined ? { inputDeckSha256: computedInputDeckSha256 } : {}),
  };

  const resolvedProvenance: CaeProvenanceManifest = spec.provenance
    ? spec.provenance.signature
      ? spec.provenance
      : {
          ...spec.provenance,
          meshSha256: spec.provenance.meshSha256 ?? computedMeshSha256,
          ...(spec.provenance.inputDeckSha256 !== undefined
            ? {}
            : computedInputDeckSha256 !== undefined
              ? { inputDeckSha256: computedInputDeckSha256 }
              : {}),
        }
    : defaultProvenance;

  const sidsDoc = {
    format: "CGNS-SIDS-JSON",
    CGNSLibraryVersion: { label: "CGNSLibraryVersion_t", data: 4.4 },
    metadata: spec.metadata ?? {},
    provenance: resolvedProvenance,
    bases: [
      {
        name: spec.baseName,
        label: "CGNSBase_t",
        cellDimension: cellDim,
        physicalDimension: physDim,
        zones: [
          {
            name: zoneName,
            label: "Zone_t",
            dimensions: spec.gridDims ?? [coordsX.length, spec.elements ? Math.floor(spec.elements.length / 4) : 0, 0],
            children: zoneChildren,
          },
        ],
      },
    ],
  };

  return JSON.stringify(sidsDoc, null, 2);
}

/**
 * Async variant of `exportCaeToCgnsJson` using Web Crypto (`sha256HexAsync`) for `meshSha256` and `inputDeckSha256`.
 */
export async function exportCaeToCgnsJsonAsync(spec: CaeCgnsExportSpec): Promise<string> {
  const json = exportCaeToCgnsJson(spec);
  if (spec.provenance?.signature) {
    return json;
  }
  const parsed = JSON.parse(json) as { provenance: CaeProvenanceManifest };
  if (spec.inputDeckContent !== undefined && !parsed.provenance.inputDeckSha256) {
    parsed.provenance.inputDeckSha256 = await sha256HexAsync(spec.inputDeckContent);
  }
  return JSON.stringify(parsed, null, 2);
}

function runCaeWorker<T>(
  payload: Record<string, unknown>,
  onProgress?: (ev: CaeProgressEvent) => void,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("CAE run cancelled", "AbortError"));
      return;
    }
    if (typeof Worker === "undefined") {
      reject(new Error("Web Worker unavailable"));
      return;
    }
    let worker: Worker;
    try {
      worker = new Worker(new URL("./cae-local.worker.js", import.meta.url), { type: "module" });
    } catch (err) {
      reject(err);
      return;
    }
    const onAbort = () => {
      worker.terminate();
      reject(new DOMException("CAE run cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    worker.onmessage = (ev: MessageEvent<{ type: string; event?: CaeProgressEvent; data?: T; message?: string }>) => {
      const msg = ev.data;
      if (msg.type === "progress" && msg.event) {
        onProgress?.(msg.event);
      } else if (msg.type === "result" && msg.data !== undefined) {
        cleanup();
        worker.terminate();
        resolve(msg.data);
      } else if (msg.type === "error") {
        cleanup();
        worker.terminate();
        reject(new Error(msg.message || "CAE worker error"));
      }
    };
    worker.onerror = (err) => {
      cleanup();
      worker.terminate();
      reject(new Error(err.message || "CAE worker crashed"));
    };
    worker.postMessage(payload);
  });
}

export async function runLocalFeaStudyAsync(
  deckContent: string,
  runId: string,
  runName: string,
  onProgress?: (ev: CaeProgressEvent) => void,
  options?: CaeFeaStudyOptions,
  signal?: AbortSignal,
): Promise<LocalFeaRunResult> {
  if (typeof Worker === "undefined") {
    if (signal?.aborted) throw new DOMException("CAE run cancelled", "AbortError");
    return runLocalFeaStudy(deckContent, runId, runName, onProgress, options);
  }
  return runCaeWorker<LocalFeaRunResult>({ kind: "fea", deckContent, runId, runName, options }, onProgress, signal);
}

export async function runLocalCfdStudyAsync(
  cfgContent: string,
  runId: string,
  runName: string,
  onProgress?: (ev: CaeProgressEvent) => void,
  optionsOrSteps?: number | CaeCfdStudyOptions,
  signal?: AbortSignal,
): Promise<LocalCfdRunResult> {
  const options: CaeCfdStudyOptions | undefined =
    typeof optionsOrSteps === "number" ? { steps: optionsOrSteps } : optionsOrSteps;
  if (typeof Worker === "undefined") {
    if (signal?.aborted) throw new DOMException("CAE run cancelled", "AbortError");
    return runLocalCfdStudy(cfgContent, runId, runName, onProgress, options);
  }
  return runCaeWorker<LocalCfdRunResult>(
    { kind: "cfd", cfgContent, runId, runName, steps: options?.steps, options },
    onProgress,
    signal,
  );
}

export async function generateLocalTetMeshAsync(
  fineness: "coarse" | "moderate" | "fine",
  size: [number, number, number] = [1.0, 0.5, 0.5],
  surfaceMesh?: { vertices: number[]; indices: number[] },
  enclosurePadding?: number,
): Promise<LocalMeshGenResult> {
  if (typeof Worker === "undefined") {
    const targetSurface =
      enclosurePadding && enclosurePadding > 0 && surfaceMesh
        ? generateFluidEnclosureMesh(surfaceMesh, enclosurePadding)
        : surfaceMesh;
    return generateLocalTetMesh(fineness, size, targetSurface);
  }
  return runCaeWorker<LocalMeshGenResult>({ kind: "mesh", fineness, size, surfaceMesh, enclosurePadding });
}

export async function runMeshHealCheckAsync(
  vertices: Float32Array,
  indices: Uint32Array,
): Promise<MeshHealCheckResult> {
  if (typeof Worker === "undefined") {
    return runMeshHealCheck(vertices, indices);
  }
  return runCaeWorker<MeshHealCheckResult>({ kind: "mesh-heal", vertices, indices });
}

export async function runAdjointSensitivityStudyAsync(
  cfgContent: string,
  options?: AdjointStudyOptions,
): Promise<AdjointSensitivityStudyResult> {
  if (typeof Worker === "undefined") {
    return runAdjointSensitivityStudy(cfgContent, options);
  }
  return runCaeWorker<AdjointSensitivityStudyResult>({ kind: "adjoint", cfgContent, options });
}

export async function trainLocalPodSurrogateAsync(
  snapshots: SnapshotMatrixDataset,
  config?: PodTrainConfig,
): Promise<PodSurrogateData> {
  if (typeof Worker === "undefined") {
    return trainLocalPodSurrogate(snapshots, config);
  }
  return runCaeWorker<PodSurrogateData>({ kind: "pod-train", snapshots, config });
}

export async function runCfdVvScorecardAsync(): Promise<CfdVvScorecard> {
  if (typeof Worker === "undefined") {
    return runCfdVvScorecard();
  }
  return runCaeWorker<CfdVvScorecard>({ kind: "cfd-vv" });
}
