// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Searchable KiCad `.kicad_mod` Footprint Library Browser (`packages/editor`).
 *
 * Provides a curated built-in catalog of 15 standard KiCad footprints with
 * accurate millimeter pad geometries, dynamic `.kicad_mod` parsing from
 * `projectFiles` via `@modelscript/kicad/parser`, category & substring search,
 * immutable `placeFootprintInLayout()` placement onto `PCBLayout`, and an
 * interactive drawer UI with inline SVG footprint previews.
 */

import type { BomEntry, ECADPoint, NetlistComponent, PCBLayout, PadDefinition } from "@modelscript/eda/ecad";
import { parseKiCadFootprint } from "@modelscript/kicad/parser";
import type { KiCadFootprint, KiCadPad } from "@modelscript/kicad/types";
import React, { useMemo, useState } from "react";

export type FootprintCatalogCategory =
  "Passives" | "Semiconductors" | "ICs & Packages" | "BGA & QFN" | "Connectors" | "Project";

export const FOOTPRINT_CATALOG_CATEGORIES: ReadonlyArray<"All" | FootprintCatalogCategory> = [
  "All",
  "Passives",
  "Semiconductors",
  "ICs & Packages",
  "BGA & QFN",
  "Connectors",
  "Project",
];

export interface FootprintPadSpec {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  drill: number;
  shape: "circle" | "rect" | "oval" | "roundrect";
  layer: "TopCopper" | "BottomCopper" | "Multi";
}

export interface FootprintCatalogEntry {
  footprintId: string;
  name: string;
  category: FootprintCatalogCategory;
  prefix: string;
  defaultValue: string;
  description: string;
  pads: FootprintPadSpec[];
  courtyardMm: [number, number];
  source: "builtin" | "project";
}

