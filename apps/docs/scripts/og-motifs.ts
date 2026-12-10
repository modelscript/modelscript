// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Domain-aware, deterministic procedural SVG right-column motifs for 1200x630
// Open Graph cards rendered via @resvg/resvg-js.

export type OgMotifId =
  | "power-grid"
  | "transient-wave"
  | "blt-matrix"
  | "zonotope-tube"
  | "cad-wireframe"
  | "circuit-schematic"
  | "enclave-lattice"
  | "digital-thread";

export interface MotifPalette {
  accent: string;
  accentSecondary: string;
}

const VALID_MOTIFS: ReadonlySet<string> = new Set<OgMotifId>([
  "power-grid",
  "transient-wave",
  "blt-matrix",
  "zonotope-tube",
  "cad-wireframe",
  "circuit-schematic",
  "enclave-lattice",
  "digital-thread",
]);

export function isOgMotifId(val: unknown): val is OgMotifId {
  return typeof val === "string" && VALID_MOTIFS.has(val.trim());
}

/**
 * FNV-1a 32-bit unsigned hash for deterministic per-slug seeding.
 */
export function hashString(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Mulberry32 PRNG returning deterministic floats in [0, 1).
 */
export function createRng(seed: string): () => number {
  let state = hashString(seed || "modelscript") || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function fmt(n: number): string {
  return n.toFixed(1);
}

function buildHaystack(parts: Array<string | string[] | undefined>): string {
  const tokens: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    if (Array.isArray(part)) {
      for (const item of part) {
        if (item) tokens.push(item.replace(/^#+/, "").toLowerCase());
      }
    } else {
      tokens.push(part.toLowerCase());
    }
  }
  return tokens.join(" ");
}

function hasAny(haystack: string, keywords: string[]): boolean {
  return keywords.some((kw) => haystack.includes(kw));
}

export function resolveDomainPalette(input: {
  tags?: string[];
  languageGroup?: string;
  routeLabel?: string;
  fallback?: MotifPalette;
}): MotifPalette {
  const group = input.languageGroup?.toLowerCase().trim() ?? "";
  const haystack = buildHaystack([input.tags, group, input.routeLabel]);

  if (
    group === "power" ||
    group === "nuclear" ||
    hasAny(haystack, ["power-systems", "psse", "openipsl", "energy", "powerworld", "gridlabd"])
  ) {
    return { accent: "#f59e0b", accentSecondary: "#38bdf8" };
  }

  if (
    group === "life-sciences" ||
    hasAny(haystack, ["physical-ai", "rlvr", "smt", "verification", "formal", "oracles", "zonotope"])
  ) {
    return { accent: "#34d399", accentSecondary: "#818cf8" };
  }

  if (
    hasAny(haystack, [
      "wasm",
      "blt",
      "tearing",
      "pantelides",
      "glr",
      "salsa",
      "algorithms",
      "compiler",
      "autodiff",
      "dae-arena",
    ])
  ) {
    return { accent: "#a78bfa", accentSecondary: "#22d3ee" };
  }

  if (
    group === "geometry" ||
    group === "cad" ||
    group === "robotics" ||
    group === "aerospace" ||
    group === "automotive" ||
    group === "rail" ||
    group === "marine" ||
    group === "buildings" ||
    hasAny(haystack, ["cad", "step", "spatial", "robotics", "aerospace", "automotive", "turbine", "csg"])
  ) {
    return { accent: "#2dd4bf", accentSecondary: "#60a5fa" };
  }

  if (group === "electronics" || hasAny(haystack, ["electronics", "spice", "hdl", "eda", "verilog", "vhdl"])) {
    return { accent: "#38bdf8", accentSecondary: "#f472b6" };
  }

  if (
    group === "integration" ||
    group === "oil-gas" ||
    group === "process" ||
    hasAny(haystack, ["network", "enterprise", "hpc", "appliance", "integration", "air-gapped"])
  ) {
    return { accent: "#c084fc", accentSecondary: "#38bdf8" };
  }

  return input.fallback ?? { accent: "#38bdf8", accentSecondary: "#818cf8" };
}

export function selectOgMotif(input: {
  motif?: string;
  tags?: string[];
  eyebrow?: string;
  routeLabel?: string;
  title?: string;
  languageGroup?: string;
}): OgMotifId {
  if (isOgMotifId(input.motif)) {
    return input.motif.trim() as OgMotifId;
  }

  const group = input.languageGroup?.toLowerCase().trim() ?? "";
  if (group === "power" || group === "nuclear") return "power-grid";
  if (
    group === "geometry" ||
    group === "aerospace" ||
    group === "automotive" ||
    group === "marine" ||
    group === "buildings"
  ) {
    return "cad-wireframe";
  }
  if (group === "electronics") return "circuit-schematic";
  if (group === "robotics") return "zonotope-tube";
  if (group === "integration" || group === "rail") return "enclave-lattice";
  if (group === "oil-gas" || group === "process" || group === "life-sciences") return "transient-wave";

  const haystack = buildHaystack([input.tags, input.routeLabel, input.eyebrow, input.title]);

  if (
    hasAny(haystack, [
      "power-systems",
      "psse",
      "openipsl",
      "grid",
      "substation",
      "ieee",
      "emt",
      "powerworld",
      "gridlabd",
    ])
  ) {
    return "power-grid";
  }

  if (
    hasAny(haystack, [
      "physical-ai",
      "rlvr",
      "zonotope",
      "smt",
      "chc",
      "verification",
      "oracle",
      "abstract-interpretation",
      "formal",
    ])
  ) {
    return "zonotope-tube";
  }

  if (
    hasAny(haystack, [
      "blt",
      "tearing",
      "pantelides",
      "glr",
      "salsa",
      "dae-arena",
      "linear-memory",
      "graph-rewriting",
      "autodiff",
      "algorithms",
      "wasm",
    ])
  ) {
    return "blt-matrix";
  }

  if (hasAny(haystack, ["cad", "step", "spatial", "turbine", "csg", "geometry", "scad", "stl", "ifc"])) {
    return "cad-wireframe";
  }

  if (hasAny(haystack, ["spice", "verilog", "vhdl", "circuit", "eda", "pdk", "pcb", "gerber", "electronics"])) {
    return "circuit-schematic";
  }

  if (
    hasAny(haystack, [
      "enterprise",
      "appliance",
      "air-gapped",
      "hpc",
      "network",
      "federation",
      "enclave",
      "ci-cd",
      "security",
    ])
  ) {
    return "enclave-lattice";
  }

  if (
    hasAny(haystack, ["simulation", "solver", "transient", "benchmark", "parity", "ode", "dae", "fmu", "surrogate"])
  ) {
    return "transient-wave";
  }

  if (group === "core") {
    return "digital-thread";
  }

  return "digital-thread";
}

interface MotifRenderContext {
  rng: () => number;
  accent: string;
  accentSecondary: string;
  isLight: boolean;
  panelFill: string;
  panelOpacity: string;
  panelStroke: string;
  panelStrokeOpacity: string;
  cardBg: string;
  wireStroke: string;
  nodeFill: string;
}

function renderPowerGridMotif({
  rng,
  accent,
  accentSecondary,
  isLight,
  panelFill,
  panelOpacity,
  panelStroke,
  panelStrokeOpacity,
  wireStroke,
  nodeFill,
}: MotifRenderContext): string {
  const busY1 = 212 + (rng() - 0.5) * 18;
  const busY2 = 296 + (rng() - 0.5) * 16;
  const busY3 = 382 + (rng() - 0.5) * 14;
  const xLeft = 860 + rng() * 14;
  const xMid = 978 + (rng() - 0.5) * 20;
  const xRight = 1096 - rng() * 14;

  // Damped frequency swing curve in bottom oscilloscope strip
  const freq = 2.4 + rng() * 1.4;
  const phase = rng() * Math.PI * 0.8;
  const decay = 0.011 + rng() * 0.005;
  const wavePts: string[] = [];
  for (let i = 0; i <= 28; i++) {
    const t = i / 28;
    const x = 852 + t * 252;
    const env = Math.exp(-decay * t * 180);
    const y = 426 - Math.sin(t * Math.PI * freq + phase) * 26 * env;
    wavePts.push(`${i === 0 ? "M" : "L"} ${fmt(x)} ${fmt(y)}`);
  }

  return `
    <!-- Substation busbars -->
    <line x1="${fmt(xLeft)}" y1="${fmt(busY1)}" x2="${fmt(xRight)}" y2="${fmt(busY1)}" stroke="${accent}" stroke-opacity="0.72" stroke-width="3.2" stroke-linecap="round" />
    <line x1="${fmt(xLeft + 14)}" y1="${fmt(busY2)}" x2="${fmt(xRight - 10)}" y2="${fmt(busY2)}" stroke="${accentSecondary}" stroke-opacity="0.68" stroke-width="3.2" stroke-linecap="round" />
    <line x1="${fmt(xLeft + 26)}" y1="${fmt(busY3)}" x2="${fmt(xRight - 22)}" y2="${fmt(busY3)}" stroke="${accent}" stroke-opacity="0.52" stroke-width="2.6" stroke-linecap="round" />

    <!-- Transmission tie lines -->
    <path d="M ${fmt(xLeft + 34)} ${fmt(busY1)} L ${fmt(xLeft + 34)} ${fmt(busY2)} M ${fmt(xMid)} ${fmt(busY1)} L ${fmt(xMid)} ${fmt(busY3)} M ${fmt(xRight - 36)} ${fmt(busY2)} L ${fmt(xRight - 36)} ${fmt(busY3)}" stroke="${wireStroke}" stroke-opacity="${isLight ? "0.42" : "0.34"}" stroke-width="1.6" fill="none" />
    <path d="M ${fmt(xLeft + 34)} ${fmt(busY2)} L ${fmt(xMid)} ${fmt(busY1)} M ${fmt(xMid)} ${fmt(busY2)} L ${fmt(xRight - 36)} ${fmt(busY1)}" stroke="${accentSecondary}" stroke-opacity="0.44" stroke-width="1.5" stroke-dasharray="5 4" fill="none" />

    <!-- Generator & transformer symbols -->
    <circle cx="${fmt(xLeft + 34)}" cy="${fmt(busY1 - 30)}" r="15" fill="${accent}" fill-opacity="0.14" stroke="${accent}" stroke-width="1.8" />
    <path d="M ${fmt(xLeft + 27)} ${fmt(busY1 - 30)} Q ${fmt(xLeft + 31)} ${fmt(busY1 - 38)} ${fmt(xLeft + 34)} ${fmt(busY1 - 30)} T ${fmt(xLeft + 41)} ${fmt(busY1 - 30)}" stroke="${accent}" stroke-width="1.6" fill="none" />
    <line x1="${fmt(xLeft + 34)}" y1="${fmt(busY1 - 15)}" x2="${fmt(xLeft + 34)}" y2="${fmt(busY1)}" stroke="${accent}" stroke-width="1.6" />

    <circle cx="${fmt(xMid)}" cy="${fmt(busY2 - 12)}" r="10" fill="none" stroke="${accentSecondary}" stroke-width="1.8" />
    <circle cx="${fmt(xMid)}" cy="${fmt(busY2 + 4)}" r="10" fill="none" stroke="${accent}" stroke-width="1.8" />

    <!-- Bus nodes -->
    <circle cx="${fmt(xLeft + 34)}" cy="${fmt(busY1)}" r="4.5" fill="${nodeFill}" stroke="${accent}" stroke-width="2" />
    <circle cx="${fmt(xMid)}" cy="${fmt(busY1)}" r="4.5" fill="${accent}" />
    <circle cx="${fmt(xRight - 36)}" cy="${fmt(busY1)}" r="4" fill="${accentSecondary}" />
    <circle cx="${fmt(xLeft + 34)}" cy="${fmt(busY2)}" r="4" fill="${accentSecondary}" />
    <circle cx="${fmt(xRight - 36)}" cy="${fmt(busY2)}" r="4.5" fill="${nodeFill}" stroke="${accentSecondary}" stroke-width="2" />
    <circle cx="${fmt(xMid)}" cy="${fmt(busY3)}" r="4.5" fill="${accent}" />

    <!-- Transient rotor-angle swing trace -->
    <rect x="844" y="396" width="268" height="56" rx="8" fill="${panelFill}" fill-opacity="${isLight ? panelOpacity : "0.65"}" stroke="${panelStroke}" stroke-opacity="${panelStrokeOpacity}" stroke-width="1" />
    <line x1="852" y1="426" x2="1104" y2="426" stroke="#94a3b8" stroke-opacity="${isLight ? "0.38" : "0.2"}" stroke-width="1" stroke-dasharray="3 3" />
    <path d="${wavePts.join(" ")}" fill="none" stroke="url(#motif-edge)" stroke-width="2.2" stroke-linecap="round" />
  `;
}

function renderTransientWaveMotif({
  rng,
  accent,
  accentSecondary,
  isLight,
  panelFill,
  panelOpacity,
  panelStroke,
  panelStrokeOpacity,
  nodeFill,
}: MotifRenderContext): string {
  const x0 = 846;
  const width = 264;
  const yMid = 302;
  const freq1 = 2.6 + rng() * 1.8;
  const freq2 = 3.2 + rng() * 1.4;
  const phase = rng() * Math.PI;
  const damp1 = 1.6 + rng() * 1.1;

  const traceA: string[] = [];
  const traceB: string[] = [];
  const ticks: string[] = [];

  for (let i = 0; i <= 32; i++) {
    const t = i / 32;
    const x = x0 + t * width;
    const yA = yMid - Math.sin(t * Math.PI * freq1 + phase) * 86 * Math.exp(-damp1 * t);
    const yB = yMid - Math.cos(t * Math.PI * freq2 + phase * 0.6) * 58 * Math.exp(-damp1 * 0.75 * t);
    traceA.push(`${i === 0 ? "M" : "L"} ${fmt(x)} ${fmt(yA)}`);
    traceB.push(`${i === 0 ? "M" : "L"} ${fmt(x)} ${fmt(yB)}`);
    if (i > 0 && i < 32 && i % 6 === 0) {
      ticks.push(
        `<circle cx="${fmt(x)}" cy="${fmt(yA)}" r="3.4" fill="${nodeFill}" stroke="${accent}" stroke-width="1.6" />`,
      );
    }
  }

  const axisOp = isLight ? "0.42" : "0.24";
  const gridOp = isLight ? "0.24" : "0.1";

  return `
    <!-- Oscilloscope frame & graticule -->
    <rect x="838" y="176" width="280" height="264" rx="12" fill="${panelFill}" fill-opacity="${panelOpacity}" stroke="${panelStroke}" stroke-opacity="${panelStrokeOpacity}" stroke-width="1.1" />
    <line x1="846" y1="${yMid}" x2="1110" y2="${yMid}" stroke="#94a3b8" stroke-opacity="${axisOp}" stroke-width="1" />
    <line x1="846" y1="234" x2="1110" y2="234" stroke="#94a3b8" stroke-opacity="${gridOp}" stroke-width="1" stroke-dasharray="4 4" />
    <line x1="846" y1="370" x2="1110" y2="370" stroke="#94a3b8" stroke-opacity="${gridOp}" stroke-width="1" stroke-dasharray="4 4" />
    <line x1="912" y1="186" x2="912" y2="430" stroke="#94a3b8" stroke-opacity="${gridOp}" stroke-width="1" stroke-dasharray="4 4" />
    <line x1="978" y1="186" x2="978" y2="430" stroke="#94a3b8" stroke-opacity="${gridOp}" stroke-width="1" stroke-dasharray="4 4" />
    <line x1="1044" y1="186" x2="1044" y2="430" stroke="#94a3b8" stroke-opacity="${gridOp}" stroke-width="1" stroke-dasharray="4 4" />

    <!-- Reference and solver traces -->
    <path d="${traceB.join(" ")}" fill="none" stroke="${accentSecondary}" stroke-opacity="${isLight ? "0.75" : "0.65"}" stroke-width="1.8" stroke-dasharray="5 4" />
    <path d="${traceA.join(" ")}" fill="none" stroke="${accent}" stroke-opacity="0.92" stroke-width="2.6" stroke-linecap="round" />
    ${ticks.join("\n    ")}
  `;
}

function renderBltMatrixMotif({
  rng,
  accent,
  accentSecondary,
  isLight,
  panelFill,
  panelOpacity,
  panelStroke,
  panelStrokeOpacity,
  wireStroke,
}: MotifRenderContext): string {
  const n = 9;
  const cell = 24;
  const startX = 870;
  const startY = 196;
  const total = n * cell;

  // Partition into 3-4 diagonal strong-component blocks summing to 9
  const layouts = [
    [2, 3, 1, 3],
    [3, 2, 2, 2],
    [1, 3, 2, 3],
    [2, 2, 3, 2],
  ];
  const blocks = layouts[Math.floor(rng() * layouts.length)]!;

  const parts: string[] = [
    `<rect x="${startX - 10}" y="${startY - 10}" width="${total + 20}" height="${total + 20}" rx="10" fill="${panelFill}" fill-opacity="${isLight ? panelOpacity : "0.58"}" stroke="${panelStroke}" stroke-opacity="${panelStrokeOpacity}" stroke-width="1.1" />`,
  ];

  // Subtle grid lines
  const cellGridOp = isLight ? "0.22" : "0.08";
  for (let i = 1; i < n; i++) {
    const offset = i * cell;
    parts.push(
      `<line x1="${startX + offset}" y1="${startY}" x2="${startX + offset}" y2="${startY + total}" stroke="#94a3b8" stroke-opacity="${cellGridOp}" stroke-width="1" />`,
      `<line x1="${startX}" y1="${startY + offset}" x2="${startX + total}" y2="${startY + offset}" stroke="#94a3b8" stroke-opacity="${cellGridOp}" stroke-width="1" />`,
    );
  }

  // Diagonal blocks + nonzeros
  let cursor = 0;
  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const size = blocks[bIdx]!;
    const bx = startX + cursor * cell;
    const by = startY + cursor * cell;
    const bw = size * cell;
    const color = bIdx % 2 === 0 ? accent : accentSecondary;
    parts.push(
      `<rect x="${bx + 1.5}" y="${by + 1.5}" width="${bw - 3}" height="${bw - 3}" rx="4" fill="${color}" fill-opacity="0.14" stroke="${color}" stroke-opacity="0.72" stroke-width="1.5" />`,
    );
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (r === c || rng() > 0.35) {
          parts.push(
            `<rect x="${bx + c * cell + 6}" y="${by + r * cell + 6}" width="${cell - 12}" height="${cell - 12}" rx="2.5" fill="${color}" fill-opacity="${r === c ? "0.9" : "0.52"}" />`,
          );
        }
      }
    }
    cursor += size;
  }

  // Lower-triangular incidence dots
  for (let r = 2; r < n; r++) {
    for (let c = 0; c < r - 1; c++) {
      if (rng() > 0.68) {
        parts.push(
          `<circle cx="${startX + c * cell + cell / 2}" cy="${startY + r * cell + cell / 2}" r="3.2" fill="${wireStroke}" fill-opacity="0.48" />`,
        );
      }
    }
  }

  // Upper-triangular zero marker
  parts.push(
    `<text x="${startX + total - 24}" y="${startY + 28}" text-anchor="middle" fill="#64748b" fill-opacity="0.55" font-family="'JetBrains Mono', 'DejaVu Sans Mono', monospace" font-size="18" font-weight="700">0</text>`,
  );

  return parts.join("\n    ");
}

