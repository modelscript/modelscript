// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Counterexample-Guided Inductive Synthesis (CEGIS) Board Repair Loop.
 *
 * Iteratively verifies a `KiCadBoard` with the Nelson-Oppen 8-corner ECAD formal
 * verifier (`verifyKiCadBoardFormal`), static board lints (`lintKiCadBoard`), and
 * canonical DRC (`runDRC`), applies deterministic geometry and zone-pour repairs,
 * and re-serializes the converged board to `.kicad_pcb`.
 */

import {
  DEFAULT_DESIGN_RULES,
  runDRC,
  type DRCPad,
  type DRCResult,
  type DesignRules,
  type Point2D,
  type RenderTrace,
  type RenderVia,
} from "@modelscript/eda/ecad";
import type { DigitalThreadProofManifest } from "@modelscript/runtime";
import { kicadBoardToPcbLayout } from "../cad-bridge.js";
import { KiCadErrorCode } from "../errors.js";
import { exportToKiCadPcb } from "../export.js";
import { insertLengthTuningMeander } from "../layout/routing-ops.js";
import { lintKiCadBoard } from "../lints/index.js";
import { extractAdjacentTraceCoupling, extractBoardParasitics } from "../parasitics.js";
import type { KiCadBoard, KiCadSegment } from "../types.js";
import { pourBoardCopperZones } from "../zone-fill.js";
import {
  verifyKiCadBoardFormal,
  type KiCadFormalSpec,
  type KiCadFormalVerificationReport,
  type KiCadParameterRepair,
} from "./ecad-theory.js";

export interface KiCadRepairOptions {
  maxIterations?: number;
  minTraceWidthMm?: number;
  pourZones?: boolean;
  checkDrc?: boolean;
  useMeanderLengthTuning?: boolean;
}

export interface KiCadRepairIteration {
  iteration: number;
  sat: boolean;
  drcErrors: number;
  unpouredZones: number;
  appliedActions: string[];
}

export interface KiCadRepairResult {
  repairedBoard: KiCadBoard;
  repairedSource: string;
  converged: boolean;
  iterations: KiCadRepairIteration[];
  initialReport: KiCadFormalVerificationReport;
  finalReport: KiCadFormalVerificationReport;
  proofManifest: DigitalThreadProofManifest;
  appliedRepairs: string[];
}

const DIFF_PAIR_SUFFIXES: ReadonlyArray<[string, string]> = [
  ["_P", "_N"],
  ["_DP", "_DN"],
  ["+", "-"],
];

function runBoardDrc(board: KiCadBoard, minTraceWidthMm?: number): DRCResult {
  const layout = kicadBoardToPcbLayout(board);
  const traces: RenderTrace[] = layout.traces.map((t) => ({
    points: [
      { x: t.start[0], y: t.start[1] },
      { x: t.end[0], y: t.end[1] },
    ],
    width: t.width,
    layer: t.layer,
    netId: t.net,
    selected: false,
  }));

  for (const arc of layout.arcs ?? []) {
    traces.push({
      points: [
        { x: arc.start[0], y: arc.start[1] },
        { x: arc.mid[0], y: arc.mid[1] },
        { x: arc.end[0], y: arc.end[1] },
      ],
      width: arc.width,
      layer: arc.layer,
      netId: arc.net,
      selected: false,
    });
  }

  const compPinsMap = new Map<string, string[]>();
  for (const comp of layout.netlist.components) {
    compPinsMap.set(comp.name, comp.pins);
  }
  const compPinCounter = new Map<string, number>();

  const pads: DRCPad[] = layout.pads.map((p) => {
    const idx = compPinCounter.get(p.component) ?? 0;
    compPinCounter.set(p.component, idx + 1);
    const pins = compPinsMap.get(p.component);
    const pinName = pins?.[idx] ?? String(idx + 1);
    return {
      center: { x: p.center[0], y: p.center[1] },
      width: p.width,
      height: p.height,
      shape: p.shape,
      layer: p.layer,
      netId: p.net,
      component: p.component,
      pinName,
      selected: false,
      ...(p.layers !== undefined ? { layers: p.layers } : {}),
      ...(p.plated !== undefined ? { plated: p.plated } : {}),
    };
  });

  const vias: RenderVia[] = layout.vias.map((v) => ({
    center: { x: v.center[0], y: v.center[1] },
    outerRadius: v.drill / 2 + v.annularRing,
    drillRadius: v.drill / 2,
    netId: v.net,
    selected: false,
  }));

  const boardOutline: Point2D[] = (layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y }));
  const outlineHoles: Point2D[][] | undefined = layout.outline?.holes?.map((hole) => hole.map(([x, y]) => ({ x, y })));
  const expectedNets = new Map(layout.netlist.nets.map((n) => [n.id, n.pins.map((p) => p.name)]));
  const rules: DesignRules =
    minTraceWidthMm !== undefined ? { ...DEFAULT_DESIGN_RULES, minTraceWidth: minTraceWidthMm } : DEFAULT_DESIGN_RULES;

  return runDRC({
    traces,
    pads,
    vias,
    boardOutline,
    rules,
    expectedNets,
    ...(outlineHoles !== undefined ? { outlineHoles } : {}),
  });
}

