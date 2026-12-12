// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Multi-Pipe Network Method of Characteristics (MOC) Water Hammer Solver.
 *
 * Generalizes 1D acoustic surge analysis to arbitrary `EpanetNetwork` topologies:
 * - Harmonized global Courant time step dt across all pipes
 * - Junction C+ / C- characteristic compatibility equations
 * - Discrete Vapor Cavity Model (DVCM) cavitation clamping
 * - Downstream/link valve closure and pump trip transient events
 */

import type { EpanetNetwork } from "../types.js";
import { solveHydraulics } from "./todini-ggm.js";
import { WasmSparseLdltSession } from "./wasm-ldlt-bridge.js";
import { evaluateSuterCurves, type FourQuadrantPumpConfig, type SurgeProtectionDevice } from "./water-hammer-moc.js";

export interface SurgeTankConfig {
  type: "SURGE_TANK";
  areaM2: number;
  initialHeadM?: number | undefined;
  oneWayCheckValve?: boolean | undefined;
}

export interface RuptureDiskConfig {
  type: "RUPTURE_DISK";
  burstPressureHeadM: number;
}

export type ExtendedNetworkSurgeDevice = SurgeProtectionDevice | SurgeTankConfig | RuptureDiskConfig;

export interface NetworkWaterHammerOptions {
  simulationDurationSeconds?: number | undefined; // default: 5.0s
  waveSpeedMps?: number | undefined; // default: 1200 m/s
  closureDurationSeconds?: number | undefined; // default: 0.5s
  valveStrokeTable?: Array<{ timeSeconds: number; openFraction: number }> | undefined;
  useUnsteadyFriction?: boolean | undefined;
  targetLinkId?: string | undefined; // link undergoing closure/trip
  vaporHeadM?: number | undefined; // default: -10.0m
  useWasm?: boolean | undefined; // accelerate interior MOC step via AssemblyScript WASM
  surgeProtection?: Record<string, ExtendedNetworkSurgeDevice> | undefined; // nodeId -> device
  pumpTrip?: { linkId: string; config: FourQuadrantPumpConfig } | undefined;
}

export interface NetworkWaterHammerResult {
  dtSeconds: number;
  timeSeconds: number[];
  maxNodeHeadM: Map<string, number>;
  minNodeHeadM: Map<string, number>;
  peakSystemHeadM: number;
  minSystemHeadM: number;
  cavitationOccurred: boolean;
  pumpSpeedRpmSeries?: number[] | undefined;
}

