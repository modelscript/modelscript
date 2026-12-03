// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure TypeScript 3D CAD & Robotics WAM Zonotope geometry builders.
 *
 * Computes dual translucent tolerance ghost shells (ξ = -1 inner / ξ = +1 outer / active ξ_k probe),
 * symmetry coupling override pairs with optional clearance caliper linear constraints, and smooth
 * parallel-transport Frenet-frame 3D WAM reachability tubes.
 *
 * Intentionally free of React, DOM, Three.js, and `@modelscript/runtime` imports so it can execute
 * cleanly in both browser bundles and Node unit tests.
 */

import type { Ensemble3DTube } from "@modelscript/simulate";
import type {
  LinearConstraintSpec,
  ZonotopePendingOverride,
  ZonotopeWorkbenchState,
} from "./zonotope-workbench-state.js";

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export interface CadGhostShellSpec {
  componentName: string;
  groupId: number;
  position: [number, number, number];
  rotation: [number, number, number];
  baseScale: [number, number, number];
  dimensions: [number, number, number];
  shapeKind: "box" | "cylinder" | "sphere";
  /** ξ = -1 inner bound: 1 - ε_3d * stressScale (clamped >= 0.1) */
  innerScale: [number, number, number];
  /** ξ = +1 outer bound: 1 + ε_3d * stressScale */
  outerScale: [number, number, number];
  /** Interpolated scale for active ξ_k ∈ [-1, +1] */
  probeScale: [number, number, number];
  xiValue: number;
  epsilon3d: number;
  isViolating: boolean;
  violationReason?: string | undefined;
}

export interface WamTrajectoryWaypoint {
  position: [number, number, number];
  radius: number;
  groupId: number;
}

export interface CadGhostShellComponentInput {
  name: string;
  cad?:
    | {
        position?: [number, number, number] | undefined;
        rotation?: [number, number, number] | undefined;
        scale?: [number, number, number] | undefined;
      }
    | undefined;
  sourceMetadata?:
    | {
        dimensions?: [number, number, number] | undefined;
        position?: [number, number, number] | undefined;
        translation?: [number, number, number] | undefined;
        rotation?: [number, number, number] | undefined;
        scale?: [number, number, number] | undefined;
        primitiveType?: string | undefined;
        parameterName?: string | undefined;
      }
    | undefined;
  shapeType?: string | undefined;
}

export interface CadGhostShellHypergraphSpan {
  groupId: number;
  relTypeId: number;
  relSign: number;
  symbolName?: string | undefined;
  text: string;
}

export interface CadGhostShellHypergraphInput {
  spans: CadGhostShellHypergraphSpan[];
}

export interface SymmetryCouplingPairResult {
  overrides: ZonotopePendingOverride[];
  clearanceConstraint?: LinearConstraintSpec | undefined;
}

export interface WamReachabilityTubeMeshData {
  centers: [number, number, number][];
  radii: number[];
  vertices: number[];
  indices: number[];
}

// ---------------------------------------------------------------------------
// Internal Math Helpers
// ---------------------------------------------------------------------------

const REL_TYPE_GDT_TOLERANCE_CONE = 6;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function cloneVec3(
  v: [number, number, number] | undefined,
  fallback: [number, number, number],
): [number, number, number] {
  if (!v) return [fallback[0], fallback[1], fallback[2]];
  return [
    Number.isFinite(v[0]) ? v[0] : fallback[0],
    Number.isFinite(v[1]) ? v[1] : fallback[1],
    Number.isFinite(v[2]) ? v[2] : fallback[2],
  ];
}

function sanitizeDimensions(v: [number, number, number] | undefined): [number, number, number] {
  if (!v) return [1, 1, 1];
  return [
    Number.isFinite(v[0]) && Math.abs(v[0]) > 1e-6 ? Math.abs(v[0]) : 1,
    Number.isFinite(v[1]) && Math.abs(v[1]) > 1e-6 ? Math.abs(v[1]) : 1,
    Number.isFinite(v[2]) && Math.abs(v[2]) > 1e-6 ? Math.abs(v[2]) : 1,
  ];
}

function resolveShapeKind(
  shapeType?: string | undefined,
  primitiveType?: string | undefined,
): "box" | "cylinder" | "sphere" {
  const hint = `${shapeType ?? ""} ${primitiveType ?? ""}`.toLowerCase();
  if (
    hint.includes("cyl") ||
    hint.includes("pipe") ||
    hint.includes("tube") ||
    hint.includes("cone") ||
    hint.includes("shaft") ||
    hint.includes("rod") ||
    hint.includes("wheel")
  ) {
    return "cylinder";
  }
  if (hint.includes("sph") || hint.includes("ball") || hint.includes("ellipsoid") || hint.includes("orb")) {
    return "sphere";
  }
  return "box";
}

function normalizeIdentifier(name: string): string {
  return name.trim().toLowerCase();
}

function leafIdentifier(name: string): string {
  const trimmed = name.trim();
  const dotIdx = trimmed.lastIndexOf(".");
  return dotIdx >= 0 ? trimmed.slice(dotIdx + 1).toLowerCase() : trimmed.toLowerCase();
}

