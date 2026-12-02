// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Universal Polyglot VR-Native Spatial Authoring Protocol & Host.
 *
 * Unifies PCBs, schematic/block diagrams (Modelica, SysML v2, SPICE, etc.),
 * and 3D CAD/robotics assemblies (OpenSCAD, URDF, STEP, USD) behind a single
 * capability-driven `SpatialAuthoringAdapter` contract.
 */

import type { GizmoCommitPayload } from "@modelscript/cad-viewer";
import type { DiagramEditAction } from "@modelscript/diagram/protocol";
import type { VrDiagramEdgeLike, VrDiagramNodeLike } from "./board-painter.js";

// ── Core Protocol Types ───────────────────────────────────────────────────────

export type SpatialMoveConstraint = "free-3d" | "plane-xz" | "joint-axis" | "none";
export type SpatialRotateConstraint = "free-3d" | "yaw-only" | "step-90" | "none";

export interface SpatialAuthoringCapabilities {
  move: SpatialMoveConstraint;
  rotate: SpatialRotateConstraint;
  connectPorts: boolean;
  instantiateFromLibrary: boolean;
  editParameters: boolean;
  liveValidation: boolean;
}

export interface SpatialParameterSpec {
  key: string;
  label: string;
  value: string | number | boolean;
  unit?: string | undefined;
  kind: "number" | "string" | "boolean" | "enum";
  step?: number | undefined;
  options?: readonly string[] | undefined;
}

export interface SpatialEntity3D {
  id: string;
  label: string;
  kind: string;
  position: [number, number, number];
  rotationDeg: [number, number, number];
  scale?: [number, number, number] | undefined;
  selected?: boolean | undefined;
  parameters?: SpatialParameterSpec[] | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface SpatialPort3D {
  entityId: string;
  portId: string;
  label: string;
  domain: string;
  position: [number, number, number];
  direction?: "in" | "out" | "inout" | undefined;
  compatibleDomains?: readonly string[] | undefined;
}

export interface SpatialConstraint3D {
  id: string;
  kind: string;
  fromWorld: [number, number, number];
  toWorld: [number, number, number];
  label?: string | undefined;
  lengthMetric?: number | undefined;
  color?: string | undefined;
}

export interface SpatialDiagnosticPin3D {
  id: string;
  severity: "error" | "warning" | "info";
  title: string;
  detail: string;
  position: [number, number, number];
  entityId?: string | undefined;
  color: string;
}

export interface SpatialPoseDelta {
  deltaPosition?: [number, number, number] | undefined;
  absolutePosition?: [number, number, number] | undefined;
  deltaRotationDeg?: [number, number, number] | undefined;
  absoluteRotationDeg?: [number, number, number] | undefined;
}

export interface SpatialValidationSnapshot {
  version: number;
  selectedEntityId: string | null;
  entityCount: number;
  constraintCount: number;
  diagnosticCount: number;
  errorCount: number;
  warningCount: number;
  canUndo: boolean;
  canRedo: boolean;
  summaryText: string;
  diagnostics: SpatialDiagnosticPin3D[];
}

export interface SpatialSourceDiffPayload {
  changed: boolean;
  summary: string;
  nextSource?: string | undefined;
  diagramActions?: DiagramEditAction[] | undefined;
  gizmoCommit?: GizmoCommitPayload | undefined;
  validation: SpatialValidationSnapshot;
}

export interface SpatialPortRef {
  entityId: string;
  portId: string;
}

export interface SpatialAuthoringAdapter {
  readonly languageId: string;
  readonly displayName: string;
  readonly capabilities: SpatialAuthoringCapabilities;

  listEntities(): SpatialEntity3D[];
  listPorts(entityId: string): SpatialPort3D[];
  listConstraints(): SpatialConstraint3D[];
  getValidationSnapshot(): SpatialValidationSnapshot;

  selectEntity(entityId: string | null): SpatialValidationSnapshot;
  beginTransaction(label: string): void;
  applyTransform(entityId: string, delta: SpatialPoseDelta): SpatialValidationSnapshot;
  connect(from: SpatialPortRef, to: SpatialPortRef, kind?: string): SpatialSourceDiffPayload;
  spawnEntity(catalogItemId: string, worldPos: readonly [number, number, number]): SpatialSourceDiffPayload;
  setParameter(entityId: string, key: string, value: string | number | boolean): SpatialSourceDiffPayload;
  commitTransaction(): SpatialSourceDiffPayload;
  rollbackTransaction(): SpatialValidationSnapshot;
  undo(): SpatialSourceDiffPayload;
  redo(): SpatialSourceDiffPayload;
}

// ── Reactive Host Controller ──────────────────────────────────────────────────

export interface SpatialPatternItem {
  catalogItemId: string;
  offsetWorld: [number, number, number];
  rotationDeg: [number, number, number];
  parameters?: Record<string, string | number | boolean> | undefined;
}

export interface SpatialPatternTemplate {
  id: string;
  label: string;
  languageId: string;
  items: SpatialPatternItem[];
}

export interface SpatialHostState {
  languageId: string;
  displayName: string;
  capabilities: SpatialAuthoringCapabilities;
  isGrabbing: boolean;
  grabbedEntityId: string | null;
  capturedPatternLabel: string | null;
  focusedDiagnosticIndex: number;
  focusedDiagnostic: SpatialDiagnosticPin3D | null;
  entities: SpatialEntity3D[];
  constraints: SpatialConstraint3D[];
  validation: SpatialValidationSnapshot;
  lastDiff: SpatialSourceDiffPayload | null;
}

export type SpatialHostListener = (state: SpatialHostState) => void;

function constrainDeltaByMoveMode(
  dx: number,
  dy: number,
  dz: number,
  mode: SpatialMoveConstraint,
): [number, number, number] {
  switch (mode) {
    case "plane-xz":
      return [dx, 0, dz];
    case "joint-axis":
      return [0, dy, 0];
    case "none":
      return [0, 0, 0];
    case "free-3d":
    default:
      return [dx, dy, dz];
  }
}

export function areSpatialPortsCompatible(from: SpatialPort3D, to: SpatialPort3D): boolean {
  if (from.entityId === to.entityId && from.portId === to.portId) return false;
  if (from.domain === "generic" || to.domain === "generic") return true;
  if (from.domain === to.domain) return true;
  if (from.compatibleDomains?.includes(to.domain)) return true;
  if (to.compatibleDomains?.includes(from.domain)) return true;
  return false;
}

/**
 * Reactive controller wrapping any `SpatialAuthoringAdapter` for VR Rotunda and
 * 3D Workbench HUDs, enforcing capability constraints and transaction safety.
 */
export class SpatialAuthoringHost {
  private readonly adapter: SpatialAuthoringAdapter;
  private readonly listeners = new Set<SpatialHostListener>();

