// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Gerber RS-274-D / RS-274X PCB Isolation-Routing Machining Adapter.
 *
 * Lowers a Gerber source string or parsed `GerberDocument` into a canonical
 * machining program structurally compatible with `@modelscript/cad`'s
 * `MachiningProgram` IR.
 */

import { parseGerber } from "../parser/index.js";
import type { GerberDocument } from "../types.js";
import { lowerGerberToGeometry, unitToMm } from "./geometry.js";

export type GerberMachiningToolType = "flat" | "ball" | "bullnose" | "drill" | "face" | "vbit";

export interface GerberMachiningTool {
  id: number;
  name?: string | undefined;
  type: GerberMachiningToolType;
  diameter: number;
  fluteLength: number;
  cornerRadius?: number | undefined;
}

export interface GerberMachiningStock {
  min: [number, number, number];
  max: [number, number, number];
  material?: string | undefined;
}

export type GerberMachiningSegmentKind = "rapid" | "cut" | "plunge";

export interface GerberMachiningSegment {
  kind: GerberMachiningSegmentKind;
  start: [number, number, number];
  end: [number, number, number];
  toolId: number;
  feedRate?: number | undefined;
  spindleRpm?: number | undefined;
  opLabel?: string | undefined;
  sourceLine?: number | undefined;
}

export type GerberMachiningFormat = "gcode" | "step-nc" | "apt" | "excellon" | "hpgl" | "generic";

export interface GerberMachiningProgram {
  name: string;
  format: GerberMachiningFormat;
  units: "mm" | "in";
  stock: GerberMachiningStock;
  tools: Record<number, GerberMachiningTool>;
  segments: GerberMachiningSegment[];
}

export interface GerberMachiningOptions {
  /** PCB substrate thickness in mm (default: 1.6). */
  boardThicknessMm?: number | undefined;
  /** Copper isolation routing cut depth in mm (default: 0.2). */
  cutDepthMm?: number | undefined;
  /** Safe retract height above PCB top surface in mm (default: 2.0). */
  safeZMm?: number | undefined;
  /** XY stock padding margin around board geometry in mm (default: 4). */
  marginMm?: number | undefined;
  /** Fallback V-bit tool diameter in mm when aperture size is absent or zero (default: 0.4). */
  defaultToolDiameterMm?: number | undefined;
  /** Optional machining program name override. */
  name?: string | undefined;
}

const PAD_RING_CHORDS = 8;
const ARC_CHORDS_PER_QUARTER = 8;

function makeVBitTool(id: number, diameter: number, fluteLength: number): GerberMachiningTool {
  return {
    id,
    name: `D${id}`,
    type: "vbit",
    diameter,
    fluteLength,
  };
}

/**
 * Lowers a Gerber source string or parsed {@link GerberDocument} into a
 * millimeter-scale PCB isolation-routing machining program compatible with
 * `@modelscript/cad`'s `MachiningProgram` IR.
 */