function renderZonotopeTubeMotif({ rng, accent, accentSecondary }: MotifRenderContext): string {
  const steps = 6;
  const startX = 860;
  const endX = 1094;
  const baseMidY = 310 + (rng() - 0.5) * 18;
  const curveAmp = 44 + rng() * 24;
  const curveSign = rng() > 0.5 ? 1 : -1;

  const nominalPts: Array<{ x: number; y: number }> = [];
  const upperPts: string[] = [];
  const lowerPts: string[] = [];
  const polys: string[] = [];

  for (let i = 0; i < steps; i++) {
    const t = i / (steps - 1);
    const x = startX + t * (endX - startX);
    const y = baseMidY + curveSign * Math.sin(t * Math.PI * 1.15) * curveAmp;
    nominalPts.push({ x, y });

    const rx = 20 + t * 14 + rng() * 6;
    const ry = 24 + Math.sin(t * Math.PI) * 16 + rng() * 8;
    const skew = (rng() - 0.5) * 14;

    const p0 = `${fmt(x - rx * 0.45 + skew)},${fmt(y - ry)}`;
    const p1 = `${fmt(x + rx)},${fmt(y - ry * 0.35)}`;
    const p2 = `${fmt(x + rx * 0.45 - skew)},${fmt(y + ry)}`;
    const p3 = `${fmt(x - rx)},${fmt(y + ry * 0.35)}`;

    const color = i % 2 === 0 ? accent : accentSecondary;
    polys.push(
      `<polygon points="${p0} ${p1} ${p2} ${p3}" fill="${color}" fill-opacity="${(0.11 + t * 0.08).toFixed(2)}" stroke="${color}" stroke-opacity="0.68" stroke-width="1.5" />`,
    );
    upperPts.push(`${i === 0 ? "M" : "L"} ${fmt(x)} ${fmt(y - ry - 10)}`);
    lowerPts.push(`${i === 0 ? "M" : "L"} ${fmt(x)} ${fmt(y + ry + 10)}`);
  }

  const nominalPath = nominalPts.map((p, idx) => `${idx === 0 ? "M" : "L"} ${fmt(p.x)} ${fmt(p.y)}`).join(" ");

  const dots = nominalPts
    .map(
      (p, idx) =>
        `<circle cx="${fmt(p.x)}" cy="${fmt(p.y)}" r="${idx === steps - 1 ? 4.8 : 3.5}" fill="#f8fafc" stroke="${accent}" stroke-width="1.8" />`,
    )
    .join("\n    ");

  return `
    <!-- Safety envelope bounds -->
    <path d="${upperPts.join(" ")}" fill="none" stroke="${accent}" stroke-opacity="0.35" stroke-width="1.4" stroke-dasharray="5 4" />
    <path d="${lowerPts.join(" ")}" fill="none" stroke="${accent}" stroke-opacity="0.35" stroke-width="1.4" stroke-dasharray="5 4" />

    <!-- Reachable-set zonotopes -->
    ${polys.join("\n    ")}

    <!-- Nominal verified trajectory -->
    <path d="${nominalPath}" fill="none" stroke="url(#motif-edge)" stroke-width="2.2" />
    ${dots}
  `;
}

