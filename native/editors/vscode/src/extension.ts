// SPDX-License-Identifier: AGPL-3.0-or-later
import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { LanguageClient, LanguageClientOptions, ServerOptions } from "vscode-languageclient/node";

interface CompilerCommand {
  command: string;
  baseArgs: string[];
  label: string;
}

let client: LanguageClient | undefined;
let msFileWatcher: vscode.FileSystemWatcher | undefined;
let lspOutputChannel: vscode.OutputChannel | undefined;
let auditOutputChannel: vscode.OutputChannel | undefined;
let allocOutputChannel: vscode.OutputChannel | undefined;
let lintOutputChannel: vscode.OutputChannel | undefined;
let buildOutputChannel: vscode.OutputChannel | undefined;
let testTerminal: vscode.Terminal | undefined;

function getConfig(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration("modelscript");
}

function getWorkspaceRoot(): string | undefined {
  const activeUri = vscode.window.activeTextEditor?.document.uri;
  if (activeUri) {
    const folder = vscode.workspace.getWorkspaceFolder(activeUri);
    if (folder) {
      return folder.uri.fsPath;
    }
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function fileExists(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveConfiguredPath(rawPath: string, workspaceRoot?: string): string {
  let expanded = rawPath.trim();
  if (workspaceRoot) {
    expanded = expanded.replace(/\$\{workspaceFolder\}/g, workspaceRoot);
    if (!path.isAbsolute(expanded)) {
      expanded = path.resolve(workspaceRoot, expanded);
    }
  }
  return expanded;
}

function resolveCompilerCommand(workspaceRoot?: string): CompilerCommand | undefined {
  const configured = getConfig().get<string>("compilerPath", "").trim();
  if (configured.length > 0) {
    const resolved = resolveConfiguredPath(configured, workspaceRoot);
    return {
      command: resolved,
      baseArgs: [],
      label: resolved,
    };
  }

  if (workspaceRoot) {
    const nativeCandidates = [
      path.join(workspaceRoot, "native", "dist", "msc_native"),
      path.join(workspaceRoot, "dist", "msc_native"),
      path.join(workspaceRoot, "native", "packages", "compiler", "bin", "msc"),
    ];
    for (const candidate of nativeCandidates) {
      if (isExecutableFile(candidate)) {
        return {
          command: candidate,
          baseArgs: [],
          label: candidate,
        };
      }
    }

    const wasmRunner = path.join(workspaceRoot, "native", "tools", "host", "run-wasm.mjs");
    const wasmModule = path.join(workspaceRoot, "native", "dist", "msc.wasm");
    if (fileExists(wasmRunner) && fileExists(wasmModule)) {
      return {
        command: "node",
        baseArgs: [wasmRunner, wasmModule],
        label: `node ${wasmRunner} ${wasmModule}`,
      };
    }
  }

  return undefined;
}

function quoteShellArg(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function getActiveModelScriptFile(): string | undefined {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showWarningMessage("ModelScript: No active editor.");
    return undefined;
  }
  const doc = editor.document;
  if (doc.languageId !== "modelscript" && !doc.fileName.endsWith(".ms")) {
    void vscode.window.showWarningMessage("ModelScript: Active file is not a .ms file.");
    return undefined;
  }
  if (doc.isUntitled) {
    void vscode.window.showWarningMessage("ModelScript: Save the file before running this command.");
    return undefined;
  }
  return doc.fileName;
}

function getLspOutputChannel(): vscode.OutputChannel {
  if (!lspOutputChannel) {
    lspOutputChannel = vscode.window.createOutputChannel("ModelScript Language Server");
  }
  return lspOutputChannel;
}

function getAuditOutputChannel(): vscode.OutputChannel {
  if (!auditOutputChannel) {
    auditOutputChannel = vscode.window.createOutputChannel("ModelScript Safety Audit");
  }
  return auditOutputChannel;
}

function getAllocOutputChannel(): vscode.OutputChannel {
  if (!allocOutputChannel) {
    allocOutputChannel = vscode.window.createOutputChannel("ModelScript Allocation Stats");
  }
  return allocOutputChannel;
}

function getLintOutputChannel(): vscode.OutputChannel {
  if (!lintOutputChannel) {
    lintOutputChannel = vscode.window.createOutputChannel("ModelScript Lint Fix");
  }
  return lintOutputChannel;
}

function getBuildOutputChannel(): vscode.OutputChannel {
  if (!buildOutputChannel) {
    buildOutputChannel = vscode.window.createOutputChannel("ModelScript Build");
  }
  return buildOutputChannel;
}

function resolveBuildCommand(workspaceRoot?: string): CompilerCommand | undefined {
  if (workspaceRoot) {
    const launcher = path.join(workspaceRoot, "native", "packages", "compiler", "bin", "msc");
    if (isExecutableFile(launcher)) {
      return {
        command: launcher,
        baseArgs: ["build"],
        label: `${launcher} build`,
      };
    }
    const buildDriver = path.join(workspaceRoot, "native", "tools", "host", "msc-build.mjs");
    if (fileExists(buildDriver)) {
      return {
        command: "node",
        baseArgs: [buildDriver],
        label: `node ${buildDriver}`,
      };
    }
  }
  const compiler = resolveCompilerCommand(workspaceRoot);
  if (!compiler) {
    return undefined;
  }
  return {
    command: compiler.command,
    baseArgs: [...compiler.baseArgs, "build"],
    label: `${compiler.label} build`,
  };
}

function getMsFileWatcher(): vscode.FileSystemWatcher {
  if (!msFileWatcher) {
    msFileWatcher = vscode.workspace.createFileSystemWatcher("**/*.ms");
  }
  return msFileWatcher;
}

class ModelScriptDebugAdapterFactory implements vscode.DebugAdapterDescriptorFactory {
  createDebugAdapterDescriptor(_session: vscode.DebugSession): vscode.ProviderResult<vscode.DebugAdapterDescriptor> {
    const workspaceRoot = getWorkspaceRoot();
    const compiler = resolveCompilerCommand(workspaceRoot);
    if (!compiler) {
      void vscode.window.showErrorMessage(
        "ModelScript: Could not locate msc compiler for debugging (set modelscript.compilerPath or build native/dist/msc_native).",
      );
      return undefined;
    }
    const dapArgs = [...compiler.baseArgs, "--dap"];
    const options: vscode.DebugAdapterExecutableOptions = workspaceRoot ? { cwd: workspaceRoot } : {};
    return new vscode.DebugAdapterExecutable(compiler.command, dapArgs, options);
  }
}

async function startClient(): Promise<void> {
  const output = getLspOutputChannel();
  const workspaceRoot = getWorkspaceRoot();
  const compiler = resolveCompilerCommand(workspaceRoot);
  if (!compiler) {
    const message =
      "ModelScript: Could not locate msc compiler (set modelscript.compilerPath or build native/dist/msc_native).";
    output.appendLine(message);
    void vscode.window.showErrorMessage(message);
    return;
  }

  const serverOptions: ServerOptions = {
    command: compiler.command,
    args: [...compiler.baseArgs, "--lsp"],
    options: workspaceRoot ? { cwd: workspaceRoot } : undefined,
  };

  const config = getConfig();
  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: "file", language: "modelscript" },
      { scheme: "untitled", language: "modelscript" },
    ],
    outputChannel: output,
    synchronize: {
      configurationSection: "modelscript",
      fileEvents: getMsFileWatcher(),
    },
    initializationOptions: {
      inlayHints: {
        allocTiers: config.get<boolean>("inlayHints.allocTiers", true),
      },
      lint: {
        strict: config.get<boolean>("lint.strict", false),
      },
    },
  };

  output.appendLine(`Starting ModelScript LSP: ${compiler.label} --lsp`);
  const nextClient = new LanguageClient("modelscript", "ModelScript Language Server", serverOptions, clientOptions);
  client = nextClient;
  await nextClient.start();
}

