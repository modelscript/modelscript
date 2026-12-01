// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  encodeGdsiiBinary,
  gdsiiToDieShotPng,
  lintGdsii,
  type GdsiiDiagnostic,
  type GdsiiDieStyle,
  type GdsiiElement,
  type GdsiiLayerDrcRule,
  type GdsiiLibrary,
  type GdsiiStructure,
} from "@modelscript/gdsii";
import { verifySynthesisEquivalence, type LecResult } from "../formal/lec.js";
import { TileIncrementalDrcEngine } from "../incremental/incremental-drc-3d.js";
import {
  detectRtlLanguage,
  synthesizeVerilogToGateNetlist,
  synthesizeVhdlToGateNetlist,
  type MappedGateNetlist,
  type SynthesisDiagnostic,
} from "../synth/synthesize.js";
import { routePlacedDesign, type RoutingResult } from "./cts-route.js";
import {
  placeGateNetlist,
  type IoPinConstraint,
  type PlacementRegion,
  type PlacementResult,
} from "./floorplan-place.js";
import { CLEANROOM_STDCELLS, type StdCellMacro } from "./stdcells.js";

export { CLEANROOM_DRC_RULES } from "./stdcells.js";

export interface TapeoutOptions {
  /** Source RTL language; auto-detected when omitted. */
  language?: "verilog" | "vhdl" | undefined;
  /** Optional top module name when multiple modules or extra files are provided. */
  topModule?: string | undefined;
  /** Additional Verilog/VHDL source strings for hierarchical multi-file synthesis. */
  extraSources?: readonly string[] | undefined;
  /** Standard-cell global placement solver (default: "auto" -> electrostatic when cells > 200). */
  placerMode?: "force" | "electrostatic" | "auto" | undefined;
  /** Target core row utilization [0.2..0.9] (default: 0.65). */
  utilization?: number | undefined;
  /** Target core aspect ratio width/height (default: 1.0). */
  aspectRatio?: number | undefined;
  /** Enable automatic decode `PLA_ROM` hard-macro inference from `casex` tables (default: true). */
  inferPla?: boolean | undefined;
  /** Enable automatic hierarchical floorplan regions & bit-slice alignment (default: true). */
  structuredFloorplan?: boolean | undefined;
  /** Explicit normalized placement regions overriding auto-derived floorplan zones. */
  regions?: readonly PlacementRegion[] | undefined;
  /** Align vector datapath cells by bit index into vertical columns (default: true when structured). */
  bitSliceAlignment?: boolean | undefined;
  /** Group multi-bit IO buses contiguously around the pad ring (default: true). */
  busGroupedIo?: boolean | undefined;
  /** Optional per-port or per-bus-root IO edge assignment constraints. */
  ioPinConstraints?: Record<string, IoPinConstraint> | undefined;
  /** Route multi-bit bus nets contiguously in bit order for parallel river-routing (default: true). */
  busBundledRouting?: boolean | undefined;
  /** Layer-stack / power-grid profile: `"modern"` (4-metal M1-M4 + dense straps) or `"classic"` (low-M4 clutter). */
  techProfile?: "modern" | "classic" | undefined;
  /** Run CDCL SAT Logic Equivalence Checking after synthesis (default: true). */
  verifyLec?: boolean | undefined;
  /** Render a photorealistic die-shot PNG alongside binary GDSII (default: false). */
  renderPng?: boolean | undefined;
  /** Die-shot optical style when `renderPng` is true (default: "optical-microscope"). */
  dieStyle?: GdsiiDieStyle | undefined;
  /** Die-shot resolution in pixels (default: 1024). */
  dieImageSize?: number | undefined;
}

export interface TapeoutResult {
  moduleName: string;
  netlist: MappedGateNetlist;
  lec: LecResult | null;
  placement: PlacementResult;
  routing: RoutingResult;
  library: GdsiiLibrary;
  gdsBytes: Uint8Array;
  drcDiagnostics: GdsiiDiagnostic[];
  synthesisDiagnostics: SynthesisDiagnostic[];
  diePng?: Uint8Array | undefined;
}

