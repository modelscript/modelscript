// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  createPsseActionHandlers,
  extractPsseTheoryConstraints,
  formatPsseDocument,
  getPsseCodeActions,
  getPsseCompletions,
  getPsseDefinition,
  getPsseDocumentSymbols,
  getPsseHover,
  getPsseInlayHints,
  getPsseReferences,
  getPsseRenameEdits,
  psseLanguage,
  validatePsse,
} from "@modelscript/psse";
import type { Diagnostic, Position, Range } from "vscode-languageserver";
import type { WorkspaceManager } from "../../services/workspace-manager.js";
import { globalLanguageRegistry, type PluginCodeLensContext } from "../LanguageRegistry.js";
import {
  type DocInput,
  docText,
  docUri,
  offsetToPos,
  toCompletionItems,
  toHover,
  type TreeWrapperInput,
} from "../standard-plugin.js";

interface FullTextDocumentLike {
  uri: string;
  lineCount: number;
  getText(): string;
  offsetAt(position: Position): number;
  positionAt(offset: number): Position;
}

/**
 * Registers the standalone PSS/E language plugin on demand so opening a `.raw`
 * file does not eagerly pull all other power & electronics language packages.
 */
export function registerPssePlugin(workspaceManager: WorkspaceManager): void {
  void import("@modelscript/psse").then((m) => m.ensureBuiltInPsseLibraryRegistered?.());
  globalLanguageRegistry.register({
    id: "psse",
    name: "PSSE",
    extensions: [".raw", ".dyr", ".seq", ".con", ".mon", ".sub", ".sav", ".out"],
    languageDef: psseLanguage,
    get workspaceIndex() {
      return workspaceManager.unifiedWorkspace;
    },
    extractTheoryConstraints: extractPsseTheoryConstraints,
    customHandlers: {
      symbols: (treeWrapper: TreeWrapperInput) => {
        const text = typeof treeWrapper === "string" ? treeWrapper : (treeWrapper?.text ?? "");
        const uri =
          typeof treeWrapper !== "string" && typeof treeWrapper?.uri === "string" ? treeWrapper.uri : "model.raw";
        return getPsseDocumentSymbols(text, uri);
      },
      hover: (offset: number, text: string, uri?: string) => {
        const pos = offsetToPos(text, offset);
        return toHover(getPsseHover(text, pos, uri ?? "", workspaceManager.unifiedWorkspace));
      },
      validate: (doc: DocInput, tree?: unknown) => {
        const text = docText(doc);
        const uri = docUri(doc) || "model.raw";
        return validatePsse(text, uri, tree);
      },
      definition: (offset: number, text: string, uri?: string) => {
        const pos = offsetToPos(text, offset);
        return getPsseDefinition(text, pos, uri ?? "", workspaceManager.unifiedWorkspace);
      },
      references: (offset: number, text: string, uri?: string) => {
        const pos = offsetToPos(text, offset);
        return getPsseReferences(text, pos, uri ?? "", workspaceManager.unifiedWorkspace);
      },
      complete: (offset: number, text: string, uri?: string) => {
        const pos = offsetToPos(text, offset);
        return toCompletionItems(getPsseCompletions(text, pos, uri ?? ""));
      },
      inlayHints: (doc: DocInput, range?: Range) => {
        const text = docText(doc);
        const uri = docUri(doc) || "model.raw";
        return getPsseInlayHints(text, uri)
          .filter((h) => !range || (h.position.line >= range.start.line && h.position.line <= range.end.line))
          .map((h) => ({
            position: { line: h.position.line, character: h.position.character },
            label: h.label,
            kind: h.kind === 2 ? 2 : 1,
            paddingLeft: h.paddingLeft ?? false,
            paddingRight: h.paddingRight ?? true,
          }));
      },
      rename: (doc: DocInput, position: Position, newName: string) => {
        const text = docText(doc);
        return getPsseRenameEdits(
          text,
          position,
          newName,
          docUri(doc),
          workspaceManager.unifiedWorkspace as unknown as Parameters<typeof getPsseRenameEdits>[4],
        );
      },
      codeActions: (doc: DocInput, range: Range, diagnostics: Diagnostic[]) =>
        getPsseCodeActions(
          docText(doc),
          range,
          diagnostics as unknown as Parameters<typeof getPsseCodeActions>[2],
          docUri(doc),
        ).map((fix) => ({
          title: fix.title,
          kind: "quickfix",
          edit: fix.edit,
          ...(fix.isPreferred !== undefined ? { isPreferred: fix.isPreferred } : {}),
        })),
      format: (doc: FullTextDocumentLike) => {
        const formatted = formatPsseDocument(doc.getText(), doc.uri);
        const lastLine = doc.lineCount - 1;
        const lastChar = doc.getText().length - doc.offsetAt({ line: lastLine, character: 0 });
        return [
          {
            range: {
              start: { line: 0, character: 0 },
              end: { line: lastLine, character: lastChar },
            },
            newText: formatted,
          },
        ];
      },
      codeLens: (_doc: DocInput, ctx?: PluginCodeLensContext) => ({
        appendUniversal: true,
        lenses: ctx?.flags?.["showSimulate"]
          ? [
              {
                range: ctx.headerRange ?? { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                command: {
                  title: "⊞ Open PSS/E Grid Workbench & Tables",
                  command: "modelscript.openRawWorkbench",
                  arguments: [ctx?.uri ?? ""],
                },
              },
            ]
          : [],
      }),
    },
    actionHandlers: createPsseActionHandlers(() => workspaceManager.unifiedWorkspace),
    disposables: [],
  });

  if (
    workspaceManager?.unifiedWorkspace &&
    typeof workspaceManager.unifiedWorkspace.registerLanguageDef === "function"
  ) {
    const plugin = globalLanguageRegistry.getPluginById("psse");
    if (plugin?.languageDef) {
      workspaceManager.unifiedWorkspace.registerLanguageDef(plugin.id, plugin.languageDef);
    }
  }
}
