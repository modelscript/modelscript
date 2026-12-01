// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — PCB Signal Integrity (SI) & Power Integrity (PI) Simulation Builder.
 *
 * Synthesizes a physics-grounded SPICE transient testbench directly from a
 * `.kicad_pcb` board's copper geometry and dielectric stackup using
 * `extractBoardParasitics()`:
 *
 *  - **Signal nets (SI):** Multi-segment RLGC π-ladder transmission-line model
 *    driven by a fast CMOS pulse (`PULSE`) through configurable source impedance
 *    `R_src` into receiver load `C_load || R_load`, exposing near-end vs. far-end
 *    ringing, overshoot, $Z_0$ mismatch reflections, and propagation delay.
 *  - **Power nets (PI / PDN):** Power-rail voltage source through extracted trace
 *    `R_trace` + `L_trace` into decoupling capacitance + switched load current
 *    step, exposing DC IR drop and inductive rail droop.
 */

import {
  extractAdjacentTraceCoupling,
  extractBoardParasitics,
  isGroundNet,
  stripKiCadNetDecorators as stripNetDecorators,
  type BoardParasiticsReport,
  type NetParasiticSummary,
} from "../parasitics.js";
import type { KiCadBoard } from "../types.js";
import { parseEngineeringValue } from "./dae-lower.js";

export interface KiCadBoardSiPiOptions {
  /** Explicit list of net names to prioritize/select (case-insensitive match against extracted board nets). */
  targetNets?: string[] | undefined;
  /** Maximum number of signal nets to include in the SI simulation (default: 3). */
  maxSignalNets?: number | undefined;
  /** Maximum number of power rails to include in the PI simulation (default: 1). */
  maxPowerNets?: number | undefined;
  /** Number of cascaded RLGC π-sections per signal net (default: 3). */
  piSections?: number | undefined;
  /** Signal driver amplitude in Volts (default: 3.3). */
  driveVoltageV?: number | undefined;
  /** Signal driver output impedance in Ohms (default: 25). */
  sourceResistanceOhm?: number | undefined;
  /** Signal receiver load capacitance in Farads (default: 5e-12 = 5 pF). */
  loadCapacitanceF?: number | undefined;
  /** Signal receiver load resistance in Ohms (default: 1e6 = 1 MOhm). */
  loadResistanceOhm?: number | undefined;
  /** Power rail load step current in Amps (default: 0.5). */
  powerLoadCurrentA?: number | undefined;
  /** Decoupling capacitor ESR in Ohms (default: 0.02). */
  decapEsrOhm?: number | undefined;
  /** Decoupling capacitor ESL in Henries (default: 0.5e-9). */
  decapEslH?: number | undefined;
  /** Whether to emit a synthetic 50 Ohm reference trace when no non-ground nets exist (default: true). */
  allowSyntheticFallback?: boolean | undefined;
  /** Override stop time in seconds. */
  stopTime?: number | undefined;
  /** Override timestep in seconds. */
  tstep?: number | undefined;
  /** Whether to emit mutual-inductance (`K_xtalk_`) and inter-trace mutual-capacitance (`C_xtalk_`) crosstalk cards between adjacent signal nets. */
  includeCrosstalk?: boolean | undefined;
  /** Maximum edge-to-edge trace spacing in mm for crosstalk extraction (default: 2.0). */
  maxCrosstalkSpacingMm?: number | undefined;
}

export interface KiCadThermalIrOptions {
  /** Assumed DC load current per net in Amps (default: 0.5). */
  loadCurrentA?: number | undefined;
  /** Per-net DC current overrides keyed by net name in Amps. */
  netCurrentsA?: Record<string, number> | undefined;
  /** Fallback DC current for non-power, non-ground signal nets in Amps. */
  signalCurrentA?: number | undefined;
  /** Ambient PCB temperature in °C (default: 25). */
  ambientTempC?: number | undefined;
}

export interface KiCadNetThermalIrMetrics {
  irDropMv: number;
  powerMw: number;
  tempRiseC: number;
  maxCurrentA: number;
  normalizedHeat: number;
}

export interface KiCadBoardAcOptions {
  /** Explicit list of net names to prioritize/select (case-insensitive match). */
  targetNets?: string[] | undefined;
  /** Maximum number of signal nets to include (default: 3). */
  maxSignalNets?: number | undefined;
  /** Maximum number of power rails to include (default: 1). */
  maxPowerNets?: number | undefined;
  /** Number of cascaded RLGC π-sections per signal net (default: 3). */
  piSections?: number | undefined;
  /** Signal driver output impedance in Ohms (default: 25). */
  sourceResistanceOhm?: number | undefined;
  /** Signal receiver load capacitance in Farads (default: 5e-12 = 5 pF). */
  loadCapacitanceF?: number | undefined;
  /** Signal receiver load resistance in Ohms (default: 1e6 = 1 MOhm). */
  loadResistanceOhm?: number | undefined;
  /** Decoupling capacitor ESR in Ohms (default: 0.02). */
  decapEsrOhm?: number | undefined;
  /** Decoupling capacitor ESL in Henries (default: 0.5e-9). */
  decapEslH?: number | undefined;
  /** Sweep start frequency in Hz (default: 1e6 = 1 MHz). */
  startFreqHz?: number | undefined;
  /** Sweep stop frequency in Hz (default: 1e9 = 1 GHz). */
  stopFreqHz?: number | undefined;
  /** Number of logarithmically spaced frequency points (default: 80). */
  points?: number | undefined;
}

