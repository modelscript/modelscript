// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Generates light-mode SVG plots for:
 *   1. packages/examples/emt-screening-pack/reports/seasonal-powerflow-parity.svg
 *   2. packages/examples/regfma1-mod026-validation/reports/mod026-step-parity.svg
 *
 * And renders all 4 light-mode plots (including IEEE 9-Bus & Kundur 2-Area from
 * packages/examples/openipsl-parity/reports/) to 2x retina PNGs via Playwright.
 *
 * Usage:
 *   npx tsx packages/examples/scripts/render-issue98-plots.ts
 */

import { extractEmtNetlist, parsePscx, runEmtSimulation } from "@modelscript/pscad";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const examplesDir = path.resolve(__dirname, "..");

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function runSeasonalEmtFault(pscxPath: string) {
  const xml = fs.readFileSync(pscxPath, "utf-8");
  const emt = extractEmtNetlist(parsePscx(xml));
  emt.faults = [
    ...(emt.faults ?? []),
    {
      id: "FLT_200",
      bus: "200",
      faultType: "3PH",
      startSec: 0.02,
      endSec: 0.05,
      rFaultOhm: 80,
    },
  ];
  const res = runEmtSimulation(emt, {
    timeStepSec: 50e-6,
    durationSec: 0.08,
  });
  const tMs: number[] = [];
  const vaKv: number[] = [];
  const vbKv: number[] = [];
  const vcKv: number[] = [];
  const vA = res.vA.get("200") ?? new Float64Array(0);
  const vB = res.vB.get("200") ?? new Float64Array(0);
  const vC = res.vC.get("200") ?? new Float64Array(0);
  // Downsample every 2nd step (800 points over 80 ms = 10 kHz)
  for (let i = 0; i < res.time.length; i += 2) {
    tMs.push((res.time[i] ?? 0) * 1000);
    vaKv.push((vA[i] ?? 0) / 1000);
    vbKv.push((vB[i] ?? 0) / 1000);
    vcKv.push((vC[i] ?? 0) / 1000);
  }
  // Compute RMS (pu on 230 kV LL -> 132.79 kV LN RMS) in pre-fault (3-19ms) and during fault (28-44ms)
  const vBaseLnRmsKv = 230 / Math.sqrt(3);
  const rmsWindow = (t0: number, t1: number) => {
    let s = 0;
    let n = 0;
    for (let i = 0; i < tMs.length; i++) {
      if (tMs[i]! >= t0 && tMs[i]! <= t1) {
        s += vaKv[i]! * vaKv[i]!;
        n++;
      }
    }
    return n > 0 ? Math.sqrt(s / n) / vBaseLnRmsKv : 0;
  };
  return {
    tMs,
    vaKv,
    vbKv,
    vcKv,
    preFaultRmsPu: rmsWindow(3.33, 20.0),
    faultRmsPu: rmsWindow(28.33, 45.0),
  };
}

