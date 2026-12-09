// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  analyzeSysml2SpatialClashes,
  extractSysml2CadComponents,
  extractSysml2CadScene,
  type Sysml2CadComponent,
} from "@modelscript/sysml2/cad";
import { getSysml2CodeLenses } from "@modelscript/sysml2/code-lens";
import { createSysML2QueryEngine } from "@modelscript/sysml2/factory";
import { formatSysmlSource } from "@modelscript/sysml2/formatter";
import sysml2LangFallback from "@modelscript/sysml2/language";
import {
  FIELD_NAMES as sysml2FieldNames,
  semanticLegend as sysml2SemanticLegend,
  SYNTAX_NAMES as sysml2SyntaxNames,
} from "@modelscript/sysml2/parser";
import type { Range } from "vscode-languageserver";
import type { PluginCodeLensContext, PluginFormattingOptions } from "../LanguageRegistry.js";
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

type Sysml2CadHandlerContext = {
  documentManager?: { documents?: { get?: (u: string) => { getText?: () => string } | undefined } };
};

type Sysml2CadHandlerParams = {
  documentText?: string;
  text?: string;
  uri?: string;
  minClearance?: number;
  components?: Sysml2CadComponent[];
};

function resolveSysml2CadText(context: Sysml2CadHandlerContext, params: Sysml2CadHandlerParams): string {
  const text =
    params?.documentText ??
    params?.text ??
    context?.documentManager?.documents?.get?.(params?.uri ?? "")?.getText?.() ??
    "";
  return typeof text === "string" ? text : "";
}

export function registerSysml2CorePlugin(options: CorePluginsOptions): void {
  const { workspaceManager, parserService } = options;
  parserService?.registerSyntaxTables?.({
    sysml2: { syntaxNames: sysml2SyntaxNames, fieldNames: sysml2FieldNames },
  });
  ensureWorkspaceIndex(
    workspaceManager,
    "sysml2",
    () => workspaceManager.getWorkspaceIndex("sysml2"),
    sysml2LangFallback,
  );
  ensureWorkspaceIndex(
    workspaceManager,
    "sysml",
    () => workspaceManager.getWorkspaceIndex("sysml2"),
    sysml2LangFallback,
  );

  for (const sysmlId of ["sysml", "sysml2"] as const) {
    registerParserBackedPlugin(
      options,
      {
        id: sysmlId,
        name: "SysML v2",
        extensions: [".sysml", ".sysml2", ".kerml"],
        workspaceIndex: workspaceManager.getWorkspaceIndex("sysml2"),
        createQueryEngine: (
          idx: Parameters<typeof createSysML2QueryEngine>[0],
          tree?: Parameters<typeof createSysML2QueryEngine>[1],
        ) => createSysML2QueryEngine(idx, tree),
        languageDef: sysml2LangFallback,
        handlers: {
          "modelscript/getCadComponents": (context: Sysml2CadHandlerContext, params: Sysml2CadHandlerParams) => {
            const text = resolveSysml2CadText(context, params);
            return text.trim() ? extractSysml2CadComponents(text) : [];
          },
          "modelscript/getCadScene": (context: Sysml2CadHandlerContext, params: Sysml2CadHandlerParams) => {
            const text = resolveSysml2CadText(context, params);
            return text.trim()
              ? extractSysml2CadScene(text)
              : { components: [], clashes: analyzeSysml2SpatialClashes([]) };
          },
          "modelscript/analyzeSysml2SpatialClashes": (
            context: Sysml2CadHandlerContext,
            params: Sysml2CadHandlerParams,
          ) => {
            if (Array.isArray(params?.components)) {
              return analyzeSysml2SpatialClashes(params.components, { minClearance: params.minClearance });
            }
            const text = resolveSysml2CadText(context, params);
            const components = text.trim() ? extractSysml2CadComponents(text) : [];
            return analyzeSysml2SpatialClashes(components, { minClearance: params?.minClearance });
          },
        },
        customHandlers: {
          codeLens: (doc: DocInput, ctx?: PluginCodeLensContext) =>
            getSysml2CodeLenses(
              ctx?.text ?? docText(doc),
              ctx?.uri ?? docUri(doc),
              ctx as Parameters<typeof getSysml2CodeLenses>[2],
            ),
          format: (doc: FullTextDocumentLike, optionsArg?: PluginFormattingOptions) =>
            fullDocReplaceEdit(
              doc,
              formatSysmlSource(doc.getText(), {
                tabSize: optionsArg?.tabSize,
                insertSpaces: optionsArg?.insertSpaces,
              }),
            ),
          rangeFormat: (doc: FullTextDocumentLike, range: Range, optionsArg?: PluginFormattingOptions) =>
            fullDocReplaceEdit(
              doc,
              formatSysmlSource(doc.getText(), {
                tabSize: optionsArg?.tabSize,
                insertSpaces: optionsArg?.insertSpaces,
                startLine: range?.start?.line,
                endLine: range?.end?.line,
              }),
            ),
        },
        semanticLegend: sysml2SemanticLegend,
      },
      { parserKey: "sysml2", queryEngineKey: "sysml2" },
    );
  }
}