function roundMm(n: number): number {
  const rounded = Math.round(n * 1e4) / 1e4;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function makeTwoPadSmd(
  offsetX: number,
  width: number,
  height: number,
  shape: FootprintPadSpec["shape"] = "roundrect",
): FootprintPadSpec[] {
  return [
    { name: "1", x: -offsetX, y: 0, width, height, drill: 0, shape, layer: "TopCopper" },
    { name: "2", x: offsetX, y: 0, width, height, drill: 0, shape, layer: "TopCopper" },
  ];
}

function makeDualRowSmdPads(
  pinsPerSide: number,
  rowCenterX: number,
  pitchY: number,
  padW: number,
  padH: number,
): FootprintPadSpec[] {
  const pads: FootprintPadSpec[] = [];
  const halfSpan = ((pinsPerSide - 1) * pitchY) / 2;
  for (let i = 0; i < pinsPerSide; i++) {
    pads.push({
      name: String(i + 1),
      x: -rowCenterX,
      y: roundMm(-halfSpan + i * pitchY),
      width: padW,
      height: padH,
      drill: 0,
      shape: "roundrect",
      layer: "TopCopper",
    });
  }
  for (let i = 0; i < pinsPerSide; i++) {
    pads.push({
      name: String(pinsPerSide + i + 1),
      x: rowCenterX,
      y: roundMm(halfSpan - i * pitchY),
      width: padW,
      height: padH,
      drill: 0,
      shape: "roundrect",
      layer: "TopCopper",
    });
  }
  return pads;
}

function makeQuadPerimeterPads(
  pinsPerSide: number,
  centerOffset: number,
  pitch: number,
  padLen: number,
  padWidth: number,
): FootprintPadSpec[] {
  const pads: FootprintPadSpec[] = [];
  const halfSpan = ((pinsPerSide - 1) * pitch) / 2;
  let pinNum = 1;

  // Left side: top to bottom
  for (let i = 0; i < pinsPerSide; i++) {
    pads.push({
      name: String(pinNum++),
      x: -centerOffset,
      y: roundMm(-halfSpan + i * pitch),
      width: padLen,
      height: padWidth,
      drill: 0,
      shape: "roundrect",
      layer: "TopCopper",
    });
  }
  // Bottom side: left to right
  for (let i = 0; i < pinsPerSide; i++) {
    pads.push({
      name: String(pinNum++),
      x: roundMm(-halfSpan + i * pitch),
      y: centerOffset,
      width: padWidth,
      height: padLen,
      drill: 0,
      shape: "roundrect",
      layer: "TopCopper",
    });
  }
  // Right side: bottom to top
  for (let i = 0; i < pinsPerSide; i++) {
    pads.push({
      name: String(pinNum++),
      x: centerOffset,
      y: roundMm(halfSpan - i * pitch),
      width: padLen,
      height: padWidth,
      drill: 0,
      shape: "roundrect",
      layer: "TopCopper",
    });
  }
  // Top side: right to left
  for (let i = 0; i < pinsPerSide; i++) {
    pads.push({
      name: String(pinNum++),
      x: roundMm(halfSpan - i * pitch),
      y: -centerOffset,
      width: padWidth,
      height: padLen,
      drill: 0,
      shape: "roundrect",
      layer: "TopCopper",
    });
  }
  return pads;
}

function makeBgaGridPads(
  rowLabels: readonly string[],
  cols: number,
  pitch: number,
  ballDia: number,
): FootprintPadSpec[] {
  const pads: FootprintPadSpec[] = [];
  const halfSpanY = ((rowLabels.length - 1) * pitch) / 2;
  const halfSpanX = ((cols - 1) * pitch) / 2;
  for (let r = 0; r < rowLabels.length; r++) {
    const rowLabel = rowLabels[r]!;
    for (let c = 0; c < cols; c++) {
      pads.push({
        name: `${rowLabel}${c + 1}`,
        x: roundMm(-halfSpanX + c * pitch),
        y: roundMm(-halfSpanY + r * pitch),
        width: ballDia,
        height: ballDia,
        drill: 0,
        shape: "circle",
        layer: "TopCopper",
      });
    }
  }
  return pads;
}

function makePinHeaderPads(count: number, pitch = 2.54, padSize = 1.7, drill = 1.0): FootprintPadSpec[] {
  const pads: FootprintPadSpec[] = [];
  for (let i = 0; i < count; i++) {
    pads.push({
      name: String(i + 1),
      x: 0,
      y: roundMm(i * pitch),
      width: padSize,
      height: padSize,
      drill,
      shape: i === 0 ? "rect" : "oval",
      layer: "Multi",
    });
  }
  return pads;
}

export const BUILTIN_KICAD_FOOTPRINT_CATALOG: ReadonlyArray<FootprintCatalogEntry> = [
  // ── Passives ──
  {
    footprintId: "Resistor_SMD:R_0402_1005Metric",
    name: "R_0402_1005Metric",
    category: "Passives",
    prefix: "R",
    defaultValue: "10k",
    description: "0402 (1005 metric) SMD chip resistor",
    pads: makeTwoPadSmd(0.48, 0.56, 0.62),
    courtyardMm: [1.82, 1.02],
    source: "builtin",
  },
  {
    footprintId: "Resistor_SMD:R_0603_1608Metric",
    name: "R_0603_1608Metric",
    category: "Passives",
    prefix: "R",
    defaultValue: "10k",
    description: "0603 (1608 metric) SMD chip resistor",
    pads: makeTwoPadSmd(0.825, 0.8, 0.95),
    courtyardMm: [2.96, 1.46],
    source: "builtin",
  },
  {
    footprintId: "Resistor_SMD:R_0805_2012Metric",
    name: "R_0805_2012Metric",
    category: "Passives",
    prefix: "R",
    defaultValue: "10k",
    description: "0805 (2012 metric) SMD chip resistor",
    pads: makeTwoPadSmd(0.9125, 1.025, 1.4),
    courtyardMm: [3.36, 1.9],
    source: "builtin",
  },
  {
    footprintId: "Capacitor_SMD:C_0603_1608Metric",
    name: "C_0603_1608Metric",
    category: "Passives",
    prefix: "C",
    defaultValue: "100nF",
    description: "0603 (1608 metric) SMD ceramic capacitor",
    pads: makeTwoPadSmd(0.8, 0.9, 0.95),
    courtyardMm: [2.96, 1.46],
    source: "builtin",
  },
  {
    footprintId: "Capacitor_SMD:C_0805_2012Metric",
    name: "C_0805_2012Metric",
    category: "Passives",
    prefix: "C",
    defaultValue: "10uF",
    description: "0805 (2012 metric) SMD ceramic capacitor",
    pads: makeTwoPadSmd(0.9375, 0.975, 1.4),
    courtyardMm: [3.36, 1.9],
    source: "builtin",
  },

  // ── Semiconductors ──
  {
    footprintId: "LED_SMD:LED_0603_1608Metric",
    name: "LED_0603_1608Metric",
    category: "Semiconductors",
    prefix: "D",
    defaultValue: "LED",
    description: "0603 (1608 metric) SMD LED (1=K, 2=A)",
    pads: makeTwoPadSmd(0.7875, 0.875, 0.95),
    courtyardMm: [2.96, 1.46],
    source: "builtin",
  },
  {
    footprintId: "Package_TO_SOT_SMD:SOT-23",
    name: "SOT-23",
    category: "Semiconductors",
    prefix: "Q",
    defaultValue: "2N7002",
    description: "3-pin SOT-23 SMD small-signal transistor / MOSFET",
    pads: [
      { name: "1", x: -1.1, y: -0.95, width: 1.4, height: 0.6, drill: 0, shape: "roundrect", layer: "TopCopper" },
      { name: "2", x: -1.1, y: 0.95, width: 1.4, height: 0.6, drill: 0, shape: "roundrect", layer: "TopCopper" },
      { name: "3", x: 1.1, y: 0, width: 1.4, height: 0.6, drill: 0, shape: "roundrect", layer: "TopCopper" },
    ],
    courtyardMm: [4.1, 3.4],
    source: "builtin",
  },

  // ── ICs & Packages ──
  {
    footprintId: "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm",
    name: "SOIC-8_3.9x4.9mm_P1.27mm",
    category: "ICs & Packages",
    prefix: "U",
    defaultValue: "LM358",
    description: "8-pin SOIC (3.9x4.9mm body, 1.27mm pitch)",
    pads: makeDualRowSmdPads(4, 2.475, 1.27, 1.95, 0.6),
    courtyardMm: [7.4, 5.4],
    source: "builtin",
  },
  {
    footprintId: "Package_SO:SOIC-16_3.9x9.9mm_P1.27mm",
    name: "SOIC-16_3.9x9.9mm_P1.27mm",
    category: "ICs & Packages",
    prefix: "U",
    defaultValue: "74HC595",
    description: "16-pin SOIC (3.9x9.9mm body, 1.27mm pitch)",
    pads: makeDualRowSmdPads(8, 2.475, 1.27, 1.95, 0.6),
    courtyardMm: [7.4, 10.4],
    source: "builtin",
  },
  {
    footprintId: "Package_QFP:LQFP-32_7x7mm_P0.8mm",
    name: "LQFP-32_7x7mm_P0.8mm",
    category: "ICs & Packages",
    prefix: "U",
    defaultValue: "STM32G431",
    description: "32-pin LQFP (7x7mm body, 0.8mm pitch)",
    pads: makeQuadPerimeterPads(8, 4.25, 0.8, 1.5, 0.55),
    courtyardMm: [10.5, 10.5],
    source: "builtin",
  },

  // ── BGA & QFN ──
  {
    footprintId: "Package_DFN_QFN:QFN-24-1EP_4x4mm_P0.5mm",
    name: "QFN-24-1EP_4x4mm_P0.5mm",
    category: "BGA & QFN",
    prefix: "U",
    defaultValue: "QFN24",
    description: "24-pin QFN with center thermal pad (4x4mm, 0.5mm pitch)",
    pads: [
      ...makeQuadPerimeterPads(6, 1.975, 0.5, 0.85, 0.28),
      { name: "25", x: 0, y: 0, width: 2.65, height: 2.65, drill: 0, shape: "rect", layer: "TopCopper" },
    ],
    courtyardMm: [5.3, 5.3],
    source: "builtin",
  },
  {
    footprintId: "Package_BGA:BGA-16_4x4_P0.8mm",
    name: "BGA-16_4x4_P0.8mm",
    category: "BGA & QFN",
    prefix: "U",
    defaultValue: "BGA16",
    description: "16-ball 4x4 BGA (0.8mm ball pitch)",
    pads: makeBgaGridPads(["A", "B", "C", "D"], 4, 0.8, 0.4),
    courtyardMm: [4.5, 4.5],
    source: "builtin",
  },

  // ── Connectors ──
  {
    footprintId: "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical",
    name: "PinHeader_1x02_P2.54mm_Vertical",
    category: "Connectors",
    prefix: "J",
    defaultValue: "Conn_01x02",
    description: "1x2 vertical 2.54mm (100mil) through-hole pin header",
    pads: makePinHeaderPads(2),
    courtyardMm: [3.54, 6.08],
    source: "builtin",
  },
  {
    footprintId: "Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical",
    name: "PinHeader_1x04_P2.54mm_Vertical",
    category: "Connectors",
    prefix: "J",
    defaultValue: "Conn_01x04",
    description: "1x4 vertical 2.54mm (100mil) through-hole pin header",
    pads: makePinHeaderPads(4),
    courtyardMm: [3.54, 11.16],
    source: "builtin",
  },
  {
    footprintId: "Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12",
    name: "USB_C_Receptacle_HRO_TYPE-C-31-M-12",
    category: "Connectors",
    prefix: "J",
    defaultValue: "USB_C",
    description: "USB 2.0 Type-C SMD receptacle with 4 shield TH pads",
    pads: [
      { name: "A1B12", x: -3.2, y: -3.15, width: 0.6, height: 1.15, drill: 0, shape: "roundrect", layer: "TopCopper" },
      { name: "A4B9", x: -2.4, y: -3.15, width: 0.6, height: 1.15, drill: 0, shape: "roundrect", layer: "TopCopper" },
      { name: "B8", x: -1.75, y: -3.15, width: 0.3, height: 1.15, drill: 0, shape: "roundrect", layer: "TopCopper" },
      { name: "A5", x: -1.25, y: -3.15, width: 0.3, height: 1.15, drill: 0, shape: "roundrect", layer: "TopCopper" },
      { name: "B7", x: -0.75, y: -3.15, width: 0.3, height: 1.15, drill: 0, shape: "roundrect", layer: "TopCopper" },
      { name: "A6", x: -0.25, y: -3.15, width: 0.3, height: 1.15, drill: 0, shape: "roundrect", layer: "TopCopper" },
      { name: "A7", x: 0.25, y: -3.15, width: 0.3, height: 1.15, drill: 0, shape: "roundrect", layer: "TopCopper" },
      { name: "B6", x: 0.75, y: -3.15, width: 0.3, height: 1.15, drill: 0, shape: "roundrect", layer: "TopCopper" },
      { name: "A8", x: 1.25, y: -3.15, width: 0.3, height: 1.15, drill: 0, shape: "roundrect", layer: "TopCopper" },
      { name: "B5", x: 1.75, y: -3.15, width: 0.3, height: 1.15, drill: 0, shape: "roundrect", layer: "TopCopper" },
      { name: "B4A9", x: 2.4, y: -3.15, width: 0.6, height: 1.15, drill: 0, shape: "roundrect", layer: "TopCopper" },
      { name: "B1A12", x: 3.2, y: -3.15, width: 0.6, height: 1.15, drill: 0, shape: "roundrect", layer: "TopCopper" },
      { name: "S1", x: -4.32, y: -2.45, width: 1.0, height: 2.1, drill: 0.6, shape: "oval", layer: "Multi" },
      { name: "S2", x: 4.32, y: -2.45, width: 1.0, height: 2.1, drill: 0.6, shape: "oval", layer: "Multi" },
      { name: "S3", x: -4.32, y: 1.35, width: 1.0, height: 1.8, drill: 0.6, shape: "oval", layer: "Multi" },
      { name: "S4", x: 4.32, y: 1.35, width: 1.0, height: 1.8, drill: 0.6, shape: "oval", layer: "Multi" },
    ],
    courtyardMm: [10.64, 8.7],
    source: "builtin",
  },
];

function mapKiCadPadShape(shape: KiCadPad["shape"]): FootprintPadSpec["shape"] {
  if (shape === "circle" || shape === "oval" || shape === "roundrect") return shape;
  return "rect";
}

function mapKiCadPadLayer(pad: KiCadPad, fpLayer: string): FootprintPadSpec["layer"] {
  if (pad.drill > 0 || pad.padType === "thru_hole" || pad.padType === "np_thru_hole" || pad.layers.includes("*.Cu")) {
    return "Multi";
  }
  const hasF = pad.layers.includes("F.Cu");
  const hasB = pad.layers.includes("B.Cu");
  if (hasF && hasB) return "Multi";
  if (hasB && !hasF) return "BottomCopper";
  if (hasF) return "TopCopper";
  return fpLayer === "B.Cu" ? "BottomCopper" : "TopCopper";
}

function inferPrefixFromFootprint(refDes: string, name: string): string {
  const cleanRef = refDes.trim();
  if (cleanRef && cleanRef.toUpperCase() !== "REF**") {
    const stripped = cleanRef.replace(/[?*0-9]+$/g, "");
    if (stripped.length > 0) return stripped;
  }
  const upper = name.toUpperCase();
  if (upper.startsWith("R_") || upper.includes("RES")) return "R";
  if (upper.startsWith("C_") || upper.includes("CAP")) return "C";
  if (upper.startsWith("L_") || upper.includes("IND")) return "L";
  if (upper.startsWith("LED") || upper.startsWith("D_")) return "D";
  if (upper.startsWith("SOT") || upper.startsWith("Q_")) return "Q";
  if (upper.includes("HEADER") || upper.includes("USB") || upper.includes("CONN") || upper.startsWith("J_")) {
    return "J";
  }
  return "U";
}

function computeCourtyardFromFootprint(fp: KiCadFootprint, pads: readonly FootprintPadSpec[]): [number, number] {
  if (fp.courtyardBbox) {
    const [minX, minY, maxX, maxY] = fp.courtyardBbox;
    const w = maxX - minX;
    const h = maxY - minY;
    if (w > 0 && h > 0) {
      return [roundMm(Math.max(0.4, w)), roundMm(Math.max(0.4, h))];
    }
  }
  if (fp.bodySizeMm && fp.bodySizeMm[0] > 0 && fp.bodySizeMm[1] > 0) {
    return [roundMm(fp.bodySizeMm[0] + 0.5), roundMm(fp.bodySizeMm[1] + 0.5)];
  }
  if (pads.length > 0) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of pads) {
      minX = Math.min(minX, p.x - p.width / 2);
      maxX = Math.max(maxX, p.x + p.width / 2);
      minY = Math.min(minY, p.y - p.height / 2);
      maxY = Math.max(maxY, p.y + p.height / 2);
    }
    return [roundMm(Math.max(0.6, maxX - minX + 0.5)), roundMm(Math.max(0.6, maxY - minY + 0.5))];
  }
  return [2.0, 2.0];
}

