// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LibraryDatabase } from "../database.js";
import { gitSubprocessEnv } from "../util/git-hardening.js";
import type { CorpusSplit, QaStatus } from "./encyclopedia-types.js";
import { assertSafeGitPath, assertSafeGitRef } from "./spaces/space-git-vault.js";
import { indexWikiArticle, parseYamlFrontmatter } from "./wiki-transclusion.js";

const SHA_HEX_RE = /^[a-f0-9]{40,64}$/i;
const MAX_GIT_BLOB_BYTES = 2 * 1024 * 1024;
const GIT_TIMEOUT_MS = 10_000;

const VALID_QA_STATUSES = new Set<QaStatus>(["open", "answered", "verified", "graduated"]);
const VALID_SPLITS = new Set<CorpusSplit>(["pretrain", "sft", "rlvr-train", "rlvr-eval-heldout"]);

function nonEmptyStr(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveCommitSha(repoPath: string, ref: string, env: NodeJS.ProcessEnv): string | null {
  try {
    const out = execFileSync("git", ["--git-dir", repoPath, "rev-parse", "--verify", "--end-of-options", ref], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: GIT_TIMEOUT_MS,
    }).trim();
    return SHA_HEX_RE.test(out) ? out : null;
  } catch {
    return null;
  }
}

function resolveLatestBareRepoSha(repoPath: string, env: NodeJS.ProcessEnv): string | null {
  const headSha = resolveCommitSha(repoPath, "HEAD", env);
  if (headSha) return headSha;

  try {
    const out = execFileSync(
      "git",
      [
        "--git-dir",
        repoPath,
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(objectname)",
        "--count=1",
        "refs/heads",
      ],
      {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: GIT_TIMEOUT_MS,
      },
    ).trim();
    return SHA_HEX_RE.test(out) ? out : null;
  } catch {
    return null;
  }
}

interface MatchedSpaceInfo {
  id: string;
  slug: string;
  ownerNamespace: string;
}

function findMatchingSpace(
  database: LibraryDatabase,
  repoPath: string,
  namespace: string,
  cleanProj: string,
): MatchedSpaceInfo | null {
  const resolvedRepoPath = path.resolve(repoPath);
  const byPath = database.db
    .prepare(
      `SELECT s.id, s.slug,
              CASE
                WHEN s.owner_type = 'organization' THEN o.slug
                ELSE u.username
              END AS owner_namespace
       FROM spaces s
       LEFT JOIN users u ON s.owner_type = 'user' AND s.user_id = u.id
       LEFT JOIN organizations o ON s.owner_type = 'organization' AND s.organization_id = o.id
       WHERE s.git_repo_path = ? OR s.git_repo_path = ? OR s.meta_git_repo_path = ? OR s.meta_git_repo_path = ?
       LIMIT 1`,
    )
    .get(repoPath, resolvedRepoPath, repoPath, resolvedRepoPath) as
    { id: string; slug: string; owner_namespace: string | null } | undefined;

  if (byPath) {
    return {
      id: byPath.id,
      slug: byPath.slug,
      ownerNamespace: byPath.owner_namespace || namespace,
    };
  }

  const normalizedProj = cleanProj.replace(/\.space$/i, "");
  const byNsAndSlug = database.getSpaceByNamespaceAndSlug(namespace, normalizedProj);
  if (byNsAndSlug) {
    return {
      id: byNsAndSlug.id,
      slug: byNsAndSlug.slug,
      ownerNamespace: byNsAndSlug.owner_namespace || namespace,
    };
  }

  const bySlug = database.db
    .prepare(
      `SELECT s.id, s.slug,
              CASE
                WHEN s.owner_type = 'organization' THEN o.slug
                ELSE u.username
              END AS owner_namespace
       FROM spaces s
       LEFT JOIN users u ON s.owner_type = 'user' AND s.user_id = u.id
       LEFT JOIN organizations o ON s.owner_type = 'organization' AND s.organization_id = o.id
       WHERE LOWER(s.slug) = LOWER(?)
       LIMIT 1`,
    )
    .get(normalizedProj) as { id: string; slug: string; owner_namespace: string | null } | undefined;

  if (bySlug) {
    return {
      id: bySlug.id,
      slug: bySlug.slug,
      ownerNamespace: bySlug.owner_namespace || namespace,
    };
  }

  return null;
}

/**
 * Indexes `wiki/*.md` (including nested `wiki/**\/*.md`) and `sft/*.qa.json` files
 * from the latest commit of a bare Git repository into `wiki_articles` and `qa_threads`.
 */
