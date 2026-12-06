// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Digital Thread Hypergraph to OWL 2 Bridge Projector.
 *
 * Converts multi-domain Digital Thread correspondence slots into cross-language OWL 2
 * equivalence, identity, traceability, and allocation axioms so the ontology reasoner
 * can detect cross-language BFO/IOF contradictions and propagate properties across models.
 */

import { RELATIONS } from "./bfo_vocabulary.js";
import type { OWL2Axiom } from "./owl2-types.js";

export type HypergraphBridgeRelation =
  "aligned" | "satisfies" | "derivesFrom" | "verifies" | "calibrates" | "manufactures" | "measures" | "allocatesTo";

export interface HypergraphBridgeElement {
  readonly langId: string;
  readonly qualifiedName: string;
  readonly isClassOrDef?: boolean | undefined;
  readonly uri?: string | undefined;
}

export interface HypergraphThreadBridgeInput {
  readonly threadId: number;
  readonly relation: HypergraphBridgeRelation;
  readonly elements: readonly HypergraphBridgeElement[];
}

function toElementIri(el: HypergraphBridgeElement): string {
  if (el.qualifiedName.includes(":")) return el.qualifiedName;
  return `${el.langId}:${el.qualifiedName}`;
}

/**
 * Projects N-ary Digital Thread correspondence records into OWL 2 axioms.
 */
export function projectHypergraphThreadsToAxioms(threads: readonly HypergraphThreadBridgeInput[]): OWL2Axiom[] {
  const axioms: OWL2Axiom[] = [];

  for (const thread of threads) {
    if (!thread.elements || thread.elements.length < 2) continue;

    const iris = Array.from(new Set(thread.elements.map(toElementIri)));
    if (iris.length < 2) continue;

    switch (thread.relation) {
      case "aligned": {
        const classIris = thread.elements.filter((el) => el.isClassOrDef !== false).map(toElementIri);
        const indIris = thread.elements.filter((el) => el.isClassOrDef === false).map(toElementIri);

        const uniqueClasses = Array.from(new Set(classIris));
        if (uniqueClasses.length >= 2) {
          axioms.push({
            type: "EquivalentClasses",
            classIris: uniqueClasses,
            sourceLang: "digital-thread",
          });
        }

        const uniqueInds = Array.from(new Set(indIris));
        if (uniqueInds.length >= 2) {
          axioms.push({
            type: "SameIndividual",
            individualIris: uniqueInds,
            sourceLang: "digital-thread",
          });
        } else if (uniqueClasses.length === 1 && uniqueInds.length >= 1) {
          // Mixed alignment: link instance(s) to aligned class definition
          const cls = uniqueClasses[0]!;
          for (const ind of uniqueInds) {
            axioms.push({
              type: "ClassAssertion",
              classIri: cls,
              individualIri: ind,
              sourceLang: "digital-thread",
            });
          }
        }
        break;
      }

      case "satisfies": {
        const anchor = iris[0]!;
        for (let i = 1; i < iris.length; i++) {
          const target = iris[i]!;
          axioms.push(
            {
              type: "ObjectPropertyAssertion",
              propertyIri: RELATIONS.satisfies,
              subjectIri: anchor,
              objectIri: target,
              sourceLang: "digital-thread",
            },
            {
              type: "ObjectPropertyAssertion",
              propertyIri: RELATIONS.prescribed_by,
              subjectIri: anchor,
              objectIri: target,
              sourceLang: "digital-thread",
            },
          );
        }
        break;
      }

      case "verifies": {
        const anchor = iris[0]!;
        for (let i = 1; i < iris.length; i++) {
          axioms.push({
            type: "ObjectPropertyAssertion",
            propertyIri: RELATIONS.verifies,
            subjectIri: anchor,
            objectIri: iris[i]!,
            sourceLang: "digital-thread",
          });
        }
        break;
      }

      case "allocatesTo": {
        const anchor = iris[0]!;
        for (let i = 1; i < iris.length; i++) {
          const target = iris[i]!;
          axioms.push(
            {
              type: "ObjectPropertyAssertion",
              propertyIri: RELATIONS.allocates_to,
              subjectIri: anchor,
              objectIri: target,
              sourceLang: "digital-thread",
            },
            {
              type: "ObjectPropertyAssertion",
              propertyIri: RELATIONS.has_participant,
              subjectIri: anchor,
              objectIri: target,
              sourceLang: "digital-thread",
            },
          );
        }
        break;
      }

      case "derivesFrom":
      case "calibrates":
      case "manufactures":
      case "measures": {
        const propertyIri = `iof:${thread.relation}`;
        const anchor = iris[0]!;
        for (let i = 1; i < iris.length; i++) {
          axioms.push({
            type: "ObjectPropertyAssertion",
            propertyIri,
            subjectIri: anchor,
            objectIri: iris[i]!,
            sourceLang: "digital-thread",
          });
        }
        break;
      }
    }
  }

  return axioms;
}
