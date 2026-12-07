// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/zener — Code-to-PCB Compilation Pipeline.
 *
 * Compiles Zener (`.zen`) Starlark hardware descriptions into a placed,
 * autorouted, and DRC-verified `@modelscript/eda` `PCBLayout`.
 */

import {
  DEFAULT_DESIGN_RULES,
  autoplacePcbLayout,
  autoroutePcbLayout,
  runDRC,
  type AutoplaceOptions,
  type AutoplaceResult,
  type AutorouteOptions,
  type AutorouteReport,
  type BoardOutline,
  type DRCPad,
  type DRCResult,
  type LayerStackup,
  type NetlistComponent,
  type PCBLayout,
  type PadDefinition,
} from "@modelscript/eda/ecad";
import { evaluateZener, type ZenerEvalOptions } from "./evaluator.js";
import type { ZenerComponent, ZenerElaborationResult } from "./types.js";

export interface ZenerPcbCompileOptions extends ZenerEvalOptions {
  boardWidthMm?: number | undefined;
  boardHeightMm?: number | undefined;
  edgeMarginMm?: number | undefined;
  autoroute?: boolean | undefined;
  autorouteOptions?: Partial<AutorouteOptions> | undefined;
  clearanceMm?: number | undefined;
  seed?: number | undefined;
}

export interface ZenerPcbCompileResult {
  layout: PCBLayout;
  elaboration: ZenerElaborationResult;
  placementReport: AutoplaceResult;
  routeReport?: AutorouteReport | undefined;
  drcReport: DRCResult;
}

interface PadTemplate {
  x: number;
  y: number;
  width: number;
  height: number;
  shape: PadDefinition["shape"];
  drill: number;
  layer: string;
  layers?: string[] | undefined;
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
      width: 0.5,
      height: 0.78,
      shape: "roundrect",
      drill: 0,
      layer: "TopCopper",
    });
  }
  return { name, bodySizeMm: [bodyW, bodyH], pads };
}

function resolveFootprintTemplate(comp: ZenerComponent): FootprintTemplate {
  const fp = comp.footprint.toUpperCase();
  const n = Math.max(1, comp.pins.length);
  if (fp.includes("0402")) return twoPinSmd(comp.footprint, 1.1, 0.5, 0.55, 1.8, 1.0);
  if (fp.includes("0603")) return twoPinSmd(comp.footprint, 1.6, 0.8, 0.9, 2.6, 1.4);
  if (fp.includes("0805")) return twoPinSmd(comp.footprint, 2.0, 1.0, 1.3, 3.2, 1.8);
  if (fp.includes("1206")) return twoPinSmd(comp.footprint, 3.2, 1.2, 1.7, 4.6, 2.2);
  if (fp.includes("SOT-23")) {
    return {
      name: comp.footprint,
      bodySizeMm: [3.2, 3.3],
      pads: [
        { x: -0.95, y: 1.1, width: 0.6, height: 0.85, shape: "roundrect", drill: 0, layer: "TopCopper" },
        { x: 0.95, y: 1.1, width: 0.6, height: 0.85, shape: "roundrect", drill: 0, layer: "TopCopper" },
        { x: 0, y: -1.1, width: 0.6, height: 0.85, shape: "roundrect", drill: 0, layer: "TopCopper" },
      ],
    };
  }
  if (n <= 2) return twoPinSmd(comp.footprint || "0603", 1.6, 0.8, 0.9, 2.6, 1.4);
  return dualRowSmd(comp.footprint || `SOIC-${Math.max(8, n)}`, Math.max(4, n), 1.27, 2.8, Math.max(5.4, n * 0.7), 7.2);
}

/**
 * Compiles Zener (`.zen`) Starlark hardware code into a placed, autorouted,
 * and DRC-verified `@modelscript/eda` `PCBLayout`.
 */
export function compileZenerToPcb(source: string, options?: ZenerPcbCompileOptions): ZenerPcbCompileResult {
  const elaboration = evaluateZener(source, options);
  const localPads: PadDefinition[] = [];
  const preparedComponents: NetlistComponent[] = [];
  const compPinInfo = new Map<string, Array<{ localPin: string; net: string }>>();

  let totalAreaMm2 = 0;
  let maxCompW = 8;
  let maxCompH = 8;

  for (const comp of elaboration.components) {
    const template = resolveFootprintTemplate(comp);
    const [w, h] = template.bodySizeMm;
    totalAreaMm2 += w * h;
    maxCompW = Math.max(maxCompW, w);
    maxCompH = Math.max(maxCompH, h);

    preparedComponents.push({
      name: comp.refDes,
      pins: [...comp.pins],
      placement: {
        footprint: comp.footprint || null,
        layer: "TopCopper",
        x: 0,
        y: 0,
        angle: 0,
      },
    });

    const entries: Array<{ localPin: string; net: string }> = [];
    for (let padIdx = 0; padIdx < template.pads.length; padIdx++) {
      const pt = template.pads[padIdx]!;
      const localPin = comp.pins[padIdx];
      const net = localPin ? (comp.connections[localPin] ?? "") : "";
      entries.push({ localPin: localPin ?? String(padIdx + 1), net });
      localPads.push({
        center: [pt.x, pt.y],
        shape: pt.shape,
        width: pt.width,
        height: pt.height,
        drill: pt.drill,
        layer: pt.layer,
        ...(pt.layers ? { layers: pt.layers } : {}),
        net,
        component: comp.refDes,
      });
    }
    compPinInfo.set(comp.refDes, entries);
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

  const autoplaceOpts: AutoplaceOptions = {
    edgeMarginMm,
    componentClearanceMm: Math.max(1.0, options?.clearanceMm ?? 1.0),
    ...(options?.seed !== undefined ? { seed: options.seed } : {}),
  };

  const placementReport = autoplacePcbLayout(
    {
      netlist: { ...elaboration.netlist, components: preparedComponents },
      outline,
      bom: elaboration.bom,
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
    bom: placementReport.layout.bom ?? elaboration.bom,
  };

  let routeReport: AutorouteReport | undefined;
  if (options?.autoroute !== false) {
    const effectiveClr =
      options?.autorouteOptions?.clearanceMm ?? Math.max(0.28, (options?.clearanceMm ?? 0.15) + 0.13);
    const routed = autoroutePcbLayout(layout, {
      gridStepMm: 0.1,
      maxIterations: 32,
      trackWidthMm: 0.15,
      viaDiameterMm: 0.5,
      viaDrillMm: 0.25,
      clearanceMm: effectiveClr,
      ...options?.autorouteOptions,
    });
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

  const drcPads: DRCPad[] = layout.pads.map((p, idx) => {
    const entries = compPinInfo.get(p.component ?? "");
    let localPin = String(idx + 1);
    if (entries) {
      const sameCompIdx = layout.pads.slice(0, idx).filter((q) => q.component === p.component).length;
      localPin = entries[sameCompIdx]?.localPin ?? localPin;
    }
    return {
      center: { x: p.center[0], y: p.center[1] },
      width: p.width,
      height: p.height,
      shape: p.shape,
      layer: p.layer,
      netId: p.net ?? "",
      component: p.component ?? "",
      pinName: p.component ? `${p.component}.${localPin}` : localPin,
      selected: false,
    };
  });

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
    pads: drcPads,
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