export function indexBareRepoWikiFiles(
  database: LibraryDatabase,
  repoPath: string,
  namespace: string,
  cleanProj: string,
): { indexedArticles: number; indexedQa: number } {
  if (!database.isOpen() || !repoPath || !fs.existsSync(repoPath)) {
    return { indexedArticles: 0, indexedQa: 0 };
  }

  const env = gitSubprocessEnv();
  const sha = resolveLatestBareRepoSha(repoPath, env);
  if (!sha) {
    return { indexedArticles: 0, indexedQa: 0 };
  }

  let fileListRaw = "";
  try {
    fileListRaw = execFileSync(
      "git",
      ["--git-dir", repoPath, "-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", sha],
      {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: MAX_GIT_BLOB_BYTES,
      },
    );
  } catch {
    return { indexedArticles: 0, indexedQa: 0 };
  }

  const filePaths = fileListRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (filePaths.length === 0) {
    return { indexedArticles: 0, indexedQa: 0 };
  }

  const space = findMatchingSpace(database, repoPath, namespace, cleanProj);

  const insertQaStmt = database.db.prepare(
    `INSERT OR IGNORE INTO qa_threads (
       id, wiki_slug, domain, space_id, title, body_md, mre_code, dialect,
       tags_json, status, accepted_answer_id, graduated_commit_sha,
       variant_count, split, source_models_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  let indexedArticles = 0;
  let indexedQa = 0;

  for (const filePath of filePaths) {
    if (filePath.includes("\u0000") || filePath.startsWith("-")) continue;

    const isWikiMd = /^wiki\/.+\.md$/i.test(filePath);
    const isQaJson = /^sft\/.+\.qa\.json$/i.test(filePath);
    if (!isWikiMd && !isQaJson) continue;

    let content: string;
    try {
      content = execFileSync("git", ["--git-dir", repoPath, "show", `${sha}:${filePath}`], {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: MAX_GIT_BLOB_BYTES,
      });
    } catch {
      continue;
    }

    if (content.includes("\u0000")) continue;

    if (isWikiMd) {
      try {
        const { frontmatter } = parseYamlFrontmatter(content);
        const relNoExt = filePath.slice("wiki/".length).replace(/\.md$/i, "");
        const fmSlug = nonEmptyStr(frontmatter["slug"]);
        const slug = fmSlug || `${namespace}/${relNoExt}`;
        const fmDomain = nonEmptyStr(frontmatter["domain"]);
        const domain = fmDomain || (slug.includes("/") ? slug.split("/")[0]!.trim() : namespace) || "general";

        indexWikiArticle(database, {
          slug,
          spaceId: space?.id,
          spaceNamespace: space?.ownerNamespace,
          spaceSlug: space?.slug,
          filePath,
          commitSha: sha,
          domain,
          bodyMd: content,
        });
        indexedArticles++;
      } catch {
        // Best-effort per-file indexing: skip malformed markdown entries
      }
      continue;
    }

    if (isQaJson) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }

      const obj = parsed as Record<string, unknown>;
      const fallbackId = path.basename(filePath).replace(/\.qa\.json$/i, "");
      const id = nonEmptyStr(obj["id"]) || fallbackId;
      if (!id) continue;

      const wikiSlug = nonEmptyStr(obj["wikiSlug"]) ?? nonEmptyStr(obj["wiki_slug"]);
      const domain =
        nonEmptyStr(obj["domain"]) ??
        (wikiSlug && wikiSlug.includes("/") ? wikiSlug.split("/")[0]!.trim() : namespace) ??
        "general";
      const spaceId = space?.id ?? nonEmptyStr(obj["spaceId"]) ?? nonEmptyStr(obj["space_id"]);
      const title = nonEmptyStr(obj["title"]) ?? id;
      const bodyMd =
        typeof obj["bodyMd"] === "string"
          ? obj["bodyMd"]
          : typeof obj["body_md"] === "string"
            ? obj["body_md"]
            : typeof obj["questionMd"] === "string"
              ? obj["questionMd"]
              : typeof obj["body"] === "string"
                ? obj["body"]
                : "";
      const mreCode =
        typeof obj["mreCode"] === "string"
          ? obj["mreCode"]
          : typeof obj["mre_code"] === "string"
            ? obj["mre_code"]
            : null;
      const dialect = nonEmptyStr(obj["dialect"]) ?? "modelica";
      const tags = Array.isArray(obj["tags"]) ? obj["tags"].map((t) => String(t)) : [];
      const rawStatus = nonEmptyStr(obj["status"]) as QaStatus | null;
      const status: QaStatus =
        rawStatus && VALID_QA_STATUSES.has(rawStatus)
          ? rawStatus
          : obj["graduatedAt"] || obj["acceptedAnswerId"] || obj["accepted_answer_id"]
            ? "graduated"
            : "open";
      const acceptedAnswerId = nonEmptyStr(obj["acceptedAnswerId"]) ?? nonEmptyStr(obj["accepted_answer_id"]);
      const graduatedCommitSha =
        nonEmptyStr(obj["graduatedCommitSha"]) ?? nonEmptyStr(obj["graduated_commit_sha"]) ?? sha;
      const rawVariantCount = obj["variantCount"] ?? obj["variant_count"];
      const variantCount =
        typeof rawVariantCount === "number" && Number.isFinite(rawVariantCount)
          ? Math.max(0, Math.floor(rawVariantCount))
          : 0;
      const rawSplit = nonEmptyStr(obj["split"]) as CorpusSplit | null;
      const split: CorpusSplit = rawSplit && VALID_SPLITS.has(rawSplit) ? rawSplit : "sft";
      const rawSourceModels = obj["sourceModels"] ?? obj["source_models"];
      const sourceModels = Array.isArray(rawSourceModels) ? rawSourceModels.map((m) => String(m)) : [];

      const info = insertQaStmt.run(
        id,
        wikiSlug,
        domain,
        spaceId,
        title,
        bodyMd,
        mreCode,
        dialect,
        JSON.stringify(tags),
        status,
        acceptedAnswerId,
        graduatedCommitSha,
        variantCount,
        split,
        JSON.stringify(sourceModels),
      );

      if (info.changes > 0) {
        indexedQa++;
      }
    }
  }

  return { indexedArticles, indexedQa };
}

/**
 * Commits a wiki proposal file directly onto a branch of a bare Git repository
 * using a temporary `GIT_INDEX_FILE` inside `os.tmpdir()`, without requiring a working tree.
 */
export function commitWikiProposalToSpaceBranch(params: {
  repoPath: string;
  baseBranch?: string;
  branchName: string;
  filePath: string;
  content: string;
  authorName: string;
  authorEmail: string;
  commitMessage: string;
}): { commitSha: string; branchName: string } {
  if (!params.repoPath || !fs.existsSync(params.repoPath)) {
    throw new Error(`Bare Git repository does not exist: ${params.repoPath}`);
  }

  const cleanBranchName = assertSafeGitRef(params.branchName.replace(/^refs\/heads\//, ""), "branchName");
  const cleanFilePath = assertSafeGitPath(params.filePath, "filePath");
  const targetRef = `refs/heads/${cleanBranchName}`;

  const baseEnv: NodeJS.ProcessEnv = {
    ...gitSubprocessEnv(),
    GIT_AUTHOR_NAME: params.authorName,
    GIT_AUTHOR_EMAIL: params.authorEmail,
    GIT_COMMITTER_NAME: params.authorName,
    GIT_COMMITTER_EMAIL: params.authorEmail,
  };

  const tmpIdxDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-wiki-git-idx-"));
  const tmpIndexFile = path.join(tmpIdxDir, "index");
  const indexEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    GIT_INDEX_FILE: tmpIndexFile,
  };

  try {
    let baseSha: string | null = null;
    if (params.baseBranch !== undefined) {
      const cleanBaseBranch = assertSafeGitRef(
        (params.baseBranch || "main").replace(/^refs\/heads\//, ""),
        "baseBranch",
      );
      baseSha =
        resolveCommitSha(params.repoPath, `refs/heads/${cleanBaseBranch}`, baseEnv) ??
        resolveCommitSha(params.repoPath, "HEAD", baseEnv);
    } else {
      baseSha =
        resolveCommitSha(params.repoPath, targetRef, baseEnv) ??
        resolveCommitSha(params.repoPath, "refs/heads/main", baseEnv);
    }

    const blobSha = execFileSync("git", ["--git-dir", params.repoPath, "hash-object", "-w", "--stdin"], {
      env: baseEnv,
      input: params.content,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
    }).trim();

    if (!SHA_HEX_RE.test(blobSha)) {
      throw new Error("git hash-object returned an invalid object SHA");
    }

    if (baseSha) {
      execFileSync("git", ["--git-dir", params.repoPath, "read-tree", "--", baseSha], {
        env: indexEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: GIT_TIMEOUT_MS,
      });
    }

    execFileSync(
      "git",
      ["--git-dir", params.repoPath, "update-index", "--add", "--cacheinfo", `100644,${blobSha},${cleanFilePath}`],
      {
        env: indexEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: GIT_TIMEOUT_MS,
      },
    );

    const treeSha = execFileSync("git", ["--git-dir", params.repoPath, "write-tree"], {
      env: indexEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
    }).trim();

    if (!SHA_HEX_RE.test(treeSha)) {
      throw new Error("git write-tree returned an invalid tree SHA");
    }

    const commitArgs = ["--git-dir", params.repoPath, "commit-tree", treeSha];
    if (baseSha) {
      commitArgs.push("-p", baseSha);
    }
    commitArgs.push("-m", params.commitMessage);

    const commitSha = execFileSync("git", commitArgs, {
      env: baseEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
    }).trim();

    if (!SHA_HEX_RE.test(commitSha)) {
      throw new Error("git commit-tree returned an invalid commit SHA");
    }

    execFileSync("git", ["--git-dir", params.repoPath, "update-ref", targetRef, commitSha], {
      env: baseEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
    });

    return { commitSha, branchName: cleanBranchName };
  } finally {
    fs.rmSync(tmpIdxDir, { recursive: true, force: true });
  }
}
