// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  applyIfcPlacementTransform,
  compileIfcDocument,
  detectIfcClashes,
  extractIfcSummary,
  indexIfcDocument,
  lintIfcContent,
  sliceAllDocumentFloorplans,
  updateIfcPropertyValue,
  type IfcClashReportItem,
  type IfcDiagnostic,
  type IfcFloorplanSlice,
  type IfcSerializedMesh,
  type IfcSpatialNode,
  type IfcSummary,
} from "@modelscript/ifc";
import * as vscode from "vscode";
import { attachVrHandoffListener } from "./vr-handoff.js";
import { BaseCustomEditorProvider } from "./webview/base-custom-editor-provider.js";

/**
 * Serializable JSON payload streamed to the IFC Custom Editor webview.
 */
export interface IfcEditorPayload {
  summary: IfcSummary;
  spatialTree: IfcSpatialNode[];
  meshes: IfcSerializedMesh[];
  floorplans: IfcFloorplanSlice[];
  clashes: IfcClashReportItem[];
  diagnostics: IfcDiagnostic[];
}

export interface IfcApplyTransformMessage {
  type?: "applyTransform";
  command?: "applyTransform";
  entityId: number;
  deltaTranslation: [number, number, number];
  rotationZRad?: number;
}

export interface IfcUpdatePropertyMessage {
  type?: "updateProperty";
  command?: "updateProperty";
  elementId: number;
  psetName: string;
  propName: string;
  newValue: string | number | boolean;
  valueType?: string;
}

export type IfcEditorWritebackMessage = IfcApplyTransformMessage | IfcUpdatePropertyMessage;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function parseDeltaTranslation(value: unknown): [number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const [x, y, z] = value;
  if (
    typeof x !== "number" ||
    !Number.isFinite(x) ||
    typeof y !== "number" ||
    !Number.isFinite(y) ||
    typeof z !== "number" ||
    !Number.isFinite(z)
  ) {
    return null;
  }
  return [x, y, z];
}

