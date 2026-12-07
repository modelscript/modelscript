// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { CliError, isCliError } from "../src/util/cli-error.js";
import {
  formatJson,
  getGlobalOutputOptions,
  resetGlobalOutputOptions,
  setGlobalOutputOptions,
  supportsColor,
  writeError,
  writeOutput,
  writeVerbose,
} from "../src/util/output.js";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const cliEntry = path.resolve(import.meta.dirname, "../src/main.ts");
const tsxBin = path.resolve(repoRoot, "node_modules/.bin/tsx");

function runCli(args: readonly string[], envOverrides?: Record<string, string | undefined>) {
  return spawnSync(tsxBin, [cliEntry, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 45_000,
    env: envOverrides ? { ...process.env, ...envOverrides } : process.env,
  });
}

function captureStreams(fn: () => void): { stdout: string; stderr: string } {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);

  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;

  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;

  try {
    fn();
  } finally {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
  }

  return {
    stdout: stdoutChunks.join(""),
    stderr: stderrChunks.join(""),
  };
}

describe("CliError & output utilities", () => {
  const savedNoColor = process.env["NO_COLOR"];
  const savedForceColor = process.env["FORCE_COLOR"];

  beforeEach(() => {
    resetGlobalOutputOptions();
    delete process.env["NO_COLOR"];
    delete process.env["FORCE_COLOR"];
  });

  afterEach(() => {
    resetGlobalOutputOptions();
    if (savedNoColor === undefined) {
      delete process.env["NO_COLOR"];
    } else {
      process.env["NO_COLOR"] = savedNoColor;
    }
    if (savedForceColor === undefined) {
      delete process.env["FORCE_COLOR"];
    } else {
      process.env["FORCE_COLOR"] = savedForceColor;
    }
  });

  it("constructs CliError with defaults and custom metadata and narrows via isCliError", () => {
    const basic = new CliError("something failed");
    assert.equal(basic.name, "CliError");
    assert.equal(basic.message, "something failed");
    assert.equal(basic.exitCode, 1);
    assert.equal(basic.code, undefined);
    assert.equal(basic.details, undefined);
    assert.ok(basic instanceof Error);
    assert.ok(basic instanceof CliError);
    assert.equal(isCliError(basic), true);

    const detailed = new CliError("invalid model", {
      exitCode: 2,
      code: "INVALID_MODEL",
      details: { model: "Foo" },
    });
    assert.equal(detailed.exitCode, 2);
    assert.equal(detailed.code, "INVALID_MODEL");
    assert.deepEqual(detailed.details, { model: "Foo" });
    assert.equal(isCliError(detailed), true);

    const positional = new CliError("bad arg", 3, "BAD_ARG", { arg: "--x" });
    assert.equal(positional.exitCode, 3);
    assert.equal(positional.code, "BAD_ARG");
    assert.deepEqual(positional.details, { arg: "--x" });

    assert.equal(isCliError(new Error("plain")), false);
    assert.equal(isCliError("string error"), false);
    assert.equal(isCliError(null), false);
    assert.equal(isCliError({ name: "CliError", exitCode: 1 }), false);
  });

  it("respects NO_COLOR, noColor option, and FORCE_COLOR in supportsColor()", () => {
    process.env["FORCE_COLOR"] = "1";
    assert.equal(supportsColor(), true);

    process.env["NO_COLOR"] = "1";
    assert.equal(supportsColor(), false);

    // Empty NO_COLOR should not disable color per no-color.org
    process.env["NO_COLOR"] = "";
    assert.equal(supportsColor(), true);

    setGlobalOutputOptions({ noColor: true });
    assert.equal(supportsColor(), false);

    setGlobalOutputOptions({ noColor: false });
    process.env["FORCE_COLOR"] = "0";
    assert.equal(supportsColor(), false);
  });

  it("manages global output options and respects --json, --quiet, and --verbose", () => {
    assert.deepEqual(getGlobalOutputOptions(), {
      json: false,
      quiet: false,
      verbose: false,
      noColor: false,
    });

    setGlobalOutputOptions({ json: true, verbose: true });
    assert.deepEqual(getGlobalOutputOptions(), {
      json: true,
      quiet: false,
      verbose: true,
      noColor: false,
    });

    assert.equal(formatJson({ ok: true }), '{\n  "ok": true\n}');

    const jsonIo = captureStreams(() => {
      writeOutput({ status: "ok", count: 2 });
      writeVerbose("verbose trace");
      writeError(new CliError("model missing", { exitCode: 4, code: "MODEL_NOT_FOUND" }), {
        path: "a.mo",
      });
    });

    assert.deepEqual(JSON.parse(jsonIo.stdout), { status: "ok", count: 2 });
    const stderrLines = jsonIo.stderr.trim().split("\n");
    assert.equal(stderrLines[0], "verbose trace");
    const parsedErr = JSON.parse(stderrLines.slice(1).join("\n")) as Record<string, unknown>;
    assert.deepEqual(parsedErr, {
      error: "model missing",
      exitCode: 4,
      code: "MODEL_NOT_FOUND",
      details: { path: "a.mo" },
    });

    setGlobalOutputOptions({ json: false, quiet: true, verbose: true });
    const quietIo = captureStreams(() => {
      writeOutput("should be suppressed");
      writeVerbose("should also be suppressed");
      writeError("fatal error");
    });
    assert.equal(quietIo.stdout, "");
    assert.equal(quietIo.stderr, "fatal error\n");
  });

  it("supports global flags and structured errors when spawning main.ts", () => {
    const noColorHelp = runCli(["info", "--help", "--no-color"]);
    assert.equal(noColorHelp.status, 0, noColorHelp.stderr);
    assert.match(noColorHelp.stdout, /--json/);
    assert.match(noColorHelp.stdout, /--quiet/);
    assert.match(noColorHelp.stdout, /--verbose/);
    assert.match(noColorHelp.stdout, /--no-color/);

    const unknownFlag = runCli(["inspect", "model.mo", "--definitely-not-a-real-flag"]);
    assert.notEqual(unknownFlag.status, 0);
    assert.match(unknownFlag.stderr, /Unknown arguments?: .*definitely-not-a-real-flag/i);

    const unknownFlagJson = runCli(["inspect", "model.mo", "--json", "--definitely-not-a-real-flag"]);
    assert.notEqual(unknownFlagJson.status, 0);
    assert.equal(unknownFlagJson.stdout.trim(), "");
    const unknownParsed = JSON.parse(unknownFlagJson.stderr) as {
      error: string;
      code?: string;
      exitCode: number;
    };
    assert.match(unknownParsed.error, /Unknown arguments?: .*definitely-not-a-real-flag/i);
    assert.equal(unknownParsed.code, "CLI_VALIDATION_ERROR");
    assert.equal(unknownParsed.exitCode, 1);

    const invalidCompile = runCli(["compile", "MissingModel", "--json"]);
    assert.equal(invalidCompile.status, 1);
    assert.equal(invalidCompile.stdout.trim(), "");
    const compileParsed = JSON.parse(invalidCompile.stderr) as {
      error: string;
      code?: string;
      exitCode: number;
    };
    assert.match(compileParsed.error, /Please provide at least one source file path/);
    assert.equal(compileParsed.code, "MISSING_SOURCE_PATH");
    assert.equal(compileParsed.exitCode, 1);
  });
});
