// SPDX-License-Identifier: AGPL-3.0-or-later

import { CodeAction, CodeActionKind, Diagnostic, Range, TextEdit } from "vscode-languageserver";
import type { TextDocument } from "vscode-languageserver-textdocument";
import { getCommentPrefixForLang, getDiagnosticRuleSlug } from "./diagnostic-enrichment.js";
import { splitLinesPreserve } from "./text-helpers.js";

export interface UniversalCodeActionPluginLike {
  id?: string | undefined;
  facade?: unknown;
  languageDef?:
    | {
        lints?: Record<string, unknown> | undefined;
      }
    | undefined;
}

export interface UniversalCodeActionTreeLike {
  rootNode?: {
    descendantForPosition?: (pos: { row: number; column: number }) => { id?: number; ptr?: number } | null;
  };
  facade?: unknown;
}

interface PluginLintFixLike {
  title: string | ((target: unknown) => string);
  kind?: "quickfix" | "refactor" | undefined;
  isPreferred?: boolean | undefined;
  generateEdit?:
    | ((
        db: unknown,
        node: number,
        $: Record<string, number>,
        context?: { startOffset: number; endOffset: number; text: string },
      ) => unknown)
    | undefined;
}

interface PluginLintLike {
  code?: string | number | undefined;
  fixes?: PluginLintFixLike[] | undefined;
}

function isSyntaxDiag(diagnostic: Diagnostic): boolean {
  const codeStr = diagnostic.code !== undefined && diagnostic.code !== null ? String(diagnostic.code).trim() : "";
  const upperCode = codeStr.toUpperCase();
  const rule = (getDiagnosticRuleSlug(diagnostic) ?? "").toLowerCase();
  return (
    upperCode === "1001" ||
    upperCode === "1002" ||
    upperCode === "M1001" ||
    upperCode === "M1002" ||
    upperCode === "S1001" ||
    upperCode === "S1002" ||
    upperCode === "MSC-SYNTAX-ERROR" ||
    rule === "parse-error" ||
    rule === "syntax-error"
  );
}

function isUnreachableRule(ruleSlug: string | undefined, codeStr: string): boolean {
  const r = (ruleSlug ?? "").toLowerCase();
  const c = codeStr.toUpperCase();
  return (
    r === "unreachable-code" ||
    r === "unreachable-statement" ||
    r === "dead-code" ||
    r === "dead_code" ||
    r === "dead-code-after-return" ||
    r === "unreachable-transition" ||
    c === "MISRA_2_1_UNREACHABLE_CODE" ||
    c === "M5022" ||
    c === "M8404" ||
    c === "5022" ||
    c === "8404"
  );
}

function isUnusedImportRule(ruleSlug: string | undefined, codeStr: string, message: string): boolean {
  const r = (ruleSlug ?? "").toLowerCase();
  const c = codeStr.toUpperCase();
  if (r === "unused-import" || c === "M2024" || c === "2024") return true;
  if ((c === "S2012" || r === "unused-import-or-member") && /\bimport\b/i.test(message)) return true;
  return false;
}

function isUnusedIdentifierRule(ruleSlug: string | undefined, codeStr: string): boolean {
  const r = (ruleSlug ?? "").toLowerCase();
  const c = codeStr.toUpperCase();
  return (
    r === "unused-variable" ||
    r === "unused-parameter" ||
    r === "unused-local-variable" ||
    r === "unused-protected-parameter" ||
    c === "M8413" ||
    c === "M4123"
  );
}

function expandToFullLineRemovalIfWholeLines(range: Range, docLines: readonly string[]): Range {
  const startLine = range.start.line;
  const endLine = range.end.line;
  const firstText = docLines[startLine] ?? "";
  const lastText = docLines[endLine] ?? "";
  const leadingClean = firstText.slice(0, range.start.character).trim().length === 0;
  const trailingClean = lastText.slice(range.end.character).trim().length === 0;

  if (leadingClean && trailingClean) {
    if (endLine + 1 < docLines.length) {
      return {
        start: { line: startLine, character: 0 },
        end: { line: endLine + 1, character: 0 },
      };
    }
    return {
      start: { line: startLine, character: 0 },
      end: { line: endLine, character: lastText.length },
    };
  }
  return range;
}

function rangesOverlap(a: Range, b: Range): boolean {
  if (a.end.line < b.start.line || b.end.line < a.start.line) return false;
  if (a.end.line === b.start.line && a.end.character <= b.start.character) return false;
  if (b.end.line === a.start.line && b.end.character <= a.start.character) return false;
  return true;
}

/**
 * Collects universal diagnostic quick fixes, `CompilerLint.fixes`, inline disable directives,
 * dead/unused code removals, and batched `CodeActionKind.SourceFixAll` actions.
 */
