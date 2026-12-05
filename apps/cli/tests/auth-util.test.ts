// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeApiUrl } from "../src/util/api-client.js";
import {
  clearToken,
  getApiUrl,
  getAuthHeaders,
  getToken,
  requireToken,
  saveApiUrl,
  saveToken,
  validateRegistryUrl,
} from "../src/util/auth.js";
import { NodeFileSystem } from "../src/util/filesystem.js";

test("CLI Auth Utilities", async (t) => {
  const origEnvToken = process.env.MODELSCRIPT_API_TOKEN;
  const origEnvUrl = process.env.MODELSCRIPT_API_URL;
  const origEnvRcPath = process.env.MODELSCRIPT_RC_PATH;
  const origAllowInsecure = process.env.MODELSCRIPT_ALLOW_INSECURE_HTTP;
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "msx-auth-home-"));
  const rcPath = path.join(tempHome, ".modelscriptrc");
  process.env.MODELSCRIPT_RC_PATH = rcPath;

  // Override homedir or environment for safety
  delete process.env.MODELSCRIPT_API_TOKEN;
  delete process.env.MODELSCRIPT_API_URL;
  delete process.env.MODELSCRIPT_ALLOW_INSECURE_HTTP;

  try {
    await t.test("getApiUrl defaults and env override", () => {
      process.env.MODELSCRIPT_API_URL = "https://api.example.com///";
      assert.strictEqual(getApiUrl(), "https://api.example.com");
      delete process.env.MODELSCRIPT_API_URL;
    });

    await t.test("getToken and getAuthHeaders with env var", () => {
      process.env.MODELSCRIPT_API_TOKEN = "env-token-123";
      assert.strictEqual(getToken(), "env-token-123");
      assert.deepStrictEqual(getAuthHeaders(), { Authorization: "Bearer env-token-123" });
      assert.strictEqual(requireToken(), "env-token-123");
      delete process.env.MODELSCRIPT_API_TOKEN;
    });

    await t.test("requireToken returns token when present", () => {
      process.env.MODELSCRIPT_API_TOKEN = "valid-token-xyz";
      assert.strictEqual(requireToken(), "valid-token-xyz");
      delete process.env.MODELSCRIPT_API_TOKEN;
    });

    await t.test("saveApiUrl, saveToken, and clearToken persistence", () => {
      try {
        saveApiUrl("https://persist.example.com/");
        assert.strictEqual(getApiUrl(), "https://persist.example.com");

        saveToken("persisted-token-456");
        assert.strictEqual(getToken(), "persisted-token-456");

        if (process.platform !== "win32") {
          const mode = fs.statSync(rcPath).mode & 0o777;
          assert.strictEqual(mode, 0o600, "Expected ~/.modelscriptrc permissions to be 0600");
        }

        clearToken();
        assert.strictEqual(getToken(), undefined);
        assert.strictEqual(getApiUrl(), "https://persist.example.com");

        // When only token is present, clearToken removes the rc file completely
        fs.unlinkSync(rcPath);
        saveToken("only-token-789");
        clearToken();
        assert.strictEqual(fs.existsSync(rcPath), false);
      } finally {
        if (fs.existsSync(rcPath)) {
          fs.unlinkSync(rcPath);
        }
      }
    });

    await t.test("rejects non-loopback http:// registry URLs unless MODELSCRIPT_ALLOW_INSECURE_HTTP=1", () => {
      assert.throws(() => saveApiUrl("http://registry.example.com"), /insecure non-loopback http/i);
      assert.throws(() => validateRegistryUrl("http://registry.example.com"), /insecure non-loopback http/i);
      assert.throws(() => normalizeApiUrl("http://registry.example.com"), /insecure non-loopback http/i);

      process.env.MODELSCRIPT_API_URL = "http://registry.example.com";
      assert.throws(() => getApiUrl(), /insecure non-loopback http/i);
      delete process.env.MODELSCRIPT_API_URL;

      // Loopback HTTP URLs remain permitted
      assert.strictEqual(validateRegistryUrl("http://localhost:3000/"), "http://localhost:3000");
      assert.strictEqual(validateRegistryUrl("http://127.0.0.1:3001/"), "http://127.0.0.1:3001");
      assert.strictEqual(validateRegistryUrl("http://[::1]:3001/"), "http://[::1]:3001");

      // Explicit opt-in allows non-loopback HTTP
      process.env.MODELSCRIPT_ALLOW_INSECURE_HTTP = "1";
      assert.strictEqual(validateRegistryUrl("http://registry.example.com/"), "http://registry.example.com");
      assert.strictEqual(normalizeApiUrl("http://registry.example.com/"), "http://registry.example.com");
      saveApiUrl("http://registry.example.com/");
      assert.strictEqual(getApiUrl(), "http://registry.example.com");
      delete process.env.MODELSCRIPT_ALLOW_INSECURE_HTTP;
      if (fs.existsSync(rcPath)) fs.unlinkSync(rcPath);
    });

    await t.test("chmodSync enforces 0600 even when rc file pre-existed with looser permissions", () => {
      if (process.platform === "win32") return;
      fs.writeFileSync(rcPath, "{}\n", { mode: 0o644 });
      fs.chmodSync(rcPath, 0o644);
      saveToken("tightened-token");
      const mode = fs.statSync(rcPath).mode & 0o777;
      assert.strictEqual(mode, 0o600);
      fs.unlinkSync(rcPath);
    });

    await t.test("getAuthHeaders returns empty without token", () => {
      // Temporarily ensure RC doesn't interfere
      const existingToken = getToken();
      if (!existingToken) {
        assert.deepStrictEqual(getAuthHeaders(), {});
      }
    });
  } finally {
    if (origEnvToken !== undefined) process.env.MODELSCRIPT_API_TOKEN = origEnvToken;
    else delete process.env.MODELSCRIPT_API_TOKEN;
    if (origEnvUrl !== undefined) process.env.MODELSCRIPT_API_URL = origEnvUrl;
    else delete process.env.MODELSCRIPT_API_URL;
    if (origEnvRcPath !== undefined) process.env.MODELSCRIPT_RC_PATH = origEnvRcPath;
    else delete process.env.MODELSCRIPT_RC_PATH;
    if (origAllowInsecure !== undefined) process.env.MODELSCRIPT_ALLOW_INSECURE_HTTP = origAllowInsecure;
    else delete process.env.MODELSCRIPT_ALLOW_INSECURE_HTTP;
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test("NodeFileSystem utility", async (t) => {
  const nfs = new NodeFileSystem();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nfs-test-"));
  const testFile = path.join(tempDir, "sample.txt");
  fs.writeFileSync(testFile, "Hello NodeFileSystem", "utf8");

  try {
    assert.strictEqual(nfs.basename(testFile), "sample.txt");
    assert.strictEqual(nfs.extname(testFile), ".txt");
    assert.strictEqual(nfs.join("a", "b", "c"), path.join("a", "b", "c"));
    assert.strictEqual(nfs.resolve(tempDir), path.resolve(tempDir));
    assert.strictEqual(nfs.sep, path.sep);

    assert.strictEqual(nfs.read(testFile), "Hello NodeFileSystem");
    const binary = nfs.readBinary(testFile);
    assert.strictEqual(new TextDecoder().decode(binary), "Hello NodeFileSystem");

    const entries = nfs.readdir(tempDir);
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].name, "sample.txt");

    const stat = nfs.stat(testFile);
    assert.ok(stat !== null);
    assert.ok(stat.isFile());

    const nonExistent = nfs.stat(path.join(tempDir, "does-not-exist.bin"));
    assert.strictEqual(nonExistent, null);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