function parsePropertyValue(value: unknown): string | number | boolean | null {
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

function computeEndPosition(text: string): vscode.Position {
  const lines = text.split("\n");
  const lastLineIndex = Math.max(0, lines.length - 1);
  const lastLineLength = lines[lastLineIndex]?.length ?? 0;
  return new vscode.Position(lastLineIndex, lastLineLength);
}

/**
 * Computes the complete BIM inspection, 3D geometry, 2D floorplan, clash,
 * and diagnostic payload for an IFC STEP-21 document.
 */
export function buildIfcEditorPayload(documentText: string): IfcEditorPayload {
  const index = indexIfcDocument(documentText);
  const summary = extractIfcSummary(documentText);
  const meshes = compileIfcDocument(index);
  const clashes = detectIfcClashes(meshes);
  const floorplans = sliceAllDocumentFloorplans(index, meshes);
  const diagnostics = lintIfcContent(documentText, index);

  return {
    summary,
    spatialTree: index.spatialTree,
    meshes,
    floorplans,
    clashes,
    diagnostics,
  };
}

/**
 * Applies a lossless SPF writeback (`applyTransform` or `updateProperty`) to `documentText`.
 * Returns the updated SPF text, or `null` if the message is unsupported, invalid, or produces no change.
 */
export function applyIfcEditorWriteback(documentText: string, message: unknown): string | null {
  if (!isRecord(message)) return null;

  const rawType = typeof message["type"] === "string" ? message["type"] : message["command"];
  if (typeof rawType !== "string") return null;

  const params = isRecord(message["payload"])
    ? message["payload"]
    : isRecord(message["data"])
      ? message["data"]
      : message;

  if (rawType === "applyTransform") {
    const entityId = params["entityId"] ?? message["entityId"];
    const deltaTranslation = parseDeltaTranslation(
      params["deltaTranslation"] ?? params["delta"] ?? params["translation"] ?? message["deltaTranslation"],
    );
    const rawRotation = params["rotationZRad"] ?? message["rotationZRad"];
    if (!isPositiveInteger(entityId) || !deltaTranslation) return null;
    if (rawRotation !== undefined && (typeof rawRotation !== "number" || !Number.isFinite(rawRotation))) {
      return null;
    }

    try {
      const result = applyIfcPlacementTransform(documentText, entityId, deltaTranslation, rawRotation);
      return result.text !== documentText ? result.text : null;
    } catch {
      return null;
    }
  }

  if (rawType === "updateProperty") {
    const elementId = params["elementId"] ?? params["entityId"] ?? message["elementId"] ?? message["entityId"];
    const psetName = params["psetName"] ?? message["psetName"];
    const propName = params["propName"] ?? message["propName"];
    const rawNewValue =
      params["newValue"] !== undefined
        ? params["newValue"]
        : params["value"] !== undefined
          ? params["value"]
          : message["newValue"];
    const newValue = parsePropertyValue(rawNewValue);
    const rawValueType = params["valueType"] ?? message["valueType"];

    if (
      !isPositiveInteger(elementId) ||
      typeof psetName !== "string" ||
      psetName.trim().length === 0 ||
      typeof propName !== "string" ||
      propName.trim().length === 0 ||
      newValue === null
    ) {
      return null;
    }
    if (rawValueType !== undefined && typeof rawValueType !== "string") {
      return null;
    }

    try {
      const result = updateIfcPropertyValue(documentText, elementId, psetName, propName, newValue, rawValueType);
      return result.text !== documentText ? result.text : null;
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Custom text editor provider for Industry Foundation Classes (`.ifc` / `.ifcspf`)
 * models, providing BIM summary inspection, spatial hierarchy, Psets/Qtos,
 * 2D floorplan slices, 3D mesh telemetry, clash detection, diagnostics, and
 * lossless SPF writeback.
 */
export class IfcEditorProvider extends BaseCustomEditorProvider {
  static readonly viewType = "modelscript.ifcEditor";

  public async resolveCustomTextEditor(
    document: vscode.TextDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken,
  ): Promise<void> {
    this.configureWebview(webviewPanel);

    let disposed = false;
    let lastRenderedText: string | undefined;
    const docUriKey = document.uri.toString();

    webviewPanel.webview.html = this.getHtmlForWebview();

    const postModelData = (textOverride?: string, force = false): void => {
      if (disposed) return;
      const currentText = textOverride ?? document.getText();
      if (!force && lastRenderedText === currentText) {
        return;
      }
      lastRenderedText = currentText;

      try {
        const payload = buildIfcEditorPayload(currentText);
        if (!disposed) {
          void webviewPanel.webview.postMessage({ type: "ifcModelData", data: payload });
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.warn("[IFC Editor] Failed to build IFC editor payload:", msg);
        if (!disposed) {
          void webviewPanel.webview.postMessage({ type: "ifcEditorError", message: msg });
        }
      }
    };

    const vrSubscription = attachVrHandoffListener(webviewPanel, {
      artifactUri: docUriKey,
      title: document.uri.path.split("/").pop() || "3D BIM / IFC Model",
      kind: "ifc",
      fileContent: () => (typeof document.getText === "function" ? document.getText() : undefined),
      languageId: document.languageId || "ifc",
    });

    const msgSubscription = webviewPanel.webview.onDidReceiveMessage(async (message: unknown) => {
      if (!isRecord(message)) return;
      const msgType = typeof message["type"] === "string" ? message["type"] : message["command"];

      switch (msgType) {
        case "ready":
        case "requestRefresh":
          postModelData(undefined, true);
          break;
        case "applyTransform":
        case "updateProperty": {
          const currentText = document.getText();
          const updatedText = applyIfcEditorWriteback(currentText, message);
          if (updatedText === null) break;

          const startPos =
            typeof document.positionAt === "function" ? document.positionAt(0) : new vscode.Position(0, 0);
          const endPos =
            typeof document.positionAt === "function"
              ? document.positionAt(currentText.length)
              : computeEndPosition(currentText);

          const edit = new vscode.WorkspaceEdit();
          edit.replace(document.uri, new vscode.Range(startPos, endPos), updatedText);
          const applied = await vscode.workspace.applyEdit(edit);
          if (applied && !disposed) {
            postModelData(updatedText, true);
          }
          break;
        }
      }
    });

    const changeSubscription = this.subscribeDocumentChanges(document, () => {
      postModelData(undefined, false);
    });

    webviewPanel.onDidDispose(() => {
      disposed = true;
      vrSubscription.dispose();
      msgSubscription.dispose();
      changeSubscription.dispose();
    });
  }

  private getHtmlForWebview(): string {
    const nonce = this.getNonce();
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>3D BIM / IFC Viewer &amp; Inspector</title>
  <style>
    :root {
      --bg-primary: var(--vscode-editor-background, #18181b);
      --bg-secondary: var(--vscode-sideBar-background, #1e1e22);
      --bg-tertiary: var(--vscode-editorWidget-background, #242429);
      --border: var(--vscode-panel-border, rgba(255, 255, 255, 0.12));
      --text-main: var(--vscode-foreground, #f4f4f5);
      --text-dim: var(--vscode-descriptionForeground, #a1a1aa);
      --accent: var(--vscode-textLink-foreground, #38bdf8);
      --error: var(--vscode-errorForeground, #f87171);
      --warning: var(--vscode-editorWarning-foreground, #fbbf24);
      --success: #4ade80;
      --font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg-primary);
      color: var(--text-main);
      font-family: var(--font-family);
      font-size: 12px;
      line-height: 1.45;
      padding: 16px;
    }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding-bottom: 12px;
      margin-bottom: 16px;
      border-bottom: 1px solid var(--border);
      gap: 12px;
      flex-wrap: wrap;
    }
    h1 { font-size: 15px; font-weight: 600; }
    .meta-badges { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .badge {
      background: var(--bg-tertiary);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 2px 8px;
      font-family: ui-monospace, monospace;
      font-size: 11px;
      color: var(--accent);
    }
    button {
      background: var(--bg-tertiary);
      color: var(--text-main);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 4px 10px;
      cursor: pointer;
      font-size: 11px;
    }
    button:hover { border-color: var(--accent); }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      gap: 12px;
      margin-bottom: 14px;
    }
    .card {
      background: var(--bg-secondary);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 12px;
    }
    .card h2 {
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--text-dim);
      margin-bottom: 8px;
    }
    .stats { display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px; }
    .stat-box { background: var(--bg-tertiary); padding: 6px 8px; border-radius: 4px; }
    .stat-label { font-size: 10px; color: var(--text-dim); }
    .stat-value { font-size: 14px; font-weight: 600; font-family: ui-monospace, monospace; }
    ul { list-style: none; max-height: 220px; overflow-y: auto; }
    li { padding: 4px 0; border-bottom: 1px solid var(--border); font-size: 11px; }
    li:last-child { border-bottom: none; }
    .sev-error { color: var(--error); }
    .sev-warning { color: var(--warning); }
    .sev-info { color: var(--accent); }
    .form-row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px; align-items: center; }
    input {
      background: var(--bg-primary);
      color: var(--text-main);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 3px 6px;
      font-size: 11px;
      width: 90px;
    }
    #floorplan-svg {
      width: 100%;
      height: 220px;
      background: var(--bg-primary);
      border: 1px solid var(--border);
      border-radius: 4px;
    }
    .muted { color: var(--text-dim); font-size: 11px; }
  </style>
</head>
<body class="vscode-dark">
  <header>
    <div>
      <h1>IFC BIM Inspector &amp; 3D/2D Studio</h1>
      <div class="muted" id="ifc-filename">Loading IFC model...</div>
    </div>
    <div class="meta-badges">
      <span class="badge" id="badge-schema">Schema: -</span>
      <span class="badge" id="badge-entities">Entities: 0</span>
      <button id="btn-refresh" type="button">Refresh</button>
    </div>
  </header>

  <div class="grid">
    <section class="card">
      <h2>Model &amp; Geometry Stats</h2>
      <div class="stats" id="geometry-stats"></div>
    </section>
    <section class="card">
      <h2>Storeys &amp; Spatial Hierarchy</h2>
      <ul id="storeys-list"></ul>
    </section>
    <section class="card">
      <h2>Property Sets &amp; Quantities (Psets / Qtos)</h2>
      <ul id="psets-list"></ul>
    </section>
  </div>

  <div class="grid">
    <section class="card">
      <h2>2D Floorplan Slice Preview</h2>
      <svg id="floorplan-svg" viewBox="-1 -1 12 12" preserveAspectRatio="xMidYMid meet"></svg>
    </section>
    <section class="card">
      <h2>3D Clash &amp; Clearance Report</h2>
      <ul id="clashes-list"></ul>
    </section>
    <section class="card">
      <h2>BIM &amp; IDS Diagnostics</h2>
      <ul id="diagnostics-list"></ul>
    </section>
  </div>

  <section class="card">
    <h2>Lossless SPF Writeback</h2>
    <div class="form-row">
      <label class="muted">Property:</label>
      <input id="prop-element-id" type="number" placeholder="Element #" />
      <input id="prop-pset" type="text" placeholder="Pset name" />
      <input id="prop-name" type="text" placeholder="Prop name" />
      <input id="prop-value" type="text" placeholder="New value" />
      <button id="btn-update-prop" type="button">Update Property</button>
    </div>
    <div class="form-row">
      <label class="muted">Placement:</label>
      <input id="xform-entity-id" type="number" placeholder="Entity #" />
      <input id="xform-dx" type="number" step="0.1" value="0" placeholder="dx (m)" />
      <input id="xform-dy" type="number" step="0.1" value="0" placeholder="dy (m)" />
      <input id="xform-dz" type="number" step="0.1" value="0" placeholder="dz (m)" />
      <button id="btn-apply-xform" type="button">Apply Transform</button>
    </div>
  </section>

  <script nonce="${nonce}">
    (function () {
      const vscode = acquireVsCodeApi();

      function clearEl(el) {
        while (el.firstChild) el.removeChild(el.firstChild);
      }

      function addStat(parent, label, value) {
        const box = document.createElement("div");
        box.className = "stat-box";
        const l = document.createElement("div");
        l.className = "stat-label";
        l.textContent = label;
        const v = document.createElement("div");
        v.className = "stat-value";
        v.textContent = String(value);
        box.appendChild(l);
        box.appendChild(v);
        parent.appendChild(box);
      }

      function renderFloorplan(svg, floorplans) {
        clearEl(svg);
        if (!Array.isArray(floorplans) || floorplans.length === 0) return;
        const slice = floorplans[0];
        const segs = Array.isArray(slice.segments) ? slice.segments : [];
        if (segs.length === 0) return;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const s of segs) {
          minX = Math.min(minX, s.x1, s.x2);
          minY = Math.min(minY, s.y1, s.y2);
          maxX = Math.max(maxX, s.x1, s.x2);
          maxY = Math.max(maxY, s.y1, s.y2);
        }
        const pad = 1;
        const w = Math.max(1, maxX - minX + pad * 2);
        const h = Math.max(1, maxY - minY + pad * 2);
        svg.setAttribute("viewBox", (minX - pad) + " " + (minY - pad) + " " + w + " " + h);
        const ns = "http://www.w3.org/2000/svg";
        for (const s of segs) {
          const line = document.createElementNS(ns, "line");
          line.setAttribute("x1", String(s.x1));
          line.setAttribute("y1", String(s.y1));
          line.setAttribute("x2", String(s.x2));
          line.setAttribute("y2", String(s.y2));
          line.setAttribute("stroke", "#38bdf8");
          line.setAttribute("stroke-width", "0.08");
          svg.appendChild(line);
        }
      }

      function renderPayload(data) {
        if (!data || !data.summary) return;
        const s = data.summary;
        document.getElementById("ifc-filename").textContent = s.fileName || "Untitled IFC";
        document.getElementById("badge-schema").textContent = "Schema: " + (s.schema || "Unknown");
        document.getElementById("badge-entities").textContent = "Entities: " + String(s.entityCount || 0);

        const statsEl = document.getElementById("geometry-stats");
        clearEl(statsEl);
        const meshes = Array.isArray(data.meshes) ? data.meshes : [];
        const totalTris = meshes.reduce((acc, m) => acc + Math.floor((m.indices?.length || 0) / 3), 0);
        const floorplans = Array.isArray(data.floorplans) ? data.floorplans : [];
        const totalSegs = floorplans.reduce((acc, f) => acc + (f.segments?.length || 0), 0);
        addStat(statsEl, "Elements", (s.elements || []).length);
        addStat(statsEl, "3D Meshes", meshes.length);
        addStat(statsEl, "3D Triangles", totalTris);
        addStat(statsEl, "Floorplan Slices / Segs", floorplans.length + " / " + totalSegs);

        const storeysEl = document.getElementById("storeys-list");
        clearEl(storeysEl);
        for (const st of s.storeys || []) {
          const li = document.createElement("li");
          li.textContent = st.name + " (elev " + st.elevationM + "m) — " + st.elementCount + " elements, " + st.spaceCount + " spaces";
          storeysEl.appendChild(li);
        }
        if ((s.storeys || []).length === 0) {
          const li = document.createElement("li");
          li.className = "muted";
          li.textContent = "No storeys indexed.";
          storeysEl.appendChild(li);
        }

        const psetsEl = document.getElementById("psets-list");
        clearEl(psetsEl);
        for (const ps of s.propertySets || []) {
          const li = document.createElement("li");
          li.textContent = "[" + ps.kind + "] " + ps.name + " (" + (ps.entries || []).length + " entries)";
          psetsEl.appendChild(li);
        }

        const clashesEl = document.getElementById("clashes-list");
        clearEl(clashesEl);
        const clashes = Array.isArray(data.clashes) ? data.clashes : [];
        for (const c of clashes) {
          const li = document.createElement("li");
          li.className = c.severity === "error" ? "sev-error" : "sev-warning";
          li.textContent = c.message;
          clashesEl.appendChild(li);
        }
        if (clashes.length === 0) {
          const li = document.createElement("li");
          li.className = "muted";
          li.textContent = "No geometric clashes detected.";
          clashesEl.appendChild(li);
        }

        const diagsEl = document.getElementById("diagnostics-list");
        clearEl(diagsEl);
        const diags = Array.isArray(data.diagnostics) ? data.diagnostics : [];
        for (const d of diags) {
          const li = document.createElement("li");
          li.className = "sev-" + (d.severity || "info");
          li.textContent = "[" + d.code + "] L" + d.line + ": " + d.message;
          diagsEl.appendChild(li);
        }
        if (diags.length === 0) {
          const li = document.createElement("li");
          li.className = "muted";
          li.textContent = "No IFC lint diagnostics.";
          diagsEl.appendChild(li);
        }

        renderFloorplan(document.getElementById("floorplan-svg"), floorplans);
      }

      window.addEventListener("message", function (event) {
        const msg = event.data;
        if (!msg) return;
        if (msg.type === "ifcModelData") {
          renderPayload(msg.data);
        }
      });

      document.getElementById("btn-refresh").addEventListener("click", function () {
        vscode.postMessage({ type: "requestRefresh" });
      });

      document.getElementById("btn-update-prop").addEventListener("click", function () {
        const elementId = Number(document.getElementById("prop-element-id").value);
        const psetName = document.getElementById("prop-pset").value;
        const propName = document.getElementById("prop-name").value;
        const newValue = document.getElementById("prop-value").value;
        vscode.postMessage({ type: "updateProperty", elementId, psetName, propName, newValue });
      });

      document.getElementById("btn-apply-xform").addEventListener("click", function () {
        const entityId = Number(document.getElementById("xform-entity-id").value);
        const dx = Number(document.getElementById("xform-dx").value) || 0;
        const dy = Number(document.getElementById("xform-dy").value) || 0;
        const dz = Number(document.getElementById("xform-dz").value) || 0;
        vscode.postMessage({ type: "applyTransform", entityId, deltaTranslation: [dx, dy, dz] });
      });

      vscode.postMessage({ type: "ready" });
    })();
  </script>
</body>
</html>`;
  }
}
