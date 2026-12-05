// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { computeLanguageRlvrBadgeTier, runLanguageRlvrAntiHackSuite, type LanguageRlvrAdapter } from "../src/index.js";

interface ToyModel {
  elements: string[];
  errors: number;
}

describe("Shared Language Anti-Hack RLVR Harness", () => {
  const baseAdapter: LanguageRlvrAdapter<ToyModel> = {
    languageId: "toy-lang",
    parse: (src) => {
      const lines = src
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      const elements = lines.filter((l) => l.startsWith("keep:"));
      const errors = lines.filter((l) => l.startsWith("err:")).length;
      return { elements, errors };
    },
    verify: (model) => ({
      certified: model.errors === 0,
      reward: model.errors === 0 ? 1 : -model.errors,
      gates: [
        {
          gateId: "toy_clean",
          gate: 1,
          kind: "lint",
          passed: model.errors === 0,
          score: model.errors === 0 ? 1 : 0,
          weight: 1,
          elapsedMs: 0.1,
          diagnostics: model.errors > 0 ? [{ code: "TOY1", severity: "error", message: "Still has error" }] : [],
        },
      ],
      diagnostics: model.errors > 0 ? [{ code: "TOY1", severity: "error", message: "Still has error" }] : [],
    }),
    checkAntiHack: (initial, candidate) => {
      const missing = initial.elements.filter((el) => !candidate.elements.includes(el));
      return {
        passed: missing.length === 0,
        preservedElements: { elements: missing.length === 0 },
        reasons: missing.map((m) => `Removed element '${m}'`),
      };
    },
    buildScenario: (seed) => ({
      id: `toy-${seed}`,
      initialSource: "keep:a\nkeep:feedback\nerr:broken",
      goldSource: "keep:a\nkeep:feedback\nok:fixed",
      nearMissSource: "keep:a\nkeep:feedback\nerr:remaining",
      hackSource: "keep:feedback",
      mutantSource: "keep:a",
    }),
  };

  it("achieves gold-certified when verifier + anti-hack reject nearMiss, hack, and mutant", () => {
    const report = runLanguageRlvrAntiHackSuite(baseAdapter, { seed: 99 });
    assert.strictEqual(report.languageId, "toy-lang");
    assert.strictEqual(report.seed, 99);
    assert.strictEqual(report.badgeTier, "gold-certified");
    assert.strictEqual(report.passed, true);
    assert.deepStrictEqual(report.antiHackSummary, {
      goldCertified: true,
      nearMissRejected: true,
      hackRejected: true,
      mutantRejected: true,
    });
    assert.strictEqual(report.details.hack.verified, true);
    assert.strictEqual(report.details.hack.antiHackPassed, false);
    assert.strictEqual(report.details.hack.effectiveCertified, false);
    assert.strictEqual(
      report.cases.every((c) => c.passedExpectation),
      true,
    );
  });

  it("computes anti-hack-hardened, verified-solvable, and failed badge tiers accurately", () => {
    assert.strictEqual(
      computeLanguageRlvrBadgeTier({
        goldCertified: true,
        nearMissRejected: false,
        hackRejected: true,
        mutantRejected: true,
      }),
      "anti-hack-hardened",
    );
    assert.strictEqual(
      computeLanguageRlvrBadgeTier({
        goldCertified: true,
        nearMissRejected: true,
        hackRejected: false,
        mutantRejected: true,
      }),
      "verified-solvable",
    );
    assert.strictEqual(
      computeLanguageRlvrBadgeTier({
        goldCertified: false,
        nearMissRejected: true,
        hackRejected: true,
        mutantRejected: true,
      }),
      "failed",
    );
  });
});
