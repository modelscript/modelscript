// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  encodeGdsiiBinary,
  gdsiiToDieShotPng,
  lintGdsii,
  type GdsiiDiagnostic,
  type GdsiiDieStyle,
  type GdsiiElement,
  type GdsiiLibrary,
  type GdsiiStructure,
} from "@modelscript/gdsii";
import { verifySynthesisEquivalence, type LecResult } from "../formal/lec.js";
import {
  detectRtlLanguage,
  synthesizeVerilogToGateNetlist,
  synthesizeVhdlToGateNetlist,
  type MappedGateNetlist,
} from "../synth/synthesize.js";
import { routePlacedDesign, type RoutingResult } from "./cts-route.js";
import { placeGateNetlist, type PlacementResult } from "./floorplan-place.js";
import { CLEANROOM_STDCELLS } from "./stdcells.js";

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
  diePng?: Uint8Array | undefined;
}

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
  };
  const { aig, netlist } =
    lang === "vhdl"
      ? synthesizeVhdlToGateNetlist(rtlSource, options?.topModule, synthOpts)
      : synthesizeVerilogToGateNetlist(rtlSource, synthOpts);
  const lec = options?.verifyLec !== false ? verifySynthesisEquivalence(aig, netlist) : null;
  const placement = placeGateNetlist(netlist, {
    utilization: options?.utilization,
    aspectRatio: options?.aspectRatio,
    placerMode: options?.placerMode,
  });
  const routing = routePlacedDesign(placement);

  // Assemble hierarchical GDSII library with used standard cells + IO_PAD + TOP
  const usedCellMacros = new Map<string, GdsiiStructure>();
  usedCellMacros.set("IO_PAD", CLEANROOM_STDCELLS.IO_PAD.structure);
  for (const c of placement.cells) {
    usedCellMacros.set(c.macro.name, c.macro.structure);
  }
  if (placement.fillers.length > 0) {
    usedCellMacros.set("FILL_X1", CLEANROOM_STDCELLS.FILL_X1.structure);
  }

  const topElements: GdsiiElement[] = [];

  // 1. Seal ring around die perimeter (Metal4)
  const srMargin = 1000;
  topElements.push({
    kind: "path",
    layer: 11,
    datatype: 0,
    pathtype: 2,
    width: 600,
    xy: [
      { x: srMargin, y: srMargin },
      { x: placement.dieWidthDb - srMargin, y: srMargin },
      { x: placement.dieWidthDb - srMargin, y: placement.dieHeightDb - srMargin },
      { x: srMargin, y: placement.dieHeightDb - srMargin },
      { x: srMargin, y: srMargin },
    ],
  });

  // 2. Vertical VDD/GND Metal3 power straps across core
  const numStraps = Math.max(2, Math.floor(placement.coreWidthDb / 16000) + 1);
  for (let s = 0; s < numStraps; s++) {
    const sx = Math.round(placement.coreX0Db + (s / Math.max(1, numStraps - 1)) * placement.coreWidthDb);
    topElements.push({
      kind: "path",
      layer: 9,
      datatype: 0,
      pathtype: 2,
      width: 400,
      xy: [
        { x: sx, y: placement.coreY0Db },
        { x: sx, y: placement.coreY0Db + placement.coreHeightDb },
      ],
    });
  }

  // 3. Standard-cell SREF instances & fillers
  for (const cell of placement.cells) {
    topElements.push({
      kind: "sref",
      sname: cell.macro.name,
      strans: cell.reflectX ? { reflectX: true } : undefined,
      xy: { x: cell.xDb, y: cell.yDb },
    });
  }
  for (const filler of placement.fillers) {
    topElements.push({
      kind: "sref",
      sname: "FILL_X1",
      strans: filler.reflectX ? { reflectX: true } : undefined,
      xy: { x: filler.xDb, y: filler.yDb },
    });
  }

  // 4. Perimeter IO Pads + pin labels
  for (const io of placement.ioPins) {
    topElements.push({
      kind: "sref",
      sname: "IO_PAD",
      xy: { x: io.padXDb, y: io.padYDb },
    });
    topElements.push({
      kind: "text",
      layer: 12,
      texttype: 0,
      xy: { x: io.padXDb + 3000, y: io.padYDb + 3000 },
      string: io.name,
    });
  }

  // 5. Routed metal PATHs & VIA cuts
  for (const wire of routing.wires) {
    if (wire.points.length < 2) continue;
    topElements.push({
      kind: "path",
      layer: wire.layer,
      datatype: 0,
      pathtype: 2,
      width: wire.widthDb,
      xy: wire.points,
    });
  }
  for (const via of routing.vias) {
    topElements.push(viaCutBoundary(via.viaLayer, via.xDb, via.yDb, 100));
  }

  const library: GdsiiLibrary = {
    version: 600,
    name: netlist.moduleName.slice(0, 32),
    units: { dbUnitInUserUnits: 1e-3, dbUnitInMeters: 1e-9 },
    structures: [...usedCellMacros.values(), { name: netlist.moduleName || "TOP", elements: topElements }],
  };

  const gdsBytes = encodeGdsiiBinary(library);
  const drcDiagnostics = lintGdsii(library);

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
    diePng,
  };
}
