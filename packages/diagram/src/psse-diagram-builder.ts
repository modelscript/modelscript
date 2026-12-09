// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PSS/E Single-Line Diagram (SLD) Builder.
 *
 * Translates PSS/E base cases into AntV X6 diagram graphs and standalone SVGs
 * with voltage-level color coding, Sugiyama barycenter crossing minimization,
 * IEEE/IEC electrical equipment symbols (Synchronous Generators, Wind/Solar IBRs,
 * Synchronous Condensers, Shunt Capacitor/Reactor Banks, 2W/3W Transformers, HVDC),
 * and AC power-flow telemetry overlays.
 */

import type { ComponentPropertyData, CoordinateSystem, X6Markup } from "./protocol.js";
import {
  buildVoltageContourField,
  extractIsoContours,
  renderVoltageContourSvg,
  type VoltageContourBusPoint,
} from "./psse-contour.js";
import { renderGeoBasemapSvg, resolveDefaultGeoBackdrop, type PsseGeoBackdrop } from "./psse-geo-basemaps.js";
import { escapeXml } from "./utils/xml.js";

export type { PsseGeoBackdrop };

export interface PsseBusLike {
  i: number;
  name: string;
  baseKv: number;
  ide: number;
  vm?: number | undefined;
  va?: number | undefined;
  nvhi?: number | undefined;
  nvlo?: number | undefined;
  evhi?: number | undefined;
  evlo?: number | undefined;
  area?: number | undefined;
  zone?: number | undefined;
  position?: { x: number; y: number } | undefined;
  orientation?: 0 | 90 | undefined;
}

export interface PsseBranchLike {
  i: number;
  j: number;
  ckt: string;
  r: number;
  x: number;
  b: number;
  rateA?: number | undefined;
  st: number;
  vertices?: { x: number; y: number }[] | undefined;
}

export interface PsseTransformerLike {
  i: number;
  j: number;
  k?: number | undefined;
  ckt: string;
  windv1?: number | undefined;
  windv2?: number | undefined;
  ang1?: number | undefined;
  r12?: number | undefined;
  x12?: number | undefined;
  sbase12?: number | undefined;
  stat: number;
  vertices?: { x: number; y: number }[] | undefined;
  tertiaryVertices?: { x: number; y: number }[] | undefined;
}

export interface PsseGeneratorLike {
  i: number;
  id: string;
  pg: number;
  qg: number;
  qt?: number | undefined;
  qb?: number | undefined;
  vs?: number | undefined;
  mbase?: number | undefined;
  pt?: number | undefined;
  pb?: number | undefined;
  stat: number;
  position?: { x: number; y: number } | undefined;
}

export interface PsseLoadLike {
  i: number;
  id: string;
  pl: number;
  ql: number;
  ip?: number | undefined;
  iq?: number | undefined;
  yp?: number | undefined;
  yq?: number | undefined;
  status: number;
  position?: { x: number; y: number } | undefined;
}

export interface PsseFixedShuntLike {
  i: number;
  id: string;
  status: number;
  gl: number;
  bl: number;
  position?: { x: number; y: number } | undefined;
}

export interface PsseSwitchedShuntLike {
  i: number;
  modsw?: number | undefined;
  stat: number;
  vswhi?: number | undefined;
  vswlo?: number | undefined;
  binit: number;
  position?: { x: number; y: number } | undefined;
}

export interface PsseTwoTerminalDcLike {
  i?: number | undefined;
  name?: string | undefined;
  mdc: number;
  rcomp?: number | undefined;
  setvl?: number | undefined;
  vschd?: number | undefined;
  ipr?: number | undefined;
  ipi?: number | undefined;
  recPosition?: { x: number; y: number } | undefined;
  invPosition?: { x: number; y: number } | undefined;
  vertices?: { x: number; y: number }[] | undefined;
}

export interface PsseVscDcLike {
  name: string;
  mdc: number;
  ibus1?: number | undefined;
  ibus2?: number | undefined;
  recPosition?: { x: number; y: number } | undefined;
  invPosition?: { x: number; y: number } | undefined;
  vertices?: { x: number; y: number }[] | undefined;
}

/**
 * Supports both PssePowerFlowOverlay (`pGen`, `qGen`, `pLoad`, `qLoad`)
 * and `BusPowerFlowResult` from `@modelscript/psse` (`pgMw`, `qgMvar`, `plMw`, `qlMvar`).
 */
export interface PsseBusPowerFlowOverlay {
  busNumber: number;
  vm: number;
  va: number;
  pGen?: number | undefined;
  qGen?: number | undefined;
  pLoad?: number | undefined;
  qLoad?: number | undefined;
  pgMw?: number | undefined;
  qgMvar?: number | undefined;
  plMw?: number | undefined;
  qlMvar?: number | undefined;
}

/**
 * Supports both PssePowerFlowOverlay (`pFrom`, `qFrom`, `pTo`, `qTo`, `pLoss`, `qLoss`, `loadingPct`)
 * and `BranchPowerFlowResult` from `@modelscript/psse` (`pFromMw`, `qFromMvar`, `pToMw`, `qToMvar`, `lossMw`, `lossMvar`, `loadingPercent`).
 */
export interface PsseBranchPowerFlowOverlay {
  fromBus: number;
  toBus: number;
  ckt: string;
  pFrom?: number | undefined;
  qFrom?: number | undefined;
  pTo?: number | undefined;
  qTo?: number | undefined;
  pLoss?: number | undefined;
  qLoss?: number | undefined;
  loadingPct?: number | undefined;
  pFromMw?: number | undefined;
  qFromMvar?: number | undefined;
  pToMw?: number | undefined;
  qToMvar?: number | undefined;
  lossMw?: number | undefined;
  lossMvar?: number | undefined;
  mvaFlow?: number | undefined;
  loadingPercent?: number | undefined;
}

export interface PssePowerFlowOverlay {
  converged: boolean;
  iterations?: number | undefined;
  maxMismatch?: number | undefined;
  totalGenMw?: number | undefined;
  totalLoadMw?: number | undefined;
  totalLossMw?: number | undefined;
  buses: PsseBusPowerFlowOverlay[];
  branches: PsseBranchPowerFlowOverlay[];
}

export type PsseSldOverlayMode = "powerflow" | "impedance" | "voltage" | "shortcircuit";

export interface PsseCaseLike {
  title1?: string | undefined;
  sbase?: number | undefined;
  buses: Map<number, PsseBusLike> | PsseBusLike[];
  branches: PsseBranchLike[];
  transformers?: PsseTransformerLike[] | undefined;
  generators?: PsseGeneratorLike[] | undefined;
  loads?: PsseLoadLike[] | undefined;
  fixedShunts?: PsseFixedShuntLike[] | undefined;
  switchedShunts?: PsseSwitchedShuntLike[] | undefined;
  twoTerminalDc?: PsseTwoTerminalDcLike[] | undefined;
  vscDc?: PsseVscDcLike[] | undefined;
  substations?:
    | Array<{ lati?: number | undefined; long?: number | undefined; nodes?: Array<{ ibus: number }> | undefined }>
    | undefined;
  powerflow?: PssePowerFlowOverlay | undefined;
}

export interface PsseDiagramCell {
  id: string;
  shape: string;
  x?: number | undefined;
  y?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  label?: string | undefined;
  labels?: Array<Record<string, unknown>> | undefined;
  source?: { cell: string; port?: string } | { x: number; y: number } | undefined;
  target?: { cell: string; port?: string } | { x: number; y: number } | undefined;
  vertices?: { x: number; y: number }[] | undefined;
  router?: { name: string; args?: Record<string, unknown> } | undefined;
  attrs?: Record<string, Record<string, unknown>> | undefined;
  properties?: ComponentPropertyData | undefined;
  data?: Record<string, unknown> | undefined;
}

export interface PsseDiagramGraph {
  title: string;
  cells: PsseDiagramCell[];
}

export type PsseGenKind = "sync" | "wind" | "solar" | "condenser";

/**
 * Maps a nominal voltage to a standard transmission color.
 */
export function getVoltageColor(baseKv: number): string {
  if (baseKv >= 345) return "#E53935"; // 345/400/500 kV EHV Red
  if (baseKv >= 230) return "#FB8C00"; // 225/230 kV HV Orange
  if (baseKv >= 115) return "#1E88E5"; // 138/115 kV Blue
  if (baseKv >= 60) return "#43A047"; // 69 kV Green
  return "#38BDF8"; // Distribution / Sub-transmission Cyan
}

function formatKv(baseKv: number): string {
  if (!baseKv || baseKv <= 0) return "138 kV";
  if (baseKv < 1.0) return `${(baseKv * 1000).toFixed(0)} V`;
  return Number.isInteger(baseKv) ? `${baseKv} kV` : `${baseKv.toFixed(1)} kV`;
}

/**
 * Generates an IEEE/IEC AC-DC converter valve bridge SVG icon for HVDC Rectifier (`REC`)
 * and Inverter (`INV`) converter station blocks.
 */
function buildHvdcConverterIconSvg(role: "REC" | "INV", dcType: "LCC" | "VSC", stroke: string, bg = "#0f172a"): string {
  const isRec = role === "REC";
  // Diagonal split box: AC (~) on one triangle, DC (=) on the other, plus valve diode + gate
  const acX = isRec ? 7 : 21;
  const acY = isRec ? 9 : 21;
  const dcX = isRec ? 20 : 6;
  const dcY = isRec ? 20 : 8;
  const valveSvg =
    dcType === "VSC"
      ? `<polygon points="11,11 17,14 11,17" fill="${stroke}" opacity="0.9"/><line x1="17" y1="11" x2="17" y2="17" stroke="${stroke}" stroke-width="1.4"/><line x1="19.5" y1="11" x2="19.5" y2="17" stroke="${stroke}" stroke-width="1.2"/>`
      : `<polygon points="11,11 17,14 11,17" fill="${stroke}" opacity="0.9"/><line x1="17" y1="11" x2="17" y2="17" stroke="${stroke}" stroke-width="1.4"/><line x1="17" y1="15.5" x2="20" y2="18" stroke="${stroke}" stroke-width="1.2"/>`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28" width="28" height="28">` +
    `<rect x="1.5" y="1.5" width="25" height="25" rx="3" fill="${bg}" stroke="${stroke}" stroke-width="1.6"/>` +
    `<line x1="2" y1="26" x2="26" y2="2" stroke="${stroke}" stroke-width="1.1" opacity="0.55"/>` +
    `<path d="M ${acX - 3.5} ${acY} Q ${acX - 1.75} ${acY - 3}, ${acX} ${acY} T ${acX + 3.5} ${acY}" fill="none" stroke="${stroke}" stroke-width="1.4" stroke-linecap="round"/>` +
    `<line x1="${dcX - 3}" y1="${dcY - 1.5}" x2="${dcX + 3}" y2="${dcY - 1.5}" stroke="${stroke}" stroke-width="1.4"/>` +
    `<line x1="${dcX - 3}" y1="${dcY + 1.5}" x2="${dcX + 3}" y2="${dcY + 1.5}" stroke="${stroke}" stroke-width="1.4" stroke-dasharray="2 1.2"/>` +
    valveSvg +
    `</svg>`
  );
}

interface NormalizedBusPf {
  busNumber: number;
  vm: number;
  va: number;
  pGen: number;
  qGen: number;
  pLoad: number;
  qLoad: number;
}

interface NormalizedBranchPf {
  fromBus: number;
  toBus: number;
  ckt: string;
  pFrom: number;
  qFrom: number;
  pTo: number;
  qTo: number;
  pLoss: number;
  qLoss: number;
  mvaFlow: number;
  loadingPct: number;
}

function normalizeBusPf(b: PsseBusPowerFlowOverlay): NormalizedBusPf {
  return {
    busNumber: b.busNumber,
    vm: b.vm ?? 1.0,
    va: b.va ?? 0.0,
    pGen: b.pGen ?? b.pgMw ?? 0.0,
    qGen: b.qGen ?? b.qgMvar ?? 0.0,
    pLoad: b.pLoad ?? b.plMw ?? 0.0,
    qLoad: b.qLoad ?? b.qlMvar ?? 0.0,
  };
}

function normalizeBranchPf(br: PsseBranchPowerFlowOverlay): NormalizedBranchPf {
  const pFrom = br.pFrom ?? br.pFromMw ?? 0.0;
  const qFrom = br.qFrom ?? br.qFromMvar ?? 0.0;
  const pTo = br.pTo ?? br.pToMw ?? -pFrom;
  const qTo = br.qTo ?? br.qToMvar ?? -qFrom;
  const pLoss = br.pLoss ?? br.lossMw ?? Math.abs(pFrom + pTo);
  const qLoss = br.qLoss ?? br.lossMvar ?? Math.abs(qFrom + qTo);
  const mvaFlow = br.mvaFlow ?? Math.hypot(pFrom, qFrom);
  const loadingPct = br.loadingPct ?? br.loadingPercent ?? 0.0;
  return {
    fromBus: br.fromBus,
    toBus: br.toBus,
    ckt: br.ckt,
    pFrom,
    qFrom,
    pTo,
    qTo,
    pLoss,
    qLoss,
    mvaFlow,
    loadingPct,
  };
}

/**
 * Classifies a generator into Synchronous, Wind IBR, Solar PV IBR, or Synchronous Condenser
 * based on its machine ID, host bus name, and active/reactive power limits.
 */
export function classifyGeneratorKind(g: PsseGeneratorLike, busName?: string): PsseGenKind {
  const idUpper = g.id.trim().toUpperCase();
  const nameUpper = (busName ?? "").toUpperCase();

  if (
    idUpper.startsWith("W") ||
    nameUpper.includes("WIND") ||
    nameUpper.includes("WTG") ||
    nameUpper.includes("OFFSHORE")
  ) {
    return "wind";
  }
  if (idUpper.startsWith("S") && !idUpper.startsWith("SC") && !idUpper.startsWith("SYNC")) {
    return "solar";
  }
  if (
    idUpper.startsWith("PV") ||
    nameUpper.includes("SOLAR") ||
    nameUpper.includes("PV") ||
    nameUpper.includes("BESS")
  ) {
    return "solar";
  }
  if (
    idUpper.startsWith("SC") ||
    idUpper.startsWith("CS") ||
    nameUpper.includes("COND") ||
    (Math.abs(g.pg) < 0.05 && Math.abs(g.qg) > 0.1 && (g.pt === undefined || Math.abs(g.pt) < 0.05))
  ) {
    return "condenser";
  }
  return "sync";
}

/**
 * Sugiyama barycenter ordering within voltage-level rows to minimize edge crossings.
 */
function orderRowsByBarycenter(rows: PsseBusLike[][], neighbors: Map<number, number[]>): void {
  if (rows.length <= 1 && (rows[0]?.length ?? 0) <= 2) return;

  const getRowPosMap = (): Map<number, { row: number; col: number }> => {
    const map = new Map<number, { row: number; col: number }>();
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r]!;
      for (let c = 0; c < row.length; c++) {
        map.set(row[c]!.i, { row: r, col: c });
      }
    }
    return map;
  };

  for (let pass = 0; pass < 4; pass++) {
    // Top-down sweep
    for (let r = 1; r < rows.length; r++) {
      const posMap = getRowPosMap();
      const row = rows[r]!;
      if (row.length <= 1) continue;
      const weights = new Map<number, number>();
      row.forEach((b, idx) => {
        const nbrs = neighbors.get(b.i) ?? [];
        const adjCols: number[] = [];
        for (const nb of nbrs) {
          const p = posMap.get(nb);
          if (p && p.row <= r) {
            adjCols.push(p.col);
          }
        }
        const avg = adjCols.length > 0 ? adjCols.reduce((a, v) => a + v, 0) / adjCols.length : idx;
        weights.set(b.i, avg);
      });
      row.sort((a, b) => (weights.get(a.i) ?? 0) - (weights.get(b.i) ?? 0) || a.i - b.i);
    }

    // Bottom-up sweep
    for (let r = rows.length - 2; r >= 0; r--) {
      const posMap = getRowPosMap();
      const row = rows[r]!;
      if (row.length <= 1) continue;
      const weights = new Map<number, number>();
      row.forEach((b, idx) => {
        const nbrs = neighbors.get(b.i) ?? [];
        const adjCols: number[] = [];
        for (const nb of nbrs) {
          const p = posMap.get(nb);
          if (p && p.row >= r) {
            adjCols.push(p.col);
          }
        }
        const avg = adjCols.length > 0 ? adjCols.reduce((a, v) => a + v, 0) / adjCols.length : idx;
        weights.set(b.i, avg);
      });
      row.sort((a, b) => (weights.get(a.i) ?? 0) - (weights.get(b.i) ?? 0) || a.i - b.i);
    }
  }
}

export interface PsseViewportOptions {
  /** Optional world-coordinate bounding box for frustum culling (`[minX, minY, maxX, maxY]`). */
  viewport?: { minX: number; minY: number; maxX: number; maxY: number } | undefined;
  /** Zoom level (`1.0` = 100%). At `zoom < 0.45`, LOD mode suppresses secondary text labels and equipment sub-nodes. */
  zoom?: number | undefined;
  /** Maximum number of buses to emit in full SVG/X6 mode before enabling LOD simplification. Default: 500. */
  lodBusThreshold?: number | undefined;
  /** Optional focus bus number for k-hop neighborhood filtering on large grids. */
  focusBus?: number | undefined;
  /** Number of topological hops from `focusBus` to include (default: 2). */
  kHops?: number | undefined;
  /** Layout mode: `"auto"` (voltage-tier Sugiyama) or `"geographic"` (substation lat/lon projection). */
  layoutMode?: "auto" | "geographic" | undefined;
  /** Visual color theme for standalone SVG rendering (defaults to `"dark"`). */
  theme?: "light" | "dark" | undefined;
  /** Render a radial voltage contour heatmap behind buses when solved voltages exist. */
  showVoltageHeatmap?: boolean | undefined;
  /** Voltage contour visualization mode (`"contour"` IDW+isolines, `"radial"` blobs, or `"none"`). */
  voltageContourStyle?: "contour" | "radial" | "none" | undefined;
  /** Render animated directional power-flow pulses along solved transmission lines. */
  animateFlows?: boolean | undefined;
  /** Render substation bay circuit-breaker squares at branch/transformer terminals (default `true` in SVG). */
  showBreakers?: boolean | undefined;
  /** Render circular thermal loading pie gauges at branch midpoints (default `true` in SVG). */
  showLoadingPies?: boolean | undefined;
  /** Render floating Grid Summary & Legend HUD strip in standalone SVG (default `true`). */
  showLegend?: boolean | undefined;
  /** Optional geographic polyline outlines (`[lon, lat]` pairs) rendered behind the heatmap in geographic mode. */
  geoBackdropPaths?: Array<Array<[number, number]>> | undefined;
  /** Optional rich geographic vector backdrop (landmass, waterways, cities). */
  geoBackdrop?: PsseGeoBackdrop | undefined;
}

interface PsseGeoProjection {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
  spanLat: number;
  spanLon: number;
  scaleW: number;
  scaleH: number;
  offsetX: number;
  offsetY: number;
  busGeo: Map<number, { lat: number; lon: number; subKey: string }>;
  project: (lon: number, lat: number) => { x: number; y: number };
}

