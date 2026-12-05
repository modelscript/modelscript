// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ECAD Canvas — Interactive PCB Router.
 *
 * State machine for interactive trace routing:
 *   - Snap-to-pad targeting
 *   - 45°/90° segment locking (Manhattan + diagonal)
 *   - Highlight, Walkaround, and Push-and-Shove obstacle avoidance
 *   - Via insertion on layer transitions
 *   - Trace width from design rules
 */

import type { Point2D, RenderPad, RenderTrace, RenderVia } from "./renderer.js";

// ── Types ──

/** Routing constraint mode. */
export type RoutingMode = "manhattan" | "diagonal45" | "free";

/** Obstacle avoidance mode during interactive routing. */
export type ObstacleMode = "highlight" | "walkaround" | "shove";

/** Corner smoothing style for routed polylines. */
export type CornerStyle = "miter45" | "arc";

/** Router state. */
export type RouterState = "idle" | "routing" | "dragging";

/** Design rules for routing constraints. */
export interface RoutingRules {
  /** Default trace width (mm). */
  traceWidth: number;
  /** Minimum clearance between copper (mm). */
  clearance: number;
  /** Via drill diameter (mm). */
  viaDrill: number;
  /** Via annular ring (mm). */
  viaAnnularRing: number;
  /** Snap distance to pads (mm). */
  snapDistance: number;
  /** Obstacle avoidance mode (default: "walkaround"). */
  obstacleMode?: ObstacleMode | undefined;
  /** Allow push-and-shove mode to displace movable foreign vias and attached trace endpoints. */
  shoveVias?: boolean | undefined;
  /** Corner style ("miter45" default, or "arc" for smooth fillet arcs). */
  cornerStyle?: CornerStyle | undefined;
  /** Target fillet radius (mm) when `cornerStyle === "arc"`. */
  arcRadiusMm?: number | undefined;
}

/** Collision record detected during routing or highlight mode. */
export interface RouterCollision {
  kind: "pad" | "trace" | "via";
  netId: string;
  position: Point2D;
  message: string;
}

/** Recorded displacement of a foreign trace during push-and-shove routing. */
export interface ShovedTraceDelta {
  traceIndex: number;
  beforePoints: Point2D[];
  afterPoints: Point2D[];
  netId: string;
  layer: string;
}

/** Recorded displacement of a foreign via during push-and-shove routing. */
export interface ShovedViaDelta {
  viaIndex: number;
  beforeCenter: Point2D;
  afterCenter: Point2D;
  netId: string;
}

/** Result of a committed differential-pair routing session. */
export interface DiffPairRoutesResult {
  posPoints: Point2D[];
  negPoints: Point2D[];
  width: number;
  spacing: number;
  layer: string;
  netP: string;
  netN: string;
}

/** Event emitted by the router. */
export interface RouterEvent {
  type:
    | "trace-added"
    | "trace-removed"
    | "via-added"
    | "state-changed"
    | "traces-shoved"
    | "vias-shoved"
    | "collision-highlighted";
  data?: unknown;
}

/** Callback for router events. */
export type RouterEventHandler = (event: RouterEvent) => void;

// ── Default design rules ──

export const DEFAULT_ROUTING_RULES: RoutingRules = {
  traceWidth: 0.254, // 10mil
  clearance: 0.127, // 5mil
  viaDrill: 0.3,
  viaAnnularRing: 0.15,
  snapDistance: 0.5,
};

// ── Router ──

/**
 * Interactive PCB routing state machine.
 */
export class PCBRouter {
  private state: RouterState = "idle";
  private mode: RoutingMode = "diagonal45";
  private currentLayer = "TopCopper";
  private rules: RoutingRules;
  private pads: RenderPad[];
  private traces: RenderTrace[];
  private vias: RenderVia[];
  private lockedTraceIndices = new Set<number>();
  private currentWaypoints: Point2D[] = [];
  private currentNetId: string | null = null;
  private eventHandlers: RouterEventHandler[] = [];
  private lastCollisions: RouterCollision[] = [];
  private previewShoves: ShovedTraceDelta[] = [];
  private sessionShoves: ShovedTraceDelta[] = [];
  private lastCommittedShoves: ShovedTraceDelta[] = [];
  private previewViaShoves: ShovedViaDelta[] = [];
  private sessionViaShoves: ShovedViaDelta[] = [];
  private lastShovedVias: ShovedViaDelta[] = [];
  private diffPairSession: {
    centerWaypoints: Point2D[];
    previewCenter: Point2D[];
    netP: string;
    netN: string;
    spacing: number;
    layer: string;
  } | null = null;

  constructor(pads: RenderPad[], traces: RenderTrace[], rules?: RoutingRules, vias: RenderVia[] = []) {
    this.pads = pads;
    this.traces = traces;
    this.rules = rules ?? DEFAULT_ROUTING_RULES;
    this.vias = vias;
  }

  /** Register event handler. */
  onEvent(handler: RouterEventHandler): void {
    this.eventHandlers.push(handler);
  }

  /** Get current router state. */
  getState(): RouterState {
    return this.state;
  }

  /** Get current routing mode. */
  getMode(): RoutingMode {
    return this.mode;
  }

  /** Set routing mode (manhattan, diagonal45, free). */
  setMode(mode: RoutingMode): void {
    this.mode = mode;
  }

  /** Get active obstacle avoidance mode. */
  getObstacleMode(): ObstacleMode {
    return this.rules.obstacleMode ?? "walkaround";
  }

  /** Set active obstacle avoidance mode. */
  setObstacleMode(mode: ObstacleMode): void {
    this.rules = { ...this.rules, obstacleMode: mode };
  }

  /** Get active routing layer. */
  getLayer(): string {
    return this.currentLayer;
  }

  /** Set active routing layer. */
  setLayer(layer: string): void {
    this.currentLayer = layer;
  }

  /** Get active design rules. */
  getRules(): RoutingRules {
    return this.rules;
  }

  /** Set design rules. */
  setRules(rules: RoutingRules): void {
    this.rules = rules;
  }

  /** Replace pads list. */
  setPads(pads: RenderPad[]): void {
    this.pads = pads;
  }

  /** Replace traces list. */
  setTraces(traces: RenderTrace[]): void {
    this.traces = traces;
  }

  /** Replace vias list. */
  setVias(vias: RenderVia[]): void {
    this.vias = vias;
  }

  /** Mark trace indices as locked/immovable during shove routing. */
  setLockedTraces(locked: ReadonlySet<number>): void {
    this.lockedTraceIndices = new Set(locked);
  }

  /** Get collisions detected on the last preview or waypoint step. */
  getCollisions(): RouterCollision[] {
    return this.lastCollisions.map((c) => ({ ...c, position: { ...c.position } }));
  }

  /** Get tentative trace displacements computed during the last `updateRoute` preview. */
  getPreviewShoves(): ShovedTraceDelta[] {
    return this.previewShoves.map(cloneShoveDelta);
  }

  /** Get foreign trace displacements committed by the most recent `commitRoute`. */
  getLastShovedTraces(): ShovedTraceDelta[] {
    return this.lastCommittedShoves.map(cloneShoveDelta);
  }

  /** Get tentative via displacements computed during the last `updateRoute` preview. */
  getPreviewViaShoves(): ShovedViaDelta[] {
    return this.previewViaShoves.map(cloneViaShoveDelta);
  }

  /** Get foreign via displacements committed by the most recent `commitRoute`. */
  getLastShovedVias(): ShovedViaDelta[] {
    return this.lastShovedVias.map(cloneViaShoveDelta);
  }

  /**
   * Begin routing a new trace from the given position.
   */
  startRoute(layer: string, position: Point2D, netId?: string): boolean {
    if (this.state === "routing") {
      this.cancelRoute();
    }
    this.currentLayer = layer;
    const snapped = this.snapToPad(position);
    const startPos = snapped ?? position;

    if (netId !== undefined) {
      this.currentNetId = netId;
    } else if (snapped) {
      const pad = this.findNearestPad(position);
      this.currentNetId = pad ? pad.netId : null;
    } else {
      this.currentNetId = null;
    }

    this.currentWaypoints = [{ ...startPos }];
    this.lastCollisions = [];
    this.previewShoves = [];
    this.sessionShoves = [];
    this.previewViaShoves = [];
    this.sessionViaShoves = [];
    this.diffPairSession = null;
    this.state = "routing";
    this.emit({ type: "state-changed", data: { state: "routing" } });
    return true;
  }

