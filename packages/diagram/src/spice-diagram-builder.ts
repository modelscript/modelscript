// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/diagram — SPICE Analog & Mixed-Signal Circuit Schematic Builder.
 *
 * Translates SPICE netlists (.cir, .sp, .spice) into:
 * 1. Interactive AntV X6 graph model with IEEE Std 315 vector symbols, electrical terminal ports, and ladder-routed nets.
 * 2. Standalone, IEEE/IEC-standard vector SVG schematics with electronic glyphs (R, C, L, D, BJT, MOSFET, Sources, Ground).
 */

import {
  bjtGlyph,
  capacitorGlyph,
  currentSourceGlyph,
  diodeGlyph,
  groundGlyph,
  inductorGlyph,
  markupToSvg,
  mosfetGlyph,
  resistorGlyph,
  voltageSourceGlyph,
} from "./glyphs.js";
import { computeSolderDots, type EdgePath } from "./solder-dots.js";

export interface SpiceWaveformLike {
  kind: string;
  vo?: number | undefined;
  va?: number | undefined;
  v1?: number | undefined;
  v2?: number | undefined;
  freq?: number | undefined;
  fc?: number | undefined;
  per?: number | undefined;
  params?: Record<string, number> | undefined;
}

export interface SpiceSourceSpecLike {
  dc?: number | undefined;
  acMag?: number | undefined;
  acPhase?: number | undefined;
  waveform?: SpiceWaveformLike | undefined;
}

export interface SpiceComponentLike {
  name: string;
  kind: string; // "R" | "C" | "L" | "D" | "Q" | "M" | "V" | "I" | "X" | etc.
  nodes: string[];
  value?: number | undefined;
  model?: string | undefined;
  subcktName?: string | undefined;
  sourceSpec?: SpiceSourceSpecLike | undefined;
  params?: Map<string, number | string> | Record<string, number | string> | undefined;
}

export interface SpiceCircuitLike {
  title?: string | undefined;
  components: SpiceComponentLike[];
  subcircuits?: unknown[] | Map<string, unknown> | undefined;
}

export interface SpiceDiagramPort {
  id: string;
  group?: string | undefined;
  args?: { x?: number | undefined; y?: number | undefined } | undefined;
  attrs?: Record<string, unknown> | undefined;
}

export interface SpiceDiagramCell {
  id: string;
  shape: string;
  x?: number | undefined;
  y?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  label?: string | undefined;
  markup?: unknown;
  source?: { cell: string; port?: string } | { x: number; y: number } | undefined;
  target?: { cell: string; port?: string } | { x: number; y: number } | undefined;
  vertices?: { x: number; y: number }[] | undefined;
  ports?: { groups?: Record<string, unknown>; items: SpiceDiagramPort[] } | undefined;
  attrs?: Record<string, unknown> | undefined;
  properties?: Record<string, unknown> | undefined;
  data?: Record<string, unknown> | undefined;
}

export interface SpiceDiagramGraph {
  title: string;
  cells: SpiceDiagramCell[];
}

/**
 * Format component electrical engineering value with metric prefix.
 */
export function formatSpiceValue(val: number | undefined, kind: string): string {
  if (val === undefined || isNaN(val)) return "";
  const abs = Math.abs(val);
  const unit =
    kind === "R" ? "Ω" : kind === "C" ? "F" : kind === "L" ? "H" : kind === "V" ? "V" : kind === "I" ? "A" : "";

  if (abs >= 1e6) return `${(val / 1e6).toPrecision(3)}M${unit}`;
  if (abs >= 1e3) return `${(val / 1e3).toPrecision(3)}k${unit}`;
  if (abs >= 1) return `${val.toPrecision(3)}${unit}`;
  if (abs >= 1e-3) return `${(val * 1e3).toPrecision(3)}m${unit}`;
  if (abs >= 1e-6) return `${(val * 1e6).toPrecision(3)}µ${unit}`;
  if (abs >= 1e-9) return `${(val * 1e9).toPrecision(3)}n${unit}`;
  if (abs >= 1e-12) return `${(val * 1e12).toPrecision(3)}p${unit}`;
  return `${val}${unit}`;
}

function formatCompactMetric(val: number | undefined, unit: string): string {
  if (val === undefined || !Number.isFinite(val)) return "";
  const abs = Math.abs(val);
  const fmt = (n: number) => {
    const s = n.toPrecision(3);
    return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
  };
  if (abs === 0) return `0${unit}`;
  if (abs >= 1e6) return `${fmt(val / 1e6)}M${unit}`;
  if (abs >= 1e3) return `${fmt(val / 1e3)}k${unit}`;
  if (abs >= 1) return `${fmt(val)}${unit}`;
  if (abs >= 1e-3) return `${fmt(val * 1e3)}m${unit}`;
  if (abs >= 1e-6) return `${fmt(val * 1e6)}µ${unit}`;
  if (abs >= 1e-9) return `${fmt(val * 1e9)}n${unit}`;
  if (abs >= 1e-12) return `${fmt(val * 1e12)}p${unit}`;
  return `${val}${unit}`;
}

/**
 * Formats a SPICE component's display value, including source waveforms and model names.
 */
export function formatSpiceComponentValue(comp: SpiceComponentLike): string {
  if (comp.value !== undefined && !isNaN(comp.value)) {
    return formatSpiceValue(comp.value, comp.kind);
  }
  const spec = comp.sourceSpec;
  if (spec) {
    const unit = comp.kind === "I" ? "A" : "V";
    if (spec.waveform) {
      const wf = spec.waveform;
      const wKind = wf.kind.toUpperCase();
      if (wKind === "SINE" || wKind === "SIN") {
        const amp = wf.va ?? wf.params?.["va"];
        const freq = wf.freq ?? wf.params?.["freq"];
        const parts = ["SIN"];
        if (amp !== undefined) parts.push(formatCompactMetric(amp, unit));
        if (freq !== undefined) parts.push(formatCompactMetric(freq, "Hz"));
        return parts.join(" ");
      }
      if (wKind === "PULSE") {
        const v2 = wf.v2 ?? wf.params?.["v2"];
        return v2 !== undefined ? `PULSE ${formatCompactMetric(v2, unit)}` : "PULSE";
      }
      if (wKind === "SFFM") {
        const fc = wf.fc ?? wf.params?.["fc"];
        return fc !== undefined ? `SFFM ${formatCompactMetric(fc, "Hz")}` : "SFFM";
      }
      return wKind;
    }
    if (spec.dc !== undefined) return `DC ${formatCompactMetric(spec.dc, unit)}`;
    if (spec.acMag !== undefined) return `AC ${formatCompactMetric(spec.acMag, unit)}`;
  }
  return comp.model || comp.subcktName || "";
}

/**
 * Returns symbol badge and electrical designation for component kind.
 */
