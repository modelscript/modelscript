// SPDX-License-Identifier: AGPL-3.0-or-later

import { ChunkedUint32Array, createChunkedUint32Array } from "../core/array";
import { UnmanagedMap64, createMap64 } from "../core/hashmap";
import { atomicChunkAlloc } from "../arena";
import { RoaringBitmap, createRoaringBitmap } from "../core/roaring";
import { FrontCodedDictionary } from "../core/trie";
import {
  AXIOM_CLASS_ASSERT,
  AXIOM_OBJECT_SOME_VALUES_FROM,
  AXIOM_OBJ_PROP_ASSERT,
  AXIOM_SAME_INDIVIDUAL,
  AXIOM_STRIDE,
  AXIOM_SUBCLASS_OF,
} from "./ontology_constants";
import { AxiomAccessor } from "./axiom_accessor";
import { EntityDictionary } from "./entity_dictionary";

/**
 * Core linear-memory layout and primitive indexing/union-find operations for `OntologyStore`.
 */
@unmanaged
export class OntologyStoreState {
  /** Flat struct-of-arrays table storing 6-word (`AXIOM_STRIDE`) axiom records. */
  axiomTable: ChunkedUint32Array;
  /** Next available 1-based axiom ID (`axiomCount - 1` total records). */
  axiomCount: u32;
  /** Number of currently active (non-retracted) axiom records in the store. */
  activeAxiomCount: u32;

  // 64-Bit Entity Identification & Symbol Dictionary
  /** Bidirectional 64-bit hash to dense 32-bit `EntityId` dictionary. */
  entities: EntityDictionary;

  // Inverted Indices for O(1) / O(K) SPARQL-DL Pattern Matching
  /** Head axiom ID pointer per subject entity/hash for the SPO index chain. */
  spoHead: UnmanagedMap64; // maps subjectHash -> head axiomId
  /** Head axiom ID pointer per predicate entity/hash for the POS index chain. */
  posHead: UnmanagedMap64; // maps predicateHash -> head axiomId
  /** Head axiom ID pointer per object entity/hash for the OSP index chain. */
  ospHead: UnmanagedMap64; // maps objectHash -> head axiomId

  /** Intrusive next-axiom linked list for the SPO index. */
  nextSpo: ChunkedUint32Array;
  /** Intrusive next-axiom linked list for the POS index. */
  nextPos: ChunkedUint32Array;
  /** Intrusive next-axiom linked list for the OSP index. */
  nextOsp: ChunkedUint32Array;

  // DRed (Delete/Rederive) Incremental Maintenance & Active Status
  /** Per-axiom active status flag (`1` = active, `0` = retracted). */
  axiomActive: ChunkedUint32Array; // 1 = active, 0 = retracted/over-deleted
  /** Number of independent derivation paths supporting each inferred axiom. */
  derivationCount: ChunkedUint32Array; // count of deriving proof paths for inferred axioms

  // ELF Individual Equivalence (Union-Find)
  /** Disjoint-set parent map for `SameIndividual` / functional property unification. */
  individualParent: UnmanagedMap64; // maps individualHash -> parentHash

  // O(1) Interval/Topological DAG Indexing
  /** Pre-order entry timestamp per class in the interval-labeled taxonomy tree. */
  intervalLeft: UnmanagedMap64;  // maps classHash -> left interval
  /** Post-order exit timestamp per class in the interval-labeled taxonomy tree. */
  intervalRight: UnmanagedMap64; // maps classHash -> right interval
  /** Whether the `[intervalLeft, intervalRight]` index is currently valid. */
  hasIntervalIndex: boolean;
  /** Reusable BFS queue for reachability and subsumption searches. */
  bfsQueue: ChunkedUint32Array;
  /** Scratch buffer of distinct class hashes collected during interval indexing. */
  distinctClasses: ChunkedUint32Array;
  /** Reusable scratch buffers to avoid linear-memory leaks on repeated queries/retractions. */
  scratchA: ChunkedUint32Array;
  scratchB: ChunkedUint32Array;
  scratchC: ChunkedUint32Array;
  scratchD: ChunkedUint32Array;
  /** Reusable O(1) visited set for BFS / interval indexing to avoid O(V^2) linear scans. */
  visitedMap: UnmanagedMap64;
  /** Optional duplicate-triple suppression flag (default false for raw bulk ingestion parity). */
  dedupEnabled: bool;

