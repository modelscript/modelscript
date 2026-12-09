// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom IEEE Std 315 / IEC 60617 / ANSI C37.2 Power-Systems SVG Symbol Kernel.
 *
 * Pure string-based vector primitives (zero DOM / browser / X6 dependency) centered at (0, 0)
 * inside a nominal [-22..22] x [-16..16] frame so callers can embed them in either centered
 * schematics (PSCAD) or card-framed block diagrams (PSS/E) via `placeGlyph()`.
 *
 * All glyphs use `currentColor` for primary strokes/labels and translucent domain accents
 * (`fill-opacity`) so icons remain crisp in both light and dark IDE themes.
 */

export type SymbolStandard = "ieee315" | "iec60617";

export interface PowerSymbolPalette {
  stroke?: string | undefined;
  accent: string;
  fillOpacity?: number | undefined;
}

export interface PowerSymbolOptions {
  standard?: SymbolStandard | undefined;
  palette: PowerSymbolPalette;
}

export function escapeSvgText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Wraps centered symbol markup in an SVG `<g>` transform for non-origin placement/scaling.
 */
export function placeGlyph(body: string, cx: number, cy: number, scale = 1): string {
  const tx = Number.isInteger(cx) ? cx : Number(cx.toFixed(2));
  const ty = Number.isInteger(cy) ? cy : Number(cy.toFixed(2));
  if (scale === 1) {
    return tx === 0 && ty === 0 ? body : `<g transform="translate(${tx},${ty})">${body}</g>`;
  }
  const sc = Number(scale.toFixed(3));
  return `<g transform="translate(${tx},${ty}) scale(${sc})">${body}</g>`;
}

function strokeOf(opts: PowerSymbolOptions): string {
  return opts.palette.stroke ?? "currentColor";
}

function fillOp(opts: PowerSymbolOptions, fallback = 0.14): number {
  return opts.palette.fillOpacity ?? fallback;
}

// ============================================================================
// 1. PASSIVE ELEMENTS, BUSES, SWITCHES & ROUTING
// ============================================================================

export function resistorGlyph(opts: PowerSymbolOptions, variable = false): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const std = opts.standard ?? "ieee315";
  const core =
    std === "iec60617"
      ? `<line x1="-20" y1="0" x2="-12" y2="0" stroke="${st}" stroke-width="1.8"/>` +
        `<rect x="-12" y="-5" width="24" height="10" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.8"/>` +
        `<line x1="12" y1="0" x2="20" y2="0" stroke="${st}" stroke-width="1.8"/>`
      : `<path d="M -20 0 L -13 0 L -10 -6 L -5 6 L 0 -6 L 5 6 L 10 -6 L 13 0 L 20 0" fill="none" stroke="${st}" stroke-width="1.8" stroke-linejoin="round"/>`;
  const varArrow = variable
    ? `<line x1="-11" y1="10" x2="11" y2="-10" stroke="${ac}" stroke-width="1.4"/><polygon points="12,-11 7,-10 10,-6" fill="${ac}"/>`
    : "";
  return core + varArrow;
}

export function inductorGlyph(opts: PowerSymbolOptions, saturable = false): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const std = opts.standard ?? "ieee315";
  const core =
    std === "iec60617"
      ? `<line x1="-20" y1="0" x2="-12" y2="0" stroke="${st}" stroke-width="1.8"/>` +
        `<rect x="-12" y="-5" width="24" height="10" fill="${ac}" stroke="${st}" stroke-width="1.6"/>` +
        `<line x1="12" y1="0" x2="20" y2="0" stroke="${st}" stroke-width="1.8"/>`
      : `<path d="M -20 0 L -15 0 A 3.75 4 0 0 1 -7.5 0 A 3.75 4 0 0 1 0 0 A 3.75 4 0 0 1 7.5 0 A 3.75 4 0 0 1 15 0 L 20 0" fill="none" stroke="${st}" stroke-width="1.8"/>`;
  const sat = saturable
    ? `<path d="M -13 -8 L -5 -8 L 5 -12 L 13 -12" fill="none" stroke="${ac}" stroke-width="1.4"/>`
    : "";
  return core + sat;
}

export function hysteresisReactorGlyph(opts: PowerSymbolOptions): string {
  const ac = opts.palette.accent;
  return (
    inductorGlyph(opts, false) +
    `<path d="M -8 -12 C -2 -12 0 -4 6 -4 M 8 -4 C 2 -4 0 -12 -6 -12" fill="none" stroke="${ac}" stroke-width="1.3"/>`
  );
}

export function capacitorGlyph(opts: PowerSymbolOptions, variable = false): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const base =
    `<line x1="-20" y1="0" x2="-3.5" y2="0" stroke="${st}" stroke-width="1.8"/>` +
    `<line x1="-3.5" y1="-10" x2="-3.5" y2="10" stroke="${st}" stroke-width="2.1"/>` +
    `<line x1="3.5" y1="-10" x2="3.5" y2="10" stroke="${st}" stroke-width="2.1"/>` +
    `<line x1="3.5" y1="0" x2="20" y2="0" stroke="${st}" stroke-width="1.8"/>`;
  const varArrow = variable
    ? `<line x1="-11" y1="11" x2="11" y2="-11" stroke="${ac}" stroke-width="1.4"/><polygon points="12,-12 7,-11 10,-7" fill="${ac}"/>`
    : "";
  return base + varArrow;
}

export function rlcGlyph(opts: PowerSymbolOptions, label = "RLC", variable = false): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<rect x="-17" y="-10" width="34" height="20" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
    `<text x="0" y="3.5" text-anchor="middle" font-family="ui-monospace,monospace" font-size="8.5" font-weight="700" fill="${st}">${escapeSvgText(label)}</text>` +
    (variable
      ? `<line x1="-13" y1="13" x2="13" y2="-13" stroke="${ac}" stroke-width="1.4"/><polygon points="14,-14 9,-13 12,-9" fill="${ac}"/>`
      : "")
  );
}

export function arresterGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<line x1="-20" y1="0" x2="-11" y2="0" stroke="${st}" stroke-width="1.7"/>` +
    `<rect x="-11" y="-11" width="22" height="22" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
    `<path d="M -7 7 L -3 7 L 3 -7 L 7 -7" fill="none" stroke="${ac}" stroke-width="1.8" stroke-linecap="round"/>` +
    `<line x1="11" y1="0" x2="20" y2="0" stroke="${st}" stroke-width="1.7"/>`
  );
}

export function sparkGapGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<line x1="-20" y1="0" x2="-5" y2="0" stroke="${st}" stroke-width="1.8"/>` +
    `<polygon points="-5,-5 0,0 -5,5" fill="${ac}" stroke="${st}" stroke-width="1"/>` +
    `<polygon points="5,-5 0,0 5,5" fill="${ac}" stroke="${st}" stroke-width="1"/>` +
    `<line x1="5" y1="0" x2="20" y2="0" stroke="${st}" stroke-width="1.8"/>`
  );
}

export function groundGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<line x1="0" y1="-13" x2="0" y2="-1" stroke="${st}" stroke-width="1.9"/>` +
    `<line x1="-12" y1="-1" x2="12" y2="-1" stroke="${st}" stroke-width="2"/>` +
    `<line x1="-8" y1="4" x2="8" y2="4" stroke="${ac}" stroke-width="1.8"/>` +
    `<line x1="-4" y1="9" x2="4" y2="9" stroke="${ac}" stroke-width="1.6"/>`
  );
}

export function busBarGlyph(opts: PowerSymbolOptions, label = "BUS"): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<rect x="-4" y="-15" width="8" height="30" rx="1.5" fill="${ac}" fill-opacity="0.35" stroke="${st}" stroke-width="1.8"/>` +
    `<line x1="-16" y1="-7" x2="-4" y2="-7" stroke="${st}" stroke-width="1.5"/>` +
    `<line x1="4" y1="0" x2="16" y2="0" stroke="${st}" stroke-width="1.5"/>` +
    `<line x1="-16" y1="7" x2="-4" y2="7" stroke="${st}" stroke-width="1.5"/>` +
    (label
      ? `<text x="0" y="-17" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.5" font-weight="700" fill="${ac}">${escapeSvgText(label)}</text>`
      : "")
  );
}

