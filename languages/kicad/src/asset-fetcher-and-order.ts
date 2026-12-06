// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Schematic Exporter, Live Component Asset Fetcher & Fab Order Submission.
 *
 * Provides:
 *   1. `atopileSchematicToKiCadSch`: converts an `AtopileSchematicModel`-compatible
 *      object into a round-trippable KiCad 8 `.kicad_sch` S-expression.
 *   2. `fetchLiveComponentAssets`: fetches EasyEDA/LCSC JSON assets when `lcscId` +
 *      `fetcher` (or `endpointUrl`) are provided, with clean offline fallback to a
 *      synthesized KiCad `.kicad_mod` footprint S-expression.
 *   3. `buildFabOrderPayload`: bundles RS-274X Gerbers/Excellon drill, BOM CSV,
 *      CPL centroid CSV, board summary, and `estimateFabQuote` pricing.
 *   4. `submitFabOrder`: defaults to `dryRun: true` (validated preview); when
 *      `dryRun: false` with `endpointUrl`, POSTs the order payload and returns
 *      the vendor confirmation.
 */

import {
  formatJlcpcbCplCsv,
  formatStandardCentroidCsv,
  generateCentroidRecords,
  generateManufacturingFiles,
} from "@modelscript/eda/ecad";
import { kicadBoardToPcbLayout } from "./cad-bridge.js";
import { deterministicUuid, exportToKiCadSchematic } from "./export.js";
import { estimateFabQuote } from "./live-providers.js";
import { parseKiCadBoard } from "./parser/kicad-parser.js";
import { BUILTIN_DISTRIBUTOR_CATALOG, enrichBoardBomWithSupplyChain } from "./supply-chain.js";
import type {
  KiCadBoard,
  KiCadJunction,
  KiCadLabel,
  KiCadLibPin,
  KiCadLibSymbol,
  KiCadPinElectricalType,
  KiCadSchematic,
  KiCadSymbolInstance,
  KiCadWire,
} from "./types.js";

// ── 1. Atopile Schematic Model -> KiCad 8 (.kicad_sch) ──

export interface AtopileSchematicPinLike {
  name: string;
  net: string;
  xMm: number;
  yMm: number;
}

export interface AtopileSchematicSymbolLike {
  refDes: string;
  libId: string;
  value: string;
  footprint: string;
  xMm: number;
  yMm: number;
  pins: AtopileSchematicPinLike[];
}

export interface AtopileSchematicWireLike {
  net: string;
  points: Array<[number, number]>;
}

export interface AtopileSchematicLabelLike {
  net: string;
  xMm: number;
  yMm: number;
  isPower: boolean;
}

export interface AtopileSchematicModelLike {
  title: string;
  symbols: AtopileSchematicSymbolLike[];
  wires: AtopileSchematicWireLike[];
  labels: AtopileSchematicLabelLike[];
}

