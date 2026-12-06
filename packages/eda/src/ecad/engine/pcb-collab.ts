// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Multiplayer CRDT PCB Collaboration & Time Machine Engine.
 *
 * Provides conflict-free collaborative PCB layout editing and point-in-time
 * revision management built on Lamport-ordered LWW-Register and LWW-Element-Set
 * CRDT semantics:
 *   - Deterministic convergence across arbitrary operation arrival orders
 *   - Component placement registers with geometrically consistent pad & courtyard transforms
 *   - Track and via LWW-Element-Sets with tombstone ordering
 *   - Pinned spatial / component board comments with threaded replies and resolution
 *   - Ephemeral peer presence tracking (cursors, active layer, selection)
 *   - Time Machine snapshots, structural diffs, and CRDT-safe rollbacks
 */

import type { PCBLayout, PadDefinition, TraceSegment, ViaDefinition } from "../gerber.js";
import type { ComponentPlacement, NetlistComponent } from "../netlist.js";

// ── Public Types ──

export interface CollabPeerPresence {
  peerId: string;
  displayName: string;
  color: string;
  cursorMm: [number, number];
  activeLayer?: string | undefined;
  selectedRefDes?: string | undefined;
  updatedAtMs: number;
}

export interface BoardCommentReply {
  id: string;
  author: string;
  text: string;
  timestampMs: number;
}

export interface BoardComment {
  id: string;
  author: string;
  xMm: number;
  yMm: number;
  layer: string;
  refDes?: string | undefined;
  text: string;
  resolved: boolean;
  timestampMs: number;
  replies: BoardCommentReply[];
}

export interface PcbCollabOpBase {
  opId: string;
  lamport: number;
  peerId: string;
  timestampMs: number;
}

export interface MoveComponentOp extends PcbCollabOpBase {
  type: "move_component";
  refDes: string;
  x: number;
  y: number;
  angle: number;
}

export interface AddTrackOp extends PcbCollabOpBase {
  type: "add_track";
  trackId: string;
  trace: TraceSegment;
}

export interface RemoveTrackOp extends PcbCollabOpBase {
  type: "remove_track";
  trackId: string;
}

export interface AddViaOp extends PcbCollabOpBase {
  type: "add_via";
  viaId: string;
  via: ViaDefinition;
}

export interface RemoveViaOp extends PcbCollabOpBase {
  type: "remove_via";
  viaId: string;
}

export interface AddCommentOp extends PcbCollabOpBase {
  type: "add_comment";
  commentId: string;
  author: string;
  xMm: number;
  yMm: number;
  layer: string;
  refDes?: string | undefined;
  text: string;
  resolved: boolean;
}

export interface ReplyCommentOp extends PcbCollabOpBase {
  type: "reply_comment";
  commentId: string;
  replyId: string;
  author: string;
  text: string;
}

export interface ResolveCommentOp extends PcbCollabOpBase {
  type: "resolve_comment";
  commentId: string;
  resolved: boolean;
}

export type PcbCollabOp =
  | MoveComponentOp
  | AddTrackOp
  | RemoveTrackOp
  | AddViaOp
  | RemoveViaOp
  | AddCommentOp
  | ReplyCommentOp
  | ResolveCommentOp;

export interface TimeMachineSnapshot {
  id: string;
  label: string;
  lamport: number;
  createdAtMs: number;
  layout: PCBLayout;
  comments: BoardComment[];
}

export interface SnapshotDiff {
  fromId: string;
  toId: string;
  movedComponents: Array<{ refDes: string; from: [number, number, number]; to: [number, number, number] }>;
  addedTraces: number;
  removedTraces: number;
  addedVias: number;
  removedVias: number;
  addedComments: number;
}

export interface AddCommentInput {
  id?: string | undefined;
  author?: string | undefined;
  xMm: number;
  yMm: number;
  layer?: string | undefined;
  refDes?: string | undefined;
  text: string;
  resolved?: boolean | undefined;
  timestampMs?: number | undefined;
}

export interface ReplyCommentInput {
  id?: string | undefined;
  commentId: string;
  author?: string | undefined;
  text: string;
  timestampMs?: number | undefined;
}

// ── Internal CRDT & Geometry Structures ──

interface CrdtStamp {
  lamport: number;
  peerId: string;
  opId: string;
}

interface PlacementRegister {
  stamp: CrdtStamp;
  x: number;
  y: number;
  angle: number;
}

interface ComponentBaseline {
  x: number;
  y: number;
  angle: number;
  hadPlacement: boolean;
  layer: string;
  footprint: string | null;
}

