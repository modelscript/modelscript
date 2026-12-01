// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Quantitative 2D Specialized Diagram & Headless SVG Rendering Verification Suite (Extra 17 Builders)
 *
 * Verifies the 17 remaining specialized 2D builders in `@modelscript/diagram` not covered by
 * `verify-rendering-2d.ts`:
 *   1. accelerator-lattice  (`accelerator-lattice-builder.ts`)
 *   2. climate-raster       (`climate-raster-builder.ts`)
 *   3. dicom-rt             (`dicom-rt-diagram-builder.ts`)
 *   4. hep-event            (`hep-event-builder.ts`)
 *   5. hydro                (`hydro-diagram-builder.ts`)
 *   6. igtl                 (`igtl-diagram-builder.ts`)
 *   7. neural-spike         (`neural-spike-builder.ts`)
 *   8. optical-bench        (`optical-bench-builder.ts`)
 *   9. pk                   (`pk-diagram-builder.ts`)
 *  10. plasma-fusion        (`plasma-fusion-builder.ts`)
 *  11. powerfactory         (`powerfactory-diagram-builder.ts`)
 *  12. pq                   (`pq-diagram-builder.ts`)
 *  13. quantum-chemistry    (`quantum-chemistry-builder.ts`)
 *  14. reaction-coordinate  (`reaction-coordinate-diagram-builder.ts`)
 *  15. scl                  (`scl-diagram-builder.ts`)
 *  16. sima                 (`sima-diagram-builder.ts`)
 *  17. tcc                  (`tcc-diagram-builder.ts`)
 *
 * Usage:
 *   npx tsx --tsconfig /dev/null scripts/bench/verify-rendering-2d-extra.ts
 *   npx tsx --tsconfig /dev/null scripts/bench/verify-rendering-2d-extra.ts --filter=pk,powerfactory
 *   npx tsx --tsconfig /dev/null scripts/bench/verify-rendering-2d-extra.ts --report-json=reports/render-2d-extra.json
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  attachSimulationTrajectoryToPkDiagram,
  buildPkDiagramFromGeneric,
  buildReactionCoordinateFromCantera,
  buildReactionCoordinateFromSteps,
  computeDalitzKinematics,
  computeEquilibriumMetrics,
  computeInvariantMassDistribution,
  computePsth,
  computeVibrationalSpectrum,
  generateFluxContours,
  lintAcceleratorLattice,
  lintClimateRaster,
  lintNeuralRecording,
  lintOpticalSystem,
  lintParticleEvent,
  lintQuantumChemistry,
  lintTokamakEquilibrium,
  parseCdlClimateGrid,
  parseGaussianDeck,
  parseGeqdsk,
  parseHepEvent,
  parseMadxLattice,
  parseNeuralRecording,
  parseOpticalSystem,
  renderAcceleratorLatticeSvg,
  renderClimateRasterSvg,
  renderDalitzPlotSvg,
  renderNeuralSpikeSvg,
  renderOpticalBenchSvg,
  renderPkDiagramSvg,
  renderPkDiagramSvgWithStreaming,
  renderPkSparklineSvg,
  renderPowerFactorySvg,
  renderPqDiagramSvg,
  renderQuantumChemistrySvg,
  renderReactionCoordinateSvg,
  renderSimaCatenaryProfileSvg,
  renderSimaMooringSpreadSvg,
  renderTccDiagramSvg,
  renderTokamakEquilibriumSvg,
  type ClimateRasterGrid,
  type Particle,
  type PowerFactoryDiagramModel,
} from "@modelscript/diagram";
import {
  renderDicomRtBevSvg,
  renderDicomRtDvhSvg,
  type DicomRtDocumentLike,
} from "@modelscript/diagram/dicom-rt-diagram-builder";
import { renderHydroNetworkSvg, type HydroDiagramData } from "@modelscript/diagram/hydro-diagram-builder";
import {
  renderIgtlTransformTreeSvg,
  type IgtlDocumentLike,
  type IgtlNavigationResultLike,
} from "@modelscript/diagram/igtl-diagram-builder";
import { renderSclSubstationSvg, type SclSubstationDiagramData } from "@modelscript/diagram/scl-diagram-builder";
import { computeVariableShape, parseNetcdf, sliceVariable, unpackVariableValues } from "@modelscript/netcdf";
import type { RenderCheckResult } from "./verify-rendering-2d.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const GOLDEN_IO_CACHE = path.resolve(REPO_ROOT, ".cache/golden-io");

function readCachedBytes(relPath: string): Uint8Array | null {
  const full = path.resolve(GOLDEN_IO_CACHE, relPath);
  if (!fs.existsSync(full)) return null;
  return new Uint8Array(fs.readFileSync(full));
}

// ── Quantitative Validation Helpers ──────────────────────────────────────────

interface SvgValidationResult {
  ok: boolean;
  reasons: string[];
  viewBox: [number, number, number, number] | null;
  primitiveCount: number;
  badAttrTokens: number;
  badTextTokens: number;
  bgColor: string | null;
  bgLuminance: number | null;
}

interface GraphEdgeCheck {
  id: string;
  source: string;
  target: string;
}

interface GraphValidationResult {
  ok: boolean;
  reasons: string[];
  nodeCount: number;
  edgeCount: number;
  danglingEdges: number;
}

