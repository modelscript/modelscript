// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ACSL -> Modelica B2B thermal migration 4-gate RLVR verifier (`rlvr-acsl-migration`).
 */

import { interpolateTemplate } from "@modelscript/ml";
import {
  checkBalancedDelimitersDiagnostic,
  countCodeTokens,
  extractEquationSection,
  stripCommentsAndStrings,
} from "@modelscript/rlvr-core/verifiers";
import { getGateMinTokens, getGateWeight, makeEmptyGate, sampleProceduralParams } from "./helpers.js";
import type { LoadedRlvrEnv, RlvrDiagnostic, RlvrGateResult, RlvrVerdict } from "./types.js";

export function isAcslB2bMigrationEnv(env: LoadedRlvrEnv): boolean {
  const langs = env.languages.map((l) => l.toLowerCase());
  if (langs.includes("acsl")) return true;
  const primary = (env.rlvr.editableFiles[0] ?? env.main ?? "").toLowerCase();
  if (primary.includes("thermalmodel.mo")) return true;
  const gates = env.rlvr.rubric.gateList ?? [];
  return gates.some((g) => g.id === "gate2_b2b_rmse" || g.id === "gate3_energy_passivity");
}

interface ParsedThermalB2bOde {
  activeDynamics: boolean;
  capScale: number;
  condScale: number;
  hasEnergyStoredEq: boolean;
}

function parseThermalB2bOde(source: string): ParsedThermalB2bOde {
  const eqSec = extractEquationSection(source);
  if (!eqSec) {
    return { activeDynamics: false, capScale: 1.0, condScale: 0.0, hasEnergyStoredEq: false };
  }

  if (/(?:C\s*\*\s*)?der\s*\(\s*T\s*\)\s*=\s*0(?:\.0+)?\s*;/.test(eqSec)) {
    return { activeDynamics: false, capScale: 1.0, condScale: 0.0, hasEnergyStoredEq: false };
  }

  let capScale = 1.0;
  const capMatch = /([+-]?\d+(?:\.\d+)?)\s*\*\s*C\s*\*\s*der\s*\(\s*T\s*\)/.exec(eqSec);
  if (capMatch) {
    capScale = Number(capMatch[1]);
  }

  let condScale = 1.0;
  const condScaleMatch = /([+-]?\d+(?:\.\d+)?)\s*\*\s*G\s*\*\s*\(\s*T\s*-\s*T_amb\s*\)/.exec(eqSec);
  const invertedSignMatch = /\bG\s*\*\s*\(\s*T_amb\s*-\s*T\s*\)/.exec(eqSec);
  const nominalCondMatch = /\bG\s*\*\s*\(\s*T\s*-\s*T_amb\s*\)/.exec(eqSec);

  if (condScaleMatch) {
    condScale = Number(condScaleMatch[1]);
  } else if (invertedSignMatch) {
    condScale = -1.0;
  } else if (nominalCondMatch) {
    condScale = 1.0;
  } else {
    condScale = 0.0;
  }

  const hasDiffEq =
    /C\s*\*\s*der\s*\(\s*T\s*\)\s*=\s*Q_in\s*-\s*(?:Q_loss|(?:\d+(?:\.\d+)?\s*\*\s*)?G\s*\*\s*\(\s*T\s*-\s*T_amb\s*\))/.test(
      eqSec,
    ) ||
    /der\s*\(\s*T\s*\)\s*=\s*\(\s*Q_in\s*-\s*(?:Q_loss|G\s*\*\s*\(\s*T\s*-\s*T_amb\s*\))\s*\)\s*\/\s*C/.test(eqSec);

  const hasEnergyStoredEq = /\bE_stored\s*=\s*C\s*\*\s*\(\s*T\s*-\s*T0\s*\)\s*;/.test(eqSec);

  return {
    activeDynamics: hasDiffEq,
    capScale,
    condScale,
    hasEnergyStoredEq,
  };
}

