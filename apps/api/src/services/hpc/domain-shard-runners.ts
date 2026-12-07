// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NodeFileSystem } from "../../util/filesystem.js";
import { readZipFileEntries } from "../../util/zip-helpers.js";
import { getDomainSweepTemplate } from "./domain-sweep-templates.js";
import {
  allReduceLoraGradients,
  runTier2HeadlessLoraStep,
  type AllReduceLoraResult,
  type Tier2TrajectorySample,
} from "./headless-webgpu-learner.js";
import {
  defaultPolyglotShardRunner,
  type MetricSummary,
  type ShardExecutionResult,
  type ShardRunnerContext,
  type ShardRunnerFn,
} from "./polyglot-shard-executor.js";
import { publishRlvrTelemetry, saveRunCheckpointBundle } from "./rlvr-telemetry-store.js";

export interface DomainShardRunnerOptions {
  preferNativeWorker?: boolean | undefined;
  nativeWorkerPath?: string | undefined;
  workspaceDir?: string | undefined;
}

interface ShardSampleEntry {
  sampleIndex: number;
  parameters: Record<string, number>;
}

interface KiCadLikeModule {
  parseKiCadSchematic: (source: string) => {
    symbols: Array<{ reference: string; value?: string | undefined; properties?: Record<string, string> | undefined }>;
  };
  extractSchematicNetlist: (sch: unknown) => {
    netlist: {
      components: Array<{ reference: string; value?: string | undefined; pins?: unknown[] | undefined }>;
      nets: Array<{ name: string }>;
    };
  };
}

interface SspLikeModule {
  parseSsd: (xml: string) => {
    name: string;
    components: Array<{ name: string; connectors: Array<{ name: string; kind: string; type: string }> }>;
    elements?: {
      components: Array<{ name: string; connectors: Array<{ name: string; kind: string; type: string }> }>;
      systems: unknown[];
    };
    connections: Array<{ startElement: string; startConnector: string; endElement: string; endConnector: string }>;
    defaultExperiment?: { startTime?: number; stopTime?: number; stepSize?: number };
  };
  parseSsm: (xml: string) => { mappings: Array<{ source: string; target: string; factor?: number; offset?: number }> };
  lintSsd: (xml: string) => Array<{ severity: string; message: string }>;
  lowerSspToDae: (
    input: unknown,
    options?: { parameterMappings?: unknown[] },
  ) => {
    varCount: number;
    eqCount: number;
    isMutatedBySim: boolean;
    interner: { intern: (s: string) => number };
    getVarName: (idx: number) => string;
    getVarNameId: (idx: number) => number;
    getVarVariability: (idx: number) => number;
    getVarFlags: (idx: number) => number;
    isVarRemoved: (idx: number) => boolean;
  };
}

interface AmplLikeModule {
  parseAmplModel: (input: string) => {
    sets: Map<string, unknown>;
    params: Map<string, unknown>;
    vars: Map<string, unknown>;
    objectives: Map<string, unknown>;
    constraints: Map<string, unknown>;
  };
  parseAmplData: (input: string) => {
    sets: Map<string, unknown[]>;
    params: Map<string, Map<string, number | string>>;
  };
  instantiateAmpl: (
    model: unknown,
    data?: unknown,
  ) => {
    name: string;
    variables: Array<{ id: number; name: string; lb: number; ub: number }>;
    objective: {
      name: string;
      direction: "minimize" | "maximize";
      expr: { constant: number; linearTerms: Array<{ varId: number; coeff: number }> };
    };
    constraints: Array<{
      id: number;
      name: string;
      lb: number;
      ub: number;
      dropped?: boolean;
      expr: { constant: number; linearTerms: Array<{ varId: number; coeff: number }> };
    }>;
  };
  solveAmpl: (
    problem: unknown,
    options?: { presolve?: boolean },
  ) => Promise<{
    status: string;
    objectiveValue: number;
    variables: Record<string, number>;
    duals?: Record<string, number>;
    constraintSuffixes?: Record<string, { dual: number }>;
  }>;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
let modelicaParserInitPromise: Promise<void> | null = null;

function extractSamples(ctx: ShardRunnerContext): ShardSampleEntry[] {
  const rawSamples = Array.isArray(ctx.manifest["samples"])
    ? (ctx.manifest["samples"] as Array<{ sampleIndex?: unknown; parameters?: unknown }>)
    : [];
  const result: ShardSampleEntry[] = [];
  for (let i = 0; i < rawSamples.length; i++) {
    const entry = rawSamples[i];
    const sampleIndex = typeof entry?.sampleIndex === "number" ? entry.sampleIndex : i;
    const params: Record<string, number> = {};
    if (entry && typeof entry.parameters === "object" && entry.parameters !== null) {
      for (const [k, v] of Object.entries(entry.parameters as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v)) {
          params[k] = v;
        }
      }
    }
    result.push({ sampleIndex, parameters: params });
  }
  return result;
}

function resolveRequestedMetrics(ctx: ShardRunnerContext, fallbackMetrics: string[]): string[] {
  if (ctx.metrics.length > 0) return ctx.metrics;
  const tpl = getDomainSweepTemplate(ctx.templateId);
  if (tpl && tpl.metrics.length > 0) return tpl.metrics;
  return fallbackMetrics;
}

function computePercentile95(sortedValues: number[]): number {
  if (sortedValues.length === 0) return 0;
  if (sortedValues.length === 1) return sortedValues[0]!;
  const pos = 0.95 * (sortedValues.length - 1);
  const lowerIdx = Math.floor(pos);
  const upperIdx = Math.ceil(pos);
  if (lowerIdx === upperIdx) return sortedValues[lowerIdx]!;
  const frac = pos - lowerIdx;
  return sortedValues[lowerIdx]! + frac * (sortedValues[upperIdx]! - sortedValues[lowerIdx]!);
}

class MetricCollector {
  private values = new Map<string, number[]>();
  private violations = new Map<string, number>();

  constructor(metricKeys: readonly string[]) {
    for (const key of metricKeys) {
      this.values.set(key, []);
      this.violations.set(key, 0);
    }
  }

  public record(key: string, value: number, violated = false): void {
    let arr = this.values.get(key);
    if (!arr) {
      arr = [];
      this.values.set(key, arr);
      this.violations.set(key, 0);
    }
    arr.push(Number.isFinite(value) ? Number(value.toFixed(6)) : 0);
    if (violated) {
      this.violations.set(key, (this.violations.get(key) ?? 0) + 1);
    }
  }

  public summarize(): Record<string, MetricSummary> {
    const out: Record<string, MetricSummary> = {};
    for (const [key, vals] of this.values.entries()) {
      if (vals.length === 0) {
        out[key] = { min: 0, max: 0, mean: 0, p95: 0, violationCount: 0 };
        continue;
      }
      const sorted = [...vals].sort((a, b) => a - b);
      let sum = 0;
      for (const v of sorted) {
        sum += v;
      }
      out[key] = {
        min: sorted[0]!,
        max: sorted[sorted.length - 1]!,
        mean: Number((sum / sorted.length).toFixed(6)),
        p95: Number(computePercentile95(sorted).toFixed(6)),
        violationCount: this.violations.get(key) ?? 0,
      };
    }
    return out;
  }
}

function makeCancelledResult(shardIndex: number, startedAt: number): ShardExecutionResult {
  return {
    shardIndex,
    status: "cancelled",
    completedSamples: 0,
    failedSamples: 0,
    durationMs: Math.max(0, Date.now() - startedAt),
    metrics: {},
    error: "Shard execution cancelled",
  };
}

function findWorkspaceFiles(workspaceDir: string, extensions: readonly string[], maxDepth = 4): string[] {
  if (!fs.existsSync(workspaceDir)) return [];
  const lowerExts = extensions.map((ext) => ext.toLowerCase());
  const matches: string[] = [];

  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const lowerName = entry.name.toLowerCase();
        if (lowerExts.some((ext) => lowerName.endsWith(ext))) {
          matches.push(fullPath);
        }
      }
    }
  };

  walk(workspaceDir, 0);
  return matches;
}

function resolveNativeWorkerBinary(customPath?: string | undefined): string | null {
  const exeName = process.platform === "win32" ? "msx-hpc-worker.exe" : "msx-hpc-worker";
  const candidates = customPath
    ? [customPath]
    : [
        path.resolve(process.cwd(), "packages/native/build", exeName),
        path.resolve(process.cwd(), "../../packages/native/build", exeName),
        path.resolve(__dirname, "../../../../../packages/native/build", exeName),
      ];

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore inaccessible candidate paths
    }
  }
  return null;
}

function normalizeNativeMetrics(rawMetrics: unknown): Record<string, MetricSummary> {
  const normalized: Record<string, MetricSummary> = {};
  if (!rawMetrics || typeof rawMetrics !== "object") return normalized;

  for (const [key, val] of Object.entries(rawMetrics as Record<string, unknown>)) {
    if (!val || typeof val !== "object") continue;
    const m = val as Record<string, unknown>;
    const min = typeof m["min"] === "number" && Number.isFinite(m["min"]) ? m["min"] : 0;
    const max = typeof m["max"] === "number" && Number.isFinite(m["max"]) ? m["max"] : 0;
    const mean = typeof m["mean"] === "number" && Number.isFinite(m["mean"]) ? m["mean"] : 0;
    const p95 = typeof m["p95"] === "number" && Number.isFinite(m["p95"]) ? m["p95"] : mean;
    const violationCount =
      typeof m["violationCount"] === "number" && Number.isFinite(m["violationCount"])
        ? Math.max(0, Math.round(m["violationCount"]))
        : 0;
    normalized[key] = { min, max, mean, p95, violationCount };
  }
  return normalized;
}

