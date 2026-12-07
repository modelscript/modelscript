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
import { readSpaceGitFileAtRef } from "../src/services/spaces/space-git-vault.js";

test("Spaces Git-Backed Living Docs, N+1 Query Consolidation & Honest /run Gate Verification", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-spaces-perf-test-"));
  const gitDir = path.join(tmpDir, "git-repos");
  process.env["GIT_REPOS_DIR"] = gitDir;

  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);

  db.db
    .prepare(
      `INSERT OR IGNORE INTO users (id, username, email, password_hash, display_name, account_type)
       VALUES (1, 'lead_eng', 'lead@modelscript.org', 'hash', 'Lead Engineer', 'admin'),
              (2, 'peer_rev', 'peer@modelscript.org', 'hash', 'Peer Reviewer', 'user')`,
    )
    .run();

  const leadToken = jwt.sign(
    {
      id: 1,
      username: "lead_eng",
      email: "lead@modelscript.org",
      role: "admin",
      accountType: "admin",
    },
    JWT_SECRET,
  );

  const app = express();
  app.use(express.json());
  app.use("/api/v1/spaces", spacesRouter(db));

  t.after(() => {
    try {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  const space = db.createSpace({
    ownerType: "user",
    creatorUserId: 1,
    slug: "thermal-twin",
    name: "Thermal Digital Twin",
    tagline: "Git-backed Living Docs and DAE gate checks",
    domainPreset: "systems_general",
    visibility: "public",
    defaultBranch: "main",
  });

  await t.test(
    "1. upsertSpacePage commits docs/<slug>.md to sidecar meta vault by default and primary when opted in",
    () => {
      assert.ok(space.git_repo_path, "Space should have git_repo_path");
      assert.ok(space.meta_git_repo_path, "Space should have meta_git_repo_path");
      assert.ok(fs.existsSync(space.git_repo_path!), "Primary bare Git vault should exist on disk");
      assert.ok(fs.existsSync(space.meta_git_repo_path!), "Sidecar meta bare Git vault should exist on disk");

      const v1Content = "# Thermal Control Architecture\n\nNominal coolant flow: `4.2 kg/s`.\n";
      const pageV1 = db.upsertSpacePage({
        spaceId: space.id,
        slug: "Thermal-Control",
        title: "Thermal Control Architecture",
        summary: "Coolant loop baseline",
        contentMarkdown: v1Content,
        authorUserId: 1,
      });

      assert.equal(pageV1.slug, "thermal-control");
      assert.equal(pageV1.path_in_git, "docs/thermal-control.md");
      assert.match(pageV1.last_commit_sha ?? "", /^[a-f0-9]{40}$/, "Expected real 40-char Git commit SHA");

      const metaContentV1 = readSpaceGitFileAtRef({
        repoPath: space.meta_git_repo_path!,
        ref: space.default_branch,
        filePath: "docs/thermal-control.md",
      });
      assert.equal(metaContentV1, v1Content);
      assert.equal(
        readSpaceGitFileAtRef({
          repoPath: space.git_repo_path!,
          ref: space.default_branch,
          filePath: "docs/thermal-control.md",
        }),
        null,
        "Default sidecar docsStorage must leave primary git_repo_path untouched",
      );

      // Update the same Living Doc and verify a new Git commit is created in sidecar meta vault
      const v2Content = "# Thermal Control Architecture\n\nUpdated coolant flow: `5.0 kg/s`.\n";
      const pageV2 = db.upsertSpacePage({
        spaceId: space.id,
        slug: "thermal-control",
        title: "Thermal Control Architecture v2",
        contentMarkdown: v2Content,
        authorUserId: 1,
      });

      assert.match(pageV2.last_commit_sha ?? "", /^[a-f0-9]{40}$/, "Expected real 40-char Git commit SHA on update");
      assert.notEqual(pageV2.last_commit_sha, pageV1.last_commit_sha, "Update should produce a new Git commit SHA");

      const metaContentV2 = readSpaceGitFileAtRef({
        repoPath: space.meta_git_repo_path!,
        ref: space.default_branch,
        filePath: "docs/thermal-control.md",
      });
      assert.equal(metaContentV2, v2Content);
      assert.equal(
        readSpaceGitFileAtRef({
          repoPath: space.git_repo_path!,
          ref: space.default_branch,
          filePath: "docs/thermal-control.md",
        }),
        null,
        "Primary git_repo_path should remain untouched on Living Doc update",
      );

      // Opt-in docsStorage: "primary" commits docs/<slug>.md to primary git_repo_path
      const primaryDocsSpace = db.createSpace({
        ownerType: "user",
        creatorUserId: 1,
        slug: "primary-docs-twin",
        name: "Primary Docs Twin",
        domainPreset: "systems_general",
        visibility: "public",
        defaultBranch: "main",
      });
      db.updateSpace(primaryDocsSpace.id, {
        settings: { ...primaryDocsSpace.settings, docsStorage: "primary" },
      });
      const primaryContent = "# Primary Repo Doc\n\nStored directly in code repository.\n";
      const primaryPage = db.upsertSpacePage({
        spaceId: primaryDocsSpace.id,
        slug: "primary-arch",
        title: "Primary Repo Doc",
        contentMarkdown: primaryContent,
        authorUserId: 1,
      });
      assert.match(
        primaryPage.last_commit_sha ?? "",
        /^[a-f0-9]{40}$/,
        "Expected 40-char Git commit SHA for primary docs",
      );
      assert.equal(
        readSpaceGitFileAtRef({
          repoPath: primaryDocsSpace.git_repo_path!,
          ref: primaryDocsSpace.default_branch,
          filePath: "docs/primary-arch.md",
        }),
        primaryContent,
      );
      assert.equal(
        readSpaceGitFileAtRef({
          repoPath: primaryDocsSpace.meta_git_repo_path!,
          ref: primaryDocsSpace.default_branch,
          filePath: "docs/primary-arch.md",
        }),
        null,
      );

      // Graceful SHA-256 fallback if bare vault does not exist on disk
      const noGitSpace = db.createSpace({
        ownerType: "user",
        creatorUserId: 1,
        slug: "no-git-fallback",
        name: "No Git Fallback",
        domainPreset: "systems_general",
        visibility: "public",
      });
      fs.rmSync(noGitSpace.git_repo_path!, { recursive: true, force: true });
      fs.rmSync(noGitSpace.meta_git_repo_path!, { recursive: true, force: true });

      const fallbackPage = db.upsertSpacePage({
        spaceId: noGitSpace.id,
        slug: "fallback-doc",
        title: "Fallback Doc",
        contentMarkdown: "# Fallback\n",
        authorUserId: 1,
      });
      assert.match(fallbackPage.last_commit_sha ?? "", /^[a-f0-9]{64}$/, "Expected SHA-256 fallback when repo missing");
    },
  );

  await t.test("2. getSpaceChannels and getUserChatSidebarTree compute accurate unreadCount in O(S) queries", () => {
    // Without viewerUserId, unread_count defaults to 0
    const anonChannels = db.getSpaceChannels(space.id);
    assert.ok(anonChannels.length >= 2);
    for (const ch of anonChannels) {
      assert.equal(ch.unread_count, 0);
      assert.equal(ch.unread_mentions_count, 0);
    }

    const general = anonChannels.find((c) => c.slug === "general")!;
    assert.ok(general);

    // Peer reviewer (user 2) has no read state yet, so welcome message in #general is unread
    const beforeRead = db.getSpaceChannels(space.id, 2);
    const generalBefore = beforeRead.find((c) => c.id === general.id)!;
    assert.equal(generalBefore.unread_count, 1);

    // Mark channel read for user 2, then backdate last_read_at by 10s so subsequent same-second writes are strictly newer
    const msgs = db.getSpaceMessages(general.id);
    db.markSpaceChannelRead(general.id, 2, msgs[msgs.length - 1]?.id);

    const afterMarkRead = db.getSpaceChannels(space.id, 2);
    assert.equal(afterMarkRead.find((c) => c.id === general.id)!.unread_count, 0);

    // Backdate existing messages (-20s) and last_read_at (-10s) so newly posted messages at 'now' are strictly newer
    db.db
      .prepare(`UPDATE space_messages SET created_at = datetime('now', '-20 seconds') WHERE channel_id = ?`)
      .run(general.id);
    db.db
      .prepare(
        `UPDATE space_channel_reads SET last_read_at = datetime('now', '-10 seconds') WHERE channel_id = ? AND user_id = ?`,
      )
      .run(general.id, 2);

    // User 1 posts two new messages
    db.createSpaceMessage({
      channelId: general.id,
      spaceId: space.id,
      authorId: 1,
      content: "Updated heat exchanger boundary conditions.",
    });
    db.createSpaceMessage({
      channelId: general.id,
      spaceId: space.id,
      authorId: 1,
      content: "Please review transient settling time.",
    });

    const afterNewMessages = db.getSpaceChannels(space.id, 2);
    assert.equal(afterNewMessages.find((c) => c.id === general.id)!.unread_count, 2);

    // Add user 2 as a space member and verify sidebar tree aggregates total_unread accurately
    db.upsertSpaceMember(space.id, 2, "reviewer");
    const sidebar = db.getUserChatSidebarTree(2);
    const spaceNode = sidebar.spaces.find((s) => s.id === space.id);
    assert.ok(spaceNode, "Expected joined space in user chat sidebar tree");
    assert.equal(spaceNode.total_unread, 2);
  });

  await t.test("3. getSpaceEcoProposals returns accurate batched approvals across multiple ECOs", () => {
    const eco2 = db.createSpaceEcoProposal({
      spaceId: space.id,
      title: "Increase Radiator Fin Count",
      description: "Boosts steady-state heat rejection margin by 18%.",
      severity: "major",
      sourceBranch: "eco/radiator-fins",
      targetBranch: "main",
      authorId: 1,
      impactedModels: ["models/Radiator.mo"],
    });
    const eco3 = db.createSpaceEcoProposal({
      spaceId: space.id,
      title: "Lower Pump Minimum RPM",
      description: "Reduces idle acoustic signature.",
      severity: "minor",
      sourceBranch: "eco/pump-rpm",
      targetBranch: "main",
      authorId: 1,
      impactedModels: ["models/Pump.mo"],
    });

    db.reviewSpaceEcoProposal({
      ecoId: eco2.id,
      spaceId: space.id,
      userId: 1,
      decision: "approved",
      role: "owner",
      comment: "Thermal margin verified.",
    });
    db.reviewSpaceEcoProposal({
      ecoId: eco2.id,
      spaceId: space.id,
      userId: 2,
      decision: "approved",
      role: "reviewer",
      comment: "Concur on structural clearance.",
    });
    db.reviewSpaceEcoProposal({
      ecoId: eco3.id,
      spaceId: space.id,
      userId: 2,
      decision: "changes_requested",
      role: "reviewer",
      comment: "Need cavitation check at 600 RPM.",
    });

    const ecos = db.getSpaceEcoProposals(space.id);
    const fetchedEco2 = ecos.find((e) => e.id === eco2.id)!;
    const fetchedEco3 = ecos.find((e) => e.id === eco3.id)!;
    const fetchedEco1 = ecos.find((e) => e.eco_number === 1)!;

    assert.equal(fetchedEco1.approvals.length, 0);
    assert.equal(fetchedEco2.approvals.length, 2);
    assert.deepEqual(fetchedEco2.approvals.map((a) => a.username).sort(), ["lead_eng", "peer_rev"]);
    assert.equal(fetchedEco3.approvals.length, 1);
    assert.equal(fetchedEco3.approvals[0]!.username, "peer_rev");
    assert.equal(fetchedEco3.approvals[0]!.decision, "changes_requested");
  });

  await t.test(
    "4. Chat /run bot runs real Gate 1-4 verification and fails Gate 1 on invalid Modelica syntax",
    async () => {
      // 4a. Valid Modelica snippet passes all 4 gates and reports honest structure
      const validSnippet = [
        "model ThermalNode",
        "  parameter Real C = 120.0;",
        "  Real T(start = 300.0), Q_dot;",
        "equation",
        "  C * der(T) = Q_dot;",
        "  Q_dot = 25.0 - 0.5 * (T - 293.15);",
        "end ThermalNode;",
      ].join("\n");

      const validRes = await request(app)
        .post("/api/v1/spaces/lead_eng/thermal-twin/channels/general/messages")
        .set("Authorization", `Bearer ${leadToken}`)
        .send({
          content: `/run\n\`\`\`modelica\n${validSnippet}\n\`\`\``,
        })
        .expect(201);

      const validBot = validRes.body.botReply;
      assert.ok(validBot, "Expected botReply for valid /run snippet");
      assert.equal(validBot.sender_type, "ci_runner");
      assert.ok(!validBot.content.includes("14.2 ms"), "Should not emit hardcoded 14.2 ms stub");
      assert.ok(!validBot.content.includes("RMSE = 1.4e-5"), "Should not emit hardcoded fake RMSE stub");
      assert.ok(validBot.content.includes("passed=true"));
      assert.ok(validBot.content.includes("unknownsCount=2"));
      assert.ok(validBot.content.includes("equationsCount=2"));
      assert.equal(validBot.embedded_artifacts[0].passed, true);
      assert.equal(validBot.embedded_artifacts[0].unknownsCount, 2);
      assert.equal(validBot.embedded_artifacts[0].equationsCount, 2);
      assert.ok(
        validBot.embedded_artifacts[0].verifierEngine === "wasm_glr" ||
          validBot.embedded_artifacts[0].verifierEngine === "heuristic_fallback",
      );

      // 4b. Invalid Modelica syntax fails Gate 1 and reports diagnostics
      const invalidRes = await request(app)
        .post("/api/v1/spaces/lead_eng/thermal-twin/channels/general/messages")
        .set("Authorization", `Bearer ${leadToken}`)
        .send({
          content: "/run model BrokenModel\n  Real x;\nequation\n  der(x) = ;\nend MismatchedEnd;",
        })
        .expect(201);

      const invalidBot = invalidRes.body.botReply;
      assert.ok(invalidBot, "Expected botReply for invalid /run snippet");
      assert.equal(invalidBot.sender_type, "ci_runner");
      assert.ok(invalidBot.content.includes("passed=false"));
      assert.ok(invalidBot.content.includes("Gate 1 (GLR Syntax) `FAIL`"));
      assert.equal(invalidBot.embedded_artifacts[0].passed, false);
      assert.equal(invalidBot.embedded_artifacts[0].gates.gate1GlrSyntax, false);
      assert.ok(invalidBot.embedded_artifacts[0].diagnostics.length > 0, "Expected Gate 1 diagnostics");
    },
  );
});