  private activeGrab: {
    entityId: string;
    startWorld: [number, number, number];
    initialPos: [number, number, number];
  } | null = null;
  private capturedPattern: SpatialPatternTemplate | null = null;
  private patternSeq = 1;
  private focusedDiagnosticIndex = -1;
  private lastDiff: SpatialSourceDiffPayload | null = null;

  constructor(adapter: SpatialAuthoringAdapter) {
    this.adapter = adapter;
  }

  getAdapter(): SpatialAuthoringAdapter {
    return this.adapter;
  }

  getLastDiff(): SpatialSourceDiffPayload | null {
    return this.lastDiff;
  }

  getCapturedPattern(): SpatialPatternTemplate | null {
    return this.capturedPattern;
  }

  subscribe(listener: SpatialHostListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getState(): SpatialHostState {
    const validation = this.adapter.getValidationSnapshot();
    const diagCount = validation.diagnostics.length;
    const focusedDiag =
      this.focusedDiagnosticIndex >= 0 && diagCount > 0
        ? (validation.diagnostics[this.focusedDiagnosticIndex % diagCount] ?? null)
        : null;
    return {
      languageId: this.adapter.languageId,
      displayName: this.adapter.displayName,
      capabilities: { ...this.adapter.capabilities },
      isGrabbing: this.activeGrab !== null,
      grabbedEntityId: this.activeGrab?.entityId ?? null,
      capturedPatternLabel: this.capturedPattern?.label ?? null,
      focusedDiagnosticIndex: this.focusedDiagnosticIndex,
      focusedDiagnostic: focusedDiag,
      entities: this.adapter.listEntities(),
      constraints: this.adapter.listConstraints(),
      validation,
      lastDiff: this.lastDiff,
    };
  }

  private emit(): SpatialHostState {
    const snap = this.getState();
    for (const listener of this.listeners) {
      listener(snap);
    }
    return snap;
  }

  selectEntity(entityId: string | null): SpatialHostState {
    this.adapter.selectEntity(entityId);
    return this.emit();
  }

  beginGrab(entityId: string, startWorldPos: readonly [number, number, number]): SpatialHostState {
    if (this.adapter.capabilities.move === "none") {
      return this.emit();
    }
    if (this.activeGrab) {
      this.commitGrab();
    }
    const target = this.adapter.listEntities().find((e) => e.id === entityId);
    if (!target) {
      return this.emit();
    }
    this.adapter.selectEntity(entityId);
    this.adapter.beginTransaction(`Move ${entityId}`);
    this.activeGrab = {
      entityId,
      startWorld: [startWorldPos[0], startWorldPos[1], startWorldPos[2]],
      initialPos: [target.position[0], target.position[1], target.position[2]],
    };
    return this.emit();
  }

  updateGrab(currentWorldPos: readonly [number, number, number]): SpatialHostState {
    if (!this.activeGrab) {
      return this.emit();
    }
    const [dx, dy, dz] = constrainDeltaByMoveMode(
      currentWorldPos[0] - this.activeGrab.startWorld[0],
      currentWorldPos[1] - this.activeGrab.startWorld[1],
      currentWorldPos[2] - this.activeGrab.startWorld[2],
      this.adapter.capabilities.move,
    );
    const nextPos: [number, number, number] = [
      this.activeGrab.initialPos[0] + dx,
      this.activeGrab.initialPos[1] + dy,
      this.activeGrab.initialPos[2] + dz,
    ];
    this.adapter.applyTransform(this.activeGrab.entityId, {
      absolutePosition: nextPos,
    });
    return this.emit();
  }

  commitGrab(): SpatialSourceDiffPayload | null {
    if (!this.activeGrab) return null;
    this.activeGrab = null;
    const diff = this.adapter.commitTransaction();
    this.lastDiff = diff;
    this.emit();
    return diff;
  }

  cancelGrab(): SpatialHostState {
    if (!this.activeGrab) return this.emit();
    this.activeGrab = null;
    this.adapter.rollbackTransaction();
    return this.emit();
  }

  nudgeSelected(dx: number, dy: number, dz: number): SpatialSourceDiffPayload | null {
    if (this.adapter.capabilities.move === "none") return null;
    const selectedId = this.adapter.getValidationSnapshot().selectedEntityId;
    if (!selectedId) return null;
    const [cdx, cdy, cdz] = constrainDeltaByMoveMode(dx, dy, dz, this.adapter.capabilities.move);
    if (cdx === 0 && cdy === 0 && cdz === 0) return null;
    this.adapter.beginTransaction(`Nudge ${selectedId}`);
    this.adapter.applyTransform(selectedId, { deltaPosition: [cdx, cdy, cdz] });
    const diff = this.adapter.commitTransaction();
    this.lastDiff = diff;
    this.emit();
    return diff;
  }

  rotateSelected(deltaDeg = 90): SpatialSourceDiffPayload | null {
    const mode = this.adapter.capabilities.rotate;
    if (mode === "none") return null;
    const selectedId = this.adapter.getValidationSnapshot().selectedEntityId;
    if (!selectedId) return null;
    const stepDeg = mode === "step-90" ? Math.round(deltaDeg / 90) * 90 || 90 : deltaDeg;
    this.adapter.beginTransaction(`Rotate ${selectedId}`);
    this.adapter.applyTransform(selectedId, {
      deltaRotationDeg: [0, stepDeg, 0],
    });
    const diff = this.adapter.commitTransaction();
    this.lastDiff = diff;
    this.emit();
    return diff;
  }

  connectPorts(from: SpatialPortRef, to: SpatialPortRef, kind?: string): SpatialSourceDiffPayload {
    if (!this.adapter.capabilities.connectPorts) {
      return {
        changed: false,
        summary: `Port connection is not supported in ${this.adapter.displayName}.`,
        validation: this.adapter.getValidationSnapshot(),
      };
    }
    const fromPort = this.adapter.listPorts(from.entityId).find((p) => p.portId === from.portId);
    const toPort = this.adapter.listPorts(to.entityId).find((p) => p.portId === to.portId);
    if (fromPort && toPort && !areSpatialPortsCompatible(fromPort, toPort)) {
      return {
        changed: false,
        summary: `Incompatible domains: '${fromPort.domain}' cannot connect to '${toPort.domain}'.`,
        validation: this.adapter.getValidationSnapshot(),
      };
    }
    const diff = this.adapter.connect(from, to, kind);
    this.lastDiff = diff;
    this.emit();
    return diff;
  }

  spawnFromCatalog(catalogItemId: string, worldPos: readonly [number, number, number]): SpatialSourceDiffPayload {
    if (!this.adapter.capabilities.instantiateFromLibrary) {
      return {
        changed: false,
        summary: `Library instantiation is not supported in ${this.adapter.displayName}.`,
        validation: this.adapter.getValidationSnapshot(),
      };
    }
    const diff = this.adapter.spawnEntity(catalogItemId, worldPos);
    this.lastDiff = diff;
    this.emit();
    return diff;
  }

  capturePattern(entityIds?: readonly string[], label?: string): SpatialPatternTemplate | null {
    const entities = this.adapter.listEntities();
    const selectedId = this.adapter.getValidationSnapshot().selectedEntityId;
    const requestedIds =
      entityIds && entityIds.length > 0 ? new Set(entityIds) : selectedId ? new Set([selectedId]) : new Set<string>();
    const chosen = entities.filter((e) => requestedIds.has(e.id));
    if (chosen.length === 0) return null;

    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (const ent of chosen) {
      cx += ent.position[0];
      cy += ent.position[1];
      cz += ent.position[2];
    }
    cx /= chosen.length;
    cy /= chosen.length;
    cz /= chosen.length;

    const pattern: SpatialPatternTemplate = {
      id: `pattern-${this.patternSeq++}`,
      label: label ?? (chosen.length === 1 ? chosen[0]!.label : `${chosen.length}-part cluster`),
      languageId: this.adapter.languageId,
      items: chosen.map((ent) => {
        const params: Record<string, string | number | boolean> = {};
        for (const p of ent.parameters ?? []) {
          params[p.key] = p.value;
        }
        return {
          catalogItemId: ent.kind,
          offsetWorld: [ent.position[0] - cx, ent.position[1] - cy, ent.position[2] - cz],
          rotationDeg: [ent.rotationDeg[0], ent.rotationDeg[1], ent.rotationDeg[2]],
          ...(Object.keys(params).length > 0 ? { parameters: params } : {}),
        };
      }),
    };
    this.capturedPattern = pattern;
    this.emit();
    return pattern;
  }

  stampPattern(targetWorldPos: readonly [number, number, number]): SpatialSourceDiffPayload {
    if (!this.capturedPattern) {
      return {
        changed: false,
        summary: "No captured pattern to stamp.",
        validation: this.adapter.getValidationSnapshot(),
      };
    }
    if (!this.adapter.capabilities.instantiateFromLibrary) {
      return {
        changed: false,
        summary: `Pattern stamping requires library instantiation in ${this.adapter.displayName}.`,
        validation: this.adapter.getValidationSnapshot(),
      };
    }

    const actions: DiagramEditAction[] = [];
    let lastNextSource: string | undefined;
    let lastGizmoCommit: GizmoCommitPayload | undefined;
    let count = 0;

    for (const item of this.capturedPattern.items) {
      const worldPos: [number, number, number] = [
        targetWorldPos[0] + item.offsetWorld[0],
        targetWorldPos[1] + item.offsetWorld[1],
        targetWorldPos[2] + item.offsetWorld[2],
      ];
      const diff = this.adapter.spawnEntity(item.catalogItemId, worldPos);
      if (diff.changed) {
        count++;
        if (diff.diagramActions) actions.push(...diff.diagramActions);
        if (diff.nextSource !== undefined) lastNextSource = diff.nextSource;
        if (diff.gizmoCommit !== undefined) lastGizmoCommit = diff.gizmoCommit;
      }
    }

    const result: SpatialSourceDiffPayload = {
      changed: count > 0,
      summary:
        count > 0
          ? `Stamped '${this.capturedPattern.label}' (${count} ${count === 1 ? "item" : "items"})`
          : "Pattern stamp produced no changes.",
      ...(actions.length > 0 ? { diagramActions: actions } : {}),
      ...(lastNextSource !== undefined ? { nextSource: lastNextSource } : {}),
      ...(lastGizmoCommit !== undefined ? { gizmoCommit: lastGizmoCommit } : {}),
      validation: this.adapter.getValidationSnapshot(),
    };
    this.lastDiff = result;
    this.emit();
    return result;
  }

  setParameter(entityId: string, key: string, value: string | number | boolean): SpatialSourceDiffPayload {
    if (!this.adapter.capabilities.editParameters) {
      return {
        changed: false,
        summary: `Parameter editing is not supported in ${this.adapter.displayName}.`,
        validation: this.adapter.getValidationSnapshot(),
      };
    }
    const diff = this.adapter.setParameter(entityId, key, value);
    this.lastDiff = diff;
    this.emit();
    return diff;
  }

  focusNextDiagnostic(): SpatialDiagnosticPin3D | null {
    const snap = this.adapter.getValidationSnapshot();
    if (snap.diagnostics.length === 0) {
      this.focusedDiagnosticIndex = -1;
      this.emit();
      return null;
    }
    this.focusedDiagnosticIndex = (this.focusedDiagnosticIndex + 1) % snap.diagnostics.length;
    const pin = snap.diagnostics[this.focusedDiagnosticIndex] ?? null;
    if (pin?.entityId) {
      this.adapter.selectEntity(pin.entityId);
    }
    this.emit();
    return pin;
  }

  undo(): SpatialSourceDiffPayload {
    if (this.activeGrab) {
      this.cancelGrab();
      return {
        changed: false,
        summary: "Cancelled active grab.",
        validation: this.adapter.getValidationSnapshot(),
      };
    }
    const diff = this.adapter.undo();
    this.lastDiff = diff;
    this.emit();
    return diff;
  }

  redo(): SpatialSourceDiffPayload {
    const diff = this.adapter.redo();
    this.lastDiff = diff;
    this.emit();
    return diff;
  }
}

// ── Reference Adapter 1: Generic Diagram Adapter (Modelica / SysML / SPICE / Schematic) ──

export interface DiagramSpatialAdapterInput {
  languageId: string;
  displayName?: string | undefined;
  nodes: readonly VrDiagramNodeLike[];
  edges: readonly VrDiagramEdgeLike[];
  diagnostics?: readonly SpatialDiagnosticPin3D[] | undefined;
  metersPerUnit?: number | undefined;
}

interface MutableDiagramNode {
  id: string;
  label: string;
  kind: string;
  x: number;
  y: number;
  width: number;
  height: number;
  angle: number;
  ports: Array<{ id: string; label: string; domain: string; direction: "in" | "out" | "inout" }>;
  params: Record<string, string | number | boolean>;
}

interface MutableDiagramEdge {
  id: string;
  source: string;
  sourcePort?: string | undefined;
  target: string;
  targetPort?: string | undefined;
  kind: string;
}

interface DiagramMemento {
  nodes: MutableDiagramNode[];
  edges: MutableDiagramEdge[];
  selectedId: string | null;
}

function cloneDiagramMemento(m: DiagramMemento): DiagramMemento {
  return {
    nodes: m.nodes.map((n) => ({
      ...n,
      ports: n.ports.map((p) => ({ ...p })),
      params: { ...n.params },
    })),
    edges: m.edges.map((e) => ({ ...e })),
    selectedId: m.selectedId,
  };
}

function inferPortDirection(raw: unknown): "in" | "out" | "inout" {
  const s = typeof raw === "string" ? raw.toLowerCase() : "";
  if (s === "in" || s === "input") return "in";
  if (s === "out" || s === "output") return "out";
  return "inout";
}

function extractNodePorts(node: VrDiagramNodeLike): MutableDiagramNode["ports"] {
  const rawList = Array.isArray(node.ports) ? node.ports : (node.ports?.items ?? []);
  const ports: MutableDiagramNode["ports"] = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item) continue;
    const pid = item.id ?? `p${i + 1}`;
    const label = item.group ?? item.id ?? `port_${i + 1}`;
    ports.push({
      id: pid,
      label,
      domain: typeof item.group === "string" ? item.group.toLowerCase() : "generic",
      direction: inferPortDirection(item.group),
    });
  }
  if (ports.length === 0) {
    ports.push(
      { id: "in", label: "in", domain: "generic", direction: "in" },
      { id: "out", label: "out", domain: "generic", direction: "out" },
    );
  }
  return ports;
}