const cachedWireElement = new WeakMap<RoutingResult["wires"][number], GdsiiElement>();
const cachedViaElement = new WeakMap<RoutingResult["vias"][number], GdsiiElement>();

function viaCutBoundary(layer: number, cx: number, cy: number, half = 100): GdsiiElement {
  return {
    kind: "boundary",
    layer,
    datatype: 0,
    xy: [
      { x: cx - half, y: cy - half },
      { x: cx + half, y: cy - half },
      { x: cx + half, y: cy + half },
      { x: cx - half, y: cy + half },
      { x: cx - half, y: cy - half },
    ],
  };
}

export interface AssembleTapeoutOptions {
  /** Override standard-cell GDSII macros (for example streamed from a foundry `.msgds` PDK). */
  cellMacros?: Partial<Record<string, StdCellMacro>> | undefined;
  /** Override filler GDSII structure name (default: `"FILL_X1"`). */
  fillerName?: string | undefined;
  /** Override IO pad GDSII structure name (default: `"IO_PAD"`). */
  ioPadName?: string | undefined;
  /** Database unit in meters (default: 1e-9 = 1 nm). */
  dbUnitInMeters?: number | undefined;
  /** Custom geometric DRC rules (defaults to `CLEANROOM_DRC_RULES`). */
  drcRules?: GdsiiLayerDrcRule[] | undefined;
  /** Synthesis diagnostics propagated from RTL elaboration. */
  synthesisDiagnostics?: SynthesisDiagnostic[] | undefined;
  /** Optional precomputed DRC diagnostics (e.g., from tile-incremental DRC engine). */
  precomputedDrcDiagnostics?: GdsiiDiagnostic[] | undefined;
  /** Layer-stack / power-grid profile: `"modern"` or `"classic"` (perimeter straps only). */
  techProfile?: "modern" | "classic" | undefined;
  renderPng?: boolean | undefined;
  dieStyle?: GdsiiDieStyle | undefined;
  dieImageSize?: number | undefined;
}

/**
 * Assembles the hierarchical GDSII library, binary `.gds` bytes, DRC diagnostics,
 * and optional die-shot PNG from pre-placed and routed design data.
 */
