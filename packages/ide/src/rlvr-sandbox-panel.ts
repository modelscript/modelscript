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
 * ModelScript RLVR (Reinforcement Learning with Verifiable Rewards) Sandbox panel.
 * Mounts `@modelscript/editor`'s `ModelScriptRlvrSandboxPanel` inside VS Code.
 */
export class RlvrSandboxPanel extends BaseWebviewPanel {
  public static currentPanel: RlvrSandboxPanel | undefined;
  public static readonly viewType = "modelscript.rlvrSandbox";

  private document: vscode.TextDocument | undefined;
  private fallbackUri: string | undefined;

  public static createOrShow(
    extensionUri: vscode.Uri,
    client?: LanguageClient,
    documentOrUri?: vscode.TextDocument | string,
  ): void {
    openParityWebviewPanel(
      RlvrSandboxPanel,
      "ModelScript RLVR Sandbox",
      extensionUri,
      (panel, doc, uri) => new RlvrSandboxPanel(panel, extensionUri, client, doc, uri),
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
        title: "ModelScript RLVR Sandbox",
        scriptName: "rlvr-sandbox-webview.js",
      }),
      title: "ModelScript RLVR Sandbox",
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
    const configFiles = await collectSiblingFiles(this.document, /^$/, ["modelscript.yaml", "modelscript.lock"]);
    void this._panel.webview.postMessage(
      buildParitySyncMessage(this.document, this.fallbackUri, undefined, {
        manifestYaml: configFiles["modelscript.yaml"],
        lockfileJson: configFiles["modelscript.lock"],
      }),
    );
  }

  public override dispose(): void {
    RlvrSandboxPanel.currentPanel = undefined;
    super.dispose();
  }
}
