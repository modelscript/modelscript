// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Digital Humanities Nelson-Oppen Theory Coordinator Bridge.
 *
 * Coordinates cross-domain formal verification across:
 *   - `OntologyTheoryOracle` (CIDOC-CRM / OWL 2 DL TBox + ABox consistency)
 *   - `ChronologyTheoryOracle` (ISO 8601-2 EDTF intervals, ordering, lifespan checks)
 *   - `StratigraphyTheoryOracle` (Harris Matrix DAG & stratigraphic inversions)
 *   - `TextualCriticismOracle` (Stemma DAG & standoff apparatus span bounds)
 *   - `MusicTheoryOracle` (Exact rational measure durations & counterpoint)
 */

import { ChronologyTheoryOracle } from "../formal/oracles/chronology_oracle.js";
import { MusicTheoryOracle } from "../formal/oracles/music_theory_oracle.js";
import { OntologyTheoryOracle } from "../formal/oracles/ontology_oracle.js";
import { StratigraphyTheoryOracle } from "../formal/oracles/stratigraphy_oracle.js";
import { TextualCriticismOracle } from "../formal/oracles/textual_criticism_oracle.js";
import {
  SemanticTheoryCoordinator,
  type ConflictClause,
  type CoordinatorSatResult,
  type SharedEquality,
} from "../formal/theory_coordinator.js";

export interface CidocChronologyEntityInput {
  id: string;
  className?: string | undefined;
  edtf?: string | undefined;
  span?: readonly [number, number] | undefined;
}

export interface CidocChronologyEventInput {
  id: string;
  className?: string | undefined;
  edtf?: string | undefined;
  span?: readonly [number, number] | undefined;
  actorId?: string | undefined;
  participants?: readonly string[] | undefined;
}

export interface CidocChronologyLifespanInput {
  entityId: string;
  edtf?: string | undefined;
  span?: readonly [number, number] | undefined;
}

export type CidocChronologyRelationInput =
  | { kind: "instanceOf"; entityId: string; className: string }
  | { kind: "subClassOf" | "subclassOf"; subClass: string; superClass: string }
  | { kind: "disjoint"; classA: string; classB: string }
  | { kind: "sameIndividual"; entityA: string; entityB: string }
  | { kind: "differentIndividuals"; entityA: string; entityB: string }
  | { kind: "before"; a: string; b: string }
  | { kind: "during"; inner: string; outer: string }
  | { kind: "withinLifespan"; personId: string; eventId: string };

export interface CidocChronologyVerificationInput {
  entities?: readonly CidocChronologyEntityInput[] | undefined;
  events?: readonly CidocChronologyEventInput[] | undefined;
  lifespans?: readonly CidocChronologyLifespanInput[] | undefined;
  subClasses?: readonly (readonly [string, string] | { subClass: string; superClass: string })[] | undefined;
  disjointClasses?: readonly (readonly [string, string] | { classA: string; classB: string })[] | undefined;
  sameIndividuals?: readonly (readonly [string, string])[] | undefined;
  differentIndividuals?: readonly (readonly [string, string])[] | undefined;
  relations?: readonly CidocChronologyRelationInput[] | undefined;
}

export interface CidocChronologyVerificationResult {
  status: CoordinatorSatResult["status"];
  isSat: boolean;
  conflict?: ConflictClause | undefined;
  sharedEqualities: SharedEquality[];
  models: Record<string, unknown>;
  iterations: number;
  durationMs: number;
  reason?: string | undefined;
}

/**
 * Instantiates a `SemanticTheoryCoordinator` pre-registered with all five
 * Digital Humanities & Ontology theory oracles for Nelson-Oppen equality exchange.
 */
export function createHumanitiesTheoryCoordinator(options?: {
  interfaceOnlyPropagation?: boolean;
}): SemanticTheoryCoordinator {
  const coordinator = new SemanticTheoryCoordinator(options);
  coordinator.registerOracle(new OntologyTheoryOracle());
  coordinator.registerOracle(new ChronologyTheoryOracle());
  coordinator.registerOracle(new StratigraphyTheoryOracle());
  coordinator.registerOracle(new TextualCriticismOracle());
  coordinator.registerOracle(new MusicTheoryOracle());
  return coordinator;
}

function assertTemporalBounds(
  coordinator: SemanticTheoryCoordinator,
  entityId: string,
  edtf?: string,
  span?: readonly [number, number],
): void {
  if (edtf !== undefined) {
    coordinator.assertLiteral({
      predicate: "edtfSpan",
      args: [entityId, edtf],
      domain: "constraint",
    });
  }
  if (span !== undefined) {
    coordinator.assertLiteral({
      predicate: "entitySpan",
      args: [entityId, span[0], span[1]],
      domain: "constraint",
    });
  }
}

/**
 * Verifies joint ontological (CIDOC-CRM) and chronological (EDTF / lifespan / Allen ordering)
 * consistency across `OntologyTheoryOracle` and `ChronologyTheoryOracle` via the coordinated
 * Nelson-Oppen `SemanticTheoryCoordinator`.
 */
