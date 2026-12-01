// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unified 2D Diagram & 3D CAD/Mesh Rendering Verification Runner
 *
 * Runs both:
 *   - 2D diagram builders, language diagram backends, auto-layout, and SVG renderer
 *   - 3D CAD CSG primitives/booleans, STEP/USD/ECAD/URDF compilers, and real public 3D datasets
 *
 * Usage:
 *   npx tsx --tsconfig /dev/null scripts/bench/verify-rendering.ts
 *   npx tsx --tsconfig /dev/null scripts/bench/verify-rendering.ts --mode=2d
 *   npx tsx --tsconfig /dev/null scripts/bench/verify-rendering.ts --mode=3d --filter=cad,stl
 *   npx tsx --tsconfig /dev/null scripts/bench/verify-rendering.ts --report-json=.cache/rendering/latest-report.json --report-html=.cache/rendering/report.html
 */

import fs from "node:fs";
import path from "node:path";
import { run2DExtraRenderingSuite } from "./verify-rendering-2d-extra.js";
import { run2DRenderingSuite, type RenderCheckResult } from "./verify-rendering-2d.js";
import { run3DExtraRenderingSuite } from "./verify-rendering-3d-extra.js";
import { run3DRenderingSuite } from "./verify-rendering-3d.js";

interface CliOptions {
  mode: "all" | "2d" | "3d";
  filter?: Set<string>;
  strict: boolean;
  reportJson?: string;
  reportHtml?: string;
}

