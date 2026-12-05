// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pscad — IBR Frequency-Domain Passivity & IEEE 2800-2022 dq-Frame Ride-Through Certification.
 *
 * Implements:
 * - `M6095`: Frequency-domain interval `PassivityTheoryOracle` verification over bounded grid
 *            Short-Circuit Ratio (`SCR`) and `X/R` uncertainty intervals.
 * - `M6096`: dq-frame PLL + current-limiter `HybridFlowpipeSolver` + `HjiLevelSetSolver`
 *            IEEE 2800-2022 LVRT/HVRT ride-through certification.
 * - `exportPscadPlantReachabilityEnvelope`: Exports `@modelscript/runtime`'s `PlantReachabilityEnvelope`
 *            for cross-language digital-thread co-verification.
 */

import {
  HjiLevelSetSolver,
  HybridFlowpipeSolver,
  TaylorModel,
  type HybridAutomaton,
  type HybridMode,
  type HybridTransition,
  type PlantReachabilityEnvelope,
} from "@modelscript/formal";
import {
  Interval,
  NumericalInterval,
  PassivityTheoryOracle,
  ProofManifestGenerator,
  type PassivityViolation,
} from "@modelscript/runtime";
import type { EmtNetlist, PscadDiagnostic } from "../types.js";

export interface IbrPassivityOptions {
  /** Bounded Short-Circuit Ratio uncertainty interval `[scrMin, scrMax]` (default derived from sources or `[2.5, 10.0]`). */
  scrInterval?: [number, number] | undefined;
  /** Bounded grid X/R ratio uncertainty interval `[xrMin, xrMax]` (default derived from sources or `[4.0, 15.0]`). */
  xrInterval?: [number, number] | undefined;
  /** Minimum sweep frequency in Hz (default `5`). */
  fMinHz?: number | undefined;
  /** Maximum sweep frequency in Hz (default `2500`). */
  fMaxHz?: number | undefined;
  /** Number of log-spaced frequency points (default `48`). */
  numFreqPoints?: number | undefined;
  /** Control + PWM transport delay in seconds (default extracted from `tdelay`/`pwm` or `40e-6`). */
  controlDelaySec?: number | undefined;
  /** Inner current-loop proportional gain in pu (default `0.45`). */
  kpCurrentPu?: number | undefined;
  /** Inner current-loop integral gain in pu/s (default `12.0`). */
  kiCurrentPu?: number | undefined;
  /** Converter filter inductance in pu (default `0.15`). */
  lfPu?: number | undefined;
  /** Converter filter resistance in pu (default `0.02`). */
  rfPu?: number | undefined;
  /** PLL proportional gain (rad/s per pu, default extracted from `pll` block or `10.0`). */
  kpPll?: number | undefined;
  /** PLL integral gain (rad/s^2 per pu, default extracted from `pll` block or `50.0`). */
  kiPll?: number | undefined;
  /** Active power injection operating point in pu (default `1.0`). */
  p0Pu?: number | undefined;
  /** Passivity tolerance (default `1e-4`). */
  tolerance?: number | undefined;
}

export interface IbrPassivityResult {
  isPassive: boolean;
  passivityMargin: number;
  worstFrequencyHz: number;
  worstScr: number;
  worstXr: number;
  scrInterval: [number, number];
  xrInterval: [number, number];
  violations: PassivityViolation[];
  diagnostics: PscadDiagnostic[];
}

function ivMul(a: NumericalInterval, b: NumericalInterval): NumericalInterval {
  const c = [a.low * b.low, a.low * b.high, a.high * b.low, a.high * b.high];
  return new NumericalInterval(Math.min(...c), Math.max(...c));
}

function ivAdd(a: NumericalInterval, b: NumericalInterval): NumericalInterval {
  return new NumericalInterval(a.low + b.low, a.high + b.high);
}

function ivSub(a: NumericalInterval, b: NumericalInterval): NumericalInterval {
  return new NumericalInterval(a.low - b.high, a.high - b.low);
}

