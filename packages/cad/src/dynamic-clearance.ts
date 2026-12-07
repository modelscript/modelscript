// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Reachability-Certified Dynamic Spatial Clearance Verifier.
 *
 * Bridges continuous reachability flowpipes (from Modelica & SysML v2 hybrid automata)
 * directly into 3D CAD assemblies. Validates that moving mechanical parts maintain required
 * spatial clearance and avoid geometric collisions across all reachable continuous states,
 * dynamic disturbances, and parameter variations.
 */

import { getDefaultWasmExports } from "@modelscript/runtime";
import { assembly, part } from "./assembly.js";
import {
  computeAABBClosestPoints,
  computeAABBDistance,
  computeSolidAABB,
  resolveClearanceRule,
  type AABB,
  type ClearanceConstraint,
} from "./clearance.js";
import { rotate, scale, translate } from "./transforms.js";
import { SolidKind, type Assembly, type PartEntry, type Solid } from "./types.js";

export interface IntervalBox {
  lo: number;
  hi: number;
}

/**
 * Dynamic deformation / morphing binding for soft-tissue and compliant organ bodies (e.g. contracting ventricles).
 */
export interface DynamicDeformationBinding {
  /**
   * Scaling mode for soft-tissue/cavity deformations:
   * - "volume_radial": uniform scaling s = (V / V_ref)^(1/3) relative to reference volume
   * - "anisotropic": independent directional scaling along x, y, and z axes
   * - "modal": displacement along pre-computed shape modes
   */
  mode?: "volume_radial" | "anisotropic" | "modal" | undefined;
  /** Reference initial volume V0 for volume_radial scaling (default: 1.0) */
  referenceVolume?: number | undefined;
  /** State variable or constant driving cavity volume V(t) */
  volume?: string | number | undefined;
  /** Explicit anisotropic scale factors or state variable names */
  scale?:
    | {
        x?: string | number | undefined;
        y?: string | number | undefined;
        z?: string | number | undefined;
      }
    | undefined;
  /** Anchor point / center of deformation (default: center of initial bounding box) */
  anchorOrigin?: [number, number, number] | undefined;
  /** Modal displacement weights mapped to state variables (for modal skinning) */
  modalWeights?: Record<string, string | number> | undefined;
}

export interface DynamicTransformBinding {
  partName: string;
  /**
   * Translation offset bindings. Values can be:
   * - A string matching a state variable name (e.g. "suspension.x")
   * - A numeric index into the state vector (e.g. 0)
   * - A static numeric offset
   */
  translation?:
    | {
        x?: string | number | undefined;
        y?: string | number | undefined;
        z?: string | number | undefined;
      }
    | undefined;
  /**
   * Rotation offset binding around an axis. Angle can be state variable name or index in radians or degrees.
   */
  rotation?:
    | {
        axis: [number, number, number];
        angle: string | number;
        inDegrees?: boolean | undefined;
      }
    | undefined;
  /**
   * Optional deformation/morphing binding for soft-tissue or compliant organ bodies.
   */
  deformation?: DynamicDeformationBinding | undefined;
}

export interface TrajectoryStepEnclosure {
  time: number;
  /** Enclosure bounds per state variable name or array index */
  states: Record<string, IntervalBox> | IntervalBox[];
  /** Nominal center trajectory values */
  nominal?: Record<string, number> | number[] | undefined;
}

export interface DynamicClearanceOptions {
  assembly: Assembly;
  bindings: DynamicTransformBinding[];
  trajectory: TrajectoryStepEnclosure[];
  defaultMinClearance?: number | undefined;
  specificRules?: ClearanceConstraint[] | undefined;
}

export interface DynamicClearanceViolation {
  partA: string;
  partB: string;
  time: number;
  actualDistance: number;
  requiredClearance: number;
  status: "collision" | "clearance_violation";
  description: string;
}

export interface DynamicClearanceReport {
  assemblyName: string;
  isCertifiedSafe: boolean;
  worstMargin: number;
  worstCaseTime?: number | undefined;
  violations: DynamicClearanceViolation[];
  timeHistory: {
    time: number;
    minDistance: number;
    closestPair: [string, string];
    closestPoints?: [[number, number, number], [number, number, number]] | undefined;
  }[];
  counterexampleAssembly?: Assembly | undefined;
  summary: string;
}

/**
 * Extracts the interval [lo, hi] for a specified state key or index from step states.
 */
function resolveInterval(
  states: Record<string, IntervalBox> | IntervalBox[],
  keyOrIndex: string | number | undefined,
): IntervalBox {
  if (keyOrIndex === undefined) return { lo: 0, hi: 0 };
  if (typeof keyOrIndex === "number") {
    if (Array.isArray(states) && states[keyOrIndex]) {
      return states[keyOrIndex]!;
    }
    const asStr = String(keyOrIndex);
    if (!Array.isArray(states) && states[asStr]) {
      return states[asStr]!;
    }
    return { lo: keyOrIndex, hi: keyOrIndex };
  }

  // Key is string
  if (!Array.isArray(states) && states[keyOrIndex]) {
    return states[keyOrIndex]!;
  }

  // Check if string is parseable number
  const num = parseFloat(keyOrIndex);
  if (!isNaN(num) && Array.isArray(states) && states[num]) {
    return states[num]!;
  }

  return { lo: 0, hi: 0 };
}

