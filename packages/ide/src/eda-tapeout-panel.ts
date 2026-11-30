// SPDX-License-Identifier: AGPL-3.0-or-later

import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/browser.js";
import {
  attachParityPanelLifecycle,
  buildParitySyncMessage,
  collectSiblingFiles,
  openParityWebviewPanel,
} from "./controllers/parity-panels-controller.js";
import { BaseWebviewPanel } from "./webview/base-panel.js";

/**
 * Interactive Silicon Tapeout & Verification Studio panel (Verilog / VHDL -> GDSII).
 * Mounts `@modelscript/editor`'s `EdaTapeoutPanel` inside VS Code.
 */
export class EdaTapeoutPanel extends BaseWebviewPanel {
  public static currentPanel: EdaTapeoutPanel | undefined;
  public static readonly viewType = "modelscript.edaTapeout";

  private document: vscode.TextDocument | undefined;
  private fallbackUri: string | undefined;

  public static createOrShow(
    extensionUri: vscode.Uri,
    client?: LanguageClient,
    documentOrUri?: vscode.TextDocument | string,
  ): void {
    openParityWebviewPanel(
      EdaTapeoutPanel,
      "EDA Tapeout Studio",
      extensionUri,
      (panel, doc, uri) => new EdaTapeoutPanel(panel, extensionUri, client, doc, uri),
      documentOrUri,
    );
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    client?: LanguageClient,
    document?: vscode.TextDocument,
    fallbackUri?: string,
  ) {
    super(panel, extensionUri);
    this.document = document;
    this.fallbackUri = fallbackUri;

    attachParityPanelLifecycle({
      panel: this._panel,
      html: this.getHtmlShell({
        title: "EDA Tapeout Studio",
        scriptName: "eda-tapeout-webview.js",
      }),
      title: "EDA Tapeout Studio",
      client,
      disposables: this._disposables,
      getDocument: () => this.document,
      setDocument: (doc, uri) => this.setDocument(doc, uri),
      syncDocument: () => this.syncDocument(),
    });
  }

  public setDocument(document?: vscode.TextDocument, fallbackUri?: string): void {
    this.document = document;
    this.fallbackUri = fallbackUri ?? document?.uri.toString();
    void this.syncDocument();
  }

  public reveal(column: vscode.ViewColumn): void {
    this._panel.reveal(column);
  }

  private async syncDocument(): Promise<void> {
    const projectFiles = await collectSiblingFiles(this.document, /\.(v|sv|vhd|vhdl)$/i);
    void this._panel.webview.postMessage(buildParitySyncMessage(this.document, this.fallbackUri, projectFiles));
  }

  public override dispose(): void {
    EdaTapeoutPanel.currentPanel = undefined;
    super.dispose();
  }
}
