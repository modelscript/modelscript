// SPDX-License-Identifier: AGPL-3.0-or-later

import modelscriptLangFallback from "@modelscript/modelscript/language";
import type { CodeLens } from "vscode-languageserver";
import type { PluginCodeLensContext } from "../LanguageRegistry.js";
import { type CorePluginsOptions, type DocInput, registerParserBackedPlugin } from "../core-plugin-helpers.js";

export function registerModelscriptCorePlugin(options: CorePluginsOptions): void {
  const { workspaceManager } = options;

  registerParserBackedPlugin(
    options,
    {
      id: "modelscript",
      name: "ModelScript",
      extensions: [".modelscript", ".msx"],
      workspaceIndex: workspaceManager.getWorkspaceIndex("modelscript"),
      languageDef: modelscriptLangFallback,
      handlers: modelscriptLangFallback.lsp?.handlers,
      customHandlers: {
        codeLens: (_doc: DocInput, ctx?: PluginCodeLensContext) => {
          const range = ctx?.headerRange ?? { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
          const uri = ctx?.uri ?? "";
          const out: CodeLens[] = [];
          if (ctx?.flags?.["showSimulate"]) {
            out.push({
              range,
              command: {
                title: "▶ Simulate ModelScript Study",
                command: "modelscript.action.simulate",
                arguments: [uri],
              },
            });
          }
          if (ctx?.flags?.["showVerification"]) {
            out.push({
              range,
              command: {
                title: "✓ Verify Formal Contracts",
                command: "modelscript.openContractExplorer",
                arguments: [uri],
              },
            });
          }
          return { appendUniversal: true, lenses: out };
        },
      },
    },
    { queryEngineKey: "modelscript" },
  );
}