async function stopClient(): Promise<void> {
  const current = client;
  client = undefined;
  if (current) {
    await current.stop();
  }
}

async function restartClient(): Promise<void> {
  const output = getLspOutputChannel();
  output.appendLine("Restarting ModelScript Language Server...");
  await stopClient();
  await startClient();
}

function runCheckCommand(title: string, extraFlags: string[], channel: vscode.OutputChannel): void {
  const filePath = getActiveModelScriptFile();
  if (!filePath) {
    return;
  }
  const workspaceRoot = getWorkspaceRoot();
  const compiler = resolveCompilerCommand(workspaceRoot);
  if (!compiler) {
    void vscode.window.showErrorMessage("ModelScript: Could not locate msc compiler (set modelscript.compilerPath).");
    return;
  }

  const args = [...compiler.baseArgs, "check"];
  if (getConfig().get<boolean>("lint.strict", false)) {
    args.push("--warn-strict");
  }
  args.push(...extraFlags, filePath);

  channel.clear();
  channel.appendLine(`=== ${title}: ${path.basename(filePath)} ===`);
  channel.appendLine(`> ${compiler.command} ${args.join(" ")}`);
  channel.appendLine("");
  channel.show(true);

  cp.execFile(
    compiler.command,
    args,
    { cwd: workspaceRoot ?? path.dirname(filePath), maxBuffer: 8 * 1024 * 1024 },
    (error, stdout, stderr) => {
      if (stdout.length > 0) {
        channel.append(stdout);
        if (!stdout.endsWith("\n")) {
          channel.appendLine("");
        }
      }
      if (stderr.length > 0) {
        channel.append(stderr);
        if (!stderr.endsWith("\n")) {
          channel.appendLine("");
        }
      }
      if (error) {
        const code = typeof error.code === "number" ? error.code : "unknown";
        channel.appendLine(`\n[exit ${code}] ${error.message}`);
      } else {
        channel.appendLine("\n[exit 0] Completed.");
      }
    },
  );
}

