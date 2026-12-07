// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * On-demand PSS/E Corpus Benchmark Runner (`testsuite/` + `.cache/psse-corpora/`).
 *
 * Usage:
 *   npx tsx languages/psse/tests/psse-corpus-benchmark.ts [--andes] [--fetch] [--dir=<path>]
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyzeSmallSignalStability,
  calculateShortCircuit,
  calculateSotaDiscrepancy,
  ensureBuiltInPsseLibraryRegistered,
  lintPsse,
  parseDyr,
  parseRaw,
  parseSeq,
  simulatePsseTransient,
  solvePowerFlow,
  solvePowerFlowAsync,
  type PowerFlowSolution,
  type PsseCase,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TESTSUITE_DIR = path.resolve(__dirname, "../testsuite");
const CACHE_DIR = path.resolve(__dirname, "../../../.cache/psse-corpora");

const PUBLIC_CORPORA: Array<{ file: string; url: string }> = [
  {
    file: "andes_ieee39.raw",
    url: "https://raw.githubusercontent.com/CURENT/andes/master/andes/cases/ieee39/ieee39.raw",
  },
  {
    file: "andes_kundur.raw",
    url: "https://raw.githubusercontent.com/CURENT/andes/master/andes/cases/kundur/kundur.raw",
  },
  {
    file: "andes_kundur.dyr",
    url: "https://raw.githubusercontent.com/CURENT/andes/master/andes/cases/kundur/kundur_full.dyr",
  },
  {
    file: "powsybl_ieee14_v35.raw",
    url: "https://raw.githubusercontent.com/powsybl/powsybl-core/main/psse/psse-model/src/test/resources/IEEE_14_bus_completed_rev35.raw",
  },
];

interface AndesRefJson {
  pflow?: {
    converged: boolean;
    slackBus: number | null;
    buses: Record<string, { vm: number; vaDeg: number }>;
  };
  tds?: {
    converged: boolean;
    error?: string;
    t: number[];
    busVm: Record<string, number[]>;
    genFreqHz: Record<string, number[]>;
    genDeltaDeg: Record<string, number[]>;
  } | null;
  eig?: {
    error?: string;
    modes: Array<{ real: number; imag: number; freqHz: number; dampingRatio: number }>;
  } | null;
}