export function switchGlyph(opts: PowerSymbolOptions, closed = false): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<line x1="-20" y1="0" x2="-9" y2="0" stroke="${st}" stroke-width="1.8"/>` +
    `<circle cx="-9" cy="0" r="2.2" fill="${ac}" stroke="${st}" stroke-width="1.2"/>` +
    `<circle cx="9" cy="0" r="2.2" fill="${ac}" stroke="${st}" stroke-width="1.2"/>` +
    (closed
      ? `<line x1="-9" y1="0" x2="9" y2="0" stroke="${ac}" stroke-width="2"/>`
      : `<line x1="-7" y1="-1" x2="8" y2="-8" stroke="${ac}" stroke-width="2" stroke-linecap="round"/>`) +
    `<line x1="9" y1="0" x2="20" y2="0" stroke="${st}" stroke-width="1.8"/>`
  );
}

export function shortJumperGlyph(opts: PowerSymbolOptions, tag = ""): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<line x1="-18" y1="0" x2="18" y2="0" stroke="${st}" stroke-width="2"/>` +
    `<circle cx="-9" cy="0" r="2.3" fill="${ac}"/>` +
    `<circle cx="9" cy="0" r="2.3" fill="${ac}"/>` +
    (tag
      ? `<text x="0" y="-6" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7" font-weight="700" fill="${ac}">${escapeSvgText(tag)}</text>`
      : "")
  );
}

export function tapPinGlyph(opts: PowerSymbolOptions, kind: "tap" | "pin" | "xnode" | "nodelabel" = "tap"): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  if (kind === "xnode") {
    return (
      `<circle cx="0" cy="0" r="9" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
      `<line x1="-5" y1="-5" x2="5" y2="5" stroke="${ac}" stroke-width="1.8"/>` +
      `<line x1="-5" y1="5" x2="5" y2="-5" stroke="${ac}" stroke-width="1.8"/>`
    );
  }
  if (kind === "nodelabel") {
    return (
      `<circle cx="-9" cy="0" r="3" fill="${ac}"/>` +
      `<path d="M -6 0 L 0 -8 L 16 -8 L 16 8 L 0 8 Z" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.5"/>` +
      `<text x="7" y="3" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7" font-weight="700" fill="${st}">N</text>`
    );
  }
  return (
    `<line x1="-16" y1="0" x2="16" y2="0" stroke="${st}" stroke-width="1.8"/>` +
    `<circle cx="0" cy="0" r="3.5" fill="${ac}" stroke="${st}" stroke-width="1.2"/>` +
    (kind === "tap" ? `<line x1="0" y1="0" x2="0" y2="12" stroke="${ac}" stroke-width="1.8"/>` : "")
  );
}

// ============================================================================
// 2. TRANSFORMERS, INSTRUMENT TFs, LINES & CABLES
// ============================================================================

export interface TransformerGlyphOptions extends PowerSymbolOptions {
  windings?: 2 | 3 | 4 | undefined;
  auto?: boolean | undefined;
  tapChanger?: boolean | undefined;
  saturable?: boolean | undefined;
  badge?: string | undefined;
}

export function transformerGlyph(opts: TransformerGlyphOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const std = opts.standard ?? "ieee315";
  const w = opts.windings ?? 2;
  let core = "";

  if (std === "ieee315") {
    // IEEE Std 315: paired semicircular winding arcs + magnetic core lines
    core =
      `<path d="M -11 -10 A 4 3.3 0 0 1 -11 -3.3 A 4 3.3 0 0 1 -11 3.3 A 4 3.3 0 0 1 -11 10" fill="none" stroke="${st}" stroke-width="1.8"/>` +
      `<path d="M 11 -10 A 4 3.3 0 0 0 11 -3.3 A 4 3.3 0 0 0 11 3.3 A 4 3.3 0 0 0 11 10" fill="none" stroke="${st}" stroke-width="1.8"/>` +
      `<line x1="-2" y1="-11" x2="-2" y2="11" stroke="${ac}" stroke-width="1.4"/>` +
      `<line x1="2" y1="-11" x2="2" y2="11" stroke="${ac}" stroke-width="1.4"/>`;
    if (w >= 3) {
      core += `<path d="M -6 12 A 3 3 0 0 1 0 12 A 3 3 0 0 1 6 12" fill="none" stroke="${st}" stroke-width="1.6"/>`;
    }
    if (w >= 4) {
      core += `<path d="M -6 -12 A 3 3 0 0 0 0 -12 A 3 3 0 0 0 6 -12" fill="none" stroke="${st}" stroke-width="1.6"/>`;
    }
  } else {
    // IEC 60617: overlapping winding circles + core lines
    core =
      `<circle cx="-7" cy="0" r="10" fill="${ac}" fill-opacity="${fillOp(opts, 0.1)}" stroke="${st}" stroke-width="1.7"/>` +
      `<circle cx="7" cy="0" r="10" fill="${ac}" fill-opacity="${fillOp(opts, 0.1)}" stroke="${st}" stroke-width="1.7"/>`;
    if (w >= 3) {
      core += `<circle cx="0" cy="8" r="7.5" fill="${ac}" fill-opacity="${fillOp(opts, 0.08)}" stroke="${st}" stroke-width="1.4"/>`;
    }
    if (w >= 4) {
      core += `<circle cx="0" cy="-8" r="7.5" fill="${ac}" fill-opacity="${fillOp(opts, 0.08)}" stroke="${st}" stroke-width="1.4"/>`;
    }
  }

  if (opts.auto) {
    core += `<path d="M -15 8 L -7 8 L 7 -8 L 15 -8" fill="none" stroke="${ac}" stroke-width="1.2" stroke-dasharray="2 1.5"/>`;
  }
  if (opts.tapChanger) {
    core += `<line x1="-14" y1="12" x2="14" y2="-12" stroke="${ac}" stroke-width="1.5"/><polygon points="15,-13 10,-12 13,-8" fill="${ac}"/>`;
  }
  if (opts.saturable) {
    core += `<path d="M -5 -13 L -1 -13 L 2 -16 L 6 -16" fill="none" stroke="${ac}" stroke-width="1.2"/>`;
  }
  if (opts.badge) {
    core += `<text x="0" y="-12" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.5" font-weight="700" fill="${ac}">${escapeSvgText(opts.badge)}</text>`;
  }
  return core;
}

export function ctGlyph(opts: PowerSymbolOptions, doubleCore = false): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<line x1="-20" y1="0" x2="20" y2="0" stroke="${st}" stroke-width="2"/>` +
    `<circle cx="${doubleCore ? -5 : 0}" cy="0" r="7.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${ac}" stroke-width="1.7"/>` +
    (doubleCore
      ? `<circle cx="5" cy="0" r="7.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${ac}" stroke-width="1.7"/>`
      : "") +
    `<line x1="0" y1="7.5" x2="0" y2="14" stroke="${st}" stroke-width="1.5"/>` +
    `<text x="11" y="-8" font-family="ui-monospace,monospace" font-size="6.5" font-weight="700" fill="${ac}">CT</text>`
  );
}

export function ptVtGlyph(opts: PowerSymbolOptions): string {
  const ac = opts.palette.accent;
  return (
    transformerGlyph({ ...opts, windings: 2 }) +
    `<text x="0" y="-12" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.5" font-weight="700" fill="${ac}">VT</text>`
  );
}

export function tlineTowerGlyph(opts: PowerSymbolOptions, isConfig = false): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const lines =
    `<line x1="-20" y1="-7" x2="20" y2="-7" stroke="${st}" stroke-width="1.6"/>` +
    `<line x1="-20" y1="0" x2="20" y2="0" stroke="${st}" stroke-width="1.6"/>` +
    `<line x1="-20" y1="7" x2="20" y2="7" stroke="${st}" stroke-width="1.6"/>` +
    `<path d="M -7 -13 L 0 13 L 7 -13 M -11 -4 L 11 -4" fill="none" stroke="${ac}" stroke-width="1.4" stroke-linejoin="round"/>`;
  return isConfig
    ? `<rect x="-20" y="-14" width="40" height="28" rx="3" fill="${ac}" fill-opacity="0.08" stroke="${ac}" stroke-width="1.1" stroke-dasharray="3 2"/>` +
        lines
    : lines;
}

export function cableCrossSectionGlyph(opts: PowerSymbolOptions, isConfig = false): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const body =
    `<circle cx="0" cy="0" r="13.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.7"/>` +
    `<circle cx="0" cy="0" r="8.5" fill="none" stroke="${ac}" stroke-width="1.2" stroke-dasharray="3 2"/>` +
    `<circle cx="-3" cy="-2" r="2.2" fill="${st}"/>` +
    `<circle cx="3" cy="-2" r="2.2" fill="${st}"/>` +
    `<circle cx="0" cy="3.5" r="2.2" fill="${st}"/>`;
  return isConfig
    ? body +
        `<rect x="-18" y="-15" width="36" height="30" rx="3" fill="none" stroke="${ac}" stroke-width="1" stroke-dasharray="2 2"/>`
    : body;
}

