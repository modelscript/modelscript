// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Civil GIS, Urban, Traffic & BIM-Energy Interchange:
 *  - GeoJSON & CityJSON 1.1+ (building footprint, bounding box, extruded volume)
 *  - SUMO (.net.xml + .rou.xml) traffic network & route validator
 *  - gbXML (Green Building XML) thermal envelope parser & WWR/U-value analyzer
 */

import { extractFirstElementText, extractXmlElements } from "../biochem/xml-utils.js";

// ── GeoJSON & CityJSON ──────────────────────────────────────────────────

export interface GeoJsonFeature {
  type: "Feature";
  id?: string | number;
  geometry: { type: string; coordinates: unknown } | null;
  properties: Record<string, unknown> | null;
}

export interface GeoJsonCollection {
  type: "FeatureCollection";
  features: GeoJsonFeature[];
}

export function parseGeoJson(jsonText: string): GeoJsonCollection {
  const parsed = JSON.parse(jsonText) as GeoJsonCollection | GeoJsonFeature;
  if (parsed.type === "Feature") {
    return { type: "FeatureCollection", features: [parsed] };
  }
  return { type: "FeatureCollection", features: parsed.features ?? [] };
}

export interface CityJsonBuildingMetric {
  id: string;
  footprintAreaM2: number;
  heightM: number;
  volumeM3: number;
}

export interface CityJsonDocument {
  type: "CityJSON";
  version: string;
  vertices: Array<[number, number, number]>;
  CityObjects: Record<
    string,
    {
      type: string;
      attributes?: Record<string, unknown>;
      geometry?: Array<{
        type: string;
        lod?: string | number;
        boundaries: unknown[];
      }>;
    }
  >;
}

export function parseCityJson(jsonText: string): CityJsonDocument {
  return JSON.parse(jsonText) as CityJsonDocument;
}

function polygonArea2D(pts: Array<[number, number]>): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(area) * 0.5;
}

export function computeCityBuildingMetrics(doc: CityJsonDocument): CityJsonBuildingMetric[] {
  const metrics: CityJsonBuildingMetric[] = [];
  for (const [id, obj] of Object.entries(doc.CityObjects)) {
    if (!obj.type.toLowerCase().includes("building")) continue;
    const vertIndices = new Set<number>();
    const collectIdx = (node: unknown) => {
      if (typeof node === "number") vertIndices.add(node);
      else if (Array.isArray(node)) for (const c of node) collectIdx(c);
    };
    for (const g of obj.geometry ?? []) collectIdx(g.boundaries);

    let minZ = Infinity;
    let maxZ = -Infinity;
    const bottomRing: Array<[number, number]> = [];
    for (const vi of vertIndices) {
      const v = doc.vertices[vi];
      if (!v) continue;
      minZ = Math.min(minZ, v[2]);
      maxZ = Math.max(maxZ, v[2]);
    }
    for (const vi of vertIndices) {
      const v = doc.vertices[vi];
      if (v && Math.abs(v[2] - minZ) < 1e-3) bottomRing.push([v[0], v[1]]);
    }

    const heightM = Number.isFinite(maxZ - minZ) ? Math.max(0, maxZ - minZ) : 0;
    const footprintAreaM2 = bottomRing.length >= 3 ? polygonArea2D(bottomRing) : 0;
    metrics.push({ id, footprintAreaM2, heightM, volumeM3: footprintAreaM2 * heightM });
  }
  return metrics;
}

// ── SUMO Traffic Network & Routes ───────────────────────────────────────

export interface SumoEdge {
  id: string;
  from?: string;
  to?: string;
  lanes: Array<{ id: string; speedMps: number; lengthM: number }>;
}

export interface SumoNetwork {
  edges: SumoEdge[];
  junctions: Array<{ id: string; x: number; y: number; type?: string }>;
}

export interface SumoVehicleRoute {
  vehicleId: string;
  departSec: number;
  edges: string[];
}

export function parseSumoNetwork(xml: string): SumoNetwork {
  const edges: SumoEdge[] = extractXmlElements(xml, "edge")
    .filter((e) => e.attrs["function"] !== "internal")
    .map((eEl) => ({
      id: eEl.attrs["id"] ?? "",
      ...(eEl.attrs["from"] ? { from: eEl.attrs["from"] } : {}),
      ...(eEl.attrs["to"] ? { to: eEl.attrs["to"] } : {}),
      lanes: extractXmlElements(eEl.body, "lane").map((l) => ({
        id: l.attrs["id"] ?? "",
        speedMps: Number(l.attrs["speed"] ?? 13.89),
        lengthM: Number(l.attrs["length"] ?? 100),
      })),
    }));

  const junctions = extractXmlElements(xml, "junction").map((j) => ({
    id: j.attrs["id"] ?? "",
    x: Number(j.attrs["x"] ?? 0),
    y: Number(j.attrs["y"] ?? 0),
    ...(j.attrs["type"] ? { type: j.attrs["type"] } : {}),
  }));

  return { edges, junctions };
}

