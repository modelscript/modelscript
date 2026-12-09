// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AstmE3012UmpResult, MachiningProgram, MachiningSegment, MachiningTool } from "@modelscript/cad";

/**
 * Configuration options for projecting an ASTM E3012 NIST UMP result into
 * a closed-loop 3-axis CNC machine-tool Modelica model.
 */
export interface UmpModelicaOptions {
  /** Optional Modelica model identifier (defaults to a sanitized identifier derived from `ump.programName`). */
  modelName?: string | undefined;
  /** Closed-loop 3-axis servo bandwidth in Hz (default: `25`). */
  servoBandwidthHz?: number | undefined;
  /** Spindle drivetrain efficiency in `(0, 1]` (default: `0.85`). */
  spindleEfficiency?: number | undefined;
  /** Whether to include the spindle thermal rise differential equation (default: `true`). */
  includeThermal?: boolean | undefined;
}

/**
 * Projected Modelica source and aggregate energy/power summary for an ASTM E3012 UMP run.
 */
export interface UmpModelicaProjectionResult {
  modelName: string;
  modelicaCode: string;
  summary: {
    totalEnergyKwh: number;
    cycleTimeSec: number;
    peakPowerKw: number;
  };
}

interface TelemetryBreakpoint {
  time: number;
  xMm: number;
  yMm: number;
  zMm: number;
  fxN: number;
  fyN: number;
  fzN: number;
  pCutKw: number;
  rpm: number;
}

const MAX_TELEMETRY_BREAKPOINTS = 80;
const DEFAULT_RAPID_FEED_MM_MIN = 12000;
const DEFAULT_CUT_FEED_MM_MIN = 500;
const DEFAULT_AXIS_STIFFNESS_N_MM = 50000.0;
const DEFAULT_IDLE_POWER_KW = 1.4;
const DEFAULT_SPINDLE_TARE_KW = 0.6;
const DEFAULT_THERMAL_CAPACITANCE_KJ_K = 4.5;
const DEFAULT_THERMAL_CONDUCTANCE_KW_K = 0.045;
const DEFAULT_AMBIENT_TEMP_C = 22.0;

function sanitizeModelicaIdent(rawName: string | undefined, fallback = "CNC_UMP_Model"): string {
  const trimmed = (rawName ?? "").trim();
  if (!trimmed) return fallback;
  let cleaned = trimmed.replace(/[^A-Za-z0-9_]/g, "_").replace(/_+/g, "_");
  cleaned = cleaned.replace(/^_+|_+$/g, "");
  if (!cleaned) return fallback;
  if (/^[0-9]/.test(cleaned)) {
    cleaned = `M_${cleaned}`;
  }
  return cleaned;
}

function formatReal(value: number, decimals = 6): string {
  const safe = Number.isFinite(value) ? value : 0;
  const rounded = Math.abs(safe) < 1e-12 ? 0 : Number(safe.toFixed(decimals));
  const str = String(rounded);
  if (str.includes(".") || str.includes("e") || str.includes("E")) {
    return str;
  }
  return `${str}.0`;
}