function getComponentGlyph(kind: string): { symbol: string; badge: string; color: string } {
  switch (kind) {
    case "R":
      return { symbol: "─╱╲╱╲─", badge: "RES", color: "#38bdf8" };
    case "C":
      return { symbol: "─││─", badge: "CAP", color: "#818cf8" };
    case "L":
      return { symbol: "─ᴖᴖᴖ─", badge: "IND", color: "#34d399" };
    case "D":
      return { symbol: "─▷|─", badge: "DIODE", color: "#f43f5e" };
    case "Q":
      return { symbol: "BJT", badge: "BJT", color: "#fb923c" };
    case "M":
      return { symbol: "MOS", badge: "MOSFET", color: "#a855f7" };
    case "V":
      return { symbol: "⊝ V ⊕", badge: "VSRC", color: "#eab308" };
    case "I":
      return { symbol: "─→ I ─", badge: "ISRC", color: "#facc15" };
    case "X":
      return { symbol: "[ SUBCKT ]", badge: "SUBCKT", color: "#c084fc" };
    case "GND":
      return { symbol: "⏚", badge: "GND", color: "#10b981" };
    default:
      return { symbol: kind, badge: kind, color: "#94a3b8" };
  }
}

/**
 * Builds a clean 24x24 SVG icon for the sidebar component list and inspector.
 */