function computePsseGeoProjection(c: PsseCaseLike, activeBusCount: number): PsseGeoProjection | null {
  if (!c.substations || c.substations.length === 0) return null;
  const busGeo = new Map<number, { lat: number; lon: number; subKey: string }>();
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (let sIdx = 0; sIdx < c.substations.length; sIdx++) {
    const sub = c.substations[sIdx]!;
    if (typeof sub.lati !== "number" || typeof sub.long !== "number" || (!sub.lati && !sub.long)) continue;
    const subKey = `${sub.lati.toFixed(5)}:${sub.long.toFixed(5)}`;
    for (const nd of sub.nodes ?? []) {
      if (nd.ibus > 0) {
        busGeo.set(nd.ibus, { lat: sub.lati, lon: sub.long, subKey });
        if (sub.lati < minLat) minLat = sub.lati;
        if (sub.lati > maxLat) maxLat = sub.lati;
        if (sub.long < minLon) minLon = sub.long;
        if (sub.long > maxLon) maxLon = sub.long;
      }
    }
  }
  if (busGeo.size === 0 || !Number.isFinite(minLat) || !Number.isFinite(minLon)) return null;
  const avgLatRad = (((minLat + maxLat) / 2) * Math.PI) / 180;
  const cosLat = Math.max(0.25, Math.cos(avgLatRad));
  const spanLat = Math.max(0.01, maxLat - minLat);
  const spanLon = Math.max(0.01, maxLon - minLon);
  const scaleW = Math.min(3400, Math.max(1800, activeBusCount * 110));
  const rawScaleH = scaleW * (spanLat / (spanLon * cosLat));
  const scaleH = Math.min(2800, Math.max(1200, Math.round(rawScaleH)));
  const offsetX = 160;
  const offsetY = 140;
  return {
    minLat,
    maxLat,
    minLon,
    maxLon,
    spanLat,
    spanLon,
    scaleW,
    scaleH,
    offsetX,
    offsetY,
    busGeo,
    project: (lon: number, lat: number) => ({
      x: Math.round(offsetX + ((lon - minLon) / spanLon) * scaleW),
      y: Math.round(offsetY + ((maxLat - lat) / spanLat) * scaleH),
    }),
  };
}

export interface PsseCanvasBusNode {
  busNumber: number;
  name: string;
  baseKv: number;
  x: number;
  y: number;
  width?: number | undefined;
  height?: number | undefined;
  color: string;
  vm: number;
  va: number;
  status: "normal" | "warning" | "violation";
}

export interface PsseCanvasEdge {
  id?: string | undefined;
  fromBus: number;
  toBus: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  width: number;
  loadingPct: number;
  isTransformer: boolean;
  dashed?: boolean | undefined;
  label?: string | undefined;
}

export interface PsseCanvasScene {
  title: string;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  buses: PsseCanvasBusNode[];
  edges: PsseCanvasEdge[];
}

/**
 * Builds an interactive AntV X6 graph model for a PSS/E base case,
 * optionally overlaid with solved AC power-flow telemetry (voltages, angles,
 * generator dispatch, branch MW/Mvar flows, and thermal loading percentages)
 * and optional viewport frustum culling / Level-of-Detail (LOD) simplification.
 */