export function assembleTapeoutFromPlacement(
  netlist: MappedGateNetlist,
  lec: LecResult | null,
  placement: PlacementResult,
  routing: RoutingResult,
  options?: AssembleTapeoutOptions,
): TapeoutResult {
  const fillerName = options?.fillerName ?? "FILL_X1";
  const ioPadName = options?.ioPadName ?? "IO_PAD";

  const usedCellMacros = new Map<string, GdsiiStructure>();
  const ioPadStruct = options?.cellMacros?.[ioPadName]?.structure ?? CLEANROOM_STDCELLS.IO_PAD.structure;
  usedCellMacros.set(ioPadName, ioPadStruct);
  for (const c of placement.cells) {
    usedCellMacros.set(c.macro.name, options?.cellMacros?.[c.macro.name]?.structure ?? c.macro.structure);
  }
  if (placement.fillers.length > 0) {
    const fillerStruct = options?.cellMacros?.[fillerName]?.structure ?? CLEANROOM_STDCELLS.FILL_X1.structure;
    usedCellMacros.set(fillerName, fillerStruct);
  }

  const topElements: GdsiiElement[] = [];

  // 1. Seal ring around die perimeter (Metal4, 4 clean 2-point orthogonal segments)
  const srMargin = 1000;
  const srX0 = srMargin;
  const srX1 = placement.dieWidthDb - srMargin;
  const srY0 = srMargin;
  const srY1 = placement.dieHeightDb - srMargin;
  const sealRingSegments: ReadonlyArray<[{ x: number; y: number }, { x: number; y: number }]> = [
    [
      { x: srX0, y: srY0 },
      { x: srX1, y: srY0 },
    ],
    [
      { x: srX1, y: srY0 },
      { x: srX1, y: srY1 },
    ],
    [
      { x: srX1, y: srY1 },
      { x: srX0, y: srY1 },
    ],
    [
      { x: srX0, y: srY1 },
      { x: srX0, y: srY0 },
    ],
  ];
  for (const [p0, p1] of sealRingSegments) {
    topElements.push({
      kind: "path",
      layer: 11,
      datatype: 0,
      pathtype: 2,
      width: 600,
      xy: [p0, p1],
    });
  }

  // 2. Sparse vertical VDD/GND Metal4 power straps across core (aligned to reserved M4 track columns).
  // In `"classic"` tech profile, emit only the two perimeter rails so PLA & bit-sliced datapath remain unobstructed.
  const numStraps = options?.techProfile === "classic" ? 2 : Math.max(2, Math.floor(placement.coreWidthDb / 24000) + 1);
  for (let s = 0; s < numStraps; s++) {
    const rawSx = Math.round(placement.coreX0Db + (s / Math.max(1, numStraps - 1)) * placement.coreWidthDb);
    const sx = Math.round(rawSx / 400) * 400;
    topElements.push({
      kind: "path",
      layer: 11,
      datatype: 0,
      pathtype: 2,
      width: 400,
      xy: [
        { x: sx, y: placement.coreY0Db },
        { x: sx, y: placement.coreY0Db + placement.coreHeightDb },
      ],
    });
  }

  // 3. Perimeter IO Pads + pin labels
  for (const io of placement.ioPins) {
    topElements.push({
      kind: "sref",
      sname: ioPadName,
      xy: { x: io.padXDb, y: io.padYDb },
    });
    topElements.push({
      kind: "text",
      layer: 12,
      texttype: 0,
      xy: { x: io.padXDb + 3000, y: io.padYDb + 3000 },
      string: io.name,
    });
    topElements.push({
      kind: "text",
      layer: 7,
      texttype: 0,
      xy: { x: io.xDb, y: io.yDb },
      string: io.name,
    });
  }

  // 4. Routed metal PATHs & VIA cuts (emitted before dense cell SREFs so capped 3D extraction preserves global routing)
  for (let wi = 0; wi < routing.wires.length; wi++) {
    const wire = routing.wires[wi]!;
    if (wire.points.length < 2) continue;
    let el = cachedWireElement.get(wire);
    if (!el) {
      el = {
        kind: "path",
        layer: wire.layer,
        datatype: 0,
        pathtype: 2,
        width: wire.widthDb,
        xy: wire.points,
      };
      cachedWireElement.set(wire, el);
    }
    topElements.push(el);
  }
  for (let vi = 0; vi < routing.vias.length; vi++) {
    const via = routing.vias[vi]!;
    let el = cachedViaElement.get(via);
    if (!el) {
      el = viaCutBoundary(via.viaLayer, via.xDb, via.yDb, 100);
      cachedViaElement.set(via, el);
    }
    topElements.push(el);
  }

  // 5. Standard-cell SREF instances & fillers
  for (const cell of placement.cells) {
    topElements.push({
      kind: "sref",
      sname: cell.macro.name,
      strans: cell.reflectX ? { reflectX: true } : undefined,
      xy: { x: cell.xDb, y: cell.yDb },
    });
  }
  // Emit contiguous filler runs as compact AREF structures (10x smaller GDSII & faster 3D)
  const fillers = placement.fillers;
  if (fillers.length > 0) {
    const fillerMacro = options?.cellMacros?.[fillerName] ?? CLEANROOM_STDCELLS.FILL_X1;
    const stepX = Math.max(10, fillerMacro.widthDb);
    const stepY = Math.max(100, fillerMacro.heightDb);
    let i = 0;
    while (i < fillers.length) {
      const f0 = fillers[i]!;
      let runLen = 1;
      while (i + runLen < fillers.length) {
        const fn = fillers[i + runLen]!;
        if (fn.yDb === f0.yDb && fn.reflectX === f0.reflectX && fn.xDb === f0.xDb + runLen * stepX) {
          runLen++;
        } else {
          break;
        }
      }
      if (runLen >= 2) {
        topElements.push({
          kind: "aref",
          sname: fillerName,
          strans: f0.reflectX ? { reflectX: true } : undefined,
          columns: runLen,
          rows: 1,
          xy: [
            { x: f0.xDb, y: f0.yDb },
            { x: f0.xDb + runLen * stepX, y: f0.yDb },
            { x: f0.xDb, y: f0.yDb + stepY },
          ],
        });
      } else {
        topElements.push({
          kind: "sref",
          sname: fillerName,
          strans: f0.reflectX ? { reflectX: true } : undefined,
          xy: { x: f0.xDb, y: f0.yDb },
        });
      }
      i += runLen;
    }
  }

  const dbUnitInMeters = options?.dbUnitInMeters ?? 1e-9;
  const library: GdsiiLibrary = {
    version: 600,
    name: netlist.moduleName.slice(0, 32),
    units: { dbUnitInUserUnits: dbUnitInMeters * 1e6, dbUnitInMeters },
    structures: [...usedCellMacros.values(), { name: netlist.moduleName || "TOP", elements: topElements }],
  };

  const gdsBytes = encodeGdsiiBinary(library);
  const drcDiagnostics =
    options?.precomputedDrcDiagnostics && !options?.drcRules
      ? options.precomputedDrcDiagnostics
      : !options?.drcRules
        ? new TileIncrementalDrcEngine().checkIncremental(placement, routing, {
            cellMacros: options?.cellMacros,
            fillerName,
            ioPadName,
          }).diagnostics
        : lintGdsii(library, {
            drcRules: options.drcRules,
          });

  let diePng: Uint8Array | undefined;
  if (options?.renderPng) {
    const imgSize = options.dieImageSize ?? 1024;
    diePng = gdsiiToDieShotPng(library, {
      width: imgSize,
      height: imgSize,
      style: options.dieStyle ?? "optical-microscope",
    });
  }

  return {
    moduleName: netlist.moduleName,
    netlist,
    lec,
    placement,
    routing,
    library,
    gdsBytes,
    drcDiagnostics,
    synthesisDiagnostics: options?.synthesisDiagnostics ? [...options.synthesisDiagnostics] : [],
    diePng,
  };
}

