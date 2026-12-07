// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Generic fallback & basic SPICE netlist RLVR verifier.
 */

import { checkBalancedDelimitersDiagnostic, countCodeTokens, stripComments } from "@modelscript/rlvr-core/verifiers";
import { buildFailedVerdict, getGateMinTokens, makeEmptyGate } from "./helpers.js";
import type { LoadedRlvrEnv, RlvrDiagnostic, RlvrGateResult, RlvrVerdict } from "./types.js";

export function verifyGenericOrSpiceFallback(
  env: LoadedRlvrEnv,
  seed: number,
  source: string,
  dialect: "spice" | "generic",
): RlvrVerdict {
  const t0 = performance.now();
  const minTokens = getGateMinTokens(env, "gate0_antihack", 10);

  // Strip comments (SPICE `*` full-line comments, `;` inline comments, or C-style comments)
  let cleaned = source;
  if (dialect === "spice") {
    cleaned = source
      .split(/\r?\n/)
      .filter((line) => !/^\s*\*/.test(line))
      .map((line) => line.replace(/;.*$/, ""))
      .join("\n");
  } else {
    cleaned = stripComments(source);
  }

  const g0Diags: RlvrDiagnostic[] = [];
  if (cleaned.trim().length === 0) {
    g0Diags.push({
      code: "RLVR_EMPTY_SUBMISSION",
      severity: "error",
      message: "Submission is empty or contains only comments.",
    });
  }

  const delimErr = checkBalancedDelimitersDiagnostic(cleaned);
  if (delimErr) {
    g0Diags.push(delimErr);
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
    weight: 0.4,
    diagnostics: g0Diags,
    metrics: { tokenCount },
  };

  if (!gate0.passed) {
    return buildFailedVerdict({
      envName: env.name,
      dialect,
      seed,
      failedGate: "gate0_antihack",
      t0,
      gates: {
        gate0_antihack: gate0,
        gate1_syntax_and_symbols: makeEmptyGate("gate1_syntax_and_symbols", 0.6),
      },
      diagnostics: [...g0Diags],
    });
  }

  const g1Diags: RlvrDiagnostic[] = [];
  if (dialect === "spice") {
    const lines = cleaned
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const componentLines = lines.filter((l) => /^[RCLVDIQMXEGFHKSTUWZ][A-Za-z0-9_]*\s+\S+\s+\S+/i.test(l));
    if (componentLines.length === 0) {
      g1Diags.push({
        code: "RLVR_SPICE_NO_COMPONENTS",
        severity: "error",
        message: "SPICE netlist contains no valid circuit component instances (R/C/L/V/I/D/Q/M/X/...).",
      });
    }
    const subcktCount = lines.filter((l) => /^\.subckt\b/i.test(l)).length;
    const endsCount = lines.filter((l) => /^\.ends\b/i.test(l)).length;
    if (subcktCount !== endsCount) {
      g1Diags.push({
        code: "RLVR_SPICE_SUBCKT_MISMATCH",
        severity: "error",
        message: `Unbalanced SPICE .subckt/.ends blocks (${subcktCount} .subckt vs ${endsCount} .ends).`,
      });
    }
  }

  // Required symbols declared in rubric gateList (if any)
  const requiredSymbols = new Set<string>();
  for (const g of env.rlvr.rubric.gateList ?? []) {
    for (const sym of g.requiredSymbols ?? []) requiredSymbols.add(sym);
    for (const sym of g.requiredInputs ?? []) requiredSymbols.add(sym);
    for (const sym of g.requiredOutputs ?? []) requiredSymbols.add(sym);
  }
  for (const sym of requiredSymbols) {
    const re = new RegExp(`\\b${sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
    if (!re.test(cleaned)) {
      g1Diags.push({
        code: "RLVR_MISSING_SYMBOL",
        severity: "error",
        message: `Required symbol '${sym}' not found in ${dialect} submission.`,
      });
    }
  }

  const gate1: RlvrGateResult = {
    name: "gate1_syntax_and_symbols",
    passed: g1Diags.length === 0,
    score: g1Diags.length === 0 ? 1.0 : 0.0,
    weight: 0.6,
    diagnostics: g1Diags,
  };

  const totalReward = Number((gate0.weight * gate0.score + gate1.weight * gate1.score).toFixed(4));
  const passed = gate0.passed && gate1.passed && totalReward >= env.rlvr.rubric.passThreshold;

  return {
    envName: env.name,
    dialect,
    seed,
    passed,
    reward: totalReward,
    failedGate: gate1.passed ? null : "gate1_syntax_and_symbols",
    rho: passed ? 1.0 : -1.0,
    minCornerRho: null,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    gates: {
      gate0_antihack: gate0,
      gate1_syntax_and_symbols: gate1,
    },
    diagnostics: [...g0Diags, ...g1Diags],
  };
}
