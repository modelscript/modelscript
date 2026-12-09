// SPDX-License-Identifier: AGPL-3.0-or-later

import type Database from "better-sqlite3";
import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { applyHardenedRepoConfig, gitSubprocessEnv } from "../../util/git-hardening.js";
import { isPublicDbModeEnabled } from "../../util/public-db-mode.js";
import { assertSafePublicUrl } from "../../util/ssrf.js";
import { getSpaceDomainPreset } from "./domain-presets.js";

/**
 * Returns true when bare local Git vaults (`<slug>.git` / `<slug>.space.git`) are permitted.
 * Always disabled on Flagship Public-Database Mode (`MSX_EDITION=fe`), and disabled by
 * default outside tests unless the `git_repositories` feature flag is enabled.
 */
export function isBareGitVaultEnabled(db?: Database.Database): boolean {
  if (isPublicDbModeEnabled()) {
    return false;
  }
  const envOverride = process.env["FEATURE_FLAG_GIT_REPOSITORIES"]?.trim().toLowerCase();
  if (envOverride === "false") {
    return false;
  }
  if (envOverride === "true") {
    return true;
  }
  if (process.env["NODE_ENV"] === "test") {
    return true;
  }
  if (db) {
    try {
      const row = db.prepare(`SELECT is_enabled FROM feature_flags WHERE flag_key = 'git_repositories'`).get() as
        { is_enabled?: number } | undefined;
      return row?.is_enabled === 1;
    } catch {
      return false;
    }
  }
  return false;
}

const execFileAsync = promisify(execFile);
const spaceGitRepoLocks = new Map<string, Promise<void>>();

/**
 * Serializes async Git mutations targeting the same bare repository path
 * without blocking operations on other repositories.
 */
export async function withSpaceGitRepoLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
  const lockKey = path.resolve(repoPath);
  const prev = spaceGitRepoLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(
    () => current,
    () => current,
  );
  spaceGitRepoLocks.set(lockKey, chained);

  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (spaceGitRepoLocks.get(lockKey) === chained) {
      spaceGitRepoLocks.delete(lockKey);
    }
  }
}

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await fs.promises.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function execGitAsync(args: readonly string[], env: NodeJS.ProcessEnv = gitSubprocessEnv()): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    ...GIT_EXEC_DEFAULTS,
    env,
    encoding: "utf8",
  });
  return stdout;
}

function execGitWithStdinAsync(
  args: readonly string[],
  input: string,
  env: NodeJS.ProcessEnv = gitSubprocessEnv(),
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      {
        ...GIT_EXEC_DEFAULTS,
        env,
        encoding: "utf8",
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(typeof stdout === "string" ? stdout : String(stdout));
      },
    );
    if (child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE if git exits early
      });
      child.stdin.end(input, "utf8");
    }
  });
}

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
const GIT_EXEC_DEFAULTS = {
  timeout: 15_000,
  maxBuffer: 10 * 1024 * 1024,
} as const;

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

export function getSpaceGitReposBaseDir(dbDir?: string): string {
  return (
    process.env["GIT_REPOS_DIR"] ||
    path.join(process.env["DATA_DIR"] || dbDir || path.join(process.cwd(), "data"), "git-repos")
  );
}

function resolveSpaceRepoPathWithSuffix(
  dbDir: string | undefined,
  namespace: string,
  slug: string,
  suffix: ".git" | ".space.git",
): string | null {
  const cleanNs = namespace.trim().toLowerCase().replace(/^@/, "");
  const cleanSlug = slug
    .trim()
    .toLowerCase()
    .replace(suffix === ".space.git" ? /(?:\.space)?\.git$/i : /\.git$/i, "");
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
  const baseDir = path.resolve(getSpaceGitReposBaseDir(dbDir));
  const resolved = path.resolve(baseDir, cleanNs, `${cleanSlug}${suffix}`);
  if (!resolved.startsWith(baseDir + path.sep)) {
    return null;
  }
  return resolved;
}