  // HDT-Style Compact Front-Coded String / IRI Dictionary
  /** Front-coded dictionary for compressed in-WASM IRI string storage. */
  iriDict: FrontCodedDictionary;

  // HDT-Style Inverted Roaring Bitmaps for Fast SIMD Relational Joins
  /** Map from subject entity/hash to its `RoaringBitmap` of axiom IDs. */
  spoBitmaps: UnmanagedMap64; // maps subjectHash -> RoaringBitmap ptr
  /** Map from predicate entity/hash to its `RoaringBitmap` of axiom IDs. */
  posBitmaps: UnmanagedMap64; // maps predicateHash -> RoaringBitmap ptr
  /** Map from object entity/hash to its `RoaringBitmap` of axiom IDs. */
  ospBitmaps: UnmanagedMap64; // maps objectHash -> RoaringBitmap ptr

  /** Scratch RoaringBitmap for pairwise intersection joins. */
  tempJoinBitmap: RoaringBitmap;
  /** Secondary scratch RoaringBitmap for 3-way intersection joins. */
  tempJoinBitmap2: RoaringBitmap;
  /** Scratch buffer holding materialized axiom IDs after bitmap intersection. */
  tempAxiomIdBuf: ChunkedUint32Array;

  /** Allocates and initializes all tables, index chains, bitmaps, and dictionaries. */
  init(initialCapacity: u32 = 1024): void {
    this.axiomTable = createChunkedUint32Array(initialCapacity * AXIOM_STRIDE);
    this.axiomCount = 1; // 1-indexed (0 reserved for null)
    this.activeAxiomCount = 0;

    let entPtr = atomicChunkAlloc(32);
    this.entities = changetype<EntityDictionary>(entPtr);
    this.entities.init(initialCapacity);

    this.spoHead = changetype<UnmanagedMap64>(createMap64());
    this.posHead = changetype<UnmanagedMap64>(createMap64());
    this.ospHead = changetype<UnmanagedMap64>(createMap64());

    this.nextSpo = createChunkedUint32Array(initialCapacity);
    this.nextPos = createChunkedUint32Array(initialCapacity);
    this.nextOsp = createChunkedUint32Array(initialCapacity);

    this.axiomActive = createChunkedUint32Array(initialCapacity);
    this.derivationCount = createChunkedUint32Array(initialCapacity);
    this.individualParent = changetype<UnmanagedMap64>(createMap64());

    this.intervalLeft = changetype<UnmanagedMap64>(createMap64());
    this.intervalRight = changetype<UnmanagedMap64>(createMap64());
    this.hasIntervalIndex = false;

    this.bfsQueue = createChunkedUint32Array(256);
    this.distinctClasses = createChunkedUint32Array(256);
    this.scratchA = createChunkedUint32Array(64);
    this.scratchB = createChunkedUint32Array(64);
    this.scratchC = createChunkedUint32Array(64);
    this.scratchD = createChunkedUint32Array(64);
    this.visitedMap = changetype<UnmanagedMap64>(createMap64());

    let dictPtr = atomicChunkAlloc(offsetof<FrontCodedDictionary>());
    this.iriDict = changetype<FrontCodedDictionary>(dictPtr);
    this.iriDict.init(initialCapacity);

    this.spoBitmaps = changetype<UnmanagedMap64>(createMap64());
    this.posBitmaps = changetype<UnmanagedMap64>(createMap64());
    this.ospBitmaps = changetype<UnmanagedMap64>(createMap64());

    this.tempJoinBitmap = createRoaringBitmap();
    this.tempJoinBitmap2 = createRoaringBitmap();
    this.tempAxiomIdBuf = createChunkedUint32Array(256);
    this.dedupEnabled = false;
  }

