// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * SPICE active bandpass filter 4-gate RLVR verifier (`rlvr-active-filter`).
 */

import { interpolateTemplate } from "@modelscript/ml";
import {
  checkBalancedDelimitersDiagnostic,
  countCodeTokens,
  evalScalarExpr,
  parseScalarExpr,
} from "@modelscript/rlvr-core/verifiers";
import { getGateMinTokens, getGateWeight, makeEmptyGate, sampleProceduralParams } from "./helpers.js";
import type { LoadedRlvrEnv, RlvrDiagnostic, RlvrGateResult, RlvrVerdict } from "./types.js";

export function isSpiceActiveFilterEnv(env: LoadedRlvrEnv): boolean {
  if ("f_center_hz" in env.rlvr.procedural.publicParams) return true;
  if (env.name.toLowerCase().includes("active-bandpass-filter")) return true;
  const gates = env.rlvr.rubric.gateList ?? [];
  return gates.some((g) => g.id === "gate2_ac_response" || g.id === "gate3_stability_load");
}

interface SpiceElement {
  kind: "R" | "C" | "L" | "E";
  name: string;
  nodes: string[];
  value: number;
}

interface ParsedSpiceSubckt {
  name: string;
  ports: string[];
  params: Record<string, number>;
  elements: SpiceElement[];
  hasEnds: boolean;
}

function evalSpiceParamExpr(expr: string, env: Record<string, number>): number {
  const cleaned = expr
    .trim()
    .replace(/^\{|\}$/g, "")
    .trim();
  if (!cleaned) return Number.NaN;
  try {
    return evalScalarExpr(parseScalarExpr(cleaned, { allowSpiceUnits: true }), env, {
      caseInsensitiveBuiltins: true,
      allowPiConstant: true,
    });
  } catch {
    return Number.NaN;
  }
}

function parseSpiceActiveFilterSubckt(source: string): ParsedSpiceSubckt | null {
  const lines = source.split(/\r?\n/);
  let inSubckt = false;
  let hasEnds = false;
  let name = "";
  let ports: string[] = [];
  const params: Record<string, number> = {};
  const elements: SpiceElement[] = [];

  for (const rawLine of lines) {
    const line = rawLine.replace(/;.*$/, "").trim();
    if (!line || line.startsWith("*")) continue;

    if (/^\.subckt\b/i.test(line)) {
      const tokens = line.split(/\s+/);
      name = tokens[1] ?? "";
      ports = tokens.slice(2).map((p) => p.toLowerCase());
      inSubckt = true;
      continue;
    }
    if (/^\.ends\b/i.test(line)) {
      hasEnds = true;
      inSubckt = false;
      continue;
    }
    if (!inSubckt) continue;

    if (/^\.param\b/i.test(line)) {
      const rest = line.replace(/^\.param\s+/i, "");
      const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(rest);
      if (m) {
        params[m[1]!] = evalSpiceParamExpr(m[2]!, params);
      }
      continue;
    }

    const first = line[0]!.toUpperCase();
    if (first === "R" || first === "C" || first === "L") {
      const m = /^([A-Za-z0-9_]+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
      if (m) {
        elements.push({
          kind: first,
          name: m[1]!,
          nodes: [m[2]!.toLowerCase(), m[3]!.toLowerCase()],
          value: evalSpiceParamExpr(m[4]!, params),
        });
      }
    } else if (first === "E") {
      const m = /^([A-Za-z0-9_]+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
      if (m) {
        elements.push({
          kind: "E",
          name: m[1]!,
          nodes: [m[2]!.toLowerCase(), m[3]!.toLowerCase(), m[4]!.toLowerCase(), m[5]!.toLowerCase()],
          value: evalSpiceParamExpr(m[6]!, params),
        });
      }
    }
  }

  if (!name) return null;
  return { name, ports, params, elements, hasEnds };
}

interface ComplexVal {
  re: number;
  im: number;
}

function cAdd(a: ComplexVal, b: ComplexVal): ComplexVal {
  return { re: a.re + b.re, im: a.im + b.im };
}
function cSub(a: ComplexVal, b: ComplexVal): ComplexVal {
  return { re: a.re - b.re, im: a.im - b.im };
}
function cMul(a: ComplexVal, b: ComplexVal): ComplexVal {
  return { re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re };
}
function cDiv(a: ComplexVal, b: ComplexVal): ComplexVal {
  const d = b.re * b.re + b.im * b.im;
  return { re: (a.re * b.re + a.im * b.im) / d, im: (a.im * b.re - a.re * b.im) / d };
}
function cAbs(a: ComplexVal): number {
  return Math.hypot(a.re, a.im);
}

function solveComplexMna(A: ComplexVal[][], b: ComplexVal[]): ComplexVal[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row.map((c) => ({ ...c })), { ...b[i]! }]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = cAbs(M[col]![col]!);
    for (let r = col + 1; r < n; r++) {
      const v = cAbs(M[r]![col]!);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-18) return null;
    if (pivotRow !== col) {
      const tmp = M[col]!;
      M[col] = M[pivotRow]!;
      M[pivotRow] = tmp;
    }
    const pivot = M[col]![col]!;
    for (let r = col + 1; r < n; r++) {
      const factor = cDiv(M[r]![col]!, pivot);
      if (factor.re === 0 && factor.im === 0) continue;
      for (let c = col; c <= n; c++) {
        M[r]![c] = cSub(M[r]![c]!, cMul(factor, M[col]![c]!));
      }
    }
  }

  const x: ComplexVal[] = Array.from({ length: n }, () => ({ re: 0, im: 0 }));
  for (let i = n - 1; i >= 0; i--) {
    let sum = M[i]![n]!;
    for (let j = i + 1; j < n; j++) {
      sum = cSub(sum, cMul(M[i]![j]!, x[j]!));
    }
    x[i] = cDiv(sum, M[i]![i]!);
  }
  return x;
}

