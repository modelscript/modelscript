// SPDX-License-Identifier: AGPL-3.0-or-later

import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/browser.js";
import {
  attachParityPanelLifecycle,
  buildParitySyncMessage,
  openParityWebviewPanel,
} from "./controllers/parity-panels-controller.js";
import { BaseWebviewPanel } from "./webview/base-panel.js";

/**
 * Interactive Parameter Sliders panel for live parameter sweeping & simulation.
 * Mounts `@modelscript/editor`'s `ParameterSliderRibbon` inside VS Code.
 */
export class ParameterSlidersPanel extends BaseWebviewPanel {
  public static currentPanel: ParameterSlidersPanel | undefined;
  public static readonly viewType = "modelscript.parameterSliders";

  private document: vscode.TextDocument | undefined;
  private fallbackUri: string | undefined;

  public static createOrShow(
    extensionUri: vscode.Uri,
    client?: LanguageClient,
    documentOrUri?: vscode.TextDocument | string,
  ): void {
    openParityWebviewPanel(
      ParameterSlidersPanel,
      "Parameter Sliders",
      extensionUri,
      (panel, doc, uri) => new ParameterSlidersPanel(panel, extensionUri, client, doc, uri),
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
        title: "Parameter Sliders",
        scriptName: "parameter-sliders-webview.js",
      }),
      title: "Parameter Sliders",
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
    this.syncDocument();
  }

  public reveal(column: vscode.ViewColumn): void {
    this._panel.reveal(column);
  }

  private syncDocument(): void {
    void this._panel.webview.postMessage(buildParitySyncMessage(this.document, this.fallbackUri));
  }

  public override dispose(): void {
    ParameterSlidersPanel.currentPanel = undefined;
    super.dispose();
  }
}
