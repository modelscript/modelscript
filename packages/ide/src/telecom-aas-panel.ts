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
 * Interactive Telecom & AAS Artifact Studio panel.
 * Renders Fiber Splice Matrix, OTDR Trace, Microwave Fresnel Profile,
 * RF MPE Exclusion Zone, and AAS Package Inspector views inside VS Code.
 */
export class TelecomAasPanel extends BaseWebviewPanel {
  public static currentPanel: TelecomAasPanel | undefined;
  public static readonly viewType = "modelscript.telecomAasViewer";

  private document: vscode.TextDocument | undefined;
  private fallbackUri: string | undefined;

  public static createOrShow(
    extensionUri: vscode.Uri,
    client?: LanguageClient,
    documentOrUri?: vscode.TextDocument | string,
  ): void {
    openParityWebviewPanel(
      TelecomAasPanel,
      "Telecom & AAS Artifact Studio",
      extensionUri,
      (panel, doc, uri) => new TelecomAasPanel(panel, extensionUri, client, doc, uri),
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
        title: "Telecom & AAS Artifact Studio",
        scriptName: "telecom-aas-webview.js",
      }),
      title: "Telecom & AAS Artifact Studio",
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
    const projectFiles = await collectSiblingFiles(this.document, /\.(fiber|otdr|mw|mpe|aas|aasx|json)$/i);
    void this._panel.webview.postMessage(buildParitySyncMessage(this.document, this.fallbackUri, projectFiles));
  }

  public override dispose(): void {
    TelecomAasPanel.currentPanel = undefined;
    super.dispose();
  }
}
