// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { applyHardenedRepoConfig, gitSubprocessEnv } from "../../util/git-hardening.js";
import { getSpaceDomainPreset } from "./domain-presets.js";

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}
const GIT_REF_FORBIDDEN_RE = /[~^:?*[\\]|@\{|\/\//;
const SHA40_RE = /^[a-f0-9]{40}$/;

/**
 * Validates that a Git ref/branch/tag name cannot be interpreted as a CLI flag,
 * revision range, path traversal, or control/whitespace injection payload.
 */
export function assertSafeGitRef(rawRef: string, label = "git ref"): string {
  if (typeof rawRef !== "string") {
    throw new Error(`Unsafe ${label}`);
  }
  if (
    !rawRef ||
    rawRef.startsWith("-") ||
    rawRef.startsWith("/") ||
    rawRef.endsWith("/") ||
    rawRef.startsWith(".") ||
    rawRef.endsWith(".") ||
    rawRef.endsWith(".lock") ||
    rawRef.includes("..") ||
    hasControlChar(rawRef) ||
    /\s/.test(rawRef) ||
    GIT_REF_FORBIDDEN_RE.test(rawRef) ||
    rawRef
      .split("/")
      .some((seg) => !seg || seg.startsWith("-") || seg.startsWith(".") || seg.endsWith(".") || seg.endsWith(".lock"))
  ) {
    throw new Error(`Unsafe ${label}`);
  }
  return rawRef;
}

/**
 * Validates that a repository-relative Git file path cannot be interpreted as a
 * CLI option, path traversal, or control/whitespace injection payload.
 */
export function assertSafeGitPath(rawPath: string, label = "git path"): string {
  if (typeof rawPath !== "string") {
    throw new Error(`Unsafe ${label}`);
  }
  if (hasControlChar(rawPath) || /\s/.test(rawPath)) {
    throw new Error(`Unsafe ${label}`);
  }
  const cleaned = rawPath.replace(/^\/+/, "");
  if (
    !cleaned ||
    cleaned.startsWith("-") ||
    cleaned.includes("\\") ||
    cleaned.includes("..") ||
    cleaned.split("/").some((seg) => !seg || seg === "." || seg === "..")
  ) {
    throw new Error(`Unsafe ${label}`);
  }
  return cleaned;
}

export interface SpaceGitVaultInitOptions {
  dbDir?: string | undefined;
  namespace: string;
  slug: string;
  name: string;
  domainPreset: string;
  defaultBranch?: string | undefined;
}

function getGitReposBaseDir(dbDir?: string): string {
  return (
    process.env["GIT_REPOS_DIR"] ||
    path.join(process.env["DATA_DIR"] || dbDir || path.join(process.cwd(), "data"), "git-repos")
  );
}

export function resolveSpaceGitRepoPath(dbDir: string | undefined, namespace: string, slug: string): string | null {
  const cleanNs = namespace.trim().toLowerCase().replace(/^@/, "");
  const cleanSlug = slug
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, "");
  if (
    !cleanNs ||
    !cleanSlug ||
    cleanNs.includes("..") ||
    cleanSlug.includes("..") ||
    cleanNs.includes("/") ||
    cleanSlug.includes("/")
  ) {
    return null;
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(cleanNs) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(cleanSlug)) {
    return null;
  }
  const baseDir = path.resolve(getGitReposBaseDir(dbDir));
  const resolved = path.resolve(baseDir, cleanNs, `${cleanSlug}.git`);
  if (!resolved.startsWith(baseDir + path.sep)) {
    return null;
  }
  return resolved;
}

export function generateStarterFilesForSpace(
  spaceName: string,
  namespace: string,
  slug: string,
  presetId?: string,
): Record<string, string> {
  const preset = getSpaceDomainPreset(presetId);
  const rawPkg =
    (spaceName || slug)
      .replace(/[^a-zA-Z0-9_]/g, "_")
      .replace(/^_+/, "")
      .replace(/_+$/, "") || "ModelWorkspace";
  const cleanPkgName = /^[a-zA-Z]/.test(rawPkg) ? rawPkg : `Pkg_${rawPkg}`;

  const files: Record<string, string> = {
    "README.md": `# ${spaceName}\n\nDigital twin workspace hosted on ModelScript Spaces.\n\n## Overview\n- **Namespace:** @${namespace}\n- **Slug:** ${slug}\n- **Domain Blueprint:** ${preset.name} (${preset.shortLabel})\n\n## Supported Formats\n${preset.languages.map((l) => `- \`${l}\``).join("\n")}\n\n## Getting Started\nLaunch the integrated Web Studio IDE to model, flatten, or simulate directly in the browser:\n\`\`\`bash\nmsx flatten package.mo\n\`\`\`\n`,
    "package.mo": `package ${cleanPkgName} "${spaceName}"\n  constant String version = "0.1.0";\n  annotation(Documentation(info="<html><p>Engineering models and digital twin architectures for ${spaceName}.</p></html>"));\nend ${cleanPkgName};\n`,
  };

  if (preset.sampleCodeSnippet?.code) {
    const lang = preset.sampleCodeSnippet.language.toLowerCase();
    const ext =
      lang === "modelica"
        ? "mo"
        : lang === "sysml2"
          ? "sysml"
          : lang === "scad"
            ? "scad"
            : lang === "spice"
              ? "sp"
              : lang === "csv"
                ? "csv"
                : "mo";
    files[`models/StarterModel.${ext}`] = preset.sampleCodeSnippet.code.trim() + "\n";
  }

  return files;
}

