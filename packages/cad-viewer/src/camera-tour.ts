// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Structure-driven 3D camera flythrough tour types, Catmull-Rom spline sampler,
 * and generic component-bounds fallback tour generator.
 */

import { formatFeatureControlFrameText, type GdtOverlayPayload } from "@modelscript/cad";
import type { CadComponent, CadSceneBounds } from "./cad-viewer-helpers";

export interface GenericCameraTourOptions {
  gdtOverlay?: GdtOverlayPayload | null | undefined;
  showGdt?: boolean | undefined;
}

export type CameraTourEasing = "auto" | "linear" | "ease-in" | "ease-out" | "smooth";

export type CameraTourPartVisibility = "visible" | "ghost" | "hidden";

export interface CameraTourSectionPlane {
  axis: "x" | "y" | "z";
  offset?: number | undefined;
  autoSweep?: boolean | undefined;
}

export interface CameraTourStop {
  id: string;
  label: string;
  subtitle?: string | undefined;
  position: [number, number, number];
  target: [number, number, number];
  /** Transition time (seconds) to fly into this stop from the previous stop. */
  durationSec: number;
  /** Optional dwell time (seconds) held at this stop before continuing. */
  holdSec?: number | undefined;
  /** Segment easing mode into this stop ("auto" picks linear across holdSec:0 waypoints). */
  easing?: CameraTourEasing | undefined;
  /** Optional component name associated with this stop. */
  highlightComponent?: string | undefined;
  /** Optional per-component visibility overrides active while traversing/dwelling on this stop. */
  partVisibility?: Record<string, CameraTourPartVisibility> | undefined;
  /** Optional section-cutting plane activated while dwelling at this stop. */
  sectionPlane?: CameraTourSectionPlane | undefined;
}

export interface CameraTour {
  id: string;
  title: string;
  sourceFormat?: string | undefined;
  stops: CameraTourStop[];
  loop?: boolean | undefined;
}

export interface CameraTourSample {
  position: [number, number, number];
  target: [number, number, number];
  activeStopIndex: number;
  activeStop: CameraTourStop;
  /** Normalized overall tour progress in [0, 1]. */
  progress: number;
  finished: boolean;
}

interface SegmentTimeline {
  kind: "hold" | "travel";
  startTime: number;
  endTime: number;
  fromIndex: number;
  toIndex: number;
  activeStopIndex: number;
}

function catmullRomScalar(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
}

function catmullRomVec3(
  p0: readonly [number, number, number],
  p1: readonly [number, number, number],
  p2: readonly [number, number, number],
  p3: readonly [number, number, number],
  t: number,
): [number, number, number] {
  return [
    catmullRomScalar(p0[0], p1[0], p2[0], p3[0], t),
    catmullRomScalar(p0[1], p1[1], p2[1], p3[1], t),
    catmullRomScalar(p0[2], p1[2], p2[2], p3[2], t),
  ];
}

function smoothstep(t: number): number {
  const u = Math.max(0, Math.min(1, t));
  return u * u * (3 - 2 * u);
}

function easeSegmentParameter(
  rawU: number,
  mode: CameraTourEasing | undefined,
  fromHoldSec: number,
  toHoldSec: number,
): number {
  const clamped = Math.max(0, Math.min(1, rawU));
  const resolved: Exclude<CameraTourEasing, "auto"> =
    mode && mode !== "auto"
      ? mode
      : fromHoldSec <= 0 && toHoldSec <= 0
        ? "linear"
        : fromHoldSec > 0 && toHoldSec <= 0
          ? "ease-in"
          : fromHoldSec <= 0 && toHoldSec > 0
            ? "ease-out"
            : "smooth";
  switch (resolved) {
    case "linear":
      return clamped;
    case "ease-in":
      return clamped * clamped;
    case "ease-out": {
      const inv = 1 - clamped;
      return 1 - inv * inv;
    }
    case "smooth":
    default:
      return smoothstep(clamped);
  }
}

function sanitizeVec3(v: readonly [number, number, number]): [number, number, number] {
  return [Number.isFinite(v[0]) ? v[0] : 0, Number.isFinite(v[1]) ? v[1] : 0, Number.isFinite(v[2]) ? v[2] : 0];
}

function getStopHoldSec(stop: CameraTourStop): number {
  return Math.max(0, Number.isFinite(stop.holdSec) ? (stop.holdSec ?? 0) : 1.1);
}