  /**
   * Begin interactive differential-pair routing from the given centerline start position.
   */
  startDiffPairRoute(point: Point2D, netP: string, netN: string, spacingMm?: number, layer?: string): void {
    if (this.state === "routing") {
      this.cancelRoute();
    }
    const targetLayer = layer ?? this.currentLayer;
    this.currentLayer = targetLayer;
    this.diffPairSession = {
      centerWaypoints: [{ x: point.x, y: point.y }],
      previewCenter: [{ x: point.x, y: point.y }],
      netP,
      netN,
      spacing: spacingMm ?? this.rules.clearance,
      layer: targetLayer,
    };
    this.lastCollisions = [];
    this.previewShoves = [];
    this.sessionShoves = [];
    this.previewViaShoves = [];
    this.sessionViaShoves = [];
    this.state = "routing";
    this.emit({ type: "state-changed", data: { state: "routing" } });
  }

  /**
   * Update the active differential-pair route with a new cursor position.
   * Returns parallel P/N centerline polylines offset by ±(width + spacing)/2.
   */
  updateDiffPairCursor(point: Point2D): { posPoints: Point2D[]; negPoints: Point2D[] } {
    if (this.state !== "routing" || !this.diffPairSession || this.diffPairSession.centerWaypoints.length === 0) {
      return { posPoints: [], negPoints: [] };
    }

    const last = this.diffPairSession.centerWaypoints[this.diffPairSession.centerWaypoints.length - 1]!;
    const { primary } = this.buildCandidateLegs(last, point);
    const rawCenter = [...this.diffPairSession.centerWaypoints, ...primary];
    const simplified = [rawCenter[0]!, ...simplifyWaypoints(rawCenter[0]!, rawCenter.slice(1))];
    this.diffPairSession.previewCenter = simplified;

    const halfOffset = (this.rules.traceWidth + this.diffPairSession.spacing) / 2;
    return offsetDiffPairPolyline(simplified, halfOffset);
  }

  /**
   * Commit the active differential-pair route into two parallel traces (`netP` and `netN`).
   */
  commitDiffPairRoute(): DiffPairRoutesResult | null {
    if (this.state !== "routing" || !this.diffPairSession) {
      this.cancelRoute();
      return null;
    }

    const session = this.diffPairSession;
    const center = session.previewCenter.length >= 2 ? session.previewCenter : session.centerWaypoints;
    if (center.length < 2) {
      this.cancelRoute();
      return null;
    }

    const width = this.rules.traceWidth;
    const halfOffset = (width + session.spacing) / 2;
    const { posPoints, negPoints } = offsetDiffPairPolyline(center, halfOffset);
    if (posPoints.length < 2 || negPoints.length < 2) {
      this.cancelRoute();
      return null;
    }

    const posTrace: RenderTrace = {
      points: posPoints.map((p) => ({ ...p })),
      width,
      layer: session.layer,
      netId: session.netP,
      selected: false,
    };
    const negTrace: RenderTrace = {
      points: negPoints.map((p) => ({ ...p })),
      width,
      layer: session.layer,
      netId: session.netN,
      selected: false,
    };

    this.traces.push(posTrace, negTrace);
    this.diffPairSession = null;
    this.state = "idle";
    this.previewShoves = [];
    this.sessionShoves = [];
    this.previewViaShoves = [];
    this.sessionViaShoves = [];

    this.emit({ type: "trace-added", data: posTrace });
    this.emit({ type: "trace-added", data: negTrace });
    this.emit({ type: "state-changed", data: { state: "idle" } });

    return {
      posPoints,
      negPoints,
      width,
      spacing: session.spacing,
      layer: session.layer,
      netP: session.netP,
      netN: session.netN,
    };
  }

  /**
   * Update the current route with a new cursor position.
   * Returns the constrained trace segments for preview rendering.
   */
  updateRoute(cursor: Point2D): Point2D[] {
    if (this.state !== "routing" || this.currentWaypoints.length === 0) return [];

    const lastPoint = this.currentWaypoints[this.currentWaypoints.length - 1]!;
    const snapped = this.snapToPad(cursor) ?? cursor;
    const resolution = this.resolveSegment(lastPoint, snapped);

    this.lastCollisions = resolution.collisions;
    this.previewShoves = resolution.shoves;
    this.previewViaShoves = resolution.viaShoves;

    if (resolution.collisions.length > 0) {
      this.emit({ type: "collision-highlighted", data: resolution.collisions });
    }

    const raw = [...this.currentWaypoints, ...resolution.waypoints];
    return this.maybeSmoothArcs(raw, this.currentWaypoints[0]!, snapped);
  }

  /**
   * Add a waypoint at the current cursor position.
   */
  addWaypoint(cursor: Point2D): void {
    if (this.state !== "routing") return;

    if (this.diffPairSession && this.diffPairSession.centerWaypoints.length > 0) {
      const last = this.diffPairSession.centerWaypoints[this.diffPairSession.centerWaypoints.length - 1]!;
      const { primary } = this.buildCandidateLegs(last, cursor);
      for (const pt of primary) {
        const prev = this.diffPairSession.centerWaypoints[this.diffPairSession.centerWaypoints.length - 1]!;
        if (Math.hypot(pt.x - prev.x, pt.y - prev.y) > 1e-6) {
          this.diffPairSession.centerWaypoints.push({ ...pt });
        }
      }
      this.diffPairSession.previewCenter = [
        this.diffPairSession.centerWaypoints[0]!,
        ...simplifyWaypoints(this.diffPairSession.centerWaypoints[0]!, this.diffPairSession.centerWaypoints.slice(1)),
      ];
      return;
    }

    if (this.currentWaypoints.length === 0) return;

    const lastPoint = this.currentWaypoints[this.currentWaypoints.length - 1]!;
    const snapped = this.snapToPad(cursor) ?? cursor;
    const resolution = this.resolveSegment(lastPoint, snapped);

    this.lastCollisions = resolution.collisions;
    this.previewShoves = [];
    this.previewViaShoves = [];

    if (resolution.viaShoves.length > 0) {
      this.applyViaShoves(resolution.viaShoves);
    }
    if (resolution.shoves.length > 0) {
      this.applyShoves(resolution.shoves);
    }
    if (resolution.collisions.length > 0) {
      this.emit({ type: "collision-highlighted", data: resolution.collisions });
    }

    for (const pt of resolution.waypoints) {
      const prev = this.currentWaypoints[this.currentWaypoints.length - 1]!;
      if (Math.hypot(pt.x - prev.x, pt.y - prev.y) > 1e-6) {
        this.currentWaypoints.push({ ...pt });
      }
    }
  }

  /**
   * Commit the current route as a completed trace.
   */
  commitRoute(): RenderTrace | null {
    if (this.state !== "routing" || this.currentWaypoints.length < 2) {
      this.cancelRoute();
      return null;
    }

    const startPt = this.currentWaypoints[0]!;
    const endPt = this.currentWaypoints[this.currentWaypoints.length - 1]!;
    const smoothed = this.maybeSmoothArcs(this.currentWaypoints, startPt, endPt);

    const trace: RenderTrace = {
      points: smoothed.map((p) => ({ ...p })),
      width: this.rules.traceWidth,
      layer: this.currentLayer,
      netId: this.currentNetId ?? "",
      selected: false,
    };

    this.traces.push(trace);
    this.lastCommittedShoves = this.sessionShoves.map(cloneShoveDelta);
    this.lastShovedVias = this.sessionViaShoves.map(cloneViaShoveDelta);
    if (this.lastCommittedShoves.length > 0) {
      this.emit({ type: "traces-shoved", data: this.lastCommittedShoves });
    }
    if (this.lastShovedVias.length > 0) {
      this.emit({ type: "vias-shoved", data: this.lastShovedVias });
    }

    this.state = "idle";
    this.currentWaypoints = [];
    this.currentNetId = null;
    this.previewShoves = [];
    this.sessionShoves = [];
    this.previewViaShoves = [];
    this.sessionViaShoves = [];

    this.emit({ type: "trace-added", data: trace });
    this.emit({ type: "state-changed", data: { state: "idle" } });

    return trace;
  }

  /**
   * Cancel the current routing operation and roll back any session shoves (traces and vias).
   */
  cancelRoute(): void {
    if (this.sessionShoves.length > 0) {
      for (let i = this.sessionShoves.length - 1; i >= 0; i--) {
        const delta = this.sessionShoves[i]!;
        const target = this.traces[delta.traceIndex];
        if (target) {
          target.points = delta.beforePoints.map((p) => ({ ...p }));
        }
      }
    }
    if (this.sessionViaShoves.length > 0) {
      for (let i = this.sessionViaShoves.length - 1; i >= 0; i--) {
        const delta = this.sessionViaShoves[i]!;
        const target = this.vias[delta.viaIndex];
        if (target) {
          target.center = { ...delta.beforeCenter };
        }
      }
    }
    this.state = "idle";
    this.currentWaypoints = [];
    this.currentNetId = null;
    this.diffPairSession = null;
    this.lastCollisions = [];
    this.previewShoves = [];
    this.sessionShoves = [];
    this.previewViaShoves = [];
    this.sessionViaShoves = [];
    this.emit({ type: "state-changed", data: { state: "idle" } });
  }

