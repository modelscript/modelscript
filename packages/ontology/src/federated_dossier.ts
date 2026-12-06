// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Zero-IP-Leakage Supplier Federation.
 *
 * Verifies signed `SemanticComplianceDossier` bundles from Tier-1 suppliers and
 * imports only public interface/port/requirement/verification claims into the
 * OEM workspace under isolated `supplier:<supplierId>:` namespaces.
 */

import { IOF, PHYSICAL_DOMAINS, RELATIONS } from "./bfo_vocabulary.js";
import { type SemanticComplianceDossier, verifySemanticComplianceDossier } from "./semantic_attestation.js";
import { VERIFICATION_CLASSES, VERIFICATION_PROPS } from "./verification_feedback.js";
import type { OWL2Axiom } from "./wasm_ontology.js";

export interface SupplierDossierBundle {
  readonly supplierId: string;
  readonly fmuUri?: string | undefined;
  readonly dossier: SemanticComplianceDossier;
  readonly publicAxioms: readonly OWL2Axiom[];
}

export interface SupplierImportOptions {
  readonly strictInterfaceOnly?: boolean | undefined;
}

export interface SupplierImportResult {
  readonly trusted: boolean;
  readonly supplierId: string;
  readonly reason?: string | undefined;
  readonly importedAxioms: readonly OWL2Axiom[];
}

const PUBLIC_INTERFACE_CLASSES = new Set<string>([
  IOF.Port,
  IOF.SystemInterface,
  IOF.RequirementSpecification,
  IOF.EngineeredSystem,
  IOF.Component,
  VERIFICATION_CLASSES.VerifiedEntity,
  VERIFICATION_CLASSES.ViolatedEntity,
  ...Object.values(PHYSICAL_DOMAINS),
]);

const PUBLIC_INTERFACE_PROPS = new Set<string>([
  RELATIONS.connected_to,
  RELATIONS.satisfies,
  RELATIONS.verifies,
  RELATIONS.has_unit,
  VERIFICATION_PROPS.safetyMargin,
  VERIFICATION_PROPS.verifiedByOracle,
]);

function namespaceSupplierIri(iri: string, supplierId: string): string {
  if (
    iri.startsWith("bfo:") ||
    iri.startsWith("iof:") ||
    iri.startsWith("ro:") ||
    iri.startsWith("cco:") ||
    iri.startsWith("qudt:") ||
    iri.startsWith("lca:") ||
    iri.startsWith(`supplier:${supplierId}:`)
  ) {
    return iri;
  }
  return `supplier:${supplierId}:${iri}`;
}

function namespaceAxiom(ax: OWL2Axiom, supplierId: string): OWL2Axiom {
  const ns = (s: string) => namespaceSupplierIri(s, supplierId);
  switch (ax.type) {
    case "ClassDeclaration":
    case "IndividualDeclaration":
      return { ...ax, iri: ns(ax.iri), sourceLang: `supplier:${supplierId}` };
    case "SubClassOf":
      return {
        ...ax,
        subClassIri: ns(ax.subClassIri),
        superClassIri: ns(ax.superClassIri),
        sourceLang: `supplier:${supplierId}`,
      };
    case "ClassAssertion":
      return {
        ...ax,
        classIri: ns(ax.classIri),
        individualIri: ns(ax.individualIri),
        sourceLang: `supplier:${supplierId}`,
      };
    case "ObjectPropertyAssertion":
      return {
        ...ax,
        subjectIri: ns(ax.subjectIri),
        objectIri: ns(ax.objectIri),
        sourceLang: `supplier:${supplierId}`,
      };
    case "DataPropertyAssertion":
      return { ...ax, subjectIri: ns(ax.subjectIri), sourceLang: `supplier:${supplierId}` };
    default:
      return ax;
  }
}

function isPublicInterfaceAxiom(ax: OWL2Axiom): boolean {
  switch (ax.type) {
    case "IndividualDeclaration":
    case "ClassDeclaration":
      return true;
    case "ClassAssertion":
      return PUBLIC_INTERFACE_CLASSES.has(ax.classIri);
    case "SubClassOf":
      return PUBLIC_INTERFACE_CLASSES.has(ax.superClassIri);
    case "ObjectPropertyAssertion":
      return PUBLIC_INTERFACE_PROPS.has(ax.propertyIri);
    case "DataPropertyAssertion":
      return PUBLIC_INTERFACE_PROPS.has(ax.propertyIri);
    default:
      return false;
  }
}

/**
 * Cryptographically verifies a supplier dossier bundle and imports its namespaced axioms.
 */
export function verifyAndImportSupplierDossier(
  bundle: SupplierDossierBundle,
  options: SupplierImportOptions = {},
): SupplierImportResult {
  if (!verifySemanticComplianceDossier(bundle.dossier)) {
    return {
      trusted: false,
      supplierId: bundle.supplierId,
      reason: "Supplier dossier failed SHA-256 TriG integrity verification.",
      importedAxioms: [],
    };
  }

  if (!bundle.dossier.isConsistent) {
    return {
      trusted: false,
      supplierId: bundle.supplierId,
      reason: "Supplier dossier reports an inconsistent ontology state.",
      importedAxioms: [],
    };
  }

  const strict = options.strictInterfaceOnly !== false;
  const filtered = strict ? bundle.publicAxioms.filter(isPublicInterfaceAxiom) : bundle.publicAxioms;
  const importedAxioms = filtered.map((ax) => namespaceAxiom(ax, bundle.supplierId));

  return {
    trusted: true,
    supplierId: bundle.supplierId,
    importedAxioms,
  };
}