function renderCadWireframeMotif({ rng, accent, accentSecondary, cardBg }: MotifRenderContext): string {
  const cx = 980;
  const cy = 304;
  const w = 82 + rng() * 18;
  const d = 56 + rng() * 14;
  const h = 66 + rng() * 18;
  const cos30 = 0.866;
  const sin30 = 0.5;

  const project = (x: number, y: number, z: number): [number, number] => [
    cx + (x - y) * cos30,
    cy + (x + y) * sin30 - z,
  ];

  const v = [
    project(-w * 0.5, -d * 0.5, -h * 0.5),
    project(w * 0.5, -d * 0.5, -h * 0.5),
    project(w * 0.5, d * 0.5, -h * 0.5),
    project(-w * 0.5, d * 0.5, -h * 0.5),
    project(-w * 0.5, -d * 0.5, h * 0.5),
    project(w * 0.5, -d * 0.5, h * 0.5),
    project(w * 0.5, d * 0.5, h * 0.5),
    project(-w * 0.5, d * 0.5, h * 0.5),
  ] as const;

  const pt = (idx: number): string => `${fmt(v[idx]![0])},${fmt(v[idx]![1])}`;
  const edge = (a: number, b: number): string =>
    `M ${fmt(v[a]![0])} ${fmt(v[a]![1])} L ${fmt(v[b]![0])} ${fmt(v[b]![1])}`;

  return `
    <!-- Isometric faces -->
    <polygon points="${pt(4)} ${pt(5)} ${pt(6)} ${pt(7)}" fill="${accent}" fill-opacity="0.1" stroke="${accent}" stroke-opacity="0.72" stroke-width="1.8" />
    <polygon points="${pt(0)} ${pt(1)} ${pt(5)} ${pt(4)}" fill="${accentSecondary}" fill-opacity="0.08" stroke="${accentSecondary}" stroke-opacity="0.65" stroke-width="1.6" />
    <polygon points="${pt(1)} ${pt(2)} ${pt(6)} ${pt(5)}" fill="${accent}" fill-opacity="0.06" stroke="${accent}" stroke-opacity="0.65" stroke-width="1.6" />

    <!-- Hidden back wireframe edges -->
    <path d="${edge(0, 3)} ${edge(3, 2)} ${edge(3, 7)}" fill="none" stroke="#94a3b8" stroke-opacity="0.32" stroke-width="1.2" stroke-dasharray="4 4" />

    <!-- Inscribed bore cylinder -->
    <ellipse cx="${fmt(cx)}" cy="${fmt(cy - h * 0.5 + 4)}" rx="${fmt(22 + rng() * 8)}" ry="${fmt(12 + rng() * 4)}" fill="none" stroke="${accentSecondary}" stroke-opacity="0.75" stroke-width="1.6" />
    <ellipse cx="${fmt(cx)}" cy="${fmt(cy + h * 0.25)}" rx="${fmt(22 + rng() * 8)}" ry="${fmt(12 + rng() * 4)}" fill="none" stroke="#94a3b8" stroke-opacity="0.28" stroke-width="1.2" stroke-dasharray="3 3" />

    <!-- GD&T leader & dimension line -->
    <line x1="${fmt(v[0]![0])}" y1="${fmt(v[0]![1] + 22)}" x2="${fmt(v[1]![0])}" y2="${fmt(v[1]![1] + 22)}" stroke="${accent}" stroke-opacity="0.6" stroke-width="1.2" />
    <line x1="${fmt(v[0]![0])}" y1="${fmt(v[0]![1] + 4)}" x2="${fmt(v[0]![0])}" y2="${fmt(v[0]![1] + 28)}" stroke="#94a3b8" stroke-opacity="0.35" stroke-width="1" />
    <line x1="${fmt(v[1]![0])}" y1="${fmt(v[1]![1] + 4)}" x2="${fmt(v[1]![0])}" y2="${fmt(v[1]![1] + 28)}" stroke="#94a3b8" stroke-opacity="0.35" stroke-width="1" />
    <polyline points="${fmt(v[5]![0])},${fmt(v[5]![1])} ${fmt(v[5]![0] + 22)},${fmt(v[5]![1] - 28)} ${fmt(v[5]![0] + 46)},${fmt(v[5]![1] - 28)}" fill="none" stroke="${accentSecondary}" stroke-opacity="0.7" stroke-width="1.3" />
    <rect x="${fmt(v[5]![0] + 46)}" y="${fmt(v[5]![1] - 38)}" width="28" height="20" rx="4" fill="${cardBg}" stroke="${accentSecondary}" stroke-opacity="0.7" stroke-width="1.2" />
  `;
}

