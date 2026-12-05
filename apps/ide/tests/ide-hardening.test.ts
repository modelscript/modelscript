// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { patchWebviewPreHtml, patchWorkerIframeHtml } from "../src/vscode-web-patches.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

describe("IDE Static Build COOP & Extension Host CSP Hardening", () => {
  it("sets Cross-Origin-Opener-Policy to same-origin in build-static.ts and preview-static.ts", () => {
    const buildStaticSrc = fs.readFileSync(path.join(repoRoot, "apps/ide/src/build-static.ts"), "utf8");
    const previewStaticSrc = fs.readFileSync(path.join(repoRoot, "apps/ide/src/preview-static.ts"), "utf8");

    assert.match(buildStaticSrc, /"Cross-Origin-Opener-Policy",\s*value:\s*"same-origin"/);
    assert.equal(buildStaticSrc.includes("same-origin-allow-popups"), false);

    assert.match(previewStaticSrc, /"Cross-Origin-Opener-Policy",\s*"same-origin"/);
    assert.equal(previewStaticSrc.includes("same-origin-allow-popups"), false);
  });

  it("excludes localhost and 127.0.0.1 in production mode for vscode-web-patches", () => {
    const samplePreHtml = `
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'self';">
      <script>
        if (hostname === parentOriginHash) { console.log("ok"); }
      </script>
    `;
    const sampleWorkerHtml = `
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'unsafe-eval' 'unsafe-inline' https: http://localhost:* http://127.0.0.1:* blob:;">
      <script>console.log("worker");</script>
    `;

    const prevNodeEnv = process.env["NODE_ENV"];
    try {
      process.env["NODE_ENV"] = "production";
      const prodPre = patchWebviewPreHtml(samplePreHtml);
      assert.equal(prodPre.includes('hostname === "localhost"'), false);
      assert.equal(prodPre.includes('hostname === "127.0.0.1"'), false);
      assert.ok(prodPre.includes("location.origin === parentOrigin || hostname === parentOriginHash"));

      const prodWorker = patchWorkerIframeHtml(sampleWorkerHtml);
      assert.equal(prodWorker.includes("http://localhost:*"), false);
      assert.equal(prodWorker.includes("http://127.0.0.1:*"), false);
      assert.match(prodWorker, /script-src 'self' 'unsafe-eval' 'sha256-[A-Za-z0-9+/=]+' https: blob:;/);

      process.env["NODE_ENV"] = "development";
      const devPre = patchWebviewPreHtml(samplePreHtml);
      assert.ok(devPre.includes('hostname === "localhost" || hostname === "127.0.0.1"'));

      const devWorker = patchWorkerIframeHtml(sampleWorkerHtml);
      assert.ok(devWorker.includes("http://localhost:* http://127.0.0.1:*"));
    } finally {
      if (prevNodeEnv === undefined) {
        delete process.env["NODE_ENV"];
      } else {
        process.env["NODE_ENV"] = prevNodeEnv;
      }
    }
  });
});
