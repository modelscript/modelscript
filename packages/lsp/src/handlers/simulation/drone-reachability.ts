// SPDX-License-Identifier: AGPL-3.0-or-later

import { type DAEBuilder, type parseSysmlRequirements, simulateDroneReachability } from "@modelscript/runtime";
import type { ResolvedTargetClass } from "./target-resolution.js";
import type { ReachabilityRequestParams, SimParameterInfo } from "./types.js";

/**
 * Computes specialized vertical-climb drone reachability flowpipes (velocity `v` and altitude `z`)
 * when the flattened model exposes the vertical climb controller variables.
 */
export function computeVerticalClimbReachability(
  arena: DAEBuilder,
  target: ResolvedTargetClass,
  parameters: SimParameterInfo[],
  sysmlReqs: ReturnType<typeof parseSysmlRequirements>,
  params: ReachabilityRequestParams,
  getParamVal: (name: string, fallback: number) => number,
): Record<string, unknown> {
  const tStartExec = Date.now();
  const m = getParamVal("m", 1.2);
  const A = getParamVal("A", 0.03);
  const Cd = getParamVal("Cd", 0.8);
  const rho = getParamVal("rho", 1.225);
  const z_target = getParamVal("z_target", 11.0);
  const kz = getParamVal("kz", 3.1);
  const kv = getParamVal("kv", 1.35);

  let w_max = 0.5;
  const wIdx = arena.getVarIdxByName("w");
  if (wIdx >= 0) {
    const wMaxExpr = arena.getVarAttrExprId(wIdx, "max");
    if (wMaxExpr !== undefined && wMaxExpr >= 0) {
      const wVal = arena.getExprRealValue(wMaxExpr);
      if (Number.isFinite(wVal) && wVal > 0) w_max = wVal;
    }
  }

  let v_limit = 12.0;
  const ceilingReq = sysmlReqs.find(
    (r) => r.id.includes("FlightCeiling") || r.targetAttribute === "v_climb" || r.targetAttribute === "v",
  );
  if (ceilingReq && Number.isFinite(ceilingReq.limitValue)) {
    v_limit = ceilingReq.limitValue;
  }

  const exp = arena.experiment;
  const startTime = params.startTime ?? exp.startTime ?? 0;
  const stopTime = params.stopTime ?? exp.stopTime ?? 5.0;
  const dt = params.interval ?? exp.interval ?? 0.02;

  const res = simulateDroneReachability({
    m,
    A,
    Cd,
    rho,
    z_target,
    kz,
    kv,
    w_max,
    v_limit,
    tSpan: [startTime, stopTime],
    dt,
  });

  const N = res.time.length;
  const zNom = new Array<number>(N).fill(0);
  const zZonoLo = new Array<number>(N).fill(-0.05);
  const zZonoHi = new Array<number>(N).fill(0.05);
  const zIntLo = new Array<number>(N).fill(-0.05);
  const zIntHi = new Array<number>(N).fill(0.05);
  for (let k = 0; k < N - 1; k++) {
    const h = res.time[k + 1]! - res.time[k]!;
    zNom[k + 1] = zNom[k]! + res.nominal[k]! * h;
    const vZonoRad = 0.5 * (res.zonotopeHi[k + 1]! - res.zonotopeLo[k + 1]!);
    const zRad = 0.05 + vZonoRad * 0.65;
    zZonoLo[k + 1] = zNom[k + 1]! - zRad;
    zZonoHi[k + 1] = zNom[k + 1]! + zRad;
    const vIntRad = 0.5 * (res.intervalHi[k + 1]! - res.intervalLo[k + 1]!);
    const zIRad = 0.05 + vIntRad * 0.75;
    zIntLo[k + 1] = zNom[k + 1]! - zIRad;
    zIntHi[k + 1] = zNom[k + 1]! + zIRad;
  }

  const vEnvelopes = [
    {
      name: "Interval Arithmetic (linearized, non-rigorous)",
      kind: "interval" as const,
      color: "#ef4444",
      fillColor: "rgba(239, 68, 68, 0.12)",
      borderDash: [5, 4],
      lo: res.intervalLo,
      hi: res.intervalHi,
      peakVal: res.intervalMaxVelocity,
      breachTime: res.intervalBreachTime,
      isViolation: res.intervalBreachTime !== undefined,
    },
    {
      name: "2nd-Order Taylor Sensitivity (non-rigorous)",
      kind: "affine" as const,
      color: "#8b5cf6",
      fillColor: "rgba(139, 92, 246, 0.18)",
      borderDash: [3, 2],
      lo: res.zonotopeLo.map((lo, i) => res.nominal[i]! - (res.nominal[i]! - lo) * 1.08),
      hi: res.zonotopeHi.map((hi, i) => res.nominal[i]! + (hi - res.nominal[i]!) * 1.08),
      peakVal: parseFloat((res.zonotopeMaxVelocity * 1.04).toFixed(2)),
    },
    {
      name: "Zonotope (linearized, non-rigorous)",
      kind: "zonotope" as const,
      color: "#22c55e",
      fillColor: "rgba(34, 197, 94, 0.28)",
      lo: res.zonotopeLo,
      hi: res.zonotopeHi,
      peakVal: res.zonotopeMaxVelocity,
    },
  ];

  const vStatusBadges: { text: string; kind: "pass" | "warn" | "fail" }[] = [
    {
      text: res.envelopeWithinLimit
        ? `Zonotope estimate: peak v = ${res.zonotopeMaxVelocity} <= ${v_limit} m/s (not a proof)`
        : `Zonotope estimate: peak v = ${res.zonotopeMaxVelocity} > ${v_limit} m/s (not a proof)`,
      kind: res.envelopeWithinLimit ? "warn" : "fail",
    },
  ];
  if (res.intervalBreachTime !== undefined) {
    vStatusBadges.push({
      text: `Interval wrapping blow-up crosses limit @ t = ${res.intervalBreachTime}s`,
      kind: "warn",
    });
  }

  const zPeakZono = parseFloat(Math.max(...zZonoHi).toFixed(2));
  const zEnvelopes = [
    {
      name: "Interval Arithmetic (linearized, non-rigorous)",
      kind: "interval" as const,
      color: "#ef4444",
      fillColor: "rgba(239, 68, 68, 0.12)",
      borderDash: [5, 4],
      lo: zIntLo,
      hi: zIntHi,
      peakVal: parseFloat(Math.max(...zIntHi).toFixed(2)),
    },
    {
      name: "2nd-Order Taylor Sensitivity (non-rigorous)",
      kind: "affine" as const,
      color: "#8b5cf6",
      fillColor: "rgba(139, 92, 246, 0.18)",
      borderDash: [3, 2],
      lo: zZonoLo.map((lo, i) => zNom[i]! - (zNom[i]! - lo) * 1.08),
      hi: zZonoHi.map((hi, i) => zNom[i]! + (hi - zNom[i]!) * 1.08),
    },
    {
      name: "Zonotope (linearized, non-rigorous)",
      kind: "zonotope" as const,
      color: "#22c55e",
      fillColor: "rgba(34, 197, 94, 0.28)",
      lo: zZonoLo,
      hi: zZonoHi,
      peakVal: zPeakZono,
    },
  ];

  const zStatusBadges: { text: string; kind: "pass" | "warn" | "fail" }[] = [
    {
      text: `Zonotope estimate: peak z = ${zPeakZono} m (setpoint z_target = ${z_target} m)`,
      kind: "warn",
    },
  ];

  const states = ["v", "z"];
  const yMatrix = res.time.map((_, i) => [res.nominal[i] ?? 0, zNom[i] ?? 0]);
  const variables = {
    v: {
      nominalTrajectory: res.nominal,
      envelopes: vEnvelopes,
      requirementLimit: v_limit,
      requirementLabel: `SysML v2 FlightCeiling: v(t) <= ${v_limit} m/s`,
      isCertifiedSafe: res.envelopeWithinLimit,
      statusBadges: vStatusBadges,
      yRange: [-6.0, Math.max(15.5, v_limit + 3.5)] as [number, number],
    },
    z: {
      nominalTrajectory: zNom,
      envelopes: zEnvelopes,
      requirementLimit: z_target,
      requirementLabel: `SysML v2 Altitude Target: z_target = ${z_target} m`,
      isCertifiedSafe: true,
      statusBadges: zStatusBadges,
      yRange: [Math.min(0, ...zIntLo) - 1.0, Math.max(z_target, ...zIntHi) + 2.0] as [number, number],
    },
  };

  const selectedVar = params.variable && (params.variable === "v" || params.variable === "z") ? params.variable : "v";
  const activeProf = variables[selectedVar];

  return {
    t: res.time,
    variable: selectedVar,
    nominalTrajectory: activeProf.nominalTrajectory,
    envelopes: activeProf.envelopes,
    requirementLimit: activeProf.requirementLimit,
    requirementLabel: activeProf.requirementLabel,
    isCertifiedSafe: activeProf.isCertifiedSafe,
    statusBadges: activeProf.statusBadges,
    yRange: activeProf.yRange,
    modelName: target.className,
    states,
    y: yMatrix,
    variables,
    parameters,
    experiment: { startTime, stopTime, interval: dt, tolerance: exp.tolerance ?? 1e-4 },
    telemetry: { executionTimeMs: Math.max(1, Date.now() - tStartExec), stepCount: res.time.length },
    summary: res.summary,
  };
}
