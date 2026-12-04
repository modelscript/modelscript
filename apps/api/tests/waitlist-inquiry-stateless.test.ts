// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { defaultMailer } from "../src/services/mailer.js";
import { LibraryStorage } from "../src/storage.js";
import { verifyCaptchaToken } from "../src/util/captcha.js";

function snapshotTableCounts(db: LibraryDatabase): Record<string, number> {
  const tables = db.db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all() as Array<{ name: string }>;
  const counts: Record<string, number> = {};
  for (const { name } of tables) {
    const escaped = name.replace(/"/g, '""');
    const row = db.db.prepare(`SELECT COUNT(*) AS count FROM "${escaped}"`).get() as { count: number };
    counts[name] = row.count;
  }
  return counts;
}

function snapshotFilesRecursive(rootDir: string): Array<{ relPath: string; size: number }> {
  if (!fs.existsSync(rootDir)) return [];
  const entries: Array<{ relPath: string; size: number }> = [];
  const walk = (dir: string) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, item.name);
      if (item.isDirectory()) {
        walk(fullPath);
      } else if (item.isFile()) {
        const stat = fs.statSync(fullPath);
        entries.push({
          relPath: path.relative(rootDir, fullPath),
          size: stat.size,
        });
      }
    }
  };
  walk(rootDir);
  entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return entries;
}