/**
 * Language-agnostic VR Spatial Authoring adapter for all diagram-capable languages
 * (Modelica, SysML v2, SPICE, KiCad schematics, Simulink, AADL, etc.).
 */
export class DiagramSpatialAdapter implements SpatialAuthoringAdapter {
  readonly languageId: string;
  readonly displayName: string;
  readonly capabilities: SpatialAuthoringCapabilities = {
    move: "plane-xz",
    rotate: "step-90",
    connectPorts: true,
    instantiateFromLibrary: true,
    editParameters: true,
    liveValidation: true,
  };

  private nodes: MutableDiagramNode[];
  private edges: MutableDiagramEdge[];
  private readonly diagnostics: SpatialDiagnosticPin3D[];
  private readonly center2D: [number, number];
  private readonly metersPerUnit: number;

  private selectedId: string | null;
  private version = 1;
  private undoStack: Array<{ label: string; before: DiagramMemento; actions: DiagramEditAction[] }> = [];
  private redoStack: Array<{ label: string; after: DiagramMemento; actions: DiagramEditAction[] }> = [];
  private openTx: { label: string; before: DiagramMemento; touchedIds: Set<string>; rotatedIds: Set<string> } | null =
    null;
  private spawnSeq = 1;

  constructor(input: DiagramSpatialAdapterInput) {
    this.languageId = input.languageId || "modelica";
    this.displayName = input.displayName ?? `${this.languageId.toUpperCase()} Spatial Diagram`;
    this.metersPerUnit = input.metersPerUnit ?? 0.01;
    this.diagnostics = [...(input.diagnostics ?? [])];

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    this.nodes = input.nodes.map((n, idx) => {
      const id = n.id ?? n.properties?.name ?? `node_${idx + 1}`;
      const x = typeof n.x === "number" && Number.isFinite(n.x) ? n.x : idx * 120;
      const y = typeof n.y === "number" && Number.isFinite(n.y) ? n.y : 0;
      const width = typeof n.width === "number" && Number.isFinite(n.width) ? n.width : 80;
      const height = typeof n.height === "number" && Number.isFinite(n.height) ? n.height : 60;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      const rawParams = (n.data?.parameters ?? n.data?.params ?? {}) as Record<string, unknown>;
      const params: Record<string, string | number | boolean> = {};
      for (const [k, v] of Object.entries(rawParams)) {
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
          params[k] = v;
        }
      }
      if (Object.keys(params).length === 0) {
        params.x = Math.round(x);
        params.y = Math.round(y);
      }

      return {
        id,
        label: n.label ?? n.properties?.name ?? id,
        kind: n.properties?.className ?? n.shape ?? "component",
        x,
        y,
        width,
        height,
        angle: typeof n.angle === "number" && Number.isFinite(n.angle) ? n.angle : 0,
        ports: extractNodePorts(n),
        params,
      };
    });

