// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RS-274X Gerber and Excellon Drill Export.
 *
 * Generates standard manufacturing files from PCB layout data:
 *   - Gerber (RS-274X) for copper layers, silkscreen, solder mask
 *   - Excellon for drill files (vias, through-hole pads)
 *
 * Each layer produces a separate file matching standard Gerber conventions.
 *
 * Reference: IPC-D-356, RS-274X specification.
 */

import type { NetlistComponent, NetlistGraph } from "./netlist.js";

// ── Public types ──

/** PCB trace segment for Gerber export. */
export interface TraceSegment {
  /** Start point [x, y] in mm. */
  start: [number, number];
  /** End point [x, y] in mm. */
  end: [number, number];
  /** Trace width in mm. */
  width: number;
  /** Layer name (e.g., "TopCopper"). */
  layer: string;
  /** Net name. */
  net: string;
}

/** PCB pad for Gerber export. */
export interface PadDefinition {
  /** Center position [x, y] in mm. */
  center: [number, number];
  /** Pad shape. */
  shape: "circle" | "rect" | "oval" | "roundrect";
  /** Pad width in mm. */
  width: number;
  /** Pad height in mm. */
  height: number;
  /** Optional pad rotation in degrees (board-global). */
  rotation?: number;
  /** Drill diameter (0 = SMD). */
  drill: number;
  /** Optional slotted/oval drill width in mm. */
  drillWidth?: number;
  /** Optional slotted/oval drill height in mm. */
  drillHeight?: number;
  /** Optional routed slot total length in mm (for `G85` slotted drill). */
  slotLength?: number;
  /** Optional routed slot orientation angle in degrees. */
  slotAngle?: number;
  /** Optional corner chamfer/roundness ratio (0..0.5). */
  chamferRatio?: number;
  /** Whether a drilled pad is plated (false = np_thru_hole; default true). */
  plated?: boolean;
  /** Layer name. */
  layer: string;
  /** Optional full list of canonical layer names for the pad (e.g. ["TopCopper", "BottomCopper"] or ["*.Cu"]). */
  layers?: string[];
  /** Net name. */
  net: string;
  /** Component name. */
  component: string;
}

/** Via definition for Gerber/Excellon export. */
export interface ViaDefinition {
  /** Position [x, y] in mm. */
  center: [number, number];
  /** Drill diameter in mm. */
  drill: number;
  /** Annular ring width in mm. */
  annularRing: number;
  /** Optional start/end layer span (canonical layer names). */
  layers?: [string, string];
  /** Net name. */
  net: string;
}

/** Board outline polygon. */
export interface BoardOutline {
  /** Polygon vertices [[x1,y1], [x2,y2], ...] in mm. */
  vertices: [number, number][];
  /** Optional interior cutout / routed slot loops [[x1,y1], ...][] in mm. */
  holes?: [number, number][][];
}

/** Layer stackup entry (copper, dielectric, mask, silkscreen). */
export interface LayerStackup {
  /** Layer name (e.g., "TopCopper", "CoreDielectric"). */
  name: string;
  /** IPC-2581 / standard layer function. */
  type: "CONDUCTOR" | "DIELECTRIC" | "SOLDERMASK" | "SILKSCREEN" | "PASTEMASK" | "DRILL" | "OTHER";
  /** 1-based physical stackup order from top to bottom. */
  sequence: number;
  /** Board side when applicable. */
  side?: "TOP" | "BOTTOM" | "INTERNAL" | "ALL";
  /** Physical layer thickness in mm. */
  thicknessMm?: number;
  /** Substrate or conductor material (e.g., "FR4", "Copper"). */
  material?: string;
  /** Relative permittivity (Er) for dielectric layers. */
  dielectricConstant?: number;
  /** Dissipation factor (tan delta) for dielectric layers. */
  lossTangent?: number;
}

/** Curved copper trace arc segment. */
export interface TraceArc {
  /** Start point [x, y] in mm. */
  start: [number, number];
  /** Midpoint [x, y] on the arc in mm. */
  mid: [number, number];
  /** End point [x, y] in mm. */
  end: [number, number];
  /** Trace width in mm. */
  width: number;
  /** Layer name. */
  layer: string;
  /** Net name. */
  net: string;
}