function collectBoardNetNames(board: KiCadBoard): Map<string, string> {
  const byUpper = new Map<string, string>();
  const register = (name: string): void => {
    if (!name) return;
    const upper = name.toUpperCase();
    if (!byUpper.has(upper)) {
      byUpper.set(upper, name);
    }
  };
  for (const net of board.nets) register(net.name);
  for (const seg of board.segments) register(seg.netName);
  for (const arc of board.arcs) register(arc.netName);
  return byUpper;
}

function resolveDiffPairNets(board: KiCadBoard, target: string): [string, string] | undefined {
  const byUpper = collectBoardNetNames(board);
  const targetUpper = target.toUpperCase();

  for (const [posSuf, negSuf] of DIFF_PAIR_SUFFIXES) {
    if (targetUpper.endsWith(posSuf)) {
      const base = targetUpper.slice(0, targetUpper.length - posSuf.length);
      if (!base) continue;
      const posNet = byUpper.get(targetUpper);
      const negNet = byUpper.get(`${base}${negSuf}`);
      if (posNet && negNet) return [posNet, negNet];
    }
    if (targetUpper.endsWith(negSuf)) {
      const base = targetUpper.slice(0, targetUpper.length - negSuf.length);
      if (!base) continue;
      const posNet = byUpper.get(`${base}${posSuf}`);
      const negNet = byUpper.get(targetUpper);
      if (posNet && negNet) return [posNet, negNet];
    }
    const posFromBase = byUpper.get(`${targetUpper}${posSuf}`);
    const negFromBase = byUpper.get(`${targetUpper}${negSuf}`);
    if (posFromBase && negFromBase) return [posFromBase, negFromBase];
  }

  return undefined;
}

function resolveTraceWidthTargetNets(board: KiCadBoard, target: string): string[] {
  const hasDirect = board.segments.some((s) => s.netName === target) || board.arcs.some((a) => a.netName === target);
  if (hasDirect) return [target];

  if (target.endsWith("_DIFF")) {
    const base = target.slice(0, target.length - 5);
    const pair = resolveDiffPairNets(board, base);
    if (pair) return [pair[0], pair[1]];
  }
  return [target];
}

function applyWidthToNets(
  board: KiCadBoard,
  nets: readonly string[],
  computeWidth: (currentWidth: number, netName: string) => number,
): boolean {
  const netSet = new Set(nets);
  let changed = false;

  for (const seg of board.segments) {
    if (!netSet.has(seg.netName)) continue;
    const next = computeWidth(seg.width, seg.netName);
    if (Math.abs(next - seg.width) > 1e-6) {
      seg.width = next;
      changed = true;
    }
  }
  for (const arc of board.arcs) {
    if (!netSet.has(arc.netName)) continue;
    const next = computeWidth(arc.width, arc.netName);
    if (Math.abs(next - arc.width) > 1e-6) {
      arc.width = next;
      changed = true;
    }
  }
  return changed;
}