export interface KiCadBoardAcResult {
  frequenciesHz: number[];
  series: Record<string, number[]>;
  variableMetadata: Record<string, { unit?: string | undefined; description?: string | undefined }>;
  selectedNets: KiCadSimNetSummary[];
}

export interface KiCadSimNetSummary {
  net: string;
  sanitizedId: string;
  role: "signal" | "power";
  totalLengthMm: number;
  totalResistanceOhm: number;
  totalInductanceNH: number;
  totalCapacitancePF: number;
  nominalZ0Ohm: number;
  maxCurrentA: number;
  nearNode?: string | undefined;
  farNode?: string | undefined;
  railNode?: string | undefined;
}

export interface KiCadBoardSiPiResult {
  spiceNetlist: string;
  stopTime: number;
  tstep: number;
  selectedNets: KiCadSimNetSummary[];
  /** Clean probe node names (without `V(...)` wrapper) to highlight in the waveform plot. */
  probeNodes: string[];
  /** Clean branch names (without `I(...)` wrapper) to include. */
  probeBranches: string[];
  variableMetadata: Record<string, { unit?: string | undefined; description?: string | undefined }>;
  parasitics: BoardParasiticsReport;
}

function sanitizeSpiceIdent(raw: string): string {
  const cleaned = stripNetDecorators(raw)
    .replace(/[^A-Za-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "NET";
  return /^[0-9]/.test(cleaned) ? `N_${cleaned}` : cleaned;
}

function inferPowerRailVoltage(name: string): number | null {
  const upper = stripNetDecorators(name).toUpperCase();
  if (isGroundNet(upper)) return null;

  // Match explicit voltage patterns like +5V, 3V3, 3.3V, +12V, 1V8, 2V5, +9V_UNREG, 24V
  const vMatch = /(?:^|[^A-Z0-9])(\d+)V(\d+)(?:[^0-9]|$)/.exec(upper);
  if (vMatch) {
    const parsed = Number.parseFloat(`${vMatch[1]}.${vMatch[2]}`);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 60) return parsed;
  }
  const decMatch = /(?:^|[^A-Z0-9])(\d+(?:\.\d+)?)V(?:[^A-Z0-9]|$|_)/.exec(upper);
  if (decMatch) {
    const parsed = Number.parseFloat(decMatch[1]!);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 60) return parsed;
  }

  if (/\bVBUS\b/.test(upper)) {
    return 5.0;
  }
  if (/\b(VCC|VDD|VBAT|PWR|AVCC|DVCC|AVDD|DVDD|VREG|VIN)\b/.test(upper)) {
    return 3.3;
  }
  if (upper.startsWith("+") && upper.includes("V")) {
    return 5.0;
  }
  return null;
}

function signalPriorityScore(name: string, summary: NetParasiticSummary): number {
  const upper = stripNetDecorators(name).toUpperCase();
  let bonus = 0;
  if (/(CLK|CLOCK|PHI\d|PHI_|SCK|MCLK|XTAL|OSC)/.test(upper)) bonus += 1000;
  else if (/(TX|RX|SDA|SCL|MOSI|MISO|CAS|RAS|RST|RESET|IRQ|NMI)/.test(upper)) bonus += 400;
  else if (/^(A\d+|D\d+|DQ\d+)$/.test(upper)) bonus += 250;
  if (upper.startsWith("NET-(") || upper.startsWith("NET_(")) bonus -= 500;
  return bonus + summary.totalLengthMm;
}

function manhattanMstLengthMm(pts: readonly { x: number; y: number }[]): number {
  const n = pts.length;
  if (n < 2) return 0;
  const visited = new Uint8Array(n);
  const minDist = new Float64Array(n).fill(Infinity);
  minDist[0] = 0;
  let total = 0;
  for (let step = 0; step < n; step++) {
    let u = -1;
    let best = Infinity;
    for (let i = 0; i < n; i++) {
      if (!visited[i] && minDist[i]! < best) {
        best = minDist[i]!;
        u = i;
      }
    }
    if (u < 0) break;
    visited[u] = 1;
    total += best;
    const pu = pts[u]!;
    for (let v = 0; v < n; v++) {
      if (visited[v]) continue;
      const pv = pts[v]!;
      const d = Math.abs(pu.x - pv.x) + Math.abs(pu.y - pv.y);
      if (d < minDist[v]!) minDist[v] = d;
    }
  }
  return total;
}

/**
 * Estimates per-net parasitics from pad Manhattan MST spans if a board has footprints
 * and nets but no routed copper segments yet.
 */
function buildFallbackNetSummaries(board: KiCadBoard): Record<string, NetParasiticSummary> {
  const padCoordsByNet = new Map<string, Array<{ x: number; y: number }>>();
  for (const fp of board.footprints) {
    for (const pad of fp.pads) {
      const netName = pad.netName?.trim();
      if (!netName) continue;
      const [gx, gy] = pad.boardPos;
      let list = padCoordsByNet.get(netName);
      if (!list) {
        list = [];
        padCoordsByNet.set(netName, list);
      }
      list.push({ x: gx, y: gy });
    }
  }

  const out: Record<string, NetParasiticSummary> = {};
  for (const [net, pts] of padCoordsByNet) {
    if (pts.length < 2) continue;
    const totalLenMm = manhattanMstLengthMm(pts);
    const lenMm = Math.max(totalLenMm, 5);
    // Typical 0.25 mm FR4 microstrip (~75 Ohm, ~0.7 nH/mm, ~0.08 pF/mm, ~0.002 Ohm/mm)
    out[net] = {
      net,
      totalLengthMm: lenMm,
      totalResistanceOhm: lenMm * 0.002,
      totalInductanceNH: lenMm * 0.7,
      totalCapacitancePF: lenMm * 0.08,
      minImpedanceOhm: 75,
      maxImpedanceOhm: 75,
      minMaxCurrentA: 0.75,
      segmentCount: pts.length - 1,
    };
  }
  return out;
}

