// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/browser";
import { CosimViewProvider } from "../src/cosim-panel.js";
import { SemanticDiffPanel } from "../src/semantic-diff-panel.js";
import { TelecomAasPanel } from "../src/telecom-aas-panel.js";

const EXTENSION_URI = vscode.Uri.file("/workspace/ext");

type MessageListener = (msg: Record<string, unknown>) => unknown;

function patchProp<T extends object, K extends keyof T>(obj: T, key: K, value: unknown): () => void {
  const prev = obj[key];
  (obj as Record<keyof T, unknown>)[key] = value;
  return () => {
    (obj as Record<keyof T, unknown>)[key] = prev;
  };
}

function createMockDoc(uriStr: string, languageId: string, text: string): vscode.TextDocument {
  const uri = vscode.Uri.parse(uriStr);
  const lines = text.split("\n");
  return {
    uri,
    languageId,
    fileName: uri.path,
    lineCount: lines.length,
    getText: () => text,
    lineAt: (line: number) => ({
      range: new vscode.Range(line, 0, line, (lines[line] ?? "").length),
    }),
    positionAt: (offset: number) => {
      const before = text.slice(0, offset);
      const split = before.split("\n");
      return new vscode.Position(split.length - 1, split[split.length - 1]!.length);
    },
  } as unknown as vscode.TextDocument;
}

interface CapturedWebviewHarness {
  postedMessages: Array<Record<string, unknown>>;
  html: string;
  revealCount: number;
  emitMessage: (msg: Record<string, unknown>) => Promise<void>;
  panel: vscode.WebviewPanel;
}

function createCapturingPanelFactory(captureOut: CapturedWebviewHarness[]): () => void {
  return patchProp(vscode.window, "createWebviewPanel", (_viewType: string, _title: string) => {
    const listeners: MessageListener[] = [];
    const disposeListeners: Array<() => void> = [];
    const postedMessages: Array<Record<string, unknown>> = [];
    let htmlValue = "";

    const harness: CapturedWebviewHarness = {
      postedMessages,
      html: "",
      revealCount: 0,
      async emitMessage(msg: Record<string, unknown>) {
        for (const fn of [...listeners]) {
          await fn(msg);
        }
      },
      panel: undefined as unknown as vscode.WebviewPanel,
    };

    const webview = {
      cspSource: "vscode-webview://test-csp",
      asWebviewUri: (u: vscode.Uri) => u,
      postMessage: async (msg: Record<string, unknown>) => {
        postedMessages.push(msg);
        return true;
      },
      onDidReceiveMessage: (listener: MessageListener) => {
        listeners.push(listener);
        return new vscode.Disposable(() => {
          const idx = listeners.indexOf(listener);
          if (idx >= 0) listeners.splice(idx, 1);
        });
      },
      get html() {
        return htmlValue;
      },
      set html(val: string) {
        htmlValue = val;
        harness.html = val;
      },
    };

    const panel = {
      webview,
      title: _title,
      reveal: () => {
        harness.revealCount++;
      },
      onDidDispose: (cb: () => void) => {
        disposeListeners.push(cb);
        return new vscode.Disposable(() => {
          const idx = disposeListeners.indexOf(cb);
          if (idx >= 0) disposeListeners.splice(idx, 1);
        });
      },
      dispose: () => {
        while (disposeListeners.length > 0) {
          disposeListeners.pop()?.();
        }
      },
    } as unknown as vscode.WebviewPanel;

    harness.panel = panel;
    captureOut.push(harness);
    return panel;
  });
}

function createMockWebviewView() {
  const postedMessages: Array<Record<string, unknown>> = [];
  const listeners: MessageListener[] = [];
  const disposeListeners: Array<() => void> = [];

  const view = {
    visible: false,
    webview: {
      cspSource: "vscode-webview://cosim-test",
      options: {},
      html: "",
      asWebviewUri: (uri: vscode.Uri) => uri,
      postMessage: async (msg: Record<string, unknown>) => {
        postedMessages.push(msg);
        return true;
      },
      onDidReceiveMessage: (listener: MessageListener) => {
        listeners.push(listener);
        return new vscode.Disposable(() => {
          const idx = listeners.indexOf(listener);
          if (idx >= 0) listeners.splice(idx, 1);
        });
      },
    },
    onDidDispose: (cb: () => void) => {
      disposeListeners.push(cb);
      return new vscode.Disposable(() => {
        const idx = disposeListeners.indexOf(cb);
        if (idx >= 0) disposeListeners.splice(idx, 1);
      });
    },
    onDidChangeVisibility: () => new vscode.Disposable(() => undefined),
  } as unknown as vscode.WebviewView;

  return {
    view,
    postedMessages,
    emitMessage: async (msg: Record<string, unknown>) => {
      for (const listener of [...listeners]) {
        await listener(msg);
      }
    },
    disposeView: () => {
      for (const listener of [...disposeListeners]) {
        listener();
      }
    },
  };
}

