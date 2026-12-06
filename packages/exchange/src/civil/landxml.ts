// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * LandXML 1.2 Parser, Serializer, Validator, and Civil Geometry Evaluators
 * (TIN Surfaces, Horizontal/Vertical Alignments, and Storm/Sanitary Pipe Networks).
 */

import { LinearRTreeIndex, type SpatialBox } from "@modelscript/dsl";
import { escapeXml, extractFirstElementText, extractXmlElements } from "../biochem/xml-utils.js";

export interface LandXmlUnits {
  linearUnit: string;
  areaUnit?: string;
  volumeUnit?: string;
  angularUnit?: string;
}

export interface LandXmlTinPoint {
  id: number;
  northing: number;
  easting: number;
  elevation: number;
}

export interface LandXmlTinSurface {
  name: string;
  points: LandXmlTinPoint[];
  faces: [number, number, number][];
}

export type LandXmlCoordGeomElement =
  | {
      kind: "Line";
      start: [number, number];
      end: [number, number];
      length?: number;
      dir?: number;
    }
  | {
      kind: "Curve";
      rot: "cw" | "ccw";
      start: [number, number];
      end: [number, number];
      center: [number, number];
      radius: number;
      length?: number;
    }
  | {
      kind: "Spiral";
      rot: "cw" | "ccw";
      spiType: string;
      start: [number, number];
      end: [number, number];
      pi?: [number, number];
      radiusStart: number;
      radiusEnd: number;
      length: number;
    };

export interface LandXmlPvi {
  station: number;
  elevation: number;
  length?: number;
}

export interface LandXmlAlignment {
  name: string;
  staStart: number;
  length?: number;
  coordGeom: LandXmlCoordGeomElement[];
  pvis: LandXmlPvi[];
}

export interface LandXmlStruct {
  name: string;
  northing: number;
  easting: number;
  rimElevation: number;
  sumpElevation: number;
  diameter?: number;
}

export interface LandXmlPipe {
  name: string;
  structStart: string;
  structEnd: string;
  length: number;
  slope?: number;
  diameter?: number;
  material?: string;
}

export interface LandXmlPipeNetwork {
  name: string;
  networkType?: string;
  structs: LandXmlStruct[];
  pipes: LandXmlPipe[];
}

export interface LandXmlDocument {
  version: string;
  projectName?: string;
  units: LandXmlUnits;
  surfaces: LandXmlTinSurface[];
  alignments: LandXmlAlignment[];
  pipeNetworks: LandXmlPipeNetwork[];
}

export interface LandXmlValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  elementName?: string;
}

export interface LandXmlValidationResult {
  valid: boolean;
  issues: LandXmlValidationIssue[];
}

export interface AlignmentEvaluation {
  station: number;
  northing: number;
  easting: number;
  bearingRad: number;
  segmentIndex: number;
}

export interface PipeNetworkIssue {
  severity: "error" | "warning";
  code: string;
  pipeName: string;
  message: string;
  computedSlopePct?: number;
}

function parseNePair(text: string | undefined): [number, number] {
  if (!text) return [0, 0];
  const parts = text.trim().split(/\s+/).map(Number);
  return [parts[0] ?? 0, parts[1] ?? 0];
}