interface TrackCrdtEntry {
  trackId: string;
  initialIndex?: number;
  addStamp?: CrdtStamp;
  trace?: TraceSegment;
  removeStamp?: CrdtStamp;
}

interface ViaCrdtEntry {
  viaId: string;
  initialIndex?: number;
  addStamp?: CrdtStamp;
  via?: ViaDefinition;
  removeStamp?: CrdtStamp;
}

interface CommentReplyCrdtEntry {
  stamp: CrdtStamp;
  reply: BoardCommentReply;
}

interface CommentCrdtEntry {
  id: string;
  createStamp?: CrdtStamp;
  base?: {
    author: string;
    xMm: number;
    yMm: number;
    layer: string;
    refDes?: string | undefined;
    text: string;
    initialResolved: boolean;
    timestampMs: number;
  };
  resolveStamp?: CrdtStamp;
  resolvedValue?: boolean;
  replies: Map<string, CommentReplyCrdtEntry>;
}

interface SnapshotRecord {
  snapshot: TimeMachineSnapshot;
  placements: Map<string, { x: number; y: number; angle: number }>;
  tracks: Map<string, TraceSegment>;
  vias: Map<string, ViaDefinition>;
  comments: BoardComment[];
}

// ── Helpers ──

function compareStamp(a: CrdtStamp, b: CrdtStamp): number {
  if (a.lamport !== b.lamport) return a.lamport - b.lamport;
  if (a.peerId !== b.peerId) return a.peerId < b.peerId ? -1 : 1;
  if (a.opId !== b.opId) return a.opId < b.opId ? -1 : 1;
  return 0;
}

function roundCoord(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

function normalizeDeg(deg: number): number {
  const mod = deg % 360;
  return mod < 0 ? mod + 360 : mod;
}

function cloneTrace(trace: TraceSegment): TraceSegment {
  return {
    start: [trace.start[0], trace.start[1]],
    end: [trace.end[0], trace.end[1]],
    width: trace.width,
    layer: trace.layer,
    net: trace.net,
  };
}

function tracesEqual(a: TraceSegment, b: TraceSegment): boolean {
  return (
    a.start[0] === b.start[0] &&
    a.start[1] === b.start[1] &&
    a.end[0] === b.end[0] &&
    a.end[1] === b.end[1] &&
    a.width === b.width &&
    a.layer === b.layer &&
    a.net === b.net
  );
}

function cloneVia(via: ViaDefinition): ViaDefinition {
  const cloned: ViaDefinition = {
    center: [via.center[0], via.center[1]],
    drill: via.drill,
    annularRing: via.annularRing,
    net: via.net,
  };
  if (via.layers !== undefined) {
    cloned.layers = [via.layers[0], via.layers[1]];
  }
  return cloned;
}

function viasEqual(a: ViaDefinition, b: ViaDefinition): boolean {
  const sameLayers =
    (a.layers === undefined && b.layers === undefined) ||
    (a.layers !== undefined && b.layers !== undefined && a.layers[0] === b.layers[0] && a.layers[1] === b.layers[1]);
  return (
    a.center[0] === b.center[0] &&
    a.center[1] === b.center[1] &&
    a.drill === b.drill &&
    a.annularRing === b.annularRing &&
    a.net === b.net &&
    sameLayers
  );
}

function clonePresence(p: CollabPeerPresence): CollabPeerPresence {
  const cloned: CollabPeerPresence = {
    peerId: p.peerId,
    displayName: p.displayName,
    color: p.color,
    cursorMm: [p.cursorMm[0], p.cursorMm[1]],
    updatedAtMs: p.updatedAtMs,
  };
  if (p.activeLayer !== undefined) cloned.activeLayer = p.activeLayer;
  if (p.selectedRefDes !== undefined) cloned.selectedRefDes = p.selectedRefDes;
  return cloned;
}

function cloneComment(c: BoardComment): BoardComment {
  const cloned: BoardComment = {
    id: c.id,
    author: c.author,
    xMm: c.xMm,
    yMm: c.yMm,
    layer: c.layer,
    text: c.text,
    resolved: c.resolved,
    timestampMs: c.timestampMs,
    replies: c.replies.map((r) => ({ ...r })),
  };
  if (c.refDes !== undefined) cloned.refDes = c.refDes;
  return cloned;
}

function computePadCentroid(pads: readonly PadDefinition[]): [number, number] {
  if (pads.length === 0) return [0, 0];
  let sx = 0;
  let sy = 0;
  for (const pad of pads) {
    sx += pad.center[0];
    sy += pad.center[1];
  }
  return [sx / pads.length, sy / pads.length];
}

function transformPoint(
  px: number,
  py: number,
  originX: number,
  originY: number,
  targetX: number,
  targetY: number,
  deltaAngleDeg: number,
): [number, number] {
  const rx = px - originX;
  const ry = py - originY;
  if (deltaAngleDeg === 0) {
    return [roundCoord(targetX + rx), roundCoord(targetY + ry)];
  }
  const rad = (deltaAngleDeg * Math.PI) / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);
  return [roundCoord(targetX + rx * cosA - ry * sinA), roundCoord(targetY + rx * sinA + ry * cosA)];
}

