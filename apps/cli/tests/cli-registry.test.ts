// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const cliEntry = path.resolve(import.meta.dirname, "../src/main.ts");
const tsxBin = path.resolve(repoRoot, "node_modules/.bin/tsx");

function runCli(args: readonly string[]) {
  return spawnSync(tsxBin, [cliEntry, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 45_000,
  });
}

function extractStringLiterals(node: ts.Expression | undefined): string[] {
  if (!node) return [];
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return [node.text];
  }
  if (ts.isArrayLiteralExpression(node)) {
    const out: string[] = [];
    for (const el of node.elements) {
      if (ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el)) {
        out.push(el.text);
      } else {
        throw new Error(`Unsupported non-literal array element in CLI registration: ${el.getText()}`);
      }
    }
    return out;
  }
  throw new Error(`Unsupported command/alias expression in CLI registration: ${node.getText()}`);
}

interface ParsedCommandRegistration {
  line: number;
  modulePath: string;
  exportName: string;
  names: Set<string>;
}

function parseMainCommandRegistrations(): ParsedCommandRegistration[] {
  const sourceText = fs.readFileSync(cliEntry, "utf8");
  const sf = ts.createSourceFile(cliEntry, sourceText, ts.ScriptTarget.Latest, true);
  const registrations: ParsedCommandRegistration[] = [];

  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "command"
    ) {
      const arg = node.arguments[0];
      assert.ok(arg, "Expected argument to .command(...)");
      assert.ok(
        ts.isCallExpression(arg) && ts.isIdentifier(arg.expression) && arg.expression.text === "lazy",
        `Expected .command(lazy(...)) registration, got: ${arg.getText(sf)}`,
      );

      const [cmdArg, , importArg, exportArg, aliasesArg] = arg.arguments;
      const cmds = extractStringLiterals(cmdArg);
      const aliases = extractStringLiterals(aliasesArg);
      const names = new Set<string>();
      for (const spec of [...cmds, ...aliases]) {
        const verb = spec.trim().split(/\s+/)[0];
        if (verb) names.add(verb);
      }

      let modulePath = "";
      if (importArg && ts.isArrowFunction(importArg) && ts.isCallExpression(importArg.body)) {
        const modLit = importArg.body.arguments[0];
        if (modLit && ts.isStringLiteral(modLit)) {
          modulePath = modLit.text;
        }
      }
      const exportName = exportArg && ts.isStringLiteral(exportArg) ? exportArg.text : "";
      const line = sf.getLineAndCharacterOfPosition(arg.getStart(sf)).line + 1;

      registrations.push({ line, modulePath, exportName, names });
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return registrations;
}

