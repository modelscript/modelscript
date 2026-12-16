// SPDX-License-Identifier: AGPL-3.0-or-later

export interface LspActionContext {
  documentText?: string;
  [key: string]: unknown;
}

export interface LspActionParams {
  documentText?: string | undefined;
  uri?: string | undefined;
  modelName?: string | undefined;
  options?: unknown;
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

export const nexusActionHandlers: Record<
  string,
  (ctx: LspActionContext, params?: LspActionParams) => Promise<unknown>
> = {
  lint_nexus: textAction([], async (text) => {
    const { parseNexus, lintNexus } = await import("./index.js");
    return lintNexus(parseNexus(text));
  }),
  nexus_coupled_solve: textAction(null, async (text, params) => {
    const { parseNexus, solveCoupledNexus } = await import("./index.js");
    return solveCoupledNexus(parseNexus(text), params?.options as Parameters<typeof solveCoupledNexus>[1]);
  }),
  nexus_to_dae: textAction(null, async (text, params) => {
    const { parseNexus, lowerNexusToDae } = await import("./index.js");
    const deck = parseNexus(text);
    const dae = lowerNexusToDae(deck, { modelName: params?.modelName });
    return {
      modelName: params?.modelName ?? (deck.title || "NexusCoupledField"),
      variableCount: dae.variables().length,
      equationCount: dae.equations().length,
    };
  }),
  nexus_to_modelica: textAction("", async (text, params) => {
    const { parseNexus, nexusToModelica } = await import("./index.js");
    return nexusToModelica(parseNexus(text), params?.modelName);
  }),
};
