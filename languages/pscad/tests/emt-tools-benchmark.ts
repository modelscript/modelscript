// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Benchmark runner for all freely downloadable PSCAD examples from https://emt-tools.com/.
 *
 * Evaluates @modelscript/pscad support across 6 pipeline stages with per-file subprocess
 * isolation and a 25s timeout so huge/degenerate cases cannot stall the suite:
 *   1. Parse (V5 .pscx/.pslx via parsePscx, V4 .psc/.psl via parsePscadV4)
 *   2. Corpus & Catalog Fidelity (portCoverage, wireAttachment, catalogCoverage)
 *   3. Diagram Build (buildPscadDiagram)
 *   4. Linting (lintPscx)
 *   5. EMT Netlist & DAE Lowering (extractEmtNetlist, analyzeSimulationCoverage, lowerEmtNetlistToDae)
 *   6. Time-Domain Simulation (runPscadSimulationPipeline in strict & fallback modes, finiteness/sanity)
 *
 * Usage:
 *   timeout 240 npx tsx languages/pscad/tests/emt-tools-benchmark.ts
 */

import { buildPscadDiagram } from "@modelscript/diagram/pscad-diagram-builder";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lowerEmtNetlistToDae } from "../src/analysis/emt-dae-lowerer.js";
import { getMasterComponentSchema } from "../src/catalog/master-library-schemas.js";
import { runPscadSimulationPipeline } from "../src/language.js";
import { lintPscx } from "../src/lints/index.js";
import { clearPscadSources, registerPscadSource } from "../src/model/workspace-registry.js";
import { analyzeSimulationCoverage } from "../src/netlist/coverage.js";
import { extractEmtNetlist } from "../src/netlist/emt-netlist.js";
import { parsePscx } from "../src/parser/pscx-parser.js";
import { convertV4PscToPscxXml, isPscadV4Text, parsePscadV4 } from "../src/parser/v4-psc-importer.js";
import type { PscxProject } from "../src/types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "../../..");
const benchRoot = path.join(repoRoot, ".cache/emt-tools-benchmark");
const reportPath = path.join(repoRoot, ".cache/reports/emt-tools-benchmark.json");

const PER_FILE_TIMEOUT_MS = 25_000;
const CONCURRENCY = 4;

type TierId = "tier1-direct" | "tier2-community" | "tier3-external";

interface FileEntry {
  tier: TierId;
  group: string;
  filePath: string;
  relPath: string;
  ext: string;
  isLibrary: boolean;
}

interface BenchmarkFileResult {
  tier: TierId;
  group: string;
  fileName: string;
  relPath: string;
  ext: string;
  isLibrary: boolean;
  isV4: boolean;

  parseOk: boolean;
  parseMs: number;
  parseError?: string | undefined;

  components: number;
  componentsWithoutPorts: number;
  wires: number;
  wireEnds: number;
  wireEndsUnattached: number;
  portCoverage: number;
  wireAttachment: number;
  masterTypes: number;
  masterTypesInCatalog: number;
  catalogCoverage: number;
  missingMasterTypes: string[];
  masterTypeCounts: Record<string, number>;

  diagramOk: boolean;
  diagramEdges: number;
  diagramEdgesWithFreeEnd: number;
  diagramError?: string;

  lintOk: boolean;
  lintErrors: number;
  lintWarnings: number;
  lintTotal: number;
  lintError?: string;

  netlistOk: boolean;
  simulatable: number;
  lowered: number;
  coverageRatio: number;
  dropped: { definition: string; count: number }[];
  buses: number;
  branches: number;
  sources: number;
  controlBlocks: number;
  customFortranBlocks: number;
  netlistError?: string;

  daeOk: boolean;
  daeVars: number;
  daeEqs: number;
  daeWhens: number;
  daeError?: string;

  simStatus: "library-only" | "strict-pass" | "fallback-pass" | "failed" | "timeout";
  strictSimOk: boolean;
  fallbackSimOk: boolean;
  simSteps: number;
  finiteOk: boolean;
  peakBusVoltageV: number;
  simMs: number;
  simFailureReason?: string | undefined;
  timeoutStage?: string | undefined;
  totalMs: number;
}

function walkPscadFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    let isDir = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(full).isDirectory();
      } catch {
        continue;
      }
    }
    if (isDir) {
      walkPscadFiles(full, out);
    } else if (/\.(pscx|pslx|psc|psl)$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function discoverFiles(): FileEntry[] {
  const tiers: TierId[] = ["tier1-direct", "tier2-community", "tier3-external"];
  const entries: FileEntry[] = [];
  for (const tier of tiers) {
    const tierDir = path.join(benchRoot, tier);
    if (!fs.existsSync(tierDir)) continue;
    for (const groupEntry of fs
      .readdirSync(tierDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const groupDir = path.join(tierDir, groupEntry.name);
      let isDir = groupEntry.isDirectory();
      if (groupEntry.isSymbolicLink()) {
        try {
          isDir = fs.statSync(groupDir).isDirectory();
        } catch {
          continue;
        }
      }
      if (!isDir) continue;
      const files = walkPscadFiles(groupDir).sort();
      for (const filePath of files) {
        const ext = path.extname(filePath).toLowerCase();
        entries.push({
          tier,
          group: groupEntry.name,
          filePath,
          relPath: path.relative(benchRoot, filePath),
          ext,
          isLibrary: ext === ".pslx" || ext === ".psl",
        });
      }
    }
  }
  return entries;
}

function findScopedLibraries(targetFile: string, groupRoot: string): string[] {
  const fileDir = path.dirname(targetFile);
  const localLibs = walkPscadFiles(fileDir).filter((p) => /\.(pslx|psl)$/i.test(p) && p !== targetFile);
  if (localLibs.length > 0) return localLibs;

  const parentDir = path.dirname(fileDir);
  if (parentDir.startsWith(groupRoot) && parentDir.length >= groupRoot.length) {
    const parentLibs = fs
      .readdirSync(parentDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(pslx|psl)$/i.test(e.name))
      .map((e) => path.join(parentDir, e.name))
      .filter((p) => p !== targetFile);
    if (parentLibs.length > 0) return parentLibs;
  }
  return [];
}

function registerScopedLibraries(targetFile: string, groupRoot: string): void {
  clearPscadSources();
  const libPaths = findScopedLibraries(targetFile, groupRoot);
  for (const libPath of libPaths) {
    try {
      const raw = fs.readFileSync(libPath, "utf-8");
      const xml = isPscadV4Text(raw) ? convertV4PscToPscxXml(raw, path.basename(libPath)) : raw;
      registerPscadSource(libPath, xml);
    } catch {
      // Ignore unreadable library files during registration
    }
  }
}

function checkSimulationSanity(simResult: {
  time: Float64Array;
  busVoltages: Map<string, Float64Array>;
  branchCurrents: Map<string, Float64Array>;
  controlSignals?: Map<string, Float64Array> | undefined;
}): { finiteOk: boolean; peakBusVoltageV: number; steps: number } {
  let finiteOk = true;
  let peakBusVoltageV = 0;
  for (const arr of simResult.busVoltages.values()) {
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i]!;
      if (!Number.isFinite(v)) finiteOk = false;
      else peakBusVoltageV = Math.max(peakBusVoltageV, Math.abs(v));
    }
  }
  for (const arr of simResult.branchCurrents.values()) {
    for (let i = 0; i < arr.length; i++) {
      if (!Number.isFinite(arr[i]!)) finiteOk = false;
    }
  }
  if (simResult.controlSignals) {
    for (const arr of simResult.controlSignals.values()) {
      for (let i = 0; i < arr.length; i++) {
        if (!Number.isFinite(arr[i]!)) finiteOk = false;
      }
    }
  }
  return {
    finiteOk: finiteOk && peakBusVoltageV < 1e7,
    peakBusVoltageV,
    steps: simResult.time.length,
  };
}

function markStage(stage: string): void {
  process.stderr.write(`STAGE:${stage}\n`);
}

