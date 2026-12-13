// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  globalAlmConnectorRegistry,
  inspectRemoteDrift,
  pullRemotePackage,
  pushRemotePackage,
  type AlmArtifact,
  type AlmLink,
  type AlmVerificationRun,
  type ResolvedRemoteSpec,
} from "@modelscript/exchange";
import {
  computeStableClaimId,
  createEmptyClaimStore,
  parseClaimStoreJsonLd,
  serializeClaimStoreJsonLd,
  shardFilenameForSource,
  upsertClaimRecords,
  type ClaimRecord,
} from "@modelscript/ontology";
import {
  isRemoteDependency,
  MANIFEST_FILENAME,
  normalizeRemoteDependency,
  PACKAGES_DIR,
  parseModelScriptYaml,
  resolveRemoteTemplates,
} from "@modelscript/runtime";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Argv, CommandModule } from "yargs";
import { getHostAuth } from "../util/auth.js";
import { writeFileAtomicSync } from "../util/claim-store-io.js";
import { readLockfile, updateLockfilePackage } from "../util/lockfile.js";

function detectGitBranch(cwd: string): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

function getTargetOutputDir(cwd: string, packageName: string, spec: ResolvedRemoteSpec): string {
  if (spec.materialize) {
    return path.resolve(cwd, spec.materialize);
  }
  return path.join(cwd, PACKAGES_DIR, ...packageName.split("/"));
}

function loadRemoteSpecs(cwd: string, filterName?: string): ResolvedRemoteSpec[] {
  const manifestPath = path.join(cwd, MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    throw new Error(`${MANIFEST_FILENAME} not found in ${cwd}. Run 'msx init' first.`);
  }
  const manifest = parseModelScriptYaml(readFileSync(manifestPath, "utf-8"), manifestPath);
  const gitBranch = detectGitBranch(cwd);
  const specs: ResolvedRemoteSpec[] = [];

  for (const [depName, depSpec] of Object.entries(manifest.dependencies ?? {})) {
    if (filterName && depName !== filterName) continue;
    if (!isRemoteDependency(depSpec)) continue;
    const norm = normalizeRemoteDependency(depSpec);
    if (!norm) continue;

    specs.push({
      ...norm,
      packageName: depName,
      workingSet: resolveRemoteTemplates(norm.workingSet, { gitBranch, env: process.env }),
      baseline: resolveRemoteTemplates(norm.baseline, { gitBranch, env: process.env }),
    });
  }

  return specs;
}

interface SyncPullArgs {
  name?: string | undefined;
  conflict: "fail" | "theirs" | "ours";
  claims?: boolean | undefined;
}

interface SyncStatusArgs {
  name?: string | undefined;
  json?: boolean | undefined;
}

interface SyncPushArgs {
  name?: string | undefined;
  runFile?: string | undefined;
  linksFile?: string | undefined;
  only?: string | undefined;
}

export async function publishVerificationToRemotes(
  cwd: string,
  targetDep: string,
  runs: AlmVerificationRun[],
): Promise<void> {
  const { loadWorkspaceConnectors } = await import("@modelscript/exchange");
  await loadWorkspaceConnectors(cwd);
  const filterName = targetDep === "all" ? undefined : targetDep;
  const specs = loadRemoteSpecs(cwd, filterName);
  if (specs.length === 0) {
    throw new Error(`No matching remote dependencies found in ${MANIFEST_FILENAME} for '${targetDep}'.`);
  }
  for (const spec of specs) {
    const connector = globalAlmConnectorRegistry.get(spec.connector ?? spec.parsed.protocol);
    if (!connector) continue;
    const res = await pushRemotePackage(connector, spec, getHostAuth(spec.parsed.host), {
      verificationRuns: runs,
    });
    console.log(
      `✓ Published ${res.verification?.pushed ?? 0} verification run(s) to ${spec.packageName} [${connector.protocol}]`,
    );
  }
}

