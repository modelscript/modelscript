// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * MCP verification, exact-rational evaluation, and KerML/SysML query tools:
 * - `sysml2_eval`: Evaluate bound SysML v2 / KerML features with exact rational arithmetic and SI units
 * - `sysml2_verify`: Run 3-valued formal constraint & satisfy verification (`--ranges`, `--solve`)
 * - `sysml2_query`: Evaluate KerML/SysML v2 model query expressions (`ownedFeature`, `all`, `select`, `istype`)
 * - `sysml2_verify_contracts`: Compositional polyglot Assume-Guarantee verification & exact-rational refinement
 * - `sysml2_verify_stl`: Evaluate SysML v2 requirements as quantitative STL robustness over traces
 * - `sysml2_dse`: Enumerate architecture-feasible discrete/linear SysML v2 configurations
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RationalFormatMode } from "@modelscript/runtime";
import {
  SysML2ModelEvaluator,
  createSysML2QueryEngine,
  createSysML2WorkspaceIndex,
  evaluateSysmlRequirementsAsStl,
  formatPropagatedDomain,
  formatSysML2Value,
  generatePolyglotVerificationCertificate,
  loadEmbeddedKerMLStdlib,
  optimizeSysmlObjective,
  runPolyglotCegarVerification,
  solveFeasibleSysmlConfigurations,
  verifyModelConstraints,
  verifyPolyglotAssumeGuarantee,
  type ExternalPolyglotBinding,
  type TaggedAssumeGuaranteeContract,
} from "@modelscript/sysml2";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { withSandbox } from "./sandbox.js";
import { resolveWorkspacePath } from "./tools/shared.js";
import type { ServerContext } from "./types.js";

const NUMBER_FORMAT_VALUES = ["exact", "decimal", "approx", "mixed", "parens", "overline", "unicode"] as const;
const NumberFormatSchema = z.enum(NUMBER_FORMAT_VALUES).optional();

type DslWasmParserBundle = Awaited<ReturnType<(typeof import("@modelscript/dsl"))["createWasmParser"]>>;
let cachedSysmlWasmBundle: DslWasmParserBundle | null = null;

async function getSysmlWasmBundle(): Promise<DslWasmParserBundle> {
  if (cachedSysmlWasmBundle) return cachedSysmlWasmBundle;
  const { createWasmParser } = await import("@modelscript/dsl");
  const req = createRequire(import.meta.url);
  let wasmPath: string;
  try {
    wasmPath = req.resolve("@modelscript/sysml2/parser.tables.bin");
  } catch {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const fallbackPath = path.resolve(currentDir, "../../languages/sysml2/dist/parser.tables.bin");
    const candidates = [fallbackPath, path.resolve(currentDir, "../../../languages/sysml2/dist/parser.tables.bin")];
    wasmPath = candidates.find((p) => fs.existsSync(p)) ?? fallbackPath;
  }
  cachedSysmlWasmBundle = await createWasmParser(wasmPath);
  return cachedSysmlWasmBundle;
}

interface SysMLAstNodeLike {
  descendantForIndex?(start: number, end: number): SysMLAstNodeLike | null;
}

