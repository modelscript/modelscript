// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ECAD Canvas — Design Rule Check (DRC) Engine.
 *
 * Runs continuous design rule checks against a PCB layout:
 *   - Copper clearance violations (trace-to-trace, trace-to-pad, pad-to-pad)
 *   - Minimum trace width violations
 *   - Unconnected ratsnest detection
 *   - Via annular ring minimum
 *   - Board edge clearance
 *
 * Designed to run in a WebWorker for non-blocking UI.
 */

import { computeEcadTracePairMinClearanceWasm } from "@modelscript/runtime";
import type { Point2D, RenderPad, RenderTrace, RenderVia } from "./renderer.js";

// ── Types ──

/** DRC violation severity. */
export type DRCSeverity = "error" | "warning" | "info";

/** A single DRC violation. */
export interface DRCViolation {
  /** Unique violation ID. */
  id: string;
  /** Human-readable rule name. */
  rule: string;
  /** Violation severity. */
  severity: DRCSeverity;
  /** Descriptive message. */
  message: string;
  /** Position on the board where the violation occurs. */
  position: Point2D;
  /** Affected objects (component names, net IDs, etc.). */
  affectedObjects: string[];
}

export interface DfaComponentInfo {
  name: string;
  footprint: string;
  center: Point2D;
  heightMm?: number | undefined;
}

/** Design rules to check against. */
export interface DesignRules {
  /** Minimum copper-to-copper clearance (mm). */
  minClearance: number;
  /** Minimum trace width (mm). */
  minTraceWidth: number;
  /** Minimum via drill diameter (mm). */
  minViaDrill: number;
  /** Minimum via annular ring (mm). */
  minAnnularRing: number;
  /** Minimum clearance to board edge (mm). */
  boardEdgeClearance: number;
  /** Check for acute trace angle acid traps (< 90 deg). Default false. */
  checkAcidTraps?: boolean;
  /** Minimum acceptable trace bend angle in degrees (default: 90). */
  minAcidTrapAngleDeg?: number;
  /** Check for copper area density imbalance between top & bottom layers. Default false. */
  checkCopperBalance?: boolean;
  /** Maximum allowable copper area ratio difference (default: 0.3 or 30%). */
  maxCopperImbalanceRatio?: number;
  /** Check for tombstoning risk on 2-pin passive components with unequal trace widths. Default false. */
  checkTombstoning?: boolean;
  /** Check for In-Circuit Test (ICT) net coverage (at least 1 testpoint or probeable via/pad per net). Default false. */
  checkIctTestpointCoverage?: boolean;
  /** Check for component reflow shadowing (tall part blocking heat from small part). Default false. */
  checkReflowShadowing?: boolean;
}

/** Pad record accepted by DRC, extending `RenderPad` with optional manufacturing metadata. */
export interface DRCPad extends RenderPad {
  type?: string | undefined;
  solderMaskMargin?: number | undefined;
  layers?: string[] | undefined;
  plated?: boolean | undefined;
}

/** Canonical symmetric lookup key for pairwise net rules. */
export function pairwiseNetKey(netA: string, netB: string): string {
  return [netA, netB].sort().join("|");
}

/** Input data for DRC checks. */
export interface DRCInput {
  traces: RenderTrace[];
  pads: DRCPad[];
  vias: RenderVia[];
  boardOutline: Point2D[];
  rules: DesignRules;
  /** Expected connections (net ID → pin names). */
  expectedNets: Map<string, string[]>;
  /** Optional component footprints & positions for DFA */
  components?: DfaComponentInfo[] | undefined;
  /** Optional testpoint pad locations for DFT */
  testpoints?: Point2D[] | undefined;
  /** Optional per-net design rule overrides (keyed by netId). */
  perNetRules?: Map<string, Partial<DesignRules>> | undefined;
  /** Optional pairwise net clearance overrides (keyed via `pairwiseNetKey(netA, netB)`). */
  pairwiseClearances?: Map<string, number> | undefined;
  /** Optional silkscreen stroke segments for silkscreen-over-pad checks. */
  silkscreenSegments?: Array<{ layer: string; start: Point2D; end: Point2D; width: number }> | undefined;
  /** Optional minimum solder mask web/bridge width between adjacent same-layer pads (mm). */
  solderMaskMinBridgeMm?: number | undefined;
  /** Optional keepout zones (routing/via exclusion polygons). */
  keepoutZones?:
    | Array<{
        layer?: string | undefined;
        layers?: string[] | undefined;
        vertices: Point2D[];
        noTracks?: boolean | undefined;
        noVias?: boolean | undefined;
      }>
    | undefined;
  /** Optional component courtyard AABBs for overlap detection. */
  courtyards?:
    | Array<{
        component: string;
        layer: string;
        minX: number;
        minY: number;
        maxX: number;
        maxY: number;
      }>
    | undefined;
  /** Optional interior cutout / hole polygons in the board outline. */
  outlineHoles?: Point2D[][] | undefined;
}

/** Result of a DRC run. */
export interface DRCResult {
  violations: DRCViolation[];
  totalChecks: number;
  passRate: number;
  timestamp: number;
}

// ── Default & CM Presets ──

export const DEFAULT_DESIGN_RULES: DesignRules = {
  minClearance: 0.127, // 5mil
  minTraceWidth: 0.127,
  minViaDrill: 0.2,
  minAnnularRing: 0.1,
  boardEdgeClearance: 0.25,
  checkAcidTraps: false,
  minAcidTrapAngleDeg: 90,
  checkCopperBalance: false,
  maxCopperImbalanceRatio: 0.3,
  checkTombstoning: false,
  checkIctTestpointCoverage: false,
  checkReflowShadowing: false,
};