function convertKiCadFootprintToCatalogEntry(fp: KiCadFootprint, fileName: string): FootprintCatalogEntry {
  const baseName = fileName.split(/[/\\]/).pop() ?? fileName;
  const stem = baseName.replace(/\.kicad_mod$/i, "") || "Footprint";
  const rawLibId = fp.libId.trim();
  const hasColon = rawLibId.includes(":");
  const footprintId = hasColon ? rawLibId : `Project:${rawLibId || stem}`;
  const name = hasColon ? rawLibId.split(":").slice(1).join(":") || stem : rawLibId || stem;

  const pads: FootprintPadSpec[] = fp.pads.map((pad, idx) => ({
    name: pad.number || String(idx + 1),
    x: roundMm(pad.at[0]),
    y: roundMm(pad.at[1]),
    width: roundMm(Math.max(0.05, pad.size[0])),
    height: roundMm(Math.max(0.05, pad.size[1])),
    drill: roundMm(Math.max(0, pad.drill)),
    shape: mapKiCadPadShape(pad.shape),
    layer: mapKiCadPadLayer(pad, fp.layer),
  }));

  const courtyardMm = computeCourtyardFromFootprint(fp, pads);
  const prefix = inferPrefixFromFootprint(fp.refDes, name);
  const cleanVal = fp.value.trim();
  const defaultValue = cleanVal && cleanVal.toUpperCase() !== "VAL**" ? cleanVal : name;

  return {
    footprintId,
    name,
    category: "Project",
    prefix,
    defaultValue,
    description: `Project footprint from ${baseName}`,
    pads,
    courtyardMm,
    source: "project",
  };
}

