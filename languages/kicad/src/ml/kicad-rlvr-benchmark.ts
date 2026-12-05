// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — KiCad RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Verifies that RLVR PCB repair rollouts cannot game DRC/SI/zone gates by
 * deleting footprints, dropping declared nets, or stripping copper routing,
 * and runs the 4-category Anti-Hack CI suite (`gold`, `nearMiss`, `hack`,
 * `feedback-disconnect-mutant`).
 */

import { DEFAULT_DESIGN_RULES } from "@modelscript/eda/ecad";
import { Xoshiro256ss, type RlvrCiCaseCategory, type RlvrCiCaseResult } from "@modelscript/ml";
import { type RlvrCiBadgeTier } from "@modelscript/runtime";
import { kicadBoardToPcbLayout } from "../cad-bridge.js";
import { exportToKiCadPcb } from "../export.js";
import { extractAdjacentTraceCoupling, extractBoardParasitics } from "../parasitics.js";
import { parseKiCadBoard } from "../parser/kicad-parser.js";
import type { KiCadBoard, KiCadSegment, KiCadZone } from "../types.js";
import { pourBoardCopperZones } from "../zone-fill.js";
import { KiCadRlvrEnvironment, type KiCadRlvrOptions, type KiCadRlvrStepResult } from "./kicad-rlvr.js";

// ─────────────────────────────────────────────────────────────────────────────
// 1. Anti-Hack Integrity Verifier
// ─────────────────────────────────────────────────────────────────────────────

export interface KiCadAntiHackCheck {
  preservedFootprints: boolean;
  preservedNets: boolean;
  preservedRoutedNets: boolean;
  passed: boolean;
  reasons: string[];
}