export function piSectionGlyph(opts: PowerSymbolOptions, doubleCct = false): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<line x1="-20" y1="-5" x2="20" y2="-5" stroke="${st}" stroke-width="1.8"/>` +
    `<rect x="-9" y="-9.5" width="18" height="9" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.4"/>` +
    `<line x1="-14" y1="-5" x2="-14" y2="5" stroke="${st}" stroke-width="1.4"/>` +
    `<line x1="-18" y1="5" x2="-10" y2="5" stroke="${ac}" stroke-width="1.7"/>` +
    `<line x1="-18" y1="9" x2="-10" y2="9" stroke="${ac}" stroke-width="1.7"/>` +
    `<line x1="14" y1="-5" x2="14" y2="5" stroke="${st}" stroke-width="1.4"/>` +
    `<line x1="10" y1="5" x2="18" y2="5" stroke="${ac}" stroke-width="1.7"/>` +
    `<line x1="10" y1="9" x2="18" y2="9" stroke="${ac}" stroke-width="1.7"/>` +
    (doubleCct ? `<line x1="-20" y1="-12" x2="20" y2="-12" stroke="${ac}" stroke-width="1.4"/>` : "")
  );
}

export function coupledLinesGlyph(opts: PowerSymbolOptions, count: 2 | 3 = 2): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  let s =
    `<line x1="-20" y1="-6" x2="20" y2="-6" stroke="${st}" stroke-width="1.7"/>` +
    `<line x1="-20" y1="${count === 3 ? 0 : 6}" x2="20" y2="${count === 3 ? 0 : 6}" stroke="${st}" stroke-width="1.7"/>`;
  if (count === 3) {
    s += `<line x1="-20" y1="6" x2="20" y2="6" stroke="${st}" stroke-width="1.7"/>`;
  }
  s += `<path d="M -5 -10 Q -9 0 -5 10 M 5 -10 Q 9 0 5 10" fill="none" stroke="${ac}" stroke-width="1.4"/>`;
  return s;
}

// ============================================================================
// 3. SOURCES, RENEWABLES & ROTATING MACHINES
// ============================================================================

export function voltageSourceGlyph(opts: PowerSymbolOptions, kind: "ac" | "dc" | "harmonic" | "surge" = "ac"): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const shell = `<circle cx="0" cy="0" r="13.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.7"/>`;
  if (kind === "dc") {
    return (
      shell +
      `<path d="M -5 -5 H 1 M -2 -8 V -2" stroke="${ac}" stroke-width="1.6"/>` +
      `<line x1="-5" y1="6" x2="1" y2="6" stroke="${st}" stroke-width="1.6"/>`
    );
  }
  if (kind === "harmonic") {
    return (
      shell +
      `<path d="M -9 0 Q -6 -8 -3 0 T 3 0 T 9 0" fill="none" stroke="${ac}" stroke-width="1.6"/>` +
      `<text x="0" y="10" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6" font-weight="700" fill="${st}">HARM</text>`
    );
  }
  if (kind === "surge") {
    return (
      shell +
      `<path d="M -9 5 L -4 5 L -1 -7 L 3 3 L 9 5" fill="none" stroke="${ac}" stroke-width="1.6" stroke-linejoin="round"/>`
    );
  }
  return (
    shell + `<path d="M -8 0 Q -4 -8 0 0 T 8 0" fill="none" stroke="${ac}" stroke-width="1.7" stroke-linecap="round"/>`
  );
}

export function currentSourceGlyph(opts: PowerSymbolOptions, dependent = false): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const shell = dependent
    ? `<polygon points="0,-14 15,0 0,14 -15,0" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.7"/>`
    : `<circle cx="0" cy="0" r="13.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.7"/>`;
  return (
    shell +
    `<line x1="-8" y1="0" x2="6" y2="0" stroke="${ac}" stroke-width="1.9"/>` +
    `<polygon points="9,0 3,-4 3,4" fill="${ac}"/>`
  );
}

export function dependentVoltageSourceGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<polygon points="0,-14 15,0 0,14 -15,0" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.7"/>` +
    `<path d="M -4 -4 H 4 M 0 -7 V -1" stroke="${ac}" stroke-width="1.5"/>` +
    `<line x1="-4" y1="5" x2="4" y2="5" stroke="${st}" stroke-width="1.5"/>`
  );
}

export function batteryGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<line x1="-20" y1="0" x2="-8" y2="0" stroke="${st}" stroke-width="1.8"/>` +
    `<line x1="-8" y1="-11" x2="-8" y2="11" stroke="${st}" stroke-width="2"/>` +
    `<line x1="-2" y1="-5.5" x2="-2" y2="5.5" stroke="${ac}" stroke-width="2.8"/>` +
    `<line x1="4" y1="-11" x2="4" y2="11" stroke="${st}" stroke-width="2"/>` +
    `<line x1="10" y1="-5.5" x2="10" y2="5.5" stroke="${ac}" stroke-width="2.8"/>` +
    `<line x1="10" y1="0" x2="20" y2="0" stroke="${st}" stroke-width="1.8"/>`
  );
}

export function pvSourceGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<circle cx="0" cy="1" r="12" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
    `<polygon points="-5,-5 5,1 -5,7" fill="${ac}" fill-opacity="0.3" stroke="${st}" stroke-width="1.3"/>` +
    `<line x1="5" y1="-5" x2="5" y2="7" stroke="${st}" stroke-width="1.6"/>` +
    `<path d="M -14 -13 L -7 -7 M -7 -14 L 0 -8" stroke="${ac}" stroke-width="1.4" stroke-linecap="round"/>` +
    `<polygon points="-6,-6 -10,-7 -7,-10" fill="${ac}"/>` +
    `<polygon points="1,-7 -3,-8 0,-11" fill="${ac}"/>`
  );
}

export function mpptGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<rect x="-18" y="-12" width="36" height="24" rx="2.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.4"/>` +
    `<path d="M -13 8 Q -2 -10 7 -4 T 13 8" fill="none" stroke="${ac}" stroke-width="1.6"/>` +
    `<circle cx="3" cy="-5" r="2.2" fill="${st}"/>` +
    `<text x="-4" y="8" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.5" font-weight="700" fill="${st}">MPP</text>`
  );
}

export type SyncMachineVariant = "classical" | "transient" | "round" | "salient" | "gentpj" | "generic";

export function syncMachineGlyph(opts: PowerSymbolOptions, variant: SyncMachineVariant = "generic"): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  if (variant === "gentpj") {
    return (
      `<circle cx="-6" cy="0" r="11.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
      `<path d="M -12 0 Q -9 -6 -6 0 T 0 0" fill="none" stroke="${st}" stroke-width="1.5"/>` +
      `<path d="M 9 8 Q 12 8 15 1 T 20 -8" fill="none" stroke="${ac}" stroke-width="1.5" stroke-linecap="round"/>` +
      `<line x1="9" y1="8" x2="21" y2="8" stroke="${st}" stroke-width="0.9"/>`
    );
  }
  const base = `<circle cx="0" cy="0" r="13" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>`;
  if (variant === "round") {
    return (
      base +
      `<circle cx="0" cy="0" r="9.5" fill="none" stroke="${ac}" stroke-width="1" stroke-dasharray="2.5 2"/>` +
      `<path d="M -7 0 Q -3.5 -6 0 0 T 7 0" fill="none" stroke="${st}" stroke-width="1.5" stroke-linecap="round"/>`
    );
  }
  if (variant === "salient") {
    return (
      base +
      `<rect x="-3" y="-11" width="6" height="22" rx="1.5" fill="none" stroke="${ac}" stroke-width="1.1"/>` +
      `<path d="M -7 0 Q -3.5 -6 0 0 T 7 0" fill="none" stroke="${st}" stroke-width="1.5" stroke-linecap="round"/>`
    );
  }
  if (variant === "transient") {
    return (
      base +
      `<path d="M -7 -2 Q -3.5 -8 0 -2 T 7 -2" fill="none" stroke="${st}" stroke-width="1.5" stroke-linecap="round"/>` +
      `<text x="0" y="9" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.5" font-weight="700" fill="${ac}">E'</text>`
    );
  }
  if (variant === "classical") {
    return (
      base +
      `<path d="M -7 -2 Q -3.5 -8 0 -2 T 7 -2" fill="none" stroke="${st}" stroke-width="1.5" stroke-linecap="round"/>` +
      `<text x="0" y="9" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.5" font-weight="700" fill="${ac}">2°</text>`
    );
  }
  return (
    base +
    `<text x="0" y="1" text-anchor="middle" font-family="ui-monospace,monospace" font-size="8.5" font-weight="700" fill="${st}">SM</text>` +
    `<path d="M -6 7 Q -3 4 0 7 T 6 7" fill="none" stroke="${ac}" stroke-width="1.2"/>`
  );
}

