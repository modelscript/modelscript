// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  formatModelicaRange,
  formatModelicaTree,
  getModelicaCodeLenses,
  modelicaActionHandlers,
  modelicaLanguage,
} from "@modelscript/modelica";
import { createModelicaQueryEngine } from "@modelscript/modelica/factory";
import modelicaLangFallback from "@modelscript/modelica/language";
import type { Range } from "vscode-languageserver";
import { getModelicaQuickFixes } from "../services/modelica-code-actions.js";
import type { WorkspaceManager } from "../services/workspace-manager.js";
import type { PluginFormatContext, PluginFormattingOptions } from "./LanguageRegistry.js";
import {
  type CorePluginsOptions,
  ensureWorkspaceIndex,
  fullDocReplaceEdit,
  type FullTextDocumentLike,
  registerParserBackedPlugin,
} from "./core-plugin-helpers.js";

const registeredModelicaWorkspaces = new WeakSet<WorkspaceManager>();

/**
 * Registers only the Modelica core plugin eagerly for lightweight browser worker boot.
 * Other core plugins (SysML v2, STEP, OWL2, OpenSCAD, CSV, LAS, ModelScript) are
 * loaded on demand via `ensureCoreSubPluginLoaded()` when a matching document opens.
 */
export function registerModelicaCorePlugin(options: CorePluginsOptions): void {
  const { workspaceManager } = options;

  if (registeredModelicaWorkspaces.has(workspaceManager)) {
    const ws = workspaceManager.getWorkspaceIndex("modelica");
    const plugin = globalLanguageRegistryRef()?.getPluginById("modelica");
    if (ws && plugin && !plugin.workspaceIndex) {
      plugin.workspaceIndex = ws;
    }
    return;
  }
  registeredModelicaWorkspaces.add(workspaceManager);

  ensureWorkspaceIndex(
    workspaceManager,
    "modelica",
    () => workspaceManager.getWorkspaceIndex("modelica"),
    modelicaLangFallback,
  );

  registerParserBackedPlugin(
    options,
    {
      id: "modelica",
      name: "Modelica",
      extensions: [".mo", ".mos", ".msim"],
      workspaceIndex: workspaceManager.getWorkspaceIndex("modelica"),
      createQueryEngine: (
        idx: Parameters<typeof createModelicaQueryEngine>[0],
        tree?: Parameters<typeof createModelicaQueryEngine>[1],
      ) => createModelicaQueryEngine(idx, tree),
      languageDef: modelicaLanguage,
      handlers: modelicaLanguage.lsp?.handlers,
      customHandlers: {
        codeActions: (doc, range, diagnostics) => getModelicaQuickFixes(doc, range, diagnostics),
        codeLens: (doc, ctx) =>
          getModelicaCodeLenses(
            doc as Parameters<typeof getModelicaCodeLenses>[0],
            ctx as Parameters<typeof getModelicaCodeLenses>[1],
          ),
        format: (doc: FullTextDocumentLike, _options?: PluginFormattingOptions, ctx?: PluginFormatContext) => {
          if (ctx?.isParserReady && !ctx.isParserReady()) return [];
          const tree = ctx?.getDocumentTree?.(doc.uri);
          if (!tree) return [];
          return fullDocReplaceEdit(
            doc,
            formatModelicaTree(tree as Parameters<typeof formatModelicaTree>[0], doc.getText()),
          );
        },
        rangeFormat: (
          doc: FullTextDocumentLike,
          range: Range,
          options?: PluginFormattingOptions,
          ctx?: PluginFormatContext,
        ) => {
          const tree = ctx?.getDocumentTree?.(doc.uri) ?? null;
          return fullDocReplaceEdit(
            doc,
            formatModelicaRange(
              tree as Parameters<typeof formatModelicaRange>[0],
              doc.getText(),
              range?.start?.line ?? 0,
              range?.end?.line ?? Math.max(0, doc.lineCount - 1),
              options?.tabSize ?? 2,
            ),
          );
        },
      },
      actionHandlers: modelicaActionHandlers,
    },
    { queryEngineKey: "modelica" },
  );
}

import { globalLanguageRegistry } from "./LanguageRegistry.js";
function globalLanguageRegistryRef() {
  return globalLanguageRegistry;
}
