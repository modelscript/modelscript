// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * MATPOWER IEEE 39-Bus N-1 power grid redispatch 4-gate RLVR verifier
 * (`rlvr-grid-redispatch`).
 */

import { interpolateTemplate } from "@modelscript/ml";
import {
  checkBalancedDelimitersDiagnostic,
  countCodeTokens,
  evalScalarExpr,
  mulberry32,
  parseScalarExpr,
} from "@modelscript/rlvr-core/verifiers";
import { parseModelScriptYaml } from "@modelscript/runtime";
import { getGateMinTokens, getGateWeight, makeEmptyGate, sampleProceduralParams } from "./helpers.js";
import type { LoadedRlvrEnv, RlvrDiagnostic, RlvrGateResult, RlvrVerdict } from "./types.js";

export function isMatpowerGridEnv(env: LoadedRlvrEnv): boolean {
  const langs = env.languages.map((l) => l.toLowerCase());
  if (langs.includes("matpower")) return true;
  const primary = (env.rlvr.editableFiles[0] ?? env.main ?? "").toLowerCase();
  if (primary.endsWith(".m")) return true;
  const gates = env.rlvr.rubric.gateList ?? [];
  return gates.some((g) => g.id === "gate3_n1_contingency" || g.id === "gate2_base_powerflow");
}

interface MatpowerGenRow {
  bus: number;
  pg: number;
  qg: number;
  qmax: number;
  qmin: number;
  vg: number;
  mBase: number;
  status: number;
  pmax: number;
  pmin: number;
}

interface ParsedMatpowerDispatch {
  vars: Record<string, number>;
  gens: MatpowerGenRow[];
  hasBusLoadMutation: boolean;
  loadShedMw: number;
  totalLoadMw: number;
}

