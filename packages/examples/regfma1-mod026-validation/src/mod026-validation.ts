// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  ResultBuilder,
  rmse,
  type KernelContext,
  type KernelInput,
  type KernelResult,
  type WaveformInput,
} from "@modelscript/sdk";

interface ComtradeChannel {
  name: string;
  a: number;
  b: number;
}

interface ParsedComtradeCff {
  timeSec: number[];
  channels: Record<string, number[]>;
}

/**
 * Lightweight IEEE C37.111-2013 single-file COMTRADE (.cff) ASCII parser
 * for MOD-026 PMU/DFR field step-response overlays.
 */
function parseComtradeCff(text: string): ParsedComtradeCff {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const cfgIdx = lines.findIndex((l) => /^---\s*file type:\s*CFG\s*---$/i.test(l));
  const datIdx = lines.findIndex((l) => /^---\s*file type:\s*DAT\s*---$/i.test(l));
  if (cfgIdx < 0 || datIdx < 0) {
    throw new Error("Invalid .cff COMTRADE file: missing CFG/DAT section markers.");
  }

  const cfgLines = lines.slice(cfgIdx + 1, datIdx).filter(Boolean);
  const countParts = (cfgLines[1] ?? "").split(",");
  const analogCount = Number.parseInt((countParts[1] ?? "0").replace(/[^0-9]/g, ""), 10);
  const channelsMeta: ComtradeChannel[] = [];
  for (let i = 0; i < analogCount; i++) {
    const parts = (cfgLines[2 + i] ?? "").split(",");
    channelsMeta.push({
      name: (parts[1] ?? `ch${i + 1}`).trim(),
      a: Number.parseFloat(parts[5] ?? "1") || 1,
      b: Number.parseFloat(parts[6] ?? "0") || 0,
    });
  }

  const timeSec: number[] = [];
  const channels: Record<string, number[]> = {};
  for (const ch of channelsMeta) channels[ch.name] = [];

  for (const line of lines.slice(datIdx + 1)) {
    if (!line || line.startsWith("---")) continue;
    const parts = line.split(",");
    if (parts.length < 2 + channelsMeta.length) continue;
    const tsUs = Number.parseFloat(parts[1] ?? "0");
    if (!Number.isFinite(tsUs)) continue;
    timeSec.push(tsUs * 1e-6);
    channelsMeta.forEach((ch, idx) => {
      const raw = Number.parseFloat(parts[2 + idx] ?? "0");
      channels[ch.name]!.push(raw * ch.a + ch.b);
    });
  }

  return { timeSec, channels };
}

function interpolateSeries(wave: WaveformInput, targetTimes: readonly number[]): number[] {
  const xs = wave.x;
  const ys = wave.y;
  if (xs.length === 0) return targetTimes.map(() => 0);
  return targetTimes.map((t) => {
    if (t <= xs[0]!) return ys[0]!;
    if (t >= xs[xs.length - 1]!) return ys[ys.length - 1]!;
    let lo = 0;
    let hi = xs.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (xs[mid]! <= t) lo = mid;
      else hi = mid;
    }
    const span = xs[hi]! - xs[lo]!;
    const frac = span > 1e-12 ? (t - xs[lo]!) / span : 0;
    return ys[lo]! + frac * (ys[hi]! - ys[lo]!);
  });
}

function pickWaveform(waves: Record<string, WaveformInput>, names: readonly string[]): WaveformInput | undefined {
  for (const n of names) {
    if (waves[n]) return waves[n];
  }
  const lowerEntries = Object.entries(waves).map(([k, v]) => [k.toLowerCase(), v] as const);
  for (const n of names) {
    const nl = n.toLowerCase();
    const hit = lowerEntries.find(([k]) => k === nl || k.endsWith(`.${nl}`));
    if (hit) return hit[1];
  }
  return undefined;
}

/**
 * NERC MOD-026 Voltage Step Validation Kernel:
 * Simulates either the open Modelica REGFMA1Light equivalent (`models/REGFMA1Light.mo`)
 * or a vendor black-box DLL-wrapped FMU (`--param Mod026StepValidation.fmuPath=...`),
 * overlays `v_t` and `q_out` against COMTRADE field data (`data/mod026_field_step.cff`),
 * and reports RMSE + max residual compliance metrics.
 */
