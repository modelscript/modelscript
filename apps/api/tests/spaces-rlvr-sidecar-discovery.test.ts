// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { rlvrRouter } from "../src/routes/rlvr.js";
import { discoverSpaceGitEnvironments, type SpaceScopedCardMetadata } from "../src/routes/rlvr/verifiers/discovery.js";
import { commitFilesToBareGitVault } from "../src/services/spaces/space-git-vault.js";
import { gitSubprocessEnv } from "../src/util/git-hardening.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const BUCK_ENV_DIR = path.join(REPO_ROOT, "packages", "examples", "rlvr-buck-controller");

function initBareSidecarRepo(repoPath: string, branch = "main"): void {
  fs.mkdirSync(path.dirname(repoPath), { recursive: true });
  execFileSync("git", ["init", "--bare", `--initial-branch=${branch}`, "--", repoPath], {
    env: gitSubprocessEnv(),
    stdio: "ignore",
    timeout: 10_000,
  });
}

function listBareRepoFiles(repoPath: string, ref = "main"): string[] {
  const out = execFileSync("git", ["-C", repoPath, "ls-tree", "-r", "--name-only", "--", ref], {
    env: gitSubprocessEnv(),
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 10_000,
  });
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

test("RLVR Sidecar Vault Discovery & Hidden-Harness Isolation", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rlvr-sidecar-discovery-test-"));
  const prevGitReposDir = process.env["GIT_REPOS_DIR"];
  process.env["GIT_REPOS_DIR"] = path.join(tmpDir, "git-repos");

  const db = new LibraryDatabase(path.join(tmpDir, "db"));
  setAuthDatabase(db);
  const app = express();
  app.use(express.json());
  app.use(
    "/api/v1/rlvr",
    rlvrRouter({
      database: db.db,
      storageDataDir: path.join(tmpDir, "rlvr-hub"),
    }),
  );

  const owner = db.createUser("sidecar_owner", "sidecar_owner@modelscript.test", "hash_pw", "Sidecar Owner");
  const ownerAuth = `Bearer ${jwt.sign(
    { id: owner.id, username: owner.username, email: owner.email, accountType: owner.account_type },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;

  const space = db.createSpace({
    slug: "buck-twin-sidecar",
    name: "Buck Twin Sidecar",
    tagline: "Space with sidecar RLVR vault",
    description: "Verifies RLVR sidecar vault discovery and hidden-harness isolation",
    ownerType: "user",
    userId: owner.id,
    creatorUserId: owner.id,
    visibility: "public",
    domainPreset: "mechatronics",
  });
  assert.ok(space.git_repo_path, "Expected primary git_repo_path to be initialized");

  const metaRepoPath =
    space.meta_git_repo_path || path.join(tmpDir, "git-repos", owner.username, `${space.slug}.space.git`);
  if (!fs.existsSync(metaRepoPath)) {
    initBareSidecarRepo(metaRepoPath, space.default_branch);
  }
  db.db.prepare("UPDATE spaces SET meta_git_repo_path = ? WHERE id = ?").run(metaRepoPath, space.id);

  // Second space with ONLY meta_git_repo_path (git_repo_path cleared)
  const sidecarOnlySpace = db.createSpace({
    slug: "sidecar-only-twin",
    name: "Sidecar Only Twin",
    tagline: "Space with only sidecar vault",
    description: "Tests SQL query discovery when git_repo_path is null",
    ownerType: "user",
    userId: owner.id,
    creatorUserId: owner.id,
    visibility: "public",
    domainPreset: "mechatronics",
  });
  const sidecarOnlyMetaPath =
    sidecarOnlySpace.meta_git_repo_path ||
    path.join(tmpDir, "git-repos", owner.username, `${sidecarOnlySpace.slug}.space.git`);
  if (!fs.existsSync(sidecarOnlyMetaPath)) {
    initBareSidecarRepo(sidecarOnlyMetaPath, sidecarOnlySpace.default_branch);
  }
  db.db
    .prepare("UPDATE spaces SET git_repo_path = NULL, meta_git_repo_path = ? WHERE id = ?")
    .run(sidecarOnlyMetaPath, sidecarOnlySpace.id);

  t.after(() => {
    if (prevGitReposDir === undefined) {
      delete process.env["GIT_REPOS_DIR"];
    } else {
      process.env["GIT_REPOS_DIR"] = prevGitReposDir;
    }
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  const buckManifestRaw = fs.readFileSync(path.join(BUCK_ENV_DIR, "modelscript.yaml"), "utf-8");
  const buckController = fs.readFileSync(path.join(BUCK_ENV_DIR, "Controller.mo"), "utf-8");
  const buckPlant = fs.readFileSync(path.join(BUCK_ENV_DIR, "PublicPlant.mo"), "utf-8");
  const buckTestbench = fs.readFileSync(path.join(BUCK_ENV_DIR, "PublicTestbench.mo"), "utf-8");
  const buckPrompt = fs.readFileSync(path.join(BUCK_ENV_DIR, "prompt.md"), "utf-8");
  const buckHiddenHarness = fs.readFileSync(path.join(BUCK_ENV_DIR, "harness", "HiddenLoadStepHarness.mo"), "utf-8");
  const goldBuckSource = fs.readFileSync(path.join(BUCK_ENV_DIR, "checks", "gold_pi_ff.mo"), "utf-8");

  await t.test(
    "1. Discovers RLVR card & hydrates workspace/harness from meta_git_repo_path while primary git_repo_path stays clean",
    async () => {
      const sidecarManifest = buckManifestRaw.replace(
        "name: rlvr-buck-controller",
        'name: "@sidecar_owner/sidecar-buck-task"',
      );
      const sidecarCard = {
        isRlvrEnvironment: true,
        name: "@sidecar_owner/sidecar-buck-task",
        version: "1.2.0",
        modality: "code",
        episodeMode: "single-turn",
        procedural: true,
        sealedEval: true,
        ciBadge: "gold-certified",
        passed: true,
        p50Ms: 14,
        p95Ms: 28,
        manifestSha256: "d".repeat(64),
        redactedManifest: {
          name: "@sidecar_owner/sidecar-buck-task",
          version: "1.2.0",
          description: "Sidecar-isolated Buck converter RLVR environment",
          languages: ["modelica"],
          workspace: {
            public: ["Controller.mo", "PublicPlant.mo", "PublicTestbench.mo", "prompt.md"],
            editable: ["Controller.mo"],
            hidden: ["harness/HiddenLoadStepHarness.mo"],
          },
          rlvr: {
            modality: "code",
            episode: {
              mode: "single-turn",
              maxTurns: 4,
              editablePaths: ["Controller.mo"],
              allowedTools: ["simulate", "lint"],
            },
            procedural: {
              prng: "xoshiro256ss",
              publicSeedRange: [0, 100000],
              params: {
                Vin: { dist: "uniform", min: 42, max: 54, unit: "V", visibility: "public" },
                tStep: { dist: "uniform", min: 0.004, max: 0.007, unit: "s", visibility: "hidden" },
              },
              hiddenParams: {
                tStep: { min: 0.004, max: 0.007 },
              },
            },
            hiddenFiles: ["harness/HiddenLoadStepHarness.mo"],
            rubric: { passThreshold: 0.85 },
            checks: [{ name: "gold_pi_ff", path: "checks/gold_pi_ff.mo" }],
          },
        },
        cases: [],
      };

      const sha = commitFilesToBareGitVault({
        repoPath: metaRepoPath,
        branch: space.default_branch,
        message: "feat(rlvr): publish sidecar buck-task card and hidden harness",
        files: {
          "rlvr/buck-task/rlvr-card.json": JSON.stringify(sidecarCard, null, 2),
          "rlvr/buck-task/modelscript.yaml": sidecarManifest,
          "rlvr/buck-task/Controller.mo": buckController,
          "rlvr/buck-task/PublicPlant.mo": buckPlant,
          "rlvr/buck-task/PublicTestbench.mo": buckTestbench,
          "rlvr/buck-task/prompt.md": buckPrompt,
          "rlvr/buck-task/harness/HiddenLoadStepHarness.mo": buckHiddenHarness,
        },
      });
      assert.ok(sha, "Expected commit to sidecar meta_git_repo_path to succeed");

      // Primary git_repo_path must contain zero RLVR/harness files
      const primaryFiles = listBareRepoFiles(space.git_repo_path!, space.default_branch);
      assert.ok(
        !primaryFiles.some((f) => f.includes("rlvr-card.json") || f.includes("harness/") || f.startsWith("rlvr/")),
        `Primary repo must stay free of RLVR/harness files, found: ${JSON.stringify(primaryFiles)}`,
      );

      const discovered = discoverSpaceGitEnvironments(db.db);
      const sidecarEnv = discovered.find((e) => e.envId === "sidecar_owner/sidecar-buck-task") as
        (ReturnType<typeof discoverSpaceGitEnvironments>[number] & SpaceScopedCardMetadata) | undefined;
      assert.ok(sidecarEnv, "Expected sidecar RLVR env to be discovered");

      const cardBase = sidecarEnv.cardBase as typeof sidecarEnv.cardBase & SpaceScopedCardMetadata;
      assert.equal(cardBase.spaceId, space.id);
      assert.equal(cardBase.spaceNamespace, owner.username);
      assert.equal(cardBase.spaceSlug, space.slug);
      assert.equal(cardBase.sourceVault, "sidecar");
      assert.equal(sidecarEnv.sourceVault, "sidecar");

      // Workspace and hidden harness files must be hydrated relative to rlvr/buck-task/
      assert.ok(sidecarEnv.normalizedManifest, "Expected normalizedManifest hydrated from sidecar modelscript.yaml");
      assert.ok(sidecarEnv.workspaceFiles, "Expected workspaceFiles hydrated from sidecar rlvr/buck-task/");
      assert.equal(typeof sidecarEnv.workspaceFiles["harness/HiddenLoadStepHarness.mo"], "string");
      assert.equal(typeof sidecarEnv.workspaceFiles["Controller.mo"], "string");
      assert.equal(typeof sidecarEnv.workspaceFiles["modelscript.yaml"], "string");

      // 2. Hidden harness/rubric fields must be strictly redacted on public cardBase
      const rawCardJson = JSON.stringify(cardBase);
      assert.ok(!rawCardJson.includes('"rubric"'), "cardBase must redact 'rubric'");
      assert.ok(!rawCardJson.includes('"checks"'), "cardBase must redact 'checks'");
      assert.ok(!rawCardJson.includes('"hiddenParams"'), "cardBase must redact 'hiddenParams'");
      assert.ok(!rawCardJson.includes('"hiddenFiles"'), "cardBase must redact 'hiddenFiles'");
      assert.ok(!rawCardJson.includes('"hidden"'), "cardBase must redact 'hidden'");
      assert.ok(!rawCardJson.includes("harness/"), "cardBase must redact 'harness/' references");
      assert.ok(!rawCardJson.includes('"tStep"'), "cardBase must redact hidden param 'tStep'");
      assert.ok(rawCardJson.includes('"Vin"'), "cardBase must retain public param 'Vin'");

      // Verify HTTP GET /api/v1/rlvr/envs?spaceId=... exposes redacted sidecar card
      const envsRes = await request(app).get("/api/v1/rlvr/envs").query({ spaceId: space.id }).expect(200);
      assert.equal(envsRes.body.total, 1);
      assert.equal(envsRes.body.environments[0].envId, "sidecar_owner/sidecar-buck-task");
      assert.equal(envsRes.body.environments[0].sourceVault, "sidecar");
      const httpRaw = JSON.stringify(envsRes.body);
      assert.ok(!httpRaw.includes('"rubric"'));
      assert.ok(!httpRaw.includes('"checks"'));
      assert.ok(!httpRaw.includes('"hiddenParams"'));
      assert.ok(!httpRaw.includes("harness/"));

      // Verify sealed eval executes directly using the sidecar-hydrated harness
      const sealedRes = await request(app)
        .post("/api/v1/rlvr/sealed-submit")
        .set("Authorization", ownerAuth)
        .send({
          envId: "sidecar_owner/sidecar-buck-task",
          seed: 101,
          submission: goldBuckSource,
        })
        .expect(200);
      assert.equal(sealedRes.body.passed, true);
      assert.equal(sealedRes.body.hardPass, true);
      assert.ok(sealedRes.body.reward >= 0.9);
      assert.match(sealedRes.body.certificate.verdictSha256, /^[a-f0-9]{64}$/);
    },
  );

  await t.test(
    "2. Sidecar definition wins over primary git_repo_path when both define the same envId; primary-only envs remain discoverable",
    async () => {
      // Also commit rlvr/rlvr-card.json to sidecarOnlySpace's meta_git_repo_path (where git_repo_path is NULL)
      const sidecarOnlyCard = {
        isRlvrEnvironment: true,
        name: "@sidecar_owner/sidecar-only-env",
        version: "0.9.0",
        modality: "code",
        episodeMode: "single-turn",
        procedural: false,
        sealedEval: true,
        ciBadge: "silver-certified",
        passed: true,
        p50Ms: 10,
        p95Ms: 20,
        manifestSha256: "e".repeat(64),
        redactedManifest: {
          name: "@sidecar_owner/sidecar-only-env",
          version: "0.9.0",
          description: "Discovered when only meta_git_repo_path is set",
          languages: ["modelica"],
          rlvr: {
            rubric: { passThreshold: 0.9 },
            checks: [{ name: "secret", path: "harness/SecretCheck.mo" }],
          },
        },
        cases: [],
      };
      commitFilesToBareGitVault({
        repoPath: sidecarOnlyMetaPath,
        branch: sidecarOnlySpace.default_branch,
        message: "feat(rlvr): add rlvr/rlvr-card.json in sidecar-only space",
        files: {
          "rlvr/rlvr-card.json": JSON.stringify(sidecarOnlyCard, null, 2),
          "rlvr/harness/SecretCheck.mo": "model SecretCheck end SecretCheck;",
        },
      });

      // Commit a stale primary card with the SAME envId as the sidecar buck-task,
      // plus a distinct primary-only card in space.git_repo_path
      const stalePrimaryCard = {
        isRlvrEnvironment: true,
        name: "@sidecar_owner/sidecar-buck-task",
        version: "0.0.1-stale-primary",
        modality: "code",
        episodeMode: "single-turn",
        procedural: false,
        sealedEval: false,
        ciBadge: "none",
        passed: false,
        p50Ms: 999,
        p95Ms: 999,
        manifestSha256: "a".repeat(64),
        redactedManifest: {
          name: "@sidecar_owner/sidecar-buck-task",
          version: "0.0.1-stale-primary",
          description: "Stale primary card that must be shadowed by sidecar",
          languages: ["modelica"],
        },
        cases: [],
      };
      commitFilesToBareGitVault({
        repoPath: space.git_repo_path!,
        branch: space.default_branch,
        message: "test: commit competing primary .modelscript/rlvr-card.json",
        files: {
          ".modelscript/rlvr-card.json": JSON.stringify(stalePrimaryCard, null, 2),
        },
      });

      const discovered = discoverSpaceGitEnvironments(db.db);

      // Precedence check: sidecar-buck-task appears ONCE and comes from sidecar (v1.2.0), NOT primary (v0.0.1-stale-primary)
      const matchingBuck = discovered.filter((e) => e.envId === "sidecar_owner/sidecar-buck-task");
      assert.equal(matchingBuck.length, 1, "Expected duplicate envId across sidecar and primary to be deduplicated");
      const winningCard = matchingBuck[0]!.cardBase as (typeof matchingBuck)[0]["cardBase"] & SpaceScopedCardMetadata;
      assert.equal(winningCard.version, "1.2.0");
      assert.equal(winningCard.sourceVault, "sidecar");

      // Sidecar-only space check (with git_repo_path = NULL)
      const sidecarOnlyEnv = discovered.find((e) => e.envId === "sidecar_owner/sidecar-only-env");
      assert.ok(sidecarOnlyEnv, "Expected space with only meta_git_repo_path to be discovered");
      const sidecarOnlyCardBase = sidecarOnlyEnv.cardBase as typeof sidecarOnlyEnv.cardBase & SpaceScopedCardMetadata;
      assert.equal(sidecarOnlyCardBase.spaceId, sidecarOnlySpace.id);
      assert.equal(sidecarOnlyCardBase.spaceNamespace, owner.username);
      assert.equal(sidecarOnlyCardBase.spaceSlug, sidecarOnlySpace.slug);
      assert.equal(sidecarOnlyCardBase.sourceVault, "sidecar");
      assert.ok(!JSON.stringify(sidecarOnlyCardBase).includes('"rubric"'));
      assert.ok(!JSON.stringify(sidecarOnlyCardBase).includes("harness/"));
      assert.equal(sidecarOnlyEnv.workspaceFiles?.["harness/SecretCheck.mo"], "model SecretCheck end SecretCheck;");

      // Distinct primary-only env in another Space still gets sourceVault: "primary"
      const primarySpace = db.createSpace({
        slug: "primary-only-twin",
        name: "Primary Only Twin",
        ownerType: "user",
        userId: owner.id,
        creatorUserId: owner.id,
        visibility: "public",
        domainPreset: "mechatronics",
      });
      commitFilesToBareGitVault({
        repoPath: primarySpace.git_repo_path!,
        branch: primarySpace.default_branch,
        message: "feat(rlvr): primary card",
        files: {
          ".modelscript/rlvr-card.json": JSON.stringify(
            {
              isRlvrEnvironment: true,
              name: "@sidecar_owner/primary-only-env",
              version: "1.0.0",
              modality: "code",
              episodeMode: "single-turn",
              procedural: false,
              sealedEval: true,
              ciBadge: "bronze-certified",
              passed: true,
              p50Ms: 15,
              p95Ms: 30,
              manifestSha256: "b".repeat(64),
              redactedManifest: {
                name: "@sidecar_owner/primary-only-env",
                version: "1.0.0",
                languages: ["modelica"],
              },
              cases: [],
            },
            null,
            2,
          ),
        },
      });

      const refreshed = discoverSpaceGitEnvironments(db.db);
      const primaryEnv = refreshed.find((e) => e.envId === "sidecar_owner/primary-only-env");
      assert.ok(primaryEnv);
      assert.equal((primaryEnv.cardBase as SpaceScopedCardMetadata).sourceVault, "primary");
    },
  );
});
