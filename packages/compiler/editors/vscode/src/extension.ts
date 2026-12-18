// SPDX-License-Identifier: AGPL-3.0-or-later
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  LanguageClient,
  TransportKind,
  type DocumentFilter,
  type LanguageClientOptions,
  type ServerOptions,
} from "vscode-languageclient/node";

let client: LanguageClient | undefined;
let outputChannel: vscode.OutputChannel | undefined;
let serverWatchers: fs.FSWatcher[] = [];
let restartTimer: NodeJS.Timeout | undefined;

const POLYGLOT_PATTERNS = ["**/*.mo", "**/*.sysml", "**/*.kerml", "**/*.raw", "**/*.dyr", "**/*.pscx"];

function resolveExtensionRealPath(context: vscode.ExtensionContext): string {
  try {
    return fs.realpathSync(context.extensionPath);
  } catch {
    return context.extensionPath;
  }
}

function resolveServerScript(context: vscode.ExtensionContext): string | undefined {
  const config = vscode.workspace.getConfiguration("modelscript");
  const configuredPath = config.get<string>("lsp.serverPath", "").trim();
  const realExtPath = resolveExtensionRealPath(context);
  const candidates = [
    configuredPath,
    path.join(realExtPath, "server", "host", "lsp-stdio.mjs"),
    path.resolve(realExtPath, "..", "..", "host", "lsp-stdio.mjs"),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function buildDocumentSelector(includePolyglot: boolean): DocumentFilter[] {
  const selector: DocumentFilter[] = [
    { scheme: "file", language: "modelscript" },
    { scheme: "untitled", language: "modelscript" },
  ];
  if (includePolyglot) {
    for (const pattern of POLYGLOT_PATTERNS) {
      selector.push({ scheme: "file", pattern });
    }
  }
  return selector;
}

async function startClient(context: vscode.ExtensionContext): Promise<void> {
  const config = vscode.workspace.getConfiguration("modelscript");
  if (!config.get<boolean>("lsp.enable", true)) {
    return;
  }

  const serverScript = resolveServerScript(context);
  if (!serverScript) {
    const msg =
      "ModelScript LSP server not found. Set `modelscript.lsp.serverPath` or run `npm run package` in `packages/compiler/editors/vscode`.";
    outputChannel?.appendLine(`[error] ${msg}`);
    void vscode.window.showErrorMessage(msg);
    return;
  }

  const nodePath = config.get<string>("lsp.nodePath", "node").trim() || "node";
  const cacheFile = config.get<string>("lsp.cacheFile", "").trim();
  const includePolyglot = config.get<boolean>("lsp.polyglot", true);

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (cacheFile) {
    env.MSX_LSP_CACHE = cacheFile;
  }

  const workspaceCwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const serverOptions: ServerOptions = {
    command: nodePath,
    args: [serverScript],
    transport: TransportKind.stdio,
    options: {
      env,
      ...(workspaceCwd ? { cwd: workspaceCwd } : {}),
    },
  };

  const clientOptions: LanguageClientOptions = {
    documentSelector: buildDocumentSelector(includePolyglot),
    outputChannel,
    synchronize: {
      fileEvents: vscode.workspace.createFileSystemWatcher("**/*.ms"),
    },
  };

  outputChannel?.appendLine(`[info] Starting ModelScript LSP: ${nodePath} ${serverScript}`);
  client = new LanguageClient("modelscript", "ModelScript Language Server", serverOptions, clientOptions);
  await client.start();
  watchServerArtifacts(context, serverScript);
}

function clearServerWatchers(): void {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = undefined;
  }
  for (const w of serverWatchers) {
    w.close();
  }
  serverWatchers = [];
}

function watchServerArtifacts(context: vscode.ExtensionContext, serverScript: string): void {
  clearServerWatchers();
  const pkgRoot = path.resolve(path.dirname(serverScript), "..");
  const targets = [
    serverScript,
    path.join(pkgRoot, "dist", "msx-lsp-tblb.wasm"),
    path.join(pkgRoot, "dist", "msx-lsp.wasm"),
  ];
  for (const target of targets) {
    if (!fs.existsSync(target)) continue;
    try {
      const watcher = fs.watch(target, () => {
        if (restartTimer) clearTimeout(restartTimer);
        restartTimer = setTimeout(async () => {
          outputChannel?.appendLine(
            `[info] Detected rebuild of ${path.basename(target)}; restarting ModelScript LSP...`,
          );
          await stopClient();
          await startClient(context);
        }, 600);
      });
      serverWatchers.push(watcher);
    } catch {
      // Ignore watch errors on unsupported filesystems
    }
  }
}

async function stopClient(): Promise<void> {
  clearServerWatchers();
  if (!client) {
    return;
  }
  const active = client;
  client = undefined;
  await active.stop();
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  outputChannel = vscode.window.createOutputChannel("ModelScript Language Server");
  context.subscriptions.push(outputChannel);

  context.subscriptions.push(
    vscode.commands.registerCommand("modelscript.restartServer", async () => {
      outputChannel?.appendLine("[info] Restarting ModelScript Language Server...");
      await stopClient();
      await startClient(context);
    }),
    vscode.commands.registerCommand("modelscript.showServerOutput", () => {
      outputChannel?.show(true);
    }),
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (event.affectsConfiguration("modelscript.lsp")) {
        await stopClient();
        await startClient(context);
      }
    }),
  );

  await startClient(context);
}

export async function deactivate(): Promise<void> {
  await stopClient();
}
