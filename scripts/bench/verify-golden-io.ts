// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Public Golden Input/Output Benchmark Verification Runner (Phase 1 + Phase 2)
 *
 * Fetches real, publicly available benchmark inputs and published/tool-generated
 * reference outputs into `.cache/golden-io/`, runs ModelScript's native solvers
 * and simulators against them, and reports quantitative parity metrics.
 *
 * Supported languages (`--lang=...`):
 *   Phase 1: sbml, ampl, modelica, psse, urdf, verilog, fea, cfd
 *   Phase 2: mps, matpower, spice, epanet, opendss, phreeqc, cantera
 *   Phase 3: touchstone, cplex-lp, cellml, bngl, swmm, jsbsim, nmodl, chemkin
 *   Phase 4: energyplus, pdb, genbank, stl, jcamp-dx, smiles, molfile, nmea0183, iucr-cif, modflow
 *   Phase 5: obj, opensim, rinex, comtrade, owl2, gtfs, vhdl, step, fits
 *   Phase 6: iges, scad, three-mf, las, segy, nifti, netcdf
 *   Phase 7: opendrive, openscenario, gerber, ihex, csv, sparql, fortran, c
 *   Phase 8: antimony, gams, ieee-cdf, lustre, febio, gdsii, gcode, ibis, sbol, nec2
 *   Phase 9: sysml2, esterel, edif, srec, lsdyna, apdl, plot3d, hec-ras, optical, nmtran
 *   Phase 10: jedec, datcom, hec-hms, apt, mlxtran, bufr, igtl
 *
 * Usage:
 *   npx tsx scripts/bench/verify-golden-io.ts
 *   npx tsx scripts/bench/verify-golden-io.ts --lang=sbml,psse,urdf
 *   npx tsx scripts/bench/verify-golden-io.ts --force --report-json=reports/golden-io.json
 */

import fs from "node:fs";
import path from "node:path";

import { instantiateAmpl, parseAmplData, parseAmplModel, solveAmpl } from "@modelscript/ampl";
import { parseCantera, solveCanteraReactor } from "@modelscript/cantera";
import { extractCfdSlicingProperties } from "@modelscript/cfd";
import type { Dirent, FileSystem, Stats } from "@modelscript/dsl/utils";
import { parseInp, solveHydraulics } from "@modelscript/epanet";
import { extractFeaSlicingProperties } from "@modelscript/fea";
import { matpowerToPsseRaw, parseMatpowerCase } from "@modelscript/matpower";
import { Context } from "@modelscript/modelica";
import { createWasmParser as createModelicaWasmParser } from "@modelscript/modelica/parser";
import { solveMps } from "@modelscript/mps";
import { parseOpenDss, solveAdmittancePowerFlow } from "@modelscript/opendss";
import { parsePhreeqc, solvePhreeqcSpeciation } from "@modelscript/phreeqc";
import { parseRaw, solvePowerFlow, solvePowerFlowFromRawText } from "@modelscript/psse";
import { initBltWasm } from "@modelscript/runtime";
import { parseSbml, solveReactions } from "@modelscript/sbml";
import { simulateArena } from "@modelscript/simulate";
import { parseSpice, solveAc } from "@modelscript/spice";
import { computeForwardKinematics, computeInverseDynamicsRnea, parseUrdf } from "@modelscript/urdf";
import { parseVerilog, simulateVerilog } from "@modelscript/verilog";
import { createPhase10ARunners } from "./golden-io-phase10a.js";
import { createPhase10BRunners } from "./golden-io-phase10b.js";
import { createPhase3Runners, PHASE3_LANGS } from "./golden-io-phase3.js";
import { createPhase4Runners, PHASE4_LANGS } from "./golden-io-phase4.js";
import { createPhase5ARunners, PHASE5A_LANGS } from "./golden-io-phase5a.js";
import { createPhase5BRunners, PHASE5B_LANGS } from "./golden-io-phase5b.js";
import { createPhase6ARunners, PHASE6A_LANGS } from "./golden-io-phase6a.js";
import { createPhase6BRunners, PHASE6B_LANGS } from "./golden-io-phase6b.js";
import { createPhase7ARunners, PHASE7A_LANGS } from "./golden-io-phase7a.js";
import { createPhase7BRunners, PHASE7B_LANGS } from "./golden-io-phase7b.js";
import { createPhase8ARunners } from "./golden-io-phase8a.js";
import { createPhase8BRunners } from "./golden-io-phase8b.js";
import { createPhase9ARunners } from "./golden-io-phase9a.js";
import { createPhase9BRunners } from "./golden-io-phase9b.js";

type BenchmarkStatus = "PASS" | "FAIL" | "SKIP" | "ERROR";

interface CaseResult {
  language: string;
  caseId: string;
  source: string;
  status: BenchmarkStatus;
  keyMetric: string;
  notes: string;
  durationMs: number;
  cached?: boolean;
  metrics?: Record<string, number | string | boolean>;
}

interface CliOptions {
  langs: Set<string> | null;
  force: boolean;
  strict: boolean;
  reportJson?: string;
}

const ALL_LANGS = [
  "sbml",
  "ampl",
  "modelica",
  "psse",
  "urdf",
  "verilog",
  "fea",
  "cfd",
  "mps",
  "matpower",
  "spice",
  "epanet",
  "opendss",
  "phreeqc",
  "cantera",
  ...PHASE3_LANGS,
  ...PHASE4_LANGS,
  ...PHASE5A_LANGS,
  ...PHASE5B_LANGS,
  ...PHASE6A_LANGS,
  ...PHASE6B_LANGS,
  ...PHASE7A_LANGS,
  ...PHASE7B_LANGS,
] as const;
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const CACHE_ROOT = path.resolve(REPO_ROOT, ".cache/golden-io");

class LocalNodeFileSystem implements FileSystem {
  basename(p: string): string {
    return path.basename(p);
  }
  extname(p: string): string {
    return path.extname(p);
  }
  join(...paths: string[]): string {
    return path.join(...paths);
  }
  read(p: string): string {
    return fs.readFileSync(p, "utf8");
  }
  readBinary(p: string): Uint8Array {
    return fs.readFileSync(p);
  }
  readdir(p: string): Dirent[] {
    return fs.readdirSync(p, { withFileTypes: true }) as unknown as Dirent[];
  }
  resolve(...paths: string[]): string {
    return path.resolve(...paths);
  }
  get sep(): string {
    return path.sep;
  }
  stat(p: string): Stats | null {
    return (fs.statSync(p, { throwIfNoEntry: false }) as unknown as Stats) ?? null;
  }
}

function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    langs: null,
    force: false,
    strict: false,
  };

  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      console.log(`Usage: npx tsx scripts/bench/verify-golden-io.ts [options]

Options:
  --lang=<l1,l2,...>     Comma-separated subset of: ${ALL_LANGS.join(", ")}
  --force                Re-download cached public datasets
  --strict               Exit with code 1 if any case reports FAIL or ERROR
  --report-json=<path>   Write JSON results summary to the given file
`);
      process.exit(0);
    } else if (arg.startsWith("--lang=")) {
      const items = arg
        .slice("--lang=".length)
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      opts.langs = new Set(items);
    } else if (arg === "--force") {
      opts.force = true;
    } else if (arg === "--strict") {
      opts.strict = true;
    } else if (arg.startsWith("--report-json=")) {
      opts.reportJson = arg.slice("--report-json=".length).trim();
    }
  }
  return opts;
}

async function fetchCachedText(
  relCachePath: string,
  url: string,
  force: boolean,
): Promise<{ text: string; cached: boolean }> {
  const fullPath = path.resolve(CACHE_ROOT, relCachePath);
  if (!force && fs.existsSync(fullPath)) {
    const stat = fs.statSync(fullPath);
    if (stat.size > 0) {
      return { text: fs.readFileSync(fullPath, "utf8"), cached: true };
    }
  }

  const res = await fetch(url, {
    headers: { "User-Agent": "modelscript-golden-io/1.0" },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
  }
  const text = await res.text();
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, text, "utf8");
  return { text, cached: false };
}