/** Copper pour / plane zone polygon. */
export interface CopperZone {
  /** Net name connected to this pour. */
  net: string;
  /** Layer name. */
  layer: string;
  /** Polygon outline vertices [[x, y], ...] in mm. */
  vertices: [number, number][];
  /** Pre-filled poured copper polygons from CAD (e.g. KiCad filled_polygon). */
  filledPolygons?: [number, number][][];
  /** Copper clearance in mm. */
  clearance?: number;
}

/** Keepout / rule-area polygon. */
export interface KeepoutRegion {
  /** Layer name (or "ALL"). */
  layer: string;
  /** Polygon outline vertices [[x, y], ...] in mm. */
  vertices: [number, number][];
  noTracks?: boolean;
  noVias?: boolean;
  noCopperPour?: boolean;
  noComponents?: boolean;
}

export interface PcbModel3dSpec {
  path: string;
  offsetMm: [number, number, number];
  scale: [number, number, number];
  rotateDeg: [number, number, number];
}

/** Bill-of-materials metadata for a placed component. */
export interface BomEntry {
  refDes: string;
  value?: string;
  mpn?: string;
  footprint?: string;
  /** Physical body/courtyard extents [widthMm, heightMm] in footprint-local XY. */
  bodySizeMm?: [number, number];
  /** Closed F.Fab / B.Fab silhouette polygon in board XY (mm), if present. */
  fabPolygon?: [number, number][];
  /** Declared KiCad (model ...) 3D CAD assets & transforms from footprint. */
  models3d?: PcbModel3dSpec[];
  dnp?: boolean;
}

export interface PcbGraphicLine {
  start: [number, number];
  end: [number, number];
  width: number;
  layer: string;
}

export interface PcbGraphicPoly {
  vertices: [number, number][];
  layer: string;
  filled: boolean;
}

export interface PcbGraphicText {
  text: string;
  at: [number, number];
  rotation?: number;
  charHeightMm: number;
  strokeWidthMm: number;
  layer: string;
  mirrored?: boolean;
  justify?: "left" | "center" | "right";
}

/** Complete PCB layout data for import, analysis, and manufacturing export. */
export interface PCBLayout {
  traces: TraceSegment[];
  pads: PadDefinition[];
  vias: ViaDefinition[];
  outline: BoardOutline | null;
  netlist: NetlistGraph;
  /** Optional physical layer stackup (for impedance, SI/PI, and round-trip fidelity). */
  stackup?: LayerStackup[];
  /** Optional curved trace arcs. */
  arcs?: TraceArc[];
  /** Optional copper pour zones / planes. */
  zones?: CopperZone[];
  /** Optional routing/placement keepout regions. */
  keepouts?: KeepoutRegion[];
  /** Optional BOM metadata keyed by reference designator. */
  bom?: Record<string, BomEntry>;
  /** Optional silkscreen / solder-mask graphic strokes (e.g. F.SilkS, F.Mask). */
  graphicLines?: PcbGraphicLine[];
  /** Optional silkscreen / solder-mask graphic polygons (e.g. F.Mask bare-copper openings). */
  graphicPolys?: PcbGraphicPoly[];
  /** Optional silkscreen / solder-mask text strings (e.g. gr_text, visible fp_text). */
  graphicTexts?: PcbGraphicText[];
  /** Optional copper layer names to emit with negative polarity (`%LPC*%` / `%LPD*%`). */
  negativePlaneLayers?: string[];
  /** Emit Gerber X2 attributes (`%TF`, `%TA`, `%TO`). Default true. */
  gerberX2?: boolean;
}

/** Generated manufacturing file. */
export interface ManufacturingFile {
  filename: string;
  content: string;
  layer: string;
}

// ── Gerber RS-274X generation ──

const MM_TO_GERBER = 1e6; // Gerber uses 6 decimal places in mm mode

/**
 * Generate all manufacturing files from a PCB layout.
 */
