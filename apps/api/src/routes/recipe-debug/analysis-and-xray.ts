// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  analyzeGeometricCoverage,
  analyzeRecipePreFlight,
  auditIsomorphicContamination,
  auditTrainEvalContamination,
  diagnoseExampleXRay,
  diffDatasetVersions,
  synthesizeConstrainedVariants,
} from "@modelscript/ml";
import { ConstrainedZonotope, type HypergraphTokenOverride } from "@modelscript/runtime";
import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import type { LibraryDatabase } from "../../database.js";
import { optionalAuth } from "../../middleware/auth-middleware.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { evaluateFormalGatesForCandidate, passesAllFormalGates } from "../rlhf-arena.js";
import {
  applyLinearConstraintToZonotope,
  findConflictingConstraintIds,
  loadDiskAnnIndexedSymbols,
  normalizeConstraintParams,
  normalizeExampleInputs,
  normalizeLinearConstraints,
  resolveCallerOrgId,
} from "./recipe-helpers.js";

export function analysisAndXrayRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  /**
   * POST /api/v1/recipes/preflight
   * Runs Recipe Pre-Flight Analyzer with automatic live DiskANN symbol coverage auditing.
   */
  router.post("/preflight", optionalAuth, (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        examples?: unknown;
        batchSize?: unknown;
        mCap?: unknown;
        includeDiskAnnCoverage?: unknown;
      };

      const examples = normalizeExampleInputs(body.examples);
      if (!examples) {
        return res.status(400).json({ error: "examples array of { uri, dialect, source } objects is required." });
      }

      const batchSize =
        typeof body.batchSize === "number" && Number.isFinite(body.batchSize) && body.batchSize > 0
          ? Math.floor(body.batchSize)
          : undefined;
      const mCap =
        typeof body.mCap === "number" && Number.isFinite(body.mCap) && body.mCap > 0
          ? Math.floor(body.mCap)
          : undefined;
      const includeDiskAnnCoverage = body.includeDiskAnnCoverage !== false;

      const indexedDiskAnnSymbols = includeDiskAnnCoverage
        ? loadDiskAnnIndexedSymbols(database, resolveCallerOrgId(req))
        : undefined;

      const report = analyzeRecipePreFlight(examples, {
        ...(batchSize !== undefined ? { batchSize } : {}),
        ...(mCap !== undefined ? { mCap } : {}),
        ...(indexedDiskAnnSymbols !== undefined ? { indexedDiskAnnSymbols } : {}),
      });

      return res.json(report);
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to run recipe pre-flight analysis") });
    }
  });

  /**
   * POST /api/v1/recipes/diff
   * Semantic dataset version diff (`v1..v2`) reporting added/removed/modified URIs,
   * dialect deltas, m_init shifts, estimated GPU activation memory multiplier, and reward-hacking delta.
   */
  router.post("/diff", optionalAuth, (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { before?: unknown; after?: unknown };
      const before = normalizeExampleInputs(body.before);
      const after = normalizeExampleInputs(body.after);
      if (!before || !after) {
        return res.status(400).json({ error: "before and after arrays of { uri, dialect, source } are required." });
      }

      const diff = diffDatasetVersions(before, after);
      return res.json(diff);
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to diff dataset versions") });
    }
  });

  /**
   * POST /api/v1/recipes/decontaminate
   * Scans training examples against held-out eval examples for exact hash matches, 4-gram Jaccard near-duplicates,
   * and (when `isomorphic === true`) renaming-/rescaling-invariant hypergraph isomorphism leaks.
   */
  router.post("/decontaminate", optionalAuth, (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        train?: unknown;
        eval?: unknown;
        nearDuplicateThreshold?: unknown;
        isomorphic?: unknown;
      };
      const train = normalizeExampleInputs(body.train);
      const evalExamples = normalizeExampleInputs(body.eval);
      if (!train || !evalExamples) {
        return res.status(400).json({ error: "train and eval arrays of { uri, dialect, source } are required." });
      }

      const threshold =
        typeof body.nearDuplicateThreshold === "number" &&
        Number.isFinite(body.nearDuplicateThreshold) &&
        body.nearDuplicateThreshold > 0 &&
        body.nearDuplicateThreshold <= 1
          ? body.nearDuplicateThreshold
          : undefined;

      const report = auditTrainEvalContamination(train, evalExamples, threshold);
      if (body.isomorphic === true) {
        const isomorphicReport = auditIsomorphicContamination(train, evalExamples, threshold);
        return res.json({
          ...report,
          isomorphicReport,
        });
      }
      return res.json(report);
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to run train/eval decontamination audit") });
    }
  });

  /**
   * POST /api/v1/recipes/coverage-and-fill
   * Profiles geometric `m_init` band & numeric parameter coverage to detect manifold holes,
   * then synthesizes ConstrainedZonotope parameter variants from `seedSource` (or the first
   * example's source) and runs all 4 formal verification gates on every synthesized candidate.
   */
  router.post("/coverage-and-fill", optionalAuth, (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        examples?: unknown;
        seedSource?: unknown;
        dialect?: unknown;
        count?: unknown;
        deltaFraction?: unknown;
        seed?: unknown;
      };

      const examples = normalizeExampleInputs(body.examples);
      if (!examples) {
        return res.status(400).json({ error: "examples array of { uri, dialect, source } objects is required." });
      }

      const coverage = analyzeGeometricCoverage(examples);

      const explicitSeed = typeof body.seedSource === "string" && body.seedSource.trim() ? body.seedSource : null;
      const firstNonEmptyExample = examples.find((ex) => ex.source.trim().length > 0);
      const resolvedSeed = explicitSeed ?? firstNonEmptyExample?.source ?? null;
      const resolvedDialect =
        typeof body.dialect === "string" && body.dialect.trim()
          ? body.dialect.trim().toLowerCase()
          : (firstNonEmptyExample?.dialect ?? "modelica");
      const resolvedSeedUri = explicitSeed ? `seed://inline.${resolvedDialect}` : firstNonEmptyExample?.uri;
      const count =
        typeof body.count === "number" && Number.isFinite(body.count) && body.count >= 0
          ? Math.min(32, Math.floor(body.count))
          : 4;
      const deltaFraction =
        typeof body.deltaFraction === "number" && Number.isFinite(body.deltaFraction) && body.deltaFraction >= 0
          ? body.deltaFraction
          : 0.12;
      const rngSeed = typeof body.seed === "number" && Number.isFinite(body.seed) ? Math.floor(body.seed) : undefined;

      if (!resolvedSeed) {
        return res.json({
          coverage,
          coverageScore: coverage.coverageScore,
          mInitBands: coverage.mInitBands,
          parameterRanges: coverage.parameterRanges,
          manifoldHoles: coverage.manifoldHoles,
          synthesis: null,
          variants: [],
        });
      }

      const synthesisResult = synthesizeConstrainedVariants(resolvedSeed, resolvedDialect, {
        count,
        relativePerturbation: deltaFraction,
        ...(resolvedSeedUri ? { uri: resolvedSeedUri } : {}),
        ...(rngSeed !== undefined ? { seed: rngSeed } : {}),
      });

      const certifiedVariants = synthesisResult.variants.map((variant, index) => {
        const cert = evaluateFormalGatesForCandidate(variant.source, resolvedDialect);
        return {
          index,
          uri: variant.hypergraph.uri,
          exampleId: variant.hypergraph.exampleId,
          dialect: resolvedDialect,
          source: variant.source,
          parameters: variant.parameters,
          xi: variant.xi,
          mInit: variant.hypergraph.mInit,
          tokenCount: variant.hypergraph.tokenIds.length,
          formalCert: {
            gate1GlrSyntax: cert.gate1GlrSyntax,
            gate2QudvUnits: cert.gate2QudvUnits,
            gate3SmtFeasibility: cert.gate3SmtFeasibility,
            gate4DaeBalance: cert.gate4DaeBalance,
            ...(cert.cadClearance !== undefined ? { cadClearance: cert.cadClearance } : {}),
            diagnostics: cert.diagnostics,
          },
          gatePassed: passesAllFormalGates(cert),
        };
      });

      return res.json({
        coverage,
        coverageScore: coverage.coverageScore,
        mInitBands: coverage.mInitBands,
        parameterRanges: coverage.parameterRanges,
        manifoldHoles: coverage.manifoldHoles,
        synthesis: {
          feasible: synthesisResult.feasible,
          dialect: resolvedDialect,
          seedUri: resolvedSeedUri ?? null,
          deltaFraction,
          parameterNames: synthesisResult.parameterNames,
          nominalParameters: synthesisResult.nominalParameters,
          zonotope: {
            dim: synthesisResult.constrainedZonotope.dim,
            numGenerators: synthesisResult.constrainedZonotope.numGenerators,
            center: synthesisResult.constrainedZonotope.center,
          },
          variantCount: certifiedVariants.length,
          certifiedPassCount: certifiedVariants.filter((v) => v.gatePassed).length,
          variants: certifiedVariants,
        },
        variants: certifiedVariants,
      });
    } catch (err) {
      return res
        .status(500)
        .json({ error: publicErrorMessage(err, "Failed to analyze geometric coverage and synthesize fill variants") });
    }
  });

  /**
   * POST /api/v1/recipes/check-constraints
   * Evaluates exact feasibility, tightened parameter intervals, volume retention, and conflicting
   * constraint IDs for a box of uncertain parameters intersected with linear constraints using
   * `ConstrainedZonotope` arithmetic.
   */
  router.post("/check-constraints", optionalAuth, (req: Request, res: Response) => {
    const startMs = performance.now();
    try {
      const body = (req.body ?? {}) as {
        params?: unknown;
        constraints?: unknown;
        stressScale?: unknown;
      };

      const params = normalizeConstraintParams(body.params);
      if (!params) {
        return res.status(400).json({
          error:
            "params must be a non-empty array of { name, nominal, halfWidth } objects with unique names and halfWidth >= 0.",
        });
      }

      const constraints = normalizeLinearConstraints(body.constraints);
      if (!constraints) {
        return res.status(400).json({
          error: "constraints must be an array of { id, coeffs, sense, rhs } linear constraint objects.",
        });
      }

      const rawStressScale = body.stressScale;
      const stressScale =
        typeof rawStressScale === "number" && Number.isFinite(rawStressScale)
          ? Math.max(0, Math.min(5, rawStressScale))
          : 1.0;

      const n = params.length;
      const paramIndex = new Map<string, number>();
      const center = new Array<number>(n);
      const scaledHalfWidths = new Array<number>(n);
      const nominalBounds: Record<string, [number, number]> = {};
      const generators: number[][] = [];

      for (let i = 0; i < n; i++) {
        const p = params[i]!;
        const scaledHw = p.halfWidth * stressScale;
        paramIndex.set(p.name, i);
        center[i] = p.nominal;
        scaledHalfWidths[i] = scaledHw;
        nominalBounds[p.name] = [p.nominal - scaledHw, p.nominal + scaledHw];

        const col = new Array<number>(n).fill(0);
        col[i] = scaledHw;
        generators.push(col);
      }

      const baseCz = new ConstrainedZonotope(center, generators);
      let fullCz = baseCz;
      for (const constraint of constraints) {
        fullCz = applyLinearConstraintToZonotope(fullCz, constraint, paramIndex, n);
      }

      let feasible = fullCz.isFeasible();
      const tightenedBounds: Record<string, [number, number]> = {};
      let volumeRetention = 0;

      if (feasible) {
        const intervals = fullCz.toIntervals();
        const hasEmptyAxis = intervals.some(
          (iv) => !Number.isFinite(iv.lo) || !Number.isFinite(iv.hi) || iv.lo > iv.hi + 1e-6,
        );
        if (hasEmptyAxis) {
          feasible = false;
        } else {
          const retentionRatios: number[] = [];
          for (let i = 0; i < n; i++) {
            const p = params[i]!;
            const scaledHw = scaledHalfWidths[i]!;
            const nomLo = p.nominal - scaledHw;
            const nomHi = p.nominal + scaledHw;
            const iv = intervals[i];
            const rawLo = iv && Number.isFinite(iv.lo) ? iv.lo : nomLo;
            const rawHi = iv && Number.isFinite(iv.hi) ? iv.hi : nomHi;
            const lo = Math.max(nomLo, Math.min(nomHi, rawLo));
            const hi = Math.max(lo, Math.min(nomHi, rawHi));
            tightenedBounds[p.name] = [lo, hi];

            const nominalWidth = 2 * scaledHw;
            if (nominalWidth > 1e-12) {
              retentionRatios.push(Math.max(0, Math.min(1, (hi - lo) / nominalWidth)));
            }
          }

          if (retentionRatios.length === 0) {
            volumeRetention = 1;
          } else if (retentionRatios.some((r) => r <= 0)) {
            volumeRetention = 0;
          } else {
            const logSum = retentionRatios.reduce((acc, r) => acc + Math.log(r), 0);
            volumeRetention = Math.max(0, Math.min(1, Math.exp(logSum / retentionRatios.length)));
          }
        }
      }

      const conflictingConstraintIds = feasible ? [] : findConflictingConstraintIds(baseCz, constraints, paramIndex, n);

      const elapsedMs = Math.round((performance.now() - startMs) * 1000) / 1000;

      return res.status(200).json({
        feasible,
        engine: "constrained-zonotope",
        conflictingConstraintIds,
        tightenedBounds,
        nominalBounds,
        volumeRetention,
        paramCount: n,
        constraintCount: constraints.length,
        elapsedMs,
      });
    } catch (err) {
      return res
        .status(500)
        .json({ error: publicErrorMessage(err, "Failed to evaluate ConstrainedZonotope constraints") });
    }
  });

  /**
   * POST /api/v1/recipes/xray
   * Runs a 1-step Dynamic-m X-Ray forward pass producing token heatmap, generator lifecycle waterfall, and ξ* worst-case corner.
   */
  router.post("/xray", optionalAuth, async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        source?: unknown;
        dialect?: unknown;
        uri?: unknown;
        computeDialM?: unknown;
        overrides?: unknown;
      };

      if (typeof body.source !== "string" || !body.source.trim()) {
        return res.status(400).json({ error: "Non-empty source string is required." });
      }
      const dialect =
        typeof body.dialect === "string" && body.dialect.trim() ? body.dialect.trim().toLowerCase() : "modelica";
      const uri = typeof body.uri === "string" && body.uri.trim() ? body.uri.trim() : undefined;
      const computeDialM =
        typeof body.computeDialM === "number" && Number.isFinite(body.computeDialM) && body.computeDialM >= 0
          ? Math.floor(body.computeDialM)
          : undefined;
      const overrides = Array.isArray(body.overrides) ? (body.overrides as HypergraphTokenOverride[]) : undefined;

      const diagnostics = await diagnoseExampleXRay(body.source, dialect, {
        ...(uri !== undefined ? { uri } : {}),
        ...(computeDialM !== undefined ? { computeDialM } : {}),
        ...(overrides !== undefined ? { overrides } : {}),
      });

      return res.json(diagnostics);
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to execute example X-Ray diagnostics") });
    }
  });

  return router;
}
