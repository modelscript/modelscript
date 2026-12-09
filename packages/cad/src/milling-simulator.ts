// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unified 2.5D Heightfield Block-Milling Simulator & Canonical Machining IR.
 *
 * Provides:
 * - Canonical `MachiningProgram` intermediate representation shared across G-code,
 *   STEP-NC (AP238 / ISO 14649), APT, Excellon, and HPGL.
 * - `HeightfieldMillingEngine` with swept-tool capsule rasterization, keyframe
 *   scrubbing, `prevZ` + `cutTime` buffers for gradually fading cut material.
 * - Browser-safe `parseMachiningSource` auto-detecting and parsing all 5 formats.
 */

export type MachiningToolType = "flat" | "ball" | "bullnose" | "drill" | "face" | "vbit";

export interface MachiningTool {
  id: number;
  name?: string | undefined;
  type: MachiningToolType;
  diameter: number;
  fluteLength: number;
  cornerRadius?: number | undefined;
}

export interface MachiningStock {
  min: [number, number, number];
  max: [number, number, number];
  material?: string | undefined;
}

export type MachiningSegmentKind = "rapid" | "cut" | "plunge";

export interface MachiningSegment {
  kind: MachiningSegmentKind;
  start: [number, number, number];
  end: [number, number, number];
  toolId: number;
  feedRate?: number | undefined;
  spindleRpm?: number | undefined;
  opLabel?: string | undefined;
  sourceLine?: number | undefined;
}

export type MachiningFormat = "gcode" | "step-nc" | "apt" | "excellon" | "hpgl" | "generic";

export interface MachiningProgram {
  name: string;
  format: MachiningFormat;
  units: "mm" | "in";
  stock: MachiningStock;
  tools: Record<number, MachiningTool>;
  segments: MachiningSegment[];
}

export interface HeightfieldMillingOptions {
  resolutionX?: number | undefined;
  resolutionY?: number | undefined;
  keyframeInterval?: number | undefined;
  /** Seconds after which an already-faded cell resets `prevZ` on a subsequent cut (default: 1.5). */
  fadeWindowSec?: number | undefined;
}

export interface MillingFrameState {
  progress: number;
  segmentIndex: number;
  totalSegments: number;
  segmentProgress: number;
  toolPosition: [number, number, number];
  tool: MachiningTool;
  segmentKind: MachiningSegmentKind;
  opLabel?: string | undefined;
  sourceLine?: number | undefined;
  removedVolumeRatio: number;
  dirty: boolean;
}

interface EngineKeyframe {
  segmentIndex: number;
  simTime: number;
  currentZ: Float32Array;
  prevZ: Float32Array;
  cutTime: Float32Array;
}

const DEFAULT_TOOL: MachiningTool = {
  id: 1,
  name: "T1",
  type: "flat",
  diameter: 6,
  fluteLength: 20,
};

/**
 * Infers a bounding stock block from machining segments and tool diameters.
 */
export function inferStockFromSegments(
  segments: readonly MachiningSegment[],
  tools: Readonly<Record<number, MachiningTool>>,
  marginMm = 8,
): MachiningStock {
  if (segments.length === 0) {
    return { min: [-50, -50, -20], max: [50, 50, 0] };
  }

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let maxRadius = 3;
  let lowestCutZ = Infinity;
  let highestCutZ = -Infinity;

  for (const seg of segments) {
    const tool = tools[seg.toolId];
    const r = tool ? Math.max(0.25, tool.diameter * 0.5) : 3;
    if (r > maxRadius) maxRadius = r;

    const pts: readonly [number, number, number][] = [seg.start, seg.end];
    for (const p of pts) {
      if (p[0] < minX) minX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[2] < minZ) minZ = p[2];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] > maxY) maxY = p[1];
      if (p[2] > maxZ) maxZ = p[2];
    }

    if (seg.kind !== "rapid") {
      if (seg.start[2] < lowestCutZ) lowestCutZ = seg.start[2];
      if (seg.end[2] < lowestCutZ) lowestCutZ = seg.end[2];
      if (seg.start[2] > highestCutZ) highestCutZ = seg.start[2];
      if (seg.end[2] > highestCutZ) highestCutZ = seg.end[2];
    }
  }

  if (!Number.isFinite(minX)) {
    return { min: [-50, -50, -20], max: [50, 50, 0] };
  }

  const pad = marginMm + maxRadius;
  const stockTop = Number.isFinite(highestCutZ) ? Math.max(0, highestCutZ + 1.0) : Math.max(0, maxZ);
  const cutFloor = Number.isFinite(lowestCutZ) ? lowestCutZ : minZ;
  const stockDepth = Math.max(10, stockTop - cutFloor + 6.0);
  const stockBottom = stockTop - stockDepth;

  return {
    min: [minX - pad, minY - pad, stockBottom],
    max: [maxX + pad, maxY + pad, stockTop],
  };
}

function toolProfileZOffset(tool: MachiningTool, dist: number, radius: number): number {
  if (tool.type === "ball") {
    const inside = Math.max(0, radius * radius - dist * dist);
    return radius - Math.sqrt(inside);
  }
  if (tool.type === "drill") {
    // 118-degree standard twist drill point angle -> half angle 59 deg -> tan(31 deg) ~ 0.60086
    return dist * 0.60086;
  }
  if (tool.type === "vbit") {
    // 90-degree V-bit -> 45 deg slope
    return dist;
  }
  if (tool.type === "bullnose") {
    const cr = Math.min(radius, Math.max(0.1, tool.cornerRadius ?? radius * 0.25));
    const flatR = Math.max(0, radius - cr);
    if (dist <= flatR) return 0;
    const d = dist - flatR;
    const inside = Math.max(0, cr * cr - d * d);
    return cr - Math.sqrt(inside);
  }
  return 0;
}

/**
 * 2.5D Z-map heightfield milling engine with swept-capsule material removal,
 * periodic keyframe snapshots for instant scrubbing, and `prevZ`/`cutTime` buffers
 * for gradually fading milled material.
 */
