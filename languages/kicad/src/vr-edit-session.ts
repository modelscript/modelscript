// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Headless 3D/VR Interactive PCB Footprint Edit Session.
 *
 * Bridges Three.js Y-up 3D/VR world coordinates (`buildPcb3dScene`) to 2D board
 * millimeter coordinates managed by `PcbEditorController`, providing:
 *   - Exact bidirectional 3D <-> 2D coordinate transforms (`boardMmToVr3d` / `vr3dToBoardMm`)
 *   - Interactive component selection, XZ-plane grab/drag/snap/commit/cancel, & 90°/arbitrary rotation
 *   - Live 3D ratsnest airwire segments & triangulated glowing ribbon mesh (`PCB_VR_Live_Ratsnest`)
 *   - Live 3D selection halo mesh (`PCB_VR_Selected_Footprint`)
 *   - Live 3D DRC callout pins aligned 1:1 with `buildPcb3dScene`
 *   - Undo/Redo transaction parity and KiCad `.kicad_pcb` S-expression serialization
 */

import {
  PcbEditorController,
  type DRCViolation,
  type PCBLayout,
  type PcbCadComponent,
  type RatsnestEdge,
} from "@modelscript/eda/ecad";
import { kicadBoardToPcbLayout } from "./cad-bridge.js";
import { exportToKiCadPcb } from "./export.js";
import { parseKiCadBoard } from "./parser/kicad-parser.js";
import type { EcadVrOverlayPin } from "./vr-overlays.js";

const DEFAULT_TARGET_SPAN_UNITS = 24;

/** 3D/VR world-to-board coordinate frame matching `buildPcb3dScene`. */
export interface VrBoardFrame {
  widthMm: number;
  heightMm: number;
  centerMm: [number, number];
  thicknessMm: number;
  scale: number;
}

/** A single live 3D ratsnest airwire segment in Three.js Y-up coordinates. */
export interface VrRatsnestSegment3D {
  netName: string;
  fromPad: string;
  toPad: string;
  fromWorld: [number, number, number];
  toWorld: [number, number, number];
  lengthMm: number;
}

/** Summary of a footprint in the active 3D/VR edit session. */
export interface VrFootprintSummary {
  refdes: string;
  value: string;
  footprint: string;
  xMm: number;
  yMm: number;
  rotationDeg: number;
  worldPos: [number, number, number];
  padCount: number;
}

/** Snapshot emitted by `PcbVrEditSession` for 3D/VR HUDs and renderers. */
export interface PcbVrEditSnapshot {
  version: number;
  selectedRefdes: string | null;
  isGrabbing: boolean;
  gridMm: number;
  snapToGrid: boolean;
  canUndo: boolean;
  canRedo: boolean;
  footprints: VrFootprintSummary[];
  ratsnestSegments: VrRatsnestSegment3D[];
  totalRatsnestLengthMm: number;
  drcViolationCount: number;
  drcPins: EcadVrOverlayPin[];
  frame: VrBoardFrame;
}

export interface PcbVrEditSessionOptions {
  gridMm?: number | undefined;
  snapToGrid?: boolean | undefined;
  rubberBandOnMove?: boolean | undefined;
  boardThicknessMm?: number | undefined;
}

function computeBoardBoundsMm(layout: PCBLayout): { width: number; height: number; cx: number; cy: number } {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const include = (x: number, y: number, pad = 0): void => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x - pad < minX) minX = x - pad;
    if (x + pad > maxX) maxX = x + pad;
    if (y - pad < minY) minY = y - pad;
    if (y + pad > maxY) maxY = y + pad;
  };

  if (layout.outline && layout.outline.vertices.length >= 3) {
    for (const [x, y] of layout.outline.vertices) include(x, y);
  } else {
    for (const p of layout.pads) include(p.center[0], p.center[1], Math.max(p.width, p.height) + 3);
    for (const t of layout.traces) {
      include(t.start[0], t.start[1], t.width + 2);
      include(t.end[0], t.end[1], t.width + 2);
    }
    for (const c of layout.netlist.components) {
      if (c.placement) include(c.placement.x, c.placement.y, 6);
    }
  }

  if (!Number.isFinite(minX)) {
    minX = 0;
    maxX = 100;
    minY = 0;
    maxY = 60;
  }

  const width = Math.max(10, maxX - minX);
  const height = Math.max(10, maxY - minY);
  return {
    width,
    height,
    cx: (minX + maxX) * 0.5,
    cy: (minY + maxY) * 0.5,
  };
}

