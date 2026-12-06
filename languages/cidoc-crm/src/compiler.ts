// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseCidocCrmSource, parseEdtfInterval, type CidocCrmDocument, type EdtfInterval } from "./ast.js";
import { lintCidocCrmAst, type CidocCrmLintDiagnostic } from "./lints.js";
import { projectCidocToOwl2Functional, projectCidocToSparqlInsert } from "./projections.js";

export interface CidocCrmCompiledOutput {
  readonly document: CidocCrmDocument;
  readonly diagnostics: readonly CidocCrmLintDiagnostic[];
  readonly intervals: ReadonlyMap<string, EdtfInterval>;
  readonly owl2Functional: string;
  readonly sparqlInsert: string;
}

/**
 * Compiles a CIDOC-CRM / LRMoo source document into AST, semantic/temporal diagnostics,
 * parsed EDTF intervals, OWL 2 Functional-Style Syntax, and SPARQL 1.1 INSERT DATA.
 */
export function compileCidocCrmDocument(
  source: string,
  ontologyIri = "http://example.org/cidoc-crm/ontology",
): CidocCrmCompiledOutput {
  const document = parseCidocCrmSource(source);
  const diagnostics = lintCidocCrmAst(document);
  const intervals = new Map<string, EdtfInterval>();

  for (const ts of document.timespans) {
    const parsed = parseEdtfInterval(ts.edtf);
    if (parsed) intervals.set(ts.id, parsed);
  }
  for (const ent of document.entities) {
    if (ent.timespan !== undefined) {
      if (ent.timespanIsLiteral) {
        const parsed = parseEdtfInterval(ent.timespan);
        if (parsed) intervals.set(ent.id, parsed);
      } else {
        const linked = intervals.get(ent.timespan);
        if (linked) intervals.set(ent.id, linked);
      }
    }
  }

  const owl2Functional = projectCidocToOwl2Functional(document, ontologyIri);
  const sparqlInsert = projectCidocToSparqlInsert(document);

  return {
    document,
    diagnostics,
    intervals,
    owl2Functional,
    sparqlInsert,
  };
}
