// SPDX-License-Identifier: AGPL-3.0-or-later

import fs, { type Dirent, type Stats } from "node:fs";
import { basename, extname, isAbsolute, join, resolve, sep } from "node:path";
import { mcpWorkspaceRootStorage, resolveWorkspacePath, runWithWorkspaceRoot } from "./tools/shared.js";

export type { Dirent, Stats };

export interface FileSystem {
  basename(path: string): string;
  extname(path: string): string;
  join(...paths: string[]): string;
  read(path: string): string;
  readBinary?(path: string): Uint8Array;
  readdir(path: string): Dirent[];
  resolve(...paths: string[]): string;
  sep: string;
  stat(path: string): Stats | null;
}

export interface NodeFileSystemOptions {
  /** Optional explicit workspace root confining all filesystem reads/stats. */
  workspaceRoot?: string | undefined;
}

export class NodeFileSystem implements FileSystem {
  private readonly configuredWorkspaceRoot: string | undefined;

  constructor(options?: string | NodeFileSystemOptions) {
    const raw = typeof options === "string" ? options : options?.workspaceRoot;
    this.configuredWorkspaceRoot = raw && raw.trim() !== "" ? resolve(raw.trim()) : undefined;
  }

  private getEffectiveWorkspaceRoot(): string | undefined {
    if (this.configuredWorkspaceRoot !== undefined) {
      return this.configuredWorkspaceRoot;
    }
    const tenantRoot = mcpWorkspaceRootStorage.getStore();
    if (tenantRoot && tenantRoot.trim() !== "") {
      return resolve(tenantRoot.trim());
    }
    const envRoot = process.env["MSX_MCP_WORKSPACE_ROOT"];
    if (envRoot && envRoot.trim() !== "") {
      return resolve(envRoot.trim());
    }
    return undefined;
  }

  private resolveConfinedPath(targetPath: string): string {
    const effectiveRoot = this.getEffectiveWorkspaceRoot();
    if (!effectiveRoot) {
      return targetPath;
    }
    return runWithWorkspaceRoot(effectiveRoot, () => resolveWorkspacePath(targetPath));
  }

  basename(path: string): string {
    return basename(path);
  }

  extname(path: string): string {
    return extname(path);
  }

  join(...paths: string[]): string {
    return join(...paths);
  }

  read(path: string): string {
    return fs.readFileSync(this.resolveConfinedPath(path), "utf8");
  }

  readBinary(path: string): Uint8Array {
    return fs.readFileSync(this.resolveConfinedPath(path));
  }

  readdir(path: string): Dirent[] {
    return fs.readdirSync(this.resolveConfinedPath(path), { withFileTypes: true });
  }

  resolve(...paths: string[]): string {
    const effectiveRoot = this.getEffectiveWorkspaceRoot();
    const firstPath = paths[0];
    if (effectiveRoot && firstPath !== undefined && !isAbsolute(firstPath)) {
      return resolve(effectiveRoot, ...paths);
    }
    return resolve(...paths);
  }

  get sep(): string {
    return sep;
  }

  stat(path: string): Stats | null {
    return fs.statSync(this.resolveConfinedPath(path), { throwIfNoEntry: false }) ?? null;
  }
}
