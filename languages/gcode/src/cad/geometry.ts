// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Swept-Volume 3D CAD Geometry Builder using `@modelscript/cad`.
 *
 * Converts CNC cutting & drilling toolpath segments into parametric 3D CAD solids
 * (swept cylindrical/box capsules + optional stock block subtraction).
 */

import {
  assembly,
  box,
  cylinder,
  part,
  rotate,
  sphere,
  subtract,
  translate,
  union,
  type Assembly,
  type Solid,
} from "@modelscript/cad";
import type { Point3D, ToolpathSegment, ToolpathSummary } from "../types.js";

export interface SweptVolumeOptions {
  /** Cutter diameter in mm (default: 6.0). */
  toolDiameterMm?: number | undefined;
  /** Number of chords per 90-degree arc sweep when tessellating arcs (default: 8). */
  arcSubdivisionsPerQuarter?: number | undefined;
  /** Optional workpiece stock block dimensions (if provided, computes machined stock = stock - sweptVolume). */
  stock?:
    | {
        sizeX: number;
        sizeY: number;
        sizeZ: number;
        originX?: number | undefined;
        originY?: number | undefined;
        originZ?: number | undefined;
      }
    | undefined;
}

export interface ToolpathCadResult {
  assembly: Assembly;
  solids: Solid[];
  sweptSolid?: Solid | undefined;
  machinedStock?: Solid | undefined;
  estimatedSweptVolumeMm3: number;
}

export function sampleArcPoints(seg: ToolpathSegment, subdivisionsPerQuarter: number): Point3D[] {
  if (!seg.center || !seg.radiusMm || !seg.sweepAngleRad) {
    return [seg.start, seg.end];
  }
  const steps = Math.max(2, Math.ceil((seg.sweepAngleRad / (Math.PI / 2)) * subdivisionsPerQuarter));
  const isCw = seg.kind === "arc_cw";
  const plane = seg.plane ?? "G17";
  const pts: Point3D[] = [];

  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    if (plane === "G17") {
      const a0 = Math.atan2(seg.start.y - seg.center.y, seg.start.x - seg.center.x);
      const a = isCw ? a0 - t * seg.sweepAngleRad : a0 + t * seg.sweepAngleRad;
      pts.push({
        x: seg.center.x + seg.radiusMm * Math.cos(a),
        y: seg.center.y + seg.radiusMm * Math.sin(a),
        z: seg.start.z + t * (seg.end.z - seg.start.z),
      });
    } else if (plane === "G18") {
      const a0 = Math.atan2(seg.start.x - seg.center.x, seg.start.z - seg.center.z);
      const a = isCw ? a0 - t * seg.sweepAngleRad : a0 + t * seg.sweepAngleRad;
      pts.push({
        x: seg.center.x + seg.radiusMm * Math.sin(a),
        y: seg.start.y + t * (seg.end.y - seg.start.y),
        z: seg.center.z + seg.radiusMm * Math.cos(a),
      });
    } else {
      const a0 = Math.atan2(seg.start.z - seg.center.z, seg.start.y - seg.center.y);
      const a = isCw ? a0 - t * seg.sweepAngleRad : a0 + t * seg.sweepAngleRad;
      pts.push({
        x: seg.start.x + t * (seg.end.x - seg.start.x),
        y: seg.center.y + seg.radiusMm * Math.cos(a),
        z: seg.center.z + seg.radiusMm * Math.sin(a),
      });
    }
  }
  return pts;
}

function buildCapsuleSolid(a: Point3D, b: Point3D, radius: number): Solid {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dz = b.z - a.z;
  const len = Math.hypot(dx, dy, dz);
  if (len <= 1e-6) {
    return translate(sphere({ radius }), [a.x, a.y, a.z]);
  }

  // Build cylinder along +Z of height `len`, rotate to align with (dx, dy, dz), and translate to `a`
  const cyl = cylinder({ radius, height: len });
  const pitchRad = Math.acos(Math.max(-1, Math.min(1, dz / len)));
  const yawRad = Math.atan2(dy, dx);
  const pitchDeg = (pitchRad * 180) / Math.PI;
  const yawDeg = (yawRad * 180) / Math.PI;

  const oriented = Math.abs(pitchDeg) > 1e-5 ? rotate(rotate(cyl, [0, 1, 0], pitchDeg), [0, 0, 1], yawDeg) : cyl;

  return translate(oriented, [a.x, a.y, a.z]);
}

/**
 * Generates `@modelscript/cad` 3D swept-volume solids and an assembly from a simulated toolpath.
 */
