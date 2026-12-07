// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { rlvrRouter } from "../src/routes/rlvr.js";
import { createRlvrRouterContext } from "../src/routes/rlvr/rlvr-verifiers.js";
import { createSubmissionsAndJobsRouter } from "../src/routes/rlvr/submissions-and-jobs.js";
import { RlvrHubStore, type RlvrEvalJob } from "../src/services/rlvr-store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const BUCK_ENV_DIR = path.join(REPO_ROOT, "packages", "examples", "rlvr-buck-controller");

async function pollEvalJobUntilDone(
  app: express.Express,
  jobId: string,
  authHeader: string,
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 400; i++) {
    const res = await request(app).get(`/api/v1/rlvr/eval-jobs/${jobId}`).set("Authorization", authHeader).expect(200);
    const body = res.body as Record<string, unknown>;
    if (body["status"] === "completed" || body["status"] === "failed") {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for eval job ${jobId}`);
}

test("RlvrHubStore quota counts, stale running job reclamation, and FIFO queued listing (SQLite + memory)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rlvr-store-quota-test-"));
  const db = new LibraryDatabase(tmpDir);

  t.after(() => {
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  await t.test("SQLite-backed countActiveJobsForOwner, reclaimStaleRunningJobs, and listPendingQueuedJobs", () => {
    const store = new RlvrHubStore({ database: db.db });
    const baseTime = Date.now() - 10_000;

    const makeJob = (
      jobId: string,
      ownerUserId: number,
      status: RlvrEvalJob["status"],
      createdOffsetMs: number,
      updatedAtMs: number,
    ): RlvrEvalJob => ({
      jobId,
      envId: "modelscript/rlvr-buck-controller",
      modelId: "test-model",
      seed: 101,
      turns: 1,
      status,
      createdAtMs: baseTime + createdOffsetMs,
      updatedAtMs,
      ownerUserId,
    });

    // User 1: 2 queued, 1 stale running, 1 fresh running, 1 completed, 1 failed
    store.enqueueEvalJob(makeJob("job_u1_q2", 1, "queued", 200, baseTime + 200));
    store.enqueueEvalJob(makeJob("job_u1_q1", 1, "queued", 100, baseTime + 100));
    store.enqueueEvalJob(makeJob("job_u1_r_stale", 1, "running", 300, Date.now() - 5_000));
    store.enqueueEvalJob(makeJob("job_u1_r_fresh", 1, "running", 400, Date.now()));
    store.enqueueEvalJob(makeJob("job_u1_done", 1, "completed", 500, baseTime + 500));
    store.enqueueEvalJob(makeJob("job_u1_fail", 1, "failed", 600, baseTime + 600));

    // User 2: 1 queued
    store.enqueueEvalJob(makeJob("job_u2_q1", 2, "queued", 150, baseTime + 150));

    assert.deepEqual(store.countActiveJobsForOwner(1), { queued: 2, running: 2, total: 4 });
    assert.deepEqual(store.countActiveJobsForOwner(2), { queued: 1, running: 0, total: 1 });
    assert.deepEqual(store.countActiveJobsForOwner(999), { queued: 0, running: 0, total: 0 });

    // Reclaim only jobs older than 2s -> should reclaim job_u1_r_stale, keep job_u1_r_fresh
    const reclaimedPartial = store.reclaimStaleRunningJobs(2_000);
    assert.equal(reclaimedPartial, 1);
    assert.equal(store.getEvalJob("job_u1_r_stale")?.status, "queued");
    assert.equal(store.getEvalJob("job_u1_r_fresh")?.status, "running");
    assert.deepEqual(store.countActiveJobsForOwner(1), { queued: 3, running: 1, total: 4 });

    // Reclaim all remaining running jobs (olderThanMs = 0)
    const reclaimedAll = store.reclaimStaleRunningJobs(0);
    assert.equal(reclaimedAll, 1);
    assert.equal(store.getEvalJob("job_u1_r_fresh")?.status, "queued");
    assert.equal(store.getEvalJob("job_u1_done")?.status, "completed");
    assert.equal(store.getEvalJob("job_u1_fail")?.status, "failed");

    // FIFO order by created_at_ms ASC and limit support
    const topThree = store.listPendingQueuedJobs(3);
    assert.deepEqual(
      topThree.map((j) => j.jobId),
      ["job_u1_q1", "job_u2_q1", "job_u1_q2"],
    );

    const allPending = store.listPendingQueuedJobs(50);
    assert.deepEqual(
      allPending.map((j) => j.jobId),
      ["job_u1_q1", "job_u2_q1", "job_u1_q2", "job_u1_r_stale", "job_u1_r_fresh"],
    );
  });

  await t.test(
    "In-memory/disk fallback supports countActiveJobsForOwner, reclaimStaleRunningJobs, listPendingQueuedJobs",
    () => {
      const memStore = new RlvrHubStore();
      const now = Date.now();
      memStore.enqueueEvalJob({
        jobId: "mem_q_2",
        envId: "modelscript/rlvr-buck-controller",
        modelId: "m",
        seed: 1,
        turns: 1,
        status: "queued",
        createdAtMs: now - 50,
        updatedAtMs: now - 50,
        ownerUserId: 42,
      });
      memStore.enqueueEvalJob({
        jobId: "mem_q_1",
        envId: "modelscript/rlvr-buck-controller",
        modelId: "m",
        seed: 1,
        turns: 1,
        status: "queued",
        createdAtMs: now - 100,
        updatedAtMs: now - 100,
        ownerUserId: 42,
      });
      memStore.enqueueEvalJob({
        jobId: "mem_r_1",
        envId: "modelscript/rlvr-buck-controller",
        modelId: "m",
        seed: 1,
        turns: 1,
        status: "running",
        createdAtMs: now - 200,
        updatedAtMs: now - 200,
        ownerUserId: 42,
      });

      assert.deepEqual(memStore.countActiveJobsForOwner(42), { queued: 2, running: 1, total: 3 });
      assert.equal(memStore.reclaimStaleRunningJobs(0), 1);
      assert.deepEqual(memStore.countActiveJobsForOwner(42), { queued: 3, running: 0, total: 3 });
      assert.deepEqual(
        memStore.listPendingQueuedJobs(2).map((j) => j.jobId),
        ["mem_r_1", "mem_q_1"],
      );
    },
  );
});

test("POST /api/v1/rlvr/eval-jobs enforces per-tenant quota, bounded concurrency, and startup recovery", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rlvr-quotas-routes-test-"));
  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);

  const userA = db.createUser("quota_user_a", "quota-a@modelscript.test", "hash_pw", "Quota User A");
  const userB = db.createUser("quota_user_b", "quota-b@modelscript.test", "hash_pw", "Quota User B");
  const authHeaderA = `Bearer ${jwt.sign(
    { id: userA.id, username: userA.username, email: userA.email, accountType: userA.account_type },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;
  const authHeaderB = `Bearer ${jwt.sign(
    { id: userB.id, username: userB.username, email: userB.email, accountType: userB.account_type },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;

  const goldBuckSource = fs.readFileSync(path.join(BUCK_ENV_DIR, "checks", "gold_pi_ff.mo"), "utf-8");

  const prevQuota = process.env["RLVR_MAX_QUEUED_JOBS_PER_TENANT"];
  const prevConcurrent = process.env["RLVR_MAX_CONCURRENT_JOBS"];

  t.after(() => {
    if (prevQuota === undefined) delete process.env["RLVR_MAX_QUEUED_JOBS_PER_TENANT"];
    else process.env["RLVR_MAX_QUEUED_JOBS_PER_TENANT"] = prevQuota;
    if (prevConcurrent === undefined) delete process.env["RLVR_MAX_CONCURRENT_JOBS"];
    else process.env["RLVR_MAX_CONCURRENT_JOBS"] = prevConcurrent;
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  await t.test("returns 429 RLVR_QUOTA_EXCEEDED when RLVR_MAX_QUEUED_JOBS_PER_TENANT=2 is reached", async () => {
    process.env["RLVR_MAX_QUEUED_JOBS_PER_TENANT"] = "2";
    process.env["RLVR_MAX_CONCURRENT_JOBS"] = "2";

    const ctx = createRlvrRouterContext({ database: db.db });
    let releaseEvaluations!: () => void;
    const evalGate = new Promise<void>((resolve) => {
      releaseEvaluations = resolve;
    });
    const originalEvaluate = ctx.evaluateAgainstEnv;
    ctx.evaluateAgainstEnv = async (env, seed, submission) => {
      await evalGate;
      return originalEvaluate(env, seed, submission);
    };

    const app = express();
    app.use(express.json());
    app.use("/api/v1/rlvr", createSubmissionsAndJobsRouter(ctx));

    // User A submits 2 jobs -> both accepted (202) and held active
    const job1Res = await request(app)
      .post("/api/v1/rlvr/eval-jobs")
      .set("Authorization", authHeaderA)
      .send({ envId: "modelscript/rlvr-buck-controller", submission: goldBuckSource })
      .expect(202);
    const job2Res = await request(app)
      .post("/api/v1/rlvr/eval-jobs")
      .set("Authorization", authHeaderA)
      .send({ envId: "modelscript/rlvr-buck-controller", submission: goldBuckSource })
      .expect(202);

    // 3rd active job for User A must be rejected with 429 RLVR_QUOTA_EXCEEDED
    const quotaRes = await request(app)
      .post("/api/v1/rlvr/eval-jobs")
      .set("Authorization", authHeaderA)
      .send({ envId: "modelscript/rlvr-buck-controller", submission: goldBuckSource })
      .expect(429);
    assert.equal(quotaRes.body.code, "RLVR_QUOTA_EXCEEDED");
    assert.equal(quotaRes.body.activeJobs, 2);
    assert.equal(quotaRes.body.limit, 2);
    assert.match(String(quotaRes.body.error), /quota exceeded/i);

    // User B has a separate per-tenant quota and can still enqueue a job
    const userBRes = await request(app)
      .post("/api/v1/rlvr/eval-jobs")
      .set("Authorization", authHeaderB)
      .send({ envId: "modelscript/rlvr-buck-controller", submission: goldBuckSource })
      .expect(202);

    // Unblock evaluations and verify all accepted jobs complete
    releaseEvaluations();
    const [done1, done2, doneB] = await Promise.all([
      pollEvalJobUntilDone(app, job1Res.body.jobId as string, authHeaderA),
      pollEvalJobUntilDone(app, job2Res.body.jobId as string, authHeaderA),
      pollEvalJobUntilDone(app, userBRes.body.jobId as string, authHeaderB),
    ]);
    assert.equal(done1["status"], "completed");
    assert.equal(done2["status"], "completed");
    assert.equal(doneB["status"], "completed");

    // Once active jobs finish, User A can enqueue again
    const afterRes = await request(app)
      .post("/api/v1/rlvr/eval-jobs")
      .set("Authorization", authHeaderA)
      .send({ envId: "modelscript/rlvr-buck-controller", submission: goldBuckSource })
      .expect(202);
    const doneAfter = await pollEvalJobUntilDone(app, afterRes.body.jobId as string, authHeaderA);
    assert.equal(doneAfter["status"], "completed");
  });

  await t.test(
    "bounded concurrency dispatcher executes multiple eval jobs concurrently within RLVR_MAX_CONCURRENT_JOBS",
    async () => {
      process.env["RLVR_MAX_QUEUED_JOBS_PER_TENANT"] = "10";
      process.env["RLVR_MAX_CONCURRENT_JOBS"] = "2";

      const ctx = createRlvrRouterContext({ database: db.db });
      let inFlight = 0;
      let maxObservedInFlight = 0;
      const originalEvaluate = ctx.evaluateAgainstEnv;
      ctx.evaluateAgainstEnv = async (env, seed, submission) => {
        inFlight++;
        maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return await originalEvaluate(env, seed, submission);
        } finally {
          inFlight--;
        }
      };

      const app = express();
      app.use(express.json());
      app.use("/api/v1/rlvr", createSubmissionsAndJobsRouter(ctx));

      const createResponses = await Promise.all(
        [101, 102, 103, 104].map((seed) =>
          request(app)
            .post("/api/v1/rlvr/eval-jobs")
            .set("Authorization", authHeaderA)
            .send({
              envId: "modelscript/rlvr-buck-controller",
              modelId: `concurrent-agent-${seed}`,
              seed,
              submission: goldBuckSource,
            })
            .expect(202),
        ),
      );

      const jobIds = createResponses.map((r) => r.body.jobId as string);
      const completed = await Promise.all(jobIds.map((id) => pollEvalJobUntilDone(app, id, authHeaderA)));

      for (const job of completed) {
        assert.equal(job["status"], "completed");
        const result = job["result"] as Record<string, unknown>;
        assert.equal(result["hardPass"], true);
      }
      assert.equal(maxObservedInFlight, 2, `Expected max concurrent executions to be 2, got ${maxObservedInFlight}`);
    },
  );

  await t.test(
    "createSubmissionsAndJobsRouter reclaims stale running rows on startup without failing on missing payload",
    async () => {
      process.env["RLVR_MAX_QUEUED_JOBS_PER_TENANT"] = "25";
      process.env["RLVR_MAX_CONCURRENT_JOBS"] = "2";

      const staleStore = new RlvrHubStore({ database: db.db });
      const orphanJobId = "job_orphaned_stale_running_01";
      staleStore.enqueueEvalJob({
        jobId: orphanJobId,
        envId: "modelscript/rlvr-buck-controller",
        modelId: "crashed-worker-model",
        seed: 999,
        turns: 1,
        status: "running",
        createdAtMs: Date.now() - 60_000,
        updatedAtMs: Date.now() - 60_000,
        ownerUserId: userA.id,
      });

      const freshApp = express();
      freshApp.use(express.json());
      freshApp.use("/api/v1/rlvr", rlvrRouter({ database: db.db }));

      const recoveredRes = await request(freshApp)
        .get(`/api/v1/rlvr/eval-jobs/${orphanJobId}`)
        .set("Authorization", authHeaderA)
        .expect(200);
      assert.equal(recoveredRes.body.jobId, orphanJobId);
      assert.equal(recoveredRes.body.status, "queued");
    },
  );

  await t.test("startup recovery handles missing env gracefully when recovered job has payload", async () => {
    const recoveryCtx = createRlvrRouterContext({ database: db.db });
    const missingEnvJobId = "job_recovered_missing_env_01";
    recoveryCtx.hubStore.enqueueEvalJob({
      jobId: missingEnvJobId,
      envId: "nonexistent/missing-env",
      modelId: "recovery-model",
      seed: 101,
      turns: 1,
      status: "running",
      createdAtMs: Date.now() - 30_000,
      updatedAtMs: Date.now() - 30_000,
      ownerUserId: userA.id,
    });

    const origListPending = recoveryCtx.hubStore.listPendingQueuedJobs.bind(recoveryCtx.hubStore);
    recoveryCtx.hubStore.listPendingQueuedJobs = (limit?: number) =>
      origListPending(limit).map((j) =>
        j.jobId === missingEnvJobId ? Object.assign({}, j, { submission: goldBuckSource }) : j,
      );

    const recoveryApp = express();
    recoveryApp.use(express.json());
    recoveryApp.use("/api/v1/rlvr", createSubmissionsAndJobsRouter(recoveryCtx));

    const done = await pollEvalJobUntilDone(recoveryApp, missingEnvJobId, authHeaderA);
    assert.equal(done["status"], "failed");
    assert.match(String(done["error"]), /not found/i);
  });
});