function computeStackupThicknessMm(layout: PCBLayout, explicitThicknessMm?: number): number {
  if (explicitThicknessMm !== undefined && Number.isFinite(explicitThicknessMm) && explicitThicknessMm > 0) {
    return explicitThicknessMm;
  }
  const stackup = layout.stackup ?? [];
  if (stackup.length === 0) return 1.6;
  let total = 0;
  for (const sl of stackup) {
    if (typeof sl.thicknessMm === "number" && Number.isFinite(sl.thicknessMm) && sl.thicknessMm > 0) {
      total += sl.thicknessMm;
    }
  }
  return total > 0 ? total : 1.6;
}

/**
 * Computes the Three.js Y-up coordinate frame aligned 1:1 with `buildPcb3dScene`.
 */
export function computeVrBoardFrame(layout: PCBLayout, boardThicknessMm?: number): VrBoardFrame {
  const bounds = computeBoardBoundsMm(layout);
  const maxSpan = Math.max(bounds.width, bounds.height, 10);
  const scale = DEFAULT_TARGET_SPAN_UNITS / maxSpan;
  return {
    widthMm: bounds.width,
    heightMm: bounds.height,
    centerMm: [bounds.cx, bounds.cy],
    thicknessMm: computeStackupThicknessMm(layout, boardThicknessMm),
    scale,
  };
}

/**
 * Maps 2D board `(xMm, yMm)` and vertical height `zHeightMm` into Three.js Y-up world coordinates.
 */
export function boardMmToVr3d(
  xMm: number,
  yMm: number,
  zHeightMm: number,
  frame: VrBoardFrame,
): [number, number, number] {
  const safeX = Number.isFinite(xMm) ? xMm : frame.centerMm[0];
  const safeY = Number.isFinite(yMm) ? yMm : frame.centerMm[1];
  const safeZ = Number.isFinite(zHeightMm) ? zHeightMm : 0;
  return [(safeX - frame.centerMm[0]) * frame.scale, safeZ * frame.scale, (safeY - frame.centerMm[1]) * frame.scale];
}

/**
 * Inverse mapping from Three.js Y-up 3D world `(x, y, z)` XZ plane back into board `(x, y)` mm.
 */
export function vr3dToBoardMm(
  worldPos: readonly [number, number, number],
  frame: VrBoardFrame,
): { x: number; y: number } {
  const scale = frame.scale > 0 ? frame.scale : 1;
  return {
    x: frame.centerMm[0] + worldPos[0] / scale,
    y: frame.centerMm[1] + worldPos[2] / scale,
  };
}

/**
 * Projects 2D ratsnest edges into elevated Three.js 3D airwire segments.
 */
export function buildRatsnest3dSegments(
  ratsnest: readonly RatsnestEdge[],
  frame: VrBoardFrame,
  liftMm = 0.6,
): VrRatsnestSegment3D[] {
  const zMm = frame.thicknessMm * 0.5 + liftMm;
  return ratsnest.map((edge) => ({
    netName: edge.netName,
    fromPad: edge.fromPad,
    toPad: edge.toPad,
    fromWorld: boardMmToVr3d(edge.from.x, edge.from.y, zMm, frame),
    toWorld: boardMmToVr3d(edge.to.x, edge.to.y, zMm, frame),
    lengthMm: edge.lengthMm,
  }));
}

/**
 * Builds a triangulated 3D glowing cyan ribbon mesh for all live ratsnest airwires.
 */
