// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pscad — EMT Netlist + CSMF + Protection Lowerer to `@modelscript/runtime` DAEBuilder & TransitionSystem.
 *
 * Lowers physical PSCAD electrical components (buses, sources, RLC branches, switches/breakers,
 * transformers, transmission lines, rotating machines, converters), CSMF control blocks, and
 * protection relays directly into:
 * 1. `DAEBuilder` (zero-GC WebAssembly struct-of-arrays linear memory arena) with `EqKind.When`
 *    hybrid switching equations for `HybridModeConsistencyVerifier`.
 * 2. `TransitionSystem` (multi-variable CNF state/next-state/Tseitin gate encoding) for
 *    unbounded `IC3Engine` / PDR protection lockout & trip/reclose verification.
 */

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  FLAG_VAR_STATE,
  NumericalInterval,
  UnaryOp,
  Variability,
  VarType,
  type TransitionSystem,
} from "@modelscript/runtime";
import type { EmtBranch, EmtControlBlock, EmtNetlist, EmtProtectionRelay } from "../types.js";

export interface EmtDaeLowererOptions {
  /** Nominal simulation step size in seconds (default: `50e-6`). */
  dtSec?: number | undefined;
  /** Optional explicit per-variable interval bounds keyed by variable name. */
  explicitBounds?: Record<string, [number, number]> | undefined;
}

export interface EmtDaeLoweringResult {
  arena: DAEBuilder;
  stateVars: Set<number>;
  variableBounds: Map<number, NumericalInterval>;
  varIdxByName: Map<string, number>;
  whenComponentMap: Map<number, string>;
  summary: {
    varCount: number;
    eqCount: number;
    whenCount: number;
    stateVarCount: number;
  };
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, "_");
}

function isGroundBus(busId: string | undefined): boolean {
  if (!busId) return true;
  const low = busId.trim().toLowerCase();
  return low === "0" || low === "gnd" || low === "ground";
}

function readNumParam(params: Record<string, number>, keys: readonly string[], dflt: number): number {
  for (const k of keys) {
    const v = params[k];
    if (v !== undefined && Number.isFinite(v)) return v;
  }
  return dflt;
}

/**
 * Lowers an `EmtNetlist` + `EmtControlBlock[]` + switching/relay logic directly into
 * `@modelscript/runtime`'s `DAEBuilder` using zero-GC arena APIs.
 */