function buildTelemetryBreakpoints(ump: AstmE3012UmpResult): TelemetryBreakpoint[] {
  const telemetry = ump.telemetry;
  if (!telemetry || telemetry.length === 0) {
    const duration = Math.max(1.0, ump.outputs.cycleTimeSec || 1.0);
    return [
      { time: 0, xMm: 0, yMm: 0, zMm: 0, fxN: 0, fyN: 0, fzN: 0, pCutKw: 0, rpm: 0 },
      { time: duration, xMm: 0, yMm: 0, zMm: 0, fxN: 0, fyN: 0, fzN: 0, pCutKw: 0, rpm: 0 },
    ];
  }

  const toolDiameterMm = Math.max(0.5, ump.operations[0]?.toolDiameterMm ?? 10);
  const maxForceCap = Math.max(5000, ump.transformations.peakCuttingForceN * 1.5);

  const rawBreakpoints: TelemetryBreakpoint[] = [];
  for (let i = 0; i < telemetry.length; i++) {
    const pt = telemetry[i]!;
    const prev = i > 0 ? telemetry[i - 1]! : pt;
    const pCutKw = Math.max(0, pt.cutting_power_kW);
    let fxN = 0;
    let fyN = 0;
    let fzN = 0;

    if (pCutKw > 1e-6) {
      const rpm = Math.max(100, pt.spindle_rpm || 6000);
      const cuttingSpeedMPerSec = Math.max(0.1, (Math.PI * toolDiameterMm * rpm) / 60000);
      const fMag = Math.min(maxForceCap, (pCutKw * 1000) / cuttingSpeedMPerSec);

      const dx = pt.x_mm - prev.x_mm;
      const dy = pt.y_mm - prev.y_mm;
      const dz = pt.z_mm - prev.z_mm;
      const ds = Math.hypot(dx, dy, dz);
      if (ds > 1e-6) {
        let ux = dx / ds;
        let uy = dy / ds;
        let uz = dz / ds;
        if (Math.abs(uz) < 0.1) {
          uz += 0.3;
          const norm = Math.hypot(ux, uy, uz) || 1;
          ux /= norm;
          uy /= norm;
          uz /= norm;
        }
        fxN = fMag * ux;
        fyN = fMag * uy;
        fzN = fMag * uz;
      } else {
        fzN = fMag;
      }
    }

    const bp: TelemetryBreakpoint = {
      time: pt.time,
      xMm: pt.x_mm,
      yMm: pt.y_mm,
      zMm: pt.z_mm,
      fxN,
      fyN,
      fzN,
      pCutKw,
      rpm: pt.spindle_rpm,
    };

    const last = rawBreakpoints[rawBreakpoints.length - 1];
    if (last && bp.time <= last.time + 1e-7) {
      // Keep the latest state at identical timestamp so time remains strictly increasing
      rawBreakpoints[rawBreakpoints.length - 1] = { ...bp, time: last.time };
    } else {
      rawBreakpoints.push(bp);
    }
  }

  if (rawBreakpoints.length === 1) {
    const only = rawBreakpoints[0]!;
    const endTime = Math.max(only.time + 1.0, ump.outputs.cycleTimeSec || only.time + 1.0);
    return [only, { ...only, time: endTime }];
  }

  if (rawBreakpoints.length <= MAX_TELEMETRY_BREAKPOINTS) {
    return rawBreakpoints;
  }

  const downsampled: TelemetryBreakpoint[] = [];
  const lastIdx = rawBreakpoints.length - 1;
  for (let k = 0; k < MAX_TELEMETRY_BREAKPOINTS; k++) {
    const idx = Math.min(lastIdx, Math.round((k * lastIdx) / (MAX_TELEMETRY_BREAKPOINTS - 1)));
    const cand = rawBreakpoints[idx]!;
    const prev = downsampled[downsampled.length - 1];
    if (!prev || cand.time > prev.time + 1e-7) {
      downsampled.push(cand);
    }
  }
  const finalPt = rawBreakpoints[lastIdx]!;
  if (downsampled[downsampled.length - 1]!.time < finalPt.time - 1e-7) {
    downsampled[downsampled.length - 1] = finalPt;
  }
  return downsampled;
}

