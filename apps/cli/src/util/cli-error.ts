// SPDX-License-Identifier: AGPL-3.0-or-later

/** Optional structured metadata attached to a {@link CliError}. */
export interface CliErrorOptions {
  /** Process exit code to report (defaults to `1`). */
  exitCode?: number | undefined;
  /** Optional machine-readable error code (e.g., `"MODEL_NOT_FOUND"`). */
  code?: string | undefined;
  /** Optional structured error details for `--json` error output. */
  details?: unknown;
  /** Underlying error cause. */
  cause?: unknown;
}

/**
 * Structured CLI error carrying a process exit code, optional machine-readable
 * error code, and optional details payload. Command handlers should throw
 * `CliError` instead of calling `process.exit()` directly.
 */
export class CliError extends Error {
  readonly exitCode: number;
  readonly code?: string | undefined;
  readonly details?: unknown;

  constructor(message: string, optionsOrExitCode?: number | CliErrorOptions, code?: string, details?: unknown) {
    const opts: CliErrorOptions =
      typeof optionsOrExitCode === "number"
        ? { exitCode: optionsOrExitCode, code, details }
        : (optionsOrExitCode ?? {});

    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "CliError";
    this.exitCode = opts.exitCode ?? 1;
    this.code = opts.code ?? code;
    this.details = opts.details ?? details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Type guard checking whether an unknown thrown value is a {@link CliError}.
 */
export function isCliError(err: unknown): err is CliError {
  if (err instanceof CliError) {
    return true;
  }
  return (
    err instanceof Error && err.name === "CliError" && typeof (err as { exitCode?: unknown }).exitCode === "number"
  );
}
