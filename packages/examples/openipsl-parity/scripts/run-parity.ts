// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * 3-Way OpenIPSL 3.1.0 Cross-Verification Benchmark (IEEE 9-Bus & Kundur 2-Area):
 *   1. ModelScript Clean-Room PSS/E (`simulatePsseTransient`)
 *   2. ModelScript Projected OpenIPSL 3.1.0 (`Context.flattenArena` + `simulateArenaAsync`)
 *   3. OpenModelica (`omc`) + OpenIPSL 3.1.0 (`simulate(...)` CSV reference)
 *
 * Usage:
 *   npx tsx packages/examples/openipsl-parity/scripts/run-parity.ts
 */

import { createWasmParser } from "@modelscript/dsl/bindings";
import * as modelicaDiagramOps from "@modelscript/modelica/diagram";
import { AnnotationEvaluator, clearIconCache } from "@modelscript/modelica/diagram";
import {
  createModelicaQueryEngine,
  createModelicaWorkspaceIndex,
  injectPredefinedTypes,
} from "@modelscript/modelica/factory";
import { FIELD_NAMES as modelicaFieldNames, SYNTAX_NAMES as modelicaSyntaxNames } from "@modelscript/modelica/parser";
import {
  ensureBuiltInPsseLibraryRegistered,
  parseDyr,
  parseRaw,
  projectPsseToOpenIpsl,
  psseLanguage,
  simulatePsseTransient,
  solvePowerFlow,
} from "@modelscript/psse";
import { initBltWasm } from "@modelscript/runtime";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { TextDocument } from "vscode-languageserver-textdocument";
import { registerProjectionParityEndpoints } from "../../../../packages/lsp/src/handlers/projectionParityEndpoints.js";
import { globalLanguageRegistry } from "../../../../packages/lsp/src/registry/LanguageRegistry.js";
import { registerModelicaCorePlugin } from "../../../../packages/lsp/src/registry/modelica-core-plugin.js";
import { DocumentManager } from "../../../../packages/lsp/src/services/document-manager.js";
import { ParserService } from "../../../../packages/lsp/src/services/parser-service.js";
import { ValidationService } from "../../../../packages/lsp/src/services/validation-service.js";
import { WorkspaceManager } from "../../../../packages/lsp/src/services/workspace-manager.js";
import { BrowserFileSystem } from "../../../../packages/lsp/src/vfs/browser-file-system.js";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const exampleRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(exampleRoot, "../../..");
const workCacheDir = path.join(repoRoot, ".cache/openipsl-parity-bench");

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

const round = (n: number, digits = 4) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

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
    // Advance past duplicate timestamps at event boundaries to match post-event right limits
    let lo = 0;
    while (lo + 1 < tSrc.length && tSrc[lo + 1]! <= t) lo++;
    const t0 = tSrc[lo]!;
    if (Math.abs(t - t0) <= 1e-12 || lo + 1 >= tSrc.length) return ySrc[lo]!;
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

