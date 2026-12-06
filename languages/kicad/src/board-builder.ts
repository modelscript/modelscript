// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Constructive `.kicad_pcb` Board Builder & S-Expression Patcher.
 *
 * Provides pure, deterministic constructive operations for creating KiCad 8
 * `.kicad_pcb` boards, instantiating standard SMD/THT footprints with accurate
 * pad geometry, wiring pin-to-net connectivity, moving/rotating/flipping
 * footprints, replacing `Edge.Cuts` board outlines, and pouring copper ground
 * zones via `pourBoardCopperZones`.
 */

import { deterministicUuid } from "./export.js";
import { parseKiCadBoard, parseKiCadSExpr } from "./parser/kicad-parser.js";
import type { KiCadBoard, KiCadZone, SExprList } from "./types.js";
import { pourBoardCopperZones } from "./zone-fill.js";

// ── Public Interfaces ──

export interface CreateEmptyKiCadBoardOptions {
  widthMm?: number | undefined;
  heightMm?: number | undefined;
  layers?: number | undefined;
  thicknessMm?: number | undefined;
  boardName?: string | undefined;
  originXMm?: number | undefined;
  originYMm?: number | undefined;
  polygonVertices?: [number, number][] | undefined;
}

export interface AddFootprintPartInput {
  refDes: string;
  footprint: string;
  value?: string | undefined;
  mpn?: string | undefined;
  xMm?: number | undefined;
  yMm?: number | undefined;
  rotationDeg?: number | undefined;
  layer?: "F.Cu" | "B.Cu" | undefined;
  pinCount?: number | undefined;
}

export interface AddFootprintsResult {
  kicadSexpr: string;
  added: string[];
}

export interface KiCadNetConnection {
  netName: string;
  pins: string[];
}

export interface ConnectKiCadNetsResult {
  kicadSexpr: string;
  netsUpdated: string[];
}

export interface MoveKiCadFootprintInput {
  refDes: string;
  xMm: number;
  yMm: number;
  rotationDeg?: number | undefined;
  layer?: "F.Cu" | "B.Cu" | undefined;
}

export interface MoveKiCadFootprintResult {
  kicadSexpr: string;
  moved: string[];
}

export interface KiCadBoardOutlineInput {
  widthMm?: number | undefined;
  heightMm?: number | undefined;
  originXMm?: number | undefined;
  originYMm?: number | undefined;
  vertices?: [number, number][] | undefined;
}

export interface AddKiCadGroundPourOptions {
  netName?: string | undefined;
  layer?: string | undefined;
  clearanceMm?: number | undefined;
  minThicknessMm?: number | undefined;
  pourNow?: boolean | undefined;
}

export interface AddKiCadGroundPourResult {
  kicadSexpr: string;
  filledAreaMm2: number;
  polygonCount: number;
}

// ── Formatting & S-Expression Helpers ──

function fmt(n: number): string {
  const clean = Math.abs(n) < 1e-9 ? 0 : n;
  if (Number.isInteger(clean)) return String(clean);
  return clean.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function quote(str: string): string {
  return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function childLists(list: SExprList | undefined, head?: string): SExprList[] {
  if (!list) return [];
  const out: SExprList[] = [];
  for (const item of list.items) {
    if (item.kind === "list" && (head === undefined || item.head === head)) {
      out.push(item);
    }
  }
  return out;
}

function findList(list: SExprList | undefined, head: string): SExprList | undefined {
  if (!list) return undefined;
  for (const item of list.items) {
    if (item.kind === "list" && item.head === head) return item;
  }
  return undefined;
}

function atomAt(list: SExprList | undefined, index: number): string | undefined {
  const item = list?.items[index];
  return item && item.kind === "atom" ? item.value : undefined;
}

function numAt(list: SExprList | undefined, index: number, fallback = 0): number {
  const raw = atomAt(list, index);
  if (raw === undefined) return fallback;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : fallback;
}

function extractFootprintRefDes(fpNode: SExprList): string {
  for (const prop of childLists(fpNode, "property")) {
    const key = (atomAt(prop, 0) ?? "").toLowerCase();
    if (key === "reference") {
      return atomAt(prop, 1) ?? "";
    }
  }
  for (const ft of childLists(fpNode, "fp_text")) {
    const kind = (atomAt(ft, 0) ?? "").toLowerCase();
    if (kind === "reference") {
      return atomAt(ft, 1) ?? "";
    }
  }
  return "";
}

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

function applyTextEdits(source: string, edits: TextEdit[]): string {
  if (edits.length === 0) return source;
  const sorted = [...edits].sort((a, b) => {
    if (b.start !== a.start) return b.start - a.start;
    return b.end - a.end;
  });
  let out = source;
  for (const edit of sorted) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  }
  return out;
}

function findKiCadPcbRoot(source: string): SExprList {
  const { roots } = parseKiCadSExpr(source);
  const root = roots.find((r) => r.head === "kicad_pcb");
  if (!root) {
    throw new Error("Invalid KiCad PCB S-expression: missing top-level '(kicad_pcb ...)' node.");
  }
  return root;
}

function findNetInsertionOffset(root: SExprList): number {
  const nets = childLists(root, "net");
  if (nets.length > 0) {
    return nets[nets.length - 1]!.span.endOffset;
  }
  const setup = findList(root, "setup");
  if (setup) return setup.span.endOffset;
  const layers = findList(root, "layers");
  if (layers) return layers.span.endOffset;
  const paper = findList(root, "paper");
  if (paper) return paper.span.endOffset;
  const general = findList(root, "general");
  if (general) return general.span.endOffset;
  const generator = findList(root, "generator");
  if (generator) return generator.span.endOffset;
  const version = findList(root, "version");
  if (version) return version.span.endOffset;
  return root.span.endOffset - 1;
}

function insertBeforeBoardClose(source: string, root: SExprList, blocks: string[]): string {
  if (blocks.length === 0) return source;
  const closeIdx = root.span.endOffset - 1;
  const prefix = source.slice(0, closeIdx).replace(/\s+$/, "");
  const suffix = source.slice(closeIdx);
  return `${prefix}\n${blocks.join("\n")}\n${suffix}`;
}

function polygonSignedAreaAbs(pts: readonly [number, number][]): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(area) * 0.5;
}