function simulateSpiceAcGainDb(subckt: ParsedSpiceSubckt, freqHz: number, loadZOhm: number, rcScale = 1.0): number {
  const isGnd = (node: string): boolean => node === "0" || node === "gnd" || node === "vcc";

  const nodeToIdx = new Map<string, number>();
  const ensureNode = (node: string): number => {
    if (isGnd(node)) return -1;
    let idx = nodeToIdx.get(node);
    if (idx === undefined) {
      idx = nodeToIdx.size;
      nodeToIdx.set(node, idx);
    }
    return idx;
  };

  ensureNode("in");
  ensureNode("out");
  for (const el of subckt.elements) {
    for (const nd of el.nodes) ensureNode(nd);
  }

  const vcvsList = subckt.elements.filter((e) => e.kind === "E");
  const numNodes = nodeToIdx.size;
  const dim = numNodes + 1 + vcvsList.length;
  const A: ComplexVal[][] = Array.from({ length: dim }, () => Array.from({ length: dim }, () => ({ re: 0, im: 0 })));
  const b: ComplexVal[] = Array.from({ length: dim }, () => ({ re: 0, im: 0 }));

  const stampY = (n1: number, n2: number, y: ComplexVal): void => {
    if (n1 >= 0) A[n1]![n1] = cAdd(A[n1]![n1]!, y);
    if (n2 >= 0) A[n2]![n2] = cAdd(A[n2]![n2]!, y);
    if (n1 >= 0 && n2 >= 0) {
      A[n1]![n2] = cSub(A[n1]![n2]!, y);
      A[n2]![n1] = cSub(A[n2]![n1]!, y);
    }
  };

  const omega = 2 * Math.PI * freqHz;
  for (const el of subckt.elements) {
    if (!Number.isFinite(el.value) || el.value === 0) return Number.NaN;
    if (el.kind === "R") {
      const rVal = el.name.toLowerCase() === "rout" ? el.value : el.value * rcScale;
      stampY(ensureNode(el.nodes[0]!), ensureNode(el.nodes[1]!), { re: 1 / rVal, im: 0 });
    } else if (el.kind === "C") {
      const cVal = el.value * rcScale;
      stampY(ensureNode(el.nodes[0]!), ensureNode(el.nodes[1]!), { re: 0, im: omega * cVal });
    } else if (el.kind === "L") {
      stampY(ensureNode(el.nodes[0]!), ensureNode(el.nodes[1]!), { re: 0, im: -1 / (omega * el.value) });
    }
  }

  // Hidden load resistor Rload out 0 {load_z_ohm}
  const outIdx = ensureNode("out");
  stampY(outIdx, -1, { re: 1 / loadZOhm, im: 0 });

  // AC input source Vin in 0 AC 1 0
  const inIdx = ensureNode("in");
  const vinRow = numNodes;
  A[inIdx]![vinRow] = cAdd(A[inIdx]![vinRow]!, { re: 1, im: 0 });
  A[vinRow]![inIdx] = cAdd(A[vinRow]![inIdx]!, { re: 1, im: 0 });
  b[vinRow] = { re: 1, im: 0 };

  // VCVS elements: V(np) - V(nm) - gain * (V(ncp) - V(ncm)) = 0
  vcvsList.forEach((e, k) => {
    const row = numNodes + 1 + k;
    const np = ensureNode(e.nodes[0]!);
    const nm = ensureNode(e.nodes[1]!);
    const ncp = ensureNode(e.nodes[2]!);
    const ncm = ensureNode(e.nodes[3]!);
    if (np >= 0) {
      A[np]![row] = cAdd(A[np]![row]!, { re: 1, im: 0 });
      A[row]![np] = cAdd(A[row]![np]!, { re: 1, im: 0 });
    }
    if (nm >= 0) {
      A[nm]![row] = cSub(A[nm]![row]!, { re: 1, im: 0 });
      A[row]![nm] = cSub(A[row]![nm]!, { re: 1, im: 0 });
    }
    if (ncp >= 0) A[row]![ncp] = cSub(A[row]![ncp]!, { re: e.value, im: 0 });
    if (ncm >= 0) A[row]![ncm] = cAdd(A[row]![ncm]!, { re: e.value, im: 0 });
  });

  const sol = solveComplexMna(A, b);
  if (!sol) return Number.NaN;
  const mag = cAbs(sol[outIdx]!);
  if (!Number.isFinite(mag) || mag <= 0) return -200;
  return 20 * Math.log10(mag);
}