export function generateManufacturingFiles(layout: PCBLayout): ManufacturingFile[] {
  const files: ManufacturingFile[] = [];
  const x2 = layout.gerberX2 !== false;
  const negativeSet = new Set(layout.negativePlaneLayers ?? []);

  // Copper layers
  const baseCopperLayers = ["TopCopper", "BottomCopper", "InnerCopper1", "InnerCopper2"];
  const extraNegativeLayers = (layout.negativePlaneLayers ?? []).filter((l) => !baseCopperLayers.includes(l));
  const copperLayers = [...baseCopperLayers, ...extraNegativeLayers];
  const hasInnerCopper =
    layout.traces.some((t) => t.layer === "InnerCopper1" || t.layer === "InnerCopper2") ||
    layout.pads.some((p) => p.layer === "InnerCopper1" || p.layer === "InnerCopper2") ||
    negativeSet.has("InnerCopper1") ||
    negativeSet.has("InnerCopper2") ||
    (layout.stackup?.filter((s) => s.type === "CONDUCTOR").length ?? 0) > 2;
  const totalCopperLayers = Math.max(
    hasInnerCopper ? 4 : 2,
    layout.stackup?.filter((s) => s.type === "CONDUCTOR").length ?? 0,
  );

  for (const layer of copperLayers) {
    const layerTraces = layout.traces.filter((t) => t.layer === layer);
    const layerPads = layout.pads.filter((p) => p.layer === layer);
    const layerVias = layer === "TopCopper" || layer === "BottomCopper" ? layout.vias : [];
    const isNegativePlane = negativeSet.has(layer);
    if (layerTraces.length === 0 && layerPads.length === 0 && layerVias.length === 0 && !isNegativePlane) continue;
    files.push({
      filename: `${layer}.gbr`,
      content: generateCopperGerber(layerTraces, layerPads, layerVias, layer, {
        gerberX2: x2,
        isNegativePlane,
        totalCopperLayers,
      }),
      layer,
    });
  }

  // Silkscreen layers
  for (const layer of ["TopSilkscreen", "BottomSilkscreen"]) {
    const content = generateSilkscreenGerber(layout.netlist.components, layer, x2);
    if (content) {
      files.push({ filename: `${layer}.gbr`, content, layer });
    }
  }

  // Solder mask layers
  for (const layer of ["TopSolderMask", "BottomSolderMask"]) {
    const copperLayer = layer === "TopSolderMask" ? "TopCopper" : "BottomCopper";
    const layerPads = layout.pads.filter((p) => p.layer === copperLayer);
    if (layerPads.length === 0) continue;
    files.push({
      filename: `${layer}.gbr`,
      content: generateSolderMaskGerber(layerPads, layer, x2),
      layer,
    });
  }

  // Board outline
  if (layout.outline) {
    files.push({
      filename: "BoardOutline.gbr",
      content: generateOutlineGerber(layout.outline, x2),
      layer: "BoardOutline",
    });
  }

  // Drill file (Excellon)
  const drillPads = layout.pads.filter((p) => effectivePadDrill(p) > 0 || isSlottedPad(p));
  if (drillPads.length > 0 || layout.vias.length > 0) {
    files.push({
      filename: "drill.xln",
      content: generateExcellonDrill(drillPads, layout.vias),
      layer: "Drill",
    });
  }

  return files;
}

function sanitizeGerberAttr(value: string): string {
  return value.replace(/[,*%\r\n]/g, "_");
}

function copperFileFunction(layer: string, totalCopperLayers: number): string {
  if (layer === "TopCopper") return "Copper,L1,Top";
  if (layer === "BottomCopper") return `Copper,L${totalCopperLayers},Bot`;
  if (layer === "InnerCopper1") return "Copper,L2,Inr";
  if (layer === "InnerCopper2") return "Copper,L3,Inr";
  return `Copper,L2,Inr`;
}

function pushGerberX2Header(lines: string[], fileFunction: string, negativePolarity = false): void {
  lines.push("%TF.GenerationSoftware,ModelScript,CAD,0.1*%");
  lines.push(`%TF.FileFunction,${fileFunction}*%`);
  lines.push(`%TF.FilePolarity,${negativePolarity ? "Negative" : "Positive"}*%`);
  lines.push("%TF.Part,Single*%");
}

interface CopperGerberOptions {
  gerberX2: boolean;
  isNegativePlane: boolean;
  totalCopperLayers: number;
}

/**
 * Generate RS-274X / Gerber X2 content for a copper layer.
 */
