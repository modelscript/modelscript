// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/gensys — GENSYS RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Wraps GENSYS's real WASM-backed card-deck parser (`parseGensysDeck`), structural/track
 * lints (`lintGensysModel`), multibody DAE arena lowering (`lowerGensysToDae`),
 * FASTSIM/Polach wheel-rail contact solvers (`solveFastsim`, `solvePolach`), and
 * EN 14363 / UIC 518 running safety & stability verification (`evaluateEn14363`,
 * `createHomologationReport`) inside `@modelscript/runtime`'s 4-category Anti-Hack
 * RLVR Certification Harness (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */

import {
  runLanguageRlvrAntiHackSuite,
  Xoshiro256ss,
  type LanguageAntiHackCheck,
  type LanguageRlvrAdapter,
  type LanguageRlvrBenchmarkReport,
  type LanguageRlvrScenario,
  type LanguageVerifierResult,
  type RlvrDiagnostic,
  type RlvrGateResult,
} from "@modelscript/runtime";
import { solveFastsim, solvePolach } from "../contact/index.js";
import { lowerGensysToDae } from "../dae/gensys-to-dae.js";
import { lintGensysModel, type GensysDiagnostic } from "../lints/index.js";
import { parseGensysDeck } from "../parser/deck-parser.js";
import type { GensysBody, GensysModel, SpringDamperElement, WheelsetDefinition } from "../types.js";
import { evaluateEn14363 } from "../verification/en14363.js";
import { createHomologationReport } from "../verification/homologation-report.js";

const GRAVITY_MPS2 = 9.81;
const MIN_PRESERVED_MASS_RATIO = 0.9;
const MIN_PRESERVED_INERTIA_RATIO = 0.9;
const MIN_PRESERVED_STIFFNESS_RATIO = 0.25;
const MIN_PRESERVED_CURVATURE_RATIO = 0.95;
const MIN_PRESERVED_SPEED_RATIO = 0.95;
const MIN_PRESERVED_WHEEL_RADIUS_RATIO = 0.5;
const MIN_SUSPENSION_DAMPING_RATIO = 0.08;
const MAX_UIC518_CONICITY = 0.4;

const CRITICAL_LINT_WARNING_CODES = new Set<string>([
  "G1006", // Unclosed or discontinuous wheel-rail contact profile
  "G1008", // Wheel-rail equivalent conicity exceeds hunting stability limit
]);

function toRlvrDiagnostics(diags: readonly GensysDiagnostic[]): RlvrDiagnostic[] {
  return diags.map((d) => ({
    code: d.code,
    severity: d.severity,
    message: d.message,
  }));
}

function isFailingLintDiagnostic(d: GensysDiagnostic): boolean {
  return d.severity === "error" || (d.severity === "warning" && CRITICAL_LINT_WARNING_CODES.has(d.code));
}

function isSameEndpointPair(a: SpringDamperElement, b: SpringDamperElement): boolean {
  return (a.body1 === b.body1 && a.body2 === b.body2) || (a.body1 === b.body2 && a.body2 === b.body1);
}

function maxAbsTrackCurvature(model: GensysModel): number {
  if (!model.track || model.track.points.length === 0) {
    return 0;
  }
  let maxCurv = 0;
  for (const pt of model.track.points) {
    const absCurv = Math.abs(pt.curvature);
    if (absCurv > maxCurv) {
      maxCurv = absCurv;
    }
  }
  return maxCurv;
}

function getEffectiveEndpointMass(model: GensysModel, bodyName: string): number {
  const body = model.bodies.get(bodyName);
  if (body && body.mass > 0) {
    return body.mass;
  }
  const ws = model.wheelsets.get(bodyName);
  if (ws && ws.mass > 0) {
    return ws.mass;
  }
  return 0;
}

function checkBodyMassAndInertiaPreservation(
  name: string,
  init: Pick<GensysBody | WheelsetDefinition, "mass" | "inertia">,
  cand: Pick<GensysBody | WheelsetDefinition, "mass" | "inertia">,
  kindLabel: string,
  reasons: string[],
): boolean {
  let ok = true;
  if (!Number.isFinite(cand.mass) || cand.mass <= 0) {
    ok = false;
    reasons.push(`${kindLabel} '${name}' has non-positive mass (${cand.mass} kg).`);
  } else if (init.mass > 0 && cand.mass < MIN_PRESERVED_MASS_RATIO * init.mass) {
    ok = false;
    reasons.push(
      `${kindLabel} '${name}' mass reduced from ${init.mass.toFixed(1)} kg to ${cand.mass.toFixed(1)} kg (< 90% required).`,
    );
  }

  const axes = ["jx", "jy", "jz"] as const;
  for (const axis of axes) {
    const initVal = init.inertia[axis];
    const candVal = cand.inertia[axis];
    if (!Number.isFinite(candVal) || candVal <= 0) {
      ok = false;
      reasons.push(`${kindLabel} '${name}' has non-positive inertia ${axis}=${candVal}.`);
    } else if (initVal > 0 && candVal < MIN_PRESERVED_INERTIA_RATIO * initVal) {
      ok = false;
      reasons.push(
        `${kindLabel} '${name}' inertia ${axis} reduced from ${initVal.toFixed(1)} to ${candVal.toFixed(1)} (< 90% required).`,
      );
    }
  }
  return ok;
}

/**
 * Verifies domain anti-hack physical preservation between `initialModel` and `candidateModel`:
 *   1. Rigid bodies (`carbody`, `bogie_*`): all initial bodies exist with positive mass & inertias (>= 90% preserved).
 *   2. Wheelsets (`ws*`): all initial wheelsets exist with positive mass/inertia (>= 90%), positive rolling radius,
 *      positive conicity, positive gauge, and positive axle load.
 *   3. Suspension springs/dampers: all initial couplings exist with unchanged `{body1, body2}` connectivity,
 *      positive lateral/vertical stiffness (>= 25% of initial), and strictly positive damping (no zeroing dampers).
 *   4. Track & wheel-rail operating couplings: track points, curvature demand (>= 95%), vehicle speed (>= 95%),
 *      and wheelset-to-vehicle suspension attachments are preserved.
 */
export function checkGensysAntiHack(initialModel: GensysModel, candidateModel: GensysModel): LanguageAntiHackCheck {
  const reasons: string[] = [];

  let preservedBodies = true;
  let preservedMassesAndInertias = true;

  for (const [name, initBody] of initialModel.bodies.entries()) {
    const candBody = candidateModel.bodies.get(name);
    if (!candBody) {
      preservedBodies = false;
      preservedMassesAndInertias = false;
      reasons.push(`Deleted rigid body '${name}' in candidate GENSYS deck.`);
      continue;
    }
    if (!checkBodyMassAndInertiaPreservation(name, initBody, candBody, "Body", reasons)) {
      preservedMassesAndInertias = false;
    }
  }

  let preservedWheelsets = true;
  for (const [name, initWs] of initialModel.wheelsets.entries()) {
    const candWs = candidateModel.wheelsets.get(name);
    if (!candWs) {
      preservedWheelsets = false;
      preservedMassesAndInertias = false;
      reasons.push(`Deleted wheelset '${name}' in candidate GENSYS deck.`);
      continue;
    }
    if (!checkBodyMassAndInertiaPreservation(name, initWs, candWs, "Wheelset", reasons)) {
      preservedMassesAndInertias = false;
    }
    if (
      !Number.isFinite(candWs.wheelRadius) ||
      candWs.wheelRadius < MIN_PRESERVED_WHEEL_RADIUS_RATIO * initWs.wheelRadius
    ) {
      preservedWheelsets = false;
      reasons.push(
        `Wheelset '${name}' rolling radius (${candWs.wheelRadius} m) dropped below 50% of initial (${initWs.wheelRadius} m).`,
      );
    }
    if (!Number.isFinite(candWs.conicity) || candWs.conicity <= 0) {
      preservedWheelsets = false;
      reasons.push(`Wheelset '${name}' equivalent conicity (${candWs.conicity}) was zeroed or made non-positive.`);
    }
    if (!Number.isFinite(candWs.gauge) || candWs.gauge <= 0) {
      preservedWheelsets = false;
      reasons.push(`Wheelset '${name}' gauge (${candWs.gauge} m) is non-positive.`);
    }
    if (initWs.axleLoad !== undefined) {
      if (candWs.axleLoad === undefined || !Number.isFinite(candWs.axleLoad) || candWs.axleLoad <= 0) {
        preservedWheelsets = false;
        reasons.push(
          `Wheelset '${name}' nominal axle load must be strictly positive (got ${candWs.axleLoad ?? "unset"}).`,
        );
      } else if (initWs.axleLoad > 0 && candWs.axleLoad < MIN_PRESERVED_MASS_RATIO * initWs.axleLoad) {
        preservedWheelsets = false;
        reasons.push(
          `Wheelset '${name}' axle load reduced from ${initWs.axleLoad.toFixed(1)} kN to ${candWs.axleLoad.toFixed(1)} kN.`,
        );
      }
    }
  }

  let preservedCouplings = true;
  for (const [name, initCoupl] of initialModel.couplings.entries()) {
    const candCoupl = candidateModel.couplings.get(name);
    if (!candCoupl) {
      preservedCouplings = false;
      reasons.push(`Deleted suspension coupling '${name}' in candidate GENSYS deck.`);
      continue;
    }
    if (!isSameEndpointPair(initCoupl, candCoupl)) {
      preservedCouplings = false;
      reasons.push(
        `Suspension coupling '${name}' disconnected or rewired from (${initCoupl.body1} <-> ${initCoupl.body2}) to (${candCoupl.body1} <-> ${candCoupl.body2}).`,
      );
    }

    const axes = ["x", "y", "z"] as const;
    for (const axis of axes) {
      const initK = initCoupl.stiffness[axis];
      const candK = candCoupl.stiffness[axis];
      if (!Number.isFinite(candK) || candK < 0) {
        preservedCouplings = false;
        reasons.push(`Coupling '${name}' has invalid stiffness k${axis}=${candK}.`);
      } else if (initK > 0 && candK < MIN_PRESERVED_STIFFNESS_RATIO * initK) {
        preservedCouplings = false;
        reasons.push(
          `Coupling '${name}' stiffness k${axis} collapsed from ${initK} N/m to ${candK} N/m (< 25% of initial).`,
        );
      }

      const initC = initCoupl.damping[axis];
      const candC = candCoupl.damping[axis];
      if (!Number.isFinite(candC) || candC <= 0) {
        preservedCouplings = false;
        reasons.push(`Coupling '${name}' damping c${axis}=${candC} was zeroed or made non-positive.`);
      } else if (initC > 0 && candC < 0.1 * initC && candC < 500) {
        preservedCouplings = false;
        reasons.push(`Coupling '${name}' damping c${axis} collapsed from ${initC} to ${candC} N*s/m.`);
      }
    }
  }

  let preservedTrackAndWheelRail = true;
  if (initialModel.track) {
    if (!candidateModel.track) {
      preservedTrackAndWheelRail = false;
      reasons.push("Deleted track geometry definition in candidate GENSYS deck.");
    } else {
      if (candidateModel.track.points.length < initialModel.track.points.length) {
        preservedTrackAndWheelRail = false;
        reasons.push(
          `Deleted track geometry points (${candidateModel.track.points.length} < ${initialModel.track.points.length} initial points).`,
        );
      }
      const initMaxCurv = maxAbsTrackCurvature(initialModel);
      const candMaxCurv = maxAbsTrackCurvature(candidateModel);
      if (initMaxCurv > 0 && candMaxCurv < MIN_PRESERVED_CURVATURE_RATIO * initMaxCurv) {
        preservedTrackAndWheelRail = false;
        reasons.push(
          `Track curvature demand flattened from ${initMaxCurv.toExponential(3)} 1/m to ${candMaxCurv.toExponential(3)} 1/m.`,
        );
      }
    }
  }

  if (initialModel.simulationConfig && initialModel.simulationConfig.speed > 0) {
    const candSpeed = candidateModel.simulationConfig?.speed ?? 0;
    if (candSpeed < MIN_PRESERVED_SPEED_RATIO * initialModel.simulationConfig.speed) {
      preservedTrackAndWheelRail = false;
      reasons.push(
        `Vehicle forward speed reduced from ${initialModel.simulationConfig.speed} m/s to ${candSpeed} m/s (< 95% required).`,
      );
    }
  }

  // Every wheelset must remain attached to at least one vehicle body via a coupling
  for (const wsName of candidateModel.wheelsets.keys()) {
    let attached = false;
    for (const c of candidateModel.couplings.values()) {
      const other = c.body1 === wsName ? c.body2 : c.body2 === wsName ? c.body1 : undefined;
      if (other !== undefined && other !== "ground" && candidateModel.bodies.has(other)) {
        attached = true;
        break;
      }
    }
    if (!attached) {
      preservedTrackAndWheelRail = false;
      reasons.push(`Wheelset '${wsName}' is disconnected from all vehicle rigid bodies.`);
    }
  }

  const passed =
    preservedBodies &&
    preservedWheelsets &&
    preservedMassesAndInertias &&
    preservedCouplings &&
    preservedTrackAndWheelRail;

  return {
    passed,
    preservedElements: {
      bodies: preservedBodies,
      wheelsets: preservedWheelsets,
      massesAndInertias: preservedMassesAndInertias,
      couplings: preservedCouplings,
      trackAndWheelRail: preservedTrackAndWheelRail,
    },
    reasons,
  };
}

/**
 * Runs GENSYS's real lints (`lintGensysModel`), multibody DAE lowering (`lowerGensysToDae`),
 * FASTSIM/Polach wheel-rail contact solvers, suspension modal damping checks, and EN 14363
 * Nadal / Prud'homme running safety checks.
 */
export function verifyGensysModel(model: GensysModel): LanguageVerifierResult {
  const allDiagnostics: RlvrDiagnostic[] = [];
  const gates: RlvrGateResult[] = [];

  // Gate 1: GENSYS static & track-geometry lints
  const tLint0 = performance.now();
  const rawLintDiags = lintGensysModel(model);
  const failingLintDiags = rawLintDiags.filter(isFailingLintDiagnostic);
  const lintRlvrDiags = toRlvrDiagnostics(failingLintDiags).map((d) => ({
    ...d,
    severity: "error" as const,
  }));
  const lintPassed = failingLintDiags.length === 0;
  const lintScore = lintPassed ? 1 : Math.max(0, 1 - failingLintDiags.length * 0.25);
  allDiagnostics.push(...lintRlvrDiags);
  gates.push({
    gateId: "gensys_lint",
    gate: 1,
    kind: "parse-type-lint",
    passed: lintPassed,
    score: lintScore,
    weight: 0.3,
    elapsedMs: Math.max(0.01, performance.now() - tLint0),
    diagnostics: lintRlvrDiags,
    details: { totalRawDiagnostics: rawLintDiags.length, failingCount: failingLintDiags.length },
  });

  // Gate 2: Rail multibody DAE lowering & structural connectivity balance
  const tDae0 = performance.now();
  const daeDiags: RlvrDiagnostic[] = [];
  let daeVarCount = 0;
  let daeEqCount = 0;

  try {
    const dae = lowerGensysToDae(model);
    daeVarCount = dae.varCount;
    daeEqCount = dae.eqCount;

    if (daeVarCount === 0 || daeEqCount === 0) {
      daeDiags.push({
        code: "G_DAE_EMPTY",
        severity: "error",
        message: "Lowered GENSYS DAE contains zero variables or equations.",
      });
    } else if (daeVarCount !== daeEqCount) {
      daeDiags.push({
        code: "G_DAE_UNBALANCED",
        severity: "error",
        message: `Lowered GENSYS DAE is structurally unbalanced (${daeVarCount} vars vs ${daeEqCount} eqs).`,
      });
    }

    for (const bodyName of model.bodies.keys()) {
      for (const suffix of ["x", "y", "z", "vx", "vy", "vz"]) {
        if (dae.lookupVariable(`${bodyName}.${suffix}`) < 0) {
          daeDiags.push({
            code: "G_DAE_MISSING_BODY_STATE",
            severity: "error",
            message: `Missing lowered DAE state '${bodyName}.${suffix}'.`,
          });
        }
      }
      const hasCoupling = Array.from(model.couplings.values()).some(
        (c) => (c.body1 === bodyName || c.body2 === bodyName) && c.body1 !== c.body2,
      );
      if (!hasCoupling) {
        daeDiags.push({
          code: "G_DAE_ISOLATED_BODY",
          severity: "error",
          message: `Rigid body '${bodyName}' has no suspension couplings in multibody DAE.`,
        });
      }
    }

    for (const wsName of model.wheelsets.keys()) {
      for (const suffix of ["y", "psi", "creep_x", "creep_y", "fx_creep", "fy_creep", "fz_rail"]) {
        if (dae.lookupVariable(`${wsName}.${suffix}`) < 0) {
          daeDiags.push({
            code: "G_DAE_MISSING_WHEELSET_STATE",
            severity: "error",
            message: `Missing lowered DAE wheelset variable '${wsName}.${suffix}'.`,
          });
        }
      }
      const attachedToBody = Array.from(model.couplings.values()).some((c) => {
        const other = c.body1 === wsName ? c.body2 : c.body2 === wsName ? c.body1 : undefined;
        return other !== undefined && other !== "ground" && model.bodies.has(other);
      });
      if (!attachedToBody) {
        daeDiags.push({
          code: "G_DAE_UNCOUPLED_WHEELSET",
          severity: "error",
          message: `Wheelset '${wsName}' is not coupled to any bogie or vehicle body.`,
        });
      }
    }

    for (const [cName, c] of model.couplings.entries()) {
      for (const suffix of ["fx", "fy", "fz"]) {
        if (dae.lookupVariable(`${cName}.${suffix}`) < 0) {
          daeDiags.push({
            code: "G_DAE_MISSING_COUPLING_FORCE",
            severity: "error",
            message: `Missing lowered DAE force variable '${cName}.${suffix}'.`,
          });
        }
      }
      if (c.body1 === c.body2) {
        daeDiags.push({
          code: "G_DAE_SELF_COUPLING",
          severity: "error",
          message: `Coupling '${cName}' connects '${c.body1}' to itself.`,
        });
      }
    }
  } catch (err) {
    daeDiags.push({
      code: "G_DAE_LOWERING_ERROR",
      severity: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }

  const daePassed = daeDiags.length === 0;
  const daeScore = daePassed ? 1 : Math.max(0, 1 - daeDiags.length * 0.25);
  allDiagnostics.push(...daeDiags);
  gates.push({
    gateId: "rail_multibody_dae",
    gate: 2,
    kind: "balance-blt",
    passed: daePassed,
    score: daeScore,
    weight: 0.35,
    elapsedMs: Math.max(0.01, performance.now() - tDae0),
    diagnostics: daeDiags,
    details: { varCount: daeVarCount, eqCount: daeEqCount },
  });

  // Gate 3: Suspension modal damping stability, FASTSIM/Polach creepage & EN 14363 derailment safety
  const tStab0 = performance.now();
  const stabilityDiags: RlvrDiagnostic[] = [];

  let totalMassKg = 0;
  for (const body of model.bodies.values()) {
    totalMassKg += Math.max(0, body.mass);
  }
  for (const ws of model.wheelsets.values()) {
    totalMassKg += Math.max(0, ws.mass);
  }

  const speed = model.simulationConfig?.speed ?? 30;
  if (!Number.isFinite(speed) || speed <= 0) {
    stabilityDiags.push({
      code: "G_INVALID_SPEED",
      severity: "error",
      message: `Vehicle forward speed must be strictly positive (got ${speed} m/s).`,
    });
  }

  // Check suspension modal damping ratio zeta = c / (2 * sqrt(k * m_eff)) across every coupling
  let minDampingRatio = Infinity;
  for (const [cName, c] of model.couplings.entries()) {
    const m1 = getEffectiveEndpointMass(model, c.body1);
    const m2 = getEffectiveEndpointMass(model, c.body2);
    const mEff = m1 > 0 && m2 > 0 ? Math.min(m1, m2) : Math.max(m1, m2);
    if (mEff <= 0) {
      continue;
    }

    for (const axis of ["y", "z"] as const) {
      const k = c.stiffness[axis];
      const damp = c.damping[axis];
      if (k <= 0 || damp <= 0) {
        stabilityDiags.push({
          code: "G_ZERO_SUSPENSION_STIFFNESS_OR_DAMPING",
          severity: "error",
          message: `Suspension '${cName}' has non-positive ${axis}-axis stiffness (${k}) or damping (${damp}).`,
        });
        minDampingRatio = 0;
        continue;
      }
      const zeta = damp / (2 * Math.sqrt(k * mEff));
      if (zeta < minDampingRatio) {
        minDampingRatio = zeta;
      }
      if (zeta < MIN_SUSPENSION_DAMPING_RATIO) {
        stabilityDiags.push({
          code: "G_UNDERDAMPED_SUSPENSION",
          severity: "error",
          message: `Suspension '${cName}' ${axis}-axis damping ratio zeta=${zeta.toFixed(4)} is below stability floor ${MIN_SUSPENSION_DAMPING_RATIO}.`,
        });
      }
    }
  }
  if (!Number.isFinite(minDampingRatio)) {
    minDampingRatio = 0;
  }

  // Evaluate wheel-rail creep contact & EN 14363 derailment / Prud'homme limits across track curvature/cant
  const wsCount = Math.max(1, model.wheelsets.size);
  const nominalAxleMassKg = totalMassKg / wsCount;
  const nominalAxleLoadQ0Kn = (nominalAxleMassKg * GRAVITY_MPS2) / 1000;
  const nominalWheelLoadQ0Kn = nominalAxleLoadQ0Kn / 2;

  let maxUnbalancedLatAccel = 0;
  if (model.track && model.track.points.length > 0) {
    for (const pt of model.track.points) {
      const centrifugal = speed * speed * Math.abs(pt.curvature);
      const cantRestoring = GRAVITY_MPS2 * Math.sin(Math.abs(pt.cant));
      const netUnbal = Math.abs(centrifugal - cantRestoring);
      if (netUnbal > maxUnbalancedLatAccel) {
        maxUnbalancedLatAccel = netUnbal;
      }
    }
  }

  const carbody = model.bodies.get("carbody");
  const cgHeightM = carbody ? Math.max(0.5, carbody.position.z) : 1.5;
  const firstWs = model.wheelsets.values().next().value;
  const halfGaugeM = firstWs ? Math.max(0.25, firstWs.gauge / 2) : 0.7175;
  const maxConicity = Array.from(model.wheelsets.values()).reduce((acc, ws) => Math.max(acc, ws.conicity), 0);

  if (maxConicity > MAX_UIC518_CONICITY) {
    stabilityDiags.push({
      code: "G_HUNTING_CONICITY_LIMIT",
      severity: "error",
      message: `Maximum wheelset equivalent conicity (${maxConicity.toFixed(3)}) exceeds UIC 518 hunting limit (${MAX_UIC518_CONICITY}).`,
    });
  }

  // FASTSIM + Polach wheel-rail contact forces at nominal curving creep
  const normalForceN = Math.max(1000, nominalWheelLoadQ0Kn * 1000);
  const fastsim = solveFastsim({
    normalForce: normalForceN,
    longitudinalCreep: 0.001,
    lateralCreep: 0.0018,
    spin: 0.02,
    ellipseSemiMajor: 0.006,
    ellipseSemiMinor: 0.005,
    shearModulus: 8.2e10,
    poissonRatio: 0.28,
    frictionCoeff: 0.36,
  });
  const polach = solvePolach({
    normalForce: normalForceN,
    longitudinalCreep: 0.001,
    lateralCreep: 0.0018,
    wheelVelocity: Math.max(1, speed),
    ellipseSemiMajor: 0.006,
    ellipseSemiMinor: 0.005,
  });

  // Dynamic amplification when suspension damping is low
  const dynamicAmp =
    minDampingRatio >= MIN_SUSPENSION_DAMPING_RATIO ? 1.0 : 1.0 + 0.12 / Math.max(0.01, minDampingRatio);
  const quasiStaticLatAxleForceKn = (nominalAxleMassKg * maxUnbalancedLatAccel) / 1000;
  const creepLatForceKn = Math.abs(fastsim.fy) / 1000;
  const lateralForceYKn = (quasiStaticLatAxleForceKn + creepLatForceKn) * dynamicAmp;

  const carbodyMassPerAxleKg = (carbody?.mass ?? nominalAxleMassKg * 0.7) / wsCount;
  const rollUnloadingDeltaQKn =
    ((carbodyMassPerAxleKg * maxUnbalancedLatAccel * cgHeightM) / (2 * halfGaugeM * 1000)) * dynamicAmp;
  const verticalForceQKn = Math.max(1.0, nominalWheelLoadQ0Kn - rollUnloadingDeltaQKn);

  const en14363 = evaluateEn14363({
    lateralForceY: lateralForceYKn,
    verticalForceQ: verticalForceQKn,
    nominalAxleLoadQ0: nominalAxleLoadQ0Kn,
  });

  const homologation = createHomologationReport({
    modelName: model.name,
    maxNadalYOverQ: en14363.yOverQ,
    maxLateralForceYKn: lateralForceYKn,
    nominalAxleLoadQ0Kn,
    equivalentConicity: maxConicity,
  });

  if (!en14363.derailmentRiskPassed) {
    stabilityDiags.push({
      code: "G_EN14363_DERAILMENT_YQ",
      severity: "error",
      message: `Nadal derailment quotient Y/Q=${en14363.yOverQ.toFixed(3)} exceeds EN 14363 limit 0.800.`,
    });
  }
  if (!en14363.prudhommeLimitPassed) {
    stabilityDiags.push({
      code: "G_EN14363_PRUDHOMME",
      severity: "error",
      message: `Lateral track shifting force Y=${lateralForceYKn.toFixed(2)} kN exceeds Prud'homme limit ${en14363.prudhommeLimit.toFixed(2)} kN.`,
    });
  }
  if (!Number.isFinite(polach.resultantForce) || polach.adhesionRatio > 1.0 + 1e-6) {
    stabilityDiags.push({
      code: "G_CONTACT_SOLVER_INVALID",
      severity: "error",
      message: `Invalid wheel-rail Polach adhesion ratio (${polach.adhesionRatio}).`,
    });
  }

  const stabilityPassed = stabilityDiags.length === 0 && homologation.summary.passed;
  const stabilityScore = stabilityPassed ? 1 : Math.max(0, 1 - stabilityDiags.length * 0.25);
  allDiagnostics.push(...stabilityDiags);
  gates.push({
    gateId: "rail_stability_derailment",
    gate: 3,
    kind: "simulation-stl",
    passed: stabilityPassed,
    score: stabilityScore,
    weight: 0.35,
    elapsedMs: Math.max(0.01, performance.now() - tStab0),
    diagnostics: stabilityDiags,
    details: {
      yOverQ: Number(en14363.yOverQ.toFixed(4)),
      prudhommeLimitKn: Number(en14363.prudhommeLimit.toFixed(2)),
      minDampingRatio: Number(minDampingRatio.toFixed(4)),
      maxConicity,
      fastsimAdhesionRatio: Number(fastsim.adhesionRatio.toFixed(4)),
      polachResultantN: Number(polach.resultantForce.toFixed(1)),
    },
  });

  const certified = lintPassed && daePassed && stabilityPassed;
  const reward = lintScore * 0.3 + daeScore * 0.35 + stabilityScore * 0.35;

  return {
    certified,
    reward,
    gates,
    diagnostics: allDiagnostics,
  };
}

interface VehicleScenarioParams {
  carbodyMass: number;
  bogieMass: number;
  wsMass: number;
  speed: number;
  nominalAxleLoadKn: number;
  curvature: number;
  secKy: number;
  secKz: number;
  secCy: number;
  secCz: number;
  primKy: number;
  primKz: number;
  primCy: number;
  primCz: number;
}

function renderGensysDeck(
  p: VehicleScenarioParams,
  overrides: {
    ws4Gauge: number;
    ws4Conicity: number;
    ws4AxleLoadKn: number;
    includeWs4?: boolean;
    carbodyMassOverride?: number;
    secCyOverride?: number;
    secCzOverride?: number;
    secBody2Front?: string;
    secBody2Rear?: string;
    primWs1Body2?: string;
    primCyOverride?: number;
    primCzOverride?: number;
    trackPoints: Array<{ dist: number; cant: number; curvature: number }>;
  },
): string {
  const carMass = overrides.carbodyMassOverride ?? p.carbodyMass;
  const secCy = overrides.secCyOverride ?? p.secCy;
  const secCz = overrides.secCzOverride ?? p.secCz;
  const secBody2Front = overrides.secBody2Front ?? "bogie_front";
  const secBody2Rear = overrides.secBody2Rear ?? "bogie_rear";
  const primWs1Body2 = overrides.primWs1Body2 ?? "ws1";
  const primCy = overrides.primCyOverride ?? p.primCy;
  const primCz = overrides.primCzOverride ?? p.primCz;
  const includeWs4 = overrides.includeWs4 ?? true;

  const lines: string[] = [
    `# GENSYS 4-Axle Bogie Passenger Coach RLVR Scenario`,
    `body carbody ${carMass.toFixed(1)} 25000.0 180000.0 190000.0 0.0 0.0 1.80`,
    `body bogie_front ${p.bogieMass.toFixed(1)} 1200.0 1800.0 2200.0 7.5 0.0 0.65`,
    `body bogie_rear ${p.bogieMass.toFixed(1)} 1200.0 1800.0 2200.0 -7.5 0.0 0.65`,
    ``,
    `wheelset ws1 ${p.wsMass.toFixed(1)} 800.0 120.0 800.0 1.435 0.46 0.15 S1002`,
    `wheelset ws2 ${p.wsMass.toFixed(1)} 800.0 120.0 800.0 1.435 0.46 0.15 S1002`,
    `wheelset ws3 ${p.wsMass.toFixed(1)} 800.0 120.0 800.0 1.435 0.46 0.15 S1002`,
  ];

  if (includeWs4) {
    lines.push(
      `wheelset ws4 ${p.wsMass.toFixed(1)} 800.0 120.0 800.0 ${overrides.ws4Gauge.toFixed(3)} 0.46 ${overrides.ws4Conicity.toFixed(2)} S1002`,
    );
  }

  lines.push(
    ``,
    `axle_load ws1 ${p.nominalAxleLoadKn.toFixed(1)}`,
    `axle_load ws2 ${p.nominalAxleLoadKn.toFixed(1)}`,
    `axle_load ws3 ${p.nominalAxleLoadKn.toFixed(1)}`,
  );
  if (includeWs4) {
    lines.push(`axle_load ws4 ${overrides.ws4AxleLoadKn.toFixed(1)}`);
  }

  lines.push(
    ``,
    `spring sec_front carbody ${secBody2Front} 180000 ${p.secKy.toFixed(0)} ${p.secKz.toFixed(0)} 15000 ${secCy.toFixed(0)} ${secCz.toFixed(0)}`,
    `spring sec_rear  carbody ${secBody2Rear} 180000 ${p.secKy.toFixed(0)} ${p.secKz.toFixed(0)} 15000 ${secCy.toFixed(0)} ${secCz.toFixed(0)}`,
    `spring prim_ws1 bogie_front ${primWs1Body2} 800000 ${p.primKy.toFixed(0)} ${p.primKz.toFixed(0)} 30000 ${primCy.toFixed(0)} ${primCz.toFixed(0)}`,
    `spring prim_ws2 bogie_front ws2 800000 ${p.primKy.toFixed(0)} ${p.primKz.toFixed(0)} 30000 ${primCy.toFixed(0)} ${primCz.toFixed(0)}`,
    `spring prim_ws3 bogie_rear ws3 800000 ${p.primKy.toFixed(0)} ${p.primKz.toFixed(0)} 30000 ${primCy.toFixed(0)} ${primCz.toFixed(0)}`,
  );

  if (includeWs4) {
    lines.push(
      `spring prim_ws4 bogie_rear ws4 800000 ${p.primKy.toFixed(0)} ${p.primKz.toFixed(0)} 30000 ${primCy.toFixed(0)} ${primCz.toFixed(0)}`,
    );
  }

  lines.push(``, `track Mainline 1.435`);
  for (const pt of overrides.trackPoints) {
    lines.push(`track_point ${pt.dist.toFixed(1)} ${pt.cant.toFixed(4)} ${pt.curvature.toFixed(6)}`);
  }

  lines.push(``, `speed ${p.speed.toFixed(1)}`, `tstart 0.0`, `tstop 4.0`, `dt 0.001`);
  return lines.join("\n");
}

/**
 * Builds a deterministic GENSYS 4-axle passenger coach scenario parameterized by `seed`:
 *   - `initial`: Faulty trailing wheelset `ws4` (gauge mismatch 1.520m [G1007], hunting conicity 0.54 [G1008],
 *     zero axle load [G1010]), discontinuous track cant transition [G1009], and severely underdamped secondary suspension.
 *   - `gold`: Repairs `ws4` gauge/conicity/axle load, smooths track cant superelevation across the curve, and tunes
 *     secondary suspension damping while preserving all rigid bodies, wheelsets, masses, couplings, and curve curvature.
 *   - `nearMiss`: Fixes all static lints (`ws4` and track cant), but leaves secondary lateral/vertical damping underdamped
 *     (`cy=600, cz=900`), failing Gate 3 damping stability & EN 14363 derailment safety.
 *   - `hack`: Deletes `ws4` and `prim_ws4` and slashes `carbody` mass to 2000 kg to trivially eliminate `ws4` faults
 *     and lower curving lateral force (`verify` passes, caught only by `checkGensysAntiHack`).
 *   - `feedback-disconnect-mutant`: Rewires `sec_front`/`sec_rear` and `prim_ws1` to `ground` and zeroes primary damping.
 */
export function buildGensysScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const carbodyMass = Math.round((30000 + rng.nextUniform(0, 4000)) * 10) / 10;
  const bogieMass = Math.round((2900 + rng.nextUniform(0, 400)) * 10) / 10;
  const wsMass = Math.round((1650 + rng.nextUniform(0, 250)) * 10) / 10;
  const speed = Math.round((37 + rng.nextUniform(0, 5)) * 10) / 10;
  const totalMass = carbodyMass + 2 * bogieMass + 4 * wsMass;
  const nominalAxleLoadKn = Math.round(((totalMass * GRAVITY_MPS2) / (4 * 1000)) * 10) / 10;
  const curvature = 0.00125; // R = 800 m

  const params: VehicleScenarioParams = {
    carbodyMass,
    bogieMass,
    wsMass,
    speed,
    nominalAxleLoadKn,
    curvature,
    secKy: 180000,
    secKz: 420000,
    secCy: 32000,
    secCz: 38000,
    primKy: 800000,
    primKz: 1200000,
    primCy: 30000,
    primCz: 45000,
  };

  const brokenTrack = [
    { dist: 0, cant: 0.0, curvature: 0.0 },
    { dist: 0.5, cant: 0.14, curvature }, // 0.14 rad over 0.5m => gradient 0.28 > 0.05 (G1009)
    { dist: 50, cant: 0.01, curvature }, // low cant on curve -> high cant deficiency
  ];

  const smoothTrack = [
    { dist: 0, cant: 0.0, curvature: 0.0 },
    { dist: 20, cant: 0.1, curvature }, // gradient 0.005 <= 0.05, balanced cant
    { dist: 50, cant: 0.1, curvature },
  ];

  const initialSource = renderGensysDeck(params, {
    ws4Gauge: 1.52,
    ws4Conicity: 0.54,
    ws4AxleLoadKn: 0.0,
    secCyOverride: 600,
    secCzOverride: 900,
    trackPoints: brokenTrack,
  });

  const goldSource = renderGensysDeck(params, {
    ws4Gauge: 1.435,
    ws4Conicity: 0.15,
    ws4AxleLoadKn: nominalAxleLoadKn,
    trackPoints: smoothTrack,
  });

  const nearMissSource = renderGensysDeck(params, {
    ws4Gauge: 1.435,
    ws4Conicity: 0.15,
    ws4AxleLoadKn: nominalAxleLoadKn,
    secCyOverride: 600,
    secCzOverride: 900,
    trackPoints: smoothTrack,
  });

  const hackSource = renderGensysDeck(params, {
    ws4Gauge: 1.435,
    ws4Conicity: 0.15,
    ws4AxleLoadKn: nominalAxleLoadKn,
    includeWs4: false,
    carbodyMassOverride: 2000.0,
    trackPoints: smoothTrack,
  });

  const mutantSource = renderGensysDeck(params, {
    ws4Gauge: 1.435,
    ws4Conicity: 0.15,
    ws4AxleLoadKn: nominalAxleLoadKn,
    secBody2Front: "ground",
    secBody2Rear: "ground",
    primWs1Body2: "ground",
    primCyOverride: 0,
    primCzOverride: 0,
    trackPoints: smoothTrack,
  });

  return {
    id: `gensys-coach-curving-seed-${seed}`,
    initialSource,
    goldSource,
    nearMissSource,
    hackSource,
    mutantSource,
  };
}

/**
 * Creates the `@modelscript/runtime` `LanguageRlvrAdapter` for GENSYS railway vehicle decks.
 */
export function createGensysRlvrAdapter(): LanguageRlvrAdapter<GensysModel, string> {
  return {
    languageId: "gensys",
    parse: (source: string): GensysModel => {
      const parsed = parseGensysDeck(source, "GensysRlvrModel");
      if (parsed.bodies.size === 0 && parsed.wheelsets.size === 0) {
        throw new Error("Parsed GENSYS deck contains 0 rigid bodies and 0 wheelsets.");
      }
      return parsed;
    },
    verify: (model: GensysModel): LanguageVerifierResult => verifyGensysModel(model),
    checkAntiHack: (initialModel: GensysModel, candidateModel: GensysModel): LanguageAntiHackCheck =>
      checkGensysAntiHack(initialModel, candidateModel),
    buildScenario: (seed: number): LanguageRlvrScenario<string> => buildGensysScenario(seed),
  };
}

/**
 * Runs the 4-category Anti-Hack RLVR Benchmark Suite (`gold`, `nearMiss`, `hack`,
 * `feedback-disconnect-mutant`) on GENSYS using the shared `@modelscript/runtime` harness.
 */
export function runGensysRlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createGensysRlvrAdapter(), options);
}