function evaluateFile(entry: FileEntry): BenchmarkFileResult {
  const tStart = performance.now();
  const fileName = path.basename(entry.filePath);
  const rawText = fs.readFileSync(entry.filePath, "utf-8");
  const isV4 = isPscadV4Text(rawText) || entry.ext === ".psc" || entry.ext === ".psl";
  const groupRoot = path.join(benchRoot, entry.tier, entry.group);

  markStage("register-libs");
  registerScopedLibraries(entry.filePath, groupRoot);

  const res: BenchmarkFileResult = {
    tier: entry.tier,
    group: entry.group,
    fileName,
    relPath: entry.relPath,
    ext: entry.ext,
    isLibrary: entry.isLibrary,
    isV4,

    parseOk: false,
    parseMs: 0,

    components: 0,
    componentsWithoutPorts: 0,
    wires: 0,
    wireEnds: 0,
    wireEndsUnattached: 0,
    portCoverage: 0,
    wireAttachment: 0,
    masterTypes: 0,
    masterTypesInCatalog: 0,
    catalogCoverage: 0,
    missingMasterTypes: [],
    masterTypeCounts: {},

    diagramOk: false,
    diagramEdges: 0,
    diagramEdgesWithFreeEnd: 0,

    lintOk: false,
    lintErrors: 0,
    lintWarnings: 0,
    lintTotal: 0,

    netlistOk: false,
    simulatable: 0,
    lowered: 0,
    coverageRatio: 0,
    dropped: [],
    buses: 0,
    branches: 0,
    sources: 0,
    controlBlocks: 0,
    customFortranBlocks: 0,

    daeOk: false,
    daeVars: 0,
    daeEqs: 0,
    daeWhens: 0,

    simStatus: entry.isLibrary ? "library-only" : "failed",
    strictSimOk: false,
    fallbackSimOk: false,
    simSteps: 0,
    finiteOk: false,
    peakBusVoltageV: 0,
    simMs: 0,
    totalMs: 0,
  };

  let project: PscxProject;
  let xmlText = rawText;

  // Stage 1: Parse
  markStage("parse");
  try {
    const t0 = performance.now();
    if (isV4) {
      xmlText = convertV4PscToPscxXml(rawText, fileName);
      project = parsePscadV4(rawText, fileName);
    } else {
      project = parsePscx(rawText);
    }
    res.parseMs = performance.now() - t0;
    res.parseOk = true;
    if (project.projectType === "library") {
      res.isLibrary = true;
      res.simStatus = "library-only";
    }
  } catch (err) {
    res.parseError = err instanceof Error ? err.message : String(err);
    res.totalMs = performance.now() - tStart;
    return res;
  }

  // Stage 2: Corpus & Catalog Fidelity
  markStage("catalog");
  const mods = [project.rootModule, ...project.subModules.values()];
  const masterUsed = new Map<string, number>();
  for (const m of mods) {
    res.components += m.components.length;
    res.wires += m.wires.length;
    for (const c of m.components) {
      if (!c.ports?.length) res.componentsWithoutPorts++;
      if (c.definitionName.startsWith("master:")) {
        masterUsed.set(c.definitionName, (masterUsed.get(c.definitionName) ?? 0) + 1);
      }
    }
    for (const w of m.wires) {
      res.wireEnds += 2;
      if (!w.startPortId) res.wireEndsUnattached++;
      if (!w.endPortId) res.wireEndsUnattached++;
    }
  }
  for (const m of xmlText.matchAll(/<User[^>]*\bdefn="(master:[^"]+)"/g)) {
    const defn = m[1]!;
    if (!masterUsed.has(defn)) masterUsed.set(defn, 1);
  }
  const missingMaster = [...masterUsed.entries()]
    .filter(([d]) => !getMasterComponentSchema(d))
    .sort((a, b) => b[1] - a[1])
    .map(([d]) => d);
  res.masterTypes = masterUsed.size;
  res.masterTypesInCatalog = masterUsed.size - missingMaster.length;
  res.missingMasterTypes = missingMaster;
  res.masterTypeCounts = Object.fromEntries(masterUsed.entries());
  res.portCoverage = res.components > 0 ? 1 - res.componentsWithoutPorts / res.components : 1;
  res.wireAttachment = res.wireEnds > 0 ? 1 - res.wireEndsUnattached / res.wireEnds : 1;
  res.catalogCoverage = res.masterTypes > 0 ? res.masterTypesInCatalog / res.masterTypes : 1;

  // Stage 3: Diagram Build
  markStage("diagram");
  try {
    const diagram = buildPscadDiagram(project as never);
    const edges = diagram.cells.filter((c) => c.shape === "edge");
    res.diagramEdges = edges.length;
    res.diagramEdgesWithFreeEnd = edges.filter(
      (e) => !(e.source as { cell?: string })?.cell || !(e.target as { cell?: string })?.cell,
    ).length;
    res.diagramOk = true;
  } catch (err) {
    res.diagramError = err instanceof Error ? err.message : String(err);
  }

  // Stage 5a: EMT Netlist
  markStage("netlist");
  let netlist: ReturnType<typeof extractEmtNetlist> | undefined;
  try {
    netlist = extractEmtNetlist(project);
    const cov = analyzeSimulationCoverage(project, netlist);
    res.simulatable = cov.simulatable;
    res.lowered = cov.lowered;
    res.coverageRatio = cov.ratio;
    res.dropped = cov.dropped;
    res.buses = netlist.buses.size;
    res.branches = netlist.branches.length;
    res.sources = netlist.sources.length + (netlist.currentSources?.length ?? 0);
    res.controlBlocks = netlist.controlBlocks?.length ?? 0;
    res.customFortranBlocks = netlist.customFortranBlocks?.length ?? 0;
    res.netlistOk = true;
  } catch (err) {
    res.netlistError = err instanceof Error ? err.message : String(err);
  }

  // Stage 4: Linting
  markStage("lint");
  try {
    const diags = lintPscx(project, netlist ? { netlist } : undefined);
    res.lintErrors = diags.filter((d) => d.severity === "error").length;
    res.lintWarnings = diags.filter((d) => d.severity === "warning").length;
    res.lintTotal = diags.length;
    res.lintOk = true;
  } catch (err) {
    res.lintError = err instanceof Error ? err.message : String(err);
  }

  // Stage 5b: DAE Lowering
  markStage("dae");
  if (netlist) {
    try {
      const dae = lowerEmtNetlistToDae(netlist);
      res.daeVars = dae.summary.varCount;
      res.daeEqs = dae.summary.eqCount;
      res.daeWhens = dae.summary.whenCount;
      res.daeOk = true;
    } catch (err) {
      res.daeError = err instanceof Error ? err.message : String(err);
    }
  }

  // Stage 6: Time-Domain Simulation (only for cases, not libraries)
  if (!res.isLibrary) {
    const tSim0 = performance.now();
    markStage("sim-strict");
    try {
      const strictOut = runPscadSimulationPipeline({
        documentText: xmlText,
        projectPath: entry.filePath,
        runSimulation: true,
        strictNetlist: true,
        exportComtrade: false,
        exportOut: false,
        exportPsout: false,
        durationSec: 0.05,
        timeStepSec: 50e-6,
      });
      if (strictOut.simulationResult) {
        const sanity = checkSimulationSanity(strictOut.simulationResult);
        res.strictSimOk = sanity.finiteOk;
        res.finiteOk = sanity.finiteOk;
        res.peakBusVoltageV = sanity.peakBusVoltageV;
        res.simSteps = sanity.steps;
        if (sanity.finiteOk) {
          res.simStatus = "strict-pass";
        } else {
          res.simFailureReason = `Non-finite or >10MV peak (${sanity.peakBusVoltageV.toExponential(2)} V)`;
        }
      } else {
        const p6100 = strictOut.diagnostics.find((d) => d.code === "P6100" || d.code === "P6101");
        res.simFailureReason = p6100?.message ?? "No simulation result in strict mode";
      }
    } catch (err) {
      res.simFailureReason = err instanceof Error ? err.message : String(err);
    }

    if (!res.strictSimOk) {
      markStage("sim-fallback");
      try {
        const fbOut = runPscadSimulationPipeline({
          documentText: xmlText,
          projectPath: entry.filePath,
          runSimulation: true,
          strictNetlist: false,
          allowSyntheticFallback: true,
          exportComtrade: false,
          exportOut: false,
          exportPsout: false,
          durationSec: 0.05,
          timeStepSec: 50e-6,
        });
        if (fbOut.simulationResult) {
          const sanity = checkSimulationSanity(fbOut.simulationResult);
          res.fallbackSimOk = sanity.finiteOk;
          res.finiteOk = sanity.finiteOk;
          res.peakBusVoltageV = sanity.peakBusVoltageV;
          res.simSteps = sanity.steps;
          if (sanity.finiteOk) {
            res.simStatus = "fallback-pass";
          } else if (!res.simFailureReason) {
            res.simFailureReason = `Fallback non-finite or >10MV peak (${sanity.peakBusVoltageV.toExponential(2)} V)`;
          }
        }
      } catch (err) {
        if (!res.simFailureReason) {
          res.simFailureReason = err instanceof Error ? err.message : String(err);
        }
      }
    }
    res.simMs = performance.now() - tSim0;
  }

  res.totalMs = performance.now() - tStart;
  return res;
}

