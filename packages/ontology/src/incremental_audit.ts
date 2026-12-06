// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Incremental, Hash-Cached & Accelerator-Ready Ontology Engine.
 *
 * Uses per-URI FNV-1a content hashes, `WasmOntologyStore` incremental deltas,
 * `PagedOntologyStore` B-tree snapshotting, and an optional `ShaclAccelerator` hook
 * (e.g. WebGPU SHACL compute shader) for sub-100ms incremental re-verification.
 */

import { getBfoIofCoreAxioms } from "./bfo_vocabulary.js";
import {
  type EngineeringShaclProfile,
  getDefaultEngineeringShaclShapes,
  getDefaultEngineeringSwrlRules,
} from "./engineering_rules.js";
import { type HypergraphThreadBridgeInput, projectHypergraphThreadsToAxioms } from "./hypergraph_bridge.js";
import { registerBuiltInSemanticAdapters } from "./language_adapters.js";
import { PagedStorageEngine } from "./paged_store.js";
import type { PolyglotOntologyAuditReport, PolyglotOntologyAuditSource } from "./polyglot_audit.js";
import { SemanticAxiomProjector } from "./semantic_projector.js";
import { enrichSymbolIndexFromSource } from "./source_enricher.js";
import { TableauReasoner } from "./wasm-reasoner.js";
import type { OWL2Axiom, SHACLNodeShape, SHACLViolation } from "./wasm_ontology.js";
import { OntologyBuilder, WasmOntologyStore } from "./wasm_ontology.js";

export interface ShaclAccelerator {
  validate(axioms: readonly OWL2Axiom[], shapes: readonly SHACLNodeShape[]): readonly SHACLViolation[] | undefined;
}

export interface IncrementalAuditMetrics {
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly deltaAssertions: number;
  readonly deltaRetractions: number;
}

export interface IncrementalAuditResult extends PolyglotOntologyAuditReport {
  readonly metrics: IncrementalAuditMetrics;
}

function hashSourceText(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * Stateful incremental polyglot ontology engine with content-hash caching and delta reasoning.
 */
export class IncrementalPolyglotOntologyEngine {
  public readonly store: WasmOntologyStore;
  public readonly reasoner: TableauReasoner;
  public readonly builder: OntologyBuilder;
  public readonly pagedStorage: PagedStorageEngine | undefined;

  private sourceHashes = new Map<string, number>();
  private cacheHits = 0;
  private cacheMisses = 0;
  private pendingAssertions = 0;
  private pendingRetractions = 0;

  constructor(options?: {
    includeSwrl?: boolean;
    registerDefaultAdapters?: boolean;
    pagedStorage?: PagedStorageEngine;
  }) {
    if (options?.registerDefaultAdapters !== false) {
      registerBuiltInSemanticAdapters();
    }
    this.store = new WasmOntologyStore();
    this.reasoner = new TableauReasoner();
    this.builder = new OntologyBuilder(this.reasoner, this.store);
    this.pagedStorage = options?.pagedStorage;

    const coreAxioms = getBfoIofCoreAxioms();
    this.store.setAxioms("bfo-core", coreAxioms);
    if (options?.includeSwrl !== false) {
      this.store.setAxioms("engineering-swrl-rules", getDefaultEngineeringSwrlRules());
    }
    this.reasoner.loadOntology(this.store.axioms);
  }

  /**
   * Incrementally updates a single document's projected axioms if its content/version changed.
   */
  public updateSource(source: PolyglotOntologyAuditSource): boolean {
    const key = source.uri ? `${source.langId}:${source.uri}` : `${source.langId}:default`;
    const fingerprint = source.sourceText
      ? hashSourceText(source.sourceText)
      : hashSourceText(String(source.symbolIndex.symbols.size));

    if (source.sourceText && this.sourceHashes.get(key) === fingerprint) {
      this.cacheHits++;
      return false;
    }

    this.cacheMisses++;
    this.sourceHashes.set(key, fingerprint);

    const idx = source.sourceText
      ? enrichSymbolIndexFromSource(source.symbolIndex, source.sourceText, source.langId)
      : source.symbolIndex;
    const projected = SemanticAxiomProjector.projectSymbolIndex(idx, {
      sourceLang: source.langId,
      sourceUri: source.uri,
      basePrefix: `${source.langId}:`,
      adapter: source.adapter,
    });

    const delta = this.store.setAxioms(key, projected);
    if (delta.assertions.length > 0 || delta.retractions.length > 0) {
      this.reasoner.applyDelta(delta);
      this.builder.applyDelta(delta);
      this.pendingAssertions += delta.assertions.length;
      this.pendingRetractions += delta.retractions.length;
    }
    return true;
  }

  /**
   * Incrementally retracts all axioms belonging to `uri`.
   */
  public removeSource(langId: string, uri: string): void {
    const key = `${langId}:${uri}`;
    this.sourceHashes.delete(key);
    const delta = this.store.setAxioms(key, []);
    if (delta.retractions.length > 0) {
      this.reasoner.applyDelta(delta);
      this.builder.applyDelta(delta);
      this.pendingRetractions += delta.retractions.length;
    }
  }

  /**
   * Executes incremental classification, consistency checking, and SHACL validation.
   */
  public audit(options?: {
    threads?: readonly HypergraphThreadBridgeInput[] | undefined;
    shaclProfile?: EngineeringShaclProfile | "off" | undefined;
    accelerator?: ShaclAccelerator | undefined;
  }): IncrementalAuditResult {
    if (options?.threads) {
      const bridgeAxioms = projectHypergraphThreadsToAxioms(options.threads);
      const bridgeDelta = this.store.setAxioms("digital-thread-bridge", bridgeAxioms);
      if (bridgeDelta.assertions.length > 0 || bridgeDelta.retractions.length > 0) {
        this.reasoner.applyDelta(bridgeDelta);
        this.builder.applyDelta(bridgeDelta);
        this.pendingAssertions += bridgeDelta.assertions.length;
        this.pendingRetractions += bridgeDelta.retractions.length;
      }
    }

    this.reasoner.classify();
    const consistency = this.reasoner.checkConsistency();
    const shaclProfile = options?.shaclProfile ?? "advisory";

    let shaclViolations: readonly SHACLViolation[] = [];
    if (shaclProfile !== "off") {
      const shapes = getDefaultEngineeringShaclShapes(shaclProfile);
      const accelerated = options?.accelerator?.validate(this.store.axioms, shapes);
      shaclViolations = accelerated ?? this.reasoner.validateShacl(shapes);
    }

    const metrics: IncrementalAuditMetrics = {
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      deltaAssertions: this.pendingAssertions,
      deltaRetractions: this.pendingRetractions,
    };
    this.pendingAssertions = 0;
    this.pendingRetractions = 0;

    return {
      isConsistent: consistency.isConsistent,
      explanation: consistency.explanation,
      minimalConflictCore: consistency.minimalConflictCore ?? [],
      shaclViolations,
      axiomCount: this.store.size,
      projectedAxiomCount: this.store.size,
      metrics,
    };
  }
}
