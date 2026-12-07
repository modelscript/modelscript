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
const { wikiRouter } = await import("../src/routes/wiki.js");
const { runWikiQualityFirewall } = await import("../src/services/wiki-ci.js");
const { extractMarkdownSection, indexWikiArticle, parseTransclusionDirectives, resolveArticleTransclusions } =
  await import("../src/services/wiki-transclusion.js");

test("Wiki Transclusion Engine, Quality Firewall CI & /api/v1/wiki API", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-wiki-test-"));
  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);

  db.db
    .prepare(
      `INSERT OR IGNORE INTO users (id, username, email, password_hash, display_name, account_type)
       VALUES (1, 'engineer', 'engineer@modelscript.org', 'hash', 'Lead Engineer', 'admin')`,
    )
    .run();

  const engineerToken = jwt.sign(
    {
      id: 1,
      username: "engineer",
      email: "engineer@modelscript.org",
      role: "admin",
      accountType: "admin",
    },
    JWT_SECRET,
  );

  const thermalSpace = db.createSpace({
    ownerType: "user",
    userId: 1,
    creatorUserId: 1,
    slug: "thermal-core",
    name: "Thermal Core Lab",
    domainPreset: "systems_general",
    visibility: "public",
  });

  const app = express();
  app.use(express.json());
  app.use("/api/v1/wiki", wikiRouter(db));

  t.after(() => {
    try {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  await t.test("1. Cross-domain transclusion, directive parsing & #anchor extraction", () => {
    const directives = parseTransclusionDirectives(
      [
        "![[wiki:thermal/heat-conduction#fourier-law@v2 | mode=compact]]",
        '![[query:rlvr|sft|qa about="wiki:modelica/tearing" tier="gold" limit=5]]',
        "```markdown",
        "![[wiki:ignored/inside-code-fence]]",
        "```",
      ].join("\n"),
    );

    assert.equal(directives.length, 2);
    assert.equal(directives[0]?.kind, "wiki");
    assert.equal(directives[0]?.ref, "thermal/heat-conduction");
    assert.equal(directives[0]?.anchor, "fourier-law");
    assert.equal(directives[0]?.pinnedVersion, "v2");
    assert.equal(directives[0]?.options["mode"], "compact");

    assert.equal(directives[1]?.kind, "query");
    assert.equal(directives[1]?.ref, "rlvr|sft|qa");
    assert.equal(directives[1]?.queryParams?.["about"], "wiki:modelica/tearing");
    assert.equal(directives[1]?.queryParams?.["tier"], "gold");
    assert.equal(directives[1]?.queryParams?.["limit"], "5");

    indexWikiArticle(db, {
      slug: "thermal/heat-conduction",
      spaceId: thermalSpace.id,
      spaceNamespace: thermalSpace.owner_namespace,
      spaceSlug: thermalSpace.slug,
      filePath: "docs/heat-conduction.md",
      domain: "thermal",
      title: "Heat Conduction",
      split: "pretrain",
      tier: "gold",
      citations: ["doi:10.1000/fourier-1822"],
      bodyMd: [
        "# Heat Conduction",
        "",
        "## Fourier Law",
        "",
        "Heat flux obeys $q = -k \\nabla T$ in isotropic solids.",
        "",
        "## Boundary Conditions",
        "",
        "Dirichlet and Neumann boundary conditions govern wall temperatures.",
      ].join("\n"),
    });

    const extracted = extractMarkdownSection("## Fourier Law\nFlux eq\n## Boundary Conditions\nWall eq", "fourier-law");
    assert.ok(extracted);
    assert.ok(extracted.includes("Flux eq"));
    assert.ok(!extracted.includes("Wall eq"));

    indexWikiArticle(db, {
      slug: "modelica/thermal-solver",
      domain: "modelica",
      title: "Modelica Thermal Solver",
      split: "pretrain",
      tier: "compiled",
      citations: ["doi:10.1000/modelica-thermal"],
      bodyMd: [
        "# Modelica Thermal Solver",
        "",
        "Cross-domain physics foundation:",
        "",
        "![[wiki:thermal/heat-conduction#fourier-law]]",
        "",
        "Missing redlink:",
        "",
        "![[wiki:modelica/unwritten-page]]",
      ].join("\n"),
    });

    const resolved = resolveArticleTransclusions(db, "modelica/thermal-solver");
    assert.equal(resolved.blocks.length, 2);
    assert.equal(resolved.blocks[0]?.status, "ok");
    assert.equal(resolved.blocks[0]?.sourceSpace, `@${thermalSpace.owner_namespace}/${thermalSpace.slug}`);
    assert.equal(resolved.blocks[0]?.sourcePath, "docs/heat-conduction.md");
    assert.ok(resolved.resolvedMd.includes("Heat flux obeys"));
    assert.ok(!resolved.resolvedMd.includes("Dirichlet and Neumann"));

    assert.equal(resolved.blocks[1]?.status, "missing_target");
    assert.equal(resolved.brokenCount, 1);
    assert.equal(resolved.lockEntries.length, 1);
    assert.equal(resolved.lockEntries[0]?.anchor, "fourier-law");

    indexWikiArticle(db, {
      slug: "modelica/broken-anchor-host",
      domain: "modelica",
      title: "Broken Anchor Host",
      split: "pretrain",
      citations: ["doi:10.1000/anchor"],
      bodyMd: "# Broken Anchor\n\n![[wiki:thermal/heat-conduction#nonexistent-section]]",
    });
    const anchorRes = resolveArticleTransclusions(db, "modelica/broken-anchor-host");
    assert.equal(anchorRes.blocks[0]?.status, "broken_anchor");
    assert.equal(anchorRes.brokenCount, 1);
  });

  await t.test("2. Cycle detection (A -> B -> A and depth > 3 produce cycle_error)", () => {
    indexWikiArticle(db, {
      slug: "modelica/cycle-a",
      domain: "modelica",
      title: "Cycle A",
      split: "pretrain",
      citations: ["doi:10.1000/cycle-a"],
      bodyMd: "# Cycle A\n\n![[wiki:modelica/cycle-b]]",
    });

    indexWikiArticle(db, {
      slug: "modelica/cycle-b",
      domain: "modelica",
      title: "Cycle B",
      split: "pretrain",
      citations: ["doi:10.1000/cycle-b"],
      bodyMd: "# Cycle B\n\n![[wiki:modelica/cycle-a]]",
    });

    const resolved = resolveArticleTransclusions(db, "modelica/cycle-a");
    assert.ok(resolved.brokenCount >= 1);
    assert.ok(resolved.blocks.some((b) => b.status === "cycle_error"));

    // Depth > 3 test: d1 -> d2 -> d3 -> d4
    indexWikiArticle(db, {
      slug: "modelica/depth-4",
      domain: "modelica",
      title: "Depth 4",
      split: "pretrain",
      citations: ["doi:10.1000/d4"],
      bodyMd: "# Depth 4\n\nLeaf node.",
    });
    indexWikiArticle(db, {
      slug: "modelica/depth-3",
      domain: "modelica",
      title: "Depth 3",
      split: "pretrain",
      citations: ["doi:10.1000/d3"],
      bodyMd: "# Depth 3\n\n![[wiki:modelica/depth-4]]",
    });
    indexWikiArticle(db, {
      slug: "modelica/depth-2",
      domain: "modelica",
      title: "Depth 2",
      split: "pretrain",
      citations: ["doi:10.1000/d2"],
      bodyMd: "# Depth 2\n\n![[wiki:modelica/depth-3]]",
    });
    indexWikiArticle(db, {
      slug: "modelica/depth-1",
      domain: "modelica",
      title: "Depth 1",
      split: "pretrain",
      citations: ["doi:10.1000/d1"],
      bodyMd: "# Depth 1\n\n![[wiki:modelica/depth-2]]",
    });

    const depthRes = resolveArticleTransclusions(db, "modelica/depth-1");
    assert.ok(depthRes.blocks.some((b) => b.status === "cycle_error"));
    assert.ok(depthRes.brokenCount >= 1);

    const firewall = runWikiQualityFirewall(db, {
      slug: "modelica/cycle-a",
      split: "pretrain",
      bodyMd: "# Cycle A\n\nThis article links into a cyclic dependency graph.\n\n![[wiki:modelica/cycle-b]]",
      citations: ["doi:10.1000/cycle-a"],
    });
    assert.equal(firewall.passed, false);
    assert.ok(firewall.violations.some((v) => v.toLowerCase().includes("cycle")));
  });

  await t.test("3. Split contamination firewall & Quality Firewall CI checks", () => {
    indexWikiArticle(db, {
      slug: "rlvr/heldout-bench",
      domain: "rlvr",
      title: "Heldout Benchmark",
      split: "rlvr-eval-heldout",
      tier: "gold",
      citations: ["doi:10.1000/heldout"],
      bodyMd: [
        "# Heldout Benchmark",
        "",
        "Secret benchmark evaluation scenario checking stiff nonlinear pendulum stability across twelve adaptive solver tolerances.",
      ].join("\n"),
    });

    indexWikiArticle(db, {
      slug: "modelica/leaky-pretrain",
      domain: "modelica",
      title: "Leaky Article",
      split: "pretrain",
      citations: ["doi:10.1000/leaky"],
      bodyMd: [
        "# Leaky Article",
        "",
        "Attempting to transclude heldout eval benchmark:",
        "",
        "![[wiki:rlvr/heldout-bench]]",
      ].join("\n"),
    });

    const resolved = resolveArticleTransclusions(db, "modelica/leaky-pretrain");
    assert.equal(resolved.blocks.length, 1);
    assert.equal(resolved.blocks[0]?.status, "split_violation");
    assert.equal(resolved.brokenCount, 1);
    assert.ok(!resolved.resolvedMd.includes("Secret benchmark evaluation scenario"));

    const splitReport = runWikiQualityFirewall(db, {
      slug: "modelica/leaky-pretrain",
      split: "pretrain",
      bodyMd: [
        "# Leaky Article",
        "",
        "Attempting to transclude heldout eval benchmark into pretrain:",
        "",
        "![[wiki:rlvr/heldout-bench]]",
      ].join("\n"),
      citations: ["doi:10.1000/leaky"],
    });
    assert.equal(splitReport.passed, false);
    assert.ok(splitReport.violations.some((v) => v.toLowerCase().includes("split firewall")));

    // 13-gram decontamination check
    const decontamReport = runWikiQualityFirewall(db, {
      slug: "modelica/copied-eval",
      split: "pretrain",
      bodyMd: [
        "# Copied Eval",
        "",
        "Secret benchmark evaluation scenario checking stiff nonlinear pendulum stability across twelve adaptive solver tolerances in training data.",
      ].join("\n"),
      citations: ["doi:10.1000/copied"],
    });
    assert.equal(decontamReport.passed, false);
    assert.ok(decontamReport.violations.some((v) => v.includes("13-gram")));

    // Unclosed code fence & missing citations check
    const syntaxReport = runWikiQualityFirewall(db, {
      slug: "modelica/bad-fence",
      split: "pretrain",
      bodyMd: "# Bad Fence\n\nHere is a broken Modelica snippet:\n\n```modelica\nmodel Foo\n  Real x;\nend Foo;",
    });
    assert.equal(syntaxReport.passed, false);
    assert.ok(syntaxReport.checks.some((c) => c.name === "fenced_code_syntax" && !c.passed));
    assert.ok(syntaxReport.checks.some((c) => c.name === "citation_format" && !c.passed));
  });

  await t.test("4. seenBlockHashes deduplication emits shared proof once", () => {
    const proofText =
      "Given a continuous coercive bilinear form $a(u, v)$ on Hilbert space $V$, there exists a unique solution $u \\in V$.";
    indexWikiArticle(db, {
      slug: "math/lax-milgram",
      domain: "math",
      title: "Lax-Milgram Theorem",
      split: "pretrain",
      tier: "gold",
      citations: ["doi:10.1000/lax-milgram"],
      bodyMd: `# Lax-Milgram Theorem\n\n## Proof Sketch\n\n${proofText}`,
    });

    indexWikiArticle(db, {
      slug: "fea/weak-form-1",
      domain: "fea",
      title: "FEA Weak Form 1",
      split: "pretrain",
      citations: ["doi:10.1000/fea1"],
      bodyMd: "# FEA Weak Form 1\n\n![[wiki:math/lax-milgram#proof-sketch]]",
    });

    indexWikiArticle(db, {
      slug: "fea/weak-form-2",
      domain: "fea",
      title: "FEA Weak Form 2",
      split: "pretrain",
      citations: ["doi:10.1000/fea2"],
      bodyMd: "# FEA Weak Form 2\n\n![[wiki:math/lax-milgram#proof-sketch]]",
    });

    const seenBlockHashes = new Set<string>();
    const first = resolveArticleTransclusions(db, "fea/weak-form-1", { seenBlockHashes });
    const second = resolveArticleTransclusions(db, "fea/weak-form-2", { seenBlockHashes });

    assert.equal(first.blocks[0]?.status, "ok");
    assert.ok(!first.blocks[0]?.deduplicated);
    assert.ok(first.resolvedMd.includes("continuous coercive bilinear form"));

    assert.equal(second.blocks[0]?.status, "ok");
    assert.equal(second.blocks[0]?.deduplicated, true);
    assert.ok(!second.resolvedMd.includes("continuous coercive bilinear form"));
    assert.ok(second.resolvedMd.includes("Cross-reference:"));
  });

  await t.test(
    "5. /api/v1/wiki endpoints, virtual stub fallback, distill-qa & propose-edit Space ECO routing",
    async () => {
      // Index via API (auth required)
      await request(app).post("/api/v1/wiki/index").send({ slug: "modelica/unauth", bodyMd: "# Unauth" }).expect(401);

      const indexRes = await request(app)
        .post("/api/v1/wiki/index")
        .set("Authorization", `Bearer ${engineerToken}`)
        .send({
          slug: "modelica/index-reduction",
          domain: "modelica",
          title: "DAE Index Reduction",
          split: "pretrain",
          tier: "peer_reviewed",
          citations: ["doi:10.1145/pantelides"],
          bodyMd: [
            "---",
            "summary: Pantelides structural index reduction for Modelica DAEs",
            "---",
            "# DAE Index Reduction",
            "",
            "Pantelides algorithm differentiates algebraic constraints to reduce DAE index to 1.",
            "",
            "![[wiki:thermal/heat-conduction#fourier-law]]",
          ].join("\n"),
        })
        .expect(201);

      assert.equal(indexRes.body.article.slug, "modelica/index-reduction");
      assert.equal(indexRes.body.article.summary, "Pantelides structural index reduction for Modelica DAEs");

      // GET / list & redlinks
      const listRes = await request(app).get("/api/v1/wiki?domain=modelica").expect(200);
      assert.ok(listRes.body.articles.some((a: { slug: string }) => a.slug === "modelica/index-reduction"));
      assert.ok(Array.isArray(listRes.body.redlinks));
      assert.ok(listRes.body.redlinks.some((r: { targetRef: string }) => r.targetRef === "modelica/unwritten-page"));

      // GET /:domain/:slug & backlinks
      const getRes = await request(app).get("/api/v1/wiki/thermal/heat-conduction").expect(200);
      assert.equal(getRes.body.isVirtual, false);
      assert.ok(getRes.body.backlinks.length >= 2);

      const backlinksRes = await request(app).get("/api/v1/wiki/thermal/heat-conduction/backlinks").expect(200);
      assert.equal(backlinksRes.body.slug, "thermal/heat-conduction");
      assert.ok(backlinksRes.body.count >= 2);

      // Virtual stub fallback backed by qa_threads
      db.db
        .prepare(
          `INSERT INTO qa_threads (id, wiki_slug, domain, title, body_md, mre_code, dialect, status, split, upvotes)
         VALUES ('qa-chua-1', 'electrical/chua-circuit', 'electrical', 'Chua Circuit Chaotic Attractor Divergence',
                 'Why does explicit Euler diverge on Chua double-scroll attractor?',
                 'model ChuaCircuit\n  Real v1(start=0.1);\nequation\n  der(v1) = 15.6 * (0 - v1);\nend ChuaCircuit;',
                 'modelica', 'verified', 'sft', 12)`,
        )
        .run();

      db.db
        .prepare(
          `INSERT INTO qa_answers (id, thread_id, body_md, code_patch, is_accepted, is_compiler_verified, upvotes, dpo_role)
         VALUES ('ans-chua-1', 'qa-chua-1', 'Use implicit Radau IIa or CVODE with tolerance 1e-6.',
                 'annotation(experiment(StopTime=50, Tolerance=1e-6));', 1, 1, 9, 'chosen')`,
        )
        .run();

      const virtualRes = await request(app).get("/api/v1/wiki/electrical/chua-circuit").expect(200);
      assert.equal(virtualRes.body.isVirtual, true);
      assert.equal(virtualRes.body.article.tier, "virtual");
      assert.equal(virtualRes.body.qaCount, 1);
      assert.ok(virtualRes.body.resolvedMd.includes("Chua Circuit Chaotic Attractor Divergence"));
      assert.ok(virtualRes.body.resolvedMd.includes("Use implicit Radau IIa"));

      // Distill Q&A endpoint
      const distillRes = await request(app)
        .post("/api/v1/wiki/distill-qa")
        .set("Authorization", `Bearer ${engineerToken}`)
        .send({ qaThreadId: "qa-chua-1" })
        .expect(200);
      assert.equal(distillRes.body.targetSlug, "electrical/chua-circuit");
      assert.ok(distillRes.body.patchMd.includes("![[sft:qa-chua-1]]"));
      assert.ok(distillRes.body.patchMd.includes("[[cite:qa:qa-chua-1]]"));

      // propose-edit blocked by firewall (422)
      const blockedEdit = await request(app)
        .post("/api/v1/wiki/propose-edit")
        .set("Authorization", `Bearer ${engineerToken}`)
        .send({
          targetSlug: "modelica/thermal-solver",
          sectionAnchor: "fourier-law",
          split: "pretrain",
          bodyMd: [
            "## Fourier Law",
            "",
            "Attempting to leak heldout evaluation content into thermal core:",
            "",
            "![[wiki:rlvr/heldout-bench]]",
          ].join("\n"),
          citations: ["doi:10.1000/bad-edit"],
        })
        .expect(422);

      assert.equal(blockedEdit.body.status, "firewall_blocked");
      assert.equal(blockedEdit.body.firewall.passed, false);

      // propose-edit routing transcluded block (#fourier-law on modelica/thermal-solver) to owning Space (@engineer/thermal-core)
      const ecoRes = await request(app)
        .post("/api/v1/wiki/propose-edit")
        .set("Authorization", `Bearer ${engineerToken}`)
        .send({
          targetSlug: "modelica/thermal-solver",
          sectionAnchor: "fourier-law",
          title: "Refine Fourier conduction boundary notation",
          bodyMd: [
            "## Fourier Law",
            "",
            "For anisotropic thermal media, heat flux is defined using conductivity tensor $\\mathbf{K}$:",
            "",
            "```modelica",
            "model FourierConduction",
            "  parameter Real k = 205.0;",
            "  Real q;",
            "  Real gradT = -10.0;",
            "equation",
            "  q = -k * gradT;",
            "end FourierConduction;",
            "```",
            "",
            "[[cite:doi:10.1000/fourier-1822]]",
          ].join("\n"),
        })
        .expect(201);

      assert.equal(ecoRes.body.status, "eco_opened");
      assert.equal(ecoRes.body.routedSpace, `@${thermalSpace.owner_namespace}/${thermalSpace.slug}`);
      assert.equal(ecoRes.body.routedFilePath, "docs/heat-conduction.md");
      assert.ok(ecoRes.body.ecoId);
      assert.ok(ecoRes.body.ecoNumber >= 1);
      assert.equal(ecoRes.body.firewall.passed, true);

      const ecos = db.getSpaceEcoProposals(thermalSpace.id);
      assert.ok(ecos.some((e) => e.id === ecoRes.body.ecoId));
    },
  );
});
