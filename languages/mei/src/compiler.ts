// SPDX-License-Identifier: AGPL-3.0-or-later

import { lintMeiSource, type MeiLintDiagnostic } from "./lints.js";
import { RATIONAL_ZERO, addRational, parseMeiDuration, type Rational } from "./rational.js";

export interface MeiCompiledOutput {
  readonly diagnostics: readonly MeiLintDiagnostic[];
  readonly measureCount: number;
  readonly noteCount: number;
  readonly totalNoteDuration: Rational;
}

/**
 * Compiles an MEI XML document into semantic/counterpoint diagnostics and
 * exact rational duration totals.
 */
export function compileMeiDocument(source: string): MeiCompiledOutput {
  const diagnostics = lintMeiSource(source);
  const measureMatches = source.match(/<measure\b/g);
  const measureCount = measureMatches ? measureMatches.length : 0;

  let noteCount = 0;
  let totalNoteDuration = RATIONAL_ZERO;
  const noteRe = /<note\b([^>]*?)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = noteRe.exec(source)) !== null) {
    noteCount++;
    const attrs = m[1] ?? "";
    const durMatch = /\bdur\s*=\s*["']([^"']+)["']/.exec(attrs);
    const dotsMatch = /\bdots\s*=\s*["']([^"']+)["']/.exec(attrs);
    const r = parseMeiDuration(durMatch?.[1], dotsMatch?.[1]);
    if (r) {
      totalNoteDuration = addRational(totalNoteDuration, r);
    }
  }

  return {
    diagnostics,
    measureCount,
    noteCount,
    totalNoteDuration,
  };
}