/**
 * Finds decoupling capacitance (in Farads) connected between a given power net
 * and any ground net by inspecting 2-pad capacitor footprints on the board.
 */
function findBoardDecouplingCapF(board: KiCadBoard, powerNet: string): number {
  let totalCapF = 0;
  for (const fp of board.footprints) {
    const ref = fp.refDes.toUpperCase();
    if (!/^C\d/.test(ref) || fp.pads.length !== 2) continue;
    const n1 = fp.pads[0]!.netName ?? "";
    const n2 = fp.pads[1]!.netName ?? "";
    const touchesPower = n1 === powerNet || n2 === powerNet;
    const touchesGround = (n1 !== powerNet && isGroundNet(n1)) || (n2 !== powerNet && isGroundNet(n2));
    if (!touchesPower || !touchesGround) continue;
    const parsed = parseEngineeringValue(fp.value);
    if (parsed !== null && parsed > 0 && parsed < 1) {
      totalCapF += parsed;
    }
  }
  return totalCapF;
}

function fmtEng(val: number): string {
  if (!Number.isFinite(val) || val === 0) return "0";
  return val.toExponential(4);
}

interface SignalCandidate {
  net: string;
  summary: NetParasiticSummary;
  score: number;
}

interface PowerCandidate {
  net: string;
  summary: NetParasiticSummary;
  voltage: number;
}

function extractEffectiveNetMap(board: KiCadBoard): {
  parasitics: BoardParasiticsReport;
  netMap: Record<string, NetParasiticSummary>;
} {
  const parasitics = extractBoardParasitics(board);
  let netMap = parasitics.nets;
  const hasRoutedNets = Object.keys(netMap).some((n) => n !== "__UNASSIGNED__" && !isGroundNet(n));
  if (!hasRoutedNets) {
    netMap = buildFallbackNetSummaries(board);
  }
  return { parasitics, netMap };
}

function createIdAllocator(): (net: string) => string {
  const usedIds = new Set<string>();
  return (net: string): string => {
    const base = sanitizeSpiceIdent(net);
    if (!usedIds.has(base)) {
      usedIds.add(base);
      return base;
    }
    let idx = 2;
    while (usedIds.has(`${base}_${idx}`)) idx++;
    const unique = `${base}_${idx}`;
    usedIds.add(unique);
    return unique;
  };
}

function selectBoardNetCandidates(
  board: KiCadBoard,
  options?: {
    targetNets?: string[] | undefined;
    maxSignalNets?: number | undefined;
    maxPowerNets?: number | undefined;
  },
): {
  parasitics: BoardParasiticsReport;
  signalCandidates: SignalCandidate[];
  powerCandidates: PowerCandidate[];
  chosenSignals: SignalCandidate[];
  chosenPowers: PowerCandidate[];
} {
  const { parasitics, netMap } = extractEffectiveNetMap(board);
  const maxSignalNets = options?.maxSignalNets ?? 3;
  const maxPowerNets = options?.maxPowerNets ?? 1;

  const signalCandidates: SignalCandidate[] = [];
  const powerCandidates: PowerCandidate[] = [];

  for (const [netName, summary] of Object.entries(netMap)) {
    if (netName === "__UNASSIGNED__" || !netName.trim()) continue;
    if (isGroundNet(netName)) continue;
    if (summary.totalLengthMm <= 0) continue;

    const railV = inferPowerRailVoltage(netName);
    if (railV !== null) {
      powerCandidates.push({ net: netName, summary, voltage: railV });
    } else {
      signalCandidates.push({
        net: netName,
        summary,
        score: signalPriorityScore(netName, summary),
      });
    }
  }

  signalCandidates.sort((a, b) => b.score - a.score);
  powerCandidates.sort((a, b) => b.summary.totalLengthMm - a.summary.totalLengthMm);

  const normalizedTargets = (options?.targetNets ?? []).map((n) => n.trim().toUpperCase()).filter((n) => n.length > 0);

  if (normalizedTargets.length > 0) {
    const targetRank = new Map<string, number>();
    const targetStrippedRank = new Map<string, number>();
    for (let i = 0; i < normalizedTargets.length; i++) {
      const t = normalizedTargets[i]!;
      if (!targetRank.has(t)) targetRank.set(t, i);
      const stripped = stripNetDecorators(t).toUpperCase();
      if (!targetStrippedRank.has(stripped)) targetStrippedRank.set(stripped, i);
    }

    const rankOf = (net: string): number | undefined => {
      const upper = net.toUpperCase();
      const exact = targetRank.get(upper);
      if (exact !== undefined) return exact;
      return targetStrippedRank.get(stripNetDecorators(upper).toUpperCase());
    };

    const matchedSignals = signalCandidates
      .filter((c) => rankOf(c.net) !== undefined)
      .sort((a, b) => (rankOf(a.net) ?? 0) - (rankOf(b.net) ?? 0));
    const matchedPowers = powerCandidates
      .filter((c) => rankOf(c.net) !== undefined)
      .sort((a, b) => (rankOf(a.net) ?? 0) - (rankOf(b.net) ?? 0));

    if (matchedSignals.length > 0 || matchedPowers.length > 0) {
      return {
        parasitics,
        signalCandidates,
        powerCandidates,
        chosenSignals: matchedSignals,
        chosenPowers: matchedPowers,
      };
    }
  }

  return {
    parasitics,
    signalCandidates,
    powerCandidates,
    chosenSignals: signalCandidates.slice(0, maxSignalNets),
    chosenPowers: powerCandidates.slice(0, maxPowerNets),
  };
}