function getStopTravelSec(stop: CameraTourStop): number {
  return Math.max(0.25, Number.isFinite(stop.durationSec) ? stop.durationSec : 2.2);
}

function buildTimeline(
  tour: CameraTour,
  loop: boolean,
): { segments: SegmentTimeline[]; totalDuration: number; arrivalTimes: number[] } {
  const stops = tour.stops;
  const n = stops.length;
  const segments: SegmentTimeline[] = [];
  const arrivalTimes: number[] = new Array<number>(n).fill(0);
  if (n === 0) {
    return { segments, totalDuration: 0, arrivalTimes };
  }

  let cursor = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0) {
      const travelSec = getStopTravelSec(stops[i]!);
      segments.push({
        kind: "travel",
        startTime: cursor,
        endTime: cursor + travelSec,
        fromIndex: i - 1,
        toIndex: i,
        activeStopIndex: i,
      });
      cursor += travelSec;
    }
    arrivalTimes[i] = cursor;

    const holdSec = getStopHoldSec(stops[i]!);
    if (holdSec > 0 || n === 1) {
      const effectiveHold = n === 1 && holdSec <= 0 ? getStopTravelSec(stops[0]!) : holdSec;
      segments.push({
        kind: "hold",
        startTime: cursor,
        endTime: cursor + effectiveHold,
        fromIndex: i,
        toIndex: i,
        activeStopIndex: i,
      });
      cursor += effectiveHold;
    }
  }

  if (loop && n > 1) {
    const returnSec = getStopTravelSec(stops[0]!);
    segments.push({
      kind: "travel",
      startTime: cursor,
      endTime: cursor + returnSec,
      fromIndex: n - 1,
      toIndex: 0,
      activeStopIndex: 0,
    });
    cursor += returnSec;
  }

  return { segments, totalDuration: Math.max(0.001, cursor), arrivalTimes };
}

/**
 * Computes the total duration (in seconds) of a camera tour.
 */
export function getCameraTourTotalDuration(tour: CameraTour, loopOverride?: boolean): number {
  if (!tour.stops || tour.stops.length === 0) return 0;
  const loop = loopOverride ?? Boolean(tour.loop);
  return buildTimeline(tour, loop).totalDuration;
}

/**
 * Returns the elapsed timestamp (in seconds) where the camera arrives at `stopIndex`.
 */
export function getCameraTourStopArrivalTime(tour: CameraTour, stopIndex: number, loopOverride?: boolean): number {
  if (!tour.stops || tour.stops.length === 0) return 0;
  const clamped = Math.max(0, Math.min(tour.stops.length - 1, Math.floor(stopIndex)));
  const loop = loopOverride ?? Boolean(tour.loop);
  const { arrivalTimes } = buildTimeline(tour, loop);
  return arrivalTimes[clamped] ?? 0;
}

/**
 * Samples a `CameraTour` at `elapsedSec` using smooth Catmull-Rom spline interpolation
 * across stop positions and look-at targets.
 */
