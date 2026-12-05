// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Interactive 2D PCB Editor Canvas (`kicad`, `atopile`, `gerber`).
 *
 * Wraps `@modelscript/cad/ecad`'s `PcbEditorController` with:
 *   - Interactive pan/zoom SVG viewport with exact `screenToBoard` / `boardToScreen` mapping
 *   - Component selection, grid-snapped dragging, and 90° rotation
 *   - Interactive push-and-shove / walkaround / highlight trace routing (`PCBRouter`)
 *   - Via insertion with top/bottom layer toggle
 *   - PathFinder multi-layer autorouting & automated BGA escape fanout
 *   - Live Prim's MST ratsnest & continuous DRC violation overlay
 *   - KiCad `.kicad_pcb` round-trip serialization (`serializePcbLayoutToKiCad`)
 */

import {
  PcbEditorController,
  autoroutePcbLayout,
  buildPcbSpatialIndex,
  fanoutBgaPackages,
  type BomEntry,
  type CopperZone,
  type DRCViolation,
  type ECADPoint,
  type NetlistComponent,
  type ObstacleMode,
  type PCBLayout,
  type PadDefinition,
  type PcbEditorState,
  type PcbSolderMaskColor,
  type PcbSpatialIndex,
  type RatsnestEdge,
  type SpatialBounds,
  type TraceSegment,
} from "@modelscript/eda/ecad";
import { canonicalLayerToKiCad, kicadBoardToPcbLayout, kicadLayerToCanonical } from "@modelscript/kicad/cad-bridge";
import { exportToKiCadPcb } from "@modelscript/kicad/export";
import { parseKiCadBoard } from "@modelscript/kicad/parser";
import { insertLengthTuningMeander, routeDiffPair, segmentLengthMm } from "@modelscript/kicad/routing";
import type { KiCadBoard, KiCadSegment, KiCadVia, KiCadZone } from "@modelscript/kicad/types";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { resolvePcbCrossProbeCenter, type CrossProbeChannel } from "./ecad-cross-probe.js";
import { KiCadFootprintBrowser, placeFootprintInLayout, type FootprintCatalogEntry } from "./KiCadFootprintBrowser.js";
import { FootprintEditorModal } from "./KiCadLibraryEditorModal.js";

// ── Exported Pure Coordinate & Hit-Testing Helpers ──

export interface SvgRectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface BoardViewBox {
  minX: number;
  minY: number;
  width: number;
  height: number;
}

export interface HitPadResult {
  refdes: string;
  padName: string;
  net: string;
  center: ECADPoint;
  layer: string;
}

/**
 * Maps screen client coordinates `(sx, sy)` inside `svgRect` into board space (mm).
 */
export function screenToBoard(sx: number, sy: number, viewBox: BoardViewBox, svgRect: SvgRectLike): ECADPoint {
  if (svgRect.width <= 0 || svgRect.height <= 0) {
    return { x: viewBox.minX, y: viewBox.minY };
  }
  const nx = (sx - svgRect.left) / svgRect.width;
  const ny = (sy - svgRect.top) / svgRect.height;
  return {
    x: viewBox.minX + nx * viewBox.width,
    y: viewBox.minY + ny * viewBox.height,
  };
}

/**
 * Maps board coordinates `(bx, by)` in mm into screen client coordinates inside `svgRect`.
 */
export function boardToScreen(
  bx: number,
  by: number,
  viewBox: BoardViewBox,
  svgRect: SvgRectLike,
): { x: number; y: number } {
  if (viewBox.width <= 0 || viewBox.height <= 0) {
    return { x: svgRect.left, y: svgRect.top };
  }
  const nx = (bx - viewBox.minX) / viewBox.width;
  const ny = (by - viewBox.minY) / viewBox.height;
  return {
    x: svgRect.left + nx * svgRect.width,
    y: svgRect.top + ny * svgRect.height,
  };
}

function resolvePadPinName(
  pad: PadDefinition,
  compIndex: number,
  compPinsMap: ReadonlyMap<string, readonly string[]>,
): string {
  const pins = compPinsMap.get(pad.component);
  if (pins && compIndex < pins.length && pins[compIndex]) {
    return pins[compIndex];
  }
  return String(compIndex + 1);
}

/**
 * Finds the closest pad under `point` (mm) within `toleranceMm`, accounting for pad shape and rotation.
 */
export function findHitPad(layout: PCBLayout, point: ECADPoint, toleranceMm = 0.25): HitPadResult | null {
  const compPinsMap = new Map<string, readonly string[]>();
  for (const comp of layout.netlist.components) {
    compPinsMap.set(comp.name, comp.pins);
  }
  const compCounters = new Map<string, number>();

  let best: HitPadResult | null = null;
  let bestDist = Infinity;

  for (const pad of layout.pads) {
    const idx = compCounters.get(pad.component) ?? 0;
    compCounters.set(pad.component, idx + 1);

    const rawDx = point.x - pad.center[0];
    const rawDy = point.y - pad.center[1];
    let dx = rawDx;
    let dy = rawDy;
    if (pad.rotation) {
      const rad = (-pad.rotation * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      dx = rawDx * cos - rawDy * sin;
      dy = rawDx * sin + rawDy * cos;
    }

    let hit = false;
    if (pad.shape === "circle") {
      const r = Math.max(pad.width, pad.height) * 0.5 + toleranceMm;
      hit = Math.hypot(dx, dy) <= r;
    } else {
      hit = Math.abs(dx) <= pad.width * 0.5 + toleranceMm && Math.abs(dy) <= pad.height * 0.5 + toleranceMm;
    }

    if (hit) {
      const dist = Math.hypot(rawDx, rawDy);
      if (dist < bestDist) {
        bestDist = dist;
        best = {
          refdes: pad.component,
          padName: resolvePadPinName(pad, idx, compPinsMap),
          net: pad.net,
          center: { x: pad.center[0], y: pad.center[1] },
          layer: pad.layer,
        };
      }
    }
  }

  return best;
}

/**
 * Finds the component reference designator at `point` (mm), checking pads first then component footprints.
 */
export function findHitComponent(layout: PCBLayout, point: ECADPoint, toleranceMm = 0.5): string | null {
  const padHit = findHitPad(layout, point, toleranceMm);
  if (padHit && padHit.refdes) {
    return padHit.refdes;
  }

  const padsByComp = new Map<string, PadDefinition[]>();
  for (const pad of layout.pads) {
    if (!pad.component) continue;
    let list = padsByComp.get(pad.component);
    if (!list) {
      list = [];
      padsByComp.set(pad.component, list);
    }
    list.push(pad);
  }

  const candidateNames = new Set<string>();
  for (const comp of layout.netlist.components) {
    if (comp.name) candidateNames.add(comp.name);
  }
  for (const name of padsByComp.keys()) {
    candidateNames.add(name);
  }

  let bestRef: string | null = null;
  let bestDist = Infinity;

  for (const refdes of candidateNames) {
    const comp = layout.netlist.components.find((c) => c.name === refdes);
    const pads = padsByComp.get(refdes) ?? [];
    const bomEntry = layout.bom?.[refdes];

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    const expand = (x: number, y: number, padX = 0, padY = 0) => {
      if (x - padX < minX) minX = x - padX;
      if (x + padX > maxX) maxX = x + padX;
      if (y - padY < minY) minY = y - padY;
      if (y + padY > maxY) maxY = y + padY;
    };

    for (const p of pads) {
      expand(p.center[0], p.center[1], p.width * 0.5, p.height * 0.5);
    }
    if (bomEntry?.fabPolygon && bomEntry.fabPolygon.length > 0) {
      for (const [fx, fy] of bomEntry.fabPolygon) {
        expand(fx, fy);
      }
    }
    if (bomEntry?.bodySizeMm && comp?.placement) {
      expand(comp.placement.x, comp.placement.y, bomEntry.bodySizeMm[0] * 0.5, bomEntry.bodySizeMm[1] * 0.5);
    }

    if (!Number.isFinite(minX)) {
      if (comp?.placement) {
        const d = Math.hypot(point.x - comp.placement.x, point.y - comp.placement.y);
        if (d <= Math.max(1.5, toleranceMm) && d < bestDist) {
          bestDist = d;
          bestRef = refdes;
        }
      }
      continue;
    }

    if (
      point.x >= minX - toleranceMm &&
      point.x <= maxX + toleranceMm &&
      point.y >= minY - toleranceMm &&
      point.y <= maxY + toleranceMm
    ) {
      const cx = (minX + maxX) * 0.5;
      const cy = (minY + maxY) * 0.5;
      const dist = Math.hypot(point.x - cx, point.y - cy);
      if (dist < bestDist) {
        bestDist = dist;
        bestRef = refdes;
      }
    }
  }

  return bestRef;
}

/**
 * Returns unique sorted component reference designators whose pad centers or
 * placement coordinates fall inside the normalized rectangle `rect` (mm).
 */
export function findComponentsInRect(
  layout: PCBLayout,
  rect: { minX: number; minY: number; maxX: number; maxY: number },
): string[] {
  const minX = Math.min(rect.minX, rect.maxX);
  const maxX = Math.max(rect.minX, rect.maxX);
  const minY = Math.min(rect.minY, rect.maxY);
  const maxY = Math.max(rect.minY, rect.maxY);

  if (!Number.isFinite(minX) || !Number.isFinite(maxX) || !Number.isFinite(minY) || !Number.isFinite(maxY)) {
    return [];
  }

  const found = new Set<string>();
  const containsPoint = (x: number, y: number): boolean => x >= minX && x <= maxX && y >= minY && y <= maxY;

  for (const pad of layout.pads) {
    if (pad.component && containsPoint(pad.center[0], pad.center[1])) {
      found.add(pad.component);
    }
  }

  for (const comp of layout.netlist.components) {
    if (comp.name && comp.placement && containsPoint(comp.placement.x, comp.placement.y)) {
      found.add(comp.name);
    }
  }

  return Array.from(found).sort((a, b) => a.localeCompare(b));
}

/**
 * Immutably updates BOM metadata (`value`, `mpn`, `footprint`) for `refdes` in a
 * cloned `PCBLayout` and syncs `placement.footprint` on the matching netlist component.
 */
export function updateComponentMetadata(
  layout: PCBLayout,
  refdes: string,
  patch: {
    value?: string | undefined;
    mpn?: string | undefined;
    footprint?: string | undefined;
  },
): PCBLayout {
  const nextLayout = structuredClone(layout);
  if (!nextLayout.bom) {
    nextLayout.bom = {};
  }

  const comp = nextLayout.netlist.components.find((c) => c.name === refdes);
  const existingBom = nextLayout.bom[refdes];
  const nextBom: BomEntry = existingBom
    ? { ...existingBom }
    : {
        refDes: refdes,
        ...(comp?.placement?.footprint ? { footprint: comp.placement.footprint } : {}),
      };

  if (patch.value !== undefined) {
    nextBom.value = patch.value;
  }
  if (patch.mpn !== undefined) {
    if (patch.mpn === "") {
      delete nextBom.mpn;
    } else {
      nextBom.mpn = patch.mpn;
    }
  }
  if (patch.footprint !== undefined) {
    nextBom.footprint = patch.footprint;
    if (comp?.placement) {
      comp.placement.footprint = patch.footprint;
    }
  }

  nextLayout.bom[refdes] = nextBom;
  return nextLayout;
}

/**
 * Serializes an edited `PCBLayout` back into a KiCad 8 `.kicad_pcb` S-expression string.
 * When `originalBoardSource` is a `(kicad_pcb ...)` document, preserves original footprints,
 * stackup, zones, and board graphics while updating component placements, segments, and vias.
 */
export function serializePcbLayoutToKiCad(layout: PCBLayout, originalBoardSource?: string): string {
  const trimmed = originalBoardSource?.trimStart() ?? "";

  if (trimmed.startsWith("(kicad_pcb")) {
    const board: KiCadBoard = parseKiCadBoard(originalBoardSource!);

    const compByName = new Map<string, NetlistComponent>();
    for (const comp of layout.netlist.components) {
      compByName.set(comp.name, comp);
    }

    const padsByComp = new Map<string, PadDefinition[]>();
    for (const pad of layout.pads) {
      let list = padsByComp.get(pad.component);
      if (!list) {
        list = [];
        padsByComp.set(pad.component, list);
      }
      list.push(pad);
    }

    // Replicate kicadBoardToPcbLayout refdes disambiguation so each footprint matches layout.
    const seenRefs = new Set<string>();
    let anonCounter = 1;
    for (const fp of board.footprints) {
      let ref = fp.refDes || fp.libId || `FP_${anonCounter}`;
      if (ref === "REF**" || seenRefs.has(ref)) {
        while (seenRefs.has(`${ref === "REF**" ? "MH" : ref}_${anonCounter}`)) anonCounter++;
        ref = `${ref === "REF**" ? "MH" : ref}_${anonCounter++}`;
      }
      seenRefs.add(ref);

      const comp = compByName.get(ref) ?? compByName.get(fp.refDes);
      const compPads = padsByComp.get(ref) ?? padsByComp.get(fp.refDes) ?? [];

      if (comp?.placement) {
        fp.at = [comp.placement.x, comp.placement.y];
        fp.rotation = comp.placement.angle;
        fp.layer = canonicalLayerToKiCad(comp.placement.layer);
      } else if (compPads.length > 0) {
        let sx = 0;
        let sy = 0;
        for (const p of compPads) {
          sx += p.center[0];
          sy += p.center[1];
        }
        fp.at = [sx / compPads.length, sy / compPads.length];
      }

      for (let i = 0; i < fp.pads.length && i < compPads.length; i++) {
        const fpPad = fp.pads[i]!;
        const lp = compPads[i]!;
        fpPad.boardPos = [lp.center[0], lp.center[1]];
        if (lp.rotation !== undefined) {
          fpPad.rotation = lp.rotation;
          fpPad.hasExplicitRotation = true;
        }
        fpPad.netName = lp.net;
      }
    }

    // Preserve existing net IDs and allocate sequential IDs for new nets.
    const netIdByName = new Map<string, number>([["", 0]]);
    let maxNetId = 0;
    for (const n of board.nets) {
      if (n.id > maxNetId) maxNetId = n.id;
      if (n.name && !netIdByName.has(n.name)) {
        netIdByName.set(n.name, n.id);
      }
    }
    const ensureNetId = (name: string): number => {
      if (!name) return 0;
      const existing = netIdByName.get(name);
      if (existing !== undefined) return existing;
      const nextId = ++maxNetId;
      netIdByName.set(name, nextId);
      board.nets.push({ id: nextId, name });
      return nextId;
    };

    for (const n of layout.netlist.nets) ensureNetId(n.id);
    for (const p of layout.pads) ensureNetId(p.net);
    for (const z of layout.zones ?? []) ensureNetId(z.net);

    const segments: KiCadSegment[] = layout.traces.map((t) => ({
      start: [t.start[0], t.start[1]],
      end: [t.end[0], t.end[1]],
      width: t.width,
      layer: canonicalLayerToKiCad(t.layer),
      netId: ensureNetId(t.net),
      netName: t.net,
    }));
    board.segments = segments;

    const vias: KiCadVia[] = layout.vias.map((v) => ({
      at: [v.center[0], v.center[1]],
      size: v.drill + 2 * v.annularRing,
      drill: v.drill,
      layers:
        v.layers && v.layers.length >= 2
          ? [canonicalLayerToKiCad(v.layers[0]), canonicalLayerToKiCad(v.layers[1])]
          : ["F.Cu", "B.Cu"],
      netId: ensureNetId(v.net),
      netName: v.net,
    }));
    board.vias = vias;

    if (layout.zones !== undefined) {
      const zones: KiCadZone[] = layout.zones.map((z) => ({
        netId: ensureNetId(z.net),
        netName: z.net,
        layer: canonicalLayerToKiCad(z.layer),
        ...(z.clearance !== undefined ? { clearance: z.clearance } : {}),
        vertices: z.vertices.map(([x, y]) => [x, y] as [number, number]),
        ...(z.filledPolygons
          ? {
              filledPolygons: z.filledPolygons.map((poly) => ({
                layer: canonicalLayerToKiCad(z.layer),
                vertices: poly.map(([x, y]) => [x, y] as [number, number]),
              })),
            }
          : {}),
      }));
      board.zones = zones;
    }

    if (layout.outline && layout.outline.vertices.length >= 3) {
      board.outline = layout.outline.vertices.map(([x, y]) => [x, y] as [number, number]);
      if (layout.outline.holes) {
        board.outlineHoles = layout.outline.holes.map((h) => h.map(([x, y]) => [x, y] as [number, number]));
      }
    }

    const mergedLayout = kicadBoardToPcbLayout(board);
    if (layout.bom) {
      mergedLayout.bom = { ...(mergedLayout.bom ?? {}), ...layout.bom };
    }
    return exportToKiCadPcb(mergedLayout);
  }

  // Fallback for atopile, gerber, or synthetic layouts: ensure every pad's component is represented.
  const existingComps = new Set(layout.netlist.components.map((c) => c.name));
  const extraPadsByComp = new Map<string, PadDefinition[]>();
  const normalizedPads = layout.pads.map((p) => ({
    ...p,
    center: [p.center[0], p.center[1]] as [number, number],
    component: p.component || "BOARD",
  }));

  for (const p of normalizedPads) {
    if (!existingComps.has(p.component)) {
      let arr = extraPadsByComp.get(p.component);
      if (!arr) {
        arr = [];
        extraPadsByComp.set(p.component, arr);
      }
      arr.push(p);
    }
  }

  if (extraPadsByComp.size === 0) {
    return exportToKiCadPcb(layout);
  }

  const syntheticComponents: NetlistComponent[] = [];
  for (const [compName, pads] of extraPadsByComp) {
    let sx = 0;
    let sy = 0;
    for (const p of pads) {
      sx += p.center[0];
      sy += p.center[1];
    }
    syntheticComponents.push({
      name: compName,
      pins: pads.map((_, idx) => String(idx + 1)),
      placement: {
        footprint: "ModelScript:Generic",
        layer: pads[0]?.layer ?? "TopCopper",
        x: sx / pads.length,
        y: sy / pads.length,
        angle: 0,
      },
    });
  }

  const normalizedLayout: PCBLayout = {
    ...layout,
    pads: normalizedPads,
    netlist: {
      ...layout.netlist,
      components: [...layout.netlist.components, ...syntheticComponents],
    },
  };
  return exportToKiCadPcb(normalizedLayout);
}

// ── Exported Copper Zone, Diff-Pair & Meander Layout Helpers ──

const DIFF_PAIR_SUFFIX_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["_DP", "_DN"],
  ["_dp", "_dn"],
  ["_POS", "_NEG"],
  ["_pos", "_neg"],
  ["_P", "_N"],
  ["_p", "_n"],
  [".P", ".N"],
  [".p", ".n"],
  ["-P", "-N"],
  ["-p", "-n"],
  ["+", "-"],
  ["_H", "_L"],
  ["_h", "_l"],
];

