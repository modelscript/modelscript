// SPDX-License-Identifier: AGPL-3.0-or-later

import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/browser.js";
import { CaeCloudClient, type ComputeProfileInfo } from "./cae-cloud-client.js";
import { SimulationPanel } from "./simulation-panel.js";
import { getNonce } from "./utils/nonce.js";

export type ComputeProfileViewModel = ComputeProfileInfo;

export class CloudJobPanel {
  public static currentPanel: CloudJobPanel | undefined;
  public static readonly viewType = "modelscript.cloudJob";
  private static _secretStorage: vscode.SecretStorage | undefined;

  private readonly _panel: vscode.WebviewPanel;
  private readonly _extensionUri: vscode.Uri;
  private readonly _client?: LanguageClient | undefined;
  private _disposables: vscode.Disposable[] = [];
  private _apiBaseUrl: string;
  private _targetUri?: string | undefined;
  private _activeJobId?: string | undefined;

  public static setSecretStorage(secrets: vscode.SecretStorage) {
    CloudJobPanel._secretStorage = secrets;
  }

  public static createOrShow(extensionUri: vscode.Uri, client?: LanguageClient, targetUri?: string) {
    const column = vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;

    if (CloudJobPanel.currentPanel) {
      if (targetUri) {
        CloudJobPanel.currentPanel._targetUri = targetUri;
      }
      CloudJobPanel.currentPanel._panel.reveal(column);
      CloudJobPanel.currentPanel.refresh();
      return;
    }

    const panel = vscode.window.createWebviewPanel(CloudJobPanel.viewType, "ModelScript Cloud HPC Dispatch", column, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
    });

