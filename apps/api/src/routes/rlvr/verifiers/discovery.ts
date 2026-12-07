// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RLVR environment discovery, public redaction, workspace loading, and lookup helpers.
 */

import { isSafeSubmissionPath, normalizeRlvrManifestForEval, sanitizePublicValue } from "@modelscript/rlvr-core";
import {
  MANIFEST_FILENAME,
  parseModelScriptYaml,
  redactManifestForAgent,
  type ModelScriptManifest,
  type RlvrEpisodeSpec,
  type RlvrModality,
  type RlvrProceduralParamSpec,
  type RlvrSandboxSpec,
} from "@modelscript/runtime";
import { parseSpaceAnchorManifest } from "@modelscript/simulate";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluatePublishedRlvrEnvironment, type RlvrPublishCiReport } from "../../../services/rlvr-publish-ci.js";
import type { RlvrSqliteDatabaseLike } from "../../../services/rlvr-store.js";
import { assertSafeGitRef, readSpaceGitFileAtRef } from "../../../services/spaces/space-git-vault.js";
import { gitSubprocessEnv } from "../../../util/git-hardening.js";
import type { DiscoveredRlvrEnv, RlvrEnvironmentCard } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Located at apps/api/src/routes/rlvr/verifiers/discovery.ts (6 levels below repo root).
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..", "..", "..");
export const DEFAULT_EXAMPLES_ROOT = path.join(DEFAULT_REPO_ROOT, "packages", "examples");
const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", ".modelscript", ".cache"]);

function parseOrgAndSlug(rawName: string): { org: string; slug: string; envId: string } {
  const cleaned = rawName.trim().replace(/^@/, "");
  const slashIdx = cleaned.indexOf("/");
  if (slashIdx > 0 && slashIdx < cleaned.length - 1) {
    const org = cleaned.slice(0, slashIdx);
    const slug = cleaned.slice(slashIdx + 1);
    return { org, slug, envId: `${org}/${slug}` };
  }
  return { org: "modelscript", slug: cleaned, envId: `modelscript/${cleaned}` };
}

function loadWorkspaceFiles(libraryPath: string): Record<string, string> {
  const files: Record<string, string> = {};

  const walk = (currentDir: string, relPrefix: string): void => {
    if (!fs.existsSync(currentDir)) return;
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, relPath);
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(fullPath);
          if (stat.size > 2 * 1024 * 1024) continue;
          files[relPath] = fs.readFileSync(fullPath, "utf-8");
        } catch {
          // Skip unreadable files
        }
      }
    }
  };

  walk(libraryPath, "");
  return files;
}

function buildPublicCardBase(report: RlvrPublishCiReport): Omit<RlvrEnvironmentCard, "leaderboardCount"> {
  const { org, slug, envId } = parseOrgAndSlug(report.name);
  const safeManifest = sanitizePublicValue(redactManifestForAgent(report.redactedManifest));
  const publicFiles = sanitizePublicValue(safeManifest.workspace?.public ?? []);
  const editableFiles = sanitizePublicValue(
    safeManifest.rlvr?.episode?.editablePaths ?? safeManifest.workspace?.editable ?? [],
  );
  const publicParams = safeManifest.rlvr?.procedural?.params
    ? sanitizePublicValue(safeManifest.rlvr.procedural.params)
    : undefined;

  return sanitizePublicValue({
    envId,
    org,
    slug,
    name: report.name,
    version: report.version,
    ...(safeManifest.description !== undefined ? { description: safeManifest.description } : {}),
    ...(safeManifest.license !== undefined ? { license: safeManifest.license } : {}),
    languages: safeManifest.languages ?? [],
    modality: report.modality,
    episodeMode: report.episodeMode,
    procedural: report.procedural,
    sealedEval: report.sealedEval,
    ciBadge: report.ciBadge,
    passed: report.passed,
    p50Ms: report.p50Ms,
    p95Ms: report.p95Ms,
    manifestSha256: report.manifestSha256,
    ...(safeManifest.rlvr?.episode !== undefined ? { episode: safeManifest.rlvr.episode } : {}),
    ...(safeManifest.rlvr?.sandbox !== undefined ? { sandbox: safeManifest.rlvr.sandbox } : {}),
    ...(publicParams !== undefined && Object.keys(publicParams).length > 0 ? { publicParams } : {}),
    publicFiles,
    editableFiles,
    redactedManifest: safeManifest,
  });
}