export const CM_STANDARD_RULES: DesignRules = {
  ...DEFAULT_DESIGN_RULES,
  checkAcidTraps: true,
  checkCopperBalance: true,
  checkTombstoning: true,
  checkIctTestpointCoverage: true,
};

export const CM_ADVANCED_HDI_RULES: DesignRules = {
  minClearance: 0.075, // 3mil
  minTraceWidth: 0.075, // 3mil
  minViaDrill: 0.15,
  minAnnularRing: 0.075,
  boardEdgeClearance: 0.2,
  checkAcidTraps: true,
  minAcidTrapAngleDeg: 90,
  checkCopperBalance: true,
  maxCopperImbalanceRatio: 0.2,
  checkTombstoning: true,
  checkIctTestpointCoverage: true,
  checkReflowShadowing: true,
};

// ── DRC Engine ──

/**
 * Run all design rule checks on the given PCB data.
 */
export function runDRC(input: DRCInput): DRCResult {
  const violations: DRCViolation[] = [];
  let totalChecks = 0;
  let violationCounter = 0;

  const nextId = (): string => `DRC-${violationCounter++}`;

  const effectiveTraceWidth = (netId: string): number =>
    input.perNetRules?.get(netId)?.minTraceWidth ?? input.rules.minTraceWidth;

  const lookupPairwiseClearance = (netA: string, netB: string): number | undefined => {
    const map = input.pairwiseClearances;
    if (!map || map.size === 0) return undefined;
    return (
      map.get(pairwiseNetKey(netA, netB)) ??
      map.get(`${netA}|${netB}`) ??
      map.get(`${netB}|${netA}`) ??
      map.get(`${netA}\0${netB}`) ??
      map.get(`${netB}\0${netA}`)
    );
  };

  const effectiveClearance = (netA: string, netB: string): number => {
    const perNetReq = Math.max(
      input.rules.minClearance,
      input.perNetRules?.get(netA)?.minClearance ?? 0,
      input.perNetRules?.get(netB)?.minClearance ?? 0,
    );
    const pairwiseReq = lookupPairwiseClearance(netA, netB);
    return Math.max(perNetReq, pairwiseReq ?? 0);
  };

  // 1. Minimum trace width check
  for (const trace of input.traces) {
    totalChecks++;
    const minWidth = effectiveTraceWidth(trace.netId);
    if (trace.width < minWidth) {
      const mid = traceCenter(trace);
      violations.push({
        id: nextId(),
        rule: "min-trace-width",
        severity: "error",
        message: `Trace width ${trace.width.toFixed(3)}mm is below minimum ${minWidth.toFixed(3)}mm`,
        position: mid,
        affectedObjects: [trace.netId],
      });
    }
  }

  // Precompute AABBs for fast spatial culling (exact mathematically, ~50x faster on real multi-thousand-feature PCBs)
  const minClr = input.rules.minClearance;
  const traceBoxes = input.traces.map((t) => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const r = t.width * 0.5;
    for (const pt of t.points) {
      if (pt.x - r < minX) minX = pt.x - r;
      if (pt.x + r > maxX) maxX = pt.x + r;
      if (pt.y - r < minY) minY = pt.y - r;
      if (pt.y + r > maxY) maxY = pt.y + r;
    }
    return { minX, maxX, minY, maxY };
  });
  const padRadii = input.pads.map((p) => Math.hypot(p.width, p.height) * 0.5);

  // 2. Copper clearance: trace-to-trace
  for (let i = 0; i < input.traces.length; i++) {
    const t1 = input.traces[i]!;
    const b1 = traceBoxes[i]!;
    for (let j = i + 1; j < input.traces.length; j++) {
      const t2 = input.traces[j]!;
      if (t1.layer !== t2.layer) continue;
      if (t1.netId === t2.netId) continue;
      totalChecks++;
      const pairClr = effectiveClearance(t1.netId, t2.netId);
      const b2 = traceBoxes[j]!;
      if (
        b1.maxX + pairClr < b2.minX ||
        b2.maxX + pairClr < b1.minX ||
        b1.maxY + pairClr < b2.minY ||
        b2.maxY + pairClr < b1.minY
      ) {
        continue;
      }

      const clearance = minTraceToTraceClearance(t1, t2);
      if (clearance < pairClr) {
        violations.push({
          id: nextId(),
          rule: "copper-clearance",
          severity: "error",
          message: `Trace-to-trace clearance ${clearance.toFixed(3)}mm < ${pairClr.toFixed(3)}mm`,
          position: traceCenter(t1),
          affectedObjects: [t1.netId, t2.netId],
        });
      }
    }
  }

  // 3. Copper clearance: trace-to-pad (different nets)
  for (let i = 0; i < input.traces.length; i++) {
    const trace = input.traces[i]!;
    const tb = traceBoxes[i]!;
    for (let j = 0; j < input.pads.length; j++) {
      const pad = input.pads[j]!;
      if (trace.layer !== pad.layer) continue;
      if (trace.netId === pad.netId) continue;
      totalChecks++;
      const pairClr = effectiveClearance(trace.netId, pad.netId);
      const pr = padRadii[j]! + pairClr;
      if (
        pad.center.x + pr < tb.minX ||
        pad.center.x - pr > tb.maxX ||
        pad.center.y + pr < tb.minY ||
        pad.center.y - pr > tb.maxY
      ) {
        continue;
      }

      const clearance = minTraceToPadClearance(trace, pad);
      if (clearance < pairClr) {
        violations.push({
          id: nextId(),
          rule: "copper-clearance",
          severity: "error",
          message: `Trace-to-pad clearance ${clearance.toFixed(3)}mm < ${pairClr.toFixed(3)}mm`,
          position: pad.center,
          affectedObjects: [trace.netId, pad.netId, pad.component],
        });
      }
    }
  }

  // 4. Pad-to-pad clearance (different nets, same layer)
  for (let i = 0; i < input.pads.length; i++) {
    const p1 = input.pads[i]!;
    const r1 = padRadii[i]!;
    for (let j = i + 1; j < input.pads.length; j++) {
      const p2 = input.pads[j]!;
      if (p1.layer !== p2.layer) continue;
      if (p1.netId === p2.netId) continue;
      totalChecks++;
      const pairClr = effectiveClearance(p1.netId, p2.netId);
      const reach = r1 + padRadii[j]! + pairClr;
      if (Math.abs(p1.center.x - p2.center.x) > reach || Math.abs(p1.center.y - p2.center.y) > reach) {
        continue;
      }

      const clearance = padToPadClearance(p1, p2);
      if (clearance < pairClr) {
        violations.push({
          id: nextId(),
          rule: "copper-clearance",
          severity: "error",
          message: `Pad-to-pad clearance ${clearance.toFixed(3)}mm < ${pairClr.toFixed(3)}mm`,
          position: midpoint(p1.center, p2.center),
          affectedObjects: [p1.component, p2.component],
        });
      }
    }
  }

  // 5. Via constraints and via-to-copper clearances
  for (let i = 0; i < input.vias.length; i++) {
    const via = input.vias[i]!;
    totalChecks += 2;
    if (via.drillRadius * 2 < input.rules.minViaDrill) {
      violations.push({
        id: nextId(),
        rule: "min-via-drill",
        severity: "error",
        message: `Via drill ${(via.drillRadius * 2).toFixed(3)}mm < minimum ${input.rules.minViaDrill.toFixed(3)}mm`,
        position: via.center,
        affectedObjects: [via.netId],
      });
    }
    const annularRing = via.outerRadius - via.drillRadius;
    if (annularRing < input.rules.minAnnularRing) {
      violations.push({
        id: nextId(),
        rule: "min-annular-ring",
        severity: "error",
        message: `Via annular ring ${annularRing.toFixed(3)}mm < minimum ${input.rules.minAnnularRing.toFixed(3)}mm`,
        position: via.center,
        affectedObjects: [via.netId],
      });
    }

    // Via-to-via clearance (different nets)
    for (let j = i + 1; j < input.vias.length; j++) {
      const via2 = input.vias[j]!;
      if (via.netId === via2.netId) continue;
      totalChecks++;
      const reach = via.outerRadius + via2.outerRadius + minClr;
      if (Math.abs(via.center.x - via2.center.x) > reach || Math.abs(via.center.y - via2.center.y) > reach) {
        continue;
      }
      const clearance = distance(via.center, via2.center) - via.outerRadius - via2.outerRadius;
      if (clearance < minClr) {
        violations.push({
          id: nextId(),
          rule: "copper-clearance",
          severity: "error",
          message: `Via-to-via clearance ${clearance.toFixed(3)}mm < ${minClr.toFixed(3)}mm`,
          position: midpoint(via.center, via2.center),
          affectedObjects: [via.netId, via2.netId],
        });
      }
    }

    // Via-to-pad clearance (different nets)
    for (let j = 0; j < input.pads.length; j++) {
      const pad = input.pads[j]!;
      if (via.netId === pad.netId) continue;
      totalChecks++;
      const reach = via.outerRadius + padRadii[j]! + minClr;
      if (Math.abs(via.center.x - pad.center.x) > reach || Math.abs(via.center.y - pad.center.y) > reach) {
        continue;
      }
      const clearance = pointToPadDist(via.center, pad) - via.outerRadius;
      if (clearance < minClr) {
        violations.push({
          id: nextId(),
          rule: "copper-clearance",
          severity: "error",
          message: `Via-to-pad clearance ${clearance.toFixed(3)}mm < ${minClr.toFixed(3)}mm`,
          position: midpoint(via.center, pad.center),
          affectedObjects: [via.netId, pad.netId, pad.component],
        });
      }
    }

    // Via-to-trace clearance (different nets)
    for (let j = 0; j < input.traces.length; j++) {
      const trace = input.traces[j]!;
      if (via.netId === trace.netId) continue;
      totalChecks++;
      const tb = traceBoxes[j]!;
      const vr = via.outerRadius + minClr;
      if (
        via.center.x + vr < tb.minX ||
        via.center.x - vr > tb.maxX ||
        via.center.y + vr < tb.minY ||
        via.center.y - vr > tb.maxY
      ) {
        continue;
      }
      let minDist = Infinity;
      for (const pt of trace.points) {
        const d = distance(pt, via.center) - trace.width / 2 - via.outerRadius;
        if (d < minDist) minDist = d;
      }
      for (let k = 0; k < trace.points.length - 1; k++) {
        const d =
          pointToSegmentDist(via.center, trace.points[k]!, trace.points[k + 1]!) - trace.width / 2 - via.outerRadius;
        if (d < minDist) minDist = d;
      }
      if (minDist < minClr) {
        violations.push({
          id: nextId(),
          rule: "copper-clearance",
          severity: "error",
          message: `Via-to-trace clearance ${minDist.toFixed(3)}mm < ${minClr.toFixed(3)}mm`,
          position: via.center,
          affectedObjects: [via.netId, trace.netId],
        });
      }
    }
  }

  // 6. Board edge clearance
  if (input.boardOutline.length >= 3) {
    for (const pad of input.pads) {
      totalChecks++;
      const edgeDist = minDistToPolygon(pad.center, input.boardOutline);
      if (edgeDist < input.rules.boardEdgeClearance) {
        violations.push({
          id: nextId(),
          rule: "board-edge-clearance",
          severity: "warning",
          message: `Pad ${pad.component}.${pad.pinName} is ${edgeDist.toFixed(3)}mm from board edge (min: ${input.rules.boardEdgeClearance.toFixed(3)}mm)`,
          position: pad.center,
          affectedObjects: [pad.component],
        });
      }
    }

    for (const via of input.vias) {
      totalChecks++;
      const edgeDist = minDistToPolygon(via.center, input.boardOutline);
      if (edgeDist < input.rules.boardEdgeClearance) {
        violations.push({
          id: nextId(),
          rule: "board-edge-clearance",
          severity: "warning",
          message: `Via is ${edgeDist.toFixed(3)}mm from board edge`,
          position: via.center,
          affectedObjects: [via.netId],
        });
      }
    }
  }

  // 6b. Board cutout / interior hole edge clearance
  if (input.outlineHoles && input.outlineHoles.length > 0) {
    for (const hole of input.outlineHoles) {
      if (hole.length < 3) continue;
      for (const trace of input.traces) {
        if (trace.points.length === 0) continue;
        totalChecks++;
        const edgeDist = minTraceToPolygonDist(trace, hole);
        if (edgeDist < input.rules.boardEdgeClearance) {
          violations.push({
            id: nextId(),
            rule: "board-edge-clearance",
            severity: "error",
            message: `Trace on net ${trace.netId} is ${edgeDist.toFixed(3)}mm from board cutout edge (min: ${input.rules.boardEdgeClearance.toFixed(3)}mm)`,
            position: traceCenter(trace),
            affectedObjects: [trace.netId],
          });
        }
      }

      for (const via of input.vias) {
        totalChecks++;
        const edgeDist = minDistToPolygon(via.center, hole);
        if (edgeDist < input.rules.boardEdgeClearance) {
          violations.push({
            id: nextId(),
            rule: "board-edge-clearance",
            severity: "error",
            message: `Via on net ${via.netId} is ${edgeDist.toFixed(3)}mm from board cutout edge (min: ${input.rules.boardEdgeClearance.toFixed(3)}mm)`,
            position: via.center,
            affectedObjects: [via.netId],
          });
        }
      }
    }
  }

  // 7. Unconnected nets (ratsnest check — pre-grouped by netId)
  const tracesByNet = new Map<string, typeof input.traces>();
  for (const t of input.traces) {
    let list = tracesByNet.get(t.netId);
    if (!list) {
      list = [];
      tracesByNet.set(t.netId, list);
    }
    list.push(t);
  }
  const padsByNet = new Map<string, typeof input.pads>();
  for (const p of input.pads) {
    let list = padsByNet.get(p.netId);
    if (!list) {
      list = [];
      padsByNet.set(p.netId, list);
    }
    list.push(p);
  }

  for (const [netId, expectedPins] of input.expectedNets) {
    totalChecks++;
    const connectedPins = new Set<string>();
    const netTraces = tracesByNet.get(netId) ?? [];
    const netPads = padsByNet.get(netId) ?? [];

    for (const trace of netTraces) {
      for (const pad of netPads) {
        const padKey = `${pad.component}.${pad.pinName}`;
        if (connectedPins.has(padKey)) continue;
        const hitRadius = Math.max(pad.width, pad.height) / 2 + trace.width / 2 + 0.01;
        for (const pt of trace.points) {
          if (distance(pt, pad.center) <= hitRadius) {
            connectedPins.add(padKey);
            break;
          }
        }
        if (connectedPins.has(padKey)) continue;
        for (let k = 0; k < trace.points.length - 1; k++) {
          if (pointToSegmentDist(pad.center, trace.points[k]!, trace.points[k + 1]!) <= hitRadius) {
            connectedPins.add(padKey);
            break;
          }
        }
      }
    }

    const unconnected = expectedPins.filter((p) => !connectedPins.has(p));
    if (unconnected.length > 0 && (connectedPins.size > 0 || expectedPins.length >= 2)) {
      violations.push({
        id: nextId(),
        rule: "unconnected-net",
        severity: "warning",
        message: `Net ${netId} has ${unconnected.length} unconnected pin(s): ${unconnected.join(", ")}`,
        position: { x: 0, y: 0 },
        affectedObjects: unconnected,
      });
    }
  }

  // 8. Acid trap check (acute trace angles < 90 deg)
  if (input.rules.checkAcidTraps) {
    const minAngleDeg = input.rules.minAcidTrapAngleDeg ?? 90;
    const minAngleRad = (minAngleDeg * Math.PI) / 180;
    for (const trace of input.traces) {
      if (trace.points.length < 3) continue;
      for (let i = 1; i < trace.points.length - 1; i++) {
        totalChecks++;
        const p0 = trace.points[i - 1]!;
        const p1 = trace.points[i]!;
        const p2 = trace.points[i + 1]!;
        const v1x = p0.x - p1.x;
        const v1y = p0.y - p1.y;
        const v2x = p2.x - p1.x;
        const v2y = p2.y - p1.y;
        const len1 = Math.hypot(v1x, v1y);
        const len2 = Math.hypot(v2x, v2y);
        if (len1 < 1e-4 || len2 < 1e-4) continue;
        const dot = (v1x * v2x + v1y * v2y) / (len1 * len2);
        const angle = Math.acos(Math.max(-1, Math.min(1, dot)));
        if (angle < minAngleRad) {
          const angleDeg = (angle * 180) / Math.PI;
          violations.push({
            id: nextId(),
            rule: "acid-trap",
            severity: "warning",
            message: `Acute trace bend angle of ${angleDeg.toFixed(1)}° (< ${minAngleDeg}°) creates acid trap risk during chemical etching`,
            position: p1,
            affectedObjects: [trace.netId],
          });
        }
      }
    }
  }

  // 9. Copper imbalance check (layer density asymmetry causing reflow warpage)
  if (input.rules.checkCopperBalance) {
    totalChecks++;
    let topCopper = 0;
    let botCopper = 0;
    for (const t of input.traces) {
      let len = 0;
      for (let k = 0; k < t.points.length - 1; k++) {
        len += distance(t.points[k]!, t.points[k + 1]!);
      }
      const area = len * t.width;
      const l = t.layer.toLowerCase();
      if (l.includes("bottom") || l.includes("b.cu")) botCopper += area;
      else topCopper += area;
    }
    for (const p of input.pads) {
      const area = p.shape === "circle" ? Math.PI * (p.width / 2) ** 2 : p.width * p.height;
      const l = p.layer.toLowerCase();
      if (l.includes("bottom") || l.includes("b.cu")) botCopper += area;
      else topCopper += area;
    }
    const maxCopper = Math.max(topCopper, botCopper);
    if (maxCopper > 0) {
      const imbalanceRatio = Math.abs(topCopper - botCopper) / maxCopper;
      const threshold = input.rules.maxCopperImbalanceRatio ?? 0.3;
      if (imbalanceRatio > threshold) {
        violations.push({
          id: nextId(),
          rule: "copper-imbalance",
          severity: "warning",
          message: `Copper area imbalance between top (${topCopper.toFixed(1)}mm²) and bottom (${botCopper.toFixed(1)}mm²) is ${(imbalanceRatio * 100).toFixed(1)}% (max allowed ${(threshold * 100).toFixed(1)}%), risking board warpage during reflow`,
          position: { x: 0, y: 0 },
          affectedObjects: ["TopCopper", "BottomCopper"],
        });
      }
    }
  }

  // 10. Tombstoning risk check on passive 2-pin components
  if (input.rules.checkTombstoning) {
    const compPads = new Map<string, RenderPad[]>();
    for (const pad of input.pads) {
      if (!pad.component) continue;
      let list = compPads.get(pad.component);
      if (!list) {
        list = [];
        compPads.set(pad.component, list);
      }
      list.push(pad);
    }
    for (const [compName, pads] of compPads) {
      if (pads.length === 2 && (compName.startsWith("R") || compName.startsWith("C") || compName.startsWith("L"))) {
        totalChecks++;
        const p1 = pads[0]!;
        const p2 = pads[1]!;
        let width1 = 0;
        let width2 = 0;
        for (const trace of input.traces) {
          for (const pt of trace.points) {
            if (distance(pt, p1.center) <= p1.width / 2 + trace.width / 2) {
              if (trace.width > width1) width1 = trace.width;
            }
            if (distance(pt, p2.center) <= p2.width / 2 + trace.width / 2) {
              if (trace.width > width2) width2 = trace.width;
            }
          }
        }
        const maxWidth = Math.max(width1, width2);
        const minWidth = Math.min(width1, width2);
        if (maxWidth >= 0.4 && (minWidth === 0 || maxWidth / minWidth >= 2.0)) {
          violations.push({
            id: nextId(),
            rule: "tombstoning-risk",
            severity: "warning",
            message: `Thermal mass asymmetry on ${compName} pads (trace widths ${width1.toFixed(2)}mm vs ${width2.toFixed(2)}mm) causes tombstoning risk during SMT reflow`,
            position: midpoint(p1.center, p2.center),
            affectedObjects: [compName],
          });
        }
      }
    }
  }

  // 11. In-Circuit Test (ICT) net coverage check
  if (input.rules.checkIctTestpointCoverage) {
    const coveredNets = new Set<string>();
    for (const via of input.vias) {
      if (via.drillRadius * 2 >= 0.4) {
        coveredNets.add(via.netId);
      }
    }
    for (const pad of input.pads) {
      if (pad.component.toUpperCase().startsWith("TP") || pad.pinName.toUpperCase().includes("TP")) {
        coveredNets.add(pad.netId);
      }
    }
    if (input.testpoints) {
      for (const tp of input.testpoints) {
        for (const pad of input.pads) {
          if (distance(tp, pad.center) < 0.5) coveredNets.add(pad.netId);
        }
      }
    }
    for (const [netId] of input.expectedNets) {
      totalChecks++;
      if (!coveredNets.has(netId)) {
        violations.push({
          id: nextId(),
          rule: "dft-uncovered-test-net",
          severity: "warning",
          message: `Net ${netId} has no dedicated testpoint or probeable via for In-Circuit Testing (ICT)`,
          position: { x: 0, y: 0 },
          affectedObjects: [netId],
        });
      }
    }
  }

  // 12. Component reflow shadowing check
  if (input.rules.checkReflowShadowing && input.components) {
    const tallComps = input.components.filter((c) => (c.heightMm ?? 1.0) >= 3.0);
    const lowComps = input.components.filter((c) => (c.heightMm ?? 1.0) <= 1.0);
    for (const tall of tallComps) {
      for (const low of lowComps) {
        totalChecks++;
        const d = distance(tall.center, low.center);
        if (d < 4.0 && d > 0) {
          violations.push({
            id: nextId(),
            rule: "reflow-shadow",
            severity: "warning",
            message: `Tall component ${tall.name} (${tall.heightMm}mm) shadows low-profile component ${low.name} (${low.heightMm}mm) at distance ${d.toFixed(2)}mm (< 4.0mm), risking poor solder reflow`,
            position: midpoint(tall.center, low.center),
            affectedObjects: [tall.name, low.name],
          });
        }
      }
    }
  }

  // 13. Keepout zone check
  if (input.keepoutZones && input.keepoutZones.length > 0) {
    const matchesKeepoutLayer = (zone: NonNullable<DRCInput["keepoutZones"]>[number], traceLayer: string): boolean => {
      const hasLayer = zone.layer !== undefined && zone.layer !== "";
      const hasLayers = zone.layers !== undefined && zone.layers.length > 0;
      if (!hasLayer && !hasLayers) return true;
      if (hasLayer && (zone.layer === traceLayer || zone.layer === "ALL")) return true;
      if (hasLayers && (zone.layers!.includes(traceLayer) || zone.layers!.includes("ALL"))) return true;
      return false;
    };

    for (const zone of input.keepoutZones) {
      if (zone.vertices.length < 3) continue;
      if (zone.noVias !== false) {
        for (const via of input.vias) {
          totalChecks++;
          if (pointInPolygon(via.center, zone.vertices)) {
            violations.push({
              id: nextId(),
              rule: "keepout-violation",
              severity: "error",
              message: `Via on net ${via.netId} is inside keepout zone`,
              position: via.center,
              affectedObjects: [via.netId],
            });
          }
        }
      }

      if (zone.noTracks !== false) {
        for (const trace of input.traces) {
          if (!matchesKeepoutLayer(zone, trace.layer)) continue;
          totalChecks++;
          let hit: Point2D | null = null;
          for (const pt of trace.points) {
            if (pointInPolygon(pt, zone.vertices)) {
              hit = pt;
              break;
            }
          }
          if (!hit) {
            for (let k = 0; k < trace.points.length - 1; k++) {
              const mid = midpoint(trace.points[k]!, trace.points[k + 1]!);
              if (pointInPolygon(mid, zone.vertices)) {
                hit = mid;
                break;
              }
            }
          }
          if (hit) {
            violations.push({
              id: nextId(),
              rule: "keepout-violation",
              severity: "error",
              message: `Trace on net ${trace.netId} (${trace.layer}) enters keepout zone`,
              position: hit,
              affectedObjects: [trace.netId],
            });
          }
        }
      }
    }
  }

  // 14. Component courtyard overlap check
  if (input.courtyards && input.courtyards.length >= 2) {
    for (let i = 0; i < input.courtyards.length; i++) {
      const a = input.courtyards[i]!;
      for (let j = i + 1; j < input.courtyards.length; j++) {
        const b = input.courtyards[j]!;
        if (a.layer !== b.layer) continue;
        totalChecks++;
        if (a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY) {
          const overlapX = (Math.max(a.minX, b.minX) + Math.min(a.maxX, b.maxX)) * 0.5;
          const overlapY = (Math.max(a.minY, b.minY) + Math.min(a.maxY, b.maxY)) * 0.5;
          violations.push({
            id: nextId(),
            rule: "courtyard-overlap",
            severity: "warning",
            message: `Courtyard overlap between ${a.component} and ${b.component} on ${a.layer}`,
            position: { x: overlapX, y: overlapY },
            affectedObjects: [a.component, b.component],
          });
        }
      }
    }
  }

  // 15. Silkscreen-over-pad check
  if (input.silkscreenSegments && input.silkscreenSegments.length > 0) {
    for (const seg of input.silkscreenSegments) {
      const silkSide = drcLayerSide(seg.layer);
      if (silkSide !== "top" && silkSide !== "bottom") continue;
      const halfW = Math.max(0, seg.width) * 0.5;
      const segMinX = Math.min(seg.start.x, seg.end.x) - halfW;
      const segMaxX = Math.max(seg.start.x, seg.end.x) + halfW;
      const segMinY = Math.min(seg.start.y, seg.end.y) - halfW;
      const segMaxY = Math.max(seg.start.y, seg.end.y) + halfW;

      for (let j = 0; j < input.pads.length; j++) {
        const pad = input.pads[j]!;
        if (!isPadExposedOnSide(pad, silkSide)) continue;
        totalChecks++;
        const padReachX = pad.width * 0.5;
        const padReachY = pad.height * 0.5;
        if (
          pad.center.x + padReachX < segMinX ||
          pad.center.x - padReachX > segMaxX ||
          pad.center.y + padReachY < segMinY ||
          pad.center.y - padReachY > segMaxY
        ) {
          continue;
        }
        if (segmentIntersectsPad(seg.start, seg.end, halfW, pad)) {
          violations.push({
            id: nextId(),
            rule: "silkscreen-over-pad",
            severity: "warning",
            message: `Silkscreen segment on ${seg.layer} overlaps pad ${pad.component}.${pad.pinName}`,
            position: pad.center,
            affectedObjects: [pad.component, pad.pinName, seg.layer],
          });
        }
      }
    }
  }

  // 16. Solder mask bridge check (same-layer pad-to-pad web spacing)
  if (input.solderMaskMinBridgeMm !== undefined && input.solderMaskMinBridgeMm > 0) {
    const minBridge = input.solderMaskMinBridgeMm;
    for (let i = 0; i < input.pads.length; i++) {
      const p1 = input.pads[i]!;
      const m1 = p1.solderMaskMargin ?? 0.05;
      const r1 = padRadii[i]!;
      for (let j = i + 1; j < input.pads.length; j++) {
        const p2 = input.pads[j]!;
        if (p1.layer !== p2.layer) continue;
        totalChecks++;
        const m2 = p2.solderMaskMargin ?? 0.05;
        const reach = r1 + padRadii[j]! + minBridge + m1 + m2;
        if (Math.abs(p1.center.x - p2.center.x) > reach || Math.abs(p1.center.y - p2.center.y) > reach) {
          continue;
        }
        const edgeDistance = padToPadClearance(p1, p2);
        const bridgeMm = edgeDistance - (m1 + m2);
        if (bridgeMm < minBridge) {
          violations.push({
            id: nextId(),
            rule: "solder-mask-bridge",
            severity: "warning",
            message: `Solder mask bridge ${bridgeMm.toFixed(3)}mm between ${p1.component}.${p1.pinName} and ${p2.component}.${p2.pinName} < minimum ${minBridge.toFixed(3)}mm`,
            position: midpoint(p1.center, p2.center),
            affectedObjects: [p1.component, p2.component],
          });
        }
      }
    }
  }

  const passedChecks = Math.max(0, totalChecks - violations.length);

  return {
    violations,
    totalChecks,
    passRate: totalChecks > 0 ? passedChecks / totalChecks : 1.0,
    timestamp: Date.now(),
  };
}