  /**
   * Insert a via at the current position and switch layers.
   */
  insertVia(position: Point2D): void {
    if (this.state !== "routing") return;

    this.addWaypoint(position);
    this.currentLayer = this.currentLayer === "TopCopper" ? "BottomCopper" : "TopCopper";
    this.emit({
      type: "via-added",
      data: {
        center: position,
        drill: this.rules.viaDrill,
        annularRing: this.rules.viaAnnularRing,
        net: this.currentNetId,
      },
    });
  }

  /**
   * Remove a trace from the routed set.
   */
  removeTrace(index: number): void {
    if (index >= 0 && index < this.traces.length) {
      this.traces.splice(index, 1);
      this.emit({ type: "trace-removed", data: { index } });
    }
  }

  /**
   * Get all completed traces.
   */
  getTraces(): RenderTrace[] {
    return this.traces;
  }

  // ── Private helpers ──

  private snapToPad(position: Point2D): Point2D | null {
    const pad = this.findNearestPad(position);
    if (!pad) return null;
    const dx = position.x - pad.center.x;
    const dy = position.y - pad.center.y;
    if (Math.sqrt(dx * dx + dy * dy) <= this.rules.snapDistance) {
      return { x: pad.center.x, y: pad.center.y };
    }
    return null;
  }

  private findNearestPad(position: Point2D): RenderPad | null {
    let nearest: RenderPad | null = null;
    let minDist = Infinity;

    for (const pad of this.pads) {
      if (pad.layer !== this.currentLayer) continue;
      if (this.currentNetId && pad.netId && pad.netId !== this.currentNetId) continue;
      const dx = position.x - pad.center.x;
      const dy = position.y - pad.center.y;
      const dist = dx * dx + dy * dy;
      if (dist < minDist) {
        minDist = dist;
        nearest = pad;
      }
    }

    return nearest;
  }

  private resolveSegment(
    from: Point2D,
    to: Point2D,
  ): {
    waypoints: Point2D[];
    shoves: ShovedTraceDelta[];
    viaShoves: ShovedViaDelta[];
    collisions: RouterCollision[];
  } {
    const { primary, alternate } = this.buildCandidateLegs(from, to);
    const obstacleMode = this.getObstacleMode();

    if (obstacleMode === "highlight") {
      const collisions = this.collectPathCollisions(from, primary, this.traces);
      return { waypoints: primary, shoves: [], viaShoves: [], collisions };
    }

    if (!this.pathCollides(from, primary, this.traces, from, to)) {
      return { waypoints: primary, shoves: [], viaShoves: [], collisions: [] };
    }
    if (alternate && !this.pathCollides(from, alternate, this.traces, from, to)) {
      return { waypoints: alternate, shoves: [], viaShoves: [], collisions: [] };
    }

    if (obstacleMode === "shove") {
      const candidates = alternate ? [primary, alternate] : [primary];
      for (const candidate of candidates) {
        const shoveAttempt = this.attemptShove(from, candidate, from, to);
        if (shoveAttempt) {
          return {
            waypoints: candidate,
            shoves: shoveAttempt.traceShoves,
            viaShoves: shoveAttempt.viaShoves,
            collisions: [],
          };
        }
      }
    }

    const detour = this.computeWalkaroundRoute(from, to);
    if (detour) {
      return { waypoints: detour, shoves: [], viaShoves: [], collisions: [] };
    }

    const collisions = this.collectPathCollisions(from, primary, this.traces);
    return { waypoints: primary, shoves: [], viaShoves: [], collisions };
  }

  private buildCandidateLegs(from: Point2D, to: Point2D): { primary: Point2D[]; alternate: Point2D[] | null } {
    switch (this.mode) {
      case "manhattan": {
        const primary = cleanWaypoints(from, this.manhattanRoute(from, to));
        const dx = Math.abs(to.x - from.x);
        const dy = Math.abs(to.y - from.y);
        const rawAlt = dx >= dy ? [{ x: from.x, y: to.y }, to] : [{ x: to.x, y: from.y }, to];
        const alternate = cleanWaypoints(from, rawAlt);
        return { primary, alternate };
      }
      case "diagonal45": {
        const primary = cleanWaypoints(from, this.diagonal45Route(from, to));
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        const diag = Math.min(Math.abs(dx), Math.abs(dy));
        const rawAlt = [{ x: to.x - Math.sign(dx) * diag, y: to.y - Math.sign(dy) * diag }, to];
        const alternate = cleanWaypoints(from, rawAlt);
        return { primary, alternate };
      }
      case "free":
        return { primary: [{ ...to }], alternate: null };
    }
  }

  private pathCollides(
    from: Point2D,
    waypoints: Point2D[],
    traces: readonly RenderTrace[],
    routeStart: Point2D = from,
    routeEnd: Point2D = waypoints[waypoints.length - 1] ?? from,
  ): boolean {
    let prev = from;
    for (const pt of waypoints) {
      if (this.segmentBlockedByPad(prev, pt, routeStart, routeEnd)) return true;
      if (this.segmentBlockedByVia(prev, pt)) return true;
      if (this.segmentBlockedByTrace(prev, pt, traces)) return true;
      prev = pt;
    }
    return false;
  }

  private collectPathCollisions(
    from: Point2D,
    waypoints: Point2D[],
    traces: readonly RenderTrace[],
  ): RouterCollision[] {
    const collisions: RouterCollision[] = [];
    const routeEnd = waypoints[waypoints.length - 1] ?? from;
    const halfWidth = this.rules.traceWidth / 2;
    let prev = from;
    for (const pt of waypoints) {
      for (const pad of this.pads) {
        if (!this.isForeignPadObstacle(pad, prev, pt, from, routeEnd)) continue;
        const minAllowed = Math.max(pad.width, pad.height) / 2 + halfWidth + this.rules.clearance;
        if (pointToSegDist(pad.center, prev, pt) < minAllowed) {
          collisions.push({
            kind: "pad",
            netId: pad.netId,
            position: { ...pad.center },
            message: `Trace collides with pad ${pad.component}.${pad.pinName} (net ${pad.netId})`,
          });
        }
      }
      for (const via of this.vias) {
        if (this.currentNetId && via.netId === this.currentNetId) continue;
        const minAllowed = via.outerRadius + halfWidth + this.rules.clearance;
        if (pointToSegDist(via.center, prev, pt) < minAllowed) {
          collisions.push({
            kind: "via",
            netId: via.netId,
            position: { ...via.center },
            message: `Trace collides with via (net ${via.netId})`,
          });
        }
      }
      for (const trace of traces) {
        if (trace.layer !== this.currentLayer) continue;
        if (this.currentNetId && trace.netId === this.currentNetId) continue;
        const minAllowed = trace.width / 2 + halfWidth + this.rules.clearance;
        for (let i = 0; i < trace.points.length - 1; i++) {
          const p1 = trace.points[i]!;
          const p2 = trace.points[i + 1]!;
          if (segToSegDist(prev, pt, p1, p2) < minAllowed) {
            collisions.push({
              kind: "trace",
              netId: trace.netId,
              position: { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 },
              message: `Trace collides with track on net ${trace.netId}`,
            });
            break;
          }
        }
      }
      prev = pt;
    }
    return collisions;
  }

  private isForeignPadObstacle(
    pad: RenderPad,
    a: Point2D,
    b: Point2D,
    routeStart: Point2D,
    routeEnd: Point2D,
  ): boolean {
    if (pad.layer !== this.currentLayer) return false;
    if (this.currentNetId && pad.netId === this.currentNetId) return false;
    // Allow starting/ending on the exact pad center (e.g., when netId wasn't provided)
    if (
      Math.hypot(a.x - routeStart.x, a.y - routeStart.y) < 1e-6 &&
      Math.hypot(a.x - pad.center.x, a.y - pad.center.y) < 1e-3
    ) {
      return false;
    }
    if (
      Math.hypot(b.x - routeEnd.x, b.y - routeEnd.y) < 1e-6 &&
      Math.hypot(b.x - pad.center.x, b.y - pad.center.y) < 1e-3
    ) {
      return false;
    }
    return true;
  }

  private segmentBlockedByPad(a: Point2D, b: Point2D, routeStart: Point2D, routeEnd: Point2D): RenderPad | null {
    const halfWidth = this.rules.traceWidth / 2;
    for (const pad of this.pads) {
      if (!this.isForeignPadObstacle(pad, a, b, routeStart, routeEnd)) continue;
      const padRadius = Math.max(pad.width, pad.height) / 2;
      const minAllowed = padRadius + halfWidth + this.rules.clearance;
      if (pointToSegDist(pad.center, a, b) < minAllowed) {
        return pad;
      }
    }
    return null;
  }