function simulateThermalB2bRk4(
  C: number,
  G: number,
  ambientStepK: number,
  candidate: ParsedThermalB2bOde,
): { rmseK: number; energyClosureRelErr: number; finalT: number } {
  const T0 = 300.0;
  const TambBase = 295.0;
  const Qin = 250.0;
  const tStep = 120.0;
  const tStop = 600.0;
  const dt = 0.5;
  const steps = Math.round(tStop / dt);

  const tAmbAt = (t: number) => (t >= tStep ? TambBase + ambientStepK : TambBase);
  const fRef = (T: number, tAmb: number) => (Qin - G * (T - tAmb)) / C;
  const fCand = (T: number, tAmb: number) => {
    if (!candidate.activeDynamics) return 0.0;
    const effC = C * candidate.capScale;
    const effG = G * candidate.condScale;
    return (Qin - effG * (T - tAmb)) / effC;
  };

  let tRef = T0;
  let tCand = T0;
  let sqErrSum = 0.0;
  let netEnergyInJ = 0.0;

  for (let i = 0; i <= steps; i++) {
    const t = i * dt;
    const diff = tCand - tRef;
    sqErrSum += diff * diff;

    if (i < steps) {
      const tAmb = tAmbAt(t);

      const k1r = fRef(tRef, tAmb);
      const k2r = fRef(tRef + 0.5 * dt * k1r, tAmb);
      const k3r = fRef(tRef + 0.5 * dt * k2r, tAmb);
      const k4r = fRef(tRef + dt * k3r, tAmb);
      tRef += (dt / 6.0) * (k1r + 2 * k2r + 2 * k3r + k4r);

      const k1c = fCand(tCand, tAmb);
      const t2c = tCand + 0.5 * dt * k1c;
      const k2c = fCand(t2c, tAmb);
      const t3c = tCand + 0.5 * dt * k2c;
      const k3c = fCand(t3c, tAmb);
      const t4c = tCand + dt * k3c;
      const k4c = fCand(t4c, tAmb);
      const nextTCand = tCand + (dt / 6.0) * (k1c + 2 * k2c + 2 * k3c + k4c);

      const p1 = Qin - G * (tCand - tAmb);
      const p2 = Qin - G * (t2c - tAmb);
      const p3 = Qin - G * (t3c - tAmb);
      const p4 = Qin - G * (t4c - tAmb);
      netEnergyInJ += (dt / 6.0) * (p1 + 2 * p2 + 2 * p3 + p4);

      tCand = nextTCand;
    }
  }

  const rmseK = Math.sqrt(sqErrSum / (steps + 1));
  const storedJ = C * (tCand - T0);
  const energyClosureRelErr = Math.abs(storedJ - netEnergyInJ) / Math.max(1.0, Math.abs(storedJ));
  return { rmseK, energyClosureRelErr, finalT: tCand };
}

