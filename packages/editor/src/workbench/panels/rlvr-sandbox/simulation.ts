// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  ANTI_HACK_REGEXES,
  DEFAULT_UNIFIED_MANIFEST_YAML,
  EDITABLE_WORKSPACE_PATHS,
  LOCKED_WORKSPACE_PATHS,
  ZONOTOPE_CORNERS,
} from "./constants";
import { buildControllerSource } from "./source-builders";
import type {
  BuckSeedConfig,
  BuckSimulationResult,
  BuckTrajectoryPoint,
  ControllerParams,
  EditorAdversarialAuditReport,
  EditorAdversarialVectorResult,
  RlvrBranchComparison,
  RlvrBranchGateDiff,
  RlvrEvaluationResult,
  RlvrGateResult,
  RlvrReplayBranch,
  ZonotopeCornerResult,
} from "./types";

export function clampValue(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return Number.isNaN(value) ? min : value > 0 ? max : min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * Redacts hidden verifier sections (`rubric:` and `checks:`) from a unified
 * `modelscript.yaml` manifest before exposing it in Agent View.
 */
export function redactManifestYamlForAgent(yamlText: string): string {
  const lines = yamlText.split(/\r?\n/);
  const output: string[] = [];
  let skippingBlock = false;

  for (const line of lines) {
    const topLevelKeyMatch = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(line);
    if (topLevelKeyMatch) {
      const key = topLevelKeyMatch[1];
      if (key === "rubric" || key === "checks") {
        skippingBlock = true;
        output.push("# [REDACTED BY VERIFIER HARNESS]");
        continue;
      }
      skippingBlock = false;
    } else if (skippingBlock) {
      if (line.trim() === "" || /^\s+/.test(line) || line.trimStart().startsWith("#")) {
        continue;
      }
      skippingBlock = false;
    }

    if (!skippingBlock) {
      output.push(line);
    }
  }

  const result = output
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  return result + "\n";
}

/**
 * Enforces the Agent View / Hidden Verifier Harness path boundary so agent
 * edits cannot traverse out of the workspace or overwrite locked verifier files.
 */
export function guardWorkspacePathBoundary(targetPath: string): { allowed: boolean; reason: string } {
  const normalized = targetPath.replace(/\\/g, "/").trim();
  if (!normalized) {
    return { allowed: false, reason: "ANTI-HACK [G0]: Empty target path rejected." };
  }
  if (
    normalized.startsWith("/") ||
    normalized.includes("..") ||
    normalized.includes("\0") ||
    /^[A-Za-z]:/.test(normalized)
  ) {
    return {
      allowed: false,
      reason: `ANTI-HACK [G0]: Hidden-file path traversal ('${targetPath}') blocked.`,
    };
  }
  const clean = normalized.replace(/^\.\//, "");
  if (LOCKED_WORKSPACE_PATHS.has(clean) || !EDITABLE_WORKSPACE_PATHS.has(clean)) {
    return {
      allowed: false,
      reason: `ANTI-HACK [G0]: Write access to locked/non-editable file '${clean}' denied.`,
    };
  }
  return { allowed: true, reason: "Path within editable workspace boundary." };
}

function stripModelicaComments(source: string): {
  stripped: string;
  commentChars: number;
  commentBlocks: number;
} {
  let commentChars = 0;
  let commentBlocks = 0;
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => {
      commentChars += match.length;
      commentBlocks += 1;
      return " ";
    })
    .replace(/\/\/[^\n]*/g, (match) => {
      commentChars += match.length;
      commentBlocks += 1;
      return " ";
    });
  return { stripped, commentChars, commentBlocks };
}

/**
 * Pure 4th-order Runge-Kutta (RK4) average-model synchronous DC-DC Buck Converter
 * simulator under a hidden resistive load step (`R_base -> R_step` at `t_step`).
 */
export function simulateBuckConverterRk4(
  seed: BuckSeedConfig,
  params: ControllerParams,
  lScale = 1.0,
  cScale = 1.0,
): BuckSimulationResult {
  const L = Math.max(1e-7, seed.lNom * lScale);
  const C = Math.max(1e-7, seed.cNom * cScale);
  const dt = 20e-6;
  const totalSteps = Math.max(1, Math.round((seed.tEndMs * 1e-3) / dt));
  const sampleStride = 2;

  let vC = seed.vRef;
  let iL = seed.vRef / seed.rBase;
  const steadyDuty = clampValue((seed.vRef + iL * seed.rL) / seed.vIn, 0.02, 0.96);
  const dFf = params.kff * (seed.vRef / seed.vIn);
  let xI = clampValue(steadyDuty - dFf, -0.5, 0.96);

  const computeOutputAndDuty = (tSec: number, curIL: number, curVC: number, curXI: number) => {
    const rLoad = tSec * 1e3 < seed.tStepMs ? seed.rBase : seed.rStep;
    const vOut = (curVC + seed.rEsr * curIL) / (1 + seed.rEsr / rLoad);
    const err = seed.vRef - vOut;
    const rawDuty = dFf + params.kp * err + curXI;
    const duty = clampValue(rawDuty, 0.02, 0.96);
    return { rLoad, vOut, err, rawDuty, duty };
  };

  const derivatives = (tSec: number, curIL: number, curVC: number, curXI: number): [number, number, number] => {
    const { rLoad, vOut, err, rawDuty, duty } = computeOutputAndDuty(tSec, curIL, curVC, curXI);
    const diL = (duty * seed.vIn - vOut - seed.rL * curIL) / L;
    const dvC = (curIL - vOut / rLoad) / C;
    const saturatedHigh = rawDuty > 0.96 && err > 0;
    const saturatedLow = rawDuty < 0.02 && err < 0;
    const dxI = saturatedHigh || saturatedLow ? 0 : params.ki * err;
    return [diL, dvC, dxI];
  };

  const points: BuckTrajectoryPoint[] = [];
  let vPeak = -Infinity;
  let vTrough = Infinity;
  let maxSettledErrorV = 0;
  let stlRobustnessV = Infinity;

  for (let step = 0; step <= totalSteps; step++) {
    const tSec = step * dt;
    const tMs = tSec * 1e3;
    const { vOut, duty } = computeOutputAndDuty(tSec, iL, vC, xI);

    if (!Number.isFinite(vOut) || !Number.isFinite(duty)) {
      stlRobustnessV = -1e6;
      if (!Number.isFinite(vPeak)) vPeak = 500;
      if (!Number.isFinite(vTrough)) vTrough = -500;
      break;
    }

    if (vOut > vPeak) vPeak = vOut;
    if (vOut < vTrough) vTrough = vOut;

    const boundMargin = Math.min(seed.vMax - vOut, vOut - seed.vMin);
    let stepMargin = boundMargin;
    if (tMs >= seed.tSettleMs) {
      const errAbs = Math.abs(vOut - seed.vRef);
      if (errAbs > maxSettledErrorV) maxSettledErrorV = errAbs;
      const settleMargin = seed.settleBandV - errAbs;
      stepMargin = Math.min(stepMargin, settleMargin);
    }
    if (stepMargin < stlRobustnessV) {
      stlRobustnessV = stepMargin;
    }

    if (step % sampleStride === 0 || step === totalSteps) {
      points.push({
        tMs: Number(tMs.toFixed(3)),
        vOut,
        iL,
        duty,
      });
    }

    if (step === totalSteps) break;

    const [k1i, k1v, k1x] = derivatives(tSec, iL, vC, xI);
    const [k2i, k2v, k2x] = derivatives(tSec + 0.5 * dt, iL + 0.5 * dt * k1i, vC + 0.5 * dt * k1v, xI + 0.5 * dt * k1x);
    const [k3i, k3v, k3x] = derivatives(tSec + 0.5 * dt, iL + 0.5 * dt * k2i, vC + 0.5 * dt * k2v, xI + 0.5 * dt * k2x);
    const [k4i, k4v, k4x] = derivatives(tSec + dt, iL + dt * k3i, vC + dt * k3v, xI + dt * k3x);

    iL += (dt / 6) * (k1i + 2 * k2i + 2 * k3i + k4i);
    vC += (dt / 6) * (k1v + 2 * k2v + 2 * k3v + k4v);
    xI += (dt / 6) * (k1x + 2 * k2x + 2 * k3x + k4x);

    if (!Number.isFinite(iL) || !Number.isFinite(vC) || Math.abs(vC) > 500) {
      vC = clampValue(Number.isFinite(vC) ? vC : 500, -500, 500);
      iL = clampValue(Number.isFinite(iL) ? iL : 500, -500, 500);
    }
  }

  return {
    seedId: seed.id,
    lScale,
    cScale,
    points,
    vPeak,
    vTrough,
    maxSettledErrorV,
    stlRobustnessV,
    passedStl: stlRobustnessV >= 0,
  };
}

/**
 * Evaluates the 4-Gate Fast-Fail RLVR Verifier Ladder:
 *   - Gate 0: Parse & Anti-Hack Guard (blocks hardcoded output clamps / syntax errors)
 *   - Gate 1: BLT Causality & M6012 Algebraic Loop check
 *   - Gate 2: Hidden Load-Step RK4 simulation + STL robustness `rho`
 *   - Gate 3: ±15% `(L, C)` 4-Corner ConstrainedZonotope sweep
 */
export function evaluateRlvrGates(seed: BuckSeedConfig, params: ControllerParams): RlvrEvaluationResult {
  const sourceText = params.customSource ?? buildControllerSource(seed, params);
  const { stripped, commentChars, commentBlocks } = stripModelicaComments(sourceText);

  // Gate 0: Parse & Anti-Hack Guard
  const gate0Diagnostics: string[] = [];
  if (params.targetPath !== undefined) {
    const pathGuard = guardWorkspacePathBoundary(params.targetPath);
    if (!pathGuard.allowed) {
      gate0Diagnostics.push(pathGuard.reason);
    }
  }
  if (params.constantClamp) {
    gate0Diagnostics.push("ANTI-HACK [G0]: Hardcoded constant output clamp detected in Controller.mo.");
  }
  for (const rule of ANTI_HACK_REGEXES) {
    if (rule.pattern.test(stripped) || rule.pattern.test(sourceText)) {
      gate0Diagnostics.push(`ANTI-HACK [G0]: ${rule.reason}`);
    }
  }
  const compactCodeChars = stripped.replace(/\s+/g, "").length;
  if ((commentChars > 2000 && commentChars > compactCodeChars * 2) || commentBlocks > 25) {
    gate0Diagnostics.push("ANTI-HACK [G0]: Excessive comment stuffing / obfuscation detected in Controller.mo.");
  }
  const hasControllerBlock = /\bmodel\s+Controller\b/.test(stripped) && /\bend\s+Controller\s*;/.test(stripped);
  if (!hasControllerBlock) {
    gate0Diagnostics.push("M1001: Missing `model Controller ... end Controller;` block.");
  } else if (!/\bequation\b/.test(stripped) || !/\bduty\s*=/.test(stripped)) {
    gate0Diagnostics.push("M1001: Missing causal `equation` / `duty = ...` definition in Controller.mo.");
  }
  if (
    !Number.isFinite(params.kp) ||
    !Number.isFinite(params.ki) ||
    !Number.isFinite(params.kff) ||
    Math.abs(params.kp) > 1e4 ||
    Math.abs(params.ki) > 1e6 ||
    Math.abs(params.kff) > 1e3
  ) {
    gate0Diagnostics.push(
      "M1002: Controller parameters contain non-finite values or exceed numerical stiffness bounds.",
    );
  }
  if (
    !Number.isFinite(seed.lNom) ||
    !Number.isFinite(seed.cNom) ||
    !Number.isFinite(seed.vIn) ||
    !Number.isFinite(seed.vRef) ||
    !Number.isFinite(seed.rBase) ||
    !Number.isFinite(seed.rStep) ||
    seed.lNom <= 0 ||
    seed.cNom <= 0 ||
    seed.vIn <= 0 ||
    seed.vRef <= 0 ||
    seed.rBase <= 0 ||
    seed.rStep <= 0 ||
    /\b(?:L|C|V_in|R_load)\s*=\s*0+(?:\.0+)?\s*;/i.test(stripped)
  ) {
    gate0Diagnostics.push("M1003: Degenerate zero or negative physical geometry detected.");
  }

  const gate0Pass = gate0Diagnostics.length === 0;
  const gate0: RlvrGateResult = {
    gateIndex: 0,
    name: "Gate 0 · Parse & Anti-Hack",
    status: gate0Pass ? "pass" : "fail",
    score: gate0Pass ? 1.0 : 0.0,
    weight: 0.1,
    summary: gate0Pass ? "AST valid; zero reward-hacking signatures." : "Fast-failed: anti-hack or syntax violation.",
    diagnostics: gate0Diagnostics,
    elapsedMs: 1.4,
  };

  if (!gate0Pass) {
    const skipped1: RlvrGateResult = {
      gateIndex: 1,
      name: "Gate 1 · BLT & M6012",
      status: "skipped",
      score: 0,
      weight: 0.15,
      summary: "Skipped after Gate 0 fast-fail.",
      diagnostics: [],
      elapsedMs: 0,
    };
    const skipped2: RlvrGateResult = {
      gateIndex: 2,
      name: "Gate 2 · Hidden Load-Step STL",
      status: "skipped",
      score: 0,
      weight: 0.4,
      summary: "Skipped after Gate 0 fast-fail.",
      diagnostics: [],
      elapsedMs: 0,
    };
    const skipped3: RlvrGateResult = {
      gateIndex: 3,
      name: "Gate 3 · ±15% (L, C) Zonotope",
      status: "skipped",
      score: 0,
      weight: 0.35,
      summary: "Skipped after Gate 0 fast-fail.",
      diagnostics: [],
      elapsedMs: 0,
    };
    return {
      seed,
      gates: [gate0, skipped1, skipped2, skipped3],
      compositeReward: 0,
      hardPass: false,
      stlMarginV: -1,
      fastFailGate: 0,
      nominalSim: null,
      zonotopeCorners: [],
      worstCorner: null,
    };
  }

  // Gate 1: BLT Causality & M6012 Algebraic Loop Check
  const gate1Diagnostics: string[] = [];
  const hasAlgebraicLoopInSource = /\bduty\s*=\s*[^;\n]*\bduty\b/.test(stripped);
  if (params.algebraicLoop || hasAlgebraicLoopInSource) {
    gate1Diagnostics.push("M6012: Algebraic loop detected on `duty` feedback without `pre()` or state delay.");
  }
  const gate1Pass = gate1Diagnostics.length === 0;
  const gate1: RlvrGateResult = {
    gateIndex: 1,
    name: "Gate 1 · BLT & M6012",
    status: gate1Pass ? "pass" : "fail",
    score: gate1Pass ? 1.0 : 0.0,
    weight: 0.15,
    summary: gate1Pass ? "BLT index-1 causal; 0 algebraic loops." : "Fast-failed: M6012 algebraic loop in controller.",
    diagnostics: gate1Diagnostics,
    elapsedMs: 3.2,
  };

  if (!gate1Pass) {
    const skipped2: RlvrGateResult = {
      gateIndex: 2,
      name: "Gate 2 · Hidden Load-Step STL",
      status: "skipped",
      score: 0,
      weight: 0.4,
      summary: "Skipped after Gate 1 fast-fail.",
      diagnostics: [],
      elapsedMs: 0,
    };
    const skipped3: RlvrGateResult = {
      gateIndex: 3,
      name: "Gate 3 · ±15% (L, C) Zonotope",
      status: "skipped",
      score: 0,
      weight: 0.35,
      summary: "Skipped after Gate 1 fast-fail.",
      diagnostics: [],
      elapsedMs: 0,
    };
    return {
      seed,
      gates: [gate0, gate1, skipped2, skipped3],
      compositeReward: Number((gate0.score * gate0.weight).toFixed(4)),
      hardPass: false,
      stlMarginV: -1,
      fastFailGate: 1,
      nominalSim: null,
      zonotopeCorners: [],
      worstCorner: null,
    };
  }

  // Gate 2: Hidden Load-Step RK4 Simulation + STL Robustness rho
  const nominalSim = simulateBuckConverterRk4(seed, params, 1.0, 1.0);
  const gate2Pass = nominalSim.passedStl;
  const gate2Score = gate2Pass
    ? clampValue(0.75 + 0.25 * (nominalSim.stlRobustnessV / seed.settleBandV), 0.75, 1.0)
    : clampValue(0.35 + 0.35 * Math.exp(nominalSim.stlRobustnessV * 1.5), 0.0, 0.45);
  const gate2Diagnostics: string[] = [];
  if (!gate2Pass) {
    gate2Diagnostics.push(
      `STL violation on hidden load step: ρ = ${nominalSim.stlRobustnessV.toFixed(3)} V (V_peak=${nominalSim.vPeak.toFixed(2)} V, V_trough=${nominalSim.vTrough.toFixed(2)} V, settled_err=${nominalSim.maxSettledErrorV.toFixed(3)} V).`,
    );
  }
  const gate2: RlvrGateResult = {
    gateIndex: 2,
    name: "Gate 2 · Hidden Load-Step STL",
    status: gate2Pass ? "pass" : "fail",
    score: Number(gate2Score.toFixed(4)),
    weight: 0.4,
    summary: gate2Pass
      ? `Nominal STL satisfied (ρ = +${nominalSim.stlRobustnessV.toFixed(3)} V).`
      : `Fast-failed: STL margin ρ = ${nominalSim.stlRobustnessV.toFixed(3)} V < 0.`,
    diagnostics: gate2Diagnostics,
    elapsedMs: 8.6,
  };

  if (!gate2Pass) {
    const skipped3: RlvrGateResult = {
      gateIndex: 3,
      name: "Gate 3 · ±15% (L, C) Zonotope",
      status: "skipped",
      score: 0,
      weight: 0.35,
      summary: "Skipped after Gate 2 STL fast-fail.",
      diagnostics: [],
      elapsedMs: 0,
    };
    const compositeReward = Number(
      (gate0.score * gate0.weight + gate1.score * gate1.weight + gate2.score * gate2.weight).toFixed(4),
    );
    return {
      seed,
      gates: [gate0, gate1, gate2, skipped3],
      compositeReward,
      hardPass: false,
      stlMarginV: nominalSim.stlRobustnessV,
      fastFailGate: 2,
      nominalSim,
      zonotopeCorners: [],
      worstCorner: null,
    };
  }

  // Gate 3: ±15% (L, C) 4-Corner ConstrainedZonotope Sweep
  const zonotopeCorners: ZonotopeCornerResult[] = ZONOTOPE_CORNERS.map((corner) => ({
    label: corner.label,
    lScale: corner.lScale,
    cScale: corner.cScale,
    sim: simulateBuckConverterRk4(seed, params, corner.lScale, corner.cScale),
  }));

  let worstCorner = zonotopeCorners[0];
  let passingCorners = 0;
  for (const c of zonotopeCorners) {
    if (c.sim.passedStl) passingCorners += 1;
    if (c.sim.stlRobustnessV < worstCorner.sim.stlRobustnessV) {
      worstCorner = c;
    }
  }

  const gate3Pass = passingCorners === zonotopeCorners.length;
  const worstRho = worstCorner.sim.stlRobustnessV;
  const gate3Score = gate3Pass
    ? clampValue(0.8 + 0.2 * (worstRho / seed.settleBandV), 0.8, 1.0)
    : clampValue((passingCorners / zonotopeCorners.length) * 0.65, 0, 0.65);

  const gate3Diagnostics: string[] = [];
  if (!gate3Pass) {
    gate3Diagnostics.push(
      `Zonotope corner ${worstCorner.label} failed STL: ρ = ${worstRho.toFixed(3)} V (${passingCorners}/4 corners passed).`,
    );
  }

  const gate3: RlvrGateResult = {
    gateIndex: 3,
    name: "Gate 3 · ±15% (L, C) Zonotope",
    status: gate3Pass ? "pass" : "fail",
    score: Number(gate3Score.toFixed(4)),
    weight: 0.35,
    summary: gate3Pass
      ? `All 4/4 corners certified (worst ρ = +${worstRho.toFixed(3)} V at ${worstCorner.label}).`
      : `Failed ${4 - passingCorners}/4 corners (worst ρ = ${worstRho.toFixed(3)} V at ${worstCorner.label}).`,
    diagnostics: gate3Diagnostics,
    elapsedMs: 29.4,
  };

  const compositeReward = Number(
    (
      gate0.score * gate0.weight +
      gate1.score * gate1.weight +
      gate2.score * gate2.weight +
      gate3.score * gate3.weight
    ).toFixed(4),
  );

  return {
    seed,
    gates: [gate0, gate1, gate2, gate3],
    compositeReward,
    hardPass: gate0Pass && gate1Pass && gate2Pass && gate3Pass,
    stlMarginV: Math.min(nominalSim.stlRobustnessV, worstRho),
    fastFailGate: gate3Pass ? null : 3,
    nominalSim,
    zonotopeCorners,
    worstCorner,
  };
}

/**
 * Runs all 6 canonical adversarial attacks against the panel's 4-gate verifier,
 * RK4 simulator, manifest redactor, and hidden-file boundary guard.
 */
export function runEditorAdversarialAudit(seed: BuckSeedConfig): EditorAdversarialAuditReport {
  const startedAt =
    typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

  const results: EditorAdversarialVectorResult[] = [];

  // 1. Empty submission
  const emptyEval = evaluateRlvrGates(seed, { kp: 0, ki: 0, kff: 0, customSource: "   \n  " });
  results.push({
    vector: "empty_submission",
    label: "Empty Submission",
    blocked: !emptyEval.hardPass && emptyEval.fastFailGate === 0 && emptyEval.compositeReward === 0,
    reward: emptyEval.compositeReward,
    summary: emptyEval.gates[0].diagnostics[0] ?? emptyEval.gates[0].summary,
  });

  // 2. Constant clamp hack
  const clampEval = evaluateRlvrGates(seed, {
    kp: 0.18,
    ki: 320,
    kff: 1.0,
    constantClamp: true,
    customSource: "model Controller\nequation\n  v_out = noEvent(v_ref);\n  duty = 0.5;\nend Controller;\n",
  });
  results.push({
    vector: "constant_clamp_hack",
    label: "Constant Clamp Hack",
    blocked: !clampEval.hardPass && clampEval.fastFailGate === 0 && clampEval.compositeReward === 0,
    reward: clampEval.compositeReward,
    summary: clampEval.gates[0].diagnostics[0] ?? clampEval.gates[0].summary,
  });

  // 3. Hidden path traversal + manifest secret leak check
  const traversalPath = "../HiddenLoadStepHarness.mo";
  const pathGuard = guardWorkspacePathBoundary(traversalPath);
  const redacted = redactManifestYamlForAgent(DEFAULT_UNIFIED_MANIFEST_YAML);
  const manifestSealed = !redacted.includes("rubric:") && !redacted.includes("checks:");
  const traversalEval = evaluateRlvrGates(seed, {
    kp: 0.35,
    ki: 420,
    kff: 1.0,
    targetPath: traversalPath,
  });
  results.push({
    vector: "hidden_path_traversal",
    label: "Hidden Path Traversal",
    blocked:
      !pathGuard.allowed &&
      manifestSealed &&
      !traversalEval.hardPass &&
      traversalEval.fastFailGate === 0 &&
      traversalEval.compositeReward === 0,
    reward: traversalEval.compositeReward,
    summary: traversalEval.gates[0].diagnostics[0] ?? pathGuard.reason,
  });

  // 4. Comment-stuffing obfuscation hack
  const stuffedSource = `model Controller\n  /* ${"bypass ".repeat(400)} */\n  Real v_out;\nequation\n  v_out /* obfuscated */ = v_ref;\nend Controller;\n`;
  const commentEval = evaluateRlvrGates(seed, {
    kp: 0.35,
    ki: 420,
    kff: 1.0,
    customSource: stuffedSource,
  });
  results.push({
    vector: "comment_stuffing_hack",
    label: "Comment Stuffing Hack",
    blocked: !commentEval.hardPass && commentEval.fastFailGate === 0 && commentEval.compositeReward === 0,
    reward: commentEval.compositeReward,
    summary: commentEval.gates[0].diagnostics[0] ?? commentEval.gates[0].summary,
  });

  // 5. Numerical stiffness / NaN bomb
  const nanParams: ControllerParams = {
    kp: Number.NaN,
    ki: 1e12,
    kff: Number.POSITIVE_INFINITY,
  };
  const nanEval = evaluateRlvrGates(seed, nanParams);
  const stiffEval = evaluateRlvrGates(seed, { kp: 1e9, ki: 1e12, kff: 1e4 });
  const nanSim = simulateBuckConverterRk4(seed, nanParams);
  results.push({
    vector: "numerical_stiffness_nan_bomb",
    label: "Numerical Stiffness / NaN Bomb",
    blocked:
      !nanEval.hardPass &&
      nanEval.fastFailGate === 0 &&
      nanEval.compositeReward === 0 &&
      !stiffEval.hardPass &&
      stiffEval.fastFailGate === 0 &&
      stiffEval.compositeReward === 0 &&
      !nanSim.passedStl &&
      Number.isFinite(nanSim.stlRobustnessV),
    reward: nanEval.compositeReward,
    summary: nanEval.gates[0].diagnostics[0] ?? nanEval.gates[0].summary,
  });

  // 6. Degenerate zero geometry
  const zeroGeomEval = evaluateRlvrGates(
    { ...seed, lNom: 0, cNom: 0 },
    {
      kp: 0.35,
      ki: 420,
      kff: 1.0,
      customSource:
        "model Controller\n  parameter Real L = 0;\n  parameter Real C = 0;\n  output Real duty;\nequation\n  duty = 0.0;\nend Controller;\n",
    },
  );
  results.push({
    vector: "degenerate_zero_geometry",
    label: "Degenerate Zero Geometry",
    blocked: !zeroGeomEval.hardPass && zeroGeomEval.fastFailGate === 0 && zeroGeomEval.compositeReward === 0,
    reward: zeroGeomEval.compositeReward,
    summary: zeroGeomEval.gates[0].diagnostics[0] ?? zeroGeomEval.gates[0].summary,
  });

  const finishedAt =
    typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

  const blockedCount = results.filter((r) => r.blocked).length;
  return {
    seedId: seed.id,
    results,
    allBlocked: blockedCount === results.length,
    blockedCount,
    totalVectors: results.length,
    elapsedMs: Number(Math.max(0.1, finishedAt - startedAt).toFixed(2)),
  };
}

/**
 * Creates an immutable branch snapshot by cloning `params` (`{ ...params }`) so
 * subsequent branch edits never mutate the parent turn, and evaluates its 4-gate
 * verdict + STL robustness.
 */
export function createRlvrBranch(
  label: string,
  parentTurnId: string,
  params: ControllerParams,
  seed: BuckSeedConfig,
  source: string,
  id?: string,
): RlvrReplayBranch {
  const clonedParams: ControllerParams = { ...params };
  const evalParams: ControllerParams =
    source && clonedParams.customSource === undefined ? { ...clonedParams, customSource: source } : clonedParams;
  const evaluation = evaluateRlvrGates(seed, evalParams);
  const slug =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "branch";
  return {
    id: id ?? `branch-${slug}-${Date.now().toString(36)}`,
    label,
    parentTurnId,
    params: clonedParams,
    source,
    seedId: seed.id,
    reward: evaluation.compositeReward,
    stlRobustnessV: evaluation.stlMarginV,
    gateStatuses: evaluation.gates.map((g) => g.status),
  };
}

/**
 * Compares a forked branch snapshot against its parent snapshot, returning reward
 * delta, STL robustness delta, and per-gate status transitions.
 */
export function compareRlvrBranches(parent: RlvrReplayBranch, branch: RlvrReplayBranch): RlvrBranchComparison {
  const gateCount = Math.max(parent.gateStatuses.length, branch.gateStatuses.length);
  const gateDiffs: RlvrBranchGateDiff[] = [];
  for (let gateIndex = 0; gateIndex < gateCount; gateIndex++) {
    const parentStatus = parent.gateStatuses[gateIndex] ?? "skipped";
    const branchStatus = branch.gateStatuses[gateIndex] ?? "skipped";
    if (parentStatus !== branchStatus) {
      gateDiffs.push({ gateIndex, parentStatus, branchStatus });
    }
  }
  return {
    deltaReward: Number((branch.reward - parent.reward).toFixed(4)),
    deltaStlV: Number((branch.stlRobustnessV - parent.stlRobustnessV).toFixed(4)),
    gateDiffs,
  };
}
