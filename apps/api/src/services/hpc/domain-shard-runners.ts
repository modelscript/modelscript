// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDomainSweepTemplate } from "./domain-sweep-templates.js";
import {
  defaultPolyglotShardRunner,
  type MetricSummary,
  type ShardExecutionResult,
  type ShardRunnerContext,
  type ShardRunnerFn,
} from "./polyglot-shard-executor.js";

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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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
    }

    return defaultPolyglotShardRunner(ctx);
  };
}