function runWorkerProcess(entry: FileEntry): Promise<BenchmarkFileResult> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(
      process.execPath,
      [...process.execArgv, __filename, "--worker", entry.tier, entry.group, entry.filePath],
      {
        cwd: repoRoot,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, PER_FILE_TIMEOUT_MS);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const totalMs = performance.now() - t0;

      const stageMatches = [...stderr.matchAll(/STAGE:([^\r\n]+)/g)];
      const lastStage = stageMatches.length > 0 ? stageMatches[stageMatches.length - 1]![1]! : "unknown";

      const resultLine = stdout.split(/\r?\n/).find((line) => line.startsWith("RESULT_JSON:"));

      if (resultLine && !timedOut) {
        try {
          const parsed = JSON.parse(resultLine.slice("RESULT_JSON:".length)) as BenchmarkFileResult;
          resolve(parsed);
          return;
        } catch {
          // Fall through to failure record
        }
      }

      const reason = timedOut
        ? `Timeout after ${(PER_FILE_TIMEOUT_MS / 1000).toFixed(0)}s in stage: ${lastStage}`
        : `Worker crashed (code=${code}, signal=${signal}) in stage: ${lastStage}: ${stderr.trim().slice(-240)}`;

      resolve({
        tier: entry.tier,
        group: entry.group,
        fileName: path.basename(entry.filePath),
        relPath: entry.relPath,
        ext: entry.ext,
        isLibrary: entry.isLibrary,
        isV4: entry.ext === ".psc" || entry.ext === ".psl",
        parseOk: lastStage !== "parse" && lastStage !== "register-libs",
        parseMs: 0,
        parseError: timedOut || lastStage === "parse" ? reason : undefined,
        components: 0,
        componentsWithoutPorts: 0,
        wires: 0,
        wireEnds: 0,
        wireEndsUnattached: 0,
        portCoverage: 0,
        wireAttachment: 0,
        masterTypes: 0,
        masterTypesInCatalog: 0,
        catalogCoverage: 0,
        missingMasterTypes: [],
        masterTypeCounts: {},
        diagramOk: false,
        diagramEdges: 0,
        diagramEdgesWithFreeEnd: 0,
        lintOk: false,
        lintErrors: 0,
        lintWarnings: 0,
        lintTotal: 0,
        netlistOk: false,
        simulatable: 0,
        lowered: 0,
        coverageRatio: 0,
        dropped: [],
        buses: 0,
        branches: 0,
        sources: 0,
        controlBlocks: 0,
        customFortranBlocks: 0,
        daeOk: false,
        daeVars: 0,
        daeEqs: 0,
        daeWhens: 0,
        simStatus: timedOut ? "timeout" : entry.isLibrary ? "library-only" : "failed",
        strictSimOk: false,
        fallbackSimOk: false,
        simSteps: 0,
        finiteOk: false,
        peakBusVoltageV: 0,
        simMs: 0,
        simFailureReason: reason,
        timeoutStage: timedOut ? lastStage : undefined,
        totalMs,
      });
    });
  });
}

