// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ECAD Interactive PCB Editor Controller.
 *
 * Headless state & command controller unifying:
 *   - Versioned mutable PCBLayout with immutable snapshot cloning
 *   - Undo / Redo command stack with optional coalescing and explicit transactions
 *   - Grid-snapped component move & rotation (with optional attached-track rubber-banding)
 *   - Interactive trace routing via PCBRouter ("highlight" | "walkaround" | "shove")
 *   - Live Prim's MST ratsnest computation excluding connected copper clusters
 *   - Live Design Rule Checking (runDRC)
 *   - ECO netlist updates & event subscription for UI / IDE integration
 */

import type { BoardOutline, BomEntry, PCBLayout, PadDefinition, TraceSegment, ViaDefinition } from "../gerber.js";
import type { NetlistComponent, NetlistGraph } from "../netlist.js";
import { DEFAULT_DESIGN_RULES, runDRC, type DRCPad, type DRCViolation, type DesignRules } from "./drc.js";
import type { Point2D, RenderPad, RenderTrace, RenderVia } from "./renderer.js";
import {
  DEFAULT_ROUTING_RULES,
  PCBRouter,
  type ObstacleMode,
  type RouterCollision,
  type RoutingMode,
  type RoutingRules,
} from "./router.js";

// ── Public Types ──

/** 2D point in board coordinates (mm). */
export interface ECADPoint {
  x: number;
  y: number;
}

/** Identifiable track segment managed by the interactive PCB editor. */
export interface PCBTrack extends TraceSegment {
  id: string;
  locked?: boolean | undefined;
}

/** Identifiable via managed by the interactive PCB editor. */
export interface PCBVia extends ViaDefinition {
  id: string;
}

/** Input payload for adding a track (supports `[x, y]` tuples or `ECADPoint`). */
export interface PCBTrackInput {
  id?: string | undefined;
  start: [number, number] | ECADPoint;
  end: [number, number] | ECADPoint;
  width: number;
  layer: string;
  net: string;
  locked?: boolean | undefined;
}

/** Input payload for adding a via (supports `[x, y]` tuples or `ECADPoint`). */
export interface PCBViaInput {
  id?: string | undefined;
  center: [number, number] | ECADPoint;
  drill: number;
  annularRing: number;
  layers?: [string, string] | undefined;
  net: string;
}

/** Minimum-spanning-tree ratsnest edge between two disconnected pad clusters on a net. */
export interface RatsnestEdge {
  netName: string;
  from: ECADPoint;
  to: ECADPoint;
  fromPad: string;
  toPad: string;
  lengthMm: number;
}

/** Current editor selection sets. */
export interface PcbSelection {
  components: string[];
  trackIds: string[];
  viaIds: string[];
  pads: string[];
}

/** Summary entry of an undoable/redoable command in history. */
export interface PcbCommandSummary {
  id: string;
  label: string;
  timestamp: number;
}

/** Point-in-time snapshot of the PCB document and live analysis. */
export interface PcbEditorSnapshot {
  version: number;
  layout: PCBLayout;
  tracks: PCBTrack[];
  vias: PCBVia[];
  selection: PcbSelection;
  activeLayer: string;
  gridMm: number;
  obstacleMode: ObstacleMode;
  routingMode: RoutingMode;
  ratsnest: RatsnestEdge[];
  drcViolations: DRCViolation[];
}

/** Full reactive state exposed to IDE / Webview / MCP consumers. */
export interface PcbEditorState extends PcbEditorSnapshot {
  snapToGrid: boolean;
  isRouting: boolean;
  routePreview: ECADPoint[];
  routeCollisions: RouterCollision[];
  canUndo: boolean;
  canRedo: boolean;
  undoStack: PcbCommandSummary[];
  redoStack: PcbCommandSummary[];
}

/** Configuration options for `PcbEditorController`. */
export interface PcbEditorControllerOptions {
  activeLayer?: string | undefined;
  gridMm?: number | undefined;
  snapToGrid?: boolean | undefined;
  routingMode?: RoutingMode | undefined;
  obstacleMode?: ObstacleMode | undefined;
  routingRules?: Partial<RoutingRules> | undefined;
  drcRules?: Partial<DesignRules> | undefined;
  rubberBandOnMove?: boolean | undefined;
  coalesceWindowMs?: number | undefined;
}

/** Options for `moveComponent`. */
export interface MoveComponentOptions {
  snap?: boolean | undefined;
  moveAttachedTracks?: boolean | undefined;
  coalesce?: boolean | undefined;
}

/** Options for `rotateComponent`. */
export interface RotateComponentOptions {
  coalesce?: boolean | undefined;
}

/** Options for `applyEcoNetlistUpdate`. */
export interface EcoUpdateOptions {
  removeOrphanTracks?: boolean | undefined;
}

/** Event emitted by `PcbEditorController`. */
export type PcbEditorEventType =
  | "state-changed"
  | "layout-updated"
  | "selection-changed"
  | "route-updated"
  | "route-committed"
  | "route-cancelled"
  | "drc-updated"
  | "ratsnest-updated";

export interface PcbEditorEvent {
  type: PcbEditorEventType;
  state: PcbEditorState;
}

export type PcbEditorListener = (event: PcbEditorEvent) => void;

// ── Internal Command & Snapshot Structures ──

interface DocumentMemento {
  layout: PCBLayout;
  tracks: PCBTrack[];
  vias: PCBVia[];
  selection: PcbSelection;
}

interface PcbCommand {
  id: string;
  label: string;
  timestamp: number;
  coalesceKey?: string | undefined;
  before: DocumentMemento;
  after: DocumentMemento;
}

interface OpenTransaction {
  label: string;
  before: DocumentMemento;
}

// ── Controller ──

/**
 * Headless interactive PCB editor controller with undo/redo, live Prim's MST
 * ratsnest, live DRC, grid snapping, and push-and-shove/walkaround routing.
 */
export class PcbEditorController {
  private layout: PCBLayout;
  private tracks: PCBTrack[] = [];
  private vias: PCBVia[] = [];
  private selection: PcbSelection = emptySelection();
  private version = 1;

  private activeLayer: string;
  private gridMm: number;
  private snapToGrid: boolean;
  private rubberBandOnMove: boolean;
  private coalesceWindowMs: number;

  private routingRules: RoutingRules;
  private drcRules: DesignRules;
  private router: PCBRouter;

  private undoCommands: PcbCommand[] = [];
  private redoCommands: PcbCommand[] = [];
  private transactionStack: OpenTransaction[] = [];

  private ratsnest: RatsnestEdge[] = [];
  private drcViolations: DRCViolation[] = [];

  private isRoutingActive = false;
  private activeRouteNet = "";
  private routePreview: ECADPoint[] = [];
  private routeCollisions: RouterCollision[] = [];
  private lastRouteCursor: ECADPoint | null = null;
  private hasExplicitWaypoint = false;
  private pendingRouteVias: PCBVia[] = [];
  private routerTraceIdMap: string[] = [];

  private nextTrackSeq = 1;
  private nextViaSeq = 1;
  private nextCmdSeq = 1;
  private listeners = new Set<PcbEditorListener>();

