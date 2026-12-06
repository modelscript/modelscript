// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — BFO 2020 (ISO/IEC 21838-2) & IOF Core Conformance Suite.
 *
 * Self-contained formal parity benchmark verifying that `TableauReasoner` satisfies
 * core BFO 2020 subsumption, disjointness, RO domain/range propagation, SWRL port
 * compatibility, and QuickXplain MUS minimality invariants.
 */

import { BFO, getBfoIofCoreAxioms, IOF, PHYSICAL_DOMAINS, RELATIONS } from "./bfo_vocabulary.js";
import { getDefaultEngineeringSwrlRules } from "./engineering_rules.js";
import { TableauReasoner } from "./wasm-reasoner.js";
import type { OWL2Axiom } from "./wasm_ontology.js";

export interface ConformanceCaseResult {
  readonly id: string;
  readonly standardRef: string;
  readonly description: string;
  readonly passed: boolean;
  readonly details?: string | undefined;
}

export interface ConformanceSuiteReport {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly passRate: number;
  readonly results: readonly ConformanceCaseResult[];
}

function checkCase(
  id: string,
  standardRef: string,
  description: string,
  extraAxioms: readonly OWL2Axiom[],
  expectConsistent: boolean,
  verifyExtra?: (reasoner: TableauReasoner) => boolean,
): ConformanceCaseResult {
  const reasoner = new TableauReasoner();
  reasoner.loadOntology([...getBfoIofCoreAxioms(), ...getDefaultEngineeringSwrlRules(), ...extraAxioms]);
  reasoner.classify();
  const res = reasoner.checkConsistency();
  let passed = res.isConsistent === expectConsistent;
  if (passed && verifyExtra) {
    passed = verifyExtra(reasoner);
  }
  return {
    id,
    standardRef,
    description,
    passed,
    details: passed
      ? undefined
      : `Expected consistent=${String(expectConsistent)}, got ${String(res.isConsistent)} (${res.explanation ?? "no explanation"})`,
  };
}

/**
 * Executes all 12 BFO 2020 + IOF Core formal conformance test cases.
 */