export function verifyCidocChronologyCrossTheory(
  input: CidocChronologyVerificationInput,
  coordinator: SemanticTheoryCoordinator = createHumanitiesTheoryCoordinator(),
): CidocChronologyVerificationResult {
  // 1. TBox axioms (subClassOf & disjoint)
  if (input.subClasses) {
    for (const entry of input.subClasses) {
      const [sub, sup] = "subClass" in entry ? [entry.subClass, entry.superClass] : entry;
      coordinator.assertLiteral({
        predicate: "subClassOf",
        args: [sub, sup],
        domain: "ontology",
      });
    }
  }
  if (input.disjointClasses) {
    for (const entry of input.disjointClasses) {
      const [clsA, clsB] = "classA" in entry ? [entry.classA, entry.classB] : entry;
      coordinator.assertLiteral({
        predicate: "disjoint",
        args: [clsA, clsB],
        domain: "ontology",
      });
    }
  }

  // 2. Entities (class assertions + optional temporal bounds)
  if (input.entities) {
    for (const ent of input.entities) {
      if (ent.className) {
        coordinator.assertLiteral({
          predicate: "classAssertion",
          args: [ent.id, ent.className],
          domain: "ontology",
        });
      }
      assertTemporalBounds(coordinator, ent.id, ent.edtf, ent.span);
    }
  }

  // 3. Explicit lifespans
  if (input.lifespans) {
    for (const ls of input.lifespans) {
      assertTemporalBounds(coordinator, ls.entityId, ls.edtf, ls.span);
    }
  }

  // 4. Events (class assertions + temporal bounds + participant lifespan constraints)
  if (input.events) {
    for (const ev of input.events) {
      if (ev.className) {
        coordinator.assertLiteral({
          predicate: "classAssertion",
          args: [ev.id, ev.className],
          domain: "ontology",
        });
      }
      assertTemporalBounds(coordinator, ev.id, ev.edtf, ev.span);
      if (ev.actorId) {
        coordinator.assertLiteral({
          predicate: "withinLifespan",
          args: [ev.actorId, ev.id],
          domain: "constraint",
        });
      }
      if (ev.participants) {
        for (const participantId of ev.participants) {
          coordinator.assertLiteral({
            predicate: "withinLifespan",
            args: [participantId, ev.id],
            domain: "constraint",
          });
        }
      }
    }
  }

  // 5. Individual identity / difference assertions
  if (input.sameIndividuals) {
    for (const [indA, indB] of input.sameIndividuals) {
      coordinator.assertLiteral({
        predicate: "sameIndividual",
        args: [indA, indB],
        domain: "ontology",
      });
    }
  }
  if (input.differentIndividuals) {
    for (const [indA, indB] of input.differentIndividuals) {
      coordinator.assertLiteral({
        predicate: "differentIndividuals",
        args: [indA, indB],
        domain: "ontology",
      });
    }
  }

  // 6. General ontology & chronology relations
  if (input.relations) {
    for (const rel of input.relations) {
      switch (rel.kind) {
        case "instanceOf":
          coordinator.assertLiteral({
            predicate: "classAssertion",
            args: [rel.entityId, rel.className],
            domain: "ontology",
          });
          break;
        case "subClassOf":
        case "subclassOf":
          coordinator.assertLiteral({
            predicate: "subClassOf",
            args: [rel.subClass, rel.superClass],
            domain: "ontology",
          });
          break;
        case "disjoint":
          coordinator.assertLiteral({
            predicate: "disjoint",
            args: [rel.classA, rel.classB],
            domain: "ontology",
          });
          break;
        case "sameIndividual":
          coordinator.assertLiteral({
            predicate: "sameIndividual",
            args: [rel.entityA, rel.entityB],
            domain: "ontology",
          });
          break;
        case "differentIndividuals":
          coordinator.assertLiteral({
            predicate: "differentIndividuals",
            args: [rel.entityA, rel.entityB],
            domain: "ontology",
          });
          break;
        case "before":
          coordinator.assertLiteral({
            predicate: "before",
            args: [rel.a, rel.b],
            domain: "constraint",
          });
          break;
        case "during":
          coordinator.assertLiteral({
            predicate: "during",
            args: [rel.inner, rel.outer],
            domain: "constraint",
          });
          break;
        case "withinLifespan":
          coordinator.assertLiteral({
            predicate: "withinLifespan",
            args: [rel.personId, rel.eventId],
            domain: "constraint",
          });
          break;
      }
    }
  }

  const satResult = coordinator.checkSat();
  return {
    status: satResult.status,
    isSat: satResult.isSat,
    conflict: satResult.conflict,
    sharedEqualities: satResult.sharedEqualities,
    models: satResult.models ?? {},
    iterations: satResult.iterations,
    durationMs: satResult.durationMs,
    reason: satResult.reason,
  };
}