export function inductionMachineGlyph(opts: PowerSymbolOptions, variant: "im" | "wrim" | "pm" | "dc" = "im"): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const tag = variant === "wrim" ? "WRIM" : variant === "pm" ? "PM" : variant === "dc" ? "DC" : "IM";
  const fSize = tag.length > 2 ? 7.5 : 10;
  return (
    `<circle cx="0" cy="0" r="13" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
    (variant === "dc"
      ? `<line x1="-15" y1="-4" x2="-12" y2="-4" stroke="${st}" stroke-width="2.4"/>` +
        `<line x1="12" y1="-4" x2="15" y2="-4" stroke="${st}" stroke-width="2.4"/>`
      : "") +
    `<text x="0" y="3.5" text-anchor="middle" font-family="ui-monospace,monospace" font-size="${fSize}" font-weight="700" fill="${st}">${tag}</text>`
  );
}

export function windTurbineGlyph(opts: PowerSymbolOptions, kind: "turbine" | "ind" | "dfag" = "turbine"): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const blades =
    `<circle cx="${kind === "turbine" ? 0 : -8}" cy="${kind === "turbine" ? 0 : -1}" r="2.2" fill="${st}"/>` +
    (kind === "turbine"
      ? `<path d="M 0 -2.5 L -3 -14 L 3 -12 Z M 2 2 L 13 7 L 9 11 Z M -2 2 L -13 8 L -9 3 Z" fill="${ac}" fill-opacity="0.3" stroke="${st}" stroke-width="1.3" stroke-linejoin="round"/>`
      : `<path d="M -8 -3 L -10 -12 L -6 -8 Z M -6 0 L 2 4 L -3 4 Z M -10 0 L -18 4 L -13 -1 Z" fill="${ac}" fill-opacity="0.35" stroke="${st}" stroke-width="1.1" stroke-linejoin="round"/>`);
  if (kind === "turbine") return blades;
  if (kind === "ind") {
    return (
      blades +
      `<circle cx="11" cy="0" r="8.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.4"/>` +
      `<text x="11" y="3" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7" font-weight="700" fill="${st}">IG</text>`
    );
  }
  // dfag (Type 3 DFIG)
  return (
    blades +
    `<rect x="4" y="-9" width="16" height="18" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.3"/>` +
    `<path d="M 7 -1 Q 9.5 -6 12 -1 T 17 -1" fill="none" stroke="${st}" stroke-width="1.3"/>` +
    `<text x="12" y="6.5" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6" font-weight="700" fill="${ac}">DFG</text>`
  );
}

export function turbineGlyph(
  opts: PowerSymbolOptions,
  kind: "steam" | "reheat" | "gas" | "ggov" | "diesel" | "hydro" | "hydro_pid" | "lcfb" | "generic" = "generic",
): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  if (kind === "steam" || kind === "reheat" || kind === "lcfb") {
    const valve =
      `<path d="M -18 -5 L -9 0 L -18 5 Z M 0 -5 L -9 0 L 0 5 Z" fill="${ac}" fill-opacity="0.2" stroke="${st}" stroke-width="1.2"/>` +
      `<line x1="-9" y1="-9" x2="-9" y2="0" stroke="${st}" stroke-width="1.2"/>` +
      `<line x1="-13" y1="-9" x2="-5" y2="-9" stroke="${st}" stroke-width="1.3"/>`;
    if (kind === "reheat") {
      return (
        valve +
        `<polygon points="3,-7 13,-4 13,4 3,7" fill="${ac}" fill-opacity="0.2" stroke="${st}" stroke-width="1.3"/>` +
        `<polygon points="14,-9 22,-6 22,6 14,9" fill="${ac}" fill-opacity="0.2" stroke="${st}" stroke-width="1.3"/>`
      );
    }
    if (kind === "lcfb") {
      return (
        valve +
        `<rect x="3" y="-8" width="17" height="16" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.3"/>` +
        `<text x="11.5" y="2.5" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.5" font-weight="700" fill="${ac}">FB</text>`
      );
    }
    return (
      valve +
      `<polygon points="3,-8 20,-4 20,4 3,8" fill="${ac}" fill-opacity="0.2" stroke="${st}" stroke-width="1.3"/>`
    );
  }
  if (kind === "gas" || kind === "ggov" || kind === "diesel") {
    const comp = `<polygon points="-19,-7 0,-3 0,3 -19,7" fill="${ac}" fill-opacity="0.16" stroke="${st}" stroke-width="1.3"/>`;
    if (kind === "diesel") {
      return (
        `<rect x="-18" y="-9" width="22" height="18" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.3"/>` +
        `<line x1="-13" y1="0" x2="-1" y2="0" stroke="${ac}" stroke-width="2"/>` +
        `<circle cx="-13" cy="0" r="2.2" fill="${st}"/>` +
        `<text x="13" y="3" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7" font-weight="700" fill="${ac}">ICE</text>`
      );
    }
    const flame = `<path d="M 6 6 Q 11 -9 17 6 Q 11 1 6 6 Z" fill="${ac}" fill-opacity="0.3" stroke="${ac}" stroke-width="1.3"/>`;
    const temp =
      kind === "ggov"
        ? `<line x1="19" y1="-8" x2="19" y2="6" stroke="${st}" stroke-width="1.4"/><circle cx="19" cy="7" r="2" fill="${ac}"/>`
        : "";
    return comp + `<line x1="0" y1="0" x2="5" y2="0" stroke="${st}" stroke-width="1.3"/>` + flame + temp;
  }
  if (kind === "hydro" || kind === "hydro_pid") {
    const penstock =
      `<path d="M -20 -7 H -4 L 6 5 H 20" fill="none" stroke="${ac}" stroke-width="2.6" stroke-linecap="round"/>` +
      `<path d="M -20 -1 H -7 L 3 11 H 20" fill="none" stroke="${st}" stroke-width="1.2"/>` +
      `<circle cx="11" cy="-3" r="5.5" fill="${ac}" fill-opacity="0.2" stroke="${st}" stroke-width="1.3"/>`;
    return kind === "hydro_pid"
      ? penstock +
          `<text x="-11" y="9" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.5" font-weight="700" fill="${ac}">PID</text>`
      : penstock;
  }
  return (
    `<polygon points="-17,-11 17,-6 17,6 -17,11" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
    `<text x="0" y="3" text-anchor="middle" font-family="ui-monospace,monospace" font-size="8" font-weight="700" fill="${st}">TURB</text>`
  );
}

export function drivetrain2MassGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<rect x="-20" y="-8" width="12" height="16" rx="2" fill="${ac}" fill-opacity="0.18" stroke="${st}" stroke-width="1.4"/>` +
    `<path d="M -8 0 L -4 -6 L 0 6 L 4 -6 L 8 0" fill="none" stroke="${ac}" stroke-width="1.5"/>` +
    `<rect x="8" y="-8" width="12" height="16" rx="2" fill="${ac}" fill-opacity="0.18" stroke="${st}" stroke-width="1.4"/>`
  );
}

