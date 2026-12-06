// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runBioChemConformanceSuite } from "../src/verification/index.js";

describe("Workstream 6: Bio/Chem Reference Conformance Suite", () => {
  it("passes all curated SBML, NIST/Perry's thermo, and COBRA FBA/dFBA conformance cases", () => {
    const result = runBioChemConformanceSuite();

    assert.ok(result.total >= 10, `Expected at least 10 conformance cases, got ${result.total}`);
    assert.equal(
      result.failed,
      0,
      `Failed cases: ${result.cases
        .filter((c) => !c.passed)
        .map((c) => `${c.id} (expected=${c.expected}, actual=${c.actual}, tol=${c.tolerance})`)
        .join("; ")}`,
    );
    assert.equal(result.passRate, 1.0);
    assert.equal(result.passed, result.total);

    const domains = new Set(result.cases.map((c) => c.domain));
    assert.ok(domains.has("sbml"));
    assert.ok(domains.has("thermo"));
    assert.ok(domains.has("cobra"));
  });
});