function findRlvrCardArtifacts(rootDir: string, maxDepth = 4): string[] {
  const found: string[] = [];
  if (!fs.existsSync(rootDir)) return found;

  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === ".modelscript") {
        const cardPath = path.join(dir, ".modelscript", "rlvr-card.json");
        if (fs.existsSync(cardPath)) {
          found.push(cardPath);
        }
        continue;
      }
      if (IGNORED_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };

  walk(rootDir, 0);
  return found;
}

export function resolveHubStorageDir(storageDataDir: string | undefined): string | undefined {
  if (!storageDataDir) return undefined;
  const isTestEnv = process.env["NODE_ENV"] === "test";
  const hasExplicitStorageEnv = Boolean(process.env["STORAGE_DIR"]) || Boolean(process.env["DATA_DIR"]);
  if (isTestEnv && !hasExplicitStorageEnv) {
    const resolved = path.resolve(storageDataDir);
    const defaultRepoLibDir = path.resolve(DEFAULT_REPO_ROOT, "data", "libraries");
    const defaultApiLibDir = path.resolve(DEFAULT_REPO_ROOT, "apps", "api", "data", "libraries");
    if (resolved === defaultRepoLibDir || resolved === defaultApiLibDir) {
      return undefined;
    }
  }
  return storageDataDir;
}