async function buildSysmlQueryDb(opts: { files?: string[] | undefined; source?: string | undefined }) {
  const files = opts.files ?? [];
  const source = opts.source;
  if (files.length === 0 && (!source || source.trim().length === 0)) {
    return { error: "Either 'files' or 'source' must be provided." } as const;
  }

  const { parser } = await getSysmlWasmBundle();
  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser as unknown as Parameters<typeof loadEmbeddedKerMLStdlib>[1]);

  const sourceTexts = new Map<string, string>();
  const astMap = new Map<string, SysMLAstNodeLike>();

  for (const rawFile of files) {
    const safePath = resolveWorkspacePath(rawFile);
    if (!fs.existsSync(safePath)) {
      return { error: `File not found: '${rawFile}'.` } as const;
    }
    const text = fs.readFileSync(safePath, "utf-8");
    const uri = `file://${safePath}`;
    sourceTexts.set(uri, text);
    const tree = parser.parse(text);
    const ast = tree ? (tree.rootNode as unknown as SysMLAstNodeLike) : null;
    if (ast) astMap.set(uri, ast);
    ws.register(uri, () => ast as unknown as ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>, text);
  }

  if (typeof source === "string" && source.trim().length > 0) {
    const inlineUri = "file:///mcp/inline-verify.sysml";
    sourceTexts.set(inlineUri, source);
    const tree = parser.parse(source);
    const ast = tree ? (tree.rootNode as unknown as SysMLAstNodeLike) : null;
    if (ast) astMap.set(inlineUri, ast);
    ws.register(inlineUri, () => ast as unknown as ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>, source);
  }

  const unified = await ws.getIndexAsync();
  const qe = createSysML2QueryEngine(unified, {
    getText: (startOffset: number, endOffset: number, entry?: { resourceId?: string | undefined }) => {
      if (!entry?.resourceId) return null;
      const txt = sourceTexts.get(entry.resourceId);
      return txt ? txt.slice(startOffset, endOffset) : null;
    },
    getNode: (startOffset: number, endOffset: number, entry?: { resourceId?: string | undefined }) => {
      if (!entry?.resourceId) return null;
      const ast = astMap.get(entry.resourceId);
      if (!ast?.descendantForIndex) return null;
      return ast.descendantForIndex(startOffset, Math.max(startOffset, endOffset - 1)) as ReturnType<
        NonNullable<Parameters<typeof createSysML2QueryEngine>[1]>["getNode"]
      >;
    },
  });

  return {
    qdb: qe.toQueryDB(),
    artifacts: Array.from(sourceTexts.entries()).map(([pathOrUri, content]) => ({
      domain: "sysml2",
      pathOrUri,
      content,
    })),
  } as const;
}

