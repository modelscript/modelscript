// SPDX-License-Identifier: AGPL-3.0-or-later

/** 2D Cartesian coordinate point in diagram space. */
export interface PointLike {
  /** Horizontal X coordinate. */
  x: number;
  /** Vertical Y coordinate. */
  y: number;
}

/** Axis-aligned rectangular bounding box in diagram space. */
export interface RectLike {
  /** Left-edge X coordinate. */
  x: number;
  /** Top-edge Y coordinate. */
  y: number;
  /** Rectangle width in diagram units. */
  width: number;
  /** Rectangle height in diagram units. */
  height: number;
}

/** Cardinal boundary face of a component node in X6 screen coordinates (+y down). */
export type PortSide = "top" | "bottom" | "left" | "right";

/** Outward unit normal vector for a component port in X6 screen coordinates (+y down). */
export interface PortNormal {
  /** Horizontal unit normal component (-1 left, 0 vertical, +1 right). */
  nx: -1 | 0 | 1;
  /** Vertical unit normal component (-1 top, 0 horizontal, +1 bottom). */
  ny: -1 | 0 | 1;
  /** Cardinal side corresponding to `(nx, ny)`. */
  side: PortSide;
}

/** Configuration options for the orthogonal A* port router. */
export interface RouterOptions {
  /** Minimum clearance padding around obstacle rectangles (default: `12`). */
  padding?: number | undefined;
  /** Grid step discretization size in diagram units (default: `10`). */
  step?: number | undefined;
  /** Maximum number of A* search iterations before falling back to an L-shaped route (default: `800`). */
  maxIterations?: number | undefined;
  /** Zero-based index of this edge within a parallel multi-edge bundle. */
  parallelIndex?: number | undefined;
  /** Total number of edges in the parallel multi-edge bundle. */
  parallelCount?: number | undefined;
  /** Perpendicular spacing between adjacent parallel channels in diagram units (default: `10`). */
  channelSpacing?: number | undefined;
  /** Outward cardinal side of the source port. */
  sourceSide?: PortSide | undefined;
  /** Outward cardinal side of the target port. */
  targetSide?: PortSide | undefined;
  /** Bounding box of the source component node (used to prevent self-impalement). */
  sourceBox?: RectLike | undefined;
  /** Bounding box of the target component node (used to prevent self-impalement). */
  targetBox?: RectLike | undefined;
  /** Minimum outward port lead-out stub length in diagram units (default: `10`). */
  stubLength?: number | undefined;
  /** Existing wire paths in diagram coordinates used to penalize wire crossings and overlaps. */
  existingWires?: PointLike[][] | undefined;
}

/**
 * Converts a cardinal `PortSide` into a `PortNormal` vector in X6 coordinates (`+y` down).
 */
export function sideToNormal(side: PortSide): PortNormal {
  switch (side) {
    case "top":
      return { nx: 0, ny: -1, side: "top" };
    case "bottom":
      return { nx: 0, ny: 1, side: "bottom" };
    case "left":
      return { nx: -1, ny: 0, side: "left" };
    case "right":
      return { nx: 1, ny: 0, side: "right" };
  }
}

export interface RouterPortConfig {
  id?: string | undefined;
  name?: string | undefined;
  args?: { x?: number | undefined; y?: number | undefined } | undefined;
  position?:
    { name?: string | undefined; args?: { x?: number | undefined; y?: number | undefined } | undefined } | undefined;
  group?: string | undefined;
  side?: string | undefined;
  x?: number | undefined;
  y?: number | undefined;
}

export interface RouterNodeLike {
  id?: string | undefined;
  x?: number | undefined;
  y?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  angle?: number | undefined;
  getPosition?: (() => { x?: number | undefined; y?: number | undefined } | null | undefined) | undefined;
  getSize?: (() => { width?: number | undefined; height?: number | undefined } | null | undefined) | undefined;
  getBBox?: (() => Partial<RectLike> | null | undefined) | undefined;
  getAngle?: (() => number | undefined) | undefined;
  getData?: (() => Record<string, unknown> | null | undefined) | undefined;
  getPortProp?: ((portId: string, prop?: string) => RouterPortConfig | null | undefined) | undefined;
  getPort?: ((portId: string) => RouterPortConfig | null | undefined) | undefined;
  getPorts?: (() => RouterPortConfig[] | null | undefined) | undefined;
}

export interface RouterTerminalRef {
  cell?: string | undefined;
  port?: string | undefined;
  x?: number | undefined;
  y?: number | undefined;
}

export interface RouterEdgeLike {
  id?: string | undefined;
  source?: RouterTerminalRef | undefined;
  target?: RouterTerminalRef | undefined;
  getSourceCellId?: (() => string | undefined) | undefined;
  getTargetCellId?: (() => string | undefined) | undefined;
  getSourcePortId?: (() => string | undefined) | undefined;
  getTargetPortId?: (() => string | undefined) | undefined;
  getSourceCell?: (() => RouterNodeLike | null | undefined) | undefined;
  getTargetCell?: (() => RouterNodeLike | null | undefined) | undefined;
  getSource?: (() => RouterTerminalRef | null | undefined) | undefined;
  getTarget?: (() => RouterTerminalRef | null | undefined) | undefined;
  getSourcePoint?: (() => PointLike | null | undefined) | undefined;
  getTargetPoint?: (() => PointLike | null | undefined) | undefined;
  getVertices?: (() => PointLike[] | null | undefined) | undefined;
  setVertices?: ((vertices: PointLike[], options?: { ignoreSnap?: boolean | undefined }) => void) | undefined;
}

