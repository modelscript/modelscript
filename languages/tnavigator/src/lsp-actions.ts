// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LspActionContext, LspActionParams } from "@modelscript/eclipse";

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

export const tnavigatorActionHandlers: Record<
  string,
  (ctx: LspActionContext, params?: LspActionParams) => Promise<unknown>
> = {
  lint_tnavigator: textAction([], async (text) => {
    const { parseTNavigator, lintTNavigator } = await import("./index.js");
    return lintTNavigator(parseTNavigator(text));
  }),
  tnavigator_uq_solve: textAction(null, async (text, params) => {
    const { parseTNavigator, runTNavigatorUncertaintyEnsemble } = await import("./index.js");
    return runTNavigatorUncertaintyEnsemble(
      parseTNavigator(text),
      params?.options as Parameters<typeof runTNavigatorUncertaintyEnsemble>[1],
    );
  }),
  tnavigator_to_dae: textAction(null, async (text) => {
    const { parseTNavigator, lowerTNavigatorToDae } = await import("./index.js");
    const parsed = parseTNavigator(text);
    const dae = lowerTNavigatorToDae(parsed);
    return {
      modelName: parsed.eclipse.title || "TNavigatorReservoir",
      variableCount: dae.variables().length,
      equationCount: dae.equations().length,
    };
  }),
  tnavigator_to_modelica: textAction("", async (text, params) => {
    const { parseTNavigator, tnavigatorToModelica } = await import("./index.js");
    return tnavigatorToModelica(parseTNavigator(text), params?.modelName);
  }),
};