  private segmentBlockedByVia(a: Point2D, b: Point2D): RenderVia | null {
    const halfWidth = this.rules.traceWidth / 2;
    for (const via of this.vias) {
      if (this.currentNetId && via.netId === this.currentNetId) continue;
      const minAllowed = via.outerRadius + halfWidth + this.rules.clearance;
      if (pointToSegDist(via.center, a, b) < minAllowed) {
        return via;
      }
    }
    return null;
  }

  private segmentBlockedByTrace(a: Point2D, b: Point2D, traces: readonly RenderTrace[] = this.traces): boolean {
    const halfWidth = this.rules.traceWidth / 2;
    for (const trace of traces) {
      if (trace.layer !== this.currentLayer) continue;
      if (this.currentNetId && trace.netId === this.currentNetId) continue;
      const minAllowed = trace.width / 2 + halfWidth + this.rules.clearance;
      for (let i = 0; i < trace.points.length - 1; i++) {
        const p1 = trace.points[i]!;
        const p2 = trace.points[i + 1]!;
        if (segToSegDist(a, b, p1, p2) < minAllowed) {
          return true;
        }
      }
    }
    return false;
  }

  private isTraceLocked(trace: RenderTrace, index: number): boolean {
    if (this.lockedTraceIndices.has(index)) return true;
    return (trace as RenderTrace & { locked?: boolean | undefined }).locked === true;
  }

  private isVertexPinnedToPad(pt: Point2D, netId: string, layer: string): boolean {
    for (const pad of this.pads) {
      if (pad.layer !== layer) continue;
      if (netId && pad.netId && pad.netId !== netId) continue;
      const r = Math.max(pad.width, pad.height) / 2 + 0.05;
      if (Math.hypot(pt.x - pad.center.x, pt.y - pad.center.y) <= r) {
        return true;
      }
    }
    return false;
  }

  private isViaLocked(via: RenderVia): boolean {
    return (via as RenderVia & { locked?: boolean | undefined }).locked === true;
  }

  private traceCollidesWithImmovableOrOthers(
    traceIdx: number,
    points: readonly Point2D[],
    traceWidth: number,
    traceNetId: string,
    traceLayer: string,
    allTraces: readonly RenderTrace[],
    activeRouteFrom: Point2D,
    activeRouteWaypoints: readonly Point2D[],
    allVias: readonly RenderVia[] = this.vias,
    ignoreViaIndices?: ReadonlySet<number>,
  ): boolean {
    const halfW = traceWidth / 2;
    // Check pads
    for (const pad of this.pads) {
      if (pad.layer !== traceLayer) continue;
      if (traceNetId && pad.netId === traceNetId) continue;
      const minAllowed = Math.max(pad.width, pad.height) / 2 + halfW + this.rules.clearance;
      for (let i = 0; i < points.length - 1; i++) {
        if (pointToSegDist(pad.center, points[i]!, points[i + 1]!) < minAllowed) {
          return true;
        }
      }
    }
    // Check vias
    for (let vIdx = 0; vIdx < allVias.length; vIdx++) {
      if (ignoreViaIndices?.has(vIdx)) continue;
      const via = allVias[vIdx]!;
      if (traceNetId && via.netId === traceNetId) continue;
      const minAllowed = via.outerRadius + halfW + this.rules.clearance;
      for (let i = 0; i < points.length - 1; i++) {
        if (pointToSegDist(via.center, points[i]!, points[i + 1]!) < minAllowed) {
          return true;
        }
      }
    }
    // Check other foreign traces
    for (let otherIdx = 0; otherIdx < allTraces.length; otherIdx++) {
      if (otherIdx === traceIdx) continue;
      const other = allTraces[otherIdx]!;
      if (other.layer !== traceLayer) continue;
      if (traceNetId && other.netId === traceNetId) continue;
      const minAllowed = other.width / 2 + halfW + this.rules.clearance;
      for (let i = 0; i < points.length - 1; i++) {
        for (let j = 0; j < other.points.length - 1; j++) {
          if (segToSegDist(points[i]!, points[i + 1]!, other.points[j]!, other.points[j + 1]!) < minAllowed) {
            return true;
          }
        }
      }
    }
    // Check active route
    const activeMinAllowed = this.rules.traceWidth / 2 + halfW + this.rules.clearance;
    let prev = activeRouteFrom;
    for (const pt of activeRouteWaypoints) {
      for (let i = 0; i < points.length - 1; i++) {
        if (segToSegDist(prev, pt, points[i]!, points[i + 1]!) < activeMinAllowed) {
          return true;
        }
      }
      prev = pt;
    }
    return false;
  }

  private viaCollidesWithImmovableOrOthers(
    viaIdx: number,
    center: Point2D,
    outerRadius: number,
    viaNetId: string,
    allVias: readonly RenderVia[],
    allTraces: readonly RenderTrace[],
    activeRouteFrom: Point2D,
    activeRouteWaypoints: readonly Point2D[],
    ignoreTraceIndices: ReadonlySet<number>,
  ): boolean {
    // Check pads across all layers (through-hole vias span all layers)
    for (const pad of this.pads) {
      if (viaNetId && pad.netId === viaNetId) continue;
      if (pointToPadDist(center, pad) < outerRadius + this.rules.clearance) {
        return true;
      }
    }
    // Check other vias
    for (let j = 0; j < allVias.length; j++) {
      if (j === viaIdx) continue;
      const other = allVias[j]!;
      if (viaNetId && other.netId === viaNetId) continue;
      if (
        Math.hypot(center.x - other.center.x, center.y - other.center.y) <
        outerRadius + other.outerRadius + this.rules.clearance
      ) {
        return true;
      }
    }
    // Check foreign traces
    for (let tIdx = 0; tIdx < allTraces.length; tIdx++) {
      if (ignoreTraceIndices.has(tIdx)) continue;
      const trace = allTraces[tIdx]!;
      if (viaNetId && trace.netId === viaNetId) continue;
      const minAllowed = outerRadius + trace.width / 2 + this.rules.clearance;
      for (let i = 0; i < trace.points.length - 1; i++) {
        if (pointToSegDist(center, trace.points[i]!, trace.points[i + 1]!) < minAllowed) {
          return true;
        }
      }
    }
    // Check active route
    const activeMinAllowed = outerRadius + this.rules.traceWidth / 2 + this.rules.clearance;
    let prev = activeRouteFrom;
    for (const pt of activeRouteWaypoints) {
      if (pointToSegDist(center, prev, pt) < activeMinAllowed) {
        return true;
      }
      prev = pt;
    }
    return false;
  }

