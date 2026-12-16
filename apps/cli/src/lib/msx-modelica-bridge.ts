// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type MsxModelicaCommand = "flatten" | "lint" | "fmu" | "hil" | "sim";

export interface MsxModelicaCliOptions {
  preserveArrays?: boolean | undefined;
  csv?: boolean | undefined;
  stopTime?: number | undefined;
  steps?: number | undefined;
  libDir?: string | undefined;
  outputPath?: string | undefined;
  forceWasm?: boolean | undefined;
  timeoutMs?: number | undefined;
  compilerDir?: string | undefined;
}

export interface MsxModelicaCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  engineUsed: "c99" | "wasm";
}

export interface MsxLintDiagnostic {
  code: number;
  codeLabel: string;
  severity: "error" | "warning" | "info";
  message: string;
}

export interface MsxLintResult {
  ok: boolean;
  diagnostics: MsxLintDiagnostic[];
  stdout: string;
  stderr: string;
  engineUsed: "c99" | "wasm";
}

export interface MsxSimResult {
  ok: boolean;
  solved: number | null;
  stdout: string;
  stderr: string;
  engineUsed: "c99" | "wasm";
}

export interface MsxCompilerPaths {
  compilerDir: string;
  nativeBinaryPath: string;
  runWasmPath: string;
  msMjsPath: string;
  cliWasmPath: string;
}

/**
 * Returns `true` if `--engine=msx` was requested or `MODELSCRIPT_ENGINE=msx` is set
 * without an explicit non-`msx` engine override.
 */
export function isMsxEngineEnabled(explicitEngine?: string): boolean {
  if (explicitEngine === "msx") return true;
  const envVal = (process.env["MODELSCRIPT_ENGINE"] ?? "").trim().toLowerCase();
  if (envVal !== "msx") return false;
  // Honor explicit --engine=<other> CLI flag if provided.
  for (let i = 0; i < process.argv.length; i++) {
    const a = process.argv[i] ?? "";
    if (a.startsWith("--engine=")) {
      return a.slice("--engine=".length).trim().toLowerCase() === "msx";
    }
    if (a === "--engine" && i + 1 < process.argv.length) {
      return (process.argv[i + 1] ?? "").trim().toLowerCase() === "msx";
    }
  }
  return explicitEngine === undefined || explicitEngine === "legacy" || explicitEngine === "js";
}

/**
 * Resolves the `@modelscript/compiler` directory and its native C99 / WASM Modelica CLI entrypoints.
 */
export function resolveMsxModelicaPaths(explicitCompilerDir?: string): MsxCompilerPaths {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    explicitCompilerDir,
    process.env["MSX_COMPILER_DIR"],
    path.resolve(selfDir, "../../../../packages/compiler"),
    path.resolve(selfDir, "../../../packages/compiler"),
    path.resolve(process.cwd(), "packages/compiler"),
    path.resolve(process.cwd(), "../packages/compiler"),
    path.resolve(process.cwd(), "../../packages/compiler"),
  ].filter((p): p is string => Boolean(p));

  let compilerDir: string | undefined;
  for (const cand of candidates) {
    if (
      fs.existsSync(path.join(cand, "dist", "modelica_cli_c99")) ||
      fs.existsSync(path.join(cand, "dist", "modelica_cli.wasm")) ||
      fs.existsSync(path.join(cand, "host", "ms.mjs"))
    ) {
      compilerDir = cand;
      break;
    }
  }

  if (!compilerDir) {
    throw new Error(
      "Could not locate @modelscript/compiler directory (checked packages/compiler/dist/modelica_cli_c99, dist/modelica_cli.wasm, and host/ms.mjs).",
    );
  }

  return {
    compilerDir,
    nativeBinaryPath: path.join(compilerDir, "dist", "modelica_cli_c99"),
    runWasmPath: path.join(compilerDir, "host", "run-wasm.mjs"),
    msMjsPath: path.join(compilerDir, "host", "ms.mjs"),
    cliWasmPath: path.join(compilerDir, "dist", "modelica_cli.wasm"),
  };
}

/**
 * Infers the primary Modelica class name from source text or file path when no explicit class name is given.
 */
export function inferMsxModelicaClassName(sourceText: string, filePath?: string): string {
  const match =
    /\b(?:partial\s+)?(?:model|class|block|connector|record|package|function|type)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
      sourceText,
    );
  if (match?.[1]) return match[1];
  if (filePath) return path.basename(filePath, path.extname(filePath));
  return "Main";
}

/**
 * Invokes the ModelScript Modelica CLI (`modelica_cli_c99`, falling back to
 * `node host/run-wasm.mjs dist/modelica_cli.wasm` or `node host/ms.mjs mo`).
 */
