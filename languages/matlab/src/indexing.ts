// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/matlab — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes Classic MATLAB M-files (`.m`) into `UnifiedWorkspace` while explicitly
 * avoiding collisions with MATPOWER case files (`mpc.`, `caseformat`, `function mpc`).
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseMatlab } from "./parser/index.js";

const MATPOWER_COLLISION_PATTERNS = [/\bmpc\./i, /\bcaseformat\b/i, /\bfunction\s+mpc\b/i];

function isMatpowerFile(text: string): boolean {
  if (!text) return false;
  return MATPOWER_COLLISION_PATTERNS.some((re) => re.test(text));
}

function deriveRootName(uri: string, fallback: string): string {
  const clean = uri.split(/[?#]/)[0] ?? uri;
  const parts = clean.split(/[/\\]/);
  const base = parts[parts.length - 1] ?? "";
  const stripped = base.replace(/\.m$/i, "");
  return stripped || fallback;
}

export const matlabIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    if (isMatpowerFile(text)) {
      return false;
    }

    const lowerUri = uri.toLowerCase();
    if (lowerUri.endsWith(".m")) {
      return true;
    }

    if (!text) return false;
    const hasFunctionHeader = /^\s*function\s+(?:\[[^\]]+\]\s*=\s*|[A-Za-z_]\w*\s*=\s*)?[A-Za-z_]\w*/m.test(text);
    const hasOdeSolver = /\bode(?:23|45)\s*\(/.test(text);
    const hasCommentAndAssign = /^\s*%/m.test(text) && /^\s*[A-Za-z_]\w*\s*=[^=]/m.test(text);
    return hasFunctionHeader || hasOdeSolver || hasCommentAndAssign;
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseMatlab(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const primaryFn = program.functions[0];
    const rootName = primaryFn ? primaryFn.name : deriveRootName(ctx.uri, "MatlabScript");
    const rootId = ctx.addSymbol(
      rootName,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        isFunctionFile: program.isFunctionFile,
        functionCount: program.functions.length,
        odeCallCount: program.odeCalls.length,
      },
      {
        ruleName: "Program",
        namePath: rootName,
      },
    );

    for (const fn of program.functions) {
      ctx.addSymbol(
        fn.name,
        "Function",
        rootId,
        fn.span.startOffset,
        fn.span.endOffset,
        {
          outputs: fn.outputs,
          inputs: fn.inputs,
          hasExplicitEnd: fn.hasExplicitEnd,
        },
        {
          ruleName: "FunctionDef",
          namePath: `${rootName}.${fn.name}`,
        },
      );
    }

    const paramSet = new Set(program.parameters);
    for (const paramName of program.parameters) {
      ctx.addSymbol(
        paramName,
        "Constant",
        rootId,
        0,
        0,
        { kind: "parameter" },
        {
          ruleName: "AssignStmt",
          namePath: `${rootName}.${paramName}`,
        },
      );
    }

    for (const varName of program.variables) {
      if (paramSet.has(varName)) continue;
      ctx.addSymbol(
        varName,
        "Variable",
        rootId,
        0,
        0,
        { kind: "variable" },
        {
          ruleName: "AssignStmt",
          namePath: `${rootName}.${varName}`,
        },
      );
    }

    for (const ode of program.odeCalls) {
      const label = ode.rhsName ? `${ode.solver}:${ode.rhsName}` : ode.solver;
      ctx.addSymbol(
        label,
        "Component",
        rootId,
        ode.span.startOffset,
        ode.span.endOffset,
        {
          solver: ode.solver,
          rhsName: ode.rhsName,
        },
        {
          ruleName: "CallExpr",
          namePath: `${rootName}.${label}`,
        },
      );
    }
  },
};