export function pitchControlGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<path d="M -15 7 L 2 -9 L 9 -5 L -9 9 Z" fill="${ac}" fill-opacity="0.2" stroke="${st}" stroke-width="1.3"/>` +
    `<path d="M 11 -8 A 9 9 0 0 1 18 4" fill="none" stroke="${ac}" stroke-width="1.6" stroke-linecap="round"/>` +
    `<polygon points="18,6 14,1 20,0" fill="${ac}"/>`
  );
}

// ============================================================================
// 4. POWER ELECTRONICS, HVDC & FACTS
// ============================================================================

export function semiconductorGlyph(
  opts: PowerSymbolOptions,
  device: "diode" | "thyristor" | "gto" | "igbt" | "peswitch",
): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  if (device === "igbt") {
    return (
      `<line x1="-18" y1="0" x2="-6" y2="0" stroke="${st}" stroke-width="1.7"/>` +
      `<line x1="-6" y1="-9" x2="-6" y2="9" stroke="${ac}" stroke-width="1.8"/>` +
      `<line x1="-2" y1="-10" x2="-2" y2="10" stroke="${st}" stroke-width="2"/>` +
      `<line x1="-2" y1="-4" x2="10" y2="-11" stroke="${st}" stroke-width="1.7"/>` +
      `<line x1="-2" y1="4" x2="10" y2="11" stroke="${st}" stroke-width="1.7"/>` +
      `<polygon points="10,11 4,10 7,5" fill="${ac}"/>` +
      `<line x1="10" y1="-11" x2="18" y2="-11" stroke="${st}" stroke-width="1.6"/>` +
      `<line x1="10" y1="11" x2="18" y2="11" stroke="${st}" stroke-width="1.6"/>`
    );
  }
  const diode =
    `<line x1="-19" y1="0" x2="-7" y2="0" stroke="${st}" stroke-width="1.8"/>` +
    `<polygon points="-7,-9 8,0 -7,9" fill="${ac}" fill-opacity="${fillOp(opts, 0.22)}" stroke="${st}" stroke-width="1.6"/>` +
    `<line x1="8" y1="-9" x2="8" y2="9" stroke="${st}" stroke-width="2"/>` +
    `<line x1="8" y1="0" x2="19" y2="0" stroke="${st}" stroke-width="1.8"/>`;
  if (device === "diode") return diode;
  const gate = `<line x1="8" y1="5" x2="15" y2="12" stroke="${ac}" stroke-width="1.7"/>`;
  if (device === "gto") {
    return (
      diode +
      gate +
      `<polygon points="15,12 10,11 13,7" fill="${ac}"/>` +
      `<polygon points="8,5 13,6 10,10" fill="${ac}"/>`
    );
  }
  if (device === "peswitch") {
    return diode + gate + `<circle cx="15" cy="12" r="2" fill="${ac}"/>`;
  }
  return diode + gate;
}

export function converterAcDcGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<rect x="-18" y="-12" width="36" height="24" rx="2.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
    `<line x1="-18" y1="12" x2="18" y2="-12" stroke="${st}" stroke-width="1.2" opacity="0.65"/>` +
    `<text x="-8" y="-2" text-anchor="middle" font-family="ui-monospace,monospace" font-size="9" font-weight="700" fill="${ac}">~</text>` +
    `<text x="8" y="8" text-anchor="middle" font-family="ui-monospace,monospace" font-size="9" font-weight="700" fill="${ac}">=</text>`
  );
}

export function svcGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<line x1="-19" y1="-11" x2="19" y2="-11" stroke="${st}" stroke-width="1.8"/>` +
    `<line x1="0" y1="-11" x2="0" y2="-5" stroke="${st}" stroke-width="1.4"/>` +
    `<line x1="-10" y1="-5" x2="10" y2="-5" stroke="${st}" stroke-width="1.4"/>` +
    // Shunt capacitor branch
    `<line x1="-10" y1="-5" x2="-10" y2="1" stroke="${st}" stroke-width="1.3"/>` +
    `<line x1="-15" y1="1" x2="-5" y2="1" stroke="${ac}" stroke-width="1.8"/>` +
    `<line x1="-15" y1="5" x2="-5" y2="5" stroke="${ac}" stroke-width="1.8"/>` +
    `<line x1="-10" y1="5" x2="-10" y2="11" stroke="${st}" stroke-width="1.3"/>` +
    // Shunt TCR (anti-parallel thyristor pair)
    `<line x1="10" y1="-5" x2="10" y2="0" stroke="${st}" stroke-width="1.3"/>` +
    `<polygon points="5,0 10,6 15,0" fill="${ac}" fill-opacity="0.25" stroke="${st}" stroke-width="1.1"/>` +
    `<polygon points="5,9 10,3 15,9" fill="${ac}" fill-opacity="0.25" stroke="${st}" stroke-width="1.1"/>` +
    `<line x1="-10" y1="11" x2="10" y2="11" stroke="${st}" stroke-width="1.4"/>`
  );
}

export function tcscGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<line x1="-20" y1="0" x2="-12" y2="0" stroke="${st}" stroke-width="1.6"/>` +
    `<line x1="-12" y1="-7" x2="-12" y2="7" stroke="${st}" stroke-width="1.6"/>` +
    // Series capacitor top leg
    `<line x1="-12" y1="-7" x2="-2" y2="-7" stroke="${st}" stroke-width="1.3"/>` +
    `<line x1="-2" y1="-12" x2="-2" y2="-2" stroke="${ac}" stroke-width="1.8"/>` +
    `<line x1="2" y1="-12" x2="2" y2="-2" stroke="${ac}" stroke-width="1.8"/>` +
    `<line x1="2" y1="-7" x2="12" y2="-7" stroke="${st}" stroke-width="1.3"/>` +
    // Parallel thyristor-controlled reactor bottom leg
    `<line x1="-12" y1="7" x2="-5" y2="7" stroke="${st}" stroke-width="1.3"/>` +
    `<polygon points="-5,2 1,7 -5,12" fill="${ac}" fill-opacity="0.25" stroke="${st}" stroke-width="1.1"/>` +
    `<polygon points="6,2 0,7 6,12" fill="${ac}" fill-opacity="0.25" stroke="${st}" stroke-width="1.1"/>` +
    `<line x1="6" y1="7" x2="12" y2="7" stroke="${st}" stroke-width="1.3"/>` +
    `<line x1="12" y1="-7" x2="12" y2="7" stroke="${st}" stroke-width="1.6"/>` +
    `<line x1="12" y1="0" x2="20" y2="0" stroke="${st}" stroke-width="1.6"/>`
  );
}

export function statcomGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<line x1="-18" y1="-11" x2="18" y2="-11" stroke="${st}" stroke-width="1.9"/>` +
    `<line x1="0" y1="-11" x2="0" y2="-4" stroke="${st}" stroke-width="1.5"/>` +
    `<rect x="-12" y="-4" width="24" height="16" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.4"/>` +
    `<line x1="-12" y1="12" x2="12" y2="-4" stroke="${st}" stroke-width="1.1"/>` +
    `<path d="M -8 1 Q -5.5 -2 -3 1 T 2 1" fill="none" stroke="${ac}" stroke-width="1.3"/>` +
    `<line x1="2" y1="8" x2="9" y2="8" stroke="${ac}" stroke-width="1.5"/>`
  );
}

export function hvdc2tGlyph(opts: PowerSymbolOptions, vsc = false): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const tag = vsc ? "VSC" : "LCC";
  return (
    `<rect x="-21" y="-10" width="16" height="20" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.3"/>` +
    `<line x1="-21" y1="10" x2="-5" y2="-10" stroke="${st}" stroke-width="1.1"/>` +
    `<line x1="-5" y1="-5" x2="5" y2="-5" stroke="${ac}" stroke-width="1.8"/>` +
    `<line x1="-5" y1="5" x2="5" y2="5" stroke="${ac}" stroke-width="1.8"/>` +
    `<rect x="5" y="-10" width="16" height="20" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.3"/>` +
    `<line x1="5" y1="10" x2="21" y2="-10" stroke="${st}" stroke-width="1.1"/>` +
    `<text x="0" y="-11" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6" font-weight="700" fill="${ac}">${tag}</text>`
  );
}

// ============================================================================
// 5. SWITCHGEAR & ANSI C37.2 PROTECTION RELAYS
// ============================================================================

export function breakerGlyph(opts: PowerSymbolOptions, open = false): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const std = opts.standard ?? "ieee315";
  if (std === "iec60617") {
    return (
      `<line x1="-20" y1="0" x2="-9" y2="0" stroke="${st}" stroke-width="1.8"/>` +
      `<rect x="-9" y="-8" width="18" height="16" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
      (open
        ? `<line x1="-7" y1="2" x2="6" y2="-5" stroke="${ac}" stroke-width="1.9"/>`
        : `<line x1="-9" y1="0" x2="9" y2="0" stroke="${ac}" stroke-width="1.9"/>`) +
      `<line x1="-2" y1="-3" x2="2" y2="3" stroke="${st}" stroke-width="1.4"/>` +
      `<line x1="2" y1="-3" x2="-2" y2="3" stroke="${st}" stroke-width="1.4"/>` +
      `<line x1="9" y1="0" x2="20" y2="0" stroke="${st}" stroke-width="1.8"/>`
    );
  }
  // IEEE Std 315 circuit breaker square + contact cross
  return (
    `<line x1="-20" y1="0" x2="-9" y2="0" stroke="${st}" stroke-width="1.8"/>` +
    `<rect x="-9" y="-9" width="18" height="18" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.7"/>` +
    `<text x="0" y="3" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7.5" font-weight="700" fill="${ac}">52</text>` +
    `<line x1="9" y1="0" x2="20" y2="0" stroke="${st}" stroke-width="1.8"/>`
  );
}