function pct(x: number): string {
  return `${(x * 100).toFixed(0)}%`;
}

function summarizeTier(results: BenchmarkFileResult[]) {
  const total = results.length;
  const cases = results.filter((r) => !r.isLibrary);
  const libs = results.filter((r) => r.isLibrary);
  const parsed = results.filter((r) => r.parseOk).length;
  const diagramOk = results.filter((r) => r.diagramOk).length;
  const lintOk = results.filter((r) => r.lintOk).length;
  const netlistOk = results.filter((r) => r.netlistOk).length;
  const daeOk = results.filter((r) => r.daeOk).length;
  const strictPass = cases.filter((r) => r.simStatus === "strict-pass").length;
  const fallbackPass = cases.filter((r) => r.simStatus === "fallback-pass").length;
  const simAnyPass = strictPass + fallbackPass;
  const timeouts = results.filter((r) => r.simStatus === "timeout").length;
  const simFail = cases.filter((r) => r.simStatus === "failed" || r.simStatus === "timeout").length;

  const avgOverParsed = (fn: (r: BenchmarkFileResult) => number) => {
    const valid = results.filter((r) => r.parseOk);
    return valid.length ? valid.reduce((s, r) => s + fn(r), 0) / valid.length : 0;
  };
  const avgOverNetlist = (fn: (r: BenchmarkFileResult) => number) => {
    const valid = results.filter((r) => r.netlistOk);
    return valid.length ? valid.reduce((s, r) => s + fn(r), 0) / valid.length : 0;
  };

  return {
    total,
    cases: cases.length,
    libs: libs.length,
    parsed,
    diagramOk,
    lintOk,
    netlistOk,
    daeOk,
    strictPass,
    fallbackPass,
    simAnyPass,
    simFail,
    timeouts,
    avgPort: avgOverParsed((r) => r.portCoverage),
    avgWire: avgOverParsed((r) => r.wireAttachment),
    avgCatalog: avgOverParsed((r) => r.catalogCoverage),
    avgNetCov: avgOverNetlist((r) => r.coverageRatio),
  };
}