// ── Geometry helpers ──

function distance(a: Point2D, b: Point2D): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
}

function midpoint(a: Point2D, b: Point2D): Point2D {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function traceCenter(trace: RenderTrace): Point2D {
  if (trace.points.length === 0) return { x: 0, y: 0 };
  let sx = 0;
  let sy = 0;
  for (const p of trace.points) {
    sx += p.x;
    sy += p.y;
  }
  return { x: sx / trace.points.length, y: sy / trace.points.length };
}

/** Exact minimum clearance between two traces (segments + vertices). */
function minTraceToTraceClearance(t1: RenderTrace, t2: RenderTrace): number {
  let minDist = Infinity;
  const halfWidths = t1.width / 2 + t2.width / 2;

  for (const p1 of t1.points) {
    for (const p2 of t2.points) {
      const d = distance(p1, p2) - halfWidths;
      if (d < minDist) minDist = d;
    }
  }

  for (let i = 0; i < t1.points.length - 1; i++) {
    const a1 = t1.points[i]!;
    const a2 = t1.points[i + 1]!;
    for (let j = 0; j < t2.points.length - 1; j++) {
      const b1 = t2.points[j]!;
      const b2 = t2.points[j + 1]!;
      const d = segmentToSegmentDist(a1, a2, b1, b2) - halfWidths;
      if (d < minDist) minDist = d;
    }
  }

  if (t1.points.length >= 2 && t2.points.length >= 2) {
    try {
      const pts1 = new Float64Array(t1.points.length * 2);
      for (let i = 0; i < t1.points.length; i++) {
        pts1[i * 2] = t1.points[i]!.x;
        pts1[i * 2 + 1] = t1.points[i]!.y;
      }
      const pts2 = new Float64Array(t2.points.length * 2);
      for (let i = 0; i < t2.points.length; i++) {
        pts2[i * 2] = t2.points[i]!.x;
        pts2[i * 2 + 1] = t2.points[i]!.y;
      }
      const wasmClearance = computeEcadTracePairMinClearanceWasm(pts1, t1.width, pts2, t2.width);
      if (wasmClearance < minDist) minDist = wasmClearance;
    } catch {
      // Fallback to TypeScript segment-to-segment distance above
    }
  }

  return minDist;
}

/** Signed distance from a point to a pad's outer boundary. */
function pointToPadDist(pt: Point2D, pad: RenderPad): number {
  if (pad.shape === "circle") {
    return distance(pt, pad.center) - pad.width / 2;
  }
  const hx = pad.width / 2;
  const hy = pad.height / 2;
  const dx = Math.abs(pt.x - pad.center.x) - hx;
  const dy = Math.abs(pt.y - pad.center.y) - hy;
  if (dx > 0 || dy > 0) {
    return Math.hypot(Math.max(0, dx), Math.max(0, dy));
  }
  return Math.max(dx, dy);
}

/** Shape-aware clearance between two pads. */
function padToPadClearance(p1: RenderPad, p2: RenderPad): number {
  if (p1.shape === "circle" && p2.shape === "circle") {
    return distance(p1.center, p2.center) - p1.width / 2 - p2.width / 2;
  }
  const hx1 = p1.width / 2,
    hy1 = p1.height / 2;
  const hx2 = p2.width / 2,
    hy2 = p2.height / 2;
  const dx = Math.abs(p1.center.x - p2.center.x) - (hx1 + hx2);
  const dy = Math.abs(p1.center.y - p2.center.y) - (hy1 + hy2);
  if (dx > 0 || dy > 0) {
    return Math.hypot(Math.max(0, dx), Math.max(0, dy));
  }
  return Math.max(dx, dy);
}

/** Minimum clearance between a trace (segments + vertices) and a pad. */
function minTraceToPadClearance(trace: RenderTrace, pad: RenderPad): number {
  let minDist = Infinity;
  const halfTrace = trace.width / 2;

  for (const pt of trace.points) {
    const d = pointToPadDist(pt, pad) - halfTrace;
    if (d < minDist) minDist = d;
  }

  for (let i = 0; i < trace.points.length - 1; i++) {
    const a = trace.points[i]!;
    const b = trace.points[i + 1]!;
    if (pad.shape === "circle") {
      const segDist = pointToSegmentDist(pad.center, a, b) - halfTrace - pad.width / 2;
      if (segDist < minDist) minDist = segDist;
    } else {
      const hx = pad.width / 2;
      const hy = pad.height / 2;
      const corners: [Point2D, Point2D, Point2D, Point2D] = [
        { x: pad.center.x - hx, y: pad.center.y - hy },
        { x: pad.center.x + hx, y: pad.center.y - hy },
        { x: pad.center.x + hx, y: pad.center.y + hy },
        { x: pad.center.x - hx, y: pad.center.y + hy },
      ];
      for (let e = 0; e < 4; e++) {
        const d = segmentToSegmentDist(a, b, corners[e]!, corners[(e + 1) % 4]!) - halfTrace;
        if (d < minDist) minDist = d;
      }
      const minX = pad.center.x - hx;
      const maxX = pad.center.x + hx;
      const minY = pad.center.y - hy;
      const maxY = pad.center.y + hy;
      const midX = (a.x + b.x) * 0.5;
      const midY = (a.y + b.y) * 0.5;
      const isInsidePad = (px: number, py: number) => px >= minX && px <= maxX && py >= minY && py <= maxY;
      if (isInsidePad(a.x, a.y) || isInsidePad(b.x, b.y) || isInsidePad(midX, midY)) {
        minDist = Math.min(minDist, -halfTrace);
      }
    }
  }

  return minDist;
}

/** Minimum distance from a point to a polygon edge. */
function minDistToPolygon(point: Point2D, polygon: Point2D[]): number {
  let minDist = Infinity;

  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i]!;
    const b = polygon[(i + 1) % polygon.length]!;
    const d = pointToSegmentDist(point, a, b);
    if (d < minDist) minDist = d;
  }

  return minDist;
}