export function faultGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return `<path d="M -3 -13 L -9 1 L 0 1 L -4 14 L 9 -1 L 0 -1 L 4 -13 Z" fill="${ac}" fill-opacity="0.28" stroke="${st}" stroke-width="1.5" stroke-linejoin="round"/>`;
}

export function distanceRelayGlyph(opts: PowerSymbolOptions, polygon = false, ansi = "21"): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const zone = polygon
    ? `<polygon points="-4,7 9,7 11,-9 -5,-5" fill="${ac}" fill-opacity="0.2" stroke="${ac}" stroke-width="1.5"/>`
    : `<circle cx="3" cy="-2" r="8.5" fill="${ac}" fill-opacity="0.2" stroke="${ac}" stroke-width="1.5"/>`;
  return (
    `<rect x="-19" y="-13" width="38" height="26" rx="2.5" fill="${ac}" fill-opacity="0.06" stroke="${st}" stroke-width="1.3"/>` +
    `<line x1="-15" y1="7" x2="15" y2="7" stroke="${st}" stroke-width="0.9" opacity="0.6"/>` +
    `<line x1="-5" y1="-11" x2="-5" y2="11" stroke="${st}" stroke-width="0.9" opacity="0.6"/>` +
    zone +
    `<text x="11" y="-5" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7" font-weight="700" fill="${st}">${escapeSvgText(ansi)}</text>`
  );
}

export function ansiRelayGlyph(opts: PowerSymbolOptions, ansiCode: string, subtitle = "", withCurve = true): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<rect x="-19" y="-12" width="38" height="24" rx="3" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.5"/>` +
    (withCurve
      ? `<path d="M -14 -8 Q -11 7 14 8" fill="none" stroke="${ac}" stroke-width="1.3" opacity="0.75"/>`
      : "") +
    `<text x="0" y="${subtitle ? -1 : 3.5}" text-anchor="middle" font-family="ui-monospace,monospace" font-size="9" font-weight="700" fill="${ac}">${escapeSvgText(ansiCode)}</text>` +
    (subtitle
      ? `<text x="0" y="8" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.5" font-weight="600" fill="${st}">${escapeSvgText(subtitle)}</text>`
      : "")
  );
}

export function trvEnvelopeGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<rect x="-19" y="-12" width="38" height="24" rx="2.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.5"/>` +
    `<path d="M -14 8 L -5 -7 L 14 -7 M -14 8 Q -7 -9 -1 0 T 13 -2" fill="none" stroke="${ac}" stroke-width="1.4"/>`
  );
}

export function seqFilterGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<circle cx="0" cy="0" r="13" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
    `<line x1="0" y1="0" x2="0" y2="-10" stroke="${ac}" stroke-width="1.7"/>` +
    `<line x1="0" y1="0" x2="9" y2="5" stroke="${ac}" stroke-width="1.7"/>` +
    `<line x1="0" y1="0" x2="-9" y2="5" stroke="${ac}" stroke-width="1.7"/>`
  );
}

// ============================================================================
// 6. LOGIC GATES, FLIP-FLOPS & Z-DOMAIN
// ============================================================================

export function logicGateGlyph(
  opts: PowerSymbolOptions,
  gate: "and" | "or" | "xor" | "not" | "nand" | "nor" | "xnor" | "generic" = "and",
): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const std = opts.standard ?? "ieee315";

  if (std === "iec60617") {
    const sym =
      gate === "and" || gate === "nand"
        ? "&amp;"
        : gate === "or" || gate === "nor"
          ? "≥1"
          : gate === "xor" || gate === "xnor"
            ? "=1"
            : gate === "not"
              ? "1"
              : "&amp;/≥1";
    const inv = gate === "not" || gate === "nand" || gate === "nor" || gate === "xnor";
    return (
      `<rect x="-14" y="-12" width="24" height="24" rx="1.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
      `<text x="-2" y="3.5" text-anchor="middle" font-family="ui-monospace,monospace" font-size="9" font-weight="700" fill="${ac}">${sym}</text>` +
      (inv ? `<circle cx="13" cy="0" r="2.6" fill="none" stroke="${st}" stroke-width="1.5"/>` : "")
    );
  }

  // IEEE Std 315 / MIL-STD-806 distinctive logic shapes
  const inv = gate === "not" || gate === "nand" || gate === "nor" || gate === "xnor";
  const bubble = inv ? `<circle cx="13" cy="0" r="2.6" fill="none" stroke="${st}" stroke-width="1.5"/>` : "";
  if (gate === "not") {
    return (
      `<polygon points="-13,-11 10,0 -13,11" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
      bubble
    );
  }
  if (gate === "or" || gate === "nor" || gate === "xor" || gate === "xnor") {
    const extraArc =
      gate === "xor" || gate === "xnor"
        ? `<path d="M -17 -11 Q -11 0 -17 11" fill="none" stroke="${ac}" stroke-width="1.6"/>`
        : "";
    return (
      extraArc +
      `<path d="M -13 -11 Q -7 0 -13 11 L -2 11 Q 8 9 11 0 Q 8 -9 -2 -11 Z" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
      bubble
    );
  }
  // AND / NAND / generic
  return (
    `<path d="M -14 -11 L -1 -11 A 11 11 0 0 1 -1 11 L -14 11 Z" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
    (gate === "generic"
      ? `<text x="-4" y="3" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7.5" font-weight="700" fill="${ac}">&amp;/≥1</text>`
      : "") +
    bubble
  );
}

export function flipFlopGlyph(opts: PowerSymbolOptions, kind: "sr" | "d" | "jk" | "edge" = "sr"): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const topIn = kind === "d" ? "D" : kind === "jk" ? "J" : kind === "edge" ? "▷" : "S";
  const botIn = kind === "d" ? "CLK" : kind === "jk" ? "K" : kind === "edge" ? "EN" : "R";
  return (
    `<rect x="-17" y="-13" width="34" height="26" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
    `<text x="-11" y="-3" font-family="ui-monospace,monospace" font-size="7.5" font-weight="700" fill="${ac}">${topIn}</text>` +
    `<text x="-11" y="9" font-family="ui-monospace,monospace" font-size="7.5" font-weight="700" fill="${st}">${botIn}</text>` +
    `<text x="10" y="3" text-anchor="middle" font-family="ui-monospace,monospace" font-size="8.5" font-weight="700" fill="${ac}">Q</text>`
  );
}

export function muxGlyph(opts: PowerSymbolOptions, label = "MUX"): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<polygon points="-14,-13 14,-8 14,8 -14,13" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
    `<text x="0" y="3" text-anchor="middle" font-family="ui-monospace,monospace" font-size="8" font-weight="700" fill="${st}">${escapeSvgText(label)}</text>`
  );
}

export function shiftRegGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<rect x="-18" y="-9" width="12" height="18" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.3"/>` +
    `<rect x="-6" y="-9" width="12" height="18" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.3"/>` +
    `<rect x="6" y="-9" width="12" height="18" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.3"/>` +
    `<path d="M -14 0 H 14" stroke="${ac}" stroke-width="1.3" stroke-dasharray="2 2"/>`
  );
}

// ============================================================================
// 7. CONTROL, IEEE 421.5 EXCITERS, LIMITERS, PSS, IBR, LOADS & CSMF
// ============================================================================

export function controlBlockGlyph(
  opts: PowerSymbolOptions,
  title: string,
  subtitle = "",
  curve = "",
  width = 40,
  height = 24,
): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const hw = width / 2;
  const hh = height / 2;
  return (
    `<rect x="${-hw}" y="${-hh}" width="${width}" height="${height}" rx="2.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.5"/>` +
    curve +
    `<text x="0" y="${subtitle ? -1 : 3.5}" text-anchor="middle" font-family="ui-monospace,monospace" font-size="${title.length > 6 ? 7.2 : 8.5}" font-weight="700" fill="${ac}">${escapeSvgText(title)}</text>` +
    (subtitle
      ? `<text x="0" y="8" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.5" font-weight="600" fill="${st}">${escapeSvgText(subtitle)}</text>`
      : "")
  );
}

