// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Clang / CMake Compilation Database (`compile_commands.json`) Parser & Flag Extractor.
 *
 * Parses `compile_commands.json` entries (both `arguments` arrays and shell-quoted
 * `command` strings), extracts preprocessor defines (`-D`), undefines (`-U`), include
 * directories (`-I`, `-isystem`), and C standard flags (`-std=...`), and resolves
 * normalized workspace file targets.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";

export interface CompileCommandEntry {
  readonly directory: string;
  readonly file: string;
  readonly arguments?: readonly string[] | undefined;
  readonly command?: string | undefined;
  readonly output?: string | undefined;
}

export interface ExtractedCompilerFlags {
  readonly defines: Record<string, string>;
  readonly undefines: string[];
  readonly includePaths: string[];
  readonly standard?: string | undefined;
}

export interface ResolveCompileCommandsOptions {
  /** Optional workspace root used to produce workspace-relative `uri` paths. */
  readonly workspaceRoot?: string | undefined;
  /** Whether to resolve relative `-I`/`-isystem` paths against `entry.directory` (default: true). */
  readonly resolveIncludePaths?: boolean | undefined;
  /** Output URI style: `"path"` (default normalized path) or `"file"` (`file://` URL). */
  readonly uriScheme?: "path" | "file" | undefined;
}

export interface CompileCommandTarget {
  readonly uri: string;
  readonly directory: string;
  readonly defines: Record<string, string>;
  readonly undefines: string[];
  readonly includePaths: string[];
  readonly standard?: string | undefined;
}

/**
 * Splits a shell-quoted compiler `command` string into individual arguments,
 * preserving spaces inside single/double quotes and handling backslash escapes.
 */
export function splitCommandArguments(command: string): string[] {
  const args: string[] = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i] ?? "";

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }

    if (quote === '"') {
      if (ch === "\\" && i + 1 < command.length) {
        const next = command[i + 1] ?? "";
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i++;
        } else {
          current += ch;
        }
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === "\\" && i + 1 < command.length) {
      current += command[i + 1] ?? "";
      i++;
      inToken = true;
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (inToken) {
    args.push(current);
  }

  return args;
}

/**
 * Parses a Clang/CMake `compile_commands.json` payload into normalized `CompileCommandEntry[]`.
 */