export class HeightfieldMillingEngine {
  readonly program: MachiningProgram;
  readonly nx: number;
  readonly ny: number;
  readonly currentZ: Float32Array;
  readonly prevZ: Float32Array;
  readonly cutTime: Float32Array;

  private readonly stockMinX: number;
  private readonly stockMinY: number;
  private readonly stockMinZ: number;
  private readonly stockMaxZ: number;
  private readonly sizeX: number;
  private readonly sizeY: number;
  private readonly cellSizeX: number;
  private readonly cellSizeY: number;
  private readonly keyframeInterval: number;
  private readonly fadeWindowSec: number;
  private readonly keyframes: EngineKeyframe[] = [];

  private lastSegIndex = 0;
  private lastSegU = 0;
  private initialized = false;

  constructor(program: MachiningProgram, options: HeightfieldMillingOptions = {}) {
    this.program = program;
    this.nx = Math.max(16, Math.min(1024, Math.floor(options.resolutionX ?? 256)));
    this.ny = Math.max(16, Math.min(1024, Math.floor(options.resolutionY ?? 256)));
    this.keyframeInterval = Math.max(16, Math.floor(options.keyframeInterval ?? 128));
    this.fadeWindowSec = Math.max(0.1, options.fadeWindowSec ?? 1.5);

    this.stockMinX = program.stock.min[0];
    this.stockMinY = program.stock.min[1];
    this.stockMinZ = program.stock.min[2];
    this.stockMaxZ = program.stock.max[2];
    this.sizeX = Math.max(1e-3, program.stock.max[0] - program.stock.min[0]);
    this.sizeY = Math.max(1e-3, program.stock.max[1] - program.stock.min[1]);
    this.cellSizeX = this.sizeX / (this.nx - 1);
    this.cellSizeY = this.sizeY / (this.ny - 1);

    const totalCells = this.nx * this.ny;
    this.currentZ = new Float32Array(totalCells);
    this.prevZ = new Float32Array(totalCells);
    this.cutTime = new Float32Array(totalCells);

    this.reset();
  }

  reset(): void {
    this.currentZ.fill(this.stockMaxZ);
    this.prevZ.fill(this.stockMaxZ);
    this.cutTime.fill(-1);
    this.keyframes.length = 0;
    this.lastSegIndex = 0;
    this.lastSegU = 0;
    this.initialized = false;
  }

  private resolveTool(toolId: number): MachiningTool {
    const found = this.program.tools[toolId];
    if (found) return found;
    const firstKey = Object.keys(this.program.tools)[0];
    if (firstKey !== undefined) {
      const first = this.program.tools[Number(firstKey)];
      if (first) return first;
    }
    return DEFAULT_TOOL;
  }

  private saveKeyframe(segmentIndex: number, simTime: number): void {
    // Avoid duplicate keyframes for the same segment index
    const existing = this.keyframes.find((k) => k.segmentIndex === segmentIndex);
    if (existing) return;
    this.keyframes.push({
      segmentIndex,
      simTime,
      currentZ: new Float32Array(this.currentZ),
      prevZ: new Float32Array(this.prevZ),
      cutTime: new Float32Array(this.cutTime),
    });
  }

  private restoreBestKeyframe(targetSegmentIndex: number): { segmentIndex: number; simTime: number } {
    let best: EngineKeyframe | null = null;
    for (const kf of this.keyframes) {
      if (kf.segmentIndex <= targetSegmentIndex && (!best || kf.segmentIndex > best.segmentIndex)) {
        best = kf;
      }
    }
    if (!best) {
      this.currentZ.fill(this.stockMaxZ);
      this.prevZ.fill(this.stockMaxZ);
      this.cutTime.fill(-1);
      return { segmentIndex: 0, simTime: 0 };
    }
    this.currentZ.set(best.currentZ);
    this.prevZ.set(best.prevZ);
    this.cutTime.set(best.cutTime);
    return { segmentIndex: best.segmentIndex, simTime: best.simTime };
  }

  private rasterizeSubsegment(seg: MachiningSegment, uStart: number, uEnd: number, stampTime: number): boolean {
    if (seg.kind === "rapid") return false;
    if (uEnd < uStart) return false;

    const tool = this.resolveTool(seg.toolId);
    const radius = Math.max(0.15, tool.diameter * 0.5);

    const x0 = seg.start[0] + (seg.end[0] - seg.start[0]) * uStart;
    const y0 = seg.start[1] + (seg.end[1] - seg.start[1]) * uStart;
    const z0 = seg.start[2] + (seg.end[2] - seg.start[2]) * uStart;

    const x1 = seg.start[0] + (seg.end[0] - seg.start[0]) * uEnd;
    const y1 = seg.start[1] + (seg.end[1] - seg.start[1]) * uEnd;
    const z1 = seg.start[2] + (seg.end[2] - seg.start[2]) * uEnd;

    const minX = Math.min(x0, x1) - radius;
    const maxX = Math.max(x0, x1) + radius;
    const minY = Math.min(y0, y1) - radius;
    const maxY = Math.max(y0, y1) + radius;

    const ix0 = Math.max(0, Math.floor((minX - this.stockMinX) / this.cellSizeX));
    const ix1 = Math.min(this.nx - 1, Math.ceil((maxX - this.stockMinX) / this.cellSizeX));
    const iy0 = Math.max(0, Math.floor((minY - this.stockMinY) / this.cellSizeY));
    const iy1 = Math.min(this.ny - 1, Math.ceil((maxY - this.stockMinY) / this.cellSizeY));

    if (ix1 < ix0 || iy1 < iy0) return false;

    const vx = x1 - x0;
    const vy = y1 - y0;
    const lenSq = vx * vx + vy * vy;
    const rSq = radius * radius;
    const minCutZ = this.stockMinZ;
    let modified = false;

    for (let iy = iy0; iy <= iy1; iy++) {
      const py = this.stockMinY + iy * this.cellSizeY;
      const rowOffset = iy * this.nx;
      for (let ix = ix0; ix <= ix1; ix++) {
        const px = this.stockMinX + ix * this.cellSizeX;
        let s = 0;
        if (lenSq > 1e-10) {
          s = ((px - x0) * vx + (py - y0) * vy) / lenSq;
          if (s < 0) s = 0;
          else if (s > 1) s = 1;
        }
        const cx = x0 + vx * s;
        const cy = y0 + vy * s;
        const dx = px - cx;
        const dy = py - cy;
        const dSq = dx * dx + dy * dy;
        if (dSq > rSq) continue;

        const d = Math.sqrt(dSq);
        const zTip = z0 + (z1 - z0) * s;
        const zCutRaw = zTip + toolProfileZOffset(tool, d, radius);
        const zCut = zCutRaw < minCutZ ? minCutZ : zCutRaw;

        const idx = rowOffset + ix;
        const cur = this.currentZ[idx]!;
        if (zCut < cur - 1e-5) {
          const prevCutT = this.cutTime[idx]!;
          if (prevCutT < 0 || stampTime - prevCutT > this.fadeWindowSec) {
            this.prevZ[idx] = cur;
          }
          this.currentZ[idx] = zCut;
          this.cutTime[idx] = stampTime;
          modified = true;
        }
      }
    }

    return modified;
  }

