// SPDX-License-Identifier: AGPL-3.0-or-later

import * as vscode from "vscode";
import type { MemoryFileSystemProvider } from "./services/virtual-fs-service.js";
import {
  EXAMPLE_BY_ID,
  EXAMPLE_TEMPLATES,
  EXAMPLES_BY_LANGUAGE,
  getTemplateFiles,
  getTemplatePrimaryFile,
  LANGUAGE_GROUPS,
  LANGUAGE_TILES,
  scaffoldTemplateFiles,
  type ExampleWorkspaceDescriptor,
  type LanguageGroupDescriptor,
  type LanguageTileDescriptor,
} from "./templates/catalog.js";
import { getNonce } from "./utils/nonce.js";

export const HOME_VIEW_TYPE = "modelscript.homePage";
export const HOME_SHOW_ON_STARTUP_CONFIG = "home.showOnStartup";
export const HOME_SEEN_STATE_KEY = "modelscript.home.hasShownOnce";

export type HomeStartupBehavior = "emptyWorkspace" | "firstTime" | "never";

export interface HomeExampleCard {
  id: string;
  languageId: string;
  languageName: string;
  languageBadge: string;
  group: string;
  title: string;
  summary: string;
  badge: string;
  tone: string;
  ext: string;
  primaryFile: string;
  fileCount: number;
  filesPreview: string[];
}

export interface HomeCatalogData {
  groups: LanguageGroupDescriptor[];
  languages: Array<LanguageTileDescriptor & { exampleCount: number }>;
  examples: HomeExampleCard[];
}

let activeHomePanel: vscode.WebviewPanel | undefined;

