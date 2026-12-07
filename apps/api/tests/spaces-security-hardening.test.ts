// SPDX-License-Identifier: AGPL-3.0-or-later

import bcrypt from "bcryptjs";
import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";
import { WebSocket } from "ws";

process.env["NODE_ENV"] = "test";

import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { attachCollabWebSocket, broadcastSpaceChatEvent } from "../src/routes/collab-ws.js";
import { openapiRouter } from "../src/routes/openapi.js";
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

  await t.test(
    "1. Space read endpoints are open-read while private channel creation is rejected with 400",
    async () => {
      const base = `/api/v1/spaces/${owner.username}/${privSpace.slug}`;
      const readPaths = [
        base,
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
        await request(app).get(p).expect(200);
        await request(app).get(p).set("Authorization", `Bearer ${outsiderToken}`).expect(200);
      }

      // Jira config still requires authentication (401 unauthenticated)
      await request(app).get(`${base}/integrations/jira`).expect(401);
      await request(app).get(`${base}/integrations/jira`).set("Authorization", `Bearer ${ownerToken}`).expect(200);

      // Private channel creation is rejected with 400
      const pubBase = `/api/v1/spaces/${owner.username}/${pubSpace.slug}`;
      const privChReject = await request(app)
        .post(`${pubBase}/channels`)
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ slug: "rejected-private-ch", name: "Rejected Private", isPrivate: true })
        .expect(400);
      assert.equal(privChReject.body.error, "Private channels are not supported; all space channels are open-read.");

      // Open-read channel creation succeeds with is_private === false and is readable by all callers
      const pubChOk = await request(app)
        .post(`${pubBase}/channels`)
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ slug: "open-ops", name: "Open Ops", isPrivate: false })
        .expect(201);
      assert.equal(pubChOk.body.channel.is_private, false);

      assert.equal(privChannel.is_private, false);
      const chRes = await request(app)
        .get(`${pubBase}/channels`)
        .set("Authorization", `Bearer ${outsiderToken}`)
        .expect(200);
      assert.ok(chRes.body.channels.some((c: { slug: string }) => c.slug === "secret-ops"));
      await request(app)
        .get(`${pubBase}/channels/secret-ops/messages`)
        .set("Authorization", `Bearer ${outsiderToken}`)
        .expect(200);
      await request(app).get(`${pubBase}/channels/secret-ops/messages`).expect(200);
    },
  );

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
        const privBase = `/api/v1/spaces/${owner.username}/${privSpace.slug}`;
        await request(app)
          .post(`${privBase}/issues`)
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

  await t.test("6. space_secrets Table Removed & Settings Redaction across GET /api/v1/spaces*", async () => {
    const spaceSecretsTable = db.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'space_secrets'`)
      .get();
    assert.equal(spaceSecretsTable, undefined, "space_secrets table must be dropped");

    // Simulate legacy plaintext secrets in settings_json
    const legacySettings = {
      complianceStandards: ["ISO 15288"],
      webhookSecret: "legacy-webhook-secret",
      secret: "top-level-secret",
      token: "top-level-token",
      apiToken: "top-level-api-token",
      jira: {
        baseUrl: "https://example.atlassian.net",
        email: "ops@example.com",
        apiToken: "legacy-jira-api-token",
      },
    };
    db.db.prepare(`UPDATE spaces SET settings_json = ? WHERE id = ?`).run(JSON.stringify(legacySettings), pubSpace.id);

    // Detail endpoint must redact all sensitive keys
    const detailRes = await request(app).get(`/api/v1/spaces/${owner.username}/${pubSpace.slug}`).expect(200);
    const detailSettings = detailRes.body.space.settings;
    assert.equal(detailSettings.webhookSecret, undefined);
    assert.equal(detailSettings.secret, undefined);
    assert.equal(detailSettings.token, undefined);
    assert.equal(detailSettings.apiToken, undefined);
    assert.equal(detailSettings.jira.apiToken, undefined);
    assert.equal(detailSettings.jira.hasApiToken, undefined);
    assert.equal(detailSettings.jira.baseUrl, "https://example.atlassian.net");

    // List endpoint must also redact all sensitive keys
    const listRes = await request(app).get("/api/v1/spaces").expect(200);
    const listed = listRes.body.spaces.find((s: { id: string }) => s.id === pubSpace.id);
    assert.ok(listed);
    assert.equal(listed.settings.webhookSecret, undefined);
    assert.equal(listed.settings.jira.apiToken, undefined);
    assert.equal(listed.settings.jira.hasApiToken, undefined);

    // Resolve namespace endpoint must also redact
    const nsRes = await request(app).get(`/api/v1/spaces/resolve-namespace/${owner.username}`).expect(200);
    const nsSpace = nsRes.body.spaces.find((s: { id: string }) => s.id === pubSpace.id);
    assert.ok(nsSpace);
    assert.equal(nsSpace.settings.jira.apiToken, undefined);
    assert.equal(nsSpace.settings.jira.hasApiToken, undefined);
  });

  await t.test("7. Open-read channels on GET /:ns/:slug, autocomplete, and WebSocket broadcast", async () => {
    const pubBase = `/api/v1/spaces/${owner.username}/${pubSpace.slug}`;

    // Even if a legacy channel row had is_private = 1 in SQLite, all callers can read it
    db.db.prepare(`UPDATE space_channels SET is_private = 1 WHERE id = ?`).run(privChannel.id);

    try {
      const unauthDetail = await request(app).get(pubBase).expect(200);
      assert.ok(unauthDetail.body.channels.some((c: { slug: string }) => c.slug === "secret-ops"));

      const outsiderDetail = await request(app)
        .get(pubBase)
        .set("Authorization", `Bearer ${outsiderToken}`)
        .expect(200);
      assert.ok(outsiderDetail.body.channels.some((c: { slug: string }) => c.slug === "secret-ops"));

      const memberDetail = await request(app)
        .get(pubBase)
        .set("Authorization", `Bearer ${contributorToken}`)
        .expect(200);
      assert.ok(memberDetail.body.channels.some((c: { slug: string }) => c.slug === "secret-ops"));

      // Autocomplete includes all Space channels for unauthenticated, outsider, and member callers
      const unauthAuto = await request(app).get(`${pubBase}/autocomplete?q=secret`).expect(200);
      assert.ok(unauthAuto.body.suggestions.some((s: { reference: string }) => s.reference === "#secret-ops"));

      const outsiderAuto = await request(app)
        .get(`${pubBase}/autocomplete?q=secret`)
        .set("Authorization", `Bearer ${outsiderToken}`)
        .expect(200);
      assert.ok(outsiderAuto.body.suggestions.some((s: { reference: string }) => s.reference === "#secret-ops"));

      const memberAuto = await request(app)
        .get(`${pubBase}/autocomplete?q=secret`)
        .set("Authorization", `Bearer ${contributorToken}`)
        .expect(200);
      assert.ok(memberAuto.body.suggestions.some((s: { reference: string }) => s.reference === "#secret-ops"));

      // WebSocket broadcastSpaceChatEvent delivers events openly to spaceId subscribers
      const wsServer = http.createServer(app);
      attachCollabWebSocket(wsServer);
      await new Promise<void>((resolve) => wsServer.listen(0, resolve));
      const { port } = wsServer.address() as { port: number };

      const outsiderWs = new WebSocket(`ws://127.0.0.1:${port}/api/v1/collab/stream`, {
        headers: { Authorization: `Bearer ${outsiderToken}` },
      });
      const memberWs = new WebSocket(`ws://127.0.0.1:${port}/api/v1/collab/stream`, {
        headers: { Authorization: `Bearer ${contributorToken}` },
      });

      const outsiderMsgs: Array<Record<string, unknown>> = [];
      const memberMsgs: Array<Record<string, unknown>> = [];

      const subscribeSpace = (ws: WebSocket, bucket: Array<Record<string, unknown>>) =>
        new Promise<void>((resolve, reject) => {
          ws.on("open", () => {
            ws.send(JSON.stringify({ type: "chat:subscribe", channelIds: [pubSpace.id] }));
          });
          ws.on("message", (raw) => {
            const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
            bucket.push(parsed);
            if (parsed["type"] === "chat:subscribed") resolve();
          });
          ws.on("error", reject);
        });

      await Promise.all([subscribeSpace(outsiderWs, outsiderMsgs), subscribeSpace(memberWs, memberMsgs)]);

      broadcastSpaceChatEvent({
        type: "chat:message",
        channelId: privChannel.id,
        spaceId: pubSpace.id,
        isPrivate: true,
        message: { content: "OPEN_READ_CHANNEL_EVENT" },
      });

      await new Promise((resolve) => setTimeout(resolve, 60));

      outsiderWs.close();
      memberWs.close();
      wsServer.closeAllConnections?.();
      wsServer.close();

      assert.ok(
        outsiderMsgs.some((m) => m["type"] === "chat:message"),
        "Subscribed socket should receive open-read Space channel event",
      );
      assert.ok(
        memberMsgs.some((m) => m["type"] === "chat:message"),
        "Authenticated space member subscribed to spaceId SHOULD receive channel event",
      );
    } finally {
      db.db.prepare(`UPDATE space_channels SET is_private = 0 WHERE id = ?`).run(privChannel.id);
    }
  });

  await t.test("8. Open-read GET & GraphQL queries vs write RBAC on spaces-sysml2", async () => {
    const org = db.createOrganization({
      slug: "internal-org",
      name: "Internal Org",
      createdBy: owner.id,
    });
    const internalSpace = db.createSpace({
      slug: "internal-twin",
      name: "Internal Twin",
      ownerType: "organization",
      organizationId: org.id,
      creatorUserId: owner.id,
      visibility: "public",
    });
    db.db.prepare(`UPDATE spaces SET visibility = 'internal' WHERE id = ?`).run(internalSpace.id);

    const sysmlBase = `/api/v1/spaces/${org.slug}/${internalSpace.slug}/sysml2`;

    // Open-read GET endpoints for all callers (unauthenticated, outsider, owner, admin)
    await request(app).get(sysmlBase).expect(200);
    await request(app).get(sysmlBase).set("Authorization", `Bearer ${outsiderToken}`).expect(200);
    await request(app).get(sysmlBase).set("Authorization", `Bearer ${ownerToken}`).expect(200);

    // Read-only GraphQL queries are open-read
    await request(app).post(`${sysmlBase}/graphql`).send({ query: "{ projects { id name } }" }).expect(200);
    await request(app)
      .post(`${sysmlBase}/graphql`)
      .set("Authorization", `Bearer ${outsiderToken}`)
      .send({ query: "{ projects { id name } }" })
      .expect(200);

    // Admin identified purely via account_type: "admin" in DB/JWT must be allowed
    const adminUser = db.createUser("sysml_admin", "admin@modelscript.org", "hash", {
      emailVerified: true,
      accountType: "admin",
    });
    const adminToken = jwt.sign(
      { id: adminUser.id, username: adminUser.username, email: adminUser.email, account_type: "admin" },
      JWT_SECRET,
    );
    await request(app).get(sysmlBase).set("Authorization", `Bearer ${adminToken}`).expect(200);

    // Mutations strictly enforce canUserWriteSpace (401 unauth, 403 non-writer, 201/200 owner & admin)
    await request(app).post(`${sysmlBase}/ingest`).send({ source: "package P { part def A; }" }).expect(401);
    await request(app)
      .post(`${sysmlBase}/ingest`)
      .set("Authorization", `Bearer ${outsiderToken}`)
      .send({ source: "package P { part def A; }" })
      .expect(403);
    await request(app)
      .post(`${sysmlBase}/ingest`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ source: "package P { part def A; }" })
      .expect(201);
    await request(app)
      .post(`${sysmlBase}/ingest`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ source: "package P2 { part def B; }" })
      .expect(201);

    const graphqlMutation = {
      query: `mutation { createCommit(projectId: "urn:modelscript:space:${org.slug}:${internalSpace.slug}", description: "test") { id } }`,
    };
    await request(app).post(`${sysmlBase}/graphql`).send(graphqlMutation).expect(401);
    await request(app)
      .post(`${sysmlBase}/graphql`)
      .set("Authorization", `Bearer ${outsiderToken}`)
      .send(graphqlMutation)
      .expect(403);
  });

  await t.test(
    "9. Webhooks reject unauthenticated calls (401), support instance env secret & safe timingSafeEqual",
    async () => {
      const pubBase = `/api/v1/spaces/${owner.username}/${pubSpace.slug}`;
      const prevAllow = process.env["ALLOW_UNAUTHENTICATED_DEV_WEBHOOKS"];
      const prevSpaceSecret = process.env["SPACE_WEBHOOK_SECRET"];
      delete process.env["ALLOW_UNAUTHENTICATED_DEV_WEBHOOKS"];
      delete process.env["SPACE_WEBHOOK_SECRET"];
      try {
        // Unauthenticated call with no secret configured -> 401 even in NODE_ENV=test
        await request(app)
          .post(`${pubBase}/webhooks/github`)
          .set("x-github-event", "check_run")
          .send({ check_run: { head_sha: "abc", status: "completed", conclusion: "success" } })
          .expect(401);

        // Instance-level SPACE_WEBHOOK_SECRET with multi-byte UTF-8 characters (and Latin-1 multi-byte in header)
        const whSecret = "space-wh-€-secret";
        process.env["SPACE_WEBHOOK_SECRET"] = whSecret;

        // Same character length using Latin-1 byte (é = 2 bytes in UTF-8, valid in HTTP header) must return 401 without RangeError
        const badTokenSameChars = "é".repeat(whSecret.length);
        await request(app)
          .post(`${pubBase}/webhooks/gitlab`)
          .set("x-gitlab-token", badTokenSameChars)
          .send({ object_attributes: { ref: pubEco.source_branch, status: "success" } })
          .expect(401);

        // Valid GitHub HMAC signature using SPACE_WEBHOOK_SECRET -> 202
        const ghPayload = {
          check_run: {
            name: "Instance Env Secret Check",
            head_sha: "deadbeef",
            status: "completed",
            conclusion: "success",
            check_suite: { head_branch: pubEco.source_branch },
          },
        };
        const sig = `sha256=${crypto.createHmac("sha256", whSecret).update(JSON.stringify(ghPayload)).digest("hex")}`;
        const okRes = await request(app)
          .post(`${pubBase}/webhooks/github`)
          .set("x-github-event", "check_run")
          .set("x-hub-signature-256", sig)
          .send(ghPayload)
          .expect(202);
        assert.equal(okRes.body.success, true);
      } finally {
        if (prevAllow !== undefined) process.env["ALLOW_UNAUTHENTICATED_DEV_WEBHOOKS"] = prevAllow;
        else delete process.env["ALLOW_UNAUTHENTICATED_DEV_WEBHOOKS"];
        if (prevSpaceSecret !== undefined) process.env["SPACE_WEBHOOK_SECRET"] = prevSpaceSecret;
        else delete process.env["SPACE_WEBHOOK_SECRET"];
      }
    },
  );

  await t.test("10. Query limit=abc handling & ECO comment persistence", async () => {
    // limit=abc must not crash SQLite with NaN
    const listRes = await request(app).get("/api/v1/spaces?limit=abc").expect(200);
    assert.ok(Array.isArray(listRes.body.spaces));

    const pubBase = `/api/v1/spaces/${owner.username}/${pubSpace.slug}`;
    // Unauthenticated / non-writer rejected on POST ECO comment
    await request(app).post(`${pubBase}/ecos/${pubEco.id}/comments`).send({ body: "No auth" }).expect(401);
    await request(app)
      .post(`${pubBase}/ecos/${pubEco.id}/comments`)
      .set("Authorization", `Bearer ${outsiderToken}`)
      .send({ body: "Outsider" })
      .expect(403);

    // Empty body rejected with 400
    await request(app)
      .post(`${pubBase}/ecos/${pubEco.id}/comments`)
      .set("Authorization", `Bearer ${contributorToken}`)
      .send({ body: "   " })
      .expect(400);

    // Persisted comment returned in GET /comments
    const postComment = await request(app)
      .post(`${pubBase}/ecos/${pubEco.id}/comments`)
      .set("Authorization", `Bearer ${contributorToken}`)
      .send({ body: "Verified damping margin against baseline." })
      .expect(201);
    assert.equal(postComment.body.comment.body, "Verified damping margin against baseline.");
    assert.equal(postComment.body.comment.author_username, contributor.username);

    const getComments = await request(app).get(`${pubBase}/ecos/${pubEco.id}/comments`).expect(200);
    assert.equal(getComments.body.comments.length, 1);
    assert.equal(getComments.body.comments[0].body, "Verified damping margin against baseline.");
  });

  await t.test(
    "11. Issue source provenance, message cursor pagination, vault cleanup & synthetic fallback flags",
    async () => {
      // Issue source provenance defaults to manual and persists custom fields
      const defaultIssue = db.createSpaceIssue({
        spaceId: pubSpace.id,
        title: "Manual Issue",
        authorId: owner.id,
      });
      assert.equal(defaultIssue.sourceType, "manual");

      const tracedIssue = db.createSpaceIssue({
        spaceId: pubSpace.id,
        title: "Telemetry Anomaly Issue",
        authorId: owner.id,
        sourceType: "telemetry",
        sourceRefId: "run_42",
        sourceUrl: "https://telemetry.example.com/runs/42",
        sourceExcerpt: "Peak voltage > 1.2 pu",
      });
      assert.equal(tracedIssue.sourceType, "telemetry");
      assert.equal(tracedIssue.sourceRefId, "run_42");
      const fetchedIssue = db.getSpaceIssueById(pubSpace.id, tracedIssue.id);
      assert.ok(fetchedIssue);
      assert.equal(fetchedIssue.sourceUrl, "https://telemetry.example.com/runs/42");
      assert.equal(fetchedIssue.sourceExcerpt, "Peak voltage > 1.2 pu");

      // >100 channel messages returns newest 100 and supports before/after cursors
      const msgIds: string[] = [];
      for (let i = 1; i <= 115; i++) {
        const m = db.createSpaceMessage({
          channelId: pubGeneral.id,
          spaceId: pubSpace.id,
          authorId: owner.id,
          content: `msg-${i}`,
        });
        msgIds.push(m.id);
      }
      const latest100 = db.getSpaceMessages(pubGeneral.id, { limit: 100 });
      assert.equal(latest100.length, 100);
      assert.equal(latest100[latest100.length - 1]!.content, "msg-115");

      const beforePage = db.getSpaceMessages(pubGeneral.id, { limit: 5, before: latest100[0]!.id });
      assert.equal(beforePage.length, 5);
      assert.equal(beforePage[beforePage.length - 1]!.content, "msg-15");

      const afterPage = db.getSpaceMessages(pubGeneral.id, { limit: 5, after: beforePage[0]!.id });
      assert.equal(afterPage.length, 5);
      assert.equal(afterPage[0]!.content, "msg-12");

      // Synthetic fallback metadata on ECO analysis
      const diff = db.getSpaceEcoDiff(pubSpace.id, pubEco.id)!;
      assert.equal(typeof diff.isSyntheticFallback, "boolean");
      const sim = db.getSpaceEcoSimulation(pubSpace.id, pubEco.id)!;
      assert.equal(typeof sim.isSyntheticFallback, "boolean");
      const blast = db.getSpaceEcoBlastRadius(pubSpace.id, pubEco.id)!;
      assert.equal(typeof blast.isSyntheticFallback, "boolean");
      const bom = db.getSpaceEcoBom(pubSpace.id, pubEco.id)!;
      assert.equal(typeof bom.isSyntheticFallback, "boolean");

      // Transfer with newSlug + deleteSpace removes git vault and packages dir on disk
      const tempSpace = db.createSpace({
        slug: "temp-vault-old",
        name: "Temp Vault",
        ownerType: "user",
        userId: owner.id,
        creatorUserId: owner.id,
        visibility: "public",
      });
      const oldGitPath = path.join(gitDir, owner.username, "temp-vault-old.git");
      assert.ok(fs.existsSync(oldGitPath));

      const renamed = db.transferSpaceOwnership(tempSpace.id, "user", owner.username, "temp-vault-new");
      const newGitPath = path.join(gitDir, owner.username, "temp-vault-new.git");
      assert.equal(renamed.slug, "temp-vault-new");
      assert.ok(fs.existsSync(newGitPath), "Git vault must relocate when slug changes");
      assert.ok(!fs.existsSync(oldGitPath));

      const pkgDir = path.join(tmpDir, "packages", tempSpace.id);
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, "test.aasx"), "dummy");

      assert.equal(db.deleteSpace(tempSpace.id), true);
      assert.ok(!fs.existsSync(newGitPath), "deleteSpace must remove bare git vault");
      assert.ok(!fs.existsSync(pkgDir), "deleteSpace must remove space packages dir");
    },
  );

  await t.test("12. Safe URL validation (avatarUrl/bannerUrl) & request body validation", async () => {
    // Unsafe schemes rejected with 400 on POST /api/v1/spaces
    for (const badUrl of [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "//evil.example.com/avatar.png",
    ]) {
      await request(app)
        .post("/api/v1/spaces")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({
          slug: "bad-avatar-space",
          name: "Bad Avatar Space",
          avatarUrl: badUrl,
        })
        .expect(400);

      await request(app)
        .post("/api/v1/spaces")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({
          slug: "bad-banner-space",
          name: "Bad Banner Space",
          bannerUrl: badUrl,
        })
        .expect(400);
    }

    // Safe https: and relative '/' paths succeed on POST and PATCH
    const okCreate = await request(app)
      .post("/api/v1/spaces")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        slug: "safe-urls-space",
        name: "Safe URLs Space",
        avatarUrl: "https://cdn.example.com/avatar.png",
        bannerUrl: "/assets/banner.png",
      })
      .expect(201);
    assert.equal(okCreate.body.space.avatar_url, "https://cdn.example.com/avatar.png");
    assert.equal(okCreate.body.space.banner_url, "/assets/banner.png");

    // Unsafe URLs rejected with 400 on PATCH /:namespace/:slug
    await request(app)
      .patch(`/api/v1/spaces/${owner.username}/safe-urls-space`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ avatarUrl: "javascript:void(0)" })
      .expect(400);

    await request(app)
      .patch(`/api/v1/spaces/${owner.username}/safe-urls-space`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ bannerUrl: "//evil.example.com/x.png" })
      .expect(400);

    // Safe update and clearing bannerUrl with empty string -> null
    const okPatch = await request(app)
      .patch(`/api/v1/spaces/${owner.username}/safe-urls-space`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ avatarUrl: "/images/logo.png", bannerUrl: "" })
      .expect(200);
    assert.equal(okPatch.body.space.avatar_url, "/images/logo.png");
    assert.equal(okPatch.body.space.banner_url, null);

    // Typed route body validation rejects invalid payloads with 400
    await request(app)
      .post(`/api/v1/spaces/${owner.username}/${pubSpace.slug}/issues`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ title: 12345 })
      .expect(400);
  });

  await t.test("13. Unconditional rejection of private/internal Space creation & update across all modes", async () => {
    const prevAllowPrivate = process.env["ALLOW_PRIVATE_SPACES"];
    const prevEdition = process.env["MSX_EDITION"];
    const expectedErr = "Private and internal spaces are not supported; all spaces are open-read within the instance.";

    try {
      const modes: Array<{ allowPrivate?: string; edition?: string }> = [
        {},
        { allowPrivate: "true" },
        { allowPrivate: "false" },
        { edition: "fe" },
        { allowPrivate: "true", edition: "ee" },
      ];

      for (const mode of modes) {
        if (mode.allowPrivate !== undefined) process.env["ALLOW_PRIVATE_SPACES"] = mode.allowPrivate;
        else delete process.env["ALLOW_PRIVATE_SPACES"];
        if (mode.edition !== undefined) process.env["MSX_EDITION"] = mode.edition;
        else delete process.env["MSX_EDITION"];

        for (const vis of ["private", "internal"] as const) {
          const postRes = await request(app)
            .post("/api/v1/spaces")
            .set("Authorization", `Bearer ${ownerToken}`)
            .send({ slug: `rejected-${vis}`, name: `Rejected ${vis}`, visibility: vis })
            .expect(400);
          assert.match(
            String(postRes.body.error),
            /Validation failed: 'visibility' must be one of: "public", "unlisted"|Private and internal spaces are not supported/,
          );

          const patchRes = await request(app)
            .patch(`/api/v1/spaces/${owner.username}/${pubSpace.slug}`)
            .set("Authorization", `Bearer ${ownerToken}`)
            .send({ visibility: vis })
            .expect(400);
          assert.equal(patchRes.body.error, expectedErr);

          const putRes = await request(app)
            .put(`/api/v1/spaces/${owner.username}/${pubSpace.slug}`)
            .set("Authorization", `Bearer ${ownerToken}`)
            .send({ visibility: vis })
            .expect(400);
          assert.equal(putRes.body.error, expectedErr);
        }
      }

      delete process.env["ALLOW_PRIVATE_SPACES"];
      delete process.env["MSX_EDITION"];

      // Only public and unlisted visibilities are accepted
      const unlistedRes = await request(app)
        .post("/api/v1/spaces")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ slug: "open-unlisted", name: "Open Unlisted", visibility: "unlisted" })
        .expect(201);
      assert.equal(unlistedRes.body.space.visibility, "unlisted");

      const patchPublicRes = await request(app)
        .patch(`/api/v1/spaces/${owner.username}/open-unlisted`)
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ visibility: "public" })
        .expect(200);
      assert.equal(patchPublicRes.body.space.visibility, "public");
    } finally {
      if (prevAllowPrivate !== undefined) process.env["ALLOW_PRIVATE_SPACES"] = prevAllowPrivate;
      else delete process.env["ALLOW_PRIVATE_SPACES"];
      if (prevEdition !== undefined) process.env["MSX_EDITION"] = prevEdition;
      else delete process.env["MSX_EDITION"];
    }
  });

  await t.test("14. 21 CFR Part 11 mandatory password & Ed25519 signature verification on ECO review", async () => {
    const signerPassword = "Part11-Strong-Password!";
    const passwordHash = await bcrypt.hash(signerPassword, 4);
    const signer = db.createUser("part11_signer", "part11@modelscript.org", passwordHash, {
      emailVerified: true,
    });
    const signerToken = signToken(signer);

    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    db.addPublicKeyForUser(signer.id, "part11-ed25519-key", publicKeyPem, "Hardware Token");

    const govSpace = db.createSpace({
      slug: "part11-gov-lab",
      name: "Part 11 Governance Lab",
      ownerType: "user",
      userId: signer.id,
      creatorUserId: signer.id,
      visibility: "public",
    });
    db.updateSpace(govSpace.id, {
      settings: { plmGovernance: { requireEd25519: true } },
    });

    const govEco = db.createSpaceEcoProposal({
      spaceId: govSpace.id,
      title: "Safety Valve Tolerance Update",
      description: "21 CFR Part 11 governed ECO",
      authorId: signer.id,
      sourceBranch: "eco/part11-valve",
      targetBranch: "main",
    });

    const reviewUrl = `/api/v1/spaces/${signer.username}/${govSpace.slug}/ecos/${govEco.id}/review`;

    // Missing password -> 401
    await request(app)
      .post(reviewUrl)
      .set("Authorization", `Bearer ${signerToken}`)
      .send({ decision: "approved", intent: "Approve change" })
      .expect(401);

    // Wrong password -> 401
    await request(app)
      .post(reviewUrl)
      .set("Authorization", `Bearer ${signerToken}`)
      .send({ decision: "approved", password: "wrong-password" })
      .expect(401);

    // Correct password + non-hex signatureHex -> 400
    await request(app)
      .post(reviewUrl)
      .set("Authorization", `Bearer ${signerToken}`)
      .send({ decision: "approved", password: signerPassword, signatureHex: "not-hex!" })
      .expect(400);

    // Correct password + mismatched signatureHex -> 400
    const bogusSig = crypto.randomBytes(64).toString("hex");
    await request(app)
      .post(reviewUrl)
      .set("Authorization", `Bearer ${signerToken}`)
      .send({ decision: "approved", password: signerPassword, signatureHex: bogusSig })
      .expect(400);

    // Correct password + valid Ed25519 signatureHex -> 200
    const payloadToSign = `eco:${govEco.id}:decision:approved`;
    const validSignatureHex = crypto.sign(null, Buffer.from(payloadToSign, "utf8"), privateKey).toString("hex");

    const okReview = await request(app)
      .post(reviewUrl)
      .set("Authorization", `Bearer ${signerToken}`)
      .send({
        decision: "approved",
        password: signerPassword,
        intent: "Verified under 21 CFR Part 11",
        signatureHex: validSignatureHex,
      })
      .expect(200);

    assert.equal(okReview.body.eco.status, "approved");
    assert.equal(okReview.body.eco.approvals[0].signature_hex, validSignatureHex);
  });

  await t.test("15. Offset/limit pagination & OpenAPI documentation for raw files, packages, and sysml2", async () => {
    const pubBase = `/api/v1/spaces/${owner.username}/${pubSpace.slug}`;

    // Seed extra issues and ECOs on pubSpace
    for (let i = 1; i <= 4; i++) {
      db.createSpaceIssue({
        spaceId: pubSpace.id,
        title: `Paged Issue ${i}`,
        authorId: owner.id,
      });
      db.createSpaceEcoProposal({
        spaceId: pubSpace.id,
        title: `Paged ECO ${i}`,
        description: `Paged ECO description ${i}`,
        authorId: owner.id,
        sourceBranch: `eco/paged-${i}`,
        targetBranch: "main",
      });
    }

    // Issues pagination (preserves all when omitted)
    const allIssues = await request(app).get(`${pubBase}/issues`).expect(200);
    assert.ok(allIssues.body.issues.length >= 5);
    const pagedIssues = await request(app).get(`${pubBase}/issues?offset=1&limit=2`).expect(200);
    assert.equal(pagedIssues.body.issues.length, 2);
    assert.equal(pagedIssues.body.issues[0].id, allIssues.body.issues[1].id);
    assert.equal(pagedIssues.body.issues[1].id, allIssues.body.issues[2].id);

    // ECOs pagination
    const allEcos = await request(app).get(`${pubBase}/ecos`).expect(200);
    assert.ok(allEcos.body.ecos.length >= 5);
    const pagedEcos = await request(app).get(`${pubBase}/ecos?offset=1&limit=2`).expect(200);
    assert.equal(pagedEcos.body.ecos.length, 2);
    assert.equal(pagedEcos.body.ecos[0].id, allEcos.body.ecos[1].id);
    assert.equal(pagedEcos.body.ecos[1].id, allEcos.body.ecos[2].id);

    // Members pagination
    const allMembers = await request(app).get(`${pubBase}/members`).expect(200);
    assert.ok(allMembers.body.members.length >= 4);
    const pagedMembers = await request(app).get(`${pubBase}/members?offset=1&limit=2`).expect(200);
    assert.equal(pagedMembers.body.members.length, 2);
    assert.equal(pagedMembers.body.members[0].user_id, allMembers.body.members[1].user_id);

    // GET /api/v1/spaces offset/limit after visibility filtering
    const allVisibleSpaces = await request(app).get("/api/v1/spaces").expect(200);
    assert.ok(allVisibleSpaces.body.spaces.length >= 3);
    const pagedSpaces = await request(app).get("/api/v1/spaces?offset=1&limit=2").expect(200);
    assert.equal(pagedSpaces.body.spaces.length, 2);
    assert.equal(pagedSpaces.body.spaces[0].id, allVisibleSpaces.body.spaces[1].id);
    assert.equal(pagedSpaces.body.spaces[1].id, allVisibleSpaces.body.spaces[2].id);

    // Clamping / non-finite values do not error
    const clampedSpaces = await request(app).get("/api/v1/spaces?offset=-3&limit=abc").expect(200);
    assert.ok(Array.isArray(clampedSpaces.body.spaces));

    // OpenAPI documentation includes files/raw, packages/{filename}, and sysml2
    app.use("/api/v1", openapiRouter(app));
    const openapiRes = await request(app).get("/api/v1/openapi.json").expect(200);
    const paths = openapiRes.body.paths as Record<string, Record<string, unknown>>;
    assert.ok(paths["/api/v1/spaces/{namespace}/{slug}/files/raw"]?.["get"]);
    assert.ok(paths["/api/v1/spaces/{namespace}/{slug}/packages/{filename}"]?.["get"]);
    assert.ok(paths["/api/v1/spaces/{namespace}/{slug}/sysml2"]?.["get"]);
  });
});
