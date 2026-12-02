// SPDX-License-Identifier: AGPL-3.0-or-later

import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/browser.js";
import { collectSiblingFiles } from "./controllers/parity-panels-controller.js";
import { BaseCustomEditorProvider, type HtmlShellOptions } from "./webview/base-custom-editor-provider.js";
import { getActiveVsCodeColorMode } from "./webview/shared/extension-lsp-bridge.js";

const KICAD_SIBLING_FILE_PATTERN = /\.(kicad_pcb|kicad_sch|kicad_sym|kicad_dru|kicad_pro)$/i;
const DOC_CHANGE_DEBOUNCE_MS = 150;

interface KiCadWebviewMessage {
  type?: string;
  content?: unknown;
  fileName?: unknown;
}

function resolveSiblingFileUri(documentUri: vscode.Uri, fileName: string): vscode.Uri | undefined {
  const segments = fileName
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0 || segments.includes("..")) {
    return undefined;
  }
  const parentUri = vscode.Uri.joinPath(documentUri, "..");
  return vscode.Uri.joinPath(parentUri, ...segments);
}

/**
 * Dedicated VS Code / Desktop IDE Custom Text Editor for KiCad PCB (`.kicad_pcb`)
 * and Schematic (`.kicad_sch`) files, powered by `@modelscript/editor`'s `PcbTapeoutPanel`.
 */
export class KiCadCustomEditorProvider extends BaseCustomEditorProvider {
  public static readonly viewType = "modelscript.kicadEditor";

  private readonly client?: LanguageClient | undefined;

  constructor(context: vscode.ExtensionContext, client?: LanguageClient) {
    super(context);
    this.client = client;
  }

  public async resolveCustomTextEditor(
    document: vscode.TextDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken,
  ): Promise<void> {
    void this.client;

    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.context.extensionUri],
    };

    webviewPanel.webview.html = this.getHtmlShell(webviewPanel.webview, {
      title: "KiCad PCB / Schematic Studio",
      scriptName: "kicad-editor-webview.js",
      isModule: true,
    } as HtmlShellOptions);

    let disposed = false;
    let changeDebounceTimer: ReturnType<typeof setTimeout> | undefined;
    let lastAppliedSource: string | undefined;
    let lastAppliedVersion: number | undefined;

    const postHostConfig = () => {
      if (disposed) return;
      void webviewPanel.webview.postMessage({
        type: "hostConfig",
        colorMode: getActiveVsCodeColorMode(),
        locale: typeof vscode.env?.language === "string" ? vscode.env.language : "en",
      });
    };

    const syncDocument = async (): Promise<void> => {
      if (disposed) return;
      const projectFiles = await collectSiblingFiles(document, KICAD_SIBLING_FILE_PATTERN);
      if (disposed) return;

      const documentUri = document.uri.toString();
      const activeFileName = document.uri.path.split("/").pop() ?? documentUri.split("/").pop()?.split("?")[0] ?? "";

      await webviewPanel.webview.postMessage({
        type: "syncDocument",
        colorMode: getActiveVsCodeColorMode(),
        data: {
          documentUri,
          activeFileName,
          dialect: "kicad",
          code: document.getText(),
          projectFiles,
        },
      });
    };

    const applyFullDocumentEdit = async (
      targetDoc: vscode.TextDocument,
      content: string,
      trackSelfEcho: boolean,
    ): Promise<boolean> => {
      const currentText = targetDoc.getText();
      if (content === currentText) {
        return false;
      }

      if (trackSelfEcho) {
        lastAppliedSource = content;
        lastAppliedVersion = undefined;
      }

      const fullRange = new vscode.Range(targetDoc.positionAt(0), targetDoc.positionAt(currentText.length));
      const edit = new vscode.WorkspaceEdit();
      edit.replace(targetDoc.uri, fullRange, content);
      const applied = await vscode.workspace.applyEdit(edit);

      if (trackSelfEcho) {
        if (applied) {
          lastAppliedVersion = targetDoc.version;
        } else {
          lastAppliedSource = undefined;
        }
      }
      return applied;
    };

    const themeSub =
      typeof vscode.window.onDidChangeActiveColorTheme === "function"
        ? vscode.window.onDidChangeActiveColorTheme(() => {
            if (disposed) return;
            void webviewPanel.webview.postMessage({
              type: "syncTheme",
              colorMode: getActiveVsCodeColorMode(),
            });
          })
        : new vscode.Disposable(() => {});

    const docChangeSub = vscode.workspace.onDidChangeTextDocument((ev) => {
      if (disposed || ev.document.uri.toString() !== document.uri.toString()) {
        return;
      }

      if (changeDebounceTimer !== undefined) {
        clearTimeout(changeDebounceTimer);
      }

      changeDebounceTimer = setTimeout(() => {
        changeDebounceTimer = undefined;
        if (disposed) return;

        const currentText = document.getText();
        const currentVersion = document.version;
        if (
          lastAppliedSource !== undefined &&
          currentText === lastAppliedSource &&
          (lastAppliedVersion === undefined || currentVersion === lastAppliedVersion)
        ) {
          lastAppliedSource = undefined;
          lastAppliedVersion = undefined;
          return;
        }

        lastAppliedSource = undefined;
        lastAppliedVersion = undefined;
        void syncDocument();
      }, DOC_CHANGE_DEBOUNCE_MS);
    });

    const msgSub = webviewPanel.webview.onDidReceiveMessage(async (rawMessage: unknown) => {
      if (disposed || !rawMessage || typeof rawMessage !== "object") {
        return;
      }
      const message = rawMessage as KiCadWebviewMessage;

      switch (message.type) {
        case "getHostConfig": {
          postHostConfig();
          break;
        }

        case "ready": {
          await syncDocument();
          break;
        }

        case "applySource": {
          if (typeof message.content !== "string") break;
          await applyFullDocumentEdit(document, message.content, true);
          break;
        }

        case "updateProjectFile": {
          if (typeof message.fileName !== "string" || typeof message.content !== "string") {
            break;
          }
          const targetUri = resolveSiblingFileUri(document.uri, message.fileName);
          if (!targetUri) break;

          const openDoc = (vscode.workspace.textDocuments ?? []).find(
            (doc) => doc.uri.toString() === targetUri.toString(),
          );
          if (openDoc) {
            await applyFullDocumentEdit(openDoc, message.content, openDoc.uri.toString() === document.uri.toString());
          } else {
            await vscode.workspace.fs.writeFile(targetUri, new TextEncoder().encode(message.content));
          }

          await syncDocument();
          break;
        }
      }
    });

    webviewPanel.onDidDispose(() => {
      disposed = true;
      if (changeDebounceTimer !== undefined) {
        clearTimeout(changeDebounceTimer);
        changeDebounceTimer = undefined;
      }
      themeSub.dispose();
      docChangeSub.dispose();
      msgSub.dispose();
    });
  }
}
