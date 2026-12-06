// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ExprKind } from "../src/dae/wasm_dae.js";
import {
  buildCliodynamicsModel,
  buildHistoricalEpidemicModel,
  buildLinguisticCompetitionModel,
  summarizeHumanitiesDaeModel,
} from "../src/humanities/quantitative_models.js";

describe("Quantitative Humanities DAE Models", () => {
  it("constructs CliodynamicsModel with N, S, E states and r, K, alpha, beta parameters", () => {
    const dae = buildCliodynamicsModel({ r: 0.03, K: 2.0, alpha: 0.04, beta: 0.015 });
    const summary = summarizeHumanitiesDaeModel(dae);

    assert.equal(summary.name, "CliodynamicsModel");
    assert.equal(summary.variableCount, 7);
    assert.equal(summary.equationCount, 3);
    assert.deepEqual(
      summary.states.map((s) => s.name),
      ["N", "S", "E"],
    );
    assert.deepEqual(summary.parameters, [
      { name: "r", value: 0.03 },
      { name: "K", value: 2.0 },
      { name: "alpha", value: 0.04 },
      { name: "beta", value: 0.015 },
    ]);

    const derTargets = dae.equations().map((eq) => {
      assert.equal(eq.lhs.kind, ExprKind.Der);
      const innerId = dae.getExprData1(eq.lhs.id);
      return dae.interner.resolve(dae.getExprData1(innerId));
    });
    assert.deepEqual(derTargets, ["N", "S", "E"]);
  });

  it("constructs HistoricalEpidemicModel with S, I, R states and beta, gamma, N0 parameters", () => {
    const dae = buildHistoricalEpidemicModel({ beta: 0.45, gamma: 0.12, N0: 5000, I0: 10 });
    const summary = summarizeHumanitiesDaeModel(dae);

    assert.equal(summary.name, "HistoricalEpidemicModel");
    assert.equal(summary.variableCount, 6);
    assert.equal(summary.equationCount, 3);
    assert.deepEqual(summary.states, [
      { name: "S", startValue: 4990 },
      { name: "I", startValue: 10 },
      { name: "R", startValue: 0 },
    ]);
    assert.deepEqual(summary.parameters, [
      { name: "beta", value: 0.45 },
      { name: "gamma", value: 0.12 },
      { name: "N0", value: 5000 },
    ]);

    const derTargets = dae.equations().map((eq) => {
      assert.equal(eq.lhs.kind, ExprKind.Der);
      const innerId = dae.getExprData1(eq.lhs.id);
      return dae.interner.resolve(dae.getExprData1(innerId));
    });
    assert.deepEqual(derTargets, ["S", "I", "R"]);
  });

  it("constructs LinguisticCompetitionModel with x state and s, a parameters", () => {
    const dae = buildLinguisticCompetitionModel({ s: 0.72, a: 1.4, x0: 0.35 });
    const summary = summarizeHumanitiesDaeModel(dae);

    assert.equal(summary.name, "LinguisticCompetitionModel");
    assert.equal(summary.variableCount, 3);
    assert.equal(summary.equationCount, 1);
    assert.deepEqual(summary.states, [{ name: "x", startValue: 0.35 }]);
    assert.deepEqual(summary.parameters, [
      { name: "s", value: 0.72 },
      { name: "a", value: 1.4 },
    ]);

    const eqs = dae.equations();
    assert.equal(eqs.length, 1);
    assert.equal(eqs[0]!.lhs.kind, ExprKind.Der);
    const innerId = dae.getExprData1(eqs[0]!.lhs.id);
    assert.equal(dae.interner.resolve(dae.getExprData1(innerId)), "x");
    assert.equal(eqs[0]!.rhs.kind, ExprKind.Binary);
  });

  it("validates parameter bounds cleanly", () => {
    assert.throws(() => buildCliodynamicsModel({ K: 0 }), RangeError);
    assert.throws(() => buildHistoricalEpidemicModel({ N0: -10 }), RangeError);
    assert.throws(() => buildLinguisticCompetitionModel({ s: 1.5 }), RangeError);
  });
});