function generateCopperGerber(
  traces: TraceSegment[],
  pads: PadDefinition[],
  vias: ViaDefinition[],
  layer: string,
  options: CopperGerberOptions,
): string {
  const lines: string[] = [];

  // Header
  lines.push("%FSLAX46Y46*%"); // Format: leading zeros omitted, 4.6 format
  lines.push("%MOMM*%"); // Units: millimeters (encoded as integer × 10⁻⁶)
  if (options.gerberX2) {
    pushGerberX2Header(lines, copperFileFunction(layer, options.totalCopperLayers), options.isNegativePlane);
  }
  lines.push(`G04 Layer: ${layer}*`);
  lines.push("G04 Generated by ModelScript ECAD*");

  // Aperture definitions
  const apertures = new Map<string, number>();
  let apertureIdx = 10; // Gerber apertures start at D10
  let currentAperFunc: string | undefined;

  const ensureAperture = (geomKey: string, aperFunc: string): number => {
    const mapKey = options.gerberX2 ? `${aperFunc}|${geomKey}` : geomKey;
    const existing = apertures.get(mapKey);
    if (existing !== undefined) return existing;
    if (options.gerberX2 && currentAperFunc !== aperFunc) {
      lines.push(`%TA.AperFunction,${aperFunc}*%`);
      currentAperFunc = aperFunc;
    }
    const code = apertureIdx++;
    apertures.set(mapKey, code);
    lines.push(`%ADD${code}${geomKey}*%`);
    return code;
  };

  const hasRoundRect = pads.some((p) => p.shape === "roundrect");
  if (hasRoundRect) {
    lines.push(
      "%AMROUNDRECT*21,1,$1,$2-2x$3,0,0,0*21,1,$1-2x$3,$2,0,0,0*1,1,2x$3,$1/2-$3,$2/2-$3*1,1,2x$3,-$1/2+$3,$2/2-$3*1,1,2x$3,-$1/2+$3,-$2/2+$3*1,1,2x$3,$1/2-$3,-$2/2+$3*%",
    );
  }

  for (const trace of traces) {
    ensureAperture(`C,${trace.width.toFixed(4)}`, "Conductor");
  }

  for (const pad of pads) {
    const isThru = effectivePadDrill(pad) > 0 || isSlottedPad(pad);
    const aperFunc = isThru ? "ComponentPad" : "SMDPad,CuDef";
    ensureAperture(padApertureKey(pad), aperFunc);
  }

  for (const via of vias) {
    const outerDia = via.drill + 2 * via.annularRing;
    ensureAperture(`C,${outerDia.toFixed(4)}`, "ViaPad");
  }

  if (options.gerberX2 && currentAperFunc !== undefined) {
    lines.push("%TD.AperFunction*%");
  }

  if (options.isNegativePlane) {
    lines.push("%LPC*%");
  }

  let currentNet: string | undefined;
  const emitNetAttr = (net: string): void => {
    if (!options.gerberX2) return;
    const trimmed = net.trim();
    if (trimmed) {
      const sanitized = sanitizeGerberAttr(trimmed);
      if (currentNet !== sanitized) {
        lines.push(`%TO.N,${sanitized}*%`);
        currentNet = sanitized;
      }
    } else if (currentNet !== undefined) {
      lines.push("%TD.N*%");
      currentNet = undefined;
    }
  };

  // Draw traces
  for (const trace of traces) {
    const geomKey = `C,${trace.width.toFixed(4)}`;
    const dCode = apertures.get(options.gerberX2 ? `Conductor|${geomKey}` : geomKey);
    if (dCode === undefined) continue;
    emitNetAttr(trace.net);
    lines.push(`D${dCode}*`);
    lines.push(`X${toGerberCoord(trace.start[0])}Y${toGerberCoord(trace.start[1])}D02*`); // Move
    lines.push(`X${toGerberCoord(trace.end[0])}Y${toGerberCoord(trace.end[1])}D01*`); // Draw
  }

  // Flash pads
  for (const pad of pads) {
    const isThru = effectivePadDrill(pad) > 0 || isSlottedPad(pad);
    const aperFunc = isThru ? "ComponentPad" : "SMDPad,CuDef";
    const geomKey = padApertureKey(pad);
    const dCode = apertures.get(options.gerberX2 ? `${aperFunc}|${geomKey}` : geomKey);
    if (dCode === undefined) continue;
    emitNetAttr(pad.net);
    lines.push(`D${dCode}*`);
    lines.push(`X${toGerberCoord(pad.center[0])}Y${toGerberCoord(pad.center[1])}D03*`); // Flash
  }

  // Flash vias
  for (const via of vias) {
    const outerDia = via.drill + 2 * via.annularRing;
    const geomKey = `C,${outerDia.toFixed(4)}`;
    const dCode = apertures.get(options.gerberX2 ? `ViaPad|${geomKey}` : geomKey);
    if (dCode === undefined) continue;
    emitNetAttr(via.net);
    lines.push(`D${dCode}*`);
    lines.push(`X${toGerberCoord(via.center[0])}Y${toGerberCoord(via.center[1])}D03*`); // Flash
  }

  if (options.isNegativePlane) {
    lines.push("%LPD*%");
  }

  // End of file
  lines.push("M02*");

  return lines.join("\n");
}