/**
 * Finds the matching differential-pair partner net name in `allNets` using
 * standard positive/negative naming suffixes (`_P`/`_N`, `_DP`/`_DN`, `+`/`-`,
 * `_POS`/`_NEG`, `.P`/`.N`, `_H`/`_L`). Returns `null` when unpaired.
 */
export function findDiffPairPartnerNet(netName: string, allNets: readonly string[]): string | null {
  const trimmed = netName.trim();
  if (!trimmed) return null;

  const exactSet = new Set<string>();
  const lowerToOriginal = new Map<string, string>();
  for (const n of allNets) {
    const t = n.trim();
    if (!t) continue;
    exactSet.add(t);
    const lower = t.toLowerCase();
    if (!lowerToOriginal.has(lower)) {
      lowerToOriginal.set(lower, t);
    }
  }

  for (const [pos, neg] of DIFF_PAIR_SUFFIX_PAIRS) {
    if (trimmed.endsWith(pos)) {
      const candidate = trimmed.slice(0, trimmed.length - pos.length) + neg;
      if (candidate !== trimmed && exactSet.has(candidate)) {
        return candidate;
      }
    }
    if (trimmed.endsWith(neg)) {
      const candidate = trimmed.slice(0, trimmed.length - neg.length) + pos;
      if (candidate !== trimmed && exactSet.has(candidate)) {
        return candidate;
      }
    }
  }

  const trimmedLower = trimmed.toLowerCase();
  for (const [pos, neg] of DIFF_PAIR_SUFFIX_PAIRS) {
    const posLower = pos.toLowerCase();
    const negLower = neg.toLowerCase();
    if (trimmedLower.endsWith(posLower)) {
      const candidateLower = trimmedLower.slice(0, trimmedLower.length - posLower.length) + negLower;
      const match = lowerToOriginal.get(candidateLower);
      if (match !== undefined && match !== trimmed) {
        return match;
      }
    }
    if (trimmedLower.endsWith(negLower)) {
      const candidateLower = trimmedLower.slice(0, trimmedLower.length - negLower.length) + posLower;
      const match = lowerToOriginal.get(candidateLower);
      if (match !== undefined && match !== trimmed) {
        return match;
      }
    }
  }

  return null;
}

function roundCoord(val: number): number {
  return Math.round(val * 1e6) / 1e6;
}

/**
 * Validates, deduplicates, and appends a `CopperZone` polygon to a cloned `PCBLayout`.
 */
export function appendCopperZone(
  layout: PCBLayout,
  vertices: readonly ECADPoint[],
  options: { net: string; layer: string; clearanceMm?: number | undefined },
): PCBLayout {
  if (vertices.length < 3) {
    throw new Error(`Copper zone requires at least 3 vertices (got ${vertices.length})`);
  }

  const cleaned: [number, number][] = [];
  for (const pt of vertices) {
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    const x = roundCoord(pt.x);
    const y = roundCoord(pt.y);
    const prev = cleaned[cleaned.length - 1];
    if (!prev || Math.hypot(x - prev[0], y - prev[1]) > 1e-5) {
      cleaned.push([x, y]);
    }
  }

  if (cleaned.length >= 2) {
    const first = cleaned[0]!;
    const last = cleaned[cleaned.length - 1]!;
    if (Math.hypot(last[0] - first[0], last[1] - first[1]) <= 1e-5) {
      cleaned.pop();
    }
  }

  if (cleaned.length < 3) {
    throw new Error(`Copper zone requires at least 3 distinct vertices (got ${cleaned.length})`);
  }

  const nextLayout = structuredClone(layout);
  const zone: CopperZone = {
    net: options.net,
    layer: options.layer,
    vertices: cleaned,
    ...(options.clearanceMm !== undefined ? { clearance: Math.max(0, options.clearanceMm) } : {}),
  };
  nextLayout.zones = [...(nextLayout.zones ?? []), zone];
  return nextLayout;
}

function createTempKiCadBoard(layout: PCBLayout): KiCadBoard {
  const nets: KiCadBoard["nets"] = [{ id: 0, name: "" }];
  const netIds = new Map<string, number>([["", 0]]);
  let nextNetId = 1;
  const ensureNetId = (name: string): number => {
    if (!name) return 0;
    const existing = netIds.get(name);
    if (existing !== undefined) return existing;
    const id = nextNetId++;
    netIds.set(name, id);
    nets.push({ id, name });
    return id;
  };

  for (const n of layout.netlist.nets) ensureNetId(n.id);
  for (const p of layout.pads) ensureNetId(p.net);
  for (const t of layout.traces) ensureNetId(t.net);
  for (const v of layout.vias) ensureNetId(v.net);
  for (const z of layout.zones ?? []) ensureNetId(z.net);

  return {
    kind: "kicad_pcb",
    version: "20240108",
    generator: "modelscript",
    layers: [
      { id: 0, name: "F.Cu", type: "signal" },
      { id: 31, name: "B.Cu", type: "signal" },
    ],
    stackup: [],
    nets,
    footprints: [],
    segments: layout.traces.map((t) => ({
      start: [t.start[0], t.start[1]],
      end: [t.end[0], t.end[1]],
      width: t.width,
      layer: canonicalLayerToKiCad(t.layer),
      netId: ensureNetId(t.net),
      netName: t.net,
    })),
    arcs: (layout.arcs ?? []).map((a) => ({
      start: [a.start[0], a.start[1]],
      mid: [a.mid[0], a.mid[1]],
      end: [a.end[0], a.end[1]],
      width: a.width,
      layer: canonicalLayerToKiCad(a.layer),
      netId: ensureNetId(a.net),
      netName: a.net,
    })),
    vias: layout.vias.map((v) => ({
      at: [v.center[0], v.center[1]],
      size: v.drill + 2 * v.annularRing,
      drill: v.drill,
      layers:
        v.layers && v.layers.length >= 2
          ? [canonicalLayerToKiCad(v.layers[0]), canonicalLayerToKiCad(v.layers[1])]
          : ["F.Cu", "B.Cu"],
      netId: ensureNetId(v.net),
      netName: v.net,
    })),
    zones: [],
    outline: layout.outline ? layout.outline.vertices.map(([x, y]) => [x, y] as [number, number]) : [],
    diagnostics: [],
  };
}

function computePadAabb(pad: PadDefinition): { minX: number; minY: number; maxX: number; maxY: number } {
  const cx = pad.center[0];
  const cy = pad.center[1];
  const hw = Math.max(0, pad.width * 0.5);
  const hh = Math.max(0, pad.height * 0.5);
  if (pad.shape === "circle") {
    const r = Math.max(hw, hh);
    return { minX: cx - r, minY: cy - r, maxX: cx + r, maxY: cy + r };
  }
  const rotDeg = pad.rotation ?? 0;
  if (rotDeg === 0) {
    return { minX: cx - hw, minY: cy - hh, maxX: cx + hw, maxY: cy + hh };
  }
  const theta = (rotDeg * Math.PI) / 180;
  const c = Math.abs(Math.cos(theta));
  const s = Math.abs(Math.sin(theta));
  const ex = hw * c + hh * s;
  const ey = hw * s + hh * c;
  return { minX: cx - ex, minY: cy - ey, maxX: cx + ex, maxY: cy + ey };
}

function padMatchesKiCadLayer(pad: PadDefinition, kiLayer: string): boolean {
  if (pad.drill > 0) return true;
  if (canonicalLayerToKiCad(pad.layer) === kiLayer) return true;
  if (pad.layers) {
    for (const l of pad.layers) {
      const kl = canonicalLayerToKiCad(l);
      if (kl === kiLayer || kl === "*.Cu") return true;
    }
  }
  return false;
}

/**
 * Routes a coupled differential pair (`netP` / `netN`) around foreign pad/trace obstacles
 * using `@modelscript/kicad/routing`'s `routeDiffPair`, appending canonical `TraceSegment`s
 * to a cloned `PCBLayout`.
 */
export function applyDiffPairRouteToLayout(
  layout: PCBLayout,
  options: {
    netP: string;
    netN: string;
    startP: ECADPoint;
    endP: ECADPoint;
    layer?: string | undefined;
    widthMm?: number | undefined;
    spacingMm?: number | undefined;
    startN?: ECADPoint | undefined;
    endN?: ECADPoint | undefined;
  },
): { layout: PCBLayout; segmentsAdded: number; skewMm: number } {
  const targetLayer = options.layer ?? "TopCopper";
  const kiLayer = canonicalLayerToKiCad(targetLayer);
  const tempBoard = createTempKiCadBoard(layout);

  const obstacles: Array<{ minX: number; minY: number; maxX: number; maxY: number }> = [];
  for (const pad of layout.pads) {
    if (pad.net === options.netP || pad.net === options.netN) continue;
    if (!padMatchesKiCadLayer(pad, kiLayer)) continue;
    obstacles.push(computePadAabb(pad));
  }
  for (const tr of layout.traces) {
    if (tr.net === options.netP || tr.net === options.netN) continue;
    if (canonicalLayerToKiCad(tr.layer) !== kiLayer) continue;
    const hw = Math.max(0, tr.width * 0.5);
    obstacles.push({
      minX: Math.min(tr.start[0], tr.end[0]) - hw,
      minY: Math.min(tr.start[1], tr.end[1]) - hw,
      maxX: Math.max(tr.start[0], tr.end[0]) + hw,
      maxY: Math.max(tr.start[1], tr.end[1]) + hw,
    });
  }
  for (const v of layout.vias) {
    if (v.net === options.netP || v.net === options.netN) continue;
    const r = Math.max(0, v.drill * 0.5 + v.annularRing);
    obstacles.push({
      minX: v.center[0] - r,
      minY: v.center[1] - r,
      maxX: v.center[0] + r,
      maxY: v.center[1] + r,
    });
  }

  const prevSegCount = tempBoard.segments.length;
  const res = routeDiffPair(tempBoard, {
    netP: options.netP,
    netN: options.netN,
    layer: kiLayer,
    startP: [options.startP.x, options.startP.y],
    endP: [options.endP.x, options.endP.y],
    ...(options.widthMm !== undefined ? { widthMm: options.widthMm } : {}),
    ...(options.spacingMm !== undefined ? { spacingMm: options.spacingMm } : {}),
    ...(options.startN !== undefined ? { startN: [options.startN.x, options.startN.y] as [number, number] } : {}),
    ...(options.endN !== undefined ? { endN: [options.endN.x, options.endN.y] as [number, number] } : {}),
    obstacles,
  });

  const addedTraces: TraceSegment[] = res.board.segments.slice(prevSegCount).map((seg) => ({
    start: [seg.start[0], seg.start[1]],
    end: [seg.end[0], seg.end[1]],
    width: seg.width,
    layer: targetLayer,
    net: seg.netName,
  }));

  const nextLayout = structuredClone(layout);
  nextLayout.traces = [...nextLayout.traces, ...addedTraces];
  return {
    layout: nextLayout,
    segmentsAdded: res.segmentsAdded,
    skewMm: res.skewMm,
  };
}

/**
 * Computes total routed trace length (mm) for `net` (optionally filtered to `layer`).
 */
export function computeNetTraceLengthMm(layout: PCBLayout, net: string, layer?: string): number {
  const kiLayer = layer !== undefined ? canonicalLayerToKiCad(layer) : undefined;
  let total = 0;
  for (const tr of layout.traces) {
    if (tr.net !== net) continue;
    if (kiLayer !== undefined && canonicalLayerToKiCad(tr.layer) !== kiLayer) continue;
    total += segmentLengthMm({ start: tr.start, end: tr.end });
  }
  return total;
}

/**
 * Inserts a length-tuning serpentine/accordion meander onto the longest qualifying segment
 * of `options.net` using `@modelscript/kicad/routing`'s `insertLengthTuningMeander`.
 */
export function applyMeanderToLayout(
  layout: PCBLayout,
  options: {
    net: string;
    targetLengthMm: number;
    layer?: string | undefined;
    amplitudeMm?: number | undefined;
    pitchMm?: number | undefined;
  },
): { layout: PCBLayout; achievedLengthMm: number; addedLengthMm: number; lobesInserted: number } {
  const tempBoard = createTempKiCadBoard(layout);
  const kiLayer = options.layer !== undefined ? canonicalLayerToKiCad(options.layer) : undefined;

  const res = insertLengthTuningMeander(tempBoard, {
    net: options.net,
    targetLengthMm: options.targetLengthMm,
    ...(kiLayer !== undefined ? { layer: kiLayer } : {}),
    ...(options.amplitudeMm !== undefined ? { amplitudeMm: options.amplitudeMm } : {}),
    ...(options.pitchMm !== undefined ? { pitchMm: options.pitchMm } : {}),
  });

  const nextLayout = structuredClone(layout);
  if (res.lobesInserted > 0) {
    nextLayout.traces = res.board.segments.map((seg) => ({
      start: [seg.start[0], seg.start[1]],
      end: [seg.end[0], seg.end[1]],
      width: seg.width,
      layer:
        options.layer !== undefined && seg.netName === options.net && seg.layer === kiLayer
          ? options.layer
          : kicadLayerToCanonical(seg.layer),
      net: seg.netName,
    }));
  }

  return {
    layout: nextLayout,
    achievedLengthMm: res.achievedLengthMm,
    addedLengthMm: res.addedLengthMm,
    lobesInserted: res.lobesInserted,
  };
}

// ── Styling & Layer Helpers ──

const SOLDERMASK_HEX: Record<PcbSolderMaskColor, string> = {
  green: "#135d32",
  purple: "#4b1f6f",
  blue: "#103771",
  black: "#16181d",
  red: "#851717",
};

const GRID_OPTIONS_MM = [0.1, 0.25, 0.5, 1.27] as const;

export type PcbRenderMode = "auto" | "svg" | "canvas2d";
type ToolMode = "select" | "route" | "via" | "zone" | "diffpair" | "meander" | "place";

function isBottomLayer(layer: string): boolean {
  const lower = layer.toLowerCase();
  return lower === "b.cu" || lower.includes("bottom");
}

function isTopLayer(layer: string): boolean {
  const lower = layer.toLowerCase();
  return lower === "f.cu" || lower.includes("top");
}

function isCopperLayerVisible(layer: string, showTopCu: boolean, showBotCu: boolean): boolean {
  const bot = isBottomLayer(layer);
  const top = isTopLayer(layer);
  if (bot && !showBotCu) return false;
  if (top && !showTopCu) return false;
  if (!bot && !top && !showTopCu && !showBotCu) return false;
  return true;
}

function getLayerCopperColor(layer: string): string {
  if (isBottomLayer(layer)) return "#38bdf8";
  if (isTopLayer(layer)) return "#ef4444";
  if (layer.includes("2")) return "#14b8a6";
  return "#eab308";
}

function resolvePreviewPadFill(
  padLayer: FootprintCatalogEntry["pads"][number]["layer"],
  drill: number,
  isBottomPlacement: boolean,
): string {
  if (padLayer === "Multi" || drill > 0) return "#eab308";
  return (padLayer === "BottomCopper") !== isBottomPlacement ? "#38bdf8" : "#f59e0b";
}

function formatLayerLabel(layer: string): string {
  if (layer === "TopCopper") return "TopCopper (F.Cu)";
  if (layer === "BottomCopper") return "BottomCopper (B.Cu)";
  const ki = canonicalLayerToKiCad(layer);
  return ki !== layer ? `${layer} (${ki})` : layer;
}

