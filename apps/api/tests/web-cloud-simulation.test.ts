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
import { JobQueue } from "../src/jobs.js";
import { signSessionJwt } from "../src/middleware/auth-middleware.js";
import { activeJobs } from "../src/routes/cloud/cloud-helpers.js";
import { LibraryStorage } from "../src/storage.js";

test("Web Cloud Simulation Lifecycle & Telemetry", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-cloud-sim-test-"));
  const db = new LibraryDatabase(tmpDir);
  const storage = new LibraryStorage(tmpDir);
  const jobQueue = new JobQueue();
  const app = createApp({ database: db, storage, jobQueue });
  const trackedJobIds: string[] = [];

  t.after(async () => {
    await new Promise((r) => setTimeout(r, 600));
    for (const id of trackedJobIds) {
      activeJobs.delete(id);
    }
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  const devUser = db.createUser("dev", "dev@modelscript.org", "pwd", { emailVerified: true });
  const devToken = signSessionJwt({
    id: devUser.id,
    username: devUser.username,
    email: devUser.email,
    tokenVersion: devUser.token_version ?? 1,
  });

  await t.test("rejects submission with 400 when name is missing", async () => {
    const res = await request(app).post("/api/v1/hpc/jobs").set("Authorization", `Bearer ${devToken}`).send({
      domain: "modelica",
      sourceContent: "model Test end Test;",
    });

    assert.equal(res.status, 400);
    assert.ok(res.body.error.includes("Missing required parameter: 'name'"));
  });

  await t.test("rejects submission with 402 when user has insufficient compute credits", async () => {
    // Drop user balance to 0.05 credits
    db.setUserCreditBalance(devUser.id, 0.05);

    // hpc-mpi-64 costs 150 credits/hr -> min charge 7.5 credits, dev user only has 0.05
    const res = await request(app).post("/api/v1/hpc/jobs").set("Authorization", `Bearer ${devToken}`).send({
      domain: "modelica",
      name: "TurbulentCFD",
      sourceContent: "model TurbulentCFD end TurbulentCFD;",
      profile: "hpc-mpi-64",
    });

    assert.equal(res.status, 402);
    assert.equal(res.body.error, "Payment Required: Insufficient Compute Credits");
    assert.ok(res.body.message.includes("Insufficient compute credits"));
    assert.equal(res.body.creditBalance, 0.05);
    assert.ok(res.body.required >= 7.5);
    assert.equal(res.body.profile, "hpc-mpi-64");
  });

  await t.test("submits simulation job and tracks status in jobQueue", async () => {
    // Restore user balance to 100 credits
    db.setUserCreditBalance(devUser.id, 100.0);

    const res = await request(app)
      .post("/api/v1/hpc/jobs")
      .set("Authorization", `Bearer ${devToken}`)
      .send({
        domain: "modelica",
        name: "SimpleModel",
        sourceContent: "model SimpleModel Real x(start=1.0); equation der(x) = -x; end SimpleModel;",
        profile: "standard",
        experiment: { numberOfIntervals: 250 },
      });

    assert.equal(res.status, 202);
    assert.ok(res.body.jobId);
    assert.ok(res.body.jobId.startsWith("cloud_"));
    trackedJobIds.push(res.body.jobId);
    assert.ok(jobQueue.getStatus(res.body.jobId));

    // Check polling status immediately
    const pollRes = await request(app)
      .get(`/api/v1/hpc/jobs/${res.body.jobId}`)
      .set("Authorization", `Bearer ${devToken}`);
    assert.equal(pollRes.status, 200);
    assert.ok(["queued", "running", "completed", "failed", "cancelled"].includes(pollRes.body.status));
  });

  await t.test("retrieves completed simulation status and telemetry accounting", async () => {
    // Manually register a completed job in activeJobs to verify telemetry contract
    const testJobId = "cloud-adhoc-CompletedModel-123456";
    trackedJobIds.push(testJobId);
    const csvFile = path.join(tmpDir, "CompletedModel_res.csv");
    fs.writeFileSync(csvFile, "time,x,der(x)\n0.0,1.0,-1.0\n0.5,0.606,-0.606\n1.0,0.367,-0.367\n", "utf8");

    activeJobs.set(testJobId, {
      jobId: testJobId,
      userId: devUser.id,
      domain: "modelica",
      name: "CompletedModel",
      profile: "standard",
      status: "completed",
      logs: [],
      resultPath: csvFile,
      startTime: Date.now() - 1000,
      endTime: Date.now(),
      usage: {
        wallClockSeconds: 1.0,
        cpuCoreSeconds: 1.45,
        peakMemoryMb: 128,
        gpuSeconds: 0,
        costCredits: 0.004,
        exitCode: 0,
      },
      subscribers: [],
    });

    const statusRes = await request(app)
      .get(`/api/v1/hpc/jobs/${testJobId}`)
      .set("Authorization", `Bearer ${devToken}`);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.status, "completed");
    assert.equal(statusRes.body.profile, "standard");
    assert.equal(statusRes.body.usage.cpuCoreSeconds, 1.45);
    assert.equal(statusRes.body.usage.costCredits, 0.004);
    assert.equal(statusRes.body.usage.exitCode, 0);

    // Download CSV results
    const csvRes = await request(app)
      .get(`/api/v1/hpc/jobs/${testJobId}/result`)
      .set("Authorization", `Bearer ${devToken}`);
    assert.equal(csvRes.status, 200);
    assert.ok(csvRes.text.includes("time,x,der(x)"));
    assert.ok(csvRes.text.includes("0.5,0.606,-0.606"));
  });

  await t.test("returns 404 for unknown job ID", async () => {
    const res = await request(app).get("/api/v1/hpc/jobs/unknown-job-999").set("Authorization", `Bearer ${devToken}`);
    assert.equal(res.status, 404);
    assert.equal(res.body.error, "Job 'unknown-job-999' not found");
  });

  await t.test("executes end-to-end native ModelScript C simulation decoupled from OMC", async () => {
    db.setUserCreditBalance(devUser.id, 100.0);

    const res = await request(app)
      .post("/api/v1/hpc/jobs")
      .set("Authorization", `Bearer ${devToken}`)
      .send({
        domain: "modelica",
        name: "ExponentialDecay",
        sourceContent: `
model ExponentialDecay
  Real x(start=2.0);
equation
  der(x) = -2.0 * x;
end ExponentialDecay;
      `.trim(),
        engine: "modelscript",
        profile: "standard",
        experiment: {
          numberOfIntervals: 20,
          startTime: 0,
          stopTime: 1,
        },
      });

    assert.equal(res.status, 202);
    const jobId = res.body.jobId;
    assert.ok(jobId);
    trackedJobIds.push(jobId);

    // Wait for job queue worker to finish native compilation and run
    let completed = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      await new Promise((r) => setTimeout(r, 250));
      const poll = await request(app).get(`/api/v1/hpc/jobs/${jobId}`).set("Authorization", `Bearer ${devToken}`);
      if (poll.body.status === "completed") {
        completed = true;
        break;
      }
      if (poll.body.status === "failed") {
        assert.fail(`Simulation failed: ${poll.body.error}`);
      }
    }

    assert.ok(completed, "Native simulation must complete within timeout");

    const resultRes = await request(app)
      .get(`/api/v1/hpc/jobs/${jobId}/result`)
      .set("Authorization", `Bearer ${devToken}`);
    assert.equal(resultRes.status, 200);
    assert.ok(resultRes.text.includes("time,"), "Result CSV must have time column");
    assert.ok(resultRes.text.includes("x"), "Result CSV must have state variable x");
  });
});
