// SPDX-License-Identifier: AGPL-3.0-or-later

import * as vscode from "vscode";
import { getStatusBarConfig } from "./utils/config.js";

const MAX_SYSML_INDEX_FILES = 250;
const MAX_DISCOVERY_DIRS = 1000;
const INDEX_BATCH_SIZE = 8;
const MAX_RETRY_ATTEMPTS = 20;
const RETRY_DELAY_MS = 1000;
const IGNORED_DIR_NAMES = new Set([".git", "node_modules", "dist", "out", "build", ".cache"]);
const SYSML_FILE_RE = /\.(sysml|kerml)$/i;
const SAFE_OPEN_PATH_RE = /^[A-Za-z0-9_./-]{1,300}$/;

type SafeRegisterCommand = (commandId: string, callback: (...args: never[]) => unknown) => vscode.Disposable;

function isSysmlDocument(doc: vscode.TextDocument): boolean {
  return doc.languageId === "sysml2" || doc.languageId === "sysml" || SYSML_FILE_RE.test(doc.uri.path);
}

function sanitizeOpenPath(rawPath: string | null | undefined): string | null {
  if (!rawPath) return null;
  const cleaned = rawPath.trim().replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("..") || cleaned.includes("\\") || !SAFE_OPEN_PATH_RE.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function isProviderNotReadyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("ENOPRO") || msg.toLowerCase().includes("no file system provider");
}

async function discoverViaReadDirectory(rootUri: vscode.Uri, maxFiles: number): Promise<vscode.Uri[]> {
  const found: vscode.Uri[] = [];
  const queue: vscode.Uri[] = [rootUri];
  let visitedDirs = 0;

  while (queue.length > 0 && found.length < maxFiles && visitedDirs < MAX_DISCOVERY_DIRS) {
    const dirUri = queue.shift()!;
    visitedDirs++;
    let entries: [string, vscode.FileType][];
    try {
      entries = await vscode.workspace.fs.readDirectory(dirUri);
    } catch (err) {
      if (dirUri.toString() === rootUri.toString() && isProviderNotReadyError(err)) {
        throw err;
      }
      continue;
    }

    for (const [name, fileType] of entries) {
      if (fileType === vscode.FileType.Directory) {
        if (!IGNORED_DIR_NAMES.has(name) && !name.startsWith(".")) {
          queue.push(vscode.Uri.joinPath(dirUri, name));
        }
      } else if (fileType === vscode.FileType.File && SYSML_FILE_RE.test(name)) {
        found.push(vscode.Uri.joinPath(dirUri, name));
        if (found.length >= maxFiles) {
          break;
        }
      }
    }
  }

  return found;
}

async function discoverSysmlFilesInFolder(
  folder: vscode.WorkspaceFolder,
  maxFiles = MAX_SYSML_INDEX_FILES,
): Promise<vscode.Uri[]> {
  for (let attempt = 0; attempt < MAX_RETRY_ATTEMPTS; attempt++) {
    try {
      let uris: vscode.Uri[] = [];
      // VS Code's `workspace.findFiles` hangs indefinitely on virtual schemes like `github://`
      // that have no SearchProvider ("No search provider registered for scheme: github, waiting").
      // Use `discoverViaReadDirectory` directly for `github://` folders.
      if (folder.uri.scheme !== "github") {
        try {
          const pattern = new vscode.RelativePattern(folder, "**/*.{sysml,kerml}");
          uris = await vscode.workspace.findFiles(pattern, "**/{node_modules,dist,.git}/**", maxFiles);
        } catch {
          uris = [];
        }
      }

      if (uris.length === 0) {
        uris = await discoverViaReadDirectory(folder.uri, maxFiles);
      }

      const uniqueByKey = new Map<string, vscode.Uri>();
      for (const uri of uris) {
        if (!SYSML_FILE_RE.test(uri.path)) continue;
        uniqueByKey.set(uri.toString(), uri);
        if (uniqueByKey.size >= maxFiles) break;
      }

      return Array.from(uniqueByKey.values()).sort((a, b) => a.path.localeCompare(b.path));
    } catch (err) {
      if (isProviderNotReadyError(err) && attempt < MAX_RETRY_ATTEMPTS - 1) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        continue;
      }
      console.warn(`[github-workspace-loader] Failed to discover SysML v2 files in ${folder.uri.toString()}:`, err);
      return [];
    }
  }
  return [];
}