/**
 * Generate silkscreen Gerber (component outlines and reference designators).
 */
function generateSilkscreenGerber(components: NetlistComponent[], layer: string, gerberX2 = true): string | null {
  const isTop = layer === "TopSilkscreen";
  const placedComponents = components.filter((c) => {
    if (!c.placement) return false;
    const l = c.placement.layer;
    return isTop
      ? l === "TopCopper" || l === "top" || l === "F.Cu"
      : l === "BottomCopper" || l === "bottom" || l === "B.Cu";
  });
  if (placedComponents.length === 0) return null;

  const lines: string[] = [];
  lines.push("%FSLAX46Y46*%");
  lines.push("%MOMM*%");
  if (gerberX2) {
    pushGerberX2Header(lines, isTop ? "Legend,Top" : "Legend,Bot", false);
  }
  lines.push(`G04 Layer: ${layer}*`);
  lines.push("G04 Generated by ModelScript ECAD*");

  // Thin line aperture for silkscreen outlines
  if (gerberX2) {
    lines.push("%TA.AperFunction,Legend*%");
  }
  lines.push("%ADD10C,0.150*%");
  if (gerberX2) {
    lines.push("%TD.AperFunction*%");
  }
  lines.push("D10*");

  for (const comp of placedComponents) {
    const placement = comp.placement!;
    const cx = placement.x;
    const cy = placement.y;

    // Draw component courtyard outline box (2.0mm x 1.2mm)
    const hw = 1.0;
    const hh = 0.6;
    lines.push(`X${toGerberCoord(cx - hw)}Y${toGerberCoord(cy - hh)}D02*`);
    lines.push(`X${toGerberCoord(cx + hw)}Y${toGerberCoord(cy - hh)}D01*`);
    lines.push(`X${toGerberCoord(cx + hw)}Y${toGerberCoord(cy + hh)}D01*`);
    lines.push(`X${toGerberCoord(cx - hw)}Y${toGerberCoord(cy + hh)}D01*`);
    lines.push(`X${toGerberCoord(cx - hw)}Y${toGerberCoord(cy - hh)}D01*`);

    // Reference designator origin marker above component
    const x = cx;
    const y = cy + 2;
    lines.push(`X${toGerberCoord(x - 0.5)}Y${toGerberCoord(y)}D02*`);
    lines.push(`X${toGerberCoord(x + 0.5)}Y${toGerberCoord(y)}D01*`);
    lines.push(`X${toGerberCoord(x)}Y${toGerberCoord(y - 0.5)}D02*`);
    lines.push(`X${toGerberCoord(x)}Y${toGerberCoord(y + 0.5)}D01*`);
  }

  lines.push("M02*");
  return lines.join("\n");
}

/**
 * Generate solder mask Gerber (pad openings).
 */