async function fetchPublicCorpora(): Promise<void> {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  for (const item of PUBLIC_CORPORA) {
    const dest = path.join(CACHE_DIR, item.file);
    if (fs.existsSync(dest)) continue;
    try {
      const resp = await fetch(item.url);
      if (!resp.ok) {
        console.warn(`[fetch] HTTP ${resp.status} for ${item.url}`);
        continue;
      }
      const text = await resp.text();
      fs.writeFileSync(dest, text, "utf-8");
      console.log(`[fetch] Cached ${item.file} (${text.length} bytes)`);
    } catch (err) {
      console.warn(`[fetch] Failed ${item.url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function selectFaultBus(parsed: PsseCase, pf: PowerFlowSolution): number | undefined {
  let bestLoad = -1;
  let faultBus: number | undefined;
  for (const bRes of pf.buses) {
    if (bRes.type === "PQ" && bRes.plMw > bestLoad) {
      bestLoad = bRes.plMw;
      faultBus = bRes.busNumber;
    }
  }
  if (faultBus !== undefined) return faultBus;
  const busNums = Array.from(parsed.buses.keys());
  return busNums[Math.min(busNums.length - 1, 1)] ?? busNums[0];
}

function wrapAngleDeg(deg: number): number {
  let d = ((deg + 180) % 360) - 180;
  if (d < -180) d += 360;
  return d;
}

function interpolateSeries(srcT: number[], srcY: number[], targetT: number[]): number[] {
  const nSrc = Math.min(srcT.length, srcY.length);
  if (nSrc === 0) return targetT.map(() => 0);
  const eps = 1e-9;
  const out = new Array<number>(targetT.length);
  let j = 0;
  for (let i = 0; i < targetT.length; i++) {
    const t = targetT[i]!;
    if (t <= srcT[0]! - eps) {
      out[i] = srcY[0]!;
      continue;
    }
    if (t >= srcT[nSrc - 1]! - eps) {
      out[i] = srcY[nSrc - 1]!;
      continue;
    }
    // Right-limit at duplicate event discontinuity timestamps (matches t >= t_event semantics)
    while (j + 1 < nSrc && srcT[j + 1]! <= t + eps) j++;
    if (Math.abs(srcT[j]! - t) <= eps || j + 1 >= nSrc) {
      out[i] = srcY[j]!;
      continue;
    }
    const t0 = srcT[j]!;
    const t1 = srcT[j + 1]!;
    const y0 = srcY[j]!;
    const y1 = srcY[j + 1]!;
    const frac = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
    out[i] = y0 + frac * (y1 - y0);
  }
  return out;
}

function computePfDiff(
  pfSol: PowerFlowSolution,
  refPflow: NonNullable<AndesRefJson["pflow"]>,
): { maxDv: number; maxDaDeg: number; matchedBuses: number } {
  const refBuses = refPflow.buses;
  const slackId = refPflow.slackBus;
  const msSlack =
    slackId !== null ? pfSol.buses.find((b) => b.busNumber === slackId) : pfSol.buses.find((b) => b.type === "Slack");
  const refSlack = slackId !== null ? refBuses[String(slackId)] : undefined;
  const angOffset = msSlack && refSlack ? msSlack.va - refSlack.vaDeg : 0;

  let maxDv = 0;
  let maxDaDeg = 0;
  let matchedBuses = 0;
  for (const b of pfSol.buses) {
    const rb = refBuses[String(b.busNumber)];
    if (!rb) continue;
    matchedBuses++;
    maxDv = Math.max(maxDv, Math.abs(b.vm - rb.vm));
    maxDaDeg = Math.max(maxDaDeg, Math.abs(wrapAngleDeg(b.va - angOffset - rb.vaDeg)));
  }
  return { maxDv, maxDaDeg, matchedBuses };
}

function resolveAndesPython(): string {
  const cacheVenvPython = path.resolve(__dirname, "../../../.cache/andes-venv/bin/python");
  const venvPython = path.resolve(__dirname, "../../../.venv/bin/python");
  if (fs.existsSync(cacheVenvPython)) return cacheVenvPython;
  if (fs.existsSync(venvPython)) return venvPython;
  return "python3";
}

function compareWithAndes(
  rawFile: string,
  rawPath: string,
  dyrPath: string,
  hasDyr: boolean,
  parsed: PsseCase,
  pf: PowerFlowSolution,
  sim: ReturnType<typeof simulatePsseTransient>,
  faultBus: number | undefined,
): { summary: string; pflowOk: boolean; tdsOk: boolean; eigOk: boolean } {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const outJson = path.join(CACHE_DIR, `${rawFile}.andes.json`);
  const pythonBin = resolveAndesPython();

  try {
    const pyArgs = [
      path.join(__dirname, "andes-ref-runner.py"),
      "--raw",
      rawPath,
      "--out",
      outJson,
      "--tf",
      "0.1",
      "--tc",
      "0.2",
      "--t-end",
      "1.0",
      "--xf",
      "0.25",
    ];
    if (hasDyr) pyArgs.push("--dyr", dyrPath);
    if (faultBus !== undefined) pyArgs.push("--fault-bus", String(faultBus));

    execFileSync(pythonBin, pyArgs, { stdio: "pipe" });
  } catch (err) {
    const stderr = (err as { stderr?: Buffer })?.stderr?.toString("utf-8") ?? "";
    const tag = stderr.includes("Length mismatch")
      ? "dyr-cols"
      : stderr.includes("IndexError")
        ? "raw-fmt"
        : stderr.includes("ANDES is not installed")
          ? "no-andes"
          : "err";
    return { summary: `skip(${tag})`, pflowOk: false, tdsOk: false, eigOk: false };
  }

  if (!fs.existsSync(outJson)) {
    return { summary: "skip(no-out)", pflowOk: false, tdsOk: false, eigOk: false };
  }

  const ref = JSON.parse(fs.readFileSync(outJson, "utf-8")) as AndesRefJson;
  const parts: string[] = [];
  let pflowOk = false;
  let tdsOk = false;
  let eigOk = false;

  if (ref.pflow?.converged && pf.converged) {
    const { maxDv, maxDaDeg, matchedBuses } = computePfDiff(pf, ref.pflow);
    if (matchedBuses > 0) {
      pflowOk = true;
      let pfLabel = `PF(ΔV=${maxDv.toExponential(1)},Δθ=${maxDaDeg.toFixed(2)}°)`;
      if (maxDv > 1e-3) {
        const pfNoCtrl = solvePowerFlow(parsed, {
          maxIterations: 30,
          tolerance: 1e-4,
          enforceQLimits: false,
          adjustTaps: false,
          adjustSwitchedShunts: false,
        });
        if (pfNoCtrl.converged) {
          const nc = computePfDiff(pfNoCtrl, ref.pflow);
          if (nc.maxDv < maxDv * 0.5) {
            pfLabel += ` [noCtrl:ΔV=${nc.maxDv.toExponential(1)},Δθ=${nc.maxDaDeg.toFixed(2)}°]`;
          }
        }
      }
      parts.push(pfLabel);
    }
  } else if (ref.pflow && !ref.pflow.converged) {
    parts.push("PF(andes-div)");
  }

  if (ref.tds?.converged && ref.tds.t.length > 1 && sim.t.length > 1) {
    const vmNrmses: number[] = [];
    for (const [busId, refSeries] of Object.entries(ref.tds.busVm)) {
      const simSeries = sim.variables[`Vm_Bus${busId}_pu`];
      if (!simSeries || simSeries.length === 0 || refSeries.length === 0) continue;
      const interpRef = interpolateSeries(ref.tds.t, refSeries, sim.t);
      const m = calculateSotaDiscrepancy(simSeries, interpRef);
      vmNrmses.push(m.nrmsePercent);
    }

    const freqNrmses: number[] = [];
    for (const [busId, refSeries] of Object.entries(ref.tds.genFreqHz)) {
      const simSeries = sim.variables[`freq_Bus${busId}_Hz`] ?? sim.variables[`freq_Bus${busId}_1_Hz`];
      if (!simSeries || simSeries.length === 0 || refSeries.length === 0) continue;
      const interpRef = interpolateSeries(ref.tds.t, refSeries, sim.t);
      const m = calculateSotaDiscrepancy(simSeries, interpRef);
      freqNrmses.push(m.nrmsePercent);
    }

    if (vmNrmses.length > 0 || freqNrmses.length > 0) {
      tdsOk = true;
      const maxVm = vmNrmses.length > 0 ? `${Math.max(...vmNrmses).toFixed(2)}%` : "n/a";
      const maxF = freqNrmses.length > 0 ? `${Math.max(...freqNrmses).toFixed(2)}%` : "n/a";
      parts.push(`TDS(Vm=${maxVm},f=${maxF})`);
    }
  } else if (hasDyr && ref.tds && !ref.tds.converged) {
    parts.push("TDS(andes-skip)");
  }

  if (hasDyr && ref.eig?.modes && ref.eig.modes.length > 0) {
    try {
      const ssa = analyzeSmallSignalStability(parsed, { dyr: parsed.dyr });
      const msOsc = ssa.modes.filter((m) => m.frequencyHz >= 0.05 && m.frequencyHz <= 5.0);
      if (msOsc.length > 0) {
        msOsc.sort((a, b) => a.dampingRatio - b.dampingRatio);
        const worstMs = msOsc[0]!;
        let bestRef = ref.eig.modes[0]!;
        let bestDf = Math.abs(worstMs.frequencyHz - bestRef.freqHz);
        for (const rm of ref.eig.modes) {
          const df = Math.abs(worstMs.frequencyHz - rm.freqHz);
          if (df < bestDf) {
            bestDf = df;
            bestRef = rm;
          }
        }
        const dZetaPct = Math.abs(worstMs.dampingRatio - bestRef.dampingRatio) * 100;
        eigOk = true;
        parts.push(`EIG(Δf=${bestDf.toFixed(3)}Hz,Δζ=${dZetaPct.toFixed(1)}%)`);
      }
    } catch {
      parts.push("EIG(ms-err)");
    }
  }

  return {
    summary: parts.length > 0 ? parts.join(" ") : "no-overlap",
    pflowOk,
    tdsOk,
    eigOk,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const useAndes = args.includes("--andes");
  const shouldFetch = args.includes("--fetch");
  if (shouldFetch) {
    await fetchPublicCorpora();
  }
  const dirArg = args.find((a) => a.startsWith("--dir="))?.slice("--dir=".length);
  const dirs = [TESTSUITE_DIR];
  if (dirArg) dirs.push(path.resolve(dirArg));
  if (fs.existsSync(CACHE_DIR)) dirs.push(CACHE_DIR);

  await ensureBuiltInPsseLibraryRegistered();

  console.log("Case                   | Buses | Parse(ms) | LintErr | PF Iter | MaxΔV(pu) | Trans(ms) | Status");
  console.log("-----------------------+-------+-----------+---------+---------+-----------+-----------+--------");

  let totalCases = 0;
  let passedCases = 0;
  let andesPflowCount = 0;
  let andesTdsCount = 0;
  let andesEigCount = 0;
  let andesSkipCount = 0;

  for (const dir of dirs) {
    const rawFiles = fs
      .readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith(".raw"))
      .sort();

    for (const rawFile of rawFiles) {
      totalCases++;
      const rawPath = path.join(dir, rawFile);
      const t0 = performance.now();
      const parsed = parseRaw(fs.readFileSync(rawPath, "utf-8"));
      const dyrPath = rawPath.replace(/\.raw$/i, ".dyr");
      const hasDyr = fs.existsSync(dyrPath);
      if (hasDyr) {
        parsed.dyr = parseDyr(fs.readFileSync(dyrPath, "utf-8"));
      }
      const parseMs = performance.now() - t0;

      const lintErrs = lintPsse(parsed).filter((d) => d.severity === "error").length;
      const isParserCompletenessFixture = rawFile === "powsybl_ieee14_v35.raw";
      const pf = await solvePowerFlowAsync(parsed, { maxIterations: 30, tolerance: 1e-4 });

      let maxDv = 0;
      for (const b of pf.buses) {
        const refBus = parsed.buses.get(b.busNumber);
        if (refBus) maxDv = Math.max(maxDv, Math.abs(b.vm - refBus.vm));
      }

      const seqPath = rawPath.replace(/\.raw$/i, ".seq");
      if (fs.existsSync(seqPath)) {
        const seqCase = parseSeq(fs.readFileSync(seqPath, "utf-8"));
        calculateShortCircuit(parsed, { seq: seqCase });
      }

      const faultBus = selectFaultBus(parsed, pf);
      const tSim0 = performance.now();
      const sim = simulatePsseTransient(parsed, {
        stopTime: useAndes ? 1.0 : 0.4,
        timeStep: useAndes ? 0.01 : 0.02,
        ...(useAndes
          ? {
              faultBus,
              faultStartSec: 0.1,
              faultClearSec: 0.2,
              faultSusceptancePu: 4.0,
            }
          : {}),
      });
      const simMs = performance.now() - tSim0;

      let andesStatus = "";
      if (useAndes && parsed.buses.size > 0 && !isParserCompletenessFixture) {
        const cmp = compareWithAndes(rawFile, rawPath, dyrPath, hasDyr, parsed, pf, sim, faultBus);
        andesStatus = ` ${cmp.summary}`;
        if (cmp.pflowOk) andesPflowCount++;
        if (cmp.tdsOk) andesTdsCount++;
        if (cmp.eigOk) andesEigCount++;
        if (cmp.summary.startsWith("skip(")) andesSkipCount++;
      }

      let statusLabel: string;
      let ok: boolean;
      if (isParserCompletenessFixture) {
        ok =
          parsed.buses.size === 14 &&
          parsed.branches.length > 0 &&
          parsed.transformers.length === 3 &&
          parsed.twoTerminalDc.length === 2 &&
          parsed.vscDc.length === 2 &&
          lintErrs === 0;
        statusLabel = ok ? "PASS (parser-only)" : "FAIL (parser-only)";
      } else {
        ok = parsed.buses.size > 0 && lintErrs === 0 && pf.converged && sim.t.length >= 10;
        statusLabel = ok ? "PASS" : "FAIL";
      }

      if (ok) passedCases++;

      console.log(
        `${rawFile.padEnd(22)} | ${String(parsed.buses.size).padStart(5)} | ${parseMs
          .toFixed(1)
          .padStart(9)} | ${String(lintErrs).padStart(7)} | ${String(pf.iterations).padStart(7)} | ${maxDv
          .toExponential(1)
          .padStart(9)} | ${simMs.toFixed(1).padStart(9)} | ${statusLabel}${andesStatus}`,
      );
    }
  }

  console.log("");
  console.log(`Summary: ${passedCases}/${totalCases} cases passed.`);
  if (useAndes) {
    console.log(
      `ANDES Cross-Validation: PFlow=${andesPflowCount}, TDS=${andesTdsCount}, EIG=${andesEigCount}, Skipped=${andesSkipCount}`,
    );
  }
  if (passedCases !== totalCases) {
    process.exitCode = 1;
  }
}

void main();
