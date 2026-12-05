// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Clean-room EasyEDA Pro (.epro / .epcb / .esch / JSON) Importer & JLCPCB BOM/CPL Exporter.
 *
 * Parses EasyEDA Pro ZIP archives (`.epro`), line-delimited ASCII PCB/schematic records
 * (`.epcb` / `.esch`), and structured EasyEDA Pro JSON exports into ModelScript's
 * canonical `PCBLayout`, netlist, and JLCPCB assembly CSV outputs without external dependencies.
 */

import { readZipEntries, readZipTextEntry } from "@modelscript/runtime";
import type {
  BoardOutline,
  BomEntry,
  CopperZone,
  LayerStackup,
  PCBLayout,
  PadDefinition,
  PcbGraphicLine,
  PcbGraphicText,
  TraceArc,
  TraceSegment,
  ViaDefinition,
} from "../gerber.js";
import type { Net, NetlistComponent, NetlistGraph, NetlistPin } from "../netlist.js";

// ── Public Types ──

export interface EasyEdaProLayerInfo {
  id: string;
  name: string;
  canonicalName: string;
  type: LayerStackup["type"];
}

export interface EasyEdaProBoardImportResult {
  layout: PCBLayout;
  lcscParts: Record<string, string>;
  layers: EasyEdaProLayerInfo[];
  warnings: string[];
  stats: {
    components: number;
    pads: number;
    traces: number;
    arcs: number;
    vias: number;
    nets: number;
    zones: number;
    lcscPartCount: number;
  };
}

export interface EasyEdaProSchematicComponent {
  refdes: string;
  name: string;
  value: string;
  footprint: string;
  lcscPart?: string;
  mpn?: string;
  pins: string[];
}

export interface EasyEdaProSchematicNet {
  name: string;
  pins: string[];
}

export interface EasyEdaProSchematicImportResult {
  components: EasyEdaProSchematicComponent[];
  nets: EasyEdaProSchematicNet[];
  lcscParts: Record<string, string>;
  warnings: string[];
}

export interface JlcpcbBomRow {
  comment: string;
  designator: string;
  footprint: string;
  lcscPart: string;
  quantity: number;
}

export interface JlcpcbCplRow {
  designator: string;
  val: string;
  package: string;
  midX: number;
  midY: number;
  rotation: number;
  layer: "Top" | "Bottom";
}

export interface JlcpcbExportResult {
  bomCsv: string;
  cplCsv: string;
  bomRows: JlcpcbBomRow[];
  cplRows: JlcpcbCplRow[];
  missingLcscDesignators: string[];
}

// ── Generic Helpers ──

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

function normalizeAngleDeg(deg: number): number {
  const norm = ((deg % 360) + 360) % 360;
  return Math.abs(norm - 360) < 1e-6 ? 0 : round6(norm);
}

function resolveUnitScaleMm(unitRaw: unknown): number {
  if (typeof unitRaw !== "string") return 1;
  const u = unitRaw.trim().toLowerCase();
  if (u === "mil" || u === "mils") return 0.0254;
  if (u === "10mil") return 0.254;
  if (u === "inch" || u === "in" || u === "inches") return 25.4;
  if (u === "um" || u === "micron" || u === "microns") return 0.001;
  return 1;
}

function isZipBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06)
  );
}

function extractStringAttr(attrs: JsonRecord | undefined, keys: string[]): string | undefined {
  if (!attrs) return undefined;
  for (const key of keys) {
    const direct = asString(attrs[key]);
    if (direct) return direct;
  }
  // Case-insensitive fallback
  const lowerMap = new Map<string, unknown>();
  for (const [k, v] of Object.entries(attrs)) {
    lowerMap.set(k.trim().toLowerCase(), v);
  }
  for (const key of keys) {
    const val = asString(lowerMap.get(key.trim().toLowerCase()));
    if (val) return val;
  }
  return undefined;
}

const LCSC_ATTR_KEYS = [
  "lcsc",
  "lcscPart",
  "lcscPartNumber",
  "lcsc_part",
  "LCSC Part",
  "LCSC Part #",
  "Supplier Part",
  "SupplierPart",
  "LCSC",
  "C_Number",
];

const MPN_ATTR_KEYS = ["mpn", "MPN", "manufacturerPart", "Manufacturer Part", "Manufacturer_Part"];

// ── Layer Mapping ──

function mapEasyEdaLayer(
  layerRaw: unknown,
  layerLookup: Map<string, EasyEdaProLayerInfo>,
): { canonical: string; type: LayerStackup["type"]; side: LayerStackup["side"] } {
  const key = asString(layerRaw) ?? "1";
  const mapped = layerLookup.get(key) ?? layerLookup.get(key.toLowerCase());
  if (mapped) {
    return {
      canonical: mapped.canonicalName,
      type: mapped.type,
      side: inferLayerSide(mapped.canonicalName),
    };
  }

  const lower = key.toLowerCase();
  if (
    key === "1" ||
    lower === "top" ||
    lower === "toplayer" ||
    lower === "topcopper" ||
    lower === "f.cu" ||
    lower === "top_copper"
  ) {
    return { canonical: "TopCopper", type: "CONDUCTOR", side: "TOP" };
  }
  if (
    key === "2" ||
    lower === "bottom" ||
    lower === "bottomlayer" ||
    lower === "bottomcopper" ||
    lower === "b.cu" ||
    lower === "bottom_copper"
  ) {
    return { canonical: "BottomCopper", type: "CONDUCTOR", side: "BOTTOM" };
  }
  if (
    key === "3" ||
    lower === "topsilk" ||
    lower === "topsilklayer" ||
    lower === "topsilkscreen" ||
    lower === "f.silks" ||
    lower === "f.silkscreen"
  ) {
    return { canonical: "TopSilkscreen", type: "SILKSCREEN", side: "TOP" };
  }
  if (
    key === "4" ||
    lower === "bottomsilk" ||
    lower === "bottomsilklayer" ||
    lower === "bottomsilkscreen" ||
    lower === "b.silks" ||
    lower === "b.silkscreen"
  ) {
    return { canonical: "BottomSilkscreen", type: "SILKSCREEN", side: "BOTTOM" };
  }
  if (key === "5" || lower === "toppaste" || lower === "toppastelayer" || lower === "f.paste") {
    return { canonical: "TopPasteMask", type: "PASTEMASK", side: "TOP" };
  }
  if (key === "6" || lower === "bottompaste" || lower === "bottompastelayer" || lower === "b.paste") {
    return { canonical: "BottomPasteMask", type: "PASTEMASK", side: "BOTTOM" };
  }
  if (
    key === "7" ||
    lower === "topsoldermask" ||
    lower === "topsoldermasklayer" ||
    lower === "topmask" ||
    lower === "f.mask"
  ) {
    return { canonical: "TopSolderMask", type: "SOLDERMASK", side: "TOP" };
  }
  if (
    key === "8" ||
    lower === "bottomsoldermask" ||
    lower === "bottomsoldermasklayer" ||
    lower === "bottommask" ||
    lower === "b.mask"
  ) {
    return { canonical: "BottomSolderMask", type: "SOLDERMASK", side: "BOTTOM" };
  }
  if (key === "11" || key === "10" || lower === "boardoutline" || lower === "outline" || lower === "edge.cuts") {
    return { canonical: "BoardOutline", type: "OTHER", side: "ALL" };
  }
  if (key === "12" || lower === "multi-layer" || lower === "multilayer" || lower === "all" || lower === "*.cu") {
    return { canonical: "MultiLayer", type: "CONDUCTOR", side: "ALL" };
  }

  const innerMatch = /^(?:inner(?:copper)?|in)(\d+)(?:\.cu)?$/i.exec(key);
  if (innerMatch) {
    return { canonical: `InnerCopper${innerMatch[1]!}`, type: "CONDUCTOR", side: "INTERNAL" };
  }

  const numId = Number.parseInt(key, 10);
  if (Number.isInteger(numId) && String(numId) === key && numId >= 15 && numId <= 46) {
    return { canonical: `InnerCopper${numId - 14}`, type: "CONDUCTOR", side: "INTERNAL" };
  }

  return { canonical: key, type: "OTHER", side: "ALL" };
}

function inferLayerSide(canonical: string): NonNullable<LayerStackup["side"]> {
  const lower = canonical.toLowerCase();
  if (lower.startsWith("top")) return "TOP";
  if (lower.startsWith("bottom")) return "BOTTOM";
  if (lower.startsWith("inner")) return "INTERNAL";
  return "ALL";
}

function mirrorSideLayer(layer: string): string {
  if (layer === "TopCopper") return "BottomCopper";
  if (layer === "BottomCopper") return "TopCopper";
  if (layer === "TopSilkscreen") return "BottomSilkscreen";
  if (layer === "BottomSilkscreen") return "TopSilkscreen";
  if (layer === "TopSolderMask") return "BottomSolderMask";
  if (layer === "BottomSolderMask") return "TopSolderMask";
  if (layer === "TopPasteMask") return "BottomPasteMask";
  if (layer === "BottomPasteMask") return "TopPasteMask";
  return layer;
}

