// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Clean-room Altium Designer ASCII (.PcbDoc / .SchDoc) Importer.
 *
 * Parses pipe-delimited (`|KEY=VAL|...`) Altium ASCII PCB and schematic records
 * into ModelScript's canonical `PCBLayout`, `NetlistGraph`, and schematic
 * structures compatible with `runDRC` and `generateManufacturingFiles`.
 */

import type {
  BoardOutline,
  BomEntry,
  CopperZone,
  KeepoutRegion,
  PCBLayout,
  PadDefinition,
  PcbGraphicLine,
  TraceArc,
  TraceSegment,
  ViaDefinition,
} from "../gerber.js";
import type { Net, NetlistComponent, NetlistGraph, NetlistPin } from "../netlist.js";

// ── Public Types ──

export interface AltiumImportResult {
  layout: PCBLayout;
  warnings: string[];
  stats: {
    components: number;
    pads: number;
    tracks: number;
    vias: number;
    nets: number;
  };
}

export interface AltiumSchematicImportResult {
  components: Array<{ refDes: string; value: string; footprint: string }>;
  nets: string[];
  warnings: string[];
}

// ── Pipe-Delimited Record Parser ──

type AltiumRecord = Record<string, string>;

function parseAltiumRecords(source: string): AltiumRecord[] {
  const records: AltiumRecord[] = [];
  const lines = source.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || !line.includes("=")) continue;

    const parts = line.split("|");
    const rec: AltiumRecord = {};
    let hasFields = false;

    for (const part of parts) {
      if (!part) continue;
      const eqIdx = part.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = part.slice(0, eqIdx).trim().toUpperCase();
      let val = part.slice(eqIdx + 1).trim();
      if (val.startsWith("%UTF8%")) {
        val = val.slice(6);
      }
      rec[key] = val;
      hasFields = true;
    }

    if (hasFields && rec["RECORD"] !== undefined) {
      records.push(rec);
    }
  }

  return records;
}

// ── Unit & Layer Helpers ──

type AltiumUnit = "mil" | "mm";

function inferRecordDefaultUnit(rec: AltiumRecord, docDefault: AltiumUnit): AltiumUnit {
  let hasMil = false;
  let hasMm = false;
  for (const [k, v] of Object.entries(rec)) {
    if (k === "RECORD" || k === "NAME" || k === "COMMENT" || k === "PATTERN" || k === "DESIGNATOR") continue;
    const lower = v.trim().toLowerCase();
    if (/^-?\d+(?:\.\d+)?mil$/.test(lower)) hasMil = true;
    else if (/^-?\d+(?:\.\d+)?mm$/.test(lower)) hasMm = true;
  }
  if (hasMm && !hasMil) return "mm";
  if (hasMil && !hasMm) return "mil";
  return docDefault;
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

function parseAltiumLength(raw: string | undefined, fallbackMm = 0, defaultUnit: AltiumUnit = "mil"): number {
  if (raw === undefined || raw.trim() === "") return fallbackMm;
  const trimmed = raw.trim().toLowerCase();
  const match = /^(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)(mm|mil|in|inch)?$/.exec(trimmed);
  if (!match) return fallbackMm;
  const num = Number.parseFloat(match[1]!);
  if (!Number.isFinite(num)) return fallbackMm;
  const unit = match[2];
  if (unit === "mm") return round6(num);
  if (unit === "mil") return round6(num * 0.0254);
  if (unit === "in" || unit === "inch") return round6(num * 25.4);
  return round6(defaultUnit === "mm" ? num : num * 0.0254);
}

function parseAltiumNumber(raw: string | undefined, fallback = 0): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number.parseFloat(raw.trim());
  return Number.isFinite(n) ? n : fallback;
}