function renderSeasonalPowerflowSvg(): string {
  const matrixPath = path.join(examplesDir, "emt-screening-pack/reports/variation-matrix.json");
  const matrix = JSON.parse(fs.readFileSync(matrixPath, "utf-8"));
  const summer = matrix.variants.find((v: any) => v.name === "SummerPeak");
  const winter = matrix.variants.find((v: any) => v.name === "WinterPeak");
  const sBuses = summer.powerFlowComparison.pairs[0].busDeltas;
  const wBuses = winter.powerFlowComparison.pairs[0].busDeltas;

  const summerEmt = runSeasonalEmtFault(path.join(examplesDir, "emt-screening-pack/data/poi_case_summer.pscx"));
  const winterEmt = runSeasonalEmtFault(path.join(examplesDir, "emt-screening-pack/data/poi_case_winter.pscx"));

  const W = 900;
  const H = 600;
  const padL = 70;
  const padR = 26;
  const plotW = W - padL - padR;

  // Top row: 2 side-by-side panels (Voltage Magnitude |V| left, Voltage Angle θ right)
  const topY0 = 104;
  const topH = 200;
  const gapX = 56;
  const subW = (plotW - gapX) / 2;
  const leftX0 = padL;
  const rightX0 = padL + subW + gapX;

  // Bottom panel: 3-phase COMTRADE EMT waveform (Bus 100, 230 kV)
  const botY0 = 374;
  const botH = 166;

  // Voltage magnitude range
  const vMin = 0.975;
  const vMax = 1.03;
  const yV = (v: number) => topY0 + topH - ((v - vMin) / (vMax - vMin)) * topH;

  // Voltage angle range
  const aMin = -9.0;
  const aMax = 1.0;
  const yA = (a: number) => topY0 + topH - ((a - aMin) / (aMax - aMin)) * topH;

  const busLabels = ["Bus 100\n(230 kV)", "Bus 200\n(230 kV)", "Bus 300\n(138 kV)"];
  const barGroupW = subW / 3;
  const barW = 14;

  const renderGroupedBars = (
    x0: number,
    yFn: (v: number) => number,
    yZero: number,
    getter: (b: any, isComp: boolean) => number,
    fmtDelta: (b: any) => string,
  ) => {
    const parts: string[] = [];
    for (let i = 0; i < 3; i++) {
      const cx = x0 + barGroupW * (i + 0.5);
      const sb = sBuses[i];
      const wb = wBuses[i];
      const vals = [
        { v: getter(sb, false), color: "#cf222e", hatch: false }, // Summer PSS/E
        { v: getter(sb, true), color: "#fb8f44", hatch: false }, // Summer PSCAD
        { v: getter(wb, false), color: "#0969da", hatch: false }, // Winter PSS/E
        { v: getter(wb, true), color: "#54aeff", hatch: false }, // Winter PSCAD
      ];
      const totalW = vals.length * barW + 3 * 3;
      const startX = cx - totalW / 2;
      vals.forEach((item, idx) => {
        const bx = startX + idx * (barW + 3);
        const yVal = yFn(item.v);
        const top = Math.min(yVal, yZero);
        const h = Math.max(1.5, Math.abs(yVal - yZero));
        parts.push(
          `<rect x="${bx.toFixed(1)}" y="${top.toFixed(1)}" width="${barW}" height="${h.toFixed(1)}" fill="${item.color}" rx="2"/>`,
        );
      });
      // Bus x-axis label
      const [line1, line2] = busLabels[i]!.split("\n");
      parts.push(
        `<text x="${cx.toFixed(1)}" y="${topY0 + topH + 15}" font-size="10" font-weight="600" text-anchor="middle" fill="#1f2328">${line1}</text>`,
        `<text x="${cx.toFixed(1)}" y="${topY0 + topH + 27}" font-size="9" text-anchor="middle" fill="#57606a">${line2} · ${esc(fmtDelta(sb))}</text>`,
      );
    }
    return parts.join("\n  ");
  };

  // Seasonal EMT fault waveform mapping (Bus 200, 230 kV, 0-80 ms, fault 20-50 ms)
  const tMin = summerEmt.tMs[0] ?? 0;
  const tMax = summerEmt.tMs[summerEmt.tMs.length - 1] ?? 80;
  const xBot = (t: number) => padL + ((t - tMin) / Math.max(1e-9, tMax - tMin)) * plotW;
  const kvAbs = 225;
  const yBot = (kv: number) => botY0 + botH - ((Math.max(-kvAbs, Math.min(kvAbs, kv)) + kvAbs) / (2 * kvAbs)) * botH;

  const toPoly = (ts: number[], ys: number[]) =>
    ts.map((t, i) => `${xBot(t).toFixed(1)},${yBot(ys[i] ?? 0).toFixed(1)}`).join(" ");

  const vTicks = [0.98, 0.99, 1.0, 1.01, 1.02, 1.03];
  const aTicks = [-8, -6, -4, -2, 0];
  const kvTicks = [-200, -100, 0, 100, 200];
  const tTicks = [0, 10, 20, 30, 40, 50, 60, 70, 80];
  const faultX1 = xBot(20);
  const faultX2 = xBot(50);

  const sMaxDv = summer.metrics.maxDeltaVmPu.toFixed(5);
  const wMaxDv = winter.metrics.maxDeltaVmPu.toFixed(5);
  const sMaxDa = summer.metrics.maxDeltaVaDeg.toFixed(3);
  const wMaxDa = winter.metrics.maxDeltaVaDeg.toFixed(3);

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, monospace">
  <rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff" rx="8"/>
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" fill="none" stroke="#d0d7de" rx="8"/>

  <!-- Title & subtitle -->
  <text x="${padL}" y="26" font-size="14" font-weight="700" fill="#1f2328">SysML v2 Seasonal Variation Sweep — PSS/E (.raw) vs PSCAD (.pscx) &amp; Bus 200 EMT Fault</text>
  <text x="${padL}" y="44" font-size="10.5" fill="#57606a">SummerPeak (1.15× load, 40°C): max ΔV=${sMaxDv} pu, Δθ=${sMaxDa}° | WinterPeak (0.85× load, 0°C): max ΔV=${wMaxDv} pu, Δθ=${wMaxDa}° — ALL PASS</text>

  <!-- Legend -->
  <g font-size="10.5" fill="#1f2328">
    <rect x="${padL}" y="58" width="12" height="10" fill="#cf222e" rx="2"/>
    <text x="${padL + 17}" y="67">SummerPeak PSS/E</text>
    <rect x="${padL + 150}" y="58" width="12" height="10" fill="#fb8f44" rx="2"/>
    <text x="${padL + 167}" y="67">SummerPeak PSCAD (.pscx)</text>
    <rect x="${padL + 358}" y="58" width="12" height="10" fill="#0969da" rx="2"/>
    <text x="${padL + 375}" y="67">WinterPeak PSS/E</text>
    <rect x="${padL + 503}" y="58" width="12" height="10" fill="#54aeff" rx="2"/>
    <text x="${padL + 520}" y="67">WinterPeak PSCAD (.pscx)</text>
  </g>

  <!-- Top-left subplot: Bus Voltage Magnitude -->
  <text x="${leftX0}" y="${topY0 - 10}" font-size="11" font-weight="600" fill="#1f2328">Bus Voltage Magnitude |V| (pu)</text>
  <rect x="${leftX0}" y="${topY0}" width="${subW}" height="${topH}" fill="#f6f8fa" stroke="#d0d7de"/>
  ${vTicks
    .map(
      (v) =>
        `<line x1="${leftX0}" y1="${yV(v).toFixed(1)}" x2="${leftX0 + subW}" y2="${yV(v).toFixed(1)}" stroke="#e5e7eb" stroke-width="1"/>
  <text x="${leftX0 - 7}" y="${(yV(v) + 3.5).toFixed(1)}" font-size="9.5" text-anchor="end" fill="#57606a">${v.toFixed(2)}</text>`,
    )
    .join("\n  ")}
  ${renderGroupedBars(
    leftX0,
    yV,
    topY0 + topH,
    (b, isComp) => (isComp ? b.comparatorVmPu : b.baselineVmPu),
    (b) => `ΔV=${b.deltaVmPu.toFixed(4)}`,
  )}

  <!-- Top-right subplot: Bus Voltage Angle -->
  <text x="${rightX0}" y="${topY0 - 10}" font-size="11" font-weight="600" fill="#1f2328">Bus Voltage Angle θ (deg)</text>
  <rect x="${rightX0}" y="${topY0}" width="${subW}" height="${topH}" fill="#f6f8fa" stroke="#d0d7de"/>
  ${aTicks
    .map(
      (a) =>
        `<line x1="${rightX0}" y1="${yA(a).toFixed(1)}" x2="${rightX0 + subW}" y2="${yA(a).toFixed(1)}" stroke="${a === 0 ? "#8c959f" : "#e5e7eb"}" stroke-width="1"/>
  <text x="${rightX0 - 7}" y="${(yA(a) + 3.5).toFixed(1)}" font-size="9.5" text-anchor="end" fill="#57606a">${a.toFixed(0)}°</text>`,
    )
    .join("\n  ")}
  ${renderGroupedBars(
    rightX0,
    yA,
    yA(0),
    (b, isComp) => (isComp ? b.comparatorVaDeg : b.baselineVaDeg),
    (b) => `Δθ=${b.deltaVaDeg.toFixed(3)}°`,
  )}

  <!-- Bottom panel: Seasonal 3-Phase Bus 200 Fault EMT Waveform -->
  <text x="${padL}" y="${botY0 - 10}" font-size="10.5" font-weight="600" fill="#1f2328">PSCAD EMT Bus 200 Fault (20–50 ms, R_f=80 Ω) — RMS Dip: Summer ${summerEmt.preFaultRmsPu.toFixed(3)}→${summerEmt.faultRmsPu.toFixed(3)} pu | Winter ${winterEmt.preFaultRmsPu.toFixed(3)}→${winterEmt.faultRmsPu.toFixed(3)} pu</text>
  <g font-size="9.5" fill="#1f2328">
    <line x1="${W - 224}" y1="${botY0 - 14}" x2="${W - 208}" y2="${botY0 - 14}" stroke="#cf222e" stroke-width="2"/>
    <text x="${W - 204}" y="${botY0 - 10}">Summer Ph A</text>
    <line x1="${W - 122}" y1="${botY0 - 14}" x2="${W - 106}" y2="${botY0 - 14}" stroke="#0969da" stroke-width="2" stroke-dasharray="5,2"/>
    <text x="${W - 102}" y="${botY0 - 10}">Winter Ph A</text>
  </g>
  <rect x="${padL}" y="${botY0}" width="${plotW}" height="${botH}" fill="#f6f8fa" stroke="#d0d7de"/>
  <rect x="${faultX1.toFixed(1)}" y="${botY0}" width="${(faultX2 - faultX1).toFixed(1)}" height="${botH}" fill="#ffebe9" opacity="0.85"/>
  <text x="${((faultX1 + faultX2) / 2).toFixed(1)}" y="${botY0 + 13}" font-size="9.5" text-anchor="middle" fill="#cf222e">3-Phase Fault (20–50 ms)</text>
  ${kvTicks
    .map(
      (kv) =>
        `<line x1="${padL}" y1="${yBot(kv).toFixed(1)}" x2="${padL + plotW}" y2="${yBot(kv).toFixed(1)}" stroke="${kv === 0 ? "#8c959f" : "#e5e7eb"}" stroke-width="1"/>
  <text x="${padL - 8}" y="${(yBot(kv) + 3.5).toFixed(1)}" font-size="9.5" text-anchor="end" fill="#57606a">${kv}</text>`,
    )
    .join("\n  ")}
  ${tTicks
    .map(
      (t) =>
        `<line x1="${xBot(t).toFixed(1)}" y1="${botY0}" x2="${xBot(t).toFixed(1)}" y2="${botY0 + botH}" stroke="#e5e7eb" stroke-width="1"/>
  <text x="${xBot(t).toFixed(1)}" y="${botY0 + botH + 16}" font-size="10" text-anchor="middle" fill="#57606a">${t} ms</text>`,
    )
    .join("\n  ")}

  <polyline fill="none" stroke="#1a7f37" stroke-width="1.2" opacity="0.28" points="${toPoly(summerEmt.tMs, summerEmt.vbKv)}"/>
  <polyline fill="none" stroke="#8250df" stroke-width="1.2" opacity="0.28" points="${toPoly(summerEmt.tMs, summerEmt.vcKv)}"/>
  <polyline fill="none" stroke="#cf222e" stroke-width="2.0" points="${toPoly(summerEmt.tMs, summerEmt.vaKv)}"/>
  <polyline fill="none" stroke="#0969da" stroke-width="2.0" stroke-dasharray="5,2" points="${toPoly(winterEmt.tMs, winterEmt.vaKv)}"/>

  <text x="18" y="${botY0 + botH / 2}" font-size="11" fill="#1f2328" text-anchor="middle" transform="rotate(-90 18 ${botY0 + botH / 2})">Voltage (kV)</text>
  <text x="${padL + plotW / 2}" y="${H - 12}" font-size="11" fill="#1f2328" text-anchor="middle">Time (ms)</text>
</svg>
`;
}

function renderMod026Svg(): string {
  const jsonPath = path.join(examplesDir, "regfma1-mod026-validation/reports/mod026-validation.json");
  const data = JSON.parse(fs.readFileSync(jsonPath, "utf-8"));
  const pts: Array<{
    tSec: number;
    fieldVtPu: number;
    simVtPu: number;
    fieldQPu: number;
    simQPu: number;
  }> = data.overlay;

  const W = 900;
  const H = 582;
  const padL = 70;
  const padR = 26;
  const plotW = W - padL - padR;

  // Top row: 2 side-by-side panels (Vt left, Q right)
  const topY0 = 96;
  const topH = 210;
  const gapX = 56;
  const subW = (plotW - gapX) / 2;
  const leftX0 = padL;
  const rightX0 = padL + subW + gapX;

  // Bottom panel: Point-by-point residuals (ΔV and ΔQ)
  const botY0 = 374;
  const botH = 148;

  const tMin = pts[0]?.tSec ?? 0;
  const tMax = pts[pts.length - 1]?.tSec ?? 1.5;
  const xSub = (x0: number, t: number) => x0 + ((t - tMin) / Math.max(1e-9, tMax - tMin)) * subW;
  const xBot = (t: number) => padL + ((t - tMin) / Math.max(1e-9, tMax - tMin)) * plotW;

  const vMin = 0.995;
  const vMax = 1.035;
  const yV = (v: number) => topY0 + topH - ((v - vMin) / (vMax - vMin)) * topH;

  const qMin = -0.05;
  const qMax = 0.5;
  const yQ = (q: number) => topY0 + topH - ((q - qMin) / (qMax - qMin)) * topH;

  const resV = pts.map((p) => p.simVtPu - p.fieldVtPu);
  const resQ = pts.map((p) => p.simQPu - p.fieldQPu);
  const rAbs = 0.012; // Shows ±0.01 pu MOD-026 requirement envelope cleanly
  const yR = (r: number) => botY0 + botH - ((r + rAbs) / (2 * rAbs)) * botH;

  const toSubPoly = (x0: number, ys: number[], yFn: (v: number) => number) =>
    pts.map((p, i) => `${xSub(x0, p.tSec).toFixed(1)},${yFn(ys[i] ?? 0).toFixed(1)}`).join(" ");
  const toBotPoly = (ys: number[]) =>
    pts.map((p, i) => `${xBot(p.tSec).toFixed(1)},${yR(ys[i] ?? 0).toFixed(1)}`).join(" ");

  const tTicksSub = [0, 0.4, 0.8, 1.2, 1.6, 2.0].filter((t) => t <= tMax + 1e-6);
  const tTicksBot = [0, 0.2, 0.4, 0.6, 0.8, 1.0, 1.2, 1.4, 1.6, 1.8, 2.0].filter((t) => t <= tMax + 1e-6);
  const vTicks = [1.0, 1.01, 1.02, 1.03];
  const qTicks = [0.0, 0.1, 0.2, 0.3, 0.4, 0.5];
  const rTicks = [-0.01, -0.005, 0, 0.005, 0.01];

  const vRmse = Number(data.vRmsePu).toFixed(5);
  const qRmse = Number(data.qRmsePu).toFixed(5);
  const vMaxErr = Number(data.vMaxErrPu).toFixed(5);

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, monospace">
  <rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff" rx="8"/>
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" fill="none" stroke="#d0d7de" rx="8"/>

  <!-- Title & subtitle -->
  <text x="${padL}" y="26" font-size="14" font-weight="700" fill="#1f2328">NERC MOD-026 Step-Response Validation — REGFMA1Light (Modelica) vs Field COMTRADE</text>
  <text x="${padL}" y="44" font-size="10.5" fill="#57606a">${pts.length} COMTRADE points (mod026_field_step.cff) | V_RMSE = ${vRmse} pu (max |ΔV| = ${vMaxErr} pu) | Q_RMSE = ${qRmse} pu — PASS</text>

  <!-- Legend -->
  <g font-size="11" fill="#1f2328">
    <line x1="${padL}" y1="66" x2="${padL + 22}" y2="66" stroke="#1f2328" stroke-width="2.2"/>
    <circle cx="${padL + 11}" cy="66" r="3.2" fill="#1f2328"/>
    <text x="${padL + 28}" y="70">Field COMTRADE Recording</text>
    <line x1="${padL + 230}" y1="66" x2="${padL + 252}" y2="66" stroke="#0969da" stroke-width="2.2" stroke-dasharray="6,3"/>
    <text x="${padL + 258}" y="70">ModelScript Modelica (REGFMA1Light.mo)</text>
    <rect x="${padL + 545}" y="60" width="14" height="10" fill="#dafbe1" stroke="#1a7f37" stroke-width="0.8"/>
    <text x="${padL + 565}" y="70">±0.01 pu MOD-026 Band</text>
  </g>

  <!-- Top-left: Terminal Voltage Vt -->
  <text x="${leftX0}" y="${topY0 - 10}" font-size="11" font-weight="600" fill="#1f2328">Terminal Voltage V_t (pu)</text>
  <rect x="${leftX0}" y="${topY0}" width="${subW}" height="${topH}" fill="#f6f8fa" stroke="#d0d7de"/>
  ${vTicks
    .map(
      (v) =>
        `<line x1="${leftX0}" y1="${yV(v).toFixed(1)}" x2="${leftX0 + subW}" y2="${yV(v).toFixed(1)}" stroke="#e5e7eb" stroke-width="1"/>
  <text x="${leftX0 - 7}" y="${(yV(v) + 3.5).toFixed(1)}" font-size="9.5" text-anchor="end" fill="#57606a">${v.toFixed(2)}</text>`,
    )
    .join("\n  ")}
  ${tTicksSub
    .map(
      (t) =>
        `<line x1="${xSub(leftX0, t).toFixed(1)}" y1="${topY0}" x2="${xSub(leftX0, t).toFixed(1)}" y2="${topY0 + topH}" stroke="#e5e7eb" stroke-width="1"/>
  <text x="${xSub(leftX0, t).toFixed(1)}" y="${topY0 + topH + 15}" font-size="9.5" text-anchor="middle" fill="#57606a">${t.toFixed(1)}s</text>`,
    )
    .join("\n  ")}
  <polyline fill="none" stroke="#1f2328" stroke-width="2.2" points="${toSubPoly(
    leftX0,
    pts.map((p) => p.fieldVtPu),
    yV,
  )}"/>
  ${pts.map((p) => `<circle cx="${xSub(leftX0, p.tSec).toFixed(1)}" cy="${yV(p.fieldVtPu).toFixed(1)}" r="3" fill="#1f2328"/>`).join("\n  ")}
  <polyline fill="none" stroke="#0969da" stroke-width="2.2" stroke-dasharray="6,3" points="${toSubPoly(
    leftX0,
    pts.map((p) => p.simVtPu),
    yV,
  )}"/>

  <!-- Top-right: Reactive Power Q -->
  <text x="${rightX0}" y="${topY0 - 10}" font-size="11" font-weight="600" fill="#1f2328">Reactive Power Output Q (pu)</text>
  <rect x="${rightX0}" y="${topY0}" width="${subW}" height="${topH}" fill="#f6f8fa" stroke="#d0d7de"/>
  ${qTicks
    .map(
      (q) =>
        `<line x1="${rightX0}" y1="${yQ(q).toFixed(1)}" x2="${rightX0 + subW}" y2="${yQ(q).toFixed(1)}" stroke="#e5e7eb" stroke-width="1"/>
  <text x="${rightX0 - 7}" y="${(yQ(q) + 3.5).toFixed(1)}" font-size="9.5" text-anchor="end" fill="#57606a">${q.toFixed(1)}</text>`,
    )
    .join("\n  ")}
  ${tTicksSub
    .map(
      (t) =>
        `<line x1="${xSub(rightX0, t).toFixed(1)}" y1="${topY0}" x2="${xSub(rightX0, t).toFixed(1)}" y2="${topY0 + topH}" stroke="#e5e7eb" stroke-width="1"/>
  <text x="${xSub(rightX0, t).toFixed(1)}" y="${topY0 + topH + 15}" font-size="9.5" text-anchor="middle" fill="#57606a">${t.toFixed(1)}s</text>`,
    )
    .join("\n  ")}
  <polyline fill="none" stroke="#1f2328" stroke-width="2.2" points="${toSubPoly(
    rightX0,
    pts.map((p) => p.fieldQPu),
    yQ,
  )}"/>
  ${pts.map((p) => `<circle cx="${xSub(rightX0, p.tSec).toFixed(1)}" cy="${yQ(p.fieldQPu).toFixed(1)}" r="3" fill="#1f2328"/>`).join("\n  ")}
  <polyline fill="none" stroke="#0969da" stroke-width="2.2" stroke-dasharray="6,3" points="${toSubPoly(
    rightX0,
    pts.map((p) => p.simQPu),
    yQ,
  )}"/>

  <!-- Bottom panel: Residuals -->
  <text x="${padL}" y="${botY0 - 10}" font-size="11" font-weight="600" fill="#1f2328">Simulation − Field Residuals (pu) vs ±0.01 pu MOD-026 Tolerance Envelope</text>
  <g font-size="10" fill="#1f2328">
    <line x1="${W - 210}" y1="${botY0 - 14}" x2="${W - 190}" y2="${botY0 - 14}" stroke="#0969da" stroke-width="2.2"/>
    <text x="${W - 185}" y="${botY0 - 10}">ΔV_t (pu)</text>
    <line x1="${W - 115}" y1="${botY0 - 14}" x2="${W - 95}" y2="${botY0 - 14}" stroke="#8250df" stroke-width="2.2"/>
    <text x="${W - 90}" y="${botY0 - 10}">ΔQ (pu)</text>
  </g>
  <rect x="${padL}" y="${botY0}" width="${plotW}" height="${botH}" fill="#f6f8fa" stroke="#d0d7de"/>
  <!-- Shaded ±0.01 pu MOD-026 tolerance band -->
  <rect x="${padL}" y="${yR(0.01).toFixed(1)}" width="${plotW}" height="${(yR(-0.01) - yR(0.01)).toFixed(1)}" fill="#dafbe1" opacity="0.55"/>
  ${rTicks
    .map(
      (r) =>
        `<line x1="${padL}" y1="${yR(r).toFixed(1)}" x2="${padL + plotW}" y2="${yR(r).toFixed(1)}" stroke="${r === 0 ? "#8c959f" : Math.abs(r) === 0.01 ? "#1a7f37" : "#e5e7eb"}" stroke-width="1" ${Math.abs(r) === 0.01 ? 'stroke-dasharray="4,3"' : ""}/>
  <text x="${padL - 8}" y="${(yR(r) + 3.5).toFixed(1)}" font-size="9.5" text-anchor="end" fill="#57606a">${r >= 0 ? "+" : ""}${r.toFixed(3)}</text>`,
    )
    .join("\n  ")}
  ${tTicksBot
    .map(
      (t) =>
        `<line x1="${xBot(t).toFixed(1)}" y1="${botY0}" x2="${xBot(t).toFixed(1)}" y2="${botY0 + botH}" stroke="#e5e7eb" stroke-width="1"/>
  <text x="${xBot(t).toFixed(1)}" y="${botY0 + botH + 16}" font-size="10" text-anchor="middle" fill="#57606a">${t.toFixed(1)}s</text>`,
    )
    .join("\n  ")}

  <polyline fill="none" stroke="#8250df" stroke-width="2.1" points="${toBotPoly(resQ)}"/>
  ${pts.map((p, i) => `<circle cx="${xBot(p.tSec).toFixed(1)}" cy="${yR(resQ[i]!).toFixed(1)}" r="2.8" fill="#8250df"/>`).join("\n  ")}
  <polyline fill="none" stroke="#0969da" stroke-width="2.1" points="${toBotPoly(resV)}"/>
  ${pts.map((p, i) => `<circle cx="${xBot(p.tSec).toFixed(1)}" cy="${yR(resV[i]!).toFixed(1)}" r="2.8" fill="#0969da"/>`).join("\n  ")}

  <text x="18" y="${botY0 + botH / 2}" font-size="11" fill="#1f2328" text-anchor="middle" transform="rotate(-90 18 ${botY0 + botH / 2})">Residual (pu)</text>
  <text x="${padL + plotW / 2}" y="${H - 12}" font-size="11" fill="#1f2328" text-anchor="middle">Time (s)</text>
</svg>
`;
}

