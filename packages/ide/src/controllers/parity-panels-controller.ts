// SPDX-License-Identifier: AGPL-3.0-or-later

import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/browser.js";
import { DigitalWaveformPanel } from "../digital-waveform-panel.js";
import { EdaTapeoutPanel } from "../eda-tapeout-panel.js";
import { IconEditorPanel } from "../icon-editor-panel.js";
import { ParameterSlidersPanel } from "../parameter-sliders-panel.js";
import { RlvrSandboxPanel } from "../rlvr-sandbox-panel.js";
import { SemanticDiffPanel } from "../semantic-diff-panel.js";
import { TelecomAasPanel } from "../telecom-aas-panel.js";
import type { BaseWebviewPanel } from "../webview/base-panel.js";
import {
  attachExtensionWebviewBridge,
  type ExtensionWebviewBridgeMessage,
} from "../webview/shared/extension-lsp-bridge.js";
import { ZonotopeReachabilityPanel } from "../zonotope-reachability-panel.js";

export interface ParityPanelCommandDefinition {
  command: string;
  title: string;
  category: "ModelScript";
  when?: string;
}

/**
 * VS Code command palette & menu metadata for all 6 editor feature-parity panels.
 */
export const PARITY_PANEL_COMMANDS: readonly ParityPanelCommandDefinition[] = [
  {
    command: "modelscript.openEdaTapeout",
    title: "Open EDA Tapeout Studio (RTL to GDSII)",
    category: "ModelScript",
    when: "resourceLangId == verilog || resourceLangId == systemverilog || resourceLangId == vhdl || resourceExtname =~ /^\\.(v|sv|vhd|vhdl)$/i",
  },
  {
    command: "modelscript.openDigitalWaveforms",
    title: "Open Digital Waveform Viewer (VCD / RTL)",
    category: "ModelScript",
  },
  {
    command: "modelscript.openParameterSliders",
    title: "Open Interactive Parameter Sliders",
    category: "ModelScript",
    when: "modelscript.activeEditorSupported",
  },
  {
    command: "modelscript.openIconEditor",
    title: "Open Modelica Icon Graphic Editor",
    category: "ModelScript",
    when: "resourceLangId == modelica || resourceExtname == .mo",
  },
  {
    command: "modelscript.openZonotopeReachability",
    title: "Open Zonotope Reachability & Constraints",
    category: "ModelScript",
    when: "modelscript.activeEditorSupported",
  },
  {
    command: "modelscript.openRlvrSandbox",
    title: "Open ModelScript RLVR Sandbox",
    category: "ModelScript",
  },
  {
    command: "modelscript.openTelecomAasViewer",
    title: "Open Telecom & AAS Artifact Studio",
    category: "ModelScript",
  },
  {
    command: "modelscript.openSemanticDiffStudio",
    title: "Open Semantic Equation Diff Studio",
    category: "ModelScript",
    when: "modelscript.activeEditorSupported",
  },
];

export interface ParityDocSyncPayload {
  documentUri: string;
  activeFileName: string;
  dialect: string;
  code: string;
  projectFiles?: Record<string, string> | undefined;
  extra?: Record<string, unknown> | undefined;
}

export interface ParityPanelSingletonHolder<T extends BaseWebviewPanel> {
  currentPanel: T | undefined;
  readonly viewType: string;
}

export interface ParityPanelInstanceContract {
  setDocument(document?: vscode.TextDocument, fallbackUri?: string): void;
  reveal(column: vscode.ViewColumn): void;
}

export interface AttachParityPanelLifecycleOptions {
  panel: vscode.WebviewPanel;
  html: string;
  title: string;
  client?: LanguageClient | undefined;
  disposables: vscode.Disposable[];
  getDocument: () => vscode.TextDocument | undefined;
  setDocument: (doc: vscode.TextDocument | undefined, fallbackUri?: string) => void;
  syncDocument: () => Promise<void> | void;
  onUnhandledMessage?: ((msg: ExtensionWebviewBridgeMessage) => Promise<void> | void) | undefined;
}

/**
 * Resolves the target `TextDocument` and optional fallback URI string from an explicit
 * command argument (`TextDocument | string | undefined`) or the active VS Code text editor.
 */
