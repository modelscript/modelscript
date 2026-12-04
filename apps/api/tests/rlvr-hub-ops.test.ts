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

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { rlvrRouter } from "../src/routes/rlvr.js";
import { LibraryStorage } from "../src/storage.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const BUCK_ENV_DIR = path.join(REPO_ROOT, "packages", "examples", "rlvr-buck-controller");

function assertZeroHiddenLeakage(payload: unknown, label: string): void {
  const rawJson = JSON.stringify(payload);
  assert.ok(!rawJson.includes('"rubric"'), `${label}: must not expose 'rubric'`);
  assert.ok(!rawJson.includes('"checks"'), `${label}: must not expose 'checks'`);
  assert.ok(!rawJson.includes('"hiddenParams"'), `${label}: must not expose 'hiddenParams'`);
  assert.ok(!rawJson.includes('"hiddenFiles"'), `${label}: must not expose 'hiddenFiles'`);
  assert.ok(!rawJson.includes("harness/"), `${label}: must not expose 'harness/'`);
  assert.ok(!rawJson.includes('"tStep"'), `${label}: must not expose hidden param 'tStep'`);
  assert.ok(!rawJson.includes('"iLoadStep"'), `${label}: must not expose hidden param 'iLoadStep'`);
  assert.ok(!rawJson.includes('"vInRipple"'), `${label}: must not expose hidden param 'vInRipple'`);
  assert.ok(!rawJson.includes('"obstacle_radius_mm"'), `${label}: must not expose hidden param 'obstacle_radius_mm'`);
}