function mapAltiumLayer(rawLayer: string | undefined): { canonical: string; isMultilayer: boolean } {
  const norm = (rawLayer ?? "TOP")
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, "");
  if (norm === "TOP" || norm === "TOPLAYER" || norm === "1" || norm === "L1") {
    return { canonical: "TopCopper", isMultilayer: false };
  }
  if (norm === "BOTTOM" || norm === "BOTTOMLAYER" || norm === "32" || norm === "BOT") {
    return { canonical: "BottomCopper", isMultilayer: false };
  }
  const midMatch = /^(?:MID|MIDLAYER|INNER|INNERLAYER)(\d+)$/.exec(norm);
  if (midMatch) {
    return { canonical: `Inner${midMatch[1]!}`, isMultilayer: false };
  }
  if (norm === "TOPOVERLAY" || norm === "TOPSILKSCREEN" || norm === "TOPSILK") {
    return { canonical: "TopSilkscreen", isMultilayer: false };
  }
  if (norm === "BOTTOMOVERLAY" || norm === "BOTTOMSILKSCREEN" || norm === "BOTTOMSILK") {
    return { canonical: "BottomSilkscreen", isMultilayer: false };
  }
  if (norm === "MULTILAYER" || norm === "MULTI") {
    return { canonical: "TopCopper", isMultilayer: true };
  }
  if (norm === "KEEPOUT" || norm === "KEEPOUTLAYER") {
    return { canonical: "Keepout", isMultilayer: false };
  }
  if (norm === "TOPSOLDER" || norm === "TOPSOLDERMASK") {
    return { canonical: "TopSolderMask", isMultilayer: false };
  }
  if (norm === "BOTTOMSOLDER" || norm === "BOTTOMSOLDERMASK") {
    return { canonical: "BottomSolderMask", isMultilayer: false };
  }
  if (norm === "BOARD" || norm === "BOARDOUTLINE") {
    return { canonical: "BoardOutline", isMultilayer: false };
  }
  return { canonical: rawLayer?.trim() || "TopCopper", isMultilayer: false };
}

function mapAltiumPadShape(rawShape: string | undefined): PadDefinition["shape"] {
  const s = (rawShape ?? "ROUND")
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, "");
  if (s === "RECTANGLE" || s === "RECT" || s === "RECTANGULAR") return "rect";
  if (s === "ROUNDEDRECTANGLE" || s === "ROUNDRECT") return "roundrect";
  if (s === "OVAL" || s === "SLOT") return "oval";
  return "circle";
}

function applyPadOrientation(
  width: number,
  height: number,
  rotDeg: number,
  shape: PadDefinition["shape"],
): { width: number; height: number; rotation?: number } {
  const norm = ((rotDeg % 360) + 360) % 360;
  if (Math.abs((norm % 180) - 90) < 1e-3) {
    return { width: height, height: width };
  }
  if (Math.abs(norm) < 1e-3 || Math.abs(norm - 180) < 1e-3 || shape === "circle") {
    return { width, height };
  }
  return { width, height, rotation: norm };
}

function extractPolygonVertices(rec: AltiumRecord, unit: AltiumUnit): [number, number][] {
  const indexed = new Map<number, { x?: string; y?: string }>();
  for (const [key, val] of Object.entries(rec)) {
    const vxMatch = /^(?:VX|X|VERTEX)(\d+)(?:X)?$/.exec(key);
    const vyMatch = /^(?:VY|Y|VERTEX)(\d+)(?:Y)?$/.exec(key);
    // Avoid treating scalar X1/Y1/X2/Y2 of a 2-point segment as polygon unless there's no VX
    if (key.startsWith("VX") || key.startsWith("VERTEX")) {
      const m = /^(?:VX|VERTEX_?X?)(\d+)$/.exec(key);
      if (m) {
        const idx = Number.parseInt(m[1]!, 10);
        const entry = indexed.get(idx) ?? {};
        entry.x = val;
        indexed.set(idx, entry);
      }
      continue;
    }
    if (key.startsWith("VY")) {
      const m = /^VY(\d+)$/.exec(key);
      if (m) {
        const idx = Number.parseInt(m[1]!, 10);
        const entry = indexed.get(idx) ?? {};
        entry.y = val;
        indexed.set(idx, entry);
      }
      continue;
    }
    if (vxMatch && !key.startsWith("XSIZE")) {
      const idx = Number.parseInt(vxMatch[1]!, 10);
      const entry = indexed.get(idx) ?? {};
      entry.x = val;
      indexed.set(idx, entry);
    } else if (vyMatch && !key.startsWith("YSIZE")) {
      const idx = Number.parseInt(vyMatch[1]!, 10);
      const entry = indexed.get(idx) ?? {};
      entry.y = val;
      indexed.set(idx, entry);
    }
  }

  const keys = [...indexed.keys()].sort((a, b) => a - b);
  const verts: [number, number][] = [];
  for (const k of keys) {
    const entry = indexed.get(k)!;
    if (entry.x !== undefined && entry.y !== undefined) {
      verts.push([parseAltiumLength(entry.x, 0, unit), parseAltiumLength(entry.y, 0, unit)]);
    }
  }
  return verts;
}

