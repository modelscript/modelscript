// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Semantic and structural lint rules for `@modelscript/ascend`.
 */

import { AscendErrorCode } from "../errors.js";
import { parseAscend } from "../parser/index.js";
import type { AscendExpr, AscendModel, AscendProgram, AscendSpan } from "../types.js";

export interface AscendDiagnostic {
  id: string;
  code: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

const BUILTIN_IDENTIFIERS = new Set<string>([
  "sin",
  "cos",
  "tan",
  "asin",
  "acos",
  "atan",
  "sinh",
  "cosh",
  "tanh",
  "exp",
  "ln",
  "log",
  "log10",
  "sqrt",
  "sqr",
  "abs",
  "der",
  "sum",
  "prod",
  "min",
  "max",
  "pi",
  "true",
  "false",
]);

function makeDiag(
  entry: {
    readonly id: string;
    readonly code: number;
    readonly rule: string;
    readonly severity: "error" | "warning" | "info";
  },
  message: string,
  span: AscendSpan,
): AscendDiagnostic {
  const width = Math.max(1, span.endOffset - span.startOffset);
  return {
    id: entry.id,
    code: entry.code,
    rule: entry.rule,
    severity: entry.severity,
    message,
    line: span.line,
    column: span.col,
    endLine: span.line,
    endColumn: span.col + width,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
  };
}

function collectReferencedIdents(expr: AscendExpr, refs: Array<{ name: string; span: AscendSpan }>): void {
  switch (expr.kind) {
    case "ident":
      refs.push({ name: expr.name, span: expr.span });
      break;
    case "unary":
      collectReferencedIdents(expr.operand, refs);
      break;
    case "binary":
      collectReferencedIdents(expr.left, refs);
      collectReferencedIdents(expr.right, refs);
      break;
    case "call":
      for (const arg of expr.args) {
        collectReferencedIdents(arg, refs);
      }
      break;
    case "subscript":
      collectReferencedIdents(expr.target, refs);
      for (const idx of expr.indices) {
        collectReferencedIdents(idx, refs);
      }
      break;
    default:
      break;
  }
}

function collectInheritedSymbols(
  model: AscendModel,
  modelMap: Map<string, AscendModel>,
  visited: Set<string>,
): { declared: Set<string>; hasExternalBase: boolean } {
  const declared = new Set<string>();
  let hasExternalBase = false;

  for (const decl of model.declarations) {
    for (const n of decl.names) {
      declared.add(n);
    }
  }

  if (model.refines) {
    if (visited.has(model.refines)) {
      return { declared, hasExternalBase };
    }
    visited.add(model.refines);
    const base = modelMap.get(model.refines);
    if (base) {
      const parent = collectInheritedSymbols(base, modelMap, visited);
      for (const n of parent.declared) {
        declared.add(n);
      }
      if (parent.hasExternalBase) {
        hasExternalBase = true;
      }
    } else {
      hasExternalBase = true;
    }
  }

  return { declared, hasExternalBase };
}

/**
 * Lints an ASCEND source string or parsed {@link AscendProgram}.
 */
export function lintAscend(textOrProgram: string | AscendProgram): AscendDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseAscend(textOrProgram) : textOrProgram;
  const diagnostics: AscendDiagnostic[] = [];

  for (const pd of program.parseDiagnostics) {
    diagnostics.push(makeDiag({ id: pd.id, code: pd.code, rule: pd.rule, severity: pd.severity }, pd.message, pd.span));
  }

  const modelMap = new Map<string, AscendModel>();
  const seenModels = new Set<string>();
  for (const model of program.models) {
    if (seenModels.has(model.name)) {
      diagnostics.push(
        makeDiag(
          AscendErrorCode.DUPLICATE_SYMBOL,
          AscendErrorCode.DUPLICATE_SYMBOL.message(model.name, model.kind),
          model.span,
        ),
      );
    } else {
      seenModels.add(model.name);
      modelMap.set(model.name, model);
    }
  }

