// SPDX-License-Identifier: AGPL-3.0-or-later

import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";
process.env["FEATURE_FLAG_TEST_STRICT"] = "false";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, SESSION_JWT_AUDIENCE, SESSION_JWT_ISSUER } from "../src/middleware/auth-middleware.js";
import { defaultMailer } from "../src/services/mailer.js";
import { LibraryStorage } from "../src/storage.js";

test("Admin API Security & RBAC Hardening Regressions", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "admin-hardening-"));
  const db = new LibraryDatabase(path.join(tmpDir, "db"));
  const storage = new LibraryStorage(path.join(tmpDir, "storage"));
  const app = createApp({ database: db, storage, enableWorkers: false });

  t.after(() => {
    try {
      if (app.locals["decayWorkerInterval"]) clearInterval(app.locals["decayWorkerInterval"] as NodeJS.Timeout);
      if (app.locals["rssWorkerInterval"]) clearInterval(app.locals["rssWorkerInterval"] as NodeJS.Timeout);
      if (app.locals["logPurgeInterval"]) clearInterval(app.locals["logPurgeInterval"] as NodeJS.Timeout);
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  const adminPasswordHash = await bcrypt.hash("AdminSuperSecret123!", 10);
  const adminUser = db.createUser("root_admin", "root@modelscript.test", adminPasswordHash, {
    accountType: "admin",
    emailVerified: true,
    status: "active",
  });
  const modUser = db.createUser("site_mod", "mod@modelscript.test", "hash_mod", {
    accountType: "user",
    emailVerified: true,
    status: "active",
  });
  db.moderateUserAccount(modUser.id, { role: "moderator" });

  const audUser = db.createUser("site_auditor", "aud@modelscript.test", "hash_aud", {
    accountType: "user",
    emailVerified: true,
    status: "active",
  });
  db.moderateUserAccount(audUser.id, { role: "auditor" });

  const regularUser = db.createUser("member_one", "member@modelscript.test", "hash_mem", {
    accountType: "user",
    emailVerified: true,
    status: "active",
  });

  const ssoAdmin = db.createUser("sso_admin", "sso-admin@modelscript.test", null, {
    accountType: "admin",
    emailVerified: true,
    status: "active",
  });

  const signUserJwt = (u: { id: number; username: string; email: string }, role: string) =>
    jwt.sign({ id: u.id, username: u.username, email: u.email, role, accountType: role }, JWT_SECRET, {
      expiresIn: "1h",
      issuer: SESSION_JWT_ISSUER,
      audience: SESSION_JWT_AUDIENCE,
    });

  const adminToken = signUserJwt(adminUser, "admin");
  const modToken = signUserJwt(modUser, "moderator");
  const audToken = signUserJwt(audUser, "auditor");
  const ssoAdminToken = signUserJwt(ssoAdmin, "admin");

  // Create a read-only PAT for root_admin
  const rawReadPat = "ms_pat_readonly_test_token_123456";
  const patHash = crypto.createHash("sha256").update(rawReadPat).digest("hex");
  db.db
    .prepare(
      `INSERT INTO api_tokens (user_id, name, token_hash, token_prefix, scopes, created_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))`,
    )
    .run(adminUser.id, "read-only", patHash, "ms_pat_read", JSON.stringify(["read"]));

  // Mark instance setup completed
  db.markSetupCompleted(adminUser.id);

  await t.test("1. Scoped read-only PAT cannot call /setup/reset or /setup/complete", async () => {
    const resetRes = await request(app)
      .post("/api/v1/setup/reset")
      .set("Authorization", `Bearer ${rawReadPat}`)
      .send({});
    assert.strictEqual(resetRes.status, 403);

    const completeRes = await request(app)
      .post("/api/v1/setup/complete")
      .set("Authorization", `Bearer ${rawReadPat}`)
      .send({
        admin: {
          username: "root_admin",
          email: "root@modelscript.test",
          password: "HijackedPassword123!",
        },
      });
    assert.strictEqual(completeRes.status, 403);
  });

  await t.test("2. GET /api/v1/setup/status hides sensitive details from unauthenticated callers", async () => {
    db.updateInstanceSettings(
      { autoFilterKeywords: ["secret_filter_term"], allowedEmailDomains: ["corp.local"] },
      adminUser.id,
    );

    const anonStatus = await request(app).get("/api/v1/setup/status").expect(200);
    assert.strictEqual(anonStatus.body.setupCompleted, true);
    assert.strictEqual(anonStatus.body.userCount, undefined);
    assert.strictEqual(anonStatus.body.settings.autoFilterKeywords, undefined);
    assert.strictEqual(anonStatus.body.settings.allowedEmailDomains, undefined);
    assert.ok(Array.isArray(anonStatus.body.preflight.checks));
    for (const check of anonStatus.body.preflight.checks as Array<{ id: string; detail?: string }>) {
      assert.strictEqual(check.detail, undefined);
      assert.notStrictEqual(check.id, "jwt_secret");
    }

    const adminStatus = await request(app)
      .get("/api/v1/setup/status")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    assert.ok(Array.isArray(adminStatus.body.settings.autoFilterKeywords));
  });

  await t.test("3. POST /api/v1/admin/sudo/verify does not lock out when requireAdmin2FA is enabled", async () => {
    db.updateInstanceSettings({ requireAdmin2FA: true }, adminUser.id);
    const sudoRes = await request(app)
      .post("/api/v1/admin/sudo/verify")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-enforce-admin-2fa", "true")
      .send({ password: "AdminSuperSecret123!" })
      .expect(200);
    assert.ok(sudoRes.body.sudoToken);

    const ssoRes = await request(app)
      .post("/api/v1/admin/sudo/verify")
      .set("Authorization", `Bearer ${ssoAdminToken}`)
      .send({ password: "anything" });
    assert.strictEqual(ssoRes.status, 403);
    assert.strictEqual(ssoRes.body.code, "SUDO_SSO_REAUTH_REQUIRED");
  });

  await t.test("4. verifyAdminSudo rejects weak/forged sudo tokens and gates high-impact admin routes", async () => {
    const sudoRes = await request(app)
      .post("/api/v1/admin/sudo/verify")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ password: "AdminSuperSecret123!" })
      .expect(200);
    const validSudoToken = sudoRes.body.sudoToken as string;

    // Token missing scope/purpose/issuer/audience must be rejected
    const weakSudoToken = jwt.sign({ id: adminUser.id, sudo: true }, JWT_SECRET, { expiresIn: "15m" });

    const gatedCalls = [
      () => request(app).post("/api/v1/admin/invites").send({ assignedRole: "admin" }),
      () => request(app).post(`/api/v1/admin/users/${regularUser.id}/credits`).send({ amount: 100 }),
      () => request(app).post("/api/v1/admin/audit-logs/redact-expired").send({ retentionDays: 30 }),
      () => request(app).post("/api/v1/admin/analytics/prune").send({ retainDays: 90 }),
      () => request(app).patch("/api/v1/admin/flags/community_social").send({ isEnabled: true }),
      () => request(app).get("/api/v1/admin/bundle/export"),
      () =>
        request(app).post("/api/v1/admin/federation/circuit-break").send({ domain: "bad.example", tier: "suspend" }),
      () => request(app).post("/api/v1/admin/email/test-connection").send({ driver: "console" }),
    ];

    for (const makeReq of gatedCalls) {
      const noSudo = await makeReq().set("Authorization", `Bearer ${adminToken}`).set("x-enforce-sudo", "true");
      assert.strictEqual(noSudo.status, 403, `Expected 403 without sudo token, got ${noSudo.status}`);

      const weakSudo = await makeReq()
        .set("Authorization", `Bearer ${adminToken}`)
        .set("x-enforce-sudo", "true")
        .set("x-admin-sudo-token", weakSudoToken);
      assert.strictEqual(weakSudo.status, 403, `Expected 403 for weak sudo token, got ${weakSudo.status}`);
    }

    // Valid sudo token works on gated route
    const okInvite = await request(app)
      .post("/api/v1/admin/invites")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-enforce-sudo", "true")
      .set("x-admin-sudo-token", validSudoToken)
      .send({ assignedRole: "user", maxUses: 1 })
      .expect(201);
    assert.ok(okInvite.body.invite.code);
  });

  await t.test("5. Audit logs do not persist sudoToken, cloudflareTunnelToken, or plaintext invite codes", async () => {
    const sudoRes = await request(app)
      .post("/api/v1/admin/sudo/verify")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ password: "AdminSuperSecret123!" })
      .expect(200);
    const sudoToken = sudoRes.body.sudoToken as string;

    await request(app)
      .patch("/api/v1/admin/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        instanceName: "Hardened Hub",
        cloudflareTunnelToken: "secret-cf-tunnel-token-xyz",
        sudoToken,
      })
      .expect(200);

    await request(app)
      .put("/api/v1/admin/email/config")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ driver: "console", sudoToken })
      .expect(200);

    const inviteRes = await request(app)
      .post("/api/v1/admin/invites")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ assignedRole: "admin", maxUses: 1 })
      .expect(201);
    const createdCode = inviteRes.body.invite.code as string;

    const logsRes = await request(app)
      .get("/api/v1/admin/audit-logs?limit=20")
      .set("Authorization", `Bearer ${audToken}`)
      .expect(200);

    const serializedLogs = JSON.stringify(logsRes.body.logs);
    assert.ok(!serializedLogs.includes(sudoToken), "sudoToken must not appear in audit logs");
    assert.ok(!serializedLogs.includes("secret-cf-tunnel-token-xyz"), "cloudflareTunnelToken must be redacted");
    assert.ok(!serializedLogs.includes(createdCode), "plaintext invite code must not appear in audit logs");
  });

  await t.test("6. Email outbox redacts tokens and test-connection protects SMTP_PASS and private IPs", async () => {
    const prevSmtpPass = process.env["SMTP_PASS"];
    const prevSmtpHost = process.env["SMTP_HOST"];
    const prevLiveTest = process.env["SMTP_LIVE_TEST"];
    try {
      process.env["SMTP_HOST"] = "mail.trusted.example";
      process.env["SMTP_PASS"] = "super-secret-smtp-password";

      // Invalid port -> 400
      await request(app)
        .post("/api/v1/admin/email/test-connection")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ driver: "smtp", smtpHost: "attacker.example", smtpPort: 99999 })
        .expect(400);

      // Private IP blocked when live DNS resolution runs
      process.env["SMTP_LIVE_TEST"] = "true";
      const ssrfDiag = await defaultMailer.testConnection({
        driver: "smtp",
        smtpHost: "169.254.169.254",
        smtpPort: 25,
      });
      assert.strictEqual(ssrfDiag.success, false);
      assert.ok(ssrfDiag.steps.some((s) => s.step === "dns" && s.status === "error" && s.detail.includes("Blocked")));
    } finally {
      if (prevSmtpPass === undefined) delete process.env["SMTP_PASS"];
      else process.env["SMTP_PASS"] = prevSmtpPass;
      if (prevSmtpHost === undefined) delete process.env["SMTP_HOST"];
      else process.env["SMTP_HOST"] = prevSmtpHost;
      if (prevLiveTest === undefined) delete process.env["SMTP_LIVE_TEST"];
      else process.env["SMTP_LIVE_TEST"] = prevLiveTest;
    }

    await defaultMailer.sendPasswordResetEmail("member@modelscript.test", "member_one", "reset_secret_token_999");
    const outboxRes = await request(app)
      .get("/api/v1/admin/email/outbox")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    const outboxJson = JSON.stringify(outboxRes.body.items);
    assert.ok(!outboxJson.includes("reset_secret_token_999"), "outbox response must redact password reset tokens");
    assert.ok(outboxJson.includes("[REDACTED]"));
  });

  await t.test("7. Moderator RBAC boundaries and auditor settings isolation", async () => {
    // Moderator cannot trip federation circuit breaker
    await request(app)
      .post("/api/v1/admin/federation/circuit-break")
      .set("Authorization", `Bearer ${modToken}`)
      .send({ domain: "peer.example", tier: "suspend" })
      .expect(403);

    // Moderator cannot restore an admin account or suspend domains via report resolve
    const adminReport = db.createContentReport(regularUser.id, {
      targetUserId: adminUser.id,
      reason: "test",
    });
    await request(app)
      .post(`/api/v1/admin/moderation/reports/${adminReport.id}/resolve`)
      .set("Authorization", `Bearer ${modToken}`)
      .send({ status: "resolved", action: "restore_user" })
      .expect(403);

    const domainReport = db.createContentReport(regularUser.id, {
      targetUserId: regularUser.id,
      reason: "spam",
    });
    await request(app)
      .post(`/api/v1/admin/moderation/reports/${domainReport.id}/resolve`)
      .set("Authorization", `Bearer ${modToken}`)
      .send({ status: "resolved", action: "suspend_domain", domain: "innocent.example" })
      .expect(403);

    // Moderator cannot issue warning against admin
    await request(app)
      .post(`/api/v1/admin/users/${adminUser.id}/warnings`)
      .set("Authorization", `Bearer ${modToken}`)
      .send({ action: "none", text: "Test warning" })
      .expect(403);

    // Auditor does not receive sensitive admin settings on GET /admin/system
    const sysRes = await request(app)
      .get("/api/v1/admin/system")
      .set("Authorization", `Bearer ${audToken}`)
      .expect(200);
    assert.strictEqual(sysRes.body.settings.autoFilterKeywords, undefined);
    assert.strictEqual(sysRes.body.settings.allowedEmailDomains, undefined);
  });

  await t.test("8. retentionDays / retainDays validation and audit logging on redaction", async () => {
    for (const badVal of [-5, "", "invalid", 1.5]) {
      await request(app)
        .post("/api/v1/admin/audit-logs/redact-expired")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ retentionDays: badVal })
        .expect(400);
    }

    for (const badVal of [0, -5, "", "invalid", 1.5]) {
      await request(app)
        .post("/api/v1/admin/analytics/prune")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ retainDays: badVal })
        .expect(400);
    }

    await request(app)
      .post("/api/v1/admin/audit-logs/redact-expired")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ retentionDays: 30 })
      .expect(200);

    const redactLogs = db.getAuditLogs(10, 0, "admin.audit_logs_redacted");
    assert.ok(redactLogs.length >= 1, "redact-expired must write an audit log entry");

    // Pageview endpoint handles literal JSON "null" safely with 400 instead of 500
    await request(app).post("/api/v1/analytics/pageview").set("Content-Type", "text/plain").send("null").expect(400);
  });
});
