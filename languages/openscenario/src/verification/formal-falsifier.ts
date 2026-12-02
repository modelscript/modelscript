// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/openscenario — Quantitative STL-Guided Formal Falsifier.
 *
 * Searches bounded scenario parameter boxes using seeded stratified Latin-Hypercube
 * sampling followed by coordinate-shrinking and Nelder-Mead local refinement to
 * minimize STL quantitative robustness until a counterexample (rho < 0) is found.
 */

import type { OpenDriveDocument } from "@modelscript/opendrive";
import { serializeOpenScenario, updateXoscParameters } from "../parser/openscenario-parser.js";
import { simulateScenario } from "../solvers/scenario-orchestrator.js";
import type { OpenScenarioDocument } from "../types.js";
import { evaluateScenarioStl, type NamedStlSpec, type ScenarioStlReport } from "./stl-specs.js";

export interface ParameterDomain {
  name: string;
  min: number;
  max: number;
}

export interface FalsificationOptions {
  domains: ParameterDomain[];
  maxEvaluations?: number | undefined;
  duration?: number | undefined;
  stepSize?: number | undefined;
  roadNetwork?: OpenDriveDocument | undefined;
  frictionMu?: number | undefined;
  gravity?: number | undefined;
  specs?: NamedStlSpec[] | undefined;
  seed?: number | undefined;
}

export interface FalsificationResult {
  status: "FALSIFIED" | "NO_COUNTEREXAMPLE_FOUND";
  worstRobustness: number;
  bestParams: Record<string, number>;
  counterexampleXosc?: string | undefined;
  evaluations: number;
  stlReport: ScenarioStlReport;
}

