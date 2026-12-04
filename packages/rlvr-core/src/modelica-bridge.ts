// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/rlvr-core — Modelica WASM Parser, Flattener, and Arena Simulator Bridge.
 */

import type { Dirent, FileSystem, Parser, Stats } from "@modelscript/dsl/utils";
import { Context } from "@modelscript/modelica";
import { createWasmParser } from "@modelscript/modelica/parser";
import { initBltWasm, type DAEBuilder } from "@modelscript/runtime";
import { simulateArenaAsync, type ArenaSimulateOptions, type ArenaSimulationResult } from "@modelscript/simulate";
import { createRequire } from "node:module";
import path from "node:path";
import type { RlvrDiagnostic, RlvrEnvFile } from "./schema.js";

class MemoryFileSystem implements FileSystem {
  private readonly files = new Map<string, string>();

  constructor(initialFiles: readonly RlvrEnvFile[]) {
    for (const f of initialFiles) {
      this.files.set(this.normalize(f.path), f.content);
    }
  }

  private normalize(p: string): string {
    return p.replaceAll("\\", "/").replace(/^\/+/, "");
  }

  public basename(p: string): string {
    return path.posix.basename(p);
  }

  public extname(p: string): string {
    return path.posix.extname(p);
  }

  public join(...paths: string[]): string {
    return path.posix.join(...paths);
  }

  public read(p: string): string {
    const content = this.files.get(this.normalize(p));
    if (content === undefined) {
      throw new Error(`Virtual file not found: ${p}`);
    }
    return content;
  }

  public readBinary(p: string): Uint8Array {
    return new TextEncoder().encode(this.read(p));
  }

  public readdir(): Dirent[] {
    return [];
  }

  public resolve(...paths: string[]): string {
    return path.posix.resolve(...paths);
  }

  public readonly sep = "/";

  public stat(p: string): Stats | null {
    const content = this.files.get(this.normalize(p));
    if (content === undefined) return null;
    const now = new Date();
    return {
      atime: now,
      ctime: now,
      mtime: now,
      size: content.length,
      isFile: () => true,
      isDirectory: () => false,
    };
  }
}

interface ModelicaWasmRuntime {
  parser: Parser;
  facade: {
    parseIncremental?: (source: string, oldTree: number, start: number, end: number, uri: string) => number;
    getDiagnostics?: (
      root: number,
      oldTree: number,
      rev: number,
      source: string,
    ) => Array<{
      severity?: number | string | undefined;
      message?: string | undefined;
      code?: string | number | undefined;
      range?: { start: { line: number; character: number } } | undefined;
      startLine?: number | undefined;
      startColumn?: number | undefined;
    }>;
  };
}

let cachedRuntimePromise: Promise<ModelicaWasmRuntime> | null = null;

export async function ensureModelicaRuntime(): Promise<ModelicaWasmRuntime> {
  if (!cachedRuntimePromise) {
    cachedRuntimePromise = (async () => {
      await initBltWasm();
      const require = createRequire(import.meta.url);
      const wasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");
      const created = await createWasmParser(wasmPath);
      const parser = created.parser as unknown as Parser;
      Context.registerParser(".mo", parser);
      return {
        parser,
        facade: created.facade as ModelicaWasmRuntime["facade"],
      };
    })();
  }
  return cachedRuntimePromise;
}

function mapSeverity(sev: number | string | undefined): RlvrDiagnostic["severity"] {
  if (typeof sev === "string") {
    const lower = sev.toLowerCase();
    if (lower === "warning") return "warning";
    if (lower === "info" || lower === "information" || lower === "hint") return "info";
    return "error";
  }
  if (sev === 2) return "warning";
  if (sev === 3 || sev === 4) return "info";
  return "error";
}

export interface ModelicaCompileResult {
  arena: DAEBuilder | null;
  diagnostics: RlvrDiagnostic[];
  hasErrors: boolean;
}

