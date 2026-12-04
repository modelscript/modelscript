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
import { spacesRouter } from "../src/routes/spaces.js";
import { JiraConnector } from "../src/services/integrations/jira-connector.js";
import {
  assertSafeGitPath,
  assertSafeGitRef,
  commitFilesToBareGitVault,
  createSpaceGitBranch,
  ensureSpaceGitVaultInitialized,
  getSpaceGitDiff,
  mergeSpaceGitBranches,
  readSpaceGitFileAtRef,
  tagSpaceGitCommit,
} from "../src/services/spaces/space-git-vault.js";

test("Workstream C: Spaces Authz, ECO Review Role Derivation, Jira SSRF/Error Sanitization & Git Vault Hardening", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-ws-c-sec-"));
  const gitDir = path.join(tmpDir, "git-repos");
  process.env["GIT_REPOS_DIR"] = gitDir;

  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);

  const owner = db.createUser("space_owner", "owner@modelscript.org", "hash", { emailVerified: true });
  const outsider = db.createUser("outsider_user", "outsider@modelscript.org", "hash", { emailVerified: true });
  const contributor = db.createUser("contrib_user", "contrib@modelscript.org", "hash", { emailVerified: true });
  const reviewer = db.createUser("reviewer_user", "reviewer@modelscript.org", "hash", { emailVerified: true });
  const approver = db.createUser("approver_user", "approver@modelscript.org", "hash", { emailVerified: true });
  const viewer = db.createUser("viewer_user", "viewer@modelscript.org", "hash", { emailVerified: true });

  const signToken = (u: { id: number; username: string; email: string }) =>
    jwt.sign({ id: u.id, username: u.username, email: u.email, account_type: "user" }, JWT_SECRET);

  const ownerToken = signToken(owner);
  const outsiderToken = signToken(outsider);
  const contributorToken = signToken(contributor);
  const reviewerToken = signToken(reviewer);
  const approverToken = signToken(approver);
  const viewerToken = signToken(viewer);

  const app = express();
  app.use(express.json());
  app.use("/api/v1/spaces", spacesRouter(db));

  t.after(() => {
    try {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  // Create a public space and a private space (updated to private in DB to test private Space authz)
  const pubSpace = db.createSpace({
    slug: "public-lab",
    name: "Public Lab",
    ownerType: "user",
    userId: owner.id,
    creatorUserId: owner.id,
    visibility: "public",
    domainPreset: "mechatronics",
  });
  db.upsertSpaceMember(pubSpace.id, contributor.id, "contributor");
  db.upsertSpaceMember(pubSpace.id, reviewer.id, "reviewer");
  db.upsertSpaceMember(pubSpace.id, approver.id, "approver");
  db.upsertSpaceMember(pubSpace.id, viewer.id, "viewer");

  const pubEco = db.createSpaceEcoProposal({
    spaceId: pubSpace.id,
    title: "Public ECO",
    description: "Test ECO",
    authorId: owner.id,
    sourceBranch: "eco/pub-test",
    targetBranch: "main",
  });
  const pubIssue = db.createSpaceIssue({
    spaceId: pubSpace.id,
    title: "Public Issue",
    description: "Issue desc",
    authorId: owner.id,
  });
  const pubGeneral = db.getSpaceChannelBySlug(pubSpace.id, "general")!;
  const pubMsg = db.createSpaceMessage({
    channelId: pubGeneral.id,
    spaceId: pubSpace.id,
    authorId: owner.id,
    content: "Hello public channel",
  });
  const privChannel = db.createSpaceChannel({
    spaceId: pubSpace.id,
    slug: "secret-ops",
    name: "Secret Ops",
    isPrivate: true,
  });
  db.createSpaceMessage({
    channelId: privChannel.id,
    spaceId: pubSpace.id,
    authorId: owner.id,
    content: "Confidential ops note",
  });

  const privSpace = db.createSpace({
    slug: "classified-twin",
    name: "Classified Twin",
    ownerType: "user",
    userId: owner.id,
    creatorUserId: owner.id,
    visibility: "public",
    domainPreset: "aerospace_cad",
  });
  db.db.prepare(`UPDATE spaces SET visibility = 'private' WHERE id = ?`).run(privSpace.id);
  const privEco = db.createSpaceEcoProposal({
    spaceId: privSpace.id,
    title: "Private ECO",
    description: "Classified ECO",
    authorId: owner.id,
    sourceBranch: "eco/priv-test",
    targetBranch: "main",
  });
  const privIssue = db.createSpaceIssue({
    spaceId: privSpace.id,
    title: "Private Issue",
    description: "Classified issue",
    authorId: owner.id,
  });
  const privGeneral = db.getSpaceChannelBySlug(privSpace.id, "general")!;
  const privMsg = db.createSpaceMessage({
    channelId: privGeneral.id,
    spaceId: privSpace.id,
    authorId: owner.id,
    content: "Private message",
  });

  // Also give outsider their own space to test cross-space message IDOR
  const outsiderSpace = db.createSpace({
    slug: "outsider-space",
    name: "Outsider Space",
    ownerType: "user",
    userId: outsider.id,
    creatorUserId: outsider.id,
    visibility: "public",
    domainPreset: "mechatronics",
  });

  await t.test("1. Private Space read endpoints reject unauthenticated and non-member callers with 403", async () => {
    const base = `/api/v1/spaces/${owner.username}/${privSpace.slug}`;
    const readPaths = [
      `${base}/ecos`,
      `${base}/ecos/${privEco.id}/diff`,
      `${base}/ecos/${privEco.id}/simulation`,
      `${base}/ecos/${privEco.id}/workflows`,
      `${base}/ecos/${privEco.id}/impact`,
      `${base}/ecos/${privEco.id}/blast-radius`,
      `${base}/ecos/${privEco.id}/bom`,
      `${base}/docs`,
      `${base}/docs/overview`,
      `${base}/channels`,
      `${base}/channels/general/messages`,
      `${base}/issues`,
      `${base}/issues/${privIssue.id}`,
      `${base}/autocomplete?q=a`,
      `${base}/members`,
      `${base}/tree`,
      `${base}/commits`,
      `${base}/branches`,
    ];

    for (const p of readPaths) {
      await request(app).get(p).expect(403);
      await request(app).get(p).set("Authorization", `Bearer ${outsiderToken}`).expect(403);
    }

    // Jira config requires auth (401 unauthenticated, 403 non-member)
    await request(app).get(`${base}/integrations/jira`).expect(401);
    await request(app).get(`${base}/integrations/jira`).set("Authorization", `Bearer ${outsiderToken}`).expect(403);
    await request(app).get(`${base}/integrations/jira`).set("Authorization", `Bearer ${ownerToken}`).expect(200);

    // Private channel in public space is filtered out / 403 for outsider
    const pubBase = `/api/v1/spaces/${owner.username}/${pubSpace.slug}`;
    const chRes = await request(app)
      .get(`${pubBase}/channels`)
      .set("Authorization", `Bearer ${outsiderToken}`)
      .expect(200);
    assert.ok(!chRes.body.channels.some((c: { slug: string }) => c.slug === "secret-ops"));
    await request(app)
      .get(`${pubBase}/channels/secret-ops/messages`)
      .set("Authorization", `Bearer ${outsiderToken}`)
      .expect(403);
  });

  await t.test(
    "2. Mutating endpoints enforce canUserWriteSpace (403 for outsider & viewer) and block cross-space IDOR",
    async () => {
      const pubBase = `/api/v1/spaces/${owner.username}/${pubSpace.slug}`;

      for (const token of [outsiderToken, viewerToken]) {
        await request(app)
          .post(`${pubBase}/ecos`)
          .set("Authorization", `Bearer ${token}`)
          .send({ title: "Unauthorized ECO" })
          .expect(403);
        await request(app)
          .post(`${pubBase}/ecos/${pubEco.id}/simulate`)
          .set("Authorization", `Bearer ${token}`)
          .expect(403);
        await request(app)
          .post(`${pubBase}/ecos/${pubEco.id}/workflows/run`)
          .set("Authorization", `Bearer ${token}`)
          .send({})
          .expect(403);
        await request(app)
          .post(`${pubBase}/ecos/${pubEco.id}/merge`)
          .set("Authorization", `Bearer ${token}`)
          .expect(403);
        await request(app)
          .post(`${pubBase}/channels/general/messages`)
          .set("Authorization", `Bearer ${token}`)
          .send({ content: "Unauthorized msg" })
          .expect(403);
        await request(app)
          .post(`${pubBase}/channels/general/messages/${pubMsg.id}/reactions`)
          .set("Authorization", `Bearer ${token}`)
          .send({ emoji: "👍" })
          .expect(403);
        await request(app)
          .post(`${pubBase}/channels/general/messages/${pubMsg.id}/promote`)
          .set("Authorization", `Bearer ${token}`)
          .send({ targetType: "doc" })
          .expect(403);
        await request(app)
          .post(`${pubBase}/issues`)
          .set("Authorization", `Bearer ${token}`)
          .send({ title: "Unauthorized issue" })
          .expect(403);
        await request(app)
          .patch(`${pubBase}/issues/${pubIssue.id}`)
          .set("Authorization", `Bearer ${token}`)
          .send({ status: "closed" })
          .expect(403);
        await request(app)
          .post(`${pubBase}/issues/${pubIssue.id}/comments`)
          .set("Authorization", `Bearer ${token}`)
          .send({ content: "Unauthorized comment" })
          .expect(403);
        await request(app)
          .post(`${pubBase}/integrations/jira/sync`)
          .set("Authorization", `Bearer ${token}`)
          .send({ jiraBaseUrl: "https://example.atlassian.net", apiToken: "tok" })
          .expect(403);
        await request(app)
          .post(`${pubBase}/integrations/jira/issues/KEY-1/verify`)
          .set("Authorization", `Bearer ${token}`)
          .send({ jiraBaseUrl: "https://example.atlassian.net", apiToken: "tok", comment: "hi" })
          .expect(403);
        await request(app).post(`${pubBase}/init-template`).set("Authorization", `Bearer ${token}`).expect(403);
      }

      // Cross-space IDOR: outsider owns outsiderSpace, tries to react/promote privMsg using outsiderSpace URL
      const outsiderBase = `/api/v1/spaces/${outsider.username}/${outsiderSpace.slug}`;
      await request(app)
        .post(`${outsiderBase}/channels/general/messages/${privMsg.id}/reactions`)
        .set("Authorization", `Bearer ${outsiderToken}`)
        .send({ emoji: "👍" })
        .expect(404);
      await request(app)
        .post(`${outsiderBase}/channels/general/messages/${privMsg.id}/promote`)
        .set("Authorization", `Bearer ${outsiderToken}`)
        .send({ targetType: "doc" })
        .expect(404);
    },
  );

  await t.test("3. ECO Review enforces approver/lead_engineer/owner/admin role and ignores body.role", async () => {
    const pubBase = `/api/v1/spaces/${owner.username}/${pubSpace.slug}`;

    // Outsider, viewer, reviewer, and contributor cannot approve/review ECO
    for (const token of [outsiderToken, viewerToken, reviewerToken, contributorToken]) {
      await request(app)
        .post(`${pubBase}/ecos/${pubEco.id}/review`)
        .set("Authorization", `Bearer ${token}`)
        .send({ decision: "approved", role: "owner" })
        .expect(403);
    }

    // Approver succeeds, and body.role spoofing is ignored in favor of DB role ('approver')
    const res = await request(app)
      .post(`${pubBase}/ecos/${pubEco.id}/review`)
      .set("Authorization", `Bearer ${approverToken}`)
      .send({
        decision: "approved",
        role: "Supreme Safety Director",
        comment: "Approved by designated approver",
      })
      .expect(200);

    const approval = res.body.eco.approvals.find((a: { user_id: number }) => a.user_id === approver.id);
    assert.ok(approval);
    assert.equal(approval.role, "approver");
  });

  await t.test("4. Jira Connector SSRF Protection & Upstream Error Body Sanitization", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;

    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response("SECRET_UPSTREAM_INTERNAL_ERROR_DO_NOT_LEAK", {
        status: 500,
        statusText: "Internal Server Error",
      });
    }) as typeof fetch;

    t.after(() => {
      globalThis.fetch = originalFetch;
    });

    const ssrfTargets = [
      "http://127.0.0.1:8080",
      "http://169.254.169.254/latest/meta-data",
      "http://localhost:9000",
      "file:///etc/passwd",
    ];

    for (const target of ssrfTargets) {
      const connector = new JiraConnector({
        baseUrl: target,
        auth: { apiToken: "tok" },
      });
      await assert.rejects(() => connector.searchIssues({ maxResults: 1 }), /Forbidden|SSRF|Invalid URL/i);
      await assert.rejects(() => connector.postVerificationComment("KEY-1", "test"), /Forbidden|SSRF|Invalid URL/i);
    }
    assert.equal(fetchCalls, 0, "SSRF-blocked URLs must never reach fetch()");

    // Route-level SSRF rejection and upstream error body sanitization
    const pubBase = `/api/v1/spaces/${owner.username}/${pubSpace.slug}`;
    await request(app)
      .put(`${pubBase}/integrations/jira`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ baseUrl: "http://169.254.169.254", apiToken: "tok" })
      .expect(400);

    await request(app)
      .post(`${pubBase}/integrations/jira/sync`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ jiraBaseUrl: "http://127.0.0.1:8080", apiToken: "tok" })
      .expect(400);

    await request(app)
      .post(`${pubBase}/integrations/jira/issues/KEY-1/verify`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ jiraBaseUrl: "http://127.0.0.1:8080", apiToken: "tok", comment: "hi" })
      .expect(400);

    // Upstream 500 body must NOT be reflected in 502 error messages
    const syncErrRes = await request(app)
      .post(`${pubBase}/integrations/jira/sync`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ jiraBaseUrl: "https://aerospace.atlassian.net", apiToken: "tok" })
      .expect(502);
    assert.ok(!String(syncErrRes.body.error).includes("SECRET_UPSTREAM_INTERNAL_ERROR_DO_NOT_LEAK"));

    const verifyErrRes = await request(app)
      .post(`${pubBase}/integrations/jira/issues/KEY-1/verify`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ jiraBaseUrl: "https://aerospace.atlassian.net", apiToken: "tok", comment: "hi" })
      .expect(502);
    assert.ok(!String(verifyErrRes.body.error).includes("SECRET_UPSTREAM_INTERNAL_ERROR_DO_NOT_LEAK"));
  });

  await t.test("5. Space Git Vault Argument Injection Validators & Safe Git Invocations", () => {
    const badRefs = [
      "",
      "-f",
      "--upload-pack=id",
      "main..evil",
      "main\x00evil",
      "main\nevil",
      "main branch",
      "refs/heads/-bad",
      "main.lock",
      "main@{0}",
    ];
    for (const r of badRefs) {
      assert.throws(() => assertSafeGitRef(r), /Unsafe/);
    }

    const badPaths = [
      "",
      "-p",
      "--output=/tmp/pwn",
      "../etc/passwd",
      "models/../../secret",
      "file\x00.mo",
      "file\n.mo",
      "my file.mo",
      "dir\\file.mo",
    ];
    for (const p of badPaths) {
      assert.throws(() => assertSafeGitPath(p), /Unsafe/);
    }

    assert.equal(assertSafeGitRef("eco/feature-1"), "eco/feature-1");
    assert.equal(assertSafeGitPath("/models/Test.mo"), "models/Test.mo");

    const vault = ensureSpaceGitVaultInitialized({
      dbDir: tmpDir,
      namespace: "sec-ns",
      slug: "sec-repo",
      name: "Sec Repo",
      domainPreset: "mechatronics",
      defaultBranch: "main",
    });
    const repoPath = vault.repoPath!;
    assert.ok(repoPath);

    assert.equal(
      commitFilesToBareGitVault({ repoPath, branch: "--evil", message: "m", files: { "a.mo": "model A end A;" } }),
      null,
    );
    assert.equal(
      commitFilesToBareGitVault({ repoPath, branch: "main", message: "m", files: { "-evil.mo": "model A end A;" } }),
      null,
    );
    assert.equal(
      commitFilesToBareGitVault({ repoPath, branch: "main", message: "m", files: { "../evil.mo": "model A end A;" } }),
      null,
    );
    assert.equal(createSpaceGitBranch({ repoPath, branchName: "--evil", fromRef: "main" }).success, false);
    assert.equal(createSpaceGitBranch({ repoPath, branchName: "ok-branch", fromRef: "--evil" }).success, false);
    assert.equal(readSpaceGitFileAtRef({ repoPath, ref: "--evil", filePath: "README.md" }), null);
    assert.equal(readSpaceGitFileAtRef({ repoPath, ref: "main", filePath: "--evil" }), null);
    assert.equal(getSpaceGitDiff({ repoPath, baseRef: "--evil", targetRef: "main" }), null);
    assert.equal(getSpaceGitDiff({ repoPath, baseRef: "main", targetRef: "main..HEAD" }), null);
    assert.equal(
      mergeSpaceGitBranches({ repoPath, sourceBranch: "--evil", targetBranch: "main", message: "m" }).success,
      false,
    );
    assert.equal(tagSpaceGitCommit({ repoPath, tagName: "--evil", targetRef: "main", message: "m" }).success, false);
    assert.equal(tagSpaceGitCommit({ repoPath, tagName: "v1.0.0", targetRef: "--evil", message: "m" }).success, false);
  });
});
