// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LspActionContext, LspActionParams } from "@modelscript/eclipse";

export type { LspActionContext, LspActionParams };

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

export const intersectActionHandlers: Record<
  string,
  (ctx: LspActionContext, params?: LspActionParams) => Promise<unknown>
> = {
  lint_intersect: textAction([], async (text) => {
    const { parseIntersect, lintIntersect } = await import("./index.js");
    return lintIntersect(parseIntersect(text));
  }),
  intersect_reservoir_solve: textAction(null, async (text, params) => {
    const { parseIntersect, solveIntersectReservoir } = await import("./index.js");
    return solveIntersectReservoir(
      parseIntersect(text),
      params?.options as Parameters<typeof solveIntersectReservoir>[1],
    );
  }),
  intersect_to_dae: textAction(null, async (text) => {
    const { parseIntersect, lowerIntersectToDae } = await import("./index.js");
    const deck = parseIntersect(text);
    const dae = lowerIntersectToDae(deck);
    return {
      modelName: deck.eclipse.title || "IntersectReservoir",
      variableCount: dae.variables().length,
      equationCount: dae.equations().length,
    };
  }),
  intersect_to_modelica: textAction("", async (text, params) => {
    const { parseIntersect, intersectToModelica } = await import("./index.js");
    return intersectToModelica(parseIntersect(text), params?.modelName);
  }),
};