// ── Collaborative Session Class ──

/**
 * Multiplayer CRDT PCB Collaboration & Time Machine session.
 */
export class PcbCollabSession {
  readonly peerId: string;

  private lamport = 0;
  private opSeq = 0;
  private commentSeq = 0;
  private replySeq = 0;
  private snapshotSeq = 0;

  private readonly baseLayout: PCBLayout;
  private readonly componentBaselines = new Map<string, ComponentBaseline>();
  private readonly placementRegs = new Map<string, PlacementRegister>();
  private readonly trackSet = new Map<string, TrackCrdtEntry>();
  private readonly viaSet = new Map<string, ViaCrdtEntry>();
  private readonly commentMap = new Map<string, CommentCrdtEntry>();
  private readonly peers = new Map<string, CollabPeerPresence>();

  private readonly seenOpIds = new Set<string>();
  private readonly opLog: PcbCollabOp[] = [];
  private readonly snapshots: SnapshotRecord[] = [];
  private readonly snapshotById = new Map<string, SnapshotRecord>();

  constructor(initialLayout: PCBLayout, peerId: string) {
    this.peerId = peerId;
    this.baseLayout = structuredClone(initialLayout);

    // Index initial component baselines (from placement or pad centroid fallback).
    const padsByComponent = new Map<string, PadDefinition[]>();
    for (const pad of this.baseLayout.pads) {
      let list = padsByComponent.get(pad.component);
      if (!list) {
        list = [];
        padsByComponent.set(pad.component, list);
      }
      list.push(pad);
    }

    for (const comp of this.baseLayout.netlist.components) {
      this.componentBaselines.set(comp.name, this.deriveBaseline(comp, padsByComponent.get(comp.name) ?? []));
    }
    for (const [refDes, pads] of padsByComponent) {
      if (!this.componentBaselines.has(refDes)) {
        const [cx, cy] = computePadCentroid(pads);
        this.componentBaselines.set(refDes, {
          x: cx,
          y: cy,
          angle: 0,
          hadPlacement: false,
          layer: pads[0]?.layer ?? "TopCopper",
          footprint: null,
        });
      }
    }

    // Seed initial traces and vias at deterministic lamport=0 stamps.
    for (let i = 0; i < this.baseLayout.traces.length; i++) {
      const trace = this.baseLayout.traces[i];
      if (!trace) continue;
      const trackId = `__init_track_${String(i).padStart(6, "0")}`;
      this.trackSet.set(trackId, {
        trackId,
        initialIndex: i,
        addStamp: { lamport: 0, peerId: "", opId: trackId },
        trace: cloneTrace(trace),
      });
    }

    for (let i = 0; i < this.baseLayout.vias.length; i++) {
      const via = this.baseLayout.vias[i];
      if (!via) continue;
      const viaId = `__init_via_${String(i).padStart(6, "0")}`;
      this.viaSet.set(viaId, {
        viaId,
        initialIndex: i,
        addStamp: { lamport: 0, peerId: "", opId: viaId },
        via: cloneVia(via),
      });
    }
  }

  // ── Peer Presence ──

  updatePeerPresence(
    presence: Omit<CollabPeerPresence, "updatedAtMs"> & { updatedAtMs?: number | undefined },
  ): CollabPeerPresence {
    const updated: CollabPeerPresence = {
      peerId: presence.peerId,
      displayName: presence.displayName,
      color: presence.color,
      cursorMm: [presence.cursorMm[0], presence.cursorMm[1]],
      updatedAtMs: presence.updatedAtMs ?? Date.now(),
    };
    if (presence.activeLayer !== undefined) updated.activeLayer = presence.activeLayer;
    if (presence.selectedRefDes !== undefined) updated.selectedRefDes = presence.selectedRefDes;

    const existing = this.peers.get(presence.peerId);
    if (existing && existing.updatedAtMs > updated.updatedAtMs) {
      return clonePresence(existing);
    }
    this.peers.set(presence.peerId, updated);
    return clonePresence(updated);
  }

  removePeer(peerId: string): boolean {
    return this.peers.delete(peerId);
  }

