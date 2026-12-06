// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  createWarmStartSnapshot,
  deserializeWarmStartSnapshot,
  type EngineeringShaclProfile,
  getBfoIofCoreAxioms,
  getDefaultEngineeringShaclShapes,
  getDefaultEngineeringSwrlRules,
  type HypergraphThreadBridgeInput,
  OntologyBuilder,
  type OWL2Axiom,
  type OWL2AxiomDelta,
  projectHypergraphThreadsToAxioms,
  projectVerificationVerdictsToAxioms,
  queryVerificationKnowledgeGraph,
  registerBuiltInSemanticAdapters,
  restoreFromWarmStartSnapshot,
  type SHACLNodeShape,
  type SHACLViolation,
  TableauReasoner,
  type VerificationKnowledgeQuery,
  type VerificationKnowledgeRecord,
  type VerificationVerdictInput,
  WasmOntologyStore,
} from "@modelscript/ontology";
import { Owl2TableauReasoner } from "@modelscript/owl2";
import type { OntologyLiteralSink, OntologyTheoryOracle, SymbolIndex } from "@modelscript/runtime";
import { Connection } from "vscode-languageserver/browser.js";
import {
  AsyncReasonerWorkerBridge,
  type ReasonerWorkerLike,
  TieredReasonerScheduler,
} from "./reasoner-worker-client.js";
import { WorkspaceManager } from "./workspace-manager.js";

/** Structural persistence contract compatible with `SnapshotStorageAdapter`. */
export interface SnapshotStorageAdapterLike {
  read(key: string): Promise<Uint8Array | null>;
  write(key: string, bytes: Uint8Array): Promise<void>;
}