export function resolveParityTargetDocument(documentOrUri?: vscode.TextDocument | string): {
  document: vscode.TextDocument | undefined;
  fallbackUri: string | undefined;
} {
  if (documentOrUri && typeof documentOrUri === "object" && "uri" in documentOrUri) {
    return {
      document: documentOrUri,
      fallbackUri: documentOrUri.uri.toString(),
    };
  }

  if (typeof documentOrUri === "string" && documentOrUri.length > 0) {
    const matched = (vscode.workspace.textDocuments ?? []).find((d) => d.uri.toString() === documentOrUri);
    if (matched) {
      return { document: matched, fallbackUri: documentOrUri };
    }
    const active = vscode.window.activeTextEditor?.document;
    if (active && active.uri.toString() === documentOrUri) {
      return { document: active, fallbackUri: documentOrUri };
    }
    return { document: undefined, fallbackUri: documentOrUri };
  }

  const active = vscode.window.activeTextEditor?.document;
  if (active && active.uri.scheme !== "output") {
    return { document: active, fallbackUri: active.uri.toString() };
  }
  return { document: undefined, fallbackUri: undefined };
}

/**
 * Creates or reveals a singleton `BaseWebviewPanel`-derived parity panel.
 */
export function openParityWebviewPanel<T extends BaseWebviewPanel & ParityPanelInstanceContract>(
  holder: ParityPanelSingletonHolder<T>,
  title: string,
  extensionUri: vscode.Uri,
  factory: (panel: vscode.WebviewPanel, doc: vscode.TextDocument | undefined, fallbackUri?: string) => T,
  documentOrUri?: vscode.TextDocument | string,
): void {
  const { document, fallbackUri } = resolveParityTargetDocument(documentOrUri);
  const column = vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;

  if (holder.currentPanel) {
    holder.currentPanel.setDocument(document, fallbackUri);
    holder.currentPanel.reveal(column);
    return;
  }

  const panel = vscode.window.createWebviewPanel(holder.viewType, title, column, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
  });

  holder.currentPanel = factory(panel, document, fallbackUri);
}

/**
 * Wires standard HTML shell, `attachExtensionWebviewBridge`, `"ready"` sync,
 * active-editor tracking, and document-change sync for parity webview panels.
 */
export function attachParityPanelLifecycle(options: AttachParityPanelLifecycleOptions): void {
  const { panel, html, title, client, disposables, getDocument, setDocument, syncDocument, onUnhandledMessage } =
    options;

  panel.webview.html = html;

  const bridgeSub = attachExtensionWebviewBridge(panel.webview, {
    client,
    getDocument,
    title,
    languageId: getDocument()?.languageId,
    onUnhandledMessage: async (msg) => {
      if (msg.type === "ready") {
        await syncDocument();
        return;
      }
      await onUnhandledMessage?.(msg);
    },
  });
  disposables.push(bridgeSub);

  const editorSub = vscode.window.onDidChangeActiveTextEditor((editor) => {
    if (editor?.document && editor.document.uri.scheme !== "output") {
      setDocument(editor.document, editor.document.uri.toString());
    }
  });
  disposables.push(editorSub);

  const docChangeSub = vscode.workspace.onDidChangeTextDocument((ev) => {
    const current = getDocument();
    if (current && ev.document.uri.toString() === current.uri.toString()) {
      void syncDocument();
    }
  });
  disposables.push(docChangeSub);
}

/**
 * Collects sibling workspace/open files matching `filePattern` or `exactNames`
 * around the active document's parent folder.
 */
export async function collectSiblingFiles(
  doc: vscode.TextDocument | undefined,
  filePattern: RegExp,
  exactNames: readonly string[] = [],
): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const exactSet = new Set(exactNames.map((n) => n.toLowerCase()));

  const matches = (name: string) => filePattern.test(name) || exactSet.has(name.toLowerCase());

  for (const openDoc of vscode.workspace.textDocuments ?? []) {
    const name = openDoc.uri.path.split("/").pop();
    if (name && matches(name)) {
      files[name] = openDoc.getText();
    }
  }

  if (doc?.uri && typeof vscode.workspace.fs?.readDirectory === "function") {
    try {
      const parentUri = vscode.Uri.joinPath(doc.uri, "..");
      const entries = await vscode.workspace.fs.readDirectory(parentUri);
      let count = 0;
      for (const [name, fileType] of entries) {
        if (count >= 16) break;
        if (fileType !== vscode.FileType.File || !matches(name) || files[name] !== undefined) continue;
        try {
          const raw = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(parentUri, name));
          if (raw.byteLength <= 256 * 1024) {
            files[name] = new TextDecoder().decode(raw);
            count++;
          }
        } catch {
          // ignore unreadable sibling files
        }
      }
    } catch {
      // ignore virtual URI directory read errors
    }
  }

  return files;
}

