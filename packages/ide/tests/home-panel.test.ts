// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as vscode from "vscode";
import {
  buildHomeCatalogData,
  HOME_SEEN_STATE_KEY,
  HOME_SHOW_ON_STARTUP_CONFIG,
  HOME_VIEW_TYPE,
  maybeShowHomeOnStartup,
  openExampleInPlayground,
  registerHomePanel,
  renderHomePanelHtml,
  resetHomePanelForTests,
  saveExampleToLocalFolder,
} from "../src/home-panel.js";
import { MemoryFileSystemProvider } from "../src/services/virtual-fs-service.js";

describe("ModelScript Home Page & Example Workspace Launcher", () => {
  beforeEach(() => {
    resetHomePanelForTests();
  });

  afterEach(() => {
    resetHomePanelForTests();
  });

  it("builds home catalog data from the bundled template catalog", () => {
    const catalog = buildHomeCatalogData();
    assert.ok(catalog.groups.length > 0, "Expected language groups");
    assert.ok(catalog.languages.length > 0, "Expected language tiles");
    assert.ok(catalog.examples.length > 0, "Expected example workspace cards");

    const bouncingBall = catalog.examples.find((ex) => ex.id === "bouncing-ball");
    assert.ok(bouncingBall, "Expected bouncing-ball example in catalog");
    assert.ok(bouncingBall.primaryFile.length > 0, "Expected non-empty primaryFile");
    assert.ok(bouncingBall.fileCount >= 1, "Expected at least 1 file in bouncing-ball example");
  });

  it("renders strict CSP-compliant HTML with zero inline handlers and both action buttons", () => {
    const catalog = buildHomeCatalogData();
    const html = renderHomePanelHtml({
      nonce: "homenonce123",
      cspSource: "vscode-webview://unit-test",
      catalog,
      showOnStartup: "emptyWorkspace",
    });

    assert.ok(html.includes("script-src 'nonce-homenonce123'"), "Expected strict nonce CSP policy");
    const htmlWithoutScripts = html.replace(/<script\b[\s\S]*?<\/script>/gi, "");
    assert.ok(
      !/<[^>]+?\son[a-z]+\s*=/i.test(htmlWithoutScripts),
      "Webview HTML markup must not contain inline on*= event attributes",
    );
    assert.ok(html.includes('data-action="openPlayground"'), "Expected Open Playground button");
    assert.ok(html.includes('data-action="saveLocalCopy"'), "Expected Save Local Copy button");
    assert.ok(html.includes("Open Playground"), "Expected Open Playground label");
    assert.ok(html.includes("Save Local Copy"), "Expected Save Local Copy label");
    assert.ok(html.includes("Bouncing Ball") || html.includes("bouncing-ball"));
  });

  it("registers home commands, reuses singleton panel, and handles webview messages", async () => {
    const registeredCommands = new Map<string, (...args: any[]) => any>();
    const executedCommands: Array<{ id: string; args: any[] }> = [];
    const createdPanels: Array<{ dispose: () => void; revealed: number }> = [];
    const configUpdates: Array<{ key: string; value: unknown; target: unknown }> = [];
    let receiveMessageHandler: ((msg: any) => Promise<void>) | undefined;

    const origCreatePanel = vscode.window.createWebviewPanel;
    const origExecute = vscode.commands.executeCommand;
    const origGetConfig = vscode.workspace.getConfiguration;
    const origShowOpenDialog = vscode.window.showOpenDialog;
    const origShowTextDoc = vscode.window.showTextDocument;
    const origOpenTextDoc = vscode.workspace.openTextDocument;
    const origUpdateFolders = (vscode.workspace as any).updateWorkspaceFolders;
    const origFolders = vscode.workspace.workspaceFolders;
    const origCreateDir = (vscode.workspace.fs as any).createDirectory;
    const origWriteFile = vscode.workspace.fs.writeFile;

    vscode.window.createWebviewPanel = (viewType: string, title: string) => {
      assert.equal(viewType, HOME_VIEW_TYPE);
      assert.equal(title, "ModelScript Home");
      let disposeListener: (() => void) | undefined;
      const panelRecord = {
        dispose: () => {
          disposeListener?.();
        },
        revealed: 0,
      };
      createdPanels.push(panelRecord);
      return {
        webview: {
          cspSource: "vscode-webview://test",
          asWebviewUri: (u: any) => u,
          postMessage: async () => true,
          onDidReceiveMessage: (listener: any) => {
            receiveMessageHandler = listener;
            return new vscode.Disposable(() => {});
          },
          html: "",
        },
        onDidDispose: (listener: () => void) => {
          disposeListener = listener;
          return new vscode.Disposable(() => {});
        },
        reveal: () => {
          panelRecord.revealed += 1;
        },
        dispose: () => {
          disposeListener?.();
        },
      } as any;
    };

    (vscode.commands as any).executeCommand = async (id: string, ...args: any[]) => {
      executedCommands.push({ id, args });
      return undefined;
    };
    (vscode.workspace as any).getConfiguration = (_section?: string) => ({
      get: <T>(_key: string, defaultValue?: T) => defaultValue,
      update: async (key: string, value: unknown, target?: unknown) => {
        configUpdates.push({ key, value, target });
      },
    });
    vscode.window.showOpenDialog = async () => [vscode.Uri.file("/tmp/local-examples")];
    (vscode.workspace.fs as any).createDirectory = async () => {};
    vscode.workspace.fs.writeFile = async () => {};
    (vscode.workspace as any).workspaceFolders = undefined;
    (vscode.workspace as any).updateWorkspaceFolders = () => true;
    (vscode.workspace as any).openTextDocument = async (uri: any) => ({ uri, getText: () => "" });
    (vscode.window as any).showTextDocument = async (doc: any) => ({ document: doc });

    try {
      const mockContext: any = {
        subscriptions: [],
        globalState: { get: () => false, update: async () => {} },
      };
      const memFs = new MemoryFileSystemProvider();

      const disposables = registerHomePanel(mockContext, memFs, (id, cb) => {
        registeredCommands.set(id, cb as any);
        return new vscode.Disposable(() => {});
      });
      assert.equal(disposables.length, 3);
      assert.ok(registeredCommands.has("modelscript.openHome"));
      assert.ok(registeredCommands.has("modelscript.openExamplePlayground"));
      assert.ok(registeredCommands.has("modelscript.saveExampleLocalCopy"));

      // First call creates the panel, second call reveals the existing singleton
      registeredCommands.get("modelscript.openHome")!();
      registeredCommands.get("modelscript.openHome")!();
      assert.equal(createdPanels.length, 1);
      assert.equal(createdPanels[0]!.revealed, 1);
      assert.ok(receiveMessageHandler, "Expected message handler to be attached");

      await receiveMessageHandler!({ type: "openModelHub" });
      await receiveMessageHandler!({ type: "openFolder" });
      await receiveMessageHandler!({ type: "setShowOnStartup", value: "firstTime" });
      await receiveMessageHandler!({ type: "saveLocalCopy", templateId: "bouncing-ball" });
      await receiveMessageHandler!({ type: "openPlayground", templateId: "bouncing-ball" });

      assert.ok(executedCommands.some((c) => c.id === "modelscript.openModel"));
      assert.ok(executedCommands.some((c) => c.id === "workbench.action.files.openFolder"));
      assert.ok(configUpdates.some((u) => u.key === HOME_SHOW_ON_STARTUP_CONFIG && u.value === "firstTime"));
      assert.ok(
        executedCommands.some(
          (c) => c.id === "vscode.openFolder" && String(c.args[0]?.path).endsWith("/bouncing-ball"),
        ),
      );
      assert.ok(
        memFs.readDirectory(vscode.Uri.from({ scheme: "memfs", path: "/bouncing-ball" })).length > 0,
        "Expected memFs to contain scaffolded bouncing-ball files",
      );
    } finally {
      for (const p of createdPanels) p.dispose();
      vscode.window.createWebviewPanel = origCreatePanel;
      vscode.commands.executeCommand = origExecute;
      vscode.workspace.getConfiguration = origGetConfig;
      vscode.window.showOpenDialog = origShowOpenDialog;
      vscode.window.showTextDocument = origShowTextDoc;
      vscode.workspace.openTextDocument = origOpenTextDoc;
      (vscode.workspace as any).updateWorkspaceFolders = origUpdateFolders;
      (vscode.workspace as any).workspaceFolders = origFolders;
      (vscode.workspace.fs as any).createDirectory = origCreateDir;
      vscode.workspace.fs.writeFile = origWriteFile;
    }
  });

  it("opens playground in-place when workspace is empty and falls back to vscode.openFolder when a folder is open", async () => {
    const executedCommands: Array<{ id: string; args: any[] }> = [];
    const shownDocs: string[] = [];
    const updatedCalls: any[] = [];

    const origExecute = vscode.commands.executeCommand;
    const origOpenTextDoc = vscode.workspace.openTextDocument;
    const origShowTextDoc = vscode.window.showTextDocument;
    const origFolders = vscode.workspace.workspaceFolders;
    const origUpdateFolders = (vscode.workspace as any).updateWorkspaceFolders;

    (vscode.commands as any).executeCommand = async (id: string, ...args: any[]) => {
      executedCommands.push({ id, args });
      return undefined;
    };
    (vscode.workspace as any).openTextDocument = async (uri: any) => ({ uri, getText: () => "" });
    (vscode.window as any).showTextDocument = async (doc: any) => {
      shownDocs.push(doc.uri.toString());
      return { document: doc };
    };

    try {
      const memFs = new MemoryFileSystemProvider();

      // Case 1: Empty workspace -> updateWorkspaceFolders + open primary file
      (vscode.workspace as any).workspaceFolders = undefined;
      (vscode.workspace as any).updateWorkspaceFolders = (start: number, deleteCount: number, ...toAdd: any[]) => {
        updatedCalls.push({ start, deleteCount, toAdd });
        return true;
      };
      await openExampleInPlayground("bouncing-ball", memFs);
      assert.equal(updatedCalls.length, 1);
      assert.equal(updatedCalls[0]!.toAdd[0]!.uri.scheme, "memfs");
      assert.equal(updatedCalls[0]!.toAdd[0]!.uri.path, "/bouncing-ball");
      assert.equal(shownDocs.length, 1);
      assert.ok(shownDocs[0]!.startsWith("memfs:/bouncing-ball/"));

      // Case 2: Existing folder open -> vscode.openFolder
      (vscode.workspace as any).workspaceFolders = [{ uri: vscode.Uri.file("/existing-project") }];
      await openExampleInPlayground("bouncing-ball", memFs);
      const openFolderCall = executedCommands.find((c) => c.id === "vscode.openFolder");
      assert.ok(openFolderCall, "Expected vscode.openFolder when a workspace folder is already open");
      assert.equal(openFolderCall.args[0]?.scheme, "memfs");
      assert.equal(openFolderCall.args[0]?.path, "/bouncing-ball");
    } finally {
      vscode.commands.executeCommand = origExecute;
      vscode.workspace.openTextDocument = origOpenTextDoc;
      vscode.window.showTextDocument = origShowTextDoc;
      (vscode.workspace as any).workspaceFolders = origFolders;
      (vscode.workspace as any).updateWorkspaceFolders = origUpdateFolders;
    }
  });

  it("scaffolds all template files to a chosen local directory and opens it", async () => {
    const createdDirs: string[] = [];
    const writtenFiles: Array<{ path: string; size: number }> = [];
    const executedCommands: Array<{ id: string; args: any[] }> = [];

    const origShowOpenDialog = vscode.window.showOpenDialog;
    const origCreateDir = (vscode.workspace.fs as any).createDirectory;
    const origWriteFile = vscode.workspace.fs.writeFile;
    const origExecute = vscode.commands.executeCommand;

    vscode.window.showOpenDialog = async () => [vscode.Uri.file("/workspace-parent")];
    (vscode.workspace.fs as any).createDirectory = async (uri: vscode.Uri) => {
      createdDirs.push(uri.path);
    };
    vscode.workspace.fs.writeFile = async (uri: vscode.Uri, content: Uint8Array) => {
      writtenFiles.push({ path: uri.path, size: content.byteLength });
    };
    (vscode.commands as any).executeCommand = async (id: string, ...args: any[]) => {
      executedCommands.push({ id, args });
      return undefined;
    };

    try {
      const target = await saveExampleToLocalFolder("bouncing-ball");
      assert.ok(target, "Expected target directory URI to be returned");
      assert.equal(target.path, "/workspace-parent/bouncing-ball");
      assert.ok(createdDirs.includes("/workspace-parent/bouncing-ball"));
      assert.ok(writtenFiles.length > 0, "Expected at least one written template file");
      assert.ok(writtenFiles.every((f) => f.path.startsWith("/workspace-parent/bouncing-ball/") && f.size > 0));
      assert.ok(
        executedCommands.some(
          (c) => c.id === "vscode.openFolder" && c.args[0]?.path === "/workspace-parent/bouncing-ball",
        ),
      );

      // Cancelled dialog returns undefined without writing
      vscode.window.showOpenDialog = async () => undefined;
      const cancelled = await saveExampleToLocalFolder("bouncing-ball");
      assert.equal(cancelled, undefined);
    } finally {
      vscode.window.showOpenDialog = origShowOpenDialog;
      (vscode.workspace.fs as any).createDirectory = origCreateDir;
      vscode.workspace.fs.writeFile = origWriteFile;
      vscode.commands.executeCommand = origExecute;
    }
  });

  it("auto-opens on startup according to emptyWorkspace, firstTime, and never settings", async () => {
    let panelCreates = 0;
    const panels: Array<{ dispose: () => void }> = [];
    let currentMode = "emptyWorkspace";
    const globalStore = new Map<string, unknown>();

    const origCreatePanel = vscode.window.createWebviewPanel;
    const origGetConfig = vscode.workspace.getConfiguration;
    const origFolders = vscode.workspace.workspaceFolders;

    vscode.window.createWebviewPanel = () => {
      panelCreates += 1;
      let disposeListener: (() => void) | undefined;
      const p = {
        webview: {
          cspSource: "vscode-webview://test",
          asWebviewUri: (u: any) => u,
          postMessage: async () => true,
          onDidReceiveMessage: () => new vscode.Disposable(() => {}),
          html: "",
        },
        onDidDispose: (cb: () => void) => {
          disposeListener = cb;
          return new vscode.Disposable(() => {});
        },
        reveal: () => {},
        dispose: () => disposeListener?.(),
      };
      panels.push(p);
      return p as any;
    };
    (vscode.workspace as any).getConfiguration = () => ({
      get: (key: string, defaultValue: unknown) => (key === HOME_SHOW_ON_STARTUP_CONFIG ? currentMode : defaultValue),
      update: async () => {},
    });

    const mockContext: any = {
      subscriptions: [],
      globalState: {
        get: (key: string, def: unknown) => (globalStore.has(key) ? globalStore.get(key) : def),
        update: async (key: string, val: unknown) => {
          globalStore.set(key, val);
        },
      },
    };

    try {
      // 1. emptyWorkspace + no folder -> opens
      currentMode = "emptyWorkspace";
      (vscode.workspace as any).workspaceFolders = undefined;
      assert.equal(await maybeShowHomeOnStartup(mockContext), true);
      assert.equal(panelCreates, 1);

      // Clean singleton before next case
      panels.forEach((p) => p.dispose());
      resetHomePanelForTests();

      // 2. emptyWorkspace + folder open -> does not open
      (vscode.workspace as any).workspaceFolders = [{ uri: vscode.Uri.file("/my-proj") }];
      assert.equal(await maybeShowHomeOnStartup(mockContext), false);
      assert.equal(panelCreates, 1);

      // 3. never + no folder -> does not open
      currentMode = "never";
      (vscode.workspace as any).workspaceFolders = undefined;
      assert.equal(await maybeShowHomeOnStartup(mockContext), false);
      assert.equal(panelCreates, 1);

      // 4. firstTime -> opens once, records globalState, skips second time
      currentMode = "firstTime";
      assert.equal(await maybeShowHomeOnStartup(mockContext), true);
      assert.equal(panelCreates, 2);
      assert.equal(globalStore.get(HOME_SEEN_STATE_KEY), true);

      panels.forEach((p) => p.dispose());
      resetHomePanelForTests();
      assert.equal(await maybeShowHomeOnStartup(mockContext), false);
      assert.equal(panelCreates, 2);
    } finally {
      panels.forEach((p) => p.dispose());
      vscode.window.createWebviewPanel = origCreatePanel;
      vscode.workspace.getConfiguration = origGetConfig;
      (vscode.workspace as any).workspaceFolders = origFolders;
    }
  });
});