  /**
   * Attempt to push movable foreign track vertices (and foreign vias when `shoveVias: true`)
   * laterally perpendicular to the pushing segment.
   * Returns null if an immovable pad/via/locked trace or pinned vertex prevents clean shoving.
   */
  private attemptShove(
    from: Point2D,
    waypoints: Point2D[],
    routeStart: Point2D,
    routeEnd: Point2D,
  ): { traceShoves: ShovedTraceDelta[]; viaShoves: ShovedViaDelta[] } | null {
    // 1. If the new route itself hits any pad, shoving cannot clear it.
    let prev = from;
    for (const pt of waypoints) {
      if (this.segmentBlockedByPad(prev, pt, routeStart, routeEnd)) return null;
      prev = pt;
    }

    const halfWidth = this.rules.traceWidth / 2;
    const workingTraces: RenderTrace[] = this.traces.map((t) => ({
      ...t,
      points: t.points.map((p) => ({ ...p })),
    }));
    const workingVias: RenderVia[] = this.vias.map((v) => ({
      ...v,
      center: { ...v.center },
    }));
    const deltas = new Map<number, ShovedTraceDelta>();
    const viaDeltas = new Map<number, ShovedViaDelta>();
    const eps = 0.02;

    // 2. Collect colliding foreign vias
    const collidingViaPushSeg = new Map<number, { a: Point2D; b: Point2D }>();
    prev = from;
    for (const pt of waypoints) {
      for (let vIdx = 0; vIdx < workingVias.length; vIdx++) {
        const via = workingVias[vIdx]!;
        if (this.currentNetId && via.netId === this.currentNetId) continue;
        const minAllowed = via.outerRadius + halfWidth + this.rules.clearance;
        if (pointToSegDist(via.center, prev, pt) < minAllowed) {
          if (!this.rules.shoveVias || this.isViaLocked(via)) return null;
          if (!collidingViaPushSeg.has(vIdx)) {
            collidingViaPushSeg.set(vIdx, { a: prev, b: pt });
          }
        }
      }
      prev = pt;
    }

    // Track trace vertices pinned to a moved via so later trace shoving does not detach them
    const movedViaVerticesByTrace = new Map<number, Set<number>>();
    const attachedViaByTrace = new Map<number, Set<number>>();

    // 3. Shove colliding foreign vias + move coincident foreign trace endpoints
    for (const [vIdx, pushSeg] of collidingViaPushSeg) {
      const origVia = this.vias[vIdx]!;
      const via = workingVias[vIdx]!;
      const minAllowed = via.outerRadius + halfWidth + this.rules.clearance;

      const pdx = pushSeg.b.x - pushSeg.a.x;
      const pdy = pushSeg.b.y - pushSeg.a.y;
      const plen = Math.hypot(pdx, pdy);
      if (plen < 1e-6) return null;

      const n1: Point2D = { x: -pdy / plen, y: pdx / plen };
      const n2: Point2D = { x: pdy / plen, y: -pdx / plen };
      const signedDist = (origVia.center.x - pushSeg.a.x) * n1.x + (origVia.center.y - pushSeg.a.y) * n1.y;
      const candidateNormals: Point2D[] = Math.abs(signedDist) < 1e-6 ? [n1, n2] : signedDist > 0 ? [n1, n2] : [n2, n1];

      // Find all foreign traces with vertices coincident with `origVia.center`
      const attachedVertices = new Map<number, number[]>();
      const attachedTraceSet = new Set<number>();
      for (let tIdx = 0; tIdx < workingTraces.length; tIdx++) {
        const trace = workingTraces[tIdx]!;
        if (this.currentNetId && trace.netId === this.currentNetId) continue;
        const matched: number[] = [];
        for (let vi = 0; vi < trace.points.length; vi++) {
          const pt = trace.points[vi]!;
          if (Math.hypot(pt.x - origVia.center.x, pt.y - origVia.center.y) < 1e-4) {
            matched.push(vi);
          }
        }
        if (matched.length > 0) {
          if (this.isTraceLocked(trace, tIdx)) return null;
          for (const vi of matched) {
            if (this.isVertexPinnedToPad(trace.points[vi]!, trace.netId, trace.layer)) {
              return null;
            }
          }
          attachedVertices.set(tIdx, matched);
          attachedTraceSet.add(tIdx);
        }
      }

      let pushedVia = false;
      for (const normal of candidateNormals) {
        const sDist = (origVia.center.x - pushSeg.a.x) * normal.x + (origVia.center.y - pushSeg.a.y) * normal.y;
        let requiredShift = minAllowed + eps - sDist;
        if (requiredShift <= 0) requiredShift = minAllowed + eps;

        const newCenter: Point2D = {
          x: origVia.center.x + normal.x * requiredShift,
          y: origVia.center.y + normal.y * requiredShift,
        };

        if (
          this.viaCollidesWithImmovableOrOthers(
            vIdx,
            newCenter,
            via.outerRadius,
            via.netId,
            workingVias,
            workingTraces,
            from,
            waypoints,
            attachedTraceSet,
          )
        ) {
          continue;
        }

        // Tentatively update attached trace endpoints and validate against immovable copper
        const prevTraceSnapshots = new Map<number, Point2D[]>();
        let attachedValid = true;
        for (const [tIdx, vertIndices] of attachedVertices) {
          const trace = workingTraces[tIdx]!;
          prevTraceSnapshots.set(
            tIdx,
            trace.points.map((p) => ({ ...p })),
          );
          const updatedPoints = trace.points.map((p, vi) =>
            vertIndices.includes(vi) ? { x: newCenter.x, y: newCenter.y } : { ...p },
          );
          const ignoreVias = new Set<number>([vIdx]);
          if (
            this.traceCollidesWithImmovableOrOthers(
              tIdx,
              updatedPoints,
              trace.width,
              trace.netId,
              trace.layer,
              workingTraces,
              from,
              waypoints,
              workingVias,
              ignoreVias,
            )
          ) {
            // If the non-via end of this attached trace still collides with the active route,
            // allow trace-shoving in step 4 to resolve it unless it hit a pad or other foreign copper.
            const activeOnlyBlocked = this.segmentListBlockedOnlyByActiveRoute(
              tIdx,
              updatedPoints,
              trace.width,
              trace.netId,
              trace.layer,
              workingTraces,
              workingVias,
              ignoreVias,
            );
            if (!activeOnlyBlocked) {
              attachedValid = false;
              break;
            }
          }
          trace.points = updatedPoints;
        }

        if (!attachedValid) {
          for (const [tIdx, snap] of prevTraceSnapshots) {
            workingTraces[tIdx]!.points = snap;
          }
          continue;
        }

        // Commit via displacement into working state
        via.center = newCenter;
        viaDeltas.set(vIdx, {
          viaIndex: vIdx,
          beforeCenter: { ...origVia.center },
          afterCenter: { ...newCenter },
          netId: via.netId,
        });

        for (const [tIdx, vertIndices] of attachedVertices) {
          const origTrace = this.traces[tIdx]!;
          const trace = workingTraces[tIdx]!;
          deltas.set(tIdx, {
            traceIndex: tIdx,
            beforePoints: origTrace.points.map((p) => ({ ...p })),
            afterPoints: trace.points.map((p) => ({ ...p })),
            netId: trace.netId,
            layer: trace.layer,
          });
          let pinnedSet = movedViaVerticesByTrace.get(tIdx);
          if (!pinnedSet) {
            pinnedSet = new Set<number>();
            movedViaVerticesByTrace.set(tIdx, pinnedSet);
          }
          for (const vi of vertIndices) pinnedSet.add(vi);

          let viaSet = attachedViaByTrace.get(tIdx);
          if (!viaSet) {
            viaSet = new Set<number>();
            attachedViaByTrace.set(tIdx, viaSet);
          }
          viaSet.add(vIdx);
        }

        pushedVia = true;
        break;
      }

      if (!pushedVia) {
        return null;
      }
    }

    // 4. Collect colliding foreign trace indices (against updated workingTraces)
    const collidingTraceIndices = new Set<number>();
    prev = from;
    for (const pt of waypoints) {
      for (let idx = 0; idx < workingTraces.length; idx++) {
        const trace = workingTraces[idx]!;
        if (trace.layer !== this.currentLayer) continue;
        if (this.currentNetId && trace.netId === this.currentNetId) continue;
        const minAllowed = trace.width / 2 + halfWidth + this.rules.clearance;
        for (let s = 0; s < trace.points.length - 1; s++) {
          if (segToSegDist(prev, pt, trace.points[s]!, trace.points[s + 1]!) < minAllowed) {
            if (this.isTraceLocked(trace, idx)) return null;
            collidingTraceIndices.add(idx);
            break;
          }
        }
      }
      prev = pt;
    }

    if (collidingTraceIndices.size === 0 && viaDeltas.size === 0) {
      return { traceShoves: [], viaShoves: [] };
    }

    for (const idx of collidingTraceIndices) {
      const origTrace = this.traces[idx]!;
      const trace = workingTraces[idx]!;
      const basePoints = trace.points.map((p) => ({ ...p }));
      const pinnedToMovedVia = movedViaVerticesByTrace.get(idx);
      const minAllowed = trace.width / 2 + halfWidth + this.rules.clearance;

      // Identify which vertices of `trace` belong to colliding segments
      const verticesToMove = new Set<number>();
      let pushSegA: Point2D = from;
      let pushSegB: Point2D = waypoints[0] ?? from;

      let rPrev = from;
      for (const rPt of waypoints) {
        for (let s = 0; s < trace.points.length - 1; s++) {
          if (segToSegDist(rPrev, rPt, trace.points[s]!, trace.points[s + 1]!) < minAllowed) {
            if (!pinnedToMovedVia?.has(s)) verticesToMove.add(s);
            if (!pinnedToMovedVia?.has(s + 1)) verticesToMove.add(s + 1);
            pushSegA = rPrev;
            pushSegB = rPt;
          }
        }
        rPrev = rPt;
      }

      if (verticesToMove.size === 0) {
        return null;
      }

      // If any vertex that needs to move is anchored on a pad, we cannot shove it off its pad
      for (const vi of verticesToMove) {
        if (this.isVertexPinnedToPad(trace.points[vi]!, trace.netId, trace.layer)) {
          return null;
        }
      }

      const pdx = pushSegB.x - pushSegA.x;
      const pdy = pushSegB.y - pushSegA.y;
      const plen = Math.hypot(pdx, pdy);
      if (plen < 1e-6) return null;

      const n1: Point2D = { x: -pdy / plen, y: pdx / plen };
      const n2: Point2D = { x: pdy / plen, y: -pdx / plen };

      // Determine lateral side of the colliding vertices relative to the pushing segment
      let signedAvg = 0;
      for (const vi of verticesToMove) {
        const v = trace.points[vi]!;
        signedAvg += (v.x - pushSegA.x) * n1.x + (v.y - pushSegA.y) * n1.y;
      }
      signedAvg /= Math.max(1, verticesToMove.size);

      const candidateNormals: Point2D[] = Math.abs(signedAvg) < 1e-6 ? [n1, n2] : [signedAvg > 0 ? n1 : n2];

      let pushed = false;
      for (const normal of candidateNormals) {
        // Compute minimum shift along `normal` so all moved vertices sit >= minAllowed + eps from pushing line
        let requiredShift = 0;
        for (const vi of verticesToMove) {
          const v = basePoints[vi]!;
          const sDist = (v.x - pushSegA.x) * normal.x + (v.y - pushSegA.y) * normal.y;
          const needed = minAllowed + eps - sDist;
          if (needed > requiredShift) requiredShift = needed;
        }
        if (requiredShift <= 0) requiredShift = minAllowed + eps;

        const shiftedPoints = basePoints.map((p, vi) =>
          verticesToMove.has(vi) ? { x: p.x + normal.x * requiredShift, y: p.y + normal.y * requiredShift } : { ...p },
        );

        if (
          !this.traceCollidesWithImmovableOrOthers(
            idx,
            shiftedPoints,
            trace.width,
            trace.netId,
            trace.layer,
            workingTraces,
            from,
            waypoints,
            workingVias,
            attachedViaByTrace.get(idx),
          )
        ) {
          trace.points = shiftedPoints;
          deltas.set(idx, {
            traceIndex: idx,
            beforePoints: origTrace.points.map((p) => ({ ...p })),
            afterPoints: shiftedPoints.map((p) => ({ ...p })),
            netId: trace.netId,
            layer: trace.layer,
          });
          pushed = true;
          break;
        }
      }

      if (!pushed) {
        return null;
      }
    }

    return {
      traceShoves: Array.from(deltas.values()),
      viaShoves: Array.from(viaDeltas.values()),
    };
  }