/**
 * Builds the canonical `syncDocument` message posted from parity panels to React webviews.
 */
export function buildParitySyncMessage(
  doc: vscode.TextDocument | undefined,
  fallbackUri?: string,
  projectFiles?: Record<string, string>,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const documentUri = doc?.uri.toString() ?? fallbackUri ?? "";
  const activeFileName = documentUri.split("/").pop()?.split("?")[0] ?? "";
  const dialect = doc?.languageId || inferDialectFromFileName(activeFileName);
  const code = doc?.getText() ?? "";
  const payload: ParityDocSyncPayload & Record<string, unknown> = {
    documentUri,
    activeFileName,
    dialect,
    code,
    ...(projectFiles ? { projectFiles } : {}),
    ...(extra ?? {}),
  };
  return {
    type: "syncDocument",
    documentUri,
    activeFileName,
    dialect,
    code,
    ...(projectFiles ? { projectFiles } : {}),
    ...(extra ?? {}),
    data: payload,
  };
}

function inferDialectFromFileName(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".vhd") || lower.endsWith(".vhdl")) return "vhdl";
  if (lower.endsWith(".sv")) return "systemverilog";
  if (lower.endsWith(".v")) return "verilog";
  if (lower.endsWith(".vcd")) return "vcd";
  if (lower.endsWith(".mo")) return "modelica";
  if (lower.endsWith(".sysml") || lower.endsWith(".sysml2")) return "sysml2";
  if (lower.endsWith(".urdf")) return "urdf";
  if (lower.endsWith(".usd") || lower.endsWith(".usda") || lower.endsWith(".usdc")) return "usd";
  return "";
}

/**
 * Registers all 6 VS Code parity panel commands and returns their disposables.
 */
export function registerParityPanels(context: vscode.ExtensionContext, client?: LanguageClient): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand("modelscript.openEdaTapeout", (docOrUri?: vscode.TextDocument | string) => {
      EdaTapeoutPanel.createOrShow(context.extensionUri, client, docOrUri);
    }),
    vscode.commands.registerCommand("modelscript.openDigitalWaveforms", (docOrUri?: vscode.TextDocument | string) => {
      DigitalWaveformPanel.createOrShow(context.extensionUri, client, docOrUri);
    }),
    vscode.commands.registerCommand("modelscript.openParameterSliders", (docOrUri?: vscode.TextDocument | string) => {
      ParameterSlidersPanel.createOrShow(context.extensionUri, client, docOrUri);
    }),
    vscode.commands.registerCommand("modelscript.openIconEditor", (docOrUri?: vscode.TextDocument | string) => {
      IconEditorPanel.createOrShow(context.extensionUri, client, docOrUri);
    }),
    vscode.commands.registerCommand(
      "modelscript.openZonotopeReachability",
      (docOrUri?: vscode.TextDocument | string) => {
        ZonotopeReachabilityPanel.createOrShow(context.extensionUri, client, docOrUri);
      },
    ),
    vscode.commands.registerCommand("modelscript.openRlvrSandbox", (docOrUri?: vscode.TextDocument | string) => {
      RlvrSandboxPanel.createOrShow(context.extensionUri, client, docOrUri);
    }),
    vscode.commands.registerCommand("modelscript.openTelecomAasViewer", (docOrUri?: vscode.TextDocument | string) => {
      TelecomAasPanel.createOrShow(context.extensionUri, client, docOrUri);
    }),
    vscode.commands.registerCommand("modelscript.openSemanticDiffStudio", (docOrUri?: vscode.TextDocument | string) => {
      SemanticDiffPanel.createOrShow(context.extensionUri, client, docOrUri);
    }),
  ];
}
