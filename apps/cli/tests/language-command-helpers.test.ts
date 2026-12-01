// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  formatLintSeverity,
  hasErrorDiagnostics,
  resolveCliInputFiles,
  writeOrPreviewTextOutput,
} from "../src/util/language-command-helpers.js";

class MockExitError extends Error {
  readonly code: number | undefined;
  constructor(code: number | undefined) {
    super(`Mock process.exit(${String(code)})`);
    this.code = code;
  }
}

function withMockedExitAndStderr(fn: () => void): { exitCode: number | undefined; stderr: string[] } {
  const origExit = process.exit;
  const origError = console.error;
  const stderr: string[] = [];
  let exitCode: number | undefined;

  console.error = (...args: unknown[]) => {
    stderr.push(args.map((a) => String(a)).join(" "));
  };
  process.exit = ((code?: string | number | null) => {
    exitCode = typeof code === "number" ? code : code === undefined || code === null ? undefined : Number(code);
    throw new MockExitError(exitCode);
  }) as never;

  try {
    fn();
    assert.fail("Expected process.exit to be called");
  } catch (err) {
    assert.ok(err instanceof MockExitError, `Unexpected error thrown: ${String(err)}`);
  } finally {
    process.exit = origExit;
    console.error = origError;
  }

  return { exitCode, stderr };
}

function withCapturedStdout(fn: () => void): string[] {
  const origLog = console.log;
  const logs: string[] = [];
  console.log = (...args: unknown[]) => {
    logs.push(args.map((a) => String(a)).join(" "));
  };
  try {
    fn();
  } finally {
    console.log = origLog;
  }
  return logs;
}

test("language-command-helpers", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-lang-helpers-"));

  try {
    await t.test("resolveCliInputFiles reads single and multiple valid files", () => {
      const fileA = path.join(tmpDir, "alpha.atp");
      const fileB = path.join(tmpDir, "sub", "beta.dat");
      fs.mkdirSync(path.dirname(fileB), { recursive: true });
      fs.writeFileSync(fileA, "TITLE ALPHA\n", "utf-8");
      fs.writeFileSync(fileB, "TITLE BETA\n", "utf-8");

      const relB = path.relative(process.cwd(), fileB);
      const resolved = resolveCliInputFiles([fileA, relB], {
        emptyErrorMessage: "Error: empty",
      });

      assert.equal(resolved.length, 2);
      assert.deepEqual(resolved[0], {
        rawFile: fileA,
        absPath: path.resolve(fileA),
        baseName: "alpha",
        content: "TITLE ALPHA\n",
      });
      assert.deepEqual(resolved[1], {
        rawFile: relB,
        absPath: path.resolve(fileB),
        baseName: "beta",
        content: "TITLE BETA\n",
      });
    });

    await t.test("resolveCliInputFiles exits with code 1 when file list is empty", () => {
      const { exitCode, stderr } = withMockedExitAndStderr(() => {
        resolveCliInputFiles([], {
          emptyErrorMessage: "[test] No files provided.",
        });
      });
      assert.equal(exitCode, 1);
      assert.deepEqual(stderr, ["[test] No files provided."]);
    });

    await t.test("resolveCliInputFiles exits with code 1 on missing file with default or custom message", () => {
      const missingPath = path.join(tmpDir, "does-not-exist.inp");

      const defaultResult = withMockedExitAndStderr(() => {
        resolveCliInputFiles([missingPath], {
          emptyErrorMessage: "empty",
        });
      });
      assert.equal(defaultResult.exitCode, 1);
      assert.deepEqual(defaultResult.stderr, [`Error: File not found: ${path.resolve(missingPath)}`]);

      const customResult = withMockedExitAndStderr(() => {
        resolveCliInputFiles([missingPath], {
          emptyErrorMessage: "empty",
          notFoundErrorMessage: (absPath) => `[custom] Missing: ${absPath}`,
        });
      });
      assert.equal(customResult.exitCode, 1);
      assert.deepEqual(customResult.stderr, [`[custom] Missing: ${path.resolve(missingPath)}`]);
    });

    await t.test("writeOrPreviewTextOutput creates parent dirs and writes exact text when outPath is given", () => {
      const outPath = path.join(tmpDir, "nested", "dir", "output.dae");
      const content = "DAE model Test\n  Real x;\nend Test;\n";

      const logs = withCapturedStdout(() => {
        writeOrPreviewTextOutput(content, outPath, {
          writtenMessage: (resolvedPath, rawOut) => `Wrote ${rawOut} -> ${resolvedPath}`,
        });
      });

      assert.equal(fs.existsSync(outPath), true);
      assert.equal(fs.readFileSync(outPath, "utf-8"), content);
      assert.deepEqual(logs, [`Wrote ${outPath} -> ${path.resolve(outPath)}`]);
    });

    await t.test("writeOrPreviewTextOutput prints full or truncated preview when outPath is undefined", () => {
      const shortText = "hello world";
      const fullLogs = withCapturedStdout(() => {
        writeOrPreviewTextOutput(shortText, undefined, {
          writtenMessage: () => "unused",
        });
      });
      assert.deepEqual(fullLogs, [shortText]);

      const withinLimitLogs = withCapturedStdout(() => {
        writeOrPreviewTextOutput(shortText, undefined, {
          writtenMessage: () => "unused",
          previewMaxChars: 50,
          previewSuffix: "\n... (truncated)",
        });
      });
      assert.deepEqual(withinLimitLogs, [shortText]);

      const longText = "0123456789abcdef";
      const truncatedWithSuffix = withCapturedStdout(() => {
        writeOrPreviewTextOutput(longText, undefined, {
          writtenMessage: () => "unused",
          previewMaxChars: 10,
          previewSuffix: "\n... (truncated)",
        });
      });
      assert.deepEqual(truncatedWithSuffix, ["0123456789\n... (truncated)"]);

      const truncatedWithoutSuffix = withCapturedStdout(() => {
        writeOrPreviewTextOutput(longText, undefined, {
          writtenMessage: () => "unused",
          previewMaxChars: 6,
        });
      });
      assert.deepEqual(truncatedWithoutSuffix, ["012345"]);
    });

    await t.test("formatLintSeverity formats all severities across plain, bracket, and icon styles", () => {
      assert.equal(formatLintSeverity("error"), "ERROR");
      assert.equal(formatLintSeverity("warning"), "WARN");
      assert.equal(formatLintSeverity("warn"), "WARN");
      assert.equal(formatLintSeverity("info"), "INFO");
      assert.equal(formatLintSeverity("ERROR", "plain"), "ERROR");

      assert.equal(formatLintSeverity("error", "bracket"), "[ERROR]");
      assert.equal(formatLintSeverity("warning", "bracket"), "[WARN]");
      assert.equal(formatLintSeverity("info", "bracket"), "[INFO]");

      assert.equal(formatLintSeverity("error", "icon"), "✖ ERROR");
      assert.equal(formatLintSeverity("warning", "icon"), "▲ WARN");
      assert.equal(formatLintSeverity("info", "icon"), "ℹ INFO");
      assert.equal(formatLintSeverity("hint", "icon"), "ℹ INFO");
    });

    await t.test("hasErrorDiagnostics detects error diagnostics accurately", () => {
      assert.equal(hasErrorDiagnostics([]), false);
      assert.equal(hasErrorDiagnostics([{}, { severity: "warning" }, { severity: "info" }]), false);
      assert.equal(hasErrorDiagnostics([{ severity: "warning" }, { severity: "error" }]), true);
      assert.equal(hasErrorDiagnostics([{ severity: "ERROR" }]), true);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
