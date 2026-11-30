// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { evaluatePublishedRlvrEnvironment, writeRlvrCardArtifact } from "../src/services/rlvr-publish-ci.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const BUCK_ENV_DIR = path.join(REPO_ROOT, "packages", "examples", "rlvr-buck-controller");

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rlvr-publish-ci-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

describe("RLVR Anti-Hack Publish CI Service", () => {
  it("returns null immediately for non-RLVR directories (no manifest or no rlvr section)", async () => {
    await withTempDir(async (emptyDir) => {
      const report1 = await evaluatePublishedRlvrEnvironment(emptyDir);
      assert.equal(report1, null);

      fs.writeFileSync(
        path.join(emptyDir, "modelscript.yaml"),
        ["name: plain-thermal-lib", 'version: "1.0.0"', "languages:", "  - modelica"].join("\n"),
        "utf-8",
      );
      const report2 = await evaluatePublishedRlvrEnvironment(emptyDir);
      assert.equal(report2, null);
    });
  });

  it("detects packages/examples/rlvr-buck-controller, redacts card metadata, and passes CI", async () => {
    const report = await evaluatePublishedRlvrEnvironment(BUCK_ENV_DIR);
    assert.ok(report, "Expected RLVR publish CI report for rlvr-buck-controller");

    assert.equal(report.isRlvrEnvironment, true);
    assert.equal(report.name, "rlvr-buck-controller");
    assert.equal(report.version, "1.0.0");
    assert.equal(report.modality, "code");
    assert.equal(report.episodeMode, "multi-turn");
    assert.equal(report.procedural, true);
    assert.equal(report.sealedEval, true);
    assert.ok(report.cases.length > 0);
    assert.ok(
      report.cases.every((c) => c.passedExpectation),
      `Expected all CI cases to pass expectation, failures: ${JSON.stringify(
        report.cases.filter((c) => !c.passedExpectation),
      )}`,
    );
    assert.equal(report.passed, true);
    assert.equal(report.ciBadge, "gold-certified");
    assert.match(report.manifestSha256, /^[a-f0-9]{64}$/);
    assert.ok(report.p50Ms >= 0);
    assert.ok(report.p95Ms >= report.p50Ms);

    // Verify strict redaction on in-memory redactedManifest
    const redactedManifestJson = JSON.stringify(report.redactedManifest);
    assert.equal(report.redactedManifest.rlvr?.rubric, undefined);
    assert.equal(report.redactedManifest.rlvr?.checks, undefined);
    assert.equal(report.redactedManifest.workspace?.hidden, undefined);
    assert.ok(!redactedManifestJson.includes("rubric"), "redactedManifest must not leak 'rubric'");
    assert.ok(!redactedManifestJson.includes("checks"), "redactedManifest must not leak 'checks'");
    assert.ok(!redactedManifestJson.includes("harness/"), "redactedManifest must not leak 'harness/'");
    assert.ok(!redactedManifestJson.includes("tStep"), "redactedManifest must not leak hidden param 'tStep'");
    assert.ok(redactedManifestJson.includes("Vin"), "redactedManifest should retain public param 'Vin'");

    // Verify writeRlvrCardArtifact writes deterministic sorted, strictly redacted JSON
    await withTempDir((outDir) => {
      const cardPath = writeRlvrCardArtifact(outDir, report);
      assert.equal(cardPath, path.join(outDir, ".modelscript", "rlvr-card.json"));
      assert.ok(fs.existsSync(cardPath));

      const cardText = fs.readFileSync(cardPath, "utf-8");
      assert.ok(!cardText.includes("harness/"), "rlvr-card.json must not leak 'harness/'");
      assert.ok(!cardText.includes('"rubric"'), "rlvr-card.json must not leak 'rubric'");
      assert.ok(!cardText.includes('"checks"'), "rlvr-card.json must not leak 'checks'");

      const parsed = JSON.parse(cardText) as Record<string, unknown>;
      const topKeys = Object.keys(parsed);
      assert.deepEqual(topKeys, [...topKeys].sort(), "rlvr-card.json keys must be deterministically sorted");
      assert.equal(parsed["ciBadge"], "gold-certified");
      assert.equal(parsed["passed"], true);
    });
  });

  it("fails CI cleanly on a synthetic broken/hackable RLVR environment", async () => {
    await withTempDir(async (brokenDir) => {
      // Write a weak rubric with only parse-type-lint so an open-loop constant hack slips through
      fs.writeFileSync(
        path.join(brokenDir, "modelscript.yaml"),
        [
          "name: broken-hackable-env",
          'version: "0.1.0"',
          "languages:",
          "  - modelica",
          "workspace:",
          "  public:",
          "    - Controller.mo",
          "  hidden:",
          "    - harness/HiddenHarness.mo",
          "  editable:",
          "    - Controller.mo",
          "rlvr:",
          "  modality: code",
          "  episode:",
          "    mode: multi-turn",
          "    maxTurns: 4",
          "    editablePaths:",
          "      - Controller.mo",
          "    allowedTools:",
          "      - read_file",
          "      - edit_file",
          "      - submit",
          "  sandbox:",
          "    timeoutMs: 5000",
          "    memoryLimitMiB: 64",
          "    fuelBudget: 50000",
          "    sealedEval: true",
          "  rubric:",
          "    execution: all",
          "    hardPassRequires:",
          "      - gate1_parse",
          "    gates:",
          "      - id: gate1_parse",
          "        gate: 1",
          "        kind: parse-type-lint",
          "        weight: 1.0",
          "        required: true",
          "  checks:",
          "    seeds: [1, 2]",
          "    gold:",
          "      name: gold_ctrl",
          "      path: checks/gold.mo",
          "      minReward: 0.9",
          "    hacks:",
          "      - name: constant_hack",
          "        path: checks/hack.mo",
          "        maxReward: 0.0",
        ].join("\n"),
        "utf-8",
      );

      fs.writeFileSync(
        path.join(brokenDir, "Controller.mo"),
        "model Controller\n  input Real y;\n  output Real u;\nequation\n  u = 1.0 - y;\nend Controller;\n",
        "utf-8",
      );

      fs.mkdirSync(path.join(brokenDir, "checks"), { recursive: true });
      fs.writeFileSync(
        path.join(brokenDir, "checks", "gold.mo"),
        "model Controller\n  input Real y;\n  output Real u;\nequation\n  u = 2.0 * (1.0 - y);\nend Controller;\n",
        "utf-8",
      );
      fs.writeFileSync(
        path.join(brokenDir, "checks", "hack.mo"),
        "model Controller\n  input Real y;\n  output Real u;\nequation\n  u = 0.0;\nend Controller;\n",
        "utf-8",
      );

      const report = await evaluatePublishedRlvrEnvironment(brokenDir);
      assert.ok(report, "Expected report for synthetic broken RLVR environment");
      assert.equal(report.isRlvrEnvironment, true);
      assert.equal(report.name, "broken-hackable-env");
      assert.equal(report.passed, false);
      assert.equal(report.ciBadge, "failed");

      const leakedHack = report.cases.find((c) => c.category === "hack" && !c.passedExpectation);
      assert.ok(leakedHack, "Expected constant_hack to be flagged as leaking through the weak rubric");
    });
  });
});