function emitEdgeCutsLines(outline: KiCadBoardOutlineInput): string[] {
  if (outline.vertices && outline.vertices.length >= 3) {
    const pts = outline.vertices.map(([x, y]) => `(xy ${fmt(x)} ${fmt(y)})`).join(" ");
    const uuid = deterministicUuid(`edge-poly:${pts}`);
    return [
      `  (gr_poly (pts ${pts}) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts") (uuid ${quote(uuid)}))`,
    ];
  }
  const ox = outline.originXMm ?? 0;
  const oy = outline.originYMm ?? 0;
  const w = Math.max(1, outline.widthMm ?? 100);
  const h = Math.max(1, outline.heightMm ?? 80);
  const corners: [number, number][] = [
    [ox, oy],
    [ox + w, oy],
    [ox + w, oy + h],
    [ox, oy + h],
  ];
  const lines: string[] = [];
  for (let i = 0; i < 4; i++) {
    const a = corners[i]!;
    const b = corners[(i + 1) % 4]!;
    const uuid = deterministicUuid(`edge-line:${i}:${a[0]},${a[1]}->${b[0]},${b[1]}`);
    lines.push(
      `  (gr_line (start ${fmt(a[0])} ${fmt(a[1])}) (end ${fmt(b[0])} ${fmt(b[1])}) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts") (uuid ${quote(uuid)}))`,
    );
  }
  return lines;
}

// ── Footprint Geometry Catalog ──

interface PadTemplate {
  number: string;
  padType: "smd" | "thru_hole" | "np_thru_hole";
  shape: "circle" | "rect" | "oval" | "roundrect";
  at: [number, number];
  size: [number, number];
  drill?: number;
  rotation?: number;
}

interface FootprintTemplate {
  bodySize: [number, number];
  courtyardMargin: number;
  pads: PadTemplate[];
}

function buildTwoPinSmd(halfSpan: number, padW: number, padH: number, bodyW: number, bodyH: number): FootprintTemplate {
  return {
    bodySize: [bodyW, bodyH],
    courtyardMargin: 0.25,
    pads: [
      { number: "1", padType: "smd", shape: "roundrect", at: [-halfSpan, 0], size: [padW, padH] },
      { number: "2", padType: "smd", shape: "roundrect", at: [halfSpan, 0], size: [padW, padH] },
    ],
  };
}

function buildDualRowSmd(
  pinCount: number,
  pitch: number,
  rowOffset: number,
  padW: number,
  padH: number,
): FootprintTemplate {
  const half = Math.ceil(pinCount / 2);
  const pads: PadTemplate[] = [];
  const yStart = -((half - 1) * pitch) / 2;
  for (let i = 0; i < half; i++) {
    pads.push({
      number: String(i + 1),
      padType: "smd",
      shape: "roundrect",
      at: [-rowOffset, yStart + i * pitch],
      size: [padW, padH],
    });
  }
  const rightCount = pinCount - half;
  for (let i = 0; i < rightCount; i++) {
    pads.push({
      number: String(half + i + 1),
      padType: "smd",
      shape: "roundrect",
      at: [rowOffset, yStart + (half - 1 - i) * pitch],
      size: [padW, padH],
    });
  }
  const bodyH = Math.max(2.0, half * pitch + 0.6);
  const bodyW = Math.max(2.4, rowOffset * 2 - padW);
  return { bodySize: [bodyW, bodyH], courtyardMargin: 0.25, pads };
}

function buildDualRowDip(pinCount: number, pitch = 2.54, rowOffset = 3.81): FootprintTemplate {
  const half = Math.ceil(pinCount / 2);
  const pads: PadTemplate[] = [];
  const yStart = -((half - 1) * pitch) / 2;
  for (let i = 0; i < half; i++) {
    pads.push({
      number: String(i + 1),
      padType: "thru_hole",
      shape: i === 0 ? "rect" : "oval",
      at: [-rowOffset, yStart + i * pitch],
      size: [1.6, 1.6],
      drill: 0.8,
    });
  }
  const rightCount = pinCount - half;
  for (let i = 0; i < rightCount; i++) {
    pads.push({
      number: String(half + i + 1),
      padType: "thru_hole",
      shape: "oval",
      at: [rowOffset, yStart + (half - 1 - i) * pitch],
      size: [1.6, 1.6],
      drill: 0.8,
    });
  }
  return {
    bodySize: [rowOffset * 2 - 1.2, Math.max(4, half * pitch)],
    courtyardMargin: 0.5,
    pads,
  };
}

function buildPinHeader1xN(pinCount: number): FootprintTemplate {
  const n = Math.max(1, pinCount);
  const pitch = 2.54;
  const yStart = -((n - 1) * pitch) / 2;
  const pads: PadTemplate[] = [];
  for (let i = 0; i < n; i++) {
    pads.push({
      number: String(i + 1),
      padType: "thru_hole",
      shape: i === 0 ? "rect" : "oval",
      at: [0, yStart + i * pitch],
      size: [1.7, 1.7],
      drill: 1.0,
    });
  }
  return {
    bodySize: [2.54, n * pitch],
    courtyardMargin: 0.25,
    pads,
  };
}