function parseOptionalNum(val: string | undefined): number | undefined {
  if (val === undefined || val === "") return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

function parseRadiusAttr(val: string | undefined): number {
  if (!val || val.toUpperCase() === "INF") return Infinity;
  const n = Number(val);
  return Number.isFinite(n) ? n : Infinity;
}

// ── Parser ──────────────────────────────────────────────────────────────

export function parseLandXml(xml: string): LandXmlDocument {
  const rootEl = extractXmlElements(xml, "LandXML")[0];
  const version = rootEl?.attrs["version"] ?? "1.2";
  const projectEl = extractXmlElements(xml, "Project")[0];

  const metricEl = extractXmlElements(xml, "Metric")[0];
  const imperialEl = extractXmlElements(xml, "Imperial")[0];
  const unitEl = metricEl ?? imperialEl;
  const units: LandXmlUnits = {
    linearUnit: unitEl?.attrs["linearUnit"] ?? (imperialEl ? "foot" : "meter"),
    ...(unitEl?.attrs["areaUnit"] ? { areaUnit: unitEl.attrs["areaUnit"] } : {}),
    ...(unitEl?.attrs["volumeUnit"] ? { volumeUnit: unitEl.attrs["volumeUnit"] } : {}),
    ...(unitEl?.attrs["angularUnit"] ? { angularUnit: unitEl.attrs["angularUnit"] } : {}),
  };

  const surfaces: LandXmlTinSurface[] = extractXmlElements(xml, "Surface").map((surfEl) => {
    const points: LandXmlTinPoint[] = [];
    for (const pEl of extractXmlElements(surfEl.body, "P")) {
      const id = Number(pEl.attrs["id"] ?? points.length + 1);
      const coords = pEl.body.trim().split(/\s+/).map(Number);
      points.push({
        id,
        northing: coords[0] ?? 0,
        easting: coords[1] ?? 0,
        elevation: coords[2] ?? 0,
      });
    }
    const faces: [number, number, number][] = [];
    for (const fEl of extractXmlElements(surfEl.body, "F")) {
      const ids = fEl.body.trim().split(/\s+/).map(Number);
      if (ids.length >= 3) faces.push([ids[0]!, ids[1]!, ids[2]!]);
    }
    return { name: surfEl.attrs["name"] ?? "Surface", points, faces };
  });

  const alignments: LandXmlAlignment[] = extractXmlElements(xml, "Alignment").map((alEl) => {
    const coordGeom: LandXmlCoordGeomElement[] = [];
    const cgEl = extractXmlElements(alEl.body, "CoordGeom")[0];
    if (cgEl) {
      // Preserve document order across Line / Curve / Spiral
      const orderedEls = [
        ...extractXmlElements(cgEl.body, "Line"),
        ...extractXmlElements(cgEl.body, "Curve"),
        ...extractXmlElements(cgEl.body, "Spiral"),
      ].sort((a, b) => a.start - b.start);

      for (const el of orderedEls) {
        const start = parseNePair(extractFirstElementText(el.body, "Start"));
        const end = parseNePair(extractFirstElementText(el.body, "End"));
        if (el.tagName === "Line") {
          const len = parseOptionalNum(el.attrs["length"]);
          const dir = parseOptionalNum(el.attrs["dir"]);
          coordGeom.push({
            kind: "Line",
            start,
            end,
            ...(len !== undefined ? { length: len } : {}),
            ...(dir !== undefined ? { dir } : {}),
          });
        } else if (el.tagName === "Curve") {
          const center = parseNePair(extractFirstElementText(el.body, "Center"));
          const len = parseOptionalNum(el.attrs["length"]);
          coordGeom.push({
            kind: "Curve",
            rot: el.attrs["rot"] === "ccw" ? "ccw" : "cw",
            start,
            end,
            center,
            radius: Number(el.attrs["radius"] ?? 0),
            ...(len !== undefined ? { length: len } : {}),
          });
        } else if (el.tagName === "Spiral") {
          const piText = extractFirstElementText(el.body, "PI");
          coordGeom.push({
            kind: "Spiral",
            rot: el.attrs["rot"] === "ccw" ? "ccw" : "cw",
            spiType: el.attrs["spiType"] ?? "clothoid",
            start,
            end,
            ...(piText ? { pi: parseNePair(piText) } : {}),
            radiusStart: parseRadiusAttr(el.attrs["radiusStart"]),
            radiusEnd: parseRadiusAttr(el.attrs["radiusEnd"]),
            length: Number(el.attrs["length"] ?? 0),
          });
        }
      }
    }

    const pvis: LandXmlPvi[] = [];
    for (const pviEl of extractXmlElements(alEl.body, "PVI")) {
      const [sta, elev] = parseNePair(pviEl.body);
      pvis.push({ station: sta, elevation: elev });
    }
    for (const curveEl of extractXmlElements(alEl.body, "ParaCurve")) {
      const [sta, elev] = parseNePair(curveEl.body);
      const len = parseOptionalNum(curveEl.attrs["length"]);
      pvis.push({ station: sta, elevation: elev, ...(len !== undefined ? { length: len } : {}) });
    }

    const length = parseOptionalNum(alEl.attrs["length"]);
    return {
      name: alEl.attrs["name"] ?? "Alignment",
      staStart: Number(alEl.attrs["staStart"] ?? 0),
      ...(length !== undefined ? { length } : {}),
      coordGeom,
      pvis,
    };
  });

  const pipeNetworks: LandXmlPipeNetwork[] = extractXmlElements(xml, "PipeNetwork").map((pnEl) => {
    const structs: LandXmlStruct[] = extractXmlElements(pnEl.body, "Struct").map((stEl) => {
      const center = parseNePair(extractFirstElementText(stEl.body, "Center"));
      const circEl = extractXmlElements(stEl.body, "CircStruct")[0];
      const dia = parseOptionalNum(circEl?.attrs["diameter"]);
      return {
        name: stEl.attrs["name"] ?? "",
        northing: center[0],
        easting: center[1],
        rimElevation: Number(stEl.attrs["elevRim"] ?? 0),
        sumpElevation: Number(stEl.attrs["elevSump"] ?? 0),
        ...(dia !== undefined ? { diameter: dia } : {}),
      };
    });

    const pipes: LandXmlPipe[] = extractXmlElements(pnEl.body, "Pipe").map((pEl) => {
      const circPipe = extractXmlElements(pEl.body, "CircPipe")[0];
      const slope = parseOptionalNum(pEl.attrs["slope"]);
      const dia = parseOptionalNum(circPipe?.attrs["diameter"]);
      const mat = circPipe?.attrs["material"];
      return {
        name: pEl.attrs["name"] ?? "",
        structStart: pEl.attrs["refStart"] ?? "",
        structEnd: pEl.attrs["refEnd"] ?? "",
        length: Number(pEl.attrs["length"] ?? 0),
        ...(slope !== undefined ? { slope } : {}),
        ...(dia !== undefined ? { diameter: dia } : {}),
        ...(mat ? { material: mat } : {}),
      };
    });

    return {
      name: pnEl.attrs["name"] ?? "PipeNetwork",
      ...(pnEl.attrs["pipeNetType"] ? { networkType: pnEl.attrs["pipeNetType"] } : {}),
      structs,
      pipes,
    };
  });

  return {
    version,
    ...(projectEl?.attrs["name"] ? { projectName: projectEl.attrs["name"] } : {}),
    units,
    surfaces,
    alignments,
    pipeNetworks,
  };
}

// ── Serializer ──────────────────────────────────────────────────────────

export function serializeLandXml(doc: LandXmlDocument): string {
  const lines: string[] = [];
  lines.push(`<?xml version="1.0" encoding="UTF-8"?>`);
  lines.push(
    `<LandXML xmlns="http://www.landxml.org/schema/LandXML-1.2" version="${escapeXml(doc.version || "1.2")}">`,
  );
  const unitTag = doc.units.linearUnit.toLowerCase().includes("foot") ? "Imperial" : "Metric";
  lines.push(
    `  <Units><${unitTag} linearUnit="${escapeXml(doc.units.linearUnit)}" areaUnit="${escapeXml(doc.units.areaUnit ?? "squareMeter")}" volumeUnit="${escapeXml(doc.units.volumeUnit ?? "cubicMeter")}" angularUnit="${escapeXml(doc.units.angularUnit ?? "radians")}" /></Units>`,
  );
  if (doc.projectName) lines.push(`  <Project name="${escapeXml(doc.projectName)}" />`);

  if (doc.surfaces.length > 0) {
    lines.push("  <Surfaces>");
    for (const s of doc.surfaces) {
      lines.push(`    <Surface name="${escapeXml(s.name)}">`);
      lines.push(`      <Definition surfType="TIN">`);
      lines.push("        <Pnts>");
      for (const p of s.points) lines.push(`          <P id="${p.id}">${p.northing} ${p.easting} ${p.elevation}</P>`);
      lines.push("        </Pnts>");
      lines.push("        <Faces>");
      for (const f of s.faces) lines.push(`          <F>${f[0]} ${f[1]} ${f[2]}</F>`);
      lines.push("        </Faces>");
      lines.push("      </Definition>");
      lines.push("    </Surface>");
    }
    lines.push("  </Surfaces>");
  }

  if (doc.alignments.length > 0) {
    lines.push("  <Alignments>");
    for (const al of doc.alignments) {
      const lenAttr = al.length !== undefined ? ` length="${al.length}"` : "";
      lines.push(`    <Alignment name="${escapeXml(al.name)}" staStart="${al.staStart}"${lenAttr}>`);
      lines.push("      <CoordGeom>");
      for (const g of al.coordGeom) {
        if (g.kind === "Line") {
          const la = g.length !== undefined ? ` length="${g.length}"` : "";
          const da = g.dir !== undefined ? ` dir="${g.dir}"` : "";
          lines.push(
            `        <Line${la}${da}><Start>${g.start[0]} ${g.start[1]}</Start><End>${g.end[0]} ${g.end[1]}</End></Line>`,
          );
        } else if (g.kind === "Curve") {
          const la = g.length !== undefined ? ` length="${g.length}"` : "";
          lines.push(
            `        <Curve rot="${g.rot}" radius="${g.radius}"${la}><Start>${g.start[0]} ${g.start[1]}</Start><Center>${g.center[0]} ${g.center[1]}</Center><End>${g.end[0]} ${g.end[1]}</End></Curve>`,
          );
        } else {
          const rs = g.radiusStart === Infinity ? "INF" : String(g.radiusStart);
          const re = g.radiusEnd === Infinity ? "INF" : String(g.radiusEnd);
          const piTag = g.pi ? `<PI>${g.pi[0]} ${g.pi[1]}</PI>` : "";
          lines.push(
            `        <Spiral rot="${g.rot}" spiType="${escapeXml(g.spiType)}" radiusStart="${rs}" radiusEnd="${re}" length="${g.length}"><Start>${g.start[0]} ${g.start[1]}</Start>${piTag}<End>${g.end[0]} ${g.end[1]}</End></Spiral>`,
          );
        }
      }
      lines.push("      </CoordGeom>");
      if (al.pvis.length > 0) {
        lines.push("      <Profile><ProfAlign>");
        for (const pvi of al.pvis) {
          if (pvi.length !== undefined)
            lines.push(`        <ParaCurve length="${pvi.length}">${pvi.station} ${pvi.elevation}</ParaCurve>`);
          else lines.push(`        <PVI>${pvi.station} ${pvi.elevation}</PVI>`);
        }
        lines.push("      </ProfAlign></Profile>");
      }
      lines.push("    </Alignment>");
    }
    lines.push("  </Alignments>");
  }

  if (doc.pipeNetworks.length > 0) {
    lines.push("  <PipeNetworks>");
    for (const pn of doc.pipeNetworks) {
      const nt = pn.networkType ? ` pipeNetType="${escapeXml(pn.networkType)}"` : "";
      lines.push(`    <PipeNetwork name="${escapeXml(pn.name)}"${nt}>`);
      lines.push("      <Structs>");
      for (const st of pn.structs) {
        lines.push(
          `        <Struct name="${escapeXml(st.name)}" elevRim="${st.rimElevation}" elevSump="${st.sumpElevation}">`,
        );
        lines.push(`          <Center>${st.northing} ${st.easting}</Center>`);
        if (st.diameter !== undefined) lines.push(`          <CircStruct diameter="${st.diameter}" />`);
        lines.push("        </Struct>");
      }
      lines.push("      </Structs>");
      lines.push("      <Pipes>");
      for (const p of pn.pipes) {
        const sa = p.slope !== undefined ? ` slope="${p.slope}"` : "";
        lines.push(
          `        <Pipe name="${escapeXml(p.name)}" refStart="${escapeXml(p.structStart)}" refEnd="${escapeXml(p.structEnd)}" length="${p.length}"${sa}>`,
        );
        if (p.diameter !== undefined || p.material) {
          lines.push(
            `          <CircPipe${p.diameter !== undefined ? ` diameter="${p.diameter}"` : ""}${p.material ? ` material="${escapeXml(p.material)}"` : ""} />`,
          );
        }
        lines.push("        </Pipe>");
      }
      lines.push("      </Pipes>");
      lines.push("    </PipeNetwork>");
    }
    lines.push("  </PipeNetworks>");
  }

  lines.push("</LandXML>");
  return lines.join("\n") + "\n";
}

// ── Engineering Evaluators & Validators ─────────────────────────────────

function segmentLength(seg: LandXmlCoordGeomElement): number {
  if (seg.kind === "Line") {
    return seg.length ?? Math.hypot(seg.end[0] - seg.start[0], seg.end[1] - seg.start[1]);
  }
  if (seg.kind === "Curve") {
    if (seg.length !== undefined) return seg.length;
    const a1 = Math.atan2(seg.start[0] - seg.center[0], seg.start[1] - seg.center[1]);
    const a2 = Math.atan2(seg.end[0] - seg.center[0], seg.end[1] - seg.center[1]);
    let delta = seg.rot === "cw" ? a1 - a2 : a2 - a1;
    while (delta <= 0) delta += 2 * Math.PI;
    return seg.radius * delta;
  }
  return seg.length;
}

/**
 * Evaluate horizontal alignment position (Northing, Easting) and azimuth bearing at a given station.
 */
export function evaluateAlignmentAtStation(alignment: LandXmlAlignment, station: number): AlignmentEvaluation {
  if (alignment.coordGeom.length === 0) {
    throw new Error(`Alignment '${alignment.name}' contains no CoordGeom elements.`);
  }
  let sCursor = alignment.staStart;
  for (let i = 0; i < alignment.coordGeom.length; i++) {
    const seg = alignment.coordGeom[i]!;
    const L = segmentLength(seg);
    const sEnd = sCursor + L;
    const isLast = i === alignment.coordGeom.length - 1;
    if (station <= sEnd + 1e-9 || isLast) {
      const localS = Math.max(0, Math.min(L, station - sCursor));
      const t = L > 0 ? localS / L : 0;

      if (seg.kind === "Line") {
        const dN = seg.end[0] - seg.start[0];
        const dE = seg.end[1] - seg.start[1];
        return {
          station,
          northing: seg.start[0] + t * dN,
          easting: seg.start[1] + t * dE,
          bearingRad: Math.atan2(dE, dN),
          segmentIndex: i,
        };
      }

      if (seg.kind === "Curve") {
        const theta0 = Math.atan2(seg.start[1] - seg.center[1], seg.start[0] - seg.center[0]); // angle from N axis
        const dTheta = (seg.rot === "cw" ? 1 : -1) * (seg.radius > 0 ? localS / seg.radius : 0);
        const theta = theta0 + dTheta;
        const northing = seg.center[0] + seg.radius * Math.cos(theta);
        const easting = seg.center[1] + seg.radius * Math.sin(theta);
        const bearingRad = theta + (seg.rot === "cw" ? Math.PI / 2 : -Math.PI / 2);
        return { station, northing, easting, bearingRad, segmentIndex: i };
      }

      // Clothoid spiral integration by 16-point composite Simpson quadrature
      const k0 = Number.isFinite(seg.radiusStart) && seg.radiusStart > 0 ? 1 / seg.radiusStart : 0;
      const k1 = Number.isFinite(seg.radiusEnd) && seg.radiusEnd > 0 ? 1 / seg.radiusEnd : 0;
      const sign = seg.rot === "cw" ? 1 : -1;
      const dN = seg.end[0] - seg.start[0];
      const dE = seg.end[1] - seg.start[1];
      const chordAzimuth = Math.atan2(dE, dN);
      const steps = 16;
      const ds = localS / steps;
      let accN = 0;
      let accE = 0;
      const tangentAt = (sVal: number) => {
        const f = L > 0 ? sVal / L : 0;
        const kAvg = k0 + 0.5 * (k1 - k0) * f;
        return chordAzimuth + sign * (kAvg * sVal - 0.25 * (k0 + k1) * L * 0.5);
      };
      for (let k = 0; k <= steps; k++) {
        const w = k === 0 || k === steps ? 1 : k % 2 === 1 ? 4 : 2;
        const az = tangentAt(k * ds);
        accN += w * Math.cos(az);
        accE += w * Math.sin(az);
      }
      return {
        station,
        northing: seg.start[0] + (ds / 3) * accN,
        easting: seg.start[1] + (ds / 3) * accE,
        bearingRad: tangentAt(localS),
        segmentIndex: i,
      };
    }
    sCursor = sEnd;
  }

  const last = alignment.coordGeom[alignment.coordGeom.length - 1]!;
  return {
    station,
    northing: last.end[0],
    easting: last.end[1],
    bearingRad: 0,
    segmentIndex: alignment.coordGeom.length - 1,
  };
}

const tinSpatialCache = new WeakMap<
  LandXmlTinSurface,
  { index: LinearRTreeIndex; pointById: Map<number, LandXmlTinPoint> }
>();

function getTinIndexEntry(surface: LandXmlTinSurface): {
  index: LinearRTreeIndex;
  pointById: Map<number, LandXmlTinPoint>;
} {
  const cached = tinSpatialCache.get(surface);
  if (cached) return cached;

  const pointById = new Map<number, LandXmlTinPoint>();
  for (const p of surface.points) pointById.set(p.id, p);

  const boxes: SpatialBox[] = [];
  for (let i = 0; i < surface.faces.length; i++) {
    const [id1, id2, id3] = surface.faces[i]!;
    const p1 = pointById.get(id1);
    const p2 = pointById.get(id2);
    const p3 = pointById.get(id3);
    if (!p1 || !p2 || !p3) continue;
    boxes.push({
      index: i,
      minX: Math.min(p1.easting, p2.easting, p3.easting) - 1e-9,
      minY: Math.min(p1.northing, p2.northing, p3.northing) - 1e-9,
      maxX: Math.max(p1.easting, p2.easting, p3.easting) + 1e-9,
      maxY: Math.max(p1.northing, p2.northing, p3.northing) + 1e-9,
    });
  }
  const index = new LinearRTreeIndex(2, 16).build(boxes);
  const entry = { index, pointById };
  tinSpatialCache.set(surface, entry);
  return entry;
}

/**
 * Builds (or returns cached) 2D linear-memory STR R-Tree over all TIN triangle AABBs.
 */
export function buildTinSpatialIndex(surface: LandXmlTinSurface): LinearRTreeIndex {
  return getTinIndexEntry(surface).index;
}

/**
 * Barycentric TIN surface elevation interpolation at `(easting, northing)` using O(log N) R-Tree pruning.
 */
export function interpolateTinElevation(surface: LandXmlTinSurface, easting: number, northing: number): number | null {
  const { index, pointById } = getTinIndexEntry(surface);
  const candidates = index.queryPoint(easting, northing);

  for (const faceIdx of candidates) {
    const face = surface.faces[faceIdx];
    if (!face) continue;
    const p1 = pointById.get(face[0]);
    const p2 = pointById.get(face[1]);
    const p3 = pointById.get(face[2]);
    if (!p1 || !p2 || !p3) continue;

    const x1 = p1.easting;
    const y1 = p1.northing;
    const x2 = p2.easting;
    const y2 = p2.northing;
    const x3 = p3.easting;
    const y3 = p3.northing;

    const det = (y2 - y3) * (x1 - x3) + (x3 - x2) * (y1 - y3);
    if (Math.abs(det) < 1e-12) continue;

    const l1 = ((y2 - y3) * (easting - x3) + (x3 - x2) * (northing - y3)) / det;
    const l2 = ((y3 - y1) * (easting - x3) + (x1 - x3) * (northing - y3)) / det;
    const l3 = 1 - l1 - l2;

    if (l1 >= -1e-9 && l2 >= -1e-9 && l3 >= -1e-9) {
      return l1 * p1.elevation + l2 * p2.elevation + l3 * p3.elevation;
    }
  }
  return null;
}

export function validatePipeNetwork(
  network: LandXmlPipeNetwork,
  opts?: { minSlopePct?: number; minCover?: number },
): PipeNetworkIssue[] {
  const minSlopePct = opts?.minSlopePct ?? 0.1;
  const minCover = opts?.minCover ?? 0.6;
  const issues: PipeNetworkIssue[] = [];
  const structMap = new Map<string, LandXmlStruct>();
  for (const st of network.structs) structMap.set(st.name, st);

  for (const p of network.pipes) {
    const start = structMap.get(p.structStart);
    const end = structMap.get(p.structEnd);
    if (!start || !end) {
      issues.push({
        severity: "error",
        code: "LANDXML_PIPE_MISSING_STRUCT",
        pipeName: p.name,
        message: `Pipe '${p.name}' references missing struct '${!start ? p.structStart : p.structEnd}'.`,
      });
      continue;
    }
    if (p.length <= 0) {
      issues.push({
        severity: "error",
        code: "LANDXML_PIPE_LENGTH",
        pipeName: p.name,
        message: `Pipe '${p.name}' has non-positive length ${p.length}.`,
      });
      continue;
    }
    const computedSlopePct = ((start.sumpElevation - end.sumpElevation) / p.length) * 100;
    if (computedSlopePct < 0) {
      issues.push({
        severity: "error",
        code: "LANDXML_PIPE_NEGATIVE_SLOPE",
        pipeName: p.name,
        message: `Pipe '${p.name}' has adverse slope (${computedSlopePct.toFixed(3)}%).`,
        computedSlopePct,
      });
    } else if (computedSlopePct < minSlopePct) {
      issues.push({
        severity: "warning",
        code: "LANDXML_PIPE_FLAT_SLOPE",
        pipeName: p.name,
        message: `Pipe '${p.name}' slope (${computedSlopePct.toFixed(3)}%) is below minimum ${minSlopePct}%.`,
        computedSlopePct,
      });
    }

    const dia = p.diameter ?? 0;
    const startCover = start.rimElevation - (start.sumpElevation + dia);
    const endCover = end.rimElevation - (end.sumpElevation + dia);
    if (Math.min(startCover, endCover) < minCover) {
      issues.push({
        severity: "warning",
        code: "LANDXML_PIPE_LOW_COVER",
        pipeName: p.name,
        message: `Pipe '${p.name}' minimum cover (${Math.min(startCover, endCover).toFixed(2)}) is below ${minCover}.`,
      });
    }
  }

  return issues;
}

export function validateLandXml(doc: LandXmlDocument): LandXmlValidationResult {
  const issues: LandXmlValidationIssue[] = [];
  for (const s of doc.surfaces) {
    const idSet = new Set(s.points.map((p) => p.id));
    for (const [a, b, c] of s.faces) {
      if (!idSet.has(a) || !idSet.has(b) || !idSet.has(c)) {
        issues.push({
          severity: "error",
          code: "LANDXML_TIN_MISSING_PNT",
          elementName: s.name,
          message: `Surface '${s.name}' face (${a}, ${b}, ${c}) references missing point ID.`,
        });
        break;
      }
    }
  }
  for (const pn of doc.pipeNetworks) {
    for (const pi of validatePipeNetwork(pn)) {
      issues.push({
        severity: pi.severity,
        code: pi.code,
        elementName: pi.pipeName,
        message: pi.message,
      });
    }
  }
  return { valid: !issues.some((i) => i.severity === "error"), issues };
}