    this.center2D = [Number.isFinite(minX) ? (minX + maxX) * 0.5 : 0, Number.isFinite(minY) ? (minY + maxY) * 0.5 : 0];

    this.edges = input.edges.map((e, idx) => {
      const src = typeof e.source === "string" ? e.source : (e.source?.cell ?? "");
      const tgt = typeof e.target === "string" ? e.target : (e.target?.cell ?? "");
      const srcPort = typeof e.source === "object" ? e.source?.port : undefined;
      const tgtPort = typeof e.target === "object" ? e.target?.port : undefined;
      return {
        id: e.id ?? `edge_${idx + 1}`,
        source: src,
        ...(srcPort !== undefined ? { sourcePort: srcPort } : {}),
        target: tgt,
        ...(tgtPort !== undefined ? { targetPort: tgtPort } : {}),
        kind: "connect",
      };
    });

    this.selectedId = this.nodes[0]?.id ?? null;
  }

  private toWorld(x2d: number, y2d: number): [number, number, number] {
    return [(x2d - this.center2D[0]) * this.metersPerUnit, 0, (y2d - this.center2D[1]) * this.metersPerUnit];
  }

  private toDiagram2D(worldPos: readonly [number, number, number]): { x: number; y: number } {
    const s = this.metersPerUnit > 0 ? this.metersPerUnit : 0.01;
    return {
      x: Math.round((this.center2D[0] + worldPos[0] / s) * 100) / 100,
      y: Math.round((this.center2D[1] + worldPos[2] / s) * 100) / 100,
    };
  }

  private captureMemento(): DiagramMemento {
    return cloneDiagramMemento({
      nodes: this.nodes,
      edges: this.edges,
      selectedId: this.selectedId,
    });
  }

  private restoreMemento(m: DiagramMemento): void {
    const copy = cloneDiagramMemento(m);
    this.nodes = copy.nodes;
    this.edges = copy.edges;
    this.selectedId = copy.selectedId;
  }

  listEntities(): SpatialEntity3D[] {
    return this.nodes.map((n) => ({
      id: n.id,
      label: n.label,
      kind: n.kind,
      position: this.toWorld(n.x, n.y),
      rotationDeg: [0, n.angle, 0],
      selected: n.id === this.selectedId,
      parameters: Object.entries(n.params).map(([key, val]) => ({
        key,
        label: key,
        value: val,
        kind: typeof val === "number" ? "number" : typeof val === "boolean" ? "boolean" : "string",
      })),
    }));
  }

  listPorts(entityId: string): SpatialPort3D[] {
    const node = this.nodes.find((n) => n.id === entityId);
    if (!node) return [];
    const basePos = this.toWorld(node.x, node.y);
    const halfW = node.width * 0.5 * this.metersPerUnit;
    return node.ports.map((p, idx) => {
      const offsetZ = (idx - (node.ports.length - 1) * 0.5) * 0.08;
      const signX = p.direction === "in" ? -1 : 1;
      return {
        entityId: node.id,
        portId: p.id,
        label: p.label,
        domain: p.domain,
        direction: p.direction,
        position: [basePos[0] + signX * halfW, basePos[1] + 0.02, basePos[2] + offsetZ],
      };
    });
  }

  listConstraints(): SpatialConstraint3D[] {
    const nodeMap = new Map(this.nodes.map((n) => [n.id, n]));
    const out: SpatialConstraint3D[] = [];
    for (const e of this.edges) {
      const src = nodeMap.get(e.source);
      const tgt = nodeMap.get(e.target);
      if (!src || !tgt) continue;
      const fromWorld = this.toWorld(src.x, src.y);
      const toWorld = this.toWorld(tgt.x, tgt.y);
      out.push({
        id: e.id,
        kind: e.kind,
        fromWorld,
        toWorld,
        label: `${e.source} -> ${e.target}`,
        color: "#38bdf8",
      });
    }
    return out;
  }

  getValidationSnapshot(): SpatialValidationSnapshot {
    const errorCount = this.diagnostics.filter((d) => d.severity === "error").length;
    const warningCount = this.diagnostics.filter((d) => d.severity === "warning").length;
    return {
      version: this.version,
      selectedEntityId: this.selectedId,
      entityCount: this.nodes.length,
      constraintCount: this.edges.length,
      diagnosticCount: this.diagnostics.length,
      errorCount,
      warningCount,
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      summaryText: `${this.nodes.length} blocks · ${this.edges.length} connections · ${this.diagnostics.length} diagnostics`,
      diagnostics: [...this.diagnostics],
    };
  }

  selectEntity(entityId: string | null): SpatialValidationSnapshot {
    this.selectedId = entityId;
    return this.getValidationSnapshot();
  }

  beginTransaction(label: string): void {
    if (this.openTx) return;
    this.openTx = {
      label,
      before: this.captureMemento(),
      touchedIds: new Set(),
      rotatedIds: new Set(),
    };
  }

  applyTransform(entityId: string, delta: SpatialPoseDelta): SpatialValidationSnapshot {
    const node = this.nodes.find((n) => n.id === entityId);
    if (!node) return this.getValidationSnapshot();

    if (delta.absolutePosition) {
      const p2d = this.toDiagram2D(delta.absolutePosition);
      node.x = p2d.x;
      node.y = p2d.y;
      if (this.openTx) this.openTx.touchedIds.add(entityId);
    } else if (delta.deltaPosition) {
      const cur = this.toWorld(node.x, node.y);
      const p2d = this.toDiagram2D([
        cur[0] + delta.deltaPosition[0],
        cur[1] + delta.deltaPosition[1],
        cur[2] + delta.deltaPosition[2],
      ]);
      node.x = p2d.x;
      node.y = p2d.y;
      if (this.openTx) this.openTx.touchedIds.add(entityId);
    }

    if (delta.absoluteRotationDeg) {
      node.angle = ((delta.absoluteRotationDeg[1] % 360) + 360) % 360;
      if (this.openTx) this.openTx.rotatedIds.add(entityId);
    } else if (delta.deltaRotationDeg && delta.deltaRotationDeg[1] !== 0) {
      node.angle = (((node.angle + delta.deltaRotationDeg[1]) % 360) + 360) % 360;
      if (this.openTx) this.openTx.rotatedIds.add(entityId);
    }

    this.version++;
    return this.getValidationSnapshot();
  }

  connect(from: SpatialPortRef, to: SpatialPortRef, kind?: string): SpatialSourceDiffPayload {
    const before = this.captureMemento();
    const edge: MutableDiagramEdge = {
      id: `edge_${this.edges.length + 1}`,
      source: from.entityId,
      sourcePort: from.portId,
      target: to.entityId,
      targetPort: to.portId,
      kind: kind ?? "connect",
    };
    this.edges.push(edge);
    const action: DiagramEditAction = {
      type: "connect",
      source: from.entityId,
      target: to.entityId,
      sourcePort: from.portId,
      targetPort: to.portId,
    };
    this.undoStack.push({ label: `Connect ${from.entityId} -> ${to.entityId}`, before, actions: [action] });
    this.redoStack = [];
    this.version++;
    return {
      changed: true,
      summary: `Connected ${from.entityId}.${from.portId} -> ${to.entityId}.${to.portId}`,
      diagramActions: [action],
      validation: this.getValidationSnapshot(),
    };
  }

  spawnEntity(catalogItemId: string, worldPos: readonly [number, number, number]): SpatialSourceDiffPayload {
    const before = this.captureMemento();
    const p2d = this.toDiagram2D(worldPos);
    const shortName = catalogItemId.split(".").pop() ?? catalogItemId;
    const base = shortName.replace(/[^A-Za-z0-9_]/g, "_").toLowerCase() || "comp";
    let name = `${base}${this.spawnSeq++}`;
    const existing = new Set(this.nodes.map((n) => n.id));
    while (existing.has(name)) {
      name = `${base}${this.spawnSeq++}`;
    }

    this.nodes.push({
      id: name,
      label: name,
      kind: catalogItemId,
      x: p2d.x,
      y: p2d.y,
      width: 80,
      height: 60,
      angle: 0,
      ports: [
        { id: "in", label: "in", domain: "generic", direction: "in" },
        { id: "out", label: "out", domain: "generic", direction: "out" },
      ],
      params: {},
    });
    this.selectedId = name;

    const action: DiagramEditAction = {
      type: "addComponent",
      className: catalogItemId,
      name,
      x: p2d.x,
      y: p2d.y,
    };
    this.undoStack.push({ label: `Add ${name}`, before, actions: [action] });
    this.redoStack = [];
    this.version++;

    return {
      changed: true,
      summary: `Added '${name}' (${catalogItemId}) at (${p2d.x}, ${p2d.y})`,
      diagramActions: [action],
      validation: this.getValidationSnapshot(),
    };
  }

  setParameter(entityId: string, key: string, value: string | number | boolean): SpatialSourceDiffPayload {
    const node = this.nodes.find((n) => n.id === entityId);
    if (!node) {
      return {
        changed: false,
        summary: `Entity '${entityId}' not found.`,
        validation: this.getValidationSnapshot(),
      };
    }
    const before = this.captureMemento();
    node.params[key] = value;
    const action: DiagramEditAction = {
      type: "updateParameter",
      name: entityId,
      parameter: key,
      value: String(value),
    };
    this.undoStack.push({ label: `Set ${entityId}.${key}`, before, actions: [action] });
    this.redoStack = [];
    this.version++;

    return {
      changed: true,
      summary: `Updated ${entityId}.${key} = ${String(value)}`,
      diagramActions: [action],
      validation: this.getValidationSnapshot(),
    };
  }

  commitTransaction(): SpatialSourceDiffPayload {
    const tx = this.openTx;
    this.openTx = null;
    if (!tx) {
      return { changed: false, summary: "No active transaction.", validation: this.getValidationSnapshot() };
    }
    const actions: DiagramEditAction[] = [];
    const moveItems = Array.from(tx.touchedIds)
      .map((id) => this.nodes.find((n) => n.id === id))
      .filter((n): n is MutableDiagramNode => n !== undefined)
      .map((n) => ({ name: n.id, x: n.x, y: n.y, width: n.width, height: n.height }));
    if (moveItems.length > 0) {
      actions.push({ type: "move", items: moveItems });
    }
    for (const id of tx.rotatedIds) {
      const n = this.nodes.find((item) => item.id === id);
      if (n) {
        actions.push({
          type: "rotate",
          item: { name: n.id, x: n.x, y: n.y, width: n.width, height: n.height, rotation: n.angle },
        });
      }
    }
    if (actions.length === 0) {
      return { changed: false, summary: "No diagram changes.", validation: this.getValidationSnapshot() };
    }
    this.undoStack.push({ label: tx.label, before: tx.before, actions });
    this.redoStack = [];
    return {
      changed: true,
      summary: tx.label,
      diagramActions: actions,
      validation: this.getValidationSnapshot(),
    };
  }

  rollbackTransaction(): SpatialValidationSnapshot {
    const tx = this.openTx;
    this.openTx = null;
    if (tx) {
      this.restoreMemento(tx.before);
      this.version++;
    }
    return this.getValidationSnapshot();
  }

  undo(): SpatialSourceDiffPayload {
    const item = this.undoStack.pop();
    if (!item) {
      return { changed: false, summary: "Nothing to undo.", validation: this.getValidationSnapshot() };
    }
    const after = this.captureMemento();
    this.restoreMemento(item.before);
    this.redoStack.push({ label: item.label, after, actions: item.actions });
    this.version++;
    return {
      changed: true,
      summary: `Undid: ${item.label}`,
      validation: this.getValidationSnapshot(),
    };
  }

  redo(): SpatialSourceDiffPayload {
    const item = this.redoStack.pop();
    if (!item) {
      return { changed: false, summary: "Nothing to redo.", validation: this.getValidationSnapshot() };
    }
    const before = this.captureMemento();
    this.restoreMemento(item.after);
    this.undoStack.push({ label: item.label, before, actions: item.actions });
    this.version++;
    return {
      changed: true,
      summary: `Redid: ${item.label}`,
      diagramActions: item.actions,
      validation: this.getValidationSnapshot(),
    };
  }
}