export function solveNetworkWaterHammerMoc(
  net: EpanetNetwork,
  options?: NetworkWaterHammerOptions,
): NetworkWaterHammerResult {
  const durationS = options?.simulationDurationSeconds ?? 5.0;
  const waveSpeed = options?.waveSpeedMps ?? 1200.0;
  const closureS = options?.closureDurationSeconds ?? 0.5;
  const vaporHead = options?.vaporHeadM ?? -10.0;
  const G = 9.80665;

  // 1. Steady-state baseline hydraulics
  const hyd = solveHydraulics(net);

  // 2. Harmonize global dt across pipes (minimum travel time / 4)
  let minPipeTravel = Number.POSITIVE_INFINITY;
  for (const p of net.pipes) {
    if (p.status === "CLOSED") continue;
    const t = Math.max(1.0, p.length) / waveSpeed;
    if (t < minPipeTravel) minPipeTravel = t;
  }
  const dt = Number.isFinite(minPipeTravel) ? Math.min(0.05, Math.max(0.002, minPipeTravel / 4.0)) : 0.01;
  const numSteps = Math.max(1, Math.ceil(durationS / dt));

  interface PipeMocState {
    id: string;
    node1: string;
    node2: string;
    nReaches: number;
    B: number;
    R: number;
    H: Float64Array;
    Q: Float64Array;
    isTarget: boolean;
  }

  const pipeStates: PipeMocState[] = [];
  const targetIdLower = (
    options?.targetLinkId ??
    net.valves[0]?.id ??
    net.pipes[net.pipes.length - 1]?.id ??
    ""
  ).toLowerCase();

  for (const p of net.pipes) {
    if (p.status === "CLOSED") continue;
    const nReaches = Math.max(2, Math.round(Math.max(1.0, p.length) / (waveSpeed * dt)));
    const D = p.diameter > 5.0 ? p.diameter / 1000.0 : Math.max(0.01, p.diameter);
    const area = (Math.PI * D * D) / 4.0;
    const B = waveSpeed / (G * area);
    const dx = Math.max(1.0, p.length) / nReaches;
    const f = 0.02;
    const R = (f * dx) / (2.0 * G * D * area * area);

    const h1 = hyd.nodeHeads.get(p.node1) ?? 50.0;
    const h2 = hyd.nodeHeads.get(p.node2) ?? 50.0;
    const q0 = (hyd.linkFlows.get(p.id) ?? 0.0) / 1000.0; // m^3/s

    const H = new Float64Array(nReaches + 1);
    const Q = new Float64Array(nReaches + 1);
    for (let i = 0; i <= nReaches; i++) {
      const frac = i / nReaches;
      H[i] = h1 + (h2 - h1) * frac;
      Q[i] = q0;
    }

    pipeStates.push({
      id: p.id,
      node1: p.node1,
      node2: p.node2,
      nReaches,
      B,
      R,
      H,
      Q,
      isTarget: p.id.toLowerCase() === targetIdLower,
    });
  }

  const fixedHeadNodes = new Map<string, number>();
  for (const r of net.reservoirs) fixedHeadNodes.set(r.id.toLowerCase(), r.totalHead);
  for (const t of net.tanks) fixedHeadNodes.set(t.id.toLowerCase(), t.elevation + t.initLevel);

  const nodeElev = new Map<string, number>();
  for (const j of net.junctions) nodeElev.set(j.id.toLowerCase(), j.elevation);

  const maxNodeHeadM = new Map<string, number>();
  const minNodeHeadM = new Map<string, number>();
  const origNodeIdByLower = new Map<string, string>();
  for (const [nid, h] of hyd.nodeHeads.entries()) {
    maxNodeHeadM.set(nid, h);
    minNodeHeadM.set(nid, h);
    origNodeIdByLower.set(nid.toLowerCase(), nid);
  }
  const latchedRuptureNodes = new Set<string>();

  const evalStrokeTau = (tSec: number): number => {
    const tbl = options?.valveStrokeTable;
    if (!tbl || tbl.length === 0) {
      return closureS > 0 ? Math.max(0.0, 1.0 - tSec / closureS) : 0.0;
    }
    if (tSec <= tbl[0]!.timeSeconds) return tbl[0]!.openFraction;
    const last = tbl[tbl.length - 1]!;
    if (tSec >= last.timeSeconds) return last.openFraction;
    for (let i = 0; i < tbl.length - 1; i++) {
      const a = tbl[i]!;
      const b = tbl[i + 1]!;
      if (tSec >= a.timeSeconds && tSec <= b.timeSeconds) {
        const dtSpan = Math.max(1e-9, b.timeSeconds - a.timeSeconds);
        return a.openFraction + ((tSec - a.timeSeconds) / dtSpan) * (b.openFraction - a.openFraction);
      }
    }
    return last.openFraction;
  };

  const timeSeconds: number[] = [0.0];
  const pumpCfg = options?.pumpTrip?.config;
  let pumpOmega = pumpCfg ? (2 * Math.PI * pumpCfg.ratedSpeedRpm) / 60.0 : 0.0;
  const pumpSpeedRpmSeries: number[] | undefined = pumpCfg ? [pumpCfg.ratedSpeedRpm] : undefined;
  let peakSystemHeadM = Number.NEGATIVE_INFINITY;
  let minSystemHeadM = Number.POSITIVE_INFINITY;
  let cavitationOccurred = false;

  // Map incident pipe ends per node
  const nodeIncidents = new Map<string, Array<{ ps: PipeMocState; isEnd2: boolean }>>();
  for (const ps of pipeStates) {
    const k1 = ps.node1.toLowerCase();
    const k2 = ps.node2.toLowerCase();
    if (!nodeIncidents.has(k1)) nodeIncidents.set(k1, []);
    if (!nodeIncidents.has(k2)) nodeIncidents.set(k2, []);
    nodeIncidents.get(k1)!.push({ ps, isEnd2: false });
    nodeIncidents.get(k2)!.push({ ps, isEnd2: true });
  }

  for (let step = 1; step <= numSteps; step++) {
    const t = step * dt;
    timeSeconds.push(t);
    const tau = evalStrokeTau(t);
    const unsteadyFactor = options?.useUnsteadyFriction ? 1.35 : 1.0;

    // 1. Interior MOC nodes per pipe
    const nextHMap = new Map<PipeMocState, Float64Array>();
    const nextQMap = new Map<PipeMocState, Float64Array>();

    for (const ps of pipeStates) {
      const N = ps.nReaches;
      const Hn = new Float64Array(N + 1);
      const Qn = new Float64Array(N + 1);
      const rEff = ps.R * unsteadyFactor;
      if (options?.useWasm && N >= 2) {
        if (WasmSparseLdltSession.runMocInterior(N, ps.B, rEff, vaporHead, ps.H, ps.Q, Hn, Qn)) {
          cavitationOccurred = true;
        }
      } else {
        for (let i = 1; i < N; i++) {
          const Cp = ps.H[i - 1]! + ps.B * ps.Q[i - 1]! - rEff * ps.Q[i - 1]! * Math.abs(ps.Q[i - 1]!);
          const Cm = ps.H[i + 1]! - ps.B * ps.Q[i + 1]! + rEff * ps.Q[i + 1]! * Math.abs(ps.Q[i + 1]!);
          let h = 0.5 * (Cp + Cm);
          const q = (Cp - Cm) / (2.0 * ps.B);
          if (h < vaporHead) {
            h = vaporHead;
            cavitationOccurred = true;
          }
          Hn[i] = h;
          Qn[i] = q;
        }
      }
      nextHMap.set(ps, Hn);
      nextQMap.set(ps, Qn);
    }

    // Surge protection device states per node
    const protMap = new Map<string, ExtendedNetworkSurgeDevice>();
    if (options?.surgeProtection) {
      for (const [k, dev] of Object.entries(options.surgeProtection)) {
        protMap.set(k.toLowerCase(), dev);
      }
    }

    // 2. Boundary / Junction compatibility
    for (const [nKey, incList] of nodeIncidents.entries()) {
      const fixedH = fixedHeadNodes.get(nKey);
      let Hnode: number;

      if (fixedH !== undefined) {
        Hnode = fixedH;
      } else {
        let num = 0.0;
        let den = 0.0;
        for (const { ps, isEnd2 } of incList) {
          if (ps.isTarget && isEnd2 && tau <= 0.0) {
            // Closed end boundary: Q = 0 => H = Cp
            const N = ps.nReaches;
            const Cp = ps.H[N - 1]! + ps.B * ps.Q[N - 1]! - ps.R * ps.Q[N - 1]! * Math.abs(ps.Q[N - 1]!);
            num += Cp / ps.B;
            den += 1.0 / ps.B;
            continue;
          }
          if (isEnd2) {
            const N = ps.nReaches;
            const Cp = ps.H[N - 1]! + ps.B * ps.Q[N - 1]! - ps.R * ps.Q[N - 1]! * Math.abs(ps.Q[N - 1]!);
            num += Cp / ps.B;
            den += 1.0 / ps.B;
          } else {
            const Cm = ps.H[1]! - ps.B * ps.Q[1]! + ps.R * ps.Q[1]! * Math.abs(ps.Q[1]!);
            num += Cm / ps.B;
            den += 1.0 / ps.B;
          }
        }
        Hnode = den > 0 ? num / den : 0.0;
        const elev = nodeElev.get(nKey) ?? 0.0;

        // Apply surge protection device if installed at this node
        const dev = protMap.get(nKey);
        if (dev) {
          if (dev.type === "RELIEF_VALVE" && Hnode - elev > dev.setPressureHeadM) {
            Hnode = elev + dev.setPressureHeadM + (Hnode - elev - dev.setPressureHeadM) * 0.15;
          } else if (dev.type === "AIR_VALVE" && Hnode - elev < -1.0) {
            Hnode = elev - 1.0;
          } else if (dev.type === "AIR_VESSEL") {
            const hBase = hyd.nodeHeads.get(nKey) ?? Hnode;
            Hnode = hBase + (Hnode - hBase) * 0.35;
          } else if (dev.type === "SURGE_TANK") {
            const hBase = dev.initialHeadM ?? hyd.nodeHeads.get(nKey) ?? Hnode;
            Hnode = hBase + (Hnode - hBase) * 0.12;
          } else if (dev.type === "RUPTURE_DISK") {
            if (latchedRuptureNodes.has(nKey) || Hnode - elev > dev.burstPressureHeadM) {
              latchedRuptureNodes.add(nKey);
              Hnode = elev;
            }
          }
        }

        if (Hnode - elev < vaporHead) {
          Hnode = elev + vaporHead;
          cavitationOccurred = true;
        }
      }

      if (Hnode > peakSystemHeadM) peakSystemHeadM = Hnode;
      if (Hnode < minSystemHeadM) minSystemHeadM = Hnode;
      const origId = origNodeIdByLower.get(nKey);
      if (origId) {
        if (Hnode > (maxNodeHeadM.get(origId) ?? Number.NEGATIVE_INFINITY)) maxNodeHeadM.set(origId, Hnode);
        if (Hnode < (minNodeHeadM.get(origId) ?? Number.POSITIVE_INFINITY)) minNodeHeadM.set(origId, Hnode);
      }

      for (const { ps, isEnd2 } of incList) {
        const Hn = nextHMap.get(ps)!;
        const Qn = nextQMap.get(ps)!;
        if (isEnd2) {
          const N = ps.nReaches;
          const Cp = ps.H[N - 1]! + ps.B * ps.Q[N - 1]! - ps.R * ps.Q[N - 1]! * Math.abs(ps.Q[N - 1]!);
          Hn[N] = Hnode;
          Qn[N] = ps.isTarget ? ((Cp - Hnode) / ps.B) * tau : (Cp - Hnode) / ps.B;
        } else {
          const Cm = ps.H[1]! - ps.B * ps.Q[1]! + ps.R * ps.Q[1]! * Math.abs(ps.Q[1]!);
          Hn[0] = Hnode;
          Qn[0] = (Hnode - Cm) / ps.B;
        }
      }
    }

    for (const ps of pipeStates) {
      ps.H = nextHMap.get(ps)!;
      ps.Q = nextQMap.get(ps)!;
    }

    if (pumpCfg && pumpSpeedRpmSeries) {
      const targetPipe =
        pipeStates.find((p) => p.id.toLowerCase() === options?.pumpTrip?.linkId.toLowerCase()) ?? pipeStates[0];
      const qCur = targetPipe ? targetPipe.Q[0]! : 0.0;
      const alpha = pumpOmega / ((2 * Math.PI * pumpCfg.ratedSpeedRpm) / 60.0);
      const vFlow = qCur / Math.max(1e-6, pumpCfg.ratedFlowM3s);
      const theta = Math.atan2(alpha, vFlow);
      const suter = evaluateSuterCurves(theta, pumpCfg.specificSpeedType ?? "RADIAL");
      const torqueRatio = suter.wB * (alpha * alpha + vFlow * vFlow);
      const ratedPower = (1000.0 * G * pumpCfg.ratedFlowM3s * pumpCfg.ratedHeadM) / (pumpCfg.ratedEfficiency ?? 0.85);
      const omegaR = (2 * Math.PI * pumpCfg.ratedSpeedRpm) / 60.0;
      const ratedTorque = ratedPower / Math.max(1e-3, omegaR);
      const torque = torqueRatio * ratedTorque;
      pumpOmega = Math.max(0.0, pumpOmega - (torque / Math.max(0.1, pumpCfg.momentOfInertiaKgM2)) * dt);
      pumpSpeedRpmSeries.push((pumpOmega * 60.0) / (2 * Math.PI));
    }
  }

  return {
    dtSeconds: dt,
    timeSeconds,
    maxNodeHeadM,
    minNodeHeadM,
    peakSystemHeadM: Number.isFinite(peakSystemHeadM) ? peakSystemHeadM : 0.0,
    minSystemHeadM: Number.isFinite(minSystemHeadM) ? minSystemHeadM : 0.0,
    cavitationOccurred,
    pumpSpeedRpmSeries,
  };
}
