// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Deterministic Digital Thread Lockfile & Drift Diffing.
 *
 * Captures reproducible snapshots of cross-domain variable links and workspace
 * file hashes (`ThreadLockfile`) and computes structural/regression diffs
 * (`diffThreadLockfile`) suitable for CI/CD gates in both Node and browser environments.
 */

import { fnv1a32 } from "../utils/hash.js";
import type {
  GenericDigitalThreadResult,
  GenericVariableLink,
  GenericWorkspaceFile,
} from "./generic_digital_thread.js";

export interface ThreadLockfileEntry {
  id: string;
  symbol: string;
  canonicalFqn: string;
  relation: string;
  policy: string;
  variant?: string | undefined;
  valueFormatted: string;
  boundsFormatted: string;
  unit: string;
  status: "SAT" | "UNSAT" | "STALE";
}

export interface ThreadLockfile {
  schemaVersion: 1;
  generatedAt: string;
  workspaceHash: string;
  fileHashes: Record<string, string>;
  overallStatus: "SAT" | "UNSAT";
  links: ThreadLockfileEntry[];
}

export interface ThreadLockfileDiff {
  isClean: boolean;
  added: ThreadLockfileEntry[];
  removed: ThreadLockfileEntry[];
  changed: Array<{ id: string; before: ThreadLockfileEntry; after: ThreadLockfileEntry }>;
  regressedToUnsat: ThreadLockfileEntry[];
  fileHashChanges: string[];
}

type VariableLinkWithMeta = GenericVariableLink & {
  status: "SAT" | "UNSAT" | "STALE";
  relation?: string | undefined;
  policy?: string | undefined;
  variant?: string | undefined;
};

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Pure-JS deterministic 64-bit hex hash built from salted FNV-1a 32-bit pairs
 * (zero Node built-in dependencies so browser bundles remain clean).
 */
function hashDeterministicHex(input: string): string {
  const hi = fnv1a32(input);
  const lo = fnv1a32(`\u0000${input}\u0001:${input.length}`);
  return `${hi.toString(16).padStart(8, "0")}${lo.toString(16).padStart(8, "0")}`;
}

function normalizeStatus(status: string): "SAT" | "UNSAT" | "STALE" {
  if (status === "UNSAT") return "UNSAT";
  if (status === "STALE") return "STALE";
  return "SAT";
}

function statusSeverityRank(status: "SAT" | "UNSAT" | "STALE"): number {
  if (status === "UNSAT") return 2;
  if (status === "STALE") return 1;
  return 0;
}

function entriesEqual(a: ThreadLockfileEntry, b: ThreadLockfileEntry): boolean {
  return (
    a.valueFormatted === b.valueFormatted &&
    a.boundsFormatted === b.boundsFormatted &&
    a.unit === b.unit &&
    a.status === b.status &&
    a.relation === b.relation &&
    a.policy === b.policy &&
    (a.variant ?? undefined) === (b.variant ?? undefined)
  );
}

/**
 * Generates a deterministic lockfile snapshot from workspace files and an evaluated
 * generic digital thread result.
 */
export function createThreadLockfile(
  files: GenericWorkspaceFile[],
  result: GenericDigitalThreadResult,
): ThreadLockfile {
  const hashedPairs = files
    .map((file) => ({
      fileName: file.fileName,
      contentHash: hashDeterministicHex(file.content),
    }))
    .sort((a, b) => compareStrings(a.fileName, b.fileName));

  const fileHashes: Record<string, string> = {};
  for (const pair of hashedPairs) {
    fileHashes[pair.fileName] = pair.contentHash;
  }

  const workspaceHashInput = hashedPairs.map((pair) => `${pair.fileName}\0${pair.contentHash}`).join("\n");
  const workspaceHash = hashDeterministicHex(workspaceHashInput);

  const entryMap = new Map<string, ThreadLockfileEntry>();
  for (const rawLink of result.variableLinks) {
    const link = rawLink as VariableLinkWithMeta;
    const variant = link.variant;
    const id = `${link.canonicalFqn}|${link.label}|${variant ?? ""}`;
    const entry: ThreadLockfileEntry = {
      id,
      symbol: link.symbol,
      canonicalFqn: link.canonicalFqn,
      relation: link.relation ?? (link.bindingMechanism || "Aligned"),
      policy: link.policy ?? "default",
      ...(variant !== undefined ? { variant } : {}),
      valueFormatted: link.valueFormatted,
      boundsFormatted: link.boundsFormatted,
      unit: link.unit,
      status: normalizeStatus(link.status),
    };

    const existing = entryMap.get(id);
    if (!existing || statusSeverityRank(entry.status) >= statusSeverityRank(existing.status)) {
      entryMap.set(id, entry);
    }
  }

  const links = Array.from(entryMap.values()).sort((a, b) => compareStrings(a.id, b.id));
  const hasUnsatLink = links.some((entry) => entry.status === "UNSAT");
  const overallStatus: "SAT" | "UNSAT" = result.status === "SAT" && !hasUnsatLink ? "SAT" : "UNSAT";

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    workspaceHash,
    fileHashes,
    overallStatus,
    links,
  };
}

/**
 * Computes a deterministic diff between a baseline lockfile and a current lockfile,
 * highlighting file hash changes, entry mutations, and regressions to `UNSAT`.
 */
export function diffThreadLockfile(baseline: ThreadLockfile, current: ThreadLockfile): ThreadLockfileDiff {
  const allFileNames = Array.from(
    new Set([...Object.keys(baseline.fileHashes), ...Object.keys(current.fileHashes)]),
  ).sort(compareStrings);

  const fileHashChanges: string[] = [];
  for (const fileName of allFileNames) {
    if (baseline.fileHashes[fileName] !== current.fileHashes[fileName]) {
      fileHashChanges.push(fileName);
    }
  }

  const baselineMap = new Map<string, ThreadLockfileEntry>();
  for (const entry of baseline.links) {
    baselineMap.set(entry.id, entry);
  }
  const currentMap = new Map<string, ThreadLockfileEntry>();
  for (const entry of current.links) {
    currentMap.set(entry.id, entry);
  }

  const added: ThreadLockfileEntry[] = [];
  const removed: ThreadLockfileEntry[] = [];
  const changed: Array<{ id: string; before: ThreadLockfileEntry; after: ThreadLockfileEntry }> = [];
  const regressedToUnsat: ThreadLockfileEntry[] = [];

  for (const [id, curEntry] of currentMap.entries()) {
    const baseEntry = baselineMap.get(id);
    if (!baseEntry) {
      added.push(curEntry);
      if (curEntry.status === "UNSAT") {
        regressedToUnsat.push(curEntry);
      }
      continue;
    }
    if (!entriesEqual(baseEntry, curEntry)) {
      changed.push({ id, before: baseEntry, after: curEntry });
      if (baseEntry.status !== "UNSAT" && curEntry.status === "UNSAT") {
        regressedToUnsat.push(curEntry);
      }
    }
  }

  for (const [id, baseEntry] of baselineMap.entries()) {
    if (!currentMap.has(id)) {
      removed.push(baseEntry);
    }
  }

  added.sort((a, b) => compareStrings(a.id, b.id));
  removed.sort((a, b) => compareStrings(a.id, b.id));
  changed.sort((a, b) => compareStrings(a.id, b.id));
  regressedToUnsat.sort((a, b) => compareStrings(a.id, b.id));

  const isClean = added.length === 0 && removed.length === 0 && changed.length === 0 && fileHashChanges.length === 0;

  return {
    isClean,
    added,
    removed,
    changed,
    regressedToUnsat,
    fileHashChanges,
  };
}