export function exciterGlyph(
  opts: PowerSymbolOptions,
  variant: "sexs" | "scrx" | "dc" | "ac" | "st" | "st4b_pi" | "pid",
): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  if (variant === "sexs" || variant === "scrx") {
    const sum =
      `<circle cx="-18" cy="0" r="4.5" fill="none" stroke="${st}" stroke-width="1.2"/>` +
      `<path d="M -20 0 H -16 M -18 -2 V 2" stroke="${st}" stroke-width="1"/>` +
      `<line x1="-13.5" y1="0" x2="-9" y2="0" stroke="${st}" stroke-width="1.2"/>`;
    if (variant === "scrx") {
      return (
        sum +
        `<rect x="-9" y="-9" width="28" height="18" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.3"/>` +
        `<path d="M -5 5 L 0 5 L 9 -5 L 15 -5" fill="none" stroke="${ac}" stroke-width="1.4"/>` +
        `<path d="M 10 3 L 16 -4" stroke="${st}" stroke-width="1.2" stroke-dasharray="1.5 1.5"/>`
      );
    }
    return (
      sum +
      `<rect x="-9" y="-9" width="28" height="18" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.3"/>` +
      `<path d="M -5 5 L 0 5 L 10 -5 L 15 -5" fill="none" stroke="${ac}" stroke-width="1.5"/>`
    );
  }
  if (variant === "dc" || variant === "ac") {
    const leftBlock =
      `<rect x="-22" y="-8" width="18" height="16" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.2"/>` +
      `<text x="-13" y="3" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7.5" font-weight="700" fill="${st}">${variant === "dc" ? "DC" : "KA"}</text>` +
      `<line x1="-4" y1="0" x2="2" y2="0" stroke="${st}" stroke-width="1.2"/>`;
    if (variant === "dc") {
      return (
        leftBlock +
        `<circle cx="12" cy="0" r="9" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.3"/>` +
        `<line x1="6" y1="0" x2="18" y2="0" stroke="${ac}" stroke-width="1.4"/>`
      );
    }
    return (
      leftBlock +
      `<polygon points="2,-8 17,0 2,8" fill="${ac}" fill-opacity="0.2" stroke="${st}" stroke-width="1.3"/>` +
      `<line x1="17" y1="-8" x2="17" y2="8" stroke="${ac}" stroke-width="1.6"/>`
    );
  }
  if (variant === "st") {
    return (
      `<rect x="-21" y="-9" width="16" height="18" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.2"/>` +
      `<text x="-13" y="3" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7" font-weight="700" fill="${st}">ST</text>` +
      `<line x1="-5" y1="0" x2="1" y2="0" stroke="${st}" stroke-width="1.2"/>` +
      `<polygon points="1,-8 15,0 1,8" fill="${ac}" fill-opacity="0.2" stroke="${st}" stroke-width="1.3"/>` +
      `<line x1="15" y1="-8" x2="15" y2="8" stroke="${ac}" stroke-width="1.6"/>` +
      `<line x1="15" y1="4" x2="20" y2="9" stroke="${ac}" stroke-width="1.4"/>`
    );
  }
  // st4b_pi or pid
  const leftTxt = variant === "pid" ? "PID" : "PI";
  return (
    `<rect x="-22" y="-8" width="19" height="16" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.2"/>` +
    `<text x="-12.5" y="3" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7.5" font-weight="700" fill="${st}">${leftTxt}</text>` +
    `<line x1="-3" y1="0" x2="3" y2="0" stroke="${st}" stroke-width="1.2"/>` +
    `<rect x="3" y="-8" width="19" height="16" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.2"/>` +
    (variant === "pid"
      ? `<text x="12.5" y="3" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7" font-weight="700" fill="${ac}">AVR</text>`
      : `<path d="M 6 5 L 9 5 L 16 -5 L 19 -5" fill="none" stroke="${ac}" stroke-width="1.4"/>`)
  );
}

export function limiterGlyph(
  opts: PowerSymbolOptions,
  kind: "oel" | "uel" | "vhz" | "hard" | "rate" | "deadband" | "backlash" | "hysteresis",
): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const box = `<rect x="-19" y="-11" width="38" height="22" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.4"/>`;
  if (kind === "oel") {
    return (
      box +
      `<path d="M -14 6 L 2 -6 H 14" fill="none" stroke="${ac}" stroke-width="1.7" stroke-linecap="round"/>` +
      `<text x="-8" y="-3" font-family="ui-monospace,monospace" font-size="6.5" font-weight="700" fill="${st}">OEL</text>`
    );
  }
  if (kind === "uel") {
    return (
      box +
      `<path d="M -14 6 H -2 L 14 -6" fill="none" stroke="${ac}" stroke-width="1.7" stroke-linecap="round"/>` +
      `<text x="8" y="8" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.5" font-weight="700" fill="${st}">UEL</text>`
    );
  }
  if (kind === "vhz") {
    return (
      box +
      `<path d="M -13 6 L 12 -6" fill="none" stroke="${ac}" stroke-width="1.7"/>` +
      `<text x="-6" y="-2" font-family="ui-monospace,monospace" font-size="6.5" font-weight="700" fill="${st}">V/Hz</text>`
    );
  }
  if (kind === "rate") {
    return (
      box +
      `<path d="M -14 6 L -7 6 L 7 -6 L 14 -6" fill="none" stroke="${ac}" stroke-width="1.6"/>` +
      `<text x="-7" y="-3" font-family="ui-monospace,monospace" font-size="6" font-weight="700" fill="${st}">du/dt</text>`
    );
  }
  if (kind === "deadband") {
    return (
      box +
      `<path d="M -14 7 L -5 0 H 5 L 14 -7" fill="none" stroke="${ac}" stroke-width="1.7"/>` +
      `<line x1="0" y1="-9" x2="0" y2="9" stroke="${st}" stroke-width="0.7" stroke-dasharray="2 1.5"/>`
    );
  }
  if (kind === "backlash") {
    return box + `<path d="M -13 7 L 3 -7 H 9 L -3 7 H -9 L 13 -7" fill="none" stroke="${ac}" stroke-width="1.4"/>`;
  }
  if (kind === "hysteresis") {
    return (
      box +
      `<path d="M -14 6 H 4 L 6 -6 H 14 M 14 -6 H -4 L -6 6 H -14" fill="none" stroke="${ac}" stroke-width="1.4"/>`
    );
  }
  // hard saturation
  return (
    box +
    `<path d="M -14 7 H -7 L 7 -7 H 14" fill="none" stroke="${ac}" stroke-width="1.8" stroke-linecap="round"/>` +
    `<line x1="0" y1="-9" x2="0" y2="9" stroke="${st}" stroke-width="0.7" stroke-dasharray="2 1.5"/>`
  );
}

export function pssGlyph(opts: PowerSymbolOptions, variant: "single" | "dual" | "multiband"): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  if (variant === "multiband") {
    return (
      `<rect x="-20" y="-12" width="40" height="6" rx="1.5" fill="${ac}" fill-opacity="0.18" stroke="${st}" stroke-width="1.1"/>` +
      `<rect x="-20" y="-3" width="40" height="6" rx="1.5" fill="${ac}" fill-opacity="0.18" stroke="${st}" stroke-width="1.1"/>` +
      `<rect x="-20" y="6" width="40" height="6" rx="1.5" fill="${ac}" fill-opacity="0.18" stroke="${st}" stroke-width="1.1"/>` +
      `<text x="0" y="2" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.2" font-weight="700" fill="${st}">LF/IF/HF</text>`
    );
  }
  if (variant === "dual") {
    return (
      `<rect x="-21" y="-10" width="17" height="8" rx="1.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.1"/>` +
      `<rect x="-21" y="2" width="17" height="8" rx="1.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.1"/>` +
      `<circle cx="3" cy="0" r="4" fill="none" stroke="${st}" stroke-width="1.2"/>` +
      `<path d="M -4 -6 L 0 -3 M -4 6 L 0 3 M 7 0 H 11" stroke="${st}" stroke-width="1.1"/>` +
      `<rect x="11" y="-8" width="11" height="16" rx="1.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.2"/>` +
      `<text x="16.5" y="2.5" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.5" font-weight="700" fill="${ac}">LL</text>`
    );
  }
  return (
    `<rect x="-21" y="-8" width="18" height="16" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.2"/>` +
    `<path d="M -18 5 Q -13 -5 -6 -3" fill="none" stroke="${ac}" stroke-width="1.4"/>` +
    `<line x1="-3" y1="0" x2="3" y2="0" stroke="${st}" stroke-width="1.2"/>` +
    `<rect x="3" y="-8" width="18" height="16" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.2"/>` +
    `<text x="12" y="3" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7.5" font-weight="700" fill="${st}">LL</text>`
  );
}

