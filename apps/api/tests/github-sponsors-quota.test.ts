// SPDX-License-Identifier: AGPL-3.0-or-later

import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET } from "../src/middleware/auth-middleware.js";
import { getComputeProfile } from "../src/services/hpc/compute-profiles.js";
import { defaultGitHubSponsorsQuotaService } from "../src/services/hpc/github-sponsors-quota.js";
import { checkComputeQuota, checkJobWalletDrain } from "../src/services/hpc/quota-guard.js";
import { LibraryStorage } from "../src/storage.js";
import { makePublicPlaceholderEmail, verifyPublicDbSafety } from "../src/util/public-db-mode.js";

test("GitHub Sponsors HPC Compute Quotas (Zero Free HPC)", async (t) => {
  const prevEdition = process.env["MSX_EDITION"];
  const prevMasterKey = process.env["MSX_MASTER_KEY"];
  const prevWebhookSecret = process.env["GITHUB_SPONSORS_WEBHOOK_SECRET"];
  const prevSponsorsToken = process.env["GITHUB_SPONSORS_TOKEN"];

  process.env["MSX_EDITION"] = "fe";
  process.env["MSX_MASTER_KEY"] = "test-master-key-at-least-32-characters-long-1234";
  process.env["GITHUB_SPONSORS_WEBHOOK_SECRET"] = "test-sponsors-webhook-secret";
  process.env["GITHUB_SPONSORS_TOKEN"] = "ghp_test_sponsors_token";

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-sponsors-quota-test-"));
  const db = new LibraryDatabase(path.join(tmpDir, "db"));
  const storage = new LibraryStorage(path.join(tmpDir, "storage"));
  const app = createApp({ database: db, storage });

  const alice = db.registerFederatedUser(
    "sponsor_alice",
    makePublicPlaceholderEmail("github", "5001"),
    "github",
    "5001",
  );
  const bob = db.registerFederatedUser("free_bob", makePublicPlaceholderEmail("github", "5002"), "github", "5002");

  t.after(() => {
    defaultGitHubSponsorsQuotaService.clearSponsorsForTest();
    if (prevEdition === undefined) delete process.env["MSX_EDITION"];
    else process.env["MSX_EDITION"] = prevEdition;
    if (prevMasterKey === undefined) delete process.env["MSX_MASTER_KEY"];
    else process.env["MSX_MASTER_KEY"] = prevMasterKey;
    if (prevWebhookSecret === undefined) delete process.env["GITHUB_SPONSORS_WEBHOOK_SECRET"];
    else process.env["GITHUB_SPONSORS_WEBHOOK_SECRET"] = prevWebhookSecret;
    if (prevSponsorsToken === undefined) delete process.env["GITHUB_SPONSORS_TOKEN"];
    else process.env["GITHUB_SPONSORS_TOKEN"] = prevSponsorsToken;
    try {
      db.close();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  await t.test("free users have zero server-side HPC compute and are pointed to browser WASM + Sponsors", () => {
    defaultGitHubSponsorsQuotaService.clearSponsorsForTest();
    const res = checkComputeQuota(bob.id, "standard", db);
    assert.equal(res.allowed, false);
    assert.equal(res.userBalance, 0);
    assert.match(res.reason || "", /GitHub Sponsors/i);
    assert.match(res.reason || "", /WASM/i);
  });

  await t.test("$1/mo Starter sponsor allows CPU jobs, blocks GPU, and enforces concurrency + monthly CPU caps", () => {
    defaultGitHubSponsorsQuotaService.clearSponsorsForTest();
    defaultGitHubSponsorsQuotaService.setSponsorForTest("5001", 1, "sponsor_alice");

    const okCpu = checkComputeQuota(alice.id, "standard", db, 0.05);
    assert.equal(okCpu.allowed, true);

    const deniedGpu = checkComputeQuota(alice.id, "gpu-a100", db, 0.05);
    assert.equal(deniedGpu.allowed, false);
    assert.match(deniedGpu.reason || "", /Pro \(\$50\+\/mo\)/i);

    // Concurrency limit = 1 for Starter tier
    const runningJob = db.db
      .prepare(`INSERT INTO jobs (name, status, type, compute_profile, cpu_seconds, user_id) VALUES (?, ?, ?, ?, ?, ?)`)
      .run("CAE SU2 Run", "RUNNING", "SIMULATE", "standard", 60, alice.id);
    const blockedConcurrent = checkComputeQuota(alice.id, "standard", db, 0.05);
    assert.equal(blockedConcurrent.allowed, false);
    assert.match(blockedConcurrent.reason || "", /Concurrent HPC job limit reached/i);

    // Mark job completed with 1750s used (Starter cap is 1800s; standard needs 0.05*3600*4 = 720s)
    db.db
      .prepare(`UPDATE jobs SET status = 'SUCCESS', cpu_seconds = 1750 WHERE id = ?`)
      .run(runningJob.lastInsertRowid);
    const blockedExhausted = checkComputeQuota(alice.id, "standard", db, 0.05);
    assert.equal(blockedExhausted.allowed, false);
    assert.match(blockedExhausted.reason || "", /Monthly CPU quota exhausted/i);
  });

  await t.test(
    "webhook upgrades, pending changes, cancellations, and HMAC verification work without SQLite state",
    async () => {
      // Sign helper
      const signBody = (bodyObj: unknown) => {
        const raw = JSON.stringify(bodyObj);
        const sig = `sha256=${crypto.createHmac("sha256", "test-sponsors-webhook-secret").update(raw).digest("hex")}`;
        return { raw, sig };
      };

      // Invalid signature rejected with 401
      const badRes = await request(app)
        .post("/api/v1/public-db/sponsors/webhook")
        .set("X-Hub-Signature-256", "sha256=deadbeef")
        .send({ action: "created" });
      assert.equal(badRes.status, 401);

      // Upgrade Alice from $1 to $50 (Pro tier: 180,000 CPU-s, GPU enabled) -> immediately unlocks quota
      const upgradePayload = {
        action: "tier_changed",
        sponsorship: {
          sponsor: { id: 5001, login: "sponsor_alice" },
          tier: { monthly_price_in_dollars: 50 },
        },
      };
      const upSigned = signBody(upgradePayload);
      const upRes = await request(app)
        .post("/api/v1/public-db/sponsors/webhook")
        .set("X-Hub-Signature-256", upSigned.sig)
        .set("Content-Type", "application/json")
        .send(upSigned.raw);
      assert.equal(upRes.status, 200);
      assert.equal(upRes.body.handled, true);

      assert.equal(checkComputeQuota(alice.id, "gpu-a100", db, 0.05).allowed, true);

      // Authenticated GET /api/v1/public-db/sponsors/quota reflects Pro tier + 1750s usage from jobs
      const aliceToken = jwt.sign(
        { id: alice.id, username: alice.username, email: alice.email, tokenVersion: 1 },
        JWT_SECRET,
        { expiresIn: "1h" },
      );
      const quotaRes = await request(app)
        .get("/api/v1/public-db/sponsors/quota")
        .set("Authorization", `Bearer ${aliceToken}`);
      assert.equal(quotaRes.status, 200);
      assert.equal(quotaRes.body.tier.id, "pro");
      assert.equal(quotaRes.body.usage.cpuSecondsUsed, 1750);

      // pending_cancellation keeps Pro tier active until cycle ends
      const pendingCancelPayload = {
        action: "pending_cancellation",
        sponsorship: {
          sponsor: { id: 5001, login: "sponsor_alice" },
          tier: { monthly_price_in_dollars: 50 },
        },
      };
      const pendSigned = signBody(pendingCancelPayload);
      const pendRes = await request(app)
        .post("/api/v1/public-db/sponsors/webhook")
        .set("X-Hub-Signature-256", pendSigned.sig)
        .set("Content-Type", "application/json")
        .send(pendSigned.raw);
      assert.equal(pendRes.status, 200);
      assert.equal(checkComputeQuota(alice.id, "gpu-a100", db, 0.05).allowed, true);

      // cancelled reverts Alice to Free (new jobs blocked, in-flight job drain still respects wall-clock only)
      const cancelPayload = {
        action: "cancelled",
        sponsorship: {
          sponsor: { id: 5001, login: "sponsor_alice" },
          tier: { monthly_price_in_dollars: 50 },
        },
      };
      const cancelSigned = signBody(cancelPayload);
      const cancelRes = await request(app)
        .post("/api/v1/public-db/sponsors/webhook")
        .set("X-Hub-Signature-256", cancelSigned.sig)
        .set("Content-Type", "application/json")
        .send(cancelSigned.raw);
      assert.equal(cancelRes.status, 200);
      assert.equal(checkComputeQuota(alice.id, "standard", db, 0.05).allowed, false);

      const drain = checkJobWalletDrain(alice.id, db, 120, getComputeProfile("standard"));
      assert.equal(drain.hasBalance, true);
    },
  );

  await t.test("syncFromGitHub populates tiers and preserves stale cache on API failure", async () => {
    defaultGitHubSponsorsQuotaService.clearSponsorsForTest();

    const okSync = await defaultGitHubSponsorsQuotaService.syncFromGitHub(async () => {
      return new Response(
        JSON.stringify({
          data: {
            repositoryOwner: {
              sponsorshipsAsMaintainer: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    isActive: true,
                    tier: { monthlyPriceInDollars: 10 },
                    sponsorEntity: { databaseId: 5001, login: "sponsor_alice" },
                  },
                ],
              },
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    assert.equal(okSync.ok, true);
    assert.equal(okSync.sponsorCount, 1);
    assert.equal(defaultGitHubSponsorsQuotaService.getUserTier(db, alice.id).tier.id, "supporter");

    // Simulate GitHub GraphQL 502 outage — cached map must stay intact
    const failSync = await defaultGitHubSponsorsQuotaService.syncFromGitHub(async () => {
      return new Response("Bad Gateway", { status: 502 });
    });
    assert.equal(failSync.ok, false);
    assert.equal(failSync.sponsorCount, 1);
    assert.equal(defaultGitHubSponsorsQuotaService.getUserTier(db, alice.id).tier.id, "supporter");

    // Zero private/billing/sponsor data was written to SQLite
    assert.equal(verifyPublicDbSafety(db.db).ok, true);
  });
});