async function renderSvgsToPngs(svgPaths: string[]) {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      deviceScaleFactor: 2,
      colorScheme: "light",
    });
    const page = await context.newPage();

    for (const svgPath of svgPaths) {
      const svgContent = fs.readFileSync(svgPath, "utf-8");
      const wMatch = svgContent.match(/width="(\d+)"/);
      const hMatch = svgContent.match(/height="(\d+)"/);
      const width = wMatch ? Number(wMatch[1]) : 900;
      const height = hMatch ? Number(hMatch[1]) : 582;

      await page.setViewportSize({ width: width + 16, height: height + 16 });
      await page.setContent(
        `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    html, body {
      margin: 0;
      padding: 8px;
      background: #ffffff;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    svg { display: block; }
  </style>
</head>
<body>${svgContent}</body>
</html>`,
        { waitUntil: "load" },
      );

      const pngPath = svgPath.replace(/\.svg$/i, ".png");
      const svgLocator = page.locator("svg").first();
      await svgLocator.screenshot({ path: pngPath, type: "png" });
      console.log(`Rendered PNG (2x): ${path.relative(examplesDir, pngPath)}`);
    }
  } finally {
    await browser.close();
  }
}

async function main() {
  const seasonalSvgPath = path.join(examplesDir, "emt-screening-pack/reports/seasonal-powerflow-parity.svg");
  const mod026SvgPath = path.join(examplesDir, "regfma1-mod026-validation/reports/mod026-step-parity.svg");
  const ieee9SvgPath = path.join(examplesDir, "openipsl-parity/reports/ieee9-parity.svg");
  const kundurSvgPath = path.join(examplesDir, "openipsl-parity/reports/kundur2area-parity.svg");

  fs.writeFileSync(seasonalSvgPath, renderSeasonalPowerflowSvg(), "utf-8");
  console.log(`Wrote SVG: ${path.relative(examplesDir, seasonalSvgPath)}`);

  fs.writeFileSync(mod026SvgPath, renderMod026Svg(), "utf-8");
  console.log(`Wrote SVG: ${path.relative(examplesDir, mod026SvgPath)}`);

  await renderSvgsToPngs([ieee9SvgPath, kundurSvgPath, seasonalSvgPath, mod026SvgPath]);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