export function resetHomePanelForTests(): void {
  activeHomePanel = undefined;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function isHomeStartupBehavior(value: unknown): value is HomeStartupBehavior {
  return value === "emptyWorkspace" || value === "firstTime" || value === "never";
}

function getConfiguredStartupBehavior(): HomeStartupBehavior {
  const value = vscode.workspace.getConfiguration("modelscript").get<string>(HOME_SHOW_ON_STARTUP_CONFIG, "never");
  return isHomeStartupBehavior(value) ? value : "never";
}

function toHomeExampleCard(
  ex: ExampleWorkspaceDescriptor,
  tileById: Map<string, LanguageTileDescriptor>,
): HomeExampleCard {
  const tile = tileById.get(ex.languageId);
  const fileNames = Object.keys(ex.files);
  return {
    id: ex.id,
    languageId: ex.languageId,
    languageName: tile?.name ?? ex.languageId,
    languageBadge: tile?.badge ?? ex.ext.replace(/^\./, "").toUpperCase(),
    group: tile?.group ?? "core",
    title: ex.title,
    summary: ex.summary,
    badge: ex.badge,
    tone: ex.tone,
    ext: ex.ext,
    primaryFile: ex.primaryFile,
    fileCount: fileNames.length,
    filesPreview: fileNames.slice(0, 4),
  };
}

export function buildHomeCatalogData(): HomeCatalogData {
  const tileById = new Map<string, LanguageTileDescriptor>(LANGUAGE_TILES.map((t) => [t.id, t]));
  const seenIds = new Set<string>();
  const examples: HomeExampleCard[] = [];

  for (const ex of EXAMPLE_TEMPLATES) {
    if (seenIds.has(ex.id)) continue;
    seenIds.add(ex.id);
    examples.push(toHomeExampleCard(ex, tileById));
  }

  for (const [id, ex] of EXAMPLE_BY_ID.entries()) {
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    examples.push(toHomeExampleCard(ex, tileById));
  }

  const languages = LANGUAGE_TILES.map((tile) => ({
    ...tile,
    exampleCount: (EXAMPLES_BY_LANGUAGE.get(tile.id) ?? []).length,
  }));

  return {
    groups: LANGUAGE_GROUPS,
    languages,
    examples,
  };
}

export function renderHomePanelHtml(options: {
  nonce: string;
  cspSource: string;
  catalog: HomeCatalogData;
  showOnStartup: HomeStartupBehavior;
}): string {
  const { nonce, cspSource, catalog, showOnStartup } = options;
  const serializedState = safeJsonForInlineScript({
    groups: catalog.groups,
    languages: catalog.languages,
    examples: catalog.examples,
    showOnStartup,
  });

  const featuredCardsHtml = catalog.examples
    .slice(0, 24)
    .map((ex) => {
      const filesText =
        ex.filesPreview.join(", ") +
        (ex.fileCount > ex.filesPreview.length ? ` +${ex.fileCount - ex.filesPreview.length}` : "");
      return `<article class="card" data-template-id="${escapeHtml(ex.id)}" data-group="${escapeHtml(ex.group)}" data-lang="${escapeHtml(ex.languageId)}">
        <div class="card-top">
          <span class="lang-pill tone-${escapeHtml(ex.tone)}">${escapeHtml(ex.languageBadge)} · ${escapeHtml(ex.ext)}</span>
          <span class="meta-badge">${escapeHtml(ex.badge)} · ${ex.fileCount} file${ex.fileCount === 1 ? "" : "s"}</span>
        </div>
        <h3 class="card-title">${escapeHtml(ex.title)}</h3>
        <p class="card-summary">${escapeHtml(ex.summary)}</p>
        <div class="card-files" title="${escapeHtml(filesText)}">
          <span class="files-label">Entry:</span> <code>${escapeHtml(ex.primaryFile)}</code>
        </div>
        <div class="card-actions">
          <button type="button" class="btn btn-primary" data-action="openPlayground" data-template-id="${escapeHtml(ex.id)}">Open Playground</button>
          <button type="button" class="btn btn-secondary" data-action="saveLocalCopy" data-template-id="${escapeHtml(ex.id)}">Save Local Copy…</button>
        </div>
      </article>`;
    })
    .join("\n");

  const groupChipsHtml = [
    `<button type="button" class="chip active" data-group-filter="all">All (${catalog.examples.length})</button>`,
    ...catalog.groups.map((g) => {
      const count = catalog.examples.filter((ex) => ex.group === g.id).length;
      return `<button type="button" class="chip" data-group-filter="${escapeHtml(g.id)}">${escapeHtml(g.label)} (${count})</button>`;
    }),
  ].join("\n");

  const languageOptionsHtml = [
    `<option value="all">All languages (${catalog.languages.length})</option>`,
    ...catalog.languages.map(
      (lang) =>
        `<option value="${escapeHtml(lang.id)}">${escapeHtml(lang.name)} (${lang.ext}) — ${lang.exampleCount}</option>`,
    ),
  ].join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${cspSource} data:;" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ModelScript Home</title>
  <style>
    :root {
      color-scheme: light dark;
    }
    * {
      box-sizing: border-box;
    }
    body {
      margin: 0;
      padding: 24px 28px 40px;
      background: var(--vscode-editor-background);
      color: var(--vscode-foreground);
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
      font-size: 13px;
      line-height: 1.5;
    }
    .shell {
      max-width: 1220px;
      margin: 0 auto;
    }
    .hero {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-start;
      justify-content: space-between;
      gap: 16px;
      padding: 20px 22px;
      border-radius: 10px;
      background: var(--vscode-sideBar-background);
      border: 1px solid var(--vscode-panel-border);
      margin-bottom: 18px;
    }
    .hero-copy h1 {
      margin: 0 0 6px;
      font-size: 22px;
      font-weight: 650;
      letter-spacing: -0.01em;
    }
    .hero-copy p {
      margin: 0;
      color: var(--vscode-descriptionForeground);
      max-width: 680px;
    }
    .hero-controls {
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 10px;
    }
    .quick-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    .startup-pref {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
    }
    .btn {
      appearance: none;
      border-radius: 5px;
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 550;
      cursor: pointer;
      border: 1px solid transparent;
      font-family: inherit;
      transition: background-color 120ms ease, opacity 120ms ease;
    }
    .btn:focus-visible,
    .chip:focus-visible,
    input:focus-visible,
    select:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 1px;
    }
    .btn-primary {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    .btn-primary:hover {
      background: var(--vscode-button-hoverBackground);
    }
    .btn-secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      border-color: var(--vscode-panel-border);
    }
    .btn-secondary:hover {
      opacity: 0.9;
    }
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
      margin-bottom: 12px;
    }
    .search-input {
      flex: 1 1 280px;
      min-width: 220px;
      padding: 7px 10px;
      border-radius: 5px;
      background: var(--vscode-input-background);
      color: var(--vscode-foreground);
      border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
      font-family: inherit;
      font-size: 13px;
    }
    .select-input {
      padding: 6px 10px;
      border-radius: 5px;
      background: var(--vscode-input-background);
      color: var(--vscode-foreground);
      border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
      font-family: inherit;
      font-size: 12px;
    }
    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 16px;
    }
    .chip {
      appearance: none;
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-sideBar-background);
      color: var(--vscode-foreground);
      font-size: 11.5px;
      cursor: pointer;
      font-family: inherit;
    }
    .chip.active {
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
      border-color: transparent;
      font-weight: 600;
    }
    .results-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 12px;
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(310px, 1fr));
      gap: 14px;
    }
    .card {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 14px 16px;
      border-radius: 8px;
      background: var(--vscode-sideBar-background);
      border: 1px solid var(--vscode-panel-border);
    }
    .card-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }
    .lang-pill,
    .meta-badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 7px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 600;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
    }
    .meta-badge {
      background: transparent;
      color: var(--vscode-descriptionForeground);
      border: 1px solid var(--vscode-panel-border);
      font-weight: 500;
    }
    .card-title {
      margin: 0;
      font-size: 15px;
      font-weight: 600;
    }
    .card-summary {
      margin: 0;
      color: var(--vscode-descriptionForeground);
      font-size: 12.5px;
      flex: 1 1 auto;
    }
    .card-files {
      font-size: 11.5px;
      color: var(--vscode-descriptionForeground);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .card-files code {
      font-family: var(--vscode-editor-font-family, monospace);
      color: var(--vscode-foreground);
    }
    .card-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 4px;
    }
    .card-actions .btn {
      flex: 1 1 120px;
      text-align: center;
    }
    .empty-state {
      padding: 36px 20px;
      text-align: center;
      border-radius: 8px;
      border: 1px dashed var(--vscode-panel-border);
      color: var(--vscode-descriptionForeground);
    }
  </style>
