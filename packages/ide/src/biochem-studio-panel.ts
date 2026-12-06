// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ide-client — BioChem Studio Webview Panel.
 *
 * Unified multi-mode studio panel for chemical process engineering, synthetic biology,
 * systems biology, and analytical spectroscopy:
 * 1. `dexpi-pid` — DEXPI / ISA-5.1 Piping & Instrumentation Diagrams (`buildDexpiPidDiagram`)
 * 2. `sbol-sbgn` — SBOL Visual 5'->3' genetic circuits & SBGN-PD networks (`buildSbolVisualDiagram` / `buildSbgnProcessDiagram`)
 * 3. `metabolic-flux` — Escher-style FBA/dFBA metabolic flux maps (`buildMetabolicFluxDiagram`)
 * 4. `jcamp-spectrum` — Interactive XY absorbance/transmittance spectroscopy SVG plotter
 */

import {
  buildDexpiPidDiagram,
  buildMetabolicFluxDiagram,
  buildSbgnProcessDiagram,
  buildSbolVisualDiagram,
  type DexpiPidDiagramResult,
  type DexpiPidModel,
  type MetabolicFluxDiagramResult,
  type MetabolicFluxMap,
  type MetabolicNetworkInput,
  type SbgnNetworkInput,
  type SbgnProcessDiagramResult,
  type SbolConstructInput,
  type SbolVisualDiagramResult,
} from "@modelscript/diagram";
import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/browser.js";
import { getNonce } from "./utils/nonce.js";
import { BaseWebviewPanel } from "./webview/base-panel.js";

export type BioChemStudioMode = "dexpi-pid" | "sbol-sbgn" | "metabolic-flux" | "jcamp-spectrum";
export type SbolSbgnSubMode = "both" | "sbol" | "sbgn";
export type JcampYDisplayMode = "native" | "absorbance" | "transmittance";

export interface JcampSpectrumPoint {
  readonly x: number;
  readonly y: number;
}

export interface JcampSpectrumPeak {
  readonly x: number;
  readonly y?: number | undefined;
  readonly label?: string | undefined;
}

export interface JcampSpectrumInput {
  readonly title?: string | undefined;
  readonly sampleName?: string | undefined;
  readonly dataType?: string | undefined;
  readonly xUnits?: string | undefined;
  readonly yUnits?: string | undefined;
  readonly yKind?: "absorbance" | "transmittance" | "percent-transmittance" | "intensity" | undefined;
  readonly points: readonly JcampSpectrumPoint[];
  readonly peaks?: readonly JcampSpectrumPeak[] | undefined;
  readonly reverseX?: boolean | undefined;
  readonly stickPlot?: boolean | undefined;
}

export interface BioChemStudioDexpiState {
  readonly mode: "dexpi-pid";
  readonly title?: string | undefined;
  readonly subtitle?: string | undefined;
  readonly theme?: "dark" | "light" | undefined;
  readonly showStreamTable?: boolean | undefined;
  readonly showInlineOverlays?: boolean | undefined;
  readonly model: DexpiPidModel;
  readonly nonce?: string | undefined;
  readonly cspSource?: string | undefined;
}

export interface BioChemStudioSbolSbgnState {
  readonly mode: "sbol-sbgn";
  readonly title?: string | undefined;
  readonly subtitle?: string | undefined;
  readonly theme?: "dark" | "light" | undefined;
  readonly subMode?: SbolSbgnSubMode | undefined;
  readonly construct?: SbolConstructInput | undefined;
  readonly network?: SbgnNetworkInput | undefined;
  readonly nonce?: string | undefined;
  readonly cspSource?: string | undefined;
}

export interface BioChemStudioMetabolicState {
  readonly mode: "metabolic-flux";
  readonly title?: string | undefined;
  readonly subtitle?: string | undefined;
  readonly theme?: "dark" | "light" | undefined;
  readonly fluxUnit?: string | undefined;
  readonly maxFlux?: number | undefined;
  readonly network: MetabolicNetworkInput;
  readonly fluxes: MetabolicFluxMap;
  readonly nonce?: string | undefined;
  readonly cspSource?: string | undefined;
}

export interface BioChemStudioJcampState {
  readonly mode: "jcamp-spectrum";
  readonly title?: string | undefined;
  readonly subtitle?: string | undefined;
  readonly theme?: "dark" | "light" | undefined;
  readonly spectrum: JcampSpectrumInput;
  readonly yMode?: JcampYDisplayMode | undefined;
  readonly reverseX?: boolean | undefined;
  readonly showPeaks?: boolean | undefined;
  readonly nonce?: string | undefined;
  readonly cspSource?: string | undefined;
}

export type BioChemStudioState =
  BioChemStudioDexpiState | BioChemStudioSbolSbgnState | BioChemStudioMetabolicState | BioChemStudioJcampState;

interface Palette {
  bg: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  fg: string;
  muted: string;
  accent: string;
  accentSoft: string;
  emerald: string;
  amber: string;
  rose: string;
}

