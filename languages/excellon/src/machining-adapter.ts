// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ExcellonDrillHit, ExcellonProgram, ExcellonSlot, ExcellonToolDef } from "./types.js";

export type ExcellonMachiningToolType = "flat" | "ball" | "bullnose" | "drill" | "face" | "vbit";

export interface ExcellonMachiningTool {
  id: number;
  name?: string | undefined;
  type: ExcellonMachiningToolType;
  diameter: number;
  fluteLength: number;
  cornerRadius?: number | undefined;
}

export interface ExcellonMachiningStock {
  min: [number, number, number];
  max: [number, number, number];
  material?: string | undefined;
}

export type ExcellonMachiningSegmentKind = "rapid" | "cut" | "plunge";

export interface ExcellonMachiningSegment {
  kind: ExcellonMachiningSegmentKind;
  start: [number, number, number];
  end: [number, number, number];
  toolId: number;
  feedRate?: number | undefined;
  spindleRpm?: number | undefined;
  opLabel?: string | undefined;
  sourceLine?: number | undefined;
}

export type ExcellonMachiningFormat = "gcode" | "step-nc" | "apt" | "excellon" | "hpgl" | "generic";

export interface ExcellonMachiningProgram {
  name: string;
  format: ExcellonMachiningFormat;
  units: "mm" | "in";
  stock: ExcellonMachiningStock;
  tools: Record<number, ExcellonMachiningTool>;
  segments: ExcellonMachiningSegment[];
}

export interface ExcellonMachiningOptions {
  boardThicknessMm?: number | undefined;
  safeZMm?: number | undefined;
  marginMm?: number | undefined;
}

function makeToolEntry(toolId: number, def: ExcellonToolDef | undefined, fluteLength: number): ExcellonMachiningTool {
  return {
    id: toolId,
    name: def?.name ?? `T${String(toolId).padStart(2, "0")}`,
    type: "drill",
    diameter: def && def.diameterMm > 0 ? def.diameterMm : 1.0,
    fluteLength,
  };
}

/**
 * Lowers a parsed {@link ExcellonProgram} into a canonical machining program
 * compatible with `@modelscript/cad`'s `MachiningProgram` IR.
 */
