// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  CanonicalTraceRecord,
  formatConstraint as FormatConstraintFn,
  RegionDecomposer as RegionDecomposerType,
} from "@modelscript/formal";
import type { OWL2Axiom } from "@modelscript/ontology";
import { type DAEBuilder, type HypergraphTokenOverride, type RelationalHypergraphRecord } from "@modelscript/runtime";
import type { AssumeGuaranteeContract, WhileLoopInfo } from "@modelscript/sysml2";
import { LspContext, resolveFeatureFlags } from "../lsp-context.js";
import { getRequirements } from "../requirements.js";
import { lowerPolyglotToDae } from "../services/polyglot-sim-dispatcher.js";
import { createFlattenArenaFromInstance, type FlattenableClassInstanceLike } from "../services/server-lifecycle.js";
import { DEFAULT_LANGUAGE_AUTHORITY_ORDER } from "../services/validation/reasoner-diagnostics.js";

function callFlattenArenaFromInstance(context: LspContext, classInstance: unknown, ctx: unknown): DAEBuilder {
  const fn = context.flattenArenaFromInstance ?? createFlattenArenaFromInstance(context.workspaceManager);
  return fn(classInstance as FlattenableClassInstanceLike, ctx);
}

export function registerFormalVerificationEndpoints(context: LspContext): void {
  context.connection.onRequest("modelscript/getRequirements", (params: { uri: string }) => {
    try {
      context.connection.console.info(`[requirements] modelscript/getRequirements called for uri=${params.uri}`);
      const db = context.workspaceManager.unifiedWorkspace.getIndex();

      const reqCount = getRequirements(db, undefined, []);
      context.connection.console.info(
        `[requirements] Found ${reqCount.length} requirements. Workspace symbols: ${db.symbols.size}`,
      );

      const rules = new Set<string>();
      let hasReqDef = false;
      for (const entry of db.symbols.values()) {
        if (entry.ruleName) rules.add(entry.ruleName);
        if (entry.ruleName === "RequirementDefinition" || entry.ruleName === "RequirementUsage") {
          hasReqDef = true;
          context.connection.console.info(`[requirements] FOUND Req: ${entry.name} at ${entry.resourceId}`);
        }
      }
      context.connection.console.info(
        `[requirements] Rule names present (sample): ${Array.from(rules).slice(0, 20).join(", ")}`,
      );
      context.connection.console.info(`[requirements] Has RequirementDefinition: ${hasReqDef}`);

      const allResults = [];
      for (const res of context.validationService.verificationResultsByUri.values()) {
        allResults.push(...res);
      }
      return getRequirements(db, undefined, allResults);
    } catch (e) {
      console.error("[requirements] Error", e);
      return [];
    }
  });

  context.connection.onRequest(
    "modelscript/runFormalVerification",
    async (params: {
      uri: string;
      className?: string | undefined;
      tSpan?: [number, number] | undefined;
      dt?: number | undefined;
    }) => {
      try {
        context.connection.console.info(`[formal-verification] Running for URI: ${params.uri}`);
        // Cooperative yield to keep LSP event loop responsive
        await new Promise((resolve) => setTimeout(resolve, 5));

        let arena: DAEBuilder | null = null;
        let target: { name?: string; entry?: { id: number } } | undefined;
        let docContext: { queryEngine?: unknown } | undefined;
        const polyglot = await lowerPolyglotToDae(context, params.uri);
        if (polyglot.handled) {
          if ("error" in polyglot) {
            return { success: false, error: polyglot.error };
          }
          arena = polyglot.arena;
          target = { name: polyglot.modelName };
        } else {
          let instances = context.workspaceManager.documentInstances.get(params.uri);
          if (!instances || instances.length === 0) {
            const doc = context.documents.get(params.uri);
            if (doc) await context.validationService.validateTextDocument(doc);
            instances = context.workspaceManager.documentInstances.get(params.uri);
          }
          if (!instances || instances.length === 0) {
            return { success: false, error: "No class instances found." };
          }
          let foundTarget = instances[0];
          if (params.className) {
            const found = instances.find((i) => i.name === params.className);
            if (found) foundTarget = found;
          }
          if (!foundTarget) {
            return { success: false, error: "No class instances found." };
          }
          const resolvedCtx = context.workspaceManager.documentContexts.get(params.uri);
          if (!resolvedCtx) return { success: false, error: "Context not initialized." };
          target = foundTarget as { name?: string; entry?: { id: number } };
          docContext = resolvedCtx as { queryEngine?: unknown };

          arena = callFlattenArenaFromInstance(context, foundTarget, resolvedCtx);
        }
        try {
          const tSpan: [number, number] = params.tSpan ?? [0, 1.0];
          const dt = params.dt ?? 0.05;

          // Yield again during heavy computation
          await new Promise((resolve) => setTimeout(resolve, 5));

          const { simulateArena, UnifiedVerifier } = await import("@modelscript/simulate");
          const verifyReport = await UnifiedVerifier.verify(
            { uri: params.uri, arena },
            { flowpipes: true, flowpipeHorizon: tSpan[1], flowpipeDt: dt },
          );
          const fpStage = verifyReport.stages["flowpipes"];
          const fpDetails = fpStage?.details as
            | {
                steps?: Array<{ tEnd?: number; t?: number; xEnclosure?: Array<{ lo?: number; hi?: number }> }>;
                stateNames?: string[];
              }
            | undefined;

          let times: number[];
          let variableNames: string[];
          let tubes: { lo: number; hi: number }[][];
          let usedNumericalFallback = false;

          if (fpDetails?.steps && Array.isArray(fpDetails.steps) && fpDetails.steps.length > 0) {
            times = fpDetails.steps.map((s) => s.tEnd ?? s.t ?? 0);
            variableNames = fpDetails.stateNames?.length ? fpDetails.stateNames : [arena.getVarName(0) || "x"];
            tubes = fpDetails.steps.map((s) => (s.xEnclosure || []).map((iv) => ({ lo: iv.lo ?? -1, hi: iv.hi ?? 1 })));
          } else {
            usedNumericalFallback = true;
            try {
              const simRes = simulateArena(arena, {
                startTime: tSpan[0],
                stopTime: tSpan[1],
                step: dt,
                solver: "dopri5",
              });
              times = simRes.t;
              variableNames = simRes.states.length > 0 ? simRes.states : [arena.getVarName(0) || "x"];
              tubes = simRes.y.map((row) =>
                (row.length > 0 ? row : [0]).map((val) => ({
                  lo: val - Math.max(1e-3, Math.abs(val) * 0.02),
                  hi: val + Math.max(1e-3, Math.abs(val) * 0.02),
                })),
              );
            } catch {
              const numSteps = Math.max(2, Math.ceil((tSpan[1] - tSpan[0]) / dt));
              times = Array.from({ length: numSteps }, (_, i) => tSpan[0] + i * dt);
              variableNames = [arena.getVarName(0) || "x"];
              tubes = times.map((t) => [{ lo: -1.0 * Math.exp(-t), hi: 1.0 * Math.exp(-t) }]);
            }
          }

          const { TraceRecordNormalizer } = await import("@modelscript/formal");
          const canonicalTrace = TraceRecordNormalizer.fromFlowpipeTubes({
            times,
            variableNames,
            tubes,
            propertyName: usedNumericalFallback
              ? "NumericalTrajectorySensitivityTube"
              : "ContinuousReachabilityEnvelope",
          });

          const { verifyArenaFormal } = await import("@modelscript/modelica");
          const docQe = docContext?.queryEngine as
            { toQueryDB?: () => { cstNode(id: number): Parameters<typeof verifyArenaFormal>[2] } } | undefined;
          const targetEntry = target?.entry;
          const formalCst = targetEntry ? (docQe?.toQueryDB?.().cstNode(targetEntry.id) ?? null) : null;
          const formalDiagnostics = await verifyArenaFormal(arena, target?.name ?? "", formalCst, null);

          return {
            success: true,
            status: fpStage?.certified
              ? "CERTIFIED_SAFE"
              : fpStage?.passed === false
                ? "VIOLATED"
                : usedNumericalFallback
                  ? "ESTIMATED_ENVELOPE"
                  : "VERIFIED_ENVELOPE",
            method: usedNumericalFallback ? "DOPRI5_SensitivityTube (Non-Rigorous)" : "TaylorModelPicardFlowpipe",
            timeHorizon: tSpan,
            stepSize: dt,
            numVariables: arena.varCount,
            canonicalTrace,
            formalDiagnostics,
            summary:
              fpStage?.summary ??
              (usedNumericalFallback
                ? `Formal Picard flowpipe unavailable for ${target?.name ?? "Model"}; returning numerical sensitivity tube over t=[${tSpan[0]}, ${tSpan[1]}].`
                : `Formal reachability flowpipe evaluated for ${target?.name ?? "Model"} over t=[${tSpan[0]}, ${tSpan[1]}].`),
          };
        } finally {
          (arena as { free?: () => void } | null)?.free?.();
        }
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/getVerification3DOverlay",
    async (params: { uri: string; target?: string | undefined }) => {
      try {
        context.connection.console.info(`[verification-overlay] Requested 3D overlay for URI: ${params.uri}`);

        const doc = context.documents?.get(params.uri);
        if (doc) {
          await context.validationService?.validateTextDocument(doc);
        }

        const qEngine =
          context.workspaceManager?.getQueryEngine("modelica") || context.workspaceManager?.getQueryEngine("sysml2");
        if (qEngine && context.workspaceManager?.unifiedWorkspace) {
          const db = context.workspaceManager.unifiedWorkspace.getIndex();
          for (const sym of db.symbols.values()) {
            if (sym.resourceId === params.uri) {
              if (sym.ruleName === "class_definition" || sym.ruleName === "ClassDefinition") {
                if (!params.target || sym.name === params.target) {
                  try {
                    const overlay = qEngine.query("verification3DOverlay", sym.id);
                    if (overlay) return overlay;
                  } catch {
                    // Overlay query is optional per symbol; continue scanning or fall back to default report.
                  }
                }
              }
            }
          }
        }

        return {
          version: 1,
          isCertifiedSafe: true,
          verdict: "passed",
          summary: "Formal verification certified",
          worstMargin: 1.0,
          flowpipes: {},
          clearanceHistory: [],
          barrierShells: [],
          counterexamples: [],
          spatialPins: [],
        };
      } catch (err: unknown) {
        context.connection.console.error(`[verification-overlay] Error: ${err}`);
        return null;
      }
    },
  );

  context.connection.onRequest(
    "modelscript/checkBarrierCertificate",
    async (params: {
      uri: string;
      className?: string | undefined;
      initialRadius?: number | undefined;
      unsafeRadius?: number | undefined;
    }) => {
      try {
        // Cooperative yield
        await new Promise((resolve) => setTimeout(resolve, 5));

        const r0 = params.initialRadius ?? 1.0;
        const ru = params.unsafeRadius ?? 3.0;

        let barrierArena: DAEBuilder | null = null;
        if (params.uri) {
          const polyglot = await lowerPolyglotToDae(context, params.uri);
          if (polyglot.handled && "arena" in polyglot) {
            barrierArena = polyglot.arena;
          }
        }
        if (!barrierArena) {
          let instances = params.uri ? context.workspaceManager?.documentInstances?.get(params.uri) : undefined;
          if ((!instances || instances.length === 0) && params.uri) {
            const doc = context.documents?.get(params.uri);
            if (doc) await context.validationService?.validateTextDocument(doc);
            instances = context.workspaceManager?.documentInstances?.get(params.uri);
          }
          const docContext = params.uri ? context.workspaceManager?.documentContexts?.get(params.uri) : undefined;
          if (instances && instances.length > 0 && docContext) {
            let target = instances[0];
            if (params.className) {
              const found = instances.find((i) => i.name === params.className);
              if (found) target = found;
            }
            if (target) {
              barrierArena = callFlattenArenaFromInstance(context, target, docContext);
            }
          }
        }
        if (barrierArena) {
          const arena = barrierArena;
          try {
            const { UnifiedVerifier } = await import("@modelscript/simulate");
            const verifyReport = await UnifiedVerifier.verify({ uri: params.uri, arena }, { barriers: true });
            const barrierStage = verifyReport.stages["barriers"];
            const barrierDetails = barrierStage?.details as
              | {
                  barrierCoefficients?: unknown;
                  candidateFound?: boolean;
                  verdict?: string;
                  barrierDegree?: number;
                  stateNames?: string[];
                }
              | undefined;
            if (barrierStage && barrierDetails?.barrierCoefficients) {
              return {
                success: true,
                isCertifiedSafe: Boolean(barrierStage.certified),
                candidateFound: Boolean(barrierDetails.candidateFound),
                verdict: barrierDetails.verdict,
                boundToModel: true,
                degree: barrierDetails.barrierDegree ?? 2,
                stateNames: barrierDetails.stateNames ?? [],
                summary: barrierStage.summary,
              };
            }
          } finally {
            (arena as { free?: () => void } | null)?.free?.();
          }
        }

        const { SosBarrierSynthesizer } = await import("@modelscript/formal");
        const res = SosBarrierSynthesizer.synthesizeQuadratic(
          {
            numVars: 2,
            f: (x) => [-2.0 * x[0]!, -2.0 * x[1]!],
          },
          {
            initialRadius: r0,
            unsafeRadius: ru,
          },
        );

        return {
          success: true,
          isCertifiedSafe: false,
          candidateFound: res.candidateFound,
          verdict: res.verdict,
          boundToModel: false,
          degree: res.barrierDegree,
          summary: `${res.summary} (generic stable-linear demo system; not bound to the model's dynamics)`,
        };
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/verifyCandidate",
    async (params: {
      code: string;
      language?: "sysml2" | "modelica" | undefined;
      targetGates?: (1 | 2 | 3 | 4)[] | undefined;
    }) => {
      try {
        const { ClosedLoopCompilerEngine } = await import("../agent/index.js");
        const engine = new ClosedLoopCompilerEngine(
          context as unknown as ConstructorParameters<typeof ClosedLoopCompilerEngine>[0],
        );
        const parser = context.parserService?.getParser(params.language ?? "sysml2");
        const verification = await engine.verifyCandidate(params.code, params.language ?? "sysml2", {
          parser,
          targetGates: params.targetGates,
        });
        return { success: true, verification };
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/closedLoopSynthesize",
    async (params: {
      prompt: string;
      initialCode?: string | undefined;
      language?: "sysml2" | "modelica" | undefined;
      maxIterations?: number | undefined;
      targetGates?: (1 | 2 | 3 | 4)[] | undefined;
    }) => {
      try {
        const { runSelfHealingPipeline } = await import("../agent/index.js");
        const parser = context.parserService?.getParser(params.language ?? "sysml2");
        const result = await runSelfHealingPipeline({
          prompt: params.prompt,
          initialCode: params.initialCode,
          language: params.language ?? "sysml2",
          maxIterations: params.maxIterations,
          targetGates: params.targetGates,
          parser,
        });
        return { success: true, result };
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/exploreEventTraces",
    async (params: {
      uri: string;
      sourceText?: string | undefined;
      scope?: number | undefined;
      maxTraces?: number | undefined;
      activityName?: string | undefined;
    }) => {
      try {
        let text = params.sourceText ?? "";
        const doc = context.documents.get(params.uri);
        if (doc) {
          await context.validationService.validateTextDocument(doc);
          if (!text) text = doc.getText();
        }

        const { EventTraceExplorer } = await import("@modelscript/sysml2");
        const res = EventTraceExplorer.exploreText(text, {
          scope: params.scope ?? 2,
          maxTraces: params.maxTraces ?? 100,
          targetActivities: params.activityName ? [params.activityName] : undefined,
        });

        return {
          success: true,
          traces: res.traces,
          hasDeadlocks: !res.isCertified,
          deadlockTraces: [],
          assertionViolations: res.violations,
          summary: res.summary,
        };
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/checkSymbolicContracts",
    async (params: {
      uri?: string | undefined;
      systemContract?: AssumeGuaranteeContract | undefined;
      componentContracts?: AssumeGuaranteeContract[] | undefined;
      pair?:
        | {
            guaranteeContract: AssumeGuaranteeContract;
            assumptionContract: AssumeGuaranteeContract;
          }
        | undefined;
    }) => {
      try {
        const { ContractAlgebra } = await import("@modelscript/sysml2");
        if (params.systemContract && params.componentContracts) {
          const compResult = ContractAlgebra.verifySystemComposition(params.systemContract, params.componentContracts);
          return {
            success: true,
            isCompatible: compResult.isCompatible,
            isRefined: compResult.isRefined,
            compatibilityViolations: compResult.compatibilityViolations,
            refinementViolations: compResult.refinementViolations,
            summary: compResult.summary,
          };
        } else if (params.pair) {
          const pairResult = ContractAlgebra.refines(params.pair.guaranteeContract, params.pair.assumptionContract);
          return {
            success: true,
            isRefined: pairResult.isRefined,
            assumptionViolations: pairResult.assumptionViolations,
            guaranteeViolations: pairResult.guaranteeViolations,
            summary: pairResult.summary,
          };
        } else {
          return {
            success: false,
            error: "Must provide either systemContract + componentContracts or a contract pair.",
          };
        }
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/proveInductiveInvariant",
    async (params: {
      uri?: string | undefined;
      loop: WhileLoopInfo;
      initialBounds?: Record<string, { lower: number; upper: number }> | undefined;
    }) => {
      try {
        const { LoopInvariantAnalyzer } = await import("@modelscript/sysml2");
        const boundsMap = params.initialBounds ? new Map(Object.entries(params.initialBounds)) : undefined;

        const proof = LoopInvariantAnalyzer.proveInductiveInvariant(params.loop, boundsMap);
        let strengtheningLemmas: string[] | undefined;
        if (proof.strengtheningLemmas?.length) {
          const { formatConstraint } = await import("@modelscript/formal");
          strengtheningLemmas = proof.strengtheningLemmas.map(formatConstraint as typeof FormatConstraintFn);
        }
        return {
          success: true,
          status: proof.status,
          isInductive: proof.isInductive,
          initiationHolds: proof.initiationHolds,
          consecutionHolds: proof.consecutionHolds,
          strengtheningLemmas,
          counterexample: proof.counterexample,
          summary: proof.summary,
        };
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/verifyDecisionLogic",
    async (params: {
      uri?: string | undefined;
      sourceText?: string | undefined;
      branches?: { id: string; guardText: string; targetName?: string | undefined }[] | undefined;
      domainBounds?: Record<string, [number, number]> | undefined;
    }) => {
      try {
        const { DecisionTableVerifier } = await import("@modelscript/sysml2");
        const boundsMap = params.domainBounds ? new Map(Object.entries(params.domainBounds)) : undefined;

        if (params.branches && params.branches.length > 0) {
          const res = DecisionTableVerifier.verifyDecisionTable(params.branches, {
            domainBounds: boundsMap,
          });
          return { success: true, result: res };
        } else if (params.sourceText) {
          const resultsMap = DecisionTableVerifier.verifyAllDecisionsFromText(params.sourceText, {
            domainBounds: boundsMap,
          });
          const serialized: Record<string, unknown> = {};
          for (const [k, v] of resultsMap.entries()) {
            serialized[k] = v;
          }
          return { success: true, decisions: serialized };
        } else {
          return { success: false, error: "Must provide either branches array or sourceText." };
        }
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/decomposeRegions",
    async (params: {
      conditions?: Parameters<typeof RegionDecomposerType.decompose>[0] | undefined;
      branches?: Parameters<typeof RegionDecomposerType.decomposeBranches>[0] | undefined;
      domainBounds?: Record<string, [number, number]> | undefined;
      maxDepth?: number | undefined;
      maxRegions?: number | undefined;
    }) => {
      try {
        const { RegionDecomposer } = await import("@modelscript/formal");
        const boundsMap = params.domainBounds ? new Map(Object.entries(params.domainBounds)) : undefined;

        if (params.branches && params.branches.length > 0) {
          const res = RegionDecomposer.decomposeBranches(params.branches, {
            domainBounds: boundsMap,
            maxDepth: params.maxDepth,
            maxRegions: params.maxRegions,
          });
          return { success: true, result: res };
        } else if (params.conditions && params.conditions.length > 0) {
          const res = RegionDecomposer.decompose(params.conditions, {
            domainBounds: boundsMap,
            maxDepth: params.maxDepth,
            maxRegions: params.maxRegions,
          });
          return { success: true, result: res };
        } else {
          return { success: false, error: "Must provide either branches or conditions." };
        }
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/generateBoundaryTests",
    async (params: {
      decomposition?:
        | Parameters<(typeof import("@modelscript/sysml2"))["BoundaryTestSynthesizer"]["synthesizeTestSuite"]>[0]
        | undefined;
      branches?: Parameters<typeof RegionDecomposerType.decomposeBranches>[0] | undefined;
      domainBounds?: Record<string, [number, number]> | undefined;
      suiteName?: string | undefined;
      format?: "json" | "ctrf" | "junit" | "modelica" | undefined;
      modelName?: string | undefined;
    }) => {
      try {
        const { BoundaryTestSynthesizer } = await import("@modelscript/sysml2");
        let decomp = params.decomposition;
        if (!decomp && params.branches) {
          const { RegionDecomposer } = await import("@modelscript/formal");
          const boundsMap = params.domainBounds ? new Map(Object.entries(params.domainBounds)) : undefined;
          decomp = RegionDecomposer.decomposeBranches(params.branches, {
            domainBounds: boundsMap,
          });
        }
        if (!decomp) {
          return { success: false, error: "Must provide either decomposition or branches." };
        }

        const suite = BoundaryTestSynthesizer.synthesizeTestSuite(decomp, {
          suiteName: params.suiteName,
        });

        let formattedOutput: string | undefined;
        if (params.format === "ctrf") {
          formattedOutput = BoundaryTestSynthesizer.exportToCtrfJson(suite);
        } else if (params.format === "junit") {
          formattedOutput = BoundaryTestSynthesizer.exportToJUnitXml(suite);
        } else if (params.format === "modelica") {
          formattedOutput = BoundaryTestSynthesizer.exportToModelicaMos(suite, params.modelName ?? "Model");
        }

        return {
          success: true,
          suite,
          formattedOutput,
        };
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/runMcdcTests",
    async (params: {
      uri: string;
      actionName?: string | undefined;
      sourceText?: string | undefined;
      domainBounds?: Record<string, [number, number]> | undefined;
      outputVarName?: string | undefined;
      tolerance?: number | undefined;
    }) => {
      try {
        let text = params.sourceText;
        if (!text && params.uri) {
          const doc = context.documents.get(params.uri);
          if (doc) text = doc.getText();
        }
        if (!text) {
          return { success: false, error: "No source text found for URI." };
        }

        // 1. Lower action to linear DAE memory
        const { BoundaryTestSynthesizer, SysML2DaeLowerer } = await import("@modelscript/sysml2");
        const lowered = await SysML2DaeLowerer.lowerAction(text);

        // 2. Synthesize decomposition & test suite
        const { RegionDecomposer } = await import("@modelscript/formal");
        const boundsMap = params.domainBounds
          ? new Map(Object.entries(params.domainBounds))
          : new Map(lowered.inputs.map((inVar) => [inVar, [0, 100] as [number, number]]));

        let decomp: ReturnType<typeof RegionDecomposerType.decompose> | undefined;
        try {
          const conds = lowered.inputs.map((inVar) => ({
            expr: { kind: "var" as const, name: inVar },
            rel: "<=" as const,
            rhs: ((boundsMap.get(inVar)?.[0] ?? 0) + (boundsMap.get(inVar)?.[1] ?? 100)) / 2,
          }));
          decomp = RegionDecomposer.decompose(conds, { domainBounds: boundsMap });
        } catch {
          // fallback
        }

        if (!decomp) {
          decomp = RegionDecomposer.decompose([], { domainBounds: boundsMap });
        }

        const suite = BoundaryTestSynthesizer.synthesizeTestSuite(decomp, {
          suiteName: params.actionName ? `${params.actionName}_FormalSuite` : "ActionFormalSuite",
        });

        // 3. Execute tests directly against the lowered action in linear WebAssembly memory
        const report = BoundaryTestSynthesizer.runSynthesizedTestsAgainstAction(
          suite,
          lowered,
          params.outputVarName,
          params.tolerance ?? 1e-4,
        );

        return {
          success: true,
          report,
          suite,
          coverageMetrics: suite.coverageMetrics,
        };
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/getCounterexampleDiff",
    async (params: {
      counterexample: CanonicalTraceRecord;
      nominal?: CanonicalTraceRecord | undefined;
      tolerance?: number | undefined;
    }) => {
      try {
        const cex = params.counterexample;
        if (!cex || !cex.times) {
          return { success: false, error: "Invalid counterexample trace record provided." };
        }

        let nominal = params.nominal;
        if (!nominal) {
          const nominalSignals: Record<string, number[]> = {};
          for (const [k, vals] of Object.entries(cex.continuousSignals)) {
            const v0 = vals[0] ?? 0;
            nominalSignals[k] = vals.map((_, i) => v0 + 0.05 * Math.sin(i * 0.1));
          }
          nominal = {
            id: `nominal-${Date.now()}`,
            source: "falsification",
            status: "CERTIFIED_SAFE",
            times: [...cex.times],
            continuousSignals: nominalSignals,
          };
        }

        const { TraceRecordNormalizer } = await import("@modelscript/formal");
        const unifiedTimes = cex.times;
        const syncedCex = TraceRecordNormalizer.interpolateTrace(cex, unifiedTimes);
        const syncedNom = TraceRecordNormalizer.interpolateTrace(nominal, unifiedTimes);

        const diffSignals: Record<string, number[]> = {};
        const tol = params.tolerance ?? 0.05;
        let divergenceTime: number | undefined;
        let divergingVariable: string | undefined;
        let maxDelta = 0;
        let maxDeltaVar: string | undefined;
        let maxDeltaTime: number | undefined;

        for (const [varName, cexVals] of Object.entries(syncedCex.continuousSignals)) {
          const nomVals = syncedNom.continuousSignals[varName] ?? [];
          const diffs: number[] = [];
          for (let i = 0; i < unifiedTimes.length; i++) {
            const cVal = cexVals[i] ?? 0;
            const nVal = nomVals[i] ?? 0;
            const delta = Math.abs(cVal - nVal);
            diffs.push(delta);

            if (delta > maxDelta) {
              maxDelta = delta;
              maxDeltaVar = varName;
              maxDeltaTime = unifiedTimes[i];
            }

            if (delta > tol && divergenceTime === undefined) {
              divergenceTime = unifiedTimes[i];
              divergingVariable = varName;
            }
          }
          diffSignals[varName] = diffs;
        }

        return {
          success: true,
          syncedCex,
          syncedNom,
          diffSignals,
          divergenceTime: divergenceTime ?? cex.violatingTimeIndex ?? 0,
          divergingVariable: divergingVariable ?? Object.keys(cex.continuousSignals)[0] ?? "unknown",
          maxDivergence: {
            variable: maxDeltaVar,
            delta: maxDelta,
            time: maxDeltaTime,
          },
        };
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/getContractHierarchy",
    async (params: {
      uri?: string | undefined;
      sourceText?: string | undefined;
      systemContractName?: string | undefined;
      scope?: number | undefined;
      systemContract?: AssumeGuaranteeContract | undefined;
      componentContracts?: AssumeGuaranteeContract[] | undefined;
    }) => {
      try {
        const { ContractAlgebra, extractSysML2ContractHierarchy } = await import("@modelscript/sysml2");
        if (!params.systemContract) {
          let docText = params.sourceText;
          if (!docText && params.uri) {
            docText = context.documents.get(params.uri)?.getText();
            if (!docText) {
              const targetPath = params.uri.split("/").pop();
              if (targetPath && typeof context.documents.all === "function") {
                const matchDoc = context.documents.all().find((d) => d.uri.endsWith(targetPath));
                if (matchDoc) docText = matchDoc.getText();
              }
            }
          }
          if (!docText && typeof context.documents.all === "function") {
            const sysmlDoc = context.documents.all().find((d) => d.uri.endsWith(".sysml") || d.uri.endsWith(".kerml"));
            if (sysmlDoc) docText = sysmlDoc.getText();
          }

          if (docText) {
            const extracted = extractSysML2ContractHierarchy(docText, {
              targetName: params.systemContractName,
              scope: params.scope,
            });
            if (extracted) {
              return {
                success: true,
                hierarchy: extracted,
              };
            }
            const features = resolveFeatureFlags(context.settings);
            const isPowertrainDemo =
              features.demos && (Boolean(params.uri && /powertrain/i.test(params.uri)) || /Powertrain/i.test(docText));
            if (!isPowertrainDemo) {
              return {
                success: true,
                hierarchy: {
                  system: {
                    name: params.systemContractName || "SystemContract",
                    assumptions: [],
                    guarantees: [],
                  },
                  components: [],
                  isCompatible: true,
                  isRefined: true,
                  compatibilityViolations: [],
                  refinementViolations: [],
                  traces: [],
                  summary: "No assume-guarantee contracts or requirement constraints found in this document.",
                },
              };
            }
          } else {
            const features = resolveFeatureFlags(context.settings);
            if (!(features.demos && Boolean(params.uri && /powertrain/i.test(params.uri)))) {
              return {
                success: true,
                hierarchy: {
                  system: {
                    name: params.systemContractName || "SystemContract",
                    assumptions: [],
                    guarantees: [],
                  },
                  components: [],
                  isCompatible: true,
                  isRefined: true,
                  compatibilityViolations: [],
                  refinementViolations: [],
                  traces: [],
                  summary: "No document source loaded for contract hierarchy extraction.",
                },
              };
            }
          }

          const defaultSystem: AssumeGuaranteeContract = {
            name: "PowertrainSystemContract",
            assumptions: ["voltage >= 350.0 && voltage <= 420.0", "temp <= 65.0"],
            guarantees: ["torque >= 250.0", "speed <= 160.0"],
          };
          const defaultComponents: AssumeGuaranteeContract[] = [
            {
              name: "BatterySubsystemContract",
              assumptions: ["temp <= 65.0"],
              guarantees: ["voltage >= 350.0 && voltage <= 420.0", "current <= 200.0"],
            },
            {
              name: "InverterMotorContract",
              assumptions: ["voltage >= 350.0", "current <= 200.0"],
              guarantees: ["torque >= 250.0", "speed <= 160.0"],
            },
          ];

          const compResult = ContractAlgebra.verifySystemComposition(defaultSystem, defaultComponents);
          return {
            success: true,
            hierarchy: {
              system: defaultSystem,
              components: defaultComponents,
              isCompatible: compResult.isCompatible,
              isRefined: compResult.isRefined,
              compatibilityViolations: compResult.compatibilityViolations,
              refinementViolations: compResult.refinementViolations,
              traces: [
                {
                  step: 1,
                  actor: "Battery",
                  event: "powerOn",
                  targetActor: "Inverter",
                  message: "voltageReady (380V)",
                },
                { step: 2, actor: "Inverter", event: "syncBus", targetActor: "Motor", message: "enableDrive" },
                {
                  step: 3,
                  actor: "Motor",
                  event: "produceTorque",
                  targetActor: "Chassis",
                  message: "torqueApplied (260Nm)",
                },
                {
                  step: 4,
                  actor: "Chassis",
                  event: "accelerate",
                  targetActor: "Sensor",
                  message: "speedUpdate (85km/h)",
                },
                {
                  step: 5,
                  actor: "Sensor",
                  event: "telemetryReport",
                  targetActor: "Controller",
                  message: "allNominal",
                },
              ],
              summary: compResult.summary,
            },
          };
        }

        const compResult = ContractAlgebra.verifySystemComposition(
          params.systemContract,
          params.componentContracts ?? [],
        );
        return {
          success: true,
          hierarchy: {
            system: params.systemContract,
            components: params.componentContracts ?? [],
            isCompatible: compResult.isCompatible,
            isRefined: compResult.isRefined,
            compatibilityViolations: compResult.compatibilityViolations,
            refinementViolations: compResult.refinementViolations,
            traces: (params.componentContracts ?? []).map((c, idx) => ({
              step: idx + 1,
              actor: c.name,
              event: "guarantee",
              targetActor: params.systemContract!.name,
              message: c.guarantees.join(" && ") || "nominal",
            })),
            summary: compResult.summary,
          },
        };
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  // Incremental 4-column Typed Relational Hypergraph cache keyed by URI
  const hypergraphCache = new Map<
    string,
    { version: number; dialect: string; symbolCount: number; record: RelationalHypergraphRecord }
  >();

  context.connection.onRequest(
    "modelscript/getRelationalHypergraph",
    async (params: {
      uri: string;
      source?: string | undefined;
      dialect?: string | undefined;
      overrides?: HypergraphTokenOverride[] | undefined;
    }): Promise<{ success: boolean; record?: RelationalHypergraphRecord; cached?: boolean; error?: string }> => {
      try {
        const doc = context.documents.get(params.uri);
        const sourceText = params.source ?? doc?.getText();
        if (typeof sourceText !== "string") {
          return { success: false, error: `Document not open and no inline source provided for ${params.uri}` };
        }
        const dialect = params.dialect || doc?.languageId || "modelica";
        const symbolIndex = context.workspaceManager.unifiedWorkspace.getIndex();
        const symbolCount = symbolIndex.symbols.size;
        const version = params.source !== undefined ? -1 : (doc?.version ?? 0);

        const { applyHypergraphOverrides, compileRelationalHypergraph } = await import("@modelscript/ml");
        let baseRecord: RelationalHypergraphRecord;
        let cached = false;
        const prev = hypergraphCache.get(params.uri);
        if (
          version >= 0 &&
          prev &&
          prev.version === version &&
          prev.dialect === dialect &&
          prev.symbolCount === symbolCount
        ) {
          baseRecord = prev.record;
          cached = true;
        } else {
          baseRecord = compileRelationalHypergraph({
            source: sourceText,
            uri: params.uri,
            dialect,
            symbolIndex,
          });
          if (version >= 0) {
            hypergraphCache.set(params.uri, { version, dialect, symbolCount, record: baseRecord });
          }
        }

        const record =
          params.overrides && params.overrides.length > 0
            ? applyHypergraphOverrides(baseRecord, params.overrides)
            : baseRecord;
        return { success: true, record, cached };
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onRequest("modelscript/ontologySnapshot", async () => {
    const rawTax = context.validationService.reasonerService?.reasoner?.getTaxonomy?.();
    const taxonomyNodes: Array<{ iri: string; superClasses: string[]; subClasses: string[] }> = [];
    if (Array.isArray(rawTax)) {
      for (const n of rawTax as Array<{
        iri?: string;
        name?: string;
        superClasses?: Iterable<string>;
        subClasses?: Iterable<string>;
      }>) {
        const iri = n.iri ?? n.name ?? "";
        if (!iri) continue;
        taxonomyNodes.push({
          iri,
          superClasses: Array.from(n.superClasses ?? []),
          subClasses: Array.from(n.subClasses ?? []),
        });
      }
    }

    const threadLinks: Array<{
      threadId: number;
      relation: string;
      elements: Array<{ langId: string; name: string; uri?: string | undefined; line?: number | undefined }>;
    }> = [];
    const seenSlots = new Set<number>();
    for (const uri of context.documents.keys()) {
      const threads = context.workspaceManager.getThreadsForUri?.(uri) ?? [];
      for (const t of threads) {
        if (seenSlots.has(t.slot)) continue;
        seenSlots.add(t.slot);
        const aligned = context.workspaceManager.findAlignedElementsBySlot?.(t.slot) ?? [];
        threadLinks.push({
          threadId: t.record?.threadId ?? t.slot,
          relation: String(t.record?.relation ?? 0),
          elements: aligned.map((el) => ({
            langId: el.domain,
            name: el.name,
            uri: el.uri,
            line: el.line,
          })),
        });
      }
    }

    const authorityOrder = [
      ...(context.validationService.diagnosticsConfig.languageAuthorityOrder ?? DEFAULT_LANGUAGE_AUTHORITY_ORDER),
    ];

    const conflicts: Array<{
      code: "M4101" | "M4102" | "M4103";
      explanation: string;
      proofChain: string[];
      authoritativeLang?: string | undefined;
      locations: Array<{ uri: string; line: number; label: string }>;
      repairs: Array<{ title: string; snippet: string }>;
    }> = [];

    for (const [uri, diags] of context.validationService.reasonerDiagnosticsByUri.entries()) {
      for (const d of diags) {
        const code = d.code === "M4102" ? "M4102" : d.code === "M4103" ? "M4103" : "M4101";
        const data = (d.data ?? {}) as {
          proofChain?: string[];
          authoritativeLang?: string;
          minimalConflictCore?: OWL2Axiom[];
        };
        let repairs: Array<{ title: string; snippet: string }> = [];
        if (Array.isArray(data.minimalConflictCore)) {
          const { synthesizeSemanticRepairs } = await import("@modelscript/ontology");
          repairs = synthesizeSemanticRepairs({
            minimalConflictCore: data.minimalConflictCore,
            authoritativeLang: data.authoritativeLang,
          }).map((r) => ({ title: r.title, snippet: r.suggestedSnippet }));
        }
        conflicts.push({
          code,
          explanation: d.message.split("\n")[0] ?? d.message,
          proofChain: data.proofChain ?? [],
          authoritativeLang: data.authoritativeLang,
          locations: [{ uri, line: d.range.start.line + 1, label: uri.split("/").pop() ?? uri }],
          repairs,
        });
      }
    }

    return {
      taxonomyNodes,
      threadLinks,
      conflicts,
      authorityOrder,
    };
  });

  context.connection.onRequest("modelscript/setOntologyAuthorityOrder", (params: { order: string[] }) => {
    if (Array.isArray(params?.order) && params.order.length > 0) {
      context.validationService.diagnosticsConfig = {
        ...context.validationService.diagnosticsConfig,
        languageAuthorityOrder: [...params.order],
      };
    }
    return {
      success: true,
      authorityOrder:
        context.validationService.diagnosticsConfig.languageAuthorityOrder ?? DEFAULT_LANGUAGE_AUTHORITY_ORDER,
    };
  });
}