/**
 * Builds the combined footprint catalog starting with `BUILTIN_KICAD_FOOTPRINT_CATALOG`
 * and overlaying footprints parsed from any `.kicad_mod` files in `projectFiles`.
 * Project entries take precedence over built-in entries with the same `footprintId`.
 */
export function buildFootprintCatalog(projectFiles?: Record<string, string>): FootprintCatalogEntry[] {
  const byId = new Map<string, FootprintCatalogEntry>();
  for (const entry of BUILTIN_KICAD_FOOTPRINT_CATALOG) {
    byId.set(entry.footprintId, {
      ...entry,
      pads: entry.pads.map((p) => ({ ...p })),
      courtyardMm: [entry.courtyardMm[0], entry.courtyardMm[1]],
    });
  }

  if (!projectFiles) {
    return Array.from(byId.values());
  }

  const modFileNames = Object.keys(projectFiles)
    .filter((fileName) => fileName.toLowerCase().endsWith(".kicad_mod"))
    .sort((a, b) => a.localeCompare(b));

  for (const fileName of modFileNames) {
    const content = projectFiles[fileName];
    if (!content) continue;
    try {
      const parsed = parseKiCadFootprint(content);
      if (parsed.diagnostics.some((d) => d.code === "K1002")) continue;
      const entry = convertKiCadFootprintToCatalogEntry(parsed.footprint, fileName);
      byId.set(entry.footprintId, entry);
    } catch {
      // Ignore malformed project footprint files so valid entries remain accessible.
    }
  }

  return Array.from(byId.values());
}

