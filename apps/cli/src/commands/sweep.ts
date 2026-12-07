// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import { buildApiHeaders, fetchWithTimeout, normalizeApiUrl } from "../util/api-client.js";
import { getToken } from "../util/auth.js";
import { registerShutdownHandler } from "../util/signals.js";
import { detectPolyglotLanguage, discoverPolyglotFiles } from "./ci.js";

export interface SweepTemplate {
  id: string;
  name: string;
  domain: string;
  strategy: "lhs" | "sobol" | "grid" | "monte-carlo";
  defaultSamples: number;
  extensions: string[];
  description: string;
}

export const SWEEP_TEMPLATES: readonly SweepTemplate[] = [
  {
    id: "psse-n1",
    name: "Power Systems (Transmission N-1 Contingency)",
    domain: "psse",
    strategy: "lhs",
    defaultSamples: 50,
    extensions: [".raw", ".dyr"],
    description: "Automated N-1 and N-1-1 AC power-flow contingency screening across transmission networks.",
  },
  {
    id: "pscad-scr-lvrt",
    name: "Electromagnetic Transients (IBR SCR / LVRT)",
    domain: "pscad",
    strategy: "sobol",
    defaultSamples: 40,
    extensions: [".pscx", ".mo"],
    description: "EMT sweep evaluating inverter-based resource low-voltage ride-through across weak-grid SCR regimes.",
  },
  {
    id: "opendss-hosting",
    name: "Distribution Grid (DER Hosting Capacity)",
    domain: "opendss",
    strategy: "lhs",
    defaultSamples: 50,
    extensions: [".dss"],
    description: "Stochastic DER hosting-capacity and Volt-VAR control sweep for medium/low-voltage feeders.",
  },
  {
    id: "modelica-uq",
    name: "Multi-Domain System Dynamics (Modelica UQ)",
    domain: "modelica",
    strategy: "sobol",
    defaultSamples: 32,
    extensions: [".mo", ".msx"],
    description: "High-throughput Modelica DAE uncertainty quantification and Sobol sensitivity sweep.",
  },
  {
    id: "ssp-cosim-uq",
    name: "FMI/SSP Co-Simulation Uncertainty Quantification",
    domain: "ssp",
    strategy: "lhs",
    defaultSamples: 24,
    extensions: [".ssp", ".ssd", ".mo"],
    description: "Distributed multi-FMU System Structure & Parameterization (SSP) co-simulation DoE sweep.",
  },
  {
    id: "ampl-scenario-opt",
    name: "Stochastic Mathematical Programming (AMPL/Pyomo)",
    domain: "ampl",
    strategy: "monte-carlo",
    defaultSamples: 64,
    extensions: [".mod", ".dat"],
    description:
      "Scenario-parallel MILP/NLP unit commitment and capacity expansion sweep across price and demand realizations.",
  },
  {
    id: "spice-pvt",
    name: "Analog/Mixed-Signal IC (SPICE PVT Corners & Monte Carlo)",
    domain: "spice",
    strategy: "monte-carlo",
    defaultSamples: 100,
    extensions: [".cir", ".sp"],
    description: "Process-Voltage-Temperature (PVT) corner and mismatch Monte Carlo yield sweep for SPICE netlists.",
  },
  {
    id: "kicad-tolerance",
    name: "PCB & Power Electronics (KiCad Component Tolerance)",
    domain: "kicad",
    strategy: "lhs",
    defaultSamples: 100,
    extensions: [".kicad_sch", ".kicad_pcb", ".cir", ".sp", ".ato"],
    description: "Worst-case circuit and signal-integrity tolerance sweep for KiCad schematics and PCB layouts.",
  },
  {
    id: "telecom-rf-siting",
    name: "Telecom & RF Propagation (5G/LEO Link Budget)",
    domain: "rf",
    strategy: "sobol",
    defaultSamples: 64,
    extensions: [".mo", ".msx"],
    description: "Large-scale RF propagation, clutter attenuation, and antenna azimuth/tilt siting sweep.",
  },
  {
    id: "olga-flow-assurance",
    name: "Multiphase Flow Assurance (OLGA / Pipe Network)",
    domain: "olga",
    strategy: "lhs",
    defaultSamples: 40,
    extensions: [".opi", ".mo"],
    description: "Transient multiphase slugging, hydrate formation margin, and cooldown flow-assurance sweep.",
  },
  {
    id: "lps-surge",
    name: "Pipeline Hydraulic Surge & Waterhammer",
    domain: "lps",
    strategy: "lhs",
    defaultSamples: 40,
    extensions: [".lps", ".inp", ".mo"],
    description: "Waterhammer transient pressure envelope sweep across pump trip and rapid valve closure scenarios.",
  },
  {
    id: "adas-openscenario",
    name: "Autonomous Driving & ADAS (OpenSCENARIO / FMI)",
    domain: "openscenario",
    strategy: "sobol",
    defaultSamples: 48,
    extensions: [".xosc", ".xodr", ".mo"],
    description:
      "Concrete logical-scenario sweep over ASAM OpenSCENARIO traffic cut-in and weather friction envelopes.",
  },
  {
    id: "gensys-homologation",
    name: "Rail Vehicle Dynamics & Homologation (Gensys)",
    domain: "gensys",
    strategy: "lhs",
    defaultSamples: 48,
    extensions: [".mo"],
    description:
      "Multi-body rail homologation sweep covering curve negotiation, hunting stability, and crosswind safety.",
  },
  {
    id: "cad-cae-parametric",
    name: "Parametric CAD/FEA/CFD Structural & Aero Sweep",
    domain: "fea",
    strategy: "lhs",
    defaultSamples: 24,
    extensions: [".inp", ".step", ".stp"],
    description: "Distributed parametric FEA/CFD DoE sweep for surrogate ROM generation and structural optimization.",
  },
  {
    id: "nuclear-bepu-wilks",
    name: "Nuclear Thermal-Hydraulics (BEPU Wilks Non-Parametric)",
    domain: "relap5",
    strategy: "monte-carlo",
    defaultSamples: 59,
    extensions: [".inp", ".mo"],
    description: "Best-Estimate Plus Uncertainty (BEPU) Wilks order-statistic LOCA/transient licensing sweep.",
  },
  {
    id: "pharma-poppk",
    name: "Pharmacometrics & QSP (PopPK/PD Virtual Cohort)",
    domain: "sbml",
    strategy: "monte-carlo",
    defaultSamples: 100,
    extensions: [".xml", ".mo"],
    description:
      "Virtual patient cohort Population PK/PD Monte Carlo simulation for dose-exposure-response evaluation.",
  },
  {
    id: "water-climate-ensemble",
    name: "Hydrology & Climate Ensemble (Flood/Watershed)",
    domain: "swmm",
    strategy: "lhs",
    defaultSamples: 48,
    extensions: [".inp", ".mo"],
    description: "Multi-model climate ensemble watershed runoff and urban flood inundation probability sweep.",
  },
];

