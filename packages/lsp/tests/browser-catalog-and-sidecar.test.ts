// SPDX-License-Identifier: AGPL-3.0-or-later

import { DiagramMethods } from "@modelscript/diagram/protocol";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { registerDiagramHandlers } from "../src/handlers/diagramHandler.js";
import {
  hydrateBrowserGzipJsonArray,
  resetExternalizedCatalogHydrationCacheForTest,
} from "../src/services/stdlib-loader.js";

describe("browser catalog hydration and diagram sidecar persistence", () => {
  it("caches 404 externalized catalog fetches so subsequent requests do not spam warnings", async () => {
    resetExternalizedCatalogHydrationCacheForTest();
    const originalFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    const warnings: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith("missing-snapshot.json.gz")) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(JSON.stringify([{ name: "Scalar" }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const targetMissing: unknown[] = [];
      const ok1 = await hydrateBrowserGzipJsonArray(
        "https://example.test/lsp/server/dist",
        "missing-snapshot.json.gz",
        targetMissing,
        { warn: (m) => warnings.push(m) },
      );
      const ok2 = await hydrateBrowserGzipJsonArray(
        "https://example.test/lsp/server/dist",
        "missing-snapshot.json.gz",
        targetMissing,
        { warn: (m) => warnings.push(m) },
      );

      assert.strictEqual(ok1, false);
      assert.strictEqual(ok2, false);
      assert.strictEqual(requestedUrls.length, 1);
      assert.strictEqual(warnings.length, 1);

      const targetValid: unknown[] = [];
      const okValid = await hydrateBrowserGzipJsonArray(
        "https://example.test/lsp/server/dist",
        "valid-snapshot.json.gz",
        targetValid,
        { warn: (m) => warnings.push(m) },
      );
      assert.strictEqual(okValid, true);
      assert.strictEqual(targetValid.length, 1);
      assert.strictEqual(requestedUrls.length, 2);
    } finally {
      globalThis.fetch = originalFetch;
      resetExternalizedCatalogHydrationCacheForTest();
    }
  });

  it("handles DiagramMethods.applyEdits sidecars without Node fs/url in browser mode and invalidates cache", async () => {
    const handlers = new Map<string, (params: any) => Promise<any>>();
    const warnings: string[] = [];
    const deletedCacheUris: string[] = [];
    const sidecarUri = "file:///embed_2/SmartActuator.sysml.layout";

    const mockContext: any = {
      connection: {
        onRequest: (method: string, fn: (params: any) => Promise<any>) => {
          handlers.set(method, fn);
        },
        console: {
          warn: (msg: string) => warnings.push(msg),
          error: () => {},
        },
      },
      parserService: {
        ensureLanguageParserLoaded: async () => {},
        getParser: () => null,
      },
      workspaceManager: {
        getWorkspaceIndex: () => null,
        getHandlerForUri: () => null,
      },
      validationService: {
        lastIndexedText: new Map(),
      },
      documentManager: {
        documents: new Map(),
        documentTrees: new Map(),
      },
      diagramService: {
        deleteCacheForUri: (uri: string) => deletedCacheUris.push(uri),
        getDiagramDispatch: () => ({
          applyEdits: async () => ({
            seq: 1,
            edits: [],
            renderHint: "none",
            sidecarUri,
            sidecarContent: '{"version":1,"elements":{},"connections":{}}',
          }),
        }),
      },
    };

    registerDiagramHandlers(mockContext);
    const applyEditsHandler = handlers.get(DiagramMethods.applyEdits);
    assert.ok(applyEditsHandler, "Expected applyEdits handler to be registered");

    const versionsDescriptor = Object.getOwnPropertyDescriptor(process, "versions");
    Object.defineProperty(process, "versions", {
      configurable: true,
      value: undefined,
    });
    try {
      const res = await applyEditsHandler({
        uri: "file:///embed_2/SmartActuator.sysml",
        seq: 1,
        actions: [],
      });
      assert.strictEqual(res.sidecarUri, sidecarUri);
      assert.deepStrictEqual(warnings, []);
      assert.deepStrictEqual(deletedCacheUris, ["file:///embed_2/SmartActuator.sysml", sidecarUri]);
    } finally {
      if (versionsDescriptor) {
        Object.defineProperty(process, "versions", versionsDescriptor);
      }
    }
  });
});