function isCopperLayer(layer: string): boolean {
  return layer === "TopCopper" || layer === "BottomCopper" || layer.startsWith("Inner");
}

function computeCircleArcPoints(
  cx: number,
  cy: number,
  radius: number,
  startDeg: number,
  endDeg: number,
): { start: [number, number]; mid: [number, number]; end: [number, number] } {
  let sweep = endDeg - startDeg;
  if (sweep <= 0) sweep += 360;
  const sRad = (startDeg * Math.PI) / 180;
  const mRad = ((startDeg + sweep * 0.5) * Math.PI) / 180;
  const eRad = (endDeg * Math.PI) / 180;
  return {
    start: [round6(cx + radius * Math.cos(sRad)), round6(cy + radius * Math.sin(sRad))],
    mid: [round6(cx + radius * Math.cos(mRad)), round6(cy + radius * Math.sin(mRad))],
    end: [round6(cx + radius * Math.cos(eRad)), round6(cy + radius * Math.sin(eRad))],
  };
}

// ── PcbDoc Importer ──

/**
 * Parse an Altium Designer ASCII PCB document (`.PcbDoc`) into a canonical `PCBLayout`.
 */
export function parseAltiumAsciiPcbDoc(source: string): AltiumImportResult {
  const warnings: string[] = [];
  const records = parseAltiumRecords(source);

  if (records.length === 0) {
    warnings.push("No Altium ASCII records found in PcbDoc input.");
    return {
      layout: {
        traces: [],
        pads: [],
        vias: [],
        outline: null,
        netlist: { nets: [], components: [], totalPins: 0, totalConnections: 0 },
      },
      warnings,
      stats: { components: 0, pads: 0, tracks: 0, vias: 0, nets: 0 },
    };
  }

  // Detect document-level unit hint from Board record if present
  let docDefaultUnit: AltiumUnit = "mil";
  for (const rec of records) {
    const recType = rec["RECORD"]!.toUpperCase();
    if (recType === "BOARD") {
      if (rec["DISPLAY_UNIT"] === "1" || rec["UNIT"]?.toUpperCase() === "MM") {
        docDefaultUnit = "mm";
      }
      break;
    }
  }

  // Pass 1: Collect Nets and Components so index references resolve regardless of order
  const netByIndex = new Map<string, string>();
  const netPinsMap = new Map<string, NetlistPin[]>();
  const netSeenPins = new Map<string, Set<string>>();
  let netSeq = 0;

  const ensureNet = (netName: string): void => {
    if (!netName) return;
    if (!netPinsMap.has(netName)) {
      netPinsMap.set(netName, []);
      netSeenPins.set(netName, new Set());
    }
  };

  const compByIndex = new Map<string, string>();
  const compMap = new Map<string, NetlistComponent>();
  const compPinSets = new Map<string, Set<string>>();
  const bom: Record<string, BomEntry> = {};
  let compSeq = 0;

  for (const rec of records) {
    const recType = rec["RECORD"]!.toUpperCase();
    const recUnit = inferRecordDefaultUnit(rec, docDefaultUnit);

    if (recType === "NET") {
      const name = rec["NAME"] ?? rec["NETNAME"] ?? "";
      const idKey = rec["ID"] ?? String(netSeq);
      if (name) {
        netByIndex.set(String(netSeq), name);
        netByIndex.set(idKey, name);
        ensureNet(name);
      }
      netSeq++;
    } else if (recType === "COMPONENT") {
      const refDes = rec["SOURCEDESIGNATOR"] ?? rec["DESIGNATOR"] ?? rec["NAME"] ?? `U${compSeq + 1}`;
      const idKey = rec["ID"] ?? String(compSeq);
      compByIndex.set(String(compSeq), refDes);
      compByIndex.set(idKey, refDes);
      compSeq++;

      const footprint = rec["PATTERN"] ?? rec["FOOTPRINT"] ?? "";
      const value = rec["COMMENT"] ?? rec["VALUE"] ?? "";
      const layerInfo = mapAltiumLayer(rec["LAYER"] ?? "TOP");
      const x = parseAltiumLength(rec["X"], 0, recUnit);
      const y = parseAltiumLength(rec["Y"], 0, recUnit);
      const angle = parseAltiumNumber(rec["ROTATION"], 0);

      compMap.set(refDes, {
        name: refDes,
        pins: [],
        placement: {
          footprint: footprint || null,
          layer: layerInfo.canonical,
          x,
          y,
          angle,
        },
      });
      compPinSets.set(refDes, new Set());

      const bomEntry: BomEntry = { refDes };
      if (footprint) bomEntry.footprint = footprint;
      if (value) bomEntry.value = value;
      bom[refDes] = bomEntry;
    }
  }

  const resolveNetName = (rawNet: string | undefined): string => {
    if (rawNet === undefined || rawNet === "" || rawNet === "-1") return "";
    const mapped = netByIndex.get(rawNet);
    if (mapped !== undefined) return mapped;
    ensureNet(rawNet);
    return rawNet;
  };

  const resolveCompName = (rawComp: string | undefined): string => {
    if (rawComp === undefined || rawComp === "" || rawComp === "-1") return "BOARD";
    const mapped = compByIndex.get(rawComp);
    if (mapped !== undefined) return mapped;
    if (!compMap.has(rawComp)) {
      compMap.set(rawComp, { name: rawComp, pins: [], placement: null });
      compPinSets.set(rawComp, new Set());
    }
    return rawComp;
  };

  // Pass 2: Pads, Tracks, Vias, Arcs, BoardOutline / Regions
  const pads: PadDefinition[] = [];
  const traces: TraceSegment[] = [];
  const arcs: TraceArc[] = [];
  const vias: ViaDefinition[] = [];
  const zones: CopperZone[] = [];
  const keepouts: KeepoutRegion[] = [];
  const graphicLines: PcbGraphicLine[] = [];
  let outline: BoardOutline | null = null;
  let trackCount = 0;

  for (const rec of records) {
    const recType = rec["RECORD"]!.toUpperCase();
    const recUnit = inferRecordDefaultUnit(rec, docDefaultUnit);

    if (recType === "PAD") {
      const compName = resolveCompName(rec["COMPONENT"]);
      const pinName = rec["NAME"] ?? String(pads.length + 1);
      const netName = resolveNetName(rec["NET"]);

      const x = parseAltiumLength(rec["X"], 0, recUnit);
      const y = parseAltiumLength(rec["Y"], 0, recUnit);
      const rawW = rec["XSIZE"] ?? rec["TOPXSIZE"] ?? rec["WIDTH"] ?? rec["SIZE"];
      const rawH = rec["YSIZE"] ?? rec["TOPYSIZE"] ?? rec["HEIGHT"] ?? rec["SIZE"];
      const width = parseAltiumLength(rawW, 1.0, recUnit);
      const height = parseAltiumLength(rawH, width, recUnit);
      const drill = parseAltiumLength(rec["HOLESIZE"], 0, recUnit);
      const shape = mapAltiumPadShape(rec["SHAPE"] ?? rec["TOPSHAPE"]);
      const rot = parseAltiumNumber(rec["ROTATION"], 0);
      const oriented = applyPadOrientation(width, height, rot, shape);
      const layerInfo = mapAltiumLayer(rec["LAYER"] ?? (drill > 0 ? "MULTILAYER" : "TOP"));
      const isPth = layerInfo.isMultilayer || drill > 0;
      const platedAttr = rec["PLATED"]?.toUpperCase();
      const plated = platedAttr === "FALSE" ? false : true;

      const padDef: PadDefinition = {
        center: [x, y],
        shape,
        width: oriented.width,
        height: oriented.height,
        drill,
        layer: layerInfo.canonical,
        net: netName,
        component: compName,
      };
      if (oriented.rotation !== undefined) padDef.rotation = oriented.rotation;
      if (isPth) {
        padDef.layers = ["TopCopper", "BottomCopper"];
        padDef.plated = plated;
      }
      pads.push(padDef);

      const pinSet = compPinSets.get(compName);
      if (pinSet) pinSet.add(pinName);
      if (netName) {
        const fullPin = `${compName}.${pinName}`;
        const seen = netSeenPins.get(netName)!;
        if (!seen.has(fullPin)) {
          seen.add(fullPin);
          netPinsMap.get(netName)!.push({ name: fullPin, component: compName, localName: pinName });
        }
      }
    } else if (recType === "TRACK") {
      const layerInfo = mapAltiumLayer(rec["LAYER"] ?? "TOP");
      const x1 = parseAltiumLength(rec["X1"], 0, recUnit);
      const y1 = parseAltiumLength(rec["Y1"], 0, recUnit);
      const x2 = parseAltiumLength(rec["X2"], 0, recUnit);
      const y2 = parseAltiumLength(rec["Y2"], 0, recUnit);
      const width = parseAltiumLength(rec["WIDTH"], 0.25, recUnit);

      if (layerInfo.canonical === "TopSilkscreen" || layerInfo.canonical === "BottomSilkscreen") {
        graphicLines.push({
          start: [x1, y1],
          end: [x2, y2],
          width,
          layer: layerInfo.canonical,
        });
      } else if (isCopperLayer(layerInfo.canonical)) {
        const netName = resolveNetName(rec["NET"]);
        trackCount++;
        traces.push({
          start: [x1, y1],
          end: [x2, y2],
          width,
          layer: layerInfo.canonical,
          net: netName,
        });
      }
    } else if (recType === "VIA") {
      const x = parseAltiumLength(rec["X"], 0, recUnit);
      const y = parseAltiumLength(rec["Y"], 0, recUnit);
      const drill = parseAltiumLength(rec["HOLESIZE"], 0.3, recUnit);
      const diameter = parseAltiumLength(rec["DIAMETER"], drill + 0.3, recUnit);
      const annularRing = diameter > drill ? round6((diameter - drill) * 0.5) : 0.15;
      const netName = resolveNetName(rec["NET"]);

      const viaDef: ViaDefinition = {
        center: [x, y],
        drill,
        annularRing,
        net: netName,
      };
      if (rec["STARTLAYER"] && rec["ENDLAYER"]) {
        viaDef.layers = [mapAltiumLayer(rec["STARTLAYER"]).canonical, mapAltiumLayer(rec["ENDLAYER"]).canonical];
      }
      vias.push(viaDef);
    } else if (recType === "ARC") {
      const cx = parseAltiumLength(rec["LOCATION.X"] ?? rec["X"], 0, recUnit);
      const cy = parseAltiumLength(rec["LOCATION.Y"] ?? rec["Y"], 0, recUnit);
      const radius = parseAltiumLength(rec["RADIUS"], 1.0, recUnit);
      const startAngle = parseAltiumNumber(rec["STARTANGLE"], 0);
      const endAngle = parseAltiumNumber(rec["ENDANGLE"], 90);
      const width = parseAltiumLength(rec["WIDTH"], 0.25, recUnit);
      const layerInfo = mapAltiumLayer(rec["LAYER"] ?? "TOP");
      const pts = computeCircleArcPoints(cx, cy, radius, startAngle, endAngle);

      if (isCopperLayer(layerInfo.canonical)) {
        arcs.push({
          start: pts.start,
          mid: pts.mid,
          end: pts.end,
          width,
          layer: layerInfo.canonical,
          net: resolveNetName(rec["NET"]),
        });
      } else if (layerInfo.canonical === "TopSilkscreen" || layerInfo.canonical === "BottomSilkscreen") {
        graphicLines.push(
          { start: pts.start, end: pts.mid, width, layer: layerInfo.canonical },
          { start: pts.mid, end: pts.end, width, layer: layerInfo.canonical },
        );
      }
    } else if (recType === "BOARDOUTLINE" || recType === "REGION") {
      const vertices = extractPolygonVertices(rec, recUnit);
      if (vertices.length < 3) continue;

      const isOutline =
        recType === "BOARDOUTLINE" ||
        rec["ISBOARDOUTLINE"]?.toUpperCase() === "TRUE" ||
        rec["KIND"]?.toUpperCase() === "BOARDOUTLINE" ||
        rec["LAYER"]?.toUpperCase() === "BOARD" ||
        rec["LAYER"]?.toUpperCase() === "BOARDOUTLINE";
      const isKeepout = rec["ISKEEPOUT"]?.toUpperCase() === "TRUE" || rec["LAYER"]?.toUpperCase().includes("KEEPOUT");

      if (isOutline) {
        outline = { vertices };
      } else if (isKeepout) {
        const layerInfo = mapAltiumLayer(rec["LAYER"] ?? "ALL");
        keepouts.push({
          layer: layerInfo.canonical === "Keepout" ? "ALL" : layerInfo.canonical,
          vertices,
          noTracks: true,
          noVias: true,
        });
      } else {
        const layerInfo = mapAltiumLayer(rec["LAYER"] ?? "TOP");
        if (isCopperLayer(layerInfo.canonical)) {
          zones.push({
            net: resolveNetName(rec["NET"]),
            layer: layerInfo.canonical,
            vertices,
          });
        }
      }
    }
  }

  // Finalize NetlistGraph
  const components: NetlistComponent[] = [];
  let totalUniquePins = 0;
  for (const [name, comp] of compMap.entries()) {
    const pins = [...(compPinSets.get(name) ?? [])];
    comp.pins = pins;
    totalUniquePins += pins.length;
    components.push(comp);
  }

  const nets: Net[] = [...netPinsMap.entries()].map(([id, pins]) => ({ id, pins }));
  const netlist: NetlistGraph = {
    nets,
    components,
    totalPins: totalUniquePins,
    totalConnections: nets.reduce((acc, n) => acc + Math.max(0, n.pins.length - 1), 0),
  };

  const layout: PCBLayout = {
    traces,
    pads,
    vias,
    outline,
    netlist,
  };
  if (arcs.length > 0) layout.arcs = arcs;
  if (zones.length > 0) layout.zones = zones;
  if (keepouts.length > 0) layout.keepouts = keepouts;
  if (graphicLines.length > 0) layout.graphicLines = graphicLines;
  if (Object.keys(bom).length > 0) layout.bom = bom;

  return {
    layout,
    warnings,
    stats: {
      components: compSeq > 0 ? compSeq : components.length,
      pads: pads.length,
      tracks: trackCount,
      vias: vias.length,
      nets: nets.length,
    },
  };
}