/** Exact 2D distance between two line segments (a1-a2) and (b1-b2). */
function segmentToSegmentDist(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): number {
  if (segmentsIntersect(a1, a2, b1, b2)) return 0;
  return Math.min(
    pointToSegmentDist(a1, b1, b2),
    pointToSegmentDist(a2, b1, b2),
    pointToSegmentDist(b1, a1, a2),
    pointToSegmentDist(b2, a1, a2),
  );
}

function segmentsIntersect(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): boolean {
  const ccw = (p1: Point2D, p2: Point2D, p3: Point2D) => (p3.y - p1.y) * (p2.x - p1.x) - (p2.y - p1.y) * (p3.x - p1.x);
  const d1 = ccw(b1, b2, a1);
  const d2 = ccw(b1, b2, a2);
  const d3 = ccw(a1, a2, b1);
  const d4 = ccw(a1, a2, b2);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** Distance from a point to a line segment. */
function pointToSegmentDist(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;

  if (lenSq === 0) return distance(p, a);

  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));

  const proj = { x: a.x + t * dx, y: a.y + t * dy };
  return distance(p, proj);
}

/** Minimum distance from a polyline trace's segments to a polygon's edges. */
function minTraceToPolygonDist(trace: RenderTrace, polygon: Point2D[]): number {
  if (trace.points.length === 0 || polygon.length < 3) return Infinity;
  if (trace.points.length === 1) {
    return minDistToPolygon(trace.points[0]!, polygon);
  }
  let minDist = Infinity;
  for (let k = 0; k < trace.points.length - 1; k++) {
    const a = trace.points[k]!;
    const b = trace.points[k + 1]!;
    for (let m = 0; m < polygon.length; m++) {
      const p1 = polygon[m]!;
      const p2 = polygon[(m + 1) % polygon.length]!;
      const d = segmentToSegmentDist(a, b, p1, p2);
      if (d < minDist) minDist = d;
    }
  }
  return minDist;
}

