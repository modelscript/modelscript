// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 5th-Order 3-Phase Induction Machine & Doubly-Fed Induction Generator (DFIG) Model (`InductionMachine`)
 * for EMT Simulation.
 *
 * Implements Krause / Kundur synchronously rotating dq0 reference-frame differential equations:
 * - Stator & Rotor Flux / Transient EMF Dynamics:
 *     d(E'_q)/dt = -(1 / T'_0) * [ E'_q - (X_s - X') * I_ds ] - s * omega_0 * E'_d + omega_0 * (X_m / X_r) * V'_dr
 *     d(E'_d)/dt = -(1 / T'_0) * [ E'_d + (X_s - X') * I_qs ] + s * omega_0 * E'_q - omega_0 * (X_m / X_r) * V'_qr
 * - Mechanical Shaft Swing Equation:
 *     2H * d(omega_r)/dt = T_e - T_m - D * (omega_r - 1)
 *     s = 1 - omega_r
 * - Supports Squirrel-Cage Induction Motors (Direct-On-Line starting, voltage dip re-acceleration)
 *   and Wound-Rotor Doubly-Fed Induction Generators (Type-3 Wind Turbine DFIG with active rotor
 *   converter voltage injection and automatic rotor overcurrent Crowbar protection).
 */

export interface InductionMachineConfig {
  id: string;
  bus: string;
  ratedMva: number;
  ratedKv: number;
  machineType?: "squirrel_cage" | "dfig" | undefined;
  nominalFreqHz?: number | undefined;
  inertiaConstantH?: number | undefined; // Inertia constant H in s (default: 1.5 s)
  dampingD?: number | undefined; // Mechanical damping D in pu (default: 0.2)
  rsPu?: number | undefined; // Stator resistance R_s (default: 0.015 pu)
  xsPu?: number | undefined; // Stator leakage reactance X_ls (default: 0.10 pu)
  xmPu?: number | undefined; // Magnetizing reactance X_m (default: 3.50 pu)
  rrPu?: number | undefined; // Rotor resistance R'_r (default: 0.015 pu)
  xrPu?: number | undefined; // Rotor leakage reactance X'_lr (default: 0.10 pu)
  mechanicalTorquePu?: number | undefined; // Load torque T_m (>0 motor load, <0 wind turbine driving torque; default: 0.6 pu)
  initialSlip?: number | undefined; // Initial slip s_0 = 1 - omega_r0 (default: 0.02 for motor, -0.05 for DFIG)
  vRotorDPu?: number | undefined; // DFIG Rotor-Side Converter d-axis voltage V'_dr (pu)
  vRotorQPu?: number | undefined; // DFIG Rotor-Side Converter q-axis voltage V'_qr (pu)
  crowbarResistancePu?: number | undefined; // DFIG rotor crowbar protection resistance R_cb (default: 0.15 pu)
  crowbarTriggerCurrentPu?: number | undefined; // Rotor current threshold (pu) to trigger crowbar (default: 2.0 pu)
}

export interface InductionMachineState {
  config: InductionMachineConfig;
  nodes: number[];
  vBasePeak: number;
  iBasePeak: number;
  zBaseOhm: number;
  gSubOhmInv: number; // Transient Norton conductance stamped into [G] per phase node (S)
  omega0: number;
  xStatorPu: number; // X_s = X_ls + X_m
  xRotorPu: number; // X_r = X'_lr + X_m
  xTransientPu: number; // X' = X_s - X_m^2 / X_r
  // Dynamic states
  omegaRotorPu: number; // Rotor speed omega_r (pu)
  slip: number; // Slip s = 1 - omega_r
  thetaSyncRad: number; // Synchronous reference angle omega_0 * t (rad)
  thetaRotorRad: number; // Rotor electrical angle (rad)
  eqPrimePu: number; // Transient q-axis internal voltage E'_q (pu)
  edPrimePu: number; // Transient d-axis internal voltage E'_d (pu)
  elecTorquePu: number; // Electromagnetic torque T_e (pu, positive = motoring)
  statorCurrentMagPu: number; // Stator current magnitude (pu)
  rotorCurrentMagPu: number; // Rotor current magnitude (pu)
  crowbarActive: boolean; // True when DFIG rotor crowbar protection is engaged
  iInjectedPhase: Float64Array; // Norton current injected into each phase node (A)
  iTerminalPhase: Float64Array; // Net terminal current leaving each phase (A)
}

