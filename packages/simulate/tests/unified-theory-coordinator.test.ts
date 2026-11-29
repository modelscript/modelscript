// SPDX-License-Identifier: AGPL-3.0-or-later

import { DigitalThreadHypergraph, OntologyTheoryOracle, SemanticTheoryCoordinator } from "@modelscript/runtime";
import assert from "node:assert";
import { describe, it } from "node:test";
import { UnifiedVerifier } from "../src/index.js";

const expect = (val: any) => ({
  toBe: (expected: any) => assert.strictEqual(val, expected),
  toEqual: (expected: any) => assert.deepStrictEqual(val, expected),
  toBeDefined: () => assert.notStrictEqual(val, undefined),
  toHaveLength: (n: number) => assert.strictEqual(val?.length, n),
  toContain: (str: string) => assert.ok(String(val).includes(str)),
});

describe("UnifiedVerifier with Stage 0 Semantic Theory Coordinator", () => {
  it("should mark vacuous Stage 0 Theory Coordination and domain stages as skipped when 0 assertions exist", async () => {
    const report = await UnifiedVerifier.verify(
      {
        sourceText: `model Test
  parameter Real x = 1.0;
end Test;`,
      },
      { all: true },
    );

    expect(report.stages.theory_coordination).toBeDefined();
    expect(report.stages.theory_coordination.passed).toBe(true);
    expect(report.stages.theory_coordination.skipped).toBe(true);
    expect(report.stages.theory_coordination.certified).toBe(false);
    expect(report.stages.theory_coordination.summary).toContain("Not evaluated");

    // ConstraintTheoryOracle uses parameter_constraints and does not overwrite Stage 1 decisions
    expect(report.stages.parameter_constraints).toBeDefined();
    expect(report.stages.parameter_constraints.skipped).toBe(true);
    expect(report.stages.decisions).toBeDefined();
    expect(report.stages.decisions.skipped).toBe(true);
    expect(report.stages.decisions.summary).toContain("no decision tables detected");
  });

  it("should detect theory contradiction and flag conflict in report and hypergraph", async () => {
    const coordinator = new SemanticTheoryCoordinator();
    const ontology = new OntologyTheoryOracle();
    coordinator.registerOracle(ontology);

    // Assert disjoint concept contradiction: c1 :> ConceptA, c1 :> ConceptB where ConceptA disjoint ConceptB
    coordinator.assertLiteral({
      predicate: "disjoint",
      args: ["ConceptA", "ConceptB"],
      domain: "ontology",
    });
    coordinator.assertLiteral({
      predicate: "isa",
      args: ["c1", "ConceptA"],
      domain: "ontology",
    });
    coordinator.assertLiteral({
      predicate: "isa",
      args: ["c1", "ConceptB"],
      domain: "ontology",
    });

    const hypergraph = new DigitalThreadHypergraph();

    const report = await UnifiedVerifier.verify(
      {
        sourceText: "model Contradiction end Contradiction;",
        coordinator,
        hypergraph,
      },
      { theoryCoordinator: true, updateHypergraph: true },
    );

    expect(report.stages.theory_coordination).toBeDefined();
    expect(report.stages.theory_coordination.passed).toBe(false);
    expect(report.stages.theory_coordination.violations?.length).toBe(1);
    expect(report.stages.theory_coordination.violations?.[0].id).toBe("MSC-THEORY-CONFLICT");
    expect(report.stages.theory_coordination.summary).toContain("Ontological Conflict");

    // Hypergraph should be synchronized with conflict
    expect(hypergraph.isConflicted(0)).toBe(true);
    const recordedConflict = hypergraph.getConflict(0);
    expect(recordedConflict).toBeDefined();
    expect(recordedConflict?.explanation).toContain("Ontological Conflict");
  });
});