function getPalette(theme: "dark" | "light"): Palette {
  if (theme === "light") {
    return {
      bg: "#ffffff",
      surface: "#f8fafc",
      surfaceAlt: "#f1f5f9",
      border: "#cbd5e1",
      fg: "#0f172a",
      muted: "#475569",
      accent: "#0284c7",
      accentSoft: "rgba(2, 132, 199, 0.12)",
      emerald: "#059669",
      amber: "#d97706",
      rose: "#dc2626",
    };
  }
  return {
    bg: "#0f172a",
    surface: "#1e293b",
    surfaceAlt: "#111827",
    border: "#334155",
    fg: "#f8fafc",
    muted: "#94a3b8",
    accent: "#38bdf8",
    accentSoft: "rgba(56, 189, 248, 0.16)",
    emerald: "#10b981",
    amber: "#f59e0b",
    rose: "#f87171",
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeNonce(raw?: string): string {
  if (raw && /^[A-Za-z0-9]+$/.test(raw)) {
    return raw;
  }
  return getNonce();
}

function getModeMetadata(mode: BioChemStudioMode): {
  label: string;
  standard: string;
  description: string;
} {
  switch (mode) {
    case "dexpi-pid":
      return {
        label: "DEXPI P&ID",
        standard: "DEXPI / ISA-5.1",
        description: "Process Equipment, Piping & Live Thermodynamic Stream Overlays",
      };
    case "sbol-sbgn":
      return {
        label: "SBOL / SBGN",
        standard: "SBOL Visual 3 & SBGN-PD",
        description: "Genetic Construct Schematics & Biochemical Process Descriptions",
      };
    case "metabolic-flux":
      return {
        label: "Metabolic Flux",
        standard: "Escher FBA / dFBA",
        description: "Flux-Weighted Pathway Map with Reversible Reaction Directionality",
      };
    case "jcamp-spectrum":
      return {
        label: "JCAMP Spectrum",
        standard: "JCAMP-DX XY Spectroscopy",
        description: "Absorbance & Transmittance Spectral Plotter with Peak Annotation",
      };
  }
}

function detectNativeYKind(
  spectrum: JcampSpectrumInput,
): "absorbance" | "transmittance" | "percent-transmittance" | "intensity" {
  if (spectrum.yKind) return spectrum.yKind;
  const units = (spectrum.yUnits ?? "").toUpperCase();
  if (units.includes("ABSORB") || units === "AU" || units === "A") return "absorbance";
  if (units.includes("%T") || units.includes("PERCENT")) return "percent-transmittance";
  if (units.includes("TRANS")) return "transmittance";
  return "intensity";
}

function shouldReverseJcampX(spectrum: JcampSpectrumInput, explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  if (spectrum.reverseX !== undefined) return spectrum.reverseX;
  const dt = (spectrum.dataType ?? "").toUpperCase();
  const xu = (spectrum.xUnits ?? "").toUpperCase();
  if (dt.includes("INFRARED") || dt.includes("IR") || dt.includes("NMR")) return true;
  if (xu.includes("1/CM") || xu.includes("CM-1") || xu.includes("CM^-1") || xu.includes("PPM")) return true;
  return false;
}

function convertSpectrumPoints(
  points: readonly JcampSpectrumPoint[],
  fromKind: "absorbance" | "transmittance" | "percent-transmittance" | "intensity",
  targetMode: JcampYDisplayMode,
): {
  points: JcampSpectrumPoint[];
  effectiveKind: "absorbance" | "transmittance" | "intensity";
  yUnits: string | undefined;
} {
  if (targetMode === "native" || fromKind === "intensity") {
    if (fromKind === "percent-transmittance") {
      return {
        points: points.map((p) => ({ x: p.x, y: p.y })),
        effectiveKind: "transmittance",
        yUnits: undefined,
      };
    }
    return {
      points: points.map((p) => ({ x: p.x, y: p.y })),
      effectiveKind:
        fromKind === "absorbance" ? "absorbance" : fromKind === "transmittance" ? "transmittance" : "intensity",
      yUnits: undefined,
    };
  }

  if (targetMode === "absorbance") {
    if (fromKind === "absorbance") {
      return { points: [...points], effectiveKind: "absorbance", yUnits: "ABSORBANCE (AU)" };
    }
    return {
      points: points.map((p) => {
        const t = fromKind === "percent-transmittance" ? p.y / 100 : p.y;
        const clampedT = Math.max(t, 1e-6);
        return { x: p.x, y: Number((-Math.log10(clampedT)).toFixed(6)) };
      }),
      effectiveKind: "absorbance",
      yUnits: "ABSORBANCE (AU)",
    };
  }

  // targetMode === "transmittance"
  if (fromKind === "transmittance") {
    return { points: [...points], effectiveKind: "transmittance", yUnits: "TRANSMITTANCE (0-1)" };
  }
  if (fromKind === "percent-transmittance") {
    return {
      points: points.map((p) => ({ x: p.x, y: Number((p.y / 100).toFixed(6)) })),
      effectiveKind: "transmittance",
      yUnits: "TRANSMITTANCE (0-1)",
    };
  }
  return {
    points: points.map((p) => ({ x: p.x, y: Number(Math.pow(10, -p.y).toFixed(6)) })),
    effectiveKind: "transmittance",
    yUnits: "TRANSMITTANCE (0-1)",
  };
}

interface DetectedSpectralPeak {
  x: number;
  y: number;
  prominence: number;
  kind: "maximum" | "minimum";
  label?: string | undefined;
}

function detectSpectralPeaks(
  points: readonly JcampSpectrumPoint[],
  findMinima: boolean,
  explicitPeaks?: readonly JcampSpectrumPeak[],
  maxPeaks = 8,
): DetectedSpectralPeak[] {
  if (explicitPeaks && explicitPeaks.length > 0) {
    return explicitPeaks
      .filter((pk) => Number.isFinite(pk.x))
      .slice(0, maxPeaks)
      .map((pk) => {
        let yVal = pk.y;
        if (yVal === undefined && points.length > 0) {
          let best = points[0]!;
          let bestDist = Math.abs(best.x - pk.x);
          for (const pt of points) {
            const d = Math.abs(pt.x - pk.x);
            if (d < bestDist) {
              bestDist = d;
              best = pt;
            }
          }
          yVal = best.y;
        }
        return {
          x: pk.x,
          y: yVal ?? 0,
          prominence: Math.abs(yVal ?? 0),
          kind: findMinima ? "minimum" : "maximum",
          label: pk.label,
        };
      });
  }

  if (points.length < 3) return [];
  const sorted = [...points].sort((a, b) => a.x - b.x);
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pt of sorted) {
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }
  const span = maxY - minY || 1;
  const minProm = span * 0.05;
  const found: DetectedSpectralPeak[] = [];

  for (let i = 1; i < sorted.length - 1; i++) {
    const prev = sorted[i - 1]!;
    const cur = sorted[i]!;
    const next = sorted[i + 1]!;
    if (findMinima) {
      if (cur.y <= prev.y && cur.y < next.y) {
        const prom = Math.max(prev.y - cur.y, next.y - cur.y, maxY - cur.y);
        if (prom >= minProm) {
          found.push({ x: cur.x, y: cur.y, prominence: prom, kind: "minimum" });
        }
      }
    } else {
      if (cur.y >= prev.y && cur.y > next.y) {
        const prom = Math.max(cur.y - prev.y, cur.y - next.y, cur.y - minY);
        if (prom >= minProm) {
          found.push({ x: cur.x, y: cur.y, prominence: prom, kind: "maximum" });
        }
      }
    }
  }

  return found.sort((a, b) => b.prominence - a.prominence).slice(0, maxPeaks);
}

export interface RenderJcampSpectrumResult {
  svg: string;
  points: JcampSpectrumPoint[];
  peaks: DetectedSpectralPeak[];
  effectiveYKind: "absorbance" | "transmittance" | "intensity";
  reverseX: boolean;
  xRange: [number, number] | null;
  yRange: [number, number] | null;
}

/**
 * Pure SVG plotter for JCAMP-DX XY absorbance/transmittance spectral data.
 */
export function renderJcampSpectrumSvg(
  spectrum: JcampSpectrumInput,
  options?: {
    theme?: "dark" | "light" | undefined;
    yMode?: JcampYDisplayMode | undefined;
    reverseX?: boolean | undefined;
    showPeaks?: boolean | undefined;
    width?: number | undefined;
    height?: number | undefined;
  },
): RenderJcampSpectrumResult {
  const width = options?.width ?? 760;
  const height = options?.height ?? 360;
  const isDark = (options?.theme ?? "dark") === "dark";
  const palette = getPalette(isDark ? "dark" : "light");
  const validPoints = spectrum.points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));

  const nativeKind = detectNativeYKind(spectrum);
  const yMode = options?.yMode ?? "native";
  const reverseX = shouldReverseJcampX(spectrum, options?.reverseX);

  if (validPoints.length === 0) {
    const emptySvg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" data-diagram="jcamp-spectrum" data-y-mode="${escapeHtml(yMode)}" data-reverse-x="${String(reverseX)}">` +
      `<rect width="${width}" height="${height}" fill="${palette.surfaceAlt}" rx="8" stroke="${palette.border}" stroke-width="1"/>` +
      `<text x="${width / 2}" y="${height / 2}" text-anchor="middle" font-family="system-ui,sans-serif" font-size="13" fill="${palette.muted}">No spectral XY data points provided</text>` +
      `</svg>`;
    return {
      svg: emptySvg,
      points: [],
      peaks: [],
      effectiveYKind:
        nativeKind === "absorbance" ? "absorbance" : nativeKind === "intensity" ? "intensity" : "transmittance",
      reverseX,
      xRange: null,
      yRange: null,
    };
  }

  const converted = convertSpectrumPoints(validPoints, nativeKind, yMode);
  const displayPoints = [...converted.points].sort((a, b) => a.x - b.x);
  const yLabel = converted.yUnits ?? spectrum.yUnits ?? "Intensity";
  const xLabel = spectrum.xUnits ?? "X";

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pt of displayPoints) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  if (minX === maxX) {
    minX -= 1;
    maxX += 1;
  }
  const stickPlot = spectrum.stickPlot === true;
  if (stickPlot) {
    minY = Math.min(0, minY);
  }
  const rawYSpan = maxY - minY || 1;
  const yLo = stickPlot ? minY : minY - rawYSpan * 0.08;
  const yHi = maxY + rawYSpan * 0.14;

  const padL = 68;
  const padR = 28;
  const padT = 46;
  const padB = 54;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const mapX = (x: number): number => {
    const frac = (x - minX) / (maxX - minX);
    return padL + (reverseX ? 1 - frac : frac) * plotW;
  };
  const mapY = (y: number): number => {
    const frac = (y - yLo) / (yHi - yLo);
    return padT + (1 - frac) * plotH;
  };

  const showPeaks = options?.showPeaks !== false;
  const peaks = showPeaks
    ? detectSpectralPeaks(displayPoints, converted.effectiveKind === "transmittance", spectrum.peaks)
    : [];

  const titleText = spectrum.title ?? spectrum.sampleName ?? "JCAMP-DX Spectrum";
  const subtitleText = [spectrum.dataType, reverseX ? "Reversed X" : "Ascending X", converted.effectiveKind]
    .filter(Boolean)
    .join(" · ");

  const svgParts: string[] = [];
  svgParts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" data-diagram="jcamp-spectrum" data-y-mode="${escapeHtml(converted.effectiveKind)}" data-reverse-x="${String(reverseX)}">`,
  );
  svgParts.push(`<rect width="${width}" height="${height}" fill="${palette.bg}" rx="8"/>`);
  svgParts.push(
    `<rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="${palette.surfaceAlt}" stroke="${palette.border}" stroke-width="1"/>`,
  );
  svgParts.push(
    `<text x="${padL}" y="25" font-family="system-ui,sans-serif" font-size="13.5" font-weight="700" fill="${palette.fg}">${escapeHtml(titleText)}</text>`,
  );
  svgParts.push(
    `<text x="${width - padR}" y="25" text-anchor="end" font-family="ui-monospace,monospace" font-size="10.5" fill="${palette.muted}">${escapeHtml(subtitleText)}</text>`,
  );

  // Grid & X ticks
  const xTicks = 6;
  for (let i = 0; i <= xTicks; i++) {
    const frac = i / xTicks;
    const xVal = reverseX ? maxX - frac * (maxX - minX) : minX + frac * (maxX - minX);
    const sx = padL + frac * plotW;
    svgParts.push(
      `<line x1="${sx.toFixed(1)}" y1="${padT}" x2="${sx.toFixed(1)}" y2="${padT + plotH}" stroke="${palette.border}" stroke-opacity="0.45" stroke-width="1"/>`,
    );
    svgParts.push(
      `<text x="${sx.toFixed(1)}" y="${padT + plotH + 18}" text-anchor="middle" font-family="ui-monospace,monospace" font-size="10" fill="${palette.muted}">${xVal.toFixed(maxX - minX < 25 ? 2 : 0)}</text>`,
    );
  }

  // Grid & Y ticks
  const yTicks = 5;
  for (let i = 0; i <= yTicks; i++) {
    const frac = i / yTicks;
    const yVal = yLo + frac * (yHi - yLo);
    const sy = padT + (1 - frac) * plotH;
    svgParts.push(
      `<line x1="${padL}" y1="${sy.toFixed(1)}" x2="${padL + plotW}" y2="${sy.toFixed(1)}" stroke="${palette.border}" stroke-opacity="0.45" stroke-width="1"/>`,
    );
    svgParts.push(
      `<text x="${padL - 8}" y="${(sy + 3.5).toFixed(1)}" text-anchor="end" font-family="ui-monospace,monospace" font-size="10" fill="${palette.muted}">${yVal.toFixed(2)}</text>`,
    );
  }

  // Axis labels
  svgParts.push(
    `<text x="${padL + plotW / 2}" y="${height - 12}" text-anchor="middle" font-family="system-ui,sans-serif" font-size="11" font-weight="600" fill="${palette.fg}">${escapeHtml(xLabel)}</text>`,
  );
  svgParts.push(
    `<text x="18" y="${padT + plotH / 2}" text-anchor="middle" font-family="system-ui,sans-serif" font-size="11" font-weight="600" fill="${palette.fg}" transform="rotate(-90 18 ${padT + plotH / 2})">${escapeHtml(yLabel)}</text>`,
  );

  // Trace
  if (stickPlot) {
    const yZero = mapY(0);
    for (const pt of displayPoints) {
      const sx = mapX(pt.x);
      const sy = mapY(pt.y);
      svgParts.push(
        `<line x1="${sx.toFixed(1)}" y1="${yZero.toFixed(1)}" x2="${sx.toFixed(1)}" y2="${sy.toFixed(1)}" stroke="${palette.accent}" stroke-width="2"/>`,
      );
    }
  } else {
    const polyPoints = displayPoints.map((pt) => `${mapX(pt.x).toFixed(1)},${mapY(pt.y).toFixed(1)}`).join(" ");
    svgParts.push(
      `<polyline fill="none" stroke="${palette.accent}" stroke-width="2" stroke-linejoin="round" points="${polyPoints}"/>`,
    );
  }

  // Peak annotations
  for (const pk of peaks) {
    const sx = mapX(pk.x);
    const sy = mapY(pk.y);
    const xText = pk.x >= 100 ? pk.x.toFixed(0) : pk.x.toFixed(2);
    const peakLabel = pk.label ? `${xText} (${pk.label})` : xText;
    const labelY = pk.kind === "minimum" ? Math.min(padT + plotH - 8, sy + 16) : Math.max(padT + 13, sy - 10);
    svgParts.push(
      `<circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="3.4" fill="${palette.amber}" stroke="${palette.bg}" stroke-width="1"/>`,
    );
    svgParts.push(
      `<text x="${sx.toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="middle" font-family="ui-monospace,monospace" font-size="9.5" font-weight="600" fill="${palette.amber}">${escapeHtml(peakLabel)}</text>`,
    );
  }

  svgParts.push("</svg>");
  return {
    svg: svgParts.join(""),
    points: displayPoints,
    peaks,
    effectiveYKind: converted.effectiveKind,
    reverseX,
    xRange: [minX, maxX],
    yRange: [minY, maxY],
  };
}

