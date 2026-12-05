// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  createPscadActionHandlers,
  formatPscadDocument,
  getPscadCodeLenses,
  getPscadCompletions,
  getPscadDefinitionLocation,
  getPscadDocumentSymbols,
  getPscadFoldingRanges,
  getPscadHover,
  getPscadInlayHints,
  getPscadQuickFixes,
  getPscadReferences,
  getPscadRenameEdits,
  pscadLanguage,
} from "@modelscript/pscad";
import type { Position, Range } from "vscode-languageserver";
import type { WorkspaceManager } from "../../services/workspace-manager.js";
import { globalLanguageRegistry, type PluginCodeLensContext } from "../LanguageRegistry.js";
import {
  type DocInput,
  docOffsetAt,
  docText,
  docUri,
  fullDocReplaceTextEdit,
  toCompletionItems,
  toFoldingKind,
  type TreeWrapperInput,
} from "../standard-plugin.js";

/**
 * Registers the standalone PSCAD language plugin on demand so opening a `.pscx`
 * file does not eagerly pull all other power & electronics language packages.
 */
export function registerPscadPlugin(workspaceManager: WorkspaceManager): void {
  const collectPscadDocs = (): Array<{ uri: string; text: string }> => {
    const docs: Array<{ uri: string; text: string }> = [];
    const wmDocs = (
      workspaceManager as unknown as {
        documentManager?: { documents?: { all?: () => Array<{ uri?: string; getText?: () => string }> } };
      }
    ).documentManager?.documents?.all?.();
    for (const d of wmDocs ?? []) {
      if (typeof d?.uri === "string" && /\.(pscx|pslx|pswx|psmx)$/i.test(d.uri) && typeof d.getText === "function") {
        docs.push({ uri: d.uri, text: d.getText() });
      }
    }
    return docs;
  };

  globalLanguageRegistry.register({
    id: "pscad",
    name: "PSCAD",
    extensions: [".pscx", ".pslx", ".pswx", ".psmx", ".psout"],
    languageDef: pscadLanguage,
    customHandlers: {
      symbols: (treeWrapper: TreeWrapperInput, textArg?: string) => {
        const text = textArg ?? (typeof treeWrapper === "string" ? treeWrapper : (treeWrapper?.text ?? ""));
        return getPscadDocumentSymbols(text);
      },
      folding: (_tree: unknown, textArg?: string) =>
        getPscadFoldingRanges(textArg ?? "").map((r) => ({
          startLine: r.startLine,
          endLine: r.endLine,
          kind: toFoldingKind(r.kind),
        })),
      hover: (offset: number, text: string) => {
        const h = getPscadHover(text, offset);
        return h ? { contents: { kind: "markdown", value: h.contents } } : null;
      },
      complete: (offset: number, text: string) => toCompletionItems(getPscadCompletions(text, offset)),
      definition: (offset: number, text: string, uri?: string) =>
        getPscadDefinitionLocation(text, offset, uri ?? "", collectPscadDocs(), workspaceManager.unifiedWorkspace),
      references: (offset: number, text: string, uri?: string) =>
        getPscadReferences(text, offset, uri ?? "", collectPscadDocs(), workspaceManager.unifiedWorkspace),
      inlayHints: (doc: DocInput, range?: Range) =>
        getPscadInlayHints(docText(doc), range).map((h) => ({
          position: { line: h.position.line, character: h.position.character },
          label: h.label,
          kind: h.kind === "parameter" ? 2 : 1,
          paddingLeft: h.paddingLeft ?? true,
        })),
      rename: (doc: DocInput, position: Position, newName: string) => {
        const text = docText(doc);
        const offset = docOffsetAt(doc, position);
        const changes = getPscadRenameEdits(text, offset, newName, docUri(doc), collectPscadDocs());
        return changes ? { changes } : null;
      },
      codeActions: (doc: DocInput) =>
        getPscadQuickFixes(docText(doc), docUri(doc)).map((fix) => ({
          title: fix.title,
          kind: "quickfix",
          edit: fix.edit,
        })),
      format: (doc: DocInput) => fullDocReplaceTextEdit(doc, formatPscadDocument(docText(doc))),
      codeLens: (doc: DocInput, ctx?: PluginCodeLensContext) =>
        getPscadCodeLenses(
          ctx?.text ?? docText(doc),
          ctx?.uri ?? docUri(doc),
          ctx as Parameters<typeof getPscadCodeLenses>[2],
        ),
    },
    actionHandlers: createPscadActionHandlers({
      buildDiagram: async (project, definitionName) => {
        const [{ PSCAD_MASTER_LIB_DIAGRAMS }, { buildPscadDiagram }] = await Promise.all([
          import("@modelscript/pscad"),
          import("@modelscript/diagram/pscad-diagram-builder"),
        ]);
        const cleanroomIcons = new Map<string, string>();
        for (const d of PSCAD_MASTER_LIB_DIAGRAMS) {
          if (!d.svg) continue;
          cleanroomIcons.set(d.namePath, d.svg);
          cleanroomIcons.set(d.namePath.toLowerCase(), d.svg);
        }
        return buildPscadDiagram(project, definitionName, { cleanroomIcons });
      },
      // Execute simulate_hybrid_emt directly on @modelscript/pscad's canonical EmtSolver
      // with strictNetlist: true by default rather than injecting a lossy EmtCircuit bridge.
      getEmtSolverRunner: async () => undefined,
    }),
    disposables: [],
  });

  if (
    workspaceManager?.unifiedWorkspace &&
    typeof workspaceManager.unifiedWorkspace.registerLanguageDef === "function"
  ) {
    const plugin = globalLanguageRegistry.getPluginById("pscad");
    if (plugin?.languageDef) {
      workspaceManager.unifiedWorkspace.registerLanguageDef(plugin.id, plugin.languageDef);
    }
  }
}
