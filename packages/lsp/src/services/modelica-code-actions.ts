// SPDX-License-Identifier: AGPL-3.0-or-later

import { CodeAction, CodeActionKind, Diagnostic, Range } from "vscode-languageserver";
import type { PluginDocumentLike } from "../registry/LanguageRegistry.js";

const CLASS_HEADER_RE =
  /^\s*(?:(?:encapsulated|partial|final|inner|outer|replaceable|redeclare)\s+)*(?:model|block|class|connector|record|function|operator\s+function|operator\s+record)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const CLASS_END_RE = /^\s*end\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/;
const SECTION_RE = /^\s*(?:initial\s+)?(?:equation|algorithm)\b/;
const DECL_RE =
  /^(\s*)(?:(?:public|protected|final|inner|outer|replaceable|redeclare|flow|stream|discrete|parameter|constant|input|output)\s+)*(Real|Integer|Boolean|String|Clock|[A-Z][A-Za-z0-9_.]*)\s+([^;()]+);/;
const SIMPLE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isVariableNotFoundDiagnostic(diag: Diagnostic): boolean {
  const code = diag.code !== undefined && diag.code !== null ? String(diag.code).toLowerCase() : "";
  if (code === "2002" || code === "m2002" || code === "variable-not-found" || code === "variablenotfound") {
    return true;
  }
  const data = diag.data as { rule?: unknown } | undefined;
  const rule = typeof data?.rule === "string" ? data.rule.toLowerCase() : "";
  if (rule === "variable-not-found" || rule === "variablenotfound") {
    return true;
  }
  return /^Variable\s+'?[A-Za-z_][A-Za-z0-9_]*'?\s+not found/i.test(diag.message ?? "");
}

function extractUndeclaredVarName(lines: string[], diag: Diagnostic): string | null {
  const { start, end } = diag.range;
  if (start.line === end.line && start.line >= 0 && start.line < lines.length) {
    const slice = (lines[start.line] ?? "").slice(start.character, end.character).trim();
    if (SIMPLE_IDENT_RE.test(slice)) return slice;
  }
  const m = /Variable\s+'?([A-Za-z_][A-Za-z0-9_]*)'?\s+not found/i.exec(diag.message ?? "");
  if (m?.[1] && SIMPLE_IDENT_RE.test(m[1])) return m[1];
  return null;
}

interface ClassContext {
  name: string;
  headerLine: number;
  headerIndent: string;
  sectionLine: number;
  lastDeclLine: number;
  declIndent: string;
  declaredVars: Map<string, string>;
}

function findEnclosingClassContext(lines: string[], targetLine: number): ClassContext | null {
  interface Frame {
    name: string;
    headerLine: number;
    endLine: number;
  }
  const stack: Array<{ name: string; headerLine: number }> = [];
  const frames: Frame[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const hm = CLASS_HEADER_RE.exec(line);
    if (hm?.[1]) {
      stack.push({ name: hm[1], headerLine: i });
      continue;
    }
    const em = CLASS_END_RE.exec(line);
    if (em?.[1] && stack.length > 0 && stack[stack.length - 1]!.name === em[1]) {
      const top = stack.pop()!;
      frames.push({ name: top.name, headerLine: top.headerLine, endLine: i });
    }
  }
  for (const unclosed of stack) {
    frames.push({ name: unclosed.name, headerLine: unclosed.headerLine, endLine: lines.length - 1 });
  }

  let best: Frame | null = null;
  for (const f of frames) {
    if (f.headerLine <= targetLine && targetLine <= f.endLine) {
      if (!best || f.endLine - f.headerLine < best.endLine - best.headerLine) {
        best = f;
      }
    }
  }
  if (!best) return null;

  const headerIndent = /^(\s*)/.exec(lines[best.headerLine] ?? "")?.[1] ?? "";
  let sectionLine = -1;
  let lastDeclLine = -1;
  let declIndent = `${headerIndent}  `;
  const declaredVars = new Map<string, string>();
  let nestedDepth = 0;

  for (let i = best.headerLine + 1; i < best.endLine; i++) {
    const line = lines[i] ?? "";
    if (CLASS_HEADER_RE.test(line)) {
      nestedDepth++;
      continue;
    }
    if (CLASS_END_RE.test(line)) {
      if (nestedDepth > 0) nestedDepth--;
      continue;
    }
    if (nestedDepth > 0) continue;

    if (SECTION_RE.test(line)) {
      if (sectionLine === -1) sectionLine = i;
      break;
    }

    const dm = DECL_RE.exec(line);
    if (dm) {
      lastDeclLine = i;
      declIndent = dm[1] ?? declIndent;
      const baseType = dm[2]!;
      const rawDecls = dm[3] ?? "";
      for (const part of rawDecls.split(",")) {
        const nameMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
        if (nameMatch?.[1]) {
          declaredVars.set(nameMatch[1], baseType);
        }
      }
    }
  }

  return {
    name: best.name,
    headerLine: best.headerLine,
    headerIndent,
    sectionLine,
    lastDeclLine,
    declIndent,
    declaredVars,
  };
}