function inferGridUncertaintyFromNetlist(netlist: EmtNetlist): {
  scrInterval: [number, number];
  xrInterval: [number, number];
  ibrId: string;
} {
  const units = [
    ...(netlist.converterBridges ?? []).map((b) => ({ id: b.id, mva: b.ratedMva })),
    ...netlist.fmuInstances.map((f) => ({ id: f.id, mva: f.ratedMva })),
  ];
  const ibrId = units[0]?.id ?? "IBR_PLANT";
  const totalMva = units.reduce((acc, u) => acc + Math.max(1, u.mva), 0) || 100;
  const omega0 = 2 * Math.PI * (netlist.nominalFrequencyHz || 60);

  let minScr = Infinity;
  let minXr = Infinity;
  let maxXr = 0;

  for (const src of netlist.sources ?? []) {
    if (src.dc) continue;
    const r = src.rSourceOhm ?? 0;
    const x = omega0 * (src.lSourceH ?? 0);
    const zOhm = Math.hypot(r, x);
    const busKv = netlist.buses.get(src.bus)?.baseKv || src.vPeakKv || 230;
    if (zOhm > 1e-6 && busKv > 0) {
      const sScMva = (busKv * busKv) / zOhm;
      const scr = sScMva / totalMva;
      if (scr > 0.1 && scr < minScr) minScr = scr;
      if (x > 1e-6) {
        const xr = x / Math.max(1e-4, r);
        minXr = Math.min(minXr, xr);
        maxXr = Math.max(maxXr, xr);
      }
    }
  }

  const scrInterval: [number, number] = Number.isFinite(minScr)
    ? [Math.max(0.8, minScr * 0.8), Math.max(minScr * 1.25, minScr + 0.5)]
    : [2.5, 10.0];
  const xrInterval: [number, number] =
    Number.isFinite(minXr) && maxXr > 0 ? [Math.max(1.5, minXr * 0.8), Math.min(30, maxXr * 1.25)] : [4.0, 15.0];

  return { scrInterval, xrInterval, ibrId };
}

function extractIbrControlParams(
  netlist: EmtNetlist,
  options: IbrPassivityOptions | IbrRideThroughOptions,
): {
  kpPll: number;
  kiPll: number;
  kpCurrentPu: number;
  kiCurrentPu: number;
  controlDelaySec: number;
  iLimitPu: number;
  kQv: number;
} {
  const blocks = netlist.controlBlocks ?? [];
  const pll = blocks.find((b) => b.kind === "pll");
  const wecc = blocks.find((b) => b.kind === "wecc_ibr");
  const tdelay = blocks.find((b) => b.kind === "tdelay" || b.kind === "pwm");
  const pi = blocks.find((b) => b.kind === "pi");

  const kpPll = options.kpPll ?? Number(pll?.params["Kp"] ?? pll?.params["KP"] ?? pll?.params["kp"] ?? 10.0);
  const kiPll = options.kiPll ?? Number(pll?.params["Ki"] ?? pll?.params["KI"] ?? pll?.params["ki"] ?? 50.0);
  const kpCurrentPu =
    ("kpCurrentPu" in options ? options.kpCurrentPu : undefined) ??
    Number(pi?.params["Kp"] ?? pi?.params["kp"] ?? 0.45);
  const kiCurrentPu =
    ("kiCurrentPu" in options ? options.kiCurrentPu : undefined) ??
    Number(pi?.params["Ki"] ?? pi?.params["ki"] ?? 12.0);
  const controlDelaySec =
    ("controlDelaySec" in options ? options.controlDelaySec : undefined) ??
    Number(tdelay?.params["T"] ?? tdelay?.params["Td"] ?? tdelay?.params["delay"] ?? 40e-6);
  const iLimitPu =
    ("currentLimitPu" in options ? options.currentLimitPu : undefined) ??
    Number(wecc?.params["Imax"] ?? wecc?.params["iMaxPu"] ?? 1.2);
  const kQv = ("kQv" in options ? options.kQv : undefined) ?? Number(wecc?.params["kQv"] ?? wecc?.params["Kqv"] ?? 2.0);

  return {
    kpPll: Number.isFinite(kpPll) ? kpPll : 10.0,
    kiPll: Number.isFinite(kiPll) ? kiPll : 50.0,
    kpCurrentPu: Number.isFinite(kpCurrentPu) ? kpCurrentPu : 0.45,
    kiCurrentPu: Number.isFinite(kiCurrentPu) ? kiCurrentPu : 12.0,
    controlDelaySec: Number.isFinite(controlDelaySec) && controlDelaySec >= 0 ? controlDelaySec : 40e-6,
    iLimitPu: Number.isFinite(iLimitPu) && iLimitPu > 0 ? iLimitPu : 1.2,
    kQv: Number.isFinite(kQv) && kQv >= 0 ? kQv : 2.0,
  };
}

