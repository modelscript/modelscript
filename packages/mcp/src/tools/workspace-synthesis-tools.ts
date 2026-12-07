// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runSelfHealingPipeline } from "@modelscript/lsp";
import {
  continueEquilibriumBranch,
  createMassActionChannel,
  firstReactionSSA,
  gillespieSSA,
  simulateJumpEnsemble,
  tauLeaping,
} from "@modelscript/simulate";
import path from "node:path";
import { z } from "zod";
import { withSandbox } from "../sandbox.js";
import type { ServerContext } from "../types.js";
import { getErrorMessage, jsonToolResult, resolveWorkspacePath } from "./shared.js";
import {
  analyzeCosimStabilityTopology,
  applyTunedParametersToCode,
  buildClosedLoopSynthesisPayload,
  evaluateGate5TrajectoryHonesty,
  parseSsdConnectionsFromSource,
  resolveSynthesisPreconditions,
  runClosedLoopCadFeaSizing,
  runFormalSafetyAndMcdcVerification,
  runGate5DynamicVerification,
  runPolyglotMigrateAndVerifyB2b,
  runSindyStlsqDiscovery,
  runSysml2FormalVerification,
  simulateModelicaGate5Trajectory,
  tuneModelicaPidFromSource,
  withTempDirectory,
  withTempModelicaContext,
  type CadFeaSizingInput,
  type ClosedLoopRequirementInput,
  type ClosedLoopSynthesisInput,
  type ClosedLoopSynthesisPreconditions,
  type Gate5EvaluationResult,
  type Gate5VerificationOutcome,
  type Gate5VerificationParams,
  type LegacyCaeFormat,
  type LegacyModelParameters,
  type PidGainTriple,
  type SimulatedGate5Trajectory,
  type SspCosimConnection,
  type SynthesisGateSummary,
  type SynthesisTraceMetric,
  type Sysml2FormalVerificationInput,
  type TempModelicaContextOptions,
} from "./synthesis-gates.js";

export {
  analyzeCosimStabilityTopology,
  applyTunedParametersToCode,
  buildClosedLoopSynthesisPayload,
  evaluateGate5TrajectoryHonesty,
  parseSsdConnectionsFromSource,
  resolveSynthesisPreconditions,
  runClosedLoopCadFeaSizing,
  runFormalSafetyAndMcdcVerification,
  runGate5DynamicVerification,
  runPolyglotMigrateAndVerifyB2b,
  runSindyStlsqDiscovery,
  runSysml2FormalVerification,
  simulateModelicaGate5Trajectory,
  tuneModelicaPidFromSource,
  withTempDirectory,
  withTempModelicaContext,
  type CadFeaSizingInput,
  type ClosedLoopRequirementInput,
  type ClosedLoopSynthesisInput,
  type ClosedLoopSynthesisPreconditions,
  type Gate5EvaluationResult,
  type Gate5VerificationOutcome,
  type Gate5VerificationParams,
  type LegacyCaeFormat,
  type LegacyModelParameters,
  type PidGainTriple,
  type SimulatedGate5Trajectory,
  type SspCosimConnection,
  type SynthesisGateSummary,
  type SynthesisTraceMetric,
  type Sysml2FormalVerificationInput,
  type TempModelicaContextOptions,
};