function buildSpiceComponentIconSvg(kind: string, color: string, isSineSource: boolean): string {
  const s = `stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"`;
  let body = "";
  switch (kind) {
    case "R":
      body = `<path d="M2 12H5L7 7L10 17L13 7L16 17L18 12H22" ${s}/>`;
      break;
    case "C":
      body = `<line x1="2" y1="12" x2="10" y2="12" ${s}/><line x1="10" y1="5" x2="10" y2="19" ${s}/><line x1="14" y1="5" x2="14" y2="19" ${s}/><line x1="14" y1="12" x2="22" y2="12" ${s}/>`;
      break;
    case "L":
      body = `<path d="M2 12H5A2.5 2.5 0 0 1 10 12A2.5 2.5 0 0 1 15 12A2.5 2.5 0 0 1 20 12H22" ${s}/>`;
      break;
    case "D":
      body = `<line x1="2" y1="12" x2="8" y2="12" ${s}/><polygon points="8,6 8,18 16,12" fill="${color}" stroke="${color}" stroke-width="1.5" stroke-linejoin="round"/><line x1="16" y1="6" x2="16" y2="18" ${s}/><line x1="16" y1="12" x2="22" y2="12" ${s}/>`;
      break;
    case "V":
      body = `<line x1="12" y1="2" x2="12" y2="5" ${s}/><circle cx="12" cy="12" r="7" ${s}/>${
        isSineSource
          ? `<path d="M8.5 12Q10.2 8.5 12 12T15.5 12" ${s}/>`
          : `<path d="M10 9.5H14M12 7.5V11.5M10 15H14" ${s}/>`
      }<line x1="12" y1="19" x2="12" y2="22" ${s}/>`;
      break;
    case "I":
      body = `<line x1="12" y1="2" x2="12" y2="5" ${s}/><circle cx="12" cy="12" r="7" ${s}/><path d="M12 15.5V8.5M9.5 11L12 8.5L14.5 11" ${s}/><line x1="12" y1="19" x2="12" y2="22" ${s}/>`;
      break;
    case "Q":
      body = `<line x1="2" y1="12" x2="9" y2="12" ${s}/><line x1="9" y1="6" x2="9" y2="18" stroke="${color}" stroke-width="2.2"/><path d="M9 9L17 4M9 15L17 20" ${s}/>`;
      break;
    case "M":
      body = `<line x1="2" y1="12" x2="7" y2="12" ${s}/><line x1="7" y1="6" x2="7" y2="18" ${s}/><line x1="10" y1="6" x2="10" y2="18" ${s}/><path d="M10 7H17V3M10 17H17V21" ${s}/>`;
      break;
    default:
      body = `<rect x="4" y="6" width="16" height="12" rx="2" ${s}/>`;
      break;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">${body}</svg>`;
}

type X6MarkupElem = {
  tagName: string;
  selector?: string;
  attrs?: Record<string, unknown>;
};

function buildSpiceComponentMarkup(
  kind: string,
  orientation: "horizontal" | "vertical" | "multi",
  color: string,
  name: string,
  valStr: string,
  isSineSource: boolean,
  width: number,
  height: number,
): { markup: X6MarkupElem[]; attrs: Record<string, Record<string, unknown>> } {
  const markup: X6MarkupElem[] = [{ tagName: "rect", selector: "body" }];
  const symbolStroke = {
    stroke: color,
    strokeWidth: 2,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    fill: "none",
  };

  if (orientation === "horizontal") {
    const midY = height / 2;
    switch (kind) {
      case "R":
        markup.push({
          tagName: "path",
          selector: "sym_0",
          attrs: {
            d: `M 0,${midY} L 22,${midY} L 26,${midY - 8} L 34,${midY + 8} L 42,${midY - 8} L 50,${midY + 8} L 58,${midY - 8} L 66,${midY + 8} L 70,${midY} L ${width},${midY}`,
            ...symbolStroke,
          },
        });
        break;
      case "C":
        markup.push(
          { tagName: "line", selector: "sym_0", attrs: { x1: 0, y1: midY, x2: 43, y2: midY, ...symbolStroke } },
          {
            tagName: "line",
            selector: "sym_1",
            attrs: { x1: 43, y1: midY - 11, x2: 43, y2: midY + 11, ...symbolStroke, strokeWidth: 2.2 },
          },
          {
            tagName: "line",
            selector: "sym_2",
            attrs: { x1: 53, y1: midY - 11, x2: 53, y2: midY + 11, ...symbolStroke, strokeWidth: 2.2 },
          },
          { tagName: "line", selector: "sym_3", attrs: { x1: 53, y1: midY, x2: width, y2: midY, ...symbolStroke } },
        );
        break;
      case "L":
        markup.push({
          tagName: "path",
          selector: "sym_0",
          attrs: {
            d: `M 0,${midY} L 24,${midY} A 6,6 0 0,1 36,${midY} A 6,6 0 0,1 48,${midY} A 6,6 0 0,1 60,${midY} A 6,6 0 0,1 72,${midY} L ${width},${midY}`,
            ...symbolStroke,
          },
        });
        break;
      case "D":
        markup.push(
          { tagName: "line", selector: "sym_0", attrs: { x1: 0, y1: midY, x2: 39, y2: midY, ...symbolStroke } },
          {
            tagName: "polygon",
            selector: "sym_1",
            attrs: {
              points: `39,${midY - 9} 39,${midY + 9} 56,${midY}`,
              fill: color,
              stroke: color,
              strokeWidth: 1.5,
              strokeLinejoin: "round",
            },
          },
          {
            tagName: "line",
            selector: "sym_2",
            attrs: { x1: 56, y1: midY - 9, x2: 56, y2: midY + 9, ...symbolStroke, strokeWidth: 2.4 },
          },
          { tagName: "line", selector: "sym_3", attrs: { x1: 56, y1: midY, x2: width, y2: midY, ...symbolStroke } },
        );
        break;
      default:
        markup.push(
          { tagName: "line", selector: "sym_0", attrs: { x1: 0, y1: midY, x2: 36, y2: midY, ...symbolStroke } },
          { tagName: "circle", selector: "sym_1", attrs: { cx: width / 2, cy: midY, r: 12, ...symbolStroke } },
          { tagName: "line", selector: "sym_2", attrs: { x1: 60, y1: midY, x2: width, y2: midY, ...symbolStroke } },
        );
        break;
    }

    markup.push({ tagName: "text", selector: "label" });
    if (valStr) markup.push({ tagName: "text", selector: "sublabel" });

    return {
      markup,
      attrs: {
        body: {
          fill: "#0f172a",
          stroke: color,
          strokeWidth: 1.5,
          strokeOpacity: 0.72,
          rx: 6,
          ry: 6,
          width,
          height,
        },
        label: {
          text: name,
          fill: "#f8fafc",
          fontSize: 10.5,
          fontWeight: 700,
          fontFamily: "JetBrains Mono, Menlo, monospace",
          textAnchor: "middle",
          x: width / 2,
          y: 14,
        },
        ...(valStr
          ? {
              sublabel: {
                text: valStr,
                fill: "#94a3b8",
                fontSize: 9,
                fontFamily: "JetBrains Mono, Menlo, monospace",
                textAnchor: "middle",
                x: width / 2,
                y: height - 7,
              },
            }
          : {}),
      },
    };
  }

  if (orientation === "vertical") {
    const sx = 24;
    const midY = height / 2;
    switch (kind) {
      case "C":
        markup.push(
          { tagName: "line", selector: "sym_0", attrs: { x1: sx, y1: 0, x2: sx, y2: midY - 5, ...symbolStroke } },
          {
            tagName: "line",
            selector: "sym_1",
            attrs: { x1: sx - 12, y1: midY - 5, x2: sx + 12, y2: midY - 5, ...symbolStroke, strokeWidth: 2.2 },
          },
          {
            tagName: "line",
            selector: "sym_2",
            attrs: { x1: sx - 12, y1: midY + 5, x2: sx + 12, y2: midY + 5, ...symbolStroke, strokeWidth: 2.2 },
          },
          { tagName: "line", selector: "sym_3", attrs: { x1: sx, y1: midY + 5, x2: sx, y2: height, ...symbolStroke } },
        );
        break;
      case "R":
        markup.push({
          tagName: "path",
          selector: "sym_0",
          attrs: {
            d: `M ${sx},0 L ${sx},16 L ${sx - 7},20 L ${sx + 7},26 L ${sx - 7},32 L ${sx + 7},38 L ${sx - 7},44 L ${sx + 7},50 L ${sx},54 L ${sx},${height}`,
            ...symbolStroke,
          },
        });
        break;
      case "L":
        markup.push({
          tagName: "path",
          selector: "sym_0",
          attrs: {
            d: `M ${sx},0 L ${sx},18 A 5.5,5.5 0 0,1 ${sx},29 A 5.5,5.5 0 0,1 ${sx},40 A 5.5,5.5 0 0,1 ${sx},51 L ${sx},${height}`,
            ...symbolStroke,
          },
        });
        break;
      case "D":
        markup.push(
          { tagName: "line", selector: "sym_0", attrs: { x1: sx, y1: 0, x2: sx, y2: midY - 10, ...symbolStroke } },
          {
            tagName: "polygon",
            selector: "sym_1",
            attrs: {
              points: `${sx - 10},${midY - 10} ${sx + 10},${midY - 10} ${sx},${midY + 8}`,
              fill: color,
              stroke: color,
              strokeWidth: 1.5,
              strokeLinejoin: "round",
            },
          },
          {
            tagName: "line",
            selector: "sym_2",
            attrs: { x1: sx - 10, y1: midY + 8, x2: sx + 10, y2: midY + 8, ...symbolStroke, strokeWidth: 2.4 },
          },
          { tagName: "line", selector: "sym_3", attrs: { x1: sx, y1: midY + 8, x2: sx, y2: height, ...symbolStroke } },
        );
        break;
      case "V":
        markup.push(
          { tagName: "line", selector: "sym_0", attrs: { x1: sx, y1: 0, x2: sx, y2: midY - 14, ...symbolStroke } },
          { tagName: "circle", selector: "sym_1", attrs: { cx: sx, cy: midY, r: 14, ...symbolStroke } },
          isSineSource
            ? {
                tagName: "path",
                selector: "sym_2",
                attrs: {
                  d: `M ${sx - 8},${midY} Q ${sx - 4},${midY - 8} ${sx},${midY} T ${sx + 8},${midY}`,
                  ...symbolStroke,
                  strokeWidth: 1.7,
                },
              }
            : {
                tagName: "path",
                selector: "sym_2",
                attrs: {
                  d: `M ${sx - 4},${midY - 5} H ${sx + 4} M ${sx},${midY - 9} V ${midY - 1} M ${sx - 4},${midY + 6} H ${sx + 4}`,
                  ...symbolStroke,
                  strokeWidth: 1.6,
                },
              },
          {
            tagName: "path",
            selector: "sym_3",
            attrs: {
              d: `M ${sx - 12},12 H ${sx - 6} M ${sx - 9},9 V 15`,
              stroke: color,
              strokeWidth: 1.3,
              fill: "none",
            },
          },
          { tagName: "line", selector: "sym_4", attrs: { x1: sx, y1: midY + 14, x2: sx, y2: height, ...symbolStroke } },
        );
        break;
      case "I":
        markup.push(
          { tagName: "line", selector: "sym_0", attrs: { x1: sx, y1: 0, x2: sx, y2: midY - 14, ...symbolStroke } },
          { tagName: "circle", selector: "sym_1", attrs: { cx: sx, cy: midY, r: 14, ...symbolStroke } },
          {
            tagName: "path",
            selector: "sym_2",
            attrs: {
              d: `M ${sx},${midY + 7} V ${midY - 7} M ${sx - 4},${midY - 3} L ${sx},${midY - 7} L ${sx + 4},${midY - 3}`,
              ...symbolStroke,
              strokeWidth: 1.7,
            },
          },
          { tagName: "line", selector: "sym_3", attrs: { x1: sx, y1: midY + 14, x2: sx, y2: height, ...symbolStroke } },
        );
        break;
      default:
        markup.push({
          tagName: "line",
          selector: "sym_0",
          attrs: { x1: sx, y1: 0, x2: sx, y2: height, ...symbolStroke },
        });
        break;
    }

    const labelX = Math.round((sx + 14 + width) / 2);
    markup.push({ tagName: "text", selector: "label" });
    if (valStr) markup.push({ tagName: "text", selector: "sublabel" });

    return {
      markup,
      attrs: {
        body: {
          fill: "#0f172a",
          stroke: color,
          strokeWidth: 1.5,
          strokeOpacity: 0.72,
          rx: 6,
          ry: 6,
          width,
          height,
        },
        label: {
          text: name,
          fill: "#f8fafc",
          fontSize: 10.5,
          fontWeight: 700,
          fontFamily: "JetBrains Mono, Menlo, monospace",
          textAnchor: "middle",
          x: labelX,
          y: valStr ? 33 : 42,
        },
        ...(valStr
          ? {
              sublabel: {
                text: valStr,
                fill: "#94a3b8",
                fontSize: 8.5,
                fontFamily: "JetBrains Mono, Menlo, monospace",
                textAnchor: "middle",
                x: labelX,
                y: 49,
              },
            }
          : {}),
      },
    };
  }

  // Multi-terminal / subcircuit card
  markup.push({ tagName: "text", selector: "label" });
  if (valStr) markup.push({ tagName: "text", selector: "sublabel" });
  return {
    markup,
    attrs: {
      body: {
        fill: "#0f172a",
        stroke: color,
        strokeWidth: 1.8,
        rx: 6,
        ry: 6,
        width,
        height,
      },
      label: {
        text: name,
        fill: "#f8fafc",
        fontSize: 11,
        fontWeight: 700,
        fontFamily: "JetBrains Mono, Menlo, monospace",
        textAnchor: "middle",
        x: width / 2,
        y: valStr ? height / 2 - 4 : height / 2 + 4,
      },
      ...(valStr
        ? {
            sublabel: {
              text: valStr,
              fill: "#94a3b8",
              fontSize: 9,
              fontFamily: "JetBrains Mono, Menlo, monospace",
              textAnchor: "middle",
              x: width / 2,
              y: height / 2 + 13,
            },
          }
        : {}),
    },
  };
}

function buildGroundMarkup(
  gndLabel: string,
  width: number,
  height: number,
): { markup: X6MarkupElem[]; attrs: Record<string, Record<string, unknown>> } {
  const cx = width / 2;
  const stroke = "#10b981";
  return {
    markup: [
      { tagName: "rect", selector: "body" },
      { tagName: "line", selector: "gnd_stem", attrs: { x1: cx, y1: 0, x2: cx, y2: 11, stroke, strokeWidth: 2 } },
      {
        tagName: "line",
        selector: "gnd_1",
        attrs: { x1: cx - 12, y1: 11, x2: cx + 12, y2: 11, stroke, strokeWidth: 2 },
      },
      {
        tagName: "line",
        selector: "gnd_2",
        attrs: { x1: cx - 8, y1: 15, x2: cx + 8, y2: 15, stroke, strokeWidth: 1.8 },
      },
      {
        tagName: "line",
        selector: "gnd_3",
        attrs: { x1: cx - 4, y1: 19, x2: cx + 4, y2: 19, stroke, strokeWidth: 1.5 },
      },
      { tagName: "text", selector: "label" },
    ],
    attrs: {
      body: {
        fill: "#0f172a",
        stroke,
        strokeWidth: 1.6,
        rx: 6,
        ry: 6,
        width,
        height,
      },
      label: {
        text: gndLabel,
        fill: "#34d399",
        fontSize: 9.5,
        fontWeight: 700,
        fontFamily: "JetBrains Mono, Menlo, monospace",
        textAnchor: "middle",
        x: cx,
        y: height - 6,
      },
    },
  };
}

type PortSide = "top" | "bottom" | "left" | "right";

interface PlacedSpicePin {
  compName: string;
  pinIndex: number;
  compX: number;
  compY: number;
  compWidth: number;
  compHeight: number;
  row: number;
  worldX: number;
  worldY: number;
  side: PortSide;
}

function isGroundNetName(netName: string): boolean {
  return netName === "0" || netName.toLowerCase() === "gnd";
}

function buildComponentPorts(
  nodes: string[],
  width: number,
  height: number,
  color: string,
  verticalPortX: number,
): { items: SpiceDiagramPort[]; sides: PortSide[] } {
  const items: SpiceDiagramPort[] = [];
  const sides: PortSide[] = [];
  const portAttrs = {
    circle: { r: 3.5, magnet: true, stroke: color, strokeWidth: 1.5, fill: "#0f172a" },
  };

  if (nodes.length === 2) {
    const n0Gnd = isGroundNetName(nodes[0]!);
    const n1Gnd = isGroundNetName(nodes[1]!);
    if (n1Gnd && !n0Gnd) {
      items.push({ id: "pin_0", group: "top", args: { x: verticalPortX, y: 0 }, attrs: portAttrs });
      items.push({ id: "pin_1", group: "bottom", args: { x: verticalPortX, y: height }, attrs: portAttrs });
      sides.push("top", "bottom");
      return { items, sides };
    }
    if (n0Gnd && !n1Gnd) {
      items.push({ id: "pin_0", group: "bottom", args: { x: verticalPortX, y: height }, attrs: portAttrs });
      items.push({ id: "pin_1", group: "top", args: { x: verticalPortX, y: 0 }, attrs: portAttrs });
      sides.push("bottom", "top");
      return { items, sides };
    }
    items.push({ id: "pin_0", group: "left", args: { x: 0, y: height / 2 }, attrs: portAttrs });
    items.push({ id: "pin_1", group: "right", args: { x: width, y: height / 2 }, attrs: portAttrs });
    sides.push("left", "right");
    return { items, sides };
  }

  const leftCount = Math.ceil(nodes.length / 2);
  const rightCount = nodes.length - leftCount;
  for (let i = 0; i < nodes.length; i++) {
    if (isGroundNetName(nodes[i]!) && nodes.length >= 3) {
      items.push({ id: `pin_${i}`, group: "bottom", args: { x: width / 2, y: height }, attrs: portAttrs });
      sides.push("bottom");
    } else if (i < leftCount) {
      const y = ((i + 1) / (leftCount + 1)) * height;
      items.push({ id: `pin_${i}`, group: "left", args: { x: 0, y }, attrs: portAttrs });
      sides.push("left");
    } else {
      const rIdx = i - leftCount;
      const y = ((rIdx + 1) / (rightCount + 1)) * height;
      items.push({ id: `pin_${i}`, group: "right", args: { x: width, y }, attrs: portAttrs });
      sides.push("right");
    }
  }
  return { items, sides };
}

function assignRailLane(lanes: Array<Array<{ minX: number; maxX: number }>>, minX: number, maxX: number): number {
  const paddedMin = minX - 24;
  const paddedMax = maxX + 24;
  for (let idx = 0; idx < lanes.length; idx++) {
    const lane = lanes[idx]!;
    const collides = lane.some((seg) => !(paddedMax < seg.minX || paddedMin > seg.maxX));
    if (!collides) {
      lane.push({ minX: paddedMin, maxX: paddedMax });
      return idx;
    }
  }
  lanes.push([{ minX: paddedMin, maxX: paddedMax }]);
  return lanes.length - 1;
}

function buildSignalWireVertices(
  a: PlacedSpicePin,
  b: PlacedSpicePin,
  railY: number,
  ladderRailY: number,
  hasInterveningComponent: boolean,
): { x: number; y: number }[] {
  if (a.side === "top" && b.side === "left") {
    return [{ x: a.worldX, y: b.worldY }];
  }
  if (a.side === "right" && b.side === "top") {
    return [{ x: b.worldX, y: a.worldY }];
  }
  if (a.side === "top" && b.side === "top" && a.row === b.row) {
    return [
      { x: a.worldX, y: ladderRailY },
      { x: b.worldX, y: ladderRailY },
    ];
  }
  if (a.side === "right" && b.side === "left" && Math.abs(a.worldY - b.worldY) < 1 && !hasInterveningComponent) {
    return [{ x: Math.round((a.worldX + b.worldX) / 2), y: a.worldY }];
  }

  if (a.row !== b.row && a.side !== "top" && b.side !== "top") {
    const midY = Math.round((a.compY + a.compHeight + b.compY) / 2);
    return [
      { x: a.worldX, y: midY },
      { x: b.worldX, y: midY },
    ];
  }

  if (a.side === "right" && b.side === "left" && Math.abs(b.worldX - a.worldX) >= 56) {
    const stubOutX = a.worldX + 24;
    const stubInX = b.worldX - 24;
    return [
      { x: stubOutX, y: a.worldY },
      { x: stubOutX, y: railY },
      { x: stubInX, y: railY },
      { x: stubInX, y: b.worldY },
    ];
  }

  const tapAX = a.side === "right" ? a.worldX + 22 : a.side === "left" ? a.worldX - 22 : a.worldX;
  const tapBX = b.side === "left" ? b.worldX - 22 : b.side === "right" ? b.worldX + 22 : b.worldX;
  return [
    ...(a.side === "left" || a.side === "right" ? [{ x: tapAX, y: a.worldY }] : []),
    { x: tapAX, y: railY },
    { x: tapBX, y: railY },
    ...(b.side === "left" || b.side === "right" ? [{ x: tapBX, y: b.worldY }] : []),
  ];
}

const PORT_GROUPS = {
  left: { position: "left" },
  right: { position: "right" },
  top: { position: "top" },
  bottom: { position: "bottom" },
};

/**
 * Builds an interactive AntV X6 diagram graph for a SPICE circuit.
 */
export function buildSpiceDiagram(circuit: SpiceCircuitLike): SpiceDiagramGraph {
  const title = circuit.title?.trim() || "SPICE Netlist Schematic";
  const cells: SpiceDiagramCell[] = [];

  // Classify components into ladder roles (sources on left, series on top rail, shunts below, multi-terminal after)
  const sources: SpiceComponentLike[] = [];
  const series: SpiceComponentLike[] = [];
  const shunts: SpiceComponentLike[] = [];
  const multi: SpiceComponentLike[] = [];

  for (const comp of circuit.components) {
    if (comp.nodes.length === 2) {
      const n0Gnd = isGroundNetName(comp.nodes[0]!);
      const n1Gnd = isGroundNetName(comp.nodes[1]!);
      if (n0Gnd !== n1Gnd) {
        if (comp.kind === "V" || comp.kind === "I") {
          sources.push(comp);
        } else {
          shunts.push(comp);
        }
      } else {
        series.push(comp);
      }
    } else {
      multi.push(comp);
    }
  }

  // Topological BFS ordering of ladder components from source signal nets
  interface PlacedCompSpec {
    comp: SpiceComponentLike;
    x: number;
    y: number;
    width: number;
    height: number;
    row: number;
    orientation: "horizontal" | "vertical" | "multi";
    verticalPortX: number;
  }

  const placedSpecs: PlacedCompSpec[] = [];
  const seriesY = 120;
  const seriesH = 64;
  const seriesW = 96;
  const signalRailY = seriesY + seriesH / 2; // 152
  const shuntY = 224;
  const shuntH = 76;
  const shuntW = 104;
  const verticalPortX = 24;
  const ladderGap = 32;

  let curX = 96;
  const reachedNets = new Set<string>();
  const placedSet = new Set<SpiceComponentLike>();

  const getNonGndNet = (c: SpiceComponentLike) => (isGroundNetName(c.nodes[0]!) ? c.nodes[1]! : c.nodes[0]!);

  // 1. Place grounded sources on the left
  for (const src of sources) {
    placedSet.add(src);
    const sigNet = getNonGndNet(src);
    reachedNets.add(sigNet);
    placedSpecs.push({
      comp: src,
      x: curX,
      y: shuntY,
      width: shuntW,
      height: shuntH,
      row: 0,
      orientation: "vertical",
      verticalPortX,
    });
    curX += shuntW + ladderGap;
  }

  // Helper to place any shunts attached to a reached net
  const placeShuntsForNet = (net: string) => {
    for (const sh of shunts) {
      if (placedSet.has(sh)) continue;
      if (getNonGndNet(sh) === net) {
        placedSet.add(sh);
        placedSpecs.push({
          comp: sh,
          x: curX,
          y: shuntY,
          width: shuntW,
          height: shuntH,
          row: 0,
          orientation: "vertical",
          verticalPortX,
        });
        curX += shuntW + ladderGap;
      }
    }
  };

  // 2. Interleave series components along the top rail and shunts tapped off each stage
  let progress = true;
  while (progress) {
    progress = false;
    const nextSeries = series.find(
      (s) => !placedSet.has(s) && (reachedNets.has(s.nodes[0]!) || reachedNets.has(s.nodes[1]!)),
    );
    if (nextSeries) {
      placedSet.add(nextSeries);
      progress = true;
      placedSpecs.push({
        comp: nextSeries,
        x: curX,
        y: seriesY,
        width: seriesW,
        height: seriesH,
        row: 0,
        orientation: "horizontal",
        verticalPortX: seriesW / 2,
      });
      curX += seriesW + ladderGap;

      const outNet = reachedNets.has(nextSeries.nodes[0]!) ? nextSeries.nodes[1]! : nextSeries.nodes[0]!;
      reachedNets.add(nextSeries.nodes[0]!);
      reachedNets.add(nextSeries.nodes[1]!);
      placeShuntsForNet(outNet);
    }
  }

  // 3. Place any remaining series, shunts, and multi-terminal components cleanly
  for (const s of series) {
    if (placedSet.has(s)) continue;
    placedSet.add(s);
    placedSpecs.push({
      comp: s,
      x: curX,
      y: seriesY,
      width: seriesW,
      height: seriesH,
      row: 0,
      orientation: "horizontal",
      verticalPortX: seriesW / 2,
    });
    curX += seriesW + ladderGap;
    reachedNets.add(s.nodes[0]!);
    reachedNets.add(s.nodes[1]!);
    placeShuntsForNet(s.nodes[1]!);
  }

  for (const sh of shunts) {
    if (placedSet.has(sh)) continue;
    placedSet.add(sh);
    placedSpecs.push({
      comp: sh,
      x: curX,
      y: shuntY,
      width: shuntW,
      height: shuntH,
      row: 0,
      orientation: "vertical",
      verticalPortX,
    });
    curX += shuntW + ladderGap;
  }

  for (const m of multi) {
    const w = m.kind === "X" ? 120 : 108;
    const h = 76;
    placedSpecs.push({
      comp: m,
      x: curX,
      y: seriesY,
      width: w,
      height: h,
      row: 0,
      orientation: "multi",
      verticalPortX: w / 2,
    });
    curX += w + ladderGap;
  }

  // Emit component cells and record port coordinates
  const compPinMap = new Map<string, PlacedSpicePin>();
  const componentBoxes: Array<{ name: string; x: number; y: number; width: number; height: number }> = [];

  for (const spec of placedSpecs) {
    const { comp, x, y, width, height, row, orientation, verticalPortX: vpx } = spec;
    const { symbol, badge, color } = getComponentGlyph(comp.kind);
    const valStr = formatSpiceComponentValue(comp);
    const isSineSource = comp.sourceSpec?.waveform?.kind?.toUpperCase().startsWith("SIN") ?? false;
    const { items: portItems, sides } = buildComponentPorts(comp.nodes, width, height, color, vpx);
    const { markup, attrs } = buildSpiceComponentMarkup(
      comp.kind,
      orientation,
      color,
      comp.name,
      valStr,
      isSineSource,
      width,
      height,
    );
    const iconSvg = buildSpiceComponentIconSvg(comp.kind, color, isSineSource);

    for (let p = 0; p < comp.nodes.length; p++) {
      const port = portItems[p]!;
      const side = sides[p] ?? "bottom";
      compPinMap.set(`${comp.name}:${p}`, {
        compName: comp.name,
        pinIndex: p,
        compX: x,
        compY: y,
        compWidth: width,
        compHeight: height,
        row,
        worldX: x + (port.args?.x ?? width / 2),
        worldY: y + (port.args?.y ?? height / 2),
        side,
      });
    }

    componentBoxes.push({ name: comp.name, x, y, width, height });

    const unit =
      comp.kind === "R"
        ? "Ohm"
        : comp.kind === "C"
          ? "F"
          : comp.kind === "L"
            ? "H"
            : comp.kind === "V"
              ? "V"
              : comp.kind === "I"
                ? "A"
                : undefined;

    cells.push({
      id: `comp_${comp.name}`,
      shape: "rect",
      x,
      y,
      width,
      height,
      label: valStr ? `${comp.name}\n${valStr}` : comp.name,
      markup,
      ports: { groups: PORT_GROUPS, items: portItems },
      attrs,
      properties: {
        name: comp.name,
        className: badge,
        classKind: comp.kind === "X" ? "subcircuit" : "component",
        description: valStr ? `${badge} · ${valStr}` : badge,
        iconSvg,
        parameters:
          comp.value !== undefined
            ? [{ name: "value", value: String(comp.value), type: "Real", ...(unit ? { unit } : {}) }]
            : [],
      },
      data: {
        name: comp.name,
        kind: comp.kind,
        nodes: comp.nodes,
        badge,
        symbol,
        value: comp.value,
        valueLabel: valStr,
        orientation,
        isSineSource,
      },
    });
  }

  // 2. Group component pins by net
  const netToComponents = new Map<string, PlacedSpicePin[]>();
  for (const comp of circuit.components) {
    for (let p = 0; p < comp.nodes.length; p++) {
      const net = comp.nodes[p]!;
      const placed = compPinMap.get(`${comp.name}:${p}`);
      if (!placed) continue;
      if (!netToComponents.has(net)) netToComponents.set(net, []);
      netToComponents.get(net)!.push(placed);
    }
  }

  // Track max bottom Y across all component rectangles for clean GND drop clearance
  let maxCompBottom = 186;
  for (const cell of cells) {
    if (cell.y !== undefined && cell.height !== undefined) {
      maxCompBottom = Math.max(maxCompBottom, cell.y + cell.height);
    }
  }

  let wireIdx = 1;
  const rowLanes = new Map<number, Array<Array<{ minX: number; maxX: number }>>>();
  let gndIdx = 0;

  for (const [netName, pins] of netToComponents.entries()) {
    const isGround = isGroundNetName(netName);

    if (isGround) {
      if (pins.length === 0) continue;
      const gndId = netName === "0" ? "gnd_0" : `gnd_${netName.replace(/[^A-Za-z0-9_-]/g, "_")}`;
      const gndW = 84;
      const gndH = 40;
      const gndDropOffset = 48 + gndIdx * 72;
      const gndRailY = maxCompBottom + gndDropOffset;
      const gndY = gndRailY + 24;
      const avgPinX = pins.reduce((acc, p) => acc + p.worldX, 0) / pins.length;
      const gndX = Math.round(avgPinX - gndW / 2);
      const gndTopX = gndX + gndW / 2;
      const gndLabel = netName === "0" ? "GND (0)" : `GND (${netName})`;
      gndIdx++;

      const gndVisual = buildGroundMarkup(gndLabel, gndW, gndH);

      cells.push({
        id: gndId,
        shape: "rect",
        x: gndX,
        y: gndY,
        width: gndW,
        height: gndH,
        label: gndLabel,
        markup: gndVisual.markup,
        ports: {
          groups: PORT_GROUPS,
          items: [
            {
              id: "pin_0",
              group: "top",
              args: { x: gndW / 2, y: 0 },
              attrs: { circle: { r: 3.5, magnet: true, stroke: "#10b981", strokeWidth: 1.5, fill: "#0f172a" } },
            },
          ],
        },
        attrs: gndVisual.attrs,
        data: {
          name: gndLabel,
          kind: "GND",
          net: netName,
          isGround: true,
          badge: "GND",
          symbol: "⏚",
        },
      });

      const sortedPins = [...pins].sort((a, b) => a.worldX - b.worldX);
      for (const pin of sortedPins) {
        const vertices: { x: number; y: number }[] = [];
        if (pin.side === "left" || pin.side === "right") {
          const exitX = pin.side === "left" ? pin.worldX - 20 : pin.worldX + 20;
          vertices.push({ x: exitX, y: pin.worldY }, { x: exitX, y: gndRailY });
        } else {
          vertices.push({ x: pin.worldX, y: gndRailY });
        }
        if (Math.abs((vertices[vertices.length - 1]?.x ?? pin.worldX) - gndTopX) > 0.5) {
          vertices.push({ x: gndTopX, y: gndRailY });
        }

        cells.push({
          id: `wire_${wireIdx++}`,
          shape: "edge",
          source: { cell: `comp_${pin.compName}`, port: `pin_${pin.pinIndex}` },
          target: { cell: gndId, port: "pin_0" },
          vertices,
          attrs: {
            line: {
              stroke: "#10b981",
              strokeWidth: 1.8,
            },
          },
          data: {
            net: netName,
            isGround: true,
          },
        });
      }
      continue;
    }

    if (pins.length < 2) continue; // Unconnected single pin

    const sorted = [...pins].sort((a, b) => a.row - b.row || a.worldX - b.worldX || a.worldY - b.worldY);
    for (let j = 1; j < sorted.length; j++) {
      const srcPin = sorted[j - 1]!;
      const tgtPin = sorted[j]!;
      const minX = Math.min(srcPin.worldX, tgtPin.worldX);
      const maxX = Math.max(srcPin.worldX, tgtPin.worldX);
      const hasInterveningComponent = componentBoxes.some(
        (box) =>
          box.name !== srcPin.compName &&
          box.name !== tgtPin.compName &&
          box.x < maxX &&
          box.x + box.width > minX &&
          box.y <= signalRailY &&
          box.y + box.height >= signalRailY,
      );

      const rowKey = Math.min(srcPin.row, tgtPin.row);
      if (!rowLanes.has(rowKey)) rowLanes.set(rowKey, []);
      const laneIdx = assignRailLane(rowLanes.get(rowKey)!, minX, maxX);
      const baseTopY = Math.min(srcPin.compY, tgtPin.compY);
      const railY = baseTopY - 44 - laneIdx * 24;
      const vertices = buildSignalWireVertices(srcPin, tgtPin, railY, signalRailY, hasInterveningComponent);

      cells.push({
        id: `wire_${wireIdx++}`,
        shape: "edge",
        source: { cell: `comp_${srcPin.compName}`, port: `pin_${srcPin.pinIndex}` },
        target: { cell: `comp_${tgtPin.compName}`, port: `pin_${tgtPin.pinIndex}` },
        vertices,
        // Label the primary segment of each net once to avoid stacked duplicate net badges
        ...(j === 1 ? { label: `net_${netName}` } : {}),
        attrs: {
          line: {
            stroke: "#60a5fa",
            strokeWidth: 1.8,
          },
        },
        data: {
          net: netName,
          isGround: false,
        },
      });
    }
  }

  return { title, cells };
}

function resolveSpiceNodePort(
  node: SpiceDiagramCell,
  portId: string | undefined,
  fallbackX: number,
  fallbackY: number,
): { x: number; y: number } {
  const nx = node.x ?? 0;
  const ny = node.y ?? 0;
  if (portId && node.ports?.items) {
    const pt = node.ports.items.find((p) => p.id === portId);
    if (pt?.args) {
      return {
        x: nx + (pt.args.x ?? (node.width ?? 96) / 2),
        y: ny + (pt.args.y ?? (node.height ?? 66) / 2),
      };
    }
  }
  return { x: fallbackX, y: fallbackY };
}

/**
 * Renders a SPICE circuit into a standalone, dark-mode SVG schematic.
 */
export function renderSpiceSvg(circuit: SpiceCircuitLike): string {
  const diag = buildSpiceDiagram(circuit);

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const cell of diag.cells) {
    if (cell.x !== undefined && cell.y !== undefined) {
      minX = Math.min(minX, cell.x);
      minY = Math.min(minY, cell.y);
      maxX = Math.max(maxX, cell.x + (cell.width ?? 96));
      maxY = Math.max(maxY, cell.y + (cell.height ?? 66));
    }
    if (cell.vertices) {
      for (const v of cell.vertices) {
        minX = Math.min(minX, v.x);
        minY = Math.min(minY, v.y);
        maxX = Math.max(maxX, v.x);
        maxY = Math.max(maxY, v.y);
      }
    }
  }

  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 800;
    maxY = 600;
  }

  const padding = 60;
  const width = Math.max(800, maxX - minX + padding * 2);
  const height = Math.max(600, maxY - minY + padding * 2);
  const viewBox = `${minX - padding} ${minY - padding} ${width} ${height}`;

  const nodeMap = new Map<string, SpiceDiagramCell>();
  for (const cell of diag.cells) {
    if (cell.x !== undefined) nodeMap.set(cell.id, cell);
  }

  let svg = `<?xml version="1.0" encoding="UTF-8"?>\n`;
  svg += `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${width}" height="${height}" style="background-color: #0b0f19; font-family: JetBrains Mono, Menlo, monospace;">\n`;
  svg += `  <defs>\n`;
  svg += `    <filter id="spice-glow" x="-20%" y="-20%" width="140%" height="140%">\n`;
  svg += `      <feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="#60a5fa" flood-opacity="0.2" />\n`;
  svg += `    </filter>\n`;
  svg += `  </defs>\n\n`;

  // Title
  svg += `  <text x="${minX}" y="${minY - 24}" fill="#f9fafb" font-size="15" font-weight="700">${diag.title} — SPICE Circuit Schematic</text>\n\n`;

  // Pre-calculate port points for solder dot avoidance (only internal multi-wire junctions get dots)
  const portPoints: { x: number; y: number }[] = [];
  for (const cell of diag.cells) {
    if (cell.x !== undefined && cell.y !== undefined) {
      const w = cell.width ?? 96;
      const h = cell.height ?? 66;
      if (cell.ports?.items && cell.ports.items.length > 0) {
        for (const pt of cell.ports.items) {
          portPoints.push({
            x: cell.x + (pt.args?.x ?? w / 2),
            y: cell.y + (pt.args?.y ?? h / 2),
          });
        }
      } else {
        const cx = cell.x + w / 2;
        portPoints.push({ x: cx, y: cell.y });
        portPoints.push({ x: cx, y: cell.y + h });
      }
    }
  }

  const edgePaths: EdgePath[] = [];
  const edgeRenderData: {
    id: string;
    pathD: string;
    stroke: string;
    label?: string | undefined;
    labelPos?: { x: number; y: number } | undefined;
  }[] = [];

  for (const cell of diag.cells) {
    if (cell.shape === "edge" && cell.source && cell.target) {
      const srcId = typeof cell.source === "object" && "cell" in cell.source ? cell.source.cell : null;
      const tgtId = typeof cell.target === "object" && "cell" in cell.target ? cell.target.cell : null;
      if (!srcId || !tgtId) continue;

      const srcNode = nodeMap.get(srcId);
      const tgtNode = nodeMap.get(tgtId);
      if (!srcNode || !tgtNode) continue;

      const srcPort = typeof cell.source === "object" && "port" in cell.source ? cell.source.port : undefined;
      const tgtPort = typeof cell.target === "object" && "port" in cell.target ? cell.target.port : undefined;

      const p1 = resolveSpiceNodePort(
        srcNode,
        srcPort,
        (srcNode.x ?? 0) + (srcNode.width ?? 96) / 2,
        (srcNode.y ?? 0) + (srcNode.height ?? 66),
      );
      const p2 = resolveSpiceNodePort(tgtNode, tgtPort, (tgtNode.x ?? 0) + (tgtNode.width ?? 96) / 2, tgtNode.y ?? 0);

      const stroke = cell.data?.["isGround"] ? "#10b981" : "#60a5fa";
      const pts: { x: number; y: number }[] =
        cell.vertices && cell.vertices.length > 0
          ? [p1, ...cell.vertices, p2]
          : [p1, { x: p1.x, y: (p1.y + p2.y) / 2 }, { x: p2.x, y: (p1.y + p2.y) / 2 }, p2];
      const pathD = pts.map((pt, idx) => `${idx === 0 ? "M" : "L"} ${pt.x} ${pt.y}`).join(" ");
      const labelPos = cell.label ? pts[Math.floor(pts.length / 2)] : undefined;

      edgeRenderData.push({
        id: cell.id,
        pathD,
        stroke,
        ...(cell.label ? { label: cell.label, labelPos } : {}),
      });
      edgePaths.push({
        id: cell.id,
        points: pts,
        color: stroke,
        netId: (cell.data?.["net"] as string) ?? undefined,
      });
    }
  }

  // Draw Net Wires Layer
  svg += `  <g id="spice-wires-layer">\n`;
  for (const edge of edgeRenderData) {
    svg += `    <path id="${edge.id}" d="${edge.pathD}" fill="none" stroke="${edge.stroke}" stroke-width="1.8" opacity="0.85" />\n`;
    if (edge.label && edge.labelPos) {
      const badgeW = edge.label.length * 6.5 + 14;
      svg += `    <rect x="${edge.labelPos.x - badgeW / 2}" y="${edge.labelPos.y - 16}" width="${badgeW}" height="16" rx="4" fill="#0f172a" stroke="#334155" stroke-width="1" />\n`;
      svg += `    <text x="${edge.labelPos.x}" y="${edge.labelPos.y - 5}" fill="#e2e8f0" font-size="9.5" text-anchor="middle">${edge.label}</text>\n`;
    }
  }

  // Topological solder dots: only placed where 3+ conductor segments meet (branches/junctions)
  const solderDots = computeSolderDots(edgePaths, { portPoints, cellSize: 20, tolerance: 3 });
  for (const dot of solderDots) {
    svg += `    <circle cx="${dot.x}" cy="${dot.y}" r="3" fill="${dot.color}" />\n`;
  }
  svg += `  </g>\n\n`;

  // Draw Components Layer
  svg += `  <g id="spice-components-layer">\n`;
  for (const cell of diag.cells) {
    if (cell.x !== undefined && cell.y !== undefined) {
      const w = cell.width ?? 96;
      const h = cell.height ?? 66;
      const cx = cell.x + w / 2;
      const cy = cell.y + h / 2;
      const name = (cell.data?.["name"] as string) || cell.label || "";
      const kind = (cell.data?.["kind"] as string) || "R";
      const badge = (cell.data?.["badge"] as string) || "";
      const symbol = (cell.data?.["symbol"] as string) || kind;
      const { color } = getComponentGlyph(kind);

      let glyphSvg = "";
      switch (kind) {
        case "R":
          glyphSvg = markupToSvg(resistorGlyph({ stroke: color }));
          break;
        case "C":
          glyphSvg = markupToSvg(capacitorGlyph({ stroke: color }));
          break;
        case "L":
          glyphSvg = markupToSvg(inductorGlyph({ stroke: color }));
          break;
        case "D":
          glyphSvg = markupToSvg(diodeGlyph({ stroke: color }));
          break;
        case "V":
          glyphSvg = markupToSvg(voltageSourceGlyph({ stroke: color }));
          break;
        case "I":
          glyphSvg = markupToSvg(currentSourceGlyph({ stroke: color }));
          break;
        case "Q":
          glyphSvg = markupToSvg(bjtGlyph({ stroke: color }));
          break;
        case "M":
          glyphSvg = markupToSvg(mosfetGlyph({ stroke: color }));
          break;
        case "GND":
          glyphSvg = markupToSvg(groundGlyph({ stroke: color }));
          break;
        default:
          break;
      }

      svg += `    <g id="${cell.id}" filter="url(#spice-glow)">\n`;
      if (kind === "GND") {
        svg += `      <rect x="${cell.x}" y="${cell.y}" width="${w}" height="${h}" rx="5" fill="#064e3b" stroke="${color}" stroke-width="1.8" />\n`;
        svg += `      <g transform="translate(${cx}, ${cell.y + 4}) scale(0.7)">\n        ${glyphSvg}\n      </g>\n`;
        svg += `      <text x="${cx}" y="${cell.y + h - 5}" fill="#ecfdf5" font-size="9.5" font-weight="700" text-anchor="middle">${name}</text>\n`;
      } else {
        svg += `      <rect x="${cell.x}" y="${cell.y}" width="${w}" height="${h}" rx="5" fill="#111827" stroke="${color}" stroke-width="1.8" />\n`;

        // Badge top left
        svg += `      <rect x="${cell.x + 5}" y="${cell.y + 5}" width="28" height="12" rx="2" fill="${color}" fill-opacity="0.2" />\n`;
        svg += `      <text x="${cell.x + 19}" y="${cell.y + 14}" fill="${color}" font-size="7.5" font-weight="700" text-anchor="middle">${badge}</text>\n`;

        // Name
        svg += `      <text x="${cx}" y="${cell.y + 18}" fill="#f9fafb" font-size="10.5" font-weight="700" text-anchor="middle">${name}</text>\n`;

        // Vector glyph or fallback symbol
        if (glyphSvg) {
          svg += `      <g transform="translate(${cx}, ${cy - 24}) scale(0.65)" transform-origin="0 37.5">\n        ${glyphSvg}\n      </g>\n`;
        } else {
          svg += `      <text x="${cx}" y="${cy + 6}" fill="${color}" font-size="10" font-weight="600" text-anchor="middle">${symbol}</text>\n`;
        }

        // Value below
        const valStr =
          (cell.data?.["valueLabel"] as string | undefined) ||
          formatSpiceValue(cell.data?.["value"] as number | undefined, kind);
        if (valStr) {
          svg += `      <text x="${cx}" y="${cell.y + h - 6}" fill="#9ca3af" font-size="8.5" text-anchor="middle">${valStr}</text>\n`;
        }
      }

      // Terminal pin dots
      if (cell.ports?.items && cell.ports.items.length > 0) {
        for (const pt of cell.ports.items) {
          const px = cell.x + (pt.args?.x ?? w / 2);
          const py = cell.y + (pt.args?.y ?? h / 2);
          svg += `      <circle cx="${px}" cy="${py}" r="2.5" fill="${color}" />\n`;
        }
      } else {
        svg += `      <circle cx="${cx}" cy="${cell.y}" r="2.5" fill="${color}" />\n`;
        svg += `      <circle cx="${cx}" cy="${cell.y + h}" r="2.5" fill="${color}" />\n`;
      }
      svg += `    </g>\n`;
    }
  }
  svg += `  </g>\n`;

  svg += `</svg>\n`;
  return svg;
}
