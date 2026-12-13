// SPDX-License-Identifier: AGPL-3.0-or-later

import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { diffIfcModelsSync, exportFindingsToBcf } from "../src/diff-bcf.js";
import { indexIfcDocument } from "../src/indexing.js";
import { detectIfcClashes } from "../src/lints/clash-clearance.js";
import { generateIdsAuditReport } from "../src/lints/ids-validator.js";
import { lintIfcContent } from "../src/lints/ifc-linter.js";
import { compileIfcDocument, compileIfcToInstancedScene, sliceAllDocumentFloorplans } from "../src/tessellator.js";

type Stage = "all" | "ids" | "corpus" | "diff";

interface RunnerOptions {
  stage: Stage;
  corpusDir: string;
  reportJson?: string | undefined;
  reportHtml?: string | undefined;
  ifcopenshell: boolean;
}

interface CorpusFileResult {
  file: string;
  schema: string;
  entityCount: number;
  syntaxErrorCount: number;
  meshCount: number;
  instancedBatchCount: number;
  floorplanCount: number;
  elapsedMs: number;
  passed: boolean;
  error?: string | undefined;
}

interface IdsCheckResult {
  ifcFile: string;
  idsFile: string;
  totalChecks: number;
  failedChecks: number;
  passRate: number;
  passed: boolean;
}

interface DiffCheckResult {
  file: string;
  selfDiffCount: number;
  bcfByteLength: number;
  passed: boolean;
}

interface ConformanceSummary {
  stage: Stage;
  corpusDir: string;
  ifcopenshellStatus: "skipped" | "available" | "unavailable";
  corpusResults: CorpusFileResult[];
  idsResults: IdsCheckResult[];
  diffResults: DiffCheckResult[];
  totalPassed: number;
  totalFailed: number;
}

function parseCliArgs(argv: readonly string[]): RunnerOptions {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const defaultCorpusDir = path.resolve(here, "..", "examples");
  let stage: Stage = "all";
  let corpusDir = defaultCorpusDir;
  let reportJson: string | undefined;
  let reportHtml: string | undefined;
  let ifcopenshell = false;

  for (const arg of argv) {
    if (arg.startsWith("--stage=")) {
      const val = arg.slice("--stage=".length);
      if (val === "all" || val === "ids" || val === "corpus" || val === "diff") {
        stage = val;
      }
    } else if (arg.startsWith("--corpus-dir=")) {
      corpusDir = path.resolve(arg.slice("--corpus-dir=".length));
    } else if (arg.startsWith("--report-json=")) {
      reportJson = path.resolve(arg.slice("--report-json=".length));
    } else if (arg.startsWith("--report-html=")) {
      reportHtml = path.resolve(arg.slice("--report-html=".length));
    } else if (arg === "--ifcopenshell") {
      ifcopenshell = true;
    }
  }

  return { stage, corpusDir, reportJson, reportHtml, ifcopenshell };
}

function collectFilesByExt(dir: string, ext: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesByExt(full, ext));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(ext)) {
      results.push(full);
    }
  }
  return results.sort();
}