function applyDiffPairLengthRepair(
  board: KiCadBoard,
  repair: KiCadParameterRepair,
  useMeanderLengthTuning = false,
): string | undefined {
  const pair = resolveDiffPairNets(board, repair.target);
  const parasitics = extractBoardParasitics(board);

  let targetNet = repair.target;
  let delta = Math.max(0, repair.suggestedValue - repair.currentValue);

  if (pair) {
    const [posNet, negNet] = pair;
    const lenPos = parasitics.nets[posNet]?.totalLengthMm ?? 0;
    const lenNeg = parasitics.nets[negNet]?.totalLengthMm ?? 0;
    targetNet = lenPos <= lenNeg ? posNet : negNet;
    delta = Math.abs(lenPos - lenNeg);
  }

  if (delta <= 1e-6) return undefined;

  if (useMeanderLengthTuning) {
    const currentLen = parasitics.nets[targetNet]?.totalLengthMm ?? 0;
    const meander = insertLengthTuningMeander(board, {
      net: targetNet,
      targetLengthMm: currentLen + delta,
    });
    if (meander.lobesInserted > 0 && meander.addedLengthMm > 1e-6) {
      board.segments = meander.board.segments;
      return `Inserted ${meander.lobesInserted} meander lobe(s) on '${targetNet}' (+${meander.addedLengthMm.toFixed(4)} mm) to match diff-pair length.`;
    }
  }

  let lastSeg: KiCadSegment | undefined;
  let fallbackDir: [number, number] | undefined;

  for (let i = board.segments.length - 1; i >= 0; i--) {
    const seg = board.segments[i];
    if (!seg || seg.netName !== targetNet) continue;
    if (!lastSeg) {
      lastSeg = seg;
    }
    const dx = seg.end[0] - seg.start[0];
    const dy = seg.end[1] - seg.start[1];
    const len = Math.hypot(dx, dy);
    if (len > 1e-9) {
      fallbackDir = [dx / len, dy / len];
      break;
    }
  }

  if (!lastSeg) return undefined;

  const dx = lastSeg.end[0] - lastSeg.start[0];
  const dy = lastSeg.end[1] - lastSeg.start[1];
  const len = Math.hypot(dx, dy);
  const unitDir: [number, number] = len > 1e-9 ? [dx / len, dy / len] : (fallbackDir ?? [1, 0]);

  lastSeg.end = [lastSeg.end[0] + unitDir[0] * delta, lastSeg.end[1] + unitDir[1] * delta];
  return `Extended '${targetNet}' by ${delta.toFixed(4)} mm to match diff-pair length.`;
}

interface CoupledSegmentPair {
  layer: string;
  segA: KiCadSegment;
  segB: KiCadSegment;
  nx: number;
  ny: number;
  dSignedAtoB: number;
  currentSpacingMm: number;
}

function findClosestCoupledSegmentPair(
  board: KiCadBoard,
  netA: string,
  netB: string,
  preferredLayer?: string,
): CoupledSegmentPair | undefined {
  const segsA = board.segments.filter(
    (s) => s.netName === netA && (preferredLayer === undefined || s.layer === preferredLayer),
  );
  const segsB = board.segments.filter(
    (s) => s.netName === netB && (preferredLayer === undefined || s.layer === preferredLayer),
  );

  let bestParallel: CoupledSegmentPair | undefined;
  let bestFallback: CoupledSegmentPair | undefined;

  for (const a of segsA) {
    const dxA = a.end[0] - a.start[0];
    const dyA = a.end[1] - a.start[1];
    const lenA = Math.hypot(dxA, dyA);
    if (lenA <= 1e-9) continue;
    const uxA = dxA / lenA;
    const uyA = dyA / lenA;

    for (const b of segsB) {
      if (a.layer !== b.layer) continue;
      const dxB = b.end[0] - b.start[0];
      const dyB = b.end[1] - b.start[1];
      const lenB = Math.hypot(dxB, dyB);
      if (lenB <= 1e-9) continue;
      const uxB = dxB / lenB;
      const uyB = dyB / lenB;

      const aIsRef = lenA >= lenB;
      const ref = aIsRef ? a : b;
      const other = aIsRef ? b : a;
      const refLen = aIsRef ? lenA : lenB;
      const ux = aIsRef ? uxA : uxB;
      const uy = aIsRef ? uyA : uyB;
      const nx = -uy;
      const ny = ux;

      const rx0 = other.start[0] - ref.start[0];
      const ry0 = other.start[1] - ref.start[1];
      const rx1 = other.end[0] - ref.start[0];
      const ry1 = other.end[1] - ref.start[1];

      const t0 = rx0 * ux + ry0 * uy;
      const t1 = rx1 * ux + ry1 * uy;
      const ovStart = Math.max(0, Math.min(t0, t1));
      const ovEnd = Math.min(refLen, Math.max(t0, t1));
      const parallelLen = Math.max(0, ovEnd - ovStart);

      const d0 = rx0 * nx + ry0 * ny;
      const d1 = rx1 * nx + ry1 * ny;
      const tMid = 0.5 * (ovStart + ovEnd);
      const frac = Math.abs(t1 - t0) > 1e-9 ? (tMid - t0) / (t1 - t0) : 0.5;
      const dMid = d0 + frac * (d1 - d0);
      const dSignedAtoB = aIsRef ? dMid : -dMid;
      const currentSpacingMm = Math.max(0, Math.abs(dMid) - 0.5 * (a.width + b.width));

      const candidate: CoupledSegmentPair = {
        layer: a.layer,
        segA: a,
        segB: b,
        nx,
        ny,
        dSignedAtoB,
        currentSpacingMm,
      };

      const cosTheta = uxA * uxB + uyA * uyB;
      if (Math.abs(cosTheta) >= 0.98 && parallelLen >= 0.25) {
        if (!bestParallel || candidate.currentSpacingMm < bestParallel.currentSpacingMm) {
          bestParallel = candidate;
        }
      } else if (!bestFallback || candidate.currentSpacingMm < bestFallback.currentSpacingMm) {
        bestFallback = candidate;
      }
    }
  }

  return bestParallel ?? bestFallback;
}