// ── Geometry & Outline Helpers ──

function transformLocalPoint(
  lx: number,
  ly: number,
  cx: number,
  cy: number,
  angleDeg: number,
  mirrored: boolean,
): [number, number] {
  const mx = mirrored ? -lx : lx;
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [round6(cx + mx * cos - ly * sin), round6(cy + mx * sin + ly * cos)];
}

function parsePoint2D(raw: unknown, scale: number): [number, number] | null {
  if (Array.isArray(raw) && raw.length >= 2) {
    const x = asNumber(raw[0]);
    const y = asNumber(raw[1]);
    if (x !== undefined && y !== undefined) {
      return [round6(x * scale), round6(y * scale)];
    }
  }
  if (isRecord(raw)) {
    const x = asNumber(raw["x"] ?? raw["X"]);
    const y = asNumber(raw["y"] ?? raw["Y"]);
    if (x !== undefined && y !== undefined) {
      return [round6(x * scale), round6(y * scale)];
    }
  }
  return null;
}

function extractPolygonVertices(raw: unknown, scale: number): [number, number][] {
  if (!Array.isArray(raw)) return [];
  const pts: [number, number][] = [];

  // Array of [x, y] or { x, y }
  if (raw.length > 0 && (Array.isArray(raw[0]) || isRecord(raw[0]))) {
    for (const item of raw) {
      const pt = parsePoint2D(item, scale);
      if (pt) pts.push(pt);
    }
    return pts;
  }

  // Flat EasyEDA Pro path tokens: [x1, y1, "L", x2, y2, ...] or [x1, y1, x2, y2, ...]
  let idx = 0;
  while (idx < raw.length) {
    const item = raw[idx];
    if (typeof item === "string") {
      idx++;
      continue;
    }
    const x = asNumber(item);
    const y = idx + 1 < raw.length ? asNumber(raw[idx + 1]) : undefined;
    if (x !== undefined && y !== undefined) {
      pts.push([round6(x * scale), round6(y * scale)]);
      idx += 2;
    } else {
      idx++;
    }
  }
  return pts;
}

function polygonAreaAbs(verts: [number, number][]): number {
  let area = 0;
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i]!;
    const b = verts[(i + 1) % verts.length]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(area) * 0.5;
}

function pointsClose(a: [number, number], b: [number, number], eps = 1e-3): boolean {
  return Math.hypot(a[0] - b[0], a[1] - b[1]) <= eps;
}

function chainPolylinesToLoops(polylines: [number, number][][]): [number, number][][] {
  const remaining = polylines.filter((p) => p.length >= 2).map((p) => [...p]);
  const loops: [number, number][][] = [];

  while (remaining.length > 0) {
    const chain = remaining.shift()!;
    let extended = true;
    while (extended) {
      extended = false;
      const head = chain[0]!;
      const tail = chain[chain.length - 1]!;
      if (chain.length >= 3 && pointsClose(head, tail)) break;

      for (let i = 0; i < remaining.length; i++) {
        const seg = remaining[i]!;
        const sStart = seg[0]!;
        const sEnd = seg[seg.length - 1]!;
        if (pointsClose(tail, sStart)) {
          chain.push(...seg.slice(1));
          remaining.splice(i, 1);
          extended = true;
          break;
        }
        if (pointsClose(tail, sEnd)) {
          chain.push(...[...seg].reverse().slice(1));
          remaining.splice(i, 1);
          extended = true;
          break;
        }
        if (pointsClose(head, sEnd)) {
          chain.unshift(...seg.slice(0, -1));
          remaining.splice(i, 1);
          extended = true;
          break;
        }
        if (pointsClose(head, sStart)) {
          chain.unshift(...[...seg].reverse().slice(0, -1));
          remaining.splice(i, 1);
          extended = true;
          break;
        }
      }
    }

    if (chain.length >= 2 && pointsClose(chain[0]!, chain[chain.length - 1]!)) {
      chain.pop();
    }
    if (chain.length >= 3) {
      loops.push(chain);
    }
  }

  loops.sort((a, b) => polygonAreaAbs(b) - polygonAreaAbs(a));
  return loops;
}

function mapPadShape(rawShape: unknown): PadDefinition["shape"] {
  const s = (asString(rawShape) ?? "rect").toLowerCase();
  if (s === "circle" || s === "round") return "circle";
  if (s === "oval" || s === "ellipse" || s === "oblong") return "oval";
  if (s === "roundrect" || s === "round_rect" || s === "rounded_rect") return "roundrect";
  return "rect";
}

// ── Archive & NDJSON Normalization ──

interface EproProjectContext {
  deviceLcscMap: Map<string, string>;
  deviceFootprintMap: Map<string, string>;
  deviceMpnMap: Map<string, string>;
}

function extractArchiveTexts(
  zipBytes: Uint8Array,
  warnings: string[],
): {
  boardTexts: string[];
  schematicTexts: string[];
  projectCtx: EproProjectContext;
} {
  const entries = readZipEntries(zipBytes);
  const boardTexts: string[] = [];
  const schematicTexts: string[] = [];
  const projectCtx: EproProjectContext = {
    deviceLcscMap: new Map(),
    deviceFootprintMap: new Map(),
    deviceMpnMap: new Map(),
  };

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const lower = entry.name.toLowerCase();

    if (lower === "project.json" || lower.endsWith("/project.json")) {
      const txt = readZipTextEntry(zipBytes, entry.name);
      if (txt) {
        try {
          const proj = JSON.parse(txt) as unknown;
          if (isRecord(proj) && isRecord(proj["devices"])) {
            for (const [devId, devVal] of Object.entries(proj["devices"])) {
              if (!isRecord(devVal)) continue;
              const attrs = isRecord(devVal["attributes"]) ? devVal["attributes"] : devVal;
              const lcsc = extractStringAttr(attrs, LCSC_ATTR_KEYS);
              if (lcsc) projectCtx.deviceLcscMap.set(devId, lcsc);
              const fp = extractStringAttr(attrs, ["footprint", "Footprint", "package"]);
              if (fp) projectCtx.deviceFootprintMap.set(devId, fp);
              const mpn = extractStringAttr(attrs, MPN_ATTR_KEYS);
              if (mpn) projectCtx.deviceMpnMap.set(devId, mpn);
            }
          }
        } catch {
          warnings.push(`Malformed project.json in .epro archive.`);
        }
      }
      continue;
    }

    if (lower.endsWith(".edev")) {
      const txt = readZipTextEntry(zipBytes, entry.name);
      if (txt) {
        const devId =
          entry.name
            .split("/")
            .pop()
            ?.replace(/\.edev$/i, "") ?? entry.name;
        try {
          const devObj = JSON.parse(txt) as unknown;
          if (isRecord(devObj)) {
            const attrs = isRecord(devObj["attributes"]) ? devObj["attributes"] : devObj;
            const lcsc = extractStringAttr(attrs, LCSC_ATTR_KEYS);
            if (lcsc) projectCtx.deviceLcscMap.set(devId, lcsc);
            const fp = extractStringAttr(attrs, ["footprint", "Footprint", "package"]);
            if (fp) projectCtx.deviceFootprintMap.set(devId, fp);
            const mpn = extractStringAttr(attrs, MPN_ATTR_KEYS);
            if (mpn) projectCtx.deviceMpnMap.set(devId, mpn);
          }
        } catch {
          // Ignore non-JSON .edev line-based metadata unless needed
          for (const line of txt.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("[")) continue;
            try {
              const arr = JSON.parse(trimmed) as unknown[];
              if (arr[0] === "ATTR" && typeof arr[2] === "string" && typeof arr[3] === "string") {
                if (LCSC_ATTR_KEYS.some((k) => k.toLowerCase() === arr[2]!.toString().toLowerCase())) {
                  projectCtx.deviceLcscMap.set(devId, arr[3]);
                }
              }
            } catch {
              // skip
            }
          }
        }
      }
      continue;
    }

    if (lower.endsWith(".epcb") || lower.endsWith("board.json") || lower.endsWith("pcb.json")) {
      const txt = readZipTextEntry(zipBytes, entry.name);
      if (txt) boardTexts.push(txt);
    } else if (lower.endsWith(".esch") || lower.endsWith("schematic.json") || lower.endsWith("sch.json")) {
      const txt = readZipTextEntry(zipBytes, entry.name);
      if (txt) schematicTexts.push(txt);
    }
  }

  return { boardTexts, schematicTexts, projectCtx };
}

function parseNdjsonRecords(text: string, warnings: string[]): unknown[][] {
  const records: unknown[][] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#")) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) {
        records.push(parsed);
      }
    } catch {
      warnings.push(`Failed to parse EasyEDA Pro NDJSON record at line ${i + 1}.`);
    }
  }
  return records;
}