export function buildRatsnest3dMeshComponent(
  segments: readonly VrRatsnestSegment3D[],
  ribbonWidthUnits = 0.14,
): PcbCadComponent | null {
  if (segments.length === 0) return null;

  const verts: number[] = [];
  const norms: number[] = [];
  const indices: number[] = [];
  const halfW = Math.max(0.02, ribbonWidthUnits * 0.5);
  let vertOffset = 0;

  for (const seg of segments) {
    const [x0, y0, z0] = seg.fromWorld;
    const [x1, y1, z1] = seg.toWorld;
    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) continue;

    // Perpendicular lateral vector in the XZ board plane
    const px = (-dz / len) * halfW;
    const pz = (dx / len) * halfW;
    // Slight midpoint arch so overlapping airwires remain legible above copper pads
    const mx = (x0 + x1) * 0.5;
    const my = Math.max(y0, y1) + Math.min(0.45, len * 0.08);
    const mz = (z0 + z1) * 0.5;

    const ringPts: Array<[number, number, number]> = [
      [x0 - px, y0, z0 - pz],
      [x0 + px, y0, z0 + pz],
      [mx - px, my, mz - pz],
      [mx + px, my, mz + pz],
      [x1 - px, y1, z1 - pz],
      [x1 + px, y1, z1 + pz],
    ];

    for (const [vx, vy, vz] of ringPts) {
      verts.push(vx, vy, vz);
      norms.push(0, 1, 0);
    }

    // Two quads (first half + second half)
    indices.push(
      vertOffset + 0,
      vertOffset + 2,
      vertOffset + 1,
      vertOffset + 1,
      vertOffset + 2,
      vertOffset + 3,
      vertOffset + 2,
      vertOffset + 4,
      vertOffset + 3,
      vertOffset + 3,
      vertOffset + 4,
      vertOffset + 5,
    );
    vertOffset += 6;
  }

  if (indices.length === 0) return null;

  return {
    name: "PCB_VR_Live_Ratsnest",
    cad: { uri: "procedural://ecad/vr-ratsnest" },
    shapeType: "mesh",
    proceduralMesh: {
      vertices: new Float32Array(verts),
      normals: new Float32Array(norms),
      indices: new Uint32Array(indices),
      color: [0.15, 0.85, 1.0, 0.92],
      metallic: 0.05,
      roughness: 0.25,
    },
  };
}

/**
 * Builds an elevated glowing amber annular halo around the selected component.
 */
export function buildSelectionRing3dMeshComponent(
  refdes: string,
  xMm: number,
  yMm: number,
  frame: VrBoardFrame,
  radiusMm = 2.6,
): PcbCadComponent {
  const segments = 32;
  const innerR = Math.max(0.5, radiusMm - 0.35) * frame.scale;
  const outerR = Math.max(radiusMm, 0.9) * frame.scale;
  const [cx, cy, cz] = boardMmToVr3d(xMm, yMm, frame.thicknessMm * 0.5 + 0.35, frame);

  const verts: number[] = [];
  const norms: number[] = [];
  const indices: number[] = [];

  for (let i = 0; i <= segments; i++) {
    const theta = (i / segments) * Math.PI * 2;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    verts.push(cx + innerR * cos, cy, cz + innerR * sin);
    norms.push(0, 1, 0);
    verts.push(cx + outerR * cos, cy, cz + outerR * sin);
    norms.push(0, 1, 0);
  }

  for (let i = 0; i < segments; i++) {
    const a = i * 2;
    const b = a + 1;
    const c = a + 2;
    const d = a + 3;
    indices.push(a, c, b, b, c, d);
  }

  return {
    name: `PCB_VR_Selected_Footprint`,
    cad: { uri: `procedural://ecad/vr-selection/${encodeURIComponent(refdes)}` },
    shapeType: "mesh",
    proceduralMesh: {
      vertices: new Float32Array(verts),
      normals: new Float32Array(norms),
      indices: new Uint32Array(indices),
      color: [0.98, 0.72, 0.14, 0.95],
      metallic: 0.1,
      roughness: 0.2,
    },
  };
}

