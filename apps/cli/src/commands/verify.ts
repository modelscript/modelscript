// SPDX-License-Identifier: AGPL-3.0-or-later

import { compileToWasm, generateFmu, generateFmuWasmSource } from "@modelscript/exchange/fmu";
import { Context } from "@modelscript/modelica/context";
import { createModelicaWorkspaceIndex } from "@modelscript/modelica/factory";
import modelicaLangFallback from "@modelscript/modelica/language";
import { createWasmParser } from "@modelscript/modelica/parser";
import {
  createWarmStartSnapshot,
  discoverCrossLanguageThreads,
  enrichSymbolIndexFromSource,
  extractLightweightSymbolIndexFromSource,
  getBfoIofCoreAxioms,
  getDefaultEngineeringShaclShapes,
  getDefaultEngineeringSwrlRules,
  projectHypergraphThreadsToAxioms,
  registerBuiltInSemanticAdapters,
  restoreFromWarmStartSnapshot,
  runBfoIofConformanceSuite,
  runPolyglotOntologyAudit,
  SemanticAxiomProjector,
  TableauReasoner,
  type OntologySymbolIndex,
  type OWL2Axiom,
  type PolyglotOntologyAuditReport,
} from "@modelscript/ontology";
import { initBltWasm, UnifiedWorkspace } from "@modelscript/runtime";
import {
  ArenaSimulator,
  runWasmSimulation,
  simulateArenaAsync,
  UnifiedVerifier,
  type UnifiedVerificationOptions,
  type UnifiedVerificationReport,
} from "@modelscript/simulate";
import { createSysML2WorkspaceIndex } from "@modelscript/sysml2/factory";
import sysml2LangFallback from "@modelscript/sysml2/language";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Argv, CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import { NodeFileSystem } from "../util/filesystem.js";
import { ensureModelicaParser, getModelicaParser } from "../util/parser-bootstrap.js";
import { Profiler } from "../util/timing.js";

const require = createRequire(import.meta.url);

interface VerifyArgs {
  target?: string | undefined;
  paths: string[];
  all?: boolean | undefined;
  decisions?: boolean | undefined;
  contracts?: boolean | undefined;
  stateMachines?: boolean | undefined;
  flowpipe?: boolean | undefined;
  order?: number | undefined;
  dt?: number | undefined;
  horizon?: number | undefined;
  initialSet?: string | undefined;
  barriers?: boolean | undefined;
  falsify?: boolean | undefined;
  simulation?: boolean | undefined;
  clearance?: boolean | undefined;
  mcdc?: boolean | undefined;
  b2b?: boolean | undefined;
  b2bTol?: number | undefined;
  b2bCompiler?: string | undefined;
  b2bDt?: number | undefined;
  algorithms?: boolean | undefined;
  engine: string;
  timing?: boolean | undefined;
  format?: "terminal" | "json" | "ctrf" | "junit" | "sarif" | "html" | "dhf" | undefined;
  report?: string | undefined;
  export?: string | undefined;
  exportDir?: string | undefined;
  updateHypergraph?: boolean | undefined;
  coordinator?: boolean | undefined;
  sync?: boolean | undefined;
  fix?: boolean | undefined;
  flattener?: "ts" | "wasm" | "hybrid" | "diff" | undefined;
  publishTo?: string | undefined;
  misra?: boolean | undefined;
  compileCommands?: string | undefined;
  level?: number | undefined;
  cegar?: boolean | undefined;
  acsl?: boolean | undefined;
  proofManifest?: string | undefined;
  equiv?: boolean | undefined;
  eps?: number | undefined;
  closedLoop?: boolean | undefined;
  ranges?: boolean | undefined;
  solve?: boolean | undefined;
  z3?: string | undefined;
  ontology?: boolean | undefined;
  shacl?: "off" | "advisory" | "strict" | undefined;
  cacheDir?: string | undefined;
  "cache-dir"?: string | undefined;
  bfoConformance?: boolean | undefined;
  "bfo-conformance"?: boolean | undefined;
}