export function createInductionMachineState(
  cfg: InductionMachineConfig,
  nodes: number[],
  defaultFreqHz = 60.0,
): InductionMachineState {
  const freqHz = cfg.nominalFreqHz ?? defaultFreqHz;
  const omega0 = 2 * Math.PI * freqHz;
  const vBasePeak = cfg.ratedKv * 1e3;
  const sBaseVa = cfg.ratedMva * 1e6;
  const zBaseOhm = (vBasePeak * vBasePeak) / Math.max(1.0, sBaseVa);
  const iBasePeak = sBaseVa / Math.max(1.0, vBasePeak);

  const rsPu = cfg.rsPu ?? 0.015;
  const xsPu = cfg.xsPu ?? 0.1;
  const xmPu = cfg.xmPu ?? 3.5;
  const xrPu = cfg.xrPu ?? 0.1;

  const xStatorPu = xsPu + xmPu;
  const xRotorPu = xrPu + xmPu;
  const xTransientPu = Math.max(0.05, xStatorPu - (xmPu * xmPu) / xRotorPu);

  const zTransientPu = Math.hypot(rsPu, xTransientPu);
  const gSubOhmInv = 1.0 / Math.max(1e-6, zTransientPu * zBaseOhm);

  const isDfig = cfg.machineType === "dfig";
  const defaultSlip = isDfig ? -0.05 : 0.02;
  const initSlip = cfg.initialSlip ?? defaultSlip;
  const omegaRotorPu = 1.0 - initSlip;

  // Initialize internal EMF behind X' near steady state (reduced when starting from standstill s = 1)
  const initEmfScale = Math.max(0.15, 1.0 - 0.75 * Math.min(1.0, Math.abs(initSlip)));
  const eqPrime0 = 0.92 * initEmfScale;
  const edPrime0 = -0.08 * Math.sign(initSlip || 1) * initEmfScale;

  const nPh = nodes.length;
  const iInjectedPhase = new Float64Array(nPh);
  const iTerminalPhase = new Float64Array(nPh);

  const eMag0 = Math.hypot(eqPrime0, edPrime0);
  const ePhase0 = Math.atan2(edPrime0, eqPrime0);
  for (let p = 0; p < nPh; p++) {
    const phShift = (p * 2 * Math.PI) / 3;
    const eInternalVolts = vBasePeak * eMag0 * Math.sin(ePhase0 - phShift);
    iInjectedPhase[p] = gSubOhmInv * eInternalVolts;
  }

  return {
    config: cfg,
    nodes,
    vBasePeak,
    iBasePeak,
    zBaseOhm,
    gSubOhmInv,
    omega0,
    xStatorPu,
    xRotorPu,
    xTransientPu,
    omegaRotorPu,
    slip: initSlip,
    thetaSyncRad: 0,
    thetaRotorRad: 0,
    eqPrimePu: eqPrime0,
    edPrimePu: edPrime0,
    elecTorquePu: cfg.mechanicalTorquePu ?? (isDfig ? -0.6 : 0.6),
    statorCurrentMagPu: Math.min(4.0, Math.max(0.2, Math.abs(initSlip) * 5.0)),
    rotorCurrentMagPu: Math.min(4.0, Math.max(0.15, Math.abs(initSlip) * 4.8)),
    crowbarActive: false,
    iInjectedPhase,
    iTerminalPhase,
  };
}