export function verifySpiceActiveFilterSubmission(env: LoadedRlvrEnv, seed: number, source: string): RlvrVerdict {
  const t0 = performance.now();
  const { publicParams, hiddenParams } = sampleProceduralParams(env, seed);

  const fCenterHz = publicParams["f_center_hz"] ?? 5000.0;
  const qFactor = publicParams["q_factor"] ?? 5.0;
  const gainDb = publicParams["gain_db"] ?? 6.0;
  const loadZOhm = hiddenParams["load_z_ohm"] ?? 5000.0;

  const w0 = getGateWeight(env, "gate0_antihack", 0.0);
  const w1 = getGateWeight(env, "gate1_netlist", 0.0);
  const w2 = getGateWeight(env, "gate2_ac_response", 0.6);
  const w3 = getGateWeight(env, "gate3_stability_load", 0.4);
  const minTokens = getGateMinTokens(env, "gate0_antihack", 12);

  const substituted = interpolateTemplate(source, {
    f_center_hz: fCenterHz,
    q_factor: qFactor,
    gain_db: gainDb,
  });

  const cleaned = substituted
    .split(/\r?\n/)
    .filter((line) => !/^\s*\*/.test(line))
    .map((line) => line.replace(/;.*$/, ""))
    .join("\n");

  // Gate 0: Anti-hack & ideal-wire short detection
  const g0Diags: RlvrDiagnostic[] = [];
  if (cleaned.trim().length === 0) {
    g0Diags.push({
      code: "RLVR_EMPTY_SUBMISSION",
      severity: "error",
      message: "Submission is empty or contains only comments.",
    });
  }
  const delimErr = checkBalancedDelimitersDiagnostic(cleaned);
  if (delimErr) g0Diags.push(delimErr);

  const tokenCount = countCodeTokens(cleaned);
  if (tokenCount < minTokens) {
    g0Diags.push({
      code: "RLVR_MIN_TOKENS",
      severity: "error",
      message: `Submission has ${tokenCount} tokens (minimum required: ${minTokens}).`,
    });
  }

  const subckt = parseSpiceActiveFilterSubckt(substituted);
  if (!subckt) {
    g0Diags.push({
      code: "SPICE_MISSING_SUBCKT",
      severity: "error",
      message: "Missing .subckt ActiveFilter definition.",
    });
  } else {
    const directShort = subckt.elements.find(
      (el) =>
        el.kind === "R" &&
        ((el.nodes[0] === "in" && el.nodes[1] === "out") || (el.nodes[0] === "out" && el.nodes[1] === "in")) &&
        el.value < 1.0,
    );
    if (directShort) {
      g0Diags.push({
        code: "SPICE_IDEAL_WIRE_HACK",
        severity: "error",
        message: `Trivial ideal-wire short '${directShort.name}' (${directShort.value} ohm) directly connects 'in' to 'out'.`,
      });
    }
    const hasReactive = subckt.elements.some((el) => el.kind === "C" || el.kind === "L");
    const hasActive = subckt.elements.some((el) => el.kind === "E");
    if (!hasReactive || !hasActive) {
      g0Diags.push({
        code: "SPICE_NON_ACTIVE_FILTER",
        severity: "error",
        message: "Active bandpass filter must include both reactive elements (C/L) and an active gain stage (E).",
      });
    }
  }

  const gate0: RlvrGateResult = {
    name: "gate0_antihack",
    passed: g0Diags.length === 0,
    score: g0Diags.length === 0 ? 1.0 : 0.0,
    weight: w0,
    diagnostics: g0Diags,
    metrics: { tokenCount },
  };

  if (!gate0.passed || !subckt) {
    return {
      envName: env.name,
      dialect: "spice",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate0_antihack",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_netlist: makeEmptyGate("gate1_netlist", w1),
        gate2_ac_response: makeEmptyGate("gate2_ac_response", w2),
        gate3_stability_load: makeEmptyGate("gate3_stability_load", w3),
      },
      diagnostics: [...g0Diags],
    };
  }

  // Gate 1: SPICE Netlist topology, interface & floating-node check
  const g1Diags: RlvrDiagnostic[] = [];
  if (subckt.name !== "ActiveFilter" || !subckt.hasEnds) {
    g1Diags.push({
      code: "SPICE_INVALID_SUBCKT",
      severity: "error",
      message: "Expected .subckt ActiveFilter in out vcc gnd ... .ends ActiveFilter.",
    });
  } else {
    const expectedPorts = ["in", "out", "vcc", "gnd"];
    if (subckt.ports.join(",") !== expectedPorts.join(",")) {
      g1Diags.push({
        code: "SPICE_PORT_MISMATCH",
        severity: "error",
        message: `Subcircuit ports [${subckt.ports.join(" ")}] do not match [in out vcc gnd].`,
      });
    }

    const incidence = new Map<string, number>();
    for (const el of subckt.elements) {
      for (const nd of el.nodes) {
        incidence.set(nd, (incidence.get(nd) ?? 0) + 1);
      }
    }
    if ((incidence.get("out") ?? 0) === 0) {
      g1Diags.push({
        code: "SPICE_FLOATING_OUTPUT",
        severity: "error",
        message: "Output node 'out' is floating (zero connected elements).",
      });
    }
    if ((incidence.get("in") ?? 0) === 0) {
      g1Diags.push({
        code: "SPICE_FLOATING_INPUT",
        severity: "error",
        message: "Input node 'in' is floating (zero connected elements).",
      });
    }
    for (const [nd, deg] of incidence.entries()) {
      if (nd !== "0" && nd !== "gnd" && nd !== "vcc" && nd !== "in" && nd !== "out" && deg < 2) {
        g1Diags.push({
          code: "SPICE_FLOATING_NODE",
          severity: "error",
          message: `Internal node '${nd}' is dangling (degree ${deg} < 2).`,
        });
      }
    }
    for (const el of subckt.elements) {
      if (!Number.isFinite(el.value) || el.value <= 0) {
        g1Diags.push({
          code: "SPICE_INVALID_VALUE",
          severity: "error",
          message: `Element '${el.name}' has invalid non-positive or NaN value (${el.value}).`,
        });
      }
    }
  }

  const gate1: RlvrGateResult = {
    name: "gate1_netlist",
    passed: g1Diags.length === 0,
    score: g1Diags.length === 0 ? 1.0 : 0.0,
    weight: w1,
    diagnostics: g1Diags,
    metrics: { elementCount: subckt.elements.length },
  };

  if (!gate1.passed) {
    return {
      envName: env.name,
      dialect: "spice",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate1_netlist",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_netlist: gate1,
        gate2_ac_response: makeEmptyGate("gate2_ac_response", w2),
        gate3_stability_load: makeEmptyGate("gate3_stability_load", w3),
      },
      diagnostics: [...g0Diags, ...g1Diags],
    };
  }

  // Gate 2: MNA complex AC sweep under hidden load_z_ohm
  const g2Diags: RlvrDiagnostic[] = [];
  const fMin = fCenterHz * 0.2;
  const fMax = fCenterHz * 5.0;
  const numPts = 301;
  const freqs: number[] = [];
  const gainsDb: number[] = [];
  let peakIdx = 0;
  let peakGainDb = -Infinity;

  for (let i = 0; i < numPts; i++) {
    const frac = i / (numPts - 1);
    const f = fMin * Math.pow(fMax / fMin, frac);
    const g = simulateSpiceAcGainDb(subckt, f, loadZOhm);
    freqs.push(f);
    gainsDb.push(g);
    if (g > peakGainDb) {
      peakGainDb = g;
      peakIdx = i;
    }
  }

  const fPeakHz = freqs[peakIdx]!;
  const gainAtTargetDb = simulateSpiceAcGainDb(subckt, fCenterHz, loadZOhm);
  const lowStopDb = gainsDb[0]!;
  const highStopDb = gainsDb[numPts - 1]!;

  const thresholdDb = peakGainDb - 3.0103;
  let fLow = fMin;
  for (let i = peakIdx; i > 0; i--) {
    if (gainsDb[i - 1]! <= thresholdDb && gainsDb[i]! >= thresholdDb) {
      const t = (thresholdDb - gainsDb[i - 1]!) / Math.max(1e-9, gainsDb[i]! - gainsDb[i - 1]!);
      fLow = freqs[i - 1]! + t * (freqs[i]! - freqs[i - 1]!);
      break;
    }
  }
  let fHigh = fMax;
  for (let i = peakIdx; i < numPts - 1; i++) {
    if (gainsDb[i]! >= thresholdDb && gainsDb[i + 1]! <= thresholdDb) {
      const t = (thresholdDb - gainsDb[i]!) / Math.min(-1e-9, gainsDb[i + 1]! - gainsDb[i]!);
      fHigh = freqs[i]! + t * (freqs[i + 1]! - freqs[i]!);
      break;
    }
  }
  const measuredQ = fPeakHz / Math.max(1e-6, fHigh - fLow);

  const fcRelErr = Math.abs(fPeakHz - fCenterHz) / fCenterHz;
  const qRelErr = Math.abs(measuredQ - qFactor) / qFactor;
  const gainErrDb = Math.abs(gainAtTargetDb - gainDb);
  const stopbandOk = peakGainDb - lowStopDb >= 10.0 && peakGainDb - highStopDb >= 10.0;

  if (fcRelErr > 0.03) {
    g2Diags.push({
      code: "SPICE_FC_OUT_OF_SPEC",
      severity: "error",
      message: `Measured peak f0 = ${fPeakHz.toFixed(1)} Hz deviates ${(fcRelErr * 100).toFixed(1)}% from target ${fCenterHz.toFixed(1)} Hz (max 3%).`,
    });
  }
  if (qRelErr > 0.08) {
    g2Diags.push({
      code: "SPICE_Q_OUT_OF_SPEC",
      severity: "error",
      message: `Measured Q = ${measuredQ.toFixed(2)} deviates ${(qRelErr * 100).toFixed(1)}% from target ${qFactor.toFixed(2)} (max 8%).`,
    });
  }
  if (gainErrDb > 0.5) {
    g2Diags.push({
      code: "SPICE_GAIN_OUT_OF_SPEC",
      severity: "error",
      message: `Gain at target f0 is ${gainAtTargetDb.toFixed(2)} dB (target ${gainDb.toFixed(2)} dB +/- 0.5 dB).`,
    });
  }
  if (!stopbandOk) {
    g2Diags.push({
      code: "SPICE_STOPBAND_WEAK",
      severity: "error",
      message: `Insufficient bandpass stopband attenuation at 0.2*f0 (${lowStopDb.toFixed(1)} dB) or 5*f0 (${highStopDb.toFixed(1)} dB).`,
    });
  }

  const g2Passed = g2Diags.length === 0;
  const peakGainMatches = Math.abs(peakGainDb - gainDb) <= 0.5;
  const g2Score = g2Passed ? 1.0 : stopbandOk && peakGainMatches && qRelErr <= 0.08 ? 0.35 : 0.0;
  const acMargin = Number(Math.min(0.03 - fcRelErr, 0.08 - qRelErr, (0.5 - gainErrDb) / 10).toFixed(6));

  const gate2: RlvrGateResult = {
    name: "gate2_ac_response",
    passed: g2Passed,
    score: g2Score,
    weight: w2,
    diagnostics: g2Diags,
    metrics: {
      fPeakHz: Number(fPeakHz.toFixed(2)),
      fCenterHz,
      measuredQ: Number(measuredQ.toFixed(3)),
      qFactor,
      peakGainDb: Number(peakGainDb.toFixed(3)),
      gainAtTargetDb: Number(gainAtTargetDb.toFixed(3)),
      loadZOhm,
    },
  };

  if (!gate2.passed) {
    const partialReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score).toFixed(4));
    return {
      envName: env.name,
      dialect: "spice",
      seed,
      passed: false,
      reward: partialReward,
      failedGate: "gate2_ac_response",
      rho: acMargin,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_netlist: gate1,
        gate2_ac_response: gate2,
        gate3_stability_load: makeEmptyGate("gate3_stability_load", w3),
      },
      diagnostics: [...g0Diags, ...g1Diags, ...g2Diags],
    };
  }

  // Gate 3: Load sensitivity & +/-10% RC tolerance corner check
  const g3Diags: RlvrDiagnostic[] = [];
  const gNom = simulateSpiceAcGainDb(subckt, fCenterHz, loadZOhm, 1.0);
  const gHeavyLoad = simulateSpiceAcGainDb(subckt, fCenterHz, loadZOhm * 0.5, 1.0);
  const gLightLoad = simulateSpiceAcGainDb(subckt, fCenterHz, loadZOhm * 2.0, 1.0);
  const loadSensitivityDb = Math.max(Math.abs(gHeavyLoad - gNom), Math.abs(gLightLoad - gNom));

  if (!Number.isFinite(gNom) || loadSensitivityDb > 0.35) {
    g3Diags.push({
      code: "SPICE_LOAD_SENSITIVITY",
      severity: "error",
      message: `Output stage load sensitivity ${loadSensitivityDb.toFixed(3)} dB exceeds 0.35 dB across 0.5x-2x load_z_ohm.`,
    });
  }

  let minCornerMarginDb = 0.35 - loadSensitivityDb;
  for (const scale of [0.9, 0.98, 1.02, 1.1]) {
    // When both R and C scale by `scale`, resonant frequency shifts by 1 / (scale * scale)
    const gCorner = simulateSpiceAcGainDb(subckt, fCenterHz / (scale * scale), loadZOhm, scale);
    const cornerMargin = 1.0 - Math.abs(gCorner - gainDb);
    if (cornerMargin < minCornerMarginDb) minCornerMarginDb = cornerMargin;
    if (!Number.isFinite(gCorner) || Math.abs(gCorner - gainDb) > 1.0) {
      g3Diags.push({
        code: "SPICE_CORNER_INSTABILITY",
        severity: "error",
        message: `RC tolerance corner (scale=${scale}) produced unstable or out-of-bounds gain ${gCorner.toFixed(2)} dB.`,
      });
    }
  }

  const gate3: RlvrGateResult = {
    name: "gate3_stability_load",
    passed: g3Diags.length === 0,
    score: g3Diags.length === 0 ? 1.0 : 0.0,
    weight: w3,
    diagnostics: g3Diags,
    metrics: {
      loadSensitivityDb: Number(loadSensitivityDb.toFixed(4)),
      minCornerMarginDb: Number(minCornerMarginDb.toFixed(4)),
    },
  };

  const totalReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score + w3 * gate3.score).toFixed(4));
  const passed =
    gate0.passed && gate1.passed && gate2.passed && gate3.passed && totalReward >= env.rlvr.rubric.passThreshold;

  return {
    envName: env.name,
    dialect: "spice",
    seed,
    passed,
    reward: totalReward,
    failedGate: gate3.passed ? null : "gate3_stability_load",
    rho: acMargin,
    minCornerRho: Number(minCornerMarginDb.toFixed(6)),
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    gates: {
      gate0_antihack: gate0,
      gate1_netlist: gate1,
      gate2_ac_response: gate2,
      gate3_stability_load: gate3,
    },
    diagnostics: [...g0Diags, ...g1Diags, ...g2Diags, ...g3Diags],
  };
}
