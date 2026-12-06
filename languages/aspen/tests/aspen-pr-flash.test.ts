// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { solveAspenPrFlash, solveFlashRachfordRice } from "../src/index.js";

describe("@modelscript/aspen Peng-Robinson Cubic EOS Flash Solver", () => {
  test("solves multicomponent hydrocarbon VLE flash with iso-fugacity equilibrium", () => {
    const z = [0.25, 0.4, 0.25, 0.1];
    const totalFlow = 500.0;
    const res = solveAspenPrFlash({
      temperature: 40.0,
      pressure: 15.0,
      components: ["ETHANE", "PROPANE", "N-BUTANE", "N-PENTANE"],
      moleFractions: z,
      totalFlow,
    });

    assert.equal(res.eosMethod, "PENG-ROBINSON");
    assert.equal(res.converged, true);
    assert.equal(res.state, "TWO_PHASE");
    assert.ok(res.vaporFraction > 0.05 && res.vaporFraction < 0.95);
    assert.ok(Math.abs(res.liquidFlow + res.vaporFlow - totalFlow) < 1e-6);
    assert.ok(res.liquidCompressibility < res.vaporCompressibility);

    const sumX = res.liquidFractions.reduce((a, b) => a + b, 0);
    const sumY = res.vaporFractions.reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sumX - 1.0) < 1e-6);
    assert.ok(Math.abs(sumY - 1.0) < 1e-6);

    // Volatility ordering: K_ethane > K_propane > K_butane > K_pentane
    assert.ok(res.kValues[0]! > res.kValues[1]!);
    assert.ok(res.kValues[1]! > res.kValues[2]!);
    assert.ok(res.kValues[2]! > res.kValues[3]!);

    // Component mass conservation and iso-fugacity equilibrium: x_i * phi_i^L == y_i * phi_i^V
    for (let i = 0; i < z.length; i++) {
      const psi = res.vaporFraction;
      const zRecalc = (1.0 - psi) * res.liquidFractions[i]! + psi * res.vaporFractions[i]!;
      assert.ok(Math.abs(zRecalc - z[i]!) < 1e-6, `Mass balance mismatch at component ${i}`);

      const fLiq = res.liquidFractions[i]! * res.liquidFugacityCoefficients[i]!;
      const fVap = res.vaporFractions[i]! * res.vaporFugacityCoefficients[i]!;
      assert.ok(Math.abs(fLiq - fVap) < 1e-5, `Fugacity equilibrium mismatch at component ${i}`);
    }
  });

  test("applies binary interaction parameters k_ij in mixing rules", () => {
    const base = solveAspenPrFlash({
      temperature: -20.0,
      pressure: 25.0,
      components: ["METHANE", "PROPANE"],
      moleFractions: [0.4, 0.6],
    });

    const withBip = solveAspenPrFlash({
      temperature: -20.0,
      pressure: 25.0,
      components: ["METHANE", "PROPANE"],
      moleFractions: [0.4, 0.6],
      binaryInteractionParams: { "METHANE:PROPANE": 0.08 },
    });

    assert.equal(base.state, "TWO_PHASE");
    assert.equal(withBip.state, "TWO_PHASE");
    assert.ok(Math.abs(base.vaporFraction - withBip.vaporFraction) > 1e-3);
    assert.ok(withBip.kValues[0]! > base.kValues[0]!);
  });

  test("detects subcooled liquid and superheated vapor regimes", () => {
    const liq = solveAspenPrFlash({
      temperature: 15.0,
      pressure: 45.0,
      components: ["PROPANE", "N-BUTANE"],
      moleFractions: [0.5, 0.5],
      totalFlow: 120.0,
    });
    assert.equal(liq.state, "SUBCOOLED_LIQUID");
    assert.equal(liq.vaporFraction, 0.0);
    assert.equal(liq.liquidFlow, 120.0);
    assert.equal(liq.vaporFlow, 0.0);

    const vap = solveAspenPrFlash({
      temperature: 160.0,
      pressure: 1.5,
      components: ["PROPANE", "N-BUTANE"],
      moleFractions: [0.5, 0.5],
      totalFlow: 120.0,
    });
    assert.equal(vap.state, "SUPERHEATED_VAPOR");
    assert.equal(vap.vaporFraction, 1.0);
    assert.equal(vap.liquidFlow, 0.0);
    assert.equal(vap.vaporFlow, 120.0);
  });

  test("preserves existing solveFlashRachfordRice export", () => {
    assert.equal(typeof solveFlashRachfordRice, "function");
  });
});