export const Verify: CommandModule<{}, VerifyArgs> = {
  command: "verify [target] [paths..]",
  describe: "Unified formal verification and simulation validation for SysML v2 and Modelica",

  builder: (yargs) => {
    return yargs
      .positional("target", {
        description: "optional target element, verification case, or model name",
        type: "string",
      })
      .positional("paths", {
        array: true,
        default: [],
        description: "paths of libraries, modules (.mo), SysML (.sysml), or CAD files to verify",
        type: "string",
      })
      .option("all", {
        description: "execute all applicable formal verification stages",
        type: "boolean",
        default: false,
      })
      .option("decisions", {
        description: "verify decision table exhaustiveness and determinism",
        type: "boolean",
        default: true,
      })
      .option("contracts", {
        description: "verify assume-guarantee contract compatibility and refinement",
        type: "boolean",
        default: true,
      })
      .option("state-machines", {
        description: "verify state machine and activity workflow soundness/deadlock-freedom",
        type: "boolean",
        default: true,
      })
      .option("flowpipe", {
        description: "enable validated continuous/hybrid reachability flowpipes",
        type: "boolean",
        default: false,
      })
      .option("order", {
        description: "Taylor model flowpipe expansion order",
        type: "number",
        default: 4,
      })
      .option("dt", {
        description: "time step size in seconds for flowpipe reachability",
        type: "number",
      })
      .option("horizon", {
        description: "time horizon (stop time) in seconds for flowpipe reachability",
        type: "number",
      })
      .option("initial-set", {
        description: "initial state set bounds (e.g. 'x=[0.9,1.1],y=[-0.1,0.1]')",
        type: "string",
      })
      .option("barriers", {
        description: "enable sum-of-squares barrier certificate synthesis",
        type: "boolean",
        default: false,
      })
      .option("falsify", {
        description: "enable adversarial requirement falsification",
        type: "boolean",
        default: false,
      })
      .option("simulation", {
        description: "verify dynamic simulation trajectory requirements",
        type: "boolean",
        default: true,
      })
      .option("clearance", {
        description: "enable 3D CAD clearance and physical collision verification",
        type: "boolean",
        default: false,
      })
      .option("mcdc", {
        description: "synthesize 100% MC/DC independent condition test pairs",
        type: "boolean",
        default: false,
      })
      .option("b2b", {
        description: "verify Back-to-Back MiL-vs-SiL equivalence against standalone C99",
        type: "boolean",
        default: false,
      })
      .option("b2b-tol", {
        description: "maximum allowable numerical tolerance between MiL and SiL",
        type: "number",
        default: 1e-4,
      })
      .option("b2b-compiler", {
        description: "host/target C compiler for SiL compilation",
        type: "string",
        choices: ["gcc", "clang", "tcc", "arm-none-eabi-gcc"],
        default: "gcc",
      })
      .option("b2b-dt", {
        description: "fixed integration step size in seconds for SiL RK4",
        type: "number",
      })
      .option("algorithms", {
        description: "execute sound algorithmic abstract interpretation for zero RTEs",
        type: "boolean",
        default: true,
      })
      .option("format", {
        description: "output report format: terminal, json, ctrf, junit, sarif, html, or dhf",
        type: "string",
        choices: ["terminal", "json", "ctrf", "junit", "sarif", "html", "dhf"],
        default: "terminal",
      })
      .option("report", {
        description: "write test report to specified file path",
        type: "string",
      })
      .option("export", {
        description: "comma-separated list of formal spec export formats: smt2, nuxmv, ocra, mos",
        type: "string",
      })
      .option("export-dir", {
        description: "target directory for exported formal specifications",
        type: "string",
        default: ".",
      })
      .option("flattener", {
        alias: "F",
        choices: ["ts", "wasm", "hybrid", "diff"],
        default: "hybrid",
        description: "Flattener backend: 'ts', 'wasm', 'hybrid', or 'diff'",
        type: "string",
      })
      .option("engine", {
        description: "simulation backend: wasm or js",
        type: "string",
        choices: ["wasm", "js"],
        default: "wasm",
      })
      .option("timing", {
        description: "output timing JSON to stderr",
        type: "boolean",
        default: false,
      })
      .option("update-hypergraph", {
        description: "synchronize verification verdicts directly into digital thread hypergraph",
        type: "boolean",
        default: false,
      })
      .option("coordinator", {
        description:
          "execute polyglot SemanticTheoryCoordinator & DigitalThreadHypergraph verification across arbitrary N files and languages",
        type: "boolean",
        default: false,
      })
      .option("sync", {
        description: "apply suggested cross-file digital thread synchronization edits on disk",
        type: "boolean",
        default: false,
      })
      .option("fix", {
        description: "alias for --sync; apply suggested digital thread fixes on disk",
        type: "boolean",
        default: false,
      })
      .option("publish-to", {
        description:
          "publish verification run evidence to a remote ALM dependency in modelscript.yaml (package name or 'all')",
        type: "string",
      })
      .option("misra", {
        description: "run MISRA C:2012/2023 compliance analysis with Green/Red/Orange/Gray tallies and deviations",
        type: "boolean",
        default: false,
      })
      .option("compile-commands", {
        description: "path to Clang/CMake compile_commands.json to ingest C translation units and -D/-I flags",
        type: "string",
      })
      .option("level", {
        description:
          "verification ladder depth: 0=fast, 1=ownership+FFI (default), 2=+CEGAR, 3=+ACSL+dimensional+manifest",
        type: "number",
        choices: [0, 1, 2, 3],
      })
      .option("cegar", {
        description: "enable CFG -> CHC CEGAR refinement (Orange -> Green/Red)",
        type: "boolean",
        default: false,
      })
      .option("acsl", {
        description: "enable inline ACSL contract and termination verification for C and Fortran",
        type: "boolean",
        default: false,
      })
      .option("proof-manifest", {
        description: "write SHA-256 tamper-evident proof manifest JSON to specified file path",
        type: "string",
      })
      .option("equiv", {
        description: "verify relational equivalence |ref(x) - target(x)| <= eps across two C/Fortran/Modelica files",
        type: "boolean",
        default: false,
      })
      .option("eps", {
        description: "maximum allowable tolerance epsilon for --equiv relational verification",
        type: "number",
        default: 1e-4,
      })
      .option("closed-loop", {
        description:
          "verify closed-loop safety of a Modelica plant coupled with a C/Fortran controller and emit ProofManifest",
        type: "boolean",
        default: false,
      })
      .option("ranges", {
        description: "run exact-rational interval propagation on SysML v2 constraints",
        type: "boolean",
        default: false,
      })
      .option("solve", {
        description: "dispatch residual undecided SysML v2 constraints to SMT",
        type: "boolean",
        default: false,
      })
      .option("z3", {
        description: "optional path to Z3 binary for SysML v2 residual solving (implies --solve)",
        type: "string",
      })
      .option("ontology", {
        description: "run BFO 2020 / IOF Core OWL 2 + SWRL + SHACL cross-language semantic audit",
        type: "boolean",
        default: false,
      })
      .option("shacl", {
        description: "closed-world SHACL completeness profile for --ontology",
        type: "string",
        choices: ["off", "advisory", "strict"],
        default: "advisory",
      })
      .option("cache-dir", {
        description: "directory to persist and restore warm-start ontology snapshots (.msos) for --ontology",
        type: "string",
      })
      .option("bfo-conformance", {
        description: "execute the 12-case BFO 2020 (ISO/IEC 21838-2) & IOF Core formal conformance suite",
        type: "boolean",
        default: false,
      }) as unknown as Argv<VerifyArgs>;
  },

  handler: async (args) => {
    const profiler = new Profiler();
    await initBltWasm();

    if (args.bfoConformance || args["bfo-conformance"]) {
      const suite = runBfoIofConformanceSuite();
      if (args.format === "json") {
        console.log(JSON.stringify(suite, null, 2));
      } else {
        console.log(`[bfo-conformance] Passed ${suite.passed}/${suite.total} (${(suite.passRate * 100).toFixed(1)}%)`);
        for (const r of suite.results) {
          console.log(`  [${r.passed ? "PASS" : "FAIL"}] ${r.id} (${r.standardRef}): ${r.description}`);
        }
      }
      if (suite.failed > 0) process.exitCode = 1;
      return;
    }

    // Normalize positional target vs paths
    let target = args.target;
    let paths = args.paths ? [...args.paths] : [];
    if (
      target &&
      (target.endsWith(".sysml") ||
        target.endsWith(".mo") ||
        target.endsWith(".scad") ||
        target.endsWith(".inp") ||
        target.endsWith(".cfd") ||
        target.endsWith(".urdf") ||
        target.endsWith(".step") ||
        target.endsWith(".stp") ||
        /\.(c|f90|f95|f03|f08|f77|f|for|v|sv|st|vhd|vhdl|lus|dbc|s|asm|a429|arinc429|c37118|gcode|nc|mdl)$/i.test(
          target,
        ) ||
        target.includes("/") ||
        target.includes("\\"))
    ) {
      paths.unshift(target);
      target = undefined;
    }

    if (args.compileCommands) {
      const ccPath = path.resolve(process.cwd(), args.compileCommands);
      if (!fs.existsSync(ccPath)) {
        throw new CliError(`Error: compile_commands.json not found: ${ccPath}`, {
          exitCode: 1,
          code: "FILE_NOT_FOUND",
          details: { path: ccPath },
        });
      }
      const { parseCompileCommands, resolveCompileCommandsTargets } = await import("@modelscript/c");
      const entries = parseCompileCommands(fs.readFileSync(ccPath, "utf-8"));
      const targets = resolveCompileCommandsTargets(entries);
      for (const t of targets) {
        if (!paths.includes(t.uri)) {
          paths.push(t.uri);
        }
      }
    }

    // Standalone BFO/IOF + SWRL + SHACL cross-language ontology audit (--ontology)
    if (args.ontology) {
      const auditSources: {
        langId: string;
        uri: string;
        sourceText: string;
        symbolIndex: OntologySymbolIndex;
      }[] = [];
      const { inferPolyglotWorkspaceLanguage } = await import("@modelscript/lsp");
      let moParser: Awaited<ReturnType<typeof createWasmParser>>["parser"] | undefined;
      let sysmlParser: Awaited<ReturnType<typeof createWasmParser>>["parser"] | undefined;

      const ONTOLOGY_EXT_LANG: Record<string, string> = {
        ".mo": "modelica",
        ".sysml": "sysml2",
        ".sysml2": "sysml2",
        ".kerml": "sysml2",
        ".cir": "spice",
        ".sp": "spice",
        ".spice": "spice",
        ".urdf": "urdf",
        ".step": "step",
        ".stp": "step",
        ".sbml": "sbml",
        ".pscx": "pscad",
        ".ifc": "ifc",
      };

      const expandedFiles: string[] = [];
      const collectAuditFiles = (targetPath: string) => {
        if (!fs.existsSync(targetPath)) return;
        const st = fs.statSync(targetPath);
        if (st.isDirectory()) {
          for (const entry of fs.readdirSync(targetPath)) {
            if (entry === "node_modules" || entry.startsWith(".")) continue;
            collectAuditFiles(path.join(targetPath, entry));
          }
        } else if (st.isFile()) {
          expandedFiles.push(targetPath);
        }
      };

      for (const p of paths) {
        const resolved = path.resolve(process.cwd(), p);
        if (!fs.existsSync(resolved)) {
          throw new CliError(`Error: File not found: ${resolved}`, {
            exitCode: 1,
            code: "FILE_NOT_FOUND",
            details: { path: resolved },
          });
        }
        collectAuditFiles(resolved);
      }

      for (const resolved of expandedFiles) {
        const ext = path.extname(resolved).toLowerCase();
        const langId = ONTOLOGY_EXT_LANG[ext] ?? inferPolyglotWorkspaceLanguage(resolved);
        if (!langId) continue;

        const source = fs.readFileSync(resolved, "utf-8");
        if (langId === "modelica") {
          if (!moParser) moParser = (await getModelicaParser()).parser;
          const ws = createModelicaWorkspaceIndex();
          const tree = moParser.parse(source);
          if (tree) {
            ws.register(
              resolved,
              () => tree.rootNode as unknown as ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>,
            );
            await ws.getIndexAsync();
            auditSources.push({
              langId,
              uri: resolved,
              sourceText: source,
              symbolIndex: ws.getFileIndex(resolved) as unknown as OntologySymbolIndex,
            });
          }
        } else if (langId === "sysml2") {
          if (!sysmlParser) {
            const sysmlWasm = require.resolve("@modelscript/sysml2/parser.tables.bin");
            sysmlParser = (await createWasmParser(sysmlWasm)).parser;
          }
          const ws = createSysML2WorkspaceIndex();
          const tree = sysmlParser.parse(source);
          if (tree) {
            ws.register(
              resolved,
              () => tree.rootNode as unknown as ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>,
            );
            await ws.getIndexAsync();
            auditSources.push({
              langId,
              uri: resolved,
              sourceText: source,
              symbolIndex: ws.getFileIndex(resolved) as unknown as OntologySymbolIndex,
            });
          }
        } else {
          auditSources.push({
            langId,
            uri: resolved,
            sourceText: source,
            symbolIndex: extractLightweightSymbolIndexFromSource(source, langId, resolved),
          });
        }
      }

      const cacheDirArg = args.cacheDir ?? args["cache-dir"];
      const shaclProfile = args.shacl ?? "advisory";
      let report: PolyglotOntologyAuditReport;
      let cacheStatus: "hit" | "miss" | undefined;
      let snapshotPath: string | undefined;

      if (cacheDirArg) {
        const resolvedCacheDir = path.resolve(process.cwd(), cacheDirArg);
        snapshotPath = path.join(resolvedCacheDir, "ontology.msos");

        const sortedSources = [...auditSources].sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));
        const hasher = crypto.createHash("sha256");
        for (const src of sortedSources) {
          hasher.update(src.uri);
          hasher.update("\0");
          hasher.update(src.sourceText);
          hasher.update("\n");
        }
        const workspaceHash = hasher.digest("hex");

        let restoredReport: PolyglotOntologyAuditReport | undefined;
        if (fs.existsSync(snapshotPath)) {
          try {
            const raw = fs.readFileSync(snapshotPath);
            const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
            const reasoner = new TableauReasoner();
            const restored = restoreFromWarmStartSnapshot(reasoner, bytes);
            if (restored.restored && restored.workspaceHash === workspaceHash) {
              const consistency = reasoner.checkConsistency();
              const shaclViolations =
                shaclProfile === "off" ? [] : reasoner.validateShacl(getDefaultEngineeringShaclShapes(shaclProfile));
              const baseAxiomCount = getBfoIofCoreAxioms().length + getDefaultEngineeringSwrlRules().length;
              restoredReport = {
                isConsistent: consistency.isConsistent,
                explanation: consistency.explanation,
                minimalConflictCore: consistency.minimalConflictCore ?? [],
                shaclViolations,
                axiomCount: restored.axiomCount,
                projectedAxiomCount: Math.max(0, restored.axiomCount - baseAxiomCount),
              };
              cacheStatus = "hit";
            }
          } catch {
            // Corrupt or incompatible snapshot; rebuild on cache miss
          }
        }

        if (restoredReport) {
          report = restoredReport;
        } else {
          cacheStatus = "miss";
          registerBuiltInSemanticAdapters();
          const baseAxioms: OWL2Axiom[] = [...getBfoIofCoreAxioms(), ...getDefaultEngineeringSwrlRules()];
          const enrichedSources: typeof auditSources = [];
          const projectedAxioms: OWL2Axiom[] = [];
          for (const src of auditSources) {
            const idx = enrichSymbolIndexFromSource(src.symbolIndex, src.sourceText, src.langId);
            enrichedSources.push({ ...src, symbolIndex: idx });
            if (idx.symbols.size === 0) continue;
            projectedAxioms.push(
              ...SemanticAxiomProjector.projectSymbolIndex(idx, {
                sourceLang: src.langId,
                sourceUri: src.uri,
                basePrefix: `${src.langId}:`,
              }),
            );
          }
          const threads = discoverCrossLanguageThreads(enrichedSources);
          if (threads.length > 0) {
            projectedAxioms.push(...projectHypergraphThreadsToAxioms(threads));
          }
          const allAxioms = [...baseAxioms, ...projectedAxioms];
          const reasoner = new TableauReasoner();
          reasoner.loadOntology(allAxioms);
          reasoner.classify();

          const consistency = reasoner.checkConsistency();
          const shaclViolations =
            shaclProfile === "off" ? [] : reasoner.validateShacl(getDefaultEngineeringShaclShapes(shaclProfile));

          const snapshotBytes = createWarmStartSnapshot(reasoner, allAxioms, workspaceHash);
          fs.mkdirSync(resolvedCacheDir, { recursive: true });
          fs.writeFileSync(snapshotPath, snapshotBytes);

          report = {
            isConsistent: consistency.isConsistent,
            explanation: consistency.explanation,
            minimalConflictCore: consistency.minimalConflictCore ?? [],
            shaclViolations,
            axiomCount: allAxioms.length,
            projectedAxiomCount: projectedAxioms.length,
          };
        }
      } else {
        report = runPolyglotOntologyAudit({
          sources: auditSources,
          autoDiscoverThreads: true,
          shaclProfile,
        });
      }

      if (args.format === "json") {
        const output =
          cacheStatus && snapshotPath ? { ...report, cache: { status: cacheStatus, snapshotPath } } : report;
        console.log(JSON.stringify(output, null, 2));
      } else {
        if (cacheStatus && snapshotPath) {
          console.log(`[ontology] Cache ${cacheStatus}: ${snapshotPath}`);
        }
        console.log(
          `[ontology] Sources: ${auditSources.length} | Axioms: ${report.axiomCount} (${report.projectedAxiomCount} projected) | Consistent: ${report.isConsistent} | SHACL findings: ${report.shaclViolations.length}`,
        );
        if (!report.isConsistent && report.explanation) {
          console.error(`[ontology] Contradiction: ${report.explanation}`);
          if (report.minimalConflictCore.length > 0) {
            for (let i = 0; i < report.minimalConflictCore.length; i++) {
              console.error(`  (${i + 1}) ${JSON.stringify(report.minimalConflictCore[i])}`);
            }
          }
        }
        for (const v of report.shaclViolations) {
          console.log(`[shacl] ${v.focusNode}: ${v.message}`);
        }
      }
      if (!report.isConsistent) process.exitCode = 1;
      return;
    }

    // Mode A: Relational kernel equivalence (--equiv refFile targetFile [--eps 1e-4])
    if (args.equiv) {
      if (paths.length !== 2) {
        throw new CliError("Error: --equiv requires exactly 2 input files (reference and target).", {
          exitCode: 1,
          code: "INVALID_ARGUMENTS",
        });
      }
      const refPath = path.resolve(process.cwd(), paths[0] ?? "");
      const targetPath = path.resolve(process.cwd(), paths[1] ?? "");
      if (!fs.existsSync(refPath) || !fs.existsSync(targetPath)) {
        throw new CliError("Error: --equiv input file not found.", {
          exitCode: 1,
          code: "FILE_NOT_FOUND",
        });
      }
      const refSrc = fs.readFileSync(refPath, "utf-8");
      const targetSrc = fs.readFileSync(targetPath, "utf-8");
      const extractKernelByExt = async (filePath: string, source: string): Promise<string> => {
        const ext = path.extname(filePath).toLowerCase();
        if (ext === ".s" || ext === ".asm") {
          const { extractAsmKernelExpr } = await import("@modelscript/asm");
          return extractAsmKernelExpr(source).outputExpr;
        }
        if (ext === ".mdl") {
          const { extractSimulinkKernelSpec } = await import("@modelscript/simulink");
          return extractSimulinkKernelSpec(source).outputExpr;
        }
        return extractScalarKernelExpr(source);
      };
      const refExpr = await extractKernelByExt(refPath, refSrc);
      const targetExpr = await extractKernelByExt(targetPath, targetSrc);
      const bounds = extractKernelBoundsFromSources([refSrc, targetSrc], `${refExpr} ${targetExpr}`);
      const epsilon = args.eps ?? 1e-4;

      const { verifyKernelEquivalence } = await import("@modelscript/formal");
      const equivRes = verifyKernelEquivalence(refExpr, targetExpr, bounds, epsilon);

      const payload = {
        mode: "equiv",
        reference: paths[0],
        target: paths[1],
        refExpr,
        targetExpr,
        bounds,
        ...equivRes,
      };
      if (args.format === "json") {
        const jsonOut = JSON.stringify(payload, null, 2);
        console.log(jsonOut);
        if (args.report) fs.writeFileSync(path.resolve(process.cwd(), args.report), jsonOut, "utf-8");
      } else {
        console.log(`\n=== ModelScript Relational Equivalence (${equivRes.status}) ===`);
        console.log(`Reference: ${refExpr}`);
        console.log(`Target:    ${targetExpr}`);
        console.log(`Summary:   ${equivRes.summary}`);
        if (args.report) {
          fs.writeFileSync(path.resolve(process.cwd(), args.report), JSON.stringify(payload, null, 2), "utf-8");
        }
      }
      if (!equivRes.verified) process.exitCode = 1;
      return;
    }

    // Mode B: Closed-loop controller + plant verification (--closed-loop plant.mo|plant.mdl controller.c)
    if (args.closedLoop) {
      if (paths.length < 2) {
        throw new CliError("Error: --closed-loop requires a Modelica/Simulink plant (.mo/.mdl) and a controller.", {
          exitCode: 1,
          code: "INVALID_ARGUMENTS",
        });
      }
      const resolvedFiles = paths.map((p) => {
        const abs = path.resolve(process.cwd(), p);
        if (!fs.existsSync(abs)) {
          throw new CliError(`File not found: ${abs}`, {
            exitCode: 1,
            code: "FILE_NOT_FOUND",
            details: { path: abs },
          });
        }
        return { rel: p, abs, ext: path.extname(abs).toLowerCase(), source: fs.readFileSync(abs, "utf-8") };
      });
      const plantFile = resolvedFiles.find((f) => f.ext === ".mo" || f.ext === ".mdl");
      const ctrlFile = resolvedFiles.find((f) => f !== plantFile);
      if (!plantFile || !ctrlFile) {
        throw new CliError(
          "Error: --closed-loop requires one .mo/.mdl plant file and one controller (.c/.f90/.lus/.st) file.",
          {
            exitCode: 1,
            code: "INVALID_ARGUMENTS",
          },
        );
      }

      let closedLoopInput: import("@modelscript/formal").ClosedLoopVerificationInput;
      if (plantFile.ext === ".mdl") {
        const { extractSimulinkClosedLoopPlant } = await import("@modelscript/simulink");
        const simPlant = extractSimulinkClosedLoopPlant(plantFile.source);
        closedLoopInput = buildClosedLoopFromPlantSpec(simPlant, ctrlFile.source);
      } else {
        closedLoopInput = buildClosedLoopInputFromFiles(plantFile.source, ctrlFile.source);
      }
      const { verifyClosedLoopControllerPlant } = await import("@modelscript/formal");
      const clRes = verifyClosedLoopControllerPlant(closedLoopInput);

      const payload = {
        mode: "closed-loop",
        plant: plantFile.rel,
        controller: ctrlFile.rel,
        ...clRes,
      };
      if (args.proofManifest) {
        fs.writeFileSync(
          path.resolve(process.cwd(), args.proofManifest),
          JSON.stringify(clRes.manifest, null, 2),
          "utf-8",
        );
      }
      if (args.format === "json") {
        const jsonOut = JSON.stringify(payload, null, 2);
        console.log(jsonOut);
        if (args.report) fs.writeFileSync(path.resolve(process.cwd(), args.report), jsonOut, "utf-8");
      } else {
        console.log(`\n=== ModelScript Closed-Loop Safety (${clRes.status}) ===`);
        console.log(`Plant: ${plantFile.rel} | Controller: ${ctrlFile.rel}`);
        console.log(`Digest: ${clRes.digest}`);
        console.log(`Summary: ${clRes.summary}`);
        if (args.report) {
          fs.writeFileSync(path.resolve(process.cwd(), args.report), JSON.stringify(payload, null, 2), "utf-8");
        }
      }
      if (!clRes.verified) process.exitCode = 1;
      return;
    }

    // Standalone formal verification for C, Fortran, Verilog, VHDL, ST, Lustre, CAN-DBC, ASM, ARINC429, C37.118, G-Code, and Simulink files
    const STANDALONE_FORMAL_RE =
      /\.(c|f90|f95|f03|f08|f77|f|for|v|sv|st|vhd|vhdl|lus|dbc|s|asm|a429|arinc429|c37118|gcode|nc|mdl)$/i;
    if (!args.coordinator && paths.length > 0 && paths.every((p) => STANDALONE_FORMAL_RE.test(p))) {
      type CliFormalLang =
        | "c"
        | "fortran"
        | "modelica"
        | "verilog"
        | "vhdl"
        | "plcopen"
        | "sysml2"
        | "lustre"
        | "can-dbc"
        | "asm"
        | "arinc429"
        | "c37118"
        | "gcode"
        | "simulink";
      interface StandaloneFormalDiag {
        file: string;
        language: CliFormalLang;
        code: string;
        severity: "error" | "warning";
        line: number;
        message: string;
      }

      const fileResults: Array<{
        file: string;
        language: CliFormalLang;
        verified: boolean;
        diagnostics: StandaloneFormalDiag[];
        misraReport?: unknown;
      }> = [];

      const { inferPolyglotWorkspaceLanguage, verifyPolyglotWorkspace } = await import("@modelscript/lsp");
      const workspaceInputs: Array<{
        uri: string;
        source: string;
        file: string;
        language: CliFormalLang;
      }> = [];

      for (const p of paths) {
        const resolved = path.resolve(process.cwd(), p);
        if (!fs.existsSync(resolved)) {
          throw new CliError(`Error: File not found: ${resolved}`, {
            exitCode: 1,
            code: "FILE_NOT_FOUND",
            details: { path: resolved },
          });
        }
        const source = fs.readFileSync(resolved, "utf-8");
        const language = inferPolyglotWorkspaceLanguage(resolved);
        if (language) {
          workspaceInputs.push({ uri: resolved, source, file: p, language });
        }
      }

      const parsedLevel =
        args.level === 0 || args.level === 1 || args.level === 2 || args.level === 3 ? args.level : undefined;
      const wsRes = verifyPolyglotWorkspace(
        workspaceInputs.map((w) => ({ uri: w.uri, source: w.source, language: w.language })),
        {
          ...(parsedLevel !== undefined ? { level: parsedLevel } : {}),
          ...(args.cegar ? { cegar: true } : {}),
          ...(args.acsl ? { acsl: true } : {}),
          ...(args.proofManifest ? { generateProofManifest: true } : {}),
        },
      );

      let misraMod: typeof import("@modelscript/c") | undefined;
      if (args.misra) {
        misraMod = await import("@modelscript/c");
      }

      for (const w of workspaceInputs) {
        const rawDiags = wsRes.diagnosticsByFile.get(w.uri) ?? [];
        const diags: StandaloneFormalDiag[] = rawDiags.map((d) => ({
          file: w.file,
          language: d.language,
          code: d.code,
          severity: d.severity,
          line: d.line,
          message: d.message,
        }));

        if (args.misra && misraMod && w.language === "c") {
          const semRep = misraMod.verifyMisraSemanticRules(w.source);
          for (const sd of semRep.diagnostics) {
            diags.push({
              file: w.file,
              language: "c",
              code: sd.code,
              severity: sd.severity === "error" ? "error" : "warning",
              line: sd.line,
              message: sd.message,
            });
          }
          const ppDiags = misraMod.verifyMisraPreprocessor(w.source);
          for (const pd of ppDiags) {
            diags.push({
              file: w.file,
              language: "c",
              code: pd.code,
              severity: pd.severity,
              line: pd.line,
              message: pd.message,
            });
          }
          const concRep = misraMod.verifyEmbeddedConcurrency(w.source);
          for (const cd of concRep.diagnostics) {
            diags.push({
              file: w.file,
              language: "c",
              code: cd.code,
              severity: cd.severity === "error" ? "error" : "warning",
              line: cd.line,
              message: cd.message,
            });
          }

          const complianceReport = misraMod.buildMisraComplianceReport(w.source, diags, { fileUri: w.file });
          const activeDiags: StandaloneFormalDiag[] = complianceReport.activeFindings.map((f) => ({
            file: w.file,
            language: "c",
            code: f.code,
            severity: f.severity === "error" ? "error" : "warning",
            line: f.line,
            message: f.message,
          }));
          fileResults.push({
            file: w.file,
            language: w.language,
            verified: complianceReport.isCompliant,
            diagnostics: activeDiags,
            misraReport: args.format === "sarif" ? misraMod.toMisraSarif(complianceReport, w.file) : complianceReport,
          });
          continue;
        }

        fileResults.push({ file: w.file, language: w.language, verified: diags.length === 0, diagnostics: diags });
      }

      const overallVerified = fileResults.every((r) => r.verified);
      const totalDiagnostics = fileResults.reduce((acc, r) => acc + r.diagnostics.length, 0);
      const payload = {
        verified: overallVerified,
        level: wsRes.level,
        totalDiagnostics,
        files: fileResults,
        ...(wsRes.cegarReport !== undefined ? { cegarReport: wsRes.cegarReport } : {}),
        ...(wsRes.acslResults !== undefined ? { acslResults: wsRes.acslResults } : {}),
        ...(wsRes.proofManifest !== undefined ? { proofManifest: wsRes.proofManifest } : {}),
      };

      if (args.proofManifest && wsRes.proofManifest) {
        fs.writeFileSync(
          path.resolve(process.cwd(), args.proofManifest),
          JSON.stringify(wsRes.proofManifest, null, 2),
          "utf-8",
        );
      }

      if (args.format === "json" || args.format === "sarif") {
        const sarifReports = fileResults.map((r) => r.misraReport).filter((r) => r !== undefined);
        const outObj = args.format === "sarif" && sarifReports.length === 1 ? sarifReports[0] : payload;
        const jsonOut = JSON.stringify(outObj, null, 2);
        console.log(jsonOut);
        if (args.report) {
          fs.writeFileSync(path.resolve(process.cwd(), args.report), jsonOut, "utf-8");
        }
      } else {
        console.log(`\n=== ModelScript Formal Verification ===`);
        for (const fr of fileResults) {
          const status = fr.verified ? "VERIFIED" : "VIOLATIONS";
          console.log(`[${status}] ${fr.file} (${fr.language}, ${fr.diagnostics.length} diagnostic(s))`);
          for (const d of fr.diagnostics) {
            console.log(`  ${d.file}:${d.line} [${d.severity.toUpperCase()}] [${d.code}] ${d.message}`);
          }
        }
        if (args.report) {
          fs.writeFileSync(path.resolve(process.cwd(), args.report), JSON.stringify(payload, null, 2), "utf-8");
        }
      }

      if (!overallVerified) {
        process.exitCode = 1;
      }
      return;
    }

    const hasPolyglotCaeFiles = paths.some((p) => /\.(scad|inp|cfd|urdf|step|stp)$/i.test(p));
    const cliUniqueExts = new Set(paths.map((p) => path.extname(p).toLowerCase()).filter(Boolean));
    const hasPolyglotDirective = paths.some((p) => {
      try {
        const resolved = path.resolve(process.cwd(), p);
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          const txt = fs.readFileSync(resolved, "utf-8");
          return (
            txt.includes("@thread:") ||
            txt.includes("@port_map:") ||
            txt.includes("@mesh_source:") ||
            /annotation\s*\(\s*__modelscript\s*\([^)]*\bthread\b/.test(txt)
          );
        }
      } catch {
        // ignore
      }
      return false;
    });
    let pendingPolyglotThreadPayload: Parameters<typeof UnifiedVerifier.attachPolyglotDigitalThread>[1] | null = null;
    if (args.coordinator || hasPolyglotCaeFiles || cliUniqueExts.size >= 2 || hasPolyglotDirective) {
      const [
        { createPolyglotCoordinator, COORDINATOR_SCENARIOS },
        { OpenFoamDialect, evaluateCfdExpression },
        { InpDialect },
        { evaluateScad },
        { scanStepEntities },
        { parseUrdf },
        { computeMeshVolumeAndArea, ToleranceStackVerifier, SolidKind },
        { LbmVoxelizer, WebGPULbmRunner, FeaSolver, Tet4Mesher, MeshQualityAnalyzer },
      ] = await Promise.all([
        import("@modelscript/runtime"),
        import("@modelscript/cfd"),
        import("@modelscript/fea"),
        import("@modelscript/scad"),
        import("@modelscript/step"),
        import("@modelscript/urdf"),
        import("@modelscript/cad"),
        import("@modelscript/simulate"),
      ]);
      const { evaluatePolyglotDigitalThreadFromFiles } = createPolyglotCoordinator({
        OpenFoamDialect,
        evaluateCfdExpression,
        InpDialect,
        evaluateScad,
        scanStepEntities,
        parseUrdf,
        computeMeshVolumeAndArea,
        ToleranceStackVerifier,
        SolidKind,
        LbmVoxelizer,
        WebGPULbmRunner,
        FeaSolver,
        Tet4Mesher,
        MeshQualityAnalyzer,
      });

      const loadedFiles: { fileName: string; filePath?: string; content: string }[] = [];
      for (const p of paths) {
        const resolvedPath = path.resolve(process.cwd(), p);
        if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isDirectory()) {
          for (const entry of fs.readdirSync(resolvedPath)) {
            const childPath = path.join(resolvedPath, entry);
            if (fs.statSync(childPath).isFile()) {
              loadedFiles.push({
                fileName: entry,
                filePath: childPath,
                content: fs.readFileSync(childPath, "utf-8"),
              });
            }
          }
        } else if (fs.existsSync(resolvedPath)) {
          loadedFiles.push({
            fileName: path.basename(resolvedPath),
            filePath: resolvedPath,
            content: fs.readFileSync(resolvedPath, "utf-8"),
          });
        } else {
          // Resolve against built-in digital-thread scenario panes when bare filenames are passed
          const base = path.basename(p).toLowerCase();
          for (const scen of COORDINATOR_SCENARIOS) {
            const pane = scen.panes.find((pn) => pn.fileName.toLowerCase() === base);
            if (pane) {
              loadedFiles.push({
                fileName: pane.fileName,
                content: pane.defaultCode,
              });
              break;
            }
          }
        }
      }

      const explicitScenario = target && COORDINATOR_SCENARIOS.some((s) => s.id === target) ? target : undefined;
      let res = evaluatePolyglotDigitalThreadFromFiles(
        loadedFiles.map((f) => ({ fileName: f.fileName, content: f.content })),
        explicitScenario,
      );

      const suggestedEditsVal = (res as unknown as { suggestedEdits?: unknown }).suggestedEdits;
      const initialEdits: Array<{
        fileIndex: number;
        fileName: string;
        line: number;
        startOffset?: number;
        endOffset?: number;
        newText: string;
        description: string;
      }> = Array.isArray(suggestedEditsVal)
        ? (suggestedEditsVal as Array<{
            fileIndex: number;
            fileName: string;
            line: number;
            startOffset?: number;
            endOffset?: number;
            newText: string;
            description: string;
          }>)
        : [];

      if ((args.fix || args.sync) && initialEdits.length > 0) {
        const editsByIdx = new Map<number, typeof initialEdits>();
        for (const se of initialEdits) {
          const arr = editsByIdx.get(se.fileIndex) ?? [];
          arr.push(se);
          editsByIdx.set(se.fileIndex, arr);
        }
        let appliedCount = 0;
        for (const [idx, edits] of editsByIdx.entries()) {
          const lf = loadedFiles[idx];
          if (!lf?.filePath) continue;
          let txt = lf.content;
          const offsetEdits = edits
            .filter((e) => e.startOffset !== undefined && e.endOffset !== undefined)
            .sort((a, b) => b.startOffset! - a.startOffset!);
          for (const oe of offsetEdits) {
            txt = txt.slice(0, oe.startOffset!) + oe.newText + txt.slice(oe.endOffset!);
            appliedCount++;
          }
          if (txt !== lf.content) {
            fs.writeFileSync(lf.filePath, txt, "utf-8");
            lf.content = txt;
          }
        }
        if (appliedCount > 0) {
          res = evaluatePolyglotDigitalThreadFromFiles(
            loadedFiles.map((f) => ({ fileName: f.fileName, content: f.content })),
            explicitScenario,
          );
        }
      }

      const portBindings = "parsedMetadata" in res ? res.parsedMetadata.portBindings : res.portBindings;
      const directiveLinks = "parsedMetadata" in res ? res.parsedMetadata.directiveLinks : res.directiveLinks;
      const evaluatedEquations =
        "evaluatedEquations" in res
          ? res.evaluatedEquations
          : "parsedMetadata" in res
            ? res.parsedMetadata.evaluatedEquations
            : [];
      const suggestedEdits = "suggestedEdits" in res ? res.suggestedEdits : [];
      const domains =
        "domains" in res ? res.domains : Array.from(new Set(res.hypergraphNodes.map((n) => n.domainName)));
      const fileCount = "fileCount" in res ? res.fileCount : loadedFiles.length;
      const artifacts = "artifacts" in res ? res.artifacts : undefined;

      const hasSingleModelSources = paths.some((p) => /\.(mo|sysml)$/i.test(p));
      if (!args.coordinator && hasSingleModelSources) {
        pendingPolyglotThreadPayload = {
          mode: ("mode" in res ? res.mode : "scenario") as "generic" | "scenario",
          scenarioId: res.scenarioId,
          scenarioTitle: res.scenarioTitle,
          status: res.status,
          isSat: res.isSat,
          elapsedMs: res.elapsedMs,
          fileCount,
          domains,
          summaryText: res.summaryText,
          artifacts,
          hypergraphNodes: res.hypergraphNodes,
          variableLinks: res.variableLinks,
          portBindings,
          conflicts: res.conflicts,
        };
      } else {
        if (args.format === "json") {
          console.log(
            JSON.stringify(
              {
                mode: "mode" in res ? res.mode : "scenario",
                scenarioId: res.scenarioId,
                scenarioTitle: res.scenarioTitle,
                status: res.status,
                isSat: res.isSat,
                elapsedMs: res.elapsedMs,
                iterations: res.iterations,
                fileCount,
                domains,
                summaryText: res.summaryText,
                artifacts,
                hypergraphNodes: res.hypergraphNodes,
                variableLinks: res.variableLinks,
                portBindings,
                directiveLinks,
                evaluatedEquations,
                suggestedEdits,
                sharedEqualities: res.sharedEqualities,
                conflicts: res.conflicts,
              },
              null,
              2,
            ),
          );
        } else if (
          args.format === "sarif" ||
          args.format === "junit" ||
          args.format === "html" ||
          args.format === "ctrf" ||
          args.format === "dhf"
        ) {
          const baseReport: Parameters<typeof UnifiedVerifier.attachPolyglotDigitalThread>[0] = {
            timestamp: new Date().toISOString(),
            target: paths.join(", "),
            summary: {
              totalStages: 0,
              passedStages: 0,
              failedStages: 0,
              certifiedStages: 0,
              skippedStages: 0,
              totalViolations: 0,
              durationMs: res.elapsedMs,
              overallPassed: res.isSat,
            },
            stages: {},
          };
          UnifiedVerifier.attachPolyglotDigitalThread(baseReport, {
            mode: ("mode" in res ? res.mode : "scenario") as "generic" | "scenario",
            scenarioId: res.scenarioId,
            scenarioTitle: res.scenarioTitle,
            status: res.status,
            isSat: res.isSat,
            elapsedMs: res.elapsedMs,
            fileCount,
            domains,
            summaryText: res.summaryText,
            artifacts,
            hypergraphNodes: res.hypergraphNodes,
            variableLinks: res.variableLinks,
            portBindings,
            conflicts: res.conflicts,
          });
          if (args.format === "sarif") console.log(UnifiedVerifier.formatSarif(baseReport));
          else if (args.format === "junit") console.log(UnifiedVerifier.formatJUnit(baseReport));
          else if (args.format === "html") console.log(UnifiedVerifier.formatHtml(baseReport));
          else if (args.format === "ctrf") console.log(UnifiedVerifier.formatCtrf(baseReport));
          else console.log(UnifiedVerifier.formatDhf(baseReport));
        } else {
          console.log(`\n=== ModelScript Polyglot SemanticTheoryCoordinator ===`);
          console.log(`Scenario : ${res.scenarioTitle} (${res.scenarioId})`);
          console.log(`Verdict  : [${res.status}] ${res.summaryText}`);
          console.log(
            `Hypergraph: ${res.hypergraphNodes.map((n) => `${n.fileName} (${n.oracleName}: ${n.status})`).join(" | ")}`,
          );
          if (portBindings.length > 0) {
            console.log(`\n--- CAD <-> CAE Boundary Port Bindings (${portBindings.length}) ---`);
            for (const pb of portBindings) {
              console.log(
                `  [${pb.isBound ? "BOUND" : "UNBOUND"}] tag_port("${pb.portName}", "${pb.cadPortType}") in ${pb.cadFileName}:${pb.cadLine} <-> ${pb.caePatchSpec} in ${pb.caeFileName}:${pb.caeLine}`,
              );
            }
          }
          if (evaluatedEquations.length > 0) {
            console.log(`\n--- Symbolically Evaluated Domain Equations (${evaluatedEquations.length}) ---`);
            for (const eq of evaluatedEquations) {
              console.log(
                `  [${eq.language}] ${eq.fileName}: ${eq.lhs} = ${eq.rhsExpression} => ${eq.evaluatedValue} ${eq.unit}`,
              );
            }
          }
          console.log(`\n--- Cross-Domain FQN Variable Links (${res.variableLinks.length}) ---`);
          for (const vl of res.variableLinks) {
            console.log(
              `  [${vl.status}] ${vl.canonicalFqn} = ${vl.valueFormatted} (bound: ${vl.boundsFormatted}) via ${vl.oracleName} — ${vl.marginText}`,
            );
          }
          if (res.conflicts.length > 0) {
            console.log(`\n--- Formal Conflict Clauses (${res.conflicts.length}) ---`);
            for (const c of res.conflicts) {
              console.log(`  [${c.theoryName}] ${c.explanation}`);
              console.log(`    Culprit FQNs: ${c.culpritEntities.join(", ")}`);
            }
          }
          console.log("");
        }

        if (!res.isSat) {
          process.exitCode = 1;
        }
        return;
      }
    }

    // Load Modelica Parser
    await ensureModelicaParser();
    const context = Context.createBatch(new NodeFileSystem());
    const modelicaParser = context.getParser(".mo");

    const wasmPath = require.resolve("@modelscript/sysml2/parser.tables.bin");
    const sysmlResult = await createWasmParser(wasmPath);
    const sysmlParser = sysmlResult.parser;

    const mIdx = createModelicaWorkspaceIndex();
    const sysmlIndex = createSysML2WorkspaceIndex();

    // Build mapping from absolute resolved paths to user-provided paths
    const pathMap = new Map<string, string>();
    for (const p of paths) {
      pathMap.set(path.resolve(p), p);
    }

    profiler.start("parsing");

    let combinedSysmlText = "";
    let firstFileUri = paths[0] ? `file://${path.resolve(paths[0])}` : "workspace";

    for (const p of paths) {
      const absPath = path.resolve(p);
      const fileUri = "file://" + absPath;
      if (p.endsWith(".mo")) {
        await context.addLibrary(p);
        const text = fs.readFileSync(p, "utf-8");
        combinedSysmlText += "\n" + text;
        mIdx.register(
          fileUri,
          () =>
            modelicaParser.parse(text)?.rootNode as unknown as ReturnType<
              NonNullable<Parameters<typeof mIdx.register>[1]>
            >,
        );
      } else if (p.endsWith(".sysml")) {
        const text = fs.readFileSync(p, "utf-8");
        combinedSysmlText += "\n" + text;
        const tree = sysmlParser.parse(text);
        if (tree) {
          sysmlIndex.register(
            fileUri,
            () => tree.rootNode as unknown as ReturnType<NonNullable<Parameters<typeof sysmlIndex.register>[1]>>,
          );
        }
      } else {
        await context.addLibrary(p);
      }
    }
    profiler.end("parsing");

    const u = new UnifiedWorkspace();
    u.registerWorkspace("modelica", mIdx, modelicaLangFallback);
    u.registerWorkspace(
      "sysml2",
      sysmlIndex,
      sysml2LangFallback as unknown as Parameters<typeof u.registerWorkspace>[2],
    );

    if (sysmlIndex) await sysmlIndex.getIndexAsync();
    const unifiedDb = await u.getIndexAsync();

    const { createModelicaQueryEngine } = await import("@modelscript/modelica/factory");
    const sysmlFactory = await import("@modelscript/sysml2/factory");

    u.registerParser(".mo", modelicaParser as unknown as Parameters<typeof u.registerParser>[1]);
    u.registerParser(".sysml", sysmlParser as unknown as Parameters<typeof u.registerParser>[1]);

    const ensureDocument = (resId: string) => {
      const p = pathMap.get(resId) || resId.replace("file://", "");
      if (!u.getDocumentText(resId) && !u.getDocumentText(p)) {
        try {
          const text = fs.readFileSync(p, "utf-8");
          u.setDocument(resId, text);
          u.setDocument(p, text);
        } catch {
          // ignore
        }
      }
    };

    // Create query engine
    const engine = createModelicaQueryEngine(
      unifiedDb,
      {
        getText: (
          startOffset: number,
          endOffset: number,
          entry?: Parameters<NonNullable<typeof u.cstTextProvider>>[2],
        ) => {
          if (!entry?.resourceId) return null;
          ensureDocument(entry.resourceId);
          return u.cstTextProvider ? u.cstTextProvider(startOffset, endOffset, entry) : null;
        },
        getNode: (
          _startOffset: number,
          _endOffset: number,
          entry?: { id: number; resourceId?: string | undefined },
        ) => {
          if (!entry?.resourceId) return null;
          ensureDocument(entry.resourceId);
          return u.cstNodeProvider ? u.cstNodeProvider(entry.id) : null;
        },
      },
      undefined,
      undefined,
      sysmlFactory.queryHooks as unknown as Parameters<typeof createModelicaQueryEngine>[4],
    );
    const db = engine.toQueryDB();
    context.setQueryEngine(engine);

    // Optional Trajectory Simulation
    let simResult: Parameters<typeof UnifiedVerifier.verify>[0]["simulationResult"] = undefined;
    let verifyEntry: { ruleName: string; id: number } | undefined = undefined;
    let arena: ReturnType<typeof context.flattenArena> | null = null;

    if (args.simulation !== false || args.b2b || args.flowpipe || args.all) {
      // Find candidate verification case if a target name or any verify entry exists
      const entries = target ? db.byName(target) : db.allEntries();
      if (entries && entries.length > 0) {
        verifyEntry = entries.find(
          (e: { ruleName: string; id: number }) =>
            e.ruleName === "VerifyRequirementUsage" ||
            e.ruleName.includes("Verify") ||
            e.ruleName.includes("Verification"),
        );
      }

      if (verifyEntry) {
        const topo = db.query("extractTopology", verifyEntry.id) as
          | {
              rootIds?: number[] | undefined;
              nodes: Map<number, { targetClassId?: number | undefined }>;
            }
          | null
          | undefined;
        if (topo && topo.rootIds && topo.rootIds.length > 0) {
          const firstRootId = topo.rootIds[0];
          const rootNode = firstRootId !== undefined ? topo.nodes.get(firstRootId) : undefined;
          if (rootNode?.targetClassId) {
            const targetEntry = db.symbol(rootNode.targetClassId);
            profiler.start("flattening");
            arena = context.flattenArena(targetEntry?.name || "", undefined, undefined, {
              backend: args.flattener,
            });
            profiler.end("flattening");
          }
        }
      }

      // If no verify case found, attempt direct model flattening for B2B or simulation
      const firstPath = paths[0];
      if (!arena && (target || firstPath)) {
        const modelCandidate = target || (firstPath ? path.basename(firstPath, ".mo") : "");
        try {
          profiler.start("flattening");
          arena = context.flattenArena(modelCandidate, undefined, undefined, {
            backend: args.flattener,
          });
          profiler.end("flattening");
        } catch {
          // ignore
        }
      }

      if (arena) {
        const exp = arena.experiment;
        const startTime = exp.startTime ?? 0;
        const stopTime = exp.stopTime ?? 10;
        const step = args.b2bDt ?? exp.interval ?? (stopTime - startTime) / 1000;

        if (args.engine === "js") {
          profiler.start("numeric simulation");
          simResult = await simulateArenaAsync(arena, {
            startTime,
            stopTime,
            step,
          });
          profiler.end("numeric simulation");
        } else {
          profiler.start("wasm compilation");
          const simulator = new ArenaSimulator(arena);
          simulator.prepare();
          const arenaModelName = (arena as { modelName?: string | undefined }).modelName;
          const modelIdentifier = target || arenaModelName?.replace(/[^a-zA-Z0-9_]/g, "_") || "model";
          const stateVars = new Set<string>();
          for (const varIdx of simulator.stateVars) {
            stateVars.add(arena.getVarName(varIdx));
          }
          const fmuResult = generateFmu(arena, { modelIdentifier, generationTool: "ModelScript CLI" }, stateVars);
          const wasmSource = generateFmuWasmSource(arena, fmuResult, { modelIdentifier });
          const compileResult = await compileToWasm(wasmSource.wasmC, modelIdentifier, wasmSource.exportedFunctions);

          if (compileResult.success && compileResult.wasm && compileResult.jsGlue) {
            const scalarVars = fmuResult.scalarVariables.map((sv) => ({
              name: sv.name,
              valueReference: sv.valueReference,
              causality: sv.causality,
            }));
            profiler.end("wasm compilation");
            profiler.start("numeric simulation");
            const wasmResult = await runWasmSimulation(compileResult.wasm, compileResult.jsGlue, scalarVars, {
              startTime,
              stopTime,
              stepSize: step,
            });
            if (!wasmResult.error) {
              const times = wasmResult.times;
              const names = wasmResult.variableNames;
              const y = times.map((_t: number, i: number) =>
                names.map((_n: string, j: number) => wasmResult.trajectories[j]?.[i] ?? 0),
              );
              simResult = { t: times, states: names, y };
            }
            profiler.end("numeric simulation");
          }
        }
      }
    }

    // Run Unified Verification
    profiler.start("verification");
    const verifOptions: UnifiedVerificationOptions = {
      target: target || path.basename(paths[0] || "workspace", path.extname(paths[0] || "")),
      all: args.all,
      decisions: args.decisions,
      contracts: args.contracts,
      stateMachines: args.stateMachines,
      flowpipes: args.flowpipe,
      flowpipeOrder: args.order,
      flowpipeDt: args.dt,
      flowpipeHorizon: args.horizon,
      flowpipeInitialSet: args.initialSet,
      barriers: args.barriers,
      trajectories: args.simulation,
      clearance: args.clearance,
      mcdc: args.mcdc,
      b2b: args.b2b,
      b2bTol: args.b2bTol,
      b2bCompiler: args.b2bCompiler,
      b2bDt: args.b2bDt,
      algorithms: args.algorithms,
      updateHypergraph: args.updateHypergraph,
    };

    const report: UnifiedVerificationReport = await UnifiedVerifier.verify(
      {
        uri: firstFileUri,
        sourceText: combinedSysmlText,
        queryDB: db,
        arena: arena,
        simulationResult: simResult,
        paths,
      },
      verifOptions,
    );
    if (pendingPolyglotThreadPayload) {
      UnifiedVerifier.attachPolyglotDigitalThread(report, pendingPolyglotThreadPayload);
    }
    if (args.falsify || args.all) {
      const sysmlPath = paths.find((p) => p.endsWith(".sysml"));
      const moPath = paths.find((p) => p.endsWith(".mo"));
      const cadPath = paths.find((p) => p.endsWith(".scad") || p.endsWith(".step") || p.endsWith(".stp"));
      if (sysmlPath) {
        try {
          const { runMultidomainFalsification } = await import("./falsify.js");
          const falsifyRes = await runMultidomainFalsification({
            sysml: sysmlPath,
            modelica: moPath,
            cad: cadPath,
            generations: 5,
            population: 8,
          });
          (report as unknown as Record<string, unknown>)["falsification"] = falsifyRes;
          if (falsifyRes.isFalsified) {
            report.summary.overallPassed = false;
          }
        } catch {
          // ignore if falsification inputs are incomplete
        }
      }
    }
    profiler.end("verification");

    // Output Formats
    let formattedOutput: string;
    const format = args.format || "terminal";

    switch (format) {
      case "json":
        formattedOutput = JSON.stringify(report, null, 2);
        console.log(formattedOutput);
        break;
      case "sarif":
        formattedOutput = UnifiedVerifier.formatSarif(report);
        console.log(formattedOutput);
        break;
      case "html":
        formattedOutput = UnifiedVerifier.formatHtml(report);
        if (!args.report) console.log(formattedOutput);
        break;
      case "ctrf":
        formattedOutput = JSON.stringify(UnifiedVerifier.formatCtrf(report), null, 2);
        console.log(formattedOutput);
        break;
      case "junit":
        formattedOutput = UnifiedVerifier.formatJUnit(report);
        console.log(formattedOutput);
        break;
      case "dhf":
        formattedOutput = UnifiedVerifier.formatDhf(report);
        console.log(formattedOutput);
        break;
      case "terminal":
      default:
        formattedOutput = UnifiedVerifier.formatTerminal(report);
        console.log(formattedOutput);
        break;
    }

    // Save report file if requested
    if (args.report) {
      try {
        fs.writeFileSync(args.report, formattedOutput);
        console.log(`Verification report written to: ${args.report}`);
      } catch (err) {
        console.error(`Failed to write report to ${args.report}:`, err);
      }
    }

    if (args.ranges || args.solve || args.z3 !== undefined) {
      const hasSysml = paths.some((p) => p.endsWith(".sysml") || p.endsWith(".kerml"));
      if (hasSysml) {
        const { createSysML2QueryEngine, verifyModelConstraints } = await import("@modelscript/sysml2");
        const unifiedSysml = sysmlIndex ? await sysmlIndex.getIndexAsync() : unifiedDb;
        const qe = createSysML2QueryEngine(unifiedSysml);
        const sysmlReport = await verifyModelConstraints(qe.toQueryDB(), {
          ranges: Boolean(args.ranges || args.solve || args.z3 !== undefined),
          solve: Boolean(args.solve || args.z3 !== undefined),
          backend: args.z3 !== undefined ? "z3" : "in-process",
          ...(typeof args.z3 === "string" && args.z3.trim().length > 0 ? { z3Path: args.z3.trim() } : {}),
        });
        console.log(
          `[SysML v2] ${sysmlReport.satisfiedCount} satisfied, ${sysmlReport.violatedCount} violated, ${sysmlReport.undecidedCount} undecided`,
        );
        if (sysmlReport.violatedCount > 0) {
          process.exitCode = 1;
        }
      }
    }

    // Handle formal spec exports if requested (--export smt2,nuxmv,ocra,mos)
    if (args.export) {
      const formats = args.export.split(",").map((s) => s.trim().toLowerCase());
      const outDir = path.resolve(args.exportDir || ".");
      if (!fs.existsSync(outDir)) {
        fs.mkdirSync(outDir, { recursive: true });
      }

      const { createSysML2QueryEngine, exportToNuXmv, exportToOcra, exportToSmtLib } =
        await import("@modelscript/sysml2");
      const unifiedSysml = sysmlIndex ? await sysmlIndex.getIndexAsync() : unifiedDb;
      const qe = createSysML2QueryEngine(unifiedSysml);
      const qdb = qe.toQueryDB();

      for (const fmt of formats) {
        if (fmt === "smt2") {
          const smtPath = path.join(outDir, `${target || "model"}.smt2`);
          const smtContent = exportToSmtLib(qdb);
          fs.writeFileSync(smtPath, smtContent);
          console.log(`Exported SMT2 spec to: ${smtPath}`);
        } else if (fmt === "nuxmv" || fmt === "smv") {
          const smvPath = path.join(outDir, `${target || "model"}.smv`);
          const smvContent = exportToNuXmv(qdb, { moduleName: target || "System" });
          fs.writeFileSync(smvPath, smvContent);
          console.log(`Exported NuXmv spec to: ${smvPath}`);
        } else if (fmt === "ocra") {
          const ocraPath = path.join(outDir, `${target || "model"}.oss`);
          const ocraContent = exportToOcra(qdb, { systemName: target || "System" });
          fs.writeFileSync(ocraPath, ocraContent);
          console.log(`Exported OCRA contract to: ${ocraPath}`);
        } else if (fmt === "mos") {
          const mosPath = path.join(outDir, `${target || "model"}.mos`);
          const simModel = target || "model";
          const firstMo = paths.find((p) => p.endsWith(".mo")) || "model.mo";
          fs.writeFileSync(mosPath, `// Modelica Simulation Script\nloadFile("${firstMo}");\nsimulate(${simModel});\n`);
          console.log(`Exported Modelica experiment to: ${mosPath}`);
        }
      }
    }

    if (args.publishTo) {
      const { execFileSync } = await import("node:child_process");
      const { publishVerificationToRemotes } = await import("./sync.js");
      let commitSha: string | undefined;
      try {
        commitSha = execFileSync("git", ["rev-parse", "HEAD"], {
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch {
        commitSha = undefined;
      }
      await publishVerificationToRemotes(process.cwd(), args.publishTo, [
        {
          runId: `verify-${Date.now()}`,
          title: `ModelScript Verify (${target || "workspace"})`,
          status: report.summary.overallPassed ? "Passed" : "Failed",
          commitSha,
          verifiesIds: [],
          metrics: {
            totalStages: report.summary.totalStages,
            passedStages: report.summary.passedStages,
            failedStages: report.summary.failedStages,
            totalViolations: report.summary.totalViolations,
          },
          timestamp: new Date().toISOString(),
          details: report.summary.overallPassed
            ? "All verification checks passed."
            : "One or more verification checks failed.",
        },
      ]);
    }

    if (!report.summary.overallPassed) {
      process.exitCode = 1;
    }

    if (args.timing) {
      profiler.report();
    }
  },
};

function extractScalarKernelExpr(source: string): string {
  const lines = source
    .split(/\r?\n/)
    .map((l) =>
      l
        .replace(/\/\/.*$/, "")
        .replace(/!.*$/, "")
        .replace(/--.*$/, "")
        .trim(),
    )
    .filter((l) => l.length > 0 && !l.startsWith("/*") && !l.startsWith("*") && !l.startsWith("(*"));

  // Check for C `return <expr>;`
  for (let i = lines.length - 1; i >= 0; i--) {
    const rm = /^return\s+([^;]+);?$/i.exec(lines[i] ?? "");
    if (rm?.[1]) return rm[1].trim();
  }

  // Check for Fortran function result `<fnName> = <expr>`, Lustre `out = <expr>;`, or ST `out := <expr>;`
  const fnMatch = /\b(?:function|model|block|node|program)\s+([A-Za-z_][A-Za-z0-9_]*)/i.exec(source);
  const fnName = fnMatch?.[1]?.toLowerCase();
  let lastAssignExpr: string | undefined;
  for (const line of lines) {
    if (
      /^(?:real|integer|double|float|int|input|output|parameter|implicit|end|subroutine|function|model|equation|node|returns|var|let|tel|program|assert)\b/i.test(
        line,
      )
    ) {
      continue;
    }
    const am = /^([A-Za-z_][A-Za-z0-9_]*)\s*:?=\s*([^;]+?)\s*;?$/.exec(line);
    if (am?.[1] && am[2]) {
      if (fnName && am[1].toLowerCase() === fnName) {
        return am[2].trim();
      }
      lastAssignExpr = am[2].trim();
    }
  }
  return lastAssignExpr ?? "0";
}

function extractKernelBoundsFromSources(
  sources: readonly string[],
  combinedExpr: string,
): Array<{ variable: string; min: number; max: number }> {
  const boundsMap = new Map<string, { min: number; max: number }>();
  const ensure = (v: string): { min: number; max: number } => {
    const cur = boundsMap.get(v) ?? { min: -Infinity, max: Infinity };
    boundsMap.set(v, cur);
    return cur;
  };

  for (const src of sources) {
    // Modelica `Real x(min = a, max = b)`
    const moRe = /\bReal\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]+)\)/g;
    for (const m of src.matchAll(moRe)) {
      if (!m[1] || !m[2]) continue;
      const b = ensure(m[1]);
      const minM = /\bmin\s*=\s*(-?\d+(?:\.\d+)?)/.exec(m[2]);
      const maxM = /\bmax\s*=\s*(-?\d+(?:\.\d+)?)/.exec(m[2]);
      if (minM?.[1]) b.min = Math.max(b.min, parseFloat(minM[1]));
      if (maxM?.[1]) b.max = Math.min(b.max, parseFloat(maxM[1]));
    }

    // ACSL / Fortran bounds: `x >= a`, `x <= b`
    const cmpRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*(>=|<=|>|<)\s*(-?\d+(?:\.\d+)?)/g;
    for (const m of src.matchAll(cmpRe)) {
      const v = m[1];
      const op = m[2];
      const val = m[3] ? parseFloat(m[3]) : NaN;
      if (!v || !op || !Number.isFinite(val)) continue;
      if (v === "result") continue;
      const b = boundsMap.get(v);
      if (!b && !new RegExp(`\\b${v}\\b`).test(combinedExpr)) continue;
      const entry = ensure(v);
      if (op === ">=" || op === ">") entry.min = Math.max(entry.min, val);
      if (op === "<=" || op === "<") entry.max = Math.min(entry.max, val);
    }
  }

  // Ensure every identifier in combinedExpr has finite bounds
  const idents = combinedExpr.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) ?? [];
  for (const id of idents) {
    if (!boundsMap.has(id)) {
      boundsMap.set(id, { min: -10, max: 10 });
    }
  }

  return Array.from(boundsMap.entries()).map(([variable, b]) => ({
    variable,
    min: Number.isFinite(b.min) ? b.min : -10,
    max: Number.isFinite(b.max) ? b.max : 10,
  }));
}