export function ibrGlyph(opts: PowerSymbolOptions, variant: "regc" | "iec" | "reec" | "repc" | "dera" | "gfm"): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  if (variant === "gfm") {
    return (
      `<circle cx="0" cy="0" r="11.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${ac}" stroke-width="1.6" stroke-dasharray="3 2"/>` +
      `<path d="M -7 0 Q -3.5 -6 0 0 T 7 0" fill="none" stroke="${st}" stroke-width="1.5"/>` +
      `<text x="0" y="9" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6" font-weight="700" fill="${ac}">GFM</text>`
    );
  }
  if (variant === "regc" || variant === "iec") {
    return (
      converterAcDcGlyph(opts) +
      (variant === "iec"
        ? `<text x="0" y="-12" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6" font-weight="700" fill="${ac}">IEC</text>`
        : "")
    );
  }
  if (variant === "repc") {
    return (
      `<rect x="-20" y="-11" width="40" height="22" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.3"/>` +
      `<path d="M -14 5 L -6 -6 L 4 3 L 14 -7" fill="none" stroke="${ac}" stroke-width="1.5"/>` +
      `<text x="0" y="9" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6" font-weight="700" fill="${st}">PLANT</text>`
    );
  }
  if (variant === "dera") {
    return (
      `<rect x="-20" y="-11" width="40" height="22" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.3"/>` +
      `<rect x="-15" y="-6" width="8" height="12" rx="1" fill="${ac}" fill-opacity="0.25" stroke="${st}" stroke-width="1"/>` +
      `<rect x="-4" y="-6" width="8" height="12" rx="1" fill="${ac}" fill-opacity="0.25" stroke="${st}" stroke-width="1"/>` +
      `<rect x="7" y="-6" width="8" height="12" rx="1" fill="${ac}" fill-opacity="0.25" stroke="${st}" stroke-width="1"/>`
    );
  }
  // reec
  return (
    `<rect x="-20" y="-11" width="40" height="22" rx="2" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.3"/>` +
    `<path d="M -14 6 L -6 -5 L 4 5 L 14 -6" fill="none" stroke="${ac}" stroke-width="1.5" stroke-linejoin="round"/>` +
    `<circle cx="-6" cy="-5" r="1.8" fill="${st}"/>` +
    `<circle cx="4" cy="5" r="1.8" fill="${st}"/>`
  );
}

export function loadGlyph(
  opts: PowerSymbolOptions,
  variant: "zip" | "motor" | "stall" | "clod" | "cmpldw" | "generic" = "generic",
): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  if (variant === "zip" || variant === "generic") {
    return (
      `<polygon points="-12,-10 12,-10 0,11" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
      (variant === "zip"
        ? `<text x="0" y="-1" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7.5" font-weight="700" fill="${st}">ZIP</text>`
        : "")
    );
  }
  if (variant === "motor" || variant === "stall") {
    return (
      `<circle cx="0" cy="0" r="11.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.5"/>` +
      `<text x="0" y="${variant === "stall" ? 1 : 3.5}" text-anchor="middle" font-family="ui-monospace,monospace" font-size="9.5" font-weight="700" fill="${st}">M</text>` +
      (variant === "stall"
        ? `<text x="0" y="9" text-anchor="middle" font-family="ui-monospace,monospace" font-size="5.5" font-weight="700" fill="${ac}">1φ</text>`
        : "")
    );
  }
  if (variant === "cmpldw") {
    return (
      `<line x1="-18" y1="-10" x2="18" y2="-10" stroke="${st}" stroke-width="1.6"/>` +
      `<circle cx="-9" cy="3" r="7.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.2"/>` +
      `<text x="-9" y="5.5" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7" font-weight="700" fill="${st}">M</text>` +
      `<polygon points="3,-4 17,-4 10,10" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.2"/>` +
      `<line x1="0" y1="-10" x2="0" y2="-4" stroke="${ac}" stroke-width="1.3"/>`
    );
  }
  // clod
  return (
    `<circle cx="-10" cy="0" r="8.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.3"/>` +
    `<text x="-10" y="3" text-anchor="middle" font-family="ui-monospace,monospace" font-size="8" font-weight="700" fill="${st}">M</text>` +
    `<line x1="-1.5" y1="0" x2="4" y2="0" stroke="${st}" stroke-width="1.3"/>` +
    `<polygon points="4,-8 18,-8 11,8" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.3"/>`
  );
}

// ============================================================================
// 8. METERS, PROBES, I/O, FLAGS & SEQUENCERS
// ============================================================================

export function meterGlyph(opts: PowerSymbolOptions, sym: string): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const fs = sym.length >= 3 ? 7.5 : sym.length === 2 ? 8.5 : 10;
  return (
    `<circle cx="0" cy="0" r="12.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
    `<text x="0" y="3.5" text-anchor="middle" font-family="ui-monospace,monospace" font-size="${fs}" font-weight="700" fill="${ac}">${escapeSvgText(sym)}</text>`
  );
}

export function pgbScopeGlyph(opts: PowerSymbolOptions): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<rect x="-19" y="-12" width="38" height="24" rx="2.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
    `<path d="M -15 3 Q -9 -9 -3 3 T 9 3 T 15 -4" fill="none" stroke="${ac}" stroke-width="1.7" stroke-linecap="round"/>`
  );
}

export function interactiveControlGlyph(
  opts: PowerSymbolOptions,
  kind: "slider" | "dial" | "button" | "toggle",
): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  if (kind === "dial") {
    return (
      `<circle cx="0" cy="0" r="12.5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
      `<line x1="0" y1="0" x2="7.5" y2="-7.5" stroke="${ac}" stroke-width="2" stroke-linecap="round"/>` +
      `<circle cx="0" cy="0" r="2.2" fill="${st}"/>`
    );
  }
  if (kind === "button") {
    return (
      `<rect x="-16" y="-11" width="32" height="22" rx="4" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.5"/>` +
      `<circle cx="0" cy="0" r="6" fill="${ac}" stroke="${st}" stroke-width="1.3"/>`
    );
  }
  if (kind === "toggle") {
    return (
      `<rect x="-16" y="-10" width="32" height="20" rx="10" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.5"/>` +
      `<circle cx="6" cy="0" r="6.5" fill="${ac}"/>`
    );
  }
  return (
    `<rect x="-18" y="-10" width="36" height="20" rx="3" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.5"/>` +
    `<line x1="-12" y1="0" x2="12" y2="0" stroke="${st}" stroke-width="1.8"/>` +
    `<circle cx="3" cy="0" r="4.5" fill="${ac}"/>`
  );
}

export function signalFlagGlyph(
  opts: PowerSymbolOptions,
  badge: string,
  direction: "right" | "left" = "right",
): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  const pts = direction === "left" ? "-19,0 -10,-9 17,-9 17,9 -10,9" : "-17,-9 10,-9 19,0 10,9 -17,9";
  const tx = direction === "left" ? 2 : -2;
  return (
    `<polygon points="${pts}" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.5"/>` +
    `<text x="${tx}" y="3" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7.5" font-weight="700" fill="${ac}">${escapeSvgText(badge)}</text>`
  );
}

export function moduleFolderGlyph(opts: PowerSymbolOptions, badge: string): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<path d="M -21 -12 L -7 -12 L -3 -15 L 21 -15 L 21 14 L -21 14 Z" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.6"/>` +
    `<line x1="-21" y1="-8" x2="21" y2="-8" stroke="${st}" stroke-width="1"/>` +
    `<text x="0" y="5" text-anchor="middle" font-family="ui-monospace,monospace" font-size="8" font-weight="700" fill="${ac}">${escapeSvgText(badge)}</text>`
  );
}

export function sequencerGlyph(opts: PowerSymbolOptions, tag: string, sub = "SEQ"): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  return (
    `<rect x="-18" y="-12" width="36" height="24" rx="5" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.5"/>` +
    `<text x="0" y="-1" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7.5" font-weight="700" fill="${ac}">${escapeSvgText(tag)}</text>` +
    `<text x="0" y="8" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6" font-weight="600" fill="${st}">${escapeSvgText(sub)}</text>`
  );
}

export function annotationGlyph(opts: PowerSymbolOptions, kind: "note" | "arrow" = "note"): string {
  const st = strokeOf(opts);
  const ac = opts.palette.accent;
  if (kind === "arrow") {
    return `<path d="M -16 0 H 8 M 3 -6 L 14 0 L 3 6" fill="none" stroke="${ac}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  return (
    `<path d="M -16 -12 H 10 L 16 -6 V 12 H -16 Z" fill="${ac}" fill-opacity="${fillOp(opts)}" stroke="${st}" stroke-width="1.4"/>` +
    `<path d="M 10 -12 V -6 H 16" fill="none" stroke="${st}" stroke-width="1.2"/>` +
    `<line x1="-11" y1="-3" x2="11" y2="-3" stroke="${ac}" stroke-width="1.3"/>` +
    `<line x1="-11" y1="3" x2="7" y2="3" stroke="${ac}" stroke-width="1.3"/>`
  );
}
