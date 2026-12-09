// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Canonical `MachiningProgram` Adapter for `@modelscript/apt`.
 *
 * Lowers APT source strings, parsed `AptProgram` ASTs, or solved `ClDataProgram`
 * toolpaths directly into the canonical `@modelscript/cad` `MachiningProgram` IR.
 */

import {
  inferStockFromSegments,
  type MachiningProgram,
  type MachiningSegment,
  type MachiningStock,
  type MachiningTool,
} from "@modelscript/cad";
import { parseAptProgram } from "../parser/apt-parser.js";
import type { AptProgram, ClDataProgram } from "../types.js";
import { solveAptToClData } from "./geometry-solver.js";

const INCH_TO_MM = 25.4;

export interface AptMachiningAdapterOptions {
  /** Optional explicit workpiece stock block (in mm; defaults to `inferStockFromSegments`). */
  stock?: MachiningStock | undefined;
  /** Number of chords per 90-degree arc sweep when tessellating circular arcs (default: 8). */
  arcSubdivisionsPerQuadrant?: number | undefined;
  /** Optional program name override. */
  name?: string | undefined;
}

/**
 * Lowers an APT source string, `AptProgram`, or solved `ClDataProgram`
 * into the canonical `@modelscript/cad` `MachiningProgram` IR.
 *
 * Coordinates, tool dimensions, and feedrates are normalized to millimeters when
 * `clData.units === "INCHES"` so segments align consistently with `inferStockFromSegments`
 * and `HeightfieldMillingEngine`.
 */
export function aptToMachiningProgram(
  input: string | AptProgram | ClDataProgram,
  options?: AptMachiningAdapterOptions,
): MachiningProgram {
  const clData: ClDataProgram =
    typeof input === "string"
      ? solveAptToClData(parseAptProgram(input))
      : "records" in input
        ? input
        : solveAptToClData(input);

  const scale = clData.units === "INCHES" ? INCH_TO_MM : 1.0;
  const subPerQuad = Math.max(2, options?.arcSubdivisionsPerQuadrant ?? 8);

  const diameterMm =
    clData.cutterRadius > 0 ? clData.cutterRadius * 2 * scale : clData.units === "INCHES" ? 0.5 * INCH_TO_MM : 10.0;

  const tools: Record<number, MachiningTool> = {
    1: {
      id: 1,
      name: `T1 (D=${diameterMm.toFixed(1)}mm)`,
      type: "flat",
      diameter: diameterMm,
      fluteLength: Math.max(20, diameterMm * 2),
    },
  };

  const segments: MachiningSegment[] = [];
  const hasSpindleRecords = clData.records.some((r) => r.kind === "SPINDL");
  let activeSpindleRpm = hasSpindleRecords ? 0 : Math.max(0, clData.spindleRpm);

  for (const rec of clData.records) {
    if (rec.kind === "SPINDL") {
      activeSpindleRpm = rec.mode === "OFF" ? 0 : (rec.value ?? activeSpindleRpm);
      continue;
    }

    if (
      rec.kind === "RAPID" &&
      rec.x0 !== undefined &&
      rec.y0 !== undefined &&
      rec.x !== undefined &&
      rec.y !== undefined
    ) {
      const x0 = rec.x0 * scale;
      const y0 = rec.y0 * scale;
      const z0 = (rec.z0 ?? 0) * scale;
      const x1 = rec.x * scale;
      const y1 = rec.y * scale;
      const z1 = (rec.z ?? 0) * scale;
      if (Math.hypot(x1 - x0, y1 - y0, z1 - z0) <= 1e-12) continue;

      segments.push({
        kind: "rapid",
        start: [x0, y0, z0],
        end: [x1, y1, z1],
        toolId: 1,
        sourceLine: rec.line,
      });
      continue;
    }

    if (
      rec.kind === "LINEAR" &&
      rec.x0 !== undefined &&
      rec.y0 !== undefined &&
      rec.x !== undefined &&
      rec.y !== undefined
    ) {
      const x0 = rec.x0 * scale;
      const y0 = rec.y0 * scale;
      const z0 = (rec.z0 ?? 0) * scale;
      const x1 = rec.x * scale;
      const y1 = rec.y * scale;
      const z1 = (rec.z ?? 0) * scale;
      const dx = x1 - x0;
      const dy = y1 - y0;
      const dz = z1 - z0;
      if (Math.hypot(dx, dy, dz) <= 1e-12) continue;

      const isPlunge = Math.hypot(dx, dy) <= 1e-9 && dz < -1e-9;

      segments.push({
        kind: isPlunge ? "plunge" : "cut",
        start: [x0, y0, z0],
        end: [x1, y1, z1],
        toolId: 1,
        feedRate: rec.feedRate !== undefined ? rec.feedRate * scale : undefined,
        spindleRpm: activeSpindleRpm > 0 ? activeSpindleRpm : undefined,
        sourceLine: rec.line,
      });
      continue;
    }

    if (
      (rec.kind === "ARC_CW" || rec.kind === "ARC_CCW") &&
      rec.cx !== undefined &&
      rec.cy !== undefined &&
      rec.radius !== undefined &&
      rec.startAngle !== undefined &&
      rec.sweepAngle !== undefined
    ) {
      const steps = Math.max(2, Math.ceil((Math.abs(rec.sweepAngle) / (Math.PI / 2)) * subPerQuad));
      const z0 = (rec.z0 ?? 0) * scale;
      const z1 = (rec.z ?? rec.z0 ?? 0) * scale;
      const feedRate = rec.feedRate !== undefined ? rec.feedRate * scale : undefined;

      let px = (rec.cx + rec.radius * Math.cos(rec.startAngle)) * scale;
      let py = (rec.cy + rec.radius * Math.sin(rec.startAngle)) * scale;
      let pz = z0;

      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const ang = rec.startAngle + rec.sweepAngle * t;
        const nx = (rec.cx + rec.radius * Math.cos(ang)) * scale;
        const ny = (rec.cy + rec.radius * Math.sin(ang)) * scale;
        const nz = z0 + (z1 - z0) * t;
        if (Math.hypot(nx - px, ny - py, nz - pz) > 1e-12) {
          segments.push({
            kind: "cut",
            start: [px, py, pz],
            end: [nx, ny, nz],
            toolId: 1,
            feedRate,
            spindleRpm: activeSpindleRpm > 0 ? activeSpindleRpm : undefined,
            sourceLine: rec.line,
          });
        }
        px = nx;
        py = ny;
        pz = nz;
      }
    }
  }

  return {
    name: options?.name ?? (clData.partno || "APT Program"),
    format: "apt",
    units: clData.units === "INCHES" ? "in" : "mm",
    stock: options?.stock ?? inferStockFromSegments(segments, tools),
    tools,
    segments,
  };
}