/**
 * Filters a footprint catalog by case-insensitive substring match across `footprintId`,
 * `name`, `description`, `defaultValue`, and `category`, plus optional exact category filter.
 */
export function searchFootprintCatalog(
  catalog: readonly FootprintCatalogEntry[],
  query: string,
  category?: string,
): FootprintCatalogEntry[] {
  const cleanQuery = query.trim().toLowerCase();
  const cleanCategory = category?.trim();

  return catalog.filter((entry) => {
    if (cleanCategory && cleanCategory !== "All" && entry.category !== cleanCategory) {
      return false;
    }
    if (!cleanQuery) return true;
    return (
      entry.footprintId.toLowerCase().includes(cleanQuery) ||
      entry.name.toLowerCase().includes(cleanQuery) ||
      entry.description.toLowerCase().includes(cleanQuery) ||
      entry.defaultValue.toLowerCase().includes(cleanQuery) ||
      entry.category.toLowerCase().includes(cleanQuery)
    );
  });
}

function allocateNextRefdes(layout: PCBLayout, prefix: string): string {
  const used = new Set<string>();
  for (const comp of layout.netlist.components) {
    if (comp.name) used.add(comp.name);
  }
  for (const pad of layout.pads) {
    if (pad.component) used.add(pad.component);
  }
  if (layout.bom) {
    for (const key of Object.keys(layout.bom)) {
      if (key) used.add(key);
    }
  }

  const basePrefix = prefix.trim() || "U";
  let idx = 1;
  while (used.has(`${basePrefix}${idx}`)) {
    idx++;
  }
  return `${basePrefix}${idx}`;
}

function resolvePlacementLayer(layer?: string): string {
  const raw = layer?.trim();
  if (!raw || raw === "F.Cu") return "TopCopper";
  if (raw === "B.Cu") return "BottomCopper";
  return raw;
}

function flipPadLayerForSide(padLayer: FootprintPadSpec["layer"], isBottomPlacement: boolean): string {
  if (padLayer === "Multi") return "Multi";
  if (!isBottomPlacement) return padLayer;
  if (padLayer === "TopCopper") return "BottomCopper";
  if (padLayer === "BottomCopper") return "TopCopper";
  return padLayer;
}

/**
 * Places a `FootprintCatalogEntry` immutably onto a `PCBLayout` at `position` (mm),
 * allocating the next sequential reference designator (e.g. `R1`, `U2`), transforming
 * pads by `rotationDeg` and `layer`, appending `PadDefinition`s and a `NetlistComponent`,
 * updating `totalPins`, and recording a `BomEntry`.
 */