export const LEGACY_SWEEP_TEMPLATE_ALIASES: Readonly<Record<string, string>> = {
  "modelica-doe": "modelica-uq",
  "sysml2-trade-study": "modelica-uq",
  "grid-n1-contingency": "psse-n1",
  "ecad-monte-carlo": "spice-pvt",
  "multiphysics-coupled": "ssp-cosim-uq",
  "process-flow-uq": "olga-flow-assurance",
  "autonomy-scenario-matrix": "adas-openscenario",
};

export interface PackagedWorkspaceFile {
  path: string;
  sha256: string;
  bytes: number;
  language: string;
}

export interface PolyglotWorkspaceManifest {
  workspaceHash: string;
  fileCount: number;
  totalBytes: number;
  languages: string[];
  files: PackagedWorkspaceFile[];
}

export interface SweepShardSpec {
  shardIndex: number;
  startSample: number;
  endSample: number;
  sampleCount: number;
  sampleIndices: number[];
  manifestFile: string;
}

export interface SweepShardPlan {
  sweepId: string;
  templateId: string;
  workspaceHash: string;
  totalSamples: number;
  shardSize: number;
  totalShards: number;
  maxParallel: number;
  concurrencyWaves: number;
  shards: SweepShardSpec[];
}

export interface LocalSweepManifest {
  version: "1.0";
  sweepId: string;
  target: "local";
  templateId: string;
  template: SweepTemplate;
  createdAt: string;
  workspace: PolyglotWorkspaceManifest;
  shardPlan: SweepShardPlan;
}

export interface CompressedWorkspaceBundleFile {
  path: string;
  content: string;
}

export interface CompressedWorkspaceBundle {
  bundleHash: string;
  gzipBuffer: Buffer;
  fileCount: number;
  uncompressedBytes: number;
  compressedBytes: number;
  files: CompressedWorkspaceBundleFile[];
}

export interface SweepArgs {
  action: string;
  paths?: string[] | undefined;
  template?: string | undefined;
  samples?: number | undefined;
  shardSize?: number | undefined;
  "shard-size"?: number | undefined;
  maxParallel?: number | undefined;
  "max-parallel"?: number | undefined;
  profile?: string | undefined;
  target?: "local" | "appliance" | "hpc" | undefined;
  apiUrl?: string | undefined;
  "api-url"?: string | undefined;
  out?: string | undefined;
  reportHtml?: string | undefined;
  "report-html"?: string | undefined;
  json?: boolean | undefined;
}

export interface SweepCostEstimate {
  templateId: string;
  totalSamples: number;
  totalShards: number;
  shardSize: number;
  maxParallelShards: number;
  profileId: string;
  perSampleSeconds: number;
  desktopBaselineSeconds: number;
  estimatedWallClockSeconds: number;
  estimatedCpuCoreHours: number;
  estimatedCredits: number;
  estimatedSpeedupFactor: number;
  arrayDirective: string;
}

interface LocalComputeProfileMeta {
  id: string;
  cpus: number;
  nodes: number;
  tasksPerNode: number;
  gpus: number;
  costCreditsPerHour: number;
}

const LOCAL_COMPUTE_PROFILES: Readonly<Record<string, LocalComputeProfileMeta>> = {
  standard: { id: "standard", cpus: 4, nodes: 1, tasksPerNode: 1, gpus: 0, costCreditsPerHour: 10 },
  "high-memory": { id: "high-memory", cpus: 16, nodes: 1, tasksPerNode: 1, gpus: 0, costCreditsPerHour: 35 },
  "gpu-a100": { id: "gpu-a100", cpus: 8, nodes: 1, tasksPerNode: 1, gpus: 1, costCreditsPerHour: 80 },
  "hpc-mpi-64": { id: "hpc-mpi-64", cpus: 1, nodes: 2, tasksPerNode: 32, gpus: 0, costCreditsPerHour: 150 },
  "emt-distributed-cluster": {
    id: "emt-distributed-cluster",
    cpus: 1,
    nodes: 4,
    tasksPerNode: 16,
    gpus: 1,
    costCreditsPerHour: 180,
  },
};

const SWEEP_TEMPLATE_ESTIMATE_META: Readonly<
  Record<string, { defaultShardSize: number; recommendedProfile: string; perSampleSeconds: number }>
