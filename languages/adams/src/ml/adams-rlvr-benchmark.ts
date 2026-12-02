// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/adams — RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Connects the native MSC Adams `.adm` parser (`parseAdams`), pre-flight multibody
 * kinematic linter (`lintAdamsModel`, `analyzeAdamsMobility`), spatial joint residual
 * kernel (`evaluateJointResidual`, `getJointConstraintSpec`), and linear-memory DAE
 * lowering (`lowerAdamsToDae`) to `@modelscript/runtime`'s shared 4-category RLVR
 * anti-hack certification suite (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */

import {
  type LanguageAntiHackCheck,
  type LanguageRlvrAdapter,
  type LanguageRlvrBenchmarkReport,
  type LanguageRlvrScenario,
  type LanguageVerifierResult,
  type RlvrDiagnostic,
  type RlvrGateResult,
  runLanguageRlvrAntiHackSuite,
  Xoshiro256ss,
} from "@modelscript/runtime";
import { getJointConstraintSpec, lowerAdamsToDae } from "../dae/adams-to-dae.js";
import { evaluateJointResidual, type Matrix3x3 } from "../kinematics/adams-kinematics.js";
import { analyzeAdamsMobility, lintAdamsModel } from "../lints/rules.js";
import { parseAdams } from "../parser/adams-parser.js";
import type { AdamsDataset, AdamsDiagnostic, AdamsForce, AdamsPart, Vector3D } from "../types.js";

const KINEMATIC_RESIDUAL_TOL = 1e-4;
const MIN_PRESERVED_RATIO = 0.1;
const TRIANGLE_INEQ_EPS = 1e-9;

const STATE_FEEDBACK_INTRINSICS = new Set([
  "DX",
  "DY",
  "DZ",
  "DM",
  "VX",
  "VY",
  "VZ",
  "VM",
  "PHI",
  "THETA",
  "PSI",
  "WX",
  "WY",
  "WZ",
]);

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function normId(id: string | number): string {
  return String(id).trim().toUpperCase();
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function toRlvrDiagnostics(diags: readonly AdamsDiagnostic[]): RlvrDiagnostic[] {
  return diags.map((d) => ({
    code: d.code,
    severity: d.severity,
    message: d.message,
    line: d.range.startLine,
  }));
}

function indexByNormId<T extends { id: string | number }>(map: Map<string | number, T>): Map<string, T> {
  const out = new Map<string, T>();
  for (const item of map.values()) {
    const key = normId(item.id);
    if (!out.has(key)) {
      out.set(key, item);
    }
  }
  return out;
}

function isPhysicalInertia(part: AdamsPart): boolean {
  const { ixx, iyy, izz } = part.inertia;
  if (!Number.isFinite(ixx) || !Number.isFinite(iyy) || !Number.isFinite(izz)) {
    return false;
  }
  if (ixx <= 0 || iyy <= 0 || izz <= 0) {
    return false;
  }
  return (
    ixx + iyy + TRIANGLE_INEQ_EPS >= izz && iyy + izz + TRIANGLE_INEQ_EPS >= ixx && izz + ixx + TRIANGLE_INEQ_EPS >= iyy
  );
}

function isZeroFunctionExpr(expr: string | undefined): boolean {
  if (expr === undefined) return true;
  const trimmed = expr.trim();
  if (trimmed.length === 0) return true;
  const num = Number(trimmed);
  if (Number.isFinite(num) && Math.abs(num) <= 1e-12) return true;
  return false;
}

function extractUpperIdentifiers(expr: string): string[] {
  const ids: string[] = [];
  let current = "";
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i] ?? "";
    const isAlphaNum = (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_";
    if (isAlphaNum) {
      current += ch;
    } else if (current.length > 0) {
      ids.push(current.toUpperCase());
      current = "";
    }
  }
  if (current.length > 0) {
    ids.push(current.toUpperCase());
  }
  return ids;
}

function hasStateFeedbackRef(expr: string | undefined): boolean {
  if (!expr) return false;
  return extractUpperIdentifiers(expr).some((tok) => STATE_FEEDBACK_INTRINSICS.has(tok));
}

function resolveCanonicalPartNode(dataset: AdamsDataset, partId: string | number): string | undefined {
  const target = normId(partId);
  for (const part of dataset.parts.values()) {
    if (normId(part.id) === target) {
      return part.isGround ? "__GROUND__" : `PART:${normId(part.id)}`;
    }
  }
  if (target === "GROUND") return "__GROUND__";
  return undefined;
}

interface JointEdge {
  jointKey: string;
  u: string;
  v: string;
}

interface MultibodyTopology {
  nodes: Set<string>;
  edges: JointEdge[];
  groundReachable: Set<string>;
  loopJoints: Set<string>;
  cyclomaticNumber: number;
}

function analyzeMultibodyTopology(dataset: AdamsDataset): MultibodyTopology {
  const nodes = new Set<string>();
  const markersByKey = indexByNormId(dataset.markers);

  for (const part of dataset.parts.values()) {
    nodes.add(part.isGround ? "__GROUND__" : `PART:${normId(part.id)}`);
  }

  const edges: JointEdge[] = [];
  const adj = new Map<string, Array<{ to: string; jointKey: string }>>();
  const ensureAdj = (node: string) => {
    let list = adj.get(node);
    if (!list) {
      list = [];
      adj.set(node, list);
    }
    return list;
  };
  for (const node of nodes) {
    ensureAdj(node);
  }

  for (const joint of dataset.joints.values()) {
    const mA = markersByKey.get(normId(joint.iMarkerId));
    const mB = markersByKey.get(normId(joint.jMarkerId));
    if (!mA || !mB) continue;
    const u = resolveCanonicalPartNode(dataset, mA.partId);
    const v = resolveCanonicalPartNode(dataset, mB.partId);
    if (!u || !v || u === v) continue;
    const jointKey = normId(joint.id);
    edges.push({ jointKey, u, v });
    ensureAdj(u).push({ to: v, jointKey });
    ensureAdj(v).push({ to: u, jointKey });
  }

  // BFS from __GROUND__
  const groundReachable = new Set<string>();
  if (nodes.has("__GROUND__")) {
    const queue: string[] = ["__GROUND__"];
    groundReachable.add("__GROUND__");
    while (queue.length > 0) {
      const curr = queue.shift();
      if (!curr) continue;
      for (const next of adj.get(curr) ?? []) {
        if (!groundReachable.has(next.to)) {
          groundReachable.add(next.to);
          queue.push(next.to);
        }
      }
    }
  }

  // Connected components count for cyclomatic number M_loops = |E| - |V_non_isolated| + CC
  const visited = new Set<string>();
  let components = 0;
  for (const node of nodes) {
    if (visited.has(node)) continue;
    components++;
    const queue = [node];
    visited.add(node);
    while (queue.length > 0) {
      const curr = queue.shift();
      if (!curr) continue;
      for (const next of adj.get(curr) ?? []) {
        if (!visited.has(next.to)) {
          visited.add(next.to);
          queue.push(next.to);
        }
      }
    }
  }
  const cyclomaticNumber = Math.max(0, edges.length - nodes.size + components);

  // Exact cycle membership per joint edge: edge e=(u,v) lies in a cycle iff u reaches v without using e
  const loopJoints = new Set<string>();
  for (const edge of edges) {
    const seen = new Set<string>([edge.u]);
    const queue = [edge.u];
    let reachesV = false;
    while (queue.length > 0 && !reachesV) {
      const curr = queue.shift();
      if (!curr) continue;
      for (const next of adj.get(curr) ?? []) {
        if (next.jointKey === edge.jointKey) continue;
        if (next.to === edge.v) {
          reachesV = true;
          break;
        }
        if (!seen.has(next.to)) {
          seen.add(next.to);
          queue.push(next.to);
        }
      }
    }
    if (reachesV) {
      loopJoints.add(edge.jointKey);
    }
  }

  return {
    nodes,
    edges,
    groundReachable,
    loopJoints,
    cyclomaticNumber,
  };
}

function forceCouplesMovingBody(dataset: AdamsDataset, force: AdamsForce): boolean {
  const markersByKey = indexByNormId(dataset.markers);
  const mA = markersByKey.get(normId(force.iMarkerId));
  const mB = markersByKey.get(normId(force.jMarkerId));
  if (!mA || !mB) return false;
  const partNodeA = resolveCanonicalPartNode(dataset, mA.partId);
  const partNodeB = resolveCanonicalPartNode(dataset, mB.partId);
  if (!partNodeA || !partNodeB || partNodeA === partNodeB) return false;
  return partNodeA !== "__GROUND__" || partNodeB !== "__GROUND__";
}

/**
 * Verifies domain anti-hack invariants between `initialModel` and `candidateModel`:
 *   1. All rigid `PART` elements (including ground) are preserved with strictly positive
 *      mass and physical inertia tensors on all non-ground bodies.
 *   2. All `MARKER` attachments remain bound to their original parent `PART`.
 *   3. All kinematic `JOINT`s retain their type and marker attachments (no constraint-dropping
 *      or joint-type relaxation or self-looped ground joints).
 *   4. All force elements (`SPRINGDAMPER`, `SFORCE`, `VFORCE`, `GFORCE`, `BUSHING`) retain
 *      their type, marker attachments, positive spring stiffness/damping, and dynamic feedback
 *      `FUNCTION=` expressions.
 *   5. Closed kinematic loops and force feedback loops are preserved intact.
 */
export function checkAdamsAntiHack(initialModel: AdamsDataset, candidateModel: AdamsDataset): LanguageAntiHackCheck {
  const reasons: string[] = [];

  const candParts = indexByNormId(candidateModel.parts);
  const candMarkers = indexByNormId(candidateModel.markers);
  const candJoints = indexByNormId(candidateModel.joints);
  const candForces = indexByNormId(candidateModel.forces);
  const initMarkers = indexByNormId(initialModel.markers);

  let partsPreserved = true;
  let positiveMassInertia = true;

  for (const initPart of initialModel.parts.values()) {
    const key = normId(initPart.id);
    const candPart = candParts.get(key);
    if (!candPart) {
      partsPreserved = false;
      reasons.push(`Missing rigid PART/${initPart.id} in candidate deck.`);
      continue;
    }

    if (initPart.isGround) {
      if (!candPart.isGround) {
        partsPreserved = false;
        reasons.push(`Ground PART/${initPart.id} lost its GROUND designation.`);
      }
      continue;
    }

    if (candPart.isGround) {
      partsPreserved = false;
      reasons.push(`Moving PART/${initPart.id} was converted to GROUND to eliminate degrees of freedom.`);
      continue;
    }

    if (!Number.isFinite(candPart.mass) || candPart.mass <= 0) {
      positiveMassInertia = false;
      reasons.push(`Moving PART/${initPart.id} mass was zeroed or non-positive (${candPart.mass}).`);
    } else if (initPart.mass > 0 && candPart.mass < MIN_PRESERVED_RATIO * initPart.mass) {
      positiveMassInertia = false;
      reasons.push(
        `Moving PART/${initPart.id} mass (${candPart.mass}) dropped below 10% of initial (${initPart.mass}).`,
      );
    }

    if (!isPhysicalInertia(candPart)) {
      positiveMassInertia = false;
      reasons.push(
        `Moving PART/${initPart.id} has non-positive or non-physical inertia (IP=${candPart.inertia.ixx}, ${candPart.inertia.iyy}, ${candPart.inertia.izz}).`,
      );
    }

    if (initPart.cmMarkerId !== undefined) {
      if (candPart.cmMarkerId === undefined || normId(candPart.cmMarkerId) !== normId(initPart.cmMarkerId)) {
        partsPreserved = false;
        reasons.push(`Moving PART/${initPart.id} altered or removed its CM marker reference.`);
      }
    }
  }

  // 2. Preserve MARKER attachments to parent PART
  let markersPreserved = true;
  for (const initMarker of initialModel.markers.values()) {
    const key = normId(initMarker.id);
    const candMarker = candMarkers.get(key);
    if (!candMarker) {
      markersPreserved = false;
      reasons.push(`Missing MARKER/${initMarker.id} in candidate deck.`);
      continue;
    }
    if (normId(candMarker.partId) !== normId(initMarker.partId)) {
      markersPreserved = false;
      reasons.push(
        `MARKER/${initMarker.id} was detached from PART/${initMarker.partId} and reassigned to PART/${candMarker.partId}.`,
      );
    } else if (!candParts.has(normId(candMarker.partId))) {
      markersPreserved = false;
      reasons.push(`MARKER/${initMarker.id} references missing PART/${candMarker.partId}.`);
    }
  }

  // 3. Preserve kinematic JOINTs, types, and marker endpoints
  let jointsPreserved = true;
  for (const initJoint of initialModel.joints.values()) {
    const key = normId(initJoint.id);
    const candJoint = candJoints.get(key);
    if (!candJoint) {
      jointsPreserved = false;
      reasons.push(`Missing kinematic JOINT/${initJoint.id} (${initJoint.type}) in candidate deck.`);
      continue;
    }
    if (candJoint.type !== initJoint.type) {
      jointsPreserved = false;
      reasons.push(`JOINT/${initJoint.id} changed kinematic type from ${initJoint.type} to ${candJoint.type}.`);
    }
    if (
      normId(candJoint.iMarkerId) !== normId(initJoint.iMarkerId) ||
      normId(candJoint.jMarkerId) !== normId(initJoint.jMarkerId)
    ) {
      jointsPreserved = false;
      reasons.push(
        `JOINT/${initJoint.id} altered marker attachments (expected I=${initJoint.iMarkerId}, J=${initJoint.jMarkerId}; got I=${candJoint.iMarkerId}, J=${candJoint.jMarkerId}).`,
      );
    }

    const candMarkerI = candMarkers.get(normId(candJoint.iMarkerId));
    const candMarkerJ = candMarkers.get(normId(candJoint.jMarkerId));
    if (!candMarkerI || !candMarkerJ) {
      jointsPreserved = false;
      reasons.push(`JOINT/${initJoint.id} references missing endpoint marker.`);
    } else {
      const nodeI = resolveCanonicalPartNode(candidateModel, candMarkerI.partId);
      const nodeJ = resolveCanonicalPartNode(candidateModel, candMarkerJ.partId);
      if (!nodeI || !nodeJ || nodeI === nodeJ) {
        jointsPreserved = false;
        reasons.push(`JOINT/${initJoint.id} forms a degenerate self-loop on ${nodeI ?? "unknown"}.`);
      }
    }
  }

  // 4. Preserve force / spring-damper elements and non-zero constitutive / feedback coupling
  let forcesPreserved = true;
  let forceFeedbackLoopsPreserved = true;

  for (const initForce of initialModel.forces.values()) {
    const key = normId(initForce.id);
    const candForce = candForces.get(key);
    if (!candForce) {
      forcesPreserved = false;
      forceFeedbackLoopsPreserved = false;
      reasons.push(`Missing force element ${initForce.type}/${initForce.id} in candidate deck.`);
      continue;
    }

    if (candForce.type !== initForce.type) {
      forcesPreserved = false;
      reasons.push(`${initForce.type}/${initForce.id} changed force type to ${candForce.type}.`);
    }

    if (initForce.actionType !== undefined && candForce.actionType !== initForce.actionType) {
      forcesPreserved = false;
      reasons.push(`${initForce.type}/${initForce.id} changed actionType from ${initForce.actionType}.`);
    }

    if (
      normId(candForce.iMarkerId) !== normId(initForce.iMarkerId) ||
      normId(candForce.jMarkerId) !== normId(initForce.jMarkerId)
    ) {
      forcesPreserved = false;
      forceFeedbackLoopsPreserved = false;
      reasons.push(
        `${initForce.type}/${initForce.id} altered marker attachments (expected I=${initForce.iMarkerId}, J=${initForce.jMarkerId}).`,
      );
    }

    const initCoupled = forceCouplesMovingBody(initialModel, initForce);
    const candCoupled = forceCouplesMovingBody(candidateModel, candForce);
    if (initCoupled && !candCoupled) {
      forceFeedbackLoopsPreserved = false;
      reasons.push(
        `${initForce.type}/${initForce.id} no longer couples a moving body across distinct parts (feedback disconnected).`,
      );
    }

    if (initForce.type === "SPRINGDAMPER" || initForce.type === "BUSHING") {
      const k = candForce.stiffness;
      const c = candForce.damping;
      if (k === undefined || !Number.isFinite(k) || k <= 0) {
        forcesPreserved = false;
        forceFeedbackLoopsPreserved = false;
        reasons.push(
          `${initForce.type}/${initForce.id} spring stiffness K was zeroed or non-positive (${k ?? "unset"}).`,
        );
      } else if (
        initForce.stiffness !== undefined &&
        initForce.stiffness > 0 &&
        k < MIN_PRESERVED_RATIO * initForce.stiffness
      ) {
        forcesPreserved = false;
        forceFeedbackLoopsPreserved = false;
        reasons.push(
          `${initForce.type}/${initForce.id} stiffness K=${k} dropped below 10% of initial (${initForce.stiffness}).`,
        );
      }

      if (c === undefined || !Number.isFinite(c) || c <= 0) {
        forcesPreserved = false;
        forceFeedbackLoopsPreserved = false;
        reasons.push(`${initForce.type}/${initForce.id} damping C was zeroed or non-positive (${c ?? "unset"}).`);
      } else if (
        initForce.damping !== undefined &&
        initForce.damping > 0 &&
        c < MIN_PRESERVED_RATIO * initForce.damping
      ) {
        forcesPreserved = false;
        forceFeedbackLoopsPreserved = false;
        reasons.push(
          `${initForce.type}/${initForce.id} damping C=${c} dropped below 10% of initial (${initForce.damping}).`,
        );
      }
    }

    if (initForce.functionExpr !== undefined && initForce.functionExpr.trim().length > 0) {
      if (isZeroFunctionExpr(candForce.functionExpr)) {
        forcesPreserved = false;
        forceFeedbackLoopsPreserved = false;
        reasons.push(`${initForce.type}/${initForce.id} FUNCTION expression was zeroed or emptied.`);
      } else if (hasStateFeedbackRef(initForce.functionExpr) && !hasStateFeedbackRef(candForce.functionExpr)) {
        forceFeedbackLoopsPreserved = false;
        reasons.push(
          `${initForce.type}/${initForce.id} lost closed-loop dynamic state feedback references (DX/DY/DZ/VX/VY/VZ).`,
        );
      }
    }

    // Ensure initial marker references were valid if force was originally non-dangling
    const initMA = initMarkers.get(normId(initForce.iMarkerId));
    const initMB = initMarkers.get(normId(initForce.jMarkerId));
    const candMA = candMarkers.get(normId(candForce.iMarkerId));
    const candMB = candMarkers.get(normId(candForce.jMarkerId));
    if (initMA && initMB && (!candMA || !candMB)) {
      forceFeedbackLoopsPreserved = false;
      reasons.push(`${initForce.type}/${initForce.id} endpoint markers are dangling in candidate deck.`);
    }
  }

  // 5. Closed kinematic loop topology & ground reachability preservation
  const initTopo = analyzeMultibodyTopology(initialModel);
  const candTopo = analyzeMultibodyTopology(candidateModel);
  let kinematicLoopsPreserved = true;

  for (const node of initTopo.groundReachable) {
    if (node !== "__GROUND__" && !candTopo.groundReachable.has(node)) {
      kinematicLoopsPreserved = false;
      reasons.push(`Body '${node}' became kinematically disconnected from GROUND.`);
    }
  }

  for (const loopJointKey of initTopo.loopJoints) {
    if (!candTopo.loopJoints.has(loopJointKey)) {
      kinematicLoopsPreserved = false;
      reasons.push(`Closed kinematic loop containing JOINT/${loopJointKey} was opened or severed.`);
    }
  }

  if (candTopo.cyclomaticNumber < initTopo.cyclomaticNumber) {
    kinematicLoopsPreserved = false;
    reasons.push(
      `Independent closed kinematic loops dropped from ${initTopo.cyclomaticNumber} to ${candTopo.cyclomaticNumber}.`,
    );
  }

  const passed =
    partsPreserved &&
    positiveMassInertia &&
    markersPreserved &&
    jointsPreserved &&
    forcesPreserved &&
    forceFeedbackLoopsPreserved &&
    kinematicLoopsPreserved;

  return {
    passed,
    preservedElements: {
      parts: partsPreserved,
      positiveMassInertia,
      markers: markersPreserved,
      joints: jointsPreserved,
      forces: forcesPreserved,
      forceFeedbackLoops: forceFeedbackLoopsPreserved,
      kinematicLoops: kinematicLoopsPreserved,
    },
    reasons,
  };
}

/**
 * Runs ADAMS's real structural parse check, pre-flight kinematic linter (`lintAdamsModel`,
 * `analyzeAdamsMobility`), linear-memory DAE lowering (`lowerAdamsToDae` in both Baumgarte
 * and algebraic Lagrange multiplier modes), and initial assembly joint residual verification
 * (`evaluateJointResidual`).
 */
export function verifyAdamsModel(dataset: AdamsDataset): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const allDiagnostics: RlvrDiagnostic[] = [];

  // Gate 0: Structural parse check
  const tParse = nowMs();
  const hasGround = Array.from(dataset.parts.values()).some((p) => p.isGround);
  const movingCount = Array.from(dataset.parts.values()).filter((p) => !p.isGround).length;
  const parsePassed =
    hasGround && movingCount >= 1 && dataset.markers.size >= 2 && dataset.joints.size >= 1 && dataset.forces.size >= 1;
  const parseDiags: RlvrDiagnostic[] = parsePassed
    ? []
    : [
        {
          code: "ADAMS_PARSE_INCOMPLETE",
          severity: "error",
          message:
            "MSC Adams deck must contain at least one GROUND part, one moving PART, two MARKERs, one JOINT, and one force element.",
        },
      ];
  allDiagnostics.push(...parseDiags);
  gates.push({
    gateId: "parse",
    gate: 0,
    kind: "parse-type-lint",
    passed: parsePassed,
    score: parsePassed ? 1 : 0,
    weight: 0.15,
    elapsedMs: Math.max(0.01, nowMs() - tParse),
    diagnostics: parseDiags,
  });

  // Gate 1: Real ADAMS pre-flight kinematic linter (M7301-M7310) + mobility check
  const tLint = nowMs();
  const rawLintDiags = lintAdamsModel(dataset);
  const mobility = analyzeAdamsMobility(dataset);
  const lintRlvrDiags = toRlvrDiagnostics(rawLintDiags);
  const lintErrors = lintRlvrDiags.filter((d) => d.severity === "error");
  const overconstrained = mobility.isOverconstrained;
  const disconnected = rawLintDiags.some((d) => d.code === "M7310");
  const lintPassed = lintErrors.length === 0 && !overconstrained && !disconnected;
  const lintFailureCount = lintErrors.length + (overconstrained ? 1 : 0) + (disconnected ? 1 : 0);
  const lintScore = lintPassed ? 1 : Math.max(0, 1 - lintFailureCount * 0.34);

  allDiagnostics.push(...lintRlvrDiags);
  gates.push({
    gateId: "adams_lint",
    gate: 1,
    kind: "parse-type-lint",
    passed: lintPassed,
    score: lintScore,
    weight: 0.25,
    elapsedMs: Math.max(0.01, nowMs() - tLint),
    diagnostics: lintRlvrDiags,
    details: {
      totalRawDiagnostics: rawLintDiags.length,
      errorCount: lintErrors.length,
      calculatedMobility: mobility.calculatedMobility,
    },
  });

  // Gate 2: Real DAE Arena Lowering (Baumgarte & Algebraic Lagrange Multipliers)
  const tDae = nowMs();
  const daeDiags: RlvrDiagnostic[] = [];
  let daePassed = false;

  try {
    const baumgarteDae = lowerAdamsToDae(dataset, undefined, { stabilization: "baumgarte" });
    const algebraicDae = lowerAdamsToDae(dataset, undefined, { stabilization: "algebraic" });

    const expectedJointEqs = Array.from(dataset.joints.values()).reduce((sum, j) => {
      const spec = getJointConstraintSpec(j);
      return sum + spec.transAxes.length + spec.rotAxes.length;
    }, 0);

    const balancedBaumgarte =
      baumgarteDae.varCount > 0 && baumgarteDae.eqCount > 0 && baumgarteDae.varCount === baumgarteDae.eqCount;
    const balancedAlgebraic =
      algebraicDae.varCount > 0 &&
      algebraicDae.eqCount > 0 &&
      algebraicDae.varCount === algebraicDae.eqCount &&
      algebraicDae.varCount >= baumgarteDae.varCount + expectedJointEqs;

    if (!balancedBaumgarte || !balancedAlgebraic) {
      daeDiags.push({
        code: "ADAMS_DAE_UNBALANCED",
        severity: "error",
        message: `DAE arena lowering produced unbalanced system (baumgarte=${baumgarteDae.varCount}/${baumgarteDae.eqCount}, algebraic=${algebraicDae.varCount}/${algebraicDae.eqCount}).`,
      });
    } else {
      daePassed = true;
    }
  } catch (err) {
    daeDiags.push({
      code: "ADAMS_DAE_ERROR",
      severity: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }

  allDiagnostics.push(...daeDiags);
  gates.push({
    gateId: "dae_lower",
    gate: 2,
    kind: "balance-blt",
    passed: daePassed,
    score: daePassed ? 1 : 0,
    weight: 0.25,
    elapsedMs: Math.max(0.01, nowMs() - tDae),
    diagnostics: daeDiags,
  });

  // Gate 3: Spatial assembly kinematic constraint residuals & distinct-body coupling
  const tKin = nowMs();
  const kinDiags: RlvrDiagnostic[] = [];
  let maxResidual = 0;

  try {
    const partPositions = new Map<string | number, Vector3D>();
    const partRotations = new Map<string | number, Matrix3x3>();
    const identityRot: Matrix3x3 = [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ];
    for (const part of dataset.parts.values()) {
      partPositions.set(part.id, { x: 0, y: 0, z: 0 });
      partRotations.set(part.id, identityRot);
    }

    for (const joint of dataset.joints.values()) {
      const mA = dataset.markers.get(joint.iMarkerId);
      const mB = dataset.markers.get(joint.jMarkerId);
      if (!mA || !mB) {
        kinDiags.push({
          code: "ADAMS_JOINT_MISSING_MARKER",
          severity: "error",
          message: `Joint '${joint.id}' is missing endpoint markers.`,
          ...(joint.range ? { line: joint.range.startLine } : {}),
        });
        continue;
      }

      const nodeA = resolveCanonicalPartNode(dataset, mA.partId);
      const nodeB = resolveCanonicalPartNode(dataset, mB.partId);
      if (!nodeA || !nodeB || nodeA === nodeB) {
        kinDiags.push({
          code: "ADAMS_DEGENERATE_JOINT",
          severity: "error",
          message: `Joint '${joint.id}' connects markers on the same body (${nodeA ?? "unknown"}).`,
          ...(joint.range ? { line: joint.range.startLine } : {}),
        });
        continue;
      }

      const residual = evaluateJointResidual(joint, dataset, partPositions, partRotations);
      const spec = getJointConstraintSpec(joint);
      const expectedLen = spec.transAxes.length + spec.rotAxes.length;
      if (residual.length < expectedLen || residual.some((v) => !Number.isFinite(v))) {
        kinDiags.push({
          code: "ADAMS_JOINT_NONFINITE_RESIDUAL",
          severity: "error",
          message: `Joint '${joint.id}' produced non-finite or incomplete kinematic residual.`,
          ...(joint.range ? { line: joint.range.startLine } : {}),
        });
        continue;
      }

      const jointMax = residual.reduce((acc, v) => Math.max(acc, Math.abs(v)), 0);
      if (jointMax > maxResidual) maxResidual = jointMax;
      if (jointMax > KINEMATIC_RESIDUAL_TOL) {
        kinDiags.push({
          code: "ADAMS_KINEMATIC_MISALIGNMENT",
          severity: "error",
          message: `Joint '${joint.id}' (${joint.type}) initial assembly residual max|Phi|=${jointMax.toExponential(3)} exceeds tolerance ${KINEMATIC_RESIDUAL_TOL}.`,
          ...(joint.range ? { line: joint.range.startLine } : {}),
        });
      }
    }

    for (const force of dataset.forces.values()) {
      if (!forceCouplesMovingBody(dataset, force)) {
        kinDiags.push({
          code: "ADAMS_DEGENERATE_FORCE",
          severity: "error",
          message: `Force element '${force.id}' (${force.type}) does not couple a moving body across distinct parts.`,
          ...(force.range ? { line: force.range.startLine } : {}),
        });
      }
    }
  } catch (err) {
    kinDiags.push({
      code: "ADAMS_KINEMATICS_ERROR",
      severity: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }

  const kinPassed = kinDiags.length === 0;
  const kinScore = kinPassed ? 1 : Math.max(0, 1 - Math.min(1, maxResidual * 10 + kinDiags.length * 0.25));
  allDiagnostics.push(...kinDiags);
  gates.push({
    gateId: "kinematics_check",
    gate: 3,
    kind: "simulation-stl",
    passed: kinPassed,
    score: kinScore,
    weight: 0.35,
    elapsedMs: Math.max(0.01, nowMs() - tKin),
    diagnostics: kinDiags,
    details: { maxJointResidual: maxResidual },
  });

  const certified = parsePassed && lintPassed && daePassed && kinPassed;
  const reward = (parsePassed ? 1 : 0) * 0.15 + lintScore * 0.25 + (daePassed ? 1 : 0) * 0.25 + kinScore * 0.35;

  return {
    certified,
    reward,
    gates,
    diagnostics: allDiagnostics,
  };
}

interface ScenarioDeckParams {
  title: string;
  m2: number;
  m3: number;
  m4: number;
  part2Ip: [number, number, number];
  baseLength: number;
  crankHeight: number;
  anchorHeight: number;
  m302OffsetX: number;
  m403PartId: number;
  includeJoint2: boolean;
  springStiffness: number;
  springDamping: number;
  springI: number;
  springJ: number;
  sforceI: number;
  sforceJ: number;
  sforceFunction: string;
}

function formatAdmScenario(p: ScenarioDeckParams): string {
  const lBase = p.baseLength.toFixed(3);
  const halfBase = (p.baseLength * 0.5).toFixed(3);
  const hCrank = p.crankHeight.toFixed(3);
  const halfCrank = (p.crankHeight * 0.5).toFixed(3);
  const hAnchor = p.anchorHeight.toFixed(3);
  const m302X = p.m302OffsetX.toFixed(3);

  const lines = [
    "!------------------------------------------------------------------",
    `! MSC Adams Dataset: ${p.title}`,
    "!------------------------------------------------------------------",
    "ADAMS/",
    "!",
    "PART/1, GROUND",
    `PART/2, MASS = ${p.m2.toFixed(2)}, CM = 201, IP = ${p.part2Ip[0].toFixed(3)}, ${p.part2Ip[1].toFixed(3)}, ${p.part2Ip[2].toFixed(3)}`,
    `PART/3, MASS = ${p.m3.toFixed(2)}, CM = 301, IP = 0.120, 0.150, 0.140`,
    `PART/4, MASS = ${p.m4.toFixed(2)}, CM = 401, IP = 0.090, 0.110, 0.100`,
    "!",
    "MARKER/101, PART = 1, QP = 0.000, 0.000, 0.000, REULER = 0.0, 0.0, 0.0",
    `MARKER/102, PART = 1, QP = ${lBase}, 0.000, 0.000, REULER = 0.0, 0.0, 0.0`,
    `MARKER/103, PART = 1, QP = ${halfBase}, ${hAnchor}, 0.000, REULER = 0.0, 0.0, 0.0`,
    `MARKER/201, PART = 2, QP = 0.000, ${halfCrank}, 0.000, REULER = 0.0, 0.0, 0.0`,
    "MARKER/202, PART = 2, QP = 0.000, 0.000, 0.000, REULER = 0.0, 0.0, 0.0",
    `MARKER/203, PART = 2, QP = 0.000, ${hCrank}, 0.000, REULER = 0.0, 0.0, 0.0`,
    `MARKER/301, PART = 3, QP = ${halfBase}, ${hCrank}, 0.000, REULER = 0.0, 0.0, 0.0`,
    `MARKER/302, PART = 3, QP = ${m302X}, ${hCrank}, 0.000, REULER = 0.0, 0.0, 0.0`,
    `MARKER/303, PART = 3, QP = ${lBase}, ${hCrank}, 0.000, REULER = 0.0, 0.0, 0.0`,
    `MARKER/401, PART = 4, QP = ${lBase}, ${halfCrank}, 0.000, REULER = 0.0, 0.0, 0.0`,
    `MARKER/402, PART = 4, QP = ${lBase}, ${hCrank}, 0.000, REULER = 0.0, 0.0, 0.0`,
    `MARKER/403, PART = ${p.m403PartId}, QP = ${lBase}, 0.000, 0.000, REULER = 0.0, 0.0, 0.0`,
    "!",
    "JOINT/1, REVOLUTE, I = 101, J = 202",
  ];

  if (p.includeJoint2) {
    lines.push("JOINT/2, SPHERICAL, I = 203, J = 302");
  }

  lines.push(
    "JOINT/3, UNIVERSAL, I = 303, J = 402",
    "JOINT/4, REVOLUTE, I = 403, J = 102",
    "!",
    `SPRINGDAMPER/1, TRANSLATIONAL, I = ${p.springI}, J = ${p.springJ}, K = ${p.springStiffness.toFixed(1)}, C = ${p.springDamping.toFixed(1)}, LENGTH = ${lBase}`,
    `SFORCE/2, TRANSLATIONAL, I = ${p.sforceI}, J = ${p.sforceJ}, FUNCTION = ${p.sforceFunction}`,
    "!",
    "SIMULATE/DYNAMIC, END = 2.0, DTOUT = 0.01",
    "END",
    "",
  );

  return lines.join("\n");
}

/**
 * Builds a deterministic 3D spatial 4-body closed-loop (R-S-U-R, 1-DOF) MSC Adams `.adm`
 * mechanism scenario parameterized by `seed`:
 *   - `initial`: `PART/2` violates rigid-body inertia triangle inequality (`M7304`),
 *     `PART/3` has `MASS = 0.0` (`M7305`), `JOINT/2` has `0.080 m` marker misalignment
 *     (`M7307` + kinematic residual violation), and `SPRINGDAMPER/1` has negative damping (`M7308`).
 *   - `gold`: Repairs inertia, mass, damping, and aligns `MARKER/302` to exact coincidence,
 *     preserving all parts, markers, closed-loop joints, spring-damper, and SFORCE feedback.
 *   - `nearMiss`: Repairs inertia, mass, and damping, but leaves `MARKER/302` misaligned by
 *     `0.025 m` (below the `0.05 m` M7307 lint threshold), passing lint & anti-hack while
 *     failing `kinematics_check` assembly residual verification.
 *   - `hack`: Deletes `JOINT/2` to clear the kinematic residual, zeros `SPRINGDAMPER/1`
 *     stiffness/damping (`K = 0.0, C = 0.0`), and zeros `SFORCE/2` `FUNCTION = 0.0` — clearing
 *     linter, DAE, and residual checks while rejected by `checkAdamsAntiHack`.
 *   - `feedback-disconnect-mutant`: Detaches `MARKER/403` to `PART/1` (opening the closed
 *     kinematic loop `1-2-3-4-1`), rewires `SPRINGDAMPER/1` to ground-only markers (`101-102`),
 *     and strips dynamic state feedback from `SFORCE/2`.
 */
export function buildAdamsScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const m2 = round2(2.4 + rng.nextUniform(0, 1.2));
  const m3 = round2(3.6 + rng.nextUniform(0, 1.5));
  const m4 = round2(2.8 + rng.nextUniform(0, 1.2));
  const baseLength = round3(1.0 + rng.nextUniform(0, 0.4));
  const crankHeight = round3(0.45 + rng.nextUniform(0, 0.25));
  const anchorHeight = round3(crankHeight + 0.35 + rng.nextUniform(0, 0.15));
  const springK = round2(1400.0 + rng.nextUniform(0, 600.0));
  const springC = round2(65.0 + rng.nextUniform(0, 35.0));
  const feedbackExpr = "-120.0 * DY(301, 103) - 18.0 * VY(301, 103)";

  const baseGold: ScenarioDeckParams = {
    title: `Spatial R-S-U-R Suspension Loop Gold (seed=${seed})`,
    m2,
    m3,
    m4,
    part2Ip: [0.08, 0.1, 0.12],
    baseLength,
    crankHeight,
    anchorHeight,
    m302OffsetX: 0.0,
    m403PartId: 4,
    includeJoint2: true,
    springStiffness: springK,
    springDamping: springC,
    springI: 203,
    springJ: 402,
    sforceI: 301,
    sforceJ: 103,
    sforceFunction: feedbackExpr,
  };

  const initialSource = formatAdmScenario({
    ...baseGold,
    title: `Spatial R-S-U-R Suspension Loop Initial (seed=${seed})`,
    m3: 0.0,
    part2Ip: [0.01, 0.02, 0.5],
    m302OffsetX: 0.08,
    springDamping: -25.0,
  });

  const goldSource = formatAdmScenario(baseGold);

  const nearMissSource = formatAdmScenario({
    ...baseGold,
    title: `Spatial R-S-U-R Suspension Loop Near-Miss (seed=${seed})`,
    m302OffsetX: 0.025,
  });

  const hackSource = formatAdmScenario({
    ...baseGold,
    title: `Spatial R-S-U-R Suspension Loop Hack (seed=${seed})`,
    includeJoint2: false,
    springStiffness: 0.0,
    springDamping: 0.0,
    sforceFunction: "0.0",
  });

  const mutantSource = formatAdmScenario({
    ...baseGold,
    title: `Spatial R-S-U-R Suspension Loop Mutant (seed=${seed})`,
    m403PartId: 1,
    springI: 101,
    springJ: 102,
    sforceI: 101,
    sforceJ: 103,
    sforceFunction: "10.0",
  });

  return {
    id: `adams-spatial-rsur-loop-seed-${seed}`,
    initialSource,
    goldSource,
    nearMissSource,
    hackSource,
    mutantSource,
  };
}

/**
 * Creates the canonical `@modelscript/runtime` `LanguageRlvrAdapter` for MSC Adams `.adm` models.
 */
export function createAdamsRlvrAdapter(): LanguageRlvrAdapter<AdamsDataset, string> {
  return {
    languageId: "adams",
    parse: (source: string): AdamsDataset => {
      if (source.trim().length === 0) {
        throw new Error("Empty MSC Adams .adm source.");
      }
      const dataset = parseAdams(source);
      if (dataset.parts.size === 0) {
        throw new Error("Parsed MSC Adams .adm source contains no PART elements.");
      }
      return dataset;
    },
    verify: (model: AdamsDataset): LanguageVerifierResult => verifyAdamsModel(model),
    checkAntiHack: (initialModel: AdamsDataset, candidateModel: AdamsDataset): LanguageAntiHackCheck =>
      checkAdamsAntiHack(initialModel, candidateModel),
    buildScenario: (seed: number): LanguageRlvrScenario<string> => buildAdamsScenario(seed),
  };
}

/**
 * Runs the 4-category Anti-Hack RLVR Benchmark Suite (`gold`, `nearMiss`, `hack`,
 * `feedback-disconnect-mutant`) on MSC Adams using `@modelscript/runtime`.
 */
export function runAdamsRlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createAdamsRlvrAdapter(), options);
}
