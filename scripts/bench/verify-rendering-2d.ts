// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Quantitative 2D Diagram & Headless SVG Rendering Verification Suite
 *
 * Verifies ModelScript's 2D diagram builders, language diagram backends,
 * auto-layout/routing, node flip visuals, and headless SVG renderer (light & dark themes)
 * against real cached public benchmark inputs under `.cache/golden-io/` and
 * representative engineering domain models.
 *
 * Usage:
 *   npx tsx scripts/bench/verify-rendering-2d.ts
 *   npx tsx scripts/bench/verify-rendering-2d.ts --filter=psse,spice,backend/opendrive
 *   npx tsx scripts/bench/verify-rendering-2d.ts --report-json=reports/render-2d.json
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  applyNodeFlipVisuals,
  buildAspenDiagram,
  buildAutosarDiagram,
  buildDiagramFromDSL,
  buildEasy5Diagram,
  buildEclipseDiagram,
  buildJsbsimDiagram,
  buildKinematicDiagram,
  buildLpsDiagram,
  buildMolecularDiagramFromSmiles,
  buildNmodlDiagram,
  buildOlgaDiagram,
  buildOpenDssDiagram,
  buildOpenScenarioDiagram,
  buildOscalDiagram,
  buildPlcopenDiagram,
  buildPolyglotDiagram,
  buildPscadDiagram,
  buildPsseDiagram,
  buildQifDiagram,
  buildRelap5Diagram,
  buildRocetsDiagram,
  buildSbmlDiagram,
  buildSimulinkDiagram,
  buildSpiceDiagram,
  buildSwmmDiagram,
  buildTouchstoneDiagram,
  buildVerilogADiagram,
  buildVisualDiffGraph,
  cellsToDiagramData,
  parseCif,
  renderAspenSvg,
  renderAutosarSvg,
  renderCellsSvg,
  renderCrystalUnitCellSvg,
  renderEasy5SchematicSvg,
  renderEclipseSvg,
  renderEpanetHglProfileSvg,
  renderEpanetPlanSvg,
  renderFitsImageSvg,
  renderJsbsimSvg,
  renderKinematicSvg,
  renderLpsSchematicSvg,
  renderMolecularStructureSvg,
  renderMorphologicalCableSvg,
  renderNmodlDiagramSvg,
  renderOlgaSchematicSvg,
  renderOpenDssSvg,
  renderOpenScenarioSvg,
  renderOscalBoundarySvg,
  renderPlcopenSvg,
  renderPolyglotDiagramToSvg,
  renderPscadSvg,
  renderPsseSvg,
  renderPxrdSvg,
  renderQifMbdHeatmapSvg,
  renderRelap5Svg,
  renderRocetsPidSvg,
  renderSbmlSvg,
  renderSegyWvaSvg,
  renderSimulinkSvg,
  renderSpiceSvg,
  renderSwmmSvg,
  renderTouchstoneSvg,
  renderUniversalCodeThumbnailSvg,
  renderVerilogASvg,
  renderVisualDiffToSvg,
  simulatePxrd,
  type AutoLayoutGraphLike,
  type DiagramData,
  type DiagramEdge,
  type DiagramNode,
  type Easy5ModelLike,
  type PscadProjectLike,
  type RawGraphCell,
  type RocetsEngineModelLike,
  type SimulinkModelLike,
} from "@modelscript/diagram";
import { autoLayoutDiagram as autoLayoutCoreDiagram } from "@modelscript/diagram/auto-layout";
import { parseFits as parseFitsAstro } from "@modelscript/diagram/fits-astro";
import { buildDefaultNeuronMorphology } from "@modelscript/diagram/nmodl";
import { renderOpenSimTopologySvg } from "@modelscript/diagram/opensim-diagram-builder";
import type { DiagramBackendHost } from "@modelscript/diagram/protocol";
import { parseInp, solveHydraulics } from "@modelscript/epanet";
import { parseJsbsim } from "@modelscript/jsbsim";
import { parseNmodl, solveNmodlActionPotential } from "@modelscript/nmodl";
import { parseOpenDss } from "@modelscript/opendss";
import { parseOpenScenario, simulateScenario } from "@modelscript/openscenario";
import { parseOpenSim } from "@modelscript/opensim";
import { parsePlcopen } from "@modelscript/plcopen";
import { parseRaw, solvePowerFlow } from "@modelscript/psse";
import { parseSbml } from "@modelscript/sbml";
import { decodeSegyBuffer } from "@modelscript/segy";
import { parseSpice } from "@modelscript/spice";
import { parseSwmm } from "@modelscript/swmm";
import { parseTouchstone } from "@modelscript/touchstone";
import { createOpenDriveDiagramBackend } from "../../languages/opendrive/src/diagram-backend.js";
import { createPscadDiagramBackend } from "../../languages/pscad/src/diagram-backend.js";
import { createPsseDiagramBackend } from "../../languages/psse/src/diagram-backend.js";
import { createSimulinkDiagramBackend } from "../../languages/simulink/src/diagram-backend.js";
import { createSpiceDiagramBackend } from "../../languages/spice/src/diagram-backend.js";
import { createSspDiagramBackend } from "../../languages/ssp/src/diagram-backend.js";
import { SysML2DiagramBackend } from "../../languages/sysml2/src/diagram-backend.js";

export interface RenderCheckResult {
  domain: "2d" | "3d";
  target: string;
  builder: string;
  source: string;
  status: "PASS" | "FAIL" | "SKIP" | "ERROR";
  keyMetric: string;
  notes: string;
  durationMs: number;
  metrics?: Record<string, number | string | boolean>;
  svgLight?: string;
  svgDark?: string;
}

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const GOLDEN_IO_CACHE = path.resolve(REPO_ROOT, ".cache/golden-io");

function readCachedText(relPath: string): string | null {
  const full = path.resolve(GOLDEN_IO_CACHE, relPath);
  if (!fs.existsSync(full)) return null;
  return fs.readFileSync(full, "utf8");
}

function readCachedBytes(relPath: string): Uint8Array | null {
  const full = path.resolve(GOLDEN_IO_CACHE, relPath);
  if (!fs.existsSync(full)) return null;
  return new Uint8Array(fs.readFileSync(full));
}

// ── Quantitative Validation Helpers ──────────────────────────────────────────

interface DiagramValidationResult {
  ok: boolean;
  reasons: string[];
  nodeCount: number;
  edgeCount: number;
  bboxW: number;
  bboxH: number;
  collapsedCount: number;
  nonFiniteCount: number;
  danglingEdges: number;
}

interface SvgValidationResult {
  ok: boolean;
  reasons: string[];
  viewBox: [number, number, number, number] | null;
  primitiveCount: number;
  badAttrTokens: number;
  bgColor: string | null;
  bgLuminance: number | null;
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

function resolveEndpointNodeId(ep: unknown): { cellId?: string; isPoint: boolean; pointFinite: boolean } {
  if (typeof ep === "string") {
    return { cellId: ep, isPoint: false, pointFinite: false };
  }
  if (ep && typeof ep === "object") {
    const rec = ep as Record<string, unknown>;
    if (typeof rec["cell"] === "string" && rec["cell"].length > 0) {
      return { cellId: rec["cell"], isPoint: false, pointFinite: false };
    }
    if ("x" in rec || "y" in rec) {
      const ok =
        typeof rec["x"] === "number" &&
        Number.isFinite(rec["x"]) &&
        typeof rec["y"] === "number" &&
        Number.isFinite(rec["y"]);
      return { isPoint: true, pointFinite: ok };
    }
  }
  return { isPoint: false, pointFinite: false };
}

function validateDiagramData(
  diagram: DiagramData,
  options: { requireConnectedEdges?: boolean; allowPointNodes?: boolean } = {},
): DiagramValidationResult {
  const reasons: string[] = [];
  const nodes = Array.isArray(diagram.nodes) ? diagram.nodes : [];
  const edges = Array.isArray(diagram.edges) ? diagram.edges : [];

  if (nodes.length === 0) {
    reasons.push("nodes.length === 0");
  }

  const nodeIds = new Set<string>();
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let collapsedCount = 0;
  let nonFiniteCount = 0;

  for (const n of nodes) {
    if (n.id) nodeIds.add(n.id);
    const xOk = typeof n.x === "number" && Number.isFinite(n.x);
    const yOk = typeof n.y === "number" && Number.isFinite(n.y);
    const wOk = typeof n.width === "number" && Number.isFinite(n.width);
    const hOk = typeof n.height === "number" && Number.isFinite(n.height);
    if (!xOk || !yOk || !wOk || !hOk) {
      nonFiniteCount++;
      if (reasons.length < 5) {
        reasons.push(
          `non-finite geometry on node '${n.id}' (x=${String(n.x)}, y=${String(n.y)}, w=${String(n.width)}, h=${String(n.height)})`,
        );
      }
      continue;
    }

    const isAxisOrMarker =
      n.id.startsWith("__") ||
      n.id.startsWith("solder_dot_") ||
      n.id.startsWith("wire_crossing_") ||
      (options.allowPointNodes && (n.shape === "circle" || n.id.includes("junction")));

    if (!isAxisOrMarker && (n.width <= 0 || n.height <= 0)) {
      collapsedCount++;
      if (reasons.length < 5) {
        reasons.push(`collapsed node '${n.id}' (${n.width}x${n.height})`);
      }
    }

    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.width);
    maxY = Math.max(maxY, n.y + n.height);
  }

  let danglingEdges = 0;
  for (const e of edges) {
    const src = resolveEndpointNodeId(e.source);
    const tgt = resolveEndpointNodeId(e.target);

    if (options.requireConnectedEdges !== false) {
      if (src.cellId !== undefined) {
        if (!nodeIds.has(src.cellId)) {
          danglingEdges++;
          if (reasons.length < 5) reasons.push(`edge '${e.id}' missing source node '${src.cellId}'`);
        }
      } else if (!src.isPoint || !src.pointFinite) {
        danglingEdges++;
        if (reasons.length < 5) reasons.push(`edge '${e.id}' has invalid source endpoint`);
      }

      if (tgt.cellId !== undefined) {
        if (!nodeIds.has(tgt.cellId)) {
          danglingEdges++;
          if (reasons.length < 5) reasons.push(`edge '${e.id}' missing target node '${tgt.cellId}'`);
        }
      } else if (!tgt.isPoint || !tgt.pointFinite) {
        danglingEdges++;
        if (reasons.length < 5) reasons.push(`edge '${e.id}' has invalid target endpoint`);
      }
    }

    if (Array.isArray(e.vertices)) {
      for (const v of e.vertices) {
        if (typeof v.x !== "number" || !Number.isFinite(v.x) || typeof v.y !== "number" || !Number.isFinite(v.y)) {
          nonFiniteCount++;
          if (reasons.length < 5) reasons.push(`non-finite vertex on edge '${e.id}'`);
        } else {
          minX = Math.min(minX, v.x);
          minY = Math.min(minY, v.y);
          maxX = Math.max(maxX, v.x);
          maxY = Math.max(maxY, v.y);
        }
      }
    }
  }

  const bboxW = Number.isFinite(minX) && Number.isFinite(maxX) ? maxX - minX : 0;
  const bboxH = Number.isFinite(minY) && Number.isFinite(maxY) ? maxY - minY : 0;
  if (!(bboxW > 0 && bboxH > 0)) {
    reasons.push(`non-positive bbox (${bboxW}x${bboxH})`);
  }

  return {
    ok: reasons.length === 0,
    reasons,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    bboxW,
    bboxH,
    collapsedCount,
    nonFiniteCount,
    danglingEdges,
  };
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