function buildQfn32(includeThermalPad = true): FootprintTemplate {
  const pads: PadTemplate[] = [];
  const pitch = 0.5;
  const perSide = 8;
  const spanOffset = -((perSide - 1) * pitch) / 2; // -1.75
  const edge = 2.45;
  for (let i = 0; i < perSide; i++) {
    pads.push({
      number: String(i + 1),
      padType: "smd",
      shape: "roundrect",
      at: [-edge, spanOffset + i * pitch],
      size: [0.8, 0.28],
    });
  }
  for (let i = 0; i < perSide; i++) {
    pads.push({
      number: String(perSide + i + 1),
      padType: "smd",
      shape: "roundrect",
      at: [spanOffset + i * pitch, edge],
      size: [0.28, 0.8],
    });
  }
  for (let i = 0; i < perSide; i++) {
    pads.push({
      number: String(perSide * 2 + i + 1),
      padType: "smd",
      shape: "roundrect",
      at: [edge, -spanOffset - i * pitch],
      size: [0.8, 0.28],
    });
  }
  for (let i = 0; i < perSide; i++) {
    pads.push({
      number: String(perSide * 3 + i + 1),
      padType: "smd",
      shape: "roundrect",
      at: [-spanOffset - i * pitch, -edge],
      size: [0.28, 0.8],
    });
  }
  if (includeThermalPad) {
    pads.push({
      number: "33",
      padType: "smd",
      shape: "rect",
      at: [0, 0],
      size: [3.4, 3.4],
    });
  }
  return { bodySize: [5.0, 5.0], courtyardMargin: 0.25, pads };
}

function buildUsbC(signalPins = 16): FootprintTemplate {
  const n = Math.max(4, Math.min(24, signalPins));
  const pitch = 0.5;
  const xStart = -((n - 1) * pitch) / 2;
  const pads: PadTemplate[] = [];
  for (let i = 0; i < n; i++) {
    pads.push({
      number: String(i + 1),
      padType: "smd",
      shape: "roundrect",
      at: [xStart + i * pitch, -3.15],
      size: [0.3, 1.15],
    });
  }
  // 4 through-hole shield tabs
  const shieldCoords: [number, number][] = [
    [-4.32, -0.8],
    [4.32, -0.8],
    [-4.32, 2.8],
    [4.32, 2.8],
  ];
  for (let i = 0; i < shieldCoords.length; i++) {
    const [sx, sy] = shieldCoords[i]!;
    pads.push({
      number: `S${i + 1}`,
      padType: "thru_hole",
      shape: "oval",
      at: [sx, sy],
      size: [1.4, 2.1],
      drill: 0.8,
    });
  }
  return { bodySize: [8.94, 7.35], courtyardMargin: 0.35, pads };
}

function buildSot23(pinCount: number): FootprintTemplate {
  if (pinCount === 5) {
    return {
      bodySize: [1.6, 2.9],
      courtyardMargin: 0.25,
      pads: [
        { number: "1", padType: "smd", shape: "roundrect", at: [-1.1, -0.95], size: [1.0, 0.6] },
        { number: "2", padType: "smd", shape: "roundrect", at: [-1.1, 0], size: [1.0, 0.6] },
        { number: "3", padType: "smd", shape: "roundrect", at: [-1.1, 0.95], size: [1.0, 0.6] },
        { number: "4", padType: "smd", shape: "roundrect", at: [1.1, 0.95], size: [1.0, 0.6] },
        { number: "5", padType: "smd", shape: "roundrect", at: [1.1, -0.95], size: [1.0, 0.6] },
      ],
    };
  }
  if (pinCount === 6) {
    return buildDualRowSmd(6, 0.95, 1.1, 1.0, 0.6);
  }
  return {
    bodySize: [1.3, 2.9],
    courtyardMargin: 0.25,
    pads: [
      { number: "1", padType: "smd", shape: "roundrect", at: [-1.0, -0.95], size: [1.1, 0.6] },
      { number: "2", padType: "smd", shape: "roundrect", at: [-1.0, 0.95], size: [1.1, 0.6] },
      { number: "3", padType: "smd", shape: "roundrect", at: [1.0, 0], size: [1.1, 0.6] },
    ],
  };
}

