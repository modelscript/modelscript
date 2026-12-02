// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import * as vscode from "vscode";
import { readExtensionWasmOrCdn } from "../src/utils/wasm-loader.js";

describe("readExtensionWasmOrCdn", () => {
  it("skips outbound CDN fetch when modelscript.network.airgapped is true", async () => {
    const origGetConfig = vscode.workspace.getConfiguration;
    const origReadFile = vscode.workspace.fs.readFile;
    const origFetch = globalThis.fetch;
    let fetchCalled = false;

    try {
      (vscode.workspace as unknown as { getConfiguration: typeof origGetConfig }).getConfiguration = ((
        section?: string,
      ) => ({
        get: <T>(key: string): T | undefined => {
          if (section === "modelscript" && key === "network.airgapped") {
            return true as unknown as T;
          }
          return undefined;
        },
        inspect: () => undefined,
        has: () => false,
        update: async () => {},
      })) as unknown as typeof origGetConfig;

      (vscode.workspace.fs as unknown as { readFile: typeof origReadFile }).readFile = (async (uri: vscode.Uri) => {
        if (uri.path.endsWith("asset-hashes.json")) {
          return new TextEncoder().encode(
            JSON.stringify({ version: "0.2.0", assets: { "nonexistent_test_lang.wasm": "00".repeat(32) } }),
          );
        }
        throw new Error("ENOENT");
      }) as typeof origReadFile;

      globalThis.fetch = (async () => {
        fetchCalled = true;
        throw new Error("fetch must not be called in airgapped mode");
      }) as typeof fetch;

      const bytes = await readExtensionWasmOrCdn(vscode.Uri.file("/tmp/ext"), "nonexistent_test_lang.wasm");
      assert.equal(bytes, undefined);
      assert.equal(fetchCalled, false);
    } finally {
      (vscode.workspace as unknown as { getConfiguration: typeof origGetConfig }).getConfiguration = origGetConfig;
      (vscode.workspace.fs as unknown as { readFile: typeof origReadFile }).readFile = origReadFile;
      globalThis.fetch = origFetch;
    }
  });

  it("requests modelscript.net/lsp/server/dist/<filename> first and verifies SHA-256", async () => {
    const origGetConfig = vscode.workspace.getConfiguration;
    const origReadFile = vscode.workspace.fs.readFile;
    const origFetch = globalThis.fetch;
    const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const sha256 = createHash("sha256").update(wasmBytes).digest("hex");
    const requestedUrls: string[] = [];

    try {
      (vscode.workspace as unknown as { getConfiguration: typeof origGetConfig }).getConfiguration = (() => ({
        get: () => undefined,
        inspect: () => undefined,
        has: () => false,
        update: async () => {},
      })) as unknown as typeof origGetConfig;

      (vscode.workspace.fs as unknown as { readFile: typeof origReadFile }).readFile = (async (uri: vscode.Uri) => {
        if (uri.path.endsWith("asset-hashes.json")) {
          return new TextEncoder().encode(
            JSON.stringify({ version: "0.2.0", assets: { "nonexistent_test_lang.wasm": sha256 } }),
          );
        }
        throw new Error("ENOENT");
      }) as typeof origReadFile;

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        requestedUrls.push(url);
        return new Response(wasmBytes, { status: 200 });
      }) as typeof fetch;

      const loaded = await readExtensionWasmOrCdn(vscode.Uri.file("/tmp/ext"), "nonexistent_test_lang.wasm");
      assert.deepEqual(loaded, wasmBytes);
      assert.deepEqual(requestedUrls, ["https://modelscript.net/lsp/server/dist/nonexistent_test_lang.wasm"]);
    } finally {
      (vscode.workspace as unknown as { getConfiguration: typeof origGetConfig }).getConfiguration = origGetConfig;
      (vscode.workspace.fs as unknown as { readFile: typeof origReadFile }).readFile = origReadFile;
      globalThis.fetch = origFetch;
    }
  });
});