function renderCircuitSchematicMotif({
  rng,
  accent,
  accentSecondary,
  cardBg,
  wireStroke,
  nodeFill,
}: MotifRenderContext): string {
  const yTop = 228 + (rng() - 0.5) * 14;
  const yBot = 374 + (rng() - 0.5) * 14;
  const xL = 876;
  const xM = 978 + (rng() - 0.5) * 18;
  const xR = 1078;

  return `
    <!-- Closed circuit loop -->
    <path d="M ${xL} ${fmt(yTop)} H ${fmt(xM - 22)} M ${fmt(xM + 22)} ${fmt(yTop)} H ${xR} V ${fmt((yTop + yBot) / 2 - 22)} M ${xR} ${fmt((yTop + yBot) / 2 + 22)} V ${fmt(yBot)} H ${xL} V ${fmt((yTop + yBot) / 2 + 20)} M ${xL} ${fmt((yTop + yBot) / 2 - 20)} V ${fmt(yTop)}" fill="none" stroke="${wireStroke}" stroke-opacity="0.48" stroke-width="1.8" />
    <line x1="${fmt(xM)}" y1="${fmt(yTop)}" x2="${fmt(xM)}" y2="${fmt(yBot)}" stroke="${accentSecondary}" stroke-opacity="0.45" stroke-width="1.6" />

    <!-- Voltage source (left) -->
    <circle cx="${xL}" cy="${fmt((yTop + yBot) / 2)}" r="20" fill="${accent}" fill-opacity="0.1" stroke="${accent}" stroke-width="1.8" />
    <line x1="${xL - 5}" y1="${fmt((yTop + yBot) / 2 - 6)}" x2="${xL + 5}" y2="${fmt((yTop + yBot) / 2 - 6)}" stroke="${accent}" stroke-width="1.8" />
    <line x1="${xL}" y1="${fmt((yTop + yBot) / 2 - 11)}" x2="${xL}" y2="${fmt((yTop + yBot) / 2 - 1)}" stroke="${accent}" stroke-width="1.8" />
    <line x1="${xL - 5}" y1="${fmt((yTop + yBot) / 2 + 7)}" x2="${xL + 5}" y2="${fmt((yTop + yBot) / 2 + 7)}" stroke="${accent}" stroke-width="1.8" />

    <!-- Resistor zigzag (top) -->
    <polyline points="${fmt(xM - 22)},${fmt(yTop)} ${fmt(xM - 15)},${fmt(yTop - 9)} ${fmt(xM - 7)},${fmt(yTop + 9)} ${fmt(xM + 1)},${fmt(yTop - 9)} ${fmt(xM + 9)},${fmt(yTop + 9)} ${fmt(xM + 16)},${fmt(yTop - 9)} ${fmt(xM + 22)},${fmt(yTop)}" fill="none" stroke="${accent}" stroke-width="2" stroke-linejoin="round" />

    <!-- Capacitor plates (middle branch) -->
    <rect x="${fmt(xM - 12)}" y="${fmt((yTop + yBot) / 2 - 10)}" width="24" height="20" fill="${cardBg}" />
    <line x1="${fmt(xM - 14)}" y1="${fmt((yTop + yBot) / 2 - 5)}" x2="${fmt(xM + 14)}" y2="${fmt((yTop + yBot) / 2 - 5)}" stroke="${accentSecondary}" stroke-width="2.2" />
    <line x1="${fmt(xM - 14)}" y1="${fmt((yTop + yBot) / 2 + 5)}" x2="${fmt(xM + 14)}" y2="${fmt((yTop + yBot) / 2 + 5)}" stroke="${accentSecondary}" stroke-width="2.2" />

    <!-- Inductor coils (right branch) -->
    <path d="M ${xR} ${fmt((yTop + yBot) / 2 - 22)} C ${xR + 14} ${fmt((yTop + yBot) / 2 - 16)}, ${xR + 14} ${fmt((yTop + yBot) / 2 - 6)}, ${xR} ${fmt((yTop + yBot) / 2)} C ${xR + 14} ${fmt((yTop + yBot) / 2 + 6)}, ${xR + 14} ${fmt((yTop + yBot) / 2 + 16)}, ${xR} ${fmt((yTop + yBot) / 2 + 22)}" fill="none" stroke="${accent}" stroke-width="2" />

    <!-- Ground & junctions -->
    <circle cx="${fmt(xM)}" cy="${fmt(yTop)}" r="4" fill="${nodeFill}" stroke="${accent}" stroke-width="1.8" />
    <circle cx="${fmt(xM)}" cy="${fmt(yBot)}" r="4" fill="${nodeFill}" stroke="${accentSecondary}" stroke-width="1.8" />
    <line x1="${fmt(xM)}" y1="${fmt(yBot)}" x2="${fmt(xM)}" y2="${fmt(yBot + 18)}" stroke="#94a3b8" stroke-opacity="0.6" stroke-width="1.6" />
    <line x1="${fmt(xM - 14)}" y1="${fmt(yBot + 18)}" x2="${fmt(xM + 14)}" y2="${fmt(yBot + 18)}" stroke="#94a3b8" stroke-opacity="0.6" stroke-width="1.6" />
    <line x1="${fmt(xM - 8)}" y1="${fmt(yBot + 24)}" x2="${fmt(xM + 8)}" y2="${fmt(yBot + 24)}" stroke="#94a3b8" stroke-opacity="0.5" stroke-width="1.6" />
  `;
}

