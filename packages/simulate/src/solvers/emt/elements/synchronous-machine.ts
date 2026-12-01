// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 6th-Order Subtransient Synchronous Machine Model (`SynchronousMachine`) for EMT Simulation.
 *
 * Implements Park's dq0 reference-frame differential equations (IEEE Std 1110 Model 2.1/2.2):
 * - Mechanical Rotor Swing Equations:
 *     d(delta)/dt = omega_r - omega_0
 *     2H * d(omega_pu)/dt = T_m - T_e - D * (omega_pu - 1)
 * - Rotor Flux Linkage Dynamics (Transient & Subtransient Damper Windings):
 *     T'_d0 * d(E'_q)/dt  = E_fd - E'_q - (X_d - X'_d) * I_d
 *     T'_q0 * d(E'_d)/dt  = -E'_d + (X_q - X'_q) * I_q
 *     T''_d0 * d(E''_q)/dt = E'_q - E''_q - (X'_d - X''_d) * I_d
 *     T''_q0 * d(E''_d)/dt = E'_d - E''_d + (X'_q - X''_q) * I_q
 * - Subtransient Norton Interface to the EMT Network:
 *     G_sub = 1 / hypot(R_a, X''_d)
 *     i_inj(t) = G_sub * e''_internal(t)
 */

export interface SynchronousMachineConfig {
  id: string;
  bus: string;
  ratedMva: number;
  ratedKv: number; // Line-to-line RMS base voltage (kV) or phase peak (kV)
  nominalFreqHz?: number | undefined;
  inertiaConstantH?: number | undefined; // H in MW*s/MVA (default: 3.5 s)
  dampingD?: number | undefined; // Damping coefficient D in pu (default: 2.0)
  raPu?: number | undefined; // Stator armature resistance R_a (default: 0.003 pu)
  xdPu?: number | undefined; // Synchronous d-axis reactance X_d (default: 1.80 pu)
  xqPu?: number | undefined; // Synchronous q-axis reactance X_q (default: 1.70 pu)
  xdPrimePu?: number | undefined; // Transient d-axis reactance X'_d (default: 0.30 pu)
  xqPrimePu?: number | undefined; // Transient q-axis reactance X'_q (default: 0.55 pu)
  xdDoublePrimePu?: number | undefined; // Subtransient d-axis reactance X''_d (default: 0.20 pu)
  xqDoublePrimePu?: number | undefined; // Subtransient q-axis reactance X''_q (default: 0.25 pu)
  td0PrimeSec?: number | undefined; // Open-circuit d-axis transient time constant T'_d0 (default: 6.5 s)
  tq0PrimeSec?: number | undefined; // Open-circuit q-axis transient time constant T'_q0 (default: 1.0 s)
  td0DoublePrimeSec?: number | undefined; // Subtransient time constant T''_d0 (default: 0.035 s)
  tq0DoublePrimeSec?: number | undefined; // Subtransient time constant T''_q0 (default: 0.050 s)
  mechanicalPowerPu?: number | undefined; // Prime mover mechanical power P_m (default: 0.85 pu)
  fieldVoltagePu?: number | undefined; // Exciter field voltage E_fd (default: 1.25 pu)
}

export interface SynchronousMachineState {
  config: SynchronousMachineConfig;
  nodes: number[]; // [nodeA] in 1-phase or [nodeA, nodeB, nodeC] in 3-phase
  vBasePeak: number;
  iBasePeak: number;
  zBaseOhm: number;
  gSubOhmInv: number; // Stamped shunt conductance per phase node (S)
  omega0: number;
  // Dynamic rotor & flux states (in per-unit)
  deltaRad: number; // Rotor electrical angle relative to synchronous frame (rad)
  thetaElecRad: number; // Total instantaneous rotor angle omega_0 * t + delta (rad)
  omegaPu: number; // Rotor speed (pu, 1.0 = synchronous)
  eqPrimePu: number; // Transient q-axis internal EMF E'_q (pu)
  edPrimePu: number; // Transient d-axis internal EMF E'_d (pu)
  eqDoublePrimePu: number; // Subtransient q-axis internal EMF E''_q (pu)
  edDoublePrimePu: number; // Subtransient d-axis internal EMF E''_d (pu)
  elecTorquePu: number; // Air-gap electromagnetic torque T_e (pu)
  iInjectedPhase: Float64Array; // Norton current injected into each phase node (A)
  iTerminalPhase: Float64Array; // Net terminal current leaving each phase (A)
}

export function createSynchronousMachineState(
  cfg: SynchronousMachineConfig,
  nodes: number[],
  defaultFreqHz = 60.0,
): SynchronousMachineState {
  const freqHz = cfg.nominalFreqHz ?? defaultFreqHz;
  const omega0 = 2 * Math.PI * freqHz;
  const vBasePeak = cfg.ratedKv * 1e3;
  const sBaseVa = cfg.ratedMva * 1e6;
  const zBaseOhm = (vBasePeak * vBasePeak) / Math.max(1.0, sBaseVa);
  const iBasePeak = sBaseVa / Math.max(1.0, vBasePeak);

  const raPu = cfg.raPu ?? 0.003;
  const xd2Pu = cfg.xdDoublePrimePu ?? 0.2;
  const zSubPu = Math.hypot(raPu, xd2Pu);
  const gSubOhmInv = 1.0 / Math.max(1e-6, zSubPu * zBaseOhm);

  const pmPu = cfg.mechanicalPowerPu ?? 0.85;
  const efdPu = cfg.fieldVoltagePu ?? 1.25;
  const initDelta = Math.asin(Math.min(0.9, Math.max(-0.9, pmPu * xd2Pu)));

  const nPh = nodes.length;
  const iInjectedPhase = new Float64Array(nPh);
  const iTerminalPhase = new Float64Array(nPh);

  // Initialize t = 0 subtransient Norton current injections
  for (let p = 0; p < nPh; p++) {
    const phShift = (p * 2 * Math.PI) / 3;
    const eInternalVolts = vBasePeak * Math.sin(initDelta - phShift);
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
    deltaRad: initDelta,
    thetaElecRad: initDelta,
    omegaPu: 1.0,
    eqPrimePu: efdPu > 0 ? Math.min(1.15, efdPu) : 1.05,
    edPrimePu: 0.0,
    eqDoublePrimePu: 1.02,
    edDoublePrimePu: 0.0,
    elecTorquePu: pmPu,
    iInjectedPhase,
    iTerminalPhase,
  };
}