function interpolateSeries(times: number[], values: number[], t: number): number | undefined {
  if (times.length === 0 || times.length !== values.length) return undefined;
  if (t <= times[0]!) return values[0];
  const last = times.length - 1;
  if (t >= times[last]!) return values[last];

  let lo = 0;
  let hi = last;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! <= t) lo = mid;
    else hi = mid;
  }

  const t0 = times[lo]!;
  const t1 = times[hi]!;
  const v0 = values[lo]!;
  const v1 = values[hi]!;
  if (Math.abs(t1 - t0) < 1e-12) return v0;
  const alpha = (t - t0) / (t1 - t0);
  return v0 + alpha * (v1 - v0);
}

interface TrajectoryMetrics {
  matchedVars: number;
  totalRefVars: number;
  rmse: number;
  maxAbsErr: number;
  nmre: number;
  worstVar: string;
}

function compareTrajectories(
  refTimes: number[],
  refSeries: Map<string, number[]>,
  simTimes: number[],
  simSeries: Map<string, number[]>,
  keyNormalize?: (name: string) => string[],
): TrajectoryMetrics {
  let matchedVars = 0;
  let totalSqErr = 0;
  let totalPoints = 0;
  let globalMaxAbsErr = 0;
  let globalMaxNmre = 0;
  let worstVar = "-";

  for (const [refVar, refVals] of refSeries.entries()) {
    const candidateKeys = keyNormalize ? keyNormalize(refVar) : [refVar];
    let simVals: number[] | undefined;
    for (const k of candidateKeys) {
      if (simSeries.has(k)) {
        simVals = simSeries.get(k);
        break;
      }
    }
    if (!simVals || simVals.length === 0) continue;

    matchedVars++;
    let varMaxAbs = 0;
    let minRef = Infinity;
    let maxRef = -Infinity;
    let absSum = 0;
    let count = 0;

    for (let i = 0; i < refTimes.length; i++) {
      const t = refTimes[i]!;
      const refV = refVals[i]!;
      if (!Number.isFinite(refV)) continue;
      const simV = interpolateSeries(simTimes, simVals, t);
      if (simV === undefined || !Number.isFinite(simV)) continue;

      const err = Math.abs(simV - refV);
      totalSqErr += err * err;
      totalPoints++;
      count++;
      if (err > varMaxAbs) varMaxAbs = err;
      if (err > globalMaxAbsErr) globalMaxAbsErr = err;
      if (refV < minRef) minRef = refV;
      if (refV > maxRef) maxRef = refV;
      absSum += Math.abs(refV);
    }

    if (count > 0) {
      const span = Math.max(maxRef - minRef, absSum / count, 1e-12);
      const varNmre = varMaxAbs / span;
      if (varNmre > globalMaxNmre) {
        globalMaxNmre = varNmre;
        worstVar = refVar;
      }
    }
  }

  return {
    matchedVars,
    totalRefVars: refSeries.size,
    rmse: totalPoints > 0 ? Math.sqrt(totalSqErr / totalPoints) : Number.NaN,
    maxAbsErr: globalMaxAbsErr,
    nmre: matchedVars > 0 ? globalMaxNmre : Number.NaN,
    worstVar,
  };
}

function parseCsvTable(csvText: string): { headers: string[]; rows: number[][] } {
  const lines = csvText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  if (lines.length === 0) throw new Error("Empty CSV content");

  const headers = lines[0]!.split(",").map((h) => h.replace(/^"|"$/g, "").trim());
  const rows: number[][] = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i]!.split(",").map((v) => Number(v.trim()));
    if (parts.length === headers.length && parts.every((v) => Number.isFinite(v))) {
      rows.push(parts);
    }
  }
  return { headers, rows };
}

function formatSci(val: number): string {
  if (!Number.isFinite(val)) return "NaN";
  if (val === 0) return "0";
  if (Math.abs(val) >= 0.01 && Math.abs(val) < 10000) return val.toFixed(4);
  return val.toExponential(2);
}

// ── Suite 1: SBML Test Suite ──────────────────────────────────────────────────

interface SbmlSettings {
  start: number;
  duration: number;
  steps: number;
  absolute: number;
  relative: number;
  variables: string[];
  amount: Set<string>;
  concentration: Set<string>;
}

function parseSbmlSettings(text: string): SbmlSettings {
  const map = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const idx = rawLine.indexOf(":");
    if (idx === -1) continue;
    const key = rawLine.slice(0, idx).trim();
    const val = rawLine.slice(idx + 1).trim();
    map.set(key, val);
  }
  const splitList = (s: string | undefined): string[] =>
    (s ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);

  return {
    start: Number(map.get("start") ?? "0"),
    duration: Number(map.get("duration") ?? "10"),
    steps: Number(map.get("steps") ?? "50"),
    absolute: Number(map.get("absolute") ?? "1e-7"),
    relative: Number(map.get("relative") ?? "1e-4"),
    variables: splitList(map.get("variables")),
    amount: new Set(splitList(map.get("amount"))),
    concentration: new Set(splitList(map.get("concentration"))),
  };
}

async function runSbmlSuite(force: boolean): Promise<CaseResult[]> {
  const cases = ["00001", "00002", "00003", "00005", "00010"];
  const results: CaseResult[] = [];

  for (const id of cases) {
    const t0 = performance.now();
    const base = `https://raw.githubusercontent.com/sbmlteam/sbml-test-suite/master/cases/semantic/${id}`;
    try {
      const [xmlRes, settingsRes, csvRes] = await Promise.all([
        fetchCachedText(`sbml/${id}-sbml-l3v2.xml`, `${base}/${id}-sbml-l3v2.xml`, force),
        fetchCachedText(`sbml/${id}-settings.txt`, `${base}/${id}-settings.txt`, force),
        fetchCachedText(`sbml/${id}-results.csv`, `${base}/${id}-results.csv`, force),
      ]);

      const settings = parseSbmlSettings(settingsRes.text);
      const { headers, rows } = parseCsvTable(csvRes.text);
      const timeIdx = headers.findIndex((h) => h.toLowerCase() === "time");
      if (timeIdx === -1 || rows.length === 0) {
        throw new Error(`Malformed reference CSV for SBML case ${id}`);
      }

      const refTimes = rows.map((r) => r[timeIdx]!);
      const refSeries = new Map<string, number[]>();
      for (let c = 0; c < headers.length; c++) {
        if (c === timeIdx) continue;
        refSeries.set(
          headers[c]!,
          rows.map((r) => r[c]!),
        );
      }

      const doc = parseSbml(xmlRes.text, `${id}-sbml-l3v2.xml`);
      const compartmentSizeById = new Map(Array.from(doc.model.compartments.values()).map((c) => [c.id, c.size]));
      const speciesById = doc.model.species;

      const subSteps = Math.max(settings.steps * 10, 500);
      const timeStep = settings.duration / subSteps;
      const sim = solveReactions(doc, {
        duration: settings.duration,
        timeStep,
        method: "rk4",
      });

      const simTimes = sim.trajectory.map((p) => p.time);
      const simSeries = new Map<string, number[]>();
      for (const sp of doc.model.species.values()) {
        const vol = compartmentSizeById.get(sp.compartment) ?? 1;
        const asAmount = settings.amount.has(sp.id) && !settings.concentration.has(sp.id);
        const factor = asAmount && Number.isFinite(vol) && vol > 0 ? vol : 1;
        simSeries.set(
          sp.id,
          sim.trajectory.map((pt) => (pt.concentrations[sp.id] ?? 0) * factor),
        );
      }
      // Include boundary or algebraic species names present in trajectory if not in doc.species
      for (const name of sim.speciesNames) {
        if (!simSeries.has(name)) {
          const sp = speciesById.get(name);
          const vol = sp ? (compartmentSizeById.get(sp.compartment) ?? 1) : 1;
          const asAmount = settings.amount.has(name) && !settings.concentration.has(name);
          const factor = asAmount ? vol : 1;
          simSeries.set(
            name,
            sim.trajectory.map((pt) => (pt.concentrations[name] ?? 0) * factor),
          );
        }
      }

      const metrics = compareTrajectories(refTimes, refSeries, simTimes, simSeries);
      const pass = metrics.matchedVars > 0 && Number.isFinite(metrics.nmre) && metrics.nmre < 1e-2;
      results.push({
        language: "sbml",
        caseId: `sbml-suite/${id}`,
        source: "sbmlteam/sbml-test-suite",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `NMRE=${formatSci(metrics.nmre)} RMSE=${formatSci(metrics.rmse)}`,
        notes: `${metrics.matchedVars}/${metrics.totalRefVars} species, maxAbs=${formatSci(metrics.maxAbsErr)} (${metrics.worstVar})`,
        durationMs: Math.round(performance.now() - t0),
        cached: xmlRes.cached && settingsRes.cached && csvRes.cached,
        metrics: {
          nmre: metrics.nmre,
          rmse: metrics.rmse,
          maxAbsErr: metrics.maxAbsErr,
          matchedVars: metrics.matchedVars,
          totalRefVars: metrics.totalRefVars,
        },
      });
    } catch (err) {
      results.push({
        language: "sbml",
        caseId: `sbml-suite/${id}`,
        source: "sbmlteam/sbml-test-suite",
        status: "ERROR",
        keyMetric: "-",
        notes: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - t0),
      });
    }
  }

  return results;
}