function renderEnclaveLatticeMotif({
  rng,
  accent,
  accentSecondary,
  isLight,
  panelFill,
  panelOpacity,
  panelStroke,
  panelStrokeOpacity,
  nodeFill,
}: MotifRenderContext): string {
  const cols = 4;
  const rows = 3;
  const gapX = 58;
  const gapY = 58;
  const baseX = 890;
  const baseY = 236;
  const parts: string[] = [
    `<rect x="854" y="188" width="248" height="224" rx="18" fill="${accent}" fill-opacity="0.04" stroke="${accent}" stroke-opacity="0.28" stroke-width="1.4" stroke-dasharray="6 4" />`,
    `<rect x="866" y="200" width="224" height="200" rx="12" fill="${panelFill}" fill-opacity="${isLight ? panelOpacity : "0.5"}" stroke="${panelStroke}" stroke-opacity="${panelStrokeOpacity}" stroke-width="1" />`,
  ];

  for (let r = 0; r < rows; r++) {
    const y = baseY + r * gapY;
    parts.push(
      `<line x1="${baseX}" y1="${y}" x2="${baseX + (cols - 1) * gapX}" y2="${y}" stroke="${accentSecondary}" stroke-opacity="0.32" stroke-width="1.4" />`,
    );
  }
  for (let c = 0; c < cols; c++) {
    const x = baseX + c * gapX;
    parts.push(
      `<line x1="${x}" y1="${baseY}" x2="${x}" y2="${baseY + (rows - 1) * gapY}" stroke="${accent}" stroke-opacity="0.24" stroke-width="1.2" />`,
    );
  }

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = baseX + c * gapX;
      const y = baseY + r * gapY;
      const active = rng() > 0.3;
      const color = (r + c) % 2 === 0 ? accent : accentSecondary;
      if (active) {
        parts.push(`<circle cx="${x}" cy="${y}" r="10" fill="${color}" fill-opacity="0.18" />`);
        parts.push(`<circle cx="${x}" cy="${y}" r="4.5" fill="${nodeFill}" stroke="${color}" stroke-width="2" />`);
      } else {
        parts.push(`<circle cx="${x}" cy="${y}" r="4" fill="${color}" fill-opacity="0.48" />`);
      }
    }
  }

  return parts.join("\n    ");
}

