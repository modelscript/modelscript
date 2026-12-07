// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type SkillTarget = "claude" | "cursor" | "codex";

export interface SkillManifestEntry {
  name: string;
  path: string;
  entry: string;
  description: string;
  targets: SkillTarget[];
  tools: string[];
}

export interface SkillManifest {
  schemaVersion: number;
  package: string;
  skills: SkillManifestEntry[];
}

export interface InstallSkillsOptions {
  target: SkillTarget;
  projectDir?: string | undefined;
  destDir?: string | undefined;
  skills?: string[] | undefined;
  overwrite?: boolean | undefined;
}

export interface InstallSkillsResult {
  target: SkillTarget;
  targetDir: string;
  installed: string[];
  skipped: string[];
  missing: string[];
}

/**
 * Resolves the bundled `packages/mcp/skills` directory reliably from both
 * TypeScript sources (`src/`) and compiled JavaScript (`dist/`).
 */
export function getBundledSkillsDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const primary = path.resolve(currentDir, "../skills");
  if (fs.existsSync(path.join(primary, "manifest.json"))) {
    return primary;
  }
  const fallback = path.resolve(currentDir, "../../skills");
  if (fs.existsSync(path.join(fallback, "manifest.json"))) {
    return fallback;
  }
  return primary;
}

/**
 * Reads and parses the bundled `manifest.json` skill catalog.
 */
export function listBundledSkills(): SkillManifestEntry[] {
  const manifestPath = path.join(getBundledSkillsDir(), "manifest.json");
  const raw = fs.readFileSync(manifestPath, "utf8");
  const parsed = JSON.parse(raw) as Partial<SkillManifest>;
  if (!Array.isArray(parsed.skills)) {
    throw new Error(`Invalid skill manifest at '${manifestPath}': missing 'skills' array.`);
  }
  return parsed.skills;
}

/**
 * Installs selected (or target-matching) bundled ModelScript agent skills into
 * `.claude/skills`, `.cursor/skills`, or `.codex/skills` (or a custom `destDir`).
 */
export function installSkills(options: InstallSkillsOptions): InstallSkillsResult {
  const targetDir =
    options.destDir !== undefined
      ? path.resolve(options.destDir)
      : path.join(options.projectDir ?? process.cwd(), `.${options.target}`, "skills");
  const overwrite = options.overwrite ?? true;
  const bundledDir = getBundledSkillsDir();
  const catalog = listBundledSkills();
  const byName = new Map<string, SkillManifestEntry>(catalog.map((entry) => [entry.name, entry]));

  const requestedEntries: Array<{ name: string; entry: SkillManifestEntry | undefined }> =
    options.skills !== undefined
      ? Array.from(new Set(options.skills)).map((name) => ({ name, entry: byName.get(name) }))
      : catalog.filter((entry) => entry.targets.includes(options.target)).map((entry) => ({ name: entry.name, entry }));

  const installed: string[] = [];
  const skipped: string[] = [];
  const missing: string[] = [];

  for (const item of requestedEntries) {
    if (!item.entry) {
      missing.push(item.name);
      continue;
    }
    const srcDir = path.resolve(bundledDir, item.entry.path);
    const relativeToBundled = path.relative(bundledDir, srcDir);
    if (relativeToBundled.startsWith("..") || path.isAbsolute(relativeToBundled) || !fs.existsSync(srcDir)) {
      missing.push(item.name);
      continue;
    }

    const destSkillDir = path.join(targetDir, item.entry.name);
    if (!overwrite && fs.existsSync(destSkillDir)) {
      skipped.push(item.entry.name);
      continue;
    }

    fs.mkdirSync(targetDir, { recursive: true });
    fs.cpSync(srcDir, destSkillDir, { recursive: true, force: true });
    installed.push(item.entry.name);
  }

  return {
    target: options.target,
    targetDir,
    installed,
    skipped,
    missing,
  };
}