function computeBaseBoardBounds(layout: PCBLayout): BoardViewBox {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const include = (x: number, y: number, pad = 2) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x - pad < minX) minX = x - pad;
    if (x + pad > maxX) maxX = x + pad;
    if (y - pad < minY) minY = y - pad;
    if (y + pad > maxY) maxY = y + pad;
  };

  for (const [x, y] of layout.outline?.vertices ?? []) include(x, y, 4);
  for (const p of layout.pads) include(p.center[0], p.center[1], Math.max(p.width, p.height) + 2);
  for (const t of layout.traces) {
    include(t.start[0], t.start[1], 2);
    include(t.end[0], t.end[1], 2);
  }
  for (const v of layout.vias) {
    include(v.center[0], v.center[1], v.drill + v.annularRing * 2 + 1);
  }
  for (const z of layout.zones ?? []) {
    for (const [x, y] of z.vertices) include(x, y, 2);
  }

  if (!Number.isFinite(minX)) {
    return { minX: 0, minY: 0, width: 100, height: 60 };
  }
  return {
    minX,
    minY,
    width: Math.max(10, maxX - minX),
    height: Math.max(10, maxY - minY),
  };
}

function computeViewportViewBox(
  base: BoardViewBox,
  zoom: number,
  panOffset: ECADPoint,
  svgSize: { width: number; height: number },
): BoardViewBox {
  const aspect = svgSize.height > 0 ? svgSize.width / svgSize.height : base.width / base.height;
  const baseAspect = base.width / base.height;

  let fitW = base.width;
  let fitH = base.height;
  if (aspect > baseAspect) {
    fitW = base.height * aspect;
  } else if (aspect > 0) {
    fitH = base.width / aspect;
  }

  const z = Math.max(0.1, zoom);
  const w = fitW / z;
  const h = fitH / z;
  const cx = base.minX + base.width * 0.5 + panOffset.x;
  const cy = base.minY + base.height * 0.5 + panOffset.y;

  return {
    minX: cx - w * 0.5,
    minY: cy - h * 0.5,
    width: w,
    height: h,
  };
}

function resolveComponentOriginForLayout(layout: PCBLayout, refdes: string): ECADPoint {
  const comp = layout.netlist.components.find((c) => c.name === refdes);
  if (comp?.placement) {
    return { x: comp.placement.x, y: comp.placement.y };
  }
  const pads = layout.pads.filter((p) => p.component === refdes);
  if (pads.length > 0) {
    let sx = 0;
    let sy = 0;
    for (const p of pads) {
      sx += p.center[0];
      sy += p.center[1];
    }
    return { x: sx / pads.length, y: sy / pads.length };
  }
  return { x: 0, y: 0 };
}

// ── Interactive PCB Editor Canvas Component ──

export interface InteractivePcbCanvasProps {
  layout: PCBLayout;
  originalSource?: string | undefined;
  projectFiles?: Record<string, string> | undefined;
  dialect: "kicad" | "atopile" | "gerber";
  solderMaskColor: PcbSolderMaskColor;
  colorMode: "dark" | "light";
  crossProbe?: CrossProbeChannel | undefined;
  onApplySource?: ((nextSource: string) => void) | undefined;
  onLayoutChange?: ((nextLayout: PCBLayout) => void) | undefined;
  onUpdateProjectFile?: ((fileName: string, content: string) => void) | undefined;
}

interface ComponentDragState {
  refdes: string;
  startBoardPt: ECADPoint;
  startCompOrigin: ECADPoint;
  hasMoved: boolean;
}

interface PanDragState {
  startClientX: number;
  startClientY: number;
  startPan: ECADPoint;
}

interface MarqueeDragState {
  startPt: ECADPoint;
  currentPt: ECADPoint;
}

interface DiffPairStartState {
  netP: string;
  netN: string;
  startP: ECADPoint;
  startN?: ECADPoint | undefined;
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(Math.max(0, r), w * 0.5, h * 0.5);
  ctx.beginPath();
  if (radius <= 1e-6) {
    ctx.rect(x, y, w, h);
    return;
  }
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.arcTo(x + w, y, x + w, y + radius, radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.arcTo(x + w, y + h, x + w - radius, y + h, radius);
  ctx.lineTo(x + radius, y + h);
  ctx.arcTo(x, y + h, x, y + h - radius, radius);
  ctx.lineTo(x, y + radius);
  ctx.arcTo(x, y, x + radius, y, radius);
  ctx.closePath();
}

function polygonOverlapsBounds(vertices: readonly [number, number][], bounds: SpatialBounds): boolean {
  if (vertices.length === 0) return false;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of vertices) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return maxX >= bounds.minX && minX <= bounds.maxX && maxY >= bounds.minY && minY <= bounds.maxY;
}

