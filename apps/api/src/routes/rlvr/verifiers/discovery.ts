// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RLVR environment discovery, public redaction, workspace loading, and lookup helpers.
 */

import { isSafeSubmissionPath, normalizeRlvrManifestForEval, sanitizePublicValue } from "@modelscript/rlvr-core";
import {
  MANIFEST_FILENAME,
  parseModelScriptYaml,
  redactManifestForAgent,
  type RlvrEpisodeSpec,
  type RlvrModality,
  type RlvrProceduralParamSpec,
  type RlvrSandboxSpec,
} from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluatePublishedRlvrEnvironment, type RlvrPublishCiReport } from "../../../services/rlvr-publish-ci.js";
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

export async function discoverEnvironments(
  examplesRoot: string,
  storageDataDir: string | undefined,
  extraEnvDirs: string[] | undefined,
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

  discovered.sort((a, b) => a.envId.localeCompare(b.envId));
  return discovered;
}