function generateSolderMaskGerber(pads: PadDefinition[], layer: string, gerberX2 = true): string {
  const lines: string[] = [];
  lines.push("%FSLAX46Y46*%");
  lines.push("%MOMM*%");
  if (gerberX2) {
    pushGerberX2Header(lines, layer === "TopSolderMask" ? "Soldermask,Top" : "Soldermask,Bot", true);
  }
  lines.push(`G04 Layer: ${layer}*`);
  lines.push("G04 Generated by ModelScript ECAD*");
  lines.push("%IPNEG*%"); // Negative polarity for mask openings

  const hasRoundRect = pads.some((p) => p.shape === "roundrect");
  if (hasRoundRect) {
    lines.push(
      "%AMROUNDRECT*21,1,$1,$2-2x$3,0,0,0*21,1,$1-2x$3,$2,0,0,0*1,1,2x$3,$1/2-$3,$2/2-$3*1,1,2x$3,-$1/2+$3,$2/2-$3*1,1,2x$3,-$1/2+$3,-$2/2+$3*1,1,2x$3,$1/2-$3,-$2/2+$3*%",
    );
  }

  const apertures = new Map<string, number>();
  let apertureIdx = 10;
  let emittedMaskAperAttr = false;

  // Mask openings are slightly larger than pads (0.1mm expansion)
  for (const pad of pads) {
    const expanded = { ...pad, width: pad.width + 0.1, height: pad.height + 0.1 };
    const key = padApertureKey(expanded);
    if (!apertures.has(key)) {
      if (gerberX2 && !emittedMaskAperAttr) {
        lines.push("%TA.AperFunction,SolderMaskOpening*%");
        emittedMaskAperAttr = true;
      }
      apertures.set(key, apertureIdx++);
      lines.push(`%ADD${apertures.get(key)}${key}*%`);
    }
    const dCode = apertures.get(key);
    if (dCode === undefined) continue;
    lines.push(`D${dCode}*`);
    lines.push(`X${toGerberCoord(pad.center[0])}Y${toGerberCoord(pad.center[1])}D03*`);
  }

  lines.push("M02*");
  return lines.join("\n");
}

/**
 * Generate board outline Gerber.
 */
function generateOutlineGerber(outline: BoardOutline, gerberX2 = true): string {
  const lines: string[] = [];
  lines.push("%FSLAX46Y46*%");
  lines.push("%MOMM*%");
  if (gerberX2) {
    pushGerberX2Header(lines, "Profile,NP", false);
  }
  lines.push("G04 Layer: BoardOutline*");
  lines.push("G04 Generated by ModelScript ECAD*");

  // Thin line for outline
  if (gerberX2) {
    lines.push("%TA.AperFunction,Profile*%");
  }
  lines.push("%ADD10C,0.100*%");
  if (gerberX2) {
    lines.push("%TD.AperFunction*%");
  }
  lines.push("D10*");

  if (outline.vertices.length >= 2) {
    const first = outline.vertices[0]!;
    lines.push(`X${toGerberCoord(first[0])}Y${toGerberCoord(first[1])}D02*`);
    for (let i = 1; i < outline.vertices.length; i++) {
      const v = outline.vertices[i]!;
      lines.push(`X${toGerberCoord(v[0])}Y${toGerberCoord(v[1])}D01*`);
    }
    // Close the polygon
    lines.push(`X${toGerberCoord(first[0])}Y${toGerberCoord(first[1])}D01*`);
  }

  lines.push("M02*");
  return lines.join("\n");
}

// ── Excellon drill generation ──

function effectivePadDrill(pad: PadDefinition): number {
  if (pad.drillWidth !== undefined && pad.drillHeight !== undefined) {
    const minDim = Math.min(pad.drillWidth, pad.drillHeight);
    if (minDim > 0) {
      return pad.drill > 0 ? Math.min(pad.drill, minDim) : minDim;
    }
  }
  return pad.drill;
}

function isSlottedPad(pad: PadDefinition): boolean {
  if (
    pad.drillWidth !== undefined &&
    pad.drillHeight !== undefined &&
    Math.abs(pad.drillWidth - pad.drillHeight) > 1e-4
  ) {
    return true;
  }
  const drill = effectivePadDrill(pad);
  return pad.slotLength !== undefined && drill > 0 && pad.slotLength > drill + 1e-4;
}