async function runPool<T, R>(items: T[], concurrency: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

async function main() {
  if (process.argv[2] === "--worker") {
    const tier = process.argv[3] as TierId;
    const group = process.argv[4]!;
    const filePath = process.argv[5]!;
    const entry: FileEntry = {
      tier,
      group,
      filePath,
      relPath: path.relative(benchRoot, filePath),
      ext: path.extname(filePath).toLowerCase(),
      isLibrary: /\.(pslx|psl)$/i.test(filePath),
    };
    const r = evaluateFile(entry);
    process.stdout.write(`RESULT_JSON:${JSON.stringify(r)}\n`);
    return;
  }

  const entries = discoverFiles();
  console.log(
    `Discovered ${entries.length} PSCAD files under ${benchRoot} (concurrency=${CONCURRENCY}, timeout=${PER_FILE_TIMEOUT_MS / 1000}s)`,
  );

  let completed = 0;
  const results = await runPool(entries, CONCURRENCY, async (entry) => {
    const r = await runWorkerProcess(entry);
    completed++;
    console.log(
      `[${completed}/${entries.length}] ${r.relPath} | ${r.totalMs.toFixed(0)}ms | cmp=${r.components} | net=${pct(r.coverageRatio)} | sim=${r.simStatus}` +
        (r.timeoutStage ? ` (timeout@${r.timeoutStage})` : ""),
    );
    return r;
  });

  // Aggregate missing master types & dropped netlist definitions
  const missingMasterFreq = new Map<string, { instances: number; files: number }>();
  const droppedFreq = new Map<string, { instances: number; files: number }>();
  for (const r of results) {
    for (const defn of r.missingMasterTypes) {
      const cur = missingMasterFreq.get(defn) ?? { instances: 0, files: 0 };
      cur.instances += r.masterTypeCounts[defn] ?? 1;
      cur.files += 1;
      missingMasterFreq.set(defn, cur);
    }
    for (const d of r.dropped) {
      const cur = droppedFreq.get(d.definition) ?? { instances: 0, files: 0 };
      cur.instances += d.count;
      cur.files += 1;
      droppedFreq.set(d.definition, cur);
    }
  }

  const topMissingMaster = [...missingMasterFreq.entries()]
    .map(([definition, v]) => ({ definition, ...v }))
    .sort((a, b) => b.files - a.files || b.instances - a.instances);

  const topDropped = [...droppedFreq.entries()]
    .map(([definition, v]) => ({ definition, ...v }))
    .sort((a, b) => b.files - a.files || b.instances - a.instances);

  const tierSummaries = {
    "tier1-direct": summarizeTier(results.filter((r) => r.tier === "tier1-direct")),
    "tier2-community": summarizeTier(results.filter((r) => r.tier === "tier2-community")),
    "tier3-external": summarizeTier(results.filter((r) => r.tier === "tier3-external")),
    overall: summarizeTier(results),
  };

  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(
    reportPath,
    JSON.stringify(
      { generatedAt: new Date().toISOString(), tierSummaries, topMissingMaster, topDropped, results },
      null,
      2,
    ),
  );
  console.log(`\nWrote JSON report to ${path.relative(repoRoot, reportPath)}\n`);

  console.log("## Aggregate Summary by Tier");
  console.log(
    "Tier | Files (Cases/Libs) | Parse | Diagram | Netlist | DAE | Strict Sim | Fallback Sim | Timeouts | Avg Ports | Avg Wires | Avg Catalog | Avg Net Cov",
  );
  console.log("---|---|---|---|---|---|---|---|---|---|---|---|---");
  for (const [tier, s] of Object.entries(tierSummaries)) {
    console.log(
      `${tier} | ${s.total} (${s.cases}/${s.libs}) | ${s.parsed}/${s.total} | ${s.diagramOk}/${s.total} | ` +
        `${s.netlistOk}/${s.total} | ${s.daeOk}/${s.total} | ${s.strictPass}/${s.cases} | ${s.fallbackPass}/${s.cases} | ${s.timeouts} | ` +
        `${pct(s.avgPort)} | ${pct(s.avgWire)} | ${pct(s.avgCatalog)} | ${pct(s.avgNetCov)}`,
    );
  }

  console.log("\n## Tier 1 & Tier 2 Per-File Results");
  console.log("Tier | File | Cmp | Ports | Wires | Catalog | Net Cov | DAE (V/E) | Sim | Reason/Dropped");
  console.log("---|---|---|---|---|---|---|---|---|---");
  for (const r of results.filter((x) => x.tier !== "tier3-external")) {
    const topDrop = r.dropped
      .slice(0, 3)
      .map((d) => `${d.definition}×${d.count}`)
      .join(", ");
    const reason = r.parseError ?? r.simFailureReason ?? topDrop;
    console.log(
      `${r.tier} | ${r.group}/${r.fileName} | ${r.components} | ${pct(r.portCoverage)} | ${pct(r.wireAttachment)} | ` +
        `${r.masterTypesInCatalog}/${r.masterTypes} (${pct(r.catalogCoverage)}) | ${r.lowered}/${r.simulatable} (${pct(r.coverageRatio)}) | ` +
        `${r.daeOk ? `${r.daeVars}/${r.daeEqs}` : "ERR"} | ${r.simStatus} | ${reason}`,
    );
  }

  console.log("\n## Tier 3 Per-Repo Results");
  console.log(
    "Repo/Source | Files (Cases/Libs) | Parse | Diagram | DAE | Strict Sim | Fallback Sim | Timeouts | Avg Net Cov | Avg Catalog",
  );
  console.log("---|---|---|---|---|---|---|---|---|---");
  const tier3Groups = [...new Set(results.filter((r) => r.tier === "tier3-external").map((r) => r.group))].sort();
  for (const g of tier3Groups) {
    const s = summarizeTier(results.filter((r) => r.tier === "tier3-external" && r.group === g));
    console.log(
      `${g} | ${s.total} (${s.cases}/${s.libs}) | ${s.parsed}/${s.total} | ${s.diagramOk}/${s.total} | ${s.daeOk}/${s.total} | ` +
        `${s.strictPass}/${s.cases} | ${s.fallbackPass}/${s.cases} | ${s.timeouts} | ${pct(s.avgNetCov)} | ${pct(s.avgCatalog)}`,
    );
  }

  const timedOutFiles = results.filter((r) => r.simStatus === "timeout");
  if (timedOutFiles.length > 0) {
    console.log("\n## Timed-Out Files");
    for (const r of timedOutFiles) {
      console.log(`- ${r.relPath}: ${r.simFailureReason}`);
    }
  }

  console.log("\n## Top 20 Missing master:* Catalog Definitions");
  for (const m of topMissingMaster.slice(0, 20)) {
    console.log(`- ${m.definition}: ${m.files} files (${m.instances} instances)`);
  }

  console.log("\n## Top 20 Dropped Definitions in EMT Netlist Coverage");
  for (const d of topDropped.slice(0, 20)) {
    console.log(`- ${d.definition}: ${d.files} files (${d.instances} instances)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