/**
 * Lightweight parser for JCAMP-DX XYDATA / PEAK TABLE documents.
 */
export function parseJcampXyData(rawText: string, fallbackTitle = "JCAMP-DX Spectrum"): JcampSpectrumInput {
  const lines = rawText.split(/\r?\n/);
  let title = fallbackTitle;
  let dataType: string | undefined;
  let xUnits = "1/CM";
  let yUnits = "ABSORBANCE";
  let xFactor = 1;
  let yFactor = 1;
  let firstX: number | undefined;
  let lastX: number | undefined;
  let inXyData = false;
  let inPeakTable = false;
  const xyRows: number[][] = [];
  const points: JcampSpectrumPoint[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith("##")) {
      inXyData = false;
      inPeakTable = false;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      const key = trimmed.slice(2, eqIdx).trim().toUpperCase();
      const val = trimmed.slice(eqIdx + 1).trim();

      if (key === "TITLE" && val) title = val;
      else if (key === "DATA TYPE" && val) dataType = val;
      else if (key === "XUNITS" && val) xUnits = val;
      else if (key === "YUNITS" && val) yUnits = val;
      else if (key === "XFACTOR") {
        const parsed = Number.parseFloat(val);
        if (Number.isFinite(parsed) && parsed !== 0) xFactor = parsed;
      } else if (key === "YFACTOR") {
        const parsed = Number.parseFloat(val);
        if (Number.isFinite(parsed) && parsed !== 0) yFactor = parsed;
      } else if (key === "FIRSTX") {
        const parsed = Number.parseFloat(val);
        if (Number.isFinite(parsed)) firstX = parsed;
      } else if (key === "LASTX") {
        const parsed = Number.parseFloat(val);
        if (Number.isFinite(parsed)) lastX = parsed;
      } else if (key === "XYDATA") {
        inXyData = true;
      } else if (key === "PEAK TABLE") {
        inPeakTable = true;
      }
      continue;
    }

    if (inPeakTable) {
      const pairs = trimmed.split(/[;\s]+/).filter(Boolean);
      for (const pair of pairs) {
        const parts = pair.split(",").map((s) => Number.parseFloat(s));
        if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
          points.push({ x: parts[0]! * xFactor, y: parts[1]! * yFactor });
        }
      }
      continue;
    }

    if (inXyData) {
      const nums = trimmed
        .split(/[\s,;]+/)
        .map((s) => Number.parseFloat(s))
        .filter((n) => Number.isFinite(n));
      if (nums.length >= 2) {
        xyRows.push(nums);
      }
    }
  }

  if (points.length === 0 && xyRows.length > 0) {
    const totalYCount = xyRows.reduce((acc, r) => acc + (r.length - 1), 0);
    const computedStep =
      firstX !== undefined && lastX !== undefined && totalYCount > 1 ? (lastX - firstX) / (totalYCount - 1) : undefined;

    for (let rIdx = 0; rIdx < xyRows.length; rIdx++) {
      const row = xyRows[rIdx]!;
      const rowStartX = row[0]! * xFactor;
      const nextRowStartX = rIdx + 1 < xyRows.length ? xyRows[rIdx + 1]![0]! * xFactor : undefined;
      const yVals = row.slice(1);
      const step =
        nextRowStartX !== undefined && yVals.length > 0
          ? (nextRowStartX - rowStartX) / yVals.length
          : (computedStep ?? 1);
      for (let i = 0; i < yVals.length; i++) {
        points.push({
          x: Number((rowStartX + i * step).toFixed(4)),
          y: Number((yVals[i]! * yFactor).toFixed(6)),
        });
      }
    }
  }

  return {
    title,
    dataType,
    xUnits,
    yUnits,
    points,
  };
}