function buildPiecewiseLinearExpr(
  breakpoints: readonly TelemetryBreakpoint[],
  selector: (bp: TelemetryBreakpoint) => number,
): string {
  if (breakpoints.length === 0) return "0.0";
  const first = breakpoints[0]!;
  const firstVal = selector(first);
  if (breakpoints.length === 1) {
    return formatReal(firstVal);
  }

  let allEqual = true;
  for (let i = 1; i < breakpoints.length; i++) {
    if (Math.abs(selector(breakpoints[i]!) - firstVal) > 1e-9) {
      allEqual = false;
      break;
    }
  }
  if (allEqual) {
    return formatReal(firstVal);
  }

  const lines: string[] = [];
  lines.push(`if time <= ${formatReal(first.time)} then ${formatReal(firstVal)}`);

  for (let i = 0; i < breakpoints.length - 1; i++) {
    const a = breakpoints[i]!;
    const b = breakpoints[i + 1]!;
    const va = selector(a);
    const vb = selector(b);
    const dt = b.time - a.time;
    let segExpr: string;
    if (Math.abs(vb - va) < 1e-9 || dt <= 1e-9) {
      segExpr = formatReal(va);
    } else {
      const slope = (vb - va) / dt;
      const offset = a.time === 0 ? "time" : `(time - ${formatReal(a.time)})`;
      segExpr = `${formatReal(va)} + (${formatReal(slope)}) * ${offset}`;
    }
    lines.push(`    elseif time < ${formatReal(b.time)} then ${segExpr}`);
  }

  const lastVal = selector(breakpoints[breakpoints.length - 1]!);
  lines.push(`    else ${formatReal(lastVal)}`);
  return lines.join("\n");
}

/**
 * Projects an ASTM E3012 NIST Unit Manufacturing Process (`AstmE3012UmpResult`) into
 * a self-contained closed-loop 3-axis CNC machine-tool mechatronics Modelica `model`.
 */