</head>
<body>
  <main class="shell">
    <section class="hero">
      <div class="hero-copy">
        <h1>ModelScript Studio Home</h1>
        <p>
          Launch a ready-to-run engineering workspace across ${catalog.languages.length} languages and
          ${catalog.examples.length} verified examples. Open immediately in an in-memory playground or save a local
          copy to disk.
        </p>
      </div>
      <div class="hero-controls">
        <div class="quick-actions">
          <button type="button" class="btn btn-secondary" id="btnOpenFolder">Open Folder…</button>
          <button type="button" class="btn btn-secondary" id="btnBlankPlayground">New Blank Playground</button>
          <button type="button" class="btn btn-secondary" id="btnOpenModelHub">Open Model Hub</button>
        </div>
        <label class="startup-pref" for="startupBehavior">
          <span>Show on startup:</span>
          <select id="startupBehavior" class="select-input">
            <option value="emptyWorkspace"${showOnStartup === "emptyWorkspace" ? " selected" : ""}>When no folder is open</option>
            <option value="firstTime"${showOnStartup === "firstTime" ? " selected" : ""}>First time only</option>
            <option value="never"${showOnStartup === "never" ? " selected" : ""}>Never</option>
          </select>
        </label>
      </div>
    </section>

    <section class="toolbar" aria-label="Filter examples">
      <input
        id="searchInput"
        class="search-input"
        type="search"
        placeholder="Search examples by title, language, extension (.mo, .sysml, .step)..."
        aria-label="Search example workspaces"
      />
      <select id="languageSelect" class="select-input" aria-label="Filter by language">
        ${languageOptionsHtml}
      </select>
    </section>

    <section id="groupChips" class="chips" aria-label="Domain categories">
      ${groupChipsHtml}
    </section>

    <div class="results-bar">
      <span id="resultsCount">Showing ${Math.min(catalog.examples.length, 24)} of ${catalog.examples.length} examples</span>
      <span id="statusBanner" role="status" aria-live="polite"></span>
    </div>

    <section id="examplesGrid" class="grid" aria-label="Example workspaces">
      ${featuredCardsHtml}
    </section>
  </main>

  <script nonce="${nonce}">
    (function () {
      const vscode = acquireVsCodeApi();
      const state = ${serializedState};

      let activeGroup = "all";
      let activeLanguage = "all";
      let searchQuery = "";

      const gridEl = document.getElementById("examplesGrid");
      const chipsEl = document.getElementById("groupChips");
      const searchEl = document.getElementById("searchInput");
      const langSelectEl = document.getElementById("languageSelect");
      const countEl = document.getElementById("resultsCount");
      const statusEl = document.getElementById("statusBanner");
      const startupEl = document.getElementById("startupBehavior");

      function esc(str) {
        return String(str)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      function filterExamples() {
        const q = searchQuery.trim().toLowerCase();
        return state.examples.filter((ex) => {
          if (activeGroup !== "all" && ex.group !== activeGroup) return false;
          if (activeLanguage !== "all" && ex.languageId !== activeLanguage) return false;
          if (!q) return true;
          const haystack = [
            ex.id,
            ex.title,
            ex.summary,
            ex.languageName,
            ex.languageId,
            ex.ext,
            ex.primaryFile,
            ...(ex.filesPreview || []),
          ]
            .join(" ")
            .toLowerCase();
          return haystack.includes(q);
        });
      }

      function renderCards() {
        const filtered = filterExamples();
        const capped = !searchQuery.trim() && activeGroup === "all" && activeLanguage === "all"
          ? filtered.slice(0, 60)
          : filtered;

        countEl.textContent = "Showing " + capped.length + " of " + filtered.length + " matching examples (" + state.examples.length + " total)";

        if (capped.length === 0) {
          gridEl.innerHTML = '<div class="empty-state">No example workspaces match your filter. Try clearing the search box or choosing another domain.</div>';
          return;
        }

        gridEl.innerHTML = capped
          .map((ex) => {
            const plural = ex.fileCount === 1 ? "" : "s";
            return (
              '<article class="card" data-template-id="' + esc(ex.id) + '">' +
                '<div class="card-top">' +
                  '<span class="lang-pill">' + esc(ex.languageBadge) + " · " + esc(ex.ext) + "</span>" +
                  '<span class="meta-badge">' + esc(ex.badge) + " · " + ex.fileCount + " file" + plural + "</span>" +
                "</div>" +
                '<h3 class="card-title">' + esc(ex.title) + "</h3>" +
                '<p class="card-summary">' + esc(ex.summary) + "</p>" +
                '<div class="card-files"><span class="files-label">Entry:</span> <code>' + esc(ex.primaryFile) + "</code></div>" +
                '<div class="card-actions">' +
                  '<button type="button" class="btn btn-primary" data-action="openPlayground" data-template-id="' + esc(ex.id) + '">Open Playground</button>' +
                  '<button type="button" class="btn btn-secondary" data-action="saveLocalCopy" data-template-id="' + esc(ex.id) + '">Save Local Copy…</button>' +
                "</div>" +
              "</article>"
            );
          })
          .join("");
      }

      gridEl.addEventListener("click", (event) => {
        const target = event.target;
        if (!(target instanceof HTMLElement)) return;
        const btn = target.closest("button[data-action]");
        if (!btn) return;
        const action = btn.getAttribute("data-action");
        const templateId = btn.getAttribute("data-template-id");
        if (!action || !templateId) return;
        if (action === "openPlayground" || action === "saveLocalCopy") {
          statusEl.textContent = action === "openPlayground" ? "Loading playground…" : "Choose destination folder…";
          vscode.postMessage({ type: action, templateId });
        }
      });

      chipsEl.addEventListener("click", (event) => {
        const target = event.target;
        if (!(target instanceof HTMLElement)) return;
        const chip = target.closest("button[data-group-filter]");
        if (!chip) return;
        activeGroup = chip.getAttribute("data-group-filter") || "all";
        for (const el of chipsEl.querySelectorAll("button[data-group-filter]")) {
          el.classList.toggle("active", el === chip);
        }
        renderCards();
      });

      searchEl.addEventListener("input", () => {
        searchQuery = searchEl.value || "";
        renderCards();
      });

      langSelectEl.addEventListener("change", () => {
        activeLanguage = langSelectEl.value || "all";
        renderCards();
      });

      document.getElementById("btnOpenFolder").addEventListener("click", () => {
        vscode.postMessage({ type: "openFolder" });
      });
      document.getElementById("btnBlankPlayground").addEventListener("click", () => {
        vscode.postMessage({ type: "openBlankPlayground" });
      });
      document.getElementById("btnOpenModelHub").addEventListener("click", () => {
        vscode.postMessage({ type: "openModelHub" });
      });
      startupEl.addEventListener("change", () => {
        vscode.postMessage({ type: "setShowOnStartup", value: startupEl.value });
      });

      renderCards();
    })();
  </script>
</body>
</html>`;
}

export async function openExampleInPlayground(templateId: string, memFs?: MemoryFileSystemProvider): Promise<void> {
  const id = (templateId || "").trim() || "empty";
  const targetUri = vscode.Uri.from({ scheme: "memfs", path: `/${id}` });
  const name = EXAMPLE_BY_ID.get(id)?.title ?? (id === "empty" ? "ModelScript Playground" : id);

  if (memFs) {
    memFs.createDirectory(targetUri);
    scaffoldTemplateFiles(memFs, targetUri);
  }

  const hasExistingFolders = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
  if (!hasExistingFolders && typeof vscode.workspace.updateWorkspaceFolders === "function") {
    const added = vscode.workspace.updateWorkspaceFolders(0, 0, { uri: targetUri, name });
    if (added) {
      const primaryFile = getTemplatePrimaryFile(id);
      if (primaryFile) {
        const fileUri = vscode.Uri.joinPath(targetUri, ...primaryFile.split("/"));
        if (primaryFile.endsWith(".monb")) {
          await vscode.commands.executeCommand("vscode.openWith", fileUri, "modelscript-notebook");
        } else {
          const doc = await vscode.workspace.openTextDocument(fileUri);
          await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preview: false });
        }
      }
      return;
    }
  }

  await vscode.commands.executeCommand("vscode.openFolder", targetUri, { forceNewWindow: false });
}

export async function saveExampleToLocalFolder(templateId: string): Promise<vscode.Uri | undefined> {
  const id = (templateId || "").trim() || "empty";
  const files = getTemplateFiles(id);
  const fileEntries = Object.entries(files);
  if (id !== "empty" && id !== "blank" && fileEntries.length === 0) {
    await vscode.window.showErrorMessage(`Example workspace '${id}' was not found.`);
    return undefined;
  }

  const title = EXAMPLE_BY_ID.get(id)?.title ?? id;
  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: "Create Example Folder Here",
    title: `Select parent folder for '${title}'`,
  });
  if (!picked || picked.length === 0) {
    return undefined;
  }

  const safeFolderName = id.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "modelscript-example";
  const targetDir = vscode.Uri.joinPath(picked[0]!, safeFolderName);

  const fsApi = vscode.workspace.fs as vscode.FileSystem & {
    createDirectory?: (uri: vscode.Uri) => Thenable<void>;
  };
  if (typeof fsApi.createDirectory === "function") {
    await fsApi.createDirectory(targetDir);
  }

  const encoder = new TextEncoder();
  const createdDirs = new Set<string>();
  for (const [relPath, content] of fileEntries) {
    const segments = relPath.split("/").filter(Boolean);
    if (segments.length === 0) continue;
    if (segments.length > 1 && typeof fsApi.createDirectory === "function") {
      const parentKey = segments.slice(0, -1).join("/");
      if (!createdDirs.has(parentKey)) {
        createdDirs.add(parentKey);
        await fsApi.createDirectory(vscode.Uri.joinPath(targetDir, ...segments.slice(0, -1)));
      }
    }
    const fileUri = vscode.Uri.joinPath(targetDir, ...segments);
    await vscode.workspace.fs.writeFile(fileUri, encoder.encode(content));
  }

  await vscode.commands.executeCommand("vscode.openFolder", targetDir, { forceNewWindow: false });
  return targetDir;
}

export function openHomePanel(context: vscode.ExtensionContext, memFs?: MemoryFileSystemProvider): vscode.WebviewPanel {
  if (activeHomePanel) {
    activeHomePanel.reveal(vscode.ViewColumn.One);
    return activeHomePanel;
  }

  const panel = vscode.window.createWebviewPanel(HOME_VIEW_TYPE, "ModelScript Home", vscode.ViewColumn.One, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [context.extensionUri],
  });

  const catalog = buildHomeCatalogData();
  const showOnStartup = getConfiguredStartupBehavior();
  panel.webview.html = renderHomePanelHtml({
    nonce: getNonce(),
    cspSource: panel.webview.cspSource,
    catalog,
    showOnStartup,
  });

  activeHomePanel = panel;

  const messageDisp = panel.webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
    if (!msg || typeof msg["type"] !== "string") return;
    switch (msg["type"]) {
      case "openPlayground": {
        if (typeof msg["templateId"] === "string") {
          await openExampleInPlayground(msg["templateId"], memFs);
          if (activeHomePanel === panel && (vscode.workspace.workspaceFolders?.length ?? 0) > 0) {
            panel.dispose();
          }
        }
        break;
      }
      case "saveLocalCopy": {
        if (typeof msg["templateId"] === "string") {
          await saveExampleToLocalFolder(msg["templateId"]);
        }
        break;
      }
      case "openBlankPlayground": {
        await openExampleInPlayground("empty", memFs);
        if (activeHomePanel === panel && (vscode.workspace.workspaceFolders?.length ?? 0) > 0) {
          panel.dispose();
        }
        break;
      }
      case "openFolder": {
        await vscode.commands.executeCommand("workbench.action.files.openFolder");
        break;
      }
      case "openModelHub": {
        await vscode.commands.executeCommand("modelscript.openModel");
        break;
      }
      case "setShowOnStartup": {
        if (isHomeStartupBehavior(msg["value"])) {
          await vscode.workspace
            .getConfiguration("modelscript")
            .update(HOME_SHOW_ON_STARTUP_CONFIG, msg["value"], vscode.ConfigurationTarget.Global);
        }
        break;
      }
    }
  });

  panel.onDidDispose(() => {
    messageDisp.dispose();
    if (activeHomePanel === panel) {
      activeHomePanel = undefined;
    }
  });

  context.subscriptions.push(panel);
  return panel;
}

async function pickExampleForAction(placeHolder: string): Promise<string | undefined> {
  const catalog = buildHomeCatalogData();
  const items = catalog.examples.map((ex) => ({
    label: ex.title,
    description: `${ex.languageName} (${ex.ext}) · ${ex.primaryFile}`,
    detail: ex.summary,
    templateId: ex.id,
  }));
  const picked = await vscode.window.showQuickPick(items, { placeHolder });
  return picked?.templateId;
}

export function registerHomePanel(
  context: vscode.ExtensionContext,
  memFs?: MemoryFileSystemProvider,
  registerCmd: (commandId: string, callback: (...args: never[]) => unknown) => vscode.Disposable = (id, cb) =>
    vscode.commands.registerCommand(id, cb),
): vscode.Disposable[] {
  return [
    registerCmd("modelscript.openHome", () => openHomePanel(context, memFs)),
    registerCmd("modelscript.openExamplePlayground", async (templateId?: unknown) => {
      const id =
        typeof templateId === "string" && templateId.trim()
          ? templateId.trim()
          : await pickExampleForAction("Select an example workspace to open in Playground");
      if (!id) return;
      await openExampleInPlayground(id, memFs);
    }),
    registerCmd("modelscript.saveExampleLocalCopy", async (templateId?: unknown) => {
      const id =
        typeof templateId === "string" && templateId.trim()
          ? templateId.trim()
          : await pickExampleForAction("Select an example workspace to save to a local folder");
      if (!id) return;
      await saveExampleToLocalFolder(id);
    }),
  ];
}

export async function maybeShowHomeOnStartup(
  context: vscode.ExtensionContext,
  memFs?: MemoryFileSystemProvider,
): Promise<boolean> {
  const mode = getConfiguredStartupBehavior();
  if (mode === "never") {
    return false;
  }

  const hasFolders = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
  if (mode === "emptyWorkspace") {
    if (hasFolders) {
      return false;
    }
    openHomePanel(context, memFs);
    return true;
  }

  if (mode === "firstTime") {
    const seen = context.globalState.get<boolean>(HOME_SEEN_STATE_KEY, false);
    if (seen) {
      return false;
    }
    await context.globalState.update(HOME_SEEN_STATE_KEY, true);
    openHomePanel(context, memFs);
    return true;
  }

  return false;
}