export function lowerEmtNetlistToDae(
  netlist: EmtNetlist,
  blocks: readonly EmtControlBlock[] = netlist.controlBlocks ?? [],
  options: EmtDaeLowererOptions = {},
): EmtDaeLoweringResult {
  const arena = new DAEBuilder();
  const stateVars = new Set<number>();
  const variableBounds = new Map<number, NumericalInterval>();
  const varIdxByName = new Map<string, number>();
  const whenComponentMap = new Map<number, string>();

  const ensureVar = (
    name: string,
    type: VarType,
    variability: Variability,
    causality: Causality = Causality.Local,
    startVal = 0,
    flags = 0,
    bound?: NumericalInterval,
  ): number => {
    const existing = varIdxByName.get(name);
    if (existing !== undefined) {
      if (bound && !variableBounds.has(existing)) {
        variableBounds.set(existing, bound);
      }
      if ((flags & FLAG_VAR_STATE) !== 0) {
        stateVars.add(existing);
      }
      return existing;
    }
    const nameId = arena.interner.intern(name);
    const idx = arena.addVariable(nameId, type, variability, causality, startVal, flags);
    varIdxByName.set(name, idx);
    if (bound) {
      variableBounds.set(idx, bound);
    }
    if ((flags & FLAG_VAR_STATE) !== 0) {
      stateVars.add(idx);
    }
    return idx;
  };

  const applyExplicitBounds = (name: string, idx: number) => {
    const ov = options.explicitBounds?.[name];
    if (ov) {
      variableBounds.set(idx, new NumericalInterval(ov[0], ov[1]));
    }
  };

  // Global time & nominal frequency parameters
  const tVarIdx = ensureVar(
    "t_sim",
    VarType.Real,
    Variability.Continuous,
    Causality.Local,
    0,
    0,
    new NumericalInterval(0, 10),
  );
  applyExplicitBounds("t_sim", tVarIdx);
  const fNom = netlist.nominalFrequencyHz > 0 ? netlist.nominalFrequencyHz : 60.0;
  ensureVar("f_nom", VarType.Real, Variability.Parameter, Causality.Local, fNom, 0, NumericalInterval.const(fNom));
  ensureVar(
    "omega_nom",
    VarType.Real,
    Variability.Parameter,
    Causality.Local,
    2 * Math.PI * fNom,
    0,
    NumericalInterval.const(2 * Math.PI * fNom),
  );

  // Track buses that have shunt capacitance to ground (for impulsive short detection)
  const capacitiveBuses = new Set<string>();
  for (const br of netlist.branches ?? []) {
    if (br.kind !== "switch" && br.capacitanceF > 0 && br.resistanceOhm <= 1e-6 && br.inductanceH <= 1e-9) {
      if (isGroundBus(br.toBus) && !isGroundBus(br.fromBus)) capacitiveBuses.add(br.fromBus);
      if (isGroundBus(br.fromBus) && !isGroundBus(br.toBus)) capacitiveBuses.add(br.toBus);
    }
  }

  const busVoltageExpr = (busId: string): number => {
    if (isGroundBus(busId)) return arena.addRealLiteral(0.0);
    const vName = `v_${sanitizeId(busId)}`;
    const bus = netlist.buses.get(busId);
    const baseKv = bus?.baseKv && bus.baseKv > 0 ? bus.baseKv : 230.0;
    const vPeak = (baseKv * 1e3 * Math.SQRT2) / Math.sqrt(3);
    const isCap = capacitiveBuses.has(busId);
    const idx = ensureVar(
      vName,
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      isCap ? vPeak : 0,
      isCap ? FLAG_VAR_STATE : 0,
      isCap ? new NumericalInterval(0.5 * vPeak, 1.2 * vPeak) : new NumericalInterval(-1.5 * vPeak, 1.5 * vPeak),
    );
    applyExplicitBounds(vName, idx);
    return arena.addNameExpr(vName);
  };

  // 1. Lower Buses
  for (const [busId, bus] of netlist.buses) {
    if (isGroundBus(busId)) continue;
    const vName = `v_${sanitizeId(busId)}`;
    const baseKv = bus.baseKv > 0 ? bus.baseKv : 230.0;
    const vPeak = (baseKv * 1e3 * Math.SQRT2) / Math.sqrt(3);
    const isCap = capacitiveBuses.has(busId);
    const idx = ensureVar(
      vName,
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      isCap ? vPeak : 0,
      isCap ? FLAG_VAR_STATE : 0,
      isCap ? new NumericalInterval(0.5 * vPeak, 1.2 * vPeak) : new NumericalInterval(-1.5 * vPeak, 1.5 * vPeak),
    );
    applyExplicitBounds(vName, idx);
  }

  // 2. Lower Voltage Sources
  for (const src of netlist.sources ?? []) {
    const sid = sanitizeId(src.id);
    const vBusExpr = busVoltageExpr(src.bus);
    const vPeak = (src.vPeakKv || 187.8) * 1e3;
    const rSrc = Math.max(0, src.rSourceOhm ?? 0);
    const lSrc = Math.max(0, src.lSourceH ?? 0);
    const iName = `i_src_${sid}`;
    const iIdx = ensureVar(
      iName,
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      0,
      lSrc > 0 ? FLAG_VAR_STATE : 0,
      new NumericalInterval(-1e4, 1e4),
    );
    applyExplicitBounds(iName, iIdx);
    const iExpr = arena.addNameExpr(iName);
    const vSrcExpr = arena.addRealLiteral(vPeak);
    const vDiff = arena.addBinaryExpr(BinOp.Sub, vSrcExpr, vBusExpr);

    if (lSrc > 0) {
      const lExpr = arena.addRealLiteral(lSrc);
      const rExpr = arena.addRealLiteral(rSrc);
      const derI = arena.addDer(iIdx);
      const lhs = arena.addBinaryExpr(BinOp.Mul, lExpr, derI);
      const rDrop = arena.addBinaryExpr(BinOp.Mul, rExpr, iExpr);
      const rhs = arena.addBinaryExpr(BinOp.Sub, vDiff, rDrop);
      arena.addEquation(EqKind.Simple, lhs, rhs);
    } else if (rSrc > 0) {
      const rExpr = arena.addRealLiteral(rSrc);
      const lhs = arena.addBinaryExpr(BinOp.Mul, rExpr, iExpr);
      arena.addEquation(EqKind.Simple, lhs, vDiff);
    } else {
      arena.addEquation(EqKind.Simple, vBusExpr, vSrcExpr);
    }
  }

  // 3. Lower Branches & Switching Elements
  let whenCount = 0;
  for (const br of netlist.branches ?? []) {
    const bid = sanitizeId(br.id);
    const iName = `i_br_${bid}`;
    const hasL = br.inductanceH > 0;
    const iIdx = ensureVar(
      iName,
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      0,
      hasL ? FLAG_VAR_STATE : 0,
      new NumericalInterval(-1e4, 1e4),
    );
    applyExplicitBounds(iName, iIdx);
    const iExpr = arena.addNameExpr(iName);
    const vFrom = busVoltageExpr(br.fromBus);
    const vTo = busVoltageExpr(br.toBus);
    const vDrop = arena.addBinaryExpr(BinOp.Sub, vFrom, vTo);

    if (br.kind === "switch") {
      const swName = `sw_closed_${bid}`;
      const initClosed = br.status === "open" ? 0 : 1;
      ensureVar(
        swName,
        VarType.Boolean,
        Variability.Discrete,
        Causality.Local,
        initClosed,
        0,
        new NumericalInterval(0, 1),
      );
      const swExpr = arena.addNameExpr(swName);

      const rClosed = Math.max(1e-6, br.rClosedOhm ?? (br.resistanceOhm > 0 ? br.resistanceOhm : 1e-3));
      const rOpen = Math.max(1e6, br.rOpenOhm ?? 1e9);
      const rEffExpr = arena.addIfElse(swExpr, arena.addRealLiteral(rClosed), arena.addRealLiteral(rOpen));

      if (hasL) {
        const lExpr = arena.addRealLiteral(br.inductanceH);
        const derI = arena.addDer(iIdx);
        const lDi = arena.addBinaryExpr(BinOp.Mul, lExpr, derI);
        const rI = arena.addBinaryExpr(BinOp.Mul, rEffExpr, iExpr);
        arena.addEquation(EqKind.Simple, lDi, arena.addBinaryExpr(BinOp.Sub, vDrop, rI));
      } else {
        const rI = arena.addBinaryExpr(BinOp.Mul, rEffExpr, iExpr);
        arena.addEquation(EqKind.Simple, rI, vDrop);
      }

      // Check near-zero dwell reclose/open Zeno chattering
      if (
        br.openTimeSec !== undefined &&
        br.closeTimeSec !== undefined &&
        br.openTimeSec > 0 &&
        br.closeTimeSec > 0 &&
        Math.abs(br.closeTimeSec - br.openTimeSec) < 1e-4
      ) {
        const dwellName = `sw_dwell_${bid}`;
        const dwellIdx = ensureVar(
          dwellName,
          VarType.Real,
          Variability.Continuous,
          Causality.Local,
          0,
          FLAG_VAR_STATE,
          new NumericalInterval(0, 1e-4),
        );
        const dwellExpr = arena.addNameExpr(dwellName);
        const guard = arena.addBinaryExpr(BinOp.Lte, dwellExpr, arena.addRealLiteral(1e-4));
        const whenIdx = arena.addWhenEquation(guard);
        arena.addWhenBodyEquation(whenIdx, EqKind.Simple, arena.addNameExpr(dwellName), arena.addRealLiteral(0.0));
        whenComponentMap.set(whenIdx, br.id);
        whenCount++;
        void dwellIdx;
      } else if (
        // Ideal zero-impedance switch closing directly across a capacitive bus without R/L snubber -> impulsive jump
        br.closeTimeSec !== undefined &&
        (br.rClosedOhm ?? br.resistanceOhm) <= 1e-9 &&
        br.inductanceH <= 1e-12 &&
        ((capacitiveBuses.has(br.fromBus) && isGroundBus(br.toBus)) ||
          (capacitiveBuses.has(br.toBus) && isGroundBus(br.fromBus)))
      ) {
        const targetBus = isGroundBus(br.toBus) ? br.fromBus : br.toBus;
        const vCapName = `v_${sanitizeId(targetBus)}`;
        const tExpr = arena.addNameExpr("t_sim");
        const cond = arena.addBinaryExpr(BinOp.Gte, tExpr, arena.addRealLiteral(br.closeTimeSec));
        const whenIdx = arena.addWhenEquation(cond);
        arena.addWhenBodyEquation(whenIdx, EqKind.Simple, arena.addNameExpr(vCapName), arena.addRealLiteral(0.0));
        whenComponentMap.set(whenIdx, br.id);
        whenCount++;
      } else {
        if (br.openTimeSec !== undefined && br.openTimeSec >= 0) {
          const firedName = `sw_open_fired_${bid}`;
          ensureVar(
            firedName,
            VarType.Boolean,
            Variability.Discrete,
            Causality.Local,
            0,
            0,
            new NumericalInterval(0, 1),
          );
          const tExpr = arena.addNameExpr("t_sim");
          const cond = arena.addBinaryExpr(
            BinOp.And,
            arena.addBinaryExpr(BinOp.Gte, tExpr, arena.addRealLiteral(br.openTimeSec)),
            arena.addUnaryExpr(UnaryOp.Not, arena.addNameExpr(firedName)),
          );
          const whenIdx = arena.addWhenEquation(cond);
          arena.addWhenBodyEquation(whenIdx, EqKind.Simple, arena.addNameExpr(swName), arena.addBoolLiteral(false));
          arena.addWhenBodyEquation(whenIdx, EqKind.Simple, arena.addNameExpr(firedName), arena.addBoolLiteral(true));
          whenComponentMap.set(whenIdx, br.id);
          whenCount++;
        }
        if (br.closeTimeSec !== undefined && br.closeTimeSec >= 0) {
          const firedName = `sw_close_fired_${bid}`;
          ensureVar(
            firedName,
            VarType.Boolean,
            Variability.Discrete,
            Causality.Local,
            0,
            0,
            new NumericalInterval(0, 1),
          );
          const tExpr = arena.addNameExpr("t_sim");
          const cond = arena.addBinaryExpr(
            BinOp.And,
            arena.addBinaryExpr(BinOp.Gte, tExpr, arena.addRealLiteral(br.closeTimeSec)),
            arena.addUnaryExpr(UnaryOp.Not, arena.addNameExpr(firedName)),
          );
          const whenIdx = arena.addWhenEquation(cond);
          arena.addWhenBodyEquation(whenIdx, EqKind.Simple, arena.addNameExpr(swName), arena.addBoolLiteral(true));
          arena.addWhenBodyEquation(whenIdx, EqKind.Simple, arena.addNameExpr(firedName), arena.addBoolLiteral(true));
          whenComponentMap.set(whenIdx, br.id);
          whenCount++;
        }
      }
    } else if (hasL) {
      const lExpr = arena.addRealLiteral(br.inductanceH);
      const rExpr = arena.addRealLiteral(Math.max(0, br.resistanceOhm));
      const derI = arena.addDer(iIdx);
      const lDi = arena.addBinaryExpr(BinOp.Mul, lExpr, derI);
      const rI = arena.addBinaryExpr(BinOp.Mul, rExpr, iExpr);
      arena.addEquation(EqKind.Simple, lDi, arena.addBinaryExpr(BinOp.Sub, vDrop, rI));
    } else if (br.capacitanceF > 0) {
      const cExpr = arena.addRealLiteral(br.capacitanceF);
      const vCapName = `v_cap_${bid}`;
      const vCapIdx = ensureVar(
        vCapName,
        VarType.Real,
        Variability.Continuous,
        Causality.Local,
        0,
        FLAG_VAR_STATE,
        new NumericalInterval(-5e5, 5e5),
      );
      arena.addEquation(EqKind.Simple, arena.addNameExpr(vCapName), vDrop);
      arena.addEquation(EqKind.Simple, arena.addBinaryExpr(BinOp.Mul, cExpr, arena.addDer(vCapIdx)), iExpr);
    } else {
      const rVal = Math.max(1e-9, br.resistanceOhm);
      arena.addEquation(EqKind.Simple, arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(rVal), iExpr), vDrop);
    }
  }

  // 4. Lower Transformers
  for (const xf of netlist.transformers ?? []) {
    const xid = sanitizeId(xf.id);
    const iName = `i_xfmr_${xid}`;
    const vBase = Math.max(1, xf.primaryKv) * 1e3;
    const zBase = (xf.primaryKv * xf.primaryKv) / Math.max(1, xf.mvaRating);
    const lLeak = Math.max(1e-5, (xf.leakageReactancePu * zBase) / (2 * Math.PI * fNom));
    const iIdx = ensureVar(
      iName,
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      0,
      FLAG_VAR_STATE,
      new NumericalInterval(-1e4, 1e4),
    );
    const turns = (xf.primaryKv / Math.max(1e-3, xf.secondaryKv)) * (xf.tapPu ?? 1.0);
    const vPri = busVoltageExpr(xf.fromBus);
    const vSecScaled = arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(turns), busVoltageExpr(xf.toBus));
    const vDiff = arena.addBinaryExpr(BinOp.Sub, vPri, vSecScaled);
    arena.addEquation(
      EqKind.Simple,
      arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(lLeak), arena.addDer(iIdx)),
      vDiff,
    );
    void vBase;
  }

  // 5. Lower Transmission Lines
  for (const tl of netlist.transmissionLines ?? []) {
    const tid = sanitizeId(tl.id);
    const lTot = Math.max(1e-6, tl.lPerKm * tl.lengthKm);
    const rTot = Math.max(0, tl.rPerKm * tl.lengthKm);
    const iName = `i_line_${tid}`;
    const iIdx = ensureVar(
      iName,
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      0,
      FLAG_VAR_STATE,
      new NumericalInterval(-1e4, 1e4),
    );
    const vDrop = arena.addBinaryExpr(BinOp.Sub, busVoltageExpr(tl.fromBus), busVoltageExpr(tl.toBus));
    const rDrop = arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(rTot), arena.addNameExpr(iName));
    arena.addEquation(
      EqKind.Simple,
      arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(lTot), arena.addDer(iIdx)),
      arena.addBinaryExpr(BinOp.Sub, vDrop, rDrop),
    );
  }

  // 6. Lower Synchronous Machines & Converter Bridges / FMU IBRs
  for (const sm of netlist.synchronousMachines ?? []) {
    const sid = sanitizeId(sm.id);
    const deltaIdx = ensureVar(
      `delta_${sid}`,
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      0,
      FLAG_VAR_STATE,
      new NumericalInterval(-Math.PI, Math.PI),
    );
    const omegaIdx = ensureVar(
      `omega_${sid}`,
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      0,
      FLAG_VAR_STATE,
      new NumericalInterval(-50, 50),
    );
    arena.addEquation(EqKind.Simple, arena.addDer(deltaIdx), arena.addNameExpr(`omega_${sid}`));
    const h2 = Math.max(0.5, 2 * (sm.hInertiaSec ?? 3.5));
    const pm = sm.mechanicalPowerPu ?? 0.8;
    const damp = sm.dampingPu ?? 2.0;
    const rhs = arena.addBinaryExpr(
      BinOp.Sub,
      arena.addRealLiteral(pm),
      arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(damp), arena.addNameExpr(`omega_${sid}`)),
    );
    arena.addEquation(
      EqKind.Simple,
      arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(h2), arena.addDer(omegaIdx)),
      rhs,
    );
  }

  for (const cb of netlist.converterBridges ?? []) {
    const cid = sanitizeId(cb.id);
    const idIdx = ensureVar(
      `i_d_${cid}`,
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      0,
      FLAG_VAR_STATE,
      new NumericalInterval(-2.0, 2.0),
    );
    const iqIdx = ensureVar(
      `i_q_${cid}`,
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      0,
      FLAG_VAR_STATE,
      new NumericalInterval(-2.0, 2.0),
    );
    const vdcIdx = ensureVar(
      `v_dc_${cid}`,
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      cb.vDcNominalKv ?? 1.5,
      FLAG_VAR_STATE,
      new NumericalInterval(0.5 * (cb.vDcNominalKv ?? 1.5), 1.5 * (cb.vDcNominalKv ?? 1.5)),
    );
    const lf = Math.max(1e-4, cb.armInductanceH ?? 0.005);
    const cdc = Math.max(1e-4, cb.dcCapacitanceF ?? 0.01);
    arena.addEquation(
      EqKind.Simple,
      arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(lf), arena.addDer(idIdx)),
      arena.addBinaryExpr(BinOp.Sub, arena.addRealLiteral(1.0), arena.addNameExpr(`i_d_${cid}`)),
    );
    arena.addEquation(
      EqKind.Simple,
      arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(lf), arena.addDer(iqIdx)),
      arena.addUnaryExpr(UnaryOp.Negate, arena.addNameExpr(`i_q_${cid}`)),
    );
    arena.addEquation(
      EqKind.Simple,
      arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(cdc), arena.addDer(vdcIdx)),
      arena.addBinaryExpr(
        BinOp.Sub,
        arena.addRealLiteral(cb.vDcRefKv ?? cb.vDcNominalKv ?? 1.5),
        arena.addNameExpr(`v_dc_${cid}`),
      ),
    );
  }

  for (const fmu of netlist.fmuInstances ?? []) {
    const fid = sanitizeId(fmu.id);
    const idIdx = ensureVar(
      `i_fmu_d_${fid}`,
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      0,
      FLAG_VAR_STATE,
      new NumericalInterval(-2.0, 2.0),
    );
    arena.addEquation(
      EqKind.Simple,
      arena.addDer(idIdx),
      arena.addBinaryExpr(BinOp.Sub, arena.addRealLiteral(1.0), arena.addNameExpr(`i_fmu_d_${fid}`)),
    );
  }

  // 7. Lower CSMF Control Blocks & Switching Comparators / Timers
  const ctrlExpr = (id: string): number => {
    const name = `ctrl_${sanitizeId(id)}`;
    if (!varIdxByName.has(name)) {
      ensureVar(name, VarType.Real, Variability.Continuous, Causality.Local, 0, 0, new NumericalInterval(-10, 10));
    }
    return arena.addNameExpr(name);
  };

  for (const b of blocks) {
    const bid = sanitizeId(b.id);
    const outName = `ctrl_${bid}`;
    const isDiscrete = b.kind === "logic" || b.kind === "flip_flop" || b.kind === "tbreakn" || b.kind === "bin_delay";
    const outIdx = ensureVar(
      outName,
      isDiscrete ? VarType.Boolean : VarType.Real,
      isDiscrete ? Variability.Discrete : Variability.Continuous,
      Causality.Local,
      0,
      b.kind === "integral" || b.kind === "fp_int" || b.kind === "lag" ? FLAG_VAR_STATE : 0,
      isDiscrete ? new NumericalInterval(0, 1) : new NumericalInterval(-1e3, 1e3),
    );
    applyExplicitBounds(outName, outIdx);
    const outE = arena.addNameExpr(outName);
    const in0 = b.inputs[0] ? ctrlExpr(b.inputs[0]) : arena.addRealLiteral(0.0);
    const in1 = b.inputs[1] ? ctrlExpr(b.inputs[1]) : arena.addRealLiteral(0.0);

    switch (b.kind) {
      case "const": {
        const val = readNumParam(b.params, ["value", "Value", "K", "k", "C"], 0);
        variableBounds.set(outIdx, NumericalInterval.const(val));
        arena.addEquation(EqKind.Simple, outE, arena.addRealLiteral(val));
        break;
      }
      case "gain": {
        const k = readNumParam(b.params, ["K", "k", "G", "gain"], 1);
        arena.addEquation(EqKind.Simple, outE, arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(k), in0));
        break;
      }
      case "sum": {
        let acc = arena.addRealLiteral(0.0);
        for (let i = 0; i < b.inputs.length; i++) {
          const sign = i < 3 ? (b.params[`s${i + 1}`] ?? 1) : 1;
          const term = arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(sign), ctrlExpr(b.inputs[i]!));
          acc = i === 0 ? term : arena.addBinaryExpr(BinOp.Add, acc, term);
        }
        arena.addEquation(EqKind.Simple, outE, acc);
        break;
      }
      case "mult": {
        arena.addEquation(EqKind.Simple, outE, arena.addBinaryExpr(BinOp.Mul, in0, in1));
        break;
      }
      case "pi": {
        const kp = readNumParam(b.params, ["Kp", "KP", "kp", "G", "K"], 1.0);
        const ti = Math.max(1e-4, readNumParam(b.params, ["Ti", "TI", "ti"], 0.05));
        const ki = readNumParam(b.params, ["Ki", "KI", "ki"], 1.0 / ti);
        const xiName = `xi_${bid}`;
        const xiIdx = ensureVar(
          xiName,
          VarType.Real,
          Variability.Continuous,
          Causality.Local,
          0,
          FLAG_VAR_STATE,
          new NumericalInterval(-100, 100),
        );
        arena.addEquation(
          EqKind.Simple,
          arena.addDer(xiIdx),
          arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(ki), in0),
        );
        const prop = arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(kp), in0);
        arena.addEquation(EqKind.Simple, outE, arena.addBinaryExpr(BinOp.Add, prop, arena.addNameExpr(xiName)));
        break;
      }
      case "integral":
      case "fp_int": {
        const ti = Math.max(1e-4, readNumParam(b.params, ["Ti", "T", "K"], 1.0));
        arena.addEquation(
          EqKind.Simple,
          arena.addDer(outIdx),
          arena.addBinaryExpr(BinOp.Div, in0, arena.addRealLiteral(ti)),
        );
        break;
      }
      case "lag": {
        const k = readNumParam(b.params, ["K", "G", "k"], 1.0);
        const tLag = Math.max(1e-4, readNumParam(b.params, ["T", "tau", "Tc"], 0.02));
        arena.addEquation(
          EqKind.Simple,
          arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(tLag), arena.addDer(outIdx)),
          arena.addBinaryExpr(BinOp.Sub, arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(k), in0), outE),
        );
        break;
      }
      case "pll": {
        const kp = readNumParam(b.params, ["Kp", "KP", "kp"], 10.0);
        const ki = readNumParam(b.params, ["Ki", "KI", "ki"], 50.0);
        const omName = `pll_omega_${bid}`;
        const omIdx = ensureVar(
          omName,
          VarType.Real,
          Variability.Continuous,
          Causality.Local,
          0,
          FLAG_VAR_STATE,
          new NumericalInterval(-20, 20),
        );
        stateVars.add(outIdx);
        arena.addEquation(EqKind.Simple, arena.addDer(outIdx), arena.addNameExpr(omName));
        const sinDelta = arena.addCallExpr("sin", [outE]);
        const rhs = arena.addBinaryExpr(
          BinOp.Sub,
          arena.addUnaryExpr(
            UnaryOp.Negate,
            arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(kp), arena.addNameExpr(omName)),
          ),
          arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(ki), sinDelta),
        );
        arena.addEquation(EqKind.Simple, arena.addDer(omIdx), rhs);
        break;
      }
      case "compar": {
        const lo = Number(b.params["lo"] ?? b.params["LO"] ?? NaN);
        const hi = Number(b.params["hi"] ?? b.params["HI"] ?? NaN);
        if (Number.isFinite(lo) && Number.isFinite(hi) && lo >= hi) {
          // Inverted hysteresis (lo >= hi): Zeno chattering state machine in DAEBuilder
          const hystErrName = `cmp_hyst_${bid}`;
          ensureVar(
            hystErrName,
            VarType.Real,
            Variability.Continuous,
            Causality.Local,
            0,
            FLAG_VAR_STATE,
            new NumericalInterval(-1.0, 1.0),
          );
          const errE = arena.addNameExpr(hystErrName);
          const guard = arena.addBinaryExpr(BinOp.Lte, errE, arena.addRealLiteral(lo - hi));
          const whenIdx = arena.addWhenEquation(guard);
          arena.addWhenBodyEquation(
            whenIdx,
            EqKind.Simple,
            arena.addNameExpr(hystErrName),
            arena.addRealLiteral(hi - lo - 0.1),
          );
          whenComponentMap.set(whenIdx, b.componentId ?? b.id);
          whenCount++;
        } else {
          const thr = Number(b.params["threshold"] ?? b.params["Th"] ?? b.params["TH"] ?? 0.5);
          const firedName = `cmp_fired_${bid}`;
          ensureVar(
            firedName,
            VarType.Boolean,
            Variability.Discrete,
            Causality.Local,
            0,
            0,
            new NumericalInterval(0, 1),
          );
          const cond = arena.addBinaryExpr(
            BinOp.And,
            arena.addBinaryExpr(BinOp.Gte, in0, arena.addRealLiteral(Number.isFinite(thr) ? thr : 0.5)),
            arena.addUnaryExpr(UnaryOp.Not, arena.addNameExpr(firedName)),
          );
          const whenIdx = arena.addWhenEquation(cond);
          arena.addWhenBodyEquation(whenIdx, EqKind.Simple, arena.addNameExpr(outName), arena.addRealLiteral(1.0));
          arena.addWhenBodyEquation(whenIdx, EqKind.Simple, arena.addNameExpr(firedName), arena.addBoolLiteral(true));
          whenComponentMap.set(whenIdx, b.componentId ?? b.id);
          whenCount++;
        }
        break;
      }
      case "tbreakn": {
        const nums = Math.trunc(Number(b.params["NUMS"] ?? 1));
        const to1 = Number(b.params["TO1"] ?? 0);
        const to2 = Number(b.params["TO2"] ?? 0);
        if (nums >= 2 && to2 <= to1) {
          const timerName = `tbrk_timer_${bid}`;
          ensureVar(
            timerName,
            VarType.Real,
            Variability.Continuous,
            Causality.Local,
            to1,
            FLAG_VAR_STATE,
            new NumericalInterval(to2 - 0.1, to1 + 0.1),
          );
          const guard = arena.addBinaryExpr(BinOp.Lte, arena.addNameExpr(timerName), arena.addRealLiteral(to1));
          const whenIdx = arena.addWhenEquation(guard);
          arena.addWhenBodyEquation(
            whenIdx,
            EqKind.Simple,
            arena.addNameExpr(timerName),
            arena.addRealLiteral(to2 - 0.05),
          );
          whenComponentMap.set(whenIdx, b.componentId ?? b.id);
          whenCount++;
        } else {
          const firedName = `tbrk_fired_${bid}`;
          ensureVar(
            firedName,
            VarType.Boolean,
            Variability.Discrete,
            Causality.Local,
            0,
            0,
            new NumericalInterval(0, 1),
          );
          const cond = arena.addBinaryExpr(
            BinOp.And,
            arena.addBinaryExpr(BinOp.Gte, arena.addNameExpr("t_sim"), arena.addRealLiteral(Math.max(0, to1))),
            arena.addUnaryExpr(UnaryOp.Not, arena.addNameExpr(firedName)),
          );
          const whenIdx = arena.addWhenEquation(cond);
          arena.addWhenBodyEquation(whenIdx, EqKind.Simple, arena.addNameExpr(outName), arena.addBoolLiteral(true));
          arena.addWhenBodyEquation(whenIdx, EqKind.Simple, arena.addNameExpr(firedName), arena.addBoolLiteral(true));
          whenComponentMap.set(whenIdx, b.componentId ?? b.id);
          whenCount++;
        }
        break;
      }
      default: {
        // Algebraic pass-through placeholder for unmodeled blocks
        if (b.inputs.length > 0) {
          arena.addEquation(EqKind.Simple, outE, in0);
        }
        break;
      }
    }
  }

  // 8. Lower Protection Relays
  for (const relay of netlist.protectionRelays ?? []) {
    const rid = sanitizeId(relay.id);
    const tripName = `relay_trip_${rid}`;
    ensureVar(tripName, VarType.Boolean, Variability.Discrete, Causality.Local, 0, 0, new NumericalInterval(0, 1));
    const monitoredVar = relay.monitoredBranch
      ? `i_br_${sanitizeId(relay.monitoredBranch)}`
      : `v_${sanitizeId(relay.monitoredBus)}`;
    if (varIdxByName.has(monitoredVar)) {
      const pickup = relay.pickupCurrentA ?? 1000.0;
      const cond = arena.addBinaryExpr(
        BinOp.And,
        arena.addBinaryExpr(BinOp.Gte, arena.addNameExpr(monitoredVar), arena.addRealLiteral(pickup)),
        arena.addUnaryExpr(UnaryOp.Not, arena.addNameExpr(tripName)),
      );
      const whenIdx = arena.addWhenEquation(cond);
      arena.addWhenBodyEquation(whenIdx, EqKind.Simple, arena.addNameExpr(tripName), arena.addBoolLiteral(true));
      whenComponentMap.set(whenIdx, relay.id);
      whenCount++;
    }
  }

  return {
    arena,
    stateVars,
    variableBounds,
    varIdxByName,
    whenComponentMap,
    summary: {
      varCount: arena.getVarCount(),
      eqCount: arena.getEqCount(),
      whenCount,
      stateVarCount: stateVars.size,
    },
  };
}

