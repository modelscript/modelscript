// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pscad — EMT Time-Step Soundness (`M6097`) & Unified CSMF + UDM `ReducedProductDomain` Pass.
 *
 * Implements:
 * 1. `M6097` (`verifyTimestepAndChatterSoundness`):
 *    - Formal `Δt` vs Bergeron / FDPM / ULM wave travel-time causality invariant (`τ_line >= Δt`).
 *    - Trapezoidal-rule numerical chatter check (`H_trap(λ Δt) = (1 + λΔt/2)/(1 - λΔt/2)` and
 *      un-snubbered inductive switching chatter when Critical Damping Adjustment is disabled).
 * 2. `propagateUnifiedControlAndUdm`:
 *    - Unifies CSMF control blocks (`control-intervals.ts`, `control-octagon.ts`) and Fortran/C UDM
 *      intervals (`udm-cfg-analyzer.ts` + `@modelscript/runtime`'s `ExternalRoutineContract`) over a
 *      single `@modelscript/runtime` `ReducedProductDomain` (`IntervalEnvironment ⊗ Float64OctagonDBM ⊗ TvpiState`)
 *      propagation pass.
 */

import {
  ReducedProductDomain,
  ReducedProductState,
  type ExternalRoutineContract,
  type ExternalRoutineInputBound,
  type ExternalRoutineOutputBound,
  type ExternalRoutineRelationalBound,
} from "@modelscript/formal";
import { NumericalInterval, ProofManifestGenerator } from "@modelscript/runtime";
import type { EmtControlBlock, EmtCustomFortranBlock, EmtNetlist, PscadDiagnostic } from "../types.js";
import { analyzeControlZonotopes, outputLimits } from "./control-intervals.js";
import { analyzeUdmNumericalSafety } from "./udm-cfg-analyzer.js";

export interface TimestepSoundnessOptions {
  /** EMT integration step size in seconds (default `50e-6`). */
  dtSec?: number | undefined;
  /** Whether Critical Damping Adjustment (CDA) is enabled in the solver (default `false`). */
  enableCda?: boolean | undefined;
  /** Relative uncertainty fraction on distributed line length/parameters (default `0`). */
  lengthUncertaintyFrac?: number | undefined;
  /** Minimum allowable trapezoidal amplification factor before chatter warning (default `-0.33`). */
  chatterGainThreshold?: number | undefined;
}

export interface TimestepSoundnessResult {
  isSound: boolean;
  dtSec: number;
  cdaEnabled: boolean;
  minTravelTimeSec: number | null;
  maxSafeDtSec: number;
  worstTrapezoidalGain: number;
  diagnostics: PscadDiagnostic[];
}

/**
 * `M6097`: Verifies formal EMT integration time-step soundness:
 * 1. Distributed Bergeron / FDPM / ULM transmission line travel time `τ_line >= Δt`.
 * 2. Trapezoidal-rule numerical chatter from stiff time constants (`τ < Δt / 4`) or
 *    un-snubbered inductive switching when Critical Damping Adjustment (CDA) is off.
 */
export function verifyTimestepAndChatterSoundness(
  netlist: EmtNetlist,
  options: TimestepSoundnessOptions = {},
): TimestepSoundnessResult {
  const dtSec = options.dtSec && options.dtSec > 0 ? options.dtSec : 50e-6;
  const enableCda = options.enableCda ?? false;
  const unc = Math.max(0, Math.min(0.5, options.lengthUncertaintyFrac ?? 0));
  const chatterThreshold = options.chatterGainThreshold ?? -0.33;

  const diagnostics: PscadDiagnostic[] = [];
  let minTravelTimeSec: number | null = null;
  let maxSafeDtSec = Infinity;
  let worstTrapezoidalGain = 1.0;

  // 1. Formal Bergeron / FDPM / ULM travel-time causality check (tau_line >= dt)
  for (const line of netlist.transmissionLines ?? []) {
    if (line.modelType === "pi") continue;
    const candidates: number[] = [];
    if (line.lengthKm > 0 && line.lPerKm > 0 && line.cPerKm > 0) {
      candidates.push(line.lengthKm * (1 - unc) * Math.sqrt(line.lPerKm * line.cPerKm));
    }
    if (
      line.lengthKm > 0 &&
      line.l0PerKm !== undefined &&
      line.l0PerKm > 0 &&
      line.c0PerKm !== undefined &&
      line.c0PerKm > 0
    ) {
      candidates.push(line.lengthKm * (1 - unc) * Math.sqrt(line.l0PerKm * line.c0PerKm));
    }
    if (line.ulmData?.delayGroups) {
      for (const dg of line.ulmData.delayGroups) {
        if (dg.delaySec > 0) candidates.push(dg.delaySec * (1 - unc));
      }
    }
    if (candidates.length === 0) continue;

    const lineTauMin = Math.min(...candidates);
    minTravelTimeSec = minTravelTimeSec === null ? lineTauMin : Math.min(minTravelTimeSec, lineTauMin);
    maxSafeDtSec = Math.min(maxSafeDtSec, lineTauMin);

    if (lineTauMin < dtSec) {
      diagnostics.push({
        code: "M6097",
        rule: "emt-timestep-ulm-chatter-soundness",
        severity: "error",
        componentId: line.id,
        message: `Distributed ${line.modelType.toUpperCase()} line '${line.id}' minimum modal travel time τ=${(lineTauMin * 1e6).toFixed(2)} µs is shorter than EMT step Δt=${(dtSec * 1e6).toFixed(2)} µs (violates τ_line >= Δt causality).`,
        rigor: "rigorous",
      });
    }
  }

  // 2. Trapezoidal-rule numerical chatter check on stiff RLC poles & inductive switches
  const checkStiffPole = (id: string, tauSec: number, kindLabel: string) => {
    if (!(tauSec > 0) || !Number.isFinite(tauSec)) return;
    const ratio = dtSec / (2 * tauSec);
    const hTrap = (1 - ratio) / (1 + ratio);
    if (hTrap < worstTrapezoidalGain) worstTrapezoidalGain = hTrap;
    // Maximum step keeping H_trap >= chatterThreshold
    const maxRatio = (1 - chatterThreshold) / Math.max(1e-6, 1 + chatterThreshold);
    const maxDtForPole = 2 * tauSec * maxRatio;
    if (!enableCda) {
      maxSafeDtSec = Math.min(maxSafeDtSec, maxDtForPole);
    }

    if (!enableCda && hTrap < chatterThreshold) {
      diagnostics.push({
        code: "M6097",
        rule: "emt-timestep-ulm-chatter-soundness",
        severity: "warning",
        componentId: id,
        message: `Trapezoidal numerical chatter risk on ${kindLabel} '${id}': time constant τ=${(tauSec * 1e6).toFixed(2)} µs gives H_trap=${hTrap.toFixed(3)} (< ${chatterThreshold}) at Δt=${(dtSec * 1e6).toFixed(2)} µs without Critical Damping Adjustment (CDA).`,
        rigor: "rigorous",
      });
    }
  };

  // Track which buses have an explicit shunt RC/R damping branch (snubber)
  const dampedBuses = new Set<string>();
  for (const br of netlist.branches ?? []) {
    if (br.kind === "switch") continue;
    if (
      br.resistanceOhm > 0 &&
      (br.toBus === "0" || br.toBus === "GND" || br.fromBus === "0" || br.fromBus === "GND")
    ) {
      dampedBuses.add(br.fromBus);
      dampedBuses.add(br.toBus);
    }
    if (br.resistanceOhm > 0 && br.inductanceH > 0) {
      checkStiffPole(br.id, br.inductanceH / br.resistanceOhm, "RL branch");
    }
    if (br.resistanceOhm > 0 && br.capacitanceF > 0) {
      checkStiffPole(br.id, br.resistanceOhm * br.capacitanceF, "RC branch");
    }
  }

  for (const src of netlist.sources ?? []) {
    if ((src.rSourceOhm ?? 0) > 0 && (src.lSourceH ?? 0) > 0) {
      checkStiffPole(src.id, src.lSourceH! / src.rSourceOhm!, "source impedance");
    }
  }

  // Inductive switches without CDA or shunt snubber produce (-1)^k Dommel trapezoidal chatter
  for (const br of netlist.branches ?? []) {
    if (br.kind !== "switch") continue;
    const hasInductivePath =
      br.inductanceH > 0 ||
      (netlist.branches ?? []).some(
        (other) =>
          other.id !== br.id &&
          other.inductanceH > 0 &&
          (other.fromBus === br.fromBus ||
            other.toBus === br.fromBus ||
            other.fromBus === br.toBus ||
            other.toBus === br.toBus),
      );
    const hasSnubber = dampedBuses.has(br.fromBus) && dampedBuses.has(br.toBus);
    if (!enableCda && hasInductivePath && !hasSnubber && (br.rOpenOhm ?? 1e9) >= 1e6) {
      if (worstTrapezoidalGain > -0.95) worstTrapezoidalGain = -0.95;
      diagnostics.push({
        code: "M6097",
        rule: "emt-timestep-ulm-chatter-soundness",
        severity: "warning",
        componentId: br.id,
        message: `Switch '${br.id}' interrupts an inductive circuit without an RC snubber or Critical Damping Adjustment (CDA), inducing Dommel trapezoidal ±1 voltage chatter.`,
        rigor: "float-sound",
      });
    }
  }

  if (!Number.isFinite(maxSafeDtSec)) {
    maxSafeDtSec = dtSec;
  }

  return {
    isSound: diagnostics.length === 0,
    dtSec,
    cdaEnabled: enableCda,
    minTravelTimeSec,
    maxSafeDtSec,
    worstTrapezoidalGain,
    diagnostics,
  };
}

// ============================================================================
// Unified CSMF Control Blocks + Fortran/C UDM ReducedProductDomain Propagation
// ============================================================================

export interface UnifiedReducedProductOptions {
  blocks: readonly EmtControlBlock[];
  udms?: readonly EmtCustomFortranBlock[] | undefined;
  contracts?: readonly ExternalRoutineContract[] | undefined;
  initialBounds?: Record<string, [number, number]> | undefined;
  maxIterations?: number | undefined;
}

export interface UnifiedReducedProductResult {
  domain: ReducedProductDomain;
  finalState: ReducedProductState;
  isFeasible: boolean;
  iterations: number;
  variableBounds: Map<string, { low: number; high: number }>;
  udmContracts: ExternalRoutineContract[];
  tightenedByReducedProduct: string[];
  diagnostics: PscadDiagnostic[];
}

interface ParsedUdmSummary {
  constants: Map<string, number>;
  linearRelations: Array<{ outVar: string; inVar: string; gain: number; offset: number }>;
  clampBounds: Map<string, { lo: number; hi: number }>;
  outputVars: string[];
}

function parseUdmScriptSemantics(raw: string): ParsedUdmSummary {
  const constants = new Map<string, number>();
  const linearRelations: Array<{ outVar: string; inVar: string; gain: number; offset: number }> = [];
  const clampBounds = new Map<string, { lo: number; hi: number }>();
  const outputVars = new Set<string>();

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine
      .replace(/\/\/.*$/, "")
      .replace(/!.*$/, "")
      .replace(/;$/, "")
      .trim();
    if (!line || /^[cC*]/.test(line)) continue;
    const upper = line.toUpperCase();

    // 1. Constant assignment: VAR = <num>
    const constM = /^(?:\$)?([A-Z_][A-Z0-9_]*)\s*=\s*(-?\d+(?:\.\d+)?(?:[ED][+-]?\d+)?[fF]?)\s*$/.exec(upper);
    if (constM) {
      const name = constM[1]!;
      const val = Number.parseFloat(constM[2]!.replace("D", "E").replace(/F$/, ""));
      if (Number.isFinite(val)) {
        constants.set(name, val);
        outputVars.add(name);
      }
      continue;
    }

    // 2. Linear scaled assignment: OUT = K * IN (+ C)?
    const affM =
      /^(?:\$)?([A-Z_][A-Z0-9_]*)\s*=\s*(-?\d+(?:\.\d+)?)\s*\*\s*(?:\$)?([A-Z_][A-Z0-9_]*)(?:\s*([+-])\s*(\d+(?:\.\d+)?))?\s*$/.exec(
        upper,
      );
    if (affM) {
      const outVar = affM[1]!;
      const gain = Number.parseFloat(affM[2]!);
      const inVar = affM[3]!;
      const offset = affM[4] && affM[5] ? (affM[4] === "-" ? -1 : 1) * Number.parseFloat(affM[5]) : 0;
      if (Number.isFinite(gain) && Number.isFinite(offset)) {
        linearRelations.push({ outVar, inVar, gain, offset });
        outputVars.add(outVar);
      }
      continue;
    }

    // 3. Direct identity or negation: OUT = IN / OUT = -IN
    const idM = /^(?:\$)?([A-Z_][A-Z0-9_]*)\s*=\s*(-?)\s*(?:\$)?([A-Z_][A-Z0-9_]*)\s*$/.exec(upper);
    if (idM) {
      const outVar = idM[1]!;
      const gain = idM[2] === "-" ? -1 : 1;
      const inVar = idM[3]!;
      linearRelations.push({ outVar, inVar, gain, offset: 0 });
      outputVars.add(outVar);
      continue;
    }

    // 4. Clamp expressions: MIN(HI, MAX(LO, X)) or fmin/fmax
    const clampM =
      /^(?:\$)?([A-Z_][A-Z0-9_]*)\s*=.*\bMIN\s*\(\s*(-?\d+(?:\.\d+)?)\s*,\s*MAX\s*\(\s*(-?\d+(?:\.\d+)?)/.exec(upper);
    if (clampM) {
      const outVar = clampM[1]!;
      const hi = Number.parseFloat(clampM[2]!);
      const lo = Number.parseFloat(clampM[3]!);
      if (Number.isFinite(lo) && Number.isFinite(hi)) {
        clampBounds.set(outVar, { lo, hi });
        outputVars.add(outVar);
      }
    }
  }

  return { constants, linearRelations, clampBounds, outputVars: Array.from(outputVars) };
}

function numIvToPair(iv: NumericalInterval): { low: number; high: number } {
  return { low: iv.low, high: iv.high };
}

function readParam(p: Record<string, number>, keys: readonly string[], dflt: number): number {
  for (const k of keys) {
    const v = p[k];
    if (v !== undefined && Number.isFinite(v)) return v;
  }
  return dflt;
}

/**
 * Unifies CSMF control blocks (`control-intervals.ts` + `control-octagon.ts`) and Fortran/C UDM
 * intervals (`udm-cfg-analyzer.ts` / `ExternalRoutineContract`) over a single
 * `@modelscript/runtime` `ReducedProductDomain` (`IntervalEnvironment ⊗ Float64OctagonDBM ⊗ TvpiState`)
 * fixed-point propagation pass.
 */
export function propagateUnifiedControlAndUdm(options: UnifiedReducedProductOptions): UnifiedReducedProductResult {
  const { blocks } = options;
  const udms = options.udms ?? [];
  const externalContracts = options.contracts ?? [];
  const maxIter = Math.max(2, options.maxIterations ?? 16);

  const diagnostics: PscadDiagnostic[] = [];

  // Count distinct variables across CSMF blocks, UDM ports, and external contracts
  const allVarNames = new Set<string>();
  for (const b of blocks) {
    allVarNames.add(b.id);
    for (const inp of b.inputs) allVarNames.add(inp);
  }
  for (const u of udms) {
    allVarNames.add(u.id);
    for (const inp of u.inputs ?? []) {
      allVarNames.add(`${u.id}.${inp.portName.toUpperCase()}`);
      if (inp.sourceId) allVarNames.add(inp.sourceId);
    }
    for (const out of u.outputs ?? []) {
      allVarNames.add(`${u.id}.${out.portName.toUpperCase()}`);
      if (out.targetId) allVarNames.add(out.targetId);
    }
    for (const p of u.referencedPorts) allVarNames.add(`${u.id}.${p.toUpperCase()}`);
    for (const p of u.assignedPorts) allVarNames.add(`${u.id}.${p.toUpperCase()}`);
  }
  for (const c of externalContracts) {
    for (const inp of c.inputs) allVarNames.add(inp.name);
    for (const out of c.outputs) allVarNames.add(out.name);
  }
  for (const k of Object.keys(options.initialBounds ?? {})) allVarNames.add(k);

  const maxVars = Math.max(32, allVarNames.size + 8);
  const domain = new ReducedProductDomain(maxVars);
  let state = ReducedProductState.topContinuous(maxVars);

  // 1. Seed initial bounds (explicit overrides, external contract inputs, and pure-CSMF zonotope bounds)
  const externalSeededKeys = new Set<string>(Object.keys(options.initialBounds ?? {}));
  for (const c of externalContracts) {
    for (const inp of c.inputs) externalSeededKeys.add(inp.name);
  }
  for (const u of udms) {
    externalSeededKeys.add(u.id);
    for (const out of u.outputs ?? []) {
      externalSeededKeys.add(`${u.id}.${out.portName.toUpperCase()}`);
      if (out.targetId) externalSeededKeys.add(out.targetId);
    }
  }
  // Propagate external-seed taint forward through blocks so we don't seed 0-assumed zonotope
  // bounds for blocks that actually receive external/UDM inputs.
  const taintedByExternal = new Set<string>(externalSeededKeys);
  let taintChanged = true;
  while (taintChanged) {
    taintChanged = false;
    for (const b of blocks) {
      if (taintedByExternal.has(b.id)) continue;
      if (b.inputs.some((inp) => taintedByExternal.has(inp) || !blocks.some((x) => x.id === inp))) {
        taintedByExternal.add(b.id);
        taintChanged = true;
      }
    }
  }

  const zonoMap = analyzeControlZonotopes(blocks);
  const seedIntervals = new Map<string, NumericalInterval>();
  for (const [id, entry] of zonoMap) {
    if (taintedByExternal.has(id)) continue;
    if (Number.isFinite(entry.interval.lo) && Number.isFinite(entry.interval.hi)) {
      seedIntervals.set(id, new NumericalInterval(entry.interval.lo, entry.interval.hi));
    }
  }
  for (const [k, [lo, hi]] of Object.entries(options.initialBounds ?? {})) {
    seedIntervals.set(k, new NumericalInterval(lo, hi));
  }
  for (const c of externalContracts) {
    for (const inp of c.inputs) {
      const existing = seedIntervals.get(inp.name);
      const iv = new NumericalInterval(inp.low, inp.high);
      seedIntervals.set(inp.name, existing ? existing.meet(iv) : iv);
    }
  }

  let env = state.intervals;
  for (const [k, iv] of seedIntervals) {
    env = env.set(k, iv);
    state.getVarIndex(k);
  }
  state = new ReducedProductState(
    env,
    state.octagon,
    state.varIndices,
    state.arraySegments,
    false,
    state.tvpi,
    state.memory,
    state.knownBits,
    state.typestate,
    state.floatErrors,
    state.congruence,
  );

  // Pre-parse UDM scripts
  const udmParsed = new Map<string, ParsedUdmSummary>();
  for (const u of udms) {
    const raw = [u.scriptSource ?? "", u.dsoutScriptSource ?? ""].filter(Boolean).join("\n");
    udmParsed.set(u.id, parseUdmScriptSemantics(raw));
  }

  const blockById = new Map<string, EmtControlBlock>();
  for (const b of blocks) blockById.set(b.id, b);

  // Track interval bounds right before relational Octagon/TVPI reduction to detect tightened variables
  let preReduceEnv = state.intervals;

  // Helper to apply relational & interval constraints inside ReducedProductState
  const applyRelationalStep = (cur: ReducedProductState): ReducedProductState => {
    let nextEnv = cur.intervals;
    const nextOct = cur.octagon.clone();
    const nextTvpi = cur.tvpi.clone();
    const indices = new Map(cur.varIndices);

    const idxOf = (name: string): number => {
      let idx = indices.get(name);
      if (idx === undefined) {
        idx = indices.size;
        if (idx < nextOct.numVars) indices.set(name, idx);
      }
      return idx;
    };

    const setOctInterval = (vName: string, lo: number, hi: number) => {
      const v = idxOf(vName);
      if (v >= nextOct.numVars) return;
      if (Number.isFinite(hi)) nextOct.setBound(2 * v, 2 * v + 1, 2 * hi);
      if (Number.isFinite(lo)) nextOct.setBound(2 * v + 1, 2 * v, -2 * lo);
    };

    const setOctShiftEq = (uName: string, vName: string, shift: number) => {
      // x_v - x_u == shift  <=>  x_v - x_u <= shift AND x_u - x_v <= -shift
      const u = idxOf(uName);
      const v = idxOf(vName);
      if (u >= nextOct.numVars || v >= nextOct.numVars) return;
      nextOct.setBound(2 * v, 2 * u, shift);
      nextOct.setBound(2 * u + 1, 2 * v + 1, shift);
      nextOct.setBound(2 * u, 2 * v, -shift);
      nextOct.setBound(2 * v + 1, 2 * u + 1, -shift);
    };

    const setOctNegEq = (uName: string, vName: string) => {
      const u = idxOf(uName);
      const v = idxOf(vName);
      if (u >= nextOct.numVars || v >= nextOct.numVars) return;
      nextOct.setBound(2 * v, 2 * u + 1, 0);
      nextOct.setBound(2 * u + 1, 2 * v, 0);
      nextOct.setBound(2 * u, 2 * v + 1, 0);
      nextOct.setBound(2 * v + 1, 2 * u, 0);
    };

    const meetVar = (name: string, iv: NumericalInterval) => {
      if (iv.isTop()) return;
      const old = nextEnv.get(name);
      const met = old.isTop() ? iv : old.meet(iv);
      nextEnv = nextEnv.set(name, met);
      idxOf(name);
    };

    // A. CSMF block transfer + Octagon/TVPI relational encoding
    for (const b of blocks) {
      if (b.kind === "const") {
        const val = readParam(b.params, ["value", "Value", "K", "k", "C"], 0);
        meetVar(b.id, NumericalInterval.const(val));
        setOctInterval(b.id, val, val);
      } else if (b.kind === "limit") {
        const lim = outputLimits(b);
        if (Number.isFinite(lim.lo) && Number.isFinite(lim.hi) && lim.lo > lim.hi) {
          return ReducedProductState.bottom(maxVars);
        }
        const inIv = b.inputs[0] ? nextEnv.get(b.inputs[0]) : NumericalInterval.TOP;
        const clamped = new NumericalInterval(Math.max(lim.lo, inIv.low), Math.min(lim.hi, inIv.high));
        if (Number.isFinite(clamped.low) || Number.isFinite(clamped.high)) {
          meetVar(b.id, clamped);
          setOctInterval(b.id, lim.lo, lim.hi);
        }
        // If input is strictly within (lim.lo, lim.hi), limiter acts as identity x_b == x_in
        if (b.inputs[0] && inIv.low >= lim.lo && inIv.high <= lim.hi) {
          setOctShiftEq(b.inputs[0], b.id, 0);
        }
      } else if (b.kind === "pi" || b.kind === "integral") {
        const lim = outputLimits(b);
        if (Number.isFinite(lim.lo) && Number.isFinite(lim.hi)) {
          if (lim.lo > lim.hi) return ReducedProductState.bottom(maxVars);
          meetVar(b.id, new NumericalInterval(lim.lo, lim.hi));
          setOctInterval(b.id, lim.lo, lim.hi);
        }
      } else if (b.kind === "abs" && b.inputs[0]) {
        const uIv = nextEnv.get(b.inputs[0]);
        if (Number.isFinite(uIv.low) && Number.isFinite(uIv.high)) {
          const lo = uIv.low <= 0 && uIv.high >= 0 ? 0 : Math.min(Math.abs(uIv.low), Math.abs(uIv.high));
          const hi = Math.max(Math.abs(uIv.low), Math.abs(uIv.high));
          meetVar(b.id, new NumericalInterval(lo, hi));
        }
      } else if (b.kind === "gain" && b.inputs[0]) {
        const k = readParam(b.params, ["K", "k", "G", "gain"], 1);
        const uName = b.inputs[0];
        const uIv = nextEnv.get(uName);
        if (!uIv.isTop()) {
          const p1 = k * uIv.low;
          const p2 = k * uIv.high;
          meetVar(b.id, new NumericalInterval(Math.min(p1, p2), Math.max(p1, p2)));
        }
        if (Math.abs(k - 1) < 1e-12) {
          setOctShiftEq(uName, b.id, 0);
        } else if (Math.abs(k + 1) < 1e-12) {
          setOctNegEq(uName, b.id);
        } else if (Number.isFinite(k) && k !== 0) {
          // Encode exact linear slope y - k*u == 0 in TVPI domain!
          nextTvpi.addInequality(b.id, uName, 1, -k, 0);
          nextTvpi.addInequality(b.id, uName, -1, k, 0);
        }
      } else if (b.kind === "sum" && b.inputs.length >= 1) {
        let loAcc = 0;
        let hiAcc = 0;
        let allFinite = true;
        for (let idx = 0; idx < b.inputs.length; idx++) {
          const inpId = b.inputs[idx]!;
          const iv = nextEnv.get(inpId);
          if (!Number.isFinite(iv.low) || !Number.isFinite(iv.high)) {
            allFinite = false;
            break;
          }
          const s = idx < 3 ? (b.params[`s${idx + 1}`] ?? 1) : 1;
          const a = s * iv.low;
          const bVal = s * iv.high;
          loAcc += Math.min(a, bVal);
          hiAcc += Math.max(a, bVal);
        }
        if (allFinite) {
          meetVar(b.id, new NumericalInterval(loAcc, hiAcc));
        }
        if (b.inputs.length === 2) {
          const u0 = b.inputs[0]!;
          const u1 = b.inputs[1]!;
          const s1 = b.params["s1"] ?? 1;
          const s2 = b.params["s2"] ?? 1;
          const b0 = blockById.get(u0);
          const b1 = blockById.get(u1);
          if (b1?.kind === "const" && Math.abs(s1 - 1) < 1e-12) {
            const c = readParam(b1.params, ["value", "Value", "K", "k", "C"], 0);
            setOctShiftEq(u0, b.id, s2 * c);
          } else if (b0?.kind === "const" && Math.abs(s2 - 1) < 1e-12) {
            const c = readParam(b0.params, ["value", "Value", "K", "k", "C"], 0);
            setOctShiftEq(u1, b.id, s1 * c);
          }
        }
      }
    }

    // B. Fortran/C UDM script bounds + wire couplings
    for (const u of udms) {
      const parsed = udmParsed.get(u.id)!;
      for (const inp of u.inputs ?? []) {
        const portVar = `${u.id}.${inp.portName.toUpperCase()}`;
        if (inp.sourceId) {
          const srcIv = nextEnv.get(inp.sourceId);
          if (!srcIv.isTop()) meetVar(portVar, srcIv);
          setOctShiftEq(inp.sourceId, portVar, 0);
        }
      }
      for (const [vName, cVal] of parsed.constants) {
        const full = `${u.id}.${vName}`;
        meetVar(full, NumericalInterval.const(cVal));
        setOctInterval(full, cVal, cVal);
      }
      for (const [vName, cl] of parsed.clampBounds) {
        const full = `${u.id}.${vName}`;
        if (cl.lo > cl.hi) return ReducedProductState.bottom(maxVars);
        meetVar(full, new NumericalInterval(cl.lo, cl.hi));
        setOctInterval(full, cl.lo, cl.hi);
      }
      for (const rel of parsed.linearRelations) {
        const outFull = `${u.id}.${rel.outVar}`;
        const inFull = `${u.id}.${rel.inVar}`;
        const inIv = nextEnv.get(inFull);
        if (!inIv.isTop()) {
          const a = rel.gain * inIv.low + rel.offset;
          const bVal = rel.gain * inIv.high + rel.offset;
          meetVar(outFull, new NumericalInterval(Math.min(a, bVal), Math.max(a, bVal)));
        }
        if (Math.abs(rel.gain - 1) < 1e-12) {
          setOctShiftEq(inFull, outFull, rel.offset);
        } else if (Math.abs(rel.gain + 1) < 1e-12 && rel.offset === 0) {
          setOctNegEq(inFull, outFull);
        } else if (rel.gain !== 0) {
          nextTvpi.addInequality(outFull, inFull, 1, -rel.gain, rel.offset);
          nextTvpi.addInequality(outFull, inFull, -1, rel.gain, -rel.offset);
        }
      }
      for (const out of u.outputs ?? []) {
        const portVar = `${u.id}.${out.portName.toUpperCase()}`;
        const outIv = nextEnv.get(portVar);
        if (!outIv.isTop()) {
          meetVar(u.id, outIv);
          if (out.targetId) {
            meetVar(out.targetId, outIv);
            setOctShiftEq(portVar, out.targetId, 0);
          }
        }
      }
    }

    // C. ExternalRoutineContract bounds & relational constraints
    for (const c of externalContracts) {
      for (const out of c.outputs) {
        meetVar(out.name, new NumericalInterval(out.low, out.high));
        setOctInterval(out.name, out.low, out.high);
      }
      for (const rb of c.relationalBounds) {
        // Parse common relational forms: "y - x <= c", "y - x == c", "y - x >= c"
        const m = /^\s*([A-Za-z_][A-Za-z0-9_.]*)\s*-\s*([A-Za-z_][A-Za-z0-9_.]*)\s*$/.exec(rb.expr);
        if (m) {
          const y = m[1]!;
          const x = m[2]!;
          const iy = idxOf(y);
          const ix = idxOf(x);
          if (iy < nextOct.numVars && ix < nextOct.numVars) {
            if (rb.relation === "<=" || rb.relation === "==") {
              // y - x <= rhs
              nextOct.setBound(2 * iy, 2 * ix, rb.rhs);
              nextOct.setBound(2 * ix + 1, 2 * iy + 1, rb.rhs);
            }
            if (rb.relation === ">=" || rb.relation === "==") {
              // x - y <= -rhs
              nextOct.setBound(2 * ix, 2 * iy, -rb.rhs);
              nextOct.setBound(2 * iy + 1, 2 * ix + 1, -rb.rhs);
            }
          }
          if (rb.relation === "<=" || rb.relation === "==") {
            nextTvpi.addInequality(y, x, 1, -1, rb.rhs);
          }
          if (rb.relation === ">=" || rb.relation === "==") {
            nextTvpi.addInequality(y, x, -1, 1, -rb.rhs);
          }
        }
      }
    }

    preReduceEnv = nextEnv;
    const combined = new ReducedProductState(
      nextEnv,
      nextOct,
      indices,
      cur.arraySegments,
      false,
      nextTvpi,
      cur.memory,
      cur.knownBits,
      cur.typestate,
      cur.floatErrors,
      cur.congruence,
    );
    return combined.reduce();
  };

  let iterations = 0;
  const tightenedSet = new Set<string>();
  for (let pass = 0; pass < maxIter; pass++) {
    iterations++;
    const nextState = applyRelationalStep(state);
    if (nextState.isBottom()) {
      state = nextState;
      break;
    }
    for (const [k, iv] of nextState.intervals.entries()) {
      const preIv = preReduceEnv.get(k);
      if (
        Number.isFinite(preIv.low) &&
        Number.isFinite(preIv.high) &&
        Number.isFinite(iv.low) &&
        Number.isFinite(iv.high) &&
        iv.high - iv.low + 1e-9 < preIv.high - preIv.low
      ) {
        tightenedSet.add(k);
      }
    }
    const converged = domain.isLeq(state, nextState) && domain.isLeq(nextState, state);
    state = nextState;
    if (converged && pass >= 1) break;
  }

  const isFeasible = !state.isBottom();
  if (!isFeasible) {
    diagnostics.push({
      code: "M6061",
      rule: "csmf-domain-hazard",
      severity: "error",
      message:
        "Unified ReducedProductDomain (Interval ⊗ Float64OctagonDBM ⊗ TvpiState) detected an infeasible / contradictory constraint system across CSMF control blocks and UDM contracts.",
      rigor: "rigorous",
    });
  }

  const variableBounds = new Map<string, { low: number; high: number }>();
  const tightenedByReducedProduct: string[] = Array.from(tightenedSet);

  if (isFeasible) {
    for (const [k, iv] of state.intervals.entries()) {
      if (Number.isFinite(iv.low) || Number.isFinite(iv.high)) {
        variableBounds.set(k, numIvToPair(iv));
      }
    }

    // Check dead/permanently-saturated limiters using tightened ReducedProduct bounds
    for (const b of blocks) {
      if (b.kind !== "limit" || !b.inputs[0]) continue;
      const lim = outputLimits(b);
      const inIv = state.intervals.get(b.inputs[0]);
      if (
        Number.isFinite(lim.lo) &&
        Number.isFinite(lim.hi) &&
        Number.isFinite(inIv.low) &&
        Number.isFinite(inIv.high)
      ) {
        if (inIv.high < lim.lo || inIv.low > lim.hi) {
          diagnostics.push({
            code: "M6015",
            rule: "csmf-saturated-limiter",
            severity: "warning",
            componentId: b.componentId ?? b.id,
            message: `Unified ReducedProductDomain proved limiter '${b.id}' is permanently saturated (input ∈ [${inIv.low.toFixed(3)}, ${inIv.high.toFixed(3)}] outside [${lim.lo}, ${lim.hi}]).`,
            rigor: "float-sound",
          });
        }
      }
    }
  }

  // Synthesize ExternalRoutineContract for each UDM block + check UDM numerical hazards under propagated bounds
  const udmContracts: ExternalRoutineContract[] = [...externalContracts];
  for (const u of udms) {
    const raw = [u.scriptSource ?? "", u.dsoutScriptSource ?? ""].filter(Boolean).join("\n");
    const hazards = raw ? analyzeUdmNumericalSafety(raw) : [];
    const parsed = udmParsed.get(u.id)!;

    // Also check if propagated CSMF input bounds hit zero on a division variable inside UDM script
    let udmHazardDetected = hazards.length > 0;
    for (const h of hazards) {
      diagnostics.push({
        code: u.scriptLang === "c" ? "M6069" : "M6066",
        rule: u.scriptLang === "c" ? "c-udm-hazard" : "fortran-udm-uninitialized-history-state",
        severity: "error",
        componentId: u.id,
        message: `UDM '${u.name || u.id}' has ${h.kind} hazard on '${h.variable}' ∈ [${h.interval[0]}, ${h.interval[1]}] in unified ReducedProductDomain pass.`,
        rigor: "float-sound",
      });
    }

    // Check division by any propagated UDM input port whose unified interval contains 0
    if (raw) {
      for (const inp of u.inputs ?? []) {
        const pUpper = inp.portName.toUpperCase();
        const divPat = new RegExp(`/\\s*\\$?${pUpper}\\b`, "i");
        if (divPat.test(raw)) {
          const iv = state.intervals.get(`${u.id}.${pUpper}`);
          if (!iv.isTop() && iv.canBeZero()) {
            udmHazardDetected = true;
            diagnostics.push({
              code: u.scriptLang === "c" ? "M6069" : "M6066",
              rule: u.scriptLang === "c" ? "c-udm-hazard" : "fortran-udm-uninitialized-history-state",
              severity: "error",
              componentId: u.id,
              message: `Unified ReducedProductDomain proved division-by-zero in UDM '${u.name || u.id}' on input '${inp.portName}' ∈ [${iv.low}, ${iv.high}] propagated from CSMF.`,
              rigor: "float-sound",
            });
          }
        }
      }
    }

    const contractInputs: ExternalRoutineInputBound[] = (u.inputs ?? []).map((inp) => {
      const iv = state.intervals.get(`${u.id}.${inp.portName.toUpperCase()}`);
      return {
        name: inp.portName,
        low: Number.isFinite(iv.low) ? iv.low : -Infinity,
        high: Number.isFinite(iv.high) ? iv.high : Infinity,
      };
    });
    const contractOutputs: ExternalRoutineOutputBound[] = (u.outputs ?? []).map((out) => {
      const iv = state.intervals.get(`${u.id}.${out.portName.toUpperCase()}`);
      return {
        name: out.portName,
        low: Number.isFinite(iv.low) ? iv.low : -Infinity,
        high: Number.isFinite(iv.high) ? iv.high : Infinity,
      };
    });
    const relationalBounds: ExternalRoutineRelationalBound[] = parsed.linearRelations.map((rel) => ({
      expr: rel.gain === 1 ? `${rel.outVar} - ${rel.inVar}` : `${rel.outVar} - ${rel.gain}*${rel.inVar}`,
      relation: "==" as const,
      rhs: rel.offset,
    }));

    const contractPayload = {
      routineName: u.name || u.id,
      sourceLanguage: (u.scriptLang ?? "fortran") as "c" | "fortran",
      inputs: contractInputs,
      outputs: contractOutputs,
      relationalBounds,
      assumptions: contractInputs.map((i) => `${i.name} in [${i.low}, ${i.high}]`),
      guarantees: contractOutputs.map((o) => `${o.name} in [${o.low}, ${o.high}]`),
      isCertifiedSafe: isFeasible && !udmHazardDetected,
    };
    udmContracts.push({
      ...contractPayload,
      proofDigest: ProofManifestGenerator.hashContent(JSON.stringify(contractPayload)),
    });
  }

  return {
    domain,
    finalState: state,
    isFeasible,
    iterations,
    variableBounds,
    udmContracts,
    tightenedByReducedProduct,
    diagnostics,
  };
}
