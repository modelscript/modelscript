// SPDX-License-Identifier: AGPL-3.0-or-later

import { ExprKind } from "@modelscript/dsl";
import { DAEBuilder } from "@modelscript/runtime";
import type { SyntaxNode } from "../../../../src-gen/bindings.js";
import type { FlatteningState } from "../../support/state.js";
import type { LoweringContext } from "../../types.js";
import { stripLeadingDots } from "../cst-utils.js";
import { lowerBuiltinFunctionCall } from "./builtin-calls.js";
import { collectFunctionCallArgs, validatePreBuiltinCall } from "./function-calls/arguments.js";
import { lowerBuiltinPostAndScalarMath } from "./function-calls/builtin-post-and-math.js";
import { lowerOperatorOrConversionCall } from "./function-calls/operators-and-conversions.js";
import { lowerComprehensionReduction } from "./function-calls/reductions.js";
import { lowerResolvedUserFunctionCall } from "./function-calls/user-function-lowering.js";
import { resolveAndFlattenFunctionCall } from "./function-calls/user-function-resolution.js";
import type { LowerExprFn } from "./types.js";

/**
 * Lowers a Modelica function call, reduction comprehension, operator-record call,
 * builtin operator, or user-defined function invocation into a `DAEBuilder` expression ID.
 */
export function lowerFunctionCallCSTExpression(
  node: SyntaxNode,
  dae: DAEBuilder,
  ctx: LoweringContext,
  state: FlatteningState,
  lowerExpr: LowerExprFn,
): number | null {
  const { imports } = ctx;
  const type = node.type;

  if (
    type === "function_call" ||
    ((type === "primary" || type === "lhs_primary" || type === "statement" || type === "statement_or_procedure") &&
      node.childCount >= 2 &&
      (node.child(1)?.type === "function_call_args" || node.child(1)?.type === "("))
  ) {
    let fnName = node.child(0)?.text?.trim() ?? "";
    if (imports) {
      const parts = fnName.split(".");
      if (imports.has(parts[0]!)) {
        fnName = [imports.get(parts[0]!)!, ...parts.slice(1)].join(".");
      }
    }

    const argsNode = node.child(1);
    if (argsNode) {
      const fArgsNode =
        argsNode.type === "function_arguments"
          ? argsNode
          : (argsNode.children || []).find((c) => c.type === "function_arguments");
      const hasComprehensionFor = Boolean(
        fArgsNode && (fArgsNode.children || []).some((c) => c.text === "for" || c.type === "for_indices"),
      );
      const cleanFn = fnName.startsWith(".") ? fnName.slice(1) : fnName;
      if (
        hasComprehensionFor &&
        (cleanFn === "sum" || cleanFn === "product" || cleanFn === "min" || cleanFn === "max" || cleanFn === "array")
      ) {
        return lowerComprehensionReduction({ node, fArgsNode, cleanFn, dae, ctx, lowerExpr });
      }
    }

    const { argExprIds, argNodes, namedArgs } = collectFunctionCallArgs(argsNode, fnName, dae, ctx, lowerExpr);

    if (fnName === "integer" && argExprIds.length === 1) {
      const a0 = argExprIds[0]!;
      const kind = dae.getExprKind(a0);
      if (kind === ExprKind.RealLiteral) {
        return dae.addIntLiteral(Math.floor(dae.getExprRealValue(a0)));
      }
      if (kind === ExprKind.IntLiteral) {
        return a0;
      }
    }

    const cleanFnName = typeof fnName === "string" ? stripLeadingDots(fnName) : "";

    const preBuiltinError = validatePreBuiltinCall(node, cleanFnName, argNodes, dae, ctx);
    if (preBuiltinError !== null) return preBuiltinError;

    const builtinRes = lowerBuiltinFunctionCall({
      node,
      fnName,
      cleanFnName,
      argsNode,
      argExprIds,
      argNodes,
      namedArgs,
      dae,
      ctx,
      state,
      lowerExpr,
    });
    if (builtinRes !== null) return builtinRes;

    const opOrConvRes = lowerOperatorOrConversionCall({
      node,
      fnName,
      cleanFnName,
      argExprIds,
      argNodes,
      namedArgs,
      dae,
      ctx,
    });
    if (opOrConvRes !== null) return opOrConvRes;

    const resolution = resolveAndFlattenFunctionCall(node, fnName, cleanFnName, argExprIds, dae, ctx);
    if (resolution.handledExprId !== undefined) {
      return resolution.handledExprId;
    }

    if (resolution.fnDae) {
      return lowerResolvedUserFunctionCall({
        node,
        fnName: resolution.fnName,
        cleanFnName,
        fnDae: resolution.fnDae,
        argExprIds,
        argNodes,
        namedArgs,
        dae,
        ctx,
      });
    }

    return lowerBuiltinPostAndScalarMath({
      node,
      fnName: resolution.fnName,
      cleanFnName,
      argExprIds,
      argNodes,
      dae,
      ctx,
    });
  }

  return null;
}
