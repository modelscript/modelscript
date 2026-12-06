// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/atopile — Schematic Model Generator & Incremental ECO Engine.
 *
 * Provides:
 *   1. `compileAtopileToSchematicModel`: lowers `.ato` modules into a grid-placed
 *      schematic model with pin stubs, power/GND labels, and orthogonal Manhattan wires.
 *   2. `applyIncrementalAtopileEco`: diffs a previous `PCBLayout` against updated
 *      `.ato` source, preserving unchanged placements/pads/traces while placing
 *      added components (`lockedComponents`) and routing only changed/added nets
 *      (`preserveExistingTracks: true`, `netFilter`).
 */

import {
  DEFAULT_DESIGN_RULES,
  DEFAULT_PACKAGE_DIMENSIONS,
  autoplacePcbLayout,
  autoroutePcbLayout,
  runDRC,
  type AutoplaceOptions,
  type AutoplaceResult,
  type AutorouteOptions,
  type AutorouteReport,
  type BoardOutline,
  type BomEntry,
  type DRCPad,
  type DRCResult,
  type LayerStackup,
  type NetlistComponent,
  type PCBLayout,
  type PadDefinition,
  type TraceSegment,
  type ViaDefinition,
} from "@modelscript/eda/ecad";
import { elaborateAtopileProject, type ElaboratedComponent } from "./netlist.js";
import { parseAtopile } from "./parser/atopile-parser.js";
import type { AtopilePcbCompileOptions } from "./pcb-compile.js";
import type { AtoFile } from "./types.js";

// ── Public Schematic Types ──

export interface AtopileSchematicPin {
  name: string;
  net: string;
  xMm: number;
  yMm: number;
}

export interface AtopileSchematicSymbol {
  refDes: string;
  libId: string;
  value: string;
  footprint: string;
  xMm: number;
  yMm: number;
  pins: AtopileSchematicPin[];
}

export interface AtopileSchematicWire {
  net: string;
  points: Array<[number, number]>;
}

export interface AtopileSchematicLabel {
  net: string;
  xMm: number;
  yMm: number;
  isPower: boolean;
}

export interface AtopileSchematicModel {
  title: string;
  symbols: AtopileSchematicSymbol[];
  wires: AtopileSchematicWire[];
  labels: AtopileSchematicLabel[];
}

export interface AtopileSchematicCompileOptions {
  title?: string;
  entryModule?: string;
  importedFiles?: Record<string, AtoFile>;
}

// ── Public Incremental ECO Types ──

export interface IncrementalEcoSummary {
  preservedComponents: string[];
  addedComponents: string[];
  removedComponents: string[];
  preservedTraces: number;
  addedNets: string[];
  removedNets: string[];
}

export interface IncrementalEcoResult {
  layout: PCBLayout;
  ecoSummary: IncrementalEcoSummary;
  placementReport: AutoplaceResult;
  routeReport?: AutorouteReport;
  drcReport: DRCResult;
}

// ── Shared Footprint & Pad Helpers ──

interface PadTemplate {
  x: number;
  y: number;
  width: number;
  height: number;
  shape: PadDefinition["shape"];
  drill: number;
  layer: string;
  layers?: string[];
}

interface FootprintTemplate {
  name: string;
  bodySizeMm: [number, number];
  pads: PadTemplate[];
}

const DEFAULT_TWO_LAYER_STACKUP: LayerStackup[] = [
  { name: "TopCopper", type: "CONDUCTOR", sequence: 1, side: "TOP", thicknessMm: 0.035, material: "Copper" },
  {
    name: "CoreDielectric",
    type: "DIELECTRIC",
    sequence: 2,
    thicknessMm: 1.53,
    material: "FR4",
    dielectricConstant: 4.3,
    lossTangent: 0.02,
  },
  { name: "BottomCopper", type: "CONDUCTOR", sequence: 3, side: "BOTTOM", thicknessMm: 0.035, material: "Copper" },
];

function twoPinSmd(
  name: string,
  spanMm: number,
  padW: number,
  padH: number,
  bodyW: number,
  bodyH: number,
): FootprintTemplate {
  const half = spanMm * 0.5;
  return {
    name,
    bodySizeMm: [bodyW, bodyH],
    pads: [
      { x: -half, y: 0, width: padW, height: padH, shape: "roundrect", drill: 0, layer: "TopCopper" },
      { x: half, y: 0, width: padW, height: padH, shape: "roundrect", drill: 0, layer: "TopCopper" },
    ],
  };
}

function dualRowSmd(
  name: string,
  pinCount: number,
  pitchMm: number,
  rowOffsetMm: number,
  padW: number,
  padH: number,
  bodyW: number,
  bodyH: number,
): FootprintTemplate {
  const perSide = Math.ceil(pinCount / 2);
  const startX = -((perSide - 1) * pitchMm) * 0.5;
  const pads: PadTemplate[] = [];
  for (let i = 0; i < pinCount; i++) {
    const isBottom = i < perSide;
    const col = isBottom ? i : pinCount - 1 - i;
    pads.push({
      x: startX + col * pitchMm,
      y: isBottom ? rowOffsetMm : -rowOffsetMm,
      width: padW,
      height: padH,
      shape: "roundrect",
      drill: 0,
      layer: "TopCopper",
    });
  }
  return { name, bodySizeMm: [bodyW, bodyH], pads };
}

