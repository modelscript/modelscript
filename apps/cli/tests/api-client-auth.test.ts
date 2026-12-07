// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { apiFetchJson, fetchWithTimeout } from "../src/util/api-client.js";
import { clearHostAuth, getHostAuth, getHostCredentialsPath, saveHostAuth } from "../src/util/auth.js";

describe("CLI API Client Timeouts, Retries & Host Auth Hardening", () => {
  let server: http.Server;
  let baseUrl: string;
  let slowTimers: Set<NodeJS.Timeout>;

  let attemptsByPath: Map<string, number>;
  let capturedHeaders: Record<string, string | string[] | undefined>[];

  const origTimeoutEnv = process.env["MODELSCRIPT_HTTP_TIMEOUT_MS"];
  const origHostCredPath = process.env["MODELSCRIPT_HOST_CREDENTIALS_PATH"];

  before(async () => {
    slowTimers = new Set();
    attemptsByPath = new Map();
    capturedHeaders = [];

    server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const count = (attemptsByPath.get(url.pathname) ?? 0) + 1;
      attemptsByPath.set(url.pathname, count);
      capturedHeaders.push({ ...req.headers });

      if (url.pathname === "/slow") {
        const timer = setTimeout(() => {
          slowTimers.delete(timer);
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          }
        }, 600);
        timer.unref();
        slowTimers.add(timer);
        req.on("close", () => {
          clearTimeout(timer);
          slowTimers.delete(timer);
        });
        return;
      }

      if (url.pathname === "/flaky-503") {
        if (count < 3) {
          res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "0" });
          res.end(JSON.stringify({ error: "Service temporarily unavailable" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, attempt: count }));
        return;
      }

      if (url.pathname === "/flaky-post-503") {
        if (count < 2) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unavailable" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, attempt: count }));
        return;
      }

      if (url.pathname === "/flaky-socket") {
        if (count === 1) {
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, attempt: count }));
        return;
      }

      if (url.pathname === "/headers") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ userAgent: req.headers["user-agent"], xCustom: req.headers["x-custom"] }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    for (const timer of slowTimers) {
      clearTimeout(timer);
    }
    slowTimers.clear();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));

    if (origTimeoutEnv !== undefined) process.env["MODELSCRIPT_HTTP_TIMEOUT_MS"] = origTimeoutEnv;
    else delete process.env["MODELSCRIPT_HTTP_TIMEOUT_MS"];

    if (origHostCredPath !== undefined) process.env["MODELSCRIPT_HOST_CREDENTIALS_PATH"] = origHostCredPath;
    else delete process.env["MODELSCRIPT_HOST_CREDENTIALS_PATH"];
  });

  test("fetchWithTimeout aborts slow server on per-request timeoutMs and MODELSCRIPT_HTTP_TIMEOUT_MS", async () => {
    attemptsByPath.delete("/slow");
    const t0 = Date.now();
    await assert.rejects(
      () => fetchWithTimeout(`${baseUrl}/slow`, { timeoutMs: 100 }),
      (err: unknown) => err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"),
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 450, `Expected timeout abort well before slow server 600ms response, got ${elapsed}ms`);
    assert.ok((attemptsByPath.get("/slow") ?? 0) <= 1, "Timeout abort must not retry");

    process.env["MODELSCRIPT_HTTP_TIMEOUT_MS"] = "100";
    try {
      await assert.rejects(
        () => fetchWithTimeout(`${baseUrl}/slow`),
        (err: unknown) => err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"),
      );
      assert.ok((attemptsByPath.get("/slow") ?? 0) <= 2, "Env timeout abort must not retry");
    } finally {
      delete process.env["MODELSCRIPT_HTTP_TIMEOUT_MS"];
    }
  });

  test("fetchWithTimeout merges caller signal so caller abort cancels request immediately", async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("caller cancelled")), 30);
    try {
      await assert.rejects(
        () => fetchWithTimeout(`${baseUrl}/slow`, { timeoutMs: 5000, signal: controller.signal }),
        (err: unknown) => err instanceof Error,
      );
    } finally {
      clearTimeout(timer);
    }
  });

  test("fetchWithTimeout retries transient 503 on GET and succeeds on attempt 3", async () => {
    attemptsByPath.delete("/flaky-503");
    const res = await fetchWithTimeout(`${baseUrl}/flaky-503`, {
      retryBaseDelayMs: 5,
    });
    assert.strictEqual(res.status, 200);
    const body = (await res.json()) as { ok: boolean; attempt: number };
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.attempt, 3);
    assert.strictEqual(attemptsByPath.get("/flaky-503"), 3);
  });

  test("fetchWithTimeout retries transient socket reset on GET and succeeds on attempt 2", async () => {
    attemptsByPath.delete("/flaky-socket");
    const res = await fetchWithTimeout(`${baseUrl}/flaky-socket`, {
      retryBaseDelayMs: 5,
    });
    assert.strictEqual(res.status, 200);
    const body = (await res.json()) as { ok: boolean; attempt: number };
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.attempt, 2);
    assert.strictEqual(attemptsByPath.get("/flaky-socket"), 2);
  });

  test("fetchWithTimeout does not retry non-idempotent POST unless retryable: true", async () => {
    attemptsByPath.delete("/flaky-post-503");
    const first = await fetchWithTimeout(`${baseUrl}/flaky-post-503`, {
      method: "POST",
      retryBaseDelayMs: 5,
    });
    assert.strictEqual(first.status, 503);
    assert.strictEqual(attemptsByPath.get("/flaky-post-503"), 1);

    attemptsByPath.delete("/flaky-post-503");
    const retried = await fetchWithTimeout(`${baseUrl}/flaky-post-503`, {
      method: "POST",
      retryable: true,
      retryBaseDelayMs: 5,
    });
    assert.strictEqual(retried.status, 200);
    assert.strictEqual(attemptsByPath.get("/flaky-post-503"), 2);
  });

  test("fetchWithTimeout and apiFetchJson send User-Agent: modelscript-cli and merge caller headers cleanly", async () => {
    const defaultBody = await apiFetchJson<{ userAgent?: string; xCustom?: string }>(baseUrl, "/headers", {
      headers: { "X-Custom": "abc" },
    });
    assert.strictEqual(defaultBody.userAgent, "modelscript-cli");
    assert.strictEqual(defaultBody.xCustom, "abc");

    const customRes = await fetchWithTimeout(`${baseUrl}/headers`, {
      headers: { "user-agent": "custom-agent/1.0", "X-Custom": "xyz" },
    });
    const customBody = (await customRes.json()) as { userAgent?: string; xCustom?: string };
    assert.strictEqual(customBody.userAgent, "custom-agent/1.0");
    assert.strictEqual(customBody.xCustom, "xyz");
  });

  test("getHostCredentialsPath computes dynamically from MODELSCRIPT_HOST_CREDENTIALS_PATH at runtime", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-host-cred-dyn-"));
    const credPathA = path.join(tmpDir, "a", "credentials.json");
    const credPathB = path.join(tmpDir, "b", "credentials.json");

    try {
      process.env["MODELSCRIPT_HOST_CREDENTIALS_PATH"] = credPathA;
      assert.strictEqual(getHostCredentialsPath(), credPathA);
      saveHostAuth("registry-a.example.com", { token: "tok-a" });
      assert.strictEqual(fs.existsSync(credPathA), true);
      assert.strictEqual(getHostAuth("registry-a.example.com").token, "tok-a");

      process.env["MODELSCRIPT_HOST_CREDENTIALS_PATH"] = credPathB;
      assert.strictEqual(getHostCredentialsPath(), credPathB);
      assert.strictEqual(getHostAuth("registry-a.example.com").token, undefined);
      saveHostAuth("registry-b.example.com", { token: "tok-b" });
      assert.strictEqual(fs.existsSync(credPathB), true);
      assert.strictEqual(getHostAuth("registry-b.example.com").token, "tok-b");
    } finally {
      delete process.env["MODELSCRIPT_HOST_CREDENTIALS_PATH"];
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("saveHostAuth and clearHostAuth tighten pre-existing 0o644 credentials file to 0o600", () => {
    if (process.platform === "win32") return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-host-cred-mode-"));
    const credPath = path.join(tmpDir, "credentials.json");
    process.env["MODELSCRIPT_HOST_CREDENTIALS_PATH"] = credPath;

    try {
      fs.writeFileSync(credPath, JSON.stringify({ "other.example.com": { token: "old" } }) + "\n", { mode: 0o644 });
      fs.chmodSync(credPath, 0o644);
      assert.strictEqual(fs.statSync(credPath).mode & 0o777, 0o644);

      saveHostAuth("example.com", { token: "secret-token" });
      assert.strictEqual(fs.statSync(credPath).mode & 0o777, 0o600);

      fs.chmodSync(credPath, 0o644);
      assert.strictEqual(fs.statSync(credPath).mode & 0o777, 0o644);

      const removed = clearHostAuth("example.com");
      assert.strictEqual(removed, true);
      assert.strictEqual(fs.statSync(credPath).mode & 0o777, 0o600);
    } finally {
      delete process.env["MODELSCRIPT_HOST_CREDENTIALS_PATH"];
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