function roundCoord(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function inferPinElectricalType(pinName: string, netName: string): KiCadPinElectricalType {
  const p = pinName.trim().toUpperCase();
  const n = netName.trim().toUpperCase();
  if (
    p === "VCC" ||
    p === "VDD" ||
    p === "VSS" ||
    p === "GND" ||
    p === "VBUS" ||
    p === "VIN" ||
    n === "GND" ||
    n === "VCC" ||
    n === "VDD" ||
    n === "VBUS"
  ) {
    return "power_in";
  }
  if (p === "VOUT" || p === "OUT" || p.startsWith("OUT")) return "output";
  if (p === "IN" || p.startsWith("IN")) return "input";
  return "passive";
}

function pointOnWireInterior(pt: [number, number], w: KiCadWire): boolean {
  const [px, py] = pt;
  const [sx, sy] = w.start;
  const [ex, ey] = w.end;
  const eps = 1e-4;
  // Horizontal segment
  if (Math.abs(sy - ey) < eps && Math.abs(py - sy) < eps) {
    const minX = Math.min(sx, ex);
    const maxX = Math.max(sx, ex);
    return px > minX + eps && px < maxX - eps;
  }
  // Vertical segment
  if (Math.abs(sx - ex) < eps && Math.abs(px - sx) < eps) {
    const minY = Math.min(sy, ey);
    const maxY = Math.max(sy, ey);
    return py > minY + eps && py < maxY - eps;
  }
  return false;
}

/**
 * Converts a structural `AtopileSchematicModel` into a KiCad 8 `.kicad_sch`
 * S-expression string via `exportToKiCadSchematic`.
 */
export function atopileSchematicToKiCadSch(model: AtopileSchematicModelLike): string {
  const libSymbols: Record<string, KiCadLibSymbol> = {};
  const symbols: KiCadSymbolInstance[] = [];

  for (const sym of model.symbols) {
    const baseLibId = sym.libId || `Atopile:${sym.refDes}`;
    const existingLib = libSymbols[baseLibId];
    const resolvedLibId =
      existingLib && existingLib.pins.length !== sym.pins.length ? `${baseLibId}_${sym.refDes}` : baseLibId;

    if (!libSymbols[resolvedLibId]) {
      const libPins: KiCadLibPin[] = sym.pins.map((p, idx) => ({
        number: String(idx + 1),
        name: p.name,
        electricalType: inferPinElectricalType(p.name, p.net),
        // KiCad lib_symbols use Y-up coordinates while schematic sheet uses Y-down.
        at: [roundCoord(p.xMm - sym.xMm), roundCoord(-(p.yMm - sym.yMm))],
        rotation: p.xMm < sym.xMm ? 0 : 180,
        unit: 1,
        convert: 1,
      }));
      libSymbols[resolvedLibId] = {
        libId: resolvedLibId,
        isPower: resolvedLibId.startsWith("power:"),
        pins: libPins,
      };
    }

    symbols.push({
      libId: resolvedLibId,
      refDes: sym.refDes,
      value: sym.value,
      footprint: sym.footprint,
      unit: 1,
      convert: 1,
      inBom: true,
      onBoard: true,
      at: [sym.xMm, sym.yMm],
      rotation: 0,
      pins: sym.pins.map((p, idx) => ({
        number: String(idx + 1),
        name: p.name,
        electricalType: inferPinElectricalType(p.name, p.net),
        sheetPos: [p.xMm, p.yMm],
      })),
    });
  }

  const wires: KiCadWire[] = [];
  for (const w of model.wires) {
    for (let i = 0; i + 1 < w.points.length; i++) {
      const a = w.points[i]!;
      const b = w.points[i + 1]!;
      if (Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6) continue;
      wires.push({ start: [a[0], a[1]], end: [b[0], b[1]] });
    }
  }

  const labels: KiCadLabel[] = model.labels.map((lbl) => ({
    kind: lbl.isPower ? "global_label" : "label",
    name: lbl.net,
    at: [lbl.xMm, lbl.yMm],
  }));

  // Auto-insert junctions where wire endpoints tap into the interior of another wire
  const junctions: KiCadJunction[] = [];
  const seenJunctions = new Set<string>();
  const addJunctionIfNew = (pt: [number, number]) => {
    const key = `${roundCoord(pt[0])},${roundCoord(pt[1])}`;
    if (!seenJunctions.has(key)) {
      seenJunctions.add(key);
      junctions.push({ at: [roundCoord(pt[0]), roundCoord(pt[1])] });
    }
  };
  for (let i = 0; i < wires.length; i++) {
    const wi = wires[i]!;
    for (let j = 0; j < wires.length; j++) {
      if (i === j) continue;
      const wj = wires[j]!;
      if (pointOnWireInterior(wi.start, wj)) addJunctionIfNew(wi.start);
      if (pointOnWireInterior(wi.end, wj)) addJunctionIfNew(wi.end);
    }
  }

  const schematic: KiCadSchematic = {
    kind: "kicad_sch",
    version: "20231120",
    generator: "modelscript",
    libSymbols,
    symbols,
    wires,
    junctions,
    noConnects: [],
    labels,
    diagnostics: [],
  };

  return exportToKiCadSchematic(schematic);
}

// ── 2. Live EasyEDA / LCSC Component Asset Fetcher ──

export interface ComponentAssetQuery {
  lcscId?: string;
  mpn?: string;
  footprint?: string;
}

export interface FetchComponentAssetsOptions {
  endpointUrl?: string;
  fetcher?: typeof globalThis.fetch;
}

export interface FetchedSymbolSummary {
  name: string;
  pinCount: number;
  pins: Array<{ number: string; name: string }>;
}

export interface FetchedComponentAssets {
  source: "live_api" | "synthesized_fallback";
  mpn?: string;
  lcscId?: string;
  footprintName: string;
  kicadModSexpr: string;
  symbolSummary: FetchedSymbolSummary;
  stepModelUrl?: string;
}

interface SynthesizedPadSpec {
  number: string;
  padType: "smd" | "thru_hole";
  shape: "circle" | "rect" | "oval" | "roundrect";
  x: number;
  y: number;
  width: number;
  height: number;
  drill?: number;
}

function fmtSexpr(n: number): string {
  const clean = Math.abs(n) < 1e-9 ? 0 : n;
  if (Number.isInteger(clean)) return String(clean);
  return clean.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function quoteSexpr(str: string): string {
  return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function synthesizePadSpecsForFootprint(
  footprintName: string,
  requestedPins?: number,
): {
  bodySize: [number, number];
  pads: SynthesizedPadSpec[];
} {
  const norm = footprintName.trim();
  const upper = norm.toUpperCase();

  const twoPin = (span: number, pw: number, ph: number, bw: number, bh: number) => ({
    bodySize: [bw, bh] as [number, number],
    pads: [
      {
        number: "1",
        padType: "smd" as const,
        shape: "roundrect" as const,
        x: -span * 0.5,
        y: 0,
        width: pw,
        height: ph,
      },
      { number: "2", padType: "smd" as const, shape: "roundrect" as const, x: span * 0.5, y: 0, width: pw, height: ph },
    ],
  });

  if (/(?:^|[:_\-\s])0402(?:$|[:_\-\sMm])/i.test(norm)) return twoPin(1.0, 0.54, 0.62, 1.0, 0.5);
  if (/(?:^|[:_\-\s])0603(?:$|[:_\-\sMm])/i.test(norm)) return twoPin(1.6, 0.8, 0.95, 1.6, 0.8);
  if (/(?:^|[:_\-\s])0805(?:$|[:_\-\sMm])/i.test(norm)) return twoPin(2.0, 0.95, 1.3, 2.0, 1.25);
  if (/(?:^|[:_\-\s])1206(?:$|[:_\-\sMm])/i.test(norm)) return twoPin(3.0, 1.05, 1.75, 3.2, 1.6);

  if (/SOT[-_]?23[-_]?5/i.test(upper)) {
    return {
      bodySize: [1.6, 2.9],
      pads: [
        { number: "1", padType: "smd", shape: "roundrect", x: -1.1, y: -0.95, width: 1.0, height: 0.6 },
        { number: "2", padType: "smd", shape: "roundrect", x: -1.1, y: 0, width: 1.0, height: 0.6 },
        { number: "3", padType: "smd", shape: "roundrect", x: -1.1, y: 0.95, width: 1.0, height: 0.6 },
        { number: "4", padType: "smd", shape: "roundrect", x: 1.1, y: 0.95, width: 1.0, height: 0.6 },
        { number: "5", padType: "smd", shape: "roundrect", x: 1.1, y: -0.95, width: 1.0, height: 0.6 },
      ],
    };
  }
  if (/SOT[-_]?23/i.test(upper)) {
    return {
      bodySize: [1.3, 2.9],
      pads: [
        { number: "1", padType: "smd", shape: "roundrect", x: -1.0, y: -0.95, width: 1.1, height: 0.6 },
        { number: "2", padType: "smd", shape: "roundrect", x: -1.0, y: 0.95, width: 1.1, height: 0.6 },
        { number: "3", padType: "smd", shape: "roundrect", x: 1.0, y: 0, width: 1.1, height: 0.6 },
      ],
    };
  }
  if (/SOT[-_]?223/i.test(upper)) {
    return {
      bodySize: [3.5, 6.5],
      pads: [
        { number: "1", padType: "smd", shape: "roundrect", x: -3.15, y: -2.3, width: 1.5, height: 0.95 },
        { number: "2", padType: "smd", shape: "roundrect", x: -3.15, y: 0, width: 1.5, height: 0.95 },
        { number: "3", padType: "smd", shape: "roundrect", x: -3.15, y: 2.3, width: 1.5, height: 0.95 },
        { number: "4", padType: "smd", shape: "roundrect", x: 3.15, y: 0, width: 1.5, height: 3.3 },
      ],
    };
  }

  const hdrMatch = /(?:PINHEADER|HEADER|CONN)[_-]?1X(\d+)/i.exec(upper);
  if (hdrMatch) {
    const n = requestedPins ?? Math.max(1, Number.parseInt(hdrMatch[1]!, 10));
    const pitch = 2.54;
    const yStart = -((n - 1) * pitch) * 0.5;
    const pads: SynthesizedPadSpec[] = [];
    for (let i = 0; i < n; i++) {
      pads.push({
        number: String(i + 1),
        padType: "thru_hole",
        shape: i === 0 ? "rect" : "oval",
        x: 0,
        y: yStart + i * pitch,
        width: 1.7,
        height: 1.7,
        drill: 1.0,
      });
    }
    return { bodySize: [2.54, n * pitch], pads };
  }

  const countMatch = /(?:SOIC|TSSOP|SSOP|MSOP|QFN|QFP|LQFP|DIP)[-_]?(\d+)/i.exec(upper);
  const pinCount = requestedPins ?? (countMatch ? Number.parseInt(countMatch[1]!, 10) : upper.includes("QFN") ? 32 : 2);
  if (pinCount === 2) {
    return twoPin(1.6, 0.8, 0.95, 1.6, 0.8);
  }

  if (upper.includes("QFN") || upper.includes("QFP") || pinCount >= 24) {
    const perSide = Math.max(1, Math.ceil(pinCount / 4));
    const pitch = 0.5;
    const spanOffset = -((perSide - 1) * pitch) * 0.5;
    const edge = Math.max(2.45, perSide * pitch * 0.5 + 0.6);
    const pads: SynthesizedPadSpec[] = [];
    for (let i = 0; i < pinCount; i++) {
      const side = Math.floor(i / perSide);
      const idx = i % perSide;
      if (side === 0) {
        pads.push({
          number: String(i + 1),
          padType: "smd",
          shape: "roundrect",
          x: -edge,
          y: spanOffset + idx * pitch,
          width: 0.8,
          height: 0.28,
        });
      } else if (side === 1) {
        pads.push({
          number: String(i + 1),
          padType: "smd",
          shape: "roundrect",
          x: spanOffset + idx * pitch,
          y: edge,
          width: 0.28,
          height: 0.8,
        });
      } else if (side === 2) {
        pads.push({
          number: String(i + 1),
          padType: "smd",
          shape: "roundrect",
          x: edge,
          y: -spanOffset - idx * pitch,
          width: 0.8,
          height: 0.28,
        });
      } else {
        pads.push({
          number: String(i + 1),
          padType: "smd",
          shape: "roundrect",
          x: -spanOffset - idx * pitch,
          y: -edge,
          width: 0.28,
          height: 0.8,
        });
      }
    }
    return { bodySize: [edge * 2, edge * 2], pads };
  }

  // Dual-row SMD (SOIC / TSSOP / generic multi-pin)
  const half = Math.ceil(pinCount / 2);
  const pitch = 1.27;
  const rowOffset = 2.7;
  const yStart = -((half - 1) * pitch) * 0.5;
  const pads: SynthesizedPadSpec[] = [];
  for (let i = 0; i < half; i++) {
    pads.push({
      number: String(i + 1),
      padType: "smd",
      shape: "roundrect",
      x: -rowOffset,
      y: yStart + i * pitch,
      width: 1.55,
      height: 0.6,
    });
  }
  const rightCount = pinCount - half;
  for (let i = 0; i < rightCount; i++) {
    pads.push({
      number: String(half + i + 1),
      padType: "smd",
      shape: "roundrect",
      x: rowOffset,
      y: yStart + (half - 1 - i) * pitch,
      width: 1.55,
      height: 0.6,
    });
  }
  return { bodySize: [3.9, Math.max(2.0, half * pitch + 0.6)], pads };
}

function buildKiCadModSexpr(
  footprintName: string,
  bodySize: [number, number],
  pads: readonly SynthesizedPadSpec[],
  descr?: string,
): string {
  const bw2 = bodySize[0] * 0.5;
  const bh2 = bodySize[1] * 0.5;
  const cw2 = bw2 + 0.25;
  const ch2 = bh2 + 0.25;

  const lines: string[] = [];
  lines.push(`(footprint ${quoteSexpr(footprintName)}`);
  lines.push(`  (version 20240108)`);
  lines.push(`  (generator "modelscript")`);
  lines.push(`  (layer "F.Cu")`);
  if (descr) {
    lines.push(`  (descr ${quoteSexpr(descr)})`);
  }
  lines.push(
    `  (property "Reference" "REF**" (at 0 ${fmtSexpr(-(bh2 + 1.1))} 0) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))`,
  );
  lines.push(
    `  (property "Value" ${quoteSexpr(footprintName)} (at 0 ${fmtSexpr(bh2 + 1.1)} 0) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))`,
  );
  lines.push(
    `  (fp_rect (start ${fmtSexpr(-bw2)} ${fmtSexpr(-bh2)}) (end ${fmtSexpr(bw2)} ${fmtSexpr(bh2)}) (stroke (width 0.1) (type solid)) (fill none) (layer "F.Fab"))`,
  );
  lines.push(
    `  (fp_rect (start ${fmtSexpr(-cw2)} ${fmtSexpr(-ch2)}) (end ${fmtSexpr(cw2)} ${fmtSexpr(ch2)}) (stroke (width 0.05) (type solid)) (fill none) (layer "F.CrtYd"))`,
  );

  for (const pad of pads) {
    const layersStr = pad.padType === "thru_hole" ? `"*.Cu" "*.Mask"` : `"F.Cu" "F.Paste" "F.Mask"`;
    const drillPart = pad.drill && pad.drill > 0 ? ` (drill ${fmtSexpr(pad.drill)})` : "";
    const rratioPart = pad.shape === "roundrect" ? " (roundrect_rratio 0.25)" : "";
    lines.push(
      `  (pad ${quoteSexpr(pad.number)} ${pad.padType} ${pad.shape} (at ${fmtSexpr(pad.x)} ${fmtSexpr(pad.y)}) (size ${fmtSexpr(pad.width)} ${fmtSexpr(pad.height)})${drillPart} (layers ${layersStr})${rratioPart})`,
    );
  }
  lines.push(`)`);
  return lines.join("\n");
}

function asObj(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : undefined;
}

function asNonEmptyStr(val: unknown): string | undefined {
  if (typeof val === "string") {
    const t = val.trim();
    return t.length > 0 ? t : undefined;
  }
  return undefined;
}

function parseEasyEdaPads(shapes: unknown, originX = 0, originY = 0): SynthesizedPadSpec[] {
  if (!Array.isArray(shapes)) return [];
  const pads: SynthesizedPadSpec[] = [];
  const UNIT_TO_MM = 0.254; // EasyEDA 10-mil unit -> mm
  for (const raw of shapes) {
    if (typeof raw !== "string" || !raw.startsWith("PAD~")) continue;
    const parts = raw.split("~");
    const shapeRaw = (parts[1] ?? "RECT").toUpperCase();
    const xRaw = Number.parseFloat(parts[2] ?? "0");
    const yRaw = Number.parseFloat(parts[3] ?? "0");
    const wRaw = Number.parseFloat(parts[4] ?? "4");
    const hRaw = Number.parseFloat(parts[5] ?? "4");
    const layerId = parts[6] ?? "1";
    const number = asNonEmptyStr(parts[8]) ?? String(pads.length + 1);
    const holeRaw = Number.parseFloat(parts[9] ?? "0");
    if (!Number.isFinite(xRaw) || !Number.isFinite(yRaw)) continue;

    const drillMm = Number.isFinite(holeRaw) && holeRaw > 0 ? roundCoord(holeRaw * 2 * UNIT_TO_MM) : 0;
    const isThru = drillMm > 0 || layerId === "11";
    const shape: SynthesizedPadSpec["shape"] =
      shapeRaw === "ELLIPSE" || shapeRaw === "CIRCLE" ? "circle" : shapeRaw === "OVAL" ? "oval" : "roundrect";

    pads.push({
      number,
      padType: isThru ? "thru_hole" : "smd",
      shape,
      x: roundCoord((xRaw - originX) * UNIT_TO_MM),
      y: roundCoord((yRaw - originY) * UNIT_TO_MM),
      width: roundCoord(Math.max(0.2, (Number.isFinite(wRaw) ? wRaw : 4) * UNIT_TO_MM)),
      height: roundCoord(Math.max(0.2, (Number.isFinite(hRaw) ? hRaw : 4) * UNIT_TO_MM)),
      ...(isThru && drillMm > 0 ? { drill: drillMm } : {}),
    });
  }
  return pads;
}

function parseEasyEdaPins(shapes: unknown): Array<{ number: string; name: string }> {
  if (!Array.isArray(shapes)) return [];
  const pins: Array<{ number: string; name: string }> = [];
  for (const raw of shapes) {
    if (typeof raw !== "string" || !raw.startsWith("P~")) continue;
    const segs = raw.split(/\^\^|#@\$/);
    const headParts = (segs[0] ?? "").split("~");
    const number = asNonEmptyStr(headParts[3]) ?? String(pins.length + 1);
    let name: string | undefined;
    for (let i = 1; i < segs.length; i++) {
      const parts = segs[i]!.split("~");
      if (parts.length >= 5 && parts[0] === "1") {
        name = asNonEmptyStr(parts[4]);
        if (name) break;
      } else if (parts.length === 2) {
        name = asNonEmptyStr(parts[1]);
        if (name) break;
      }
    }
    pins.push({ number, name: name ?? `P${number}` });
  }
  return pins;
}

function extractEasyEdaStepUrl(shapes: unknown): string | undefined {
  if (!Array.isArray(shapes)) return undefined;
  for (const raw of shapes) {
    if (typeof raw !== "string" || !raw.startsWith("SVGNODE~")) continue;
    const jsonPart = raw.slice("SVGNODE~".length);
    try {
      const parsed = asObj(JSON.parse(jsonPart));
      const attrs = asObj(parsed?.["attrs"]);
      const uuid = asNonEmptyStr(attrs?.["uuid"]);
      if (uuid) {
        return `https://modules.easyeda.com/3dmodel/${encodeURIComponent(uuid)}`;
      }
    } catch {
      // Ignore malformed SVGNODE entries
    }
  }
  return undefined;
}

function lookupOfflineCatalogHint(query: ComponentAssetQuery): {
  mpn?: string;
  lcscId?: string;
  footprintName?: string;
} {
  const lcscTarget = query.lcscId?.trim().toUpperCase();
  const mpnTarget = query.mpn?.trim().toUpperCase();
  for (const rec of BUILTIN_DISTRIBUTOR_CATALOG) {
    const matchedLcsc = lcscTarget
      ? rec.offers.find((o) => o.distributor === "lcsc" && o.sku.toUpperCase() === lcscTarget)
      : undefined;
    const matchedMpn = mpnTarget && rec.mpn.toUpperCase() === mpnTarget;
    if (matchedLcsc || matchedMpn) {
      const lcscOffer = rec.offers.find((o) => o.distributor === "lcsc");
      return {
        mpn: rec.mpn,
        ...(lcscOffer?.sku ? { lcscId: lcscOffer.sku } : {}),
        ...(rec.packageName ? { footprintName: rec.packageName } : {}),
      };
    }
  }
  return {};
}

function buildSynthesizedAssetFallback(query: ComponentAssetQuery): FetchedComponentAssets {
  const hint = lookupOfflineCatalogHint(query);
  const mpn = query.mpn?.trim() || hint.mpn;
  const lcscId = query.lcscId?.trim() || hint.lcscId;
  const footprintName = query.footprint?.trim() || hint.footprintName || "0603";
  const synth = synthesizePadSpecsForFootprint(footprintName);
  const kicadModSexpr = buildKiCadModSexpr(footprintName, synth.bodySize, synth.pads, mpn ?? lcscId);
  const pins = synth.pads.map((p) => ({ number: p.number, name: `P${p.number}` }));

  return {
    source: "synthesized_fallback",
    ...(mpn ? { mpn } : {}),
    ...(lcscId ? { lcscId } : {}),
    footprintName,
    kicadModSexpr,
    symbolSummary: {
      name: mpn ?? lcscId ?? footprintName,
      pinCount: pins.length,
      pins,
    },
  };
}

function buildAssetFetchUrl(lcscId: string, endpointUrl?: string): string {
  if (!endpointUrl) {
    return `https://easyeda.com/api/products/${encodeURIComponent(lcscId)}/components?version=6.4.19.5`;
  }
  if (endpointUrl.includes("{lcscId}")) {
    return endpointUrl.replace(/\{lcscId\}/g, encodeURIComponent(lcscId));
  }
  const url = new URL(endpointUrl);
  if (!url.searchParams.has("lcscId") && !url.pathname.toUpperCase().includes(lcscId.toUpperCase())) {
    url.searchParams.set("lcscId", lcscId);
  }
  return url.toString();
}

function parseLiveAssetPayload(payload: unknown, query: ComponentAssetQuery): FetchedComponentAssets | undefined {
  const root = asObj(payload);
  if (!root) return undefined;

  const resultObj = asObj(root["result"]) ?? asObj(root["data"]) ?? root;
  const dataStr = asObj(resultObj["dataStr"]);
  const headObj = asObj(dataStr?.["head"]);
  const cPara = asObj(headObj?.["c_para"]);
  const packageDetail = asObj(resultObj["packageDetail"]);
  const pkgDataStr = asObj(packageDetail?.["dataStr"]);
  const pkgHead = asObj(pkgDataStr?.["head"]);
  const pkgPara = asObj(pkgHead?.["c_para"]);
  const lcscObj = asObj(resultObj["lcsc"]);

  const mpn =
    asNonEmptyStr(resultObj["mpn"]) ??
    asNonEmptyStr(resultObj["MPN"]) ??
    asNonEmptyStr(cPara?.["Manufacturer Part"]) ??
    asNonEmptyStr(resultObj["title"]) ??
    query.mpn?.trim();

  const lcscId =
    asNonEmptyStr(resultObj["lcscId"]) ??
    asNonEmptyStr(lcscObj?.["number"]) ??
    asNonEmptyStr(cPara?.["LCSC Part Name"]) ??
    query.lcscId?.trim();

  const footprintName =
    asNonEmptyStr(resultObj["footprintName"]) ??
    asNonEmptyStr(resultObj["footprint"]) ??
    asNonEmptyStr(packageDetail?.["title"]) ??
    asNonEmptyStr(pkgPara?.["package"]) ??
    asNonEmptyStr(cPara?.["package"]) ??
    query.footprint?.trim() ??
    "0603";

  // Extract explicit pads or EasyEDA PAD~ shape lines
  let pads: SynthesizedPadSpec[] = [];
  if (Array.isArray(resultObj["pads"])) {
    for (let i = 0; i < (resultObj["pads"] as unknown[]).length; i++) {
      const p = asObj((resultObj["pads"] as unknown[])[i]);
      if (!p) continue;
      const x = Number(p["xMm"] ?? p["x"] ?? 0);
      const y = Number(p["yMm"] ?? p["y"] ?? 0);
      const width = Number(p["widthMm"] ?? p["width"] ?? 0.8);
      const height = Number(p["heightMm"] ?? p["height"] ?? 0.8);
      const drill = Number(p["drillMm"] ?? p["drill"] ?? 0);
      const shapeRaw = asNonEmptyStr(p["shape"]);
      const shape: SynthesizedPadSpec["shape"] =
        shapeRaw === "circle" || shapeRaw === "rect" || shapeRaw === "oval" || shapeRaw === "roundrect"
          ? shapeRaw
          : "roundrect";
      pads.push({
        number: asNonEmptyStr(p["number"]) ?? String(i + 1),
        padType: drill > 0 ? "thru_hole" : "smd",
        shape,
        x: Number.isFinite(x) ? x : 0,
        y: Number.isFinite(y) ? y : 0,
        width: Number.isFinite(width) && width > 0 ? width : 0.8,
        height: Number.isFinite(height) && height > 0 ? height : 0.8,
        ...(Number.isFinite(drill) && drill > 0 ? { drill } : {}),
      });
    }
  } else if (pkgDataStr?.["shape"]) {
    const ox = Number(pkgHead?.["x"] ?? 0);
    const oy = Number(pkgHead?.["y"] ?? 0);
    pads = parseEasyEdaPads(pkgDataStr["shape"], Number.isFinite(ox) ? ox : 0, Number.isFinite(oy) ? oy : 0);
  }

  // Extract symbol pins
  let pins: Array<{ number: string; name: string }> = [];
  const rawSymSummary = asObj(resultObj["symbolSummary"]);
  if (rawSymSummary && Array.isArray(rawSymSummary["pins"])) {
    for (let i = 0; i < (rawSymSummary["pins"] as unknown[]).length; i++) {
      const pinObj = asObj((rawSymSummary["pins"] as unknown[])[i]);
      if (!pinObj) continue;
      pins.push({
        number: asNonEmptyStr(pinObj["number"]) ?? String(i + 1),
        name: asNonEmptyStr(pinObj["name"]) ?? `P${i + 1}`,
      });
    }
  } else if (Array.isArray(resultObj["pins"])) {
    for (let i = 0; i < (resultObj["pins"] as unknown[]).length; i++) {
      const pinObj = asObj((resultObj["pins"] as unknown[])[i]);
      if (!pinObj) continue;
      pins.push({
        number: asNonEmptyStr(pinObj["number"]) ?? String(i + 1),
        name: asNonEmptyStr(pinObj["name"]) ?? `P${i + 1}`,
      });
    }
  } else if (dataStr?.["shape"]) {
    pins = parseEasyEdaPins(dataStr["shape"]);
  }

  const synth = synthesizePadSpecsForFootprint(footprintName, pins.length > 0 ? pins.length : undefined);
  if (pads.length === 0) {
    pads = synth.pads;
  }
  if (pins.length === 0) {
    pins = pads.map((p) => ({ number: p.number, name: `P${p.number}` }));
  }

  let bodyW = synth.bodySize[0];
  let bodyH = synth.bodySize[1];
  if (pads.length > 0) {
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const p of pads) {
      minX = Math.min(minX, p.x - p.width * 0.5);
      maxX = Math.max(maxX, p.x + p.width * 0.5);
      minY = Math.min(minY, p.y - p.height * 0.5);
      maxY = Math.max(maxY, p.y + p.height * 0.5);
    }
    if (Number.isFinite(minX)) {
      bodyW = Math.max(1.0, roundCoord(maxX - minX));
      bodyH = Math.max(1.0, roundCoord(maxY - minY));
    }
  }

  const providedSexpr = asNonEmptyStr(resultObj["kicadModSexpr"]);
  const kicadModSexpr = providedSexpr ?? buildKiCadModSexpr(footprintName, [bodyW, bodyH], pads, mpn ?? lcscId);

  const stepModelUrl =
    asNonEmptyStr(resultObj["stepModelUrl"]) ??
    asNonEmptyStr(resultObj["stepUrl"]) ??
    asNonEmptyStr(resultObj["model3dUrl"]) ??
    extractEasyEdaStepUrl(pkgDataStr?.["shape"]);

  const symbolName = asNonEmptyStr(rawSymSummary?.["name"]) ?? mpn ?? lcscId ?? footprintName;

  return {
    source: "live_api",
    ...(mpn ? { mpn } : {}),
    ...(lcscId ? { lcscId } : {}),
    footprintName,
    kicadModSexpr,
    symbolSummary: {
      name: symbolName,
      pinCount: pins.length,
      pins,
    },
    ...(stepModelUrl ? { stepModelUrl } : {}),
  };
}

/**
 * Fetches EasyEDA / LCSC component assets (`.kicad_mod` footprint, symbol pin
 * summary, optional 3D STEP URL) when `lcscId` + `fetcher` (or `endpointUrl`)
 * are provided. Falls back cleanly to a synthesized KiCad `.kicad_mod` when
 * offline or if HTTP fetching fails.
 */
export async function fetchLiveComponentAssets(
  query: ComponentAssetQuery,
  options?: FetchComponentAssetsOptions,
): Promise<FetchedComponentAssets> {
  const lcscId = query.lcscId?.trim();
  const hasLiveTransport = Boolean(lcscId && (options?.fetcher || options?.endpointUrl));

  if (hasLiveTransport && lcscId) {
    const fetcher = options?.fetcher ?? globalThis.fetch;
    if (typeof fetcher === "function") {
      try {
        const url = buildAssetFetchUrl(lcscId, options?.endpointUrl);
        const response = await fetcher(url, {
          method: "GET",
          headers: { Accept: "application/json" },
        });
        if (response.ok) {
          const payload: unknown = await response.json();
          const parsed = parseLiveAssetPayload(payload, query);
          if (parsed) {
            return parsed;
          }
        }
      } catch {
        // Fall back cleanly to synthesized asset below
      }
    }
  }

  return buildSynthesizedAssetFallback(query);
}

// ── 3. Fab Order Payload Builder & Submission ──

export type OrderVendor = "jlcpcb" | "pcbway" | "macrofab";

export interface FabShippingAddress {
  name: string;
  country: string;
  city?: string;
}

export interface BuildFabOrderOptions {
  vendor: OrderVendor;
  quantity?: number;
  surfaceFinish?: "HASL" | "LEAD_FREE_HASL" | "ENIG";
  assembleSmt?: boolean;
  shippingAddress?: FabShippingAddress;
}

export interface FabOrderBoardSummary {
  widthMm: number;
  heightMm: number;
  areaCm2: number;
  layerCount: number;
  componentCount: number;
  traceCount: number;
  viaCount: number;
}

export interface FabOrderQuoteSummary {
  vendor: OrderVendor;
  pcbCostUsd: number;
  assemblySetupFeeUsd: number;
  componentBomCostUsd: number;
  extendedFeederFeeUsd: number;
  shippingEstimateUsd: number;
  totalCostUsd: number;
  unitCostUsd: number;
  leadTimeDays: number;
  currency: "USD";
}

export interface FabOrderPayload {
  vendor: OrderVendor;
  quantity: number;
  surfaceFinish: "HASL" | "LEAD_FREE_HASL" | "ENIG";
  assembleSmt: boolean;
  shippingAddress?: FabShippingAddress;
  boardSummary: FabOrderBoardSummary;
  gerberFiles: Record<string, string>;
  bomCsv: string;
  cplCsv: string;
  quote: FabOrderQuoteSummary;
  bomSummary: {
    uniqueLines: number;
    totalPartsPerBoard: number;
    matchedLines: number;
    unmatchedLines: number;
  };
}

export interface SubmitFabOrderOptions {
  dryRun?: boolean;
  endpointUrl?: string;
  apiKey?: string;
  fetcher?: typeof globalThis.fetch;
}

export interface FabOrderSubmissionResult {
  status: "dry_run_preview" | "submitted" | "confirmed" | string;
  dryRun: boolean;
  vendor: OrderVendor;
  orderId: string;
  totalCostUsd: number;
  currency: "USD";
  estimatedLeadTimeDays: number;
  fileCount: number;
  validationWarnings: string[];
  checkoutUrl?: string;
  rawResponse?: unknown;
}

function roundUsd2(n: number): number {
  return Math.round(n * 100) / 100;
}

function roundUsd6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function buildMacrofabQuoteSummary(
  areaCm2: number,
  layerCount: number,
  quantity: number,
  surfaceFinish: "HASL" | "LEAD_FREE_HASL" | "ENIG",
  assembleSmt: boolean,
  componentCount: number,
  baseQuote: FabQuoteResultLike,
): FabOrderQuoteSummary {
  const finishFee = surfaceFinish === "ENIG" ? 20.0 : surfaceFinish === "LEAD_FREE_HASL" ? 5.0 : 0;
  const pcbCostUsd = roundUsd2(15.0 + areaCm2 * 0.025 * quantity * (layerCount / 2) + finishFee);
  const assemblySetupFeeUsd = assembleSmt ? roundUsd2(25.0 + componentCount * quantity * 0.08) : 0;
  const componentBomCostUsd = assembleSmt ? baseQuote.componentBomCostUsd : 0;
  const shippingEstimateUsd = 14.0;
  const totalCostUsd = roundUsd2(pcbCostUsd + assemblySetupFeeUsd + componentBomCostUsd + shippingEstimateUsd);
  return {
    vendor: "macrofab",
    pcbCostUsd,
    assemblySetupFeeUsd,
    componentBomCostUsd,
    extendedFeederFeeUsd: 0,
    shippingEstimateUsd,
    totalCostUsd,
    unitCostUsd: roundUsd6(totalCostUsd / quantity),
    leadTimeDays: assembleSmt ? 10 : 7,
    currency: "USD",
  };
}

interface FabQuoteResultLike {
  pcbCostUsd: number;
  assemblySetupFeeUsd: number;
  componentBomCostUsd: number;
  extendedFeederFeeUsd: number;
  shippingEstimateUsd: number;
  totalCostUsd: number;
  unitCostUsd: number;
  leadTimeDays: number;
}

/**
 * Bundles RS-274X Gerbers + Excellon drill files, BOM CSV, pick-and-place CPL CSV,
 * board summary, and fabrication/assembly quote into a manufacturer-ready `FabOrderPayload`.
 */
export async function buildFabOrderPayload(
  board: string | KiCadBoard,
  options: BuildFabOrderOptions,
): Promise<FabOrderPayload> {
  const parsedBoard = typeof board === "string" ? parseKiCadBoard(board) : board;
  const rawQty = options.quantity ?? 5;
  if (!Number.isFinite(rawQty) || rawQty < 1) {
    throw new RangeError(`Order quantity must be a positive integer, got ${String(rawQty)}.`);
  }
  const quantity = Math.floor(rawQty);
  const surfaceFinish = options.surfaceFinish ?? "HASL";
  const assembleSmt = Boolean(options.assembleSmt);

  const pcbLayout = kicadBoardToPcbLayout(parsedBoard);
  const manufacturingFiles = generateManufacturingFiles(pcbLayout);
  const gerberFiles: Record<string, string> = {};
  for (const file of manufacturingFiles) {
    gerberFiles[file.filename] = file.content;
  }

  const bomReport = await enrichBoardBomWithSupplyChain(parsedBoard, { quantity });
  const componentValues: Record<string, string> = {};
  for (const fp of parsedBoard.footprints) {
    if (fp.refDes && fp.value) {
      componentValues[fp.refDes] = fp.value;
    }
  }
  const centroidRecords = generateCentroidRecords(pcbLayout, { componentValues });
  const cplCsv =
    options.vendor === "jlcpcb" ? formatJlcpcbCplCsv(centroidRecords) : formatStandardCentroidCsv(centroidRecords);

  const quoteVendor = options.vendor === "macrofab" ? "pcbway" : options.vendor;
  const quoteComparison = await estimateFabQuote(parsedBoard, {
    quantity,
    surfaceFinish,
    assembleSmt,
    vendors: [quoteVendor],
  });
  const baseQuote = quoteComparison.quotes[0]!;

  const quote: FabOrderQuoteSummary =
    options.vendor === "macrofab"
      ? buildMacrofabQuoteSummary(
          quoteComparison.areaCm2,
          quoteComparison.layerCount,
          quantity,
          surfaceFinish,
          assembleSmt,
          parsedBoard.footprints.length,
          baseQuote,
        )
      : {
          vendor: options.vendor,
          pcbCostUsd: baseQuote.pcbCostUsd,
          assemblySetupFeeUsd: baseQuote.assemblySetupFeeUsd,
          componentBomCostUsd: baseQuote.componentBomCostUsd,
          extendedFeederFeeUsd: baseQuote.extendedFeederFeeUsd,
          shippingEstimateUsd: baseQuote.shippingEstimateUsd,
          totalCostUsd: baseQuote.totalCostUsd,
          unitCostUsd: baseQuote.unitCostUsd,
          leadTimeDays: baseQuote.leadTimeDays,
          currency: "USD",
        };

  return {
    vendor: options.vendor,
    quantity,
    surfaceFinish,
    assembleSmt,
    ...(options.shippingAddress ? { shippingAddress: { ...options.shippingAddress } } : {}),
    boardSummary: {
      widthMm: quoteComparison.boardWidthMm,
      heightMm: quoteComparison.boardHeightMm,
      areaCm2: quoteComparison.areaCm2,
      layerCount: quoteComparison.layerCount,
      componentCount: parsedBoard.footprints.length,
      traceCount: parsedBoard.segments.length,
      viaCount: parsedBoard.vias.length,
    },
    gerberFiles,
    bomCsv: bomReport.jlcpcbBomCsv,
    cplCsv,
    quote,
    bomSummary: {
      uniqueLines: bomReport.uniqueLines,
      totalPartsPerBoard: bomReport.totalPartsPerBoard,
      matchedLines: bomReport.matchedLines,
      unmatchedLines: bomReport.unmatchedLines,
    },
  };
}

/**
 * Validates and submits a `FabOrderPayload` to a fabrication vendor API.
 * Defaults to `dryRun: true`, returning a validated checkout preview without
 * making any network request or financial charge.
 */
export async function submitFabOrder(
  payload: FabOrderPayload,
  options?: SubmitFabOrderOptions,
): Promise<FabOrderSubmissionResult> {
  const dryRun = options?.dryRun !== false;
  const fileNames = Object.keys(payload.gerberFiles);
  if (fileNames.length === 0) {
    throw new Error("FabOrderPayload must contain at least one Gerber or drill file.");
  }
  if (!Number.isFinite(payload.quantity) || payload.quantity < 1) {
    throw new RangeError(`FabOrderPayload quantity must be >= 1, got ${String(payload.quantity)}.`);
  }

  const validationWarnings: string[] = [];
  if (!fileNames.some((f) => f.toLowerCase().includes("boardoutline") || f.toLowerCase().includes("outline"))) {
    validationWarnings.push("Missing BoardOutline.gbr profile file in gerberFiles.");
  }
  if (payload.assembleSmt && payload.bomSummary.unmatchedLines > 0) {
    validationWarnings.push(`${payload.bomSummary.unmatchedLines} BOM line(s) are unmatched in distributor catalog.`);
  }
  if (payload.assembleSmt && payload.cplCsv.trim().split("\n").length <= 1) {
    validationWarnings.push("CPL centroid CSV contains no component placement rows.");
  }

  if (dryRun) {
    const previewHash = deterministicUuid(
      `order-preview:${payload.vendor}:${payload.quantity}:${payload.boardSummary.widthMm}x${payload.boardSummary.heightMm}:${fileNames.join(",")}`,
    )
      .slice(0, 8)
      .toUpperCase();
    return {
      status: "dry_run_preview",
      dryRun: true,
      vendor: payload.vendor,
      orderId: `PREVIEW-${payload.vendor.toUpperCase()}-${previewHash}`,
      totalCostUsd: payload.quote.totalCostUsd,
      currency: "USD",
      estimatedLeadTimeDays: payload.quote.leadTimeDays,
      fileCount: fileNames.length,
      validationWarnings,
    };
  }

  const endpointUrl = options?.endpointUrl?.trim();
  if (!endpointUrl) {
    throw new Error("Live fab order submission (dryRun: false) requires options.endpointUrl.");
  }
  const fetcher = options?.fetcher ?? globalThis.fetch;
  if (typeof fetcher !== "function") {
    throw new Error("Live fab order submission requires fetch() support or a custom fetcher.");
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (options?.apiKey) {
    headers["Authorization"] = `Bearer ${options.apiKey}`;
    headers["x-api-key"] = options.apiKey;
  }

  const response = await fetcher(endpointUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(`Fab order submission failed with HTTP ${response.status} ${response.statusText}`.trim());
  }

  const body: unknown = await response.json();
  const obj = asObj(body);
  const orderId =
    asNonEmptyStr(obj?.["orderId"]) ??
    asNonEmptyStr(obj?.["order_id"]) ??
    asNonEmptyStr(obj?.["id"]) ??
    `ORD-${payload.vendor.toUpperCase()}-${deterministicUuid(endpointUrl).slice(0, 8).toUpperCase()}`;
  const status = asNonEmptyStr(obj?.["status"]) ?? "submitted";
  const checkoutUrl = asNonEmptyStr(obj?.["checkoutUrl"]) ?? asNonEmptyStr(obj?.["checkout_url"]);
  const totalCostUsd =
    typeof obj?.["totalCostUsd"] === "number" && Number.isFinite(obj["totalCostUsd"])
      ? obj["totalCostUsd"]
      : payload.quote.totalCostUsd;
  const estimatedLeadTimeDays =
    typeof obj?.["estimatedLeadTimeDays"] === "number" && Number.isFinite(obj["estimatedLeadTimeDays"])
      ? obj["estimatedLeadTimeDays"]
      : payload.quote.leadTimeDays;

  return {
    status,
    dryRun: false,
    vendor: payload.vendor,
    orderId,
    totalCostUsd,
    currency: "USD",
    estimatedLeadTimeDays,
    fileCount: fileNames.length,
    validationWarnings,
    ...(checkoutUrl ? { checkoutUrl } : {}),
    rawResponse: body,
  };
}