function spanMatchesName(span: CadGhostShellHypergraphSpan, candidates: string[]): boolean {
  const sym = span.symbolName ? normalizeIdentifier(span.symbolName) : "";
  const symLeaf = span.symbolName ? leafIdentifier(span.symbolName) : "";
  const txt = normalizeIdentifier(span.text);
  const txtLeaf = leafIdentifier(span.text);

  for (const cand of candidates) {
    if (!cand) continue;
    const norm = normalizeIdentifier(cand);
    const leaf = leafIdentifier(cand);
    if (sym && (sym === norm || symLeaf === leaf)) return true;
    if (txt && (txt === norm || txtLeaf === leaf)) return true;
  }
  return false;
}

interface ResolvedGroupBinding {
  groupId: number;
  relSign: number;
}

function resolveComponentGroupBinding(
  comp: CadGhostShellComponentInput,
  fallbackGroupId: number,
  hypergraphRecord: CadGhostShellHypergraphInput | null,
  pendingOverrides: readonly ZonotopePendingOverride[],
): ResolvedGroupBinding {
  const candidates: string[] = [comp.name];
  if (comp.sourceMetadata?.parameterName) {
    candidates.push(comp.sourceMetadata.parameterName);
  }

  // 1. User pending overrides (most recent matching override takes precedence)
  for (let i = pendingOverrides.length - 1; i >= 0; i--) {
    const ov = pendingOverrides[i]!;
    const ovSym = ov.symbolName ? normalizeIdentifier(ov.symbolName) : "";
    const ovSnippet = ov.textSnippet ? normalizeIdentifier(ov.textSnippet) : "";
    for (const cand of candidates) {
      const norm = normalizeIdentifier(cand);
      if ((ovSym && ovSym === norm) || (ovSnippet && ovSnippet === norm)) {
        return {
          groupId: Math.max(0, Math.trunc(ov.groupId)),
          relSign: ov.relSign < 0 ? -1 : 1,
        };
      }
    }
  }

  // 2. Compiled hypergraph record spans (prioritize GDT_TOLERANCE_CONE relTypeId === 6)
  if (hypergraphRecord && hypergraphRecord.spans.length > 0) {
    let bestAny: CadGhostShellHypergraphSpan | null = null;
    for (const span of hypergraphRecord.spans) {
      if (span.groupId <= 0) continue;
      if (!spanMatchesName(span, candidates)) continue;
      if (span.relTypeId === REL_TYPE_GDT_TOLERANCE_CONE) {
        return {
          groupId: Math.trunc(span.groupId),
          relSign: span.relSign < 0 ? -1 : 1,
        };
      }
      if (!bestAny) {
        bestAny = span;
      }
    }
    if (bestAny) {
      return {
        groupId: Math.trunc(bestAny.groupId),
        relSign: bestAny.relSign < 0 ? -1 : 1,
      };
    }
  }

  // 3. Deterministic 1-based group index fallback
  return {
    groupId: fallbackGroupId,
    relSign: 1,
  };
}