export async function syncPullRemoteSpecs(
  cwd: string,
  specs: ResolvedRemoteSpec[],
  conflictStrategy: "fail" | "theirs" | "ours" = "fail",
  emitClaims = false,
): Promise<void> {
  const lockfile = readLockfile(cwd);

  for (const spec of specs) {
    const connector = globalAlmConnectorRegistry.get(spec.connector ?? spec.parsed.protocol);
    if (!connector) {
      throw new Error(
        `No connector registered for protocol "${spec.connector ?? spec.parsed.protocol}" (dependency "${spec.packageName}").`,
      );
    }

    const prevEntry = lockfile?.packages[spec.packageName];
    const outDir = getTargetOutputDir(cwd, spec.packageName, spec);
    const cacheMetaPath = path.join(
      cwd,
      ".modelscript",
      "cache",
      `${spec.packageName.replace(/[/@]/g, "_")}.artifacts.json`,
    );

    let previousArtifacts: AlmArtifact[] | undefined;
    if (existsSync(cacheMetaPath)) {
      try {
        previousArtifacts = JSON.parse(readFileSync(cacheMetaPath, "utf-8")) as AlmArtifact[];
      } catch {
        // Ignore corrupt artifact cache
      }
    }

    let existingLocalContent: string | undefined;
    const prevFiles = prevEntry?.domains?.["requirements"]?.files;
    if (prevFiles && prevFiles[0]) {
      const existingPath = path.join(outDir, prevFiles[0]);
      if (existsSync(existingPath)) {
        existingLocalContent = readFileSync(existingPath, "utf-8");
      }
    }

    let result;
    try {
      result = await pullRemotePackage(connector, spec, getHostAuth(spec.parsed.host), prevEntry?.remote, {
        conflictStrategy,
        existingLocalContent,
        previousArtifacts,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/conflict/i.test(msg) && conflictStrategy === "fail") {
        const baseDirHint = path.join(".modelscript", "cache", "alm-base", spec.packageName.replace(/[/@]/g, "_"));
        throw new Error(
          `${msg}\n` +
            `  Base snapshot: ${baseDirHint}/\n` +
            `  Resolve with: msx sync resolve ${spec.packageName} --strategy theirs  (accept upstream)\n` +
            `             or msx sync resolve ${spec.packageName} --strategy ours    (keep local edits)`,
          { cause: err },
        );
      }
      throw err;
    }

    mkdirSync(outDir, { recursive: true });
    const writtenFiles: string[] = [];
    for (const file of result.snapshot.files) {
      writeFileSync(path.join(outDir, file.filename), file.content, "utf-8");
      writtenFiles.push(file.filename);
    }

    // Persist artifact cache and base snapshot for future 3-way conflict diffs
    mkdirSync(path.dirname(cacheMetaPath), { recursive: true });
    writeFileSync(cacheMetaPath, JSON.stringify(result.artifacts, null, 2), "utf-8");

    const baseDir = path.join(cwd, ".modelscript", "cache", "alm-base", spec.packageName.replace(/[/@]/g, "_"));
    mkdirSync(baseDir, { recursive: true });
    for (const file of result.snapshot.files) {
      writeFileSync(path.join(baseDir, file.filename), file.content, "utf-8");
    }

    updateLockfilePackage(cwd, spec.packageName, {
      version: result.snapshotVersion,
      resolved: spec.source,
      integrity: result.snapshot.integrity,
      isDirect: true,
      domains: {
        requirements: {
          files: writtenFiles,
          hash: result.snapshot.integrity,
        },
      },
      remote: result.remoteState,
    });

    const relOut = path.relative(cwd, outDir) || ".";
    if (emitClaims && result.artifacts.length > 0) {
      const shardDir = path.join(cwd, ".modelscript", "claims");
      mkdirSync(shardDir, { recursive: true });
      const shardPath = path.join(shardDir, shardFilenameForSource(`alm_${spec.packageName}`));
      const existingStore = existsSync(shardPath)
        ? parseClaimStoreJsonLd(readFileSync(shardPath, "utf-8"))
        : createEmptyClaimStore();
      const now = new Date().toISOString();
      const almClaims: ClaimRecord[] = result.artifacts.map((art: AlmArtifact) => {
        const text = (art.text || art.title || art.externalId).trim();
        const sourceUri = `${relOut}/${writtenFiles[0] ?? `${spec.packageName}.reqif`}`;
        return {
          id: computeStableClaimId(sourceUri, text),
          source: {
            uri: sourceUri,
            sha256: result.snapshot.integrity,
            mimeType: "text/plain",
            title: art.title,
            almRemote: {
              provider: connector.protocol,
              externalId: art.externalId,
              ...(art.webUrl ? { url: art.webUrl } : {}),
            },
          },
          anchor: { quote: text },
          claim: {
            kind: "regulatory",
            statement: art.title || text,
            subjectHint: art.title || art.externalId,
            confidence: 1.0,
          },
          verification: {
            status: "ungrounded",
            lastCheckedHash: result.snapshot.integrity,
            lastCheckedAt: now,
          },
        };
      });
      const mergedStore = upsertClaimRecords(existingStore, almClaims, now);
      writeFileAtomicSync(shardPath, serializeClaimStoreJsonLd(mergedStore));
    }

    console.log(
      `✓ Synced ${spec.packageName} [${connector.protocol}] → ${relOut}/ (${result.artifacts.length} items, +${result.addedIds.length} ~${result.updatedIds.length} -${result.deletedIds.length})`,
    );
  }
}

const SyncPullCommand: CommandModule<{}, SyncPullArgs> = {
  command: "pull [name]",
  describe: "Pull latest deltas from remote ALM dependencies into local projections & modelscript.lock",
  builder: (yargs) => {
    return yargs
      .positional("name", {
        description: "Optional single remote dependency name to pull (defaults to all)",
        type: "string",
      })
      .option("conflict", {
        description: "3-way conflict resolution strategy",
        choices: ["fail", "theirs", "ours"] as const,
        default: "fail" as const,
      })
      .option("claims", {
        description: "Project pulled PLM/ALM artifacts into sharded BFO/IOF claims under .modelscript/claims/",
        type: "boolean",
        default: false,
      }) as unknown as Argv<SyncPullArgs>;
  },
  handler: async (args) => {
    const cwd = process.cwd();
    const specs = loadRemoteSpecs(cwd, args.name);
    if (specs.length === 0) {
      console.log(`No matching remote dependencies found in ${MANIFEST_FILENAME}.`);
      return;
    }
    await syncPullRemoteSpecs(cwd, specs, args.conflict, Boolean(args.claims));
  },
};

const SyncStatusCommand: CommandModule<{}, SyncStatusArgs> = {
  command: "status [name]",
  describe: "Inspect local vs. remote ALM drift without modifying files",
  builder: (yargs) => {
    return yargs
      .positional("name", {
        description: "Optional single remote dependency name",
        type: "string",
      })
      .option("json", {
        description: "Output drift report as JSON",
        type: "boolean",
        default: false,
      }) as unknown as Argv<SyncStatusArgs>;
  },
  handler: async (args) => {
    const cwd = process.cwd();
    const specs = loadRemoteSpecs(cwd, args.name);
    const lockfile = readLockfile(cwd);
    const reports = [];

    for (const spec of specs) {
      const connector = globalAlmConnectorRegistry.get(spec.connector ?? spec.parsed.protocol);
      if (!connector) continue;
      const prevEntry = lockfile?.packages[spec.packageName];
      const outDir = getTargetOutputDir(cwd, spec.packageName, spec);
      let existingLocalContent: string | undefined;
      const prevFiles = prevEntry?.domains?.["requirements"]?.files;
      if (prevFiles && prevFiles[0]) {
        const existingPath = path.join(outDir, prevFiles[0]);
        if (existsSync(existingPath)) {
          existingLocalContent = readFileSync(existingPath, "utf-8");
        }
      }

      const drift = await inspectRemoteDrift(
        connector,
        spec,
        getHostAuth(spec.parsed.host),
        prevEntry?.remote,
        existingLocalContent,
      );
      reports.push(drift);
    }

    if (args.json) {
      console.log(JSON.stringify(reports, null, 2));
      return;
    }

    for (const r of reports) {
      if (r.inSync) {
        console.log(`✓ ${r.packageName} [${r.connector}]: up to date`);
      } else {
        console.log(
          `⚠ ${r.packageName} [${r.connector}]: remote(+${r.remoteAdded.length} ~${r.remoteUpdated.length} -${r.remoteDeleted.length}), local(~${r.localModified.length}), conflicts(${r.conflicts.length})`,
        );
      }
    }
  },
};

const SyncPushCommand: CommandModule<{}, SyncPushArgs> = {
  command: "push [name]",
  describe: "Push authorized verification runs or trace links back to remote ALM systems",
  builder: (yargs) => {
    return yargs
      .positional("name", {
        description: "Optional single remote dependency name",
        type: "string",
      })
      .option("run-file", {
        description: "Path to JSON file containing AlmVerificationRun[] to publish",
        type: "string",
      })
      .option("links-file", {
        description: "Path to JSON file containing AlmLink[] to publish",
        type: "string",
      })
      .option("only", {
        description: "Comma-separated capabilities to push (verification,links,artifacts)",
        type: "string",
      }) as unknown as Argv<SyncPushArgs>;
  },
  handler: async (args) => {
    const cwd = process.cwd();
    const { loadWorkspaceConnectors, extractDirtyArtifactEdits } = await import("@modelscript/exchange");
    await loadWorkspaceConnectors(cwd);

    const specs = loadRemoteSpecs(cwd, args.name);
    if (specs.length === 0) {
      console.log(`No matching remote dependencies found in ${MANIFEST_FILENAME}.`);
      return;
    }

    const onlySet = args.only
      ? new Set(
          args.only
            .split(",")
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean),
        )
      : null;
    const allowKind = (k: string) => !onlySet || onlySet.has(k);

    const verificationRuns: AlmVerificationRun[] | undefined =
      allowKind("verification") && args.runFile
        ? (JSON.parse(readFileSync(path.resolve(cwd, args.runFile), "utf-8")) as AlmVerificationRun[])
        : undefined;
    const links: AlmLink[] | undefined =
      allowKind("links") && args.linksFile
        ? (JSON.parse(readFileSync(path.resolve(cwd, args.linksFile), "utf-8")) as AlmLink[])
        : undefined;

    const lockfile = readLockfile(cwd);

    for (const spec of specs) {
      const connector = globalAlmConnectorRegistry.get(spec.connector ?? spec.parsed.protocol);
      if (!connector) continue;

      let edits;
      if (allowKind("artifacts") && (spec.push ?? []).includes("artifacts")) {
        const prevEntry = lockfile?.packages[spec.packageName];
        const outDir = getTargetOutputDir(cwd, spec.packageName, spec);
        const prevFiles = prevEntry?.domains?.["requirements"]?.files;
        if (prevFiles && prevFiles[0]) {
          const filePath = path.join(outDir, prevFiles[0]);
          if (existsSync(filePath)) {
            edits = await extractDirtyArtifactEdits(readFileSync(filePath, "utf-8"), prevEntry?.remote);
          }
        }
      }

      const res = await pushRemotePackage(connector, spec, getHostAuth(spec.parsed.host), {
        links,
        verificationRuns,
        edits,
      });

      const verPushed = res.verification?.pushed ?? 0;
      const linksPushed = res.links?.pushed ?? 0;
      const editsPushed = res.artifacts?.pushed ?? 0;
      console.log(
        `✓ Pushed to ${spec.packageName} [${connector.protocol}]: ${verPushed} verification run(s), ${linksPushed} link(s), ${editsPushed} artifact edit(s)`,
      );
    }
  },
};