export function resolveSpaceGitRepoPath(dbDir: string | undefined, namespace: string, slug: string): string | null {
  return resolveSpaceRepoPathWithSuffix(dbDir, namespace, slug, ".git");
}

export function resolveSpaceMetaGitRepoPath(dbDir: string | undefined, namespace: string, slug: string): string | null {
  return resolveSpaceRepoPathWithSuffix(dbDir, namespace, slug, ".space.git");
}

function applyBareRepoSecurityConfig(repoPath: string): void {
  applyHardenedRepoConfig(repoPath);
  const env = gitSubprocessEnv();
  for (const [key, value] of [
    ["core.bare", "true"],
    ["receive.denyDeleteCurrent", "true"],
  ] as const) {
    execFileSync("git", ["-C", repoPath, "config", key, value], {
      ...GIT_EXEC_DEFAULTS,
      env,
      stdio: "ignore",
    });
  }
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
        ...GIT_EXEC_DEFAULTS,
        env: gitSubprocessEnv(),
        stdio: "ignore",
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

export interface SpaceMetaGitVaultInitOptions {
  dbDir?: string | undefined;
  namespace: string;
  slug: string;
  spaceName: string;
  defaultBranch?: string | undefined;
}

/**
 * Ensures the sidecar Meta Git Vault (`<slug>.space.git`) for a Space exists on disk,
 * is hardened, and contains an initial commit with Living Docs / RLVR / AI / PLM directories.
 */
export function ensureSpaceMetaGitVaultInitialized(opts: SpaceMetaGitVaultInitOptions): {
  repoPath: string | null;
  headCommitSha: string;
} {
  const repoPath = resolveSpaceMetaGitRepoPath(opts.dbDir, opts.namespace, opts.slug);
  const fallbackSha = crypto
    .createHash("sha256")
    .update(`space-meta:${opts.namespace}/${opts.slug}:${Date.now()}`)
    .digest("hex");

  if (!repoPath) {
    return { repoPath: null, headCommitSha: fallbackSha };
  }

  let headCommitSha = fallbackSha;
  try {
    const parentDir = path.dirname(repoPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    const defaultBranch = assertSafeGitRef(opts.defaultBranch || "main", "defaultBranch");
    const env = gitSubprocessEnv();

    if (!fs.existsSync(repoPath)) {
      execFileSync("git", ["init", "--bare", `--initial-branch=${defaultBranch}`, "--", repoPath], {
        ...GIT_EXEC_DEFAULTS,
        env,
        stdio: "ignore",
      });
    }
    applyBareRepoSecurityConfig(repoPath);

    let hasCommits = false;
    try {
      const revList = execFileSync("git", ["-C", repoPath, "rev-list", "-n", "1", "--all"], {
        ...GIT_EXEC_DEFAULTS,
        env,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      hasCommits = SHA40_RE.test(revList);
    } catch {
      hasCommits = false;
    }

    if (!hasCommits) {
      const committedSha = commitFilesToBareGitVault({
        repoPath,
        branch: defaultBranch,
        message: "feat: initialize Space Sidecar Meta Git Vault",
        files: {
          "README.md": `# ${opts.spaceName} — Space Metadata Vault\n\nDedicated sidecar Git vault for Living Docs (\`docs/\`), RLVR tasks & hidden harnesses (\`rlvr/\`), AI recipes (\`ai/\`), and PLM snapshots (\`plm/\`).\n`,
          "docs/.gitkeep": "",
          "rlvr/.gitkeep": "",
          "ai/.gitkeep": "",
          "plm/.gitkeep": "",
        },
      });
      if (committedSha && SHA40_RE.test(committedSha)) {
        headCommitSha = committedSha;
      }
    } else {
      try {
        const currentHead = execFileSync("git", ["-C", repoPath, "rev-parse", "--verify", "--end-of-options", "HEAD"], {
          ...GIT_EXEC_DEFAULTS,
          env,
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (SHA40_RE.test(currentHead)) {
          headCommitSha = currentHead;
        }
      } catch {
        // Keep fallbackSha if HEAD cannot be resolved
      }
    }
  } catch {
    // Non-fatal in restricted/sandbox environments where git binary may not be available
  }

  return { repoPath, headCommitSha };
}

function relocateResolvedVault(oldPath: string | null, newPath: string | null): string | null {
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

/**
 * Atomically relocates a Space's bare Git Vault when ownership is transferred
 * between a User Profile and an Organization.
 */
export function relocateSpaceGitVault(
  dbDir: string | undefined,
  oldNamespace: string,
  newNamespace: string,
  oldSlug: string,
  newSlug?: string,
): string | null {
  const oldPath = resolveSpaceGitRepoPath(dbDir, oldNamespace, oldSlug);
  const newPath = resolveSpaceGitRepoPath(dbDir, newNamespace, newSlug || oldSlug);
  return relocateResolvedVault(oldPath, newPath);
}

/**
 * Atomically relocates a Space's sidecar Meta Git Vault (`<slug>.space.git`)
 * when ownership is transferred or slug changes.
 */
export function relocateSpaceMetaGitVault(
  dbDir: string | undefined,
  oldNamespace: string,
  oldSlug: string,
  newNamespace: string,
  newSlug?: string,
): string | null {
  const oldPath = resolveSpaceMetaGitRepoPath(dbDir, oldNamespace, oldSlug);
  const newPath = resolveSpaceMetaGitRepoPath(dbDir, newNamespace, newSlug || oldSlug);
  return relocateResolvedVault(oldPath, newPath);
}

/**
 * Validates an external Git repository URL for Space import / upstream sync.
 * Allows `https://` URLs (validated against SSRF) and, only when `allowLocalProtocol`
 * is explicitly enabled (test mode), `file://` or existing local directory paths.
 */
export function validateExternalGitSourceUrl(rawSourceUrl: string, allowLocalProtocol = false): string {
  if (typeof rawSourceUrl !== "string") {
    throw new Error("Invalid sourceUrl");
  }
  const sourceUrl = rawSourceUrl.trim();
  if (
    !sourceUrl ||
    sourceUrl.startsWith("-") ||
    hasControlChar(sourceUrl) ||
    /^[a-zA-Z0-9+.-]+::/i.test(sourceUrl) ||
    /\bext::/i.test(sourceUrl)
  ) {
    throw new Error("Unsafe sourceUrl");
  }
  if (sourceUrl.toLowerCase().startsWith("https://")) {
    assertSafePublicUrl(sourceUrl);
    return sourceUrl;
  }
  if (allowLocalProtocol) {
    if (sourceUrl.toLowerCase().startsWith("file://")) {
      let parsed: URL;
      try {
        parsed = new URL(sourceUrl);
      } catch {
        throw new Error("Invalid file:// sourceUrl");
      }
      if (parsed.protocol !== "file:") {
        throw new Error("Invalid file:// sourceUrl");
      }
      const fsPath = fileURLToPath(parsed);
      if (!fs.existsSync(fsPath) || !fs.statSync(fsPath).isDirectory()) {
        throw new Error("Local file:// repository directory does not exist");
      }
      return sourceUrl;
    }
    if (
      !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(sourceUrl) &&
      fs.existsSync(sourceUrl) &&
      fs.statSync(sourceUrl).isDirectory()
    ) {
      return sourceUrl;
    }
  }
  throw new Error("Unsafe or unsupported sourceUrl protocol");
}

function resolveDefaultBranchAndHeadSha(
  repoPath: string,
  requestedBranch: string | undefined,
  fallbackId: string,
): { defaultBranch: string; headCommitSha: string } {
  const execEnv = gitSubprocessEnv();
  const branchesOut = execFileSync("git", ["-C", repoPath, "for-each-ref", "--format=%(refname:short)", "refs/heads"], {
    ...GIT_EXEC_DEFAULTS,
    env: execEnv,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  const branches = branchesOut
    ? branchesOut
        .split("\n")
        .map((b) => b.trim())
        .filter(Boolean)
    : [];

  let symHead = "";
  try {
    symHead = execFileSync("git", ["-C", repoPath, "symbolic-ref", "--short", "HEAD"], {
      ...GIT_EXEC_DEFAULTS,
      env: execEnv,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    symHead = "";
  }

  let defaultBranch = symHead && branches.includes(symHead) ? symHead : branches[0] || symHead || "main";
  if (requestedBranch && requestedBranch.trim()) {
    const requested = assertSafeGitRef(requestedBranch.trim().replace(/^refs\/heads\//, ""), "defaultBranch");
    if (branches.includes(requested)) {
      defaultBranch = requested;
    }
  }
  if (branches.includes(defaultBranch) && defaultBranch !== symHead) {
    execFileSync("git", ["-C", repoPath, "symbolic-ref", "--", "HEAD", `refs/heads/${defaultBranch}`], {
      ...GIT_EXEC_DEFAULTS,
      env: execEnv,
      stdio: "ignore",
    });
  }

  let headCommitSha = crypto.createHash("sha256").update(`${fallbackId}:${Date.now()}`).digest("hex");
  for (const candidateRef of [`refs/heads/${defaultBranch}`, "HEAD"]) {
    try {
      const sha = execFileSync("git", ["-C", repoPath, "rev-parse", "--verify", "--end-of-options", candidateRef], {
        ...GIT_EXEC_DEFAULTS,
        env: execEnv,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (SHA40_RE.test(sha)) {
        headCommitSha = sha;
        break;
      }
    } catch {
      // Try next candidate
    }
  }

  return { defaultBranch, headCommitSha };
}

/**
 * Imports an external Git repository into a Space's primary bare Git Vault (`<slug>.git`)
 * via an atomic clone-and-swap, leaving the sidecar `<slug>.space.git` vault untouched.
 */
export function importExternalGitRepoToSpaceVault(opts: {
  dbDir?: string | undefined;
  namespace: string;
  slug: string;
  sourceUrl: string;
  defaultBranch?: string | undefined;
  allowLocalProtocol?: boolean | undefined;
}): { repoPath: string; defaultBranch: string; headCommitSha: string } {
  const repoPath = resolveSpaceGitRepoPath(opts.dbDir, opts.namespace, opts.slug);
  if (!repoPath) {
    throw new Error("Invalid Space repository path");
  }

  const allowLocal = Boolean(opts.allowLocalProtocol);
  const sourceUrl = validateExternalGitSourceUrl(opts.sourceUrl, allowLocal);

  const parentDir = path.dirname(repoPath);
  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true });
  }

  const tmpPath = `${repoPath}.import-${crypto.randomBytes(6).toString("hex")}.tmp`;
  const cloneEnv: NodeJS.ProcessEnv = {
    ...gitSubprocessEnv(),
    GIT_ALLOW_PROTOCOL: allowLocal ? "file:https" : "https",
  };

  try {
    execFileSync("git", ["clone", "--bare", "--", sourceUrl, tmpPath], {
      timeout: 60_000,
      maxBuffer: GIT_EXEC_DEFAULTS.maxBuffer,
      env: cloneEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    applyBareRepoSecurityConfig(tmpPath);

    const { defaultBranch, headCommitSha } = resolveDefaultBranchAndHeadSha(
      tmpPath,
      opts.defaultBranch,
      `space-import:${opts.namespace}/${opts.slug}`,
    );

    const backupPath = fs.existsSync(repoPath) ? `${repoPath}.bak-${crypto.randomBytes(6).toString("hex")}` : null;
    if (backupPath) {
      fs.renameSync(repoPath, backupPath);
    }
    try {
      fs.renameSync(tmpPath, repoPath);
    } catch (swapErr) {
      if (backupPath && fs.existsSync(backupPath) && !fs.existsSync(repoPath)) {
        try {
          fs.renameSync(backupPath, repoPath);
        } catch {
          // Best-effort rollback
        }
      }
      throw swapErr;
    }
    if (backupPath && fs.existsSync(backupPath)) {
      try {
        fs.rmSync(backupPath, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of backup
      }
    }

    return { repoPath, defaultBranch, headCommitSha };
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.rmSync(tmpPath, { recursive: true, force: true });
      }
    } catch {
      // Best-effort cleanup of temp clone directory
    }
    throw err;
  }
}

/**
 * Fetches updates from an external upstream Git repository into a Space's primary bare Git Vault (`<slug>.git`)
 * with hardened protocol restrictions, leaving any sidecar `<slug>.space.git` vault untouched.
 */
export function syncSpaceUpstreamGitRepo(opts: {
  repoPath: string;
  upstreamUrl: string;
  defaultBranch?: string | undefined;
  allowLocalProtocol?: boolean | undefined;
}): { repoPath: string; defaultBranch: string; headCommitSha: string } {
  if (!opts.repoPath || !fs.existsSync(opts.repoPath)) {
    throw new Error("Space primary Git repository does not exist on disk");
  }
  const resolvedRepoPath = path.resolve(opts.repoPath);
  if (/\.space\.git$/i.test(resolvedRepoPath)) {
    throw new Error("Cannot sync upstream repository into a sidecar Meta Git vault");
  }

  const allowLocal = Boolean(opts.allowLocalProtocol);
  const upstreamUrl = validateExternalGitSourceUrl(opts.upstreamUrl, allowLocal);

  const fetchEnv: NodeJS.ProcessEnv = {
    ...gitSubprocessEnv(),
    GIT_ALLOW_PROTOCOL: allowLocal ? "file:https" : "https",
  };

  execFileSync("git", ["-C", resolvedRepoPath, "fetch", "--prune", "--", upstreamUrl, "+refs/heads/*:refs/heads/*"], {
    timeout: 60_000,
    maxBuffer: GIT_EXEC_DEFAULTS.maxBuffer,
    env: fetchEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  applyBareRepoSecurityConfig(resolvedRepoPath);

  const { defaultBranch, headCommitSha } = resolveDefaultBranchAndHeadSha(
    resolvedRepoPath,
    opts.defaultBranch,
    `space-sync:${resolvedRepoPath}`,
  );

  return { repoPath: resolvedRepoPath, defaultBranch, headCommitSha };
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
    let branchOldSha: string | null = null;
    try {
      const parentOut = execFileSync(
        "git",
        ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", `refs/heads/${branch}`],
        {
          ...GIT_EXEC_DEFAULTS,
          env,
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "ignore"],
        },
      ).trim();
      if (SHA40_RE.test(parentOut)) {
        parentSha = parentOut;
        branchOldSha = parentOut;
      }
    } catch {
      // Target branch doesn't exist yet; if default branch (or HEAD) exists, branch off from it!
      try {
        const baseOut = execFileSync(
          "git",
          ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", "HEAD"],
          {
            ...GIT_EXEC_DEFAULTS,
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
          ...GIT_EXEC_DEFAULTS,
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
        ...GIT_EXEC_DEFAULTS,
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
          ...GIT_EXEC_DEFAULTS,
          env: envWithIndex,
          stdio: "ignore",
        },
      );
    }

    const treeSha = execFileSync("git", ["-C", opts.repoPath, "write-tree"], {
      ...GIT_EXEC_DEFAULTS,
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
      ...GIT_EXEC_DEFAULTS,
      env,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!SHA40_RE.test(commitSha)) {
      return null;
    }

    const expectedOldSha = branchOldSha ?? "0000000000000000000000000000000000000000";
    execFileSync("git", ["-C", opts.repoPath, "update-ref", "--", `refs/heads/${branch}`, commitSha, expectedOldSha], {
      ...GIT_EXEC_DEFAULTS,
      env,
      stdio: "ignore",
    });

    // Only update symbolic-ref HEAD if committing to main/master or HEAD is unborn
    if (branch === "main" || branch === "master") {
      try {
        execFileSync("git", ["-C", opts.repoPath, "symbolic-ref", "--", "HEAD", `refs/heads/${branch}`], {
          ...GIT_EXEC_DEFAULTS,
          env,
          stdio: "ignore",
        });
      } catch {
        // HEAD symbolic-ref update is best-effort
      }
    } else {
      try {
        execFileSync("git", ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", "HEAD"], {
          ...GIT_EXEC_DEFAULTS,
          env,
          stdio: "ignore",
        });
      } catch {
        // If HEAD was unborn, set it
        try {
          execFileSync("git", ["-C", opts.repoPath, "symbolic-ref", "--", "HEAD", `refs/heads/${branch}`], {
            ...GIT_EXEC_DEFAULTS,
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

interface GitTreeDirNode {
  files: Map<string, { mode: string; sha: string }>;
  dirs: Map<string, GitTreeDirNode>;
}

async function writeGitTreeDirAsync(repoPath: string, node: GitTreeDirNode, env: NodeJS.ProcessEnv): Promise<string> {
  const entries: string[] = [];
  for (const [name, file] of node.files) {
    entries.push(`${file.mode} blob ${file.sha}\t${name}\0`);
  }
  for (const [dirName, subNode] of node.dirs) {
    const subTreeSha = await writeGitTreeDirAsync(repoPath, subNode, env);
    entries.push(`040000 tree ${subTreeSha}\t${dirName}\0`);
  }
  const treeSha = (await execGitWithStdinAsync(["-C", repoPath, "mktree", "-z"], entries.join(""), env)).trim();
  if (!SHA40_RE.test(treeSha)) {
    throw new Error("Invalid tree SHA produced by git mktree");
  }
  return treeSha;
}

/**
 * Non-blocking async variant of `commitFilesToBareGitVault`.
 * Serialized per bare repository via `withSpaceGitRepoLock` and committed using
 * `hash-object`, `mktree`, `commit-tree`, and `update-ref` with `<oldSha>` CAS.
 */
export async function commitFilesToBareGitVaultAsync(opts: SpaceGitCommitOptions): Promise<string | null> {
  if (!opts.repoPath) return null;

  return withSpaceGitRepoLock(opts.repoPath, async () => {
    if (!(await pathExistsAsync(opts.repoPath))) return null;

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

    try {
      const rawBranch = assertSafeGitRef(opts.branch || "main", "branch");
      const branch = assertSafeGitRef(rawBranch.replace(/^refs\/heads\//, ""), "branch");

      let parentSha: string | null = null;
      let branchOldSha: string | null = null;
      try {
        const parentOut = (
          await execGitAsync(
            ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", `refs/heads/${branch}`],
            env,
          )
        ).trim();
        if (SHA40_RE.test(parentOut)) {
          parentSha = parentOut;
          branchOldSha = parentOut;
        }
      } catch {
        try {
          const baseOut = (
            await execGitAsync(["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", "HEAD"], env)
          ).trim();
          if (SHA40_RE.test(baseOut)) {
            parentSha = baseOut;
          }
        } catch {
          // Branch ref does not exist yet; create an initial root commit
        }
      }

      const blobEntries = new Map<string, { mode: string; sha: string }>();
      if (parentSha) {
        try {
          const lsTreeOut = await execGitAsync(["-C", opts.repoPath, "ls-tree", "-r", "-z", "--", parentSha], env);
          for (const record of lsTreeOut.split("\0")) {
            if (!record) continue;
            const tabIdx = record.indexOf("\t");
            if (tabIdx === -1) continue;
            const meta = record.slice(0, tabIdx);
            const entryPath = record.slice(tabIdx + 1);
            const [mode, type, sha] = meta.split(" ");
            if (type === "blob" && mode && sha && SHA40_RE.test(sha) && entryPath) {
              blobEntries.set(entryPath, { mode, sha });
            }
          }
        } catch {
          // Proceed with empty base tree if parent tree cannot be read
        }
      }

      const fileEntries: [string, string][] = Array.isArray(opts.files)
        ? opts.files.map((f: { path: string; content: string }) => [f.path, f.content])
        : Object.entries(opts.files);

      for (const [filePath, content] of fileEntries) {
        const cleanPath = assertSafeGitPath(filePath, "file path");
        const blobSha = (
          await execGitWithStdinAsync(["-C", opts.repoPath, "hash-object", "-w", "--stdin"], content, env)
        ).trim();
        if (!SHA40_RE.test(blobSha)) {
          return null;
        }

        const segments = cleanPath.split("/");
        for (let i = 1; i < segments.length; i++) {
          blobEntries.delete(segments.slice(0, i).join("/"));
        }
        const prefix = `${cleanPath}/`;
        for (const existingPath of [...blobEntries.keys()]) {
          if (existingPath.startsWith(prefix)) {
            blobEntries.delete(existingPath);
          }
        }

        blobEntries.set(cleanPath, { mode: "100644", sha: blobSha });
      }

      const rootTree: GitTreeDirNode = { files: new Map(), dirs: new Map() };
      for (const [entryPath, entry] of blobEntries) {
        const parts = entryPath.split("/");
        let current = rootTree;
        for (let i = 0; i < parts.length - 1; i++) {
          const dirName = parts[i]!;
          let nextDir = current.dirs.get(dirName);
          if (!nextDir) {
            nextDir = { files: new Map(), dirs: new Map() };
            current.dirs.set(dirName, nextDir);
          }
          current = nextDir;
        }
        const fileName = parts[parts.length - 1]!;
        current.files.set(fileName, entry);
      }

      const treeSha = await writeGitTreeDirAsync(opts.repoPath, rootTree, env);

      const commitArgs = ["-C", opts.repoPath, "commit-tree", treeSha, "-m", opts.message];
      if (parentSha) {
        commitArgs.push("-p", parentSha);
      }

      const commitSha = (await execGitAsync(commitArgs, env)).trim();
      if (!SHA40_RE.test(commitSha)) {
        return null;
      }

      const expectedOldSha = branchOldSha ?? "0000000000000000000000000000000000000000";
      await execGitAsync(
        ["-C", opts.repoPath, "update-ref", "--", `refs/heads/${branch}`, commitSha, expectedOldSha],
        env,
      );

      if (branch === "main" || branch === "master") {
        try {
          await execGitAsync(["-C", opts.repoPath, "symbolic-ref", "--", "HEAD", `refs/heads/${branch}`], env);
        } catch {
          // HEAD symbolic-ref update is best-effort
        }
      } else {
        try {
          await execGitAsync(["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", "HEAD"], env);
        } catch {
          try {
            await execGitAsync(["-C", opts.repoPath, "symbolic-ref", "--", "HEAD", `refs/heads/${branch}`], env);
          } catch {
            // HEAD symbolic-ref update is best-effort
          }
        }
      }

      return commitSha;
    } catch {
      return null;
    }
  });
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
      ...GIT_EXEC_DEFAULTS,
      env,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();

    if (!SHA40_RE.test(sha)) {
      return { success: false, error: `Base ref '${fromRef}' not found in repository` };
    }

    execFileSync("git", ["-C", opts.repoPath, "branch", "--", cleanBranch, sha], {
      ...GIT_EXEC_DEFAULTS,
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
      ...GIT_EXEC_DEFAULTS,
      env: gitSubprocessEnv(),
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

/**
 * Non-blocking async variant of `readSpaceGitFileAtRef`.
 */
export async function readSpaceGitFileAtRefAsync(opts: {
  repoPath: string;
  ref: string;
  filePath: string;
}): Promise<string | null> {
  if (!opts.repoPath || !(await pathExistsAsync(opts.repoPath))) return null;
  try {
    const safeRef = assertSafeGitRef(opts.ref, "ref");
    const cleanPath = assertSafeGitPath(opts.filePath, "filePath");
    return await execGitAsync(["-C", opts.repoPath, "show", "--end-of-options", `${safeRef}:${cleanPath}`]);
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
      ...GIT_EXEC_DEFAULTS,
      env,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const targetSha = execFileSync(
      "git",
      ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", targetRef],
      {
        ...GIT_EXEC_DEFAULTS,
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
        ...GIT_EXEC_DEFAULTS,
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
      ...GIT_EXEC_DEFAULTS,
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
        ...GIT_EXEC_DEFAULTS,
        env,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    const sourceSha = execFileSync(
      "git",
      ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", `refs/heads/${sourceBranch}`],
      {
        ...GIT_EXEC_DEFAULTS,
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
        ...GIT_EXEC_DEFAULTS,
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
        ...GIT_EXEC_DEFAULTS,
        env,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    if (!SHA40_RE.test(commitSha)) {
      return { success: false, error: "Failed to create merge commit" };
    }

    // Update target branch ref atomically with compare-and-swap on targetSha
    execFileSync("git", ["-C", opts.repoPath, "update-ref", "--", `refs/heads/${targetBranch}`, commitSha, targetSha], {
      ...GIT_EXEC_DEFAULTS,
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
 * Non-blocking async variant of `mergeSpaceGitBranches`.
 * Serialized per bare repository via `withSpaceGitRepoLock` and updated with `<oldSha>` CAS.
 */
export async function mergeSpaceGitBranchesAsync(opts: {
  repoPath: string;
  sourceBranch: string;
  targetBranch: string;
  message: string;
  authorName?: string | undefined;
  authorEmail?: string | undefined;
}): Promise<{ success: boolean; commitSha?: string; error?: string }> {
  if (!opts.repoPath) {
    return { success: false, error: "Repository does not exist" };
  }

  return withSpaceGitRepoLock(opts.repoPath, async () => {
    if (!(await pathExistsAsync(opts.repoPath))) {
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

      const targetSha = (
        await execGitAsync(
          ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", `refs/heads/${targetBranch}`],
          env,
        )
      ).trim();
      const sourceSha = (
        await execGitAsync(
          ["-C", opts.repoPath, "rev-parse", "--verify", "--end-of-options", `refs/heads/${sourceBranch}`],
          env,
        )
      ).trim();

      if (!SHA40_RE.test(targetSha) || !SHA40_RE.test(sourceSha)) {
        return {
          success: false,
          error: `Invalid refs for merge: ${targetBranch} (${targetSha}) or ${sourceBranch} (${sourceSha})`,
        };
      }

      const mergeTreeOut = (
        await execGitAsync(["-C", opts.repoPath, "merge-tree", "--write-tree", "--", targetSha, sourceSha], env)
      ).trim();

      const mergedTreeSha = mergeTreeOut.split("\n")[0]?.trim();
      if (!mergedTreeSha || !SHA40_RE.test(mergedTreeSha)) {
        return { success: false, error: "Merge conflict detected during 3-way tree merge" };
      }

      const commitSha = (
        await execGitAsync(
          ["-C", opts.repoPath, "commit-tree", mergedTreeSha, "-p", targetSha, "-p", sourceSha, "-m", opts.message],
          env,
        )
      ).trim();
      if (!SHA40_RE.test(commitSha)) {
        return { success: false, error: "Failed to create merge commit" };
      }

      await execGitAsync(
        ["-C", opts.repoPath, "update-ref", "--", `refs/heads/${targetBranch}`, commitSha, targetSha],
        env,
      );

      return { success: true, commitSha };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });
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
        ...GIT_EXEC_DEFAULTS,
        env,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();

    if (!SHA40_RE.test(targetSha)) {
      return { success: false, error: `Target ref '${targetRef}' not found in repository` };
    }

    execFileSync("git", ["-C", opts.repoPath, "tag", "-a", "-m", opts.message, "--", tagName, targetSha], {
      ...GIT_EXEC_DEFAULTS,
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });

    return { success: true, tagSha: targetSha };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, error: msg };
  }
}