type RuntimeExprNode = import("@modelscript/runtime").ExprNode;
type RuntimeNonlinearConstraint = import("@modelscript/runtime").NonlinearConstraint;

function parseSimpleExprToNode(raw: string): RuntimeExprNode {
  const tokens = raw.match(/\d+(?:\.\d+)?|[A-Za-z_][A-Za-z0-9_]*|[+\-*/()]/g) ?? [];
  let pos = 0;

  const parsePrimary = (): RuntimeExprNode => {
    const tok = tokens[pos];
    if (tok === "(") {
      pos++;
      const inner = parseAddSub();
      if (tokens[pos] === ")") pos++;
      return inner;
    }
    if (tok === "-") {
      pos++;
      const inner = parsePrimary();
      return inner.kind === "const" ? { kind: "const", value: -inner.value } : { kind: "neg", child: inner };
    }
    if (tok !== undefined && /^\d/.test(tok)) {
      pos++;
      return { kind: "const", value: parseFloat(tok) };
    }
    if (tok !== undefined && /^[A-Za-z_]/.test(tok)) {
      pos++;
      return { kind: "var", name: tok };
    }
    return { kind: "const", value: 0 };
  };

  const parseMulDiv = (): RuntimeExprNode => {
    let left = parsePrimary();
    while (tokens[pos] === "*" || tokens[pos] === "/") {
      const op = tokens[pos];
      pos++;
      const right = parsePrimary();
      left = op === "*" ? { kind: "mul", left, right } : { kind: "div", left, right };
    }
    return left;
  };

  const parseAddSub = (): RuntimeExprNode => {
    let left = parseMulDiv();
    while (tokens[pos] === "+" || tokens[pos] === "-") {
      const op = tokens[pos];
      pos++;
      const right = parseMulDiv();
      left = op === "+" ? { kind: "add", left, right } : { kind: "sub", left, right };
    }
    return left;
  };

  return parseAddSub();
}

