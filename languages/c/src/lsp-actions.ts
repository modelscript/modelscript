// SPDX-License-Identifier: AGPL-3.0-or-later

export interface LspActionContext {
  documentText?: string;
  [key: string]: unknown;
}

export interface LspActionParams {
  documentText?: string | undefined;
  uri?: string | undefined;
  startTime?: number | undefined;
  stopTime?: number | undefined;
  step?: number | undefined;
  dt?: number | undefined;
  duration?: number | undefined;
  durationSeconds?: number | undefined;
  modelName?: string | undefined;
  streamId?: string | undefined;
  cycles?: number | undefined;
  dtMs?: number | undefined;
  dataText?: string | undefined;
  definitionName?: string | undefined;
  allowSyntheticFallback?: boolean | undefined;
  strictNetlist?: boolean | undefined;
  strict?: boolean | undefined;
  durationSec?: number | undefined;
  timeStepSec?: number | undefined;
  verifyIeee2800?: boolean | undefined;
  exportComtrade?: boolean | undefined;
  exportOut?: boolean | undefined;
  consequenceClass?: 1 | 2 | 3 | undefined;
  theme?: "light" | "dark" | undefined;
  format?: string | undefined;
  q?: Record<string, number> | undefined;
  qd?: Record<string, number> | undefined;
  qdd?: Record<string, number> | undefined;
  gravity?: [number, number, number] | undefined;
  maxNadalYOverQ?: number | undefined;
  maxLateralForceYKn?: number | undefined;
  nominalAxleLoadQ0Kn?: number | undefined;
  sperlingVerticalWz?: number | undefined;
  sperlingHorizontalWz?: number | undefined;
  crossWindUnloadingRatio?: number | undefined;
  equivalentConicity?: number | undefined;
  options?: unknown;
  operatingPoint?: unknown;
  gateOptions?: unknown;
}

function textAction<T>(
  emptyFallback: T,
  fn: (text: string, params: LspActionParams, ctx: LspActionContext) => Promise<T> | T,
): (ctx: LspActionContext, params?: LspActionParams) => Promise<T> {
  return async (ctx: LspActionContext, params?: LspActionParams): Promise<T> => {
    const text = params?.documentText ?? ctx.documentText;
    if (!text) return emptyFallback;
    return fn(text, params ?? {}, ctx);
  };
}

export const cActionHandlers: Record<string, (ctx: LspActionContext, params?: LspActionParams) => Promise<unknown>> = {
  lint_c_file: textAction([], async (text) => {
    const { lintC } = await import("./index.js");
    return lintC(text);
  }),
  simulate_c: textAction(null, async (text, params) => {
    const { simulateCRoutine } = await import("./index.js");
    return simulateCRoutine(text, {
      startTime: params?.startTime ?? 0,
      stopTime: params?.stopTime ?? 1.0,
      dt: params?.dt ?? 0.01,
    });
  }),
  verify_c: textAction(null, async (text, params) => {
    const { verifyCRoutine } = await import("./index.js");
    return verifyCRoutine(text, params?.options as Parameters<typeof verifyCRoutine>[1]);
  }),
  lower_c_to_dae: textAction(null, async (text) => {
    const { lowerCToDae, preprocessCSegment } = await import("./index.js");
    const { DAEBuilder } = await import("@modelscript/runtime");
    const prep = preprocessCSegment(text);
    const builder = new DAEBuilder();
    const lowered = lowerCToDae(builder, prep.lines, "c_model");
    return {
      equationCount: lowered.equationCount,
      stateCount: lowered.stateVarIndices.length,
      referencedPorts: Array.from(prep.referencedPorts),
      assignedPorts: Array.from(prep.assignedPorts),
    };
  }),
};