export function projectUmpToModelica(
  ump: AstmE3012UmpResult,
  options: UmpModelicaOptions = {},
): UmpModelicaProjectionResult {
  const modelName = sanitizeModelicaIdent(options.modelName ?? `CNC_${ump.programName}`);
  const servoBandwidthHz = Math.max(0.5, options.servoBandwidthHz ?? 25.0);
  const spindleEfficiency = Math.min(0.99, Math.max(0.1, options.spindleEfficiency ?? 0.85));
  const includeThermal = options.includeThermal ?? true;

  const breakpoints = buildTelemetryBreakpoints(ump);
  const startPt = breakpoints[0]!;
  const endPt = breakpoints[breakpoints.length - 1]!;
  const cycleTimeSec = Math.max(endPt.time, ump.outputs.cycleTimeSec || 0, 1e-3);

  const xExpr = buildPiecewiseLinearExpr(breakpoints, (b) => b.xMm);
  const yExpr = buildPiecewiseLinearExpr(breakpoints, (b) => b.yMm);
  const zExpr = buildPiecewiseLinearExpr(breakpoints, (b) => b.zMm);
  const fxExpr = buildPiecewiseLinearExpr(breakpoints, (b) => b.fxN);
  const fyExpr = buildPiecewiseLinearExpr(breakpoints, (b) => b.fyN);
  const fzExpr = buildPiecewiseLinearExpr(breakpoints, (b) => b.fzN);
  const pCutExpr = buildPiecewiseLinearExpr(breakpoints, (b) => b.pCutKw);

  let peakBpPowerKw = 0;
  for (const bp of breakpoints) {
    const tare = bp.pCutKw > 1e-6 || bp.rpm > 0 ? DEFAULT_SPINDLE_TARE_KW : 0;
    const p = DEFAULT_IDLE_POWER_KW + tare + bp.pCutKw / spindleEfficiency;
    if (p > peakBpPowerKw) peakBpPowerKw = p;
  }
  const peakFromUmp =
    ump.transformations.peakCuttingPowerKw > 0
      ? DEFAULT_IDLE_POWER_KW + DEFAULT_SPINDLE_TARE_KW + ump.transformations.peakCuttingPowerKw / spindleEfficiency
      : DEFAULT_IDLE_POWER_KW;
  const peakPowerKw = Number(Math.max(peakBpPowerKw, peakFromUmp).toFixed(4));

  const totalEnergyKwh = Number(
    (ump.outputs.idleAndSpindleEnergyKwh + ump.outputs.activeCuttingEnergyKwh / spindleEfficiency).toFixed(5),
  );

  const lines: string[] = [
    `model ${modelName} "Closed-loop 3-axis CNC mechatronics model (ASTM E3012 UMP: ${ump.programName.replace(/"/g, "'")})"`,
    `  // Servo, spindle, and thermal parameters`,
    `  parameter Real f_bw = ${formatReal(servoBandwidthHz)} "Servo closed-loop bandwidth [Hz]";`,
    `  parameter Real tau_servo = 1.0 / (2.0 * 3.141592653589793 * f_bw) "Servo lag time constant [s]";`,
    `  parameter Real k_axis = ${formatReal(DEFAULT_AXIS_STIFFNESS_N_MM)} "3-axis drive structural stiffness [N/mm]";`,
    `  parameter Real eta_spindle = ${formatReal(spindleEfficiency)} "Spindle drivetrain efficiency [-]";`,
    `  parameter Real P_idle = ${formatReal(DEFAULT_IDLE_POWER_KW)} "Machine controller and pump idle power [kW]";`,
    `  parameter Real P_spindle_base = ${formatReal(DEFAULT_SPINDLE_TARE_KW)} "Spindle no-load tare power [kW]";`,
  ];

  if (includeThermal) {
    lines.push(
      `  parameter Real C_th = ${formatReal(DEFAULT_THERMAL_CAPACITANCE_KJ_K)} "Spindle thermal capacitance [kJ/K]";`,
      `  parameter Real G_th = ${formatReal(DEFAULT_THERMAL_CONDUCTANCE_KW_K)} "Spindle thermal conductance [kW/K]";`,
      `  parameter Real T_amb = ${formatReal(DEFAULT_AMBIENT_TEMP_C)} "Ambient shop temperature [degC]";`,
    );
  }

  lines.push(
    ``,
    `  // Commanded toolpath setpoints & cutting loads (${breakpoints.length} telemetry breakpoints)`,
    `  Real x_ref(unit = "mm") "Commanded X position [mm]";`,
    `  Real y_ref(unit = "mm") "Commanded Y position [mm]";`,
    `  Real z_ref(unit = "mm") "Commanded Z position [mm]";`,
    `  Real F_x(unit = "N") "X-axis cutting force [N]";`,
    `  Real F_y(unit = "N") "Y-axis cutting force [N]";`,
    `  Real F_z(unit = "N") "Z-axis cutting force [N]";`,
    `  Real P_cut(unit = "kW") "Active cutting mechanical power [kW]";`,
    ``,
    `  // 3-axis servo drive states & following error`,
    `  Real x_act(start = ${formatReal(startPt.xMm)}, fixed = true, unit = "mm") "Actual X servo position [mm]";`,
    `  Real y_act(start = ${formatReal(startPt.yMm)}, fixed = true, unit = "mm") "Actual Y servo position [mm]";`,
    `  Real z_act(start = ${formatReal(startPt.zMm)}, fixed = true, unit = "mm") "Actual Z servo position [mm]";`,
    `  Real e_x(unit = "mm") "X-axis following error [mm]";`,
    `  Real e_y(unit = "mm") "Y-axis following error [mm]";`,
    `  Real e_z(unit = "mm") "Z-axis following error [mm]";`,
    ``,
    `  // Spindle electrical power & regenerative DC bus energy balance`,
    `  Real P_spindle_tare(unit = "kW") "Spindle tare power [kW]";`,
    `  Real P_elec(unit = "kW") "Total electrical bus power [kW]";`,
    `  Real E_kWh(start = 0.0, fixed = true, unit = "kW.h") "Cumulative electrical energy [kWh]";`,
  );

  if (includeThermal) {
    lines.push(
      `  Real T_spindle(start = ${formatReal(DEFAULT_AMBIENT_TEMP_C)}, fixed = true, unit = "degC") "Spindle cutting-zone temperature [degC]";`,
    );
  }

  lines.push(
    ``,
    `equation`,
    `  // Piecewise linear-interpolated setpoint & cutting-force tables`,
    `  x_ref = ${xExpr};`,
    `  y_ref = ${yExpr};`,
    `  z_ref = ${zExpr};`,
    `  F_x = ${fxExpr};`,
    `  F_y = ${fyExpr};`,
    `  F_z = ${fzExpr};`,
    `  P_cut = ${pCutExpr};`,
    ``,
    `  // 3-axis closed-loop servo drive position & compliance lag`,
    `  tau_servo * der(x_act) + x_act = x_ref - F_x / k_axis;`,
    `  tau_servo * der(y_act) + y_act = y_ref - F_y / k_axis;`,
    `  tau_servo * der(z_act) + z_act = z_ref - F_z / k_axis;`,
    `  e_x = x_ref - x_act;`,
    `  e_y = y_ref - y_act;`,
    `  e_z = z_ref - z_act;`,
    ``,
    `  // Spindle electrical power & DC bus energy accumulation`,
    `  P_spindle_tare = if P_cut > 1e-6 then P_spindle_base else 0.0;`,
    `  P_elec = P_idle + P_spindle_tare + P_cut / eta_spindle;`,
    `  der(E_kWh) = P_elec / 3600.0;`,
  );

  if (includeThermal) {
    lines.push(
      ``,
      `  // Thermal spindle/cutting-zone rise`,
      `  C_th * der(T_spindle) = (1.0 - eta_spindle) * P_cut - G_th * (T_spindle - T_amb);`,
    );
  }

  lines.push(
    ``,
    `  annotation(experiment(StartTime = 0.0, StopTime = ${formatReal(cycleTimeSec, 4)}, Tolerance = 1e-4, NumberOfIntervals = 200));`,
    `end ${modelName};`,
  );

  return {
    modelName,
    modelicaCode: lines.join("\n"),
    summary: {
      totalEnergyKwh,
      cycleTimeSec: Number(cycleTimeSec.toFixed(4)),
      peakPowerKw,
    },
  };
}