function runCurrentTest(): void {
  const filePath = getActiveModelScriptFile();
  if (!filePath) {
    return;
  }
  const workspaceRoot = getWorkspaceRoot();
  const compiler = resolveCompilerCommand(workspaceRoot);
  if (!compiler) {
    void vscode.window.showErrorMessage("ModelScript: Could not locate msc compiler (set modelscript.compilerPath).");
    return;
  }

  if (!testTerminal || testTerminal.exitStatus !== undefined) {
    testTerminal = vscode.window.createTerminal({
      name: "ModelScript Tests",
      cwd: workspaceRoot,
    });
  }
  const cmdParts = [compiler.command, ...compiler.baseArgs, "test", filePath];
  testTerminal.show(true);
  testTerminal.sendText(cmdParts.map(quoteShellArg).join(" "), true);
}

function runLintFixCommand(): void {
  const filePath = getActiveModelScriptFile();
  if (!filePath) {
    return;
  }
  const workspaceRoot = getWorkspaceRoot();
  const compiler = resolveCompilerCommand(workspaceRoot);
  if (!compiler) {
    void vscode.window.showErrorMessage("ModelScript: Could not locate msc compiler (set modelscript.compilerPath).");
    return;
  }
  const channel = getLintOutputChannel();
  const args = [...compiler.baseArgs, "lint", "--fix", filePath];
  channel.clear();
  channel.appendLine(`=== Lint Fix: ${path.basename(filePath)} ===`);
  channel.appendLine(`> ${compiler.command} ${args.join(" ")}`);
  channel.appendLine("");
  channel.show(true);

  cp.execFile(
    compiler.command,
    args,
    { cwd: workspaceRoot ?? path.dirname(filePath), maxBuffer: 8 * 1024 * 1024 },
    (error, stdout, stderr) => {
      if (stdout.length > 0) {
        channel.append(stdout);
        if (!stdout.endsWith("\n")) {
          channel.appendLine("");
        }
      }
      if (stderr.length > 0) {
        channel.append(stderr);
        if (!stderr.endsWith("\n")) {
          channel.appendLine("");
        }
      }
      if (error) {
        const code = typeof error.code === "number" ? error.code : "unknown";
        channel.appendLine(`\n[exit ${code}] ${error.message}`);
      } else {
        channel.appendLine("\n[exit 0] Lint fixes applied.");
      }
    },
  );
}

