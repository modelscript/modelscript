// SPDX-License-Identifier: AGPL-3.0-or-later

import { offsetToLspPosition } from "@modelscript/dsl/xml";
import {
  collectWorkspaceDocuments,
  collectXmlElementsFromWasm,
  type WorkspaceDocumentInput,
  type WorkspaceLintDiagnostic,
} from "@modelscript/runtime";
import { parseCgmesFiles } from "../parser/cgmes-rdf-parser.js";
import { lintCgmesModel } from "./index.js";

/**
 * Performs multi-file CGMES RDF/XML profile linting across a workspace
 * (`EQ`, `TP`, `SSH`, `SV`, `DL`, `GL`), checking cross-profile `rdf:resource` /
 * `rdf:about` references via XML WASM CST and running ENTSO-E CGMES validation rules on the merged model.
 */
export function lintCgmesWorkspace(workspace: WorkspaceDocumentInput, rootUri?: string): WorkspaceLintDiagnostic[] {
  const docs = collectWorkspaceDocuments(workspace);
  const diagnostics: WorkspaceLintDiagnostic[] = [];
  const entries = Array.from(docs.entries());
  if (entries.length === 0) return diagnostics;

  const fallbackUri = rootUri ?? entries[0]?.[0] ?? "";
  const definedIds = new Set<string>();
  const referencedIds: Array<{ uri: string; xml: string; id: string; startOffset: number; endOffset: number }> = [];

  for (const [uri, xml] of entries) {
    for (const el of collectXmlElementsFromWasm(xml)) {
      const defRaw = el.attrs["rdf:ID"] ?? el.attrs["rdf:about"];
      if (defRaw) {
        const clean = defRaw.startsWith("#") ? defRaw.slice(1) : defRaw;
        if (clean) definedIds.add(clean);
      }
      const resRaw = el.attrs["rdf:resource"];
      if (resRaw?.startsWith("#")) {
        const id = resRaw.slice(1);
        const span = el.attrSpans["rdf:resource"];
        if (id) {
          referencedIds.push({
            uri,
            xml,
            id,
            startOffset: span?.start ?? el.start,
            endOffset: span?.end ?? el.openEnd,
          });
        }
      }
    }
  }

  for (const ref of referencedIds) {
    if (!definedIds.has(ref.id)) {
      const s = offsetToLspPosition(ref.xml, ref.startOffset);
      const e = offsetToLspPosition(ref.xml, Math.max(ref.startOffset + 1, ref.endOffset));
      diagnostics.push({
        uri: ref.uri,
        code: "C1011",
        rule: "unresolved-cgmes-resource",
        severity: "error",
        message: `CGMES rdf:resource '#${ref.id}' does not resolve to any rdf:ID or rdf:about in the workspace.`,
        line: s.line + 1,
        column: s.character + 1,
        endLine: e.line + 1,
        endColumn: e.character + 1,
      });
    }
  }

  const merged = parseCgmesFiles(entries.map(([, xml]) => xml));
  for (const d of lintCgmesModel(merged)) {
    diagnostics.push({
      uri: fallbackUri,
      code: d.code,
      rule: d.rule,
      severity: d.severity,
      message: d.message,
      line: d.line,
      column: d.column,
      endLine: d.endLine,
      endColumn: d.endColumn,
    });
  }

  return diagnostics;
}