/**
 * Executes the complete cleanroom RTL-to-GDSII tapeout pipeline on Verilog or VHDL RTL:
 * Elaborate & AIG Synthesize -> SAT LEC -> Floorplan & Place -> CTS & M1-M4 Route ->
 * Binary GDSII Assembly -> Geometric DRC -> Optional Die-Shot PNG.
 */
export function runRtlToGdsiiTapeout(rtlSource: string, options?: TapeoutOptions): TapeoutResult {
  const lang = options?.language ?? detectRtlLanguage(rtlSource);
  const synthOpts = {
    topModule: options?.topModule,
    extraSources: options?.extraSources,
    inferPla: options?.inferPla,
  };
  const synthRes =
    lang === "vhdl"
      ? synthesizeVhdlToGateNetlist(rtlSource, options?.topModule, synthOpts)
      : synthesizeVerilogToGateNetlist(rtlSource, synthOpts);
  const { aig, netlist } = synthRes;
  const synthesisDiagnostics = (synthRes as { diagnostics?: SynthesisDiagnostic[] }).diagnostics ?? [];
  const lec = options?.verifyLec !== false ? verifySynthesisEquivalence(aig, netlist) : null;
  const placement = placeGateNetlist(netlist, {
    utilization: options?.utilization,
    aspectRatio: options?.aspectRatio,
    placerMode: options?.placerMode,
    structuredFloorplan: options?.structuredFloorplan,
    regions: options?.regions,
    bitSliceAlignment: options?.bitSliceAlignment,
    busGroupedIo: options?.busGroupedIo,
    ioPinConstraints: options?.ioPinConstraints,
  });
  const routing = routePlacedDesign(placement, {
    busBundledRouting: options?.busBundledRouting,
    techProfile: options?.techProfile,
  });
  return assembleTapeoutFromPlacement(netlist, lec, placement, routing, {
    synthesisDiagnostics,
    techProfile: options?.techProfile,
    renderPng: options?.renderPng,
    dieStyle: options?.dieStyle,
    dieImageSize: options?.dieImageSize,
  });
}
