// SPDX-License-Identifier: AGPL-3.0-or-later

import bcrypt from "bcryptjs";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { LibraryStorage } from "../src/storage.js";

test("Phase 3 Enterprise & Compliance Maturity Suite (TOTP 410 Gone)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "phase3-auth-test-"));
  const db = new LibraryDatabase(path.join(tmpDir, "db"));
  const storage = new LibraryStorage(path.join(tmpDir, "storage"));
  const app = createApp({ database: db, storage });

  t.after(() => {
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  const passwordHash = bcrypt.hashSync("SecurePassword123!", 10);
  const user = db.createUser("totp_user", "totp@modelscript.org", passwordHash, {
    emailVerified: true,
    initialCredits: 100,
    status: "active",
  });

  let sessionToken = "";
  let csrfToken = "";

  await t.test("Login succeeds, sets HttpOnly cookie + CSRF cookie, and logs audit events", async () => {
    await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "totp@modelscript.org", password: "WrongPassword!" })
      .expect(401);

    const res = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "totp@modelscript.org", password: "SecurePassword123!" })
      .expect(200);

    assert.strictEqual(res.body.requires2FA, undefined);
    assert.ok(res.body.token);
    assert.strictEqual(res.body.user.totp_enabled, false);
    sessionToken = res.body.token;

    const cookies = res.headers["set-cookie"];
    assert.ok(cookies);
    const cookieList = Array.isArray(cookies) ? cookies : [cookies];
    const cookieStr = cookieList.join("; ");
    assert.ok(cookieStr.includes("modelscript_token="));
    assert.ok(cookieStr.includes("HttpOnly"));
    const csrfCookieEntry = cookieList.find((c) => c.startsWith("ms_csrf_token="));
    assert.ok(csrfCookieEntry, "Expected ms_csrf_token Set-Cookie header");
    csrfToken = decodeURIComponent(csrfCookieEntry.split(";")[0]!.slice("ms_csrf_token=".length));
  });

  await t.test("TOTP 2FA endpoints return 410 Gone", async () => {
    await request(app).post("/api/v1/auth/2fa/setup").set("Authorization", `Bearer ${sessionToken}`).expect(410);
    await request(app)
      .post("/api/v1/auth/2fa/verify")
      .set("Authorization", `Bearer ${sessionToken}`)
      .send({ code: "123456" })
      .expect(410);
    await request(app).post("/api/v1/auth/2fa/challenge").send({ tempToken: sessionToken, code: "123456" }).expect(410);
    await request(app)
      .post("/api/v1/auth/2fa/disable")
      .set("Authorization", `Bearer ${sessionToken}`)
      .send({ password: "SecurePassword123!" })
      .expect(410);
  });

  await t.test("Cookie auth works and POST /api/v1/auth/logout clears session cookie", async () => {
    const meRes = await request(app)
      .get("/api/v1/auth/me")
      .set("Cookie", `modelscript_token=${sessionToken}`)
      .expect(200);
    assert.strictEqual(meRes.body.user.username, "totp_user");

    const logoutRes = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", [`modelscript_token=${sessionToken}`, `ms_csrf_token=${csrfToken}`])
      .set("X-CSRF-Token", csrfToken)
      .expect(200);

    assert.strictEqual(logoutRes.body.success, true);
    const setCookie = logoutRes.headers["set-cookie"];
    assert.ok(setCookie);
    const cookieStr = Array.isArray(setCookie) ? setCookie.join("; ") : setCookie;
    assert.ok(
      cookieStr.includes("modelscript_token=;") || cookieStr.includes("Max-Age=0") || cookieStr.includes("Expires="),
    );
  });

  await t.test("Audit log trail captures login/logout events with actorId and ip_address", () => {
    const logs = db.getAuditLogs(100);
    const actions = logs.map((l: { action: string }) => l.action);
    assert.ok(actions.includes("auth_login_success"));
    assert.ok(actions.includes("auth_login_failure"));
    assert.ok(actions.includes("auth_logout"));
    const loginLog = logs.find((l: { action: string }) => l.action === "auth_login_success") as
      { actor_id: number; ip_address: string } | undefined;
    assert.strictEqual(loginLog?.actor_id, user.id);
    assert.ok(loginLog?.ip_address);
  });
});