export function placeFootprintInLayout(
  layout: PCBLayout,
  entry: FootprintCatalogEntry,
  position: ECADPoint,
  options?: {
    refdes?: string | undefined;
    value?: string | undefined;
    layer?: string | undefined;
    rotationDeg?: number | undefined;
  },
): { layout: PCBLayout; refdes: string } {
  const refdes = options?.refdes?.trim() || allocateNextRefdes(layout, entry.prefix);
  const resolvedValue = options?.value?.trim() || entry.defaultValue;
  const resolvedLayer = resolvePlacementLayer(options?.layer);
  const isBottom = resolvedLayer === "BottomCopper";
  const rotationDeg = options?.rotationDeg ?? 0;

  const rad = (rotationDeg * Math.PI) / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);

  const newPads: PadDefinition[] = entry.pads.map((padSpec) => {
    const cx = roundMm(position.x + padSpec.x * cosA - padSpec.y * sinA);
    const cy = roundMm(position.y + padSpec.x * sinA + padSpec.y * cosA);
    const padLayer = flipPadLayerForSide(padSpec.layer, isBottom);
    const padDef: PadDefinition = {
      center: [cx, cy],
      shape: padSpec.shape,
      width: padSpec.width,
      height: padSpec.height,
      drill: padSpec.drill,
      layer: padLayer,
      layers: padLayer === "Multi" ? ["TopCopper", "BottomCopper"] : [padLayer],
      net: "",
      component: refdes,
    };
    if (rotationDeg !== 0) {
      padDef.rotation = rotationDeg;
    }
    return padDef;
  });

  const newComponent: NetlistComponent = {
    name: refdes,
    pins: entry.pads.map((p) => p.name),
    placement: {
      footprint: entry.footprintId,
      layer: resolvedLayer,
      x: roundMm(position.x),
      y: roundMm(position.y),
      angle: rotationDeg,
    },
  };

  const nextBomEntry: BomEntry = {
    refDes: refdes,
    value: resolvedValue,
    footprint: entry.footprintId,
    bodySizeMm: [entry.courtyardMm[0], entry.courtyardMm[1]],
  };

  const nextLayout: PCBLayout = {
    ...layout,
    pads: [...layout.pads, ...newPads],
    netlist: {
      ...layout.netlist,
      components: [...layout.netlist.components, newComponent],
      totalPins: layout.netlist.totalPins + newComponent.pins.length,
    },
    bom: {
      ...(layout.bom ?? {}),
      [refdes]: nextBomEntry,
    },
  };

  return { layout: nextLayout, refdes };
}

export interface KiCadFootprintBrowserProps {
  catalog?: readonly FootprintCatalogEntry[] | undefined;
  projectFiles?: Record<string, string> | undefined;
  selectedFootprintId?: string | undefined;
  colorMode: "dark" | "light";
  onSelectFootprint: (entry: FootprintCatalogEntry) => void;
  onClose?: (() => void) | undefined;
}

function formatDimensionMm(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}

const FootprintMiniPreview: React.FC<{
  entry: FootprintCatalogEntry;
  courtyardColor: string;
  topCopperColor: string;
  bottomCopperColor: string;
  multiCopperColor: string;
  drillColor: string;
}> = ({ entry, courtyardColor, topCopperColor, bottomCopperColor, multiCopperColor, drillColor }) => {
  const [cw, ch] = entry.courtyardMm;

  let padMinX = Infinity;
  let padMaxX = -Infinity;
  let padMinY = Infinity;
  let padMaxY = -Infinity;
  for (const pad of entry.pads) {
    padMinX = Math.min(padMinX, pad.x - pad.width * 0.5);
    padMaxX = Math.max(padMaxX, pad.x + pad.width * 0.5);
    padMinY = Math.min(padMinY, pad.y - pad.height * 0.5);
    padMaxY = Math.max(padMaxY, pad.y + pad.height * 0.5);
  }

  const hasPads = entry.pads.length > 0 && Number.isFinite(padMinX);
  const centerX = hasPads ? (padMinX + padMaxX) * 0.5 : 0;
  const centerY = hasPads ? (padMinY + padMaxY) * 0.5 : 0;
  const crtydMinX = centerX - cw * 0.5;
  const crtydMaxX = centerX + cw * 0.5;
  const crtydMinY = centerY - ch * 0.5;
  const crtydMaxY = centerY + ch * 0.5;

  const minX = hasPads ? Math.min(padMinX, crtydMinX) : crtydMinX;
  const maxX = hasPads ? Math.max(padMaxX, crtydMaxX) : crtydMaxX;
  const minY = hasPads ? Math.min(padMinY, crtydMinY) : crtydMinY;
  const maxY = hasPads ? Math.max(padMaxY, crtydMaxY) : crtydMaxY;

  const spanX = Math.max(1.2, maxX - minX);
  const spanY = Math.max(1.2, maxY - minY);
  const margin = Math.max(0.35, Math.max(spanX, spanY) * 0.14);
  const vbX = minX - margin;
  const vbY = minY - margin;
  const vbW = spanX + margin * 2;
  const vbH = spanY + margin * 2;
  const strokeW = Math.max(0.04, Math.max(vbW, vbH) * 0.02);

  return (
    <svg
      width={40}
      height={32}
      viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <rect
        x={crtydMinX}
        y={crtydMinY}
        width={cw}
        height={ch}
        fill="none"
        stroke={courtyardColor}
        strokeWidth={strokeW}
        strokeDasharray={`${strokeW * 2.5} ${strokeW * 1.8}`}
      />
      {entry.pads.map((pad, idx) => {
        const padFill =
          pad.layer === "Multi" || pad.drill > 0
            ? multiCopperColor
            : pad.layer === "BottomCopper"
              ? bottomCopperColor
              : topCopperColor;
        const x = pad.x - pad.width * 0.5;
        const y = pad.y - pad.height * 0.5;
        const minDim = Math.min(pad.width, pad.height);
        return (
          <g key={`${entry.footprintId}-pad-${pad.name}-${idx}`}>
            {pad.shape === "circle" ? (
              <circle cx={pad.x} cy={pad.y} r={Math.max(pad.width, pad.height) * 0.5} fill={padFill} />
            ) : (
              <rect
                x={x}
                y={y}
                width={pad.width}
                height={pad.height}
                rx={pad.shape === "oval" ? minDim * 0.5 : pad.shape === "roundrect" ? minDim * 0.25 : 0}
                ry={pad.shape === "oval" ? minDim * 0.5 : pad.shape === "roundrect" ? minDim * 0.25 : 0}
                fill={padFill}
              />
            )}
            {pad.drill > 0 && <circle cx={pad.x} cy={pad.y} r={pad.drill * 0.5} fill={drillColor} />}
          </g>
        );
      })}
    </svg>
  );
};

