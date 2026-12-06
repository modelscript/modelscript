// SPDX-License-Identifier: AGPL-3.0-or-later

import { lintConlluSource, type ConlluLintDiagnostic } from "./lints.js";
import { lowerConlluToStandoffSpans, type ConlluStandoffDocument } from "./lowering.js";

export interface ConlluCompiledOutput {
  readonly diagnostics: readonly ConlluLintDiagnostic[];
  readonly standoff: ConlluStandoffDocument;
  readonly sentenceCount: number;
  readonly tokenCount: number;
  readonly multiwordCount: number;
  readonly edgeCount: number;
}

/**
 * Compiles a Universal Dependencies CoNLL-U document into semantic diagnostics and
 * standoff sentence/token/multiword/dependency-edge records.
 */
export function compileConlluDocument(source: string): ConlluCompiledOutput {
  const diagnostics = lintConlluSource(source);
  const standoff = lowerConlluToStandoffSpans(source);

  return {
    diagnostics,
    standoff,
    sentenceCount: standoff.sentences.length,
    tokenCount: standoff.tokens.length,
    multiwordCount: standoff.multiwords.length,
    edgeCount: standoff.dependencyEdges.length,
  };
}
