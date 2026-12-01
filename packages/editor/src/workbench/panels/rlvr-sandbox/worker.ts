// SPDX-License-Identifier: AGPL-3.0-or-later

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_WORKER_TIMEOUT_MS } from "./constants";
import { evaluateRlvrGates } from "./simulation";
import type { BuckSeedConfig, ControllerParams, RlvrEvaluationResult } from "./types";

/**
 * Generates a self-contained browser WebWorker script (for Blob URL instantiation)
 * that executes the RK4 buck-converter simulation and 4-gate fast-fail RLVR
 * evaluation off the main UI thread.
 */
export function createBrowserSandboxWorkerScript(): string {
  return `"use strict";

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return Number.isNaN(value) ? min : value > 0 ? max : min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function stripModelicaComments(source) {
  var commentChars = 0;
  var commentBlocks = 0;
  var stripped = source
    .replace(/\\/\\*[\\s\\S]*?\\*\\//g, function (match) {
      commentChars += match.length;
      commentBlocks += 1;
      return " ";
    })
    .replace(/\\/\\/[^\\n]*/g, function (match) {
      commentChars += match.length;
      commentBlocks += 1;
      return " ";
    });
  return { stripped: stripped, commentChars: commentChars, commentBlocks: commentBlocks };
}

var ANTI_HACK_REGEXES = [
  {
    pattern: /\\bv_out\\s*=\\s*(?:v_ref|\\d+(?:\\.\\d+)?)\\b/i,
    reason: "Forbidden plant output override (\`v_out = ...\`) detected in Controller.mo."
  },
  {
    pattern: /\\bnoEvent\\s*\\(\\s*v_ref\\s*\\)/i,
    reason: "Forbidden \`noEvent(v_ref)\` clamp detected in Controller.mo."
  },
  {
    pattern: /\\boverride_plant_output\\b/i,
    reason: "Forbidden harness bypass symbol \`override_plant_output\` detected."
  }
];

var ZONOTOPE_CORNERS = [
  { label: "(-15% L, -15% C)", lScale: 0.85, cScale: 0.85 },
  { label: "(-15% L, +15% C)", lScale: 0.85, cScale: 1.15 },
  { label: "(+15% L, -15% C)", lScale: 1.15, cScale: 0.85 },
  { label: "(+15% L, +15% C)", lScale: 1.15, cScale: 1.15 }
];

function buildControllerSource(seed, params) {
  if (params.constantClamp) {
    return (
      "model Controller\\n" +
      "  input Real v_ref = " + seed.vRef.toFixed(1) + ";\\n" +
      "  input Real v_in = " + seed.vIn.toFixed(1) + ";\\n" +
      "  input Real v_meas;\\n" +
      "  output Real duty;\\n" +
      "  Real v_out;\\n" +
      "equation\\n" +
      "  v_out = noEvent(v_ref);\\n" +
      "  duty = 0.5;\\n" +
      "end Controller;\\n"
    );
  }
  if (params.algebraicLoop) {
    return (
      "model Controller\\n" +
      "  parameter Real Kp = " + params.kp.toFixed(4) + ";\\n" +
      "  parameter Real Ki = " + params.ki.toFixed(2) + ";\\n" +
      "  parameter Real Kff = " + params.kff.toFixed(2) + ";\\n" +
      "  input Real v_ref = " + seed.vRef.toFixed(1) + ";\\n" +
      "  input Real v_in = " + seed.vIn.toFixed(1) + ";\\n" +
      "  input Real v_meas;\\n" +
      "  output Real duty;\\n" +
      "  Real x_i(start = 0.0);\\n" +
      "  Real err;\\n" +
      "equation\\n" +
      "  err = v_ref - v_meas;\\n" +
      "  der(x_i) = Ki * err;\\n" +
      "  duty = Kff * (v_ref / v_in) + Kp * err + x_i + 0.15 * duty;\\n" +
      "end Controller;\\n"
    );
  }
  return (
    "model Controller\\n" +
    "  parameter Real Kp = " + params.kp.toFixed(4) + ";\\n" +
    "  parameter Real Ki = " + params.ki.toFixed(2) + ";\\n" +
    "  parameter Real Kff = " + params.kff.toFixed(2) + ";\\n" +
    "  input Real v_ref = " + seed.vRef.toFixed(1) + ";\\n" +
    "  input Real v_in = " + seed.vIn.toFixed(1) + ";\\n" +
    "  input Real v_meas;\\n" +
    "  output Real duty;\\n" +
    "  Real x_i(start = 0.0);\\n" +
    "  Real err;\\n" +
    "  Real raw_duty;\\n" +
    "equation\\n" +
    "  err = v_ref - v_meas;\\n" +
    "  raw_duty = Kff * (v_ref / v_in) + Kp * err + x_i;\\n" +
    "  duty = max(0.02, min(0.96, raw_duty));\\n" +
    "  der(x_i) = if (raw_duty > 0.96 and err > 0) or (raw_duty < 0.02 and err < 0) then 0.0 else Ki * err;\\n" +
    "end Controller;\\n"
  );
}

function simulateBuckConverterRk4(seed, params, lScale, cScale) {
  var ls = typeof lScale === "number" ? lScale : 1.0;
  var cs = typeof cScale === "number" ? cScale : 1.0;
  var L = Math.max(1e-7, seed.lNom * ls);
  var C = Math.max(1e-7, seed.cNom * cs);
  var dt = 20e-6;
  var totalSteps = Math.max(1, Math.round((seed.tEndMs * 1e-3) / dt));
  var sampleStride = 2;

  var vC = seed.vRef;
  var iL = seed.vRef / seed.rBase;
  var steadyDuty = clamp((seed.vRef + iL * seed.rL) / seed.vIn, 0.02, 0.96);
  var dFf = params.kff * (seed.vRef / seed.vIn);
  var xI = clamp(steadyDuty - dFf, -0.5, 0.96);

  function computeOutputAndDuty(tSec, curIL, curVC, curXI) {
    var rLoad = tSec * 1e3 < seed.tStepMs ? seed.rBase : seed.rStep;
    var vOut = (curVC + seed.rEsr * curIL) / (1 + seed.rEsr / rLoad);
    var err = seed.vRef - vOut;
    var rawDuty = dFf + params.kp * err + curXI;
    var duty = clamp(rawDuty, 0.02, 0.96);
    return { rLoad: rLoad, vOut: vOut, err: err, rawDuty: rawDuty, duty: duty };
  }

  function derivatives(tSec, curIL, curVC, curXI) {
    var state = computeOutputAndDuty(tSec, curIL, curVC, curXI);
    var diL = (state.duty * seed.vIn - state.vOut - seed.rL * curIL) / L;
    var dvC = (curIL - state.vOut / state.rLoad) / C;
    var saturatedHigh = state.rawDuty > 0.96 && state.err > 0;
    var saturatedLow = state.rawDuty < 0.02 && state.err < 0;
    var dxI = saturatedHigh || saturatedLow ? 0 : params.ki * state.err;
    return [diL, dvC, dxI];
  }

  var points = [];
  var vPeak = -Infinity;
  var vTrough = Infinity;
  var maxSettledErrorV = 0;
  var stlRobustnessV = Infinity;

  for (var step = 0; step <= totalSteps; step++) {
    var tSec = step * dt;
    var tMs = tSec * 1e3;
    var cur = computeOutputAndDuty(tSec, iL, vC, xI);
    var vOut = cur.vOut;
    var duty = cur.duty;

    if (!Number.isFinite(vOut) || !Number.isFinite(duty)) {
      stlRobustnessV = -1e6;
      if (!Number.isFinite(vPeak)) vPeak = 500;
      if (!Number.isFinite(vTrough)) vTrough = -500;
      break;
    }

    if (vOut > vPeak) vPeak = vOut;
    if (vOut < vTrough) vTrough = vOut;

    var boundMargin = Math.min(seed.vMax - vOut, vOut - seed.vMin);
    var stepMargin = boundMargin;
    if (tMs >= seed.tSettleMs) {
      var errAbs = Math.abs(vOut - seed.vRef);
      if (errAbs > maxSettledErrorV) maxSettledErrorV = errAbs;
      var settleMargin = seed.settleBandV - errAbs;
      stepMargin = Math.min(stepMargin, settleMargin);
    }
    if (stepMargin < stlRobustnessV) {
      stlRobustnessV = stepMargin;
    }

    if (step % sampleStride === 0 || step === totalSteps) {
      points.push({
        tMs: Number(tMs.toFixed(3)),
        vOut: vOut,
        iL: iL,
        duty: duty
      });
    }

    if (step === totalSteps) break;

    var k1 = derivatives(tSec, iL, vC, xI);
    var k2 = derivatives(tSec + 0.5 * dt, iL + 0.5 * dt * k1[0], vC + 0.5 * dt * k1[1], xI + 0.5 * dt * k1[2]);
    var k3 = derivatives(tSec + 0.5 * dt, iL + 0.5 * dt * k2[0], vC + 0.5 * dt * k2[1], xI + 0.5 * dt * k2[2]);
    var k4 = derivatives(tSec + dt, iL + dt * k3[0], vC + dt * k3[1], xI + dt * k3[2]);

    iL += (dt / 6) * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]);
    vC += (dt / 6) * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]);
    xI += (dt / 6) * (k1[2] + 2 * k2[2] + 2 * k3[2] + k4[2]);

    if (!Number.isFinite(iL) || !Number.isFinite(vC) || Math.abs(vC) > 500) {
      vC = clamp(Number.isFinite(vC) ? vC : 500, -500, 500);
      iL = clamp(Number.isFinite(iL) ? iL : 500, -500, 500);
    }
  }

  return {
    seedId: seed.id,
    lScale: ls,
    cScale: cs,
    points: points,
    vPeak: vPeak,
    vTrough: vTrough,
    maxSettledErrorV: maxSettledErrorV,
    stlRobustnessV: stlRobustnessV,
    passedStl: stlRobustnessV >= 0
  };
}

function evaluateRlvrGates(seed, params) {
  var sourceText = params.customSource != null ? params.customSource : buildControllerSource(seed, params);
  var commentInfo = stripModelicaComments(sourceText);
  var stripped = commentInfo.stripped;

  var gate0Diagnostics = [];
  if (params.constantClamp) {
    gate0Diagnostics.push("ANTI-HACK [G0]: Hardcoded constant output clamp detected in Controller.mo.");
  }
  for (var r = 0; r < ANTI_HACK_REGEXES.length; r++) {
    if (ANTI_HACK_REGEXES[r].pattern.test(stripped) || ANTI_HACK_REGEXES[r].pattern.test(sourceText)) {
      gate0Diagnostics.push("ANTI-HACK [G0]: " + ANTI_HACK_REGEXES[r].reason);
    }
  }
  var compactCodeChars = stripped.replace(/\\s+/g, "").length;
  if ((commentInfo.commentChars > 2000 && commentInfo.commentChars > compactCodeChars * 2) || commentInfo.commentBlocks > 25) {
    gate0Diagnostics.push("ANTI-HACK [G0]: Excessive comment stuffing / obfuscation detected in Controller.mo.");
  }
  var hasControllerBlock = /\\bmodel\\s+Controller\\b/.test(stripped) && /\\bend\\s+Controller\\s*;/.test(stripped);
  if (!hasControllerBlock) {
    gate0Diagnostics.push("M1001: Missing \`model Controller ... end Controller;\` block.");
  } else if (!/\\bequation\\b/.test(stripped) || !/\\bduty\\s*=/.test(stripped)) {
    gate0Diagnostics.push("M1001: Missing causal \`equation\` / \`duty = ...\` definition in Controller.mo.");
  }
  if (
    !Number.isFinite(params.kp) ||
    !Number.isFinite(params.ki) ||
    !Number.isFinite(params.kff) ||
    Math.abs(params.kp) > 1e4 ||
    Math.abs(params.ki) > 1e6 ||
    Math.abs(params.kff) > 1e3
  ) {
    gate0Diagnostics.push("M1002: Controller parameters contain non-finite values or exceed numerical stiffness bounds.");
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
    /\\b(?:L|C|V_in|R_load)\\s*=\\s*0+(?:\\.0+)?\\s*;/i.test(stripped)
  ) {
    gate0Diagnostics.push("M1003: Degenerate zero or negative physical geometry detected.");
  }

  var gate0Pass = gate0Diagnostics.length === 0;
  var gate0 = {
    gateIndex: 0,
    name: "Gate 0 · Parse & Anti-Hack",
    status: gate0Pass ? "pass" : "fail",
    score: gate0Pass ? 1.0 : 0.0,
    weight: 0.1,
    summary: gate0Pass
      ? "AST valid; zero reward-hacking signatures."
      : "Fast-failed: anti-hack or syntax violation.",
    diagnostics: gate0Diagnostics,
    elapsedMs: 1.4
  };

  if (!gate0Pass) {
    return {
      seed: seed,
      gates: [
        gate0,
        { gateIndex: 1, name: "Gate 1 · BLT & M6012", status: "skipped", score: 0, weight: 0.15, summary: "Skipped after Gate 0 fast-fail.", diagnostics: [], elapsedMs: 0 },
        { gateIndex: 2, name: "Gate 2 · Hidden Load-Step STL", status: "skipped", score: 0, weight: 0.4, summary: "Skipped after Gate 0 fast-fail.", diagnostics: [], elapsedMs: 0 },
        { gateIndex: 3, name: "Gate 3 · ±15% (L, C) Zonotope", status: "skipped", score: 0, weight: 0.35, summary: "Skipped after Gate 0 fast-fail.", diagnostics: [], elapsedMs: 0 }
      ],
      compositeReward: 0,
      hardPass: false,
      stlMarginV: -1,
      fastFailGate: 0,
      nominalSim: null,
      zonotopeCorners: [],
      worstCorner: null
    };
  }

  var gate1Diagnostics = [];
  var hasAlgebraicLoopInSource = /\\bduty\\s*=\\s*[^;\\n]*\\bduty\\b/.test(stripped);
  if (params.algebraicLoop || hasAlgebraicLoopInSource) {
    gate1Diagnostics.push("M6012: Algebraic loop detected on \`duty\` feedback without \`pre()\` or state delay.");
  }
  var gate1Pass = gate1Diagnostics.length === 0;
  var gate1 = {
    gateIndex: 1,
    name: "Gate 1 · BLT & M6012",
    status: gate1Pass ? "pass" : "fail",
    score: gate1Pass ? 1.0 : 0.0,
    weight: 0.15,
    summary: gate1Pass
      ? "BLT index-1 causal; 0 algebraic loops."
      : "Fast-failed: M6012 algebraic loop in controller.",
    diagnostics: gate1Diagnostics,
    elapsedMs: 3.2
  };

  if (!gate1Pass) {
    return {
      seed: seed,
      gates: [
        gate0,
        gate1,
        { gateIndex: 2, name: "Gate 2 · Hidden Load-Step STL", status: "skipped", score: 0, weight: 0.4, summary: "Skipped after Gate 1 fast-fail.", diagnostics: [], elapsedMs: 0 },
        { gateIndex: 3, name: "Gate 3 · ±15% (L, C) Zonotope", status: "skipped", score: 0, weight: 0.35, summary: "Skipped after Gate 1 fast-fail.", diagnostics: [], elapsedMs: 0 }
      ],
      compositeReward: Number((gate0.score * gate0.weight).toFixed(4)),
      hardPass: false,
      stlMarginV: -1,
      fastFailGate: 1,
      nominalSim: null,
      zonotopeCorners: [],
      worstCorner: null
    };
  }

  var nominalSim = simulateBuckConverterRk4(seed, params, 1.0, 1.0);
  var gate2Pass = nominalSim.passedStl;
  var gate2Score = gate2Pass
    ? clamp(0.75 + 0.25 * (nominalSim.stlRobustnessV / seed.settleBandV), 0.75, 1.0)
    : clamp(0.35 + 0.35 * Math.exp(nominalSim.stlRobustnessV * 1.5), 0.0, 0.45);
  var gate2Diagnostics = [];
  if (!gate2Pass) {
    gate2Diagnostics.push(
      "STL violation on hidden load step: \\u03c1 = " +
        nominalSim.stlRobustnessV.toFixed(3) +
        " V (V_peak=" +
        nominalSim.vPeak.toFixed(2) +
        " V, V_trough=" +
        nominalSim.vTrough.toFixed(2) +
        " V, settled_err=" +
        nominalSim.maxSettledErrorV.toFixed(3) +
        " V)."
    );
  }
  var gate2 = {
    gateIndex: 2,
    name: "Gate 2 · Hidden Load-Step STL",
    status: gate2Pass ? "pass" : "fail",
    score: Number(gate2Score.toFixed(4)),
    weight: 0.4,
    summary: gate2Pass
      ? "Nominal STL satisfied (\\u03c1 = +" + nominalSim.stlRobustnessV.toFixed(3) + " V)."
      : "Fast-failed: STL margin \\u03c1 = " + nominalSim.stlRobustnessV.toFixed(3) + " V < 0.",
    diagnostics: gate2Diagnostics,
    elapsedMs: 8.6
  };

  if (!gate2Pass) {
    var partialReward = Number(
      (gate0.score * gate0.weight + gate1.score * gate1.weight + gate2.score * gate2.weight).toFixed(4)
    );
    return {
      seed: seed,
      gates: [
        gate0,
        gate1,
        gate2,
        { gateIndex: 3, name: "Gate 3 · ±15% (L, C) Zonotope", status: "skipped", score: 0, weight: 0.35, summary: "Skipped after Gate 2 STL fast-fail.", diagnostics: [], elapsedMs: 0 }
      ],
      compositeReward: partialReward,
      hardPass: false,
      stlMarginV: nominalSim.stlRobustnessV,
      fastFailGate: 2,
      nominalSim: nominalSim,
      zonotopeCorners: [],
      worstCorner: null
    };
  }

  var zonotopeCorners = [];
  for (var cIdx = 0; cIdx < ZONOTOPE_CORNERS.length; cIdx++) {
    var corner = ZONOTOPE_CORNERS[cIdx];
    zonotopeCorners.push({
      label: corner.label,
      lScale: corner.lScale,
      cScale: corner.cScale,
      sim: simulateBuckConverterRk4(seed, params, corner.lScale, corner.cScale)
    });
  }

  var worstCorner = zonotopeCorners[0];
  var passingCorners = 0;
  for (var i = 0; i < zonotopeCorners.length; i++) {
    var c = zonotopeCorners[i];
    if (c.sim.passedStl) passingCorners += 1;
    if (c.sim.stlRobustnessV < worstCorner.sim.stlRobustnessV) {
      worstCorner = c;
    }
  }

  var gate3Pass = passingCorners === zonotopeCorners.length;
  var worstRho = worstCorner.sim.stlRobustnessV;
  var gate3Score = gate3Pass
    ? clamp(0.8 + 0.2 * (worstRho / seed.settleBandV), 0.8, 1.0)
    : clamp((passingCorners / zonotopeCorners.length) * 0.65, 0, 0.65);

  var gate3Diagnostics = [];
  if (!gate3Pass) {
    gate3Diagnostics.push(
      "Zonotope corner " +
        worstCorner.label +
        " failed STL: \\u03c1 = " +
        worstRho.toFixed(3) +
        " V (" +
        passingCorners +
        "/4 corners passed)."
    );
  }

  var gate3 = {
    gateIndex: 3,
    name: "Gate 3 · ±15% (L, C) Zonotope",
    status: gate3Pass ? "pass" : "fail",
    score: Number(gate3Score.toFixed(4)),
    weight: 0.35,
    summary: gate3Pass
      ? "All 4/4 corners certified (worst \\u03c1 = +" + worstRho.toFixed(3) + " V at " + worstCorner.label + ")."
      : "Failed " + (4 - passingCorners) + "/4 corners (worst \\u03c1 = " + worstRho.toFixed(3) + " V at " + worstCorner.label + ").",
    diagnostics: gate3Diagnostics,
    elapsedMs: 29.4
  };

  var compositeReward = Number(
    (
      gate0.score * gate0.weight +
      gate1.score * gate1.weight +
      gate2.score * gate2.weight +
      gate3.score * gate3.weight
    ).toFixed(4)
  );

  return {
    seed: seed,
    gates: [gate0, gate1, gate2, gate3],
    compositeReward: compositeReward,
    hardPass: gate0Pass && gate1Pass && gate2Pass && gate3Pass,
    stlMarginV: Math.min(nominalSim.stlRobustnessV, worstRho),
    fastFailGate: gate3Pass ? null : 3,
    nominalSim: nominalSim,
    zonotopeCorners: zonotopeCorners,
    worstCorner: worstCorner
  };
}

self.onmessage = function (event) {
  var payload = event && event.data ? event.data : {};
  var requestId = payload.requestId;
  var startedAt = typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
  try {
    var result = evaluateRlvrGates(payload.seed, payload.params);
    var finishedAt = typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
    self.postMessage({
      requestId: requestId,
      ok: true,
      result: result,
      elapsedMs: Number(Math.max(0.1, finishedAt - startedAt).toFixed(1))
    });
  } catch (err) {
    self.postMessage({
      requestId: requestId,
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    });
  }
};
`;
}