export async function compileModelicaFiles(
  files: readonly RlvrEnvFile[],
  targetModelName: string,
  targetEntryPath: string,
): Promise<ModelicaCompileResult> {
  const { facade } = await ensureModelicaRuntime();
  const moFiles = files.filter((f) => f.path.endsWith(".mo"));
  const ctx = new Context(new MemoryFileSystem(moFiles));
  const diagnostics: RlvrDiagnostic[] = [];

  let targetUri = "";
  for (const file of moFiles) {
    const uri = `memfs:///${file.path.replace(/^\/+/, "")}`;
    if (file.path === targetEntryPath) {
      targetUri = uri;
    }

    if (typeof facade.parseIncremental === "function" && typeof facade.getDiagnostics === "function") {
      try {
        const root = facade.parseIncremental(file.content, 0, 0, file.content.length, uri);
        if (root > 0) {
          const cstDiags = facade.getDiagnostics(root, 0, 0, file.content);
          for (const d of cstDiags) {
            // Single-file CST checks cannot resolve classes defined in sibling workspace files;
            // unresolved cross-file classes are verified during ctx.flattenArena().
            if (moFiles.length > 1 && Number(d.code) === 2003) {
              continue;
            }
            const line = d.range ? d.range.start.line + 1 : d.startLine;
            const column = d.range ? d.range.start.character + 1 : d.startColumn;
            diagnostics.push({
              severity: mapSeverity(d.severity),
              message: d.message ?? "Modelica syntax/lint error.",
              code: d.code,
              path: file.path,
              line,
              column,
            });
          }
        }
      } catch (err: unknown) {
        diagnostics.push({
          severity: "error",
          message: err instanceof Error ? err.message : String(err),
          path: file.path,
        });
      }
    }

    try {
      ctx.load(file.content, uri);
    } catch (err: unknown) {
      diagnostics.push({
        severity: "error",
        message: err instanceof Error ? err.message : String(err),
        path: file.path,
      });
    }
  }

  if (!targetUri && moFiles.length > 0) {
    targetUri = `memfs:///${moFiles[moFiles.length - 1]!.path.replace(/^\/+/, "")}`;
  }

  let arena: DAEBuilder | null = null;
  try {
    arena = ctx.flattenArena(targetModelName, undefined, targetUri || undefined);
  } catch (err: unknown) {
    diagnostics.push({
      severity: "error",
      message: `Flattening failed for '${targetModelName}': ${err instanceof Error ? err.message : String(err)}`,
      path: targetEntryPath,
    });
  }

  if (!arena) {
    diagnostics.push({
      severity: "error",
      message: `Could not resolve or flatten Modelica class '${targetModelName}'.`,
      path: targetEntryPath,
    });
  } else {
    const arenaDiags = arena.diagnostics ?? [];
    for (const d of arenaDiags) {
      diagnostics.push({
        severity: mapSeverity(d.severity),
        message: d.message ?? "DAE diagnostic.",
        code: d.code,
        path: targetEntryPath,
      });
    }
  }

  const hasErrors = diagnostics.some((d) => d.severity === "error");
  return { arena, diagnostics, hasErrors };
}

export async function simulateModelicaArena(
  arena: DAEBuilder,
  options: {
    startTime?: number | undefined;
    stopTime?: number | undefined;
    step?: number | undefined;
    solver?: string | undefined;
    parameterOverrides?: Record<string, number> | undefined;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<ArenaSimulationResult> {
  const simOpts: ArenaSimulateOptions = {
    startTime: options.startTime ?? 0,
    stopTime: options.stopTime ?? 5,
    step: options.step ?? 0.02,
    solver: (options.solver as ArenaSimulateOptions["solver"]) ?? "rk4",
    signal: options.signal,
  };
  if (options.parameterOverrides && Object.keys(options.parameterOverrides).length > 0) {
    simOpts.parameterOverrides = new Map(Object.entries(options.parameterOverrides));
  }
  return simulateArenaAsync(arena, simOpts);
}
