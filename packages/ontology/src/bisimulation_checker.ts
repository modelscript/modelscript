// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Ontological Bisimulation & Transformation Preservation Checker.
 *
 * Verifies that cross-language transformations (e.g., SysML v2 -> Modelica TGG,
 * Modelica -> FMU/SSP) preserve port physical domains, requirement traceability links,
 * and BFO Continuant/Occurrent ontological categories.
 */

import { BFO, IOF, PHYSICAL_DOMAINS, RELATIONS } from "./bfo_vocabulary.js";
import type { OWL2Axiom } from "./wasm_ontology.js";

export interface PortDomainDrift {
  readonly sourcePort: string;
  readonly targetPort: string;
  readonly sourceDomain?: string | undefined;
  readonly targetDomain?: string | undefined;
}

export interface CategoryDrift {
  readonly sourceIri: string;
  readonly targetIri: string;
  readonly sourceCategory: string;
  readonly targetCategory: string;
}

export interface BisimulationReport {
  readonly preserved: boolean;
  readonly preservationScore: number;
  readonly missingPorts: readonly string[];
  readonly portDomainDrifts: readonly PortDomainDrift[];
  readonly droppedRequirements: readonly string[];
  readonly categoryDrifts: readonly CategoryDrift[];
}

function localName(iri: string): string {
  const afterColon = iri.includes(":") ? (iri.split(":")[1] ?? iri) : iri;
  return afterColon.includes(".") ? (afterColon.split(".").pop() ?? afterColon) : afterColon;
}

function extractCategories(axioms: readonly OWL2Axiom[]): {
  ports: Map<string, string>;
  categories: Map<string, "Continuant" | "Occurrent">;
  reqLinks: Set<string>;
} {
  const portDomainSet = new Set<string>(Object.values(PHYSICAL_DOMAINS));
  const ports = new Map<string, string>();
  const categories = new Map<string, "Continuant" | "Occurrent">();
  const reqLinks = new Set<string>();

  for (const ax of axioms) {
    if (ax.type === "SubClassOf") {
      if (portDomainSet.has(ax.superClassIri)) {
        ports.set(ax.subClassIri, ax.superClassIri);
      } else if (ax.superClassIri === IOF.Port && !ports.has(ax.subClassIri)) {
        ports.set(ax.subClassIri, IOF.Port);
      }
      if (ax.superClassIri === BFO.Process || ax.superClassIri === BFO.Occurrent) {
        categories.set(ax.subClassIri, "Occurrent");
      } else if (
        ax.superClassIri === IOF.Component ||
        ax.superClassIri === IOF.EngineeredSystem ||
        ax.superClassIri === BFO.Continuant
      ) {
        categories.set(ax.subClassIri, "Continuant");
      }
    } else if (ax.type === "ClassAssertion") {
      if (portDomainSet.has(ax.classIri)) {
        ports.set(ax.individualIri, ax.classIri);
      } else if (ax.classIri === IOF.Port && !ports.has(ax.individualIri)) {
        ports.set(ax.individualIri, IOF.Port);
      }
      if (ax.classIri === BFO.Process || ax.classIri === BFO.Occurrent) {
        categories.set(ax.individualIri, "Occurrent");
      } else if (
        ax.classIri === IOF.Component ||
        ax.classIri === IOF.EngineeredSystem ||
        ax.classIri === BFO.Continuant
      ) {
        categories.set(ax.individualIri, "Continuant");
      }
    } else if (
      ax.type === "ObjectPropertyAssertion" &&
      (ax.propertyIri === RELATIONS.satisfies || ax.propertyIri === RELATIONS.verifies)
    ) {
      reqLinks.add(`${localName(ax.subjectIri)}->${localName(ax.objectIri)}`);
    }
  }

  return { ports, categories, reqLinks };
}

/**
 * Checks ontological invariant preservation between source and transformed target axioms.
 */
export function checkOntologicalBisimulation(
  sourceAxioms: readonly OWL2Axiom[],
  targetAxioms: readonly OWL2Axiom[],
  alignmentMap?: ReadonlyMap<string, string> | Record<string, string>,
): BisimulationReport {
  const src = extractCategories(sourceAxioms);
  const dst = extractCategories(targetAxioms);

  const resolveTarget = (srcIri: string, candidates: Iterable<string>): string | undefined => {
    if (alignmentMap) {
      const explicit =
        alignmentMap instanceof Map ? alignmentMap.get(srcIri) : (alignmentMap as Record<string, string>)[srcIri];
      if (explicit) return explicit;
    }
    const srcLocal = localName(srcIri);
    for (const c of candidates) {
      if (c === srcIri || localName(c) === srcLocal) return c;
    }
    return undefined;
  };

  const missingPorts: string[] = [];
  const portDomainDrifts: PortDomainDrift[] = [];
  const droppedRequirements: string[] = [];
  const categoryDrifts: CategoryDrift[] = [];

  for (const [srcPort, srcDomain] of src.ports.entries()) {
    const tgtPort = resolveTarget(srcPort, dst.ports.keys());
    if (!tgtPort) {
      missingPorts.push(srcPort);
      continue;
    }
    const tgtDomain = dst.ports.get(tgtPort);
    if (srcDomain !== tgtDomain) {
      portDomainDrifts.push({
        sourcePort: srcPort,
        targetPort: tgtPort,
        sourceDomain: srcDomain,
        targetDomain: tgtDomain,
      });
    }
  }

  for (const link of src.reqLinks) {
    if (!dst.reqLinks.has(link)) {
      droppedRequirements.push(link);
    }
  }

  for (const [srcIri, srcCat] of src.categories.entries()) {
    const tgtIri = resolveTarget(srcIri, dst.categories.keys());
    if (!tgtIri) continue;
    const tgtCat = dst.categories.get(tgtIri);
    if (tgtCat && tgtCat !== srcCat) {
      categoryDrifts.push({
        sourceIri: srcIri,
        targetIri: tgtIri,
        sourceCategory: srcCat,
        targetCategory: tgtCat,
      });
    }
  }

  const totalChecks = Math.max(1, src.ports.size + src.reqLinks.size + src.categories.size);
  const failures = missingPorts.length + portDomainDrifts.length + droppedRequirements.length + categoryDrifts.length;
  const preservationScore = Math.max(0, (totalChecks - failures) / totalChecks);

  return {
    preserved: failures === 0,
    preservationScore,
    missingPorts,
    portDomainDrifts,
    droppedRequirements,
    categoryDrifts,
  };
}