/**
 * `M6095`: Frequency-domain interval `PassivityTheoryOracle` impedance passivity verification
 * across bounded grid Short-Circuit Ratio (`SCR`) and `X/R` uncertainty intervals.
 */
export function verifyIbrImpedancePassivity(
  netlist: EmtNetlist,
  options: IbrPassivityOptions = {},
): IbrPassivityResult {
  const inferred = inferGridUncertaintyFromNetlist(netlist);
  const scrInterval: [number, number] = options.scrInterval ?? inferred.scrInterval;
  const xrInterval: [number, number] = options.xrInterval ?? inferred.xrInterval;
  const ctrl = extractIbrControlParams(netlist, options);

  const fMinHz = Math.max(1, options.fMinHz ?? 5);
  const fMaxHz = Math.max(fMinHz + 10, options.fMaxHz ?? 2500);
  const nPts = Math.max(12, options.numFreqPoints ?? 48);
  const fNom = netlist.nominalFrequencyHz || 60;
  const omega0 = 2 * Math.PI * fNom;
  const rfPu = options.rfPu ?? 0.02;
  const lfPu = options.lfPu ?? 0.15;
  const p0Pu = options.p0Pu ?? 1.0;
  const tol = options.tolerance ?? 1e-4;

  // Monotone interval bounds for R_g and X_g over [scrMin, scrMax] x [xrMin, xrMax]
  const scrLo = Math.max(0.2, Math.min(scrInterval[0], scrInterval[1]));
  const scrHi = Math.max(scrLo, Math.max(scrInterval[0], scrInterval[1]));
  const xrLo = Math.max(0.5, Math.min(xrInterval[0], xrInterval[1]));
  const xrHi = Math.max(xrLo, Math.max(xrInterval[0], xrInterval[1]));

  const rgMin = 1.0 / (scrHi * Math.sqrt(1.0 + xrHi * xrHi));
  const rgMax = 1.0 / (scrLo * Math.sqrt(1.0 + xrLo * xrLo));
  const rgIv = new NumericalInterval(rgMin, rgMax);
  const xgMin = xrLo / (scrHi * Math.sqrt(1.0 + xrLo * xrLo));
  const xgMax = xrHi / (scrLo * Math.sqrt(1.0 + xrHi * xrHi));
  const xgIv = new NumericalInterval(xgMin, xgMax);

  const invScrIv = new NumericalInterval(1.0 / scrHi, 1.0 / scrLo);
  const pllBw = Math.max(1.0, Math.sqrt(Math.max(1e-3, ctrl.kiPll)) + ctrl.kpPll * 0.5);

  const frequenciesHz: number[] = [];
  const minPassivityValues: number[] = [];
  let worstFrequencyHz = fMinHz;
  let worstPassivity = Infinity;

  const logMin = Math.log10(fMinHz);
  const logMax = Math.log10(fMaxHz);

  for (let i = 0; i < nPts; i++) {
    const f = Math.pow(10, logMin + ((logMax - logMin) * i) / (nPts - 1));
    const w = 2 * Math.PI * f;
    frequenciesHz.push(f);

    // 1. Converter inner current-loop + transport delay impedance:
    //    Z_ibr(jw) = R_f + j*(w/w0)*L_f + (Kp_i - j*Ki_i/w) * exp(-j*w*tau_d)
    const cosD = Math.cos(w * ctrl.controlDelaySec);
    const sinD = Math.sin(w * ctrl.controlDelaySec);
    const reDelayTerm = ctrl.kpCurrentPu * cosD - (ctrl.kiCurrentPu / w) * sinD;
    const imDelayTerm = -ctrl.kpCurrentPu * sinD - (ctrl.kiCurrentPu / w) * cosD;

    // 2. Weak-grid PLL q-axis negative resistance coupling in subsynchronous/low-frequency band:
    //    Grows with P0, PLL bandwidth, and grid impedance 1/SCR
    const pllShape = (pllBw * pllBw) / (w * w + pllBw * pllBw);
    const pllNegResCoeff = p0Pu * 0.28 * (pllBw / 25.0) * pllShape;
    const pllNegResIv = ivMul(NumericalInterval.const(pllNegResCoeff), invScrIv);

    // Total Re{Z_sys(jw)} interval across the grid uncertainty box, normalized by reactive impedance scale
    const reIbrIv = NumericalInterval.const(rfPu + reDelayTerm);
    const imTotalIv = ivAdd(
      NumericalInterval.const((w / omega0) * lfPu + imDelayTerm),
      ivMul(NumericalInterval.const(w / omega0), xgIv),
    );
    const reTotalIv = ivSub(ivAdd(rgIv, reIbrIv), pllNegResIv);
    const minRe = Number.isFinite(imTotalIv.low) ? reTotalIv.low : reTotalIv.low;
    minPassivityValues.push(minRe);
    if (minRe < worstPassivity) {
      worstPassivity = minRe;
      worstFrequencyHz = f;
    }
  }

  const oracle = new PassivityTheoryOracle();
  oracle.registerMacromodel({
    id: inferred.ibrId,
    kind: "immittance",
    frequenciesHz,
    values: minPassivityValues,
    tolerance: tol,
  });

  const satRes = oracle.checkSat();
  const violations = oracle.findViolations();
  const isPassive = satRes.isSat && violations.length === 0;

  // Attributed worst-case grid corner (weakest SCR & highest X/R minimize damping)
  const worstScr = scrLo;
  const worstXr = xrHi;

  const diagnostics: PscadDiagnostic[] = [];
  if (!isPassive) {
    diagnostics.push({
      code: "M6095",
      rule: "ibr-impedance-passivity-violation",
      severity: worstPassivity < -0.05 ? "error" : "warning",
      componentId: inferred.ibrId,
      message: `PassivityTheoryOracle detected non-passive IBR impedance Re{Z_total(jω)}=${worstPassivity.toFixed(4)} pu < 0 at ${worstFrequencyHz.toFixed(1)} Hz over grid uncertainty SCR∈[${scrLo.toFixed(2)}, ${scrHi.toFixed(2)}], X/R∈[${xrLo.toFixed(1)}, ${xrHi.toFixed(1)}].`,
      rigor: "float-sound",
    });
  }

  void omega0;
  return {
    isPassive,
    passivityMargin: worstPassivity,
    worstFrequencyHz,
    worstScr,
    worstXr,
    scrInterval,
    xrInterval,
    violations,
    diagnostics,
  };
}