export interface ProtectionLockoutLoweringSpec {
  breakerId: string;
  enforceLockoutInterlock?: boolean | undefined;
  blocks?: readonly EmtControlBlock[] | undefined;
  relays?: readonly EmtProtectionRelay[] | undefined;
  branches?: readonly EmtBranch[] | undefined;
}

export interface LoweredTransitionSystemResult {
  transitionSystem: TransitionSystem;
  varMap: Map<string, number>;
  hasInterlock: boolean;
  driverIds: string[];
  relayIds: string[];
}

/**
 * Lowers breaker / protection relay / CSMF logic driving `spec.breakerId` into a real
 * multi-variable CNF `TransitionSystem` for unbounded `IC3Engine` safety verification.
 *
 * State variables:
 *   1: `locked_out`      (latched lockout state after trip / reclose exhaustion)
 *   2: `breaker_open`    (physical breaker open state)
 *   3: `reclose_cmd`     (active reclose/close coil command)
 *   4: `trip_cmd`        (active trip coil command)
 *   5: `reclose_used`    (auto-reclose shot expended)
 * Primed state variables: 6..10 (`locked_out'`, `breaker_open'`, `reclose_cmd'`, `trip_cmd'`, `reclose_used'`).
 * Auxiliary & Tseitin gate variables (>= 11): lowered CSMF gates, relays, and fault inputs.
 */