  private segmentListBlockedOnlyByActiveRoute(
    traceIdx: number,
    points: readonly Point2D[],
    traceWidth: number,
    traceNetId: string,
    traceLayer: string,
    allTraces: readonly RenderTrace[],
    allVias: readonly RenderVia[],
    ignoreViaIndices: ReadonlySet<number>,
  ): boolean {
    const halfW = traceWidth / 2;
    for (const pad of this.pads) {
      if (pad.layer !== traceLayer) continue;
      if (traceNetId && pad.netId === traceNetId) continue;
      const minAllowed = Math.max(pad.width, pad.height) / 2 + halfW + this.rules.clearance;
      for (let i = 0; i < points.length - 1; i++) {
        if (pointToSegDist(pad.center, points[i]!, points[i + 1]!) < minAllowed) {
          return false;
        }
      }
    }
    for (let vIdx = 0; vIdx < allVias.length; vIdx++) {
      if (ignoreViaIndices.has(vIdx)) continue;
      const via = allVias[vIdx]!;
      if (traceNetId && via.netId === traceNetId) continue;
      const minAllowed = via.outerRadius + halfW + this.rules.clearance;
      for (let i = 0; i < points.length - 1; i++) {
        if (pointToSegDist(via.center, points[i]!, points[i + 1]!) < minAllowed) {
          return false;
        }
      }
    }
    for (let otherIdx = 0; otherIdx < allTraces.length; otherIdx++) {
      if (otherIdx === traceIdx) continue;
      const other = allTraces[otherIdx]!;
      if (other.layer !== traceLayer) continue;
      if (traceNetId && other.netId === traceNetId) continue;
      const minAllowed = other.width / 2 + halfW + this.rules.clearance;
      for (let i = 0; i < points.length - 1; i++) {
        for (let j = 0; j < other.points.length - 1; j++) {
          if (segToSegDist(points[i]!, points[i + 1]!, other.points[j]!, other.points[j + 1]!) < minAllowed) {
            return false;
          }
        }
      }
    }
    return true;
  }

  private applyShoves(shoves: readonly ShovedTraceDelta[]): void {
    for (const delta of shoves) {
      const target = this.traces[delta.traceIndex];
      if (!target) continue;
      target.points = delta.afterPoints.map((p) => ({ ...p }));

      const existing = this.sessionShoves.find((s) => s.traceIndex === delta.traceIndex);
      if (existing) {
        existing.afterPoints = delta.afterPoints.map((p) => ({ ...p }));
      } else {
        this.sessionShoves.push(cloneShoveDelta(delta));
      }
    }
  }

  private applyViaShoves(viaShoves: readonly ShovedViaDelta[]): void {
    for (const delta of viaShoves) {
      const target = this.vias[delta.viaIndex];
      if (!target) continue;
      target.center = { ...delta.afterCenter };

      const existing = this.sessionViaShoves.find((s) => s.viaIndex === delta.viaIndex);
      if (existing) {
        existing.afterCenter = { ...delta.afterCenter };
      } else {
        this.sessionViaShoves.push(cloneViaShoveDelta(delta));
      }
    }
  }

  private maybeSmoothArcs(polyline: Point2D[], routeStart: Point2D, routeEnd: Point2D): Point2D[] {
    if (this.rules.cornerStyle !== "arc" || polyline.length < 3) {
      return polyline;
    }
    const baseRadius = this.rules.arcRadiusMm ?? 0.5;
    if (!(baseRadius > 0)) return polyline;

    const rawClean = !this.pathCollides(polyline[0]!, polyline.slice(1), this.traces, routeStart, routeEnd);
    for (const factor of [1, 0.5, 0.25, 0.1]) {
      const candidate = smoothPolylineArcs(polyline, baseRadius * factor);
      if (!rawClean) return candidate;
      if (!this.pathCollides(candidate[0]!, candidate.slice(1), this.traces, routeStart, routeEnd)) {
        return candidate;
      }
    }
    return polyline;
  }

  /**
   * Compute an orthogonal / 45-degree detour hull polyline around blocking pads, traces, and vias.
   * Evaluates both sides via shortest-path visibility over octagonal/capsule clearance hulls.
   */
  private computeWalkaroundRoute(from: Point2D, to: Point2D): Point2D[] | null {
    const halfWidth = this.rules.traceWidth / 2;
    const clr = this.rules.clearance;
    const safety = 0.05;

    const directDist = Math.hypot(to.x - from.x, to.y - from.y);
    const maxBudget = Math.max(directDist * 6, directDist + 50);
    const windowPad = Math.max(15, directDist * 1.5);
    const minX = Math.min(from.x, to.x) - windowPad;
    const maxX = Math.max(from.x, to.x) + windowPad;
    const minY = Math.min(from.y, to.y) - windowPad;
    const maxY = Math.max(from.y, to.y) + windowPad;

    const candidates: Point2D[] = [];

    // 1. Hull points around foreign pads
    for (const pad of this.pads) {
      if (pad.layer !== this.currentLayer) continue;
      if (this.currentNetId && pad.netId === this.currentNetId) continue;
      if (Math.hypot(from.x - pad.center.x, from.y - pad.center.y) < 1e-3) continue;
      if (Math.hypot(to.x - pad.center.x, to.y - pad.center.y) < 1e-3) continue;
      if (pad.center.x < minX || pad.center.x > maxX || pad.center.y < minY || pad.center.y > maxY) continue;

      const r = Math.max(pad.width, pad.height) / 2 + halfWidth + clr + safety;
      pushOctagonHull(candidates, pad.center, r);
    }

    // 2. Hull points around foreign vias
    for (const via of this.vias) {
      if (this.currentNetId && via.netId === this.currentNetId) continue;
      if (via.center.x < minX || via.center.x > maxX || via.center.y < minY || via.center.y > maxY) continue;

      const r = via.outerRadius + halfWidth + clr + safety;
      pushOctagonHull(candidates, via.center, r);
    }

    // 3. Hull points around foreign trace segments
    for (const trace of this.traces) {
      if (trace.layer !== this.currentLayer) continue;
      if (this.currentNetId && trace.netId === this.currentNetId) continue;
      const r = trace.width / 2 + halfWidth + clr + safety;
      for (let i = 0; i < trace.points.length - 1; i++) {
        const p1 = trace.points[i]!;
        const p2 = trace.points[i + 1]!;
        const segMinX = Math.min(p1.x, p2.x) - r;
        const segMaxX = Math.max(p1.x, p2.x) + r;
        const segMinY = Math.min(p1.y, p2.y) - r;
        const segMaxY = Math.max(p1.y, p2.y) + r;
        if (segMaxX < minX || segMinX > maxX || segMaxY < minY || segMinY > maxY) continue;
        pushSegmentHull(candidates, p1, p2, r);
      }
    }

    if (candidates.length === 0) return null;

    // Filter out hull candidates that sit inside any other obstacle
    const validNodes: Point2D[] = [{ ...from }, { ...to }];
    for (const pt of candidates) {
      if (!this.pointBlocked(pt, from, to)) {
        validNodes.push(pt);
      }
    }

    const n = validNodes.length;
    const dist = new Float64Array(n).fill(Infinity);
    const visited = new Uint8Array(n);
    const prevNode = new Int32Array(n).fill(-1);
    const prevLeg: (Point2D[] | null)[] = new Array<Point2D[] | null>(n).fill(null);
    dist[0] = 0;

    for (let iter = 0; iter < n; iter++) {
      let u = -1;
      let bestD = Infinity;
      for (let i = 0; i < n; i++) {
        if (!visited[i] && dist[i]! < bestD) {
          bestD = dist[i]!;
          u = i;
        }
      }
      if (u === -1 || u === 1 || bestD > maxBudget) break;
      visited[u] = 1;

      const uPt = validNodes[u]!;
      for (let v = 0; v < n; v++) {
        if (visited[v] || v === u) continue;
        const vPt = validNodes[v]!;
        const lowerBound = bestD + Math.hypot(vPt.x - uPt.x, vPt.y - uPt.y);
        if (lowerBound >= dist[v]! || lowerBound > maxBudget) continue;

        const leg = this.findCleanLeg(uPt, vPt, from, to);
        if (!leg) continue;

        const legCost = polylineLength(uPt, leg) + leg.length * 0.005;
        const candCost = bestD + legCost;
        if (candCost < dist[v]! && candCost <= maxBudget) {
          dist[v] = candCost;
          prevNode[v] = u;
          prevLeg[v] = leg;
        }
      }
    }

    if (prevNode[1] === -1) return null;

    // Reconstruct path from 0 -> 1
    const legs: Point2D[][] = [];
    let cur = 1;
    while (cur !== 0 && cur !== -1) {
      const leg = prevLeg[cur];
      if (!leg) return null;
      legs.push(leg);
      cur = prevNode[cur]!;
    }
    legs.reverse();

    const fullWaypoints: Point2D[] = [];
    for (const leg of legs) {
      fullWaypoints.push(...leg);
    }

    return simplifyWaypoints(from, fullWaypoints);
  }