export function buildPsseDiagram(
  c: PsseCaseLike,
  powerflow?: PssePowerFlowOverlay,
  options?: PsseViewportOptions,
): PsseDiagramGraph {
  const cells: PsseDiagramCell[] = [];
  const pf = powerflow ?? c.powerflow;
  const pfBusMap = new Map<number, NormalizedBusPf>();
  const pfBranchMap = new Map<string, NormalizedBranchPf>();

  if (pf?.buses) {
    for (const b of pf.buses) {
      pfBusMap.set(b.busNumber, normalizeBusPf(b));
    }
  }
  if (pf?.branches) {
    for (const br of pf.branches) {
      const norm = normalizeBranchPf(br);
      const ckt = norm.ckt.trim() || "1";
      const key = `${norm.fromBus}_${norm.toBus}_${ckt}`;
      if (!pfBranchMap.has(key)) {
        pfBranchMap.set(key, norm);
      }
      const revKey = `${norm.toBus}_${norm.fromBus}_${ckt}`;
      if (!pfBranchMap.has(revKey)) {
        pfBranchMap.set(revKey, {
          ...norm,
          fromBus: norm.toBus,
          toBus: norm.fromBus,
          pFrom: norm.pTo,
          qFrom: norm.qTo,
          pTo: norm.pFrom,
          qTo: norm.qFrom,
        });
      }
    }
  }

  const busList: PsseBusLike[] = Array.isArray(c.buses) ? c.buses : Array.from(c.buses.values());
  const busMap = new Map<number, PsseBusLike>();
  for (const b of busList) {
    busMap.set(b.i, b);
  }

  // Build adjacency map for Sugiyama crossing minimization
  const neighbors = new Map<number, number[]>();
  const addNeighbor = (u: number, v: number): void => {
    if (!u || !v || u === v) return;
    let listU = neighbors.get(u);
    if (!listU) {
      listU = [];
      neighbors.set(u, listU);
    }
    if (!listU.includes(v)) listU.push(v);

    let listV = neighbors.get(v);
    if (!listV) {
      listV = [];
      neighbors.set(v, listV);
    }
    if (!listV.includes(u)) listV.push(u);
  };

  for (const br of c.branches) {
    if (br.st === 1) addNeighbor(br.i, Math.abs(br.j));
  }
  if (c.transformers) {
    for (const t of c.transformers) {
      if (t.stat !== 0) {
        addNeighbor(t.i, t.j);
        if (t.k) {
          addNeighbor(t.i, t.k);
          addNeighbor(t.j, t.k);
        }
      }
    }
  }

  let activeBusList = busList;
  if (options?.focusBus !== undefined && busMap.has(options.focusBus)) {
    const maxHops = Math.max(0, options.kHops ?? 2);
    const visited = new Set<number>([options.focusBus]);
    let frontier: number[] = [options.focusBus];
    for (let h = 0; h < maxHops && frontier.length > 0; h++) {
      const nextFrontier: number[] = [];
      for (const u of frontier) {
        for (const v of neighbors.get(u) ?? []) {
          if (!visited.has(v)) {
            visited.add(v);
            nextFrontier.push(v);
          }
        }
      }
      frontier = nextFrontier;
    }
    activeBusList = busList.filter((b) => visited.has(b.i));
  }

  // Count in-service generators per bus so solved bus generation can be apportioned
  const inServiceGensByBus = new Map<number, PsseGeneratorLike[]>();
  if (c.generators) {
    for (const g of c.generators) {
      if (g.stat === 1) {
        const arr = inServiceGensByBus.get(g.i) ?? [];
        arr.push(g);
        inServiceGensByBus.set(g.i, arr);
      }
    }
  }

  const inServiceLoadsByBus = new Map<number, PsseLoadLike[]>();
  if (c.loads) {
    for (const l of c.loads) {
      if (l.status === 1) {
        const arr = inServiceLoadsByBus.get(l.i) ?? [];
        arr.push(l);
        inServiceLoadsByBus.set(l.i, arr);
      }
    }
  }

  // 1. Position and create bus nodes in voltage-level tiers (wrapping into rows of <= 4 buses)
  const busCoords = new Map<number, { x: number; y: number }>();

  // Group unpositioned buses into voltage-level tiers and wrap wide tiers into balanced multi-row bands.
  // Positioned buses keep their explicit @pos coordinates without shifting unpositioned buses' grid layout.
  const unpositionedBuses = activeBusList.filter((b) => !(b.position?.x !== undefined && b.position?.y !== undefined));
  const tier1: PsseBusLike[] = []; // >= 345 kV
  const tier2: PsseBusLike[] = []; // 161 - 344 kV
  const tier3: PsseBusLike[] = []; // 100 - 160 kV (e.g. 138 kV)
  const tier4: PsseBusLike[] = []; // 50 - 99 kV (e.g. 69 kV)
  const tier5: PsseBusLike[] = []; // < 50 kV

  for (const b of unpositionedBuses) {
    if (b.baseKv >= 345) tier1.push(b);
    else if (b.baseKv >= 161) tier2.push(b);
    else if (b.baseKv >= 100) tier3.push(b);
    else if (b.baseKv >= 50) tier4.push(b);
    else tier5.push(b);
  }

  const rawTiers = [tier1, tier2, tier3, tier4, tier5].filter((t) => t.length > 0);
  const maxCols =
    unpositionedBuses.length <= 16
      ? 4
      : Math.min(32, Math.max(6, Math.ceil(Math.sqrt(unpositionedBuses.length * 2.2))));
  const rows: PsseBusLike[][] = [];
  for (const tier of rawTiers) {
    if (tier.length <= maxCols) {
      rows.push([...tier]);
    } else {
      const perRow = Math.min(maxCols, Math.ceil(tier.length / Math.ceil(tier.length / maxCols)));
      for (let i = 0; i < tier.length; i += perRow) {
        rows.push(tier.slice(i, i + perRow));
      }
    }
  }

  // Apply Sugiyama barycenter ordering within rows to minimize crossings
  orderRowsByBarycenter(rows, neighbors);

  const startY = 180;
  const rowSpacingY = 340;
  const busSpacingX = 480;

  const busGridPos = new Map<number, { row: number; col: number }>();

  for (let rIdx = 0; rIdx < rows.length; rIdx++) {
    const rowBuses = rows[rIdx]!;
    const yBase = startY + rIdx * rowSpacingY;
    const rowWidth = (rowBuses.length - 1) * busSpacingX;
    const startX = Math.max(200, Math.round(620 - rowWidth / 2) + (rIdx % 2 === 1 && rowBuses.length > 1 ? 45 : 0));

    for (let bIdx = 0; bIdx < rowBuses.length; bIdx++) {
      const b = rowBuses[bIdx]!;
      const x = startX + bIdx * busSpacingX;
      busCoords.set(b.i, { x, y: yBase });
      busGridPos.set(b.i, { row: rIdx, col: bIdx });
    }
  }

  if (options?.layoutMode === "geographic") {
    const geoProj = computePsseGeoProjection(c, activeBusList.length);
    if (geoProj) {
      const genCountByBus = new Map<number, number>();
      for (const g of c.generators ?? []) {
        if (g.stat === 1) genCountByBus.set(g.i, (genCountByBus.get(g.i) ?? 0) + 1);
      }
      const loadCountByBus = new Map<number, number>();
      for (const l of c.loads ?? []) {
        if (l.status === 1) loadCountByBus.set(l.i, (loadCountByBus.get(l.i) ?? 0) + 1);
      }
      const shuntCountByBus = new Map<number, number>();
      for (const s of c.fixedShunts ?? []) {
        if (s.status === 1) shuntCountByBus.set(s.i, (shuntCountByBus.get(s.i) ?? 0) + 1);
      }
      for (const s of c.switchedShunts ?? []) {
        if (s.stat === 1) shuntCountByBus.set(s.i, (shuntCountByBus.get(s.i) ?? 0) + 1);
      }

      interface GeoBusBox {
        busNum: number;
        x: number;
        y: number;
        left: number;
        right: number;
        top: number;
        bottom: number;
      }

      const estimateFootprint = (busNum: number): { left: number; right: number; top: number; bottom: number } => {
        const bRec = busMap.get(busNum);
        const nameGuess = bRec?.name.trim() ? `Bus ${busNum}: ${bRec.name.trim()}` : `Bus ${busNum}`;
        const subGuess = `${formatKv(bRec?.baseKv ?? 230)} (SLK · 1.000 pu ∠-10.0°)`;
        const busW = Math.max(152, Math.ceil(Math.max(nameGuess.length, subGuess.length) * 6.4 + 28));
        const genN = genCountByBus.get(busNum) ?? 0;
        const loadN = loadCountByBus.get(busNum) ?? 0;
        const shuntN = shuntCountByBus.get(busNum) ?? 0;
        const fanHalfW = Math.max(genN, loadN) > 1 ? Math.ceil((Math.max(genN, loadN) * 136) / 2) : 0;
        const baseHalfW = Math.max(Math.ceil(busW / 2) + 12, fanHalfW + 12);
        const rightW = shuntN > 0 ? Math.max(baseHalfW, (loadN > 0 ? 135 : 0) + shuntN * 118) : baseHalfW;
        return {
          left: baseHalfW,
          right: rightW,
          top: genN > 0 ? 116 : 34,
          bottom: loadN > 0 || shuntN > 0 ? 114 : 34,
        };
      };

      // Group co-located buses (e.g., 400 kV + 230 kV yards at the same substation) so they stack cleanly
      const groupedByGeo = new Map<string, number[]>();
      const subCenter = new Map<string, { x: number; y: number }>();
      for (const [busNum, geo] of geoProj.busGeo) {
        const bRec = busMap.get(busNum);
        if (bRec?.position) continue;
        const arr = groupedByGeo.get(geo.subKey) ?? [];
        arr.push(busNum);
        groupedByGeo.set(geo.subKey, arr);
        if (!subCenter.has(geo.subKey)) {
          subCenter.set(geo.subKey, geoProj.project(geo.lon, geo.lat));
        }
      }

      const geoBoxes: GeoBusBox[] = [];
      for (const [subKey, group] of groupedByGeo.entries()) {
        // Sort higher kV buses above lower kV buses
        group.sort((a, b) => (busMap.get(b)?.baseKv ?? 0) - (busMap.get(a)?.baseKv ?? 0) || a - b);
        const center = subCenter.get(subKey)!;
        const footprints = group.map((bn) => estimateFootprint(bn));
        let totalStackH = 0;
        for (let i = 0; i < footprints.length; i++) {
          totalStackH += footprints[i]!.top + footprints[i]!.bottom + (i > 0 ? 16 : 0);
        }
        let cursorY = center.y - Math.round(totalStackH / 2);
        for (let idx = 0; idx < group.length; idx++) {
          const busNum = group[idx]!;
          const fp = footprints[idx]!;
          const cy = Math.round(cursorY + fp.top);
          geoBoxes.push({ busNum, x: center.x, y: cy, ...fp });
          cursorY += fp.top + fp.bottom + 16;
        }
      }

      // Deterministic iterative AABB non-overlap solver preserving geographic relative ordering
      geoBoxes.sort((a, b) => a.busNum - b.busNum);
      const pad = 18;
      for (let iter = 0; iter < 90; iter++) {
        let anyOverlap = false;
        for (let i = 0; i < geoBoxes.length; i++) {
          const a = geoBoxes[i]!;
          for (let j = i + 1; j < geoBoxes.length; j++) {
            const b = geoBoxes[j]!;
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const reqX = (dx >= 0 ? a.right + b.left : b.right + a.left) + pad;
            const reqY = (dy >= 0 ? a.bottom + b.top : b.bottom + a.top) + pad;
            const ovX = reqX - Math.abs(dx);
            const ovY = reqY - Math.abs(dy);
            if (ovX > 0 && ovY > 0) {
              anyOverlap = true;
              if (ovX <= ovY) {
                const sign = dx > 0 ? 1 : dx < 0 ? -1 : a.busNum < b.busNum ? 1 : -1;
                const shift = Math.ceil(ovX / 2) + 1;
                a.x -= sign * shift;
                b.x += sign * shift;
              } else {
                const sign = dy > 0 ? 1 : dy < 0 ? -1 : a.busNum < b.busNum ? 1 : -1;
                const shift = Math.ceil(ovY / 2) + 1;
                a.y -= sign * shift;
                b.y += sign * shift;
              }
            }
          }
        }
        if (!anyOverlap) break;
      }

      for (const box of geoBoxes) {
        busCoords.set(box.busNum, { x: Math.round(box.x), y: Math.round(box.y) });
      }
    }
  }

  for (const b of busList) {
    if (b.position?.x !== undefined && b.position?.y !== undefined) {
      busCoords.set(b.i, { x: b.position.x, y: b.position.y });
    }
  }

  const vp = options?.viewport;
  const vpMargin = 200;
  const lodThreshold = options?.lodBusThreshold ?? 500;
  const isLowDetail = (options?.zoom !== undefined && options.zoom < 0.45) || busList.length > lodThreshold;

  const isPointInViewport = (x: number, y: number): boolean => {
    if (!vp) return true;
    return x >= vp.minX - vpMargin && x <= vp.maxX + vpMargin && y >= vp.minY - vpMargin && y <= vp.maxY + vpMargin;
  };

  const estimateBoxWidth = (text: string, fontSize: number, minWidth: number, padX = 24): number => {
    let maxLen = 0;
    for (const line of text.split("\n")) {
      if (line.length > maxLen) maxLen = line.length;
    }
    return Math.max(minWidth, Math.ceil(maxLen * fontSize * 0.62 + padX));
  };

  const visibleBusSet = new Set<number>();
  const busDims = new Map<number, { width: number; height: number }>();

  for (const b of busList) {
    const pos = busCoords.get(b.i) ?? { x: 200, y: 200 };
    const x = pos.x;
    const y = pos.y;
    if (!isPointInViewport(x, y)) continue;
    visibleBusSet.add(b.i);

    const pfBus = pfBusMap.get(b.i);
    const vm = pfBus?.vm ?? b.vm;
    const va = pfBus?.va ?? b.va;

    const voltageColor = getVoltageColor(b.baseKv);
    let strokeColor = voltageColor;
    let fillColor = "#1e293b";
    let voltageStatus: "normal" | "warning" | "violation" = "normal";

    // Respect bus-specific normal (nvlo/nvhi) and emergency (evlo/evhi) voltage limits
    const nvlo = b.nvlo && b.nvlo > 0 ? b.nvlo : 0.95;
    const nvhi = b.nvhi && b.nvhi > 0 ? b.nvhi : 1.05;
    const evlo = b.evlo && b.evlo > 0 ? b.evlo : Math.min(0.9, nvlo - 0.03);
    const evhi = b.evhi && b.evhi > 0 ? b.evhi : Math.max(1.1, nvhi + 0.03);

    if (vm !== undefined && vm > 0) {
      if (vm < evlo || vm > evhi || vm < 0.92 || vm > 1.08) {
        strokeColor = "#ef4444"; // Emergency Voltage Violation Red
        fillColor = "#3b1219";
        voltageStatus = "violation";
      } else if (vm < nvlo || vm > nvhi) {
        strokeColor = "#f59e0b";
        fillColor = "#2e2111";
        voltageStatus = "warning";
      }
    }

    const typeLabel = b.ide === 3 ? "Slack" : b.ide === 2 ? "PV" : b.ide === 4 ? "Isolated" : "PQ";
    const vmText = vm !== undefined && vm > 0 ? ` · ${vm.toFixed(3)} pu` : "";
    const vaText = va !== undefined && (pfBus !== undefined || Math.abs(va) > 1e-3) ? ` ∠${va.toFixed(1)}°` : "";
    const busLabel = isLowDetail
      ? `Bus ${b.i}`
      : `Bus ${b.i}: ${b.name.trim()}\n${formatKv(b.baseKv)} (${typeLabel}${vmText}${vaText})`;

    const horizWidth = isLowDetail ? 110 : estimateBoxWidth(busLabel, 10, 210, 28);
    const horizHeight = isLowDetail ? 32 : 46;
    const isVertical = b.orientation === 90;
    const busWidth = isVertical ? (isLowDetail ? 32 : 56) : horizWidth;
    const busHeight = isVertical ? (isLowDetail ? 110 : Math.max(120, horizWidth)) : horizHeight;
    busDims.set(b.i, { width: busWidth, height: busHeight });

    cells.push({
      id: `bus_${b.i}`,
      shape: "rect",
      x: x - busWidth / 2,
      y: y - busHeight / 2,
      width: busWidth,
      height: busHeight,
      label: busLabel,
      attrs: {
        body: {
          fill: fillColor,
          stroke: strokeColor,
          strokeWidth: voltageStatus === "violation" ? 3.5 : 3,
          rx: 5,
          ry: 5,
        },
        label: {
          text: busLabel,
          fill: "#f8fafc",
          fontSize: 10,
          fontWeight: "bold",
          fontFamily: "Inter, system-ui, sans-serif",
          textAnchor: "middle",
        },
      },
      ...(isLowDetail
        ? {}
        : {
            ports: {
              groups: {
                left: {
                  position: "left",
                  attrs: { circle: { r: 3.5, fill: strokeColor, stroke: "#0f172a", strokeWidth: 1, magnet: true } },
                },
                right: {
                  position: "right",
                  attrs: { circle: { r: 3.5, fill: strokeColor, stroke: "#0f172a", strokeWidth: 1, magnet: true } },
                },
                top: {
                  position: "top",
                  attrs: { circle: { r: 3.5, fill: strokeColor, stroke: "#0f172a", strokeWidth: 1, magnet: true } },
                },
                bottom: {
                  position: "bottom",
                  attrs: { circle: { r: 3.5, fill: strokeColor, stroke: "#0f172a", strokeWidth: 1, magnet: true } },
                },
              },
              items: [
                { id: "left", group: "left" },
                { id: "right", group: "right" },
                { id: "top", group: "top" },
                { id: "bottom", group: "bottom" },
              ],
            },
          }),
      data: {
        busNumber: b.i,
        busName: b.name.trim(),
        baseKv: b.baseKv,
        voltageColor,
        busType: b.ide,
        vm,
        va,
        nvlo,
        nvhi,
        evlo,
        evhi,
        voltageStatus,
        orientation: isVertical ? 90 : 0,
      },
      properties: {
        classKind: "block",
        className: `PSS/E.${typeLabel}Bus`,
        name: b.name.trim() ? `Bus ${b.i}: ${b.name.trim()}` : `Bus ${b.i}`,
        description: `${formatKv(b.baseKv)} ${typeLabel} Bus`,
        parameters: [],
      },
    });
  }

  // 2. Add Generators attached above buses (fanning out multiple units per bus)
  if (!isLowDetail) {
    for (const [busNum, gens] of inServiceGensByBus.entries()) {
      if (!visibleBusSet.has(busNum)) continue;
      const bPos = busCoords.get(busNum);
      if (!bPos) continue;
      const hostBus = busMap.get(busNum);
      const pfBus = pfBusMap.get(busNum);
      const genCount = gens.length;

      // Total nominal pg for proportional sharing when solved pfBus is present
      const totalSchedPg = gens.reduce((acc, g) => acc + Math.abs(g.pg), 0);
      const totalSchedQg = gens.reduce((acc, g) => acc + Math.abs(g.qg), 0);

      gens.forEach((g, idx) => {
        const pShare = totalSchedPg > 1e-3 ? Math.abs(g.pg) / totalSchedPg : 1 / genCount;
        const qShare = totalSchedQg > 1e-3 ? Math.abs(g.qg) / totalSchedQg : 1 / genCount;
        const pGen = pfBus ? pfBus.pGen * pShare : g.pg;
        const qGen = pfBus ? pfBus.qGen * qShare : g.qg;

        const genIdClean = g.id.trim() || "1";
        const genNodeId = `gen_${g.i}_${genIdClean}`;
        const genKind = classifyGeneratorKind(g, hostBus?.name);
        const kindBadge =
          genKind === "wind" ? "WTG" : genKind === "solar" ? "PV" : genKind === "condenser" ? "SC" : "G~";
        const strokeColor = genKind === "condenser" ? "#38bdf8" : genKind === "solar" ? "#10b981" : "#22c55e";

        const qSign = qGen >= 0 ? "+" : "";
        const genPrefix =
          genIdClean.toUpperCase() === kindBadge.toUpperCase() ? kindBadge : `${kindBadge} ${genIdClean}`;
        const genLabel = `${genPrefix} · ${pGen.toFixed(1)} MW\n${qSign}${qGen.toFixed(1)} Mvar`;
        const genClassName =
          genKind === "wind"
            ? "PSS/E.WindGenerator"
            : genKind === "solar"
              ? "PSS/E.SolarIBR"
              : genKind === "condenser"
                ? "PSS/E.SyncCondenser"
                : "PSS/E.Generator";

        const genWidth = estimateBoxWidth(genLabel, 8.5, 118, 26);
        const genHeight = 42;
        const offsetX = genCount > 1 ? (idx - (genCount - 1) / 2) * (genWidth + 18) : 0;
        const gx = g.position?.x ?? bPos.x + offsetX;
        const gy = g.position?.y ?? bPos.y - 86;
        const hostH = busDims.get(g.i)?.height ?? 46;

        cells.push({
          id: genNodeId,
          shape: "rect",
          x: gx - genWidth / 2,
          y: gy - genHeight / 2,
          width: genWidth,
          height: genHeight,
          label: genLabel,
          attrs: {
            body: {
              fill: "#0f172a",
              stroke: strokeColor,
              strokeWidth: 2.5,
              rx: 21,
              ry: 21,
            },
            label: {
              text: genLabel,
              fill: genKind === "condenser" ? "#7dd3fc" : "#4ade80",
              fontSize: 8.5,
              fontWeight: "bold",
              fontFamily: "Inter, system-ui, sans-serif",
            },
          },
          data: {
            busNumber: g.i,
            generatorId: genIdClean,
            genKind,
            pGen,
            qGen,
            mbase: g.mbase ?? 100,
          },
          properties: {
            classKind: "block",
            className: genClassName,
            name: `Gen ${g.i}:${genIdClean}`,
            description: `${genPrefix} · ${pGen.toFixed(1)} MW, ${qSign}${qGen.toFixed(1)} Mvar`,
            parameters: [],
          },
        });

        // Connecting lead from generator to bus
        const genWireVertices =
          !g.position || gy + genHeight / 2 + 10 < bPos.y - hostH / 2 - 10
            ? [
                { x: gx, y: gy + genHeight / 2 + 10 },
                { x: gx, y: bPos.y - hostH / 2 - 10 },
              ]
            : undefined;
        cells.push({
          id: `wire_${genNodeId}_to_bus_${g.i}`,
          shape: "edge",
          source: { cell: genNodeId },
          target: { cell: `bus_${g.i}` },
          ...(genWireVertices ? { vertices: genWireVertices } : {}),
          attrs: {
            line: {
              stroke: strokeColor,
              strokeWidth: 2,
              targetMarker: null,
              sourceMarker: null,
            },
          },
        });
      });
    }

    // 3. Add Loads attached below buses
    for (const [busNum, loads] of inServiceLoadsByBus.entries()) {
      if (!visibleBusSet.has(busNum)) continue;
      const bPos = busCoords.get(busNum);
      if (!bPos) continue;
      const loadCount = loads.length;

      loads.forEach((l, idx) => {
        const loadIdClean = l.id.trim() || "1";
        const loadNodeId = `load_${l.i}_${loadIdClean}`;
        const loadLabel = `Load ${l.pl.toFixed(1)} MW\n${l.ql.toFixed(1)} Mvar`;
        const loadWidth = estimateBoxWidth(loadLabel, 9, 114, 22);
        const loadHeight = 38;
        const offsetX = loadCount > 1 ? (idx - (loadCount - 1) / 2) * (loadWidth + 16) : 0;
        const lx = l.position?.x ?? bPos.x + offsetX;
        const ly = l.position?.y ?? bPos.y + 82;
        const hostH = busDims.get(l.i)?.height ?? 46;

        cells.push({
          id: loadNodeId,
          shape: "rect",
          x: lx - loadWidth / 2,
          y: ly - loadHeight / 2,
          width: loadWidth,
          height: loadHeight,
          label: loadLabel,
          attrs: {
            body: {
              fill: "#0f172a",
              stroke: "#f59e0b",
              strokeWidth: 1.8,
              rx: 4,
              ry: 4,
            },
            label: {
              text: loadLabel,
              fill: "#fbbf24",
              fontSize: 9,
              fontFamily: "Inter, system-ui, sans-serif",
            },
          },
          data: {
            busNumber: l.i,
            loadId: loadIdClean,
            pl: l.pl,
            ql: l.ql,
          },
          properties: {
            classKind: "block",
            className: "PSS/E.Load",
            name: `Load ${l.i}:${loadIdClean}`,
            description: `${l.pl.toFixed(1)} MW, ${l.ql.toFixed(1)} Mvar`,
            parameters: [],
          },
        });

        // Connecting feeder lead from bus to load
        const loadWireVertices =
          !l.position || ly - loadHeight / 2 - 10 > bPos.y + hostH / 2 + 10
            ? [
                { x: lx, y: bPos.y + hostH / 2 + 10 },
                { x: lx, y: ly - loadHeight / 2 - 10 },
              ]
            : undefined;
        cells.push({
          id: `wire_bus_${l.i}_to_${loadNodeId}`,
          shape: "edge",
          source: { cell: `bus_${l.i}` },
          target: { cell: loadNodeId },
          ...(loadWireVertices ? { vertices: loadWireVertices } : {}),
          attrs: {
            line: {
              stroke: "#f59e0b",
              strokeWidth: 1.8,
              targetMarker: {
                name: "block",
                width: 6,
                height: 5,
              },
            },
          },
        });
      });
    }

    // 3b. Add Fixed & Switched Shunt Capacitor / Reactor Banks
    interface ShuntEntry {
      id: string;
      bus: number;
      shuntId: string;
      bMvar: number;
      gMw: number;
      isSwitched: boolean;
      position?: { x: number; y: number } | undefined;
    }
    const shuntsByBus = new Map<number, ShuntEntry[]>();
    if (c.fixedShunts) {
      for (const s of c.fixedShunts) {
        if (s.status !== 1 || !visibleBusSet.has(s.i)) continue;
        const arr = shuntsByBus.get(s.i) ?? [];
        const shuntIdClean = s.id.trim() || "1";
        arr.push({
          id: `shunt_${s.i}_${shuntIdClean}`,
          bus: s.i,
          shuntId: shuntIdClean,
          bMvar: s.bl,
          gMw: s.gl,
          isSwitched: false,
          position: s.position,
        });
        shuntsByBus.set(s.i, arr);
      }
    }
    if (c.switchedShunts) {
      for (const s of c.switchedShunts) {
        if (s.stat !== 1 || !visibleBusSet.has(s.i)) continue;
        const arr = shuntsByBus.get(s.i) ?? [];
        arr.push({
          id: `swshunt_${s.i}_SW`,
          bus: s.i,
          shuntId: "SW",
          bMvar: s.binit,
          gMw: 0,
          isSwitched: true,
          position: s.position,
        });
        shuntsByBus.set(s.i, arr);
      }
    }

    for (const [busNum, shunts] of shuntsByBus.entries()) {
      const bPos = busCoords.get(busNum);
      if (!bPos) continue;
      const hasLoadOnBus = (inServiceLoadsByBus.get(busNum)?.length ?? 0) > 0;

      shunts.forEach((sh, idx) => {
        const isCap = sh.bMvar >= 0;
        const typeTag = sh.isSwitched ? (isCap ? "SwCap" : "SwReac") : isCap ? "Cap" : "Reac";
        const sign = sh.bMvar >= 0 ? "+" : "";
        const shuntLabel = `${typeTag} ${sh.shuntId}\n${sign}${sh.bMvar.toFixed(1)} Mvar`;
        const shuntWidth = estimateBoxWidth(shuntLabel, 8.5, 102, 20);
        const shuntHeight = 36;
        // Place shunt bank to the bottom-right if bus already has a load below it, or directly below
        const sx =
          sh.position?.x ?? (hasLoadOnBus ? bPos.x + 135 + idx * (shuntWidth + 14) : bPos.x + idx * (shuntWidth + 14));
        const sy = sh.position?.y ?? bPos.y + 82;

        cells.push({
          id: sh.id,
          shape: "rect",
          x: sx - shuntWidth / 2,
          y: sy - shuntHeight / 2,
          width: shuntWidth,
          height: shuntHeight,
          label: shuntLabel,
          attrs: {
            body: {
              fill: "#0f172a",
              stroke: "#06b6d4",
              strokeWidth: 1.8,
              rx: 4,
              ry: 4,
            },
            label: {
              text: shuntLabel,
              fill: "#67e8f9",
              fontSize: 8.5,
              fontFamily: "Inter, system-ui, sans-serif",
            },
          },
          data: {
            busNumber: sh.bus,
            shuntId: sh.shuntId,
            bMvar: sh.bMvar,
            gMw: sh.gMw,
            isSwitched: sh.isSwitched,
          },
          properties: {
            classKind: "block",
            className: sh.isSwitched ? "PSS/E.SwitchedShunt" : "PSS/E.FixedShunt",
            name: `${typeTag} ${sh.bus}:${sh.shuntId}`,
            description: `${sign}${sh.bMvar.toFixed(1)} Mvar`,
            parameters: [],
          },
        });

        cells.push({
          id: `wire_bus_${sh.bus}_to_${sh.id}`,
          shape: "edge",
          source: { cell: `bus_${sh.bus}` },
          target: { cell: sh.id },
          attrs: {
            line: {
              stroke: "#06b6d4",
              strokeWidth: 1.8,
              targetMarker: null,
              sourceMarker: null,
            },
          },
        });
      });
    }
  }

  // Group parallel branches between the same bus pair so they can be offset cleanly
  const pairCounts = new Map<string, number>();
  const pairIndices = new Map<string, number>();
  for (const br of c.branches) {
    if (br.st !== 1) continue;
    const toBus = Math.abs(br.j);
    if (!visibleBusSet.has(br.i) && !visibleBusSet.has(toBus)) continue;
    const pairKey = `${Math.min(br.i, toBus)}_${Math.max(br.i, toBus)}`;
    pairCounts.set(pairKey, (pairCounts.get(pairKey) ?? 0) + 1);
  }

  // Ensure any direct 1-hop endpoint bus of a partially-visible edge is also emitted into cells if viewport culling is active
  if (vp) {
    const initialVisibleBuses = new Set(visibleBusSet);
    const ensureEndpointBus = (busNum: number) => {
      if (visibleBusSet.has(busNum)) return;
      const b = busMap.get(busNum);
      const pos = busCoords.get(busNum);
      if (!b || !pos) return;
      visibleBusSet.add(busNum);
      const voltageColor = getVoltageColor(b.baseKv);
      const busLabel = isLowDetail ? `Bus ${b.i}` : `Bus ${b.i}: ${b.name.trim()}\n${formatKv(b.baseKv)}`;
      const epTypeLabel = b.ide === 3 ? "Slack" : b.ide === 2 ? "PV" : b.ide === 4 ? "Isolated" : "PQ";
      const isEpVertical = b.orientation === 90;
      const epW = isEpVertical ? 56 : 156;
      const epH = isEpVertical ? 156 : 40;
      cells.push({
        id: `bus_${b.i}`,
        shape: "rect",
        x: pos.x - epW / 2,
        y: pos.y - epH / 2,
        width: epW,
        height: epH,
        label: busLabel,
        attrs: {
          body: {
            fill: "#1e293b",
            stroke: voltageColor,
            strokeWidth: 3,
            rx: 5,
            ry: 5,
          },
          label: {
            text: busLabel,
            fill: "#f8fafc",
            fontSize: 10,
            fontWeight: "bold",
            fontFamily: "Inter, system-ui, sans-serif",
            textAnchor: "middle",
          },
        },
        data: {
          busNumber: b.i,
          busName: b.name.trim(),
          baseKv: b.baseKv,
          voltageColor,
          busType: b.ide,
          voltageStatus: "normal",
          orientation: isEpVertical ? 90 : 0,
        },
        properties: {
          classKind: "block",
          className: `PSS/E.${epTypeLabel}Bus`,
          name: b.name.trim() ? `Bus ${b.i}: ${b.name.trim()}` : `Bus ${b.i}`,
          description: `${formatKv(b.baseKv)} ${epTypeLabel} Bus`,
          parameters: [],
        },
      });
    };

    for (const br of c.branches) {
      if (br.st !== 1) continue;
      const toBus = Math.abs(br.j);
      if (initialVisibleBuses.has(br.i) !== initialVisibleBuses.has(toBus)) {
        ensureEndpointBus(br.i);
        ensureEndpointBus(toBus);
      }
    }
    if (c.transformers) {
      for (const t of c.transformers) {
        if (t.stat === 0) continue;
        if (initialVisibleBuses.has(t.i) !== initialVisibleBuses.has(t.j)) {
          ensureEndpointBus(t.i);
          ensureEndpointBus(t.j);
        }
      }
    }
  }

  // 4. Add AC Transmission Lines
  const rowBypassCounter = new Map<number, number>();
  for (const br of c.branches) {
    const inService = br.st !== 0;
    const toBus = Math.abs(br.j);
    if (!visibleBusSet.has(br.i) || !visibleBusSet.has(toBus)) continue;
    const fromBus = busMap.get(br.i);
    const posI = busCoords.get(br.i);
    const posJ = busCoords.get(toBus);
    if (!fromBus || !posI || !posJ) continue;

    const cktId = br.ckt.trim() || "1";
    const pairKey = `${Math.min(br.i, toBus)}_${Math.max(br.i, toBus)}`;
    const parallelCount = pairCounts.get(pairKey) ?? 1;
    const parallelIndex = pairIndices.get(pairKey) ?? 0;
    pairIndices.set(pairKey, parallelIndex + 1);

    let vertices: { x: number; y: number }[] | undefined =
      Array.isArray(br.vertices) && br.vertices.length > 0 ? br.vertices : undefined;
    let sourcePort: string | undefined;
    let targetPort: string | undefined;
    const gridI = busGridPos.get(br.i);
    const gridJ = busGridPos.get(toBus);
    if (vertices) {
      // Explicit .sld sidecar vertices override heuristic bypass/parallel routing
    } else if (
      gridI &&
      gridJ &&
      gridI.row === gridJ.row &&
      Math.abs(gridI.col - gridJ.col) === 1 &&
      parallelCount === 1 &&
      !isLowDetail
    ) {
      sourcePort = gridJ.col > gridI.col ? "right" : "left";
      targetPort = gridJ.col > gridI.col ? "left" : "right";
    } else if (gridI && gridJ && gridI.row === gridJ.row && Math.abs(gridI.col - gridJ.col) > 1) {
      const bypassIdx = rowBypassCounter.get(gridI.row) ?? 0;
      rowBypassCounter.set(gridI.row, bypassIdx + 1);
      const goAbove = bypassIdx % 2 === 0;
      const tier = Math.floor(bypassIdx / 2);
      const bypassY = goAbove ? posI.y - 150 - tier * 36 : posI.y + 148 + tier * 36;
      const dir = posJ.x > posI.x ? 1 : -1;
      if (!isLowDetail) {
        sourcePort = goAbove ? "top" : "bottom";
        targetPort = goAbove ? "top" : "bottom";
      }
      vertices = [
        { x: posI.x + dir * 56, y: bypassY },
        { x: posJ.x - dir * 56, y: bypassY },
      ];
    } else if (parallelCount > 1) {
      const dx = posJ.x - posI.x;
      const dy = posJ.y - posI.y;
      const len = Math.hypot(dx, dy) || 1;
      const offset = (parallelIndex - (parallelCount - 1) / 2) * 34;
      vertices = [
        {
          x: Math.round((posI.x + posJ.x) / 2 - (dy / len) * offset),
          y: Math.round((posI.y + posJ.y) / 2 + (dx / len) * offset),
        },
      ];
    }

    const pfBr = inService ? pfBranchMap.get(`${br.i}_${toBus}_${cktId}`) : undefined;
    let color = inService ? getVoltageColor(fromBus.baseKv) : "#64748b";
    let strokeWidth = inService ? 2.2 : 1.6;

    if (pfBr) {
      if (pfBr.loadingPct >= 100) {
        color = "#ef4444"; // Thermal Overload Red
        strokeWidth = 3.2;
      } else if (pfBr.loadingPct >= 80) {
        color = "#f59e0b"; // High Thermal Loading Amber
        strokeWidth = 2.8;
      }
    }

    const cktBadge = parallelCount > 1 || cktId !== "1" ? ` #${cktId}` : "";
    const loadingSuffix = pfBr && pfBr.loadingPct > 0 ? ` [${pfBr.loadingPct.toFixed(0)}%]` : "";
    const edgeLabel = isLowDetail
      ? undefined
      : !inService
        ? `${br.i}–${toBus}${cktBadge} (OUT)`
        : pfBr
          ? `${br.i}→${toBus}${cktBadge}: ${pfBr.pFrom.toFixed(1)} MW, ${pfBr.qFrom.toFixed(1)} Mvar${loadingSuffix}`
          : `${br.i}–${toBus}${cktBadge} (X=${br.x.toFixed(3)})`;

    cells.push({
      id: `branch_${br.i}_${toBus}_${cktId}`,
      shape: "edge",
      source: sourcePort ? { cell: `bus_${br.i}`, port: sourcePort } : { cell: `bus_${br.i}` },
      target: targetPort ? { cell: `bus_${toBus}`, port: targetPort } : { cell: `bus_${toBus}` },
      ...(vertices ? { vertices } : {}),
      ...(edgeLabel
        ? {
            label: edgeLabel,
            labels: [
              {
                attrs: {
                  text: {
                    text: edgeLabel,
                    fill: !inService ? "#94a3b8" : pfBr && pfBr.loadingPct >= 100 ? "#fecaca" : "#cbd5e1",
                    fontSize: 8.5,
                    fontFamily: "Inter, system-ui, sans-serif",
                  },
                  rect: {
                    fill: "#0f172a",
                    stroke: color,
                    strokeWidth: 1,
                    rx: 3,
                    ry: 3,
                  },
                },
                position: 0.5,
              },
            ],
          }
        : {}),
      attrs: {
        line: {
          stroke: color,
          strokeWidth,
          ...(inService ? {} : { strokeDasharray: "6 5", opacity: 0.55 }),
          targetMarker: null,
          sourceMarker: null,
        },
      },
      data: {
        fromBus: br.i,
        toBus,
        ckt: cktId,
        inService,
        baseKv: fromBus.baseKv,
        r: br.r,
        x: br.x,
        b: br.b,
        rateA: br.rateA ?? 0,
        parallelIndex,
        parallelCount,
        ...(pfBr
          ? {
              pFrom: pfBr.pFrom,
              qFrom: pfBr.qFrom,
              pTo: pfBr.pTo,
              qTo: pfBr.qTo,
              pLoss: pfBr.pLoss,
              qLoss: pfBr.qLoss,
              mvaFlow: pfBr.mvaFlow,
              loadingPct: pfBr.loadingPct,
            }
          : {}),
      },
    });
  }

  // 5. Add Two-Winding / Three-Winding Transformers
  if (c.transformers) {
    for (const t of c.transformers) {
      const inService = t.stat !== 0;
      if (!visibleBusSet.has(t.i) || !visibleBusSet.has(t.j)) continue;
      if (!busCoords.has(t.i) || !busCoords.has(t.j)) continue;

      const cktId = t.ckt.trim() || "1";
      const fromBaseKv = busMap.get(t.i)?.baseKv ?? 230;
      const toBaseKv = busMap.get(t.j)?.baseKv ?? 138;
      const pfXf = inService ? pfBranchMap.get(`${t.i}_${t.j}_${cktId}`) : undefined;
      const tapStr = t.windv1 && Math.abs(t.windv1 - 1.0) > 1e-3 ? ` (t=${t.windv1.toFixed(3)})` : "";
      const phaseStr = t.ang1 && Math.abs(t.ang1) > 0.1 ? ` (φ=${t.ang1.toFixed(1)}°)` : "";
      const is3W = t.k !== undefined && t.k !== 0;
      const xfPrefix = is3W ? `3W-XFMR ${t.i}→${t.j}→${t.k}` : `XFMR ${t.i}→${t.j}`;
      const xfLabel = isLowDetail
        ? undefined
        : !inService
          ? `${xfPrefix} (OUT)`
          : pfXf
            ? `${xfPrefix}${tapStr}${phaseStr}: ${pfXf.pFrom.toFixed(1)} MW, ${pfXf.qFrom.toFixed(1)} Mvar`
            : `${xfPrefix}${tapStr}${phaseStr}`;

      const xfStroke = inService ? "#ec4899" : "#64748b";
      cells.push({
        id: `xfmr_${t.i}_${t.j}_${cktId}`,
        shape: "edge",
        source: { cell: `bus_${t.i}` },
        target: { cell: `bus_${t.j}` },
        ...(Array.isArray(t.vertices) && t.vertices.length > 0 ? { vertices: t.vertices } : {}),
        ...(xfLabel
          ? {
              label: xfLabel,
              labels: [
                {
                  attrs: {
                    text: {
                      text: xfLabel,
                      fill: inService ? "#f9a8d4" : "#94a3b8",
                      fontSize: 9,
                      fontWeight: "bold",
                      fontFamily: "Inter, system-ui, sans-serif",
                    },
                    rect: {
                      fill: "#0f172a",
                      stroke: xfStroke,
                      strokeWidth: 1.2,
                      rx: 3,
                      ry: 3,
                    },
                  },
                  position: 0.5,
                },
              ],
            }
          : {}),
        attrs: {
          line: {
            stroke: xfStroke,
            strokeWidth: inService ? 2.5 : 1.7,
            strokeDasharray: inService ? "6 3" : "5 5",
            ...(inService ? {} : { opacity: 0.55 }),
            targetMarker: null,
            sourceMarker: null,
          },
        },
        data: {
          fromBus: t.i,
          toBus: t.j,
          tertiaryBus: t.k ?? 0,
          ckt: cktId,
          inService,
          fromBaseKv,
          toBaseKv,
          windv1: t.windv1 ?? 1.0,
          windv2: t.windv2 ?? 1.0,
          ang1: t.ang1 ?? 0,
          x12: t.x12 ?? 0,
          ...(pfXf
            ? {
                pFrom: pfXf.pFrom,
                qFrom: pfXf.qFrom,
                loadingPct: pfXf.loadingPct,
              }
            : {}),
        },
      });

      // Render tertiary winding leg for 3-winding transformers
      if (is3W && t.k && visibleBusSet.has(t.k) && busCoords.has(t.k)) {
        const w3Label = isLowDetail ? undefined : `3W Tertiary ${t.i}→${t.k}`;
        cells.push({
          id: `xfmr_${t.i}_${t.k}_${cktId}_w3`,
          shape: "edge",
          source: { cell: `bus_${t.i}` },
          target: { cell: `bus_${t.k}` },
          ...(Array.isArray(t.tertiaryVertices) && t.tertiaryVertices.length > 0
            ? { vertices: t.tertiaryVertices }
            : {}),
          ...(w3Label
            ? {
                label: w3Label,
                labels: [
                  {
                    attrs: {
                      text: {
                        text: w3Label,
                        fill: "#f9a8d4",
                        fontSize: 8.5,
                        fontFamily: "Inter, system-ui, sans-serif",
                      },
                      rect: {
                        fill: "#0f172a",
                        stroke: "#ec4899",
                        strokeWidth: 1,
                        rx: 3,
                        ry: 3,
                      },
                    },
                    position: 0.5,
                  },
                ],
              }
            : {}),
          attrs: {
            line: {
              stroke: "#ec4899",
              strokeWidth: 2,
              strokeDasharray: "4 3",
              targetMarker: null,
              sourceMarker: null,
            },
          },
        });
      }
    }
  }

  // 6. Add HVDC Links (Two-Terminal LCC DC & VSC-HVDC) with explicit REC/INV Converter Station Blocks
  const hvdcPairCounter = new Map<string, number>();
  const emitHvdcStationLink = (params: {
    prefix: "hvdc" | "vscdc";
    dcType: "LCC" | "VSC";
    fromBus: number;
    toBus: number;
    dcName: string;
    edgeLabel: string | undefined;
    stroke: string;
    setvl?: number | undefined;
    vschd?: number | undefined;
    recPosition?: { x: number; y: number } | undefined;
    invPosition?: { x: number; y: number } | undefined;
    vertices?: { x: number; y: number }[] | undefined;
  }): void => {
    const {
      prefix,
      dcType,
      fromBus,
      toBus,
      dcName,
      edgeLabel,
      stroke,
      setvl,
      vschd,
      recPosition,
      invPosition,
      vertices,
    } = params;
    const edgeId = `${prefix}_${fromBus}_${toBus}_${dcName}`;
    const posFrom = busCoords.get(fromBus);
    const posTo = busCoords.get(toBus);

    if (isLowDetail || !posFrom || !posTo) {
      cells.push({
        id: edgeId,
        shape: "edge",
        source: { cell: `bus_${fromBus}` },
        target: { cell: `bus_${toBus}` },
        ...(Array.isArray(vertices) && vertices.length > 0 ? { vertices } : {}),
        ...(edgeLabel ? { label: edgeLabel } : {}),
        attrs: {
          line: {
            stroke,
            strokeWidth: 2.8,
            strokeDasharray: "8 4",
          },
        },
        data: {
          fromBus,
          toBus,
          dcName,
          dcType,
        },
      });
      return;
    }

    const pairKey = `${Math.min(fromBus, toBus)}_${Math.max(fromBus, toBus)}`;
    const linkIdx = hvdcPairCounter.get(pairKey) ?? 0;
    hvdcPairCounter.set(pairKey, linkIdx + 1);

    const dx = posTo.x - posFrom.x;
    const dy = posTo.y - posFrom.y;
    const dist = Math.hypot(dx, dy) || 1;
    const ux = dx / dist;
    const uy = dy / dist;
    const nx = -uy;
    const ny = ux;

    const convW = 96;
    const convH = 44;
    const alongOffset = Math.min(98, Math.max(58, dist * 0.28));
    const perpShift = linkIdx === 0 ? 0 : (linkIdx % 2 === 1 ? 1 : -1) * Math.ceil(linkIdx / 2) * 58;

    const recCx = recPosition ? Math.round(recPosition.x) : Math.round(posFrom.x + ux * alongOffset + nx * perpShift);
    const recCy = recPosition ? Math.round(recPosition.y) : Math.round(posFrom.y + uy * alongOffset + ny * perpShift);
    const invCx = invPosition ? Math.round(invPosition.x) : Math.round(posTo.x - ux * alongOffset + nx * perpShift);
    const invCy = invPosition ? Math.round(invPosition.y) : Math.round(posTo.y - uy * alongOffset + ny * perpShift);

    const recId = `${prefix}_rec_${fromBus}_${toBus}_${dcName}`;
    const invId = `${prefix}_inv_${fromBus}_${toBus}_${dcName}`;
    const recIconSvg = buildHvdcConverterIconSvg("REC", dcType, stroke);
    const invIconSvg = buildHvdcConverterIconSvg("INV", dcType, stroke);
    const recLabel = dcType === "VSC" ? `REC ${dcName}\nVSC AC⇔DC` : `REC ${dcName}\nAC⇒DC`;
    const invLabel = dcType === "VSC" ? `INV ${dcName}\nVSC DC⇔AC` : `INV ${dcName}\nDC⇒AC`;
    const stationParams = [
      ...(setvl !== undefined ? [{ name: "SETVL", value: String(setvl), unit: "MW" }] : []),
      ...(vschd !== undefined ? [{ name: "VSCHD", value: String(vschd), unit: "kV" }] : []),
    ];

    // Rectifier converter station block
    cells.push({
      id: recId,
      shape: "rect",
      x: recCx - convW / 2,
      y: recCy - convH / 2,
      width: convW,
      height: convH,
      label: recLabel,
      attrs: {
        body: {
          fill: "#0f172a",
          stroke,
          strokeWidth: 2.2,
          rx: 5,
          ry: 5,
        },
        label: {
          text: recLabel,
          fill: "#e9d5ff",
          fontSize: 8.5,
          fontWeight: "bold",
          fontFamily: "Inter, system-ui, sans-serif",
        },
      },
      data: {
        busNumber: fromBus,
        dcName,
        dcType,
        converterRole: "REC",
        iconSvg: recIconSvg,
        ...(setvl !== undefined ? { setvl } : {}),
        ...(vschd !== undefined ? { vschd } : {}),
      },
      properties: {
        classKind: "block",
        className: dcType === "VSC" ? "PSS/E.VscHvdcRectifier" : "PSS/E.HvdcRectifier",
        name: `${dcType === "VSC" ? "VSC-HVDC" : "HVDC"} ${dcName} REC (Bus ${fromBus})`,
        description: `${dcType} HVDC Rectifier Converter Station connected to Bus ${fromBus}`,
        parameters: stationParams,
      },
    });

    // Inverter converter station block
    cells.push({
      id: invId,
      shape: "rect",
      x: invCx - convW / 2,
      y: invCy - convH / 2,
      width: convW,
      height: convH,
      label: invLabel,
      attrs: {
        body: {
          fill: "#0f172a",
          stroke,
          strokeWidth: 2.2,
          rx: 5,
          ry: 5,
        },
        label: {
          text: invLabel,
          fill: "#e9d5ff",
          fontSize: 8.5,
          fontWeight: "bold",
          fontFamily: "Inter, system-ui, sans-serif",
        },
      },
      data: {
        busNumber: toBus,
        dcName,
        dcType,
        converterRole: "INV",
        iconSvg: invIconSvg,
        ...(setvl !== undefined ? { setvl } : {}),
        ...(vschd !== undefined ? { vschd } : {}),
      },
      properties: {
        classKind: "block",
        className: dcType === "VSC" ? "PSS/E.VscHvdcInverter" : "PSS/E.HvdcInverter",
        name: `${dcType === "VSC" ? "VSC-HVDC" : "HVDC"} ${dcName} INV (Bus ${toBus})`,
        description: `${dcType} HVDC Inverter Converter Station connected to Bus ${toBus}`,
        parameters: stationParams,
      },
    });

    // AC-side station connection leads (Bus -> REC, INV -> Bus)
    cells.push({
      id: `wire_bus_${fromBus}_to_${recId}`,
      shape: "edge",
      source: { cell: `bus_${fromBus}` },
      target: { cell: recId },
      attrs: {
        line: {
          stroke,
          strokeWidth: 2,
          targetMarker: null,
          sourceMarker: null,
        },
      },
    });
    cells.push({
      id: `wire_${invId}_to_bus_${toBus}`,
      shape: "edge",
      source: { cell: invId },
      target: { cell: `bus_${toBus}` },
      attrs: {
        line: {
          stroke,
          strokeWidth: 2,
          targetMarker: null,
          sourceMarker: null,
        },
      },
    });

    // HVDC DC Link edge between REC and INV converter stations
    cells.push({
      id: edgeId,
      shape: "edge",
      source: { cell: recId },
      target: { cell: invId },
      ...(Array.isArray(vertices) && vertices.length > 0 ? { vertices } : {}),
      ...(edgeLabel ? { label: edgeLabel } : {}),
      attrs: {
        line: {
          stroke,
          strokeWidth: 2.8,
          strokeDasharray: "8 4",
        },
      },
      data: {
        fromBus,
        toBus,
        dcName,
        dcType,
        rectifierCell: recId,
        inverterCell: invId,
      },
    });
  };

  if (c.twoTerminalDc) {
    for (const dc of c.twoTerminalDc) {
      if (dc.mdc === 0 || !dc.ipr || !dc.ipi) continue;
      if (!visibleBusSet.has(dc.ipr) || !visibleBusSet.has(dc.ipi)) continue;
      if (!busCoords.has(dc.ipr) || !busCoords.has(dc.ipi)) continue;
      const dcName = dc.name?.trim() || (dc.i !== undefined ? String(dc.i) : "1");
      const dcLabel = isLowDetail ? undefined : `HVDC ${dcName}: ${dc.ipr}⇒${dc.ipi}`;
      emitHvdcStationLink({
        prefix: "hvdc",
        dcType: "LCC",
        fromBus: dc.ipr,
        toBus: dc.ipi,
        dcName,
        edgeLabel: dcLabel,
        stroke: "#a855f7",
        setvl: dc.setvl,
        vschd: dc.vschd,
        recPosition: dc.recPosition,
        invPosition: dc.invPosition,
        vertices: dc.vertices,
      });
    }
  }
  if (c.vscDc) {
    for (const vsc of c.vscDc) {
      if (vsc.mdc === 0 || !vsc.ibus1 || !vsc.ibus2) continue;
      if (!visibleBusSet.has(vsc.ibus1) || !visibleBusSet.has(vsc.ibus2)) continue;
      if (!busCoords.has(vsc.ibus1) || !busCoords.has(vsc.ibus2)) continue;
      const vscName = vsc.name.trim() || "1";
      const vscLabel = isLowDetail ? undefined : `VSC-HVDC ${vscName}: ${vsc.ibus1}⇔${vsc.ibus2}`;
      emitHvdcStationLink({
        prefix: "vscdc",
        dcType: "VSC",
        fromBus: vsc.ibus1,
        toBus: vsc.ibus2,
        dcName: vscName,
        edgeLabel: vscLabel,
        stroke: "#c084fc",
        recPosition: vsc.recPosition,
        invPosition: vsc.invPosition,
        vertices: vsc.vertices,
      });
    }
  }

  for (const cell of cells) {
    if (cell.shape === "edge") {
      cell.router = cell.router ?? { name: "normal" };
    }
  }

  return {
    title: c.title1 || "PSS/E Single-Line Diagram",
    cells,
  };
}

