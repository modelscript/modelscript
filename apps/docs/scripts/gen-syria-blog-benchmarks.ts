// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Generates reproducible 3-way SyriaGrid400kV benchmarks & engineering study metrics:
 *   1. Steady-state AC Power Flow, HELM, N-1 ACCC, IEC 60909 Short-Circuit, and Small-Signal Modes
 *   2. 3-Way Transient Cross-Verification & Stage Timing Breakdown:
 *        - ModelScript Clean-Room PSS/E (`simulatePsseTransient`)
 *        - ModelScript Projected OpenIPSL 3.1.0 (`Context.flattenArena` + `simulateArenaAsync`)
 *        - OpenModelica (`omc`) OpenIPSL 3.1.0 (`simulate(...)` stage timings + CSV waveform)
 *
 * Usage:
 *   npx tsx apps/docs/scripts/gen-syria-blog-benchmarks.ts
 */

import {
  analyzeN1Contingencies,
  analyzeSmallSignalStability,
  calculateShortCircuit,
  parseDyr,
  parseRaw,
  projectPsseToOpenIpsl,
  solveHelmPowerFlow,
  solvePowerFlow,
} from "@modelscript/psse";
import { initBltWasm } from "@modelscript/runtime";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "../../..");

const postFilesDir = path.join(repoRoot, "apps/docs/docs/blog/posts/2026-12-08-open-source-psse-syria-grid/files");
const launchBenchPath = path.join(
  repoRoot,
  "apps/docs/docs/.vitepress/theme/data/blog-launch-benchmarks.generated.json",
);
const outJsonPath = path.join(
  repoRoot,
  "apps/docs/docs/.vitepress/theme/data/syria-psse-omc-benchmarks.generated.json",
);
const workCacheDir = path.join(repoRoot, ".cache/syria-blog-bench");

const omcLibrariesRoot =
  process.env.MODELICAPATH?.split(path.delimiter).find((p) => p && fs.existsSync(p)) ??
  path.join(os.homedir(), ".openmodelica", "libraries");

function resolveLibDir(candidates: string[]): string {
  for (const dirName of candidates) {
    const full = path.join(omcLibrariesRoot, dirName);
    if (fs.existsSync(full)) return full;
  }
  throw new Error(`None of [${candidates.join(", ")}] found in ${omcLibrariesRoot}`);
}

function median(vals: number[]): number {
  const s = [...vals].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

function round(n: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function parseOmcCsv(csvPath: string) {
  const lines = fs.readFileSync(csvPath, "utf-8").trim().split("\n");
  const headers = lines[0]!.split(",").map((h) => h.trim().replace(/^"|"$/g, ""));
  const rows = lines.slice(1).map((l) => l.split(",").map(Number));
  return { headers, rows };
}

function resample(tSrc: number[], ySrc: number[], tDst: number[]): number[] {
  return tDst.map((t) => {
    if (t <= tSrc[0]!) return ySrc[0]!;
    if (t >= tSrc[tSrc.length - 1]!) return ySrc[ySrc.length - 1]!;
    let lo = 0;
    while (lo + 1 < tSrc.length && tSrc[lo + 1]! < t) lo++;
    const t0 = tSrc[lo]!;
    const t1 = tSrc[lo + 1]!;
    const alpha = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
    return ySrc[lo]! + alpha * (ySrc[lo + 1]! - ySrc[lo]!);
  });
}

function calcRmse(a: number[], b: number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    sum += d * d;
  }
  return Math.sqrt(sum / Math.max(1, a.length));
}

function calcMaxAbs(a: number[], b: number[]): number {
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    m = Math.max(m, Math.abs((a[i] ?? 0) - (b[i] ?? 0)));
  }
  return m;
}