> = {
  "psse-n1": { defaultShardSize: 250, recommendedProfile: "high-memory", perSampleSeconds: 0.25 },
  "pscad-scr-lvrt": { defaultShardSize: 100, recommendedProfile: "emt-distributed-cluster", perSampleSeconds: 2.0 },
  "opendss-hosting": { defaultShardSize: 250, recommendedProfile: "standard", perSampleSeconds: 0.3 },
  "modelica-uq": { defaultShardSize: 250, recommendedProfile: "standard", perSampleSeconds: 0.5 },
  "ssp-cosim-uq": { defaultShardSize: 200, recommendedProfile: "standard", perSampleSeconds: 0.8 },
  "ampl-scenario-opt": { defaultShardSize: 500, recommendedProfile: "high-memory", perSampleSeconds: 0.6 },
  "spice-pvt": { defaultShardSize: 500, recommendedProfile: "standard", perSampleSeconds: 0.2 },
  "kicad-tolerance": { defaultShardSize: 250, recommendedProfile: "standard", perSampleSeconds: 0.15 },
  "telecom-rf-siting": { defaultShardSize: 500, recommendedProfile: "gpu-a100", perSampleSeconds: 0.4 },
  "olga-flow-assurance": { defaultShardSize: 100, recommendedProfile: "high-memory", perSampleSeconds: 1.5 },
  "lps-surge": { defaultShardSize: 250, recommendedProfile: "standard", perSampleSeconds: 0.4 },
  "adas-openscenario": { defaultShardSize: 200, recommendedProfile: "gpu-a100", perSampleSeconds: 1.2 },
  "gensys-homologation": { defaultShardSize: 200, recommendedProfile: "high-memory", perSampleSeconds: 1.5 },
  "cad-cae-parametric": { defaultShardSize: 100, recommendedProfile: "hpc-mpi-64", perSampleSeconds: 5.0 },
  "nuclear-bepu-wilks": { defaultShardSize: 100, recommendedProfile: "high-memory", perSampleSeconds: 4.0 },
  "pharma-poppk": { defaultShardSize: 500, recommendedProfile: "standard", perSampleSeconds: 0.1 },
  "water-climate-ensemble": { defaultShardSize: 250, recommendedProfile: "high-memory", perSampleSeconds: 1.0 },
};

const DEFAULT_MAX_PARALLEL_SHARDS = 16;

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function computeCommonBaseDir(inputPaths: readonly string[]): string {
  if (inputPaths.length === 0) return process.cwd();
  const dirCandidates = inputPaths.map((p) => {
    const abs = path.resolve(p);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
      return abs;
    }
    return path.dirname(abs);
  });

  const first = dirCandidates[0]!;
  let common = first;
  for (let i = 1; i < dirCandidates.length; i++) {
    const candidate = dirCandidates[i]!;
    while (common && common !== path.dirname(common)) {
      const rel = path.relative(common, candidate);
      if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
        break;
      }
      common = path.dirname(common);
    }
  }
  return common || path.dirname(first);
}

/**
 * Collects multi-file polyglot workspaces across all supported engineering extensions
 * and computes a deterministic SHA-256 workspace manifest.
 */
export function packagePolyglotWorkspace(paths: readonly string[]): PolyglotWorkspaceManifest {
  if (paths.length === 0) {
    return {
      workspaceHash: sha256Hex(""),
      fileCount: 0,
      totalBytes: 0,
      languages: [],
      files: [],
    };
  }

  const { files: discovered, missingPaths } = discoverPolyglotFiles(paths);
  if (missingPaths.length > 0) {
    throw new Error(`Workspace path(s) not found: ${missingPaths.join(", ")}`);
  }

  const baseDir = computeCommonBaseDir(paths);
  const packaged: PackagedWorkspaceFile[] = [];
  const languageSet = new Set<string>();
  let totalBytes = 0;

  for (const absPath of discovered) {
    const buf = fs.readFileSync(absPath);
    const digest = sha256Hex(buf);
    const bytes = buf.byteLength;
    const textPreview = buf.subarray(0, Math.min(bytes, 4096)).toString("utf-8");
    const language = detectPolyglotLanguage(absPath, textPreview);
    const relRaw = path.relative(baseDir, absPath).replace(/\\/g, "/");
    const relPath = relRaw && !relRaw.startsWith("..") ? relRaw : path.basename(absPath);

    languageSet.add(language);
    totalBytes += bytes;
    packaged.push({
      path: relPath,
      sha256: digest,
      bytes,
      language,
    });
  }

  packaged.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const languages = Array.from(languageSet).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const canonical = packaged.map((f) => `${f.path}\0${f.sha256}\0${f.bytes}\0${f.language}`).join("\n");
  const workspaceHash = sha256Hex(canonical);

  return {
    workspaceHash,
    fileCount: packaged.length,
    totalBytes,
    languages,
    files: packaged,
  };
}

/**
 * Reads discovered polyglot files, sorts by relative path, computes a deterministic
 * `bundleHash` matching `WorkspaceBundleStore` (`sha256` over sorted `(path, content)` pairs),
 * and gzips the serialized `{ files }` JSON payload.
 */
