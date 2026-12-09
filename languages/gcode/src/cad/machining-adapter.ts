// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Canonical `MachiningProgram` Adapter for `@modelscript/gcode`.
 *
 * Lowers RS-274 / ISO 6983 G-code programs or simulated toolpath summaries directly
 * into the canonical `@modelscript/cad` `MachiningProgram` IR.
 */

import {
  inferStockFromSegments,
  type MachiningProgram,
  type MachiningSegment,
  type MachiningSegmentKind,
  type MachiningStock,
  type MachiningTool,
  type MachiningToolType,
} from "@modelscript/cad";
import { parseGCode } from "../parser/gcode-parser.js";
import type { GCodeProgram, ToolpathSegment, ToolpathSummary } from "../types.js";
import { sampleArcPoints } from "./geometry.js";
import { simulateToolpath } from "./toolpath.js";

export interface GCodeMachiningAdapterOptions {
  /** Optional explicit workpiece stock block (defaults to `inferStockFromSegments`). */
  stock?: MachiningStock | undefined;
  /** Default cutter diameter in mm when no comment hint is present (default: 6). */
  defaultToolDiameterMm?: number | undefined;
  /** Number of linear chords per 90-degree arc sweep (default: 8). */
  arcSubdivisionsPerQuarter?: number | undefined;
  /** Optional program name override. */
  name?: string | undefined;
}

interface ToolCommentHint {
  toolNumber?: number | undefined;
  diameter: number;
  type: MachiningToolType;
}

function parseToolHintFromComment(text: string): ToolCommentHint | null {
  const diaMatch =
    text.match(/(?:TOOL|ENDMILL|DRILL|CUTTER|MILL|BIT|T\d+).*?(?:D|DIA|DIAMETER)\s*[=:]?\s*([0-9]+(?:\.[0-9]+)?)/i) ??
    text.match(/\b(?:D|DIA|DIAMETER)\s*[=:]\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (!diaMatch?.[1]) return null;

  const diameter = Number.parseFloat(diaMatch[1]);
  if (!Number.isFinite(diameter) || diameter <= 0) return null;

  const toolNumMatch = text.match(/\bT(\d+)\b/i) ?? text.match(/\bTOOL\s+(\d+)\b/i);
  const toolNumber = toolNumMatch?.[1] ? Number.parseInt(toolNumMatch[1], 10) : undefined;

  let type: MachiningToolType = "flat";
  if (/ball/i.test(text)) type = "ball";
  else if (/bullnose|corner\s*rad/i.test(text)) type = "bullnose";
  else if (/drill/i.test(text)) type = "drill";
  else if (/face/i.test(text)) type = "face";
  else if (/v[- ]?bit|chamfer|engrave/i.test(text)) type = "vbit";

  return { toolNumber, diameter, type };
}

function makeToolEntry(id: number, diameter: number, type: MachiningToolType = "flat"): MachiningTool {
  return {
    id,
    name: `T${id}`,
    type,
    diameter,
    fluteLength: Math.max(15, diameter * 2.5),
  };
}

function extractTools(
  summary: ToolpathSummary,
  program: GCodeProgram | undefined,
  defaultDiameterMm: number,
): Record<number, MachiningTool> {
  const tools: Record<number, MachiningTool> = {};

  for (const t of summary.toolChanges) {
    const id = t > 0 ? t : 1;
    if (!tools[id]) {
      tools[id] = makeToolEntry(id, defaultDiameterMm);
    }
  }

  if (program) {
    let activeTool = 1;
    for (const block of program.blocks) {
      let blockTool: number | undefined;
      for (const w of block.words) {
        if (w.letter === "T" && Number.isFinite(w.value)) {
          blockTool = Math.max(1, Math.round(w.value));
          activeTool = blockTool;
        }
      }
      for (const comment of block.comments) {
        const hint = parseToolHintFromComment(comment.text);
        if (hint) {
          const id = hint.toolNumber && hint.toolNumber > 0 ? hint.toolNumber : (blockTool ?? activeTool);
          tools[id] = makeToolEntry(id, hint.diameter, hint.type);
        }
      }
    }
  }

  for (const seg of summary.segments) {
    const id = seg.toolNumber > 0 ? seg.toolNumber : 1;
    if (!tools[id]) {
      tools[id] = makeToolEntry(id, defaultDiameterMm);
    }
  }

  if (Object.keys(tools).length === 0) {
    tools[1] = makeToolEntry(1, defaultDiameterMm);
  }

  return tools;
}

function mapLinearKind(kind: ToolpathSegment["kind"]): MachiningSegmentKind {
  switch (kind) {
    case "drill_plunge":
      return "plunge";
    case "linear":
      return "cut";
    case "rapid":
    case "drill_retract":
    default:
      return "rapid";
  }
}

/**
 * Lowers a G-code source string, parsed `GCodeProgram`, or simulated `ToolpathSummary`
 * into the canonical `@modelscript/cad` `MachiningProgram` IR.
 *
 * Note: `simulateToolpath` converts all coordinates and feedrates into millimeters;
 * `units` records whether the source program used inches (`"G20"`) or millimeters (`"G21"`).
 */
export function gcodeToMachiningProgram(
  input: string | GCodeProgram | ToolpathSummary,
  options?: GCodeMachiningAdapterOptions,
): MachiningProgram {
  let program: GCodeProgram | undefined;
  let summary: ToolpathSummary;

  if (typeof input === "string") {
    program = parseGCode(input);
    summary = simulateToolpath(program);
  } else if ("segments" in input) {
    summary = input;
  } else {
    program = input;
    summary = simulateToolpath(program);
  }

  const defaultDiameterMm = Math.max(0.1, options?.defaultToolDiameterMm ?? 6);
  const arcSub = Math.max(2, options?.arcSubdivisionsPerQuarter ?? 8);
  const tools = extractTools(summary, program, defaultDiameterMm);
  const segments: MachiningSegment[] = [];

  for (const seg of summary.segments) {
    if (seg.kind === "dwell") continue;
    const toolId = seg.toolNumber > 0 ? seg.toolNumber : 1;

    if (seg.kind === "arc_cw" || seg.kind === "arc_ccw") {
      const pts = sampleArcPoints(seg, arcSub);
      for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[i]!;
        const p1 = pts[i + 1]!;
        if (Math.hypot(p1.x - p0.x, p1.y - p0.y, p1.z - p0.z) <= 1e-12) continue;
        segments.push({
          kind: "cut",
          start: [p0.x, p0.y, p0.z],
          end: [p1.x, p1.y, p1.z],
          toolId,
          feedRate: seg.feedrateMmPerMin,
          spindleRpm: seg.spindleRpm,
          sourceLine: seg.blockLine,
        });
      }
      continue;
    }

    const len = Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y, seg.end.z - seg.start.z);
    if (len <= 1e-12) continue;

    const kind = mapLinearKind(seg.kind);
    segments.push({
      kind,
      start: [seg.start.x, seg.start.y, seg.start.z],
      end: [seg.end.x, seg.end.y, seg.end.z],
      toolId,
      feedRate: kind === "rapid" ? undefined : seg.feedrateMmPerMin,
      spindleRpm: kind === "rapid" ? undefined : seg.spindleRpm,
      sourceLine: seg.blockLine,
    });
  }

  return {
    name: options?.name ?? (summary.programName || "GCode Program"),
    format: "gcode",
    units: summary.unitMode === "G20" ? "in" : "mm",
    stock: options?.stock ?? inferStockFromSegments(segments, tools),
    tools,
    segments,
  };
}