function resolveFootprintTemplate(footprintName: string, requestedPinCount?: number): FootprintTemplate {
  const norm = footprintName.trim();
  const lower = norm.toLowerCase();

  if (/mounting[-_]?hole/i.test(norm) || (/m3/i.test(norm) && /hole/i.test(norm))) {
    return {
      bodySize: [6.0, 6.0],
      courtyardMargin: 0.25,
      pads: [
        {
          number: "1",
          padType: "np_thru_hole",
          shape: "circle",
          at: [0, 0],
          size: [6.0, 6.0],
          drill: 3.2,
        },
      ],
    };
  }

  if (/sw[-_]?push/i.test(norm) || /tactile/i.test(norm)) {
    return {
      bodySize: [6.0, 6.0],
      courtyardMargin: 0.25,
      pads: [
        { number: "1", padType: "thru_hole", shape: "circle", at: [-3.25, -2.25], size: [1.8, 1.8], drill: 1.0 },
        { number: "2", padType: "thru_hole", shape: "circle", at: [3.25, -2.25], size: [1.8, 1.8], drill: 1.0 },
        { number: "3", padType: "thru_hole", shape: "circle", at: [-3.25, 2.25], size: [1.8, 1.8], drill: 1.0 },
        { number: "4", padType: "thru_hole", shape: "circle", at: [3.25, 2.25], size: [1.8, 1.8], drill: 1.0 },
      ],
    };
  }

  const headerMatch = /(?:pinheader|header|conn)[_-]?1x(\d+)/i.exec(norm) ?? /^1x(\d+)$/i.exec(norm);
  if (headerMatch) {
    const n = requestedPinCount ?? Number.parseInt(headerMatch[1]!, 10);
    return buildPinHeader1xN(n);
  }

  if (/usb[-_]?c/i.test(norm)) {
    return buildUsbC(requestedPinCount ?? 16);
  }

  if (/qfn[-_]?32/i.test(norm)) {
    return buildQfn32(requestedPinCount !== 32);
  }

  if (/soic[-_]?16/i.test(norm)) {
    return buildDualRowSmd(requestedPinCount ?? 16, 1.27, 2.7, 1.55, 0.6);
  }

  if (/soic[-_]?8/i.test(norm)) {
    return buildDualRowSmd(requestedPinCount ?? 8, 1.27, 2.7, 1.55, 0.6);
  }

  if (/sot[-_]?223/i.test(norm)) {
    return {
      bodySize: [3.5, 6.5],
      courtyardMargin: 0.25,
      pads: [
        { number: "1", padType: "smd", shape: "roundrect", at: [-3.15, -2.3], size: [1.5, 0.95] },
        { number: "2", padType: "smd", shape: "roundrect", at: [-3.15, 0], size: [1.5, 0.95] },
        { number: "3", padType: "smd", shape: "roundrect", at: [-3.15, 2.3], size: [1.5, 0.95] },
        { number: "4", padType: "smd", shape: "roundrect", at: [3.15, 0], size: [1.5, 3.3] },
      ],
    };
  }

  const sot23Match = /sot[-_]?23(?:[-_](\d+))?/i.exec(norm);
  if (sot23Match) {
    const pins = requestedPinCount ?? (sot23Match[1] ? Number.parseInt(sot23Match[1], 10) : 3);
    return buildSot23(pins);
  }

  if (/led[-_]?0603/i.test(norm)) {
    return buildTwoPinSmd(0.775, 0.8, 0.9, 1.6, 0.8);
  }
  if (/(?:^|[:_\-\s])0402(?:$|[:_\-\sMm])/i.test(norm)) {
    return buildTwoPinSmd(0.48, 0.56, 0.62, 1.0, 0.5);
  }
  if (/(?:^|[:_\-\s])0603(?:$|[:_\-\sMm])/i.test(norm)) {
    return buildTwoPinSmd(0.775, 0.8, 0.95, 1.6, 0.8);
  }
  if (/(?:^|[:_\-\s])0805(?:$|[:_\-\sMm])/i.test(norm)) {
    return buildTwoPinSmd(0.95, 0.9, 1.3, 2.0, 1.25);
  }
  if (/(?:^|[:_\-\s])1206(?:$|[:_\-\sMm])/i.test(norm)) {
    return buildTwoPinSmd(1.475, 1.05, 1.75, 3.2, 1.6);
  }

  // Generic N-pin DIP / SOIC fallback
  const countMatch = /(?:dip|soic|tssop|qfp|lqfp|qfn|ssop|msop|ic|conn|header)[_-]?(\d+)/i.exec(norm);
  const inferredPins =
    requestedPinCount ??
    (countMatch ? Number.parseInt(countMatch[1]!, 10) : lower.includes("dip") || lower.includes("soic") ? 8 : 2);

  if (lower.includes("dip") || lower.includes("tht")) {
    return buildDualRowDip(Math.max(2, inferredPins));
  }
  if (inferredPins <= 1) {
    return {
      bodySize: [2.0, 2.0],
      courtyardMargin: 0.25,
      pads: [{ number: "1", padType: "smd", shape: "roundrect", at: [0, 0], size: [1.2, 1.2] }],
    };
  }
  if (inferredPins === 2) {
    return buildTwoPinSmd(0.95, 0.9, 1.3, 2.0, 1.25);
  }
  return buildDualRowSmd(inferredPins, 1.27, 2.7, 1.55, 0.6);
}

// ── 1. createEmptyKiCadBoard ──

/**
 * Creates a valid KiCad 8 `.kicad_pcb` S-expression with 2 or 4 copper layers,
 * an FR4 dielectric stackup, `(net 0 "")`, and an `Edge.Cuts` board outline.
 */
export function createEmptyKiCadBoard(options: CreateEmptyKiCadBoardOptions = {}): string {
  const widthMm = options.widthMm ?? 100;
  const heightMm = options.heightMm ?? 80;
  const layerCount = options.layers === 4 ? 4 : 2;
  const thicknessMm = Math.max(0.4, options.thicknessMm ?? 1.6);
  const originXMm = options.originXMm ?? 0;
  const originYMm = options.originYMm ?? 0;

  const lines: string[] = [];
  lines.push(`(kicad_pcb`);
  lines.push(`  (version 20240108)`);
  lines.push(`  (generator "modelscript")`);
  lines.push(`  (general (thickness ${fmt(thicknessMm)}))`);
  lines.push(`  (paper "A4")`);
  if (options.boardName) {
    lines.push(`  (title_block (title ${quote(options.boardName)}))`);
  }

  lines.push(`  (layers`);
  lines.push(`    (0 "F.Cu" signal)`);
  if (layerCount === 4) {
    lines.push(`    (1 "In1.Cu" signal)`);
    lines.push(`    (2 "In2.Cu" signal)`);
  }
  lines.push(`    (31 "B.Cu" signal)`);
  lines.push(`    (36 "B.SilkS" user "B.Silkscreen")`);
  lines.push(`    (37 "F.SilkS" user "F.Silkscreen")`);
  lines.push(`    (38 "B.Mask" user)`);
  lines.push(`    (39 "F.Mask" user)`);
  lines.push(`    (44 "Edge.Cuts" user)`);
  lines.push(`  )`);

  const cuThick = 0.035;
  lines.push(`  (setup`);
  lines.push(`    (stackup`);
  if (layerCount === 4) {
    const rem = Math.max(0.3, thicknessMm - cuThick * 4);
    const prepreg = rem * 0.15;
    const core = rem * 0.7;
    lines.push(`      (layer "F.Cu" (type "copper") (thickness ${fmt(cuThick)}))`);
    lines.push(
      `      (layer "dielectric 1" (type "prepreg") (thickness ${fmt(prepreg)}) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))`,
    );
    lines.push(`      (layer "In1.Cu" (type "copper") (thickness ${fmt(cuThick)}))`);
    lines.push(
      `      (layer "dielectric 2" (type "core") (thickness ${fmt(core)}) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))`,
    );
    lines.push(`      (layer "In2.Cu" (type "copper") (thickness ${fmt(cuThick)}))`);
    lines.push(
      `      (layer "dielectric 3" (type "prepreg") (thickness ${fmt(prepreg)}) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))`,
    );
    lines.push(`      (layer "B.Cu" (type "copper") (thickness ${fmt(cuThick)}))`);
  } else {
    const core = Math.max(0.1, thicknessMm - cuThick * 2);
    lines.push(`      (layer "F.Cu" (type "copper") (thickness ${fmt(cuThick)}))`);
    lines.push(
      `      (layer "dielectric 1" (type "core") (thickness ${fmt(core)}) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))`,
    );
    lines.push(`      (layer "B.Cu" (type "copper") (thickness ${fmt(cuThick)}))`);
  }
  lines.push(`    )`);
  lines.push(`  )`);
  lines.push(`  (net 0 "")`);

  for (const edgeLine of emitEdgeCutsLines({
    widthMm,
    heightMm,
    originXMm,
    originYMm,
    vertices: options.polygonVertices,
  })) {
    lines.push(edgeLine);
  }

  lines.push(`)`);
  return lines.join("\n");
}