function interpolateTrajectoryPoint(
  sortedTrajectory: ReadonlyArray<{ time: number; x_mm: number; y_mm: number; z_mm: number }>,
  t: number,
): [number, number, number] {
  if (sortedTrajectory.length === 0) return [0, 0, 0];
  const first = sortedTrajectory[0]!;
  if (sortedTrajectory.length === 1 || t <= first.time) {
    return [first.x_mm, first.y_mm, first.z_mm];
  }
  const last = sortedTrajectory[sortedTrajectory.length - 1]!;
  if (t >= last.time) {
    return [last.x_mm, last.y_mm, last.z_mm];
  }

  let lo = 0;
  let hi = sortedTrajectory.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedTrajectory[mid]!.time <= t) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const a = sortedTrajectory[lo]!;
  const b = sortedTrajectory[hi]!;
  const dt = b.time - a.time;
  const u = dt > 1e-12 ? (t - a.time) / dt : 0;
  return [a.x_mm + (b.x_mm - a.x_mm) * u, a.y_mm + (b.y_mm - a.y_mm) * u, a.z_mm + (b.z_mm - a.z_mm) * u];
}

function cloneTools(tools: Readonly<Record<number, MachiningTool>>): Record<number, MachiningTool> {
  const cloned: Record<number, MachiningTool> = {};
  for (const [key, tool] of Object.entries(tools)) {
    cloned[Number(key)] = { ...tool };
  }
  return cloned;
}

/**
 * Maps a simulated Modelica `(time, x_mm, y_mm, z_mm)` trajectory back onto a
 * `MachiningProgram` so `MillingSimulator3D` / `HeightfieldMillingEngine` can
 * visualize closed-loop servo following error and chatter while preserving stock and tools.
 */