function countSysmlDiagnostics(): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const [uri, diags] of vscode.languages.getDiagnostics()) {
    if (!SYSML_FILE_RE.test(uri.path)) continue;
    for (const d of diags) {
      if (d.severity === vscode.DiagnosticSeverity.Error) errors++;
      else if (d.severity === vscode.DiagnosticSeverity.Warning) warnings++;
    }
  }
  return { errors, warnings };
}

/**
 * Automatically discovers and pre-warms SysML v2 / KerML files in `github://`
 * workspace folders so the ModelScript LSP indexes the full multi-file project
 * and populates the Problems panel without manual file clicks, and maintains a
 * lightweight SysML v2 Status Bar HUD.
 */
export function registerGitHubWorkspaceLoader(
  context: vscode.ExtensionContext,
  safeRegisterCommand: SafeRegisterCommand,
): vscode.Disposable {
  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 95);
  statusBarItem.command = "modelscript.sysmlWorkspaceHud";

  let isIndexing = false;
  let indexingOpened = 0;
  let indexingTotal = 0;
  let discoveredSysmlUris = new Set<string>();
  const openedDeepLinks = new Set<string>();
  let lastRequestedOpen: { folder: vscode.WorkspaceFolder; path: string } | null = null;
  let indexingRunId = 0;

  const updateStatusBar = () => {
    const { visibility } = getStatusBarConfig();
    if (visibility === "never") {
      statusBarItem.hide();
      return;
    }

    const openSysmlDocs = vscode.workspace.textDocuments.filter(isSysmlDocument);
    const activeDoc = vscode.window.activeTextEditor?.document;
    const isActiveSysml = Boolean(activeDoc && isSysmlDocument(activeDoc));
    const hasGitHubFolder = Boolean(vscode.workspace.workspaceFolders?.some((f) => f.uri.scheme === "github"));

    const fileCount = Math.max(discoveredSysmlUris.size, openSysmlDocs.length);
    if (!isIndexing && fileCount === 0 && !isActiveSysml && !(hasGitHubFolder && visibility === "always")) {
      statusBarItem.hide();
      return;
    }

    const { errors, warnings } = countSysmlDiagnostics();
    const lintProfile =
      vscode.workspace.getConfiguration("modelscript.diagnostics").get<string>("lintProfile") || "default";

    if (isIndexing) {
      statusBarItem.text =
        indexingTotal > 0
          ? `$(sync~spin) SysML v2: Indexing (${indexingOpened}/${indexingTotal})`
          : "$(sync~spin) SysML v2: Indexing…";
      statusBarItem.tooltip =
        "Indexing SysML v2 / KerML workspace files for multi-file diagnostics — Click for options";
      statusBarItem.show();
      return;
    }

    const fileLabel = `${fileCount} file${fileCount === 1 ? "" : "s"}`;
    const diagParts: string[] = [];
    if (errors > 0) diagParts.push(`${errors} error${errors === 1 ? "" : "s"}`);
    if (warnings > 0) diagParts.push(`${warnings} warning${warnings === 1 ? "" : "s"}`);

    statusBarItem.text =
      diagParts.length > 0
        ? `$(symbol-structure) SysML v2: ${fileLabel} (${diagParts.join(", ")})`
        : `$(symbol-structure) SysML v2: ${fileLabel}`;
    statusBarItem.tooltip = `SysML v2 Workspace (${fileLabel} · Lint: ${lintProfile}) — Click to open Problems or switch lint profile`;
    statusBarItem.show();
  };

  const openTargetPathInFolder = async (folder: vscode.WorkspaceFolder, rawPath: string): Promise<void> => {
    const safePath = sanitizeOpenPath(rawPath);
    if (!safePath) return;
    lastRequestedOpen = { folder, path: safePath };
    const key = `${folder.uri.toString()}::${safePath}`;
    if (openedDeepLinks.has(key)) return;

    const targetUri = vscode.Uri.joinPath(folder.uri, ...safePath.split("/").filter(Boolean));
    for (let attempt = 0; attempt < MAX_RETRY_ATTEMPTS; attempt++) {
      try {
        const doc = await vscode.workspace.openTextDocument(targetUri);
        await vscode.window.showTextDocument(doc, { preview: false });
        openedDeepLinks.add(key);
        updateStatusBar();
        return;
      } catch (err) {
        if (isProviderNotReadyError(err) && attempt < MAX_RETRY_ATTEMPTS - 1) {
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
          continue;
        }
        console.warn(`[github-workspace-loader] Could not open requested file '${safePath}':`, err);
        return;
      }
    }
  };

  const indexGitHubFolders = async (): Promise<void> => {
    const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "github");
    if (folders.length === 0) {
      updateStatusBar();
      return;
    }

    const runId = ++indexingRunId;
    isIndexing = true;
    indexingOpened = 0;
    indexingTotal = 0;
    updateStatusBar();

    try {
      for (const folder of folders) {
        if (runId !== indexingRunId) return;
        const query = new URLSearchParams(folder.uri.query);
        const requestedOpen = query.get("open");
        if (requestedOpen) {
          void openTargetPathInFolder(folder, requestedOpen);
        }

        const uris = await discoverSysmlFilesInFolder(folder, MAX_SYSML_INDEX_FILES);
        if (runId !== indexingRunId) return;

        for (const uri of uris) {
          discoveredSysmlUris.add(uri.toString());
        }
        indexingTotal += uris.length;
        updateStatusBar();

        for (let i = 0; i < uris.length; i += INDEX_BATCH_SIZE) {
          if (runId !== indexingRunId) return;
          const batch = uris.slice(i, i + INDEX_BATCH_SIZE);
          await Promise.all(
            batch.map(async (uri) => {
              try {
                await vscode.workspace.openTextDocument(uri);
              } catch (err) {
                console.warn(`[github-workspace-loader] Failed to warm ${uri.path}:`, err);
              } finally {
                indexingOpened++;
              }
            }),
          );
          updateStatusBar();
          if (i + INDEX_BATCH_SIZE < uris.length) {
            await new Promise((resolve) => setTimeout(resolve, 0));
          }
        }

        const targetToFocus = requestedOpen
          ? { folder, path: requestedOpen }
          : lastRequestedOpen && lastRequestedOpen.folder.uri.toString() === folder.uri.toString()
            ? lastRequestedOpen
            : null;
        if (targetToFocus) {
          const safePath = sanitizeOpenPath(targetToFocus.path);
          if (safePath) {
            const targetUri = vscode.Uri.joinPath(targetToFocus.folder.uri, ...safePath.split("/").filter(Boolean));
            try {
              const doc = await vscode.workspace.openTextDocument(targetUri);
              await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: false });
            } catch {
              // ignore focus fallback failure
            }
          }
        }
      }
    } finally {
      if (runId === indexingRunId) {
        isIndexing = false;
        updateStatusBar();
      }
    }
  };

  let bridgeChannel: BroadcastChannel | undefined;
  try {
    if (typeof BroadcastChannel !== "undefined") {
      bridgeChannel = new BroadcastChannel("modelscript:host-bridge");
      bridgeChannel.addEventListener("message", (ev: MessageEvent) => {
        const data = ev.data as { type?: unknown; path?: unknown } | null;
        if (data && data.type === "MODELSCRIPT_OPEN_FILE" && typeof data.path === "string") {
          const githubFolder = vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === "github");
          if (githubFolder) {
            void openTargetPathInFolder(githubFolder, data.path);
          }
        }
      });
    }
  } catch {
    // BroadcastChannel unavailable in restricted environments
  }

  const disposables: vscode.Disposable[] = [
    statusBarItem,
    safeRegisterCommand("modelscript.sysmlWorkspaceHud", async () => {
      const { errors, warnings } = countSysmlDiagnostics();
      const diagCfg = vscode.workspace.getConfiguration("modelscript.diagnostics");
      const currentProfile = diagCfg.get<string>("lintProfile") || "default";
      const fileCount = Math.max(
        discoveredSysmlUris.size,
        vscode.workspace.textDocuments.filter(isSysmlDocument).length,
      );

      type HudAction = "problems" | "requirements" | "reindex" | "lintProfile" | "features";
      const picked = await vscode.window.showQuickPick<vscode.QuickPickItem & { action: HudAction }>(
        [
          {
            label: "$(warning) Open Problems Panel",
            description: `${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"}`,
            detail: "Inspect SysML v2 / KerML diagnostics across all indexed workspace files",
            action: "problems",
          },
          {
            label: "$(table) Open Requirements & Traceability Matrix",
            detail: "Inspect cross-file satisfy, refines, verify, and perform traceability links",
            action: "requirements",
          },
          {
            label: "$(refresh) Re-index SysML v2 Workspace Files",
            description: `${fileCount} file${fileCount === 1 ? "" : "s"}`,
            detail: "Re-scan github:// workspace folders and warm documents for LSP indexing",
            action: "reindex",
          },
          {
            label: "$(checklist) Switch Diagnostics Lint Profile...",
            description: `Current: ${currentProfile}`,
            detail: "Choose default, relaxed, strict, or misra lint profile",
            action: "lintProfile",
          },
          {
            label: "$(gear) Configure ModelScript Features & Languages",
            detail: "Open ModelScript feature channel and language settings",
            action: "features",
          },
        ],
        {
          title: "SysML v2 Workspace HUD",
          placeHolder: "Select an action",
        },
      );
      if (!picked) return;

      if (picked.action === "problems") {
        await vscode.commands.executeCommand("workbench.actions.view.problems");
      } else if (picked.action === "requirements") {
        await vscode.commands.executeCommand("modelscript.openRequirements");
      } else if (picked.action === "reindex") {
        discoveredSysmlUris = new Set<string>();
        await indexGitHubFolders();
      } else if (picked.action === "lintProfile") {
        const profiles = [
          { label: "default", description: currentProfile === "default" ? "Active" : "", profile: "default" },
          { label: "relaxed", description: currentProfile === "relaxed" ? "Active" : "", profile: "relaxed" },
          { label: "strict", description: currentProfile === "strict" ? "Active" : "", profile: "strict" },
          { label: "misra", description: currentProfile === "misra" ? "Active" : "", profile: "misra" },
        ];
        const chosen = await vscode.window.showQuickPick(profiles, {
          title: "SysML v2 Diagnostics Lint Profile",
          placeHolder: `Current profile: ${currentProfile}`,
        });
        if (chosen) {
          await diagCfg.update("lintProfile", chosen.profile, vscode.ConfigurationTarget.Global);
          updateStatusBar();
        }
      } else if (picked.action === "features") {
        await vscode.commands.executeCommand("modelscript.configureFeatures");
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void indexGitHubFolders();
    }),
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (isSysmlDocument(doc)) {
        updateStatusBar();
      }
    }),
    vscode.workspace.onDidCloseTextDocument(() => {
      updateStatusBar();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      updateStatusBar();
    }),
    vscode.languages.onDidChangeDiagnostics(() => {
      updateStatusBar();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("modelscript.ui.statusBar") || e.affectsConfiguration("modelscript.diagnostics")) {
        updateStatusBar();
      }
    }),
    new vscode.Disposable(() => {
      indexingRunId++;
      try {
        bridgeChannel?.close();
      } catch {
        // ignore
      }
    }),
  ];

  context.subscriptions.push(...disposables);
  void indexGitHubFolders();

  return vscode.Disposable.from(...disposables);
}