// ── Suite 2: AMPL (diet.mod + diet.dat) ───────────────────────────────────────

async function runAmplSuite(force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const base = "https://raw.githubusercontent.com/ampl/amplpy/master/examples/models/diet";
  try {
    const [modRes, datRes] = await Promise.all([
      fetchCachedText("ampl/diet.mod", `${base}/diet.mod`, force),
      fetchCachedText("ampl/diet.dat", `${base}/diet.dat`, force),
    ]);

    const model = parseAmplModel(modRes.text);
    const data = parseAmplData(datRes.text);
    const problem = instantiateAmpl(model, data);
    const sol = await solveAmpl(problem);

    const refCost = 118.0594032; // Official AMPL Book (Ch. 2) diet.mod + diet.dat optimal objective ($118.06)
    const obj = sol.objectiveValue ?? Number.NaN;
    const absErr = Math.abs(obj - refCost);
    const isOptimal = String(sol.status).toLowerCase().includes("optimal");
    const pass = isOptimal && Number.isFinite(obj) && absErr <= 1e-3;

    return [
      {
        language: "ampl",
        caseId: "amplpy/diet",
        source: "ampl/amplpy",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `obj=${Number.isFinite(obj) ? obj.toFixed(4) : "NaN"} (ref ${refCost.toFixed(2)})`,
        notes: `status=${sol.status}, absErr=${formatSci(absErr)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: modRes.cached && datRes.cached,
        metrics: {
          status: sol.status,
          objectiveValue: obj,
          referenceObjective: refCost,
          absErr,
        },
      },
    ];
  } catch (err) {
    return [
      {
        language: "ampl",
        caseId: "amplpy/diet",
        source: "ampl/amplpy",
        status: "ERROR",
        keyMetric: "-",
        notes: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - t0),
      },
    ];
  }
}

// ── Suite 3: Modelica (MAP-LIB ReferenceResults + Local MSL) ──────────────────

async function runModelicaSuite(force: boolean): Promise<CaseResult[]> {
  const mslCandidates = [
    path.resolve(REPO_ROOT, "data/libraries/Modelica/4.1.0/extracted/Modelica"),
    path.resolve(REPO_ROOT, "data/libraries/Modelica/4.0.0/extracted/Modelica"),
  ];
  const mslDir = mslCandidates.find((p) => fs.existsSync(p));

  const cases = [
    {
      fqn: "Modelica.Mechanics.Rotational.Examples.First",
      csvPath: "Modelica/Mechanics/Rotational/Examples/First/First.csv",
    },
    {
      fqn: "Modelica.Electrical.Analog.Examples.ChuaCircuit",
      csvPath: "Modelica/Electrical/Analog/Examples/ChuaCircuit/ChuaCircuit.csv",
    },
  ];

  if (!mslDir) {
    return cases.map((c) => ({
      language: "modelica",
      caseId: c.fqn,
      source: "modelica/MAP-LIB_ReferenceResults",
      status: "SKIP" as const,
      keyMetric: "-",
      notes: "Local MSL extracted library not found in data/libraries/Modelica/{4.1.0,4.0.0}",
      durationMs: 0,
    }));
  }

  let ctx: Context | null = null;
  const results: CaseResult[] = [];

  for (const c of cases) {
    const t0 = performance.now();
    const url = `https://raw.githubusercontent.com/modelica/MAP-LIB_ReferenceResults/master/${c.csvPath}`;
    try {
      const csvRes = await fetchCachedText(`modelica/${path.basename(c.csvPath)}`, url, force);

      if (!ctx) {
        await ensureRuntimeWasmExports();
        const modelicaWasm = path.resolve(REPO_ROOT, "languages/modelica/dist/parser.wasm");
        const { parser } = await createModelicaWasmParser(modelicaWasm);
        Context.registerParser(".mo", parser as unknown as Parameters<typeof Context.registerParser>[1]);
        ctx = new Context(new LocalNodeFileSystem());
        await ctx.addLibrary(mslDir);
      }

      const arena = ctx.flattenArena(c.fqn, undefined, undefined, { backend: "hybrid" });
      if (!arena) {
        throw new Error(`Flattening ${c.fqn} returned null`);
      }

      const { headers, rows } = parseCsvTable(csvRes.text);
      const timeIdx = headers.findIndex((h) => h.toLowerCase() === "time");
      if (timeIdx === -1 || rows.length === 0) {
        throw new Error(`Malformed MAP-LIB reference CSV for ${c.fqn}`);
      }

      const refTimes = rows.map((r) => r[timeIdx]!);
      const exp = arena.experiment;
      const startTime = exp?.startTime ?? refTimes[0] ?? 0;
      const stopTime = exp?.stopTime ?? refTimes[refTimes.length - 1] ?? 1;
      const intervals = exp?.numberOfIntervals ?? Math.max(refTimes.length - 1, 500);

      const outIds: number[] = [];
      for (let i = 0; i < arena.varCount; i++) {
        outIds.push(arena.getVarNameId(i));
      }

      const baseSimOpts = {
        startTime,
        stopTime,
        numberOfIntervals: intervals,
        outputStringIds: outIds,
      };

      let msRes: Awaited<ReturnType<typeof simulateArena>> | undefined;
      try {
        msRes = await simulateArena(arena as unknown as Parameters<typeof simulateArena>[0], {
          ...baseSimOpts,
          solver: "dopri5",
          atol: 1e-7,
          rtol: 1e-7,
        });
        if (
          !msRes?.y?.length ||
          !msRes.y.every((row: ArrayLike<number>) => row.length === 0 || Number.isFinite(row[0]))
        ) {
          msRes = undefined;
        }
      } catch {
        msRes = undefined;
      }
      if (!msRes) {
        msRes = await simulateArena(arena as unknown as Parameters<typeof simulateArena>[0], baseSimOpts);
      }

      const simTimes = Array.from(msRes.t ?? []);
      const simSeries = new Map<string, number[]>();
      const stateNames: string[] = msRes.states ?? [];
      for (let sIdx = 0; sIdx < stateNames.length; sIdx++) {
        const name = stateNames[sIdx]!;
        const vals: number[] = [];
        for (let p = 0; p < msRes.y.length; p++) {
          vals.push(msRes.y[p]![sIdx]!);
        }
        simSeries.set(name, vals);
      }

      const refSeries = new Map<string, number[]>();
      for (let col = 0; col < headers.length; col++) {
        if (col === timeIdx) continue;
        const h = headers[col]!;
        // Skip time derivatives unless emitted verbatim in arena states
        if (!simSeries.has(h) && h.startsWith("der(")) continue;
        refSeries.set(
          h,
          rows.map((r) => r[col]!),
        );
      }

      const metrics = compareTrajectories(refTimes, refSeries, simTimes, simSeries);
      const pass = metrics.matchedVars > 0 && Number.isFinite(metrics.nmre) && metrics.nmre < 1e-2;
      results.push({
        language: "modelica",
        caseId: c.fqn.split(".").slice(-1)[0]!,
        source: "modelica/MAP-LIB_ReferenceResults",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `NMRE=${formatSci(metrics.nmre)} RMSE=${formatSci(metrics.rmse)}`,
        notes: `${metrics.matchedVars}/${metrics.totalRefVars} signals matched (worst: ${metrics.worstVar})`,
        durationMs: Math.round(performance.now() - t0),
        cached: csvRes.cached,
        metrics: {
          nmre: metrics.nmre,
          rmse: metrics.rmse,
          maxAbsErr: metrics.maxAbsErr,
          matchedVars: metrics.matchedVars,
          totalRefVars: metrics.totalRefVars,
          simSteps: simTimes.length,
        },
      });
    } catch (err) {
      results.push({
        language: "modelica",
        caseId: c.fqn.split(".").slice(-1)[0]!,
        source: "modelica/MAP-LIB_ReferenceResults",
        status: "ERROR",
        keyMetric: "-",
        notes: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - t0),
      });
    }
  }

  return results;
}

// ── Suite 4: PSS/E (CURENT/andes IEEE-14 AC Power Flow) ───────────────────────

async function ensureRuntimeWasmExports(): Promise<void> {
  await initBltWasm();
  // sparse_lu.ts also reads getDefaultWasmExports(); make sure packages/runtime/dist WASM is populated
  const runtimeMod = (await import("@modelscript/runtime")) as Record<string, unknown>;
  if (typeof runtimeMod["getDefaultWasmExports"] === "function") {
    const getExp = runtimeMod["getDefaultWasmExports"] as () => unknown;
    if (!getExp() && typeof runtimeMod["setCachedWasmExports"] === "function") {
      const wasmPath = path.resolve(REPO_ROOT, "packages/runtime/build/release.wasm");
      if (fs.existsSync(wasmPath)) {
        const bytes = fs.readFileSync(wasmPath);
        const compiled = await WebAssembly.instantiate(bytes, {
          env: {
            abort: () => {
              throw new Error("WASM abort");
            },
          },
        });
        (runtimeMod["setCachedWasmExports"] as (exp: unknown) => void)(compiled.instance.exports);
      }
    }
  }
}

async function runPsseSuite(force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/CURENT/andes/master/andes/cases/ieee14/ieee14.raw";
  try {
    await ensureRuntimeWasmExports();
    const rawRes = await fetchCachedText("psse/ieee14.raw", url, force);
    const parsedCase = parseRaw(rawRes.text);
    const sol = solvePowerFlowFromRawText(rawRes.text, {
      algorithm: "newton_raphson",
      tolerance: 1e-8,
    });

    let maxVmErr = 0;
    let maxVaErr = 0;
    let worstBus = -1;
    let matched = 0;
    for (const b of sol.buses) {
      const refBus = parsedCase.buses.get(b.busNumber);
      if (!refBus) continue;
      matched++;
      const vmErr = Math.abs(b.vm - refBus.vm);
      const vaErr = Math.abs(b.va - refBus.va);
      if (vmErr > maxVmErr) {
        maxVmErr = vmErr;
        worstBus = b.busNumber;
      }
      if (vaErr > maxVaErr) maxVaErr = vaErr;
    }

    const pass = sol.converged && matched === 14 && maxVmErr < 5e-3 && maxVaErr < 0.25;
    return [
      {
        language: "psse",
        caseId: "andes/ieee14.raw",
        source: "CURENT/andes",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `max|dVm|=${formatSci(maxVmErr)} max|dVa|=${maxVaErr.toFixed(3)}deg`,
        notes: `converged=${sol.converged} iters=${sol.iterations} buses=${matched}/14 vs PSS/E32 raw (worst bus ${worstBus})`,
        durationMs: Math.round(performance.now() - t0),
        cached: rawRes.cached,
        metrics: {
          converged: sol.converged,
          iterations: sol.iterations,
          maxMismatchPu: sol.maxMismatchPu,
          maxVmErr,
          maxVaErr,
          matchedBuses: matched,
        },
      },
    ];
  } catch (err) {
    return [
      {
        language: "psse",
        caseId: "andes/ieee14.raw",
        source: "CURENT/andes",
        status: "ERROR",
        keyMetric: "-",
        notes: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - t0),
      },
    ];
  }
}

