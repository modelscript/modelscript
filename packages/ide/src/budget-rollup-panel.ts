// SPDX-License-Identifier: AGPL-3.0-or-later

import * as vscode from "vscode";
import type { IdeClaimRecord } from "./claim-overlay-panel.js";
import { getNonce } from "./utils/nonce.js";

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Non-coder Systems & Budget Rollup Panel (Mass, Power, Cost, Electrical & Thermal Margins)
 * live-computed from `.modelscript/claims.jsonld` and sharded `.modelscript/claims/*.jsonld`.
 */
export class BudgetRollupPanel {
  public static currentPanel: BudgetRollupPanel | undefined;
  public static readonly viewType = "modelscript.budgetRollup";

  private readonly _panel: vscode.WebviewPanel;
  private readonly _disposables: vscode.Disposable[] = [];

  public static createOrShow(extensionUri: vscode.Uri): void {
    const column = vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;
    if (BudgetRollupPanel.currentPanel) {
      BudgetRollupPanel.currentPanel._panel.reveal(column);
      void BudgetRollupPanel.currentPanel.refresh();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      BudgetRollupPanel.viewType,
      "Systems Budget & Margin Rollup",
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
      },
    );
    BudgetRollupPanel.currentPanel = new BudgetRollupPanel(panel);
  }

  private constructor(panel: vscode.WebviewPanel) {
    this._panel = panel;
    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
    this._panel.webview.onDidReceiveMessage(
      async (msg: { type: string; symbolUri?: string; symbolName?: string }) => {
        if (msg.type === "refresh") {
          await this.refresh();
        } else if (msg.type === "openTarget" && msg.symbolUri) {
          await this.openTarget(msg.symbolUri, msg.symbolName);
        }
      },
      null,
      this._disposables,
    );
    void this.refresh();
  }

  public dispose(): void {
    BudgetRollupPanel.currentPanel = undefined;
    this._panel.dispose();
    while (this._disposables.length) {
      this._disposables.pop()?.dispose();
    }
  }

  private async loadAllClaims(): Promise<IdeClaimRecord[]> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return [];
    const results: IdeClaimRecord[] = [];
    const files: vscode.Uri[] = [vscode.Uri.joinPath(folder.uri, ".modelscript", "claims.jsonld")];
    try {
      const shardsDir = vscode.Uri.joinPath(folder.uri, ".modelscript", "claims");
      const entries = await vscode.workspace.fs.readDirectory(shardsDir);
      for (const [name] of entries) {
        if (name.endsWith(".jsonld")) files.push(vscode.Uri.joinPath(shardsDir, name));
      }
    } catch {
      // No shards directory
    }
    const byId = new Map<string, IdeClaimRecord>();
    for (const uri of files) {
      try {
        const bytes = await vscode.workspace.fs.readFile(uri);
        const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { claims?: IdeClaimRecord[] };
        if (Array.isArray(parsed.claims)) {
          for (const c of parsed.claims) byId.set(c.id, c);
        }
      } catch {
        // Ignore missing/invalid files
      }
    }
    results.push(...byId.values());
    return results;
  }

  private async openTarget(symbolUri: string, symbolName?: string): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return;
    const relPath = (symbolUri.split("#")[0] ?? "").replace(/^[a-z0-9_-]+:\/\//i, "");
    if (!relPath) return;
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, relPath));
      const ed = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
      if (symbolName) {
        const idx = doc.getText().indexOf(symbolName);
        if (idx >= 0) {
          const pos = doc.positionAt(idx);
          ed.selection = new vscode.Selection(pos, pos);
          ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
        }
      }
    } catch {
      // Non-fatal
    }
  }

  public async refresh(): Promise<void> {
    const claims = await this.loadAllClaims();
    const numeric = claims.filter((c) => typeof c.claim.value === "number");
    const nonce = getNonce();

    const rowsHtml = numeric
      .map((c) => {
        const limit = c.claim.value as number;
        const status = c.verification.status;
        const targetBtn = c.target
          ? `<button class="link-btn" data-uri="${escapeHtml(c.target.symbolUri)}" data-name="${escapeHtml(c.target.symbolName)}">${escapeHtml(c.target.symbolName)}</button>`
          : escapeHtml(c.claim.subjectHint);
        return `<tr>
          <td>${targetBtn}</td>
          <td>${escapeHtml(`${c.claim.operator ?? ""} ${limit}${c.claim.unit ? ` ${c.claim.unit}` : ""}`.trim())}</td>
          <td><span class="badge badge--${status}">${escapeHtml(status.toUpperCase())}</span></td>
          <td>${escapeHtml(c.source.uri)}</td>
        </tr>`;
      })
      .join("");

    const passCount = numeric.filter((c) => c.verification.status === "pass").length;
    const conflictCount = numeric.filter((c) => c.verification.status === "conflict").length;

    this._panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <style>
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); margin: 0; padding: 16px; }
    .header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; }
    .kpis { display: flex; gap: 12px; margin-bottom: 14px; font-size: 12px; }
    .kpi { padding: 6px 10px; border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--vscode-panel-border); }
    th { opacity: 0.75; font-weight: 600; }
    .badge { font-size: 10px; font-weight: 700; padding: 2px 6px; border-radius: 999px; }
    .badge--pass { background: #10b98133; color: #34d399; }
    .badge--conflict { background: #ef444433; color: #f87171; }
    .badge--stale, .badge--ungrounded, .badge--waived { background: #f59e0b33; color: #fbbf24; }
    .link-btn { background: none; border: none; color: var(--vscode-textLink-foreground); cursor: pointer; padding: 0; font: inherit; text-decoration: underline; }
    .btn { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 5px 10px; border-radius: 4px; cursor: pointer; font-size: 12px; }
  </style>
</head>
<body>
  <div class="header">
    <strong>Systems Budget &amp; Margin Rollup</strong>
    <button id="refreshBtn" class="btn">Refresh</button>
  </div>
  <div class="kpis">
    <div class="kpi">Tracked Budgets: <strong>${numeric.length}</strong></div>
    <div class="kpi">Passing: <strong>${passCount}</strong></div>
    <div class="kpi">Conflicts: <strong>${conflictCount}</strong></div>
  </div>
  <table>
    <thead><tr><th>Parameter</th><th>Allocated Limit</th><th>Status</th><th>Source Spec</th></tr></thead>
    <tbody>${rowsHtml || '<tr><td colspan="4">No numeric budget claims found. Run <code>msx ingest</code> or <code>modelscript.ingestDocument</code>.</td></tr>'}</tbody>
  </table>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.getElementById("refreshBtn")?.addEventListener("click", () => vscode.postMessage({ type: "refresh" }));
    for (const btn of document.querySelectorAll(".link-btn[data-uri]")) {
      btn.addEventListener("click", () => vscode.postMessage({ type: "openTarget", symbolUri: btn.getAttribute("data-uri"), symbolName: btn.getAttribute("data-name") }));
    }
  </script>
</body>
</html>`;
  }
}
