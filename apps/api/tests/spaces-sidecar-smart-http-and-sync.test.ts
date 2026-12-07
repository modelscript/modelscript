// SPDX-License-Identifier: AGPL-3.0-or-later

import bcrypt from "bcryptjs";
import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { gitServerRouter } from "../src/routes/git-server.js";
import { qaRouter } from "../src/routes/qa.js";
import { spacesRouter } from "../src/routes/spaces.js";
import { wikiRouter } from "../src/routes/wiki.js";
import { readSpaceGitFileAtRef } from "../src/services/spaces/space-git-vault.js";
import { commitWikiProposalToSpaceBranch, indexBareRepoWikiFiles } from "../src/services/wiki-git-sync.js";
import { indexWikiArticle } from "../src/services/wiki-transclusion.js";
import { gitSubprocessEnv } from "../src/util/git-hardening.js";

function runGitAsync(cwd: string, args: string[]): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const proc = spawn("git", args, {
      cwd,
      env: {
        PATH: process.env["PATH"] || "/usr/bin:/bin",
        HOME: os.tmpdir(),
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    let out = "";
    proc.stdout.on("data", (d) => (out += d));
    proc.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => proc.kill("SIGKILL"), 30_000);
    proc.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, out });
    });
  });
}

test("Sidecar .space.git Smart HTTP RBAC, Upstream Sync & Wiki/QA Sidecar Routing", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-sidecar-http-sync-"));
  const prevGitReposDir = process.env["GIT_REPOS_DIR"];
  const gitReposDir = path.join(tmpDir, "git-repos");
  fs.mkdirSync(gitReposDir, { recursive: true });
  process.env["GIT_REPOS_DIR"] = gitReposDir;

  const db = new LibraryDatabase(path.join(tmpDir, "db"));
  setAuthDatabase(db);

  const ownerPw = "OwnerSecret123!";
  const contribPw = "ContribSecret123!";
  const viewerPw = "ViewerSecret123!";
  const outsiderPw = "OutsiderSecret123!";

  const owner = db.createUser("owner_eng", "owner@modelscript.org", bcrypt.hashSync(ownerPw, 8), {
    emailVerified: true,
  });
  const contrib = db.createUser("contrib_eng", "contrib@modelscript.org", bcrypt.hashSync(contribPw, 8), {
    emailVerified: true,
  });
  const viewer = db.createUser("viewer_eng", "viewer@modelscript.org", bcrypt.hashSync(viewerPw, 8), {
    emailVerified: true,
  });
  const outsider = db.createUser("outsider_eng", "outsider@modelscript.org", bcrypt.hashSync(outsiderPw, 8), {
    emailVerified: true,
  });

  const ownerToken = jwt.sign(
    { id: owner.id, username: owner.username, email: owner.email, role: "user", accountType: "user" },
    JWT_SECRET,
  );
  const contribToken = jwt.sign(
    { id: contrib.id, username: contrib.username, email: contrib.email, role: "user", accountType: "user" },
    JWT_SECRET,
  );

  const basicHeader = (username: string, password: string): string =>
    "Basic " + Buffer.from(`${username}:${password}`).toString("base64");

  const space = db.createSpace({
    ownerType: "user",
    creatorUserId: owner.id,
    slug: "propulsion-twin",
    name: "Propulsion Digital Twin",
    domainPreset: "aerospace_cad",
    visibility: "public",
    defaultBranch: "main",
  });
  db.upsertSpaceMember(space.id, contrib.id, "contributor");
  db.upsertSpaceMember(space.id, viewer.id, "viewer");

  // Save a Living Doc into the sidecar meta vault
  db.upsertSpacePage({
    spaceId: space.id,
    slug: "nozzle-thermal",
    title: "Nozzle Thermal Margin",
    contentMarkdown: "# Nozzle Thermal Margin\n\nPeak throat temperature: `1420 K`.\n",
    authorUserId: owner.id,
  });

  const app = express();
  app.use(express.json());
  app.use("/git", gitServerRouter(db, { reposDir: gitReposDir }));
  app.use("/api/v1/spaces", spacesRouter(db));
  app.use("/api/v1/wiki", wikiRouter(db));
  app.use("/api/v1/qa", qaRouter(db));

  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;

  t.after(() => {
    server.closeAllConnections?.();
    server.close();
    if (prevGitReposDir === undefined) {
      delete process.env["GIT_REPOS_DIR"];
    } else {
      process.env["GIT_REPOS_DIR"] = prevGitReposDir;
    }
    try {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  await t.test("1. .space.git Smart HTTP enforces writer/admin RBAC on both clone and push", async () => {
    const infoRefsUpload = "/git/owner_eng/propulsion-twin.space.git/info/refs?service=git-upload-pack";
    const infoRefsReceive = "/git/owner_eng/propulsion-twin.space.git/info/refs?service=git-receive-pack";

    // Anonymous callers must be rejected with 401 even though the Space is public
    const anonRes = await request(app).get(infoRefsUpload).expect(401);
    assert.ok(anonRes.headers["www-authenticate"]?.includes("Basic"));

    await request(app).post("/git/owner_eng/propulsion-twin.space.git/git-upload-pack").expect(401);
    await request(app).get(infoRefsReceive).expect(401);
    await request(app).post("/git/owner_eng/propulsion-twin.space.git/git-receive-pack").expect(401);

    // Non-member outsider and Space viewer must be rejected with 403
    await request(app).get(infoRefsUpload).set("Authorization", basicHeader(outsider.username, outsiderPw)).expect(403);

    await request(app).get(infoRefsUpload).set("Authorization", basicHeader(viewer.username, viewerPw)).expect(403);

    await request(app)
      .post("/git/owner_eng/propulsion-twin.space.git/git-upload-pack")
      .set("Authorization", basicHeader(viewer.username, viewerPw))
      .expect(403);

    await request(app).get(infoRefsReceive).set("Authorization", basicHeader(viewer.username, viewerPw)).expect(403);

    // Space contributor (writer) and Space owner succeed with 200
    const contribUploadRes = await request(app)
      .get(infoRefsUpload)
      .set("Authorization", basicHeader(contrib.username, contribPw))
      .expect(200);
    assert.equal(contribUploadRes.headers["content-type"], "application/x-git-upload-pack-advertisement");
    assert.ok(contribUploadRes.text.includes("# service=git-upload-pack"));

    const ownerUploadRes = await request(app)
      .get(infoRefsUpload)
      .set("Authorization", basicHeader(owner.username, ownerPw))
      .expect(200);
    assert.ok(ownerUploadRes.text.includes("# service=git-upload-pack"));

    const contribReceiveRes = await request(app)
      .get(infoRefsReceive)
      .set("Authorization", basicHeader(contrib.username, contribPw))
      .expect(200);
    assert.equal(contribReceiveRes.headers["content-type"], "application/x-git-receive-pack-advertisement");
    assert.ok(contribReceiveRes.text.includes("# service=git-receive-pack"));

    // End-to-end real git clone + push by contributor to .space.git
    const sidecarCloneDir = path.join(tmpDir, "sidecar-clone");
    const sidecarRemote = `http://${contrib.username}:${encodeURIComponent(contribPw)}@127.0.0.1:${port}/git/owner_eng/propulsion-twin.space.git`;
    const cloneRes = await runGitAsync(tmpDir, ["clone", sidecarRemote, sidecarCloneDir]);
    assert.equal(cloneRes.status, 0, `git clone failed: ${cloneRes.out}`);
    assert.ok(fs.existsSync(path.join(sidecarCloneDir, "docs", "nozzle-thermal.md")));

    await runGitAsync(sidecarCloneDir, ["config", "user.name", "Contrib Engineer"]);
    await runGitAsync(sidecarCloneDir, ["config", "user.email", "contrib@modelscript.org"]);
    fs.mkdirSync(path.join(sidecarCloneDir, "rlvr"), { recursive: true });
    fs.writeFileSync(
      path.join(sidecarCloneDir, "rlvr", "hidden-rubric.json"),
      JSON.stringify({ secretThreshold: 1450 }),
      "utf8",
    );
    await runGitAsync(sidecarCloneDir, ["add", "."]);
    await runGitAsync(sidecarCloneDir, ["commit", "-m", "rlvr: add hidden harness rubric"]);
    const pushRes = await runGitAsync(sidecarCloneDir, ["push", "origin", "main"]);
    assert.equal(pushRes.status, 0, `git push to .space.git failed: ${pushRes.out}`);

    // Sidecar push must NOT create a public linked_repos entry
    assert.equal(db.getLinkedRepoById("owner_eng/propulsion-twin.space"), undefined);
  });

  await t.test(
    "2. import-repo persists upstreamUrl & sync-upstream fetches new commits while preserving sidecar",
    async () => {
      const extWorkDir = path.join(tmpDir, "external-upstream-src");
      fs.mkdirSync(path.join(extWorkDir, "models"), { recursive: true });
      const env = {
        ...gitSubprocessEnv(),
        GIT_AUTHOR_NAME: "External Author",
        GIT_AUTHOR_EMAIL: "ext@example.com",
        GIT_COMMITTER_NAME: "External Author",
        GIT_COMMITTER_EMAIL: "ext@example.com",
      };
      execFileSync("git", ["init", "-b", "trunk", extWorkDir], { env, stdio: "ignore" });
      const v1Model = "model ImportedTurbine\n  parameter Real P = 5000.0;\nend ImportedTurbine;\n";
      fs.writeFileSync(path.join(extWorkDir, "models", "ImportedTurbine.mo"), v1Model, "utf8");
      execFileSync("git", ["-C", extWorkDir, "add", "."], { env, stdio: "ignore" });
      execFileSync("git", ["-C", extWorkDir, "commit", "-m", "feat: v1 turbine"], { env, stdio: "ignore" });
      const v1Sha = execFileSync("git", ["-C", extWorkDir, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim();

      // Sync before import fails with 400 because no upstreamUrl exists yet
      await request(app)
        .post("/api/v1/spaces/owner_eng/propulsion-twin/sync-upstream")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({})
        .expect(400);

      const upstreamFileUrl = pathToFileURL(extWorkDir).href;
      const importRes = await request(app)
        .post("/api/v1/spaces/owner_eng/propulsion-twin/import-repo")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ sourceUrl: upstreamFileUrl })
        .expect(200);

      assert.equal(importRes.body.headCommitSha, v1Sha);
      assert.equal(importRes.body.defaultBranch, "trunk");
      assert.equal(importRes.body.sidecarPreserved, true);

      const afterImport = db.getSpaceById(space.id)!;
      assert.equal((afterImport.settings as Record<string, unknown>)["upstreamUrl"], upstreamFileUrl);
      assert.ok(typeof (afterImport.settings as Record<string, unknown>)["lastSyncedAt"] === "string");

      // Create a second commit upstream
      const v2Model = "model ImportedTurbine\n  parameter Real P = 7500.0;\nend ImportedTurbine;\n";
      fs.writeFileSync(path.join(extWorkDir, "models", "ImportedTurbine.mo"), v2Model, "utf8");
      fs.writeFileSync(
        path.join(extWorkDir, "models", "NozzleStage.mo"),
        "model NozzleStage\nend NozzleStage;\n",
        "utf8",
      );
      execFileSync("git", ["-C", extWorkDir, "add", "."], { env, stdio: "ignore" });
      execFileSync("git", ["-C", extWorkDir, "commit", "-m", "feat: v2 turbine and nozzle stage"], {
        env,
        stdio: "ignore",
      });
      const v2Sha = execFileSync("git", ["-C", extWorkDir, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim();
      assert.notEqual(v2Sha, v1Sha);

      // Non-admin contributor cannot trigger sync-upstream
      await request(app)
        .post("/api/v1/spaces/owner_eng/propulsion-twin/sync-upstream")
        .set("Authorization", `Bearer ${contribToken}`)
        .send({})
        .expect(403);

      // Unsafe SSRF URL is rejected
      await request(app)
        .post("/api/v1/spaces/owner_eng/propulsion-twin/sync-upstream")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ sourceUrl: "https://127.0.0.1/evil.git" })
        .expect(400);

      // Owner syncs using persisted upstreamUrl (empty body)
      const syncRes = await request(app)
        .post("/api/v1/spaces/owner_eng/propulsion-twin/sync-upstream")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({})
        .expect(200);

      assert.equal(syncRes.body.success, true);
      assert.equal(syncRes.body.defaultBranch, "trunk");
      assert.equal(syncRes.body.headCommitSha, v2Sha);
      assert.equal(syncRes.body.sidecarPreserved, true);
      assert.ok(typeof syncRes.body.lastSyncedAt === "string");

      // Primary vault reflects v2 commits
      const rawUpdated = await request(app)
        .get("/api/v1/spaces/owner_eng/propulsion-twin/files/raw?path=models/ImportedTurbine.mo")
        .expect(200);
      assert.equal(rawUpdated.text, v2Model);

      // Sidecar Living Doc and hidden RLVR rubric remain completely preserved
      assert.equal(
        readSpaceGitFileAtRef({
          repoPath: space.meta_git_repo_path!,
          ref: "main",
          filePath: "docs/nozzle-thermal.md",
        }),
        "# Nozzle Thermal Margin\n\nPeak throat temperature: `1420 K`.\n",
      );
      assert.ok(
        readSpaceGitFileAtRef({
          repoPath: space.meta_git_repo_path!,
          ref: "main",
          filePath: "rlvr/hidden-rubric.json",
        })?.includes("1450"),
      );
    },
  );

  await t.test("3. wiki-git-sync matches Space via meta_git_repo_path & wiki/qa commit to sidecar", async () => {
    const metaRepoPath = space.meta_git_repo_path!;
    const wikiMd = [
      "---",
      "title: Sidecar Propulsion Guide",
      "domain: aerospace",
      "tier: compiled",
      "---",
      "# Sidecar Propulsion Guide",
      "",
      "Regenerative cooling channels prevent throat melting.",
    ].join("\n");

    commitWikiProposalToSpaceBranch({
      repoPath: metaRepoPath,
      baseBranch: "main",
      branchName: "main",
      filePath: "wiki/sidecar-propulsion.md",
      content: wikiMd,
      authorName: "Owner Engineer",
      authorEmail: "owner@modelscript.org",
      commitMessage: "docs(wiki): add sidecar propulsion guide",
    });

    commitWikiProposalToSpaceBranch({
      repoPath: metaRepoPath,
      baseBranch: "main",
      branchName: "main",
      filePath: "sft/qa-sidecar-001.qa.json",
      content: JSON.stringify({
        id: "qa-sidecar-001",
        wikiSlug: "owner_eng/sidecar-propulsion",
        domain: "aerospace",
        dialect: "modelica",
        split: "sft",
        title: "How to size regenerative cooling channels?",
        bodyMd: "Compute convective heat flux at throat.",
      }),
      authorName: "Owner Engineer",
      authorEmail: "owner@modelscript.org",
      commitMessage: "sft: add sidecar qa artifact",
    });

    // Pass mismatched namespace/project so only s.meta_git_repo_path SQL match can resolve the Space
    const indexed = indexBareRepoWikiFiles(db, metaRepoPath, "unrelated_ns", "unrelated_slug");
    assert.equal(indexed.indexedArticles, 1);
    assert.equal(indexed.indexedQa, 1);

    const articleRow = db.db
      .prepare(`SELECT space_id, space_namespace, space_slug FROM wiki_articles WHERE slug = ?`)
      .get("unrelated_ns/sidecar-propulsion") as
      { space_id: string | null; space_namespace: string | null; space_slug: string | null } | undefined;
    assert.ok(articleRow);
    assert.equal(articleRow.space_id, space.id);
    assert.equal(articleRow.space_namespace, "owner_eng");
    assert.equal(articleRow.space_slug, "propulsion-twin");

    const qaRow = db.db.prepare(`SELECT space_id FROM qa_threads WHERE id = ?`).get("qa-sidecar-001") as
      { space_id: string | null } | undefined;
    assert.ok(qaRow);
    assert.equal(qaRow.space_id, space.id);

    // Wiki propose-edit commits doc branch to meta_git_repo_path when docsStorage !== "primary"
    indexWikiArticle(db, {
      slug: "aerospace/nozzle-cooling",
      spaceId: space.id,
      spaceNamespace: space.owner_namespace,
      spaceSlug: space.slug,
      filePath: "docs/nozzle-cooling.md",
      domain: "aerospace",
      title: "Nozzle Cooling",
      split: "pretrain",
      citations: ["doi:10.1000/nozzle-cooling"],
      bodyMd: "# Nozzle Cooling\n\nCoolant flow absorbs heat flux across the copper liner.",
    });

    const proposeRes = await request(app)
      .post("/api/v1/wiki/propose-edit")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        targetSlug: "aerospace/nozzle-cooling",
        title: "Update nozzle cooling conductivity",
        bodyMd: [
          "# Nozzle Cooling",
          "",
          "Copper-chromium-zirconium wall conductivity governs steady-state wall temperature.",
          "",
          "```modelica",
          "model CoolingWall",
          "  parameter Real k = 320.0;",
          "  Real q;",
          "equation",
          "  q = k * 12.0;",
          "end CoolingWall;",
          "```",
          "",
          "[[cite:doi:10.1000/nozzle-cooling]]",
        ].join("\n"),
      })
      .expect(201);

    const proposedBranch = proposeRes.body.branchName as string;
    assert.ok(
      readSpaceGitFileAtRef({
        repoPath: metaRepoPath,
        ref: `refs/heads/${proposedBranch}`,
        filePath: "docs/nozzle-cooling.md",
      })?.includes("Copper-chromium-zirconium"),
      "Wiki propose-edit should commit doc branch to sidecar meta_git_repo_path",
    );

    // QA graduation commits sft/* artifacts to meta_git_repo_path when docsStorage !== "primary"
    const qaCreateRes = await request(app)
      .post("/api/v1/qa")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        title: "Modelica nozzle choked flow boundary",
        bodyMd: "How to prevent division by zero at sonic throat?",
        domain: "aerospace",
        dialect: "modelica",
        spaceId: space.id,
        mreCode: "model ChokedNozzle\n  Real p;\nequation\n  p = 101325.0;\nend ChokedNozzle;",
      })
      .expect(201);
    const createdQaId = qaCreateRes.body.thread.id as string;

    const gradRes = await request(app)
      .post(`/api/v1/qa/${createdQaId}/graduate`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ spaceId: space.id })
      .expect(200);

    assert.match(gradRes.body.commitSha, /^[a-f0-9]{40}$/);
    assert.ok(
      readSpaceGitFileAtRef({
        repoPath: metaRepoPath,
        ref: gradRes.body.commitSha,
        filePath: `sft/${createdQaId}.qa.json`,
      })?.includes("Modelica nozzle choked flow boundary"),
      "QA graduation should commit SFT artifact to sidecar meta_git_repo_path",
    );
    assert.equal(
      readSpaceGitFileAtRef({
        repoPath: space.git_repo_path!,
        ref: "trunk",
        filePath: `sft/${createdQaId}.qa.json`,
      }),
      null,
      "Primary code repo should not receive sidecar SFT graduation artifacts",
    );
  });
});