// ── Reference Adapter 2: Generic 3D CAD / URDF / SCAD Gizmo Adapter ───────────

export interface CadGizmoComponentInput {
  name: string;
  position?: [number, number, number] | undefined;
  rotation?: [number, number, number] | undefined;
  scale?: [number, number, number] | undefined;
  shapeType?: string | undefined;
}

export interface CadGizmoSpatialAdapterInput {
  languageId: string;
  displayName?: string | undefined;
  components: readonly CadGizmoComponentInput[];
  moveMode?: SpatialMoveConstraint | undefined;
  diagnostics?: readonly SpatialDiagnosticPin3D[] | undefined;
}

interface MutableCadEntity {
  name: string;
  kind: string;
  position: [number, number, number];
  rotationDeg: [number, number, number];
  scale: [number, number, number];
}

interface CadMemento {
  entities: MutableCadEntity[];
  selectedId: string | null;
}

/**
 * Language-agnostic VR Spatial Authoring adapter for 3D CAD, OpenSCAD, URDF, STEP, and USD assemblies.
 */
export class CadGizmoSpatialAdapter implements SpatialAuthoringAdapter {
  readonly languageId: string;
  readonly displayName: string;
  readonly capabilities: SpatialAuthoringCapabilities;

  private entities: MutableCadEntity[];
  private readonly diagnostics: SpatialDiagnosticPin3D[];
  private selectedId: string | null;
  private version = 1;
  private undoStack: Array<{ label: string; before: CadMemento; commit: GizmoCommitPayload }> = [];
  private redoStack: Array<{ label: string; after: CadMemento; commit: GizmoCommitPayload }> = [];
  private openTx: { label: string; before: CadMemento; entityName: string | null } | null = null;
  private spawnSeq = 1;