function assertStrictCspAndScript(html: string, expectedScript: string, label: string): void {
  assert.ok(html.includes('http-equiv="Content-Security-Policy"'), `${label}: missing CSP meta tag`);
  const cspMatch = html.match(/script-src\s+'nonce-([A-Za-z0-9]+)'/);
  assert.ok(cspMatch?.[1], `${label}: missing script-src nonce`);
  const nonce = cspMatch[1];
  const scriptTags = html.match(/<script\b[^>]*>/gi) ?? [];
  assert.ok(scriptTags.length > 0, `${label}: expected at least one script tag`);
  for (const tag of scriptTags) {
    assert.ok(tag.includes(`nonce="${nonce}"`), `${label}: script tag missing matching nonce`);
  }
  assert.ok(html.includes(expectedScript), `${label}: HTML should load ${expectedScript}`);
}

describe("VS Code Feature Parity Phase 2", () => {
  it("supports TelecomAasPanel lifecycle, strict CSP nonce, and syncDocument", async () => {
    assert.equal(TelecomAasPanel.viewType, "modelscript.telecomAasViewer");

    const fiberDoc = createMockDoc(
      "memfs:/workspace/trunk.fiber",
      "fiber",
      JSON.stringify({
        inCableName: "North-12F",
        outCableName: "East-12F",
        splices: [{ inStrand: 1, outStrand: 1, lossDb: 0.04 }],
      }),
    );

    const activeEditorListeners: Array<(e: vscode.TextEditor | undefined) => void> = [];
    const docChangeListeners: Array<(e: vscode.TextDocumentChangeEvent) => void> = [];
    const captured: CapturedWebviewHarness[] = [];

    const restorers = [
      createCapturingPanelFactory(captured),
      patchProp(vscode.window, "activeTextEditor", { document: fiberDoc }),
      patchProp(vscode.workspace, "textDocuments", [fiberDoc]),
      patchProp(vscode.window, "onDidChangeActiveTextEditor", (cb: (e: vscode.TextEditor | undefined) => void) => {
        activeEditorListeners.push(cb);
        return new vscode.Disposable(() => {});
      }),
      patchProp(vscode.workspace, "onDidChangeTextDocument", (cb: (e: vscode.TextDocumentChangeEvent) => void) => {
        docChangeListeners.push(cb);
        return new vscode.Disposable(() => {});
      }),
    ];

    try {
      TelecomAasPanel.createOrShow(EXTENSION_URI, undefined, fiberDoc);
      assert.ok(TelecomAasPanel.currentPanel, "TelecomAasPanel.currentPanel should be set");
      const harness = captured[0]!;
      assertStrictCspAndScript(harness.html, "telecom-aas-webview.js", "TelecomAasPanel");

      // Singleton reuse reveals existing panel
      TelecomAasPanel.createOrShow(EXTENSION_URI, undefined, fiberDoc);
      assert.equal(harness.revealCount, 1);

      // Ready triggers syncDocument
      harness.postedMessages.length = 0;
      await harness.emitMessage({ type: "ready" });
      const syncMsg = harness.postedMessages.find((m) => m["type"] === "syncDocument");
      assert.ok(syncMsg, "ready should post syncDocument");
      const syncData = syncMsg["data"] as Record<string, unknown>;
      assert.equal(syncData["documentUri"], fiberDoc.uri.toString());
      assert.equal(syncData["activeFileName"], "trunk.fiber");
      assert.equal(syncData["code"], fiberDoc.getText());

      // Document change triggers re-sync
      harness.postedMessages.length = 0;
      for (const listener of docChangeListeners) {
        listener({ document: fiberDoc, contentChanges: [], reason: undefined });
      }
      await new Promise((r) => setTimeout(r, 0));
      assert.ok(harness.postedMessages.some((m) => m["type"] === "syncDocument"));

      // Active editor switch updates document
      const aasDoc = createMockDoc("memfs:/workspace/motor.aas", "json", '{"submodels":[]}');
      harness.postedMessages.length = 0;
      for (const listener of activeEditorListeners) {
        listener({ document: aasDoc } as unknown as vscode.TextEditor);
      }
      await new Promise((r) => setTimeout(r, 0));
      const switchedSync = harness.postedMessages.find((m) => m["type"] === "syncDocument");
      assert.equal((switchedSync?.["data"] as Record<string, unknown>)?.["documentUri"], aasDoc.uri.toString());

      TelecomAasPanel.currentPanel.dispose();
      assert.equal(TelecomAasPanel.currentPanel, undefined);
    } finally {
      for (const restore of restorers) restore();
    }
  });

  it("supports SemanticDiffPanel lifecycle, strict CSP nonce, syncDocument, and getSemanticDiff LSP bridge", async () => {
    assert.equal(SemanticDiffPanel.viewType, "modelscript.semanticDiffStudio");

    const modelDoc = createMockDoc(
      "memfs:/workspace/Thermal.mo",
      "modelica",
      "model Thermal\n  parameter Real R = 95;\n  Real T;\nequation\n  der(T) = -T / R;\nend Thermal;",
    );

    const lspCalls: Array<{ method: string; params: unknown }> = [];
    const mockClient = {
      sendRequest: async (method: string, params: unknown) => {
        lspCalls.push({ method, params });
        if (method === "modelscript/getSemanticDiff") {
          return {
            diffs: [
              {
                action: "update",
                description: "Parameter R changed from 100 to 95",
                kind: "parameter",
                oldRange: { startLine: 1, startCharacter: 2, endLine: 1, endCharacter: 23 },
                newRange: { startLine: 1, startCharacter: 2, endLine: 1, endCharacter: 22 },
              },
            ],
          };
        }
        return {};
      },
      sendNotification: async () => {},
    } as unknown as LanguageClient;

    const captured: CapturedWebviewHarness[] = [];
    const restorers = [
      createCapturingPanelFactory(captured),
      patchProp(vscode.window, "activeTextEditor", { document: modelDoc }),
      patchProp(vscode.workspace, "textDocuments", [modelDoc]),
    ];

    try {
      SemanticDiffPanel.createOrShow(EXTENSION_URI, mockClient, modelDoc);
      assert.ok(SemanticDiffPanel.currentPanel, "SemanticDiffPanel.currentPanel should be set");
      const harness = captured[0]!;
      assertStrictCspAndScript(harness.html, "semantic-diff-webview.js", "SemanticDiffPanel");

      // Ready posts syncDocument
      harness.postedMessages.length = 0;
      await harness.emitMessage({ type: "ready" });
      await new Promise((r) => setTimeout(r, 0));
      const syncMsg = harness.postedMessages.find((m) => m["type"] === "syncDocument");
      assert.ok(syncMsg, "ready should post syncDocument");
      const syncData = syncMsg["data"] as Record<string, unknown>;
      assert.equal(syncData["documentUri"], modelDoc.uri.toString());
      assert.equal(syncData["code"], modelDoc.getText());

      // Bridge forwards modelscript/getSemanticDiff requests and returns diffs
      harness.postedMessages.length = 0;
      await harness.emitMessage({
        type: "requestLsp",
        requestId: "diff-req-1",
        method: "modelscript/getSemanticDiff",
        params: {
          uri: modelDoc.uri.toString(),
          oldText: "model Thermal\n  parameter Real R = 100;\nend Thermal;",
          newText: modelDoc.getText(),
        },
      });
      assert.equal(lspCalls.length, 1);
      assert.equal(lspCalls[0]?.method, "modelscript/getSemanticDiff");
      const lspResp = harness.postedMessages.find(
        (m) => m["type"] === "lspResponse" && m["requestId"] === "diff-req-1",
      );
      assert.ok(lspResp, "should post lspResponse for modelscript/getSemanticDiff");
      const result = lspResp["result"] as { diffs: Array<{ action: string; description: string }> };
      assert.equal(result.diffs.length, 1);
      assert.equal(result.diffs[0]?.action, "update");

      SemanticDiffPanel.currentPanel.dispose();
      assert.equal(SemanticDiffPanel.currentPanel, undefined);
    } finally {
      for (const restore of restorers) restore();
    }
  });

  it("falls back to Co-Sim API when LSP publishParticipant fails or returns ok:false without stub warning", async () => {
    const modelDoc = createMockDoc(
      "memfs:/workspace/Pump.mo",
      "modelica",
      "model Pump\n  Real q;\nequation\n  q = 1.0;\nend Pump;",
    );

    const fetchCalls: Array<{ url: string; init?: RequestInit | undefined }> = [];
    const infoMessages: string[] = [];
    const warningMessages: string[] = [];
    const errorMessages: string[] = [];

    const failingClient = {
      sendRequest: async (method: string) => {
        if (method === "modelscript/publishParticipant") {
          throw new Error("Method not supported");
        }
        return {};
      },
    } as unknown as LanguageClient;

    const restorers = [
      patchProp(vscode.window, "activeTextEditor", { document: modelDoc }),
      patchProp(vscode.window, "showInformationMessage", async (msg: string) => {
        infoMessages.push(msg);
        return undefined;
      }),
      patchProp(vscode.window, "showWarningMessage", async (msg: string) => {
        warningMessages.push(msg);
        return undefined;
      }),
      patchProp(vscode.window, "showErrorMessage", async (msg: string) => {
        errorMessages.push(msg);
        return undefined;
      }),
      patchProp(vscode.workspace, "getConfiguration", () => ({
        get: <T = unknown>(key: string, defaultValue?: T) =>
          (key === "apiUrl" ? "https://cosim.example.test" : defaultValue) as T,
        inspect: () => ({ globalValue: undefined, workspaceValue: undefined, workspaceFolderValue: undefined }),
        has: () => true,
        update: async () => {},
      })),
      patchProp(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = String(url);
        fetchCalls.push({ url: urlStr, init });
        if (init?.method === "POST" && urlStr.endsWith("/participants")) {
          return new Response(JSON.stringify({ ok: true, participantId: "part-api-42" }), {
            status: 201,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            participants: [{ id: "part-api-42", modelName: "Pump", type: "modelica", variables: 1 }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    ];

    const provider = new CosimViewProvider(EXTENSION_URI, failingClient);
    const mockView = createMockWebviewView();

    try {
      provider.resolveWebviewView(
        mockView.view,
        {} as vscode.WebviewViewResolveContext,
        new vscode.CancellationTokenSource().token,
      );

      // Case 1: LSP throws -> falls back to POST /api/v1/cosim/sessions/:id/participants
      await mockView.emitMessage({ type: "publishModel", sessionId: "sess-1" });

      assert.ok(
        !warningMessages.some((w) => w.includes("LSP publish not supported yet")),
        "must never show stub LSP warning",
      );
      assert.equal(errorMessages.length, 0);
      assert.ok(infoMessages.some((m) => m.includes("part-api-42")));

      const postCall = fetchCalls.find((c) => c.init?.method === "POST");
      assert.ok(postCall, "expected POST participant registration call");
      assert.equal(postCall.url, "https://cosim.example.test/api/v1/cosim/sessions/sess-1/participants");
      const sentBody = JSON.parse(String(postCall.init?.body)) as Record<string, unknown>;
      assert.equal(sentBody["uri"], modelDoc.uri.toString());
      assert.equal(sentBody["name"], "Pump");
      assert.equal(sentBody["language"], "modelica");
      assert.equal(sentBody["source"], modelDoc.getText());

      const participantListMsg = mockView.postedMessages.find((m) => m["type"] === "participantList");
      assert.ok(participantListMsg, "must refresh fetchSessionParticipants after fallback publish");

      // Case 2: LSP returns ok: false + API fails -> actionable showErrorMessage, no stub warning
      const okFalseClient = {
        sendRequest: async () => ({ ok: false, error: "Unsupported language" }),
      } as unknown as LanguageClient;
      const provider2 = new CosimViewProvider(EXTENSION_URI, okFalseClient);
      const mockView2 = createMockWebviewView();
      provider2.resolveWebviewView(
        mockView2.view,
        {} as vscode.WebviewViewResolveContext,
        new vscode.CancellationTokenSource().token,
      );

      const restoreFetchErr = patchProp(globalThis, "fetch", async () => {
        throw new Error("ECONNREFUSED");
      });
      try {
        await mockView2.emitMessage({ type: "publishModel", sessionId: "sess-2" });
        assert.ok(
          !warningMessages.some((w) => w.includes("LSP publish not supported yet")),
          "must never show stub warning on API error",
        );
        assert.ok(
          errorMessages.some((e) => e.includes("ECONNREFUSED") && e.includes("Pump")),
          "must show actionable error message when API fallback fails",
        );
      } finally {
        restoreFetchErr();
        provider2.dispose();
      }

      // Case 3: Local mode fallback via publishParticipant when LSP fails
      await mockView.emitMessage({ type: "enableLocal" });
      await provider.publishParticipant("local-sess");
      // Local engine creates a local session only if present, or localPublishModel posts error/enrolls;
      // verify no stub warning was emitted
      assert.ok(!warningMessages.some((w) => w.includes("LSP publish not supported yet")));
    } finally {
      provider.dispose();
      for (const restore of restorers) restore();
    }
  });
});
