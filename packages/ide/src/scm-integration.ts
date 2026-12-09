// SPDX-License-Identifier: AGPL-3.0-or-later

import DOMPurify from "dompurify";
import * as vscode from "vscode";
import { LanguageClient } from "vscode-languageclient/browser";
import { isSupportedModelFile } from "./utils/file-utils.js";
import { getNonce } from "./utils/nonce.js";

export interface GitRepository {
  state: {
    indexChanges: { uri: vscode.Uri }[];
    onDidChange: vscode.Event<void>;
  };
  inputBox: { value: string };
  show(ref: string, path: string): Promise<string>;
}

export interface GitExtensionExports {
  getAPI(version: number): { repositories: GitRepository[] } | undefined;
}

export function wrapVisualDiffHtml(bodyHtml: string): string {
  const nonce = getNonce();
  const sanitizedBody =
    typeof DOMPurify.sanitize === "function"
      ? DOMPurify.sanitize(bodyHtml, {
          FORBID_TAGS: ["script", "iframe", "object", "embed", "meta"],
          FORBID_ATTR: ["onerror", "onload", "onclick", "onmouseover", "onfocus", "onblur"],
        })
      : (() => {
          const stripLoop = (input: string, re: RegExp): string => {
            let cur = input;
            let prev: string;
            do {
              prev = cur;
              cur = cur.replace(re, "");
            } while (cur !== prev);
            return cur;
          };
          let out = stripLoop(bodyHtml, /<script\b[^>]*>[\s\S]*?<\/script\b[^>]*>/gi);
          out = stripLoop(out, /<script\b[^>]*>/gi);
          out = stripLoop(out, /\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi);
          return out;
        })();
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';"></head><body>${sanitizedBody}</body></html>`;
}

export function registerScmIntegration(context: vscode.ExtensionContext, client: LanguageClient | undefined) {
  context.subscriptions.push(
    vscode.commands.registerCommand("modelscript.scm.generateCommitMessage", async () => {
      if (!client) {
        vscode.window.showErrorMessage("Language server is not running.");
        return;
      }

      // 1. Get VS Code Git extension API

      const gitExtension = vscode.extensions.getExtension<GitExtensionExports>("vscode.git")?.exports;
      if (!gitExtension) {
        vscode.window.showErrorMessage("Git extension is not available.");
        return;
      }

      const git = gitExtension.getAPI(1);
      if (!git || git.repositories.length === 0) {
        vscode.window.showErrorMessage("No Git repository found in the current workspace.");
        return;
      }

      const repository = git.repositories[0]!;

      // 2. Get staged changes
      // This is dependent on git extension API. Let's try to get working tree or index changes
      const changes = repository.state.indexChanges;
      if (!changes || changes.length === 0) {
        vscode.window.showInformationMessage("No staged changes to generate a commit message for.");
        return;
      }

      vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.SourceControl,
          title: "Generating Semantic Commit Message...",
        },
        async () => {
          try {
            const stagedDiffs = [];
            for (const change of changes) {
              const uri = change.uri;
              if (isSupportedModelFile(uri.fsPath)) {
                try {
                  // Use git show to get HEAD version
                  const oldText = await repository.show("HEAD", uri.fsPath);

                  // Read the current file on disk (or from document if open)
                  const newTextBytes = await vscode.workspace.fs.readFile(uri);
                  const newText = new TextDecoder().decode(newTextBytes);

                  stagedDiffs.push({
                    uri: uri.toString(),
                    oldText,
                    newText,
                  });
                } catch (e) {
                  console.error("Failed to get diff for", uri.fsPath, e);
                }
              }
            }

            if (stagedDiffs.length === 0) {
              vscode.window.showInformationMessage("No supported staged files for semantic diff.");
              return;
            }

            // 3. Request semantic commit message from the language server
            const result = await client.sendRequest<{ commitMessage: string }>("modelscript/generateCommitMessage", {
              changes: stagedDiffs,
            });

            if (result && result.commitMessage) {
              repository.inputBox.value = result.commitMessage;
            } else {
              vscode.window.showErrorMessage("Failed to generate a commit message.");
            }
          } catch (e) {
            vscode.window.showErrorMessage(`Error generating commit message: ${e}`);
          }
        },
      );
    }),
    vscode.commands.registerCommand("modelscript.scm.openVisualDiff", async (resourceUri?: vscode.Uri) => {
      let uri = resourceUri;
      if (!uri) {
        uri = vscode.window.activeTextEditor?.document.uri;
      }
      if (!uri || !isSupportedModelFile(uri.fsPath)) {
        vscode.window.showErrorMessage(
          "Please open or select a supported ModelScript file (.sysml, .mo) to diff visually.",
        );
        return;
      }

      const gitExtension = vscode.extensions.getExtension<GitExtensionExports>("vscode.git")?.exports;
      if (!gitExtension) {
        vscode.window.showErrorMessage("Git extension is not available.");
        return;
      }

      const git = gitExtension.getAPI(1);
      if (!git || git.repositories.length === 0) {
        vscode.window.showErrorMessage("No Git repository found in the current workspace.");
        return;
      }

      const repository = git.repositories[0]!;

      try {
        const oldText = await repository.show("HEAD", uri.fsPath);
        const newTextBytes = await vscode.workspace.fs.readFile(uri);
        const newText = new TextDecoder().decode(newTextBytes);

        if (!oldText || !newText) {
          vscode.window.showInformationMessage("No revisions found to diff.");
          return;
        }

        const panel = vscode.window.createWebviewPanel(
          "modelscript.visualDiff",
          `Visual Diff: ${uri.path.split("/").pop()}`,
          vscode.ViewColumn.Beside,
          {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: [],
          },
        );

        const wrapCsp = wrapVisualDiffHtml;

        if (!client) {
          panel.webview.html = wrapCsp("<h3>Language client not running.</h3>");
          return;
        }

        vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Computing Visual Model Diff...",
          },
          async () => {
            try {
              const res = await client.sendRequest<{ html: string }>("modelscript/diagram.getVisualDiff", {
                uri: uri.toString(),
                oldText,
                newText,
              });

              if (res && res.html) {
                const hasHeadCsp =
                  /^<!DOCTYPE\s+html>[\s\S]*?<head\b[^>]*>[\s\S]*?<meta\s+http-equiv=["']Content-Security-Policy["']/i.test(
                    res.html.trim(),
                  );
                panel.webview.html = hasHeadCsp ? res.html : wrapCsp(res.html);
              } else {
                panel.webview.html = wrapCsp("<h3>Could not generate visual diff for this model revision.</h3>");
              }
            } catch (err) {
              const safeErr = String(err).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
              panel.webview.html = wrapCsp(`<h3>Error computing visual diff: ${safeErr}</h3>`);
            }
          },
        );
      } catch (err) {
        vscode.window.showErrorMessage(`Failed to open visual diff: ${err}`);
      }
    }),
  );
}