  constructor(input: CadGizmoSpatialAdapterInput) {
    this.languageId = input.languageId || "scad";
    this.displayName = input.displayName ?? `${this.languageId.toUpperCase()} 3D Assembly`;
    this.capabilities = {
      move: input.moveMode ?? "free-3d",
      rotate: "free-3d",
      connectPorts: false,
      instantiateFromLibrary: true,
      editParameters: false,
      liveValidation: (input.diagnostics?.length ?? 0) > 0,
    };
    this.diagnostics = [...(input.diagnostics ?? [])];
    this.entities = input.components.map((c) => ({
      name: c.name,
      kind: c.shapeType ?? "body",
      position: c.position ? [c.position[0], c.position[1], c.position[2]] : [0, 0, 0],
      rotationDeg: c.rotation ? [c.rotation[0], c.rotation[1], c.rotation[2]] : [0, 0, 0],
      scale: c.scale ? [c.scale[0], c.scale[1], c.scale[2]] : [1, 1, 1],
    }));
    this.selectedId = this.entities[0]?.name ?? null;
  }

  private captureMemento(): CadMemento {
    return {
      entities: this.entities.map((e) => ({
        ...e,
        position: [e.position[0], e.position[1], e.position[2]],
        rotationDeg: [e.rotationDeg[0], e.rotationDeg[1], e.rotationDeg[2]],
        scale: [e.scale[0], e.scale[1], e.scale[2]],
      })),
      selectedId: this.selectedId,
    };
  }

