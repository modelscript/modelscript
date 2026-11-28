// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SpefDesign, SpefNet } from "../formats/spef.js";
import type { DigitalWaveform } from "../ir/types.js";

export interface MixedSignalCoSimOptions {
  /** Supply voltage Vdd in Volts (default: 1.8 V). */
  vddV?: number | undefined;
  /** Time step between digital waveform samples in ns (default: 10 ns if single sample). */
  dtNs?: number | undefined;
  /** Number of analog integration substeps per digital sample interval (default: 10). */
  substepsPerSample?: number | undefined;
  /** Process RC variation tolerance fraction for reachability tube (default: 0.15 = +-15%). */
  rcTolerancePct?: number | undefined;
  /** Default driver on-resistance in Ohms (default: 120 Ohm). */
  driverROhm?: number | undefined;
  /** Maximum number of nets to co-simulate (default: 16). */
  maxNets?: number | undefined;
}

export interface AnalogNetTrace {
  net: string;
  rOhm: number;
  cFf: number;
  tauNs: number;
  vNom: Float64Array;
  vMin: Float64Array;
  vMax: Float64Array;
}

export interface MixedSignalCoSimResult {
  timesNs: Float64Array;
  digitalWaveform: DigitalWaveform;
  analogTraces: AnalogNetTrace[];
}

function digitalDriveVoltage(val: string, vdd: number): number {
  const u = val.trim().toUpperCase();
  if (u === "1") return vdd;
  if (u === "0") return 0;
  if (/^[01]+$/.test(u)) return u[0] === "1" ? vdd : 0;
  return vdd * 0.5;
}

function integrateRcTrapezoidal(driveV: Float64Array, timesNs: Float64Array, tauNs: number): Float64Array {
  const n = timesNs.length;
  const out = new Float64Array(n);
  if (n === 0) return out;
  out[0] = driveV[0]!;
  const safeTau = Math.max(1e-4, tauNs);

  for (let i = 1; i < n; i++) {
    const dt = Math.max(1e-5, timesNs[i]! - timesNs[i - 1]!);
    const alpha = dt / (2 * safeTau);
    // Implicit trapezoidal step for tau * dV/dt + V = Vdrive
    out[i] = ((1 - alpha) * out[i - 1]! + alpha * (driveV[i - 1]! + driveV[i]!)) / (1 + alpha);
  }
  return out;
}

function effectiveRc(net: SpefNet, driverROhm: number): { rOhm: number; cFf: number } {
  const wireR = net.resistors.reduce((acc, r) => acc + r.resOhm, 0);
  const cFf = Math.max(1.0, net.totalCapFf > 0 ? net.totalCapFf : net.capacitors.reduce((acc, c) => acc + c.capFf, 0));
  return { rOhm: driverROhm + wireR, cFf };
}

/**
 * Couples 4-state digital waveforms with extracted SPEF RC parasitics using
 * unconditionally stable implicit trapezoidal ODE integration and RC uncertainty reachability tubes.
 */
export function runMixedSignalRcCoSim(
  digitalWaveform: DigitalWaveform,
  spef: SpefDesign,
  options?: MixedSignalCoSimOptions,
): MixedSignalCoSimResult {
  const vdd = options?.vddV ?? 1.8;
  const substeps = Math.max(2, Math.floor(options?.substepsPerSample ?? 10));
  const rcTol = Math.max(0, Math.min(0.6, options?.rcTolerancePct ?? 0.15));
  const driverR = options?.driverROhm ?? 120;
  const maxNets = options?.maxNets ?? 16;

  const dTimes = digitalWaveform.times;
  if (dTimes.length === 0) {
    return { timesNs: new Float64Array(0), digitalWaveform, analogTraces: [] };
  }

  // Build refined analog timeline
  const timeList: number[] = [];
  const sampleMap: number[] = [];
  for (let i = 0; i < dTimes.length; i++) {
    const t0 = dTimes[i]!;
    const t1 = i + 1 < dTimes.length ? dTimes[i + 1]! : t0 + (options?.dtNs ?? 10);
    const dt = (t1 - t0) / substeps;
    for (let s = 0; s < substeps; s++) {
      timeList.push(t0 + s * dt);
      sampleMap.push(i);
    }
  }
  const timesNs = Float64Array.from(timeList);

  const analogTraces: AnalogNetTrace[] = [];
  for (const sig of digitalWaveform.signals) {
    if (analogTraces.length >= maxNets) break;
    const spefNet = spef.nets[sig.name];
    if (!spefNet) continue;

    const { rOhm, cFf } = effectiveRc(spefNet, driverR);
    // R (Ohm) * C (fF) = 1e-15 s = 1e-6 ns
    const tauNom = Math.max(0.005, rOhm * cFf * 1e-6);
    const tauFast = tauNom * (1 - rcTol);
    const tauSlow = tauNom * (1 + rcTol);

    const driveV = new Float64Array(timesNs.length);
    for (let k = 0; k < timesNs.length; k++) {
      const sIdx = sampleMap[k]!;
      driveV[k] = digitalDriveVoltage(sig.values[sIdx] ?? "0", vdd);
    }

    const vNom = integrateRcTrapezoidal(driveV, timesNs, tauNom);
    const vFast = integrateRcTrapezoidal(driveV, timesNs, tauFast);
    const vSlow = integrateRcTrapezoidal(driveV, timesNs, tauSlow);

    const vMin = new Float64Array(timesNs.length);
    const vMax = new Float64Array(timesNs.length);
    for (let k = 0; k < timesNs.length; k++) {
      vMin[k] = Math.min(vNom[k]!, vFast[k]!, vSlow[k]!);
      vMax[k] = Math.max(vNom[k]!, vFast[k]!, vSlow[k]!);
    }

    analogTraces.push({
      net: sig.name,
      rOhm: Number(rOhm.toFixed(2)),
      cFf: Number(cFf.toFixed(2)),
      tauNs: Number(tauNom.toFixed(5)),
      vNom,
      vMin,
      vMax,
    });
  }

  return { timesNs, digitalWaveform, analogTraces };
}