function renderDigitalThreadMotif({ rng, accent, accentSecondary }: MotifRenderContext): string {
  const cx = 1002 + (rng() - 0.5) * 14;
  const cy = 300 + (rng() - 0.5) * 12;
  const nodeCount = 6;
  const pts: Array<{ x: number; y: number; r: number }> = [];

  for (let i = 0; i < nodeCount; i++) {
    const angle = (i / nodeCount) * Math.PI * 2 + (rng() - 0.5) * 0.32;
    const radius = 84 + rng() * 44;
    pts.push({
      x: cx + Math.cos(angle) * radius,
      y: cy + Math.sin(angle) * radius,
      r: 4 + rng() * 1.5,
    });
  }

  const loopPath = pts.map((p, idx) => `${idx === 0 ? "M" : "L"} ${fmt(p.x)} ${fmt(p.y)}`).join(" ") + " Z";
  const spokes = pts
    .filter((_, idx) => idx % 2 === 0)
    .map(
      (p) =>
        `<line x1="${fmt(cx)}" y1="${fmt(cy)}" x2="${fmt(p.x)}" y2="${fmt(p.y)}" stroke="${accent}" stroke-width="1.3" stroke-opacity="0.36" stroke-dasharray="4 4" />`,
    )
    .join("\n    ");

  const nodes = pts
    .map((p, idx) => {
      const col = idx % 2 === 0 ? accent : accentSecondary;
      return `<circle cx="${fmt(p.x)}" cy="${fmt(p.y)}" r="10" fill="${col}" fill-opacity="0.18" />
    <circle cx="${fmt(p.x)}" cy="${fmt(p.y)}" r="${fmt(p.r)}" fill="${idx % 3 === 0 ? "#f8fafc" : col}" stroke="${col}" stroke-width="1.8" />`;
    })
    .join("\n    ");

  return `
    <!-- Concentric engineering compass rings -->
    <circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="156" fill="none" stroke="#94a3b8" stroke-opacity="0.09" stroke-width="1" />
    <circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="118" fill="none" stroke="${accent}" stroke-opacity="0.18" stroke-width="1.2" stroke-dasharray="6 6" />
    <circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="76" fill="none" stroke="${accentSecondary}" stroke-opacity="0.22" stroke-width="1.2" />
    <circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="36" fill="${accent}" fill-opacity="0.06" stroke="${accent}" stroke-opacity="0.28" stroke-width="1.2" />

    <!-- Precision CAD crosshairs -->
    <line x1="836" y1="${fmt(cy)}" x2="1142" y2="${fmt(cy)}" stroke="#94a3b8" stroke-opacity="0.1" stroke-width="1" />
    <line x1="${fmt(cx)}" y1="142" x2="${fmt(cx)}" y2="474" stroke="#94a3b8" stroke-opacity="0.1" stroke-width="1" />

    <!-- Computable Digital Thread node graph -->
    <path d="${loopPath}" fill="none" stroke="url(#motif-edge)" stroke-width="2" stroke-opacity="0.58" />
    ${spokes}
    ${nodes}
    <circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="14" fill="${accent}" fill-opacity="0.22" />
    <circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="6.5" fill="#f8fafc" stroke="${accent}" stroke-width="2.4" />
  `;
}

