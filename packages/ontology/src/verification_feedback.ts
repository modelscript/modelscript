// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Live Verification-to-Ontology Feedback Loop.
 *
 * Materializes verification verdicts from DAE simulation and Nelson-Oppen theory oracles
 * into BFO/IOF OWL 2 ABox facts so the workspace becomes a live, SPARQL/BGP-queryable
 * digital twin knowledge graph.
 */

import { RELATIONS } from "./bfo_vocabulary.js";
import type { TableauReasoner } from "./wasm-reasoner.js";
import type { OWL2Axiom } from "./wasm_ontology.js";

export const VERIFICATION_CLASSES = {
  VerifiedEntity: "iof:VerifiedEntity",
  ViolatedEntity: "iof:ViolatedEntity",
  UnverifiedEntity: "iof:UnverifiedEntity",
} as const;

export const VERIFICATION_PROPS = {
  safetyMargin: "iof:safetyMargin",
  verifiedByOracle: "iof:verifiedByOracle",
  verifiedAtCommit: "iof:verifiedAtCommit",
  verifiedAtTime: "iof:verifiedAtTime",
} as const;

export interface VerificationVerdictInput {
  readonly entityIri: string;
  readonly status: "verified" | "violated" | "unknown";
  readonly oracleName: string;
  readonly safetyMargin?: number | undefined;
  readonly commitSha?: string | undefined;
  readonly requirementIri?: string | undefined;
  readonly timestampIso?: string | undefined;
}

export interface VerificationKnowledgeQuery {
  readonly status?: "verified" | "violated" | "unknown" | undefined;
  readonly maxSafetyMargin?: number | undefined;
  readonly requirementIri?: string | undefined;
}

export interface VerificationKnowledgeRecord {
  readonly entityIri: string;
  readonly status: "verified" | "violated" | "unknown";
  readonly safetyMargin?: number | undefined;
  readonly oracleName?: string | undefined;
  readonly commitSha?: string | undefined;
  readonly requirementIri?: string | undefined;
}

/**
 * Projects verification oracle verdicts into OWL 2 ABox assertions and disjoint status classes.
 */
export function projectVerificationVerdictsToAxioms(verdicts: readonly VerificationVerdictInput[]): OWL2Axiom[] {
  const axioms: OWL2Axiom[] = [
    { type: "ClassDeclaration", iri: VERIFICATION_CLASSES.VerifiedEntity, sourceLang: "verification" },
    { type: "ClassDeclaration", iri: VERIFICATION_CLASSES.ViolatedEntity, sourceLang: "verification" },
    { type: "ClassDeclaration", iri: VERIFICATION_CLASSES.UnverifiedEntity, sourceLang: "verification" },
    {
      type: "DisjointClasses",
      classIris: [VERIFICATION_CLASSES.VerifiedEntity, VERIFICATION_CLASSES.ViolatedEntity],
      sourceLang: "verification",
    },
  ];

  for (const v of verdicts) {
    const statusClass =
      v.status === "verified"
        ? VERIFICATION_CLASSES.VerifiedEntity
        : v.status === "violated"
          ? VERIFICATION_CLASSES.ViolatedEntity
          : VERIFICATION_CLASSES.UnverifiedEntity;

    axioms.push(
      { type: "IndividualDeclaration", iri: v.entityIri, sourceLang: "verification" },
      { type: "ClassAssertion", classIri: statusClass, individualIri: v.entityIri, sourceLang: "verification" },
      {
        type: "DataPropertyAssertion",
        propertyIri: VERIFICATION_PROPS.verifiedByOracle,
        subjectIri: v.entityIri,
        value: v.oracleName,
        datatype: "xsd:string",
        sourceLang: "verification",
      },
    );

    if (typeof v.safetyMargin === "number" && !Number.isNaN(v.safetyMargin)) {
      axioms.push({
        type: "DataPropertyAssertion",
        propertyIri: VERIFICATION_PROPS.safetyMargin,
        subjectIri: v.entityIri,
        value: String(v.safetyMargin),
        datatype: "xsd:double",
        sourceLang: "verification",
      });
    }

    if (v.commitSha) {
      axioms.push({
        type: "DataPropertyAssertion",
        propertyIri: VERIFICATION_PROPS.verifiedAtCommit,
        subjectIri: v.entityIri,
        value: v.commitSha,
        datatype: "xsd:string",
        sourceLang: "verification",
      });
    }

    if (v.timestampIso) {
      axioms.push({
        type: "DataPropertyAssertion",
        propertyIri: VERIFICATION_PROPS.verifiedAtTime,
        subjectIri: v.entityIri,
        value: v.timestampIso,
        datatype: "xsd:dateTime",
        sourceLang: "verification",
      });
    }

    if (v.requirementIri) {
      axioms.push({
        type: "ObjectPropertyAssertion",
        propertyIri: RELATIONS.verifies,
        subjectIri: v.entityIri,
        objectIri: v.requirementIri,
        sourceLang: "verification",
      });
    }
  }

  return axioms;
}

