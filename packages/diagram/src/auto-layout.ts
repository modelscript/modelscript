// SPDX-License-Identifier: AGPL-3.0-or-later

import * as antvLayout from "@antv/layout";
import { isEphemeralDiagramNode } from "./drop-placeholder.js";
import { runLayeredLayoutInWorker } from "./layout-worker.js";
import {
  solvePortPlacements,
  type SolverEdge,
  type SolverNode,
  type SolverPort,
  type SolverPortSide,
} from "./port-ilp-solver.js";
import type { PlacementItem } from "./protocol.js";
import * as Spinner from "./spinner.js";
import { getDiagramWasmExports } from "./wasm-hydration.js";

const antvLayoutModule = antvLayout as unknown as {
  DagreLayout?: new (options: Record<string, unknown>) => {
    layout: (model: {
      nodes: { id: string; width: number; height: number }[];
      edges: { source: string; target: string }[];
    }) => {
      nodes?: { id: string; x: number; y: number }[];
      edges?: unknown[];
    };
  };
};

export interface FallbackGridNodeInput {
  id: string;
  width: number;
  height: number;
}

export interface FallbackGridLayoutOptions {
  nodesep?: number | undefined;
  ranksep?: number | undefined;
  padding?: number | undefined;
}

let dagreFallbackWarned = false;

/**
 * Computes a deterministic, non-overlapping grid layout using node dimensions
 * and padding across `Math.ceil(Math.sqrt(nodes.length))` columns.
 */