/**
 * Extracts nominal point value for a state key or index.
 */
function resolveNominal(
  nominal: Record<string, number> | number[] | undefined,
  fallbackStates: Record<string, IntervalBox> | IntervalBox[],
  keyOrIndex: string | number | undefined,
): number {
  if (keyOrIndex === undefined) return 0;
  if (nominal) {
    if (typeof keyOrIndex === "number" && Array.isArray(nominal) && nominal[keyOrIndex] !== undefined) {
      return nominal[keyOrIndex]!;
    }
    if (typeof keyOrIndex === "string" && !Array.isArray(nominal) && nominal[keyOrIndex] !== undefined) {
      return nominal[keyOrIndex]!;
    }
  }
  const intv = resolveInterval(fallbackStates, keyOrIndex);
  return (intv.lo + intv.hi) / 2;
}

function getLeafSolidName(s: Solid): string {
  if (
    s.kind === SolidKind.Transform ||
    s.kind === SolidKind.Fillet ||
    s.kind === SolidKind.Chamfer ||
    s.kind === SolidKind.Shell ||
    s.kind === SolidKind.OffsetFace ||
    s.kind === SolidKind.DeleteFaces ||
    s.kind === SolidKind.LinearPattern ||
    s.kind === SolidKind.CircularPattern ||
    s.kind === SolidKind.TaggedPatch
  ) {
    return getLeafSolidName(s.child);
  }
  return s.name;
}

interface DynamicClearanceWasmExports {
  memory: { buffer: ArrayBuffer };
  alloc?: (size: number) => number;
  free?: (ptr: number) => void;
  atomicChunkAlloc?: (size: number) => number;
  atomicChunkFree?: (ptr: number) => void;
  cad_free_buffer?: (ptr: number) => void;
  cad_dynamic_clearance_trajectory?: (
    partsMetaPtr: number,
    numParts: number,
    numSteps: number,
    transformsPtr: number,
    thermalMarginsPtr: number,
    thermalMarginsMode: number,
    constraintsPtr: number,
    numConstraints: number,
    defaultMinClearance: number,
    outStepHistoryPtr: number,
    outSummaryPtr: number,
  ) => number;
}

interface PreparedBasePart {
  name: string;
  fullName: string;
  originalSolid: Solid;
  baseAABB: AABB;
  material: PartEntry["material"];
  color: PartEntry["color"];
}

function getDynamicClearanceWasmExports(): DynamicClearanceWasmExports | null {
  try {
    return (getDefaultWasmExports() as DynamicClearanceWasmExports | null) ?? null;
  } catch {
    return null;
  }
}

function getDynamicClearanceAllocator(
  wasm: DynamicClearanceWasmExports,
): { alloc: (bytes: number) => number; free: (ptr: number) => void } | null {
  if (typeof wasm.atomicChunkAlloc === "function") {
    const freeFn =
      typeof wasm.atomicChunkFree === "function"
        ? wasm.atomicChunkFree
        : typeof wasm.cad_free_buffer === "function"
          ? wasm.cad_free_buffer
          : null;
    if (freeFn) {
      return { alloc: wasm.atomicChunkAlloc, free: freeFn };
    }
  }
  if (typeof wasm.alloc === "function" && typeof wasm.free === "function") {
    return { alloc: wasm.alloc, free: wasm.free };
  }
  return null;
}

function resolvePartBinding(
  p: PreparedBasePart,
  bindingMap: Map<string, DynamicTransformBinding>,
  bindings: DynamicTransformBinding[],
): DynamicTransformBinding | undefined {
  return (
    bindingMap.get(p.name) || bindingMap.get(p.fullName) || bindings.find((b) => p.fullName.endsWith(`_${b.partName}`))
  );
}

function computeTranslationStepBox(
  baseAABB: AABB,
  binding: DynamicTransformBinding | undefined,
  step: TrajectoryStepEnclosure,
): AABB {
  if (!binding?.translation) {
    return baseAABB;
  }
  const dx = resolveInterval(step.states, binding.translation.x);
  const dy = resolveInterval(step.states, binding.translation.y);
  const dz = resolveInterval(step.states, binding.translation.z);
  return {
    min: [baseAABB.min[0] + dx.lo, baseAABB.min[1] + dy.lo, baseAABB.min[2] + dz.lo],
    max: [baseAABB.max[0] + dx.hi, baseAABB.max[1] + dy.hi, baseAABB.max[2] + dz.hi],
  };
}