function convertNdjsonBoardToStructured(records: unknown[][]): JsonRecord {
  const layers: JsonRecord[] = [];
  const componentsById = new Map<string, JsonRecord>();
  const pads: JsonRecord[] = [];
  const traces: JsonRecord[] = [];
  const arcs: JsonRecord[] = [];
  const vias: JsonRecord[] = [];
  const zones: JsonRecord[] = [];
  const outlinePolys: unknown[] = [];
  const graphicLines: JsonRecord[] = [];
  const graphicTexts: JsonRecord[] = [];
  const nets: JsonRecord[] = [];
  let unit = "mm";

  for (const rec of records) {
    const kind = asString(rec[0])?.toUpperCase();
    if (!kind) continue;

    if (kind === "HEAD") {
      const meta = isRecord(rec[1]) ? rec[1] : undefined;
      const u = asString(meta?.["unit"] ?? meta?.["units"]);
      if (u) unit = u;
      continue;
    }

    if (kind === "CANVAS") {
      const meta = isRecord(rec[1]) ? rec[1] : undefined;
      const u = asString(meta?.["unit"] ?? meta?.["units"]);
      if (u) unit = u;
      continue;
    }

    if (kind === "LAYER") {
      if (isRecord(rec[1])) {
        layers.push(rec[1]);
      } else {
        layers.push({
          id: rec[1],
          name: rec[2],
          type: rec[3],
        });
      }
      continue;
    }

    if (kind === "NET") {
      if (isRecord(rec[1])) {
        nets.push(rec[1]);
      } else if (asString(rec[1])) {
        nets.push({ name: rec[1] });
      }
      continue;
    }

    if (kind === "COMPONENT") {
      if (isRecord(rec[1])) {
        const comp = { ...rec[1] };
        const id = asString(comp["id"] ?? comp["designator"] ?? comp["name"]) ?? `comp_${componentsById.size + 1}`;
        componentsById.set(id, comp);
      } else {
        // ["COMPONENT", id, lock, layer, x, y, rotation, attrs?]
        const id = asString(rec[1]) ?? `comp_${componentsById.size + 1}`;
        const attrs = isRecord(rec[7]) ? rec[7] : {};
        const comp: JsonRecord = {
          id,
          layer: rec[3] ?? "1",
          x: rec[4] ?? 0,
          y: rec[5] ?? 0,
          rotation: rec[6] ?? 0,
          attributes: attrs,
        };
        const des = extractStringAttr(attrs, ["designator", "refDes", "name"]);
        if (des) comp["designator"] = des;
        componentsById.set(id, comp);
      }
      continue;
    }

    if (kind === "ATTR") {
      // Supports ["ATTR", attrId, lock, parentId, layer, x, y, key, value] or ["ATTR", parentId, key, value]
      let parentId: string | undefined;
      let key: string | undefined;
      let val: unknown;
      if (isRecord(rec[1])) {
        parentId = asString(rec[1]["parentId"] ?? rec[1]["componentId"]);
        key = asString(rec[1]["key"] ?? rec[1]["name"]);
        val = rec[1]["value"];
      } else if (rec.length >= 9) {
        parentId = asString(rec[3]);
        key = asString(rec[7]);
        val = rec[8];
      } else if (rec.length >= 4) {
        parentId = asString(rec[1]);
        key = asString(rec[2]);
        val = rec[3];
      }

      if (parentId && key) {
        const comp = componentsById.get(parentId);
        if (comp) {
          const attrs = isRecord(comp["attributes"]) ? comp["attributes"] : {};
          attrs[key] = val;
          comp["attributes"] = attrs;
          const lowerK = key.toLowerCase();
          if (lowerK === "designator" || lowerK === "refdes" || lowerK === "name") {
            comp["designator"] = val;
          } else if (lowerK === "value" || lowerK === "comment") {
            comp["value"] = val;
          } else if (lowerK === "footprint" || lowerK === "package") {
            comp["footprint"] = val;
          } else if (LCSC_ATTR_KEYS.some((k) => k.toLowerCase() === lowerK)) {
            comp["lcsc"] = val;
          } else if (MPN_ATTR_KEYS.some((k) => k.toLowerCase() === lowerK)) {
            comp["mpn"] = val;
          }
        }
      }
      continue;
    }

    if (kind === "PAD") {
      if (isRecord(rec[1])) {
        pads.push(rec[1]);
      } else {
        // ["PAD", id, lock, parentId, layer, pin, net, shape, x, y, width, height, rotation, holeW, holeH]
        pads.push({
          id: rec[1],
          componentId: rec[3],
          layer: rec[4] ?? "1",
          pin: rec[5] ?? "1",
          net: rec[6] ?? "",
          shape: rec[7] ?? "RECT",
          x: rec[8] ?? 0,
          y: rec[9] ?? 0,
          width: rec[10] ?? 1.0,
          height: rec[11] ?? 1.0,
          rotation: rec[12] ?? 0,
          drill: rec[13] ?? 0,
          drillHeight: rec[14] ?? 0,
        });
      }
      continue;
    }

    if (kind === "TRACK" || kind === "LINE" || kind === "WIRE") {
      if (isRecord(rec[1])) {
        traces.push(rec[1]);
      } else {
        // ["TRACK", id, lock, net, layer, width, x1, y1, x2, y2]
        const layerVal = rec[4] ?? "1";
        const lStr = String(layerVal).toLowerCase();
        if (lStr === "11" || lStr === "10" || lStr === "boardoutline" || lStr === "outline") {
          outlinePolys.push([
            [rec[6], rec[7]],
            [rec[8], rec[9]],
          ]);
        } else if (lStr === "3" || lStr === "4" || lStr === "topsilk" || lStr === "bottomsilk") {
          graphicLines.push({
            x1: rec[6],
            y1: rec[7],
            x2: rec[8],
            y2: rec[9],
            width: rec[5] ?? 0.15,
            layer: layerVal,
          });
        } else {
          traces.push({
            net: rec[3] ?? "",
            layer: layerVal,
            width: rec[5] ?? 0.25,
            x1: rec[6] ?? 0,
            y1: rec[7] ?? 0,
            x2: rec[8] ?? 0,
            y2: rec[9] ?? 0,
          });
        }
      }
      continue;
    }

    if (kind === "ARC") {
      if (isRecord(rec[1])) {
        arcs.push(rec[1]);
      } else {
        arcs.push({
          net: rec[3] ?? "",
          layer: rec[4] ?? "1",
          width: rec[5] ?? 0.25,
          x1: rec[6] ?? 0,
          y1: rec[7] ?? 0,
          mx: rec[8] ?? 0,
          my: rec[9] ?? 0,
          x2: rec[10] ?? 0,
          y2: rec[11] ?? 0,
        });
      }
      continue;
    }

    if (kind === "VIA") {
      if (isRecord(rec[1])) {
        vias.push(rec[1]);
      } else {
        // ["VIA", id, lock, net, x, y, drill, diameter]
        vias.push({
          net: rec[3] ?? "",
          x: rec[4] ?? 0,
          y: rec[5] ?? 0,
          drill: rec[6] ?? 0.3,
          diameter: rec[7] ?? 0.6,
        });
      }
      continue;
    }

    if (kind === "POLY" || kind === "OUTLINE") {
      if (isRecord(rec[1])) {
        const lyr = String(rec[1]["layer"] ?? "11").toLowerCase();
        if (kind === "OUTLINE" || lyr === "11" || lyr === "10" || lyr === "boardoutline" || lyr === "outline") {
          outlinePolys.push(rec[1]["points"] ?? rec[1]["vertices"] ?? rec[1]["path"]);
        } else {
          zones.push(rec[1]);
        }
      } else {
        // ["POLY", id, lock, net, layer, width, pathArray]
        const lyr = String(rec[4] ?? "11").toLowerCase();
        const pathData = rec[6] ?? rec[5];
        if (kind === "OUTLINE" || lyr === "11" || lyr === "10" || lyr === "boardoutline" || lyr === "outline") {
          outlinePolys.push(pathData);
        } else {
          zones.push({
            net: rec[3] ?? "",
            layer: rec[4] ?? "1",
            vertices: pathData,
          });
        }
      }
      continue;
    }

    if (kind === "FILL" || kind === "COPPER_AREA" || kind === "REGION") {
      if (isRecord(rec[1])) {
        zones.push(rec[1]);
      } else {
        zones.push({
          net: rec[3] ?? "",
          layer: rec[4] ?? "1",
          vertices: rec[6] ?? rec[5],
        });
      }
      continue;
    }

    if (kind === "STRING" || kind === "TEXT") {
      if (isRecord(rec[1])) {
        graphicTexts.push(rec[1]);
      } else {
        graphicTexts.push({
          layer: rec[3] ?? "3",
          x: rec[4] ?? 0,
          y: rec[5] ?? 0,
          text: rec[6] ?? "",
          height: rec[7] ?? 1.0,
          strokeWidth: rec[8] ?? 0.15,
          rotation: rec[9] ?? 0,
        });
      }
    }
  }

  return {
    unit,
    layers,
    outlinePolylines: outlinePolys,
    components: [...componentsById.values()],
    pads,
    traces,
    arcs,
    vias,
    zones,
    graphicLines,
    graphicTexts,
    nets,
  };
}

