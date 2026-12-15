// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  IncrementalPolyglotOntologyEngine,
  projectTemporalAxiomsToOctagonLiterals,
  RELATIONS,
  WasmOntologyReasoner,
} from "@modelscript/ontology";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AbstractDomainOracle,
  createUnifiedOntologyAccelerator,
  createWebGpuShaclAccelerator,
  SemanticTheoryCoordinator,
  validateNumericShaclWithWebGpu,
  WebGPUOntologyReasoner,
} from "../src/index.js";

const IOF_SUPPLY_CHAIN = {
  SupplierPart: "iof:SupplierPart",
  supplied_by: "iof:supplied_by",
  embodiedCarbonKgCo2e: "lca:embodiedCarbonKgCo2e",
} as const;

function getSupplyChainLcaPack() {
  return {
    shaclShapes: [
      {
        targetClass: IOF_SUPPLY_CHAIN.SupplierPart,
        propertyShapes: [
          { path: IOF_SUPPLY_CHAIN.supplied_by, minCount: 1 },
          { path: IOF_SUPPLY_CHAIN.embodiedCarbonKgCo2e, minInclusive: 0 },
        ],
      },
    ],
  };
}

describe("WebGPU SHACL Bridge & Temporal Octagon Co-Reasoning", () => {
  it("validates numeric SHACL constraints via WebGPUOntologyReasoner and ShaclAccelerator", async () => {
    const gpuReasoner = new WebGPUOntologyReasoner();
    const lca = getSupplyChainLcaPack();
    const axioms = [
      { type: "IndividualDeclaration" as const, iri: "bom:PartBad" },
      { type: "ClassAssertion" as const, classIri: IOF_SUPPLY_CHAIN.SupplierPart, individualIri: "bom:PartBad" },
      {
        type: "DataPropertyAssertion" as const,
        propertyIri: IOF_SUPPLY_CHAIN.embodiedCarbonKgCo2e,
        subjectIri: "bom:PartBad",
        value: "-12.5",
        datatype: "xsd:double",
      },
    ];

    const violations = await validateNumericShaclWithWebGpu(gpuReasoner, axioms, lca.shaclShapes);
    assert.equal(violations.length, 1);
    assert.equal(violations[0]?.focusNode, "bom:PartBad");
    assert.equal(violations[0]?.constraintComponent, "sh:MinInclusiveConstraintComponent");

    const accel = createWebGpuShaclAccelerator(gpuReasoner);
    const accelRes = accel.validate(axioms, lca.shaclShapes);
    assert.equal(accelRes?.length, 1);
    assert.ok(IncrementalPolyglotOntologyEngine);
  });

  it("feeds projected BFO temporal constraints into AbstractDomainOracle and detects deadline cycles", () => {
    const coordinator = new SemanticTheoryCoordinator();
    coordinator.registerOracle(new AbstractDomainOracle());

    const temporalLiterals = projectTemporalAxiomsToOctagonLiterals(
      [],
      [
        {
          relation: "before",
          sourceIri: "sysml2:OvertempBoundary",
          targetIri: "sysml2:FaultIsolation",
          minDelay: 10,
          maxDelay: 50,
        },
        {
          relation: "before",
          sourceIri: "sysml2:FaultIsolation",
          targetIri: "sysml2:OvertempBoundary",
          minDelay: 5,
          maxDelay: 20,
        },
      ],
    );

    for (const lit of temporalLiterals) {
      coordinator.assertLiteral(lit);
    }

    const satRes = coordinator.checkSat();
    assert.equal(satRes.isSat, false, "Cyclic BFO temporal succession must be UNSAT in AbstractDomainOracle");
  });

  it("wires createUnifiedOntologyAccelerator into WasmOntologyReasoner for transitive closure and numeric SHACL", () => {
    const gpuReasoner = new WebGPUOntologyReasoner();
    const accel = createUnifiedOntologyAccelerator(gpuReasoner);
    const reasoner = new WasmOntologyReasoner();
    reasoner.setAccelerator(accel, 1);

    const lca = getSupplyChainLcaPack();
    reasoner.loadOntology([
      { type: "ObjectPropertyAssertion", propertyIri: RELATIONS.connected_to, subjectIri: "n:1", objectIri: "n:2" },
      { type: "ObjectPropertyAssertion", propertyIri: RELATIONS.connected_to, subjectIri: "n:2", objectIri: "n:3" },
      { type: "IndividualDeclaration", iri: "bom:PartNeg" },
      { type: "ClassAssertion", classIri: IOF_SUPPLY_CHAIN.SupplierPart, individualIri: "bom:PartNeg" },
      {
        type: "DataPropertyAssertion",
        propertyIri: IOF_SUPPLY_CHAIN.embodiedCarbonKgCo2e,
        subjectIri: "bom:PartNeg",
        value: "-5.0",
        datatype: "xsd:double",
      },
    ]);
    reasoner.classify();

    const tc = reasoner.getTransitiveClosure(RELATIONS.connected_to, "n:1");
    assert.deepEqual([...tc.reachable].sort(), ["n:2", "n:3"]);

    const shaclRes = reasoner.validateShacl(lca.shaclShapes);
    assert.ok(
      shaclRes.some(
        (v) => v.focusNode === "bom:PartNeg" && v.constraintComponent === "sh:MinInclusiveConstraintComponent",
      ),
    );
  });
});
