// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/lsp — Adapter converting `@modelscript/runtime` cross-domain static lints
 * (M5101 identifiability, M5102 passivity, M5103 stoichiometric conservation, M5104 VF2 LVS)
 * into inline VS Code / LSP `Diagnostic` objects.
 */

import type { DomainLintDiagnostic } from "@modelscript/runtime";
import { Diagnostic, DiagnosticSeverity, Range } from "vscode-languageserver";
import { mapDiagnosticTags, normalizeRelatedInformation } from "./validation/diagnostic-enrichment.js";
import { findFirstNonWsIndex, findNextWordMatchIndex, splitLinesPreserve } from "./validation/text-helpers.js";

function mapSeverity(sev: DomainLintDiagnostic["severity"]): DiagnosticSeverity {
  if (sev === "error") return DiagnosticSeverity.Error;
  if (sev === "warning") return DiagnosticSeverity.Warning;
  if (sev === "hint") return DiagnosticSeverity.Hint;
  return DiagnosticSeverity.Information;
}

function isNonEmptyRange(r: Range | null | undefined): boolean {
  if (!r) return false;
  return r.end.line > r.start.line || (r.end.line === r.start.line && r.end.character > r.start.character);
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToPosition(lineStarts: number[], offset: number): { line: number; character: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const line = Math.max(0, hi);
  return { line, character: Math.max(0, offset - lineStarts[line]!) };
}

function resolveEntityRangeFromText(
  sourceText: string,
  lineStarts: number[],
  lines: string[],
  entity?: string,
): Range | null {
  if (entity) {
    const idx = findNextWordMatchIndex(sourceText, entity, 0);
    if (idx !== -1) {
      const start = offsetToPosition(lineStarts, idx);
      const end = offsetToPosition(lineStarts, idx + entity.length);
      if (isNonEmptyRange({ start, end })) {
        return { start, end };
      }
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const firstNonWs = findFirstNonWsIndex(line);
    const trimmedEnd = line.trimEnd().length;
    if (firstNonWs !== -1 && trimmedEnd > firstNonWs) {
      return {
        start: { line: i, character: firstNonWs },
        end: { line: i, character: trimmedEnd },
      };
    }
  }
  return null;
}

/**
 * Maps `DomainLintDiagnostic[]` into LSP `Diagnostic[]`, optionally anchored to entity ranges
 * located via `resolveRange(entityName)` or resolved in `sourceText`.
 */
export function toLspDomainDiagnostics(
  diags: readonly DomainLintDiagnostic[],
  resolveRange?: (entity?: string) => Range,
  sourceText?: string,
  defaultUri = "",
): Diagnostic[] {
  const lines = sourceText !== undefined ? splitLinesPreserve(sourceText) : null;
  const lineStarts = sourceText !== undefined ? buildLineStarts(sourceText) : null;
  const defaultRange: Range = {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 1 },
  };

  return diags.map((d) => {
    const resolved = resolveRange ? resolveRange(d.entity) : undefined;
    let range: Range;
    if (resolved && isNonEmptyRange(resolved)) {
      range = resolved;
    } else if (sourceText !== undefined && lines && lineStarts) {
      range =
        resolveEntityRangeFromText(sourceText, lineStarts, lines, d.entity) ??
        (resolved
          ? { start: resolved.start, end: { line: resolved.start.line, character: resolved.start.character + 1 } }
          : defaultRange);
    } else if (resolved) {
      range = {
        start: resolved.start,
        end: { line: resolved.start.line, character: resolved.start.character + 1 },
      };
    } else {
      range = defaultRange;
    }

    const tags = mapDiagnosticTags(d.tags, d.rule, d.message);
    const relatedInformation =
      d.relatedInformation && defaultUri ? normalizeRelatedInformation(d.relatedInformation, defaultUri) : undefined;

    return {
      range,
      severity: mapSeverity(d.severity),
      code: d.code,
      source: `modelscript/${d.rule}`,
      message: `[${d.code}] ${d.message}`,
      ...(tags ? { tags } : {}),
      ...(relatedInformation ? { relatedInformation } : {}),
      data: { rule: d.rule },
    };
  });
}