/**
 * Ensures the bare Git Vault repository for a Space exists on disk and has hardened config.
 * Returns the resolved repository path and synthetic or actual HEAD commit SHA.
 */
export function ensureSpaceGitVaultInitialized(opts: SpaceGitVaultInitOptions): {
  repoPath: string | null;
  headCommitSha: string;
} {
  const repoPath = resolveSpaceGitRepoPath(opts.dbDir, opts.namespace, opts.slug);
  const fallbackSha = crypto
    .createHash("sha256")
    .update(`space:${opts.namespace}/${opts.slug}:${Date.now()}`)
    .digest("hex");

  if (!repoPath) {
    return { repoPath: null, headCommitSha: fallbackSha };
  }

  try {
    const parentDir = path.dirname(repoPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    const defaultBranch = assertSafeGitRef(opts.defaultBranch || "main", "defaultBranch");
    if (!fs.existsSync(repoPath)) {
      execFileSync("git", ["init", "--bare", `--initial-branch=${defaultBranch}`, "--", repoPath], {
        env: gitSubprocessEnv(),
        stdio: "ignore",
        timeout: 5000,
      });
      applyHardenedRepoConfig(repoPath);

      try {
        const starterFiles = generateStarterFilesForSpace(opts.name, opts.namespace, opts.slug, opts.domainPreset);
        commitFilesToBareGitVault({
          repoPath,
          branch: defaultBranch,
          message: "feat: initialize Space Git Vault with starter domain models and README",
          files: starterFiles,
        });
      } catch {
        // Starter commit is best-effort when initializing a bare vault
      }
    }

    // Write .modelscript/space.json metadata inside bare repo directory for fast inspection
    const modelscriptMetaDir = path.join(repoPath, "modelscript-space");
    if (!fs.existsSync(modelscriptMetaDir)) {
      fs.mkdirSync(modelscriptMetaDir, { recursive: true });
    }
    const preset = getSpaceDomainPreset(opts.domainPreset);
    fs.writeFileSync(
      path.join(modelscriptMetaDir, "space.json"),
      JSON.stringify(
        {
          namespace: opts.namespace,
          slug: opts.slug,
          name: opts.name,
          domainPreset: preset.id,
          languages: preset.languages,
          complianceStandards: preset.complianceStandards,
          defaultBranch,
          updatedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      "utf8",
    );
  } catch {
    // Non-fatal in restricted/sandbox environments where git binary may not be available
  }

  return { repoPath, headCommitSha: fallbackSha };
}

/**
 * Atomically relocates a Space's bare Git Vault when ownership is transferred
 * between a User Profile and an Organization.
 */
export function relocateSpaceGitVault(
  dbDir: string | undefined,
  oldNamespace: string,
  newNamespace: string,
  slug: string,
): string | null {
  const oldPath = resolveSpaceGitRepoPath(dbDir, oldNamespace, slug);
  const newPath = resolveSpaceGitRepoPath(dbDir, newNamespace, slug);
  if (!oldPath || !newPath || oldPath === newPath) {
    return newPath;
  }
  try {
    if (fs.existsSync(oldPath) && !fs.existsSync(newPath)) {
      const targetParent = path.dirname(newPath);
      if (!fs.existsSync(targetParent)) {
        fs.mkdirSync(targetParent, { recursive: true });
      }
      fs.renameSync(oldPath, newPath);
    }
  } catch {
    // Ignore filesystem move failure if repo was not materialized on disk
  }
  return newPath;
}

export interface SpaceGitCommitOptions {
  repoPath: string;
  files: Record<string, string> | { path: string; content: string }[];
  message: string;
  authorName?: string | undefined;
  authorEmail?: string | undefined;
  branch?: string | undefined;
  timestamp?: string | number | undefined;
}

/**
 * Commits a set of files directly into a bare Git Vault repository without requiring a working tree.
 * Uses atomic git-hash-object, git-update-index, and git-commit-tree plumbing.
 */
export function commitFilesToBareGitVault(opts: SpaceGitCommitOptions): string | null {
  if (!opts.repoPath || !fs.existsSync(opts.repoPath)) return null;
  const authorName = opts.authorName || "ModelScript Space Engineer";
  const authorEmail = opts.authorEmail || "engineer@modelscript.org";
  const dateStr = opts.timestamp ? new Date(opts.timestamp).toISOString() : new Date().toISOString();

  const env: NodeJS.ProcessEnv = {
    ...gitSubprocessEnv(),
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_AUTHOR_DATE: dateStr,
    GIT_COMMITTER_NAME: authorName,
    GIT_COMMITTER_EMAIL: authorEmail,
    GIT_COMMITTER_DATE: dateStr,
  };

  const tempIdx = path.join(opts.repoPath, `temp_idx_${crypto.randomBytes(4).toString("hex")}`);
  const envWithIndex: NodeJS.ProcessEnv = { ...env, GIT_INDEX_FILE: tempIdx };

  try {
    const rawBranch = assertSafeGitRef(opts.branch || "main", "branch");
    const branch = assertSafeGitRef(rawBranch.replace(/^refs\/heads\//, ""), "branch");

    let parentSha: string | null = null;
    try {
      const parentOut = execFileSync(
        "git",
        ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", `refs/heads/${branch}`],
        {
          env,
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "ignore"],
        },
      ).trim();
      if (SHA40_RE.test(parentOut)) {
        parentSha = parentOut;
      }
    } catch {
      // Target branch doesn't exist yet; if default branch (or HEAD) exists, branch off from it!
      try {
        const baseOut = execFileSync(
          "git",
          ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", "HEAD"],
          {
            env,
            encoding: "utf-8",
            stdio: ["ignore", "pipe", "ignore"],
          },
        ).trim();
        if (SHA40_RE.test(baseOut)) {
          parentSha = baseOut;
        }
      } catch {
        // Branch ref does not exist yet; create an initial root commit
      }
    }

    if (parentSha) {
      try {
        execFileSync("git", ["-C", opts.repoPath, "read-tree", "--", parentSha], {
          env: envWithIndex,
          stdio: "ignore",
        });
      } catch {
        // Proceed with an empty index if parent tree cannot be loaded
      }
    }

    const fileEntries: [string, string][] = Array.isArray(opts.files)
      ? opts.files.map((f: { path: string; content: string }) => [f.path, f.content])
      : Object.entries(opts.files);

    for (const [filePath, content] of fileEntries) {
      const cleanPath = assertSafeGitPath(filePath, "file path");
      const blobSha = execFileSync("git", ["-C", opts.repoPath, "hash-object", "-w", "--stdin"], {
        input: content,
        env,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "ignore"],
      }).trim();
      if (!SHA40_RE.test(blobSha)) {
        return null;
      }

      execFileSync(
        "git",
        ["-C", opts.repoPath, "update-index", "--add", "--cacheinfo", `100644,${blobSha},${cleanPath}`],
        {
          env: envWithIndex,
          stdio: "ignore",
        },
      );
    }

    const treeSha = execFileSync("git", ["-C", opts.repoPath, "write-tree"], {
      env: envWithIndex,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!SHA40_RE.test(treeSha)) {
      return null;
    }

    const commitArgs = ["-C", opts.repoPath, "commit-tree", treeSha, "-m", opts.message];
    if (parentSha) {
      commitArgs.push("-p", parentSha);
    }

    const commitSha = execFileSync("git", commitArgs, {
      env,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!SHA40_RE.test(commitSha)) {
      return null;
    }

    execFileSync("git", ["-C", opts.repoPath, "update-ref", "--", `refs/heads/${branch}`, commitSha], {
      env,
      stdio: "ignore",
    });

    // Only update symbolic-ref HEAD if committing to main/master or HEAD is unborn
    if (branch === "main" || branch === "master") {
      try {
        execFileSync("git", ["-C", opts.repoPath, "symbolic-ref", "--", "HEAD", `refs/heads/${branch}`], {
          env,
          stdio: "ignore",
        });
      } catch {
        // HEAD symbolic-ref update is best-effort
      }
    } else {
      try {
        execFileSync("git", ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", "HEAD"], {
          env,
          stdio: "ignore",
        });
      } catch {
        // If HEAD was unborn, set it
        try {
          execFileSync("git", ["-C", opts.repoPath, "symbolic-ref", "--", "HEAD", `refs/heads/${branch}`], {
            env,
            stdio: "ignore",
          });
        } catch {
          // HEAD symbolic-ref update is best-effort
        }
      }
    }

    return commitSha;
  } catch {
    return null;
  } finally {
    try {
      if (fs.existsSync(tempIdx)) {
        fs.unlinkSync(tempIdx);
      }
    } catch {
      // Best-effort cleanup of temporary git index file
    }
  }
}

function inferLanguageFromFilename(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".mo")) return "modelica";
  if (lower.endsWith(".md")) return "markdown";
  if (lower.endsWith(".sysml")) return "sysml2";
  if (lower.endsWith(".sp") || lower.endsWith(".cir")) return "spice";
  if (lower.endsWith(".scad")) return "scad";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".xml")) return "xml";
  if (lower.endsWith(".csv")) return "csv";
  if (lower.endsWith(".c") || lower.endsWith(".h")) return "c";
  if (lower.endsWith(".rs")) return "rust";
  return "text";
}