function buildClosedLoopFromPlantSpec(
  spec: {
    stateVar: string;
    ctrlVar: string;
    stateInit: number;
    nextExpr: string;
    safeMin?: number | undefined;
    safeMax?: number | undefined;
  },
  ctrlSource: string,
): import("@modelscript/formal").ClosedLoopVerificationInput {
  const { stateVar, ctrlVar, stateInit, nextExpr, safeMin, safeMax } = spec;
  const nextNode = parseSimpleExprToNode(nextExpr);
  const plantTransition: RuntimeNonlinearConstraint[] = [
    {
      expr: {
        kind: "sub",
        left: { kind: "var", name: `${stateVar}_prime` },
        right: nextNode,
      },
      rel: "==",
      rhs: 0,
    },
  ];

  const ctrlAssumptions: RuntimeNonlinearConstraint[] = [];
  const ctrlTransition: RuntimeNonlinearConstraint[] = [];
  const boundRe = new RegExp(`\\b${ctrlVar}\\s*(>=|<=)\\s*(-?\\d+(?:\\.\\d+)?)`, "g");
  for (const bm of ctrlSource.matchAll(boundRe)) {
    if (bm[1] && bm[2]) {
      ctrlAssumptions.push({
        expr: { kind: "var", name: ctrlVar },
        rel: bm[1] as ">=" | "<=",
        rhs: parseFloat(bm[2]),
      });
    }
  }
  const ctrlReturnM = /return\s+([^;]+);/.exec(ctrlSource);
  const ctrlAssignM = new RegExp(`\\b${ctrlVar}\\s*:?=\\s*([^;\\n]+);?`).exec(ctrlSource);
  const ctrlLawStr = ctrlAssignM?.[1]?.trim() ?? ctrlReturnM?.[1]?.trim();
  if (ctrlAssumptions.length === 0 && ctrlLawStr) {
    ctrlTransition.push({
      expr: {
        kind: "sub",
        left: { kind: "var", name: ctrlVar },
        right: parseSimpleExprToNode(ctrlLawStr),
      },
      rel: "==",
      rhs: 0,
    });
  }

  const safetyInvariant: RuntimeNonlinearConstraint[] = [];
  if (safeMin !== undefined) {
    safetyInvariant.push({ expr: { kind: "var", name: stateVar }, rel: ">=", rhs: safeMin });
  }
  if (safeMax !== undefined) {
    safetyInvariant.push({ expr: { kind: "var", name: stateVar }, rel: "<=", rhs: safeMax });
  }
  if (safetyInvariant.length === 0) {
    safetyInvariant.push(
      { expr: { kind: "var", name: stateVar }, rel: ">=", rhs: -10 },
      { expr: { kind: "var", name: stateVar }, rel: "<=", rhs: 10 },
    );
  }

  return {
    name: "PolyglotClosedLoop",
    controller: {
      name: "Controller",
      inputs: [stateVar],
      outputs: [ctrlVar],
      assumptions: ctrlAssumptions,
      transition: ctrlTransition,
    },
    plant: {
      name: "Plant",
      inputs: [ctrlVar],
      states: [stateVar],
      init: [{ expr: { kind: "var", name: stateVar }, rel: "==", rhs: stateInit }],
      transition: plantTransition,
    },
    safetyInvariant,
  };
}