function shiftNetGeometryOnLayer(board: KiCadBoard, netName: string, layer: string, dx: number, dy: number): boolean {
  let shifted = false;
  for (const seg of board.segments) {
    if (seg.netName !== netName || seg.layer !== layer) continue;
    seg.start = [seg.start[0] + dx, seg.start[1] + dy];
    seg.end = [seg.end[0] + dx, seg.end[1] + dy];
    shifted = true;
  }
  for (const arc of board.arcs) {
    if (arc.netName !== netName || arc.layer !== layer) continue;
    arc.start = [arc.start[0] + dx, arc.start[1] + dy];
    arc.mid = [arc.mid[0] + dx, arc.mid[1] + dy];
    arc.end = [arc.end[0] + dx, arc.end[1] + dy];
    shifted = true;
  }
  return shifted;
}

function applyTraceSpacingRepair(
  board: KiCadBoard,
  netA: string,
  netB: string,
  targetSpacingMm: number,
): string | undefined {
  const couplings = extractAdjacentTraceCoupling(board, {
    maxSpacingMm: 2.5,
    minParallelLengthMm: 0.25,
  }).filter((c) => (c.netA === netA && c.netB === netB) || (c.netA === netB && c.netB === netA));

  const layersToFix = couplings.length > 0 ? Array.from(new Set(couplings.map((c) => c.layer))) : [undefined];

  let anyShifted = false;
  let appliedDelta = 0;

  for (const layer of layersToFix) {
    const pair = findClosestCoupledSegmentPair(board, netA, netB, layer);
    if (!pair) continue;

    const requiredDelta = Math.max(0, targetSpacingMm - pair.currentSpacingMm);
    if (requiredDelta <= 1e-6) continue;

    // Add 1 um margin so 4-decimal solver quantization does not leave NEXT infinitesimally over threshold
    const shiftMag = requiredDelta + 1e-3;
    const sign = pair.dSignedAtoB >= 0 ? 1 : -1;
    const dx = sign * pair.nx * shiftMag;
    const dy = sign * pair.ny * shiftMag;

    if (shiftNetGeometryOnLayer(board, netB, pair.layer, dx, dy)) {
      anyShifted = true;
      appliedDelta = Math.max(appliedDelta, shiftMag);
    }
  }

  if (!anyShifted) return undefined;
  return `Shifted '${netB}' laterally by ${appliedDelta.toFixed(4)} mm away from '${netA}' (spacing >= ${targetSpacingMm.toFixed(4)} mm).`;
}