function parseHexOrRgbLuminance(color: string | null | undefined): number | null {
  if (!color) return null;
  const c = color.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(c);
  if (hex) {
    let h = hex[1]!;
    if (h.length === 3) h = h[0]! + h[0]! + h[1]! + h[1]! + h[2]! + h[2]!;
    const r = parseInt(h.slice(0, 2), 16) / 255;
    const g = parseInt(h.slice(2, 4), 16) / 255;
    const b = parseInt(h.slice(4, 6), 16) / 255;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const rgb = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)/.exec(c);
  if (rgb) {
    const r = Number(rgb[1]) / 255;
    const g = Number(rgb[2]) / 255;
    const b = Number(rgb[3]) / 255;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  if (c === "white") return 1;
  if (c === "black") return 0;
  return null;
}

function validateSvgOutput(svg: string, expectedTheme?: "light" | "dark"): SvgValidationResult {
  const reasons: string[] = [];
  const trimmed = svg.trim();

  if (!trimmed.includes("<svg") || !trimmed.endsWith("</svg>")) {
    reasons.push("missing <svg>...</svg> root");
  }

  const vbMatch =
    /<svg[^>]*\bviewBox\s*=\s*"([^"]+)"/.exec(trimmed) ?? /<svg[^>]*\bviewBox\s*=\s*'([^']+)'/.exec(trimmed);
  let viewBox: [number, number, number, number] | null = null;
  if (!vbMatch) {
    reasons.push("missing viewBox attribute");
  } else {
    const parts = vbMatch[1]!
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
      reasons.push(`non-finite viewBox="${vbMatch[1]}"`);
    } else if (parts[2]! <= 0 || parts[3]! <= 0) {
      reasons.push(`non-positive viewBox dimensions ${parts[2]}x${parts[3]}`);
    } else {
      viewBox = [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
    }
  }

  const primMatches = trimmed.match(/<(?:path|rect|circle|polygon|line|text|polyline|ellipse)\b/g) ?? [];
  const primitiveCount = primMatches.length;
  if (primitiveCount === 0) {
    reasons.push("zero geometric primitives");
  }

  // Check every double-quoted or single-quoted attribute value for NaN, Infinity, or undefined
  const attrRegex = /\s[a-zA-Z_:.-]+=(?:"([^"]*)"|'([^']*)')/g;
  let badAttrTokens = 0;
  let m: RegExpExecArray | null;
  while ((m = attrRegex.exec(trimmed)) !== null) {
    const val = m[1] ?? m[2] ?? "";
    if (/\b(?:NaN|Infinity|-Infinity|undefined)\b/.test(val)) {
      badAttrTokens++;
      if (reasons.length < 5) {
        reasons.push(`invalid token in SVG attribute: "${val.slice(0, 60)}"`);
      }
    }
  }

  // Check rendered text nodes (excluding <style> blocks) for NaN or undefined leakage
  const withoutStyle = trimmed.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  const textStrip = withoutStyle.replace(/<[^>]+>/g, " ");
  let badTextTokens = 0;
  const textMatch = textStrip.match(/\b(?:NaN|undefined)\b/g);
  if (textMatch) {
    badTextTokens = textMatch.length;
    reasons.push(`invalid token in SVG text content: ${textMatch[0]}`);
  }

  // Extract background color from <svg style="background(-color): ...">, first <rect fill="...">, or <style> class fill
  let bgColor: string | null = null;
  const svgTag = /<svg\b[^>]*>/.exec(trimmed)?.[0] ?? "";
  const styleBg = /background(?:-color)?\s*:\s*([^;"']+)/i.exec(svgTag);
  if (styleBg) {
    bgColor = styleBg[1]!.trim();
  } else {
    const firstRect = /<rect\b[^>]*>/.exec(trimmed)?.[0] ?? "";
    const firstRectFill = /\bfill\s*=\s*["']([^"']+)["']/.exec(firstRect);
    if (firstRectFill && firstRectFill[1]!.trim().toLowerCase() !== "none") {
      bgColor = firstRectFill[1]!.trim();
    } else {
      const firstRectClass = /\bclass\s*=\s*["']([^"']+)["']/.exec(firstRect);
      if (firstRectClass) {
        const clsName = firstRectClass[1]!.trim().split(/\s+/)[0]!;
        const cssFillRe = new RegExp(`\\.${clsName}\\s*\\{[^}]*\\bfill\\s*:\\s*([^;}\\s]+)`, "i");
        const cssFill = cssFillRe.exec(trimmed);
        if (cssFill) bgColor = cssFill[1]!.trim();
      }
    }
  }

  const bgLuminance = parseHexOrRgbLuminance(bgColor);

  if (expectedTheme === "light" && bgLuminance !== null && bgLuminance < 0.5) {
    reasons.push(`light theme has dark background (${bgColor}, lum=${bgLuminance.toFixed(2)})`);
  }
  if (expectedTheme === "dark" && bgLuminance !== null && bgLuminance > 0.35) {
    reasons.push(`dark theme has light background (${bgColor}, lum=${bgLuminance.toFixed(2)})`);
  }

  return {
    ok: reasons.length === 0,
    reasons,
    viewBox,
    primitiveCount,
    badAttrTokens,
    badTextTokens,
    bgColor,
    bgLuminance,
  };
}

function validateThemeAdaptation(svgLight: string, svgDark: string): { ok: boolean; reason?: string } {
  if (svgLight === svgDark) {
    return { ok: false, reason: "light and dark SVGs are byte-identical" };
  }
  const lightCheck = validateSvgOutput(svgLight, "light");
  const darkCheck = validateSvgOutput(svgDark, "dark");
  if (!lightCheck.ok) return { ok: false, reason: `light SVG: ${lightCheck.reasons.join("; ")}` };
  if (!darkCheck.ok) return { ok: false, reason: `dark SVG: ${darkCheck.reasons.join("; ")}` };
  if (lightCheck.bgColor && darkCheck.bgColor && lightCheck.bgColor.toLowerCase() === darkCheck.bgColor.toLowerCase()) {
    return { ok: false, reason: `background unchanged between themes (${lightCheck.bgColor})` };
  }
  return { ok: true };
}

function validateGraphTopology(
  nodeIds: string[],
  edges: GraphEdgeCheck[],
  requireNonEmptyEdges = true,
): GraphValidationResult {
  const reasons: string[] = [];
  if (nodeIds.length === 0) {
    reasons.push("nodes.length === 0");
  }
  if (requireNonEmptyEdges && edges.length === 0) {
    reasons.push("edges.length === 0");
  }
  const idSet = new Set(nodeIds);
  let danglingEdges = 0;
  for (const e of edges) {
    if (!idSet.has(e.source)) {
      danglingEdges++;
      if (reasons.length < 5) reasons.push(`edge '${e.id}' missing source node '${e.source}'`);
    }
    if (!idSet.has(e.target)) {
      danglingEdges++;
      if (reasons.length < 5) reasons.push(`edge '${e.id}' missing target node '${e.target}'`);
    }
  }
  return {
    ok: reasons.length === 0,
    reasons,
    nodeCount: nodeIds.length,
    edgeCount: edges.length,
    danglingEdges,
  };
}

function makeDualThemeSvgCheckResult(params: {
  target: string;
  builder: string;
  source: string;
  t0: number;
  svgLight: string;
  svgDark: string;
  graph?: { nodeIds: string[]; edges: GraphEdgeCheck[]; requireNonEmptyEdges?: boolean };
  extraSvgChecks?: Array<{ label: string; svg: string; theme?: "light" | "dark" }>;
  extraAssertions?: string[];
  extraNotes?: string;
  extraMetrics?: Record<string, number | string | boolean>;
}): RenderCheckResult {
  const reasons: string[] = [...(params.extraAssertions ?? [])];

  let geom: GraphValidationResult | null = null;
  if (params.graph) {
    geom = validateGraphTopology(params.graph.nodeIds, params.graph.edges, params.graph.requireNonEmptyEdges ?? true);
    reasons.push(...geom.reasons);
  }

  const themeCheck = validateThemeAdaptation(params.svgLight, params.svgDark);
  if (!themeCheck.ok && themeCheck.reason) reasons.push(themeCheck.reason);

  const lightInfo = validateSvgOutput(params.svgLight, "light");
  const darkInfo = validateSvgOutput(params.svgDark, "dark");

  let extraPrimitives = 0;
  let extraBadTokens = 0;
  for (const ex of params.extraSvgChecks ?? []) {
    const check = validateSvgOutput(ex.svg, ex.theme);
    extraPrimitives += check.primitiveCount;
    extraBadTokens += check.badAttrTokens + check.badTextTokens;
    if (!check.ok) {
      reasons.push(`${ex.label}: ${check.reasons.join("; ")}`);
    }
  }

  const pass = reasons.length === 0;
  const vbStr = darkInfo.viewBox ? `${darkInfo.viewBox[2]}x${darkInfo.viewBox[3]}` : "none";
  const graphMetric = geom ? `nodes=${geom.nodeCount} edges=${geom.edgeCount} ` : "";

  return {
    domain: "2d",
    target: params.target,
    builder: params.builder,
    source: params.source,
    status: pass ? "PASS" : "FAIL",
    keyMetric: `${graphMetric}vb=${vbStr} prims=${darkInfo.primitiveCount}`,
    notes: pass
      ? `themes=light+dark, lightBg=${lightInfo.bgColor ?? "?"}, darkBg=${darkInfo.bgColor ?? "?"}${params.extraNotes ? `, ${params.extraNotes}` : ""}`
      : reasons.join(" | "),
    durationMs: Math.round(performance.now() - params.t0),
    metrics: {
      ...(geom ? { nodeCount: geom.nodeCount, edgeCount: geom.edgeCount, danglingEdges: geom.danglingEdges } : {}),
      lightPrimitives: lightInfo.primitiveCount,
      darkPrimitives: darkInfo.primitiveCount,
      extraSvgPrimitives: extraPrimitives,
      badAttrTokens: lightInfo.badAttrTokens + darkInfo.badAttrTokens + extraBadTokens,
      badTextTokens: lightInfo.badTextTokens + darkInfo.badTextTokens,
      themesSupported: 2,
      ...(params.extraMetrics ?? {}),
    },
    svgLight: params.svgLight,
    svgDark: params.svgDark,
  };
}

function makeDarkOnlySvgCheckResult(params: {
  target: string;
  builder: string;
  source: string;
  t0: number;
  svgDark: string;
  graph?: { nodeIds: string[]; edges: GraphEdgeCheck[]; requireNonEmptyEdges?: boolean };
  extraSvgChecks?: Array<{ label: string; svg: string; theme?: "light" | "dark" }>;
  extraAssertions?: string[];
  extraNotes?: string;
  extraMetrics?: Record<string, number | string | boolean>;
}): RenderCheckResult {
  const reasons: string[] = [...(params.extraAssertions ?? [])];

  let geom: GraphValidationResult | null = null;
  if (params.graph) {
    geom = validateGraphTopology(params.graph.nodeIds, params.graph.edges, params.graph.requireNonEmptyEdges ?? true);
    reasons.push(...geom.reasons);
  }

  const darkInfo = validateSvgOutput(params.svgDark, "dark");
  if (!darkInfo.ok) {
    reasons.push(`dark SVG: ${darkInfo.reasons.join("; ")}`);
  }

  let extraPrimitives = 0;
  let extraBadTokens = 0;
  for (const ex of params.extraSvgChecks ?? []) {
    const check = validateSvgOutput(ex.svg, ex.theme);
    extraPrimitives += check.primitiveCount;
    extraBadTokens += check.badAttrTokens + check.badTextTokens;
    if (!check.ok) {
      reasons.push(`${ex.label}: ${check.reasons.join("; ")}`);
    }
  }

  const pass = reasons.length === 0;
  const vbStr = darkInfo.viewBox ? `${darkInfo.viewBox[2]}x${darkInfo.viewBox[3]}` : "none";
  const graphMetric = geom ? `nodes=${geom.nodeCount} edges=${geom.edgeCount} ` : "";

  return {
    domain: "2d",
    target: params.target,
    builder: params.builder,
    source: params.source,
    status: pass ? "PASS" : "FAIL",
    keyMetric: `${graphMetric}vb=${vbStr} prims=${darkInfo.primitiveCount}`,
    notes: pass
      ? `theme=dark-only, darkBg=${darkInfo.bgColor ?? "?"}${params.extraNotes ? `, ${params.extraNotes}` : ""}`
      : reasons.join(" | "),
    durationMs: Math.round(performance.now() - params.t0),
    metrics: {
      ...(geom ? { nodeCount: geom.nodeCount, edgeCount: geom.edgeCount, danglingEdges: geom.danglingEdges } : {}),
      darkPrimitives: darkInfo.primitiveCount,
      extraSvgPrimitives: extraPrimitives,
      badAttrTokens: darkInfo.badAttrTokens + extraBadTokens,
      badTextTokens: darkInfo.badTextTokens,
      themesSupported: 1,
      ...(params.extraMetrics ?? {}),
    },
    svgDark: params.svgDark,
  };
}

function errorResult(target: string, builder: string, source: string, t0: number, err: unknown): RenderCheckResult {
  return {
    domain: "2d",
    target,
    builder,
    source,
    status: "ERROR",
    keyMetric: "-",
    notes: err instanceof Error ? err.message : String(err),
    durationMs: Math.round(performance.now() - t0),
  };
}

// ── Individual Target Check Definitions (17 Specialized Builders) ───────────

type TargetRunner = () => Promise<RenderCheckResult>;

function create2DExtraTargets(): Array<{ target: string; run: TargetRunner }> {
  const targets: Array<{ target: string; run: TargetRunner }> = [];

  // 1. Accelerator Lattice & Twiss Optics (`accelerator-lattice-builder.ts`)
  targets.push({
    target: "accelerator-lattice/esrf_fodo",
    run: async () => {
      const t0 = performance.now();
      try {
        const madx = `
TITLE, "ESRF-EBS Synchrotron FODO Cell";
BEAM, PARTICLE=ELECTRON, ENERGY=6.0, EX=1.34E-10, EY=5.0E-12, SIGE=1.0E-3;

QF: QUADRUPOLE, L=0.4, K1=1.25, APER=0.025;
QD: QUADRUPOLE, L=0.4, K1=-1.10, APER=0.025;
B1: SBEND, L=1.8, ANGLE=0.09817, APER=0.025;
D1: DRIFT, L=1.2, APER=0.030;
D2: DRIFT, L=0.8, APER=0.030;
SF: SEXTUPOLE, L=0.2, K2=15.0, APER=0.025;
RF: RFCAVITY, L=0.5, VOLT=1.5, FREQ=352.2;

CELL: LINE=(QF, D1, B1, D2, QD, D1, B1, D2);
`;
        const data = parseMadxLattice(madx);
        const diags = lintAcceleratorLattice(data);
        const errs = diags.filter((d) => d.severity === "error");
        const assertions: string[] = [];
        if (data.elements.length === 0) assertions.push("elements.length === 0");
        if (data.twiss.length === 0) assertions.push("twiss.length === 0");
        if (errs.length > 0) assertions.push(`lint errors: ${errs.map((e) => e.code).join(",")}`);

        const svgLight = renderAcceleratorLatticeSvg(data, {
          darkMode: false,
          showEnvelope: true,
          showDispersion: true,
          showMagnets: true,
        });
        const svgDark = renderAcceleratorLatticeSvg(data, {
          darkMode: true,
          showEnvelope: true,
          showDispersion: true,
          showMagnets: true,
        });

        return makeDualThemeSvgCheckResult({
          target: "accelerator-lattice/esrf_fodo",
          builder: "parseMadxLattice + renderAcceleratorLatticeSvg",
          source: "synthetic/madx-esrf-fodo",
          t0,
          svgLight,
          svgDark,
          extraAssertions: assertions,
          extraNotes: `elements=${data.elements.length}, twissPts=${data.twiss.length}, Qx=${data.tuneX.toFixed(3)}`,
          extraMetrics: { elements: data.elements.length, twissPts: data.twiss.length },
        });
      } catch (err) {
        return errorResult(
          "accelerator-lattice/esrf_fodo",
          "renderAcceleratorLatticeSvg",
          "synthetic/madx-esrf-fodo",
          t0,
          err,
        );
      }
    },
  });

  // 2. Climate & Forecast NetCDF Raster (`climate-raster-builder.ts`)
  targets.push({
    target: "climate-raster/example_1",
    run: async () => {
      const t0 = performance.now();
      const ncBytes = readCachedBytes("netcdf/example_1.nc");
      let grid: ClimateRasterGrid;
      let src: string;
      try {
        if (ncBytes) {
          src = ".cache/golden-io/netcdf/example_1.nc";
          const dataset = parseNetcdf(ncBytes, "example_1.nc");
          const varByName = new Map(dataset.variables.map((v) => [v.name, v]));
          const latVar = varByName.get("lat");
          const lonVar = varByName.get("lon");
          const rhVar = varByName.get("rh");
          if (!latVar || !lonVar || !rhVar) {
            throw new Error("NetCDF example_1.nc missing lat/lon/rh variables");
          }
          const latitudes = unpackVariableValues(latVar);
          const longitudes = unpackVariableValues(lonVar);
          const rhShape = computeVariableShape(dataset, rhVar);
          const rhSlice = sliceVariable(dataset, "rh", rhShape.length === 3 ? [0, ":", ":"] : [":", ":"]);
          const nLat = latitudes.length;
          const nLon = longitudes.length;
          const data: number[][] = [];
          for (let r = 0; r < nLat; r++) {
            data.push(rhSlice.data.slice(r * nLon, (r + 1) * nLon));
          }
          grid = {
            id: "example_1_rh",
            title: "xarray example_1.nc Relative Humidity",
            variableName: "rh",
            standardName: "relative_humidity",
            units: "1",
            latitudes,
            longitudes,
            data,
          };
        } else {
          src = "synthetic/cdl-global-tas";
          grid = parseCdlClimateGrid(`
netcdf global_temperature {
dimensions:
    lat = 5 ;
    lon = 6 ;
variables:
    float lat(lat) ;
        lat:standard_name = "latitude" ;
        lat:units = "degrees_north" ;
    float lon(lon) ;
        lon:standard_name = "longitude" ;
        lon:units = "degrees_east" ;
    float tas(lat, lon) ;
        tas:standard_name = "surface_air_temperature" ;
        tas:units = "K" ;
data:
    lat = -90, -45, 0, 45, 90 ;
    lon = -180, -120, -60, 0, 60, 120 ;
    tas =
      240.5, 245.0, 248.2, 247.9, 246.1, 242.0,
      260.1, 265.4, 270.0, 268.5, 266.0, 261.2,
      295.2, 298.0, 301.5, 300.2, 299.1, 296.0,
      275.0, 278.2, 280.1, 279.0, 277.5, 274.0,
      235.1, 238.0, 240.2, 239.5, 237.8, 234.0 ;
}
`);
        }

        const diags = lintClimateRaster(grid);
        const errs = diags.filter((d) => d.severity === "error");
        const assertions: string[] = [];
        if (grid.latitudes.length === 0 || grid.longitudes.length === 0) {
          assertions.push("empty grid coordinates");
        }
        if (errs.length > 0) assertions.push(`CF lint errors: ${errs.map((e) => e.code).join(",")}`);

        const svgLight = renderClimateRasterSvg(grid, {
          colormap: "coolwarm",
          showGraticule: true,
          darkMode: false,
        });
        const svgDark = renderClimateRasterSvg(grid, {
          colormap: "coolwarm",
          showGraticule: true,
          darkMode: true,
        });

        return makeDualThemeSvgCheckResult({
          target: "climate-raster/example_1",
          builder: "renderClimateRasterSvg",
          source: src,
          t0,
          svgLight,
          svgDark,
          extraAssertions: assertions,
          extraNotes: `grid=${grid.latitudes.length}x${grid.longitudes.length}`,
          extraMetrics: { nLat: grid.latitudes.length, nLon: grid.longitudes.length },
        });
      } catch (err) {
        return errorResult(
          "climate-raster/example_1",
          "renderClimateRasterSvg",
          ".cache/golden-io/netcdf/example_1.nc",
          t0,
          err,
        );
      }
    },
  });

  // 3. DICOM-RT Radiation Oncology BEV & DVH (`dicom-rt-diagram-builder.ts`)
  targets.push({
    target: "dicom-rt/prostate_vmat",
    run: async () => {
      const t0 = performance.now();
      try {
        const doc: DicomRtDocumentLike = {
          planId: "PROSTATE_VMAT_78GY",
          planLabel: "Prostate VMAT 78Gy / 39fx",
          patientId: "PT-00942",
          frameOfReferenceUid: "1.2.840.10008.1.400.1",
          prescribedDoseGy: 78.0,
          fractions: 39,
          structures: [
            {
              roiNumber: 1,
              name: "PTV_78",
              interpretedType: "PTV",
              color: [239, 68, 68],
              volumeCc: 85.4,
              contours: [
                {
                  z: 0,
                  geometricType: "CLOSED_PLANAR",
                  points: [
                    [-24, -18, -20],
                    [24, -18, -20],
                    [24, 18, 20],
                    [-24, 18, 20],
                  ],
                },
              ],
            },
            {
              roiNumber: 2,
              name: "Rectum",
              interpretedType: "ORGAN",
              color: [56, 189, 248],
              volumeCc: 62.0,
              maxDoseLimitGy: 75.0,
              meanDoseLimitGy: 50.0,
              contours: [
                {
                  z: 0,
                  geometricType: "CLOSED_PLANAR",
                  points: [
                    [-18, -42, -35],
                    [18, -42, -35],
                    [18, -22, -15],
                    [-18, -22, -15],
                  ],
                },
              ],
            },
          ],
          beams: [
            {
              beamNumber: 1,
              name: "ARC1_CW",
              modality: "PHOTON",
              treatmentDeliveryType: "TREATMENT",
              energyMeV: 6,
              metersetMu: 342.5,
              doseRateMuPerMin: 600,
              controlPoints: [
                {
                  index: 0,
                  cumulativeMetersetWeight: 0.5,
                  gantryAngleDeg: 45.0,
                  collimatorAngleDeg: 15.0,
                  couchAngleDeg: 0.0,
                  jawX_mm: [-45.0, 45.0],
                  jawY_mm: [-40.0, 40.0],
                  mlcLeaves: [
                    { pairIndex: 1, bankA_mm: -22.0, bankB_mm: 24.0 },
                    { pairIndex: 2, bankA_mm: -28.0, bankB_mm: 28.0 },
                    { pairIndex: 3, bankA_mm: -26.0, bankB_mm: 25.0 },
                    { pairIndex: 4, bankA_mm: -18.0, bankB_mm: 20.0 },
                  ],
                },
              ],
            },
          ],
          dvhs: [
            {
              roiNumber: 1,
              roiName: "PTV_78",
              d98Gy: 75.8,
              d95Gy: 77.2,
              d50Gy: 79.1,
              d2Gy: 81.2,
              meanDoseGy: 78.9,
              maxDoseGy: 82.0,
              v20GyPercent: 100.0,
              bins: [
                { doseGy: 0, volumePercent: 100 },
                { doseGy: 75, volumePercent: 99 },
                { doseGy: 78, volumePercent: 95 },
                { doseGy: 80, volumePercent: 30 },
                { doseGy: 82, volumePercent: 0 },
              ],
            },
            {
              roiNumber: 2,
              roiName: "Rectum",
              d98Gy: 12.0,
              d95Gy: 18.0,
              d50Gy: 38.5,
              d2Gy: 71.4,
              meanDoseGy: 41.2,
              maxDoseGy: 73.5,
              v20GyPercent: 68.4,
              bins: [
                { doseGy: 0, volumePercent: 100 },
                { doseGy: 20, volumePercent: 68.4 },
                { doseGy: 50, volumePercent: 32.0 },
                { doseGy: 70, volumePercent: 5.0 },
                { doseGy: 74, volumePercent: 0 },
              ],
            },
          ],
        };

        const bevSvg = renderDicomRtBevSvg(doc, 0, 0);
        const dvhSvg = renderDicomRtDvhSvg(doc);

        return makeDarkOnlySvgCheckResult({
          target: "dicom-rt/prostate_vmat",
          builder: "renderDicomRtBevSvg + renderDicomRtDvhSvg",
          source: "synthetic/dicom-rt-prostate-vmat",
          t0,
          svgDark: bevSvg,
          extraSvgChecks: [{ label: "renderDicomRtDvhSvg", svg: dvhSvg, theme: "dark" }],
          extraNotes: "BEV + DVH",
          extraMetrics: { structures: doc.structures.length, dvhs: doc.dvhs?.length ?? 0 },
        });
      } catch (err) {
        return errorResult(
          "dicom-rt/prostate_vmat",
          "renderDicomRtBevSvg",
          "synthetic/dicom-rt-prostate-vmat",
          t0,
          err,
        );
      }
    },
  });

  // 4. High-Energy Physics Dalitz Plot (`hep-event-builder.ts`)
  targets.push({
    target: "hep-event/d0_dalitz",
    run: async () => {
      const t0 = performance.now();
      try {
        const hepmc = `
E 101 2 4
PROCESS = D0 -> K- pi+ pi0
ENERGY = 3.77
P 1 D0   421  0.0000  0.0000  0.0000  1.8648  1.8648  initial
P 2 K-  -321 -0.4500  0.2500  0.3500  0.7200  0.4937  final
P 3 pi+  211  0.3500 -0.4000  0.1500  0.5800  0.1396  final
P 4 pi0  111  0.1000  0.1500 -0.5000  0.5648  0.1350  final
`;
        const event = parseHepEvent(hepmc);
        const diags = lintParticleEvent(event);
        const errs = diags.filter((d) => d.severity === "error");

        const mother: Particle = event.particles[0]!;
        const daughters: [Particle, Particle, Particle] = [
          event.particles[1]!,
          event.particles[2]!,
          event.particles[3]!,
        ];
        const dalitz = computeDalitzKinematics(mother, daughters, 100);
        const m12Values = dalitz.events.map((e) => Math.sqrt(e.m12Sq));
        const hist = computeInvariantMassDistribution(m12Values, 20);

        const assertions: string[] = [];
        if (dalitz.events.length === 0) assertions.push("dalitz.events.length === 0");
        if (dalitz.kinematicBoundary.length < 10) assertions.push("incomplete kinematic boundary");
        if (errs.length > 0) assertions.push(`HEP lint errors: ${errs.map((e) => e.code).join(",")}`);

        const svgLight = renderDalitzPlotSvg(dalitz, hist, {
          darkMode: false,
          showResonances: true,
          showBoundary: true,
          showHistogram: true,
        });
        const svgDark = renderDalitzPlotSvg(dalitz, hist, {
          darkMode: true,
          showResonances: true,
          showBoundary: true,
          showHistogram: true,
        });

        return makeDualThemeSvgCheckResult({
          target: "hep-event/d0_dalitz",
          builder: "computeDalitzKinematics + renderDalitzPlotSvg",
          source: "synthetic/hepmc-d0-dalitz",
          t0,
          svgLight,
          svgDark,
          extraAssertions: assertions,
          extraNotes: `events=${dalitz.events.length}, bins=${hist.bins.length}`,
          extraMetrics: { events: dalitz.events.length, bins: hist.bins.length },
        });
      } catch (err) {
        return errorResult("hep-event/d0_dalitz", "renderDalitzPlotSvg", "synthetic/hepmc-d0-dalitz", t0, err);
      }
    },
  });

  // 5. Watershed Hydrologic Drainage Network (`hydro-diagram-builder.ts`)
  targets.push({
    target: "hydro/watershed_basin",
    run: async () => {
      const t0 = performance.now();
      try {
        const data: HydroDiagramData = {
          basinName: "Upper Snake River Basin",
          nodes: [
            { id: "sub1", name: "AlpineHeadwaters", type: "subbasin", downstream: "jct1", areaKm2: 142.5 },
            { id: "sub2", name: "PineCreek", type: "subbasin", downstream: "jct1", areaKm2: 88.2 },
            { id: "jct1", name: "ConfluenceA", type: "junction", downstream: "res1", peakFlowM3s: 64.0 },
            { id: "res1", name: "JacksonDam", type: "reservoir", downstream: "g1", peakFlowM3s: 48.5 },
            { id: "g1", name: "USGS_130110", type: "gauge", downstream: "sink1", peakFlowM3s: 51.2, stageM: 2.34 },
            { id: "sink1", name: "BasinOutlet", type: "sink", peakFlowM3s: 51.2 },
          ],
        };

        const edges: GraphEdgeCheck[] = data.nodes
          .filter((n) => n.downstream !== undefined)
          .map((n) => ({ id: `${n.id}->${n.downstream!}`, source: n.id, target: n.downstream! }));

        const svgLight = renderHydroNetworkSvg(data, { darkMode: false });
        const svgDark = renderHydroNetworkSvg(data, { darkMode: true });

        return makeDualThemeSvgCheckResult({
          target: "hydro/watershed_basin",
          builder: "renderHydroNetworkSvg",
          source: "synthetic/hec-hms-watershed",
          t0,
          svgLight,
          svgDark,
          graph: { nodeIds: data.nodes.map((n) => n.id), edges },
        });
      } catch (err) {
        return errorResult("hydro/watershed_basin", "renderHydroNetworkSvg", "synthetic/hec-hms-watershed", t0, err);
      }
    },
  });

  // 6. OpenIGTLink Surgical Navigation SE(3) Tree (`igtl-diagram-builder.ts`)
  targets.push({
    target: "igtl/surgical_nav",
    run: async () => {
      const t0 = performance.now();
      try {
        const doc: IgtlDocumentLike = {
          version: "2.1",
          devices: [
            { id: "NdiPolarisTracker", type: "PolariSpectra", acquisitionRate: 60, toolReferenceFrame: "Tracker" },
          ],
          servers: [{ id: "PlusOpenIGTLinkServer", listeningPort: 18944, outputChannelId: "TrackedVideoStream" }],
          transforms: [
            {
              from: "Reference",
              to: "Tracker",
              matrix: [1, 0, 0, 110, 0, 1, 0, -45, 0, 0, 1, 820, 0, 0, 0, 1],
              errorMm: 0.21,
            },
            {
              from: "Stylus",
              to: "Reference",
              matrix: [1, 0, 0, 35, 0, 1, 0, 82, 0, 0, 1, -12, 0, 0, 0, 1],
              errorMm: 0.18,
            },
            {
              from: "StylusTip",
              to: "Stylus",
              matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -145, 0, 0, 0, 1],
              errorMm: 0.34,
            },
            {
              from: "Image",
              to: "UltrasoundProbe",
              matrix: [1, 0, 0, 12, 0, 1, 0, 4, 0, 0, 1, 45, 0, 0, 0, 1],
              errorMm: 0.42,
            },
          ],
          fiducialConfig: {
            fleMm: 0.45,
            freMm: 0.39,
            treMm: 0.64,
            fiducials: [
              [-40, -30, 0],
              [40, -30, 0],
              [40, 30, 0],
              [-40, 30, 25],
            ],
            targetPoint: [5, 10, 15],
          },
          messages: [
            {
              deviceName: "StylusToReference",
              messageType: "TRANSFORM",
              timestampSec: 12.04,
              fromFrame: "Stylus",
              toFrame: "Reference",
              matrix: [1, 0, 0, 35, 0, 1, 0, 82, 0, 0, 1, -12, 0, 0, 0, 1],
            },
          ],
        };
        const nav: IgtlNavigationResultLike = {
          fromFrame: "StylusTip",
          toFrame: "Tracker",
          framePath: ["StylusTip", "Stylus", "Reference", "Tracker"],
          isConnected: true,
          rotationDeterminant: 1.0,
          orthogonalityErrorFrobenius: 0.0,
          pivotCalibration: {
            poseCount: 16,
            stylusTipOffsetMm: [0.0, 0.0, -145.0],
            pivotPointMm: [145.0, 37.0, 663.0],
            stylusLengthMm: 145.0,
            rmsErrorMm: 0.34,
          },
          fitzpatrickTre: {
            fiducialCount: 4,
            fleMm: 0.45,
            expectedFreMm: 0.39,
            treMm: 0.64,
          },
        };

        const frameSet = new Set<string>();
        for (const tr of doc.transforms) {
          frameSet.add(tr.from);
          frameSet.add(tr.to);
        }
        const edges: GraphEdgeCheck[] = doc.transforms.map((tr, i) => ({
          id: `tf_${i}`,
          source: tr.from,
          target: tr.to,
        }));

        const svgDark = renderIgtlTransformTreeSvg(doc, nav);

        return makeDarkOnlySvgCheckResult({
          target: "igtl/surgical_nav",
          builder: "renderIgtlTransformTreeSvg",
          source: "synthetic/igtl-navigation",
          t0,
          svgDark,
          graph: { nodeIds: Array.from(frameSet), edges },
          extraNotes: `TRE=${nav.fitzpatrickTre?.treMm?.toFixed(2)}mm`,
        });
      } catch (err) {
        return errorResult("igtl/surgical_nav", "renderIgtlTransformTreeSvg", "synthetic/igtl-navigation", t0, err);
      }
    },
  });

  // 7. Neural Spike Electrophysiology (`neural-spike-builder.ts`)
  targets.push({
    target: "neural-spike/v1_neuropixels",
    run: async () => {
      const t0 = performance.now();
      try {
        const deck = `
SESSION: Visually Evoked Neuropixels Phase 3A Recording
SUBJECT: Mouse V1 Primary Visual Cortex / Layer 4
DURATION: 1.0s

EVENT Visual_Flash 0.30 0.20
EVENT Auditory_Cue 0.70 0.10

UNIT 1 CH1 pyramidal 0.05 0.12 0.31 0.33 0.36 0.39 0.45 0.72 0.85
UNIT 2 CH1 pyramidal 0.08 0.15 0.32 0.34 0.38 0.73 0.91
UNIT 3 CH2 interneuron 0.02 0.06 0.10 0.14 0.19 0.23 0.31 0.32 0.35 0.37 0.40 0.44 0.50 0.71 0.82 0.95

CH CH1 Electrode-1 1000 CA1
 12.5  15.2  18.0  22.1  19.5  14.2   8.0  -2.1  -12.0  -24.5  -15.0  -5.0
CH CH2 Electrode-2 1000 V1
 25.0  28.2  32.0  35.1  30.5  22.2  12.0   1.1  -18.0  -35.5  -22.0  -8.0
`;
        const data = parseNeuralRecording(deck);
        const psth = computePsth(data.units, data.durationSeconds, 0.05);
        const diags = lintNeuralRecording(data);
        const errs = diags.filter((d) => d.severity === "error");

        const assertions: string[] = [];
        if (data.units.length === 0) assertions.push("units.length === 0");
        if (psth.bins.length === 0) assertions.push("psth.bins.length === 0");
        if (errs.length > 0) assertions.push(`neuro lint errors: ${errs.map((e) => e.code).join(",")}`);

        const svgLight = renderNeuralSpikeSvg(data, psth, {
          darkMode: false,
          showLfp: true,
          showPsth: true,
          showStimuli: true,
        });
        const svgDark = renderNeuralSpikeSvg(data, psth, {
          darkMode: true,
          showLfp: true,
          showPsth: true,
          showStimuli: true,
        });

        return makeDualThemeSvgCheckResult({
          target: "neural-spike/v1_neuropixels",
          builder: "parseNeuralRecording + computePsth + renderNeuralSpikeSvg",
          source: "synthetic/neuropixels-v1",
          t0,
          svgLight,
          svgDark,
          extraAssertions: assertions,
          extraNotes: `units=${data.units.length}, spikes=${psth.totalSpikes}`,
          extraMetrics: { units: data.units.length, totalSpikes: psth.totalSpikes },
        });
      } catch (err) {
        return errorResult("neural-spike/v1_neuropixels", "renderNeuralSpikeSvg", "synthetic/neuropixels-v1", t0, err);
      }
    },
  });

  // 8. Optical Bench Ray-Tracing (`optical-bench-builder.ts`)
  targets.push({
    target: "optical-bench/achromatic_doublet",
    run: async () => {
      const t0 = performance.now();
      try {
        const deck = `
TITLE: Astronomical Refractor Achromatic Doublet
OBJECT_DIST: 20000.0

ELEMENT lens L1 Crown_BK7 15.0 45.0 75.0 -50.0 9.0 BK7
ELEMENT lens L2 Flint_F2  24.0 45.0 -50.0 -220.0 5.0 F2
ELEMENT aperture_stop STOP Iris 35.0 32.0
ELEMENT image_plane IMG CCD_Sensor 145.0 35.0
`;
        const data = parseOpticalSystem(deck);
        const diags = lintOpticalSystem(data);
        const errs = diags.filter((d) => d.severity === "error");

        const assertions: string[] = [];
        if (data.elements.length === 0) assertions.push("elements.length === 0");
        if (data.rays.length === 0) assertions.push("rays.length === 0");
        if (errs.length > 0) assertions.push(`optical lint errors: ${errs.map((e) => e.code).join(",")}`);

        const svgLight = renderOpticalBenchSvg(data, {
          darkMode: false,
          showRays: true,
          showSpotDiagram: true,
        });
        const svgDark = renderOpticalBenchSvg(data, {
          darkMode: true,
          showRays: true,
          showSpotDiagram: true,
        });

        return makeDualThemeSvgCheckResult({
          target: "optical-bench/achromatic_doublet",
          builder: "parseOpticalSystem + renderOpticalBenchSvg",
          source: "synthetic/optical-doublet",
          t0,
          svgLight,
          svgDark,
          extraAssertions: assertions,
          extraNotes: `elements=${data.elements.length}, rays=${data.rays.length}, EFL=${data.effectiveFocalLengthMm.toFixed(1)}mm`,
          extraMetrics: { elements: data.elements.length, rays: data.rays.length },
        });
      } catch (err) {
        return errorResult(
          "optical-bench/achromatic_doublet",
          "renderOpticalBenchSvg",
          "synthetic/optical-doublet",
          t0,
          err,
        );
      }
    },
  });

  // 9. PK/PD Compartment & Streaming Diagram (`pk-diagram-builder.ts`)
  targets.push({
    target: "pk/warfarin_2cmt",
    run: async () => {
      const t0 = performance.now();
      try {
        const times = [0, 0.5, 1.0, 2.0, 4.0, 8.0, 12.0, 24.0];
        const centralValues = [0, 8.5, 15.2, 18.4, 14.1, 8.5, 4.2, 0.9];
        const depotValues = [100, 60.0, 36.0, 13.0, 1.7, 0.03, 0.0, 0.0];
        const peripheralValues = [0, 2.1, 4.8, 7.6, 8.9, 6.1, 3.3, 0.7];

        const graph = buildPkDiagramFromGeneric({
          title: "Warfarin Two-Compartment Model",
          hasDepot: true,
          hasPeripheral: true,
        });
        const trajectories = {
          depot: { times, values: depotValues },
          central: { times, values: centralValues },
          peripheral: { times, values: peripheralValues },
        };
        attachSimulationTrajectoryToPkDiagram(graph, trajectories, 2.0);

        const svgLight = renderPkDiagramSvg(graph, false);
        const svgDark = renderPkDiagramSvg(graph, true);
        const streamLight = renderPkDiagramSvgWithStreaming(graph, {
          currentTime: 2.0,
          isPlaying: true,
          theme: "light",
          trajectories,
        });
        const streamDark = renderPkDiagramSvgWithStreaming(graph, {
          currentTime: 2.0,
          isPlaying: true,
          theme: "dark",
          trajectories,
        });
        const sparkSvg = renderPkSparklineSvg(times, centralValues, {
          width: 100,
          height: 40,
          lineColor: "#38bdf8",
          currentTime: 2.0,
        });

        const streamTheme = validateThemeAdaptation(streamLight, streamDark);
        const assertions: string[] = [];
        if (!streamTheme.ok && streamTheme.reason) {
          assertions.push(`streaming theme: ${streamTheme.reason}`);
        }

        return makeDualThemeSvgCheckResult({
          target: "pk/warfarin_2cmt",
          builder: "buildPkDiagramFromGeneric + renderPkDiagramSvg + renderPkDiagramSvgWithStreaming",
          source: "synthetic/pk-warfarin-2cmt",
          t0,
          svgLight,
          svgDark,
          graph: {
            nodeIds: graph.compartments.map((c) => c.id),
            edges: graph.transfers.map((tr) => ({ id: tr.id, source: tr.from, target: tr.to })),
          },
          extraSvgChecks: [
            { label: "streaming(light)", svg: streamLight, theme: "light" },
            { label: "streaming(dark)", svg: streamDark, theme: "dark" },
            { label: "sparkline", svg: sparkSvg },
          ],
          extraAssertions: assertions,
        });
      } catch (err) {
        return errorResult("pk/warfarin_2cmt", "renderPkDiagramSvg", "synthetic/pk-warfarin-2cmt", t0, err);
      }
    },
  });

  // 10. Plasma Fusion Tokamak G-EQDSK Equilibrium (`plasma-fusion-builder.ts`)
  targets.push({
    target: "plasma-fusion/efit_tokamak",
    run: async () => {
      const t0 = performance.now();
      try {
        const geqdsk = `
EFITD  03/12/2026 #123456  EFIT Equilibrium        3    5    5
 1.20000000E+00 1.80000000E+00 1.67000000E+00 1.07000000E+00 0.00000000E+00
 1.72000000E+00 0.00000000E+00 0.00000000E+00 1.20000000E+00 2.15000000E+00
 1.50000000E+06 0.00000000E+00 0.00000000E+00 1.72000000E+00 0.00000000E+00
 0.00000000E+00 0.00000000E+00 1.20000000E+00 0.00000000E+00 0.00000000E+00
 3.59050000E+00 3.59050000E+00 3.59050000E+00 3.59050000E+00 3.59050000E+00
 4.50000000E+04 4.00000000E+04 3.00000000E+04 1.50000000E+04 0.00000000E+00
 0.00000000E+00 0.00000000E+00 0.00000000E+00 0.00000000E+00 0.00000000E+00
 0.00000000E+00 0.00000000E+00 0.00000000E+00 0.00000000E+00 0.00000000E+00
 0.10000000E+00 0.15000000E+00 0.20000000E+00 0.25000000E+00 0.30000000E+00
 0.12000000E+00 0.08000000E+00 0.05000000E+00 0.08000000E+00 0.25000000E+00
 0.15000000E+00 0.05000000E+00 0.00000000E+00 0.05000000E+00 0.20000000E+00
 0.18000000E+00 0.08000000E+00 0.05000000E+00 0.08000000E+00 0.25000000E+00
 0.25000000E+00 0.20000000E+00 0.18000000E+00 0.22000000E+00 0.35000000E+00
 1.15000000E+00 1.30000000E+00 1.70000000E+00 2.50000000E+00 3.80000000E+00
 8 8
 1.15000000E+00 0.00000000E+00 1.45000000E+00 0.65000000E+00
 1.72000000E+00 0.85000000E+00 2.05000000E+00 0.50000000E+00
 2.25000000E+00 0.00000000E+00 2.05000000E+00 -0.50000000E+00
 1.60000000E+00 -0.88000000E+00 1.35000000E+00 -0.65000000E+00
 1.00000000E+00 0.00000000E+00 1.20000000E+00 1.00000000E+00
 1.70000000E+00 1.15000000E+00 2.20000000E+00 1.00000000E+00
 2.40000000E+00 0.00000000E+00 2.20000000E+00 -1.00000000E+00
 1.65000000E+00 -1.15000000E+00 1.20000000E+00 -1.00000000E+00
`;
        const data = parseGeqdsk(geqdsk);
        const metrics = computeEquilibriumMetrics(data);
        const contours = generateFluxContours(data, [0.25, 0.5, 0.75, 1.0]);
        const diags = lintTokamakEquilibrium(data);
        const errs = diags.filter((d) => d.severity === "error");

        const assertions: string[] = [];
        if (contours.length === 0) assertions.push("contours.length === 0");
        if (errs.length > 0) assertions.push(`fusion lint errors: ${errs.map((e) => e.code).join(",")}`);

        const svgLight = renderTokamakEquilibriumSvg(data, {
          darkMode: false,
          showProfiles: true,
          showSeparatrix: true,
          showXPoint: true,
        });
        const svgDark = renderTokamakEquilibriumSvg(data, {
          darkMode: true,
          showProfiles: true,
          showSeparatrix: true,
          showXPoint: true,
        });

        return makeDualThemeSvgCheckResult({
          target: "plasma-fusion/efit_tokamak",
          builder: "parseGeqdsk + renderTokamakEquilibriumSvg",
          source: "synthetic/efit-geqdsk",
          t0,
          svgLight,
          svgDark,
          extraAssertions: assertions,
          extraNotes: `Ip=${metrics.plasmaCurrentMA.toFixed(2)}MA, kappa=${metrics.elongation.toFixed(2)}`,
          extraMetrics: { contours: contours.length, boundaryPts: data.rbbbs.length },
        });
      } catch (err) {
        return errorResult(
          "plasma-fusion/efit_tokamak",
          "renderTokamakEquilibriumSvg",
          "synthetic/efit-geqdsk",
          t0,
          err,
        );
      }
    },
  });

  // 11. DIgSILENT PowerFactory Single-Line Diagram (`powerfactory-diagram-builder.ts`)
  targets.push({
    target: "powerfactory/substation_grid",
    run: async () => {
      const t0 = performance.now();
      try {
        const model: PowerFactoryDiagramModel = {
          name: "Two_Substation_Grid",
          terminals: new Map([
            ["T1", { id: "T1", loc_name: "Bus_110kV_1", uknom: 110.0, x: 150, y: 200 }],
            ["T2", { id: "T2", loc_name: "Bus_110kV_2", uknom: 110.0, x: 450, y: 200 }],
            ["T3", { id: "T3", loc_name: "Bus_20kV", uknom: 20.0, x: 450, y: 400 }],
          ]),
          lines: new Map([
            ["L1", { id: "L1", loc_name: "Line_1_2", bus1Id: "T1", bus2Id: "T2", dline: 25.0, loadingPercent: 68.5 }],
          ]),
          transformers2w: new Map([
            ["TR1", { id: "TR1", loc_name: "Trafo_110_20", bushvId: "T2", buslvId: "T3", strn: 40.0 }],
          ]),
          generators: new Map([["G1", { id: "G1", loc_name: "Gen_1", bus1Id: "T1", pgini: 80.0, qgini: 15.0 }]]),
          loads: new Map([["LD1", { id: "LD1", loc_name: "Load_1", bus1Id: "T3", plini: 30.0, qlini: 8.0 }]]),
          switches: new Map([
            ["CB1", { id: "CB1", loc_name: "CB_Line", bus1Id: "T1", bus2Id: "T2", on_off: 1, isBreaker: true }],
          ]),
        };

        const nodeIds = Array.from(model.terminals.keys());
        const edges: GraphEdgeCheck[] = [
          ...Array.from(model.lines.values()).map((l) => ({ id: l.id, source: l.bus1Id, target: l.bus2Id })),
          ...Array.from(model.transformers2w.values()).map((tr) => ({
            id: tr.id,
            source: tr.bushvId,
            target: tr.buslvId,
          })),
          ...Array.from(model.switches.values()).map((sw) => ({ id: sw.id, source: sw.bus1Id, target: sw.bus2Id })),
          ...Array.from(model.generators.values()).map((g) => ({ id: g.id, source: g.bus1Id, target: g.bus1Id })),
          ...Array.from(model.loads.values()).map((ld) => ({ id: ld.id, source: ld.bus1Id, target: ld.bus1Id })),
        ];

        const svgLight = renderPowerFactorySvg(model, { theme: "light", showTelemetry: true });
        const svgDark = renderPowerFactorySvg(model, { theme: "dark", showTelemetry: true });

        return makeDualThemeSvgCheckResult({
          target: "powerfactory/substation_grid",
          builder: "renderPowerFactorySvg",
          source: "synthetic/powerfactory-two-substation",
          t0,
          svgLight,
          svgDark,
          graph: { nodeIds, edges },
        });
      } catch (err) {
        return errorResult(
          "powerfactory/substation_grid",
          "renderPowerFactorySvg",
          "synthetic/powerfactory-two-substation",
          t0,
          err,
        );
      }
    },
  });

  // 12. Generator P-Q Capability Curve (`pq-diagram-builder.ts`)
  targets.push({
    target: "pq/generator_capability",
    run: async () => {
      const t0 = performance.now();
      try {
        const svgDark = renderPqDiagramSvg({
          title: "Gas Turbine Unit 1 P-Q Capability Curve",
          ratedMva: 100.0,
          maxActivePowerMw: 90.0,
          maxLaggingMvar: 60.0,
          maxLeadingMvar: 40.0,
          gridCodeEnvelope: {
            pMinMw: 20.0,
            pMaxMw: 90.0,
            qMinMvar: -33.0,
            qMaxMvar: 33.0,
            label: "ENTSO-E Type D Capability Limit",
          },
          currentOperatingPoint: {
            pMw: 75.0,
            qMvar: 15.0,
            label: "Full Load Operating Point",
          },
          operatingTrajectory: [
            [20.0, 0.0],
            [50.0, 10.0],
            [75.0, 15.0],
          ],
        });

        return makeDarkOnlySvgCheckResult({
          target: "pq/generator_capability",
          builder: "renderPqDiagramSvg",
          source: "synthetic/pq-100mva-gt",
          t0,
          svgDark,
          extraNotes: "S_rated=100MVA",
        });
      } catch (err) {
        return errorResult("pq/generator_capability", "renderPqDiagramSvg", "synthetic/pq-100mva-gt", t0, err);
      }
    },
  });

  // 13. Quantum Chemistry Molecular Spectroscopy (`quantum-chemistry-builder.ts`)
  targets.push({
    target: "quantum-chemistry/h2o_ir_raman",
    run: async () => {
      const t0 = performance.now();
      try {
        const deck = `
#P B3LYP/6-31G(d) Opt Freq

Water Molecule (H2O) Equilibrium Geometry & Frequencies

0 1
O    0.000000    0.000000    0.117720
H    0.000000    0.755453   -0.470880
H    0.000000   -0.755453   -0.470880

Frequencies -- 1612.3  3782.5  3906.4
IR Inten    --   75.4    12.8    48.2
Raman Activ --    8.5    92.1    34.6
`;
        const data = parseGaussianDeck(deck);
        const spec = computeVibrationalSpectrum(data.normalModes);
        const diags = lintQuantumChemistry(data);
        const errs = diags.filter((d) => d.severity === "error");

        const assertions: string[] = [];
        if (data.atoms.length === 0) assertions.push("atoms.length === 0");
        if (spec.points.length === 0) assertions.push("spectrum.points.length === 0");
        if (errs.length > 0) assertions.push(`QC lint errors: ${errs.map((e) => e.code).join(",")}`);

        const svgLight = renderQuantumChemistrySvg(data, spec, {
          darkMode: false,
          selectedMode: 1,
          showVectors: true,
          showSpectrum: true,
          spectrumType: "ir",
        });
        const svgDark = renderQuantumChemistrySvg(data, spec, {
          darkMode: true,
          selectedMode: 1,
          showVectors: true,
          showSpectrum: true,
          spectrumType: "ir",
        });

        return makeDualThemeSvgCheckResult({
          target: "quantum-chemistry/h2o_ir_raman",
          builder: "parseGaussianDeck + computeVibrationalSpectrum + renderQuantumChemistrySvg",
          source: "synthetic/gaussian-h2o",
          t0,
          svgLight,
          svgDark,
          extraAssertions: assertions,
          extraNotes: `atoms=${data.atoms.length}, modes=${data.normalModes.length}`,
          extraMetrics: { atoms: data.atoms.length, modes: data.normalModes.length },
        });
      } catch (err) {
        return errorResult(
          "quantum-chemistry/h2o_ir_raman",
          "renderQuantumChemistrySvg",
          "synthetic/gaussian-h2o",
          t0,
          err,
        );
      }
    },
  });

  // 14. Reaction Coordinate PES Profile (`reaction-coordinate-diagram-builder.ts`)
  targets.push({
    target: "reaction-coordinate/methane_pes",
    run: async () => {
      const t0 = performance.now();
      try {
        const diagram = buildReactionCoordinateFromSteps({
          title: "Methane Combustion Elementary Step",
          energyUnit: "kJ/mol",
          steps: [
            {
              id: "step1",
              equation: "CH4 + OH <=> CH3 + H2O",
              reactantEnergy: 0.0,
              barrierEnergy: 25.0,
              productEnergy: -60.0,
              reactants: ["CH4", "OH"],
              products: ["CH3", "H2O"],
              isReversible: true,
            },
          ],
        });

        const canteraDiagram = buildReactionCoordinateFromCantera(
          {
            id: "R1",
            equation: "H + O2 <=> O + OH",
            rateConstant: { A: 3.52e16, b: -0.7, Ea: 71400 },
            reversible: true,
            reactants: [
              { species: "H", stoichiometry: 1 },
              { species: "O2", stoichiometry: 1 },
            ],
            products: [
              { species: "O", stoichiometry: 1 },
              { species: "OH", stoichiometry: 1 },
            ],
          },
          { reactantEnergy: 0.0, reactionDeltaH: 70.0, energyUnit: "kJ/mol" },
        );

        const assertions: string[] = [];
        if (diagram.states.length < 3) assertions.push("states.length < 3");

        const svgLight = renderReactionCoordinateSvg(diagram, { theme: "light" });
        const svgDark = renderReactionCoordinateSvg(diagram, { theme: "dark" });
        const canteraLight = renderReactionCoordinateSvg(canteraDiagram, { theme: "light" });
        const canteraDark = renderReactionCoordinateSvg(canteraDiagram, { theme: "dark" });

        return makeDualThemeSvgCheckResult({
          target: "reaction-coordinate/methane_pes",
          builder: "buildReactionCoordinateFromSteps + renderReactionCoordinateSvg",
          source: "synthetic/reaction-pes",
          t0,
          svgLight,
          svgDark,
          extraSvgChecks: [
            { label: "cantera(light)", svg: canteraLight, theme: "light" },
            { label: "cantera(dark)", svg: canteraDark, theme: "dark" },
          ],
          extraAssertions: assertions,
          extraNotes: `states=${diagram.states.length}`,
          extraMetrics: { states: diagram.states.length },
        });
      } catch (err) {
        return errorResult(
          "reaction-coordinate/methane_pes",
          "renderReactionCoordinateSvg",
          "synthetic/reaction-pes",
          t0,
          err,
        );
      }
    },
  });

  // 15. IEC 61850 SCL Substation SLD (`scl-diagram-builder.ts`)
  targets.push({
    target: "scl/substation_sld",
    run: async () => {
      const t0 = performance.now();
      try {
        const data: SclSubstationDiagramData = {
          substationName: "AA1_220_110kV_Substation",
          voltageLevels: [
            { name: "E1_220kV", voltageKv: 220 },
            { name: "E2_110kV", voltageKv: 110 },
          ],
          nodes: [
            { id: "N_220_BUS", name: "Busbar_220", voltageKv: 220, bayName: "Bus_220" },
            { id: "N_220_F1", name: "Feeder1_Node", voltageKv: 220, bayName: "Bay_Line1" },
            { id: "N_220_TR1", name: "TrafoHV_Node", voltageKv: 220, bayName: "Bay_Trafo1" },
            { id: "N_110_BUS", name: "Busbar_110", voltageKv: 110, bayName: "Bay_Trafo1" },
          ],
          equipment: [
            {
              id: "QA1",
              name: "XCBR1",
              type: "CBR",
              fromNode: "N_220_BUS",
              toNode: "N_220_F1",
              bayName: "Bay_Line1",
              voltageKv: 220,
              isClosed: true,
            },
            {
              id: "QB1",
              name: "XSWI1",
              type: "DIS",
              fromNode: "N_220_BUS",
              toNode: "N_220_F1",
              bayName: "Bay_Line1",
              voltageKv: 220,
              isClosed: true,
            },
            {
              id: "T1",
              name: "PTR1",
              type: "PTR",
              fromNode: "N_220_TR1",
              toNode: "N_110_BUS",
              bayName: "Bay_Trafo1",
              voltageKv: 220,
            },
          ],
        };

        const edges: GraphEdgeCheck[] = data.equipment.map((eq) => ({
          id: eq.id,
          source: eq.fromNode,
          target: eq.toNode,
        }));

        const svgLight = renderSclSubstationSvg(data, { darkMode: false });
        const svgDark = renderSclSubstationSvg(data, { darkMode: true });

        return makeDualThemeSvgCheckResult({
          target: "scl/substation_sld",
          builder: "renderSclSubstationSvg",
          source: "synthetic/iec61850-scl",
          t0,
          svgLight,
          svgDark,
          graph: { nodeIds: data.nodes.map((n) => n.id), edges },
        });
      } catch (err) {
        return errorResult("scl/substation_sld", "renderSclSubstationSvg", "synthetic/iec61850-scl", t0, err);
      }
    },
  });

  // 16. SIMA Offshore Catenary & Mooring Spread (`sima-diagram-builder.ts`)
  targets.push({
    target: "sima/oc4_mooring",
    run: async () => {
      const t0 = performance.now();
      try {
        const catenarySvg = renderSimaCatenaryProfileSvg({
          title: "OC4 Semi Mooring Line 1",
          waterDepth: 200,
          horizontalSpan: 800,
          lineLength: 850,
          submergedWeight: 3200,
          fairleadTotalTension: 650000,
          horizontalTension: 350000,
          fairleadAngleDeg: 32.5,
          touchdownDistance: 450,
          groundedLength: 450,
          suspendedLength: 400,
          vesselName: "Deepwater Semi-Submersible",
          vesselDraft: 18,
          vesselLength: 95,
          segments: [
            { id: "s1", name: "Bottom_R4_Chain", length: 220 },
            { id: "s2", name: "Mid_Polyester_Rope", length: 530 },
            { id: "s3", name: "Top_Fairlead_Chain", length: 100 },
          ],
        });

        const spreadSvg = renderSimaMooringSpreadSvg({
          title: "OC4 Deepwater Spread",
          waterDepth: 200,
          vesselName: "OC4 Semi-Submersible",
          vesselHeadingDeg: 15,
          vesselOffset: { x: 4.5, y: -2.3 },
          watchCircleRadius: 16.0,
          lines: [
            {
              id: "line_1",
              name: "Mooring Line 1",
              fairleadPos: [40, 0, -14],
              anchorPos: [837.6, 0, -200],
              tension: 650000,
              safetyFactor: 3.1,
            },
            {
              id: "line_2",
              name: "Mooring Line 2",
              fairleadPos: [-20, 35, -14],
              anchorPos: [-418.8, 725.4, -200],
              tension: 620000,
              safetyFactor: 3.2,
            },
            {
              id: "line_3",
              name: "Mooring Line 3",
              fairleadPos: [-20, -35, -14],
              anchorPos: [-418.8, -725.4, -200],
              tension: 610000,
              safetyFactor: 3.3,
            },
          ],
          environment: {
            waveDir: 30,
            waveHs: 7.5,
            windDir: 45,
            windSpeed: 22.0,
            currentDir: 60,
            currentSpeed: 1.5,
          },
        });

        return makeDarkOnlySvgCheckResult({
          target: "sima/oc4_mooring",
          builder: "renderSimaCatenaryProfileSvg + renderSimaMooringSpreadSvg",
          source: "synthetic/sima-oc4-mooring",
          t0,
          svgDark: catenarySvg,
          extraSvgChecks: [{ label: "renderSimaMooringSpreadSvg", svg: spreadSvg, theme: "dark" }],
          extraNotes: "catenary + polar spread",
        });
      } catch (err) {
        return errorResult("sima/oc4_mooring", "renderSimaCatenaryProfileSvg", "synthetic/sima-oc4-mooring", t0, err);
      }
    },
  });

  // 17. Time-Current Characteristic Relay Grading (`tcc-diagram-builder.ts`)
  targets.push({
    target: "tcc/relay_grading",
    run: async () => {
      const t0 = performance.now();
      try {
        const svgDark = renderTccDiagramSvg({
          title: "Feeder vs Substation Transformer Coordination",
          curves: [
            {
              id: "feeder_cb",
              name: "Feeder Relay (51)",
              color: "#38bdf8",
              points: [
                [200, 10.0],
                [500, 2.0],
                [1000, 0.8],
                [3000, 0.2],
                [5000, 0.05],
              ],
            },
            {
              id: "transformer_cb",
              name: "Main Breaker (51)",
              color: "#f59e0b",
              points: [
                [500, 15.0],
                [1000, 3.5],
                [2000, 1.2],
                [3000, 0.55],
                [5000, 0.38],
              ],
            },
            {
              id: "transformer_damage",
              name: "Transformer Damage (ANSI C57.109)",
              color: "#ef4444",
              points: [
                [1000, 100.0],
                [3000, 10.0],
                [6000, 2.0],
              ],
              isDamageCurve: true,
            },
          ],
          marginMarkers: [{ currentA: 3000, timePrimarySec: 0.2, timeBackupSec: 0.55, ctiSec: 0.35 }],
        });

        return makeDarkOnlySvgCheckResult({
          target: "tcc/relay_grading",
          builder: "renderTccDiagramSvg",
          source: "synthetic/tcc-relay-coordination",
          t0,
          svgDark,
          extraNotes: "curves=3, CTI=0.35s",
        });
      } catch (err) {
        return errorResult("tcc/relay_grading", "renderTccDiagramSvg", "synthetic/tcc-relay-coordination", t0, err);
      }
    },
  });

  return targets;
}

