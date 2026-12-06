// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  cfdActionHandlers,
  cfdLanguage,
  getCfdCodeLenses,
  getCfdDocumentSymbols,
  getCfdHover,
  validateCfd,
} from "@modelscript/cfd";
import {
  feaActionHandlers,
  feaLanguage,
  getFeaCodeLenses,
  getFeaDocumentSymbols,
  getFeaHover,
  validateFea,
} from "@modelscript/fea";
import {
  compileIfcDocument,
  formatIfcDocument,
  getIfcCodeActions,
  getIfcCodeLenses,
  getIfcCompletions,
  getIfcDefinition,
  getIfcDocumentSymbols,
  getIfcHover,
  getIfcReferences,
  getIfcSignatureHelp,
  ifcLanguage,
  indexIfcDocument,
  lintIfcContent,
} from "@modelscript/ifc";
import {
  executeQifAction,
  formatQifDocument,
  getQifCodeActions,
  getQifCompletions,
  getQifDefinition,
  getQifDocumentSymbols,
  getQifHover,
  getQifInlayHints,
  getQifReferences,
  qifLanguage,
  validateQif,
} from "@modelscript/qif";
import {
  extractThreeMfCadComponents,
  getThreeMfDocumentSymbols,
  getThreeMfHover,
  threeMfLanguage,
  validateThreeMf,
} from "@modelscript/three-mf";
import { extractUsdCadComponents, usdLanguage, UsdLspService } from "@modelscript/usd";
import type { WorkspaceManager } from "../../services/workspace-manager.js";
import { globalLanguageRegistry, type PluginCodeLensContext } from "../LanguageRegistry.js";
import {
  type DocInput,
  docText,
  docUri,
  fullDocReplaceTextEdit,
  offsetToPos,
  registerStandardPlugin,
  toCodeLenses,
  toCompletionItems,
  toHover,
  type TreeWrapperInput,
} from "../standard-plugin.js";

type CadHandlerContext =
  | { documentManager?: { documents?: { get?: (uri: string) => { getText?: () => string } | undefined } } }
  | null
  | undefined;
type CadHandlerParams = { documentText?: string; text?: string; uri?: string } | null | undefined;

export const CAD_CONTINUUM_PLUGIN_IDS: readonly string[] = ["cfd", "fea", "qif", "three-mf", "usd", "ifc"];

/**
 * Registers the 5 3D CAD, digital metrology, and continuum physics language plugins.
 */