  /**
   * Computes removed stock material ratio in [0, 1].
   */
  computeRemovedVolumeRatio(): number {
    const totalDepth = this.stockMaxZ - this.stockMinZ;
    if (totalDepth <= 1e-6) return 0;
    let sumRemoved = 0;
    const n = this.currentZ.length;
    for (let i = 0; i < n; i++) {
      const removed = this.stockMaxZ - this.currentZ[i]!;
      if (removed > 0) sumRemoved += removed;
    }
    return Math.min(1, Math.max(0, sumRemoved / (n * totalDepth)));
  }

  /**
   * Advances or scrubs the heightfield state to normalized `progress` in [0, 1]
   * at simulation clock `simTime` (seconds).
   */
  stepToProgress(progress: number, simTime: number): MillingFrameState {
    const segments = this.program.segments;
    const total = segments.length;
    const p = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));

    if (total === 0) {
      const center: [number, number, number] = [
        (this.program.stock.min[0] + this.program.stock.max[0]) * 0.5,
        (this.program.stock.min[1] + this.program.stock.max[1]) * 0.5,
        this.program.stock.max[2] + 5,
      ];
      return {
        progress: p,
        segmentIndex: 0,
        totalSegments: 0,
        segmentProgress: 0,
        toolPosition: center,
        tool: this.resolveTool(1),
        segmentKind: "rapid",
        removedVolumeRatio: 0,
        dirty: !this.initialized,
      };
    }

    const scaled = p * total;
    const targetIndex = p >= 1 ? total - 1 : Math.min(total - 1, Math.floor(scaled));
    const targetU = p >= 1 ? 1 : scaled - targetIndex;

    let dirty = !this.initialized;
    const goingBackward =
      this.initialized &&
      (targetIndex < this.lastSegIndex || (targetIndex === this.lastSegIndex && targetU < this.lastSegU - 1e-6));

    if (!this.initialized || goingBackward) {
      if (goingBackward) {
        const restored = this.restoreBestKeyframe(targetIndex);
        this.lastSegIndex = restored.segmentIndex;
        this.lastSegU = 0;
      } else {
        this.lastSegIndex = 0;
        this.lastSegU = 0;
      }
      dirty = true;
    }

    // Rasterize delta segments from (lastSegIndex, lastSegU) to (targetIndex, targetU)
    for (let i = this.lastSegIndex; i <= targetIndex; i++) {
      const seg = segments[i]!;
      const u0 = i === this.lastSegIndex ? this.lastSegU : 0;
      const u1 = i === targetIndex ? targetU : 1;

      if (i > 0 && i % this.keyframeInterval === 0 && u0 === 0) {
        this.saveKeyframe(i, simTime);
      }

      // If jumping across multiple segments (e.g., scrubbing), stamp past segments slightly older
      // so only the most recent cuts remain actively glowing/fading.
      const lag = targetIndex - i;
      const stampTime = lag > 0 ? Math.max(0, simTime - Math.min(this.fadeWindowSec * 2, lag * 0.04)) : simTime;

      if (u1 > u0) {
        if (this.rasterizeSubsegment(seg, u0, u1, stampTime)) {
          dirty = true;
        }
      }
    }

    this.lastSegIndex = targetIndex;
    this.lastSegU = targetU;
    this.initialized = true;

    const activeSeg = segments[targetIndex]!;
    const toolPosition: [number, number, number] = [
      activeSeg.start[0] + (activeSeg.end[0] - activeSeg.start[0]) * targetU,
      activeSeg.start[1] + (activeSeg.end[1] - activeSeg.start[1]) * targetU,
      activeSeg.start[2] + (activeSeg.end[2] - activeSeg.start[2]) * targetU,
    ];

    return {
      progress: p,
      segmentIndex: targetIndex,
      totalSegments: total,
      segmentProgress: targetU,
      toolPosition,
      tool: this.resolveTool(activeSeg.toolId),
      segmentKind: activeSeg.kind,
      opLabel: activeSeg.opLabel,
      sourceLine: activeSeg.sourceLine,
      removedVolumeRatio: this.computeRemovedVolumeRatio(),
      dirty,
    };
  }
}

// =============================================================================
// Lightweight Browser-Safe Universal Machining Parser
// =============================================================================