export function createCompressedWorkspaceBundle(paths: readonly string[]): CompressedWorkspaceBundle {
  const files: CompressedWorkspaceBundleFile[] = [];
  let uncompressedBytes = 0;

  if (paths.length > 0) {
    const { files: discovered, missingPaths } = discoverPolyglotFiles(paths);
    if (missingPaths.length > 0) {
      throw new Error(`Workspace path(s) not found: ${missingPaths.join(", ")}`);
    }

    const baseDir = computeCommonBaseDir(paths);
    for (const absPath of discovered) {
      const content = fs.readFileSync(absPath, "utf-8");
      const relRaw = path.relative(baseDir, absPath).replace(/\\/g, "/");
      const relPath = relRaw && !relRaw.startsWith("..") ? relRaw : path.basename(absPath);
      uncompressedBytes += Buffer.byteLength(content, "utf-8");
      files.push({
        path: relPath,
        content,
      });
    }

    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  const hasher = createHash("sha256");
  for (const file of files) {
    hasher.update(file.path, "utf-8");
    hasher.update("\0", "utf-8");
    hasher.update(String(Buffer.byteLength(file.content, "utf-8")), "utf-8");
    hasher.update("\0", "utf-8");
    hasher.update(file.content, "utf-8");
    hasher.update("\0", "utf-8");
  }
  const bundleHash = hasher.digest("hex");

  const serialized = Buffer.from(JSON.stringify({ files }), "utf-8");
  const gzipBuffer = gzipSync(serialized);

  return {
    bundleHash,
    gzipBuffer,
    fileCount: files.length,
    uncompressedBytes,
    compressedBytes: gzipBuffer.byteLength,
    files,
  };
}

/**
 * Computes a deterministic shard execution plan for a polyglot parameter sweep.
 */
export function computeShardPlan(options: {
  templateId?: string | undefined;
  workspaceHash: string;
  samples: number;
  shardSize: number;
  maxParallel: number;
  sweepId?: string | undefined;
}): SweepShardPlan {
  const templateId = options.templateId || "modelica-uq";
  const totalSamples = Math.max(1, Math.floor(options.samples));
  const shardSize = Math.max(1, Math.floor(options.shardSize));
  const maxParallel = Math.max(1, Math.floor(options.maxParallel));
  const totalShards = Math.ceil(totalSamples / shardSize);
  const concurrencyWaves = Math.ceil(totalShards / maxParallel);
  const sweepId =
    options.sweepId ||
    `sweep-${sha256Hex(`${options.workspaceHash}:${templateId}:${totalSamples}:${shardSize}`).slice(0, 12)}`;

  const shards: SweepShardSpec[] = [];
  for (let i = 0; i < totalShards; i++) {
    const startSample = i * shardSize;
    const endSample = Math.min(totalSamples, (i + 1) * shardSize) - 1;
    const sampleCount = endSample - startSample + 1;
    const sampleIndices = Array.from({ length: sampleCount }, (_, k) => startSample + k);
    shards.push({
      shardIndex: i,
      startSample,
      endSample,
      sampleCount,
      sampleIndices,
      manifestFile: `shards/shard-${i}.json`,
    });
  }

  return {
    sweepId,
    templateId,
    workspaceHash: options.workspaceHash,
    totalSamples,
    shardSize,
    totalShards,
    maxParallel,
    concurrencyWaves,
    shards,
  };
}

/**
 * Writes `sweep-manifest.json` and `shards/shard-<idx>.json` into `outDir` for `--target local`.
 */
export function writeLocalSweepArtifacts(options: {
  outDir: string;
  template: SweepTemplate;
  workspace: PolyglotWorkspaceManifest;
  shardPlan: SweepShardPlan;
}): { outDir: string; manifestPath: string; shardFiles: string[]; manifest: LocalSweepManifest } {
  const absOut = path.resolve(options.outDir);
  const shardsDir = path.join(absOut, "shards");
  fs.mkdirSync(shardsDir, { recursive: true });

  const manifest: LocalSweepManifest = {
    version: "1.0",
    sweepId: options.shardPlan.sweepId,
    target: "local",
    templateId: options.template.id,
    template: options.template,
    createdAt: new Date().toISOString(),
    workspace: options.workspace,
    shardPlan: options.shardPlan,
  };

  const manifestPath = path.join(absOut, "sweep-manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");

  const shardFiles: string[] = [];
  for (const shard of options.shardPlan.shards) {
    const shardFile = path.join(absOut, shard.manifestFile);
    fs.mkdirSync(path.dirname(shardFile), { recursive: true });
    const shardPayload = {
      version: "1.0",
      sweepId: options.shardPlan.sweepId,
      templateId: options.template.id,
      strategy: options.template.strategy,
      workspaceHash: options.workspace.workspaceHash,
      shardIndex: shard.shardIndex,
      totalShards: options.shardPlan.totalShards,
      startSample: shard.startSample,
      endSample: shard.endSample,
      sampleCount: shard.sampleCount,
      sampleIndices: shard.sampleIndices,
      files: options.workspace.files,
    };
    fs.writeFileSync(shardFile, JSON.stringify(shardPayload, null, 2) + "\n", "utf-8");
    shardFiles.push(shardFile);
  }

  return { outDir: absOut, manifestPath, shardFiles, manifest };
}

export function resolveSweepAuthToken(explicitToken?: string): string | undefined {
  return explicitToken || process.env["MODELSCRIPT_CI_TOKEN"] || process.env["MODELSCRIPT_API_TOKEN"] || getToken();
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Generates a self-contained HTML summary report for a locally staged polyglot sweep.
 */
export function buildLocalSweepHtmlReport(manifest: LocalSweepManifest): string {
  const fileRows = manifest.workspace.files
    .map(
      (f) =>
        `<tr><td><code>${escapeHtml(f.path)}</code></td><td>${escapeHtml(f.language)}</td><td>${f.bytes}</td><td><code>${escapeHtml(f.sha256.slice(0, 16))}…</code></td></tr>`,
    )
    .join("\n");

  const shardRows = manifest.shardPlan.shards
    .map(
      (s) =>
        `<tr><td>#${s.shardIndex}</td><td>${s.startSample}–${s.endSample}</td><td>${s.sampleCount}</td><td><code>${escapeHtml(s.manifestFile)}</code></td></tr>`,
    )
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ModelScript Sweep Report — ${escapeHtml(manifest.sweepId)}</title>
  <style>
    :root { color-scheme: dark; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; padding: 2rem; background: #0d1117; color: #e6edf3; line-height: 1.5; }
    .container { max-width: 1040px; margin: 0 auto; }
    h1, h2 { margin: 0 0 0.75rem; font-weight: 600; }
    .subtitle { color: #8b949e; margin-bottom: 1.5rem; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 1rem; margin-bottom: 1.5rem; }
    .card { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 1rem; }
    .label { font-size: 0.75rem; text-transform: uppercase; color: #8b949e; letter-spacing: 0.04em; }
    .value { font-size: 1.1rem; font-weight: 600; margin-top: 0.25rem; word-break: break-all; }
    table { width: 100%; border-collapse: collapse; margin: 0.75rem 0 2rem; background: #161b22; border: 1px solid #30363d; border-radius: 8px; overflow: hidden; }
    th, td { text-align: left; padding: 0.6rem 0.8rem; border-bottom: 1px solid #21262d; font-size: 0.9rem; }
    th { background: #1f242c; color: #8b949e; font-weight: 600; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.85rem; color: #79c0ff; }
  </style>
</head>
<body>
  <div class="container">
    <h1>Polyglot Parameter Sweep Summary</h1>
    <div class="subtitle">Sweep <code>${escapeHtml(manifest.sweepId)}</code> · Template <code>${escapeHtml(manifest.templateId)}</code> · Generated ${escapeHtml(manifest.createdAt)}</div>
    <div class="grid">
      <div class="card"><div class="label">Template</div><div class="value">${escapeHtml(manifest.template.name)}</div></div>
      <div class="card"><div class="label">Strategy / Target</div><div class="value">${escapeHtml(manifest.template.strategy)} (${escapeHtml(manifest.target)})</div></div>
      <div class="card"><div class="label">Samples / Shards</div><div class="value">${manifest.shardPlan.totalSamples} samples across ${manifest.shardPlan.totalShards} shard(s)</div></div>
      <div class="card"><div class="label">Workspace Hash</div><div class="value"><code>${escapeHtml(manifest.workspace.workspaceHash.slice(0, 24))}…</code></div></div>
    </div>
    <h2>Packaged Workspace Files (${manifest.workspace.fileCount})</h2>
    <table>
      <thead><tr><th>Path</th><th>Language</th><th>Bytes</th><th>SHA-256</th></tr></thead>
      <tbody>${fileRows}</tbody>
    </table>
    <h2>Execution Shards (${manifest.shardPlan.totalShards})</h2>
    <table>
      <thead><tr><th>Shard</th><th>Sample Range</th><th>Count</th><th>Manifest</th></tr></thead>
      <tbody>${shardRows}</tbody>
    </table>
  </div>
</body>
</html>
`;
}

/**
 * Dispatches a polyglot sweep payload to a remote ModelScript Appliance or HPC cluster endpoint.
 * When `bundle` is supplied, uploads the gzipped bundle to `POST /api/v1/cae/sweeps/bundles` first
 * to obtain `workspaceBundleHash`, falling back to inline `files` if `/bundles` returns 404.
 */
export async function submitPolyglotSweepRemote(options: {
  apiUrl?: string | undefined;
  target: "appliance" | "hpc";
  token?: string | undefined;
  payload: Record<string, unknown>;
  bundle?: CompressedWorkspaceBundle | undefined;
  signal?: AbortSignal | undefined;
}): Promise<Record<string, unknown>> {
  const token = resolveSweepAuthToken(options.token);
  if (!token) {
    throw new Error(
      `Authentication required for '--target ${options.target}'. Set MODELSCRIPT_CI_TOKEN, MODELSCRIPT_API_TOKEN, or run 'msx login'.`,
    );
  }

  const baseUrl = normalizeApiUrl(options.apiUrl);
  const dispatchPayload: Record<string, unknown> = { ...options.payload };

  if (options.bundle && options.bundle.fileCount > 0) {
    const bundleEndpoint = `${baseUrl}/api/v1/cae/sweeps/bundles`;
    const bundleRes = await fetchWithTimeout(bundleEndpoint, {
      method: "POST",
      headers: buildApiHeaders({ token, contentType: "application/gzip" }),
      body: new Uint8Array(options.bundle.gzipBuffer),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    const bundleRawText = await bundleRes.text();
    let bundleParsed: Record<string, unknown> = {};
    if (bundleRawText) {
      try {
        bundleParsed = JSON.parse(bundleRawText) as Record<string, unknown>;
      } catch {
        bundleParsed = { raw: bundleRawText };
      }
    }

    if (bundleRes.ok) {
      const returnedHash =
        typeof bundleParsed["workspaceBundleHash"] === "string"
          ? bundleParsed["workspaceBundleHash"]
          : typeof bundleParsed["bundleHash"] === "string"
            ? bundleParsed["bundleHash"]
            : options.bundle.bundleHash;
      dispatchPayload["workspaceBundleHash"] = returnedHash;
      delete dispatchPayload["files"];
    } else if (bundleRes.status === 404) {
      dispatchPayload["workspaceBundleHash"] = options.bundle.bundleHash;
      dispatchPayload["files"] = options.bundle.files;
    } else {
      const errMsg =
        typeof bundleParsed["error"] === "string"
          ? bundleParsed["error"]
          : bundleRes.statusText || `HTTP ${bundleRes.status}`;
      throw new Error(`Remote workspace bundle upload failed (${bundleRes.status}): ${errMsg}`);
    }
  }

  const endpoint = `${baseUrl}/api/v1/cae/sweeps/polyglot`;
  const res = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: buildApiHeaders({ token, contentType: "application/json" }),
    body: JSON.stringify(dispatchPayload),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  const rawText = await res.text();
  let parsed: Record<string, unknown> = {};
  if (rawText) {
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      parsed = { raw: rawText };
    }
  }

  if (!res.ok) {
    const errMsg = typeof parsed["error"] === "string" ? parsed["error"] : res.statusText || `HTTP ${res.status}`;
    throw new Error(`Remote polyglot sweep submission failed (${res.status}): ${errMsg}`);
  }

  return parsed;
}

/**
 * Resolves a sweep template ID (or legacy alias) against `SWEEP_TEMPLATES`.
 */
export function resolveSweepTemplate(templateId?: string): SweepTemplate {
  const rawId = (templateId || "modelica-uq").trim();
  const canonicalId = LEGACY_SWEEP_TEMPLATE_ALIASES[rawId] ?? rawId;
  const match = SWEEP_TEMPLATES.find((t) => t.id === canonicalId);
  if (!match) {
    const available = SWEEP_TEMPLATES.map((t) => t.id).join(", ");
    throw new Error(`Unknown sweep template '${rawId}'. Available templates: ${available}`);
  }
  return match;
}

/**
 * Estimates wall-clock runtime, core-hours, credit cost, speedup, and Slurm array directive
 * offline using the exact server cost/time estimator formula.
 */
export function estimateSweepLocal(options: {
  templateId: string;
  sampleCount: number;
  shardSize?: number | undefined;
  maxParallel?: number | undefined;
  profile?: string | undefined;
}): SweepCostEstimate {
  const template = resolveSweepTemplate(options.templateId);
  if (typeof options.sampleCount !== "number" || !Number.isFinite(options.sampleCount) || options.sampleCount < 1) {
    throw new Error("Invalid sampleCount: must be a finite number >= 1.");
  }

  const meta = SWEEP_TEMPLATE_ESTIMATE_META[template.id] ?? {
    defaultShardSize: 250,
    recommendedProfile: "standard",
    perSampleSeconds: 0.5,
  };

  const requestedShardSize = options.shardSize ?? meta.defaultShardSize;
  if (typeof requestedShardSize !== "number" || !Number.isFinite(requestedShardSize) || requestedShardSize < 1) {
    throw new Error("Invalid shardSize: must be a finite number >= 1.");
  }

  if (
    options.maxParallel !== undefined &&
    (typeof options.maxParallel !== "number" || !Number.isFinite(options.maxParallel) || options.maxParallel < 1)
  ) {
    throw new Error("Invalid maxParallel: must be a finite number >= 1.");
  }

  const requestedProfileId = options.profile ?? meta.recommendedProfile;
  const profile =
    (requestedProfileId && Object.hasOwn(LOCAL_COMPUTE_PROFILES, requestedProfileId)
      ? LOCAL_COMPUTE_PROFILES[requestedProfileId]
      : undefined) ?? LOCAL_COMPUTE_PROFILES["standard"]!;

  const totalSamples = Math.floor(options.sampleCount);
  const shardSize = Math.floor(requestedShardSize);
  const totalShards = Math.ceil(totalSamples / shardSize);
  const maxParallelShards =
    options.maxParallel !== undefined
      ? Math.max(1, Math.min(10000, Math.floor(options.maxParallel)))
      : Math.min(totalShards, DEFAULT_MAX_PARALLEL_SHARDS);

  const perSampleSeconds = meta.perSampleSeconds;
  const desktopBaselineSeconds = Number((totalSamples * perSampleSeconds).toFixed(2));

  const coresPerTask = Math.max(1, profile.nodes * profile.tasksPerNode * profile.cpus);
  const gpuMultiplier = profile.gpus > 0 ? 1 + 0.5 * profile.gpus : 1;
  const effectiveWorkersPerShard = Math.min(shardSize, coresPerTask);
  const intraShardSpeedup = (1 + 0.75 * (effectiveWorkersPerShard - 1)) * gpuMultiplier;
  const shardStartupSeconds = 0.5;
  const maxShardSamples = totalShards === 1 ? totalSamples : shardSize;

  const perShardSeconds = shardStartupSeconds + (maxShardSamples * perSampleSeconds) / intraShardSpeedup;
  const activeParallelShards = Math.min(totalShards, maxParallelShards);
  const waves = Math.ceil(totalShards / Math.max(1, activeParallelShards));
  const estimatedWallClockSeconds = Number((waves * perShardSeconds).toFixed(2));

  const totalNodeSeconds = (totalSamples * perSampleSeconds) / intraShardSpeedup + totalShards * shardStartupSeconds;
  const totalNodeHours = totalNodeSeconds / 3600;
  const estimatedCpuCoreHours = Number((totalNodeHours * coresPerTask).toFixed(4));
  const estimatedCredits = Number(Math.max(0.01, totalNodeHours * profile.costCreditsPerHour).toFixed(2));
  const estimatedSpeedupFactor = Number(
    (desktopBaselineSeconds / Math.max(0.01, estimatedWallClockSeconds)).toFixed(2),
  );

  const arrayRange = totalShards === 1 ? "0" : `0-${totalShards - 1}`;
  const arrayDirective = `#SBATCH --array=${arrayRange}%${maxParallelShards}`;

  return {
    templateId: template.id,
    totalSamples,
    totalShards,
    shardSize,
    maxParallelShards,
    profileId: profile.id,
    perSampleSeconds,
    desktopBaselineSeconds,
    estimatedWallClockSeconds,
    estimatedCpuCoreHours,
    estimatedCredits,
    estimatedSpeedupFactor,
    arrayDirective,
  };
}

export const Sweep: CommandModule<{}, SweepArgs> = {
  command: "sweep <action> [paths..]",
  describe: "Headless polyglot parameter sweep planner and dispatcher (local shards, appliance, or HPC)",
  builder: (yargs: Argv) => {
    return yargs
      .positional("action", {
        type: "string",
        choices: ["templates", "estimate", "run"] as const,
        demandOption: true,
        description: "Sweep action: templates | estimate | run",
      })
      .positional("paths", {
        type: "string",
        array: true,
        default: [] as string[],
        description: "Polyglot workspace files or directories to sweep",
      })
      .option("template", {
        type: "string",
        default: "modelica-uq",
        description: "Sweep template ID (see 'msx sweep templates')",
      })
      .option("samples", {
        type: "number",
        description: "Total number of sweep samples to generate",
      })
      .option("shard-size", {
        type: "number",
        description: "Number of samples per execution shard",
      })
      .option("max-parallel", {
        type: "number",
        description: "Maximum number of parallel shards per execution wave",
      })
      .option("profile", {
        type: "string",
        description: "Compute profile ID (standard, high-memory, gpu-a100, hpc-mpi-64, emt-distributed-cluster)",
      })
      .option("target", {
        type: "string",
        choices: ["local", "appliance", "hpc"] as const,
        default: "local",
        description: "Execution target: local | appliance | hpc",
      })
      .option("api-url", {
        type: "string",
        description: "ModelScript Appliance or Cloud HPC API URL",
      })
      .option("out", {
        type: "string",
        description: "Output directory for local sweep artifacts (default: .modelscript-sweep/<id>)",
      })
      .option("report-html", {
        type: "string",
        description: "Write a self-contained HTML sweep summary report to path",
      })
      .option("json", {
        type: "boolean",
        default: false,
        description: "Output machine-readable JSON",
      }) as unknown as Argv<SweepArgs>;
  },
  handler: async (args: ArgumentsCamelCase<SweepArgs>) => {
    let aborted = false;
    const abortController = new AbortController();
    const unregisterShutdown = registerShutdownHandler(() => {
      aborted = true;
      abortController.abort();
    });

    try {
      const action = (args.action || "").toLowerCase();
      const asJson = Boolean(args.json);

      if (action === "templates") {
        if (asJson) {
          console.log(JSON.stringify({ templates: SWEEP_TEMPLATES }, null, 2));
          return;
        }
        console.log(`\nAvailable Polyglot Sweep Templates (${SWEEP_TEMPLATES.length}):\n`);
        console.log("ID".padEnd(28) + "DOMAIN".padEnd(14) + "STRATEGY".padEnd(14) + "SAMPLES".padEnd(9) + "EXTENSIONS");
        console.log("-".repeat(92));
        for (const t of SWEEP_TEMPLATES) {
          console.log(
            `${t.id.padEnd(28)}${t.domain.padEnd(14)}${t.strategy.padEnd(14)}${String(t.defaultSamples).padEnd(9)}${t.extensions.join(", ")}`,
          );
        }
        console.log("");
        return;
      }

      if (action === "estimate") {
        try {
          const template = resolveSweepTemplate(args.template);
          const sampleCount = args.samples ?? template.defaultSamples;
          const shardSize = args.shardSize ?? args["shard-size"];
          const maxParallel = args.maxParallel ?? args["max-parallel"];
          const profile = args.profile;
          const apiUrl = args.apiUrl ?? args["api-url"];

          let estimate: SweepCostEstimate;
          if (apiUrl) {
            const baseUrl = normalizeApiUrl(apiUrl);
            const token = resolveSweepAuthToken();
            const res = await fetchWithTimeout(`${baseUrl}/api/v1/cae/sweeps/polyglot/estimate`, {
              method: "POST",
              headers: buildApiHeaders({ token, contentType: "application/json" }),
              body: JSON.stringify({
                templateId: template.id,
                sampling: { sampleCount },
                ...(shardSize !== undefined || maxParallel !== undefined
                  ? {
                      sharding: {
                        ...(shardSize !== undefined ? { shardSize } : {}),
                        ...(maxParallel !== undefined ? { maxParallelShards: maxParallel } : {}),
                      },
                    }
                  : {}),
                ...(profile ? { options: { profile } } : {}),
              }),
              signal: abortController.signal,
            });
            const rawText = await res.text();
            let parsed: Record<string, unknown> = {};
            if (rawText) {
              try {
                parsed = JSON.parse(rawText) as Record<string, unknown>;
              } catch {
                parsed = { raw: rawText };
              }
            }
            if (!res.ok) {
              const errMsg =
                typeof parsed["error"] === "string" ? parsed["error"] : res.statusText || `HTTP ${res.status}`;
              throw new Error(`Remote sweep estimate failed (${res.status}): ${errMsg}`);
            }
            estimate = parsed as unknown as SweepCostEstimate;
          } else {
            estimate = estimateSweepLocal({
              templateId: template.id,
              sampleCount,
              shardSize,
              maxParallel,
              profile,
            });
          }

          if (asJson) {
            console.log(JSON.stringify(estimate, null, 2));
          } else {
            console.log(`\nPre-Flight Polyglot Sweep Estimate (${estimate.templateId}):\n`);
            console.log(`  Profile:           ${estimate.profileId}`);
            console.log(
              `  Samples / Shards:  ${estimate.totalSamples} sample(s) across ${estimate.totalShards} shard(s) (size=${estimate.shardSize}, maxParallel=${estimate.maxParallelShards})`,
            );
            console.log(
              `  Desktop Baseline:  ${estimate.desktopBaselineSeconds}s (${estimate.perSampleSeconds}s/sample)`,
            );
            console.log(
              `  Est. Wall Clock:   ${estimate.estimatedWallClockSeconds}s (~${estimate.estimatedSpeedupFactor}x speedup)`,
            );
            console.log(`  Est. Core-Hours:   ${estimate.estimatedCpuCoreHours} CPU core-h`);
            console.log(`  Est. Credits:      ${estimate.estimatedCredits} credits`);
            console.log(`  Cluster Directive: ${estimate.arrayDirective}\n`);
          }
        } catch (err: unknown) {
          if (aborted) return;
          console.error(`Error [sweep estimate]: ${err instanceof Error ? err.message : String(err)}`);
          process.exitCode = 1;
        }
        return;
      }

      if (action === "run") {
        try {
          const template = resolveSweepTemplate(args.template);
          const inputPaths = args.paths && args.paths.length > 0 ? args.paths : ["."];
          const workspace = packagePolyglotWorkspace(inputPaths);

          if (workspace.files.length === 0) {
            console.error(`Error: No supported polyglot engineering files found in: ${inputPaths.join(", ")}`);
            process.exitCode = 1;
            return;
          }

          const samples = args.samples ?? template.defaultSamples;
          const shardSize = args.shardSize ?? args["shard-size"] ?? 4;
          const maxParallel = args.maxParallel ?? args["max-parallel"] ?? 4;
          const target = (args.target ?? "local") as "local" | "appliance" | "hpc";
          const reportHtmlArg = args.reportHtml ?? args["report-html"];

          const shardPlan = computeShardPlan({
            templateId: template.id,
            workspaceHash: workspace.workspaceHash,
            samples,
            shardSize,
            maxParallel,
          });

          if (target === "local") {
            const outDir = args.out ?? path.join(".modelscript-sweep", shardPlan.sweepId);
            const written = writeLocalSweepArtifacts({
              outDir,
              template,
              workspace,
              shardPlan,
            });

            let reportHtmlPath: string | undefined;
            if (reportHtmlArg) {
              reportHtmlPath = path.resolve(process.cwd(), reportHtmlArg);
              fs.mkdirSync(path.dirname(reportHtmlPath), { recursive: true });
              fs.writeFileSync(reportHtmlPath, buildLocalSweepHtmlReport(written.manifest), "utf-8");
            }

            if (asJson) {
              console.log(
                JSON.stringify(
                  {
                    status: "planned",
                    target: "local",
                    outDir: written.outDir,
                    manifestPath: written.manifestPath,
                    shardFiles: written.shardFiles,
                    ...(reportHtmlPath ? { reportHtmlPath } : {}),
                    manifest: written.manifest,
                  },
                  null,
                  2,
                ),
              );
            } else {
              console.log(`✔ Polyglot sweep '${shardPlan.sweepId}' staged locally`);
              console.log(`  Template:       ${template.id} (${template.strategy})`);
              console.log(`  Workspace Hash: ${workspace.workspaceHash}`);
              console.log(`  Files Packaged: ${workspace.fileCount} (${workspace.languages.join(", ")})`);
              console.log(
                `  Shards:         ${shardPlan.totalShards} shard(s) x ${shardPlan.shardSize} sample(s) (total=${shardPlan.totalSamples}, maxParallel=${shardPlan.maxParallel})`,
              );
              console.log(`  Manifest:       ${written.manifestPath}`);
              if (reportHtmlPath) {
                console.log(`  HTML Report:    ${reportHtmlPath}`);
              }
            }
            return;
          }

          // Remote dispatch: appliance | hpc
          const apiUrl = args.apiUrl ?? args["api-url"];
          const bundle = createCompressedWorkspaceBundle(inputPaths);
          const serverStrategy = template.strategy === "monte-carlo" ? "random" : template.strategy;
          const response = await submitPolyglotSweepRemote({
            apiUrl,
            target,
            bundle,
            signal: abortController.signal,
            payload: {
              sweepId: shardPlan.sweepId,
              target,
              templateId: template.id,
              template,
              samples: shardPlan.totalSamples,
              shardSize: shardPlan.shardSize,
              maxParallel: shardPlan.maxParallel,
              sampling: {
                strategy: serverStrategy,
                sampleCount: shardPlan.totalSamples,
              },
              sharding: {
                shardSize: shardPlan.shardSize,
                maxParallelShards: shardPlan.maxParallel,
              },
              workspace,
              shardPlan,
            },
          });

          let reportHtmlPath: string | undefined;
          if (reportHtmlArg) {
            const remoteSweepId = typeof response["sweepId"] === "string" ? response["sweepId"] : shardPlan.sweepId;
            const token = resolveSweepAuthToken();
            const baseUrl = normalizeApiUrl(apiUrl);
            const reportRes = await fetchWithTimeout(
              `${baseUrl}/api/v1/cae/sweeps/polyglot/${encodeURIComponent(remoteSweepId)}/report.html`,
              {
                method: "GET",
                headers: buildApiHeaders({
                  token,
                  extra: { Accept: "text/html,application/xhtml+xml,*/*" },
                }),
                signal: abortController.signal,
              },
            );
            if (reportRes.ok) {
              const html = await reportRes.text();
              reportHtmlPath = path.resolve(process.cwd(), reportHtmlArg);
              fs.mkdirSync(path.dirname(reportHtmlPath), { recursive: true });
              fs.writeFileSync(reportHtmlPath, html, "utf-8");
            }
          }

          if (asJson) {
            console.log(
              JSON.stringify(
                {
                  status: "submitted",
                  target,
                  sweepId: shardPlan.sweepId,
                  bundleHash: bundle.bundleHash,
                  workspace,
                  shardPlan,
                  ...(reportHtmlPath ? { reportHtmlPath } : {}),
                  remote: response,
                },
                null,
                2,
              ),
            );
          } else {
            console.log(`✔ Polyglot sweep '${shardPlan.sweepId}' submitted to ${target} (${normalizeApiUrl(apiUrl)})`);
            console.log(`  Workspace Hash: ${workspace.workspaceHash}`);
            console.log(`  Bundle Hash:    ${bundle.bundleHash}`);
            console.log(`  Shards:         ${shardPlan.totalShards} (${shardPlan.totalSamples} samples)`);
            if (typeof response["jobId"] === "string" || typeof response["sweepId"] === "string") {
              console.log(`  Remote ID:      ${String(response["sweepId"] ?? response["jobId"])}`);
            }
            if (reportHtmlPath) {
              console.log(`  HTML Report:    ${reportHtmlPath}`);
            }
          }
        } catch (err: unknown) {
          if (aborted) return;
          console.error(`Error [sweep run]: ${err instanceof Error ? err.message : String(err)}`);
          process.exitCode = 1;
        }
        return;
      }

      console.error(`Error: Unknown sweep action '${args.action}'. Expected 'templates', 'estimate', or 'run'.`);
      process.exitCode = 1;
    } finally {
      unregisterShutdown();
    }
  },
};