  /** Returns the existing active axiomId matching `(axiomType, s, p, o)`, or `0` if none exists. */
  findExactActiveAxiom(axiomType: u32, subjectHash: u32, predicateHash: u32, objectHash: u32): u32 {
    if (subjectHash != 0) {
      let curr = this.spoHead.get(subjectHash as u64) as u32;
      while (curr != 0) {
        if (this.axiomActive.get(curr) != 0) {
          let ax = AxiomAccessor.at(this.axiomTable, curr);
          if (ax.axiomType == (axiomType as u16) && ax.predicate == predicateHash && ax.object == objectHash) {
            return curr;
          }
        }
        curr = this.nextSpo.get(curr);
      }
    }
    return 0;
  }

  /** Retrieves or lazily creates a `RoaringBitmap` in `map` for `key`. */
  @inline
  getOrCreateRoaring(map: UnmanagedMap64, key: u64): RoaringBitmap {
    if (map.has(key)) {
      return changetype<RoaringBitmap>(map.get(key) as usize);
    }
    let bm = createRoaringBitmap();
    map.set(key, changetype<usize>(bm) as u32);
    return bm;
  }

  /** Looks up the `RoaringBitmap` in `map` for `key`, or returns null (`0`) if absent. */
  @inline
  getRoaring(map: UnmanagedMap64, key: u64): RoaringBitmap {
    if (map.has(key)) {
      return changetype<RoaringBitmap>(map.get(key) as usize);
    }
    return changetype<RoaringBitmap>(0);
  }

  /**
   * Interns 64-bit split hashes for subject, predicate, and object into dense entity IDs
   * and inserts the resulting axiom into the store.
   */
  addAxiom64(
    axiomType: u32,
    sourceLangId: u32,
    sLo: u32, sHi: u32,
    pLo: u32, pHi: u32,
    oLo: u32, oHi: u32,
    flags: u32 = 0,
    extra: u32 = 0
  ): u32 {
    let sId = this.entities.getOrCreateSplit(sLo, sHi);
    let pId = this.entities.getOrCreateSplit(pLo, pHi);
    let oId = this.entities.getOrCreateSplit(oLo, oHi);
    return this.addAxiom(axiomType, sourceLangId, sId, pId, oId, flags, extra);
  }

  /**
   * Adds an OWL 2 axiom into the indexed knowledge store.
   * Updates SPO, POS, and OSP index chains for fast relational queries.
   */
  addAxiom(axiomType: u32, sourceLangId: u32, subjectHash: u32, predicateHash: u32, objectHash: u32, flags: u32 = 0, extra: u32 = 0): u32 {
    if (this.dedupEnabled && subjectHash != 0) {
      let existing = this.findExactActiveAxiom(axiomType, subjectHash, predicateHash, objectHash);
      if (existing != 0) {
        return existing;
      }
    }
    let id = this.axiomCount++;
    let ax = AxiomAccessor.at(this.axiomTable, id);
    ax.setTypeAndLang(axiomType, sourceLangId);
    ax.subject = subjectHash;
    ax.predicate = predicateHash;
    ax.object = objectHash;
    ax.flags = flags;
    ax.extra = extra;

    // 1. Link SPO Index (Subject -> Axiom)
    if (subjectHash != 0) {
      let prevSpo = this.spoHead.get(subjectHash as u64) as u32;
      this.nextSpo.set(id, prevSpo);
      this.spoHead.set(subjectHash as u64, id);
      this.getOrCreateRoaring(this.spoBitmaps, subjectHash as u64).add(id);
    } else {
      this.nextSpo.set(id, 0);
    }

    // 2. Link POS Index (Predicate -> Axiom)
    if (predicateHash != 0) {
      let prevPos = this.posHead.get(predicateHash as u64) as u32;
      this.nextPos.set(id, prevPos);
      this.posHead.set(predicateHash as u64, id);
      this.getOrCreateRoaring(this.posBitmaps, predicateHash as u64).add(id);
    } else {
      this.nextPos.set(id, 0);
    }

    // 3. Link OSP Index (Object -> Axiom)
    if (objectHash != 0) {
      let prevOsp = this.ospHead.get(objectHash as u64) as u32;
      this.nextOsp.set(id, prevOsp);
      this.ospHead.set(objectHash as u64, id);
      this.getOrCreateRoaring(this.ospBitmaps, objectHash as u64).add(id);
    } else {
      this.nextOsp.set(id, 0);
    }

    this.axiomActive.set(id, 1);
    this.activeAxiomCount++;
    this.derivationCount.set(id, flags == 1 ? 1 : 0);
    this.hasIntervalIndex = false;

    return id;
  }

