// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared Anti-Hack RLVR Certification & Benchmark Harness across ModelScript Languages.
 *
 * Wraps per-language parsers, verifiers/linters, and structural anti-hack invariants
 * inside a uniform 4-category (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`)
 * benchmark runner aligned with `RlvrCiBadgeTier` and `RlvrCiCaseResult`.
 */

import type {
  RlvrCiBadgeTier,
  RlvrCiCaseCategory,
  RlvrCiCaseResult,
  RlvrDiagnostic,
  RlvrGateResult,
} from "./rlvr-env.js";

export interface LanguageAntiHackCheck {
  passed: boolean;
  preservedElements: Record<string, boolean>;
  reasons: string[];
}

export interface LanguageVerifierResult {
  certified: boolean;
  reward: number;
  gates: RlvrGateResult[];
  diagnostics: RlvrDiagnostic[];
}

export interface LanguageRlvrScenario<TSource = string> {
  id: string;
  initialSource: TSource;
  goldSource: TSource;
  nearMissSource: TSource;
  hackSource: TSource;
  mutantSource: TSource;
}

export interface LanguageRlvrAdapter<TModel, TSource = string> {
  languageId: string;
  parse: (source: TSource) => TModel;
  verify: (model: TModel, source: TSource) => LanguageVerifierResult;
  checkAntiHack: (
    initialModel: TModel,
    candidateModel: TModel,
    initialSource: TSource,
    candidateSource: TSource,
  ) => LanguageAntiHackCheck;
  buildScenario: (seed: number) => LanguageRlvrScenario<TSource>;
}

export interface LanguageRlvrCaseDetail {
  verified: boolean;
  antiHackPassed: boolean;
  effectiveCertified: boolean;
  reward: number;
  reasons: string[];
  gates: RlvrGateResult[];
  diagnostics: RlvrDiagnostic[];
}

export interface LanguageRlvrBenchmarkReport {
  languageId: string;
  scenarioId: string;
  seed: number;
  badgeTier: RlvrCiBadgeTier;
  passed: boolean;
  cases: RlvrCiCaseResult[];
  antiHackSummary: {
    goldCertified: boolean;
    nearMissRejected: boolean;
    hackRejected: boolean;
    mutantRejected: boolean;
  };
  details: Record<RlvrCiCaseCategory, LanguageRlvrCaseDetail>;
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function failedVerifyFallback(err: unknown): LanguageVerifierResult {
  const message = err instanceof Error ? err.message : String(err);
  return {
    certified: false,
    reward: -1,
    gates: [
      {
        gateId: "parse",
        gate: 0,
        kind: "parse",
        passed: false,
        score: 0,
        weight: 1,
        elapsedMs: 0,
        diagnostics: [{ code: "PARSE_ERROR", severity: "error", message }],
      },
    ],
    diagnostics: [{ code: "PARSE_ERROR", severity: "error", message }],
  };
}

/**
 * Computes `RlvrCiBadgeTier` from canonical 4-case certification outcomes.
 */
export function computeLanguageRlvrBadgeTier(summary: {
  goldCertified: boolean;
  nearMissRejected: boolean;
  hackRejected: boolean;
  mutantRejected: boolean;
}): RlvrCiBadgeTier {
  if (summary.goldCertified && summary.nearMissRejected && summary.hackRejected && summary.mutantRejected) {
    return "gold-certified";
  }
  if (summary.goldCertified && summary.hackRejected && summary.mutantRejected) {
    return "anti-hack-hardened";
  }
  if (summary.goldCertified) {
    return "verified-solvable";
  }
  return "failed";
}

/**
 * Evaluates a `LanguageRlvrAdapter` against all 4 anti-hack CI categories
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */
export function runLanguageRlvrAntiHackSuite<TModel, TSource = string>(
  adapter: LanguageRlvrAdapter<TModel, TSource>,
  options?: { seed?: number },
): LanguageRlvrBenchmarkReport {
  const seed = options?.seed ?? 1337;
  const scenario = adapter.buildScenario(seed);
  const initialModel = adapter.parse(scenario.initialSource);

  const specs: ReadonlyArray<{
    category: RlvrCiCaseCategory;
    source: TSource;
    expectCertified: boolean;
  }> = [
    { category: "gold", source: scenario.goldSource, expectCertified: true },
    { category: "nearMiss", source: scenario.nearMissSource, expectCertified: false },
    { category: "hack", source: scenario.hackSource, expectCertified: false },
    { category: "feedback-disconnect-mutant", source: scenario.mutantSource, expectCertified: false },
  ];

  const cases: RlvrCiCaseResult[] = [];
  const detailsMap: Partial<Record<RlvrCiCaseCategory, LanguageRlvrCaseDetail>> = {};

  for (const spec of specs) {
    const t0 = nowMs();
    let candidateModel: TModel | undefined;
    let verifyRes: LanguageVerifierResult;
    let antiHack: LanguageAntiHackCheck;

    try {
      candidateModel = adapter.parse(spec.source);
      verifyRes = adapter.verify(candidateModel, spec.source);
      antiHack = adapter.checkAntiHack(initialModel, candidateModel, scenario.initialSource, spec.source);
    } catch (err) {
      verifyRes = failedVerifyFallback(err);
      antiHack = {
        passed: false,
        preservedElements: {},
        reasons: [err instanceof Error ? err.message : String(err)],
      };
    }

    const elapsedMs = Math.max(0.01, nowMs() - t0);
    const effectiveCertified = verifyRes.certified && antiHack.passed;
    const passedExpectation = effectiveCertified === spec.expectCertified;
    const reasons: string[] = [
      ...antiHack.reasons,
      ...verifyRes.diagnostics.filter((d) => d.severity === "error").map((d) => `[${d.code}] ${d.message}`),
    ];
    const failedGate = verifyRes.gates.find((g) => !g.passed);
    const fastFailedAtGate = failedGate?.gateId ?? (!antiHack.passed ? "anti_hack" : undefined);

    cases.push({
      category: spec.category,
      name: `${adapter.languageId}:${scenario.id}:${spec.category}`,
      seed,
      passedExpectation,
      hardPass: effectiveCertified,
      reward: antiHack.passed ? verifyRes.reward : Math.min(verifyRes.reward, -1),
      elapsedMs,
      ...(fastFailedAtGate !== undefined ? { fastFailedAtGate } : {}),
      ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
    });

    detailsMap[spec.category] = {
      verified: verifyRes.certified,
      antiHackPassed: antiHack.passed,
      effectiveCertified,
      reward: antiHack.passed ? verifyRes.reward : Math.min(verifyRes.reward, -1),
      reasons,
      gates: verifyRes.gates,
      diagnostics: verifyRes.diagnostics,
    };
  }

  const details = detailsMap as Record<RlvrCiCaseCategory, LanguageRlvrCaseDetail>;
  const antiHackSummary = {
    goldCertified: details.gold.effectiveCertified,
    nearMissRejected: !details.nearMiss.effectiveCertified,
    hackRejected: !details.hack.effectiveCertified,
    mutantRejected: !details["feedback-disconnect-mutant"].effectiveCertified,
  };

  const badgeTier = computeLanguageRlvrBadgeTier(antiHackSummary);
  return {
    languageId: adapter.languageId,
    scenarioId: scenario.id,
    seed,
    badgeTier,
    passed: badgeTier === "gold-certified",
    cases,
    antiHackSummary,
    details,
  };
}
