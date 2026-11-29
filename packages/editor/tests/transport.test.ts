// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createHttpLspTransport,
  getCustomEditorLspTransport,
  setActiveEditorLspTransport,
  type EditorLspTransport,
} from "../src/transport.js";
import { createMultiplexedConnection, type LspConnectionLike } from "../src/workbench/util/lsp-worker.js";

describe("@modelscript/editor LSP transport", () => {
  it("registers and clears the active custom LSP transport", () => {
    const prev = getCustomEditorLspTransport();
    const stub: EditorLspTransport = {
      async sendRequest<R>() {
        return null as R;
      },
      sendNotification() {
        // no-op
      },
    };
    try {
      setActiveEditorLspTransport(stub);
      assert.strictEqual(getCustomEditorLspTransport(), stub);
      setActiveEditorLspTransport(null);
      assert.strictEqual(getCustomEditorLspTransport(), null);
    } finally {
      setActiveEditorLspTransport(prev);
    }
  });

  it("createHttpLspTransport exposes sendRequest, sendNotification, and disposable listeners", () => {
    const transport = createHttpLspTransport("/__test/lsp");
    assert.equal(typeof transport.sendRequest, "function");
    assert.equal(typeof transport.sendNotification, "function");
    assert.equal(typeof transport.onNotification, "function");
    const sub = transport.onNotification?.("textDocument/publishDiagnostics", () => {});
    assert.ok(sub);
    if (typeof sub === "function") {
      sub();
    } else {
      sub.dispose();
    }
    transport.dispose?.();
  });

  it("createMultiplexedConnection fans out publishDiagnostics to multiple subscribers and replays cached diagnostics", async () => {
    // Simulate vscode-jsonrpc ProtocolConnection where a second onNotification(method) overwrites the first
    const singleHandlerMap = new Map<string, (params: unknown) => void>();
    const rawConn: LspConnectionLike = {
      async sendRequest<R>() {
        return null as R;
      },
      sendNotification() {
        // no-op
      },
      onNotification<P = unknown>(method: string, handler: (params: P) => void) {
        singleHandlerMap.set(method, (p) => handler(p as P));
        return {
          dispose() {
            singleHandlerMap.delete(method);
          },
        };
      },
    };

    const mux = createMultiplexedConnection(rawConn);
    const sidebarReceived: unknown[] = [];
    const monacoReceived: unknown[] = [];
    const lateReceived: unknown[] = [];

    const sub1 = mux.onNotification("textDocument/publishDiagnostics", (p) => sidebarReceived.push(p));
    const sub2 = mux.onNotification("textDocument/publishDiagnostics", (p) => monacoReceived.push(p));

    const payload = {
      uri: "file:///embed_1/RCLowPassCircuit.mo",
      diagnostics: [{ message: "Syntax error near 'ERROR'", severity: 1 }],
    };
    singleHandlerMap.get("textDocument/publishDiagnostics")?.(payload);

    assert.equal(sidebarReceived.length, 1);
    assert.equal(monacoReceived.length, 1);

    // Late subscriber (e.g. switching from Diagram to Code or attaching sidebar after initial parse) gets replay
    const sub3 = mux.onNotification("textDocument/publishDiagnostics", (p) => lateReceived.push(p));
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    assert.equal(lateReceived.length, 1);

    // Closing the document clears cached replay for that URI
    mux.sendNotification("textDocument/didClose", { textDocument: { uri: payload.uri } });
    const postCloseReceived: unknown[] = [];
    const sub4 = mux.onNotification("textDocument/publishDiagnostics", (p) => postCloseReceived.push(p));
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    assert.equal(postCloseReceived.length, 0);

    sub1.dispose();
    sub2.dispose();
    sub3.dispose();
    sub4.dispose();
    mux.dispose?.();
  });
});
