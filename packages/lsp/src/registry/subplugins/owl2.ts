// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  formatOwl2Document,
  getOwl2CodeActions,
  getOwl2FoldingRanges,
  getOwl2InlayHints,
  getOwl2References,
  getOwl2RenameEdits,
} from "@modelscript/owl2";
import { createOWL2QueryEngine } from "@modelscript/owl2/factory";
import owl2LangFallback from "@modelscript/owl2/language";
import { FIELD_NAMES as owl2FieldNames, SYNTAX_NAMES as owl2SyntaxNames } from "@modelscript/owl2/parser";
import type { Position, Range } from "vscode-languageserver";
import type { PluginCodeLensContext } from "../LanguageRegistry.js";
import {
  type CorePluginsOptions,
  type DocInput,
  docText,
  docUri,
  ensureWorkspaceIndex,
  fullDocReplaceEdit,
  type FullTextDocumentLike,
  registerParserBackedPlugin,
} from "../core-plugin-helpers.js";

export function registerOwl2CorePlugin(options: CorePluginsOptions): void {
  const { workspaceManager, parserService } = options;
  parserService?.registerSyntaxTables?.({
    owl2: { syntaxNames: owl2SyntaxNames, fieldNames: owl2FieldNames },
  });
  ensureWorkspaceIndex(workspaceManager, "owl2", () => workspaceManager.getWorkspaceIndex("owl2"), owl2LangFallback);

  registerParserBackedPlugin(
    options,
    {
      id: "owl2",
      name: "OWL2",
      extensions: [".owl", ".owl2", ".ttl", ".ofn", ".fss", ".owx", ".rdf"],
      get workspaceIndex() {
        return workspaceManager.getWorkspaceIndex("owl2");
      },
      createQueryEngine: (
        idx: Parameters<typeof createOWL2QueryEngine>[0],
        tree?: Parameters<typeof createOWL2QueryEngine>[1],
      ) => createOWL2QueryEngine(idx, tree),
      languageDef: owl2LangFallback,
      customHandlers: {
        format: (doc: FullTextDocumentLike) => fullDocReplaceEdit(doc, formatOwl2Document(doc.getText(), doc.uri)),
        codeActions: (doc: DocInput, _range: Range, diagnostics: import("vscode-languageserver").Diagnostic[]) =>
          getOwl2CodeActions(
            docText(doc),
            diagnostics,
            docUri(doc) || undefined,
          ) as unknown as import("vscode-languageserver").CodeAction[],
        references: (offset: number, text: string, uri?: string) =>
          getOwl2References(text, offset, uri) as unknown as import("vscode-languageserver").Location[],
        rename: (doc: FullTextDocumentLike, position: Position, newName: string) =>
          getOwl2RenameEdits(doc.getText(), doc.offsetAt(position), newName, doc.uri) as unknown as
            import("vscode-languageserver").WorkspaceEdit | null,
        folding: (_tree: unknown, textArg?: string) => getOwl2FoldingRanges(textArg ?? ""),
        inlayHints: (doc: DocInput, range?: Range) =>
          getOwl2InlayHints(
            docText(doc),
            range,
            docUri(doc) || undefined,
          ) as unknown as import("vscode-languageserver").InlayHint[],
        codeLens: (_doc: DocInput, ctx?: PluginCodeLensContext) => ({
          appendUniversal: true,
          lenses: ctx?.flags?.["showVerification"]
            ? [
                {
                  range: ctx.headerRange ?? { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                  command: {
                    title: "✓ Verify Ontology Consistency (Description Logic Tableau)",
                    command: "modelscript.openContractExplorer",
                    arguments: [ctx?.uri ?? ""],
                  },
                },
              ]
            : [],
        }),
      },
    },
    { queryEngineKey: "owl2" },
  );
}