function buildLiveDrcOverlayPins(
  violations: readonly DRCViolation[],
  layout: PCBLayout,
  frame: VrBoardFrame,
): EcadVrOverlayPin[] {
  const padPosByPinKey = new Map<string, [number, number]>();
  const compCountByRef = new Map<string, number>();
  for (const pad of layout.pads) {
    const idx = (compCountByRef.get(pad.component) ?? 0) + 1;
    compCountByRef.set(pad.component, idx);
    padPosByPinKey.set(`${pad.component}.${idx}`, [pad.center[0], pad.center[1]]);
  }
  const compPosByRef = new Map<string, [number, number]>();
  for (const comp of layout.netlist.components) {
    if (comp.placement) {
      compPosByRef.set(comp.name, [comp.placement.x, comp.placement.y]);
    }
  }
  const netSet = new Set(layout.netlist.nets.map((n) => n.id));
  const zLiftMm = frame.thicknessMm * 0.5 + 0.55;

  return violations.map((v, idx) => {
    let xMm = v.position.x;
    let yMm = v.position.y;
    const firstObj = v.affectedObjects[0];
    if (!Number.isFinite(xMm) || !Number.isFinite(yMm) || (v.rule === "unconnected-net" && xMm === 0 && yMm === 0)) {
      const fallback = (firstObj ? (padPosByPinKey.get(firstObj) ?? compPosByRef.get(firstObj)) : undefined) ?? [
        frame.centerMm[0],
        frame.centerMm[1],
      ];
      xMm = fallback[0];
      yMm = fallback[1];
    }

    const refDes = firstObj && compPosByRef.has(firstObj) ? firstObj : undefined;
    const netName = firstObj && netSet.has(firstObj) ? firstObj : undefined;
    const color = v.severity === "error" ? "#ef4444" : v.severity === "warning" ? "#f59e0b" : "#3b82f6";

    return {
      id: `vr-drc-${v.id || idx}`,
      position: boardMmToVr3d(xMm, yMm, zLiftMm, frame),
      label: v.rule,
      title: `DRC: ${v.rule}`,
      subtitle: v.affectedObjects.length > 0 ? v.affectedObjects.join(", ") : "Board layout",
      detail: v.message,
      severity: v.severity,
      kind: "drc",
      ...(refDes !== undefined ? { refDes } : {}),
      ...(netName !== undefined ? { netName } : {}),
      color,
    };
  });
}

interface ActiveGrabState {
  refdes: string;
  startWorld: [number, number, number];
  initialBoardPos: { x: number; y: number };
}

/**
 * Stateful 3D/VR PCB footprint edit session backed by `PcbEditorController`.
 */
export class PcbVrEditSession {
  private readonly controller: PcbEditorController;
  private readonly frame: VrBoardFrame;
  private selectedRefdes: string | null = null;
  private activeGrab: ActiveGrabState | null = null;

  constructor(layout: PCBLayout, options: PcbVrEditSessionOptions = {}) {
    this.frame = computeVrBoardFrame(layout, options.boardThicknessMm);
    this.controller = new PcbEditorController(layout, {
      ...(options.gridMm !== undefined ? { gridMm: options.gridMm } : {}),
      ...(options.snapToGrid !== undefined ? { snapToGrid: options.snapToGrid } : {}),
      ...(options.rubberBandOnMove !== undefined ? { rubberBandOnMove: options.rubberBandOnMove } : {}),
    });
    const firstComp = layout.netlist.components.find((c) => c.placement);
    this.selectedRefdes = firstComp?.name ?? null;
    if (this.selectedRefdes) {
      this.controller.setSelection({ components: [this.selectedRefdes] });
    }
  }

  /** Creates a 3D/VR edit session directly from a `.kicad_pcb` S-expression source string. */
  static fromKiCadSource(source: string, options: PcbVrEditSessionOptions = {}): PcbVrEditSession {
    const board = parseKiCadBoard(source);
    const layout = kicadBoardToPcbLayout(board);
    let boardThicknessMm = options.boardThicknessMm;
    if (boardThicknessMm === undefined && board.stackup.length > 0) {
      let sum = 0;
      for (const sl of board.stackup) {
        if (typeof sl.thicknessMm === "number" && Number.isFinite(sl.thicknessMm)) {
          sum += sl.thicknessMm;
        }
      }
      if (sum > 0) boardThicknessMm = sum;
    }
    return new PcbVrEditSession(layout, {
      ...options,
      ...(boardThicknessMm !== undefined ? { boardThicknessMm } : {}),
    });
  }

  getFrame(): VrBoardFrame {
    return {
      ...this.frame,
      centerMm: [this.frame.centerMm[0], this.frame.centerMm[1]],
    };
  }