  getActivePeers(maxAgeMs?: number, nowMs?: number): CollabPeerPresence[] {
    const refNow = nowMs ?? Date.now();
    const list: CollabPeerPresence[] = [];
    for (const peer of this.peers.values()) {
      if (maxAgeMs !== undefined && refNow - peer.updatedAtMs > maxAgeMs) continue;
      list.push(clonePresence(peer));
    }
    list.sort((a, b) => (a.peerId < b.peerId ? -1 : a.peerId > b.peerId ? 1 : 0));
    return list;
  }

  // ── Local CRDT Mutations ──

  moveComponent(refDes: string, x: number, y: number, angle?: number): MoveComponentOp {
    const current = this.getCurrentPlacement(refDes);
    const resolvedAngle = angle ?? current.angle;
    const op: MoveComponentOp = {
      ...this.makeOpHeader(),
      type: "move_component",
      refDes,
      x,
      y,
      angle: resolvedAngle,
    };
    this.recordAndApplyOp(op);
    return structuredClone(op);
  }

  addTrack(trackId: string, trace: TraceSegment): AddTrackOp {
    const op: AddTrackOp = {
      ...this.makeOpHeader(),
      type: "add_track",
      trackId,
      trace: cloneTrace(trace),
    };
    this.recordAndApplyOp(op);
    return structuredClone(op);
  }

  removeTrack(trackId: string): RemoveTrackOp {
    const op: RemoveTrackOp = {
      ...this.makeOpHeader(),
      type: "remove_track",
      trackId,
    };
    this.recordAndApplyOp(op);
    return structuredClone(op);
  }

  addVia(viaId: string, via: ViaDefinition): AddViaOp {
    const op: AddViaOp = {
      ...this.makeOpHeader(),
      type: "add_via",
      viaId,
      via: cloneVia(via),
    };
    this.recordAndApplyOp(op);
    return structuredClone(op);
  }

  removeVia(viaId: string): RemoveViaOp {
    const op: RemoveViaOp = {
      ...this.makeOpHeader(),
      type: "remove_via",
      viaId,
    };
    this.recordAndApplyOp(op);
    return structuredClone(op);
  }

  addComment(input: AddCommentInput): BoardComment {
    const commentId = input.id ?? `cmt_${this.peerId}_${++this.commentSeq}`;
    const header = this.makeOpHeader(input.timestampMs);
    const op: AddCommentOp = {
      ...header,
      type: "add_comment",
      commentId,
      author: input.author ?? this.peerId,
      xMm: input.xMm,
      yMm: input.yMm,
      layer: input.layer ?? "TopCopper",
      text: input.text,
      resolved: input.resolved ?? false,
    };
    if (input.refDes !== undefined) op.refDes = input.refDes;

    this.recordAndApplyOp(op);
    const created = this.getComments().find((c) => c.id === commentId);
    if (!created) {
      throw new Error(`Failed to materialize comment '${commentId}'`);
    }
    return created;
  }

  replyComment(input: ReplyCommentInput): BoardCommentReply;
  replyComment(commentId: string, text: string, author?: string): BoardCommentReply;
  replyComment(inputOrCommentId: ReplyCommentInput | string, text?: string, author?: string): BoardCommentReply {
    const normalized: ReplyCommentInput =
      typeof inputOrCommentId === "string"
        ? { commentId: inputOrCommentId, text: text ?? "", author }
        : inputOrCommentId;

    const replyId = normalized.id ?? `rpl_${this.peerId}_${++this.replySeq}`;
    const header = this.makeOpHeader(normalized.timestampMs);
    const op: ReplyCommentOp = {
      ...header,
      type: "reply_comment",
      commentId: normalized.commentId,
      replyId,
      author: normalized.author ?? this.peerId,
      text: normalized.text,
    };
    this.recordAndApplyOp(op);
    return {
      id: replyId,
      author: op.author,
      text: op.text,
      timestampMs: op.timestampMs,
    };
  }

  resolveComment(commentId: string, resolved = true): ResolveCommentOp {
    const op: ResolveCommentOp = {
      ...this.makeOpHeader(),
      type: "resolve_comment",
      commentId,
      resolved,
    };
    this.recordAndApplyOp(op);
    return structuredClone(op);
  }

  // ── CRDT Replication ──

  exportOpsSince(lamport: number): PcbCollabOp[] {
    const filtered = this.opLog.filter((op) => op.lamport > lamport);
    filtered.sort((a, b) => compareStamp(a, b));
    return filtered.map((op) => structuredClone(op));
  }