  private restoreMemento(m: CadMemento): void {
    this.entities = m.entities.map((e) => ({
      ...e,
      position: [e.position[0], e.position[1], e.position[2]],
      rotationDeg: [e.rotationDeg[0], e.rotationDeg[1], e.rotationDeg[2]],
      scale: [e.scale[0], e.scale[1], e.scale[2]],
    }));
    this.selectedId = m.selectedId;
  }

  listEntities(): SpatialEntity3D[] {
    return this.entities.map((e) => ({
      id: e.name,
      label: e.name,
      kind: e.kind,
      position: [e.position[0], e.position[1], e.position[2]],
      rotationDeg: [e.rotationDeg[0], e.rotationDeg[1], e.rotationDeg[2]],
      scale: [e.scale[0], e.scale[1], e.scale[2]],
      selected: e.name === this.selectedId,
    }));
  }

  listPorts(): SpatialPort3D[] {
    return [];
  }

  listConstraints(): SpatialConstraint3D[] {
    return [];
  }

  getValidationSnapshot(): SpatialValidationSnapshot {
    const errorCount = this.diagnostics.filter((d) => d.severity === "error").length;
    const warningCount = this.diagnostics.filter((d) => d.severity === "warning").length;
    return {
      version: this.version,
      selectedEntityId: this.selectedId,
      entityCount: this.entities.length,
      constraintCount: 0,
      diagnosticCount: this.diagnostics.length,
      errorCount,
      warningCount,
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      summaryText: `${this.entities.length} 3D parts · ${this.diagnostics.length} diagnostics`,
      diagnostics: [...this.diagnostics],
    };
  }

  selectEntity(entityId: string | null): SpatialValidationSnapshot {
    this.selectedId = entityId;
    return this.getValidationSnapshot();
  }

  beginTransaction(label: string): void {
    if (this.openTx) return;
    this.openTx = { label, before: this.captureMemento(), entityName: this.selectedId };
  }