/**
 * Builds a compact, flat Canvas 2D / WebGL scene descriptor for high-scale
 * PSS/E networks (5,000+ to 70,000+ buses) without allocating SVG DOM nodes.
 */
export function buildPsseCanvasScene(
  c: PsseCaseLike,
  powerflow?: PssePowerFlowOverlay,
  options?: PsseViewportOptions,
): PsseCanvasScene {
  const diag = buildPsseDiagram(c, powerflow, options);
  const buses: PsseCanvasBusNode[] = [];
  const edges: PsseCanvasEdge[] = [];
  const busCenterMap = new Map<string, { x: number; y: number }>();

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const cell of diag.cells) {
    if (cell.id.startsWith("bus_") && cell.x !== undefined && cell.y !== undefined) {
      const w = cell.width ?? 156;
      const h = cell.height ?? 40;
      const cx = cell.x + w / 2;
      const cy = cell.y + h / 2;
      busCenterMap.set(cell.id, { x: cx, y: cy });

      if (cell.x < minX) minX = cell.x;
      if (cell.y < minY) minY = cell.y;
      if (cell.x + w > maxX) maxX = cell.x + w;
      if (cell.y + h > maxY) maxY = cell.y + h;

      const busNum = (cell.data?.["busNumber"] as number | undefined) ?? Number(cell.id.slice(4));
      buses.push({
        busNumber: busNum,
        name: (cell.data?.["busName"] as string | undefined) ?? `Bus ${busNum}`,
        x: cx,
        y: cy,
        width: w,
        height: h,
        baseKv: (cell.data?.["baseKv"] as number | undefined) ?? 138,
        color: (cell.data?.["voltageColor"] as string | undefined) ?? "#38bdf8",
        vm: (cell.data?.["vm"] as number | undefined) ?? 1.0,
        va: (cell.data?.["va"] as number | undefined) ?? 0.0,
        status: (cell.data?.["voltageStatus"] as "normal" | "warning" | "violation" | undefined) ?? "normal",
      });
    }
  }

  for (const cell of diag.cells) {
    if (cell.shape === "edge" && cell.source && cell.target && !cell.id.startsWith("wire_")) {
      const srcId = typeof cell.source === "object" && "cell" in cell.source ? cell.source.cell : undefined;
      const tgtId = typeof cell.target === "object" && "cell" in cell.target ? cell.target.cell : undefined;
      if (!srcId || !tgtId) continue;
      const fromBusNum = cell.data?.["fromBus"] as number | undefined;
      const toBusNum = cell.data?.["toBus"] as number | undefined;
      const p1 =
        busCenterMap.get(srcId) ?? (fromBusNum !== undefined ? busCenterMap.get(`bus_${fromBusNum}`) : undefined);
      const p2 = busCenterMap.get(tgtId) ?? (toBusNum !== undefined ? busCenterMap.get(`bus_${toBusNum}`) : undefined);
      if (!p1 || !p2) continue;

      const color = (cell.attrs?.["line"]?.["stroke"] as string | undefined) ?? "#38bdf8";
      const width = (cell.attrs?.["line"]?.["strokeWidth"] as number | undefined) ?? 2;
      const dashed = Boolean(cell.attrs?.["line"]?.["strokeDasharray"]);

      edges.push({
        id: cell.id,
        fromBus: (cell.data?.["fromBus"] as number | undefined) ?? 0,
        toBus: (cell.data?.["toBus"] as number | undefined) ?? 0,
        x1: p1.x,
        y1: p1.y,
        x2: p2.x,
        y2: p2.y,
        color,
        width,
        dashed,
        loadingPct: (cell.data?.["loadingPct"] as number | undefined) ?? 0.0,
        isTransformer: cell.id.startsWith("xfmr_"),
        label: cell.label,
      });
    }
  }

  if (!isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 800;
    maxY = 600;
  }

  return {
    title: diag.title,
    bounds: { minX, minY, maxX, maxY },
    buses,
    edges,
  };
}