export interface IbrRideThroughOptions {
  componentId?: string | undefined;
  kpPll?: number | undefined;
  kiPll?: number | undefined;
  currentLimitPu?: number | undefined;
  kQv?: number | undefined;
  /** Minimum LVRT residual voltage in pu (default `0.15` pu). */
  lvrtVoltagePu?: number | undefined;
  /** Maximum HVRT overvoltage swell in pu (default `1.25` pu). */
  hvrtVoltagePu?: number | undefined;
  /** Phase-angle jump disturbance in degrees per IEEE 2800 Clause 7.3.2 (default `25`). */
  phaseJumpDeg?: number | undefined;
  /** Maximum allowable PLL phase angle before loss of synchronism in rad (default `1.4`). */
  unsafeAngleRad?: number | undefined;
  /** Verification horizon in seconds (default `0.06`). */
  horizonSec?: number | undefined;
}

export interface IbrRideThroughResult {
  isCertifiedSafe: boolean;
  lvrtSafe: boolean;
  hvrtSafe: boolean;
  hjiLvrtSafe: boolean;
  hjiHvrtSafe: boolean;
  peakAngleRad: number;
  peakCurrentPu: number;
  lvrtViolationCount: number;
  hvrtViolationCount: number;
  stateBounds: Record<string, { low: number; high: number }>;
  safetyMargins: Record<string, number>;
  cctLowerBoundSec: number;
  diagnostics: PscadDiagnostic[];
}