// ── Suite 5: URDF (bullet3 KUKA iiwa7 Kinematics & RNEA Dynamics) ──────────────

async function runUrdfSuite(force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/bulletphysics/bullet3/master/data/kuka_iiwa/model.urdf";
  try {
    const urdfRes = await fetchCachedText("urdf/kuka_iiwa.urdf", url, force);
    const robot = parseUrdf(urdfRes.text);

    // Compose SE(3) joint origins (accounting for RPY rotations in KUKA iiwa frames) along chain to link_7
    type Mat3 = [number, number, number, number, number, number, number, number, number];
    const rpyToMat = (r: number, p: number, y: number): Mat3 => {
      const cr = Math.cos(r),
        sr = Math.sin(r);
      const cp = Math.cos(p),
        sp = Math.sin(p);
      const cy = Math.cos(y),
        sy = Math.sin(y);
      return [
        cy * cp,
        cy * sp * sr - sy * cr,
        cy * sp * cr + sy * sr,
        sy * cp,
        sy * sp * sr + cy * cr,
        sy * sp * cr - cy * sr,
        -sp,
        cp * sr,
        cp * cr,
      ];
    };
    const mulMat = (A: Mat3, B: Mat3): Mat3 => [
      A[0] * B[0] + A[1] * B[3] + A[2] * B[6],
      A[0] * B[1] + A[1] * B[4] + A[2] * B[7],
      A[0] * B[2] + A[1] * B[5] + A[2] * B[8],
      A[3] * B[0] + A[4] * B[3] + A[5] * B[6],
      A[3] * B[1] + A[4] * B[4] + A[5] * B[7],
      A[3] * B[2] + A[4] * B[5] + A[5] * B[8],
      A[6] * B[0] + A[7] * B[3] + A[8] * B[6],
      A[6] * B[1] + A[7] * B[4] + A[8] * B[7],
      A[6] * B[2] + A[7] * B[5] + A[8] * B[8],
    ];
    const mulVec = (A: Mat3, v: [number, number, number]): [number, number, number] => [
      A[0] * v[0] + A[1] * v[1] + A[2] * v[2],
      A[3] * v[0] + A[4] * v[1] + A[5] * v[2],
      A[6] * v[0] + A[7] * v[1] + A[8] * v[2],
    ];

    const jointByChild = new Map(Array.from(robot.joints.values()).map((j) => [j.childLink, j]));
    const chain: NonNullable<ReturnType<typeof jointByChild.get>>[] = [];
    let cur = "lbr_iiwa_link_7";
    while (jointByChild.has(cur)) {
      const j = jointByChild.get(cur)!;
      chain.unshift(j);
      cur = j.parentLink;
    }

    let R: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    let pExpected: [number, number, number] = [0, 0, 0];
    for (const j of chain) {
      const t = j.origin?.xyz ?? { x: 0, y: 0, z: 0 };
      const rpy = j.origin?.rpy ?? { x: 0, y: 0, z: 0 };
      const dp = mulVec(R, [t.x, t.y, t.z]);
      pExpected = [pExpected[0] + dp[0], pExpected[1] + dp[1], pExpected[2] + dp[2]];
      R = mulMat(R, rpyToMat(rpy.x, rpy.y, rpy.z));
    }
    const expectedZeroZ = pExpected[2];

    const posesZero = computeForwardKinematics(robot, {});
    const eeZero = posesZero.get("lbr_iiwa_link_7");
    if (!eeZero) {
      throw new Error("Missing end-effector link lbr_iiwa_link_7 in FK output");
    }

    const zeroZErr = Math.abs(eeZero.position[2] - expectedZeroZ);
    const zeroXYErr = Math.hypot(eeZero.position[0] - pExpected[0], eeZero.position[1] - pExpected[1]);

    // Check RNEA inverse dynamics: at vertical upright pose q=0 with stationary qd=qdd=0,
    // lateral link COM offsets yield tiny residual torque (< 0.05 Nm), whereas at q[joint_2] = pi/2
    // (arm horizontal), shoulder pitch torque must balance the arm mass (> 20 Nm).
    const zeroQ = new Map<string, number>();
    const zeroQd = new Map<string, number>();
    const zeroQdd = new Map<string, number>();
    const rneaZero = computeInverseDynamicsRnea(robot, zeroQ, zeroQd, zeroQdd, 9.80665);
    let maxZeroTau = 0;
    for (const tau of rneaZero.jointTorques.values()) {
      maxZeroTau = Math.max(maxZeroTau, Math.abs(tau));
    }

    const bentQ = new Map<string, number>([["lbr_iiwa_joint_2", Math.PI / 2]]);
    const rneaBent = computeInverseDynamicsRnea(robot, bentQ, zeroQd, zeroQdd, 9.80665);
    const j2BentTau = Math.abs(rneaBent.jointTorques.get("lbr_iiwa_joint_2") ?? 0);

    // KUKA LBR iiwa7 bullet3 URDF upright flange height: 0.1575+0.2025+0.42+0.40+0.081 = 1.2610 m
    const pass =
      robot.joints.size >= 7 &&
      zeroZErr < 1e-6 &&
      zeroXYErr < 1e-6 &&
      Math.abs(eeZero.position[2] - 1.261) < 1e-4 &&
      maxZeroTau < 0.05 &&
      j2BentTau > 20;

    return [
      {
        language: "urdf",
        caseId: "bullet3/kuka_iiwa",
        source: "bulletphysics/bullet3",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `eeZ=${eeZero.position[2].toFixed(4)}m |j2Tau90|=${j2BentTau.toFixed(2)}Nm`,
        notes: `zErr=${formatSci(zeroZErr)} xyErr=${formatSci(zeroXYErr)} maxZeroTau=${formatSci(maxZeroTau)}Nm`,
        durationMs: Math.round(performance.now() - t0),
        cached: urdfRes.cached,
        metrics: {
          eeZ: eeZero.position[2],
          expectedZeroZ,
          zeroZErr,
          zeroXYErr,
          maxZeroTau,
          j2BentTau,
          jointCount: robot.joints.size,
        },
      },
    ];
  } catch (err) {
    return [
      {
        language: "urdf",
        caseId: "bullet3/kuka_iiwa",
        source: "bulletphysics/bullet3",
        status: "ERROR",
        keyMetric: "-",
        notes: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - t0),
      },
    ];
  }
}