  constructor(initialLayout: PCBLayout, options: PcbEditorControllerOptions = {}) {
    this.activeLayer = options.activeLayer ?? "TopCopper";
    this.gridMm = options.gridMm ?? 0.5;
    this.snapToGrid = options.snapToGrid ?? true;
    this.rubberBandOnMove = options.rubberBandOnMove ?? false;
    this.coalesceWindowMs = options.coalesceWindowMs ?? 400;

    const baseRules: RoutingRules = {
      ...DEFAULT_ROUTING_RULES,
      ...options.routingRules,
      obstacleMode: options.obstacleMode ?? options.routingRules?.obstacleMode ?? "walkaround",
    };
    this.routingRules = baseRules;
    this.drcRules = {
      ...DEFAULT_DESIGN_RULES,
      ...options.drcRules,
    };

    this.layout = cloneLayout(initialLayout);
    this.rebuildTracksAndViasFromLayout();

    this.router = new PCBRouter([], [], this.routingRules, []);
    this.router.setMode(options.routingMode ?? "diagonal45");
    this.router.setLayer(this.activeLayer);

    this.recomputeAnalysis();
  }

  // ── Queries ──

  getState(): PcbEditorState {
    return {
      ...this.getSnapshot(),
      snapToGrid: this.snapToGrid,
      isRouting: this.isRoutingActive,
      routePreview: this.routePreview.map((p) => ({ ...p })),
      routeCollisions: this.routeCollisions.map((c) => ({ ...c, position: { ...c.position } })),
      canUndo: this.undoCommands.length > 0,
      canRedo: this.redoCommands.length > 0,
      undoStack: this.undoCommands.map((c) => ({ id: c.id, label: c.label, timestamp: c.timestamp })),
      redoStack: this.redoCommands.map((c) => ({ id: c.id, label: c.label, timestamp: c.timestamp })),
    };
  }

  getSnapshot(): PcbEditorSnapshot {
    return {
      version: this.version,
      layout: this.getLayout(),
      tracks: this.getTracks(),
      vias: this.getVias(),
      selection: this.getSelection(),
      activeLayer: this.activeLayer,
      gridMm: this.gridMm,
      obstacleMode: this.router.getObstacleMode(),
      routingMode: this.router.getMode(),
      ratsnest: this.getRatsnest(),
      drcViolations: this.getDrcViolations(),
    };
  }

  getLayout(): PCBLayout {
    return cloneLayout(this.layout);
  }

  getTracks(): PCBTrack[] {
    return this.tracks.map((t) => ({
      ...t,
      start: [t.start[0], t.start[1]],
      end: [t.end[0], t.end[1]],
    }));
  }

  getVias(): PCBVia[] {
    return this.vias.map((v) => ({
      ...v,
      center: [v.center[0], v.center[1]],
      ...(v.layers ? { layers: [v.layers[0], v.layers[1]] as [string, string] } : {}),
    }));
  }

  getSelection(): PcbSelection {
    return cloneSelection(this.selection);
  }

  getRatsnest(): RatsnestEdge[] {
    return this.ratsnest.map((e) => ({
      ...e,
      from: { ...e.from },
      to: { ...e.to },
    }));
  }

  getDrcViolations(): DRCViolation[] {
    return this.drcViolations.map((v) => ({
      ...v,
      position: { ...v.position },
      affectedObjects: [...v.affectedObjects],
    }));
  }

  canUndo(): boolean {
    return this.undoCommands.length > 0;
  }

  canRedo(): boolean {
    return this.redoCommands.length > 0;
  }

  // ── Subscription ──