// ── 2. addFootprintsToKiCadBoard ──

function computeBoardBounds(board: KiCadBoard): { minX: number; minY: number; maxX: number; maxY: number } {
  if (board.outline.length >= 3) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of board.outline) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    return { minX, minY, maxX, maxY };
  }
  return { minX: 0, minY: 0, maxX: 100, maxY: 80 };
}

/**
 * Instantiates standard KiCad 8 `(footprint ...)` S-expressions onto an existing
 * `.kicad_pcb` board with accurate pads, `fp_text`, `MPN` property, and UUIDs.
 */
export function addFootprintsToKiCadBoard(
  kicadSexpr: string,
  parts: readonly AddFootprintPartInput[],
): AddFootprintsResult {
  if (parts.length === 0) {
    return { kicadSexpr, added: [] };
  }
  const root = findKiCadPcbRoot(kicadSexpr);
  const parsed = parseKiCadBoard(kicadSexpr);
  const bounds = computeBoardBounds(parsed);
  const existingRefs = new Set(parsed.footprints.map((fp) => fp.refDes).filter(Boolean));
  const occupied = parsed.footprints.map((fp) => fp.at);

  const margin = 8;
  const usableW = Math.max(10, bounds.maxX - bounds.minX - margin * 2);
  const stepX = 12;
  const stepY = 12;
  const cols = Math.max(1, Math.floor(usableW / stepX));
  let slotIdx = occupied.length;

  const nextAutoPosition = (): [number, number] => {
    for (let attempt = 0; attempt < 1000; attempt++) {
      const col = slotIdx % cols;
      const row = Math.floor(slotIdx / cols);
      slotIdx++;
      const cx = bounds.minX + margin + col * stepX;
      const cy = bounds.minY + margin + row * stepY;
      const collides = occupied.some(([ox, oy]) => Math.hypot(ox - cx, oy - cy) < 6);
      if (!collides) {
        occupied.push([cx, cy]);
        return [cx, cy];
      }
    }
    const fallback: [number, number] = [bounds.minX + margin, bounds.minY + margin];
    occupied.push(fallback);
    return fallback;
  };

  const added: string[] = [];
  const fpBlocks: string[] = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (!part.refDes || existingRefs.has(part.refDes)) continue;
    existingRefs.add(part.refDes);

    const template = resolveFootprintTemplate(part.footprint, part.pinCount);
    const [autoX, autoY] = part.xMm !== undefined && part.yMm !== undefined ? [part.xMm, part.yMm] : nextAutoPosition();
    const x = part.xMm ?? autoX;
    const y = part.yMm ?? autoY;
    occupied.push([x, y]);
    const rot = part.rotationDeg ?? 0;
    const layer = part.layer === "B.Cu" ? "B.Cu" : "F.Cu";
    const silkLayer = layer === "B.Cu" ? "B.SilkS" : "F.SilkS";
    const fabLayer = layer === "B.Cu" ? "B.Fab" : "F.Fab";
    const crtydLayer = layer === "B.Cu" ? "B.CrtYd" : "F.CrtYd";
    const smdLayers = layer === "B.Cu" ? `"B.Cu" "B.Paste" "B.Mask"` : `"F.Cu" "F.Paste" "F.Mask"`;

    const libId = part.footprint.trim() || "ModelScript:Generic";
    const value = part.value ?? libId;
    const fpUuid = deterministicUuid(`fp:${part.refDes}:${libId}:${i}`);

    const bw2 = template.bodySize[0] * 0.5;
    const bh2 = template.bodySize[1] * 0.5;
    const cw2 = bw2 + template.courtyardMargin;
    const ch2 = bh2 + template.courtyardMargin;

    const lines: string[] = [];
    lines.push(`  (footprint ${quote(libId)}`);
    lines.push(`    (layer ${quote(layer)})`);
    lines.push(`    (uuid ${quote(fpUuid)})`);
    lines.push(`    (at ${fmt(x)} ${fmt(y)}${rot !== 0 ? ` ${fmt(rot)}` : ""})`);
    lines.push(
      `    (fp_text reference ${quote(part.refDes)} (at 0 ${fmt(-(bh2 + 1.1))}) (layer ${quote(silkLayer)}) (effects (font (size 1 1) (thickness 0.15))))`,
    );
    lines.push(
      `    (fp_text value ${quote(value)} (at 0 ${fmt(bh2 + 1.1)}) (layer ${quote(silkLayer)}) (effects (font (size 1 1) (thickness 0.15))))`,
    );
    if (part.mpn) {
      lines.push(
        `    (property "MPN" ${quote(part.mpn)} (at 0 0) (layer ${quote(fabLayer)}) (effects (font (size 1 1) (thickness 0.15)) (hide yes)))`,
      );
    }
    lines.push(
      `    (fp_rect (start ${fmt(-bw2)} ${fmt(-bh2)}) (end ${fmt(bw2)} ${fmt(bh2)}) (stroke (width 0.1) (type solid)) (fill none) (layer ${quote(fabLayer)}))`,
    );
    lines.push(
      `    (fp_rect (start ${fmt(-cw2)} ${fmt(-ch2)}) (end ${fmt(cw2)} ${fmt(ch2)}) (stroke (width 0.05) (type solid)) (fill none) (layer ${quote(crtydLayer)}))`,
    );

    for (let pIdx = 0; pIdx < template.pads.length; pIdx++) {
      const p = template.pads[pIdx]!;
      const pLayers = p.padType === "smd" ? smdLayers : `"*.Cu" "*.Mask"`;
      const drillPart = p.drill !== undefined && p.drill > 0 ? ` (drill ${fmt(p.drill)})` : "";
      const rratioPart = p.shape === "roundrect" ? " (roundrect_rratio 0.25)" : "";
      const rotPart = p.rotation !== undefined && p.rotation !== 0 ? ` ${fmt(p.rotation)}` : "";
      const padUuid = deterministicUuid(`pad:${part.refDes}:${p.number}:${pIdx}`);
      lines.push(
        `    (pad ${quote(p.number)} ${p.padType} ${p.shape} (at ${fmt(p.at[0])} ${fmt(p.at[1])}${rotPart}) (size ${fmt(p.size[0])} ${fmt(p.size[1])})${drillPart} (layers ${pLayers})${rratioPart} (net 0 "") (uuid ${quote(padUuid)}))`,
      );
    }
    lines.push(`  )`);
    fpBlocks.push(lines.join("\n"));
    added.push(part.refDes);
  }

  return {
    kicadSexpr: insertBeforeBoardClose(kicadSexpr, root, fpBlocks),
    added,
  };
}