function quadQfnSmd(
  name: string,
  pinCount: number,
  pitchMm: number,
  ringOffsetMm: number,
  padLongMm: number,
  padShortMm: number,
  courtyardMm: number,
): FootprintTemplate {
  const perSide = Math.max(1, Math.ceil(pinCount / 4));
  const halfSpan = (perSide - 1) * pitchMm * 0.5;
  const pads: PadTemplate[] = [];

  for (let i = 0; i < pinCount; i++) {
    const side = Math.floor(i / perSide);
    const idx = i % perSide;
    if (side === 0) {
      pads.push({
        x: -ringOffsetMm,
        y: -halfSpan + idx * pitchMm,
        width: padLongMm,
        height: padShortMm,
        shape: "roundrect",
        drill: 0,
        layer: "TopCopper",
      });
    } else if (side === 1) {
      pads.push({
        x: -halfSpan + idx * pitchMm,
        y: ringOffsetMm,
        width: padShortMm,
        height: padLongMm,
        shape: "roundrect",
        drill: 0,
        layer: "TopCopper",
      });
    } else if (side === 2) {
      pads.push({
        x: ringOffsetMm,
        y: halfSpan - idx * pitchMm,
        width: padLongMm,
        height: padShortMm,
        shape: "roundrect",
        drill: 0,
        layer: "TopCopper",
      });
    } else {
      pads.push({
        x: halfSpan - idx * pitchMm,
        y: -ringOffsetMm,
        width: padShortMm,
        height: padLongMm,
        shape: "roundrect",
        drill: 0,
        layer: "TopCopper",
      });
    }
  }

  return { name, bodySizeMm: [courtyardMm, courtyardMm], pads };
}

function pinHeaderTht(name: string, pinCount: number): FootprintTemplate {
  const pitch = 2.54;
  const startX = -((pinCount - 1) * pitch) * 0.5;
  const pads: PadTemplate[] = [];
  for (let i = 0; i < pinCount; i++) {
    pads.push({
      x: startX + i * pitch,
      y: 0,
      width: 1.7,
      height: 1.7,
      shape: i === 0 ? "rect" : "circle",
      drill: 1.0,
      layer: "TopCopper",
      layers: ["TopCopper", "BottomCopper"],
    });
  }
  return {
    name,
    bodySizeMm: [Number((pinCount * pitch + 0.6).toFixed(2)), 2.8],
    pads,
  };
}

function buildUsbCTemplate(): FootprintTemplate {
  const pinCount = 16;
  const cols = 8;
  const colPitch = 1.2;
  const startX = -((cols - 1) * colPitch) * 0.5;
  const pads: PadTemplate[] = [];
  for (let i = 0; i < pinCount; i++) {
    const row = Math.floor(i / cols);
    const col = i % cols;
    pads.push({
      x: startX + col * colPitch,
      y: row === 0 ? -3.1 : -1.3,
      width: 0.36,
      height: 0.65,
      shape: "roundrect",
      drill: 0,
      layer: "TopCopper",
    });
  }
  const dim = DEFAULT_PACKAGE_DIMENSIONS["USB-C"];
  return {
    name: "USB-C",
    bodySizeMm: dim ? [Math.max(10.0, dim.width + 0.8), Math.max(7.6, dim.length + 0.4)] : [10.0, 7.6],
    pads,
  };
}

const CANONICAL_FOOTPRINTS: Record<string, FootprintTemplate> = {
  "0402": twoPinSmd("0402", 1.1, 0.5, 0.55, 1.8, 1.0),
  "0603": twoPinSmd("0603", 1.6, 0.8, 0.9, 2.6, 1.4),
  "0805": twoPinSmd("0805", 2.0, 1.0, 1.3, 3.2, 1.8),
  "1206": twoPinSmd("1206", 3.2, 1.2, 1.7, 4.6, 2.2),
  "SOT-23": {
    name: "SOT-23",
    bodySizeMm: [3.2, 3.3],
    pads: [
      { x: -0.95, y: 1.1, width: 0.6, height: 0.85, shape: "roundrect", drill: 0, layer: "TopCopper" },
      { x: 0.95, y: 1.1, width: 0.6, height: 0.85, shape: "roundrect", drill: 0, layer: "TopCopper" },
      { x: 0, y: -1.1, width: 0.6, height: 0.85, shape: "roundrect", drill: 0, layer: "TopCopper" },
    ],
  },
  "SOT-223": {
    name: "SOT-223",
    bodySizeMm: [6.8, 8.2],
    pads: [
      { x: -2.3, y: 3.15, width: 1.2, height: 1.5, shape: "roundrect", drill: 0, layer: "TopCopper" },
      { x: 0, y: 3.15, width: 1.2, height: 1.5, shape: "roundrect", drill: 0, layer: "TopCopper" },
      { x: 2.3, y: 3.15, width: 1.2, height: 1.5, shape: "roundrect", drill: 0, layer: "TopCopper" },
      { x: 0, y: -3.15, width: 3.3, height: 1.8, shape: "roundrect", drill: 0, layer: "TopCopper" },
    ],
  },
  "SOIC-8": dualRowSmd("SOIC-8", 8, 1.27, 2.8, 0.5, 0.78, 5.4, 7.2),
  "SOIC-16": dualRowSmd("SOIC-16", 16, 1.27, 2.8, 0.5, 0.78, 10.5, 7.2),
  "TSSOP-20": dualRowSmd("TSSOP-20", 20, 1.1, 3.1, 0.36, 0.65, 11.6, 7.6),
  "QFN-32": quadQfnSmd("QFN-32", 32, 1.0, 4.5, 0.52, 0.28, 10.2),
  "QFN-48": quadQfnSmd("QFN-48", 48, 1.0, 6.5, 0.52, 0.28, 14.2),
  "USB-C": buildUsbCTemplate(),
  PinHeader_1x02: pinHeaderTht("PinHeader_1x02", 2),
  PinHeader_1x04: pinHeaderTht("PinHeader_1x04", 4),
  PinHeader_1x06: pinHeaderTht("PinHeader_1x06", 6),
  PinHeader_1x08: pinHeaderTht("PinHeader_1x08", 8),
};