export function lowerProtectionLockoutToTransitionSystem(
  spec: ProtectionLockoutLoweringSpec,
): LoweredTransitionSystemResult {
  const varMap = new Map<string, number>([
    ["locked_out", 1],
    ["breaker_open", 2],
    ["reclose_cmd", 3],
    ["trip_cmd", 4],
    ["reclose_used", 5],
    ["locked_out'", 6],
    ["breaker_open'", 7],
    ["reclose_cmd'", 8],
    ["trip_cmd'", 9],
    ["reclose_used'", 10],
  ]);

  let nextAuxVar = 11;
  const allocVar = (name: string): number => {
    const existing = varMap.get(name);
    if (existing !== undefined) return existing;
    const id = nextAuxVar++;
    varMap.set(name, id);
    return id;
  };

  const transClauses: number[][] = [];
  const addIff = (y: number, x: number) => {
    transClauses.push([-y, x]);
    transClauses.push([y, -x]);
  };
  const addNot = (y: number, a: number) => {
    transClauses.push([-y, -a]);
    transClauses.push([y, a]);
  };
  const addAnd = (y: number, inputs: number[]) => {
    for (const a of inputs) transClauses.push([-y, a]);
    transClauses.push([y, ...inputs.map((a) => -a)]);
  };
  const addOr = (y: number, inputs: number[]) => {
    for (const a of inputs) transClauses.push([y, -a]);
    transClauses.push([-y, ...inputs]);
  };
  const addXor = (y: number, a: number, b: number) => {
    transClauses.push([-y, -a, -b]);
    transClauses.push([-y, a, b]);
    transClauses.push([y, -a, b]);
    transClauses.push([y, a, -b]);
  };

  const blocks = spec.blocks ?? [];
  const relays = (spec.relays ?? []).filter((r) => r.tripBreakerId === spec.breakerId);
  const byId = new Map<string, EmtControlBlock>();
  const drivers: EmtControlBlock[] = [];
  for (const b of blocks) {
    byId.set(b.id, b);
    if (b.actuator?.targetId === spec.breakerId) {
      drivers.push(b);
    }
  }

  // Lower CSMF gate network feeding breaker actuators via Tseitin CNF
  const gateVarCache = new Map<string, number>();
  const visiting = new Set<string>();
  const encodeBlockVar = (id: string): number => {
    const cached = gateVarCache.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) {
      const cyc = allocVar(`cyc_${id}`);
      gateVarCache.set(id, cyc);
      return cyc;
    }
    const blk = byId.get(id);
    if (!blk || blk.inputs.length === 0) {
      const inp = allocVar(`sig_${id}`);
      gateVarCache.set(id, inp);
      return inp;
    }

    visiting.add(id);
    const out = allocVar(`blk_${id}`);
    gateVarCache.set(id, out);
    const inVars = blk.inputs.map((inp) => encodeBlockVar(inp));
    visiting.delete(id);

    const gate = String(blk.params["op"] ?? blk.params["OP"] ?? blk.params["gate"] ?? blk.params["type"] ?? "")
      .trim()
      .toLowerCase();
    const kind = blk.kind.toLowerCase();

    if (gate === "not" || gate === "inv" || gate === "invert" || kind === "not") {
      addNot(out, inVars[0]!);
    } else if (gate === "and" && inVars.length >= 2) {
      addAnd(out, inVars);
    } else if (gate === "or" && inVars.length >= 2) {
      addOr(out, inVars);
    } else if (gate === "nand" && inVars.length >= 2) {
      const tmp = allocVar(`nand_inner_${id}`);
      addAnd(tmp, inVars);
      addNot(out, tmp);
    } else if (gate === "nor" && inVars.length >= 2) {
      const tmp = allocVar(`nor_inner_${id}`);
      addOr(tmp, inVars);
      addNot(out, tmp);
    } else if (gate === "xor" && inVars.length === 2) {
      addXor(out, inVars[0]!, inVars[1]!);
    } else if (
      kind === "gain" &&
      Number(blk.params["K"] ?? blk.params["k"] ?? blk.params["G"] ?? blk.params["gain"] ?? 1) < 0
    ) {
      addNot(out, inVars[0]!);
    } else if (inVars.length === 1) {
      addIff(out, inVars[0]!);
    } else {
      addOr(out, inVars);
    }
    return out;
  };

  // Detect structural interlock across CSMF drivers + flip-flops + relays
  let detectedInterlock = false;
  if (drivers.length >= 2) {
    for (let i = 0; i < drivers.length && !detectedInterlock; i++) {
      for (let j = i + 1; j < drivers.length && !detectedInterlock; j++) {
        const dA = drivers[i]!;
        const dB = drivers[j]!;
        const inA = dA.inputs[0];
        const inB = dB.inputs[0];
        const blkA = inA ? byId.get(inA) : undefined;
        const blkB = inB ? byId.get(inB) : undefined;
        const isNot = (b?: EmtControlBlock) =>
          b !== undefined &&
          (String(b.params["op"] ?? b.params["gate"] ?? "").toLowerCase() === "not" ||
            (b.kind === "gain" &&
              Number(b.params["K"] ?? b.params["k"] ?? b.params["G"] ?? b.params["gain"] ?? 1) < 0));
        if ((isNot(blkA) && blkA?.inputs[0] === inB) || (isNot(blkB) && blkB?.inputs[0] === inA)) {
          detectedInterlock = true;
        }
        // Check if either driver is an AND gate blocking reclose on trip/lockout via a NOT gate
        const hasAndNotInterlock = (drv: EmtControlBlock, peerInput: string | undefined) => {
          const gate = String(drv.params["op"] ?? drv.params["gate"] ?? "").toLowerCase();
          if (gate !== "and" && drv.kind !== "flip_flop") return false;
          return drv.inputs.some((inp) => {
            const sub = byId.get(inp);
            return isNot(sub) && (sub?.inputs[0] === peerInput || sub?.inputs[0]?.toLowerCase().includes("lock"));
          });
        };
        if (hasAndNotInterlock(dA, inB) || hasAndNotInterlock(dB, inA)) {
          detectedInterlock = true;
        }
      }
    }
  } else if (drivers.length === 1) {
    const drv = drivers[0]!;
    const gate = String(drv.params["op"] ?? drv.params["gate"] ?? "").toLowerCase();
    if (gate === "and" || drv.kind === "flip_flop" || drv.kind === "sequencer") {
      detectedInterlock = drv.inputs.some((inp) => {
        const sub = byId.get(inp);
        return sub !== undefined && String(sub.params["op"] ?? sub.params["gate"] ?? "").toLowerCase() === "not";
      });
    }
  }

  // Also inspect tbreakn reclose timing inversion on matching branch/block
  const hasBadTbreakn = blocks.some(
    (b) =>
      b.kind === "tbreakn" &&
      (b.actuator?.targetId === spec.breakerId || b.id === spec.breakerId) &&
      Math.trunc(Number(b.params["NUMS"] ?? 1)) >= 2 &&
      Number(b.params["TO2"] ?? 0) <= Number(b.params["TO1"] ?? 0),
  );

  const hasInterlock =
    spec.enforceLockoutInterlock !== undefined
      ? spec.enforceLockoutInterlock && !hasBadTbreakn
      : detectedInterlock && !hasBadTbreakn;

  // Encode lowered driver outputs & relay trip inputs
  const tripInputVars: number[] = [];
  const recloseInputVars: number[] = [];

  for (const r of relays) {
    tripInputVars.push(allocVar(`relay_${r.id}`));
  }
  for (const d of drivers) {
    const dVar = encodeBlockVar(d.id);
    const idLow = d.id.toLowerCase();
    if (idLow.includes("close") || idLow.includes("reclose")) {
      recloseInputVars.push(dVar);
    } else if (idLow.includes("trip") || idLow.includes("open") || idLow.includes("lock")) {
      tripInputVars.push(dVar);
    } else {
      // Unclassified driver can actuate either side unless paired; split conservatively
      if (tripInputVars.length === 0) tripInputVars.push(dVar);
      else recloseInputVars.push(dVar);
    }
  }

  const tripReqVar = allocVar("trip_req");
  if (tripInputVars.length === 0) {
    const faultTrip = allocVar("fault_trip_in");
    addIff(tripReqVar, faultTrip);
  } else if (tripInputVars.length === 1) {
    addIff(tripReqVar, tripInputVars[0]!);
  } else {
    addOr(tripReqVar, tripInputVars);
  }

  const recloseReqVar = allocVar("reclose_req");
  if (recloseInputVars.length === 0) {
    const recTrigger = allocVar("reclose_trigger_in");
    addIff(recloseReqVar, recTrigger);
  } else if (recloseInputVars.length === 1) {
    addIff(recloseReqVar, recloseInputVars[0]!);
  } else {
    addOr(recloseReqVar, recloseInputVars);
  }

  // State transition relations:
  // V  = [1:locked_out, 2:breaker_open, 3:reclose_cmd, 4:trip_cmd, 5:reclose_used]
  // V' = [6:locked_out', 7:breaker_open', 8:reclose_cmd', 9:trip_cmd', 10:reclose_used']
  const LOCKED = 1;
  const OPEN = 2;
  const RECLOSE = 3;
  const TRIP = 4;
  const REC_USED = 5;

  const LOCKED_P = 6;
  const OPEN_P = 7;
  const RECLOSE_P = 8;
  const TRIP_P = 9;
  const REC_USED_P = 10;

  // 1. trip_cmd' <=> tripReqVar
  addIff(TRIP_P, tripReqVar);

  // 2. reclose_used' <=> reclose_used | reclose_cmd
  addOr(REC_USED_P, [REC_USED, RECLOSE]);

  // 3. locked_out' <=> locked_out | trip_cmd' | (reclose_used & tripReqVar)
  const tripAfterRec = allocVar("trip_after_reclose");
  addAnd(tripAfterRec, [REC_USED, tripReqVar]);
  addOr(LOCKED_P, [LOCKED, TRIP_P, tripAfterRec]);

  // 4. reclose_cmd' depends on whether lockout interlock is enforced in lowered logic
  if (hasInterlock) {
    // Interlocked: reclose_cmd' <=> recloseReqVar & ~locked_out & ~locked_out' & ~trip_cmd'
    const notLocked = allocVar("not_locked");
    const notLockedP = allocVar("not_locked_p");
    const notTripP = allocVar("not_trip_p");
    addNot(notLocked, LOCKED);
    addNot(notLockedP, LOCKED_P);
    addNot(notTripP, TRIP_P);
    addAnd(RECLOSE_P, [recloseReqVar, notLocked, notLockedP, notTripP]);
  } else {
    // Uninterlocked: reclose_cmd' <=> recloseReqVar (can fire even when locked_out == true!)
    addIff(RECLOSE_P, recloseReqVar);
  }

  // 5. breaker_open' <=> trip_cmd' | (breaker_open & ~reclose_cmd')
  const notRecloseP = allocVar("not_reclose_p");
  const stayOpen = allocVar("stay_open");
  addNot(notRecloseP, RECLOSE_P);
  addAnd(stayOpen, [OPEN, notRecloseP]);
  addOr(OPEN_P, [TRIP_P, stayOpen]);

  const ts: TransitionSystem = {
    stateVars: [LOCKED, OPEN, RECLOSE, TRIP, REC_USED],
    nextStateVars: [LOCKED_P, OPEN_P, RECLOSE_P, TRIP_P, REC_USED_P],
    initClauses: [[-LOCKED], [-OPEN], [-RECLOSE], [-TRIP], [-REC_USED]],
    transClauses,
    // Safety invariants:
    //   1) ~locked_out | ~reclose_cmd   (never reclose while locked out)
    //   2) ~trip_cmd   | ~reclose_cmd   (never assert trip and reclose simultaneously)
    propClauses: [
      [-LOCKED, -RECLOSE],
      [-TRIP, -RECLOSE],
    ],
  };

  return {
    transitionSystem: ts,
    varMap,
    hasInterlock,
    driverIds: drivers.map((d) => d.id),
    relayIds: relays.map((r) => r.id),
  };
}
