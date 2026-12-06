// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildWorkpieceGdtOverlay, type GdtCallout3D, type WorkpieceFeatureOverlayInput } from "@modelscript/cad";
import { buildManufacturingProcessDiagramSvg, type MfgDiagramEdge, type MfgDiagramNode } from "@modelscript/diagram";

/**
 * Input payload for rendering the Manufacturing Process Plan & 3D GD&T Studio panel.
 */
export interface MfgProcessPanelInput {
  readonly planId: string;
  readonly planName: string;
  readonly partName?: string | undefined;
  readonly nodes: readonly MfgDiagramNode[];
  readonly edges: readonly MfgDiagramEdge[];
  readonly features: readonly WorkpieceFeatureOverlayInput[];
  readonly residualStressMpa?: number | undefined;
  readonly theme?: "light" | "dark" | undefined;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatToleranceText(feat: WorkpieceFeatureOverlayInput): string {
  const plus = Math.abs(feat.tolerancePlusMm);
  const minus = Math.abs(feat.toleranceMinusMm);
  if (Math.abs(plus - minus) < 1e-9) {
    return `${feat.nominalMm.toFixed(3)} ± ${plus.toFixed(3)} mm`;
  }
  return `${feat.nominalMm.toFixed(3)} (+${plus.toFixed(3)} / -${minus.toFixed(3)}) mm`;
}

function formatActualValueText(feat: WorkpieceFeatureOverlayInput, callout: GdtCallout3D): string {
  if (feat.measuredValueMm !== undefined) {
    const dev = callout.measured !== undefined ? ` (Δ ${callout.measured.toFixed(3)} mm)` : "";
    return `${feat.measuredValueMm.toFixed(3)} mm [measured]${dev}`;
  }
  if (feat.predictedValueMm !== undefined) {
    const dev = callout.measured !== undefined ? ` (Δ ${callout.measured.toFixed(3)} mm)` : "";
    return `${feat.predictedValueMm.toFixed(3)} mm [predicted]${dev}`;
  }
  return "—";
}

function renderGdtRow(feat: WorkpieceFeatureOverlayInput, callout: GdtCallout3D): string {
  const status = callout.status ?? "PASS";
  const badgeClass = status.toLowerCase();
  const qifTag = feat.qifCharacteristicId ? ` <span class="qif-id">${escapeHtml(feat.qifCharacteristicId)}</span>` : "";

  return (
    `<tr>` +
    `<td class="gdt-sym" title="${escapeHtml(callout.characteristic)}">${escapeHtml(callout.symbol)}</td>` +
    `<td class="gdt-label">${escapeHtml(callout.label)}${qifTag}</td>` +
    `<td class="mono">${escapeHtml(formatToleranceText(feat))}</td>` +
    `<td class="mono">${escapeHtml(formatActualValueText(feat, callout))}</td>` +
    `<td><span class="status-badge status-${escapeHtml(badgeClass)}">${escapeHtml(status)}</span></td>` +
    `</tr>`
  );
}

/**
 * Renders a self-contained HTML Studio panel embedding the interactive Process Plan SVG diagram,
 * summary telemetry metrics (plan name, residual stress), and QIF 3D GD&T callout table.
 */
export function renderMfgProcessPlanPanelHtml(input: MfgProcessPanelInput): string {
  const theme = input.theme === "light" ? "light" : "dark";
  const diagramSvg = buildManufacturingProcessDiagramSvg({
    planId: input.planId,
    planName: input.planName,
    nodes: input.nodes,
    edges: input.edges,
    theme,
  });

  const gdtOverlay = buildWorkpieceGdtOverlay(input.features, {
    partName: input.partName ?? input.planName,
    residualStressMpa: input.residualStressMpa,
  });

  let passCount = 0;
  let marginalCount = 0;
  let failCount = 0;
  const rowsHtml: string[] = [];

  for (let i = 0; i < input.features.length; i += 1) {
    const feat = input.features[i];
    const callout = gdtOverlay.callouts[i];
    if (!feat || !callout) continue;
    const status = callout.status ?? "PASS";
    if (status === "PASS") passCount += 1;
    else if (status === "MARGINAL") marginalCount += 1;
    else failCount += 1;
    rowsHtml.push(renderGdtRow(feat, callout));
  }

  const isLight = theme === "light";
  const bg = isLight ? "#ffffff" : "#0f172a";
  const surface = isLight ? "#f8fafc" : "#1e293b";
  const border = isLight ? "#cbd5e1" : "#334155";
  const fg = isLight ? "#0f172a" : "#f8fafc";
  const muted = isLight ? "#475569" : "#94a3b8";

  const residualCard =
    input.residualStressMpa !== undefined
      ? `<div class="metric-card">` +
        `<div class="metric-label">Peak Residual Stress</div>` +
        `<div class="metric-value">${escapeHtml(input.residualStressMpa.toFixed(1))} MPa</div>` +
        `</div>`
      : "";

  const emptyRow = `<tr><td colspan="5" class="empty-cell">No QIF 3D GD&amp;T features attached to workpiece.</td></tr>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(input.planName)} — Manufacturing Process Plan</title>
  <style>
    :root {
      color-scheme: ${theme};
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px 24px;
      background: ${bg};
      color: ${fg};
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 13px;
      line-height: 1.45;
    }
    .panel-header {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-start;
      justify-content: space-between;
      gap: 14px;
      margin-bottom: 18px;
    }
    .plan-title {
      font-size: 18px;
      font-weight: 700;
      margin: 0 0 4px;
    }
    .plan-sub {
      color: ${muted};
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 11.5px;
    }
    .metrics-row {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin-bottom: 18px;
    }
    .metric-card {
      background: ${surface};
      border: 1px solid ${border};
      border-radius: 8px;
      padding: 10px 14px;
      min-width: 140px;
    }
    .metric-label {
      font-size: 10.5px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: ${muted};
      margin-bottom: 3px;
    }
    .metric-value {
      font-size: 15px;
      font-weight: 700;
    }
    .section-card {
      background: ${surface};
      border: 1px solid ${border};
      border-radius: 10px;
      padding: 14px 16px;
      margin-bottom: 18px;
    }
    .section-title {
      font-size: 13px;
      font-weight: 600;
      margin: 0 0 12px;
    }
    .diagram-scroll {
      overflow-x: auto;
      border-radius: 6px;
    }
    .diagram-scroll svg {
      display: block;
      max-width: 100%;
      height: auto;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
    }
    th, td {
      text-align: left;
      padding: 9px 10px;
      border-bottom: 1px solid ${border};
    }
    th {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: ${muted};
      font-weight: 600;
    }
    tbody tr:last-child td { border-bottom: none; }
    .gdt-sym {
      font-size: 16px;
      font-weight: 700;
      text-align: center;
      width: 44px;
    }
    .gdt-label { font-weight: 600; }
    .qif-id {
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 10.5px;
      color: ${muted};
      border: 1px solid ${border};
      border-radius: 4px;
      padding: 1px 5px;
      margin-left: 6px;
      font-weight: 500;
    }
    .mono {
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 12px;
    }
    .status-badge {
      display: inline-block;
      font-size: 10.5px;
      font-weight: 700;
      padding: 2px 8px;
      border-radius: 999px;
      letter-spacing: 0.03em;
    }
    .status-pass {
      background: rgba(22, 163, 74, 0.16);
      color: ${isLight ? "#15803d" : "#4ade80"};
      border: 1px solid rgba(22, 163, 74, 0.45);
    }
    .status-marginal {
      background: rgba(217, 119, 6, 0.16);
      color: ${isLight ? "#b45309" : "#fbbf24"};
      border: 1px solid rgba(217, 119, 6, 0.45);
    }
    .status-fail {
      background: rgba(220, 38, 38, 0.16);
      color: ${isLight ? "#b91c1c" : "#f87171"};
      border: 1px solid rgba(220, 38, 38, 0.45);
    }
    .empty-cell {
      text-align: center;
      color: ${muted};
      padding: 18px;
    }
  </style>
</head>
<body>
  <header class="panel-header">
    <div>
      <h1 class="plan-title">${escapeHtml(input.planName)}</h1>
      <div class="plan-sub">Plan ID: ${escapeHtml(input.planId)}${input.partName ? ` · Part: ${escapeHtml(input.partName)}` : ""}</div>
    </div>
  </header>

  <section class="metrics-row" aria-label="Process Plan Summary">
    <div class="metric-card">
      <div class="metric-label">Operations</div>
      <div class="metric-value">${input.nodes.length}</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">GD&amp;T Characteristics</div>
      <div class="metric-value">${input.features.length} (${passCount} PASS · ${marginalCount} MARGINAL · ${failCount} FAIL)</div>
    </div>
    ${residualCard}
  </section>

  <section class="section-card">
    <h2 class="section-title">Process Plan Flow</h2>
    <div class="diagram-scroll">${diagramSvg}</div>
  </section>

  <section class="section-card">
    <h2 class="section-title">QIF 3D GD&amp;T Callouts</h2>
    <table>
      <thead>
        <tr>
          <th>Sym</th>
          <th>Feature</th>
          <th>Nominal ± Tolerance</th>
          <th>Measured / Predicted</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml.length > 0 ? rowsHtml.join("\n        ") : emptyRow}
      </tbody>
    </table>
  </section>
</body>
</html>`;
}
