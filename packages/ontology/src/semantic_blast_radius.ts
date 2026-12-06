// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Semantic Blast-Radius Analyzer for PR Diffs & Selective CI.
 *
 * Diffs projected BFO/IOF axioms between base and head revisions, traverses
 * `iof:connected_to`, `ro:has_part`, `iof:satisfies`, `iof:verifies`, and
 * `EquivalentClasses` edges, and emits impacted requirements, components, and
 * selective CI verification targets.
 */

import { BFO, IOF, PHYSICAL_DOMAINS, RELATIONS } from "./bfo_vocabulary.js";
import { projectHypergraphThreadsToAxioms } from "./hypergraph_bridge.js";
import { registerBuiltInSemanticAdapters } from "./language_adapters.js";
import type { PolyglotOntologyAuditSource } from "./polyglot_audit.js";
import { SemanticAxiomProjector } from "./semantic_projector.js";
import { discoverCrossLanguageThreads, enrichSymbolIndexFromSource } from "./source_enricher.js";
import type { OWL2Axiom } from "./wasm_ontology.js";

export interface SemanticBlastRadiusInput {
  readonly baseSources: readonly PolyglotOntologyAuditSource[];
  readonly headSources: readonly PolyglotOntologyAuditSource[];
  readonly changedUris?: readonly string[] | undefined;
}

export interface PortDomainChange {
  readonly iri: string;
  readonly before?: string | undefined;
  readonly after?: string | undefined;
}

export interface SemanticBlastRadiusReport {
  readonly changedSymbols: readonly string[];
  readonly impactedRequirements: readonly string[];
  readonly impactedComponents: readonly string[];
  readonly portDomainChanges: readonly PortDomainChange[];
  readonly selectiveVerificationTargets: readonly string[];
  readonly markdownSummary: string;
}

function projectAllSources(sources: readonly PolyglotOntologyAuditSource[]): {
  axioms: OWL2Axiom[];
  iriToUri: Map<string, string>;
} {
  registerBuiltInSemanticAdapters();
  const enriched: PolyglotOntologyAuditSource[] = [];
  const axioms: OWL2Axiom[] = [];
  const iriToUri = new Map<string, string>();

  for (const src of sources) {
    const idx = src.sourceText
      ? enrichSymbolIndexFromSource(src.symbolIndex, src.sourceText, src.langId)
      : src.symbolIndex;
    enriched.push({ ...src, symbolIndex: idx });
    const projected = SemanticAxiomProjector.projectSymbolIndex(idx, {
      sourceLang: src.langId,
      sourceUri: src.uri,
      basePrefix: `${src.langId}:`,
      adapter: src.adapter,
    });
    axioms.push(...projected);
    if (src.uri) {
      for (const ax of projected) {
        if (ax.type === "ClassDeclaration" || ax.type === "IndividualDeclaration") {
          iriToUri.set(ax.iri, src.uri);
        }
      }
    }
  }

  const threads = discoverCrossLanguageThreads(enriched);
  if (threads.length > 0) {
    axioms.push(...projectHypergraphThreadsToAxioms(threads));
  }

  return { axioms, iriToUri };
}

function axiomSignature(ax: OWL2Axiom): string {
  return JSON.stringify(ax);
}

function extractPrimaryIris(ax: OWL2Axiom): string[] {
  switch (ax.type) {
    case "ClassDeclaration":
    case "IndividualDeclaration":
      return [ax.iri];
    case "SubClassOf":
      return [ax.subClassIri];
    case "ClassAssertion":
      return [ax.individualIri];
    case "EquivalentClasses":
      return [...ax.classIris];
    case "SameIndividual":
      return [...ax.individualIris];
    case "ObjectPropertyAssertion":
      return [ax.subjectIri, ax.objectIri];
    case "DataPropertyAssertion":
      return [ax.subjectIri];
    default:
      return [];
  }
}

function collectPortDomainsByIri(axioms: readonly OWL2Axiom[]): Map<string, string> {
  const portDomains = new Set<string>(Object.values(PHYSICAL_DOMAINS));
  const map = new Map<string, string>();
  for (const ax of axioms) {
    if (ax.type === "SubClassOf" && portDomains.has(ax.superClassIri)) {
      map.set(ax.subClassIri, ax.superClassIri);
    } else if (ax.type === "ClassAssertion" && portDomains.has(ax.classIri)) {
      map.set(ax.individualIri, ax.classIri);
    }
  }
  return map;
}

/**
 * Computes the semantic blast radius across languages between base and head revisions.
 */
