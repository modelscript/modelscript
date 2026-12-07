// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from "node:crypto";
import fs from "node:fs";
import semver from "semver";
import { parse as parseYaml } from "yaml";
import type { LibraryDatabase, SpaceRecord } from "../database.js";
import { LocalGitVaultService } from "../services/local-git-vault.js";
import { resolveSpaceGitRepoPath } from "../services/spaces/space-git-vault.js";
import { createZipBuffer, type ZipInputEntry } from "./zip-helpers.js";

export interface ResolvedInstallableSpace {
  space: SpaceRecord;
  namespace: string;
  slug: string;
  canonicalPackageName: string;
  version: string;
}

export interface SpacePackageArchiveResult {
  buffer: Buffer;
  sha256: string;
  fileCount: number;
  files: Array<{ path: string; size: number }>;
}

const DEFAULT_SPACE_PACKAGE_VERSION = "0.1.0";
const localGitVault = new LocalGitVaultService();

/**
 * Parses `@namespace/slug` or `@namespace/@slug` into clean namespace and slug parts.
 */
export function parseScopedSpaceSpecifier(specifier: string): {
  namespace: string;
  slug: string;
  canonicalPackageName: string;
} | null {
  const trimmed = specifier.trim();
  if (!trimmed.startsWith("@")) return null;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 1 || slashIdx >= trimmed.length - 1) return null;
  const rawNs = trimmed.slice(1, slashIdx).trim();
  const rawSlug = trimmed
    .slice(slashIdx + 1)
    .trim()
    .replace(/^@+/, "");
  if (!rawNs || !rawSlug || rawSlug.includes("/")) return null;
  // Strip any federated @host suffix from namespace for local space lookup
  const localNs = rawNs.includes("@") ? rawNs.slice(0, rawNs.indexOf("@")) : rawNs;
  if (!localNs) return null;
  return {
    namespace: localNs,
    slug: rawSlug,
    canonicalPackageName: `@${localNs}/${rawSlug}`,
  };
}

function resolveSpaceBareRepo(database: LibraryDatabase, space: SpaceRecord): string | null {
  if (space.git_repo_path && fs.existsSync(space.git_repo_path)) {
    return space.git_repo_path;
  }
  const dbRepoPath = resolveSpaceGitRepoPath(database.dbDir, space.owner_namespace, space.slug);
  if (dbRepoPath && fs.existsSync(dbRepoPath)) {
    return dbRepoPath;
  }
  return localGitVault.resolveLocalGitRepoDir(space.owner_namespace, space.slug);
}

function detectSpaceVersionFromVault(repoPath: string | null, branch: string): string {
  if (!repoPath) return DEFAULT_SPACE_PACKAGE_VERSION;
  try {
    const manifestFile = localGitVault.readGitFileContent(repoPath, "modelscript.yaml", branch, branch);
    if (manifestFile?.content) {
      const parsed = parseYaml(Buffer.from(manifestFile.content, "base64").toString("utf-8")) as {
        version?: unknown;
      } | null;
      if (typeof parsed?.version === "string" && semver.valid(parsed.version.trim())) {
        return parsed.version.trim();
      }
    }
  } catch {
    // ignore malformed manifest
  }
  try {
    const pkgJsonFile = localGitVault.readGitFileContent(repoPath, "package.json", branch, branch);
    if (pkgJsonFile?.content) {
      const parsed = JSON.parse(Buffer.from(pkgJsonFile.content, "base64").toString("utf-8")) as {
        version?: unknown;
      } | null;
      if (typeof parsed?.version === "string" && semver.valid(parsed.version.trim())) {
        return parsed.version.trim();
      }
    }
  } catch {
    // ignore malformed package.json
  }
  return DEFAULT_SPACE_PACKAGE_VERSION;
}

/**
 * Resolves a scoped package specifier (`@namespace/slug` or `@namespace/@slug`) to a viewable Space,
 * allowing Spaces to act as first-class installable packages.
 */
export function resolveInstallableSpace(
  database: LibraryDatabase,
  packageName: string,
  userId?: number,
  isAdmin = false,
): ResolvedInstallableSpace | null {
  const parsed = parseScopedSpaceSpecifier(packageName);
  if (!parsed) return null;

  const space = database.getSpaceByNamespaceAndSlug(parsed.namespace, parsed.slug);
  if (!space) return null;

  if (!database.canUserViewSpace(space, userId, isAdmin)) {
    return null;
  }

  const repoPath = resolveSpaceBareRepo(database, space);
  const branch = space.default_branch || "main";
  const version = detectSpaceVersionFromVault(repoPath, branch);

  return {
    space,
    namespace: space.owner_namespace,
    slug: space.slug,
    canonicalPackageName: `@${space.owner_namespace}/${space.slug}`,
    version,
  };
}

/**
 * Builds an installable `.zip` package archive on-the-fly from a Space's Git Vault (plus synthesized
 * `modelscript.yaml` and `README.md` if not already present in the repository).
 */
export async function buildSpacePackageArchive(
  database: LibraryDatabase,
  space: SpaceRecord,
  version: string,
): Promise<SpacePackageArchiveResult> {
  const entries: ZipInputEntry[] = [];
  const files: Array<{ path: string; size: number }> = [];
  const addedPaths = new Set<string>();

  const repoPath = resolveSpaceBareRepo(database, space);
  const branch = space.default_branch || "main";

  if (repoPath) {
    try {
      const treeResult = localGitVault.readGitTree(repoPath, branch, branch);
      const tree = treeResult?.tree ?? [];
      for (const entry of tree) {
        if (entry.type === "tree" || !entry.path || entry.path.includes("..")) continue;
        const fileRes = localGitVault.readGitFileContent(repoPath, entry.path, branch, branch);
        if (!fileRes?.content) continue;
        const buf = Buffer.from(fileRes.content, "base64");
        entries.push({ name: entry.path, data: buf });
        addedPaths.add(entry.path.toLowerCase());
        files.push({ path: entry.path, size: buf.length });
      }
    } catch {
      // Empty or uninitialized git vault — fall through to synthesized manifest/README
    }
  }

  if (!addedPaths.has("modelscript.yaml")) {
    const safeDesc = (space.tagline || space.description || space.name || "").replace(/\r?\n/g, " ").trim();
    const manifestContent = [
      `name: "@${space.owner_namespace}/${space.slug}"`,
      `version: "${version}"`,
      `description: ${JSON.stringify(safeDesc)}`,
      `kind: space`,
      `homepage: "https://modelscript.net/@${space.owner_namespace}/@${space.slug}"`,
      "",
    ].join("\n");
    const buf = Buffer.from(manifestContent, "utf-8");
    entries.push({ name: "modelscript.yaml", data: buf });
    addedPaths.add("modelscript.yaml");
    files.push({ path: "modelscript.yaml", size: buf.length });
  }

  if (!addedPaths.has("readme.md")) {
    const readmeLines = [
      `# ${space.name}`,
      "",
      space.tagline ? `> ${space.tagline}\n` : "",
      space.description || `ModelScript Space \`@${space.owner_namespace}/@${space.slug}\`.`,
      "",
    ].filter((l) => l !== "");
    const buf = Buffer.from(`${readmeLines.join("\n")}\n`, "utf-8");
    entries.push({ name: "README.md", data: buf });
    addedPaths.add("readme.md");
    files.push({ path: "README.md", size: buf.length });
  }

  const buffer = await createZipBuffer(entries);
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  return {
    buffer,
    sha256,
    fileCount: files.length,
    files,
  };
}