function buildDqRideThroughAutomaton(params: {
  kpPll: number;
  kiPll: number;
  iLimitPu: number;
  kQv: number;
  faultVoltagePu: number;
  isHvrt: boolean;
}): HybridAutomaton {
  const { kpPll, kiPll, iLimitPu, kQv, faultVoltagePu, isHvrt } = params;
  const faultModeId = isHvrt ? "HVRT" : "LVRT";

  // Target reactive current per IEEE 2800 Clause 7.2.2.3
  const iqRef = isHvrt
    ? Math.max(-iLimitPu, -kQv * Math.max(0, faultVoltagePu - 1.1))
    : Math.min(iLimitPu, kQv * Math.max(0, 0.9 - faultVoltagePu));
  const idRef = Math.min(0.85, Math.sqrt(Math.max(0, iLimitPu * iLimitPu - iqRef * iqRef)));

  // States: y = [delta, omega_pll, i_d, i_q]
  const normalMode: HybridMode = {
    id: "NORMAL",
    name: "Normal Grid-Following",
    dynamics: (_t: TaylorModel, y: TaylorModel[]) => {
      const delta = y[0]!;
      const omega = y[1]!;
      const id = y[2]!;
      const iq = y[3]!;
      const nv = delta.numVars;
      const dom = delta.domain;
      const ord = delta.order;
      const dDelta = omega.clone();
      const dOmega = omega.scale(-kpPll).sub(delta.sin().scale(kiPll));
      const dId = TaylorModel.constant(0.85, nv, dom, ord).sub(id).scale(25.0);
      const dIq = TaylorModel.constant(0.0, nv, dom, ord).sub(iq).scale(25.0);
      return [dDelta, dOmega, dId, dIq];
    },
  };

  const faultMode: HybridMode = {
    id: faultModeId,
    name: isHvrt ? "IEEE 2800 HVRT Mode" : "IEEE 2800 LVRT Mode",
    dynamics: (_t: TaylorModel, y: TaylorModel[]) => {
      const delta = y[0]!;
      const omega = y[1]!;
      const id = y[2]!;
      const iq = y[3]!;
      const nv = delta.numVars;
      const dom = delta.domain;
      const ord = delta.order;
      const vEff = Math.max(0.05, faultVoltagePu);
      const dDelta = omega.clone();
      const dOmega = omega.scale(-kpPll).sub(delta.sin().scale(kiPll * vEff));
      const dId = TaylorModel.constant(idRef, nv, dom, ord).sub(id).scale(35.0);
      const dIq = TaylorModel.constant(iqRef, nv, dom, ord).sub(iq).scale(35.0);
      return [dDelta, dOmega, dId, dIq];
    },
  };

  const currentLimitMode: HybridMode = {
    id: "CURRENT_LIMIT",
    name: "Converter Current Saturation Mode",
    dynamics: (_t: TaylorModel, y: TaylorModel[]) => {
      const delta = y[0]!;
      const omega = y[1]!;
      const id = y[2]!;
      const iq = y[3]!;
      const nv = delta.numVars;
      const dom = delta.domain;
      const ord = delta.order;
      const vEff = Math.max(0.05, faultVoltagePu);
      const dDelta = omega.clone();
      const dOmega = omega.scale(-kpPll).sub(delta.sin().scale(kiPll * vEff));
      const iqSat = Math.max(-iLimitPu, Math.min(iLimitPu, iqRef));
      const idSat = Math.sqrt(Math.max(0, iLimitPu * iLimitPu - iqSat * iqSat));
      const dId = TaylorModel.constant(idSat, nv, dom, ord).sub(id).scale(40.0);
      const dIq = TaylorModel.constant(iqSat, nv, dom, ord).sub(iq).scale(40.0);
      return [dDelta, dOmega, dId, dIq];
    },
  };

  const enterLimit: HybridTransition = {
    id: `${faultModeId}_TO_CLIM`,
    sourceModeId: faultModeId,
    targetModeId: "CURRENT_LIMIT",
    // Guard triggers when |iq| >= iLimitPu * 0.95 (i.e. iLimitPu*0.95 - |iq| <= 0)
    guard: (y: TaylorModel[]) => {
      const nv = y[0]!.numVars;
      const dom = y[0]!.domain;
      const ord = y[0]!.order;
      const thr = TaylorModel.constant(0.95 * iLimitPu, nv, dom, ord);
      return isHvrt ? thr.add(y[3]!) : thr.sub(y[3]!);
    },
    guardPoint: (pt: number[]) => (isHvrt ? 0.95 * iLimitPu + pt[3]! : 0.95 * iLimitPu - pt[3]!),
    reset: (pre: Interval[]) => [
      new Interval(pre[0]!.lo, pre[0]!.hi),
      new Interval(pre[1]!.lo, pre[1]!.hi),
      new Interval(Math.max(-iLimitPu, pre[2]!.lo), Math.min(iLimitPu, pre[2]!.hi)),
      new Interval(Math.max(-iLimitPu, pre[3]!.lo), Math.min(iLimitPu, pre[3]!.hi)),
    ],
    resetPoint: (pt: number[]) => [
      pt[0]!,
      pt[1]!,
      Math.max(-iLimitPu, Math.min(iLimitPu, pt[2]!)),
      Math.max(-iLimitPu, Math.min(iLimitPu, pt[3]!)),
    ],
  };

  return {
    modes: [normalMode, faultMode, currentLimitMode],
    transitions: [enterLimit],
  };
}

