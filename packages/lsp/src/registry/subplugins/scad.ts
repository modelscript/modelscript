// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  formatScadDocument,
  getScadCodeActions,
  getScadCodeLenses,
  getScadCompletions,
  getScadDefinition,
  getScadHover,
  getScadReferences,
  getScadSignatureHelp,
} from "@modelscript/scad";
import scadLangFallback from "@modelscript/scad/language";
import { FIELD_NAMES as scadFieldNames, SYNTAX_NAMES as scadSyntaxNames } from "@modelscript/scad/parser";
import type { Position, Range } from "vscode-languageserver";
import type { PluginCodeLensContext } from "../LanguageRegistry.js";
import {
  type CorePluginsOptions,
  type DocInput,
  docText,
  docUri,
  fullDocReplaceEdit,
  type FullTextDocumentLike,
  registerParserBackedPlugin,
} from "../core-plugin-helpers.js";

export function registerScadCorePlugin(options: CorePluginsOptions): void {
  const { workspaceManager, parserService } = options;
  parserService?.registerSyntaxTables?.({
    scad: { syntaxNames: scadSyntaxNames, fieldNames: scadFieldNames },
  });

  registerParserBackedPlugin(options, {
    id: "scad",
    name: "OpenSCAD",
    extensions: [".scad"],
    languageDef: scadLangFallback,
    customHandlers: {
      hover: (offset: number, text: string) =>
        getScadHover(text, offset) as unknown as import("vscode-languageserver").Hover | null,
      complete: (offset: number, text: string) =>
        getScadCompletions(text, offset) as unknown as import("vscode-languageserver").CompletionItem[],
      signatureHelp: (doc: FullTextDocumentLike, position: Position) =>
        getScadSignatureHelp(doc.getText(), doc.offsetAt(position)) as unknown as
          import("vscode-languageserver").SignatureHelp | null,
      format: (doc: FullTextDocumentLike) => fullDocReplaceEdit(doc, formatScadDocument(doc.getText())),
      codeActions: (
        doc: FullTextDocumentLike,
        _range: Range,
        diagnostics: import("vscode-languageserver").Diagnostic[],
      ) =>
        getScadCodeActions(
          docText(doc),
          diagnostics,
          docUri(doc) || undefined,
        ) as unknown as import("vscode-languageserver").CodeAction[],
      definition: (offset: number, text: string, uri?: string) =>
        getScadDefinition(text, offset, uri ?? "", workspaceManager.unifiedWorkspace),
      references: (offset: number, text: string, uri?: string) =>
        getScadReferences(text, offset, uri ?? "", workspaceManager.unifiedWorkspace),
      codeLens: (doc: DocInput, ctx?: PluginCodeLensContext) =>
        getScadCodeLenses(
          ctx?.text ?? docText(doc),
          ctx?.uri ?? docUri(doc),
          ctx as Parameters<typeof getScadCodeLenses>[2],
        ),
    },
  });
}