function convertNdjsonSchematicToStructured(records: unknown[][]): JsonRecord {
  const componentsById = new Map<string, JsonRecord>();
  const nets: JsonRecord[] = [];
  const netPinSets = new Map<string, Set<string>>();

  for (const rec of records) {
    const kind = asString(rec[0])?.toUpperCase();
    if (!kind) continue;

    if (kind === "COMPONENT" || kind === "PART" || kind === "SYMBOL") {
      if (isRecord(rec[1])) {
        const comp = { ...rec[1] };
        const id =
          asString(comp["id"] ?? comp["refdes"] ?? comp["designator"] ?? comp["name"]) ??
          `u_${componentsById.size + 1}`;
        componentsById.set(id, comp);
      } else {
        const id = asString(rec[1]) ?? `u_${componentsById.size + 1}`;
        const attrs = isRecord(rec[6]) ? rec[6] : isRecord(rec[5]) ? rec[5] : {};
        componentsById.set(id, {
          id,
          designator: extractStringAttr(attrs, ["designator", "refDes", "name"]) ?? id,
          value: extractStringAttr(attrs, ["value", "comment"]) ?? "",
          footprint: extractStringAttr(attrs, ["footprint", "package"]) ?? "",
          lcsc: extractStringAttr(attrs, LCSC_ATTR_KEYS),
          mpn: extractStringAttr(attrs, MPN_ATTR_KEYS),
          attributes: attrs,
          pins: [],
        });
      }
      continue;
    }

    if (kind === "ATTR") {
      let parentId: string | undefined;
      let key: string | undefined;
      let val: unknown;
      if (isRecord(rec[1])) {
        parentId = asString(rec[1]["parentId"] ?? rec[1]["componentId"]);
        key = asString(rec[1]["key"] ?? rec[1]["name"]);
        val = rec[1]["value"];
      } else if (rec.length >= 9) {
        parentId = asString(rec[3]);
        key = asString(rec[7]);
        val = rec[8];
      } else if (rec.length >= 4) {
        parentId = asString(rec[1]);
        key = asString(rec[2]);
        val = rec[3];
      }
      if (parentId && key) {
        const comp = componentsById.get(parentId);
        if (comp) {
          const attrs = isRecord(comp["attributes"]) ? comp["attributes"] : {};
          attrs[key] = val;
          comp["attributes"] = attrs;
          const lowerK = key.toLowerCase();
          if (lowerK === "designator" || lowerK === "refdes" || lowerK === "name") comp["designator"] = val;
          else if (lowerK === "value" || lowerK === "comment") comp["value"] = val;
          else if (lowerK === "footprint" || lowerK === "package") comp["footprint"] = val;
          else if (LCSC_ATTR_KEYS.some((k) => k.toLowerCase() === lowerK)) comp["lcsc"] = val;
          else if (MPN_ATTR_KEYS.some((k) => k.toLowerCase() === lowerK)) comp["mpn"] = val;
        }
      }
      continue;
    }

    if (kind === "PIN") {
      const parentId = isRecord(rec[1]) ? asString(rec[1]["componentId"] ?? rec[1]["parentId"]) : asString(rec[2]);
      const pinName = isRecord(rec[1]) ? asString(rec[1]["name"] ?? rec[1]["number"]) : asString(rec[3]);
      const netName = isRecord(rec[1]) ? asString(rec[1]["net"]) : asString(rec[4]);
      if (parentId && pinName) {
        const comp = componentsById.get(parentId);
        if (comp) {
          const pins = Array.isArray(comp["pins"]) ? (comp["pins"] as unknown[]) : [];
          pins.push(pinName);
          comp["pins"] = pins;
          if (netName) {
            const refdes = asString(comp["designator"] ?? comp["refdes"] ?? comp["name"] ?? parentId) ?? parentId;
            let set = netPinSets.get(netName);
            if (!set) {
              set = new Set<string>();
              netPinSets.set(netName, set);
            }
            set.add(`${refdes}.${pinName}`);
          }
        }
      }
      continue;
    }

    if (kind === "NET") {
      if (isRecord(rec[1])) {
        nets.push(rec[1]);
      } else {
        const netName = asString(rec[1]);
        if (netName) {
          let set = netPinSets.get(netName);
          if (!set) {
            set = new Set<string>();
            netPinSets.set(netName, set);
          }
          if (Array.isArray(rec[2])) {
            for (const p of rec[2]) {
              const ps = asString(p);
              if (ps) set.add(ps);
            }
          }
        }
      }
    }
  }

  for (const [name, pinSet] of netPinSets.entries()) {
    nets.push({ name, pins: [...pinSet] });
  }

  return {
    components: [...componentsById.values()],
    nets,
  };
}