function detectFormat(source: string, formatHint?: string): MachiningFormat {
  const hint = (formatHint ?? "").toLowerCase();
  if (hint.includes("step") || hint.includes("ap238") || hint.includes("14649")) return "step-nc";
  if (hint.includes("apt")) return "apt";
  if (hint.includes("excellon") || hint === "drl") return "excellon";
  if (hint.includes("hpgl") || hint === "plt") return "hpgl";
  if (hint.includes("gcode") || hint === "nc" || hint === "cnc") return "gcode";

  const head = source.slice(0, 4096);
  const upper = head.toUpperCase();
  if (
    upper.includes("ISO-10303-21") &&
    (upper.includes("MACHINING_WORKINGSTEP") ||
      upper.includes("MILLING_CUTTING_TOOL") ||
      upper.includes("AP238") ||
      upper.includes("14649") ||
      upper.includes("CUTTER_LOCATION_TRAJECTORY"))
  ) {
    return "step-nc";
  }
  if (/^\s*M48\b/m.test(upper) || /^\s*T\d+C\d+/m.test(upper)) return "excellon";
  if (/\b(?:IN|SP\d+|PA|PR)\s*;/.test(upper) && /\b(?:PU|PD)[\d\s,.-]*;/.test(upper)) return "hpgl";
  if (/^\s*(?:PARTNO|CUTTER\/|GOTO\/|GODLTA\/|FEDRAT\/)/m.test(upper)) return "apt";
  return "gcode";
}

function parseGCodeSource(source: string): MachiningProgram {
  const lines = source.split(/\r?\n/);
  const tools: Record<number, MachiningTool> = {
    1: { id: 1, name: "T1", type: "flat", diameter: 6, fluteLength: 20 },
  };
  const segments: MachiningSegment[] = [];

  let units: "mm" | "in" = "mm";
  let scale = 1.0;
  let absolute = true;
  let motionMode: "G0" | "G1" | "G2" | "G3" | "G81" | "G82" | "G83" = "G0";
  let toolId = 1;
  let feedRate = 500;
  let spindleRpm = 6000;
  let pos: [number, number, number] = [0, 0, 10];
  let explicitStock: MachiningStock | undefined;
  let currentOpLabel: string | undefined;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx] ?? "";
    const lineNum = lineIdx + 1;

    // Extract metadata hints from comments like (STOCK 100 80 20) or (TOOL D=12) or (OP: Rough Pocket)
    const commentMatch = rawLine.match(/\(([^)]+)\)|;\s*(.+)$/);
    if (commentMatch) {
      const commentText = (commentMatch[1] ?? commentMatch[2] ?? "").trim();
      const opMatch = commentText.match(/^(?:OP|OPERATION)\s*[:=-]\s*(.+)$/i);
      if (opMatch?.[1]) currentOpLabel = opMatch[1].trim();
      const stockMatch = commentText.match(/STOCK\s+([0-9.-]+)\s+([0-9.-]+)\s+([0-9.-]+)/i);
      if (stockMatch) {
        const sx = parseFloat(stockMatch[1]!);
        const sy = parseFloat(stockMatch[2]!);
        const sz = parseFloat(stockMatch[3]!);
        if (sx > 0 && sy > 0 && sz > 0) {
          explicitStock = { min: [-sx * 0.5, -sy * 0.5, -sz], max: [sx * 0.5, sy * 0.5, 0] };
        }
      }
      const toolDiaMatch = commentText.match(/TOOL.*?(?:D|DIA|DIAMETER)\s*[=:]?\s*([0-9.]+)/i);
      if (toolDiaMatch?.[1]) {
        const d = parseFloat(toolDiaMatch[1]);
        if (d > 0) {
          const isBall = /ball/i.test(commentText);
          const isDrill = /drill/i.test(commentText);
          const isFace = /face/i.test(commentText);
          tools[toolId] = {
            id: toolId,
            name: `T${toolId}`,
            type: isBall ? "ball" : isDrill ? "drill" : isFace ? "face" : "flat",
            diameter: d,
            fluteLength: Math.max(15, d * 2.5),
          };
        }
      }
    }

    const stripped = rawLine
      .replace(/\([^)]*\)/g, "")
      .replace(/;.*$/, "")
      .trim();
    if (!stripped || stripped.startsWith("%") || stripped.startsWith("O")) continue;

    const wordRegex = /([A-Za-z])([-+]?(?:\d+\.?\d*|\.\d+))/g;
    const words = new Map<string, number>();
    const gCodes: number[] = [];
    let match: RegExpExecArray | null;
    while ((match = wordRegex.exec(stripped)) !== null) {
      const letter = match[1]!.toUpperCase();
      const val = parseFloat(match[2]!);
      if (!Number.isFinite(val)) continue;
      if (letter === "G") gCodes.push(Math.round(val));
      else words.set(letter, val);
    }

    for (const g of gCodes) {
      if (g === 20) {
        units = "in";
        scale = 25.4;
      } else if (g === 21) {
        units = "mm";
        scale = 1.0;
      } else if (g === 90) {
        absolute = true;
      } else if (g === 91) {
        absolute = false;
      } else if (g === 0) motionMode = "G0";
      else if (g === 1) motionMode = "G1";
      else if (g === 2) motionMode = "G2";
      else if (g === 3) motionMode = "G3";
      else if (g === 81) motionMode = "G81";
      else if (g === 82) motionMode = "G82";
      else if (g === 83) motionMode = "G83";
      else if (g === 80) motionMode = "G0";
    }

    if (words.has("T")) {
      toolId = Math.max(1, Math.round(words.get("T")!));
      if (!tools[toolId]) {
        tools[toolId] = { id: toolId, name: `T${toolId}`, type: "flat", diameter: 6, fluteLength: 20 };
      }
    }
    if (words.has("F")) feedRate = words.get("F")! * scale;
    if (words.has("S")) spindleRpm = words.get("S")!;

    const hasAxis = words.has("X") || words.has("Y") || words.has("Z");
    if (!hasAxis) continue;

    const targetX = words.has("X") ? (absolute ? words.get("X")! * scale : pos[0] + words.get("X")! * scale) : pos[0];
    const targetY = words.has("Y") ? (absolute ? words.get("Y")! * scale : pos[1] + words.get("Y")! * scale) : pos[1];
    const targetZ = words.has("Z") ? (absolute ? words.get("Z")! * scale : pos[2] + words.get("Z")! * scale) : pos[2];
    const target: [number, number, number] = [targetX, targetY, targetZ];

    if (motionMode === "G81" || motionMode === "G82" || motionMode === "G83") {
      const rPlane = words.has("R") ? words.get("R")! * scale : pos[2];
      const topPos: [number, number, number] = [targetX, targetY, Math.max(pos[2], rPlane)];
      const holeBottom: [number, number, number] = [targetX, targetY, targetZ];
      segments.push({
        kind: "rapid",
        start: [...pos],
        end: topPos,
        toolId,
        opLabel: currentOpLabel ?? "Drill Rapid",
        sourceLine: lineNum,
      });
      segments.push({
        kind: "plunge",
        start: topPos,
        end: holeBottom,
        toolId,
        feedRate,
        spindleRpm,
        opLabel: currentOpLabel ?? "Drill Cycle",
        sourceLine: lineNum,
      });
      segments.push({
        kind: "rapid",
        start: holeBottom,
        end: topPos,
        toolId,
        opLabel: currentOpLabel ?? "Retract",
        sourceLine: lineNum,
      });
      pos = topPos;
      continue;
    }

    if (motionMode === "G2" || motionMode === "G3") {
      const iOff = (words.get("I") ?? 0) * scale;
      const jOff = (words.get("J") ?? 0) * scale;
      const cx = pos[0] + iOff;
      const cy = pos[1] + jOff;
      const radius = Math.hypot(pos[0] - cx, pos[1] - cy);
      if (radius > 1e-5) {
        const a0 = Math.atan2(pos[1] - cy, pos[0] - cx);
        let a1 = Math.atan2(targetY - cy, targetX - cx);
        const isCw = motionMode === "G2";
        let sweep = isCw ? a0 - a1 : a1 - a0;
        while (sweep <= 1e-6) sweep += Math.PI * 2;
        if (Math.abs(pos[0] - targetX) < 1e-4 && Math.abs(pos[1] - targetY) < 1e-4) {
          sweep = Math.PI * 2;
        }
        const steps = Math.max(6, Math.ceil((sweep / (Math.PI / 2)) * 10));
        let prevPt: [number, number, number] = [...pos];
        for (let k = 1; k <= steps; k++) {
          const t = k / steps;
          const ang = isCw ? a0 - t * sweep : a0 + t * sweep;
          const nextPt: [number, number, number] = [
            cx + radius * Math.cos(ang),
            cy + radius * Math.sin(ang),
            pos[2] + (targetZ - pos[2]) * t,
          ];
          segments.push({
            kind: "cut",
            start: prevPt,
            end: nextPt,
            toolId,
            feedRate,
            spindleRpm,
            opLabel: currentOpLabel,
            sourceLine: lineNum,
          });
          prevPt = nextPt;
        }
        pos = target;
        continue;
      }
    }

    const isRapid = motionMode === "G0";
    const isPlunge = !isRapid && Math.hypot(targetX - pos[0], targetY - pos[1]) < 1e-4 && targetZ < pos[2] - 1e-4;

    segments.push({
      kind: isRapid ? "rapid" : isPlunge ? "plunge" : "cut",
      start: [...pos],
      end: target,
      toolId,
      feedRate: isRapid ? undefined : feedRate,
      spindleRpm: isRapid ? undefined : spindleRpm,
      opLabel: currentOpLabel,
      sourceLine: lineNum,
    });
    pos = target;
  }

  return {
    name: "GCode Program",
    format: "gcode",
    units,
    stock: explicitStock ?? inferStockFromSegments(segments, tools),
    tools,
    segments,
  };
}