export async function run2DExtraRenderingSuite(options?: { filter?: Set<string> }): Promise<RenderCheckResult[]> {
  const allTargets = create2DExtraTargets();
  const filter = options?.filter;
  const selected =
    filter && filter.size > 0
      ? allTargets.filter((t) => filter.has(t.target) || filter.has(t.target.split("/")[0]!))
      : allTargets;

  const results: RenderCheckResult[] = [];
  for (const item of selected) {
    results.push(await item.run());
  }
  return results;
}

// ── Standalone CLI Execution ─────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let filter: Set<string> | undefined;
  let reportJson: string | undefined;

  for (const arg of args) {
    if (arg.startsWith("--filter=")) {
      const vals = arg
        .slice("--filter=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (vals.length > 0) filter = new Set(vals);
    } else if (arg.startsWith("--report-json=")) {
      reportJson = arg.slice("--report-json=".length).trim();
    }
  }

  const results = await run2DExtraRenderingSuite(filter ? { filter } : undefined);
  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.filter((r) => r.status === "FAIL").length;
  const errored = results.filter((r) => r.status === "ERROR").length;
  const skipped = results.filter((r) => r.status === "SKIP").length;

  console.log(
    `\n2D Extra Rendering Verification Suite: ${results.length} targets (${passed} PASS, ${failed} FAIL, ${errored} ERROR, ${skipped} SKIP)\n`,
  );
  for (const r of results) {
    console.log(`[${r.status.padEnd(5)}] ${r.target.padEnd(36)} | ${r.keyMetric.padEnd(38)} | ${r.notes}`);
  }

  if (reportJson) {
    const outPath = path.resolve(REPO_ROOT, reportJson);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(
      outPath,
      JSON.stringify({ summary: { total: results.length, passed, failed, errored, skipped }, results }, null, 2),
    );
  }

  if (failed > 0 || errored > 0) {
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
