// SPDX-License-Identifier: AGPL-3.0-or-later

import { IndexedMinHeap } from "@modelscript/runtime";
import { getPlacedPinPosition, type PlacementResult } from "./floorplan-place.js";

export interface RoutedWireSegment {
  net: string;
  layer: number; // 5=M1, 7=M2, 9=M3, 11=M4
  widthDb: number;
  points: Array<{ x: number; y: number }>;
  isClock?: boolean | undefined;
}

export interface RoutedVia {
  net: string;
  viaLayer: number; // 6=VIA1, 8=VIA2, 10=VIA3
  xDb: number;
  yDb: number;
}

export interface RoutingResult {
  wires: RoutedWireSegment[];
  vias: RoutedVia[];
  totalWirelengthUm: number;
  viaCount: number;
  clockSinks: number;
}

const TRACK_PITCH_DB = 400; // 0.4 um routing pitch
const WIRE_WIDTH_DB = 200; // 0.2 um wire width
// Metal layers: idx 0 -> M1(5, H), idx 1 -> M2(7, V), idx 2 -> M3(9, H), idx 3 -> M4(11, V)
const METAL_LAYERS = [5, 7, 9, 11] as const;
const VIA_LAYERS = [6, 8, 10] as const;

function snapTrack(coord: number): number {
  return Math.round(coord / TRACK_PITCH_DB);
}

function trackToDb(track: number): number {
  return track * TRACK_PITCH_DB;
}

function layerIndexForGdsLayer(layer: number): number {
  const idx = METAL_LAYERS.indexOf(layer as (typeof METAL_LAYERS)[number]);
  return idx >= 0 ? idx : 1;
}

/**
 * Performs Clock-Tree Synthesis (H-tree/trunk) and 4-layer (M1-M4) 3D grid A* routing
 * with via insertion over a placed standard-cell layout.
 */