  subscribe(listener: PcbEditorListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ── Settings & Selection ──

  setObstacleMode(mode: ObstacleMode): void {
    this.routingRules = { ...this.routingRules, obstacleMode: mode };
    this.router.setObstacleMode(mode);
    this.emit("state-changed");
  }

  setRoutingMode(mode: RoutingMode): void {
    this.router.setMode(mode);
    this.emit("state-changed");
  }

  setRoutingRules(rules: Partial<RoutingRules>): void {
    this.routingRules = { ...this.routingRules, ...rules };
    this.router.setRules(this.routingRules);
    this.emit("state-changed");
  }

  setDrcRules(rules: Partial<DesignRules>): void {
    this.drcRules = { ...this.drcRules, ...rules };
    this.runLiveDrc();
    this.emit("state-changed");
  }

  setActiveLayer(layer: string): void {
    this.activeLayer = layer;
    this.router.setLayer(layer);
    this.emit("state-changed");
  }

  setGridStep(gridMm: number): void {
    this.gridMm = Math.max(0, gridMm);
    this.emit("state-changed");
  }

  setSnapToGrid(enabled: boolean): void {
    this.snapToGrid = enabled;
    this.emit("state-changed");
  }

  setSelection(selection: Partial<PcbSelection>): void {
    this.selection = {
      components: selection.components ? [...selection.components] : [...this.selection.components],
      trackIds: selection.trackIds ? [...selection.trackIds] : [...this.selection.trackIds],
      viaIds: selection.viaIds ? [...selection.viaIds] : [...this.selection.viaIds],
      pads: selection.pads ? [...selection.pads] : [...this.selection.pads],
    };
    this.emit("selection-changed");
    this.emit("state-changed");
  }

  clearSelection(): void {
    this.selection = emptySelection();
    this.emit("selection-changed");
    this.emit("state-changed");
  }

  // ── Transactions & Undo / Redo ──

  beginTransaction(label: string): void {
    this.transactionStack.push({
      label,
      before: this.captureMemento(),
    });
  }

  commitTransaction(): void {
    const tx = this.transactionStack.pop();
    if (!tx) return;
    if (this.transactionStack.length > 0) return;

    const after = this.captureMemento();
    this.pushCommand({
      id: this.allocateCmdId(),
      label: tx.label,
      timestamp: Date.now(),
      before: tx.before,
      after,
    });
  }

  rollbackTransaction(): void {
    const tx = this.transactionStack.pop();
    if (!tx) return;
    this.restoreMemento(tx.before);
    this.recomputeAnalysis();
    this.version++;
    this.emit("layout-updated");
    this.emit("ratsnest-updated");
    this.emit("drc-updated");
    this.emit("state-changed");
  }

  undo(): boolean {
    const cmd = this.undoCommands.pop();
    if (!cmd) return false;
    if (this.isRoutingActive) this.cancelRoute();

    this.restoreMemento(cmd.before);
    this.redoCommands.push(cmd);
    this.recomputeAnalysis();
    this.version++;
    this.emit("layout-updated");
    this.emit("ratsnest-updated");
    this.emit("drc-updated");
    this.emit("state-changed");
    return true;
  }

  redo(): boolean {
    const cmd = this.redoCommands.pop();
    if (!cmd) return false;
    if (this.isRoutingActive) this.cancelRoute();

    this.restoreMemento(cmd.after);
    this.undoCommands.push(cmd);
    this.recomputeAnalysis();
    this.version++;
    this.emit("layout-updated");
    this.emit("ratsnest-updated");
    this.emit("drc-updated");
    this.emit("state-changed");
    return true;
  }

  // ── Component Editing ──

  moveComponent(
    refdes: string,
    position: ECADPoint,
    rotationDeg?: number,
    options: MoveComponentOptions = {},
  ): boolean {
    const comp = this.layout.netlist.components.find((c) => c.name === refdes);
    const compPads = this.layout.pads.filter((p) => p.component === refdes);
    if (!comp && compPads.length === 0) return false;

    const before = this.captureMemento();

    const shouldSnap = options.snap ?? this.snapToGrid;
    const targetPos = shouldSnap ? this.snapPointToGrid(position) : { x: position.x, y: position.y };

    const oldPos = this.resolveComponentOrigin(comp, compPads);
    const oldAngle = comp?.placement?.angle ?? 0;
    const newAngle = rotationDeg ?? oldAngle;
    const deltaAngleDeg = newAngle - oldAngle;
    const deltaRad = (deltaAngleDeg * Math.PI) / 180;
    const cosA = Math.cos(deltaRad);
    const sinA = Math.sin(deltaRad);

    // Track old/new pad positions if attached track rubber-banding is enabled
    const moveTracks = options.moveAttachedTracks ?? this.rubberBandOnMove;
    const padMoves: Array<{
      oldCenter: [number, number];
      newCenter: [number, number];
      radius: number;
      pad: PadDefinition;
    }> = [];

    for (const pad of compPads) {
      const oldCenter: [number, number] = [pad.center[0], pad.center[1]];
      const rx = oldCenter[0] - oldPos.x;
      const ry = oldCenter[1] - oldPos.y;
      const nx = roundCoord(targetPos.x + rx * cosA - ry * sinA);
      const ny = roundCoord(targetPos.y + rx * sinA + ry * cosA);
      pad.center = [nx, ny];
      if (deltaAngleDeg !== 0) {
        pad.rotation = normalizeDeg((pad.rotation ?? 0) + deltaAngleDeg);
      }
      padMoves.push({
        oldCenter,
        newCenter: [nx, ny],
        radius: Math.max(pad.width, pad.height) / 2 + 0.05,
        pad,
      });
    }

    if (comp) {
      if (comp.placement) {
        comp.placement.x = targetPos.x;
        comp.placement.y = targetPos.y;
        comp.placement.angle = normalizeDeg(newAngle);
      } else {
        comp.placement = {
          footprint: null,
          layer: compPads[0]?.layer ?? this.activeLayer,
          x: targetPos.x,
          y: targetPos.y,
          angle: normalizeDeg(newAngle),
        };
      }
    }

    // Update fabPolygon in BOM if present
    const bomEntry = this.layout.bom?.[refdes];
    if (bomEntry?.fabPolygon) {
      bomEntry.fabPolygon = bomEntry.fabPolygon.map(([px, py]) => {
        const rx = px - oldPos.x;
        const ry = py - oldPos.y;
        return [roundCoord(targetPos.x + rx * cosA - ry * sinA), roundCoord(targetPos.y + rx * sinA + ry * cosA)] as [
          number,
          number,
        ];
      });
    }

    if (moveTracks && padMoves.length > 0) {
      for (const track of this.tracks) {
        for (const pm of padMoves) {
          if (!padMatchesLayer(pm.pad, track.layer)) continue;
          if (pm.pad.net && track.net && pm.pad.net !== track.net) continue;
          if (Math.hypot(track.start[0] - pm.oldCenter[0], track.start[1] - pm.oldCenter[1]) <= pm.radius) {
            track.start = [pm.newCenter[0], pm.newCenter[1]];
          }
          if (Math.hypot(track.end[0] - pm.oldCenter[0], track.end[1] - pm.oldCenter[1]) <= pm.radius) {
            track.end = [pm.newCenter[0], pm.newCenter[1]];
          }
        }
      }
      this.syncLayoutTraces();
    }

    const after = this.captureMemento();
    this.recordMutation(`Move ${refdes}`, before, after, options.coalesce ? `move:${refdes}` : undefined);
    return true;
  }

  rotateComponent(refdes: string, deltaDeg: number, options: RotateComponentOptions = {}): boolean {
    const comp = this.layout.netlist.components.find((c) => c.name === refdes);
    const compPads = this.layout.pads.filter((p) => p.component === refdes);
    if (!comp && compPads.length === 0) return false;

    const origin = this.resolveComponentOrigin(comp, compPads);
    const currentAngle = comp?.placement?.angle ?? 0;
    return this.moveComponent(refdes, origin, currentAngle + deltaDeg, {
      snap: false,
      ...(options.coalesce !== undefined ? { coalesce: options.coalesce } : {}),
    });
  }

  // ── Track & Via Editing ──

  addTrack(trackInput: PCBTrackInput): PCBTrack {
    const before = this.captureMemento();
    const track: PCBTrack = {
      id: trackInput.id ?? this.allocateTrackId(),
      start: toTuple(trackInput.start),
      end: toTuple(trackInput.end),
      width: trackInput.width,
      layer: trackInput.layer,
      net: trackInput.net,
      ...(trackInput.locked !== undefined ? { locked: trackInput.locked } : {}),
    };
    this.tracks.push(track);
    this.syncLayoutTraces();
    const after = this.captureMemento();
    this.recordMutation(`Add track ${track.id}`, before, after);
    return { ...track, start: [track.start[0], track.start[1]], end: [track.end[0], track.end[1]] };
  }

  removeTrack(id: string): boolean {
    const idx = this.tracks.findIndex((t) => t.id === id);
    if (idx === -1) return false;
    const before = this.captureMemento();
    this.tracks.splice(idx, 1);
    this.syncLayoutTraces();
    this.selection.trackIds = this.selection.trackIds.filter((tid) => tid !== id);
    const after = this.captureMemento();
    this.recordMutation(`Remove track ${id}`, before, after);
    return true;
  }

  lockTrack(id: string, locked = true): boolean {
    const track = this.tracks.find((t) => t.id === id);
    if (!track) return false;
    const before = this.captureMemento();
    track.locked = locked;
    const after = this.captureMemento();
    this.recordMutation(`${locked ? "Lock" : "Unlock"} track ${id}`, before, after);
    return true;
  }

  addVia(viaInput: PCBViaInput): PCBVia {
    const before = this.captureMemento();
    const via: PCBVia = {
      id: viaInput.id ?? this.allocateViaId(),
      center: toTuple(viaInput.center),
      drill: viaInput.drill,
      annularRing: viaInput.annularRing,
      net: viaInput.net,
      ...(viaInput.layers ? { layers: [viaInput.layers[0], viaInput.layers[1]] as [string, string] } : {}),
    };
    this.vias.push(via);
    this.syncLayoutVias();
    const after = this.captureMemento();
    this.recordMutation(`Add via ${via.id}`, before, after);
    return {
      ...via,
      center: [via.center[0], via.center[1]],
      ...(via.layers ? { layers: [via.layers[0], via.layers[1]] as [string, string] } : {}),
    };
  }

  removeVia(id: string): boolean {
    const idx = this.vias.findIndex((v) => v.id === id);
    if (idx === -1) return false;
    const before = this.captureMemento();
    this.vias.splice(idx, 1);
    this.syncLayoutVias();
    this.selection.viaIds = this.selection.viaIds.filter((vid) => vid !== id);
    const after = this.captureMemento();
    this.recordMutation(`Remove via ${id}`, before, after);
    return true;
  }

  // ── Interactive Routing ──

  startRoute(point: ECADPoint, netName: string, layer?: string): boolean {
    if (this.isRoutingActive) {
      this.cancelRoute();
    }

    const targetLayer = layer ?? this.activeLayer;
    this.activeLayer = targetLayer;
    this.activeRouteNet = netName;

    this.syncRouterGeometry();

    const startPt = this.resolveRoutePoint(point, targetLayer, netName);
    const started = this.router.startRoute(targetLayer, startPt, netName);
    if (!started) return false;

    this.isRoutingActive = true;
    this.routePreview = [{ ...startPt }];
    this.routeCollisions = [];
    this.lastRouteCursor = null;
    this.hasExplicitWaypoint = false;
    this.pendingRouteVias = [];

    this.emit("route-updated");
    this.emit("state-changed");
    return true;
  }

  updateRouteCursor(point: ECADPoint): ECADPoint[] {
    if (!this.isRoutingActive) return [];

    const cursorPt = this.resolveRoutePoint(point, this.router.getLayer(), this.activeRouteNet);
    this.lastRouteCursor = cursorPt;
    this.hasExplicitWaypoint = false;
    this.routePreview = this.router.updateRoute(cursorPt);
    this.routeCollisions = this.router.getCollisions();

    this.emit("route-updated");
    return this.routePreview.map((p) => ({ ...p }));
  }

  addRouteWaypoint(point: ECADPoint): void {
    if (!this.isRoutingActive) return;

    const pt = this.resolveRoutePoint(point, this.router.getLayer(), this.activeRouteNet);
    this.router.addWaypoint(pt);
    this.lastRouteCursor = pt;
    this.hasExplicitWaypoint = true;
    this.routePreview = this.router.updateRoute(pt);
    this.routeCollisions = this.router.getCollisions();
    this.emit("route-updated");
  }

  insertRouteVia(point: ECADPoint): PCBVia | null {
    if (!this.isRoutingActive) return null;

    const pt = this.resolveRoutePoint(point, this.router.getLayer(), this.activeRouteNet);
    const prevLayer = this.router.getLayer();
    this.router.insertVia(pt);
    const nextLayer = this.router.getLayer();
    this.activeLayer = nextLayer;
    this.lastRouteCursor = pt;
    this.hasExplicitWaypoint = true;

    const via: PCBVia = {
      id: this.allocateViaId(),
      center: [pt.x, pt.y],
      drill: this.routingRules.viaDrill,
      annularRing: this.routingRules.viaAnnularRing,
      layers: [prevLayer, nextLayer],
      net: this.activeRouteNet,
    };
    this.pendingRouteVias.push(via);
    this.routePreview = this.router.updateRoute(pt);
    this.emit("route-updated");
    return { ...via, center: [via.center[0], via.center[1]] };
  }

  commitRoute(): PCBTrack[] {
    if (!this.isRoutingActive) return [];

    const before = this.captureMemento();

    if (this.lastRouteCursor && !this.hasExplicitWaypoint) {
      this.router.addWaypoint(this.lastRouteCursor);
    }

    const committedTrace = this.router.commitRoute();
    if (!committedTrace || committedTrace.points.length < 2) {
      this.clearRoutingTransientState();
      this.emit("route-cancelled");
      this.emit("state-changed");
      return [];
    }

    // Apply any foreign trace shoves into controller's tracks
    const shoves = this.router.getLastShovedTraces();
    if (shoves.length > 0) {
      for (const delta of shoves) {
        const trackId = this.routerTraceIdMap[delta.traceIndex];
        if (!trackId) continue;
        const existingIdx = this.tracks.findIndex((t) => t.id === trackId);
        if (existingIdx === -1) continue;
        const existing = this.tracks[existingIdx]!;
        const replacementSegments = polylineToTracks(
          delta.afterPoints,
          existing.width,
          existing.layer,
          existing.net,
          existing.locked,
          () => this.allocateTrackId(),
          existing.id,
        );
        if (replacementSegments.length > 0) {
          this.tracks.splice(existingIdx, 1, ...replacementSegments);
        }
      }
    }

    const addedTracks = polylineToTracks(
      committedTrace.points,
      committedTrace.width,
      committedTrace.layer,
      committedTrace.netId || this.activeRouteNet,
      false,
      () => this.allocateTrackId(),
    );

    if (addedTracks.length === 0) {
      this.restoreMemento(before);
      this.clearRoutingTransientState();
      this.emit("route-cancelled");
      this.emit("state-changed");
      return [];
    }

    this.tracks.push(...addedTracks);
    if (this.pendingRouteVias.length > 0) {
      this.vias.push(...this.pendingRouteVias);
      this.syncLayoutVias();
    }
    this.syncLayoutTraces();

    this.clearRoutingTransientState();

    const after = this.captureMemento();
    this.recordMutation(`Route ${addedTracks[0]!.net || "net"}`, before, after, undefined, "route-committed");

    return addedTracks.map((t) => ({ ...t, start: [t.start[0], t.start[1]], end: [t.end[0], t.end[1]] }));
  }

  cancelRoute(): void {
    if (!this.isRoutingActive) return;
    this.router.cancelRoute();
    this.clearRoutingTransientState();
    this.emit("route-cancelled");
    this.emit("state-changed");
  }

  // ── Layout & ECO Netlist Updates ──

  updateLayout(layout: PCBLayout, label = "Update layout"): void {
    if (this.isRoutingActive) this.cancelRoute();
    const before = this.captureMemento();
    this.layout = cloneLayout(layout);
    this.rebuildTracksAndViasFromLayout();
    this.selection = emptySelection();
    const after = this.captureMemento();
    this.recordMutation(label, before, after);
  }

  applyEcoNetlistUpdate(netlist: NetlistGraph, options: EcoUpdateOptions = {}): void {
    if (this.isRoutingActive) this.cancelRoute();
    const before = this.captureMemento();

    const oldCompsByName = new Map<string, NetlistComponent>();
    for (const c of this.layout.netlist.components) {
      oldCompsByName.set(c.name, c);
    }

    const updatedComponents: NetlistComponent[] = netlist.components.map((incoming) => {
      const existing = oldCompsByName.get(incoming.name);
      return {
        name: incoming.name,
        pins: [...incoming.pins],
        placement: existing?.placement
          ? { ...existing.placement }
          : incoming.placement
            ? { ...incoming.placement }
            : null,
      };
    });

    const survivingComps = new Set(updatedComponents.map((c) => c.name));
    const survivingNets = new Set(netlist.nets.map((n) => n.id));

    // Re-map pin-to-net assignments from incoming netlist
    const pinToNet = new Map<string, string>();
    for (const net of netlist.nets) {
      for (const pin of net.pins) {
        pinToNet.set(`${pin.component}.${pin.localName}`, net.id);
        pinToNet.set(pin.name, net.id);
      }
    }

    const compPadCounters = new Map<string, number>();
    const compPinsMap = new Map<string, string[]>();
    for (const c of updatedComponents) {
      compPinsMap.set(c.name, c.pins);
    }

    const updatedPads: PadDefinition[] = [];
    for (const pad of this.layout.pads) {
      if (!survivingComps.has(pad.component)) continue;
      const idx = compPadCounters.get(pad.component) ?? 0;
      compPadCounters.set(pad.component, idx + 1);
      const pins = compPinsMap.get(pad.component);
      const localPin = pins?.[idx] ?? String(idx + 1);
      const mappedNet = pinToNet.get(`${pad.component}.${localPin}`) ?? (survivingNets.has(pad.net) ? pad.net : "");
      updatedPads.push({
        ...pad,
        center: [pad.center[0], pad.center[1]],
        net: mappedNet,
      });
    }

    if (options.removeOrphanTracks) {
      this.tracks = this.tracks.filter((t) => !t.net || survivingNets.has(t.net));
      this.vias = this.vias.filter((v) => !v.net || survivingNets.has(v.net));
    }

    this.layout = {
      ...this.layout,
      pads: updatedPads,
      netlist: {
        nets: netlist.nets.map((n) => ({
          id: n.id,
          pins: n.pins.map((p) => ({ ...p })),
        })),
        components: updatedComponents,
        totalPins: netlist.totalPins,
        totalConnections: netlist.totalConnections,
      },
    };
    this.syncLayoutTraces();
    this.syncLayoutVias();

    const after = this.captureMemento();
    this.recordMutation("Apply ECO netlist update", before, after);
  }

  // ── Live Analysis ──

  recomputeRatsnest(): RatsnestEdge[] {
    this.ratsnest = computeRatsnestMST(this.layout, this.tracks, this.vias);
    this.emit("ratsnest-updated");
    return this.getRatsnest();
  }

  runLiveDrc(): DRCViolation[] {
    const drcPads = buildDrcPads(this.layout);
    const expectedNets = buildExpectedNets(this.layout, drcPads);
    const result = runDRC({
      traces: this.tracks.map((t) => ({
        points: [
          { x: t.start[0], y: t.start[1] },
          { x: t.end[0], y: t.end[1] },
        ],
        width: t.width,
        layer: t.layer,
        netId: t.net,
        selected: this.selection.trackIds.includes(t.id),
      })),
      pads: drcPads,
      vias: this.vias.map((v) => ({
        center: { x: v.center[0], y: v.center[1] },
        outerRadius: v.drill / 2 + v.annularRing,
        drillRadius: v.drill / 2,
        netId: v.net,
        selected: this.selection.viaIds.includes(v.id),
      })),
      boardOutline: (this.layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y })),
      ...(this.layout.outline?.holes
        ? { outlineHoles: this.layout.outline.holes.map((h) => h.map(([x, y]) => ({ x, y }))) }
        : {}),
      ...(this.layout.keepouts
        ? {
            keepoutZones: this.layout.keepouts.map((k) => ({
              layer: k.layer,
              vertices: k.vertices.map(([x, y]) => ({ x, y })),
              ...(k.noTracks !== undefined ? { noTracks: k.noTracks } : {}),
              ...(k.noVias !== undefined ? { noVias: k.noVias } : {}),
            })),
          }
        : {}),
      rules: this.drcRules,
      expectedNets,
    });
    this.drcViolations = result.violations;
    this.emit("drc-updated");
    return this.getDrcViolations();
  }

  // ── Private Helpers ──

  private recomputeAnalysis(): void {
    this.ratsnest = computeRatsnestMST(this.layout, this.tracks, this.vias);
    const drcPads = buildDrcPads(this.layout);
    const expectedNets = buildExpectedNets(this.layout, drcPads);
    const result = runDRC({
      traces: this.tracks.map((t) => ({
        points: [
          { x: t.start[0], y: t.start[1] },
          { x: t.end[0], y: t.end[1] },
        ],
        width: t.width,
        layer: t.layer,
        netId: t.net,
        selected: this.selection.trackIds.includes(t.id),
      })),
      pads: drcPads,
      vias: this.vias.map((v) => ({
        center: { x: v.center[0], y: v.center[1] },
        outerRadius: v.drill / 2 + v.annularRing,
        drillRadius: v.drill / 2,
        netId: v.net,
        selected: this.selection.viaIds.includes(v.id),
      })),
      boardOutline: (this.layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y })),
      ...(this.layout.outline?.holes
        ? { outlineHoles: this.layout.outline.holes.map((h) => h.map(([x, y]) => ({ x, y }))) }
        : {}),
      ...(this.layout.keepouts
        ? {
            keepoutZones: this.layout.keepouts.map((k) => ({
              layer: k.layer,
              vertices: k.vertices.map(([x, y]) => ({ x, y })),
              ...(k.noTracks !== undefined ? { noTracks: k.noTracks } : {}),
              ...(k.noVias !== undefined ? { noVias: k.noVias } : {}),
            })),
          }
        : {}),
      rules: this.drcRules,
      expectedNets,
    });
    this.drcViolations = result.violations;
  }

  private recordMutation(
    label: string,
    before: DocumentMemento,
    after: DocumentMemento,
    coalesceKey?: string,
    primaryEvent: PcbEditorEventType = "layout-updated",
  ): void {
    if (this.transactionStack.length === 0) {
      this.pushCommand({
        id: this.allocateCmdId(),
        label,
        timestamp: Date.now(),
        ...(coalesceKey !== undefined ? { coalesceKey } : {}),
        before,
        after,
      });
    }
    this.recomputeAnalysis();
    this.version++;
    this.emit(primaryEvent);
    this.emit("ratsnest-updated");
    this.emit("drc-updated");
    this.emit("state-changed");
  }

  private pushCommand(cmd: PcbCommand): void {
    this.redoCommands = [];
    const top = this.undoCommands[this.undoCommands.length - 1];
    if (
      top &&
      cmd.coalesceKey &&
      top.coalesceKey === cmd.coalesceKey &&
      cmd.timestamp - top.timestamp <= this.coalesceWindowMs
    ) {
      top.after = cmd.after;
      top.timestamp = cmd.timestamp;
      return;
    }
    this.undoCommands.push(cmd);
  }

  private captureMemento(): DocumentMemento {
    return {
      layout: cloneLayout(this.layout),
      tracks: this.getTracks(),
      vias: this.getVias(),
      selection: cloneSelection(this.selection),
    };
  }

  private restoreMemento(m: DocumentMemento): void {
    this.layout = cloneLayout(m.layout);
    this.tracks = m.tracks.map((t) => ({
      ...t,
      start: [t.start[0], t.start[1]],
      end: [t.end[0], t.end[1]],
    }));
    this.vias = m.vias.map((v) => ({
      ...v,
      center: [v.center[0], v.center[1]],
      ...(v.layers ? { layers: [v.layers[0], v.layers[1]] as [string, string] } : {}),
    }));
    this.selection = cloneSelection(m.selection);
  }

  private rebuildTracksAndViasFromLayout(): void {
    this.tracks = this.layout.traces.map((t) => ({
      id: this.allocateTrackId(),
      start: [t.start[0], t.start[1]],
      end: [t.end[0], t.end[1]],
      width: t.width,
      layer: t.layer,
      net: t.net,
    }));
    this.vias = this.layout.vias.map((v) => ({
      id: this.allocateViaId(),
      center: [v.center[0], v.center[1]],
      drill: v.drill,
      annularRing: v.annularRing,
      net: v.net,
      ...(v.layers ? { layers: [v.layers[0], v.layers[1]] as [string, string] } : {}),
    }));
  }

  private syncLayoutTraces(): void {
    this.layout.traces = this.tracks.map((t) => ({
      start: [t.start[0], t.start[1]],
      end: [t.end[0], t.end[1]],
      width: t.width,
      layer: t.layer,
      net: t.net,
    }));
  }

  private syncLayoutVias(): void {
    this.layout.vias = this.vias.map((v) => ({
      center: [v.center[0], v.center[1]],
      drill: v.drill,
      annularRing: v.annularRing,
      net: v.net,
      ...(v.layers ? { layers: [v.layers[0], v.layers[1]] as [string, string] } : {}),
    }));
  }

  private syncRouterGeometry(): void {
    const drcPads = buildDrcPads(this.layout);
    const renderPads: RenderPad[] = drcPads.map((p) => ({
      center: { ...p.center },
      width: p.width,
      height: p.height,
      shape: p.shape,
      layer: p.layer,
      netId: p.netId,
      component: p.component,
      pinName: p.pinName,
      selected: false,
    }));

    const renderTraces: RenderTrace[] = [];
    this.routerTraceIdMap = [];
    const lockedSet = new Set<number>();

    for (const t of this.tracks) {
      const idx = renderTraces.length;
      this.routerTraceIdMap.push(t.id);
      if (t.locked) lockedSet.add(idx);
      const rt: RenderTrace & { locked?: boolean | undefined } = {
        points: [
          { x: t.start[0], y: t.start[1] },
          { x: t.end[0], y: t.end[1] },
        ],
        width: t.width,
        layer: t.layer,
        netId: t.net,
        selected: this.selection.trackIds.includes(t.id),
        ...(t.locked !== undefined ? { locked: t.locked } : {}),
      };
      renderTraces.push(rt);
    }

    const renderVias: RenderVia[] = this.vias.map((v) => ({
      center: { x: v.center[0], y: v.center[1] },
      outerRadius: v.drill / 2 + v.annularRing,
      drillRadius: v.drill / 2,
      netId: v.net,
      selected: this.selection.viaIds.includes(v.id),
    }));

    this.router.setPads(renderPads);
    this.router.setTraces(renderTraces);
    this.router.setVias(renderVias);
    this.router.setLockedTraces(lockedSet);
    this.router.setRules(this.routingRules);
  }

  private resolveRoutePoint(pt: ECADPoint, layer: string, netName: string): ECADPoint {
    // Prefer snapping to a pad center within snapDistance if present
    const snapDist = this.routingRules.snapDistance;
    for (const pad of this.layout.pads) {
      if (!padMatchesLayer(pad, layer)) continue;
      if (netName && pad.net && pad.net !== netName) continue;
      if (Math.hypot(pt.x - pad.center[0], pt.y - pad.center[1]) <= snapDist) {
        return { x: pad.center[0], y: pad.center[1] };
      }
    }
    return this.snapToGrid ? this.snapPointToGrid(pt) : { x: pt.x, y: pt.y };
  }

  private snapPointToGrid(pt: ECADPoint): ECADPoint {
    if (this.gridMm <= 0) return { x: pt.x, y: pt.y };
    return {
      x: roundCoord(Math.round(pt.x / this.gridMm) * this.gridMm),
      y: roundCoord(Math.round(pt.y / this.gridMm) * this.gridMm),
    };
  }

  private resolveComponentOrigin(comp: NetlistComponent | undefined, pads: readonly PadDefinition[]): ECADPoint {
    if (comp?.placement) {
      return { x: comp.placement.x, y: comp.placement.y };
    }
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

  private clearRoutingTransientState(): void {
    this.isRoutingActive = false;
    this.activeRouteNet = "";
    this.routePreview = [];
    this.routeCollisions = [];
    this.lastRouteCursor = null;
    this.hasExplicitWaypoint = false;
    this.pendingRouteVias = [];
    this.routerTraceIdMap = [];
  }

  private allocateTrackId(): string {
    return `trk_${this.nextTrackSeq++}`;
  }

  private allocateViaId(): string {
    return `via_${this.nextViaSeq++}`;
  }

  private allocateCmdId(): string {
    return `cmd_${this.nextCmdSeq++}`;
  }

  private emit(type: PcbEditorEventType): void {
    if (this.listeners.size === 0) return;
    const snapshotState = this.getState();
    const event: PcbEditorEvent = { type, state: snapshotState };
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

// ── Prim's MST Ratsnest Computation (with connected-cluster exclusion) ──

interface IndexedPadNode {
  label: string;
  pos: ECADPoint;
  pad: PadDefinition | null;
}

/**
 * Computes ratsnest edges per net using Prim's MST over disconnected copper clusters.
 * Pads already bridged by copper tracks/vias on the same net belong to the same
 * cluster and emit zero ratsnest edges between them.
 */
function computeRatsnestMST(layout: PCBLayout, tracks: readonly PCBTrack[], vias: readonly PCBVia[]): RatsnestEdge[] {
  const edges: RatsnestEdge[] = [];
  const drcPads = buildDrcPads(layout);

  // Collect all unique net names from netlist and pads
  const netNames = new Set<string>();
  for (const net of layout.netlist.nets) {
    if (net.id) netNames.add(net.id);
  }
  for (const pad of layout.pads) {
    if (pad.net) netNames.add(pad.net);
  }

  const compPositions = new Map<string, ECADPoint>();
  for (const comp of layout.netlist.components) {
    if (comp.placement) {
      compPositions.set(comp.name, { x: comp.placement.x, y: comp.placement.y });
    }
  }

  const tol = 0.02;

  for (const netName of netNames) {
    const padNodes: IndexedPadNode[] = [];

    for (let i = 0; i < layout.pads.length; i++) {
      const pad = layout.pads[i]!;
      if (pad.net !== netName) continue;
      const drcPad = drcPads[i]!;
      padNodes.push({
        label: `${pad.component}.${drcPad.pinName}`,
        pos: { x: pad.center[0], y: pad.center[1] },
        pad,
      });
    }

    // Fallback to netlist pin placement if no pads exist for pins on this net
    const netEntry = layout.netlist.nets.find((n) => n.id === netName);
    if (netEntry) {
      for (const pin of netEntry.pins) {
        const alreadyHasPad = padNodes.some(
          (pn) =>
            pn.pad?.component === pin.component &&
            (pn.label === pin.name || pn.label === `${pin.component}.${pin.localName}`),
        );
        if (!alreadyHasPad && !layout.pads.some((p) => p.component === pin.component && p.net === netName)) {
          const cPos = compPositions.get(pin.component);
          if (cPos) {
            padNodes.push({
              label: pin.name,
              pos: { ...cPos },
              pad: null,
            });
          }
        }
      }
    }

    if (padNodes.length < 2) continue;

    const netTracks = tracks.filter((t) => t.net === netName);
    const netVias = vias.filter((v) => v.net === netName);

    const padCount = padNodes.length;
    const trackOffset = padCount;
    const viaOffset = padCount + netTracks.length;
    const totalNodes = padCount + netTracks.length + netVias.length;

    const uf = new UnionFind(totalNodes);

    // Pad <-> Track connectivity
    for (let pi = 0; pi < padCount; pi++) {
      const pNode = padNodes[pi]!;
      const pad = pNode.pad;
      if (!pad) continue;
      const padReach = Math.max(pad.width, pad.height) / 2;
      for (let ti = 0; ti < netTracks.length; ti++) {
        const trk = netTracks[ti]!;
        if (!padMatchesLayer(pad, trk.layer)) continue;
        const d = pointToSegmentDist(pNode.pos, tupleToPoint(trk.start), tupleToPoint(trk.end));
        if (d <= padReach + trk.width / 2 + tol) {
          uf.union(pi, trackOffset + ti);
        }
      }
    }

    // Track <-> Track connectivity
    for (let ti = 0; ti < netTracks.length; ti++) {
      const t1 = netTracks[ti]!;
      const a1 = tupleToPoint(t1.start);
      const a2 = tupleToPoint(t1.end);
      for (let tj = ti + 1; tj < netTracks.length; tj++) {
        const t2 = netTracks[tj]!;
        if (t1.layer !== t2.layer) continue;
        const d = segmentToSegmentDist(a1, a2, tupleToPoint(t2.start), tupleToPoint(t2.end));
        if (d <= t1.width / 2 + t2.width / 2 + tol) {
          uf.union(trackOffset + ti, trackOffset + tj);
        }
      }
    }

    // Via <-> Track and Via <-> Pad connectivity
    for (let vi = 0; vi < netVias.length; vi++) {
      const via = netVias[vi]!;
      const vPos = tupleToPoint(via.center);
      const vRadius = via.drill / 2 + via.annularRing;
      for (let ti = 0; ti < netTracks.length; ti++) {
        const trk = netTracks[ti]!;
        if (via.layers && !via.layers.includes(trk.layer)) continue;
        const d = pointToSegmentDist(vPos, tupleToPoint(trk.start), tupleToPoint(trk.end));
        if (d <= vRadius + trk.width / 2 + tol) {
          uf.union(viaOffset + vi, trackOffset + ti);
        }
      }
      for (let pi = 0; pi < padCount; pi++) {
        const pNode = padNodes[pi]!;
        const pad = pNode.pad;
        if (!pad) continue;
        if (via.layers && !via.layers.some((l) => padMatchesLayer(pad, l))) continue;
        const d = Math.hypot(vPos.x - pNode.pos.x, vPos.y - pNode.pos.y);
        if (d <= vRadius + Math.max(pad.width, pad.height) / 2 + tol) {
          uf.union(viaOffset + vi, pi);
        }
      }
    }

    // Group pads into connected clusters
    const clustersMap = new Map<number, IndexedPadNode[]>();
    for (let pi = 0; pi < padCount; pi++) {
      const root = uf.find(pi);
      let group = clustersMap.get(root);
      if (!group) {
        group = [];
        clustersMap.set(root, group);
      }
      group.push(padNodes[pi]!);
    }

    const clusters = Array.from(clustersMap.values());
    if (clusters.length < 2) continue;

    // Prim's MST across clusters
    const connected = new Set<number>([0]);
    const remaining = new Set<number>();
    for (let i = 1; i < clusters.length; i++) remaining.add(i);

    while (remaining.size > 0) {
      let bestDist = Infinity;
      let bestToCluster = -1;
      let bestFromPad: IndexedPadNode | null = null;
      let bestToPad: IndexedPadNode | null = null;

      for (const cFrom of connected) {
        const padsA = clusters[cFrom]!;
        for (const cTo of remaining) {
          const padsB = clusters[cTo]!;
          for (const pa of padsA) {
            for (const pb of padsB) {
              const d = Math.hypot(pa.pos.x - pb.pos.x, pa.pos.y - pb.pos.y);
              if (d < bestDist) {
                bestDist = d;
                bestToCluster = cTo;
                bestFromPad = pa;
                bestToPad = pb;
              }
            }
          }
        }
      }

      if (bestToCluster === -1 || !bestFromPad || !bestToPad) break;
      edges.push({
        netName,
        from: { ...bestFromPad.pos },
        to: { ...bestToPad.pos },
        fromPad: bestFromPad.label,
        toPad: bestToPad.label,
        lengthMm: bestDist,
      });
      connected.add(bestToCluster);
      remaining.delete(bestToCluster);
    }
  }

  return edges;
}

// ── Geometry & Layout Cloning Utilities ──

class UnionFind {
  private parent: Int32Array;
  private rank: Uint8Array;

  constructor(size: number) {
    this.parent = new Int32Array(size);
    this.rank = new Uint8Array(size);
    for (let i = 0; i < size; i++) this.parent[i] = i;
  }

  find(x: number): number {
    let root = x;
    while (this.parent[root]! !== root) {
      root = this.parent[root]!;
    }
    let cur = x;
    while (cur !== root) {
      const next = this.parent[cur]!;
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    const rka = this.rank[ra]!;
    const rkb = this.rank[rb]!;
    if (rka < rkb) {
      this.parent[ra] = rb;
    } else if (rka > rkb) {
      this.parent[rb] = ra;
    } else {
      this.parent[rb] = ra;
      this.rank[ra] = rka + 1;
    }
  }
}

function buildDrcPads(layout: PCBLayout): DRCPad[] {
  const compPins = new Map<string, string[]>();
  for (const c of layout.netlist.components) {
    compPins.set(c.name, c.pins);
  }
  const usedNetPins = new Set<string>();
  const compCounters = new Map<string, number>();

  return layout.pads.map((p) => {
    const idx = compCounters.get(p.component) ?? 0;
    compCounters.set(p.component, idx + 1);

    let pinName: string | undefined;
    if (p.net) {
      const net = layout.netlist.nets.find((n) => n.id === p.net);
      if (net) {
        const match = net.pins.find((pin) => {
          const key = `${pin.component}.${pin.localName}`;
          return pin.component === p.component && !usedNetPins.has(key);
        });
        if (match) {
          pinName = match.localName;
          usedNetPins.add(`${match.component}.${match.localName}`);
        }
      }
    }
    if (!pinName) {
      pinName = compPins.get(p.component)?.[idx] ?? String(idx + 1);
    }

    return {
      center: { x: p.center[0], y: p.center[1] },
      width: p.width,
      height: p.height,
      shape: p.shape,
      layer: p.layer,
      ...(p.layers ? { layers: [...p.layers] } : {}),
      ...(p.plated !== undefined ? { plated: p.plated } : {}),
      netId: p.net,
      component: p.component,
      pinName,
      selected: false,
    };
  });
}

function buildExpectedNets(layout: PCBLayout, drcPads: readonly DRCPad[]): Map<string, string[]> {
  const expected = new Map<string, string[]>();
  for (const net of layout.netlist.nets) {
    if (!net.id || net.pins.length < 2) continue;
    expected.set(
      net.id,
      net.pins.map((p) => p.name),
    );
  }
  // Also include pads grouped by net if netlist omitted explicit pin entries
  const padsByNet = new Map<string, string[]>();
  for (const pad of drcPads) {
    if (!pad.netId) continue;
    let list = padsByNet.get(pad.netId);
    if (!list) {
      list = [];
      padsByNet.set(pad.netId, list);
    }
    list.push(`${pad.component}.${pad.pinName}`);
  }
  for (const [netId, padKeys] of padsByNet) {
    if (!expected.has(netId) && padKeys.length >= 2) {
      expected.set(netId, padKeys);
    }
  }
  return expected;
}

function polylineToTracks(
  points: readonly Point2D[],
  width: number,
  layer: string,
  net: string,
  locked: boolean | undefined,
  allocId: () => string,
  firstId?: string,
): PCBTrack[] {
  const out: PCBTrack[] = [];
  let usedFirst = false;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    if (Math.hypot(b.x - a.x, b.y - a.y) <= 1e-6) continue;
    const id = !usedFirst && firstId ? firstId : allocId();
    usedFirst = true;
    out.push({
      id,
      start: [roundCoord(a.x), roundCoord(a.y)],
      end: [roundCoord(b.x), roundCoord(b.y)],
      width,
      layer,
      net,
      ...(locked !== undefined ? { locked } : {}),
    });
  }
  return out;
}

function padMatchesLayer(pad: PadDefinition, layer: string): boolean {
  if (pad.drill > 0) return true;
  if (pad.layer === layer) return true;
  if (pad.layers && (pad.layers.includes(layer) || pad.layers.includes("*.Cu"))) return true;
  return false;
}

function toTuple(pt: [number, number] | ECADPoint): [number, number] {
  return Array.isArray(pt) ? [pt[0], pt[1]] : [pt.x, pt.y];
}

function tupleToPoint(t: readonly [number, number]): ECADPoint {
  return { x: t[0], y: t[1] };
}

function roundCoord(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

function normalizeDeg(deg: number): number {
  const mod = deg % 360;
  return mod < 0 ? mod + 360 : mod;
}

function emptySelection(): PcbSelection {
  return { components: [], trackIds: [], viaIds: [], pads: [] };
}

function cloneSelection(s: PcbSelection): PcbSelection {
  return {
    components: [...s.components],
    trackIds: [...s.trackIds],
    viaIds: [...s.viaIds],
    pads: [...s.pads],
  };
}

function cloneOutline(outline: BoardOutline | null): BoardOutline | null {
  if (!outline) return null;
  return {
    vertices: outline.vertices.map(([x, y]) => [x, y] as [number, number]),
    ...(outline.holes ? { holes: outline.holes.map((h) => h.map(([x, y]) => [x, y] as [number, number])) } : {}),
  };
}

function cloneBom(bom: Record<string, BomEntry> | undefined): Record<string, BomEntry> | undefined {
  if (!bom) return undefined;
  const out: Record<string, BomEntry> = {};
  for (const [k, v] of Object.entries(bom)) {
    out[k] = {
      ...v,
      ...(v.bodySizeMm ? { bodySizeMm: [v.bodySizeMm[0], v.bodySizeMm[1]] as [number, number] } : {}),
      ...(v.fabPolygon ? { fabPolygon: v.fabPolygon.map(([x, y]) => [x, y] as [number, number]) } : {}),
      ...(v.models3d
        ? {
            models3d: v.models3d.map((m) => ({
              path: m.path,
              offsetMm: [m.offsetMm[0], m.offsetMm[1], m.offsetMm[2]],
              scale: [m.scale[0], m.scale[1], m.scale[2]],
              rotateDeg: [m.rotateDeg[0], m.rotateDeg[1], m.rotateDeg[2]],
            })),
          }
        : {}),
    };
  }
  return out;
}

function cloneLayout(layout: PCBLayout): PCBLayout {
  const clonedBom = cloneBom(layout.bom);
  return {
    traces: layout.traces.map((t) => ({
      ...t,
      start: [t.start[0], t.start[1]],
      end: [t.end[0], t.end[1]],
    })),
    pads: layout.pads.map((p) => ({
      ...p,
      center: [p.center[0], p.center[1]],
      ...(p.layers ? { layers: [...p.layers] } : {}),
    })),
    vias: layout.vias.map((v) => ({
      ...v,
      center: [v.center[0], v.center[1]],
      ...(v.layers ? { layers: [v.layers[0], v.layers[1]] as [string, string] } : {}),
    })),
    outline: cloneOutline(layout.outline),
    netlist: {
      nets: layout.netlist.nets.map((n) => ({
        id: n.id,
        pins: n.pins.map((p) => ({ ...p })),
      })),
      components: layout.netlist.components.map((c) => ({
        name: c.name,
        pins: [...c.pins],
        placement: c.placement ? { ...c.placement } : null,
      })),
      totalPins: layout.netlist.totalPins,
      totalConnections: layout.netlist.totalConnections,
    },
    ...(layout.stackup ? { stackup: layout.stackup.map((s) => ({ ...s })) } : {}),
    ...(layout.arcs
      ? {
          arcs: layout.arcs.map((a) => ({
            ...a,
            start: [a.start[0], a.start[1]],
            mid: [a.mid[0], a.mid[1]],
            end: [a.end[0], a.end[1]],
          })),
        }
      : {}),
    ...(layout.zones
      ? {
          zones: layout.zones.map((z) => ({
            ...z,
            vertices: z.vertices.map(([x, y]) => [x, y] as [number, number]),
            ...(z.filledPolygons
              ? { filledPolygons: z.filledPolygons.map((poly) => poly.map(([x, y]) => [x, y] as [number, number])) }
              : {}),
          })),
        }
      : {}),
    ...(layout.keepouts
      ? {
          keepouts: layout.keepouts.map((k) => ({
            ...k,
            vertices: k.vertices.map(([x, y]) => [x, y] as [number, number]),
          })),
        }
      : {}),
    ...(clonedBom ? { bom: clonedBom } : {}),
    ...(layout.graphicLines
      ? {
          graphicLines: layout.graphicLines.map((g) => ({
            ...g,
            start: [g.start[0], g.start[1]],
            end: [g.end[0], g.end[1]],
          })),
        }
      : {}),
    ...(layout.graphicPolys
      ? {
          graphicPolys: layout.graphicPolys.map((g) => ({
            ...g,
            vertices: g.vertices.map(([x, y]) => [x, y] as [number, number]),
          })),
        }
      : {}),
    ...(layout.graphicTexts
      ? {
          graphicTexts: layout.graphicTexts.map((g) => ({
            ...g,
            at: [g.at[0], g.at[1]],
          })),
        }
      : {}),
    ...(layout.negativePlaneLayers ? { negativePlaneLayers: [...layout.negativePlaneLayers] } : {}),
    ...(layout.gerberX2 !== undefined ? { gerberX2: layout.gerberX2 } : {}),
  };
}

function pointToSegmentDist(p: ECADPoint, a: ECADPoint, b: ECADPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function segmentToSegmentDist(a1: ECADPoint, a2: ECADPoint, b1: ECADPoint, b2: ECADPoint): number {
  const ccw = (p1: ECADPoint, p2: ECADPoint, p3: ECADPoint) =>
    (p3.y - p1.y) * (p2.x - p1.x) - (p2.y - p1.y) * (p3.x - p1.x);
  const d1 = ccw(b1, b2, a1);
  const d2 = ccw(b1, b2, a2);
  const d3 = ccw(a1, a2, b1);
  const d4 = ccw(a1, a2, b2);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return 0;
  }
  return Math.min(
    pointToSegmentDist(a1, b1, b2),
    pointToSegmentDist(a2, b1, b2),
    pointToSegmentDist(b1, a1, a2),
    pointToSegmentDist(b2, a1, a2),
  );
}