function renderMetricsRow(cards: { label: string; value: string }[]): string {
  return (
    `<section class="metrics-row" aria-label="BioChem Studio Metrics">\n` +
    cards
      .map(
        (c) =>
          `  <div class="metric-card">` +
          `<div class="metric-label">${escapeHtml(c.label)}</div>` +
          `<div class="metric-value">${escapeHtml(c.value)}</div>` +
          `</div>`,
      )
      .join("\n") +
    `\n</section>`
  );
}

function renderDexpiModeBody(
  state: BioChemStudioDexpiState,
  theme: "dark" | "light",
): {
  metricsHtml: string;
  bodyHtml: string;
} {
  const result: DexpiPidDiagramResult = buildDexpiPidDiagram(state.model, {
    theme,
    showStreamTable: state.showStreamTable,
    showInlineOverlays: state.showInlineOverlays,
  });

  const metricsHtml = renderMetricsRow([
    { label: "Equipment Units", value: String(result.nodes.length) },
    { label: "Piping & Signal Lines", value: String(result.edges.length) },
    { label: "Live Streams", value: String(result.streamTable.length) },
  ]);

  const streamRows =
    result.streamTable.length > 0
      ? result.streamTable
          .map(
            (s) =>
              `<tr>` +
              `<td class="mono">${escapeHtml(s.streamId)}</td>` +
              `<td class="mono">${s.T !== undefined ? `${escapeHtml(s.T.toFixed(1))} ${escapeHtml(s.tUnit ?? "K")}` : "—"}</td>` +
              `<td class="mono">${s.P !== undefined ? `${escapeHtml(s.P.toFixed(2))} ${escapeHtml(s.pUnit ?? "bar")}` : "—"}</td>` +
              `<td class="mono">${s.molarFlow !== undefined ? `${escapeHtml(s.molarFlow.toFixed(2))} ${escapeHtml(s.flowUnit ?? "kmol/h")}` : "—"}</td>` +
              `<td class="mono">${s.vaporFraction !== undefined ? escapeHtml(s.vaporFraction.toFixed(3)) : "—"}</td>` +
              `</tr>`,
          )
          .join("\n          ")
      : `<tr><td colspan="5" class="empty-cell">No thermodynamic stream overlays attached.</td></tr>`;

  const bodyHtml =
    `<section class="section-card">\n` +
    `  <div class="section-head"><h2 class="section-title">DEXPI / ISA-5.1 P&amp;ID Schematic</h2><span class="sub-tag">${escapeHtml(result.title)}</span></div>\n` +
    `  <div class="diagram-stage" data-diagram="dexpi-pid">${result.svg}</div>\n` +
    `</section>\n` +
    `<section class="section-card">\n` +
    `  <h2 class="section-title">Thermodynamic Stream Table</h2>\n` +
    `  <table>\n` +
    `    <thead><tr><th>Stream</th><th>Temperature</th><th>Pressure</th><th>Molar Flow</th><th>Vapor Fraction</th></tr></thead>\n` +
    `    <tbody>\n          ${streamRows}\n    </tbody>\n` +
    `  </table>\n` +
    `</section>`;

  return { metricsHtml, bodyHtml };
}

function renderSbolSbgnModeBody(
  state: BioChemStudioSbolSbgnState,
  theme: "dark" | "light",
): {
  metricsHtml: string;
  bodyHtml: string;
  controlsHtml: string;
} {
  const subMode: SbolSbgnSubMode = state.subMode ?? "both";
  const showSbol = Boolean(state.construct) && subMode !== "sbgn";
  const showSbgn = Boolean(state.network) && subMode !== "sbol";

  const sbolResult: SbolVisualDiagramResult | undefined = showSbol
    ? buildSbolVisualDiagram(state.construct!, { theme })
    : undefined;
  const sbgnResult: SbgnProcessDiagramResult | undefined = showSbgn
    ? buildSbgnProcessDiagram(state.network!, { theme })
    : undefined;

  const cards: { label: string; value: string }[] = [];
  if (sbolResult) {
    cards.push({ label: "SBOL Genetic Parts", value: String(sbolResult.nodes.length) });
    cards.push({ label: "Regulatory Arcs", value: String(sbolResult.edges.length) });
  }
  if (sbgnResult) {
    const processCount = sbgnResult.nodes.filter((n) => n.kind === "process").length;
    const speciesCount = sbgnResult.nodes.length - processCount;
    cards.push({ label: "SBGN Species", value: String(speciesCount) });
    cards.push({ label: "SBGN Processes / Arcs", value: `${processCount} / ${sbgnResult.edges.length}` });
  }
  if (cards.length === 0) {
    cards.push({ label: "SBOL / SBGN", value: "Empty" });
  }

  const controlsHtml =
    state.construct && state.network
      ? `<div class="subcontrols" role="group" aria-label="Notation Filter">` +
        `<button type="button" class="pill-btn ${subMode === "both" ? "is-active" : ""}" data-sbol-submode="both">Combined (SBOL + SBGN)</button>` +
        `<button type="button" class="pill-btn ${subMode === "sbol" ? "is-active" : ""}" data-sbol-submode="sbol">SBOL Visual Only</button>` +
        `<button type="button" class="pill-btn ${subMode === "sbgn" ? "is-active" : ""}" data-sbol-submode="sbgn">SBGN-PD Only</button>` +
        `</div>`
      : "";

  const panels: string[] = [];
  if (sbolResult) {
    panels.push(
      `<section class="section-card">\n` +
        `  <div class="section-head"><h2 class="section-title">SBOL Visual 5&apos; → 3&apos; Genetic Construct</h2><span class="sub-tag">${escapeHtml(sbolResult.title)}</span></div>\n` +
        `  <div class="diagram-stage" data-diagram="sbol-visual">${sbolResult.svg}</div>\n` +
        `</section>`,
    );
  }
  if (sbgnResult) {
    panels.push(
      `<section class="section-card">\n` +
        `  <div class="section-head"><h2 class="section-title">SBGN Process Description Network</h2><span class="sub-tag">${escapeHtml(sbgnResult.title)}</span></div>\n` +
        `  <div class="diagram-stage" data-diagram="sbgn-process">${sbgnResult.svg}</div>\n` +
        `</section>`,
    );
  }
  if (panels.length === 0) {
    panels.push(
      `<section class="section-card"><div class="empty-cell">No SBOL construct or SBGN process network provided.</div></section>`,
    );
  }

  return {
    metricsHtml: renderMetricsRow(cards),
    bodyHtml: panels.join("\n"),
    controlsHtml,
  };
}