export function sampleCameraTour(
  tour: CameraTour,
  elapsedSec: number,
  loopOverride?: boolean,
  reducedMotion = false,
): CameraTourSample | null {
  const stops = tour.stops;
  const n = stops.length;
  if (n === 0) return null;

  const loop = loopOverride ?? Boolean(tour.loop);
  const { segments, totalDuration } = buildTimeline(tour, loop);

  if (n === 1) {
    const only = stops[0]!;
    const pos = sanitizeVec3(only.position);
    const tgt = sanitizeVec3(only.target);
    const rawElapsed = Math.max(0, Number.isFinite(elapsedSec) ? elapsedSec : 0);
    const wrapped = loop ? rawElapsed % totalDuration : Math.min(rawElapsed, totalDuration);
    return {
      position: pos,
      target: tgt,
      activeStopIndex: 0,
      activeStop: only,
      progress: totalDuration > 0 ? Math.min(1, wrapped / totalDuration) : 1,
      finished: !loop && rawElapsed >= totalDuration,
    };
  }

  const safeElapsed = Math.max(0, Number.isFinite(elapsedSec) ? elapsedSec : 0);
  const finished = !loop && safeElapsed >= totalDuration;
  const t = loop
    ? ((safeElapsed % totalDuration) + totalDuration) % totalDuration
    : Math.min(safeElapsed, totalDuration);

  if (finished) {
    const lastIdx = n - 1;
    const last = stops[lastIdx]!;
    return {
      position: sanitizeVec3(last.position),
      target: sanitizeVec3(last.target),
      activeStopIndex: lastIdx,
      activeStop: last,
      progress: 1,
      finished: true,
    };
  }

  let activeSeg = segments[segments.length - 1]!;
  for (const seg of segments) {
    if (t <= seg.endTime) {
      activeSeg = seg;
      break;
    }
  }

  if (activeSeg.kind === "hold" || reducedMotion) {
    const idx = activeSeg.kind === "hold" ? activeSeg.fromIndex : activeSeg.toIndex;
    const stop = stops[idx]!;
    return {
      position: sanitizeVec3(stop.position),
      target: sanitizeVec3(stop.target),
      activeStopIndex: activeSeg.activeStopIndex,
      activeStop: stop,
      progress: Math.min(1, t / totalDuration),
      finished: false,
    };
  }

  const i1 = activeSeg.fromIndex;
  const i2 = activeSeg.toIndex;
  const i0 = loop ? (i1 - 1 + n) % n : Math.max(0, i1 - 1);
  const i3 = loop ? (i2 + 1) % n : Math.min(n - 1, i2 + 1);

  const s0 = stops[i0]!;
  const s1 = stops[i1]!;
  const s2 = stops[i2]!;
  const s3 = stops[i3]!;

  const segSpan = Math.max(1e-6, activeSeg.endTime - activeSeg.startTime);
  const rawU = (t - activeSeg.startTime) / segSpan;
  const u = easeSegmentParameter(rawU, s2.easing, getStopHoldSec(s1), getStopHoldSec(s2));

  const pos = catmullRomVec3(
    sanitizeVec3(s0.position),
    sanitizeVec3(s1.position),
    sanitizeVec3(s2.position),
    sanitizeVec3(s3.position),
    u,
  );
  const tgt = catmullRomVec3(
    sanitizeVec3(s0.target),
    sanitizeVec3(s1.target),
    sanitizeVec3(s2.target),
    sanitizeVec3(s3.target),
    u,
  );

  return {
    position: sanitizeVec3(pos),
    target: sanitizeVec3(tgt),
    activeStopIndex: activeSeg.activeStopIndex,
    activeStop: stops[activeSeg.activeStopIndex]!,
    progress: Math.min(1, t / totalDuration),
    finished: false,
  };
}

interface ComponentBoxInfo {
  name: string;
  label: string;
  subtitle?: string | undefined;
  highlightComponent: string;
  center: [number, number, number];
  min: [number, number, number];
  max: [number, number, number];
  radius: number;
  volume: number;
}

function computeComponentWorldBox(comp: CadComponent): ComponentBoxInfo {
  const p = comp.cad.position ?? [0, 0, 0];
  const s = comp.cad.scale ?? [1, 1, 1];
  const verts = comp.proceduralMesh?.vertices;
  if (verts && verts.length >= 3) {
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < verts.length; i += 3) {
      const vx = verts[i]! * s[0] + p[0];
      const vy = verts[i + 1]! * s[1] + p[1];
      const vz = verts[i + 2]! * s[2] + p[2];
      if (vx < minX) minX = vx;
      if (vy < minY) minY = vy;
      if (vz < minZ) minZ = vz;
      if (vx > maxX) maxX = vx;
      if (vy > maxY) maxY = vy;
      if (vz > maxZ) maxZ = vz;
    }
    const dx = Math.max(0.01, maxX - minX);
    const dy = Math.max(0.01, maxY - minY);
    const dz = Math.max(0.01, maxZ - minZ);
    return {
      name: comp.name,
      label: formatPartLabel(comp.name),
      highlightComponent: comp.name,
      center: [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5],
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      radius: Math.max(0.25, Math.hypot(dx, dy, dz) * 0.5),
      volume: dx * dy * dz,
    };
  }
  const scaleRadius = Math.max(0.5, Math.hypot(s[0], s[1], s[2]) * 0.6);
  return {
    name: comp.name,
    label: formatPartLabel(comp.name),
    highlightComponent: comp.name,
    center: [p[0], p[1], p[2]],
    min: [p[0] - scaleRadius, p[1] - scaleRadius, p[2] - scaleRadius],
    max: [p[0] + scaleRadius, p[1] + scaleRadius, p[2] + scaleRadius],
    radius: scaleRadius,
    volume: scaleRadius * scaleRadius * scaleRadius,
  };
}

