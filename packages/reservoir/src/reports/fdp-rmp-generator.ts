// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  ArtificialLiftDesign,
  EorStrategyResult,
  FdpDocument,
  InfillPlacementResult,
  NetworkBottleneckReport,
  ProbabilisticEconomicsReport,
  RmpActivityItem,
  RmpPlan,
  SpePrmsReservesReport,
  SurveillanceReport,
  TornadoSensitivityEntry,
  UpscaledDualPorosityGrid,
} from "../types.js";

function fmtNum(value: number, decimals = 0): string {
  return value.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function fmtUsd(value: number): string {
  const prefix = value < 0 ? "-" : "";
  return `${prefix}$${fmtNum(Math.abs(value), 0)}`;
}

function fmtPct(fraction: number): string {
  return `${(fraction * 100).toFixed(2)}%`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildHtmlTable(headers: string[], rows: string[][]): string {
  const headHtml = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
  const bodyHtml = rows
    .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`)
    .join("\n");
  return `<table><thead><tr>${headHtml}</tr></thead><tbody>\n${bodyHtml}\n</tbody></table>`;
}

/**
 * Generates an executive Field Development Plan (FDP) in both Markdown and styled HTML,
 * synthesizing DFN characterization, infill placement, artificial lift, surface network
 * coupling, EOR screening, P10/P50/P90 economics, SPE-PRMS reserves, and CapEx justification.
 */
export function generateFdpReport(input: {
  fieldTitle: string;
  upscaledGrid?: UpscaledDualPorosityGrid | undefined;
  infillOptions?: InfillPlacementResult[] | undefined;
  liftDesigns?: ArtificialLiftDesign[] | undefined;
  bottlenecks?: NetworkBottleneckReport | undefined;
  eorOptions?: EorStrategyResult[] | undefined;
  reserves: SpePrmsReservesReport;
  economics: ProbabilisticEconomicsReport;
}): FdpDocument {
  const generatedAt = new Date().toISOString();
  const title = `${input.fieldTitle} — Field Development Plan (FDP)`;
  const recommendedCapexUsd = input.economics.p50.capexUsd;
  const expectedTwoPNpvUsd = input.reserves.twoPNpvUsd;

  const p50 = input.economics.p50;
  const p90 = input.economics.p90;
  const p10 = input.economics.p10;

  const md: string[] = [];
  const htmlSections: string[] = [];

  // 1. Executive Summary
  md.push(
    `# ${title}`,
    "",
    `- **Generated At:** ${generatedAt}`,
    `- **Reserves Standard:** ${input.reserves.standard}`,
    `- **Recommended CapEx:** ${fmtUsd(recommendedCapexUsd)}`,
    `- **Expected 2P NPV:** ${fmtUsd(expectedTwoPNpvUsd)} (IRR: ${fmtPct(p50.irr)}, Breakeven: ${fmtUsd(p50.breakevenOilPriceUsd)}/bbl)`,
    `- **Certified Reserves (1P / 2P / 3P):** ${fmtNum(input.reserves.proved1PBbl)} / ${fmtNum(input.reserves.provedPlusProbable2PBbl)} / ${fmtNum(input.reserves.provedProbablePossible3PBbl)} bbl`,
    "",
  );
  htmlSections.push(`
    <section class="card">
      <h2>1. Executive Summary</h2>
      <div class="kpi-grid">
        <div class="kpi"><span class="label">2P Reserves</span><span class="value">${escapeHtml(fmtNum(input.reserves.provedPlusProbable2PBbl))} bbl</span></div>
        <div class="kpi"><span class="label">Expected 2P NPV</span><span class="value">${escapeHtml(fmtUsd(expectedTwoPNpvUsd))}</span></div>
        <div class="kpi"><span class="label">P50 IRR</span><span class="value">${escapeHtml(fmtPct(p50.irr))}</span></div>
        <div class="kpi"><span class="label">Recommended CapEx</span><span class="value">${escapeHtml(fmtUsd(recommendedCapexUsd))}</span></div>
        <div class="kpi"><span class="label">P50 Breakeven</span><span class="value">${escapeHtml(fmtUsd(p50.breakevenOilPriceUsd))}/bbl</span></div>
        <div class="kpi"><span class="label">Standard</span><span class="value">${escapeHtml(input.reserves.standard)}</span></div>
      </div>
    </section>
  `);

  // 2. Subsurface & DFN Characterization
  md.push("## Subsurface & DFN Characterization", "");
  if (input.upscaledGrid) {
    const g = input.upscaledGrid;
    md.push(
      `- **Dual-Porosity Grid:** ${g.nx} x ${g.ny} x ${g.nz} (${g.cells.length} active cells)`,
      `- **Shape Factor Formulation:** ${g.formulation} (Avg $\\sigma$: ${g.avgSigma.toFixed(4)})`,
      `- **Avg Fracture Porosity:** ${fmtPct(g.avgFracturePoro)}`,
      `- **Avg Directional Fracture Permeability (Kx / Ky / Kz):** ${g.avgPermFxMd.toFixed(2)} / ${g.avgPermFyMd.toFixed(2)} / ${g.avgPermFzMd.toFixed(2)} mD`,
      `- **Dominant Fracture Strike Azimuth:** ${g.dominantStrikeDeg.toFixed(1)} deg`,
      "",
    );
    htmlSections.push(`
      <section class="card">
        <h2>2. Subsurface &amp; DFN Characterization</h2>
        ${buildHtmlTable(
          ["Metric", "Value"],
          [
            ["Dual-Porosity Grid", `${g.nx} x ${g.ny} x ${g.nz} (${g.cells.length} cells)`],
            ["Shape Factor Formulation", `${g.formulation} (avg sigma: ${g.avgSigma.toFixed(4)})`],
            ["Avg Fracture Porosity", fmtPct(g.avgFracturePoro)],
            [
              "Avg Fracture Permeability (Kx / Ky / Kz)",
              `${g.avgPermFxMd.toFixed(2)} / ${g.avgPermFyMd.toFixed(2)} / ${g.avgPermFzMd.toFixed(2)} mD`,
            ],
            ["Dominant Strike Azimuth", `${g.dominantStrikeDeg.toFixed(1)} deg`],
          ],
        )}
      </section>
    `);
  } else {
    md.push(
      "- **Characterization Basis:** Calibrated base reservoir simulation model (no explicit DFN upscaled grid supplied).",
      "",
    );
    htmlSections.push(`
      <section class="card">
        <h2>2. Subsurface &amp; DFN Characterization</h2>
        <p>Calibrated base reservoir simulation model (no explicit DFN upscaled grid supplied).</p>
      </section>
    `);
  }

  // 3. Well Placement
  md.push("## Well Placement & Infill Strategy", "");
  if (input.infillOptions && input.infillOptions.length > 0) {
    const sortedInfill = [...input.infillOptions].sort((a, b) => a.rank - b.rank);
    md.push(
      "| Rank | Well | Type | Azimuth (deg) | Frac Angle (deg) | Completed Cells | Incremental Oil (bbl) | NPV (USD) |",
      "| ---: | :--- | :--- | ---: | ---: | ---: | ---: | ---: |",
    );
    const rows: string[][] = [];
    for (const w of sortedInfill) {
      md.push(
        `| ${w.rank} | ${w.wellName} | ${w.kind} | ${w.azimuthDeg.toFixed(1)} | ${w.fractureIntersectionAngleDeg.toFixed(1)} | ${w.completedCells} | ${fmtNum(w.incrementalOilBbl)} | ${fmtUsd(w.npvUsd)} |`,
      );
      rows.push([
        String(w.rank),
        w.wellName,
        w.kind,
        w.azimuthDeg.toFixed(1),
        w.fractureIntersectionAngleDeg.toFixed(1),
        String(w.completedCells),
        fmtNum(w.incrementalOilBbl),
        fmtUsd(w.npvUsd),
      ]);
    }
    md.push("");
    htmlSections.push(`
      <section class="card">
        <h2>3. Well Placement &amp; Infill Strategy</h2>
        ${buildHtmlTable(
          ["Rank", "Well", "Type", "Azimuth (deg)", "Frac Angle (deg)", "Cells", "Incremental Oil (bbl)", "NPV (USD)"],
          rows,
        )}
      </section>
    `);
  } else {
    md.push(
      "- **Drilling Scope:** Base producer/injector pattern maintained; no additional infill targets ranked.",
      "",
    );
    htmlSections.push(`
      <section class="card">
        <h2>3. Well Placement &amp; Infill Strategy</h2>
        <p>Base producer/injector pattern maintained; no additional infill targets ranked.</p>
      </section>
    `);
  }

  // 4. Artificial Lift & Surface Coupling
  md.push("## Artificial Lift & Surface Coupling", "");
  const liftRows: string[][] = [];
  if (input.liftDesigns && input.liftDesigns.length > 0) {
    md.push(
      "| Well | Recommended Lift | Natural Flow | Onset Year | Sizing Summary |",
      "| :--- | :--- | :--- | ---: | :--- |",
    );
    for (const l of input.liftDesigns) {
      const sizing = l.espDesign
        ? `ESP ${l.espDesign.stages} stages, ${l.espDesign.shaftKw.toFixed(1)} kW, TDH ${fmtNum(l.espDesign.totalDynamicHeadFt)} ft`
        : l.gasLiftDesign
          ? `Gas-Lift ${l.gasLiftDesign.injectionGasMscfd.toFixed(0)} Mscfd @ ${fmtNum(l.gasLiftDesign.valveDepthFt)} ft`
          : "Natural flowing wellhead pressure";
      const onset = l.liftOnsetYear !== null ? `Year ${l.liftOnsetYear}` : "N/A";
      md.push(
        `| ${l.wellName} | ${l.recommendedMethod} | ${l.naturalFlowPossible ? "Yes" : "No"} | ${onset} | ${sizing} |`,
      );
      liftRows.push([l.wellName, l.recommendedMethod, l.naturalFlowPossible ? "Yes" : "No", onset, sizing]);
    }
    md.push("");
  } else {
    md.push("- **Artificial Lift:** No artificial lift designs specified.", "");
  }

  let bottleneckHtml = "<p>No surface gathering bottleneck analysis supplied.</p>";
  if (input.bottlenecks) {
    const b = input.bottlenecks;
    md.push(
      `- **Surface Network Convergence:** ${b.converged ? "Converged" : "Unconverged"} (Max Nodal Residual: ${b.maxNodalResidual.toFixed(4)})`,
      `- **Total Network Oil Rate:** ${fmtNum(b.totalOilRateBpd, 1)} bpd`,
      `- **Debottlenecking Uplift Potential:** ${fmtNum(b.upliftPotentialBpd, 1)} bpd`,
      "",
    );
    const bRows: string[][] = b.bottleneckConnections.map((c) => [
      c.name,
      `${c.fromNode} -> ${c.toNode}`,
      c.pressureDropPsi.toFixed(1),
      fmtNum(c.flowRateBpd, 1),
      fmtPct(c.utilizationRatio),
    ]);
    if (b.bottleneckConnections.length > 0) {
      md.push(
        "| Segment | Route | dP (psi) | Flow Rate (bpd) | Utilization |",
        "| :--- | :--- | ---: | ---: | ---: |",
        ...bRows.map((r) => `| ${r.join(" | ")} |`),
        "",
      );
    }
    bottleneckHtml = `
      <p><strong>Network Convergence:</strong> ${b.converged ? "Converged" : "Unconverged"} |
      <strong>Total Oil Rate:</strong> ${escapeHtml(fmtNum(b.totalOilRateBpd, 1))} bpd |
      <strong>Uplift Potential:</strong> ${escapeHtml(fmtNum(b.upliftPotentialBpd, 1))} bpd</p>
      ${
        bRows.length > 0
          ? buildHtmlTable(["Segment", "Route", "dP (psi)", "Flow Rate (bpd)", "Utilization"], bRows)
          : ""
      }
    `;
  }

  htmlSections.push(`
    <section class="card">
      <h2>4. Artificial Lift &amp; Surface Coupling</h2>
      ${
        liftRows.length > 0
          ? buildHtmlTable(["Well", "Recommended Lift", "Natural Flow", "Onset Year", "Sizing Summary"], liftRows)
          : "<p>No artificial lift designs specified.</p>"
      }
      ${bottleneckHtml}
    </section>
  `);

  // 5. EOR Screening
  md.push("## EOR Screening", "");
  if (input.eorOptions && input.eorOptions.length > 0) {
    const sortedEor = [...input.eorOptions].sort((a, b) => a.rank - b.rank);
    md.push(
      "| Rank | Strategy | Cumulative Oil (bbl) | RF | Sweep Eff. | Frac Bypass | CapEx (USD) | NPV (USD) |",
      "| ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    const eorRows: string[][] = [];
    for (const e of sortedEor) {
      const label = e.wagRatio !== undefined ? `${e.strategy} (WAG ${e.wagRatio.toFixed(2)})` : e.strategy;
      md.push(
        `| ${e.rank} | ${label} | ${fmtNum(e.cumulativeOilBbl)} | ${fmtPct(e.recoveryFactor)} | ${fmtPct(e.sweepEfficiency)} | ${fmtPct(e.fractureBypassRatio)} | ${fmtUsd(e.capexUsd)} | ${fmtUsd(e.npvUsd)} |`,
      );
      eorRows.push([
        String(e.rank),
        label,
        fmtNum(e.cumulativeOilBbl),
        fmtPct(e.recoveryFactor),
        fmtPct(e.sweepEfficiency),
        fmtPct(e.fractureBypassRatio),
        fmtUsd(e.capexUsd),
        fmtUsd(e.npvUsd),
      ]);
    }
    md.push("");
    htmlSections.push(`
      <section class="card">
        <h2>5. EOR Screening</h2>
        ${buildHtmlTable(
          ["Rank", "Strategy", "Cumulative Oil (bbl)", "RF", "Sweep Eff.", "Frac Bypass", "CapEx (USD)", "NPV (USD)"],
          eorRows,
        )}
      </section>
    `);
  } else {
    md.push(
      "- **EOR Screening:** Primary/secondary depletion evaluated; no tertiary EOR screening alternatives supplied.",
      "",
    );
    htmlSections.push(`
      <section class="card">
        <h2>5. EOR Screening</h2>
        <p>Primary/secondary depletion evaluated; no tertiary EOR screening alternatives supplied.</p>
      </section>
    `);
  }

  // 6. P10/P50/P90 Economics
  const econRows = [
    [
      "P90 (Low / 1P)",
      fmtNum(p90.recoverableOilBbl),
      fmtUsd(p90.totalRevenueUsd),
      fmtUsd(p90.totalOpexUsd),
      fmtUsd(p90.capexUsd),
      fmtUsd(p90.npvUsd),
      fmtPct(p90.irr),
      `${fmtUsd(p90.breakevenOilPriceUsd)}/bbl`,
      `Day ${fmtNum(p90.economicLimitDay)}`,
    ],
    [
      "P50 (Best / 2P)",
      fmtNum(p50.recoverableOilBbl),
      fmtUsd(p50.totalRevenueUsd),
      fmtUsd(p50.totalOpexUsd),
      fmtUsd(p50.capexUsd),
      fmtUsd(p50.npvUsd),
      fmtPct(p50.irr),
      `${fmtUsd(p50.breakevenOilPriceUsd)}/bbl`,
      `Day ${fmtNum(p50.economicLimitDay)}`,
    ],
    [
      "P10 (High / 3P)",
      fmtNum(p10.recoverableOilBbl),
      fmtUsd(p10.totalRevenueUsd),
      fmtUsd(p10.totalOpexUsd),
      fmtUsd(p10.capexUsd),
      fmtUsd(p10.npvUsd),
      fmtPct(p10.irr),
      `${fmtUsd(p10.breakevenOilPriceUsd)}/bbl`,
      `Day ${fmtNum(p10.economicLimitDay)}`,
    ],
  ];

  md.push(
    "## P10/P50/P90 Economics",
    "",
    "| Case | Recoverable Oil (bbl) | Gross Revenue (USD) | Total OpEx (USD) | CapEx (USD) | NPV (USD) | IRR | Breakeven | Economic Limit |",
    "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...econRows.map((r) => `| ${r.join(" | ")} |`),
    "",
  );
  htmlSections.push(`
    <section class="card">
      <h2>6. P10 / P50 / P90 Economics</h2>
      ${buildHtmlTable(
        [
          "Case",
          "Recoverable Oil (bbl)",
          "Gross Revenue",
          "Total OpEx",
          "CapEx",
          "NPV (USD)",
          "IRR",
          "Breakeven",
          "Economic Limit",
        ],
        econRows,
      )}
    </section>
  `);

  // 7. SPE-PRMS 1P/2P/3P Reserves
  const resRows = [
    [
      "1P (Proved)",
      fmtNum(input.reserves.proved1PBbl),
      fmtNum(input.reserves.proved1PBbl),
      fmtUsd(input.reserves.provedNpvUsd),
    ],
    [
      "2P (Proved + Probable)",
      fmtNum(input.reserves.provedPlusProbable2PBbl),
      fmtNum(input.reserves.probable2PIncrementalBbl),
      fmtUsd(input.reserves.twoPNpvUsd),
    ],
    [
      "3P (Proved + Probable + Possible)",
      fmtNum(input.reserves.provedProbablePossible3PBbl),
      fmtNum(input.reserves.possible3PIncrementalBbl),
      fmtUsd(input.reserves.threePNpvUsd),
    ],
  ];
  md.push(
    `## ${input.reserves.standard} 1P/2P/3P Reserves`,
    "",
    `- **STOIIP:** ${fmtNum(input.reserves.stoiipBbl)} bbl`,
    `- **SHA-256 Provenance Hash:** \`${input.reserves.provenance.modelHashSha256}\``,
    "",
    "| Category | Total Reserves (bbl) | Incremental (bbl) | NPV (USD) |",
    "| :--- | ---: | ---: | ---: |",
    ...resRows.map((r) => `| ${r.join(" | ")} |`),
    "",
  );
  htmlSections.push(`
    <section class="card">
      <h2>7. ${escapeHtml(input.reserves.standard)} 1P / 2P / 3P Reserves</h2>
      <p><strong>STOIIP:</strong> ${escapeHtml(fmtNum(input.reserves.stoiipBbl))} bbl |
      <strong>Model SHA-256:</strong> <code>${escapeHtml(input.reserves.provenance.modelHashSha256)}</code></p>
      ${buildHtmlTable(["Category", "Total Reserves (bbl)", "Incremental (bbl)", "NPV (USD)"], resRows)}
    </section>
  `);

  // 8. CapEx Justification
  const capitalEfficiency = recommendedCapexUsd > 0 ? expectedTwoPNpvUsd / recommendedCapexUsd : 0;
  const sanctionRecommendation =
    expectedTwoPNpvUsd > 0 && p90.npvUsd >= 0
      ? "SANCTION RECOMMENDED (Robust across P90–P10 envelope)"
      : expectedTwoPNpvUsd > 0
        ? "CONDITIONAL SANCTION (Positive P50 NPV; mitigate P90 downside before FID)"
        : "DEFER / RE-OPTIMIZE (Negative expected 2P NPV under current assumptions)";

  md.push(
    "## CapEx Justification",
    "",
    `- **Total Sanction CapEx:** ${fmtUsd(recommendedCapexUsd)}`,
    `- **Capital Efficiency (2P NPV / CapEx):** ${capitalEfficiency.toFixed(2)}x`,
    `- **Downside Resilience (1P/P90 NPV):** ${fmtUsd(p90.npvUsd)}`,
    `- **Development Recommendation:** ${sanctionRecommendation}`,
    "",
  );
  htmlSections.push(`
    <section class="card">
      <h2>8. CapEx Justification</h2>
      <ul>
        <li><strong>Total Sanction CapEx:</strong> ${escapeHtml(fmtUsd(recommendedCapexUsd))}</li>
        <li><strong>Capital Efficiency (2P NPV / CapEx):</strong> ${capitalEfficiency.toFixed(2)}x</li>
        <li><strong>Downside Resilience (1P/P90 NPV):</strong> ${escapeHtml(fmtUsd(p90.npvUsd))}</li>
        <li><strong>Development Recommendation:</strong> ${escapeHtml(sanctionRecommendation)}</li>
      </ul>
    </section>
  `);

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      --bg: #0f172a;
      --surface: #1e293b;
      --border: #334155;
      --text: #e2e8f0;
      --muted: #94a3b8;
      --accent: #38bdf8;
    }
    body {
      margin: 0;
      padding: 2rem;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    header { max-width: 1100px; margin: 0 auto 1.5rem; }
    header h1 { margin: 0 0 0.25rem; color: var(--accent); font-size: 1.75rem; }
    header .meta { color: var(--muted); font-size: 0.9rem; }
    main { max-width: 1100px; margin: 0 auto; display: grid; gap: 1.25rem; }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1.25rem 1.5rem;
    }
    .card h2 { margin-top: 0; color: var(--accent); font-size: 1.15rem; }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
      gap: 0.75rem;
    }
    .kpi {
      background: rgba(15, 23, 42, 0.6);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.75rem;
      display: flex;
      flex-direction: column;
    }
    .kpi .label { font-size: 0.78rem; color: var(--muted); text-transform: uppercase; }
    .kpi .value { font-size: 1.05rem; font-weight: 600; margin-top: 0.25rem; }
    table { width: 100%; border-collapse: collapse; margin-top: 0.75rem; font-size: 0.9rem; }
    th, td { border-bottom: 1px solid var(--border); padding: 0.5rem 0.6rem; text-align: left; }
    th { color: var(--accent); font-weight: 600; }
    code { background: rgba(15, 23, 42, 0.8); padding: 0.15rem 0.35rem; border-radius: 4px; font-size: 0.82rem; }
  </style>
</head>
<body>
  <header>
    <h1>${escapeHtml(title)}</h1>
    <div class="meta">Generated: ${escapeHtml(generatedAt)} | Standard: ${escapeHtml(input.reserves.standard)}</div>
  </header>
  <main>
    ${htmlSections.join("\n")}
  </main>
</body>
</html>`;

  return {
    title,
    generatedAt,
    markdown: md.join("\n"),
    html,
    recommendedCapexUsd,
    expectedTwoPNpvUsd,
  };
}

interface CandidateVoiSpec {
  activity: RmpActivityItem["activity"];
  driverParameter: string;
  priorityScore: number;
  targetWells: string[];
  baseCostUsd: number;
  perWellCostUsd: number;
  rationale: string;
}

function mapSensitivityToActivities(
  entry: TornadoSensitivityEntry,
  normalizedSwing: number,
  defaultWells: string[],
): CandidateVoiSpec[] {
  const paramLower = entry.parameter.toLowerCase();
  const baseScore = 50 * normalizedSwing + 30 * Math.min(1, Math.abs(entry.rankCorrelation)) + 10;

  if (
    paramLower.includes("perm") ||
    paramLower.includes("sigma") ||
    paramLower.includes("frac") ||
    paramLower.includes("kh") ||
    paramLower.includes("wellindex") ||
    paramLower.includes("skin")
  ) {
    return [
      {
        activity: "PTA-Buildup",
        driverParameter: entry.parameter,
        priorityScore: baseScore,
        targetWells: defaultWells,
        baseCostUsd: 85_000,
        perWellCostUsd: 15_000,
        rationale: `High oil swing (${fmtNum(entry.swingOil)} bbl) driven by ${entry.parameter}; pressure buildup quantifies effective permeability, matrix-fracture sigma, and skin.`,
      },
    ];
  }

  if (
    paramLower.includes("poro") ||
    paramLower.includes("swir") ||
    paramLower.includes("sor") ||
    paramLower.includes("scal") ||
    paramLower.includes("water") ||
    paramLower.includes("aquifer") ||
    paramLower.includes("sweep")
  ) {
    return [
      {
        activity: "PLT",
        driverParameter: entry.parameter,
        priorityScore: baseScore,
        targetWells: defaultWells,
        baseCostUsd: 65_000,
        perWellCostUsd: 10_000,
        rationale: `Sensitivity to ${entry.parameter} (swing ${fmtNum(entry.swingOil)} bbl); production logging resolves zonal inflow and water-entry intervals.`,
      },
      {
        activity: "Tracers",
        driverParameter: entry.parameter,
        priorityScore: baseScore * 0.92,
        targetWells: defaultWells,
        baseCostUsd: 110_000,
        perWellCostUsd: 12_000,
        rationale: `Quantifies inter-well sweep efficiency and fracture channeling uncertainty associated with ${entry.parameter}.`,
      },
    ];
  }

  if (
    paramLower.includes("eos") ||
    paramLower.includes("pvt") ||
    paramLower.includes("gor") ||
    paramLower.includes("bubble") ||
    paramLower.includes("gas") ||
    paramLower.includes("visc")
  ) {
    return [
      {
        activity: "PVT-Sampling",
        driverParameter: entry.parameter,
        priorityScore: baseScore,
        targetWells: defaultWells,
        baseCostUsd: 95_000,
        perWellCostUsd: 10_000,
        rationale: `Fluid/EOS uncertainty on ${entry.parameter} (swing ${fmtNum(entry.swingOil)} bbl); bottomhole PVT sampling reduces Bo, GOR, and phase-behavior variance.`,
      },
    ];
  }

  return [
    {
      activity: "BHP-Gauge-Survey",
      driverParameter: entry.parameter,
      priorityScore: baseScore,
      targetWells: defaultWells,
      baseCostUsd: 40_000,
      perWellCostUsd: 8_000,
      rationale: `Reservoir energy and depletion calibration for ${entry.parameter} (swing ${fmtNum(entry.swingOil)} bbl) via static/flowing BHP survey.`,
    },
  ];
}

/**
 * Generates an annual Value-of-Information (VoI) Reservoir Management Plan (RMP)
 * prioritizing Q1–Q4 data acquisition activities from UQ tornado sensitivities
 * and surveillance alerts.
 */
export function generateAnnualRmp(input: {
  year: number;
  fieldTitle: string;
  sensitivities: TornadoSensitivityEntry[];
  surveillance?: SurveillanceReport | undefined;
  targetWells?: string[] | undefined;
}): RmpPlan {
  const defaultWells = input.targetWells && input.targetWells.length > 0 ? [...input.targetWells] : ["PROD-1"];

  const maxSwing = input.sensitivities.reduce((max, s) => Math.max(max, Math.abs(s.swingOil)), 1);

  const byActivity = new Map<RmpActivityItem["activity"], CandidateVoiSpec>();

  const upsertCandidate = (cand: CandidateVoiSpec): void => {
    const existing = byActivity.get(cand.activity);
    if (!existing) {
      byActivity.set(cand.activity, {
        ...cand,
        targetWells: [...new Set(cand.targetWells)],
      });
      return;
    }
    const mergedWells = [...new Set([...existing.targetWells, ...cand.targetWells])];
    if (cand.priorityScore > existing.priorityScore) {
      byActivity.set(cand.activity, {
        ...cand,
        targetWells: mergedWells,
        rationale: `${cand.rationale} (Also addresses ${existing.driverParameter})`,
      });
    } else {
      existing.targetWells = mergedWells;
      existing.priorityScore = Math.min(100, existing.priorityScore + cand.priorityScore * 0.1);
      if (!existing.rationale.includes(cand.driverParameter)) {
        existing.rationale = `${existing.rationale} (Also addresses ${cand.driverParameter})`;
      }
    }
  };

  for (const sens of input.sensitivities) {
    const normSwing = Math.abs(sens.swingOil) / maxSwing;
    const mapped = mapSensitivityToActivities(sens, normSwing, defaultWells);
    for (const c of mapped) {
      upsertCandidate(c);
    }
  }

  // Augment and boost priorities from surveillance alerts & diagnostics
  if (input.surveillance) {
    const sevBoost = (sev: "info" | "warning" | "critical"): number =>
      sev === "critical" ? 30 : sev === "warning" ? 18 : 8;

    for (const alert of input.surveillance.alerts) {
      const boost = sevBoost(alert.severity);
      if (alert.kind === "fracture-water-breakthrough") {
        upsertCandidate({
          activity: "PLT",
          driverParameter: "water-breakthrough",
          priorityScore: 65 + boost,
          targetWells: [alert.wellName],
          baseCostUsd: 65_000,
          perWellCostUsd: 10_000,
          rationale: `Surveillance ${alert.severity} alert (${alert.kind}) at ${alert.wellName}: ${alert.message}`,
        });
        upsertCandidate({
          activity: "Tracers",
          driverParameter: "fracture-channeling",
          priorityScore: 60 + boost,
          targetWells: [alert.wellName],
          baseCostUsd: 110_000,
          perWellCostUsd: 12_000,
          rationale: `Trace water breakthrough pathways connected to ${alert.wellName} (${alert.message}).`,
        });
      } else if (alert.kind === "gas-cusping") {
        upsertCandidate({
          activity: "PVT-Sampling",
          driverParameter: "gas-cusping",
          priorityScore: 60 + boost,
          targetWells: [alert.wellName],
          baseCostUsd: 95_000,
          perWellCostUsd: 10_000,
          rationale: `Gas-cusping surveillance alert at ${alert.wellName}: verify free-gas/GOR phase behavior.`,
        });
      } else if (alert.kind === "hall-plugging") {
        upsertCandidate({
          activity: "PTA-Buildup",
          driverParameter: "injectivity-plugging",
          priorityScore: 62 + boost,
          targetWells: [alert.wellName],
          baseCostUsd: 85_000,
          perWellCostUsd: 15_000,
          rationale: `Hall injectivity plugging trend at ${alert.wellName}: falloff/buildup to quantify wellbore skin damage.`,
        });
      } else if (alert.kind === "pressure-divergence") {
        upsertCandidate({
          activity: "BHP-Gauge-Survey",
          driverParameter: "pressure-divergence",
          priorityScore: 58 + boost,
          targetWells: [alert.wellName],
          baseCostUsd: 40_000,
          perWellCostUsd: 8_000,
          rationale: `Pressure divergence alert at ${alert.wellName}: acquire downhole BHP gauge calibration survey.`,
        });
      }
    }

    for (const chan of input.surveillance.chanDiagnostics) {
      if (chan.flowRegime === "fracture-channeling") {
        upsertCandidate({
          activity: "PLT",
          driverParameter: "fracture-channeling",
          priorityScore: 78,
          targetWells: [chan.wellName],
          baseCostUsd: 65_000,
          perWellCostUsd: 10_000,
          rationale: `Chan WOR diagnostic indicates fracture channeling at ${chan.wellName} (WOR=${chan.latestWor.toFixed(2)}).`,
        });
        upsertCandidate({
          activity: "Tracers",
          driverParameter: "fracture-channeling",
          priorityScore: 74,
          targetWells: [chan.wellName],
          baseCostUsd: 110_000,
          perWellCostUsd: 12_000,
          rationale: `Quantify injector-to-producer fracture conduit connectivity for ${chan.wellName}.`,
        });
      }
    }
  }

  // Fallback baseline surveillance if no sensitivities or alerts produced activities
  if (byActivity.size === 0) {
    upsertCandidate({
      activity: "BHP-Gauge-Survey",
      driverParameter: "baseline-pressure",
      priorityScore: 50,
      targetWells: defaultWells,
      baseCostUsd: 40_000,
      perWellCostUsd: 8_000,
      rationale: "Baseline annual static/flowing pressure monitoring survey.",
    });
    upsertCandidate({
      activity: "PLT",
      driverParameter: "zonal-allocation",
      priorityScore: 45,
      targetWells: defaultWells,
      baseCostUsd: 65_000,
      perWellCostUsd: 10_000,
      rationale: "Baseline zonal production allocation and water-cut profiling.",
    });
  }

  const sortedCandidates = [...byActivity.values()].sort((a, b) => b.priorityScore - a.priorityScore);
  const quarters: Array<RmpActivityItem["quarter"]> = ["Q1", "Q2", "Q3", "Q4"];

  const activities: RmpActivityItem[] = sortedCandidates.map((cand, idx) => {
    const quarter = quarters[idx % quarters.length]!;
    const extraWells = Math.max(0, cand.targetWells.length - 1);
    const estimatedCostUsd = cand.baseCostUsd + extraWells * cand.perWellCostUsd;
    return {
      quarter,
      activity: cand.activity,
      targetWells: cand.targetWells,
      driverParameter: cand.driverParameter,
      priorityScore: Math.round(cand.priorityScore * 100) / 100,
      estimatedCostUsd,
      rationale: cand.rationale,
    };
  });

  const totalBudgetUsd = activities.reduce((sum, item) => sum + item.estimatedCostUsd, 0);

  const md: string[] = [
    `# ${input.fieldTitle} — ${input.year} Annual Reservoir Management Plan (RMP)`,
    "",
    `- **Plan Year:** ${input.year}`,
    `- **Total VoI Acquisition Budget:** ${fmtUsd(totalBudgetUsd)}`,
    `- **Scheduled Activities:** ${activities.length}`,
    "",
    "## Q1–Q4 Value-of-Information Schedule",
    "",
    "| Quarter | Activity | Target Wells | Driver Parameter | Priority Score | Est. Cost (USD) | Rationale |",
    "| :--- | :--- | :--- | :--- | ---: | ---: | :--- |",
  ];

  for (const act of activities) {
    md.push(
      `| ${act.quarter} | ${act.activity} | ${act.targetWells.join(", ")} | ${act.driverParameter} | ${act.priorityScore.toFixed(1)} | ${fmtUsd(act.estimatedCostUsd)} | ${act.rationale} |`,
    );
  }
  md.push("");

  return {
    year: input.year,
    fieldTitle: input.fieldTitle,
    totalBudgetUsd,
    activities,
    markdown: md.join("\n"),
  };
}
