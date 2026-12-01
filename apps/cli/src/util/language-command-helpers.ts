// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import path from "node:path";

export interface CliInputFile {
  rawFile: string;
  absPath: string;
  baseName: string;
  content: string;
}

export interface ResolveCliInputFilesOptions {
  emptyErrorMessage: string;
  notFoundErrorMessage?: ((absPath: string) => string) | undefined;
}

/**
 * Resolve, validate, and read UTF-8 CLI input files, exiting with status 1 on
 * missing arguments or non-existent paths.
 */
export function resolveCliInputFiles(
  rawFiles: readonly string[],
  options: ResolveCliInputFilesOptions,
): CliInputFile[] {
  if (rawFiles.length === 0) {
    console.error(options.emptyErrorMessage);
    process.exit(1);
  }

  const inputs: CliInputFile[] = [];
  for (const rawFile of rawFiles) {
    const absPath = path.resolve(process.cwd(), rawFile);
    if (!fs.existsSync(absPath)) {
      const msg = options.notFoundErrorMessage
        ? options.notFoundErrorMessage(absPath)
        : `Error: File not found: ${absPath}`;
      console.error(msg);
      process.exit(1);
    }

    const content = fs.readFileSync(absPath, "utf-8");
    const baseName = path.basename(absPath, path.extname(absPath));
    inputs.push({ rawFile, absPath, baseName, content });
  }
  return inputs;
}

export interface WriteOrPreviewTextOutputOptions {
  writtenMessage: (resolvedPath: string, rawOut: string) => string;
  previewMaxChars?: number | undefined;
  previewSuffix?: string | undefined;
}

/**
 * Write text output to `outPath` (creating parent directories as needed) or
 * log the full/preview text to stdout when no output path is provided.
 */
export function writeOrPreviewTextOutput(
  text: string,
  outPath: string | undefined,
  options: WriteOrPreviewTextOutputOptions,
): void {
  if (outPath !== undefined && outPath.length > 0) {
    const resolvedPath = path.resolve(process.cwd(), outPath);
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    fs.writeFileSync(resolvedPath, text, "utf-8");
    console.log(options.writtenMessage(resolvedPath, outPath));
    return;
  }

  if (options.previewMaxChars !== undefined && text.length > options.previewMaxChars) {
    console.log(text.slice(0, options.previewMaxChars) + (options.previewSuffix ?? ""));
  } else {
    console.log(text);
  }
}

export type LintSeverityStyle = "bracket" | "plain" | "icon";

/**
 * Format a lint diagnostic severity into standardized label text.
 */
export function formatLintSeverity(severity: string, style: LintSeverityStyle = "plain"): string {
  const normalized = severity.toLowerCase();
  const level =
    normalized === "error" ? "error" : normalized === "warning" || normalized === "warn" ? "warning" : "info";

  if (style === "icon") {
    return level === "error" ? "✖ ERROR" : level === "warning" ? "▲ WARN" : "ℹ INFO";
  }

  const label = level === "error" ? "ERROR" : level === "warning" ? "WARN" : "INFO";
  return style === "bracket" ? `[${label}]` : label;
}

/**
 * Return true when any diagnostic has `"error"` severity.
 */
export function hasErrorDiagnostics(diagnostics: ReadonlyArray<{ severity?: string | undefined }>): boolean {
  return diagnostics.some((d) => d.severity?.toLowerCase() === "error");
}