function formatPartLabel(name: string): string {
  const leaf = name.split(/[/.]/).pop() ?? name;
  return leaf.replace(/_/g, " ");
}

function groupSubsystemBoxes(boxes: readonly ComponentBoxInfo[]): ComponentBoxInfo[] | null {
  const groups = new Map<string, ComponentBoxInfo[]>();
  for (const box of boxes) {
    const trimmed = box.name.replace(/^\/+/, "");
    const parts = trimmed.split(/[/.]/).filter(Boolean);
    if (parts.length < 2) return null;
    const prefix = parts[0]!;
    let list = groups.get(prefix);
    if (!list) {
      list = [];
      groups.set(prefix, list);
    }
    list.push(box);
  }
  if (groups.size < 2) return null;

  const merged: ComponentBoxInfo[] = [];
  for (const [prefix, list] of groups.entries()) {
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    let largest = list[0]!;
    for (const item of list) {
      if (item.volume > largest.volume) largest = item;
      if (item.min[0] < minX) minX = item.min[0];
      if (item.min[1] < minY) minY = item.min[1];
      if (item.min[2] < minZ) minZ = item.min[2];
      if (item.max[0] > maxX) maxX = item.max[0];
      if (item.max[1] > maxY) maxY = item.max[1];
      if (item.max[2] > maxZ) maxZ = item.max[2];
    }
    const dx = Math.max(0.01, maxX - minX);
    const dy = Math.max(0.01, maxY - minY);
    const dz = Math.max(0.01, maxZ - minZ);
    merged.push({
      name: prefix,
      label: `Subsystem: ${prefix.replace(/_/g, " ")}`,
      subtitle: `${list.length} ${list.length === 1 ? "part" : "parts"}`,
      highlightComponent: largest.name,
      center: [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5],
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      radius: Math.max(0.25, Math.hypot(dx, dy, dz) * 0.5),
      volume: dx * dy * dz,
    });
  }
  return merged;
}

/**
 * Generates a fallback structure-aware flythrough tour for any 3D `CadComponent[]`
 * assembly when no language-specific tour is provided, incorporating subsystem
 * grouping, GD&T metrology callouts, and `CADPort` connectors when available.
 */