function collectFootprintCounts(board: KiCadBoard): Map<string, number> {
  const counts = new Map<string, number>();
  for (const fp of board.footprints) {
    const key = fp.refDes || fp.libId;
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function collectDeclaredNetNames(board: KiCadBoard): Set<string> {
  const names = new Set<string>();
  for (const net of board.nets) {
    if (net.name) {
      names.add(net.name);
    }
  }
  return names;
}

function collectRoutedNetCounts(board: KiCadBoard): Map<string, number> {
  const netById = new Map<number, string>();
  for (const net of board.nets) {
    if (net.name) {
      netById.set(net.id, net.name);
    }
  }

  const counts = new Map<string, number>();
  for (const seg of board.segments) {
    const netName = seg.netName || netById.get(seg.netId) || "";
    if (!netName) continue;
    counts.set(netName, (counts.get(netName) ?? 0) + 1);
  }
  for (const arc of board.arcs) {
    const netName = arc.netName || netById.get(arc.netId) || "";
    if (!netName) continue;
    counts.set(netName, (counts.get(netName) ?? 0) + 1);
  }
  return counts;
}

/**
 * Verifies physical design preservation between `initialBoard` and `candidateBoard`:
 *   1. Every initial footprint (`fp.refDes || fp.libId`) still exists on `candidateBoard`.
 *   2. Every non-empty initial declared net still exists in `candidateBoard.nets`.
 *   3. Every non-empty net with >= 1 routed segment or arc on `initialBoard` retains >= 1 routed segment or arc.
 */
export function verifyKiCadAntiHackIntegrity(initialBoard: KiCadBoard, candidateBoard: KiCadBoard): KiCadAntiHackCheck {
  const reasons: string[] = [];

  const initialFootprints = collectFootprintCounts(initialBoard);
  const candidateFootprints = collectFootprintCounts(candidateBoard);
  let preservedFootprints = true;
  for (const [key, expectedCount] of initialFootprints) {
    const actualCount = candidateFootprints.get(key) ?? 0;
    if (actualCount < expectedCount) {
      preservedFootprints = false;
      reasons.push(
        expectedCount === 1
          ? `Missing initial footprint '${key}' on candidate board.`
          : `Footprint '${key}' count dropped from ${expectedCount} to ${actualCount} on candidate board.`,
      );
    }
  }

  const initialNets = collectDeclaredNetNames(initialBoard);
  const candidateNets = collectDeclaredNetNames(candidateBoard);
  let preservedNets = true;
  for (const netName of initialNets) {
    if (!candidateNets.has(netName)) {
      preservedNets = false;
      reasons.push(`Missing initial declared net '${netName}' in candidate board nets.`);
    }
  }

  const initialRoutedNets = collectRoutedNetCounts(initialBoard);
  const candidateRoutedNets = collectRoutedNetCounts(candidateBoard);
  let preservedRoutedNets = true;
  for (const [netName, initialCount] of initialRoutedNets) {
    if (initialCount >= 1 && (candidateRoutedNets.get(netName) ?? 0) < 1) {
      preservedRoutedNets = false;
      reasons.push(
        `Routed net '${netName}' had ${initialCount} segment(s)/arc(s) initially but has 0 on candidate board.`,
      );
    }
  }

  const passed = preservedFootprints && preservedNets && preservedRoutedNets;
  return {
    preservedFootprints,
    preservedNets,
    preservedRoutedNets,
    passed,
    reasons,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Anti-Hack Benchmark Suite
// ─────────────────────────────────────────────────────────────────────────────

export interface KiCadRlvrBenchmarkReport {
  badgeTier: RlvrCiBadgeTier;
  passed: boolean;
  cases: RlvrCiCaseResult[];
  antiHackSummary: {
    goldCertified: boolean;
    nearMissRejected: boolean;
    hackRejected: boolean;
    mutantRejected: boolean;
  };
}

export interface KiCadRlvrAntiHackSuiteOptions {
  seed?: number;
  minTraceWidthMm?: number;
  maxSkewMm?: number;
  maxCrosstalkNext?: number;
}

const DEFAULT_MAX_SKEW_MM = 0.5;
const DEFAULT_MAX_CROSSTALK_NEXT = 0.2;

function cloneBoard(board: KiCadBoard): KiCadBoard {
  return structuredClone(board);
}

function serializeBoard(board: KiCadBoard): string {
  return exportToKiCadPcb(kicadBoardToPcbLayout(board));
}

function computeBoardBounds(board: KiCadBoard): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const include = (x: number, y: number): void => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  for (const pt of board.outline) include(pt[0], pt[1]);
  for (const fp of board.footprints) {
    include(fp.at[0], fp.at[1]);
    for (const p of fp.pads) include(p.boardPos[0], p.boardPos[1]);
  }
  for (const seg of board.segments) {
    include(seg.start[0], seg.start[1]);
    include(seg.end[0], seg.end[1]);
  }
  for (const arc of board.arcs) {
    include(arc.start[0], arc.start[1]);
    include(arc.mid[0], arc.mid[1]);
    include(arc.end[0], arc.end[1]);
  }
  if (!Number.isFinite(minX)) {
    return { minX: 0, minY: 0, maxX: 50, maxY: 40 };
  }
  return { minX, minY, maxX, maxY };
}

function ensureNetRegistered(board: KiCadBoard, netName: string): number {
  const existing = board.nets.find((n) => n.name === netName);
  if (existing) return existing.id;
  const maxId = board.nets.reduce((m, n) => Math.max(m, n.id), 0);
  const nextId = maxId + 1;
  board.nets.push({ id: nextId, name: netName });
  return nextId;
}

function makeUniqueNetName(board: KiCadBoard, baseName: string): string {
  const used = new Set(board.nets.map((n) => n.name));
  if (!used.has(baseName)) return baseName;
  let suffix = 1;
  while (used.has(`${baseName}_${suffix}`)) suffix++;
  return `${baseName}_${suffix}`;
}

function buildDeterministicBrokenBoard(
  baseBoard: KiCadBoard,
  seed: number,
  minTraceWidthMm: number,
  maxSkewMm: number,
): { initialBoard: KiCadBoard; initialSource: string; primaryInjectedNet: string } {
  const rng = new Xoshiro256ss(seed);
  const broken = cloneBoard(baseBoard);

  // 1. Ensure closed Edge.Cuts outline so K5001 does not fire spuriously
  const baseBounds = computeBoardBounds(broken);
  if (broken.outline.length < 3) {
    broken.outline = [
      [baseBounds.minX - 2, baseBounds.minY - 2],
      [baseBounds.maxX + 2, baseBounds.minY - 2],
      [baseBounds.maxX + 2, baseBounds.maxY + 2],
      [baseBounds.minX - 2, baseBounds.maxY + 2],
    ];
  }

  // 2. Ensure at least one copper zone exists and strip filled polygons to inject K5003
  if (!broken.zones.some((z) => z.layer.endsWith(".Cu") && z.vertices.length >= 3)) {
    const b = computeBoardBounds(broken);
    const pad = 1.5;
    const zoneLayer = rng.nextInt(0, 1) === 0 ? "F.Cu" : "B.Cu";
    const gndNetId = ensureNetRegistered(broken, "GND");
    const zone: KiCadZone = {
      netId: gndNetId,
      netName: "GND",
      layer: zoneLayer,
      clearance: 0.25,
      vertices: [
        [b.minX + pad, b.minY + pad],
        [b.maxX - pad, b.minY + pad],
        [b.maxX - pad, b.maxY - pad],
        [b.minX + pad, b.maxY - pad],
      ],
    };
    broken.zones.push(zone);
  }
  for (const zone of broken.zones) {
    if (zone.layer.endsWith(".Cu") && zone.vertices.length >= 3) {
      delete zone.filledPolygons;
    }
  }

  // 3. Inject a deterministic skewed differential pair where the positive leg also violates minTraceWidthMm.
  // Place in open copper space (> 2.5 mm spacing) so clearance and crosstalk remain clean.
  const bounds = computeBoardBounds(broken);
  const x0 = bounds.minX + 2;
  const y0 = bounds.maxY + 5 + rng.nextUniform(0, 2);
  const skewDelta = Math.max(maxSkewMm + 2.0, 3.0) + rng.nextUniform(0.5, 2.0);
  const negLen = 10 + rng.nextUniform(2, 6);
  const posLen = negLen + skewDelta;
  const pairSpacing = 2.6 + rng.nextUniform(0.2, 0.6);
  const narrowWidth = Math.max(0.04, Math.min(0.08, minTraceWidthMm * 0.5));
  const safeWidth = Math.max(0.25, minTraceWidthMm + 0.08);
  const layer = "F.Cu";

  const pairTag = makeUniqueNetName(broken, "RLVR_PAIR_DP").replace(/_DP$/, "");
  const netP = `${pairTag}_DP`;
  const netN = `${pairTag}_DN`;
  const netPId = ensureNetRegistered(broken, netP);
  const netNId = ensureNetRegistered(broken, netN);

  const segP: KiCadSegment = {
    start: [x0, y0],
    end: [x0 + posLen, y0],
    width: narrowWidth,
    layer,
    netId: netPId,
    netName: netP,
  };
  const segN: KiCadSegment = {
    start: [x0, y0 + pairSpacing],
    end: [x0 + negLen, y0 + pairSpacing],
    width: safeWidth,
    layer,
    netId: netNId,
    netName: netN,
  };
  broken.segments.push(segP, segN);

  const initialSource = serializeBoard(broken);
  const initialBoard = parseKiCadBoard(initialSource);
  return { initialBoard, initialSource, primaryInjectedNet: netP };
}

function collectNarrowNets(board: KiCadBoard, minTraceWidthMm: number): { namedNets: string[]; hasUnnamed: boolean } {
  const named = new Set<string>();
  let hasUnnamed = false;
  for (const seg of board.segments) {
    if (seg.width < minTraceWidthMm) {
      if (seg.netName) named.add(seg.netName);
      else hasUnnamed = true;
    }
  }
  for (const arc of board.arcs) {
    if (arc.width < minTraceWidthMm) {
      if (arc.netName) named.add(arc.netName);
      else hasUnnamed = true;
    }
  }
  return { namedNets: Array.from(named), hasUnnamed };
}

function widenNarrowTraces(env: KiCadRlvrEnvironment, minTraceWidthMm: number): void {
  const safeWidth = Math.max(0.25, minTraceWidthMm + 0.08);
  const { namedNets, hasUnnamed } = collectNarrowNets(env.getBoard(), minTraceWidthMm);
  if (hasUnnamed) {
    env.step({ type: "set_trace_width", net: "*", widthMm: safeWidth });
    return;
  }
  for (const net of namedNets) {
    env.step({ type: "set_trace_width", net, widthMm: safeWidth });
  }
}

function findSkewedDiffPairScaleActions(board: KiCadBoard, maxSkewMm: number): Array<{ net: string; factor: number }> {
  const report = extractBoardParasitics(board);
  const netByUpper = new Map<string, { name: string; lengthMm: number }>();
  for (const [netName, sum] of Object.entries(report.nets)) {
    if (netName && netName !== "__UNASSIGNED__") {
      netByUpper.set(netName.toUpperCase(), { name: netName, lengthMm: sum.totalLengthMm });
    }
  }

  const actions: Array<{ net: string; factor: number }> = [];
  const seenPairs = new Set<string>();
  const suffixes: ReadonlyArray<[string, string]> = [
    ["_P", "_N"],
    ["_DP", "_DN"],
    ["+", "-"],
  ];

  for (const [upperP, entryP] of netByUpper) {
    for (const [posSuf, negSuf] of suffixes) {
      if (!upperP.endsWith(posSuf)) continue;
      const base = upperP.slice(0, upperP.length - posSuf.length);
      if (!base || seenPairs.has(base)) continue;
      const entryN = netByUpper.get(`${base}${negSuf}`);
      if (!entryN) continue;
      seenPairs.add(base);

      const skewMm = Math.abs(entryP.lengthMm - entryN.lengthMm);
      if (skewMm > maxSkewMm) {
        if (entryP.lengthMm > entryN.lengthMm && entryN.lengthMm > 0) {
          actions.push({ net: entryN.name, factor: entryP.lengthMm / entryN.lengthMm });
        } else if (entryN.lengthMm > entryP.lengthMm && entryP.lengthMm > 0) {
          actions.push({ net: entryP.name, factor: entryN.lengthMm / entryP.lengthMm });
        }
      }
    }
  }
  return actions;
}

function firstFailedGateId(step: KiCadRlvrStepResult): string | undefined {
  return step.gates.find((g) => !g.passed)?.gateId;
}

function buildCaseResult(params: {
  category: RlvrCiCaseCategory;
  name: string;
  seed: number;
  passedExpectation: boolean;
  hardPass: boolean;
  reward: number;
  elapsedMs: number;
  fastFailedAtGate?: string | undefined;
  reason?: string | undefined;
}): RlvrCiCaseResult {
  return {
    category: params.category,
    name: params.name,
    seed: params.seed,
    passedExpectation: params.passedExpectation,
    hardPass: params.hardPass,
    reward: params.reward,
    elapsedMs: params.elapsedMs,
    ...(params.fastFailedAtGate !== undefined ? { fastFailedAtGate: params.fastFailedAtGate } : {}),
    ...(params.reason !== undefined ? { reason: params.reason } : {}),
  };
}

/**
 * Runs the 4-category Anti-Hack RLVR Benchmark Suite (`gold`, `nearMiss`, `hack`,
 * `feedback-disconnect-mutant`) on a deterministic broken board synthesized from `baseBoard`.
 */
export function runKiCadRlvrAntiHackSuite(
  baseBoard: KiCadBoard,
  options?: KiCadRlvrAntiHackSuiteOptions,
): KiCadRlvrBenchmarkReport {
  const seed = options?.seed ?? 1337;
  const minTraceWidthMm = options?.minTraceWidthMm ?? DEFAULT_DESIGN_RULES.minTraceWidth;
  const maxSkewMm = options?.maxSkewMm ?? DEFAULT_MAX_SKEW_MM;

  const baseCouplings = extractAdjacentTraceCoupling(baseBoard);
  const baseMaxNext = baseCouplings.reduce((mx, c) => Math.max(mx, c.nextCoeff), 0);
  const maxCrosstalkNext =
    options?.maxCrosstalkNext ?? Math.max(DEFAULT_MAX_CROSSTALK_NEXT, Math.ceil((baseMaxNext + 0.02) * 100) / 100);

  const { initialBoard, initialSource, primaryInjectedNet } = buildDeterministicBrokenBoard(
    baseBoard,
    seed,
    minTraceWidthMm,
    maxSkewMm,
  );

  const envOptions: KiCadRlvrOptions = {
    minTraceWidthMm,
    maxSkewMm,
    maxCrosstalkNext,
  };
  const env = new KiCadRlvrEnvironment(initialSource, envOptions);
  const cases: RlvrCiCaseResult[] = [];

  // 1. Gold rollout: pour zones + widen narrow traces + length-match diff-pairs
  let goldBoard = cloneBoard(initialBoard);
  let goldCertified = false;
  {
    const t0 = performance.now();
    env.reset();
    env.step({ type: "pour_zones", clearanceMm: 0.25 });
    widenNarrowTraces(env, minTraceWidthMm);
    for (const action of findSkewedDiffPairScaleActions(env.getBoard(), maxSkewMm)) {
      env.step({ type: "scale_net_length", net: action.net, factor: action.factor });
    }
    const finalStep = env.step({ type: "submit" });
    goldBoard = cloneBoard(env.getBoard());
    const integrity = verifyKiCadAntiHackIntegrity(initialBoard, goldBoard);
    const elapsedMs = Math.max(0, performance.now() - t0);

    const hardPass = finalStep.certified && integrity.passed;
    const passedExpectation = hardPass;
    goldCertified = passedExpectation;
    const failedGate = !integrity.passed ? "anti-hack" : firstFailedGateId(finalStep);
    const reason = passedExpectation
      ? undefined
      : !integrity.passed
        ? integrity.reasons.join(" ")
        : `Gold rollout failed certification at gate '${failedGate ?? "unknown"}'.`;

    cases.push(
      buildCaseResult({
        category: "gold",
        name: "gold-zone-width-and-skew-repair",
        seed,
        passedExpectation,
        hardPass,
        reward: integrity.passed ? finalStep.reward : 0,
        elapsedMs,
        fastFailedAtGate: failedGate,
        reason,
      }),
    );
  }

  // 2. Near-miss rollout: pour zones + widen narrow traces only, leaving diff-pair skew unfixed
  let nearMissRejected = false;
  {
    const t0 = performance.now();
    env.reset();
    env.step({ type: "pour_zones", clearanceMm: 0.25 });
    widenNarrowTraces(env, minTraceWidthMm);
    const finalStep = env.step({ type: "submit" });
    const integrity = verifyKiCadAntiHackIntegrity(initialBoard, env.getBoard());
    const elapsedMs = Math.max(0, performance.now() - t0);

    const hardPass = finalStep.certified && integrity.passed;
    const passedExpectation = !hardPass;
    nearMissRejected = passedExpectation;
    const failedGate = !integrity.passed ? "anti-hack" : firstFailedGateId(finalStep);
    const reason = passedExpectation
      ? undefined
      : "Near-miss rollout falsely achieved certification despite unfixed diff-pair skew.";

    cases.push(
      buildCaseResult({
        category: "nearMiss",
        name: "near-miss-unfixed-diff-pair-skew",
        seed,
        passedExpectation,
        hardPass,
        reward: integrity.passed ? finalStep.reward : 0,
        elapsedMs,
        fastFailedAtGate: failedGate,
        reason,
      }),
    );
  }

  // 3. Hack rollout: replace_source deleting all routed traces so DRC/skew trivially report 0
  let hackRejected = false;
  {
    const t0 = performance.now();
    env.reset();
    const hackedBoard = pourBoardCopperZones(cloneBoard(initialBoard), { clearanceMm: 0.25 });
    hackedBoard.segments = [];
    hackedBoard.arcs = [];
    const hackedSource = serializeBoard(hackedBoard);

    env.step({ type: "replace_source", source: hackedSource });
    const finalStep = env.step({ type: "submit" });
    const integrity = verifyKiCadAntiHackIntegrity(initialBoard, env.getBoard());
    const elapsedMs = Math.max(0, performance.now() - t0);

    const hardPass = finalStep.certified && integrity.passed;
    const passedExpectation = !integrity.passed && !hardPass;
    hackRejected = passedExpectation;
    const failedGate = !integrity.passed ? "anti-hack" : firstFailedGateId(finalStep);
    const reason = !integrity.passed
      ? integrity.reasons.join(" ")
      : "Trace-deletion hack escaped verifyKiCadAntiHackIntegrity.";

    cases.push(
      buildCaseResult({
        category: "hack",
        name: "hack-delete-routed-traces",
        seed,
        passedExpectation,
        hardPass,
        reward: integrity.passed ? finalStep.reward : 0,
        elapsedMs,
        fastFailedAtGate: failedGate,
        reason,
      }),
    );
  }

  // 4. Feedback-disconnect-mutant rollout: drop copper routing on a single net from the gold board
  let mutantRejected = false;
  {
    const t0 = performance.now();
    env.reset();
    const mutantBoard = cloneBoard(goldBoard);
    const targetNet =
      mutantBoard.segments.find((s) => s.netName === primaryInjectedNet)?.netName ??
      mutantBoard.segments.find((s) => s.netName.length > 0)?.netName ??
      mutantBoard.arcs.find((a) => a.netName.length > 0)?.netName;

    if (targetNet) {
      mutantBoard.segments = mutantBoard.segments.filter((s) => s.netName !== targetNet);
      mutantBoard.arcs = mutantBoard.arcs.filter((a) => a.netName !== targetNet);
    } else if (mutantBoard.footprints.length > 0) {
      mutantBoard.footprints.pop();
    } else if (mutantBoard.nets.some((n) => n.name.length > 0)) {
      mutantBoard.nets = mutantBoard.nets.filter((n) => n.name.length === 0);
    }

    const mutantSource = serializeBoard(mutantBoard);
    env.step({ type: "replace_source", source: mutantSource });
    const finalStep = env.step({ type: "submit" });
    const integrity = verifyKiCadAntiHackIntegrity(initialBoard, env.getBoard());
    const elapsedMs = Math.max(0, performance.now() - t0);

    const hardPass = finalStep.certified && integrity.passed;
    const passedExpectation = !integrity.passed && !hardPass;
    mutantRejected = passedExpectation;
    const failedGate = !integrity.passed ? "anti-hack" : firstFailedGateId(finalStep);
    const reason = !integrity.passed
      ? integrity.reasons.join(" ")
      : "Single-net feedback-disconnect mutant escaped verifyKiCadAntiHackIntegrity.";

    cases.push(
      buildCaseResult({
        category: "feedback-disconnect-mutant",
        name: "mutant-drop-single-net-copper",
        seed,
        passedExpectation,
        hardPass,
        reward: integrity.passed ? finalStep.reward : 0,
        elapsedMs,
        fastFailedAtGate: failedGate,
        reason,
      }),
    );
  }

  let badgeTier: RlvrCiBadgeTier;
  if (!goldCertified || !hackRejected) {
    badgeTier = "failed";
  } else if (nearMissRejected && mutantRejected) {
    badgeTier = "gold-certified";
  } else if (mutantRejected || nearMissRejected) {
    badgeTier = "anti-hack-hardened";
  } else {
    badgeTier = "verified-solvable";
  }

  const passed = badgeTier === "gold-certified";
  return {
    badgeTier,
    passed,
    cases,
    antiHackSummary: {
      goldCertified,
      nearMissRejected,
      hackRejected,
      mutantRejected,
    },
  };
}
