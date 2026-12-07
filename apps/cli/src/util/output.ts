// SPDX-License-Identifier: AGPL-3.0-or-later

import { isCliError } from "./cli-error.js";

/** Global CLI output flags populated from root yargs middleware. */
export interface GlobalOutputOptions {
  /** Emit structured machine-readable JSON output. */
  json: boolean;
  /** Suppress non-error informational output. */
  quiet: boolean;
  /** Enable verbose diagnostic logging to stderr. */
  verbose: boolean;
  /** Disable ANSI color escapes in terminal output. */
  noColor: boolean;
}

const DEFAULT_OUTPUT_OPTIONS: GlobalOutputOptions = {
  json: false,
  quiet: false,
  verbose: false,
  noColor: false,
};

let globalOpts: GlobalOutputOptions = { ...DEFAULT_OUTPUT_OPTIONS };

/**
 * Updates global CLI output options (typically invoked from root yargs middleware).
 */
export function setGlobalOutputOptions(opts: Partial<GlobalOutputOptions>): GlobalOutputOptions {
  globalOpts = {
    json: opts.json ?? globalOpts.json,
    quiet: opts.quiet ?? globalOpts.quiet,
    verbose: opts.verbose ?? globalOpts.verbose,
    noColor: opts.noColor ?? globalOpts.noColor,
  };
  return getGlobalOutputOptions();
}

/**
 * Returns a snapshot of the active global CLI output options.
 */
export function getGlobalOutputOptions(): GlobalOutputOptions {
  return { ...globalOpts };
}

/**
 * Resets global CLI output options back to their defaults.
 */
export function resetGlobalOutputOptions(): GlobalOutputOptions {
  globalOpts = { ...DEFAULT_OUTPUT_OPTIONS };
  return getGlobalOutputOptions();
}

/**
 * Determines whether ANSI color output should be emitted, respecting
 * `--no-color`, non-empty `NO_COLOR`, `FORCE_COLOR`, and `process.stdout.isTTY`.
 */
export function supportsColor(): boolean {
  if (globalOpts.noColor) {
    return false;
  }
  const noColorEnv = process.env["NO_COLOR"];
  if (noColorEnv !== undefined && noColorEnv !== "") {
    return false;
  }
  const forceColorEnv = process.env["FORCE_COLOR"];
  if (forceColorEnv !== undefined && forceColorEnv !== "") {
    if (forceColorEnv === "0" || forceColorEnv.toLowerCase() === "false") {
      return false;
    }
    return true;
  }
  return Boolean(process.stdout.isTTY);
}

/**
 * Serializes a value as pretty-printed JSON.
 */
export function formatJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/**
 * Writes standard CLI output to `process.stdout`, honoring `--quiet` and `--json`.
 */
export function writeOutput(textOrData: unknown): void {
  if (globalOpts.quiet) {
    return;
  }
  if (globalOpts.json) {
    process.stdout.write(`${formatJson(textOrData)}\n`);
    return;
  }
  if (typeof textOrData === "string") {
    const line = textOrData.endsWith("\n") ? textOrData : `${textOrData}\n`;
    process.stdout.write(line);
    return;
  }
  process.stdout.write(`${formatJson(textOrData)}\n`);
}

/**
 * Writes a verbose diagnostic message to `process.stderr` when `--verbose` is enabled
 * and `--quiet` is not set.
 */
export function writeVerbose(message: string): void {
  if (!globalOpts.verbose || globalOpts.quiet) {
    return;
  }
  const line = message.endsWith("\n") ? message : `${message}\n`;
  process.stderr.write(line);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Writes an error to `process.stderr`. When `--json` is active, emits a structured
 * JSON object `{ error, code, exitCode, details }` to `process.stderr` so stdout
 * remains clean for piped JSON output.
 */
export function writeError(errOrMessage: unknown, details?: Record<string, unknown>): void {
  const message =
    errOrMessage instanceof Error
      ? errOrMessage.message
      : typeof errOrMessage === "string"
        ? errOrMessage
        : String(errOrMessage);

  const cliErr = isCliError(errOrMessage) ? errOrMessage : undefined;
  const exitCode = cliErr?.exitCode ?? (typeof details?.["exitCode"] === "number" ? details["exitCode"] : 1);
  const code = cliErr?.code ?? (typeof details?.["code"] === "string" ? details["code"] : undefined);

  let mergedDetails: unknown = details;
  if (cliErr?.details !== undefined) {
    if (isPlainRecord(cliErr.details) && details) {
      mergedDetails = { ...cliErr.details, ...details };
    } else {
      mergedDetails = details ?? cliErr.details;
    }
  }

  if (globalOpts.json) {
    const payload: Record<string, unknown> = {
      error: message,
      exitCode,
    };
    if (code !== undefined) {
      payload["code"] = code;
    }
    if (mergedDetails !== undefined) {
      payload["details"] = mergedDetails;
    }
    process.stderr.write(`${formatJson(payload)}\n`);
    return;
  }

  const line = message.endsWith("\n") ? message : `${message}\n`;
  process.stderr.write(line);

  if (globalOpts.verbose && !globalOpts.quiet && errOrMessage instanceof Error && errOrMessage.stack) {
    const stackLines = errOrMessage.stack.split("\n").slice(1).join("\n");
    if (stackLines.trim().length > 0) {
      process.stderr.write(`${stackLines}\n`);
    }
  }
}
