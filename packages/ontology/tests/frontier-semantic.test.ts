// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  BFO,
  buildSemanticComplianceDossier,
  createAdapterFromDslOntology,
  IOF,
  mergeWorkspaceShaclShapes,
  parseWorkspaceShaclPolicies,
  PHYSICAL_DOMAINS,
  projectTemporalAxiomsToOctagonLiterals,
  runPolyglotOntologyAudit,
  SemanticAxiomProjector,
  serializeWorkspaceShaclPolicies,
  verifySemanticComplianceDossier,
  type OntologySymbolIndex,
} from "../src/index.js";

test("createAdapterFromDslOntology synthesizes adapter from DSL ontology mapping block", () => {
  const adapter = createAdapterFromDslOntology("can-dbc", {
    classes: { Message: IOF.Component },
    ports: { Signal: { portClass: IOF.Port, physicalDomain: PHYSICAL_DOMAINS.SignalPort } },
    processes: ["ScheduleFrame"],
    requirements: ["LatencyBudget"],
  });

  const idx: OntologySymbolIndex = {
    symbols: new Map([
      [
        1,
        {
          id: 1,
          kind: "Signal",
          name: "BrakeCmd",
          ruleName: "signal_decl",
          namePath: "name",
          startOffset: 0,
          endOffset: 8,
          parentId: null,
          exports: [],
          inherits: [],
          metadata: {},
          fieldName: null,
        },
      ],
    ]),
    byName: new Map(),
    childrenOf: new Map(),
  };

  const axioms = SemanticAxiomProjector.projectSymbolIndex(idx, { sourceLang: "can-dbc", adapter });
  assert.ok(axioms.some((a) => a.type === "ClassAssertion" && a.classIri === PHYSICAL_DOMAINS.SignalPort));
});

test("projectTemporalAxiomsToOctagonLiterals translates BFO temporal constraints", () => {
  const literals = projectTemporalAxiomsToOctagonLiterals(
    [
      {
        type: "ObjectPropertyAssertion",
        propertyIri: "bfo:occupies_temporal_region",
        subjectIri: "sysml2:FaultIsolation",
        objectIri: "sysml2:IsolationWindow",
      },
    ],
    [
      {
        relation: "before",
        sourceIri: "sysml2:OvertempBoundary",
        targetIri: "sysml2:FaultIsolation",
        minDelay: 0,
        maxDelay: 50,
      },
      { relation: "meets", sourceIri: "sysml2:Phase1", targetIri: "sysml2:Phase2" },
    ],
  );
  assert.equal(literals.length, 3);
  assert.deepEqual(literals[0]?.args, ["sysml2:OvertempBoundary", "sysml2:FaultIsolation", 0, 50]);
  assert.deepEqual(literals[1]?.args, ["sysml2:Phase1", "sysml2:Phase2", 0, 0]);
});

test("buildSemanticComplianceDossier and verifySemanticComplianceDossier detect tampering", () => {
  const axioms = [
    { type: "ClassDeclaration" as const, iri: "modelica:Pump" },
    { type: "SubClassOf" as const, subClassIri: "modelica:Pump", superClassIri: IOF.Component },
  ];
  const report = runPolyglotOntologyAudit({ sources: [] });
  const dossier = buildSemanticComplianceDossier({
    axiomsByGraph: { modelica: axioms },
    auditReport: report,
    shaclProfile: "advisory",
    commitSha: "deadbeef",
    generatedAt: "2026-12-05T00:00:00.000Z",
  });

  assert.equal(verifySemanticComplianceDossier(dossier), true);
  assert.equal(
    verifySemanticComplianceDossier({ ...dossier, trigPayload: `${dossier.trigPayload}\n# tampered` }),
    false,
  );
});

test("workspace SHACL policy store serializes, parses, and merges custom shapes", () => {
  const doc = {
    schemaVersion: "1.0" as const,
    policies: [
      {
        policyId: "HV_BUS_CLEARANCE",
        description: "All electrical ports above 60V must declare voltage limit",
        standardRef: "IEC-60664-1",
        targetClass: PHYSICAL_DOMAINS.ElectricalPort,
        propertyShapes: [{ path: "qudt:numericValue", minInclusive: 60 }],
      },
    ],
  };
  const parsed = parseWorkspaceShaclPolicies(serializeWorkspaceShaclPolicies(doc));
  const merged = mergeWorkspaceShaclShapes([], parsed);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.targetClass, PHYSICAL_DOMAINS.ElectricalPort);
  assert.ok(BFO.Process);
});
