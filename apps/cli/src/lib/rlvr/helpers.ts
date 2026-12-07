// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared RLVR parameter sampling, rubric lookup, and gate/verdict builders.
 */

import { mulberry32 } from "@modelscript/rlvr-core/verifiers";
import type {
  LoadedRlvrEnv,
  RlvrDiagnostic,
  RlvrDialect,
  RlvrGateResult,
  RlvrParamRange,
  RlvrVerdict,
} from "./types.js";

function sampleParamMap(ranges: Record<string, RlvrParamRange>, rng: () => number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of Object.keys(ranges).sort()) {
    const r = ranges[key]!;
    const u = rng();
    const raw = r.min + u * (r.max - r.min);
    // Deterministic 8-significant-digit rounding to prevent cross-platform drift
    out[key] = Number(raw.toPrecision(8));
  }
  return out;
}

export function sampleProceduralParams(
  env: LoadedRlvrEnv,
  seed: number,
): { publicParams: Record<string, number>; hiddenParams: Record<string, number> } {
  const rngPublic = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  const rngHidden = mulberry32((seed ^ 0x85ebca6b) >>> 0);
  return {
    publicParams: sampleParamMap(env.rlvr.procedural.publicParams, rngPublic),
    hiddenParams: sampleParamMap(env.rlvr.procedural.hiddenParams, rngHidden),
  };
}

export function makeEmptyGate(name: string, weight: number): RlvrGateResult {
  return {
    name,
    passed: false,
    score: 0.0,
    weight,
    diagnostics: [],
  };
}

export function buildFailedVerdict(params: {
  envName: string;
  dialect: RlvrDialect;
  seed: number;
  reward?: number;
  failedGate: string;
  rho?: number | null;
  minCornerRho?: number | null;
  t0: number;
  gates: Record<string, RlvrGateResult>;
  diagnostics: RlvrDiagnostic[];
}): RlvrVerdict {
  return {
    envName: params.envName,
    dialect: params.dialect,
    seed: params.seed,
    passed: false,
    reward: params.reward ?? 0.0,
    failedGate: params.failedGate,
    rho: params.rho ?? null,
    minCornerRho: params.minCornerRho ?? null,
    elapsedMs: Number((performance.now() - params.t0).toFixed(2)),
    gates: params.gates,
    diagnostics: params.diagnostics,
  };
}

export function getGateWeight(env: LoadedRlvrEnv, gateId: string, fallback: number): number {
  const item = env.rlvr.rubric.gateList?.find((g) => g.id === gateId);
  return item?.weight ?? fallback;
}

export function getGateMinTokens(env: LoadedRlvrEnv, gateId: string, fallback: number): number {
  const item = env.rlvr.rubric.gateList?.find((g) => g.id === gateId);
  return item?.minTokenCount ?? fallback;
}
