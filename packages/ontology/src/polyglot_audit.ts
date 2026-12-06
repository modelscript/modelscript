// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Reusable Polyglot Ontology Audit Engine.
 *
 * Shared entrypoint for LSP, CLI (`msx verify --ontology`), and MCP (`audit_semantic_ontology`)
 * to run BFO 2020 / IOF Core / SWRL / SHACL cross-language consistency & completeness checks.
 */

import { getBfoIofCoreAxioms } from "./bfo_vocabulary.js";
import {
  type EngineeringShaclProfile,
  getDefaultEngineeringShaclShapes,
  getDefaultEngineeringSwrlRules,
} from "./engineering_rules.js";
import { type HypergraphThreadBridgeInput, projectHypergraphThreadsToAxioms } from "./hypergraph_bridge.js";
import { registerBuiltInSemanticAdapters } from "./language_adapters.js";
import { SemanticAxiomProjector, type SemanticProjectionAdapter } from "./semantic_projector.js";
import { discoverCrossLanguageThreads, enrichSymbolIndexFromSource } from "./source_enricher.js";
import type { OntologySymbolIndex } from "./symbol-types.js";
import { TableauReasoner } from "./wasm-reasoner.js";
import type { OWL2Axiom, SHACLViolation } from "./wasm_ontology.js";

export interface PolyglotOntologyAuditSource {
  readonly langId: string;
  readonly uri?: string | undefined;
  readonly sourceText?: string | undefined;
  readonly symbolIndex: OntologySymbolIndex;
  readonly adapter?: SemanticProjectionAdapter | undefined;
}

export interface PolyglotOntologyAuditInput {
  readonly sources: readonly PolyglotOntologyAuditSource[];
  readonly threads?: readonly HypergraphThreadBridgeInput[] | undefined;
  readonly autoDiscoverThreads?: boolean | undefined;
  readonly extraAxioms?: readonly OWL2Axiom[] | undefined;
  readonly shaclProfile?: EngineeringShaclProfile | "off" | undefined;
  readonly includeSwrl?: boolean | undefined;
  readonly registerDefaultAdapters?: boolean | undefined;
}

export interface PolyglotOntologyAuditReport {
  readonly isConsistent: boolean;
  readonly explanation?: string | undefined;
  readonly minimalConflictCore: readonly OWL2Axiom[];
  readonly shaclViolations: readonly SHACLViolation[];
  readonly axiomCount: number;
  readonly projectedAxiomCount: number;
}

/**
 * Projects all given language `SymbolIndex` sources and optional Digital Thread hypergraph links
 * into BFO/IOF OWL 2 axioms, executes SWRL + Tableau consistency checking, and evaluates SHACL shapes.
 */
export function runPolyglotOntologyAudit(input: PolyglotOntologyAuditInput): PolyglotOntologyAuditReport {
  if (input.registerDefaultAdapters !== false) {
    registerBuiltInSemanticAdapters();
  }

  const baseAxioms: OWL2Axiom[] = [...getBfoIofCoreAxioms()];
  if (input.includeSwrl !== false) {
    baseAxioms.push(...getDefaultEngineeringSwrlRules());
  }

  const enrichedSources: PolyglotOntologyAuditSource[] = [];
  const projectedAxioms: OWL2Axiom[] = [];
  for (const src of input.sources) {
    const idx = src.sourceText
      ? enrichSymbolIndexFromSource(src.symbolIndex, src.sourceText, src.langId)
      : src.symbolIndex;
    enrichedSources.push({ ...src, symbolIndex: idx });
    if (!idx || idx.symbols.size === 0) continue;
    projectedAxioms.push(
      ...SemanticAxiomProjector.projectSymbolIndex(idx, {
        sourceLang: src.langId,
        sourceUri: src.uri,
        basePrefix: `${src.langId}:`,
        adapter: src.adapter,
      }),
    );
  }

  const allThreads: HypergraphThreadBridgeInput[] = [
    ...(input.threads ?? []),
    ...(input.autoDiscoverThreads ? discoverCrossLanguageThreads(enrichedSources) : []),
  ];
  if (allThreads.length > 0) {
    projectedAxioms.push(...projectHypergraphThreadsToAxioms(allThreads));
  }

  if (input.extraAxioms && input.extraAxioms.length > 0) {
    projectedAxioms.push(...input.extraAxioms);
  }

  const allAxioms = [...baseAxioms, ...projectedAxioms];
  const reasoner = new TableauReasoner();
  reasoner.loadOntology(allAxioms);
  reasoner.classify();

  const consistency = reasoner.checkConsistency();
  const shaclProfile = input.shaclProfile ?? "advisory";
  const shaclViolations =
    shaclProfile === "off" ? [] : reasoner.validateShacl(getDefaultEngineeringShaclShapes(shaclProfile));

  return {
    isConsistent: consistency.isConsistent,
    explanation: consistency.explanation,
    minimalConflictCore: consistency.minimalConflictCore ?? [],
    shaclViolations,
    axiomCount: allAxioms.length,
    projectedAxiomCount: projectedAxioms.length,
  };
}