interface SyncResolveArgs {
  name: string;
  strategy: "theirs" | "ours";
}

const SyncResolveCommand: CommandModule<{}, SyncResolveArgs> = {
  command: "resolve <name>",
  describe: "Resolve 3-way ALM sync conflicts for a remote dependency using 'theirs' or 'ours'",
  builder: (yargs) => {
    return yargs
      .positional("name", {
        description: "Remote dependency name to resolve",
        type: "string",
        demandOption: true,
      })
      .option("strategy", {
        description: "Conflict resolution strategy",
        choices: ["theirs", "ours"] as const,
        demandOption: true,
      }) as unknown as Argv<SyncResolveArgs>;
  },
  handler: async (args) => {
    const cwd = process.cwd();
    const specs = loadRemoteSpecs(cwd, args.name);
    if (specs.length === 0) {
      throw new Error(`Remote dependency '${args.name}' not found in ${MANIFEST_FILENAME}.`);
    }
    await syncPullRemoteSpecs(cwd, specs, args.strategy);
  },
};

interface SyncConsumersArgs {
  target: string;
  index: string;
  json: boolean;
}

const SyncConsumersCommand: CommandModule<{}, SyncConsumersArgs> = {
  command: "consumers <target>",
  describe: "Query cross-repo lockfile index for all repositories consuming a package or requirement target",
  builder: (yargs) => {
    return yargs
      .positional("target", {
        description: "Package name, requirement module, or remote source URI substring to look up",
        type: "string",
        demandOption: true,
      })
      .option("index", {
        description: "Base URL of the ModelScript API / lockfile dependency index",
        type: "string",
        default: process.env["MODELSCRIPT_API_URL"] ?? "http://localhost:3001",
      })
      .option("json", {
        description: "Output consumer records as JSON",
        type: "boolean",
        default: false,
      }) as unknown as Argv<SyncConsumersArgs>;
  },
  handler: async (args) => {
    const baseUrl = args.index.replace(/\/+$/, "");
    const token = process.env["MODELSCRIPT_TOKEN"];
    const res = await fetch(`${baseUrl}/api/v1/alm/deps-consumers?target=${encodeURIComponent(args.target)}`, {
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    });
    if (!res.ok) {
      throw new Error(`Dependency index query failed (${res.status} ${res.statusText}).`);
    }
    const data = (await res.json()) as {
      target: string;
      consumers: Array<{ repo: string; packageName: string; version: string; resolved: string; updatedAt: string }>;
    };
    if (args.json) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (data.consumers.length === 0) {
      console.log(`No indexed repositories found consuming '${args.target}'.`);
      return;
    }
    console.log(`Found ${data.consumers.length} consumer(s) for '${args.target}':`);
    for (const c of data.consumers) {
      console.log(`  - ${c.repo}: ${c.packageName}@${c.version} (${c.resolved})`);
    }
  },
};

export const Sync: CommandModule = {
  command: "sync <subcommand>",
  describe: "Synchronize protocol/API ALM dependencies (pull, status, push, resolve, consumers)",
  builder: (yargs) => {
    return yargs
      .command(SyncPullCommand)
      .command(SyncStatusCommand)
      .command(SyncPushCommand)
      .command(SyncResolveCommand)
      .command(SyncConsumersCommand)
      .demandCommand(1, "Please specify a sync subcommand: pull, status, push, resolve, or consumers");
  },
  handler: () => {},
};
