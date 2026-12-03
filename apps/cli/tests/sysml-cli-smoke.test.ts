// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const cliEntry = path.resolve(import.meta.dirname, "../src/main.ts");
const tsxBin = path.resolve(repoRoot, "node_modules/.bin/tsx");
const airframeExample = path.resolve(repoRoot, "languages/sysml2/examples/01-uav-airframe-parts/Airframe.sysml");

function runSysmlCli(args: readonly string[], cwd = repoRoot) {
  return spawnSync(tsxBin, [cliEntry, "sysml", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 45_000,
  });
}

describe("SysML v2 CLI Smoke Suite (`msx sysml`)", () => {
  const scratchDir = path.resolve(import.meta.dirname, "scratch_sysml_cli_smoke");

  before(() => {
    fs.rmSync(scratchDir, { recursive: true, force: true });
    fs.mkdirSync(scratchDir, { recursive: true });
  });

  after(() => {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  it("renders Airframe.sysml BDD view in mermaid, dot, plantuml, d2, and json formats", () => {
    const mermaid = runSysmlCli(["render", airframeExample, "--format", "mermaid", "--view", "bdd"]);
    assert.equal(mermaid.status, 0, mermaid.stderr);
    assert.match(mermaid.stdout, /classDiagram/);
    assert.match(mermaid.stdout, /WingAssembly/);
    assert.match(mermaid.stdout, /FixedWingUAV/);

    const dot = runSysmlCli(["render", airframeExample, "--format", "dot", "--view", "bdd"]);
    assert.equal(dot.status, 0, dot.stderr);
    assert.match(dot.stdout, /digraph SysML2Diagram/);
    assert.match(dot.stdout, /WingAssembly/);

    const plantuml = runSysmlCli(["render", airframeExample, "--format", "plantuml", "--view", "bdd"]);
    assert.equal(plantuml.status, 0, plantuml.stderr);
    assert.match(plantuml.stdout, /@startuml/);
    assert.match(plantuml.stdout, /@enduml/);
    assert.match(plantuml.stdout, /Fuselage/);

    const d2 = runSysmlCli(["render", airframeExample, "--format", "d2", "--view", "bdd"]);
    assert.equal(d2.status, 0, d2.stderr);
    assert.match(d2.stdout, /direction: right/);
    assert.match(d2.stdout, /UAVAirframe/);

    const jsonOut = path.join(scratchDir, "airframe-bdd.json");
    const jsonRes = runSysmlCli(["render", airframeExample, "--format", "json", "--view", "bdd", "--output", jsonOut]);
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    assert.ok(fs.existsSync(jsonOut), "Rendered JSON file should be written");
    const parsed = JSON.parse(fs.readFileSync(jsonOut, "utf8")) as { nodes?: unknown[]; edges?: unknown[] };
    assert.ok(Array.isArray(parsed.nodes) && parsed.nodes.length > 0);
  });

  it("reports clean exit code 0 and JSON diagnostics on valid vs invalid .sysml models (`sysml check`)", () => {
    const validFile = path.join(scratchDir, "valid_model.sysml");
    fs.writeFileSync(
      validFile,
      `package ValidSystem {
  part def Sensor {
    attribute rateHz : ScalarValues::Real = 100.0;
  }
  part def Controller {
    part imu : Sensor;
  }
}
`,
      "utf8",
    );

    const validTerminal = runSysmlCli(["check", validFile]);
    assert.equal(validTerminal.status, 0, validTerminal.stderr);

    const validJson = runSysmlCli(["check", validFile, "--format", "json"]);
    assert.equal(validJson.status, 0, validJson.stderr);
    const validDiags = JSON.parse(validJson.stdout) as Array<{ severity: string; code: string; message: string }>;
    assert.ok(Array.isArray(validDiags));
    assert.equal(
      validDiags.filter((d) => d.severity === "error").length,
      0,
      `Expected no error diagnostics, got: ${validJson.stdout}`,
    );

    const airframeCheck = runSysmlCli(["check", airframeExample, "--format", "json"]);
    assert.equal(airframeCheck.status, 0, airframeCheck.stderr);
    const airframeDiags = JSON.parse(airframeCheck.stdout) as Array<{ severity: string }>;
    assert.equal(airframeDiags.filter((d) => d.severity === "error").length, 0);

    const invalidFile = path.join(scratchDir, "invalid_model.sysml");
    fs.writeFileSync(
      invalidFile,
      `package BrokenSystem {
  part def MissingEnd {
    attribute x : UndefinedType = ;
}
`,
      "utf8",
    );

    const invalidTerminal = runSysmlCli(["check", invalidFile]);
    assert.notEqual(invalidTerminal.status, 0, "Invalid SysML file should cause non-zero exit code in terminal mode");

    const invalidJson = runSysmlCli(["check", invalidFile, "--format", "json"]);
    assert.equal(invalidJson.status, 0, invalidJson.stderr);
    const invalidDiags = JSON.parse(invalidJson.stdout) as Array<{
      file: string;
      line: number;
      col: number;
      code: string;
      severity: string;
      message: string;
    }>;
    assert.ok(
      Array.isArray(invalidDiags) && invalidDiags.length > 0,
      "Expected non-empty diagnostics for invalid input",
    );
    assert.ok(
      invalidDiags.some((d) => d.severity === "error" && typeof d.code === "string" && d.code.startsWith("S")),
      `Expected error diagnostic with S-code, got: ${invalidJson.stdout}`,
    );
  });

  it("evaluates, queries, inspects, and verifies constraints with --ranges (`eval`, `query`, `info`, `verify`)", () => {
    const infoRes = runSysmlCli(["info", airframeExample, "--format", "json"]);
    assert.equal(infoRes.status, 0, infoRes.stderr);
    const infoJson = JSON.parse(infoRes.stdout) as {
      packages: string[];
      definitions: { parts: number; ports: number };
    };
    assert.deepEqual(infoJson.packages, ["UAVAirframe"]);
    assert.equal(infoJson.definitions.parts, 4);
    assert.equal(infoJson.definitions.ports, 1);

    const evalRes = runSysmlCli(["eval", airframeExample, "--format", "json"]);
    assert.equal(evalRes.status, 0, evalRes.stderr);
    const evalJson = JSON.parse(evalRes.stdout) as {
      results: Array<{ name: string; value: string; kind: string }>;
    };
    const wingspan = evalJson.results.find((r) => r.name === "UAVAirframe::WingAssembly::wingspanM");
    assert.ok(wingspan, "Expected wingspanM in eval results");
    assert.equal(wingspan.value, "3.2");

    const queryRes = runSysmlCli([
      "query",
      "UAVAirframe::WingAssembly::wingspanM",
      airframeExample,
      "--format",
      "json",
    ]);
    assert.equal(queryRes.status, 0, queryRes.stderr);
    const queryJson = JSON.parse(queryRes.stdout) as { value: string; kind: string };
    assert.equal(queryJson.value, "3.2");

    const constraintFile = path.join(scratchDir, "budget_verify.sysml");
    fs.writeFileSync(
      constraintFile,
      `package BudgetCheck {
  attribute a : ScalarValues::Real = 1.0 / 3.0;
  attribute b : ScalarValues::Real = 2.0 / 3.0;
  constraint sumOk {
    a + b == 1.0;
  }
}
`,
      "utf8",
    );

    const verifyRes = runSysmlCli([
      "verify",
      constraintFile,
      "--ranges",
      "--number-format",
      "decimal",
      "--format",
      "json",
    ]);
    assert.equal(verifyRes.status, 0, verifyRes.stderr);
    const verifyJson = JSON.parse(verifyRes.stdout) as {
      satisfiedCount: number;
      violatedCount: number;
    };
    assert.equal(verifyJson.violatedCount, 0);
    assert.ok(verifyJson.satisfiedCount >= 1);
  });
});