function buildCounterexampleAssembly(
  asmName: string,
  worstTime: number | undefined,
  worstStepEnclosure: TrajectoryStepEnclosure,
  baseParts: PreparedBasePart[],
  bindingMap: Map<string, DynamicTransformBinding>,
  bindings: DynamicTransformBinding[],
): Assembly {
  const cexParts: PartEntry[] = baseParts.map((p) => {
    const binding = resolvePartBinding(p, bindingMap, bindings);
    if (!binding) return part(p.originalSolid, { material: p.material, color: p.color });

    let solid = p.originalSolid;
    if (binding.translation) {
      const nx = resolveNominal(worstStepEnclosure.nominal, worstStepEnclosure.states, binding.translation.x);
      const ny = resolveNominal(worstStepEnclosure.nominal, worstStepEnclosure.states, binding.translation.y);
      const nz = resolveNominal(worstStepEnclosure.nominal, worstStepEnclosure.states, binding.translation.z);
      solid = translate(solid, [nx, ny, nz]);
    }
    if (binding.rotation) {
      const factor = binding.rotation.inDegrees ? 1.0 : 180 / Math.PI;
      const nAngle =
        resolveNominal(worstStepEnclosure.nominal, worstStepEnclosure.states, binding.rotation.angle) * factor;
      solid = rotate(solid, binding.rotation.axis, nAngle);
    }
    if (binding.deformation) {
      const def = binding.deformation;
      const baseBox = p.baseAABB;
      const anchor = def.anchorOrigin || [
        (baseBox.min[0] + baseBox.max[0]) / 2,
        (baseBox.min[1] + baseBox.max[1]) / 2,
        (baseBox.min[2] + baseBox.max[2]) / 2,
      ];
      let nx = 1.0,
        ny = 1.0,
        nz = 1.0;
      if (def.volume !== undefined) {
        const nV = resolveNominal(worstStepEnclosure.nominal, worstStepEnclosure.states, def.volume);
        const v0 = def.referenceVolume && def.referenceVolume > 0 ? def.referenceVolume : 1.0;
        const nScale = Math.cbrt(Math.max(1e-9, nV) / v0);
        nx = ny = nz = nScale;
      }
      if (def.scale) {
        if (def.scale.x !== undefined)
          nx *= resolveNominal(worstStepEnclosure.nominal, worstStepEnclosure.states, def.scale.x);
        if (def.scale.y !== undefined)
          ny *= resolveNominal(worstStepEnclosure.nominal, worstStepEnclosure.states, def.scale.y);
        if (def.scale.z !== undefined)
          nz *= resolveNominal(worstStepEnclosure.nominal, worstStepEnclosure.states, def.scale.z);
      }
      solid = translate(solid, [-anchor[0], -anchor[1], -anchor[2]]);
      solid = scale(solid, [nx, ny, nz]);
      solid = translate(solid, [anchor[0], anchor[1], anchor[2]]);
    }
    return part(solid, { material: p.material, color: p.color });
  });

  return assembly(`${asmName}_Counterexample_t${worstTime?.toFixed(2)}`, cexParts);
}

