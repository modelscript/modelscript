// SPDX-License-Identifier: AGPL-3.0-or-later

import * as rlvrCore from "@modelscript/rlvr-core";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const BUCK_ENV_DIR = path.join(REPO_ROOT, "packages", "examples", "rlvr-buck-controller");

function assertZeroHiddenLeakage(payload: unknown, label: string): void {
  const rawJson = JSON.stringify(payload);
  for (const forbidden of ['"rubric"', '"checks"', '"hiddenParams"', '"hiddenFiles"', '"hidden"', "harness/"]) {
    assert.ok(!rawJson.includes(forbidden), `${label}: must not leak ${forbidden}`);
  }
}

test("RLVR Hub SQLite migration 0018, SQL persistence across app reopens, and /benchmarks API", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rlvr-sql-benchmarks-test-"));
  const dbDir = path.join(tmpDir, "db");
  fs.mkdirSync(dbDir, { recursive: true });

  t.after(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  const goldBuckSource = fs.readFileSync(path.join(BUCK_ENV_DIR, "checks", "gold_pi_ff.mo"), "utf-8");

  await t.test("migration 0018_rlvr_hub_tables runs cleanly and creates all RLVR tables & indexes", () => {
    const db = new LibraryDatabase(dbDir);
    try {
      const migRow = db.db
        .prepare(`SELECT name FROM _modelscript_migrations WHERE name = ?`)
        .get("0001_baseline_schema") as { name?: string } | undefined;
      assert.equal(migRow?.name, "0001_baseline_schema");

      const tables = db.db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('rlvr_leaderboard_entries', 'rlvr_certificates', 'rlvr_eval_jobs')`,
        )
        .all() as Array<{ name: string }>;
      const tableSet = new Set(tables.map((r) => r.name));
      assert.ok(tableSet.has("rlvr_leaderboard_entries"));
      assert.ok(tableSet.has("rlvr_certificates"));
      assert.ok(tableSet.has("rlvr_eval_jobs"));

      const indexes = db.db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_rlvr_lb_env_reward', 'idx_rlvr_certs_env', 'idx_rlvr_jobs_status')`,
        )
        .all() as Array<{ name: string }>;
      const indexSet = new Set(indexes.map((r) => r.name));
      assert.ok(indexSet.has("idx_rlvr_lb_env_reward"));
      assert.ok(indexSet.has("idx_rlvr_certs_env"));
      assert.ok(indexSet.has("idx_rlvr_jobs_status"));
    } finally {
      db.db.close();
    }
  });

  await t.test(
    "submit-trace, eval-jobs, and verify-certificate persist in SQLite and survive full createApp({ database: db2 }) reopen",
    async () => {
      let submittedCertId = "";
      let asyncJobId = "";
      let asyncCertId = "";
      let authHeader = "";

      const db1 = new LibraryDatabase(dbDir);
      try {
        const user1 = db1.createUser("sql_bench_user", "sqlbench@modelscript.test", "hash_pw", "SQL Bench User");
        authHeader = `Bearer ${jwt.sign(
          { id: user1.id, username: user1.username, email: user1.email, accountType: user1.account_type },
          JWT_SECRET,
          { expiresIn: "1h" },
        )}`;
        setAuthDatabase(db1);
        const app1 = createApp({ database: db1 });

        // 1. POST /api/v1/rlvr/submit-trace
        const submitRes = await request(app1).post("/api/v1/rlvr/submit-trace").set("Authorization", authHeader).send({
          envId: "modelscript/rlvr-buck-controller",
          modelId: "sqlite-persist-agent",
          seed: 101,
          turns: 2,
          submission: goldBuckSource,
        });
        assert.equal(submitRes.status, 200);
        assert.equal(submitRes.body.certified, true);
        assert.equal(submitRes.body.hardPass, true);
        submittedCertId = submitRes.body.certificate.certificateId as string;
        assert.match(submittedCertId, /^cert_[a-f0-9]{24}$/);

        // 2. POST /api/v1/rlvr/eval-jobs and wait for completion
        const jobRes = await request(app1).post("/api/v1/rlvr/eval-jobs").set("Authorization", authHeader).send({
          envId: "modelscript/rlvr-buck-controller",
          modelId: "sqlite-async-agent",
          seed: 202,
          turns: 1,
          submission: goldBuckSource,
        });
        assert.equal(jobRes.status, 202);
        asyncJobId = jobRes.body.jobId as string;

        let polled: Record<string, unknown> = {};
        for (let i = 0; i < 100; i++) {
          const pollRes = await request(app1)
            .get(`/api/v1/rlvr/eval-jobs/${asyncJobId}`)
            .set("Authorization", authHeader);
          assert.equal(pollRes.status, 200);
          polled = pollRes.body as Record<string, unknown>;
          if (polled["status"] === "completed" || polled["status"] === "failed") {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.equal(polled["status"], "completed");
        const resultObj = polled["result"] as Record<string, unknown>;
        const certObj = resultObj["certificate"] as Record<string, unknown>;
        asyncCertId = String(certObj["certificateId"]);

        // Verify rows directly in SQLite tables
        const lbRows = db1.db
          .prepare(`SELECT entry_key, env_id, model_id, certificate_id FROM rlvr_leaderboard_entries`)
          .all() as Array<{ entry_key: string; env_id: string; model_id: string; certificate_id: string }>;
        assert.equal(lbRows.length, 2);
        assert.ok(lbRows.some((r) => r.model_id === "sqlite-persist-agent" && r.certificate_id === submittedCertId));
        assert.ok(lbRows.some((r) => r.model_id === "sqlite-async-agent" && r.certificate_id === asyncCertId));

        const certRows = db1.db
          .prepare(`SELECT certificate_id, env_id, model_id FROM rlvr_certificates`)
          .all() as Array<{ certificate_id: string; env_id: string; model_id: string }>;
        assert.ok(certRows.some((r) => r.certificate_id === submittedCertId));
        assert.ok(certRows.some((r) => r.certificate_id === asyncCertId));

        const jobRow = db1.db
          .prepare(`SELECT job_id, status, result_json FROM rlvr_eval_jobs WHERE job_id = ?`)
          .get(asyncJobId) as { job_id: string; status: string; result_json: string | null } | undefined;
        assert.ok(jobRow);
        assert.equal(jobRow.status, "completed");
        assert.ok(jobRow.result_json && jobRow.result_json.includes(asyncCertId));
      } finally {
        db1.db.close();
      }

      // Reopen the exact same SQLite DB file in a brand-new LibraryDatabase + createApp instance
      const db2 = new LibraryDatabase(dbDir);
      try {
        setAuthDatabase(db2);
        const app2 = createApp({ database: db2 });

        // Leaderboard survives reopen (both env route and global leaderboard route)
        const envRes = await request(app2).get("/api/v1/rlvr/envs/modelscript/rlvr-buck-controller");
        assert.equal(envRes.status, 200);
        assert.equal(envRes.body.environment.leaderboardCount, 2);
        assert.equal(envRes.body.leaderboard.length, 2);

        const globalLbRes = await request(app2).get("/api/v1/rlvr/leaderboard");
        assert.equal(globalLbRes.status, 200);
        assert.equal(globalLbRes.body.total, 2);

        // Eval job survives reopen
        const jobGetRes = await request(app2)
          .get(`/api/v1/rlvr/eval-jobs/${asyncJobId}`)
          .set("Authorization", authHeader);
        assert.equal(jobGetRes.status, 200);
        assert.equal(jobGetRes.body.jobId, asyncJobId);
        assert.equal(jobGetRes.body.status, "completed");
        assert.equal(jobGetRes.body.result.hardPass, true);

        const jobListRes = await request(app2)
          .get("/api/v1/rlvr/eval-jobs?status=completed")
          .set("Authorization", authHeader);
        assert.equal(jobListRes.status, 200);
        assert.ok(jobListRes.body.total >= 1);

        // Certificate verification by ID survives reopen
        const verifySubmitted = await request(app2)
          .post("/api/v1/rlvr/verify-certificate")
          .send({ certificateId: submittedCertId });
        assert.equal(verifySubmitted.status, 200);
        assert.equal(verifySubmitted.body.valid, true);
        assert.equal(verifySubmitted.body.certificateId, submittedCertId);

        const verifyAsync = await request(app2)
          .post("/api/v1/rlvr/verify-certificate")
          .send({ certificateId: asyncCertId });
        assert.equal(verifyAsync.status, 200);
        assert.equal(verifyAsync.body.valid, true);
        assert.equal(verifyAsync.body.certificateId, asyncCertId);
      } finally {
        db2.db.close();
      }
    },
  );

  await t.test(
    "GET /api/v1/rlvr/benchmarks returns 250 tasks (and supports suite=all, filters, pagination, zero leaks)",
    async () => {
      const db = new LibraryDatabase(dbDir);
      try {
        const app = createApp({ database: db });

        // Default v1 benchmark suite: 250 tasks
        const defaultRes = await request(app).get("/api/v1/rlvr/benchmarks");
        assert.equal(defaultRes.status, 200);
        assert.equal(defaultRes.body.suite, "v1");
        assert.equal(defaultRes.body.total, 250);
        assert.equal(defaultRes.body.count, 250);
        assert.equal(defaultRes.body.tasks.length, 250);
        assert.equal(defaultRes.body.families.length, 10);
        assertZeroHiddenLeakage(defaultRes.body, "GET /benchmarks");

        // ?suite=all and ?includePolyglot=true (400 when POLYGLOT_BENCHMARK_FAMILIES / listAllBenchmarkTasks is present, 250 fallback otherwise)
        const hasPolyglot = typeof (rlvrCore as Record<string, unknown>)["listAllBenchmarkTasks"] === "function";
        const expectedAll = hasPolyglot ? 400 : 250;

        const allSuiteRes = await request(app).get("/api/v1/rlvr/benchmarks?suite=all");
        assert.equal(allSuiteRes.status, 200);
        assert.equal(allSuiteRes.body.suite, "all");
        assert.equal(allSuiteRes.body.total, expectedAll);
        assert.equal(allSuiteRes.body.tasks.length, expectedAll);
        assertZeroHiddenLeakage(allSuiteRes.body, "GET /benchmarks?suite=all");

        const polyglotRes = await request(app).get("/api/v1/rlvr/benchmarks?includePolyglot=true");
        assert.equal(polyglotRes.status, 200);
        assert.equal(polyglotRes.body.suite, "all");
        assert.equal(polyglotRes.body.total, expectedAll);
        assert.equal(polyglotRes.body.tasks.length, expectedAll);

        // Filter by split
        const trainRes = await request(app).get("/api/v1/rlvr/benchmarks?split=train");
        const valRes = await request(app).get("/api/v1/rlvr/benchmarks?split=val");
        const testRes = await request(app).get("/api/v1/rlvr/benchmarks?split=sealed_test");
        assert.equal(trainRes.status, 200);
        assert.equal(valRes.status, 200);
        assert.equal(testRes.status, 200);
        assert.equal(trainRes.body.total + valRes.body.total + testRes.body.total, 250);
        assert.ok((trainRes.body.tasks as Array<{ split: string }>).every((x) => x.split === "train"));
        assert.ok((valRes.body.tasks as Array<{ split: string }>).every((x) => x.split === "val"));
        assert.ok((testRes.body.tasks as Array<{ split: string }>).every((x) => x.split === "sealed_test"));

        // Filter by difficulty
        const hardRes = await request(app).get("/api/v1/rlvr/benchmarks?difficulty=hard");
        assert.equal(hardRes.status, 200);
        assert.ok(hardRes.body.total > 0);
        assert.ok((hardRes.body.tasks as Array<{ difficulty: string }>).every((x) => x.difficulty === "hard"));

        // Filter by dialect
        const spiceRes = await request(app).get("/api/v1/rlvr/benchmarks?dialect=spice");
        assert.equal(spiceRes.status, 200);
        assert.equal(spiceRes.body.total, 75);
        assert.ok((spiceRes.body.tasks as Array<{ dialect: string }>).every((x) => x.dialect === "spice"));

        // Filter by family
        const famRes = await request(app).get("/api/v1/rlvr/benchmarks?family=modelica-pid-control");
        assert.equal(famRes.status, 200);
        assert.equal(famRes.body.total, 25);
        assert.ok((famRes.body.tasks as Array<{ family: string }>).every((x) => x.family === "modelica-pid-control"));

        // Pagination with limit & offset
        const pageRes = await request(app).get("/api/v1/rlvr/benchmarks?limit=10&offset=5");
        assert.equal(pageRes.status, 200);
        assert.equal(pageRes.body.total, 250);
        assert.equal(pageRes.body.count, 10);
        assert.equal(pageRes.body.offset, 5);
        assert.equal(pageRes.body.limit, 10);
        assert.equal(pageRes.body.tasks.length, 10);
        assert.equal(pageRes.body.tasks[0].taskId, defaultRes.body.tasks[5].taskId);
        assert.equal(pageRes.body.tasks[9].taskId, defaultRes.body.tasks[14].taskId);
      } finally {
        db.db.close();
      }
    },
  );
});
