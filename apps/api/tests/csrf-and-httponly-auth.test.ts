// SPDX-License-Identifier: AGPL-3.0-or-later

process.env["NODE_ENV"] = "test";

import bcrypt from "bcryptjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { LibraryStorage } from "../src/storage.js";

function extractCookieEntries(headerValue: string | string[] | undefined): string[] {
  if (!headerValue) return [];
  return Array.isArray(headerValue) ? headerValue : [headerValue];
}

function parseCookieValue(entries: string[], name: string): string {
  const prefix = `${name}=`;
  const match = entries.find((entry) => entry.startsWith(prefix));
  if (!match) return "";
  const rawValue = match.split(";")[0]?.slice(prefix.length) ?? "";
  try {
    return decodeURIComponent(rawValue);
  } catch {
    return rawValue;
  }
}

test("Double-submit CSRF & HttpOnly Session Cookie Protection Suite", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "csrf-httponly-test-"));
  const db = new LibraryDatabase(path.join(tmpDir, "db"));
  const storage = new LibraryStorage(path.join(tmpDir, "storage"));
  const app = createApp({ database: db, storage, enableWorkers: false });

  t.after(() => {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const passwordHash = bcrypt.hashSync("CsrfTestPassword123!", 10);
  db.createUser("csrf_user", "csrf@modelscript.test", passwordHash, {
    emailVerified: true,
    initialCredits: 100,
    status: "active",
  });

  let sessionToken = "";
  let csrfToken = "";

  await t.test("POST /api/v1/auth/login sets HttpOnly modelscript_token and non-HttpOnly ms_csrf_token", async () => {
    const res = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "csrf@modelscript.test", password: "CsrfTestPassword123!" });

    assert.strictEqual(res.status, 200);
    assert.ok(res.body.token);

    const setCookies = extractCookieEntries(res.headers["set-cookie"]);
    const sessionCookie = setCookies.find((c) => c.startsWith("modelscript_token="));
    const csrfCookie = setCookies.find((c) => c.startsWith("ms_csrf_token="));

    assert.ok(sessionCookie, "Expected modelscript_token Set-Cookie header");
    assert.ok(sessionCookie.includes("HttpOnly"), "modelscript_token must be HttpOnly");
    assert.ok(sessionCookie.includes("SameSite=Lax"), "modelscript_token must set SameSite=Lax");

    assert.ok(csrfCookie, "Expected ms_csrf_token Set-Cookie header");
    assert.ok(!csrfCookie.includes("HttpOnly"), "ms_csrf_token must NOT be HttpOnly");
    assert.ok(csrfCookie.includes("SameSite=Lax"), "ms_csrf_token must set SameSite=Lax");

    sessionToken = parseCookieValue(setCookies, "modelscript_token");
    csrfToken = parseCookieValue(setCookies, "ms_csrf_token");
    assert.ok(sessionToken.length > 0);
    assert.ok(csrfToken.length > 0);
  });

  await t.test("Cookie-authenticated POST without X-CSRF-Token returns 403 CSRF_TOKEN_INVALID", async () => {
    const res = await request(app)
      .post("/api/v1/auth/2fa/setup")
      .set("Cookie", [`modelscript_token=${sessionToken}`, `ms_csrf_token=${csrfToken}`]);

    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.body.code, "CSRF_TOKEN_INVALID");
    assert.strictEqual(res.body.error, "Invalid or missing CSRF token");
  });

  await t.test("Cookie-authenticated POST with mismatched X-CSRF-Token returns 403", async () => {
    const wrongToken = `${csrfToken.slice(0, -1)}${csrfToken.endsWith("a") ? "b" : "a"}`;
    const res = await request(app)
      .post("/api/v1/auth/2fa/setup")
      .set("Cookie", [`modelscript_token=${sessionToken}`, `ms_csrf_token=${csrfToken}`])
      .set("X-CSRF-Token", wrongToken);

    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.body.code, "CSRF_TOKEN_INVALID");

    // Different byte-length mismatch also returns 403
    const shortRes = await request(app)
      .post("/api/v1/auth/2fa/setup")
      .set("Cookie", [`modelscript_token=${sessionToken}`, `ms_csrf_token=${csrfToken}`])
      .set("X-CSRF-Token", "short");

    assert.strictEqual(shortRes.status, 403);
    assert.strictEqual(shortRes.body.code, "CSRF_TOKEN_INVALID");
  });

  await t.test("Cookie-authenticated POST with matching X-CSRF-Token passes CSRF (200)", async () => {
    const res = await request(app)
      .post("/api/v1/auth/revoke-sessions")
      .set("Cookie", [`modelscript_token=${sessionToken}`, `ms_csrf_token=${csrfToken}`])
      .set("X-CSRF-Token", csrfToken);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.success, true);
    if (typeof res.body.token === "string") {
      sessionToken = res.body.token;
    }
  });

  await t.test("Authorization: Bearer without CSRF header passes CSRF (200)", async () => {
    const res = await request(app).post("/api/v1/auth/revoke-sessions").set("Authorization", `Bearer ${sessionToken}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.success, true);
    if (typeof res.body.token === "string") {
      sessionToken = res.body.token;
    }

    // Even when a session cookie happens to be attached alongside explicit Bearer auth
    const withCookieRes = await request(app)
      .post("/api/v1/auth/revoke-sessions")
      .set("Authorization", `Bearer ${sessionToken}`)
      .set("Cookie", `modelscript_token=${sessionToken}`);

    assert.strictEqual(withCookieRes.status, 200);
    if (typeof withCookieRes.body.token === "string") {
      sessionToken = withCookieRes.body.token;
    }
  });

  await t.test(
    "GET /api/v1/auth/me with modelscript_token cookie and no ms_csrf_token issues ms_csrf_token",
    async () => {
      const res = await request(app).get("/api/v1/auth/me").set("Cookie", `modelscript_token=${sessionToken}`);

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.user.username, "csrf_user");

      const setCookies = extractCookieEntries(res.headers["set-cookie"]);
      const issuedCsrf = parseCookieValue(setCookies, "ms_csrf_token");
      assert.ok(issuedCsrf.length > 0, "Expected /auth/me to issue ms_csrf_token when missing");
      csrfToken = issuedCsrf;

      // Subsequent GET /me already carrying ms_csrf_token does not re-issue it unnecessarily
      const secondRes = await request(app)
        .get("/api/v1/auth/me")
        .set("Cookie", [`modelscript_token=${sessionToken}`, `ms_csrf_token=${issuedCsrf}`]);

      assert.strictEqual(secondRes.status, 200);
      const secondSetCookies = extractCookieEntries(secondRes.headers["set-cookie"]);
      assert.strictEqual(
        secondSetCookies.find((c) => c.startsWith("ms_csrf_token=")),
        undefined,
      );
    },
  );

  await t.test("POST /api/v1/auth/logout clears both modelscript_token and ms_csrf_token", async () => {
    const res = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", [`modelscript_token=${sessionToken}`, `ms_csrf_token=${csrfToken}`])
      .set("X-CSRF-Token", csrfToken);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.success, true);

    const setCookies = extractCookieEntries(res.headers["set-cookie"]);
    const clearedSession = setCookies.find((c) => c.startsWith("modelscript_token="));
    const clearedCsrf = setCookies.find((c) => c.startsWith("ms_csrf_token="));

    assert.ok(clearedSession, "Expected modelscript_token clear Set-Cookie header");
    assert.ok(
      clearedSession.includes("modelscript_token=;") ||
        clearedSession.includes("Max-Age=0") ||
        clearedSession.includes("Expires="),
    );

    assert.ok(clearedCsrf, "Expected ms_csrf_token clear Set-Cookie header");
    assert.ok(
      clearedCsrf.includes("ms_csrf_token=;") || clearedCsrf.includes("Max-Age=0") || clearedCsrf.includes("Expires="),
    );
  });
});
