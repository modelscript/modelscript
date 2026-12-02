// SPDX-License-Identifier: AGPL-3.0-or-later

import { ToughErrorCode } from "../errors.js";
import type { SourceSpan, ToughDeck } from "../types.js";

export interface ToughDiagnostic {
  code: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  line: number;
  col: number;
  endLine: number;
  endCol: number;
}

function resolveSpan(span: SourceSpan | undefined, fallbackLine: number, fallbackWidth = 1): SourceSpan {
  if (span) return span;
  const line = Math.max(1, fallbackLine);
  return { line, col: 1, endLine: line, endCol: 1 + Math.max(1, fallbackWidth) };
}

export function lintTough(deck: ToughDeck): ToughDiagnostic[] {
  const diags: ToughDiagnostic[] = [];
  const rockSet = new Set(deck.rocks.map((r) => r.name.trim().toUpperCase()));
  const elemSet = new Set(deck.elements.map((e) => e.name.trim()));

  // 1. Rock material property bounds
  for (const r of deck.rocks) {
    if (r.porosity <= 0.0 || r.porosity >= 1.0) {
      const sp = resolveSpan(r.fieldSpans?.["porosity"] ?? r.span, r.line, r.name.length);
      diags.push({
        code: ToughErrorCode.INVALID_POROSITY.code,
        rule: ToughErrorCode.INVALID_POROSITY.rule,
        severity: ToughErrorCode.INVALID_POROSITY.severity,
        message: ToughErrorCode.INVALID_POROSITY.message(r.name, r.porosity),
        line: sp.line,
        col: sp.col,
        endLine: sp.endLine,
        endCol: sp.endCol,
      });
    }
  }

  // 2. Element rock references
  for (const el of deck.elements) {
    if (el.rockName && !rockSet.has(el.rockName.trim().toUpperCase())) {
      const sp = resolveSpan(el.fieldSpans?.["rockName"] ?? el.span, el.line, el.rockName.length);
      diags.push({
        code: ToughErrorCode.ROCK_NOT_FOUND.code,
        rule: ToughErrorCode.ROCK_NOT_FOUND.rule,
        severity: ToughErrorCode.ROCK_NOT_FOUND.severity,
        message: ToughErrorCode.ROCK_NOT_FOUND.message(el.name, el.rockName),
        line: sp.line,
        col: sp.col,
        endLine: sp.endLine,
        endCol: sp.endCol,
      });
    }
  }

  // 3. Connection endpoint resolution
  for (let i = 0; i < deck.connections.length; i++) {
    const c = deck.connections[i]!;
    if (!elemSet.has(c.elem1.trim())) {
      const sp = resolveSpan(c.fieldSpans?.["elem1"] ?? c.span, c.line, c.elem1.length);
      diags.push({
        code: ToughErrorCode.DANGLING_CONNECTION.code,
        rule: ToughErrorCode.DANGLING_CONNECTION.rule,
        severity: ToughErrorCode.DANGLING_CONNECTION.severity,
        message: ToughErrorCode.DANGLING_CONNECTION.message(c.elem1, i + 1),
        line: sp.line,
        col: sp.col,
        endLine: sp.endLine,
        endCol: sp.endCol,
      });
    }
    if (!elemSet.has(c.elem2.trim())) {
      const sp = resolveSpan(c.fieldSpans?.["elem2"] ?? c.span, c.line, c.elem2.length);
      diags.push({
        code: ToughErrorCode.DANGLING_CONNECTION.code,
        rule: ToughErrorCode.DANGLING_CONNECTION.rule,
        severity: ToughErrorCode.DANGLING_CONNECTION.severity,
        message: ToughErrorCode.DANGLING_CONNECTION.message(c.elem2, i + 1),
        line: sp.line,
        col: sp.col,
        endLine: sp.endLine,
        endCol: sp.endCol,
      });
    }
  }

  // 4. Incon temperature checks
  for (const ic of deck.inconds) {
    if (ic.temperature < 0.0) {
      const sp = resolveSpan(ic.fieldSpans?.["temperature"] ?? ic.span, ic.line, ic.elem.length);
      diags.push({
        code: ToughErrorCode.NEGATIVE_TEMPERATURE.code,
        rule: ToughErrorCode.NEGATIVE_TEMPERATURE.rule,
        severity: ToughErrorCode.NEGATIVE_TEMPERATURE.severity,
        message: ToughErrorCode.NEGATIVE_TEMPERATURE.message(ic.elem, ic.temperature),
        line: sp.line,
        col: sp.col,
        endLine: sp.endLine,
        endCol: sp.endCol,
      });
    }
  }

  return diags;
}