function parseAptSource(source: string): MachiningProgram {
  const lines = source.split(/\r?\n/);
  let toolId = 1;
  const tools: Record<number, MachiningTool> = {
    1: { id: 1, name: "APT Cutter", type: "flat", diameter: 10, fluteLength: 25 },
  };
  const segments: MachiningSegment[] = [];
  let pos: [number, number, number] = [0, 0, 20];
  let nextRapid = false;
  let scale = 1.0;
  let units: "mm" | "in" = "mm";
  let partName = "APT Program";

  for (let i = 0; i < lines.length; i++) {
    const raw = (lines[i] ?? "").replace(/\$\$.*$/, "").trim();
    if (!raw) continue;
    const upper = raw.toUpperCase();
    if (upper.startsWith("PARTNO")) {
      partName = raw.slice(6).trim() || partName;
    } else if (upper.startsWith("UNITS/INCHES")) {
      units = "in";
      scale = 25.4;
    } else if (upper.startsWith("UNITS/MM")) {
      units = "mm";
      scale = 1.0;
    } else if (upper.startsWith("CUTTER/")) {
      const nums = raw
        .slice(7)
        .split(",")
        .map((s) => parseFloat(s.trim()))
        .filter((n) => Number.isFinite(n));
      if (nums[0] && nums[0] > 0) {
        const dia = nums[0] * scale;
        const cr = nums[1] ? nums[1] * scale : 0;
        tools[toolId] = {
          id: toolId,
          name: `Cutter Ø${dia.toFixed(1)}`,
          type: cr > 0 ? "bullnose" : "flat",
          diameter: dia,
          cornerRadius: cr || undefined,
          fluteLength: Math.max(20, dia * 2),
        };
      }
    } else if (upper === "RAPID") {
      nextRapid = true;
    } else if (upper.startsWith("GOTO/")) {
      const nums = raw
        .slice(5)
        .split(",")
        .map((s) => parseFloat(s.trim()));
      const x = Number.isFinite(nums[0]) ? nums[0]! * scale : pos[0];
      const y = Number.isFinite(nums[1]) ? nums[1]! * scale : pos[1];
      const z = Number.isFinite(nums[2]) ? nums[2]! * scale : pos[2];
      const end: [number, number, number] = [x, y, z];
      segments.push({
        kind: nextRapid ? "rapid" : Math.hypot(x - pos[0], y - pos[1]) < 1e-4 && z < pos[2] ? "plunge" : "cut",
        start: [...pos],
        end,
        toolId,
        opLabel: nextRapid ? "APT Rapid" : "APT Goto",
        sourceLine: i + 1,
      });
      pos = end;
      nextRapid = false;
    } else if (upper.startsWith("GODLTA/")) {
      const nums = raw
        .slice(7)
        .split(",")
        .map((s) => parseFloat(s.trim()));
      const end: [number, number, number] = [
        pos[0] + (Number.isFinite(nums[0]) ? nums[0]! * scale : 0),
        pos[1] + (Number.isFinite(nums[1]) ? nums[1]! * scale : 0),
        pos[2] + (Number.isFinite(nums[2]) ? nums[2]! * scale : 0),
      ];
      segments.push({
        kind: nextRapid ? "rapid" : "cut",
        start: [...pos],
        end,
        toolId,
        opLabel: "APT Godlta",
        sourceLine: i + 1,
      });
      pos = end;
      nextRapid = false;
    }
  }

  return {
    name: partName,
    format: "apt",
    units,
    stock: inferStockFromSegments(segments, tools),
    tools,
    segments,
  };
}