  // Check every attribute value for NaN, Infinity, or undefined
  const attrRegex = /\s[a-zA-Z_:.-]+="([^"]*)"/g;
  let badAttrTokens = 0;
  let m: RegExpExecArray | null;
  while ((m = attrRegex.exec(trimmed)) !== null) {
    const val = m[1]!;
    if (/\b(?:NaN|Infinity|-Infinity|undefined)\b/.test(val)) {
      badAttrTokens++;
      if (reasons.length < 5) {
        reasons.push(`invalid token in SVG attribute: "${val.slice(0, 60)}"`);
      }
    }
  }

  // Extract background color from <svg style="background-color: ..."> or background:<color> or first full-bleed <rect>
  let bgColor: string | null = null;
  const svgTag = /<svg\b[^>]*>/.exec(trimmed)?.[0] ?? "";
  const styleBg = /background(?:-color)?\s*:\s*([^;"']+)/i.exec(svgTag);
  if (styleBg) {
    bgColor = styleBg[1]!.trim();
  } else {
    const firstRectFill = /<rect\b[^>]*\bfill="([^"]+)"/.exec(trimmed);
    if (firstRectFill) bgColor = firstRectFill[1]!.trim();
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

function makeCellsCheckResult(params: {
  target: string;
  builder: string;
  source: string;
  t0: number;
  cells: RawGraphCell[];
  extraSvgChecks?: Array<{ label: string; svg: string; theme?: "light" | "dark" }>;
  requireConnectedEdges?: boolean;
  allowPointNodes?: boolean;
  extraNotes?: string;
  extraMetrics?: Record<string, number | string | boolean>;
}): RenderCheckResult {
  const diagram = cellsToDiagramData({ cells: params.cells });
  return makeDiagramDataCheckResult({
    target: params.target,
    builder: params.builder,
    source: params.source,
    t0: params.t0,
    diagram,
    svgLight: renderCellsSvg({ cells: params.cells }, { theme: "light" }),
    svgDark: renderCellsSvg({ cells: params.cells }, { theme: "dark" }),
    ...(params.extraSvgChecks !== undefined ? { extraSvgChecks: params.extraSvgChecks } : {}),
    ...(params.requireConnectedEdges !== undefined ? { requireConnectedEdges: params.requireConnectedEdges } : {}),
    ...(params.allowPointNodes !== undefined ? { allowPointNodes: params.allowPointNodes } : {}),
    ...(params.extraNotes !== undefined ? { extraNotes: params.extraNotes } : {}),
    ...(params.extraMetrics !== undefined ? { extraMetrics: params.extraMetrics } : {}),
  });
}

function makeDiagramDataCheckResult(params: {
  target: string;
  builder: string;
  source: string;
  t0: number;
  diagram: DiagramData;
  svgLight?: string;
  svgDark?: string;
  extraSvgChecks?: Array<{ label: string; svg: string; theme?: "light" | "dark" }>;
  requireConnectedEdges?: boolean;
  allowPointNodes?: boolean;
  extraNotes?: string;
  extraMetrics?: Record<string, number | string | boolean>;
}): RenderCheckResult {
  const geom = validateDiagramData(params.diagram, {
    ...(params.requireConnectedEdges !== undefined ? { requireConnectedEdges: params.requireConnectedEdges } : {}),
    ...(params.allowPointNodes !== undefined ? { allowPointNodes: params.allowPointNodes } : {}),
  });
  const svgLight = params.svgLight ?? renderPolyglotDiagramToSvg(params.diagram, { theme: "light" });
  const svgDark = params.svgDark ?? renderPolyglotDiagramToSvg(params.diagram, { theme: "dark" });
  const themeCheck = validateThemeAdaptation(svgLight, svgDark);

  const reasons = [...geom.reasons];
  if (!themeCheck.ok && themeCheck.reason) reasons.push(themeCheck.reason);

  const extraSvgFailures: string[] = [];
  let extraPrimitives = 0;
  for (const ex of params.extraSvgChecks ?? []) {
    const check = validateSvgOutput(ex.svg, ex.theme);
    extraPrimitives += check.primitiveCount;
    if (!check.ok) {
      extraSvgFailures.push(`${ex.label}: ${check.reasons.join("; ")}`);
    }
  }
  reasons.push(...extraSvgFailures);

  const lightInfo = validateSvgOutput(svgLight, "light");
  const darkInfo = validateSvgOutput(svgDark, "dark");

  const pass = reasons.length === 0;
  const vbStr = darkInfo.viewBox ? `${darkInfo.viewBox[2]}x${darkInfo.viewBox[3]}` : "none";

  return {
    domain: "2d",
    target: params.target,
    builder: params.builder,
    source: params.source,
    status: pass ? "PASS" : "FAIL",
    keyMetric: `nodes=${geom.nodeCount} edges=${geom.edgeCount} vb=${vbStr} prims=${darkInfo.primitiveCount}`,
    notes: pass
      ? `bbox=${geom.bboxW.toFixed(0)}x${geom.bboxH.toFixed(0)}, lightBg=${lightInfo.bgColor ?? "?"}, darkBg=${darkInfo.bgColor ?? "?"}${params.extraNotes ? `, ${params.extraNotes}` : ""}`
      : reasons.join(" | "),
    durationMs: Math.round(performance.now() - params.t0),
    metrics: {
      nodeCount: geom.nodeCount,
      edgeCount: geom.edgeCount,
      bboxW: Math.round(geom.bboxW),
      bboxH: Math.round(geom.bboxH),
      lightPrimitives: lightInfo.primitiveCount,
      darkPrimitives: darkInfo.primitiveCount,
      extraSvgPrimitives: extraPrimitives,
      badAttrTokens: lightInfo.badAttrTokens + darkInfo.badAttrTokens,
      danglingEdges: geom.danglingEdges,
      collapsedNodes: geom.collapsedCount,
      ...(params.extraMetrics ?? {}),
    },
    svgLight,
    svgDark,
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

function skipResult(target: string, builder: string, source: string, t0: number, reason: string): RenderCheckResult {
  return {
    domain: "2d",
    target,
    builder,
    source,
    status: "SKIP",
    keyMetric: "-",
    notes: reason,
    durationMs: Math.round(performance.now() - t0),
  };
}

// ── Individual Target Check Definitions ──────────────────────────────────────

type TargetRunner = () => Promise<RenderCheckResult>;

function create2DTargets(): Array<{ target: string; run: TargetRunner }> {
  const targets: Array<{ target: string; run: TargetRunner }> = [];

  // 1. PSS/E (cached ieee14.raw)
  targets.push({
    target: "psse/ieee14",
    run: async () => {
      const t0 = performance.now();
      const raw = readCachedText("psse/ieee14.raw");
      if (!raw)
        return skipResult(
          "psse/ieee14",
          "buildPsseDiagram",
          ".cache/golden-io/psse/ieee14.raw",
          t0,
          "cached file missing",
        );
      try {
        const parsed = parseRaw(raw);
        const pf = solvePowerFlow(parsed);
        const graph = buildPsseDiagram(
          parsed as unknown as Parameters<typeof buildPsseDiagram>[0],
          pf as unknown as Parameters<typeof buildPsseDiagram>[1],
        );
        return makeCellsCheckResult({
          target: "psse/ieee14",
          builder: "buildPsseDiagram + renderPsseSvg + renderCellsSvg",
          source: ".cache/golden-io/psse/ieee14.raw",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          extraSvgChecks: [
            {
              label: "renderPsseSvg(light)",
              svg: renderPsseSvg(
                parsed as unknown as Parameters<typeof renderPsseSvg>[0],
                pf as unknown as Parameters<typeof renderPsseSvg>[1],
                { theme: "light" },
              ),
              theme: "light",
            },
            {
              label: "renderPsseSvg(dark)",
              svg: renderPsseSvg(
                parsed as unknown as Parameters<typeof renderPsseSvg>[0],
                pf as unknown as Parameters<typeof renderPsseSvg>[1],
                { theme: "dark" },
              ),
              theme: "dark",
            },
          ],
          extraNotes: `buses=${parsed.buses.size}, branches=${parsed.branches.length}`,
        });
      } catch (err) {
        return errorResult("psse/ieee14", "buildPsseDiagram", ".cache/golden-io/psse/ieee14.raw", t0, err);
      }
    },
  });

  // 2. OpenDSS (cached 4Bus-YY-Bal.DSS)
  targets.push({
    target: "opendss/4bus",
    run: async () => {
      const t0 = performance.now();
      const dss = readCachedText("opendss/4Bus-YY-Bal.DSS");
      if (!dss)
        return skipResult(
          "opendss/4bus",
          "buildOpenDssDiagram",
          ".cache/golden-io/opendss/4Bus-YY-Bal.DSS",
          t0,
          "cached file missing",
        );
      try {
        const deck = parseOpenDss(dss, "4Bus-YY-Bal.DSS");
        const graph = buildOpenDssDiagram(deck as unknown as Parameters<typeof buildOpenDssDiagram>[0]);
        return makeCellsCheckResult({
          target: "opendss/4bus",
          builder: "buildOpenDssDiagram + renderOpenDssSvg + renderCellsSvg",
          source: ".cache/golden-io/opendss/4Bus-YY-Bal.DSS",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          extraSvgChecks: [
            {
              label: "renderOpenDssSvg(light)",
              svg: renderOpenDssSvg(deck as unknown as Parameters<typeof renderOpenDssSvg>[0], { theme: "light" }),
              theme: "light",
            },
            {
              label: "renderOpenDssSvg(dark)",
              svg: renderOpenDssSvg(deck as unknown as Parameters<typeof renderOpenDssSvg>[0], { theme: "dark" }),
              theme: "dark",
            },
          ],
        });
      } catch (err) {
        return errorResult("opendss/4bus", "buildOpenDssDiagram", ".cache/golden-io/opendss/4Bus-YY-Bal.DSS", t0, err);
      }
    },
  });

  // 3. SPICE (cached lowpass.cir)
  targets.push({
    target: "spice/lowpass",
    run: async () => {
      const t0 = performance.now();
      const cir = readCachedText("spice/lowpass.cir");
      if (!cir)
        return skipResult(
          "spice/lowpass",
          "buildSpiceDiagram",
          ".cache/golden-io/spice/lowpass.cir",
          t0,
          "cached file missing",
        );
      try {
        const circuit = parseSpice(cir);
        const graph = buildSpiceDiagram(circuit as unknown as Parameters<typeof buildSpiceDiagram>[0]);
        return makeCellsCheckResult({
          target: "spice/lowpass",
          builder: "buildSpiceDiagram + renderSpiceSvg + renderCellsSvg",
          source: ".cache/golden-io/spice/lowpass.cir",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          allowPointNodes: true,
          extraSvgChecks: [
            {
              label: "renderSpiceSvg",
              svg: renderSpiceSvg(circuit as unknown as Parameters<typeof renderSpiceSvg>[0]),
            },
          ],
        });
      } catch (err) {
        return errorResult("spice/lowpass", "buildSpiceDiagram", ".cache/golden-io/spice/lowpass.cir", t0, err);
      }
    },
  });

  // 4. SBML (cached 00001-sbml-l3v2.xml)
  targets.push({
    target: "sbml/00001",
    run: async () => {
      const t0 = performance.now();
      const xml = readCachedText("sbml/00001-sbml-l3v2.xml");
      if (!xml)
        return skipResult(
          "sbml/00001",
          "buildSbmlDiagram",
          ".cache/golden-io/sbml/00001-sbml-l3v2.xml",
          t0,
          "cached file missing",
        );
      try {
        const doc = parseSbml(xml, "00001-sbml-l3v2.xml");
        const model = doc.model;
        const graph = buildSbmlDiagram(model as unknown as Parameters<typeof buildSbmlDiagram>[0]);
        return makeCellsCheckResult({
          target: "sbml/00001",
          builder: "buildSbmlDiagram + renderSbmlSvg + renderCellsSvg",
          source: ".cache/golden-io/sbml/00001-sbml-l3v2.xml",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          extraSvgChecks: [
            {
              label: "renderSbmlSvg(light)",
              svg: renderSbmlSvg(model as unknown as Parameters<typeof renderSbmlSvg>[0], { theme: "light" }),
              theme: "light",
            },
            {
              label: "renderSbmlSvg(dark)",
              svg: renderSbmlSvg(model as unknown as Parameters<typeof renderSbmlSvg>[0], { theme: "dark" }),
              theme: "dark",
            },
          ],
        });
      } catch (err) {
        return errorResult("sbml/00001", "buildSbmlDiagram", ".cache/golden-io/sbml/00001-sbml-l3v2.xml", t0, err);
      }
    },
  });

  // 5. SWMM (cached model_weir_setting.inp)
  targets.push({
    target: "swmm/weir_setting",
    run: async () => {
      const t0 = performance.now();
      const inp = readCachedText("swmm/model_weir_setting.inp");
      if (!inp)
        return skipResult(
          "swmm/weir_setting",
          "buildSwmmDiagram",
          ".cache/golden-io/swmm/model_weir_setting.inp",
          t0,
          "cached file missing",
        );
      try {
        const deck = parseSwmm(inp);
        const graph = buildSwmmDiagram(deck as unknown as Parameters<typeof buildSwmmDiagram>[0]);
        return makeCellsCheckResult({
          target: "swmm/weir_setting",
          builder: "buildSwmmDiagram + renderSwmmSvg + renderCellsSvg",
          source: ".cache/golden-io/swmm/model_weir_setting.inp",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          extraSvgChecks: [
            {
              label: "renderSwmmSvg(light)",
              svg: renderSwmmSvg(deck as unknown as Parameters<typeof renderSwmmSvg>[0], { theme: "light" }),
              theme: "light",
            },
            {
              label: "renderSwmmSvg(dark)",
              svg: renderSwmmSvg(deck as unknown as Parameters<typeof renderSwmmSvg>[0], { theme: "dark" }),
              theme: "dark",
            },
          ],
        });
      } catch (err) {
        return errorResult(
          "swmm/weir_setting",
          "buildSwmmDiagram",
          ".cache/golden-io/swmm/model_weir_setting.inp",
          t0,
          err,
        );
      }
    },
  });

  // 6. JSBSim (cached c172p.xml)
  targets.push({
    target: "jsbsim/c172p",
    run: async () => {
      const t0 = performance.now();
      const xml = readCachedText("jsbsim/c172p.xml");
      if (!xml)
        return skipResult(
          "jsbsim/c172p",
          "buildJsbsimDiagram",
          ".cache/golden-io/jsbsim/c172p.xml",
          t0,
          "cached file missing",
        );
      try {
        const doc = parseJsbsim(xml, "c172p.xml");
        const graph = buildJsbsimDiagram(doc as unknown as Parameters<typeof buildJsbsimDiagram>[0]);
        return makeCellsCheckResult({
          target: "jsbsim/c172p",
          builder: "buildJsbsimDiagram + renderJsbsimSvg + renderCellsSvg",
          source: ".cache/golden-io/jsbsim/c172p.xml",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          extraSvgChecks: [
            {
              label: "renderJsbsimSvg(light)",
              svg: renderJsbsimSvg(doc as unknown as Parameters<typeof renderJsbsimSvg>[0], { theme: "light" }),
              theme: "light",
            },
            {
              label: "renderJsbsimSvg(dark)",
              svg: renderJsbsimSvg(doc as unknown as Parameters<typeof renderJsbsimSvg>[0], { theme: "dark" }),
              theme: "dark",
            },
          ],
        });
      } catch (err) {
        return errorResult("jsbsim/c172p", "buildJsbsimDiagram", ".cache/golden-io/jsbsim/c172p.xml", t0, err);
      }
    },
  });

  // 7. OpenSCENARIO (cached cut-in.xosc)
  targets.push({
    target: "openscenario/cut-in",
    run: async () => {
      const t0 = performance.now();
      const xosc = readCachedText("openscenario/cut-in.xosc");
      if (!xosc)
        return skipResult(
          "openscenario/cut-in",
          "buildOpenScenarioDiagram",
          ".cache/golden-io/openscenario/cut-in.xosc",
          t0,
          "cached file missing",
        );
      try {
        const doc = parseOpenScenario(xosc, "cut-in.xosc");
        const sim = simulateScenario(doc, { duration: 5.0, stepSize: 0.1 });
        const entities = Array.from(doc.entities.entries()).map(([name, ent]) => ({
          name,
          role: (ent.isEgo ? "ego" : "target") as "ego" | "target",
          speed: sim.finalStates[name]?.speed ?? 25.0,
          x: sim.finalStates[name]?.x ?? 40.0,
          lane: Math.max(1, Math.abs(sim.finalStates[name]?.lane ?? 2)),
        }));
        const scenLike = {
          title: "OpenSCENARIO Cut-In (cut-in.xosc)",
          roadLengthMeters: 250,
          laneCount: 3,
          entities,
          safety: {
            ttcSec: Number.isFinite(sim.minTtc) ? sim.minTtc : 9.9,
            minDistanceMeters: Number.isFinite(sim.minDistance) ? sim.minDistance : 20,
            rssViolated: sim.hasCollision,
          },
        };
        const graph = buildOpenScenarioDiagram(scenLike);
        return makeCellsCheckResult({
          target: "openscenario/cut-in",
          builder: "buildOpenScenarioDiagram + renderOpenScenarioSvg + renderCellsSvg",
          source: ".cache/golden-io/openscenario/cut-in.xosc",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          extraSvgChecks: [
            {
              label: "renderOpenScenarioSvg(light)",
              svg: renderOpenScenarioSvg(scenLike, { theme: "light" }),
              theme: "light",
            },
            {
              label: "renderOpenScenarioSvg(dark)",
              svg: renderOpenScenarioSvg(scenLike, { theme: "dark" }),
              theme: "dark",
            },
          ],
        });
      } catch (err) {
        return errorResult(
          "openscenario/cut-in",
          "buildOpenScenarioDiagram",
          ".cache/golden-io/openscenario/cut-in.xosc",
          t0,
          err,
        );
      }
    },
  });

  // 8. Touchstone (cached ntwk1.s2p)
  targets.push({
    target: "touchstone/ntwk1",
    run: async () => {
      const t0 = performance.now();
      const s2p = readCachedText("touchstone/ntwk1.s2p");
      if (!s2p)
        return skipResult(
          "touchstone/ntwk1",
          "buildTouchstoneDiagram",
          ".cache/golden-io/touchstone/ntwk1.s2p",
          t0,
          "cached file missing",
        );
      try {
        const deck = parseTouchstone(s2p, "ntwk1.s2p");
        const netLike = {
          portCount: deck.numPorts,
          referenceImpedance: deck.options.referenceResistance ?? 50.0,
          isPassive: true,
          maxGainDb: -0.2,
        };
        const graph = buildTouchstoneDiagram(netLike);
        return makeCellsCheckResult({
          target: "touchstone/ntwk1",
          builder: "buildTouchstoneDiagram + renderTouchstoneSvg + renderCellsSvg",
          source: ".cache/golden-io/touchstone/ntwk1.s2p",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          extraSvgChecks: [
            {
              label: "renderTouchstoneSvg(light)",
              svg: renderTouchstoneSvg(netLike, { theme: "light" }),
              theme: "light",
            },
            { label: "renderTouchstoneSvg(dark)", svg: renderTouchstoneSvg(netLike, { theme: "dark" }), theme: "dark" },
          ],
        });
      } catch (err) {
        return errorResult(
          "touchstone/ntwk1",
          "buildTouchstoneDiagram",
          ".cache/golden-io/touchstone/ntwk1.s2p",
          t0,
          err,
        );
      }
    },
  });

  // 9. EPANET (cached net1.inp -> plan + HGL + DiagramData)
  targets.push({
    target: "epanet/net1",
    run: async () => {
      const t0 = performance.now();
      const inp = readCachedText("epanet/net1.inp");
      if (!inp)
        return skipResult(
          "epanet/net1",
          "renderEpanetPlanSvg",
          ".cache/golden-io/epanet/net1.inp",
          t0,
          "cached file missing",
        );
      try {
        const net = parseInp(inp, "net1.inp");
        const sol = solveHydraulics(net);
        const cells: RawGraphCell[] = [];
        net.junctions.forEach((j, idx) => {
          cells.push({
            id: j.id,
            shape: "circle",
            x: 80 + (idx % 5) * 90,
            y: 120 + Math.floor(idx / 5) * 80,
            width: 24,
            height: 24,
            label: j.id,
          });
        });
        net.reservoirs.forEach((r, idx) => {
          cells.push({ id: r.id, shape: "rect", x: 60 + idx * 100, y: 40, width: 36, height: 28, label: r.id });
        });
        net.tanks.forEach((t, idx) => {
          cells.push({ id: t.id, shape: "rect", x: 180 + idx * 100, y: 40, width: 34, height: 34, label: t.id });
        });
        for (const p of net.pipes) {
          cells.push({
            id: `pipe_${p.id}`,
            shape: "edge",
            source: { cell: p.node1 },
            target: { cell: p.node2 },
            label: p.id,
          });
        }
        for (const p of net.pumps) {
          cells.push({
            id: `pump_${p.id}`,
            shape: "edge",
            source: { cell: p.node1 },
            target: { cell: p.node2 },
            label: p.id,
          });
        }
        const modelLike = net as unknown as Parameters<typeof renderEpanetPlanSvg>[0];
        const planLight = renderEpanetPlanSvg(modelLike, { theme: "light" });
        const planDark = renderEpanetPlanSvg(modelLike, { theme: "dark" });
        const pathNodes = Array.from(net.junctions.values()).slice(0, 4);
        const pathPipes = Array.from(net.pipes.values()).slice(0, 3);
        const hglLight = renderEpanetHglProfileSvg(
          pathNodes as unknown as Parameters<typeof renderEpanetHglProfileSvg>[0],
          pathPipes as unknown as Parameters<typeof renderEpanetHglProfileSvg>[1],
          { theme: "light" },
        );
        const hglDark = renderEpanetHglProfileSvg(
          pathNodes as unknown as Parameters<typeof renderEpanetHglProfileSvg>[0],
          pathPipes as unknown as Parameters<typeof renderEpanetHglProfileSvg>[1],
          { theme: "dark" },
        );

        const res = makeCellsCheckResult({
          target: "epanet/net1",
          builder: "renderEpanetPlanSvg + renderEpanetHglProfileSvg + renderCellsSvg",
          source: ".cache/golden-io/epanet/net1.inp",
          t0,
          cells,
          extraSvgChecks: [
            { label: "plan(light)", svg: planLight, theme: "light" },
            { label: "plan(dark)", svg: planDark, theme: "dark" },
            { label: "hgl(light)", svg: hglLight, theme: "light" },
            { label: "hgl(dark)", svg: hglDark, theme: "dark" },
          ],
          extraNotes: `converged=${sol.converged}`,
        });
        // Check native EPANET light vs dark adaptation explicitly
        const nativeAdapt = validateThemeAdaptation(planLight, planDark);
        if (!nativeAdapt.ok && res.status === "PASS") {
          res.status = "FAIL";
          res.notes = `native EPANET theme check: ${nativeAdapt.reason}`;
        }
        return res;
      } catch (err) {
        return errorResult("epanet/net1", "renderEpanetPlanSvg", ".cache/golden-io/epanet/net1.inp", t0, err);
      }
    },
  });

  // 10. NMODL (cached hh.mod)
  targets.push({
    target: "nmodl/hh",
    run: async () => {
      const t0 = performance.now();
      const mod = readCachedText("nmodl/hh.mod");
      if (!mod)
        return skipResult("nmodl/hh", "buildNmodlDiagram", ".cache/golden-io/nmodl/hh.mod", t0, "cached file missing");
      try {
        const doc = parseNmodl(mod);
        const sim = solveNmodlActionPotential(doc, {
          tEnd: 20.0,
          dt: 0.05,
          stimAmp: 10.0,
          stimStart: 2.0,
          stimDuration: 15.0,
        });
        const nmodlGraph = buildNmodlDiagram({
          mechanismName: doc.model.suffix ?? "hh",
          membraneCapacitanceUf: 1.0,
          hasElectrode: true,
        });
        nmodlGraph.actionPotentialTrajectory = { times: sim.time, vm: sim.v };
        nmodlGraph.peakVoltageMv = sim.vPeak;
        const cable = buildDefaultNeuronMorphology(doc.model.suffix ?? "hh", { injAmp: 10.0, somaVm: sim.vPeak });
        const svgLight = renderNmodlDiagramSvg(nmodlGraph, "light");
        const svgDark = renderNmodlDiagramSvg(nmodlGraph, "dark");
        const cableLight = renderMorphologicalCableSvg(cable, { theme: "light" });
        const cableDark = renderMorphologicalCableSvg(cable, { theme: "dark" });

        // Build X6 cell representation of membrane channels
        const cells: RawGraphCell[] = [
          { id: "membrane_rail", shape: "rect", x: 80, y: 60, width: 420, height: 32, label: "Membrane" },
          ...nmodlGraph.channels.map((ch, i) => ({
            id: `ch_${ch.id}`,
            shape: "rect",
            x: 100 + i * 130,
            y: 160,
            width: 100,
            height: 60,
            label: ch.name,
          })),
          ...nmodlGraph.channels.map((ch) => ({
            id: `edge_${ch.id}`,
            shape: "edge",
            source: { cell: "membrane_rail" },
            target: { cell: `ch_${ch.id}` },
          })),
        ];

        const res = makeCellsCheckResult({
          target: "nmodl/hh",
          builder: "buildNmodlDiagram + renderNmodlDiagramSvg + renderMorphologicalCableSvg",
          source: ".cache/golden-io/nmodl/hh.mod",
          t0,
          cells,
          extraSvgChecks: [
            { label: "nmodl(light)", svg: svgLight, theme: "light" },
            { label: "nmodl(dark)", svg: svgDark, theme: "dark" },
            { label: "cable(light)", svg: cableLight, theme: "light" },
            { label: "cable(dark)", svg: cableDark, theme: "dark" },
          ],
          extraNotes: `vPeak=${sim.vPeak.toFixed(1)}mV`,
        });
        const adapt = validateThemeAdaptation(svgLight, svgDark);
        if (!adapt.ok && res.status === "PASS") {
          res.status = "FAIL";
          res.notes = `nmodl theme check: ${adapt.reason}`;
        }
        return res;
      } catch (err) {
        return errorResult("nmodl/hh", "buildNmodlDiagram", ".cache/golden-io/nmodl/hh.mod", t0, err);
      }
    },
  });

  // 11. FITS Astronomical Image (cached test0.fits)
  targets.push({
    target: "fits/test0",
    run: async () => {
      const t0 = performance.now();
      const bytes = readCachedBytes("fits/test0.fits");
      if (!bytes)
        return skipResult(
          "fits/test0",
          "renderFitsImageSvg",
          ".cache/golden-io/fits/test0.fits",
          t0,
          "cached file missing",
        );
      try {
        // Construct a synthetic 2D HDU if primary HDU has NAXIS=0, or parse directly
        const parsedHdu = parseFitsAstro(bytes);
        const hdu =
          parsedHdu.width > 0 && parsedHdu.height > 0 && parsedHdu.data.length > 0
            ? parsedHdu
            : {
                ...parsedHdu,
                width: 32,
                height: 32,
                data: Array.from({ length: 32 }, (_, y) =>
                  Array.from({ length: 32 }, (_, x) => Math.exp(-(((x - 16) ** 2 + (y - 16) ** 2) / 24)) * 1000),
                ),
                dataMin: 0,
                dataMax: 1000,
              };
        const svgLight = renderFitsImageSvg(hdu, { darkMode: false, stretch: "arcsinh", colormap: "viridis" });
        const svgDark = renderFitsImageSvg(hdu, { darkMode: true, stretch: "arcsinh", colormap: "viridis" });
        const cells: RawGraphCell[] = [
          {
            id: "fits_frame",
            shape: "rect",
            x: 40,
            y: 40,
            width: Math.max(120, hdu.width * 4),
            height: Math.max(120, hdu.height * 4),
            label: hdu.objectName ?? "test0.fits",
          },
        ];
        const res = makeCellsCheckResult({
          target: "fits/test0",
          builder: "renderFitsImageSvg + renderCellsSvg",
          source: ".cache/golden-io/fits/test0.fits",
          t0,
          cells,
          requireConnectedEdges: false,
          extraSvgChecks: [
            { label: "fits(light)", svg: svgLight, theme: "light" },
            { label: "fits(dark)", svg: svgDark, theme: "dark" },
          ],
        });
        const adapt = validateThemeAdaptation(svgLight, svgDark);
        if (!adapt.ok && res.status === "PASS") {
          res.status = "FAIL";
          res.notes = `fits theme check: ${adapt.reason}`;
        }
        return res;
      } catch (err) {
        return errorResult("fits/test0", "renderFitsImageSvg", ".cache/golden-io/fits/test0.fits", t0, err);
      }
    },
  });

  // 12. SEG-Y Seismic WVA (cached small.sgy)
  targets.push({
    target: "segy/small",
    run: async () => {
      const t0 = performance.now();
      const bytes = readCachedBytes("segy/small.sgy");
      if (!bytes)
        return skipResult(
          "segy/small",
          "renderSegyWvaSvg",
          ".cache/golden-io/segy/small.sgy",
          t0,
          "cached file missing",
        );
      try {
        const segy = decodeSegyBuffer(bytes);
        const survey = {
          id: "small_sgy",
          title: "equinor/segyio small.sgy",
          textHeaders: segy.textualHeader.cards.map((c) => c.raw),
          binaryHeader: {
            sampleIntervalUs: segy.binaryHeader.sampleIntervalUs,
            samplesPerTrace: segy.binaryHeader.samplesPerTrace,
            formatCode: segy.binaryHeader.sampleFormatCode,
          },
          traces: segy.traces.map((tr, idx) => ({
            header: {
              traceNumber: tr.header.traceSeqLine ?? idx + 1,
              cdp: tr.header.cdp ?? idx + 1,
              inline: tr.header.inline3D ?? 1,
              crossline: tr.header.crossline3D ?? idx + 1,
              sourceX: tr.header.sourceX ?? 0,
              sourceY: tr.header.sourceY ?? 0,
              receiverX: tr.header.groupX ?? 0,
              receiverY: tr.header.groupY ?? 0,
              elevation: 0,
              delayMs: 0,
            },
            samples: tr.samples,
          })),
        };
        const svgLight = renderSegyWvaSvg(survey, { darkMode: false, applyAgc: true });
        const svgDark = renderSegyWvaSvg(survey, { darkMode: true, applyAgc: true });
        const cells: RawGraphCell[] = survey.traces.slice(0, 12).map((tr, i) => ({
          id: `trace_${i}`,
          shape: "rect",
          x: 40 + i * 36,
          y: 40,
          width: 24,
          height: 200,
          label: `CDP ${tr.header.cdp}`,
        }));
        const res = makeCellsCheckResult({
          target: "segy/small",
          builder: "renderSegyWvaSvg + renderCellsSvg",
          source: ".cache/golden-io/segy/small.sgy",
          t0,
          cells,
          requireConnectedEdges: false,
          extraSvgChecks: [
            { label: "segy(light)", svg: svgLight, theme: "light" },
            { label: "segy(dark)", svg: svgDark, theme: "dark" },
          ],
          extraNotes: `traces=${survey.traces.length}`,
        });
        const adapt = validateThemeAdaptation(svgLight, svgDark);
        if (!adapt.ok && res.status === "PASS") {
          res.status = "FAIL";
          res.notes = `segy theme check: ${adapt.reason}`;
        }
        return res;
      } catch (err) {
        return errorResult("segy/small", "renderSegyWvaSvg", ".cache/golden-io/segy/small.sgy", t0, err);
      }
    },
  });

  // 13. Crystallography CIF + PXRD (cached 1A8O.cif)
  targets.push({
    target: "crystallography/1A8O",
    run: async () => {
      const t0 = performance.now();
      const cif = readCachedText("iucr-cif/1A8O.cif");
      if (!cif)
        return skipResult(
          "crystallography/1A8O",
          "renderCrystalUnitCellSvg",
          ".cache/golden-io/iucr-cif/1A8O.cif",
          t0,
          "cached file missing",
        );
      try {
        const structure = parseCif(cif);
        const peaks = simulatePxrd(structure);
        const svgLight = renderCrystalUnitCellSvg(structure, { darkMode: false });
        const svgDark = renderCrystalUnitCellSvg(structure, { darkMode: true });
        const pxrdLight = renderPxrdSvg(peaks, { darkMode: false });
        const pxrdDark = renderPxrdSvg(peaks, { darkMode: true });
        const cells: RawGraphCell[] = (
          structure.atoms.length > 0
            ? structure.atoms.slice(0, 12)
            : [{ label: "C1", element: "C", fractX: 0.2, fractY: 0.2, fractZ: 0.2 }]
        ).map((a, i) => ({
          id: `atom_${i}`,
          shape: "circle",
          x: 80 + (i % 4) * 80,
          y: 80 + Math.floor(i / 4) * 80,
          width: 36,
          height: 36,
          label: a.element,
        }));
        const res = makeCellsCheckResult({
          target: "crystallography/1A8O",
          builder: "renderCrystalUnitCellSvg + renderPxrdSvg + renderCellsSvg",
          source: ".cache/golden-io/iucr-cif/1A8O.cif",
          t0,
          cells,
          requireConnectedEdges: false,
          extraSvgChecks: [
            { label: "unitCell(light)", svg: svgLight, theme: "light" },
            { label: "unitCell(dark)", svg: svgDark, theme: "dark" },
            { label: "pxrd(light)", svg: pxrdLight, theme: "light" },
            { label: "pxrd(dark)", svg: pxrdDark, theme: "dark" },
          ],
          extraNotes: `atoms=${structure.atoms.length}, peaks=${peaks.length}`,
        });
        const adapt = validateThemeAdaptation(svgLight, svgDark);
        if (!adapt.ok && res.status === "PASS") {
          res.status = "FAIL";
          res.notes = `crystal theme check: ${adapt.reason}`;
        }
        return res;
      } catch (err) {
        return errorResult(
          "crystallography/1A8O",
          "renderCrystalUnitCellSvg",
          ".cache/golden-io/iucr-cif/1A8O.cif",
          t0,
          err,
        );
      }
    },
  });

  // 14. Molecular 2D Structure (cached delaney-processed.csv first SMILES)
  targets.push({
    target: "molecular/smiles",
    run: async () => {
      const t0 = performance.now();
      const csv = readCachedText("smiles/delaney-processed.csv");
      let smiles = "CC(=O)Oc1ccccc1C(=O)O";
      let title = "Aspirin";
      let src = "synthetic-aspirin";
      if (csv) {
        const lines = csv.split(/\r?\n/).filter((l) => l.trim().length > 0);
        if (lines.length >= 2) {
          const cols = lines[1]!.split(",");
          const rawSmiles = cols[cols.length - 1]?.trim();
          const rawName = cols[0]?.trim();
          if (rawSmiles) {
            smiles = rawSmiles;
            title = rawName || "Molecule";
            src = ".cache/golden-io/smiles/delaney-processed.csv";
          }
        }
      }
      try {
        const mol = buildMolecularDiagramFromSmiles(smiles, { title });
        const svgLight = renderMolecularStructureSvg(mol, { theme: "light" });
        const svgDark = renderMolecularStructureSvg(mol, { theme: "dark" });
        const cells: RawGraphCell[] = [
          ...mol.atoms.map((a, i) => ({
            id: `atom_${i}`,
            shape: "circle",
            x: a.x,
            y: a.y,
            width: 28,
            height: 28,
            label: a.element,
          })),
          ...mol.bonds.map((b) => ({
            id: b.id,
            shape: "edge",
            source: { cell: `atom_${b.source}` },
            target: { cell: `atom_${b.target}` },
          })),
        ];
        const res = makeCellsCheckResult({
          target: "molecular/smiles",
          builder: "buildMolecularDiagramFromSmiles + renderMolecularStructureSvg",
          source: src,
          t0,
          cells,
          extraSvgChecks: [
            { label: "mol(light)", svg: svgLight, theme: "light" },
            { label: "mol(dark)", svg: svgDark, theme: "dark" },
          ],
          extraNotes: `atoms=${mol.atoms.length}, bonds=${mol.bonds.length}`,
        });
        const adapt = validateThemeAdaptation(svgLight, svgDark);
        if (!adapt.ok && res.status === "PASS") {
          res.status = "FAIL";
          res.notes = `molecular theme check: ${adapt.reason}`;
        }
        return res;
      } catch (err) {
        return errorResult("molecular/smiles", "buildMolecularDiagramFromSmiles", src, t0, err);
      }
    },
  });

  // 15. OpenSim Musculoskeletal Tree (cached double_pendulum.osim)
  targets.push({
    target: "opensim/double_pendulum",
    run: async () => {
      const t0 = performance.now();
      const osim = readCachedText("opensim/double_pendulum.osim");
      if (!osim)
        return skipResult(
          "opensim/double_pendulum",
          "renderOpenSimTopologySvg",
          ".cache/golden-io/opensim/double_pendulum.osim",
          t0,
          "cached file missing",
        );
      try {
        const doc = parseOpenSim(osim, "double_pendulum.osim");
        const topoSvg = renderOpenSimTopologySvg(doc as unknown as Parameters<typeof renderOpenSimTopologySvg>[0]);
        const cells: RawGraphCell[] = [
          ...doc.bodies.map((b, i) => ({
            id: `body_${b.name}`,
            shape: "rect",
            x: 80 + i * 200,
            y: 120,
            width: 140,
            height: 60,
            label: `${b.name} (${b.mass} kg)`,
          })),
          ...doc.joints
            .filter((j) => {
              const pBody = j.parentFrame.replace(/_offset$/, "");
              const cBody = j.childFrame.replace(/_offset$/, "");
              return doc.bodies.some((b) => b.name === pBody) && doc.bodies.some((b) => b.name === cBody);
            })
            .map((j) => ({
              id: `joint_${j.name}`,
              shape: "edge",
              source: { cell: `body_${j.parentFrame.replace(/_offset$/, "")}` },
              target: { cell: `body_${j.childFrame.replace(/_offset$/, "")}` },
              label: j.name,
            })),
        ];
        return makeCellsCheckResult({
          target: "opensim/double_pendulum",
          builder: "renderOpenSimTopologySvg + renderCellsSvg",
          source: ".cache/golden-io/opensim/double_pendulum.osim",
          t0,
          cells,
          extraSvgChecks: [{ label: "renderOpenSimTopologySvg", svg: topoSvg, theme: "dark" }],
          extraNotes: `bodies=${doc.bodies.length}, joints=${doc.joints.length}`,
        });
      } catch (err) {
        return errorResult(
          "opensim/double_pendulum",
          "renderOpenSimTopologySvg",
          ".cache/golden-io/opensim/double_pendulum.osim",
          t0,
          err,
        );
      }
    },
  });

  // 16. Aspen Process Flow Diagram (Sugiyama DAG + Recycle Loop)
  targets.push({
    target: "aspen/distillation",
    run: async () => {
      const t0 = performance.now();
      try {
        const model = {
          title: "Ammonia Synthesis Loop",
          blocks: [
            { name: "CONDENSER", type: "HEATX" },
            { name: "REACTOR", type: "PLUGFLOW" },
            { name: "MIXER", type: "MIXER" },
          ],
          streams: [
            { name: "MAKEUP", toBlock: "MIXER", phase: "vapor" as const },
            { name: "FEED", fromBlock: "MIXER", toBlock: "REACTOR", phase: "vapor" as const },
            { name: "HOTGAS", fromBlock: "REACTOR", toBlock: "CONDENSER", phase: "mixed" as const },
            { name: "RECYCLE", fromBlock: "CONDENSER", toBlock: "MIXER", phase: "vapor" as const },
            { name: "PRODUCT", fromBlock: "CONDENSER", phase: "liquid" as const },
          ],
        };
        const graph = buildAspenDiagram(model);
        return makeCellsCheckResult({
          target: "aspen/distillation",
          builder: "buildAspenDiagram + renderAspenSvg + renderCellsSvg",
          source: "synthetic/aspen-ammonia-loop",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          extraSvgChecks: [
            { label: "renderAspenSvg(light)", svg: renderAspenSvg(model, { theme: "light" }), theme: "light" },
            { label: "renderAspenSvg(dark)", svg: renderAspenSvg(model, { theme: "dark" }), theme: "dark" },
          ],
        });
      } catch (err) {
        return errorResult("aspen/distillation", "buildAspenDiagram", "synthetic/aspen-ammonia-loop", t0, err);
      }
    },
  });

  // 17. AUTOSAR VFB Architecture
  targets.push({
    target: "autosar/vfb",
    run: async () => {
      const t0 = performance.now();
      try {
        const model = {
          title: "ZonalBrakeByWireComposition",
          components: [
            {
              shortName: "PedalFeelSensorSwc",
              kind: "SENSOR-ACTUATOR-SW-COMPONENT-TYPE" as const,
              ports: [{ shortName: "PedalTravelOut", direction: "provided" as const, interfaceRef: "/Pkg/IF_Pedal" }],
            },
            {
              shortName: "BrakeTorqueArbitratorSwc",
              kind: "APPLICATION-SW-COMPONENT-TYPE" as const,
              ports: [
                { shortName: "PedalTravelIn", direction: "required" as const, interfaceRef: "/Pkg/IF_Pedal" },
                { shortName: "BrakeCmdOut", direction: "provided" as const, interfaceRef: "/Pkg/IF_Torque" },
              ],
            },
            {
              shortName: "ZonalBrakeByWireComposition",
              kind: "COMPOSITION-SW-COMPONENT-TYPE" as const,
              subComponents: [
                { shortName: "PedalDualChannel", typeRef: "/Pkg/PedalFeelSensorSwc" },
                { shortName: "CentralBrakeArbitrator", typeRef: "/Pkg/BrakeTorqueArbitratorSwc" },
              ],
              connectors: [
                {
                  shortName: "Conn_Pedal_to_Arb",
                  kind: "ASSEMBLY-SW-CONNECTOR" as const,
                  provider: { component: "PedalDualChannel", port: "PedalTravelOut" },
                  requirer: { component: "CentralBrakeArbitrator", port: "PedalTravelIn" },
                },
              ],
            },
          ],
          frames: [{ shortName: "CAN_BrakeCmdFrame", frameId: 0x120, length: 8, pduRef: "/Pkg/BrakeCmdPdu" }],
        };
        const graph = buildAutosarDiagram(model);
        return makeCellsCheckResult({
          target: "autosar/vfb",
          builder: "buildAutosarDiagram + renderAutosarSvg + renderCellsSvg",
          source: "synthetic/autosar-vfb",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          extraSvgChecks: [
            { label: "renderAutosarSvg(light)", svg: renderAutosarSvg(model, { theme: "light" }), theme: "light" },
            { label: "renderAutosarSvg(dark)", svg: renderAutosarSvg(model, { theme: "dark" }), theme: "dark" },
          ],
        });
      } catch (err) {
        return errorResult("autosar/vfb", "buildAutosarDiagram", "synthetic/autosar-vfb", t0, err);
      }
    },
  });

  // 18. Simulink Block Diagram
  targets.push({
    target: "simulink/feedback",
    run: async () => {
      const t0 = performance.now();
      try {
        const model: SimulinkModelLike = {
          name: "PID_Control_Loop",
          rootSystem: {
            name: "PID_Control_Loop",
            blocks: [
              { name: "Setpoint", type: "Constant", position: { x: 60, y: 120, width: 60, height: 40 } },
              { name: "Sum", type: "Sum", position: { x: 180, y: 120, width: 40, height: 40 } },
              {
                name: "GainK",
                type: "Gain",
                parameters: { Gain: "2.5" },
                position: { x: 280, y: 115, width: 70, height: 50 },
              },
              {
                name: "Plant",
                type: "TransferFcn",
                parameters: { Numerator: "[1]", Denominator: "[1 2 1]" },
                position: { x: 420, y: 110, width: 100, height: 60 },
              },
              { name: "Scope", type: "Scope", position: { x: 590, y: 120, width: 60, height: 40 } },
            ],
            lines: [
              { id: "l1", srcBlock: "Setpoint", srcPort: 1, dstBlock: "Sum", dstPort: 1 },
              { id: "l2", srcBlock: "Sum", srcPort: 1, dstBlock: "GainK", dstPort: 1 },
              { id: "l3", srcBlock: "GainK", srcPort: 1, dstBlock: "Plant", dstPort: 1 },
              { id: "l4", srcBlock: "Plant", srcPort: 1, dstBlock: "Scope", dstPort: 1 },
            ],
          },
        };
        const graph = buildSimulinkDiagram(model);
        return makeCellsCheckResult({
          target: "simulink/feedback",
          builder: "buildSimulinkDiagram + renderSimulinkSvg + renderCellsSvg",
          source: "synthetic/simulink-pid",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          extraSvgChecks: [{ label: "renderSimulinkSvg", svg: renderSimulinkSvg(model) }],
        });
      } catch (err) {
        return errorResult("simulink/feedback", "buildSimulinkDiagram", "synthetic/simulink-pid", t0, err);
      }
    },
  });

  // 19. PSCAD Substation
  targets.push({
    target: "pscad/substation",
    run: async () => {
      const t0 = performance.now();
      try {
        const proj: PscadProjectLike = {
          name: "WindFarmSubstation",
          rootModule: {
            buses: [
              { id: "B1", name: "Bus1_33kV", voltageBaseKv: 33, position: { x: 100, y: 150 }, length: 120 },
              { id: "B2", name: "Bus2_230kV", voltageBaseKv: 230, position: { x: 400, y: 150 }, length: 120 },
            ],
            components: [
              {
                id: "WTG1",
                definitionName: "inverter_fmu",
                instanceName: "WindTurbine_1",
                position: { x: 50, y: 150 },
                parameters: { rated_mva: 10.0, rated_kv: 33.0 },
              },
              {
                id: "T1",
                definitionName: "xfmr-3p",
                instanceName: "MainSubstationTransformer",
                position: { x: 250, y: 150 },
                parameters: { MVA: 100.0, V1: 33.0, V2: 230.0, X: 0.08 },
              },
            ],
            wires: [
              {
                id: "w1",
                vertices: [
                  { x: 100, y: 150 },
                  { x: 250, y: 150 },
                ],
              },
              {
                id: "w2",
                vertices: [
                  { x: 320, y: 150 },
                  { x: 400, y: 150 },
                ],
              },
            ],
          },
        };
        const graph = buildPscadDiagram(proj);
        return makeCellsCheckResult({
          target: "pscad/substation",
          builder: "buildPscadDiagram + renderPscadSvg + renderCellsSvg",
          source: "synthetic/pscad-substation",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          extraSvgChecks: [{ label: "renderPscadSvg", svg: renderPscadSvg(proj) }],
        });
      } catch (err) {
        return errorResult("pscad/substation", "buildPscadDiagram", "synthetic/pscad-substation", t0, err);
      }
    },
  });

  // 20. PLCopen IEC 61131-3 FBD
  targets.push({
    target: "plcopen/safety_fbd",
    run: async () => {
      const t0 = performance.now();
      try {
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0201">
  <fileHeader companyName="ModelScript" productName="IEC61131" productVersion="2026" />
  <contentHeader name="SafetyWeldCell" />
  <types><dataTypes /><pous>
    <pou name="PRG_Safety" pouType="program">
      <interface>
        <inputVars>
          <variable name="bCurtainA"><type><BOOL /></type></variable>
          <variable name="bCurtainB"><type><BOOL /></type></variable>
        </inputVars>
        <outputVars>
          <variable name="bRelayEnable"><type><BOOL /></type></variable>
        </outputVars>
      </interface>
      <body><ST><xhtml xmlns="http://www.w3.org/1999/xhtml">bRelayEnable := bCurtainA AND bCurtainB;</xhtml></ST></body>
    </pou>
  </pous></types>
</project>`;
        const project = parsePlcopen(xml, "safety.plcopen");
        const res = buildPlcopenDiagram(project as unknown as Parameters<typeof buildPlcopenDiagram>[0]);
        return makeDiagramDataCheckResult({
          target: "plcopen/safety_fbd",
          builder: "buildPlcopenDiagram + renderPlcopenSvg + renderPolyglotDiagramToSvg",
          source: "synthetic/plcopen-tc6",
          t0,
          diagram: res.diagram as unknown as DiagramData,
          extraSvgChecks: [
            {
              label: "renderPlcopenSvg",
              svg: renderPlcopenSvg(project as unknown as Parameters<typeof renderPlcopenSvg>[0]),
            },
          ],
        });
      } catch (err) {
        return errorResult("plcopen/safety_fbd", "buildPlcopenDiagram", "synthetic/plcopen-tc6", t0, err);
      }
    },
  });

  // 21. OLGA Subsea Flowline
  targets.push({
    target: "olga/subsea_tieback",
    run: async () => {
      const t0 = performance.now();
      try {
        const model = {
          title: "Subsea Gas-Condensate Tieback",
          flowpaths: [
            {
              name: "FLOWLINE_A",
              pipes: [
                { label: "PIPE_SEABED", length: 4200, diameter: 0.3048, elevation: -800 },
                { label: "RISER_CATENARY", length: 1100, diameter: 0.3048, elevation: 820 },
              ],
              valves: [{ name: "CHOKE_VALVE", position: 5200, diameter: 0.15, opening: 0.75 }],
              pumps: [{ name: "BOOSTER_PUMP_1", position: 3500, type: "MULTIPHASE", ratedHead: 250 }],
            },
          ],
          nodes: [
            { name: "WELL_1", type: "TERMINAL", flowpath: "FLOWLINE_A", boundaryPosition: 0 },
            { name: "SEP_1", type: "SEPARATOR", flowpath: "FLOWLINE_A", boundaryPosition: 1 },
          ],
        };
        const graph = buildOlgaDiagram(model);
        return makeCellsCheckResult({
          target: "olga/subsea_tieback",
          builder: "buildOlgaDiagram + renderOlgaSchematicSvg + renderCellsSvg",
          source: "synthetic/olga-tieback",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          extraSvgChecks: [{ label: "renderOlgaSchematicSvg", svg: renderOlgaSchematicSvg(model) }],
        });
      } catch (err) {
        return errorResult("olga/subsea_tieback", "buildOlgaDiagram", "synthetic/olga-tieback", t0, err);
      }
    },
  });

  // 22. OSCAL OT Security Architecture
  targets.push({
    target: "oscal/ot_ssp",
    run: async () => {
      const t0 = performance.now();
      try {
        const doc = {
          kind: "system-security-plan" as const,
          uuid: "770e8400-e29b-41d4-a716-446655440000",
          title: "SmartFactoryWorkcell_OT_SSP",
          systemName: "SmartFactoryWorkcell_OT",
          securitySensitivityLevel: "high",
          components: [
            {
              uuid: "comp-plc-1",
              title: "SafetyPLC",
              type: "plc",
              status: "operational",
              zone: "Field-OT",
              implementedControls: ["SC-7"],
            },
            {
              uuid: "comp-fw-1",
              title: "DmzFirewall",
              type: "interconnection",
              status: "operational",
              zone: "DMZ",
              implementedControls: ["SC-7"],
            },
          ],
          implementedRequirements: [
            { controlId: "sc-7", byComponents: [{ componentUuid: "comp-fw-1" }, { componentUuid: "comp-plc-1" }] },
          ],
        };
        const graph = buildOscalDiagram(doc);
        const diagram: DiagramData = {
          nodes: graph.nodes as unknown as DiagramNode[],
          edges: graph.edges as unknown as DiagramEdge[],
          coordinateSystem: null,
          diagramBackground: null,
        };
        return makeDiagramDataCheckResult({
          target: "oscal/ot_ssp",
          builder: "buildOscalDiagram + renderOscalBoundarySvg + renderPolyglotDiagramToSvg",
          source: "synthetic/oscal-ssp",
          t0,
          diagram,
          extraSvgChecks: [{ label: "renderOscalBoundarySvg", svg: renderOscalBoundarySvg(doc) }],
        });
      } catch (err) {
        return errorResult("oscal/ot_ssp", "buildOscalDiagram", "synthetic/oscal-ssp", t0, err);
      }
    },
  });

  // 23. Verilog-A Compact Device
  targets.push({
    target: "verilog-a/gan_hemt",
    run: async () => {
      const t0 = performance.now();
      try {
        const mod = {
          name: "GaN_HEMT_ASM_Thermal",
          ports: [
            { name: "drain", direction: "inout" as const, discipline: "electrical" },
            { name: "gate", direction: "inout" as const, discipline: "electrical" },
            { name: "source", direction: "inout" as const, discipline: "electrical" },
            { name: "tj", direction: "inout" as const, discipline: "thermal" },
          ],
          disciplines: [
            { discipline: "electrical", nodes: ["drain", "gate", "source", "di"] },
            { discipline: "thermal", nodes: ["tj"] },
          ],
          internalNodes: ["di"],
          parameters: [{ name: "Vth0", type: "real", defaultValue: 1.65 }],
          variables: [{ name: "Ids" }, { name: "Qgs" }],
          analogBlock: {
            statements: [
              {
                kind: "contribution" as const,
                lhs: { nature: "I", node1: "drain", node2: "source" },
                rhs: { kind: "identifier" as const, name: "Ids" },
              },
              {
                kind: "contribution" as const,
                lhs: { nature: "Pwr", node1: "tj" },
                rhs: { kind: "identifier" as const, name: "P_diss" },
              },
            ],
          },
        };
        const graph = buildVerilogADiagram(mod);
        const diagram: DiagramData = {
          nodes: graph.nodes as unknown as DiagramNode[],
          edges: graph.edges as unknown as DiagramEdge[],
          coordinateSystem: null,
          diagramBackground: null,
        };
        return makeDiagramDataCheckResult({
          target: "verilog-a/gan_hemt",
          builder: "buildVerilogADiagram + renderVerilogASvg + renderPolyglotDiagramToSvg",
          source: "synthetic/verilog-a-hemt",
          t0,
          diagram,
          extraSvgChecks: [{ label: "renderVerilogASvg", svg: renderVerilogASvg(mod) }],
        });
      } catch (err) {
        return errorResult("verilog-a/gan_hemt", "buildVerilogADiagram", "synthetic/verilog-a-hemt", t0, err);
      }
    },
  });

  // 24. LPS Gas Transmission Pipeline
  targets.push({
    target: "lps/gas_pipeline",
    run: async () => {
      const t0 = performance.now();
      try {
        const model = {
          id: "test_pipeline",
          title: "Cross-Country Gas Transmission Network",
          type: "TGNET",
          nodes: [
            { name: "SUPPLY_HUB", type: "SUPPLY" as const, elevation: 500, pressure: 75e5 },
            { name: "INTERMEDIATE_JCT", type: "JUNCTION" as const, elevation: 450 },
            { name: "CITY_GATE", type: "DELIVERY" as const, elevation: 120, flowRate: 85.0 },
          ],
          pipes: [
            {
              name: "MAIN_LINE_1",
              fromNode: "SUPPLY_HUB",
              toNode: "INTERMEDIATE_JCT",
              length: 65000,
              diameter: 0.9144,
              maop: 85e5,
            },
            {
              name: "MAIN_LINE_2",
              fromNode: "INTERMEDIATE_JCT",
              toNode: "CITY_GATE",
              length: 85000,
              diameter: 0.762,
              maop: 80e5,
            },
          ],
          compressors: [
            { name: "BOOSTER_STA_1", fromNode: "SUPPLY_HUB", toNode: "INTERMEDIATE_JCT", ratedPowerKw: 15000 },
          ],
        };
        const graph = buildLpsDiagram(model);
        return makeCellsCheckResult({
          target: "lps/gas_pipeline",
          builder: "buildLpsDiagram + renderLpsSchematicSvg + renderCellsSvg",
          source: "synthetic/lps-tgnet",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          extraSvgChecks: [{ label: "renderLpsSchematicSvg", svg: renderLpsSchematicSvg(model) }],
        });
      } catch (err) {
        return errorResult("lps/gas_pipeline", "buildLpsDiagram", "synthetic/lps-tgnet", t0, err);
      }
    },
  });

  // 25. EASY5 Dynamic System Schematic
  targets.push({
    target: "easy5/actuator",
    run: async () => {
      const t0 = performance.now();
      try {
        const model: Easy5ModelLike = {
          name: "ElectroHydraulicActuator",
          title: "EASY5 Electro-Hydraulic Servo Loop",
          components: [
            { id: "CMD", type: "AF", title: "StepCmd", ports: { OUT: { name: "OUT", kind: "output" } } },
            {
              id: "PID",
              type: "GC",
              title: "ServoGain",
              ports: { IN: { name: "IN", kind: "input" }, OUT: { name: "OUT", kind: "output" } },
            },
            {
              id: "VALVE",
              type: "VA",
              title: "ServoValve",
              ports: { IN: { name: "IN", kind: "input" }, OUT: { name: "OUT", kind: "output" } },
            },
          ],
          connections: [
            { fromComponent: "CMD", fromPort: "OUT", toComponent: "PID", toPort: "IN" },
            { fromComponent: "PID", fromPort: "OUT", toComponent: "VALVE", toPort: "IN" },
          ],
        };
        const graph = buildEasy5Diagram(model);
        const cells = (graph.cells ?? [...graph.nodes, ...graph.edges]) as unknown as RawGraphCell[];
        return makeCellsCheckResult({
          target: "easy5/actuator",
          builder: "buildEasy5Diagram + renderEasy5SchematicSvg + renderCellsSvg",
          source: "synthetic/easy5-actuator",
          t0,
          cells,
          extraSvgChecks: [
            {
              label: "renderEasy5SchematicSvg(light)",
              svg: renderEasy5SchematicSvg(model, { theme: "light" }),
              theme: "light",
            },
            {
              label: "renderEasy5SchematicSvg(dark)",
              svg: renderEasy5SchematicSvg(model, { theme: "dark" }),
              theme: "dark",
            },
          ],
        });
      } catch (err) {
        return errorResult("easy5/actuator", "buildEasy5Diagram", "synthetic/easy5-actuator", t0, err);
      }
    },
  });

  // 26. ECLIPSE Reservoir Cross-Section
  targets.push({
    target: "eclipse/reservoir",
    run: async () => {
      const t0 = performance.now();
      try {
        const deck = {
          title: "North Sea Sandstone Reservoir",
          grid: { nx: 20, ny: 20, nz: 4, topsDepth: 2500 },
          wells: [
            {
              name: "P1",
              i: 5,
              j: 5,
              type: "PROD" as const,
              fluid: "OIL" as const,
              perforations: [{ kTop: 2, kBottom: 3 }],
            },
            {
              name: "I1",
              i: 15,
              j: 15,
              type: "INJE" as const,
              fluid: "WATER" as const,
              perforations: [{ kTop: 3, kBottom: 4 }],
            },
          ],
          contacts: { gocDepth: 2530, owcDepth: 2580 },
        };
        const graph = buildEclipseDiagram(deck);
        return makeCellsCheckResult({
          target: "eclipse/reservoir",
          builder: "buildEclipseDiagram + renderEclipseSvg + renderCellsSvg",
          source: "synthetic/eclipse-reservoir",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          extraSvgChecks: [
            { label: "renderEclipseSvg(light)", svg: renderEclipseSvg(deck, { theme: "light" }), theme: "light" },
            { label: "renderEclipseSvg(dark)", svg: renderEclipseSvg(deck, { theme: "dark" }), theme: "dark" },
          ],
        });
      } catch (err) {
        return errorResult("eclipse/reservoir", "buildEclipseDiagram", "synthetic/eclipse-reservoir", t0, err);
      }
    },
  });

  // 27. RELAP5 Nuclear Thermal-Hydraulic Loop
  targets.push({
    target: "relap5/pwr_loop",
    run: async () => {
      const t0 = performance.now();
      try {
        const deck = {
          title: "Westinghouse 4-Loop PWR Plant",
          volumes: [
            { id: 101, name: "CoreActive", elevation: 10.0, tempK: 595.0, pressurePa: 15.5e6 },
            { id: 102, name: "HotLegPipe", elevation: 12.0, tempK: 592.0, pressurePa: 15.4e6 },
            { id: 103, name: "SgPrimary", elevation: 16.0, tempK: 560.0, pressurePa: 15.3e6 },
            { id: 104, name: "ColdLegPipe", elevation: 11.0, tempK: 545.0, pressurePa: 15.6e6 },
          ],
          junctions: [
            { id: 10101, fromVolume: 101, toVolume: 102, massFlow: 14000.0 },
            { id: 10201, fromVolume: 102, toVolume: 103, massFlow: 14000.0 },
            { id: 10301, fromVolume: 103, toVolume: 104, massFlow: 14000.0 },
          ],
        };
        const graph = buildRelap5Diagram(deck);
        return makeCellsCheckResult({
          target: "relap5/pwr_loop",
          builder: "buildRelap5Diagram + renderRelap5Svg + renderCellsSvg",
          source: "synthetic/relap5-pwr",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          extraSvgChecks: [
            { label: "renderRelap5Svg(light)", svg: renderRelap5Svg(deck, { theme: "light" }), theme: "light" },
            { label: "renderRelap5Svg(dark)", svg: renderRelap5Svg(deck, { theme: "dark" }), theme: "dark" },
          ],
        });
      } catch (err) {
        return errorResult("relap5/pwr_loop", "buildRelap5Diagram", "synthetic/relap5-pwr", t0, err);
      }
    },
  });

  // 28. ROCETS Liquid Rocket Engine P&ID
  targets.push({
    target: "rocets/rocket_pid",
    run: async () => {
      const t0 = performance.now();
      try {
        const model: RocetsEngineModelLike = {
          name: "RL10_Expander",
          title: "RL10-Style Expander Cycle Engine",
          components: [
            {
              id: "LOX_PUMP",
              type: "PUMP",
              title: "LOX Turbopump",
              ports: {
                IN: { name: "IN", direction: "in", fluid: "LOX" },
                OUT: { name: "OUT", direction: "out", fluid: "LOX" },
              },
            },
            {
              id: "LH2_PUMP",
              type: "PUMP",
              title: "LH2 Turbopump",
              ports: {
                IN: { name: "IN", direction: "in", fluid: "LH2" },
                OUT: { name: "OUT", direction: "out", fluid: "LH2" },
              },
            },
            {
              id: "MCC",
              type: "COMBUSTOR",
              title: "Main Chamber",
              ports: {
                OX: { name: "OX", direction: "in", fluid: "LOX" },
                FUEL: { name: "FUEL", direction: "in", fluid: "LH2" },
              },
            },
          ],
          connections: [
            { fromComponent: "LOX_PUMP", fromPort: "OUT", toComponent: "MCC", toPort: "OX", fluid: "LOX" },
            { fromComponent: "LH2_PUMP", fromPort: "OUT", toComponent: "MCC", toPort: "FUEL", fluid: "LH2" },
          ],
        };
        const graph = buildRocetsDiagram(model);
        const cells = (graph.cells ?? [...graph.nodes, ...graph.edges]) as unknown as RawGraphCell[];
        return makeCellsCheckResult({
          target: "rocets/rocket_pid",
          builder: "buildRocetsDiagram + renderRocetsPidSvg + renderCellsSvg",
          source: "synthetic/rocets-rl10",
          t0,
          cells,
          extraSvgChecks: [
            { label: "renderRocetsPidSvg(light)", svg: renderRocetsPidSvg(model, { theme: "light" }), theme: "light" },
            { label: "renderRocetsPidSvg(dark)", svg: renderRocetsPidSvg(model, { theme: "dark" }), theme: "dark" },
          ],
        });
      } catch (err) {
        return errorResult("rocets/rocket_pid", "buildRocetsDiagram", "synthetic/rocets-rl10", t0, err);
      }
    },
  });

  // 29. Kinematic Multibody Mechanism
  targets.push({
    target: "kinematic/four_bar",
    run: async () => {
      const t0 = performance.now();
      try {
        const mech = {
          title: "Four-Bar Multibody Mechanism",
          bodies: [
            { id: "ground", name: "Ground", isGround: true },
            { id: "crank", name: "Crank", mass: 2.5 },
            { id: "coupler", name: "Coupler", mass: 4.0 },
            { id: "rocker", name: "Rocker", mass: 3.2 },
          ],
          joints: [
            { id: "j1", name: "J1", type: "revolute" as const, fromBody: "ground", toBody: "crank" },
            { id: "j2", name: "J2", type: "revolute" as const, fromBody: "crank", toBody: "coupler" },
            { id: "j3", name: "J3", type: "spherical" as const, fromBody: "coupler", toBody: "rocker" },
            { id: "j4", name: "J4", type: "prismatic" as const, fromBody: "rocker", toBody: "ground" },
          ],
        };
        const graph = buildKinematicDiagram(mech);
        return makeCellsCheckResult({
          target: "kinematic/four_bar",
          builder: "buildKinematicDiagram + renderKinematicSvg + renderCellsSvg",
          source: "synthetic/kinematic-four-bar",
          t0,
          cells: graph.cells as unknown as RawGraphCell[],
          extraSvgChecks: [
            { label: "renderKinematicSvg(light)", svg: renderKinematicSvg(mech, { isDark: false }), theme: "light" },
            { label: "renderKinematicSvg(dark)", svg: renderKinematicSvg(mech, { isDark: true }), theme: "dark" },
          ],
        });
      } catch (err) {
        return errorResult("kinematic/four_bar", "buildKinematicDiagram", "synthetic/kinematic-four-bar", t0, err);
      }
    },
  });

  // 30. QIF 3.0 GD&T Metrology Graph
  targets.push({
    target: "qif/metrology",
    run: async () => {
      const t0 = performance.now();
      try {
        const qifDoc = {
          qpId: "qif-demo-001",
          datumDefinitions: [{ id: "d1", label: "A", featureId: "f1" }],
          features: [{ id: "f1", name: "Bore_1", featureType: "CYLINDER", nominalSize: 10.0 }],
          characteristics: [
            {
              id: "c1",
              name: "Cylindricity_1",
              gdtType: "CYLINDRICITY",
              nominalValue: 10.0,
              toleranceZone: 0.05,
              featureIds: ["f1"],
              datumReferences: [{ datumLabel: "A" }],
            },
          ],
          actuals: [{ id: "a1", characteristicId: "c1", measuredValue: 10.01, status: "PASS" as const }],
        };
        const qifGraph = buildQifDiagram(qifDoc as unknown as Parameters<typeof buildQifDiagram>[0]);
        const diagram: DiagramData = {
          nodes: qifGraph.nodes.map((n) => ({
            id: n.id,
            x: n.x,
            y: n.y,
            width: n.width,
            height: n.height,
            angle: 0,
            opacity: 1,
            zIndex: 1,
            markup: { tagName: "rect", selector: "body" },
            ports: {
              items: n.ports.map((p) => ({
                id: p.id,
                group: "auto",
                args: { x: p.x, y: p.y, angle: 0 },
                markup: { tagName: "circle" },
              })),
              groups: {},
            },
            attrs: { label: { text: n.name } },
          })),
          edges: qifGraph.edges.map((e) => ({
            id: e.id,
            source: { cell: e.source, port: e.sourcePort, anchor: "center", connectionPoint: { name: "boundary" } },
            target: { cell: e.target, port: e.targetPort, anchor: "center", connectionPoint: { name: "boundary" } },
            zIndex: 2,
            attrs: {
              line: {
                stroke: e.color ?? "#38bdf8",
                strokeWidth: 1.5,
                "vector-effect": "non-scaling-stroke",
                "pointer-events": "stroke",
              },
            },
          })),
          coordinateSystem: null,
          diagramBackground: null,
        };
        return makeDiagramDataCheckResult({
          target: "qif/metrology",
          builder: "buildQifDiagram + renderQifMbdHeatmapSvg + renderPolyglotDiagramToSvg",
          source: "synthetic/qif-gdt",
          t0,
          diagram,
          extraSvgChecks: [
            {
              label: "renderQifMbdHeatmapSvg",
              svg: renderQifMbdHeatmapSvg(qifDoc as unknown as Parameters<typeof renderQifMbdHeatmapSvg>[0]),
            },
          ],
        });
      } catch (err) {
        return errorResult("qif/metrology", "buildQifDiagram", "synthetic/qif-gdt", t0, err);
      }
    },
  });

  // 31. Core Polyglot SVG Renderer Features (compartments, 2.5D cascade, jumpover, bezier, rounded, auto-grid, color inversion)
  targets.push({
    target: "core/polyglot-svg-features",
    run: async () => {
      const t0 = performance.now();
      try {
        const diagram: DiagramData = {
          coordinateSystem: {
            x: 0,
            y: 0,
            width: 820,
            height: 480,
            boundsStyle: { visible: true, headerText: "Polyglot Schematic" },
            axesStyle: { visible: true, boundsOnly: true, origin: [0, 0] },
          },
          diagramBackground: null,
          nodes: [
            {
              id: "pump_array",
              shape: "rect",
              x: 60,
              y: 80,
              width: 190,
              height: 130,
              angle: 0,
              opacity: 1,
              zIndex: 1,
              markup: [{ tagName: "rect", selector: "body" }],
              attrs: {
                body: { fill: "#ffffff", stroke: "#0284c7", rx: 6, ry: 6 },
                label: { text: "PumpController" },
              },
              data: {
                ruleName: "PartDefinition",
                multiplicity: 3,
                sections: [{ header: "attributes", entries: ["pressure : Real", "flow : Real"] }],
              },
              ports: {
                groups: {},
                items: [{ id: "p_out", group: "out", args: { x: 190, y: 65, angle: 0 }, markup: { tagName: "rect" } }],
              },
            },
            {
              id: "valve_cyl",
              shape: "rect",
              x: 420,
              y: 90,
              width: 150,
              height: 90,
              angle: 0,
              opacity: 1,
              zIndex: 1,
              markup: [{ tagName: "rect", selector: "body" }],
              attrs: {
                body: { fill: "#f8fafc", stroke: "#10b981", fillPattern: "HorizontalCylinder" },
                label: { text: "ControlValve" },
              },
              ports: {
                groups: {},
                items: [{ id: "p_in", group: "in", args: { x: 0, y: 45, angle: 0 }, markup: { tagName: "rect" } }],
              },
            },
            {
              id: "top_src",
              shape: "rect",
              x: 290,
              y: 20,
              width: 60,
              height: 36,
              angle: 0,
              opacity: 1,
              zIndex: 1,
              markup: [{ tagName: "rect", selector: "body" }],
              ports: {
                groups: {},
                items: [{ id: "p", group: "out", args: { x: 30, y: 36, angle: 90 }, markup: { tagName: "rect" } }],
              },
            },
            {
              id: "bot_sink",
              shape: "rect",
              x: 290,
              y: 250,
              width: 60,
              height: 36,
              angle: 0,
              opacity: 1,
              zIndex: 1,
              markup: [{ tagName: "rect", selector: "body" }],
              ports: {
                groups: {},
                items: [{ id: "p", group: "in", args: { x: 30, y: 0, angle: 270 }, markup: { tagName: "rect" } }],
              },
            },
          ],
          edges: [
            {
              id: "e_main",
              source: { cell: "pump_array", port: "p_out", anchor: "center", connectionPoint: { name: "boundary" } },
              target: { cell: "valve_cyl", port: "p_in", anchor: "center", connectionPoint: { name: "boundary" } },
              connector: "jumpover",
              zIndex: 2,
              labels: [{ attrs: { text: { text: "massFlow" } } }],
              attrs: {
                line: {
                  stroke: "#38bdf8",
                  strokeWidth: 2,
                  targetMarker: { name: "classic" },
                  "vector-effect": "non-scaling-stroke",
                  "pointer-events": "stroke",
                },
              },
            },
            {
              id: "e_cross",
              source: { cell: "top_src", port: "p", anchor: "center", connectionPoint: { name: "boundary" } },
              target: { cell: "bot_sink", port: "p", anchor: "center", connectionPoint: { name: "boundary" } },
              connector: "jumpover",
              zIndex: 2,
              attrs: {
                line: {
                  stroke: "#f59e0b",
                  strokeWidth: 1.5,
                  "vector-effect": "non-scaling-stroke",
                  "pointer-events": "stroke",
                },
              },
            },
            {
              id: "e_smooth",
              source: { cell: "pump_array", port: "p_out", anchor: "center", connectionPoint: { name: "boundary" } },
              target: { cell: "bot_sink", port: "p", anchor: "center", connectionPoint: { name: "boundary" } },
              connector: "smooth",
              vertices: [
                { x: 280, y: 200 },
                { x: 285, y: 240 },
              ],
              zIndex: 2,
              attrs: {
                line: {
                  stroke: "#a855f7",
                  strokeWidth: 1.5,
                  "vector-effect": "non-scaling-stroke",
                  "pointer-events": "stroke",
                },
              },
            },
          ],
        };

        const svgLight = renderPolyglotDiagramToSvg(diagram, { theme: "light" });
        const svgDark = renderPolyglotDiagramToSvg(diagram, { theme: "dark" });
        const extraReasons: string[] = [];
        if (!svgDark.includes('opacity="0.4"')) extraReasons.push("missing 2.5D multiplicity shadow");
        if (!svgDark.includes(" C ")) extraReasons.push("missing smooth Bezier curve");
        if (!svgDark.includes("A 5 5")) extraReasons.push("missing jumpover bridge arc");
        if (!svgDark.includes("grad-cylinder-horizontal")) extraReasons.push("missing 3D cylinder gradient");

        const res = makeDiagramDataCheckResult({
          target: "core/polyglot-svg-features",
          builder: "renderPolyglotDiagramToSvg",
          source: "synthetic/polyglot-features",
          t0,
          diagram,
          svgLight,
          svgDark,
        });
        if (extraReasons.length > 0 && res.status === "PASS") {
          res.status = "FAIL";
          res.notes = extraReasons.join("; ");
        }
        return res;
      } catch (err) {
        return errorResult(
          "core/polyglot-svg-features",
          "renderPolyglotDiagramToSvg",
          "synthetic/polyglot-features",
          t0,
          err,
        );
      }
    },
  });

  // 32. Auto-Layout (dagre + layered) + Polyglot SVG
  targets.push({
    target: "core/auto-layout",
    run: async () => {
      const t0 = performance.now();
      try {
        const makeGraph = () => {
          const positions = new Map<string, { x: number; y: number }>([
            ["__diagram_background__", { x: -100, y: -100 }],
            ["n1", { x: 0, y: 0 }],
            ["n2", { x: 0, y: 0 }],
            ["n3", { x: 0, y: 0 }],
            ["n4", { x: 0, y: 0 }],
          ]);
          const sizes = new Map<string, { width: number; height: number }>([
            ["__diagram_background__", { width: 200, height: 200 }],
            ["n1", { width: 120, height: 60 }],
            ["n2", { width: 120, height: 60 }],
            ["n3", { width: 120, height: 60 }],
            ["n4", { width: 120, height: 60 }],
          ]);
          const makeNode = (id: string) => ({
            id,
            isNode: () => true,
            getParent: () => null,
            getPosition: () => ({ ...positions.get(id)! }),
            getSize: () => ({ ...sizes.get(id)! }),
            getAngle: () => 0,
            setPosition: (x: number, y: number) => {
              positions.set(id, { x, y });
            },
          });
          const edgeList = [
            { id: "e1", s: "n1", t: "n2", v: [] as { x: number; y: number }[] },
            { id: "e2", s: "n2", t: "n3", v: [] as { x: number; y: number }[] },
            { id: "e3", s: "n1", t: "n4", v: [] as { x: number; y: number }[] },
            { id: "e4", s: "n4", t: "n3", v: [] as { x: number; y: number }[] },
          ].map((e) => ({
            id: e.id,
            getSourceCellId: () => e.s,
            getTargetCellId: () => e.t,
            getSource: () => ({ cell: e.s }),
            getTarget: () => ({ cell: e.t }),
            getSourcePoint: () => undefined,
            getTargetPoint: () => undefined,
            setVertices: (verts: { x: number; y: number }[]) => {
              e.v = verts;
            },
            getVertices: () => e.v,
          }));
          const nodes = ["__diagram_background__", "n1", "n2", "n3", "n4"].map(makeNode);
          const graph: AutoLayoutGraphLike = {
            disposed: false,
            getNodes: () => nodes,
            getEdges: () => edgeList,
            getCellById: (id) => nodes.find((n) => n.id === id) ?? null,
            batchUpdate: (_name, fn) => fn(),
          };
          return { graph, positions, sizes, edgeList };
        };

        const dagreCtx = makeGraph();
        const dagreOk = autoLayoutCoreDiagram(dagreCtx.graph, { algorithm: "dagre", rankdir: "LR" });
        const layeredCtx = makeGraph();
        const layeredOk = autoLayoutCoreDiagram(layeredCtx.graph, { algorithm: "layered", rankdir: "LR" });

        // Verify __diagram_background__ was NOT moved
        const bgPos = dagreCtx.positions.get("__diagram_background__")!;
        const compIds = ["n1", "n2", "n3", "n4"];
        const diagram: DiagramData = {
          nodes: compIds.map((id) => {
            const p = layeredCtx.positions.get(id)!;
            const s = layeredCtx.sizes.get(id)!;
            return {
              id,
              shape: "rect",
              x: p.x,
              y: p.y,
              width: s.width,
              height: s.height,
              angle: 0,
              opacity: 1,
              zIndex: 1,
              markup: { tagName: "rect", selector: "body" },
              ports: { groups: {}, items: [] },
              attrs: { label: { text: id } },
            };
          }),
          edges: layeredCtx.edgeList.map((e) => ({
            id: e.id,
            source: { cell: e.getSourceCellId(), port: "", anchor: "center", connectionPoint: { name: "boundary" } },
            target: { cell: e.getTargetCellId(), port: "", anchor: "center", connectionPoint: { name: "boundary" } },
            vertices: e.getVertices(),
            zIndex: 2,
            attrs: {
              line: {
                stroke: "#38bdf8",
                strokeWidth: 1.5,
                "vector-effect": "non-scaling-stroke",
                "pointer-events": "stroke",
              },
            },
          })),
          coordinateSystem: null,
          diagramBackground: null,
        };

        const res = makeDiagramDataCheckResult({
          target: "core/auto-layout",
          builder: "autoLayoutDiagram(dagre+layered)",
          source: "synthetic/auto-layout-diamond",
          t0,
          diagram,
          extraNotes: `dagre=${dagreOk}, layered=${layeredOk}`,
        });
        if (!dagreOk || !layeredOk || bgPos.x !== -100 || bgPos.y !== -100) {
          res.status = "FAIL";
          res.notes = `dagreOk=${dagreOk}, layeredOk=${layeredOk}, bgPos=(${bgPos.x},${bgPos.y})`;
        }
        return res;
      } catch (err) {
        return errorResult("core/auto-layout", "autoLayoutDiagram", "synthetic/auto-layout-diamond", t0, err);
      }
    },
  });

  // 33. Node Flip Visuals + Port Mirroring
  targets.push({
    target: "core/node-flip-visuals",
    run: async () => {
      const t0 = performance.now();
      try {
        interface MockDomEl {
          tagName: string;
          children: MockDomEl[];
          classList: { contains: () => boolean };
          getAttribute: (k: string) => string | null;
          setAttribute: (k: string, v: string) => void;
          removeAttribute: (k: string) => void;
          querySelector: (sel: string) => MockDomEl | null;
          querySelectorAll: (sel: string) => MockDomEl[];
        }
        const mkEl = (tagName: string, attrsInit: Record<string, string> = {}): MockDomEl => {
          const attrs = new Map<string, string>(Object.entries(attrsInit));
          const children: MockDomEl[] = [];
          const self: MockDomEl = {
            tagName,
            children,
            classList: { contains: () => false },
            getAttribute: (k: string) => attrs.get(k) ?? null,
            setAttribute: (k: string, v: string) => {
              attrs.set(k, v);
            },
            removeAttribute: (k: string) => {
              attrs.delete(k);
            },
            querySelector: (sel: string): MockDomEl | null => {
              if (sel === "svg") return tagName === "svg" ? self : (children.find((c) => c.tagName === "svg") ?? null);
              const m = /^\[data-port="([^"]+)"\]$/.exec(sel);
              if (m) {
                for (const c of children) {
                  if (c.getAttribute("data-port") === m[1]) return c;
                  const nested = c.querySelector(sel);
                  if (nested) return nested;
                }
              }
              return null;
            },
            querySelectorAll: (sel: string): MockDomEl[] => {
              const out: MockDomEl[] = [];
              const walk = (el: MockDomEl) => {
                if (el.tagName === sel) out.push(el);
                for (const c of el.children) walk(c);
              };
              walk(self);
              return out;
            },
          };
          return self;
        };

        const bgRect = mkEl("rect");
        const textEl = mkEl("text", { x: "40", y: "30" });
        const bodyG = mkEl("g");
        bodyG.children.push(textEl);
        const svgInner = mkEl("svg");
        svgInner.children.push(bgRect, bodyG);
        const portEl = mkEl("g", { "data-port": "p_in" });
        const container = mkEl("div");
        container.children.push(svgInner, portEl);

        const nodeData: Record<string, unknown> = {};
        const mockNode = {
          id: "flip_resistor",
          container,
          getSize: () => ({ width: 80, height: 60 }),
          getData: () => nodeData,
          setData: (d: Record<string, unknown>) => Object.assign(nodeData, d),
          getPorts: () => [{ id: "p_in", group: "left", args: { x: 0, y: 30, angle: 180 } }],
        };

        applyNodeFlipVisuals(mockNode as unknown as Parameters<typeof applyNodeFlipVisuals>[0], null, true, false);

        const bodyTf = bodyG.getAttribute("transform") ?? "";
        const textTf = textEl.getAttribute("transform") ?? "";
        const portTf = portEl.getAttribute("transform") ?? "";
        const flipValid =
          bodyTf === "translate(80, 0) scale(-1, 1)" &&
          textTf.includes("scale(-1 1)") &&
          portTf === "translate(80, 30) rotate(0)";

        const diagram: DiagramData = {
          nodes: [
            {
              id: "flip_resistor",
              shape: "rect",
              x: 100,
              y: 100,
              width: 80,
              height: 60,
              angle: 0,
              opacity: 1,
              zIndex: 1,
              markup: { tagName: "rect", selector: "body" },
              ports: {
                groups: {},
                items: [{ id: "p_in", group: "right", args: { x: 80, y: 30, angle: 0 }, markup: { tagName: "rect" } }],
              },
              attrs: { label: { text: "R1 (flipped)" } },
            },
          ],
          edges: [],
          coordinateSystem: null,
          diagramBackground: null,
        };

        const res = makeDiagramDataCheckResult({
          target: "core/node-flip-visuals",
          builder: "applyNodeFlipVisuals + renderPolyglotDiagramToSvg",
          source: "synthetic/flip-visuals",
          t0,
          diagram,
          requireConnectedEdges: false,
          extraNotes: `bodyTf="${bodyTf}", portTf="${portTf}"`,
        });
        if (!flipValid) {
          res.status = "FAIL";
          res.notes = `unexpected flip transforms: body="${bodyTf}", text="${textTf}", port="${portTf}"`;
        }
        return res;
      } catch (err) {
        return errorResult("core/node-flip-visuals", "applyNodeFlipVisuals", "synthetic/flip-visuals", t0, err);
      }
    },
  });

  // 34. Polyglot SymbolIndex & DSL Diagram Builders + Visual Diff
  targets.push({
    target: "core/polyglot-builder-and-diff",
    run: async () => {
      const t0 = performance.now();
      try {
        const symbols = new Map<string, unknown>([
          [
            "s1",
            {
              id: "s1",
              name: "PowerTrain",
              qualifiedName: "PowerTrain",
              ruleName: "PartDefinition",
              parentId: null,
              startOffset: 0,
              endOffset: 10,
              fileUri: "file:///demo.sysml",
              kind: "PartDefinition",
              data: { x: 60, y: 80, width: 160, height: 80 },
            },
          ],
          [
            "s2",
            {
              id: "s2",
              name: "Inverter",
              qualifiedName: "Inverter",
              ruleName: "PartUsage",
              parentId: null,
              startOffset: 12,
              endOffset: 24,
              fileUri: "file:///demo.sysml",
              kind: "PartUsage",
              typeName: "PowerTrain",
              data: { x: 300, y: 80, width: 160, height: 80 },
            },
          ],
        ]);
        const index = {
          symbols,
          byName: new Map([
            ["PowerTrain", ["s1"]],
            ["Inverter", ["s2"]],
          ]),
          childrenOf: new Map([[null, ["s1", "s2"]]]),
        };
        const gfxConfig = {
          PartDefinition: {
            role: "node" as const,
            node: {
              size: { width: 160, height: 80 },
              attrs: { body: { fill: "#1e293b", stroke: "#38bdf8" } },
            },
          },
          PartUsage: {
            role: "node" as const,
            node: {
              size: { width: 160, height: 80 },
              attrs: { body: { fill: "#1e293b", stroke: "#10b981" } },
            },
          },
        };
        const polyDiag = buildPolyglotDiagram(
          index as unknown as Parameters<typeof buildPolyglotDiagram>[0],
          gfxConfig as unknown as Parameters<typeof buildPolyglotDiagram>[1],
        );
        const dslDiag = buildDiagramFromDSL(
          {
            nodes: [
              { id: "n1", typeId: 0, name: "Pump", x: 60, y: 80, width: 140, height: 60 },
              { id: "n2", typeId: 1, name: "Valve", x: 300, y: 80, width: 140, height: 60 },
            ],
            edges: [{ id: "e1", typeId: 2, source: "n1", target: "n2" }],
          } as unknown as Parameters<typeof buildDiagramFromDSL>[0],
          {
            entities: {
              PumpBlock: { label: "Pump", shape: "rect" },
              ValveBlock: { label: "Valve", shape: "rect" },
            },
            connections: {
              PipeEdge: { source: "PumpBlock", target: "ValveBlock" },
            },
          } as unknown as Parameters<typeof buildDiagramFromDSL>[1],
          ["PumpBlock", "ValveBlock", "PipeEdge"],
        );
        const diffGraph = buildVisualDiffGraph(polyDiag as unknown as DiagramData, {
          ...(polyDiag as unknown as DiagramData),
          nodes: (polyDiag.nodes as unknown as DiagramNode[]).map((n, idx) =>
            idx === 1 ? { ...n, x: (n.x ?? 300) + 40 } : n,
          ),
        });
        const diffSvg = renderVisualDiffToSvg(diffGraph);
        const thumbSvg = renderUniversalCodeThumbnailSvg("model Demo\n  Real x;\nequation\n  der(x) = -x;\nend Demo;", {
          dialect: "modelica",
          title: "Demo.mo",
        });

        return makeDiagramDataCheckResult({
          target: "core/polyglot-builder-and-diff",
          builder: "buildPolyglotDiagram + buildDiagramFromDSL + renderVisualDiffToSvg",
          source: "synthetic/polyglot-symbol-index",
          t0,
          diagram: polyDiag as unknown as DiagramData,
          extraSvgChecks: [
            {
              label: "dslDiag(dark)",
              svg: renderPolyglotDiagramToSvg(dslDiag as unknown as DiagramData, { theme: "dark" }),
              theme: "dark",
            },
            { label: "renderVisualDiffToSvg", svg: diffSvg },
            { label: "renderUniversalCodeThumbnailSvg", svg: thumbSvg, theme: "dark" },
          ],
          extraNotes: `dslNodes=${dslDiag.nodes.length}`,
        });
      } catch (err) {
        return errorResult(
          "core/polyglot-builder-and-diff",
          "buildPolyglotDiagram",
          "synthetic/polyglot-symbol-index",
          t0,
          err,
        );
      }
    },
  });

  // ── Group 4: Language Diagram Backends (languages/*/src/diagram-backend.ts) ─

  const emptyHost = (docs: Map<string, string>): DiagramBackendHost =>
    ({
      getDocumentText: (uri: string) => docs.get(uri),
      documents: {
        get: (uri: string) => {
          const text = docs.get(uri);
          return text !== undefined ? { getText: () => text } : undefined;
        },
      },
    }) as unknown as DiagramBackendHost;

  // 35. OpenDRIVE Diagram Backend (cached straight_500m.xodr)
  targets.push({
    target: "backend/opendrive",
    run: async () => {
      const t0 = performance.now();
      const xodr = readCachedText("opendrive/straight_500m.xodr");
      if (!xodr)
        return skipResult(
          "backend/opendrive",
          "createOpenDriveDiagramBackend",
          ".cache/golden-io/opendrive/straight_500m.xodr",
          t0,
          "cached file missing",
        );
      try {
        const uri = "file:///straight_500m.xodr";
        const backend = createOpenDriveDiagramBackend(emptyHost(new Map([[uri, xodr]])));
        const data = await backend.getData({ uri });
        if (!data) {
          return {
            domain: "2d",
            target: "backend/opendrive",
            builder: "createOpenDriveDiagramBackend.getData",
            source: ".cache/golden-io/opendrive/straight_500m.xodr",
            status: "FAIL",
            keyMetric: "data=null",
            notes: "getData returned null",
            durationMs: Math.round(performance.now() - t0),
          };
        }
        return makeDiagramDataCheckResult({
          target: "backend/opendrive",
          builder: "createOpenDriveDiagramBackend.getData + renderPolyglotDiagramToSvg",
          source: ".cache/golden-io/opendrive/straight_500m.xodr",
          t0,
          diagram: data,
        });
      } catch (err) {
        return errorResult(
          "backend/opendrive",
          "createOpenDriveDiagramBackend",
          ".cache/golden-io/opendrive/straight_500m.xodr",
          t0,
          err,
        );
      }
    },
  });

  // 36. PSS/E Diagram Backend (cached ieee14.raw)
  targets.push({
    target: "backend/psse",
    run: async () => {
      const t0 = performance.now();
      const raw = readCachedText("psse/ieee14.raw");
      if (!raw)
        return skipResult(
          "backend/psse",
          "createPsseDiagramBackend",
          ".cache/golden-io/psse/ieee14.raw",
          t0,
          "cached file missing",
        );
      try {
        const uri = "file:///ieee14.raw";
        const backend = createPsseDiagramBackend(emptyHost(new Map([[uri, raw]])));
        const data = await backend.getData({ uri, documentText: raw });
        if (!data) {
          return {
            domain: "2d",
            target: "backend/psse",
            builder: "createPsseDiagramBackend.getData",
            source: ".cache/golden-io/psse/ieee14.raw",
            status: "FAIL",
            keyMetric: "data=null",
            notes: "getData returned null",
            durationMs: Math.round(performance.now() - t0),
          };
        }
        return makeDiagramDataCheckResult({
          target: "backend/psse",
          builder: "createPsseDiagramBackend.getData + renderPolyglotDiagramToSvg",
          source: ".cache/golden-io/psse/ieee14.raw",
          t0,
          diagram: data,
        });
      } catch (err) {
        return errorResult("backend/psse", "createPsseDiagramBackend", ".cache/golden-io/psse/ieee14.raw", t0, err);
      }
    },
  });

  // 37. SPICE Diagram Backend (cached lowpass.cir)
  targets.push({
    target: "backend/spice",
    run: async () => {
      const t0 = performance.now();
      const cir = readCachedText("spice/lowpass.cir");
      if (!cir)
        return skipResult(
          "backend/spice",
          "createSpiceDiagramBackend",
          ".cache/golden-io/spice/lowpass.cir",
          t0,
          "cached file missing",
        );
      try {
        const uri = "file:///lowpass.cir";
        const backend = createSpiceDiagramBackend(emptyHost(new Map([[uri, cir]])));
        const data = await backend.getData({ uri });
        if (!data) {
          return {
            domain: "2d",
            target: "backend/spice",
            builder: "createSpiceDiagramBackend.getData",
            source: ".cache/golden-io/spice/lowpass.cir",
            status: "FAIL",
            keyMetric: "data=null",
            notes: "getData returned null",
            durationMs: Math.round(performance.now() - t0),
          };
        }
        return makeDiagramDataCheckResult({
          target: "backend/spice",
          builder: "createSpiceDiagramBackend.getData + renderPolyglotDiagramToSvg",
          source: ".cache/golden-io/spice/lowpass.cir",
          t0,
          diagram: data,
          allowPointNodes: true,
        });
      } catch (err) {
        return errorResult("backend/spice", "createSpiceDiagramBackend", ".cache/golden-io/spice/lowpass.cir", t0, err);
      }
    },
  });

  // 38. SSP Diagram Backend (.ssd XML)
  targets.push({
    target: "backend/ssp",
    run: async () => {
      const t0 = performance.now();
      try {
        const ssdXml = `<?xml version="1.0" encoding="UTF-8"?>
<ssd:SystemStructureDescription xmlns:ssd="http://ssp-standard.org/SSP1/SystemStructureDescription" version="1.0" name="CoupledPendulum">
  <ssd:System name="RootSystem">
    <ssd:Elements>
      <ssd:Component name="Controller" type="application/x-fmu-sharedlibrary" source="resources/Controller.fmu">
        <ssd:Connectors>
          <ssd:Connector name="y" kind="input"><ssc:Real xmlns:ssc="http://ssp-standard.org/SSP1/SystemStructureCommon"/></ssd:Connector>
          <ssd:Connector name="u" kind="output"><ssc:Real xmlns:ssc="http://ssp-standard.org/SSP1/SystemStructureCommon"/></ssd:Connector>
        </ssd:Connectors>
        <ssd:ElementGeometry x1="100" y1="100" x2="280" y2="200"/>
      </ssd:Component>
      <ssd:Component name="Plant" type="application/x-fmu-sharedlibrary" source="resources/Plant.fmu">
        <ssd:Connectors>
          <ssd:Connector name="u" kind="input"><ssc:Real xmlns:ssc="http://ssp-standard.org/SSP1/SystemStructureCommon"/></ssd:Connector>
          <ssd:Connector name="y" kind="output"><ssc:Real xmlns:ssc="http://ssp-standard.org/SSP1/SystemStructureCommon"/></ssd:Connector>
        </ssd:Connectors>
        <ssd:ElementGeometry x1="400" y1="100" x2="580" y2="200"/>
      </ssd:Component>
    </ssd:Elements>
    <ssd:Connections>
      <ssd:Connection startElement="Controller" startConnector="u" endElement="Plant" endConnector="u"/>
      <ssd:Connection startElement="Plant" startConnector="y" endElement="Controller" endConnector="y"/>
    </ssd:Connections>
  </ssd:System>
</ssd:SystemStructureDescription>`;
        const uri = "file:///SystemStructure.ssd";
        const backend = createSspDiagramBackend(emptyHost(new Map([[uri, ssdXml]])));
        const data = await backend.getData({ uri });
        if (!data) {
          return {
            domain: "2d",
            target: "backend/ssp",
            builder: "createSspDiagramBackend.getData",
            source: "synthetic/ssp-ssd",
            status: "FAIL",
            keyMetric: "data=null",
            notes: "getData returned null",
            durationMs: Math.round(performance.now() - t0),
          };
        }
        return makeDiagramDataCheckResult({
          target: "backend/ssp",
          builder: "createSspDiagramBackend.getData + renderPolyglotDiagramToSvg",
          source: "synthetic/ssp-ssd",
          t0,
          diagram: data,
        });
      } catch (err) {
        return errorResult("backend/ssp", "createSspDiagramBackend", "synthetic/ssp-ssd", t0, err);
      }
    },
  });

  // 39. Simulink Diagram Backend (Simulink XML)
  targets.push({
    target: "backend/simulink",
    run: async () => {
      const t0 = performance.now();
      try {
        const slxXml = `<?xml version="1.0" encoding="utf-8"?>
<ModelInformation Version="1.0">
  <Model Name="SimpleGain">
    <System>
      <Block BlockType="Inport" Name="In1" SID="1"><P Name="Position">[40, 100, 80, 130]</P></Block>
      <Block BlockType="Gain" Name="Gain1" SID="2"><P Name="Gain">3.0</P><P Name="Position">[180, 95, 240, 135]</P></Block>
      <Block BlockType="Outport" Name="Out1" SID="3"><P Name="Position">[340, 100, 380, 130]</P></Block>
      <Line><P Name="Src">1#out:1</P><P Name="Dst">2#in:1</P></Line>
      <Line><P Name="Src">2#out:1</P><P Name="Dst">3#in:1</P></Line>
    </System>
  </Model>
</ModelInformation>`;
        const uri = "file:///SimpleGain.slx.xml";
        const backend = createSimulinkDiagramBackend(emptyHost(new Map([[uri, slxXml]])));
        const data = await backend.getData({ uri });
        if (!data) {
          return {
            domain: "2d",
            target: "backend/simulink",
            builder: "createSimulinkDiagramBackend.getData",
            source: "synthetic/simulink-xml",
            status: "FAIL",
            keyMetric: "data=null",
            notes: "getData returned null",
            durationMs: Math.round(performance.now() - t0),
          };
        }
        return makeDiagramDataCheckResult({
          target: "backend/simulink",
          builder: "createSimulinkDiagramBackend.getData + renderPolyglotDiagramToSvg",
          source: "synthetic/simulink-xml",
          t0,
          diagram: data,
        });
      } catch (err) {
        return errorResult("backend/simulink", "createSimulinkDiagramBackend", "synthetic/simulink-xml", t0, err);
      }
    },
  });

  // 40. PSCAD Diagram Backend (.pscx XML)
  targets.push({
    target: "backend/pscad",
    run: async () => {
      const t0 = performance.now();
      try {
        const pscxXml = `<?xml version="1.0" encoding="utf-8"?>
<project name="SimpleGrid" version="4.6">
  <definitions>
    <definition classid="UserCmpDef" name="Main" group="Main">
      <schematic>
        <User classid="UserCmp" name="master:source_3" id="101" x="180" y="180"><paramlist><param name="Name" value="Src1"/></paramlist></User>
        <User classid="UserCmp" name="master:resistor" id="102" x="360" y="180"><paramlist><param name="Name" value="R1"/><param name="R" value="10.0"/></paramlist></User>
        <Wire classid="Wire" id="201"><vertex x="216" y="180"/><vertex x="324" y="180"/></Wire>
      </schematic>
    </definition>
  </definitions>
</project>`;
        const uri = "file:///SimpleGrid.pscx";
        const backend = createPscadDiagramBackend(emptyHost(new Map([[uri, pscxXml]])));
        const data = await backend.getData({ uri });
        if (!data) {
          return {
            domain: "2d",
            target: "backend/pscad",
            builder: "createPscadDiagramBackend.getData",
            source: "synthetic/pscad-pscx",
            status: "FAIL",
            keyMetric: "data=null",
            notes: "getData returned null",
            durationMs: Math.round(performance.now() - t0),
          };
        }
        return makeDiagramDataCheckResult({
          target: "backend/pscad",
          builder: "createPscadDiagramBackend.getData + renderPolyglotDiagramToSvg",
          source: "synthetic/pscad-pscx",
          t0,
          diagram: data,
        });
      } catch (err) {
        return errorResult("backend/pscad", "createPscadDiagramBackend", "synthetic/pscad-pscx", t0, err);
      }
    },
  });

  // 41. SysML2 Diagram Backend
  targets.push({
    target: "backend/sysml2",
    run: async () => {
      const t0 = performance.now();
      try {
        const sysmlText = `package VehicleArch {\n  part def Wheel;\n  part def Axle {\n    part leftWheel : Wheel;\n  }\n}`;
        const uri = "file:///VehicleArch.sysml";
        const backend = new SysML2DiagramBackend({
          getDocumentText: () => sysmlText,
          getLayout: () => ({}),
          setLayout: () => {},
          createEmptyLayout: () => ({}),
          updateElementPositions: (l) => l,
          updateConnectionVertices: (l) => l,
          removeElements: (l) => l,
          getSysML2Parser: () => null,
          computeConnectionInsert: () => [],
          computeConnectionDelete: () => [],
          computeElementInsert: () => [],
          computeElementDelete: () => [],
          generateUniqueName: (_t, base) => base,
          computeNameEdit: () => [],
          computeDescriptionEdit: () => [],
          computeParameterEdit: () => [],
          buildDiagramData: () => {
            const index = {
              symbols: new Map([
                [
                  "1",
                  {
                    id: "1",
                    name: "Wheel",
                    qualifiedName: "VehicleArch::Wheel",
                    ruleName: "PartDefinition",
                    parentId: null,
                    startOffset: 24,
                    endOffset: 39,
                    fileUri: uri,
                    data: { x: 80, y: 100, width: 150, height: 70 },
                  },
                ],
                [
                  "2",
                  {
                    id: "2",
                    name: "Axle",
                    qualifiedName: "VehicleArch::Axle",
                    ruleName: "PartDefinition",
                    parentId: null,
                    startOffset: 42,
                    endOffset: 90,
                    fileUri: uri,
                    data: { x: 320, y: 100, width: 150, height: 70 },
                  },
                ],
              ]),
              byName: new Map([
                ["Wheel", ["1"]],
                ["Axle", ["2"]],
              ]),
              childrenOf: new Map([[null, ["1", "2"]]]),
            };
            return buildPolyglotDiagram(
              index as unknown as Parameters<typeof buildPolyglotDiagram>[0],
              {
                PartDefinition: {
                  role: "node" as const,
                  node: {
                    size: { width: 150, height: 70 },
                    attrs: { body: { fill: "#1e293b", stroke: "#569cd6" } },
                  },
                },
              } as unknown as Parameters<typeof buildPolyglotDiagram>[1],
              uri,
            ) as unknown as DiagramData;
          },
        });
        const data = await backend.getData({ uri });
        if (!data) {
          return {
            domain: "2d",
            target: "backend/sysml2",
            builder: "SysML2DiagramBackend.getData",
            source: "synthetic/sysml2-arch",
            status: "FAIL",
            keyMetric: "data=null",
            notes: "getData returned null",
            durationMs: Math.round(performance.now() - t0),
          };
        }
        return makeDiagramDataCheckResult({
          target: "backend/sysml2",
          builder: "SysML2DiagramBackend.getData + renderPolyglotDiagramToSvg",
          source: "synthetic/sysml2-arch",
          t0,
          diagram: data,
        });
      } catch (err) {
        return errorResult("backend/sysml2", "SysML2DiagramBackend", "synthetic/sysml2-arch", t0, err);
      }
    },
  });

  return targets;
}

export async function run2DRenderingSuite(options?: { filter?: Set<string> }): Promise<RenderCheckResult[]> {
  const allTargets = create2DTargets();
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

  const results = await run2DRenderingSuite(filter !== undefined ? { filter } : {});
  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.filter((r) => r.status === "FAIL").length;
  const errored = results.filter((r) => r.status === "ERROR").length;
  const skipped = results.filter((r) => r.status === "SKIP").length;

  console.log(
    `\n2D Rendering Verification Suite: ${results.length} targets (${passed} PASS, ${failed} FAIL, ${errored} ERROR, ${skipped} SKIP)\n`,
  );
  for (const r of results) {
    console.log(`[${r.status.padEnd(5)}] ${r.target.padEnd(32)} | ${r.keyMetric.padEnd(42)} | ${r.notes}`);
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