  mergeRemoteOps(ops: readonly PcbCollabOp[]): { applied: number; ignored: number } {
    let applied = 0;
    let ignored = 0;

    for (const rawOp of ops) {
      if (this.seenOpIds.has(rawOp.opId)) {
        ignored += 1;
        continue;
      }
      const op = structuredClone(rawOp);
      this.seenOpIds.add(op.opId);
      this.opLog.push(op);
      if (op.lamport > this.lamport) {
        this.lamport = op.lamport;
      }

      if (this.applyOp(op)) {
        applied += 1;
      } else {
        ignored += 1;
      }
    }

    return { applied, ignored };
  }

  // ── Materialized Views ──

  getLayout(): PCBLayout {
    const layout = structuredClone(this.baseLayout);

    // Apply winning component placements to netlist components.
    for (const comp of layout.netlist.components) {
      const reg = this.placementRegs.get(comp.name);
      if (!reg) continue;
      if (comp.placement) {
        comp.placement.x = reg.x;
        comp.placement.y = reg.y;
        comp.placement.angle = reg.angle;
      } else {
        const base = this.componentBaselines.get(comp.name);
        comp.placement = {
          footprint: base?.footprint ?? null,
          layer: base?.layer ?? "TopCopper",
          x: reg.x,
          y: reg.y,
          angle: reg.angle,
        };
      }
    }

    // Transform pads deterministically from baseLayout using winning placement.
    for (const pad of layout.pads) {
      const reg = this.placementRegs.get(pad.component);
      if (!reg) continue;
      const base = this.componentBaselines.get(pad.component) ?? {
        x: 0,
        y: 0,
        angle: 0,
        hadPlacement: false,
        layer: pad.layer,
        footprint: null,
      };
      const deltaAngle = reg.angle - base.angle;
      pad.center = transformPoint(pad.center[0], pad.center[1], base.x, base.y, reg.x, reg.y, deltaAngle);
      if (deltaAngle !== 0) {
        pad.rotation = normalizeDeg((pad.rotation ?? 0) + deltaAngle);
      }
    }

    // Transform BOM fabPolygon if present for moved components.
    if (layout.bom) {
      for (const [refDes, reg] of this.placementRegs) {
        const bomEntry = layout.bom[refDes];
        if (!bomEntry?.fabPolygon) continue;
        const base = this.componentBaselines.get(refDes);
        if (!base) continue;
        const deltaAngle = reg.angle - base.angle;
        bomEntry.fabPolygon = bomEntry.fabPolygon.map(([px, py]) =>
          transformPoint(px, py, base.x, base.y, reg.x, reg.y, deltaAngle),
        );
      }
    }

    // Materialize active tracks in deterministic canonical order.
    layout.traces = this.getActiveTrackEntries().map((e) => cloneTrace(e.trace!));
    // Materialize active vias in deterministic canonical order.
    layout.vias = this.getActiveViaEntries().map((e) => cloneVia(e.via!));

    return layout;
  }

  getComments(): BoardComment[] {
    const active: Array<{ stamp: CrdtStamp; comment: BoardComment }> = [];
    for (const entry of this.commentMap.values()) {
      if (!entry.createStamp || !entry.base) continue;

      const resolved =
        entry.resolveStamp !== undefined && compareStamp(entry.resolveStamp, entry.createStamp) >= 0
          ? (entry.resolvedValue ?? entry.base.initialResolved)
          : entry.base.initialResolved;

      const sortedReplies = Array.from(entry.replies.values())
        .sort((a, b) => compareStamp(a.stamp, b.stamp))
        .map((r) => ({ ...r.reply }));

      const comment: BoardComment = {
        id: entry.id,
        author: entry.base.author,
        xMm: entry.base.xMm,
        yMm: entry.base.yMm,
        layer: entry.base.layer,
        text: entry.base.text,
        resolved,
        timestampMs: entry.base.timestampMs,
        replies: sortedReplies,
      };
      if (entry.base.refDes !== undefined) {
        comment.refDes = entry.base.refDes;
      }

      active.push({ stamp: entry.createStamp, comment });
    }

    active.sort((a, b) => compareStamp(a.stamp, b.stamp));
    return active.map((item) => item.comment);
  }

  // ── Time Machine ──