/**
 * Searchable KiCad footprint library drawer with category pills, pad count &
 * courtyard size metadata, and inline SVG footprint previews.
 */
export const KiCadFootprintBrowser: React.FC<KiCadFootprintBrowserProps> = ({
  catalog,
  projectFiles,
  selectedFootprintId,
  colorMode,
  onSelectFootprint,
  onClose,
}) => {
  const isDark = colorMode === "dark";
  const [query, setQuery] = useState<string>("");
  const [activeCategory, setActiveCategory] = useState<string>("All");

  const resolvedCatalog = useMemo(() => catalog ?? buildFootprintCatalog(projectFiles), [catalog, projectFiles]);

  const filteredFootprints = useMemo(
    () => searchFootprintCatalog(resolvedCatalog, query, activeCategory),
    [activeCategory, query, resolvedCatalog],
  );

  const projectCount = useMemo(
    () => resolvedCatalog.filter((entry) => entry.source === "project").length,
    [resolvedCatalog],
  );

  const palette = useMemo(
    () => ({
      bg: isDark ? "#0d1117" : "#ffffff",
      surface: isDark ? "#161b22" : "#f6f8fa",
      surfaceAlt: isDark ? "#1c2128" : "#eaeef2",
      border: isDark ? "#30363d" : "#d0d7de",
      text: isDark ? "#e6edf3" : "#1f2328",
      muted: isDark ? "#8b949e" : "#656d76",
      accent: isDark ? "#3fb950" : "#1a7f37",
      accentSoft: isDark ? "rgba(63, 185, 80, 0.16)" : "rgba(26, 127, 55, 0.10)",
      blue: isDark ? "#58a6ff" : "#0969da",
      blueSoft: isDark ? "rgba(88, 166, 255, 0.16)" : "rgba(9, 105, 218, 0.10)",
      courtyard: isDark ? "#94a3b8" : "#64748b",
      topCopper: isDark ? "#f87171" : "#dc2626",
      bottomCopper: isDark ? "#60a5fa" : "#2563eb",
      multiCopper: isDark ? "#f59e0b" : "#d97706",
      drillHole: isDark ? "#34d399" : "#16a34a",
    }),
    [isDark],
  );

  return (
    <aside
      aria-label="KiCad Footprint Library Browser"
      style={{
        width: 304,
        minWidth: 256,
        borderRight: `1px solid ${palette.border}`,
        background: palette.surface,
        color: palette.text,
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
        fontSize: 11,
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "8px 10px",
          borderBottom: `1px solid ${palette.border}`,
          background: palette.surfaceAlt,
          gap: 6,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ fontWeight: 700, fontSize: 12 }}>Footprint Library</span>
          <span
            style={{
              padding: "1px 6px",
              borderRadius: 999,
              background: palette.bg,
              border: `1px solid ${palette.border}`,
              color: palette.muted,
              fontSize: 10,
              fontWeight: 600,
            }}
          >
            {filteredFootprints.length}
          </span>
          {projectCount > 0 && (
            <span
              style={{
                padding: "1px 6px",
                borderRadius: 999,
                background: palette.blueSoft,
                color: palette.blue,
                fontSize: 10,
                fontWeight: 600,
              }}
            >
              +{projectCount} proj
            </span>
          )}
        </div>
        {onClose && (
          <button
            type="button"
            aria-label="Close footprint library"
            onClick={onClose}
            style={{
              background: "transparent",
              border: `1px solid ${palette.border}`,
              borderRadius: 4,
              color: palette.muted,
              cursor: "pointer",
              fontSize: 12,
              lineHeight: 1,
              padding: "2px 6px",
            }}
          >
            ×
          </button>
        )}
      </div>

      {/* Search Box & Category Pills */}
      <div style={{ padding: "8px 10px 6px", borderBottom: `1px solid ${palette.border}` }}>
        <input
          type="search"
          aria-label="Search footprint library"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search footprints (e.g. 0603, SOIC, USB)..."
          style={{
            width: "100%",
            boxSizing: "border-box",
            padding: "5px 8px",
            borderRadius: 5,
            border: `1px solid ${palette.border}`,
            background: palette.bg,
            color: palette.text,
            fontSize: 11,
            outline: "none",
          }}
        />

        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 4,
            marginTop: 7,
          }}
        >
          {FOOTPRINT_CATALOG_CATEGORIES.map((category) => {
            const active = activeCategory === category;
            return (
              <button
                key={category}
                type="button"
                onClick={() => setActiveCategory(category)}
                style={{
                  padding: "2px 7px",
                  borderRadius: 999,
                  border: `1px solid ${active ? palette.accent : palette.border}`,
                  background: active ? palette.accentSoft : palette.bg,
                  color: active ? palette.accent : palette.muted,
                  fontSize: 10,
                  fontWeight: active ? 600 : 500,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {category}
              </button>
            );
          })}
        </div>
      </div>

      {/* Scrollable Footprint List */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          padding: 8,
          display: "flex",
          flexDirection: "column",
          gap: 6,
        }}
      >
        {filteredFootprints.length === 0 ? (
          <div
            style={{
              padding: 12,
              borderRadius: 6,
              border: `1px solid ${palette.border}`,
              background: palette.bg,
              color: palette.muted,
              textAlign: "center",
              fontSize: 11,
            }}
          >
            No footprints match &ldquo;{query.trim() || activeCategory}&rdquo;.
          </div>
        ) : (
          filteredFootprints.map((entry) => {
            const isSelected = selectedFootprintId === entry.footprintId;
            return (
              <button
                key={entry.footprintId}
                type="button"
                onClick={() => onSelectFootprint(entry)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  width: "100%",
                  textAlign: "left",
                  padding: "7px 8px",
                  borderRadius: 6,
                  border: `1px solid ${isSelected ? palette.accent : palette.border}`,
                  background: isSelected ? palette.accentSoft : palette.bg,
                  color: palette.text,
                  cursor: "pointer",
                }}
              >
                <div
                  style={{
                    width: 44,
                    height: 36,
                    borderRadius: 4,
                    border: `1px solid ${palette.border}`,
                    background: palette.surface,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  <FootprintMiniPreview
                    entry={entry}
                    courtyardColor={palette.courtyard}
                    topCopperColor={palette.topCopper}
                    bottomCopperColor={palette.bottomCopper}
                    multiCopperColor={palette.multiCopper}
                    drillColor={palette.drillHole}
                  />
                </div>

                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 4,
                    }}
                  >
                    <span
                      style={{
                        fontWeight: 700,
                        fontSize: 11,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {entry.name}
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: 3, flexShrink: 0 }}>
                      {entry.source === "project" && (
                        <span
                          style={{
                            padding: "1px 5px",
                            borderRadius: 999,
                            background: palette.blueSoft,
                            color: palette.blue,
                            fontSize: 9,
                            fontWeight: 600,
                          }}
                        >
                          Project
                        </span>
                      )}
                      <span
                        style={{
                          padding: "1px 5px",
                          borderRadius: 999,
                          background: palette.surfaceAlt,
                          color: palette.muted,
                          fontSize: 9,
                          fontWeight: 600,
                        }}
                      >
                        {entry.pads.length} {entry.pads.length === 1 ? "pad" : "pads"}
                      </span>
                    </div>
                  </div>

                  <div
                    style={{
                      marginTop: 1,
                      color: palette.muted,
                      fontFamily: "var(--ms-font-mono, monospace)",
                      fontSize: 9.5,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={entry.footprintId}
                  >
                    {entry.footprintId}
                  </div>

                  <div
                    style={{
                      marginTop: 2,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      color: palette.muted,
                      fontSize: 10,
                    }}
                  >
                    <span
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                      title={entry.description}
                    >
                      {entry.description}
                    </span>
                    <span
                      style={{
                        flexShrink: 0,
                        fontFamily: "var(--ms-font-mono, monospace)",
                        fontSize: 9,
                      }}
                    >
                      {formatDimensionMm(entry.courtyardMm[0])}×{formatDimensionMm(entry.courtyardMm[1])}mm
                    </span>
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
};

export default KiCadFootprintBrowser;