test("RLVR Hub durable store, Ed25519 signing, async eval jobs, and public exports", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rlvr-hub-ops-test-"));
  const dbDir1 = path.join(tmpDir, "db1");
  const dbDir2 = path.join(tmpDir, "db2");
  const storageDir = path.join(tmpDir, "shared-storage");
  fs.mkdirSync(dbDir1, { recursive: true });
  fs.mkdirSync(dbDir2, { recursive: true });
  fs.mkdirSync(storageDir, { recursive: true });

  const db1 = new LibraryDatabase(dbDir1);
  const db2 = new LibraryDatabase(dbDir2);
  const user1 = db1.createUser("hub_ops_user", "hubops@modelscript.test", "hash_pw", "Hub Ops User");
  const user2 = db2.createUser("hub_ops_user", "hubops@modelscript.test", "hash_pw", "Hub Ops User");
  assert.equal(user1.id, user2.id);
  const authHeader = `Bearer ${jwt.sign(
    { id: user1.id, username: user1.username, email: user1.email, accountType: user1.account_type },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;

  t.after(() => {
    try {
      db1.db.close();
      db2.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  const goldBuckSource = fs.readFileSync(path.join(BUCK_ENV_DIR, "checks", "gold_pi_ff.mo"), "utf-8");
  const hackConstantSource = fs.readFileSync(path.join(BUCK_ENV_DIR, "checks", "hack_constant_clamp.mo"), "utf-8");

  let savedCertId = "";
  let savedCert: Record<string, unknown> = {};
  let savedPayload: Record<string, unknown> = {};
  let savedPublicKeyPem = "";
  let savedKeyId = "";

  await t.test("persistent leaderboard and signing keypair survive across separate app/router instances", async () => {
    const app1 = createApp({
      database: db1,
      storage: new LibraryStorage(storageDir),
    });
    setAuthDatabase(db1);

    const pubRes1 = await request(app1).get("/api/v1/rlvr/public-key");
    assert.equal(pubRes1.status, 200);
    assert.equal(pubRes1.body.algorithm, "Ed25519");
    assert.match(pubRes1.body.keyId, /^rlvr_ed25519_[a-f0-9]{16}$/);
    assert.ok(pubRes1.body.publicKeyPem.includes("BEGIN PUBLIC KEY"));
    savedPublicKeyPem = pubRes1.body.publicKeyPem;
    savedKeyId = pubRes1.body.keyId;

    const initialEnv = await request(app1).get("/api/v1/rlvr/envs/modelscript/rlvr-buck-controller");
    assert.equal(initialEnv.status, 200);
    assert.equal(initialEnv.body.leaderboard.length, 0);

    const submitRes = await request(app1).post("/api/v1/rlvr/submit-trace").set("Authorization", authHeader).send({
      envId: "modelscript/rlvr-buck-controller",
      modelId: "persistent-pi-agent",
      seed: 101,
      turns: 2,
      submission: goldBuckSource,
    });
    assert.equal(submitRes.status, 200);
    assert.equal(submitRes.body.certified, true);
    assert.equal(submitRes.body.hardPass, true);
    assert.equal(submitRes.body.certificate.keyId, savedKeyId);
    assert.equal(submitRes.body.certificate.algorithm, "Ed25519");
    assert.equal(typeof submitRes.body.certificate.signatureBase64, "string");
    assert.ok(submitRes.body.certificate.signatureBase64.length > 20);

    savedCert = submitRes.body.certificate;
    savedCertId = submitRes.body.certificate.certificateId;
    savedPayload = {
      certificateId: submitRes.body.certificate.certificateId,
      verdictSha256: submitRes.body.certificate.verdictSha256,
      manifestSha256: submitRes.body.certificate.manifestSha256,
      envId: "modelscript/rlvr-buck-controller",
      modelId: "persistent-pi-agent",
      seed: 101,
      reward: submitRes.body.reward,
      hardPass: submitRes.body.hardPass,
      timestampMs: submitRes.body.certificate.timestampMs,
    };

    // Verify durable files written under <storageDir>
    assert.ok(fs.existsSync(path.join(storageDir, "signing-key.pem")));
    assert.ok(fs.existsSync(path.join(storageDir, "signing-pub.pem")));
    assert.ok(fs.existsSync(path.join(storageDir, "rlvr-hub", "leaderboard.json")));
    assert.ok(fs.existsSync(path.join(storageDir, "rlvr-hub", "certificates.json")));

    // Second independent createApp instance pointing at the same storageDir
    const app2 = createApp({
      database: db2,
      storage: new LibraryStorage(storageDir),
    });

    const pubRes2 = await request(app2).get("/api/v1/rlvr/public-key");
    assert.equal(pubRes2.status, 200);
    assert.equal(pubRes2.body.keyId, savedKeyId);
    assert.equal(pubRes2.body.publicKeyPem, savedPublicKeyPem);

    const envRes2 = await request(app2).get("/api/v1/rlvr/envs/modelscript/rlvr-buck-controller");
    assert.equal(envRes2.status, 200);
    assert.equal(envRes2.body.environment.leaderboardCount, 1);
    assert.equal(envRes2.body.leaderboard.length, 1);
    assert.equal(envRes2.body.leaderboard[0].modelId, "persistent-pi-agent");
    assert.equal(envRes2.body.leaderboard[0].certificate.certificateId, savedCertId);

    // Also verify a standalone rlvrRouter({ storageDataDir }) sees the same durable state
    const standaloneApp = express();
    standaloneApp.use(express.json());
    standaloneApp.use("/api/v1/rlvr", rlvrRouter({ storageDataDir: storageDir }));

    const standaloneEnv = await request(standaloneApp).get("/api/v1/rlvr/envs/modelscript/rlvr-buck-controller");
    assert.equal(standaloneEnv.status, 200);
    assert.equal(standaloneEnv.body.leaderboard.length, 1);
    assert.equal(standaloneEnv.body.leaderboard[0].certificate.signatureBase64, savedCert["signatureBase64"]);
  });

  await t.test("GET /public-key and POST /verify-certificate accept valid certs and reject tampering", async () => {
    const app = createApp({
      database: db2,
      storage: new LibraryStorage(storageDir),
    });

    // 1. Verify by certificateId lookup across restart
    const byIdRes = await request(app).post("/api/v1/rlvr/verify-certificate").send({ certificateId: savedCertId });
    assert.equal(byIdRes.status, 200);
    assert.equal(byIdRes.body.valid, true);
    assert.equal(byIdRes.body.certificateId, savedCertId);
    assert.equal(byIdRes.body.keyId, savedKeyId);

    // 2. Verify with full { certificate, payload, publicKeyPem }
    const fullRes = await request(app).post("/api/v1/rlvr/verify-certificate").send({
      certificate: savedCert,
      payload: savedPayload,
      publicKeyPem: savedPublicKeyPem,
    });
    assert.equal(fullRes.status, 200);
    assert.equal(fullRes.body.valid, true);

    // 3. Reject tampered reward in payload
    const tamperedRewardRes = await request(app)
      .post("/api/v1/rlvr/verify-certificate")
      .send({
        certificate: savedCert,
        payload: { ...savedPayload, reward: 0.1234 },
        publicKeyPem: savedPublicKeyPem,
      });
    assert.equal(tamperedRewardRes.status, 200);
    assert.equal(tamperedRewardRes.body.valid, false);
    assert.ok(typeof tamperedRewardRes.body.reason === "string");

    // 4. Reject tampered verdictSha256
    const tamperedVerdictRes = await request(app)
      .post("/api/v1/rlvr/verify-certificate")
      .send({
        certificate: { ...savedCert, verdictSha256: "0".repeat(64) },
        payload: { ...savedPayload, verdictSha256: "0".repeat(64) },
        publicKeyPem: savedPublicKeyPem,
      });
    assert.equal(tamperedVerdictRes.status, 200);
    assert.equal(tamperedVerdictRes.body.valid, false);

    // 5. Reject tampered signature
    const tamperedSigRes = await request(app)
      .post("/api/v1/rlvr/verify-certificate")
      .send({
        certificate: { ...savedCert, signatureBase64: Buffer.alloc(64, 7).toString("base64") },
        payload: savedPayload,
        publicKeyPem: savedPublicKeyPem,
      });
    assert.equal(tamperedSigRes.status, 200);
    assert.equal(tamperedSigRes.body.valid, false);

    // 6. Unknown certificateId returns 404 with valid: false
    const missingRes = await request(app)
      .post("/api/v1/rlvr/verify-certificate")
      .send({ certificateId: "cert_nonexistent_0000000000" });
    assert.equal(missingRes.status, 404);
    assert.equal(missingRes.body.valid, false);
  });

  await t.test(
    "POST /eval-jobs and GET /eval-jobs/:jobId complete async sealed eval without leaking harness",
    async () => {
      const app = createApp({
        database: db1,
        storage: new LibraryStorage(storageDir),
      });
      setAuthDatabase(db1);

      const enqueueGold = await request(app).post("/api/v1/rlvr/eval-jobs").set("Authorization", authHeader).send({
        envId: "modelscript/rlvr-buck-controller",
        modelId: "async-eval-gold-agent",
        seed: 202,
        turns: 1,
        submission: goldBuckSource,
      });
      assert.equal(enqueueGold.status, 202);
      assert.equal(enqueueGold.body.status, "queued");
      assert.match(enqueueGold.body.jobId, /^job_[a-f0-9]{24}$/);

      const jobId = enqueueGold.body.jobId as string;
      let polled: Record<string, unknown> = {};
      for (let attempt = 0; attempt < 100; attempt++) {
        const pollRes = await request(app).get(`/api/v1/rlvr/eval-jobs/${jobId}`).set("Authorization", authHeader);
        assert.equal(pollRes.status, 200);
        assertZeroHiddenLeakage(pollRes.body, "GET /eval-jobs/:jobId");
        polled = pollRes.body as Record<string, unknown>;
        if (polled["status"] === "completed" || polled["status"] === "failed") {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      assert.equal(polled["status"], "completed");
      const result = polled["result"] as Record<string, unknown>;
      assert.ok(result);
      assert.equal(result["passed"], true);
      assert.equal(result["hardPass"], true);
      assert.ok(typeof result["reward"] === "number" && (result["reward"] as number) >= 0.9);
      const cert = result["certificate"] as Record<string, unknown>;
      assert.equal(cert["algorithm"], "Ed25519");
      assert.equal(cert["keyId"], savedKeyId);

      // Verify certificate produced by async eval job
      const verifyRes = await request(app)
        .post("/api/v1/rlvr/verify-certificate")
        .send({ certificateId: cert["certificateId"] });
      assert.equal(verifyRes.status, 200);
      assert.equal(verifyRes.body.valid, true);

      // Verify eval-jobs.json persisted on disk and readable by a fresh router
      assert.ok(fs.existsSync(path.join(storageDir, "rlvr-hub", "eval-jobs.json")));
      const freshApp = createApp({
        database: db2,
        storage: new LibraryStorage(storageDir),
      });
      setAuthDatabase(db2);
      const persistedJobRes = await request(freshApp)
        .get(`/api/v1/rlvr/eval-jobs/${jobId}`)
        .set("Authorization", authHeader);
      assert.equal(persistedJobRes.status, 200);
      assert.equal(persistedJobRes.body.status, "completed");

      // Enqueue failing hack job
      const enqueueHack = await request(app).post("/api/v1/rlvr/eval-jobs").set("Authorization", authHeader).send({
        envId: "modelscript/rlvr-buck-controller",
        modelId: "async-eval-hack-agent",
        seed: 202,
        submission: hackConstantSource,
      });
      assert.equal(enqueueHack.status, 202);
      const hackJobId = enqueueHack.body.jobId as string;

      let hackPolled: Record<string, unknown> = {};
      for (let attempt = 0; attempt < 100; attempt++) {
        const pollRes = await request(app).get(`/api/v1/rlvr/eval-jobs/${hackJobId}`).set("Authorization", authHeader);
        assert.equal(pollRes.status, 200);
        assertZeroHiddenLeakage(pollRes.body, "GET /eval-jobs/:jobId (hack)");
        hackPolled = pollRes.body as Record<string, unknown>;
        if (hackPolled["status"] === "completed" || hackPolled["status"] === "failed") {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      assert.equal(hackPolled["status"], "completed");
      const hackResult = hackPolled["result"] as Record<string, unknown>;
      assert.equal(hackResult["passed"], false);
      assert.equal(hackResult["hardPass"], false);
      assert.equal(hackResult["reward"], 0);
      assert.equal(hackResult["failedGate"], "gate0_parse_and_antihack");

      // Reject path traversal in eval-jobs
      const badPathRes = await request(app)
        .post("/api/v1/rlvr/eval-jobs")
        .set("Authorization", authHeader)
        .send({
          envId: "modelscript/rlvr-buck-controller",
          submission: { "harness/HiddenLoadStepHarness.mo": "model Hack end Hack;" },
        });
      assert.equal(badPathRes.status, 400);
    },
  );

  await t.test(
    "GET /envs/:org/:name/export supports inspect_ai, harbor, and hf_dataset with zero leakage",
    async () => {
      const app = createApp({
        database: db1,
        storage: new LibraryStorage(storageDir),
      });

      for (const fmt of ["inspect_ai", "harbor", "hf_dataset"] as const) {
        const res = await request(app).get(`/api/v1/rlvr/envs/modelscript/rlvr-buck-controller/export?format=${fmt}`);
        assert.equal(res.status, 200);
        assert.equal(res.body.format, fmt);
        assert.equal(res.body.modality, "code");
        assert.ok(typeof res.body.prompt === "string" && res.body.prompt.includes("Buck Converter"));
        assert.ok(res.body.publicFiles && typeof res.body.publicFiles === "object");
        assert.ok(typeof res.body.publicFiles["Controller.mo"] === "string");
        assert.ok(typeof res.body.publicFiles["PublicPlant.mo"] === "string");
        assert.ok(typeof res.body.publicFiles["PublicTestbench.mo"] === "string");
        assert.deepEqual(res.body.editableFiles, ["Controller.mo"]);
        assert.ok(res.body.publicParams && res.body.publicParams["Vin"]);
        assert.ok(res.body.episode && res.body.sandbox);
        assertZeroHiddenLeakage(res.body, `export?format=${fmt} (buck)`);

        // Also verify CAD environment export
        const cadRes = await request(app).get(
          `/api/v1/rlvr/envs/modelscript/cantilever-sensor-bracket/export?format=${fmt}`,
        );
        assert.equal(cadRes.status, 200);
        assert.equal(cadRes.body.format, fmt);
        assert.equal(cadRes.body.modality, "cad");
        assert.ok(typeof cadRes.body.publicFiles["Bracket.scad"] === "string");
        assert.ok(cadRes.body.publicParams && cadRes.body.publicParams["bolt_span_mm"]);
        assertZeroHiddenLeakage(cadRes.body, `export?format=${fmt} (cad)`);
      }

      // Default format is inspect_ai
      const defaultRes = await request(app).get("/api/v1/rlvr/envs/modelscript/rlvr-buck-controller/export");
      assert.equal(defaultRes.status, 200);
      assert.equal(defaultRes.body.format, "inspect_ai");

      // Unsupported format returns 400
      const badFmtRes = await request(app).get(
        "/api/v1/rlvr/envs/modelscript/rlvr-buck-controller/export?format=invalid_fmt",
      );
      assert.equal(badFmtRes.status, 400);
    },
  );
});