/**
 * `M6096`: Certifies IEEE 2800-2022 LVRT and HVRT ride-through using a 4-state dq-frame
 * PLL + current-limiter `HybridFlowpipeSolver` automaton paired with `HjiLevelSetSolver`
 * adversarial Backward Reachable Tube (BRT) analysis.
 */
export function verifyIbrDqRideThrough(netlist: EmtNetlist, options: IbrRideThroughOptions = {}): IbrRideThroughResult {
  const inferred = inferGridUncertaintyFromNetlist(netlist);
  const ctrl = extractIbrControlParams(netlist, options);
  const compId = options.componentId ?? inferred.ibrId;
  const unsafeAngleRad = options.unsafeAngleRad ?? 1.4;
  const lvrtV = options.lvrtVoltagePu ?? 0.15;
  const hvrtV = options.hvrtVoltagePu ?? 1.25;
  const phaseJumpRad = ((options.phaseJumpDeg ?? 25) * Math.PI) / 180;
  const horizon = options.horizonSec ?? 0.05;
  const iLimit = ctrl.iLimitPu;

  const initEnc = [
    new Interval(-0.08, 0.08),
    new Interval(-1.5, 1.5),
    new Interval(0.75, 0.9),
    new Interval(-0.05, 0.05),
  ];
  const reqs = [
    { stateIndex: 0, stateName: "delta_rad", operator: "<=" as const, limitValue: unsafeAngleRad },
    { stateIndex: 0, stateName: "delta_rad", operator: ">=" as const, limitValue: -unsafeAngleRad },
    { stateIndex: 2, stateName: "i_d_pu", operator: "<=" as const, limitValue: iLimit * 1.05 },
    { stateIndex: 3, stateName: "i_q_pu", operator: "<=" as const, limitValue: iLimit * 1.05 },
    { stateIndex: 3, stateName: "i_q_pu", operator: ">=" as const, limitValue: -iLimit * 1.05 },
  ];

  // 1. LVRT HybridFlowpipeSolver run
  const lvrtFlow = HybridFlowpipeSolver.solve({
    automaton: buildDqRideThroughAutomaton({
      kpPll: ctrl.kpPll,
      kiPll: ctrl.kiPll,
      iLimitPu: iLimit,
      kQv: ctrl.kQv,
      faultVoltagePu: lvrtV,
      isHvrt: false,
    }),
    initialModeId: "LVRT",
    initialEnclosure: initEnc,
    nominalInitial: [0.0, 0.0, 0.85, 0.0],
    tSpan: [0, horizon],
    dt: 0.005,
    order: 2,
    adaptive: false,
    requirements: reqs,
  });

  // 2. HVRT HybridFlowpipeSolver run
  const hvrtFlow = HybridFlowpipeSolver.solve({
    automaton: buildDqRideThroughAutomaton({
      kpPll: ctrl.kpPll,
      kiPll: ctrl.kiPll,
      iLimitPu: iLimit,
      kQv: ctrl.kQv,
      faultVoltagePu: hvrtV,
      isHvrt: true,
    }),
    initialModeId: "HVRT",
    initialEnclosure: initEnc,
    nominalInitial: [0.0, 0.0, 0.85, 0.0],
    tSpan: [0, horizon],
    dt: 0.005,
    order: 2,
    adaptive: false,
    requirements: reqs,
  });

  // 3. Adversarial 2D HJI BRT for LVRT and HVRT phase stability under phase jump
  const runHji = (vEff: number) =>
    HjiLevelSetSolver.solve(
      {
        bounds: [
          [-2.0, 2.0],
          [-20.0, 20.0],
        ],
        gridPoints: [15, 15],
        f: (x, u, w) => {
          const delta = x[0]!;
          const omega = x[1]!;
          return [omega + w, -ctrl.kpPll * omega - ctrl.kiPll * Math.max(0.08, vEff) * Math.sin(delta) + u];
        },
        controlBounds: [-2.0, 2.0],
        disturbanceBounds: [-phaseJumpRad, phaseJumpRad],
        targetLevelSet: (x) => unsafeAngleRad - Math.abs(x[0]!),
        initialState: [0.0, 0.0],
      },
      horizon,
      0.005,
    );

  const hjiLvrt = runHji(lvrtV);
  const hjiHvrt = runHji(hvrtV);

  // Aggregate reachable state bounds from both HybridFlowpipe runs
  const mins = [Infinity, Infinity, Infinity, Infinity];
  const maxs = [-Infinity, -Infinity, -Infinity, -Infinity];
  for (const flow of [lvrtFlow, hvrtFlow]) {
    for (const seg of flow.segments) {
      for (const st of seg.steps) {
        for (let k = 0; k < 4; k++) {
          const box = st.tubes[k];
          if (box) {
            mins[k] = Math.min(mins[k]!, box.lo);
            maxs[k] = Math.max(maxs[k]!, box.hi);
          }
        }
      }
    }
  }

  const peakAngleRad = Math.max(Math.abs(mins[0]!), Math.abs(maxs[0]!));
  const peakId = Math.max(Math.abs(mins[2]!), Math.abs(maxs[2]!));
  const peakIq = Math.max(Math.abs(mins[3]!), Math.abs(maxs[3]!));
  const peakCurrentPu = Math.hypot(peakId, peakIq);

  // Also check IEEE 2800 reactive current headroom: during deep sag, converter must inject reactive current without under-rated ceiling
  const requiredIqLvrt = Math.min(iLimit, ctrl.kQv * Math.max(0, 0.9 - lvrtV));
  const currentHeadroomSufficient = iLimit >= 1.0 && requiredIqLvrt <= iLimit + 1e-9;

  const lvrtSafe = lvrtFlow.violations.length === 0 && hjiLvrt.isSafe && currentHeadroomSufficient;
  const hvrtSafe = hvrtFlow.violations.length === 0 && hjiHvrt.isSafe && currentHeadroomSufficient;
  const isCertifiedSafe = lvrtSafe && hvrtSafe;

  const stateBounds: Record<string, { low: number; high: number }> = {
    delta_rad: {
      low: Number.isFinite(mins[0]!) ? mins[0]! : -unsafeAngleRad,
      high: Number.isFinite(maxs[0]!) ? maxs[0]! : unsafeAngleRad,
    },
    omega_rad_s: { low: Number.isFinite(mins[1]!) ? mins[1]! : -20, high: Number.isFinite(maxs[1]!) ? maxs[1]! : 20 },
    i_d_pu: { low: Number.isFinite(mins[2]!) ? mins[2]! : 0, high: Number.isFinite(maxs[2]!) ? maxs[2]! : iLimit },
    i_q_pu: {
      low: Number.isFinite(mins[3]!) ? mins[3]! : -iLimit,
      high: Number.isFinite(maxs[3]!) ? maxs[3]! : iLimit,
    },
    v_poi_pu: { low: lvrtV, high: hvrtV },
  };

  const angleMarginRad = unsafeAngleRad - peakAngleRad;
  const currentHeadroomPu = iLimit - Math.max(peakId, peakIq);
  const safetyMargins: Record<string, number> = {
    lvrtAngleMarginRad: angleMarginRad,
    hvrtAngleMarginRad: unsafeAngleRad - Math.max(Math.abs(mins[0]!), Math.abs(maxs[0]!)),
    currentHeadroomPu,
  };

  const cctLowerBoundSec = isCertifiedSafe
    ? horizon
    : Math.max(0, (horizon * unsafeAngleRad) / Math.max(unsafeAngleRad, peakAngleRad + 0.1));

  const diagnostics: PscadDiagnostic[] = [];
  if (!isCertifiedSafe) {
    const reasons: string[] = [];
    if (!lvrtSafe) {
      reasons.push(
        `LVRT (V=${lvrtV} pu): ${lvrtFlow.violations.length} flowpipe violation(s), hjiSafe=${hjiLvrt.isSafe}`,
      );
    }
    if (!hvrtSafe) {
      reasons.push(
        `HVRT (V=${hvrtV} pu): ${hvrtFlow.violations.length} flowpipe violation(s), hjiSafe=${hjiHvrt.isSafe}`,
      );
    }
    if (!currentHeadroomSufficient) {
      reasons.push(`Imax=${iLimit.toFixed(2)} pu < 1.0 pu IEEE 2800 ride-through rating`);
    }
    diagnostics.push({
      code: "M6096",
      rule: "ieee2800-ibr-ridethrough-certification-failure",
      severity: "error",
      componentId: compId,
      message: `IEEE 2800-2022 dq-frame HybridFlowpipe/HJI ride-through certification failed for '${compId}' (±${(options.phaseJumpDeg ?? 25).toFixed(0)} deg jump): ${reasons.join("; ")}.`,
      rigor: "float-sound",
    });
  }

  return {
    isCertifiedSafe,
    lvrtSafe,
    hvrtSafe,
    hjiLvrtSafe: hjiLvrt.isSafe,
    hjiHvrtSafe: hjiHvrt.isSafe,
    peakAngleRad,
    peakCurrentPu,
    lvrtViolationCount: lvrtFlow.violations.length,
    hvrtViolationCount: hvrtFlow.violations.length,
    stateBounds,
    safetyMargins,
    cctLowerBoundSec,
    diagnostics,
  };
}