/** Ray-casting point-in-polygon check. */
function pointInPolygon(pt: Point2D, polygon: Point2D[]): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i]!.x;
    const yi = polygon[i]!.y;
    const xj = polygon[j]!.x;
    const yj = polygon[j]!.y;
    const intersect = yi > pt.y !== yj > pt.y && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function drcLayerSide(layer: string): "top" | "bottom" | "both" | "other" {
  const l = layer.trim().toLowerCase();
  if (l === "*.cu" || l === "*.silks" || l === "*.silkscreen" || l === "all") return "both";
  if (l.startsWith("top") || l.startsWith("f.")) return "top";
  if (l.startsWith("bottom") || l.startsWith("b.")) return "bottom";
  return "other";
}

function isPadExposedOnSide(pad: DRCPad, side: "top" | "bottom"): boolean {
  if (pad.type === "np_thru" || pad.type === "np_thru_hole" || pad.plated === false) {
    return false;
  }
  if (pad.type === "thru_hole") {
    return true;
  }
  if (pad.layers && pad.layers.length > 0) {
    for (const lyr of pad.layers) {
      const ls = drcLayerSide(lyr);
      if (ls === "both" || ls === side) return true;
    }
    return false;
  }
  const ls = drcLayerSide(pad.layer);
  return ls === "both" || ls === side;
}

function segmentIntersectsPad(a: Point2D, b: Point2D, halfWidth: number, pad: DRCPad): boolean {
  if (pad.shape === "circle") {
    return pointToSegmentDist(pad.center, a, b) <= pad.width * 0.5 + halfWidth;
  }
  if (pointToPadDist(a, pad) <= halfWidth || pointToPadDist(b, pad) <= halfWidth) {
    return true;
  }
  const hx = pad.width * 0.5;
  const hy = pad.height * 0.5;
  const corners: [Point2D, Point2D, Point2D, Point2D] = [
    { x: pad.center.x - hx, y: pad.center.y - hy },
    { x: pad.center.x + hx, y: pad.center.y - hy },
    { x: pad.center.x + hx, y: pad.center.y + hy },
    { x: pad.center.x - hx, y: pad.center.y + hy },
  ];
  for (let e = 0; e < 4; e++) {
    if (segmentToSegmentDist(a, b, corners[e]!, corners[(e + 1) % 4]!) <= halfWidth) {
      return true;
    }
  }
  return false;
}