export interface RouterGraphLike {
  getEdges?: (() => RouterEdgeLike[]) | undefined;
  getNodes?: (() => RouterNodeLike[]) | undefined;
  getCellById?: ((id?: string) => RouterNodeLike | null | undefined) | undefined;
  getConnectedEdges?: ((node: RouterNodeLike) => RouterEdgeLike[]) | undefined;
  findViewByCell?(cell: RouterEdgeLike): { routePoints?: PointLike[] | undefined } | null | undefined;
}

export interface RouterEdgeViewLike {
  sourcePoint?: PointLike | null | undefined;
  targetPoint?: PointLike | null | undefined;
  sourceAnchor?: PointLike | null | undefined;
  targetAnchor?: PointLike | null | undefined;
  graph?: RouterGraphLike | null | undefined;
  cell?: RouterEdgeLike | null | undefined;
}

/** Configuration options for orthogonal loop and self-reversal pruning. */
export interface PruneOptions {
  /** Obstacle bounding boxes to avoid clipping through. */
  obstacles?: RectLike[] | undefined;
  /** Minimum clearance padding around obstacle bounding boxes (default: `4`). */
  padding?: number | undefined;
  /** Outward normal of the departure source port. */
  sourceNormal?: PortNormal | null | undefined;
  /** Outward normal of the arrival target port. */
  targetNormal?: PortNormal | null | undefined;
  /** Bounding box of the source component node. */
  sourceBox?: RectLike | null | undefined;
  /** Bounding box of the target component node. */
  targetBox?: RectLike | null | undefined;
}

/** Orthogonal boundary stem line projecting an internal port pad to its closest exterior node face. */
export interface BoundaryStemLine {
  /** Unique identifier of the stem line (`stem_<nodeId>_<portId>`). */
  id: string;
  /** ID of the parent component node. */
  nodeId: string;
  /** ID of the internal port. */
  portId: string;
  /** Internal port anchor point. */
  start: PointLike;
  /** Projected point on the exterior boundary of the node. */
  end: PointLike;
  /** Target boundary face of the node. */
  side: "top" | "bottom" | "left" | "right";
}

/** Orthogonal line segment used to detect wire crossings for semicircular bridge jumpovers. */
export interface JumpoverSegment {
  /** First endpoint of the obstacle segment. */
  p1: PointLike;
  /** Second endpoint of the obstacle segment. */
  p2: PointLike;
  /** Optional edge ID to avoid self-crossing detection. */
  edgeId?: string | undefined;
  /** Optional electrical net ID to avoid hopping over wires belonging to the same net. */
  netId?: string | undefined;
  /** Whether the obstacle edge itself hops over perpendicular wires (used to avoid double-hopping). */
  hasJumpover?: boolean | undefined;
}

/** Options for configuring semicircular bridge jumpover path generation. */
export interface JumpoverOptions {
  /** Radius of the semicircular jumpover arc. Default is 5. */
  radius?: number | undefined;
  /**
   * Orientation of segments that can create jumpover bridges over perpendicular obstacles:
   * - "both": Both horizontal and vertical segments can hop (default).
   * - "horizontal": Only horizontal segments hop over vertical obstacles (standard schematic EDA convention).
   * - "vertical": Only vertical segments hop over horizontal obstacles.
   */
  axis?: "both" | "horizontal" | "vertical" | undefined;
  /** Sweep direction for horizontal segment hops: "up" (negative Y, default) or "down" (positive Y). */
  horizontalHop?: "up" | "down" | undefined;
  /** Sweep direction for vertical segment hops: "right" (positive X, default) or "left" (negative X). */
  verticalHop?: "right" | "left" | undefined;
  /** Edge ID of the current wire being routed (used to exclude self-segments). */
  edgeId?: string | undefined;
  /** Electrical net ID of the wire being routed (used to exclude same-net segments). */
  netId?: string | undefined;
  /** Solder dot locations to suppress jumpovers near connected solder junctions. */
  solderDots?: PointLike[] | undefined;
}

/** Perpendicular departure stub segment exiting from a component port. */
export interface PortStubInfo {
  /** Exterior endpoint of the perpendicular departure stub. */
  stubPoint: PointLike;
  /** Two-point segment `[portPoint, stubPoint]`. */
  stubLine: [PointLike, PointLike];
  /** Cardinal boundary side from which the stub exits. */
  side: PortSide;
}

/** Result of assigning a routing interval to a non-overlapping parallel channel track. */
export interface ChannelTrackAssignment<T> {
  /** Original interval item. */
  item: T;
  /** Zero-based track index allocated by the Left-Edge algorithm. */
  track: number;
  /** Signed perpendicular offset from the channel centerline in diagram units. */
  offset: number;
  /** Total number of parallel tracks required in the channel. */
  totalTracks: number;
}

/** Condensed multi-wire bus trunk with individual source and target breakout stems. */
export interface BusBundle {
  /** Unique identifier of the bus bundle (`bus_<sourceNodeId>_<targetNodeId>`). */
  id: string;
  /** Source component node ID. */
  sourceNodeId: string;
  /** Target component node ID. */
  targetNodeId: string;
  /** IDs of all edges aggregated into this bus bundle. */
  edgeIds: string[];
  /** Shared trunk segment `[startPoint, endPoint]`. */
  trunk: [PointLike, PointLike];
  /** Individual orthogonal breakout stems connecting each edge's ports to the shared trunk. */
  stems: { edgeId: string; sourceStem: [PointLike, PointLike]; targetStem: [PointLike, PointLike] }[];
}