// ── Suite 6: Verilog (Icarus ivtest addwide.v) ────────────────────────────────

async function runVerilogSuite(force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/steveicarus/ivtest/master/ivltests/addwide.v";
  try {
    const vRes = await fetchCachedText("verilog/addwide.v", url, force);
    const design = parseVerilog(vRes.text);

    // addwide.v testbench checks h == 13 at #85 after initial C=0, l=0, h=0 at #5 and #10 clock toggles:
    // posedges occur at t=15, 35, 55, 75 (4 rising edges of C)
    const steps = [
      { time: 5, inputs: { C: 0 } },
      { time: 15, inputs: { C: 1 } },
      { time: 25, inputs: { C: 0 } },
      { time: 35, inputs: { C: 1 } },
      { time: 45, inputs: { C: 0 } },
      { time: 55, inputs: { C: 1 } },
      { time: 65, inputs: { C: 0 } },
      { time: 75, inputs: { C: 1 } },
    ];

    const snaps = simulateVerilog(design, steps, { topModule: "source" });
    const last = snaps[snaps.length - 1];
    const hVal = last?.values["h"];
    const expectedH = 13;
    const pass = hVal === expectedH;

    return [
      {
        language: "verilog",
        caseId: "ivtest/addwide.v",
        source: "steveicarus/ivtest",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `h=${hVal ?? "undef"} (ref ${expectedH})`,
        notes: pass ? "4 posedges wide-const carry verified" : `final signal h=${last?.signals["h"] ?? "?"}`,
        durationMs: Math.round(performance.now() - t0),
        cached: vRes.cached,
        metrics: {
          h: hVal ?? -1,
          expectedH,
        },
      },
    ];
  } catch (err) {
    return [
      {
        language: "verilog",
        caseId: "ivtest/addwide.v",
        source: "steveicarus/ivtest",
        status: "ERROR",
        keyMetric: "-",
        notes: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - t0),
      },
    ];
  }
}

// ── Suite 7: FEA (CalculiX beam8p.inp + beam8p.dat.ref) ───────────────────────

function parseCalculixDatRefDisplacements(datText: string): {
  nodeCount: number;
  maxDisp: number;
  displacements: Map<number, [number, number, number]>;
} {
  const displacements = new Map<number, [number, number, number]>();
  let inDisp = false;
  let maxDisp = 0;

  for (const raw of datText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("displacements")) {
      inDisp = true;
      continue;
    }
    if (inDisp) {
      if (line.length === 0) {
        if (displacements.size > 0) break;
        continue;
      }
      const m = /^(\d+)\s+([+-]?\d+\.\d+E[+-]?\d+)\s+([+-]?\d+\.\d+E[+-]?\d+)\s+([+-]?\d+\.\d+E[+-]?\d+)/i.exec(line);
      if (m) {
        const nodeId = Number(m[1]);
        const vx = Number(m[2]);
        const vy = Number(m[3]);
        const vz = Number(m[4]);
        displacements.set(nodeId, [vx, vy, vz]);
        const mag = Math.hypot(vx, vy, vz);
        if (mag > maxDisp) maxDisp = mag;
      }
    }
  }
  return { nodeCount: displacements.size, maxDisp, displacements };
}