function buildClosedLoopInputFromFiles(
  moSource: string,
  ctrlSource: string,
): import("@modelscript/formal").ClosedLoopVerificationInput {
  let stateVar = "x";
  let stateInit = 0;
  let safeMin: number | undefined;
  let safeMax: number | undefined;
  let ctrlVar = "u";

  const moDeclRe = /\b(?:(input|output)\s+)?Real\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([^)]*)\))?/g;
  for (const m of moSource.matchAll(moDeclRe)) {
    const dir = m[1]?.toLowerCase();
    const name = m[2];
    const attrs = m[3] ?? "";
    if (!name) continue;
    if (dir === "input") {
      ctrlVar = name;
    } else {
      stateVar = name;
      const startM = /\bstart\s*=\s*(-?\d+(?:\.\d+)?)/.exec(attrs);
      if (startM?.[1]) stateInit = parseFloat(startM[1]);
      const minM = /\bmin\s*=\s*(-?\d+(?:\.\d+)?)/.exec(attrs);
      if (minM?.[1]) safeMin = parseFloat(minM[1]);
      const maxM = /\bmax\s*=\s*(-?\d+(?:\.\d+)?)/.exec(attrs);
      if (maxM?.[1]) safeMax = parseFloat(maxM[1]);
    }
  }

  // Extract plant transition `x_next = <expr>` or `x_prime = <expr>` or `der(x) = <expr>`
  let nextExprStr = `${stateVar} + ${ctrlVar}`;
  const nextRe = new RegExp(`(?:next\\(${stateVar}\\)|${stateVar}_next|${stateVar}_prime)\\s*=\\s*([^;]+);`);
  const nm = nextRe.exec(moSource);
  if (nm?.[1]) {
    nextExprStr = nm[1].trim();
  } else {
    const derM = new RegExp(`\\bder\\(${stateVar}\\)\\s*=\\s*([^;]+);`).exec(moSource);
    if (derM?.[1]) {
      nextExprStr = `${stateVar} + 0.1 * (${derM[1].trim()})`;
    }
  }

  const nextNode = parseSimpleExprToNode(nextExprStr);
  const plantTransition: RuntimeNonlinearConstraint[] = [
    {
      expr: {
        kind: "sub",
        left: { kind: "var", name: `${stateVar}_prime` },
        right: nextNode,
      },
      rel: "==",
      rhs: 0,
    },
  ];

  // Extract controller bounds / transition from C, Fortran, Lustre, or IEC 61131-3 ST source
  const ctrlAssumptions: RuntimeNonlinearConstraint[] = [];
  const ctrlTransition: RuntimeNonlinearConstraint[] = [];
  const boundRe = new RegExp(`\\b${ctrlVar}\\s*(>=|<=)\\s*(-?\\d+(?:\\.\\d+)?)`, "g");
  for (const bm of ctrlSource.matchAll(boundRe)) {
    if (bm[1] && bm[2]) {
      ctrlAssumptions.push({
        expr: { kind: "var", name: ctrlVar },
        rel: bm[1] as ">=" | "<=",
        rhs: parseFloat(bm[2]),
      });
    }
  }
  const ctrlReturnM = /return\s+([^;]+);/.exec(ctrlSource);
  const ctrlAssignM = new RegExp(`\\b${ctrlVar}\\s*:?=\\s*([^;\\n]+);?`).exec(ctrlSource);
  const ctrlLawStr = ctrlAssignM?.[1]?.trim() ?? ctrlReturnM?.[1]?.trim();
  if (ctrlAssumptions.length === 0 && ctrlLawStr) {
    ctrlTransition.push({
      expr: {
        kind: "sub",
        left: { kind: "var", name: ctrlVar },
        right: parseSimpleExprToNode(ctrlLawStr),
      },
      rel: "==",
      rhs: 0,
    });
  }

  const safetyInvariant: RuntimeNonlinearConstraint[] = [];
  if (safeMin !== undefined) {
    safetyInvariant.push({ expr: { kind: "var", name: stateVar }, rel: ">=", rhs: safeMin });
  }
  if (safeMax !== undefined) {
    safetyInvariant.push({ expr: { kind: "var", name: stateVar }, rel: "<=", rhs: safeMax });
  }
  if (safetyInvariant.length === 0) {
    safetyInvariant.push(
      { expr: { kind: "var", name: stateVar }, rel: ">=", rhs: -10 },
      { expr: { kind: "var", name: stateVar }, rel: "<=", rhs: 10 },
    );
  }

  return {
    name: "PolyglotClosedLoop",
    controller: {
      name: "Controller",
      inputs: [stateVar],
      outputs: [ctrlVar],
      assumptions: ctrlAssumptions,
      transition: ctrlTransition,
    },
    plant: {
      name: "Plant",
      inputs: [ctrlVar],
      states: [stateVar],
      init: [{ expr: { kind: "var", name: stateVar }, rel: "==", rhs: stateInit }],
      transition: plantTransition,
    },
    safetyInvariant,
  };
}