export function collectUniversalDiagnosticCodeActions(params: {
  document: TextDocument;
  diagnostics: readonly Diagnostic[];
  plugin?: UniversalCodeActionPluginLike | undefined;
  tree?: UniversalCodeActionTreeLike | undefined;
  isKindAllowed?: ((kind: string | undefined) => boolean) | undefined;
}): CodeAction[] {
  const { document, diagnostics, plugin, tree, isKindAllowed = () => true } = params;
  const docUri = document.uri;
  const docText = document.getText();
  const docLines = splitLinesPreserve(docText);
  const docLangId = plugin?.id ?? document.languageId ?? "general";
  const pluginLints = plugin?.languageDef?.lints as Record<string, PluginLintLike> | undefined;

  const actions: CodeAction[] = [];
  const fixAllEdits: TextEdit[] = [];
  const fixAllDiags: Diagnostic[] = [];

  const recordFixAllCandidate = (edits: readonly TextEdit[], diag: Diagnostic) => {
    for (const edit of edits) {
      if (fixAllEdits.some((existing) => rangesOverlap(existing.range, edit.range))) {
        return;
      }
    }
    fixAllEdits.push(...edits);
    fixAllDiags.push(diag);
  };

  for (const diagnostic of diagnostics) {
    const ruleSlug = getDiagnosticRuleSlug(diagnostic);
    const diagData = diagnostic.data as { lintName?: unknown } | undefined;
    const lintName = typeof diagData?.lintName === "string" ? diagData.lintName : undefined;
    const codeStr = diagnostic.code !== undefined && diagnostic.code !== null ? String(diagnostic.code).trim() : "";

    // 1. Declarative CompilerLint.fixes
    if (pluginLints) {
      const matchedLint =
        (lintName && pluginLints[lintName]) ||
        (ruleSlug && pluginLints[ruleSlug]) ||
        Object.values(pluginLints).find(
          (l) =>
            l.code !== undefined &&
            diagnostic.code !== undefined &&
            (l.code === diagnostic.code || `M${l.code}` === String(diagnostic.code)),
        );
      if (matchedLint?.fixes && matchedLint.fixes.length > 0) {
        const startOff = document.offsetAt(diagnostic.range.start);
        const endOff = document.offsetAt(diagnostic.range.end);
        const targetText = docText.slice(startOff, endOff);
        const cstTarget = tree?.rootNode?.descendantForPosition?.({
          row: diagnostic.range.start.line,
          column: diagnostic.range.start.character,
        });
        const nodePtr = cstTarget?.ptr ?? cstTarget?.id ?? 0;
        const dbArg = plugin?.facade ?? tree?.facade ?? undefined;

        for (const fix of matchedLint.fixes) {
          if (typeof fix.generateEdit !== "function") continue;
          try {
            const rawEdits = fix.generateEdit(
              dbArg,
              nodePtr,
              {},
              {
                startOffset: startOff,
                endOffset: endOff,
                text: targetText,
              },
            );
            const editList = Array.isArray(rawEdits) ? rawEdits : rawEdits ? [rawEdits] : [];
            const lspEdits: TextEdit[] = editList
              .filter(
                (e): e is { startOffset: number; endOffset: number; newText: string } =>
                  Boolean(e) &&
                  typeof (e as { startOffset?: unknown }).startOffset === "number" &&
                  typeof (e as { endOffset?: unknown }).endOffset === "number" &&
                  typeof (e as { newText?: unknown }).newText === "string",
              )
              .map((e) => ({
                range: {
                  start: document.positionAt(e.startOffset),
                  end: document.positionAt(e.endOffset),
                },
                newText: e.newText,
              }));
            if (lspEdits.length > 0) {
              const title =
                typeof fix.title === "function"
                  ? fix.title({
                      text: targetText,
                      fields: {},
                      field: () => "",
                      asNumber: () => Number(targetText),
                      asSymbol: () => targetText,
                      toString: () => targetText,
                      valueOf: () => nodePtr,
                    })
                  : fix.title;
              actions.push({
                title,
                kind: fix.kind === "refactor" ? CodeActionKind.Refactor : CodeActionKind.QuickFix,
                ...(fix.isPreferred !== undefined ? { isPreferred: fix.isPreferred } : {}),
                diagnostics: [diagnostic],
                edit: { changes: { [docUri]: lspEdits } },
              });
              if (fix.isPreferred && fix.kind !== "refactor") {
                recordFixAllCandidate(lspEdits, diagnostic);
              }
            }
          } catch {
            // Ignore non-applicable or incompatible fix generators
          }
        }
      }
    }

    // 2. Remove unused suppression directive (auto-fixable)
    if (diagnostic.code === "unused-suppression") {
      const lineIdx = diagnostic.range.start.line;
      const lineText = docLines[lineIdx] ?? "";
      const beforeDirective = lineText.slice(0, diagnostic.range.start.character);
      const removeRange: Range =
        beforeDirective.trim().length === 0
          ? lineIdx + 1 < docLines.length
            ? { start: { line: lineIdx, character: 0 }, end: { line: lineIdx + 1, character: 0 } }
            : { start: { line: lineIdx, character: 0 }, end: { line: lineIdx, character: lineText.length } }
          : {
              start: { line: lineIdx, character: beforeDirective.trimEnd().length },
              end: diagnostic.range.end,
            };
      const edit: TextEdit = { range: removeRange, newText: "" };
      actions.push({
        title: "Remove unused suppression comment",
        kind: CodeActionKind.QuickFix,
        isPreferred: true,
        diagnostics: [diagnostic],
        edit: { changes: { [docUri]: [edit] } },
      });
      recordFixAllCandidate([edit], diagnostic);
      continue;
    }

    // 3. Universal dead/unused code quick fixes
    if (isKindAllowed(CodeActionKind.QuickFix)) {
      if (isUnreachableRule(ruleSlug, codeStr)) {
        const removeRange = expandToFullLineRemovalIfWholeLines(diagnostic.range, docLines);
        if (removeRange.end.line > removeRange.start.line || removeRange.end.character > removeRange.start.character) {
          actions.push({
            title: "Remove unreachable code",
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            edit: { changes: { [docUri]: [{ range: removeRange, newText: "" }] } },
          });
        }
      } else if (
        isUnusedImportRule(ruleSlug, codeStr, diagnostic.message) &&
        diagnostic.range.start.line === diagnostic.range.end.line
      ) {
        const lineIdx = diagnostic.range.start.line;
        const removeRange: Range =
          lineIdx + 1 < docLines.length
            ? { start: { line: lineIdx, character: 0 }, end: { line: lineIdx + 1, character: 0 } }
            : {
                start: { line: lineIdx, character: 0 },
                end: { line: lineIdx, character: (docLines[lineIdx] ?? "").length },
              };
        const edit: TextEdit = { range: removeRange, newText: "" };
        actions.push({
          title: "Remove unused import",
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          edit: { changes: { [docUri]: [edit] } },
        });
      } else if (isUnusedIdentifierRule(ruleSlug, codeStr)) {
        const startOff = document.offsetAt(diagnostic.range.start);
        const endOff = document.offsetAt(diagnostic.range.end);
        const identText = docText.slice(startOff, endOff).trim();
        if (/^[A-Za-z][A-Za-z0-9_]*$/.test(identText)) {
          actions.push({
            title: `Prefix '${identText}' with '_'`,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            edit: {
              changes: {
                [docUri]: [{ range: diagnostic.range, newText: `_${identText}` }],
              },
            },
          });
        }
      }
    }

    // 4. Universal "Disable '<ruleOrCode>' on this line" (excluding syntax errors)
    const disableTarget = ruleSlug || codeStr;
    if (disableTarget && !isSyntaxDiag(diagnostic) && isKindAllowed(CodeActionKind.QuickFix)) {
      const commentSyntax = getCommentPrefixForLang(docLangId);
      const lineIdx = diagnostic.range.start.line;
      const lineText = docLines[lineIdx] ?? "";
      const indent = lineText.match(/^[ \t]*/)?.[0] ?? "";
      const directiveLine = commentSyntax.line
        ? `${indent}${commentSyntax.line} modelscript-disable-next-line ${disableTarget}\n`
        : commentSyntax.block
          ? `${indent}${commentSyntax.block[0]} modelscript-disable-next-line ${disableTarget} ${commentSyntax.block[1]}\n`
          : `${indent}// modelscript-disable-next-line ${disableTarget}\n`;
      actions.push({
        title: `Disable '${disableTarget}' on this line`,
        kind: CodeActionKind.QuickFix,
        isPreferred: false,
        diagnostics: [diagnostic],
        edit: {
          changes: {
            [docUri]: [
              {
                range: {
                  start: { line: lineIdx, character: 0 },
                  end: { line: lineIdx, character: 0 },
                },
                newText: directiveLine,
              },
            ],
          },
        },
      });
    }
  }

  if (fixAllEdits.length >= 2 && isKindAllowed(CodeActionKind.SourceFixAll)) {
    actions.push({
      title: `Fix all auto-fixable problems (${fixAllEdits.length}) in this document`,
      kind: CodeActionKind.SourceFixAll,
      diagnostics: fixAllDiags,
      edit: {
        changes: {
          [docUri]: fixAllEdits,
        },
      },
    });
  }

  return actions.filter((a) => isKindAllowed(a.kind));
}