function detectIfcopenshell(): boolean {
  try {
    execSync('python3 -c "import ifcopenshell"', { stdio: "ignore", timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function renderSummaryHtml(summary: ConformanceSummary): string {
  const corpusRows = summary.corpusResults
    .map(
      (r) =>
        `<tr><td>${escapeHtml(r.file)}</td><td>${escapeHtml(r.schema)}</td><td>${r.entityCount}</td><td>${r.meshCount}</td><td>${r.instancedBatchCount}</td><td>${r.floorplanCount}</td><td>${r.elapsedMs.toFixed(1)}ms</td><td>${r.passed ? "PASS" : "FAIL"}</td></tr>`,
    )
    .join("");
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><title>ModelScript IFC Conformance Report</title>',
    "<style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;padding:24px}table{border-collapse:collapse;width:100%;margin:12px 0 24px}th,td{border:1px solid #334155;padding:8px;text-align:left;font-size:13px}th{background:#1e293b}</style>",
    "</head><body>",
    `<h1>IFC Conformance Summary (stage: ${escapeHtml(summary.stage)})</h1>`,
    `<p>Passed: ${summary.totalPassed} | Failed: ${summary.totalFailed} | IfcOpenShell: ${summary.ifcopenshellStatus}</p>`,
    `<table><thead><tr><th>File</th><th>Schema</th><th>Entities</th><th>Meshes</th><th>Instanced Batches</th><th>Floorplans</th><th>Time</th><th>Status</th></tr></thead><tbody>${corpusRows}</tbody></table>`,
    "</body></html>",
  ].join("");
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const ifcFiles = collectFilesByExt(opts.corpusDir, ".ifc");
  const idsFiles = collectFilesByExt(opts.corpusDir, ".ids");

  const ifcopenshellStatus: ConformanceSummary["ifcopenshellStatus"] = !opts.ifcopenshell
    ? "skipped"
    : detectIfcopenshell()
      ? "available"
      : "unavailable";

  const corpusResults: CorpusFileResult[] = [];
  const idsResults: IdsCheckResult[] = [];
  const diffResults: DiffCheckResult[] = [];

  for (const filePath of ifcFiles) {
    const rel = path.relative(process.cwd(), filePath);
    const content = fs.readFileSync(filePath, "utf8");
    const t0 = performance.now();

    if (opts.stage === "all" || opts.stage === "corpus") {
      try {
        const index = indexIfcDocument(content);
        const diags = await lintIfcContent(content);
        const syntaxErrors = diags.filter((d) => d.code.startsWith("IFC1"));
        const meshes = compileIfcDocument(index);
        const instanced = compileIfcToInstancedScene(index);
        const floorplans = sliceAllDocumentFloorplans(index, meshes);
        const expectInvalid = /invalid|malformed|syntax/i.test(path.basename(filePath));
        const allFinite = meshes.every((m) => Number.isFinite(m.aabb.min[0]) && Number.isFinite(m.aabb.max[0]));
        const passed = (expectInvalid || syntaxErrors.length === 0) && index.entities.length > 0 && allFinite;

        corpusResults.push({
          file: rel,
          schema: index.schema,
          entityCount: index.entities.length,
          syntaxErrorCount: syntaxErrors.length,
          meshCount: meshes.length,
          instancedBatchCount: instanced.instancedBatches.length,
          floorplanCount: floorplans.length,
          elapsedMs: performance.now() - t0,
          passed,
        });
      } catch (err) {
        corpusResults.push({
          file: rel,
          schema: "UNKNOWN",
          entityCount: 0,
          syntaxErrorCount: 0,
          meshCount: 0,
          instancedBatchCount: 0,
          floorplanCount: 0,
          elapsedMs: performance.now() - t0,
          passed: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if ((opts.stage === "all" || opts.stage === "ids") && idsFiles.length > 0 && !/noncompliant|clash/i.test(rel)) {
      const index = indexIfcDocument(content);
      for (const idsPath of idsFiles) {
        const idsXml = fs.readFileSync(idsPath, "utf8");
        const report = generateIdsAuditReport(index, idsXml);
        idsResults.push({
          ifcFile: rel,
          idsFile: path.relative(process.cwd(), idsPath),
          totalChecks: report.totalChecks,
          failedChecks: report.failedChecks,
          passRate: report.passRate,
          passed: report.html.includes("IDS 1.0 Audit Report") && report.totalSpecifications > 0,
        });
      }
    }

    if (opts.stage === "all" || opts.stage === "diff") {
      const index = indexIfcDocument(content);
      const meshes = compileIfcDocument(index);
      const clashes = detectIfcClashes(meshes);
      const selfDiff = diffIfcModelsSync(content, content, { runComplianceDiff: false });
      const selfDiffCount = selfDiff.added.length + selfDiff.removed.length + selfDiff.modified.length;
      const bcf = exportFindingsToBcf(clashes, [], { version: "3.0", index, meshes });
      const passed = selfDiffCount === 0 && bcf.bcfZip.byteLength > 0;
      diffResults.push({
        file: rel,
        selfDiffCount,
        bcfByteLength: bcf.bcfZip.byteLength,
        passed,
      });
    }
  }

  const allChecks = [...corpusResults, ...idsResults, ...diffResults];
  const totalPassed = allChecks.filter((r) => r.passed).length;
  const totalFailed = allChecks.length - totalPassed;

  const summary: ConformanceSummary = {
    stage: opts.stage,
    corpusDir: path.relative(process.cwd(), opts.corpusDir),
    ifcopenshellStatus,
    corpusResults,
    idsResults,
    diffResults,
    totalPassed,
    totalFailed,
  };

  if (opts.reportJson) {
    fs.mkdirSync(path.dirname(opts.reportJson), { recursive: true });
    fs.writeFileSync(opts.reportJson, JSON.stringify(summary, null, 2), "utf8");
  }
  if (opts.reportHtml) {
    fs.mkdirSync(path.dirname(opts.reportHtml), { recursive: true });
    fs.writeFileSync(opts.reportHtml, renderSummaryHtml(summary), "utf8");
  }

  console.log(
    `[ifc-conformance] stage=${summary.stage} corpus=${summary.corpusDir} passed=${totalPassed} failed=${totalFailed} ifcopenshell=${ifcopenshellStatus}`,
  );
  for (const r of corpusResults) {
    console.log(
      `  corpus ${r.passed ? "PASS" : "FAIL"} ${r.file} (${r.schema}, ${r.entityCount} entities, ${r.meshCount} meshes, ${r.elapsedMs.toFixed(1)}ms)`,
    );
  }
  for (const r of idsResults) {
    console.log(
      `  ids    ${r.passed ? "PASS" : "FAIL"} ${r.ifcFile} x ${r.idsFile} (passRate=${(r.passRate * 100).toFixed(1)}%)`,
    );
  }
  for (const r of diffResults) {
    console.log(
      `  diff   ${r.passed ? "PASS" : "FAIL"} ${r.file} (selfDiff=${r.selfDiffCount}, bcfBytes=${r.bcfByteLength})`,
    );
  }

  if (totalFailed > 0 || allChecks.length === 0) {
    process.exitCode = 1;
  }
}

void main();