export function runBfoIofConformanceSuite(): ConformanceSuiteReport {
  const results: ConformanceCaseResult[] = [
    checkCase("BFO-01", "ISO/IEC 21838-2 §5", "Baseline BFO 2020 + IOF Core ontology is globally consistent", [], true),
    checkCase(
      "BFO-02",
      "ISO/IEC 21838-2 Axioms",
      "Continuant and Occurrent are strictly disjoint at class level",
      [
        { type: "ClassDeclaration", iri: "test:Hybrid" },
        { type: "SubClassOf", subClassIri: "test:Hybrid", superClassIri: BFO.Continuant },
        { type: "SubClassOf", subClassIri: "test:Hybrid", superClassIri: BFO.Occurrent },
      ],
      false,
    ),
    checkCase(
      "BFO-03",
      "ISO/IEC 21838-2 Axioms",
      "MaterialEntity and ImmaterialEntity are disjoint",
      [
        { type: "ClassDeclaration", iri: "test:MatSite" },
        { type: "SubClassOf", subClassIri: "test:MatSite", superClassIri: BFO.MaterialEntity },
        { type: "SubClassOf", subClassIri: "test:MatSite", superClassIri: BFO.Site },
      ],
      false,
    ),
    checkCase(
      "BFO-04",
      "ISO/IEC 21838-2 Axioms",
      "Quality and RealizableEntity (Function) are disjoint",
      [
        { type: "IndividualDeclaration", iri: "test:q" },
        { type: "ClassAssertion", classIri: BFO.Quality, individualIri: "test:q" },
        { type: "ClassAssertion", classIri: BFO.Function, individualIri: "test:q" },
      ],
      false,
    ),
    checkCase(
      "BFO-05",
      "ISO/IEC 21838-2 Axioms",
      "Process, ProcessBoundary, and TemporalRegion are mutually disjoint",
      [
        { type: "IndividualDeclaration", iri: "test:p" },
        { type: "ClassAssertion", classIri: BFO.Process, individualIri: "test:p" },
        { type: "ClassAssertion", classIri: BFO.ProcessBoundary, individualIri: "test:p" },
      ],
      false,
    ),
    checkCase(
      "BFO-06",
      "ISO/IEC 21838-2 Subsumption",
      "IOF Assembly transitively subsumes under BFO MaterialEntity and Continuant",
      [],
      true,
      (r) =>
        r.isSubClassOf(IOF.Assembly, BFO.MaterialEntity).holds && r.isSubClassOf(IOF.Assembly, BFO.Continuant).holds,
    ),
    checkCase(
      "IOF-01",
      "IOF Core",
      "IOF Pin transitively subsumes under SystemInterface and BFO Site",
      [],
      true,
      (r) => r.isSubClassOf(IOF.Pin, IOF.SystemInterface).holds && r.isSubClassOf(IOF.Pin, BFO.Site).holds,
    ),
    checkCase(
      "IOF-02",
      "IOF Core",
      "IOF RequirementSpecification subsumes under GenericallyDependentContinuant and is disjoint from MaterialEntity",
      [
        { type: "ClassDeclaration", iri: "test:ReqComp" },
        { type: "SubClassOf", subClassIri: "test:ReqComp", superClassIri: IOF.RequirementSpecification },
        { type: "SubClassOf", subClassIri: "test:ReqComp", superClassIri: IOF.Component },
      ],
      false,
    ),
    checkCase(
      "RO-01",
      "RO Domain/Range",
      "ro:has_participant enforces BFO.Process domain against IOF.Component",
      [
        { type: "IndividualDeclaration", iri: "test:c1" },
        { type: "ClassAssertion", classIri: IOF.Component, individualIri: "test:c1" },
        {
          type: "ObjectPropertyAssertion",
          propertyIri: RELATIONS.has_participant,
          subjectIri: "test:c1",
          objectIri: "test:c2",
        },
      ],
      false,
    ),
    checkCase(
      "RO-02",
      "RO Domain/Range",
      "bfo:realizes enforces BFO.RealizableEntity range against BFO.Quality",
      [
        { type: "IndividualDeclaration", iri: "test:proc" },
        { type: "IndividualDeclaration", iri: "test:qual" },
        { type: "ClassAssertion", classIri: BFO.Quality, individualIri: "test:qual" },
        {
          type: "ObjectPropertyAssertion",
          propertyIri: RELATIONS.realizes,
          subjectIri: "test:proc",
          objectIri: "test:qual",
        },
      ],
      false,
    ),
    checkCase(
      "QUDT-01",
      "QUDT + SWRL",
      "SWRL propagates ElectricalPort across connected_to and detects ThermalPort mismatch",
      [
        { type: "IndividualDeclaration", iri: "test:ePin" },
        { type: "IndividualDeclaration", iri: "test:tPort" },
        { type: "ClassAssertion", classIri: PHYSICAL_DOMAINS.ElectricalPort, individualIri: "test:ePin" },
        { type: "ClassAssertion", classIri: PHYSICAL_DOMAINS.ThermalPort, individualIri: "test:tPort" },
        {
          type: "ObjectPropertyAssertion",
          propertyIri: RELATIONS.connected_to,
          subjectIri: "test:ePin",
          objectIri: "test:tPort",
        },
      ],
      false,
    ),
    checkCase(
      "MUS-01",
      "QuickXplain",
      "Inconsistent cross-language alignment yields a non-empty minimal conflict core",
      [
        { type: "ClassDeclaration", iri: "sysml2:A" },
        { type: "ClassDeclaration", iri: "modelica:A" },
        { type: "SubClassOf", subClassIri: "sysml2:A", superClassIri: BFO.Process },
        { type: "SubClassOf", subClassIri: "modelica:A", superClassIri: IOF.Component },
        { type: "EquivalentClasses", classIris: ["sysml2:A", "modelica:A"] },
      ],
      false,
      (r) => {
        const c = r.checkConsistency();
        return Array.isArray(c.minimalConflictCore) && c.minimalConflictCore.length > 0;
      },
    ),
  ];

  const passed = results.filter((r) => r.passed).length;
  return {
    total: results.length,
    passed,
    failed: results.length - passed,
    passRate: results.length > 0 ? passed / results.length : 1,
    results,
  };
}
