// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

const { LibraryDatabase } = await import("../src/database.js");
const { signSessionJwt } = await import("../src/middleware/auth-middleware.js");
const { corpusRouter } = await import("../src/routes/corpus.js");
const { compileCorpusRelease, exportCorpusRelease, previewCorpusMixture } =
  await import("../src/services/corpus-compiler.js");

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function seedWikiArticle(
  db: LibraryDatabase,
  opts: {
    slug: string;
    title: string;
    domain: string;
    bodyMd: string;
    split?: string;
    tier?: string;
    license?: string;
    commitSha?: string;
  },
): void {
  const split = opts.split ?? "pretrain";
  const tier = opts.tier ?? "compiled";
  const license = opts.license ?? "CC-BY-SA-4.0";
  const commitSha = opts.commitSha ?? sha256(`commit:${opts.slug}`).slice(0, 12);
  const contentSha = sha256(opts.bodyMd);
  db.db
    .prepare(
      `INSERT INTO wiki_articles (
        slug, file_path, commit_sha, title, domain, body_md, split, tier,
        license, token_count, density_score, content_sha256
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.slug,
      `wiki/${opts.slug}.md`,
      commitSha,
      opts.title,
      opts.domain,
      opts.bodyMd,
      split,
      tier,
      license,
      opts.bodyMd.split(/\s+/).length,
      0.9,
      contentSha,
    );
}

test("Umbrella Corpus Package Compiler & AI Lab Exports", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "corpus-compiler-test-"));
  const db = new LibraryDatabase(tmpDir);
  const user = db.createUser("corpus_builder", "corpus@modelscript.test", "hash_pw", "Corpus Builder");
  const authHeader = `Bearer ${signSessionJwt({
    id: user.id,
    username: user.username,
    email: user.email,
    accountType: user.account_type,
  })}`;

  const app = express();
  app.use(express.json());
  app.use("/api/v1/corpus", corpusRouter(db));

  t.after(() => {
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  await t.test("1. Deterministic corpus.lock & pretrain transclusion deduplication", () => {
    const proofText =
      "UNIQUE_CONSERVATION_PROOF_MARKER Kirchhoff current law states that algebraic sum of currents at any electrical node equals zero.";
    seedWikiArticle(db, {
      slug: "shared/kcl-proof",
      title: "KCL Proof",
      domain: "electrical",
      tier: "draft", // excluded from standalone pretrain when minTier = 'compiled'
      bodyMd: `## Proof\n${proofText}`,
      commitSha: "abc111000222",
    });
    seedWikiArticle(db, {
      slug: "electrical/nodal-analysis",
      title: "Nodal Analysis",
      domain: "electrical",
      tier: "compiled",
      bodyMd: `Nodal analysis applies KCL.\n\n![[wiki:shared/kcl-proof#proof]]`,
      commitSha: "def333444555",
    });
    seedWikiArticle(db, {
      slug: "electrical/mesh-duality",
      title: "Mesh Duality",
      domain: "electrical",
      tier: "peer_reviewed",
      bodyMd: `Mesh duality relates to KCL.\n\n![[wiki:shared/kcl-proof#proof]]`,
      commitSha: "ghi666777888",
    });

    const build1 = compileCorpusRelease(db, {
      packageName: "@modelscript/pretrain-electrical",
      version: "1.0.0",
      phase: "pretrain",
      domains: ["electrical"],
      minTier: "compiled",
      deduplicateTransclusions: true,
    });

    const build2 = compileCorpusRelease(db, {
      packageName: "@modelscript/pretrain-electrical",
      version: "1.0.1",
      phase: "pretrain",
      domains: ["electrical"],
      minTier: "compiled",
      deduplicateTransclusions: true,
    });

    assert.equal(build1.rows.length, 2);
    assert.deepEqual(build1.release.lockfile, build2.release.lockfile);
    assert.ok(build1.release.lockfile.some((e) => e.ref === "shared/kcl-proof" && e.anchor === "proof"));

    // Proof text appears exactly ONCE across the entire pretrain JSONL
    const occurrences = build1.canonicalJsonl.split("UNIQUE_CONSERVATION_PROOF_MARKER").length - 1;
    assert.equal(occurrences, 1, "Shared transcluded proof must be emitted full-text only once");
    assert.ok(
      build1.canonicalJsonl.includes("[Transcluded canonical reference: shared/kcl-proof#proof]"),
      "Second article must contain canonical reference marker",
    );

    // Also verify when canonical home IS included in the same pretrain set (minTier = 'draft')
    const buildWithCanonical = compileCorpusRelease(db, {
      packageName: "@modelscript/pretrain-electrical-all",
      version: "1.0.0",
      phase: "pretrain",
      domains: ["electrical"],
      minTier: "draft",
      deduplicateTransclusions: true,
    });
    assert.equal(buildWithCanonical.rows.length, 3);
    const occurrencesWithHome = buildWithCanonical.canonicalJsonl.split("UNIQUE_CONSERVATION_PROOF_MARKER").length - 1;
    assert.equal(occurrencesWithHome, 1, "Canonical home emits proof once; transcluders emit reference");
  });

  await t.test("2. SFT export produces canonical + variants and excludes specified source models", () => {
    db.db
      .prepare(
        `INSERT INTO qa_threads (
          id, wiki_slug, domain, title, body_md, mre_code, dialect, status, split, source_models_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "qa_sft_clean",
        "electrical/nodal-analysis",
        "electrical",
        "Fix algebraic loop in Modelica resistor bridge",
        "How do I break an algebraic loop without changing steady-state DC gain?",
        "model Loop\n  Real v;\nequation\n  v = v;\nend Loop;",
        "modelica",
        "verified",
        "sft",
        JSON.stringify(["modelscript-gold-v1"]),
      );

    db.db
      .prepare(
        `INSERT INTO qa_answers (
          id, thread_id, body_md, code_patch, is_accepted, is_compiler_verified, dpo_role, upvotes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "ans_sft_gold",
        "qa_sft_clean",
        "Insert a small parasitic capacitor or use `pre(v)` only for discrete states; for continuous circuits add shunt capacitance.",
        "model FixedLoop\n  parameter Real C = 1e-9;\n  Real v;\nequation\n  C * der(v) = -v;\nend FixedLoop;",
        1,
        1,
        "chosen",
        12,
      );

    db.db
      .prepare(
        `INSERT INTO qa_branches (
          id, thread_id, branch_title, question_delta_md, answer_md, code_patch, outcome
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "br_sft_transient",
        "qa_sft_clean",
        "Transient Initialization",
        "What if initial steady-state is required?",
        "Use `initial equation der(v) = 0;`.",
        null,
        "verified_solution",
      );

    // Excluded thread by source model
    db.db
      .prepare(
        `INSERT INTO qa_threads (
          id, domain, title, body_md, dialect, status, split, source_models_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "qa_sft_excluded_model",
        "electrical",
        "Excluded teacher output",
        "This thread came from an excluded proprietary model.",
        "modelica",
        "verified",
        "sft",
        JSON.stringify(["forbidden-teacher-v0"]),
      );
    db.db
      .prepare(
        `INSERT INTO qa_answers (id, thread_id, body_md, is_accepted, is_compiler_verified, dpo_role)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("ans_sft_excluded", "qa_sft_excluded_model", "Excluded answer body.", 1, 1, "chosen");

    // Chat variants: one allowed opt-in public, one excluded model, one private tenant
    db.db
      .prepare(
        `INSERT INTO chat_cluster_variants (
          cluster_id, canonical_qa_id, trace_id, redacted_prompt, outcome, source_model, tenant_scope, allow_training_opt_in
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "cluster_loop",
        "qa_sft_clean",
        "trace_optin_1",
        "My Modelica circuit fails because v depends on itself algebraically, how do I resolve it?",
        "passed",
        "open-assistant-1",
        "public",
        1,
      );

    db.db
      .prepare(
        `INSERT INTO chat_cluster_variants (
          cluster_id, canonical_qa_id, trace_id, redacted_prompt, outcome, source_model, tenant_scope, allow_training_opt_in
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "cluster_loop",
        "qa_sft_clean",
        "trace_excluded_model",
        "Same algebraic loop question from forbidden teacher trace.",
        "passed",
        "forbidden-teacher-v0",
        "public",
        1,
      );

    db.db
      .prepare(
        `INSERT INTO chat_cluster_variants (
          cluster_id, canonical_qa_id, trace_id, redacted_prompt, outcome, source_model, tenant_scope, allow_training_opt_in
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "cluster_loop",
        "qa_sft_clean",
        "trace_private_tenant",
        "Private enterprise question that must not leak into public SFT export.",
        "passed",
        "open-assistant-1",
        "org:acme",
        1,
      );

    const preview = previewCorpusMixture(db, {
      phase: "sft",
      excludeSourceModels: ["forbidden-teacher-v0"],
      includeRawVariants: true,
    });
    assert.equal(preview.rowCount, 2);
    assert.equal(preview.variantCount, 1);
    assert.equal(preview.excludedModelCount, 2);

    const sftBuild = compileCorpusRelease(db, {
      packageName: "@modelscript/sft-electrical",
      version: "1.0.0",
      phase: "sft",
      excludeSourceModels: ["forbidden-teacher-v0"],
      includeRawVariants: true,
    });

    const canonicalLines = sftBuild.canonicalJsonl
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const variantLines = sftBuild.variantsJsonl
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    assert.equal(canonicalLines.length, 1);
    assert.equal(canonicalLines[0]!["id"], "qa_sft_clean");
    const canonicalMessages = canonicalLines[0]!["messages"] as Array<{ role: string; content: string }>;
    assert.equal(canonicalMessages.length, 5); // system + user + assistant + branch user + branch assistant

    assert.equal(variantLines.length, 1);
    assert.equal(variantLines[0]!["traceId"], "trace_optin_1");
    const variantMessages = variantLines[0]!["messages"] as Array<{ role: string; content: string }>;
    assert.ok(variantMessages[2]!.content.includes("shunt capacitance"), "Variant pairs with gold verified answer");
  });

  await t.test("3. DPO export extracts (prompt, chosen, rejected, critique, gate_diff) pairs", () => {
    db.db
      .prepare(
        `INSERT INTO qa_answers (
          id, thread_id, body_md, code_patch, is_accepted, is_compiler_verified, gate_certificate_json, dpo_role
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "ans_sft_rejected",
        "qa_sft_clean",
        "Just assign v = 0 everywhere.",
        "model BadLoop\n  Real v = 0;\nequation\n  v = 1;\nend BadLoop;",
        0,
        0,
        JSON.stringify({ critique: "Overconstrained DAE equation v = 1 contradicts binding." }),
        "rejected",
      );

    db.db
      .prepare(
        `INSERT INTO qa_branches (
          id, thread_id, branch_title, question_delta_md, answer_md, code_patch, verification_gate_json, outcome
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "br_sft_pitfall",
        "qa_sft_clean",
        "Wrong pre() on continuous variable",
        "Can I wrap continuous v in pre(v)?",
        "Yes, pre(v) works for any continuous Real variable.",
        null,
        JSON.stringify({ reason: "pre() requires discrete-time expression in Modelica." }),
        "pitfall_negative",
      );

    const dpoBuild = compileCorpusRelease(db, {
      packageName: "@modelscript/dpo-electrical",
      version: "1.0.0",
      phase: "dpo",
      excludeSourceModels: ["forbidden-teacher-v0"],
    });

    const dpoRows = dpoBuild.dpoJsonl
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    assert.equal(dpoRows.length, 2);
    const answerPair = dpoRows.find((r) => r["kind"] === "dpo_answer_pair");
    const branchPair = dpoRows.find((r) => r["kind"] === "dpo_branch_pitfall");
    assert.ok(answerPair);
    assert.ok(branchPair);
    assert.ok(String(answerPair["chosen"]).includes("shunt capacitance"));
    assert.ok(String(answerPair["rejected"]).includes("Just assign v = 0 everywhere"));
    assert.ok(String(answerPair["critique"]).includes("Overconstrained DAE"));
    assert.ok(answerPair["gate_diff"] && typeof answerPair["gate_diff"] === "object");
    assert.ok(String(branchPair["rejected"]).includes("pre(v) works for any continuous"));
  });

  await t.test("4. Cross-phase decontamination quarantines pretrain & sft collisions with rlvr-eval-heldout", () => {
    const heldoutLongText =
      "Evaluate thermal runaway boundary conditions inside lithium iron phosphate prismatic cell packs under adiabatic short circuit fault injection.";
    const heldoutShortPrompt = "Compute steady state bus voltage under three phase bolted fault";

    seedWikiArticle(db, {
      slug: "eval/thermal-runaway-heldout",
      title: "Thermal Runaway Heldout Eval",
      domain: "thermal",
      split: "rlvr-eval-heldout",
      tier: "gold",
      bodyMd: heldoutLongText,
    });

    db.db
      .prepare(
        `INSERT INTO qa_threads (
          id, domain, title, body_md, dialect, status, split, source_models_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "qa_eval_short",
        "power",
        "Heldout Power Fault",
        heldoutShortPrompt,
        "modelica",
        "verified",
        "rlvr-eval-heldout",
        JSON.stringify([]),
      );

    // Pretrain article that leaks the 13+ word heldout text
    seedWikiArticle(db, {
      slug: "thermal/leaked-article",
      title: "Leaked Thermal Study",
      domain: "thermal",
      split: "pretrain",
      tier: "compiled",
      bodyMd: `Background notes: ${heldoutLongText} Additional safe commentary here.`,
    });

    // Clean pretrain article in same domain
    seedWikiArticle(db, {
      slug: "thermal/clean-conduction",
      title: "Fourier Conduction",
      domain: "thermal",
      split: "pretrain",
      tier: "compiled",
      bodyMd: "Heat flux in an isotropic solid is proportional to the negative temperature gradient.",
    });

    // SFT thread that leaks the short (< 20 words) heldout prompt (caught via 5-gram fallback!)
    db.db
      .prepare(
        `INSERT INTO qa_threads (
          id, domain, title, body_md, dialect, status, split, source_models_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "qa_sft_leaked_short",
        "power",
        "Power Fault Leak",
        `Please help me ${heldoutShortPrompt} using positive sequence admittance.`,
        "modelica",
        "verified",
        "sft",
        JSON.stringify([]),
      );
    db.db
      .prepare(
        `INSERT INTO qa_answers (id, thread_id, body_md, is_accepted, is_compiler_verified, dpo_role)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("ans_sft_leaked_short", "qa_sft_leaked_short", "Solve Y_bus * V = I.", 1, 1, "chosen");

    const pretrainDecontam = compileCorpusRelease(db, {
      packageName: "@modelscript/pretrain-thermal",
      version: "1.0.0",
      phase: "pretrain",
      domains: ["thermal"],
      minTier: "compiled",
    });

    assert.equal(pretrainDecontam.release.decontamReport.quarantinedCount, 1);
    assert.deepEqual(pretrainDecontam.release.decontamReport.quarantinedIds, ["thermal/leaked-article"]);
    assert.equal(pretrainDecontam.rows.length, 1);
    assert.equal(pretrainDecontam.rows[0]!.id, "thermal/clean-conduction");
    assert.ok(!pretrainDecontam.canonicalJsonl.includes("thermal/leaked-article"));

    const sftDecontam = compileCorpusRelease(db, {
      packageName: "@modelscript/sft-power",
      version: "1.0.0",
      phase: "sft",
      domains: ["power"],
    });

    assert.equal(sftDecontam.release.decontamReport.quarantinedCount, 1);
    assert.deepEqual(sftDecontam.release.decontamReport.quarantinedIds, ["qa_sft_leaked_short"]);
    assert.equal(sftDecontam.rows.length, 0);
  });

  await t.test("5. HTTP routes: preview, authenticated build, list releases, and export", async () => {
    const previewRes = await request(app)
      .post("/api/v1/corpus/mixture/preview")
      .send({ phase: "pretrain", domains: ["thermal"], minTier: "compiled" });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.body.rowCount, 1);
    assert.deepEqual(previewRes.body.decontamReport.quarantinedIds, ["thermal/leaked-article"]);

    // Unauthenticated build must fail with 401
    const unauthBuild = await request(app)
      .post("/api/v1/corpus/build")
      .send({ phase: "pretrain", domains: ["thermal"] });
    assert.equal(unauthBuild.status, 401);

    // Authenticated build succeeds
    const buildRes = await request(app)
      .post("/api/v1/corpus/build")
      .set("Authorization", authHeader)
      .send({
        packageName: "@modelscript/http-pretrain-thermal",
        version: "0.2.0",
        phase: "pretrain",
        domains: ["thermal"],
        minTier: "compiled",
      });
    assert.equal(buildRes.status, 201);
    const releaseId = buildRes.body.release.id as string;
    assert.match(releaseId, /^rel_[a-f0-9]+$/);

    const listRes = await request(app).get("/api/v1/corpus/releases?phase=pretrain");
    assert.equal(listRes.status, 200);
    assert.ok(listRes.body.releases.some((r: { id: string }) => r.id === releaseId));

    const exportJsonl = await request(app).get(`/api/v1/corpus/releases/${releaseId}/export?format=jsonl`);
    assert.equal(exportJsonl.status, 200);
    assert.ok(exportJsonl.text.includes("thermal/clean-conduction"));

    const exportManifest = await request(app).get(`/api/v1/corpus/releases/${releaseId}/export?format=manifest`);
    assert.equal(exportManifest.status, 200);
    assert.equal(exportManifest.body.packageName, "@modelscript/http-pretrain-thermal");

    const exportLock = await request(app).get(`/api/v1/corpus/releases/${releaseId}/export?format=lockfile`);
    assert.equal(exportLock.status, 200);
    assert.ok(Array.isArray(exportLock.body));
    assert.equal(exportLock.body[0].ref, "thermal/clean-conduction");

    // Verify SFT variants split export and rlvr-eval export
    const sftExportVariants = exportCorpusRelease(db, "@modelscript/sft-electrical@1.0.0", {
      format: "jsonl",
      split: "variants",
    });
    assert.ok(sftExportVariants);
    assert.ok(sftExportVariants.body.includes("trace_optin_1"));

    const rlvrEvalBuild = compileCorpusRelease(db, {
      packageName: "@modelscript/rlvr-eval-suite",
      version: "1.0.0",
      phase: "rlvr-eval",
    });
    assert.equal(rlvrEvalBuild.rows.length, 2);
    assert.ok(rlvrEvalBuild.rows.every((r) => typeof r["canarySha256"] === "string"));
  });
});