async function runFeaSuite(force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const base = "https://raw.githubusercontent.com/Dhondtguido/CalculiX/master/test";
  try {
    const [inpRes, refRes] = await Promise.all([
      fetchCachedText("fea/beam8p.inp", `${base}/beam8p.inp`, force),
      fetchCachedText("fea/beam8p.dat.ref", `${base}/beam8p.dat.ref`, force),
    ]);

    const ref = parseCalculixDatRefDisplacements(refRes.text);
    const props = extractFeaSlicingProperties(inpRes.text);

    const msDispMap = new Map<number, number>();
    let msMaxMag = 0;
    for (const [idStr, vec] of Object.entries(props.nodalDisplacements ?? {})) {
      const nodeId = Number(idStr);
      const mag = Math.hypot(vec[0], vec[1], vec[2]);
      msDispMap.set(nodeId, mag);
      if (mag > msMaxMag) msMaxMag = mag;
    }

    let matchedNodes = 0;
    let maxMagDiff = 0;
    for (const [nodeId, [rx, ry, rz]] of ref.displacements.entries()) {
      const msMag = msDispMap.get(nodeId);
      if (msMag === undefined) continue;
      matchedNodes++;
      const refMag = Math.hypot(rx, ry, rz);
      maxMagDiff = Math.max(maxMagDiff, Math.abs(msMag - refMag));
    }

    const msMax = props.maxDisplacementM ?? msMaxMag;
    const nodeCount = props.nodeCount ?? 0;
    const elemCount = props.elementCount ?? 0;
    const relMaxDiff = ref.maxDisp > 0 ? Math.abs(msMax - ref.maxDisp) / ref.maxDisp : 1;
    const pass = nodeCount > 0 && elemCount > 0 && matchedNodes > 0 && Number.isFinite(relMaxDiff) && relMaxDiff < 0.05;

    return [
      {
        language: "fea",
        caseId: "calculix/beam8p",
        source: "Dhondtguido/CalculiX",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `maxU=${formatSci(msMax)} (ref ${formatSci(ref.maxDisp)})`,
        notes: `nodes=${nodeCount}/${ref.nodeCount}, elems=${elemCount}, matchedDisp=${matchedNodes}, relErr=${formatSci(relMaxDiff)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: inpRes.cached && refRes.cached,
        metrics: {
          msNodeCount: nodeCount,
          refNodeCount: ref.nodeCount,
          msElementCount: elemCount,
          msMaxDisp: msMax,
          refMaxDisp: ref.maxDisp,
          relMaxDiff,
          matchedDispNodes: matchedNodes,
        },
      },
    ];
  } catch (err) {
    return [
      {
        language: "fea",
        caseId: "calculix/beam8p",
        source: "Dhondtguido/CalculiX",
        status: "ERROR",
        keyMetric: "-",
        notes: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - t0),
      },
    ];
  }
}

// ── Suite 8: CFD (SU2 inv_NACA0012.cfg) ───────────────────────────────────────

async function runCfdSuite(force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const cfgUrl = "https://raw.githubusercontent.com/su2code/SU2/master/TestCases/euler/naca0012/inv_NACA0012.cfg";
  const meshUrl = "https://raw.githubusercontent.com/su2code/TestCases/master/euler/naca0012/mesh_NACA0012_inv.su2";
  try {
    const [cfgRes, meshRes] = await Promise.all([
      fetchCachedText("cfd/inv_NACA0012.cfg", cfgUrl, force),
      fetchCachedText("cfd/mesh_NACA0012_inv.su2", meshUrl, force),
    ]);

    const props = extractCfdSlicingProperties(cfgRes.text);
    // AGARD / SU2 Euler NACA0012 M=0.80, AoA=1.25 deg reference coefficients
    const refCl = 0.3516;
    const refCd = 0.0226;
    const cl = props.cl ?? Number.NaN;
    const cd = props.cd ?? Number.NaN;
    const machNumber = props.machNumber ?? Number.NaN;
    const aoaDeg = props.aoaDeg ?? Number.NaN;
    const converged = props.converged ?? false;
    const clErr = Math.abs(cl - refCl) / refCl;
    const cdErr = Math.abs(cd - refCd) / refCd;
    const meshSizeKB = Math.round(meshRes.text.length / 1024);

    const pass = converged && Number.isFinite(clErr) && Number.isFinite(cdErr) && clErr < 0.05 && cdErr < 0.1;

    return [
      {
        language: "cfd",
        caseId: "su2/inv_NACA0012",
        source: "su2code/SU2",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `CL=${cl.toFixed(4)} CD=${cd.toFixed(4)}`,
        notes: `ref CL~${refCl} CD~${refCd} (M=${machNumber} AoA=${aoaDeg}, mesh=${meshSizeKB}KB unused by cfg-only estimator)`,
        durationMs: Math.round(performance.now() - t0),
        cached: cfgRes.cached && meshRes.cached,
        metrics: {
          cl,
          cd,
          refCl,
          refCd,
          clRelErr: clErr,
          cdRelErr: cdErr,
          machNumber,
          aoaDeg,
          converged,
        },
      },
    ];
  } catch (err) {
    return [
      {
        language: "cfd",
        caseId: "su2/inv_NACA0012",
        source: "su2code/SU2",
        status: "ERROR",
        keyMetric: "-",
        notes: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - t0),
      },
    ];
  }
}

// ── Suite 9: MPS (Netlib AFIRO LP) ────────────────────────────────────────────

async function runMpsSuite(force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/ERGO-Code/HiGHS/master/check/instances/afiro.mps";
  try {
    const mpsRes = await fetchCachedText("mps/afiro.mps", url, force);
    const sol = solveMps(mpsRes.text);
    const refObj = -464.75314286; // Netlib LP afiro exact global optimum
    const absErr = Math.abs(sol.objectiveValue - refObj);
    const isOptimal = String(sol.status).toLowerCase().includes("optimal");
    const pass = isOptimal && Number.isFinite(sol.objectiveValue) && absErr <= 1e-3;
    return [
      {
        language: "mps",
        caseId: "netlib/afiro.mps",
        source: "ERGO-Code/HiGHS",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `obj=${sol.objectiveValue.toFixed(6)} (ref ${refObj.toFixed(4)})`,
        notes: `status=${sol.status} iters=${sol.iterations} absErr=${formatSci(absErr)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: mpsRes.cached,
        metrics: {
          status: sol.status,
          objectiveValue: sol.objectiveValue,
          referenceObjective: refObj,
          absErr,
          iterations: sol.iterations,
        },
      },
    ];
  } catch (err) {
    return [
      {
        language: "mps",
        caseId: "netlib/afiro.mps",
        source: "ERGO-Code/HiGHS",
        status: "ERROR",
        keyMetric: "-",
        notes: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - t0),
      },
    ];
  }
}

// ── Suite 10: MATPOWER (case9 & case14 AC Power Flow) ─────────────────────────

async function runMatpowerSuite(force: boolean): Promise<CaseResult[]> {
  await ensureRuntimeWasmExports();
  const cases: Array<{ id: string; refVm: Record<number, number> }> = [
    {
      id: "case9",
      refVm: {
        1: 1.04,
        2: 1.025,
        3: 1.025,
        4: 1.0258,
        5: 1.0127,
        6: 1.0324,
        7: 1.0159,
        8: 1.0258,
        9: 0.9956,
      },
    },
    {
      id: "case14",
      refVm: {
        1: 1.06,
        2: 1.045,
        3: 1.01,
        4: 1.0177,
        5: 1.0195,
        6: 1.07,
        7: 1.0615,
        8: 1.09,
        9: 1.0559,
        10: 1.051,
        11: 1.0569,
        12: 1.0552,
        13: 1.0504,
        14: 1.0355,
      },
    },
  ];

  const results: CaseResult[] = [];
  for (const c of cases) {
    const t0 = performance.now();
    const url = `https://raw.githubusercontent.com/MATPOWER/matpower/master/data/${c.id}.m`;
    try {
      const mRes = await fetchCachedText(`matpower/${c.id}.m`, url, force);
      const mpc = parseMatpowerCase(mRes.text);
      const psseCase = matpowerToPsseRaw(mpc);
      const sol = solvePowerFlow(psseCase, { algorithm: "newton_raphson", tolerance: 1e-8 });

      const expectedCount = Object.keys(c.refVm).length;
      let maxVmErr = 0;
      let worstBus = -1;
      let matched = 0;
      for (const b of sol.buses) {
        const expected = c.refVm[b.busNumber];
        if (expected === undefined) continue;
        matched++;
        const err = Math.abs(b.vm - expected);
        if (err > maxVmErr) {
          maxVmErr = err;
          worstBus = b.busNumber;
        }
      }

      const pass = sol.converged && matched === expectedCount && maxVmErr < 5e-3;
      results.push({
        language: "matpower",
        caseId: `matpower/${c.id}.m`,
        source: "MATPOWER/matpower",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `max|dVm|=${formatSci(maxVmErr)} pu`,
        notes: `converged=${sol.converged} iters=${sol.iterations} buses=${matched}/${expectedCount} (worst bus ${worstBus})`,
        durationMs: Math.round(performance.now() - t0),
        cached: mRes.cached,
        metrics: {
          converged: sol.converged,
          iterations: sol.iterations,
          maxMismatchPu: sol.maxMismatchPu,
          maxVmErr,
          matchedBuses: matched,
        },
      });
    } catch (err) {
      results.push({
        language: "matpower",
        caseId: `matpower/${c.id}.m`,
        source: "MATPOWER/matpower",
        status: "ERROR",
        keyMetric: "-",
        notes: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - t0),
      });
    }
  }
  return results;
}

// ── Suite 11: SPICE (ngspice filters/lowpass AC sweep) ────────────────────────

function parseNgspiceAcOut(outText: string): Array<{ freq: number; re: number; im: number }> {
  const rows: Array<{ freq: number; re: number; im: number }> = [];
  for (const raw of outText.split(/\r?\n/)) {
    const line = raw.trim();
    // Format: 0  1.000000e+03,  0.000000e+00  4.995070e-01,  -1.569248e-02
    const m =
      /^(\d+)\s+([+-]?\d+\.\d+e[+-]?\d+),\s+([+-]?\d+\.\d+e[+-]?\d+)\s+([+-]?\d+\.\d+e[+-]?\d+),\s+([+-]?\d+\.\d+e[+-]?\d+)/i.exec(
        line,
      );
    if (m) {
      rows.push({
        freq: Number(m[2]),
        re: Number(m[4]),
        im: Number(m[5]),
      });
    }
  }
  return rows;
}