  private findCleanLeg(a: Point2D, b: Point2D, routeStart: Point2D, routeEnd: Point2D): Point2D[] | null {
    const { primary, alternate } = this.buildCandidateLegs(a, b);
    if (!this.pathCollides(a, primary, this.traces, routeStart, routeEnd)) {
      return primary;
    }
    if (alternate && !this.pathCollides(a, alternate, this.traces, routeStart, routeEnd)) {
      return alternate;
    }
    return null;
  }

  private pointBlocked(pt: Point2D, routeStart: Point2D, routeEnd: Point2D): boolean {
    const halfWidth = this.rules.traceWidth / 2;
    for (const pad of this.pads) {
      if (!this.isForeignPadObstacle(pad, pt, pt, routeStart, routeEnd)) continue;
      const minAllowed = Math.max(pad.width, pad.height) / 2 + halfWidth + this.rules.clearance;
      if (Math.hypot(pt.x - pad.center.x, pt.y - pad.center.y) < minAllowed) return true;
    }
    for (const via of this.vias) {
      if (this.currentNetId && via.netId === this.currentNetId) continue;
      const minAllowed = via.outerRadius + halfWidth + this.rules.clearance;
      if (Math.hypot(pt.x - via.center.x, pt.y - via.center.y) < minAllowed) return true;
    }
    for (const trace of this.traces) {
      if (trace.layer !== this.currentLayer) continue;
      if (this.currentNetId && trace.netId === this.currentNetId) continue;
      const minAllowed = trace.width / 2 + halfWidth + this.rules.clearance;
      for (let i = 0; i < trace.points.length - 1; i++) {
        if (pointToSegDist(pt, trace.points[i]!, trace.points[i + 1]!) < minAllowed) return true;
      }
    }
    return false;
  }

  /** Manhattan routing: two segments at 90° */
  private manhattanRoute(from: Point2D, to: Point2D): Point2D[] {
    const dx = Math.abs(to.x - from.x);
    const dy = Math.abs(to.y - from.y);
    if (dx >= dy) {
      return [{ x: to.x, y: from.y }, to];
    } else {
      return [{ x: from.x, y: to.y }, to];
    }
  }

  /** Diagonal 45° routing: diagonal segment + straight segment */
  private diagonal45Route(from: Point2D, to: Point2D): Point2D[] {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);
    const diag = Math.min(adx, ady);
    const diagX = Math.sign(dx) * diag;
    const diagY = Math.sign(dy) * diag;
    const mid = { x: from.x + diagX, y: from.y + diagY };
    return [mid, to];
  }

  private emit(event: RouterEvent): void {
    for (const handler of this.eventHandlers) {
      handler(event);
    }
  }
}

function cloneShoveDelta(delta: ShovedTraceDelta): ShovedTraceDelta {
  return {
    traceIndex: delta.traceIndex,
    beforePoints: delta.beforePoints.map((p) => ({ ...p })),
    afterPoints: delta.afterPoints.map((p) => ({ ...p })),
    netId: delta.netId,
    layer: delta.layer,
  };
}

function pushOctagonHull(out: Point2D[], center: Point2D, r: number): void {
  const c = r * 0.5;
  out.push(
    { x: center.x - r, y: center.y + c },
    { x: center.x - c, y: center.y + r },
    { x: center.x + c, y: center.y + r },
    { x: center.x + r, y: center.y + c },
    { x: center.x + r, y: center.y - c },
    { x: center.x + c, y: center.y - r },
    { x: center.x - c, y: center.y - r },
    { x: center.x - r, y: center.y - c },
  );
}

function pushSegmentHull(out: Point2D[], p1: Point2D, p2: Point2D, r: number): void {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) {
    pushOctagonHull(out, p1, r);
    return;
  }
  const ux = dx / len;
  const uy = dy / len;
  const nx = -uy;
  const ny = ux;
  const ext = r * 1.1;
  out.push(
    { x: p1.x - ux * ext + nx * ext, y: p1.y - uy * ext + ny * ext },
    { x: p1.x - ux * ext - nx * ext, y: p1.y - uy * ext - ny * ext },
    { x: p2.x + ux * ext + nx * ext, y: p2.y + uy * ext + ny * ext },
    { x: p2.x + ux * ext - nx * ext, y: p2.y + uy * ext - ny * ext },
    { x: p1.x + nx * ext, y: p1.y + ny * ext },
    { x: p1.x - nx * ext, y: p1.y - ny * ext },
    { x: p2.x + nx * ext, y: p2.y + ny * ext },
    { x: p2.x - nx * ext, y: p2.y - ny * ext },
    { x: p1.x - ux * (ext * 1.2), y: p1.y - uy * (ext * 1.2) },
    { x: p2.x + ux * (ext * 1.2), y: p2.y + uy * (ext * 1.2) },
  );
}

function cleanWaypoints(from: Point2D, waypoints: Point2D[]): Point2D[] {
  const result: Point2D[] = [];
  let prev = from;
  for (const pt of waypoints) {
    if (Math.hypot(pt.x - prev.x, pt.y - prev.y) > 1e-6) {
      result.push({ ...pt });
      prev = pt;
    }
  }
  return result.length > 0 ? result : [{ ...from }];
}

function simplifyWaypoints(from: Point2D, waypoints: Point2D[]): Point2D[] {
  const deduped = cleanWaypoints(from, waypoints);
  const all = [from, ...deduped];
  if (all.length <= 2) return deduped;

  const kept: Point2D[] = [all[0]!];
  for (let i = 1; i < all.length - 1; i++) {
    const a = kept[kept.length - 1]!;
    const b = all[i]!;
    const c = all[i + 1]!;
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const bcx = c.x - b.x;
    const bcy = c.y - b.y;
    const cross = Math.abs(abx * bcy - aby * bcx);
    const dot = abx * bcx + aby * bcy;
    if (cross < 1e-6 && dot >= 0) {
      continue;
    }
    kept.push(b);
  }
  kept.push(all[all.length - 1]!);
  return kept.slice(1);
}

function polylineLength(from: Point2D, waypoints: readonly Point2D[]): number {
  let total = 0;
  let prev = from;
  for (const pt of waypoints) {
    total += Math.hypot(pt.x - prev.x, pt.y - prev.y);
    prev = pt;
  }
  return total;
}

function pointToSegDist(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function segToSegDist(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): number {
  const ccw = (p1: Point2D, p2: Point2D, p3: Point2D) => (p3.y - p1.y) * (p2.x - p1.x) - (p2.y - p1.y) * (p3.x - p1.x);
  const d1 = ccw(b1, b2, a1);
  const d2 = ccw(b1, b2, a2);
  const d3 = ccw(a1, a2, b1);
  const d4 = ccw(a1, a2, b2);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return 0;
  }
  return Math.min(
    pointToSegDist(a1, b1, b2),
    pointToSegDist(a2, b1, b2),
    pointToSegDist(b1, a1, a2),
    pointToSegDist(b2, a1, a2),
  );
}

/**
 * Smooth sharp interior corners (`>= 3` points) of a polyline into multi-segment circular fillet arcs
 * while preserving the exact start and end coordinates.
 */