function renderParitySvg(opts: {
  title: string;
  signalLabel: string;
  t: number[];
  omc: number[];
  msOpenIpsl: number[];
  nativePsse: number[];
  psseDae?: number[] | undefined;
  andes?: number[] | undefined;
  rmseMsVsOmc: number;
  maxErrMsVsOmc: number;
  rmseNativeVsOmc: number;
  rmsePsseDaeVsOmc?: number | undefined;
  rmseAndesVsOmc?: number | undefined;
  msSimMs: number;
  omcSimMs: number;
  nativeSimMs: number;
  psseDaeMs?: number | undefined;
  andesSimMs?: number | undefined;
}): string {
  const W = 900;
  const H = 582;
  const padL = 72;
  const padR = 26;
  const plotW = W - padL - padR;

  // Top panel: Trajectories (below title + subtitle + 2-row legend)
  const topY0 = 104;
  const topH = 220;
  // Bottom panel: Residuals vs OMC
  const botY0 = 386;
  const botH = 138;

  const tMin = opts.t[0] ?? 0;
  const tMax = opts.t[opts.t.length - 1] ?? 2;
  const xOf = (tv: number) => padL + ((tv - tMin) / Math.max(1e-9, tMax - tMin)) * plotW;

  const allY = [
    ...opts.omc,
    ...opts.msOpenIpsl,
    ...opts.nativePsse,
    ...(opts.psseDae ?? []),
    ...(opts.andes ?? []),
  ].filter(Number.isFinite);
  let yMin = Math.min(...allY);
  let yMax = Math.max(...allY);
  const ySpan = Math.max(0.02, yMax - yMin);
  yMin -= ySpan * 0.1;
  yMax += ySpan * 0.1;
  const yTopOf = (v: number) => topY0 + topH - ((v - yMin) / (yMax - yMin)) * topH;

  const resMs = opts.msOpenIpsl.map((v, i) => v - (opts.omc[i] ?? 0));
  const resNat = opts.nativePsse.map((v, i) => v - (opts.omc[i] ?? 0));
  const resDae = opts.psseDae ? opts.psseDae.map((v, i) => v - (opts.omc[i] ?? 0)) : undefined;
  const resAndes = opts.andes ? opts.andes.map((v, i) => v - (opts.omc[i] ?? 0)) : undefined;
  const allRes = [...resMs, ...resNat, ...(resDae ?? []), ...(resAndes ?? []), 0].filter(Number.isFinite);
  const rAbsMax = Math.max(0.005, ...allRes.map((v) => Math.abs(v))) * 1.15;
  const rMin = -rAbsMax;
  const rMax = rAbsMax;
  const yBotOf = (v: number) => botY0 + botH - ((v - rMin) / (rMax - rMin)) * botH;

  const toPolyline = (ys: number[], mapY: (v: number) => number) =>
    opts.t.map((tv, i) => `${xOf(tv).toFixed(1)},${mapY(ys[i] ?? 0).toFixed(1)}`).join(" ");

  const gridTicks = (minV: number, maxV: number, count: number) =>
    Array.from({ length: count + 1 }, (_, i) => minV + (i * (maxV - minV)) / count);

  const xTicks = [0, 0.25, 0.4, 0.5, 1.0, 1.5, 2.0].filter((v) => v >= tMin && v <= tMax);
  const yTopTicks = gridTicks(yMin, yMax, 4);
  const yBotTicks = gridTicks(rMin, rMax, 4);

  const faultX1 = xOf(0.25);
  const faultX2 = xOf(0.4);

  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const daeSimText = opts.psseDaeMs !== undefined ? ` | MS PSS/E 6th-order ${opts.psseDaeMs} ms` : "";
  const andesSimText = opts.andesSimMs !== undefined ? ` | ANDES TDS ${opts.andesSimMs} ms` : "";
  const daeRmseText = opts.rmsePsseDaeVsOmc !== undefined ? ` | PSS/E-6th=${opts.rmsePsseDaeVsOmc}` : "";
  const andesRmseText = opts.rmseAndesVsOmc !== undefined ? ` | ANDES=${opts.rmseAndesVsOmc}` : "";

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, monospace">
  <rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff" rx="8"/>
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" fill="none" stroke="#d0d7de" rx="8"/>

  <!-- Title & timing subtitle -->
  <text x="${padL}" y="26" font-size="14" font-weight="700" fill="#1f2328">${esc(opts.title)} — ${esc(opts.signalLabel)}</text>
  <text x="${padL}" y="44" font-size="10.5" fill="#57606a">Sim: MS PSS/E-Fast ${opts.nativeSimMs} ms${daeSimText} | MS OpenIPSL ${opts.msSimMs} ms | OMC C ${opts.omcSimMs} ms${andesSimText}</text>

  <!-- Dedicated 2-Row Legend -->
  <g font-size="11" fill="#1f2328">
    <line x1="${padL}" y1="66" x2="${padL + 22}" y2="66" stroke="#1f2328" stroke-width="2.4"/>
    <text x="${padL + 28}" y="70">OMC + OpenIPSL 3.1.0</text>
    <line x1="${padL + 200}" y1="66" x2="${padL + 222}" y2="66" stroke="#0969da" stroke-width="2.2" stroke-dasharray="6,3"/>
    <text x="${padL + 228}" y="70">ModelScript OpenIPSL 3.1.0</text>
    <line x1="${padL + 430}" y1="66" x2="${padL + 452}" y2="66" stroke="#1a7f37" stroke-width="2.0" stroke-dasharray="8,3,2,3"/>
    <text x="${padL + 458}" y="70">ANDES 2.0</text>

    <line x1="${padL}" y1="86" x2="${padL + 22}" y2="86" stroke="#8250df" stroke-width="2.0" stroke-dasharray="4,2"/>
    <text x="${padL + 28}" y="90">ModelScript PSS/E-Compat (6th-order DAE)</text>
    <line x1="${padL + 335}" y1="86" x2="${padL + 357}" y2="86" stroke="#d97706" stroke-width="2.0" stroke-dasharray="2,3"/>
    <text x="${padL + 363}" y="90">ModelScript PSS/E-Compat (fast screening)</text>
  </g>

  <!-- Top panel frame + fault shading -->
  <rect x="${padL}" y="${topY0}" width="${plotW}" height="${topH}" fill="#f6f8fa" stroke="#d0d7de"/>
  <rect x="${faultX1.toFixed(1)}" y="${topY0}" width="${(faultX2 - faultX1).toFixed(1)}" height="${topH}" fill="#ffebe9" opacity="0.85"/>
  <text x="${((faultX1 + faultX2) / 2).toFixed(1)}" y="${topY0 + 13}" font-size="9.5" text-anchor="middle" fill="#cf222e">Fault</text>

  ${yTopTicks
    .map(
      (v) =>
        `<line x1="${padL}" y1="${yTopOf(v).toFixed(1)}" x2="${padL + plotW}" y2="${yTopOf(v).toFixed(1)}" stroke="#e5e7eb" stroke-width="1"/>
  <text x="${padL - 8}" y="${(yTopOf(v) + 3.5).toFixed(1)}" font-size="10" text-anchor="end" fill="#57606a">${v.toFixed(3)}</text>`,
    )
    .join("\n  ")}
  ${xTicks
    .map(
      (v) =>
        `<line x1="${xOf(v).toFixed(1)}" y1="${topY0}" x2="${xOf(v).toFixed(1)}" y2="${topY0 + topH}" stroke="#e5e7eb" stroke-width="1"/>`,
    )
    .join("\n  ")}

  <polyline fill="none" stroke="#1f2328" stroke-width="2.4" points="${toPolyline(opts.omc, yTopOf)}"/>
  <polyline fill="none" stroke="#0969da" stroke-width="2.1" stroke-dasharray="6,3" points="${toPolyline(opts.msOpenIpsl, yTopOf)}"/>
  <polyline fill="none" stroke="#d97706" stroke-width="1.8" stroke-dasharray="2,3" points="${toPolyline(opts.nativePsse, yTopOf)}"/>${
    opts.psseDae
      ? `\n  <polyline fill="none" stroke="#8250df" stroke-width="1.9" stroke-dasharray="4,2" points="${toPolyline(opts.psseDae, yTopOf)}"/>`
      : ""
  }${
    opts.andes
      ? `\n  <polyline fill="none" stroke="#1a7f37" stroke-width="1.9" stroke-dasharray="8,3,2,3" points="${toPolyline(opts.andes, yTopOf)}"/>`
      : ""
  }

  <text x="18" y="${topY0 + topH / 2}" font-size="11" fill="#1f2328" text-anchor="middle" transform="rotate(-90 18 ${topY0 + topH / 2})">Voltage (pu)</text>

  <!-- Bottom panel: Divergence vs OMC -->
  <text x="${padL}" y="${botY0 - 10}" font-size="10.5" font-weight="600" fill="#1f2328">ΔV vs OMC (pu) — RMSE: MS OpenIPSL=${opts.rmseMsVsOmc}${daeRmseText} | PSS/E-Fast=${opts.rmseNativeVsOmc}${andesRmseText}</text>
  <rect x="${padL}" y="${botY0}" width="${plotW}" height="${botH}" fill="#f6f8fa" stroke="#d0d7de"/>
  <rect x="${faultX1.toFixed(1)}" y="${botY0}" width="${(faultX2 - faultX1).toFixed(1)}" height="${botH}" fill="#ffebe9" opacity="0.85"/>
  <line x1="${padL}" y1="${yBotOf(0).toFixed(1)}" x2="${padL + plotW}" y2="${yBotOf(0).toFixed(1)}" stroke="#8c959f" stroke-width="1" stroke-dasharray="3,3"/>

  ${yBotTicks
    .map(
      (v) =>
        `<line x1="${padL}" y1="${yBotOf(v).toFixed(1)}" x2="${padL + plotW}" y2="${yBotOf(v).toFixed(1)}" stroke="#e5e7eb" stroke-width="1"/>
  <text x="${padL - 8}" y="${(yBotOf(v) + 3.5).toFixed(1)}" font-size="10" text-anchor="end" fill="#57606a">${v >= 0 ? "+" : ""}${v.toFixed(3)}</text>`,
    )
    .join("\n  ")}
  ${xTicks
    .map(
      (v) =>
        `<line x1="${xOf(v).toFixed(1)}" y1="${botY0}" x2="${xOf(v).toFixed(1)}" y2="${botY0 + botH}" stroke="#e5e7eb" stroke-width="1"/>
  <text x="${xOf(v).toFixed(1)}" y="${botY0 + botH + 16}" font-size="10" text-anchor="middle" fill="#57606a">${v.toFixed(2)}s</text>`,
    )
    .join("\n  ")}

  <polyline fill="none" stroke="#d97706" stroke-width="1.8" stroke-dasharray="2,3" points="${toPolyline(resNat, yBotOf)}"/>${
    resDae
      ? `\n  <polyline fill="none" stroke="#8250df" stroke-width="1.9" stroke-dasharray="4,2" points="${toPolyline(resDae, yBotOf)}"/>`
      : ""
  }${
    resAndes
      ? `\n  <polyline fill="none" stroke="#1a7f37" stroke-width="1.9" stroke-dasharray="8,3,2,3" points="${toPolyline(resAndes, yBotOf)}"/>`
      : ""
  }
  <polyline fill="none" stroke="#0969da" stroke-width="2.1" points="${toPolyline(resMs, yBotOf)}"/>

  <text x="18" y="${botY0 + botH / 2}" font-size="11" fill="#1f2328" text-anchor="middle" transform="rotate(-90 18 ${botY0 + botH / 2})">ΔV (pu)</text>
  <text x="${padL + plotW / 2}" y="${H - 12}" font-size="11" fill="#1f2328" text-anchor="middle">Time (s)</text>
</svg>
`;
}

function runAndes(
  rawPath: string,
  dyrPath: string,
  faultBus: number,
  referenceBus: number,
  stopTime = 2.0,
): {
  version: string;
  setupPflowMs: number;
  tdsSimMs: number;
  wallMs: number;
  t: number[];
  vm: number[];
} | null {
  const venvPy = path.join(repoRoot, ".cache/andes-venv/bin/python");
  const pyBin = fs.existsSync(venvPy) ? venvPy : "python3";
  const pyCode = `
import json, sys, time, andes
t0 = time.perf_counter()
ss = andes.load(sys.argv[1], addfile=sys.argv[2], setup=False, default_config=True, no_output=True)
ss.add("Fault", bus=int(sys.argv[3]), tf=0.25, tc=0.40, xf=0.25)
ss.setup()
ss.PFlow.run()
ss.TDS.config.tf = float(sys.argv[5])
ss.TDS.config.tstep = 0.01
ss.TDS.config.fixt = 1
ss.TDS.init()
t_setup = (time.perf_counter() - t0) * 1000.0
t1 = time.perf_counter()
ss.TDS.run()
t_tds = (time.perf_counter() - t1) * 1000.0
bus_idx = list(ss.Bus.idx.v).index(int(sys.argv[4]))
v_addr = int(ss.Bus.v.a[bus_idx])
t_arr = [float(x) for x in ss.dae.ts.t]
v_arr = [float(x) for x in ss.dae.ts.y[:len(t_arr), v_addr]]
print("ANDES_JSON=" + json.dumps({
  "version": andes.__version__,
  "setupPflowMs": round(t_setup, 1),
  "tdsSimMs": round(t_tds, 1),
  "t": t_arr,
  "vm": v_arr,
}))
`;
  const wallT0 = performance.now();
  const proc = spawnSync(
    pyBin,
    ["-c", pyCode, rawPath, dyrPath, String(faultBus), String(referenceBus), String(stopTime)],
    { encoding: "utf-8", timeout: 60000 },
  );
  const wallMs = round(performance.now() - wallT0, 1);
  if (proc.status !== 0) {
    console.warn(`ANDES skipped/failed: ${proc.stderr.slice(0, 300)}`);
    return null;
  }
  const line = proc.stdout.split("\n").find((l) => l.startsWith("ANDES_JSON="));
  if (!line) return null;
  const parsed = JSON.parse(line.slice("ANDES_JSON=".length));
  return { ...parsed, wallMs };
}

function runOmc(moPath: string, modelName: string, stopTime = 2.0, intervals = 100) {
  const complexPkg = path.join(resolveLibDir(["Complex 4.1.0+maint.om", "Complex 4.0.0+maint.om"]), "package.mo");
  const servicesPkg = path.join(
    resolveLibDir(["ModelicaServices 4.1.0+maint.om", "ModelicaServices 4.0.0+maint.om"]),
    "package.mo",
  );
  const mslPkg = path.join(resolveLibDir(["Modelica 4.1.0+maint.om", "Modelica 4.0.0+maint.om"]), "package.mo");
  const openipslPkg = path.join(resolveLibDir(["OpenIPSL 3.1.0"]), "package.mo");

  const workDir = path.join(workCacheDir, `omc_${modelName}`);
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });

  const mos = [
    `loadFile(${JSON.stringify(complexPkg)});`,
    `loadFile(${JSON.stringify(servicesPkg)});`,
    `loadFile(${JSON.stringify(mslPkg)});`,
    `loadFile(${JSON.stringify(openipslPkg)});`,
    `loadFile(${JSON.stringify(moPath)});`,
    `res := simulate(${modelName}, startTime=0.0, stopTime=${stopTime}, numberOfIntervals=${intervals}, tolerance=1e-6, outputFormat="csv");`,
    `print("SIM_INFO=" + anyString(res) + "\\n");`,
  ].join("\n");
  const mosPath = path.join(workDir, "run.mos");
  fs.writeFileSync(mosPath, mos, "utf-8");

  const t0 = performance.now();
  const proc = spawnSync("omc", [mosPath], { cwd: workDir, encoding: "utf-8", timeout: 120000 });
  const wallMs = round(performance.now() - t0, 1);

  const csvPath = path.join(workDir, `${modelName}_res.csv`);
  if (!fs.existsSync(csvPath)) {
    throw new Error(`OMC failed on ${modelName}:\n${proc.stdout}\n${proc.stderr}`);
  }
  const pick = (k: string) => {
    const m = new RegExp(`${k}\\s*=\\s*([0-9.eE+-]+)`).exec(proc.stdout);
    return m ? round(Number(m[1]) * 1000, 1) : 0;
  };
  const csv = parseOmcCsv(csvPath);
  fs.rmSync(workDir, { recursive: true, force: true });

  return {
    wallMs,
    frontendBackendMs: round(pick("timeFrontend") + pick("timeBackend"), 1),
    codegenMs: round(pick("timeSimCode") + pick("timeTemplates"), 1),
    gccCompileMs: pick("timeCompile"),
    simBinaryMs: pick("timeSimulation"),
    simulateTotalMs: pick("timeTotal"),
    csv,
  };
}

interface BenchmarkCaseSpec {
  id: string;
  label: string;
  rawFile: string;
  dyrFile: string;
  modelName: string;
  referenceBus: number;
}

const CASES: BenchmarkCaseSpec[] = [
  {
    id: "ieee9",
    label: "WSCC IEEE 9-Bus (3 Generators, 9 Buses)",
    rawFile: "ieee9.raw",
    dyrFile: "ieee9.dyr",
    modelName: "IEEE9",
    referenceBus: 1,
  },
  {
    id: "kundur2area",
    label: "Kundur 2-Area 11-Bus (4 Generators, 11 Buses)",
    rawFile: "kundur2area.raw",
    dyrFile: "kundur2area.dyr",
    modelName: "Kundur2Area",
    referenceBus: 1,
  },
  {
    id: "ieee14_controls",
    label: "IEEE 14-Bus Multi-Control (5 Generators, 14 Buses, ESAC1A/ESST1A/IEEEG1/IEEEST)",
    rawFile: "ieee14_controls.raw",
    dyrFile: "ieee14_controls.dyr",
    modelName: "IEEE14Controls",
    referenceBus: 1,
  },
];

async function main() {
  fs.mkdirSync(workCacheDir, { recursive: true });
  await initBltWasm();

  const omcVerProc = spawnSync("omc", ["--version"], { encoding: "utf-8" });
  const omcVersion = omcVerProc.stdout.trim();

  // Set up LSP projection parity harness
  const handlers = new Map<string, (...args: any[]) => any>();
  const connection: any = {
    onRequest: (method: string, fn: any) => handlers.set(method, fn),
    onNotification: () => {},
    sendNotification: () => {},
    sendDiagnostics: () => {},
    console: { info: () => {}, log: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  const docMap = new Map<string, TextDocument>();
  const documents: any = {
    get: (uri: string) => docMap.get(uri),
    all: () => Array.from(docMap.values()),
    keys: () => Array.from(docMap.keys()),
  };

  Object.assign(globalThis, {
    injectPredefinedTypes,
    clearIconCache,
    createModelicaQueryEngine,
    create_modelica_query_engine: createModelicaQueryEngine,
    AnnotationEvaluator,
    create_modelica_workspace_index: createModelicaWorkspaceIndex,
    createModelicaWorkspaceIndex,
    modelicaDiagramOps,
    modelicaSyntaxNames,
    modelicaFieldNames,
    documents,
    sharedFs: new BrowserFileSystem(),
  });

  const documentManager = new DocumentManager(documents, () => parserService.getSharedCstTreeWrapper());
  const workspaceManager = new WorkspaceManager(documentManager);
  const parserService = new ParserService(connection, documentManager, workspaceManager, documents);
  const validationService = new ValidationService(connection, documentManager, workspaceManager, parserService);
  registerModelicaCorePlugin({ workspaceManager, parserService, connection });
  ensureBuiltInPsseLibraryRegistered?.();
  globalLanguageRegistry.register({
    id: "psse",
    name: "PSSE",
    extensions: [".raw", ".dyr", ".seq", ".con", ".mon", ".sub", ".sav", ".out"],
    languageDef: psseLanguage,
    get workspaceIndex() {
      return workspaceManager.unifiedWorkspace;
    },
  });

  const wasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");
  const { parser, facade } = await createWasmParser(wasmPath, {
    syntaxNames: modelicaSyntaxNames,
    fieldNames: modelicaFieldNames,
  });
  parserService.registerParser("modelica", parser, facade);
  workspaceManager.unifiedWorkspace.registerParser(".mo", parser);
  workspaceManager.unifiedWorkspace.registerLanguageExtension(".mo", "modelica");
  (parserService as any).ensureSharedContext();
  (parserService as any).getServerDistBase = () => path.resolve(repoRoot, "scripts");

  const context: any = {
    connection,
    documents,
    documentManager,
    workspaceManager,
    parserService,
    validationService,
    state: {
      get sharedContext() {
        return parserService.sharedContext;
      },
      get parser() {
        return parserService.getParser("modelica");
      },
      get parserReady() {
        return parserService.isParserReady("modelica");
      },
      get facade() {
        return parserService.getFacade("modelica");
      },
    },
  };

  registerProjectionParityEndpoints(context);
  const verifyHandler = handlers.get("modelscript/verifyProjectionParity");
  if (!verifyHandler) throw new Error("modelscript/verifyProjectionParity handler not registered");

  // Warm up @modelscript/simulate dynamic import so first benchmark isn't skewed by module load
  await import("@modelscript/simulate");

  const results: Record<string, unknown> = {};

  for (const spec of CASES) {
    console.log(`\n=== Running ${spec.label} ===`);
    const rawCode = fs.readFileSync(path.join(exampleRoot, "data", spec.rawFile), "utf-8");
    const dyrCode = fs.readFileSync(path.join(exampleRoot, "data", spec.dyrFile), "utf-8");
    const psseCase = { ...parseRaw(rawCode), dyr: parseDyr(dyrCode) };

    const pf0 = performance.now();
    const pf = solvePowerFlow(psseCase);
    const pfMs = round(performance.now() - pf0, 2);

    const proj = projectPsseToOpenIpsl(psseCase, { modelName: spec.modelName, scope: "full" });
    const moOutPath = path.join(exampleRoot, "models", `${spec.modelName}_OpenIPSL.mo`);
    fs.writeFileSync(moOutPath, proj.source, "utf-8");
    console.log(`Wrote ${path.relative(repoRoot, moOutPath)}`);

    const rawUri = `file:///sandbox/${spec.rawFile}`;
    const dyrUri = `file:///sandbox/${spec.dyrFile}`;
    docMap.clear();
    docMap.set(rawUri, TextDocument.create(rawUri, "psse", 1, rawCode));
    docMap.set(dyrUri, TextDocument.create(dyrUri, "psse", 1, dyrCode));

    const parityRes = await verifyHandler({
      uri: rawUri,
      scope: "full",
      stopTime: 2.0,
      interval: 0.02,
      tolerance: 0.15,
    });
    if (parityRes.projectedError) {
      throw new Error(`ModelScript OpenIPSL error on ${spec.id}: ${parityRes.projectedError}`);
    }

    const daeT0 = performance.now();
    const psseDaeRes = simulatePsseTransient(psseCase, {
      stopTime: 2.0,
      timeStep: 0.02,
      faultBus: proj.faultBus,
      faultStartSec: 0.25,
      faultClearSec: 0.4,
      faultSusceptancePu: 4.0,
      solverMode: "dae_ida",
    });
    const psseDaeMs = round(performance.now() - daeT0, 1);

    const omc = runOmc(moOutPath, proj.modelName, 2.0, 100);
    const andesRes = runAndes(
      path.join(exampleRoot, "data", spec.rawFile),
      path.join(exampleRoot, "data", spec.dyrFile),
      proj.faultBus,
      spec.referenceBus,
      2.0,
    );

    const refSignalName = `Vm_Bus${spec.referenceBus}_pu`;
    const omcSignalName = `bus_${spec.referenceBus}.v`;
    const tGrid: number[] = parityRes.overlay.t;
    const refSeries = parityRes.overlay.series.find((s: any) => s.nativeSignal === refSignalName);
    const col = omc.csv.headers.indexOf(omcSignalName);
    if (col < 0) {
      throw new Error(`Signal ${omcSignalName} not found in OMC CSV for ${spec.id}`);
    }
    const omcVals = resample(
      omc.csv.rows.map((r) => r[0]!),
      omc.csv.rows.map((r) => r[col]!),
      tGrid,
    ).map((v) => round(v, 6));

    const nativeVals: number[] = (refSeries?.native ?? []).map((v: number) => round(v, 6));
    const msOpenIpslVals: number[] = (refSeries?.projected ?? []).map((v: number) => round(v, 6));
    const psseDaeRaw = psseDaeRes.variables[refSignalName];
    const psseDaeVals = psseDaeRaw ? resample(psseDaeRes.t, psseDaeRaw, tGrid).map((v) => round(v, 6)) : undefined;
    const andesVals = andesRes ? resample(andesRes.t, andesRes.vm, tGrid).map((v) => round(v, 6)) : undefined;

    const passedSignals = parityRes.perSignalMetrics.filter((m: any) => m.passed).length;
    const totalSignals = parityRes.perSignalMetrics.length;
    const rmseMsVsOmc = round(calcRmse(msOpenIpslVals, omcVals), 5);
    const maxErrMsVsOmc = round(calcMaxAbs(msOpenIpslVals, omcVals), 5);
    const rmseNativeVsOmc = round(calcRmse(nativeVals, omcVals), 5);
    const rmseNativeVsMsOpenIpsl = round(calcRmse(nativeVals, msOpenIpslVals), 5);
    const rmsePsseDaeVsOmc = psseDaeVals ? round(calcRmse(psseDaeVals, omcVals), 5) : undefined;
    const maxErrPsseDaeVsOmc = psseDaeVals ? round(calcMaxAbs(psseDaeVals, omcVals), 5) : undefined;
    const rmseAndesVsOmc = andesVals ? round(calcRmse(andesVals, omcVals), 5) : undefined;
    const maxErrAndesVsOmc = andesVals ? round(calcMaxAbs(andesVals, omcVals), 5) : undefined;

    const msFlattenMs = round(parityRes.summary.projectedFlattenMs ?? 0, 1);
    const msPrepareMs = round(parityRes.summary.projectedPrepareMs ?? 0, 1);
    const msSimMs = round(parityRes.summary.projectedSimulateMs ?? parityRes.summary.projectedMs, 1);
    const omcCompileMs = round(omc.frontendBackendMs + omc.codegenMs + omc.gccCompileMs, 1);

    const svgPath = path.join(exampleRoot, "reports", `${spec.id}-parity.svg`);
    fs.writeFileSync(
      svgPath,
      renderParitySvg({
        title: spec.label,
        signalLabel: `${omcSignalName} (${refSignalName})`,
        t: tGrid,
        omc: omcVals,
        msOpenIpsl: msOpenIpslVals,
        nativePsse: nativeVals,
        psseDae: psseDaeVals,
        andes: andesVals,
        rmseMsVsOmc,
        maxErrMsVsOmc,
        rmseNativeVsOmc,
        rmsePsseDaeVsOmc,
        rmseAndesVsOmc,
        msSimMs,
        omcSimMs: omc.simBinaryMs,
        nativeSimMs: parityRes.summary.nativeMs,
        psseDaeMs,
        andesSimMs: andesRes?.tdsSimMs,
      }),
      "utf-8",
    );
    console.log(`Wrote ${path.relative(repoRoot, svgPath)}`);

    const caseReport = {
      label: spec.label,
      modelName: proj.modelName,
      modelFile: `models/${spec.modelName}_OpenIPSL.mo`,
      plotFile: `reports/${spec.id}-parity.svg`,
      buses: psseCase.buses.size,
      generators: psseCase.generators.length,
      faultBus: proj.faultBus,
      powerFlow: {
        converged: pf.converged,
        iterations: pf.iterations,
        maxMismatchPu: pf.maxMismatchPu,
        solveMs: pfMs,
      },
      passedSignals,
      totalSignals,
      timingsMs: {
        modelscriptPsseCompatFast: {
          powerFlow: pfMs,
          simulate: parityRes.summary.nativeMs,
        },
        modelscriptPsseCompat6thOrderDae: {
          totalLowerPrepareSim: psseDaeMs,
        },
        modelscriptOpenIpsl: {
          flatten: msFlattenMs,
          prepareBlt: msPrepareMs,
          simulate: msSimMs,
          total: round(msFlattenMs + msPrepareMs + msSimMs, 1),
        },
        openModelica: {
          compileTotal: omcCompileMs,
          frontendBackend: omc.frontendBackendMs,
          codegen: omc.codegenMs,
          gccCompile: omc.gccCompileMs,
          simBinary: omc.simBinaryMs,
          wallTotal: omc.wallMs,
        },
        ...(andesRes
          ? {
              andes: {
                version: andesRes.version,
                setupAndPflow: andesRes.setupPflowMs,
                tdsSimulate: andesRes.tdsSimMs,
                wallTotal: andesRes.wallMs,
              },
            }
          : {}),
      },
      referenceSignal: {
        nativeName: refSignalName,
        openIpslName: omcSignalName,
        rmseMsOpenIpslVsOmc: rmseMsVsOmc,
        maxErrMsOpenIpslVsOmc: maxErrMsVsOmc,
        rmsePsseCompatFastVsOmc: rmseNativeVsOmc,
        rmsePsseCompatFastVsMsOpenIpsl: rmseNativeVsMsOpenIpsl,
        ...(rmsePsseDaeVsOmc !== undefined
          ? { rmsePsseCompat6thOrderVsOmc: rmsePsseDaeVsOmc, maxErrPsseCompat6thOrderVsOmc: maxErrPsseDaeVsOmc }
          : {}),
        ...(rmseAndesVsOmc !== undefined ? { rmseAndesVsOmc, maxErrAndesVsOmc } : {}),
      },
      perSignalParity: parityRes.perSignalMetrics.map((m: any) => ({
        nativeSignal: m.nativeSignal,
        modelicaSignal: m.modelicaSignal,
        rmse: round(m.rmse, 5),
        maxAbsError: round(m.maxAbsError, 5),
        passed: m.passed,
      })),
      trajectories: {
        t: tGrid.map((v) => round(v, 4)),
        modelscriptPsseCompatFast: nativeVals,
        ...(psseDaeVals ? { modelscriptPsseCompat6thOrderDae: psseDaeVals } : {}),
        modelscriptOpenIpsl: msOpenIpslVals,
        openModelica: omcVals,
        ...(andesVals ? { andes: andesVals } : {}),
      },
    };

    results[spec.id] = caseReport;
    console.log("Summary:", {
      ...caseReport,
      trajectories: undefined,
      perSignalParity: `${passedSignals}/${totalSignals} passed`,
    });
  }

  const outJsonPath = path.join(exampleRoot, "reports", "openipsl-parity.json");
  const fullPayload = {
    generatedAt: new Date().toISOString(),
    openIpslVersion: "3.1.0",
    omcVersion,
    cases: results,
  };
  fs.writeFileSync(outJsonPath, `${JSON.stringify(fullPayload, null, 2)}\n`, "utf-8");
  console.log(`\n✔ Wrote ${path.relative(repoRoot, outJsonPath)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