/**
 * Lists all non-ground simulatable nets on a board sorted by priority
 * (signal nets by clock/bus score + length, power nets by length), falling
 * back to pad Manhattan spans if the board has no routed segments.
 */
export function listKiCadSimulatableNets(board: KiCadBoard): KiCadSimNetSummary[] {
  const { signalCandidates, powerCandidates } = selectBoardNetCandidates(board);
  const allocId = createIdAllocator();
  const out: KiCadSimNetSummary[] = [];

  for (const item of signalCandidates) {
    const id = allocId(item.net);
    const sum = item.summary;
    out.push({
      net: item.net,
      sanitizedId: id,
      role: "signal",
      totalLengthMm: sum.totalLengthMm,
      totalResistanceOhm: sum.totalResistanceOhm,
      totalInductanceNH: sum.totalInductanceNH,
      totalCapacitancePF: sum.totalCapacitancePF,
      nominalZ0Ohm: (sum.minImpedanceOhm + sum.maxImpedanceOhm) * 0.5,
      maxCurrentA: sum.minMaxCurrentA,
      nearNode: `${id}_near`,
      farNode: `${id}_far`,
    });
  }

  for (const item of powerCandidates) {
    const id = allocId(item.net);
    const sum = item.summary;
    out.push({
      net: item.net,
      sanitizedId: id,
      role: "power",
      totalLengthMm: sum.totalLengthMm,
      totalResistanceOhm: sum.totalResistanceOhm,
      totalInductanceNH: sum.totalInductanceNH,
      totalCapacitancePF: sum.totalCapacitancePF,
      nominalZ0Ohm: (sum.minImpedanceOhm + sum.maxImpedanceOhm) * 0.5,
      maxCurrentA: sum.minMaxCurrentA,
      railNode: `${id}_rail`,
    });
  }

  return out;
}

/**
 * Computes per-net DC IR drop, Joule heating power, IPC-2221 estimated
 * temperature rise, and a normalized `[0..1]` heat score across all routed nets
 * for 3D PCB thermal/IR heatmap overlays.
 */
export function computeKiCadThermalIrOverlay(
  board: KiCadBoard,
  options?: KiCadThermalIrOptions,
): Record<string, KiCadNetThermalIrMetrics> {
  const parasitics = extractBoardParasitics(board);
  const loadCurrentA = Math.max(0, options?.loadCurrentA ?? 0.5);
  const ambientTempC = options?.ambientTempC ?? 25;
  const maxAllowedRiseC = Math.max(10, 200 - ambientTempC);

  const raw: Record<string, KiCadNetThermalIrMetrics> = {};
  let maxTempRise = 0;

  for (const [netName, summary] of Object.entries(parasitics.nets)) {
    if (netName === "__UNASSIGNED__" || !netName.trim()) continue;
    if (summary.totalLengthMm <= 0) continue;

    const rOhm = Math.max(0, summary.totalResistanceOhm);
    const maxCurrentA = Math.max(summary.minMaxCurrentA, 1e-3);
    const explicitCurrent = options?.netCurrentsA?.[netName];
    const isSignal = inferPowerRailVoltage(netName) === null && !isGroundNet(netName);
    const effectiveCurrentA = Math.max(
      0,
      explicitCurrent !== undefined
        ? explicitCurrent
        : options?.signalCurrentA !== undefined && isSignal
          ? options.signalCurrentA
          : loadCurrentA,
    );
    const irDropMv = effectiveCurrentA * rOhm * 1000;
    const powerMw = effectiveCurrentA * effectiveCurrentA * rOhm * 1000;
    const rawTempRiseC = 10 * Math.pow(effectiveCurrentA / maxCurrentA, 1 / 0.44);
    const tempRiseC = Math.min(maxAllowedRiseC, Math.max(0, rawTempRiseC));

    if (tempRiseC > maxTempRise) {
      maxTempRise = tempRiseC;
    }

    raw[netName] = {
      irDropMv,
      powerMw,
      tempRiseC,
      maxCurrentA,
      normalizedHeat: 0,
    };
  }

  if (maxTempRise > 0) {
    for (const metrics of Object.values(raw)) {
      metrics.normalizedHeat = Math.min(1, Math.max(0, metrics.tempRiseC / maxTempRise));
    }
  }

  return raw;
}

type Complex = [re: number, im: number];

function cAdd(a: Complex, b: Complex): Complex {
  return [a[0] + b[0], a[1] + b[1]];
}