    CloudJobPanel.currentPanel = new CloudJobPanel(panel, extensionUri, client, targetUri);
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    client?: LanguageClient,
    targetUri?: string,
  ) {
    this._panel = panel;
    this._extensionUri = extensionUri;
    this._client = client;
    this._targetUri = targetUri ?? vscode.window.activeTextEditor?.document.uri.toString();
    this._apiBaseUrl = "https://modelscript.net/api/v1";

    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
    this._panel.webview.onDidReceiveMessage(
      async (message) => {
        switch (message.type) {
          case "refresh":
            await this.refresh();
            break;
          case "dispatch":
            await this.dispatchJob(message.profileId, message.options);
            break;
          case "cancel":
            await this.cancelJob(message.jobId);
            break;
          case "openResult":
            if (message.jobId) {
              await this.openSimulationResult(message.jobId);
            }
            break;
        }
      },
      null,
      this._disposables,
    );

    this._panel.webview.html = this._getHtmlForWebview();
    this.refresh();
  }

  private async _resolveCloudToken(): Promise<string | undefined> {
    const cfg = vscode.workspace.getConfiguration("modelscript.cloud");
    const settingsToken = cfg.get<string>("authToken") || cfg.get<string>("apiKey");
    if (CloudJobPanel._secretStorage) {
      try {
        let secret = await CloudJobPanel._secretStorage.get("modelscript.cloud.apiKey");
        if (!secret && settingsToken) {
          await CloudJobPanel._secretStorage.store("modelscript.cloud.apiKey", settingsToken);
          secret = settingsToken;
        }
        if (secret) return secret;
      } catch {
        // Fallback to settings token if SecretStorage fails
      }
    }
    return settingsToken;
  }

  private async _getApiConfig(
    extraHeaders?: Record<string, string>,
  ): Promise<{ baseUrl: string; headers: Record<string, string>; token?: string | undefined }> {
    const cfg = vscode.workspace.getConfiguration("modelscript.cloud");
    const baseUrl = (cfg.get<string>("apiBaseUrl") || this._apiBaseUrl).replace(/\/+$/, "");
    const token = await this._resolveCloudToken();
    const headers: Record<string, string> = { ...extraHeaders };
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    return { baseUrl, headers, token };
  }

  public async refresh(): Promise<void> {
    try {
      const activeDoc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === this._targetUri);
      const fileName = activeDoc ? activeDoc.uri.path.split("/").pop() : "active_model.mo";
      const ext = fileName ? fileName.slice(fileName.lastIndexOf(".")).toLowerCase() : ".mo";

      let domain = "modelica";
      if (ext === ".cfg") domain = "cfd";
      else if (ext === ".inp") domain = "fea";

      const { baseUrl, token } = await this._getApiConfig();
      const cloudClient = new CaeCloudClient(baseUrl, token);

      // Fetch profiles & balance
      const [profiles, balanceData] = await Promise.all([
        cloudClient.getComputeProfiles().catch(() => []),
        cloudClient.getBalance().catch(() => ({ creditBalance: 0 })),
      ]);

      const creditBalance =
        (balanceData as { creditBalance?: number | undefined; balance?: number | undefined }).creditBalance ??
        (balanceData as { balance?: number | undefined }).balance ??
        0;

      this._panel.webview.postMessage({
        type: "initData",
        data: {
          fileName,
          domain,
          targetUri: this._targetUri,
          profiles,
          creditBalance,
          activeJobId: this._activeJobId,
        },
      });
    } catch (err: unknown) {
      console.error("[CloudJobPanel] Refresh failed:", err);
    }
  }

  private async dispatchJob(
    profileId: string,
    options: { startTime?: number | undefined; stopTime?: number | undefined; numberOfIntervals?: number | undefined },
  ): Promise<void> {
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === this._targetUri);
    if (!doc) {
      vscode.window.showErrorMessage("No active model file selected to dispatch.");
      return;
    }

    const content = doc.getText();
    const fileName = doc.uri.path.split("/").pop() || "model.mo";
    const ext = fileName.slice(fileName.lastIndexOf(".")).toLowerCase();
    const modelName = fileName.replace(/\.[^.]+$/, "");

    let domain: "modelica" | "cfd" | "fea" = "modelica";
    if (ext === ".cfg") domain = "cfd";
    else if (ext === ".inp") domain = "fea";

    const payload: {
      domain: "modelica" | "cfd" | "fea";
      name: string;
      profile: string;
      deck?: { content: string; format: string } | undefined;
      sourceContent?: string | undefined;
      experiment?: { startTime: number; stopTime: number; numberOfIntervals: number } | undefined;
    } = {
      domain,
      name: modelName,
      profile: profileId,
    };

    if (domain === "cfd" || domain === "fea") {
      payload.deck = { content, format: ext.replace(".", "") };
    } else {
      payload.sourceContent = content;
      payload.experiment = {
        startTime: options.startTime ?? 0,
        stopTime: options.stopTime ?? 10,
        numberOfIntervals: options.numberOfIntervals ?? 500,
      };
    }

    this._panel.webview.postMessage({ type: "dispatchStarted" });

    try {
      const { baseUrl, headers } = await this._getApiConfig({ "Content-Type": "application/json" });
      const res = await fetch(`${baseUrl}/cloud/dispatch`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });

      if (res.status === 402) {
        const errData = (await res.json().catch(() => ({}))) as {
          required?: number | string | undefined;
          creditBalance?: number | string | undefined;
        };
        vscode.window.showErrorMessage(
          `Payment Required: Insufficient Compute Credits. Required: ${errData.required ?? "?"} cr, Balance: ${errData.creditBalance ?? "?"} cr`,
        );
        this._panel.webview.postMessage({ type: "dispatchFailed", error: "Insufficient credits" });
        return;
      }

      if (!res.ok) {
        const errText = await res.text();
        vscode.window.showErrorMessage(`Cloud dispatch failed: ${errText}`);
        this._panel.webview.postMessage({ type: "dispatchFailed", error: errText });
        return;
      }

      const data = (await res.json()) as { jobId: string; streamUrl: string };
      this._activeJobId = data.jobId;
      vscode.window.showInformationMessage(`Dispatched Cloud Job #${data.jobId}`);

      this._panel.webview.postMessage({
        type: "jobDispatched",
        data: {
          jobId: data.jobId,
          streamUrl: `${baseUrl}/cloud/jobs/${data.jobId}/events`,
        },
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`Dispatch failed: ${msg}`);
      this._panel.webview.postMessage({ type: "dispatchFailed", error: msg });
    }
  }

  private async cancelJob(jobId: string): Promise<void> {
    try {
      const { baseUrl, headers } = await this._getApiConfig();
      const res = await fetch(`${baseUrl}/cloud/jobs/${jobId}/cancel`, {
        method: "POST",
        headers,
      });
      if (res.ok) {
        vscode.window.showInformationMessage(`Job #${jobId} cancelled.`);
        this._panel.webview.postMessage({ type: "jobCancelled", jobId });
      }
    } catch (err: unknown) {
      vscode.window.showErrorMessage(`Failed to cancel job: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async openSimulationResult(jobId: string): Promise<void> {
    try {
      const { baseUrl, headers } = await this._getApiConfig();
      const res = await fetch(`${baseUrl}/cloud/jobs/${jobId}/result`, { headers });
      if (!res.ok) {
        vscode.window.showErrorMessage("Could not load simulation results.");
        return;
      }
      const contentType = res.headers.get("content-type") || "";
      const rawText = await res.text();
      const trimmed = rawText.trim();

      if (contentType.includes("application/json") || trimmed.startsWith("{")) {
        const parsed = JSON.parse(trimmed);
        const doc = await vscode.workspace.openTextDocument({
          content: JSON.stringify(parsed, null, 2),
          language: "json",
        });
        await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
        return;
      }

      const lines = trimmed.split("\n");
      if (lines.length < 2) return;

      const header = lines[0]?.split(",") || [];
      const timeIdx = header.findIndex((h) => h.toLowerCase() === "time");
      const validTimeIdx = timeIdx >= 0 ? timeIdx : 0;

      const t: number[] = [];
      const y: number[][] = [];
      const states = header.filter((_, idx) => idx !== validTimeIdx);

      for (let i = 1; i < lines.length; i++) {
        const parts = lines[i]?.split(",").map(Number) || [];
        if (parts.length === header.length) {
          t.push(parts[validTimeIdx] ?? 0);
          const row: number[] = [];
          for (let j = 0; j < parts.length; j++) {
            if (j !== validTimeIdx) {
              row.push(parts[j] ?? 0);
            }
          }
          y.push(row);
        }
      }

      SimulationPanel.createOrShowWithData(this._extensionUri, { t, y, states }, this._targetUri ?? "", this._client);
    } catch (err: unknown) {
      vscode.window.showErrorMessage(`Failed to display result: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  public dispose() {
    CloudJobPanel.currentPanel = undefined;
    this._panel.dispose();
    while (this._disposables.length) {
      const x = this._disposables.pop();
      if (x) x.dispose();
    }
  }

  private _getHtmlForWebview(): string {
    const nonce = getNonce();
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; script-src 'nonce-${nonce}'; font-src 'self' data:; connect-src https: http://localhost:* http://127.0.0.1:*;">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>ModelScript Cloud HPC Dispatch</title>
  <style>
    :root {
      --bg: var(--vscode-editor-background);
      --fg: var(--vscode-editor-foreground);
      --border: var(--vscode-panel-border, #333);
      --btn-bg: var(--vscode-button-background, #0e639c);
      --btn-fg: var(--vscode-button-foreground, #fff);
      --btn-hover: var(--vscode-button-hoverBackground, #1177bb);
      --card-bg: var(--vscode-sideBar-background, #252526);
      --card-hover: var(--vscode-list-hoverBackground, #2a2d2e);
      --accent: var(--vscode-textLink-foreground, #22d3ee);
      --success: #3fb950;
      --warn: #d29922;
      --danger: #f85149;
    }
    body {
      background: var(--bg);
      color: var(--fg);
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
      margin: 0;
      padding: 20px;
      box-sizing: border-box;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 1px solid var(--border);
      padding-bottom: 12px;
      margin-bottom: 20px;
    }
    .title {
      font-size: 1.25rem;
      font-weight: 600;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .wallet-badge {
      background: rgba(63, 185, 80, 0.15);
      color: var(--success);
      border: 1px solid rgba(63, 185, 80, 0.4);
      padding: 4px 10px;
      border-radius: 12px;
      font-size: 0.85rem;
      font-weight: 600;
    }
    .section-title {
      font-size: 0.95rem;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      color: var(--vscode-descriptionForeground);
      margin: 16px 0 8px 0;
    }
    .profile-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .profile-card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 12px;
      cursor: pointer;
      transition: all 0.15s ease;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }
    .profile-card:hover {
      background: var(--card-hover);
      border-color: var(--accent);
    }
    .profile-card.selected {
      border-color: var(--accent);
      box-shadow: 0 0 0 1px var(--accent);
      background: rgba(34, 211, 238, 0.08);
    }
    .profile-name {
      font-weight: 600;
      font-size: 0.95rem;
      margin-bottom: 4px;
    }
    .profile-desc {
      font-size: 0.75rem;
      color: var(--vscode-descriptionForeground);
      margin-bottom: 8px;
      line-height: 1.3;
    }
    .profile-specs {
      font-size: 0.75rem;
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 8px;
    }
    .tag {
      background: rgba(255, 255, 255, 0.08);
      padding: 2px 6px;
      border-radius: 4px;
    }
    .profile-cost {
      font-size: 0.85rem;
      font-weight: 600;
      color: var(--accent);
      align-self: flex-end;
    }
    .controls {
      display: flex;
      gap: 12px;
      align-items: center;
      margin-bottom: 20px;
    }
    button.primary {
      background: var(--btn-bg);
      color: var(--btn-fg);
      border: none;
      padding: 8px 16px;
      border-radius: 4px;
      font-weight: 600;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    button.primary:hover {
      background: var(--btn-hover);
    }
    button.primary:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    button.secondary {
      background: transparent;
      color: var(--fg);
      border: 1px solid var(--border);
      padding: 8px 14px;
      border-radius: 4px;
      cursor: pointer;
    }
    button.secondary:hover {
      background: var(--card-hover);
    }
    .job-status-container {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 16px;
      margin-top: 16px;
      display: none;
    }
    .job-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 12px;
    }
    .status-badge {
      padding: 3px 8px;
      border-radius: 10px;
      font-size: 0.75rem;
      font-weight: 600;
      text-transform: uppercase;
    }
    .status-queued { background: rgba(210, 153, 34, 0.2); color: var(--warn); }
    .status-running { background: rgba(34, 211, 238, 0.16); color: var(--accent); }
    .status-completed { background: rgba(63, 185, 80, 0.2); color: var(--success); }
    .status-failed { background: rgba(248, 81, 73, 0.2); color: var(--danger); }
    .log-box {
      background: #111;
      color: #ccc;
      font-family: monospace;
      font-size: 0.8rem;
      padding: 10px;
      border-radius: 4px;
      height: 180px;
      overflow-y: auto;
      white-space: pre-wrap;
      line-height: 1.4;
    }
  </style>
</head>
<body>
  <div class="header">
    <div class="title">
      <span>☁️</span>
      <span id="modelTitle">ModelScript Cloud HPC</span>
    </div>
    <div class="wallet-badge" id="walletBadge">Loading balance…</div>
  </div>

  <div class="section-title">Select Cloud Compute Profile</div>
  <div class="profile-grid" id="profileGrid">
    <!-- Populated by JS -->
  </div>

  <div class="controls">
    <button class="primary" id="btnDispatch">
      <span>🚀 Dispatch to Cloud</span>
    </button>
    <button class="secondary" id="btnRefresh">Refresh Profiles</button>
  </div>

  <div class="job-status-container" id="jobContainer">
    <div class="job-header">
      <div>
        <strong id="activeJobTitle">Job #</strong>
        <span class="status-badge" id="jobStatusBadge">Queued</span>
      </div>
      <div>
        <button class="secondary" id="btnCancel" style="padding: 4px 8px; font-size: 0.75rem;">Cancel Job</button>
        <button class="primary" id="btnOpenResult" style="padding: 4px 10px; font-size: 0.75rem; display: none;">Open Results</button>
      </div>
    </div>
    <div class="log-box" id="logBox">Connecting to telemetry stream…</div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let selectedProfileId = "standard";
    let profilesList = [];
    let currentJobId = null;
    let eventSource = null;

    document.getElementById("btnRefresh").addEventListener("click", () => {
      vscode.postMessage({ type: "refresh" });
    });

    document.getElementById("btnDispatch").addEventListener("click", () => {
      vscode.postMessage({
        type: "dispatch",
        profileId: selectedProfileId,
        options: { startTime: 0, stopTime: 10, numberOfIntervals: 500 }
      });
    });

    document.getElementById("btnCancel").addEventListener("click", () => {
      if (currentJobId) {
        vscode.postMessage({ type: "cancel", jobId: currentJobId });
      }
    });

    document.getElementById("btnOpenResult").addEventListener("click", () => {
      if (currentJobId) {
        vscode.postMessage({ type: "openResult", jobId: currentJobId });
      }
    });

    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (msg.type === "initData") {
        const { fileName, creditBalance, profiles } = msg.data;
        document.getElementById("modelTitle").textContent = "Cloud HPC: " + (fileName || "Model");
        document.getElementById("walletBadge").textContent = (creditBalance || 0).toFixed(0) + " Credits";
        profilesList = profiles || [];
        renderProfiles();
      } else if (msg.type === "dispatchStarted") {
        document.getElementById("btnDispatch").disabled = true;
        document.getElementById("jobContainer").style.display = "block";
        document.getElementById("jobStatusBadge").className = "status-badge status-queued";
        document.getElementById("jobStatusBadge").textContent = "Dispatching…";
        document.getElementById("logBox").textContent = "Submitting job manifest to cloud gateway...";
      } else if (msg.type === "jobDispatched") {
        currentJobId = msg.data.jobId;
        document.getElementById("activeJobTitle").textContent = "Job #" + currentJobId;
        document.getElementById("jobStatusBadge").className = "status-badge status-running";
        document.getElementById("jobStatusBadge").textContent = "Running";
        connectTelemetryStream(msg.data.streamUrl);
      } else if (msg.type === "dispatchFailed") {
        document.getElementById("btnDispatch").disabled = false;
        document.getElementById("jobStatusBadge").className = "status-badge status-failed";
        document.getElementById("jobStatusBadge").textContent = "Failed";
        document.getElementById("logBox").textContent += "\\nDispatch Error: " + msg.error;
      } else if (msg.type === "jobCancelled") {
        document.getElementById("btnDispatch").disabled = false;
        document.getElementById("jobStatusBadge").className = "status-badge status-failed";
        document.getElementById("jobStatusBadge").textContent = "Cancelled";
        if (eventSource) eventSource.close();
      }
    });

    function escapeHtml(value) {
      return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    function renderProfiles() {
      const grid = document.getElementById("profileGrid");
      grid.innerHTML = "";
      if (!profilesList.length) {
        grid.innerHTML = "<p>No compute profiles available.</p>";
        return;
      }
      profilesList.forEach((p) => {
        const card = document.createElement("div");
        card.className = "profile-card" + (p.id === selectedProfileId ? " selected" : "");
        card.onclick = () => {
          selectedProfileId = p.id;
          renderProfiles();
        };

        const gpus = p.gpus ? '<span class="tag">' + Number(p.gpus) + 'x GPU</span>' : '';
        const ram = '<span class="tag">' + (Number(p.memoryMb) / 1024).toFixed(0) + ' GB RAM</span>';
        const cpus = '<span class="tag">' + Number(p.cpus) + ' vCPUs</span>';

        card.innerHTML = \`
          <div>
            <div class="profile-name">\${escapeHtml(p.name)}</div>
            <div class="profile-desc">\${escapeHtml(p.description)}</div>
            <div class="profile-specs">\${cpus}\${ram}\${gpus}</div>
          </div>
          <div class="profile-cost">\${Number(p.costCreditsPerHour).toFixed(1)} cr/hr</div>
        \`;
        grid.appendChild(card);
      });
    }

    function applyJobStatus(st) {
      if (!st) return;
      document.getElementById("jobStatusBadge").textContent = st;
      if (st === "completed") {
        document.getElementById("jobStatusBadge").className = "status-badge status-completed";
        document.getElementById("btnDispatch").disabled = false;
        document.getElementById("btnOpenResult").style.display = "inline-block";
        if (eventSource) eventSource.close();
      } else if (st === "failed" || st === "cancelled") {
        document.getElementById("jobStatusBadge").className = "status-badge status-failed";
        document.getElementById("btnDispatch").disabled = false;
        if (eventSource) eventSource.close();
      }
    }

    function connectTelemetryStream(streamUrl) {
      if (eventSource) eventSource.close();
      const logBox = document.getElementById("logBox");
      logBox.textContent = "";

      eventSource = new EventSource(streamUrl);
      eventSource.onmessage = (e) => {
        try {
          const payload = JSON.parse(e.data);
          if (payload.type === "log") {
            logBox.textContent += payload.data + "\\n";
            logBox.scrollTop = logBox.scrollHeight;
          } else if (payload.type === "init") {
            if (payload.logs) {
              logBox.textContent = payload.logs.join("\\n") + "\\n";
            }
            if (payload.status) {
              applyJobStatus(payload.status);
            }
          } else if (payload.type === "status") {
            applyJobStatus(payload.data.status);
          }
        } catch (err) {
          logBox.textContent += e.data + "\\n";
        }
      };
      eventSource.onerror = () => {
        // SSE may complete
      };
    }
  </script>
</body>
</html>`;
  }
}