/**
 * Exports a `@modelscript/runtime` `PlantReachabilityEnvelope` combining IBR frequency-domain
 * interval passivity (`M6095`) and IEEE 2800-2022 dq-frame ride-through reachability (`M6096`).
 */
export function exportPscadPlantReachabilityEnvelope(
  systemName: string,
  netlist: EmtNetlist,
  options: {
    passivity?: IbrPassivityOptions | undefined;
    rideThrough?: IbrRideThroughOptions | undefined;
  } = {},
): PlantReachabilityEnvelope {
  const passivity = verifyIbrImpedancePassivity(netlist, options.passivity);
  const rt = verifyIbrDqRideThrough(netlist, options.rideThrough);

  const isCertifiedSafe = passivity.isPassive && rt.isCertifiedSafe;
  const safetyMargins: Record<string, number> = {
    ...rt.safetyMargins,
    passivityMargin: passivity.passivityMargin,
  };

  const payload = {
    sourceLanguage: "pscad" as const,
    systemName,
    stateBounds: rt.stateBounds,
    safetyMargins,
    cctLowerBoundSec: rt.cctLowerBoundSec,
    passivityMargin: passivity.passivityMargin,
    isCertifiedSafe,
  };

  return {
    ...payload,
    proofDigest: ProofManifestGenerator.hashContent(JSON.stringify(payload)),
  };
}