  createSnapshot(label: string): TimeMachineSnapshot {
    const id = `snap_${this.peerId}_${++this.snapshotSeq}`;
    const layout = this.getLayout();
    const comments = this.getComments();

    const snapshot: TimeMachineSnapshot = {
      id,
      label,
      lamport: this.lamport,
      createdAtMs: Date.now(),
      layout,
      comments,
    };

    const placements = new Map<string, { x: number; y: number; angle: number }>();
    for (const comp of layout.netlist.components) {
      const pos = this.getCurrentPlacement(comp.name);
      placements.set(comp.name, { ...pos });
    }
    for (const [refDes] of this.placementRegs) {
      if (!placements.has(refDes)) {
        placements.set(refDes, { ...this.getCurrentPlacement(refDes) });
      }
    }

    const tracks = new Map<string, TraceSegment>();
    for (const entry of this.getActiveTrackEntries()) {
      tracks.set(entry.trackId, cloneTrace(entry.trace!));
    }

    const vias = new Map<string, ViaDefinition>();
    for (const entry of this.getActiveViaEntries()) {
      vias.set(entry.viaId, cloneVia(entry.via!));
    }

    const record: SnapshotRecord = {
      snapshot,
      placements,
      tracks,
      vias,
      comments: comments.map(cloneComment),
    };
    this.snapshots.push(record);
    this.snapshotById.set(id, record);

    return this.cloneSnapshot(snapshot);
  }

  listSnapshots(): TimeMachineSnapshot[] {
    return this.snapshots.map((r) => this.cloneSnapshot(r.snapshot));
  }

  diffSnapshots(idA: string, idB: string): SnapshotDiff {
    const recA = this.snapshotById.get(idA);
    if (!recA) throw new Error(`Snapshot '${idA}' not found`);
    const recB = this.snapshotById.get(idB);
    if (!recB) throw new Error(`Snapshot '${idB}' not found`);

    const allRefDes = new Set<string>([...recA.placements.keys(), ...recB.placements.keys()]);
    const movedComponents: SnapshotDiff["movedComponents"] = [];
    for (const refDes of allRefDes) {
      const pA = recA.placements.get(refDes) ?? { x: 0, y: 0, angle: 0 };
      const pB = recB.placements.get(refDes) ?? { x: 0, y: 0, angle: 0 };
      if (pA.x !== pB.x || pA.y !== pB.y || pA.angle !== pB.angle) {
        movedComponents.push({
          refDes,
          from: [pA.x, pA.y, pA.angle],
          to: [pB.x, pB.y, pB.angle],
        });
      }
    }

    let addedTraces = 0;
    let removedTraces = 0;
    for (const [trackId, traceB] of recB.tracks) {
      const traceA = recA.tracks.get(trackId);
      if (!traceA) {
        addedTraces += 1;
      } else if (!tracesEqual(traceA, traceB)) {
        addedTraces += 1;
        removedTraces += 1;
      }
    }
    for (const trackId of recA.tracks.keys()) {
      if (!recB.tracks.has(trackId)) {
        removedTraces += 1;
      }
    }

    let addedVias = 0;
    let removedVias = 0;
    for (const [viaId, viaB] of recB.vias) {
      const viaA = recA.vias.get(viaId);
      if (!viaA) {
        addedVias += 1;
      } else if (!viasEqual(viaA, viaB)) {
        addedVias += 1;
        removedVias += 1;
      }
    }
    for (const viaId of recA.vias.keys()) {
      if (!recB.vias.has(viaId)) {
        removedVias += 1;
      }
    }

    const commentIdsA = new Set(recA.comments.map((c) => c.id));
    let addedComments = 0;
    for (const comment of recB.comments) {
      if (!commentIdsA.has(comment.id)) {
        addedComments += 1;
      }
    }

    return {
      fromId: idA,
      toId: idB,
      movedComponents,
      addedTraces,
      removedTraces,
      addedVias,
      removedVias,
      addedComments,
    };
  }