export function renderOgMotif(opts: {
  motif: OgMotifId;
  seed: string;
  accent: string;
  accentSecondary: string;
  telemetryLabel?: string;
  watermarkText?: string;
  theme?: "dark" | "light";
}): string {
  const isLight = opts.theme === "light";
  const rng = createRng(`${opts.motif}:${opts.seed}`);
  const ctx: MotifRenderContext = {
    rng,
    accent: opts.accent,
    accentSecondary: opts.accentSecondary,
    isLight,
    panelFill: isLight ? "#f8fafc" : "#050811",
    panelOpacity: isLight ? "0.94" : "0.55",
    panelStroke: isLight ? "#cbd5e1" : "#94a3b8",
    panelStrokeOpacity: isLight ? "0.9" : "0.2",
    cardBg: isLight ? "#ffffff" : "#0a1020",
    wireStroke: isLight ? "#475569" : "#cbd5e1",
    nodeFill: isLight ? "#ffffff" : "#f8fafc",
  };

  let body: string;
  switch (opts.motif) {
    case "power-grid":
      body = renderPowerGridMotif(ctx);
      break;
    case "transient-wave":
      body = renderTransientWaveMotif(ctx);
      break;
    case "blt-matrix":
      body = renderBltMatrixMotif(ctx);
      break;
    case "zonotope-tube":
      body = renderZonotopeTubeMotif(ctx);
      break;
    case "cad-wireframe":
      body = renderCadWireframeMotif(ctx);
      break;
    case "circuit-schematic":
      body = renderCircuitSchematicMotif(ctx);
      break;
    case "enclave-lattice":
      body = renderEnclaveLatticeMotif(ctx);
      break;
    case "digital-thread":
    default:
      body = renderDigitalThreadMotif(ctx);
      break;
  }

  const watermark = opts.watermarkText
    ? `<text x="1108" y="210" text-anchor="end" fill="${opts.accent}" fill-opacity="0.09" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="64" font-weight="800">${escapeXml(opts.watermarkText.slice(0, 10))}</text>`
    : "";

  const telemetry = opts.telemetryLabel
    ? `<text x="1106" y="468" text-anchor="end" fill="${isLight ? "#475569" : "#cbd5e1"}" fill-opacity="${isLight ? "0.78" : "0.62"}" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="11.5" font-weight="700" letter-spacing="1.2">${escapeXml(opts.telemetryLabel.toUpperCase().slice(0, 24))}</text>`
    : "";

  const tickStrokeOp = isLight ? "0.45" : "0.28";

  return `<g opacity="0.94">
    ${watermark}
    ${body}
    <!-- Corner registration ticks -->
    <path d="M 836 164 v -14 h 14" stroke="#94a3b8" stroke-opacity="${tickStrokeOp}" stroke-width="1.4" fill="none" />
    <path d="M 1120 468 v 14 h -14" stroke="#94a3b8" stroke-opacity="${tickStrokeOp}" stroke-width="1.4" fill="none" />
    ${telemetry}
  </g>`;
}
