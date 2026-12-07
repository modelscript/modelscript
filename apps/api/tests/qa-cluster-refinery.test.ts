// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

const { LibraryDatabase } = await import("../src/database.js");
const { JWT_SECRET, setAuthDatabase } = await import("../src/middleware/auth-middleware.js");
const { curationRouter } = await import("../src/routes/curation.js");
const {
  computeTokenCosineSimilarity,
  extractStructuralFingerprint,
  publishClusterToQa,
  runChatTraceClusteringSweep,
  scrubChatText,
} = await import("../src/services/qa-cluster-refinery.js");

type DbType = InstanceType<typeof LibraryDatabase>;

function insertTrace(
  db: DbType,
  opts: {
    traceId: string;
    tenantScope: "public" | "org" | "project-private";
    allowTrainingOptIn: 0 | 1;
    dialect?: string;
    modelRef?: string;
    prompt: string;
    responseText?: string;
    editOutcome?: "none" | "accepted" | "reverted" | "manual_fixed";
    userFixedCode?: string | null;
    userRating?: "up" | "down" | null;
    failureTags?: string[];
    gateInitial?: Record<string, unknown> | null;
    gateFinal?: Record<string, unknown> | null;
  },
) {
  const promptHash = crypto.createHash("sha256").update(opts.prompt).digest("hex");
  db.db
    .prepare(
      `INSERT INTO ai_interaction_traces (
         trace_id, session_id, user_id, org_id, tenant_scope, dialect, compute_dial,
         model_ref, prompt_hash, redacted_prompt, response_text,
         gate1_to_4_initial_json, gate1_to_4_final_json,
         edit_outcome, user_fixed_code, user_rating, failure_tags_json,
         allow_training_opt_in
       ) VALUES (?, 'sess_1', NULL, NULL, ?, ?, 'auto-escalate', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.traceId,
      opts.tenantScope,
      opts.dialect ?? "modelica",
      opts.modelRef ?? "claude-sonnet-4",
      promptHash,
      opts.prompt,
      opts.responseText ?? "",
      opts.gateInitial ? JSON.stringify(opts.gateInitial) : null,
      opts.gateFinal ? JSON.stringify(opts.gateFinal) : null,
      opts.editOutcome ?? "none",
      opts.userFixedCode ?? null,
      opts.userRating ?? null,
      JSON.stringify(opts.failureTags ?? []),
      opts.allowTrainingOptIn,
    );
}

test("Chatbox Trace Refinery & Hybrid Clusterer: privacy gate, scrubbing, clustering, and Q&A publishing", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-cluster-refinery-test-"));
  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);

  const app = express();
  app.locals["database"] = db;
  app.use(express.json());
  app.use("/api/v1/curation", curationRouter(db));

  t.after(() => {
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  });

  const curator = db.createUser("curator_alice", "curator@modelscript.test", "hash_pw", "Curator Alice");
  assert.ok(curator);
  const authHeader = `Bearer ${jwt.sign(
    { id: curator.id, username: curator.username, email: curator.email, accountType: curator.account_type },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;

  await t.test("scrubChatText redacts secrets, emails, Unix/Windows paths, and long hex tokens", () => {
    const raw = [
      "Contact me at engineer.alice@acme-corp.com with key sk-proj-abcdef1234567890abcd.",
      "File is at /home/alice/secret_workspace/thermal_model.mo",
      "Or on Windows C:\\Users\\alice\\Documents\\circuit.mo",
      "Token 0xdeadbeef0123456789abcdef01234567 failed.",
    ].join("\n");

    const scrubbed = scrubChatText(raw);
    assert.ok(!scrubbed.includes("engineer.alice@acme-corp.com"), "Email must be scrubbed");
    assert.ok(!scrubbed.includes("sk-proj-abcdef1234567890abcd"), "API secret must be scrubbed");
    assert.ok(!scrubbed.includes("/home/alice"), "Unix home path must be scrubbed");
    assert.ok(!scrubbed.includes("C:\\Users\\alice"), "Windows home path must be scrubbed");
    assert.ok(!scrubbed.includes("deadbeef0123456789abcdef01234567"), "Hex token must be scrubbed");

    assert.ok(scrubbed.includes("[REDACTED_EMAIL]"));
    assert.ok(scrubbed.includes("[REDACTED_SECRET]"));
    assert.ok(scrubbed.includes("[REDACTED_PATH]"));
    assert.ok(scrubbed.includes("[REDACTED_TOKEN]"));
  });

  await t.test(
    "extractStructuralFingerprint & computeTokenCosineSimilarity extract codes, symbols, and similarity",
    () => {
      const fp1 = extractStructuralFingerprint({
        dialect: "modelica",
        redacted_prompt:
          "Getting M3001 type mismatch on component 'R1' in Modelica.Electrical.Analog.Basic.Resistor when setting R = true.",
        failure_tags_json: JSON.stringify(["M3001", "type-mismatch"]),
        gate1_to_4_initial_json: JSON.stringify({
          gate1GlrSyntax: true,
          gate2QudvUnits: false,
          diagnostics: ["[M3001] Type mismatch for 'R1'"],
        }),
      });
      assert.equal(fp1.dialect, "modelica");
      assert.equal(fp1.primaryErrorCode, "M3001");
      assert.equal(fp1.primarySymbol, "Modelica.Electrical.Analog.Basic.Resistor");
      assert.ok(fp1.tokens.length > 3);

      const fp2 = extractStructuralFingerprint({
        dialect: "modelica",
        redacted_prompt: "Error M3001 type mismatch on Modelica.Electrical.Analog.Basic.Resistor parameter R binding.",
        failure_tags_json: JSON.stringify(["M3001"]),
      });

      const simSame = computeTokenCosineSimilarity(fp1.tokens, fp2.tokens);
      const simSelf = computeTokenCosineSimilarity(fp1.tokens, fp1.tokens);
      const simDisjoint = computeTokenCosineSimilarity(fp1.tokens, ["totally", "unrelated", "spice", "mosfet"]);

      assert.equal(simSelf, 1);
      assert.ok(simSame > 0.35, `Expected high cosine similarity, got ${simSame}`);
      assert.equal(simDisjoint, 0);
    },
  );

  let primaryClusterId = "";
  let highAbandonClusterId = "";
  let mergeCandidateClusterId = "";

  await t.test("enforces strict privacy gate, scrubs PII on ingestion, and collapses similar traces", () => {
    // Excluded traces: project-private (opt-in=1), org (opt-in=1), public (opt-in=0)
    insertTrace(db, {
      traceId: "tr_priv_1",
      tenantScope: "project-private",
      allowTrainingOptIn: 1,
      prompt: "PRIVATE_SECRET_MARKER M3001 on Modelica.Electrical.Analog.Basic.Resistor",
      responseText: "PRIVATE_RESPONSE_MARKER",
      editOutcome: "accepted",
    });
    insertTrace(db, {
      traceId: "tr_org_1",
      tenantScope: "org",
      allowTrainingOptIn: 1,
      prompt: "ORG_SECRET_MARKER M3001 on Modelica.Electrical.Analog.Basic.Resistor",
      responseText: "ORG_RESPONSE_MARKER",
      editOutcome: "accepted",
    });
    insertTrace(db, {
      traceId: "tr_no_opt_1",
      tenantScope: "public",
      allowTrainingOptIn: 0,
      prompt: "NO_OPTIN_MARKER M3001 on Modelica.Electrical.Analog.Basic.Resistor",
      responseText: "NO_OPTIN_RESPONSE",
      editOutcome: "accepted",
    });

    // Eligible cluster 1: 3 similar public opt-in Modelica M3001 traces across 3 models
    insertTrace(db, {
      traceId: "tr_pub_m3001_1",
      tenantScope: "public",
      allowTrainingOptIn: 1,
      dialect: "modelica",
      modelRef: "claude-sonnet-4",
      prompt: [
        "Hi, I am bob@example.org at /home/bob/proj/Circuit.mo.",
        "Getting M3001 type mismatch in Modelica.Electrical.Analog.Basic.Resistor for R.",
        "```modelica",
        "model BadCircuit",
        "  Modelica.Electrical.Analog.Basic.Resistor R1(R = true);",
        "end BadCircuit;",
        "```",
      ].join("\n"),
      responseText:
        "Change `R = true` to a Real value like `R = 100.0`.\n```modelica\nmodel BadCircuit\n  Modelica.Electrical.Analog.Basic.Resistor R1(R = 100.0);\nend BadCircuit;\n```",
      editOutcome: "accepted",
      failureTags: ["M3001"],
      gateFinal: {
        gate1GlrSyntax: true,
        gate2QudvUnits: true,
        gate3SmtFeasibility: true,
        gate4DaeBalance: true,
      },
    });

    insertTrace(db, {
      traceId: "tr_pub_m3001_2",
      tenantScope: "public",
      allowTrainingOptIn: 1,
      dialect: "modelica",
      modelRef: "gpt-4.1",
      prompt:
        "Modelica error M3001 type mismatch on Modelica.Electrical.Analog.Basic.Resistor parameter R with token 0xabcdef0123456789abcdef0123456789.",
      responseText: 'Try setting R = "100" as string.',
      editOutcome: "reverted",
      userRating: "down",
      failureTags: ["M3001"],
    });

    insertTrace(db, {
      traceId: "tr_pub_m3001_3",
      tenantScope: "public",
      allowTrainingOptIn: 1,
      dialect: "modelica",
      modelRef: "gemini-2.5-pro",
      prompt:
        "Why does Modelica.Electrical.Analog.Basic.Resistor throw M3001 type mismatch when binding integer or boolean to R?",
      responseText: "Use Real parameter value for R in Resistor.",
      editOutcome: "manual_fixed",
      userFixedCode:
        "model FixedCircuit\n  Modelica.Electrical.Analog.Basic.Resistor R1(R = 100.0);\nend FixedCircuit;",
      failureTags: ["M3001"],
      gateFinal: {
        gate1GlrSyntax: true,
        gate2QudvUnits: true,
        gate3SmtFeasibility: true,
        gate4DaeBalance: true,
      },
    });

    // Eligible cluster 2: high-abandonment singular Jacobian cluster
    insertTrace(db, {
      traceId: "tr_pub_jac_1",
      tenantScope: "public",
      allowTrainingOptIn: 1,
      dialect: "modelica",
      modelRef: "claude-sonnet-4",
      prompt: "Solver failed with singular Jacobian in model 'PendulumDAE' during initialization.",
      responseText: "Try increasing tolerance.",
      editOutcome: "reverted",
      userRating: "down",
      failureTags: ["singular Jacobian"],
    });
    insertTrace(db, {
      traceId: "tr_pub_jac_2",
      tenantScope: "public",
      allowTrainingOptIn: 1,
      dialect: "modelica",
      modelRef: "gpt-4.1",
      prompt: "Getting singular Jacobian initialization failure in model 'PendulumDAE' equations.",
      responseText: "Remove all equations.",
      editOutcome: "none",
      userRating: "down",
      failureTags: ["singular Jacobian"],
    });

    // Eligible cluster 3: separate M3001 cluster with distinct symbol for merge test later
    insertTrace(db, {
      traceId: "tr_pub_cap_1",
      tenantScope: "public",
      allowTrainingOptIn: 1,
      dialect: "modelica",
      modelRef: "qwen-coder-32b",
      prompt: 'Getting M3001 type mismatch in Modelica.Electrical.Analog.Basic.Capacitor when setting C = "1uF".',
      responseText: "Use Real SI Farads: `C = 1e-6`.",
      editOutcome: "accepted",
      failureTags: ["M3001"],
    });

    const sweep = runChatTraceClusteringSweep(db);
    assert.equal(sweep.processedTraces, 6, "Only the 6 public opt-in traces should be processed");
    assert.equal(sweep.createdClusters, 3);
    assert.equal(sweep.updatedClusters, 0);

    // Ensure zero excluded traces entered chat_cluster_variants
    const variantRows = db.db.prepare(`SELECT trace_id, redacted_prompt FROM chat_cluster_variants`).all() as Array<{
      trace_id: string;
      redacted_prompt: string;
    }>;
    const variantTraceIds = new Set(variantRows.map((r) => r.trace_id));
    assert.equal(variantTraceIds.has("tr_priv_1"), false);
    assert.equal(variantTraceIds.has("tr_org_1"), false);
    assert.equal(variantTraceIds.has("tr_no_opt_1"), false);
    assert.equal(variantRows.length, 6);

    // Ensure PII/paths/tokens were scrubbed before persistence
    const allPrompts = variantRows.map((r) => r.redacted_prompt).join("\n");
    assert.ok(!allPrompts.includes("bob@example.org"));
    assert.ok(!allPrompts.includes("/home/bob"));
    assert.ok(!allPrompts.includes("abcdef0123456789abcdef0123456789"));
    assert.ok(!allPrompts.includes("PRIVATE_SECRET_MARKER"));
    assert.ok(!allPrompts.includes("ORG_SECRET_MARKER"));
    assert.ok(!allPrompts.includes("NO_OPTIN_MARKER"));

    // Verify cluster 1 metrics & draft QA synthesis
    const clusters = db.db.prepare(`SELECT * FROM chat_episode_clusters ORDER BY episode_count DESC`).all() as Array<{
      id: string;
      primary_error_code: string | null;
      primary_symbol: string | null;
      episode_count: number;
      pass_rate: number;
      abandon_rate: number;
      draft_qa_json: string;
    }>;
    assert.equal(clusters.length, 3);

    const m3001Cluster = clusters.find(
      (c) => c.primary_error_code === "M3001" && c.primary_symbol === "Modelica.Electrical.Analog.Basic.Resistor",
    );
    assert.ok(m3001Cluster);
    primaryClusterId = m3001Cluster.id;
    assert.equal(m3001Cluster.episode_count, 3);
    assert.ok(Math.abs(m3001Cluster.pass_rate - 2 / 3) < 0.01);
    assert.ok(Math.abs(m3001Cluster.abandon_rate - 1 / 3) < 0.01);

    const draftQa = JSON.parse(m3001Cluster.draft_qa_json);
    assert.deepEqual(new Set(draftQa.sourceModels), new Set(["claude-sonnet-4", "gpt-4.1", "gemini-2.5-pro"]));
    assert.ok(draftQa.mreCode && draftQa.mreCode.includes("BadCircuit"));
    assert.ok(draftQa.codePatch && draftQa.codePatch.includes("100.0"));
    assert.ok(draftQa.pitfalls.length >= 1);
    assert.ok(draftQa.branches.some((b: { outcome: string }) => b.outcome === "pitfall_negative"));

    const jacCluster = clusters.find((c) => c.primary_error_code === "singular-jacobian");
    assert.ok(jacCluster);
    highAbandonClusterId = jacCluster.id;
    assert.equal(jacCluster.episode_count, 2);
    assert.equal(jacCluster.pass_rate, 0);
    assert.equal(jacCluster.abandon_rate, 1);

    const capCluster = clusters.find((c) => c.primary_symbol === "Modelica.Electrical.Analog.Basic.Capacitor");
    assert.ok(capCluster);
    mergeCandidateClusterId = capCluster.id;

    // Second sweep with no new traces is a no-op
    const resweep = runChatTraceClusteringSweep(db);
    assert.equal(resweep.processedTraces, 0);
    assert.equal(resweep.createdClusters, 0);
  });

  await t.test(
    "routes require auth for mutations and support listing, detail, sweep, RLVR draft, publish, merge, and dismiss",
    async () => {
      // Unauthenticated POSTs must fail with 401
      await request(app).post("/api/v1/curation/clusters/run").send({}).expect(401);
      await request(app).post(`/api/v1/curation/clusters/${primaryClusterId}/publish`).send({}).expect(401);

      // GET /clusters with filters & sort
      const listRes = await request(app)
        .get("/api/v1/curation/clusters?status=pending&dialect=modelica&sort=episodes")
        .expect(200);
      assert.equal(listRes.body.total, 3);
      assert.equal(listRes.body.clusters[0].id, primaryClusterId);

      const abandonRes = await request(app).get("/api/v1/curation/clusters?sort=abandon_rate").expect(200);
      assert.equal(abandonRes.body.clusters[0].id, highAbandonClusterId);

      // GET /clusters/:id
      const detailRes = await request(app).get(`/api/v1/curation/clusters/${primaryClusterId}`).expect(200);
      assert.equal(detailRes.body.cluster.id, primaryClusterId);
      assert.equal(detailRes.body.variants.length, 3);
      assert.ok(Array.isArray(detailRes.body.variantsByOutcome.accepted));
      assert.ok(Array.isArray(detailRes.body.variantsByOutcome.manual_fixed));
      assert.ok(Array.isArray(detailRes.body.variantsByOutcome.reverted));

      // Add one more trace and trigger POST /clusters/run -> merges into existing primaryClusterId
      insertTrace(db, {
        traceId: "tr_pub_m3001_4",
        tenantScope: "public",
        allowTrainingOptIn: 1,
        dialect: "modelica",
        modelRef: "deepseek-r1",
        prompt: "M3001 type mismatch on Modelica.Electrical.Analog.Basic.Resistor R binding",
        responseText: "Set R = 50.0 (Real).",
        editOutcome: "accepted",
        failureTags: ["M3001"],
      });

      const runRes = await request(app)
        .post("/api/v1/curation/clusters/run")
        .set("Authorization", authHeader)
        .send({})
        .expect(200);
      assert.equal(runRes.body.processedTraces, 1);
      assert.equal(runRes.body.createdClusters, 0);
      assert.equal(runRes.body.updatedClusters, 1);
      assert.deepEqual(runRes.body.clusterIds, [primaryClusterId]);

      // Promote high-abandonment cluster to RLVR draft
      const rlvrRes = await request(app)
        .post(`/api/v1/curation/clusters/${highAbandonClusterId}/promote-rlvr`)
        .set("Authorization", authHeader)
        .send({})
        .expect(200);
      assert.equal(rlvrRes.body.isHighAbandonment, true);
      assert.equal(rlvrRes.body.draftSpec.schemaVersion, "1.0.0");
      assert.equal(rlvrRes.body.draftSpec.dialect, "modelica");
      assert.ok(Array.isArray(rlvrRes.body.draftSpec.rubric.gates));
      assert.ok(rlvrRes.body.draftSpec.rubric.gates.length >= 2);

      // Dismiss high-abandonment cluster
      const dismissRes = await request(app)
        .post(`/api/v1/curation/clusters/${highAbandonClusterId}/dismiss`)
        .set("Authorization", authHeader)
        .send({})
        .expect(200);
      assert.equal(dismissRes.body.cluster.curationStatus, "dismissed");

      // Publish primary cluster via POST /clusters/:id/publish
      const pubRes = await request(app)
        .post(`/api/v1/curation/clusters/${primaryClusterId}/publish`)
        .set("Authorization", authHeader)
        .send({
          wikiSlug: "modelica/electrical/resistor-m3001",
        })
        .expect(201);

      const qaId: string = pubRes.body.qaId;
      assert.ok(qaId.startsWith("qa_"));
      assert.equal(pubRes.body.variantCount, 4);

      // Verify qa_threads, qa_answers, qa_branches, cluster, and ALL variants linked to canonical_qa_id
      const qaRow = db.db.prepare(`SELECT * FROM qa_threads WHERE id = ?`).get(qaId) as {
        id: string;
        wiki_slug: string;
        variant_count: number;
        accepted_answer_id: string;
        source_models_json: string;
      };
      assert.ok(qaRow);
      assert.equal(qaRow.wiki_slug, "modelica/electrical/resistor-m3001");
      assert.equal(qaRow.variant_count, 4);
      const qaModels = JSON.parse(qaRow.source_models_json) as string[];
      assert.ok(qaModels.includes("deepseek-r1"));
      assert.ok(qaModels.includes("claude-sonnet-4"));

      const ansRow = db.db.prepare(`SELECT * FROM qa_answers WHERE thread_id = ?`).get(qaId) as {
        id: string;
        is_accepted: number;
        dpo_role: string;
      };
      assert.ok(ansRow);
      assert.equal(ansRow.is_accepted, 1);
      assert.equal(ansRow.dpo_role, "chosen");

      const branchRows = db.db.prepare(`SELECT * FROM qa_branches WHERE thread_id = ?`).all(qaId) as Array<{
        id: string;
        outcome: string;
      }>;
      assert.ok(branchRows.length >= 1);

      const pubClusterRow = db.db
        .prepare(`SELECT curation_status, canonical_qa_id FROM chat_episode_clusters WHERE id = ?`)
        .get(primaryClusterId) as { curation_status: string; canonical_qa_id: string };
      assert.equal(pubClusterRow.curation_status, "published");
      assert.equal(pubClusterRow.canonical_qa_id, qaId);

      const linkedVariants = db.db
        .prepare(`SELECT canonical_qa_id FROM chat_cluster_variants WHERE cluster_id = ?`)
        .all(primaryClusterId) as Array<{ canonical_qa_id: string | null }>;
      assert.equal(linkedVariants.length, 4);
      assert.ok(linkedVariants.every((v) => v.canonical_qa_id === qaId));

      // Merge Capacitor cluster into published qaId via POST /clusters/:id/merge
      const mergeRes = await request(app)
        .post(`/api/v1/curation/clusters/${mergeCandidateClusterId}/merge`)
        .set("Authorization", authHeader)
        .send({ targetQaId: qaId })
        .expect(200);
      assert.equal(mergeRes.body.targetQaId, qaId);
      assert.equal(mergeRes.body.linkedVariants, 1);
      assert.equal(mergeRes.body.totalVariantCount, 5);

      const updatedQaRow = db.db
        .prepare(`SELECT variant_count, source_models_json FROM qa_threads WHERE id = ?`)
        .get(qaId) as { variant_count: number; source_models_json: string };
      assert.equal(updatedQaRow.variant_count, 5);
      assert.ok((JSON.parse(updatedQaRow.source_models_json) as string[]).includes("qwen-coder-32b"));

      // Double-publish returns 409 conflict
      assert.throws(() => publishClusterToQa(db, primaryClusterId, {}, curator.id));
    },
  );
});