function parseEasyEdaRawDocument(rawText: string, kind: "board" | "schematic", warnings: string[]): JsonRecord | null {
  const trimmed = rawText.trim();
  if (!trimmed) {
    warnings.push(`Empty EasyEDA Pro ${kind} input.`);
    return null;
  }

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed)) {
        // Unwrap nested board/pcb/schematic containers if present
        if (kind === "board" && isRecord(parsed["board"])) return parsed["board"];
        if (kind === "board" && isRecord(parsed["pcb"])) return parsed["pcb"];
        if (kind === "schematic" && isRecord(parsed["schematic"])) return parsed["schematic"];
        if (kind === "schematic" && isRecord(parsed["sch"])) return parsed["sch"];
        return parsed;
      }
    } catch (err) {
      warnings.push(`Invalid EasyEDA Pro ${kind} JSON: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  // Try JSON array of records or NDJSON
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        if (parsed.length > 0 && Array.isArray(parsed[0])) {
          return kind === "board"
            ? convertNdjsonBoardToStructured(parsed as unknown[][])
            : convertNdjsonSchematicToStructured(parsed as unknown[][]);
        }
        // Single NDJSON line
        if (parsed.length > 0 && typeof parsed[0] === "string") {
          return kind === "board"
            ? convertNdjsonBoardToStructured([parsed])
            : convertNdjsonSchematicToStructured([parsed]);
        }
      }
    } catch {
      // Fall through to line-delimited NDJSON parser
    }
  }

  const ndjsonRecords = parseNdjsonRecords(trimmed, warnings);
  if (ndjsonRecords.length === 0) {
    warnings.push(`No valid EasyEDA Pro ${kind} records found.`);
    return null;
  }
  return kind === "board"
    ? convertNdjsonBoardToStructured(ndjsonRecords)
    : convertNdjsonSchematicToStructured(ndjsonRecords);
}

// ── Board Importer ──

/**
 * Import an EasyEDA Pro board (`.epro` ZIP bytes, `.epcb` ASCII records, or structured JSON)
 * into ModelScript's canonical `PCBLayout` with LCSC part numbers, layer metadata, and statistics.
 */
export function importEasyEdaProBoard(input: string | Uint8Array): EasyEdaProBoardImportResult {
  const warnings: string[] = [];
  let rawBoardDoc: JsonRecord | null = null;
  let projectCtx: EproProjectContext = {
    deviceLcscMap: new Map(),
    deviceFootprintMap: new Map(),
    deviceMpnMap: new Map(),
  };

  if (input instanceof Uint8Array) {
    if (isZipBytes(input)) {
      const extracted = extractArchiveTexts(input, warnings);
      projectCtx = extracted.projectCtx;
      if (extracted.boardTexts.length === 0) {
        warnings.push("No .epcb or board JSON entry found inside .epro archive.");
      } else {
        rawBoardDoc = parseEasyEdaRawDocument(extracted.boardTexts[0]!, "board", warnings);
      }
    } else {
      const text = new TextDecoder("utf-8").decode(input);
      rawBoardDoc = parseEasyEdaRawDocument(text, "board", warnings);
    }
  } else {
    rawBoardDoc = parseEasyEdaRawDocument(input, "board", warnings);
  }

  if (!rawBoardDoc) {
    return {
      layout: {
        traces: [],
        pads: [],
        vias: [],
        outline: null,
        netlist: { nets: [], components: [], totalPins: 0, totalConnections: 0 },
      },
      lcscParts: {},
      layers: [],
      warnings,
      stats: {
        components: 0,
        pads: 0,
        traces: 0,
        arcs: 0,
        vias: 0,
        nets: 0,
        zones: 0,
        lcscPartCount: 0,
      },
    };
  }

  const scale = resolveUnitScaleMm(rawBoardDoc["unit"] ?? rawBoardDoc["units"]);

  // 1. Parse Layers & Stackup
  const layerLookup = new Map<string, EasyEdaProLayerInfo>();
  const layersInfo: EasyEdaProLayerInfo[] = [];
  const stackup: LayerStackup[] = [];
  const rawLayers = rawBoardDoc["layers"];

  const registerLayer = (
    rawId: string,
    rawName: string,
    rawType?: string,
    thicknessMm?: number,
    material?: string,
  ): void => {
    const inferred = mapEasyEdaLayer(rawName || rawId, layerLookup);
    const info: EasyEdaProLayerInfo = {
      id: rawId,
      name: rawName || inferred.canonical,
      canonicalName: inferred.canonical,
      type: rawType ? normalizeStackupType(rawType) : inferred.type,
    };
    layerLookup.set(rawId, info);
    layerLookup.set(rawId.toLowerCase(), info);
    layerLookup.set(info.name.toLowerCase(), info);
    layersInfo.push(info);

    if (
      info.type === "CONDUCTOR" ||
      info.type === "SOLDERMASK" ||
      info.type === "SILKSCREEN" ||
      info.type === "PASTEMASK" ||
      info.type === "DIELECTRIC"
    ) {
      const entry: LayerStackup = {
        name: info.canonicalName,
        type: info.type,
        sequence: stackup.length + 1,
        side: inferLayerSide(info.canonicalName),
      };
      if (thicknessMm !== undefined) entry.thicknessMm = thicknessMm;
      if (material !== undefined) entry.material = material;
      stackup.push(entry);
    }
  };

  if (Array.isArray(rawLayers)) {
    for (let i = 0; i < rawLayers.length; i++) {
      const item = rawLayers[i];
      if (typeof item === "string") {
        registerLayer(String(i + 1), item);
      } else if (isRecord(item)) {
        const id = asString(item["id"] ?? item["number"] ?? i + 1) ?? String(i + 1);
        const name = asString(item["name"] ?? item["canonicalName"] ?? item["title"]) ?? id;
        const type = asString(item["type"]);
        const thicknessMm = asNumber(item["thicknessMm"] ?? item["thickness"]);
        const material = asString(item["material"]);
        registerLayer(id, name, type, thicknessMm, material);
      }
    }
  } else if (isRecord(rawLayers)) {
    for (const [id, val] of Object.entries(rawLayers)) {
      if (typeof val === "string") {
        registerLayer(id, val);
      } else if (isRecord(val)) {
        registerLayer(
          id,
          asString(val["name"] ?? val["title"]) ?? id,
          asString(val["type"]),
          asNumber(val["thicknessMm"] ?? val["thickness"]),
          asString(val["material"]),
        );
      }
    }
  }

  // 2. Parse Board Outline
  let outline: BoardOutline | null = null;
  const outlinePolylines: [number, number][][] = [];
  const rawOutline = rawBoardDoc["outline"] ?? rawBoardDoc["boardOutline"] ?? rawBoardDoc["BoardOutline"];

  if (Array.isArray(rawOutline)) {
    const first = rawOutline[0];
    if (isRecord(first) && ("start" in first || "x1" in first)) {
      for (const seg of rawOutline) {
        if (!isRecord(seg)) continue;
        const p1 =
          parsePoint2D(seg["start"], scale) ??
          (asNumber(seg["x1"]) !== undefined && asNumber(seg["y1"]) !== undefined
            ? ([round6(asNumber(seg["x1"])! * scale), round6(asNumber(seg["y1"])! * scale)] as [number, number])
            : null);
        const p2 =
          parsePoint2D(seg["end"], scale) ??
          (asNumber(seg["x2"]) !== undefined && asNumber(seg["y2"]) !== undefined
            ? ([round6(asNumber(seg["x2"])! * scale), round6(asNumber(seg["y2"])! * scale)] as [number, number])
            : null);
        if (p1 && p2) outlinePolylines.push([p1, p2]);
      }
    } else {
      const verts = extractPolygonVertices(rawOutline, scale);
      if (verts.length >= 3) {
        outline = { vertices: verts };
      }
    }
  } else if (isRecord(rawOutline)) {
    const verts = extractPolygonVertices(rawOutline["vertices"] ?? rawOutline["points"], scale);
    if (verts.length >= 3) {
      outline = { vertices: verts };
      const rawHoles = rawOutline["holes"];
      if (Array.isArray(rawHoles)) {
        const holes: [number, number][][] = [];
        for (const h of rawHoles) {
          const hv = extractPolygonVertices(h, scale);
          if (hv.length >= 3) holes.push(hv);
        }
        if (holes.length > 0) outline.holes = holes;
      }
    }
  }

  if (Array.isArray(rawBoardDoc["outlinePolylines"])) {
    for (const poly of rawBoardDoc["outlinePolylines"]) {
      const verts = extractPolygonVertices(poly, scale);
      if (verts.length >= 2) outlinePolylines.push(verts);
    }
  }

  if (!outline && outlinePolylines.length > 0) {
    const loops = chainPolylinesToLoops(outlinePolylines);
    if (loops.length > 0) {
      outline = { vertices: loops[0]! };
      if (loops.length > 1) outline.holes = loops.slice(1);
    }
  }

  // 3. Parse Components, LCSC Parts, and Component-Local Pads
  const components: NetlistComponent[] = [];
  const bom: Record<string, BomEntry> = {};
  const lcscParts: Record<string, string> = {};
  const pads: PadDefinition[] = [];
  const compIdToDes = new Map<string, string>();
  const compPinsMap = new Map<string, Set<string>>();
  const compLayerMap = new Map<string, string>();
  const padNetMap = new Map<string, string>();
  const netPinsMap = new Map<string, Map<string, NetlistPin>>();

  const ensureNetPin = (netName: string, compName: string, pinName: string): void => {
    if (!netName) return;
    let map = netPinsMap.get(netName);
    if (!map) {
      map = new Map<string, NetlistPin>();
      netPinsMap.set(netName, map);
    }
    const full = `${compName}.${pinName}`;
    if (!map.has(full)) {
      map.set(full, { name: full, component: compName, localName: pinName });
    }
    padNetMap.set(full, netName);
    let pinSet = compPinsMap.get(compName);
    if (!pinSet) {
      pinSet = new Set<string>();
      compPinsMap.set(compName, pinSet);
    }
    pinSet.add(pinName);
  };

  // Pre-seed explicit nets if present
  const rawNets = rawBoardDoc["nets"];
  if (Array.isArray(rawNets)) {
    for (const n of rawNets) {
      if (typeof n === "string") {
        if (!netPinsMap.has(n)) netPinsMap.set(n, new Map());
      } else if (isRecord(n)) {
        const netName = asString(n["name"] ?? n["id"]);
        if (!netName) continue;
        if (!netPinsMap.has(netName)) netPinsMap.set(netName, new Map());
        const pins = n["pins"];
        if (Array.isArray(pins)) {
          for (const p of pins) {
            if (typeof p === "string") {
              const dot = p.indexOf(".");
              if (dot > 0) {
                ensureNetPin(netName, p.slice(0, dot), p.slice(dot + 1));
              }
            } else if (isRecord(p)) {
              const comp = asString(p["component"] ?? p["refDes"] ?? p["element"]);
              const pin = asString(p["pin"] ?? p["localName"] ?? p["pad"]);
              if (comp && pin) ensureNetPin(netName, comp, pin);
            }
          }
        }
      }
    }
  }

  const rawComponents = rawBoardDoc["components"] ?? rawBoardDoc["parts"] ?? rawBoardDoc["elements"];
  if (Array.isArray(rawComponents)) {
    for (let idx = 0; idx < rawComponents.length; idx++) {
      const c = rawComponents[idx];
      if (!isRecord(c)) continue;
      const attrs = isRecord(c["attributes"]) ? c["attributes"] : undefined;
      const rawId = asString(c["id"]);
      const designator =
        asString(c["designator"] ?? c["refDes"] ?? c["refdes"] ?? c["name"]) ??
        extractStringAttr(attrs, ["designator", "refDes", "name"]) ??
        rawId ??
        `U${idx + 1}`;

      if (rawId) compIdToDes.set(rawId, designator);
      compIdToDes.set(designator, designator);

      const devId = asString(c["deviceId"] ?? c["device"]);
      const value =
        asString(c["value"] ?? c["val"] ?? c["comment"]) ??
        extractStringAttr(attrs, ["value", "Value", "comment"]) ??
        "";
      const footprint =
        asString(c["footprint"] ?? c["package"] ?? c["pkg"]) ??
        extractStringAttr(attrs, ["footprint", "Footprint", "package"]) ??
        (devId ? projectCtx.deviceFootprintMap.get(devId) : undefined) ??
        "";
      const lcsc =
        asString(c["lcsc"] ?? c["lcscPart"] ?? c["lcscPartNumber"] ?? c["supplierPart"]) ??
        extractStringAttr(attrs, LCSC_ATTR_KEYS) ??
        (devId ? projectCtx.deviceLcscMap.get(devId) : undefined);
      const mpn =
        asString(c["mpn"] ?? c["manufacturerPart"]) ??
        extractStringAttr(attrs, MPN_ATTR_KEYS) ??
        (devId ? projectCtx.deviceMpnMap.get(devId) : undefined);

      if (lcsc) {
        lcscParts[designator] = lcsc;
      }

      const rawX = asNumber(c["x"]);
      const rawY = asNumber(c["y"]);
      const x = round6((rawX ?? 0) * scale);
      const y = round6((rawY ?? 0) * scale);
      const angle = normalizeAngleDeg(asNumber(c["rotation"] ?? c["angle"] ?? c["rot"]) ?? 0);
      const mappedCompLayer = mapEasyEdaLayer(c["layer"] ?? c["side"] ?? "1", layerLookup).canonical;
      const compLayer = mappedCompLayer === "BottomCopper" ? "BottomCopper" : "TopCopper";
      const isMirrored = compLayer === "BottomCopper";
      compLayerMap.set(designator, compLayer);

      let pinSet = compPinsMap.get(designator);
      if (!pinSet) {
        pinSet = new Set<string>();
        compPinsMap.set(designator, pinSet);
      }

      if (Array.isArray(c["pins"])) {
        for (const p of c["pins"]) {
          const ps = asString(p);
          if (ps) pinSet.add(ps);
        }
      }

      // Parse nested pads (local coordinates unless marked global/absolute)
      if (Array.isArray(c["pads"])) {
        for (let pIdx = 0; pIdx < c["pads"].length; pIdx++) {
          const rawPad = c["pads"][pIdx];
          if (!isRecord(rawPad)) continue;
          const pinName = asString(rawPad["pin"] ?? rawPad["number"] ?? rawPad["name"]) ?? String(pIdx + 1);
          pinSet.add(pinName);
          const padNet = asString(rawPad["net"]) ?? padNetMap.get(`${designator}.${pinName}`) ?? "";
          if (padNet) ensureNetPin(padNet, designator, pinName);

          const isGlobal = rawPad["global"] === true || rawPad["absolute"] === true;
          const pt = parsePoint2D(rawPad["center"], scale) ?? [
            round6((asNumber(rawPad["x"]) ?? 0) * scale),
            round6((asNumber(rawPad["y"]) ?? 0) * scale),
          ];
          const center: [number, number] = isGlobal ? pt : transformLocalPoint(pt[0], pt[1], x, y, angle, isMirrored);

          const width = round6((asNumber(rawPad["width"] ?? rawPad["dx"]) ?? 1.0) * scale);
          const height = round6((asNumber(rawPad["height"] ?? rawPad["dy"]) ?? width / scale) * scale);
          const drill = round6((asNumber(rawPad["drill"] ?? rawPad["holeDiameter"] ?? rawPad["holeW"]) ?? 0) * scale);
          const padRot = normalizeAngleDeg(
            (asNumber(rawPad["rotation"] ?? rawPad["angle"]) ?? 0) + (isGlobal ? 0 : angle),
          );
          const shape = mapPadShape(rawPad["shape"]);

          let padLayer =
            rawPad["layer"] !== undefined ? mapEasyEdaLayer(rawPad["layer"], layerLookup).canonical : compLayer;
          if (!isGlobal && isMirrored && rawPad["layer"] === undefined) {
            padLayer = "BottomCopper";
          } else if (!isGlobal && isMirrored && padLayer === "TopCopper") {
            padLayer = mirrorSideLayer(padLayer);
          }

          const isThru = drill > 0 || padLayer === "MultiLayer";
          const padDef: PadDefinition = {
            center,
            shape,
            width,
            height,
            drill,
            layer: isThru ? compLayer : padLayer,
            net: padNet,
            component: designator,
          };
          if (isThru) {
            padDef.layers = ["TopCopper", "BottomCopper"];
            padDef.plated = rawPad["plated"] !== false;
          }
          if (padRot !== 0 && shape !== "circle") {
            padDef.rotation = padRot;
          }
          pads.push(padDef);
        }
      }

      const bomEntry: BomEntry = { refDes: designator };
      if (value) bomEntry.value = value;
      if (footprint) bomEntry.footprint = footprint;
      if (mpn) bomEntry.mpn = mpn;
      else if (lcsc) bomEntry.mpn = lcsc;
      if (c["dnp"] === true) bomEntry.dnp = true;
      bom[designator] = bomEntry;

      components.push({
        name: designator,
        pins: [...pinSet],
        placement: {
          footprint: footprint || null,
          layer: compLayer,
          x,
          y,
          angle,
        },
      });
    }
  }

  // 4. Parse Top-Level Pads
  const rawPads = rawBoardDoc["pads"];
  if (Array.isArray(rawPads)) {
    for (let idx = 0; idx < rawPads.length; idx++) {
      const p = rawPads[idx];
      if (!isRecord(p)) continue;
      const rawCompRef = asString(p["component"] ?? p["refDes"] ?? p["componentId"] ?? p["parentId"]) ?? "";
      const compName = compIdToDes.get(rawCompRef) ?? (rawCompRef || "BOARD_PAD");
      const pinName = asString(p["pin"] ?? p["number"] ?? p["name"]) ?? String(idx + 1);
      const padNet = asString(p["net"]) ?? padNetMap.get(`${compName}.${pinName}`) ?? "";
      if (padNet && compName !== "BOARD_PAD") {
        ensureNetPin(padNet, compName, pinName);
      } else if (compName !== "BOARD_PAD") {
        let pinSet = compPinsMap.get(compName);
        if (!pinSet) {
          pinSet = new Set<string>();
          compPinsMap.set(compName, pinSet);
        }
        pinSet.add(pinName);
      }

      const center = parsePoint2D(p["center"], scale) ?? [
        round6((asNumber(p["x"]) ?? 0) * scale),
        round6((asNumber(p["y"]) ?? 0) * scale),
      ];
      const width = round6((asNumber(p["width"] ?? p["dx"]) ?? 1.0) * scale);
      const height = round6((asNumber(p["height"] ?? p["dy"]) ?? width / scale) * scale);
      const drill = round6((asNumber(p["drill"] ?? p["holeDiameter"] ?? p["holeW"]) ?? 0) * scale);
      const shape = mapPadShape(p["shape"]);
      const padRot = normalizeAngleDeg(asNumber(p["rotation"] ?? p["angle"]) ?? 0);
      const rawLayer = mapEasyEdaLayer(p["layer"] ?? compLayerMap.get(compName) ?? "1", layerLookup).canonical;
      const isThru = drill > 0 || rawLayer === "MultiLayer";
      const padLayer = isThru ? (compLayerMap.get(compName) ?? "TopCopper") : rawLayer;

      const padDef: PadDefinition = {
        center,
        shape,
        width,
        height,
        drill,
        layer: padLayer,
        net: padNet,
        component: compName,
      };
      if (isThru) {
        padDef.layers = ["TopCopper", "BottomCopper"];
        padDef.plated = p["plated"] !== false;
      }
      if (padRot !== 0 && shape !== "circle") {
        padDef.rotation = padRot;
      }
      pads.push(padDef);
    }
  }

  // Sync discovered pins back into components
  for (const comp of components) {
    const discovered = compPinsMap.get(comp.name);
    if (discovered) {
      comp.pins = [...discovered];
    }
  }

  // 5. Parse Traces & Polyline Tracks
  const traces: TraceSegment[] = [];
  const rawTraces = rawBoardDoc["traces"] ?? rawBoardDoc["tracks"] ?? rawBoardDoc["wires"];
  if (Array.isArray(rawTraces)) {
    for (const t of rawTraces) {
      if (!isRecord(t)) continue;
      const net = asString(t["net"]) ?? "";
      if (net && !netPinsMap.has(net)) netPinsMap.set(net, new Map());
      const layer = mapEasyEdaLayer(t["layer"] ?? "1", layerLookup).canonical;
      if (layer === "BoardOutline") continue;
      const width = round6((asNumber(t["width"]) ?? 0.25) * scale);

      if (Array.isArray(t["points"])) {
        const pts = extractPolygonVertices(t["points"], scale);
        for (let i = 0; i + 1 < pts.length; i++) {
          traces.push({
            start: pts[i]!,
            end: pts[i + 1]!,
            width,
            layer,
            net,
          });
        }
        continue;
      }

      const start =
        parsePoint2D(t["start"], scale) ??
        (asNumber(t["x1"]) !== undefined && asNumber(t["y1"]) !== undefined
          ? ([round6(asNumber(t["x1"])! * scale), round6(asNumber(t["y1"])! * scale)] as [number, number])
          : null);
      const end =
        parsePoint2D(t["end"], scale) ??
        (asNumber(t["x2"]) !== undefined && asNumber(t["y2"]) !== undefined
          ? ([round6(asNumber(t["x2"])! * scale), round6(asNumber(t["y2"])! * scale)] as [number, number])
          : null);

      if (start && end) {
        traces.push({ start, end, width, layer, net });
      }
    }
  }

  // 6. Parse Arcs
  const arcs: TraceArc[] = [];
  const rawArcs = rawBoardDoc["arcs"];
  if (Array.isArray(rawArcs)) {
    for (const a of rawArcs) {
      if (!isRecord(a)) continue;
      const net = asString(a["net"]) ?? "";
      const layer = mapEasyEdaLayer(a["layer"] ?? "1", layerLookup).canonical;
      const width = round6((asNumber(a["width"]) ?? 0.25) * scale);
      const start =
        parsePoint2D(a["start"], scale) ??
        (asNumber(a["x1"]) !== undefined && asNumber(a["y1"]) !== undefined
          ? ([round6(asNumber(a["x1"])! * scale), round6(asNumber(a["y1"])! * scale)] as [number, number])
          : null);
      const mid =
        parsePoint2D(a["mid"], scale) ??
        (asNumber(a["mx"]) !== undefined && asNumber(a["my"]) !== undefined
          ? ([round6(asNumber(a["mx"])! * scale), round6(asNumber(a["my"])! * scale)] as [number, number])
          : null);
      const end =
        parsePoint2D(a["end"], scale) ??
        (asNumber(a["x2"]) !== undefined && asNumber(a["y2"]) !== undefined
          ? ([round6(asNumber(a["x2"])! * scale), round6(asNumber(a["y2"])! * scale)] as [number, number])
          : null);
      if (start && mid && end) {
        arcs.push({ start, mid, end, width, layer, net });
      }
    }
  }

  // 7. Parse Vias
  const vias: ViaDefinition[] = [];
  const rawVias = rawBoardDoc["vias"];
  if (Array.isArray(rawVias)) {
    for (const v of rawVias) {
      if (!isRecord(v)) continue;
      const net = asString(v["net"]) ?? "";
      if (net && !netPinsMap.has(net)) netPinsMap.set(net, new Map());
      const center = parsePoint2D(v["center"], scale) ?? [
        round6((asNumber(v["x"]) ?? 0) * scale),
        round6((asNumber(v["y"]) ?? 0) * scale),
      ];
      const drill = round6((asNumber(v["drill"] ?? v["holeDiameter"]) ?? 0.3) * scale);
      const explicitRing = asNumber(v["annularRing"]);
      const outerDia = asNumber(v["diameter"] ?? v["outerDiameter"]);
      const annularRing =
        explicitRing !== undefined
          ? round6(explicitRing * scale)
          : outerDia !== undefined && outerDia * scale > drill
            ? round6((outerDia * scale - drill) * 0.5)
            : 0.15;

      const viaDef: ViaDefinition = { center, drill, annularRing, net };
      if (Array.isArray(v["layers"]) && v["layers"].length >= 2) {
        viaDef.layers = [
          mapEasyEdaLayer(v["layers"][0], layerLookup).canonical,
          mapEasyEdaLayer(v["layers"][1], layerLookup).canonical,
        ];
      }
      vias.push(viaDef);
    }
  }

  // 8. Parse Copper Pour Zones
  const zones: CopperZone[] = [];
  const rawZones = rawBoardDoc["zones"] ?? rawBoardDoc["copperAreas"] ?? rawBoardDoc["pours"];
  if (Array.isArray(rawZones)) {
    for (const z of rawZones) {
      if (!isRecord(z)) continue;
      const net = asString(z["net"]) ?? "";
      const layer = mapEasyEdaLayer(z["layer"] ?? "1", layerLookup).canonical;
      const vertices = extractPolygonVertices(z["vertices"] ?? z["points"] ?? z["outline"], scale);
      if (vertices.length < 3) continue;
      const zone: CopperZone = { net, layer, vertices };
      const clearance = asNumber(z["clearance"]);
      if (clearance !== undefined) zone.clearance = round6(clearance * scale);
      zones.push(zone);
    }
  }

  // 9. Parse Graphic Lines / Texts
  const graphicLines: PcbGraphicLine[] = [];
  if (Array.isArray(rawBoardDoc["graphicLines"])) {
    for (const gl of rawBoardDoc["graphicLines"]) {
      if (!isRecord(gl)) continue;
      const start =
        parsePoint2D(gl["start"], scale) ??
        (asNumber(gl["x1"]) !== undefined && asNumber(gl["y1"]) !== undefined
          ? ([round6(asNumber(gl["x1"])! * scale), round6(asNumber(gl["y1"])! * scale)] as [number, number])
          : null);
      const end =
        parsePoint2D(gl["end"], scale) ??
        (asNumber(gl["x2"]) !== undefined && asNumber(gl["y2"]) !== undefined
          ? ([round6(asNumber(gl["x2"])! * scale), round6(asNumber(gl["y2"])! * scale)] as [number, number])
          : null);
      if (start && end) {
        graphicLines.push({
          start,
          end,
          width: round6((asNumber(gl["width"]) ?? 0.15) * scale),
          layer: mapEasyEdaLayer(gl["layer"] ?? "3", layerLookup).canonical,
        });
      }
    }
  }

  const graphicTexts: PcbGraphicText[] = [];
  if (Array.isArray(rawBoardDoc["graphicTexts"])) {
    for (const gt of rawBoardDoc["graphicTexts"]) {
      if (!isRecord(gt)) continue;
      const text = asString(gt["text"]);
      if (!text) continue;
      const at = parsePoint2D(gt["at"], scale) ?? [
        round6((asNumber(gt["x"]) ?? 0) * scale),
        round6((asNumber(gt["y"]) ?? 0) * scale),
      ];
      const entry: PcbGraphicText = {
        text,
        at,
        charHeightMm: round6((asNumber(gt["charHeightMm"] ?? gt["height"]) ?? 1.0) * scale),
        strokeWidthMm: round6((asNumber(gt["strokeWidthMm"] ?? gt["strokeWidth"]) ?? 0.15) * scale),
        layer: mapEasyEdaLayer(gt["layer"] ?? "3", layerLookup).canonical,
      };
      const rot = asNumber(gt["rotation"]);
      if (rot !== undefined && rot !== 0) entry.rotation = normalizeAngleDeg(rot);
      graphicTexts.push(entry);
    }
  }

  // 10. Assemble NetlistGraph
  const nets: Net[] = [];
  let totalNetPins = 0;
  for (const [netId, pinMap] of netPinsMap.entries()) {
    const pins = [...pinMap.values()];
    totalNetPins += pins.length;
    nets.push({ id: netId, pins });
  }

  const uniqueCompPins = new Set<string>();
  for (const comp of components) {
    for (const pin of comp.pins) {
      uniqueCompPins.add(`${comp.name}.${pin}`);
    }
  }

  const netlist: NetlistGraph = {
    nets,
    components,
    totalPins: Math.max(uniqueCompPins.size, totalNetPins),
    totalConnections: nets.reduce((acc, n) => acc + Math.max(0, n.pins.length - 1), 0),
  };

  const layout: PCBLayout = {
    traces,
    pads,
    vias,
    outline,
    netlist,
  };
  if (stackup.length > 0) layout.stackup = stackup;
  if (arcs.length > 0) layout.arcs = arcs;
  if (zones.length > 0) layout.zones = zones;
  if (Object.keys(bom).length > 0) layout.bom = bom;
  if (graphicLines.length > 0) layout.graphicLines = graphicLines;
  if (graphicTexts.length > 0) layout.graphicTexts = graphicTexts;

  return {
    layout,
    lcscParts,
    layers: layersInfo,
    warnings,
    stats: {
      components: components.length,
      pads: pads.length,
      traces: traces.length,
      arcs: arcs.length,
      vias: vias.length,
      nets: nets.length,
      zones: zones.length,
      lcscPartCount: Object.keys(lcscParts).length,
    },
  };
}

function normalizeStackupType(raw: string): LayerStackup["type"] {
  const upper = raw.trim().toUpperCase();
  if (upper === "CONDUCTOR" || upper === "SIGNAL" || upper === "COPPER" || upper === "PLANE") return "CONDUCTOR";
  if (upper === "DIELECTRIC" || upper === "CORE" || upper === "PREPREG") return "DIELECTRIC";
  if (upper === "SOLDERMASK" || upper === "MASK") return "SOLDERMASK";
  if (upper === "SILKSCREEN" || upper === "SILK") return "SILKSCREEN";
  if (upper === "PASTEMASK" || upper === "PASTE") return "PASTEMASK";
  if (upper === "DRILL") return "DRILL";
  return "OTHER";
}

// ── Schematic Importer ──

/**
 * Import an EasyEDA Pro schematic (JSON, `.esch` NDJSON, or `.epro` ZIP bytes)
 * into schematic components (with refdes, value, footprint, LCSC part) and nets.
 */
export function importEasyEdaProSchematic(input: string | Uint8Array): EasyEdaProSchematicImportResult {
  const warnings: string[] = [];
  const docs: JsonRecord[] = [];
  let projectCtx: EproProjectContext = {
    deviceLcscMap: new Map(),
    deviceFootprintMap: new Map(),
    deviceMpnMap: new Map(),
  };

  if (input instanceof Uint8Array) {
    if (isZipBytes(input)) {
      const extracted = extractArchiveTexts(input, warnings);
      projectCtx = extracted.projectCtx;
      if (extracted.schematicTexts.length === 0) {
        warnings.push("No .esch or schematic JSON entry found inside .epro archive.");
      } else {
        for (const txt of extracted.schematicTexts) {
          const doc = parseEasyEdaRawDocument(txt, "schematic", warnings);
          if (doc) docs.push(doc);
        }
      }
    } else {
      const text = new TextDecoder("utf-8").decode(input);
      const doc = parseEasyEdaRawDocument(text, "schematic", warnings);
      if (doc) docs.push(doc);
    }
  } else {
    const doc = parseEasyEdaRawDocument(input, "schematic", warnings);
    if (doc) docs.push(doc);
  }

  // Support multi-sheet wrapper { sheets: [...] }
  const expandedDocs: JsonRecord[] = [];
  for (const d of docs) {
    if (Array.isArray(d["sheets"])) {
      for (const s of d["sheets"]) {
        if (isRecord(s)) expandedDocs.push(s);
      }
    } else {
      expandedDocs.push(d);
    }
  }

  const components: EasyEdaProSchematicComponent[] = [];
  const lcscParts: Record<string, string> = {};
  const netPinMap = new Map<string, Set<string>>();

  for (const doc of expandedDocs) {
    const rawComps = doc["components"] ?? doc["parts"] ?? doc["symbols"];
    if (Array.isArray(rawComps)) {
      for (let idx = 0; idx < rawComps.length; idx++) {
        const c = rawComps[idx];
        if (!isRecord(c)) continue;
        const attrs = isRecord(c["attributes"]) ? c["attributes"] : undefined;
        const devId = asString(c["deviceId"] ?? c["device"]);
        const refdes =
          asString(c["refdes"] ?? c["refDes"] ?? c["designator"] ?? c["name"]) ??
          extractStringAttr(attrs, ["designator", "refDes", "name"]) ??
          asString(c["id"]) ??
          `U${components.length + 1}`;
        const value =
          asString(c["value"] ?? c["val"] ?? c["comment"]) ??
          extractStringAttr(attrs, ["value", "Value", "comment"]) ??
          "";
        const footprint =
          asString(c["footprint"] ?? c["package"] ?? c["pkg"]) ??
          extractStringAttr(attrs, ["footprint", "Footprint", "package"]) ??
          (devId ? projectCtx.deviceFootprintMap.get(devId) : undefined) ??
          "";
        const lcscPart =
          asString(c["lcsc"] ?? c["lcscPart"] ?? c["lcscPartNumber"] ?? c["supplierPart"]) ??
          extractStringAttr(attrs, LCSC_ATTR_KEYS) ??
          (devId ? projectCtx.deviceLcscMap.get(devId) : undefined);
        const mpn =
          asString(c["mpn"] ?? c["manufacturerPart"]) ??
          extractStringAttr(attrs, MPN_ATTR_KEYS) ??
          (devId ? projectCtx.deviceMpnMap.get(devId) : undefined);

        const pins: string[] = [];
        if (Array.isArray(c["pins"])) {
          for (const p of c["pins"]) {
            if (typeof p === "string" || typeof p === "number") {
              pins.push(String(p));
            } else if (isRecord(p)) {
              const pName = asString(p["name"] ?? p["number"] ?? p["pin"]);
              if (pName) pins.push(pName);
              const pNet = asString(p["net"]);
              if (pName && pNet) {
                let set = netPinMap.get(pNet);
                if (!set) {
                  set = new Set<string>();
                  netPinMap.set(pNet, set);
                }
                set.add(`${refdes}.${pName}`);
              }
            }
          }
        }

        if (lcscPart) lcscParts[refdes] = lcscPart;

        const compEntry: EasyEdaProSchematicComponent = {
          refdes,
          name: refdes,
          value,
          footprint,
          pins,
        };
        if (lcscPart) compEntry.lcscPart = lcscPart;
        if (mpn) compEntry.mpn = mpn;
        components.push(compEntry);
      }
    }

    const rawNets = doc["nets"];
    if (Array.isArray(rawNets)) {
      for (const n of rawNets) {
        if (!isRecord(n)) continue;
        const netName = asString(n["name"] ?? n["id"]);
        if (!netName) continue;
        let set = netPinMap.get(netName);
        if (!set) {
          set = new Set<string>();
          netPinMap.set(netName, set);
        }
        if (Array.isArray(n["pins"])) {
          for (const p of n["pins"]) {
            if (typeof p === "string") {
              set.add(p);
            } else if (isRecord(p)) {
              const comp = asString(p["component"] ?? p["refdes"] ?? p["refDes"]);
              const pin = asString(p["pin"] ?? p["name"] ?? p["number"]);
              if (comp && pin) set.add(`${comp}.${pin}`);
            }
          }
        }
      }
    }
  }

  const nets: EasyEdaProSchematicNet[] = [...netPinMap.entries()].map(([name, pinSet]) => ({
    name,
    pins: [...pinSet],
  }));

  return { components, nets, lcscParts, warnings };
}

// ── JLCPCB BOM & CPL Exporter ──

function escapeCsvCell(value: string): string {
  if (value.includes(",") || value.includes('"') || value.includes("\n") || value.includes("\r")) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Generates JLCPCB-ready BOM CSV (`Comment,Designator,Footprint,LCSC Part #`)
 * and Pick-and-Place CPL CSV (`Designator,Val,Package,Mid X,Mid Y,Rotation,Layer`).
 */
export function exportJlcpcbBomAndCpl(layout: PCBLayout, lcscMap?: Record<string, string>): JlcpcbExportResult {
  const padsByComp = new Map<string, PadDefinition[]>();
  for (const pad of layout.pads) {
    if (!pad.component || pad.component === "BOARD_HOLE") continue;
    let list = padsByComp.get(pad.component);
    if (!list) {
      list = [];
      padsByComp.set(pad.component, list);
    }
    list.push(pad);
  }

  const sortedComponents = [...layout.netlist.components].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true }),
  );

  const bomGroups = new Map<string, { comment: string; footprint: string; lcscPart: string; designators: string[] }>();
  const cplRows: JlcpcbCplRow[] = [];
  const missingLcscDesignators: string[] = [];

  for (const comp of sortedComponents) {
    const designator = comp.name;
    if (!designator || designator === "BOARD_HOLE") continue;
    const bomEntry = layout.bom?.[designator];
    if (bomEntry?.dnp) continue;

    const val = bomEntry?.value ?? designator;
    const pkg = bomEntry?.footprint ?? comp.placement?.footprint ?? "";
    const inferredLcsc = bomEntry?.mpn && /^C\d+$/i.test(bomEntry.mpn.trim()) ? bomEntry.mpn.trim() : "";
    const lcscPart = lcscMap?.[designator] ?? inferredLcsc;
    if (!lcscPart) {
      missingLcscDesignators.push(designator);
    }

    const groupKey = `${val}\u0000${pkg}\u0000${lcscPart}`;
    let group = bomGroups.get(groupKey);
    if (!group) {
      group = {
        comment: val,
        footprint: pkg,
        lcscPart,
        designators: [],
      };
      bomGroups.set(groupKey, group);
    }
    group.designators.push(designator);

    // CPL placement coordinates
    const compPads = padsByComp.get(designator) ?? [];
    let midX = 0;
    let midY = 0;
    let rotation = 0;
    let layer: "Top" | "Bottom" = "Top";

    if (comp.placement) {
      midX = round6(comp.placement.x);
      midY = round6(comp.placement.y);
      rotation = normalizeAngleDeg(comp.placement.angle ?? 0);
      const lyr = comp.placement.layer.toLowerCase();
      layer = lyr.includes("bottom") || lyr.includes("b.cu") ? "Bottom" : "Top";
    } else if (compPads.length > 0) {
      let sumX = 0;
      let sumY = 0;
      for (const p of compPads) {
        sumX += p.center[0];
        sumY += p.center[1];
      }
      midX = round6(sumX / compPads.length);
      midY = round6(sumY / compPads.length);
      const lyr = compPads[0]!.layer.toLowerCase();
      layer = lyr.includes("bottom") || lyr.includes("b.cu") ? "Bottom" : "Top";
    } else {
      continue;
    }

    cplRows.push({
      designator,
      val,
      package: pkg,
      midX,
      midY,
      rotation,
      layer,
    });
  }

  const bomRows: JlcpcbBomRow[] = [];
  const bomLines = ["Comment,Designator,Footprint,LCSC Part #"];
  for (const group of bomGroups.values()) {
    const designatorStr = group.designators.join(",");
    bomRows.push({
      comment: group.comment,
      designator: designatorStr,
      footprint: group.footprint,
      lcscPart: group.lcscPart,
      quantity: group.designators.length,
    });
    bomLines.push(
      [
        escapeCsvCell(group.comment),
        escapeCsvCell(designatorStr),
        escapeCsvCell(group.footprint),
        escapeCsvCell(group.lcscPart),
      ].join(","),
    );
  }

  const cplLines = ["Designator,Val,Package,Mid X,Mid Y,Rotation,Layer"];
  for (const row of cplRows) {
    cplLines.push(
      [
        escapeCsvCell(row.designator),
        escapeCsvCell(row.val),
        escapeCsvCell(row.package),
        row.midX.toFixed(4),
        row.midY.toFixed(4),
        String(row.rotation),
        row.layer,
      ].join(","),
    );
  }

  return {
    bomCsv: bomLines.join("\n"),
    cplCsv: cplLines.join("\n"),
    bomRows,
    cplRows,
    missingLcscDesignators,
  };
}
