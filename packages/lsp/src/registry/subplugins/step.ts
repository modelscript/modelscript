// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  formatStepDocument,
  getStepCodeActions,
  getStepCodeLenses,
  getStepCompletions,
  getStepDefinition,
  getStepHover,
  getStepReferences,
  getStepSignatureHelp,
  stepLanguage,
} from "@modelscript/step";
import { FIELD_NAMES as stepFieldNames, SYNTAX_NAMES as stepSyntaxNames } from "@modelscript/step/parser";
import type { Position, Range } from "vscode-languageserver";
import type { PluginCodeLensContext } from "../LanguageRegistry.js";
import {
  type CorePluginsOptions,
  type DocInput,
  docText,
  docUri,
  registerParserBackedPlugin,
} from "../core-plugin-helpers.js";

export function registerStepCorePlugin(options: CorePluginsOptions): void {
  const { workspaceManager, parserService } = options;
  parserService?.registerSyntaxTables?.({
    step: { syntaxNames: stepSyntaxNames, fieldNames: stepFieldNames },
  });

  registerParserBackedPlugin(
    options,
    {
      id: "step",
      name: "STEP",
      extensions: [".step", ".stp", ".p21"],
      languageDef: stepLanguage,
      handlers: stepLanguage.lsp?.handlers,
      customHandlers: {
        complete: (offset: number, text: string) =>
          getStepCompletions(text, offset) as unknown as import("vscode-languageserver").CompletionItem[],
        codeActions: (doc: DocInput, _range: Range, diagnostics: import("vscode-languageserver").Diagnostic[]) =>
          getStepCodeActions(
            docText(doc),
            diagnostics,
            docUri(doc) || undefined,
          ) as unknown as import("vscode-languageserver").CodeAction[],
        definition: (offset: number, text: string, uri?: string) =>
          getStepDefinition(text, offset, uri ?? "", workspaceManager.unifiedWorkspace),
        references: (offset: number, text: string, uri?: string) =>
          getStepReferences(text, offset, uri ?? "", workspaceManager.unifiedWorkspace),
        hover: (offset: number, text: string, uri?: string) => getStepHover(offset, text, uri),
        signatureHelp: (doc: Parameters<typeof getStepSignatureHelp>[0], position: Position) =>
          getStepSignatureHelp(doc, position),
        format: (doc: Parameters<typeof formatStepDocument>[0]) => formatStepDocument(doc),
        codeLens: (doc: DocInput, ctx?: PluginCodeLensContext) =>
          getStepCodeLenses(
            ctx?.text ?? docText(doc),
            ctx?.uri ?? docUri(doc),
            ctx as Parameters<typeof getStepCodeLenses>[2],
          ),
      },
    },
    { queryEngineKey: "step" },
  );
}