/**
 * Queries the materialized verification knowledge graph via `TableauReasoner.queryBgp()`.
 */
export function queryVerificationKnowledgeGraph(
  reasoner: TableauReasoner,
  query: VerificationKnowledgeQuery = {},
): VerificationKnowledgeRecord[] {
  const statusClasses: Array<{ status: "verified" | "violated" | "unknown"; cls: string }> =
    query.status === "verified"
      ? [{ status: "verified", cls: VERIFICATION_CLASSES.VerifiedEntity }]
      : query.status === "violated"
        ? [{ status: "violated", cls: VERIFICATION_CLASSES.ViolatedEntity }]
        : query.status === "unknown"
          ? [{ status: "unknown", cls: VERIFICATION_CLASSES.UnverifiedEntity }]
          : [
              { status: "verified", cls: VERIFICATION_CLASSES.VerifiedEntity },
              { status: "violated", cls: VERIFICATION_CLASSES.ViolatedEntity },
              { status: "unknown", cls: VERIFICATION_CLASSES.UnverifiedEntity },
            ];

  const results: VerificationKnowledgeRecord[] = [];
  const seen = new Set<string>();

  for (const { status, cls } of statusClasses) {
    const patterns = [{ subject: "?entity", predicate: "rdf:type", object: cls }];
    if (query.requirementIri) {
      patterns.push({ subject: "?entity", predicate: RELATIONS.verifies, object: query.requirementIri });
    }
    const bgp = reasoner.queryBgp({ patterns });

    for (const row of bgp.bindings) {
      const entityIri = row["?entity"];
      if (!entityIri || seen.has(`${status}:${entityIri}`)) continue;
      seen.add(`${status}:${entityIri}`);

      const marginRes = reasoner.queryBgp({
        patterns: [{ subject: entityIri, predicate: VERIFICATION_PROPS.safetyMargin, object: "?margin" }],
      });
      const rawMargin = marginRes.bindings[0]?.["?margin"];
      const safetyMargin = rawMargin !== undefined ? Number(rawMargin) : undefined;

      if (query.maxSafetyMargin !== undefined) {
        if (safetyMargin === undefined || Number.isNaN(safetyMargin) || safetyMargin > query.maxSafetyMargin) {
          continue;
        }
      }

      const oracleRes = reasoner.queryBgp({
        patterns: [{ subject: entityIri, predicate: VERIFICATION_PROPS.verifiedByOracle, object: "?oracle" }],
      });
      const commitRes = reasoner.queryBgp({
        patterns: [{ subject: entityIri, predicate: VERIFICATION_PROPS.verifiedAtCommit, object: "?commit" }],
      });
      const reqRes = query.requirementIri
        ? undefined
        : reasoner.queryBgp({
            patterns: [{ subject: entityIri, predicate: RELATIONS.verifies, object: "?req" }],
          });

      results.push({
        entityIri,
        status,
        safetyMargin: safetyMargin !== undefined && !Number.isNaN(safetyMargin) ? safetyMargin : undefined,
        oracleName: oracleRes.bindings[0]?.["?oracle"],
        commitSha: commitRes.bindings[0]?.["?commit"],
        requirementIri: query.requirementIri ?? reqRes?.bindings[0]?.["?req"],
      });
    }
  }

  return results;
}
