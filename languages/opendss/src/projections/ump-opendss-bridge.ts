// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * NIST ASTM E3012 Unit Manufacturing Process (UMP) to OpenDSS LoadShape Bridge.
 *
 * Uses structural typing (no dependency on `@modelscript/cad`) so `@modelscript/opendss`
 * stays decoupled while accepting `AstmE3012UmpResult` directly.
 */

export interface UmpTelemetryPointLike {
  readonly time: number;
  readonly cutting_power_kW: number;
  readonly spindle_rpm: number;
}

export interface AstmE3012UmpLike {
  readonly programName?: string | undefined;
  readonly transformations?:
    | {
        readonly peakCuttingPowerKw?: number | undefined;
      }
    | undefined;
  readonly outputs: {
    readonly cycleTimeSec: number;
    readonly totalEnergyKwh?: number | undefined;
    readonly scope2Co2Kg?: number | undefined;
  };
  readonly telemetry: readonly UmpTelemetryPointLike[];
}

export interface UmpOpenDssOptions {
  /** OpenDSS distribution bus connected to the CNC machining center (default: `"VMC_Bus"`). */
  busName?: string | undefined;
  /** Nominal line-to-line voltage in kV (default: `0.48`). */
  kv?: number | undefined;
  /** Three-phase machine power factor in `(0, 1]` (default: `0.9`). */
  powerFactor?: number | undefined;
  /** Baseline controller / coolant / axis servo idle power in kW (default: `1.4`). */
  idleKw?: number | undefined;
  /** Spindle no-load tare power when rotating in kW (default: `0.6`). */
  spindleBaseKw?: number | undefined;
  /** Grid carbon intensity in kg CO2e per kWh (default: `0.386`). */
  gridCarbonKgPerKwh?: number | undefined;
}

export interface UmpOpenDssProjectionResult {
  readonly openDssScript: string;
  readonly peakDemandKw: number;
  readonly avgDemandKw: number;
  readonly totalEnergyKwh: number;
  readonly scope2Co2Kg: number;
}

function interpolateKw(points: readonly { t: number; kw: number }[], t: number): number {
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) return 0;
  if (t <= first.t) return first.kw;
  if (t >= last.t) return last.kw;

  // Binary search for bracketing interval
  let lo = 0;
  let hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    const midPt = points[mid];
    if (midPt && midPt.t <= t) lo = mid;
    else hi = mid;
  }
  const p0 = points[lo];
  const p1 = points[hi];
  if (!p0 || !p1) return last.kw;
  const dt = p1.t - p0.t;
  if (dt <= 1e-12) return Math.max(p0.kw, p1.kw);
  const alpha = (t - p0.t) / dt;
  return p0.kw + alpha * (p1.kw - p0.kw);
}

/**
 * Samples an ASTM E3012 UMP machining power profile (`telemetry` + `idleKw` +
 * `spindleBaseKw`) into a normalized OpenDSS `LoadShape.CncMilling_LS` and
 * three-phase `Load.VMC_1` declaration for QSTS / feeder impact analysis.
 */
export function projectUmpLoadShapeToOpenDss(
  ump: AstmE3012UmpLike,
  options: UmpOpenDssOptions = {},
): UmpOpenDssProjectionResult {
  const busName = (options.busName ?? "VMC_Bus").trim() || "VMC_Bus";
  const kv = Math.max(0.01, options.kv ?? 0.48);
  const powerFactor = Math.min(1, Math.max(0.05, options.powerFactor ?? 0.9));
  const idleKw = Math.max(0, options.idleKw ?? 1.4);
  const spindleBaseKw = Math.max(0, options.spindleBaseKw ?? 0.6);
  const gridCarbonKgPerKwh = Math.max(0, options.gridCarbonKgPerKwh ?? 0.386);

  const rawPoints = ump.telemetry
    .map((pt) => {
      const spindleActive = pt.spindle_rpm > 0 || pt.cutting_power_kW > 0;
      const kw = idleKw + (spindleActive ? spindleBaseKw : 0) + Math.max(0, pt.cutting_power_kW);
      return { t: Math.max(0, pt.time), kw };
    })
    .sort((a, b) => a.t - b.t);

  const lastRawPoint = rawPoints[rawPoints.length - 1];
  const telemetryEndSec = lastRawPoint ? lastRawPoint.t : 0;
  const totalSec = Math.max(1e-3, ump.outputs.cycleTimeSec > 0 ? ump.outputs.cycleTimeSec : telemetryEndSec);

  let samplesKw: number[];
  const firstRawPoint = rawPoints[0];
  if (!firstRawPoint) {
    const fallbackKw = Math.max(
      1e-3,
      idleKw + spindleBaseKw + Math.max(0, ump.transformations?.peakCuttingPowerKw ?? 0),
    );
    samplesKw = [fallbackKw];
  } else if (rawPoints.length === 1) {
    samplesKw = [Math.max(1e-3, firstRawPoint.kw)];
  } else {
    const npts = Math.min(120, Math.max(2, rawPoints.length));
    samplesKw = new Array<number>(npts);
    for (let i = 0; i < npts; i++) {
      const t = (i / (npts - 1)) * totalSec;
      samplesKw[i] = Math.max(1e-3, interpolateKw(rawPoints, t));
    }

    // Preserve exact peak demand from telemetry even under uniform resampling
    let peakPt = firstRawPoint;
    for (const pt of rawPoints) {
      if (pt.kw > peakPt.kw) peakPt = pt;
    }
    const peakBin = Math.min(npts - 1, Math.max(0, Math.round((peakPt.t / totalSec) * (npts - 1))));
    const binKw = samplesKw[peakBin];
    if (binKw === undefined || peakPt.kw > binKw) {
      samplesKw[peakBin] = peakPt.kw;
    }
  }

  let peakRaw = 0;
  let sumKw = 0;
  for (const kw of samplesKw) {
    if (kw > peakRaw) peakRaw = kw;
    sumKw += kw;
  }

  const peakDemandKw = Number(Math.max(1e-3, peakRaw).toFixed(4));
  const avgDemandKw = Number((sumKw / samplesKw.length).toFixed(4));
  const totalEnergyKwh = Number((avgDemandKw * (totalSec / 3600)).toFixed(6));
  const scope2Co2Kg = Number((totalEnergyKwh * gridCarbonKgPerKwh).toFixed(6));

  const npts = samplesKw.length;
  const intervalHours = totalSec / (npts * 3600);
  const multStr = samplesKw.map((kw) => (kw / Math.max(1e-9, peakDemandKw)).toFixed(4)).join(" ");

  const programLabel = ump.programName ?? "CncMilling";
  const lines = [
    `! NIST ASTM E3012 UMP LoadShape Projection: ${programLabel}`,
    `! Peak=${peakDemandKw.toFixed(4)} kW | Avg=${avgDemandKw.toFixed(4)} kW | Energy=${totalEnergyKwh.toFixed(6)} kWh | Scope2=${scope2Co2Kg.toFixed(6)} kgCO2e`,
    `New LoadShape.CncMilling_LS npts=${npts} interval=${intervalHours.toFixed(6)} mult=(${multStr})`,
    `New Load.VMC_1 Bus1=${busName} Phases=3 kV=${kv} kW=${peakDemandKw.toFixed(4)} PF=${powerFactor.toFixed(3)} daily=CncMilling_LS`,
  ];

  return {
    openDssScript: lines.join("\n") + "\n",
    peakDemandKw,
    avgDemandKw,
    totalEnergyKwh,
    scope2Co2Kg,
  };
}
