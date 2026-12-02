// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandModule } from "yargs";

export type SkillInstallTarget = "claude" | "codex" | "cursor";

export interface PackagedSkillEntry {
  readonly name: string;
  readonly path: string;
  readonly entry?: string;
  readonly description: string;
  readonly targets?: readonly string[];
  readonly tools?: readonly string[];
}

interface SkillManifest {
  readonly schemaVersion?: number;
  readonly skills: readonly PackagedSkillEntry[];
}

interface SkillsArgs {
  action: "list" | "install";
  name?: string | undefined;
  target: SkillInstallTarget;
  dir?: string | undefined;
  json?: boolean | undefined;
}

const require = createRequire(import.meta.url);

export function resolvePackagedSkillsRoot(): string {
  const here = import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../../../packages/mcp/skills"),
    path.resolve(here, "../../../packages/mcp/skills"),
  ];

  try {
    const mcpPkg = require.resolve("@modelscript/mcp/package.json");
    candidates.unshift(path.resolve(path.dirname(mcpPkg), "skills"));
  } catch {
    // Fallback to monorepo relative candidates
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  }
  throw new Error(`Unable to locate packaged ModelScript skills directory (checked: ${candidates.join(", ")})`);
}

export function loadPackagedSkills(skillsRoot = resolvePackagedSkillsRoot()): PackagedSkillEntry[] {
  const manifestPath = path.join(skillsRoot, "manifest.json");
  if (fs.existsSync(manifestPath)) {
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as SkillManifest;
    if (Array.isArray(raw.skills)) {
      return [...raw.skills];
    }
  }

  const entries: PackagedSkillEntry[] = [];
  for (const dirEnt of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
    if (!dirEnt.isDirectory()) continue;
    const skillMd = path.join(skillsRoot, dirEnt.name, "SKILL.md");
    if (!fs.existsSync(skillMd)) continue;
    entries.push({
      name: dirEnt.name,
      path: dirEnt.name,
      entry: `${dirEnt.name}/SKILL.md`,
      description: "",
    });
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

export function resolveSkillTargetDir(target: SkillInstallTarget, customDir?: string, cwd = process.cwd()): string {
  if (customDir && customDir.trim().length > 0) {
    return path.resolve(cwd, customDir);
  }
  switch (target) {
    case "claude":
      return path.resolve(cwd, ".claude", "skills");
    case "codex":
      return path.resolve(cwd, ".codex", "skills");
    case "cursor":
      return path.resolve(cwd, ".cursor", "skills");
  }
}

export function installPackagedSkills(options: {
  name: string;
  target: SkillInstallTarget;
  dir?: string | undefined;
  cwd?: string | undefined;
  skillsRoot?: string | undefined;
}): { targetDir: string; installed: Array<{ name: string; destination: string }> } {
  const skillsRoot = options.skillsRoot ?? resolvePackagedSkillsRoot();
  const available = loadPackagedSkills(skillsRoot);
  const requested = options.name.trim();

  const selected = requested === "all" ? available : available.filter((s) => s.name === requested);

  if (selected.length === 0) {
    const validNames = available.map((s) => s.name).join(", ");
    throw new Error(`Unknown skill '${requested}'. Available skills: ${validNames}`);
  }

  const targetDir = resolveSkillTargetDir(options.target, options.dir, options.cwd);
  fs.mkdirSync(targetDir, { recursive: true });

  const installed: Array<{ name: string; destination: string }> = [];
  for (const skill of selected) {
    const srcDir = path.join(skillsRoot, skill.path);
    if (!fs.existsSync(srcDir)) {
      throw new Error(`Skill directory missing for '${skill.name}': ${srcDir}`);
    }
    const dstDir = path.join(targetDir, skill.name);
    fs.cpSync(srcDir, dstDir, { recursive: true, force: true });
    installed.push({ name: skill.name, destination: dstDir });
  }

  return { targetDir, installed };
}

export const SkillsCommand: CommandModule<{}, SkillsArgs> = {
  command: "skills <action> [name]",
  describe: "List and install packaged ModelScript AI agent skills (Claude, Codex, Cursor)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        choices: ["list", "install"] as const,
        demandOption: true,
        description: "Skill management action",
      })
      .positional("name", {
        type: "string",
        description: "Skill name or 'all' (for install)",
      })
      .option("target", {
        alias: "t",
        choices: ["claude", "codex", "cursor"] as const,
        default: "claude" as const,
        description: "Target agent harness directory (.claude/skills, .codex/skills, .cursor/skills)",
      })
      .option("dir", {
        alias: "d",
        type: "string",
        description: "Custom destination directory (overrides --target)",
      })
      .option("json", {
        type: "boolean",
        default: false,
        description: "Emit JSON output",
      });
  },
  handler: async (args) => {
    const skillsRoot = resolvePackagedSkillsRoot();
    if (args.action === "list") {
      const skills = loadPackagedSkills(skillsRoot);
      if (args.json) {
        console.log(JSON.stringify({ skillsRoot, skills }, null, 2));
        return;
      }
      console.log(`Packaged ModelScript Agent Skills (${skills.length}):`);
      for (const skill of skills) {
        console.log(`  - ${skill.name}: ${skill.description}`);
      }
      return;
    }

    const name = args.name ?? "all";
    const result = installPackagedSkills({
      name,
      target: args.target,
      dir: args.dir,
    });
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`Installed ${result.installed.length} skill(s) into ${result.targetDir}:`);
    for (const item of result.installed) {
      console.log(`  - ${item.name} -> ${item.destination}`);
    }
  },
};