// ── 3. connectKiCadNets ──

/**
 * Declares missing top-level `(net <id> "<netName>")` entries and assigns matching
 * `(pad "<pin>" ... (net <id> "<netName>"))` entries inside footprints using `"REF.PIN"` strings.
 */
export function connectKiCadNets(
  kicadSexpr: string,
  connections: readonly KiCadNetConnection[],
): ConnectKiCadNetsResult {
  if (connections.length === 0) {
    return { kicadSexpr, netsUpdated: [] };
  }

  const root = findKiCadPcbRoot(kicadSexpr);
  const netIdByName = new Map<string, number>();
  let maxNetId = 0;

  for (const netNode of childLists(root, "net")) {
    const id = Math.round(numAt(netNode, 0, -1));
    const name = atomAt(netNode, 1) ?? "";
    if (id >= 0) {
      if (id > maxNetId) maxNetId = id;
      if (!netIdByName.has(name)) netIdByName.set(name, id);
    }
  }
  netIdByName.set("", 0);

  const newNetDeclarations: string[] = [];
  const ensureNetId = (netName: string): number => {
    if (!netName) return 0;
    const existing = netIdByName.get(netName);
    if (existing !== undefined) return existing;
    const id = ++maxNetId;
    netIdByName.set(netName, id);
    newNetDeclarations.push(`  (net ${id} ${quote(netName)})`);
    return id;
  };

  // Map refDes -> Map<padNum, { netId, netName }>
  const assignmentsByRef = new Map<string, Map<string, { netId: number; netName: string }>>();
  const requestedNets = new Set<string>();

  for (const conn of connections) {
    const netName = conn.netName.trim();
    const netId = ensureNetId(netName);
    requestedNets.add(netName);
    for (const pinSpec of conn.pins) {
      const dotIdx = pinSpec.indexOf(".");
      if (dotIdx <= 0 || dotIdx >= pinSpec.length - 1) continue;
      const refDes = pinSpec.slice(0, dotIdx).trim();
      const padNum = pinSpec.slice(dotIdx + 1).trim();
      if (!refDes || !padNum) continue;
      let padMap = assignmentsByRef.get(refDes);
      if (!padMap) {
        padMap = new Map();
        assignmentsByRef.set(refDes, padMap);
      }
      padMap.set(padNum, { netId, netName });
    }
  }

  const edits: TextEdit[] = [];
  const updatedNetSet = new Set<string>();

  for (const fpNode of childLists(root, "footprint")) {
    const refDes = extractFootprintRefDes(fpNode);
    const padMap = assignmentsByRef.get(refDes);
    if (!padMap) continue;

    for (const padNode of childLists(fpNode, "pad")) {
      const padNum = atomAt(padNode, 0) ?? "";
      const target = padMap.get(padNum);
      if (!target) continue;

      const netText = `(net ${target.netId} ${quote(target.netName)})`;
      const existingNet = findList(padNode, "net");
      if (existingNet) {
        edits.push({
          start: existingNet.span.startOffset,
          end: existingNet.span.endOffset,
          replacement: netText,
        });
      } else {
        const insertPos = padNode.span.endOffset - 1;
        edits.push({
          start: insertPos,
          end: insertPos,
          replacement: ` ${netText}`,
        });
      }
      updatedNetSet.add(target.netName);
    }
  }

  if (newNetDeclarations.length > 0) {
    const insertOff = findNetInsertionOffset(root);
    edits.push({
      start: insertOff,
      end: insertOff,
      replacement: `\n${newNetDeclarations.join("\n")}`,
    });
  }

  for (const netName of requestedNets) {
    if (netName && !netIdByName.has(netName)) continue;
    if (updatedNetSet.has(netName)) continue;
    // Include newly declared nets even if pins weren't matched
    if (newNetDeclarations.some((d) => d.includes(quote(netName)))) {
      updatedNetSet.add(netName);
    }
  }

  return {
    kicadSexpr: applyTextEdits(kicadSexpr, edits),
    netsUpdated: [...updatedNetSet],
  };
}

