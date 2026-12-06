// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Temporal & Lifecycle Co-Reasoning Bridge (Allen's Interval Algebra -> Octagon DBM).
 *
 * Bridges projected `bfo:TemporalRegion` / `bfo:ProcessBoundary` entities and explicit
 * temporal ordering/deadline specifications into `AbstractDomainOracle`-compatible
 * `time_succession` literals (`[minDelay, maxDelay]`) for formal deadline verification.
 */

import { RELATIONS } from "./bfo_vocabulary.js";
import type { OWL2Axiom } from "./wasm_ontology.js";

export interface TemporalConstraintSpec {
  readonly relation: "before" | "meets" | "during" | "within_deadline";
  readonly sourceIri: string;
  readonly targetIri: string;
  readonly minDelay?: number | undefined;
  readonly maxDelay?: number | undefined;
}

export interface OctagonTemporalLiteral {
  readonly predicate: "time_succession";
  readonly args: [string, string, number, number];
  readonly domain: "abstract_domain";
}

/**
 * Translates Allen-style temporal constraints and BFO `occupies_temporal_region` assertions
 * into `AbstractDomainOracle` `time_succession` literals `[minDelay, maxDelay]`.
 */
export function projectTemporalAxiomsToOctagonLiterals(
  axioms: readonly OWL2Axiom[],
  constraints: readonly TemporalConstraintSpec[] = [],
): OctagonTemporalLiteral[] {
  const literals: OctagonTemporalLiteral[] = [];

  for (const c of constraints) {
    switch (c.relation) {
      case "before":
        literals.push({
          predicate: "time_succession",
          args: [c.sourceIri, c.targetIri, c.minDelay ?? 0, c.maxDelay ?? 1e9],
          domain: "abstract_domain",
        });
        break;
      case "meets":
        literals.push({
          predicate: "time_succession",
          args: [c.sourceIri, c.targetIri, 0, 0],
          domain: "abstract_domain",
        });
        break;
      case "during":
        literals.push({
          predicate: "time_succession",
          args: [c.sourceIri, c.targetIri, 0, c.maxDelay ?? 1e9],
          domain: "abstract_domain",
        });
        break;
      case "within_deadline":
        literals.push({
          predicate: "time_succession",
          args: [c.sourceIri, c.targetIri, c.minDelay ?? 0, c.maxDelay ?? 0],
          domain: "abstract_domain",
        });
        break;
    }
  }

  // Link processes to their occupied BFO temporal regions with exact coincidence [0, 0]
  for (const ax of axioms) {
    if (ax.type === "ObjectPropertyAssertion" && ax.propertyIri === RELATIONS.occupies_temporal_region) {
      literals.push({
        predicate: "time_succession",
        args: [ax.subjectIri, ax.objectIri, 0, 0],
        domain: "abstract_domain",
      });
    }
  }

  return literals;
}