export const InteractivePcbCanvas: React.FC<InteractivePcbCanvasProps> = ({
  layout,
  originalSource,
  projectFiles,
  dialect,
  solderMaskColor,
  colorMode,
  crossProbe,
  onApplySource,
  onLayoutChange,
  onUpdateProjectFile,
}) => {
  const isDark = colorMode === "dark";

  const controllerRef = useRef<PcbEditorController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = new PcbEditorController(layout, {
      activeLayer: "TopCopper",
      gridMm: 0.5,
      obstacleMode: "walkaround",
    });
  }

  const [editorState, setEditorState] = useState<PcbEditorState>(() => controllerRef.current!.getState());
  const [toolMode, setToolMode] = useState<ToolMode>("select");
  const [renderMode, setRenderMode] = useState<PcbRenderMode>("auto");
  const [statusMessage, setStatusMessage] = useState<string>("");

  // Multi-select, Marquee, Footprint Drawer & Property Inspector state
  const [selectedComponents, setSelectedComponents] = useState<string[]>(() => [
    ...controllerRef.current!.getState().selection.components,
  ]);
  const [highlightedNet, setHighlightedNet] = useState<string | null>(null);
  const [marqueeBox, setMarqueeBox] = useState<{ start: ECADPoint; end: ECADPoint } | null>(null);
  const [showFootprintDrawer, setShowFootprintDrawer] = useState<boolean>(false);
  const [footprintEditorOpen, setFootprintEditorOpen] = useState<boolean>(false);
  const [selectedFootprint, setSelectedFootprint] = useState<FootprintCatalogEntry | null>(null);
  const [placeRotationDeg, setPlaceRotationDeg] = useState<number>(0);
  const [showInspector, setShowInspector] = useState<boolean>(true);
  const [inspectorValue, setInspectorValue] = useState<string>("");
  const [inspectorMpn, setInspectorMpn] = useState<string>("");
  const [inspectorFootprint, setInspectorFootprint] = useState<string>("");

  // Layer & overlay visibility toggles
  const [showTopCu, setShowTopCu] = useState(true);
  const [showBotCu, setShowBotCu] = useState(true);
  const [showZones, setShowZones] = useState(true);
  const [showPads, setShowPads] = useState(true);
  const [showVias, setShowVias] = useState(true);
  const [showRatsnest, setShowRatsnest] = useState(true);
  const [showDrc, setShowDrc] = useState(true);
  const [showOutline, setShowOutline] = useState(true);

  // Interactive Zone / Diff-Pair / Meander tool states
  const [zoneVertices, setZoneVertices] = useState<ECADPoint[]>([]);
  const [zoneNet, setZoneNet] = useState<string>("GND");
  const [zoneClearanceMm, setZoneClearanceMm] = useState<number>(0.25);

  const [diffPairStart, setDiffPairStart] = useState<DiffPairStartState | null>(null);
  const [diffPairNetP, setDiffPairNetP] = useState<string>("");
  const [diffPairWidthMm, setDiffPairWidthMm] = useState<number>(0.2);
  const [diffPairSpacingMm, setDiffPairSpacingMm] = useState<number>(0.2);
  const [diffPairSkewMm, setDiffPairSkewMm] = useState<number | null>(null);

  const [meanderNet, setMeanderNet] = useState<string>("");
  const [meanderTargetLengthMm, setMeanderTargetLengthMm] = useState<number>(20);
  const [previewCursorPt, setPreviewCursorPt] = useState<ECADPoint | null>(null);

  // Camera pan / zoom state
  const [zoom, setZoom] = useState(1);
  const [panOffset, setPanOffset] = useState<ECADPoint>({ x: 0, y: 0 });
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({ width: 800, height: 420 });

  const viewportContainerRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const compDragRef = useRef<ComponentDragState | null>(null);
  const panDragRef = useRef<PanDragState | null>(null);
  const marqueeDragRef = useRef<MarqueeDragState | null>(null);
  const suppressExternalNotifyRef = useRef(false);
  const lastExternalLayoutRef = useRef<PCBLayout>(layout);
  const onLayoutChangeRef = useRef(onLayoutChange);
  onLayoutChangeRef.current = onLayoutChange;

  // Subscribe to PcbEditorController events
  useEffect(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    setEditorState(ctrl.getState());
    const unsub = ctrl.subscribe((event) => {
      setEditorState(event.state);
      if (event.type === "selection-changed") {
        setSelectedComponents([...event.state.selection.components]);
      } else if (event.type === "layout-updated") {
        const validComps = new Set<string>();
        for (const c of event.state.layout.netlist.components) {
          if (c.name) validComps.add(c.name);
        }
        for (const p of event.state.layout.pads) {
          if (p.component) validComps.add(p.component);
        }
        setSelectedComponents((prev) => {
          const filtered = prev.filter((ref) => validComps.has(ref));
          return filtered.length === prev.length ? prev : filtered;
        });
      }
      if (!suppressExternalNotifyRef.current && (event.type === "layout-updated" || event.type === "route-committed")) {
        onLayoutChangeRef.current?.(event.state.layout);
      }
    });
    return unsub;
  }, []);

  // Sync external layout prop updates without emitting redundant onLayoutChange
  useEffect(() => {
    if (layout === lastExternalLayoutRef.current) return;
    lastExternalLayoutRef.current = layout;
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    suppressExternalNotifyRef.current = true;
    try {
      ctrl.updateLayout(layout, "External layout update");
      setEditorState(ctrl.getState());
    } finally {
      suppressExternalNotifyRef.current = false;
    }
  }, [layout]);

  // Track viewport container size so viewBox aspect matches rendered SVG or Canvas2D viewport
  useEffect(() => {
    const el = viewportContainerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setViewportSize({ width: rect.width, height: rect.height });
      }
    };
    updateSize();
    const ro = new ResizeObserver(() => updateSize());
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Subscribe to cross-probe events originating from the schematic canvas
  useEffect(() => {
    if (!crossProbe) return undefined;
    return crossProbe.subscribe((event) => {
      if (event.source !== "schematic") return;
      const ctrl = controllerRef.current;
      if (!ctrl) return;
      if (event.kind === "clear") {
        setHighlightedNet(null);
        setSelectedComponents([]);
        ctrl.clearSelection();
        return;
      }
      const currentLayout = ctrl.getLayout();
      const center = resolvePcbCrossProbeCenter(event, currentLayout);
      setHighlightedNet(event.netName ?? null);
      if (event.refDes) {
        const hasComp =
          center !== null ||
          currentLayout.netlist.components.some((c) => c.name === event.refDes) ||
          currentLayout.pads.some((p) => p.component === event.refDes);
        if (hasComp) {
          setSelectedComponents([event.refDes]);
          ctrl.setSelection({
            components: [event.refDes],
            pads: [],
            trackIds: [],
            viaIds: [],
          });
        }
      }
      if (center) {
        const bounds = computeBaseBoardBounds(currentLayout);
        setPanOffset({
          x: center.x - (bounds.minX + bounds.width * 0.5),
          y: center.y - (bounds.minY + bounds.height * 0.5),
        });
      }
    });
  }, [crossProbe]);

  // High-density spatial index for fast hit-testing and Canvas2D viewport culling
  const spatialIndex: PcbSpatialIndex = useMemo(() => buildPcbSpatialIndex(editorState.layout), [editorState.layout]);

  const effectiveRenderMode: "svg" | "canvas2d" = useMemo(() => {
    if (renderMode !== "auto") return renderMode;
    return editorState.layout.traces.length + editorState.layout.pads.length > 500 ? "canvas2d" : "svg";
  }, [editorState.layout.pads.length, editorState.layout.traces.length, renderMode]);

  const padPinNames = useMemo(() => {
    const compPinsMap = new Map<string, readonly string[]>();
    for (const comp of editorState.layout.netlist.components) {
      compPinsMap.set(comp.name, comp.pins);
    }
    const compCounters = new Map<string, number>();
    return editorState.layout.pads.map((pad) => {
      const idx = compCounters.get(pad.component) ?? 0;
      compCounters.set(pad.component, idx + 1);
      return resolvePadPinName(pad, idx, compPinsMap);
    });
  }, [editorState.layout]);

  const boardNets = useMemo(() => {
    const nets = new Set<string>();
    for (const n of editorState.layout.netlist.nets) {
      if (n.id) nets.add(n.id);
    }
    for (const p of editorState.layout.pads) {
      if (p.net) nets.add(p.net);
    }
    for (const t of editorState.layout.traces) {
      if (t.net) nets.add(t.net);
    }
    for (const v of editorState.layout.vias) {
      if (v.net) nets.add(v.net);
    }
    for (const z of editorState.layout.zones ?? []) {
      if (z.net) nets.add(z.net);
    }
    return Array.from(nets).sort((a, b) => a.localeCompare(b));
  }, [editorState.layout]);

  const zoneNetOptions = useMemo(() => {
    const opts = new Set<string>(["GND", ...boardNets]);
    return Array.from(opts);
  }, [boardNets]);

  const activeDiffPairNetP = diffPairNetP || boardNets[0] || "";
  const activeDiffPairPartner = useMemo(
    () => (activeDiffPairNetP ? findDiffPairPartnerNet(activeDiffPairNetP, boardNets) : null),
    [activeDiffPairNetP, boardNets],
  );

  const activeMeanderNet = meanderNet || boardNets[0] || "";
  const currentMeanderNetLengthMm = useMemo(
    () => (activeMeanderNet ? computeNetTraceLengthMm(editorState.layout, activeMeanderNet) : 0),
    [activeMeanderNet, editorState.layout],
  );

  const baseBounds = useMemo(() => computeBaseBoardBounds(editorState.layout), [editorState.layout]);
  const viewBox = useMemo(
    () => computeViewportViewBox(baseBounds, zoom, panOffset, viewportSize),
    [baseBounds, zoom, panOffset, viewportSize],
  );

  const availableLayers = useMemo(() => {
    const layers = new Set<string>(["TopCopper", "BottomCopper"]);
    for (const sl of editorState.layout.stackup ?? []) {
      if (sl.type === "CONDUCTOR" && sl.name) {
        layers.add(sl.name);
      }
    }
    for (const tr of editorState.tracks) {
      if (tr.layer) layers.add(tr.layer);
    }
    for (const z of editorState.layout.zones ?? []) {
      if (z.layer) layers.add(z.layer);
    }
    return Array.from(layers);
  }, [editorState.layout.stackup, editorState.layout.zones, editorState.tracks]);

  const palette = useMemo(
    () => ({
      bg: isDark ? "#0d1117" : "#ffffff",
      surface: isDark ? "#161b22" : "#f6f8fa",
      canvasBg: isDark ? "#080c12" : "#0f172a",
      border: isDark ? "#30363d" : "#d0d7de",
      text: isDark ? "#e6edf3" : "#1f2328",
      muted: isDark ? "#8b949e" : "#656d76",
      accent: isDark ? "#38bdf8" : "#0284c7",
      activeBtnBg: isDark ? "rgba(56, 189, 248, 0.18)" : "rgba(14, 165, 233, 0.16)",
      inputBg: isDark ? "#0b0f14" : "#ffffff",
      err: isDark ? "#f85149" : "#cf222e",
      warn: isDark ? "#d29922" : "#9a6700",
      ok: isDark ? "#3fb950" : "#1a7f37",
    }),
    [isDark],
  );

  const getActiveViewportElement = useCallback((): Element | null => {
    if (effectiveRenderMode === "canvas2d" && canvasRef.current) {
      return canvasRef.current;
    }
    return svgRef.current ?? canvasRef.current ?? viewportContainerRef.current;
  }, [effectiveRenderMode]);

  const clientToBoard = useCallback(
    (clientX: number, clientY: number): ECADPoint => {
      const el = getActiveViewportElement();
      if (!el) return { x: viewBox.minX, y: viewBox.minY };
      const rect = el.getBoundingClientRect();
      return screenToBoard(clientX, clientY, viewBox, rect);
    },
    [getActiveViewportElement, viewBox],
  );

  const snapPoint = useCallback((pt: ECADPoint): ECADPoint => {
    const st = controllerRef.current?.getState();
    if (!st || !st.snapToGrid || st.gridMm <= 0) return pt;
    const g = st.gridMm;
    return {
      x: Math.round(pt.x / g) * g,
      y: Math.round(pt.y / g) * g,
    };
  }, []);

  const findHitPadFast = useCallback(
    (pt: ECADPoint, toleranceMm = 0.25): HitPadResult | null => {
      const hits = spatialIndex.hitTestPoint(pt.x, pt.y, toleranceMm);
      for (const hit of hits) {
        if (hit.kind !== "pad") break;
        const pad = editorState.layout.pads[hit.index];
        if (!pad) continue;
        return {
          refdes: pad.component,
          padName: padPinNames[hit.index] ?? String(hit.index + 1),
          net: pad.net,
          center: { x: pad.center[0], y: pad.center[1] },
          layer: pad.layer,
        };
      }
      return null;
    },
    [editorState.layout.pads, padPinNames, spatialIndex],
  );

  const findHitComponentFast = useCallback(
    (pt: ECADPoint, toleranceMm = 0.5): string | null => {
      const padHit = findHitPadFast(pt, toleranceMm);
      if (padHit && padHit.refdes) {
        return padHit.refdes;
      }
      const hits = spatialIndex.hitTestPoint(pt.x, pt.y, toleranceMm);
      for (const hit of hits) {
        if (hit.kind === "component" && hit.component) {
          return hit.component;
        }
      }
      if (editorState.layout.bom) {
        return findHitComponent(editorState.layout, pt, toleranceMm);
      }
      return null;
    },
    [editorState.layout, findHitPadFast, spatialIndex],
  );

  const activeSelectedComponents = useMemo(
    () => (selectedComponents.length > 0 ? selectedComponents : editorState.selection.components),
    [editorState.selection.components, selectedComponents],
  );

  const selectedCompSet = useMemo(() => new Set<string>(activeSelectedComponents), [activeSelectedComponents]);

  const primarySelectedRef = activeSelectedComponents[0] ?? null;

  const inspectedComponent = useMemo(() => {
    if (!primarySelectedRef) return null;
    const comp = editorState.layout.netlist.components.find((c) => c.name === primarySelectedRef);
    const bomEntry = editorState.layout.bom?.[primarySelectedRef];
    const pads = editorState.layout.pads.filter((p) => p.component === primarySelectedRef);
    if (!comp && !bomEntry && pads.length === 0) return null;

    const origin = resolveComponentOriginForLayout(editorState.layout, primarySelectedRef);
    const layer = comp?.placement?.layer ?? pads[0]?.layer ?? "TopCopper";
    const rotation = comp?.placement?.angle ?? pads[0]?.rotation ?? 0;
    const footprint = bomEntry?.footprint ?? comp?.placement?.footprint ?? "";
    const value = bomEntry?.value ?? "";
    const mpn = bomEntry?.mpn ?? "";

    return {
      refdes: primarySelectedRef,
      layer,
      x: origin.x,
      y: origin.y,
      rotation,
      padCount: pads.length,
      value,
      mpn,
      footprint,
    };
  }, [editorState.layout, primarySelectedRef]);

  useEffect(() => {
    if (!inspectedComponent) {
      setInspectorValue("");
      setInspectorMpn("");
      setInspectorFootprint("");
      return;
    }
    setInspectorValue(inspectedComponent.value);
    setInspectorMpn(inspectedComponent.mpn);
    setInspectorFootprint(inspectedComponent.footprint);
  }, [inspectedComponent?.refdes, inspectedComponent?.value, inspectedComponent?.mpn, inspectedComponent?.footprint]);

  // ── Actions ──

  const handleSelectTool = useCallback((nextTool: ToolMode) => {
    const ctrl = controllerRef.current;
    if (ctrl && nextTool !== "route" && ctrl.getState().isRouting) {
      ctrl.cancelRoute();
    }
    if (nextTool !== "zone") {
      setZoneVertices([]);
    }
    if (nextTool !== "diffpair") {
      setDiffPairStart(null);
    }
    if (nextTool !== "select") {
      marqueeDragRef.current = null;
      setMarqueeBox(null);
    }
    setPreviewCursorPt(null);
    setToolMode(nextTool);
  }, []);

  const handleCommitZone = useCallback(
    (vertsOverride?: readonly ECADPoint[]) => {
      const ctrl = controllerRef.current;
      if (!ctrl) return;
      const pts = vertsOverride ?? zoneVertices;
      if (pts.length < 3) {
        setStatusMessage("Zone requires at least 3 vertices");
        return;
      }
      try {
        const current = ctrl.getLayout();
        const layer = ctrl.getState().activeLayer;
        const nextLayout = appendCopperZone(current, pts, {
          net: zoneNet || "GND",
          layer,
          clearanceMm: zoneClearanceMm,
        });
        ctrl.updateLayout(nextLayout, `Add copper zone (${zoneNet || "GND"})`);
        setZoneVertices([]);
        setPreviewCursorPt(null);
        setStatusMessage(`Added ${zoneNet || "GND"} zone on ${layer} (${pts.length} vertices)`);
      } catch (err) {
        setStatusMessage(`Zone error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [zoneClearanceMm, zoneNet, zoneVertices],
  );

  const handleCancelZone = useCallback(() => {
    setZoneVertices([]);
    setPreviewCursorPt(null);
    setStatusMessage("Zone cancelled");
  }, []);

  const handleApplyMeander = useCallback(
    (targetNet?: string) => {
      const ctrl = controllerRef.current;
      if (!ctrl) return;
      const net = targetNet ?? activeMeanderNet;
      if (!net) {
        setStatusMessage("Meander: select or click a net first");
        return;
      }
      try {
        const state = ctrl.getState();
        const activeLayerKiCad = canonicalLayerToKiCad(state.activeLayer);
        const hasSegsOnActiveLayer = state.layout.traces.some(
          (t) => t.net === net && canonicalLayerToKiCad(t.layer) === activeLayerKiCad,
        );
        const res = applyMeanderToLayout(state.layout, {
          net,
          targetLengthMm: meanderTargetLengthMm,
          ...(hasSegsOnActiveLayer ? { layer: state.activeLayer } : {}),
        });
        if (res.lobesInserted > 0) {
          ctrl.updateLayout(res.layout, `Meander tune ${net}`);
          setStatusMessage(
            `Meander '${net}': ${res.achievedLengthMm.toFixed(2)} mm (+${res.addedLengthMm.toFixed(2)} mm, ${res.lobesInserted} lobes)`,
          );
        } else if (res.achievedLengthMm >= meanderTargetLengthMm - 1e-3) {
          setStatusMessage(
            `Meander '${net}': ${res.achievedLengthMm.toFixed(2)} mm already >= target ${meanderTargetLengthMm.toFixed(2)} mm`,
          );
        } else {
          setStatusMessage(`Meander '${net}': ${res.achievedLengthMm.toFixed(2)} mm (no clear straight segment found)`);
        }
      } catch (err) {
        setStatusMessage(`Meander error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [activeMeanderNet, meanderTargetLengthMm],
  );

  const handleRotateSelected = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    const targets = activeSelectedComponents;
    if (targets.length === 0) return;

    if (targets.length === 1) {
      const sel = targets[0]!;
      ctrl.rotateComponent(sel, 90);
      setStatusMessage(`Rotated ${sel} by 90°`);
      return;
    }

    ctrl.beginTransaction(`Rotate ${targets.length} components by 90°`);
    try {
      for (const refdes of targets) {
        ctrl.rotateComponent(refdes, 90);
      }
      ctrl.commitTransaction();
      setStatusMessage(`Rotated ${targets.length} components by 90°`);
    } catch (err) {
      ctrl.rollbackTransaction();
      setStatusMessage(`Rotate error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [activeSelectedComponents]);

  const handleApplyInspectorMetadata = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl || !inspectedComponent) return;
    const nextValue = inspectorValue.trim();
    const nextMpn = inspectorMpn.trim();
    const nextFootprint = inspectorFootprint.trim();

    const nextLayout = updateComponentMetadata(ctrl.getLayout(), inspectedComponent.refdes, {
      value: nextValue,
      mpn: nextMpn,
      ...(nextFootprint ? { footprint: nextFootprint } : {}),
    });
    ctrl.updateLayout(nextLayout, `Update ${inspectedComponent.refdes} metadata`);
    setStatusMessage(`Updated metadata for ${inspectedComponent.refdes}`);
  }, [inspectedComponent, inspectorFootprint, inspectorMpn, inspectorValue]);

  const handleAutoroute = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    try {
      const current = ctrl.getLayout();
      const gridStep = Math.max(0.2, Math.min(0.5, ctrl.getState().gridMm || 0.25));
      const res = autoroutePcbLayout(current, { gridStepMm: gridStep });
      ctrl.updateLayout(res.layout, "PathFinder Autoroute");
      setStatusMessage(
        `Autoroute: ${res.report.routedNets.length} routed, ${res.report.totalSegments} segs, ${res.report.totalVias} vias`,
      );
    } catch (err) {
      setStatusMessage(`Autoroute error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, []);

  const handleBgaFanout = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    try {
      const current = ctrl.getLayout();
      const res = fanoutBgaPackages(current);
      if (res.summaries.length === 0) {
        setStatusMessage("BGA Fanout: no >=3x3 BGA grid detected");
        return;
      }
      ctrl.updateLayout(res.layout, "BGA Fanout");
      setStatusMessage(`BGA Fanout: +${res.tracksAdded} tracks, +${res.viasAdded} vias`);
    } catch (err) {
      setStatusMessage(`BGA Fanout error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, []);

  const handleApplyToSource = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl || !onApplySource) return;
    try {
      const kicadSource = serializePcbLayoutToKiCad(ctrl.getLayout(), originalSource);
      onApplySource(kicadSource);
      setStatusMessage(`Applied layout to ${dialect} source`);
    } catch (err) {
      setStatusMessage(`Serialize error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [dialect, onApplySource, originalSource]);

  const handleFitView = useCallback(() => {
    setZoom(1);
    setPanOffset({ x: 0, y: 0 });
  }, []);

  const findNearestNetAtPoint = useCallback(
    (pt: ECADPoint): string => {
      const current = controllerRef.current?.getState();
      if (!current) return "";
      const hits = spatialIndex.hitTestPoint(pt.x, pt.y, 1.0);
      for (const hit of hits) {
        if (hit.net) return hit.net;
      }
      const selPad = current.selection.pads[0];
      if (selPad) {
        const dotIdx = selPad.indexOf(".");
        const refdes = dotIdx >= 0 ? selPad.slice(0, dotIdx) : selPad;
        const padByComp = current.layout.pads.find((p) => p.component === refdes && p.net);
        if (padByComp?.net) return padByComp.net;
      }
      return "";
    },
    [spatialIndex],
  );

  // ── Pointer & Keyboard Handlers ──

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<SVGSVGElement | HTMLCanvasElement>) => {
      const ctrl = controllerRef.current;
      if (!ctrl) return;

      // Middle mouse, right mouse, or Shift+Click (outside select mode) pans the viewport
      if (e.button === 1 || e.button === 2 || (e.button === 0 && e.shiftKey && toolMode !== "select")) {
        e.preventDefault();
        panDragRef.current = {
          startClientX: e.clientX,
          startClientY: e.clientY,
          startPan: { ...panOffset },
        };
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }

      if (e.button !== 0) return;

      const pt = clientToBoard(e.clientX, e.clientY);
      const state = ctrl.getState();

      if (toolMode === "select") {
        const hitPad = findHitPadFast(pt);
        const hitComp = findHitComponentFast(pt);

        if (e.shiftKey) {
          e.preventDefault();
          if (!hitComp) {
            marqueeDragRef.current = { startPt: pt, currentPt: pt };
            setMarqueeBox({ start: pt, end: pt });
            e.currentTarget.setPointerCapture(e.pointerId);
          } else {
            const exists = activeSelectedComponents.includes(hitComp);
            const nextSelected = exists
              ? activeSelectedComponents.filter((c) => c !== hitComp)
              : [...activeSelectedComponents, hitComp];
            setSelectedComponents(nextSelected);
            ctrl.setSelection({
              components: nextSelected,
              pads: [],
              trackIds: [],
              viaIds: [],
            });
            if (!exists) {
              crossProbe?.emit({
                kind: "component",
                ...(hitComp ? { refDes: hitComp } : {}),
                ...(hitPad?.net ? { netName: hitPad.net } : {}),
                source: "pcb",
              });
            }
          }
          return;
        }

        if (hitComp) {
          setSelectedComponents([hitComp]);
          setHighlightedNet(hitPad?.net ?? null);
          ctrl.setSelection({
            components: [hitComp],
            pads: hitPad ? [`${hitPad.refdes}.${hitPad.padName}`] : [],
            trackIds: [],
            viaIds: [],
          });
          crossProbe?.emit({
            kind: "component",
            ...(hitComp ? { refDes: hitComp } : {}),
            ...(hitPad?.net ? { netName: hitPad.net } : {}),
            source: "pcb",
          });
          compDragRef.current = {
            refdes: hitComp,
            startBoardPt: pt,
            startCompOrigin: resolveComponentOriginForLayout(state.layout, hitComp),
            hasMoved: false,
          };
          e.currentTarget.setPointerCapture(e.pointerId);
        } else {
          setSelectedComponents([]);
          setHighlightedNet(hitPad?.net ?? null);
          ctrl.clearSelection();
          if (hitPad?.net) {
            crossProbe?.emit({
              kind: "component",
              ...(hitPad?.net ? { netName: hitPad.net } : {}),
              source: "pcb",
            });
          }
        }
        return;
      }

      if (toolMode === "place") {
        if (!selectedFootprint) {
          setShowFootprintDrawer(true);
          setStatusMessage("Select a footprint from the Footprints drawer first");
          return;
        }
        const snappedPt = snapPoint(pt);
        const placed = placeFootprintInLayout(ctrl.getLayout(), selectedFootprint, snappedPt, {
          layer: state.activeLayer,
          rotationDeg: placeRotationDeg,
        });
        ctrl.updateLayout(placed.layout, `Place ${placed.refdes} (${selectedFootprint.name})`);
        setSelectedComponents([placed.refdes]);
        ctrl.setSelection({
          components: [placed.refdes],
          pads: [],
          trackIds: [],
          viaIds: [],
        });
        setStatusMessage(
          `Placed ${placed.refdes} (${selectedFootprint.name}) at (${snappedPt.x.toFixed(2)}, ${snappedPt.y.toFixed(2)}) mm`,
        );
        return;
      }

      if (toolMode === "route") {
        const hitPad = findHitPadFast(pt, 0.45);
        if (!state.isRouting) {
          const net = hitPad?.net ?? findNearestNetAtPoint(pt);
          const startPt = hitPad ? hitPad.center : pt;
          const started = ctrl.startRoute(startPt, net, state.activeLayer);
          if (started) {
            setStatusMessage(net ? `Routing net '${net}'` : "Routing trace");
          }
        } else {
          if (hitPad) {
            ctrl.updateRouteCursor(hitPad.center);
            const committed = ctrl.commitRoute();
            setStatusMessage(
              committed.length > 0 ? `Committed ${committed.length} route segment(s)` : "Route cancelled",
            );
          } else {
            ctrl.addRouteWaypoint(pt);
          }
        }
        return;
      }

      if (toolMode === "via") {
        if (state.isRouting) {
          const via = ctrl.insertRouteVia(pt);
          if (via) {
            setStatusMessage(`Inserted route via -> ${ctrl.getState().activeLayer}`);
          }
          return;
        }
        const net = findNearestNetAtPoint(pt);
        ctrl.addVia({
          center: pt,
          drill: 0.3,
          annularRing: 0.15,
          layers: ["TopCopper", "BottomCopper"],
          net,
        });
        if (state.activeLayer === "TopCopper") {
          ctrl.setActiveLayer("BottomCopper");
        } else if (state.activeLayer === "BottomCopper") {
          ctrl.setActiveLayer("TopCopper");
        }
        setStatusMessage(`Placed via${net ? ` (${net})` : ""}`);
        return;
      }

      if (toolMode === "zone") {
        const snapped = snapPoint(pt);
        if (zoneVertices.length >= 3) {
          const first = zoneVertices[0]!;
          const closeThreshold = Math.max(0.5, viewBox.width * 0.015);
          if (Math.hypot(pt.x - first.x, pt.y - first.y) <= closeThreshold) {
            handleCommitZone(zoneVertices);
            return;
          }
        }
        const nextVerts = [...zoneVertices, snapped];
        setZoneVertices(nextVerts);
        setPreviewCursorPt(snapped);
        setStatusMessage(
          `Zone vertex ${nextVerts.length} (${snapped.x.toFixed(2)}, ${snapped.y.toFixed(2)}) — dbl-click or click first vertex to finish`,
        );
        return;
      }

      if (toolMode === "diffpair") {
        const hitPad = findHitPadFast(pt, 0.5);
        if (diffPairStart === null) {
          const netP = hitPad?.net || activeDiffPairNetP || findNearestNetAtPoint(pt);
          if (!netP) {
            setStatusMessage("Diff Pair: click a pad/trace or choose Net P first");
            return;
          }
          const partner = findDiffPairPartnerNet(netP, boardNets);
          if (!partner) {
            setStatusMessage(`Diff Pair: no partner net found for '${netP}'`);
            return;
          }
          const startP = hitPad ? hitPad.center : snapPoint(pt);
          let nearestN: ECADPoint | undefined;
          let bestNDist = 5.0;
          for (const p of state.layout.pads) {
            if (p.net !== partner) continue;
            const d = Math.hypot(p.center[0] - startP.x, p.center[1] - startP.y);
            if (d < bestNDist) {
              bestNDist = d;
              nearestN = { x: p.center[0], y: p.center[1] };
            }
          }
          setDiffPairNetP(netP);
          setDiffPairStart({
            netP,
            netN: partner,
            startP,
            ...(nearestN !== undefined ? { startN: nearestN } : {}),
          });
          setPreviewCursorPt(startP);
          setStatusMessage(`Diff Pair start '${netP}' / '${partner}' — click target end`);
        } else {
          const endP = hitPad ? hitPad.center : snapPoint(pt);
          let endN: ECADPoint | undefined;
          let bestEndDist = 5.0;
          for (const p of state.layout.pads) {
            if (p.net !== diffPairStart.netN) continue;
            const d = Math.hypot(p.center[0] - endP.x, p.center[1] - endP.y);
            if (d < bestEndDist) {
              bestEndDist = d;
              endN = { x: p.center[0], y: p.center[1] };
            }
          }
          try {
            const res = applyDiffPairRouteToLayout(state.layout, {
              netP: diffPairStart.netP,
              netN: diffPairStart.netN,
              startP: diffPairStart.startP,
              endP,
              layer: state.activeLayer,
              widthMm: diffPairWidthMm,
              spacingMm: diffPairSpacingMm,
              ...(diffPairStart.startN !== undefined ? { startN: diffPairStart.startN } : {}),
              ...(endN !== undefined ? { endN } : {}),
            });
            ctrl.updateLayout(res.layout, `Diff pair route (${diffPairStart.netP}/${diffPairStart.netN})`);
            setDiffPairSkewMm(res.skewMm);
            setDiffPairStart(null);
            setPreviewCursorPt(null);
            setStatusMessage(
              `Diff Pair '${diffPairStart.netP}/${diffPairStart.netN}': +${res.segmentsAdded} segs, skew ${res.skewMm.toFixed(3)} mm`,
            );
          } catch (err) {
            setStatusMessage(`Diff Pair error: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        return;
      }

      if (toolMode === "meander") {
        const net = findNearestNetAtPoint(pt);
        if (!net) {
          setStatusMessage("Meander: click a trace or pad belonging to a net");
          return;
        }
        setMeanderNet(net);
        handleApplyMeander(net);
      }
    },
    [
      activeDiffPairNetP,
      activeSelectedComponents,
      boardNets,
      clientToBoard,
      crossProbe,
      diffPairSpacingMm,
      diffPairStart,
      diffPairWidthMm,
      findHitComponentFast,
      findHitPadFast,
      findNearestNetAtPoint,
      handleApplyMeander,
      handleCommitZone,
      panOffset,
      placeRotationDeg,
      selectedFootprint,
      snapPoint,
      toolMode,
      viewBox.width,
      zoneVertices,
    ],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<SVGSVGElement | HTMLCanvasElement>) => {
      const ctrl = controllerRef.current;
      if (!ctrl) return;

      if (panDragRef.current) {
        const el = getActiveViewportElement();
        if (!el) return;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const dxPx = e.clientX - panDragRef.current.startClientX;
        const dyPx = e.clientY - panDragRef.current.startClientY;
        const dxMm = (dxPx / rect.width) * viewBox.width;
        const dyMm = (dyPx / rect.height) * viewBox.height;
        setPanOffset({
          x: panDragRef.current.startPan.x - dxMm,
          y: panDragRef.current.startPan.y - dyMm,
        });
        return;
      }

      if (marqueeDragRef.current) {
        const pt = clientToBoard(e.clientX, e.clientY);
        marqueeDragRef.current.currentPt = pt;
        setMarqueeBox({
          start: marqueeDragRef.current.startPt,
          end: pt,
        });
        return;
      }

      if (compDragRef.current) {
        const pt = clientToBoard(e.clientX, e.clientY);
        const dx = pt.x - compDragRef.current.startBoardPt.x;
        const dy = pt.y - compDragRef.current.startBoardPt.y;
        if (!compDragRef.current.hasMoved && Math.hypot(dx, dy) > 0.05) {
          compDragRef.current.hasMoved = true;
        }
        if (compDragRef.current.hasMoved) {
          ctrl.moveComponent(
            compDragRef.current.refdes,
            {
              x: compDragRef.current.startCompOrigin.x + dx,
              y: compDragRef.current.startCompOrigin.y + dy,
            },
            undefined,
            { coalesce: true },
          );
        }
        return;
      }

      if (toolMode === "route" && ctrl.getState().isRouting) {
        const pt = clientToBoard(e.clientX, e.clientY);
        ctrl.updateRouteCursor(pt);
        return;
      }

      if (
        (toolMode === "place" && selectedFootprint !== null) ||
        (toolMode === "zone" && zoneVertices.length > 0) ||
        (toolMode === "diffpair" && diffPairStart !== null)
      ) {
        const pt = clientToBoard(e.clientX, e.clientY);
        setPreviewCursorPt(snapPoint(pt));
      }
    },
    [
      clientToBoard,
      diffPairStart,
      getActiveViewportElement,
      selectedFootprint,
      snapPoint,
      toolMode,
      viewBox.height,
      viewBox.width,
      zoneVertices.length,
    ],
  );

  const handlePointerUp = useCallback((e: React.PointerEvent<SVGSVGElement | HTMLCanvasElement>) => {
    const ctrl = controllerRef.current;
    if (panDragRef.current) {
      panDragRef.current = null;
    }
    if (marqueeDragRef.current) {
      const { startPt, currentPt } = marqueeDragRef.current;
      marqueeDragRef.current = null;
      setMarqueeBox(null);
      if (ctrl) {
        const found = findComponentsInRect(ctrl.getLayout(), {
          minX: startPt.x,
          minY: startPt.y,
          maxX: currentPt.x,
          maxY: currentPt.y,
        });
        setSelectedComponents(found);
        ctrl.setSelection({
          components: found,
          pads: [],
          trackIds: [],
          viaIds: [],
        });
        setStatusMessage(
          found.length > 0
            ? `Selected ${found.length} component${found.length === 1 ? "" : "s"}: ${found.join(", ")}`
            : "Marquee selection: 0 components",
        );
      }
    }
    if (compDragRef.current) {
      if (compDragRef.current.hasMoved) {
        setStatusMessage(`Moved ${compDragRef.current.refdes}`);
      }
      compDragRef.current = null;
    }
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, []);

  const handleDoubleClick = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    if (toolMode === "route" && ctrl.getState().isRouting) {
      const committed = ctrl.commitRoute();
      setStatusMessage(committed.length > 0 ? `Committed ${committed.length} route segment(s)` : "Route cancelled");
      return;
    }
    if (toolMode === "zone" && zoneVertices.length >= 3) {
      handleCommitZone(zoneVertices);
    }
  }, [handleCommitZone, toolMode, zoneVertices]);

  const handleWheel = useCallback(
    (e: React.WheelEvent<SVGSVGElement | HTMLCanvasElement>) => {
      const el = getActiveViewportElement();
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      const nextZoom = Math.min(25, Math.max(0.2, zoom * factor));
      if (Math.abs(nextZoom - zoom) < 1e-6) return;

      const cursorBoard = screenToBoard(e.clientX, e.clientY, viewBox, rect);
      const nx = (e.clientX - rect.left) / rect.width - 0.5;
      const ny = (e.clientY - rect.top) / rect.height - 0.5;

      const nextView = computeViewportViewBox(baseBounds, nextZoom, panOffset, viewportSize);
      const nextCenterX = cursorBoard.x - nx * nextView.width;
      const nextCenterY = cursorBoard.y - ny * nextView.height;
      const baseCenterX = baseBounds.minX + baseBounds.width * 0.5;
      const baseCenterY = baseBounds.minY + baseBounds.height * 0.5;

      setZoom(nextZoom);
      setPanOffset({
        x: nextCenterX - baseCenterX,
        y: nextCenterY - baseCenterY,
      });
    },
    [baseBounds, getActiveViewportElement, panOffset, viewBox, viewportSize, zoom],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const ctrl = controllerRef.current;
      if (!ctrl) return;

      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.key === "Escape") {
        if (ctrl.getState().isRouting) {
          e.preventDefault();
          ctrl.cancelRoute();
          setStatusMessage("Route cancelled");
          return;
        }
        if (toolMode === "zone" && zoneVertices.length > 0) {
          e.preventDefault();
          handleCancelZone();
          return;
        }
        if (toolMode === "diffpair" && diffPairStart !== null) {
          e.preventDefault();
          setDiffPairStart(null);
          setPreviewCursorPt(null);
          setStatusMessage("Diff Pair cancelled");
          return;
        }
        if (toolMode === "place") {
          e.preventDefault();
          setPreviewCursorPt(null);
          setToolMode("select");
          setStatusMessage("Placement mode exited");
          return;
        }
        return;
      }

      if ((e.key === "r" || e.key === "R") && !e.ctrlKey && !e.metaKey) {
        if (toolMode === "place" && selectedFootprint !== null) {
          e.preventDefault();
          setPlaceRotationDeg((prev) => {
            const next = (prev + 90) % 360;
            setStatusMessage(`Placement rotation: ${next}°`);
            return next;
          });
          return;
        }
        if (activeSelectedComponents.length > 0) {
          e.preventDefault();
          handleRotateSelected();
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) {
          ctrl.redo();
        } else {
          ctrl.undo();
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        ctrl.redo();
      }
    },
    [
      activeSelectedComponents.length,
      diffPairStart,
      handleCancelZone,
      handleRotateSelected,
      selectedFootprint,
      toolMode,
      zoneVertices.length,
    ],
  );

  // ── Derived Rendering Data ──

  const componentBoxes = useMemo(() => {
    const padsByComp = new Map<string, PadDefinition[]>();
    for (const p of editorState.layout.pads) {
      if (!p.component) continue;
      let list = padsByComp.get(p.component);
      if (!list) {
        list = [];
        padsByComp.set(p.component, list);
      }
      list.push(p);
    }

    const boxes: Array<{
      refdes: string;
      minX: number;
      minY: number;
      width: number;
      height: number;
      cx: number;
      cy: number;
      fabPolygon?: [number, number][];
    }> = [];

    for (const comp of editorState.layout.netlist.components) {
      const pads = padsByComp.get(comp.name) ?? [];
      const bomEntry = editorState.layout.bom?.[comp.name];
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      const expand = (x: number, y: number, px = 0, py = 0) => {
        if (x - px < minX) minX = x - px;
        if (x + px > maxX) maxX = x + px;
        if (y - py < minY) minY = y - py;
        if (y + py > maxY) maxY = y + py;
      };
      for (const p of pads) expand(p.center[0], p.center[1], p.width * 0.5 + 0.2, p.height * 0.5 + 0.2);
      if (bomEntry?.fabPolygon) {
        for (const [fx, fy] of bomEntry.fabPolygon) expand(fx, fy, 0.1, 0.1);
      }
      if (bomEntry?.bodySizeMm && comp.placement) {
        expand(comp.placement.x, comp.placement.y, bomEntry.bodySizeMm[0] * 0.5, bomEntry.bodySizeMm[1] * 0.5);
      }
      if (!Number.isFinite(minX) && comp.placement) {
        expand(comp.placement.x, comp.placement.y, 1.0, 1.0);
      }
      if (Number.isFinite(minX)) {
        boxes.push({
          refdes: comp.name,
          minX,
          minY,
          width: Math.max(0.8, maxX - minX),
          height: Math.max(0.8, maxY - minY),
          cx: (minX + maxX) * 0.5,
          cy: (minY + maxY) * 0.5,
          ...(bomEntry?.fabPolygon ? { fabPolygon: bomEntry.fabPolygon } : {}),
        });
      }
    }
    return boxes;
  }, [editorState.layout]);

  const componentBoxMap = useMemo(() => {
    const map = new Map<string, (typeof componentBoxes)[number]>();
    for (const box of componentBoxes) {
      map.set(box.refdes, box);
    }
    return map;
  }, [componentBoxes]);

  const maskFill = SOLDERMASK_HEX[solderMaskColor] ?? "#135d32";
  const drcErrors = useMemo(
    () => editorState.drcViolations.filter((v: DRCViolation) => v.severity === "error").length,
    [editorState.drcViolations],
  );
  const drcWarnings = editorState.drcViolations.length - drcErrors;
  const strokeScale = Math.max(0.08, viewBox.width * 0.0022);

  // Canvas2D high-density viewport renderer using spatialIndex.queryRect(viewBoxBounds)
  useEffect(() => {
    if (effectiveRenderMode !== "canvas2d") return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const draw = () => {
      const dpr = typeof window !== "undefined" ? Math.max(1, window.devicePixelRatio || 1) : 1;
      const cssW = Math.max(1, viewportSize.width);
      const cssH = Math.max(1, viewportSize.height);
      const targetW = Math.max(1, Math.round(cssW * dpr));
      const targetH = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== targetW) canvas.width = targetW;
      if (canvas.height !== targetH) canvas.height = targetH;

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = palette.canvasBg;
      ctx.fillRect(0, 0, targetW, targetH);

      const scaleX = targetW / Math.max(1e-9, viewBox.width);
      const scaleY = targetH / Math.max(1e-9, viewBox.height);
      ctx.setTransform(scaleX, 0, 0, scaleY, -viewBox.minX * scaleX, -viewBox.minY * scaleY);

      const viewBoxBounds: SpatialBounds = {
        minX: viewBox.minX,
        minY: viewBox.minY,
        maxX: viewBox.minX + viewBox.width,
        maxY: viewBox.minY + viewBox.height,
      };
      const visible = spatialIndex.queryRect(viewBoxBounds);

      const tracePoly = (pts: readonly [number, number][]) => {
        if (pts.length === 0) return;
        ctx.beginPath();
        ctx.moveTo(pts[0]![0], pts[0]![1]);
        for (let i = 1; i < pts.length; i++) {
          ctx.lineTo(pts[i]![0], pts[i]![1]);
        }
        ctx.closePath();
      };

      // 1. Board outline & holes
      const outline = editorState.layout.outline;
      if (outline && outline.vertices.length >= 3) {
        tracePoly(outline.vertices);
        ctx.save();
        ctx.globalAlpha = 0.34;
        ctx.fillStyle = maskFill;
        ctx.fill();
        ctx.restore();
        if (showOutline) {
          ctx.strokeStyle = "#eab308";
          ctx.lineWidth = strokeScale * 1.2;
          ctx.stroke();
        }
        for (const hole of outline.holes ?? []) {
          if (hole.length < 3) continue;
          tracePoly(hole);
          ctx.fillStyle = palette.canvasBg;
          ctx.fill();
          if (showOutline) {
            ctx.strokeStyle = "#eab308";
            ctx.lineWidth = strokeScale;
            ctx.stroke();
          }
        }
      }

      // 2. Copper Zones
      if (showZones) {
        for (const z of editorState.layout.zones ?? []) {
          if (z.vertices.length < 3) continue;
          if (!isCopperLayerVisible(z.layer, showTopCu, showBotCu)) continue;
          if (!polygonOverlapsBounds(z.vertices, viewBoxBounds)) continue;
          const zColor = getLayerCopperColor(z.layer);
          const fills = z.filledPolygons && z.filledPolygons.length > 0 ? z.filledPolygons : [z.vertices];
          ctx.save();
          ctx.fillStyle = zColor;
          ctx.globalAlpha = 0.22;
          for (const poly of fills) {
            if (poly.length < 3) continue;
            tracePoly(poly);
            ctx.fill();
          }
          ctx.globalAlpha = 0.75;
          ctx.strokeStyle = zColor;
          ctx.lineWidth = strokeScale * 0.9;
          tracePoly(z.vertices);
          ctx.stroke();
          ctx.restore();
        }
      }

      // 3. Visible Component Bounds & Refdes
      const drawnComps = new Set<string>();
      for (const refdes of visible.components) {
        if (drawnComps.has(refdes)) continue;
        drawnComps.add(refdes);
        const box = componentBoxMap.get(refdes);
        if (!box) continue;
        const isSelected = selectedCompSet.has(refdes);
        ctx.save();
        if (box.fabPolygon && box.fabPolygon.length >= 3) {
          tracePoly(box.fabPolygon);
          ctx.strokeStyle = isSelected ? "#38bdf8" : "rgba(148,163,184,0.35)";
          ctx.lineWidth = isSelected ? strokeScale * 1.6 : strokeScale * 0.7;
          ctx.stroke();
        } else {
          if (isSelected) {
            ctx.fillStyle = "rgba(56,189,248,0.08)";
            ctx.fillRect(box.minX, box.minY, box.width, box.height);
          } else {
            ctx.setLineDash([strokeScale * 2, strokeScale * 2]);
          }
          ctx.strokeStyle = isSelected ? "#38bdf8" : "rgba(148,163,184,0.28)";
          ctx.lineWidth = isSelected ? strokeScale * 1.5 : strokeScale * 0.6;
          ctx.strokeRect(box.minX, box.minY, box.width, box.height);
          ctx.setLineDash([]);
        }
        const fontSize = Math.max(0.8, Math.min(2.2, box.width * 0.28));
        ctx.translate(box.cx, box.minY - strokeScale * 1.2);
        const textScale = fontSize / 12;
        ctx.scale(textScale, textScale);
        ctx.font = "12px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "alphabetic";
        ctx.fillStyle = isSelected ? "#38bdf8" : "rgba(226,232,240,0.75)";
        ctx.fillText(box.refdes, 0, 0);
        ctx.restore();
      }

      // 4. Visible Copper Traces
      const selectedTrackSet = new Set(editorState.selection.trackIds);
      ctx.save();
      ctx.lineCap = "round";
      ctx.globalAlpha = 0.9;
      for (const idx of visible.traceIndices) {
        const tr = editorState.tracks[idx];
        const rawTr = tr ?? editorState.layout.traces[idx];
        if (!rawTr) continue;
        if (!isCopperLayerVisible(rawTr.layer, showTopCu, showBotCu)) continue;
        const isSelected = tr !== undefined && selectedTrackSet.has(tr.id);
        const isNetHighlight = highlightedNet !== null && rawTr.net === highlightedNet;
        ctx.strokeStyle = isSelected ? "#ffffff" : isNetHighlight ? "#22d3ee" : getLayerCopperColor(rawTr.layer);
        ctx.lineWidth = Math.max(0.15, rawTr.width) * (isNetHighlight ? 1.35 : 1);
        ctx.beginPath();
        ctx.moveTo(rawTr.start[0], rawTr.start[1]);
        ctx.lineTo(rawTr.end[0], rawTr.end[1]);
        ctx.stroke();
      }
      ctx.restore();

      // 5. Visible Pads
      if (showPads) {
        for (const idx of visible.padIndices) {
          const p = editorState.layout.pads[idx];
          if (!p) continue;
          const isNetHighlight = highlightedNet !== null && p.net === highlightedNet;
          const isPadSelected = Boolean(p.component && selectedCompSet.has(p.component)) || isNetHighlight;
          const fill = p.drill > 0 ? "#eab308" : isBottomLayer(p.layer) ? "#38bdf8" : "#f59e0b";
          ctx.save();
          ctx.translate(p.center[0], p.center[1]);
          if (p.rotation) {
            ctx.rotate((p.rotation * Math.PI) / 180);
          }
          ctx.globalAlpha = 0.92;
          ctx.fillStyle = fill;
          if (p.shape === "circle") {
            ctx.beginPath();
            ctx.arc(0, 0, Math.max(0.15, p.width * 0.5), 0, Math.PI * 2);
            ctx.fill();
            if (isPadSelected) {
              ctx.globalAlpha = 1;
              ctx.strokeStyle = "#38bdf8";
              ctx.lineWidth = Math.max(0.06, strokeScale * 0.9);
              ctx.stroke();
            }
          } else {
            const rx =
              p.shape === "oval"
                ? Math.min(p.width, p.height) * 0.5
                : p.shape === "roundrect"
                  ? Math.min(p.width, p.height) * 0.25
                  : 0.05;
            drawRoundedRectPath(ctx, -p.width * 0.5, -p.height * 0.5, p.width, p.height, rx);
            ctx.fill();
            if (isPadSelected) {
              ctx.globalAlpha = 1;
              ctx.strokeStyle = "#38bdf8";
              ctx.lineWidth = Math.max(0.06, strokeScale * 0.9);
              ctx.stroke();
            }
          }
          if (p.drill > 0) {
            ctx.globalAlpha = 1;
            ctx.fillStyle = palette.canvasBg;
            ctx.beginPath();
            ctx.arc(0, 0, p.drill * 0.5, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
        }
      }

      // 6. Visible Vias
      if (showVias) {
        for (const idx of visible.viaIndices) {
          const v = editorState.vias[idx] ?? editorState.layout.vias[idx];
          if (!v) continue;
          ctx.save();
          ctx.globalAlpha = 0.95;
          ctx.fillStyle = "#fde047";
          ctx.beginPath();
          ctx.arc(v.center[0], v.center[1], v.drill * 0.5 + v.annularRing, 0, Math.PI * 2);
          ctx.fill();
          ctx.globalAlpha = 1;
          ctx.fillStyle = palette.canvasBg;
          ctx.beginPath();
          ctx.arc(v.center[0], v.center[1], v.drill * 0.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      }

      // 7. Ratsnest MST Edges (culled to viewBoxBounds)
      if (showRatsnest && editorState.ratsnest.length > 0) {
        ctx.save();
        ctx.strokeStyle = "#facc15";
        ctx.lineWidth = strokeScale * 0.85;
        ctx.setLineDash([strokeScale * 3, strokeScale * 2]);
        ctx.globalAlpha = 0.85;
        ctx.beginPath();
        for (const edge of editorState.ratsnest) {
          const eMinX = Math.min(edge.from.x, edge.to.x);
          const eMaxX = Math.max(edge.from.x, edge.to.x);
          const eMinY = Math.min(edge.from.y, edge.to.y);
          const eMaxY = Math.max(edge.from.y, edge.to.y);
          if (
            eMaxX < viewBoxBounds.minX ||
            eMinX > viewBoxBounds.maxX ||
            eMaxY < viewBoxBounds.minY ||
            eMinY > viewBoxBounds.maxY
          ) {
            continue;
          }
          ctx.moveTo(edge.from.x, edge.from.y);
          ctx.lineTo(edge.to.x, edge.to.y);
        }
        ctx.stroke();
        ctx.restore();
      }

      // 8. Live Interactive Route Preview
      if (editorState.isRouting && editorState.routePreview.length >= 2) {
        ctx.save();
        ctx.strokeStyle = getLayerCopperColor(editorState.activeLayer);
        ctx.lineWidth = Math.max(0.25, strokeScale * 1.8);
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.globalAlpha = 0.95;
        ctx.beginPath();
        ctx.moveTo(editorState.routePreview[0]!.x, editorState.routePreview[0]!.y);
        for (let i = 1; i < editorState.routePreview.length; i++) {
          ctx.lineTo(editorState.routePreview[i]!.x, editorState.routePreview[i]!.y);
        }
        ctx.stroke();
        ctx.strokeStyle = "#ef4444";
        ctx.lineWidth = strokeScale * 1.4;
        for (const col of editorState.routeCollisions) {
          ctx.beginPath();
          ctx.arc(col.position.x, col.position.y, strokeScale * 3, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();
      }

      // 9. Live Zone Polygon Preview
      if (toolMode === "zone" && zoneVertices.length > 0) {
        const zColor = getLayerCopperColor(editorState.activeLayer);
        const pts = previewCursorPt ? [...zoneVertices, previewCursorPt] : zoneVertices;
        ctx.save();
        ctx.strokeStyle = zColor;
        ctx.fillStyle = zColor;
        ctx.lineWidth = strokeScale * 1.4;
        ctx.setLineDash([strokeScale * 2.5, strokeScale * 1.5]);
        ctx.beginPath();
        ctx.moveTo(pts[0]!.x, pts[0]!.y);
        for (let i = 1; i < pts.length; i++) {
          ctx.lineTo(pts[i]!.x, pts[i]!.y);
        }
        if (pts.length >= 3) {
          ctx.closePath();
          ctx.globalAlpha = 0.16;
          ctx.fill();
        }
        ctx.globalAlpha = 0.95;
        ctx.stroke();
        ctx.setLineDash([]);
        for (let i = 0; i < zoneVertices.length; i++) {
          const v = zoneVertices[i]!;
          ctx.beginPath();
          ctx.arc(
            v.x,
            v.y,
            i === 0 && zoneVertices.length >= 3 ? strokeScale * 2.6 : strokeScale * 1.6,
            0,
            Math.PI * 2,
          );
          ctx.fillStyle = i === 0 && zoneVertices.length >= 3 ? "#facc15" : zColor;
          ctx.fill();
        }
        ctx.restore();
      }

      // 10. Live Diff-Pair Preview
      if (toolMode === "diffpair" && diffPairStart !== null) {
        const endPt = previewCursorPt ?? diffPairStart.startP;
        ctx.save();
        ctx.strokeStyle = "#22d3ee";
        ctx.lineWidth = Math.max(0.15, diffPairWidthMm);
        ctx.setLineDash([strokeScale * 2.5, strokeScale * 2]);
        ctx.beginPath();
        ctx.moveTo(diffPairStart.startP.x, diffPairStart.startP.y);
        ctx.lineTo(endPt.x, endPt.y);
        ctx.stroke();
        ctx.fillStyle = "#22d3ee";
        ctx.beginPath();
        ctx.arc(diffPairStart.startP.x, diffPairStart.startP.y, strokeScale * 2.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // 11. Translucent Footprint Placement Preview
      if (toolMode === "place" && selectedFootprint !== null && previewCursorPt !== null) {
        const isBottomPlacement = isBottomLayer(editorState.activeLayer);
        const [cw, ch] = selectedFootprint.courtyardMm;
        ctx.save();
        ctx.translate(previewCursorPt.x, previewCursorPt.y);
        ctx.rotate((placeRotationDeg * Math.PI) / 180);
        ctx.globalAlpha = 0.65;
        ctx.fillStyle = "rgba(63, 185, 80, 0.14)";
        ctx.fillRect(-cw * 0.5, -ch * 0.5, cw, ch);
        ctx.strokeStyle = "#3fb950";
        ctx.lineWidth = strokeScale * 1.1;
        ctx.setLineDash([strokeScale * 2, strokeScale * 1.5]);
        ctx.strokeRect(-cw * 0.5, -ch * 0.5, cw, ch);
        ctx.setLineDash([]);
        for (const pad of selectedFootprint.pads) {
          ctx.fillStyle = resolvePreviewPadFill(pad.layer, pad.drill, isBottomPlacement);
          if (pad.shape === "circle") {
            ctx.beginPath();
            ctx.arc(pad.x, pad.y, Math.max(0.12, pad.width * 0.5), 0, Math.PI * 2);
            ctx.fill();
          } else {
            const rx =
              pad.shape === "oval"
                ? Math.min(pad.width, pad.height) * 0.5
                : pad.shape === "roundrect"
                  ? Math.min(pad.width, pad.height) * 0.25
                  : 0.05;
            drawRoundedRectPath(ctx, pad.x - pad.width * 0.5, pad.y - pad.height * 0.5, pad.width, pad.height, rx);
            ctx.fill();
          }
        }
        ctx.restore();
      }

      // 12. Shift+Drag Marquee Selection Box
      if (marqueeBox) {
        const mx = Math.min(marqueeBox.start.x, marqueeBox.end.x);
        const my = Math.min(marqueeBox.start.y, marqueeBox.end.y);
        const mw = Math.abs(marqueeBox.end.x - marqueeBox.start.x);
        const mh = Math.abs(marqueeBox.end.y - marqueeBox.start.y);
        ctx.save();
        ctx.fillStyle = "rgba(56, 189, 248, 0.12)";
        ctx.fillRect(mx, my, mw, mh);
        ctx.strokeStyle = "#38bdf8";
        ctx.lineWidth = strokeScale * 1.2;
        ctx.setLineDash([strokeScale * 3, strokeScale * 2]);
        ctx.strokeRect(mx, my, mw, mh);
        ctx.restore();
      }

      // 13. DRC Violation Markers (culled to viewBoxBounds)
      if (showDrc) {
        const r = strokeScale * 2.8;
        for (const v of editorState.drcViolations) {
          if (
            v.position.x + r < viewBoxBounds.minX ||
            v.position.x - r > viewBoxBounds.maxX ||
            v.position.y + r < viewBoxBounds.minY ||
            v.position.y - r > viewBoxBounds.maxY
          ) {
            continue;
          }
          const color = v.severity === "error" ? "#ef4444" : "#f59e0b";
          ctx.save();
          ctx.fillStyle = color;
          ctx.strokeStyle = color;
          ctx.lineWidth = strokeScale * 1.2;
          ctx.globalAlpha = 0.22;
          ctx.beginPath();
          ctx.arc(v.position.x, v.position.y, r, 0, Math.PI * 2);
          ctx.fill();
          ctx.globalAlpha = 1;
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(v.position.x - r * 0.55, v.position.y - r * 0.55);
          ctx.lineTo(v.position.x + r * 0.55, v.position.y + r * 0.55);
          ctx.moveTo(v.position.x + r * 0.55, v.position.y - r * 0.55);
          ctx.lineTo(v.position.x - r * 0.55, v.position.y + r * 0.55);
          ctx.stroke();
          ctx.restore();
        }
      }
    };

    let rafId = 0;
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(draw);
    } else {
      draw();
    }
    return () => {
      if (rafId && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
    };
  }, [
    componentBoxMap,
    diffPairStart,
    diffPairWidthMm,
    editorState,
    effectiveRenderMode,
    highlightedNet,
    marqueeBox,
    maskFill,
    palette.canvasBg,
    placeRotationDeg,
    previewCursorPt,
    selectedCompSet,
    selectedFootprint,
    showBotCu,
    showDrc,
    showOutline,
    showPads,
    showRatsnest,
    showTopCu,
    showVias,
    showZones,
    spatialIndex,
    strokeScale,
    toolMode,
    viewBox,
    viewportSize,
    zoneVertices,
  ]);

  const btnStyle = (active: boolean, disabled = false): React.CSSProperties => ({
    padding: "3px 8px",
    fontSize: 11,
    fontWeight: active ? 700 : 500,
    borderRadius: 4,
    border: `1px solid ${active ? palette.accent : palette.border}`,
    background: active ? palette.activeBtnBg : palette.inputBg,
    color: disabled ? palette.muted : active ? palette.accent : palette.text,
    cursor: disabled ? "not-allowed" : "pointer",
    opacity: disabled ? 0.55 : 1,
    whiteSpace: "nowrap",
  });

  const selectStyle: React.CSSProperties = {
    padding: "3px 6px",
    fontSize: 11,
    borderRadius: 4,
    border: `1px solid ${palette.border}`,
    background: palette.inputBg,
    color: palette.text,
    colorScheme: isDark ? "dark" : "light",
  };

  const numInputStyle: React.CSSProperties = {
    width: 62,
    padding: "2px 6px",
    fontSize: 11,
    borderRadius: 4,
    border: `1px solid ${palette.border}`,
    background: palette.inputBg,
    color: palette.text,
  };

  return (
    <div
      tabIndex={0}
      onKeyDown={handleKeyDown}
      style={{
        display: "flex",
        flexDirection: "column",
        border: `1px solid ${palette.border}`,
        borderRadius: 8,
        overflow: "hidden",
        background: palette.bg,
        color: palette.text,
        outline: "none",
      }}
    >
      {/* Interactive Toolbar */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 6,
          padding: "8px 10px",
          background: palette.surface,
          borderBottom: `1px solid ${palette.border}`,
          fontSize: 11,
        }}
      >
        {/* Row 1: Modes, Routing Settings, Undo/Redo & Actions */}
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <div style={{ display: "inline-flex", gap: 3, flexWrap: "wrap" }}>
            <button type="button" onClick={() => handleSelectTool("select")} style={btnStyle(toolMode === "select")}>
              Select/Move
            </button>
            <button
              type="button"
              onClick={() => {
                handleSelectTool("place");
                if (!selectedFootprint) {
                  setShowFootprintDrawer(true);
                }
              }}
              style={btnStyle(toolMode === "place")}
            >
              Place
            </button>
            <button type="button" onClick={() => handleSelectTool("route")} style={btnStyle(toolMode === "route")}>
              Route
            </button>
            <button type="button" onClick={() => handleSelectTool("via")} style={btnStyle(toolMode === "via")}>
              Via
            </button>
            <button type="button" onClick={() => handleSelectTool("zone")} style={btnStyle(toolMode === "zone")}>
              Zone
            </button>
            <button
              type="button"
              onClick={() => handleSelectTool("diffpair")}
              style={btnStyle(toolMode === "diffpair")}
            >
              Diff Pair
            </button>
            <button type="button" onClick={() => handleSelectTool("meander")} style={btnStyle(toolMode === "meander")}>
              Meander
            </button>
          </div>

          <button
            type="button"
            aria-pressed={showFootprintDrawer}
            onClick={() => setShowFootprintDrawer((open) => !open)}
            style={btnStyle(showFootprintDrawer)}
          >
            Footprints
          </button>

          <button type="button" onClick={() => setFootprintEditorOpen(true)} style={btnStyle(footprintEditorOpen)}>
            New Footprint
          </button>

          <button
            type="button"
            aria-pressed={showInspector}
            onClick={() => setShowInspector((open) => !open)}
            style={btnStyle(showInspector)}
          >
            Inspector
          </button>

          <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: palette.muted }}>
            Mode
            <select
              aria-label="Obstacle mode"
              value={editorState.obstacleMode}
              onChange={(e) => controllerRef.current?.setObstacleMode(e.target.value as ObstacleMode)}
              style={selectStyle}
            >
              <option value="walkaround" style={{ backgroundColor: palette.inputBg, color: palette.text }}>
                Walkaround
              </option>
              <option value="shove" style={{ backgroundColor: palette.inputBg, color: palette.text }}>
                Shove
              </option>
              <option value="highlight" style={{ backgroundColor: palette.inputBg, color: palette.text }}>
                Highlight
              </option>
            </select>
          </label>

          <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: palette.muted }}>
            Layer
            <select
              aria-label="Active copper layer"
              value={editorState.activeLayer}
              onChange={(e) => controllerRef.current?.setActiveLayer(e.target.value)}
              style={selectStyle}
            >
              {availableLayers.map((layer) => (
                <option key={layer} value={layer} style={{ backgroundColor: palette.inputBg, color: palette.text }}>
                  {formatLayerLabel(layer)}
                </option>
              ))}
            </select>
          </label>

          <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: palette.muted }}>
            Grid
            <select
              aria-label="Grid step (mm)"
              value={String(editorState.gridMm)}
              onChange={(e) => controllerRef.current?.setGridStep(Number(e.target.value))}
              style={selectStyle}
            >
              {GRID_OPTIONS_MM.map((g) => (
                <option key={g} value={String(g)} style={{ backgroundColor: palette.inputBg, color: palette.text }}>
                  {g} mm
                </option>
              ))}
            </select>
          </label>

          <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: palette.muted }}>
            Render
            <select
              aria-label="Render mode"
              value={renderMode}
              onChange={(e) => setRenderMode(e.target.value as PcbRenderMode)}
              style={selectStyle}
            >
              <option value="auto" style={{ backgroundColor: palette.inputBg, color: palette.text }}>
                Auto
              </option>
              <option value="svg" style={{ backgroundColor: palette.inputBg, color: palette.text }}>
                SVG
              </option>
              <option value="canvas2d" style={{ backgroundColor: palette.inputBg, color: palette.text }}>
                Canvas2D
              </option>
            </select>
          </label>

          <div style={{ display: "inline-flex", gap: 4 }}>
            <button
              type="button"
              disabled={!editorState.canUndo}
              onClick={() => controllerRef.current?.undo()}
              style={btnStyle(false, !editorState.canUndo)}
            >
              Undo
            </button>
            <button
              type="button"
              disabled={!editorState.canRedo}
              onClick={() => controllerRef.current?.redo()}
              style={btnStyle(false, !editorState.canRedo)}
            >
              Redo
            </button>
            <button
              type="button"
              disabled={activeSelectedComponents.length === 0}
              onClick={handleRotateSelected}
              style={btnStyle(false, activeSelectedComponents.length === 0)}
            >
              {activeSelectedComponents.length > 1 ? `Rotate 90° (${activeSelectedComponents.length})` : "Rotate 90°"}
            </button>
          </div>

          <div style={{ display: "inline-flex", gap: 4, marginLeft: "auto", flexWrap: "wrap" }}>
            <button type="button" onClick={handleAutoroute} style={btnStyle(false)}>
              PathFinder Autoroute
            </button>
            <button type="button" onClick={handleBgaFanout} style={btnStyle(false)}>
              BGA Fanout
            </button>
            <button
              type="button"
              disabled={!onApplySource}
              onClick={handleApplyToSource}
              style={{
                ...btnStyle(Boolean(onApplySource), !onApplySource),
                borderColor: onApplySource ? palette.ok : palette.border,
                color: onApplySource ? palette.ok : palette.muted,
              }}
            >
              Apply to Source
            </button>
          </div>
        </div>

        {/* Row 2: Layer/Overlay Visibility Checkboxes & Zoom Controls */}
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
          {[
            { label: "Top Cu", checked: showTopCu, onChange: setShowTopCu, color: "#ef4444" },
            { label: "Bot Cu", checked: showBotCu, onChange: setShowBotCu, color: "#38bdf8" },
            { label: "Zones", checked: showZones, onChange: setShowZones, color: "#f97316" },
            { label: "Pads", checked: showPads, onChange: setShowPads, color: "#f59e0b" },
            { label: "Vias", checked: showVias, onChange: setShowVias, color: "#fde047" },
            { label: "Ratsnest", checked: showRatsnest, onChange: setShowRatsnest, color: "#facc15" },
            { label: "DRC", checked: showDrc, onChange: setShowDrc, color: "#f85149" },
            { label: "Outline", checked: showOutline, onChange: setShowOutline, color: "#eab308" },
          ].map((item) => (
            <label
              key={item.label}
              style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer", userSelect: "none" }}
            >
              <input type="checkbox" checked={item.checked} onChange={(e) => item.onChange(e.target.checked)} />
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: "50%",
                  backgroundColor: item.color,
                  display: "inline-block",
                }}
              />
              <span>{item.label}</span>
            </label>
          ))}

          <div style={{ display: "inline-flex", alignItems: "center", gap: 4, marginLeft: "auto" }}>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.2, z / 1.25))}
              style={btnStyle(false)}
              title="Zoom out"
            >
              -
            </button>
            <span style={{ minWidth: 42, textAlign: "center", color: palette.muted }}>{Math.round(zoom * 100)}%</span>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(25, z * 1.25))}
              style={btnStyle(false)}
              title="Zoom in"
            >
              +
            </button>
            <button type="button" onClick={handleFitView} style={btnStyle(false)}>
              Fit
            </button>
          </div>
        </div>

        {/* Row 3: Contextual Controls for Place, Zone, Diff-Pair, and Meander Tools */}
        {toolMode === "place" && (
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <span style={{ color: palette.muted }}>
              Footprint:{" "}
              <strong style={{ color: selectedFootprint ? palette.ok : palette.warn }}>
                {selectedFootprint ? `${selectedFootprint.name} (${selectedFootprint.footprintId})` : "None selected"}
              </strong>
            </span>
            <span style={{ color: palette.muted }}>
              Rotation: <strong style={{ color: palette.text }}>{placeRotationDeg}°</strong>
            </span>
            <button
              type="button"
              onClick={() => setPlaceRotationDeg((deg) => (deg + 90) % 360)}
              style={btnStyle(false)}
            >
              Rotate Preview 90°
            </button>
            {!showFootprintDrawer && (
              <button type="button" onClick={() => setShowFootprintDrawer(true)} style={btnStyle(false)}>
                Browse Footprints
              </button>
            )}
            <button type="button" onClick={() => handleSelectTool("select")} style={btnStyle(false)}>
              Done Placing
            </button>
          </div>
        )}

        {toolMode === "zone" && (
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: palette.muted }}>
              Zone Net
              <select
                aria-label="Zone net"
                value={zoneNet}
                onChange={(e) => setZoneNet(e.target.value)}
                style={selectStyle}
              >
                {zoneNetOptions.map((n) => (
                  <option key={n} value={n} style={{ backgroundColor: palette.inputBg, color: palette.text }}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: palette.muted }}>
              Clearance (mm)
              <input
                aria-label="Zone clearance (mm)"
                type="number"
                min={0.05}
                step={0.05}
                value={zoneClearanceMm}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v) && v >= 0) setZoneClearanceMm(v);
                }}
                style={numInputStyle}
              />
            </label>
            <span style={{ color: palette.muted }}>Vertices: {zoneVertices.length}</span>
            <button
              type="button"
              disabled={zoneVertices.length < 3}
              onClick={() => handleCommitZone()}
              style={btnStyle(zoneVertices.length >= 3, zoneVertices.length < 3)}
            >
              Finish Zone
            </button>
            {zoneVertices.length > 0 && (
              <button type="button" onClick={handleCancelZone} style={btnStyle(false)}>
                Cancel
              </button>
            )}
          </div>
        )}

        {toolMode === "diffpair" && (
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: palette.muted }}>
              Net P
              <select
                aria-label="Diff pair primary net"
                value={activeDiffPairNetP}
                onChange={(e) => setDiffPairNetP(e.target.value)}
                style={selectStyle}
              >
                {boardNets.length === 0 && (
                  <option value="" style={{ backgroundColor: palette.inputBg, color: palette.text }}>
                    (no nets)
                  </option>
                )}
                {boardNets.map((n) => (
                  <option key={n} value={n} style={{ backgroundColor: palette.inputBg, color: palette.text }}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <span style={{ color: activeDiffPairPartner ? palette.accent : palette.muted }}>
              Partner: <strong>{activeDiffPairPartner ?? "none"}</strong>
            </span>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: palette.muted }}>
              Width (mm)
              <input
                aria-label="Diff pair width (mm)"
                type="number"
                min={0.05}
                step={0.05}
                value={diffPairWidthMm}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v) && v > 0) setDiffPairWidthMm(v);
                }}
                style={numInputStyle}
              />
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: palette.muted }}>
              Spacing (mm)
              <input
                aria-label="Diff pair spacing (mm)"
                type="number"
                min={0.05}
                step={0.05}
                value={diffPairSpacingMm}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v) && v > 0) setDiffPairSpacingMm(v);
                }}
                style={numInputStyle}
              />
            </label>
            {diffPairSkewMm !== null && <span style={{ color: palette.ok }}>Skew: {diffPairSkewMm.toFixed(3)} mm</span>}
            {diffPairStart !== null && (
              <button
                type="button"
                onClick={() => {
                  setDiffPairStart(null);
                  setPreviewCursorPt(null);
                  setStatusMessage("Diff Pair cancelled");
                }}
                style={btnStyle(false)}
              >
                Cancel
              </button>
            )}
          </div>
        )}

        {toolMode === "meander" && (
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: palette.muted }}>
              Net
              <select
                aria-label="Meander net"
                value={activeMeanderNet}
                onChange={(e) => setMeanderNet(e.target.value)}
                style={selectStyle}
              >
                {boardNets.length === 0 && (
                  <option value="" style={{ backgroundColor: palette.inputBg, color: palette.text }}>
                    (no nets)
                  </option>
                )}
                {boardNets.map((n) => (
                  <option key={n} value={n} style={{ backgroundColor: palette.inputBg, color: palette.text }}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <span style={{ color: palette.muted }}>
              Current: <strong style={{ color: palette.text }}>{currentMeanderNetLengthMm.toFixed(2)} mm</strong>
            </span>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: palette.muted }}>
              Target (mm)
              <input
                aria-label="Meander target length (mm)"
                type="number"
                min={0.1}
                step={0.5}
                value={meanderTargetLengthMm}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v) && v > 0) setMeanderTargetLengthMm(v);
                }}
                style={numInputStyle}
              />
            </label>
            <button
              type="button"
              disabled={!activeMeanderNet}
              onClick={() => handleApplyMeander()}
              style={btnStyle(Boolean(activeMeanderNet), !activeMeanderNet)}
            >
              Apply Meander
            </button>
          </div>
        )}
      </div>

      {/* Main Workspace: Optional Left Footprint Drawer + Center Viewport + Optional Right Property Inspector */}
      <div style={{ display: "flex", flexDirection: "row", minHeight: 0, height: 420 }}>
        {showFootprintDrawer && (
          <KiCadFootprintBrowser
            projectFiles={projectFiles}
            selectedFootprintId={selectedFootprint?.footprintId}
            colorMode={colorMode}
            onSelectFootprint={(entry) => {
              setSelectedFootprint(entry);
              handleSelectTool("place");
              setStatusMessage(`Ready to place ${entry.name} (${entry.footprintId}) — click board to place`);
            }}
            onClose={() => setShowFootprintDrawer(false)}
          />
        )}

        {/* Interactive Board Viewport (SVG or High-Density Spatial Canvas2D) */}
        <div
          ref={viewportContainerRef}
          style={{
            position: "relative",
            flex: 1,
            minWidth: 0,
            height: "100%",
            background: palette.canvasBg,
          }}
        >
          {effectiveRenderMode === "canvas2d" ? (
            <canvas
              ref={canvasRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerLeave={() => {
                if (!marqueeDragRef.current && !compDragRef.current && toolMode === "place") {
                  setPreviewCursorPt(null);
                }
              }}
              onDoubleClick={handleDoubleClick}
              onWheel={handleWheel}
              onContextMenu={(e) => e.preventDefault()}
              style={{
                width: "100%",
                height: "100%",
                display: "block",
                background: palette.canvasBg,
                cursor: toolMode === "select" ? "default" : "crosshair",
                touchAction: "none",
                userSelect: "none",
              }}
            />
          ) : (
            <svg
              ref={svgRef}
              viewBox={`${viewBox.minX} ${viewBox.minY} ${viewBox.width} ${viewBox.height}`}
              preserveAspectRatio="xMidYMid meet"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerLeave={() => {
                if (!marqueeDragRef.current && !compDragRef.current && toolMode === "place") {
                  setPreviewCursorPt(null);
                }
              }}
              onDoubleClick={handleDoubleClick}
              onWheel={handleWheel}
              onContextMenu={(e) => e.preventDefault()}
              style={{
                width: "100%",
                height: "100%",
                display: "block",
                background: palette.canvasBg,
                cursor: toolMode === "select" ? "default" : "crosshair",
                touchAction: "none",
                userSelect: "none",
              }}
            >
              {/* Board substrate & Edge.Cuts outline */}
              {editorState.layout.outline && editorState.layout.outline.vertices.length >= 3 && (
                <g>
                  <polygon
                    points={editorState.layout.outline.vertices.map(([x, y]) => `${x},${y}`).join(" ")}
                    fill={maskFill}
                    fillOpacity={0.34}
                    stroke={showOutline ? "#eab308" : "none"}
                    strokeWidth={strokeScale * 1.2}
                  />
                  {(editorState.layout.outline.holes ?? []).map((hole, hi) => (
                    <polygon
                      key={`hole-${hi}`}
                      points={hole.map(([x, y]) => `${x},${y}`).join(" ")}
                      fill={palette.canvasBg}
                      stroke={showOutline ? "#eab308" : "none"}
                      strokeWidth={strokeScale}
                    />
                  ))}
                </g>
              )}

              {/* Copper Zones */}
              {showZones &&
                (editorState.layout.zones ?? []).map((z, zi) => {
                  if (z.vertices.length < 3) return null;
                  if (!isCopperLayerVisible(z.layer, showTopCu, showBotCu)) return null;
                  const zColor = getLayerCopperColor(z.layer);
                  const fills = z.filledPolygons && z.filledPolygons.length > 0 ? z.filledPolygons : [z.vertices];
                  return (
                    <g key={`zone-${zi}-${z.net}`}>
                      {fills.map((poly, pi) => (
                        <polygon
                          key={`zfill-${pi}`}
                          points={poly.map(([x, y]) => `${x},${y}`).join(" ")}
                          fill={zColor}
                          fillOpacity={0.22}
                        />
                      ))}
                      <polygon
                        points={z.vertices.map(([x, y]) => `${x},${y}`).join(" ")}
                        fill="none"
                        stroke={zColor}
                        strokeOpacity={0.75}
                        strokeWidth={strokeScale * 0.9}
                      />
                    </g>
                  );
                })}

              {/* Component footprints / selection bounds & refdes */}
              {componentBoxes.map((box) => {
                const isSelected = selectedCompSet.has(box.refdes);
                return (
                  <g key={`comp-${box.refdes}`}>
                    {box.fabPolygon && box.fabPolygon.length >= 3 ? (
                      <polygon
                        points={box.fabPolygon.map(([x, y]) => `${x},${y}`).join(" ")}
                        fill="none"
                        stroke={isSelected ? "#38bdf8" : "rgba(148,163,184,0.35)"}
                        strokeWidth={isSelected ? strokeScale * 1.6 : strokeScale * 0.7}
                      />
                    ) : (
                      <rect
                        x={box.minX}
                        y={box.minY}
                        width={box.width}
                        height={box.height}
                        fill={isSelected ? "rgba(56,189,248,0.08)" : "none"}
                        stroke={isSelected ? "#38bdf8" : "rgba(148,163,184,0.28)"}
                        strokeWidth={isSelected ? strokeScale * 1.5 : strokeScale * 0.6}
                        strokeDasharray={isSelected ? undefined : `${strokeScale * 2} ${strokeScale * 2}`}
                      />
                    )}
                    <text
                      x={box.cx}
                      y={box.minY - strokeScale * 1.2}
                      textAnchor="middle"
                      fontSize={Math.max(0.8, Math.min(2.2, box.width * 0.28))}
                      fill={isSelected ? "#38bdf8" : "rgba(226,232,240,0.75)"}
                      pointerEvents="none"
                    >
                      {box.refdes}
                    </text>
                  </g>
                );
              })}

              {/* Copper Traces */}
              {editorState.tracks.map((tr) => {
                if (!isCopperLayerVisible(tr.layer, showTopCu, showBotCu)) return null;
                const isSelected = editorState.selection.trackIds.includes(tr.id);
                const isNetHighlight = highlightedNet !== null && tr.net === highlightedNet;
                return (
                  <line
                    key={tr.id}
                    x1={tr.start[0]}
                    y1={tr.start[1]}
                    x2={tr.end[0]}
                    y2={tr.end[1]}
                    stroke={isSelected ? "#ffffff" : isNetHighlight ? "#22d3ee" : getLayerCopperColor(tr.layer)}
                    strokeWidth={Math.max(0.15, tr.width) * (isNetHighlight ? 1.35 : 1)}
                    strokeLinecap="round"
                    strokeOpacity={0.9}
                  />
                );
              })}

              {/* Pads */}
              {showPads &&
                editorState.layout.pads.map((p, i) => {
                  const isNetHighlight = highlightedNet !== null && p.net === highlightedNet;
                  const isPadSelected = Boolean(p.component && selectedCompSet.has(p.component)) || isNetHighlight;
                  const fill = p.drill > 0 ? "#eab308" : isBottomLayer(p.layer) ? "#38bdf8" : "#f59e0b";
                  const transform = p.rotation ? `rotate(${p.rotation} ${p.center[0]} ${p.center[1]})` : undefined;
                  const selStroke = isPadSelected ? "#38bdf8" : undefined;
                  const selStrokeW = isPadSelected ? Math.max(0.06, strokeScale * 0.9) : undefined;
                  return (
                    <g key={`pad-${p.component}-${i}`} transform={transform}>
                      {p.shape === "circle" ? (
                        <circle
                          cx={p.center[0]}
                          cy={p.center[1]}
                          r={Math.max(0.15, p.width * 0.5)}
                          fill={fill}
                          fillOpacity={0.92}
                          stroke={selStroke}
                          strokeWidth={selStrokeW}
                        />
                      ) : (
                        <rect
                          x={p.center[0] - p.width * 0.5}
                          y={p.center[1] - p.height * 0.5}
                          width={p.width}
                          height={p.height}
                          rx={
                            p.shape === "oval"
                              ? Math.min(p.width, p.height) * 0.5
                              : p.shape === "roundrect"
                                ? Math.min(p.width, p.height) * 0.25
                                : 0.05
                          }
                          fill={fill}
                          fillOpacity={0.92}
                          stroke={selStroke}
                          strokeWidth={selStrokeW}
                        />
                      )}
                      {p.drill > 0 && (
                        <circle cx={p.center[0]} cy={p.center[1]} r={p.drill * 0.5} fill={palette.canvasBg} />
                      )}
                    </g>
                  );
                })}

              {/* Vias */}
              {showVias &&
                editorState.vias.map((v) => (
                  <g key={v.id}>
                    <circle
                      cx={v.center[0]}
                      cy={v.center[1]}
                      r={v.drill * 0.5 + v.annularRing}
                      fill="#fde047"
                      fillOpacity={0.95}
                    />
                    <circle cx={v.center[0]} cy={v.center[1]} r={v.drill * 0.5} fill={palette.canvasBg} />
                  </g>
                ))}

              {/* Ratsnest MST Edges */}
              {showRatsnest &&
                editorState.ratsnest.map((edge: RatsnestEdge, i: number) => (
                  <line
                    key={`rn-${edge.netName}-${i}`}
                    x1={edge.from.x}
                    y1={edge.from.y}
                    x2={edge.to.x}
                    y2={edge.to.y}
                    stroke="#facc15"
                    strokeWidth={strokeScale * 0.85}
                    strokeDasharray={`${strokeScale * 3} ${strokeScale * 2}`}
                    strokeOpacity={0.85}
                    pointerEvents="none"
                  />
                ))}

              {/* Live Interactive Route Preview */}
              {editorState.isRouting && editorState.routePreview.length >= 2 && (
                <g pointerEvents="none">
                  <polyline
                    points={editorState.routePreview.map((pt) => `${pt.x},${pt.y}`).join(" ")}
                    fill="none"
                    stroke={getLayerCopperColor(editorState.activeLayer)}
                    strokeWidth={Math.max(0.25, strokeScale * 1.8)}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeOpacity={0.95}
                  />
                  {editorState.routeCollisions.map((col, idx) => (
                    <circle
                      key={`rcol-${idx}`}
                      cx={col.position.x}
                      cy={col.position.y}
                      r={strokeScale * 3}
                      fill="none"
                      stroke="#ef4444"
                      strokeWidth={strokeScale * 1.4}
                    />
                  ))}
                </g>
              )}

              {/* Live Copper Zone Polygon Preview */}
              {toolMode === "zone" && zoneVertices.length > 0 && (
                <g pointerEvents="none">
                  {(() => {
                    const pts = previewCursorPt ? [...zoneVertices, previewCursorPt] : zoneVertices;
                    const zColor = getLayerCopperColor(editorState.activeLayer);
                    return (
                      <>
                        {pts.length >= 3 && (
                          <polygon
                            points={pts.map((pt) => `${pt.x},${pt.y}`).join(" ")}
                            fill={zColor}
                            fillOpacity={0.16}
                          />
                        )}
                        <polyline
                          points={pts.map((pt) => `${pt.x},${pt.y}`).join(" ")}
                          fill="none"
                          stroke={zColor}
                          strokeWidth={strokeScale * 1.4}
                          strokeDasharray={`${strokeScale * 2.5} ${strokeScale * 1.5}`}
                        />
                        {zoneVertices.map((pt, idx) => (
                          <circle
                            key={`zv-${idx}`}
                            cx={pt.x}
                            cy={pt.y}
                            r={idx === 0 && zoneVertices.length >= 3 ? strokeScale * 2.6 : strokeScale * 1.6}
                            fill={idx === 0 && zoneVertices.length >= 3 ? "#facc15" : zColor}
                          />
                        ))}
                      </>
                    );
                  })()}
                </g>
              )}

              {/* Live Diff-Pair Start/Target Preview */}
              {toolMode === "diffpair" && diffPairStart !== null && (
                <g pointerEvents="none">
                  <circle
                    cx={diffPairStart.startP.x}
                    cy={diffPairStart.startP.y}
                    r={strokeScale * 2.2}
                    fill="#22d3ee"
                  />
                  {previewCursorPt && (
                    <line
                      x1={diffPairStart.startP.x}
                      y1={diffPairStart.startP.y}
                      x2={previewCursorPt.x}
                      y2={previewCursorPt.y}
                      stroke="#22d3ee"
                      strokeWidth={Math.max(0.15, diffPairWidthMm)}
                      strokeDasharray={`${strokeScale * 2.5} ${strokeScale * 2}`}
                    />
                  )}
                </g>
              )}

              {/* Translucent Footprint Placement Preview */}
              {toolMode === "place" && selectedFootprint !== null && previewCursorPt !== null && (
                <g pointerEvents="none" opacity={0.65}>
                  <g transform={`translate(${previewCursorPt.x} ${previewCursorPt.y}) rotate(${placeRotationDeg})`}>
                    <rect
                      x={-selectedFootprint.courtyardMm[0] * 0.5}
                      y={-selectedFootprint.courtyardMm[1] * 0.5}
                      width={selectedFootprint.courtyardMm[0]}
                      height={selectedFootprint.courtyardMm[1]}
                      fill="rgba(63, 185, 80, 0.14)"
                      stroke="#3fb950"
                      strokeWidth={strokeScale * 1.1}
                      strokeDasharray={`${strokeScale * 2} ${strokeScale * 1.5}`}
                    />
                    {selectedFootprint.pads.map((pad, idx) => {
                      const padFill = resolvePreviewPadFill(
                        pad.layer,
                        pad.drill,
                        isBottomLayer(editorState.activeLayer),
                      );
                      const minDim = Math.min(pad.width, pad.height);
                      return pad.shape === "circle" ? (
                        <circle
                          key={`fp-prev-${idx}`}
                          cx={pad.x}
                          cy={pad.y}
                          r={Math.max(0.12, pad.width * 0.5)}
                          fill={padFill}
                        />
                      ) : (
                        <rect
                          key={`fp-prev-${idx}`}
                          x={pad.x - pad.width * 0.5}
                          y={pad.y - pad.height * 0.5}
                          width={pad.width}
                          height={pad.height}
                          rx={pad.shape === "oval" ? minDim * 0.5 : pad.shape === "roundrect" ? minDim * 0.25 : 0.05}
                          fill={padFill}
                        />
                      );
                    })}
                  </g>
                  <text
                    x={previewCursorPt.x}
                    y={
                      previewCursorPt.y -
                      Math.max(selectedFootprint.courtyardMm[0], selectedFootprint.courtyardMm[1]) * 0.5 -
                      strokeScale * 1.4
                    }
                    textAnchor="middle"
                    fontSize={Math.max(0.9, strokeScale * 4.5)}
                    fill="#3fb950"
                  >
                    {`${selectedFootprint.name} (${placeRotationDeg}°)`}
                  </text>
                </g>
              )}

              {/* Shift+Drag Marquee Selection Box */}
              {marqueeBox && (
                <rect
                  x={Math.min(marqueeBox.start.x, marqueeBox.end.x)}
                  y={Math.min(marqueeBox.start.y, marqueeBox.end.y)}
                  width={Math.abs(marqueeBox.end.x - marqueeBox.start.x)}
                  height={Math.abs(marqueeBox.end.y - marqueeBox.start.y)}
                  fill="rgba(56, 189, 248, 0.12)"
                  stroke="#38bdf8"
                  strokeWidth={strokeScale * 1.2}
                  strokeDasharray={`${strokeScale * 3} ${strokeScale * 2}`}
                  pointerEvents="none"
                />
              )}

              {/* DRC Violation Markers */}
              {showDrc &&
                editorState.drcViolations.map((v: DRCViolation) => {
                  const r = strokeScale * 2.8;
                  const color = v.severity === "error" ? "#ef4444" : "#f59e0b";
                  return (
                    <g key={v.id}>
                      <title>{`${v.rule}: ${v.message}`}</title>
                      <circle
                        cx={v.position.x}
                        cy={v.position.y}
                        r={r}
                        fill={color}
                        fillOpacity={0.22}
                        stroke={color}
                        strokeWidth={strokeScale * 1.2}
                      />
                      <line
                        x1={v.position.x - r * 0.55}
                        y1={v.position.y - r * 0.55}
                        x2={v.position.x + r * 0.55}
                        y2={v.position.y + r * 0.55}
                        stroke={color}
                        strokeWidth={strokeScale * 1.2}
                      />
                      <line
                        x1={v.position.x + r * 0.55}
                        y1={v.position.y - r * 0.55}
                        x2={v.position.x - r * 0.55}
                        y2={v.position.y + r * 0.55}
                        stroke={color}
                        strokeWidth={strokeScale * 1.2}
                      />
                    </g>
                  );
                })}
            </svg>
          )}
        </div>

        {/* Right-Hand Property Inspector Panel */}
        {showInspector && (
          <aside
            aria-label="PCB Component Property Inspector"
            style={{
              width: 248,
              minWidth: 216,
              borderLeft: `1px solid ${palette.border}`,
              background: palette.surface,
              color: palette.text,
              display: "flex",
              flexDirection: "column",
              minHeight: 0,
              fontSize: 11,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "8px 10px",
                borderBottom: `1px solid ${palette.border}`,
                gap: 6,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span style={{ fontWeight: 700, fontSize: 12 }}>Inspector</span>
                {activeSelectedComponents.length > 1 && (
                  <span
                    style={{
                      padding: "1px 6px",
                      borderRadius: 999,
                      background: palette.activeBtnBg,
                      color: palette.accent,
                      fontSize: 10,
                      fontWeight: 600,
                    }}
                  >
                    {activeSelectedComponents.length} selected
                  </span>
                )}
              </div>
              <button
                type="button"
                aria-label="Close property inspector"
                onClick={() => setShowInspector(false)}
                style={{
                  background: "transparent",
                  border: `1px solid ${palette.border}`,
                  borderRadius: 4,
                  color: palette.muted,
                  cursor: "pointer",
                  fontSize: 12,
                  lineHeight: 1,
                  padding: "2px 6px",
                }}
              >
                ×
              </button>
            </div>

            <div
              style={{
                flex: 1,
                minHeight: 0,
                overflowY: "auto",
                padding: 10,
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              {!inspectedComponent ? (
                <div
                  style={{
                    padding: 10,
                    borderRadius: 6,
                    border: `1px solid ${palette.border}`,
                    background: palette.bg,
                    color: palette.muted,
                    lineHeight: 1.45,
                  }}
                >
                  Select a component on the board (or Shift+drag on empty space for marquee multi-select) to inspect and
                  edit its metadata.
                </div>
              ) : (
                <>
                  {activeSelectedComponents.length > 1 && (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                        padding: "5px 8px",
                        borderRadius: 5,
                        border: `1px solid ${palette.border}`,
                        background: palette.bg,
                        fontSize: 10,
                        color: palette.muted,
                      }}
                    >
                      <span>+{activeSelectedComponents.length - 1} more selected</span>
                      <button type="button" onClick={handleRotateSelected} style={btnStyle(false)}>
                        Rotate All 90°
                      </button>
                    </div>
                  )}

                  {/* Read-only Geometry & Placement Metadata */}
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "82px 1fr",
                      rowGap: 5,
                      columnGap: 6,
                      padding: "8px 9px",
                      borderRadius: 6,
                      border: `1px solid ${palette.border}`,
                      background: palette.bg,
                    }}
                  >
                    <span style={{ color: palette.muted }}>RefDes</span>
                    <strong style={{ fontFamily: "var(--ms-font-mono, monospace)" }}>
                      {inspectedComponent.refdes}
                    </strong>

                    <span style={{ color: palette.muted }}>Layer</span>
                    <span>{formatLayerLabel(inspectedComponent.layer)}</span>

                    <span style={{ color: palette.muted }}>Position</span>
                    <span style={{ fontFamily: "var(--ms-font-mono, monospace)" }}>
                      ({inspectedComponent.x.toFixed(2)}, {inspectedComponent.y.toFixed(2)}) mm
                    </span>

                    <span style={{ color: palette.muted }}>Rotation</span>
                    <span style={{ fontFamily: "var(--ms-font-mono, monospace)" }}>{inspectedComponent.rotation}°</span>

                    <span style={{ color: palette.muted }}>Pad count</span>
                    <span style={{ fontFamily: "var(--ms-font-mono, monospace)" }}>{inspectedComponent.padCount}</span>
                  </div>

                  {/* Editable BOM / Footprint Metadata */}
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 7,
                      padding: "8px 9px",
                      borderRadius: 6,
                      border: `1px solid ${palette.border}`,
                      background: palette.bg,
                    }}
                  >
                    {(
                      [
                        {
                          label: "Value",
                          ariaLabel: "Component Value",
                          value: inspectorValue,
                          onChange: setInspectorValue,
                          placeholder: "e.g. 10k, 100nF",
                          mono: false,
                        },
                        {
                          label: "MPN",
                          ariaLabel: "Component MPN",
                          value: inspectorMpn,
                          onChange: setInspectorMpn,
                          placeholder: "e.g. RC0603FR-0710KL",
                          mono: false,
                        },
                        {
                          label: "Footprint",
                          ariaLabel: "Component Footprint",
                          value: inspectorFootprint,
                          onChange: setInspectorFootprint,
                          placeholder: "e.g. Resistor_SMD:R_0603_1608Metric",
                          mono: true,
                        },
                      ] as const
                    ).map((field) => (
                      <label
                        key={field.label}
                        style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}
                      >
                        {field.label}
                        <input
                          type="text"
                          aria-label={field.ariaLabel}
                          value={field.value}
                          onChange={(e) => field.onChange(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              handleApplyInspectorMetadata();
                            }
                          }}
                          placeholder={field.placeholder}
                          style={{
                            padding: "4px 7px",
                            borderRadius: 4,
                            border: `1px solid ${palette.border}`,
                            background: palette.inputBg,
                            color: palette.text,
                            fontSize: 11,
                            ...(field.mono ? { fontFamily: "var(--ms-font-mono, monospace)" } : {}),
                          }}
                        />
                      </label>
                    ))}

                    <button
                      type="button"
                      onClick={handleApplyInspectorMetadata}
                      style={{
                        ...btnStyle(true),
                        width: "100%",
                        marginTop: 2,
                      }}
                    >
                      Apply
                    </button>
                  </div>
                </>
              )}
            </div>
          </aside>
        )}
      </div>

      {/* Footer Status Bar */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 12,
          padding: "5px 10px",
          background: palette.surface,
          borderTop: `1px solid ${palette.border}`,
          fontSize: 11,
          color: palette.muted,
        }}
      >
        <span
          style={{ color: drcErrors > 0 ? palette.err : drcWarnings > 0 ? palette.warn : palette.ok, fontWeight: 600 }}
        >
          DRC: {drcErrors} err{drcWarnings > 0 ? `, ${drcWarnings} warn` : ""}
        </span>
        <span>Ratsnest: {editorState.ratsnest.length}</span>
        <span>Traces: {editorState.tracks.length}</span>
        <span>Vias: {editorState.vias.length}</span>
        <span>Zones: {editorState.layout.zones?.length ?? 0}</span>
        <span>View: {effectiveRenderMode === "canvas2d" ? "Canvas2D" : "SVG"}</span>
        <span>
          Routing:{" "}
          <strong style={{ color: editorState.isRouting ? palette.accent : palette.text }}>
            {editorState.isRouting ? "Active (ESC cancel / dbl-click commit)" : toolMode}
          </strong>
        </span>
        {highlightedNet && (
          <span style={{ color: isDark ? "#38bdf8" : "#0284c7", fontWeight: 600 }}>Net: {highlightedNet}</span>
        )}
        {statusMessage && <span style={{ marginLeft: "auto", color: palette.text }}>{statusMessage}</span>}
      </div>

      <FootprintEditorModal
        open={footprintEditorOpen}
        colorMode={colorMode}
        onClose={() => setFootprintEditorOpen(false)}
        onSaveToProject={(filename, content) => {
          onUpdateProjectFile?.(filename, content);
          setFootprintEditorOpen(false);
          setStatusMessage(
            onUpdateProjectFile
              ? `Saved ${filename} to project`
              : `Generated ${filename} (no onUpdateProjectFile handler bound)`,
          );
        }}
      />
    </div>
  );
};