function runWasmDynamicClearance(
  asmName: string,
  baseParts: PreparedBasePart[],
  bindingMap: Map<string, DynamicTransformBinding>,
  bindings: DynamicTransformBinding[],
  trajectory: TrajectoryStepEnclosure[],
  defaultMinClearance: number,
  specificRules: ClearanceConstraint[],
): DynamicClearanceReport | null {
  const numParts = baseParts.length;
  const numSteps = trajectory.length;
  if (numParts < 2 || numSteps <= 0) {
    return null;
  }

  const wasm = getDynamicClearanceWasmExports();
  const allocator =
    wasm && typeof wasm.cad_dynamic_clearance_trajectory === "function" ? getDynamicClearanceAllocator(wasm) : null;
  if (!wasm || typeof wasm.cad_dynamic_clearance_trajectory !== "function" || !allocator) {
    return null;
  }

  const partBindings: (DynamicTransformBinding | undefined)[] = new Array(numParts);
  const centers: [number, number, number][] = new Array(numParts);
  const halfExtents: [number, number, number][] = new Array(numParts);

  for (let p = 0; p < numParts; p++) {
    const bp = baseParts[p]!;
    const binding = resolvePartBinding(bp, bindingMap, bindings);
    if (binding?.rotation || binding?.deformation) {
      return null;
    }
    partBindings[p] = binding;
    const b = bp.baseAABB;
    centers[p] = [(b.min[0] + b.max[0]) * 0.5, (b.min[1] + b.max[1]) * 0.5, (b.min[2] + b.max[2]) * 0.5];
    halfExtents[p] = [(b.max[0] - b.min[0]) * 0.5, (b.max[1] - b.min[1]) * 0.5, (b.max[2] - b.min[2]) * 0.5];
  }

  // Build clearance rules prioritized identically to resolveClearanceRule
  const resolvedConstraints: { i: number; j: number; req: number }[] = [];
  for (let i = 0; i < numParts; i++) {
    for (let j = i + 1; j < numParts; j++) {
      const req = resolveClearanceRule(baseParts[i]!.name, baseParts[j]!.name, defaultMinClearance, specificRules);
      if (req !== defaultMinClearance) {
        resolvedConstraints.push({ i, j, req });
      }
    }
  }
  resolvedConstraints.push({ i: -1, j: -1, req: defaultMinClearance });

  let partsMetaPtr = 0;
  let transformsPtr = 0;
  let thermalMarginsPtr = 0;
  let constraintsPtr = 0;
  let outStepHistoryPtr = 0;
  let outSummaryPtr = 0;

  try {
    partsMetaPtr = allocator.alloc(numParts * 64);
    transformsPtr = allocator.alloc(numSteps * numParts * 16 * 8);
    thermalMarginsPtr = allocator.alloc(numSteps * numParts * 8);
    constraintsPtr = allocator.alloc(resolvedConstraints.length * 16);
    outStepHistoryPtr = allocator.alloc(numSteps * 32);
    outSummaryPtr = allocator.alloc(32);

    if (
      !partsMetaPtr ||
      !transformsPtr ||
      !thermalMarginsPtr ||
      !constraintsPtr ||
      !outStepHistoryPtr ||
      !outSummaryPtr
    ) {
      return null;
    }

    const buf = wasm.memory.buffer;
    const dv = new DataView(buf);

    for (let p = 0; p < numParts; p++) {
      const [hx, hy, hz] = halfExtents[p]!;
      const base = partsMetaPtr + p * 64;
      dv.setFloat64(base + 0, -hx, true);
      dv.setFloat64(base + 8, -hy, true);
      dv.setFloat64(base + 16, -hz, true);
      dv.setFloat64(base + 24, hx, true);
      dv.setFloat64(base + 32, hy, true);
      dv.setFloat64(base + 40, hz, true);
      dv.setUint32(base + 48, 0, true);
      dv.setInt32(base + 52, 0, true);
      dv.setInt32(base + 56, p, true);
      dv.setInt32(base + 60, 0, true);
    }

    const transformsView = new Float64Array(buf, transformsPtr, numSteps * numParts * 16);
    const marginsView = new Float64Array(buf, thermalMarginsPtr, numSteps * numParts);

    for (let s = 0; s < numSteps; s++) {
      const step = trajectory[s]!;
      for (let p = 0; p < numParts; p++) {
        const binding = partBindings[p];
        const [cx, cy, cz] = centers[p]!;
        const [hx, hy, hz] = halfExtents[p]!;

        let tx = cx;
        let ty = cy;
        let tz = cz;
        let sx = 1.0;
        let sy = 1.0;
        let sz = 1.0;
        let margin = 0.0;

        if (binding?.translation) {
          const dx = resolveInterval(step.states, binding.translation.x);
          const dy = resolveInterval(step.states, binding.translation.y);
          const dz = resolveInterval(step.states, binding.translation.z);
          tx = cx + (dx.lo + dx.hi) * 0.5;
          ty = cy + (dy.lo + dy.hi) * 0.5;
          tz = cz + (dz.lo + dz.hi) * 0.5;

          const rx = Math.max(0, (dx.hi - dx.lo) * 0.5);
          const ry = Math.max(0, (dy.hi - dy.lo) * 0.5);
          const rz = Math.max(0, (dz.hi - dz.lo) * 0.5);
          margin = Math.min(rx, ry, rz);

          const drx = rx - margin;
          const dry = ry - margin;
          const drz = rz - margin;
          if ((drx > 1e-15 && hx <= 1e-15) || (dry > 1e-15 && hy <= 1e-15) || (drz > 1e-15 && hz <= 1e-15)) {
            return null;
          }
          if (hx > 1e-15) sx = (hx + drx) / hx;
          if (hy > 1e-15) sy = (hy + dry) / hy;
          if (hz > 1e-15) sz = (hz + drz) / hz;
        }

        const mOff = (s * numParts + p) * 16;
        transformsView[mOff + 0] = sx;
        transformsView[mOff + 5] = sy;
        transformsView[mOff + 10] = sz;
        transformsView[mOff + 12] = tx;
        transformsView[mOff + 13] = ty;
        transformsView[mOff + 14] = tz;
        transformsView[mOff + 15] = 1.0;

        marginsView[s * numParts + p] = margin;
      }
    }

    for (let c = 0; c < resolvedConstraints.length; c++) {
      const rule = resolvedConstraints[c]!;
      const cBase = constraintsPtr + c * 16;
      dv.setInt32(cBase + 0, rule.i, true);
      dv.setInt32(cBase + 4, rule.j, true);
      dv.setFloat64(cBase + 8, rule.req, true);
    }

    const rc = wasm.cad_dynamic_clearance_trajectory(
      partsMetaPtr,
      numParts,
      numSteps,
      transformsPtr,
      thermalMarginsPtr,
      1,
      constraintsPtr,
      resolvedConstraints.length,
      defaultMinClearance,
      outStepHistoryPtr,
      outSummaryPtr,
    );
    if (rc < 0) {
      return null;
    }

    // Re-read DataView after WASM call (internal allocations may trigger memory.grow)
    const outDv = new DataView(wasm.memory.buffer);
    const globalWorstStep = outDv.getInt32(outSummaryPtr + 4, true);
    const globalWorstA = outDv.getInt32(outSummaryPtr + 8, true);
    const globalWorstB = outDv.getInt32(outSummaryPtr + 12, true);
    const globalWorstMargin = outDv.getFloat64(outSummaryPtr + 16, true);

    const worstTime = globalWorstStep >= 0 ? trajectory[globalWorstStep]!.time : undefined;
    const worstPair: [string, string] =
      globalWorstA >= 0 && globalWorstB >= 0
        ? [baseParts[globalWorstA]!.name, baseParts[globalWorstB]!.name]
        : ["", ""];
    const worstStepEnclosure = globalWorstStep >= 0 ? trajectory[globalWorstStep] : undefined;

    const violations: DynamicClearanceViolation[] = [];
    const timeHistory: DynamicClearanceReport["timeHistory"] = [];

    for (let s = 0; s < numSteps; s++) {
      const step = trajectory[s]!;
      const hBase = outStepHistoryPtr + s * 32;
      const stepWorstA = outDv.getInt32(hBase + 0, true);
      const stepWorstB = outDv.getInt32(hBase + 4, true);
      const stepStatus = outDv.getInt32(hBase + 8, true);
      const stepViolations = outDv.getInt32(hBase + 12, true);
      const stepMinDist = outDv.getFloat64(hBase + 16, true);

      const needExactStepScan =
        stepViolations > 1 || (specificRules.length > 0 && (numParts > 2 || stepViolations > 0));

      if (!needExactStepScan) {
        let closestPair: [string, string] = ["", ""];
        let closestPoints: [[number, number, number], [number, number, number]] | undefined = undefined;
        if (stepWorstA >= 0 && stepWorstB >= 0) {
          closestPair = [baseParts[stepWorstA]!.name, baseParts[stepWorstB]!.name];
          const boxA = computeTranslationStepBox(baseParts[stepWorstA]!.baseAABB, partBindings[stepWorstA], step);
          const boxB = computeTranslationStepBox(baseParts[stepWorstB]!.baseAABB, partBindings[stepWorstB], step);
          closestPoints = computeAABBClosestPoints(boxA, boxB);
        }
        timeHistory.push({
          time: step.time,
          minDistance: stepMinDist,
          closestPair,
          closestPoints,
        });

        if (stepViolations === 1 && stepWorstA >= 0 && stepWorstB >= 0) {
          const pAName = baseParts[stepWorstA]!.name;
          const pBName = baseParts[stepWorstB]!.name;
          const reqClearance =
            specificRules.length > 0
              ? resolveClearanceRule(pAName, pBName, defaultMinClearance, specificRules)
              : defaultMinClearance;
          if (stepStatus === 1) {
            violations.push({
              partA: pAName,
              partB: pBName,
              time: step.time,
              actualDistance: stepMinDist,
              requiredClearance: reqClearance,
              status: "collision",
              description: `Dynamic collision detected between '${pAName}' and '${pBName}' at t=${step.time.toFixed(3)}s (penetration depth: ${Math.abs(stepMinDist).toFixed(4)}).`,
            });
          } else if (stepStatus === 2) {
            violations.push({
              partA: pAName,
              partB: pBName,
              time: step.time,
              actualDistance: stepMinDist,
              requiredClearance: reqClearance,
              status: "clearance_violation",
              description: `Dynamic clearance violation between '${pAName}' and '${pBName}' at t=${step.time.toFixed(3)}s: actual clearance is ${stepMinDist.toFixed(4)}, required >= ${reqClearance.toFixed(4)}.`,
            });
          }
        }
      } else {
        const stepBoxes = baseParts.map((bp, idx) => computeTranslationStepBox(bp.baseAABB, partBindings[idx], step));
        let minDist = Infinity;
        let closestPair: [string, string] = ["", ""];
        let closestPoints: [[number, number, number], [number, number, number]] | undefined = undefined;
        for (let i = 0; i < numParts; i++) {
          for (let j = i + 1; j < numParts; j++) {
            const pAName = baseParts[i]!.name;
            const pBName = baseParts[j]!.name;
            const boxA = stepBoxes[i]!;
            const boxB = stepBoxes[j]!;
            const distance = computeAABBDistance(boxA, boxB);
            if (distance < minDist) {
              minDist = distance;
              closestPair = [pAName, pBName];
              closestPoints = computeAABBClosestPoints(boxA, boxB);
            }
            const requiredClearance = resolveClearanceRule(pAName, pBName, defaultMinClearance, specificRules);
            if (distance < 0) {
              violations.push({
                partA: pAName,
                partB: pBName,
                time: step.time,
                actualDistance: distance,
                requiredClearance,
                status: "collision",
                description: `Dynamic collision detected between '${pAName}' and '${pBName}' at t=${step.time.toFixed(3)}s (penetration depth: ${Math.abs(distance).toFixed(4)}).`,
              });
            } else if (distance < requiredClearance) {
              violations.push({
                partA: pAName,
                partB: pBName,
                time: step.time,
                actualDistance: distance,
                requiredClearance,
                status: "clearance_violation",
                description: `Dynamic clearance violation between '${pAName}' and '${pBName}' at t=${step.time.toFixed(3)}s: actual clearance is ${distance.toFixed(4)}, required >= ${requiredClearance.toFixed(4)}.`,
              });
            }
          }
        }
        timeHistory.push({
          time: step.time,
          minDistance: minDist,
          closestPair,
          closestPoints,
        });
      }
    }

    const counterexampleAssembly =
      violations.length > 0 && worstStepEnclosure
        ? buildCounterexampleAssembly(asmName, worstTime, worstStepEnclosure, baseParts, bindingMap, bindings)
        : undefined;

    const isCertifiedSafe = violations.length === 0;
    const summary = isCertifiedSafe
      ? `Dynamic clearance CERTIFIED SAFE across all ${numSteps} time steps. Minimum spatial margin: ${globalWorstMargin.toFixed(4)}.`
      : `Dynamic clearance FALSIFIED: ${violations.length} violation(s) detected. Worst margin: ${globalWorstMargin.toFixed(4)} at t=${worstTime?.toFixed(3)}s between '${worstPair[0]}' and '${worstPair[1]}'.`;

    return {
      assemblyName: asmName,
      isCertifiedSafe,
      worstMargin: globalWorstMargin,
      worstCaseTime: worstTime,
      violations,
      timeHistory,
      counterexampleAssembly,
      summary,
    };
  } catch {
    return null;
  } finally {
    if (partsMetaPtr) allocator.free(partsMetaPtr);
    if (transformsPtr) allocator.free(transformsPtr);
    if (thermalMarginsPtr) allocator.free(thermalMarginsPtr);
    if (constraintsPtr) allocator.free(constraintsPtr);
    if (outStepHistoryPtr) allocator.free(outStepHistoryPtr);
    if (outSummaryPtr) allocator.free(outSummaryPtr);
  }
}