const CANONICAL_FOOTPRINT_MAP = new Map<string, FootprintTemplate>(
  Object.entries(CANONICAL_FOOTPRINTS).map(([k, v]) => [k.toUpperCase(), v]),
);

function inferFootprintName(comp: ElaboratedComponent, netComp: NetlistComponent, bomEntry?: BomEntry): string {
  const declared = bomEntry?.footprint ?? netComp.placement?.footprint;
  if (declared && declared.trim().length > 0) return declared.trim();

  const ref = comp.refDes.toUpperCase();
  const type = comp.typeName.toUpperCase();
  const pinCount = Math.max(1, netComp.pins.length);

  if (type.includes("USB") || ref.includes("USB")) return "USB-C";
  if (ref.startsWith("J") || ref.startsWith("SW") || type.includes("HEADER") || type.includes("SWITCH")) {
    if (pinCount <= 2) return "PinHeader_1x02";
    if (pinCount <= 4) return "PinHeader_1x04";
    if (pinCount <= 6) return "PinHeader_1x06";
    if (pinCount <= 8) return "PinHeader_1x08";
    return `PinHeader_1x${pinCount}`;
  }
  if (pinCount <= 2) {
    if (type.includes("INDUCTOR") || type.includes("DIODE")) return "0805";
    return "0603";
  }
  if (pinCount === 3) return "SOT-23";
  if (pinCount === 4) return "SOT-223";
  if (pinCount <= 8) return "SOIC-8";
  if (pinCount <= 16) return "SOIC-16";
  if (pinCount <= 20) return "TSSOP-20";
  if (pinCount <= 32) return "QFN-32";
  if (pinCount <= 48) return "QFN-48";
  return `QFN-${pinCount}`;
}

function buildGenericFootprintTemplate(footprintName: string, pinCount: number): FootprintTemplate {
  const n = Math.max(1, pinCount);
  const upper = footprintName.toUpperCase();

  const hdrMatch = /(?:PINHEADER|HEADER)[_-]?1X(\d+)/.exec(upper);
  if (hdrMatch) {
    const count = Math.max(n, Number.parseInt(hdrMatch[1]!, 10));
    return pinHeaderTht(footprintName, count);
  }

  if (n === 1) {
    return {
      name: footprintName,
      bodySizeMm: [2.4, 2.4],
      pads: [{ x: 0, y: 0, width: 1.5, height: 1.5, shape: "circle", drill: 0.9, layer: "TopCopper" }],
    };
  }
  if (n === 2) return twoPinSmd(footprintName, 1.6, 0.8, 0.9, 2.6, 1.4);
  if (n === 3) return { ...CANONICAL_FOOTPRINTS["SOT-23"]!, name: footprintName };

  if (upper.includes("QFN") || upper.includes("QFP") || n >= 24) {
    const perSide = Math.ceil(n / 4);
    const pitch = 1.0;
    const halfSpan = (perSide - 1) * pitch * 0.5;
    const ringOffset = Math.max(4.5, halfSpan + 1.0);
    const bodySide = Number((ringOffset * 2 + 1.2).toFixed(2));
    return quadQfnSmd(footprintName, n, pitch, ringOffset, 0.52, 0.28, bodySide);
  }

  if (upper.includes("HEADER") || upper.includes("CONN") || upper.includes("SIP")) {
    return pinHeaderTht(footprintName, n);
  }

  const perSide = Math.ceil(n / 2);
  const pitch = 1.27;
  const bodyW = Number(Math.max(4.0, (perSide - 1) * pitch + 2.0).toFixed(2));
  return dualRowSmd(footprintName, n, pitch, 2.7, 0.65, 1.55, bodyW, 7.2);
}

function resolveFootprintTemplate(footprintName: string, pinCount: number): FootprintTemplate {
  const upper = footprintName.trim().toUpperCase();
  const direct = CANONICAL_FOOTPRINT_MAP.get(upper);
  if (direct && direct.pads.length >= pinCount) {
    return direct;
  }

  for (const [key, tmpl] of CANONICAL_FOOTPRINT_MAP) {
    if (upper.includes(key) && tmpl.pads.length >= pinCount) {
      return tmpl;
    }
  }

  return buildGenericFootprintTemplate(footprintName, pinCount);
}

