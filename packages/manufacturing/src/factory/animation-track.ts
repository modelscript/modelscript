// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FactoryLayoutModel } from "./layout-types.js";

/** Entity category animated in a factory digital-twin timeline. */
export type AnimationEntityKind = "workpiece" | "agv" | "robot" | "station";

/** Discrete simulation or telemetry event input for animation compilation. */
export interface AnimationEventInput {
  timeSec: number;
  entityId: string;
  entityKind: AnimationEntityKind;
  stationId?: string | undefined;
  positionMm?: [number, number, number] | undefined;
  state: string;
}

/** Sampled 3D pose and semantic status color at a timestamp on an animation track. */
export interface AnimationKeyframe {
  timeSec: number;
  positionMm: [number, number, number];
  rotationDeg: [number, number, number];
  state: string;
  colorHex: string;
}

/** Time-ordered animation keyframes for a single factory entity. */
export interface EntityAnimationTrack {
  entityId: string;
  entityKind: AnimationEntityKind;
  keyframes: readonly AnimationKeyframe[];
}

/** Compiled multi-entity animation bundle for a factory layout. */
export interface FactoryAnimationBundle {
  factoryId: string;
  durationSec: number;
  tracks: readonly EntityAnimationTrack[];
}

function stateToColorHex(state: string): string {
  const s = state.trim().toLowerCase();
  if (s.includes("fault") || s.includes("error") || s.includes("fail") || s.includes("alarm") || s.includes("scrap")) {
    return "#EF4444";
  }
  if (s.includes("warn") || s.includes("block") || s.includes("starv") || s.includes("pause") || s.includes("hold")) {
    return "#F59E0B";
  }
  if (s.includes("mov") || s.includes("transit") || s.includes("transport") || s.includes("deliver")) {
    return "#3B82F6";
  }
  if (
    s.includes("active") ||
    s.includes("run") ||
    s.includes("machin") ||
    s.includes("process") ||
    s.includes("busy") ||
    s.includes("print") ||
    s.includes("tend") ||
    s.includes("load")
  ) {
    return "#22C55E";
  }
  if (s.includes("complete") || s.includes("done") || s.includes("ship") || s.includes("pass")) {
    return "#10B981";
  }
  if (s.includes("setup") || s.includes("calibrat") || s.includes("home")) {
    return "#A855F7";
  }
  if (s.includes("idle") || s.includes("wait") || s.includes("queue") || s.includes("buffer")) {
    return "#94A3B8";
  }
  return "#64748B";
}

function resolveLocationById(layout: FactoryLayoutModel, targetId: string): [number, number, number] | undefined {
  if (targetId === "loading-dock") {
    return [...layout.shell.loadingDockMm];
  }
  if (targetId === "shipping-dock") {
    return [...layout.shell.shippingDockMm];
  }

  const byInstance = layout.stations.find((s) => s.instanceId === targetId);
  if (byInstance) return [...byInstance.positionMm];

  const byStation = layout.stations.find((s) => s.stationId === targetId);
  if (byStation) return [...byStation.positionMm];

  const byBuffer = layout.buffers.find((b) => b.bufferId === targetId);
  if (byBuffer) return [...byBuffer.positionMm];

  const byRobot = layout.robots.find((r) => r.robotId === targetId);
  if (byRobot) return [...byRobot.positionMm];

  return undefined;
}

function resolveEventPosition(layout: FactoryLayoutModel, event: AnimationEventInput): [number, number, number] {
  if (event.positionMm !== undefined) {
    return [event.positionMm[0], event.positionMm[1], event.positionMm[2]];
  }
  if (event.stationId !== undefined) {
    const resolved = resolveLocationById(layout, event.stationId);
    if (resolved) return resolved;
  }
  const byEntity = resolveLocationById(layout, event.entityId);
  if (byEntity) return byEntity;
  return [0, 0, 0];
}

/**
 * Compile discrete workpiece, AGV, robot, and station timeline events against a
 * placed `FactoryLayoutModel` into sorted per-entity 3D animation keyframe tracks.
 */
export function compileFactoryAnimationBundle(
  layout: FactoryLayoutModel,
  events: readonly AnimationEventInput[],
): FactoryAnimationBundle {
  const grouped = new Map<string, { entityKind: AnimationEntityKind; events: AnimationEventInput[] }>();

  for (const ev of events) {
    const existing = grouped.get(ev.entityId);
    if (existing) {
      existing.events.push(ev);
    } else {
      grouped.set(ev.entityId, { entityKind: ev.entityKind, events: [ev] });
    }
  }

  const tracks: EntityAnimationTrack[] = [];
  let maxTimeSec = 0;

  for (const [entityId, entry] of grouped) {
    const sortedEvents = entry.events
      .map((ev, idx) => ({ ev, idx }))
      .sort((a, b) => {
        const dt = a.ev.timeSec - b.ev.timeSec;
        return dt !== 0 ? dt : a.idx - b.idx;
      })
      .map((pair) => pair.ev);

    const keyframes: AnimationKeyframe[] = [];
    let lastYawDeg = 0;

    for (let i = 0; i < sortedEvents.length; i++) {
      const ev = sortedEvents[i];
      if (!ev) continue;
      if (ev.timeSec > maxTimeSec) {
        maxTimeSec = ev.timeSec;
      }

      const pos = resolveEventPosition(layout, ev);
      if (i > 0) {
        const prevKf = keyframes[i - 1];
        if (prevKf) {
          const dx = pos[0] - prevKf.positionMm[0];
          const dy = pos[1] - prevKf.positionMm[1];
          if (Math.hypot(dx, dy) > 1e-3) {
            lastYawDeg = Math.round(((Math.atan2(dy, dx) * 180) / Math.PI) * 100) / 100;
          }
        }
      }

      keyframes.push({
        timeSec: ev.timeSec,
        positionMm: pos,
        rotationDeg: [0, 0, lastYawDeg],
        state: ev.state,
        colorHex: stateToColorHex(ev.state),
      });
    }

    tracks.push({
      entityId,
      entityKind: entry.entityKind,
      keyframes,
    });
  }

  tracks.sort((a, b) => {
    const kindDiff = a.entityKind.localeCompare(b.entityKind);
    if (kindDiff !== 0) return kindDiff;
    return a.entityId.localeCompare(b.entityId);
  });

  return {
    factoryId: layout.factoryId,
    durationSec: maxTimeSec,
    tracks,
  };
}