  /** Finds the canonical equivalence-class representative for `indHash` with path compression. */
  findIndRoot(indHash: u32): u32 {
    if (indHash == 0) return 0;
    if (!this.individualParent.has(indHash as u64)) {
      this.individualParent.set(indHash as u64, indHash as u32);
      return indHash;
    }
    let p = this.individualParent.get(indHash as u64) as u32;
    if (p == indHash) return indHash;

    let root = this.findIndRoot(p);
    this.individualParent.set(indHash as u64, root as u32); // Path compression
    return root;
  }

  /** Merges the equivalence classes of individuals `indA` and `indB`. */
  unionInds(indA: u32, indB: u32): u32 {
    let rootA = this.findIndRoot(indA);
    let rootB = this.findIndRoot(indB);
    if (rootA != rootB) {
      this.individualParent.set(rootA as u64, rootB as u32);
      return rootB;
    }
    return rootA;
  }

  /** Returns `true` if `indA` and `indB` belong to the same `SameIndividual` equivalence class. */
  areSameIndividual(indA: u32, indB: u32): boolean {
    if (indA == 0 || indB == 0) return false;
    if (indA == indB) return true;
    return this.findIndRoot(indA) == this.findIndRoot(indB);
  }

  /** Copies asserted and inferred `ClassAssertion` types between two unified individuals. */
  propagateEquivalentIndividualTypes(ind1: u32, ind2: u32): void {
    let types1 = this.scratchB;
    let types2 = this.scratchC;
    types1.clear();
    types2.clear();

    for (let i: u32 = 1; i < this.axiomCount; i++) {
      if (this.axiomActive.get(i) == 0) continue;
      let bIdx = i * AXIOM_STRIDE;
      let aType = (this.axiomTable.get(bIdx + 0) & 0xffff) as u16;

      if (aType == AXIOM_CLASS_ASSERT) {
        let ind = this.axiomTable.get(bIdx + 1);
        let cls = this.axiomTable.get(bIdx + 3);
        if (ind == ind1) types1.push(cls);
        if (ind == ind2) types2.push(cls);
      }
    }

    for (let i: u32 = 0; i < types1.length; i++) {
      let c = types1.get(i);
      let found = false;
      for (let j: u32 = 0; j < types2.length; j++) {
        if (types2.get(j) == c) { found = true; break; }
      }
      if (!found) {
        this.addAxiom(AXIOM_CLASS_ASSERT, 0, ind2, 0, c, 1);
      }
    }

    for (let i: u32 = 0; i < types2.length; i++) {
      let c = types2.get(i);
      let found = false;
      for (let j: u32 = 0; j < types1.length; j++) {
        if (types1.get(j) == c) { found = true; break; }
      }
      if (!found) {
        this.addAxiom(AXIOM_CLASS_ASSERT, 0, ind1, 0, c, 1);
      }
    }
  }