function mapPinsToPadIndices(pins: readonly string[], padCount: number): number[] {
  if (pins.length === 0) return [];

  const parsedOneBased: number[] = [];
  const seen = new Set<number>();
  let allNumericValid = true;
  for (const pin of pins) {
    if (/^\d+$/.test(pin)) {
      const idx = Number.parseInt(pin, 10) - 1;
      if (idx >= 0 && idx < padCount && !seen.has(idx)) {
        seen.add(idx);
        parsedOneBased.push(idx);
        continue;
      }
    }
    allNumericValid = false;
    break;
  }

  if (allNumericValid && parsedOneBased.length === pins.length) {
    return parsedOneBased;
  }

  return pins.map((_, i) => i);
}

function resolvePinNamesForDrcPads(
  pads: readonly PadDefinition[],
  compPinInfo: Map<string, Array<{ localPin: string; net: string }>>,
): DRCPad[] {
  const usedIndicesByComp = new Map<string, Set<number>>();

  return pads.map((pad, globalIdx) => {
    const entries = compPinInfo.get(pad.component);
    let used = usedIndicesByComp.get(pad.component);
    if (!used) {
      used = new Set<number>();
      usedIndicesByComp.set(pad.component, used);
    }

    let pinName = String(globalIdx + 1);
    if (entries && entries.length > 0) {
      let matchedIdx = entries.findIndex((e, idx) => !used.has(idx) && e.net === pad.net);
      if (matchedIdx < 0) {
        matchedIdx = entries.findIndex((_, idx) => !used.has(idx));
      }
      if (matchedIdx >= 0) {
        used.add(matchedIdx);
        pinName = entries[matchedIdx]!.localPin;
      }
    }

    const drcPad: DRCPad = {
      center: { x: pad.center[0], y: pad.center[1] },
      width: pad.width,
      height: pad.height,
      shape: pad.shape,
      layer: pad.layer,
      netId: pad.net,
      component: pad.component,
      pinName,
      selected: false,
      ...(pad.layers ? { layers: pad.layers } : {}),
      ...(pad.plated !== undefined ? { plated: pad.plated } : {}),
    };
    return drcPad;
  });
}

// ── Schematic Compilation Helpers ──

const SCHEMATIC_GRID_MM = 2.54;

function snapSch(valueMm: number): number {
  const snapped = Math.round(valueMm / SCHEMATIC_GRID_MM) * SCHEMATIC_GRID_MM;
  return Number(snapped.toFixed(2));
}

function inferKiCadLibId(comp: ElaboratedComponent): string {
  switch (comp.typeName) {
    case "Resistor":
      return "Device:R";
    case "Capacitor":
      return "Device:C";
    case "Inductor":
      return "Device:L";
    case "Diode":
      return "Device:D";
    case "LED":
      return "Device:LED";
    case "Power":
      return "Device:Power";
    case "VoltageSource":
      return "Simulation_SPICE:VDC";
    case "CurrentSource":
      return "Simulation_SPICE:IDC";
    default:
      return `Atopile:${comp.typeName}`;
  }
}

function isPowerNetName(netName: string): boolean {
  const upper = netName.trim().toUpperCase();
  if (!upper) return false;
  if (
    upper === "GND" ||
    upper === "AGND" ||
    upper === "DGND" ||
    upper === "PGND" ||
    upper === "VSS" ||
    upper === "VCC" ||
    upper === "VDD" ||
    upper === "VBUS" ||
    upper === "VBAT" ||
    upper === "VIN" ||
    upper === "VOUT" ||
    upper === "PWR" ||
    upper === "POWER"
  ) {
    return true;
  }
  return /^(?:\+?\d+(?:V\d*|V)|VCC_|VDD_|VSS_|GND_|VBUS_|PWR_)/.test(upper);
}

interface PinStubEndpoint {
  pinX: number;
  pinY: number;
  stubX: number;
  stubY: number;
  net: string;
}

function buildManhattanPath(a: [number, number], b: [number, number]): Array<[number, number]> {
  const [x1, y1] = a;
  const [x2, y2] = b;
  if (Math.abs(x1 - x2) < 1e-6 && Math.abs(y1 - y2) < 1e-6) {
    return [a];
  }
  if (Math.abs(x1 - x2) < 1e-6 || Math.abs(y1 - y2) < 1e-6) {
    return [
      [x1, y1],
      [x2, y2],
    ];
  }
  const midX = snapSch((x1 + x2) * 0.5);
  const raw: Array<[number, number]> = [
    [x1, y1],
    [midX, y1],
    [midX, y2],
    [x2, y2],
  ];
  const deduped: Array<[number, number]> = [];
  for (const pt of raw) {
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.abs(prev[0] - pt[0]) > 1e-6 || Math.abs(prev[1] - pt[1]) > 1e-6) {
      deduped.push(pt);
    }
  }
  return deduped;
}

/**
 * Compiles `.ato` source (or a parsed `AtoFile`) into a grid-placed
 * `AtopileSchematicModel` with pin stubs, power/GND labels, and orthogonal
 * Manhattan wires connecting signal nets.
 */