function parseExcellonSource(source: string): MachiningProgram {
  const lines = source.split(/\r?\n/);
  const tools: Record<number, MachiningTool> = {};
  const segments: MachiningSegment[] = [];
  let isMetric = false;
  let currentTool = 1;
  let pos: [number, number, number] = [0, 0, 3];
  const boardThickness = 1.6;

  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").trim();
    if (!line || line.startsWith(";")) continue;
    const upper = line.toUpperCase();
    if (upper.startsWith("METRIC")) {
      isMetric = true;
      continue;
    }
    if (upper.startsWith("INCH")) {
      isMetric = false;
      continue;
    }
    const toolDef = upper.match(/^T(\d+)C([0-9.]+)/);
    if (toolDef) {
      const id = parseInt(toolDef[1]!, 10);
      const rawDia = parseFloat(toolDef[2]!);
      const diaMm = isMetric ? rawDia : rawDia * 25.4;
      tools[id] = {
        id,
        name: `T${id} Drill`,
        type: "drill",
        diameter: Math.max(0.2, diaMm),
        fluteLength: 10,
      };
      continue;
    }
    const toolSel = upper.match(/^T(\d+)$/);
    if (toolSel) {
      currentTool = parseInt(toolSel[1]!, 10);
      if (!tools[currentTool]) {
        tools[currentTool] = {
          id: currentTool,
          name: `T${currentTool}`,
          type: "drill",
          diameter: 1.0,
          fluteLength: 10,
        };
      }
      continue;
    }
    const coord = upper.match(/X([-+]?[0-9.]+)Y([-+]?[0-9.]+)/);
    if (coord) {
      const parseCoord = (s: string): number => {
        if (s.includes(".")) return isMetric ? parseFloat(s) : parseFloat(s) * 25.4;
        const v = parseInt(s, 10);
        return isMetric ? v * 0.001 : v * 0.0001 * 25.4;
      };
      const x = parseCoord(coord[1]!);
      const y = parseCoord(coord[2]!);
      const safePos: [number, number, number] = [x, y, 2];
      const bottomPos: [number, number, number] = [x, y, -boardThickness];
      segments.push({
        kind: "rapid",
        start: [...pos],
        end: safePos,
        toolId: currentTool,
        opLabel: `T${currentTool} Rapid`,
        sourceLine: i + 1,
      });
      segments.push({
        kind: "plunge",
        start: safePos,
        end: bottomPos,
        toolId: currentTool,
        opLabel: `T${currentTool} Drill`,
        sourceLine: i + 1,
      });
      segments.push({
        kind: "rapid",
        start: bottomPos,
        end: safePos,
        toolId: currentTool,
        opLabel: `T${currentTool} Retract`,
        sourceLine: i + 1,
      });
      pos = safePos;
    }
  }

  if (Object.keys(tools).length === 0) {
    tools[1] = { id: 1, name: "T1 Drill", type: "drill", diameter: 1.0, fluteLength: 10 };
  }

  const stock = inferStockFromSegments(segments, tools, 4);
  stock.min[2] = -boardThickness;
  stock.max[2] = 0;

  return {
    name: "Excellon Drill Program",
    format: "excellon",
    units: "mm",
    stock,
    tools,
    segments,
  };
}

function parseHpglSource(source: string): MachiningProgram {
  const cmds = source.split(";");
  const tools: Record<number, MachiningTool> = {
    1: { id: 1, name: "Pen/Engraver 1", type: "vbit", diameter: 1.2, fluteLength: 10 },
  };
  const segments: MachiningSegment[] = [];
  const scaleToMm = 0.025; // 40 plotter units per mm
  const cutDepth = -1.0;
  const safeZ = 3.0;
  let penDown = false;
  let penId = 1;
  let relative = false;
  let pos: [number, number, number] = [0, 0, safeZ];

  for (const rawCmd of cmds) {
    const cmd = rawCmd.trim().toUpperCase();
    if (cmd.length < 2) continue;
    const mn = cmd.slice(0, 2);
    const argStr = cmd.slice(2).trim();
    const nums = argStr
      ? argStr
          .split(/[\s,]+/)
          .map((s) => parseFloat(s))
          .filter((n) => Number.isFinite(n))
      : [];

    if (mn === "PA") {
      relative = false;
    } else if (mn === "PR") {
      relative = true;
    } else if (mn === "SP") {
      penId = Math.max(1, Math.round(nums[0] ?? 1));
      if (!tools[penId]) {
        tools[penId] = { id: penId, name: `Pen ${penId}`, type: "vbit", diameter: 1.2, fluteLength: 10 };
      }
      continue;
    } else if (mn === "PU" || mn === "PD") {
      const targetDown = mn === "PD";
      if (targetDown !== penDown) {
        const nextZ = targetDown ? cutDepth : safeZ;
        const nextPos: [number, number, number] = [pos[0], pos[1], nextZ];
        segments.push({
          kind: targetDown ? "plunge" : "rapid",
          start: [...pos],
          end: nextPos,
          toolId: penId,
          opLabel: targetDown ? "Pen Down" : "Pen Up",
        });
        pos = nextPos;
        penDown = targetDown;
      }
    } else {
      continue;
    }

    for (let i = 0; i + 1 < nums.length; i += 2) {
      const nx = relative ? pos[0] + nums[i]! * scaleToMm : nums[i]! * scaleToMm;
      const ny = relative ? pos[1] + nums[i + 1]! * scaleToMm : nums[i + 1]! * scaleToMm;
      const nextPos: [number, number, number] = [nx, ny, penDown ? cutDepth : safeZ];
      segments.push({
        kind: penDown ? "cut" : "rapid",
        start: [...pos],
        end: nextPos,
        toolId: penId,
        opLabel: penDown ? `Engrave Pen ${penId}` : "Rapid",
      });
      pos = nextPos;
    }
  }

  const stock = inferStockFromSegments(segments, tools, 5);
  stock.min[2] = -5;
  stock.max[2] = 0;

  return {
    name: "HPGL Plot/Engrave",
    format: "hpgl",
    units: "mm",
    stock,
    tools,
    segments,
  };
}