export interface SpaceGitDiffFile {
  filename: string;
  language: string;
  oldContent: string;
  newContent: string;
  ancestorContent?: string | undefined;
  additions: number;
  deletions: number;
  status: "added" | "modified" | "deleted";
}

export interface SpaceGitDiffResult {
  sourceBranch: string;
  targetBranch: string;
  mergeBaseSha?: string | undefined;
  files: SpaceGitDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
}

/**
 * Creates a new branch in a Space's bare Git vault off a base ref (defaults to HEAD).
 */
export function createSpaceGitBranch(opts: { repoPath: string; branchName: string; fromRef?: string | undefined }): {
  success: boolean;
  sha?: string;
  error?: string;
} {
  if (!opts.repoPath || !fs.existsSync(opts.repoPath)) {
    return { success: false, error: "Repository does not exist on disk" };
  }
  const env = gitSubprocessEnv();

  try {
    const rawBranch = assertSafeGitRef(opts.branchName, "branchName");
    const cleanBranch = assertSafeGitRef(rawBranch.replace(/^refs\/heads\//, ""), "branchName");
    const fromRef = assertSafeGitRef(opts.fromRef ?? "HEAD", "fromRef");

    const sha = execFileSync("git", ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", fromRef], {
      env,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();

    if (!SHA40_RE.test(sha)) {
      return { success: false, error: `Base ref '${fromRef}' not found in repository` };
    }

    execFileSync("git", ["-C", opts.repoPath, "branch", "--", cleanBranch, sha], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });

    return { success: true, sha };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, error: msg };
  }
}

/**
 * Reads a single file at a given git revision (commit/branch/tag) directly from the bare repository.
 */
export function readSpaceGitFileAtRef(opts: { repoPath: string; ref: string; filePath: string }): string | null {
  if (!opts.repoPath || !fs.existsSync(opts.repoPath)) return null;
  try {
    const safeRef = assertSafeGitRef(opts.ref, "ref");
    const cleanPath = assertSafeGitPath(opts.filePath, "filePath");
    return execFileSync("git", ["-C", opts.repoPath, "show", "--end-of-options", `${safeRef}:${cleanPath}`], {
      env: gitSubprocessEnv(),
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 5 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

/**
 * Computes a structured diff between two branches or commit refs inside a bare Git vault.
 */
export function getSpaceGitDiff(opts: {
  repoPath: string;
  baseRef: string;
  targetRef: string;
}): SpaceGitDiffResult | null {
  if (!opts.repoPath || !fs.existsSync(opts.repoPath)) return null;
  const env = gitSubprocessEnv();

  try {
    const baseRef = assertSafeGitRef(opts.baseRef, "baseRef");
    const targetRef = assertSafeGitRef(opts.targetRef, "targetRef");

    const baseSha = execFileSync("git", ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", baseRef], {
      env,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const targetSha = execFileSync(
      "git",
      ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", targetRef],
      {
        env,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();

    if (!SHA40_RE.test(baseSha) || !SHA40_RE.test(targetSha)) {
      return null;
    }

    let mergeBaseSha: string | undefined;
    try {
      const mbOut = execFileSync("git", ["-C", opts.repoPath, "merge-base", "--", baseSha, targetSha], {
        env,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (SHA40_RE.test(mbOut)) {
        mergeBaseSha = mbOut;
      }
    } catch {
      // Merge base calculation fallback (e.g. initial roots or unrelated histories)
    }

    const diffStatOut = execFileSync("git", ["-C", opts.repoPath, "diff", "--name-status", baseSha, targetSha, "--"], {
      env,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();

    const lines = diffStatOut ? diffStatOut.split("\n").filter(Boolean) : [];
    const files: SpaceGitDiffFile[] = [];

    let totalAdditions = 0;
    let totalDeletions = 0;

    for (const line of lines) {
      const parts = line.split(/\t+/);
      const statusCode = parts[0]?.trim() || "M";
      const filePath = parts[1]?.trim() || "";
      if (!filePath) continue;

      let status: "added" | "modified" | "deleted" = "modified";
      if (statusCode.startsWith("A")) status = "added";
      else if (statusCode.startsWith("D")) status = "deleted";

      const oldContent =
        status === "added" ? "" : (readSpaceGitFileAtRef({ repoPath: opts.repoPath, ref: baseSha, filePath }) ?? "");
      const newContent =
        status === "deleted"
          ? ""
          : (readSpaceGitFileAtRef({ repoPath: opts.repoPath, ref: targetSha, filePath }) ?? "");
      const ancestorContent =
        mergeBaseSha && status !== "added"
          ? (readSpaceGitFileAtRef({ repoPath: opts.repoPath, ref: mergeBaseSha, filePath }) ?? undefined)
          : undefined;

      const oldLines = oldContent ? oldContent.split("\n").length : 0;
      const newLines = newContent ? newContent.split("\n").length : 0;
      let additions = 0;
      let deletions = 0;
      if (status === "added") {
        additions = newLines;
      } else if (status === "deleted") {
        deletions = oldLines;
      } else {
        additions = Math.max(0, newLines - oldLines);
        deletions = Math.max(0, oldLines - newLines);
        if (additions === 0 && deletions === 0 && oldContent !== newContent) {
          additions = 1;
          deletions = 1;
        }
      }

      totalAdditions += additions;
      totalDeletions += deletions;

      files.push({
        filename: filePath,
        language: inferLanguageFromFilename(filePath),
        oldContent,
        newContent,
        ancestorContent,
        additions,
        deletions,
        status,
      });
    }

    return {
      sourceBranch: opts.targetRef,
      targetBranch: opts.baseRef,
      mergeBaseSha,
      files,
      totalAdditions,
      totalDeletions,
    };
  } catch {
    return null;
  }
}

/**
 * Executes an in-memory 3-way tree merge in the bare Git vault using modern git-merge-tree,
 * creates a merge commit with both parents, and updates the target branch atomically.
 */
export function mergeSpaceGitBranches(opts: {
  repoPath: string;
  sourceBranch: string;
  targetBranch: string;
  message: string;
  authorName?: string | undefined;
  authorEmail?: string | undefined;
}): { success: boolean; commitSha?: string; error?: string } {
  if (!opts.repoPath || !fs.existsSync(opts.repoPath)) {
    return { success: false, error: "Repository does not exist" };
  }
  const authorName = opts.authorName || "ModelScript Space Approver";
  const authorEmail = opts.authorEmail || "approver@modelscript.org";
  const dateStr = new Date().toISOString();
  const env: NodeJS.ProcessEnv = {
    ...gitSubprocessEnv(),
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_AUTHOR_DATE: dateStr,
    GIT_COMMITTER_NAME: authorName,
    GIT_COMMITTER_EMAIL: authorEmail,
    GIT_COMMITTER_DATE: dateStr,
  };

  try {
    const rawTarget = assertSafeGitRef(opts.targetBranch, "targetBranch");
    const targetBranch = assertSafeGitRef(rawTarget.replace(/^refs\/heads\//, ""), "targetBranch");
    const rawSource = assertSafeGitRef(opts.sourceBranch, "sourceBranch");
    const sourceBranch = assertSafeGitRef(rawSource.replace(/^refs\/heads\//, ""), "sourceBranch");

    const targetSha = execFileSync(
      "git",
      ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", `refs/heads/${targetBranch}`],
      {
        env,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    const sourceSha = execFileSync(
      "git",
      ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", `refs/heads/${sourceBranch}`],
      {
        env,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();

    if (!SHA40_RE.test(targetSha) || !SHA40_RE.test(sourceSha)) {
      return {
        success: false,
        error: `Invalid refs for merge: ${targetBranch} (${targetSha}) or ${sourceBranch} (${sourceSha})`,
      };
    }

    // Modern Git in-memory tree merge without working directory
    const mergeTreeOut = execFileSync(
      "git",
      ["-C", opts.repoPath, "merge-tree", "--write-tree", "--", targetSha, sourceSha],
      {
        env,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();

    const mergedTreeSha = mergeTreeOut.split("\n")[0]?.trim();
    if (!mergedTreeSha || !SHA40_RE.test(mergedTreeSha)) {
      return { success: false, error: "Merge conflict detected during 3-way tree merge" };
    }

    // Create merge commit with 2 parents: targetSha (first parent) and sourceSha (second parent)
    const commitSha = execFileSync(
      "git",
      ["-C", opts.repoPath, "commit-tree", mergedTreeSha, "-p", targetSha, "-p", sourceSha, "-m", opts.message],
      {
        env,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    if (!SHA40_RE.test(commitSha)) {
      return { success: false, error: "Failed to create merge commit" };
    }

    // Update target branch ref
    execFileSync("git", ["-C", opts.repoPath, "update-ref", "--", `refs/heads/${targetBranch}`, commitSha], {
      env,
      stdio: "ignore",
    });

    return { success: true, commitSha };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, error: msg };
  }
}

/**
 * Creates an annotated Git tag on a commit inside the bare vault.
 */
export function tagSpaceGitCommit(opts: {
  repoPath: string;
  tagName: string;
  targetRef: string;
  message: string;
  taggerName?: string | undefined;
  taggerEmail?: string | undefined;
}): { success: boolean; tagSha?: string; error?: string } {
  if (!opts.repoPath || !fs.existsSync(opts.repoPath)) {
    return { success: false, error: "Repository does not exist" };
  }
  const taggerName = opts.taggerName || "ModelScript Space Release Bot";
  const taggerEmail = opts.taggerEmail || "release@modelscript.org";
  const env: NodeJS.ProcessEnv = {
    ...gitSubprocessEnv(),
    GIT_COMMITTER_NAME: taggerName,
    GIT_COMMITTER_EMAIL: taggerEmail,
    GIT_COMMITTER_DATE: new Date().toISOString(),
  };

  try {
    const tagName = assertSafeGitRef(opts.tagName, "tagName");
    const targetRef = assertSafeGitRef(opts.targetRef, "targetRef");

    const targetSha = execFileSync(
      "git",
      ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", targetRef],
      {
        env,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();

    if (!SHA40_RE.test(targetSha)) {
      return { success: false, error: `Target ref '${targetRef}' not found in repository` };
    }

    execFileSync("git", ["-C", opts.repoPath, "tag", "-a", "-m", opts.message, "--", tagName, targetSha], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });

    return { success: true, tagSha: targetSha };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, error: msg };
  }
}