export class DynamicClearanceVerifier {
  /**
   * Verifies spatial clearance across a continuous reachability trajectory.
   *
   * @param options Verification problem options including assembly, bindings, and reachable enclosures.
   */
  public static verify(options: DynamicClearanceOptions): DynamicClearanceReport {
    const { assembly: asm, bindings, trajectory, defaultMinClearance = 0.0, specificRules = [] } = options;

    const violations: DynamicClearanceViolation[] = [];
    const timeHistory: DynamicClearanceReport["timeHistory"] = [];

    // Precompute base AABBs for each part in the assembly
    const baseParts: PreparedBasePart[] = asm.parts.map((p, idx) => {
      const solidName = p.solid.name || `part_${idx}`;
      const leafName = getLeafSolidName(p.solid);
      return {
        name: leafName || solidName,
        fullName: solidName,
        originalSolid: p.solid,
        baseAABB: computeSolidAABB(p.solid),
        material: p.material,
        color: p.color,
      };
    });

    // Map partName to binding
    const bindingMap = new Map<string, DynamicTransformBinding>();
    for (const b of bindings) {
      bindingMap.set(b.partName, b);
    }

    const wasmReport = runWasmDynamicClearance(
      asm.name,
      baseParts,
      bindingMap,
      bindings,
      trajectory,
      defaultMinClearance,
      specificRules,
    );
    if (wasmReport) {
      return wasmReport;
    }

    let globalWorstMargin = Infinity;
    let worstTime: number | undefined = undefined;
    let worstPair: [string, string] = ["", ""];
    let worstStepEnclosure: TrajectoryStepEnclosure | undefined = undefined;

    // Iterate through every time step in the reachability trajectory
    for (const step of trajectory) {
      const currentBoxes: { name: string; box: AABB; solid: Solid }[] = [];

      for (const p of baseParts) {
        const binding =
          bindingMap.get(p.name) ||
          bindingMap.get(p.fullName) ||
          bindings.find((b) => p.fullName.endsWith(`_${b.partName}`));

        if (!binding) {
          // Static part
          currentBoxes.push({ name: p.name, box: p.baseAABB, solid: p.originalSolid });
          continue;
        }

        // Compute displaced interval bounding box
        let currentBox: AABB = {
          min: [...p.baseAABB.min] as [number, number, number],
          max: [...p.baseAABB.max] as [number, number, number],
        };

        let currentSolid = p.originalSolid;
        let transDeltaMin: [number, number, number] = [0, 0, 0];
        let transDeltaMax: [number, number, number] = [0, 0, 0];

        // Apply translation enclosure (Minkowski sum on AABB)
        if (binding.translation) {
          const dx = resolveInterval(step.states, binding.translation.x);
          const dy = resolveInterval(step.states, binding.translation.y);
          const dz = resolveInterval(step.states, binding.translation.z);

          currentBox = {
            min: [currentBox.min[0] + dx.lo, currentBox.min[1] + dy.lo, currentBox.min[2] + dz.lo],
            max: [currentBox.max[0] + dx.hi, currentBox.max[1] + dy.hi, currentBox.max[2] + dz.hi],
          };

          // Update nominal transformed solid representation for witness rendering
          const nx = resolveNominal(step.nominal, step.states, binding.translation.x);
          const ny = resolveNominal(step.nominal, step.states, binding.translation.y);
          const nz = resolveNominal(step.nominal, step.states, binding.translation.z);
          transDeltaMin = [dx.lo - nx, dy.lo - ny, dz.lo - nz];
          transDeltaMax = [dx.hi - nx, dy.hi - ny, dz.hi - nz];
          currentSolid = translate(currentSolid, [nx, ny, nz]);
        }

        // Apply rotation enclosure if present
        if (binding.rotation) {
          const dAngle = resolveInterval(step.states, binding.rotation.angle);
          const factor = binding.rotation.inDegrees ? 1.0 : 180 / Math.PI;
          const thetaLo = dAngle.lo * factor;
          const thetaHi = dAngle.hi * factor;

          // Expand bounding box to contain all angles rotated between [thetaLo, thetaHi]
          let rMinX = Infinity,
            rMinY = Infinity,
            rMinZ = Infinity;
          let rMaxX = -Infinity,
            rMaxY = -Infinity,
            rMaxZ = -Infinity;

          const minDeg = Math.min(thetaLo, thetaHi);
          const maxDeg = Math.max(thetaLo, thetaHi);
          const testAngles = [thetaLo, thetaHi, (thetaLo + thetaHi) / 2];
          const firstQuad = Math.ceil(minDeg / 90) * 90;
          for (let q = firstQuad; q <= maxDeg; q += 90) {
            testAngles.push(q);
          }

          for (const angle of testAngles) {
            const rotSolid = rotate(currentSolid, binding.rotation.axis, angle);
            const rotBox = computeSolidAABB(rotSolid);
            rMinX = Math.min(rMinX, rotBox.min[0]);
            rMinY = Math.min(rMinY, rotBox.min[1]);
            rMinZ = Math.min(rMinZ, rotBox.min[2]);
            rMaxX = Math.max(rMaxX, rotBox.max[0]);
            rMaxY = Math.max(rMaxY, rotBox.max[1]);
            rMaxZ = Math.max(rMaxZ, rotBox.max[2]);
          }

          currentBox = {
            min: [rMinX + transDeltaMin[0], rMinY + transDeltaMin[1], rMinZ + transDeltaMin[2]],
            max: [rMaxX + transDeltaMax[0], rMaxY + transDeltaMax[1], rMaxZ + transDeltaMax[2]],
          };

          const nAngle = resolveNominal(step.nominal, step.states, binding.rotation.angle) * factor;
          currentSolid = rotate(currentSolid, binding.rotation.axis, nAngle);
        }

        // Apply deformation / morphing enclosure if present
        if (binding.deformation) {
          const def = binding.deformation;
          const anchor = def.anchorOrigin || [
            (currentBox.min[0] + currentBox.max[0]) / 2,
            (currentBox.min[1] + currentBox.max[1]) / 2,
            (currentBox.min[2] + currentBox.max[2]) / 2,
          ];

          let sxLo = 1.0,
            sxHi = 1.0;
          let syLo = 1.0,
            syHi = 1.0;
          let szLo = 1.0,
            szHi = 1.0;

          if (def.volume !== undefined || def.mode === "volume_radial") {
            const vIntv = resolveInterval(step.states, def.volume);
            const v0 = def.referenceVolume && def.referenceVolume > 0 ? def.referenceVolume : 1.0;
            const vlo = Math.max(1e-9, vIntv.lo);
            const vhi = Math.max(1e-9, vIntv.hi);
            const sLo = Math.cbrt(vlo / v0);
            const sHi = Math.cbrt(vhi / v0);
            sxLo = syLo = szLo = sLo;
            sxHi = syHi = szHi = sHi;
          }

          if (def.scale) {
            if (def.scale.x !== undefined) {
              const sxIntv = resolveInterval(step.states, def.scale.x);
              sxLo *= sxIntv.lo;
              sxHi *= sxIntv.hi;
            }
            if (def.scale.y !== undefined) {
              const syIntv = resolveInterval(step.states, def.scale.y);
              syLo *= syIntv.lo;
              syHi *= syIntv.hi;
            }
            if (def.scale.z !== undefined) {
              const szIntv = resolveInterval(step.states, def.scale.z);
              szLo *= szIntv.lo;
              szHi *= szIntv.hi;
            }
          }

          const scaleAxis = (minVal: number, maxVal: number, anchorVal: number, sLo: number, sHi: number) => {
            const dMin = minVal - anchorVal;
            const dMax = maxVal - anchorVal;
            const cand1 = dMin * sLo;
            const cand2 = dMin * sHi;
            const cand3 = dMax * sLo;
            const cand4 = dMax * sHi;
            const newMin = anchorVal + Math.min(cand1, cand2, cand3, cand4);
            const newMax = anchorVal + Math.max(cand1, cand2, cand3, cand4);
            return [newMin, newMax] as const;
          };

          const [newMinX, newMaxX] = scaleAxis(currentBox.min[0], currentBox.max[0], anchor[0], sxLo, sxHi);
          const [newMinY, newMaxY] = scaleAxis(currentBox.min[1], currentBox.max[1], anchor[1], syLo, syHi);
          const [newMinZ, newMaxZ] = scaleAxis(currentBox.min[2], currentBox.max[2], anchor[2], szLo, szHi);

          currentBox = {
            min: [newMinX, newMinY, newMinZ],
            max: [newMaxX, newMaxY, newMaxZ],
          };

          if (def.modalWeights) {
            for (const weightExpr of Object.values(def.modalWeights)) {
              const weightIntv = resolveInterval(step.states, weightExpr);
              const maxDisp = Math.max(Math.abs(weightIntv.lo), Math.abs(weightIntv.hi));
              currentBox = {
                min: [currentBox.min[0] - maxDisp, currentBox.min[1] - maxDisp, currentBox.min[2] - maxDisp],
                max: [currentBox.max[0] + maxDisp, currentBox.max[1] + maxDisp, currentBox.max[2] + maxDisp],
              };
            }
          }

          let nx = (sxLo + sxHi) / 2;
          let ny = (syLo + syHi) / 2;
          let nz = (szLo + szHi) / 2;
          if (def.volume !== undefined) {
            const nV = resolveNominal(step.nominal, step.states, def.volume);
            const v0 = def.referenceVolume && def.referenceVolume > 0 ? def.referenceVolume : 1.0;
            const nScale = Math.cbrt(Math.max(1e-9, nV) / v0);
            nx = ny = nz = nScale;
          }
          if (def.scale) {
            if (def.scale.x !== undefined) nx *= resolveNominal(step.nominal, step.states, def.scale.x);
            if (def.scale.y !== undefined) ny *= resolveNominal(step.nominal, step.states, def.scale.y);
            if (def.scale.z !== undefined) nz *= resolveNominal(step.nominal, step.states, def.scale.z);
          }

          currentSolid = translate(currentSolid, [-anchor[0], -anchor[1], -anchor[2]]);
          currentSolid = scale(currentSolid, [nx, ny, nz]);
          currentSolid = translate(currentSolid, [anchor[0], anchor[1], anchor[2]]);
        }

        currentBoxes.push({ name: p.name, box: currentBox, solid: currentSolid });
      }

      // Check all pairs at current step
      let stepMinDist = Infinity;
      let stepClosestPair: [string, string] = ["", ""];
      let stepClosestPoints: [[number, number, number], [number, number, number]] | undefined = undefined;

      for (let i = 0; i < currentBoxes.length; i++) {
        for (let j = i + 1; j < currentBoxes.length; j++) {
          const pA = currentBoxes[i]!;
          const pB = currentBoxes[j]!;

          const distance = computeAABBDistance(pA.box, pB.box);
          if (distance < stepMinDist) {
            stepMinDist = distance;
            stepClosestPair = [pA.name, pB.name];
            stepClosestPoints = computeAABBClosestPoints(pA.box, pB.box);
          }

          const requiredClearance = resolveClearanceRule(pA.name, pB.name, defaultMinClearance, specificRules);

          const margin = distance - requiredClearance;
          if (margin < globalWorstMargin) {
            globalWorstMargin = margin;
            worstTime = step.time;
            worstPair = [pA.name, pB.name];
            worstStepEnclosure = step;
          }

          if (distance < 0) {
            violations.push({
              partA: pA.name,
              partB: pB.name,
              time: step.time,
              actualDistance: distance,
              requiredClearance,
              status: "collision",
              description: `Dynamic collision detected between '${pA.name}' and '${pB.name}' at t=${step.time.toFixed(3)}s (penetration depth: ${Math.abs(distance).toFixed(4)}).`,
            });
          } else if (distance < requiredClearance) {
            violations.push({
              partA: pA.name,
              partB: pB.name,
              time: step.time,
              actualDistance: distance,
              requiredClearance,
              status: "clearance_violation",
              description: `Dynamic clearance violation between '${pA.name}' and '${pB.name}' at t=${step.time.toFixed(3)}s: actual clearance is ${distance.toFixed(4)}, required >= ${requiredClearance.toFixed(4)}.`,
            });
          }
        }
      }

      timeHistory.push({
        time: step.time,
        minDistance: stepMinDist,
        closestPair: stepClosestPair,
        closestPoints: stepClosestPoints,
      });
    }

    // Synthesize counterexample assembly at worst case time if violations occurred
    const counterexampleAssembly =
      violations.length > 0 && worstStepEnclosure
        ? buildCounterexampleAssembly(asm.name, worstTime, worstStepEnclosure, baseParts, bindingMap, bindings)
        : undefined;

    const isCertifiedSafe = violations.length === 0;
    const summary = isCertifiedSafe
      ? `Dynamic clearance CERTIFIED SAFE across all ${trajectory.length} time steps. Minimum spatial margin: ${globalWorstMargin.toFixed(4)}.`
      : `Dynamic clearance FALSIFIED: ${violations.length} violation(s) detected. Worst margin: ${globalWorstMargin.toFixed(4)} at t=${worstTime?.toFixed(3)}s between '${worstPair[0]}' and '${worstPair[1]}'.`;

    return {
      assemblyName: asm.name,
      isCertifiedSafe,
      worstMargin: globalWorstMargin,
      worstCaseTime: worstTime,
      violations,
      timeHistory,
      counterexampleAssembly,
      summary,
    };
  }
}