  getController(): PcbEditorController {
    return this.controller;
  }

  private resolveFootprintSummaries(): VrFootprintSummary[] {
    const state = this.controller.getState();
    const padCounts = new Map<string, number>();
    const padCentroids = new Map<string, { sx: number; sy: number; count: number }>();

    for (const p of state.layout.pads) {
      padCounts.set(p.component, (padCounts.get(p.component) ?? 0) + 1);
      const agg = padCentroids.get(p.component) ?? { sx: 0, sy: 0, count: 0 };
      agg.sx += p.center[0];
      agg.sy += p.center[1];
      agg.count++;
      padCentroids.set(p.component, agg);
    }

    const zTop = this.frame.thicknessMm * 0.5 + 0.5;
    return state.layout.netlist.components.map((c) => {
      const centroid = padCentroids.get(c.name);
      const xMm =
        c.placement?.x ?? (centroid && centroid.count > 0 ? centroid.sx / centroid.count : this.frame.centerMm[0]);
      const yMm =
        c.placement?.y ?? (centroid && centroid.count > 0 ? centroid.sy / centroid.count : this.frame.centerMm[1]);
      const rotationDeg = c.placement?.angle ?? 0;
      return {
        refdes: c.name,
        value: state.layout.bom?.[c.name]?.value ?? "",
        footprint: c.placement?.footprint ?? "",
        xMm,
        yMm,
        rotationDeg,
        worldPos: boardMmToVr3d(xMm, yMm, zTop, this.frame),
        padCount: padCounts.get(c.name) ?? 0,
      };
    });
  }

  getSnapshot(): PcbVrEditSnapshot {
    const state = this.controller.getState();
    const footprints = this.resolveFootprintSummaries();
    const ratsnestSegments = buildRatsnest3dSegments(state.ratsnest, this.frame);
    let totalRatsnestLengthMm = 0;
    for (const seg of ratsnestSegments) {
      totalRatsnestLengthMm += seg.lengthMm;
    }
    const drcPins = buildLiveDrcOverlayPins(state.drcViolations, state.layout, this.frame);

    return {
      version: state.version,
      selectedRefdes: this.selectedRefdes,
      isGrabbing: this.activeGrab !== null,
      gridMm: state.gridMm,
      snapToGrid: state.snapToGrid,
      canUndo: state.canUndo,
      canRedo: state.canRedo,
      footprints,
      ratsnestSegments,
      totalRatsnestLengthMm,
      drcViolationCount: state.drcViolations.length,
      drcPins,
      frame: this.getFrame(),
    };
  }

  selectComponent(refdes: string | null): PcbVrEditSnapshot {
    this.selectedRefdes = refdes;
    this.controller.setSelection({ components: refdes ? [refdes] : [] });
    return this.getSnapshot();
  }

  /**
   * Finds the nearest component within `hitRadiusMm` of the given 3D XZ world coordinates.
   */
  pickComponentAt3d(worldX: number, worldZ: number, hitRadiusMm = 3.5): string | null {
    const boardPt = vr3dToBoardMm([worldX, 0, worldZ], this.frame);
    const summaries = this.resolveFootprintSummaries();
    let bestRef: string | null = null;
    let bestDist = Math.max(0.25, hitRadiusMm);

    for (const fp of summaries) {
      const d = Math.hypot(fp.xMm - boardPt.x, fp.yMm - boardPt.y);
      if (d <= bestDist) {
        bestDist = d;
        bestRef = fp.refdes;
      }
    }
    return bestRef;
  }

  beginGrab(refdes: string, startWorldPos: readonly [number, number, number]): PcbVrEditSnapshot {
    if (this.activeGrab) {
      this.commitGrab();
    }
    const summaries = this.resolveFootprintSummaries();
    const target = summaries.find((fp) => fp.refdes === refdes);
    if (!target) {
      return this.getSnapshot();
    }

    this.selectedRefdes = refdes;
    this.controller.setSelection({ components: [refdes] });
    this.controller.beginTransaction(`VR Move ${refdes}`);
    this.activeGrab = {
      refdes,
      startWorld: [startWorldPos[0], startWorldPos[1], startWorldPos[2]],
      initialBoardPos: { x: target.xMm, y: target.yMm },
    };
    return this.getSnapshot();
  }