describe("CLI Command Registry & Strict Flag Validation", () => {
  it("has zero duplicate command names or aliases across all .command() registrations in main.ts", () => {
    const registrations = parseMainCommandRegistrations();
    assert.ok(registrations.length > 100, `Expected >100 commands, found ${registrations.length}`);

    const seen = new Map<string, ParsedCommandRegistration[]>();
    for (const reg of registrations) {
      for (const name of reg.names) {
        const list = seen.get(name) ?? [];
        list.push(reg);
        seen.set(name, list);
      }
    }

    const duplicates = [...seen.entries()]
      .filter(([, regs]) => regs.length > 1)
      .map(([name, regs]) => `${name}: ${regs.map((r) => `L${r.line}(${r.modulePath}#${r.exportName})`).join(", ")}`);

    assert.deepEqual(duplicates, [], `Duplicate CLI command names or aliases found:\n${duplicates.join("\n")}`);

    // Verify expected unambiguous registrations
    const infoRegs = seen.get("info") ?? [];
    assert.equal(infoRegs.length, 1);
    assert.equal(infoRegs[0]?.modulePath, "./commands/info.js");

    const inspectRegs = seen.get("inspect") ?? [];
    assert.equal(inspectRegs.length, 1);
    assert.equal(inspectRegs[0]?.modulePath, "./commands/inspect.js");
    assert.equal(inspectRegs[0]?.names.has("info"), false);

    const datasetRegs = seen.get("dataset") ?? [];
    assert.equal(datasetRegs.length, 1);
    assert.equal(datasetRegs[0]?.modulePath, "./commands/dataset.js");

    const mlDatasetRegs = seen.get("ml-dataset") ?? [];
    assert.equal(mlDatasetRegs.length, 1);
    assert.equal(mlDatasetRegs[0]?.modulePath, "./commands/ml-training.js");
  });

  it("resolves `msx info --help` to package info and `msx inspect --help` to inspect", () => {
    const infoRes = runCli(["info", "--help"]);
    assert.equal(infoRes.status, 0, infoRes.stderr);
    const infoNorm = infoRes.stdout.replace(/\s+/g, " ");
    assert.match(infoNorm, /info <package>/);
    assert.match(infoNorm, /ModelScript Package Registry/);
    assert.doesNotMatch(infoNorm, /Inspect and summarize engineering models/);

    const inspectRes = runCli(["inspect", "--help"]);
    assert.equal(inspectRes.status, 0, inspectRes.stderr);
    const inspectNorm = inspectRes.stdout.replace(/\s+/g, " ");
    assert.match(inspectNorm, /inspect <files\.\.>/);
    assert.match(inspectNorm, /Inspect and summarize engineering models/);
    assert.doesNotMatch(inspectNorm, /info <files\.\.>/);
    assert.doesNotMatch(inspectNorm, /ModelScript Package Registry/);
  });

  it("resolves `msx dataset --help` and `msx ml-dataset --help` distinctly", () => {
    const datasetRes = runCli(["dataset", "--help"]);
    assert.equal(datasetRes.status, 0, datasetRes.stderr);
    const datasetNorm = datasetRes.stdout.replace(/\s+/g, " ");
    assert.match(datasetNorm, /dataset <action> \[target\]/);
    assert.match(datasetNorm, /verified ModelScript corpus releases/);
    assert.doesNotMatch(datasetNorm, /Relational Zonotope/);

    const mlDatasetRes = runCli(["ml-dataset", "--help"]);
    assert.equal(mlDatasetRes.status, 0, mlDatasetRes.stderr);
    const mlDatasetNorm = mlDatasetRes.stdout.replace(/\s+/g, " ");
    assert.match(mlDatasetNorm, /ml-dataset <action> \[paths\.\.\]/);
    assert.match(mlDatasetNorm, /Relational Zonotope/);
    assert.doesNotMatch(mlDatasetNorm, /verified ModelScript corpus releases/);
  });

  it("exits non-zero when passing unknown flags under .strict()", () => {
    const missingPositional = runCli(["inspect", "--definitely-not-a-real-flag"]);
    assert.notEqual(missingPositional.status, 0, "Expected non-zero exit for unknown flag on inspect");

    const withPositional = runCli(["inspect", "model.mo", "--definitely-not-a-real-flag"]);
    assert.notEqual(withPositional.status, 0, "Expected non-zero exit for unknown flag with positional arg");
    assert.match(withPositional.stderr, /Unknown arguments?: .*definitely-not-a-real-flag/i);

    const infoUnknownFlag = runCli(["info", "Modelica", "--definitely-not-a-real-flag"]);
    assert.notEqual(infoUnknownFlag.status, 0, "Expected non-zero exit for unknown flag on info");
    assert.match(infoUnknownFlag.stderr, /Unknown arguments?: .*definitely-not-a-real-flag/i);
  });

  it("ensures every .ts file directly in src/commands/ is registered in main.ts", () => {
    const commandsDir = path.resolve(import.meta.dirname, "../src/commands");
    const registrations = parseMainCommandRegistrations();
    const registeredModules = new Set(registrations.map((r) => r.modulePath));

    const commandFiles = fs
      .readdirSync(commandsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => entry.name)
      .sort();

    assert.ok(commandFiles.length > 100, `Expected >100 command files, found ${commandFiles.length}`);

    const unregistered = commandFiles.filter((fileName) => {
      const expectedModulePath = `./commands/${fileName.slice(0, -3)}.js`;
      return !registeredModules.has(expectedModulePath);
    });

    assert.deepEqual(
      unregistered,
      [],
      `Found non-command or unregistered .ts files in src/commands/ (move helpers to src/lib/ or register in main.ts):\n${unregistered.join("\n")}`,
    );
  });
});