export function compileAtopileToSchematicModel(
  source: string | AtoFile,
  options?: AtopileSchematicCompileOptions,
): AtopileSchematicModel {
  const atoFile = typeof source === "string" ? parseAtopile(source) : source;
  const elaboration = elaborateAtopileProject(atoFile, options?.importedFiles ?? {}, options?.entryModule);

  const elabByName = new Map<string, ElaboratedComponent>(elaboration.components.map((c) => [c.refDes, c]));

  const count = elaboration.components.length;
  const cols = Math.max(1, Math.ceil(Math.sqrt(count)));
  let maxPinsInGrid = 2;
  for (const c of elaboration.components) {
    if (c.pins.length > maxPinsInGrid) maxPinsInGrid = c.pins.length;
  }

  const originX = snapSch(38.1);
  const originY = snapSch(38.1);
  const colPitch = snapSch(50.8);
  const rowPitch = snapSch(Math.max(30.48, (Math.ceil(maxPinsInGrid / 2) + 4) * SCHEMATIC_GRID_MM));

  const symbols: AtopileSchematicSymbol[] = [];
  const wires: AtopileSchematicWire[] = [];
  const labels: AtopileSchematicLabel[] = [];
  const stubsByNet = new Map<string, PinStubEndpoint[]>();

  for (let idx = 0; idx < elaboration.netlist.components.length; idx++) {
    const netComp = elaboration.netlist.components[idx]!;
    const comp = elabByName.get(netComp.name) ?? {
      refDes: netComp.name,
      typeName: "Unknown",
      pins: netComp.pins,
      properties: {},
    };
    const bomEntry = elaboration.bom[comp.refDes];
    const footprint = inferFootprintName(comp, netComp, bomEntry);
    const value = bomEntry?.value ?? comp.typeName;
    const libId = inferKiCadLibId(comp);

    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const cx = snapSch(originX + col * colPitch);
    const cy = snapSch(originY + row * rowPitch);

    const symPins: AtopileSchematicPin[] = [];
    const pinCount = comp.pins.length;

    if (pinCount <= 1) {
      for (let pIdx = 0; pIdx < pinCount; pIdx++) {
        const pinName = comp.pins[pIdx]!;
        const net = elaboration.pinNetMap.get(`${comp.refDes}.${pinName}`) ?? "";
        const pinX = snapSch(cx - 5.08);
        const pinY = cy;
        const stubX = snapSch(pinX - SCHEMATIC_GRID_MM);
        symPins.push({ name: pinName, net, xMm: pinX, yMm: pinY });
        if (net) {
          const arr = stubsByNet.get(net) ?? [];
          arr.push({ pinX, pinY, stubX, stubY: pinY, net });
          stubsByNet.set(net, arr);
        }
      }
    } else if (pinCount === 2) {
      for (let pIdx = 0; pIdx < 2; pIdx++) {
        const pinName = comp.pins[pIdx]!;
        const net = elaboration.pinNetMap.get(`${comp.refDes}.${pinName}`) ?? "";
        const isLeft = pIdx === 0;
        const pinX = snapSch(cx + (isLeft ? -5.08 : 5.08));
        const pinY = cy;
        const stubX = snapSch(pinX + (isLeft ? -SCHEMATIC_GRID_MM : SCHEMATIC_GRID_MM));
        symPins.push({ name: pinName, net, xMm: pinX, yMm: pinY });
        if (net) {
          const arr = stubsByNet.get(net) ?? [];
          arr.push({ pinX, pinY, stubX, stubY: pinY, net });
          stubsByNet.set(net, arr);
        }
      }
    } else {
      const leftCount = Math.ceil(pinCount / 2);
      const rightCount = pinCount - leftCount;
      for (let pIdx = 0; pIdx < pinCount; pIdx++) {
        const pinName = comp.pins[pIdx]!;
        const net = elaboration.pinNetMap.get(`${comp.refDes}.${pinName}`) ?? "";
        const isLeft = pIdx < leftCount;
        const sideCount = isLeft ? leftCount : rightCount;
        const sideIdx = isLeft ? pIdx : pIdx - leftCount;
        const pinX = snapSch(cx + (isLeft ? -10.16 : 10.16));
        const pinY = snapSch(cy - (sideCount - 1) * SCHEMATIC_GRID_MM * 0.5 + sideIdx * SCHEMATIC_GRID_MM);
        const stubX = snapSch(pinX + (isLeft ? -SCHEMATIC_GRID_MM : SCHEMATIC_GRID_MM));
        symPins.push({ name: pinName, net, xMm: pinX, yMm: pinY });
        if (net) {
          const arr = stubsByNet.get(net) ?? [];
          arr.push({ pinX, pinY, stubX, stubY: pinY, net });
          stubsByNet.set(net, arr);
        }
      }
    }

    symbols.push({
      refDes: comp.refDes,
      libId,
      value,
      footprint,
      xMm: cx,
      yMm: cy,
      pins: symPins,
    });
  }

  // Emit pin stubs, power/GND labels, and orthogonal Manhattan wires for signal nets
  for (const [netName, stubs] of stubsByNet) {
    if (stubs.length === 0) continue;
    const power = isPowerNetName(netName);

    for (const s of stubs) {
      wires.push({
        net: netName,
        points: [
          [s.pinX, s.pinY],
          [s.stubX, s.stubY],
        ],
      });
      if (power) {
        labels.push({
          net: netName,
          xMm: s.stubX,
          yMm: s.stubY,
          isPower: true,
        });
      }
    }

    if (!power) {
      // Label the signal net at its first stub endpoint
      labels.push({
        net: netName,
        xMm: stubs[0]!.stubX,
        yMm: stubs[0]!.stubY,
        isPower: false,
      });

      if (stubs.length >= 2) {
        // Connect stub endpoints with a minimum spanning tree of orthogonal Manhattan wires
        const connected = new Set<number>([0]);
        while (connected.size < stubs.length) {
          let bestU = -1;
          let bestV = -1;
          let bestDist = Number.POSITIVE_INFINITY;
          for (const u of connected) {
            for (let v = 0; v < stubs.length; v++) {
              if (connected.has(v)) continue;
              const du = Math.abs(stubs[u]!.stubX - stubs[v]!.stubX) + Math.abs(stubs[u]!.stubY - stubs[v]!.stubY);
              if (du < bestDist) {
                bestDist = du;
                bestU = u;
                bestV = v;
              }
            }
          }
          if (bestU < 0 || bestV < 0) break;
          connected.add(bestV);
          const pts = buildManhattanPath(
            [stubs[bestU]!.stubX, stubs[bestU]!.stubY],
            [stubs[bestV]!.stubX, stubs[bestV]!.stubY],
          );
          if (pts.length >= 2) {
            wires.push({ net: netName, points: pts });
          }
        }
      }
    }
  }

  return {
    title: options?.title ?? (elaboration.entryModule || "AtopileSchematic"),
    symbols,
    wires,
    labels,
  };
}