async function runSpiceSuite(force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const base = "https://raw.githubusercontent.com/imr/ngspice/master/tests/filters";
  try {
    const [cirRes, outRes] = await Promise.all([
      fetchCachedText("spice/lowpass.cir", `${base}/lowpass.cir`, force),
      fetchCachedText("spice/lowpass.out", `${base}/lowpass.out`, force),
    ]);

    const refRows = parseNgspiceAcOut(outRes.text);
    const circuit = parseSpice(cirRes.text);
    const ac = solveAc(circuit, { variation: "DEC", points: 10, fstart: 1e3, fstop: 1e6 });
    const v2 = ac.nodeVoltages.get("2") ?? ac.nodeVoltages.get("v(2)") ?? ac.nodeVoltages.get("V(2)");
    if (!v2) {
      throw new Error(`Node '2' missing in SPICE AC output (keys: ${Array.from(ac.nodeVoltages.keys()).join(", ")})`);
    }

    let matchedPts = 0;
    let maxComplexErr = 0;
    let sqErr = 0;
    const n = Math.min(refRows.length, ac.frequency.length);
    for (let i = 0; i < refRows.length; i++) {
      const ref = refRows[i]!;
      // Find closest simulated frequency point
      let bestIdx = 0;
      let bestDf = Infinity;
      for (let j = 0; j < ac.frequency.length; j++) {
        const df = Math.abs(ac.frequency[j]! - ref.freq) / Math.max(ref.freq, 1);
        if (df < bestDf) {
          bestDf = df;
          bestIdx = j;
        }
      }
      if (bestDf > 1e-3) continue;
      matchedPts++;
      const simRe = v2.real[bestIdx]!;
      const simIm = v2.imag[bestIdx]!;
      const err = Math.hypot(simRe - ref.re, simIm - ref.im);
      sqErr += err * err;
      if (err > maxComplexErr) maxComplexErr = err;
    }

    const rmse = matchedPts > 0 ? Math.sqrt(sqErr / matchedPts) : Number.NaN;
    const pass = n > 0 && matchedPts >= 25 && maxComplexErr < 1e-3;
    return [
      {
        language: "spice",
        caseId: "ngspice/lowpass",
        source: "imr/ngspice",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `max|dV2|=${formatSci(maxComplexErr)} RMSE=${formatSci(rmse)}`,
        notes: `${matchedPts}/${refRows.length} AC frequency points (1kHz..1MHz)`,
        durationMs: Math.round(performance.now() - t0),
        cached: cirRes.cached && outRes.cached,
        metrics: {
          matchedPts,
          refPts: refRows.length,
          maxComplexErr,
          rmse,
        },
      },
    ];
  } catch (err) {
    return [
      {
        language: "spice",
        caseId: "ngspice/lowpass",
        source: "imr/ngspice",
        status: "ERROR",
        keyMetric: "-",
        notes: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - t0),
      },
    ];
  }
}

// ── Suite 12: EPANET (Net1 Water Distribution Hydraulics) ─────────────────────

async function runEpanetSuite(force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/OpenWaterAnalytics/EPANET/dev/tests/data/net1.inp";
  try {
    const inpRes = await fetchCachedText("epanet/net1.inp", url, force);
    const net = parseInp(inpRes.text, "net1.inp");
    const res = solveHydraulics(net);

    // EPA EPANET 2.2 Net1 initial hour-0 hydraulic heads (ft converted to m: 1 ft = 0.3048 m)
    const FT_TO_M = 0.3048;
    const refHeadsFt: Record<string, number> = {
      "10": 1004.35,
      "11": 985.23,
      "12": 970.07,
      "13": 968.87,
      "21": 971.55,
      "22": 980.42,
      "23": 978.12,
      "31": 967.44,
      "32": 977.59,
    };

    let matched = 0;
    let maxRelErr = 0;
    let worstNode = "";
    for (const [id, refFt] of Object.entries(refHeadsFt)) {
      const simM = res.nodeHeads.get(id);
      if (simM === undefined) continue;
      matched++;
      const refM = refFt * FT_TO_M;
      const relErr = Math.abs(simM - refM) / refM;
      if (relErr > maxRelErr) {
        maxRelErr = relErr;
        worstNode = id;
      }
    }

    const pass = res.converged && matched === 9 && maxRelErr < 0.02;
    return [
      {
        language: "epanet",
        caseId: "owa/net1.inp",
        source: "OpenWaterAnalytics/EPANET",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `maxRelHeadErr=${formatSci(maxRelErr)}`,
        notes: `converged=${res.converged} iters=${res.iterations} junctions=${matched}/9 (worst ${worstNode})`,
        durationMs: Math.round(performance.now() - t0),
        cached: inpRes.cached,
        metrics: {
          converged: res.converged,
          iterations: res.iterations,
          matchedJunctions: matched,
          maxRelHeadErr: maxRelErr,
        },
      },
    ];
  } catch (err) {
    return [
      {
        language: "epanet",
        caseId: "owa/net1.inp",
        source: "OpenWaterAnalytics/EPANET",
        status: "ERROR",
        keyMetric: "-",
        notes: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - t0),
      },
    ];
  }
}

// ── Suite 13: OpenDSS (IEEE 4-Bus Y-Y Balanced Distribution Power Flow) ────────

async function runOpenDssSuite(force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url =
    "https://raw.githubusercontent.com/dss-extensions/electricdss-tst/master/Version8/Distrib/IEEETestCases/4Bus-YY-Bal/4Bus-YY-Bal.DSS";
  try {
    const dssRes = await fetchCachedText("opendss/4Bus-YY-Bal.DSS", url, force);
    const deck = parseOpenDss(dssRes.text, "4Bus-YY-Bal.DSS");
    const sol = solveAdmittancePowerFlow(deck);

    // Kersting / IEEE PES 4-Bus Y-Y Balanced 3-phase L-N voltage magnitudes (p.u.)
    const refPhasesPu: Record<string, [number, number, number]> = {
      n2: [0.9871, 0.9917, 0.9891],
      n3: [0.936, 0.9447, 0.9397],
      n4: [0.7986, 0.8581, 0.8248],
    };
    const busesLower = new Map<string, [number, number, number]>();
    for (const [k, v] of sol.buses.entries()) {
      busesLower.set(k.toLowerCase(), [v.vMagPuA, v.vMagPuB, v.vMagPuC]);
    }

    let matched = 0;
    let maxVmErr = 0;
    let worstBus = "";
    const detail: string[] = [];
    for (const [bName, expPh] of Object.entries(refPhasesPu)) {
      const gotPh = busesLower.get(bName);
      if (!gotPh) continue;
      matched++;
      detail.push(`${bName}.A=${gotPh[0].toFixed(4)}`);
      for (let ph = 0; ph < 3; ph++) {
        const err = Math.abs(gotPh[ph]! - expPh[ph]!);
        if (err > maxVmErr) {
          maxVmErr = err;
          worstBus = `${bName}.${"ABC"[ph]}`;
        }
      }
    }

    const pass = sol.converged && matched === 3 && maxVmErr < 5e-3;
    return [
      {
        language: "opendss",
        caseId: "ieee-4bus/4Bus-YY-Bal",
        source: "dss-extensions/electricdss-tst",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `max|dVm|=${formatSci(maxVmErr)} pu`,
        notes: `${detail.join(" ")} (converged=${sol.converged} iters=${sol.iterations}, worst=${worstBus})`,
        durationMs: Math.round(performance.now() - t0),
        cached: dssRes.cached,
        metrics: {
          converged: sol.converged,
          iterations: sol.iterations,
          matchedBuses: matched,
          maxVmErr,
        },
      },
    ];
  } catch (err) {
    return [
      {
        language: "opendss",
        caseId: "ieee-4bus/4Bus-YY-Bal",
        source: "dss-extensions/electricdss-tst",
        status: "ERROR",
        keyMetric: "-",
        notes: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - t0),
      },
    ];
  }
}

// ── Suite 14: PHREEQC (USGS Example 1 Seawater Speciation) ────────────────────

