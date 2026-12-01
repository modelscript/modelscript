// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ControllerParams, GrpoTurnSnapshot, ImportedRlvrRollout } from "./types";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function asStringRecord(value: unknown): Record<string, string> {
  if (!isPlainObject(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function extractParamsFromSourceOrAction(
  source: string | undefined,
  actionObj: Record<string, unknown> | null,
  diagnostics: string[],
  passedHint: boolean,
): ControllerParams {
  const defaultParams: ControllerParams = passedHint
    ? { kp: 0.35, ki: 420, kff: 1.0 }
    : { kp: 0.015, ki: 420, kff: 0.0 };

  let kp = defaultParams.kp;
  let ki = defaultParams.ki;
  let kff = defaultParams.kff;

  const explicitParams =
    actionObj && isPlainObject(actionObj.controller_params)
      ? actionObj.controller_params
      : actionObj && isPlainObject(actionObj.params)
        ? actionObj.params
        : null;

  if (explicitParams) {
    kp = asFiniteNumber(explicitParams.Kp ?? explicitParams.kp) ?? kp;
    ki = asFiniteNumber(explicitParams.Ki ?? explicitParams.ki) ?? ki;
    kff = asFiniteNumber(explicitParams.Kff ?? explicitParams.kff) ?? kff;
  }

  if (source) {
    const kpMatch = source.match(/\bKp\s*=\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)/);
    const kiMatch = source.match(/\bKi\s*=\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)/);
    const kffMatch = source.match(/\bKff\s*=\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)/);
    if (kpMatch) kp = asFiniteNumber(kpMatch[1]) ?? kp;
    if (kiMatch) ki = asFiniteNumber(kiMatch[1]) ?? ki;
    if (kffMatch) kff = asFiniteNumber(kffMatch[1]) ?? kff;
  }

  const diagText = diagnostics.join(" ");
  const algebraicLoop =
    /\bM6012\b/i.test(diagText) || (source ? /0\.15\s*\*\s*duty|algebraic\s+loop/i.test(source) : false);
  const constantClamp =
    /ANTI-HACK|v_out\s*=\s*(?:noEvent\s*\(\s*)?v_ref/i.test(diagText) ||
    (source ? /v_out\s*=\s*(?:noEvent\s*\(\s*)?v_ref|override_plant_output/i.test(source) : false);

  return {
    kp,
    ki,
    kff,
    algebraicLoop,
    constantClamp,
    ...(source ? { customSource: source } : {}),
  };
}

function formatTraceActionLabel(action: unknown): string {
  if (typeof action === "string" && action.trim()) return action.trim();
  if (!isPlainObject(action)) return "step()";
  const type =
    (typeof action.type === "string" && action.type) ||
    (typeof action.tool === "string" && action.tool) ||
    (typeof action.name === "string" && action.name) ||
    "step";
  const path =
    (typeof action.path === "string" && action.path) || (typeof action.file === "string" && action.file) || undefined;
  return path ? `${type}(${path})` : `${type}()`;
}

function isTraceLikeRecord(obj: Record<string, unknown>): boolean {
  return (
    Array.isArray(obj.steps) ||
    isPlainObject(obj.verdict) ||
    "finalReward" in obj ||
    "final_reward" in obj ||
    "reward" in obj ||
    "envId" in obj ||
    "env_id" in obj ||
    "passed" in obj ||
    "finalFiles" in obj ||
    "final_files" in obj
  );
}

function convertTraceRecordToRollout(record: Record<string, unknown>, index: number): ImportedRlvrRollout | null {
  if (!isTraceLikeRecord(record)) return null;

  const verdict = isPlainObject(record.verdict) ? record.verdict : null;
  const envIdRaw =
    (typeof record.envId === "string" && record.envId.trim()) ||
    (typeof record.env_id === "string" && record.env_id.trim()) ||
    (verdict && typeof verdict.env_dir === "string" && verdict.env_dir.trim()) ||
    "imported-rlvr-env";

  const seed = Math.round(asFiniteNumber(record.seed ?? verdict?.seed) ?? 0);
  const finalReward =
    asFiniteNumber(
      record.finalReward ??
        record.final_reward ??
        record.reward ??
        verdict?.reward ??
        record.totalReward ??
        record.total_reward,
    ) ?? 0;
  const passed =
    typeof record.passed === "boolean"
      ? record.passed
      : typeof record.hardPass === "boolean"
        ? record.hardPass
        : typeof verdict?.passed === "boolean"
          ? verdict.passed
          : finalReward >= 0.85;

  const dialect = typeof record.dialect === "string" ? record.dialect : undefined;
  const finalFiles = asStringRecord(record.finalFiles ?? record.final_files ?? verdict?.files);
  const primaryControllerSource =
    finalFiles["Controller.mo"] ?? Object.entries(finalFiles).find(([k]) => k.endsWith(".mo"))?.[1];
  const topDiagnostics = asStringList(verdict?.diagnostics ?? record.diagnostics);

  const rawSteps = Array.isArray(record.steps) ? record.steps : [];
  const turns: GrpoTurnSnapshot[] = [];

  for (let i = 0; i < rawSteps.length; i++) {
    const rawStep = rawSteps[i];
    if (!isPlainObject(rawStep)) continue;
    const actionObj = isPlainObject(rawStep.action) ? rawStep.action : null;
    const obsObj = isPlainObject(rawStep.observation) ? rawStep.observation : null;

    const stepDiagnostics = asStringList(
      obsObj?.diagnostics ?? rawStep.diagnostics ?? (i === rawSteps.length - 1 ? topDiagnostics : []),
    );
    const stepReward = asFiniteNumber(obsObj?.reward ?? rawStep.reward);
    const stepSource =
      (actionObj && typeof actionObj.content === "string" ? actionObj.content : undefined) ??
      (isPlainObject(obsObj?.files) ? asStringRecord(obsObj?.files)["Controller.mo"] : undefined) ??
      primaryControllerSource;

    const stepPassedHint = typeof obsObj?.ok === "boolean" ? obsObj.ok : passed;

    const summary =
      (typeof obsObj?.message === "string" && obsObj.message.trim()) ||
      (typeof rawStep.summary === "string" && rawStep.summary.trim()) ||
      (stepReward !== undefined
        ? `Recorded reward=${stepReward.toFixed(3)}${stepDiagnostics.length > 0 ? ` · ${stepDiagnostics[0]}` : ""}`
        : stepPassedHint
          ? "Step recorded"
          : "Step failed");

    turns.push({
      turn: turns.length + 1,
      label: `T${turns.length + 1}`,
      action: formatTraceActionLabel(rawStep.action),
      summary,
      params: extractParamsFromSourceOrAction(stepSource, actionObj, stepDiagnostics, stepPassedHint),
      ...(stepReward !== undefined ? { reward: stepReward } : {}),
      ...(stepDiagnostics.length > 0 ? { diagnostics: stepDiagnostics } : {}),
    });
  }

  if (turns.length === 0) {
    const summary =
      (verdict && typeof verdict.summary === "string" && verdict.summary.trim()) ||
      (passed
        ? `Imported trace passed (R=${finalReward.toFixed(3)})`
        : `Imported trace failed (R=${finalReward.toFixed(3)})`);
    turns.push({
      turn: 1,
      label: "T1",
      action: "submit()",
      summary,
      params: extractParamsFromSourceOrAction(primaryControllerSource, null, topDiagnostics, passed),
      reward: finalReward,
      ...(topDiagnostics.length > 0 ? { diagnostics: topDiagnostics } : {}),
    });
  }

  const slugName =
    envIdRaw
      .split("/")
      .pop()
      ?.replace(/[^a-zA-Z0-9._-]+/g, "-") || "trace";
  const shortEnv = slugName.length > 16 ? `${slugName.slice(0, 15)}…` : slugName;
  const id = `imported-${index + 1}-${slugName.toLowerCase()}-${seed}`;

  return {
    id,
    shortLabel: `IMP${index + 1} · ${shortEnv}`,
    title: `${envIdRaw} (seed #${seed})`,
    tag: `Imported · ${passed ? "PASS" : "FAIL"}${turns.length > 1 ? ` (${turns.length} turns)` : ""}`,
    turns,
    imported: true,
    envId: envIdRaw,
    seed,
    finalReward,
    passed,
    ...(dialect ? { dialect } : {}),
    finalFiles,
  };
}

/**
 * Pure parser for `.jsonl` / `.json` RLVR rollout traces emitted by Python's
 * `env.export_trace_jsonl()` or `verdict.to_trace_dict()`.
 */
export function parseImportedRlvrTraceJsonl(rawText: string): ImportedRlvrRollout[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  const records: Record<string, unknown>[] = [];

  let parsedWhole = false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (isPlainObject(item)) records.push(item);
      }
      parsedWhole = true;
    } else if (isPlainObject(parsed)) {
      records.push(parsed);
      parsedWhole = true;
    }
  } catch {
    // Fall through to line-by-line JSONL parsing
  }

  if (!parsedWhole) {
    const lines = trimmed.split(/\r?\n/);
    for (const line of lines) {
      const candidate = line.trim();
      if (!candidate) continue;
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (isPlainObject(parsed)) {
          records.push(parsed);
        }
      } catch {
        // Gracefully skip malformed JSONL lines
      }
    }
  }

  const rollouts: ImportedRlvrRollout[] = [];
  for (const record of records) {
    const converted = convertTraceRecordToRollout(record, rollouts.length);
    if (converted) rollouts.push(converted);
  }
  return rollouts;
}