// ── Incremental ECO Implementation ──

function netPinSignature(pins: readonly { name: string }[]): string {
  return pins
    .map((p) => p.name)
    .sort()
    .join("|");
}

function buildIncrementalOutline(
  previousLayout: PCBLayout,
  bom: Record<string, BomEntry>,
  options?: AtopilePcbCompileOptions,
): BoardOutline {
  if (
    options?.boardWidthMm === undefined &&
    options?.boardHeightMm === undefined &&
    previousLayout.outline &&
    previousLayout.outline.vertices.length >= 3
  ) {
    return {
      vertices: previousLayout.outline.vertices.map(([x, y]) => [x, y] as [number, number]),
      ...(previousLayout.outline.holes
        ? { holes: previousLayout.outline.holes.map((h) => h.map(([x, y]) => [x, y] as [number, number])) }
        : {}),
    };
  }

  let totalAreaMm2 = 0;
  let maxCompW = 4;
  let maxCompH = 4;
  for (const entry of Object.values(bom)) {
    const bw = entry.bodySizeMm?.[0] ?? 4;
    const bh = entry.bodySizeMm?.[1] ?? 4;
    totalAreaMm2 += bw * bh;
    if (bw > maxCompW) maxCompW = bw;
    if (bh > maxCompH) maxCompH = bh;
  }

  const edgeMarginMm = options?.edgeMarginMm ?? 2.0;
  const scaledSide = Math.sqrt(Math.max(1, totalAreaMm2) * 5.5);
  const boardWidthMm =
    options?.boardWidthMm ?? Math.max(30, Math.ceil(maxCompW + 2 * edgeMarginMm + 4), Math.ceil(scaledSide * 1.12));
  const boardHeightMm =
    options?.boardHeightMm ?? Math.max(25, Math.ceil(maxCompH + 2 * edgeMarginMm + 4), Math.ceil(scaledSide * 0.9));

  return {
    vertices: [
      [0, 0],
      [boardWidthMm, 0],
      [boardWidthMm, boardHeightMm],
      [0, boardHeightMm],
    ],
  };
}

/**
 * Incrementally applies an Engineering Change Order (ECO) from updated `.ato`
 * source onto an existing `PCBLayout`:
 *   - Preserves placement & pads of unchanged components (`lockedComponents`)
 *   - Removes deleted components and traces belonging to deleted or modified nets
 *   - Places only newly added components via `autoplacePcbLayout`
 *   - Routes only changed or added nets via `autoroutePcbLayout` with
 *     `preserveExistingTracks: true` and `netFilter`
 *   - Runs DRC verification over the updated board
 */
