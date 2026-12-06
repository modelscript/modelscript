// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  runExternalBioChemBenchmarks,
  runSbmlSemanticBenchmarks,
  runThermoProcessBenchmarks,
} from "../src/verification/index.js";

describe("Workstream 4: External Ground-Truth Benchmark Runner (SBML & Cantera/NIST)", () => {
  it("passes all canonical SBML Semantic Test Suite cases within 1e-3 RMSE and max relative error", () => {
    const sbml = runSbmlSemanticBenchmarks();

    assert.equal(sbml.total, 5);
    assert.equal(
      sbml.failed,
      0,
      `Failed SBML cases: ${sbml.cases
        .filter((c) => !c.passed)
        .map((c) => `${c.id} (rmse=${c.rmse}, maxRel=${c.maxRelError})`)
        .join("; ")}`,
    );
    assert.equal(sbml.passRate, 1.0);
    for (const c of sbml.cases) {
      assert.ok(c.rmse <= 1e-3, `${c.id} rmse=${c.rmse} > 1e-3`);
      assert.ok(c.maxRelError <= 1e-3, `${c.id} maxRelError=${c.maxRelError} > 1e-3`);
    }
  });

  it("passes all NIST/CoolProp/Cantera thermodynamics and DRGEP mechanism-reduction checks", () => {
    const thermo = runThermoProcessBenchmarks();

    assert.ok(thermo.total >= 6, `Expected at least 6 thermo/process cases, got ${thermo.total}`);
    assert.equal(
      thermo.failed,
      0,
      `Failed thermo cases: ${thermo.cases
        .filter((c) => !c.passed)
        .map((c) => `${c.id} (rmse=${c.rmse}, maxRel=${c.maxRelError}, tol=${c.tolerance})`)
        .join("; ")}`,
    );
    assert.equal(thermo.passRate, 1.0);
  });

  it("aggregates both external ground-truth suites in runExternalBioChemBenchmarks with 100% pass rate", () => {
    const result = runExternalBioChemBenchmarks();

    assert.equal(result.suites.sbmlSemantic.failed, 0);
    assert.equal(result.suites.thermoProcess.failed, 0);
    assert.equal(result.total, result.suites.sbmlSemantic.total + result.suites.thermoProcess.total);
    assert.equal(result.passed, result.total);
    assert.equal(result.failed, 0);
    assert.equal(result.passRate, 1.0);
  });
});
