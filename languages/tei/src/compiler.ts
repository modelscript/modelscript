// SPDX-License-Identifier: AGPL-3.0-or-later

import { StandoffGraphArena } from "@modelscript/runtime";
import { parseTeiXml, type TeiDocumentModel } from "./ast.js";
import { lintTeiModel, type TeiLintDiagnostic, type TeiLintOptions } from "./lints.js";
import {
  extractTeiModelCidocTriples,
  lowerTeiModelToStandoffSpans,
  type CidocTriple,
  type TeiCidocOptions,
  type TeiStandoffLoweringResult,
  type TeiStandoffOptions,
} from "./standoff.js";

export interface TeiCompiledOutput {
  readonly document: TeiDocumentModel;
  readonly diagnostics: readonly TeiLintDiagnostic[];
  readonly standoff: TeiStandoffLoweringResult;
  readonly triples: readonly CidocTriple[];
  readonly arena: StandoffGraphArena;
  readonly spanIds: readonly number[];
}

/**
 * Compiles a TEI P5 / EpiDoc XML document into validated diagnostics, standoff layers,
 * CIDOC-CRM triples, and a populated `StandoffGraphArena`.
 */
export function compileTeiDocument(
  source: string,
  options: TeiLintOptions & TeiStandoffOptions & TeiCidocOptions & { arena?: StandoffGraphArena } = {},
): TeiCompiledOutput {
  const document = parseTeiXml(source);
  const diagnostics = lintTeiModel(document, options);
  const standoff = lowerTeiModelToStandoffSpans(document, options);
  const triples = extractTeiModelCidocTriples(document, options);

  const arena = options.arena ?? new StandoffGraphArena();
  arena.setText(standoff.text);

  const spanIds: number[] = [];
  const witnessSpanById = new Map<string, number>();

  for (const span of standoff.spans) {
    const layerId = arena.internLayer(span.layer);
    const kindId = arena.internKind(span.tag);
    const spanId = arena.addSpan(layerId, kindId, span.start, span.end);
    spanIds.push(spanId);
    const xmlId = span.attributes["xml:id"] ?? span.attributes["id"];
    if (xmlId) {
      witnessSpanById.set(`#${xmlId}`, spanId);
    }
  }

  const refEdgeKind = arena.internKind("ref");
  for (let i = 0; i < standoff.spans.length; i++) {
    const sp = standoff.spans[i]!;
    const sourceSpanId = spanIds[i]!;
    const targetRef = sp.attributes["wit"] ?? sp.attributes["ref"] ?? sp.attributes["target"];
    if (!targetRef) continue;
    for (const token of targetRef.trim().split(/\s+/)) {
      const targetSpanId = witnessSpanById.get(token);
      if (targetSpanId !== undefined) {
        arena.addEdge(refEdgeKind, sourceSpanId, targetSpanId, token);
      }
    }
  }

  return {
    document,
    diagnostics,
    standoff,
    triples,
    arena,
    spanIds,
  };
}