export function applyIncrementalAtopileEco(
  previousLayout: PCBLayout,
  newSource: string | AtoFile,
  options?: AtopilePcbCompileOptions,
): IncrementalEcoResult {
  const atoFile = typeof newSource === "string" ? parseAtopile(newSource) : newSource;
  const elaboration = elaborateAtopileProject(atoFile, options?.importedFiles ?? {}, options?.entryModule);

  const prevCompMap = new Map<string, NetlistComponent>(previousLayout.netlist.components.map((c) => [c.name, c]));
  const newCompMap = new Map<string, NetlistComponent>(elaboration.netlist.components.map((c) => [c.name, c]));
  const elabByName = new Map<string, ElaboratedComponent>(elaboration.components.map((c) => [c.refDes, c]));

  const preservedComponents: string[] = [];
  const addedComponents: string[] = [];
  const removedComponents: string[] = [];

  for (const prevComp of previousLayout.netlist.components) {
    if (!newCompMap.has(prevComp.name)) {
      removedComponents.push(prevComp.name);
    }
  }

  for (const newComp of elaboration.netlist.components) {
    const prevComp = prevCompMap.get(newComp.name);
    if (prevComp && prevComp.placement) {
      preservedComponents.push(newComp.name);
    } else {
      addedComponents.push(newComp.name);
    }
  }

  // Diff nets
  const prevNetSigMap = new Map<string, string>();
  for (const net of previousLayout.netlist.nets) {
    prevNetSigMap.set(net.id, netPinSignature(net.pins));
  }
  const newNetSigMap = new Map<string, string>();
  for (const net of elaboration.netlist.nets) {
    newNetSigMap.set(net.id, netPinSignature(net.pins));
  }

  const addedNets: string[] = [];
  const modifiedNets: string[] = [];
  const removedNets: string[] = [];

  for (const [netId, prevSig] of prevNetSigMap) {
    const newSig = newNetSigMap.get(netId);
    if (newSig === undefined) {
      removedNets.push(netId);
    } else if (newSig !== prevSig) {
      modifiedNets.push(netId);
    }
  }
  for (const netId of newNetSigMap.keys()) {
    if (!prevNetSigMap.has(netId)) {
      addedNets.push(netId);
    }
  }

  const invalidTraceNetSet = new Set<string>([...removedNets, ...modifiedNets]);
  const removedCompSet = new Set<string>(removedComponents);
  const changedOrAddedNets = [...addedNets, ...modifiedNets];

  // Keep traces and vias whose nets are completely unmodified
  const keptTraces: TraceSegment[] = previousLayout.traces.filter((t) => t.net && !invalidTraceNetSet.has(t.net));
  const keptVias: ViaDefinition[] = previousLayout.vias.filter((v) => v.net && !invalidTraceNetSet.has(v.net));

  // Group previous pads by component for preserved components
  const prevPadsByComp = new Map<string, PadDefinition[]>();
  for (const pad of previousLayout.pads) {
    if (removedCompSet.has(pad.component)) continue;
    const arr = prevPadsByComp.get(pad.component) ?? [];
    arr.push(pad);
    prevPadsByComp.set(pad.component, arr);
  }

  const preservedSet = new Set<string>(preservedComponents);
  const existingPads: PadDefinition[] = [];
  const enrichedBom: Record<string, BomEntry> = {};
  const preparedComponents: NetlistComponent[] = [];
  const compPinInfo = new Map<string, Array<{ localPin: string; net: string }>>();

  for (const netComp of elaboration.netlist.components) {
    const elabComp = elabByName.get(netComp.name) ?? {
      refDes: netComp.name,
      typeName: "Unknown",
      pins: netComp.pins,
      properties: {},
    };
    const existingBom = elaboration.bom[netComp.name];
    const prevBom = previousLayout.bom?.[netComp.name];
    const prevComp = prevCompMap.get(netComp.name);
    const isPreserved = preservedSet.has(netComp.name) && Boolean(prevComp?.placement);

    const footprint =
      (isPreserved ? (prevComp?.placement?.footprint ?? prevBom?.footprint) : undefined) ??
      inferFootprintName(elabComp, netComp, existingBom);
    const template = resolveFootprintTemplate(footprint, netComp.pins.length);

    enrichedBom[netComp.name] = {
      ...(existingBom ?? { refDes: netComp.name }),
      refDes: netComp.name,
      footprint,
      bodySizeMm: (isPreserved ? prevBom?.bodySizeMm : undefined) ?? template.bodySizeMm,
      ...(isPreserved && prevBom?.fabPolygon ? { fabPolygon: prevBom.fabPolygon } : {}),
    };

    if (isPreserved && prevComp?.placement) {
      preparedComponents.push({
        ...netComp,
        pins: [...netComp.pins],
        placement: { ...prevComp.placement },
      });

      const prevPads = prevPadsByComp.get(netComp.name) ?? [];
      if (prevPads.length > 0) {
        const padIndices = mapPinsToPadIndices(netComp.pins, prevPads.length);
        const pinByPadIndex = new Map<number, string>();
        for (let i = 0; i < netComp.pins.length; i++) {
          pinByPadIndex.set(padIndices[i]!, netComp.pins[i]!);
        }

        const padPinEntries: Array<{ localPin: string; net: string }> = [];
        for (let padIdx = 0; padIdx < prevPads.length; padIdx++) {
          const prevPad = prevPads[padIdx]!;
          const localPin = pinByPadIndex.get(padIdx);
          const newNet = localPin ? (elaboration.pinNetMap.get(`${netComp.name}.${localPin}`) ?? "") : "";
          padPinEntries.push({
            localPin: localPin ?? String(padIdx + 1),
            net: newNet,
          });
          existingPads.push({
            ...prevPad,
            net: newNet,
          });
        }
        compPinInfo.set(netComp.name, padPinEntries);
        continue;
      }
    } else {
      preparedComponents.push({
        ...netComp,
        pins: [...netComp.pins],
        placement: {
          footprint,
          layer: "TopCopper",
          x: 0,
          y: 0,
          angle: 0,
        },
      });
    }

    // Synthesize local pads for added components (or preserved components lacking pad records)
    const padIndices = mapPinsToPadIndices(netComp.pins, template.pads.length);
    const pinByPadIndex = new Map<number, string>();
    for (let i = 0; i < netComp.pins.length; i++) {
      pinByPadIndex.set(padIndices[i]!, netComp.pins[i]!);
    }

    const ox = isPreserved && prevComp?.placement ? prevComp.placement.x : 0;
    const oy = isPreserved && prevComp?.placement ? prevComp.placement.y : 0;
    const padPinEntries: Array<{ localPin: string; net: string }> = [];
    for (let padIdx = 0; padIdx < template.pads.length; padIdx++) {
      const pt = template.pads[padIdx]!;
      const localPin = pinByPadIndex.get(padIdx);
      const net = localPin ? (elaboration.pinNetMap.get(`${netComp.name}.${localPin}`) ?? "") : "";
      padPinEntries.push({
        localPin: localPin ?? String(padIdx + 1),
        net,
      });
      existingPads.push({
        center: [ox + pt.x, oy + pt.y],
        shape: pt.shape,
        width: pt.width,
        height: pt.height,
        drill: pt.drill,
        layer: pt.layer,
        ...(pt.layers ? { layers: pt.layers } : {}),
        net,
        component: netComp.name,
      });
    }
    compPinInfo.set(netComp.name, padPinEntries);
  }

  const outline = buildIncrementalOutline(previousLayout, enrichedBom, options);
  const edgeMarginMm = options?.edgeMarginMm ?? 2.0;

  const autoplaceOpts: AutoplaceOptions = {
    edgeMarginMm,
    componentClearanceMm: Math.max(1.0, options?.clearanceMm ?? 1.0),
    lockedComponents: preservedComponents,
    ...(options?.seed !== undefined ? { seed: options.seed } : {}),
  };

  const placementReport = autoplacePcbLayout(
    {
      netlist: {
        ...elaboration.netlist,
        components: preparedComponents,
      },
      outline,
      bom: enrichedBom,
      existingPads,
      ...(previousLayout.keepouts ? { keepouts: previousLayout.keepouts } : {}),
    },
    autoplaceOpts,
  );

  let layout: PCBLayout = {
    ...placementReport.layout,
    traces: keptTraces,
    vias: keptVias,
    outline: placementReport.layout.outline ?? outline,
    stackup:
      previousLayout.stackup && previousLayout.stackup.length > 0
        ? [...previousLayout.stackup]
        : DEFAULT_TWO_LAYER_STACKUP,
    bom: placementReport.layout.bom ?? enrichedBom,
    ...(previousLayout.keepouts ? { keepouts: [...previousLayout.keepouts] } : {}),
    ...(previousLayout.zones ? { zones: previousLayout.zones.filter((z) => !invalidTraceNetSet.has(z.net)) } : {}),
  };

  let routeReport: AutorouteReport | undefined;
  if (options?.autoroute !== false && changedOrAddedNets.length > 0) {
    const effectiveClr =
      options?.autorouteOptions?.clearanceMm ?? Math.max(0.28, (options?.clearanceMm ?? 0.15) + 0.13);
    const autorouteOpts: Partial<AutorouteOptions> = {
      gridStepMm: 0.1,
      maxIterations: 32,
      trackWidthMm: 0.15,
      viaDiameterMm: 0.5,
      viaDrillMm: 0.25,
      clearanceMm: effectiveClr,
      ...options?.autorouteOptions,
      preserveExistingTracks: true,
      netFilter: changedOrAddedNets,
    };
    const routed = autoroutePcbLayout(layout, autorouteOpts);
    layout = routed.layout;
    routeReport = routed.report;
  }

  const expectedNets = new Map<string, string[]>();
  for (const net of layout.netlist.nets) {
    expectedNets.set(
      net.id,
      net.pins.map((p) => p.name),
    );
  }

  const drcReport = runDRC({
    traces: layout.traces.map((t) => ({
      points: [
        { x: t.start[0], y: t.start[1] },
        { x: t.end[0], y: t.end[1] },
      ],
      width: t.width,
      layer: t.layer,
      netId: t.net,
      selected: false,
    })),
    pads: resolvePinNamesForDrcPads(layout.pads, compPinInfo),
    vias: layout.vias.map((v) => ({
      center: { x: v.center[0], y: v.center[1] },
      outerRadius: v.drill * 0.5 + v.annularRing,
      drillRadius: v.drill * 0.5,
      netId: v.net,
      selected: false,
    })),
    boardOutline: (layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y })),
    rules: DEFAULT_DESIGN_RULES,
    expectedNets,
  });

  return {
    layout,
    ecoSummary: {
      preservedComponents,
      addedComponents,
      removedComponents,
      preservedTraces: keptTraces.length,
      addedNets,
      removedNets,
    },
    placementReport,
    ...(routeReport !== undefined ? { routeReport } : {}),
    drcReport,
  };
}