/**
 * Deterministic seeded PRNG (Mulberry32).
 */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function vectorToParams(domains: readonly ParameterDomain[], vec: readonly number[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (let i = 0; i < domains.length; i++) {
    const dom = domains[i];
    if (!dom) continue;
    const raw = vec[i] ?? 0.5 * (dom.min + dom.max);
    out[dom.name] = Math.min(dom.max, Math.max(dom.min, raw));
  }
  return out;
}

function clampVector(domains: readonly ParameterDomain[], vec: readonly number[]): number[] {
  return domains.map((dom, i) => {
    const raw = vec[i] ?? 0.5 * (dom.min + dom.max);
    return Math.min(dom.max, Math.max(dom.min, raw));
  });
}

function buildCounterexampleXosc(doc: OpenScenarioDocument, bestParams: Record<string, number>): string {
  if (doc.rawXml) {
    return updateXoscParameters(doc.rawXml, bestParams);
  }
  const clonedParams = doc.parameters.map((p) => {
    const override = bestParams[p.name];
    return override !== undefined ? { ...p, value: String(override) } : { ...p };
  });
  for (const [k, v] of Object.entries(bestParams)) {
    if (!clonedParams.some((p) => p.name === k)) {
      clonedParams.push({ name: k, parameterType: "double", value: String(v) });
    }
  }
  return serializeOpenScenario({ ...doc, parameters: clonedParams });
}

/**
 * Performs quantitative STL-guided falsification over a bounded parameter box.
 */
export function falsifyScenario(doc: OpenScenarioDocument, options: FalsificationOptions): FalsificationResult {
  const domains = options.domains;
  const maxEvaluations = Math.max(1, Math.floor(options.maxEvaluations ?? 80));
  const duration = options.duration ?? 10.0;
  const stepSize = options.stepSize ?? 0.1;
  const seed = options.seed ?? 42;
  const rng = createSeededRng(seed);

  let evaluations = 0;
  let bestRobustness = Infinity;
  let bestVec: number[] = domains.map((d) => 0.5 * (d.min + d.max));
  let bestParams: Record<string, number> = vectorToParams(domains, bestVec);
  let bestReport: ScenarioStlReport | undefined;

  const evaluatePoint = (vec: readonly number[]): { vec: number[]; rho: number; report: ScenarioStlReport } => {
    const clamped = clampVector(domains, vec);
    const params = vectorToParams(domains, clamped);
    const simRes = simulateScenario(doc, {
      duration,
      stepSize,
      roadNetwork: options.roadNetwork,
      frictionMu: options.frictionMu,
      gravity: options.gravity,
      parameterOverrides: params,
    });
    const report = evaluateScenarioStl(simRes, options.specs, {
      frictionMu: options.frictionMu,
      gravity: options.gravity,
    });
    evaluations++;
    const rho = report.minRobustness;
    if (rho < bestRobustness || bestReport === undefined) {
      bestRobustness = rho;
      bestVec = clamped;
      bestParams = params;
      bestReport = report;
    }
    return { vec: clamped, rho, report };
  };

  const isFalsified = (): boolean => bestReport !== undefined && (bestRobustness < 0 || !bestReport.isSatisfied);

  if (domains.length === 0) {
    evaluatePoint([]);
  } else {
    const dim = domains.length;
    const candidates: number[][] = [];

    // 1. Midpoint
    candidates.push(domains.map((d) => 0.5 * (d.min + d.max)));

    // 2. Corners (exhaustive for dim <= 3)
    if (dim <= 3 && maxEvaluations > 2) {
      const numCorners = 1 << dim;
      for (let mask = 0; mask < numCorners && candidates.length < maxEvaluations; mask++) {
        candidates.push(domains.map((d, j) => ((mask >> j) & 1 ? d.max : d.min)));
      }
    }

    // 3. Stratified Latin Hypercube samples
    const exploreBudget = Math.max(1, Math.floor(maxEvaluations * 0.65));
    const lhsCount = Math.max(0, exploreBudget - candidates.length);
    if (lhsCount > 0) {
      const perms: number[][] = [];
      for (let j = 0; j < dim; j++) {
        const p = Array.from({ length: lhsCount }, (_, idx) => idx);
        for (let k = lhsCount - 1; k > 0; k--) {
          const swapIdx = Math.floor(rng() * (k + 1));
          const tmp = p[k] ?? k;
          p[k] = p[swapIdx] ?? swapIdx;
          p[swapIdx] = tmp;
        }
        perms.push(p);
      }
      for (let i = 0; i < lhsCount; i++) {
        const sample: number[] = [];
        for (let j = 0; j < dim; j++) {
          const dom = domains[j];
          const permRow = perms[j];
          if (!dom || !permRow) continue;
          const stratum = permRow[i] ?? i;
          const u = (stratum + rng()) / lhsCount;
          sample.push(dom.min + u * (dom.max - dom.min));
        }
        candidates.push(sample);
      }
    }

    const evaluatedPoints: { vec: number[]; rho: number }[] = [];
    for (const cand of candidates) {
      if (evaluations >= maxEvaluations || isFalsified()) break;
      const res = evaluatePoint(cand);
      evaluatedPoints.push({ vec: res.vec, rho: res.rho });
    }

    // 4. Local refinement: coordinate-shrinking pattern search + Nelder-Mead simplex reflection
    if (!isFalsified() && evaluations < maxEvaluations) {
      const stepFrac = domains.map((d) => 0.25 * (d.max - d.min));
      for (let iter = 0; iter < 16 && evaluations < maxEvaluations && !isFalsified(); iter++) {
        let improved = false;
        for (let j = 0; j < dim && evaluations < maxEvaluations && !isFalsified(); j++) {
          const delta = stepFrac[j] ?? 0;
          if (delta <= 1e-9) continue;

          for (const dir of [-1, 1]) {
            if (evaluations >= maxEvaluations || isFalsified()) break;
            const probe = [...bestVec];
            probe[j] = (probe[j] ?? 0) + dir * delta;
            const prevBest = bestRobustness;
            const res = evaluatePoint(probe);
            evaluatedPoints.push({ vec: res.vec, rho: res.rho });
            if (res.rho < prevBest) {
              improved = true;
            }
          }
        }
        if (!improved) {
          for (let j = 0; j < dim; j++) {
            stepFrac[j] = (stepFrac[j] ?? 0) * 0.5;
          }
        }
      }

      // Nelder-Mead reflection/contraction if budget still remains
      if (!isFalsified() && evaluations < maxEvaluations && evaluatedPoints.length >= dim + 1) {
        evaluatedPoints.sort((a, b) => a.rho - b.rho);
        const simplex = evaluatedPoints.slice(0, dim + 1);
        while (evaluations < maxEvaluations && !isFalsified()) {
          simplex.sort((a, b) => a.rho - b.rho);
          const centroid = new Array<number>(dim).fill(0);
          for (let i = 0; i < dim; i++) {
            const pt = simplex[i];
            if (!pt) continue;
            for (let j = 0; j < dim; j++) {
              centroid[j] = (centroid[j] ?? 0) + (pt.vec[j] ?? 0) / dim;
            }
          }
          const worst = simplex[dim];
          const secondWorst = simplex[dim - 1];
          const best = simplex[0];
          if (!worst || !secondWorst || !best) break;

          const reflected = centroid.map((c, j) => c + (c - (worst.vec[j] ?? 0)));
          const reflRes = evaluatePoint(reflected);
          if (reflRes.rho < secondWorst.rho) {
            simplex[dim] = { vec: reflRes.vec, rho: reflRes.rho };
          } else {
            const contracted = best.vec.map((b, j) => 0.5 * (b + (worst.vec[j] ?? 0)));
            const contRes = evaluatePoint(contracted);
            simplex[dim] = { vec: contRes.vec, rho: contRes.rho };
            if (contRes.rho >= worst.rho) break;
          }
        }
      }
    }
  }

  const falsified = isFalsified();
  const report =
    bestReport ??
    evaluateScenarioStl(
      simulateScenario(doc, {
        duration,
        stepSize,
        roadNetwork: options.roadNetwork,
        frictionMu: options.frictionMu,
        gravity: options.gravity,
        parameterOverrides: bestParams,
      }),
      options.specs,
      { frictionMu: options.frictionMu, gravity: options.gravity },
    );

  if (falsified) {
    return {
      status: "FALSIFIED",
      worstRobustness: bestRobustness,
      bestParams,
      counterexampleXosc: buildCounterexampleXosc(doc, bestParams),
      evaluations,
      stlReport: report,
    };
  }

  return {
    status: "NO_COUNTEREXAMPLE_FOUND",
    worstRobustness: bestRobustness,
    bestParams,
    evaluations,
    stlReport: report,
  };
}