export function routePlacedDesign(placement: PlacementResult): RoutingResult {
  const wires: RoutedWireSegment[] = [];
  const vias: RoutedVia[] = [];
  const occupied = new Set<string>();

  const maxGx = Math.ceil(placement.dieWidthDb / TRACK_PITCH_DB) + 2;
  const maxGy = Math.ceil(placement.dieHeightDb / TRACK_PITCH_DB) + 2;

  const cellKey = (gx: number, gy: number, lz: number) => `${gx},${gy},${lz}`;
  const markOccupied = (gx: number, gy: number, lz: number) => occupied.add(cellKey(gx, gy, lz));

  // Build pin list per net
  interface PinEndpoint {
    gx: number;
    gy: number;
    lz: number;
    xDb: number;
    yDb: number;
  }

  const netPins = new Map<string, PinEndpoint[]>();
  const addPin = (net: string, xDb: number, yDb: number, gdsLayer: number) => {
    const gx = snapTrack(xDb);
    const gy = snapTrack(yDb);
    const lz = layerIndexForGdsLayer(gdsLayer);
    const arr = netPins.get(net) ?? [];
    arr.push({ gx, gy, lz, xDb, yDb });
    netPins.set(net, arr);
  };

  for (const io of placement.ioPins) {
    addPin(io.name, io.xDb, io.yDb, 7);
    // Connect IO pin tap to perimeter IO pad on Metal3
    wires.push({
      net: io.name,
      layer: 9,
      widthDb: 360,
      points: [
        { x: io.xDb, y: io.yDb },
        { x: io.padXDb + 3000, y: io.padYDb + 3000 },
      ],
    });
    vias.push({ net: io.name, viaLayer: 8, xDb: io.xDb, yDb: io.yDb });
  }

  for (const cell of placement.cells) {
    for (const [pin, net] of [...Object.entries(cell.inputs), ...Object.entries(cell.outputs)]) {
      const pos = getPlacedPinPosition(cell, pin);
      addPin(net, pos.xDb, pos.yDb, pos.layer);
    }
  }

  // 1. Clock-Tree Synthesis (balanced M3 spine + M2 branches)
  let clockSinks = 0;
  const clkNet = placement.netlist.clockNet;
  if (clkNet && netPins.has(clkNet)) {
    const clkEndpoints = netPins.get(clkNet)!;
    clockSinks = clkEndpoints.length;
    if (clkEndpoints.length >= 2) {
      const spineY = Math.round(placement.coreY0Db + placement.coreHeightDb * 0.5);
      const minX = clkEndpoints.reduce((m, p) => Math.min(m, p.xDb), Infinity);
      const maxX = clkEndpoints.reduce((m, p) => Math.max(m, p.xDb), -Infinity);

      // Horizontal M3 clock spine
      wires.push({
        net: clkNet,
        layer: 9,
        widthDb: 320,
        points: [
          { x: minX, y: spineY },
          { x: maxX, y: spineY },
        ],
        isClock: true,
      });

      // Vertical M2 branches to each clock sink
      for (const ep of clkEndpoints) {
        wires.push({
          net: clkNet,
          layer: 7,
          widthDb: 240,
          points: [
            { x: ep.xDb, y: spineY },
            { x: ep.xDb, y: ep.yDb },
          ],
          isClock: true,
        });
        vias.push({ net: clkNet, viaLayer: 8, xDb: ep.xDb, yDb: spineY });
        if (ep.lz === 0) {
          vias.push({ net: clkNet, viaLayer: 6, xDb: ep.xDb, yDb: ep.yDb });
        }
      }
    }
    netPins.delete(clkNet);
  }

  // 2. Sort signal nets by HPWL (short nets first)
  const sortedNets = [...netPins.entries()]
    .filter(([, eps]) => eps.length >= 2)
    .map(([net, eps]) => {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const e of eps) {
        if (e.gx < minX) minX = e.gx;
        if (e.gx > maxX) maxX = e.gx;
        if (e.gy < minY) minY = e.gy;
        if (e.gy > maxY) maxY = e.gy;
      }
      return { net, eps, hpwl: maxX - minX + (maxY - minY) };
    })
    .sort((a, b) => a.hpwl - b.hpwl);

  const emitOrthogonalFallback = (net: string, a: PinEndpoint, b: PinEndpoint) => {
    const midX = b.xDb;
    const midY = a.yDb;
    if (a.xDb !== midX) {
      wires.push({
        net,
        layer: 9, // M3 horizontal
        widthDb: WIRE_WIDTH_DB,
        points: [
          { x: a.xDb, y: a.yDb },
          { x: midX, y: midY },
        ],
      });
    }
    if (midY !== b.yDb) {
      wires.push({
        net,
        layer: 7, // M2 vertical
        widthDb: WIRE_WIDTH_DB,
        points: [
          { x: midX, y: midY },
          { x: b.xDb, y: b.yDb },
        ],
      });
      vias.push({ net, viaLayer: 8, xDb: midX, yDb: midY });
    }
    if (a.lz === 0) vias.push({ net, viaLayer: 6, xDb: a.xDb, yDb: a.yDb });
    if (b.lz === 0) vias.push({ net, viaLayer: 6, xDb: b.xDb, yDb: b.yDb });
  };

  const routeTwoPinAStar = (net: string, src: PinEndpoint, dst: PinEndpoint): void => {
    if (src.gx === dst.gx && src.gy === dst.gy) {
      if (src.lz !== dst.lz) {
        const lo = Math.min(src.lz, dst.lz);
        const hi = Math.max(src.lz, dst.lz);
        for (let l = lo; l < hi; l++) {
          vias.push({ net, viaLayer: VIA_LAYERS[l]!, xDb: src.xDb, yDb: src.yDb });
        }
      }
      return;
    }

    const minBx = Math.max(0, Math.min(src.gx, dst.gx) - 8);
    const maxBx = Math.min(maxGx, Math.max(src.gx, dst.gx) + 8);
    const minBy = Math.max(0, Math.min(src.gy, dst.gy) - 8);
    const maxBy = Math.min(maxGy, Math.max(src.gy, dst.gy) + 8);

    const nodes: Array<{ gx: number; gy: number; lz: number; parent: number }> = [];
    const nodeIdx = new Map<string, number>();
    const gScore = new Map<number, number>();
    const heap = new IndexedMinHeap(256);

    const startKey = cellKey(src.gx, src.gy, src.lz);
    nodes.push({ gx: src.gx, gy: src.gy, lz: src.lz, parent: -1 });
    nodeIdx.set(startKey, 0);
    gScore.set(0, 0);
    heap.push(0, Math.abs(dst.gx - src.gx) + Math.abs(dst.gy - src.gy));

    let foundIdx = -1;
    let expansions = 0;
    const maxExpansions = 2500;

    while (heap.length > 0 && expansions++ < maxExpansions) {
      const { id: currId } = heap.pop();
      const curr = nodes[currId]!;
      if (curr.gx === dst.gx && curr.gy === dst.gy && curr.lz === dst.lz) {
        foundIdx = currId;
        break;
      }

      const currG = gScore.get(currId) ?? 0;
      const neighbors: Array<{ gx: number; gy: number; lz: number; stepCost: number }> = [];

      // Preferred direction: even layers (M1=0, M3=2) horizontal, odd layers (M2=1, M4=3) vertical
      const isHoriz = curr.lz % 2 === 0;
      if (isHoriz) {
        if (curr.gx + 1 <= maxBx) neighbors.push({ gx: curr.gx + 1, gy: curr.gy, lz: curr.lz, stepCost: 1 });
        if (curr.gx - 1 >= minBx) neighbors.push({ gx: curr.gx - 1, gy: curr.gy, lz: curr.lz, stepCost: 1 });
        if (curr.gy + 1 <= maxBy) neighbors.push({ gx: curr.gx, gy: curr.gy + 1, lz: curr.lz, stepCost: 3.5 });
        if (curr.gy - 1 >= minBy) neighbors.push({ gx: curr.gx, gy: curr.gy - 1, lz: curr.lz, stepCost: 3.5 });
      } else {
        if (curr.gy + 1 <= maxBy) neighbors.push({ gx: curr.gx, gy: curr.gy + 1, lz: curr.lz, stepCost: 1 });
        if (curr.gy - 1 >= minBy) neighbors.push({ gx: curr.gx, gy: curr.gy - 1, lz: curr.lz, stepCost: 1 });
        if (curr.gx + 1 <= maxBx) neighbors.push({ gx: curr.gx + 1, gy: curr.gy, lz: curr.lz, stepCost: 3.5 });
        if (curr.gx - 1 >= minBx) neighbors.push({ gx: curr.gx - 1, gy: curr.gy, lz: curr.lz, stepCost: 3.5 });
      }
      if (curr.lz + 1 < METAL_LAYERS.length) neighbors.push({ gx: curr.gx, gy: curr.gy, lz: curr.lz + 1, stepCost: 4 });
      if (curr.lz - 1 >= 0) neighbors.push({ gx: curr.gx, gy: curr.gy, lz: curr.lz - 1, stepCost: 4 });

      for (const nb of neighbors) {
        const k = cellKey(nb.gx, nb.gy, nb.lz);
        const isGoal = nb.gx === dst.gx && nb.gy === dst.gy && nb.lz === dst.lz;
        if (!isGoal && occupied.has(k)) continue;

        const nextG = currG + nb.stepCost;
        let nbId = nodeIdx.get(k);
        if (nbId === undefined) {
          nbId = nodes.length;
          nodes.push({ gx: nb.gx, gy: nb.gy, lz: nb.lz, parent: currId });
          nodeIdx.set(k, nbId);
          gScore.set(nbId, nextG);
          const h = Math.abs(dst.gx - nb.gx) + Math.abs(dst.gy - nb.gy) + Math.abs(dst.lz - nb.lz) * 2;
          heap.push(nbId, nextG + h);
        } else if (nextG < (gScore.get(nbId) ?? Infinity)) {
          nodes[nbId]!.parent = currId;
          gScore.set(nbId, nextG);
          const h = Math.abs(dst.gx - nb.gx) + Math.abs(dst.gy - nb.gy) + Math.abs(dst.lz - nb.lz) * 2;
          heap.push(nbId, nextG + h);
        }
      }
    }

    if (foundIdx < 0) {
      emitOrthogonalFallback(net, src, dst);
      return;
    }

    // Reconstruct path and collapse collinear segments per layer
    const path: Array<{ gx: number; gy: number; lz: number }> = [];
    let cur = foundIdx;
    while (cur >= 0) {
      const n = nodes[cur]!;
      path.push({ gx: n.gx, gy: n.gy, lz: n.lz });
      markOccupied(n.gx, n.gy, n.lz);
      cur = n.parent;
    }
    path.reverse();

    let segStart = 0;
    for (let i = 1; i < path.length; i++) {
      const prev = path[i - 1]!;
      const curr = path[i]!;
      if (curr.lz !== prev.lz) {
        if (i - 1 > segStart) {
          const pts = path.slice(segStart, i).map((p) => ({ x: trackToDb(p.gx), y: trackToDb(p.gy) }));
          wires.push({ net, layer: METAL_LAYERS[prev.lz]!, widthDb: WIRE_WIDTH_DB, points: pts });
        }
        const viaIdx = Math.min(prev.lz, curr.lz);
        vias.push({ net, viaLayer: VIA_LAYERS[viaIdx]!, xDb: trackToDb(prev.gx), yDb: trackToDb(prev.gy) });
        segStart = i;
      }
    }
    if (path.length - 1 > segStart) {
      const lastLz = path[path.length - 1]!.lz;
      const pts = path.slice(segStart).map((p) => ({ x: trackToDb(p.gx), y: trackToDb(p.gy) }));
      wires.push({ net, layer: METAL_LAYERS[lastLz]!, widthDb: WIRE_WIDTH_DB, points: pts });
    }
  };

  for (const { net, eps } of sortedNets) {
    // Prim MST decomposition across endpoints
    const connected = [eps[0]!];
    const remaining = eps.slice(1);
    while (remaining.length > 0) {
      let bestRemIdx = 0;
      let bestConn = connected[0]!;
      let bestDist = Infinity;
      for (let r = 0; r < remaining.length; r++) {
        const rem = remaining[r]!;
        for (const c of connected) {
          const d = Math.abs(c.gx - rem.gx) + Math.abs(c.gy - rem.gy);
          if (d < bestDist) {
            bestDist = d;
            bestRemIdx = r;
            bestConn = c;
          }
        }
      }
      const nextEp = remaining.splice(bestRemIdx, 1)[0]!;
      routeTwoPinAStar(net, bestConn, nextEp);
      connected.push(nextEp);
    }
  }

  let wirelengthDb = 0;
  for (const w of wires) {
    for (let i = 1; i < w.points.length; i++) {
      const a = w.points[i - 1]!;
      const b = w.points[i]!;
      wirelengthDb += Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
    }
  }

  return {
    wires,
    vias,
    totalWirelengthUm: Number((wirelengthDb * 1e-3).toFixed(2)),
    viaCount: vias.length,
    clockSinks,
  };
}
