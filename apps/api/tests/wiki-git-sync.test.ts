// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env["NODE_ENV"] = "test";

const { LibraryDatabase } = await import("../src/database.js");
const { commitWikiProposalToSpaceBranch, indexBareRepoWikiFiles } = await import("../src/services/wiki-git-sync.js");
const { startChatClusterSweepWorker } = await import("../src/workers/cluster-sweep-worker.js");

test("Wiki Git Sync & Chat Cluster Sweep Worker", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-wiki-git-sync-test-"));
  const dbDir = path.join(tmpDir, "db");
  const repoDir = path.join(tmpDir, "controls-lab.git");
  fs.mkdirSync(dbDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  execFileSync("git", ["init", "--bare", repoDir]);

  const db = new LibraryDatabase(dbDir);
  const author = db.createUser("alice", "alice@modelscript.test", "hash_pw", { emailVerified: true });
  const space = db.createSpace({
    ownerType: "user",
    userId: author.id,
    creatorUserId: author.id,
    slug: "controls-lab",
    name: "Controls Lab",
    domainPreset: "systems_general",
    visibility: "public",
  });
  db.db.prepare(`UPDATE spaces SET git_repo_path = ? WHERE id = ?`).run(repoDir, space.id);

  t.after(() => {
    try {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  const branchName = "wiki/pid-control";

  await t.test("1. commitWikiProposalToSpaceBranch creates a bare-repo branch commit without a working tree", () => {
    const content = [
      "---",
      "title: PID Control Tuning",
      "domain: controls",
      "tier: compiled",
      "---",
      "# PID Control Tuning",
      "",
      "Proportional-integral-derivative control balances rise time and overshoot.",
    ].join("\n");

    const result = commitWikiProposalToSpaceBranch({
      repoPath: repoDir,
      branchName,
      filePath: "wiki/pid-control.md",
      content,
      authorName: "Alice Engineer",
      authorEmail: "alice@modelscript.test",
      commitMessage: "docs(wiki): add PID control tuning guide",
    });

    assert.equal(result.branchName, branchName);
    assert.match(result.commitSha, /^[a-f0-9]{40}$/i);

    const gitContent = execFileSync(
      "git",
      ["--git-dir", repoDir, "show", `refs/heads/${branchName}:wiki/pid-control.md`],
      { encoding: "utf8" },
    );
    assert.equal(gitContent, content);
  });

  await t.test(
    "2. Subsequent commit on top of existing branch preserves existing files and updates target file",
    () => {
      // First add a second file on the same branch
      const notesContent = "# Control Notes\n\nStability margin reference.\n";
      const second = commitWikiProposalToSpaceBranch({
        repoPath: repoDir,
        baseBranch: branchName,
        branchName,
        filePath: "wiki/stability-notes.md",
        content: notesContent,
        authorName: "Alice Engineer",
        authorEmail: "alice@modelscript.test",
        commitMessage: "docs(wiki): add stability notes",
      });

      // Now update wiki/pid-control.md on top of the existing branch
      const updatedPidContent = [
        "---",
        "title: PID Control Tuning v2",
        "domain: controls",
        "tier: peer_reviewed",
        "---",
        "# PID Control Tuning v2",
        "",
        "Updated Ziegler-Nichols and anti-windup guidance.",
      ].join("\n");

      const third = commitWikiProposalToSpaceBranch({
        repoPath: repoDir,
        baseBranch: branchName,
        branchName,
        filePath: "wiki/pid-control.md",
        content: updatedPidContent,
        authorName: "Alice Engineer",
        authorEmail: "alice@modelscript.test",
        commitMessage: "docs(wiki): update PID control guide with anti-windup",
      });

      assert.notEqual(third.commitSha, second.commitSha);

      // Verify parent pointer links back to second commit
      const parentSha = execFileSync("git", ["--git-dir", repoDir, "rev-parse", `${third.commitSha}^`], {
        encoding: "utf8",
      }).trim();
      assert.equal(parentSha, second.commitSha);

      // Verify updated target file
      const readUpdated = execFileSync(
        "git",
        ["--git-dir", repoDir, "show", `refs/heads/${branchName}:wiki/pid-control.md`],
        { encoding: "utf8" },
      );
      assert.equal(readUpdated, updatedPidContent);

      // Verify existing file on branch is preserved
      const readPreserved = execFileSync(
        "git",
        ["--git-dir", repoDir, "show", `refs/heads/${branchName}:wiki/stability-notes.md`],
        { encoding: "utf8" },
      );
      assert.equal(readPreserved, notesContent);
    },
  );

  await t.test(
    "3. indexBareRepoWikiFiles indexes wiki/*.md into wiki_articles and sft/*.qa.json into qa_threads",
    () => {
      // Mirror branchName onto main so HEAD/for-each-ref picks up the full tree
      const qaPayload = {
        schemaVersion: "1.0.0",
        id: "qa-pid-antiwindup-001",
        wikiSlug: "alice/pid-control",
        domain: "controls",
        dialect: "modelica",
        split: "sft",
        title: "How to prevent integrator windup in Modelica PID controllers?",
        bodyMd: "When actuator saturation occurs, the integral term continues accumulating error.",
        mreCode: "model PIDTest\n  Real u;\nequation\n  u = 1.0;\nend PIDTest;",
        tags: ["pid", "anti-windup", "controls"],
        sourceModels: ["claude-sonnet-4"],
        variantCount: 2,
      };

      const qaCommit = commitWikiProposalToSpaceBranch({
        repoPath: repoDir,
        baseBranch: branchName,
        branchName: "main",
        filePath: "sft/qa-pid-antiwindup-001.qa.json",
        content: JSON.stringify(qaPayload, null, 2),
        authorName: "Alice Engineer",
        authorEmail: "alice@modelscript.test",
        commitMessage: "sft: add graduated QA artifact",
      });
      execFileSync("git", ["--git-dir", repoDir, "symbolic-ref", "HEAD", "refs/heads/main"]);

      const summary = indexBareRepoWikiFiles(db, repoDir, "alice", "controls-lab");
      assert.equal(summary.indexedArticles, 2);
      assert.equal(summary.indexedQa, 1);

      const pidArticle = db.db.prepare(`SELECT * FROM wiki_articles WHERE slug = ?`).get("alice/pid-control") as
        Record<string, unknown> | undefined;
      assert.ok(pidArticle, "Expected alice/pid-control to be indexed in wiki_articles");
      assert.equal(pidArticle["space_id"], space.id);
      assert.equal(pidArticle["space_namespace"], "alice");
      assert.equal(pidArticle["space_slug"], "controls-lab");
      assert.equal(pidArticle["file_path"], "wiki/pid-control.md");
      assert.equal(pidArticle["commit_sha"], qaCommit.commitSha);
      assert.equal(pidArticle["title"], "PID Control Tuning v2");
      assert.equal(pidArticle["domain"], "controls");
      assert.equal(pidArticle["tier"], "peer_reviewed");

      const notesArticle = db.db.prepare(`SELECT * FROM wiki_articles WHERE slug = ?`).get("alice/stability-notes") as
        Record<string, unknown> | undefined;
      assert.ok(notesArticle, "Expected alice/stability-notes to be indexed in wiki_articles");
      assert.equal(notesArticle["title"], "Control Notes");

      const qaRow = db.db.prepare(`SELECT * FROM qa_threads WHERE id = ?`).get("qa-pid-antiwindup-001") as
        Record<string, unknown> | undefined;
      assert.ok(qaRow, "Expected qa-pid-antiwindup-001 to be indexed in qa_threads");
      assert.equal(qaRow["wiki_slug"], "alice/pid-control");
      assert.equal(qaRow["domain"], "controls");
      assert.equal(qaRow["space_id"], space.id);
      assert.equal(qaRow["dialect"], "modelica");
      assert.equal(qaRow["split"], "sft");
      assert.equal(qaRow["variant_count"], 2);

      // Idempotency check: re-indexing does not fail or duplicate qa_threads
      const secondSummary = indexBareRepoWikiFiles(db, repoDir, "alice", "controls-lab");
      assert.equal(secondSummary.indexedArticles, 2);
      assert.equal(secondSummary.indexedQa, 0);

      const qaCountRow = db.db.prepare(`SELECT COUNT(*) AS cnt FROM qa_threads`).get() as { cnt: number };
      assert.equal(qaCountRow.cnt, 1);
    },
  );

  await t.test("4. startChatClusterSweepWorker runs runOnce() cleanly and stop() cleans up the timer", () => {
    const prompt = "Why does my Modelica thermal solver hit singular jacobian on ThermalResistor?";
    const promptHash = crypto.createHash("sha256").update(prompt).digest("hex");
    db.db
      .prepare(
        `INSERT INTO ai_interaction_traces (
           trace_id, session_id, user_id, org_id, tenant_scope, dialect, compute_dial,
           model_ref, prompt_hash, redacted_prompt, response_text,
           gate1_to_4_initial_json, gate1_to_4_final_json,
           edit_outcome, user_fixed_code, user_rating, failure_tags_json,
           allow_training_opt_in
         ) VALUES (?, 'sess_worker', NULL, NULL, 'public', 'modelica', 'auto-escalate', 'claude-sonnet-4', ?, ?, 'Check boundary equations.', ?, ?, 'accepted', NULL, 'up', ?, 1)`,
      )
      .run(
        "trace_worker_1",
        promptHash,
        prompt,
        JSON.stringify({ diagnostics: ["singular jacobian"] }),
        JSON.stringify({ passed: true }),
        JSON.stringify(["singular-jacobian"]),
      );

    const worker = startChatClusterSweepWorker(db, { intervalMs: 60_000 });
    const sweepResult = worker.runOnce();
    assert.equal(sweepResult.processedTraces, 1);
    assert.equal(sweepResult.createdClusters, 1);
    assert.equal(sweepResult.clusterIds.length, 1);

    // Calling runOnce again with no new traces is a clean no-op
    const secondResult = worker.runOnce();
    assert.equal(secondResult.processedTraces, 0);
    assert.equal(secondResult.createdClusters, 0);

    // stop() cleans up interval timer idempotently
    worker.stop();
    worker.stop();
  });
});
