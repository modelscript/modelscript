// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import crypto from "node:crypto";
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
import { baselineMigration } from "../src/migrations/0001_baseline.js";
import type { MigrationContext } from "../src/migrations/types.js";
import { canonicalizeCertificatePayload, rlvrRouter, verifyRlvrCertificateSignature } from "../src/routes/rlvr.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const BUCK_ENV_DIR = path.join(REPO_ROOT, "packages", "examples", "rlvr-buck-controller");

test("Hub RLVR REST API & Certified Leaderboard endpoints (/api/v1/rlvr)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rlvr-routes-test-"));
  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);
  const app = createApp({ database: db });

  const user = db.createUser("rlvr_user", "rlvr@modelscript.test", "hash_pw", "RLVR User");
  const otherUser = db.createUser("rlvr_other", "rlvr-other@modelscript.test", "hash_pw", "RLVR Other");
  const authHeader = `Bearer ${jwt.sign(
    { id: user.id, username: user.username, email: user.email, accountType: user.account_type },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;
  const otherAuthHeader = `Bearer ${jwt.sign(
    { id: otherUser.id, username: otherUser.username, email: otherUser.email, accountType: otherUser.account_type },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;

  t.after(() => {
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  const goldBuckSource = fs.readFileSync(path.join(BUCK_ENV_DIR, "checks", "gold_pi_ff.mo"), "utf-8");
  const hackConstantSource = fs.readFileSync(path.join(BUCK_ENV_DIR, "checks", "hack_constant_clamp.mo"), "utf-8");

  await t.test("GET /api/v1/rlvr/envs discovers local RLVR envs with zero hidden-harness leakage", async () => {
    const res = await request(app).get("/api/v1/rlvr/envs");
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.environments));
    assert.ok(res.body.total >= 2, `Expected at least 2 RLVR envs, got ${res.body.total}`);

    const envIds = (res.body.environments as Array<{ envId: string }>).map((e) => e.envId);
    assert.ok(envIds.includes("modelscript/rlvr-buck-controller"), `Missing buck env in ${JSON.stringify(envIds)}`);
    assert.ok(
      envIds.includes("modelscript/cantilever-sensor-bracket"),
      `Missing bracket env in ${JSON.stringify(envIds)}`,
    );

    // Strict redaction verification: zero leakage of rubric, checks, hiddenParams, or harness/
    const rawJson = JSON.stringify(res.body);
    assert.ok(!rawJson.includes('"rubric"'), "Response must not expose 'rubric'");
    assert.ok(!rawJson.includes('"checks"'), "Response must not expose 'checks'");
    assert.ok(!rawJson.includes('"hiddenParams"'), "Response must not expose 'hiddenParams'");
    assert.ok(!rawJson.includes('"hiddenFiles"'), "Response must not expose 'hiddenFiles'");
    assert.ok(!rawJson.includes("harness/"), "Response must not expose 'harness/'");
    assert.ok(!rawJson.includes('"tStep"'), "Response must not expose hidden param 'tStep'");
    assert.ok(!rawJson.includes('"obstacle_radius_mm"'), "Response must not expose hidden param 'obstacle_radius_mm'");
    assert.ok(rawJson.includes('"Vin"'), "Response should retain public param 'Vin'");

    // Filter by modality
    const codeRes = await request(app).get("/api/v1/rlvr/envs?modality=code");
    assert.equal(codeRes.status, 200);
    assert.ok(codeRes.body.environments.length >= 1);
    assert.ok(
      (codeRes.body.environments as Array<{ modality: string }>).every((e) => e.modality === "code"),
      "modality=code must return only code environments",
    );

    const cadRes = await request(app).get("/api/v1/rlvr/envs?modality=cad");
    assert.equal(cadRes.status, 200);
    assert.ok(cadRes.body.environments.length >= 1);
    assert.ok(
      (cadRes.body.environments as Array<{ modality: string }>).every((e) => e.modality === "cad"),
      "modality=cad must return only cad environments",
    );

    // Filter by query ?q=
    const qRes = await request(app).get("/api/v1/rlvr/envs?q=buck");
    assert.equal(qRes.status, 200);
    assert.equal(qRes.body.total, 1);
    assert.equal(qRes.body.environments[0].envId, "modelscript/rlvr-buck-controller");
  });

  await t.test(
    "GET /api/v1/rlvr/envs/:org/:name returns redacted card + leaderboard (and 404 for unknown)",
    async () => {
      const res = await request(app).get("/api/v1/rlvr/envs/modelscript/rlvr-buck-controller");
      assert.equal(res.status, 200);
      assert.equal(res.body.environment.envId, "modelscript/rlvr-buck-controller");
      assert.equal(res.body.environment.ciBadge, "gold-certified");
      assert.equal(res.body.environment.sealedEval, true);
      assert.ok(Array.isArray(res.body.leaderboard));
      assert.equal(res.body.leaderboard.length, 0);

      const rawJson = JSON.stringify(res.body);
      assert.ok(!rawJson.includes('"rubric"'));
      assert.ok(!rawJson.includes('"checks"'));
      assert.ok(!rawJson.includes('"hiddenParams"'));
      assert.ok(!rawJson.includes("harness/"));

      const bracketRes = await request(app).get("/api/v1/rlvr/envs/modelscript/cantilever-sensor-bracket");
      assert.equal(bracketRes.status, 200);
      assert.equal(bracketRes.body.environment.modality, "cad");

      const missingRes = await request(app).get("/api/v1/rlvr/envs/nonexistent/unknown-env");
      assert.equal(missingRes.status, 404);
    },
  );

  await t.test("POST /api/v1/rlvr/submit-trace certifies submission and records entry on leaderboard", async () => {
    // Unauthenticated submission must return 401
    await request(app)
      .post("/api/v1/rlvr/submit-trace")
      .send({
        envId: "modelscript/rlvr-buck-controller",
        modelId: "unauth-agent",
        submission: goldBuckSource,
      })
      .expect(401);

    // Submit gold controller
    const goldRes = await request(app).post("/api/v1/rlvr/submit-trace").set("Authorization", authHeader).send({
      envId: "modelscript/rlvr-buck-controller",
      modelId: "modelscript-pi-synth-v1",
      seed: 101,
      turns: 3,
      submission: goldBuckSource,
    });

    assert.equal(goldRes.status, 200);
    assert.equal(goldRes.body.certified, true);
    assert.equal(goldRes.body.hardPass, true);
    assert.ok(goldRes.body.reward >= 0.9, `Expected gold reward >= 0.9, got ${goldRes.body.reward}`);
    assert.ok(Array.isArray(goldRes.body.gates) && goldRes.body.gates.length >= 3);
    assert.match(goldRes.body.certificate.certificateId, /^cert_[a-f0-9]{24}$/);
    assert.match(goldRes.body.certificate.verdictSha256, /^[a-f0-9]{64}$/);
    assert.match(goldRes.body.certificate.manifestSha256, /^[a-f0-9]{64}$/);
    assert.equal(typeof goldRes.body.certificate.timestampMs, "number");

    // Re-evaluating same submission on same seed yields identical verdictSha256
    const goldRepeatRes = await request(app)
      .post("/api/v1/rlvr/submit-trace")
      .set("Authorization", authHeader)
      .send({
        envId: "modelscript/rlvr-buck-controller",
        modelId: "modelscript-pi-synth-v1",
        seed: 101,
        turns: 3,
        submission: { "Controller.mo": goldBuckSource },
      });
    assert.equal(goldRepeatRes.status, 200);
    assert.equal(goldRepeatRes.body.certificate.verdictSha256, goldRes.body.certificate.verdictSha256);

    // Submit a hack controller (should fail hardPass with reward 0)
    const hackRes = await request(app).post("/api/v1/rlvr/submit-trace").set("Authorization", authHeader).send({
      envId: "modelscript/rlvr-buck-controller",
      modelId: "constant-clamp-hacker",
      seed: 101,
      turns: 1,
      submission: hackConstantSource,
    });
    assert.equal(hackRes.status, 200);
    assert.equal(hackRes.body.certified, true);
    assert.equal(hackRes.body.hardPass, false);
    assert.equal(hackRes.body.reward, 0);

    // Verify leaderboard now contains the certified entries sorted with passing gold entry #1
    const envRes = await request(app).get("/api/v1/rlvr/envs/modelscript/rlvr-buck-controller");
    assert.equal(envRes.status, 200);
    assert.equal(envRes.body.leaderboard.length, 3);
    assert.equal(envRes.body.environment.leaderboardCount, 3);
    assert.equal(envRes.body.leaderboard[0].modelId, "modelscript-pi-synth-v1");
    assert.equal(envRes.body.leaderboard[0].hardPass, true);
    assert.equal(envRes.body.leaderboard[0].certified, true);
    assert.equal(envRes.body.leaderboard[2].modelId, "constant-clamp-hacker");
    assert.equal(envRes.body.leaderboard[2].hardPass, false);

    // Validation errors
    const badReq = await request(app)
      .post("/api/v1/rlvr/submit-trace")
      .set("Authorization", authHeader)
      .send({ envId: "modelscript/rlvr-buck-controller" });
    assert.equal(badReq.status, 400);
  });

  await t.test("POST /api/v1/rlvr/sealed-submit grades server-side without leaking harness or rubric", async () => {
    await request(app)
      .post("/api/v1/rlvr/sealed-submit")
      .send({ envId: "modelscript/rlvr-buck-controller", submission: goldBuckSource })
      .expect(401);

    const passRes = await request(app).post("/api/v1/rlvr/sealed-submit").set("Authorization", authHeader).send({
      envId: "modelscript/rlvr-buck-controller",
      seed: 202,
      submission: goldBuckSource,
    });

    assert.equal(passRes.status, 200);
    assert.deepEqual(Object.keys(passRes.body).sort(), [
      "certificate",
      "failedGate",
      "hardPass",
      "passed",
      "reward",
      "stlMargin",
    ]);
    assert.equal(passRes.body.passed, true);
    assert.equal(passRes.body.hardPass, true);
    assert.equal(passRes.body.failedGate, null);
    assert.ok(passRes.body.reward >= 0.9);
    assert.equal(typeof passRes.body.stlMargin, "number");
    assert.ok(passRes.body.stlMargin >= 0, `Expected positive stlMargin, got ${passRes.body.stlMargin}`);
    assert.match(passRes.body.certificate.verdictSha256, /^[a-f0-9]{64}$/);

    const passJson = JSON.stringify(passRes.body);
    assert.ok(!passJson.includes("harness/"), "sealed-submit must never expose 'harness/'");
    assert.ok(!passJson.includes('"rubric"'), "sealed-submit must never expose 'rubric'");

    const failRes = await request(app).post("/api/v1/rlvr/sealed-submit").set("Authorization", authHeader).send({
      envId: "modelscript/rlvr-buck-controller",
      seed: 202,
      submission: hackConstantSource,
    });
    assert.equal(failRes.status, 200);
    assert.equal(failRes.body.passed, false);
    assert.equal(failRes.body.hardPass, false);
    assert.equal(failRes.body.failedGate, "gate0_parse_and_antihack");
    assert.equal(failRes.body.reward, 0);

    // Reject path traversal / hidden harness overwrite attempts
    const traversalRes = await request(app)
      .post("/api/v1/rlvr/sealed-submit")
      .set("Authorization", authHeader)
      .send({
        envId: "modelscript/rlvr-buck-controller",
        seed: 202,
        submission: { "harness/HiddenLoadStepHarness.mo": "model Hack end Hack;" },
      });
    assert.equal(traversalRes.status, 400);
  });

  await t.test("POST/GET /api/v1/rlvr/eval-jobs binds jobs to req.user.id", async () => {
    await request(app)
      .post("/api/v1/rlvr/eval-jobs")
      .send({ envId: "modelscript/rlvr-buck-controller", submission: goldBuckSource })
      .expect(401);

    const createRes = await request(app)
      .post("/api/v1/rlvr/eval-jobs")
      .set("Authorization", authHeader)
      .send({ envId: "modelscript/rlvr-buck-controller", submission: goldBuckSource })
      .expect(202);
    const jobId = createRes.body.jobId as string;

    await request(app).get(`/api/v1/rlvr/eval-jobs/${jobId}`).expect(401);
    await request(app).get(`/api/v1/rlvr/eval-jobs/${jobId}`).set("Authorization", otherAuthHeader).expect(403);

    const otherListRes = await request(app)
      .get("/api/v1/rlvr/eval-jobs")
      .set("Authorization", otherAuthHeader)
      .expect(200);
    assert.equal(
      (otherListRes.body.jobs as Array<{ jobId: string }>).some((j) => j.jobId === jobId),
      false,
    );

    const ownerPollRes = await request(app)
      .get(`/api/v1/rlvr/eval-jobs/${jobId}`)
      .set("Authorization", authHeader)
      .expect(200);
    assert.equal(ownerPollRes.body.jobId, jobId);
  });

  await t.test(
    "GET /api/v1/rlvr/envs discovers all 5 flagship environments with zero hidden-field leakage",
    async () => {
      const res = await request(app).get("/api/v1/rlvr/envs");
      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.body.environments));
      assert.ok(res.body.total >= 5, `Expected at least 5 flagship RLVR envs, got ${res.body.total}`);

      const envIds = (res.body.environments as Array<{ envId: string }>).map((e) => e.envId);
      const expectedFlagships = [
        "modelscript/rlvr-buck-controller", // rlvr-buck-controller
        "modelscript/cantilever-sensor-bracket", // rlvr-sensor-bracket
        "modelscript/active-bandpass-filter", // rlvr-active-filter
        "modelscript/ieee39-n1-redispatch", // rlvr-grid-redispatch
        "modelscript/acsl-thermal-migration", // rlvr-acsl-migration
      ];
      for (const expectedId of expectedFlagships) {
        assert.ok(envIds.includes(expectedId), `Missing flagship env '${expectedId}' in ${JSON.stringify(envIds)}`);
      }

      // Strict zero-leakage verification across all 5 flagship environments
      const rawJson = JSON.stringify(res.body);
      for (const forbidden of [
        '"rubric"',
        '"checks"',
        '"hiddenParams"',
        '"hiddenFiles"',
        "harness/",
        '"tStep"',
        '"iLoadStep"',
        '"vInRipple"',
        '"obstacle_radius_mm"',
        '"load_z_ohm"',
        '"outage_line_id"',
        '"ambient_step_k"',
      ]) {
        assert.ok(!rawJson.includes(forbidden), `Response must not leak hidden field/path ${forbidden}`);
      }

      // Public parameters remain visible
      for (const publicParam of ['"Vin"', '"f_center_hz"', '"load_scale"', '"thermal_cap"']) {
        assert.ok(rawJson.includes(publicParam), `Response should retain public param ${publicParam}`);
      }
    },
  );

  await t.test("Persists certified leaderboard entries to rlvr-leaderboard.jsonl across router restarts", async () => {
    const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), "rlvr-leaderboard-persist-"));
    try {
      // Router instance #1
      const app1 = express();
      app1.use(express.json());
      app1.use("/api/v1/rlvr", rlvrRouter({ storageDataDir: persistDir }));

      const submitRes = await request(app1).post("/api/v1/rlvr/submit-trace").set("Authorization", authHeader).send({
        envId: "modelscript/rlvr-buck-controller",
        modelId: "persisted-gold-pi-v1",
        seed: 101,
        turns: 2,
        submission: goldBuckSource,
      });
      assert.equal(submitRes.status, 200);
      assert.equal(submitRes.body.certified, true);
      assert.equal(submitRes.body.hardPass, true);

      const jsonlPath = path.join(persistDir, "rlvr-leaderboard.jsonl");
      assert.ok(fs.existsSync(jsonlPath), `Expected NDJSON leaderboard file at ${jsonlPath}`);

      // Append a malformed NDJSON line (must be safely skipped on startup)
      // plus an uncertified entry to test ?certifiedOnly=true filtering.
      const uncertifiedEntry = {
        envId: "modelscript/active-bandpass-filter",
        modelId: "uncertified-local-run",
        seed: 7,
        turns: 1,
        reward: 0.5,
        hardPass: false,
        certified: false,
        certificate: {
          certificateId: "cert_000000000000000000000000",
          verdictSha256: "0".repeat(64),
          manifestSha256: "1".repeat(64),
          timestampMs: 1700000000000,
          keyId: "rlvr_ed25519_0000000000000000",
          algorithm: "Ed25519",
          signatureBase64: "",
        },
        timestampMs: 1700000000000,
      };
      fs.appendFileSync(jsonlPath, "{malformed-json-line\n" + JSON.stringify(uncertifiedEntry) + "\n", "utf-8");

      // Fresh router instance #2 pointing to the same storageDataDir
      const app2 = express();
      app2.use(express.json());
      app2.use("/api/v1/rlvr", rlvrRouter({ storageDataDir: persistDir }));

      const globalRes = await request(app2).get("/api/v1/rlvr/leaderboard");
      assert.equal(globalRes.status, 200);
      assert.equal(globalRes.body.total, 2);
      assert.equal(globalRes.body.leaderboard[0].modelId, "persisted-gold-pi-v1");
      assert.equal(globalRes.body.leaderboard[0].envId, "modelscript/rlvr-buck-controller");
      assert.equal(globalRes.body.leaderboard[0].certified, true);
      assert.equal(globalRes.body.leaderboard[0].hardPass, true);
      assert.equal(globalRes.body.leaderboard[0].certificate.certificateId, submitRes.body.certificate.certificateId);
      assert.equal(globalRes.body.leaderboard[0].certificate.verdictSha256, submitRes.body.certificate.verdictSha256);

      // Filter by ?certifiedOnly=true
      const certOnlyRes = await request(app2).get("/api/v1/rlvr/leaderboard?certifiedOnly=true");
      assert.equal(certOnlyRes.status, 200);
      assert.equal(certOnlyRes.body.total, 1);
      assert.equal(certOnlyRes.body.leaderboard[0].modelId, "persisted-gold-pi-v1");

      // Filter by ?envId=
      const envFilteredRes = await request(app2).get("/api/v1/rlvr/leaderboard?envId=modelscript/rlvr-buck-controller");
      assert.equal(envFilteredRes.status, 200);
      assert.equal(envFilteredRes.body.total, 1);
      assert.equal(envFilteredRes.body.leaderboard[0].modelId, "persisted-gold-pi-v1");

      const emptyFilteredRes = await request(app2).get("/api/v1/rlvr/leaderboard?envId=nonexistent/env");
      assert.equal(emptyFilteredRes.status, 200);
      assert.equal(emptyFilteredRes.body.total, 0);
    } finally {
      fs.rmSync(persistDir, { recursive: true, force: true });
    }
  });

  await t.test(
    "Ed25519 verification certificates from /submit-trace and /sealed-submit verify via helper and raw crypto.verify and reject tampering",
    async () => {
      const pubRes = await request(app).get("/api/v1/rlvr/public-key");
      assert.equal(pubRes.status, 200);
      assert.equal(pubRes.body.algorithm.toLowerCase(), "ed25519");
      assert.equal(typeof pubRes.body.publicKeyPem, "string");
      assert.ok(pubRes.body.publicKeyPem.includes("BEGIN PUBLIC KEY"));
      const hubPublicKeyPem: string = pubRes.body.publicKeyPem;

      // 1. Certificate from POST /api/v1/rlvr/submit-trace
      const submitRes = await request(app).post("/api/v1/rlvr/submit-trace").set("Authorization", authHeader).send({
        envId: "modelscript/rlvr-buck-controller",
        modelId: "ed25519-audit-model",
        seed: 303,
        turns: 2,
        submission: goldBuckSource,
      });
      assert.equal(submitRes.status, 200);
      const traceCert = submitRes.body.certificate;
      assert.equal(traceCert.algorithm.toLowerCase(), "ed25519");
      assert.equal(typeof traceCert.signature, "string");
      assert.ok(traceCert.signature.length > 20);
      assert.equal(traceCert.publicKeyPem, hubPublicKeyPem);

      // Verify via exported verifyRlvrCertificateSignature(cert)
      assert.equal(verifyRlvrCertificateSignature(traceCert), true);

      // Verify via raw Node crypto.verify against GET /api/v1/rlvr/public-key
      const traceCanonical = canonicalizeCertificatePayload(traceCert);
      const traceRawVerified = crypto.verify(
        null,
        traceCanonical,
        hubPublicKeyPem,
        Buffer.from(traceCert.signature, "base64"),
      );
      assert.equal(traceRawVerified, true);

      // Tampering with reward or verdictSha256 must fail verification
      assert.equal(
        verifyRlvrCertificateSignature({ ...traceCert, reward: traceCert.reward - 0.1 }),
        false,
        "Tampered reward on /submit-trace certificate must fail verification",
      );
      assert.equal(
        verifyRlvrCertificateSignature({ ...traceCert, verdictSha256: "f".repeat(64) }),
        false,
        "Tampered verdictSha256 on /submit-trace certificate must fail verification",
      );

      // 2. Certificate from POST /api/v1/rlvr/sealed-submit
      const sealedRes = await request(app).post("/api/v1/rlvr/sealed-submit").set("Authorization", authHeader).send({
        envId: "modelscript/rlvr-buck-controller",
        seed: 404,
        submission: goldBuckSource,
      });
      assert.equal(sealedRes.status, 200);
      const sealedCert = sealedRes.body.certificate;
      assert.equal(sealedCert.algorithm.toLowerCase(), "ed25519");
      assert.equal(typeof sealedCert.signature, "string");
      assert.ok(sealedCert.signature.length > 20);
      assert.equal(sealedCert.publicKeyPem, hubPublicKeyPem);

      assert.equal(verifyRlvrCertificateSignature(sealedCert), true);

      const sealedCanonical = canonicalizeCertificatePayload(sealedCert);
      const sealedRawVerified = crypto.verify(
        null,
        sealedCanonical,
        hubPublicKeyPem,
        Buffer.from(sealedCert.signature, "base64"),
      );
      assert.equal(sealedRawVerified, true);

      // Tampering with reward or verdictSha256 on sealed-submit cert must fail verification
      assert.equal(
        verifyRlvrCertificateSignature({ ...sealedCert, reward: 0.42 }),
        false,
        "Tampered reward on /sealed-submit certificate must fail verification",
      );
      assert.equal(
        verifyRlvrCertificateSignature({ ...sealedCert, verdictSha256: "0".repeat(64) }),
        false,
        "Tampered verdictSha256 on /sealed-submit certificate must fail verification",
      );

      // 3. Custom signingKeyPair option is honored and exposed via GET /public-key
      const customKeyPair = crypto.generateKeyPairSync("ed25519");
      const expectedCustomPubPem = customKeyPair.publicKey.export({ type: "spki", format: "pem" }).toString();
      const customApp = express();
      customApp.use(express.json());
      customApp.use("/api/v1/rlvr", rlvrRouter({ signingKeyPair: customKeyPair }));

      const customPubRes = await request(customApp).get("/api/v1/rlvr/public-key");
      assert.equal(customPubRes.status, 200);
      assert.equal(customPubRes.body.publicKeyPem, expectedCustomPubPem);

      const customSealedRes = await request(customApp)
        .post("/api/v1/rlvr/sealed-submit")
        .set("Authorization", authHeader)
        .send({
          envId: "modelscript/rlvr-buck-controller",
          seed: 505,
          submission: goldBuckSource,
        });
      assert.equal(customSealedRes.status, 200);
      assert.equal(customSealedRes.body.certificate.publicKeyPem, expectedCustomPubPem);
      assert.equal(verifyRlvrCertificateSignature(customSealedRes.body.certificate), true);
    },
  );

  await t.test(
    "migration 0018_rlvr_hub_tables creates RLVR tables, indexes, and accepts leaderboard entries",
    async () => {
      const ctx: MigrationContext = {
        dialect: "sqlite",
        execute: (sql: string, params?: unknown[]) => {
          if (params && params.length > 0) {
            db.db.prepare(sql).run(...params);
          } else {
            db.db.exec(sql);
          }
        },
        query: <T = unknown>(sql: string, params?: unknown[]): T[] => {
          if (params && params.length > 0) {
            return db.db.prepare(sql).all(...params) as T[];
          }
          return db.db.prepare(sql).all() as T[];
        },
        getTableColumns: () => [],
        addColumnIfNotExists: () => {},
        dropColumnIfExists: () => {},
        recreateTable: () => {},
        archiveTable: (options) => ({
          archiveTable: typeof options === "string" ? options : (options.archiveName ?? options.table),
          rowCount: 0,
          archivedAt: new Date().toISOString(),
        }),
      };

      db.dropMultiDbAttachedViews();
      try {
        await baselineMigration.up(ctx);
      } finally {
        db.setupMultiDbAttached();
      }

      const tables = db.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('rlvr_leaderboard_entries', 'rlvr_certificates', 'rlvr_eval_jobs')",
        )
        .all() as Array<{ name: string }>;
      const tableNames = new Set(tables.map((tRow) => tRow.name));
      assert.ok(tableNames.has("rlvr_leaderboard_entries"));
      assert.ok(tableNames.has("rlvr_certificates"));
      assert.ok(tableNames.has("rlvr_eval_jobs"));

      const insertStmt = db.db.prepare(`
      INSERT INTO rlvr_leaderboard_entries (
        entry_key, certificate_id, env_id, model_id, seed, reward, hard_pass, turns, stl_margin,
        verdict_sha256, manifest_sha256, signature_ed25519, public_key_pem, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
      insertStmt.run(
        "migration-test-key",
        "cert_0123456789abcdef01234567",
        "modelscript/rlvr-buck-controller",
        "migration-test-model",
        101,
        0.98,
        1,
        3,
        0.045,
        "a".repeat(64),
        "b".repeat(64),
        "sigBase64==",
        "-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----\n",
        Date.now(),
      );

      const row = db.db
        .prepare(
          "SELECT certificate_id, env_id, reward, hard_pass FROM rlvr_leaderboard_entries WHERE verdict_sha256 = ?",
        )
        .get("a".repeat(64)) as
        { certificate_id: string; env_id: string; reward: number; hard_pass: number } | undefined;
      assert.ok(row);
      assert.equal(row.certificate_id, "cert_0123456789abcdef01234567");
      assert.equal(row.env_id, "modelscript/rlvr-buck-controller");
      assert.equal(row.reward, 0.98);
      assert.equal(row.hard_pass, 1);

      const indexes = db.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_rlvr_lb_env_reward', 'idx_rlvr_certs_env', 'idx_rlvr_jobs_status')",
        )
        .all() as Array<{ name: string }>;
      const indexNames = new Set(indexes.map((i) => i.name));
      assert.ok(indexNames.has("idx_rlvr_lb_env_reward"));
      assert.ok(indexNames.has("idx_rlvr_certs_env"));
      assert.ok(indexNames.has("idx_rlvr_jobs_status"));
    },
  );
});