export function buildGenericCameraTour(
  components: readonly CadComponent[],
  sceneBounds: CadSceneBounds,
  options?: GenericCameraTourOptions,
): CameraTour | null {
  if (components.length === 0 || !Number.isFinite(sceneBounds.radius) || sceneBounds.radius <= 0) {
    return null;
  }

  const [cx, cy, cz] = sceneBounds.center;
  const r = Math.max(0.5, sceneBounds.radius);
  const stops: CameraTourStop[] = [
    {
      id: "overview",
      label: "Assembly Overview",
      subtitle: `${components.length} ${components.length === 1 ? "part" : "parts"}`,
      position: [cx + r * 1.45, cy + r * 0.95, cz + r * 1.45],
      target: [cx, cy, cz],
      durationSec: 2.4,
      holdSec: 1.2,
    },
  ];

  const nonBackground = components.filter(
    (c) => c.shapeType !== "gdsii_substrate" && !/^(substrate|ground|floor|plane|baseplate)$/i.test(c.name),
  );
  const rawBoxes = (nonBackground.length > 0 ? nonBackground : components).map(computeComponentWorldBox);
  const subsystemBoxes = groupSubsystemBoxes(rawBoxes);
  const candidates = (subsystemBoxes ?? rawBoxes).sort((a, b) => b.volume - a.volume || b.radius - a.radius);

  const gdtEnabled = Boolean(options?.gdtOverlay && options?.showGdt !== false);
  const hasGdtCallouts = Boolean(gdtEnabled && options?.gdtOverlay && options.gdtOverlay.callouts.length > 0);
  const maxPartStops = hasGdtCallouts ? 2 : 4;

  const selected: ComponentBoxInfo[] = [];
  const minSeparation = r * 0.14;
  for (const cand of candidates) {
    if (selected.length >= maxPartStops) break;
    const tooClose = selected.some((prev) => {
      const dist = Math.hypot(
        cand.center[0] - prev.center[0],
        cand.center[1] - prev.center[1],
        cand.center[2] - prev.center[2],
      );
      return dist < minSeparation && selected.length > 0;
    });
    if (!tooClose || candidates.length <= maxPartStops) {
      selected.push(cand);
    }
  }

  const anglesDeg = [32, -48, 128, -135];
  selected.forEach((part, idx) => {
    const theta = ((anglesDeg[idx % anglesDeg.length] ?? 35) * Math.PI) / 180;
    const dist = Math.max(r * 0.45, part.radius * 2.35);
    const elev = Math.max(part.radius * 0.85, r * 0.25);
    stops.push({
      id: `part-${idx}-${part.name}`,
      label: part.label,
      subtitle: part.subtitle ?? `Component ${idx + 1} of ${selected.length}`,
      position: [
        part.center[0] + Math.cos(theta) * dist,
        part.center[1] + elev,
        part.center[2] + Math.sin(theta) * dist,
      ],
      target: part.center,
      durationSec: 2.3,
      holdSec: 1.1,
      highlightComponent: part.highlightComponent,
    });
  });

  if (gdtEnabled && options?.gdtOverlay) {
    const statusPriority = (s?: "PASS" | "MARGINAL" | "FAIL"): number =>
      s === "FAIL" ? 0 : s === "MARGINAL" ? 1 : s === "PASS" ? 2 : 3;
    const sortedCallouts = [...options.gdtOverlay.callouts]
      .sort((a, b) => statusPriority(a.status) - statusPriority(b.status))
      .slice(0, 3);
    sortedCallouts.forEach((callout, idx) => {
      const [ax, ay, az] = callout.anchor;
      const theta = ((42 + idx * 78) * Math.PI) / 180;
      const dist = Math.max(0.6, r * 0.42);
      const elev = Math.max(0.35, r * 0.25);
      const fcf = formatFeatureControlFrameText(callout);
      stops.push({
        id: `gdt-${idx}-${callout.id}`,
        label: `GD&T: ${callout.label}`,
        subtitle: callout.status ? `${fcf} · ${callout.status}` : fcf,
        position: [ax + Math.cos(theta) * dist, ay + elev, az + Math.sin(theta) * dist],
        target: [ax, ay, az],
        durationSec: 2.2,
        holdSec: 1.4,
      });
    });

    if (sortedCallouts.length < 3 && options.gdtOverlay.datums.length > 0) {
      const datum = options.gdtOverlay.datums[0]!;
      const [dx, dy, dz] = datum.anchor;
      const dist = Math.max(0.6, r * 0.44);
      stops.push({
        id: `gdt-datum-${datum.label}`,
        label: `Datum ${datum.label}: ${datum.name}`,
        subtitle: "GD&T primary datum reference",
        position: [dx + dist * 0.75, dy + Math.max(0.35, r * 0.28), dz + dist * 0.75],
        target: [dx, dy, dz],
        durationSec: 2.1,
        holdSec: 1.1,
      });
    }
  } else {
    // Showcase up to 2 mated CADPort connectors when no GD&T callouts are active
    let portCount = 0;
    for (const comp of components) {
      if (portCount >= 2) break;
      if (!comp.ports || comp.ports.length === 0) continue;
      const pBase = comp.cad.position ?? [0, 0, 0];
      for (const portEntry of comp.ports) {
        if (portCount >= 2) break;
        const off = portEntry.port.offsetPosition ?? [0, 0, 0];
        const px = pBase[0] + off[0];
        const py = pBase[1] + off[1];
        const pz = pBase[2] + off[2];
        const dist = Math.max(0.55, r * 0.4);
        const theta = ((portCount === 0 ? 28 : -64) * Math.PI) / 180;
        stops.push({
          id: `port-${portCount}-${comp.name}-${portEntry.name}`,
          label: `Port: ${formatPartLabel(comp.name)}.${portEntry.name}`,
          subtitle: portEntry.port.feature,
          position: [px + Math.cos(theta) * dist, py + Math.max(0.32, r * 0.24), pz + Math.sin(theta) * dist],
          target: [px, py, pz],
          durationSec: 2.1,
          holdSec: 1.1,
          highlightComponent: comp.name,
        });
        portCount += 1;
      }
    }
  }

  if (stops.length > 1) {
    stops.push({
      id: "reverse-overview",
      label: "Reverse Orbit",
      subtitle: "Full assembly perspective",
      position: [cx - r * 1.38, cy + r * 0.82, cz - r * 1.28],
      target: [cx, cy, cz],
      durationSec: 2.5,
      holdSec: 1.0,
    });
  }

  const gdtCount = gdtEnabled ? (options?.gdtOverlay?.callouts.length ?? 0) : 0;
  const idSig = `${components.length}:${components
    .slice(0, 6)
    .map((c) => c.name)
    .join("|")}:${r.toFixed(2)}:gdt${gdtCount}`;

  return {
    id: `generic:${idSig}`,
    title: "3D Assembly Flythrough",
    stops,
    loop: true,
  };
}