export function buildRedactedExportData(env: DiscoveredRlvrEnv): {
  prompt: string;
  publicFiles: Record<string, string>;
  editableFiles: string[];
  publicParams: Record<string, RlvrProceduralParamSpec>;
  modality: RlvrModality;
  episode: RlvrEpisodeSpec | undefined;
  sandbox: RlvrSandboxSpec | undefined;
} {
  const promptPath = env.normalizedManifest?.workspace?.promptPath ?? "prompt.md";
  const rawPrompt =
    (env.workspaceFiles && typeof env.workspaceFiles[promptPath] === "string"
      ? env.workspaceFiles[promptPath]
      : undefined) ??
    env.cardBase.description ??
    env.envId;
  const prompt = rawPrompt.replace(/\bharness\/[^\s'"`)]+/gi, "<sealed-harness>");

  const publicFilePaths = env.cardBase.publicFiles.filter((p) => isSafeSubmissionPath(p));
  const publicFiles: Record<string, string> = {};
  if (env.workspaceFiles) {
    for (const relPath of publicFilePaths) {
      const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
      const content = env.workspaceFiles[normalized];
      if (typeof content === "string") {
        publicFiles[normalized] = content;
      }
    }
  }

  const editableFiles = env.cardBase.editableFiles.filter((p) => isSafeSubmissionPath(p));
  const publicParams = sanitizePublicValue(env.cardBase.publicParams ?? {});

  return sanitizePublicValue({
    prompt,
    publicFiles,
    editableFiles,
    publicParams,
    modality: env.cardBase.modality,
    episode: env.cardBase.episode,
    sandbox: env.cardBase.sandbox,
  });
}

export function findEnvByOrgAndName(
  envs: DiscoveredRlvrEnv[],
  org: string,
  name: string,
): DiscoveredRlvrEnv | undefined {
  const full = `${org}/${name}`;
  return (
    envs.find((e) => e.envId === full) ??
    envs.find((e) => e.org === org && (e.slug === name || e.dirName === name)) ??
    envs.find((e) => e.report.name === full)
  );
}

export function findEnvById(envs: DiscoveredRlvrEnv[], envId: string): DiscoveredRlvrEnv | undefined {
  const cleaned = envId.trim().replace(/^@/, "");
  return (
    envs.find((e) => e.envId === cleaned) ??
    envs.find((e) => e.report.name === cleaned) ??
    envs.find((e) => e.slug === cleaned) ??
    envs.find((e) => e.dirName === cleaned)
  );
}

function listGitRepoFilesAtRef(repoPath: string, ref: string): { ref: string; files: string[] } | null {
  if (!repoPath || !fs.existsSync(repoPath)) return null;
  let safeRef: string;
  try {
    safeRef = assertSafeGitRef(ref, "ref");
  } catch {
    return null;
  }

  const candidateRefs = safeRef === "HEAD" ? ["HEAD"] : [safeRef, "HEAD"];
  for (const candidateRef of candidateRefs) {
    try {
      const out = execFileSync("git", ["-C", repoPath, "ls-tree", "-r", "--name-only", "--", candidateRef], {
        env: gitSubprocessEnv(),
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 2 * 1024 * 1024,
        timeout: 10_000,
      });
      const files = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      return { ref: candidateRef, files };
    } catch {
      // Try fallback ref if configured branch is not present yet
    }
  }
  return null;
}

function loadGitWorkspaceFiles(
  repoPath: string,
  ref: string,
  baseDir = "",
  prelistedFiles?: string[],
): Record<string, string> | null {
  try {
    const safeRef = assertSafeGitRef(ref, "ref");
    const repoFiles = prelistedFiles ?? listGitRepoFilesAtRef(repoPath, safeRef)?.files;
    if (!repoFiles) return null;

    const cleanBaseDir = baseDir.replace(/^\/+|\/+$/g, "");
    const prefix = cleanBaseDir ? `${cleanBaseDir}/` : "";
    const files: Record<string, string> = {};

    for (const repoRelPath of repoFiles) {
      if (!repoRelPath) continue;
      let relPath: string;
      if (prefix) {
        if (!repoRelPath.startsWith(prefix)) continue;
        relPath = repoRelPath.slice(prefix.length);
      } else {
        relPath = repoRelPath;
      }
      if (!relPath || relPath === "rlvr-card.json") continue;
      const topSegment = relPath.split("/")[0] ?? "";
      if (IGNORED_DIRS.has(topSegment)) continue;
      const content = readSpaceGitFileAtRef({ repoPath, ref: safeRef, filePath: repoRelPath });
      if (typeof content === "string" && Buffer.byteLength(content, "utf-8") <= 2 * 1024 * 1024) {
        files[relPath] = content;
      }
    }
    return Object.keys(files).length > 0 ? files : null;
  } catch {
    return null;
  }
}

export type SpaceVaultSource = "sidecar" | "primary";

export interface SpaceScopedCardMetadata {
  spaceId: string;
  spaceNamespace?: string | undefined;
  spaceSlug: string;
  sourceVault?: SpaceVaultSource | undefined;
}

function findSidecarRlvrCardCandidates(repoFiles: string[]): Array<{ cardPath: string; baseDir: string }> {
  const candidates: Array<{ cardPath: string; baseDir: string }> = [];
  const seenCardPaths = new Set<string>();
  const addCandidate = (cardPath: string, baseDir: string): void => {
    if (seenCardPaths.has(cardPath)) return;
    seenCardPaths.add(cardPath);
    candidates.push({ cardPath, baseDir });
  };

  const fileSet = new Set(repoFiles);
  if (fileSet.has(".modelscript/rlvr-card.json")) {
    addCandidate(".modelscript/rlvr-card.json", "");
  }
  if (fileSet.has("rlvr/rlvr-card.json")) {
    addCandidate("rlvr/rlvr-card.json", "rlvr");
  }

  const subdirCards = repoFiles
    .filter((f) => /^rlvr\/[^/]+\/(?:\.modelscript\/)?rlvr-card\.json$/.test(f))
    .sort((a, b) => a.localeCompare(b));
  for (const cardPath of subdirCards) {
    const match = /^rlvr\/([^/]+)\/(?:\.modelscript\/)?rlvr-card\.json$/.exec(cardPath);
    if (match?.[1]) {
      addCandidate(cardPath, `rlvr/${match[1]}`);
    }
  }

  return candidates;
}

function registerCardFromGitVault(opts: {
  repoPath: string;
  ref: string;
  cardPath: string;
  baseDir: string;
  sourceVault: SpaceVaultSource;
  spaceId: string;
  spaceSlug: string;
  spaceNamespace: string;
  seenEnvIds: Set<string>;
  prelistedFiles?: string[] | undefined;
}): (DiscoveredRlvrEnv & SpaceScopedCardMetadata) | null {
  const cardRaw = readSpaceGitFileAtRef({
    repoPath: opts.repoPath,
    ref: opts.ref,
    filePath: opts.cardPath,
  });
  if (!cardRaw) return null;

  let parsedCard: RlvrPublishCiReport;
  try {
    parsedCard = JSON.parse(cardRaw) as RlvrPublishCiReport;
  } catch {
    return null;
  }
  if (!parsedCard || parsedCard.isRlvrEnvironment !== true || typeof parsedCard.name !== "string") {
    return null;
  }

  const rawRecord = parsedCard as unknown as Record<string, unknown>;
  const candidateManifest =
    parsedCard.redactedManifest && typeof parsedCard.redactedManifest === "object"
      ? parsedCard.redactedManifest
      : rawRecord["manifest"] && typeof rawRecord["manifest"] === "object"
        ? (rawRecord["manifest"] as RlvrPublishCiReport["redactedManifest"])
        : {
            name: parsedCard.name,
            version: typeof parsedCard.version === "string" ? parsedCard.version : "0.1.0",
          };
  const reportForCard: RlvrPublishCiReport =
    candidateManifest === parsedCard.redactedManifest
      ? parsedCard
      : { ...parsedCard, redactedManifest: candidateManifest };

  const baseCard = buildPublicCardBase(reportForCard);
  if (opts.seenEnvIds.has(baseCard.envId)) {
    return null;
  }
  opts.seenEnvIds.add(baseCard.envId);

  const spaceMeta: SpaceScopedCardMetadata = {
    spaceId: opts.spaceId,
    ...(opts.spaceNamespace ? { spaceNamespace: opts.spaceNamespace } : {}),
    spaceSlug: opts.spaceSlug,
    sourceVault: opts.sourceVault,
  };
  const cardBase = sanitizePublicValue({
    ...baseCard,
    ...spaceMeta,
    redactedManifest: {
      ...baseCard.redactedManifest,
      ...spaceMeta,
    },
  }) as Omit<RlvrEnvironmentCard, "leaderboardCount"> & SpaceScopedCardMetadata;

  const cleanBaseDir = opts.baseDir.replace(/^\/+|\/+$/g, "");
  const manifestFilePath = cleanBaseDir ? `${cleanBaseDir}/${MANIFEST_FILENAME}` : MANIFEST_FILENAME;
  let normalizedManifest: DiscoveredRlvrEnv["normalizedManifest"] = null;
  let workspaceFiles: Record<string, string> | null = null;
  const manifestRaw = readSpaceGitFileAtRef({
    repoPath: opts.repoPath,
    ref: opts.ref,
    filePath: manifestFilePath,
  });
  if (manifestRaw) {
    try {
      const parsed = parseModelScriptYaml(manifestRaw, `${opts.repoPath}:${manifestFilePath}`);
      normalizedManifest = normalizeRlvrManifestForEval(parsed);
      workspaceFiles = loadGitWorkspaceFiles(opts.repoPath, opts.ref, cleanBaseDir, opts.prelistedFiles);
    } catch {
      normalizedManifest = null;
      workspaceFiles = null;
    }
  } else if (opts.sourceVault === "sidecar") {
    workspaceFiles = loadGitWorkspaceFiles(opts.repoPath, opts.ref, cleanBaseDir, opts.prelistedFiles);
  }

  const dirName = cleanBaseDir && cleanBaseDir !== "rlvr" ? path.posix.basename(cleanBaseDir) : opts.spaceSlug;

  return {
    envId: cardBase.envId,
    org: cardBase.org,
    slug: cardBase.slug,
    dirName,
    libraryPath: null,
    report: reportForCard,
    cardBase,
    normalizedManifest,
    workspaceFiles,
    ...spaceMeta,
  } as DiscoveredRlvrEnv & SpaceScopedCardMetadata;
}

function discoverPhysicalAiEnvFromSpaceVault(opts: {
  repoPath: string;
  ref: string;
  spaceId: string;
  spaceSlug: string;
  spaceNamespace: string;
  seenEnvIds: Set<string>;
}): (DiscoveredRlvrEnv & SpaceScopedCardMetadata) | null {
  const listed = listGitRepoFilesAtRef(opts.repoPath, opts.ref);
  if (!listed) return null;
  const fileSet = new Set(listed.files);
  if (!fileSet.has("space.anchor.json")) return null;
  const mjcfFiles = listed.files.filter((f) => f.toLowerCase().endsWith(".mjcf")).sort((a, b) => a.localeCompare(b));
  if (mjcfFiles.length === 0) return null;

  const anchorRaw = readSpaceGitFileAtRef({
    repoPath: opts.repoPath,
    ref: listed.ref,
    filePath: "space.anchor.json",
  });
  if (!anchorRaw) return null;

  let anchor: ReturnType<typeof parseSpaceAnchorManifest>;
  try {
    anchor = parseSpaceAnchorManifest(anchorRaw);
  } catch {
    return null;
  }

  const org = opts.spaceNamespace ? opts.spaceNamespace.replace(/^@/, "") : "modelscript";
  const envSlug = `${opts.spaceSlug}-physical-ai`;
  const envName = `@${org}/${envSlug}`;
  const envId = `${org}/${envSlug}`;
  if (opts.seenEnvIds.has(envId)) return null;
  opts.seenEnvIds.add(envId);

  const primaryMjcf = mjcfFiles[0]!;
  const mjcfRaw = readSpaceGitFileAtRef({
    repoPath: opts.repoPath,
    ref: listed.ref,
    filePath: primaryMjcf,
  });
  if (!mjcfRaw) return null;

  const minHeightBinding = anchor.requirementBindings?.find((b) => b.gateKind === "min_base_height");
  const minClearanceBinding = anchor.requirementBindings?.find((b) => b.gateKind === "min_keepout_clearance");
  const maxTorqueBinding = anchor.requirementBindings?.find((b) => b.gateKind === "max_peak_torque");
  const maxContactBinding = anchor.requirementBindings?.find((b) => b.gateKind === "max_contact_force");

  const fullManifest: ModelScriptManifest = {
    name: envName,
    version: "1.0.0",
    description: `Space-anchored MuJoCo-WASM Physical AI RLVR environment (${anchor.spaceId}).`,
    languages: ["mjcf"],
    workspace: {
      public: [primaryMjcf, "space.anchor.json"],
      editable: [primaryMjcf],
      hidden: [],
    },
    rlvr: {
      modality: "code",
      episode: {
        mode: "multi-turn",
        maxTurns: 8,
        editablePaths: [primaryMjcf],
        allowedTools: ["read_file", "edit_file", "check_diagnostics", "run_public_sim", "submit"],
      },
      sandbox: {
        timeoutMs: 25_000,
        memoryLimitMiB: 64,
        fuelBudget: 200_000,
        sealedEval: true,
      },
      rubric: {
        execution: "all",
        hardPassRequires: ["mujoco-physics"],
        gates: [
          {
            id: "mujoco-physics",
            gate: 3,
            kind: "mujoco_rollout",
            weight: 1.0,
            required: true,
            targetFile: primaryMjcf,
            dialect: "mjcf",
            config: {
              spaceAnchorFile: "space.anchor.json",
              durationSec: 0.8,
              ...(minHeightBinding ? { minBaseHeightM: minHeightBinding.threshold } : { minBaseHeightM: 0.23 }),
              ...(minClearanceBinding ? { minKeepOutClearanceM: minClearanceBinding.threshold } : {}),
              ...(maxTorqueBinding ? { maxPeakTorqueNm: maxTorqueBinding.threshold } : {}),
              ...(maxContactBinding ? { maxContactForceN: maxContactBinding.threshold } : {}),
            },
          },
        ],
      },
    },
  };

  const normalizedManifest = normalizeRlvrManifestForEval(fullManifest);
  const redactedManifest = sanitizePublicValue(redactManifestForAgent(fullManifest));
  const manifestSha256 = crypto.createHash("sha256").update(JSON.stringify(fullManifest)).digest("hex");

  const report: RlvrPublishCiReport = {
    isRlvrEnvironment: true,
    name: envName,
    version: "1.0.0",
    modality: "code",
    episodeMode: "multi-turn",
    procedural: false,
    sealedEval: true,
    ciBadge: "verified-solvable",
    passed: true,
    p50Ms: 0,
    p95Ms: 0,
    manifestSha256,
    redactedManifest,
    cases: [],
  };

  const spaceMeta: SpaceScopedCardMetadata = {
    spaceId: opts.spaceId,
    ...(opts.spaceNamespace ? { spaceNamespace: opts.spaceNamespace } : {}),
    spaceSlug: opts.spaceSlug,
    sourceVault: "primary",
  };
  const baseCard = buildPublicCardBase(report);
  const cardBase = sanitizePublicValue({
    ...baseCard,
    ...spaceMeta,
    redactedManifest: {
      ...baseCard.redactedManifest,
      ...spaceMeta,
    },
  }) as Omit<RlvrEnvironmentCard, "leaderboardCount"> & SpaceScopedCardMetadata;

  return {
    envId: cardBase.envId,
    org: cardBase.org,
    slug: cardBase.slug,
    dirName: envSlug,
    libraryPath: null,
    report,
    cardBase,
    normalizedManifest,
    workspaceFiles: {
      [primaryMjcf]: mjcfRaw,
      "space.anchor.json": anchorRaw,
    },
    ...spaceMeta,
  };
}

/**
 * Discovers RLVR environments published inside Space sidecar (`meta_git_repo_path`)
 * and primary (`git_repo_path`) bare Git vaults. Sidecar definitions take precedence.
 */
export function discoverSpaceGitEnvironments(database: RlvrSqliteDatabaseLike | undefined): DiscoveredRlvrEnv[] {
  if (!database) return [];
  let rows: Array<{
    id?: unknown;
    slug?: unknown;
    default_branch?: unknown;
    git_repo_path?: unknown;
    meta_git_repo_path?: unknown;
    owner_namespace?: unknown;
  }> = [];
  try {
    rows = database
      .prepare(
        `SELECT
          s.id,
          s.slug,
          s.default_branch,
          s.git_repo_path,
          s.meta_git_repo_path,
          CASE
            WHEN s.owner_type = 'organization' THEN o.slug
            ELSE u.username
          END AS owner_namespace
         FROM spaces s
         LEFT JOIN users u ON s.owner_type = 'user' AND s.user_id = u.id
         LEFT JOIN organizations o ON s.owner_type = 'organization' AND s.organization_id = o.id
         WHERE (s.git_repo_path IS NOT NULL AND s.git_repo_path != '')
            OR (s.meta_git_repo_path IS NOT NULL AND s.meta_git_repo_path != '')`,
      )
      .all() as typeof rows;
  } catch {
    return [];
  }

  const discovered: DiscoveredRlvrEnv[] = [];
  for (const row of rows) {
    const spaceId = typeof row.id === "string" ? row.id.trim() : "";
    const spaceSlug = typeof row.slug === "string" ? row.slug.trim() : "";
    const spaceNamespace = typeof row.owner_namespace === "string" ? row.owner_namespace.trim() : "";
    const primaryRepoPath = typeof row.git_repo_path === "string" ? row.git_repo_path.trim() : "";
    const sidecarRepoPath = typeof row.meta_git_repo_path === "string" ? row.meta_git_repo_path.trim() : "";
    const defaultBranch =
      typeof row.default_branch === "string" && row.default_branch.trim() ? row.default_branch.trim() : "main";
    if (!spaceId || !spaceSlug) continue;

    const seenEnvIds = new Set<string>();

    // 1. Scan sidecar meta_git_repo_path FIRST so hidden harnesses stay isolated from primary code repo.
    if (sidecarRepoPath && fs.existsSync(sidecarRepoPath)) {
      const listed = listGitRepoFilesAtRef(sidecarRepoPath, defaultBranch);
      if (listed) {
        for (const candidate of findSidecarRlvrCardCandidates(listed.files)) {
          const env = registerCardFromGitVault({
            repoPath: sidecarRepoPath,
            ref: listed.ref,
            cardPath: candidate.cardPath,
            baseDir: candidate.baseDir,
            sourceVault: "sidecar",
            spaceId,
            spaceSlug,
            spaceNamespace,
            seenEnvIds,
            prelistedFiles: listed.files,
          });
          if (env) {
            discovered.push(env);
          }
        }
      }
    }

    // 2. Scan primary git_repo_path second, skipping any envId already discovered from that Space's sidecar repo.
    if (primaryRepoPath && fs.existsSync(primaryRepoPath)) {
      const env = registerCardFromGitVault({
        repoPath: primaryRepoPath,
        ref: defaultBranch,
        cardPath: ".modelscript/rlvr-card.json",
        baseDir: "",
        sourceVault: "primary",
        spaceId,
        spaceSlug,
        spaceNamespace,
        seenEnvIds,
      });
      if (env) {
        discovered.push(env);
      }
      const physicalAiEnv = discoverPhysicalAiEnvFromSpaceVault({
        repoPath: primaryRepoPath,
        ref: defaultBranch,
        spaceId,
        spaceSlug,
        spaceNamespace,
        seenEnvIds,
      });
      if (physicalAiEnv) {
        discovered.push(physicalAiEnv);
      }
    }
  }

  return discovered;
}

export async function discoverEnvironments(
  examplesRoot: string,
  storageDataDir: string | undefined,
  extraEnvDirs: string[] | undefined,
  database?: RlvrSqliteDatabaseLike | undefined,
): Promise<DiscoveredRlvrEnv[]> {
  const discovered: DiscoveredRlvrEnv[] = [];
  const seenDirs = new Set<string>();
  const seenEnvIds = new Set<string>();

  const registerFromDir = async (dirPath: string): Promise<void> => {
    const resolved = path.resolve(dirPath);
    if (seenDirs.has(resolved)) return;
    seenDirs.add(resolved);

    const report = await evaluatePublishedRlvrEnvironment(resolved);
    if (!report) return;

    const cardBase = buildPublicCardBase(report);
    if (seenEnvIds.has(cardBase.envId)) return;
    seenEnvIds.add(cardBase.envId);

    const manifestPath = path.join(resolved, MANIFEST_FILENAME);
    const rawYaml = fs.readFileSync(manifestPath, "utf-8");
    const parsed = parseModelScriptYaml(rawYaml, manifestPath);
    const normalizedManifest = normalizeRlvrManifestForEval(parsed);
    const workspaceFiles = loadWorkspaceFiles(resolved);

    discovered.push({
      envId: cardBase.envId,
      org: cardBase.org,
      slug: cardBase.slug,
      dirName: path.basename(resolved),
      libraryPath: resolved,
      report,
      cardBase,
      normalizedManifest,
      workspaceFiles,
    });
  };

  // 1. Scan packages/examples/rlvr-*
  if (fs.existsSync(examplesRoot)) {
    const entries = fs.readdirSync(examplesRoot, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith("rlvr-")) {
        await registerFromDir(path.join(examplesRoot, entry.name));
      }
    }
  }

  // 2. Scan any extra explicitly configured directories
  for (const extraDir of extraEnvDirs ?? []) {
    await registerFromDir(extraDir);
  }

  // 3. Scan published `.modelscript/rlvr-card.json` artifacts
  const artifactRoots = [examplesRoot, storageDataDir].filter(
    (r): r is string => typeof r === "string" && r.length > 0 && fs.existsSync(r),
  );
  for (const root of artifactRoots) {
    const cardPaths = findRlvrCardArtifacts(root);
    for (const cardPath of cardPaths) {
      const parentDir = path.resolve(path.dirname(cardPath), "..");
      if (seenDirs.has(parentDir)) continue;
      if (fs.existsSync(path.join(parentDir, MANIFEST_FILENAME))) {
        await registerFromDir(parentDir);
        continue;
      }
      try {
        const parsedCard = JSON.parse(fs.readFileSync(cardPath, "utf-8")) as RlvrPublishCiReport;
        if (!parsedCard || parsedCard.isRlvrEnvironment !== true || typeof parsedCard.name !== "string") {
          continue;
        }
        const cardBase = buildPublicCardBase(parsedCard);
        if (seenEnvIds.has(cardBase.envId)) continue;
        seenEnvIds.add(cardBase.envId);
        seenDirs.add(parentDir);
        discovered.push({
          envId: cardBase.envId,
          org: cardBase.org,
          slug: cardBase.slug,
          dirName: path.basename(parentDir),
          libraryPath: null,
          report: parsedCard,
          cardBase,
          normalizedManifest: null,
          workspaceFiles: null,
        });
      } catch {
        // Ignore malformed card artifacts
      }
    }
  }

  // 4. Scan Space bare Git vaults containing `.modelscript/rlvr-card.json`
  for (const spaceEnv of discoverSpaceGitEnvironments(database)) {
    if (seenEnvIds.has(spaceEnv.envId)) continue;
    seenEnvIds.add(spaceEnv.envId);
    discovered.push(spaceEnv);
  }

  discovered.sort((a, b) => a.envId.localeCompare(b.envId));
  return discovered;
}