export function excellonToMachiningProgram(
  program: ExcellonProgram,
  options?: ExcellonMachiningOptions,
): ExcellonMachiningProgram {
  const boardThicknessMm = options?.boardThicknessMm ?? 1.6;
  const safeZMm = options?.safeZMm ?? 2;
  const marginMm = options?.marginMm ?? 4;
  const fluteLength = Math.max(10, boardThicknessMm + 4);

  const tools: Record<number, ExcellonMachiningTool> = {};
  for (const [toolNum, def] of program.tools) {
    tools[toolNum] = makeToolEntry(toolNum, def, fluteLength);
  }

  const ensureTool = (toolId: number): { tool: ExcellonMachiningTool; def: ExcellonToolDef | undefined } => {
    const def = program.tools.get(toolId);
    let tool = tools[toolId];
    if (!tool) {
      tool = makeToolEntry(toolId, def, fluteLength);
      tools[toolId] = tool;
    }
    return { tool, def };
  };

  const segments: ExcellonMachiningSegment[] = [];
  let pos: [number, number, number] = [0, 0, safeZMm];

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  const expandStockBounds = (xMm: number, yMm: number, radiusMm: number): void => {
    if (xMm - radiusMm < minX) minX = xMm - radiusMm;
    if (yMm - radiusMm < minY) minY = yMm - radiusMm;
    if (xMm + radiusMm > maxX) maxX = xMm + radiusMm;
    if (yMm + radiusMm > maxY) maxY = yMm + radiusMm;
  };

  const makeMeta = (
    def: ExcellonToolDef | undefined,
    opLabel: string,
    sourceLine: number,
    includeFeed: boolean,
  ): Pick<ExcellonMachiningSegment, "feedRate" | "spindleRpm" | "opLabel" | "sourceLine"> => ({
    opLabel,
    sourceLine,
    ...(includeFeed && def?.feedRate !== undefined ? { feedRate: def.feedRate } : {}),
    ...(def?.spindleSpeed !== undefined ? { spindleRpm: def.spindleSpeed } : {}),
  });

  const emitHit = (hit: ExcellonDrillHit): void => {
    const toolId = hit.toolNumber;
    const { tool, def } = ensureTool(toolId);
    const radiusMm = tool.diameter * 0.5;
    expandStockBounds(hit.xMm, hit.yMm, radiusMm);

    const safePos: [number, number, number] = [hit.xMm, hit.yMm, safeZMm];
    const bottomPos: [number, number, number] = [hit.xMm, hit.yMm, -boardThicknessMm];
    const line = hit.span.line;

    segments.push({
      kind: "rapid",
      start: [...pos],
      end: safePos,
      toolId,
      ...makeMeta(def, `T${toolId} Rapid`, line, false),
    });
    segments.push({
      kind: "plunge",
      start: [...safePos],
      end: bottomPos,
      toolId,
      ...makeMeta(def, `T${toolId} Drill`, line, true),
    });
    segments.push({
      kind: "rapid",
      start: [...bottomPos],
      end: [...safePos],
      toolId,
      ...makeMeta(def, `T${toolId} Retract`, line, false),
    });
    pos = safePos;
  };

  const emitSlot = (slot: ExcellonSlot): void => {
    const toolId = slot.toolNumber;
    const { tool, def } = ensureTool(toolId);
    const radiusMm = tool.diameter * 0.5;
    expandStockBounds(slot.startXMm, slot.startYMm, radiusMm);
    expandStockBounds(slot.endXMm, slot.endYMm, radiusMm);

    const startSafe: [number, number, number] = [slot.startXMm, slot.startYMm, safeZMm];
    const startBottom: [number, number, number] = [slot.startXMm, slot.startYMm, -boardThicknessMm];
    const endBottom: [number, number, number] = [slot.endXMm, slot.endYMm, -boardThicknessMm];
    const endSafe: [number, number, number] = [slot.endXMm, slot.endYMm, safeZMm];
    const line = slot.span.line;

    segments.push({
      kind: "rapid",
      start: [...pos],
      end: startSafe,
      toolId,
      ...makeMeta(def, `T${toolId} Rapid`, line, false),
    });
    segments.push({
      kind: "plunge",
      start: [...startSafe],
      end: startBottom,
      toolId,
      ...makeMeta(def, `T${toolId} Slot Plunge`, line, true),
    });
    segments.push({
      kind: "cut",
      start: [...startBottom],
      end: endBottom,
      toolId,
      ...makeMeta(def, `T${toolId} Slot Cut`, line, true),
    });
    segments.push({
      kind: "rapid",
      start: [...endBottom],
      end: endSafe,
      toolId,
      ...makeMeta(def, `T${toolId} Retract`, line, false),
    });
    pos = endSafe;
  };

  let sawStatementOps = false;
  for (const stmt of program.statements) {
    if (stmt.kind === "drill_hit") {
      sawStatementOps = true;
      emitHit(stmt.hit);
    } else if (stmt.kind === "slot") {
      sawStatementOps = true;
      emitSlot(stmt.slot);
    }
  }

  if (!sawStatementOps) {
    for (const hit of program.hits) {
      emitHit(hit);
    }
    for (const slot of program.slots) {
      emitSlot(slot);
    }
  }

  if (Object.keys(tools).length === 0) {
    tools[1] = makeToolEntry(1, undefined, fluteLength);
  }

  const stock: ExcellonMachiningStock = Number.isFinite(minX)
    ? {
        min: [minX - marginMm, minY - marginMm, -boardThicknessMm],
        max: [maxX + marginMm, maxY + marginMm, 0],
      }
    : {
        min: [-50, -50, -boardThicknessMm],
        max: [50, 50, 0],
      };

  return {
    name: program.name || "Excellon Drill Program",
    format: "excellon",
    units: "mm",
    stock,
    tools,
    segments,
  };
}