  rollbackToSnapshot(id: string): TimeMachineSnapshot {
    const target = this.snapshotById.get(id);
    if (!target) throw new Error(`Snapshot '${id}' not found`);

    // 1. Restore component placements via CRDT move ops.
    const allRefDes = new Set<string>([...target.placements.keys(), ...this.placementRegs.keys()]);
    for (const refDes of allRefDes) {
      const desired = target.placements.get(refDes) ?? this.getBaselinePlacement(refDes);
      const current = this.getCurrentPlacement(refDes);
      if (desired.x !== current.x || desired.y !== current.y || desired.angle !== current.angle) {
        this.moveComponent(refDes, desired.x, desired.y, desired.angle);
      }
    }

    // 2. Restore tracks via CRDT remove/add ops.
    const currentTracks = new Map<string, TraceSegment>();
    for (const entry of this.getActiveTrackEntries()) {
      currentTracks.set(entry.trackId, entry.trace!);
    }
    for (const trackId of currentTracks.keys()) {
      if (!target.tracks.has(trackId)) {
        this.removeTrack(trackId);
      }
    }
    for (const [trackId, desiredTrace] of target.tracks) {
      const currentTrace = currentTracks.get(trackId);
      if (!currentTrace || !tracesEqual(currentTrace, desiredTrace)) {
        this.addTrack(trackId, desiredTrace);
      }
    }

    // 3. Restore vias via CRDT remove/add ops.
    const currentVias = new Map<string, ViaDefinition>();
    for (const entry of this.getActiveViaEntries()) {
      currentVias.set(entry.viaId, entry.via!);
    }
    for (const viaId of currentVias.keys()) {
      if (!target.vias.has(viaId)) {
        this.removeVia(viaId);
      }
    }
    for (const [viaId, desiredVia] of target.vias) {
      const currentVia = currentVias.get(viaId);
      if (!currentVia || !viasEqual(currentVia, desiredVia)) {
        this.addVia(viaId, desiredVia);
      }
    }

    // 4. Restore comment resolution states via CRDT resolve ops.
    const currentComments = new Map(this.getComments().map((c) => [c.id, c]));
    for (const targetComment of target.comments) {
      const currentComment = currentComments.get(targetComment.id);
      if (currentComment && currentComment.resolved !== targetComment.resolved) {
        this.resolveComment(targetComment.id, targetComment.resolved);
      }
    }

    return this.createSnapshot(`Rollback to ${target.snapshot.label}`);
  }

  // ── Internal Helpers ──

  private deriveBaseline(comp: NetlistComponent, pads: readonly PadDefinition[]): ComponentBaseline {
    if (comp.placement) {
      return {
        x: comp.placement.x,
        y: comp.placement.y,
        angle: comp.placement.angle,
        hadPlacement: true,
        layer: comp.placement.layer,
        footprint: comp.placement.footprint,
      };
    }
    const [cx, cy] = computePadCentroid(pads);
    return {
      x: cx,
      y: cy,
      angle: 0,
      hadPlacement: false,
      layer: pads[0]?.layer ?? "TopCopper",
      footprint: null,
    };
  }

  private getBaselinePlacement(refDes: string): ComponentPlacement {
    const base = this.componentBaselines.get(refDes);
    if (base) {
      return {
        footprint: base.footprint,
        layer: base.layer,
        x: base.x,
        y: base.y,
        angle: base.angle,
      };
    }
    return { footprint: null, layer: "TopCopper", x: 0, y: 0, angle: 0 };
  }

  private getCurrentPlacement(refDes: string): { x: number; y: number; angle: number } {
    const reg = this.placementRegs.get(refDes);
    if (reg) return { x: reg.x, y: reg.y, angle: reg.angle };
    const base = this.componentBaselines.get(refDes);
    if (base) return { x: base.x, y: base.y, angle: base.angle };
    return { x: 0, y: 0, angle: 0 };
  }

  private makeOpHeader(timestampMs?: number): PcbCollabOpBase {
    this.lamport += 1;
    const seq = ++this.opSeq;
    return {
      opId: `${this.peerId}:${this.lamport}:${seq}`,
      lamport: this.lamport,
      peerId: this.peerId,
      timestampMs: timestampMs ?? Date.now(),
    };
  }

  private recordAndApplyOp(op: PcbCollabOp): void {
    this.seenOpIds.add(op.opId);
    this.opLog.push(op);
    this.applyOp(op);
  }

