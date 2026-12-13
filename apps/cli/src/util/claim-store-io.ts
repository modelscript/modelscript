// SPDX-License-Identifier: AGPL-3.0-or-later

import { mergeClaimStores, parseClaimStoreJsonLd, type ClaimStoreDocument } from "@modelscript/ontology";
import fs from "node:fs";
import path from "node:path";

/**
 * Atomically write a UTF-8 file by staging to a unique sibling `.tmp` file
 * and renaming into place (POSIX atomic rename).
 */
export function writeFileAtomicSync(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, "utf-8");
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) {
        fs.unlinkSync(tmp);
      }
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

export interface WorkspaceClaimStoreLoadResult {
  store: ClaimStoreDocument | null;
  files: string[];
  errors: Array<{ file: string; message: string }>;
}

/**
 * Load and merge workspace BFO/IOF JSON-LD claim stores.
 *
 * - If `explicitPath` is provided, resolves relative to `cwd`: if it is a
 *   directory, loads sorted `*.jsonld` files inside it; if it is a file, loads
 *   that file.
 * - Otherwise, loads both `.modelscript/claims.jsonld` and all sorted
 *   `*.jsonld` files in `.modelscript/claims/`.
 * - Parses each file individually and records any parse/validation failures in
 *   `errors` without aborting valid stores.
 */
export function loadWorkspaceClaimStore(cwd: string, explicitPath?: string): WorkspaceClaimStoreLoadResult {
  const files: string[] = [];

  if (explicitPath) {
    const resolved = path.resolve(cwd, explicitPath);
    if (fs.existsSync(resolved)) {
      const st = fs.statSync(resolved);
      if (st.isDirectory()) {
        const entries = fs
          .readdirSync(resolved, { withFileTypes: true })
          .filter((e) => e.isFile() && e.name.endsWith(".jsonld"))
          .map((e) => path.join(resolved, e.name))
          .sort((a, b) => a.localeCompare(b));
        files.push(...entries);
      } else if (st.isFile()) {
        files.push(resolved);
      }
    }
  } else {
    const monoPath = path.join(cwd, ".modelscript", "claims.jsonld");
    if (fs.existsSync(monoPath) && fs.statSync(monoPath).isFile()) {
      files.push(monoPath);
    }
    const shardsDir = path.join(cwd, ".modelscript", "claims");
    if (fs.existsSync(shardsDir) && fs.statSync(shardsDir).isDirectory()) {
      const shardFiles = fs
        .readdirSync(shardsDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".jsonld"))
        .map((e) => path.join(shardsDir, e.name))
        .sort((a, b) => a.localeCompare(b));
      files.push(...shardFiles);
    }
  }

  const validStores: ClaimStoreDocument[] = [];
  const errors: Array<{ file: string; message: string }> = [];

  for (const file of files) {
    try {
      const raw = fs.readFileSync(file, "utf-8");
      validStores.push(parseClaimStoreJsonLd(raw));
    } catch (err) {
      errors.push({
        file,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    store: validStores.length > 0 ? mergeClaimStores(validStores) : null,
    files,
    errors,
  };
}