export function registerWorkspaceSynthesisTools(server: McpServer, ctx: ServerContext): void {
  server.tool(
    "modelscript_closed_loop_synthesize",
    "Synthesize, tune, and certify a SysML v2 or Modelica model using Closed-Loop Compiler verification gates (1. Syntax, 2. QUDV Dimensions, 3. SMT Feasibility, 4. DAE Structural Balance, 5. Dynamic Simulation, STL Robustness & Parameter Tuning).",
    {
      prompt: z.string().optional().describe("Specification or requirement prompt describing the target model"),
      language: z.enum(["sysml2", "modelica"]).optional().describe("Target modeling language"),
      initialCode: z.string().optional().describe("Optional candidate model code to start repairing from"),
      modelicaCode: z.string().optional().describe("Optional Modelica source code (alias for initialCode)"),
      modelicaSource: z.string().optional().describe("Optional Modelica source code"),
      sysmlSource: z.string().optional().describe("Optional SysML v2 source code providing requirements"),
      className: z.string().optional().describe("Target class or model name"),
      modelName: z.string().optional().describe("Alias for className"),
      tunableParameters: z
        .array(z.string())
        .optional()
        .describe("Parameters to autonomously tune via sensitivity / IMC-PID optimization (e.g., ['Kp', 'Ki', 'Kd'])"),
      requirements: z
        .array(
          z.object({
            id: z.string().optional(),
            metric: z.enum(["overshoot_pct", "settling_time_s", "steady_state_error", "stl_formula"]).optional(),
            max: z.number().optional(),
            stl: z.string().optional(),
          }),
        )
        .optional()
        .describe("Closed-loop dynamic performance requirements or STL specifications"),
      stopTime: z.number().optional().describe("Closed-loop verification simulation stop time in seconds"),
      tEnd: z.number().optional().describe("Alias for stopTime in seconds"),
      maxIterations: z.number().int().min(1).max(50).optional().describe("Maximum autonomous repair/tuning cycles"),
      maxRepairIterations: z.number().int().min(1).max(20).optional().describe("Alias for maxIterations"),
    },
    async (args) => {
      const pre = resolveSynthesisPreconditions(args);

      const result = await runSelfHealingPipeline({
        prompt: pre.effectivePrompt,
        language: pre.inferredLanguage,
        initialCode: pre.candidateSource,
        maxIterations: pre.effectiveMaxIter,
      });

      let certifiedCode = result.certifiedCode;
      const gatesOut: SynthesisGateSummary[] = result.finalVerification.gates.map((g) => ({
        gate: g.gate,
        gateName: g.gateName,
        passed: g.passed,
        diagnosticsCount: g.diagnostics.length,
      }));
      const unresolvedDiagnosticsOut: Array<Record<string, unknown>> = result.unresolvedDiagnostics.map((d) => ({
        ...d,
      }));

      let tunedParameters: Record<string, number> | undefined;
      let overshootPct: number | undefined;
      let settlingTimeSec: number | undefined;
      let stlRobustness: number | undefined;
      let gate5FailureReason: string | undefined;

      if (pre.hasDynamicGate) {
        const gate5 = await runGate5DynamicVerification({
          prerequisiteGatesPassed: result.finalVerification.allPassed,
          inferredLanguage: pre.inferredLanguage,
          certifiedCode,
          targetClass: pre.targetClass,
          tunableParameters: args.tunableParameters,
          simHorizon: pre.simHorizon,
          maxOvershootReq: pre.maxOvershootReq,
          maxSettlingReq: pre.maxSettlingReq,
        });
        certifiedCode = gate5.certifiedCode;
        tunedParameters = gate5.tunedParameters;
        overshootPct = gate5.overshootPct;
        settlingTimeSec = gate5.settlingTimeSec;
        stlRobustness = gate5.stlRobustness;
        gate5FailureReason = gate5.gate5FailureReason;
        if (gate5.diagnostic) {
          unresolvedDiagnosticsOut.push(gate5.diagnostic);
        }
        gatesOut.push(gate5.gateSummary);
      }

      const { payload, isError } = buildClosedLoopSynthesisPayload({
        pipelineSuccess: result.success,
        finalVerificationAllPassed: result.finalVerification.allPassed,
        summary: result.finalVerification.summary,
        tuningIterations: result.iterations,
        certifiedCode,
        gatesOut,
        unresolvedDiagnosticsOut,
        gate5FailureReason,
        tunedParameters,
        overshootPct,
        settlingTimeSec,
        stlRobustness,
        maxOvershootReq: pre.maxOvershootReq,
        maxSettlingReq: pre.maxSettlingReq,
      });

      return jsonToolResult(payload, isError);
    },
  );

  // ── modelscript_patch_code ─────────────────────────────────────────────

  server.tool(
    "modelscript_patch_code",
    "Surgically patch a model file by finding a specific searchBlock and replacing it with replaceBlock.",
    {
      filePath: z.string().describe("Path to the file to modify"),
      searchBlock: z.string().describe("Exact or unique lines of code to search for and replace"),
      replaceBlock: z.string().describe("New replacement code block"),
    },
    async ({ filePath, searchBlock, replaceBlock }) => {
      try {
        const fsPromises = await import("node:fs/promises");
        const resolvedPath = resolveWorkspacePath(filePath);
        const originalContent = await fsPromises.readFile(resolvedPath, "utf-8");

        let idx = originalContent.indexOf(searchBlock);
        let matchedLen = searchBlock.length;

        if (idx === -1) {
          const normSearch = searchBlock.trim().replace(/\r\n/g, "\n");
          const normContent = originalContent.replace(/\r\n/g, "\n");
          const normIdx = normContent.indexOf(normSearch);
          if (normIdx !== -1) {
            idx = normIdx;
            matchedLen = normSearch.length;
          }
        }

        if (idx === -1) {
          return jsonToolResult(
            {
              success: false,
              error: `Could not locate searchBlock in '${filePath}'. Ensure exact indentation or unique surrounding lines.`,
            },
            true,
          );
        }

        const newContent =
          originalContent.substring(0, idx) + replaceBlock + originalContent.substring(idx + matchedLen);
        await fsPromises.writeFile(resolvedPath, newContent, "utf-8");

        const deletedLines = searchBlock.split("\n").length;
        const addedLines = replaceBlock.split("\n").length;

        return jsonToolResult({
          success: true,
          file: path.basename(filePath),
          addedLines,
          deletedLines,
          message: `Successfully patched ${path.basename(filePath)} (+${addedLines}/-${deletedLines} lines).`,
        });
      } catch (err: unknown) {
        return jsonToolResult({ success: false, error: getErrorMessage(err) }, true);
      }
    },
  );

  // ── modelscript_read_file ─────────────────────────────────────────────

  server.tool(
    "modelscript_read_file",
    "Read file contents or a specific range of lines from a workspace file.",
    {
      filePath: z.string().describe("Relative or absolute path to the file"),
      startLine: z.number().optional().describe("Optional 1-indexed starting line"),
      endLine: z.number().optional().describe("Optional 1-indexed ending line"),
    },
    async ({ filePath, startLine, endLine }) => {
      try {
        const fsPromises = await import("node:fs/promises");
        const resolvedPath = resolveWorkspacePath(filePath);
        const content = await fsPromises.readFile(resolvedPath, "utf-8");
        const allLines = content.split("\n");
        const totalLines = allLines.length;

        const actualStart = typeof startLine === "number" ? Math.max(1, startLine) : 1;
        const actualEnd = typeof endLine === "number" ? Math.min(totalLines, endLine) : totalLines;
        const sliced = allLines.slice(actualStart - 1, actualEnd).join("\n");

        return jsonToolResult({
          file: path.basename(filePath),
          filePath,
          totalLines,
          startLine: actualStart,
          endLine: actualEnd,
          content: sliced,
        });
      } catch (err: unknown) {
        return jsonToolResult({ success: false, error: getErrorMessage(err) }, true);
      }
    },
  );

  // ── modelscript_list_workspace_files ──────────────────────────────────

  server.tool(
    "modelscript_list_workspace_files",
    "List engineering model files in the workspace (Modelica, SysML, STEP, SCAD, CSV).",
    {
      directory: z.string().optional().describe("Root directory to scan (defaults to current working directory)"),
      extension: z.string().optional().describe("Filter by extension (e.g. '.mo' or '.sysml')"),
      maxResults: z.number().optional().describe("Max files to return (default 50)"),
    },
    async ({ directory, extension, maxResults = 50 }) => {
      try {
        const fsPromises = await import("node:fs/promises");
        const rootDir = resolveWorkspacePath(directory ?? ".");
        const matchedFiles: string[] = [];
        const validExts = extension
          ? [extension.startsWith(".") ? extension : `.${extension}`]
          : [".mo", ".mos", ".sysml", ".sysml2", ".step", ".stp", ".csv", ".scad", ".cfg", ".inp"];

        /**
         * Recursively scans directories up to depth 6 for matching engineering model files.
         */
        async function scan(dir: string, depth = 0): Promise<void> {
          if (depth > 6 || matchedFiles.length >= maxResults) return;
          let entries;
          try {
            entries = await fsPromises.readdir(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const entry of entries) {
            if (matchedFiles.length >= maxResults) break;
            if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist") continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              await scan(full, depth + 1);
            } else if (entry.isFile()) {
              const ext = path.extname(entry.name).toLowerCase();
              if (validExts.includes(ext)) {
                matchedFiles.push(path.relative(rootDir, full));
              }
            }
          }
        }

        await scan(rootDir);

        return jsonToolResult({
          count: matchedFiles.length,
          files: matchedFiles,
        });
      } catch (err: unknown) {
        return jsonToolResult({ success: false, error: getErrorMessage(err) }, true);
      }
    },
  );

  // ── social_read_thread ───────────────────────────────────────────────────
  server.tool(
    "social_read_thread",
    "Read the conversation thread history, parent post, and attachments for a given social post ID.",
    {
      postId: z.number().describe("The ID of the target social post to read"),
    },
    async ({ postId }) => {
      if (!ctx.socialBridge) {
        return {
          content: [{ type: "text" as const, text: "Social bridge not configured on this MCP server." }],
          isError: true,
        };
      }
      try {
        const post = await ctx.socialBridge.getPost(postId);
        if (!post) {
          return { content: [{ type: "text" as const, text: `Post with ID ${postId} not found.` }], isError: true };
        }
        const replies = await ctx.socialBridge.getReplies(postId);
        return jsonToolResult({ post, replies });
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `Failed to read social thread: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    },
  );

  // ── social_post_reply ────────────────────────────────────────────────────
  server.tool(
    "social_post_reply",
    "Post an engineering response or verification result to a social discussion thread on behalf of an authorized bot account.",
    {
      postId: z.number().describe("The target post ID being replied to"),
      content: z
        .string()
        .describe("Markdown content of the reply, including technical explanations and Modelica/code blocks"),
      artifactViewId: z
        .number()
        .optional()
        .describe("Optional ID of an interactive simulation or diagram artifact view to embed"),
    },
    async ({ postId, content, artifactViewId }) => {
      if (!ctx.socialBridge || !ctx.userId) {
        return {
          content: [{ type: "text" as const, text: "Social bridge or authenticated user context not available." }],
          isError: true,
        };
      }
      try {
        const result = await ctx.socialBridge.createPost({
          authorId: ctx.userId,
          content,
          replyToId: postId,
          artifactViewId,
        });
        return jsonToolResult({ success: true, replyPostId: result.id });
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `Failed to post social reply: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    },
  );

  // ── cad_fea_closed_loop_size ─────────────────────────────────────────────
  server.tool(
    "cad_fea_closed_loop_size",
    "Run closed-loop 3D CAD/OpenSCAD/STEP parametric sizing coupled with tetrahedral FEA von Mises stress analysis and BVH collision clearance verification.",
    {
      scadCode: z.string().optional().describe("OpenSCAD or parametric CAD source code"),
      stepPath: z.string().optional().describe("Optional path to STEP (.stp/.step) or OpenSCAD (.scad) file"),
      partName: z.string().default("ActuatorBracket").describe("Target structural component name"),
      materialYieldMpa: z
        .number()
        .default(276)
        .describe("Material yield strength in MPa (default: 276 MPa for Al 6061-T6)"),
      minSafetyFactor: z.number().default(1.5).describe("Minimum required structural factor of safety"),
      appliedLoadN: z.number().default(4200).describe("Applied peak actuator or aerodynamic load in Newtons"),
      minClearanceMm: z.number().default(2.0).describe("Minimum required 3D BVH housing clearance in millimeters"),
      tunableDimensions: z
        .record(z.string(), z.number())
        .optional()
        .describe("Initial parametric dimensions in mm (e.g. { rib_thickness_mm: 2.5, fillet_radius_mm: 1.5 })"),
    },
    async (args) => {
      const payload = runClosedLoopCadFeaSizing(args);
      return jsonToolResult(payload as unknown as Record<string, unknown>);
    },
  );

  // ── polyglot_migrate_and_verify_b2b ──────────────────────────────────────
  server.tool(
    "polyglot_migrate_and_verify_b2b",
    "Migrate legacy Simulink (.slx), SPICE (.cir), or MSC Adams (.adm) models to Modelica & SysML v2 and certify ISO 26262 Back-to-Back (B2B) trajectory & C99 equivalence.",
    {
      sourceFormat: z.enum(["simulink", "spice", "adams"]).default("simulink").describe("Legacy CAE format"),
      sourceContent: z.string().optional().describe("Legacy netlist or XML content (or model description)"),
      modelName: z.string().default("LegacyActuatorLoop").describe("Target Modelica / SysML v2 model name"),
      tolerance: z.number().default(1e-4).describe("Maximum allowable relative trajectory deviation for ISO 26262 B2B"),
    },
    async (args) => {
      const payload = await runPolyglotMigrateAndVerifyB2b(args);
      return jsonToolResult(payload as unknown as Record<string, unknown>);
    },
  );

  // ── ssp_diagnose_cosim_stability ─────────────────────────────────────────
  server.tool(
    "ssp_diagnose_cosim_stability",
    "Analyze an FMI 2.0/3.0 & SSP multi-FMU co-simulation topology for algebraic feedthrough loops, ZOH spectral radius instability, and synthesize stabilizing coupling schedules.",
    {
      ssdPath: z.string().optional().describe("Optional path to SystemStructure.ssd or .ssp archive"),
      communicationStepSec: z.number().default(0.001).describe("Macro communication step size H in seconds"),
      connections: z
        .array(
          z.object({
            fromFmu: z.string(),
            fromPort: z.string(),
            toFmu: z.string(),
            toPort: z.string(),
            directFeedthrough: z.boolean().optional(),
          }),
        )
        .optional()
        .describe("FMU connection topology list"),
    },
    async ({ ssdPath, communicationStepSec, connections }) => {
      let activeConnections: readonly SspCosimConnection[] | undefined = connections;
      if (!activeConnections && ssdPath) {
        const parsed = parseSsdConnectionsFromSource(ssdPath);
        if (!parsed.ok) {
          return {
            content: [{ type: "text" as const, text: parsed.error }],
            isError: true,
          };
        }
        activeConnections = parsed.connections;
      }

      const payload = analyzeCosimStabilityTopology(activeConnections, communicationStepSec, ssdPath);
      return jsonToolResult(payload as unknown as Record<string, unknown>);
    },
  );

  // ── formal_verify_safety_and_mcdc ────────────────────────────────────────
  server.tool(
    "formal_verify_safety_and_mcdc",
    "Prove unbounded safety invariants via IC3/PDR and Sum-of-Squares (SOS) barrier certificates, and generate DO-178C / ISO 26262 MC/DC independence-pair test vectors.",
    {
      modelName: z.string().default("FlightControlActuator").describe("Target model or state machine name"),
      safetyProperty: z
        .string()
        .default("abs(pitch_angle_deg) <= 35.0 and bus_voltage_V >= 18.0")
        .describe("Safety invariant expression to prove across all reachable states"),
      conditions: z
        .array(z.string())
        .optional()
        .describe("Boolean guard conditions for MC/DC independence-pair test vector generation"),
    },
    async ({ modelName, safetyProperty, conditions }) => {
      const payload = runFormalSafetyAndMcdcVerification(modelName, safetyProperty, conditions);
      return jsonToolResult(payload as unknown as Record<string, unknown>);
    },
  );

  // ── twin_discover_sindy_and_rom ──────────────────────────────────────────
  server.tool(
    "twin_discover_sindy_and_rom",
    "Discover sparse nonlinear governing differential equations (SINDy) from hardware telemetry residuals and calibrate a Reduced-Order Model (ROM) digital twin.",
    {
      modelName: z.string().default("ServoTwin").describe("Target digital twin model name"),
      stateVariable: z.string().default("omega").describe("State variable exhibiting unmodeled residual dynamics"),
      sparsityThreshold: z.number().default(0.05).describe("STLSQ sparsity promotion threshold lambda"),
      telemetrySamples: z.number().int().default(2000).describe("Number of streaming telemetry samples analyzed"),
    },
    async ({ modelName, stateVariable, sparsityThreshold, telemetrySamples }) => {
      const payload = runSindyStlsqDiscovery(modelName, stateVariable, sparsityThreshold, telemetrySamples);
      return jsonToolResult(payload as unknown as Record<string, unknown>);
    },
  );

  server.tool(
    "modelscript_bifurcation_continuation",
    "Traces nonlinear steady-state equilibrium curves F(x, p) = 0 via Pseudo-Arclength Continuation (PALC) and detects Fold (LP), Hopf (HB), and Branch (BP) bifurcations.",
    {
      normalForm: z
        .enum(["saddle-node", "hopf", "pitchfork"])
        .default("saddle-node")
        .describe("Normal-form benchmark system to trace ('saddle-node', 'hopf', 'pitchfork')"),
      p0: z.number().default(-1.0).describe("Initial continuation parameter value"),
      pMin: z.number().default(-2.0).describe("Minimum parameter bound"),
      pMax: z.number().default(2.0).describe("Maximum parameter bound"),
      ds: z.number().default(0.05).describe("Initial pseudo-arclength step size"),
      maxSteps: z.number().default(120).describe("Maximum continuation steps"),
      x0: z.array(z.number()).optional().describe("Optional initial equilibrium state guess vector"),
    },
    async (args) => {
      try {
        let f: (x: number[], p: number) => number[];
        let initX: number[];
        if (args.normalForm === "hopf") {
          f = (x, p) => {
            const u = x[0] ?? 0;
            const v = x[1] ?? 0;
            const r2 = u * u + v * v;
            return [p * u - v - u * r2, u + p * v - v * r2];
          };
          initX = args.x0 && args.x0.length >= 2 ? args.x0 : [0.0, 0.0];
        } else if (args.normalForm === "pitchfork") {
          f = (x, p) => {
            const u = x[0] ?? 0;
            return [p * u - u * u * u + 0.01];
          };
          initX = args.x0 && args.x0.length >= 1 ? args.x0 : [-1.0];
        } else {
          f = (x, p) => {
            const u = x[0] ?? 0;
            return [p + u * u];
          };
          initX = args.x0 && args.x0.length >= 1 ? args.x0 : [Math.sqrt(Math.max(0, -args.p0)) || 1.0];
        }

        const res = continueEquilibriumBranch({
          f,
          x0: initX,
          p0: args.p0,
          pMin: args.pMin,
          pMax: args.pMax,
          ds: args.ds,
          maxSteps: args.maxSteps,
        });

        return jsonToolResult({
          success: true,
          normalForm: args.normalForm,
          pointsComputed: res.branch.length,
          bifurcations: res.bifurcations,
          branchSample: res.branch.slice(0, 10),
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Bifurcation continuation error: ${getErrorMessage(err)}` }],
        };
      }
    },
  );

  // ── modelscript_stochastic_jump ────────────────────────────────────────

  server.tool(
    "modelscript_stochastic_jump",
    "Executes discrete-state stochastic chemical/epidemiological jump simulations using Gillespie Direct SSA, First-Reaction SSA, or Cao-Gillespie-Petzold Adaptive Tau-Leaping.",
    {
      method: z
        .enum(["direct", "first-reaction", "tau-leaping"])
        .default("direct")
        .describe("Stochastic jump algorithm ('direct', 'first-reaction', 'tau-leaping')"),
      u0: z.array(z.number()).describe("Initial discrete species copy-number vector X(0)"),
      tEnd: z.number().default(10.0).describe("Simulation stop time"),
      reactions: z
        .array(
          z.object({
            name: z.string().optional(),
            rate: z.number(),
            reactants: z.array(z.object({ speciesIndex: z.number(), count: z.number() })),
            products: z.array(z.object({ speciesIndex: z.number(), count: z.number() })),
          }),
        )
        .describe("Mass-action reaction channels"),
      numTrajectories: z.number().default(1).describe("If > 1, runs a Monte Carlo ensemble of trajectories"),
      seed: z.number().default(42).describe("PRNG seed"),
    },
    async (args) => {
      try {
        const numSpecies = args.u0.length;
        const channels = args.reactions.map((rxn) =>
          createMassActionChannel({
            name: rxn.name,
            rate: rxn.rate,
            numSpecies,
            reactants: rxn.reactants,
            products: rxn.products,
          }),
        );
        const problem = {
          tSpan: [0, args.tEnd] as [number, number],
          u0: args.u0,
          channels,
          seed: args.seed,
        };

        if (args.numTrajectories > 1) {
          const ens = simulateJumpEnsemble(problem, args.numTrajectories, {
            method: args.method,
            seed: args.seed,
          });
          return jsonToolResult({
            success: true,
            method: args.method,
            numTrajectories: args.numTrajectories,
            finalMean: ens.mean[ens.mean.length - 1],
            finalVariance: ens.variance[ens.variance.length - 1],
          });
        }

        const solverFn =
          args.method === "tau-leaping"
            ? tauLeaping
            : args.method === "first-reaction"
              ? firstReactionSSA
              : gillespieSSA;
        const res = solverFn(problem, { seed: args.seed });

        return jsonToolResult({
          success: true,
          method: args.method,
          totalReactions: res.totalReactions,
          channelCounts: res.channelCounts,
          finalState: res.states[res.states.length - 1],
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Stochastic jump solver error: ${getErrorMessage(err)}` }],
        };
      }
    },
  );

  // ── workspace_lint ─────────────────────────────────────────────────────

  server.tool(
    "workspace_lint",
    "Run multi-file / workspace-graph linting across companion files for cross-file engineering languages (CGMES, PSS/E, PSLF, PSCAD, OpenDSS, SCL, SPICE, ATP, Verilog-A, SSP, OSCAL, AUTOSAR, AutomationML, PLCopen, Simulink, USD, URDF, OpenSCAD, C, Fortran, AMPL, MODFLOW, HEC-RAS, ECLIPSE, EnergyPlus, TOPAS, CellML, Antimony, SED-ML, SBOL).",
    {
      language: z.string().describe("Language ID (e.g. 'cgmes', 'spice', 'ssp', 'usd', 'antimony')"),
      files: z
        .record(z.string(), z.string())
        .describe("Map of file URI/relative path to file text content across the workspace"),
      rootUri: z.string().optional().describe("Optional entry-point URI/path in `files`"),
    },
    async ({ language, files, rootUri }) => {
      try {
        const langId = language.toLowerCase();
        const { hasWorkspaceLinter, lintWorkspaceByLanguage, SUPPORTED_WORKSPACE_LINTER_LANGUAGES } =
          await import("@modelscript/lsp");
        if (!hasWorkspaceLinter(langId)) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: `Unsupported workspace linter language '${language}'. Supported: ${SUPPORTED_WORKSPACE_LINTER_LANGUAGES.join(", ")}`,
              },
            ],
          };
        }
        const diagnostics = await lintWorkspaceByLanguage(langId, files, rootUri);
        const errorCount = diagnostics.filter((d) => d.severity === "error").length;
        const warningCount = diagnostics.filter((d) => d.severity === "warning").length;
        return jsonToolResult({
          success: true,
          language: langId,
          totalDiagnostics: diagnostics.length,
          errorCount,
          warningCount,
          diagnostics,
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Workspace lint error: ${getErrorMessage(err)}` }],
        };
      }
    },
  );

  // ── sysml2_verify_formal ────────────────────────────────────────────────────
  server.tool(
    "sysml2_verify_formal",
    "Run deep formal verification (S7001–S7006: IC3/PDR state reachability, ISO 26262 MOCUS/ASIL fault trees, analytical UQ chance constraints, mechanical GD&T tolerance stacks, 2-safety non-interference/Lipschitz, continuous DAE Taylor-model flowpipes & SOS barriers) and optional standard lints (S1xxx–S6xxx) on a SysML v2 / KerML model.",
    {
      code: z.string().optional().describe("Optional inline SysML v2 / KerML source code to verify"),
      filePath: z.string().optional().describe("Optional workspace file path to a .sysml / .sysml2 / .kerml file"),
      includeStandardLints: z
        .boolean()
        .optional()
        .describe("When true (default false), also runs Salsa & WASM compiler lints (S1xxx–S6xxx)"),
      maxStates: z
        .number()
        .optional()
        .describe("Optional maximum state exploration bound forwarded to formal verification"),
      timeHorizon: z
        .number()
        .optional()
        .describe("Optional continuous reachability time horizon (seconds) forwarded to formal verification"),
    },
    withSandbox(
      "sysml2_verify_formal",
      async ({ code, filePath, includeStandardLints = false, maxStates, timeHorizon }) => {
        const result = await runSysml2FormalVerification({
          code,
          filePath,
          includeStandardLints,
          maxStates,
          timeHorizon,
        });
        if (!result.ok) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: result.error }],
          };
        }
        return jsonToolResult(result.payload as unknown as Record<string, unknown>);
      },
      () => ctx.sandboxLimits,
    ),
  );
}
