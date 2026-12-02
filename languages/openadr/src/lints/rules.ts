// SPDX-License-Identifier: AGPL-3.0-or-later

import { OpenAdrErrorCode } from "../errors.js";
import type { OpenAdrDeck, SourceSpan } from "../types.js";

export interface OpenAdrDiagnostic {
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

export function lintOpenAdr(deck: OpenAdrDeck): OpenAdrDiagnostic[] {
  const diags: OpenAdrDiagnostic[] = [];

  for (const e of deck.events) {
    if (e.status === "active" && e.intervals.length === 0) {
      const sp = resolveSpan(e.fieldSpans?.["status"] ?? e.span, e.line, e.id.length);
      diags.push({
        code: OpenAdrErrorCode.EMPTY_INTERVALS.code,
        rule: OpenAdrErrorCode.EMPTY_INTERVALS.rule,
        severity: OpenAdrErrorCode.EMPTY_INTERVALS.severity,
        message: OpenAdrErrorCode.EMPTY_INTERVALS.message(e.id),
        line: sp.line,
        col: sp.col,
        endLine: sp.endLine,
        endCol: sp.endCol,
      });
    }

    for (const it of e.intervals) {
      if (it.durationSeconds <= 0) {
        const sp = resolveSpan(it.fieldSpans?.["duration"] ?? it.span, it.line, 8);
        diags.push({
          code: OpenAdrErrorCode.NEGATIVE_DURATION.code,
          rule: OpenAdrErrorCode.NEGATIVE_DURATION.rule,
          severity: OpenAdrErrorCode.NEGATIVE_DURATION.severity,
          message: OpenAdrErrorCode.NEGATIVE_DURATION.message(e.id, it.durationSeconds),
          line: sp.line,
          col: sp.col,
          endLine: sp.endLine,
          endCol: sp.endCol,
        });
      }

      if ((e.signalType === "price" || e.signalType === "setpoint") && it.payload < 0) {
        const sp = resolveSpan(it.fieldSpans?.["payload"] ?? it.span, it.line, 7);
        diags.push({
          code: OpenAdrErrorCode.INVALID_SIGNAL_PAYLOAD.code,
          rule: OpenAdrErrorCode.INVALID_SIGNAL_PAYLOAD.rule,
          severity: OpenAdrErrorCode.INVALID_SIGNAL_PAYLOAD.severity,
          message: OpenAdrErrorCode.INVALID_SIGNAL_PAYLOAD.message(e.id, it.payload, e.signalType),
          line: sp.line,
          col: sp.col,
          endLine: sp.endLine,
          endCol: sp.endCol,
        });
      }
    }
  }

  return diags;
}