function inferModelicaVarType(lineText: string, varName: string, declaredVars: Map<string, string>): string {
  const withoutComment = lineText.replace(/\/\/.*$/, "").trim();
  const assignMatch = /^(.+?)(?::=|=)([^=].*)$/.exec(withoutComment);
  let peerExpr = withoutComment;
  if (assignMatch) {
    const lhs = assignMatch[1]!.trim();
    const rhs = assignMatch[2]!.replace(/;$/, "").trim();
    peerExpr = new RegExp(`\\b${varName}\\b`).test(lhs) ? rhs : lhs;
  }

  if (/^"[^"]*"$/.test(peerExpr)) return "String";
  if (/\b(true|false|and|or|not)\b/.test(peerExpr) || /(?:==|<>|<=|>=|<|>)/.test(peerExpr)) {
    return "Boolean";
  }
  if (SIMPLE_IDENT_RE.test(peerExpr)) {
    const peerType = declaredVars.get(peerExpr);
    if (peerType) return peerType;
  }
  return "Real";
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[n]!;
}

/**
 * Generates Modelica Quick Fix code actions for `M2002` (`variable-not-found`) diagnostics:
 * 1. Declare the missing variable in the enclosing class with an inferred type.
 * 2. Suggest renaming likely typos to existing variables declared in scope.
 */
export function getModelicaQuickFixes(
  document: PluginDocumentLike,
  _range: Range,
  diagnostics: readonly Diagnostic[],
): CodeAction[] {
  if (!diagnostics || diagnostics.length === 0 || typeof document === "string") return [];
  const docUri = document.uri ?? "";
  if (!docUri) return [];
  const text = typeof document.getText === "function" ? document.getText() : "";
  if (!text) return [];
  const lines = text.split(/\r?\n/);

  const actions: CodeAction[] = [];
  const seenTitles = new Set<string>();

  for (const diag of diagnostics) {
    if (!isVariableNotFoundDiagnostic(diag)) continue;
    const varName = extractUndeclaredVarName(lines, diag);
    if (!varName) continue;

    const targetLine = diag.range.start.line;
    const cls = findEnclosingClassContext(lines, targetLine);
    if (!cls) continue;

    if (!cls.declaredVars.has(varName)) {
      const inferredType = inferModelicaVarType(lines[targetLine] ?? "", varName, cls.declaredVars);
      const insertLine =
        cls.lastDeclLine !== -1 ? cls.lastDeclLine + 1 : cls.sectionLine !== -1 ? cls.sectionLine : cls.headerLine + 1;
      const declLine = `${cls.declIndent}${inferredType} ${varName};\n`;
      const title = `Declare '${inferredType} ${varName};' in '${cls.name}'`;
      if (!seenTitles.has(title)) {
        seenTitles.add(title);
        actions.push({
          title,
          kind: CodeActionKind.QuickFix,
          isPreferred: true,
          diagnostics: [diag],
          edit: {
            changes: {
              [docUri]: [
                {
                  range: {
                    start: { line: insertLine, character: 0 },
                    end: { line: insertLine, character: 0 },
                  },
                  newText: declLine,
                },
              ],
            },
          },
        });
      }
    }

    const candidates: Array<{ name: string; dist: number }> = [];
    for (const candidate of cls.declaredVars.keys()) {
      if (candidate === varName) continue;
      const dist = levenshtein(varName.toLowerCase(), candidate.toLowerCase());
      const maxDist = varName.length <= 2 ? 1 : 2;
      if (dist > 0 && dist <= maxDist && (varName.length <= 2 || dist < varName.length)) {
        candidates.push({ name: candidate, dist });
      }
    }
    candidates.sort((a, b) => a.dist - b.dist || a.name.localeCompare(b.name));
    for (const { name: candidate } of candidates.slice(0, 3)) {
      const title = `Change '${varName}' to '${candidate}'`;
      if (seenTitles.has(title)) continue;
      seenTitles.add(title);
      actions.push({
        title,
        kind: CodeActionKind.QuickFix,
        diagnostics: [diag],
        edit: {
          changes: {
            [docUri]: [
              {
                range: diag.range,
                newText: candidate,
              },
            ],
          },
        },
      });
    }
  }

  return actions;
}