function renderMetabolicFluxModeBody(
  state: BioChemStudioMetabolicState,
  theme: "dark" | "light",
): {
  metricsHtml: string;
  bodyHtml: string;
} {
  const result: MetabolicFluxDiagramResult = buildMetabolicFluxDiagram(state.network, state.fluxes, {
    theme,
    fluxUnit: state.fluxUnit,
    maxFlux: state.maxFlux,
  });

  const reactionNodes = result.nodes.filter((n) => n.kind === "reaction");
  const metaboliteCount = result.nodes.length - reactionNodes.length;
  const reversedCount = reactionNodes.filter((n) => (n.flux ?? 0) < 0).length;

  const metricsHtml = renderMetricsRow([
    { label: "Metabolites", value: String(metaboliteCount) },
    { label: "Reactions", value: String(reactionNodes.length) },
    { label: "Peak |Flux|", value: `${result.maxAbsFlux.toFixed(2)} ${result.fluxUnit}` },
    { label: "Reversed Fluxes", value: String(reversedCount) },
  ]);

  const rxnRows =
    reactionNodes.length > 0
      ? reactionNodes
          .map((rxn) => {
            const flux = rxn.flux ?? 0;
            const status = Math.abs(flux) <= 1e-9 ? "INACTIVE" : flux < 0 ? "REVERSE" : "FORWARD";
            const badgeCls =
              status === "FORWARD" ? "status-pass" : status === "REVERSE" ? "status-marginal" : "status-neutral";
            return (
              `<tr>` +
              `<td class="mono">${escapeHtml(rxn.id)}</td>` +
              `<td>${escapeHtml(rxn.label)}</td>` +
              `<td class="mono">${escapeHtml(`${flux >= 0 ? "+" : ""}${flux.toFixed(3)} ${result.fluxUnit}`)}</td>` +
              `<td class="mono">${rxn.geneReactionRule ? escapeHtml(rxn.geneReactionRule) : "—"}</td>` +
              `<td><span class="status-badge ${badgeCls}">${status}</span></td>` +
              `</tr>`
            );
          })
          .join("\n          ")
      : `<tr><td colspan="5" class="empty-cell">No metabolic reactions defined.</td></tr>`;

  const bodyHtml =
    `<section class="section-card">\n` +
    `  <div class="section-head"><h2 class="section-title">Escher Metabolic Flux Map</h2><span class="sub-tag">${escapeHtml(result.title)}</span></div>\n` +
    `  <div class="diagram-stage" data-diagram="metabolic-flux">${result.svg}</div>\n` +
    `</section>\n` +
    `<section class="section-card">\n` +
    `  <h2 class="section-title">Reaction Flux Vector (${escapeHtml(result.fluxUnit)})</h2>\n` +
    `  <table>\n` +
    `    <thead><tr><th>Reaction ID</th><th>Name</th><th>Flux</th><th>GPR Rule</th><th>Direction</th></tr></thead>\n` +
    `    <tbody>\n          ${rxnRows}\n    </tbody>\n` +
    `  </table>\n` +
    `</section>`;

  return { metricsHtml, bodyHtml };
}

function renderJcampModeBody(
  state: BioChemStudioJcampState,
  theme: "dark" | "light",
): {
  metricsHtml: string;
  bodyHtml: string;
  controlsHtml: string;
} {
  const yMode: JcampYDisplayMode = state.yMode ?? "native";
  const result = renderJcampSpectrumSvg(state.spectrum, {
    theme,
    yMode,
    reverseX: state.reverseX,
    showPeaks: state.showPeaks,
  });

  const xUnit = state.spectrum.xUnits ?? "cm^-1";
  const xRangeText = result.xRange ? `${result.xRange[0].toFixed(1)} .. ${result.xRange[1].toFixed(1)} ${xUnit}` : "—";
  const yRangeText = result.yRange ? `${result.yRange[0].toFixed(3)} .. ${result.yRange[1].toFixed(3)}` : "—";

  const metricsHtml = renderMetricsRow([
    { label: "Data Points", value: String(result.points.length) },
    { label: "X Range", value: xRangeText },
    { label: "Y Display Mode", value: result.effectiveYKind.toUpperCase() },
    { label: "Y Span / Peaks", value: `${yRangeText} · ${result.peaks.length} peaks` },
  ]);

  const controlsHtml =
    `<div class="subcontrols" role="group" aria-label="Spectrum Y-Axis Mode">\n` +
    `  <button type="button" class="pill-btn ${yMode === "native" ? "is-active" : ""}" data-jcamp-ymode="native">Native Y</button>\n` +
    `  <button type="button" class="pill-btn ${yMode === "absorbance" ? "is-active" : ""}" data-jcamp-ymode="absorbance">Absorbance (AU)</button>\n` +
    `  <button type="button" class="pill-btn ${yMode === "transmittance" ? "is-active" : ""}" data-jcamp-ymode="transmittance">Transmittance</button>\n` +
    `  <button type="button" class="pill-btn ${result.reverseX ? "is-active" : ""}" data-jcamp-reverse="${String(!result.reverseX)}">Reverse X: ${result.reverseX ? "ON" : "OFF"}</button>\n` +
    `</div>`;

  const peakRows =
    result.peaks.length > 0
      ? result.peaks
          .map(
            (pk) =>
              `<tr>` +
              `<td class="mono">${escapeHtml(pk.x.toFixed(2))} ${escapeHtml(xUnit)}</td>` +
              `<td class="mono">${escapeHtml(pk.y.toFixed(4))}</td>` +
              `<td>${pk.label ? escapeHtml(pk.label) : escapeHtml(pk.kind === "minimum" ? "Transmittance Trough" : "Absorption Peak")}</td>` +
              `</tr>`,
          )
          .join("\n          ")
      : `<tr><td colspan="3" class="empty-cell">No spectral peaks detected above prominence threshold.</td></tr>`;

  const bodyHtml =
    `<section class="section-card">\n` +
    `  <div class="section-head"><h2 class="section-title">JCAMP-DX Optical Spectrum</h2><span class="sub-tag">${escapeHtml(state.spectrum.sampleName ?? state.spectrum.title ?? "Spectrum")}</span></div>\n` +
    `  <div class="diagram-stage" data-diagram="jcamp-spectrum-stage">${result.svg}</div>\n` +
    `</section>\n` +
    `<section class="section-card">\n` +
    `  <h2 class="section-title">Detected Spectral Peaks</h2>\n` +
    `  <table>\n` +
    `    <thead><tr><th>Position (${escapeHtml(xUnit)})</th><th>Intensity (${escapeHtml(result.effectiveYKind)})</th><th>Assignment / Feature</th></tr></thead>\n` +
    `    <tbody>\n          ${peakRows}\n    </tbody>\n` +
    `  </table>\n` +
    `</section>`;

  return { metricsHtml, bodyHtml, controlsHtml };
}

