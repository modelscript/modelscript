// SPDX-License-Identifier: AGPL-3.0-or-later

import * as vscode from "vscode";

const REMOTE_LSP_CDN_BASE = "https://modelscript.net/lsp/server/dist";

function isAirgappedMode(): boolean {
  try {
    const cfg = vscode.workspace.getConfiguration("modelscript");
    return Boolean(cfg.get<boolean>("network.airgapped") || cfg.get<boolean>("security.airgapped"));
  } catch {
    return false;
  }
}

async function verifyWasmSha256(bytes: Uint8Array, expectedHex: string): Promise<boolean> {
  const expected = expectedHex.trim().toLowerCase();
  if (!expected) return false;
  if (typeof globalThis.crypto?.subtle?.digest === "function") {
    const buf =
      bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? (bytes.buffer as ArrayBuffer)
        : (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", buf);
    const actual = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    return actual === expected;
  }
  return false;
}

/**
 * Loads a `.wasm` asset from `extensionUri/server/dist/<filename>`, falling back to
 * Cloudflare-cached `https://modelscript.net/lsp/server/dist/<filename>` in slim VSIX builds
 * with a 15s timeout, `\0asm` magic check, and mandatory SHA-256 verification against `asset-hashes.json`.
 */
export async function readExtensionWasmOrCdn(
  extensionUri: vscode.Uri,
  filename: string,
): Promise<Uint8Array | undefined> {
  try {
    const localUri = vscode.Uri.joinPath(extensionUri, "server", "dist", filename);
    const localBytes = await vscode.workspace.fs.readFile(localUri);
    if (localBytes && localBytes.byteLength >= 4) {
      return localBytes;
    }
  } catch {
    // Asset not bundled locally; check Node workspace or CDN below
  }

  // In Node/test environments without bundled server/dist/, let the caller's native
  // require.resolve fallback load the workspace package's .wasm before hitting the network.
  if (typeof process !== "undefined" && Boolean(process.versions?.node)) {
    try {
      const modName = "node" + ":module";
      const { createRequire } = (await import(/* @vite-ignore */ modName)) as typeof import("node:module");
      const req = createRequire(import.meta.url);
      const langId = filename.replace(/\.wasm$/i, "");
      const fsMod = "node" + ":fs";
      const fs = (await import(/* @vite-ignore */ fsMod)) as typeof import("node:fs");
      for (const spec of [
        `@modelscript/${langId}/parser.tables.bin`,
        `@modelscript/${langId}/dist/parser.tables.bin`,
        `@modelscript/${langId}/parser.wasm`,
        `@modelscript/${langId}/dist/parser.wasm`,
      ]) {
        try {
          const resolved = req.resolve(spec);
          if (fs.existsSync(resolved)) {
            return new Uint8Array(fs.readFileSync(resolved));
          }
        } catch {
          // Not installed in node_modules; fall through to CDN
        }
      }
    } catch {
      // Fall through to CDN
    }
  }

  if (isAirgappedMode() || typeof fetch !== "function") {
    return undefined;
  }

  let expectedSha256: string | undefined;
  let version = "0.1.0";
  try {
    const hashesUri = vscode.Uri.joinPath(extensionUri, "server", "dist", "asset-hashes.json");
    const hashesRaw = await vscode.workspace.fs.readFile(hashesUri);
    const parsed = JSON.parse(new TextDecoder().decode(hashesRaw)) as {
      version?: string;
      assets?: Record<string, string>;
    };
    if (typeof parsed.version === "string" && /^\d+\.\d+\.\d+$/.test(parsed.version)) {
      version = parsed.version;
    }
    expectedSha256 = parsed.assets?.[filename];
  } catch {
    // Without asset-hashes.json (e.g. unit test mock extensionUri), do not fetch unverified remote WASM
    return undefined;
  }

  if (!expectedSha256) {
    return undefined;
  }

  const cdnUrls = [
    `${REMOTE_LSP_CDN_BASE}/${filename}`,
    `https://modelscript.net/lsp/v${version}/server/dist/${filename}`,
  ];
  for (const cdnUrl of cdnUrls) {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
    const timer = controller ? setTimeout(() => controller.abort(), 15_000) : undefined;
    try {
      const resp = await fetch(cdnUrl, controller ? { signal: controller.signal } : undefined);
      if (!resp.ok) continue;
      const bytes = new Uint8Array(await resp.arrayBuffer());
      if (bytes.length < 4 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
        continue;
      }
      if (!(await verifyWasmSha256(bytes, expectedSha256))) {
        console.warn(`[wasm-loader] SHA-256 verification failed for ${cdnUrl}`);
        continue;
      }
      return bytes;
    } catch {
      continue;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  return undefined;
}