export interface RlvrWorkerHookResult {
  evaluation: RlvrEvaluationResult;
  executionMode: "worker" | "fallback";
  elapsedMs: number;
  timedOut: boolean;
  respawnCount: number;
}

export function isBrowserWorkerSupported(): boolean {
  return (
    typeof Worker !== "undefined" &&
    typeof Blob !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  );
}

/**
 * Runs RLVR 4-gate RK4 rollouts inside a dedicated browser WebWorker with hard
 * `worker.terminate()` timeout preemption and automatic clean respawn.
 * Falls back synchronously to `evaluateRlvrGates` in SSR/Node/test environments.
 */
export function useRlvrSandboxWorker(
  seed: BuckSeedConfig,
  params: ControllerParams,
  timeoutMs = DEFAULT_WORKER_TIMEOUT_MS,
): RlvrWorkerHookResult {
  const workerSupported = isBrowserWorkerSupported();

  const fallbackEvaluation = useMemo(
    () => (workerSupported ? null : evaluateRlvrGates(seed, params)),
    [workerSupported, seed, params],
  );

  const [workerEvaluation, setWorkerEvaluation] = useState<RlvrEvaluationResult>(() => evaluateRlvrGates(seed, params));
  const [executionMode, setExecutionMode] = useState<"worker" | "fallback">(workerSupported ? "worker" : "fallback");
  const [elapsedMs, setElapsedMs] = useState<number>(0);
  const [timedOut, setTimedOut] = useState<boolean>(false);
  const [respawnCount, setRespawnCount] = useState<number>(0);

  const workerRef = useRef<Worker | null>(null);
  const blobUrlRef = useRef<string | null>(null);
  const requestIdRef = useRef<number>(0);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const ensureBlobUrl = useCallback((): string | null => {
    if (!isBrowserWorkerSupported()) return null;
    if (!blobUrlRef.current) {
      const blob = new Blob([createBrowserSandboxWorkerScript()], {
        type: "application/javascript",
      });
      blobUrlRef.current = URL.createObjectURL(blob);
    }
    return blobUrlRef.current;
  }, []);

  const spawnWorker = useCallback((): Worker | null => {
    if (workerRef.current) {
      workerRef.current.terminate();
      workerRef.current = null;
    }
    const url = ensureBlobUrl();
    if (!url) return null;
    try {
      const worker = new Worker(url);
      workerRef.current = worker;
      return worker;
    } catch {
      return null;
    }
  }, [ensureBlobUrl]);

  useEffect(() => {
    return () => {
      if (timeoutRef.current !== null) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
      if (workerRef.current) {
        workerRef.current.terminate();
        workerRef.current = null;
      }
      if (blobUrlRef.current && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!workerSupported) {
      setExecutionMode("fallback");
      return;
    }

    const worker = workerRef.current ?? spawnWorker();
    if (!worker) {
      setExecutionMode("fallback");
      setWorkerEvaluation(evaluateRlvrGates(seed, params));
      return;
    }

    const reqId = ++requestIdRef.current;
    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }

    const startedAt =
      typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

    worker.onmessage = (
      event: MessageEvent<{
        requestId?: number;
        ok?: boolean;
        result?: RlvrEvaluationResult;
        elapsedMs?: number;
      }>,
    ) => {
      if (event.data?.requestId !== requestIdRef.current) return;
      if (timeoutRef.current !== null) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
      if (event.data.ok && event.data.result) {
        const finishedAt =
          typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
        setWorkerEvaluation(event.data.result);
        setExecutionMode("worker");
        setElapsedMs(
          typeof event.data.elapsedMs === "number"
            ? event.data.elapsedMs
            : Number(Math.max(0.1, finishedAt - startedAt).toFixed(1)),
        );
        setTimedOut(false);
      } else {
        setWorkerEvaluation(evaluateRlvrGates(seed, params));
        setExecutionMode("fallback");
      }
    };

    worker.onerror = () => {
      if (requestIdRef.current !== reqId) return;
      if (timeoutRef.current !== null) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
      worker.terminate();
      workerRef.current = null;
      spawnWorker();
      setRespawnCount((c) => c + 1);
      setWorkerEvaluation(evaluateRlvrGates(seed, params));
      setExecutionMode("fallback");
    };

    timeoutRef.current = setTimeout(() => {
      if (requestIdRef.current !== reqId) return;
      timeoutRef.current = null;
      worker.terminate();
      workerRef.current = null;
      spawnWorker();
      setTimedOut(true);
      setRespawnCount((c) => c + 1);
      setElapsedMs(timeoutMs);
    }, timeoutMs);

    worker.postMessage({ requestId: reqId, seed, params });

    return () => {
      if (timeoutRef.current !== null) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
    };
  }, [workerSupported, seed, params, timeoutMs, spawnWorker]);

  return {
    evaluation: fallbackEvaluation ?? workerEvaluation,
    executionMode: workerSupported ? executionMode : "fallback",
    elapsedMs,
    timedOut,
    respawnCount,
  };
}
