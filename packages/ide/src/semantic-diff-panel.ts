// SPDX-License-Identifier: AGPL-3.0-or-later

import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/browser.js";
import {
  attachParityPanelLifecycle,
  buildParitySyncMessage,
  openParityWebviewPanel,
} from "./controllers/parity-panels-controller.js";
import type { GitExtensionExports } from "./scm-integration.js";
import { BaseWebviewPanel } from "./webview/base-panel.js";

/**
 * Visual Semantic Equation Diff Studio panel.
 * Queries `modelscript/getSemanticDiff` over the LSP bridge and provides
 * local baseline-vs-current equation/variable/parameter semantic diffing.
 */
export class SemanticDiffPanel extends BaseWebviewPanel {
  public static currentPanel: SemanticDiffPanel | undefined;
  public static readonly viewType = "modelscript.semanticDiffStudio";

  private document: vscode.TextDocument | undefined;
  private fallbackUri: string | undefined;

  public static createOrShow(
    extensionUri: vscode.Uri,
    client?: LanguageClient,
    documentOrUri?: vscode.TextDocument | string,
  ): void {
    openParityWebviewPanel(
      SemanticDiffPanel,
      "Semantic Equation Diff Studio",
      extensionUri,
      (panel, doc, uri) => new SemanticDiffPanel(panel, extensionUri, client, doc, uri),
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
        title: "Semantic Equation Diff Studio",
        scriptName: "semantic-diff-webview.js",
      }),
      title: "Semantic Equation Diff Studio",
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

  private async tryReadGitHeadBaseline(doc: vscode.TextDocument | undefined): Promise<string | undefined> {
    if (!doc) return undefined;
    try {
      const vscodeAny = vscode as unknown as {
        extensions?: { getExtension?: (id: string) => { exports?: GitExtensionExports } | undefined };
      };
      const gitExports = vscodeAny.extensions?.getExtension?.("vscode.git")?.exports;
      if (!gitExports) return undefined;
      const git = gitExports.getAPI(1);
      const repo = git?.repositories?.[0];
      if (!repo) return undefined;
      const headText = await repo.show("HEAD", doc.uri.fsPath || doc.uri.path);
      return typeof headText === "string" && headText.length > 0 ? headText : undefined;
    } catch {
      return undefined;
    }
  }

  private async syncDocument(): Promise<void> {
    const baselineCode = await this.tryReadGitHeadBaseline(this.document);
    void this._panel.webview.postMessage(
      buildParitySyncMessage(
        this.document,
        this.fallbackUri,
        undefined,
        baselineCode !== undefined ? { baselineCode } : undefined,
      ),
    );
  }

  public override dispose(): void {
    SemanticDiffPanel.currentPanel = undefined;
    super.dispose();
  }
}