  for (const model of program.models) {
    if (model.kind === "MODEL" && model.declarations.length === 0 && model.equations.length === 0 && !model.refines) {
      diagnostics.push(
        makeDiag(AscendErrorCode.EMPTY_MODEL, AscendErrorCode.EMPTY_MODEL.message(model.name), model.span),
      );
    }

    // Check duplicate variable / alias / method declarations within the model
    const localDeclared = new Map<string, AscendSpan>();
    for (const decl of model.declarations) {
      for (const name of decl.names) {
        if (localDeclared.has(name)) {
          diagnostics.push(
            makeDiag(
              AscendErrorCode.DUPLICATE_SYMBOL,
              AscendErrorCode.DUPLICATE_SYMBOL.message(name, decl.kind),
              decl.span,
            ),
          );
        } else {
          localDeclared.set(name, decl.span);
        }
      }
    }

    const seenMethods = new Set<string>();
    for (const method of model.methods) {
      if (seenMethods.has(method.name)) {
        diagnostics.push(
          makeDiag(
            AscendErrorCode.DUPLICATE_SYMBOL,
            AscendErrorCode.DUPLICATE_SYMBOL.message(method.name, "METHOD"),
            method.span,
          ),
        );
      } else {
        seenMethods.add(method.name);
      }
    }

    const { declared, hasExternalBase } = collectInheritedSymbols(model, modelMap, new Set([model.name]));
    const referenced = new Set<string>();

    // Validate references in equations
    for (const eq of model.equations) {
      const refs: Array<{ name: string; span: AscendSpan }> = [];
      collectReferencedIdents(eq.lhs, refs);
      collectReferencedIdents(eq.rhs, refs);
      for (const ref of refs) {
        const root = ref.name.split(".")[0] ?? ref.name;
        referenced.add(root);
        if (BUILTIN_IDENTIFIERS.has(root.toLowerCase())) continue;
        if (!declared.has(root) && !hasExternalBase) {
          diagnostics.push(
            makeDiag(
              AscendErrorCode.UNDEFINED_SYMBOL,
              AscendErrorCode.UNDEFINED_SYMBOL.message(root, model.name),
              ref.span,
            ),
          );
        }
      }
    }

    // Validate references in METHODS
    for (const method of model.methods) {
      for (const stmt of method.statements) {
        if (stmt.kind === "FIX" || stmt.kind === "FREE") {
          for (const target of stmt.targets) {
            const root = target.split(".")[0] ?? target;
            referenced.add(root);
            if (!declared.has(root) && !hasExternalBase) {
              diagnostics.push(
                makeDiag(
                  AscendErrorCode.INVALID_DOF_OPERATION,
                  AscendErrorCode.INVALID_DOF_OPERATION.message(stmt.kind, target, model.name),
                  stmt.span,
                ),
              );
            }
          }
        } else if (stmt.kind === "ASSIGN") {
          for (const target of stmt.targets) {
            const root = target.split(".")[0] ?? target;
            referenced.add(root);
            if (!declared.has(root) && !hasExternalBase) {
              diagnostics.push(
                makeDiag(
                  AscendErrorCode.UNDEFINED_SYMBOL,
                  AscendErrorCode.UNDEFINED_SYMBOL.message(root, model.name),
                  stmt.span,
                ),
              );
            }
          }
          if (stmt.valueExpr) {
            const valRefs: Array<{ name: string; span: AscendSpan }> = [];
            collectReferencedIdents(stmt.valueExpr, valRefs);
            for (const ref of valRefs) {
              const root = ref.name.split(".")[0] ?? ref.name;
              referenced.add(root);
              if (!BUILTIN_IDENTIFIERS.has(root.toLowerCase()) && !declared.has(root) && !hasExternalBase) {
                diagnostics.push(
                  makeDiag(
                    AscendErrorCode.UNDEFINED_SYMBOL,
                    AscendErrorCode.UNDEFINED_SYMBOL.message(root, model.name),
                    ref.span,
                  ),
                );
              }
            }
          }
        }
      }
    }

    // Warn on locally declared variables that are completely unused (when equations exist)
    if (model.equations.length > 0) {
      for (const [varName, span] of localDeclared) {
        if (!referenced.has(varName)) {
          diagnostics.push(
            makeDiag(
              AscendErrorCode.UNUSED_VARIABLE,
              AscendErrorCode.UNUSED_VARIABLE.message(varName, model.name),
              span,
            ),
          );
        }
      }
    }
  }

  return diagnostics;
}
