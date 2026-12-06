// SPDX-License-Identifier: AGPL-3.0-or-later

import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/browser.js";
import {
  buildHumanitiesPreviewHtml,
  parseHumanitiesDocumentToPreview,
  type HumanitiesPreviewInput,
  type HumanitiesPreviewMode,
  type SparqlCidocEntity,
  type SparqlCidocPreviewData,
  type SparqlCidocTriple,
  type TeiIiifApparatusEntry,
  type TeiIiifPreviewData,
  type TeiIiifTranscriptionSpan,
  type TeiIiifZoneBox,
} from "./humanities-preview-html.js";
import { BaseWebviewPanel } from "./webview/base-panel.js";

export {
  buildHumanitiesPreviewHtml,
  parseHumanitiesDocumentToPreview,
  type HumanitiesPreviewInput,
  type HumanitiesPreviewMode,
  type SparqlCidocEntity,
  type SparqlCidocPreviewData,
  type SparqlCidocTriple,
  type TeiIiifApparatusEntry,
  type TeiIiifPreviewData,
  type TeiIiifTranscriptionSpan,
  type TeiIiifZoneBox,
};

function resolveColorTheme(): "light" | "dark" {
  const kind = vscode.window.activeColorTheme?.kind;
  return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight ? "light" : "dark";
}

function resolveDocumentHint(doc: vscode.TextDocument): string {
  const filePath = doc.fileName || doc.uri.path || "";
  if (/\.(?:tei|epidoc\.xml|hm|harris|conllu|edtf|mei|krn|crm|cidoc|rq|sparql|iiif\.json)$/i.test(filePath)) {
    return filePath;
  }
  return doc.languageId || filePath || "Untitled";
}

/**
 * Humanities IDE Viewer Panel rendering *stemma codicum*, Harris Matrix,
 * CoNLL-U dependency trees, EDTF chronology timelines, TEI/IIIF split-pane previews,
 * engraved music scores (MEI/Humdrum), and SPARQL/CIDOC-CRM knowledge graphs.
 */
export class HumanitiesViewerPanel extends BaseWebviewPanel {
  public static currentPanel: HumanitiesViewerPanel | undefined;
  public static readonly viewType = "modelscript.humanitiesViewer";

  private document: vscode.TextDocument | undefined;
  private readonly client?: LanguageClient | undefined;
  private _lastPreview: HumanitiesPreviewInput | undefined;

  public static createOrShow(
    extensionUri: vscode.Uri,
    client?: LanguageClient,
    document?: vscode.TextDocument,
    initialPreview?: HumanitiesPreviewInput,
  ): void {
    const activeDoc = document ?? vscode.window.activeTextEditor?.document;
    const column = vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;

    if (HumanitiesViewerPanel.currentPanel) {
      HumanitiesViewerPanel.currentPanel.document = activeDoc;
      HumanitiesViewerPanel.currentPanel._panel.reveal(column);
      if (initialPreview) {
        HumanitiesViewerPanel.currentPanel.updatePreview(initialPreview);
      } else {
        void HumanitiesViewerPanel.currentPanel.syncDocument();
      }
      return;
    }

    const panel = vscode.window.createWebviewPanel(HumanitiesViewerPanel.viewType, "Humanities Viewer", column, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
    });

    HumanitiesViewerPanel.currentPanel = new HumanitiesViewerPanel(
      panel,
      extensionUri,
      client,
      activeDoc,
      initialPreview,
    );
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    client?: LanguageClient,
    document?: vscode.TextDocument,
    initialPreview?: HumanitiesPreviewInput,
  ) {
    super(panel, extensionUri);
    this.client = client;
    this.document = document;

    if (initialPreview) {
      this.updatePreview(initialPreview);
    } else if (document) {
      void this.syncDocument();
    } else {
      this.updatePreview({
        mode: "stemma",
        title: "Humanities Viewer",
        theme: resolveColorTheme(),
        data: {
          title: "Humanities Viewer",
          nodes: [],
          edges: [],
        },
      });
    }

    this._disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor?.document) {
          this.document = editor.document;
          void this.syncDocument();
        }
      }),
    );

    this._disposables.push(
      vscode.workspace.onDidChangeTextDocument((ev) => {
        const trackedUri = this.document?.uri.toString() ?? vscode.window.activeTextEditor?.document.uri.toString();
        if (trackedUri && ev.document.uri.toString() === trackedUri) {
          this.document = ev.document;
          void this.syncDocument();
        }
      }),
    );

    this._disposables.push(
      vscode.window.onDidChangeActiveColorTheme(() => {
        if (this._lastPreview) {
          this.updatePreview({
            ...this._lastPreview,
            theme: resolveColorTheme(),
          });
        }
      }),
    );
  }

  /**
   * Updates the webview HTML using the pure headless Humanities preview builder.
   */
  public updatePreview(input: HumanitiesPreviewInput): void {
    this._lastPreview = input;
    const label = input.title ?? input.data.title ?? "Humanities Viewer";
    this._panel.title = `Humanities: ${label}`;
    this._panel.webview.html = buildHumanitiesPreviewHtml(input);
  }

  /**
   * Synchronizes the panel preview from the active or associated text document
   * (consulting the LSP server if available, then falling back to local parsing).
   */
  public async syncDocument(): Promise<void> {
    const doc = this.document ?? vscode.window.activeTextEditor?.document;
    if (!doc) return;
    this.document = doc;

    if (this.client) {
      try {
        const remote = await this.client.sendRequest<HumanitiesPreviewInput | null>("modelscript/humanitiesPreview", {
          textDocument: { uri: doc.uri.toString() },
          languageId: doc.languageId,
        });
        if (remote && typeof remote === "object" && "mode" in remote && "data" in remote) {
          this.updatePreview(remote);
          return;
        }
      } catch {
        // LSP custom humanities preview endpoint is optional; fall back to local inference
      }
    }

    const theme = resolveColorTheme();
    const preview = parseHumanitiesDocumentToPreview(resolveDocumentHint(doc), doc.getText());
    this.updatePreview({
      ...preview,
      theme: preview.theme ?? theme,
    });
  }

  public override dispose(): void {
    HumanitiesViewerPanel.currentPanel = undefined;
    super.dispose();
  }
}