export function applyModelicaTrajectoryToMachining(
  program: MachiningProgram,
  trajectory: ReadonlyArray<{ time: number; x_mm: number; y_mm: number; z_mm: number }>,
): MachiningProgram {
  const clonedStock = {
    min: [...program.stock.min] as [number, number, number],
    max: [...program.stock.max] as [number, number, number],
    ...(program.stock.material !== undefined ? { material: program.stock.material } : {}),
  };
  const clonedTools = cloneTools(program.tools);

  if (trajectory.length === 0) {
    return {
      name: program.name,
      format: program.format,
      units: program.units,
      stock: clonedStock,
      tools: clonedTools,
      segments: program.segments.map((s) => ({
        ...s,
        start: [...s.start] as [number, number, number],
        end: [...s.end] as [number, number, number],
      })),
    };
  }

  const sortedTraj = [...trajectory].sort((a, b) => a.time - b.time);

  if (program.segments.length === 0) {
    const firstToolId = Number(Object.keys(clonedTools)[0] ?? 1);
    const synthSegments: MachiningSegment[] = [];
    for (let i = 1; i < sortedTraj.length; i++) {
      const a = sortedTraj[i - 1]!;
      const b = sortedTraj[i]!;
      synthSegments.push({
        kind: "cut",
        start: [a.x_mm, a.y_mm, a.z_mm],
        end: [b.x_mm, b.y_mm, b.z_mm],
        toolId: firstToolId,
        feedRate: DEFAULT_CUT_FEED_MM_MIN,
      });
    }
    return {
      name: program.name,
      format: program.format,
      units: program.units,
      stock: clonedStock,
      tools: clonedTools,
      segments: synthSegments,
    };
  }

  // Compute nominal cumulative timestamps for each original segment
  const segTimes: Array<{ t0: number; t1: number; seg: MachiningSegment }> = [];
  let elapsed = 0;
  for (const seg of program.segments) {
    const len = Math.hypot(seg.end[0] - seg.start[0], seg.end[1] - seg.start[1], seg.end[2] - seg.start[2]);
    const feed =
      seg.kind === "rapid" ? DEFAULT_RAPID_FEED_MM_MIN : Math.max(10, seg.feedRate ?? DEFAULT_CUT_FEED_MM_MIN);
    const dt = len > 1e-6 ? len / (feed / 60) : 0.01;
    segTimes.push({ t0: elapsed, t1: elapsed + dt, seg });
    elapsed += dt;
  }

  const trajStart = sortedTraj[0]!.time;
  const trajSpan = sortedTraj[sortedTraj.length - 1]!.time - trajStart;
  const timeScale = elapsed > 1e-9 && trajSpan > 1e-9 ? trajSpan / elapsed : 1.0;

  const newSegments: MachiningSegment[] = [];
  for (const entry of segTimes) {
    const tMap0 = trajStart + entry.t0 * timeScale;
    const tMap1 = trajStart + entry.t1 * timeScale;

    const sampleTimes: number[] = [tMap0];
    for (const pt of sortedTraj) {
      if (pt.time > tMap0 + 1e-7 && pt.time < tMap1 - 1e-7) {
        const lastSample = sampleTimes[sampleTimes.length - 1]!;
        if (pt.time > lastSample + 1e-7) {
          sampleTimes.push(pt.time);
        }
      }
    }
    sampleTimes.push(tMap1);

    for (let k = 0; k < sampleTimes.length - 1; k++) {
      const p0 = interpolateTrajectoryPoint(sortedTraj, sampleTimes[k]!);
      const p1 = interpolateTrajectoryPoint(sortedTraj, sampleTimes[k + 1]!);
      newSegments.push({
        kind: entry.seg.kind,
        start: p0,
        end: p1,
        toolId: entry.seg.toolId,
        feedRate: entry.seg.feedRate,
        spindleRpm: entry.seg.spindleRpm,
        opLabel: entry.seg.opLabel,
        sourceLine: entry.seg.sourceLine,
      });
    }
  }

  return {
    name: program.name,
    format: program.format,
    units: program.units,
    stock: clonedStock,
    tools: clonedTools,
    segments: newSegments,
  };
}