/**
 * Runs a Counterexample-Guided Inductive Synthesis (CEGIS) repair loop on a `KiCadBoard`,
 * iteratively resolving impedance, ampacity, diff-pair skew, crosstalk spacing, DRC
 * trace-width/clearance, and unpoured copper zone (`K5003`) violations.
 */
export function repairKiCadBoard(
  board: KiCadBoard,
  spec?: KiCadFormalSpec,
  options?: KiCadRepairOptions,
): KiCadRepairResult {
  const maxIterations = Math.max(1, Math.floor(options?.maxIterations ?? 6));
  const pourZones = options?.pourZones !== false;
  const checkDrc = options?.checkDrc !== false;
  const minTraceWidthMm = options?.minTraceWidthMm;
  const useMeanderLengthTuning = options?.useMeanderLengthTuning === true;
  const drcMinWidthFloor = minTraceWidthMm ?? DEFAULT_DESIGN_RULES.minTraceWidth;

  let current: KiCadBoard = structuredClone(board);
  const iterations: KiCadRepairIteration[] = [];
  const appliedRepairs: string[] = [];
  const minWidthFloorByNet = new Map<string, number>();

  let initialReport: KiCadFormalVerificationReport | undefined;
  let finalReport: KiCadFormalVerificationReport | undefined;
  let converged = false;

  for (let iter = 1; iter <= maxIterations; iter++) {
    const report = verifyKiCadBoardFormal(current, spec);
    if (!initialReport) initialReport = report;
    finalReport = report;

    const lintDiags = lintKiCadBoard(current);
    const unpouredZones = lintDiags.filter((d) => d.code === KiCadErrorCode.UNPOURED_COPPER_ZONE.code).length;

    const drcResult = checkDrc ? runBoardDrc(current, minTraceWidthMm) : undefined;
    const drcErrorViolations = drcResult ? drcResult.violations.filter((v) => v.severity === "error") : [];
    const drcErrors = drcErrorViolations.length;

    if (report.sat && drcErrors === 0 && unpouredZones === 0) {
      iterations.push({
        iteration: iter,
        sat: true,
        drcErrors: 0,
        unpouredZones: 0,
        appliedActions: [],
      });
      converged = true;
      break;
    }

    const appliedActions: string[] = [];
    let geometryModified = false;

    // 1. Apply trace_width (Z0) repairs first, respecting previously established safety floors
    for (const repair of report.repairs) {
      if (repair.kind !== "trace_width") continue;
      const nets = resolveTraceWidthTargetNets(current, repair.target);
      const changed = applyWidthToNets(current, nets, (_w, netName) => {
        const floor = Math.max(minWidthFloorByNet.get(netName) ?? 0, checkDrc ? drcMinWidthFloor : 0);
        return Math.max(repair.suggestedValue, floor);
      });
      if (changed) {
        geometryModified = true;
        appliedActions.push(
          `Adjusted trace width on '${repair.target}' to ${repair.suggestedValue.toFixed(4)} mm (Z0).`,
        );
      }
    }

    // 2. Apply ampacity_width repairs monotonically upward
    for (const repair of report.repairs) {
      if (repair.kind !== "ampacity_width") continue;
      const prevFloor = minWidthFloorByNet.get(repair.target) ?? 0;
      const nextFloor = Math.max(prevFloor, repair.suggestedValue);
      minWidthFloorByNet.set(repair.target, nextFloor);

      const changed = applyWidthToNets(current, [repair.target], (w) => Math.max(w, nextFloor));
      if (changed) {
        geometryModified = true;
        appliedActions.push(
          `Widened trace on '${repair.target}' to >= ${repair.suggestedValue.toFixed(4)} mm (ampacity).`,
        );
      }
    }

    // 3. Clamp sub-floor traces when DRC flags trace-width
    const hasTraceWidthDrc = drcErrorViolations.some(
      (v) => v.rule === "min-trace-width" || v.rule.includes("trace-width"),
    );
    if (hasTraceWidthDrc) {
      const clampedNets = new Set<string>();
      for (const seg of current.segments) {
        if (seg.width < drcMinWidthFloor - 1e-6) {
          seg.width = drcMinWidthFloor;
          clampedNets.add(seg.netName || "__UNASSIGNED__");
          minWidthFloorByNet.set(seg.netName, Math.max(minWidthFloorByNet.get(seg.netName) ?? 0, drcMinWidthFloor));
          geometryModified = true;
        }
      }
      for (const arc of current.arcs) {
        if (arc.width < drcMinWidthFloor - 1e-6) {
          arc.width = drcMinWidthFloor;
          clampedNets.add(arc.netName || "__UNASSIGNED__");
          minWidthFloorByNet.set(arc.netName, Math.max(minWidthFloorByNet.get(arc.netName) ?? 0, drcMinWidthFloor));
          geometryModified = true;
        }
      }
      if (clampedNets.size > 0) {
        appliedActions.push(
          `Clamped trace width on [${Array.from(clampedNets).join(", ")}] to >= ${drcMinWidthFloor.toFixed(4)} mm (DRC trace-width).`,
        );
      }
    }

    // 4. Apply diff_pair_length repairs by meander length tuning or extending the shorter net's last segment
    for (const repair of report.repairs) {
      if (repair.kind !== "diff_pair_length") continue;
      const action = applyDiffPairLengthRepair(current, repair, useMeanderLengthTuning);
      if (action) {
        geometryModified = true;
        appliedActions.push(action);
      }
    }

    // 5. Apply trace_spacing repairs for crosstalk violations
    const repairedSpacingPairs = new Set<string>();
    for (const repair of report.repairs) {
      if (repair.kind !== "trace_spacing") continue;
      const parts = repair.target.split("<->");
      if (parts.length !== 2 || !parts[0] || !parts[1]) continue;
      const [netA, netB] = parts;
      const pairKey = [netA, netB].sort().join("<->");
      repairedSpacingPairs.add(pairKey);

      const action = applyTraceSpacingRepair(current, netA, netB, repair.suggestedValue);
      if (action) {
        geometryModified = true;
        appliedActions.push(action);
      }
    }

    // 5b. Fallback for trace-to-trace DRC copper-clearance violations not covered by crosstalk
    for (const v of drcErrorViolations) {
      if (v.rule !== "copper-clearance" || !v.message.startsWith("Trace-to-trace clearance")) {
        continue;
      }
      const [netA, netB] = v.affectedObjects;
      if (!netA || !netB) continue;
      const pairKey = [netA, netB].sort().join("<->");
      if (repairedSpacingPairs.has(pairKey)) continue;
      repairedSpacingPairs.add(pairKey);

      const action = applyTraceSpacingRepair(current, netA, netB, DEFAULT_DESIGN_RULES.minClearance);
      if (action) {
        geometryModified = true;
        appliedActions.push(action);
      }
    }

    // 6. Pour unpoured .Cu zones (or refresh poured zones after geometry changes)
    const hasCopperZones = current.zones.some((z) => z.layer.endsWith(".Cu") && z.vertices.length >= 3);
    if (pourZones && (unpouredZones > 0 || (geometryModified && hasCopperZones))) {
      current = pourBoardCopperZones(current);
      if (unpouredZones > 0) {
        appliedActions.push(`Poured ${unpouredZones} unpoured copper zone(s).`);
      }
    }

    iterations.push({
      iteration: iter,
      sat: report.sat,
      drcErrors,
      unpouredZones,
      appliedActions,
    });
    for (const act of appliedActions) {
      appliedRepairs.push(act);
    }

    if (appliedActions.length === 0) {
      break;
    }
  }

  if (!converged) {
    const postReport = verifyKiCadBoardFormal(current, spec);
    finalReport = postReport;
    const postLint = lintKiCadBoard(current);
    const postUnpoured = postLint.filter((d) => d.code === KiCadErrorCode.UNPOURED_COPPER_ZONE.code).length;
    const postDrcErrors = checkDrc
      ? runBoardDrc(current, minTraceWidthMm).violations.filter((v) => v.severity === "error").length
      : 0;
    converged = postReport.sat && postDrcErrors === 0 && postUnpoured === 0;
  }

  const repairedSource = exportToKiCadPcb(kicadBoardToPcbLayout(current));
  const resolvedInitial = initialReport!;
  const resolvedFinal = finalReport!;

  return {
    repairedBoard: current,
    repairedSource,
    converged,
    iterations,
    initialReport: resolvedInitial,
    finalReport: resolvedFinal,
    proofManifest: resolvedFinal.proofManifest,
    appliedRepairs,
  };
}