export async function mod026StepValidation(input: KernelInput, ctx: KernelContext): Promise<KernelResult> {
  const modelFile = String(input.parameters["modelFile"] ?? "models/REGFMA1Light.mo");
  const fmuPath = typeof input.parameters["fmuPath"] === "string" ? input.parameters["fmuPath"].trim() : "";
  const comtradeFile = String(input.parameters["comtradeFile"] ?? "data/mod026_field_step.cff");
  const maxVRmsePu = Number(input.parameters["maxVRmsePu"] ?? 0.01);
  const maxQRmsePu = Number(input.parameters["maxQRmsePu"] ?? 0.05);
  const maxVErrPu = Number(input.parameters["maxVErrPu"] ?? 0.02);

  const targetModel = fmuPath.length > 0 ? fmuPath : modelFile;
  const modelSource = fmuPath.length > 0 ? "fmu-blackbox" : "modelica-regfma1";

  ctx.progress(20, `Loading COMTRADE field recording ${comtradeFile}`);
  const cffText = await ctx.readFile(comtradeFile);
  const field = parseComtradeCff(cffText);
  const fieldVt = field.channels["v_t"] ?? [];
  const fieldQ = field.channels["q_out"] ?? [];
  const sampleCount = field.timeSec.length;

  ctx.progress(50, `Simulating ${targetModel} (${modelSource}) for MOD-026 +5% voltage step`);
  const stopTime = field.timeSec[field.timeSec.length - 1] ?? 2.0;
  const waves = await ctx.simulate(targetModel, { stopTime, stepSize: 0.01 });

  const simVtWave = pickWaveform(waves, ["v_t", "Vt", "v_poi"]);
  const simQWave = pickWaveform(waves, ["q_out", "Q", "q_poi"]);
  if (!simVtWave || !simQWave) {
    return new ResultBuilder("mod026StepValidation")
      .status(false)
      .metric("sampleCount", sampleCount)
      .metric("vRmsePu", 999)
      .metric("qRmsePu", 999)
      .metric("vMaxErrPu", 999)
      .summary(`Simulation of '${targetModel}' did not emit expected 'v_t' and 'q_out' trajectories.`)
      .build();
  }

  const simVtInterp = interpolateSeries(simVtWave, field.timeSec);
  const simQInterp = interpolateSeries(simQWave, field.timeSec);

  const vRmsePu = rmse(simVtInterp, fieldVt);
  const qRmsePu = rmse(simQInterp, fieldQ);
  const vMaxErrPu = simVtInterp.reduce((m, val, i) => Math.max(m, Math.abs(val - (fieldVt[i] ?? 0))), 0);
  const finalVtPu = simVtInterp[simVtInterp.length - 1] ?? 0;
  const finalQPu = simQInterp[simQInterp.length - 1] ?? 0;

  await ctx.writeArtifact(
    "reports/mod026-validation.json",
    JSON.stringify(
      {
        modelSource,
        targetModel,
        comtradeFile,
        sampleCount,
        vRmsePu,
        qRmsePu,
        vMaxErrPu,
        finalVtPu,
        finalQPu,
        overlay: field.timeSec.map((t, i) => ({
          tSec: t,
          fieldVtPu: fieldVt[i],
          simVtPu: Number(simVtInterp[i]!.toFixed(5)),
          fieldQPu: fieldQ[i],
          simQPu: Number(simQInterp[i]!.toFixed(5)),
        })),
      },
      null,
      2,
    ),
  );

  const ok = vRmsePu <= maxVRmsePu && qRmsePu <= maxQRmsePu && vMaxErrPu <= maxVErrPu && sampleCount >= 10;
  return new ResultBuilder("mod026StepValidation")
    .status(ok)
    .metric("sampleCount", sampleCount)
    .metric("vRmsePu", vRmsePu)
    .metric("qRmsePu", qRmsePu)
    .metric("vMaxErrPu", vMaxErrPu)
    .metric("finalVtPu", finalVtPu)
    .metric("finalQPu", finalQPu)
    .summary(
      `MOD-026 (${modelSource}): V_RMSE=${vRmsePu.toFixed(4)} pu (max ${vMaxErrPu.toFixed(4)} pu), Q_RMSE=${qRmsePu.toFixed(4)} pu across ${sampleCount} COMTRADE pts`,
    )
    .build();
}