/**
 * Pure headless HTML renderer for the BioChem Studio Webview Panel.
 * Supports all 4 live modes (`dexpi-pid`, `sbol-sbgn`, `metabolic-flux`, `jcamp-spectrum`)
 * without requiring a VS Code extension host.
 */
export function renderBioChemStudioHtml(state: BioChemStudioState): string {
  const theme: "dark" | "light" = state.theme === "light" ? "light" : "dark";
  const palette = getPalette(theme);
  const nonce = sanitizeNonce(state.nonce);
  const cspSource = state.cspSource ? `${state.cspSource} ` : "";
  const modeMeta = getModeMetadata(state.mode);

  let defaultTitle = "BioChem Studio";
  let metricsHtml = "";
  let controlsHtml = "";
  let bodyHtml = "";

  if (state.mode === "dexpi-pid") {
    defaultTitle = state.model.title ?? "DEXPI / ISA-5.1 P&ID";
    const rendered = renderDexpiModeBody(state, theme);
    metricsHtml = rendered.metricsHtml;
    bodyHtml = rendered.bodyHtml;
  } else if (state.mode === "sbol-sbgn") {
    defaultTitle =
      state.construct?.title ??
      state.construct?.name ??
      state.network?.title ??
      state.network?.name ??
      "SBOL Visual & SBGN-PD";
    const rendered = renderSbolSbgnModeBody(state, theme);
    metricsHtml = rendered.metricsHtml;
    controlsHtml = rendered.controlsHtml;
    bodyHtml = rendered.bodyHtml;
  } else if (state.mode === "metabolic-flux") {
    defaultTitle = state.network.title ?? state.network.name ?? "Metabolic Flux Map";
    const rendered = renderMetabolicFluxModeBody(state, theme);
    metricsHtml = rendered.metricsHtml;
    bodyHtml = rendered.bodyHtml;
  } else {
    defaultTitle = state.spectrum.title ?? state.spectrum.sampleName ?? "JCAMP-DX Spectrum";
    const rendered = renderJcampModeBody(state, theme);
    metricsHtml = rendered.metricsHtml;
    controlsHtml = rendered.controlsHtml;
    bodyHtml = rendered.bodyHtml;
  }

  const pageTitle = state.title ?? defaultTitle;
  const subtitle = state.subtitle ?? modeMeta.description;

  const modes: BioChemStudioMode[] = ["dexpi-pid", "sbol-sbgn", "metabolic-flux", "jcamp-spectrum"];
  const modeTabsHtml = modes
    .map((m) => {
      const meta = getModeMetadata(m);
      const active = m === state.mode;
      return (
        `<button type="button" class="mode-tab ${active ? "is-active" : ""}" data-mode-tab="${m}" aria-selected="${String(active)}">` +
        `${escapeHtml(meta.label)}` +
        `</button>`
      );
    })
    .join("\n        ");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource}data: blob:; style-src ${cspSource}'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(pageTitle)} — BioChem Studio</title>
  <style>
    :root { color-scheme: ${theme}; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 18px 22px;
      background: ${palette.bg};
      color: ${palette.fg};
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 13px;
      line-height: 1.45;
    }
    .studio-header {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 14px;
      margin-bottom: 14px;
      border-bottom: 1px solid ${palette.border};
    }
    .studio-title {
      margin: 0 0 4px;
      font-size: 18px;
      font-weight: 700;
    }
    .studio-subtitle {
      color: ${palette.muted};
      font-size: 12px;
    }
    .header-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    .mode-badge {
      display: inline-block;
      padding: 3px 10px;
      border-radius: 999px;
      background: ${palette.accentSoft};
      color: ${palette.accent};
      border: 1px solid ${palette.accent};
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.02em;
    }
    .standard-pill {
      display: inline-block;
      padding: 3px 9px;
      border-radius: 6px;
      background: ${palette.surface};
      border: 1px solid ${palette.border};
      color: ${palette.muted};
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 11px;
    }
    .mode-tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 14px;
    }
    .mode-tab, .pill-btn {
      appearance: none;
      background: ${palette.surface};
      color: ${palette.muted};
      border: 1px solid ${palette.border};
      border-radius: 7px;
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .mode-tab.is-active, .pill-btn.is-active {
      background: ${palette.accentSoft};
      color: ${palette.accent};
      border-color: ${palette.accent};
    }
    .subcontrols {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 14px;
    }
    .metrics-row {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin-bottom: 16px;
    }
    .metric-card {
      background: ${palette.surface};
      border: 1px solid ${palette.border};
      border-radius: 8px;
      padding: 10px 14px;
      min-width: 140px;
    }
    .metric-label {
      font-size: 10.5px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: ${palette.muted};
      margin-bottom: 3px;
    }
    .metric-value {
      font-size: 14.5px;
      font-weight: 700;
    }
    .section-card {
      background: ${palette.surface};
      border: 1px solid ${palette.border};
      border-radius: 10px;
      padding: 14px 16px;
      margin-bottom: 16px;
    }
    .section-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 10px;
    }
    .section-title {
      font-size: 13px;
      font-weight: 700;
      margin: 0 0 10px;
    }
    .section-head .section-title { margin-bottom: 0; }
    .sub-tag {
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 11px;
      color: ${palette.muted};
    }
    .diagram-stage {
      overflow-x: auto;
      border-radius: 6px;
    }
    .diagram-stage svg {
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
      padding: 8px 10px;
      border-bottom: 1px solid ${palette.border};
    }
    th {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: ${palette.muted};
      font-weight: 600;
    }
    tbody tr:last-child td { border-bottom: none; }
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
      background: rgba(16, 185, 129, 0.16);
      color: ${palette.emerald};
      border: 1px solid rgba(16, 185, 129, 0.45);
    }
    .status-marginal {
      background: rgba(245, 158, 11, 0.16);
      color: ${palette.amber};
      border: 1px solid rgba(245, 158, 11, 0.45);
    }
    .status-neutral {
      background: rgba(148, 163, 184, 0.16);
      color: ${palette.muted};
      border: 1px solid rgba(148, 163, 184, 0.4);
    }
    .empty-cell {
      text-align: center;
      color: ${palette.muted};
      padding: 16px;
      font-style: italic;
    }
  </style>
