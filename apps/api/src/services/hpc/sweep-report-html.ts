// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PolyglotSweepShardSummary, PolyglotSweepState } from "../cae-sweep-orchestrator.js";
import type { MetricSummary, ReducedSweepSummary } from "./polyglot-shard-executor.js";

/**
 * Escapes untrusted values for safe interpolation into HTML text nodes and quoted attributes.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/`/g, "&#96;");
}

function sanitizeJsonForDataUri(payload: unknown): string {
  const raw = JSON.stringify(payload, null, 2);
  const escaped = raw
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return encodeURIComponent(escaped).replace(/'/g, "%27");
}

function sanitizeDownloadFilename(rawId: string): string {
  const cleaned = rawId.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 80) : "polyglot-sweep";
}

function formatMetricNumber(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 1e5 || (abs > 0 && abs < 1e-3)) {
    return value.toExponential(3);
  }
  if (Number.isInteger(value)) {
    return value.toLocaleString("en-US");
  }
  return Number(value.toFixed(4)).toString();
}

function formatDurationMs(durationMs: number | undefined): string {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
    return "—";
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)} ms`;
  }
  if (durationMs < 60_000) {
    return `${(durationMs / 1000).toFixed(2)} s`;
  }
  return `${(durationMs / 60_000).toFixed(2)} min`;
}

function getStatusTone(status: string): "success" | "info" | "warn" | "danger" | "neutral" {
  switch (status) {
    case "completed":
      return "success";
    case "running":
      return "info";
    case "queued":
    case "pending":
    case "partial_success":
      return "warn";
    case "failed":
      return "danger";
    default:
      return "neutral";
  }
}

function renderMetricChartCard(metricName: string, metric: MetricSummary): string {
  const safeName = escapeHtml(metricName);
  const minVal = Number.isFinite(metric.min) ? metric.min : 0;
  const maxVal = Number.isFinite(metric.max) ? Math.max(minVal, metric.max) : minVal;
  const meanVal = Number.isFinite(metric.mean) ? metric.mean : (minVal + maxVal) / 2;
  const p95Val = Number.isFinite(metric.p95) ? metric.p95 : maxVal;
  const violations =
    Number.isFinite(metric.violationCount) && metric.violationCount > 0 ? Math.round(metric.violationCount) : 0;

  const trackStart = 24;
  const trackEnd = 436;
  const trackWidth = trackEnd - trackStart;
  const span = maxVal - minVal;

  const mapX = (val: number): number => {
    if (!Number.isFinite(val) || span <= 0) {
      return (trackStart + trackEnd) / 2;
    }
    const ratio = Math.min(1, Math.max(0, (val - minVal) / span));
    return Number((trackStart + ratio * trackWidth).toFixed(2));
  };

  const minX = span <= 0 ? trackStart + trackWidth * 0.25 : mapX(minVal);
  const maxX = span <= 0 ? trackStart + trackWidth * 0.75 : mapX(maxVal);
  const meanX = mapX(meanVal);
  const p95X = mapX(p95Val);
  const barWidth = Math.max(4, Number((maxX - minX).toFixed(2)));

  const violationClass = violations > 0 ? "badge-danger" : "badge-success";
  const violationLabel = violations === 1 ? "1 violation" : `${violations.toLocaleString("en-US")} violations`;

  return `<article class="metric-card">
  <div class="metric-header">
    <h3 class="metric-title">${safeName}</h3>
    <span class="badge ${violationClass}">${escapeHtml(violationLabel)}</span>
  </div>
  <svg class="whisker-svg" viewBox="0 0 460 76" role="img" aria-label="${safeName} distribution chart">
    <title>${safeName}: min ${escapeHtml(formatMetricNumber(minVal))}, mean ${escapeHtml(formatMetricNumber(meanVal))}, p95 ${escapeHtml(formatMetricNumber(p95Val))}, max ${escapeHtml(formatMetricNumber(maxVal))}</title>
    <line x1="${trackStart}" y1="34" x2="${trackEnd}" y2="34" stroke="#1e293b" stroke-width="6" stroke-linecap="round" />
    <rect x="${minX}" y="30" width="${barWidth}" height="8" rx="4" fill="#0284c7" fill-opacity="0.45" stroke="#38bdf8" stroke-width="1" />
    <line x1="${minX}" y1="22" x2="${minX}" y2="46" stroke="#94a3b8" stroke-width="2" stroke-linecap="round" />
    <line x1="${maxX}" y1="22" x2="${maxX}" y2="46" stroke="#94a3b8" stroke-width="2" stroke-linecap="round" />
    <line x1="${p95X}" y1="18" x2="${p95X}" y2="50" stroke="#f59e0b" stroke-width="2.5" stroke-dasharray="3 2" />
    <polygon points="${p95X},14 ${p95X - 4.5},21 ${p95X + 4.5},21" fill="#f59e0b" />
    <circle cx="${meanX}" cy="34" r="5.5" fill="#38bdf8" stroke="#0f172a" stroke-width="1.8" />
    <text x="${minX}" y="64" text-anchor="middle" class="svg-label">min ${escapeHtml(formatMetricNumber(minVal))}</text>
    <text x="${maxX}" y="64" text-anchor="middle" class="svg-label">max ${escapeHtml(formatMetricNumber(maxVal))}</text>
  </svg>
  <dl class="metric-stats">
    <div><dt>Min</dt><dd>${escapeHtml(formatMetricNumber(minVal))}</dd></div>
    <div><dt><span class="dot dot-mean"></span>Mean</dt><dd>${escapeHtml(formatMetricNumber(meanVal))}</dd></div>
    <div><dt><span class="dot dot-p95"></span>P95</dt><dd>${escapeHtml(formatMetricNumber(p95Val))}</dd></div>
    <div><dt>Max</dt><dd>${escapeHtml(formatMetricNumber(maxVal))}</dd></div>
  </dl>
</article>`;
}

function renderShardRow(shard: PolyglotSweepShardSummary): string {
  const tone = getStatusTone(shard.status);
  const completedText =
    typeof shard.completedSamples === "number" && Number.isFinite(shard.completedSamples)
      ? shard.completedSamples.toLocaleString("en-US")
      : "—";
  const failedText =
    typeof shard.failedSamples === "number" && Number.isFinite(shard.failedSamples)
      ? shard.failedSamples.toLocaleString("en-US")
      : "—";
  const errorCell = shard.error
    ? `<span class="shard-error">${escapeHtml(shard.error)}</span>`
    : `<span class="muted">—</span>`;

  return `<tr>
  <td class="mono">#${escapeHtml(shard.shardIndex)}</td>
  <td class="mono">${escapeHtml(shard.startSample)}–${escapeHtml(shard.endSample)} <span class="muted">(${escapeHtml(shard.count)})</span></td>
  <td><span class="badge badge-${tone}">${escapeHtml(shard.status)}</span></td>
  <td class="mono">${escapeHtml(completedText)} / ${escapeHtml(failedText)}</td>
  <td class="mono">${escapeHtml(formatDurationMs(shard.durationMs))}</td>
  <td>${errorCell}</td>
</tr>`;
}

/**
 * Renders a self-contained, zero-external-asset HTML5 dark-mode engineering sweep report.
 */
