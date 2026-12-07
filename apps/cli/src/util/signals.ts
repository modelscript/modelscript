// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Registers idempotent `SIGINT` and `SIGTERM` shutdown handlers that invoke `cleanup()` at most once,
 * log any cleanup errors to `process.stderr`, and set `process.exitCode` (`130` for `SIGINT`,
 * `143` for `SIGTERM`).
 *
 * Returns an `unregister()` function that removes both listeners so commands that finish normally
 * do not leak `process` signal listeners.
 */
export function registerShutdownHandler(cleanup: () => void | Promise<void>): () => void {
  let triggered = false;
  let unregistered = false;

  const unregister = () => {
    if (unregistered) return;
    unregistered = true;
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  };

  const handleSignal = (signal: "SIGINT" | "SIGTERM") => {
    if (triggered) return;
    triggered = true;
    unregister();
    process.exitCode = signal === "SIGINT" ? 130 : 143;

    try {
      const result = cleanup();
      if (result && typeof (result as Promise<void>).then === "function") {
        void (result as Promise<void>).catch((err: unknown) => {
          const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
          process.stderr.write(`[shutdown] Cleanup failed on ${signal}: ${msg}\n`);
        });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
      process.stderr.write(`[shutdown] Cleanup failed on ${signal}: ${msg}\n`);
    }
  };

  const onSigint = () => handleSignal("SIGINT");
  const onSigterm = () => handleSignal("SIGTERM");

  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  return unregister;
}