async function runPhreeqcSuite(force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const base = "https://raw.githubusercontent.com/usgs-coupled/phreeqc3/master/examples";
  try {
    const [inRes, outRes] = await Promise.all([
      fetchCachedText("phreeqc/ex1", `${base}/ex1`, force),
      fetchCachedText("phreeqc/ex1.out", `${base}/ex1.out`, force),
    ]);

    const m = /Ionic strength \(mol\/kgw\)\s*=\s*([+-]?[\d.eE+-]+)/i.exec(outRes.text);
    const refI = m ? Number(m[1]) : 0.6737;

    const doc = parsePhreeqc(inRes.text, "ex1");
    const res = solvePhreeqcSpeciation(doc);
    const relIErr = Math.abs(res.ionicStrength - refI) / Math.max(refI, 1e-12);
    const phErr = Math.abs(res.pH - 8.22);
    const pass = Number.isFinite(relIErr) && relIErr < 0.05 && phErr < 0.05;

    return [
      {
        language: "phreeqc",
        caseId: "usgs/ex1",
        source: "usgs-coupled/phreeqc3",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `I=${res.ionicStrength.toFixed(4)} (ref ${refI.toFixed(4)})`,
        notes: `pH=${res.pH.toFixed(2)} relIErr=${formatSci(relIErr)} chargeErr=${res.percentChargeError.toFixed(2)}%`,
        durationMs: Math.round(performance.now() - t0),
        cached: inRes.cached && outRes.cached,
        metrics: {
          ionicStrength: res.ionicStrength,
          refIonicStrength: refI,
          relIErr,
          pH: res.pH,
          percentChargeError: res.percentChargeError,
        },
      },
    ];
  } catch (err) {
    return [
      {
        language: "phreeqc",
        caseId: "usgs/ex1",
        source: "usgs-coupled/phreeqc3",
        status: "ERROR",
        keyMetric: "-",
        notes: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - t0),
      },
    ];
  }
}

// ── Suite 15: Cantera (h2o2.yaml Constant-Volume Auto-Ignition) ───────────────

async function runCanteraSuite(force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/Cantera/cantera/main/data/h2o2.yaml";
  try {
    const yamlRes = await fetchCachedText("cantera/h2o2.yaml", url, force);
    const doc = parseCantera(yamlRes.text, "h2o2.yaml");
    const res = solveCanteraReactor(doc, {
      temperature: 1200,
      pressure: 101325,
      initialMoleFractions: { H2: 2 / 3, O2: 1 / 3 },
      duration: 1e-3,
      energy: "adiabatic",
      reactorType: "constant-volume",
    });

    const hInit = res.elementTotalsInitial["H"] ?? 0;
    const hFinal = res.elementTotalsFinal["H"] ?? 0;
    const oInit = res.elementTotalsInitial["O"] ?? 0;
    const oFinal = res.elementTotalsFinal["O"] ?? 0;
    const hRelErr = hInit > 0 ? Math.abs(hFinal - hInit) / hInit : 1;
    const oRelErr = oInit > 0 ? Math.abs(oFinal - oInit) / oInit : 1;
    const maxElemErr = Math.max(hRelErr, oRelErr);
    const xH2O = res.finalMoleFractions["H2O"] ?? 0;

    // Exact UV thermodynamic equilibrium for 2 H2 + O2 at T0=1200K, P0=101325Pa (h2o2.yaml NASA-7):
    // T_eq = 3368.77 K, X_eq(H2O) = 0.4696 (rest H2/OH/H/O2/O due to high-T dissociation)
    const refTeq = 3368.77;
    const refXH2O = 0.469638;
    const tErr = Math.abs(res.finalTemperature - refTeq);
    const xErr = Math.abs(xH2O - refXH2O);

    const pass =
      res.timePoints.length > 10 && Number.isFinite(maxElemErr) && maxElemErr < 1e-3 && tErr < 10.0 && xErr < 0.01;

    return [
      {
        language: "cantera",
        caseId: "cantera/h2o2-ignition",
        source: "Cantera/cantera",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `T_end=${res.finalTemperature.toFixed(1)}K X(H2O)=${xH2O.toFixed(3)}`,
        notes: `${res.stepsCount} steps, elemConservationErr=${formatSci(maxElemErr)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: yamlRes.cached,
        metrics: {
          stepsCount: res.stepsCount,
          finalTemperature: res.finalTemperature,
          finalXH2O: xH2O,
          maxElemRelErr: maxElemErr,
        },
      },
    ];
  } catch (err) {
    return [
      {
        language: "cantera",
        caseId: "cantera/h2o2-ignition",
        source: "Cantera/cantera",
        status: "ERROR",
        keyMetric: "-",
        notes: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - t0),
      },
    ];
  }
}

// ── Main Runner & Table Formatting ────────────────────────────────────────────

function printTable(results: CaseResult[]): void {
  const cols = [
    { header: "Language", width: 10, get: (r: CaseResult) => r.language },
    { header: "Case", width: 18, get: (r: CaseResult) => r.caseId },
    { header: "Status", width: 6, get: (r: CaseResult) => r.status },
    { header: "Key Metric", width: 32, get: (r: CaseResult) => r.keyMetric },
    { header: "Time", width: 7, get: (r: CaseResult) => `${r.durationMs}ms` },
    { header: "Notes", width: 52, get: (r: CaseResult) => r.notes },
  ];

  const pad = (s: string, w: number): string =>
    s.length >= w ? s.slice(0, w - 1) + "…" : s + " ".repeat(w - s.length);

  const sep = cols.map((c) => "-".repeat(c.width)).join(" | ");
  const headerLine = cols.map((c) => pad(c.header, c.width)).join(" | ");

  console.log("");
  console.log(headerLine);
  console.log(sep);
  for (const r of results) {
    console.log(cols.map((c) => pad(c.get(r), c.width)).join(" | "));
  }
  console.log("");

  const counts = {
    PASS: results.filter((r) => r.status === "PASS").length,
    FAIL: results.filter((r) => r.status === "FAIL").length,
    SKIP: results.filter((r) => r.status === "SKIP").length,
    ERROR: results.filter((r) => r.status === "ERROR").length,
  };
  console.log(
    `Summary: Total=${results.length} | PASS=${counts.PASS} | FAIL=${counts.FAIL} | SKIP=${counts.SKIP} | ERROR=${counts.ERROR}`,
  );
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const shouldRun = (lang: string): boolean => !opts.langs || opts.langs.has(lang);

  const runners: Array<[string, (force: boolean) => Promise<CaseResult[]>]> = [
    ["sbml", runSbmlSuite],
    ["ampl", runAmplSuite],
    ["modelica", runModelicaSuite],
    ["psse", runPsseSuite],
    ["urdf", runUrdfSuite],
    ["verilog", runVerilogSuite],
    ["fea", runFeaSuite],
    ["cfd", runCfdSuite],
    ["mps", runMpsSuite],
    ["matpower", runMatpowerSuite],
    ["spice", runSpiceSuite],
    ["epanet", runEpanetSuite],
    ["opendss", runOpenDssSuite],
    ["phreeqc", runPhreeqcSuite],
    ["cantera", runCanteraSuite],
    ...createPhase3Runners({ fetchCachedText, formatSci }),
    ...createPhase4Runners({ fetchCachedText, formatSci }),
    ...createPhase5ARunners({ fetchCachedText, formatSci }),
    ...createPhase5BRunners({ fetchCachedText, formatSci }),
    ...createPhase6ARunners({ fetchCachedText, formatSci }),
    ...createPhase6BRunners({ fetchCachedText, formatSci }),
    ...createPhase7ARunners({ fetchCachedText, formatSci }),
    ...createPhase7BRunners({ fetchCachedText, formatSci }),
    ...createPhase8ARunners({ fetchCachedText, formatSci }),
    ...createPhase8BRunners({ fetchCachedText, formatSci }),
    ...createPhase9ARunners({ fetchCachedText, formatSci }),
    ...createPhase9BRunners({ fetchCachedText, formatSci }),
    ...createPhase10ARunners({ fetchCachedText, formatSci }),
    ...createPhase10BRunners({ fetchCachedText, formatSci }),
  ];

  const allResults: CaseResult[] = [];
  for (const [lang, fn] of runners) {
    if (!shouldRun(lang)) continue;
    process.stdout.write(`Running ${lang} golden I/O suite...\n`);
    const res = await fn(opts.force);
    allResults.push(...res);
  }

  printTable(allResults);

  if (opts.reportJson) {
    const outPath = path.resolve(process.cwd(), opts.reportJson);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(
      outPath,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          summary: {
            total: allResults.length,
            pass: allResults.filter((r) => r.status === "PASS").length,
            fail: allResults.filter((r) => r.status === "FAIL").length,
            skip: allResults.filter((r) => r.status === "SKIP").length,
            error: allResults.filter((r) => r.status === "ERROR").length,
          },
          results: allResults,
        },
        null,
        2,
      ),
      "utf8",
    );
    console.log(`JSON report written to ${outPath}`);
  }

  if (opts.strict && allResults.some((r) => r.status === "FAIL" || r.status === "ERROR")) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