  private applyOp(op: PcbCollabOp): boolean {
    const stamp: CrdtStamp = { lamport: op.lamport, peerId: op.peerId, opId: op.opId };

    switch (op.type) {
      case "move_component": {
        const existing = this.placementRegs.get(op.refDes);
        if (!existing || compareStamp(stamp, existing.stamp) > 0) {
          this.placementRegs.set(op.refDes, {
            stamp,
            x: op.x,
            y: op.y,
            angle: op.angle,
          });
          return true;
        }
        return false;
      }

      case "add_track": {
        let entry = this.trackSet.get(op.trackId);
        if (!entry) {
          entry = { trackId: op.trackId };
          this.trackSet.set(op.trackId, entry);
        }
        if (!entry.addStamp || compareStamp(stamp, entry.addStamp) > 0) {
          entry.addStamp = stamp;
          entry.trace = cloneTrace(op.trace);
          return entry.removeStamp === undefined || compareStamp(stamp, entry.removeStamp) > 0;
        }
        return false;
      }

      case "remove_track": {
        let entry = this.trackSet.get(op.trackId);
        if (!entry) {
          entry = { trackId: op.trackId };
          this.trackSet.set(op.trackId, entry);
        }
        if (!entry.removeStamp || compareStamp(stamp, entry.removeStamp) > 0) {
          entry.removeStamp = stamp;
          return entry.addStamp === undefined || compareStamp(stamp, entry.addStamp) > 0;
        }
        return false;
      }

      case "add_via": {
        let entry = this.viaSet.get(op.viaId);
        if (!entry) {
          entry = { viaId: op.viaId };
          this.viaSet.set(op.viaId, entry);
        }
        if (!entry.addStamp || compareStamp(stamp, entry.addStamp) > 0) {
          entry.addStamp = stamp;
          entry.via = cloneVia(op.via);
          return entry.removeStamp === undefined || compareStamp(stamp, entry.removeStamp) > 0;
        }
        return false;
      }

      case "remove_via": {
        let entry = this.viaSet.get(op.viaId);
        if (!entry) {
          entry = { viaId: op.viaId };
          this.viaSet.set(op.viaId, entry);
        }
        if (!entry.removeStamp || compareStamp(stamp, entry.removeStamp) > 0) {
          entry.removeStamp = stamp;
          return entry.addStamp === undefined || compareStamp(stamp, entry.addStamp) > 0;
        }
        return false;
      }

      case "add_comment": {
        let entry = this.commentMap.get(op.commentId);
        if (!entry) {
          entry = { id: op.commentId, replies: new Map() };
          this.commentMap.set(op.commentId, entry);
        }
        if (!entry.createStamp || compareStamp(stamp, entry.createStamp) > 0) {
          entry.createStamp = stamp;
          entry.base = {
            author: op.author,
            xMm: op.xMm,
            yMm: op.yMm,
            layer: op.layer,
            text: op.text,
            initialResolved: op.resolved,
            timestampMs: op.timestampMs,
          };
          if (op.refDes !== undefined) entry.base.refDes = op.refDes;
          return true;
        }
        return false;
      }

      case "reply_comment": {
        let entry = this.commentMap.get(op.commentId);
        if (!entry) {
          entry = { id: op.commentId, replies: new Map() };
          this.commentMap.set(op.commentId, entry);
        }
        const existingReply = entry.replies.get(op.replyId);
        if (!existingReply || compareStamp(stamp, existingReply.stamp) > 0) {
          entry.replies.set(op.replyId, {
            stamp,
            reply: {
              id: op.replyId,
              author: op.author,
              text: op.text,
              timestampMs: op.timestampMs,
            },
          });
          return true;
        }
        return false;
      }

      case "resolve_comment": {
        let entry = this.commentMap.get(op.commentId);
        if (!entry) {
          entry = { id: op.commentId, replies: new Map() };
          this.commentMap.set(op.commentId, entry);
        }
        if (!entry.resolveStamp || compareStamp(stamp, entry.resolveStamp) > 0) {
          entry.resolveStamp = stamp;
          entry.resolvedValue = op.resolved;
          return true;
        }
        return false;
      }
    }
  }

  private getActiveTrackEntries(): TrackCrdtEntry[] {
    const active: TrackCrdtEntry[] = [];
    for (const entry of this.trackSet.values()) {
      if (
        entry.addStamp !== undefined &&
        entry.trace !== undefined &&
        (entry.removeStamp === undefined || compareStamp(entry.addStamp, entry.removeStamp) > 0)
      ) {
        active.push(entry);
      }
    }
    active.sort((a, b) => {
      const cmp = compareStamp(a.addStamp!, b.addStamp!);
      if (cmp !== 0) return cmp;
      return a.trackId < b.trackId ? -1 : a.trackId > b.trackId ? 1 : 0;
    });
    return active;
  }

  private getActiveViaEntries(): ViaCrdtEntry[] {
    const active: ViaCrdtEntry[] = [];
    for (const entry of this.viaSet.values()) {
      if (
        entry.addStamp !== undefined &&
        entry.via !== undefined &&
        (entry.removeStamp === undefined || compareStamp(entry.addStamp, entry.removeStamp) > 0)
      ) {
        active.push(entry);
      }
    }
    active.sort((a, b) => {
      const cmp = compareStamp(a.addStamp!, b.addStamp!);
      if (cmp !== 0) return cmp;
      return a.viaId < b.viaId ? -1 : a.viaId > b.viaId ? 1 : 0;
    });
    return active;
  }

  private cloneSnapshot(snap: TimeMachineSnapshot): TimeMachineSnapshot {
    return {
      id: snap.id,
      label: snap.label,
      lamport: snap.lamport,
      createdAtMs: snap.createdAtMs,
      layout: structuredClone(snap.layout),
      comments: snap.comments.map(cloneComment),
    };
  }
}