export function renderPolyglotSweepReportHtml(state: PolyglotSweepState, summary?: ReducedSweepSummary): string {
  const shards = Array.isArray(state.shards) ? state.shards : [];
  const languages = Array.isArray(state.languages) ? state.languages : [];
  const parameters = Array.isArray(state.parameters) ? state.parameters : [];

  const totalShards = summary?.totalShards ?? state.shardPlan?.totalShards ?? shards.length;
  const completedShards = summary?.completedShards ?? shards.filter((shard) => shard.status === "completed").length;
  const totalSamples = summary?.totalSamples ?? state.sampleCount;
  const completedSamples =
    summary?.completedSamples ?? shards.reduce((acc, shard) => acc + (shard.completedSamples ?? 0), 0);

  const passRateText = summary ? `${(Math.min(1, Math.max(0, summary.passRate)) * 100).toFixed(1)}%` : "Pending";

  const statusTone = getStatusTone(state.status);
  const metricEntries = summary?.aggregatedMetrics ? Object.entries(summary.aggregatedMetrics) : [];

  const metricsSectionHtml =
    metricEntries.length > 0
      ? `<div class="metrics-grid">${metricEntries.map(([name, metric]) => renderMetricChartCard(name, metric)).join("\n")}</div>`
      : `<div class="empty-state">
  <strong>Aggregated metrics are not available yet.</strong>
  <p>Current sweep status is <code>${escapeHtml(state.status)}</code> (${escapeHtml(completedShards)} of ${escapeHtml(totalShards)} shards completed). Re-open this report once shard reduction completes.</p>
</div>`;

  const shardRowsHtml =
    shards.length > 0
      ? shards.map(renderShardRow).join("\n")
      : `<tr><td colspan="6" class="empty-cell">No shards have been scheduled for this sweep.</td></tr>`;

  const languageChipsHtml =
    languages.length > 0
      ? languages.map((lang) => `<span class="chip">${escapeHtml(lang)}</span>`).join("")
      : `<span class="muted">None specified</span>`;

  const parameterChipsHtml =
    parameters.length > 0
      ? parameters
          .map(
            (param) =>
              `<span class="chip mono">${escapeHtml(param.name)} [${escapeHtml(param.min)} .. ${escapeHtml(param.max)}]</span>`,
          )
          .join("")
      : `<span class="muted">No swept parameters</span>`;

  const exportPayload = {
    sweep: state,
    summary: summary ?? null,
    exportedAt: summary?.generatedAt ?? state.completedAt ?? state.createdAt,
  };
  const encodedExportJson = sanitizeJsonForDataUri(exportPayload);
  const downloadFilename = `${sanitizeDownloadFilename(state.sweepId)}-report.json`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'none';" />
  <title>${escapeHtml(state.title)} — Polyglot HPC Sweep Report</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #070b14;
      --surface: #0f172a;
      --surface-elevated: #162033;
      --border: #1e293b;
      --text: #e2e8f0;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --amber: #f59e0b;
      --emerald: #10b981;
      --rose: #f43f5e;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 28px 20px 48px;
      background: radial-gradient(circle at top right, #0f1c34 0%, var(--bg) 55%);
      color: var(--text);
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
    }
    .container {
      max-width: 1220px;
      margin: 0 auto;
    }
    .mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .muted {
      color: var(--muted);
    }
    .report-header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      padding: 22px 24px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      margin-bottom: 20px;
    }
    .eyebrow {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--accent);
      font-weight: 700;
      margin-bottom: 6px;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 24px;
      font-weight: 700;
      color: #f8fafc;
    }
    .meta-row {
      display: flex;
      flex-wrap: wrap;
      gap: 12px 18px;
      font-size: 13px;
      color: var(--muted);
    }
    .header-actions {
      display: flex;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
    }
    .export-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 9px 14px;
      border-radius: 8px;
      background: #0284c7;
      color: #f8fafc;
      font-size: 13px;
      font-weight: 600;
      text-decoration: none;
      border: 1px solid #38bdf8;
    }
    .export-btn:hover {
      background: #0369a1;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.02em;
      border: 1px solid transparent;
    }
    .badge-success { background: rgba(16, 185, 129, 0.14); color: #34d399; border-color: rgba(16, 185, 129, 0.35); }
    .badge-info { background: rgba(56, 189, 248, 0.14); color: #38bdf8; border-color: rgba(56, 189, 248, 0.35); }
    .badge-warn { background: rgba(245, 158, 11, 0.14); color: #fbbf24; border-color: rgba(245, 158, 11, 0.35); }
    .badge-danger { background: rgba(244, 63, 94, 0.14); color: #fb7185; border-color: rgba(244, 63, 94, 0.35); }
    .badge-neutral { background: rgba(148, 163, 184, 0.14); color: #cbd5e1; border-color: rgba(148, 163, 184, 0.3); }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 14px;
      margin-bottom: 20px;
    }
    .kpi-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px 18px;
    }
    .kpi-label {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
      margin-bottom: 6px;
    }
    .kpi-value {
      font-size: 22px;
      font-weight: 700;
      color: #f8fafc;
    }
    .kpi-sub {
      font-size: 12px;
      color: var(--muted);
      margin-top: 4px;
    }
    .context-panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px 18px;
      margin-bottom: 24px;
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      gap: 14px;
    }
    .chip-list {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 6px;
    }
    .chip {
      font-size: 12px;
      padding: 3px 9px;
      border-radius: 6px;
      background: var(--surface-elevated);
      border: 1px solid var(--border);
      color: #cbd5e1;
    }
    section {
      margin-bottom: 26px;
    }
    .section-heading {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 12px;
    }
    h2 {
      margin: 0;
      font-size: 17px;
      font-weight: 600;
      color: #f8fafc;
    }
    .metrics-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
      gap: 14px;
    }
    .metric-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
    }
    .metric-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      margin-bottom: 8px;
    }
    .metric-title {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
      color: #f8fafc;
      word-break: break-word;
    }
    .whisker-svg {
      width: 100%;
      height: auto;
      display: block;
      margin: 4px 0 8px;
    }
    .svg-label {
      fill: #94a3b8;
      font-size: 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .metric-stats {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 8px;
      margin: 0;
      padding-top: 10px;
      border-top: 1px solid var(--border);
    }
    .metric-stats dt {
      font-size: 11px;
      color: var(--muted);
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .metric-stats dd {
      margin: 2px 0 0;
      font-size: 13px;
      font-weight: 600;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      color: #f8fafc;
    }
    .dot {
      display: inline-block;
      width: 7px;
      height: 7px;
      border-radius: 50%;
    }
    .dot-mean { background: var(--accent); }
    .dot-p95 { background: var(--amber); }
    .empty-state {
      background: var(--surface);
      border: 1px dashed #334155;
      border-radius: 12px;
      padding: 22px;
      color: var(--muted);
    }
    .empty-state strong {
      color: #f8fafc;
      display: block;
      margin-bottom: 6px;
    }
    .table-wrap {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow-x: auto;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }
    th, td {
      padding: 11px 14px;
      text-align: left;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      background: var(--surface-elevated);
    }
    tr:last-child td {
      border-bottom: none;
    }
    .shard-error {
      color: #fda4af;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12px;
      word-break: break-word;
    }
    .empty-cell {
      text-align: center;
      color: var(--muted);
      padding: 20px;
    }
    footer {
      margin-top: 24px;
      font-size: 12px;
      color: var(--muted);
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
    }
  </style>
</head>
<body>
  <main class="container">
    <header class="report-header">
      <div>
        <div class="eyebrow">Polyglot HPC Sweep Dashboard</div>
        <h1>${escapeHtml(state.title)}</h1>
        <div class="meta-row">
          <span>Sweep ID: <strong class="mono">${escapeHtml(state.sweepId)}</strong></span>
          <span>Template: <strong class="mono">${escapeHtml(state.templateId)}</strong></span>
          <span>Domain: <strong>${escapeHtml(state.domain)}</strong> (Tier ${escapeHtml(state.tier)})</span>
        </div>
      </div>
      <div class="header-actions">
        <span class="badge badge-${statusTone}">${escapeHtml(state.status)}</span>
        <a class="export-btn" download="${escapeHtml(downloadFilename)}" href="data:application/json;charset=utf-8,${encodedExportJson}">Export JSON</a>
      </div>
    </header>

    <section class="kpi-grid" aria-label="Sweep summary metrics">
      <div class="kpi-card">
        <div class="kpi-label">Total Samples</div>
        <div class="kpi-value mono">${escapeHtml(totalSamples.toLocaleString("en-US"))}</div>
        <div class="kpi-sub">${escapeHtml(completedSamples.toLocaleString("en-US"))} completed</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Shards Completed</div>
        <div class="kpi-value mono">${escapeHtml(completedShards)} / ${escapeHtml(totalShards)}</div>
        <div class="kpi-sub">${escapeHtml(summary?.failedShards ?? shards.filter((s) => s.status === "failed").length)} failed</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Pass Rate</div>
        <div class="kpi-value mono">${escapeHtml(passRateText)}</div>
        <div class="kpi-sub">${summary ? `Reduced ${escapeHtml(summary.generatedAt)}` : "Awaiting reduction summary"}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Sampling &amp; Compute Profile</div>
        <div class="kpi-value">${escapeHtml(state.strategy)}</div>
        <div class="kpi-sub">Profile: <span class="mono">${escapeHtml(state.recommendedProfile)}</span> (concurrency ${escapeHtml(state.concurrency)})</div>
      </div>
    </section>

    <section class="context-panel" aria-label="Sweep configuration">
      <div>
        <div class="kpi-label">Target Languages</div>
        <div class="chip-list">${languageChipsHtml}</div>
      </div>
      <div>
        <div class="kpi-label">DoE Parameters</div>
        <div class="chip-list">${parameterChipsHtml}</div>
      </div>
    </section>

    <section aria-label="Aggregated metrics">
      <div class="section-heading">
        <h2>Aggregated Metric Distributions</h2>
        <span class="muted">Inline SVG whisker plots (min–max span, mean, p95)</span>
      </div>
      ${metricsSectionHtml}
    </section>

    <section aria-label="Shard execution status">
      <div class="section-heading">
        <h2>Shard Execution Status</h2>
        <span class="muted">${escapeHtml(shards.length)} shard entries</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Shard</th>
              <th>Sample Range</th>
              <th>Status</th>
              <th>Completed / Failed</th>
              <th>Duration</th>
              <th>Error</th>
            </tr>
          </thead>
          <tbody>
            ${shardRowsHtml}
          </tbody>
        </table>
      </div>
    </section>

    <footer>
      <span>Created: <span class="mono">${escapeHtml(state.createdAt)}</span></span>
      <span>${state.completedAt ? `Completed: <span class="mono">${escapeHtml(state.completedAt)}</span>` : "In-flight / self-contained offline snapshot"}</span>
    </footer>
  </main>
</body>
</html>
`;
}