function cMul(a: Complex, b: Complex): Complex {
  return [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
}

function cDiv(a: Complex, b: Complex): Complex {
  const denom = b[0] * b[0] + b[1] * b[1];
  if (denom === 0) return [0, 0];
  return [(a[0] * b[0] + a[1] * b[1]) / denom, (a[1] * b[0] - a[0] * b[1]) / denom];
}

function cAbs(a: Complex): number {
  return Math.hypot(a[0], a[1]);
}

interface AbcdMatrix {
  a: Complex;
  b: Complex;
  c: Complex;
  d: Complex;
}

function abcdMul(m1: AbcdMatrix, m2: AbcdMatrix): AbcdMatrix {
  return {
    a: cAdd(cMul(m1.a, m2.a), cMul(m1.b, m2.c)),
    b: cAdd(cMul(m1.a, m2.b), cMul(m1.b, m2.d)),
    c: cAdd(cMul(m1.c, m2.a), cMul(m1.d, m2.c)),
    d: cAdd(cMul(m1.c, m2.b), cMul(m1.d, m2.d)),
  };
}

/**
 * Computes a logarithmic AC frequency sweep (default 1 MHz – 1 GHz, 80 points)
 * using exact complex ABCD transfer-function evaluation of each selected signal
 * net's cascaded RLGC π-ladder (`|H(f)|` in dB / insertion loss S21) and each
 * selected power rail's PDN impedance (`|Z_PDN(f)|` in Ohms).
 */
export function buildKiCadBoardAcSweep(board: KiCadBoard, options?: KiCadBoardAcOptions): KiCadBoardAcResult {
  const { chosenSignals, chosenPowers } = selectBoardNetCandidates(board, options);
  const piSections = Math.max(1, Math.min(8, options?.piSections ?? 3));
  const sourceResistanceOhm = options?.sourceResistanceOhm ?? 25;
  const loadCapacitanceF = options?.loadCapacitanceF ?? 5e-12;
  const loadResistanceOhm = options?.loadResistanceOhm ?? 1e6;
  const decapEsrOhm = Math.max(0, options?.decapEsrOhm ?? 0.02);
  const decapEslH = Math.max(0, options?.decapEslH ?? 0.5e-9);

  const startFreqHz = Math.max(1, options?.startFreqHz ?? 1e6);
  const stopFreqHz = Math.max(startFreqHz * 1.01, options?.stopFreqHz ?? 1e9);
  const points = Math.max(2, Math.min(2000, Math.floor(options?.points ?? 80)));

  const logStart = Math.log10(startFreqHz);
  const logStop = Math.log10(stopFreqHz);
  const frequenciesHz: number[] = new Array<number>(points);
  for (let i = 0; i < points; i++) {
    const frac = i / (points - 1);
    frequenciesHz[i] = 10 ** (logStart + (logStop - logStart) * frac);
  }

  const allocId = createIdAllocator();
  const selectedNets: KiCadSimNetSummary[] = [];
  const series: Record<string, number[]> = {};
  const variableMetadata: Record<string, { unit?: string | undefined; description?: string | undefined }> = {};

  for (const item of chosenSignals) {
    const id = allocId(item.net);
    const sum = item.summary;
    const z0 = (sum.minImpedanceOhm + sum.maxImpedanceOhm) * 0.5;
    const rTotal = Math.max(sum.totalResistanceOhm, 1e-3);
    const lTotal = Math.max(sum.totalInductanceNH * 1e-9, 1e-11);
    const cTotal = Math.max(sum.totalCapacitancePF * 1e-12, 1e-13);

    const rSec = rTotal / piSections;
    const lSec = lTotal / piSections;
    const cHalfSec = cTotal / (2 * piSections);
    const gLoad = loadResistanceOhm > 0 ? 1 / loadResistanceOhm : 0;

    const s21Db: number[] = new Array<number>(points);
    for (let i = 0; i < points; i++) {
      const omega = 2 * Math.PI * frequenciesHz[i]!;
      const zSec: Complex = [rSec, omega * lSec];
      const yHalf: Complex = [0, omega * cHalfSec];
      const yz = cMul(yHalf, zSec);
      const aSec: Complex = [1 + yz[0], yz[1]];
      const cSec = cMul(yHalf, [2 + yz[0], yz[1]]);
      const piMat: AbcdMatrix = { a: aSec, b: zSec, c: cSec, d: aSec };

      let total: AbcdMatrix = piMat;
      for (let k = 1; k < piSections; k++) {
        total = abcdMul(total, piMat);
      }

      const yLoad: Complex = [gLoad, omega * loadCapacitanceF];
      // V_in / V_out = A + B * Y_L, I_in / V_out = C + D * Y_L
      const vRatio = cAdd(total.a, cMul(total.b, yLoad));
      const iRatio = cAdd(total.c, cMul(total.d, yLoad));
      // V_src / V_out = V_in / V_out + R_src * (I_in / V_out)
      const denom: Complex = [vRatio[0] + sourceResistanceOhm * iRatio[0], vRatio[1] + sourceResistanceOhm * iRatio[1]];
      const hMag = 1 / Math.max(cAbs(denom), 1e-18);
      s21Db[i] = 20 * Math.log10(Math.max(hMag, 1e-12));
    }

    const key = `S21(${id})`;
    series[key] = s21Db;
    variableMetadata[key] = {
      unit: "dB",
      description: `Insertion loss / transfer magnitude |H(f)| for signal net '${item.net}' (${sum.totalLengthMm.toFixed(1)} mm, Z0≈${z0.toFixed(0)} Ω)`,
    };
    selectedNets.push({
      net: item.net,
      sanitizedId: id,
      role: "signal",
      totalLengthMm: sum.totalLengthMm,
      totalResistanceOhm: sum.totalResistanceOhm,
      totalInductanceNH: sum.totalInductanceNH,
      totalCapacitancePF: sum.totalCapacitancePF,
      nominalZ0Ohm: z0,
      maxCurrentA: sum.minMaxCurrentA,
      nearNode: `${id}_near`,
      farNode: `${id}_far`,
    });
  }

  for (const item of chosenPowers) {
    const id = allocId(item.net);
    const sum = item.summary;
    const z0 = (sum.minImpedanceOhm + sum.maxImpedanceOhm) * 0.5;
    const rTotal = Math.max(sum.totalResistanceOhm, 5e-3);
    const lTotal = Math.max(sum.totalInductanceNH * 1e-9, 1e-10);
    const boardDecapF = findBoardDecouplingCapF(board, item.net);
    const cDecap = boardDecapF > 0 ? boardDecapF : Math.max(sum.totalCapacitancePF * 1e-12, 10e-9);

    const zPdnOhm: number[] = new Array<number>(points);
    for (let i = 0; i < points; i++) {
      const omega = 2 * Math.PI * frequenciesHz[i]!;
      const zSeries: Complex = [rTotal, omega * lTotal];
      const zCap: Complex = [decapEsrOhm, omega * decapEslH - 1 / Math.max(omega * cDecap, 1e-18)];
      const yCap = cDiv([1, 0], zCap);
      const prod = cMul(zSeries, yCap);
      const denom: Complex = [1 + prod[0], prod[1]];
      const zPdn = cDiv(zSeries, denom);
      zPdnOhm[i] = cAbs(zPdn);
    }

    const key = `Z_PDN(${id})`;
    series[key] = zPdnOhm;
    variableMetadata[key] = {
      unit: "Ohm",
      description: `PDN impedance |Z_PDN(f)| for power rail '${item.net}' (R=${rTotal.toFixed(3)} Ω, L=${sum.totalInductanceNH.toFixed(1)} nH, C_decap=${(cDecap * 1e9).toFixed(1)} nF, ESR=${decapEsrOhm.toFixed(3)} Ω, ESL=${(decapEslH * 1e9).toFixed(2)} nH)`,
    };
    selectedNets.push({
      net: item.net,
      sanitizedId: id,
      role: "power",
      totalLengthMm: sum.totalLengthMm,
      totalResistanceOhm: sum.totalResistanceOhm,
      totalInductanceNH: sum.totalInductanceNH,
      totalCapacitancePF: sum.totalCapacitancePF,
      nominalZ0Ohm: z0,
      maxCurrentA: sum.minMaxCurrentA,
      railNode: `${id}_rail`,
    });
  }

  return {
    frequenciesHz,
    series,
    variableMetadata,
    selectedNets,
  };
}

/**
 * Synthesizes a SPICE transient SI/PI netlist from a parsed KiCad `.kicad_pcb` board.
 */
export function buildKiCadBoardSiPiSpice(board: KiCadBoard, options?: KiCadBoardSiPiOptions): KiCadBoardSiPiResult {
  const { parasitics, chosenSignals, chosenPowers } = selectBoardNetCandidates(board, options);

  const piSections = Math.max(1, Math.min(8, options?.piSections ?? 3));
  const driveVoltageV = options?.driveVoltageV ?? 3.3;
  const sourceResistanceOhm = options?.sourceResistanceOhm ?? 25;
  const loadCapacitanceF = options?.loadCapacitanceF ?? 5e-12;
  const loadResistanceOhm = options?.loadResistanceOhm ?? 1e6;
  const decapEsrOhm = Math.max(0, options?.decapEsrOhm ?? 0.02);
  const decapEslH = Math.max(0, options?.decapEslH ?? 0.5e-9);
  const powerLoadCurrentA = options?.powerLoadCurrentA ?? 0.5;

  // If a tiny board only has a power net (e.g. VCC + GND), still simulate it cleanly.
  const allocId = createIdAllocator();

  // Compute characteristic propagation delay across selected nets for adaptive simulation window
  let maxDelaySec = 0.5e-9;
  for (const s of chosenSignals) {
    const lH = Math.max(s.summary.totalInductanceNH * 1e-9, 1e-11);
    const cF = Math.max(s.summary.totalCapacitancePF * 1e-12, 1e-13);
    const lcDelay = Math.sqrt(lH * (cF + loadCapacitanceF));
    maxDelaySec = Math.max(maxDelaySec, lcDelay);
  }
  if (chosenSignals.length === 0 && chosenPowers.length > 0) {
    maxDelaySec = 2e-9;
  }

  const tRise = Math.max(0.5e-9, Math.min(2e-9, maxDelaySec * 0.4));
  const tDelay = Math.max(1e-9, tRise * 2);
  const defaultStopTime = Math.max(25e-9, Math.min(200e-9, maxDelaySec * 25));
  const stopTime = options?.stopTime ?? defaultStopTime;
  const tstep = options?.tstep ?? Math.max(stopTime / 200, 1e-11);
  const tPulse = stopTime * 0.45;
  const tPeriod = stopTime * 2;

  const lines: string[] = [
    `* KiCad PCB SI/PI Transient Simulation (generated by @modelscript/kicad)`,
    `* Stackup: ${board.stackup.length > 0 ? `${board.stackup.length} layers` : "default FR4 2-layer"}`,
  ];

  const selectedNets: KiCadSimNetSummary[] = [];
  const probeNodes: string[] = [];
  const probeBranches: string[] = [];
  const variableMetadata: Record<string, { unit?: string | undefined; description?: string | undefined }> = {};

  // 1. Signal Integrity (SI) — Cascaded RLGC π-ladder per selected signal net
  for (const item of chosenSignals) {
    const id = allocId(item.net);
    const sum = item.summary;
    const z0 = (sum.minImpedanceOhm + sum.maxImpedanceOhm) * 0.5;
    const rTotal = Math.max(sum.totalResistanceOhm, 1e-3);
    const lTotal = Math.max(sum.totalInductanceNH * 1e-9, 1e-11);
    const cTotal = Math.max(sum.totalCapacitancePF * 1e-12, 1e-13);

    const rSec = rTotal / piSections;
    const lSec = lTotal / piSections;
    const cHalfSec = cTotal / (2 * piSections);

    const srcNode = `${id}_src`;
    const nearNode = `${id}_near`;
    const farNode = `${id}_far`;

    lines.push(
      `* Signal Net "${item.net}" (${sum.totalLengthMm.toFixed(1)} mm, Z0≈${z0.toFixed(1)} Ω, R=${rTotal.toFixed(3)} Ω, L=${sum.totalInductanceNH.toFixed(1)} nH, C=${sum.totalCapacitancePF.toFixed(2)} pF)`,
    );
    lines.push(
      `V_drv_${id} ${srcNode} 0 PULSE(0 ${fmtEng(driveVoltageV)} ${fmtEng(tDelay)} ${fmtEng(tRise)} ${fmtEng(tRise)} ${fmtEng(tPulse)} ${fmtEng(tPeriod)})`,
    );
    lines.push(`R_src_${id} ${srcNode} ${nearNode} ${fmtEng(sourceResistanceOhm)}`);

    // Cascaded π-sections: nearNode -> internal nodes -> farNode
    for (let k = 0; k < piSections; k++) {
      const nA = k === 0 ? nearNode : `${id}_p${k}`;
      const nMid = `${id}_r${k + 1}`;
      const nB = k === piSections - 1 ? farNode : `${id}_p${k + 1}`;
      lines.push(`C_piA_${id}_${k + 1} ${nA} 0 ${fmtEng(cHalfSec)}`);
      lines.push(`R_tr_${id}_${k + 1} ${nA} ${nMid} ${fmtEng(rSec)}`);
      lines.push(`L_tr_${id}_${k + 1} ${nMid} ${nB} ${fmtEng(lSec)}`);
      lines.push(`C_piB_${id}_${k + 1} ${nB} 0 ${fmtEng(cHalfSec)}`);
    }

    lines.push(`C_load_${id} ${farNode} 0 ${fmtEng(loadCapacitanceF)}`);
    lines.push(`R_load_${id} ${farNode} 0 ${fmtEng(loadResistanceOhm)}`);

    selectedNets.push({
      net: item.net,
      sanitizedId: id,
      role: "signal",
      totalLengthMm: sum.totalLengthMm,
      totalResistanceOhm: sum.totalResistanceOhm,
      totalInductanceNH: sum.totalInductanceNH,
      totalCapacitancePF: sum.totalCapacitancePF,
      nominalZ0Ohm: z0,
      maxCurrentA: sum.minMaxCurrentA,
      nearNode,
      farNode,
    });

    probeNodes.push(nearNode, farNode);
    variableMetadata[`V(${nearNode})`] = {
      unit: "V",
      description: `Near-end (driver) voltage on net '${item.net}' (${sum.totalLengthMm.toFixed(1)} mm, Z0≈${z0.toFixed(0)} Ω)`,
    };
    variableMetadata[`V(${farNode})`] = {
      unit: "V",
      description: `Far-end (receiver) voltage on net '${item.net}' (L=${sum.totalInductanceNH.toFixed(1)} nH, C=${sum.totalCapacitancePF.toFixed(1)} pF)`,
    };
  }

  // 1b. Optional Adjacent-Trace Crosstalk Coupling (Mutual Inductance K + Mutual Capacitance C)
  if (options?.includeCrosstalk) {
    const signalSummaries = selectedNets.filter((n) => n.role === "signal");
    if (signalSummaries.length >= 2) {
      const sigByNet = new Map<string, KiCadSimNetSummary>();
      for (const s of signalSummaries) sigByNet.set(s.net, s);

      const couplings = extractAdjacentTraceCoupling(board, {
        ...(options.maxCrosstalkSpacingMm !== undefined ? { maxSpacingMm: options.maxCrosstalkSpacingMm } : {}),
      });

      interface PairCouplingAgg {
        sigA: KiCadSimNetSummary;
        sigB: KiCadSimNetSummary;
        mutualInductanceNH: number;
        mutualCapacitancePF: number;
      }
      const pairAgg = new Map<string, PairCouplingAgg>();
      for (const c of couplings) {
        const sA = sigByNet.get(c.netA);
        const sB = sigByNet.get(c.netB);
        if (!sA || !sB || sA.sanitizedId === sB.sanitizedId) continue;
        const [sigA, sigB] = sA.sanitizedId <= sB.sanitizedId ? [sA, sB] : [sB, sA];
        const key = `${sigA.sanitizedId}\0${sigB.sanitizedId}`;
        let agg = pairAgg.get(key);
        if (!agg) {
          agg = { sigA, sigB, mutualInductanceNH: 0, mutualCapacitancePF: 0 };
          pairAgg.set(key, agg);
        }
        agg.mutualInductanceNH += c.mutualInductanceNH;
        agg.mutualCapacitancePF += c.mutualCapacitancePF;
      }

      for (const { sigA, sigB, mutualInductanceNH, mutualCapacitancePF } of pairAgg.values()) {
        const idA = sigA.sanitizedId;
        const idB = sigB.sanitizedId;
        const lTotalA = Math.max(sigA.totalInductanceNH * 1e-9, 1e-11);
        const lTotalB = Math.max(sigB.totalInductanceNH * 1e-9, 1e-11);
        const mTotalH = mutualInductanceNH * 1e-9;
        const kRaw = mTotalH / Math.sqrt(lTotalA * lTotalB);
        const kClamped = Math.min(0.95, kRaw);
        const cmSec = (mutualCapacitancePF * 1e-12) / piSections;

        if (kClamped > 0 || cmSec > 0) {
          lines.push(
            `* Crosstalk Coupling "${sigA.net}" <-> "${sigB.net}" (M=${mutualInductanceNH.toFixed(3)} nH, Cm=${mutualCapacitancePF.toFixed(3)} pF, k=${kClamped.toFixed(4)})`,
          );
        }
        for (let k = 1; k <= piSections; k++) {
          if (kClamped > 0) {
            lines.push(`K_xtalk_${idA}_${idB}_${k} L_tr_${idA}_${k} L_tr_${idB}_${k} ${fmtEng(kClamped)}`);
          }
          if (cmSec > 0) {
            const nodeA = k === piSections ? `${idA}_far` : `${idA}_p${k}`;
            const nodeB = k === piSections ? `${idB}_far` : `${idB}_p${k}`;
            lines.push(`C_xtalk_${idA}_${idB}_${k} ${nodeA} ${nodeB} ${fmtEng(cmSec)}`);
          }
        }
      }
    }
  }

  // 2. Power Integrity (PI / PDN) — Trace R/L + decoupling cap + transient load step
  for (const item of chosenPowers) {
    const id = allocId(item.net);
    const sum = item.summary;
    const z0 = (sum.minImpedanceOhm + sum.maxImpedanceOhm) * 0.5;
    const rTotal = Math.max(sum.totalResistanceOhm, 5e-3);
    const lTotal = Math.max(sum.totalInductanceNH * 1e-9, 1e-10);
    const boardDecapF = findBoardDecouplingCapF(board, item.net);
    // Keep effective decap in a range where fast PDN droop is observable within the SI/PI window
    const cDecap = boardDecapF > 0 ? boardDecapF : Math.max(sum.totalCapacitancePF * 1e-12, 10e-9);
    const iStep = Math.min(powerLoadCurrentA, Math.max(0.1, sum.minMaxCurrentA * 0.8));

    const vrmNode = `${id}_vrm`;
    const midNode = `${id}_mid`;
    const railNode = `${id}_rail`;
    const esrNode = `${id}_esr`;
    const eslNode = `${id}_esl`;

    lines.push(
      `* Power Rail "${item.net}" (${item.voltage}V, ${sum.totalLengthMm.toFixed(1)} mm, R=${rTotal.toFixed(3)} Ω, L=${sum.totalInductanceNH.toFixed(1)} nH, I_max=${sum.minMaxCurrentA.toFixed(2)} A)`,
    );
    lines.push(`V_pwr_${id} ${vrmNode} 0 DC ${fmtEng(item.voltage)}`);
    lines.push(`R_pwr_${id} ${vrmNode} ${midNode} ${fmtEng(rTotal)}`);
    lines.push(`L_pwr_${id} ${midNode} ${railNode} ${fmtEng(lTotal)}`);
    lines.push(`R_esr_${id} ${railNode} ${esrNode} ${fmtEng(decapEsrOhm)}`);
    lines.push(`L_esl_${id} ${esrNode} ${eslNode} ${fmtEng(decapEslH)}`);
    lines.push(`C_decap_${id} ${eslNode} 0 ${fmtEng(cDecap)}`);
    lines.push(
      `I_load_${id} ${railNode} 0 PULSE(${fmtEng(iStep * 0.1)} ${fmtEng(iStep)} ${fmtEng(tDelay)} ${fmtEng(tRise * 2)} ${fmtEng(tRise * 2)} ${fmtEng(tPulse)} ${fmtEng(tPeriod)})`,
    );

    selectedNets.push({
      net: item.net,
      sanitizedId: id,
      role: "power",
      totalLengthMm: sum.totalLengthMm,
      totalResistanceOhm: sum.totalResistanceOhm,
      totalInductanceNH: sum.totalInductanceNH,
      totalCapacitancePF: sum.totalCapacitancePF,
      nominalZ0Ohm: z0,
      maxCurrentA: sum.minMaxCurrentA,
      railNode,
    });

    probeNodes.push(railNode);
    probeBranches.push(`V_pwr_${id}`);
    variableMetadata[`V(${railNode})`] = {
      unit: "V",
      description: `Power rail '${item.net}' load voltage (${item.voltage}V nom, R=${rTotal.toFixed(3)} Ω, L=${sum.totalInductanceNH.toFixed(1)} nH, I_max=${sum.minMaxCurrentA.toFixed(2)} A)`,
    };
    variableMetadata[`I(V_pwr_${id})`] = {
      unit: "A",
      description: `Supply current drawn on power rail '${item.net}'`,
    };
  }

  // Fallback if board had zero non-ground nets at all
  if (selectedNets.length === 0 && options?.allowSyntheticFallback !== false) {
    lines.push(`* Fallback reference 50 Ohm microstrip trace (no non-ground nets found)`);
    lines.push(`V_drv_REF ref_src 0 PULSE(0 3.3 1e-9 1e-9 1e-9 12e-9 50e-9)`);
    lines.push(`R_src_REF ref_src ref_near 25`);
    lines.push(`R_tr_REF ref_near ref_mid 0.1`);
    lines.push(`L_tr_REF ref_mid ref_far 20e-9`);
    lines.push(`C_load_REF ref_far 0 5e-12`);
    probeNodes.push("ref_near", "ref_far");
    variableMetadata["V(ref_near)"] = { unit: "V", description: "Reference trace near-end voltage" };
    variableMetadata["V(ref_far)"] = { unit: "V", description: "Reference trace far-end voltage" };
  }

  lines.push(`.TRAN ${fmtEng(tstep)} ${fmtEng(stopTime)}`);
  lines.push(`.END`);

  return {
    spiceNetlist: lines.join("\n"),
    stopTime,
    tstep,
    selectedNets,
    probeNodes,
    probeBranches,
    variableMetadata,
    parasitics,
  };
}
