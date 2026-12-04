// SPDX-License-Identifier: AGPL-3.0-or-later

import type { InteractiveBinding } from "../interactive.js";
import type { X6Markup } from "../polyglot-diagram-builder.js";

export interface PscadComponentLike {
  id: string;
  definitionName: string;
  instanceName?: string | undefined;
  position: { x: number; y: number };
  width?: number | undefined;
  height?: number | undefined;
  rotation?: number | undefined;
  orient?: number | undefined;
  mirror?: boolean | undefined;
  disabled?: boolean | undefined;
  z?: number | undefined;
  parameters: Record<string, string | number>;
  line?: number | undefined;
  sourceRange?: { startOffset: number; endOffset: number } | undefined;
  ports?:
    | {
        id: string;
        name: string;
        kind?: string | undefined;
        position?: { x: number; y: number } | undefined;
      }[]
    | undefined;
}

export interface PscadBusLike {
  id: string;
  name: string;
  voltageBaseKv?: number | undefined;
  position: { x: number; y: number };
  length?: number | undefined;
  vertices?: { x: number; y: number }[] | undefined;
  line?: number | undefined;
  sourceRange?: { startOffset: number; endOffset: number } | undefined;
}

export interface PscadWireLike {
  id: string;
  vertices: { x: number; y: number }[];
  connectedPortIds?: string[] | undefined;
  startPortId?: string | undefined;
  endPortId?: string | undefined;
  line?: number | undefined;
  sourceRange?: { startOffset: number; endOffset: number } | undefined;
}

export interface PscadStickyLike {
  id: string;
  position: { x: number; y: number };
  width: number;
  height: number;
  text: string;
}

export interface PscadLineLike {
  id: string;
  classId: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color?: string | undefined;
}

export interface PscadGraphFrameLike {
  id: string;
  title: string;
  kind: "graphframe" | "overlay" | "poly" | "xy";
  curves: string[];
  curveNames?: string[] | undefined;
  min?: number | undefined;
  max?: number | undefined;
  xLabel?: string | undefined;
  position?: { x: number; y: number } | undefined;
  width?: number | undefined;
  height?: number | undefined;
}

export interface PscadModuleLike {
  name?: string | undefined;
  buses: PscadBusLike[];
  components: PscadComponentLike[];
  wires: PscadWireLike[];
  stickies?: PscadStickyLike[] | undefined;
  lines?: PscadLineLike[] | undefined;
  graphFrames?: PscadGraphFrameLike[] | undefined;
  junctions?: { x: number; y: number }[] | undefined;
  wirelessNets?: Record<string, string[]> | undefined;
}

export interface PscadDefinitionLike {
  name?: string | undefined;
  description?: string | undefined;
  svgXml?: string | undefined;
  graphicsXml?: string | undefined;
}

export interface PscadProjectLike {
  name: string;
  projectType?: "case" | "library" | undefined;
  rootModule: PscadModuleLike;
  subModules?: Map<string, PscadModuleLike> | undefined;
  definitions?: Map<string, PscadDefinitionLike> | undefined;
}

export interface X6MarkupAttr {
  x?: number | undefined;
  y?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  cx?: number | undefined;
  cy?: number | undefined;
  r?: number | undefined;
  rx?: number | undefined;
  ry?: number | undefined;
  x1?: number | undefined;
  y1?: number | undefined;
  x2?: number | undefined;
  y2?: number | undefined;
  d?: string | undefined;
  points?: string | undefined;
  transform?: string | undefined;
  fill?: string | undefined;
  stroke?: string | undefined;
  strokeWidth?: number | undefined;
  "stroke-width"?: number | undefined;
  strokeDasharray?: string | undefined;
  "stroke-dasharray"?: string | undefined;
  text?: string | undefined;
  fontSize?: number | undefined;
  "font-size"?: number | undefined;
  fontWeight?: string | number | undefined;
  "font-weight"?: string | number | undefined;
  fontFamily?: string | undefined;
  fontStyle?: string | undefined;
  textAnchor?: string | undefined;
  "text-anchor"?: string | undefined;
  textVerticalAnchor?: string | undefined;
  "text-vertical-anchor"?: string | undefined;
  refX?: number | string | undefined;
  refY?: number | string | undefined;
  refWidth?: number | string | undefined;
  cursor?: string | undefined;
  targetMarker?: { name: string; width?: number; height?: number } | null | undefined;
  [key: string]: unknown;
}

export interface X6CellData {
  id: string;
  shape: string;
  x?: number | undefined;
  y?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  angle?: number | undefined;
  markup?: X6Markup[] | undefined;
  attrs?: Record<string, X6MarkupAttr> | undefined;
  ports?: { groups?: Record<string, unknown>; items?: Record<string, unknown>[] } | undefined;
  properties?: Record<string, unknown> | undefined;
  source?: { cell?: string; port?: string; x?: number; y?: number } | undefined;
  target?: { cell?: string; port?: string; x?: number; y?: number } | undefined;
  vertices?: { x: number; y: number }[] | undefined;
  router?: string | { name: string; args?: Record<string, unknown> | undefined } | undefined;
  data?: Record<string, unknown> | undefined;
  interactive?: InteractiveBinding[] | undefined;
  zIndex?: number | undefined;
  opacity?: number | undefined;
  diffStatus?: "added" | "removed" | "modified" | "unchanged" | undefined;
}

export interface PscadDiagramGraph {
  cells: X6CellData[];
  metadata: {
    projectName: string;
    moduleName?: string | undefined;
    nodeCount: number;
    edgeCount: number;
  };
}

export interface PscadViewportOptions {
  /** Optional world-space bounding box to cull off-screen buses, components, and wires */
  viewport?: { minX: number; minY: number; maxX: number; maxY: number } | undefined;
  /** Optional zoom factor (e.g., < 0.45 triggers simplified low-detail rendering) */
  zoom?: number | undefined;
  /** Threshold of component count above which simplified LOD mode activates automatically (default: 500) */
  lodComponentThreshold?: number | undefined;
  /** Optional map of component definition name (e.g. `master:xfmr-3p2w` or `xfmr-3p2w`) to cleanroom SVG markup. */
  cleanroomIcons?: ReadonlyMap<string, string> | undefined;
  /** When true, prefer `cleanroomIcons` over proprietary `<graphics>` XML from `.pslx`/`.pscx` definitions. */
  cleanroomOnly?: boolean | undefined;
}

export interface PortAnchor {
  cell: string;
  port: string;
  world: { x: number; y: number };
}

export interface BusRenderInfo {
  id: string;
  isVertical: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  axisCoord: number;
  color: string;
  portItems: Record<string, unknown>[];
  portSig: Record<string, unknown>;
}

export interface CategoryCardInfo {
  id: string;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  height: number;
  title: string;
}

export type ViewportPredicate = (x: number, y: number, w?: number, h?: number) => boolean;