export function gerberToMachiningProgram(
  input: string | GerberDocument,
  options?: GerberMachiningOptions,
): GerberMachiningProgram {
  const doc = typeof input === "string" ? parseGerber(input) : input;
  const geom = lowerGerberToGeometry(doc);

  const boardThicknessMm = options?.boardThicknessMm ?? 1.6;
  const cutDepthMm = options?.cutDepthMm ?? 0.2;
  const safeZMm = options?.safeZMm ?? 2.0;
  const marginMm = options?.marginMm ?? 4;
  const defaultToolDiameterMm = options?.defaultToolDiameterMm ?? 0.4;
  const fluteLength = Math.max(10, boardThicknessMm + 4);
  const cutZ = -cutDepthMm;
  const docUnit = doc.unit ?? "MM";

  const tools: Record<number, GerberMachiningTool> = {};
  for (const [dCode, ap] of doc.apertures) {
    const rawSizeMm = unitToMm(ap.width > 0 ? ap.width : ap.height, docUnit);
    const diameter = rawSizeMm > 0 ? rawSizeMm : defaultToolDiameterMm;
    tools[dCode] = makeVBitTool(dCode, diameter, fluteLength);
  }

  const ensureTool = (rawCode: number): number => {
    const toolId = rawCode > 0 ? rawCode : 1;
    if (!tools[toolId]) {
      tools[toolId] = makeVBitTool(toolId, defaultToolDiameterMm, fluteLength);
    }
    return toolId;
  };

  const segments: GerberMachiningSegment[] = [];
  let pos: [number, number, number] = [0, 0, safeZMm];

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  const expandBounds = (x: number, y: number, padMm: number): void => {
    if (x - padMm < minX) minX = x - padMm;
    if (y - padMm < minY) minY = y - padMm;
    if (x + padMm > maxX) maxX = x + padMm;
    if (y + padMm > maxY) maxY = y + padMm;
  };

  const pushSegment = (
    kind: GerberMachiningSegmentKind,
    end: [number, number, number],
    toolId: number,
    opLabel: string,
  ): void => {
    segments.push({
      kind,
      start: [...pos],
      end,
      toolId,
      opLabel,
    });
    pos = end;
  };

  // Lower copper traces and arcs
  for (const stroke of geom.strokes) {
    if (stroke.polarity === "C") continue;
    const toolId = ensureTool(stroke.apertureCode);
    const toolRadius = tools[toolId]!.diameter * 0.5;
    expandBounds(stroke.start.x, stroke.start.y, toolRadius);
    expandBounds(stroke.end.x, stroke.end.y, toolRadius);

    pushSegment("rapid", [stroke.start.x, stroke.start.y, safeZMm], toolId, `Trace D${toolId} Rapid`);
    pushSegment("plunge", [stroke.start.x, stroke.start.y, cutZ], toolId, `Trace D${toolId} Plunge`);

    if (
      stroke.kind === "ARC" &&
      stroke.center !== undefined &&
      stroke.radius !== undefined &&
      stroke.startAngleRad !== undefined &&
      stroke.sweepAngleRad !== undefined
    ) {
      const steps = Math.max(4, Math.ceil((stroke.sweepAngleRad / (Math.PI * 0.5)) * ARC_CHORDS_PER_QUARTER));
      const cw = Boolean(stroke.clockwise);
      for (let k = 1; k <= steps; k++) {
        const frac = k / steps;
        const angle = cw
          ? stroke.startAngleRad - frac * stroke.sweepAngleRad
          : stroke.startAngleRad + frac * stroke.sweepAngleRad;
        const pt: [number, number, number] =
          k === steps
            ? [stroke.end.x, stroke.end.y, cutZ]
            : [
                stroke.center.x + stroke.radius * Math.cos(angle),
                stroke.center.y + stroke.radius * Math.sin(angle),
                cutZ,
              ];
        expandBounds(pt[0], pt[1], toolRadius);
        pushSegment("cut", pt, toolId, `Arc D${toolId} Cut`);
      }
    } else {
      pushSegment("cut", [stroke.end.x, stroke.end.y, cutZ], toolId, `Trace D${toolId} Cut`);
    }

    pushSegment("rapid", [pos[0], pos[1], safeZMm], toolId, `Trace D${toolId} Retract`);
  }

  // Lower flashed pads into circular isolation-routing rings (8 chords around pad radius + tool radius)
  for (const pad of geom.flashes) {
    if (pad.polarity === "C") continue;
    const toolId = ensureTool(pad.apertureCode);
    const toolRadius = tools[toolId]!.diameter * 0.5;
    const padRadius = 0.5 * Math.max(pad.widthMm, pad.heightMm);
    const ringRadius = padRadius + toolRadius;
    const ringStartX = pad.center.x + ringRadius;
    const ringStartY = pad.center.y;

    expandBounds(pad.center.x, pad.center.y, ringRadius + toolRadius);

    pushSegment("rapid", [ringStartX, ringStartY, safeZMm], toolId, `Pad D${toolId} Rapid`);
    pushSegment("plunge", [ringStartX, ringStartY, cutZ], toolId, `Pad D${toolId} Plunge`);

    for (let k = 1; k <= PAD_RING_CHORDS; k++) {
      const theta = (k / PAD_RING_CHORDS) * 2 * Math.PI;
      const pt: [number, number, number] =
        k === PAD_RING_CHORDS
          ? [ringStartX, ringStartY, cutZ]
          : [pad.center.x + ringRadius * Math.cos(theta), pad.center.y + ringRadius * Math.sin(theta), cutZ];
      pushSegment("cut", pt, toolId, `Pad D${toolId} Isolation`);
    }

    pushSegment("rapid", [pos[0], pos[1], safeZMm], toolId, `Pad D${toolId} Retract`);
  }

  if (Object.keys(tools).length === 0) {
    tools[1] = makeVBitTool(1, defaultToolDiameterMm, fluteLength);
  }

  if (geom.strokes.length > 0 || geom.flashes.length > 0 || geom.regions.length > 0) {
    minX = Math.min(minX, geom.boundingBox.minX);
    minY = Math.min(minY, geom.boundingBox.minY);
    maxX = Math.max(maxX, geom.boundingBox.maxX);
    maxY = Math.max(maxY, geom.boundingBox.maxY);
  }

  const stock: GerberMachiningStock = Number.isFinite(minX)
    ? {
        min: [minX - marginMm, minY - marginMm, -boardThicknessMm],
        max: [maxX + marginMm, maxY + marginMm, 0],
      }
    : {
        min: [-50, -50, -boardThicknessMm],
        max: [50, 50, 0],
      };

  return {
    name: options?.name ?? (doc.name || "Gerber Isolation Routing"),
    format: "generic",
    units: "mm",
    stock,
    tools,
    segments,
  };
}
