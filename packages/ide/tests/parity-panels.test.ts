// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/browser";
import { PARITY_PANEL_COMMANDS, registerParityPanels } from "../src/controllers/parity-panels-controller.js";
import { DigitalWaveformPanel } from "../src/digital-waveform-panel.js";
import { EdaTapeoutPanel } from "../src/eda-tapeout-panel.js";
import { IconEditorPanel } from "../src/icon-editor-panel.js";
import { ParameterSlidersPanel } from "../src/parameter-sliders-panel.js";
import { RlvrSandboxPanel } from "../src/rlvr-sandbox-panel.js";
import { ZonotopeReachabilityPanel } from "../src/zonotope-reachability-panel.js";

const EXTENSION_URI = vscode.Uri.file("/workspace/ext");

type CommandHandler = (...args: unknown[]) => unknown;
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

describe("VS Code Feature Parity Panels & Controller", () => {
  it("exports PARITY_PANEL_COMMANDS with all 8 command definitions", () => {
    const ids = PARITY_PANEL_COMMANDS.map((c) => c.command);
    assert.deepEqual(ids, [
      "modelscript.openEdaTapeout",
      "modelscript.openDigitalWaveforms",
      "modelscript.openParameterSliders",
      "modelscript.openIconEditor",
      "modelscript.openZonotopeReachability",
      "modelscript.openRlvrSandbox",
      "modelscript.openTelecomAasViewer",
      "modelscript.openSemanticDiffStudio",
    ]);
    for (const cmd of PARITY_PANEL_COMMANDS) {
      assert.equal(cmd.category, "ModelScript");
      assert.ok(cmd.title.length > 0);
    }
    const edaCmd = PARITY_PANEL_COMMANDS.find((c) => c.command === "modelscript.openEdaTapeout");
    assert.ok(edaCmd?.when?.includes("verilog"));
    const iconCmd = PARITY_PANEL_COMMANDS.find((c) => c.command === "modelscript.openIconEditor");
    assert.ok(iconCmd?.when?.includes("modelica"));
  });

  it("registers all 8 commands via registerParityPanels and opens singleton panels", () => {
    const handlers = new Map<string, CommandHandler>();
    const captured: CapturedWebviewHarness[] = [];
    const restorers = [
      patchProp(vscode.commands, "registerCommand", (id: string, cb: CommandHandler) => {
        handlers.set(id, cb);
        return new vscode.Disposable(() => {
          handlers.delete(id);
        });
      }),
      createCapturingPanelFactory(captured),
    ];

    try {
      const ctx = { extensionUri: EXTENSION_URI, subscriptions: [] } as unknown as vscode.ExtensionContext;
      const disposables = registerParityPanels(ctx, undefined);
      assert.equal(disposables.length, 8);
      for (const cmd of PARITY_PANEL_COMMANDS) {
        assert.ok(handlers.has(cmd.command), `Command '${cmd.command}' should be registered`);
      }

      handlers.get("modelscript.openEdaTapeout")?.();
      assert.ok(EdaTapeoutPanel.currentPanel);
      EdaTapeoutPanel.currentPanel.dispose();
      assert.equal(EdaTapeoutPanel.currentPanel, undefined);

      handlers.get("modelscript.openDigitalWaveforms")?.();
      assert.ok(DigitalWaveformPanel.currentPanel);
      DigitalWaveformPanel.currentPanel.dispose();
      assert.equal(DigitalWaveformPanel.currentPanel, undefined);

      handlers.get("modelscript.openParameterSliders")?.();
      assert.ok(ParameterSlidersPanel.currentPanel);
      ParameterSlidersPanel.currentPanel.dispose();
      assert.equal(ParameterSlidersPanel.currentPanel, undefined);

      handlers.get("modelscript.openIconEditor")?.();
      assert.ok(IconEditorPanel.currentPanel);
      IconEditorPanel.currentPanel.dispose();
      assert.equal(IconEditorPanel.currentPanel, undefined);

      handlers.get("modelscript.openZonotopeReachability")?.();
      assert.ok(ZonotopeReachabilityPanel.currentPanel);
      ZonotopeReachabilityPanel.currentPanel.dispose();
      assert.equal(ZonotopeReachabilityPanel.currentPanel, undefined);

      handlers.get("modelscript.openRlvrSandbox")?.();
      assert.ok(RlvrSandboxPanel.currentPanel);
      RlvrSandboxPanel.currentPanel.dispose();
      assert.equal(RlvrSandboxPanel.currentPanel, undefined);

      for (const d of disposables) d.dispose();
      assert.equal(handlers.size, 0);
    } finally {
      for (const restore of restorers) restore();
    }
  });

  it("enforces strict CSP, singleton lifecycle, and ready/editor/text sync on all 6 panels", async () => {
    const activeDoc = createMockDoc(
      "memfs:/workspace/Controller.mo",
      "modelica",
      "model Controller\n  parameter Real kp = 0.5;\nend Controller;",
    );
    const siblingVerilog = createMockDoc(
      "memfs:/workspace/alu.v",
      "verilog",
      "module alu(input a, output y); assign y = a; endmodule",
    );
    const manifestDoc = createMockDoc("memfs:/workspace/modelscript.yaml", "yaml", "name: test-env\n");

    const activeEditorListeners: Array<(e: vscode.TextEditor | undefined) => void> = [];
    const docChangeListeners: Array<(e: vscode.TextDocumentChangeEvent) => void> = [];
    const captured: CapturedWebviewHarness[] = [];
    const appliedEdits: vscode.WorkspaceEdit[] = [];

    const mockClient = {
      sendRequest: async (method: string, params: unknown) => ({ method, params }),
      sendNotification: async () => {},
    } as unknown as LanguageClient;

    const restorers = [
      createCapturingPanelFactory(captured),
      patchProp(vscode.window, "activeTextEditor", { document: activeDoc }),
      patchProp(vscode.workspace, "textDocuments", [activeDoc, siblingVerilog, manifestDoc]),
      patchProp(vscode.window, "onDidChangeActiveTextEditor", (cb: (e: vscode.TextEditor | undefined) => void) => {
        activeEditorListeners.push(cb);
        return new vscode.Disposable(() => {});
      }),
      patchProp(vscode.workspace, "onDidChangeTextDocument", (cb: (e: vscode.TextDocumentChangeEvent) => void) => {
        docChangeListeners.push(cb);
        return new vscode.Disposable(() => {});
      }),
      patchProp(vscode.workspace, "applyEdit", async (edit: vscode.WorkspaceEdit) => {
        appliedEdits.push(edit);
        return true;
      }),
    ];

    const panelSpecs = [
      {
        name: "EdaTapeoutPanel",
        ctor: EdaTapeoutPanel,
        script: "eda-tapeout-webview.js",
        doc: siblingVerilog,
      },
      {
        name: "DigitalWaveformPanel",
        ctor: DigitalWaveformPanel,
        script: "digital-waveform-webview.js",
        doc: createMockDoc(
          "memfs:/workspace/sim.vcd",
          "vcd",
          "$timescale 1ns $end\n$var wire 1 ! clk $end\n$enddefinitions $end\n#0\n0!\n#5\n1!\n",
        ),
      },
      {
        name: "ParameterSlidersPanel",
        ctor: ParameterSlidersPanel,
        script: "parameter-sliders-webview.js",
        doc: activeDoc,
      },
      {
        name: "IconEditorPanel",
        ctor: IconEditorPanel,
        script: "icon-editor-webview.js",
        doc: activeDoc,
      },
      {
        name: "ZonotopeReachabilityPanel",
        ctor: ZonotopeReachabilityPanel,
        script: "zonotope-reachability-webview.js",
        doc: activeDoc,
      },
      {
        name: "RlvrSandboxPanel",
        ctor: RlvrSandboxPanel,
        script: "rlvr-sandbox-webview.js",
        doc: activeDoc,
      },
    ];

    try {
      for (let i = 0; i < panelSpecs.length; i++) {
        const spec = panelSpecs[i]!;
        spec.ctor.createOrShow(EXTENSION_URI, mockClient, spec.doc);
        assert.ok(spec.ctor.currentPanel, `${spec.name}: currentPanel should be set`);

        const harness = captured[i]!;
        assertStrictCspAndScript(harness.html, spec.script, spec.name);

        // Reuse singleton
        spec.ctor.createOrShow(EXTENSION_URI, mockClient, spec.doc);
        assert.equal(harness.revealCount, 1, `${spec.name}: second createOrShow should reveal existing panel`);

        // Ready handshake triggers syncDocument
        harness.postedMessages.length = 0;
        await harness.emitMessage({ type: "ready" });
        const syncMsg = harness.postedMessages.find((m) => m["type"] === "syncDocument");
        assert.ok(syncMsg, `${spec.name}: ready should post syncDocument`);
        const syncData = syncMsg["data"] as Record<string, unknown>;
        assert.equal(syncData["documentUri"], spec.doc.uri.toString());
        assert.equal(syncData["code"], spec.doc.getText());

        // Bridge RPC works
        await harness.emitMessage({
          type: "requestLsp",
          requestId: "req-1",
          method: "modelscript/ping",
          params: { ok: true },
        });
        const lspResp = harness.postedMessages.find((m) => m["type"] === "lspResponse" && m["requestId"] === "req-1");
        assert.ok(lspResp, `${spec.name}: should forward LSP responses through bridge`);

        // Document change triggers re-sync
        harness.postedMessages.length = 0;
        for (const listener of docChangeListeners) {
          listener({ document: spec.doc, contentChanges: [], reason: undefined });
        }
        await new Promise((r) => setTimeout(r, 0));
        assert.ok(
          harness.postedMessages.some((m) => m["type"] === "syncDocument"),
          `${spec.name}: text document change should trigger syncDocument`,
        );

        // Active editor change updates panel document
        const switchedDoc = createMockDoc("memfs:/workspace/Other.mo", "modelica", "model Other end Other;");
        harness.postedMessages.length = 0;
        for (const listener of activeEditorListeners) {
          listener({ document: switchedDoc } as unknown as vscode.TextEditor);
        }
        await new Promise((r) => setTimeout(r, 0));
        const switchedSync = harness.postedMessages.find((m) => m["type"] === "syncDocument");
        assert.equal(
          (switchedSync?.["data"] as Record<string, unknown> | undefined)?.["documentUri"],
          "memfs:/workspace/Other.mo",
          `${spec.name}: active editor switch should update synced documentUri`,
        );

        // applyEdit bridge writes back to active document
        const beforeEdits = appliedEdits.length;
        await harness.emitMessage({ type: "applyEdit", code: "model Updated end Updated;" });
        assert.equal(appliedEdits.length, beforeEdits + 1, `${spec.name}: applyEdit should update workspace document`);

        spec.ctor.currentPanel.dispose();
        assert.equal(spec.ctor.currentPanel, undefined, `${spec.name}: dispose must clear currentPanel`);
      }
    } finally {
      for (const restore of restorers) restore();
    }
  });
});