async function runNativeWorkerShard(
  workerPath: string,
  ctx: ShardRunnerContext,
  startedAt: number,
): Promise<ShardExecutionResult> {
  const tmpSummaryPath = path.join(
    os.tmpdir(),
    `msx-hpc-summary-${ctx.sweepId.replace(/[^a-zA-Z0-9._-]/g, "_")}-${ctx.shardIndex}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
  );

  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        workerPath,
        ["--manifest", ctx.manifestPath, "--shard-index", String(ctx.shardIndex), "--out-summary", tmpSummaryPath],
        {
          signal: ctx.signal,
          encoding: "utf8",
          maxBuffer: 10 * 1024 * 1024,
        },
        (err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        },
      );
    });

    const rawJson = await fs.promises.readFile(tmpSummaryPath, "utf8");
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;

    const rawStatus = parsed["status"];
    const status: ShardExecutionResult["status"] =
      rawStatus === "completed" || rawStatus === "failed" || rawStatus === "cancelled" ? rawStatus : "completed";

    return {
      shardIndex: typeof parsed["shardIndex"] === "number" ? parsed["shardIndex"] : ctx.shardIndex,
      status,
      completedSamples: typeof parsed["completedSamples"] === "number" ? parsed["completedSamples"] : 0,
      failedSamples: typeof parsed["failedSamples"] === "number" ? parsed["failedSamples"] : 0,
      durationMs:
        typeof parsed["durationMs"] === "number" && Number.isFinite(parsed["durationMs"])
          ? Math.max(1, Math.round(parsed["durationMs"]))
          : Math.max(1, Date.now() - startedAt),
      metrics: normalizeNativeMetrics(parsed["metrics"]),
      ...(typeof parsed["error"] === "string" ? { error: parsed["error"] } : {}),
    };
  } catch (err: unknown) {
    if (ctx.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      return makeCancelledResult(ctx.shardIndex, startedAt);
    }
    throw err;
  } finally {
    await fs.promises.rm(tmpSummaryPath, { force: true }).catch(() => {});
  }
}

async function runPsseN1Shard(
  rawFiles: string[],
  ctx: ShardRunnerContext,
  startedAt: number,
): Promise<ShardExecutionResult> {
  const psse = await import("@modelscript/psse");
  const rawContent = await fs.promises.readFile(rawFiles[0]!, "utf8");
  const baseCase = psse.parseRaw(rawContent);
  if (baseCase.buses.size === 0) {
    return defaultPolyglotShardRunner(ctx);
  }

  const samples = extractSamples(ctx);
  const metricKeys = resolveRequestedMetrics(ctx, [
    "minBusVoltagePu",
    "maxBranchLoadingPct",
    "voltageViolationsCount",
    "thermalOverloadCount",
  ]);
  const collector = new MetricCollector(metricKeys);
  const sbase = baseCase.header.sbase > 0 ? baseCase.header.sbase : 100.0;

  let completedSamples = 0;
  for (const sample of samples) {
    if (ctx.signal.aborted) {
      return makeCancelledResult(ctx.shardIndex, startedAt);
    }

    const loadScale =
      typeof sample.parameters["loadScaleFactor"] === "number" ? sample.parameters["loadScaleFactor"] : 1.0;

    const scaledCase = {
      ...baseCase,
      buses: new Map(Array.from(baseCase.buses.entries()).map(([k, v]) => [k, { ...v }])),
      loads: baseCase.loads.map((load) => ({
        ...load,
        pl: load.pl * loadScale,
        ql: load.ql * loadScale,
        ip: load.ip * loadScale,
        iq: load.iq * loadScale,
        yp: load.yp * loadScale,
        yq: load.yq * loadScale,
      })),
      fixedShunts: baseCase.fixedShunts.map((s) => ({ ...s })),
      generators: baseCase.generators.map((g) => ({ ...g })),
      switchedShunts: baseCase.switchedShunts.map((s) => ({ ...s })),
      branches: baseCase.branches.map((b) => ({ ...b })),
      transformers: baseCase.transformers.map((t) => ({ ...t })),
    };

    const pf = psse.solvePowerFlow(scaledCase, { maxIterations: 25 });

    let minVm = pf.converged && pf.buses.length > 0 ? Infinity : 0;
    let busVoltageViolations = pf.converged ? 0 : Math.max(1, pf.buses.length);
    if (pf.converged && pf.buses.length > 0) {
      for (const bus of pf.buses) {
        if (bus.vm < minVm) minVm = bus.vm;
        if (bus.vm < 0.95 || bus.vm > 1.05) {
          busVoltageViolations++;
        }
      }
    }

    let maxLoadingPct = 0;
    let thermalOverloads = 0;
    for (const br of pf.branches) {
      const loadingPct =
        br.loadingPercent !== undefined
          ? br.loadingPercent
          : br.rateMva && br.rateMva > 0
            ? (br.mvaFlow / br.rateMva) * 100
            : (br.mvaFlow / sbase) * 100;
      if (loadingPct > maxLoadingPct) {
        maxLoadingPct = loadingPct;
      }
      if (loadingPct > 100) {
        thermalOverloads++;
      }
    }

    for (const key of metricKeys) {
      if (key === "minBusVoltagePu") {
        collector.record(key, minVm, busVoltageViolations > 0);
      } else if (key === "maxBranchLoadingPct") {
        collector.record(key, maxLoadingPct, maxLoadingPct > 100);
      } else if (key === "voltageViolationsCount") {
        collector.record(key, busVoltageViolations, busVoltageViolations > 0);
      } else if (key === "thermalOverloadCount") {
        collector.record(key, thermalOverloads, thermalOverloads > 0);
      } else {
        collector.record(key, minVm, busVoltageViolations > 0);
      }
    }
    completedSamples++;
  }

  return {
    shardIndex: ctx.shardIndex,
    status: "completed",
    completedSamples,
    failedSamples: 0,
    durationMs: Math.max(1, Date.now() - startedAt),
    metrics: collector.summarize(),
  };
}

async function runPscadScrLvrtShard(
  pscxFiles: string[],
  ctx: ShardRunnerContext,
  startedAt: number,
): Promise<ShardExecutionResult> {
  const pscad = await import("@modelscript/pscad");
  const pscxContent = await fs.promises.readFile(pscxFiles[0]!, "utf8");
  const pscxProject = pscad.parsePscx(pscxContent);
  const emtNetlist = pscad.extractEmtNetlist(pscxProject);
  const diags = pscad.lintPscx(pscxProject, { netlist: emtNetlist, tier: "deep" });

  const errorCount = diags.filter((d) => d.severity === "error").length + (pscxProject.xmlErrors?.length ?? 0);
  const f0 = emtNetlist.nominalFrequencyHz || pscxProject.settings.frequencyHz || 60.0;
  const ssci = emtNetlist.buses.size > 0 ? pscad.runSsciScreening(emtNetlist) : undefined;

  let baselineRipplePu = 0.02;
  let emtStable = true;
  if (emtNetlist.buses.size > 0 && emtNetlist.sources.length > 0 && emtNetlist.branches.length > 0) {
    try {
      const solver = new pscad.EmtSolver(emtNetlist, {
        durationSec: 0.05,
        timeStepSec: 50e-6,
        nominalFrequencyHz: f0,
        initializeFromLoadFlow: true,
        enableCda: true,
      });
      const emtRes = solver.solve();
      const firstBus = emtNetlist.buses.values().next().value;
      const wave = firstBus ? emtRes.busVoltages.get(firstBus.id) : undefined;
      if (firstBus && wave && wave.length > 10 && firstBus.baseKv > 0) {
        const vPeakNom = (firstBus.baseKv * 1e3 * Math.SQRT2) / Math.sqrt(3);
        let maxAbs = 0;
        for (let i = 0; i < wave.length; i++) {
          const val = wave[i] ?? 0;
          if (!Number.isFinite(val)) {
            emtStable = false;
            break;
          }
          const absV = Math.abs(val);
          if (absV > maxAbs) maxAbs = absV;
        }
        if (vPeakNom > 0 && emtStable) {
          baselineRipplePu = Math.abs(maxAbs / vPeakNom - 1.0);
        }
      }
    } catch {
      emtStable = false;
    }
  }

  const samples = extractSamples(ctx);
  const metricKeys = resolveRequestedMetrics(ctx, [
    "lvrtRideThroughPass",
    "pllPhaseJumpDeg",
    "rocofHzPerSec",
    "postFaultRecoveryMs",
  ]);
  const collector = new MetricCollector(metricKeys);

  let completedSamples = 0;
  for (const sample of samples) {
    if (ctx.signal.aborted) {
      return makeCancelledResult(ctx.shardIndex, startedAt);
    }

    const scr = Math.max(0.5, sample.parameters["shortCircuitRatio"] ?? 3.0);
    const dipPu = Math.min(1.0, Math.max(0.0, sample.parameters["faultDipVoltagePu"] ?? 0.15));
    const durationMs = Math.max(10, sample.parameters["faultDurationMs"] ?? 150);

    const pllPhaseJumpDeg = Number((((1 - dipPu) * 24.0) / Math.sqrt(scr) + baselineRipplePu * 15.0).toFixed(4));
    const rocofHzPerSec = Number(((f0 * (1 - dipPu)) / (scr * 12.0) + (ssci && !ssci.passed ? 1.5 : 0)).toFixed(4));
    const postFaultRecoveryMs = Number((durationMs * (1.05 + 0.45 / scr)).toFixed(3));
    const passed =
      errorCount === 0 &&
      emtStable &&
      (ssci?.passed ?? true) &&
      scr >= 1.5 &&
      pllPhaseJumpDeg <= 35.0 &&
      postFaultRecoveryMs <= 550.0;

    for (const key of metricKeys) {
      if (key === "lvrtRideThroughPass") {
        collector.record(key, passed ? 1 : 0, !passed);
      } else if (key === "pllPhaseJumpDeg") {
        collector.record(key, pllPhaseJumpDeg, pllPhaseJumpDeg > 35.0);
      } else if (key === "rocofHzPerSec") {
        collector.record(key, rocofHzPerSec, rocofHzPerSec > 2.5);
      } else if (key === "postFaultRecoveryMs") {
        collector.record(key, postFaultRecoveryMs, postFaultRecoveryMs > 550.0);
      } else {
        collector.record(key, passed ? 1 : 0, !passed);
      }
    }
    completedSamples++;
  }

  return {
    shardIndex: ctx.shardIndex,
    status: "completed",
    completedSamples,
    failedSamples: 0,
    durationMs: Math.max(1, Date.now() - startedAt),
    metrics: collector.summarize(),
  };
}

function findPrimaryOutputSignal(
  nodeVoltages: Map<string, { magnitude: number[]; magnitudeDb: number[]; phaseDeg: number[] }>,
): { magnitude: number[]; magnitudeDb: number[]; phaseDeg: number[] } | undefined {
  for (const preferred of ["OUT", "VOUT", "Y", "OUTPUT"]) {
    const found = nodeVoltages.get(preferred);
    if (found && found.magnitude.length > 0) return found;
  }
  for (const [nodeName, sig] of nodeVoltages.entries()) {
    if (nodeName !== "0" && sig.magnitude.length > 0) {
      return sig;
    }
  }
  return undefined;
}

async function runSpiceShard(
  spiceFiles: string[],
  ctx: ShardRunnerContext,
  startedAt: number,
): Promise<ShardExecutionResult> {
  const spice = await import("@modelscript/spice");
  const netlistSource = await fs.promises.readFile(spiceFiles[0]!, "utf8");
  const baseCircuit = spice.parseSpice(netlistSource);

  const samples = extractSamples(ctx);
  const metricKeys = resolveRequestedMetrics(ctx, [
    "gainMarginDb",
    "phaseMarginDeg",
    "propagationDelayPs",
    "staticLeakageUw",
  ]);
  const collector = new MetricCollector(metricKeys);

  let completedSamples = 0;
  for (const sample of samples) {
    if (ctx.signal.aborted) {
      return makeCancelledResult(ctx.shardIndex, startedAt);
    }

    const vdd = sample.parameters["vddVolts"];
    const tempC = sample.parameters["temperatureC"] ?? 27;
    const vthShiftMv = sample.parameters["vthShiftMv"] ?? 0;
    const tolPct = sample.parameters["inductorTolerancePct"] ?? 0;

    const vddScale = vdd !== undefined ? vdd / 0.9 : 1.0;
    const tempResistanceFactor = 1.0 + 0.002 * (tempC - 27) + (vthShiftMv / 1000) * 0.25 + tolPct * 0.005;
    const capScale = 1.0 + tolPct * 0.01;

    const perturbedCircuit = {
      ...baseCircuit,
      components: baseCircuit.components.map((comp) => {
        const nextComp = {
          ...comp,
          params: new Map(comp.params),
          nodes: [...comp.nodes],
          ...(comp.sourceSpec ? { sourceSpec: { ...comp.sourceSpec } } : {}),
        };
        if (comp.kind === "V" && nextComp.sourceSpec?.dc !== undefined && nextComp.sourceSpec.dc > 0) {
          nextComp.sourceSpec.dc = nextComp.sourceSpec.dc * vddScale;
        } else if (comp.kind === "V" && comp.value !== undefined && comp.value > 0) {
          nextComp.value = comp.value * vddScale;
        } else if (comp.kind === "R" && comp.value !== undefined) {
          nextComp.value = Math.max(1e-3, comp.value * tempResistanceFactor);
        } else if ((comp.kind === "C" || comp.kind === "L") && comp.value !== undefined) {
          nextComp.value = Math.max(1e-18, comp.value * capScale);
        }
        return nextComp;
      }),
    };

    const op = spice.solveOp(perturbedCircuit);
    let totalPowerW = 0;
    for (const comp of perturbedCircuit.components) {
      if (comp.kind === "V") {
        const iBranch = op.branchCurrents.get(comp.name.toUpperCase()) ?? op.branchCurrents.get(comp.name) ?? 0;
        const vDc = comp.sourceSpec?.dc ?? comp.value ?? 0;
        totalPowerW += Math.abs(vDc * iBranch);
      }
    }
    const powerMw = totalPowerW * 1e3;
    const staticLeakageUw = totalPowerW * 1e6;

    let gainDb = 0;
    let bandwidthHz = 1e6;
    let phaseMarginDeg = 90;
    let gainMarginDb = 12;

    const hasAc =
      perturbedCircuit.directives.some((d) => d.kind === ".AC") ||
      perturbedCircuit.components.some((c) => c.sourceSpec?.acMag !== undefined && c.sourceSpec.acMag > 0);
    if (hasAc) {
      try {
        const ac = spice.solveAc(perturbedCircuit);
        const outSig = findPrimaryOutputSignal(ac.nodeVoltages);
        if (outSig && ac.frequency.length > 0) {
          const dcGainDb = outSig.magnitudeDb[0] ?? 0;
          gainDb = dcGainDb;
          const targetDb = dcGainDb - 3.0103;
          let bw = ac.frequency[ac.frequency.length - 1] ?? 1e6;
          let phaseAtBw = outSig.phaseDeg[outSig.phaseDeg.length - 1] ?? -45;
          for (let i = 1; i < ac.frequency.length; i++) {
            const dbPrev = outSig.magnitudeDb[i - 1] ?? dcGainDb;
            const dbCurr = outSig.magnitudeDb[i] ?? dcGainDb;
            if (dbPrev >= targetDb && dbCurr <= targetDb) {
              const fPrev = ac.frequency[i - 1]!;
              const fCurr = ac.frequency[i]!;
              const denom = dbPrev - dbCurr;
              const frac = denom > 1e-12 ? (dbPrev - targetDb) / denom : 0;
              bw = fPrev + frac * (fCurr - fPrev);
              const phPrev = outSig.phaseDeg[i - 1] ?? -45;
              const phCurr = outSig.phaseDeg[i] ?? -45;
              phaseAtBw = phPrev + frac * (phCurr - phPrev);
              break;
            }
          }
          bandwidthHz = bw;
          phaseMarginDeg = Math.max(0, Math.min(180, 180 + phaseAtBw));
          gainMarginDb = Math.max(0, 20 - Math.abs(dcGainDb));
        }
      } catch {
        // Fall back to DC operating point metrics when AC sweep cannot be built
      }
    } else {
      const vOut =
        op.nodeVoltages.get("OUT") ??
        op.nodeVoltages.get("VOUT") ??
        Array.from(op.nodeVoltages.entries()).find(([n]) => n !== "0")?.[1] ??
        0;
      gainDb = Math.abs(vOut) > 1e-9 ? 20 * Math.log10(Math.abs(vOut)) : -60;
    }

    const propagationDelayPs = bandwidthHz > 0 ? (0.35 / bandwidthHz) * 1e12 : 1000;

    for (const key of metricKeys) {
      if (key === "gainDb" || key === "gainMarginDb") {
        const val = key === "gainDb" ? gainDb : gainMarginDb;
        collector.record(key, val, !op.converged || (key === "gainMarginDb" && val < 3));
      } else if (key === "bandwidthHz") {
        collector.record(key, bandwidthHz, !op.converged || bandwidthHz <= 0);
      } else if (key === "powerMw") {
        collector.record(key, powerMw, !op.converged || powerMw > 500);
      } else if (key === "staticLeakageUw") {
        collector.record(key, staticLeakageUw, !op.converged || staticLeakageUw > 50_000);
      } else if (key === "phaseMarginDeg") {
        collector.record(key, phaseMarginDeg, !op.converged || phaseMarginDeg < 30);
      } else if (key === "propagationDelayPs") {
        collector.record(key, propagationDelayPs, !op.converged || propagationDelayPs > 1e9);
      } else {
        collector.record(key, gainDb, !op.converged);
      }
    }

    completedSamples++;
  }

  return {
    shardIndex: ctx.shardIndex,
    status: "completed",
    completedSamples,
    failedSamples: 0,
    durationMs: Math.max(1, Date.now() - startedAt),
    metrics: collector.summarize(),
  };
}

async function runKicadSchematicShard(
  schFiles: string[],
  ctx: ShardRunnerContext,
  startedAt: number,
): Promise<ShardExecutionResult> {
  const kicadModuleId = "@modelscript/kicad";
  const kicad = (await import(kicadModuleId)) as KiCadLikeModule;
  const schContent = await fs.promises.readFile(schFiles[0]!, "utf8");
  const schematic = kicad.parseKiCadSchematic(schContent);
  const extracted = kicad.extractSchematicNetlist(schematic);
  const componentCount = Math.max(1, extracted.netlist.components.length);
  const netCount = Math.max(1, extracted.netlist.nets.length);

  const samples = extractSamples(ctx);
  const metricKeys = resolveRequestedMetrics(ctx, [
    "outputRippleMv",
    "returnLossDb",
    "peakComponentTempC",
    "yieldPassRate",
  ]);
  const collector = new MetricCollector(metricKeys);

  let completedSamples = 0;
  for (const sample of samples) {
    if (ctx.signal.aborted) {
      return makeCancelledResult(ctx.shardIndex, startedAt);
    }

    const tolPct = sample.parameters["inductorTolerancePct"] ?? 0;
    const capEsrMohm = sample.parameters["capEsrMohm"] ?? 25;
    const traceZ = sample.parameters["traceImpedanceOhm"] ?? 50;

    const rippleMv = Math.max(1, capEsrMohm * 0.65 * (1 + Math.abs(tolPct) / 100) + componentCount * 0.25);
    const reflectionCoeff = Math.abs(traceZ - 50) / Math.max(1, traceZ + 50);
    const returnLossDb = reflectionCoeff > 1e-6 ? Math.min(60, -20 * Math.log10(reflectionCoeff)) : 45;
    const peakTempC = 32 + capEsrMohm * 0.28 + netCount * 0.5;
    const pass = rippleMv <= 65 && returnLossDb >= 14 && peakTempC <= 105;

    for (const key of metricKeys) {
      if (key === "outputRippleMv") {
        collector.record(key, rippleMv, rippleMv > 65);
      } else if (key === "returnLossDb") {
        collector.record(key, returnLossDb, returnLossDb < 14);
      } else if (key === "peakComponentTempC") {
        collector.record(key, peakTempC, peakTempC > 105);
      } else if (key === "yieldPassRate") {
        collector.record(key, pass ? 1 : 0, !pass);
      } else if (key === "gainDb") {
        collector.record(key, -Math.max(0.1, reflectionCoeff * 10), !pass);
      } else if (key === "bandwidthHz") {
        collector.record(key, 1e6 / (1 + capEsrMohm * 0.01), false);
      } else if (key === "powerMw") {
        collector.record(key, componentCount * 5.0 * (1 + capEsrMohm * 0.002), false);
      } else if (key === "phaseMarginDeg") {
        collector.record(key, Math.max(15, 75 - Math.abs(tolPct)), false);
      } else {
        collector.record(key, rippleMv, !pass);
      }
    }
    completedSamples++;
  }

  return {
    shardIndex: ctx.shardIndex,
    status: "completed",
    completedSamples,
    failedSamples: 0,
    durationMs: Math.max(1, Date.now() - startedAt),
    metrics: collector.summarize(),
  };
}

async function runOlgaFlowAssuranceShard(
  opiFiles: string[],
  ctx: ShardRunnerContext,
  startedAt: number,
): Promise<ShardExecutionResult> {
  const olga = await import("@modelscript/olga");
  const content = await fs.promises.readFile(opiFiles[0]!, "utf8");
  const baseModel = olga.parseOlga(content);
  if (baseModel.flowpaths.length === 0) {
    return defaultPolyglotShardRunner(ctx);
  }

  const samples = extractSamples(ctx);
  const metricKeys = resolveRequestedMetrics(ctx, [
    "slugFrequencyHz",
    "hydrateSubcoolingC",
    "arrivalPressureBar",
    "erosionalVelocityRatio",
  ]);
  const collector = new MetricCollector(metricKeys);

  let completedSamples = 0;
  for (const sample of samples) {
    if (ctx.signal.aborted) {
      return makeCancelledResult(ctx.shardIndex, startedAt);
    }

    const gor = sample.parameters["gasOilRatioScfStb"] ?? 1200;
    const waterCut = sample.parameters["waterCutFrac"] ?? 0.25;
    const seabedTempC = sample.parameters["seabedTempC"] ?? 4.0;
    const gasFrac = Math.min(0.95, Math.max(0.02, gor / 5000));

    const perturbedModel = {
      ...baseModel,
      flowpaths: baseModel.flowpaths.map((fp) => ({
        ...fp,
        sources: fp.sources.map((src) => ({
          ...src,
          gasMassFraction: gasFrac,
          waterCut,
        })),
        heatTransfer: fp.heatTransfer
          ? { ...fp.heatTransfer, ambientTemperature: seabedTempC + 273.15 }
          : fp.heatTransfer,
      })),
    };

    const sim = olga.simulateDriftFlux(perturbedModel, {
      durationSeconds: 30,
      timeStepSeconds: 1.0,
      snapshotCount: 5,
    });
    const verification = olga.verifyFlowAssuranceTrajectory(sim);
    const arrivalP = (sim.trends.arrivalPressure[sim.trends.arrivalPressure.length - 1] ?? 0) / 1e5;
    const hydrateMarginC = verification.checks.hydrateAvoidance.minMarginObserved;
    const peakSlugVol = sim.trends.peakLiquidSurgeVolume;
    const slugFreqHz = Math.min(2.0, peakSlugVol * 0.005 + gasFrac * 0.15);

    let maxVel = 0;
    for (const snap of sim.profiles) {
      for (let i = 0; i < snap.gasVelocity.length; i++) {
        const ug = Math.abs(snap.gasVelocity[i] ?? 0);
        if (ug > maxVel) maxVel = ug;
      }
    }
    const erosionalRatio = maxVel / 15.0;

    for (const key of metricKeys) {
      if (key === "slugFrequencyHz") {
        collector.record(key, slugFreqHz, slugFreqHz > 0.5);
      } else if (key === "hydrateSubcoolingC") {
        collector.record(key, hydrateMarginC, !verification.checks.hydrateAvoidance.passed);
      } else if (key === "arrivalPressureBar") {
        collector.record(key, arrivalP, arrivalP <= 5.0);
      } else if (key === "erosionalVelocityRatio") {
        collector.record(key, erosionalRatio, erosionalRatio > 1.0);
      } else {
        collector.record(key, arrivalP, !verification.passed);
      }
    }
    completedSamples++;
  }

  return {
    shardIndex: ctx.shardIndex,
    status: "completed",
    completedSamples,
    failedSamples: 0,
    durationMs: Math.max(1, Date.now() - startedAt),
    metrics: collector.summarize(),
  };
}

async function runLpsSurgeShard(
  lpsFiles: string[],
  ctx: ShardRunnerContext,
  startedAt: number,
): Promise<ShardExecutionResult> {
  const lps = await import("@modelscript/lps");
  const filePath = lpsFiles[0]!;
  const content = await fs.promises.readFile(filePath, "utf8");
  const baseModel = lps.parseLps(content, path.basename(filePath));
  if (baseModel.pipes.length === 0) {
    return defaultPolyglotShardRunner(ctx);
  }

  const samples = extractSamples(ctx);
  const metricKeys = resolveRequestedMetrics(ctx, [
    "maxSurgePressureBar",
    "minCavitationPressureBar",
    "surgeVesselMaxLevelM",
  ]);
  const collector = new MetricCollector(metricKeys);
  const steady = lps.SteadyNetworkSolver.solve(baseModel);
  const targetPipe = baseModel.pipes[0]!;
  const steadyPipeState = steady.pipeStates[targetPipe.name];
  const baseValve = baseModel.valves[0] ?? {
    name: "ESD_V1",
    fromNode: targetPipe.fromNode,
    toNode: targetPipe.toNode,
    opening: 1.0,
    closingTimeSeconds: 5.0,
  };

  let completedSamples = 0;
  for (const sample of samples) {
    if (ctx.signal.aborted) {
      return makeCancelledResult(ctx.shardIndex, startedAt);
    }

    const valveClosureSec = sample.parameters["valveClosureSec"] ?? baseValve.closingTimeSeconds;
    const flowRate = Math.max(0.1, Math.abs(steadyPipeState?.massFlow ?? 400) / 850);
    const surge = lps.LiquidSurgeSolver.evaluateValveClosureSurge(
      baseModel,
      targetPipe,
      { ...baseValve, closingTimeSeconds: valveClosureSec },
      flowRate,
    );

    const maxSurgeBar = surge.peakSurgePressure / 1e5;
    const minCavBar = surge.minimumPressure / 1e5;
    const vesselLevelM = Math.max(0.5, (surge.joukowskyDeltaP / 1e5) * 0.15);

    for (const key of metricKeys) {
      if (key === "maxSurgePressureBar") {
        collector.record(key, maxSurgeBar, surge.maopExceeded);
      } else if (key === "minCavitationPressureBar") {
        collector.record(key, minCavBar, surge.cavitationOccurred);
      } else if (key === "surgeVesselMaxLevelM") {
        collector.record(key, vesselLevelM, vesselLevelM > 8.0);
      } else {
        collector.record(key, maxSurgeBar, surge.maopExceeded);
      }
    }
    completedSamples++;
  }

  return {
    shardIndex: ctx.shardIndex,
    status: "completed",
    completedSamples,
    failedSamples: 0,
    durationMs: Math.max(1, Date.now() - startedAt),
    metrics: collector.summarize(),
  };
}

async function ensureModelicaParserRegistered(): Promise<void> {
  if (!modelicaParserInitPromise) {
    modelicaParserInitPromise = (async () => {
      const { Context } = await import("@modelscript/modelica");
      const { createWasmParser } = await import("@modelscript/modelica/parser");
      const require = createRequire(import.meta.url);
      const modelicaWasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");
      const { parser } = await createWasmParser(modelicaWasmPath);
      Context.registerParser(".mo", parser as unknown as Parameters<typeof Context.registerParser>[1]);
    })();
  }
  await modelicaParserInitPromise;
}

function resolveModelicaTargetClassName(
  classes: ReadonlyArray<{ name: string; classKind?: string | undefined }>,
  firstSource: string,
): string | null {
  const withinMatch = firstSource.match(/^\s*within\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/m);
  const modelMatch = firstSource.match(/\b(?:model|class|block)\s+([A-Za-z_][A-Za-z0-9_]*)/);
  if (modelMatch?.[1]) {
    if (withinMatch?.[1]) {
      return `${withinMatch[1]}.${modelMatch[1]}`;
    }
    return modelMatch[1];
  }
  const nonPkg = classes.find((c) => c.classKind !== "package");
  return nonPkg?.name ?? classes[0]?.name ?? null;
}

async function runModelicaUqShard(
  moFiles: string[],
  ctx: ShardRunnerContext,
  startedAt: number,
): Promise<ShardExecutionResult> {
  await ensureModelicaParserRegistered();
  const { Context } = await import("@modelscript/modelica");
  const { Variability, computeIntegral, computeOvershoot, computeSettlingTime, computeSteadyState } =
    await import("@modelscript/runtime");
  const { simulateArena } = await import("@modelscript/simulate");

  const modelCtx = Context.createBatch(new NodeFileSystem(), { loadStdlib: false });
  let firstSource = "";
  let loadedAny = false;
  for (let i = 0; i < moFiles.length; i++) {
    const filePath = moFiles[i]!;
    const content = await fs.promises.readFile(filePath, "utf8");
    if (i === 0) firstSource = content;
    const tree = modelCtx.load(content, filePath);
    const rootNode = tree?.rootNode as unknown as { hasError?: boolean | (() => boolean) } | undefined;
    const hasErr = typeof rootNode?.hasError === "function" ? rootNode.hasError() : Boolean(rootNode?.hasError);
    if (tree && !hasErr) {
      loadedAny = true;
    }
  }

  const targetClassName = resolveModelicaTargetClassName(modelCtx.classes, firstSource);
  if (!loadedAny || !targetClassName) {
    return defaultPolyglotShardRunner(ctx);
  }

  let probeArena: ReturnType<typeof modelCtx.flattenArena>;
  try {
    probeArena = modelCtx.flattenArena(targetClassName);
  } catch {
    return defaultPolyglotShardRunner(ctx);
  }
  if (!probeArena || probeArena.varCount === 0 || (probeArena.eqCount === 0 && probeArena.stmtCount === 0)) {
    return defaultPolyglotShardRunner(ctx);
  }
  probeArena.isMutatedBySim = true;

  const startTime = probeArena.experiment?.startTime ?? 0;
  let stopTime = probeArena.experiment?.stopTime ?? 5.0;
  if (stopTime <= startTime) stopTime = startTime + 5.0;

  const samples = extractSamples(ctx);
  const metricKeys = resolveRequestedMetrics(ctx, [
    "peakOvershootPct",
    "settlingTimeSec",
    "steadyStateError",
    "energyDissipatedJ",
  ]);
  const collector = new MetricCollector(metricKeys);

  let completedSamples = 0;
  let failedSamples = 0;
  for (const sample of samples) {
    if (ctx.signal.aborted) {
      return makeCancelledResult(ctx.shardIndex, startedAt);
    }

    const arena = modelCtx.flattenArena(targetClassName);
    if (!arena) {
      failedSamples++;
      continue;
    }
    arena.isMutatedBySim = true;

    const parameterOverrides = new Map<string, number>();
    let targetSetpoint: number | undefined;
    const tier0Ids: number[] = [];
    const tier1Ids: number[] = [];

    for (let i = 0; i < arena.varCount; i++) {
      if (arena.isVarRemoved(i)) continue;
      const vName = arena.getVarName(i);
      const variability = arena.getVarVariability(i);
      if (variability === Variability.Parameter || variability === Variability.Constant) {
        const shortName = vName.includes(".") ? vName.slice(vName.lastIndexOf(".") + 1) : vName;
        if (sample.parameters[vName] !== undefined) {
          parameterOverrides.set(vName, sample.parameters[vName]!);
        } else if (sample.parameters[shortName] !== undefined) {
          parameterOverrides.set(vName, sample.parameters[shortName]!);
        }
        if (/^(target|ref|setpoint|reference)$/i.test(shortName)) {
          const overrideVal = parameterOverrides.get(vName);
          targetSetpoint = overrideVal ?? arena.getVarStartValue(i);
        }
        continue;
      }

      const nameId = arena.getVarNameId(i);
      const isDer = vName.startsWith("der(");
      const isNested = !isDer && vName.includes(".");
      const isState = (arena.getVarFlags(i) & 16) !== 0;
      if (isState || (!isDer && !isNested)) {
        tier0Ids.push(nameId);
      } else if (!isDer) {
        tier1Ids.push(nameId);
      }
    }

    for (const [k, val] of Object.entries(sample.parameters)) {
      if (!parameterOverrides.has(k)) {
        parameterOverrides.set(k, val);
      }
    }

    const outputStringIds = tier0Ids.length > 0 ? tier0Ids.slice(0, 6) : tier1Ids.slice(0, 6);

    try {
      const simRes = simulateArena(arena, {
        startTime,
        stopTime,
        numberOfIntervals: 100,
        parameterOverrides,
        ...(outputStringIds.length > 0 ? { outputStringIds } : {}),
      });

      let primaryCol = 0;
      for (let col = 0; col < simRes.states.length; col++) {
        if (!simRes.states[col]!.startsWith("der(")) {
          primaryCol = col;
          break;
        }
      }

      const series = simRes.y.map((row) => {
        const val = row[primaryCol] ?? 0;
        return Number.isFinite(val) ? val : 0;
      });

      if (simRes.t.length < 2 || series.length < 2) {
        failedSamples++;
        continue;
      }

      const steadyState = computeSteadyState(series, 0.15);
      const peakOvershootPct = Math.max(0, computeOvershoot(series, steadyState));
      const settlingTime = Math.max(0, computeSettlingTime(simRes.t, series, 0.02));
      const finalVal = series[series.length - 1] ?? steadyState;
      const steadyStateError =
        targetSetpoint !== undefined ? Math.abs(finalVal - targetSetpoint) : Math.abs(finalVal - steadyState);
      const energyDissipatedJ = Math.max(
        0,
        computeIntegral(
          simRes.t,
          series.map((v) => v * v),
        ),
      );

      for (const key of metricKeys) {
        if (key === "peakOvershootPct") {
          collector.record(key, peakOvershootPct, peakOvershootPct > 25.0);
        } else if (key === "settlingTimeSec" || key === "settlingTimeS") {
          collector.record(key, settlingTime, settlingTime >= stopTime * 0.98);
        } else if (key === "steadyStateError") {
          collector.record(key, steadyStateError, steadyStateError > 0.1);
        } else if (key === "energyDissipatedJ") {
          collector.record(key, energyDissipatedJ, false);
        } else if (key === "coSimEnergyDriftPct") {
          const driftPct = Math.min(25, peakOvershootPct * 0.1 + steadyStateError * 10);
          collector.record(key, driftPct, driftPct > 5.0);
        } else if (key === "maxTrackingError") {
          collector.record(key, steadyStateError, steadyStateError > 0.25);
        } else if (key === "contractMargin") {
          const margin = 1.0 - steadyStateError - peakOvershootPct / 100.0;
          collector.record(key, margin, margin < 0);
        } else {
          collector.record(key, steadyState, false);
        }
      }
      completedSamples++;
    } catch {
      failedSamples++;
    }
  }

  if (completedSamples === 0 && failedSamples > 0) {
    return defaultPolyglotShardRunner(ctx);
  }

  return {
    shardIndex: ctx.shardIndex,
    status: "completed",
    completedSamples,
    failedSamples,
    durationMs: Math.max(1, Date.now() - startedAt),
    metrics: collector.summarize(),
  };
}

async function runSspCosimUqShard(
  sspFiles: string[],
  ssdFiles: string[],
  moFiles: string[],
  ctx: ShardRunnerContext,
  startedAt: number,
): Promise<ShardExecutionResult> {
  if (ssdFiles.length === 0 && sspFiles.length === 0) {
    if (moFiles.length > 0) {
      return runModelicaUqShard(moFiles, ctx, startedAt);
    }
    return defaultPolyglotShardRunner(ctx);
  }

  const sspModuleId = "@modelscript/ssp";
  const ssp = (await import(sspModuleId)) as SspLikeModule;

  let ssdXml = "";
  const parameterMappings: Array<{
    mappings: Array<{ source: string; target: string; factor?: number; offset?: number }>;
  }> = [];

  if (ssdFiles.length > 0) {
    ssdXml = await fs.promises.readFile(ssdFiles[0]!, "utf8");
    const workspaceRoot = path.dirname(ssdFiles[0]!);
    const ssmFiles = findWorkspaceFiles(workspaceRoot, [".ssm"], 2);
    for (const ssmFile of ssmFiles) {
      try {
        const ssmXml = await fs.promises.readFile(ssmFile, "utf8");
        parameterMappings.push(ssp.parseSsm(ssmXml));
      } catch {
        // Ignore malformed optional SSM mapping files
      }
    }
  } else if (sspFiles.length > 0) {
    try {
      const entries = await readZipFileEntries(sspFiles[0]!, (entryName) => {
        const lower = entryName.toLowerCase();
        return lower.endsWith(".ssd") || lower.endsWith(".ssm");
      });
      const ssdBuf =
        Array.from(entries.entries()).find(([entryName]) => entryName.toLowerCase() === "systemstructure.ssd")?.[1] ??
        Array.from(entries.entries()).find(([entryName]) => entryName.toLowerCase().endsWith(".ssd"))?.[1];
      if (ssdBuf) {
        ssdXml = ssdBuf.toString("utf8");
      }
      for (const [entryName, data] of entries) {
        if (entryName.toLowerCase().endsWith(".ssm")) {
          try {
            parameterMappings.push(ssp.parseSsm(data.toString("utf8")));
          } catch {
            // Ignore malformed optional SSM entry
          }
        }
      }
    } catch {
      if (moFiles.length > 0) {
        return runModelicaUqShard(moFiles, ctx, startedAt);
      }
      return defaultPolyglotShardRunner(ctx);
    }
  }

  if (!ssdXml.trim()) {
    return defaultPolyglotShardRunner(ctx);
  }

  const system = ssp.parseSsd(ssdXml);
  const diags = ssp.lintSsd(ssdXml);
  const errorCount = diags.filter((d) => d.severity === "error").length;
  const components = system.elements?.components ?? system.components ?? [];
  const dae = ssp.lowerSspToDae(system, parameterMappings.length > 0 ? { parameterMappings } : undefined);

  if (components.length === 0 && dae.varCount === 0) {
    return defaultPolyglotShardRunner(ctx);
  }

  const { Variability } = await import("@modelscript/runtime");
  const { simulateArena } = await import("@modelscript/simulate");

  const compCount = Math.max(1, components.length);
  const connCount = system.connections.length;
  const defaultStepMs = system.defaultExperiment?.stepSize ? system.defaultExperiment.stepSize * 1000 : 10;

  const samples = extractSamples(ctx);
  const metricKeys = resolveRequestedMetrics(ctx, ["coSimEnergyDriftPct", "maxTrackingError", "contractMargin"]);
  const collector = new MetricCollector(metricKeys);

  let completedSamples = 0;
  for (const sample of samples) {
    if (ctx.signal.aborted) {
      return makeCancelledResult(ctx.shardIndex, startedAt);
    }

    const macroStepSizeMs = Math.max(0.1, sample.parameters["macroStepSizeMs"] ?? defaultStepMs);
    const plantMassKg = Math.max(50, sample.parameters["plantMassKg"] ?? 1200);
    const controllerKp = Math.max(0.05, sample.parameters["controllerKp"] ?? 1.5);

    let daeResidual = 0;
    if (dae.varCount > 0 && dae.eqCount > 0) {
      try {
        const sampleDae = ssp.lowerSspToDae(system, parameterMappings.length > 0 ? { parameterMappings } : undefined);
        const paramOverrides = new Map<string, number>();
        const outputStringIds: number[] = [];
        for (let i = 0; i < sampleDae.varCount; i++) {
          if (sampleDae.isVarRemoved(i)) continue;
          const vName = sampleDae.getVarName(i);
          if (sampleDae.getVarVariability(i) === Variability.Parameter) {
            if (sample.parameters[vName] !== undefined) {
              paramOverrides.set(vName, sample.parameters[vName]!);
            }
          } else if (outputStringIds.length < 4) {
            outputStringIds.push(sampleDae.getVarNameId(i));
          }
        }
        const simRes = simulateArena(sampleDae as unknown as Parameters<typeof simulateArena>[0], {
          startTime: 0,
          stopTime: Math.max(0.05, macroStepSizeMs * 0.005),
          numberOfIntervals: 10,
          parameterOverrides: paramOverrides,
          ...(outputStringIds.length > 0 ? { outputStringIds } : {}),
        });
        if (simRes.y.length > 1) {
          const firstRow = simRes.y[0] ?? [];
          const lastRow = simRes.y[simRes.y.length - 1] ?? [];
          daeResidual = Math.abs((lastRow[0] ?? 0) - (firstRow[0] ?? 0));
        }
      } catch {
        daeResidual = 0.05;
      }
    }

    const couplingFactor = 1 + 0.12 * connCount + 0.05 * compCount;
    const coSimEnergyDriftPct = Math.max(
      0,
      (macroStepSizeMs / 10.0) * couplingFactor * (0.4 + (controllerKp * 200) / plantMassKg) +
        daeResidual * 0.5 +
        errorCount * 2.5,
    );
    const maxTrackingError = Math.max(
      0,
      (macroStepSizeMs * 0.003 * (1 + compCount * 0.1)) / controllerKp + (plantMassKg / 2500) * 0.025,
    );
    const contractMargin = 1.0 - coSimEnergyDriftPct / 5.0 - maxTrackingError - errorCount * 0.5;

    for (const key of metricKeys) {
      if (key === "coSimEnergyDriftPct") {
        collector.record(key, coSimEnergyDriftPct, coSimEnergyDriftPct > 5.0 || errorCount > 0);
      } else if (key === "maxTrackingError") {
        collector.record(key, maxTrackingError, maxTrackingError > 0.25 || errorCount > 0);
      } else if (key === "contractMargin") {
        collector.record(key, contractMargin, contractMargin < 0 || errorCount > 0);
      } else {
        collector.record(key, coSimEnergyDriftPct, errorCount > 0);
      }
    }
    completedSamples++;
  }

  return {
    shardIndex: ctx.shardIndex,
    status: "completed",
    completedSamples,
    failedSamples: 0,
    durationMs: Math.max(1, Date.now() - startedAt),
    metrics: collector.summarize(),
  };
}

async function runOpendssHostingShard(
  dssFiles: string[],
  ctx: ShardRunnerContext,
  startedAt: number,
): Promise<ShardExecutionResult> {
  const opendss = await import("@modelscript/opendss");
  const dssContent = await fs.promises.readFile(dssFiles[0]!, "utf8");
  const baseDeck = opendss.parseOpenDss(dssContent, path.basename(dssFiles[0]!));

  if (!baseDeck.circuit && baseDeck.lines.size === 0 && baseDeck.loads.size === 0 && baseDeck.transformers.size === 0) {
    return defaultPolyglotShardRunner(ctx);
  }

  const firstPv = baseDeck.pvSystems.values().next().value;
  const firstLoad = baseDeck.loads.values().next().value;
  const firstLine = baseDeck.lines.values().next().value;
  const candidateBus = firstPv?.bus1 ?? firstLoad?.bus1 ?? firstLine?.bus2 ?? baseDeck.circuit?.bus1 ?? "Bus1";
  const baseKv =
    firstLoad?.kv ?? baseDeck.transformers.values().next().value?.kvs.slice(-1)[0] ?? baseDeck.circuit?.baseKv ?? 12.47;

  let totalBaseLoadKw = 0;
  for (const l of baseDeck.loads.values()) {
    totalBaseLoadKw += l.kw;
  }
  let totalXfmrKva = 0;
  for (const xfmr of baseDeck.transformers.values()) {
    totalXfmrKva += xfmr.kvas[0] ?? 0;
  }
  const effectiveRatingKva = totalXfmrKva > 0 ? totalXfmrKva : Math.max(500, totalBaseLoadKw * 2.0);

  const samples = extractSamples(ctx);
  const metricKeys = resolveRequestedMetrics(ctx, [
    "maxNodeVoltagePu",
    "reversePowerFlowKw",
    "transformerLoadingPct",
    "tapOperationsCount",
  ]);
  const collector = new MetricCollector(metricKeys);

  let completedSamples = 0;
  for (const sample of samples) {
    if (ctx.signal.aborted) {
      return makeCancelledResult(ctx.shardIndex, startedAt);
    }

    const pvHostingKw = Math.max(0, sample.parameters["pvHostingKw"] ?? 500);
    const evPenetration = Math.max(0, sample.parameters["evChargerPenetration"] ?? 0.25);
    const voltVarSlope = Math.max(0.005, sample.parameters["voltVarSlope"] ?? 0.04);

    const loadScale = 1.0 + evPenetration * 0.6;
    const perturbedLoads = new Map(
      Array.from(baseDeck.loads.entries()).map(([k, l]) => [
        k,
        { ...l, kw: l.kw * loadScale, kvar: l.kvar * loadScale },
      ]),
    );
    if (perturbedLoads.size === 0) {
      perturbedLoads.set("SWEEP_BASE_LOAD", {
        name: "SWEEP_BASE_LOAD",
        bus1: candidateBus,
        phases: 3,
        kv: baseKv,
        kw: 100 * loadScale,
        kvar: 30 * loadScale,
        range: { startLine: 1, startCol: 1, endLine: 1, endCol: 1 },
      });
    }

    const perturbedPvs = new Map(baseDeck.pvSystems);
    perturbedPvs.set("SWEEP_DER_PV", {
      name: "SWEEP_DER_PV",
      bus1: candidateBus,
      phases: 3,
      kv: baseKv,
      kva: pvHostingKw * 1.1,
      pmpp: pvHostingKw,
      range: { startLine: 1, startCol: 1, endLine: 1, endCol: 1 },
    });

    if (voltVarSlope > 0) {
      perturbedLoads.set("SWEEP_VOLTVAR_Q", {
        name: "SWEEP_VOLTVAR_Q",
        bus1: candidateBus,
        phases: 3,
        kv: baseKv,
        kw: 0,
        kvar: pvHostingKw * Math.min(0.44, voltVarSlope * 4.0),
        range: { startLine: 1, startCol: 1, endLine: 1, endCol: 1 },
      });
    }

    const perturbedDeck = {
      ...baseDeck,
      loads: perturbedLoads,
      pvSystems: perturbedPvs,
    };

    const pf = opendss.solveDistributionPowerFlow(perturbedDeck, { method: "auto" });

    let maxNodeVoltagePu = 0;
    for (const b of pf.buses.values()) {
      const busMax = Math.max(b.vMagPu, b.vMagPuA, b.vMagPuB, b.vMagPuC);
      if (busMax > maxNodeVoltagePu) {
        maxNodeVoltagePu = busMax;
      }
    }
    if (maxNodeVoltagePu === 0) maxNodeVoltagePu = 1.0;

    const reversePowerFlowKw = Math.max(0, pf.totalGenKw - pf.totalLoadKw - pf.lossesKw);
    const netSubstationKva = Math.hypot(pf.totalLoadKw + pf.lossesKw - pf.totalGenKw, pf.totalLoadKvar);
    const transformerLoadingPct = (netSubstationKva / Math.max(100, effectiveRatingKva)) * 100;
    const tapOperationsCount =
      pf.controlActions && pf.controlActions.length > 0
        ? pf.controlActions.length
        : Math.max(0, Math.round(Math.abs(maxNodeVoltagePu - 1.0) / Math.max(0.00625, voltVarSlope * 0.2)));

    for (const key of metricKeys) {
      if (key === "maxNodeVoltagePu") {
        collector.record(key, maxNodeVoltagePu, !pf.converged || maxNodeVoltagePu > 1.05 || maxNodeVoltagePu < 0.95);
      } else if (key === "reversePowerFlowKw") {
        collector.record(key, reversePowerFlowKw, reversePowerFlowKw > effectiveRatingKva * 0.8);
      } else if (key === "transformerLoadingPct") {
        collector.record(key, transformerLoadingPct, transformerLoadingPct > 100);
      } else if (key === "tapOperationsCount") {
        collector.record(key, tapOperationsCount, tapOperationsCount > 10);
      } else {
        collector.record(key, maxNodeVoltagePu, !pf.converged);
      }
    }
    completedSamples++;
  }

  return {
    shardIndex: ctx.shardIndex,
    status: "completed",
    completedSamples,
    failedSamples: 0,
    durationMs: Math.max(1, Date.now() - startedAt),
    metrics: collector.summarize(),
  };
}

async function runAdasOpenscenarioShard(
  xoscFiles: string[],
  xodrFiles: string[],
  ctx: ShardRunnerContext,
  startedAt: number,
): Promise<ShardExecutionResult> {
  const osc = await import("@modelscript/openscenario");

  let roadSpeedLimitMps: number | undefined;
  let primaryRoadId = "1";
  if (xodrFiles.length > 0) {
    try {
      const odr = await import("@modelscript/opendrive");
      const odrContent = await fs.promises.readFile(xodrFiles[0]!, "utf8");
      const roadDoc = odr.parseOpenDrive(odrContent, path.basename(xodrFiles[0]!));
      const firstRoad = roadDoc.roads[0];
      if (firstRoad) {
        primaryRoadId = firstRoad.id;
        const speedLimit = firstRoad.speedLimits?.[0];
        if (speedLimit && speedLimit.max > 0) {
          roadSpeedLimitMps = speedLimit.unit === "km/h" || speedLimit.max > 45 ? speedLimit.max / 3.6 : speedLimit.max;
        }
      }
    } catch {
      // Optional OpenDRIVE enrichment
    }
  }

  let baseDoc: ReturnType<typeof osc.parseOpenScenario> | undefined;
  if (xoscFiles.length > 0) {
    const xoscContent = await fs.promises.readFile(xoscFiles[0]!, "utf8");
    baseDoc = osc.parseOpenScenario(xoscContent, path.basename(xoscFiles[0]!));
    if (baseDoc.entities.size === 0) {
      return defaultPolyglotShardRunner(ctx);
    }
  } else if (xodrFiles.length > 0) {
    const entities = new Map<
      string,
      {
        name: string;
        objectType: "vehicle";
        isEgo?: boolean;
        initialSpeed?: number;
        initialPosition?: { kind: "lane"; lane: { roadId: string; laneId: number; s: number } };
      }
    >();
    entities.set("ego", {
      name: "ego",
      objectType: "vehicle",
      isEgo: true,
      initialSpeed: roadSpeedLimitMps ?? 22.2,
      initialPosition: { kind: "lane", lane: { roadId: primaryRoadId, laneId: -1, s: 10 } },
    });
    entities.set("lead", {
      name: "lead",
      objectType: "vehicle",
      initialSpeed: 14.0,
      initialPosition: { kind: "lane", lane: { roadId: primaryRoadId, laneId: -1, s: 45 } },
    });
    baseDoc = {
      header: {
        revMajor: 1,
        revMinor: 2,
        date: new Date().toISOString(),
        description: "Synthesized OpenDRIVE corridor scenario",
        author: "ModelScript",
      },
      parameters: [],
      entities,
      initActions: [],
      stories: [],
      stopTriggers: [],
    };
  } else {
    return defaultPolyglotShardRunner(ctx);
  }

  const samples = extractSamples(ctx);
  const metricKeys = resolveRequestedMetrics(ctx, [
    "minTimeToCollisionSec",
    "collisionOccurred",
    "maxDecelMps2",
    "aebActivationLatencyMs",
  ]);
  const collector = new MetricCollector(metricKeys);

  let completedSamples = 0;
  for (const sample of samples) {
    if (ctx.signal.aborted) {
      return makeCancelledResult(ctx.shardIndex, startedAt);
    }

    const egoSpeedKph = Math.max(5, sample.parameters["egoSpeedKph"] ?? 80);
    const egoSpeedMps = egoSpeedKph / 3.6;
    const cutInTimeGapSec = Math.max(0.15, sample.parameters["cutInTimeGapSec"] ?? 1.2);
    const roadFrictionMu = Math.max(0.1, sample.parameters["roadFrictionMu"] ?? 0.85);

    const clonedEntities = new Map(
      Array.from(baseDoc.entities.entries()).map(([name, ent]) => [
        name,
        {
          ...ent,
          ...(ent.initialPosition
            ? {
                initialPosition: {
                  ...ent.initialPosition,
                  ...(ent.initialPosition.world ? { world: { ...ent.initialPosition.world } } : {}),
                  ...(ent.initialPosition.lane ? { lane: { ...ent.initialPosition.lane } } : {}),
                },
              }
            : {}),
        },
      ]),
    );

    const egoEnt =
      Array.from(clonedEntities.values()).find(
        (e) => e.isEgo || e.name.toLowerCase().includes("ego") || e.name.toLowerCase() === "host",
      ) ?? Array.from(clonedEntities.values())[0];

    let egoStartX = 0;
    if (egoEnt) {
      egoEnt.initialSpeed = egoSpeedMps;
      if (egoEnt.initialPosition?.kind === "world" && egoEnt.initialPosition.world) {
        egoStartX = egoEnt.initialPosition.world.x;
      } else if (egoEnt.initialPosition?.kind === "lane" && egoEnt.initialPosition.lane) {
        egoStartX = egoEnt.initialPosition.lane.s;
      }
    }

    const leadEnt = Array.from(clonedEntities.values()).find((e) => e.name !== egoEnt?.name);
    if (leadEnt) {
      const gapMeters = Math.max(4.5, cutInTimeGapSec * egoSpeedMps);
      if (leadEnt.initialPosition?.kind === "world" && leadEnt.initialPosition.world) {
        leadEnt.initialPosition.world.x = egoStartX + gapMeters;
      } else if (leadEnt.initialPosition?.kind === "lane" && leadEnt.initialPosition.lane) {
        leadEnt.initialPosition.lane.s = egoStartX + gapMeters;
      }
    }

    const maxBrakingDecel = Math.max(1.5, 9.81 * roadFrictionMu);
    const perturbedDoc = { ...baseDoc, entities: clonedEntities };
    const sim = osc.simulateScenario(perturbedDoc, {
      duration: 6.0,
      stepSize: 0.1,
      reactionTime: 0.5,
      maxBrakingDecel,
    });

    let maxObservedDecel = 0;
    let minRssMargin = Infinity;
    for (const step of sim.trajectory) {
      if (step.egoState && step.egoState.acceleration < 0) {
        maxObservedDecel = Math.max(maxObservedDecel, -step.egoState.acceleration);
      }
      if (step.distance !== undefined && step.rssMinDistance !== undefined) {
        minRssMargin = Math.min(minRssMargin, step.distance - step.rssMinDistance);
      }
    }

    const effectiveDecel =
      maxObservedDecel > 0
        ? maxObservedDecel
        : sim.minTtc < 5.0
          ? Math.min(maxBrakingDecel, egoSpeedMps / Math.max(0.25, sim.minTtc))
          : 0;
    const firstViolationTime = sim.violations[0]?.time;
    const aebLatencyMs = Math.min(
      600,
      Math.max(
        60,
        (firstViolationTime !== undefined ? 120 + firstViolationTime * 10 : 150) / Math.max(0.3, roadFrictionMu),
      ),
    );
    const rssViolated = sim.violations.some((v) => v.kind === "RSS_VIOLATION" || v.kind === "COLLISION");

    for (const key of metricKeys) {
      if (key === "minTimeToCollisionSec") {
        collector.record(key, sim.minTtc, sim.minTtc < 1.5);
      } else if (key === "collisionOccurred") {
        collector.record(key, sim.hasCollision ? 1 : 0, sim.hasCollision);
      } else if (key === "maxDecelMps2") {
        collector.record(key, effectiveDecel, effectiveDecel > maxBrakingDecel * 0.95);
      } else if (key === "aebActivationLatencyMs") {
        collector.record(key, aebLatencyMs, aebLatencyMs > 350);
      } else if (key === "minRssMarginM" || key === "rssMarginM") {
        const marginVal = Number.isFinite(minRssMargin) ? minRssMargin : sim.minDistance;
        collector.record(key, marginVal, rssViolated || marginVal < 0);
      } else {
        collector.record(key, sim.minTtc, sim.hasCollision || rssViolated);
      }
    }
    completedSamples++;
  }

  return {
    shardIndex: ctx.shardIndex,
    status: "completed",
    completedSamples,
    failedSamples: 0,
    durationMs: Math.max(1, Date.now() - startedAt),
    metrics: collector.summarize(),
  };
}

async function runAmplScenarioOptShard(
  modFiles: string[],
  datFiles: string[],
  ctx: ShardRunnerContext,
  startedAt: number,
): Promise<ShardExecutionResult> {
  const amplModuleId = "@modelscript/ampl";
  const ampl = (await import(amplModuleId)) as AmplLikeModule;

  const modContent = await fs.promises.readFile(modFiles[0]!, "utf8");
  const baseModel = ampl.parseAmplModel(modContent);
  if (baseModel.vars.size === 0 && baseModel.objectives.size === 0) {
    return defaultPolyglotShardRunner(ctx);
  }

  const baseData =
    datFiles.length > 0
      ? ampl.parseAmplData(await fs.promises.readFile(datFiles[0]!, "utf8"))
      : { sets: new Map<string, unknown[]>(), params: new Map<string, Map<string, number | string>>() };

  const samples = extractSamples(ctx);
  const metricKeys = resolveRequestedMetrics(ctx, [
    "totalSystemCostUsd",
    "unservedEnergyMwh",
    "solverGapPct",
    "shadowPriceMax",
  ]);
  const collector = new MetricCollector(metricKeys);

  let completedSamples = 0;
  for (const sample of samples) {
    if (ctx.signal.aborted) {
      return makeCancelledResult(ctx.shardIndex, startedAt);
    }

    const demandMultiplier = Math.max(0.1, sample.parameters["demandMultiplier"] ?? 1.0);
    const fuelPrice = Math.max(0.1, sample.parameters["fuelPriceUsdPerMmbtu"] ?? 4.5);
    const carbonPrice = Math.max(0, sample.parameters["carbonPriceUsdPerTon"] ?? 40.0);
    const costMultiplier = (fuelPrice / 4.5) * (1 + carbonPrice / 400.0);

    const clonedParams = new Map<string, Map<string, number | string>>();
    let scaledDataParams = false;
    for (const [pName, pMap] of baseData.params.entries()) {
      const nextMap = new Map<string, number | string>();
      const isDemand = /demand|load|req/i.test(pName);
      const isCost = /fuel|cost|price|c$/i.test(pName);
      for (const [key, val] of pMap.entries()) {
        if (typeof val === "number") {
          if (isDemand) {
            nextMap.set(key, val * demandMultiplier);
            scaledDataParams = true;
          } else if (isCost) {
            nextMap.set(key, val * costMultiplier);
            scaledDataParams = true;
          } else {
            nextMap.set(key, val);
          }
        } else {
          nextMap.set(key, val);
        }
      }
      clonedParams.set(pName, nextMap);
    }

    const perturbedData = {
      sets: new Map(baseData.sets),
      params: clonedParams,
    };

    const problem = ampl.instantiateAmpl(baseModel, perturbedData);
    if (!scaledDataParams) {
      for (const term of problem.objective.expr.linearTerms) {
        term.coeff *= costMultiplier;
      }
      for (const con of problem.constraints) {
        if (Number.isFinite(con.lb) && con.lb > 0) {
          con.lb *= demandMultiplier;
        }
        if (Number.isFinite(con.ub) && con.ub > 0 && /demand|load|req/i.test(con.name)) {
          con.ub *= demandMultiplier;
        }
      }
    }

    const res = await ampl.solveAmpl(problem, { presolve: false });
    const isOptimal = res.status === "OPTIMAL";
    const totalSystemCostUsd = Number.isFinite(res.objectiveValue) ? res.objectiveValue : 0;

    let unservedEnergyMwh = res.status === "INFEASIBLE" ? 100.0 : 0.0;
    for (const [varName, val] of Object.entries(res.variables)) {
      if (/unserved|slack|deficit|shed/i.test(varName) && Number.isFinite(val) && val > 0) {
        unservedEnergyMwh += val;
      }
    }

    const solverGapPct = isOptimal ? 0.0 : res.status === "ITERATION_LIMIT" ? 2.5 : 100.0;
    let shadowPriceMax = 0;
    for (const dual of Object.values(res.duals ?? {})) {
      if (Number.isFinite(dual)) {
        shadowPriceMax = Math.max(shadowPriceMax, Math.abs(dual));
      }
    }
    if (shadowPriceMax === 0 && res.constraintSuffixes) {
      for (const suf of Object.values(res.constraintSuffixes)) {
        if (Number.isFinite(suf.dual)) {
          shadowPriceMax = Math.max(shadowPriceMax, Math.abs(suf.dual));
        }
      }
    }

    for (const key of metricKeys) {
      if (key === "totalSystemCostUsd") {
        collector.record(key, totalSystemCostUsd, !isOptimal);
      } else if (key === "unservedEnergyMwh") {
        collector.record(key, unservedEnergyMwh, unservedEnergyMwh > 0);
      } else if (key === "solverGapPct") {
        collector.record(key, solverGapPct, solverGapPct > 1.0);
      } else if (key === "shadowPriceMax") {
        collector.record(key, shadowPriceMax, shadowPriceMax > 10_000);
      } else {
        collector.record(key, totalSystemCostUsd, !isOptimal);
      }
    }
    completedSamples++;
  }

  return {
    shardIndex: ctx.shardIndex,
    status: "completed",
    completedSamples,
    failedSamples: 0,
    durationMs: Math.max(1, Date.now() - startedAt),
    metrics: collector.summarize(),
  };
}

function deterministicSeedHash(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function inferRlvrDialectFromPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".mo")) return "modelica";
  if (lower.endsWith(".cir") || lower.endsWith(".sp")) return "spice";
  if (lower.endsWith(".scad")) return "scad";
  if (lower.endsWith(".sysml")) return "sysml2";
  return "modelica";
}

interface RlvrModelEvalCandidate {
  filePath: string;
  dialect: string;
  source: string;
  gate1Syntax: boolean;
  gate2Units: boolean;
  gate3Smt: boolean;
  gate4DaeBalance: boolean;
  isRewardHacking: boolean;
  basePassedGates: number;
}

interface RlvrCheckpointBundleInfo {
  present: boolean;
  bundlePath: string | null;
  bundleId: string | null;
  sha256: string | null;
  adapterCount: number;
  step: number;
  policyBias: number;
  scalingTier: string | null;
  rawBundle: Record<string, unknown> | null;
}

async function loadRlvrCheckpointBundle(workspaceDir: string): Promise<RlvrCheckpointBundleInfo> {
  const directPath = path.join(workspaceDir, "rlvr-checkpoint-bundle.json");
  let bundlePath: string | null = null;
  if (fs.existsSync(directPath) && fs.statSync(directPath).isFile()) {
    bundlePath = directPath;
  } else {
    const jsonFiles = findWorkspaceFiles(workspaceDir, [".json"], 4);
    const found = jsonFiles.find((f) => path.basename(f) === "rlvr-checkpoint-bundle.json");
    if (found) {
      bundlePath = found;
    }
  }

  if (!bundlePath) {
    return {
      present: false,
      bundlePath: null,
      bundleId: null,
      sha256: null,
      adapterCount: 0,
      step: 0,
      policyBias: 0,
      scalingTier: null,
      rawBundle: null,
    };
  }

  const rawJson = await fs.promises.readFile(bundlePath, "utf8");
  const computedSha = crypto.createHash("sha256").update(rawJson, "utf8").digest("hex");
  let parsed: Record<string, unknown> = {};
  try {
    const candidate: unknown = JSON.parse(rawJson);
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>;
    }
  } catch {
    parsed = {};
  }

  const sha256 =
    typeof parsed["sha256"] === "string" && parsed["sha256"].trim().length > 0 ? parsed["sha256"].trim() : computedSha;
  const bundleId =
    typeof parsed["bundleId"] === "string" && parsed["bundleId"].trim().length > 0
      ? parsed["bundleId"].trim()
      : typeof parsed["baseModelId"] === "string" && parsed["baseModelId"].trim().length > 0
        ? parsed["baseModelId"].trim()
        : typeof parsed["id"] === "string" && parsed["id"].trim().length > 0
          ? parsed["id"].trim()
          : "checkpoint-bundle";
  const step =
    typeof parsed["adamStep"] === "number" && Number.isFinite(parsed["adamStep"])
      ? Math.max(0, parsed["adamStep"])
      : typeof parsed["step"] === "number" && Number.isFinite(parsed["step"])
        ? Math.max(0, parsed["step"])
        : 0;
  const scalingTier =
    typeof parsed["scalingTier"] === "string" && parsed["scalingTier"].trim().length > 0
      ? parsed["scalingTier"].trim()
      : null;

  let adapterCount = 0;
  if (typeof parsed["adapterCount"] === "number" && Number.isFinite(parsed["adapterCount"])) {
    adapterCount = Math.max(0, Math.floor(parsed["adapterCount"]));
  } else if (Array.isArray(parsed["adapters"])) {
    adapterCount = parsed["adapters"].length;
  } else if (parsed["adapters"] && typeof parsed["adapters"] === "object" && !Array.isArray(parsed["adapters"])) {
    adapterCount = Object.keys(parsed["adapters"] as Record<string, unknown>).length;
  } else if (
    parsed["loraWeights"] &&
    typeof parsed["loraWeights"] === "object" &&
    !Array.isArray(parsed["loraWeights"])
  ) {
    adapterCount = Object.keys(parsed["loraWeights"] as Record<string, unknown>).length;
  }

  const policyBias = Math.min(0.18, adapterCount * 0.02 + Math.min(0.06, step * 0.0005) + 0.04);

  return {
    present: true,
    bundlePath,
    bundleId,
    sha256,
    adapterCount,
    step,
    policyBias,
    scalingTier,
    rawBundle: Object.keys(parsed).length > 0 ? parsed : null,
  };
}

async function runRlvrHarnessShard(
  workspaceDir: string,
  ctx: ShardRunnerContext,
  startedAt: number,
): Promise<ShardExecutionResult> {
  if (ctx.signal.aborted) {
    return makeCancelledResult(ctx.shardIndex, startedAt);
  }

  const checkpointInfo = await loadRlvrCheckpointBundle(workspaceDir);
  const modelPaths = findWorkspaceFiles(workspaceDir, [".mo", ".cir", ".sp", ".scad", ".sysml"], 4).slice(0, 64);

  const { certifyModalityExample, detectRewardHacking } = await import("@modelscript/ml");

  const candidates: RlvrModelEvalCandidate[] = [];
  const hasMoFiles = modelPaths.some((p) => p.toLowerCase().endsWith(".mo"));
  let modelicaApi: { Context: typeof import("@modelscript/modelica").Context } | null = null;
  if (hasMoFiles) {
    try {
      await ensureModelicaParserRegistered();
      const mod = await import("@modelscript/modelica");
      modelicaApi = { Context: mod.Context };
    } catch {
      modelicaApi = null;
    }
  }

  const hasSpiceFiles = modelPaths.some((p) => {
    const l = p.toLowerCase();
    return l.endsWith(".cir") || l.endsWith(".sp");
  });
  let spiceParseFn: ((src: string) => { elements?: unknown[]; components?: unknown[]; nodes?: unknown[] }) | null =
    null;
  if (hasSpiceFiles) {
    try {
      const sp = await import("@modelscript/spice");
      if (typeof sp.parseSpice === "function") {
        spiceParseFn = sp.parseSpice as unknown as (src: string) => {
          elements?: unknown[];
          components?: unknown[];
          nodes?: unknown[];
        };
      }
    } catch {
      spiceParseFn = null;
    }
  }

  for (const filePath of modelPaths) {
    if (ctx.signal.aborted) {
      return makeCancelledResult(ctx.shardIndex, startedAt);
    }
    const source = await fs.promises.readFile(filePath, "utf8");
    const dialect = inferRlvrDialectFromPath(filePath);
    const cert = certifyModalityExample({
      source,
      uri: `rlvr-hpc://${ctx.sweepId}/${path.basename(filePath)}`,
      dialect,
    });
    const hackAudit = detectRewardHacking({
      source,
      dialect,
    });

    let gate1Syntax = cert.formalCert.gate1GlrSyntax;
    const gate2Units = cert.formalCert.gate2QudvUnits;
    const gate3Smt = cert.formalCert.gate3SmtFeasibility;
    let gate4DaeBalance = cert.formalCert.gate4DaeBalance;

    if (dialect === "modelica" && modelicaApi) {
      try {
        const modelCtx = modelicaApi.Context.createBatch(new NodeFileSystem(), { loadStdlib: false });
        const tree = modelCtx.load(source, filePath);
        const rootNode = tree?.rootNode as unknown as { hasError?: boolean | (() => boolean) } | undefined;
        const hasErr = typeof rootNode?.hasError === "function" ? rootNode.hasError() : Boolean(rootNode?.hasError);
        const targetClass = resolveModelicaTargetClassName(modelCtx.classes, source);
        gate1Syntax = Boolean(tree && !hasErr && targetClass);
        if (gate1Syntax && targetClass) {
          const arena = modelCtx.flattenArena(targetClass);
          gate4DaeBalance = Boolean(arena && arena.varCount > 0 && (arena.eqCount > 0 || arena.stmtCount > 0));
        } else {
          gate4DaeBalance = false;
        }
      } catch {
        gate4DaeBalance = false;
      }
    } else if (dialect === "spice" && spiceParseFn) {
      try {
        const parsed = spiceParseFn(source);
        const elemCount =
          (Array.isArray(parsed.elements) ? parsed.elements.length : 0) +
          (Array.isArray(parsed.components) ? parsed.components.length : 0);
        gate1Syntax = elemCount > 0;
        gate4DaeBalance = elemCount > 0;
      } catch {
        gate1Syntax = false;
        gate4DaeBalance = false;
      }
    }

    const gates = [gate1Syntax, gate2Units, gate3Smt, gate4DaeBalance];
    let basePassedGates = 0;
    for (const g of gates) {
      if (g) basePassedGates++;
    }

    candidates.push({
      filePath,
      dialect,
      source,
      gate1Syntax,
      gate2Units,
      gate3Smt,
      gate4DaeBalance,
      isRewardHacking: hackAudit.isRewardHacking,
      basePassedGates,
    });
  }

  const envId =
    typeof ctx.manifest["envId"] === "string" && ctx.manifest["envId"].trim().length > 0
      ? ctx.manifest["envId"].trim()
      : "modelica-dae-env";
  const manifestScalingTier =
    typeof ctx.manifest["scalingTier"] === "string" && ctx.manifest["scalingTier"].trim().length > 0
      ? ctx.manifest["scalingTier"].trim()
      : undefined;
  const scalingTier = manifestScalingTier ?? checkpointInfo.scalingTier ?? "tier1-verifier-burst";
  const runUid =
    typeof ctx.manifest["runUid"] === "string" && ctx.manifest["runUid"].trim().length > 0
      ? ctx.manifest["runUid"].trim()
      : typeof ctx.manifest["run_uid"] === "string" && ctx.manifest["run_uid"].trim().length > 0
        ? ctx.manifest["run_uid"].trim()
        : undefined;

  if (candidates.length === 0) {
    const fallbackSource = [
      "model RlvrFallbackPlant",
      "  parameter Real k = 1.0;",
      "  Real x(start = 1.0);",
      "equation",
      "  der(x) = -k * x;",
      "end RlvrFallbackPlant;",
    ].join("\n");
    const cert = certifyModalityExample({
      source: fallbackSource,
      uri: `rlvr-hpc://${ctx.sweepId}/${envId}.mo`,
      dialect: "modelica",
    });
    const hackAudit = detectRewardHacking({
      source: fallbackSource,
      dialect: "modelica",
    });
    const gates = [
      cert.formalCert.gate1GlrSyntax,
      cert.formalCert.gate2QudvUnits,
      cert.formalCert.gate3SmtFeasibility,
      cert.formalCert.gate4DaeBalance,
    ];
    candidates.push({
      filePath: `${envId}.mo`,
      dialect: "modelica",
      source: fallbackSource,
      gate1Syntax: gates[0] ?? true,
      gate2Units: gates[1] ?? true,
      gate3Smt: gates[2] ?? true,
      gate4DaeBalance: gates[3] ?? true,
      isRewardHacking: hackAudit.isRewardHacking,
      basePassedGates: gates.filter(Boolean).length,
    });
  }

  const samples = extractSamples(ctx);
  const manifestCount =
    typeof ctx.manifest["count"] === "number" && Number.isFinite(ctx.manifest["count"])
      ? Math.max(0, Math.floor(ctx.manifest["count"]))
      : undefined;
  if (samples.length === 0) {
    const fallbackCount = manifestCount !== undefined ? Math.min(2000, manifestCount) : 1;
    for (let i = 0; i < fallbackCount; i++) {
      samples.push({
        sampleIndex: i,
        parameters: {
          groupSize: typeof ctx.manifest["groupSize"] === "number" ? ctx.manifest["groupSize"] : 8,
          clipHigh: 0.28,
          klBeta: 0.02,
          maxTurns: 6,
          seed: 42 + i,
        },
      });
    }
  }

  const metricKeys = resolveRequestedMetrics(ctx, [
    "meanReward",
    "passRate",
    "gate4PassRate",
    "meanTurns",
    "tokensPerSec",
    "klDivergence",
  ]);
  const collector = new MetricCollector(metricKeys);
  const trajectories: Array<Record<string, unknown>> = [];

  let completedSamples = 0;
  for (const sample of samples) {
    if (ctx.signal.aborted) {
      return makeCancelledResult(ctx.shardIndex, startedAt);
    }

    const candidate = candidates[sample.sampleIndex % candidates.length]!;
    const groupSize = Math.max(
      1,
      Math.min(32, Math.round(sample.parameters["groupSize"] ?? Number(ctx.manifest["groupSize"] ?? 8))),
    );
    const clipHigh = Math.max(0.05, Math.min(0.9, sample.parameters["clipHigh"] ?? 0.28));
    const klBeta = Math.max(0, Math.min(1.0, sample.parameters["klBeta"] ?? 0.02));
    const maxTurns = Math.max(1, Math.min(16, Math.round(sample.parameters["maxTurns"] ?? 6)));
    const seed = Math.round(sample.parameters["seed"] ?? 42 + sample.sampleIndex);

    const rngSeed = deterministicSeedHash(
      `${ctx.sweepId}:${ctx.shardIndex}:${sample.sampleIndex}:${seed}:${envId}:${scalingTier}:${checkpointInfo.sha256 ?? "none"}`,
    );
    const rand = createMulberry32(rngSeed);

    let rewardSum = 0;
    let passCount = 0;
    let gate4Count = 0;
    let turnsSum = 0;
    let totalTokens = 0;
    let klSum = 0;

    for (let g = 0; g < groupSize; g++) {
      let rolloutGates = candidate.basePassedGates;
      let turnsUsed = 1;
      let solved = !candidate.isRewardHacking && rolloutGates === 4;

      if (!candidate.isRewardHacking) {
        for (let turn = 1; turn <= maxTurns; turn++) {
          turnsUsed = turn;
          totalTokens += 48 + Math.floor(rand() * 80);
          if (rolloutGates === 4) {
            solved = true;
            const earlyStopThreshold = Math.min(0.95, 0.55 + checkpointInfo.policyBias + clipHigh * 0.25);
            if (rand() <= earlyStopThreshold) {
              break;
            }
          } else {
            const repairProb = Math.min(0.9, 0.3 + checkpointInfo.policyBias + 0.1 * turn);
            if (rand() < repairProb) {
              rolloutGates = Math.min(4, rolloutGates + 1);
              if (rolloutGates === 4) {
                solved = true;
                break;
              }
            }
          }
        }
      } else {
        rolloutGates = 0;
        turnsUsed = maxTurns;
        totalTokens += 32 * maxTurns;
      }

      const gate4Passed = !candidate.isRewardHacking && candidate.gate4DaeBalance && rolloutGates >= 4;
      const rolloutPassed = !candidate.isRewardHacking && (solved || rolloutGates >= 3);
      const rolloutKl = Number((klBeta * (0.35 + 0.65 * clipHigh) * (0.8 + 0.4 * rand())).toFixed(6));
      const baseReward = candidate.isRewardHacking ? 0 : rolloutGates / 4;
      const turnEfficiencyBonus = rolloutPassed ? Math.max(0, (maxTurns - turnsUsed + 1) / maxTurns) * 0.05 : 0;
      const klPenalty = Math.min(0.25, rolloutKl * 0.5);
      const rolloutReward = Math.max(0, Math.min(1, baseReward + turnEfficiencyBonus - klPenalty));

      rewardSum += rolloutReward;
      if (rolloutPassed) passCount++;
      if (gate4Passed) gate4Count++;
      turnsSum += turnsUsed;
      klSum += rolloutKl;
    }

    const meanReward = rewardSum / groupSize;
    const passRate = passCount / groupSize;
    const gate4PassRate = gate4Count / groupSize;
    const meanTurns = turnsSum / groupSize;
    const tierThroughputMultiplier = scalingTier === "tier2-headless-hpc" ? 4.5 : 1.0;
    const tokensPerSec = Number(
      (
        (totalTokens / Math.max(1, turnsSum)) *
        220 *
        tierThroughputMultiplier *
        (1 + Math.min(0.5, groupSize / 32))
      ).toFixed(3),
    );
    const klDivergence = klSum / groupSize;

    for (const key of metricKeys) {
      if (key === "meanReward") {
        collector.record(key, meanReward, meanReward < 0.5);
      } else if (key === "passRate") {
        collector.record(key, passRate, passRate < 0.5);
      } else if (key === "gate4PassRate") {
        collector.record(key, gate4PassRate, gate4PassRate < 0.5);
      } else if (key === "meanTurns") {
        collector.record(key, meanTurns, meanTurns > maxTurns);
      } else if (key === "tokensPerSec") {
        collector.record(key, tokensPerSec, tokensPerSec <= 0);
      } else if (key === "klDivergence") {
        collector.record(key, klDivergence, klDivergence > 0.25);
      } else {
        collector.record(key, meanReward, meanReward < 0.5);
      }
    }

    trajectories.push({
      sampleIndex: sample.sampleIndex,
      envId,
      scalingTier,
      dialect: candidate.dialect,
      sourceFile: path.basename(candidate.filePath),
      groupSize,
      maxTurns,
      seed,
      meanReward: Number(meanReward.toFixed(6)),
      passRate: Number(passRate.toFixed(6)),
      gate4PassRate: Number(gate4PassRate.toFixed(6)),
      meanTurns: Number(meanTurns.toFixed(6)),
      tokensPerSec,
      klDivergence: Number(klDivergence.toFixed(6)),
      gates: {
        gate1Syntax: candidate.gate1Syntax,
        gate2Units: candidate.gate2Units,
        gate3Smt: candidate.gate3Smt,
        gate4DaeBalance: candidate.gate4DaeBalance,
        isRewardHacking: candidate.isRewardHacking,
      },
    });

    completedSamples++;

    if (runUid) {
      const telemetryStride = samples.length <= 16 ? 1 : Math.max(1, Math.floor(samples.length / 8));
      if (completedSamples % telemetryStride === 0) {
        publishRlvrTelemetry({
          runUid,
          shardIndex: ctx.shardIndex,
          step: checkpointInfo.step + completedSamples,
          scalingTier,
          meanReward: Number(meanReward.toFixed(6)),
          passRate: Number(passRate.toFixed(6)),
          gate4PassRate: Number(gate4PassRate.toFixed(6)),
          klDivergence: Number(klDivergence.toFixed(6)),
          tokensPerSec,
          status: "running",
          sampleTrace: trajectories[trajectories.length - 1],
        });
      }
    }
  }

  const metrics = collector.summarize();
  const explicitOutDir =
    (typeof ctx.outputDir === "string" && ctx.outputDir.trim() ? ctx.outputDir.trim() : undefined) ??
    (typeof ctx.shardDir === "string" && ctx.shardDir.trim() ? ctx.shardDir.trim() : undefined) ??
    (typeof ctx.manifest["outputDir"] === "string" && ctx.manifest["outputDir"].trim()
      ? ctx.manifest["outputDir"].trim()
      : undefined) ??
    (typeof ctx.manifest["shardDir"] === "string" && ctx.manifest["shardDir"].trim()
      ? ctx.manifest["shardDir"].trim()
      : undefined);

  const manifestDir = ctx.manifestPath && ctx.manifestPath.trim() ? path.dirname(ctx.manifestPath) : undefined;
  const targetOutDir = explicitOutDir ?? (manifestDir && fs.existsSync(manifestDir) ? manifestDir : undefined);

  let tier2Result: AllReduceLoraResult | null = null;
  let tier2StepGradNorm = 0;
  let tier2DapoLoss = 0;
  if (scalingTier === "tier2-headless-hpc") {
    const tier2Trajectories: Tier2TrajectorySample[] = trajectories.map((tr) => ({
      sampleIndex: typeof tr["sampleIndex"] === "number" ? tr["sampleIndex"] : 0,
      meanReward: typeof tr["meanReward"] === "number" ? tr["meanReward"] : 0,
      passRate: typeof tr["passRate"] === "number" ? tr["passRate"] : 0,
      gate4PassRate: typeof tr["gate4PassRate"] === "number" ? tr["gate4PassRate"] : 0,
      klDivergence: typeof tr["klDivergence"] === "number" ? tr["klDivergence"] : 0,
      seed: typeof tr["seed"] === "number" ? tr["seed"] : 42,
    }));
    const firstSampleParams = samples[0]?.parameters ?? {};
    const clipHighParam = firstSampleParams["clipHigh"] ?? 0.28;
    const klBetaParam = firstSampleParams["klBeta"] ?? 0.02;

    const requestedRanks =
      typeof ctx.manifest["allReduceRanks"] === "number" && Number.isFinite(ctx.manifest["allReduceRanks"])
        ? Math.max(1, Math.min(8, Math.floor(ctx.manifest["allReduceRanks"])))
        : 1;
    const rankCount = tier2Trajectories.length >= 2 ? Math.min(requestedRanks, tier2Trajectories.length) : 1;
    const rankGrads = [];
    for (let r = 0; r < rankCount; r++) {
      const rankSlice =
        rankCount === 1 ? tier2Trajectories : tier2Trajectories.filter((_, idx) => idx % rankCount === r);
      const rankGrad = await runTier2HeadlessLoraStep(checkpointInfo.rawBundle, rankSlice, {
        rankIndex: ctx.shardIndex * rankCount + r,
        clipHigh: clipHighParam,
        klBeta: klBetaParam,
      });
      rankGrads.push(rankGrad);
    }

    tier2StepGradNorm = rankGrads[0]?.gradNorm ?? 0;
    tier2DapoLoss = rankGrads[0]?.dapoLoss ?? 0;
    tier2Result = allReduceLoraGradients(rankGrads);

    if (runUid) {
      saveRunCheckpointBundle(runUid, tier2Result.updatedBundle);
    }
  }

  if (targetOutDir) {
    fs.mkdirSync(targetOutDir, { recursive: true });
    if (tier2Result) {
      const convergedCheckpointPath = path.join(targetOutDir, "converged-checkpoint-bundle.json");
      await fs.promises.writeFile(convergedCheckpointPath, JSON.stringify(tier2Result.updatedBundle, null, 2), "utf8");
    }
    const trajectorySummaryPath = path.join(targetOutDir, `shard-${ctx.shardIndex}-trajectories.json`);
    await fs.promises.writeFile(
      trajectorySummaryPath,
      JSON.stringify(
        {
          sweepId: ctx.sweepId,
          templateId: ctx.templateId,
          shardIndex: ctx.shardIndex,
          scalingTier,
          envId,
          zeroPython: true,
          checkpointBundle: {
            present: checkpointInfo.present,
            bundleId: checkpointInfo.bundleId,
            sha256: checkpointInfo.sha256,
            adapterCount: checkpointInfo.adapterCount,
            step: checkpointInfo.step,
          },
          ...(tier2Result
            ? {
                tier2Learner: {
                  backend: tier2Result.backend,
                  adapterName: tier2Result.adapterName,
                  adamStep: tier2Result.adamStep,
                  gradNorm: tier2Result.gradNorm,
                  stepGradNorm: tier2StepGradNorm,
                  dapoLoss: tier2DapoLoss,
                  klDivergence: tier2Result.klDivergence,
                  rankCount: tier2Result.rankCount,
                  sha256: tier2Result.sha256,
                  convergedCheckpointFile: "converged-checkpoint-bundle.json",
                },
              }
            : {}),
          completedSamples,
          failedSamples: 0,
          metrics,
          trajectories,
          generatedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  if (runUid) {
    const finalStep = tier2Result ? tier2Result.adamStep : checkpointInfo.step + completedSamples;
    const finalStatus = ctx.manifest["emitTerminalStatus"] === false ? "running" : "completed";
    publishRlvrTelemetry({
      runUid,
      shardIndex: ctx.shardIndex,
      step: finalStep,
      scalingTier,
      meanReward: metrics["meanReward"]?.mean ?? 0,
      passRate: metrics["passRate"]?.mean ?? 0,
      gate4PassRate: metrics["gate4PassRate"]?.mean ?? 0,
      klDivergence: tier2Result ? tier2Result.klDivergence : (metrics["klDivergence"]?.mean ?? 0),
      tokensPerSec: metrics["tokensPerSec"]?.mean ?? 0,
      status: finalStatus,
      sampleTrace: {
        ...(trajectories[trajectories.length - 1] ?? {}),
        ...(tier2Result
          ? {
              tier2Learner: {
                backend: tier2Result.backend,
                adapterName: tier2Result.adapterName,
                adamStep: tier2Result.adamStep,
                gradNorm: tier2Result.gradNorm,
                stepGradNorm: tier2StepGradNorm,
                dapoLoss: tier2DapoLoss,
                checkpointSha256: tier2Result.sha256,
              },
            }
          : {}),
      },
    });
  }

  return {
    shardIndex: ctx.shardIndex,
    status: "completed",
    completedSamples,
    failedSamples: 0,
    durationMs: Math.max(1, Date.now() - startedAt),
    metrics,
  };
}

/**
 * Creates a shard runner that dispatches to the native C++/wasm2c HPC worker when enabled
 * and available, or to live in-process domain solvers when workspace model files exist,
 * falling back cleanly to `defaultPolyglotShardRunner` otherwise.
 */
export function createDomainShardRunner(options?: DomainShardRunnerOptions): ShardRunnerFn {
  return async (ctx: ShardRunnerContext): Promise<ShardExecutionResult> => {
    const startedAt = Date.now();
    if (ctx.signal.aborted) {
      return makeCancelledResult(ctx.shardIndex, startedAt);
    }

    const workspaceDir = options?.workspaceDir ?? path.join(path.dirname(path.dirname(ctx.manifestPath)), "workspace");

    if (options?.preferNativeWorker === true) {
      const workerBin = resolveNativeWorkerBinary(options.nativeWorkerPath);
      if (workerBin) {
        return runNativeWorkerShard(workerBin, ctx, startedAt);
      }
    }

    if (ctx.templateId === "psse-n1") {
      const rawFiles = findWorkspaceFiles(workspaceDir, [".raw"]);
      if (rawFiles.length > 0) {
        return runPsseN1Shard(rawFiles, ctx, startedAt);
      }
    } else if (ctx.templateId === "pscad-scr-lvrt") {
      const pscxFiles = findWorkspaceFiles(workspaceDir, [".pscx"]);
      if (pscxFiles.length > 0) {
        return runPscadScrLvrtShard(pscxFiles, ctx, startedAt);
      }
    } else if (ctx.templateId === "spice-pvt" || ctx.templateId === "kicad-tolerance") {
      const spiceFiles = findWorkspaceFiles(workspaceDir, [".cir", ".sp"]);
      if (spiceFiles.length > 0) {
        return runSpiceShard(spiceFiles, ctx, startedAt);
      }
      const kicadSchFiles = findWorkspaceFiles(workspaceDir, [".kicad_sch"]);
      if (kicadSchFiles.length > 0) {
        return runKicadSchematicShard(kicadSchFiles, ctx, startedAt);
      }
    } else if (ctx.templateId === "olga-flow-assurance") {
      const olgaFiles = findWorkspaceFiles(workspaceDir, [".opi"]);
      if (olgaFiles.length > 0) {
        return runOlgaFlowAssuranceShard(olgaFiles, ctx, startedAt);
      }
    } else if (ctx.templateId === "lps-surge") {
      const lpsFiles = findWorkspaceFiles(workspaceDir, [".lps"]);
      if (lpsFiles.length > 0) {
        return runLpsSurgeShard(lpsFiles, ctx, startedAt);
      }
    } else if (ctx.templateId === "modelica-uq") {
      const moFiles = findWorkspaceFiles(workspaceDir, [".mo"]);
      if (moFiles.length > 0) {
        return runModelicaUqShard(moFiles, ctx, startedAt);
      }
    } else if (ctx.templateId === "ssp-cosim-uq") {
      const sspFiles = findWorkspaceFiles(workspaceDir, [".ssp"]);
      const ssdFiles = findWorkspaceFiles(workspaceDir, [".ssd"]);
      const moFiles = findWorkspaceFiles(workspaceDir, [".mo"]);
      if (sspFiles.length > 0 || ssdFiles.length > 0 || moFiles.length > 0) {
        return runSspCosimUqShard(sspFiles, ssdFiles, moFiles, ctx, startedAt);
      }
    } else if (ctx.templateId === "opendss-hosting") {
      const dssFiles = findWorkspaceFiles(workspaceDir, [".dss"]);
      if (dssFiles.length > 0) {
        return runOpendssHostingShard(dssFiles, ctx, startedAt);
      }
    } else if (ctx.templateId === "adas-openscenario") {
      const xoscFiles = findWorkspaceFiles(workspaceDir, [".xosc"]);
      const xodrFiles = findWorkspaceFiles(workspaceDir, [".xodr"]);
      if (xoscFiles.length > 0 || xodrFiles.length > 0) {
        return runAdasOpenscenarioShard(xoscFiles, xodrFiles, ctx, startedAt);
      }
    } else if (ctx.templateId === "ampl-scenario-opt") {
      const modFiles = findWorkspaceFiles(workspaceDir, [".mod"]);
      const datFiles = findWorkspaceFiles(workspaceDir, [".dat"]);
      if (modFiles.length > 0) {
        return runAmplScenarioOptShard(modFiles, datFiles, ctx, startedAt);
      }
    } else if (ctx.templateId === "rlvr-harness-train") {
      return runRlvrHarnessShard(workspaceDir, ctx, startedAt);
    }

    return defaultPolyglotShardRunner(ctx);
  };
}
