// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_MODELSCRIPT_AI_SETTINGS,
  loadModelScriptAiSettings,
  saveModelScriptAiSettings,
} from "../src/workbench/util/editor-ai-client.js";
import {
  buildCrossOriginWorkerBootstrap,
  createCrossOriginSafeWorker,
  isCrossOriginWorkerUrl,
} from "../src/workbench/util/lsp-worker.js";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function withMockWindow(fn: (localStorage: Storage, sessionStorage: Storage) => void): void {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: { localStorage, sessionStorage },
  });
  try {
    fn(localStorage, sessionStorage);
  } finally {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, "window", prevDescriptor);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }
}

describe("editor-ai-client session-only API key storage", () => {
  it("stores customApiKey only in sessionStorage and never in localStorage", () => {
    withMockWindow((localStorage, sessionStorage) => {
      saveModelScriptAiSettings({
        ...DEFAULT_MODELSCRIPT_AI_SETTINGS,
        mode: "custom",
        customModel: "gpt-4o",
        customApiKey: "sk-secret-12345",
      });

      const persistedRaw = localStorage.getItem("modelscript:editor_ai_settings");
      assert.ok(persistedRaw);
      assert.equal(persistedRaw.includes("sk-secret-12345"), false);
      const persistedParsed = JSON.parse(persistedRaw) as { customApiKey?: string; customModel?: string };
      assert.equal(persistedParsed.customApiKey, "");
      assert.equal(persistedParsed.customModel, "gpt-4o");

      assert.equal(sessionStorage.getItem("modelscript:editor_ai_api_key"), "sk-secret-12345");

      const loaded = loadModelScriptAiSettings();
      assert.equal(loaded.mode, "custom");
      assert.equal(loaded.customModel, "gpt-4o");
      assert.equal(loaded.customApiKey, "sk-secret-12345");

      // Saving an empty key removes it from sessionStorage
      saveModelScriptAiSettings({
        ...loaded,
        customApiKey: "",
      });
      assert.equal(sessionStorage.getItem("modelscript:editor_ai_api_key"), null);
      assert.equal(loadModelScriptAiSettings().customApiKey, "");
    });
  });

  it("migrates legacy customApiKey from localStorage to sessionStorage and scrubs localStorage", () => {
    withMockWindow((localStorage, sessionStorage) => {
      localStorage.setItem(
        "modelscript:editor_ai_settings",
        JSON.stringify({
          mode: "custom",
          customModel: "claude-sonnet-4-20250514",
          customApiKey: "sk-legacy-999",
        }),
      );

      const loaded = loadModelScriptAiSettings();
      assert.equal(loaded.customApiKey, "sk-legacy-999");
      assert.equal(loaded.customModel, "claude-sonnet-4-20250514");
      assert.equal(sessionStorage.getItem("modelscript:editor_ai_api_key"), "sk-legacy-999");

      const scrubbedRaw = localStorage.getItem("modelscript:editor_ai_settings");
      assert.ok(scrubbedRaw);
      assert.equal(scrubbedRaw.includes("sk-legacy-999"), false);
      const scrubbed = JSON.parse(scrubbedRaw) as { customApiKey?: string };
      assert.equal(scrubbed.customApiKey, "");
    });
  });
});

describe("lsp-worker cross-origin worker shim", () => {
  it("detects cross-origin vs same-origin worker URLs", () => {
    const cdnUrl = new URL("https://cdn.example.com/lsp/server/dist/esm/browserServerMain.js");
    const appUrl = new URL("https://app.example.com/lsp/server/dist/esm/browserServerMain.js");

    assert.equal(isCrossOriginWorkerUrl(cdnUrl, "https://app.example.com"), true);
    assert.equal(isCrossOriginWorkerUrl(appUrl, "https://app.example.com"), false);
    assert.equal(isCrossOriginWorkerUrl(new URL("http://localhost:8080/w.js"), "http://localhost:3000"), true);
    assert.equal(isCrossOriginWorkerUrl(cdnUrl, ""), false);
    assert.equal(isCrossOriginWorkerUrl(cdnUrl, undefined), false);
  });

  it("builds module and classic worker bootstrap scripts", () => {
    const esmUrl = new URL("https://cdn.example.com/lsp/server/dist/esm/browserServerMain.js");
    const classicUrl = new URL("https://cdn.example.com/lsp/server/dist/browserServerMain.js");

    assert.equal(
      buildCrossOriginWorkerBootstrap(esmUrl, { type: "module" }),
      'import "https://cdn.example.com/lsp/server/dist/esm/browserServerMain.js";',
    );
    assert.equal(
      buildCrossOriginWorkerBootstrap(classicUrl, { type: "classic" }),
      'importScripts("https://cdn.example.com/lsp/server/dist/browserServerMain.js");',
    );
    assert.equal(
      buildCrossOriginWorkerBootstrap(classicUrl),
      'importScripts("https://cdn.example.com/lsp/server/dist/browserServerMain.js");',
    );
  });

  it("wraps cross-origin workers in a Blob URL and revokes it on termination", () => {
    const prevLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
    const prevWorker = Object.getOwnPropertyDescriptor(globalThis, "Worker");
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    const spawnedCalls: Array<{ scriptUrl: string | URL; options?: WorkerOptions | undefined }> = [];
    const revokedUrls: string[] = [];

    class MockWorker {
      terminated = false;
      constructor(scriptUrl: string | URL, options?: WorkerOptions) {
        spawnedCalls.push({ scriptUrl, options });
      }
      addEventListener() {
        // no-op
      }
      terminate() {
        this.terminated = true;
      }
    }

    Object.defineProperty(globalThis, "location", {
      configurable: true,
      writable: true,
      value: { origin: "https://app.example.com" },
    });
    Object.defineProperty(globalThis, "Worker", {
      configurable: true,
      writable: true,
      value: MockWorker,
    });
    URL.createObjectURL = () => "blob:https://app.example.com/mock-worker-1";
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };

    try {
      const crossUrl = new URL("https://cdn.example.com/lsp/server/dist/esm/browserServerMain.js");
      const w = createCrossOriginSafeWorker(crossUrl, { name: "modelscript-lsp", type: "module" });
      assert.equal(spawnedCalls.length, 1);
      assert.equal(spawnedCalls[0]?.scriptUrl, "blob:https://app.example.com/mock-worker-1");
      assert.deepEqual(spawnedCalls[0]?.options, { name: "modelscript-lsp", type: "module" });

      w.terminate();
      assert.deepEqual(revokedUrls, ["blob:https://app.example.com/mock-worker-1"]);

      const sameUrl = new URL("https://app.example.com/lsp/server/dist/esm/browserServerMain.js");
      createCrossOriginSafeWorker(sameUrl, { name: "modelscript-lsp", type: "module" });
      assert.equal(spawnedCalls.length, 2);
      assert.equal(spawnedCalls[1]?.scriptUrl, sameUrl);
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      if (prevLocation) {
        Object.defineProperty(globalThis, "location", prevLocation);
      } else {
        delete (globalThis as { location?: unknown }).location;
      }
      if (prevWorker) {
        Object.defineProperty(globalThis, "Worker", prevWorker);
      } else {
        delete (globalThis as { Worker?: unknown }).Worker;
      }
    }
  });
});