export function parseSumoRoutes(xml: string): SumoVehicleRoute[] {
  const namedRoutes = new Map<string, string[]>();
  for (const rEl of extractXmlElements(xml, "route")) {
    const rid = rEl.attrs["id"];
    const edges = (rEl.attrs["edges"] ?? "").trim().split(/\s+/).filter(Boolean);
    if (rid) namedRoutes.set(rid, edges);
  }

  return extractXmlElements(xml, "vehicle").map((vEl) => {
    const inlineRoute = extractXmlElements(vEl.body, "route")[0];
    const edges = inlineRoute
      ? (inlineRoute.attrs["edges"] ?? "").trim().split(/\s+/).filter(Boolean)
      : (namedRoutes.get(vEl.attrs["route"] ?? "") ?? []);
    return {
      vehicleId: vEl.attrs["id"] ?? "",
      departSec: Number(vEl.attrs["depart"] ?? 0),
      edges,
    };
  });
}

export function validateSumoScenario(
  network: SumoNetwork,
  routes: readonly SumoVehicleRoute[],
): { valid: boolean; missingEdges: Array<{ vehicleId: string; edgeId: string }>; totalLaneMeters: number } {
  const edgeIds = new Set(network.edges.map((e) => e.id));
  const missingEdges: Array<{ vehicleId: string; edgeId: string }> = [];
  for (const r of routes) {
    for (const eid of r.edges) {
      if (!edgeIds.has(eid)) missingEdges.push({ vehicleId: r.vehicleId, edgeId: eid });
    }
  }
  const totalLaneMeters = network.edges.reduce((s, e) => s + e.lanes.reduce((ls, l) => ls + l.lengthM, 0), 0);
  return { valid: missingEdges.length === 0, missingEdges, totalLaneMeters };
}

// ── gbXML (Green Building XML) ──────────────────────────────────────────

export interface GbXmlSurface {
  id: string;
  surfaceType: string;
  areaM2: number;
  uValueWPerM2K: number;
  openingAreaM2: number;
}

export interface GbXmlDocument {
  lengthUnit: string;
  temperatureUnit: string;
  buildingAreaM2: number;
  surfaces: GbXmlSurface[];
}

export interface GbXmlEnvelopeAnalysis {
  totalFloorAreaM2: number;
  exteriorWallAreaM2: number;
  windowAreaM2: number;
  windowToWallRatio: number;
  areaWeightedUValue: number;
}

export function parseGbXml(xml: string): GbXmlDocument {
  const root = extractXmlElements(xml, "gbXML")[0];
  const lengthUnit = root?.attrs["lengthUnit"] ?? "Meters";
  const temperatureUnit = root?.attrs["temperatureUnit"] ?? "C";

  const constructions = new Map<string, number>();
  for (const cEl of extractXmlElements(xml, "Construction")) {
    const cid = cEl.attrs["id"];
    const uTxt = extractFirstElementText(cEl.body, "U-value");
    if (cid && uTxt) constructions.set(cid, Number(uTxt));
  }

  let buildingAreaM2 = 0;
  for (const spEl of extractXmlElements(xml, "Space")) {
    buildingAreaM2 += Number(extractFirstElementText(spEl.body, "Area") ?? 0);
  }

  const surfaces: GbXmlSurface[] = extractXmlElements(xml, "Surface").map((sEl) => {
    const rectEl = extractXmlElements(sEl.body, "RectangularGeometry")[0];
    const width = Number(extractFirstElementText(rectEl?.body ?? "", "Width") ?? 0);
    const height = Number(extractFirstElementText(rectEl?.body ?? "", "Height") ?? 0);
    const areaAttr = extractFirstElementText(sEl.body, "Area");
    const areaM2 = areaAttr !== undefined ? Number(areaAttr) : width * height;
    let openingAreaM2 = 0;
    for (const opEl of extractXmlElements(sEl.body, "Opening")) {
      const ow = Number(extractFirstElementText(opEl.body, "Width") ?? 0);
      const oh = Number(extractFirstElementText(opEl.body, "Height") ?? 0);
      openingAreaM2 += ow * oh;
    }
    const cid = sEl.attrs["constructionIdRef"] ?? "";
    const uVal = constructions.get(cid) ?? 0.35;
    return {
      id: sEl.attrs["id"] ?? "",
      surfaceType: sEl.attrs["surfaceType"] ?? "ExteriorWall",
      areaM2,
      uValueWPerM2K: uVal,
      openingAreaM2,
    };
  });

  return { lengthUnit, temperatureUnit, buildingAreaM2, surfaces };
}

export function analyzeGbXmlEnvelope(doc: GbXmlDocument): GbXmlEnvelopeAnalysis {
  let exteriorWallAreaM2 = 0;
  let windowAreaM2 = 0;
  let uaSum = 0;
  let areaSum = 0;
  let floorArea = doc.buildingAreaM2;

  for (const s of doc.surfaces) {
    if (s.surfaceType.toLowerCase().includes("wall")) {
      exteriorWallAreaM2 += s.areaM2;
      windowAreaM2 += s.openingAreaM2;
    } else if (floorArea === 0 && s.surfaceType.toLowerCase().includes("floor")) {
      floorArea += s.areaM2;
    }
    uaSum += s.areaM2 * s.uValueWPerM2K;
    areaSum += s.areaM2;
  }

  return {
    totalFloorAreaM2: floorArea,
    exteriorWallAreaM2,
    windowAreaM2,
    windowToWallRatio: exteriorWallAreaM2 > 0 ? windowAreaM2 / exteriorWallAreaM2 : 0,
    areaWeightedUValue: areaSum > 0 ? uaSum / areaSum : 0,
  };
}