  /** Returns `true` if a direct `SubClassOf(sub, sup)` axiom is currently active in the SPO index. */
  hasDirectSubclass(sub: u32, sup: u32): boolean {
    let axId = this.spoHead.get(sub as u64) as u32;
    while (axId != 0) {
      if (this.axiomActive.get(axId) != 0) {
        let bIdx = axId * AXIOM_STRIDE;
        let aType = (this.axiomTable.get(bIdx + 0) & 0xffff) as u16;
        let tgt = this.axiomTable.get(bIdx + 3);
        if (aType == AXIOM_SUBCLASS_OF && tgt == sup) return true;
      }
      axId = this.nextSpo.get(axId);
    }
    return false;
  }

  /** Returns `true` if an existential restriction `c ⊑ ∃r.d` is currently active in the SPO index. */
  hasExistential(c: u32, r: u32, d: u32): boolean {
    let axId = this.spoHead.get(c as u64) as u32;
    while (axId != 0) {
      if (this.axiomActive.get(axId) != 0) {
        let bIdx = axId * AXIOM_STRIDE;
        let aType = (this.axiomTable.get(bIdx + 0) & 0xffff) as u16;
        let rAx = this.axiomTable.get(bIdx + 2);
        let dAx = this.axiomTable.get(bIdx + 3);
        if (aType == AXIOM_OBJECT_SOME_VALUES_FROM && rAx == r && dAx == d) return true;
      }
      axId = this.nextSpo.get(axId);
    }
    return false;
  }

  /** Returns `true` if an `ObjectPropertyAssertion(prop, subj, obj)` is currently active. */
  hasObjectPropertyAssertion(subj: u32, prop: u32, obj: u32): boolean {
    let axId = this.spoHead.get(subj as u64) as u32;
    while (axId != 0) {
      if (this.axiomActive.get(axId) != 0) {
        let bIdx = axId * AXIOM_STRIDE;
        let aType = (this.axiomTable.get(bIdx + 0) & 0xffff) as u16;
        let p = this.axiomTable.get(bIdx + 2);
        let o = this.axiomTable.get(bIdx + 3);
        if (aType == AXIOM_OBJ_PROP_ASSERT && p == prop && o == obj) return true;
      }
      axId = this.nextSpo.get(axId);
    }
    return false;
  }

  /** Returns `true` if a direct `ClassAssertion(cls, ind)` is currently active. */
  hasDirectClassAssertion(ind: u32, cls: u32): boolean {
    let axId = this.spoHead.get(ind as u64) as u32;
    while (axId != 0) {
      if (this.axiomActive.get(axId) != 0) {
        let bIdx = axId * AXIOM_STRIDE;
        let aType = (this.axiomTable.get(bIdx + 0) & 0xffff) as u16;
        let c = this.axiomTable.get(bIdx + 3);
        if (aType == AXIOM_CLASS_ASSERT && c == cls) return true;
      }
      axId = this.nextSpo.get(axId);
    }
    return false;
  }

  /** Resets all axiom tables, inverted indices, bitmaps, and dictionaries in the store. */
  clear(): void {
    if (changetype<usize>(this.entities) != 0) {
      this.entities.clear();
    }
    if (changetype<usize>(this.iriDict) != 0) {
      this.iriDict.clear();
    }
    this.axiomTable.clear();
    this.axiomCount = 1;
    this.activeAxiomCount = 0;
    this.spoHead.clear();
    this.posHead.clear();
    this.ospHead.clear();
    this.nextSpo.clear();
    this.nextPos.clear();
    this.nextOsp.clear();
    this.spoBitmaps.clear();
    this.posBitmaps.clear();
    this.ospBitmaps.clear();
    this.tempJoinBitmap.clear();
    this.tempJoinBitmap2.clear();
    this.tempAxiomIdBuf.clear();
    this.axiomActive.clear();
    this.derivationCount.clear();
    this.individualParent.clear();
    this.intervalLeft.clear();
    this.intervalRight.clear();
    this.hasIntervalIndex = false;
    this.bfsQueue.clear();
    this.distinctClasses.clear();
    this.scratchA.clear();
    this.scratchB.clear();
    this.scratchC.clear();
    this.scratchD.clear();
    this.visitedMap.clear();
  }
}