export function smoothPolylineArcs(points: readonly Point2D[], arcRadiusMm = 0.5): Point2D[] {
  if (points.length < 3 || !(arcRadiusMm > 0)) {
    return points.map((p) => ({ x: p.x, y: p.y }));
  }

  const clean: Point2D[] = [{ x: points[0]!.x, y: points[0]!.y }];
  for (let i = 1; i < points.length; i++) {
    const pt = points[i]!;
    const prev = clean[clean.length - 1]!;
    if (Math.hypot(pt.x - prev.x, pt.y - prev.y) > 1e-7) {
      clean.push({ x: pt.x, y: pt.y });
    }
  }
  if (clean.length < 3) {
    return clean;
  }

  const out: Point2D[] = [{ x: clean[0]!.x, y: clean[0]!.y }];

  for (let i = 1; i < clean.length - 1; i++) {
    const a = clean[i - 1]!;
    const b = clean[i]!;
    const c = clean[i + 1]!;

    const lenAB = Math.hypot(a.x - b.x, a.y - b.y);
    const lenBC = Math.hypot(c.x - b.x, c.y - b.y);
    if (lenAB < 1e-6 || lenBC < 1e-6) continue;

    const ux = (a.x - b.x) / lenAB;
    const uy = (a.y - b.y) / lenAB;
    const vx = (c.x - b.x) / lenBC;
    const vy = (c.y - b.y) / lenBC;

    const dot = Math.max(-1, Math.min(1, ux * vx + uy * vy));
    const theta = Math.acos(dot);
    if (Math.PI - theta < 1e-4 || theta < 1e-4) {
      pushDistinct(out, b);
      continue;
    }

    const alpha = theta / 2;
    const tanAlpha = Math.tan(alpha);
    const rawTangentDist = arcRadiusMm / tanAlpha;
    const tangentDist = Math.min(rawTangentDist, lenAB * 0.45, lenBC * 0.45);
    if (tangentDist < 1e-5) {
      pushDistinct(out, b);
      continue;
    }

    const effRadius = tangentDist * tanAlpha;
    const t1: Point2D = { x: b.x + ux * tangentDist, y: b.y + uy * tangentDist };
    const t2: Point2D = { x: b.x + vx * tangentDist, y: b.y + vy * tangentDist };

    const bx = ux + vx;
    const by = uy + vy;
    const blen = Math.hypot(bx, by);
    if (blen < 1e-9) {
      pushDistinct(out, b);
      continue;
    }
    const bisX = bx / blen;
    const bisY = by / blen;
    const distBO = effRadius / Math.sin(alpha);
    const cx = b.x + bisX * distBO;
    const cy = b.y + bisY * distBO;

    const a1 = Math.atan2(t1.y - cy, t1.x - cx);
    const a2 = Math.atan2(t2.y - cy, t2.x - cx);
    let da = a2 - a1;
    while (da <= -Math.PI) da += 2 * Math.PI;
    while (da > Math.PI) da -= 2 * Math.PI;

    const steps = Math.max(4, Math.min(16, Math.ceil((Math.abs(da) / (Math.PI / 2)) * 8)));
    pushDistinct(out, t1);
    for (let s = 1; s < steps; s++) {
      const ang = a1 + (da * s) / steps;
      pushDistinct(out, {
        x: cx + effRadius * Math.cos(ang),
        y: cy + effRadius * Math.sin(ang),
      });
    }
    pushDistinct(out, t2);
  }

  const last = points[points.length - 1]!;
  const tail = out[out.length - 1]!;
  if (Math.hypot(last.x - tail.x, last.y - tail.y) > 1e-7) {
    out.push({ x: last.x, y: last.y });
  } else {
    out[out.length - 1] = { x: last.x, y: last.y };
  }
  return out;
}

function pushDistinct(out: Point2D[], pt: Point2D): void {
  const prev = out[out.length - 1];
  if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) > 1e-7) {
    out.push({ x: pt.x, y: pt.y });
  }
}

function cloneViaShoveDelta(delta: ShovedViaDelta): ShovedViaDelta {
  return {
    viaIndex: delta.viaIndex,
    beforeCenter: { ...delta.beforeCenter },
    afterCenter: { ...delta.afterCenter },
    netId: delta.netId,
  };
}

function pointToPadDist(pt: Point2D, pad: RenderPad): number {
  if (pad.shape === "circle") {
    return Math.max(0, Math.hypot(pt.x - pad.center.x, pt.y - pad.center.y) - Math.max(pad.width, pad.height) / 2);
  }
  const dx = Math.max(0, Math.abs(pt.x - pad.center.x) - pad.width / 2);
  const dy = Math.max(0, Math.abs(pt.y - pad.center.y) - pad.height / 2);
  return Math.hypot(dx, dy);
}

function offsetDiffPairPolyline(
  center: readonly Point2D[],
  halfOffset: number,
): { posPoints: Point2D[]; negPoints: Point2D[] } {
  const clean: Point2D[] = [];
  for (const pt of center) {
    pushDistinct(clean, pt);
  }
  if (clean.length < 2) {
    return { posPoints: [], negPoints: [] };
  }
  return {
    posPoints: offsetSingleSide(clean, halfOffset),
    negPoints: offsetSingleSide(clean, -halfOffset),
  };
}

function offsetSingleSide(pts: readonly Point2D[], offset: number): Point2D[] {
  const dirs: Point2D[] = [];
  const norms: Point2D[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-9) continue;
    const ux = dx / len;
    const uy = dy / len;
    dirs.push({ x: ux, y: uy });
    norms.push({ x: -uy, y: ux });
  }
  if (dirs.length === 0) return [];

  const raw: Point2D[] = [{ x: pts[0]!.x + offset * norms[0]!.x, y: pts[0]!.y + offset * norms[0]!.y }];

  for (let i = 1; i < pts.length - 1; i++) {
    const dPrev = dirs[i - 1]!;
    const dNext = dirs[i]!;
    const nPrev = norms[i - 1]!;
    const nNext = norms[i]!;
    const p = pts[i]!;

    const cross = dPrev.x * dNext.y - dPrev.y * dNext.x;
    const dot = dPrev.x * dNext.x + dPrev.y * dNext.y;
    if (Math.abs(cross) < 1e-6 && dot >= 0) {
      raw.push({ x: p.x + offset * nNext.x, y: p.y + offset * nNext.y });
      continue;
    }

    const p1: Point2D = { x: p.x + offset * nPrev.x, y: p.y + offset * nPrev.y };
    const p2: Point2D = { x: p.x + offset * nNext.x, y: p.y + offset * nNext.y };

    if (1 + dot < 0.35) {
      if (cross * offset > 0) {
        const inter = lineLineIntersect(p1, dPrev, p2, dNext);
        raw.push(inter ?? p1);
      } else {
        raw.push(p1, p2);
      }
      continue;
    }

    const scale = offset / (1 + dot);
    raw.push({
      x: p.x + scale * (nPrev.x + nNext.x),
      y: p.y + scale * (nPrev.y + nNext.y),
    });
  }

  const lastPt = pts[pts.length - 1]!;
  const lastNorm = norms[norms.length - 1]!;
  raw.push({ x: lastPt.x + offset * lastNorm.x, y: lastPt.y + offset * lastNorm.y });

  return trimSelfIntersections(raw);
}

function trimSelfIntersections(points: Point2D[]): Point2D[] {
  const pts: Point2D[] = [];
  for (const pt of points) pushDistinct(pts, pt);
  if (pts.length < 4) return pts;

  let changed = true;
  let guard = 0;
  while (changed && guard++ < 64) {
    changed = false;
    outer: for (let i = 0; i < pts.length - 3; i++) {
      for (let j = i + 2; j < pts.length - 1; j++) {
        const inter = segmentIntersectionStrict(pts[i]!, pts[i + 1]!, pts[j]!, pts[j + 1]!);
        if (inter) {
          pts.splice(i + 1, j - i, inter);
          changed = true;
          break outer;
        }
      }
    }
  }

  const clean: Point2D[] = [];
  for (const pt of pts) pushDistinct(clean, pt);
  return clean;
}

function segmentIntersectionStrict(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): Point2D | null {
  const dax = a2.x - a1.x;
  const day = a2.y - a1.y;
  const dbx = b2.x - b1.x;
  const dby = b2.y - b1.y;
  const denom = dax * dby - day * dbx;
  if (Math.abs(denom) < 1e-9) return null;

  const dx = b1.x - a1.x;
  const dy = b1.y - a1.y;
  const t = (dx * dby - dy * dbx) / denom;
  const u = (dx * day - dy * dax) / denom;
  if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
    return { x: a1.x + t * dax, y: a1.y + t * day };
  }
  return null;
}

function lineLineIntersect(p1: Point2D, d1: Point2D, p2: Point2D, d2: Point2D): Point2D | null {
  const denom = d1.x * d2.y - d1.y * d2.x;
  if (Math.abs(denom) < 1e-9) return null;
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const t = (dx * d2.y - dy * d2.x) / denom;
  return { x: p1.x + t * d1.x, y: p1.y + t * d1.y };
}
