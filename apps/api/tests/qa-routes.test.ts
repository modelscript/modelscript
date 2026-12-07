// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

const { LibraryDatabase } = await import("../src/database.js");
const { JWT_SECRET, setAuthDatabase } = await import("../src/middleware/auth-middleware.js");
const { qaRouter, verifyCodePatchLightweight } = await import("../src/routes/qa.js");

test("Branched Stack Overflow Q&A API & Space Git Graduation", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-qa-routes-test-"));
  const prevGitReposDir = process.env["GIT_REPOS_DIR"];
  process.env["GIT_REPOS_DIR"] = path.join(tmpDir, "git-repos");

  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);

  db.db
    .prepare(
      `INSERT OR IGNORE INTO users (id, username, email, password_hash, display_name, account_type)
       VALUES (1, 'alice', 'alice@modelscript.org', 'hash', 'Alice', 'user'),
              (2, 'bob', 'bob@modelscript.org', 'hash', 'Bob', 'user')`,
    )
    .run();

  const aliceToken = jwt.sign(
    { id: 1, username: "alice", email: "alice@modelscript.org", accountType: "user" },
    JWT_SECRET,
    { expiresIn: "1h" },
  );
  const bobToken = jwt.sign({ id: 2, username: "bob", email: "bob@modelscript.org", accountType: "user" }, JWT_SECRET, {
    expiresIn: "1h",
  });

  const space = db.createSpace({
    slug: "dae-knowledge",
    name: "DAE Knowledge Vault",
    ownerType: "user",
    userId: 1,
    creatorUserId: 1,
    domainPreset: "systems_general",
    visibility: "public",
  });

  const app = express();
  app.use(express.json());
  app.use("/api/v1/qa", qaRouter(db));

  t.after(() => {
    if (prevGitReposDir === undefined) {
      delete process.env["GIT_REPOS_DIR"];
    } else {
      process.env["GIT_REPOS_DIR"] = prevGitReposDir;
    }
    try {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures
    }
  });

  let rootThreadId = "";
  let secondThreadId = "";
  let unverifiedAnswerId = "";
  let verifiedAnswerId = "";
  let rootBranchId = "";
  let childBranchId = "";

  await t.test("1. verifyCodePatchLightweight validates syntax and dialect structure", () => {
    const validMo = verifyCodePatchLightweight(
      `model FixedCircuit\n  Real v(start=1.0);\nequation\n  der(v) = -v;\nend FixedCircuit;`,
      "modelica",
    );
    assert.equal(validMo.passed, true);
    assert.equal(validMo.gates.gate1Syntax, true);
    assert.equal(validMo.gates.gate2Structure, true);
    assert.equal(validMo.diagnostics.length, 0);

    const unbalancedMo = verifyCodePatchLightweight(
      `model Broken\n  Real v(start=1.0;\nequation\n  der(v) = -v;\nend Broken;`,
      "modelica",
    );
    assert.equal(unbalancedMo.passed, false);
    assert.equal(unbalancedMo.gates.gate1Syntax, false);
    assert.ok(unbalancedMo.diagnostics.length > 0);

    const missingKeywordsMo = verifyCodePatchLightweight(`just some prose without keywords (1 + 2)`, "modelica");
    assert.equal(missingKeywordsMo.passed, false);
    assert.equal(missingKeywordsMo.gates.gate1Syntax, true);
    assert.equal(missingKeywordsMo.gates.gate2Structure, false);

    const validSpice = verifyCodePatchLightweight(
      `.subckt rc_lp in out gnd\nR1 in out 1k\n.tran 1u 1m\n.ends`,
      "spice",
    );
    assert.equal(validSpice.passed, true);

    const emptyPatch = verifyCodePatchLightweight("   ", "modelica");
    assert.equal(emptyPatch.passed, false);
    assert.equal(emptyPatch.gates.gate1Syntax, false);
    assert.equal(emptyPatch.gates.gate2Structure, false);
  });

  await t.test("2. POST / requires auth and creates Q&A threads linked to wikiSlug and Space", async () => {
    await request(app)
      .post("/api/v1/qa")
      .send({ title: "Unauth", bodyMd: "Should fail", domain: "electrical" })
      .expect(401);

    const res1 = await request(app)
      .post("/api/v1/qa")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        title: "Fixing high-index DAE singularity in ideal clutch",
        bodyMd: "Connecting two inertias with an ideal clutch triggers an index-2 DAE error during initialization.",
        domain: "mechanics",
        wikiSlug: "mechanics/high-index-dae-clutch",
        spaceId: space.id,
        mreCode: `model IdealClutchMRE\n  Real w1, w2;\nequation\n  w1 = w2;\nend IdealClutchMRE;`,
        dialect: "modelica",
        tags: ["dae", "index-reduction", "clutch"],
        split: "sft",
      })
      .expect(201);

    rootThreadId = res1.body.thread.id;
    assert.ok(rootThreadId.startsWith("qa_"));
    assert.equal(res1.body.thread.wikiSlug, "mechanics/high-index-dae-clutch");
    assert.equal(res1.body.thread.spaceId, space.id);
    assert.equal(res1.body.thread.status, "open");
    assert.deepEqual(res1.body.thread.tags, ["dae", "index-reduction", "clutch"]);

    const res2 = await request(app)
      .post("/api/v1/qa")
      .set("Authorization", `Bearer ${bobToken}`)
      .send({
        title: "SPICE convergence aid for switching regulator",
        bodyMd: "Transient simulation fails with timestep too small in buck converter.",
        domain: "electrical",
        wikiSlug: "electrical/spice-timestep",
        dialect: "spice",
        tags: ["spice", "convergence"],
      })
      .expect(201);

    secondThreadId = res2.body.thread.id;
    assert.ok(secondThreadId.startsWith("qa_"));
  });

  await t.test("3. POST /:id/answers posts competing unverified and compiler-verified answers", async () => {
    const unverifiedRes = await request(app)
      .post(`/api/v1/qa/${rootThreadId}/answers`)
      .set("Authorization", `Bearer ${bobToken}`)
      .send({
        bodyMd: "Try adding an unclosed parenthesis or quick hack.",
        codePatch: "model BrokenPatch\n  Real x(start=0;\nequation\n  x = 0;\nend BrokenPatch;",
      })
      .expect(201);

    unverifiedAnswerId = unverifiedRes.body.answer.id;
    assert.ok(unverifiedAnswerId.startsWith("ans_"));
    assert.equal(unverifiedRes.body.answer.isCompilerVerified, false);
    assert.equal(unverifiedRes.body.answer.gateCertificate.passed, false);
    assert.equal(unverifiedRes.body.thread.status, "answered");

    const verifiedRes = await request(app)
      .post(`/api/v1/qa/${rootThreadId}/answers`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        bodyMd: "Introduce a compliant damper or stateSelect=StateSelect.prefer on the primary inertia.",
        codePatch: `model CompliantClutch\n  Real w1(start=1.0, stateSelect=StateSelect.prefer);\n  Real w2;\nequation\n  der(w1) = -0.1 * w1;\n  w2 = w1;\nend CompliantClutch;`,
      })
      .expect(201);

    verifiedAnswerId = verifiedRes.body.answer.id;
    assert.ok(verifiedAnswerId.startsWith("ans_"));
    assert.equal(verifiedRes.body.answer.isCompilerVerified, true);
    assert.equal(verifiedRes.body.answer.gateCertificate.passed, true);
    assert.equal(verifiedRes.body.answer.gateCertificate.gates.gate1Syntax, true);
    assert.equal(verifiedRes.body.answer.gateCertificate.gates.gate2Structure, true);
  });

  await t.test("4. POST /:id/branches creates nested branches and infers verification outcome", async () => {
    const rootBranchRes = await request(app)
      .post(`/api/v1/qa/${rootThreadId}/branches`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        branchTitle: "Variant: Slipping friction phase with dry damping",
        questionDeltaMd: "What if the clutch transitions between stuck and slipping modes?",
        answerMd: "Use a regularized tanh friction law to avoid chattering events.",
        codePatch: `function regularizedFriction\n  input Real w_rel;\n  output Real tau;\nalgorithm\n  tau := 10.0 * tanh(50.0 * w_rel);\nend regularizedFriction;`,
      })
      .expect(201);

    rootBranchId = rootBranchRes.body.branch.id;
    assert.ok(rootBranchId.startsWith("br_"));
    assert.equal(rootBranchRes.body.branch.parentBranchId, null);
    assert.equal(rootBranchRes.body.branch.outcome, "verified_solution");
    assert.equal(rootBranchRes.body.branch.verificationGate.passed, true);

    const childBranchRes = await request(app)
      .post(`/api/v1/qa/${rootThreadId}/branches`)
      .set("Authorization", `Bearer ${bobToken}`)
      .send({
        parentBranchId: rootBranchId,
        branchTitle: "Pitfall: Discontinuous sign() without noEvent",
        questionDeltaMd: "Can I use sign(w_rel) directly instead of tanh?",
        answerMd: "Avoid raw sign() without smoothing as it causes chattering at zero velocity.",
        outcome: "pitfall_negative",
      })
      .expect(201);

    childBranchId = childBranchRes.body.branch.id;
    assert.equal(childBranchRes.body.branch.parentBranchId, rootBranchId);
    assert.equal(childBranchRes.body.branch.outcome, "pitfall_negative");
  });

  await t.test("5. POST /:id/vote updates votes transactionally across threads, answers, and branches", async () => {
    const v1 = await request(app)
      .post(`/api/v1/qa/${rootThreadId}/vote`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ targetKind: "thread", targetId: rootThreadId, delta: 1 })
      .expect(200);
    assert.equal(v1.body.upvotes, 1);

    // Duplicate vote from same user should be idempotent
    const v1Dup = await request(app)
      .post(`/api/v1/qa/${rootThreadId}/vote`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ targetKind: "thread", targetId: rootThreadId, delta: 1 })
      .expect(200);
    assert.equal(v1Dup.body.upvotes, 1);

    const v2 = await request(app)
      .post(`/api/v1/qa/${rootThreadId}/vote`)
      .set("Authorization", `Bearer ${bobToken}`)
      .send({ targetKind: "thread", targetId: rootThreadId, delta: 1 })
      .expect(200);
    assert.equal(v2.body.upvotes, 2);

    // Upvote verified answer, downvote unverified answer
    const ansUp = await request(app)
      .post(`/api/v1/qa/${rootThreadId}/vote`)
      .set("Authorization", `Bearer ${bobToken}`)
      .send({ targetKind: "answer", targetId: verifiedAnswerId, delta: 1 })
      .expect(200);
    assert.equal(ansUp.body.upvotes, 1);

    const ansDown = await request(app)
      .post(`/api/v1/qa/${rootThreadId}/vote`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ targetKind: "answer", targetId: unverifiedAnswerId, delta: -1 })
      .expect(200);
    assert.equal(ansDown.body.downvotes, 1);

    // Flip vote on branch (+1 -> -1)
    const brUp = await request(app)
      .post(`/api/v1/qa/${rootThreadId}/vote`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ targetKind: "branch", targetId: rootBranchId, delta: 1 })
      .expect(200);
    assert.equal(brUp.body.upvotes, 1);

    const brFlip = await request(app)
      .post(`/api/v1/qa/${rootThreadId}/vote`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ targetKind: "branch", targetId: rootBranchId, delta: -1 })
      .expect(200);
    assert.equal(brFlip.body.upvotes, -1);
  });

  await t.test(
    "6. POST /:id/answers/:answerId/accept labels DPO chosen/rejected and marks thread verified",
    async () => {
      const acceptRes = await request(app)
        .post(`/api/v1/qa/${rootThreadId}/answers/${verifiedAnswerId}/accept`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .expect(200);

      assert.equal(acceptRes.body.thread.acceptedAnswerId, verifiedAnswerId);
      assert.equal(acceptRes.body.thread.status, "verified");
      assert.equal(acceptRes.body.acceptedAnswer.isAccepted, true);
      assert.equal(acceptRes.body.acceptedAnswer.dpoRole, "chosen");

      const rejected = acceptRes.body.answers.find((a: { id: string }) => a.id === unverifiedAnswerId);
      assert.ok(rejected);
      assert.equal(rejected.isAccepted, false);
      assert.equal(rejected.dpoRole, "rejected");
    },
  );

  await t.test("7. GET / filters/sorts and GET /:id returns answers, branches, and variantSummary", async () => {
    // Attach chat_cluster_variants to rootThreadId
    db.db
      .prepare(
        `INSERT INTO chat_cluster_variants
         (cluster_id, canonical_qa_id, branch_id, trace_id, redacted_prompt, redacted_response, outcome, source_model, tenant_scope, allow_training_opt_in, similarity_score)
         VALUES
         ('clu_1', ?, NULL, 'tr_1', 'My clutch model fails with DAE index 2', 'Use StateSelect.prefer', 'passed', 'claude-sonnet-4', 'public', 1, 0.96),
         ('clu_1', ?, ?, 'tr_2', 'Dry friction clutch chatters at zero speed', 'Use tanh smoothing', 'passed', 'gemini-2.5-pro', 'public', 1, 0.91)`,
      )
      .run(rootThreadId, rootThreadId, rootBranchId);
    db.db.prepare("UPDATE qa_threads SET variant_count = 2 WHERE id = ?").run(rootThreadId);

    const listVerified = await request(app).get("/api/v1/qa?verifiedOnly=true&tag=dae&sort=votes").expect(200);
    assert.equal(listVerified.body.total, 1);
    assert.equal(listVerified.body.threads[0].id, rootThreadId);

    const listSearch = await request(app).get("/api/v1/qa?q=switching%20regulator&dialect=spice").expect(200);
    assert.equal(listSearch.body.total, 1);
    assert.equal(listSearch.body.threads[0].id, secondThreadId);

    const listUnanswered = await request(app).get("/api/v1/qa?sort=unanswered").expect(200);
    assert.equal(listUnanswered.body.total, 2);
    assert.equal(listUnanswered.body.threads[0].id, secondThreadId);

    const detailRes = await request(app).get(`/api/v1/qa/${rootThreadId}`).expect(200);
    assert.equal(detailRes.body.thread.id, rootThreadId);
    assert.equal(detailRes.body.answers.length, 2);
    assert.equal(detailRes.body.answers[0].id, verifiedAnswerId);
    assert.equal(detailRes.body.branches.length, 2);
    assert.equal(detailRes.body.variantSummary.count, 2);
    assert.deepEqual(detailRes.body.variantSummary.sourceModels.sort(), ["claude-sonnet-4", "gemini-2.5-pro"]);
    assert.equal(detailRes.body.variantSummary.samplePrompts.length, 2);
  });

  await t.test("8. POST /:id/graduate serializes SFT artifacts, updates status, and opens Space ECO", async () => {
    const gradRes = await request(app)
      .post(`/api/v1/qa/${rootThreadId}/graduate`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ spaceId: space.id })
      .expect(200);

    assert.equal(gradRes.body.qaArtifactPath, `sft/${rootThreadId}.qa.json`);
    assert.equal(gradRes.body.variantsArtifactPath, `sft/${rootThreadId}.variants.jsonl`);
    assert.equal(gradRes.body.thread.status, "graduated");
    assert.ok(gradRes.body.commitSha);
    assert.equal(gradRes.body.thread.graduatedCommitSha, gradRes.body.commitSha);
    assert.ok(gradRes.body.ecoId);
    assert.equal(gradRes.body.thread.graduatedEcoId, gradRes.body.ecoId);

    assert.equal(gradRes.body.qaJson.id, rootThreadId);
    assert.equal(gradRes.body.qaJson.branches.length, 2);
    assert.equal(gradRes.body.qaJson.dpoPairs.length, 1);
    assert.equal(gradRes.body.qaJson.dpoPairs[0].chosenAnswerId, verifiedAnswerId);
    assert.equal(gradRes.body.qaJson.dpoPairs[0].rejectedAnswerId, unverifiedAnswerId);

    const variantLines = gradRes.body.variantsJsonl.trim().split("\n");
    assert.equal(variantLines.length, 2);
    assert.equal(JSON.parse(variantLines[0]).canonicalQaId, rootThreadId);

    const ecos = db.getSpaceEcoProposals(space.id);
    assert.ok(ecos.some((e) => e.id === gradRes.body.ecoId));
  });

  await t.test("9. POST /:id/promote-rlvr scaffolds @modelscript/rlvr-core task specification", async () => {
    const rlvrRes = await request(app)
      .post(`/api/v1/qa/${rootThreadId}/promote-rlvr`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({})
      .expect(200);

    assert.ok(rlvrRes.body.envId.includes(rootThreadId));
    assert.equal(rlvrRes.body.dialect, "modelica");
    assert.equal(rlvrRes.body.title, "Fixing high-index DAE singularity in ideal clutch");
    assert.equal(rlvrRes.body.sourceQaId, rootThreadId);
    assert.ok(rlvrRes.body.prompt.includes("Fixing high-index DAE singularity"));
    assert.ok(Array.isArray(rlvrRes.body.publicFiles) && rlvrRes.body.publicFiles.length >= 1);
    assert.equal(rlvrRes.body.publicFiles[0].path, "Model.mo");
    assert.ok(rlvrRes.body.publicFiles[0].content.includes("IdealClutchMRE"));
    assert.ok(Array.isArray(rlvrRes.body.hiddenFiles) && rlvrRes.body.hiddenFiles.length >= 1);
    assert.equal(rlvrRes.body.rubric.schemaVersion, "1.0.0");
    assert.ok(Array.isArray(rlvrRes.body.rubric.gates) && rlvrRes.body.rubric.gates.length >= 2);
  });
});