function errorResult(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

export function registerSysmlVerificationTools(server: McpServer, _ctx?: ServerContext): void {
  server.tool(
    "sysml2_eval",
    "Evaluate bound SysML v2 / KerML feature values with exact BigInt rational arithmetic, ISQ/SI units, and dependency provenance.",
    {
      files: z.array(z.string()).optional().describe("Workspace .sysml / .kerml file paths"),
      source: z.string().optional().describe("Optional inline SysML v2 / KerML source code"),
      targets: z.array(z.string()).optional().describe("Optional qualified feature names to evaluate"),
      numberFormat: NumberFormatSchema.describe("Rational number display format (default: exact)"),
    },
    withSandbox("sysml2_eval", async ({ files, source, targets, numberFormat }) => {
      const built = await buildSysmlQueryDb({ files, source });
      if ("error" in built) return errorResult(built.error);

      const style: RationalFormatMode = numberFormat ?? "exact";
      const evaluator = new SysML2ModelEvaluator(built.qdb);
      const fmtOpts = { style };

      if (targets && targets.length > 0) {
        const results = targets.map((fqn) => {
          const sym = evaluator.resolveQualified(fqn);
          if (!sym) {
            return {
              name: fqn,
              kind: "undecided",
              value: `<unresolved: ${fqn}>`,
              dependencies: [],
              hiddenDefaultFailures: [],
            };
          }
          const parentSym = sym.parentId !== null ? built.qdb.symbol(sym.parentId) : undefined;
          const stack =
            parentSym && parentSym.ruleName !== "Package" && parentSym.ruleName !== "LibraryPackage" ? [parentSym] : [];
          const rep = evaluator.evaluateFeatureReport(sym, evaluator.createContext(stack));
          return {
            name: fqn,
            kind: rep.value.kind,
            value: formatSysML2Value(rep.value, fmtOpts),
            dependencies: rep.dependencies,
            hiddenDefaultFailures: rep.hiddenDefaultFailures,
          };
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ count: results.length, results }, null, 2) }],
        };
      }

      const all = evaluator.evaluateAllFeatures().map((entry) => ({
        name: entry.fqn,
        kind: entry.value.kind,
        value: formatSysML2Value(entry.value, fmtOpts),
      }));
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ count: all.length, results: all }, null, 2) }],
      };
    }),
  );

  server.tool(
    "sysml2_verify",
    "Run 3-valued SysML v2 constraint and satisfy claim verification with optional interval propagation (--ranges) and residual SMT/Gomory solving (--solve).",
    {
      files: z.array(z.string()).optional().describe("Workspace .sysml / .kerml file paths"),
      source: z.string().optional().describe("Optional inline SysML v2 / KerML source code"),
      ranges: z
        .boolean()
        .optional()
        .describe("Enable exact-rational/integer/bool/enum interval propagation (default: true)"),
      solve: z
        .boolean()
        .optional()
        .describe("Enable residual SMT / exact LRA+LIA Gomory / Enum solving (default: true)"),
      valueUnits: z
        .enum(["si", "as-written"])
        .optional()
        .describe("Unit display mode for ranges & witnesses (default: si)"),
      numberFormat: NumberFormatSchema.describe("Rational number display format (default: exact)"),
      backend: z.enum(["in-process", "z3"]).optional().describe("Solver backend (default: in-process)"),
      externalBindings: z
        .array(
          z.object({
            variable: z.string(),
            value: z.union([z.number(), z.string(), z.boolean()]).optional(),
            lo: z.union([z.number(), z.string()]).optional(),
            hi: z.union([z.number(), z.string()]).optional(),
            loOpen: z.boolean().optional(),
            hiOpen: z.boolean().optional(),
            unit: z.string().optional(),
            sourceDomain: z.enum(["modelica", "cad", "ecad", "fea", "verilog", "vhdl", "fmu", "custom"]).optional(),
            sourceElement: z.string().optional(),
          }),
        )
        .optional()
        .describe("Optional cross-language @thread / TGG bindings to seed polyglot CEGAR propagation"),
      emitCertificate: z
        .boolean()
        .optional()
        .describe("When true, emit a tamper-evident SHA-256 DigitalThreadProofManifest certificate"),
      unsatCore: z
        .boolean()
        .optional()
        .describe("When true, extract a minimal unsatisfiable core (MUS) of conflicting constraint IDs/names"),
    },
    withSandbox(
      "sysml2_verify",
      async ({
        files,
        source,
        ranges = true,
        solve = true,
        valueUnits = "si",
        numberFormat,
        backend = "in-process",
        externalBindings,
        emitCertificate = false,
        unsatCore = false,
      }) => {
        const built = await buildSysmlQueryDb({ files, source });
        if ("error" in built) return errorResult(built.error);

        const style: RationalFormatMode = numberFormat ?? "exact";
        const fmtOpts = { style };
        const hasExternalBindings = Array.isArray(externalBindings) && externalBindings.length > 0;
        const cegarReport = hasExternalBindings
          ? await runPolyglotCegarVerification(built.qdb, {
              externalBindings: externalBindings as ExternalPolyglotBinding[],
              valueUnits,
            })
          : null;
        const report = cegarReport
          ? cegarReport
          : await verifyModelConstraints(built.qdb, {
              ranges,
              solve,
              unsatCore,
              valueUnits,
              backend,
            });

        const constraints = report.constraints.map((c) => {
          let solveOut: Record<string, unknown> | undefined;
          if (c.solve) {
            if (c.solve.status === "satisfiable") {
              const witness: Record<string, string> = {};
              for (const [k, v] of Object.entries(c.solve.witness)) {
                witness[k] = formatSysML2Value(v, fmtOpts);
              }
              solveOut = { status: "satisfiable", witness };
            } else {
              solveOut = { ...c.solve };
            }
          }
          return {
            ...c,
            ...(solveOut ? { solve: solveOut } : {}),
          };
        });

        const narrowedRanges: Record<string, string> = {};
        for (const [k, dom] of report.narrowedRanges.entries()) {
          narrowedRanges[k] = formatPropagatedDomain(dom, style);
        }

        const certificate = emitCertificate
          ? await generatePolyglotVerificationCertificate(built.qdb, {
              artifacts: built.artifacts,
              verificationReport: {
                satisfiedCount: report.satisfiedCount,
                violatedCount: report.violatedCount,
                undecidedCount: report.undecidedCount,
                constraints: report.constraints,
                claims: report.claims,
                narrowedRanges: report.narrowedRanges,
              },
            })
          : null;

        const payload = {
          satisfiedCount: report.satisfiedCount,
          violatedCount: report.violatedCount,
          undecidedCount: report.undecidedCount,
          constraints,
          claims: report.claims,
          narrowedRanges,
          ...(cegarReport
            ? {
                dimensionConflicts: cegarReport.dimensionConflicts,
                tierTrace: cegarReport.tierTrace,
              }
            : {}),
          ...(!cegarReport && "unsatCore" in report && report.unsatCore ? { unsatCore: report.unsatCore } : {}),
          ...(certificate
            ? {
                certificate: {
                  digest: certificate.digest,
                  isCertifiedAllSatisfied: certificate.isCertifiedAllSatisfied,
                  hasViolations: certificate.hasViolations,
                  manifest: certificate.manifest,
                },
              }
            : {}),
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
        };
      },
    ),
  );

  server.tool(
    "sysml2_query",
    "Evaluate a KerML/SysML v2 model query expression (e.g. 'ownedFeature(Pkg::Vehicle)->select { in p; p istype Pkg::Wheel }').",
    {
      expr: z.string().min(1).describe("KerML / SysML v2 query expression"),
      files: z.array(z.string()).optional().describe("Workspace .sysml / .kerml file paths"),
      source: z.string().optional().describe("Optional inline SysML v2 / KerML source code"),
      numberFormat: NumberFormatSchema.describe("Rational number display format (default: exact)"),
    },
    withSandbox("sysml2_query", async ({ expr, files, source, numberFormat }) => {
      const built = await buildSysmlQueryDb({ files, source });
      if ("error" in built) return errorResult(built.error);

      const style: RationalFormatMode = numberFormat ?? "exact";
      const evaluator = new SysML2ModelEvaluator(built.qdb);
      const rep = evaluator.evaluateExpressionReport(expr);
      const payload = {
        expression: expr,
        kind: rep.value.kind,
        value: formatSysML2Value(rep.value, { style }),
        dependencies: rep.dependencies,
        hiddenDefaultFailures: rep.hiddenDefaultFailures,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
      };
    }),
  );

  server.tool(
    "sysml2_verify_contracts",
    "Verify compositional polyglot Assume-Guarantee contracts between SysML v2 requirements and external domain components, synthesizing exact-rational interface refinements on mismatch.",
    {
      files: z.array(z.string()).optional().describe("Workspace .sysml / .kerml file paths"),
      source: z.string().optional().describe("Optional inline SysML v2 / KerML source code"),
      externalContracts: z
        .array(
          z.object({
            componentName: z.string(),
            domain: z.enum(["sysml", "modelica", "cad_fea", "psse", "pscad", "ampl", "c", "fortran"]).optional(),
            assumptions: z.array(z.string()),
            guarantees: z.array(z.string()),
          }),
        )
        .optional()
        .describe("External multi-domain subsystem contracts to compose with SysML v2 requirements"),
      scopeFilter: z.string().optional().describe("Optional FQN or name filter for SysML requirement extraction"),
    },
    withSandbox("sysml2_verify_contracts", async ({ files, source, externalContracts, scopeFilter }) => {
      const built = await buildSysmlQueryDb({ files, source });
      if ("error" in built) return errorResult(built.error);

      const mappedExternal: TaggedAssumeGuaranteeContract[] = (externalContracts ?? []).map((c) => ({
        name: c.componentName,
        ...(c.domain ? { domain: c.domain } : {}),
        assumptions: c.assumptions,
        guarantees: c.guarantees,
      }));

      const result = verifyPolyglotAssumeGuarantee(
        built.qdb,
        mappedExternal,
        scopeFilter !== undefined ? { scopeFilter } : {},
      );

      const refinements = result.refinements.map((r) => ({
        producerComponent: r.producerComponent,
        consumerComponent: r.consumerComponent,
        variable: r.variable,
        operator: r.operator,
        requiredBound: r.requiredBound,
        currentProducerBound: r.currentProducerBound,
        suggestedContractClause: r.suggestedContractClause,
        ...(r.requiredBoundValue !== undefined ? { requiredBoundValue: r.requiredBoundValue.format("exact") } : {}),
        ...(r.currentProducerBoundValue !== undefined
          ? { currentProducerBoundValue: r.currentProducerBoundValue.format("exact") }
          : {}),
        margin: r.margin.format("exact"),
        ...(r.witnessValue !== undefined ? { witnessValue: r.witnessValue.format("exact") } : {}),
        isProducerRefinable: r.isProducerRefinable,
        obligationKind: r.obligationKind,
        reason: r.reason,
      }));

      const payload = {
        isCertifiedSafe: result.isCertifiedSafe,
        systemContractName: result.systemContract.name,
        domainsEvaluated: result.multiDomainResult.domainsEvaluated,
        contractsCount: result.sysmlContracts.length + result.externalContracts.length,
        compositionProof: result.compositionProof,
        refinements,
        summary: result.summary,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
      };
    }),
  );

  server.tool(
    "sysml2_verify_stl",
    "Evaluate SysML v2 assert constraints and requirement assume/require clauses as quantitative Signal Temporal Logic (STL) robustness over a simulation trajectory.",
    {
      files: z.array(z.string()).optional().describe("Workspace .sysml / .kerml file paths"),
      source: z.string().optional().describe("Optional inline SysML v2 / KerML source code"),
      times: z.array(z.number()).describe("Monotonic simulation timestamps in seconds"),
      signals: z.record(z.string(), z.array(z.number())).describe("Named signal sample arrays aligned with times"),
      defaultOperator: z
        .enum(["Always", "Eventually"])
        .optional()
        .describe("Default temporal operator when not annotated (default: Always)"),
      signalUnits: z
        .record(z.string(), z.string())
        .optional()
        .describe("Optional unit per signal name (defaults to coherent SI)"),
    },
    withSandbox("sysml2_verify_stl", async ({ files, source, times, signals, defaultOperator, signalUnits }) => {
      const built = await buildSysmlQueryDb({ files, source });
      if ("error" in built) return errorResult(built.error);

      let report;
      try {
        report = evaluateSysmlRequirementsAsStl(
          built.qdb,
          { times, signals },
          {
            ...(defaultOperator
              ? { temporalOperator: defaultOperator === "Eventually" ? "eventually" : "always" }
              : {}),
            ...(signalUnits ? { signalUnits } : {}),
          },
        );
      } catch (err: unknown) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }

      const payload = {
        allSatisfied: report.allSatisfied,
        satisfiedCount: report.satisfiedCount,
        violatedCount: report.violatedCount,
        rho0: report.rho0,
        minMargin: report.minMargin,
        criticalTime: report.criticalTime ?? null,
        results: report.results.map((r) => ({
          name: r.name,
          expression: r.expression,
          temporalOperator: r.temporalOperator,
          timeInterval: r.timeInterval,
          formula: r.formula,
          rho0: r.rho0,
          satisfied: r.satisfied,
          minMargin: r.minMargin,
          criticalTime: r.criticalTime ?? null,
          worstMarginTime: r.worstMarginTime,
          violationIntervals: r.violationIntervals,
          robustnessTrajectory: Array.from(r.robustnessTrajectory),
          ...(r.diagnosticExplanation ? { diagnosticExplanation: r.diagnosticExplanation } : {}),
        })),
        skippedRequirements: report.skippedRequirements,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
      };
    }),
  );

  server.tool(
    "sysml2_dse",
    "Enumerate finite discrete SysML v2 architectural configurations (Enum, Boolean, bounded Integer) and prune infeasible combinations via exact interval propagation and QF_LRA/QF_LIA solving.",
    {
      files: z.array(z.string()).optional().describe("Workspace .sysml / .kerml file paths"),
      source: z.string().optional().describe("Optional inline SysML v2 / KerML source code"),
      maxConfigs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Maximum number of discrete configurations to enumerate (default: 4096)"),
    },
    withSandbox("sysml2_dse", async ({ files, source, maxConfigs }) => {
      const built = await buildSysmlQueryDb({ files, source });
      if ("error" in built) return errorResult(built.error);

      const res = await solveFeasibleSysmlConfigurations(
        built.qdb,
        maxConfigs !== undefined ? { maxConfigurations: maxConfigs } : {},
      );

      const feasibleConfigs = res.feasibleConfigs.map((cfg) => ({
        id: cfg.id,
        discreteValues: cfg.discreteValues,
        numericParameters: cfg.numericParameters,
        exactWitness: Object.fromEntries(
          Object.entries(cfg.exactWitness).map(([k, v]) => [k, formatSysML2Value(v, { style: "exact" })]),
        ),
        sizingBounds: Object.fromEntries(
          Object.entries(cfg.sizingBounds).map(([k, b]) => [
            k,
            {
              ...(b.min !== undefined ? { min: b.min } : {}),
              ...(b.max !== undefined ? { max: b.max } : {}),
              ...(b.exactMin !== undefined ? { exactMin: b.exactMin.format("exact") } : {}),
              ...(b.exactMax !== undefined ? { exactMax: b.exactMax.format("exact") } : {}),
              ...(b.loOpen !== undefined ? { loOpen: b.loOpen } : {}),
              ...(b.hiOpen !== undefined ? { hiOpen: b.hiOpen } : {}),
              isInteger: b.isInteger,
            },
          ]),
        ),
      }));

      const discreteDomains = res.discreteDomains.map((d) =>
        d.kind === "int"
          ? {
              kind: d.kind,
              name: d.name,
              values: d.values,
              lo: d.lo.toString(),
              hi: d.hi.toString(),
            }
          : d,
      );

      const domains: Record<string, unknown> = {};
      for (const [k, dom] of res.domains.entries()) {
        if (dom.kind === "empty") {
          domains[k] = { kind: "empty", display: formatPropagatedDomain(dom) };
        } else if (dom.kind === "bool") {
          domains[k] = {
            kind: "bool",
            canBeTrue: dom.canBeTrue,
            canBeFalse: dom.canBeFalse,
            display: formatPropagatedDomain(dom),
          };
        } else if (dom.kind === "enum") {
          domains[k] = {
            kind: "enum",
            typeName: dom.typeName,
            literals: Array.from(dom.literals).sort(),
            display: formatPropagatedDomain(dom),
          };
        } else if (dom.kind === "int") {
          domains[k] = {
            kind: "int",
            lo: dom.lo === null ? null : dom.lo.toString(),
            hi: dom.hi === null ? null : dom.hi.toString(),
            display: formatPropagatedDomain(dom),
          };
        } else {
          domains[k] = {
            kind: "real",
            lo: dom.lo.kind === "fin" ? dom.lo.value.format("exact") : dom.lo.kind,
            hi: dom.hi.kind === "fin" ? dom.hi.value.format("exact") : dom.hi.kind,
            ...(dom.unitDisplay ? { unitDisplay: dom.unitDisplay } : {}),
            display: formatPropagatedDomain(dom),
          };
        }
      }

      const payload = {
        feasibleConfigs,
        prunedCount: res.prunedCount,
        totalCombinationsChecked: res.totalCombinationsChecked,
        discreteDomains,
        domains,
        enumMappings: res.enumMappings,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
      };
    }),
  );

  server.tool(
    "sysml2_optimize",
    "Optimize an objective expression (minimize/maximize) modulo SysML v2 linear, MILP, and bounded nonlinear integer constraints using exact OMT.",
    {
      expr: z.string().min(1).describe("Objective expression to optimize (e.g. 'chassisMass + engineMass')"),
      direction: z.enum(["minimize", "maximize"]).optional().describe("Optimization direction (default: minimize)"),
      files: z.array(z.string()).optional().describe("Workspace .sysml / .kerml file paths"),
      source: z.string().optional().describe("Optional inline SysML v2 / KerML source code"),
      numberFormat: NumberFormatSchema.describe("Rational number display format (default: exact)"),
      maxIterations: z.number().int().positive().optional().describe("Maximum OMT search iterations"),
    },
    withSandbox(
      "sysml2_optimize",
      async ({ expr, direction = "minimize", files, source, numberFormat, maxIterations }) => {
        const built = await buildSysmlQueryDb({ files, source });
        if ("error" in built) return errorResult(built.error);

        const style: RationalFormatMode = numberFormat ?? "exact";
        const fmtOpts = { style };
        const verifyRep = await verifyModelConstraints(built.qdb, { ranges: true, solve: false });
        const optRes = optimizeSysmlObjective(built.qdb, {
          objectiveExpr: expr,
          direction,
          narrowedRanges: verifyRep.narrowedRanges,
          ...(maxIterations !== undefined ? { maxIterations } : {}),
        });

        const witness = optRes.witness
          ? Object.fromEntries(Object.entries(optRes.witness).map(([k, v]) => [k, formatSysML2Value(v, fmtOpts)]))
          : undefined;
        const payload = {
          status: optRes.status,
          objective: expr,
          direction,
          ...(optRes.objectiveValue ? { objectiveValue: formatSysML2Value(optRes.objectiveValue, fmtOpts) } : {}),
          ...(witness ? { witness } : {}),
          iterations: optRes.iterations,
          ...(optRes.reason ? { reason: optRes.reason } : {}),
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
        };
      },
    ),
  );
}