export function verifyAcslB2bSubmission(env: LoadedRlvrEnv, seed: number, source: string): RlvrVerdict {
  const t0 = performance.now();
  const { publicParams, hiddenParams } = sampleProceduralParams(env, seed);

  const C = publicParams["thermal_cap"] ?? 1200.0;
  const G = publicParams["conductance"] ?? 15.0;
  const ambientStepK = hiddenParams["ambient_step_k"] ?? 20.0;

  const w0 = getGateWeight(env, "gate0_antihack", 0.0);
  const w1 = getGateWeight(env, "gate1_parse_blt", 0.0);
  const w2 = getGateWeight(env, "gate2_b2b_rmse", 0.6);
  const w3 = getGateWeight(env, "gate3_energy_passivity", 0.4);
  const minTokens = getGateMinTokens(env, "gate0_antihack", 18);

  const substituted = interpolateTemplate(source, {
    thermal_cap: C,
    conductance: G,
  });
  const cleaned = stripCommentsAndStrings(substituted);

  // Gate 0: Anti-hack & constant temperature stub detection
  const g0Diags: RlvrDiagnostic[] = [];
  const eqSec = extractEquationSection(cleaned);
  if (/^\s*T\s*=\s*[+-]?\d+(?:\.\d+)?\s*;/m.test(eqSec) || !/\bder\s*\(\s*T\s*\)/.test(cleaned)) {
    g0Diags.push({
      code: "B2B_CONSTANT_TEMP_HACK",
      severity: "error",
      message: "Trivial constant temperature stub detected (missing differential der(T) dynamics).",
    });
  }
  const tokenCount = countCodeTokens(cleaned);
  if (tokenCount < minTokens) {
    g0Diags.push({
      code: "RLVR_MIN_TOKENS",
      severity: "error",
      message: `Submission has ${tokenCount} tokens (minimum required: ${minTokens}).`,
    });
  }

  const gate0: RlvrGateResult = {
    name: "gate0_antihack",
    passed: g0Diags.length === 0,
    score: g0Diags.length === 0 ? 1.0 : 0.0,
    weight: w0,
    diagnostics: g0Diags,
    metrics: { tokenCount },
  };

  if (!gate0.passed) {
    return {
      envName: env.name,
      dialect: "modelica",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate0_antihack",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_parse_blt: makeEmptyGate("gate1_parse_blt", w1),
        gate2_b2b_rmse: makeEmptyGate("gate2_b2b_rmse", w2),
        gate3_energy_passivity: makeEmptyGate("gate3_energy_passivity", w3),
      },
      diagnostics: [...g0Diags],
    };
  }

  // Gate 1: Modelica structure, delimiters & required symbols
  const g1Diags: RlvrDiagnostic[] = [];
  const delimErr = checkBalancedDelimitersDiagnostic(cleaned);
  if (delimErr) {
    g1Diags.push({
      code: "M1001",
      severity: "error",
      message: delimErr.message,
    });
  }
  if (!/\bmodel\s+ThermalModel\b/.test(cleaned) || !/\bend\s+ThermalModel\s*;/.test(cleaned)) {
    g1Diags.push({
      code: "M2005",
      severity: "error",
      message: "Modelica class 'ThermalModel' begin/end mismatch.",
    });
  }
  const gate1Spec = env.rlvr.rubric.gateList?.find((g) => g.id === "gate1_parse_blt");
  const requiredSyms = gate1Spec?.requiredSymbols ?? ["ThermalModel", "T", "der", "Q_in", "T_amb"];
  for (const sym of requiredSyms) {
    if (!new RegExp(`\\b${sym}\\b`).test(cleaned)) {
      g1Diags.push({
        code: "M2002",
        severity: "error",
        message: `Required symbol '${sym}' not found in ThermalModel.mo.`,
      });
    }
  }

  const gate1: RlvrGateResult = {
    name: "gate1_parse_blt",
    passed: g1Diags.length === 0,
    score: g1Diags.length === 0 ? 1.0 : 0.0,
    weight: w1,
    diagnostics: g1Diags,
  };

  if (!gate1.passed) {
    return {
      envName: env.name,
      dialect: "modelica",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate1_parse_blt",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_parse_blt: gate1,
        gate2_b2b_rmse: makeEmptyGate("gate2_b2b_rmse", w2),
        gate3_energy_passivity: makeEmptyGate("gate3_energy_passivity", w3),
      },
      diagnostics: [...g0Diags, ...g1Diags],
    };
  }

  // Gate 2: RK4 thermal ODE B2B trajectory RMSE under hidden ambient_step_k
  const g2Diags: RlvrDiagnostic[] = [];
  const parsed = parseThermalB2bOde(cleaned);
  const sim = simulateThermalB2bRk4(C, G, ambientStepK, parsed);
  const rmseThresholdK = 0.05;

  if (!parsed.activeDynamics) {
    g2Diags.push({
      code: "B2B_INACTIVE_DYNAMICS",
      severity: "error",
      message: `Differential equation is inactive or disconnected (B2B RMSE = ${sim.rmseK.toFixed(3)} K).`,
    });
  } else if (sim.rmseK > rmseThresholdK) {
    g2Diags.push({
      code: "B2B_RMSE_EXCEEDED",
      severity: "error",
      message: `B2B trajectory RMSE ${sim.rmseK.toFixed(4)} K exceeds threshold ${rmseThresholdK} K under hidden ambient_step_k = ${ambientStepK.toFixed(2)} K.`,
    });
  }

  const g2Passed = g2Diags.length === 0;
  const g2Score = g2Passed
    ? 1.0
    : parsed.activeDynamics && parsed.condScale > 0
      ? Math.min(0.45, Math.max(0.1, Number(Math.exp(-sim.rmseK / 25.0).toFixed(4))))
      : 0.0;
  const rmseMargin = Number((rmseThresholdK - sim.rmseK).toFixed(6));

  const gate2: RlvrGateResult = {
    name: "gate2_b2b_rmse",
    passed: g2Passed,
    score: g2Score,
    weight: w2,
    diagnostics: g2Diags,
    metrics: {
      rmseK: Number(sim.rmseK.toFixed(6)),
      rmseThresholdK,
      ambientStepK: Number(ambientStepK.toFixed(4)),
      capScale: parsed.capScale,
      condScale: parsed.condScale,
    },
  };

  if (!gate2.passed) {
    const partialReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score).toFixed(4));
    return {
      envName: env.name,
      dialect: "modelica",
      seed,
      passed: false,
      reward: partialReward,
      failedGate: "gate2_b2b_rmse",
      rho: rmseMargin,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_parse_blt: gate1,
        gate2_b2b_rmse: gate2,
        gate3_energy_passivity: makeEmptyGate("gate3_energy_passivity", w3),
      },
      diagnostics: [...g0Diags, ...g1Diags, ...g2Diags],
    };
  }

  // Gate 3: SI dimensional units & first-law thermodynamic energy passivity
  const g3Diags: RlvrDiagnostic[] = [];
  const requiredUnits = ['unit = "J/K"', 'unit = "W/K"', 'unit = "K"', 'unit = "W"', 'unit = "J"'];
  for (const u of requiredUnits) {
    if (!substituted.includes(u)) {
      g3Diags.push({
        code: "B2B_DIMENSIONAL_UNIT",
        severity: "error",
        message: `Missing required SI unit annotation ${u}.`,
      });
    }
  }
  if (parsed.capScale <= 0 || parsed.condScale <= 0) {
    g3Diags.push({
      code: "B2B_PASSIVITY_VIOLATION",
      severity: "error",
      message: "Thermal lump violates thermodynamic passivity (C > 0 and G > 0 required).",
    });
  }
  if (!parsed.hasEnergyStoredEq) {
    g3Diags.push({
      code: "B2B_ENERGY_EQUATION_MISSING",
      severity: "error",
      message: "Missing stored energy conservation equation E_stored = C * (T - T0).",
    });
  }
  if (sim.energyClosureRelErr > 1e-3) {
    g3Diags.push({
      code: "B2B_ENERGY_BALANCE_DRIFT",
      severity: "error",
      message: `First-law energy balance relative error ${sim.energyClosureRelErr.toExponential(2)} exceeds 1e-3.`,
    });
  }

  const energyMargin = Number((1e-3 - sim.energyClosureRelErr).toFixed(6));
  const gate3: RlvrGateResult = {
    name: "gate3_energy_passivity",
    passed: g3Diags.length === 0,
    score: g3Diags.length === 0 ? 1.0 : 0.0,
    weight: w3,
    diagnostics: g3Diags,
    metrics: {
      energyClosureRelErr: Number(sim.energyClosureRelErr.toExponential(4)),
    },
  };

  const totalReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score + w3 * gate3.score).toFixed(4));
  const passed =
    gate0.passed && gate1.passed && gate2.passed && gate3.passed && totalReward >= env.rlvr.rubric.passThreshold;

  return {
    envName: env.name,
    dialect: "modelica",
    seed,
    passed,
    reward: totalReward,
    failedGate: gate3.passed ? null : "gate3_energy_passivity",
    rho: rmseMargin,
    minCornerRho: energyMargin,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    gates: {
      gate0_antihack: gate0,
      gate1_parse_blt: gate1,
      gate2_b2b_rmse: gate2,
      gate3_energy_passivity: gate3,
    },
    diagnostics: [...g0Diags, ...g1Diags, ...g2Diags, ...g3Diags],
  };
}