function parseStepNcLight(source: string): MachiningProgram {
  const entities = new Map<number, { name: string; args: string }>();
  const stmtRegex = /#(\d+)\s*=\s*([A-Z0-9_]+)\s*\(([\s\S]*?)\)\s*;/g;
  let m: RegExpExecArray | null;
  while ((m = stmtRegex.exec(source)) !== null) {
    entities.set(parseInt(m[1]!, 10), { name: m[2]!.toUpperCase(), args: m[3]! });
  }

  const readNums = (s: string): number[] => {
    const out: number[] = [];
    const nm = s.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
    if (nm) {
      for (const tok of nm) {
        const v = parseFloat(tok);
        if (Number.isFinite(v)) out.push(v);
      }
    }
    return out;
  };

  const readRefs = (s: string): number[] => {
    const out: number[] = [];
    const rm = s.match(/#(\d+)/g);
    if (rm) {
      for (const tok of rm) out.push(parseInt(tok.slice(1), 10));
    }
    return out;
  };

  const readPoint = (id: number): [number, number, number] | null => {
    const ent = entities.get(id);
    if (!ent || ent.name !== "CARTESIAN_POINT") return null;
    const inner = ent.args.match(/\(([^)]+)\)/);
    const nums = readNums(inner ? inner[1]! : ent.args);
    if (nums.length < 2) return null;
    return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0];
  };

  const tools: Record<number, MachiningTool> = {};
  let nextToolId = 1;
  const toolEntityToId = new Map<number, number>();
  for (const [id, ent] of entities) {
    if (
      ent.name === "MILLING_CUTTING_TOOL" ||
      ent.name === "ENDMILL" ||
      ent.name === "FACEMILL" ||
      ent.name === "BALL_ENDMILL" ||
      ent.name === "TWIST_DRILL"
    ) {
      const nums = readNums(ent.args.replace(/#\d+/g, ""));
      const dia = nums.find((n) => n > 0.2 && n < 200) ?? 10;
      const tType: MachiningToolType =
        ent.name === "BALL_ENDMILL"
          ? "ball"
          : ent.name === "FACEMILL"
            ? "face"
            : ent.name === "TWIST_DRILL"
              ? "drill"
              : "flat";
      tools[nextToolId] = {
        id: nextToolId,
        name: `T${nextToolId} ${ent.name}`,
        type: tType,
        diameter: dia,
        fluteLength: Math.max(20, dia * 2.5),
      };
      toolEntityToId.set(id, nextToolId);
      nextToolId++;
    }
  }
  if (Object.keys(tools).length === 0) {
    tools[1] = { id: 1, name: "T1 STEP-NC Endmill", type: "flat", diameter: 10, fluteLength: 25 };
  }

  let stock: MachiningStock | undefined;
  for (const [, ent] of entities) {
    if (ent.name === "BLOCK") {
      const refs = readRefs(ent.args);
      const nums = readNums(ent.args.replace(/#\d+/g, ""));
      if (nums.length >= 3) {
        let ox = 0;
        let oy = 0;
        let oz = 0;
        if (refs[0]) {
          const ax = entities.get(refs[0]);
          const axRefs = ax ? readRefs(ax.args) : [];
          const pt = axRefs[0] ? readPoint(axRefs[0]) : readPoint(refs[0]);
          if (pt) {
            ox = pt[0];
            oy = pt[1];
            oz = pt[2];
          }
        }
        const sx = Math.abs(nums[0]!);
        const sy = Math.abs(nums[1]!);
        const sz = Math.abs(nums[2]!);
        stock = { min: [ox, oy, oz - sz], max: [ox + sx, oy + sy, oz] };
        break;
      }
    }
  }

  const segments: MachiningSegment[] = [];
  let currentPos: [number, number, number] = [0, 0, 15];
  for (const [, ent] of entities) {
    if (ent.name === "POLYLINE") {
      const refs = readRefs(ent.args);
      const pts: [number, number, number][] = [];
      for (const r of refs) {
        const pt = readPoint(r);
        if (pt) pts.push(pt);
      }
      if (pts.length >= 2) {
        segments.push({
          kind: "rapid",
          start: [...currentPos],
          end: [pts[0]![0], pts[0]![1], Math.max(currentPos[2], pts[0]![2] + 5)],
          toolId: 1,
          opLabel: "STEP-NC Rapid",
        });
        segments.push({
          kind: "plunge",
          start: [pts[0]![0], pts[0]![1], Math.max(currentPos[2], pts[0]![2] + 5)],
          end: pts[0]!,
          toolId: 1,
          opLabel: "STEP-NC Plunge",
        });
        for (let k = 1; k < pts.length; k++) {
          segments.push({
            kind: "cut",
            start: pts[k - 1]!,
            end: pts[k]!,
            toolId: 1,
            opLabel: "STEP-NC Cut",
          });
        }
        currentPos = pts[pts.length - 1]!;
      }
    }
  }

  return {
    name: "STEP-NC Program",
    format: "step-nc",
    units: "mm",
    stock: stock ?? inferStockFromSegments(segments, tools),
    tools,
    segments,
  };
}

/**
 * Browser-safe universal parser that auto-detects and lowers G-code, STEP-NC,
 * APT, Excellon, and HPGL source strings into the canonical `MachiningProgram` IR.
 */
export function parseMachiningSource(source: string, formatHint?: string): MachiningProgram {
  const fmt = detectFormat(source, formatHint);
  if (fmt === "step-nc") return parseStepNcLight(source);
  if (fmt === "apt") return parseAptSource(source);
  if (fmt === "excellon") return parseExcellonSource(source);
  if (fmt === "hpgl") return parseHpglSource(source);
  return parseGCodeSource(source);
}

// =============================================================================
// Machining Physics Telemetry Time-Series Simulator (for Simulate Tab)
// =============================================================================

export interface MachiningTelemetryPoint {
  time: number;
  stepIndex: number;
  x_mm: number;
  y_mm: number;
  z_mm: number;
  feedrate_mm_min: number;
  spindle_rpm: number;
  mrr_cm3_min: number;
  cutting_power_kW: number;
  removed_volume_pct: number;
}

export interface MachiningTelemetryOptions {
  /** Specific cutting energy in J/mm^3 (default: 1.2 for 6061-T6 aluminum). */
  specificCuttingEnergyJPerMm3?: number | undefined;
  /** Rapid traverse feedrate in mm/min (default: 12000). */
  rapidFeedrateMmPerMin?: number | undefined;
  /** Maximum number of telemetry samples returned (default: 400). */
  maxSamples?: number | undefined;
}

/**
 * Simulates time-series machining physics telemetry (tool position, feedrate,
 * spindle speed, Material Removal Rate, cutting power, and removed stock %)
 * across a `MachiningProgram` for plotting in the Simulate tab.
 */
export function simulateMachiningTelemetry(
  program: MachiningProgram,
  options: MachiningTelemetryOptions = {},
): MachiningTelemetryPoint[] {
  const specificEnergy = Math.max(0.1, options.specificCuttingEnergyJPerMm3 ?? 1.2);
  const rapidFeed = Math.max(100, options.rapidFeedrateMmPerMin ?? 12000);
  const maxSamples = Math.max(20, Math.floor(options.maxSamples ?? 400));

  const segments = program.segments;
  if (segments.length === 0) return [];

  const stockTop = program.stock.max[2];
  const stockVolMm3 = Math.max(
    1,
    (program.stock.max[0] - program.stock.min[0]) *
      (program.stock.max[1] - program.stock.min[1]) *
      (program.stock.max[2] - program.stock.min[2]),
  );

  // Use a lightweight 64x64 heightfield pass to track accurate cumulative removed volume %
  const engine = new HeightfieldMillingEngine(program, { resolutionX: 64, resolutionY: 64 });
  const rawPoints: MachiningTelemetryPoint[] = [];
  let elapsedSec = 0;

  const first = segments[0]!;
  rawPoints.push({
    time: 0,
    stepIndex: 0,
    x_mm: first.start[0],
    y_mm: first.start[1],
    z_mm: first.start[2],
    feedrate_mm_min: 0,
    spindle_rpm: first.spindleRpm ?? 0,
    mrr_cm3_min: 0,
    cutting_power_kW: 0,
    removed_volume_pct: 0,
  });

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const dx = seg.end[0] - seg.start[0];
    const dy = seg.end[1] - seg.start[1];
    const dz = seg.end[2] - seg.start[2];
    const length = Math.hypot(dx, dy, dz);

    const tool = program.tools[seg.toolId] ?? DEFAULT_TOOL;
    const isRapid = seg.kind === "rapid";
    const feed = isRapid ? rapidFeed : Math.max(10, seg.feedRate ?? 500);
    const rpm = isRapid ? 0 : Math.max(0, seg.spindleRpm ?? 8000);
    const dt = length > 1e-6 ? length / (feed / 60) : 0.01;
    elapsedSec += dt;

    const frame = engine.stepToProgress((i + 1) / segments.length, elapsedSec);
    const prevRemovedPct = rawPoints[rawPoints.length - 1]!.removed_volume_pct;
    const nextRemovedPct = frame.removedVolumeRatio * 100;
    const deltaRemovedVolMm3 = Math.max(0, ((nextRemovedPct - prevRemovedPct) / 100) * stockVolMm3);

    // Instantaneous MRR (cm^3/min) and cutting power (kW)
    let mrrCm3Min = 0;
    if (!isRapid && dt > 1e-6) {
      if (deltaRemovedVolMm3 > 0) {
        mrrCm3Min = (deltaRemovedVolMm3 / dt) * 0.06; // (mm^3/s) * 60 / 1000
      } else {
        const axialDepth = Math.max(0, stockTop - Math.min(seg.start[2], seg.end[2]));
        const engagementWidth = Math.min(tool.diameter, Math.max(0.5, tool.diameter * 0.5));
        mrrCm3Min = (axialDepth * engagementWidth * feed) / 1000;
      }
    }
    const mrrMm3PerSec = (mrrCm3Min * 1000) / 60;
    const cuttingPowerKw = (mrrMm3PerSec * specificEnergy) / 1000;

    rawPoints.push({
      time: Number(elapsedSec.toFixed(4)),
      stepIndex: i + 1,
      x_mm: seg.end[0],
      y_mm: seg.end[1],
      z_mm: seg.end[2],
      feedrate_mm_min: feed,
      spindle_rpm: rpm,
      mrr_cm3_min: Number(mrrCm3Min.toFixed(4)),
      cutting_power_kW: Number(cuttingPowerKw.toFixed(5)),
      removed_volume_pct: Number(nextRemovedPct.toFixed(3)),
    });
  }

  if (rawPoints.length <= maxSamples) return rawPoints;

  const sampled: MachiningTelemetryPoint[] = [];
  const stride = (rawPoints.length - 1) / (maxSamples - 1);
  for (let i = 0; i < maxSamples; i++) {
    const idx = Math.min(rawPoints.length - 1, Math.round(i * stride));
    sampled.push(rawPoints[idx]!);
  }
  return sampled;
}