</head>
<body class="biochem-studio theme-${theme}" data-mode="${escapeHtml(state.mode)}" data-standard="${escapeHtml(modeMeta.standard)}">
  <header class="studio-header">
    <div>
      <h1 class="studio-title">${escapeHtml(pageTitle)}</h1>
      <div class="studio-subtitle">${escapeHtml(subtitle)}</div>
    </div>
    <div class="header-meta">
      <span class="standard-pill" data-mode-standard="${escapeHtml(modeMeta.standard)}">${escapeHtml(modeMeta.standard)}</span>
      <span class="mode-badge" data-mode-badge="${escapeHtml(state.mode)}">${escapeHtml(modeMeta.label)}</span>
    </div>
  </header>

  <nav class="mode-tabs" aria-label="BioChem Studio Modes">
        ${modeTabsHtml}
  </nav>

  ${controlsHtml}
  ${metricsHtml}
  <main class="studio-content">
    ${bodyHtml}
  </main>

  <script nonce="${nonce}">
    (function () {
      var vscode = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null;
      if (!vscode) return;
      document.addEventListener("click", function (ev) {
        var target = ev.target && ev.target.closest ? ev.target.closest("button") : null;
        if (!target) return;
        var mode = target.getAttribute("data-mode-tab");
        if (mode) {
          vscode.postMessage({ command: "setMode", mode: mode });
          return;
        }
        var subMode = target.getAttribute("data-sbol-submode");
        if (subMode) {
          vscode.postMessage({ command: "setSbolSbgnSubMode", subMode: subMode });
          return;
        }
        var yMode = target.getAttribute("data-jcamp-ymode");
        if (yMode) {
          vscode.postMessage({ command: "setJcampYMode", yMode: yMode });
          return;
        }
        var rev = target.getAttribute("data-jcamp-reverse");
        if (rev !== null) {
          vscode.postMessage({ command: "toggleReverseX", reverseX: rev === "true" });
        }
      });
    })();
  </script>