function formatSlottedExcellonCommand(pad: PadDefinition, toolDia: number): string {
  let longDim = toolDia;
  let baseAngleDeg = 0;

  if (
    pad.drillWidth !== undefined &&
    pad.drillHeight !== undefined &&
    Math.abs(pad.drillWidth - pad.drillHeight) > 1e-4
  ) {
    longDim = Math.max(pad.drillWidth, pad.drillHeight);
    baseAngleDeg = pad.drillHeight > pad.drillWidth ? 90 : 0;
  } else if (pad.slotLength !== undefined && pad.slotLength > toolDia + 1e-4) {
    longDim = pad.slotLength;
  }

  const halfSpan = Math.max(0, (longDim - toolDia) * 0.5);
  const angleDeg = baseAngleDeg + (pad.slotAngle ?? pad.rotation ?? 0);
  const rad = (angleDeg * Math.PI) / 180;
  const dx = halfSpan * Math.cos(rad);
  const dy = halfSpan * Math.sin(rad);

  const x1 = pad.center[0] - dx;
  const y1 = pad.center[1] - dy;
  const x2 = pad.center[0] + dx;
  const y2 = pad.center[1] + dy;
  return `X${toExcellonCoord(x1)}Y${toExcellonCoord(y1)}G85X${toExcellonCoord(x2)}Y${toExcellonCoord(y2)}`;
}

/**
 * Generate Excellon drill file for through-hole pads, slotted holes (`G85`), and vias.
 */
function generateExcellonDrill(pads: PadDefinition[], vias: ViaDefinition[]): string {
  const lines: string[] = [];

  // Header
  lines.push("M48"); // Header start
  lines.push("; Generated by ModelScript ECAD");
  lines.push("METRIC,TZ"); // Metric, trailing zeros

  // Collect unique drill sizes
  const drillSizes = new Map<number, number>(); // diameter → tool number
  let toolNum = 1;

  for (const pad of pads) {
    const d = effectivePadDrill(pad);
    if (d > 0 && !drillSizes.has(d)) {
      drillSizes.set(d, toolNum++);
    }
  }
  for (const via of vias) {
    if (!drillSizes.has(via.drill)) {
      drillSizes.set(via.drill, toolNum++);
    }
  }

  // Tool definitions
  for (const [size, num] of drillSizes) {
    lines.push(`T${String(num).padStart(2, "0")}C${size.toFixed(3)}`);
  }

  lines.push("%"); // End of header

  // Drill hits grouped by tool
  for (const [size, num] of drillSizes) {
    lines.push(`T${String(num).padStart(2, "0")}`);

    // Pad drill hits (round hits and G85 routed slots)
    for (const pad of pads) {
      if (effectivePadDrill(pad) === size) {
        if (isSlottedPad(pad)) {
          lines.push(formatSlottedExcellonCommand(pad, size));
        } else {
          lines.push(`X${toExcellonCoord(pad.center[0])}Y${toExcellonCoord(pad.center[1])}`);
        }
      }
    }

    // Via drill hits
    for (const via of vias) {
      if (via.drill === size) {
        lines.push(`X${toExcellonCoord(via.center[0])}Y${toExcellonCoord(via.center[1])}`);
      }
    }
  }

  lines.push("M30"); // End of program

  return lines.join("\n");
}

// ── Helpers ──

function toGerberCoord(mm: number): string {
  return Math.round(mm * MM_TO_GERBER).toString();
}

function toExcellonCoord(mm: number): string {
  return (mm * 1000).toFixed(0); // Excellon uses microns with METRIC,TZ
}

function padApertureKey(
  pad: PadDefinition | { shape: string; width: number; height: number; chamferRatio?: number },
): string {
  switch (pad.shape) {
    case "circle":
      return `C,${pad.width.toFixed(4)}`;
    case "rect":
      return `R,${pad.width.toFixed(4)}X${pad.height.toFixed(4)}`;
    case "oval":
      return `O,${pad.width.toFixed(4)}X${pad.height.toFixed(4)}`;
    case "roundrect": {
      const ratio =
        pad.chamferRatio !== undefined && pad.chamferRatio > 0 && pad.chamferRatio <= 0.5 ? pad.chamferRatio : 0.2;
      const r = Math.min(pad.width, pad.height) * ratio;
      return `ROUNDRECT,${pad.width.toFixed(4)}X${pad.height.toFixed(4)}X${r.toFixed(4)}`;
    }
    default:
      return `C,${pad.width.toFixed(4)}`;
  }
}