export function toolpathToCad(summary: ToolpathSummary, options: SweptVolumeOptions = {}): ToolpathCadResult {
  const diameter = Math.max(0.1, options.toolDiameterMm ?? 6.0);
  const radius = diameter / 2.0;
  const arcSub = options.arcSubdivisionsPerQuarter ?? 8;

  const solids: Solid[] = [];
  let estimatedSweptVolumeMm3 = 0;

  for (const seg of summary.segments) {
    if (seg.kind === "rapid" || seg.kind === "drill_retract" || seg.kind === "dwell") {
      continue;
    }

    if (seg.kind === "arc_cw" || seg.kind === "arc_ccw") {
      const pts = sampleArcPoints(seg, arcSub);
      for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[i]!;
        const p1 = pts[i + 1]!;
        solids.push(buildCapsuleSolid(p0, p1, radius));
      }
      estimatedSweptVolumeMm3 += Math.PI * radius * radius * seg.lengthMm;
    } else {
      solids.push(buildCapsuleSolid(seg.start, seg.end, radius));
      estimatedSweptVolumeMm3 += Math.PI * radius * radius * seg.lengthMm;
    }
  }

  const sweptSolid =
    solids.length === 1 ? solids[0] : solids.length > 1 ? union(solids[0]!, solids[1]!, ...solids.slice(2)) : undefined;

  let machinedStock: Solid | undefined;
  const parts = [];

  if (options.stock) {
    const { sizeX, sizeY, sizeZ, originX = 0, originY = 0, originZ = -sizeZ } = options.stock;
    const rawStock = translate(box({ width: sizeX, depth: sizeY, height: sizeZ }), [
      originX + sizeX / 2,
      originY + sizeY / 2,
      originZ + sizeZ / 2,
    ]);
    machinedStock = sweptSolid ? subtract(rawStock, sweptSolid) : rawStock;
    parts.push(part(machinedStock, { material: "Aluminum" }));
  }

  if (sweptSolid) {
    parts.push(part(sweptSolid, { material: "CarbideSweptVolume" }));
  }

  const asm = assembly(`${summary.programName}_cad`, parts);

  return {
    assembly: asm,
    solids,
    sweptSolid,
    machinedStock,
    estimatedSweptVolumeMm3,
  };
}

export interface GCodeCameraTourStop {
  id: string;
  label: string;
  subtitle?: string | undefined;
  position: [number, number, number];
  target: [number, number, number];
  durationSec: number;
  holdSec?: number | undefined;
  easing?: "auto" | "linear" | "ease-in" | "ease-out" | "smooth" | undefined;
  highlightComponent?: string | undefined;
}

export interface GCodeCameraTour {
  id: string;
  title: string;
  sourceFormat?: string | undefined;
  stops: GCodeCameraTourStop[];
  loop?: boolean | undefined;
}

/**
 * Generates a CNC toolpath chase-cam flythrough tour from a `ToolpathSummary`,
 * framing the workpiece overview followed by cutting passes along the path tangent.
 */
export function toolpathToCameraTour(summary: ToolpathSummary, programName?: string): GCodeCameraTour | null {
  if (!summary.segments || summary.segments.length === 0) return null;

  const bb = summary.boundingBox;
  const cx = (bb.minX + bb.maxX) * 0.5;
  const cy = (bb.minY + bb.maxY) * 0.5;
  const cz = (bb.minZ + bb.maxZ) * 0.5;
  const span = Math.max(10, Math.hypot(bb.maxX - bb.minX, bb.maxY - bb.minY, bb.maxZ - bb.minZ));
  const titleName = programName ?? (summary.programName || "CNC Toolpath");

  const stops: GCodeCameraTourStop[] = [
    {
      id: "gcode-overview",
      label: `Program: ${titleName}`,
      subtitle: `${summary.segments.length} segments · ${summary.cuttingLengthMm.toFixed(1)} mm cut`,
      position: [cx + span * 0.85, cy - span * 0.85, cz + span * 0.72],
      target: [cx, cy, cz],
      durationSec: 2.3,
      holdSec: 1.2,
    },
  ];

  const cutting = summary.segments.filter((s) => s.kind !== "rapid" && s.kind !== "dwell" && s.lengthMm > 1e-4);
  const pool = cutting.length > 0 ? cutting : summary.segments.filter((s) => s.lengthMm > 1e-4);
  const sampleCount = Math.min(4, pool.length);
  const chaseDist = Math.max(8, span * 0.28);

  for (let i = 0; i < sampleCount; i++) {
    const idx = sampleCount === 1 ? 0 : Math.floor((i * (pool.length - 1)) / (sampleCount - 1));
    const seg = pool[idx]!;
    const mx = (seg.start.x + seg.end.x) * 0.5;
    const my = (seg.start.y + seg.end.y) * 0.5;
    const mz = (seg.start.z + seg.end.z) * 0.5;
    const dx = seg.end.x - seg.start.x;
    const dy = seg.end.y - seg.start.y;
    const xyLen = Math.hypot(dx, dy);
    const tx = xyLen > 1e-5 ? dx / xyLen : 1;
    const ty = xyLen > 1e-5 ? dy / xyLen : 0;

    stops.push({
      id: `gcode-pass-${i}-${seg.blockLine}`,
      label: `Cut Pass ${i + 1}: ${seg.kind.toUpperCase()}`,
      subtitle: `Z=${seg.end.z.toFixed(2)} mm · F${Math.round(seg.feedrateMmPerMin)}`,
      position: [
        mx - tx * chaseDist - ty * chaseDist * 0.45,
        my - ty * chaseDist + tx * chaseDist * 0.45,
        mz + chaseDist * 0.65,
      ],
      target: [mx + tx * chaseDist * 0.35, my + ty * chaseDist * 0.35, mz],
      durationSec: 2.0,
      holdSec: 0,
      ...(i > 0 ? { easing: "linear" as const } : {}),
    });
  }

  if (sampleCount > 0) {
    stops.push({
      id: "gcode-reverse-overview",
      label: "Workpiece Reverse Orbit",
      subtitle: `${summary.holeCount} holes · ${(summary.totalCycleTimeSec / 60).toFixed(1)} min`,
      position: [cx - span * 0.82, cy + span * 0.82, cz + span * 0.68],
      target: [cx, cy, cz],
      durationSec: 2.4,
      holdSec: 1.0,
    });
  }

  return {
    id: `gcode:${titleName}:${summary.segments.length}:${summary.cuttingLengthMm.toFixed(1)}`,
    title: `${titleName} Toolpath Flythrough`,
    sourceFormat: "gcode",
    stops,
    loop: true,
  };
}
