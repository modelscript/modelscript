// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import { buildApiHeaders, normalizeApiUrl } from "../util/api-client.js";
import { getToken } from "../util/auth.js";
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
  target?: "local" | "appliance" | "hpc" | undefined;
  apiUrl?: string | undefined;
  "api-url"?: string | undefined;
  out?: string | undefined;
  reportHtml?: string | undefined;
  "report-html"?: string | undefined;
  json?: boolean | undefined;
}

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
    const bundleRes = await fetch(bundleEndpoint, {
      method: "POST",
      headers: buildApiHeaders({ token, contentType: "application/gzip" }),
      body: new Uint8Array(options.bundle.gzipBuffer),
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
  const res = await fetch(endpoint, {
    method: "POST",
    headers: buildApiHeaders({ token, contentType: "application/json" }),
    body: JSON.stringify(dispatchPayload),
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

export const Sweep: CommandModule<{}, SweepArgs> = {
  command: "sweep <action> [paths..]",
  describe: "Headless polyglot parameter sweep planner and dispatcher (local shards, appliance, or HPC)",
  builder: (yargs: Argv) => {
    return yargs
      .positional("action", {
        type: "string",
        choices: ["templates", "run"] as const,
        demandOption: true,
        description: "Sweep action: templates | run",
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
        default: 4,
        description: "Number of samples per execution shard",
      })
      .option("max-parallel", {
        type: "number",
        default: 4,
        description: "Maximum number of parallel shards per execution wave",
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
          const reportRes = await fetch(
            `${baseUrl}/api/v1/cae/sweeps/polyglot/${encodeURIComponent(remoteSweepId)}/report.html`,
            {
              method: "GET",
              headers: buildApiHeaders({
                token,
                extra: { Accept: "text/html,application/xhtml+xml,*/*" },
              }),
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
        console.error(`Error [sweep run]: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
      }
      return;
    }

    console.error(`Error: Unknown sweep action '${args.action}'. Expected 'templates' or 'run'.`);
    process.exitCode = 1;
  },
};