function checkConstraintViolationForComponent(
  compName: string,
  paramName: string | undefined,
  constraints: readonly LinearConstraintSpec[],
  specByKey: ReadonlyMap<string, { nominal: number; innerFactor: number; outerFactor: number; probeFactor: number }>,
): string | undefined {
  const keysToMatch = new Set<string>([compName]);
  if (paramName) keysToMatch.add(paramName);

  for (const constraint of constraints) {
    const coeffEntries = Object.entries(constraint.coeffs);
    if (coeffEntries.length === 0) continue;

    let involvesComponent = false;
    for (const [varName] of coeffEntries) {
      if (keysToMatch.has(varName)) {
        involvesComponent = true;
        break;
      }
    }
    if (!involvesComponent) continue;

    // Require all variables referenced by this constraint to be known 3D components/parameters
    let allResolved = true;
    let probeSum = 0;
    let minSum = 0;
    let maxSum = 0;

    for (const [varName, coeff] of coeffEntries) {
      const entry = specByKey.get(varName);
      if (!entry) {
        allResolved = false;
        break;
      }
      const probeVal = entry.nominal * entry.probeFactor;
      const loVal = entry.nominal * entry.innerFactor;
      const hiVal = entry.nominal * entry.outerFactor;

      probeSum += coeff * probeVal;
      if (coeff >= 0) {
        minSum += coeff * loVal;
        maxSum += coeff * hiVal;
      } else {
        minSum += coeff * hiVal;
        maxSum += coeff * loVal;
      }
    }

    if (!allResolved) continue;

    const tol = 1e-6;
    let violated = false;
    if (constraint.sense === "<=") {
      violated = probeSum > constraint.rhs + tol || maxSum > constraint.rhs + tol;
    } else if (constraint.sense === ">=") {
      violated = probeSum < constraint.rhs - tol || minSum < constraint.rhs - tol;
    } else {
      violated =
        Math.abs(probeSum - constraint.rhs) > tol || minSum > constraint.rhs + tol || maxSum < constraint.rhs - tol;
    }

    if (violated) {
      return `Constraint breached: ${constraint.expression}`;
    }
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// 1. Dual Ghost Tolerance Shells Builder
// ---------------------------------------------------------------------------

/**
 * Builds dual translucent ghost tolerance shell specifications for each 3D CAD component.
 *
 * - `innerScale` represents ξ = -1: `1 - ε_3d * stressScale` (clamped `>= 0.1`)
 * - `outerScale` represents ξ = +1: `1 + ε_3d * stressScale`
 * - `probeScale` represents the interpolated geometry at active `ξ_k ∈ [-1, +1]`
 */
export function buildCadGhostShellSpecs(
  components: Array<CadGhostShellComponentInput>,
  hypergraphRecord: CadGhostShellHypergraphInput | null,
  state: ZonotopeWorkbenchState,
  violatingComponentNames?: ReadonlySet<string> | ReadonlyArray<string>,
): CadGhostShellSpec[] {
  const effectiveEps = clamp(state.budgets.cadToleranceFraction * state.stressScale, 0, 0.85);

  const violatingSet = new Set<string>();
  if (violatingComponentNames) {
    for (const name of violatingComponentNames) {
      violatingSet.add(name);
    }
  }

  interface PendingSpec {
    spec: CadGhostShellSpec;
    paramName?: string | undefined;
    nominal: number;
    innerFactor: number;
    outerFactor: number;
    probeFactor: number;
  }

  const pending: PendingSpec[] = [];
  const specByKey = new Map<
    string,
    { nominal: number; innerFactor: number; outerFactor: number; probeFactor: number }
  >();

  for (let i = 0; i < components.length; i++) {
    const comp = components[i]!;
    const binding = resolveComponentGroupBinding(comp, i + 1, hypergraphRecord, state.pendingOverrides);

    const position = cloneVec3(
      comp.cad?.position ?? comp.sourceMetadata?.position ?? comp.sourceMetadata?.translation,
      [0, 0, 0],
    );
    const rotation = cloneVec3(comp.cad?.rotation ?? comp.sourceMetadata?.rotation, [0, 0, 0]);
    const baseScale = cloneVec3(comp.cad?.scale ?? comp.sourceMetadata?.scale, [1, 1, 1]);
    const dimensions = sanitizeDimensions(comp.sourceMetadata?.dimensions);
    const shapeKind = resolveShapeKind(comp.shapeType, comp.sourceMetadata?.primitiveType);

    const isLocked = binding.groupId <= 0;
    const compEps = isLocked ? 0 : effectiveEps;
    const rawXi = isLocked ? 0 : (state.xiByGroupId[binding.groupId] ?? 0);
    const xiValue = isLocked ? 0 : clamp(rawXi, -1, 1) * (binding.relSign < 0 ? -1 : 1);

    const innerFactor = Math.max(0.1, 1 - compEps);
    const outerFactor = 1 + compEps;
    const probeFactor = Math.max(0.1, 1 + compEps * xiValue);

    const paramName = comp.sourceMetadata?.parameterName;
    const explicitViolation = violatingSet.has(comp.name) || (paramName !== undefined && violatingSet.has(paramName));

    const spec: CadGhostShellSpec = {
      componentName: comp.name,
      groupId: binding.groupId,
      position,
      rotation,
      baseScale,
      dimensions,
      shapeKind,
      innerScale: [innerFactor, innerFactor, innerFactor],
      outerScale: [outerFactor, outerFactor, outerFactor],
      probeScale: [probeFactor, probeFactor, probeFactor],
      xiValue,
      epsilon3d: compEps,
      isViolating: explicitViolation,
      ...(explicitViolation ? { violationReason: "Worst-case ξ* tolerance breach" } : {}),
    };

    const nominal = comp.sourceMetadata?.dimensions?.[0] ?? baseScale[0] ?? 1;
    const metric = { nominal, innerFactor, outerFactor, probeFactor };
    specByKey.set(comp.name, metric);
    if (paramName) {
      specByKey.set(paramName, metric);
    }

    pending.push({
      spec,
      paramName,
      nominal,
      innerFactor,
      outerFactor,
      probeFactor,
    });
  }

  if (state.constraints.length > 0) {
    for (const item of pending) {
      if (item.spec.isViolating) continue;
      const reason = checkConstraintViolationForComponent(
        item.spec.componentName,
        item.paramName,
        state.constraints,
        specByKey,
      );
      if (reason) {
        item.spec.isViolating = true;
        item.spec.violationReason = reason;
      }
    }
  }

  return pending.map((p) => p.spec);
}

// ---------------------------------------------------------------------------
// 2. Symmetry Coupling & Clearance Caliper Builder
// ---------------------------------------------------------------------------

/**
 * Produces two `ZonotopePendingOverride` records binding `partA` (`+1`) and `partB` (`sign`)
 * under `groupId` (`modality: "3d"`), plus an optional clearance caliper `LinearConstraintSpec`.
 */
export function buildSymmetryCouplingPair(
  partA: string,
  partB: string,
  sign: 1 | -1,
  groupId: number,
  includeClearanceCaliper?: { minGap: number },
): SymmetryCouplingPairResult {
  const safeGroupId = Math.max(1, Math.trunc(groupId));
  const relTypeB = sign > 0 ? 1 : 2;
  const modeLabel = sign > 0 ? "SYMMETRY +1" : "MIRROR -1";

  const overrides: ZonotopePendingOverride[] = [
    {
      id: `cad-sym-${safeGroupId}-${partA}-anchor`,
      symbolName: partA,
      textSnippet: partA,
      groupId: safeGroupId,
      relTypeId: 1,
      relSign: 1,
      modality: "3d",
      note: `${modeLabel} anchor paired with ${partB}`,
    },
    {
      id: `cad-sym-${safeGroupId}-${partB}-${sign > 0 ? "pos" : "neg"}`,
      symbolName: partB,
      textSnippet: partB,
      groupId: safeGroupId,
      relTypeId: relTypeB,
      relSign: sign,
      modality: "3d",
      note: `${modeLabel} coupled to ${partA}`,
    },
  ];

  if (includeClearanceCaliper === undefined) {
    return { overrides };
  }

  const minGap = Number.isFinite(includeClearanceCaliper.minGap) ? includeClearanceCaliper.minGap : 0;
  const samePart = partA.trim() === partB.trim();
  const clearanceConstraint: LinearConstraintSpec = samePart
    ? {
        id: `cad-clearance-${safeGroupId}-${partA}`,
        expression: `clearance >= ${minGap}`,
        coeffs: { clearance: 1 },
        sense: ">=",
        rhs: minGap,
        modality: "3d",
      }
    : {
        id: `cad-clearance-${safeGroupId}-${partA}-${partB}`,
        expression: `${partA} - ${partB} >= ${minGap}`,
        coeffs: { [partA]: 1, [partB]: -1 },
        sense: ">=",
        rhs: minGap,
        modality: "3d",
      };

  return {
    overrides,
    clearanceConstraint,
  };
}

// ---------------------------------------------------------------------------
// 3. 3D WAM Reachability Tube Builder (Parallel-Transport Frenet Frames)
// ---------------------------------------------------------------------------

type Vec3 = [number, number, number];

function vecSub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function vecDot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function vecCross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function vecLen(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}

function vecNormalize(a: Vec3, fallback: Vec3 = [0, 1, 0]): Vec3 {
  const len = vecLen(a);
  if (!Number.isFinite(len) || len < 1e-9) {
    return [fallback[0], fallback[1], fallback[2]];
  }
  return [a[0] / len, a[1] / len, a[2] / len];
}

function rotateAroundAxis(v: Vec3, axisUnit: Vec3, angleRad: number): Vec3 {
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  const uxv = vecCross(axisUnit, v);
  const udotv = vecDot(axisUnit, v);
  return [
    v[0] * cosA + uxv[0] * sinA + axisUnit[0] * udotv * (1 - cosA),
    v[1] * cosA + uxv[1] * sinA + axisUnit[1] * udotv * (1 - cosA),
    v[2] * cosA + uxv[2] * sinA + axisUnit[2] * udotv * (1 - cosA),
  ];
}

/**
 * Builds a smooth triangulated 3D reachability tube mesh around WAM trajectory waypoints
 * using parallel-transport (Bishop) frames, scaled by `Math.max(0.15, stressScale)`.
 */
export function buildWamReachabilityTubeRings(
  waypoints: WamTrajectoryWaypoint[],
  stressScale: number,
  radialSegments = 16,
): WamReachabilityTubeMeshData {
  const scaleFactor = Math.max(0.15, Number.isFinite(stressScale) ? stressScale : 1.0);
  const centers: [number, number, number][] = waypoints.map((wp) => cloneVec3(wp.position, [0, 0, 0]));
  const radii: number[] = waypoints.map((wp) => {
    const baseR = Number.isFinite(wp.radius) ? Math.abs(wp.radius) : 0.1;
    return Math.max(1e-4, baseR * scaleFactor);
  });

  if (waypoints.length < 2) {
    return { centers, radii, vertices: [], indices: [] };
  }

  const segs = Math.max(3, Math.trunc(radialSegments));
  const n = centers.length;

  // 1. Compute unit tangents along the polyline
  const tangents: Vec3[] = new Array<Vec3>(n);
  for (let i = 0; i < n; i++) {
    let raw: Vec3;
    if (i === 0) {
      raw = vecSub(centers[1]!, centers[0]!);
    } else if (i === n - 1) {
      raw = vecSub(centers[n - 1]!, centers[n - 2]!);
    } else {
      raw = vecSub(centers[i + 1]!, centers[i - 1]!);
      if (vecLen(raw) < 1e-9) {
        raw = vecSub(centers[i + 1]!, centers[i]!);
      }
    }
    const fallback: Vec3 = i > 0 ? tangents[i - 1]! : [0, 1, 0];
    tangents[i] = vecNormalize(raw, fallback);
  }

  // 2. Parallel-transport normal & binormal frames to prevent twist singularities
  const normals: Vec3[] = new Array<Vec3>(n);
  const binormals: Vec3[] = new Array<Vec3>(n);

  const t0 = tangents[0]!;
  const refAxis: Vec3 = Math.abs(t0[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  normals[0] = vecNormalize(vecCross(t0, refAxis), [1, 0, 0]);
  binormals[0] = vecNormalize(vecCross(t0, normals[0]!), [0, 0, 1]);

  for (let i = 1; i < n; i++) {
    const prevT = tangents[i - 1]!;
    const currT = tangents[i]!;
    const prevN = normals[i - 1]!;

    const rotAxis = vecCross(prevT, currT);
    const rotAxisLen = vecLen(rotAxis);
    let nextN: Vec3;

    if (rotAxisLen > 1e-7) {
      const unitAxis: Vec3 = [rotAxis[0] / rotAxisLen, rotAxis[1] / rotAxisLen, rotAxis[2] / rotAxisLen];
      const cosTheta = clamp(vecDot(prevT, currT), -1, 1);
      const theta = Math.acos(cosTheta);
      nextN = rotateAroundAxis(prevN, unitAxis, theta);
    } else if (vecDot(prevT, currT) < -0.9999) {
      nextN = [-prevN[0], -prevN[1], -prevN[2]];
    } else {
      nextN = [prevN[0], prevN[1], prevN[2]];
    }

    // Gram-Schmidt re-orthogonalization against currT
    const proj = vecDot(nextN, currT);
    const ortho: Vec3 = [nextN[0] - currT[0] * proj, nextN[1] - currT[1] * proj, nextN[2] - currT[2] * proj];
    normals[i] = vecNormalize(ortho, prevN);
    binormals[i] = vecNormalize(vecCross(currT, normals[i]!), binormals[i - 1]!);
  }

  // 3. Emit ring vertices
  const vertices: number[] = [];
  for (let i = 0; i < n; i++) {
    const c = centers[i]!;
    const r = radii[i]!;
    const norm = normals[i]!;
    const binorm = binormals[i]!;

    for (let j = 0; j < segs; j++) {
      const angle = (j / segs) * Math.PI * 2;
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      const vx = c[0] + r * (cosA * norm[0] + sinA * binorm[0]);
      const vy = c[1] + r * (cosA * norm[1] + sinA * binorm[1]);
      const vz = c[2] + r * (cosA * norm[2] + sinA * binorm[2]);
      vertices.push(vx, vy, vz);
    }
  }

  // 4. Emit triangle strip indices connecting consecutive rings
  const indices: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const ringA = i * segs;
    const ringB = (i + 1) * segs;
    for (let j = 0; j < segs; j++) {
      const jNext = (j + 1) % segs;
      const a = ringA + j;
      const b = ringA + jNext;
      const c = ringB + j;
      const d = ringB + jNext;
      indices.push(a, c, b, b, c, d);
    }
  }

  return { centers, radii, vertices, indices };
}

// ---------------------------------------------------------------------------
// 4. Heuristic WAM Waypoint Extractor for URDF / Robotics Assemblies
// ---------------------------------------------------------------------------

const ROBOTICS_PART_PATTERN =
  /(link|joint|arm|wrist|elbow|shoulder|effector|gripper|base_link|robot|wam|manipulator|urdf|actuator|flange)/i;

/**
 * Derives default WAM reachability tube waypoints when viewing a URDF / robotics kinematic chain
 * and no explicit `wamWaypoints` were supplied by the host.
 */
export function inferWamWaypointsFromSpecs(specs: readonly CadGhostShellSpec[]): WamTrajectoryWaypoint[] {
  if (specs.length < 2) return [];
  const roboticsSpecs = specs.filter((s) => ROBOTICS_PART_PATTERN.test(s.componentName));
  if (roboticsSpecs.length < 2) return [];

  return roboticsSpecs.map((s) => {
    const maxDim = Math.max(
      s.dimensions[0] * Math.abs(s.baseScale[0]),
      s.dimensions[1] * Math.abs(s.baseScale[1]),
      s.dimensions[2] * Math.abs(s.baseScale[2]),
    );
    return {
      position: [s.position[0], s.position[1], s.position[2]],
      radius: Math.max(0.08, maxDim * 0.22),
      groupId: Math.max(1, s.groupId),
    };
  });
}

// ---------------------------------------------------------------------------
// 5. Anisotropic 3D Ensemble Tubes, Swept Ribbons & Time Cross-Section Rings
// ---------------------------------------------------------------------------

export type EnsembleTubeColorMode = "robustness" | "spread" | "time";

export interface AnisotropicTubeMeshData {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
  ringVertexCount: number;
  stepCount: number;
}

function rgbRampRobustness(rho: number): [number, number, number] {
  if (rho < 0) return [0.937, 0.267, 0.267]; // #ef4444 crimson
  if (rho < 0.2) return [0.961, 0.62, 0.043]; // #f59e0b amber
  return [0.063, 0.725, 0.506]; // #10b981 emerald
}

function rgbRampCoolWarm(t: number): [number, number, number] {
  const u = clamp(t, 0, 1);
  if (u < 0.5) {
    const s = u * 2;
    return [0.22 * (1 - s) + 0.06 * s, 0.74 * (1 - s) + 0.73 * s, 0.97 * (1 - s) + 0.51 * s];
  }
  const s = (u - 0.5) * 2;
  return [0.06 * (1 - s) + 0.96 * s, 0.73 * (1 - s) + 0.45 * s, 0.51 * (1 - s) + 0.25 * s];
}

function computeParallelTransportFrames(centers: Vec3[]): { tangents: Vec3[]; normals: Vec3[]; binormals: Vec3[] } {
  const n = centers.length;
  const tangents: Vec3[] = new Array<Vec3>(n);
  const normals: Vec3[] = new Array<Vec3>(n);
  const binormals: Vec3[] = new Array<Vec3>(n);
  if (n === 0) return { tangents, normals, binormals };

  for (let i = 0; i < n; i++) {
    let raw: Vec3;
    if (n === 1) {
      raw = [1, 0, 0];
    } else if (i === 0) {
      raw = vecSub(centers[1]!, centers[0]!);
    } else if (i === n - 1) {
      raw = vecSub(centers[n - 1]!, centers[n - 2]!);
    } else {
      raw = vecSub(centers[i + 1]!, centers[i - 1]!);
      if (vecLen(raw) < 1e-9) raw = vecSub(centers[i + 1]!, centers[i]!);
    }
    const fallback: Vec3 = i > 0 ? tangents[i - 1]! : [1, 0, 0];
    tangents[i] = vecNormalize(raw, fallback);
  }

  const t0 = tangents[0]!;
  const refAxis: Vec3 = Math.abs(t0[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  normals[0] = vecNormalize(vecCross(t0, refAxis), [1, 0, 0]);
  binormals[0] = vecNormalize(vecCross(t0, normals[0]!), [0, 0, 1]);

  for (let i = 1; i < n; i++) {
    const prevT = tangents[i - 1]!;
    const currT = tangents[i]!;
    const prevN = normals[i - 1]!;
    const rotAxis = vecCross(prevT, currT);
    const rotAxisLen = vecLen(rotAxis);
    let nextN: Vec3;

    if (rotAxisLen > 1e-7) {
      const unitAxis: Vec3 = [rotAxis[0] / rotAxisLen, rotAxis[1] / rotAxisLen, rotAxis[2] / rotAxisLen];
      const cosTheta = clamp(vecDot(prevT, currT), -1, 1);
      nextN = rotateAroundAxis(prevN, unitAxis, Math.acos(cosTheta));
    } else if (vecDot(prevT, currT) < -0.9999) {
      nextN = [-prevN[0], -prevN[1], -prevN[2]];
    } else {
      nextN = [prevN[0], prevN[1], prevN[2]];
    }

    const proj = vecDot(nextN, currT);
    const ortho: Vec3 = [nextN[0] - currT[0] * proj, nextN[1] - currT[1] * proj, nextN[2] - currT[2] * proj];
    normals[i] = vecNormalize(ortho, prevN);
    binormals[i] = vecNormalize(vecCross(currT, normals[i]!), binormals[i - 1]!);
  }

  return { tangents, normals, binormals };
}

/**
 * Builds an anisotropic 3D swept tube mesh from an `Ensemble3DTube` (Monte Carlo ellipsoidal
 * covariance tube, formal zonotope flowpipe, or deterministic envelope tube).
 */
export function buildAnisotropicTubeMeshData(
  tube: Ensemble3DTube,
  colorMode: EnsembleTubeColorMode = "robustness",
  radialSegments = 16,
  useInnerRadii = false,
): AnisotropicTubeMeshData {
  const n = Math.floor(tube.centers.length / 3);
  const segs = Math.max(6, Math.trunc(radialSegments));
  if (n < 2) {
    return {
      positions: new Float32Array(0),
      normals: new Float32Array(0),
      colors: new Float32Array(0),
      indices: new Uint32Array(0),
      ringVertexCount: segs,
      stepCount: 0,
    };
  }

  const centers: Vec3[] = new Array<Vec3>(n);
  for (let i = 0; i < n; i++) {
    centers[i] = [tube.centers[i * 3]!, tube.centers[i * 3 + 1]!, tube.centers[i * 3 + 2]!];
  }

  const { tangents, normals, binormals } = computeParallelTransportFrames(centers);
  const radiiSrc = useInnerRadii && tube.innerRadii ? tube.innerRadii : tube.radii;

  let maxSpread = 1e-6;
  for (let i = 0; i < n; i++) {
    const rx = radiiSrc[i * 3] ?? 0.01;
    const ry = radiiSrc[i * 3 + 1] ?? 0.01;
    const rz = radiiSrc[i * 3 + 2] ?? 0.01;
    const mag = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (mag > maxSpread) maxSpread = mag;
  }

  const vertCount = n * segs;
  const positions = new Float32Array(vertCount * 3);
  const vertNormals = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);

  for (let i = 0; i < n; i++) {
    const c = centers[i]!;
    const rx = Math.max(0.004, radiiSrc[i * 3] ?? 0.01);
    const ry = Math.max(0.004, radiiSrc[i * 3 + 1] ?? 0.01);
    const rz = Math.max(0.004, radiiSrc[i * 3 + 2] ?? 0.01);
    const hasAxes = tube.principalAxes && tube.principalAxes.length >= (i + 1) * 9;

    // Select 2 cross-sectional basis axes perpendicular to tangent
    let ax1: Vec3;
    let ax2: Vec3;
    let rad1: number;
    let rad2: number;

    if (hasAxes) {
      const aOff = i * 9;
      const e0: Vec3 = [tube.principalAxes![aOff]!, tube.principalAxes![aOff + 1]!, tube.principalAxes![aOff + 2]!];
      const e1: Vec3 = [tube.principalAxes![aOff + 3]!, tube.principalAxes![aOff + 4]!, tube.principalAxes![aOff + 5]!];
      const e2: Vec3 = [tube.principalAxes![aOff + 6]!, tube.principalAxes![aOff + 7]!, tube.principalAxes![aOff + 8]!];
      const tang = tangents[i]!;
      const d0 = Math.abs(vecDot(e0, tang));
      const d1 = Math.abs(vecDot(e1, tang));
      const d2 = Math.abs(vecDot(e2, tang));
      // Pick the 2 eigenvectors most orthogonal to tangent, projecting out any residual tangent component
      const pairs: Array<{ vec: Vec3; r: number; dotT: number }> = [
        { vec: e0, r: rx, dotT: d0 },
        { vec: e1, r: ry, dotT: d1 },
        { vec: e2, r: rz, dotT: d2 },
      ];
      pairs.sort((a, b) => a.dotT - b.dotT);
      const pA = pairs[0]!;
      const pB = pairs[1]!;
      const projA = vecDot(pA.vec, tang);
      ax1 = vecNormalize(
        [pA.vec[0] - tang[0] * projA, pA.vec[1] - tang[1] * projA, pA.vec[2] - tang[2] * projA],
        normals[i]!,
      );
      ax2 = vecNormalize(vecCross(tang, ax1), binormals[i]!);
      rad1 = pA.r;
      rad2 = pB.r;
    } else {
      ax1 = normals[i]!;
      ax2 = binormals[i]!;
      // Project world-axis anisotropic radii onto normal & binormal frame
      rad1 = Math.sqrt(ax1[0] * rx * (ax1[0] * rx) + ax1[1] * ry * (ax1[1] * ry) + ax1[2] * rz * (ax1[2] * rz));
      rad2 = Math.sqrt(ax2[0] * rx * (ax2[0] * rx) + ax2[1] * ry * (ax2[1] * ry) + ax2[2] * rz * (ax2[2] * rz));
    }

    let rgb: [number, number, number];
    if (colorMode === "time") {
      rgb = rgbRampCoolWarm(i / Math.max(1, n - 1));
    } else if (colorMode === "spread") {
      const mag = Math.sqrt(rx * rx + ry * ry + rz * rz);
      rgb = rgbRampCoolWarm(mag / maxSpread);
    } else {
      const rho = tube.robustness?.[i] ?? 1.0;
      rgb = rgbRampRobustness(rho);
    }

    for (let j = 0; j < segs; j++) {
      const angle = (j / segs) * Math.PI * 2;
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);

      const ox = cosA * rad1 * ax1[0] + sinA * rad2 * ax2[0];
      const oy = cosA * rad1 * ax1[1] + sinA * rad2 * ax2[1];
      const oz = cosA * rad1 * ax1[2] + sinA * rad2 * ax2[2];

      const vIdx = (i * segs + j) * 3;
      positions[vIdx] = c[0] + ox;
      positions[vIdx + 1] = c[1] + oy;
      positions[vIdx + 2] = c[2] + oz;

      const nVec = vecNormalize([ox, oy, oz], ax1);
      vertNormals[vIdx] = nVec[0];
      vertNormals[vIdx + 1] = nVec[1];
      vertNormals[vIdx + 2] = nVec[2];

      colors[vIdx] = rgb[0];
      colors[vIdx + 1] = rgb[1];
      colors[vIdx + 2] = rgb[2];
    }
  }

  const indices = new Uint32Array((n - 1) * segs * 6);
  let ptr = 0;
  for (let i = 0; i < n - 1; i++) {
    const ringA = i * segs;
    const ringB = (i + 1) * segs;
    for (let j = 0; j < segs; j++) {
      const jNext = (j + 1) % segs;
      const a = ringA + j;
      const b = ringA + jNext;
      const c = ringB + j;
      const d = ringB + jNext;
      indices[ptr++] = a;
      indices[ptr++] = c;
      indices[ptr++] = b;
      indices[ptr++] = b;
      indices[ptr++] = c;
      indices[ptr++] = d;
    }
  }

  return { positions, normals: vertNormals, colors, indices, ringVertexCount: segs, stepCount: n };
}

/**
 * Lofts a 2D shaded ribbon surface for a 1D deterministic parameter sweep across 3D trajectories.
 */
export function buildSweptRibbonMeshData(
  ribbonGrid: NonNullable<Ensemble3DTube["ribbonGrid"]>,
  robustness?: number[],
): AnisotropicTubeMeshData {
  const numParams = ribbonGrid.paramValues.length;
  const numSteps = numParams > 0 ? Math.floor(ribbonGrid.positions.length / (numParams * 3)) : 0;
  if (numParams < 2 || numSteps < 2) {
    return {
      positions: new Float32Array(0),
      normals: new Float32Array(0),
      colors: new Float32Array(0),
      indices: new Uint32Array(0),
      ringVertexCount: numParams,
      stepCount: numSteps,
    };
  }

  const vertCount = numParams * numSteps;
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);

  for (let p = 0; p < numParams; p++) {
    const paramFrac = numParams > 1 ? p / (numParams - 1) : 0.5;
    const baseRgb = rgbRampCoolWarm(paramFrac);
    for (let t = 0; t < numSteps; t++) {
      const srcIdx = (p * numSteps + t) * 3;
      const dstIdx = (t * numParams + p) * 3;
      positions[dstIdx] = ribbonGrid.positions[srcIdx]!;
      positions[dstIdx + 1] = ribbonGrid.positions[srcIdx + 1]!;
      positions[dstIdx + 2] = ribbonGrid.positions[srcIdx + 2]!;

      const rho = robustness?.[t] ?? 1.0;
      const rgb = rho < 0 ? rgbRampRobustness(rho) : baseRgb;
      colors[dstIdx] = rgb[0];
      colors[dstIdx + 1] = rgb[1];
      colors[dstIdx + 2] = rgb[2];
    }
  }

  // Approximate smooth surface normals from finite differences along time & parameter axes
  for (let t = 0; t < numSteps; t++) {
    for (let p = 0; p < numParams; p++) {
      const tPrev = Math.max(0, t - 1);
      const tNext = Math.min(numSteps - 1, t + 1);
      const pPrev = Math.max(0, p - 1);
      const pNext = Math.min(numParams - 1, p + 1);

      const dtIdxA = (tPrev * numParams + p) * 3;
      const dtIdxB = (tNext * numParams + p) * 3;
      const dpIdxA = (t * numParams + pPrev) * 3;
      const dpIdxB = (t * numParams + pNext) * 3;

      const dT: Vec3 = [
        positions[dtIdxB]! - positions[dtIdxA]!,
        positions[dtIdxB + 1]! - positions[dtIdxA + 1]!,
        positions[dtIdxB + 2]! - positions[dtIdxA + 2]!,
      ];
      const dP: Vec3 = [
        positions[dpIdxB]! - positions[dpIdxA]!,
        positions[dpIdxB + 1]! - positions[dpIdxA + 1]!,
        positions[dpIdxB + 2]! - positions[dpIdxA + 2]!,
      ];
      const nVec = vecNormalize(vecCross(dT, dP), [0, 1, 0]);
      const idx = (t * numParams + p) * 3;
      normals[idx] = nVec[0];
      normals[idx + 1] = nVec[1];
      normals[idx + 2] = nVec[2];
    }
  }

  const indices = new Uint32Array((numSteps - 1) * (numParams - 1) * 6);
  let ptr = 0;
  for (let t = 0; t < numSteps - 1; t++) {
    for (let p = 0; p < numParams - 1; p++) {
      const a = t * numParams + p;
      const b = t * numParams + p + 1;
      const c = (t + 1) * numParams + p;
      const d = (t + 1) * numParams + p + 1;
      indices[ptr++] = a;
      indices[ptr++] = c;
      indices[ptr++] = b;
      indices[ptr++] = b;
      indices[ptr++] = c;
      indices[ptr++] = d;
    }
  }

  return { positions, normals, colors, indices, ringVertexCount: numParams, stepCount: numSteps };
}

/**
 * Samples a closed 3D polyline ring representing the cross-section uncertainty slice
 * of an `Ensemble3DTube` at arbitrary playback time `t`.
 */
export function sampleTubeCrossSectionRing(tube: Ensemble3DTube, time: number, radialSegments = 24): Float32Array {
  const n = Math.min(tube.times.length, Math.floor(tube.centers.length / 3));
  const segs = Math.max(6, Math.trunc(radialSegments));
  const out = new Float32Array(segs * 3);
  if (n === 0) return out;

  // Binary / linear find time bracket
  let idx0 = 0;
  let idx1 = 0;
  let alpha = 0;
  if (n > 1) {
    if (time <= tube.times[0]!) {
      idx0 = 0;
      idx1 = 1;
      alpha = 0;
    } else if (time >= tube.times[n - 1]!) {
      idx0 = n - 2;
      idx1 = n - 1;
      alpha = 1;
    } else {
      for (let i = 0; i < n - 1; i++) {
        const t0 = tube.times[i]!;
        const t1 = tube.times[i + 1]!;
        if (time >= t0 && time <= t1) {
          idx0 = i;
          idx1 = i + 1;
          alpha = t1 > t0 ? (time - t0) / (t1 - t0) : 0;
          break;
        }
      }
    }
  }

  const c: Vec3 = [
    tube.centers[idx0 * 3]! * (1 - alpha) + tube.centers[idx1 * 3]! * alpha,
    tube.centers[idx0 * 3 + 1]! * (1 - alpha) + tube.centers[idx1 * 3 + 1]! * alpha,
    tube.centers[idx0 * 3 + 2]! * (1 - alpha) + tube.centers[idx1 * 3 + 2]! * alpha,
  ];
  const rx = Math.max(0.005, (tube.radii[idx0 * 3] ?? 0.01) * (1 - alpha) + (tube.radii[idx1 * 3] ?? 0.01) * alpha);
  const ry = Math.max(
    0.005,
    (tube.radii[idx0 * 3 + 1] ?? 0.01) * (1 - alpha) + (tube.radii[idx1 * 3 + 1] ?? 0.01) * alpha,
  );
  const rz = Math.max(
    0.005,
    (tube.radii[idx0 * 3 + 2] ?? 0.01) * (1 - alpha) + (tube.radii[idx1 * 3 + 2] ?? 0.01) * alpha,
  );

  const p0: Vec3 = [tube.centers[idx0 * 3]!, tube.centers[idx0 * 3 + 1]!, tube.centers[idx0 * 3 + 2]!];
  const p1: Vec3 = [tube.centers[idx1 * 3]!, tube.centers[idx1 * 3 + 1]!, tube.centers[idx1 * 3 + 2]!];
  const tang = vecNormalize(vecSub(p1, p0), [1, 0, 0]);
  const refAxis: Vec3 = Math.abs(tang[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const ax1 = vecNormalize(vecCross(tang, refAxis), [1, 0, 0]);
  const ax2 = vecNormalize(vecCross(tang, ax1), [0, 0, 1]);

  const rad1 = Math.sqrt((ax1[0] * rx) ** 2 + (ax1[1] * ry) ** 2 + (ax1[2] * rz) ** 2);
  const rad2 = Math.sqrt((ax2[0] * rx) ** 2 + (ax2[1] * ry) ** 2 + (ax2[2] * rz) ** 2);

  for (let j = 0; j < segs; j++) {
    const a = (j / segs) * Math.PI * 2;
    const cosA = Math.cos(a);
    const sinA = Math.sin(a);
    out[j * 3] = c[0] + cosA * rad1 * ax1[0] + sinA * rad2 * ax2[0];
    out[j * 3 + 1] = c[1] + cosA * rad1 * ax1[1] + sinA * rad2 * ax2[1];
    out[j * 3 + 2] = c[2] + cosA * rad1 * ax1[2] + sinA * rad2 * ax2[2];
  }
  return out;
}