function computeEnrichmentFingerprint(docText: string, langId: string, symbolCount: number): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < docText.length; i++) {
    hash ^= docText.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${langId}:${symbolCount}:${docText.length}:${hash >>> 0}`;
}

export class ReasonerService {
  public reasoner: TableauReasoner;
  public ontologyBuilder: OntologyBuilder;
  public readonly scheduler = new TieredReasonerScheduler();
  public readonly workerBridge = new AsyncReasonerWorkerBridge(this.scheduler);

  private connection: Connection;
  private workspaceManager: WorkspaceManager;
  private lastAppliedDelta: Readonly<OWL2AxiomDelta> | null = null;
  private syncedOracleLiteralIds: number[] = [];
  private seededOracles = new WeakSet<OntologyTheoryOracle>();
  private iriUriIndex = new Map<string, Set<string>>();
  private uriIrisIndex = new Map<string, Set<string>>();
  private enrichmentCache = new Map<string, { fingerprint: string; enrichedIndex: SymbolIndex }>();
  private ownedWorker: ReasonerWorkerLike | null = null;
  private snapshotStorage: SnapshotStorageAdapterLike | null = null;
  private snapshotKey = "workspace";
  private snapshotSaveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(connection: Connection, workspaceManager: WorkspaceManager) {
    this.connection = connection;
    this.workspaceManager = workspaceManager;

    this.reasoner = new TableauReasoner();
    this.ontologyBuilder = new OntologyBuilder(
      this.reasoner,
      this.workspaceManager?.unifiedWorkspace?.owl2Store ?? new WasmOntologyStore(),
    );

    this.initialize();
  }

  public async initialize() {
    this.connection.console.info("[reasoner] Initializing TableauReasoner...");
    registerBuiltInSemanticAdapters();
    await this.ontologyBuilder.initialize();
    try {
      const bfoAxioms = getBfoIofCoreAxioms();
      const swrlRules = getDefaultEngineeringSwrlRules();
      const store = this.workspaceManager?.unifiedWorkspace?.owl2Store;
      if (store && typeof store.setAxioms === "function") {
        store.setAxioms("bfo-core", bfoAxioms);
        store.setAxioms("engineering-swrl-rules", swrlRules);
      }
      this.reasoner.loadOntology(store?.axioms?.length ? store.axioms : [...bfoAxioms, ...swrlRules]);
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      this.connection.console.warn(`[reasoner] Failed to load BFO baseline axioms: ${message}`);
    }
    this.connection.console.info(`[reasoner] Initialized with ${this.reasoner.getTaxonomy().length} taxonomy nodes.`);
  }

  /**
   * Called incrementally (e.g. after validation) to ingest new axioms
   * and update the taxonomy natively without parsing full OWL2 strings.
   */
  public updateAndReason(workspaceVersions: Map<string, number>, directDelta?: OWL2AxiomDelta) {
    if (this.reasoner.status === "idle") {
      this.reasoner.init();
    }
    const store = this.workspaceManager?.unifiedWorkspace?.owl2Store;
    if (store && this.reasoner.axiomCount === 0 && store.axioms.length > 0) {
      this.reasoner.loadOntology(store.axioms);
    }

    // 1. Determine delta: directDelta from setAxioms, or store.update, or store.lastDelta
    let delta: Readonly<OWL2AxiomDelta> | null | undefined = directDelta;
    if (!delta && store && typeof store.update === "function") {
      delta = store.update(workspaceVersions);
    }
    const storeLastDelta =
      store && "lastDelta" in store ? (store as { lastDelta?: Readonly<OWL2AxiomDelta> }).lastDelta : undefined;
    if (
      !delta &&
      storeLastDelta &&
      storeLastDelta !== this.lastAppliedDelta &&
      (storeLastDelta.assertions.length > 0 || storeLastDelta.retractions.length > 0)
    ) {
      delta = storeLastDelta;
    }

    if (delta && (delta.assertions.length > 0 || delta.retractions.length > 0)) {
      this.lastAppliedDelta = delta;
      const startTime = performance.now();

      // 2. Apply delta incrementally to the reasoner (skip full classify when incremental classification stayed valid)
      this.applyDeltaIncremental(delta);

      const endTime = performance.now();

      // 3. Log or surface consistency results (with SROIQ(D) tableau fallback for expressive DL)
      let consistency = this.reasoner.checkConsistency();
      if (consistency.isConsistent && store?.axioms?.length) {
        const hasExpressiveDl = store.axioms.some(
          (a: { type: string }) =>
            a.type === "QualifiedCardinality" ||
            a.type === "ObjectOneOf" ||
            a.type === "NominalClass" ||
            a.type === "DisjunctiveClass" ||
            a.type === "SubPropertyChainOf",
        );
        if (hasExpressiveDl) {
          const tableau = new Owl2TableauReasoner(
            store.axioms as unknown as ConstructorParameters<typeof Owl2TableauReasoner>[0],
          );
          const tRes = tableau.checkConsistency();
          if (!tRes.consistent) {
            consistency = {
              isConsistent: false,
              explanation: tRes.clashes[0] ?? "Logical contradiction detected by SROIQ(D) tableau reasoner.",
            };
          }
        }
      }
      this.connection.console.info(
        `[reasoner] Updated in ${(endTime - startTime).toFixed(2)}ms. Delta: +${delta.assertions.length} -${delta.retractions.length}. Consistent: ${consistency.isConsistent}`,
      );

      if (!consistency.isConsistent) {
        if (consistency.explanation) {
          this.connection.console.warn(`[reasoner] Contradiction: ${consistency.explanation}`);
        }
        if (consistency.minimalConflictCore && consistency.minimalConflictCore.length > 0) {
          const coreSummary = consistency.minimalConflictCore.map((ax) => JSON.stringify(ax)).join(", ");
          this.connection.console.warn(
            `[reasoner] QuickXplain Minimal Conflict Core (${consistency.minimalConflictCore.length} axioms): ${coreSummary}`,
          );
        }
      }
      return consistency;
    }

    return this.reasoner.checkConsistency();
  }

  /**
   * Projects Digital Thread Hypergraph correspondence links into OWL 2 bridge axioms
   * in the shared ontology store.
   */
  public syncDigitalThreadAxioms(threads: readonly HypergraphThreadBridgeInput[]): OWL2AxiomDelta | undefined {
    const store = this.workspaceManager?.unifiedWorkspace?.owl2Store;
    if (!store || typeof store.setAxioms !== "function") return undefined;
    const bridgeAxioms = projectHypergraphThreadsToAxioms(threads);
    return store.setAxioms("digital-thread-bridge", bridgeAxioms);
  }

  private applyDeltaIncremental(delta: Readonly<OWL2AxiomDelta>): void {
    this.reasoner.applyDelta(delta);
    if (!(this.reasoner as { isClassified?: boolean }).isClassified) {
      this.reasoner.classify();
    }
  }

  /**
   * Validates the materialized ontology graph against closed-world engineering SHACL shapes.
   */
  public validateEngineeringShacl(
    profile: EngineeringShaclProfile = "advisory",
    focusNodes?: ReadonlySet<string>,
  ): readonly SHACLViolation[] {
    if (typeof this.reasoner.validateShacl !== "function") return [];
    if (this.reasoner.status === "idle") return [];
    const validateFn = this.reasoner.validateShacl as (
      shapes: readonly SHACLNodeShape[],
      focusNodes?: ReadonlySet<string>,
    ) => readonly SHACLViolation[];
    const violations = validateFn.call(this.reasoner, getDefaultEngineeringShaclShapes(profile), focusNodes);
    if (focusNodes) {
      return violations.filter((v) => focusNodes.has(v.focusNode));
    }
    return violations;
  }

  /**
   * Synchronizes the workspace OWL 2 ontology store with `OntologyTheoryOracle`
   * (optionally routing through `SemanticTheoryCoordinator` so shared variables
   * participate in Nelson-Oppen equality propagation).
   */
  public syncToTheoryOracle(
    oracle: OntologyTheoryOracle,
    coordinatorSink?: OntologyLiteralSink,
    delta?: OWL2AxiomDelta,
  ): number[] {
    if (
      delta &&
      this.seededOracles.has(oracle) &&
      typeof (oracle as { applyAxiomDelta?: unknown }).applyAxiomDelta === "function"
    ) {
      if (delta.assertions.length === 0 && delta.retractions.length === 0) {
        return [];
      }
      const applyDeltaFn = (
        oracle as unknown as {
          applyAxiomDelta: (
            d: { assertions: readonly OWL2Axiom[]; retractions: readonly OWL2Axiom[] },
            sink?: OntologyLiteralSink,
          ) => { assertedIds: number[]; retractedIds: number[] };
        }
      ).applyAxiomDelta;
      const res = applyDeltaFn.call(oracle, delta, coordinatorSink);
      if (res.retractedIds.length > 0) {
        const retractedSet = new Set(res.retractedIds);
        this.syncedOracleLiteralIds = this.syncedOracleLiteralIds.filter((id) => !retractedSet.has(id));
      }
      if (res.assertedIds.length > 0) {
        this.syncedOracleLiteralIds.push(...res.assertedIds);
      }
      return res.assertedIds;
    }

    if (this.syncedOracleLiteralIds.length > 0) {
      oracle.retractSyncedAxioms(this.syncedOracleLiteralIds, coordinatorSink);
      this.syncedOracleLiteralIds = [];
    }
    const store = this.workspaceManager?.unifiedWorkspace?.owl2Store;
    const axioms = store?.axioms?.length ? store.axioms : getBfoIofCoreAxioms();
    this.syncedOracleLiteralIds = oracle.syncAxioms(axioms, undefined, coordinatorSink);
    this.seededOracles.add(oracle);
    return this.syncedOracleLiteralIds;
  }

  /**
   * Updates the incremental reverse index mapping projected IRIs to source document URIs.
   */
  public updateFileIriIndex(uri: string, iris: Iterable<string>): void {
    const prevIris = this.uriIrisIndex.get(uri);
    if (prevIris) {
      for (const oldIri of prevIris) {
        const uris = this.iriUriIndex.get(oldIri);
        if (uris) {
          uris.delete(uri);
          if (uris.size === 0) {
            this.iriUriIndex.delete(oldIri);
          }
        }
      }
    }

    const nextIris = new Set<string>(iris);
    if (nextIris.size === 0) {
      this.uriIrisIndex.delete(uri);
      return;
    }

    this.uriIrisIndex.set(uri, nextIris);
    for (const iri of nextIris) {
      let uris = this.iriUriIndex.get(iri);
      if (!uris) {
        uris = new Set<string>();
        this.iriUriIndex.set(iri, uris);
      }
      uris.add(uri);
    }
  }

  /**
   * Returns the set of document URIs known to contain the given projected IRI.
   */
  public getUrisForIri(iri: string): ReadonlySet<string> | undefined {
    return this.iriUriIndex.get(iri);
  }

  /**
   * Returns a cached enriched `SymbolIndex` when the document text, language, and symbol count match.
   */
  public getOrEnrichSymbolIndex(
    uri: string,
    fileIdx: SymbolIndex,
    docText: string,
    langId: string,
    enrichFn: (idx: SymbolIndex, text: string, lang: string) => SymbolIndex,
  ): SymbolIndex {
    const fingerprint = computeEnrichmentFingerprint(docText, langId, fileIdx.symbols?.size ?? 0);
    const cached = this.enrichmentCache.get(uri);
    if (cached && cached.fingerprint === fingerprint) {
      return cached.enrichedIndex;
    }
    const enrichedIndex = enrichFn(fileIdx, docText, langId);
    this.enrichmentCache.set(uri, { fingerprint, enrichedIndex });
    return enrichedIndex;
  }

  /**
   * Projects live formal/simulation verification verdicts into the ontology store
   * and applies incremental classification.
   */
  public ingestVerificationVerdicts(verdicts: readonly VerificationVerdictInput[]): OWL2AxiomDelta | undefined {
    const store = this.workspaceManager?.unifiedWorkspace?.owl2Store;
    if (!store || typeof store.setAxioms !== "function") return undefined;
    const axioms = projectVerificationVerdictsToAxioms(verdicts);
    const delta = store.setAxioms("verification-feedback", axioms);
    if (delta && (delta.assertions.length > 0 || delta.retractions.length > 0)) {
      if (this.reasoner.status === "idle") this.reasoner.init();
      this.applyDeltaIncremental(delta);
    }
    return delta;
  }

  /**
   * Queries the materialized verification knowledge graph via `TableauReasoner.queryBgp()`.
   */
  public queryVerificationStatus(query?: VerificationKnowledgeQuery): VerificationKnowledgeRecord[] {
    return queryVerificationKnowledgeGraph(this.reasoner, query);
  }

  /**
   * Increments and returns the reasoning revision for `uri`, cancelling any
   * pending Tier 2 / Tier 3 tasks for superseded revisions.
   */
  public bumpDocumentRevision(uri: string): number {
    return this.scheduler.bumpRevision(uri);
  }

  /**
   * Returns `true` if `rev` is no longer the current reasoning revision for `uri`.
   */
  public isDocumentStale(uri: string, rev: number): boolean {
    return this.scheduler.isStale(uri, rev);
  }

  /**
   * Attaches a background reasoner worker instance or constructs a Web Worker
   * from `workerOrUrl` when running in an environment with `Worker` available.
   */
  public attachBackgroundWorker(workerOrUrl?: ReasonerWorkerLike | string): boolean {
    if (workerOrUrl !== undefined && typeof workerOrUrl !== "string") {
      if (this.ownedWorker && this.ownedWorker !== workerOrUrl) {
        this.ownedWorker.terminate?.();
        this.ownedWorker = null;
      }
      this.workerBridge.setWorker(workerOrUrl);
      return true;
    }

    if (typeof Worker === "undefined") {
      return false;
    }

    const url = workerOrUrl ?? "./reasonerWorkerEntry.js";
    try {
      const worker = new Worker(url) as unknown as ReasonerWorkerLike;
      if (this.ownedWorker) {
        this.ownedWorker.terminate?.();
      }
      this.ownedWorker = worker;
      this.workerBridge.setWorker(worker);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Attaches a persistence adapter for warm-start ontology snapshots.
   */
  public attachSnapshotStorage(storage: SnapshotStorageAdapterLike, snapshotKey = "workspace"): void {
    this.snapshotStorage = storage;
    this.snapshotKey = snapshotKey;
  }

  /**
   * Attempts to restore the reasoner state from a persisted warm-start snapshot
   * if one exists for the configured key and its `workspaceHash` matches.
   */
  public async tryRestoreWarmStartSnapshot(workspaceHash: string): Promise<boolean> {
    if (!this.snapshotStorage) {
      return false;
    }
    try {
      const bytes = await this.snapshotStorage.read(this.snapshotKey);
      if (!bytes || bytes.byteLength === 0) {
        return false;
      }
      const snapshot = deserializeWarmStartSnapshot(bytes);
      if (snapshot.header.workspaceHash !== workspaceHash) {
        return false;
      }
      if (this.reasoner.status === "idle") {
        this.reasoner.init();
      }
      const result = restoreFromWarmStartSnapshot(this.reasoner, bytes);
      return result.restored;
    } catch {
      return false;
    }
  }

  /**
   * Schedules a debounced warm-start snapshot serialization and write to the
   * attached `SnapshotStorageAdapterLike`.
   */
  public scheduleWarmStartSnapshotSave(workspaceHash: string, delayMs = 750): void {
    if (!this.snapshotStorage) {
      return;
    }
    if (this.snapshotSaveTimer !== null) {
      clearTimeout(this.snapshotSaveTimer);
      this.snapshotSaveTimer = null;
    }
    const clampedDelay = Math.max(0, delayMs);
    this.snapshotSaveTimer = setTimeout(() => {
      this.snapshotSaveTimer = null;
      const storage = this.snapshotStorage;
      if (!storage) {
        return;
      }
      try {
        const store = this.workspaceManager?.unifiedWorkspace?.owl2Store;
        const axioms = store?.axioms ?? [];
        const bytes = createWarmStartSnapshot(this.reasoner, axioms, workspaceHash);
        void storage.write(this.snapshotKey, bytes).catch(() => {
          // Non-fatal snapshot persistence error
        });
      } catch {
        // Non-fatal snapshot serialization error
      }
    }, clampedDelay);
  }

  /**
   * Disposes scheduled reasoning timers, abort controllers, snapshot timers, and worker bridge state.
   */
  public dispose(): void {
    if (this.snapshotSaveTimer !== null) {
      clearTimeout(this.snapshotSaveTimer);
      this.snapshotSaveTimer = null;
    }
    this.workerBridge.dispose();
    if (this.ownedWorker) {
      this.ownedWorker.terminate?.();
      this.ownedWorker = null;
    }
    this.scheduler.dispose();
  }
}