export function computeFallbackGridLayout(
  nodes: readonly FallbackGridNodeInput[],
  options?: FallbackGridLayoutOptions,
): { nodes: { id: string; x: number; y: number }[] } {
  if (nodes.length === 0) {
    return { nodes: [] };
  }

  const cols = Math.ceil(Math.sqrt(nodes.length));
  const rows = Math.ceil(nodes.length / cols);
  const padX = Math.max(0, options?.padding ?? options?.nodesep ?? 40);
  const padY = Math.max(0, options?.padding ?? options?.ranksep ?? 40);

  const sanitized = nodes.map((n) => ({
    id: n.id,
    width: Number.isFinite(n.width) && n.width > 0 ? n.width : 80,
    height: Number.isFinite(n.height) && n.height > 0 ? n.height : 60,
  }));

  const colWidths = new Array<number>(cols).fill(0);
  const rowHeights = new Array<number>(rows).fill(0);
  for (let i = 0; i < sanitized.length; i++) {
    const item = sanitized[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    if (item.width > colWidths[col]!) colWidths[col] = item.width;
    if (item.height > rowHeights[row]!) rowHeights[row] = item.height;
  }

  const colX = new Array<number>(cols).fill(0);
  for (let c = 1; c < cols; c++) {
    colX[c] = colX[c - 1]! + colWidths[c - 1]! + padX;
  }

  const rowY = new Array<number>(rows).fill(0);
  for (let r = 1; r < rows; r++) {
    rowY[r] = rowY[r - 1]! + rowHeights[r - 1]! + padY;
  }

  return {
    nodes: sanitized.map((item, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      return {
        id: item.id,
        x: colX[col]! + colWidths[col]! / 2,
        y: rowY[row]! + rowHeights[row]! / 2,
      };
    }),
  };
}

/**
 * Fallback layout adapter used when `@antv/layout`'s `DagreLayout` export is unavailable.
 */
export class FallbackDagreLayout {
  private readonly options: FallbackGridLayoutOptions;

  constructor(options: Record<string, unknown> = {}) {
    this.options = {
      nodesep: typeof options["nodesep"] === "number" ? options["nodesep"] : undefined,
      ranksep: typeof options["ranksep"] === "number" ? options["ranksep"] : undefined,
      padding: typeof options["padding"] === "number" ? options["padding"] : undefined,
    };
  }

  layout(model: {
    nodes: { id: string; width: number; height: number }[];
    edges: { source: string; target: string }[];
  }): { nodes: { id: string; x: number; y: number }[] } {
    if (!dagreFallbackWarned) {
      dagreFallbackWarned = true;
      console.warn(
        "[@modelscript/diagram] @antv/layout DagreLayout is unavailable; using deterministic grid layout fallback.",
      );
    }
    return computeFallbackGridLayout(model.nodes, this.options);
  }
}

const DagreLayout =
  antvLayoutModule.DagreLayout || (FallbackDagreLayout as unknown as NonNullable<typeof antvLayoutModule.DagreLayout>);

export interface AutoLayoutNodePort {
  id: string;
  group?: string | undefined;
  args?: Record<string, unknown> | undefined;
  [key: string]: unknown;
}

export interface AutoLayoutNodeLike {
  id: string;
  isNode?: () => boolean;
  getParent?: () => unknown;
  getParentId?: () => string | null | undefined;
  parent?: unknown;
  getPosition: () => { x: number; y: number };
  getSize: () => { width: number; height: number };
  getAngle?: () => number;
  getData?: () => Record<string, unknown> | undefined;
  setPosition: (x: number, y: number, options?: { silent?: boolean | undefined }) => void;
  getPorts?: () => AutoLayoutNodePort[];
  portProp?: (portId: string, path: string, val?: unknown) => unknown;
}

export interface AutoLayoutEdgeTerminal {
  cell?: string | undefined;
  port?: string | undefined;
  [key: string]: unknown;
}

export interface AutoLayoutEdgeLike {
  id?: string;
  getSource?: () => AutoLayoutEdgeTerminal | undefined;
  getTarget?: () => AutoLayoutEdgeTerminal | undefined;
  getSourceCellId: () => string | undefined;
  getTargetCellId: () => string | undefined;
  getSourcePortId?: () => string | undefined;
  getTargetPortId?: () => string | undefined;
  setVertices?: (vertices: { x: number; y: number }[]) => void;
}

export interface AutoLayoutGraphLike {
  disposed?: boolean;
  getNodes: () => AutoLayoutNodeLike[];
  getEdges: () => AutoLayoutEdgeLike[];
  getCellById: (id: string) => AutoLayoutNodeLike | null | undefined;
  batchUpdate: (name: string, fn: () => void) => void;
  container?: { clientWidth?: number; clientHeight?: number } | null;
  options?: { width?: number; height?: number; onAction?: (action: { type: string; items: PlacementItem[] }) => void };
  zoomToFit?: (opts?: Record<string, unknown>) => void;
  zoomToRect?: (rect: { x: number; y: number; width: number; height: number }, opts?: Record<string, unknown>) => void;
  centerContent?: () => void;
  centerPoint?: (x: number, y: number) => void;
}

export interface AutoLayoutOptions {
  algorithm?: "dagre" | "layered" | "elk";
  rankdir?: "LR" | "TB" | "RL" | "BT";
  align?: "UL" | "UR" | "DL" | "DR";
  ranksep?: number;
  nodesep?: number;
  snapGrid?: number | undefined;
  optimizePorts?: boolean | undefined;
  showProgress?: boolean | undefined;
  onAction?: (action: { type: "move"; items: PlacementItem[] }) => void;
  updateSolderDots?: (graph: AutoLayoutGraphLike) => void;
}

function isNodePinned(node: AutoLayoutNodeLike): boolean {
  const data = typeof node.getData === "function" ? node.getData() : undefined;
  return Boolean(data?.["pinned"] || data?.["locked"]);
}

/**
 * Helper to safely extract the port ID from an edge terminal.
 */
function resolveEdgePortId(
  getter: (() => string | undefined) | undefined,
  terminalGetter: (() => AutoLayoutEdgeTerminal | undefined) | undefined,
): string | undefined {
  if (typeof getter === "function") {
    const val = getter();
    if (val) return val;
  }
  if (typeof terminalGetter === "function") {
    const term = terminalGetter();
    if (term?.port) return term.port;
  }
  return undefined;
}

/**
 * Optimizes port placement on nodes using the Global Port ILP Solver to ensure
 * straight (0-bend) connections between adjacent blocks and eliminate edge crossings.
 */
function applyPortOptimization(
  layoutableNodes: AutoLayoutNodeLike[],
  edges: AutoLayoutEdgeLike[],
  g: AutoLayoutGraphLike,
  nodePositions?: Map<string, { x: number; y: number }>,
): void {
  const solverNodes: SolverNode[] = [];
  const solverEdges: SolverEdge[] = [];

  for (const n of layoutableNodes) {
    const rawPorts = typeof n.getPorts === "function" ? n.getPorts() : undefined;
    if (Array.isArray(rawPorts) && rawPorts.length > 0) {
      const size = n.getSize();
      const pos = nodePositions?.get(n.id) ?? n.getPosition();
      const ports: SolverPort[] = rawPorts.map((p) => {
        const side =
          p.group === "left" || p.group === "right" || p.group === "top" || p.group === "bottom"
            ? (p.group as SolverPortSide)
            : undefined;
        return {
          id: p.id,
          nodeId: n.id,
          assignedSide: side,
        };
      });
      solverNodes.push({
        id: n.id,
        x: pos.x,
        y: pos.y,
        width: size.width || 80,
        height: size.height || 60,
        ports,
      });
    }
  }

  if (solverNodes.length === 0) return;

  for (const e of edges) {
    const sNode = e.getSourceCellId();
    const tNode = e.getTargetCellId();
    const sPort = resolveEdgePortId(e.getSourcePortId, e.getSource);
    const tPort = resolveEdgePortId(e.getTargetPortId, e.getTarget);
    if (sNode && tNode && sPort && tPort) {
      solverEdges.push({
        sourceNodeId: sNode,
        sourcePortId: sPort,
        targetNodeId: tNode,
        targetPortId: tPort,
      });
    }
  }

  if (solverEdges.length === 0) return;

  try {
    const solved = solvePortPlacements(solverNodes, solverEdges);
    for (const [portId, placement] of solved) {
      const node = g.getCellById(placement.nodeId);
      if (node && typeof node.portProp === "function") {
        node.portProp(portId, "args", {
          x: placement.relativeX,
          y: placement.relativeY,
        });
      }
    }
  } catch {
    // Non-critical: preserve original port coordinates if ILP solver encounters degenerate layout
  }
}

interface SugiyamaWasmExports {
  memory: WebAssembly.Memory;
  atomicChunkAlloc?: ((size: number) => number) | undefined;
  atomicChunkFree?: ((ptr: number) => void) | undefined;
  alloc?: ((size: number) => number) | undefined;
  free?: ((ptr: number) => void) | undefined;
  diagram_sugiyama_assign_layers: (
    numNodes: number,
    outRowPtr: number,
    outColsPtr: number,
    outLayersPtr: number,
  ) => number;
  diagram_sugiyama_minimize_crossings: (
    numNodes: number,
    numLayers: number,
    layersPtr: number,
    outRowPtr: number,
    outColsPtr: number,
    edgeSrcPortFracPtr: number,
    edgeTgtPortFracPtr: number,
    numSweeps: number,
    outOrderPtr: number,
    outLayerOffsetsPtr: number,
    outPosInLayerPtr: number,
  ) => number;
  diagram_sugiyama_assign_coords: (
    numNodes: number,
    numLayers: number,
    layersPtr: number,
    orderPtr: number,
    layerOffsetsPtr: number,
    outRowPtr: number,
    outColsPtr: number,
    nodeWidthsPtr: number,
    nodeHeightsPtr: number,
    ranksep: number,
    nodesep: number,
    rankdir: number,
    outXPtr: number,
    outYPtr: number,
  ) => number;
}

const SUGIYAMA_RANKDIR_CODE: Record<"LR" | "TB" | "RL" | "BT", number> = {
  LR: 0,
  TB: 1,
  RL: 2,
  BT: 3,
};

function resolveSugiyamaWasmRuntime(): {
  wasm: SugiyamaWasmExports;
  alloc: (size: number) => number;
  free: (ptr: number) => void;
} | null {
  const raw = getDiagramWasmExports() as Partial<SugiyamaWasmExports> | null | undefined;
  if (
    !raw ||
    !raw.memory ||
    typeof raw.memory.buffer !== "object" ||
    typeof raw.diagram_sugiyama_assign_layers !== "function" ||
    typeof raw.diagram_sugiyama_minimize_crossings !== "function" ||
    typeof raw.diagram_sugiyama_assign_coords !== "function"
  ) {
    return null;
  }

  // Pair atomicChunkAlloc/atomicChunkFree or alloc/free so allocator metadata always matches.
  if (typeof raw.atomicChunkAlloc === "function" && typeof raw.atomicChunkFree === "function") {
    return {
      wasm: raw as SugiyamaWasmExports,
      alloc: raw.atomicChunkAlloc,
      free: raw.atomicChunkFree,
    };
  }
  if (typeof raw.alloc === "function" && typeof raw.free === "function") {
    return {
      wasm: raw as SugiyamaWasmExports,
      alloc: raw.alloc,
      free: raw.free,
    };
  }
  return null;
}

interface IndexedLayeredEdge {
  from: number;
  to: number;
  srcFrac: number;
  tgtFrac: number;
}

function hasZeroAdjacentCrossings(
  layerA: number,
  layerB: number,
  layers: Int32Array,
  posInLayer: Int32Array,
  edges: IndexedLayeredEdge[],
): boolean {
  const pairs: [number, number][] = [];
  for (const e of edges) {
    const lf = layers[e.from]!;
    const lt = layers[e.to]!;
    if (lf === layerA && lt === layerB) {
      pairs.push([posInLayer[e.from]!, posInLayer[e.to]!]);
    } else if (lf === layerB && lt === layerA) {
      pairs.push([posInLayer[e.to]!, posInLayer[e.from]!]);
    }
  }
  if (pairs.length <= 1) return true;
  pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let prevTop = pairs[0]![0];
  let prevGroupMaxBot = -1;
  let curGroupMaxBot = pairs[0]![1];
  for (let i = 1; i < pairs.length; i++) {
    const [topPos, botPos] = pairs[i]!;
    if (topPos > prevTop) {
      prevGroupMaxBot = Math.max(prevGroupMaxBot, curGroupMaxBot);
      prevTop = topPos;
      curGroupMaxBot = botPos;
    } else if (botPos > curGroupMaxBot) {
      curGroupMaxBot = botPos;
    }
    if (botPos < prevGroupMaxBot) return false;
  }
  return true;
}

/**
 * Applies port-order tie-breaking when WASM crossing minimization short-circuits
 * at 0 node-level crossings (e.g. single-parent fan-out with ordered port fractions).
 */
function refineZeroCrossingPortOrder(
  numNodes: number,
  numLayers: number,
  layers: Int32Array,
  order: Int32Array,
  layerOffsets: Int32Array,
  inAdj: IndexedLayeredEdge[][],
  outAdj: IndexedLayeredEdge[][],
): void {
  const posInLayer = new Int32Array(numNodes);
  for (let r = 0; r < numLayers; r++) {
    const lStart = layerOffsets[r]!;
    const lEnd = layerOffsets[r + 1]!;
    for (let idx = lStart; idx < lEnd; idx++) {
      posInLayer[order[idx]!] = idx - lStart;
    }
  }

  const allEdges: IndexedLayeredEdge[] = [];
  for (let u = 0; u < numNodes; u++) {
    for (const e of outAdj[u]!) allEdges.push(e);
  }

  const applyLayerSort = (r: number, forward: boolean): void => {
    const lStart = layerOffsets[r]!;
    const lEnd = layerOffsets[r + 1]!;
    const lLen = lEnd - lStart;
    if (lLen <= 1) return;

    const prevSlice = Array.from(order.subarray(lStart, lEnd));
    const scored = prevSlice.map((u, origPos) => {
      let baseSum = 0;
      let biasedSum = 0;
      let cnt = 0;
      if (forward) {
        for (const e of inAdj[u]!) {
          if (layers[e.from]! < r) {
            const pPos = posInLayer[e.from]!;
            const bias = (e.srcFrac - 0.5) * 0.4 - (e.tgtFrac - 0.5) * 0.15;
            baseSum += pPos;
            biasedSum += pPos + bias;
            cnt++;
          }
        }
      } else {
        for (const e of outAdj[u]!) {
          if (layers[e.to]! > r) {
            const sPos = posInLayer[e.to]!;
            const bias = (e.tgtFrac - 0.5) * 0.4 - (e.srcFrac - 0.5) * 0.15;
            baseSum += sPos;
            biasedSum += sPos + bias;
            cnt++;
          }
        }
      }
      return {
        u,
        origPos,
        baseScore: cnt > 0 ? baseSum / cnt : origPos,
        biasedScore: cnt > 0 ? biasedSum / cnt : origPos,
      };
    });

    scored.sort((a, b) => {
      if (Math.abs(a.baseScore - b.baseScore) > 1e-9) return a.baseScore - b.baseScore;
      if (Math.abs(a.biasedScore - b.biasedScore) > 1e-9) return a.biasedScore - b.biasedScore;
      return a.origPos - b.origPos;
    });

    for (let i = 0; i < lLen; i++) {
      const u = scored[i]!.u;
      order[lStart + i] = u;
      posInLayer[u] = i;
    }

    const okUp = r === 0 || hasZeroAdjacentCrossings(r - 1, r, layers, posInLayer, allEdges);
    const okDown = r === numLayers - 1 || hasZeroAdjacentCrossings(r, r + 1, layers, posInLayer, allEdges);
    if (!okUp || !okDown) {
      for (let i = 0; i < lLen; i++) {
        const u = prevSlice[i]!;
        order[lStart + i] = u;
        posInLayer[u] = i;
      }
    }
  };

  for (let r = 1; r < numLayers; r++) applyLayerSort(r, true);
  for (let r = numLayers - 2; r >= 0; r--) applyLayerSort(r, false);
}

function tryComputeLayeredLayoutWasm(
  model: {
    nodes: { id: string; width: number; height: number }[];
    edges: { source: string; target: string; sourcePortFrac?: number; targetPortFrac?: number }[];
  },
  options?: AutoLayoutOptions,
): { nodes: { id: string; x: number; y: number }[] } | null {
  const numNodes = model.nodes.length;
  if (numNodes === 0) return { nodes: [] };

  const rankdir = options?.rankdir ?? "LR";
  const rankdirCode = SUGIYAMA_RANKDIR_CODE[rankdir];
  if (rankdirCode === undefined) return null;

  const ranksep = Math.max(20, options?.ranksep ?? 80);
  const nodesep = Math.max(16, options?.nodesep ?? 60);
  if (!Number.isFinite(ranksep) || !Number.isFinite(nodesep)) return null;

  const runtime = resolveSugiyamaWasmRuntime();
  if (!runtime) return null;

  const nodeIndexById = new Map<string, number>();
  const nodeWidths = new Float64Array(numNodes);
  const nodeHeights = new Float64Array(numNodes);
  for (let i = 0; i < numNodes; i++) {
    const n = model.nodes[i]!;
    if (nodeIndexById.has(n.id)) return null;
    nodeIndexById.set(n.id, i);
    nodeWidths[i] = n.width;
    nodeHeights[i] = n.height;
  }

  const validEdges: IndexedLayeredEdge[] = [];
  const outCounts = new Int32Array(numNodes);
  const outAdj: IndexedLayeredEdge[][] = Array.from({ length: numNodes }, () => []);
  const inAdj: IndexedLayeredEdge[][] = Array.from({ length: numNodes }, () => []);
  let hasCustomPortFrac = false;

  for (const e of model.edges) {
    const from = nodeIndexById.get(e.source);
    const to = nodeIndexById.get(e.target);
    if (from === undefined || to === undefined || from === to) continue;
    const srcFrac = e.sourcePortFrac ?? 0.5;
    const tgtFrac = e.targetPortFrac ?? 0.5;
    if (Math.abs(srcFrac - 0.5) > 1e-6 || Math.abs(tgtFrac - 0.5) > 1e-6) {
      hasCustomPortFrac = true;
    }
    const edge: IndexedLayeredEdge = { from, to, srcFrac, tgtFrac };
    validEdges.push(edge);
    outCounts[from] = outCounts[from]! + 1;
    outAdj[from]!.push(edge);
    inAdj[to]!.push(edge);
  }

  const numEdges = validEdges.length;
  const outRow = new Int32Array(numNodes + 1);
  for (let i = 0; i < numNodes; i++) {
    outRow[i + 1] = outRow[i]! + outCounts[i]!;
  }
  const outCols = new Int32Array(numEdges);
  const edgeSrcPortFrac = new Float64Array(numEdges);
  const edgeTgtPortFrac = new Float64Array(numEdges);
  const cursor = outRow.slice(0, numNodes);
  for (const edge of validEdges) {
    const pos = cursor[edge.from]!;
    cursor[edge.from] = pos + 1;
    outCols[pos] = edge.to;
    edgeSrcPortFrac[pos] = edge.srcFrac;
    edgeTgtPortFrac[pos] = edge.tgtFrac;
  }

  const { wasm, alloc, free } = runtime;
  const allocatedPtrs: number[] = [];
  const allocChecked = (bytes: number): number => {
    const ptr = alloc(bytes) >>> 0;
    if (ptr === 0) {
      throw new Error("WASM Sugiyama allocator returned null pointer");
    }
    allocatedPtrs.push(ptr);
    return ptr;
  };

  try {
    const outRowPtr = allocChecked((numNodes + 1) * 4);
    const layersPtr = allocChecked(numNodes * 4);
    const orderPtr = allocChecked(numNodes * 4);
    const nodeWidthsPtr = allocChecked(numNodes * 8);
    const nodeHeightsPtr = allocChecked(numNodes * 8);
    const outXPtr = allocChecked(numNodes * 8);
    const outYPtr = allocChecked(numNodes * 8);

    const outColsPtr = numEdges > 0 ? allocChecked(numEdges * 4) : 0;
    const edgeSrcPortFracPtr = numEdges > 0 ? allocChecked(numEdges * 8) : 0;
    const edgeTgtPortFracPtr = numEdges > 0 ? allocChecked(numEdges * 8) : 0;

    // Construct TypedArray views only after all allocations above so memory.grow() cannot detach them.
    new Int32Array(wasm.memory.buffer, outRowPtr, numNodes + 1).set(outRow);
    new Float64Array(wasm.memory.buffer, nodeWidthsPtr, numNodes).set(nodeWidths);
    new Float64Array(wasm.memory.buffer, nodeHeightsPtr, numNodes).set(nodeHeights);
    if (numEdges > 0) {
      new Int32Array(wasm.memory.buffer, outColsPtr, numEdges).set(outCols);
      new Float64Array(wasm.memory.buffer, edgeSrcPortFracPtr, numEdges).set(edgeSrcPortFrac);
      new Float64Array(wasm.memory.buffer, edgeTgtPortFracPtr, numEdges).set(edgeTgtPortFrac);
    }

    const numLayers = wasm.diagram_sugiyama_assign_layers(numNodes, outRowPtr, outColsPtr, layersPtr) | 0;
    if (numLayers <= 0) return null;

    const layerOffsetsPtr = allocChecked((numLayers + 1) * 4);

    const crossings =
      wasm.diagram_sugiyama_minimize_crossings(
        numNodes,
        numLayers,
        layersPtr,
        outRowPtr,
        outColsPtr,
        edgeSrcPortFracPtr,
        edgeTgtPortFracPtr,
        8,
        orderPtr,
        layerOffsetsPtr,
        0,
      ) | 0;

    if (crossings === 0 && hasCustomPortFrac && numLayers > 1) {
      const layersCopy = new Int32Array(new Int32Array(wasm.memory.buffer, layersPtr, numNodes));
      const orderCopy = new Int32Array(new Int32Array(wasm.memory.buffer, orderPtr, numNodes));
      const layerOffsetsCopy = new Int32Array(new Int32Array(wasm.memory.buffer, layerOffsetsPtr, numLayers + 1));
      refineZeroCrossingPortOrder(numNodes, numLayers, layersCopy, orderCopy, layerOffsetsCopy, inAdj, outAdj);
      new Int32Array(wasm.memory.buffer, orderPtr, numNodes).set(orderCopy);
    }

    const placed =
      wasm.diagram_sugiyama_assign_coords(
        numNodes,
        numLayers,
        layersPtr,
        orderPtr,
        layerOffsetsPtr,
        outRowPtr,
        outColsPtr,
        nodeWidthsPtr,
        nodeHeightsPtr,
        ranksep,
        nodesep,
        rankdirCode,
        outXPtr,
        outYPtr,
      ) | 0;
    if (placed !== numNodes) return null;

    // Re-read memory.buffer after WASM kernel calls in case internal allocations grew memory.
    const outX = new Float64Array(wasm.memory.buffer, outXPtr, numNodes);
    const outY = new Float64Array(wasm.memory.buffer, outYPtr, numNodes);
    const outNodes: { id: string; x: number; y: number }[] = [];
    for (let i = 0; i < numNodes; i++) {
      const x = outX[i]!;
      const y = outY[i]!;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      outNodes.push({ id: model.nodes[i]!.id, x, y });
    }
    return { nodes: outNodes };
  } catch {
    return null;
  } finally {
    for (let i = allocatedPtrs.length - 1; i >= 0; i--) {
      try {
        free(allocatedPtrs[i]!);
      } catch {
        // ignore free error during cleanup
      }
    }
  }
}

function computeLayeredLayout(
  model: {
    nodes: { id: string; width: number; height: number }[];
    edges: { source: string; target: string; sourcePortFrac?: number; targetPortFrac?: number }[];
  },
  options?: AutoLayoutOptions,
): { nodes: { id: string; x: number; y: number }[] } {
  if (model.nodes.length === 0) return { nodes: [] };
  const wasmResult = tryComputeLayeredLayoutWasm(model, options);
  if (wasmResult) return wasmResult;
  return computeLayeredLayoutTs(model, options);
}

function computeLayeredLayoutTs(
  model: {
    nodes: { id: string; width: number; height: number }[];
    edges: { source: string; target: string; sourcePortFrac?: number; targetPortFrac?: number }[];
  },
  options?: AutoLayoutOptions,
): { nodes: { id: string; x: number; y: number }[] } {
  const rankdir = options?.rankdir ?? "LR";
  const ranksep = Math.max(20, options?.ranksep ?? 80);
  const nodesep = Math.max(16, options?.nodesep ?? 60);
  const horizontal = rankdir === "LR" || rankdir === "RL";
  const reversed = rankdir === "RL" || rankdir === "BT";

  const nodeMap = new Map<string, { id: string; width: number; height: number }>();
  for (const n of model.nodes) nodeMap.set(n.id, n);

  const outAdj = new Map<string, { to: string; srcFrac: number; tgtFrac: number }[]>();
  const inAdj = new Map<string, { from: string; srcFrac: number; tgtFrac: number }[]>();
  for (const n of model.nodes) {
    outAdj.set(n.id, []);
    inAdj.set(n.id, []);
  }
  for (const e of model.edges) {
    if (e.source === e.target || !nodeMap.has(e.source) || !nodeMap.has(e.target)) continue;
    outAdj.get(e.source)!.push({
      to: e.target,
      srcFrac: e.sourcePortFrac ?? 0.5,
      tgtFrac: e.targetPortFrac ?? 0.5,
    });
    inAdj.get(e.target)!.push({
      from: e.source,
      srcFrac: e.sourcePortFrac ?? 0.5,
      tgtFrac: e.targetPortFrac ?? 0.5,
    });
  }

  // 1. Cycle-breaking DFS + Longest-path topological layer assignment
  const visitState = new Map<string, 0 | 1 | 2>();
  const acyclicOut = new Map<string, string[]>();
  for (const n of model.nodes) {
    visitState.set(n.id, 0);
    acyclicOut.set(n.id, []);
  }
  const dfsBreakCycles = (u: string) => {
    visitState.set(u, 1);
    for (const edge of outAdj.get(u) ?? []) {
      const state = visitState.get(edge.to) ?? 0;
      if (state === 0) {
        acyclicOut.get(u)!.push(edge.to);
        dfsBreakCycles(edge.to);
      } else if (state === 2) {
        acyclicOut.get(u)!.push(edge.to);
      }
    }
    visitState.set(u, 2);
  };
  for (const n of model.nodes) {
    if (visitState.get(n.id) === 0) dfsBreakCycles(n.id);
  }

  const rank = new Map<string, number>();
  for (const n of model.nodes) rank.set(n.id, 0);
  for (let pass = 0; pass < model.nodes.length; pass++) {
    let changed = false;
    for (const u of model.nodes) {
      const rU = rank.get(u.id)!;
      for (const v of acyclicOut.get(u.id) ?? []) {
        if ((rank.get(v) ?? 0) < rU + 1) {
          rank.set(v, rU + 1);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  const maxRank = Math.max(0, ...Array.from(rank.values()));
  const layers: string[][] = Array.from({ length: maxRank + 1 }, () => []);
  for (const n of model.nodes) {
    layers[rank.get(n.id)!]!.push(n.id);
  }

  // 2. Multi-pass Sugiyama barycenter crossing-minimization (forward + backward sweeps)
  const indexInLayer = () => {
    const idx = new Map<string, number>();
    for (const layer of layers) {
      layer.forEach((id, pos) => idx.set(id, pos));
    }
    return idx;
  };

  for (let sweep = 0; sweep < 8; sweep++) {
    // Forward sweep: order layer r by upstream barycenter
    let posMap = indexInLayer();
    for (let r = 1; r < layers.length; r++) {
      const layer = layers[r]!;
      const scores = new Map<string, number>();
      layer.forEach((id, origIdx) => {
        const preds = inAdj.get(id) ?? [];
        if (preds.length === 0) {
          scores.set(id, origIdx);
          return;
        }
        let sum = 0;
        for (const p of preds) {
          sum += (posMap.get(p.from) ?? origIdx) + (p.srcFrac - 0.5) * 0.4 - (p.tgtFrac - 0.5) * 0.15;
        }
        scores.set(id, sum / preds.length);
      });
      layer.sort((a, b) => scores.get(a)! - scores.get(b)!);
    }

    // Backward sweep: order layer r by downstream barycenter
    posMap = indexInLayer();
    for (let r = layers.length - 2; r >= 0; r--) {
      const layer = layers[r]!;
      const scores = new Map<string, number>();
      layer.forEach((id, origIdx) => {
        const succs = outAdj.get(id) ?? [];
        if (succs.length === 0) {
          scores.set(id, origIdx);
          return;
        }
        let sum = 0;
        for (const s of succs) {
          sum += (posMap.get(s.to) ?? origIdx) + (s.tgtFrac - 0.5) * 0.4 - (s.srcFrac - 0.5) * 0.15;
        }
        scores.set(id, sum / succs.length);
      });
      layer.sort((a, b) => scores.get(a)! - scores.get(b)!);
    }
  }

  // 3. Coordinate assignment respecting node sizes, ranksep, and nodesep
  const primaryPos = new Map<number, number>();
  let curPrimary = 0;
  for (let rIdx = 0; rIdx < layers.length; rIdx++) {
    const r = reversed ? layers.length - 1 - rIdx : rIdx;
    const layer = layers[r]!;
    let layerThickness = 0;
    for (const id of layer) {
      const n = nodeMap.get(id)!;
      layerThickness = Math.max(layerThickness, horizontal ? n.width : n.height);
    }
    primaryPos.set(r, curPrimary + layerThickness / 2);
    curPrimary += layerThickness + ranksep;
  }

  const outNodes: { id: string; x: number; y: number }[] = [];
  let maxSpan = 0;
  const layerSpans = layers.map((layer) => {
    let total = 0;
    layer.forEach((id, i) => {
      const n = nodeMap.get(id)!;
      total += (horizontal ? n.height : n.width) + (i > 0 ? nodesep : 0);
    });
    if (total > maxSpan) maxSpan = total;
    return total;
  });

  layers.forEach((layer, r) => {
    const pCenter = primaryPos.get(r)!;
    const span = layerSpans[r]!;
    let cursor = -span / 2;
    for (const id of layer) {
      const n = nodeMap.get(id)!;
      const minorSize = horizontal ? n.height : n.width;
      const sCenter = cursor + minorSize / 2;
      cursor += minorSize + nodesep;
      outNodes.push(horizontal ? { id, x: pCenter, y: sCenter } : { id, x: sCenter, y: pCenter });
    }
  });

  return { nodes: outNodes };
}

/**
 * Automatically calculates and applies an optimal spatial layout for diagram components.
 * Preserves the background coordinate system, axes, and non-component annotations.
 *
 * @param g Graph instance to layout.
 * @param options Optional layout configuration overrides.
 * @returns `true` if layout was applied; `false` if skipped (e.g. no layoutable nodes).
 */
export function autoLayoutDiagram(g?: AutoLayoutGraphLike | null, options?: AutoLayoutOptions): boolean {
  if (!g || g.disposed) return false;

  const allNodes = g.getNodes();
  // Filter out background, axes, solder dots, wire crossings, guides, ghosts, and child nodes
  const layoutableNodes = allNodes.filter(
    (n) => !isEphemeralDiagramNode(n.id) && !n.parent && !n.getParentId?.() && !n.getParent?.(),
  );

  // If there are no schematic components (e.g. equation-based model), do not perturb anything!
  if (layoutableNodes.length === 0) {
    return false;
  }

  const layoutableNodeIds = new Set(layoutableNodes.map((n) => n.id));
  const edges = g.getEdges();

  const portOrderFraction = (node: AutoLayoutNodeLike, portId?: string): number => {
    if (!portId) return 0.5;
    const ports = typeof node.getPorts === "function" ? node.getPorts() : undefined;
    if (!ports || ports.length <= 1) return 0.5;
    const idx = ports.findIndex((p) => p.id === portId);
    return idx >= 0 ? idx / (ports.length - 1) : 0.5;
  };

  const nodeById = new Map(layoutableNodes.map((n) => [n.id, n]));
  const modelEdges = edges
    .filter((e) => {
      const s = e.getSourceCellId();
      const t = e.getTargetCellId();
      return s && t && layoutableNodeIds.has(s) && layoutableNodeIds.has(t);
    })
    .map((e) => {
      const sId = e.getSourceCellId()!;
      const tId = e.getTargetCellId()!;
      const sPort = resolveEdgePortId(e.getSourcePortId?.bind(e), e.getSource?.bind(e));
      const tPort = resolveEdgePortId(e.getTargetPortId?.bind(e), e.getTarget?.bind(e));
      return {
        source: sId,
        target: tId,
        sourcePortFrac: portOrderFraction(nodeById.get(sId)!, sPort),
        targetPortFrac: portOrderFraction(nodeById.get(tId)!, tPort),
      };
    });

  // Compact packing for isolated components (e.g. ground, isolated parameters)
  const connectedNodes = new Set<string>();
  modelEdges.forEach((e) => {
    connectedNodes.add(e.source);
    connectedNodes.add(e.target);
  });
  const isolatedNodes = layoutableNodes.filter((n) => !connectedNodes.has(n.id)).map((n) => n.id);
  if (isolatedNodes.length > 2) {
    const cols = Math.ceil(Math.sqrt(isolatedNodes.length));
    for (let i = 0; i < isolatedNodes.length - cols; i++) {
      modelEdges.push({
        source: isolatedNodes[i]!,
        target: isolatedNodes[i + cols]!,
        sourcePortFrac: 0.5,
        targetPortFrac: 0.5,
      });
    }
  }

  const model = {
    nodes: layoutableNodes.map((n) => {
      const size = n.getSize();
      const angle = Math.round(n.getAngle?.() ?? 0);
      const isRotated90or270 = Math.abs(angle % 180) === 90;
      const w = Math.max(isRotated90or270 ? size.height : size.width, 40);
      const h = Math.max(isRotated90or270 ? size.width : size.height, 40);
      return {
        id: n.id,
        width: w,
        height: h,
      };
    }),
    edges: modelEdges,
  };

  const useLayered = options?.algorithm === "layered" || options?.algorithm === "elk";
  const newModel = useLayered
    ? computeLayeredLayout(model, options)
    : new DagreLayout({
        type: "dagre",
        rankdir: options?.rankdir ?? "LR",
        align: options?.align ?? "UL",
        ranksep: options?.ranksep ?? 80,
        nodesep: options?.nodesep ?? 60,
        begin: [0, 0],
        controlPoints: true,
      }).layout(model);
  if (!newModel?.nodes || newModel.nodes.length === 0) return false;

  // Determine target center point from coordinate system / background if present
  const bg = g.getCellById("__diagram_background__");
  let targetCenterX = 0;
  let targetCenterY = 0;
  if (bg && (!bg.isNode || bg.isNode())) {
    const bgPos = bg.getPosition();
    const bgSize = bg.getSize();
    targetCenterX = bgPos.x + bgSize.width / 2;
    targetCenterY = bgPos.y + bgSize.height / 2;
  }

  // Calculate Dagre bounding box (accounting for node centers)
  let minLeft = Infinity;
  let minTop = Infinity;
  let maxRight = -Infinity;
  let maxBottom = -Infinity;

  newModel.nodes.forEach((n) => {
    const node = g.getCellById(n.id);
    if (!node || (node.isNode && !node.isNode())) return;
    const size = node.getSize();
    const w = size.width || 80;
    const h = size.height || 60;
    const left = n.x - w / 2;
    const top = n.y - h / 2;
    minLeft = Math.min(minLeft, left);
    minTop = Math.min(minTop, top);
    maxRight = Math.max(maxRight, left + w);
    maxBottom = Math.max(maxBottom, top + h);
  });

  const layoutCenterX = (minLeft + maxRight) / 2;
  const layoutCenterY = (minTop + maxBottom) / 2;
  const shiftX = targetCenterX - layoutCenterX;
  const shiftY = targetCenterY - layoutCenterY;

  const moveItems: PlacementItem[] = [];
  const snapGrid = options?.snapGrid ?? (g.options as { snapGrid?: number } | undefined)?.snapGrid;
  const snapCoord = (v: number): number =>
    typeof snapGrid === "number" && snapGrid > 1 ? Math.round(v / snapGrid) * snapGrid : Math.round(v);

  g.batchUpdate("layout", () => {
    // 1. Atomic position updates: apply new coordinates inside batch
    const nodePositions = new Map<string, { x: number; y: number }>();
    newModel.nodes?.forEach((n) => {
      const node = g.getCellById(n.id);
      if (node && (!node.isNode || node.isNode()) && !isEphemeralDiagramNode(node.id)) {
        if (isNodePinned(node)) {
          const cur = node.getPosition();
          nodePositions.set(node.id, { x: cur.x, y: cur.y });
          return;
        }
        const size = node.getSize();
        const w = size.width || 80;
        const h = size.height || 60;
        const newX = snapCoord(n.x - w / 2 + shiftX);
        const newY = snapCoord(n.y - h / 2 + shiftY);
        node.setPosition(newX, newY);
        nodePositions.set(node.id, { x: newX, y: newY });
        moveItems.push({
          name: node.id,
          x: newX,
          y: newY,
          width: Math.round(w),
          height: Math.round(h),
          rotation: Math.round(node.getAngle?.() ?? 0),
        });
      }
    });

    // 2. Port constraint optimization: collinear alignments & crossing elimination
    if (options?.optimizePorts !== false) {
      applyPortOptimization(layoutableNodes, edges, g, nodePositions);
    }

    // 3. Sort edges by length so direct local links establish paths before long bus trunks
    const sortedEdges = [...edges].sort((e1, e2) => {
      const s1 = e1.getSourceCellId() ?? "";
      const t1 = e1.getTargetCellId() ?? "";
      const s2 = e2.getSourceCellId() ?? "";
      const t2 = e2.getTargetCellId() ?? "";
      const p1s = nodePositions.get(s1) ?? g.getCellById(s1)?.getPosition();
      const p1t = nodePositions.get(t1) ?? g.getCellById(t1)?.getPosition();
      const p2s = nodePositions.get(s2) ?? g.getCellById(s2)?.getPosition();
      const p2t = nodePositions.get(t2) ?? g.getCellById(t2)?.getPosition();
      if (!p1s || !p1t || !p2s || !p2t) return 0;
      const d1 = Math.hypot(p1s.x - p1t.x, p1s.y - p1t.y);
      const d2 = Math.hypot(p2s.x - p2t.x, p2s.y - p2t.y);
      return d1 - d2;
    });

    // Reset edge intermediate vertices so orthogonal routers recompute clean direct paths
    sortedEdges.forEach((e) => {
      if (typeof e.setVertices === "function") {
        e.setVertices([]);
      }
    });

    // 4. Refresh solder dots and wire crossings at the new edge positions in one atomic pass
    if (options?.updateSolderDots) {
      options.updateSolderDots(g);
    }
  });

  // Enqueue diagram action so positions persist to document source and allow Ctrl+Z undo
  if (moveItems.length > 0) {
    if (options?.onAction) {
      options.onAction({ type: "move", items: moveItems });
    } else if (g.options?.onAction) {
      g.options.onAction({ type: "move", items: moveItems });
    }
  }

  // Rescale viewport smoothly respecting coordinate system or content bounds
  if (bg && (!bg.isNode || bg.isNode())) {
    const bgPos = bg.getPosition();
    const bgSize = bg.getSize();
    const expandedRect = {
      x: bgPos.x - bgSize.width * 0.125,
      y: bgPos.y - bgSize.height * 0.125,
      width: bgSize.width * 1.25,
      height: bgSize.height * 1.25,
    };
    if (typeof g.zoomToRect === "function" && g.container) {
      const cw = g.container.clientWidth || 800;
      const ch = g.container.clientHeight || 600;
      g.zoomToRect(expandedRect, { viewportArea: { x: 0, y: 0, width: cw, height: ch } });
    }
    if (typeof g.centerPoint === "function") {
      g.centerPoint(targetCenterX, targetCenterY);
    }
  } else {
    const containerW =
      g.container?.clientWidth && g.container.clientWidth > 0 ? g.container.clientWidth : g.options?.width || 800;
    const containerH =
      g.container?.clientHeight && g.container.clientHeight > 0 ? g.container.clientHeight : g.options?.height || 600;
    if (typeof g.zoomToFit === "function") {
      g.zoomToFit({ padding: 20, maxScale: 1, viewportArea: { x: 0, y: 0, width: containerW, height: containerH } });
    }
    if (typeof g.centerContent === "function") {
      g.centerContent();
    }
  }

  return true;
}

/**
 * Asynchronously calculates and applies an optimal spatial layout for diagram components.
 * For large models, yields to the browser event loop and displays a progress spinner to
 * prevent UI stutter.
 */
export async function autoLayoutDiagramAsync(
  g?: AutoLayoutGraphLike | null,
  options?: AutoLayoutOptions,
): Promise<boolean> {
  if (!g || g.disposed) return false;

  const allNodes = g.getNodes();
  const layoutableNodes = allNodes.filter(
    (n) => !isEphemeralDiagramNode(n.id) && !n.parent && !n.getParentId?.() && !n.getParent?.(),
  );

  if (layoutableNodes.length === 0) return false;

  const isLargeGraph = layoutableNodes.length >= 30;
  const showProgress = options?.showProgress !== false && isLargeGraph;

  if (showProgress) {
    Spinner.show();
    // Yield to let the browser paint the spinner before running Dagre
    await new Promise((resolve) => setTimeout(resolve, 16));
  }

  try {
    // Offload large layered/ELK layouts (>= 60 nodes) to a background Web Worker when available
    const useLayered = options?.algorithm === "layered" || options?.algorithm === "elk";
    if (useLayered && layoutableNodes.length >= 60) {
      const edges = g.getEdges();
      const layoutableIdSet = new Set(layoutableNodes.map((n) => n.id));
      const workerModel = {
        nodes: layoutableNodes.map((n) => {
          const size = n.getSize();
          return { id: n.id, width: size.width || 80, height: size.height || 60 };
        }),
        edges: edges
          .map((e) => ({ source: e.getSourceCellId() ?? "", target: e.getTargetCellId() ?? "" }))
          .filter((e) => e.source && e.target && layoutableIdSet.has(e.source) && layoutableIdSet.has(e.target)),
      };
      const workerRes = await runLayeredLayoutInWorker(
        workerModel,
        { rankdir: options?.rankdir, ranksep: options?.ranksep, nodesep: options?.nodesep },
        () => computeLayeredLayout(workerModel, options),
      );
      if (workerRes.nodes.length > 0 && !g.disposed) {
        const moveItems: PlacementItem[] = [];
        const nodePositions = new Map<string, { x: number; y: number }>();
        const snapGrid = options?.snapGrid ?? (g.options as { snapGrid?: number } | undefined)?.snapGrid;
        const snapCoord = (v: number): number =>
          typeof snapGrid === "number" && snapGrid > 1 ? Math.round(v / snapGrid) * snapGrid : Math.round(v);
        g.batchUpdate("autoLayoutWorker", () => {
          for (const placed of workerRes.nodes) {
            const node = g.getCellById(placed.id);
            if (!node) continue;
            if (isNodePinned(node)) {
              const cur = node.getPosition();
              nodePositions.set(node.id, { x: cur.x, y: cur.y });
              continue;
            }
            const size = node.getSize();
            const w = size.width || 80;
            const h = size.height || 60;
            const newX = snapCoord(placed.x - w / 2);
            const newY = snapCoord(placed.y - h / 2);
            node.setPosition(newX, newY);
            nodePositions.set(node.id, { x: newX, y: newY });
            moveItems.push({
              name: node.id,
              x: newX,
              y: newY,
              width: Math.round(w),
              height: Math.round(h),
              rotation: Math.round(node.getAngle?.() ?? 0),
            });
          }
          if (options?.optimizePorts !== false) {
            applyPortOptimization(layoutableNodes, edges, g, nodePositions);
          }
          edges.forEach((e) => e.setVertices?.([]));
          options?.updateSolderDots?.(g);
        });
        if (moveItems.length > 0) {
          (options?.onAction ?? g.options?.onAction)?.({ type: "move", items: moveItems });
        }
        g.zoomToFit?.({ padding: 20, maxScale: 1 });
        g.centerContent?.();
        return true;
      }
    }
    return autoLayoutDiagram(g, options);
  } finally {
    if (showProgress) {
      Spinner.hide();
    }
  }
}

/**
 * Multi-pass Sugiyama layered layout with barycenter port crossing minimization
 * and Global Port ILP collinear alignment.
 */
export function layoutWithElk(g?: AutoLayoutGraphLike | null, options?: AutoLayoutOptions): boolean {
  return autoLayoutDiagram(g, {
    ...options,
    algorithm: "elk",
    optimizePorts: options?.optimizePorts ?? true,
  });
}