  updateGrab(currentWorldPos: readonly [number, number, number]): PcbVrEditSnapshot {
    if (!this.activeGrab) {
      return this.getSnapshot();
    }
    const startBoard = vr3dToBoardMm(this.activeGrab.startWorld, this.frame);
    const curBoard = vr3dToBoardMm(currentWorldPos, this.frame);
    const nextX = this.activeGrab.initialBoardPos.x + (curBoard.x - startBoard.x);
    const nextY = this.activeGrab.initialBoardPos.y + (curBoard.y - startBoard.y);
    this.controller.moveComponent(this.activeGrab.refdes, { x: nextX, y: nextY });
    return this.getSnapshot();
  }

  commitGrab(): PcbVrEditSnapshot {
    if (!this.activeGrab) {
      return this.getSnapshot();
    }
    this.activeGrab = null;
    this.controller.commitTransaction();
    return this.getSnapshot();
  }

  cancelGrab(): PcbVrEditSnapshot {
    if (!this.activeGrab) {
      return this.getSnapshot();
    }
    this.activeGrab = null;
    this.controller.rollbackTransaction();
    return this.getSnapshot();
  }

  moveSelectedBy3d(dxWorld: number, dzWorld: number): PcbVrEditSnapshot {
    if (!this.selectedRefdes) return this.getSnapshot();
    const scale = this.frame.scale > 0 ? this.frame.scale : 1;
    const target = this.resolveFootprintSummaries().find((fp) => fp.refdes === this.selectedRefdes);
    if (!target) return this.getSnapshot();
    this.controller.moveComponent(this.selectedRefdes, {
      x: target.xMm + dxWorld / scale,
      y: target.yMm + dzWorld / scale,
    });
    return this.getSnapshot();
  }

  moveSelectedToBoardMm(xMm: number, yMm: number): PcbVrEditSnapshot {
    if (!this.selectedRefdes) return this.getSnapshot();
    this.controller.moveComponent(this.selectedRefdes, { x: xMm, y: yMm });
    return this.getSnapshot();
  }

  rotateSelected(deltaDeg = 90): PcbVrEditSnapshot {
    if (!this.selectedRefdes) return this.getSnapshot();
    this.controller.rotateComponent(this.selectedRefdes, deltaDeg);
    return this.getSnapshot();
  }

  setGridMm(gridMm: number): PcbVrEditSnapshot {
    this.controller.setGridStep(gridMm);
    return this.getSnapshot();
  }

  setSnapToGrid(snap: boolean): PcbVrEditSnapshot {
    this.controller.setSnapToGrid(snap);
    return this.getSnapshot();
  }

  undo(): PcbVrEditSnapshot {
    if (this.activeGrab) {
      this.cancelGrab();
      return this.getSnapshot();
    }
    this.controller.undo();
    return this.getSnapshot();
  }

  redo(): PcbVrEditSnapshot {
    if (this.activeGrab) {
      this.commitGrab();
    }
    this.controller.redo();
    return this.getSnapshot();
  }

  /**
   * Builds live 3D overlay meshes (ratsnest ribbons + selected component halo)
   * ready to merge with `buildPcb3dScene(...).components`.
   */
  buildOverlayMeshComponents(): PcbCadComponent[] {
    const out: PcbCadComponent[] = [];
    const snap = this.getSnapshot();
    const ratsMesh = buildRatsnest3dMeshComponent(snap.ratsnestSegments);
    if (ratsMesh) {
      out.push(ratsMesh);
    }
    if (this.selectedRefdes) {
      const sel = snap.footprints.find((fp) => fp.refdes === this.selectedRefdes);
      if (sel) {
        out.push(buildSelectionRing3dMeshComponent(sel.refdes, sel.xMm, sel.yMm, this.frame));
      }
    }
    return out;
  }

  /**
   * Serializes the current edited PCB layout back to KiCad 8 `.kicad_pcb` source.
   */
  exportKiCadSource(): string {
    return exportToKiCadPcb(this.controller.getState().layout);
  }
}