export function computeSemanticBlastRadius(input: SemanticBlastRadiusInput): SemanticBlastRadiusReport {
  const base = projectAllSources(input.baseSources);
  const head = projectAllSources(input.headSources);

  const baseSigs = new Set(base.axioms.map(axiomSignature));
  const headSigs = new Set(head.axioms.map(axiomSignature));

  const changedSymbolsSet = new Set<string>();
  for (const ax of head.axioms) {
    if (!baseSigs.has(axiomSignature(ax))) {
      for (const iri of extractPrimaryIris(ax)) changedSymbolsSet.add(iri);
    }
  }
  for (const ax of base.axioms) {
    if (!headSigs.has(axiomSignature(ax))) {
      for (const iri of extractPrimaryIris(ax)) changedSymbolsSet.add(iri);
    }
  }

  // Port domain changes
  const basePorts = collectPortDomainsByIri(base.axioms);
  const headPorts = collectPortDomainsByIri(head.axioms);
  const allPortIris = new Set([...basePorts.keys(), ...headPorts.keys()]);
  const portDomainChanges: PortDomainChange[] = [];
  for (const iri of allPortIris) {
    const before = basePorts.get(iri);
    const after = headPorts.get(iri);
    if (before !== after) {
      portDomainChanges.push({ iri, before, after });
      changedSymbolsSet.add(iri);
    }
  }

  // Build undirected adjacency graph over semantic relations for transitive impact BFS
  const adj = new Map<string, Set<string>>();
  const addEdge = (a: string, b: string) => {
    let sA = adj.get(a);
    if (!sA) {
      sA = new Set();
      adj.set(a, sA);
    }
    sA.add(b);
    let sB = adj.get(b);
    if (!sB) {
      sB = new Set();
      adj.set(b, sB);
    }
    sB.add(a);
  };

  const trackedProps = new Set<string>([
    RELATIONS.connected_to,
    RELATIONS.has_part,
    RELATIONS.part_of,
    RELATIONS.satisfies,
    RELATIONS.verifies,
    RELATIONS.has_participant,
    RELATIONS.inheres_in,
  ]);
  const requirementsSet = new Set<string>();
  const componentsSet = new Set<string>();

  for (const ax of head.axioms) {
    if (ax.type === "ObjectPropertyAssertion" && trackedProps.has(ax.propertyIri)) {
      addEdge(ax.subjectIri, ax.objectIri);
    } else if (ax.type === "EquivalentClasses") {
      for (let i = 0; i < ax.classIris.length; i++) {
        for (let j = i + 1; j < ax.classIris.length; j++) {
          addEdge(ax.classIris[i]!, ax.classIris[j]!);
        }
      }
    } else if (ax.type === "SameIndividual") {
      for (let i = 0; i < ax.individualIris.length; i++) {
        for (let j = i + 1; j < ax.individualIris.length; j++) {
          addEdge(ax.individualIris[i]!, ax.individualIris[j]!);
        }
      }
    } else if (ax.type === "SubClassOf") {
      if (ax.superClassIri === IOF.RequirementSpecification) requirementsSet.add(ax.subClassIri);
      if (
        ax.superClassIri === IOF.Component ||
        ax.superClassIri === IOF.EngineeredSystem ||
        ax.superClassIri === BFO.Process
      ) {
        componentsSet.add(ax.subClassIri);
      }
    } else if (ax.type === "ClassAssertion") {
      if (ax.classIri === IOF.RequirementSpecification) requirementsSet.add(ax.individualIri);
      if (ax.classIri === IOF.Component || ax.classIri === IOF.EngineeredSystem || ax.classIri === BFO.Process) {
        componentsSet.add(ax.individualIri);
      }
      if (!ax.classIri.startsWith("bfo:") && !ax.classIri.startsWith("iof:")) {
        addEdge(ax.individualIri, ax.classIri);
      }
    }
  }

  // BFS from changed symbols
  const visited = new Set<string>(changedSymbolsSet);
  const queue = Array.from(changedSymbolsSet);
  while (queue.length > 0) {
    const curr = queue.shift();
    if (!curr) continue;
    const neighbors = adj.get(curr);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  const impactedRequirements = Array.from(visited)
    .filter((iri) => requirementsSet.has(iri))
    .sort();
  const impactedComponents = Array.from(visited)
    .filter((iri) => componentsSet.has(iri))
    .sort();

  const targetsSet = new Set<string>(input.changedUris ?? []);
  for (const iri of visited) {
    const uri = head.iriToUri.get(iri) ?? base.iriToUri.get(iri);
    if (uri) targetsSet.add(uri);
  }
  const selectiveVerificationTargets = Array.from(targetsSet).sort();
  const changedSymbols = Array.from(changedSymbolsSet).sort();

  const lines = [
    "### ModelScript Semantic Blast Radius",
    "",
    "| Metric | Count |",
    "| :--- | ---: |",
    `| Changed Symbols | ${changedSymbols.length} |`,
    `| Port Domain Changes | ${portDomainChanges.length} |`,
    `| Impacted Components/Processes | ${impactedComponents.length} |`,
    `| Impacted Requirements | ${impactedRequirements.length} |`,
    `| Selective CI Targets | ${selectiveVerificationTargets.length} |`,
  ];
  if (impactedRequirements.length > 0) {
    lines.push("", `**Impacted Requirements:** ${impactedRequirements.map((r) => `\`${r}\``).join(", ")}`);
  }
  if (portDomainChanges.length > 0) {
    lines.push(
      "",
      "**Port Domain Changes:**",
      ...portDomainChanges.map((p) => `- \`${p.iri}\`: \`${p.before ?? "none"}\` -> \`${p.after ?? "removed"}\``),
    );
  }

  return {
    changedSymbols,
    impactedRequirements,
    impactedComponents,
    portDomainChanges,
    selectiveVerificationTargets,
    markdownSummary: lines.join("\n"),
  };
}
