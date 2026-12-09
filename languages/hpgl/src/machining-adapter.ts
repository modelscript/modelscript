// SPDX-License-Identifier: AGPL-3.0-or-later

import type { HpglProgram } from "./types.js";

export type HpglMachiningToolType = "flat" | "ball" | "bullnose" | "drill" | "face" | "vbit";

export interface HpglMachiningTool {
  id: number;
  name?: string | undefined;
  type: HpglMachiningToolType;
  diameter: number;
  fluteLength: number;
  cornerRadius?: number | undefined;
}

export interface HpglMachiningStock {
  min: [number, number, number];
  max: [number, number, number];
  material?: string | undefined;
}

export type HpglMachiningSegmentKind = "rapid" | "cut" | "plunge";

export interface HpglMachiningSegment {
  kind: HpglMachiningSegmentKind;
  start: [number, number, number];
  end: [number, number, number];
  toolId: number;
  feedRate?: number | undefined;
  spindleRpm?: number | undefined;
  opLabel?: string | undefined;
  sourceLine?: number | undefined;
}

export type HpglMachiningFormat = "gcode" | "step-nc" | "apt" | "excellon" | "hpgl" | "generic";

export interface HpglMachiningProgram {
  name: string;
  format: HpglMachiningFormat;
  units: "mm" | "in";
  stock: HpglMachiningStock;
  tools: Record<number, HpglMachiningTool>;
  segments: HpglMachiningSegment[];
}

export interface HpglMachiningOptions {
  cutDepthMm?: number | undefined;
  safeZMm?: number | undefined;
  toolDiameterMm?: number | undefined;
  scaleToMm?: number | undefined;
  marginMm?: number | undefined;
}

function makePenTool(penId: number, diameter: number, fluteLength: number): HpglMachiningTool {
  return {
    id: penId,
    name: `Pen ${penId}`,
    type: "vbit",
    diameter,
    fluteLength,
  };
}

/**
 * Lowers a parsed {@link HpglProgram} into a canonical machining program
 * compatible with `@modelscript/cad`'s `MachiningProgram` IR.
 */
export function hpglToMachiningProgram(program: HpglProgram, options?: HpglMachiningOptions): HpglMachiningProgram {
  const cutDepthMm = options?.cutDepthMm ?? 1.0;
  const safeZMm = options?.safeZMm ?? 3.0;
  const toolDiameterMm = options?.toolDiameterMm ?? 1.2;
  const scaleToMm = options?.scaleToMm ?? 0.025;
  const marginMm = options?.marginMm ?? 5;
  const fluteLength = Math.max(10, cutDepthMm + 6);

  const tools: Record<number, HpglMachiningTool> = {};
  for (const pen of program.pens) {
    if (pen > 0 && !tools[pen]) {
      tools[pen] = makePenTool(pen, toolDiameterMm, fluteLength);
    }
  }

  const ensureTool = (rawPen: number): number => {
    const toolId = rawPen > 0 ? rawPen : 1;
    if (!tools[toolId]) {
      tools[toolId] = makePenTool(toolId, toolDiameterMm, fluteLength);
    }
    return toolId;
  };

  const segments: HpglMachiningSegment[] = [];
  let isPenDown = false;
  let pos: [number, number, number] = [0, 0, safeZMm];

  for (const seg of program.segments) {
    const toolId = ensureTool(seg.penNumber);
    const fromX = seg.from.x * scaleToMm;
    const fromY = seg.from.y * scaleToMm;
    const toX = seg.to.x * scaleToMm;
    const toY = seg.to.y * scaleToMm;
    const sourceLine = seg.span.line;

    if (!seg.penDown) {
      if (isPenDown) {
        const retractPos: [number, number, number] = [pos[0], pos[1], safeZMm];
        segments.push({
          kind: "rapid",
          start: [...pos],
          end: retractPos,
          toolId,
          opLabel: "Pen Up",
          sourceLine,
        });
        pos = retractPos;
        isPenDown = false;
      }

      if (pos[0] !== fromX || pos[1] !== fromY) {
        const fromSafe: [number, number, number] = [fromX, fromY, safeZMm];
        segments.push({
          kind: "rapid",
          start: [...pos],
          end: fromSafe,
          toolId,
          opLabel: "Rapid",
          sourceLine,
        });
        pos = fromSafe;
      }

      const toSafe: [number, number, number] = [toX, toY, safeZMm];
      segments.push({
        kind: "rapid",
        start: [...pos],
        end: toSafe,
        toolId,
        opLabel: "Rapid",
        sourceLine,
      });
      pos = toSafe;
    } else {
      if (isPenDown && (pos[0] !== fromX || pos[1] !== fromY)) {
        const retractPos: [number, number, number] = [pos[0], pos[1], safeZMm];
        segments.push({
          kind: "rapid",
          start: [...pos],
          end: retractPos,
          toolId,
          opLabel: "Pen Up",
          sourceLine,
        });
        pos = retractPos;
        isPenDown = false;
      }

      if (!isPenDown) {
        if (pos[0] !== fromX || pos[1] !== fromY) {
          const fromSafe: [number, number, number] = [fromX, fromY, safeZMm];
          segments.push({
            kind: "rapid",
            start: [...pos],
            end: fromSafe,
            toolId,
            opLabel: "Rapid",
            sourceLine,
          });
          pos = fromSafe;
        }

        const plungePos: [number, number, number] = [fromX, fromY, -cutDepthMm];
        segments.push({
          kind: "plunge",
          start: [...pos],
          end: plungePos,
          toolId,
          opLabel: "Pen Down",
          sourceLine,
        });
        pos = plungePos;
        isPenDown = true;
      }

      const cutEnd: [number, number, number] = [toX, toY, -cutDepthMm];
      segments.push({
        kind: "cut",
        start: [...pos],
        end: cutEnd,
        toolId,
        opLabel: `Engrave Pen ${toolId}`,
        sourceLine,
      });
      pos = cutEnd;
    }
  }

  if (Object.keys(tools).length === 0) {
    tools[1] = makePenTool(1, toolDiameterMm, fluteLength);
  }

  const stockDepth = Math.max(5, cutDepthMm + 3);
  const pad = marginMm + toolDiameterMm * 0.5;
  let stock: HpglMachiningStock;

  if (program.stats.bounds.hasGeometry) {
    const { minX, maxX, minY, maxY } = program.stats.bounds;
    stock = {
      min: [minX * scaleToMm - pad, minY * scaleToMm - pad, -stockDepth],
      max: [maxX * scaleToMm + pad, maxY * scaleToMm + pad, 0],
    };
  } else if (segments.length > 0) {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const seg of segments) {
      for (const p of [seg.start, seg.end]) {
        if (p[0] < minX) minX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] > maxY) maxY = p[1];
      }
    }
    stock = {
      min: [minX - pad, minY - pad, -stockDepth],
      max: [maxX + pad, maxY + pad, 0],
    };
  } else {
    stock = {
      min: [-50, -50, -stockDepth],
      max: [50, 50, 0],
    };
  }

  return {
    name: program.name || "HPGL Plot/Engrave",
    format: "hpgl",
    units: "mm",
    stock,
    tools,
    segments,
  };
}
