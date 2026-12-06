// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/atopile — Code-to-PCB Compilation Pipeline.
 *
 * Compiles `.ato` source or parsed `AtoFile` modules end-to-end into a placed,
 * autorouted, and DRC-verified `PCBLayout`:
 *   `.ato` -> `parseAtopile` -> `elaborateAtopileProject` -> Footprint Pad Synthesis
 *          -> `autoplacePcbLayout` -> `autoroutePcbLayout` -> `runDRC`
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
} from "@modelscript/eda/ecad";
import { elaborateAtopileProject, type AtopileElaborationResult, type ElaboratedComponent } from "./netlist.js";
import { parseAtopile } from "./parser/atopile-parser.js";
import type { AtoFile } from "./types.js";

// ── Public Types ──

export interface AtopilePcbCompileOptions {
  entryModule?: string;
  importedFiles?: Record<string, AtoFile>;
  boardWidthMm?: number;
  boardHeightMm?: number;
  edgeMarginMm?: number;
  autoroute?: boolean;
  autorouteOptions?: Partial<AutorouteOptions>;
  clearanceMm?: number;
  seed?: number;
}

export interface AtopilePcbCompileResult {
  layout: PCBLayout;
  elaboration: AtopileElaborationResult;
  placementReport: AutoplaceResult;
  routeReport?: AutorouteReport;
  drcReport: DRCResult;
}

// ── Footprint Pad Templates ──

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
      // Left edge: top-to-bottom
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
      // Bottom edge: left-to-right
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
      // Right edge: bottom-to-top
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
      // Top edge: right-to-left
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

  // Match embedded canonical tokens (e.g. "Resistor_SMD:R_0603_1608Metric", "Package_SO:SOIC-8_...")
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
      // First look for next unused pin matching this pad's net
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

// ── Main Code-to-PCB Compiler ──

/**
 * Compiles `.ato` source (or a pre-parsed `AtoFile`) into a placed, autorouted,
 * and DRC-checked `PCBLayout`.
 */
export function compileAtopileToPcb(
  source: string | AtoFile,
  options?: AtopilePcbCompileOptions,
): AtopilePcbCompileResult {
  const atoFile = typeof source === "string" ? parseAtopile(source) : source;
  const elaboration = elaborateAtopileProject(atoFile, options?.importedFiles ?? {}, options?.entryModule);

  const elabByName = new Map<string, ElaboratedComponent>(elaboration.components.map((c) => [c.refDes, c]));

  const localPads: PadDefinition[] = [];
  const enrichedBom: Record<string, BomEntry> = {};
  const preparedComponents: NetlistComponent[] = [];
  const compPinInfo = new Map<string, Array<{ localPin: string; net: string }>>();

  let totalAreaMm2 = 0;
  let maxCompW = 4;
  let maxCompH = 4;

  for (const netComp of elaboration.netlist.components) {
    const elabComp = elabByName.get(netComp.name) ?? {
      refDes: netComp.name,
      typeName: "Unknown",
      pins: netComp.pins,
      properties: {},
    };
    const existingBom = elaboration.bom[netComp.name];
    const footprint = inferFootprintName(elabComp, netComp, existingBom);
    const template = resolveFootprintTemplate(footprint, netComp.pins.length);

    enrichedBom[netComp.name] = {
      ...(existingBom ?? { refDes: netComp.name }),
      refDes: netComp.name,
      footprint,
      bodySizeMm: template.bodySizeMm,
    };

    totalAreaMm2 += template.bodySizeMm[0] * template.bodySizeMm[1];
    maxCompW = Math.max(maxCompW, template.bodySizeMm[0]);
    maxCompH = Math.max(maxCompH, template.bodySizeMm[1]);

    preparedComponents.push({
      ...netComp,
      placement: {
        footprint,
        layer: "TopCopper",
        x: 0,
        y: 0,
        angle: 0,
      },
    });

    const padIndices = mapPinsToPadIndices(netComp.pins, template.pads.length);
    const pinByPadIndex = new Map<number, string>();
    for (let i = 0; i < netComp.pins.length; i++) {
      pinByPadIndex.set(padIndices[i]!, netComp.pins[i]!);
    }

    const padPinEntries: Array<{ localPin: string; net: string }> = [];
    for (let padIdx = 0; padIdx < template.pads.length; padIdx++) {
      const pt = template.pads[padIdx]!;
      const localPin = pinByPadIndex.get(padIdx);
      const net = localPin ? (elaboration.pinNetMap.get(`${netComp.name}.${localPin}`) ?? "") : "";
      padPinEntries.push({
        localPin: localPin ?? String(padIdx + 1),
        net,
      });

      localPads.push({
        center: [pt.x, pt.y],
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

  const edgeMarginMm = options?.edgeMarginMm ?? 2.0;
  const scaledSide = Math.sqrt(Math.max(1, totalAreaMm2) * 5.5);
  const boardWidthMm =
    options?.boardWidthMm ?? Math.max(30, Math.ceil(maxCompW + 2 * edgeMarginMm + 4), Math.ceil(scaledSide * 1.12));
  const boardHeightMm =
    options?.boardHeightMm ?? Math.max(25, Math.ceil(maxCompH + 2 * edgeMarginMm + 4), Math.ceil(scaledSide * 0.9));

  const outline: BoardOutline = {
    vertices: [
      [0, 0],
      [boardWidthMm, 0],
      [boardWidthMm, boardHeightMm],
      [0, boardHeightMm],
    ],
  };

  const preparedNetlist = {
    ...elaboration.netlist,
    components: preparedComponents,
  };

  const autoplaceOpts: AutoplaceOptions = {
    edgeMarginMm,
    componentClearanceMm: Math.max(1.0, options?.clearanceMm ?? 1.0),
    ...(options?.seed !== undefined ? { seed: options.seed } : {}),
  };

  const placementReport = autoplacePcbLayout(
    {
      netlist: preparedNetlist,
      outline,
      bom: enrichedBom,
      existingPads: localPads,
    },
    autoplaceOpts,
  );

  let layout: PCBLayout = {
    ...placementReport.layout,
    outline: placementReport.layout.outline ?? outline,
    stackup:
      placementReport.layout.stackup && placementReport.layout.stackup.length > 0
        ? placementReport.layout.stackup
        : DEFAULT_TWO_LAYER_STACKUP,
    bom: placementReport.layout.bom ?? enrichedBom,
  };

  let routeReport: AutorouteReport | undefined;
  if (options?.autoroute !== false) {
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
    elaboration,
    placementReport,
    ...(routeReport !== undefined ? { routeReport } : {}),
    drcReport,
  };
}
