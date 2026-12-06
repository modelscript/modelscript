// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Opt-in IOF Domain Packs & Compliance SHACL Libraries.
 *
 * Provides curated OWL 2 axioms and SHACL validation shapes for:
 *   1. ISO 26262 / IEC 61508 / DO-178C Safety & FMEA traceability
 *   2. IOF Supply Chain & Embodied Carbon LCA
 *   3. QUDT Quantity-Kind mutual disjointness aligned with BFO.Quality
 */

import { BFO, IOF } from "./bfo_vocabulary.js";
import type { OWL2Axiom, SHACLNodeShape } from "./owl2-types.js";

export const IOF_SAFETY = {
  Hazard: "iof:Hazard",
  FailureMode: "iof:FailureMode",
  SafetyGoal: "iof:SafetyGoal",
  SafetyCriticalComponent: "iof:SafetyCriticalComponent",
  VerificationCase: "iof:VerificationCase",
  mitigated_by: "iof:mitigated_by",
  verified_by: "iof:verified_by",
  causes_hazard: "iof:causes_hazard",
} as const;

export const IOF_SUPPLY_CHAIN = {
  MaterialLot: "iof:MaterialLot",
  SupplierPart: "iof:SupplierPart",
  CarbonFootprint: "lca:CarbonFootprint",
  supplied_by: "iof:supplied_by",
  embodiedCarbonKgCo2e: "lca:embodiedCarbonKgCo2e",
} as const;

export const QUDT_KINDS = {
  Voltage: "qudt:Voltage",
  ElectricCurrent: "qudt:ElectricCurrent",
  Force: "qudt:Force",
  Torque: "qudt:Torque",
  Pressure: "qudt:Pressure",
  Temperature: "qudt:Temperature",
  Mass: "qudt:Mass",
  Length: "qudt:Length",
  Time: "qudt:Time",
} as const;

/**
 * Returns ISO 26262 / IEC 61508 / DO-178C safety traceability axioms and SHACL shapes.
 */
export function getSafetyCompliancePack(): { axioms: OWL2Axiom[]; shaclShapes: SHACLNodeShape[] } {
  const axioms: OWL2Axiom[] = [
    { type: "ClassDeclaration", iri: IOF_SAFETY.Hazard, sourceLang: "iof-safety" },
    { type: "ClassDeclaration", iri: IOF_SAFETY.FailureMode, sourceLang: "iof-safety" },
    { type: "ClassDeclaration", iri: IOF_SAFETY.SafetyGoal, sourceLang: "iof-safety" },
    { type: "ClassDeclaration", iri: IOF_SAFETY.SafetyCriticalComponent, sourceLang: "iof-safety" },
    { type: "ClassDeclaration", iri: IOF_SAFETY.VerificationCase, sourceLang: "iof-safety" },
    { type: "SubClassOf", subClassIri: IOF_SAFETY.Hazard, superClassIri: BFO.Disposition, sourceLang: "iof-safety" },
    { type: "SubClassOf", subClassIri: IOF_SAFETY.FailureMode, superClassIri: BFO.Process, sourceLang: "iof-safety" },
    {
      type: "SubClassOf",
      subClassIri: IOF_SAFETY.SafetyGoal,
      superClassIri: IOF.RequirementSpecification,
      sourceLang: "iof-safety",
    },
    {
      type: "SubClassOf",
      subClassIri: IOF_SAFETY.SafetyCriticalComponent,
      superClassIri: IOF.Component,
      sourceLang: "iof-safety",
    },
    {
      type: "SubClassOf",
      subClassIri: IOF_SAFETY.VerificationCase,
      superClassIri: BFO.Process,
      sourceLang: "iof-safety",
    },
    {
      type: "DisjointClasses",
      classIris: [IOF_SAFETY.Hazard, IOF_SAFETY.FailureMode, IOF_SAFETY.SafetyCriticalComponent],
      sourceLang: "iof-safety",
    },
    { type: "ObjectPropertyDeclaration", iri: IOF_SAFETY.mitigated_by, sourceLang: "iof-safety" },
    { type: "ObjectPropertyDeclaration", iri: IOF_SAFETY.verified_by, sourceLang: "iof-safety" },
    { type: "ObjectPropertyDeclaration", iri: IOF_SAFETY.causes_hazard, sourceLang: "iof-safety" },
  ];

  const shaclShapes: SHACLNodeShape[] = [
    {
      targetClass: IOF_SAFETY.SafetyGoal,
      propertyShapes: [
        { path: IOF_SAFETY.mitigated_by, minCount: 1 },
        { path: IOF_SAFETY.verified_by, minCount: 1 },
      ],
    },
  ];

  return { axioms, shaclShapes };
}

/**
 * Returns IOF Supply Chain & Embodied Carbon LCA axioms and SHACL shapes.
 */
export function getSupplyChainLcaPack(): { axioms: OWL2Axiom[]; shaclShapes: SHACLNodeShape[] } {
  const axioms: OWL2Axiom[] = [
    { type: "ClassDeclaration", iri: IOF_SUPPLY_CHAIN.MaterialLot, sourceLang: "iof-lca" },
    { type: "ClassDeclaration", iri: IOF_SUPPLY_CHAIN.SupplierPart, sourceLang: "iof-lca" },
    { type: "ClassDeclaration", iri: IOF_SUPPLY_CHAIN.CarbonFootprint, sourceLang: "iof-lca" },
    {
      type: "SubClassOf",
      subClassIri: IOF_SUPPLY_CHAIN.MaterialLot,
      superClassIri: BFO.MaterialEntity,
      sourceLang: "iof-lca",
    },
    {
      type: "SubClassOf",
      subClassIri: IOF_SUPPLY_CHAIN.SupplierPart,
      superClassIri: IOF.Component,
      sourceLang: "iof-lca",
    },
    {
      type: "SubClassOf",
      subClassIri: IOF_SUPPLY_CHAIN.CarbonFootprint,
      superClassIri: BFO.Quality,
      sourceLang: "iof-lca",
    },
    { type: "ObjectPropertyDeclaration", iri: IOF_SUPPLY_CHAIN.supplied_by, sourceLang: "iof-lca" },
    { type: "DataPropertyDeclaration", iri: IOF_SUPPLY_CHAIN.embodiedCarbonKgCo2e, sourceLang: "iof-lca" },
  ];

  const shaclShapes: SHACLNodeShape[] = [
    {
      targetClass: IOF_SUPPLY_CHAIN.SupplierPart,
      propertyShapes: [
        { path: IOF_SUPPLY_CHAIN.supplied_by, minCount: 1 },
        { path: IOF_SUPPLY_CHAIN.embodiedCarbonKgCo2e, minInclusive: 0 },
      ],
    },
  ];

  return { axioms, shaclShapes };
}

/**
 * Returns mutually disjoint QUDT quantity-kind classes subsumed under `BFO.Quality`.
 */
export function getQudtQuantityKindPack(): { axioms: OWL2Axiom[] } {
  const kinds = Object.values(QUDT_KINDS);
  const axioms: OWL2Axiom[] = [];
  for (const k of kinds) {
    axioms.push(
      { type: "ClassDeclaration", iri: k, sourceLang: "qudt" },
      { type: "SubClassOf", subClassIri: k, superClassIri: BFO.Quality, sourceLang: "qudt" },
    );
  }
  axioms.push({
    type: "DisjointClasses",
    classIris: kinds,
    sourceLang: "qudt",
  });
  return { axioms };
}