</body>
</html>`;
}

function resolveColorTheme(): "dark" | "light" {
  const kind = vscode.window.activeColorTheme?.kind;
  return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight ? "light" : "dark";
}

function createSampleDexpiModel(): DexpiPidModel {
  return {
    title: "Bioreactor & Solvent Recovery P&ID",
    equipment: [
      { id: "P-101", tag: "P-101", name: "Feed Pump", kind: "Pump" },
      { id: "HX-101", tag: "HX-101", name: "Preheater", kind: "HeatExchanger" },
      { id: "R-201", tag: "R-201", name: "CSTR Bioreactor", kind: "Reactor" },
      { id: "TIC-201", tag: "TIC-201", name: "Temp Controller", kind: "InstrumentBubble", setpoint: "310 K" },
      { id: "C-301", tag: "C-301", name: "Product Column", kind: "DistillationColumn" },
    ],
    piping: [
      {
        id: "L-101",
        from: "P-101",
        to: "HX-101",
        lineNumber: "S-101",
        T: 298.15,
        P: 2.4,
        molarFlow: 42.5,
        vaporFraction: 0.0,
      },
      {
        id: "L-102",
        from: "HX-101",
        to: "R-201",
        lineNumber: "S-102",
        T: 310.0,
        P: 2.1,
        molarFlow: 42.5,
        vaporFraction: 0.0,
      },
      {
        id: "L-103",
        from: "R-201",
        to: "C-301",
        lineNumber: "S-103",
        T: 345.0,
        P: 1.5,
        molarFlow: 41.2,
        vaporFraction: 0.35,
      },
      { id: "SIG-201", from: "TIC-201", to: "R-201", kind: "instrument", label: "4-20 mA" },
    ],
  };
}

function createSampleSbolConstruct(): SbolConstructInput {
  return {
    title: "LacI / TetR Genetic Toggle Cassette",
    parts: [
      { id: "pTet", label: "pTet", role: "promoter" },
      { id: "rbs1", label: "B0034", role: "rbs" },
      { id: "lacI", label: "LacI", role: "cds" },
      { id: "term1", label: "B0015", role: "terminator" },
      { id: "pLac", label: "pLac", role: "promoter" },
      { id: "gfp", label: "sfGFP", role: "cds" },
    ],
    regulations: [{ from: "lacI", to: "pLac", type: "repression", label: "Represses" }],
  };
}

function createSampleSbgnNetwork(): SbgnNetworkInput {
  return {
    title: "Enzymatic Michaelis-Menten Reaction",
    species: [
      { id: "S", label: "Substrate", kind: "simple_chemical" },
      { id: "E", label: "Enzyme", kind: "macromolecule", stateVariable: "active" },
      { id: "P", label: "Product", kind: "simple_chemical" },
    ],
    processes: [
      {
        id: "rxn1",
        label: "k_cat",
        reactants: ["S"],
        products: ["P"],
        modifiers: [{ species: "E", kind: "catalysis" }],
      },
    ],
  };
}

function createSampleMetabolicData(): { network: MetabolicNetworkInput; fluxes: MetabolicFluxMap } {
  return {
    network: {
      title: "Central Carbon Glycolysis Pathway",
      metabolites: [
        { id: "glc", label: "Glucose" },
        { id: "g6p", label: "G6P" },
        { id: "f6p", label: "F6P" },
        { id: "pyr", label: "Pyruvate" },
      ],
      reactions: [
        { id: "HEX1", label: "Hexokinase", geneReactionRule: "hxk1", reactants: ["glc"], products: ["g6p"] },
        { id: "PGI", label: "PGI", geneReactionRule: "pgi1", reversible: true, reactants: ["g6p"], products: ["f6p"] },
        { id: "PYK", label: "Pyruvate Kinase", geneReactionRule: "pykF", reactants: ["f6p"], products: ["pyr"] },
      ],
    },
    fluxes: {
      HEX1: 10.0,
      PGI: -3.2,
      PYK: 14.5,
    },
  };
}

function createSampleJcampSpectrum(): JcampSpectrumInput {
  return {
    title: "Ethanol Vapor FT-IR Spectrum",
    sampleName: "Ethanol (C2H5OH)",
    dataType: "INFRARED SPECTRUM",
    xUnits: "1/CM",
    yUnits: "ABSORBANCE",
    yKind: "absorbance",
    points: [
      { x: 3800, y: 0.03 },
      { x: 3600, y: 0.06 },
      { x: 3350, y: 0.88 },
      { x: 3150, y: 0.14 },
      { x: 2970, y: 0.72 },
      { x: 2800, y: 0.08 },
      { x: 1750, y: 0.05 },
      { x: 1450, y: 0.42 },
      { x: 1050, y: 0.94 },
      { x: 880, y: 0.31 },
      { x: 650, y: 0.05 },
    ],
  };
}

function isBioChemStudioState(val: unknown): val is BioChemStudioState {
  if (!val || typeof val !== "object") return false;
  const candidate = val as { mode?: unknown };
  return (
    candidate.mode === "dexpi-pid" ||
    candidate.mode === "sbol-sbgn" ||
    candidate.mode === "metabolic-flux" ||
    candidate.mode === "jcamp-spectrum"
  );
}

function inferStateFromDocument(
  doc: vscode.TextDocument,
  fallbackMode: BioChemStudioMode,
  theme: "dark" | "light",
): BioChemStudioState {
  const fileName = doc.uri.path.split("/").pop() ?? "Untitled";
  const lower = fileName.toLowerCase();
  const lang = doc.languageId.toLowerCase();
  const text = doc.getText();

  if (lower.endsWith(".json")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isBioChemStudioState(parsed)) {
        return { ...parsed, theme: parsed.theme ?? theme };
      }
    } catch {
      // Fall through to dialect inference
    }
  }

  if (
    lang === "jcamp-dx" ||
    lower.endsWith(".jdx") ||
    lower.endsWith(".dx") ||
    lower.endsWith(".jcamp") ||
    text.includes("##XYDATA") ||
    text.includes("##JCAMP-DX")
  ) {
    const parsedSpectrum = parseJcampXyData(text, fileName);
    return {
      mode: "jcamp-spectrum",
      title: parsedSpectrum.title ?? fileName,
      theme,
      spectrum: parsedSpectrum.points.length > 0 ? parsedSpectrum : createSampleJcampSpectrum(),
    };
  }

  if (lang === "sbol" || lower.endsWith(".sbol") || text.includes("sbol:")) {
    return {
      mode: "sbol-sbgn",
      title: fileName,
      theme,
      subMode: "both",
      construct: createSampleSbolConstruct(),
      network: createSampleSbgnNetwork(),
    };
  }

  if (lang === "sbml" || lang === "antimony" || lower.endsWith(".sbml") || lower.endsWith(".ant")) {
    const sample = createSampleMetabolicData();
    return {
      mode: "metabolic-flux",
      title: fileName,
      theme,
      network: sample.network,
      fluxes: sample.fluxes,
    };
  }

  if (lower.endsWith(".dexpi") || lower.endsWith(".pid") || text.includes("DEXPI")) {
    return {
      mode: "dexpi-pid",
      title: fileName,
      theme,
      model: createSampleDexpiModel(),
    };
  }

  return buildDefaultStateForMode(fallbackMode, theme);
}

function buildDefaultStateForMode(mode: BioChemStudioMode, theme: "dark" | "light"): BioChemStudioState {
  switch (mode) {
    case "dexpi-pid":
      return { mode: "dexpi-pid", theme, model: createSampleDexpiModel() };
    case "sbol-sbgn":
      return {
        mode: "sbol-sbgn",
        theme,
        subMode: "both",
        construct: createSampleSbolConstruct(),
        network: createSampleSbgnNetwork(),
      };
    case "metabolic-flux": {
      const sample = createSampleMetabolicData();
      return { mode: "metabolic-flux", theme, network: sample.network, fluxes: sample.fluxes };
    }
    case "jcamp-spectrum":
      return { mode: "jcamp-spectrum", theme, spectrum: createSampleJcampSpectrum() };
  }
}

/**
 * Interactive BioChem Studio Webview Panel supporting DEXPI P&ID, SBOL Visual / SBGN-PD,
 * Metabolic Flux Maps, and JCAMP-DX Optical Spectra.
 */
export class BioChemStudioPanel extends BaseWebviewPanel {
  public static currentPanel: BioChemStudioPanel | undefined;
  public static readonly viewType = "modelscript.biochemStudio";

  private readonly _client?: LanguageClient | undefined;
  public targetUri: string | undefined;
  private _mode: BioChemStudioMode = "dexpi-pid";
  private _sbolSubMode: SbolSbgnSubMode = "both";
  private _jcampYMode: JcampYDisplayMode = "native";
  private _jcampReverseX: boolean | undefined;
  private _explicitState: BioChemStudioState | undefined;

  public static createOrShow(
    extensionUri: vscode.Uri,
    client?: LanguageClient,
    targetUri?: string,
    initialState?: BioChemStudioState,
  ): void {
    const activeEditorDoc = vscode.window.activeTextEditor?.document;
    const resolvedUri =
      targetUri ??
      (activeEditorDoc && activeEditorDoc.uri.scheme !== "output" ? activeEditorDoc.uri.toString() : undefined);

    const column = vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;

    if (BioChemStudioPanel.currentPanel) {
      if (resolvedUri) {
        BioChemStudioPanel.currentPanel.targetUri = resolvedUri;
      }
      if (initialState) {
        BioChemStudioPanel.currentPanel._explicitState = initialState;
        BioChemStudioPanel.currentPanel._mode = initialState.mode;
      }
      BioChemStudioPanel.currentPanel._panel.reveal(column);
      void BioChemStudioPanel.currentPanel.update();
      return;
    }

    const panel = vscode.window.createWebviewPanel(BioChemStudioPanel.viewType, "BioChem Studio", column, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
    });

    BioChemStudioPanel.currentPanel = new BioChemStudioPanel(panel, extensionUri, client, resolvedUri, initialState);
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    client?: LanguageClient,
    targetUri?: string,
    initialState?: BioChemStudioState,
  ) {
    super(panel, extensionUri);
    this._client = client;
    this.targetUri = targetUri;
    this._explicitState = initialState;
    if (initialState) {
      this._mode = initialState.mode;
    }
    void this._client;

    this._panel.webview.onDidReceiveMessage(
      async (msg: {
        command: string;
        mode?: BioChemStudioMode;
        subMode?: SbolSbgnSubMode;
        yMode?: JcampYDisplayMode;
        reverseX?: boolean;
      }) => {
        if (
          msg.command === "setMode" &&
          (msg.mode === "dexpi-pid" ||
            msg.mode === "sbol-sbgn" ||
            msg.mode === "metabolic-flux" ||
            msg.mode === "jcamp-spectrum")
        ) {
          this._mode = msg.mode;
          this._explicitState = undefined;
          await this.update();
        } else if (
          msg.command === "setSbolSbgnSubMode" &&
          (msg.subMode === "both" || msg.subMode === "sbol" || msg.subMode === "sbgn")
        ) {
          this._sbolSubMode = msg.subMode;
          await this.update();
        } else if (
          msg.command === "setJcampYMode" &&
          (msg.yMode === "native" || msg.yMode === "absorbance" || msg.yMode === "transmittance")
        ) {
          this._jcampYMode = msg.yMode;
          await this.update();
        } else if (msg.command === "toggleReverseX" && typeof msg.reverseX === "boolean") {
          this._jcampReverseX = msg.reverseX;
          await this.update();
        }
      },
      null,
      this._disposables,
    );

    if (typeof vscode.window.onDidChangeActiveTextEditor === "function") {
      this._disposables.push(
        vscode.window.onDidChangeActiveTextEditor((editor) => {
          if (editor?.document && editor.document.uri.scheme !== "output") {
            this.targetUri = editor.document.uri.toString();
            this._explicitState = undefined;
            void this.update();
          }
        }),
      );
    }

    if (typeof vscode.workspace.onDidChangeTextDocument === "function") {
      this._disposables.push(
        vscode.workspace.onDidChangeTextDocument((ev) => {
          if (this.targetUri && ev.document.uri.toString() === this.targetUri) {
            this._explicitState = undefined;
            void this.update();
          }
        }),
      );
    }

    if (typeof vscode.window.onDidChangeActiveColorTheme === "function") {
      this._disposables.push(
        vscode.window.onDidChangeActiveColorTheme(() => {
          void this.update();
        }),
      );
    }

    void this.update();
  }

  public setState(state: BioChemStudioState): void {
    this._explicitState = state;
    this._mode = state.mode;
    void this.update();
  }

  public async update(): Promise<void> {
    const theme = resolveColorTheme();
    let state: BioChemStudioState;

    if (this._explicitState) {
      state = { ...this._explicitState, theme: this._explicitState.theme ?? theme };
    } else if (this.targetUri) {
      const openDoc = (vscode.workspace.textDocuments ?? []).find((d) => d.uri.toString() === this.targetUri);
      if (openDoc) {
        state = inferStateFromDocument(openDoc, this._mode, theme);
        this._mode = state.mode;
      } else {
        try {
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(this.targetUri));
          state = inferStateFromDocument(doc, this._mode, theme);
          this._mode = state.mode;
        } catch {
          state = buildDefaultStateForMode(this._mode, theme);
        }
      }
    } else {
      state = buildDefaultStateForMode(this._mode, theme);
    }

    if (state.mode === "sbol-sbgn") {
      state = { ...state, subMode: state.subMode ?? this._sbolSubMode };
    } else if (state.mode === "jcamp-spectrum") {
      state = {
        ...state,
        yMode: state.yMode ?? this._jcampYMode,
        reverseX: state.reverseX ?? this._jcampReverseX,
      };
    }

    this._panel.webview.html = renderBioChemStudioHtml({
      ...state,
      cspSource: this._panel.webview.cspSource,
    });
  }

  public override dispose(): void {
    BioChemStudioPanel.currentPanel = undefined;
    super.dispose();
  }
}