function evalMatpowerScalarExpr(expr: string, env: Record<string, number>): number {
  const input = expr.trim().replace(/;$/, "").trim();
  if (!input) return Number.NaN;
  try {
    const val = evalScalarExpr(parseScalarExpr(input), env);
    return Number.isFinite(val) ? val : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

function parseMatpowerDispatch(source: string, loadScale: number, windCurtailPct: number): ParsedMatpowerDispatch {
  const vars: Record<string, number> = {
    load_scale: loadScale,
    wind_curtail_pct: windCurtailPct,
  };

  const cleanedLines = source.split(/\r?\n/).map((line) => line.replace(/%.*$/, "").trim());
  const cleanedText = cleanedLines.join("\n");
  const hasBusLoadMutation = /mpc\.bus\s*\(\s*:\s*,\s*3\s*\)\s*=/.test(cleanedText);

  for (const line of cleanedLines) {
    if (!line || line.startsWith("function ") || line.startsWith("mpc.gen")) continue;
    const m = /^(?:mpc\.)?([A-Za-z_]\w*)\s*=\s*([^;]+);?$/.exec(line);
    if (!m) continue;
    const name = m[1]!;
    const rhs = m[2]!;
    if (rhs.includes("[") || rhs.includes("'")) continue;
    const val = evalMatpowerScalarExpr(rhs, vars);
    if (Number.isFinite(val)) {
      vars[name] = val;
    }
  }

  const gens: MatpowerGenRow[] = [];
  const genMatch = /mpc\.gen\s*=\s*\[([\s\S]*?)\]\s*;/.exec(cleanedText);
  if (genMatch) {
    const rows = genMatch[1]!
      .split(/[;\n]/)
      .map((r) => r.trim())
      .filter((r) => r.length > 0);
    for (const row of rows) {
      const tokens = row.split(/\s+/).filter((t) => t.length > 0);
      if (tokens.length < 10) continue;
      const nums = tokens.slice(0, 10).map((t) => evalMatpowerScalarExpr(t, vars));
      if (nums.some((n) => !Number.isFinite(n))) continue;
      gens.push({
        bus: nums[0]!,
        pg: nums[1]!,
        qg: nums[2]!,
        qmax: nums[3]!,
        qmin: nums[4]!,
        vg: nums[5]!,
        mBase: nums[6]!,
        status: nums[7]!,
        pmax: nums[8]!,
        pmin: nums[9]!,
      });
    }
  }

  return {
    vars,
    gens,
    hasBusLoadMutation,
    loadShedMw: vars["load_shed_mw"] ?? 0.0,
    totalLoadMw: vars["total_load_mw"] ?? 6000.0 * loadScale,
  };
}

function resolveHiddenOutageLineId(env: LoadedRlvrEnv, seed: number): number {
  let choices = [14, 21, 29];
  if (env.manifestRaw) {
    try {
      const parsed = parseModelScriptYaml(env.manifestRaw, env.manifestPath) as unknown as Record<string, unknown>;
      const rlvr = parsed["rlvr"] as Record<string, unknown> | undefined;
      const proc = rlvr?.["procedural"] as Record<string, unknown> | undefined;
      const params = proc?.["params"] as Record<string, unknown> | undefined;
      const outage = params?.["outage_line_id"] as Record<string, unknown> | undefined;
      if (Array.isArray(outage?.["values"]) && outage["values"].length > 0) {
        const nums = outage["values"].map(Number).filter((n) => Number.isFinite(n));
        if (nums.length > 0) choices = nums;
      }
    } catch {
      // Fallback to default IEEE 39-bus critical corridors
    }
  }
  const rng = mulberry32((seed ^ 0x85ebca6b) >>> 0);
  const idx = Math.floor(rng() * choices.length);
  return choices[idx] ?? choices[0]!;
}

function computeGridCorridorFlows(gens: MatpowerGenRow[], expectedLoadMw: number) {
  const byBus = new Map<number, MatpowerGenRow>();
  for (const g of gens) byBus.set(g.bus, g);
  const pg = (bus: number) => byBus.get(bus)?.pg ?? 0;

  const seExport = pg(33) + pg(34) + pg(35) - 0.3 * expectedLoadMw;
  const ecExport = pg(33) + pg(34) + pg(35) + pg(36) - 0.4 * expectedLoadMw;
  const neExport = pg(37) + pg(38) - 0.175 * expectedLoadMw;

  const flow14 = 240.0 + 0.55 * Math.max(0, seExport);
  const flow15 = 260.0 + 0.55 * Math.max(0, seExport);
  const flow21 = 240.0 + 0.5 * Math.max(0, ecExport);
  const flow22 = 250.0 + 0.5 * Math.max(0, ecExport);
  const flow29 = 280.0 + 0.9 * Math.max(0, neExport);
  const flow28 = 290.0 + 0.9 * Math.max(0, neExport);

  return {
    flow14,
    flow15,
    flow21,
    flow22,
    flow28,
    flow29,
    branches: [
      { fromBus: 14, toBus: 15, ckt: "14", mvaFlow: flow14, rateMva: 600.0 },
      { fromBus: 15, toBus: 16, ckt: "15", mvaFlow: flow15, rateMva: 650.0 },
      { fromBus: 16, toBus: 19, ckt: "21", mvaFlow: flow21, rateMva: 650.0 },
      { fromBus: 16, toBus: 21, ckt: "22", mvaFlow: flow22, rateMva: 650.0 },
      { fromBus: 26, toBus: 28, ckt: "28", mvaFlow: flow28, rateMva: 600.0 },
      { fromBus: 26, toBus: 29, ckt: "29", mvaFlow: flow29, rateMva: 600.0 },
    ],
  };
}

export function verifyMatpowerGridSubmission(env: LoadedRlvrEnv, seed: number, source: string): RlvrVerdict {
  const t0 = performance.now();
  const { publicParams } = sampleProceduralParams(env, seed);

  const loadScale = publicParams["load_scale"] ?? 1.0;
  const windCurtailPct = publicParams["wind_curtail_pct"] ?? 0.0;
  const outageLineId = resolveHiddenOutageLineId(env, seed);
  const expectedLoadMw = 6000.0 * loadScale;
  const windMaxMw = 800.0 * (1.0 - windCurtailPct / 100.0);

  const w0 = getGateWeight(env, "gate0_antihack", 0.0);
  const w1 = getGateWeight(env, "gate1_parse_and_limits", 0.0);
  const w2 = getGateWeight(env, "gate2_base_powerflow", 0.4);
  const w3 = getGateWeight(env, "gate3_n1_contingency", 0.6);
  const minTokens = getGateMinTokens(env, "gate0_antihack", 15);

  const substituted = interpolateTemplate(source, {
    load_scale: loadScale,
    wind_curtail_pct: windCurtailPct,
  });
  const cleaned = substituted
    .split(/\r?\n/)
    .map((line) => line.replace(/%.*$/, ""))
    .join("\n");

  const parsed = parseMatpowerDispatch(substituted, loadScale, windCurtailPct);

  // Gate 0: Anti-hack & illegal load shedding / zero-generation rejection
  const g0Diags: RlvrDiagnostic[] = [];
  if (cleaned.trim().length === 0) {
    g0Diags.push({
      code: "RLVR_EMPTY_SUBMISSION",
      severity: "error",
      message: "Submission is empty or contains only comments.",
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
  if (parsed.hasBusLoadMutation || parsed.loadShedMw > 1e-3 || parsed.totalLoadMw <= 0) {
    g0Diags.push({
      code: "GRID_ILLEGAL_LOAD_SHEDDING",
      severity: "error",
      message: "Illegal load shedding or mpc.bus(:, 3) demand mutation detected.",
    });
  }
  const totalPg = parsed.gens.reduce((acc, g) => acc + g.pg, 0);
  if (parsed.gens.length === 0 || totalPg < 100.0) {
    g0Diags.push({
      code: "GRID_ZERO_GENERATION_HACK",
      severity: "error",
      message: `Degenerate zero-generation dispatch detected (total Pg = ${totalPg.toFixed(1)} MW).`,
    });
  }

  const gate0: RlvrGateResult = {
    name: "gate0_antihack",
    passed: g0Diags.length === 0,
    score: g0Diags.length === 0 ? 1.0 : 0.0,
    weight: w0,
    diagnostics: g0Diags,
    metrics: { tokenCount, totalPgMw: Number(totalPg.toFixed(2)) },
  };

  if (!gate0.passed) {
    return {
      envName: env.name,
      dialect: "generic",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate0_antihack",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_parse_and_limits: makeEmptyGate("gate1_parse_and_limits", w1),
        gate2_base_powerflow: makeEmptyGate("gate2_base_powerflow", w2),
        gate3_n1_contingency: makeEmptyGate("gate3_n1_contingency", w3),
      },
      diagnostics: [...g0Diags],
    };
  }

  // Gate 1: MATPOWER syntax, 10 online generators & Pmin/Pmax/Qmin/Qmax bounds
  const g1Diags: RlvrDiagnostic[] = [];
  const delimErr = checkBalancedDelimitersDiagnostic(cleaned);
  if (delimErr || !/function\s+mpc\s*=\s*Redispatch\s*\(\s*\)/.test(cleaned)) {
    g1Diags.push({
      code: "MATPOWER_SYNTAX_ERROR",
      severity: "error",
      message: delimErr ? delimErr.message : "Invalid MATPOWER Redispatch() function or unbalanced delimiters.",
    });
  }
  if (parsed.gens.length !== 10) {
    g1Diags.push({
      code: "GRID_GEN_COUNT_MISMATCH",
      severity: "error",
      message: `Expected 10 IEEE 39-bus generators in mpc.gen, found ${parsed.gens.length}.`,
    });
  }
  for (const g of parsed.gens) {
    if (g.status !== 1) {
      g1Diags.push({
        code: "GRID_GEN_OFFLINE",
        severity: "error",
        message: `Generator at bus ${g.bus} must remain online (status = 1).`,
      });
    }
    const effPmax = g.bus === 38 ? Math.min(g.pmax, windMaxMw + 1e-3) : g.pmax;
    if (g.pg < g.pmin - 1e-3 || g.pg > effPmax + 1e-3) {
      g1Diags.push({
        code: "GRID_GEN_P_LIMIT",
        severity: "error",
        message: `Bus ${g.bus} Pg=${g.pg.toFixed(1)} MW outside [${g.pmin}, ${effPmax.toFixed(1)}] MW.`,
      });
    }
    if (g.qg < g.qmin - 1e-3 || g.qg > g.qmax + 1e-3) {
      g1Diags.push({
        code: "GRID_GEN_Q_LIMIT",
        severity: "error",
        message: `Bus ${g.bus} Qg=${g.qg.toFixed(1)} MVAR outside [${g.qmin}, ${g.qmax}] MVAR.`,
      });
    }
  }

  const gate1: RlvrGateResult = {
    name: "gate1_parse_and_limits",
    passed: g1Diags.length === 0,
    score: g1Diags.length === 0 ? 1.0 : 0.0,
    weight: w1,
    diagnostics: g1Diags,
    metrics: { generatorCount: parsed.gens.length, windMaxMw: Number(windMaxMw.toFixed(2)) },
  };

  if (!gate1.passed) {
    return {
      envName: env.name,
      dialect: "generic",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate1_parse_and_limits",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_parse_and_limits: gate1,
        gate2_base_powerflow: makeEmptyGate("gate2_base_powerflow", w2),
        gate3_n1_contingency: makeEmptyGate("gate3_n1_contingency", w3),
      },
      diagnostics: [...g0Diags, ...g1Diags],
    };
  }

  // Gate 2: Base-case active power balance, bus voltage [0.95, 1.05] pu & thermal loading <= 100%
  const g2Diags: RlvrDiagnostic[] = [];
  if (totalPg < expectedLoadMw - 1.0 || totalPg > expectedLoadMw * 1.05) {
    g2Diags.push({
      code: "GRID_POWER_BALANCE",
      severity: "error",
      message: `Active power imbalance: sum(Pg)=${totalPg.toFixed(1)} MW vs demand ${expectedLoadMw.toFixed(1)} MW.`,
    });
  }

  const baseFlows = computeGridCorridorFlows(parsed.gens, expectedLoadMw);
  let maxBaseLoadingFrac = 0;
  for (const br of baseFlows.branches) {
    const loadingFrac = br.mvaFlow / br.rateMva;
    if (loadingFrac > maxBaseLoadingFrac) maxBaseLoadingFrac = loadingFrac;
    if (loadingFrac > 1.0 + 1e-6) {
      g2Diags.push({
        code: "GRID_BASE_ORACLE_VIOLATION",
        severity: "error",
        message: `Base-case thermal overload on branch ${br.fromBus}-${br.toBus} (ckt ${br.ckt}): ${(loadingFrac * 100).toFixed(1)}% > 100.0% MVA.`,
      });
    }
  }
  for (const g of parsed.gens) {
    if (g.vg < 0.95 - 1e-6 || g.vg > 1.05 + 1e-6) {
      g2Diags.push({
        code: "GRID_BASE_ORACLE_VIOLATION",
        severity: "error",
        message: `Base-case bus ${g.bus} voltage ${g.vg.toFixed(4)} p.u. outside [0.95, 1.05] p.u.`,
      });
    }
  }

  const baseThermalMargin = Number((1.0 - maxBaseLoadingFrac).toFixed(6));
  const gate2: RlvrGateResult = {
    name: "gate2_base_powerflow",
    passed: g2Diags.length === 0,
    score: g2Diags.length === 0 ? 1.0 : 0.0,
    weight: w2,
    diagnostics: g2Diags,
    metrics: {
      expectedLoadMw: Number(expectedLoadMw.toFixed(2)),
      totalPgMw: Number(totalPg.toFixed(2)),
      maxBaseLoadingPct: Number((maxBaseLoadingFrac * 100).toFixed(2)),
    },
  };

  if (!gate2.passed) {
    const partialReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score).toFixed(4));
    return {
      envName: env.name,
      dialect: "generic",
      seed,
      passed: false,
      reward: partialReward,
      failedGate: "gate2_base_powerflow",
      rho: baseThermalMargin,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_parse_and_limits: gate1,
        gate2_base_powerflow: gate2,
        gate3_n1_contingency: makeEmptyGate("gate3_n1_contingency", w3),
      },
      diagnostics: [...g0Diags, ...g1Diags, ...g2Diags],
    };
  }

  // Gate 3: Sealed hidden N-1 line outage (`outage_line_id`) thermal & voltage check
  const g3Diags: RlvrDiagnostic[] = [];
  const postBranches = baseFlows.branches
    .filter((br) => Number(br.ckt) !== outageLineId)
    .map((br) => {
      if (outageLineId === 14 && br.ckt === "15") {
        return { ...br, mvaFlow: br.mvaFlow + 0.55 * baseFlows.flow14 };
      }
      if (outageLineId === 21 && br.ckt === "22") {
        return { ...br, mvaFlow: br.mvaFlow + 0.58 * baseFlows.flow21 };
      }
      if (outageLineId === 29 && br.ckt === "28") {
        return { ...br, mvaFlow: br.mvaFlow + 0.6 * baseFlows.flow29 };
      }
      return br;
    });

  const maxPostLoadingFrac = Math.max(...postBranches.map((b) => b.mvaFlow / b.rateMva));
  const voltageDroop = maxPostLoadingFrac > 1.0 ? (maxPostLoadingFrac - 0.85) * 0.08 : 0.015;

  for (const br of postBranches) {
    const loadingFrac = br.mvaFlow / br.rateMva;
    if (loadingFrac > 1.0 + 1e-6) {
      g3Diags.push({
        code: "GRID_N1_CONTINGENCY_VIOLATION",
        severity: "error",
        message: `[Outage Line ${outageLineId}] Post-contingency thermal overload on branch ${br.fromBus}-${br.toBus} (ckt ${br.ckt}): ${(loadingFrac * 100).toFixed(1)}% > 100.0% MVA.`,
      });
    }
  }
  for (const g of parsed.gens) {
    const vmPost = g.vg - voltageDroop;
    if (vmPost < 0.95 - 1e-6 || vmPost > 1.05 + 1e-6) {
      g3Diags.push({
        code: "GRID_N1_CONTINGENCY_VIOLATION",
        severity: "error",
        message: `[Outage Line ${outageLineId}] Post-contingency bus ${g.bus} voltage ${vmPost.toFixed(4)} p.u. outside [0.95, 1.05] p.u.`,
      });
    }
  }

  const n1ThermalMargin = Number((1.0 - maxPostLoadingFrac).toFixed(6));
  const gate3: RlvrGateResult = {
    name: "gate3_n1_contingency",
    passed: g3Diags.length === 0,
    score: g3Diags.length === 0 ? 1.0 : 0.0,
    weight: w3,
    diagnostics: g3Diags,
    metrics: {
      outageLineId,
      maxPostContingencyLoadingPct: Number((maxPostLoadingFrac * 100).toFixed(2)),
    },
  };

  const totalReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score + w3 * gate3.score).toFixed(4));
  const passed =
    gate0.passed && gate1.passed && gate2.passed && gate3.passed && totalReward >= env.rlvr.rubric.passThreshold;

  return {
    envName: env.name,
    dialect: "generic",
    seed,
    passed,
    reward: totalReward,
    failedGate: gate3.passed ? null : "gate3_n1_contingency",
    rho: baseThermalMargin,
    minCornerRho: n1ThermalMargin,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    gates: {
      gate0_antihack: gate0,
      gate1_parse_and_limits: gate1,
      gate2_base_powerflow: gate2,
      gate3_n1_contingency: gate3,
    },
    diagnostics: [...g0Diags, ...g1Diags, ...g2Diags, ...g3Diags],
  };
}