function computeBusStubPoint(
  cell: PsseDiagramCell | undefined,
  target: { x: number; y: number },
  outsetPx = 10,
): { x: number; y: number; ux: number; uy: number } | null {
  if (!cell || cell.x === undefined || cell.y === undefined) return null;
  const w = cell.width ?? 80;
  const h = cell.height ?? 30;
  const cx = cell.x + w / 2;
  const cy = cell.y + h / 2;
  const dx = target.x - cx;
  const dy = target.y - cy;
  const len = Math.hypot(dx, dy);
  if (len < 1e-3) return null;
  const ux = dx / len;
  const uy = dy / len;
  const tx = Math.abs(dx) > 1e-4 ? w / 2 / Math.abs(dx) : Infinity;
  const ty = Math.abs(dy) > 1e-4 ? h / 2 / Math.abs(dy) : Infinity;
  const edgeDist = Math.min(tx, ty) * len;
  if (edgeDist + outsetPx + 18 >= len) return null;
  return {
    x: cx + ux * (edgeDist + outsetPx),
    y: cy + uy * (edgeDist + outsetPx),
    ux,
    uy,
  };
}

function renderBreakerSquareSvg(
  bx: number,
  by: number,
  ux: number,
  uy: number,
  inService: boolean,
  color: string,
  bg: string,
): string {
  const angleDeg = ((Math.atan2(uy, ux) * 180) / Math.PI).toFixed(1);
  const cx = bx.toFixed(1);
  const cy = by.toFixed(1);
  if (inService) {
    return (
      `      <g class="sld-breaker" data-breaker="closed" transform="translate(${cx},${cy}) rotate(${angleDeg})">\n` +
      `        <rect x="-3.5" y="-3.5" width="7" height="7" rx="1" fill="${color}" stroke="${bg}" stroke-width="1" />\n` +
      `      </g>\n`
    );
  }
  return (
    `      <g class="sld-breaker" data-breaker="open" transform="translate(${cx},${cy}) rotate(${angleDeg})">\n` +
    `        <rect x="-5.5" y="-5" width="11" height="10" fill="${bg}" />\n` +
    `        <rect x="-3.5" y="-3.5" width="7" height="7" rx="1" fill="${bg}" stroke="#ef4444" stroke-width="1.6" />\n` +
    `      </g>\n`
  );
}

function renderLoadingPieSvg(cx: number, cy: number, loadingPct: number, isLight: boolean): string {
  const pct = Math.max(0, loadingPct);
  const frac = Math.min(1, pct / 100);
  const r = 9.5;
  const ringColor = pct >= 100 ? "#ef4444" : pct >= 80 ? "#f59e0b" : "#10b981";
  const trackColor = isLight ? "#e2e8f0" : "#1e293b";
  const bg = isLight ? "#ffffff" : "#0f172a";
  const textColor = pct >= 100 ? "#ef4444" : isLight ? "#0f172a" : "#f8fafc";
  const overloadCls = pct >= 100 ? " loading-overload" : "";

  let arcSvg = "";
  if (frac >= 0.999) {
    arcSvg = `<circle cx="0" cy="0" r="${r}" fill="none" stroke="${ringColor}" stroke-width="3" />`;
  } else if (frac > 0.01) {
    const startAngle = -Math.PI / 2;
    const endAngle = startAngle + frac * Math.PI * 2;
    const x1 = (Math.cos(startAngle) * r).toFixed(2);
    const y1 = (Math.sin(startAngle) * r).toFixed(2);
    const x2 = (Math.cos(endAngle) * r).toFixed(2);
    const y2 = (Math.sin(endAngle) * r).toFixed(2);
    const largeArc = frac > 0.5 ? 1 : 0;
    arcSvg = `<path d="M ${x1} ${y1} A ${r} ${r} 0 ${largeArc} 1 ${x2} ${y2}" fill="none" stroke="${ringColor}" stroke-width="3" stroke-linecap="round" />`;
  }

  const label = Math.min(999, Math.round(pct)).toString();
  const fontSize = label.length >= 3 ? "6.2" : "7.2";
  return (
    `      <g class="sld-loading-pie${overloadCls}" data-loading-pct="${pct.toFixed(1)}" transform="translate(${cx.toFixed(1)},${cy.toFixed(1)})">\n` +
    `        <circle cx="0" cy="0" r="${(r + 1.5).toFixed(1)}" fill="${bg}" />\n` +
    `        <circle cx="0" cy="0" r="${r}" fill="none" stroke="${trackColor}" stroke-width="3" />\n` +
    `        ${arcSvg}\n` +
    `        <text x="0" y="2.4" text-anchor="middle" fill="${textColor}" font-family="Inter, system-ui, sans-serif" font-size="${fontSize}" font-weight="700" style="font-variant-numeric:tabular-nums;pointer-events:none;">${label}</text>\n` +
    `      </g>\n`
  );
}

/**
 * Renders standalone SVG markup for a PSS/E base case with IEEE/IEC power
 * symbols, substation busbars, interlocking transformer coils, and haloed
 * telemetry badges.
 */