  applyTransform(entityId: string, delta: SpatialPoseDelta): SpatialValidationSnapshot {
    const ent = this.entities.find((e) => e.name === entityId);
    if (!ent) return this.getValidationSnapshot();
    if (this.openTx) {
      this.openTx.entityName = entityId;
    }
    if (delta.absolutePosition) {
      ent.position = [delta.absolutePosition[0], delta.absolutePosition[1], delta.absolutePosition[2]];
    } else if (delta.deltaPosition) {
      ent.position = [
        ent.position[0] + delta.deltaPosition[0],
        ent.position[1] + delta.deltaPosition[1],
        ent.position[2] + delta.deltaPosition[2],
      ];
    }
    if (delta.absoluteRotationDeg) {
      ent.rotationDeg = [delta.absoluteRotationDeg[0], delta.absoluteRotationDeg[1], delta.absoluteRotationDeg[2]];
    } else if (delta.deltaRotationDeg) {
      ent.rotationDeg = [
        ent.rotationDeg[0] + delta.deltaRotationDeg[0],
        ent.rotationDeg[1] + delta.deltaRotationDeg[1],
        ent.rotationDeg[2] + delta.deltaRotationDeg[2],
      ];
    }
    this.version++;
    return this.getValidationSnapshot();
  }

  connect(): SpatialSourceDiffPayload {
    return {
      changed: false,
      summary: "Port connections are not supported for raw 3D geometry.",
      validation: this.getValidationSnapshot(),
    };
  }

  spawnEntity(catalogItemId: string, worldPos: readonly [number, number, number]): SpatialSourceDiffPayload {
    const before = this.captureMemento();
    const base = catalogItemId.replace(/[^A-Za-z0-9_]/g, "_").toLowerCase() || "part";
    const existing = new Set(this.entities.map((e) => e.name));
    let name = `${base}_${this.spawnSeq++}`;
    while (existing.has(name)) {
      name = `${base}_${this.spawnSeq++}`;
    }
    const pos: [number, number, number] = [worldPos[0], worldPos[1], worldPos[2]];
    this.entities.push({
      name,
      kind: catalogItemId || "body",
      position: pos,
      rotationDeg: [0, 0, 0],
      scale: [1, 1, 1],
    });
    this.selectedId = name;
    const commit: GizmoCommitPayload = {
      componentName: name,
      delta: [pos[0], pos[1], pos[2]],
      newPosition: pos,
      newRotation: [0, 0, 0],
      newScale: [1, 1, 1],
    };
    this.undoStack.push({ label: `Spawn ${name}`, before, commit });
    this.redoStack = [];
    this.version++;
    return {
      changed: true,
      summary: `Spawned ${name} (${catalogItemId}) at (${pos.map((v) => v.toFixed(2)).join(", ")})`,
      gizmoCommit: commit,
      validation: this.getValidationSnapshot(),
    };
  }

  setParameter(): SpatialSourceDiffPayload {
    return {
      changed: false,
      summary: "Inline parameter edits are not enabled on this adapter.",
      validation: this.getValidationSnapshot(),
    };
  }

  commitTransaction(): SpatialSourceDiffPayload {
    const tx = this.openTx;
    this.openTx = null;
    if (!tx || !tx.entityName) {
      return { changed: false, summary: "No active 3D transform.", validation: this.getValidationSnapshot() };
    }
    const beforeEnt = tx.before.entities.find((e) => e.name === tx.entityName);
    const afterEnt = this.entities.find((e) => e.name === tx.entityName);
    if (!beforeEnt || !afterEnt) {
      return { changed: false, summary: "Target part no longer exists.", validation: this.getValidationSnapshot() };
    }
    const commit: GizmoCommitPayload = {
      componentName: afterEnt.name,
      delta: [
        afterEnt.position[0] - beforeEnt.position[0],
        afterEnt.position[1] - beforeEnt.position[1],
        afterEnt.position[2] - beforeEnt.position[2],
      ],
      newPosition: [afterEnt.position[0], afterEnt.position[1], afterEnt.position[2]],
      newRotation: [afterEnt.rotationDeg[0], afterEnt.rotationDeg[1], afterEnt.rotationDeg[2]],
      newScale: [afterEnt.scale[0], afterEnt.scale[1], afterEnt.scale[2]],
    };
    this.undoStack.push({ label: tx.label, before: tx.before, commit });
    this.redoStack = [];
    return {
      changed: true,
      summary: `${tx.label} (${afterEnt.position.map((v) => v.toFixed(2)).join(", ")})`,
      gizmoCommit: commit,
      validation: this.getValidationSnapshot(),
    };
  }

  rollbackTransaction(): SpatialValidationSnapshot {
    const tx = this.openTx;
    this.openTx = null;
    if (tx) {
      this.restoreMemento(tx.before);
      this.version++;
    }
    return this.getValidationSnapshot();
  }

  undo(): SpatialSourceDiffPayload {
    const item = this.undoStack.pop();
    if (!item) {
      return { changed: false, summary: "Nothing to undo.", validation: this.getValidationSnapshot() };
    }
    const after = this.captureMemento();
    this.restoreMemento(item.before);
    const revertedEnt = this.entities.find((e) => e.name === item.commit.componentName);
    const undoCommit: GizmoCommitPayload | undefined = revertedEnt
      ? {
          componentName: revertedEnt.name,
          delta: [-item.commit.delta[0], -item.commit.delta[1], -item.commit.delta[2]],
          newPosition: [revertedEnt.position[0], revertedEnt.position[1], revertedEnt.position[2]],
          newRotation: [revertedEnt.rotationDeg[0], revertedEnt.rotationDeg[1], revertedEnt.rotationDeg[2]],
        }
      : undefined;
    this.redoStack.push({ label: item.label, after, commit: item.commit });
    this.version++;
    return {
      changed: true,
      summary: `Undid: ${item.label}`,
      gizmoCommit: undoCommit,
      validation: this.getValidationSnapshot(),
    };
  }

  redo(): SpatialSourceDiffPayload {
    const item = this.redoStack.pop();
    if (!item) {
      return { changed: false, summary: "Nothing to redo.", validation: this.getValidationSnapshot() };
    }
    const before = this.captureMemento();
    this.restoreMemento(item.after);
    this.undoStack.push({ label: item.label, before, commit: item.commit });
    this.version++;
    return {
      changed: true,
      summary: `Redid: ${item.label}`,
      gizmoCommit: item.commit,
      validation: this.getValidationSnapshot(),
    };
  }
}
