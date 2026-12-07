// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { organizationsRouter } from "../src/routes/organizations.js";
import { spacesRouter } from "../src/routes/spaces.js";
import { readSpaceGitFileAtRef } from "../src/services/spaces/space-git-vault.js";
import { gitSubprocessEnv } from "../src/util/git-hardening.js";

test("Sidecar Meta Git Vault Lifecycle, Living Docs Isolation & External Repo Import", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-sidecar-meta-vault-"));
  const prevGitReposDir = process.env["GIT_REPOS_DIR"];
  const gitDir = path.join(tmpDir, "git-repos");
  process.env["GIT_REPOS_DIR"] = gitDir;

  const db = new LibraryDatabase(path.join(tmpDir, "db"));
  setAuthDatabase(db);

  db.db
    .prepare(
      `INSERT OR IGNORE INTO users (id, username, email, password_hash, display_name, account_type)
       VALUES (1, 'owner_eng', 'owner@modelscript.org', 'hash', 'Owner Engineer', 'user'),
              (2, 'contrib_eng', 'contrib@modelscript.org', 'hash', 'Contributor', 'user'),
              (3, 'outsider', 'outsider@modelscript.org', 'hash', 'Outsider', 'user')`,
    )
    .run();

  const ownerToken = jwt.sign(
    { id: 1, username: "owner_eng", email: "owner@modelscript.org", role: "user", accountType: "user" },
    JWT_SECRET,
  );
  const contribToken = jwt.sign(
    { id: 2, username: "contrib_eng", email: "contrib@modelscript.org", role: "user", accountType: "user" },
    JWT_SECRET,
  );

  const app = express();
  app.use(express.json());
  app.use("/api/v1/organizations", organizationsRouter(db));
  app.use("/api/v1/spaces", spacesRouter(db));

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
      // Ignore cleanup errors
    }
  });

  const space = db.createSpace({
    ownerType: "user",
    creatorUserId: 1,
    slug: "propulsion-twin",
    name: "Propulsion Digital Twin",
    domainPreset: "aerospace_cad",
    visibility: "public",
    defaultBranch: "main",
  });
  db.upsertSpaceMember(space.id, 2, "contributor");

  await t.test("1. Dual-repo initialization provisions both <slug>.git and hardened <slug>.space.git", () => {
    assert.ok(space.git_repo_path, "Primary git_repo_path should be populated");
    assert.ok(space.meta_git_repo_path, "Sidecar meta_git_repo_path should be populated");
    assert.ok(space.git_repo_path!.endsWith(path.join("owner_eng", "propulsion-twin.git")));
    assert.ok(space.meta_git_repo_path!.endsWith(path.join("owner_eng", "propulsion-twin.space.git")));
    assert.ok(fs.existsSync(space.git_repo_path!), "Primary bare vault should exist");
    assert.ok(fs.existsSync(space.meta_git_repo_path!), "Sidecar meta bare vault should exist");

    const cfg = fs.readFileSync(path.join(space.meta_git_repo_path!, "config"), "utf8");
    assert.ok(cfg.includes("bare = true"), "Sidecar repo must be bare");
    assert.ok(
      cfg.includes("denydeletecurrent = true") || cfg.includes("denyDeleteCurrent = true"),
      "Sidecar repo must set receive.denyDeleteCurrent",
    );
    assert.ok(cfg.includes("hooksPath = /dev/null"), "Sidecar repo must disable hooks");

    const env = gitSubprocessEnv();
    const lsTree = execFileSync("git", ["-C", space.meta_git_repo_path!, "ls-tree", "-r", "--name-only", "main"], {
      env,
      encoding: "utf8",
    });
    const entries = new Set(lsTree.trim().split("\n").filter(Boolean));
    for (const expected of ["README.md", "docs/.gitkeep", "rlvr/.gitkeep", "ai/.gitkeep", "plm/.gitkeep"]) {
      assert.ok(entries.has(expected), `Expected initial sidecar file '${expected}'`);
    }
  });

  await t.test("2. Default sidecar Living Docs isolation & ?vault=meta inspection", async () => {
    const docBody = "# Nozzle Thermal Margin\n\nPeak throat temperature: `1420 K`.\n";
    const saveRes = await request(app)
      .post("/api/v1/spaces/owner_eng/propulsion-twin/docs")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        slug: "nozzle-thermal",
        title: "Nozzle Thermal Margin",
        summary: "Thermal budget",
        contentMarkdown: docBody,
      })
      .expect(201);

    assert.match(saveRes.body.page.last_commit_sha, /^[a-f0-9]{40}$/);

    // Committed in sidecar, NOT in primary
    assert.equal(
      readSpaceGitFileAtRef({
        repoPath: space.meta_git_repo_path!,
        ref: "main",
        filePath: "docs/nozzle-thermal.md",
      }),
      docBody,
    );
    assert.equal(
      readSpaceGitFileAtRef({
        repoPath: space.git_repo_path!,
        ref: "main",
        filePath: "docs/nozzle-thermal.md",
      }),
      null,
    );

    // Inspect via ?vault=meta on /tree and /files/raw
    const metaTreeRes = await request(app)
      .get("/api/v1/spaces/owner_eng/propulsion-twin/tree?vault=meta&recursive=true")
      .expect(200);
    const metaPaths = new Set((metaTreeRes.body.tree as Array<{ path: string }>).map((e) => e.path));
    assert.ok(metaPaths.has("docs/nozzle-thermal.md"));
    assert.ok(metaPaths.has("rlvr/.gitkeep"));

    const primaryTreeRes = await request(app)
      .get("/api/v1/spaces/owner_eng/propulsion-twin/tree?recursive=true")
      .expect(200);
    const primaryPaths = new Set((primaryTreeRes.body.tree as Array<{ path: string }>).map((e) => e.path));
    assert.ok(!primaryPaths.has("docs/nozzle-thermal.md"), "Primary /tree should not contain sidecar Living Doc");

    const metaRawRes = await request(app)
      .get("/api/v1/spaces/owner_eng/propulsion-twin/files/raw?vault=meta&path=docs/nozzle-thermal.md")
      .expect(200);
    assert.equal(metaRawRes.text, docBody);

    await request(app)
      .get("/api/v1/spaces/owner_eng/propulsion-twin/files/raw?path=docs/nozzle-thermal.md")
      .expect(404);
  });

  await t.test(
    "3. Legacy Space without meta_git_repo_path lazily initializes sidecar on upsertSpacePage and handles ?vault=meta cleanly",
    async () => {
      const legacy = db.createSpace({
        ownerType: "user",
        creatorUserId: 1,
        slug: "legacy-space",
        name: "Legacy Space",
        domainPreset: "systems_general",
        visibility: "public",
      });
      const origMetaPath = legacy.meta_git_repo_path!;
      db.db.prepare(`UPDATE spaces SET meta_git_repo_path = NULL WHERE id = ?`).run(legacy.id);
      fs.rmSync(origMetaPath, { recursive: true, force: true });

      const missingTreeRes = await request(app)
        .get("/api/v1/spaces/owner_eng/legacy-space/tree?vault=meta")
        .expect(200);
      assert.equal(missingTreeRes.body.empty, true);
      assert.deepEqual(missingTreeRes.body.tree, []);

      await request(app).get("/api/v1/spaces/owner_eng/legacy-space/files/raw?vault=meta&path=README.md").expect(404);

      // Writing a Living Doc lazily initializes and persists meta_git_repo_path
      const page = db.upsertSpacePage({
        spaceId: legacy.id,
        slug: "legacy-doc",
        title: "Legacy Doc",
        contentMarkdown: "# Legacy Migration\n",
        authorUserId: 1,
      });
      assert.match(page.last_commit_sha ?? "", /^[a-f0-9]{40}$/);

      const refreshed = db.getSpaceById(legacy.id)!;
      assert.ok(refreshed.meta_git_repo_path && fs.existsSync(refreshed.meta_git_repo_path));
      assert.equal(
        readSpaceGitFileAtRef({
          repoPath: refreshed.meta_git_repo_path!,
          ref: "main",
          filePath: "docs/legacy-doc.md",
        }),
        "# Legacy Migration\n",
      );
    },
  );

  await t.test(
    "4. POST /:namespace/:slug/import-repo validates auth & sourceUrl and preserves sidecar vault",
    async () => {
      // Create an external git repository with custom branch 'trunk'
      const extWorkDir = path.join(tmpDir, "external-src");
      fs.mkdirSync(path.join(extWorkDir, "models"), { recursive: true });
      const env = {
        ...gitSubprocessEnv(),
        GIT_AUTHOR_NAME: "External Author",
        GIT_AUTHOR_EMAIL: "ext@example.com",
        GIT_COMMITTER_NAME: "External Author",
        GIT_COMMITTER_EMAIL: "ext@example.com",
      };
      execFileSync("git", ["init", "-b", "trunk", extWorkDir], { env, stdio: "ignore" });
      const importedModel = "model ImportedTurbine\n  parameter Real P = 5000.0;\nend ImportedTurbine;\n";
      fs.writeFileSync(path.join(extWorkDir, "models", "ImportedTurbine.mo"), importedModel, "utf8");
      fs.writeFileSync(path.join(extWorkDir, "README.md"), "# Imported External Repo\n", "utf8");
      execFileSync("git", ["-C", extWorkDir, "add", "."], { env, stdio: "ignore" });
      execFileSync("git", ["-C", extWorkDir, "commit", "-m", "feat: external turbine model"], { env, stdio: "ignore" });
      const expectedHeadSha = execFileSync("git", ["-C", extWorkDir, "rev-parse", "HEAD"], {
        env,
        encoding: "utf8",
      }).trim();

      // Non-admin contributor cannot import
      await request(app)
        .post("/api/v1/spaces/owner_eng/propulsion-twin/import-repo")
        .set("Authorization", `Bearer ${contribToken}`)
        .send({ sourceUrl: pathToFileURL(extWorkDir).href })
        .expect(403);

      // SSRF / unsafe protocol URLs are rejected with 400
      for (const badUrl of [
        "http://example.com/repo.git",
        "https://127.0.0.1/repo.git",
        "https://localhost/repo.git",
        "https://169.254.169.254/latest/meta-data",
        "ext::sh -c touch% /tmp/pwn",
        "ssh://git@github.com/org/repo.git",
        "-u/tmp/evil",
      ]) {
        await request(app)
          .post("/api/v1/spaces/owner_eng/propulsion-twin/import-repo")
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ sourceUrl: badUrl })
          .expect(400);
      }

      // Valid file:// import in test mode succeeds and replaces primary repo while preserving sidecar
      const importRes = await request(app)
        .post("/api/v1/spaces/owner_eng/propulsion-twin/import-repo")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ sourceUrl: pathToFileURL(extWorkDir).href })
        .expect(200);

      assert.equal(importRes.body.success, true);
      assert.equal(importRes.body.defaultBranch, "trunk");
      assert.equal(importRes.body.headCommitSha, expectedHeadSha);
      assert.equal(importRes.body.sidecarPreserved, true);

      const updatedSpace = db.getSpaceById(space.id)!;
      assert.equal(updatedSpace.default_branch, "trunk");

      // Primary vault now serves the imported code
      const primaryFileRes = await request(app)
        .get("/api/v1/spaces/owner_eng/propulsion-twin/files/raw?path=models/ImportedTurbine.mo")
        .expect(200);
      assert.equal(primaryFileRes.text, importedModel);

      // Sidecar vault STILL has our Living Doc untouched!
      const sidecarDocRes = await request(app)
        .get("/api/v1/spaces/owner_eng/propulsion-twin/files/raw?vault=meta&ref=main&path=docs/nozzle-thermal.md")
        .expect(200);
      assert.equal(sidecarDocRes.text, "# Nozzle Thermal Margin\n\nPeak throat temperature: `1420 K`.\n");
    },
  );

  await t.test(
    "5. Ownership transfer relocates both primary and sidecar repos, and deleteSpace removes both",
    async () => {
      await request(app)
        .post("/api/v1/organizations")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({
          slug: "aero-corp",
          name: "Aero Corp",
          description: "Aerospace propulsion division",
        })
        .expect(201);

      const beforeTransfer = db.getSpaceById(space.id)!;
      const oldPrimary = beforeTransfer.git_repo_path!;
      const oldMeta = beforeTransfer.meta_git_repo_path!;

      const transferred = db.transferSpaceOwnership(space.id, "organization", "aero-corp", "propulsion-v2");
      assert.equal(transferred.owner_namespace, "aero-corp");
      assert.equal(transferred.slug, "propulsion-v2");
      assert.ok(transferred.git_repo_path!.endsWith(path.join("aero-corp", "propulsion-v2.git")));
      assert.ok(transferred.meta_git_repo_path!.endsWith(path.join("aero-corp", "propulsion-v2.space.git")));
      assert.ok(!fs.existsSync(oldPrimary), "Old primary repo should be moved");
      assert.ok(!fs.existsSync(oldMeta), "Old sidecar repo should be moved");
      assert.ok(fs.existsSync(transferred.git_repo_path!), "New primary repo should exist");
      assert.ok(fs.existsSync(transferred.meta_git_repo_path!), "New sidecar repo should exist");

      // Sidecar Living Doc remains accessible after transfer
      const movedDocRes = await request(app)
        .get("/api/v1/spaces/aero-corp/propulsion-v2/files/raw?vault=meta&ref=main&path=docs/nozzle-thermal.md")
        .expect(200);
      assert.equal(movedDocRes.text, "# Nozzle Thermal Margin\n\nPeak throat temperature: `1420 K`.\n");

      // deleteSpace removes both primary and sidecar vaults from disk
      const deleted = db.deleteSpace(space.id);
      assert.equal(deleted, true);
      assert.ok(!fs.existsSync(transferred.git_repo_path!), "deleteSpace must remove primary .git vault");
      assert.ok(!fs.existsSync(transferred.meta_git_repo_path!), "deleteSpace must remove sidecar .space.git vault");
    },
  );
});