export function registerCadContinuumPlugins(workspaceManager: WorkspaceManager): void {
  // 1. CFD
  registerStandardPlugin({
    id: "cfd",
    name: "CFD",
    extensions: [".cfd", ".cfg", ".cfgt", ".su2", ".foam"],
    languageDef: cfdLanguage,
    symbols: getCfdDocumentSymbols,
    hoverPos: getCfdHover,
    validate: validateCfd,
    customHandlers: {
      codeLens: (doc: DocInput, ctx?: PluginCodeLensContext) => {
        const text = ctx?.text ?? docText(doc);
        const uri = ctx?.uri ?? docUri(doc);
        return toCodeLenses(getCfdCodeLenses(text, uri, ctx as Parameters<typeof getCfdCodeLenses>[2]));
      },
    },
    actionHandlers: cfdActionHandlers,
  });

  // 2. FEA
  registerStandardPlugin({
    id: "fea",
    name: "FEA",
    extensions: [".fea", ".inp", ".inpt", ".bdf", ".dat"],
    languageDef: feaLanguage,
    symbols: getFeaDocumentSymbols,
    hoverPos: getFeaHover,
    validate: validateFea,
    customHandlers: {
      codeLens: (doc: DocInput, ctx?: PluginCodeLensContext) => {
        const text = ctx?.text ?? docText(doc);
        const uri = ctx?.uri ?? docUri(doc);
        return toCodeLenses(getFeaCodeLenses(text, uri, ctx as Parameters<typeof getFeaCodeLenses>[2]));
      },
    },
    actionHandlers: feaActionHandlers,
  });

  // 3. QIF
  registerStandardPlugin({
    id: "qif",
    name: "QIF",
    extensions: [".qif", ".qif.xml", ".qif.json"],
    languageDef: qifLanguage,
    symbols: getQifDocumentSymbols,
    hoverOffset: getQifHover,
    validate: validateQif,
    customHandlers: {
      complete: (offset: number, text: string) =>
        getQifCompletions(text, offset).map((item) => ({
          label: item.label,
          kind: item.kind as import("vscode-languageserver").CompletionItemKind,
          ...(item.detail !== undefined ? { detail: item.detail } : {}),
          ...(item.documentation !== undefined ? { documentation: item.documentation } : {}),
          ...(item.insertText !== undefined ? { insertText: item.insertText } : {}),
        })),
      definition: (offset: number, text: string, uri?: string) =>
        getQifDefinition(text, offset, uri ?? "file:///document.qif", workspaceManager.unifiedWorkspace),
      references: (offset: number, text: string, uri?: string) =>
        getQifReferences(text, offset, uri ?? "file:///document.qif", workspaceManager.unifiedWorkspace),
      format: (doc: DocInput) => fullDocReplaceTextEdit(doc, formatQifDocument(docText(doc), docUri(doc) || undefined)),
      codeActions: (
        doc: DocInput,
        _range: import("vscode-languageserver").Range,
        diagnostics: import("vscode-languageserver").Diagnostic[],
      ) =>
        getQifCodeActions(
          docText(doc),
          diagnostics,
          docUri(doc) || undefined,
        ) as unknown as import("vscode-languageserver").CodeAction[],
      inlayHints: (doc: DocInput, range?: import("vscode-languageserver").Range) =>
        getQifInlayHints(docText(doc), range) as unknown as import("vscode-languageserver").InlayHint[],
    },
    actionHandlers: Object.fromEntries(
      [
        "qif_lint",
        "qif_spc",
        "qif_to_dae",
        "qif_to_sysml2",
        "qif_to_modelica",
        "qif_reconcile_step",
        "qif_synthesize_from_step",
      ].map((actionId) => [
        actionId,
        async (ctx: unknown, inputs: unknown) => {
          const c = ctx as { documentText?: string } | undefined;
          const inp = inputs as Record<string, unknown> | undefined;
          const text =
            typeof c?.documentText === "string"
              ? c.documentText
              : typeof inp?.["content"] === "string"
                ? inp["content"]
                : "";
          return executeQifAction(actionId, text, inp);
        },
      ]),
    ),
    handlers: {
      "modelscript/getCadComponents": async (context: CadHandlerContext, params: CadHandlerParams) => {
        const text =
          params?.documentText ??
          params?.text ??
          context?.documentManager?.documents?.get?.(params?.uri ?? "")?.getText?.() ??
          "";
        if (typeof text !== "string" || !text.trim()) return [];
        const [{ parseQif }, cad] = await Promise.all([import("@modelscript/qif"), import("@modelscript/cad")]);
        const doc = parseQif(text, params?.uri);
        if (doc.features.length > 0) {
          return doc.features.map((f, idx) => {
            const size = Math.max(0.05, (f.nominalSize ?? 10) * 0.01);
            const ft = f.featureType.toLowerCase();
            const solid =
              ft.includes("cylinder") || ft.includes("circle") || ft.includes("bore")
                ? cad.cylinder({ radius: size / 2, height: size * 1.4 })
                : ft.includes("sphere")
                  ? cad.sphere({ radius: size / 2 })
                  : ft.includes("plane")
                    ? cad.box({ width: size * 2.5, height: size * 2.5, depth: Math.max(0.01, size * 0.15) })
                    : cad.box({ width: size, height: size, depth: size });
            const mesh = cad.ManifoldWorker.evaluateSolid(solid);
            const pos: [number, number, number] = f.location
              ? [f.location[0] * 0.01, f.location[1] * 0.01, f.location[2] * 0.01]
              : [idx * 0.25, 0, 0];
            const color: [number, number, number, number] = ft.includes("plane")
              ? [0.22, 0.74, 0.97, 0.85]
              : [0.18, 0.83, 0.75, 0.95];
            return {
              name: f.name || f.id,
              shapeType: f.featureType,
              cad: {
                uri: params?.uri ?? "qif://inspection",
                position: pos,
              },
              proceduralMesh: {
                vertices: Array.from(mesh.vertices),
                indices: Array.from(mesh.indices),
                normals: Array.from(mesh.normals),
                color,
              },
            };
          });
        }

        if (doc.datumDefinitions.length === 0 && doc.characteristics.length === 0) return [];

        const synthesized: Array<Record<string, unknown>> = [];
        doc.datumDefinitions.forEach((d, dIdx) => {
          const solid = cad.box({ width: 0.4, height: 0.4, depth: 0.015 });
          const mesh = cad.ManifoldWorker.evaluateSolid(solid);
          synthesized.push({
            name: `Datum ${d.label}`,
            shapeType: "DatumPlane",
            cad: {
              uri: params?.uri ?? "qif://inspection",
              position: [dIdx * 0.45, 0, -0.04],
            },
            proceduralMesh: {
              vertices: Array.from(mesh.vertices),
              indices: Array.from(mesh.indices),
              normals: Array.from(mesh.normals),
              color: [0.22, 0.74, 0.97, 0.85],
            },
          });
        });

        doc.characteristics.forEach((c, cIdx) => {
          const isCyl = Boolean(c.isDiametrical) || /diameter|cylindricity|circularity|position/i.test(c.gdtType);
          const solid = isCyl
            ? cad.cylinder({ radius: 0.06, height: 0.14 })
            : cad.box({ width: 0.12, height: 0.12, depth: 0.12 });
          const mesh = cad.ManifoldWorker.evaluateSolid(solid);
          synthesized.push({
            name: `${c.gdtType}_${c.name || c.id}`,
            shapeType: c.gdtType,
            cad: {
              uri: params?.uri ?? "qif://inspection",
              position: [cIdx * 0.25, 0, 0.06],
            },
            proceduralMesh: {
              vertices: Array.from(mesh.vertices),
              indices: Array.from(mesh.indices),
              normals: Array.from(mesh.normals),
              color: [0.18, 0.83, 0.75, 0.95],
            },
          });
        });

        return synthesized;
      },
    },
  });

  // 4. 3MF
  registerStandardPlugin({
    id: "three-mf",
    name: "3MF",
    extensions: [".3mf", ".3mf.model"],
    languageDef: threeMfLanguage,
    symbols: getThreeMfDocumentSymbols,
    hoverOffset: getThreeMfHover,
    validateWithTree: validateThreeMf,
    handlers: {
      "modelscript/getCadComponents": (context: CadHandlerContext, params: CadHandlerParams) => {
        const text =
          params?.documentText ??
          params?.text ??
          context?.documentManager?.documents?.get?.(params?.uri ?? "")?.getText?.() ??
          "";
        return typeof text === "string" && text.trim() ? extractThreeMfCadComponents(text) : [];
      },
    },
  });

  // 5. OpenUSD
  const usdLspService = new UsdLspService();
  globalLanguageRegistry.register({
    id: "usd",
    name: "OpenUSD",
    extensions: [".usda", ".usd", ".usdc", ".usdz"],
    languageDef: usdLanguage,
    customHandlers: {
      symbols: (treeWrapper: TreeWrapperInput) =>
        usdLspService.getDocumentSymbols(typeof treeWrapper === "string" ? treeWrapper : (treeWrapper?.text ?? "")),
      hover: (offset: number, text: string) => toHover(usdLspService.getHover(text, offsetToPos(text, offset))),
      validate: (doc: DocInput) => usdLspService.validate(docText(doc)),
      complete: (offset: number, text: string) => toCompletionItems(usdLspService.getCompletions(text, offset)),
      definition: (offset: number, text: string, uri?: string) => usdLspService.getDefinition(text, offset, uri),
      references: (offset: number, text: string, uri?: string) => usdLspService.getReferences(text, offset, uri),
      format: (doc: DocInput) => fullDocReplaceTextEdit(doc, usdLspService.formatDocument(docText(doc))),
      codeActions: (
        doc: DocInput,
        _range: import("vscode-languageserver").Range,
        diagnostics: import("vscode-languageserver").Diagnostic[],
      ) =>
        usdLspService.getCodeActions(
          docText(doc),
          diagnostics as unknown as Parameters<typeof usdLspService.getCodeActions>[1],
          docUri(doc),
        ) as unknown as import("vscode-languageserver").CodeAction[],
    },
    handlers: {
      "modelscript/getCadComponents": (context: CadHandlerContext, params: CadHandlerParams) => {
        const text =
          params?.documentText ??
          params?.text ??
          context?.documentManager?.documents?.get?.(params?.uri ?? "")?.getText?.() ??
          "";
        return typeof text === "string" && text.trim() ? extractUsdCadComponents(text) : [];
      },
    },
    disposables: [],
  });

  // 6. IFC (ISO 16739 BIM)
  registerStandardPlugin({
    id: "ifc",
    name: "IFC",
    extensions: [".ifc", ".ifcspf"],
    languageDef: ifcLanguage,
    symbols: getIfcDocumentSymbols,
    hoverOffset: (text: string, offset: number) => getIfcHover(offset, text),
    validate: (text: string) =>
      lintIfcContent(text).map((d) => ({
        severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
        code: d.code,
        source: "ifc",
        message: d.message,
        range: {
          start: { line: Math.max(0, d.line - 1), character: Math.max(0, d.column - 1) },
          end: {
            line: Math.max(0, (d.endLine ?? d.line) - 1),
            character: Math.max(0, (d.endColumn ?? d.column + 1) - 1),
          },
        },
      })),
    customHandlers: {
      complete: (offset: number, text: string) => toCompletionItems(getIfcCompletions(text, offset)),
      definition: (offset: number, text: string, uri?: string) =>
        getIfcDefinition(text, offset, uri ?? "file:///model.ifc"),
      references: (offset: number, text: string, uri?: string) =>
        getIfcReferences(text, offset, uri ?? "file:///model.ifc"),
      signatureHelp: (doc: DocInput, position: import("vscode-languageserver").Position) =>
        getIfcSignatureHelp(
          {
            getText: () => docText(doc),
            offsetAt: (pos) =>
              typeof doc === "object" && doc !== null && typeof doc.offsetAt === "function" ? doc.offsetAt(pos) : 0,
          },
          position,
        ) as unknown as import("vscode-languageserver").SignatureHelp | null,
      format: (doc: DocInput) =>
        formatIfcDocument({
          getText: () => docText(doc),
        }) as unknown as import("vscode-languageserver").TextEdit[],
      codeLens: (doc: DocInput, ctx?: PluginCodeLensContext) =>
        toCodeLenses(
          getIfcCodeLenses(
            ctx?.text ?? docText(doc),
            ctx?.uri ?? docUri(doc),
            ctx as Parameters<typeof getIfcCodeLenses>[2],
          ),
        ),
      codeActions: (
        doc: DocInput,
        _range: import("vscode-languageserver").Range,
        diagnostics: import("vscode-languageserver").Diagnostic[],
      ) =>
        getIfcCodeActions(
          docText(doc),
          diagnostics,
          docUri(doc) || undefined,
        ) as unknown as import("vscode-languageserver").CodeAction[],
    },
    handlers: {
      "modelscript/getCadComponents": (context: CadHandlerContext, params: CadHandlerParams) => {
        const text =
          params?.documentText ??
          params?.text ??
          context?.documentManager?.documents?.get?.(params?.uri ?? "")?.getText?.() ??
          "";
        if (typeof text !== "string" || !text.trim()) return [];
        const docIndex = indexIfcDocument(text);
        const meshes = compileIfcDocument(docIndex, { applyVoids: true });
        return meshes.map((m) => ({
          name: m.name,
          shapeType: m.ifcType,
          cad: {
            uri: params?.uri ?? "ifc://model",
            position: [0, 0, 0] as [number, number, number],
          },
          proceduralMesh: {
            vertices: m.vertices,
            indices: m.indices,
            normals: m.normals,
            color: [...m.color, 1] as [number, number, number, number],
          },
        }));
      },
    },
  });

  if (
    workspaceManager?.unifiedWorkspace &&
    typeof workspaceManager.unifiedWorkspace.registerLanguageDef === "function"
  ) {
    for (const id of CAD_CONTINUUM_PLUGIN_IDS) {
      const plugin = globalLanguageRegistry.getPluginById(id);
      if (plugin?.languageDef) {
        workspaceManager.unifiedWorkspace.registerLanguageDef(plugin.id, plugin.languageDef);
      }
    }
  }
}