// ── 4. moveKiCadFootprint ──

function flipLayerName(raw: string, targetSide: "F" | "B"): string {
  const fromSide = targetSide === "F" ? "B" : "F";
  if (raw === `${fromSide}.Cu`) return `${targetSide}.Cu`;
  if (raw === `${fromSide}.Paste`) return `${targetSide}.Paste`;
  if (raw === `${fromSide}.Mask`) return `${targetSide}.Mask`;
  if (raw === `${fromSide}.SilkS`) return `${targetSide}.SilkS`;
  if (raw === `${fromSide}.Silkscreen`) return `${targetSide}.Silkscreen`;
  if (raw === `${fromSide}.Fab`) return `${targetSide}.Fab`;
  if (raw === `${fromSide}.CrtYd`) return `${targetSide}.CrtYd`;
  return raw;
}

/**
 * Updates footprint `(at x y [rot])` and optional top/bottom layer placement.
 * Because pad `(at ...)` nodes are footprint-local, `parseKiCadBoard` recomputes
 * all global pad `boardPos` coordinates accurately on re-parse.
 */
export function moveKiCadFootprint(
  kicadSexpr: string,
  moves: readonly MoveKiCadFootprintInput[],
): MoveKiCadFootprintResult {
  if (moves.length === 0) {
    return { kicadSexpr, moved: [] };
  }

  const root = findKiCadPcbRoot(kicadSexpr);
  const moveByRef = new Map<string, MoveKiCadFootprintInput>();
  for (const m of moves) {
    if (m.refDes) moveByRef.set(m.refDes, m);
  }

  const edits: TextEdit[] = [];
  const moved: string[] = [];

  for (const fpNode of childLists(root, "footprint")) {
    const refDes = extractFootprintRefDes(fpNode);
    const move = moveByRef.get(refDes);
    if (!move) continue;

    const atNode = findList(fpNode, "at");
    const existingRot = atNode && atNode.items[2] !== undefined ? numAt(atNode, 2, 0) : undefined;
    const targetRot = move.rotationDeg !== undefined ? move.rotationDeg : existingRot;
    const includeRot = targetRot !== undefined && (Math.abs(targetRot) > 1e-6 || move.rotationDeg !== undefined);
    const atText = `(at ${fmt(move.xMm)} ${fmt(move.yMm)}${includeRot ? ` ${fmt(targetRot!)}` : ""})`;

    if (atNode) {
      edits.push({
        start: atNode.span.startOffset,
        end: atNode.span.endOffset,
        replacement: atText,
      });
    } else {
      const anchor = fpNode.items[0]?.span.endOffset ?? fpNode.span.startOffset + "(footprint".length;
      edits.push({
        start: anchor,
        end: anchor,
        replacement: ` ${atText}`,
      });
    }

    if (move.layer) {
      const targetSide: "F" | "B" = move.layer === "B.Cu" ? "B" : "F";
      const fpLayerNode = findList(fpNode, "layer");
      if (fpLayerNode) {
        const curLayer = atomAt(fpLayerNode, 0);
        if (curLayer && curLayer !== move.layer) {
          edits.push({
            start: fpLayerNode.span.startOffset,
            end: fpLayerNode.span.endOffset,
            replacement: `(layer ${quote(move.layer)})`,
          });

          // Flip footprint-local layers on graphics, text, properties, and SMD pads
          for (const childHead of ["fp_text", "fp_rect", "fp_line", "fp_circle", "fp_arc", "fp_poly", "property"]) {
            for (const child of childLists(fpNode, childHead)) {
              const lNode = findList(child, "layer");
              const lVal = atomAt(lNode, 0);
              if (lNode && lVal) {
                const flipped = flipLayerName(lVal, targetSide);
                if (flipped !== lVal) {
                  edits.push({
                    start: lNode.span.startOffset,
                    end: lNode.span.endOffset,
                    replacement: `(layer ${quote(flipped)})`,
                  });
                }
              }
            }
          }

          for (const padNode of childLists(fpNode, "pad")) {
            const padLayersNode = findList(padNode, "layers");
            if (!padLayersNode) continue;
            const flippedLayers: string[] = [];
            let changed = false;
            for (const item of padLayersNode.items) {
              if (item.kind !== "atom") continue;
              const flipped = flipLayerName(item.value, targetSide);
              if (flipped !== item.value) changed = true;
              flippedLayers.push(quote(flipped));
            }
            if (changed) {
              edits.push({
                start: padLayersNode.span.startOffset,
                end: padLayersNode.span.endOffset,
                replacement: `(layers ${flippedLayers.join(" ")})`,
              });
            }
          }
        }
      }
    }

    moved.push(refDes);
  }

  return {
    kicadSexpr: applyTextEdits(kicadSexpr, edits),
    moved,
  };
}

// ── 5. setKiCadBoardOutline ──

const EDGE_CUT_HEADS = new Set(["gr_line", "gr_rect", "gr_poly", "gr_circle", "gr_arc", "gr_bezier"]);

/**
 * Replaces all top-level `Edge.Cuts` outline graphics in a `.kicad_pcb` S-expression
 * with either a rectangular `gr_line` perimeter or a `gr_poly` from explicit vertices.
 */
