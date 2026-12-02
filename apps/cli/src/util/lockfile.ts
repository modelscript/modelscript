// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LockfileRemoteState } from "@modelscript/runtime";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface LockfileDomainSummary {
  files: string[];
  hash?: string | undefined;
}

export interface LockfilePackageEntry {
  version: string;
  resolved: string;
  integrity: string; // sha256:...
  domains?: Record<string, LockfileDomainSummary> | undefined;
  dependencies?: Record<string, string> | undefined;
  peerDependencies?: Record<string, string> | undefined;
  isDirect?: boolean | undefined;
  /** Protocol/API sync state for remote ALM/RM dependencies (DOORS Next, Jama, Codebeamer, Polarion, Jira). */
  remote?: LockfileRemoteState | undefined;
}

export interface ModelScriptLockfile {
  lockfileVersion: number; // 2
  packages: Record<string, LockfilePackageEntry>;
}

export const LOCKFILE_NAME = "modelscript.lock";

/**
 * Computes sha256 integrity string for a binary buffer.
 */
export function computeBufferIntegrity(buffer: Buffer): string {
  return `sha256:${crypto.createHash("sha256").update(buffer).digest("hex")}`;
}

/**
 * Reads and parses `modelscript.lock` from the given directory.
 */
export function readLockfile(cwd: string): ModelScriptLockfile | null {
  const lockPath = path.join(cwd, LOCKFILE_NAME);
  if (!fs.existsSync(lockPath)) return null;

  try {
    const raw = fs.readFileSync(lockPath, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.lockfileVersion === "number" && typeof parsed.packages === "object") {
      return parsed as ModelScriptLockfile;
    }
  } catch {
    // Malformed lockfile
  }
  return null;
}

/**
 * Writes `modelscript.lock` to the given directory deterministically with sorted package keys.
 */
export function writeLockfile(cwd: string, lockfile: ModelScriptLockfile): void {
  const lockPath = path.join(cwd, LOCKFILE_NAME);

  // Sort package keys for deterministic diffs
  const sortedPackages: Record<string, LockfilePackageEntry> = {};
  for (const key of Object.keys(lockfile.packages).sort()) {
    sortedPackages[key] = lockfile.packages[key]!;
  }

  const payload: ModelScriptLockfile = {
    lockfileVersion: lockfile.lockfileVersion || 2,
    packages: sortedPackages,
  };

  fs.writeFileSync(lockPath, JSON.stringify(payload, null, 2) + "\n", "utf-8");
}

/**
 * Adds or updates a package entry in the local workspace lockfile.
 */
export function updateLockfilePackage(
  cwd: string,
  packageName: string,
  entry: LockfilePackageEntry,
): ModelScriptLockfile {
  const lockfile = readLockfile(cwd) || {
    lockfileVersion: 2,
    packages: {},
  };

  lockfile.packages[packageName] = entry;
  writeLockfile(cwd, lockfile);
  return lockfile;
}

/**
 * Removes a package entry from the local workspace lockfile if present.
 */
export function removeLockfilePackage(cwd: string, packageName: string): boolean {
  const lockfile = readLockfile(cwd);
  if (!lockfile || !(packageName in lockfile.packages)) {
    return false;
  }
  Reflect.deleteProperty(lockfile.packages, packageName);
  writeLockfile(cwd, lockfile);
  return true;
}

/**
 * Verifies that a downloaded or local buffer matches the expected integrity hash.
 */
export function verifyIntegrity(buffer: Buffer, expectedIntegrity: string): boolean {
  if (!expectedIntegrity || !expectedIntegrity.trim()) return false;
  const actual = computeBufferIntegrity(buffer);
  return actual.toLowerCase() === expectedIntegrity.toLowerCase();
}