test("Stateless WaitlistCapture forms work with strict feature flags & zero DB/file-store writes", async (t) => {
  const prevStrict = process.env["FEATURE_FLAG_TEST_STRICT"];
  const prevSecret = process.env["TURNSTILE_SECRET_KEY"];
  const prevSiteKey = process.env["TURNSTILE_SITE_KEY"];

  process.env["FEATURE_FLAG_TEST_STRICT"] = "true";
  process.env["TURNSTILE_SECRET_KEY"] = "mock-turnstile-secret";
  process.env["TURNSTILE_SITE_KEY"] = "0x4AAAAAAA_test_site_key";

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-waitlist-stateless-test-"));
  const dbDir = path.join(tmpDir, "db");
  const storageDir = path.join(tmpDir, "storage");
  const db = new LibraryDatabase(dbDir);
  const storage = new LibraryStorage(storageDir);
  const app = createApp({ database: db, storage });

  t.after(() => {
    if (prevStrict === undefined) delete process.env["FEATURE_FLAG_TEST_STRICT"];
    else process.env["FEATURE_FLAG_TEST_STRICT"] = prevStrict;

    if (prevSecret === undefined) delete process.env["TURNSTILE_SECRET_KEY"];
    else process.env["TURNSTILE_SECRET_KEY"] = prevSecret;

    if (prevSiteKey === undefined) delete process.env["TURNSTILE_SITE_KEY"];
    else process.env["TURNSTILE_SITE_KEY"] = prevSiteKey;

    try {
      if (app.locals.decayWorkerInterval) clearInterval(app.locals.decayWorkerInterval);
      if (app.locals.rssWorkerInterval) clearInterval(app.locals.rssWorkerInterval);
      if (app.locals.logPurgeInterval) clearInterval(app.locals.logPurgeInterval);
      if (app.locals.federationWorker) app.locals.federationWorker.stop();
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  // 1. Config endpoint is reachable for anonymous visitors even when `invites` flag is disabled
  const cfgRes = await request(app).get("/api/v1/waitlist/config").expect(200);
  assert.strictEqual(cfgRes.body.turnstileEnabled, true);
  assert.strictEqual(cfgRes.body.turnstileSiteKey, "0x4AAAAAAA_test_site_key");

  // 2. Persistent DB waitlist endpoint remains gated when `invites` flag is disabled
  await request(app).post("/api/v1/waitlist/apply").send({ email: "engineer@example.org" }).expect(404);

  // Snapshot DB row counts & file-store state before both form submissions
  const beforeCounts = snapshotTableCounts(db);
  assert.strictEqual(beforeCounts["waitlist_submissions"], 0);
  const beforeStorageFiles = snapshotFilesRecursive(storageDir);
  const beforeNonDbFiles = snapshotFilesRecursive(tmpDir).filter((f) => !f.relPath.startsWith(`db${path.sep}`));

  defaultMailer.clearSentMails();

  // 3. "Request an Enterprise Appliance evaluation or early access" (PricingPlans.vue)
  // Also send a session cookie without X-CSRF-Token to verify same-origin logged-in users are not blocked
  const enterpriseRes = await request(app)
    .post("/api/v1/waitlist/inquiry")
    .set("Cookie", "modelscript_token=dummy.session.cookie")
    .send({
      email: "lead@utility-grid.org",
      fullName: "Ada Lovelace",
      organization: "National Grid Lab",
      discipline: "Power Grids (PSS/E, PSCAD, OpenDSS)",
      statement: "Evaluating air-gapped Docker appliance with SAML SSO and Slurm.",
      plan: "enterprise",
      source: "pricing",
      captchaToken: "mock-valid-token",
    })
    .expect(200);
  assert.strictEqual(enterpriseRes.body.success, true);

  // 4. "Get early access to ModelScript Network & release updates" (HomeCta.vue)
  const homeCtaRes = await request(app)
    .post("/api/v1/waitlist/inquiry")
    .send({
      email: "researcher@university.edu",
      discipline: "Modelica / Multi-Domain",
      plan: "early-access",
      source: "home-cta",
      captchaToken: "mock-valid-token",
    })
    .expect(200);
  assert.strictEqual(homeCtaRes.body.success, true);

  // 5. "Get in touch with the ModelScript team" (contact.md)
  const contactRes = await request(app)
    .post("/api/v1/waitlist/inquiry")
    .send({
      email: "partner@aerospace.com",
      fullName: "Grace Hopper",
      organization: "Aero Systems Lab",
      discipline: "Aerospace / Robotics / Multibody",
      statement: "Exploring a design-partner pilot for SysML v2 and Modelica co-simulation.",
      plan: "design-partner",
      source: "contact",
      captchaToken: "mock-valid-token",
    })
    .expect(200);
  assert.strictEqual(contactRes.body.success, true);

  // 6. Verify all three inquiries were dispatched via mailer
  const sentMails = defaultMailer.getSentMails();
  assert.strictEqual(sentMails.length, 3);

  const enterpriseMail = sentMails[0]!;
  assert.strictEqual(enterpriseMail.replyTo, "lead@utility-grid.org");
  assert.strictEqual(enterpriseMail.subject, "[ModelScript enterprise] National Grid Lab");
  assert.match(enterpriseMail.text, /from pricing/);
  assert.match(enterpriseMail.text, /Name:\s+Ada Lovelace/);
  assert.match(enterpriseMail.text, /Organization:\s+National Grid Lab/);
  assert.match(enterpriseMail.text, /Domain:\s+Power Grids \(PSS\/E, PSCAD, OpenDSS\)/);
  assert.match(enterpriseMail.text, /Evaluating air-gapped Docker appliance/);

  const homeCtaMail = sentMails[1]!;
  assert.strictEqual(homeCtaMail.replyTo, "researcher@university.edu");
  assert.strictEqual(homeCtaMail.subject, "[ModelScript early-access] researcher@university.edu");
  assert.match(homeCtaMail.text, /from home-cta/);
  assert.match(homeCtaMail.text, /Domain:\s+Modelica \/ Multi-Domain/);

  const contactMail = sentMails[2]!;
  assert.strictEqual(contactMail.replyTo, "partner@aerospace.com");
  assert.strictEqual(contactMail.subject, "[ModelScript design-partner] Aero Systems Lab");
  assert.match(contactMail.text, /from contact/);
  assert.match(contactMail.text, /Name:\s+Grace Hopper/);
  assert.match(contactMail.text, /Organization:\s+Aero Systems Lab/);
  assert.match(contactMail.text, /Domain:\s+Aerospace \/ Robotics \/ Multibody/);
  assert.match(contactMail.text, /Exploring a design-partner pilot/);

  // 7. Verify ZERO database writes across every SQLite table
  const afterCounts = snapshotTableCounts(db);
  assert.strictEqual(afterCounts["waitlist_submissions"], 0);
  assert.deepStrictEqual(afterCounts, beforeCounts);
  assert.strictEqual(db.getWaitlistSubmissions({ limit: 100 }).length, 0);

  // 8. Verify ZERO file-store writes
  const afterStorageFiles = snapshotFilesRecursive(storageDir);
  const afterNonDbFiles = snapshotFilesRecursive(tmpDir).filter((f) => !f.relPath.startsWith(`db${path.sep}`));
  assert.deepStrictEqual(afterStorageFiles, beforeStorageFiles);
  assert.deepStrictEqual(afterNonDbFiles, beforeNonDbFiles);
});

test("verifyCaptchaToken enforces Turnstile hostname validation against configured domains", async () => {
  const prevEnv = {
    NODE_ENV: process.env["NODE_ENV"],
    PUBLIC_URL: process.env["PUBLIC_URL"],
    DOCS_DOMAIN: process.env["DOCS_DOMAIN"],
    CORS_ALLOWED_ORIGINS: process.env["CORS_ALLOWED_ORIGINS"],
  };
  const originalFetch = globalThis.fetch;

  let mockResponseBody: Record<string, unknown> = { success: true, hostname: "modelscript.org" };
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(mockResponseBody), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

  process.env["NODE_ENV"] = "production";
  process.env["PUBLIC_URL"] = "https://modelscript.net";
  process.env["DOCS_DOMAIN"] = "modelscript.org";
  process.env["CORS_ALLOWED_ORIGINS"] = "https://modelscript.net,https://modelscript.org";

  try {
    mockResponseBody = { success: true, hostname: "modelscript.org" };
    const orgRes = await verifyCaptchaToken("real-token", "203.0.113.10", "0x4AAAAAAA_real_secret");
    assert.deepStrictEqual(orgRes, { success: true });

    mockResponseBody = { success: true, hostname: "modelscript.net" };
    const netRes = await verifyCaptchaToken("real-token", "203.0.113.10", "0x4AAAAAAA_real_secret");
    assert.deepStrictEqual(netRes, { success: true });

    mockResponseBody = { success: true, hostname: "attacker.example" };
    const mismatchRes = await verifyCaptchaToken("real-token", "203.0.113.10", "0x4AAAAAAA_real_secret");
    assert.strictEqual(mismatchRes.success, false);
    assert.match(mismatchRes.error || "", /hostname mismatch/i);

    mockResponseBody = { success: true };
    const missingHostRes = await verifyCaptchaToken("real-token", "203.0.113.10", "0x4AAAAAAA_real_secret");
    assert.strictEqual(missingHostRes.success, false);
    assert.match(missingHostRes.error || "", /hostname mismatch/i);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
    }
  }
});