export function runMsxModelicaCli(
  command: MsxModelicaCommand,
  fileOrDir: string,
  className: string,
  options: MsxModelicaCliOptions = {},
): MsxModelicaCliResult {
  const paths = resolveMsxModelicaPaths(options.compilerDir);
  const cliArgs: string[] = [command, fileOrDir, className];
  if (options.preserveArrays) {
    cliArgs.push("--preserve-arrays");
  }
  if (options.csv) {
    cliArgs.push("--csv");
  }
  if (options.stopTime !== undefined && Number.isFinite(options.stopTime)) {
    cliArgs.push(`--stop=${options.stopTime}`);
  }
  if (options.steps !== undefined && Number.isFinite(options.steps) && options.steps > 0) {
    cliArgs.push(`--steps=${Math.round(options.steps)}`);
  }
  if (options.libDir) {
    cliArgs.push("--lib", options.libDir);
  }
  if (options.outputPath) {
    cliArgs.push("-o", options.outputPath);
  }

  const timeout = options.timeoutMs ?? 60_000;
  const useNative = !options.forceWasm && fs.existsSync(paths.nativeBinaryPath);

  if (useNative) {
    const res = spawnSync(paths.nativeBinaryPath, cliArgs, {
      encoding: "utf8",
      timeout,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (res.error) {
      throw res.error;
    }
    return {
      exitCode: res.status ?? 1,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      engineUsed: "c99",
    };
  }

  if (fs.existsSync(paths.runWasmPath) && fs.existsSync(paths.cliWasmPath)) {
    const res = spawnSync(process.execPath, [paths.runWasmPath, paths.cliWasmPath, ...cliArgs], {
      encoding: "utf8",
      timeout,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (res.error) {
      throw res.error;
    }
    return {
      exitCode: res.status ?? 1,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      engineUsed: "wasm",
    };
  }

  if (!fs.existsSync(paths.msMjsPath)) {
    throw new Error(
      `Neither native '${paths.nativeBinaryPath}' nor WASM runner '${paths.runWasmPath}' + '${paths.cliWasmPath}' exists.`,
    );
  }

  const res = spawnSync(process.execPath, [paths.msMjsPath, "mo", ...cliArgs], {
    encoding: "utf8",
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) {
    throw res.error;
  }
  return {
    exitCode: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    engineUsed: "wasm",
  };
}

/** Flattens a Modelica class using the `msx` Modelica compiler. */
export function flattenWithMsx(
  fileOrDir: string,
  className: string,
  options: MsxModelicaCliOptions = {},
): MsxModelicaCliResult {
  const res = runMsxModelicaCli("flatten", fileOrDir, className, options);
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || `msx mo flatten exited with code ${res.exitCode}`);
  }
  return res;
}

/** Lints a Modelica file/class using the `msx` Modelica compiler. */
export function lintWithMsx(fileOrDir: string, className: string, options: MsxModelicaCliOptions = {}): MsxLintResult {
  const res = runMsxModelicaCli("lint", fileOrDir, className, options);
  const diagnostics: MsxLintDiagnostic[] = [];
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("OK ")) continue;
    const match = /^M(\d+):\s*(.+)$/.exec(line);
    if (match?.[1] && match[2]) {
      const code = Number(match[1]);
      diagnostics.push({
        code,
        codeLabel: `M${code}`,
        severity: "error",
        message: match[2],
      });
    }
  }
  return {
    ok: res.exitCode === 0 && diagnostics.length === 0,
    diagnostics,
    stdout: res.stdout,
    stderr: res.stderr,
    engineUsed: res.engineUsed,
  };
}

/** Exports FMI `modelDescription.xml` for a Modelica class using the `msx` Modelica compiler. */
export function fmuWithMsx(
  fileOrDir: string,
  className: string,
  options: MsxModelicaCliOptions = {},
): MsxModelicaCliResult {
  const res = runMsxModelicaCli("fmu", fileOrDir, className, options);
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || `msx mo fmu exited with code ${res.exitCode}`);
  }
  return res;
}

/** Generates C99 HIL code for a Modelica class using the `msx` Modelica compiler. */
export function hilWithMsx(
  fileOrDir: string,
  className: string,
  options: MsxModelicaCliOptions = {},
): MsxModelicaCliResult {
  const res = runMsxModelicaCli("hil", fileOrDir, className, options);
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || `msx mo hil exited with code ${res.exitCode}`);
  }
  return res;
}

/** Simulates a Modelica class using the `msx` Modelica compiler. */
export function simWithMsx(fileOrDir: string, className: string, options: MsxModelicaCliOptions = {}): MsxSimResult {
  const res = runMsxModelicaCli("sim", fileOrDir, className, options);
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || `msx mo sim exited with code ${res.exitCode}`);
  }
  const match = /OK\s+solved=(\d+)/.exec(res.stdout);
  return {
    ok: true,
    solved: match?.[1] ? Number(match[1]) : null,
    stdout: res.stdout,
    stderr: res.stderr,
    engineUsed: res.engineUsed,
  };
}