export interface RemapCameraTourOptions {
  minY?: number | undefined;
  minRadius?: number | undefined;
  maxRadius?: number | undefined;
}

/**
 * Remaps a `CameraTour` authored in model space into a 1:1 VR Rotunda plinth coordinate
 * frame centered at `plinthCenter` with physical display scale `plinthScale`, clamping
 * camera elevation and radial orbit bounds for comfortable desktop/VR viewing.
 */
export function remapCameraTourToPlinth(
  tour: CameraTour,
  plinthCenter: readonly [number, number, number],
  plinthScale: number,
  options?: RemapCameraTourOptions,
): CameraTour {
  if (!tour.stops || tour.stops.length === 0) return tour;

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (const s of tour.stops) {
    const t = sanitizeVec3(s.target);
    if (t[0] < minX) minX = t[0];
    if (t[1] < minY) minY = t[1];
    if (t[2] < minZ) minZ = t[2];
    if (t[0] > maxX) maxX = t[0];
    if (t[1] > maxY) maxY = t[1];
    if (t[2] > maxZ) maxZ = t[2];
  }

  const srcCenterX = Number.isFinite(minX) ? (minX + maxX) * 0.5 : 0;
  const srcCenterY = Number.isFinite(minY) ? (minY + maxY) * 0.5 : 0;
  const srcCenterZ = Number.isFinite(minZ) ? (minZ + maxZ) * 0.5 : 0;

  let maxOffset = 0;
  for (const s of tour.stops) {
    for (const pt of [sanitizeVec3(s.target), sanitizeVec3(s.position)]) {
      const d = Math.hypot(pt[0] - srcCenterX, pt[1] - srcCenterY, pt[2] - srcCenterZ);
      if (d > maxOffset) maxOffset = d;
    }
  }

  const safePlinthScale = Number.isFinite(plinthScale) && plinthScale > 0 ? plinthScale : 1;
  const targetOrbitRadius = Math.max(1.2, Math.min(4.8, safePlinthScale * 1.45));
  const scale = maxOffset > 1e-4 ? targetOrbitRadius / maxOffset : 1;

  const camMinY = options?.minY ?? 0.45;
  const minHoriz = options?.minRadius ?? 0.78;
  const maxHoriz = options?.maxRadius ?? 6.2;

  const [pcx, pcy, pcz] = plinthCenter;
  const modelCenterY = pcy + Math.max(0.18, safePlinthScale * 0.24);

  const remappedStops: CameraTourStop[] = tour.stops.map((stop) => {
    const rawTgt = sanitizeVec3(stop.target);
    const rawPos = sanitizeVec3(stop.position);

    const tx = pcx + (rawTgt[0] - srcCenterX) * scale;
    const ty = Math.max(pcy + 0.05, modelCenterY + (rawTgt[1] - srcCenterY) * scale);
    const tz = pcz + (rawTgt[2] - srcCenterZ) * scale;

    let px = pcx + (rawPos[0] - srcCenterX) * scale;
    let py = Math.max(camMinY, modelCenterY + (rawPos[1] - srcCenterY) * scale);
    let pz = pcz + (rawPos[2] - srcCenterZ) * scale;

    // Keep camera outside the model plinth core and inside the rotunda bounds
    const dx = px - tx;
    const dz = pz - tz;
    const horiz = Math.hypot(dx, dz);
    if (horiz < minHoriz) {
      const dirX = horiz > 1e-4 ? dx / horiz : 0.707;
      const dirZ = horiz > 1e-4 ? dz / horiz : 0.707;
      px = tx + dirX * minHoriz;
      pz = tz + dirZ * minHoriz;
    } else if (horiz > maxHoriz) {
      const k = maxHoriz / horiz;
      px = tx + dx * k;
      pz = tz + dz * k;
    }
    if (py < camMinY) py = camMinY;

    return {
      ...stop,
      position: [px, py, pz],
      target: [tx, ty, tz],
    };
  });

  return {
    ...tour,
    id: `${tour.id}:plinth:${safePlinthScale.toFixed(2)}`,
    stops: remappedStops,
  };
}