function runOmcMedian(moPath: string, modelName: string, runs = 3) {
  const complexPkg = path.join(resolveLibDir(["Complex 4.1.0+maint.om", "Complex 4.0.0+maint.om"]), "package.mo");
  const servicesPkg = path.join(
    resolveLibDir(["ModelicaServices 4.1.0+maint.om", "ModelicaServices 4.0.0+maint.om"]),
    "package.mo",
  );
  const mslPkg = path.join(resolveLibDir(["Modelica 4.1.0+maint.om", "Modelica 4.0.0+maint.om"]), "package.mo");
  const openipslPkg = path.join(resolveLibDir(["OpenIPSL 3.1.0"]), "package.mo");

  const samples: Array<{
    wallMs: number;
    frontendBackendMs: number;
    codegenMs: number;
    gccCompileMs: number;
    simBinaryMs: number;
    simulateTotalMs: number;
  }> = [];
  let lastCsv: ReturnType<typeof parseOmcCsv> | null = null;

  for (let r = 0; r < runs; r++) {
    const workDir = path.join(workCacheDir, `omc_run_${modelName}_${r}`);
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.mkdirSync(workDir, { recursive: true });

    const mos = [
      `loadFile(${JSON.stringify(complexPkg)});`,
      `loadFile(${JSON.stringify(servicesPkg)});`,
      `loadFile(${JSON.stringify(mslPkg)});`,
      `loadFile(${JSON.stringify(openipslPkg)});`,
      `loadFile(${JSON.stringify(moPath)});`,
      `res := simulate(${modelName}, startTime=0.0, stopTime=2.0, numberOfIntervals=100, tolerance=1e-6, outputFormat="csv");`,
      `print("SIM_INFO=" + anyString(res) + "\\n");`,
    ].join("\n");
    const mosPath = path.join(workDir, "run.mos");
    fs.writeFileSync(mosPath, mos, "utf-8");

    const t0 = performance.now();
    const proc = spawnSync("omc", [mosPath], { cwd: workDir, encoding: "utf-8", timeout: 120000 });
    const wallMs = performance.now() - t0;

    const csvPath = path.join(workDir, `${modelName}_res.csv`);
    if (!fs.existsSync(csvPath)) {
      throw new Error(`OMC failed on ${modelName}:\n${proc.stdout}\n${proc.stderr}`);
    }
    const pick = (k: string) => {
      const m = new RegExp(`${k}\\s*=\\s*([0-9.eE+-]+)`).exec(proc.stdout);
      return m ? Number(m[1]) * 1000 : 0;
    };
    samples.push({
      wallMs,
      frontendBackendMs: pick("timeFrontend") + pick("timeBackend"),
      codegenMs: pick("timeSimCode") + pick("timeTemplates"),
      gccCompileMs: pick("timeCompile"),
      simBinaryMs: pick("timeSimulation"),
      simulateTotalMs: pick("timeTotal"),
    });
    if (r === runs - 1) {
      lastCsv = parseOmcCsv(csvPath);
    }
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  return {
    wallMs: round(median(samples.map((s) => s.wallMs)), 1),
    frontendBackendMs: round(median(samples.map((s) => s.frontendBackendMs)), 1),
    codegenMs: round(median(samples.map((s) => s.codegenMs)), 1),
    gccCompileMs: round(median(samples.map((s) => s.gccCompileMs)), 1),
    simBinaryMs: round(median(samples.map((s) => s.simBinaryMs)), 1),
    simulateTotalMs: round(median(samples.map((s) => s.simulateTotalMs)), 1),
    csv: lastCsv!,
  };
}

async function main() {
  fs.mkdirSync(workCacheDir, { recursive: true });
  await initBltWasm();

  const rawText = fs.readFileSync(path.join(postFilesDir, "SyriaGrid400kV.raw"), "utf-8");
  const dyrText = fs.readFileSync(path.join(postFilesDir, "SyriaGrid400kV.dyr"), "utf-8");
  const psseCase = { ...parseRaw(rawText), dyr: parseDyr(dyrText) };

  // 1. Steady-state & engineering findings
  // Warmup
  solvePowerFlow(psseCase);
  const pfTimes: number[] = [];
  let pf = solvePowerFlow(psseCase);
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    pf = solvePowerFlow(psseCase);
    pfTimes.push(performance.now() - t0);
  }

  const helmT0 = performance.now();
  const helmPf = solveHelmPowerFlow(psseCase);
  const helmMs = round(performance.now() - helmT0, 2);

  // Check Palmyra voltage WITHOUT switched shunt reactor
  const noShuntCase = {
    ...parseRaw(rawText),
    switchedShunts: [],
  };
  const pfNoShunt = solvePowerFlow(noShuntCase);
  const palmyraWithShunt = pf.buses.find((b) => b.busNumber === 109)?.vm ?? 1;
  const palmyraWithoutShunt = pfNoShunt.buses.find((b) => b.busNumber === 109)?.vm ?? 1;

  const n1T0 = performance.now();
  const n1 = analyzeN1Contingencies(psseCase);
  const n1Ms = round(performance.now() - n1T0, 2);

  const scT0 = performance.now();
  const sc = calculateShortCircuit(psseCase);
  const scMs = round(performance.now() - scT0, 2);

  const modesT0 = performance.now();
  const modes = analyzeSmallSignalStability(psseCase);
  const modesMs = round(performance.now() - modesT0, 2);

  console.log("=== STEADY-STATE & ENGINEERING STUDIES ===");
  console.log({
    nrSolveMs: round(median(pfTimes), 2),
    helmConverged: helmPf.converged,
    helmMs,
    palmyraWithShuntPu: round(palmyraWithShunt, 4),
    palmyraWithoutShuntPu: round(palmyraWithoutShunt, 4),
    n1: {
      ms: n1Ms,
      total: n1.totalContingencies,
      violations: n1.violationCount,
      collapses: n1.collapseCount,
      worstMinVmPu: n1.contingencies[0]?.minVoltagePu ?? null,
    },
    shortCircuit: {
      ms: scMs,
      maxFaultBus: sc.maxFaultBus,
      maxFaultKa: sc.maxFaultCurrentKa,
      bus101: sc.buses.find((b) => b.busNumber === 101),
      bus108: sc.buses.find((b) => b.busNumber === 108),
      bus109: sc.buses.find((b) => b.busNumber === 109),
      bus217: sc.buses.find((b) => b.busNumber === 217),
    },
    smallSignal: {
      ms: modesMs,
      modeCount: modes.modes.length,
      minDampingPct: round(modes.summary.minDampingRatio * 100, 2),
      stable: modes.summary.stable,
    },
  });

  // 2. Run LSP parity benchmark (fresh median-of-3 for ModelScript warm library pipeline)
  const tmpParityPath = path.join(workCacheDir, "syria-lsp-parity.json");
  const lspProc = spawnSync("npx", ["tsx", "scripts/syria-parity-bench.ts", tmpParityPath], {
    cwd: path.join(repoRoot, "packages/lsp"),
    stdio: "inherit",
    timeout: 180000,
  });
  if (lspProc.status !== 0 || !fs.existsSync(tmpParityPath)) {
    throw new Error("syria-parity-bench.ts failed");
  }
  const lspParity = JSON.parse(fs.readFileSync(tmpParityPath, "utf-8"));
  const launchBench = JSON.parse(fs.readFileSync(launchBenchPath, "utf-8"));

  // 3. Project OpenIPSL & run OMC median-of-3
  const smibProj = projectPsseToOpenIpsl(psseCase, { modelName: "SyriaGrid400kV", scope: "plant" });
  const fullProj = projectPsseToOpenIpsl(psseCase, { modelName: "SyriaGrid400kV", scope: "full" });
  const smibPath = path.join(workCacheDir, smibProj.filename);
  const fullPath = path.join(workCacheDir, fullProj.filename);
  fs.writeFileSync(smibPath, smibProj.source, "utf-8");
  fs.writeFileSync(fullPath, fullProj.source, "utf-8");

  console.log("Running OMC median-of-3 on SyriaGrid400kV_SMIB...");
  const omcSmib = runOmcMedian(smibPath, smibProj.modelName, 3);
  console.log("Running OMC median-of-3 on SyriaGrid400kV_OpenIPSL...");
  const omcFull = runOmcMedian(fullPath, fullProj.modelName, 3);

  const buildCasePayload = (
    scopeKey: "plant" | "full",
    omc: ReturnType<typeof runOmcMedian>,
    vars: number,
    eqs: number,
    faultBus: number,
  ) => {
    const base = lspParity[scopeKey];
    const tGrid: number[] = base.t;
    const col = omc.csv.headers.indexOf("bus_101.v");
    const bus101Omc = resample(
      omc.csv.rows.map((r) => r[0]!),
      omc.csv.rows.map((r) => r[col]!),
      tGrid,
    ).map((v) => round(v, 6));

    return {
      vars,
      eqs,
      faultBus,
      faultXPu: 0.25,
      faultStartSec: 0.25,
      faultClearSec: 0.4,
      passedSignals: base.passedSignals,
      totalSignals: base.totalSignals,
      maxNrmse: base.maxNrmse,
      nativeMs: base.nativeMs,
      msOpenIpslMs: base.projectedMs,
      omc: {
        frontendBackendMs: omc.frontendBackendMs,
        codegenMs: omc.codegenMs,
        gccCompileMs: omc.gccCompileMs,
        simBinaryMs: omc.simBinaryMs,
        simulateTotalMs: omc.simulateTotalMs,
        wallMs: omc.wallMs,
      },
      rmse: {
        msOpenIpslVsOmc: round(calcRmse(base.bus101Projected, bus101Omc), 5),
        msOpenIpslVsOmcMaxErr: round(calcMaxAbs(base.bus101Projected, bus101Omc), 5),
        nativeVsOmc: round(calcRmse(base.bus101Native, bus101Omc), 5),
        nativeVsMsOpenIpsl: base.bus101Rmse,
      },
      t: tGrid,
      bus101Native: base.bus101Native,
      bus101MsOpenIpsl: base.bus101Projected,
      bus101Omc,
    };
  };

  const output = {
    env: {
      ...launchBench.env,
      measuredAt: new Date().toISOString(),
    },
    studies: {
      powerFlowMs: round(median(pfTimes), 2),
      iterations: pf.iterations,
      maxMismatchPu: pf.maxMismatchPu,
      totalGenMw: round(pf.totalGenMw, 2),
      totalLoadMw: round(pf.totalLoadMw, 2),
      totalLossMw: round(pf.totalLossMw, 2),
      bus101PgMw: round(pf.buses.find((b) => b.busNumber === 101)?.pgMw ?? 0, 2),
      bus101QgMvar: round(pf.buses.find((b) => b.busNumber === 101)?.qgMvar ?? 0, 2),
      minVoltageBus: "217 QAMISHLI_230",
      minVoltagePu: round(pf.buses.find((b) => b.busNumber === 217)?.vm ?? 0, 4),
      minVoltageAngleDeg: round(pf.buses.find((b) => b.busNumber === 217)?.va ?? 0, 2),
      palmyraWithShuntPu: round(palmyraWithShunt, 4),
      palmyraWithoutShuntPu: round(palmyraWithoutShunt, 4),
      helmMs,
      n1Ms,
      n1Contingencies: n1.totalContingencies,
      n1Violations: n1.violationCount,
      n1Collapses: n1.collapseCount,
      shortCircuitMs: scMs,
      maxFaultBus: sc.maxFaultBus,
      maxFaultKa: sc.maxFaultCurrentKa,
      smallSignalMs: modesMs,
      smallSignalModes: modes.modes.length,
      minDampingPct: round(modes.summary.minDampingRatio * 100, 2),
    },
    plant: buildCasePayload("plant", omcSmib, 524, 315, smibProj.faultBus),
    full: buildCasePayload("full", omcFull, 5959, 3506, fullProj.faultBus),
  };

  fs.writeFileSync(outJsonPath, `${JSON.stringify(output, null, 2)}\n`, "utf-8");
  console.log(`\n✔ Wrote ${outJsonPath}`);
  console.log("Summary:", {
    plant: {
      ...output.plant,
      t: undefined,
      bus101Native: undefined,
      bus101MsOpenIpsl: undefined,
      bus101Omc: undefined,
    },
    full: { ...output.full, t: undefined, bus101Native: undefined, bus101MsOpenIpsl: undefined, bus101Omc: undefined },
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