export function parseCompileCommands(jsonText: string): CompileCommandEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid compile_commands.json: ${msg}`, { cause: err });
  }

  if (!Array.isArray(parsed)) {
    throw new Error("Invalid compile_commands.json: root JSON value must be an array.");
  }

  const entries: CompileCommandEntry[] = [];
  for (let idx = 0; idx < parsed.length; idx++) {
    const raw: unknown = parsed[idx];
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error(`Invalid compile_commands.json entry at index ${idx}: expected object.`);
    }
    const rec = raw as Record<string, unknown>;
    const directory = rec["directory"];
    const file = rec["file"];
    if (typeof directory !== "string" || typeof file !== "string") {
      throw new Error(`Invalid compile_commands.json entry at index ${idx}: 'directory' and 'file' must be strings.`);
    }

    const rawArgs = rec["arguments"];
    const rawCommand = rec["command"];
    const rawOutput = rec["output"];

    let args: string[] | undefined;
    if (Array.isArray(rawArgs)) {
      args = rawArgs.filter((a): a is string => typeof a === "string");
    } else if (typeof rawCommand === "string") {
      args = splitCommandArguments(rawCommand);
    }

    entries.push({
      directory,
      file,
      arguments: args,
      command: typeof rawCommand === "string" ? rawCommand : undefined,
      output: typeof rawOutput === "string" ? rawOutput : undefined,
    });
  }

  return entries;
}

function addDefineFromSpec(spec: string, definesMap: Map<string, string>): void {
  if (!spec) return;
  const eqIdx = spec.indexOf("=");
  if (eqIdx === -1) {
    definesMap.set(spec, "1");
  } else {
    const name = spec.slice(0, eqIdx);
    const value = spec.slice(eqIdx + 1);
    if (name) {
      definesMap.set(name, value);
    }
  }
}

/**
 * Extracts `-D` macro defines, `-U` undefines, `-I`/`-isystem` include paths,
 * and `-std=...` language standard from a `CompileCommandEntry`.
 */
export function extractCompilerFlags(entry: CompileCommandEntry): ExtractedCompilerFlags {
  const args = entry.arguments ?? (entry.command ? splitCommandArguments(entry.command) : []);
  const definesMap = new Map<string, string>();
  const undefinesSet = new Set<string>();
  const includePaths: string[] = [];
  let standard: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (!arg) continue;

    if (arg === "-D") {
      const next = args[i + 1];
      if (next !== undefined) {
        addDefineFromSpec(next, definesMap);
        i++;
      }
      continue;
    }
    if (arg.startsWith("-D") && arg.length > 2) {
      addDefineFromSpec(arg.slice(2), definesMap);
      continue;
    }

    if (arg === "-U") {
      const next = args[i + 1];
      if (next) {
        undefinesSet.add(next);
        definesMap.delete(next);
        i++;
      }
      continue;
    }
    if (arg.startsWith("-U") && arg.length > 2) {
      const name = arg.slice(2);
      undefinesSet.add(name);
      definesMap.delete(name);
      continue;
    }

    if (arg === "-I" || arg === "-isystem") {
      const next = args[i + 1];
      if (next) {
        includePaths.push(next);
        i++;
      }
      continue;
    }
    if (arg.startsWith("-I") && arg.length > 2) {
      includePaths.push(arg.slice(2));
      continue;
    }
    if (arg.startsWith("-isystem") && arg.length > 8) {
      includePaths.push(arg.slice(8));
      continue;
    }

    if (arg.startsWith("-std=")) {
      standard = arg.slice(5);
      continue;
    }
    if (arg.startsWith("--std=")) {
      standard = arg.slice(6);
      continue;
    }
    if (arg === "-std") {
      const next = args[i + 1];
      if (next) {
        standard = next;
        i++;
      }
    }
  }

  return {
    defines: Object.fromEntries(definesMap),
    undefines: Array.from(undefinesSet),
    includePaths,
    standard,
  };
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function isPosixOrDriveAbsolute(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
}

function resolvePosixPath(baseDir: string, targetPath: string): string {
  const normBase = toPosix(baseDir);
  const normTarget = toPosix(targetPath);
  if (isPosixOrDriveAbsolute(normTarget)) {
    return path.posix.normalize(normTarget);
  }
  return path.posix.resolve(normBase, normTarget);
}

/**
 * Resolves `CompileCommandEntry[]` into normalized workspace file targets
 * with resolved `uri`, `directory`, `defines`, `undefines`, `includePaths`, and `standard`.
 */
export function resolveCompileCommandsTargets(
  entries: readonly CompileCommandEntry[],
  options: ResolveCompileCommandsOptions = {},
): CompileCommandTarget[] {
  const resolveIncludes = options.resolveIncludePaths ?? true;
  const uriScheme = options.uriScheme ?? "path";
  const normRoot = options.workspaceRoot
    ? path.posix.normalize(toPosix(options.workspaceRoot)).replace(/\/+$/, "")
    : undefined;

  const targetByUri = new Map<string, CompileCommandTarget>();

  for (const entry of entries) {
    const normDirectory = path.posix.normalize(toPosix(entry.directory)).replace(/\/+$/, "") || "/";
    const absFile = resolvePosixPath(normDirectory, entry.file);

    let uri: string;
    if (uriScheme === "file") {
      uri = pathToFileURL(absFile).href;
    } else if (normRoot && (absFile === normRoot || absFile.startsWith(`${normRoot}/`))) {
      uri = path.posix.relative(normRoot, absFile);
    } else {
      uri = absFile;
    }

    const flags = extractCompilerFlags(entry);
    const seenIncludes = new Set<string>();
    const normalizedIncludes: string[] = [];
    for (const inc of flags.includePaths) {
      const resolvedInc = resolveIncludes ? resolvePosixPath(normDirectory, inc) : path.posix.normalize(toPosix(inc));
      if (!seenIncludes.has(resolvedInc)) {
        seenIncludes.add(resolvedInc);
        normalizedIncludes.push(resolvedInc);
      }
    }

    targetByUri.set(uri, {
      uri,
      directory: normDirectory,
      defines: flags.defines,
      undefines: flags.undefines,
      includePaths: normalizedIncludes,
      standard: flags.standard,
    });
  }

  return Array.from(targetByUri.values());
}