function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { mode: "all", strict: false };
  for (const arg of argv) {
    if (arg.startsWith("--mode=")) {
      const m = arg.slice("--mode=".length).trim().toLowerCase();
      if (m === "all" || m === "2d" || m === "3d") opts.mode = m;
    } else if (arg.startsWith("--filter=")) {
      const vals = arg
        .slice("--filter=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (vals.length > 0) opts.filter = new Set(vals);
    } else if (arg === "--strict") {
      opts.strict = true;
    } else if (arg.startsWith("--report-json=")) {
      opts.reportJson = arg.slice("--report-json=".length).trim();
    } else if (arg.startsWith("--report-html=")) {
      opts.reportHtml = arg.slice("--report-html=".length).trim();
    }
  }
  return opts;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function printSummaryTable(results: RenderCheckResult[]): void {
  const pad = (s: string, w: number): string =>
    s.length >= w ? s.slice(0, w - 1) + "…" : s + " ".repeat(w - s.length);

  const cols = [
    { header: "Dom", width: 4, get: (r: RenderCheckResult) => r.domain.toUpperCase() },
    { header: "Target", width: 30, get: (r: RenderCheckResult) => r.target },
    { header: "Status", width: 6, get: (r: RenderCheckResult) => r.status },
    { header: "Key Metric", width: 34, get: (r: RenderCheckResult) => r.keyMetric },
    { header: "Time", width: 7, get: (r: RenderCheckResult) => `${r.durationMs}ms` },
    { header: "Notes", width: 56, get: (r: RenderCheckResult) => r.notes },
  ];

  console.log("");
  console.log(cols.map((c) => pad(c.header, c.width)).join(" | "));
  console.log(cols.map((c) => "-".repeat(c.width)).join(" | "));
  for (const r of results) {
    console.log(cols.map((c) => pad(c.get(r), c.width)).join(" | "));
  }
  console.log("");

  const pass = results.filter((r) => r.status === "PASS").length;
  const fail = results.filter((r) => r.status === "FAIL").length;
  const skip = results.filter((r) => r.status === "SKIP").length;
  const err = results.filter((r) => r.status === "ERROR").length;
  const d2 = results.filter((r) => r.domain === "2d");
  const d3 = results.filter((r) => r.domain === "3d");
  console.log(
    `Summary: Total=${results.length} | PASS=${pass} | FAIL=${fail} | SKIP=${skip} | ERROR=${err} ` +
      `(2D: ${d2.filter((r) => r.status === "PASS").length}/${d2.length}, 3D: ${d3.filter((r) => r.status === "PASS").length}/${d3.length})`,
  );
}

function buildHtmlGallery(results: RenderCheckResult[]): string {
  const pass = results.filter((r) => r.status === "PASS").length;
  const fail = results.filter((r) => r.status === "FAIL").length;
  const err = results.filter((r) => r.status === "ERROR").length;

  const cards = results
    .map((r) => {
      const badgeColor = r.status === "PASS" ? "#10b981" : r.status === "FAIL" ? "#ef4444" : "#f59e0b";
      const lightBox = r.svgLight
        ? `<div class="preview light">${r.svgLight}</div>`
        : `<div class="preview empty">No light SVG</div>`;
      const darkBox = r.domain === "2d" && r.svgDark ? `<div class="preview dark">${r.svgDark}</div>` : "";
      return `
      <article class="card ${r.status.toLowerCase()}">
        <header>
          <span class="dom">${r.domain.toUpperCase()}</span>
          <strong>${escapeHtml(r.target)}</strong>
          <span class="badge" style="background:${badgeColor}">${r.status}</span>
        </header>
        <div class="meta">
          <div><b>Builder:</b> ${escapeHtml(r.builder)}</div>
          <div><b>Metric:</b> <code>${escapeHtml(r.keyMetric)}</code> (${r.durationMs}ms)</div>
          <div class="notes">${escapeHtml(r.notes)}</div>
        </div>
        <div class="previews ${darkBox ? "dual" : "single"}">
          ${lightBox}
          ${darkBox}
        </div>
      </article>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>ModelScript 2D &amp; 3D Rendering Verification Gallery</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0b1120; color: #e2e8f0; margin: 0; padding: 24px; }
    h1 { margin: 0 0 8px; font-size: 22px; }
    .summary { color: #94a3b8; margin-bottom: 20px; font-size: 14px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(460px, 1fr)); gap: 16px; }
    .card { background: #111827; border: 1px solid #1f2937; border-radius: 10px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
    .card.fail { border-color: #ef4444; }
    .card.error { border-color: #f59e0b; }
    header { display: flex; align-items: center; gap: 8px; }
    .dom { font-size: 11px; padding: 2px 6px; border-radius: 4px; background: #1e293b; color: #38bdf8; font-weight: 700; }
    .badge { margin-left: auto; font-size: 11px; padding: 2px 8px; border-radius: 999px; color: #0b1120; font-weight: 700; }
    .meta { font-size: 12px; color: #94a3b8; line-height: 1.45; }
    .notes { color: #cbd5e1; margin-top: 2px; word-break: break-word; }
    .previews.dual { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .previews.single { display: grid; grid-template-columns: 1fr; }
    .preview { border-radius: 6px; overflow: hidden; border: 1px solid #334155; height: 220px; display: flex; align-items: center; justify-content: center; }
    .preview.light { background: #ffffff; }
    .preview.dark { background: #0f172a; }
    .preview.empty { background: #0f172a; color: #64748b; font-size: 12px; }
    .preview svg { width: 100%; height: 100%; display: block; }
  </style>
</head>
<body>
  <h1>ModelScript 2D &amp; 3D Rendering Verification Gallery</h1>
  <div class="summary">Generated ${new Date().toISOString()} &middot; Total: ${results.length} &middot; PASS: ${pass} &middot; FAIL: ${fail} &middot; ERROR: ${err}</div>
  <div class="grid">
    ${cards}
  </div>
</body>
</html>`;
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const results: RenderCheckResult[] = [];

  const suiteOpts = opts.filter !== undefined ? { filter: opts.filter } : {};
  if (opts.mode === "all" || opts.mode === "2d") {
    const r2d = await run2DRenderingSuite(suiteOpts);
    const r2dExtra = await run2DExtraRenderingSuite(suiteOpts);
    results.push(...r2d, ...r2dExtra);
  }
  if (opts.mode === "all" || opts.mode === "3d") {
    const r3d = (await run3DRenderingSuite(suiteOpts)) as RenderCheckResult[];
    const r3dExtra = (await run3DExtraRenderingSuite(suiteOpts)) as RenderCheckResult[];
    results.push(...r3d, ...r3dExtra);
  }

  printSummaryTable(results);

  if (opts.reportJson) {
    const outPath = path.resolve(process.cwd(), opts.reportJson);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    // Strip heavy SVG markup from JSON summary so it stays compact and fast to parse.
    const compact = results.map(({ svgLight, svgDark, ...rest }) => ({
      ...rest,
      hasSvgLight: Boolean(svgLight),
      hasSvgDark: Boolean(svgDark),
    }));
    fs.writeFileSync(
      outPath,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          summary: {
            total: results.length,
            pass: results.filter((r) => r.status === "PASS").length,
            fail: results.filter((r) => r.status === "FAIL").length,
            skip: results.filter((r) => r.status === "SKIP").length,
            error: results.filter((r) => r.status === "ERROR").length,
          },
          results: compact,
        },
        null,
        2,
      ),
      "utf8",
    );
    console.log(`JSON report written to ${outPath}`);
  }

  if (opts.reportHtml) {
    const htmlPath = path.resolve(process.cwd(), opts.reportHtml);
    fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
    fs.writeFileSync(htmlPath, buildHtmlGallery(results), "utf8");
    console.log(`HTML gallery written to ${htmlPath}`);
  }

  if (opts.strict && results.some((r) => r.status === "FAIL" || r.status === "ERROR")) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