function runBuildCurrentFile(): void {
  const filePath = getActiveModelScriptFile();
  if (!filePath) {
    return;
  }
  const workspaceRoot = getWorkspaceRoot();
  const buildCmd = resolveBuildCommand(workspaceRoot);
  if (!buildCmd) {
    void vscode.window.showErrorMessage(
      "ModelScript: Could not locate msc compiler for build (set modelscript.compilerPath).",
    );
    return;
  }
  const channel = getBuildOutputChannel();
  const args = [...buildCmd.baseArgs, filePath];
  channel.clear();
  channel.appendLine(`=== Build: ${path.basename(filePath)} ===`);
  channel.appendLine(`> ${buildCmd.command} ${args.join(" ")}`);
  channel.appendLine("");
  channel.show(true);

  cp.execFile(
    buildCmd.command,
    args,
    { cwd: workspaceRoot ?? path.dirname(filePath), maxBuffer: 8 * 1024 * 1024 },
    (error, stdout, stderr) => {
      if (stdout.length > 0) {
        channel.append(stdout);
        if (!stdout.endsWith("\n")) {
          channel.appendLine("");
        }
      }
      if (stderr.length > 0) {
        channel.append(stderr);
        if (!stderr.endsWith("\n")) {
          channel.appendLine("");
        }
      }
      if (error) {
        const code = typeof error.code === "number" ? error.code : "unknown";
        channel.appendLine(`\n[exit ${code}] ${error.message}`);
      } else {
        channel.appendLine("\n[exit 0] Build completed.");
      }
    },
  );
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const watcher = getMsFileWatcher();
  context.subscriptions.push(
    watcher,
    vscode.debug.registerDebugAdapterDescriptorFactory("modelscript", new ModelScriptDebugAdapterFactory()),
    vscode.commands.registerCommand("modelscript.restartLsp", async () => {
      await restartClient();
    }),
    vscode.commands.registerCommand("modelscript.buildCurrentFile", () => {
      runBuildCurrentFile();
    }),
    vscode.commands.registerCommand("modelscript.runCurrentTest", () => {
      runCurrentTest();
    }),
    vscode.commands.registerCommand("modelscript.showSafetyAudit", () => {
      runCheckCommand("Safety Audit", ["--audit-safety"], getAuditOutputChannel());
    }),
    vscode.commands.registerCommand("modelscript.showAllocStats", () => {
      runCheckCommand("Allocation Stats", ["--alloc-stats"], getAllocOutputChannel());
    }),
    vscode.commands.registerCommand("modelscript.lintFix", () => {
      runLintFixCommand();
    }),
    vscode.window.onDidCloseTerminal((closed) => {
      if (closed === testTerminal) {
        testTerminal = undefined;
      }
    }),
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (event.affectsConfiguration("modelscript.compilerPath")) {
        await restartClient();
      }
    }),
    getLspOutputChannel(),
    getAuditOutputChannel(),
    getAllocOutputChannel(),
    getLintOutputChannel(),
    getBuildOutputChannel(),
  );

  await startClient();
}

export async function deactivate(): Promise<void> {
  await stopClient();
}
