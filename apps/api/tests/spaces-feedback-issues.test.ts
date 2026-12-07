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

import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { socialRouter } from "../src/routes/social.js";
import { spacesRouter } from "../src/routes/spaces.js";
import { wikiRouter } from "../src/routes/wiki.js";
import { indexWikiArticle } from "../src/services/wiki-transclusion.js";

test("Workstream 2: Closed-Loop Feedback Pipeline & Jira Secret Encryption", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-ws2-feedback-"));
  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);

  const owner = db.createUser("ws2_owner", "owner@ws2.test", "hash", { emailVerified: true });
  const outsider = db.createUser("ws2_outsider", "outsider@ws2.test", "hash", { emailVerified: true });

  const signToken = (u: { id: number; username: string; email: string }) =>
    jwt.sign({ id: u.id, username: u.username, email: u.email, account_type: "user" }, JWT_SECRET);

  const ownerToken = signToken(owner);
  const outsiderToken = signToken(outsider);

  const app = express();
  app.use(express.json());
  app.use("/api/v1/spaces", spacesRouter(db));
  app.use("/api/v1/wiki", wikiRouter(db));
  app.use("/api/v1/social", socialRouter(db));

  t.after(() => {
    try {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  const pubSpace = db.createSpace({
    slug: "thermal-lab",
    name: "Thermal Lab",
    ownerType: "user",
    userId: owner.id,
    creatorUserId: owner.id,
    visibility: "public",
    domainPreset: "systems_general",
  });

  const restrictedPublicSpace = db.createSpace({
    slug: "locked-issues-lab",
    name: "Locked Issues Lab",
    ownerType: "user",
    userId: owner.id,
    creatorUserId: owner.id,
    visibility: "public",
    domainPreset: "systems_general",
  });
  db.updateSpace(restrictedPublicSpace.id, {
    settings: { allowPublicIssues: false },
  });

  const privSpace = db.createSpace({
    slug: "private-lab",
    name: "Private Lab",
    ownerType: "user",
    userId: owner.id,
    creatorUserId: owner.id,
    visibility: "public",
    domainPreset: "systems_general",
  });
  db.db.prepare(`UPDATE spaces SET visibility = 'private' WHERE id = ?`).run(privSpace.id);

  await t.test(
    "1. Jira apiToken persistence is rejected (400), space_secrets absent, transient token works",
    async () => {
      const jiraSecret = "jira-transient-token-98765";

      // Attempting to store apiToken must be rejected across all editions
      await request(app)
        .put(`/api/v1/spaces/${owner.username}/${pubSpace.slug}/integrations/jira`)
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({
          baseUrl: "https://modelscript-test.atlassian.net",
          email: "bot@ws2.test",
          apiToken: jiraSecret,
          jql: "project = THERM",
          autoCommentOnSimulation: true,
        })
        .expect(400);

      // Configuring non-secret Jira settings succeeds without storing any token
      const putRes = await request(app)
        .put(`/api/v1/spaces/${owner.username}/${pubSpace.slug}/integrations/jira`)
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({
          baseUrl: "https://modelscript-test.atlassian.net",
          email: "bot@ws2.test",
          jql: "project = THERM",
          autoCommentOnSimulation: true,
        })
        .expect(200);

      assert.equal(putRes.body.success, true);
      assert.equal(putRes.body.integration.configured, true);
      assert.equal(putRes.body.integration.hasApiToken, false);
      assert.equal(JSON.stringify(putRes.body).includes(jiraSecret), false);

      // Verify space_secrets table has been dropped
      const spaceSecretsTable = db.db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'space_secrets'`)
        .get();
      assert.equal(spaceSecretsTable, undefined, "space_secrets table must not exist");

      // Verify GET /api/v1/spaces/:ns/:slug does NOT return any apiToken
      const spaceRes = await request(app)
        .get(`/api/v1/spaces/${owner.username}/${pubSpace.slug}`)
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);
      assert.equal(spaceRes.body.space.settings?.jira?.apiToken, undefined);
      assert.equal(spaceRes.body.space.settings?.jira?.hasApiToken, false);

      // Verify GET /integrations/jira reports configured without stored token
      const jiraGetRes = await request(app)
        .get(`/api/v1/spaces/${owner.username}/${pubSpace.slug}/integrations/jira`)
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);
      assert.equal(jiraGetRes.body.configured, true);
      assert.equal(jiraGetRes.body.hasApiToken, false);

      // Verify sync & verify comment require transient apiToken in request body
      await request(app)
        .post(`/api/v1/spaces/${owner.username}/${pubSpace.slug}/integrations/jira/sync`)
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({})
        .expect(400);

      const originalFetch = globalThis.fetch;
      const seenAuthHeaders: string[] = [];
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(headers.get("Authorization") ?? "");
        const urlStr = String(input);
        if (urlStr.includes("/search")) {
          return new Response(JSON.stringify({ startAt: 0, maxResults: 50, total: 0, issues: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (urlStr.includes("/comment")) {
          return new Response(JSON.stringify({ id: "jira-c-1" }), {
            status: 201,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("{}", { status: 404 });
      };

      try {
        await request(app)
          .post(`/api/v1/spaces/${owner.username}/${pubSpace.slug}/integrations/jira/sync`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ apiToken: jiraSecret })
          .expect(200);

        await request(app)
          .post(`/api/v1/spaces/${owner.username}/${pubSpace.slug}/integrations/jira/issues/THERM-1/verify`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ apiToken: jiraSecret, comment: "CVODE verification passed" })
          .expect(200);

        const expectedBasic = `Basic ${Buffer.from(`bot@ws2.test:${jiraSecret}`, "utf-8").toString("base64")}`;
        assert.equal(seenAuthHeaders.length, 2);
        assert.equal(seenAuthHeaders[0], expectedBasic);
        assert.equal(seenAuthHeaders[1], expectedBasic);
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );

  await t.test("2. Non-member issue filing on public Space respects allowPublicIssues", async () => {
    // Public Space with default allowPublicIssues allows authenticated non-members
    const okRes = await request(app)
      .post(`/api/v1/spaces/${owner.username}/${pubSpace.slug}/issues`)
      .set("Authorization", `Bearer ${outsiderToken}`)
      .send({
        title: "Non-member bug report",
        description: "Observed thermal solver divergence at t=1.2s",
        severity: "major",
        sourceType: "rlvr_failure",
        sourceRefId: "eval-job-99",
        sourceUrl: "/rlvr/jobs/eval-job-99",
        sourceExcerpt: "Solver failed residual check",
      })
      .expect(201);

    assert.equal(okRes.body.issue.title, "Non-member bug report");
    const row = db.db
      .prepare(`SELECT source_type, source_ref_id, source_url, source_excerpt FROM space_issues WHERE id = ?`)
      .get(okRes.body.issue.id) as Record<string, unknown>;
    assert.equal(row["source_type"], "rlvr_failure");
    assert.equal(row["source_ref_id"], "eval-job-99");
    assert.equal(row["source_url"], "/rlvr/jobs/eval-job-99");
    assert.equal(row["source_excerpt"], "Solver failed residual check");

    // Public Space with allowPublicIssues: false rejects non-member with 403
    await request(app)
      .post(`/api/v1/spaces/${owner.username}/${restrictedPublicSpace.slug}/issues`)
      .set("Authorization", `Bearer ${outsiderToken}`)
      .send({ title: "Should be blocked" })
      .expect(403);

    // Owner still succeeds when allowPublicIssues: false
    await request(app)
      .post(`/api/v1/spaces/${owner.username}/${restrictedPublicSpace.slug}/issues`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ title: "Owner issue still works" })
      .expect(201);

    // Private Space rejects non-member with 403
    await request(app)
      .post(`/api/v1/spaces/${owner.username}/${privSpace.slug}/issues`)
      .set("Authorization", `Bearer ${outsiderToken}`)
      .send({ title: "Private space outsider" })
      .expect(403);
  });

  await t.test("3. Chat message promoted to Space Issue (targetType: 'issue')", async () => {
    const general = db.getSpaceChannelBySlug(pubSpace.id, "general")!;
    const msg = db.createSpaceMessage({
      channelId: general.id,
      spaceId: pubSpace.id,
      authorId: owner.id,
      content: "We noticed heat capacity instability when step size exceeds 1e-2s in ThermalResistor.",
    });

    const promoteRes = await request(app)
      .post(`/api/v1/spaces/${owner.username}/${pubSpace.slug}/channels/general/messages/${msg.id}/promote`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        targetType: "issue",
        severity: "major",
      })
      .expect(201);

    assert.ok(promoteRes.body.issue);
    assert.equal(promoteRes.body.message.promoted_target_type, "issue");
    assert.equal(promoteRes.body.message.promoted_target_id, promoteRes.body.issue.id);

    const row = db.db
      .prepare(`SELECT source_type, source_ref_id, source_url, source_excerpt FROM space_issues WHERE id = ?`)
      .get(promoteRes.body.issue.id) as Record<string, unknown>;
    assert.equal(row["source_type"], "chat");
    assert.equal(row["source_ref_id"], msg.id);
    assert.equal(row["source_url"], `/@${owner.username}/${pubSpace.slug}?tab=chat&channel=general`);
    assert.ok(String(row["source_excerpt"]).includes("heat capacity instability"));
  });

  await t.test(
    "4. Wiki article & transclusion report issue to owning Space via POST /api/v1/wiki/report-issue",
    async () => {
      indexWikiArticle(db, {
        slug: "thermal/heat-conduction",
        title: "Heat Conduction",
        domain: "thermal",
        spaceId: pubSpace.id,
        spaceNamespace: owner.username,
        spaceSlug: pubSpace.slug,
        bodyMd: "# Heat Conduction\n\n## Fourier Law\n\nq = -k * grad(T)\n",
      });

      const hostSpace = db.createSpace({
        slug: "wiki-host-lab",
        name: "Wiki Host Lab",
        ownerType: "user",
        userId: owner.id,
        creatorUserId: owner.id,
        visibility: "public",
        domainPreset: "systems_general",
      });

      indexWikiArticle(db, {
        slug: "general/thermal-overview",
        title: "Thermal Overview",
        domain: "general",
        spaceId: hostSpace.id,
        spaceNamespace: owner.username,
        spaceSlug: hostSpace.slug,
        bodyMd: "# Thermal Overview\n\n![[wiki:thermal/heat-conduction#fourier-law]]\n",
      });

      // Direct wiki article report
      const wikiRes = await request(app)
        .post("/api/v1/wiki/report-issue")
        .set("Authorization", `Bearer ${outsiderToken}`)
        .send({
          slug: "thermal/heat-conduction",
          title: "Missing anisotropic conductivity note",
          description: "Fourier law assumes isotropic k; add tensor formulation note.",
          severity: "minor",
        })
        .expect(201);

      assert.equal(wikiRes.body.space.id, pubSpace.id);
      assert.equal(wikiRes.body.space.namespace, owner.username);
      assert.equal(wikiRes.body.space.slug, pubSpace.slug);
      const wikiRow = db.db
        .prepare(`SELECT source_type, source_ref_id, source_url, source_excerpt FROM space_issues WHERE id = ?`)
        .get(wikiRes.body.issue.id) as Record<string, unknown>;
      assert.equal(wikiRow["source_type"], "wiki");
      assert.equal(wikiRow["source_ref_id"], "thermal/heat-conduction");
      assert.equal(wikiRow["source_url"], "/wiki/thermal%2Fheat-conduction");
      assert.ok(String(wikiRow["source_excerpt"]).includes("isotropic k"));

      // Transclusion report from host page routes to pubSpace (not hostSpace)
      const transRes = await request(app)
        .post("/api/v1/wiki/report-issue")
        .set("Authorization", `Bearer ${outsiderToken}`)
        .send({
          slug: "general/thermal-overview",
          transclusionRef: "wiki:thermal/heat-conduction#fourier-law",
          sectionAnchor: "fourier-law",
          title: "Unit mismatch in transcluded Fourier Law block",
          description: "Thermal conductivity units should be W/(m*K).",
          severity: "standard",
        })
        .expect(201);

      assert.equal(transRes.body.space.id, pubSpace.id);
      const transRow = db.db
        .prepare(`SELECT source_type, source_ref_id, source_url FROM space_issues WHERE id = ?`)
        .get(transRes.body.issue.id) as Record<string, unknown>;
      assert.equal(transRow["source_type"], "transclusion");
      assert.equal(transRow["source_ref_id"], "general/thermal-overview");
      assert.equal(transRow["source_url"], "/wiki/general%2Fthermal-overview#fourier-law");

      // Unresolvable article returns 404
      await request(app)
        .post("/api/v1/wiki/report-issue")
        .set("Authorization", `Bearer ${outsiderToken}`)
        .send({
          slug: "nonexistent/article",
          title: "Missing",
          description: "Missing article",
        })
        .expect(404);
    },
  );

  await t.test("5. Social post escalates to Space Issue via POST /api/v1/social/posts/:id/escalate-issue", async () => {
    const post = db.createPost(
      outsider.id,
      "Reproduced stiff Jacobian failure in ThermalLab.HeatCapacitor with IDA solver.",
    );

    const escRes = await request(app)
      .post(`/api/v1/social/posts/${post.id}/escalate-issue`)
      .set("Authorization", `Bearer ${outsiderToken}`)
      .send({
        spaceNamespace: owner.username,
        spaceSlug: pubSpace.slug,
        severity: "major",
      })
      .expect(201);

    assert.equal(escRes.body.space.id, pubSpace.id);
    assert.equal(escRes.body.space.namespace, owner.username);
    assert.equal(escRes.body.space.slug, pubSpace.slug);

    const row = db.db
      .prepare(`SELECT source_type, source_ref_id, source_url, source_excerpt FROM space_issues WHERE id = ?`)
      .get(escRes.body.issue.id) as Record<string, unknown>;
    assert.equal(row["source_type"], "post");
    assert.equal(row["source_ref_id"], String(post.id));
    assert.equal(row["source_url"], `/posts/${post.id}`);
    assert.ok(String(row["source_excerpt"]).includes("stiff Jacobian failure"));

    // Respects allowPublicIssues: false
    await request(app)
      .post(`/api/v1/social/posts/${post.id}/escalate-issue`)
      .set("Authorization", `Bearer ${outsiderToken}`)
      .send({
        spaceNamespace: owner.username,
        spaceSlug: restrictedPublicSpace.slug,
      })
      .expect(403);

    // 404 for unknown post or unknown space
    await request(app)
      .post(`/api/v1/social/posts/999999/escalate-issue`)
      .set("Authorization", `Bearer ${outsiderToken}`)
      .send({ spaceNamespace: owner.username, spaceSlug: pubSpace.slug })
      .expect(404);
  });

  await t.test("6. Creating a dataset overlay patch from a Space issue", async () => {
    const issue = db.createSpaceIssue({
      spaceId: pubSpace.id,
      title: "Corrupted thermal boundary sample",
      description: "Sample ex-42 violates energy conservation",
      authorId: owner.id,
      impactedModels: ["ThermalLab.HeatCapacitor"],
    });

    // Non-member cannot create overlay patch
    await request(app)
      .post(`/api/v1/spaces/${owner.username}/${pubSpace.slug}/issues/${issue.id}/create-overlay-patch`)
      .set("Authorization", `Bearer ${outsiderToken}`)
      .send({
        recipeName: "thermal-sft-v1",
        exampleId: "ex-42",
        action: "quarantine",
      })
      .expect(403);

    const patchRes = await request(app)
      .post(`/api/v1/spaces/${owner.username}/${pubSpace.slug}/issues/${issue.id}/create-overlay-patch`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        recipeName: "thermal-sft-v1",
        exampleId: "ex-42",
        action: "quarantine",
        reason: "Violates conservation law",
      })
      .expect(201);

    assert.equal(typeof patchRes.body.patchId, "number");
    assert.equal(patchRes.body.issueId, issue.id);

    const patchRow = db.db.prepare(`SELECT * FROM dataset_overlay_patches WHERE id = ?`).get(patchRes.body.patchId) as
      Record<string, unknown> | undefined;
    assert.ok(patchRow);
    assert.equal(patchRow["space_id"], pubSpace.id);
    assert.equal(patchRow["recipe_name"], "thermal-sft-v1");
    assert.equal(patchRow["example_id"], "ex-42");
    assert.equal(patchRow["action"], "quarantine");
    assert.equal(patchRow["reason"], "Violates conservation law");

    const refreshedIssue = db.getSpaceIssueById(pubSpace.id, issue.id);
    assert.ok(refreshedIssue);
    assert.ok(
      refreshedIssue.comments?.some((c) => c.content.includes(`#${patchRes.body.patchId}`)),
      "Expected issue comment referencing created overlay patch ID",
    );
  });
});