// ── SchDoc Importer ──

interface SchCompBuilder {
  refDes: string;
  value: string;
  footprint: string;
  hasExplicitValueParam: boolean;
}

/**
 * Parse an Altium Designer ASCII schematic document (`.SchDoc`) into
 * component and net name summaries.
 */
export function parseAltiumAsciiSchDoc(source: string): AltiumSchematicImportResult {
  const warnings: string[] = [];
  const records = parseAltiumRecords(source);

  if (records.length === 0) {
    warnings.push("No Altium ASCII records found in SchDoc input.");
    return { components: [], nets: [], warnings };
  }

  const compByRecordIdx = new Map<number, SchCompBuilder>();
  const components: SchCompBuilder[] = [];
  const netSet = new Set<string>();

  for (let idx = 0; idx < records.length; idx++) {
    const rec = records[idx]!;
    const recType = rec["RECORD"]!.toUpperCase();

    if (recType === "1" || recType === "COMPONENT") {
      const refDes = rec["DESIGNATOR"] ?? rec["NAME"] ?? "";
      const value = rec["COMMENT"] ?? rec["VALUE"] ?? rec["LIBREFERENCE"] ?? "";
      const footprint = rec["FOOTPRINT"] ?? rec["PACKAGEREFERENCE"] ?? rec["PATTERN"] ?? "";
      const builder: SchCompBuilder = {
        refDes,
        value,
        footprint,
        hasExplicitValueParam: false,
      };
      compByRecordIdx.set(idx, builder);
      const sheetIdx = rec["INDEXINSHEET"];
      if (sheetIdx !== undefined) {
        const parsedIdx = Number.parseInt(sheetIdx, 10);
        if (Number.isInteger(parsedIdx) && !compByRecordIdx.has(parsedIdx)) {
          compByRecordIdx.set(parsedIdx, builder);
        }
      }
      components.push(builder);
    } else if (recType === "34") {
      // Designator record attached to a parent component
      const ownerIdx = Number.parseInt(rec["OWNERINDEX"] ?? "-1", 10);
      const owner = compByRecordIdx.get(ownerIdx);
      const text = rec["TEXT"] ?? "";
      if (owner && text) {
        owner.refDes = text;
      }
    } else if (recType === "41") {
      // Parameter record attached to a parent component
      const ownerIdx = Number.parseInt(rec["OWNERINDEX"] ?? "-1", 10);
      const owner = compByRecordIdx.get(ownerIdx);
      if (!owner) continue;
      const paramName = (rec["NAME"] ?? "").trim().toUpperCase();
      const paramVal = rec["TEXT"] ?? "";
      if (!paramVal) continue;

      if (paramName === "VALUE") {
        owner.value = paramVal;
        owner.hasExplicitValueParam = true;
      } else if (paramName === "COMMENT" && !owner.hasExplicitValueParam) {
        owner.value = paramVal;
      } else if (paramName === "FOOTPRINT" || paramName === "PCBFOOTPRINT" || paramName === "PACKAGE") {
        owner.footprint = paramVal;
      } else if (paramName === "DESIGNATOR" && !owner.refDes) {
        owner.refDes = paramVal;
      }
    } else if (recType === "45") {
      // Implementation model (PCB footprint link)
      const ownerIdx = Number.parseInt(rec["OWNERINDEX"] ?? "-1", 10);
      const owner = compByRecordIdx.get(ownerIdx);
      const modelType = (rec["MODELTYPE"] ?? "").toUpperCase();
      const modelName = rec["MODELNAME"] ?? "";
      if (owner && modelName && (modelType === "PCBLIB" || modelType === "") && !owner.footprint) {
        owner.footprint = modelName;
      }
    } else if (recType === "17" || recType === "25") {
      // RECORD=17: Power Port, RECORD=25: Net Label
      const netName = (rec["TEXT"] ?? rec["NAME"] ?? "").trim();
      if (netName) {
        netSet.add(netName);
      }
    }
  }

  return {
    components: components
      .filter((c) => c.refDes.length > 0 || c.value.length > 0 || c.footprint.length > 0)
      .map(({ refDes, value, footprint }) => ({ refDes, value, footprint })),
    nets: [...netSet],
    warnings,
  };
}