export function renderPsseSvg(
  c: PsseCaseLike,
  powerflow?: PssePowerFlowOverlay,
  options?: PsseViewportOptions,
): string {
  const diag = buildPsseDiagram(c, powerflow, options);
  const isLight = options?.theme === "light";

  // Build line-number lookup maps from the parsed case for click-to-source interactivity
  const busLineMap = new Map<number, number>();
  const rawBuses = c.buses instanceof Map ? Array.from(c.buses.values()) : Array.isArray(c.buses) ? c.buses : [];
  for (const b of rawBuses) {
    const rec = b as unknown as { i: number; span?: { line?: number } };
    if (rec.span?.line) busLineMap.set(rec.i, rec.span.line);
  }
  const genLineMap = new Map<string, number>();
  for (const g of c.generators ?? []) {
    const rec = g as unknown as { i: number; id?: string; span?: { line?: number } };
    if (rec.span?.line) genLineMap.set(`${rec.i}_${(rec.id ?? "1").trim()}`, rec.span.line);
  }
  const branchLineMap = new Map<string, number>();
  for (const br of c.branches ?? []) {
    const rec = br as unknown as { i: number; j: number; ckt?: string; span?: { line?: number } };
    if (rec.span?.line) branchLineMap.set(`${rec.i}_${Math.abs(rec.j)}_${(rec.ckt ?? "1").trim()}`, rec.span.line);
  }
  const xfmrLineMap = new Map<string, number>();
  for (const xf of c.transformers ?? []) {
    const rec = xf as unknown as { i: number; j: number; ckt?: string; span?: { line?: number } };
    if (rec.span?.line) xfmrLineMap.set(`${rec.i}_${rec.j}_${(rec.ckt ?? "1").trim()}`, rec.span.line);
  }

  // Theme palette
  const pal = isLight
    ? {
        bg: "#f8fafc",
        grid: "#cbd5e1",
        gridOpacity: "0.55",
        nodeBg: "#ffffff",
        busBg: "#ffffff",
        pillBg: "#ffffff",
        busText: "#0f172a",
        busSubtext: "#475569",
        genText: "#047857",
        genSubtext: "#059669",
        genCondenser: "#0369a1",
        loadText: "#b45309",
        shuntText: "#0e7490",
        edgeText: "#1e293b",
        xfmrText: "#be185d",
        hvdcText: "#7e22ce",
        hvdcSubtext: "#9333ea",
        hoverGlow: "rgba(14,116,144,0.35)",
      }
    : {
        bg: "#0b0f19",
        grid: "#1e293b",
        gridOpacity: "0.45",
        nodeBg: "#0f172a",
        busBg: "#1e293b",
        pillBg: "#0f172a",
        busText: "#f8fafc",
        busSubtext: "#cbd5e1",
        genText: "#4ade80",
        genSubtext: "#86efac",
        genCondenser: "#7dd3fc",
        loadText: "#fbbf24",
        shuntText: "#67e8f9",
        edgeText: "#e2e8f0",
        xfmrText: "#f9a8d4",
        hvdcText: "#e9d5ff",
        hvdcSubtext: "#d8b4fe",
        hoverGlow: "rgba(255,255,255,0.8)",
      };

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  type BBox = { x: number; y: number; w: number; h: number };
  const SPATIAL_CELL = 120;
  const occupiedGrid = new Map<string, BBox[]>();

  function insertOccupiedBox(box: BBox): void {
    const x0 = Math.floor(box.x / SPATIAL_CELL);
    const x1 = Math.floor((box.x + box.w) / SPATIAL_CELL);
    const y0 = Math.floor(box.y / SPATIAL_CELL);
    const y1 = Math.floor((box.y + box.h) / SPATIAL_CELL);
    for (let gx = x0; gx <= x1; gx++) {
      for (let gy = y0; gy <= y1; gy++) {
        const key = `${gx}:${gy}`;
        let bucket = occupiedGrid.get(key);
        if (!bucket) {
          bucket = [];
          occupiedGrid.set(key, bucket);
        }
        bucket.push(box);
      }
    }
  }

  function hasOccupiedCollision(box: BBox): boolean {
    const x0 = Math.floor(box.x / SPATIAL_CELL);
    const x1 = Math.floor((box.x + box.w) / SPATIAL_CELL);
    const y0 = Math.floor(box.y / SPATIAL_CELL);
    const y1 = Math.floor((box.y + box.h) / SPATIAL_CELL);
    for (let gx = x0; gx <= x1; gx++) {
      for (let gy = y0; gy <= y1; gy++) {
        const bucket = occupiedGrid.get(`${gx}:${gy}`);
        if (!bucket) continue;
        for (const occ of bucket) {
          if (boxesOverlap(box, occ)) return true;
        }
      }
    }
    return false;
  }

  const cellMap = new Map<string, PsseDiagramCell>();
  for (const cell of diag.cells) {
    cellMap.set(cell.id, cell);
    if (cell.x !== undefined && cell.y !== undefined) {
      const isGen = cell.shape === "circle" || cell.id.startsWith("gen_");
      if (cell.x < minX) minX = cell.x;
      // Account for generator top callout pill above circle
      const topExtra = isGen ? 36 : 0;
      if (cell.y - topExtra < minY) minY = cell.y - topExtra;
      const w = cell.width ?? 80;
      const h = cell.height ?? 30;
      if (cell.x + w > maxX) maxX = cell.x + w;
      if (cell.y + h > maxY) maxY = cell.y + h;
      // Register every node's bounding box (+ padding) to prevent edge labels from overlapping nodes
      insertOccupiedBox({ x: cell.x - 8, y: cell.y - topExtra - 6, w: w + 16, h: h + topExtra + 12 });
    }
  }

  function boxesOverlap(a: BBox, b: BBox): boolean {
    return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
  }

  function placeNonCollidingPill(
    pts: Array<{ x: number; y: number }>,
    pillW: number,
    pillH: number,
    nx: number,
    ny: number,
  ): { x: number; y: number } {
    // Evaluate point at fraction t along polyline
    const sampleAt = (t: number) => {
      if (pts.length === 2) {
        return {
          x: pts[0]!.x + (pts[1]!.x - pts[0]!.x) * t,
          y: pts[0]!.y + (pts[1]!.y - pts[0]!.y) * t,
        };
      }
      const segLengths: number[] = [];
      let total = 0;
      for (let i = 0; i < pts.length - 1; i++) {
        const d = Math.hypot(pts[i + 1]!.x - pts[i]!.x, pts[i + 1]!.y - pts[i]!.y);
        segLengths.push(d);
        total += d;
      }
      let target = total * t;
      for (let i = 0; i < segLengths.length; i++) {
        const d = segLengths[i]!;
        if (target <= d || i === segLengths.length - 1) {
          const frac = d > 0 ? target / d : 0;
          return {
            x: pts[i]!.x + (pts[i + 1]!.x - pts[i]!.x) * frac,
            y: pts[i]!.y + (pts[i + 1]!.y - pts[i]!.y) * frac,
          };
        }
        target -= d;
      }
      return pts[0]!;
    };

    const tCandidates = [0.5, 0.36, 0.64, 0.25, 0.75];
    const perpOffsets = [0, -20, 20, -38, 38, -56, 56];

    for (const off of perpOffsets) {
      for (const t of tCandidates) {
        const base = sampleAt(t);
        const cx = base.x + nx * off;
        const cy = base.y + ny * off;
        const box: BBox = { x: cx - pillW / 2 - 4, y: cy - pillH / 2 - 3, w: pillW + 8, h: pillH + 6 };
        if (!hasOccupiedCollision(box)) {
          insertOccupiedBox(box);
          return { x: cx, y: cy };
        }
      }
    }
    const fallback = sampleAt(0.5);
    insertOccupiedBox({ x: fallback.x - pillW / 2, y: fallback.y - pillH / 2, w: pillW, h: pillH });
    return fallback;
  }

  if (!isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 800;
    maxY = 600;
  }

  const showHeatmap = Boolean(options?.showVoltageHeatmap);
  const contourStyle =
    options?.voltageContourStyle ?? (showHeatmap ? (rawBuses.length <= 200 ? "contour" : "radial") : "none");
  const animateFlows = Boolean(options?.animateFlows);
  const showBreakers = options?.showBreakers ?? true;
  const showLoadingPies = options?.showLoadingPies ?? true;
  const showLegend = options?.showLegend ?? true;

  const pad = 72;
  const legendReserveH = showLegend ? 66 : 0;
  const vbX = Math.round(minX - pad);
  const vbY = Math.round(minY - pad);
  const vbW = Math.round(maxX - minX + 2 * pad);
  const vbH = Math.round(maxY - minY + 2 * pad + legendReserveH);

  // Precompute geographic projection & optional vector basemap so clipPath can go into <defs>
  let geoProj: PsseGeoProjection | null = null;
  let geoBasemapRender: { defsSvg: string; layerSvg: string; hasLandClip: boolean } | null = null;
  if (options?.layoutMode === "geographic") {
    geoProj = computePsseGeoProjection(c, rawBuses.length);
    if (geoProj) {
      const activeBackdrop =
        options.geoBackdrop ??
        resolveDefaultGeoBackdrop(geoProj.minLon, geoProj.maxLon, geoProj.minLat, geoProj.maxLat);
      if (activeBackdrop) {
        geoBasemapRender = renderGeoBasemapSvg(activeBackdrop, geoProj.project, {
          isLight,
          clipPathId: "sld-geo-land-clip",
        });
      }
    }
  }

  // Collect solved bus voltage points / zones for contour or radial heatmap
  const contourBusPoints: VoltageContourBusPoint[] = [];
  const heatmapZones: Array<{ id: string; cx: number; cy: number; r: number; color: string }> = [];
  if (contourStyle !== "none") {
    for (const cell of diag.cells) {
      if (cell.x === undefined || cell.y === undefined) continue;
      if (cell.data?.["busNumber"] === undefined) continue;
      const vm = cell.data?.["vm"] as number | undefined;
      if (vm === undefined || !Number.isFinite(vm) || vm <= 0) continue;
      const w = cell.width ?? 80;
      const h = cell.height ?? 30;
      const cx = cell.x + w / 2;
      const cy = cell.y + h / 2;
      if (contourStyle === "contour") {
        contourBusPoints.push({ x: cx, y: cy, vm });
      } else {
        let zoneColor = "#10b981"; // healthy green
        if (vm < 0.95 || vm > 1.05) {
          zoneColor = vm < 0.92 || vm > 1.08 ? "#ef4444" : "#f97316"; // weak/overvoltage red-orange
        } else if (vm < 0.97 || vm > 1.03) {
          zoneColor = "#f59e0b"; // marginal amber
        }
        heatmapZones.push({
          id: `hm_${cell.id}`,
          cx,
          cy,
          r: Math.max(150, Math.round(Math.min(vbW, vbH) * 0.16)),
          color: zoneColor,
        });
      }
    }
  }

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" width="100%" height="100%" style="background:${pal.bg};">\n`;
  svg += `  <defs>\n`;
  svg += `    <filter id="glow" x="-20%" y="-20%" width="140%" height="140%">\n`;
  svg += `      <feGaussianBlur stdDeviation="3" result="blur" />\n`;
  svg += `      <feComposite in="SourceGraphic" in2="blur" operator="over" />\n`;
  svg += `    </filter>\n`;
  if (contourStyle === "contour" && contourBusPoints.length > 0) {
    const contourBlurStd = Math.max(24, Math.round(Math.max(vbW / 44, (vbH - legendReserveH) / 32) * 0.72));
    svg += `    <filter id="sld-contour-blur" x="-15%" y="-15%" width="130%" height="130%">\n`;
    svg += `      <feGaussianBlur stdDeviation="${contourBlurStd}" />\n`;
    svg += `    </filter>\n`;
  }
  svg += `    <pattern id="sld-grid" width="40" height="40" patternUnits="userSpaceOnUse">\n`;
  svg += `      <path d="M 40 0 L 0 0 0 40" fill="none" stroke="${pal.grid}" stroke-width="0.6" opacity="${pal.gridOpacity}" />\n`;
  svg += `    </pattern>\n`;
  if (geoBasemapRender?.defsSvg) {
    svg += geoBasemapRender.defsSvg;
  }
  for (const hz of heatmapZones) {
    svg += `    <radialGradient id="${hz.id}" cx="50%" cy="50%" r="50%">\n`;
    svg += `      <stop offset="0%" stop-color="${hz.color}" stop-opacity="0.22" />\n`;
    svg += `      <stop offset="55%" stop-color="${hz.color}" stop-opacity="0.09" />\n`;
    svg += `      <stop offset="100%" stop-color="${hz.color}" stop-opacity="0" />\n`;
    svg += `    </radialGradient>\n`;
  }
  svg += `  </defs>\n`;
  svg += `  <style>\n`;
  svg += `    .bus-text { font-family: Inter, system-ui, sans-serif; fill: ${pal.busText}; font-size: 10px; font-weight: 600; pointer-events: none; }\n`;
  svg += `    .bus-subtext { font-family: Inter, system-ui, sans-serif; fill: ${pal.busSubtext}; font-size: 9.5px; font-weight: 500; font-variant-numeric: tabular-nums; pointer-events: none; }\n`;
  svg += `    .gen-text { font-family: Inter, system-ui, sans-serif; fill: ${pal.genText}; font-size: 9px; font-weight: 700; font-variant-numeric: tabular-nums; pointer-events: none; }\n`;
  svg += `    .load-text { font-family: Inter, system-ui, sans-serif; fill: ${pal.loadText}; font-size: 9px; font-weight: 600; font-variant-numeric: tabular-nums; pointer-events: none; }\n`;
  svg += `    .shunt-text { font-family: Inter, system-ui, sans-serif; fill: ${pal.shuntText}; font-size: 8.5px; font-weight: 600; font-variant-numeric: tabular-nums; pointer-events: none; }\n`;
  svg += `    .edge-text { font-family: Inter, system-ui, sans-serif; fill: ${pal.edgeText}; font-size: 8.8px; font-weight: 600; font-variant-numeric: tabular-nums; pointer-events: none; }\n`;
  svg += `    .xfmr-text { font-family: Inter, system-ui, sans-serif; fill: ${pal.xfmrText}; font-size: 8.8px; font-weight: 600; font-variant-numeric: tabular-nums; pointer-events: none; }\n`;
  svg += `    .hvdc-text { font-family: Inter, system-ui, sans-serif; fill: ${pal.hvdcText}; font-size: 9px; font-weight: 700; font-variant-numeric: tabular-nums; pointer-events: none; }\n`;
  svg += `    .hvdc-subtext { font-family: Inter, system-ui, sans-serif; fill: ${pal.hvdcSubtext}; font-size: 8px; font-weight: 500; font-variant-numeric: tabular-nums; pointer-events: none; }\n`;
  svg += `    .hud-text { font-family: Inter, system-ui, sans-serif; font-variant-numeric: tabular-nums; pointer-events: none; }\n`;
  svg += `    @keyframes sld-overload-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }\n`;
  svg += `    .loading-overload { animation: sld-overload-pulse 1.2s ease-in-out infinite; }\n`;
  if (animateFlows) {
    svg += `    @keyframes sld-flow-forward { from { stroke-dashoffset: 28; } to { stroke-dashoffset: 0; } }\n`;
    svg += `    @keyframes sld-flow-reverse { from { stroke-dashoffset: 0; } to { stroke-dashoffset: 28; } }\n`;
    svg += `    .flow-anim { pointer-events: none; stroke-linecap: round; }\n`;
  }
  svg += `    .sld-edge { transition: opacity 0.15s ease; cursor: pointer; }\n`;
  svg += `    .sld-edge:hover line, .sld-edge:hover polyline.edge-main, .sld-edge:hover path.edge-main { stroke-width: 4px !important; filter: drop-shadow(0 0 5px ${pal.hoverGlow}); }\n`;
  svg += `    .sld-edge.selected line, .sld-edge.selected polyline.edge-main, .sld-edge.selected path.edge-main { stroke: #eab308 !important; stroke-width: 4px !important; }\n`;
  svg += `    .sld-node { transition: opacity 0.15s ease; cursor: pointer; }\n`;
  svg += `    .sld-node:hover rect.node-body { stroke-width: 3px !important; filter: drop-shadow(0 0 6px rgba(14,116,144,0.45)); }\n`;
  svg += `    .sld-node:hover circle.gen-ring { stroke-width: 3px !important; filter: drop-shadow(0 0 6px rgba(16,185,129,0.5)); }\n`;
  svg += `    .sld-node.selected rect.node-body { stroke: #eab308 !important; stroke-width: 3.5px !important; }\n`;
  svg += `    .sld-node.selected circle.gen-ring { stroke: #eab308 !important; stroke-width: 3.5px !important; }\n`;
  svg += `  </style>\n`;
  svg += `  <rect x="${vbX}" y="${vbY}" width="${vbW}" height="${vbH}" fill="url(#sld-grid)" pointer-events="none" />\n`;

  if (geoProj) {
    const maxSpan = Math.max(geoProj.spanLat, geoProj.spanLon);
    const degStep = maxSpan <= 2 ? 0.5 : maxSpan <= 6 ? 1 : maxSpan <= 15 ? 2 : maxSpan <= 35 ? 5 : 10;
    const gratColor = isLight ? "#94a3b8" : "#334155";
    const gratLabelColor = isLight ? "#64748b" : "#64748b";
    const startLon = Math.floor(geoProj.minLon / degStep) * degStep;
    const endLon = Math.ceil(geoProj.maxLon / degStep) * degStep;
    const startLat = Math.floor(geoProj.minLat / degStep) * degStep;
    const endLat = Math.ceil(geoProj.maxLat / degStep) * degStep;

    svg += `  <g id="sld-geo-graticule-layer" pointer-events="none">\n`;
    for (let lon = startLon; lon <= endLon + 1e-6; lon += degStep) {
      const pt = geoProj.project(lon, geoProj.minLat);
      if (pt.x < vbX + 10 || pt.x > vbX + vbW - 10) continue;
      const hemi = lon >= 0 ? "E" : "W";
      const lbl = `${Number(Math.abs(lon).toFixed(1))}°${hemi}`;
      svg += `    <line x1="${pt.x}" y1="${vbY}" x2="${pt.x}" y2="${vbY + vbH - legendReserveH}" stroke="${gratColor}" stroke-width="0.7" stroke-dasharray="4 6" opacity="0.5" />\n`;
      svg += `    <text x="${pt.x + 4}" y="${vbY + 18}" fill="${gratLabelColor}" font-family="Inter, system-ui, sans-serif" font-size="9.5" font-weight="500" opacity="0.75">${lbl}</text>\n`;
    }
    for (let lat = startLat; lat <= endLat + 1e-6; lat += degStep) {
      const pt = geoProj.project(geoProj.minLon, lat);
      if (pt.y < vbY + 10 || pt.y > vbY + vbH - legendReserveH - 10) continue;
      const hemi = lat >= 0 ? "N" : "S";
      const lbl = `${Number(Math.abs(lat).toFixed(1))}°${hemi}`;
      svg += `    <line x1="${vbX}" y1="${pt.y}" x2="${vbX + vbW}" y2="${pt.y}" stroke="${gratColor}" stroke-width="0.7" stroke-dasharray="4 6" opacity="0.5" />\n`;
      svg += `    <text x="${vbX + 10}" y="${pt.y - 4}" fill="${gratLabelColor}" font-family="Inter, system-ui, sans-serif" font-size="9.5" font-weight="500" opacity="0.75">${lbl}</text>\n`;
    }
    if (options?.geoBackdropPaths && options.geoBackdropPaths.length > 0) {
      const outlineStroke = isLight ? "#64748b" : "#475569";
      for (const ring of options.geoBackdropPaths) {
        if (ring.length < 2) continue;
        const ptsStr = ring
          .map(([lon, lat]) => {
            const p = geoProj!.project(lon, lat);
            return `${p.x},${p.y}`;
          })
          .join(" ");
        svg += `    <polyline points="${ptsStr}" fill="none" stroke="${outlineStroke}" stroke-width="1.4" opacity="0.45" />\n`;
      }
    }
    svg += `  </g>\n`;
    if (geoBasemapRender?.layerSvg) {
      svg += geoBasemapRender.layerSvg;
    }
  }

  if (contourStyle === "contour" && contourBusPoints.length > 0) {
    svg += renderVoltageContourSvg(
      contourBusPoints,
      { minX: vbX, minY: vbY, width: vbW, height: vbH - legendReserveH },
      {
        isLight,
        clipPathId: geoBasemapRender?.hasLandClip ? "sld-geo-land-clip" : undefined,
      },
    );
  } else if (heatmapZones.length > 0) {
    const clipAttr = geoBasemapRender?.hasLandClip ? ` clip-path="url(#sld-geo-land-clip)"` : "";
    svg += `  <g id="sld-voltage-heatmap-layer" pointer-events="none"${clipAttr}>\n`;
    for (const hz of heatmapZones) {
      svg += `    <circle cx="${hz.cx.toFixed(1)}" cy="${hz.cy.toFixed(1)}" r="${hz.r}" fill="url(#${hz.id})" />\n`;
    }
    svg += `  </g>\n`;
  }

  // Helper to get center of a cell
  function getCellCenter(id: string): { x: number; y: number } | null {
    const cell = cellMap.get(id);
    if (!cell || cell.x === undefined || cell.y === undefined) return null;
    return {
      x: cell.x + (cell.width ?? 80) / 2,
      y: cell.y + (cell.height ?? 20) / 2,
    };
  }

  // 1. Draw Edges / Lines layer (behind nodes)
  svg += `  <g id="sld-edges-layer">\n`;
  for (const cell of diag.cells) {
    if (cell.shape === "edge" && cell.source && cell.target) {
      const srcId = typeof cell.source === "object" && "cell" in cell.source ? cell.source.cell : null;
      const tgtId = typeof cell.target === "object" && "cell" in cell.target ? cell.target.cell : null;
      if (!srcId || !tgtId) continue;

      const p1 = getCellCenter(srcId);
      const p2 = getCellCenter(tgtId);
      if (!p1 || !p2) continue;

      const stroke = (cell.attrs?.["line"]?.["stroke"] as string | undefined) ?? "#0891b2";
      const strokeWidth = (cell.attrs?.["line"]?.["strokeWidth"] as number | undefined) ?? 2;
      const rawDash = cell.attrs?.["line"]?.["strokeDasharray"] as string | undefined;
      const strokeDash = rawDash ? `stroke-dasharray="${rawDash}"` : "";

      if (cell.id.startsWith("wire_")) {
        svg += `    <line id="${cell.id}" x1="${p1.x}" y1="${p1.y}" x2="${p2.x}" y2="${p2.y}" stroke="${stroke}" stroke-width="${strokeWidth}" opacity="0.75" />\n`;
      } else if (cell.id.startsWith("xfmr_")) {
        const dx = p2.x - p1.x;
        const dy = p2.y - p1.y;
        const len = Math.hypot(dx, dy) || 1;
        const ux = dx / len;
        const uy = dy / len;
        const nx = -uy;
        const ny = ux;

        const midX = (p1.x + p2.x) / 2;
        const midY = (p1.y + p2.y) / 2;
        const coilOffset = 7.5;
        const coilR = 9;
        const c1x = (midX - ux * coilOffset).toFixed(1);
        const c1y = (midY - uy * coilOffset).toFixed(1);
        const c2x = (midX + ux * coilOffset).toFixed(1);
        const c2y = (midY + uy * coilOffset).toFixed(1);

        const fromBus = cell.data?.["fromBus"] as number | undefined;
        const toBus = cell.data?.["toBus"] as number | undefined;
        const ckt = String(cell.data?.["ckt"] ?? "1").trim();
        const inService = cell.data?.["inService"] !== false;
        const fromBaseKv = (cell.data?.["fromBaseKv"] as number | undefined) ?? 0;
        const toBaseKv = (cell.data?.["toBaseKv"] as number | undefined) ?? 0;
        const windv1 = (cell.data?.["windv1"] as number | undefined) ?? 1.0;
        const c1Stroke = inService && fromBaseKv > 0 ? getVoltageColor(fromBaseKv) : stroke;
        const c2Stroke = inService && toBaseKv > 0 ? getVoltageColor(toBaseKv) : stroke;
        const lineNum =
          fromBus !== undefined && toBus !== undefined ? xfmrLineMap.get(`${fromBus}_${toBus}_${ckt}`) : undefined;
        const lineAttr = lineNum ? ` data-line="${lineNum}"` : "";
        const busAttrs =
          fromBus !== undefined && toBus !== undefined
            ? ` data-from-bus="${fromBus}" data-to-bus="${toBus}" data-ckt="${escapeXml(ckt)}" data-in-service="${inService ? "1" : "0"}"`
            : "";

        svg += `    <g id="${cell.id}" class="sld-edge xfmr-line" data-entity-id="${cell.id}" data-entity-kind="transformer" data-edge="${cell.id}"${busAttrs}${lineAttr}${inService ? "" : ' opacity="0.58"'}>\n`;
        svg += `      <title>${escapeXml(cell.label ?? cell.id)} (Click to inspect · Shift+Click to ${inService ? "trip" : "restore"})</title>\n`;
        svg += `      <line x1="${p1.x}" y1="${p1.y}" x2="${p2.x}" y2="${p2.y}" stroke="${stroke}" stroke-width="${strokeWidth}" ${strokeDash} />\n`;
        if (showBreakers) {
          const stub1 = computeBusStubPoint(cellMap.get(srcId), p2, 10);
          const stub2 = computeBusStubPoint(cellMap.get(tgtId), p1, 10);
          if (stub1) svg += renderBreakerSquareSvg(stub1.x, stub1.y, stub1.ux, stub1.uy, inService, c1Stroke, pal.bg);
          if (stub2) svg += renderBreakerSquareSvg(stub2.x, stub2.y, stub2.ux, stub2.uy, inService, c2Stroke, pal.bg);
        }
        // Mask behind transformer windings matching canvas background
        svg += `      <circle cx="${c1x}" cy="${c1y}" r="${coilR + 1.5}" fill="${pal.bg}" />\n`;
        svg += `      <circle cx="${c2x}" cy="${c2y}" r="${coilR + 1.5}" fill="${pal.bg}" />\n`;
        svg += `      <circle cx="${c1x}" cy="${c1y}" r="${coilR}" fill="none" stroke="${c1Stroke}" stroke-width="2.1" />\n`;
        svg += `      <circle cx="${c2x}" cy="${c2y}" r="${coilR}" fill="none" stroke="${c2Stroke}" stroke-width="2.1" />\n`;
        if (Math.abs(windv1 - 1.0) > 1e-3) {
          // IEEE variable tap-changer diagonal arrow across primary winding
          const cx1 = Number(c1x);
          const cy1 = Number(c1y);
          const ax0 = (cx1 - 10).toFixed(1);
          const ay0 = (cy1 + 10).toFixed(1);
          const ax1 = (cx1 + 10).toFixed(1);
          const ay1 = (cy1 - 10).toFixed(1);
          svg += `      <line x1="${ax0}" y1="${ay0}" x2="${ax1}" y2="${ay1}" stroke="${c1Stroke}" stroke-width="1.5" stroke-linecap="round" />\n`;
          svg += `      <polygon points="${ax1},${ay1} ${(cx1 + 5.5).toFixed(1)},${(cy1 - 9.5).toFixed(1)} ${(cx1 + 9.5).toFixed(1)},${(cy1 - 5.5).toFixed(1)}" fill="${c1Stroke}" />\n`;
        }
        if (cell.label) {
          const safeLabel = escapeXml(cell.label);
          const pillW = Math.max(76, cell.label.length * 5.6 + 14);
          const pillH = 16;
          const pos = placeNonCollidingPill([p1, p2], pillW, pillH, nx, ny);
          svg += `      <rect x="${(pos.x - pillW / 2).toFixed(1)}" y="${(pos.y - pillH / 2).toFixed(1)}" width="${pillW.toFixed(1)}" height="${pillH}" rx="4" fill="${pal.pillBg}" stroke="${stroke}" stroke-width="1" opacity="0.96" />\n`;
          svg += `      <text x="${pos.x.toFixed(1)}" y="${(pos.y + 3).toFixed(1)}" text-anchor="middle" class="xfmr-text">${safeLabel}</text>\n`;
        }
        svg += `    </g>\n`;
      } else {
        // Transmission branch line (or HVDC link)
        const parallelCount = (cell.data?.["parallelCount"] as number | undefined) ?? 1;
        const parallelIndex = (cell.data?.["parallelIndex"] as number | undefined) ?? 0;
        const dx = p2.x - p1.x;
        const dy = p2.y - p1.y;
        const len = Math.hypot(dx, dy) || 1;
        const ux = dx / len;
        const uy = dy / len;
        const nx = -uy;
        const ny = ux;

        const offsetDist = parallelCount > 1 ? (parallelIndex - (parallelCount - 1) / 2) * 18 : 0;
        const x1 = p1.x + nx * offsetDist;
        const y1 = p1.y + ny * offsetDist;
        const x2 = p2.x + nx * offsetDist;
        const y2 = p2.y + ny * offsetDist;

        const hasVertices = Array.isArray(cell.vertices) && cell.vertices.length > 0;
        const polyPts: Array<{ x: number; y: number }> = hasVertices
          ? [{ x: x1, y: y1 }, ...cell.vertices!, { x: x2, y: y2 }]
          : [
              { x: x1, y: y1 },
              { x: x2, y: y2 },
            ];

        const midIdx = Math.floor(polyPts.length / 2);
        const segA = polyPts[Math.max(0, midIdx - 1)]!;
        const segB = polyPts[Math.min(polyPts.length - 1, midIdx)]!;
        const sdx = segB.x - segA.x;
        const sdy = segB.y - segA.y;
        const slen = Math.hypot(sdx, sdy) || 1;
        const sux = sdx / slen;
        const suy = sdy / slen;

        const midX = (segA.x + segB.x) / 2;
        const midY = (segA.y + segB.y) / 2;

        // Flow direction arrows along line (active P solid + reactive Q hollow)
        const inService = cell.data?.["inService"] !== false;
        const pFrom = cell.data?.["pFrom"] as number | undefined;
        const qFrom = cell.data?.["qFrom"] as number | undefined;
        const dirSign = pFrom !== undefined && pFrom < 0 ? -1 : 1;
        const loadingPct = (cell.data?.["loadingPct"] as number | undefined) ?? 0;
        const showPie = inService && showLoadingPies && loadingPct > 0 && slen > 68;
        const arrowOffset = showPie ? Math.min(34, Math.max(22, slen * 0.25)) : Math.min(32, slen * 0.25);
        const arrowX = midX + sux * arrowOffset * dirSign;
        const arrowY = midY + suy * arrowOffset * dirSign;
        const angleDeg = (Math.atan2(suy * dirSign, sux * dirSign) * 180) / Math.PI;

        const fromBus = cell.data?.["fromBus"] as number | undefined;
        const toBus = cell.data?.["toBus"] as number | undefined;
        const ckt = String(cell.data?.["ckt"] ?? "1").trim();
        const lineNum =
          fromBus !== undefined && toBus !== undefined
            ? (branchLineMap.get(`${fromBus}_${toBus}_${ckt}`) ?? branchLineMap.get(`${toBus}_${fromBus}_${ckt}`))
            : undefined;
        const lineAttr = lineNum ? ` data-line="${lineNum}"` : "";
        const busAttrs =
          fromBus !== undefined && toBus !== undefined
            ? ` data-from-bus="${fromBus}" data-to-bus="${toBus}" data-ckt="${escapeXml(ckt)}" data-in-service="${inService ? "1" : "0"}"`
            : "";

        const flowColor = loadingPct >= 100 ? "#ef4444" : loadingPct >= 80 ? "#fbbf24" : "#4ade80";
        const hasFlow = inService && pFrom !== undefined && Math.abs(pFrom) > 0.5;

        svg += `    <g id="${cell.id}" class="sld-edge branch-line" data-entity-id="${cell.id}" data-entity-kind="branch" data-edge="${cell.id}"${busAttrs}${lineAttr}${inService ? "" : ' opacity="0.58"'}>\n`;
        svg += `      <title>${escapeXml(cell.label ?? cell.id)} (Click to inspect · Shift+Click to ${inService ? "trip" : "restore"})</title>\n`;
        if (hasVertices) {
          const ptsStr = polyPts.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" ");
          svg += `      <polyline class="edge-main" data-edge="${cell.id}" points="${ptsStr}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linejoin="round" ${strokeDash} />\n`;
          if (animateFlows && hasFlow) {
            const animName = dirSign >= 0 ? "sld-flow-forward" : "sld-flow-reverse";
            const durSec = Math.max(0.6, Math.min(3.0, 220 / Math.max(25, Math.abs(pFrom!)))).toFixed(2);
            svg += `      <polyline class="flow-anim" points="${ptsStr}" fill="none" stroke="${flowColor}" stroke-width="${Math.max(2, strokeWidth - 0.3).toFixed(1)}" stroke-dasharray="6 22" opacity="0.88" style="animation:${animName} ${durSec}s linear infinite;" />\n`;
          }
        } else {
          svg += `      <line class="edge-main" data-edge="${cell.id}" x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${stroke}" stroke-width="${strokeWidth}" ${strokeDash} />\n`;
          if (animateFlows && hasFlow) {
            const animName = dirSign >= 0 ? "sld-flow-forward" : "sld-flow-reverse";
            const durSec = Math.max(0.6, Math.min(3.0, 220 / Math.max(25, Math.abs(pFrom!)))).toFixed(2);
            svg += `      <line class="flow-anim" x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${flowColor}" stroke-width="${Math.max(2, strokeWidth - 0.3).toFixed(1)}" stroke-dasharray="6 22" opacity="0.88" style="animation:${animName} ${durSec}s linear infinite;" />\n`;
          }
        }
        if (showBreakers && !cell.id.startsWith("hvdc_") && !cell.id.startsWith("vscdc_")) {
          const firstTarget = polyPts[1] ?? { x: x2, y: y2 };
          const lastTarget = polyPts[polyPts.length - 2] ?? { x: x1, y: y1 };
          const stub1 = computeBusStubPoint(cellMap.get(srcId), firstTarget, 10);
          const stub2 = computeBusStubPoint(cellMap.get(tgtId), lastTarget, 10);
          if (stub1) svg += renderBreakerSquareSvg(stub1.x, stub1.y, stub1.ux, stub1.uy, inService, stroke, pal.bg);
          if (stub2) svg += renderBreakerSquareSvg(stub2.x, stub2.y, stub2.ux, stub2.uy, inService, stroke, pal.bg);
        }
        // Thermal loading pie gauge at midpoint (reserve bounding box before label placement)
        if (showPie) {
          insertOccupiedBox({ x: midX - 12, y: midY - 12, w: 24, h: 24 });
          svg += renderLoadingPieSvg(midX, midY, loadingPct, isLight);
        }
        // Directional flow chevrons: solid P + hollow Q
        if (inService && slen > 90) {
          const chevronFill = hasFlow ? flowColor : stroke;
          svg += `      <polygon points="-5,-3.5 5,0 -5,3.5" fill="${chevronFill}" transform="translate(${arrowX.toFixed(1)},${arrowY.toFixed(1)}) rotate(${angleDeg.toFixed(1)})" opacity="0.95" />\n`;
          if (qFrom !== undefined && Math.abs(qFrom) > 1.0 && slen > 118) {
            const qSign = qFrom < 0 ? -1 : 1;
            const qDist = showPie ? Math.min(48, Math.max(36, slen * 0.33)) : Math.min(46, slen * 0.33);
            const qx = midX - sux * qDist * dirSign;
            const qy = midY - suy * qDist * dirSign;
            const qAngleDeg = (Math.atan2(suy * qSign, sux * qSign) * 180) / Math.PI;
            svg += `      <polygon points="-4.5,-3.2 4.5,0 -4.5,3.2" fill="${pal.bg}" stroke="#38bdf8" stroke-width="1.4" transform="translate(${qx.toFixed(1)},${qy.toFixed(1)}) rotate(${qAngleDeg.toFixed(1)})" opacity="0.92" />\n`;
          }
        }
        if (cell.label) {
          const safeLabel = escapeXml(cell.label);
          const pillW = Math.max(78, cell.label.length * 5.4 + 14);
          const pillH = 16;
          const pos = placeNonCollidingPill(polyPts, pillW, pillH, -suy, sux);
          svg += `      <rect x="${(pos.x - pillW / 2).toFixed(1)}" y="${(pos.y - pillH / 2).toFixed(1)}" width="${pillW.toFixed(1)}" height="${pillH}" rx="4" fill="${pal.pillBg}" stroke="${stroke}" stroke-width="1" opacity="0.96" />\n`;
          svg += `      <text x="${pos.x.toFixed(1)}" y="${(pos.y + 3).toFixed(1)}" text-anchor="middle" class="edge-text">${safeLabel}</text>\n`;
        }
        svg += `    </g>\n`;
      }
    }
  }
  svg += `  </g>\n`;

  // 2. Draw Nodes layer (on top of edges)
  svg += `  <g id="sld-nodes-layer">\n`;
  for (const cell of diag.cells) {
    if (cell.x !== undefined && cell.y !== undefined) {
      const w = cell.width ?? 80;
      const h = cell.height ?? 20;

      if (cell.shape === "circle" || cell.id.startsWith("gen_")) {
        // Generator / IBR / Synchronous Condenser node (IEEE circle + glyph)
        const cx = cell.x + w / 2;
        const cy = cell.y + h / 2;
        const r = cell.shape === "circle" ? w / 2 : 18;
        const genKind = (cell.data?.["genKind"] as PsseGenKind | undefined) ?? "sync";
        const stroke = (cell.attrs?.["body"]?.["stroke"] as string | undefined) ?? "#10b981";
        const busNumber = cell.data?.["busNumber"] as number | undefined;
        const genId = String(cell.data?.["generatorId"] ?? "1").trim();
        const lineNum = busNumber !== undefined ? genLineMap.get(`${busNumber}_${genId}`) : undefined;
        const lineAttr = lineNum ? ` data-line="${lineNum}"` : "";

        svg += `    <g id="${cell.id}" class="sld-node gen-node" data-entity-id="${cell.id}" data-entity-kind="generator" data-gen-kind="${genKind}"${lineAttr}>\n`;
        svg += `      <circle class="gen-ring" cx="${cx}" cy="${cy}" r="${r}" fill="${pal.nodeBg}" stroke="${stroke}" stroke-width="2.2" />\n`;

        if (genKind === "wind") {
          svg += `      <circle cx="${cx}" cy="${cy - 2}" r="2.2" fill="${stroke}" />\n`;
          svg += `      <path d="M ${cx} ${cy - 2} L ${cx} ${cy - 12} M ${cx} ${cy - 2} L ${cx - 9} ${cy + 4} M ${cx} ${cy - 2} L ${cx + 9} ${cy + 4}" stroke="${stroke}" stroke-width="1.8" stroke-linecap="round" />\n`;
          svg += `      <path d="M ${cx - 7} ${cy + 11} Q ${cx - 3.5} ${cy + 7}, ${cx} ${cy + 11} T ${cx + 7} ${cy + 11}" fill="none" stroke="${stroke}" stroke-width="1.5" />\n`;
        } else if (genKind === "solar") {
          svg += `      <rect x="${cx - 9}" y="${cy - 10}" width="18" height="11" rx="1.5" fill="none" stroke="${stroke}" stroke-width="1.5" />\n`;
          svg += `      <line x1="${cx - 9}" y1="${cy - 4.5}" x2="${cx + 9}" y2="${cy - 4.5}" stroke="${stroke}" stroke-width="1" />\n`;
          svg += `      <line x1="${cx - 3}" y1="${cy - 10}" x2="${cx - 3}" y2="${cy + 1}" stroke="${stroke}" stroke-width="1" />\n`;
          svg += `      <line x1="${cx + 3}" y1="${cy - 10}" x2="${cx + 3}" y2="${cy + 1}" stroke="${stroke}" stroke-width="1" />\n`;
          svg += `      <path d="M ${cx - 7} ${cy + 9} Q ${cx - 3.5} ${cy + 5}, ${cx} ${cy + 9} T ${cx + 7} ${cy + 9}" fill="none" stroke="${stroke}" stroke-width="1.5" />\n`;
        } else if (genKind === "condenser") {
          svg += `      <text x="${cx}" y="${cy - 1}" text-anchor="middle" class="gen-text" style="fill:${stroke};font-size:9.5px;">SC</text>\n`;
          svg += `      <path d="M ${cx - 8} ${cy + 7} Q ${cx - 4} ${cy + 3}, ${cx} ${cy + 7} T ${cx + 8} ${cy + 7}" fill="none" stroke="${stroke}" stroke-width="1.6" />\n`;
        } else {
          // Standard Synchronous Generator (crisp IEEE AC sine wave)
          svg += `      <path d="M ${cx - 9} ${cy} Q ${cx - 4.5} ${cy - 7}, ${cx} ${cy} T ${cx + 9} ${cy}" fill="none" stroke="${stroke}" stroke-width="2" stroke-linecap="round" />\n`;
        }

        // Generator callout badge above the circle
        if (cell.label) {
          const lines = cell.label.split("\n");
          const line0 = escapeXml(lines[0] ?? "");
          const line1 = lines[1] ? escapeXml(lines[1]) : "";
          const badgeH = line1 ? 26 : 15;
          const badgeW = Math.max(82, Math.max(lines[0]?.length ?? 0, lines[1]?.length ?? 0) * 5.5 + 14);
          const badgeY = cy - r - badgeH - 5;
          svg += `      <rect x="${(cx - badgeW / 2).toFixed(1)}" y="${badgeY.toFixed(1)}" width="${badgeW.toFixed(1)}" height="${badgeH}" rx="4" fill="${pal.pillBg}" stroke="${stroke}" stroke-width="1" opacity="0.96" />\n`;
          svg += `      <text x="${cx}" y="${(badgeY + 10.5).toFixed(1)}" text-anchor="middle" class="gen-text" style="fill:${genKind === "condenser" ? pal.genCondenser : pal.genText};">${line0}</text>\n`;
          if (line1) {
            svg += `      <text x="${cx}" y="${(badgeY + 21.5).toFixed(1)}" text-anchor="middle" class="gen-text" style="fill:${pal.genSubtext};font-weight:500;font-size:8.5px;">${line1}</text>\n`;
          }
        }
        svg += `    </g>\n`;
      } else if (cell.id.startsWith("load_")) {
        const stroke = (cell.attrs?.["body"]?.["stroke"] as string | undefined) ?? "#f59e0b";
        svg += `    <g id="${cell.id}" class="sld-node load-node" data-entity-id="${cell.id}" data-entity-kind="load">\n`;
        svg += `      <rect class="node-body" x="${cell.x}" y="${cell.y}" width="${w}" height="${h}" rx="4" fill="${pal.nodeBg}" stroke="${stroke}" stroke-width="1.6" />\n`;
        if (cell.label) {
          const lines = cell.label.split("\n");
          let lineY = cell.y + 11.5;
          for (const l of lines) {
            svg += `      <text x="${cell.x + w / 2}" y="${lineY}" text-anchor="middle" class="load-text">${escapeXml(l)}</text>\n`;
            lineY += 11;
          }
        }
        svg += `    </g>\n`;
      } else if (cell.id.startsWith("shunt_") || cell.id.startsWith("swshunt_")) {
        const stroke = (cell.attrs?.["body"]?.["stroke"] as string | undefined) ?? "#06b6d4";
        const cx = cell.x + w / 2;
        svg += `    <g id="${cell.id}" class="sld-node shunt-node" data-entity-id="${cell.id}" data-entity-kind="shunt">\n`;
        svg += `      <line x1="${cx - 8}" y1="${cell.y - 5}" x2="${cx + 8}" y2="${cell.y - 5}" stroke="${stroke}" stroke-width="2" />\n`;
        svg += `      <line x1="${cx - 8}" y1="${cell.y - 2}" x2="${cx + 8}" y2="${cell.y - 2}" stroke="${stroke}" stroke-width="2" />\n`;
        svg += `      <rect class="node-body" x="${cell.x}" y="${cell.y}" width="${w}" height="${h}" rx="4" fill="${pal.nodeBg}" stroke="${stroke}" stroke-width="1.6" />\n`;
        if (cell.label) {
          const lines = cell.label.split("\n");
          let lineY = cell.y + 11.5;
          for (const l of lines) {
            svg += `      <text x="${cx}" y="${lineY}" text-anchor="middle" class="shunt-text">${escapeXml(l)}</text>\n`;
            lineY += 11;
          }
        }
        svg += `    </g>\n`;
      } else if (
        cell.id.startsWith("hvdc_rec_") ||
        cell.id.startsWith("hvdc_inv_") ||
        cell.id.startsWith("vscdc_rec_") ||
        cell.id.startsWith("vscdc_inv_")
      ) {
        const stroke = (cell.attrs?.["body"]?.["stroke"] as string | undefined) ?? "#a855f7";
        const role =
          (cell.data?.["converterRole"] as "REC" | "INV" | undefined) ?? (cell.id.includes("_rec_") ? "REC" : "INV");
        const dcType =
          (cell.data?.["dcType"] as "LCC" | "VSC" | undefined) ?? (cell.id.startsWith("vscdc_") ? "VSC" : "LCC");
        const isRec = role === "REC";

        // Converter station block with embedded IEEE AC/DC converter valve bridge glyph
        const ix = cell.x + 6;
        const iy = cell.y + (h - 26) / 2;
        const acX = isRec ? ix + 6.5 : ix + 19.5;
        const acY = isRec ? iy + 8 : iy + 19.5;
        const dcX = isRec ? ix + 19 : ix + 6.5;
        const dcY = isRec ? iy + 19 : iy + 7.5;
        const textCenterX = cell.x + 34 + (w - 36) / 2;

        svg += `    <g id="${cell.id}" class="sld-node hvdc-converter-node" data-entity-id="${cell.id}" data-entity-kind="hvdc-converter" data-converter-role="${role}" data-dc-type="${dcType}">\n`;
        svg += `      <rect class="node-body" x="${cell.x}" y="${cell.y}" width="${w}" height="${h}" rx="5" fill="${pal.nodeBg}" stroke="${stroke}" stroke-width="2.1" />\n`;
        // IEEE Converter Valve Bridge Icon
        svg += `      <g class="hvdc-valve-icon">\n`;
        svg += `        <rect x="${ix}" y="${iy}" width="26" height="26" rx="3" fill="${pal.busBg}" stroke="${stroke}" stroke-width="1.4" />\n`;
        svg += `        <line x1="${ix + 1.5}" y1="${iy + 24.5}" x2="${ix + 24.5}" y2="${iy + 1.5}" stroke="${stroke}" stroke-width="1" opacity="0.55" />\n`;
        svg += `        <path d="M ${acX - 3.2} ${acY} Q ${acX - 1.6} ${acY - 2.8}, ${acX} ${acY} T ${acX + 3.2} ${acY}" fill="none" stroke="${stroke}" stroke-width="1.3" stroke-linecap="round" />\n`;
        svg += `        <line x1="${dcX - 3}" y1="${dcY - 1.4}" x2="${dcX + 3}" y2="${dcY - 1.4}" stroke="${stroke}" stroke-width="1.3" />\n`;
        svg += `        <line x1="${dcX - 3}" y1="${dcY + 1.4}" x2="${dcX + 3}" y2="${dcY + 1.4}" stroke="${stroke}" stroke-width="1.3" stroke-dasharray="2 1.2" />\n`;
        svg += `        <polygon points="${ix + 10},${iy + 10} ${ix + 16},${iy + 13} ${ix + 10},${iy + 16}" fill="${stroke}" opacity="0.92" />\n`;
        svg += `        <line x1="${ix + 16}" y1="${iy + 10}" x2="${ix + 16}" y2="${iy + 16}" stroke="${stroke}" stroke-width="1.4" />\n`;
        if (dcType === "VSC") {
          svg += `        <line x1="${ix + 18.5}" y1="${iy + 10}" x2="${ix + 18.5}" y2="${iy + 16}" stroke="${stroke}" stroke-width="1.2" />\n`;
        } else {
          svg += `        <line x1="${ix + 16}" y1="${iy + 14.5}" x2="${ix + 19}" y2="${iy + 17.2}" stroke="${stroke}" stroke-width="1.2" />\n`;
        }
        svg += `      </g>\n`;
        if (cell.label) {
          const lines = cell.label.split("\n");
          if (lines[0]) {
            svg += `      <text x="${textCenterX.toFixed(1)}" y="${(cell.y + 18).toFixed(1)}" text-anchor="middle" class="hvdc-text">${escapeXml(lines[0])}</text>\n`;
          }
          if (lines[1]) {
            svg += `      <text x="${textCenterX.toFixed(1)}" y="${(cell.y + 31).toFixed(1)}" text-anchor="middle" class="hvdc-subtext">${escapeXml(lines[1])}</text>\n`;
          }
        }
        svg += `    </g>\n`;
      } else {
        // Substation Busbar Node
        const stroke = (cell.attrs?.["body"]?.["stroke"] as string | undefined) ?? "#0891b2";
        const voltageColor = (cell.data?.["voltageColor"] as string | undefined) ?? stroke;
        const fill = isLight ? pal.busBg : ((cell.attrs?.["body"]?.["fill"] as string | undefined) ?? pal.busBg);
        const busNum = Number(cell.data?.["busNumber"] ?? cell.id.replace("bus_", ""));
        const voltageStatus = (cell.data?.["voltageStatus"] as string | undefined) ?? "normal";
        const isVertical = cell.data?.["orientation"] === 90;
        const lineNum = Number.isFinite(busNum) ? busLineMap.get(busNum) : undefined;
        const lineAttr = lineNum ? ` data-line="${lineNum}"` : "";

        svg += `    <g id="${cell.id}" class="sld-node bus-node" data-entity-id="${cell.id}" data-entity-kind="bus" data-bus="${busNum}"${isVertical ? ' data-orient="90"' : ""}${lineAttr}>\n`;
        svg += `      <rect class="node-body" x="${cell.x}" y="${cell.y}" width="${w}" height="${h}" rx="5" fill="${fill}" stroke="${stroke}" stroke-width="2.2" />\n`;
        if (isVertical) {
          // Prominent vertical substation busbar conductor rail along left edge in nominal voltage color
          svg += `      <line x1="${cell.x + 3}" y1="${cell.y + 3}" x2="${cell.x + 3}" y2="${cell.y + h - 3}" stroke="${voltageColor}" stroke-width="3.5" stroke-linecap="round" />\n`;
        } else {
          // Prominent substation busbar conductor rail along top edge in nominal voltage color
          svg += `      <line x1="${cell.x + 3}" y1="${cell.y + 2}" x2="${cell.x + w - 3}" y2="${cell.y + 2}" stroke="${voltageColor}" stroke-width="3.5" stroke-linecap="round" />\n`;
        }
        if (voltageStatus === "warning" || voltageStatus === "violation") {
          const badgeColor = voltageStatus === "violation" ? "#ef4444" : "#f59e0b";
          svg += `      <circle cx="${cell.x + w - 9}" cy="${cell.y + 10}" r="3.5" fill="${badgeColor}" />\n`;
        }
        if (cell.label) {
          const lines = cell.label.split("\n");
          if (isVertical) {
            const cx = cell.x + w / 2;
            const cy = cell.y + h / 2;
            svg += `      <g transform="rotate(-90 ${cx} ${cy})">\n`;
            if (lines[0]) {
              svg += `        <text x="${cx}" y="${cy - (lines[1] ? 3 : -3)}" text-anchor="middle" class="bus-text">${escapeXml(lines[0])}</text>\n`;
            }
            if (lines[1]) {
              svg += `        <text x="${cx}" y="${cy + 11}" text-anchor="middle" class="bus-subtext">${escapeXml(lines[1])}</text>\n`;
            }
            svg += `      </g>\n`;
          } else {
            if (lines[0]) {
              svg += `      <text x="${cell.x + w / 2}" y="${cell.y + 15}" text-anchor="middle" class="bus-text">${escapeXml(lines[0])}</text>\n`;
            }
            if (lines[1]) {
              svg += `      <text x="${cell.x + w / 2}" y="${cell.y + 29}" text-anchor="middle" class="bus-subtext">${escapeXml(lines[1])}</text>\n`;
            }
          }
        }
        svg += `    </g>\n`;
      }
    }
  }
  svg += `  </g>\n`;

  if (showLegend) {
    const pfHud = powerflow ?? c.powerflow;
    const sumGen =
      pfHud?.totalGenMw ?? (c.generators ?? []).filter((g) => g.stat !== 0).reduce((acc, g) => acc + (g.pg ?? 0), 0);
    const sumLoad =
      pfHud?.totalLoadMw ?? (c.loads ?? []).filter((l) => l.status === 1).reduce((acc, l) => acc + (l.pl ?? 0), 0);
    let sumLoss = pfHud?.totalLossMw;
    if (sumLoss === undefined && pfHud?.branches) {
      sumLoss = pfHud.branches.reduce((acc, br) => acc + (br.pLoss ?? br.lossMw ?? 0), 0);
    }

    let vMin = Infinity;
    let vMax = -Infinity;
    for (const cell of diag.cells) {
      if (cell.data?.["busNumber"] === undefined) continue;
      const vm = cell.data?.["vm"] as number | undefined;
      if (vm !== undefined && Number.isFinite(vm) && vm > 0) {
        if (vm < vMin) vMin = vm;
        if (vm > vMax) vMax = vm;
      }
    }
    const vRangeStr = Number.isFinite(vMin) && Number.isFinite(vMax) ? `${vMin.toFixed(3)}–${vMax.toFixed(3)} pu` : "—";
    const pfStatusStr = pfHud
      ? pfHud.converged
        ? `AC-PF OK${pfHud.iterations ? ` (${pfHud.iterations} it)` : ""}`
        : "AC-PF DIVERGED"
      : `${rawBuses.length} Buses`;
    const pfStatusColor = pfHud ? (pfHud.converged ? "#10b981" : "#ef4444") : "#38bdf8";

    // Distinct nominal kV tiers present in this case
    const kvTierMap = new Map<string, { label: string; color: string; kv: number }>();
    for (const b of rawBuses) {
      const lbl = formatKv(b.baseKv);
      if (!kvTierMap.has(lbl)) {
        kvTierMap.set(lbl, { label: lbl, color: getVoltageColor(b.baseKv), kv: b.baseKv });
      }
    }
    const kvTiers = Array.from(kvTierMap.values())
      .sort((a, b) => b.kv - a.kv)
      .slice(0, 5);

    const hudW = Math.max(480, Math.min(vbW - 32, 920));
    const hudH = 50;
    const hudX = vbX + Math.round((vbW - hudW) / 2);
    const hudY = vbY + vbH - hudH - 10;
    const hudBg = isLight ? "rgba(255,255,255,0.94)" : "rgba(15,23,42,0.92)";
    const hudBorder = isLight ? "#cbd5e1" : "#334155";
    const hudMuted = isLight ? "#475569" : "#94a3b8";
    const hudStrong = isLight ? "#0f172a" : "#f8fafc";

    const lossPart = sumLoss !== undefined ? `  ·  Loss ${sumLoss.toFixed(1)} MW` : "";
    const kpiLine = `Gen ${sumGen.toFixed(1)} MW  ·  Load ${sumLoad.toFixed(1)} MW${lossPart}  ·  |V| ${vRangeStr}`;

    svg += `  <g id="sld-hud-legend" pointer-events="none">\n`;
    svg += `    <rect x="${hudX}" y="${hudY}" width="${hudW}" height="${hudH}" rx="8" fill="${hudBg}" stroke="${hudBorder}" stroke-width="1.2" />\n`;
    // Status dot + AC-PF status + KPI summary row
    svg += `    <circle cx="${hudX + 14}" cy="${hudY + 16}" r="3.8" fill="${pfStatusColor}" />\n`;
    svg += `    <text x="${hudX + 24}" y="${hudY + 19.5}" class="hud-text" fill="${pfStatusColor}" font-size="9.5" font-weight="700">${escapeXml(pfStatusStr)}</text>\n`;
    svg += `    <text x="${hudX + hudW - 14}" y="${hudY + 19.5}" text-anchor="end" class="hud-text" fill="${hudStrong}" font-size="9.5" font-weight="600">${escapeXml(kpiLine)}</text>\n`;

    // Bottom legend row: kV swatches + loading thermal bands + P/Q chevrons
    let lx = hudX + 14;
    const ly = hudY + 37;
    for (const tier of kvTiers) {
      svg += `    <rect x="${lx}" y="${ly - 7}" width="10" height="4.5" rx="1.5" fill="${tier.color}" />\n`;
      svg += `    <text x="${lx + 14}" y="${ly - 2.5}" class="hud-text" fill="${hudMuted}" font-size="8.5" font-weight="600">${escapeXml(tier.label)}</text>\n`;
      lx += 14 + tier.label.length * 5.2 + 12;
    }

    // Right-aligned thermal & P/Q legend
    const rx = hudX + hudW - 14;
    svg += `    <text x="${rx}" y="${ly - 2.5}" text-anchor="end" class="hud-text" fill="${hudMuted}" font-size="8.5" font-weight="600">▶ P (MW)   ▷ Q (Mvar)   ● &lt;80% / 80–99% / ≥100%</text>\n`;
    svg += `  </g>\n`;
  }

  svg += `</svg>\n`;
  return svg;
}