export function setKiCadBoardOutline(kicadSexpr: string, outline: KiCadBoardOutlineInput): string {
  const root = findKiCadPcbRoot(kicadSexpr);
  const edits: TextEdit[] = [];

  for (const item of root.items) {
    if (item.kind !== "list" || !EDGE_CUT_HEADS.has(item.head)) continue;
    const layerName = atomAt(findList(item, "layer"), 0);
    if (layerName !== "Edge.Cuts") continue;

    // Also trim leading spaces on the same line and trailing newline if present
    let start = item.span.startOffset;
    while (start > 0 && (kicadSexpr[start - 1] === " " || kicadSexpr[start - 1] === "\t")) {
      start--;
    }
    let end = item.span.endOffset;
    if (kicadSexpr[end] === "\r") end++;
    if (kicadSexpr[end] === "\n") end++;
    edits.push({ start, end, replacement: "" });
  }

  const withoutOldOutline = applyTextEdits(kicadSexpr, edits);
  const updatedRoot = findKiCadPcbRoot(withoutOldOutline);
  const newLines = emitEdgeCutsLines(outline);
  return insertBeforeBoardClose(withoutOldOutline, updatedRoot, newLines);
}

// ── 6. addKiCadGroundPour ──

function fallbackOutlineFromBoard(board: KiCadBoard): [number, number][] {
  if (board.outline.length >= 3) return board.outline;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const include = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  for (const fp of board.footprints) {
    include(fp.at[0], fp.at[1]);
    for (const p of fp.pads) include(p.boardPos[0], p.boardPos[1]);
  }
  for (const s of board.segments) {
    include(s.start[0], s.start[1]);
    include(s.end[0], s.end[1]);
  }
  if (!Number.isFinite(minX)) {
    return [
      [0, 0],
      [100, 0],
      [100, 80],
      [0, 80],
    ];
  }
  const pad = 5;
  return [
    [minX - pad, minY - pad],
    [maxX + pad, minY - pad],
    [maxX + pad, maxY + pad],
    [minX - pad, maxY + pad],
  ];
}

/**
 * Adds a copper zone covering the board outline on the target layer and pours it
 * using `pourBoardCopperZones` (unless `pourNow === false`), writing `(zone ...)`
 * and `(filled_polygon ...)` entries into the `.kicad_pcb` S-expression.
 */
export function addKiCadGroundPour(
  kicadSexpr: string,
  options: AddKiCadGroundPourOptions = {},
): AddKiCadGroundPourResult {
  const netName = options.netName ?? "GND";
  const layer = options.layer ?? "B.Cu";
  const clearanceMm = options.clearanceMm ?? 0.25;
  const minThicknessMm = options.minThicknessMm ?? 0.2;
  const pourNow = options.pourNow !== false;

  const root = findKiCadPcbRoot(kicadSexpr);
  const board = parseKiCadBoard(kicadSexpr);
  const outlinePts = fallbackOutlineFromBoard(board);

  let netId = 0;
  let maxNetId = 0;
  let hasNetDecl = netName === "";
  for (const n of board.nets) {
    if (n.id > maxNetId) maxNetId = n.id;
    if (n.name === netName) {
      netId = n.id;
      hasNetDecl = true;
    }
  }
  if (!hasNetDecl) {
    netId = maxNetId + 1;
  }

  const baseZone: KiCadZone = {
    netId,
    netName,
    layer,
    clearance: clearanceMm,
    vertices: outlinePts,
  };

  let filledPolygons: Array<{ layer: string; vertices: [number, number][] }> = [];
  if (pourNow) {
    const augmentedBoard: KiCadBoard = {
      ...board,
      nets: hasNetDecl ? board.nets : [...board.nets, { id: netId, name: netName }],
      zones: [...board.zones, baseZone],
    };
    const poured = pourBoardCopperZones(augmentedBoard, { clearanceMm });
    const pouredZone = poured.zones[poured.zones.length - 1];
    filledPolygons = pouredZone?.filledPolygons ?? [];
  }

  let filledAreaMm2 = 0;
  for (const fp of filledPolygons) {
    filledAreaMm2 += polygonSignedAreaAbs(fp.vertices);
  }
  filledAreaMm2 = Number(filledAreaMm2.toFixed(4));

  const zoneUuid = deterministicUuid(`zone:${board.zones.length}:${netName}:${layer}:${outlinePts.length}`);
  const zoneLines: string[] = [];
  zoneLines.push(
    `  (zone (net ${netId}) (net_name ${quote(netName)}) (layer ${quote(layer)}) (uuid ${quote(zoneUuid)})`,
  );
  zoneLines.push(`    (hatch edge 0.5)`);
  zoneLines.push(`    (connect_pads (clearance ${fmt(clearanceMm)}))`);
  zoneLines.push(`    (min_thickness ${fmt(minThicknessMm)})`);
  zoneLines.push(`    (fill yes (thermal_gap 0.3) (thermal_bridge_width 0.4))`);
  zoneLines.push(`    (polygon (pts ${outlinePts.map(([x, y]) => `(xy ${fmt(x)} ${fmt(y)})`).join(" ")}))`);
  for (const fp of filledPolygons) {
    if (fp.vertices.length >= 3) {
      zoneLines.push(
        `    (filled_polygon (layer ${quote(fp.layer)}) (pts ${fp.vertices.map(([x, y]) => `(xy ${fmt(x)} ${fmt(y)})`).join(" ")}))`,
      );
    }
  }
  zoneLines.push(`  )`);

  let updatedSource = kicadSexpr;
  if (!hasNetDecl) {
    const netInsertOff = findNetInsertionOffset(root);
    updatedSource = applyTextEdits(updatedSource, [
      {
        start: netInsertOff,
        end: netInsertOff,
        replacement: `\n  (net ${netId} ${quote(netName)})`,
      },
    ]);
  }
  const updatedRoot = findKiCadPcbRoot(updatedSource);
  updatedSource = insertBeforeBoardClose(updatedSource, updatedRoot, [zoneLines.join("\n")]);

  return {
    kicadSexpr: updatedSource,
    filledAreaMm2,
    polygonCount: filledPolygons.length,
  };
}
