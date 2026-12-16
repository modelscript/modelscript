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

export const cmgActionHandlers: Record<string, (ctx: LspActionContext, params?: LspActionParams) => Promise<unknown>> =
  {
    lint_cmg: textAction([], async (text) => {
      const { parseCmg, lintCmg } = await import("./index.js");
      return lintCmg(parseCmg(text));
    }),
    cmg_reservoir_solve: textAction(null, async (text, params) => {
      const { parseCmg, solveCmgReservoir } = await import("./index.js");
      return solveCmgReservoir(parseCmg(text), params?.options as Parameters<typeof solveCmgReservoir>[1]);
    }),
    cmg_to_dae: textAction(null, async (text, params) => {
      const { parseCmg, lowerCmgToDae } = await import("./index.js");
      const deck = parseCmg(text);
      const dae = lowerCmgToDae(deck, { modelName: params?.modelName });
      return {
        modelName: deck.title || "CmgReservoir",
        mode: deck.mode,
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }),
    cmg_to_modelica: textAction("", async (text, params) => {
      const { parseCmg, cmgToModelica } = await import("./index.js");
      return cmgToModelica(parseCmg(text), params?.modelName);
    }),
  };