export const renderPsseSldSvg = renderPsseSvg;

export interface PsseDiagramUnderlay {
  coordinateSystem: CoordinateSystem;
  diagramBackground: X6Markup;
}

/**
 * Builds the `CoordinateSystem` and `X6Markup` underlay (`diagramBackground`) for the
 * interactive `@modelscript/canvas` diagram view so it displays the geographic basemap,
 * lat/lon graticule, voltage heatmap + isolines, and zoomed-out hub watermark labels
 * matching the standalone Inspector SLD.
 */
export function buildPsseDiagramUnderlay(
  c: PsseCaseLike,
  powerflow?: PssePowerFlowOverlay,
  options?: PsseViewportOptions,
  existingCells?: PsseDiagramCell[],
): PsseDiagramUnderlay | null {
  const cells = existingCells ?? buildPsseDiagram(c, powerflow, options).cells;
  if (cells.length === 0) return null;

  const rawBuses = c.buses instanceof Map ? Array.from(c.buses.values()) : Array.isArray(c.buses) ? c.buses : [];
  const geoProj = options?.layoutMode === "geographic" ? computePsseGeoProjection(c, rawBuses.length) : null;
  const activeBackdrop = geoProj
    ? (options?.geoBackdrop ??
      resolveDefaultGeoBackdrop(geoProj.minLon, geoProj.maxLon, geoProj.minLat, geoProj.maxLat))
    : null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const cell of cells) {
    if (cell.x === undefined || cell.y === undefined) continue;
    const w = cell.width ?? 80;
    const h = cell.height ?? 30;
    if (cell.x < minX) minX = cell.x;
    if (cell.y - 40 < minY) minY = cell.y - 40;
    if (cell.x + w > maxX) maxX = cell.x + w;
    if (cell.y + h > maxY) maxY = cell.y + h;
  }

  if (geoProj && activeBackdrop?.landPolygons) {
    for (const ring of activeBackdrop.landPolygons) {
      for (const [lon, lat] of ring) {
        const pt = geoProj.project(lon, lat);
        if (pt.x < minX) minX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y > maxY) maxY = pt.y;
      }
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;

  const pad = 120;
  const vbX = Math.round(minX - pad);
  const vbY = Math.round(minY - pad);
  const vbW = Math.max(400, Math.round(maxX - minX + 2 * pad));
  const vbH = Math.max(300, Math.round(maxY - minY + 2 * pad));

  const tx = (x: number): string => (x - vbX).toFixed(1);
  const ty = (y: number): string => (y - vbY).toFixed(1);

  const defsChildren: X6Markup[] = [];
  const layerChildren: X6Markup[] = [];

  // 1. Geographic graticule, landmass, waterways, and cities
  let hasLandClip = false;
  if (geoProj) {
    const maxSpan = Math.max(geoProj.spanLat, geoProj.spanLon);
    const degStep = maxSpan <= 2 ? 0.5 : maxSpan <= 6 ? 1 : maxSpan <= 15 ? 2 : maxSpan <= 35 ? 5 : 10;
    const startLon = Math.floor(geoProj.minLon / degStep) * degStep;
    const endLon = Math.ceil(geoProj.maxLon / degStep) * degStep;
    const startLat = Math.floor(geoProj.minLat / degStep) * degStep;
    const endLat = Math.ceil(geoProj.maxLat / degStep) * degStep;

    const gratChildren: X6Markup[] = [];
    for (let lon = startLon; lon <= endLon + 1e-6; lon += degStep) {
      const pt = geoProj.project(lon, geoProj.minLat);
      if (pt.x < vbX + 12 || pt.x > vbX + vbW - 12) continue;
      const hemi = lon >= 0 ? "E" : "W";
      gratChildren.push(
        {
          tagName: "line",
          attrs: {
            x1: tx(pt.x),
            y1: "0",
            x2: tx(pt.x),
            y2: String(vbH),
            stroke: "#94a3b8",
            "stroke-width": "0.8",
            "stroke-dasharray": "5 7",
            opacity: "0.45",
          },
        },
        {
          tagName: "text",
          textContent: `${Number(Math.abs(lon).toFixed(1))}°${hemi}`,
          attrs: {
            class: "ms-lod-always-visible",
            x: tx(pt.x + 8),
            y: "28",
            fill: "#64748b",
            "font-family": "Inter, system-ui, sans-serif",
            "font-size": "24",
            "font-weight": "600",
            opacity: "0.55",
          },
        },
      );
    }
    for (let lat = startLat; lat <= endLat + 1e-6; lat += degStep) {
      const pt = geoProj.project(geoProj.minLon, lat);
      if (pt.y < vbY + 12 || pt.y > vbY + vbH - 12) continue;
      const hemi = lat >= 0 ? "N" : "S";
      gratChildren.push(
        {
          tagName: "line",
          attrs: {
            x1: "0",
            y1: ty(pt.y),
            x2: String(vbW),
            y2: ty(pt.y),
            stroke: "#94a3b8",
            "stroke-width": "0.8",
            "stroke-dasharray": "5 7",
            opacity: "0.45",
          },
        },
        {
          tagName: "text",
          textContent: `${Number(Math.abs(lat).toFixed(1))}°${hemi}`,
          attrs: {
            class: "ms-lod-always-visible",
            x: "12",
            y: ty(pt.y - 8),
            fill: "#64748b",
            "font-family": "Inter, system-ui, sans-serif",
            "font-size": "24",
            "font-weight": "600",
            opacity: "0.55",
          },
        },
      );
    }
    if (gratChildren.length > 0) {
      layerChildren.push({
        tagName: "g",
        attrs: { id: "psse-canvas-graticule" },
        children: gratChildren,
      });
    }

    if (activeBackdrop) {
      const basemapChildren: X6Markup[] = [];
      const clipPolygons: X6Markup[] = [];

      for (const ring of activeBackdrop.landPolygons ?? []) {
        if (ring.length < 3) continue;
        const pts = ring
          .map(([lon, lat]) => {
            const p = geoProj.project(lon, lat);
            return `${tx(p.x)},${ty(p.y)}`;
          })
          .join(" ");
        clipPolygons.push({ tagName: "polygon", attrs: { points: pts } });
        basemapChildren.push({
          tagName: "polygon",
          attrs: {
            points: pts,
            fill: "#f1f5f9",
            "fill-opacity": "0.75",
            stroke: "#94a3b8",
            "stroke-width": "2",
            "stroke-linejoin": "round",
            opacity: "0.88",
          },
        });
      }

      if (clipPolygons.length > 0) {
        hasLandClip = true;
        defsChildren.push({
          tagName: "clipPath",
          attrs: { id: "psse-canvas-land-clip" },
          children: clipPolygons,
        });
      }

      for (const w of activeBackdrop.waterways ?? []) {
        if (w.path.length < 2) continue;
        const pts = w.path
          .map(([lon, lat]) => {
            const p = geoProj.project(lon, lat);
            return `${tx(p.x)},${ty(p.y)}`;
          })
          .join(" ");
        basemapChildren.push({
          tagName: "polyline",
          attrs: {
            points: pts,
            fill: "none",
            stroke: "#60a5fa",
            "stroke-width": "2.6",
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
            opacity: "0.42",
          },
        });
      }

      for (const city of activeBackdrop.cities ?? []) {
        const p = geoProj.project(city.lon, city.lat);
        basemapChildren.push(
          {
            tagName: "circle",
            attrs: {
              cx: tx(p.x),
              cy: ty(p.y),
              r: city.major ? "5" : "3",
              fill: "#64748b",
              opacity: "0.55",
            },
          },
          {
            tagName: "text",
            textContent: city.name,
            attrs: {
              ...(city.major ? { class: "ms-lod-always-visible" } : {}),
              x: tx(p.x + 8),
              y: ty(p.y + 5),
              fill: "#64748b",
              "font-family": "Inter, system-ui, sans-serif",
              "font-size": city.major ? "22" : "15",
              "font-weight": city.major ? "600" : "500",
              opacity: city.major ? "0.58" : "0.45",
            },
          },
        );
      }

      if (basemapChildren.length > 0) {
        layerChildren.push({
          tagName: "g",
          attrs: { id: "psse-canvas-basemap" },
          children: basemapChildren,
        });
      }
    }
  }

  // 2. Smooth voltage contour heatmap + isolines (when solved voltages exist)
  const contourPoints: VoltageContourBusPoint[] = [];
  const busMeta: Array<{
    busNum: number;
    cx: number;
    cy: number;
    y: number;
    name: string;
    baseKv: number;
    vm: number | undefined;
  }> = [];

  for (const cell of cells) {
    if (cell.x === undefined || cell.y === undefined) continue;
    const busNum = cell.data?.["busNumber"] as number | undefined;
    if (busNum === undefined) continue;
    const w = cell.width ?? 80;
    const h = cell.height ?? 30;
    const cx = cell.x + w / 2;
    const cy = cell.y + h / 2;
    const vm = typeof cell.data?.["vm"] === "number" && Number.isFinite(cell.data["vm"]) ? cell.data["vm"] : undefined;
    const baseKv = typeof cell.data?.["baseKv"] === "number" ? cell.data["baseKv"] : 0;
    const busName = typeof cell.data?.["busName"] === "string" ? cell.data["busName"].trim() : "";

    busMeta.push({
      busNum,
      cx,
      cy,
      y: cell.y,
      name: busName || `Bus ${busNum}`,
      baseKv,
      vm,
    });
    if (vm !== undefined && vm > 0) {
      contourPoints.push({ x: cx, y: cy, vm });
    }
  }

  const showHeatmap = options?.showVoltageHeatmap !== false && options?.voltageContourStyle !== "none";
  if (showHeatmap && contourPoints.length > 0) {
    const hmChildren: X6Markup[] = [];
    const blobRadius = Math.max(220, Math.round(Math.min(vbW, vbH) * 0.19));

    for (const pt of contourPoints) {
      const busEntry = busMeta.find((b) => b.cx === pt.x && b.cy === pt.y);
      const busId = busEntry?.busNum ?? Math.round(pt.x + pt.y);
      const gradId = `psse_bg_hm_${busId}`;
      let zoneColor = "#10b981";
      if (pt.vm < 0.92 || pt.vm > 1.08) {
        zoneColor = "#ef4444";
      } else if (pt.vm < 0.95 || pt.vm > 1.05) {
        zoneColor = "#f97316";
      } else if (pt.vm < 0.97 || pt.vm > 1.03) {
        zoneColor = "#f59e0b";
      }

      defsChildren.push({
        tagName: "radialGradient",
        attrs: { id: gradId, cx: "50%", cy: "50%", r: "50%" },
        children: [
          { tagName: "stop", attrs: { offset: "0%", "stop-color": zoneColor, "stop-opacity": "0.24" } },
          { tagName: "stop", attrs: { offset: "55%", "stop-color": zoneColor, "stop-opacity": "0.10" } },
          { tagName: "stop", attrs: { offset: "100%", "stop-color": zoneColor, "stop-opacity": "0" } },
        ],
      });
      hmChildren.push({
        tagName: "circle",
        attrs: {
          cx: tx(pt.x),
          cy: ty(pt.y),
          r: String(blobRadius),
          fill: `url(#${gradId})`,
        },
      });
    }

    const field = buildVoltageContourField(
      contourPoints.map((pt) => ({ x: pt.x - vbX, y: pt.y - vbY, vm: pt.vm })),
      { minX: 0, minY: 0, width: vbW, height: vbH },
    );
    if (field) {
      for (const iso of extractIsoContours(field)) {
        hmChildren.push({
          tagName: "path",
          attrs: {
            class: "psse-contour-isoline",
            d: iso.pathD,
            fill: "none",
            stroke: iso.color,
            "stroke-width": "2.2",
            "stroke-dasharray": "7 5",
            opacity: "0.65",
          },
        });
        if (iso.labelPos) {
          hmChildren.push({
            tagName: "text",
            textContent: `${iso.level.toFixed(2)} pu`,
            attrs: {
              class: "ms-lod-always-visible",
              x: iso.labelPos.x.toFixed(1),
              y: (iso.labelPos.y + 4).toFixed(1),
              "text-anchor": "middle",
              fill: iso.color,
              "font-family": "Inter, system-ui, sans-serif",
              "font-size": "22",
              "font-weight": "600",
              opacity: "0.88",
            },
          });
        }
      }
    }

    layerChildren.push({
      tagName: "g",
      attrs: {
        id: "psse-canvas-heatmap",
        ...(hasLandClip ? { "clip-path": "url(#psse-canvas-land-clip)" } : {}),
      },
      children: hmChildren,
    });
  }

  // 3. Large zoomed-out hub watermark labels for overview legibility
  const hubCandidates = [...busMeta].sort((a, b) => {
    if (b.baseKv !== a.baseKv) return b.baseKv - a.baseKv;
    return (b.vm ?? 0) - (a.vm ?? 0);
  });
  const selectedHubs: typeof busMeta = [];
  const minHubDist = Math.max(380, Math.min(vbW, vbH) * 0.16);
  for (const cand of hubCandidates) {
    if (selectedHubs.length >= 6) break;
    const tooClose = selectedHubs.some((h) => Math.hypot(h.cx - cand.cx, h.cy - cand.cy) < minHubDist);
    if (!tooClose) {
      selectedHubs.push(cand);
    }
  }

  if (selectedHubs.length > 0) {
    const hubChildren: X6Markup[] = selectedHubs.map((hub) => {
      const cleanName = hub.name.replace(/[_-]+/g, " ").trim();
      const kvStr = hub.baseKv > 0 ? ` · ${Math.round(hub.baseKv)} kV` : "";
      const vmStr = hub.vm !== undefined && hub.vm > 0 ? ` · ${hub.vm.toFixed(2)} pu` : "";
      return {
        tagName: "text",
        textContent: `${cleanName}${kvStr}${vmStr}`,
        attrs: {
          class: "ms-lod-always-visible",
          x: tx(hub.cx),
          y: ty(hub.y - 26),
          "text-anchor": "middle",
          fill: "#0f172a",
          "font-family": "Inter, system-ui, sans-serif",
          "font-size": "42",
          "font-weight": "700",
          "letter-spacing": "0.03em",
          opacity: "0.78",
        },
      };
    });
    layerChildren.push({
      tagName: "g",
      attrs: { id: "psse-canvas-hub-labels" },
      children: hubChildren,
    });
  }

  const rootChildren: X6Markup[] = [];
  if (defsChildren.length > 0) {
    rootChildren.push({ tagName: "defs", children: defsChildren });
  }
  rootChildren.push(...layerChildren);

  return {
    coordinateSystem: {
      x: vbX,
      y: vbY,
      width: vbW,
      height: vbH,
      boundsStyle: { visible: false },
      axesStyle: { visible: false },
    },
    diagramBackground: {
      tagName: "g",
      attrs: { id: "psse-diagram-underlay", "pointer-events": "none" },
      children: rootChildren,
    },
  };
}
