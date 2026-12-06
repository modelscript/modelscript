// SPDX-License-Identifier: AGPL-3.0-or-later

import { createChunkedUint32Array } from "../core/array";
import { UnmanagedMap64 } from "../core/hashmap";
import { AXIOM_STRIDE } from "./ontology_constants";
import { clearFactSupportCounts, getFactSupportCount, recordFactSupport } from "./ontology_dred";
import {
  ensureOntologyStore,
  flushQueryBufferToFlat,
  t_ontologyQueryBuffer,
  t_ontologyQueryFlatPtr,
  t_ontologyStore,
} from "./ontology_state";
import { ensureTableauEngine, t_tableauEngine } from "./ontology_tableau";

/** C-ABI export: Enables (`1`) or disables (`0`) duplicate-triple suppression in `ontology_addAxiom`. */
export function ontology_setDedup(enabled: u32): void {
  ensureOntologyStore();
  t_ontologyStore.dedupEnabled = enabled != 0;
}

/** C-ABI export: Inserts a 32-bit hashed OWL 2 axiom into the global ontology store. */
export function ontology_addAxiom(
  axiomType: u32,
  sourceLangId: u32,
  subjectHash: u32,
  predicateHash: u32,
  objectHash: u32,
  flags: u32,
  extra: u32
): u32 {
  ensureOntologyStore();
  return t_ontologyStore.addAxiom(axiomType, sourceLangId, subjectHash, predicateHash, objectHash, flags, extra);
}

/** C-ABI export: Returns `1` if `subClassHash ⊑ superClassHash` holds in the ontology store, or `0` otherwise. */
export function ontology_isSubClassOf(subClassHash: u32, superClassHash: u32): u32 {
  ensureOntologyStore();
  if (t_ontologyStore.isSubClassOf(subClassHash, superClassHash)) return 1;
  return 0;
}

/** C-ABI export: Computes the justification axiom chain for `subClassHash ⊑ superClassHash` into the query buffer. */
export function ontology_explainSubsumption(subClassHash: u32, superClassHash: u32): u32 {
  ensureOntologyStore();
  t_ontologyQueryBuffer.clear();
  let count = t_ontologyStore.explainSubsumption(subClassHash, superClassHash, t_ontologyQueryBuffer);
  flushQueryBufferToFlat(count * AXIOM_STRIDE);
  return count;
}

/** C-ABI export: Checks ontology consistency and writes conflicting axiom records into the query buffer. */
export function ontology_checkConsistency(): u32 {
  ensureOntologyStore();
  t_ontologyQueryBuffer.clear();
  let count = t_ontologyStore.checkConsistency(t_ontologyQueryBuffer);
  flushQueryBufferToFlat(count * AXIOM_STRIDE);
  return count;
}

/** C-ABI export: Classifies `individualHash` and writes direct and transitive class hashes into the query buffer. */
export function ontology_classifyIndividual(individualHash: u32): u32 {
  ensureOntologyStore();
  t_ontologyQueryBuffer.clear();
  let wordCount = t_ontologyStore.classifyIndividual(individualHash, t_ontologyQueryBuffer);
  flushQueryBufferToFlat(wordCount);
  return wordCount;
}

/** C-ABI export: Returns `1` if `class1Hash` and `class2Hash` are disjoint, or `0` otherwise. */
export function ontology_areDisjoint(class1Hash: u32, class2Hash: u32): u32 {
  ensureOntologyStore();
  if (t_ontologyStore.areDisjoint(class1Hash, class2Hash)) return 1;
  return 0;
}

/** C-ABI export: Returns `1` if `individualHash` is an instance of `classHash`, or `0` otherwise. */
export function ontology_isInstanceOf(individualHash: u32, classHash: u32): u32 {
  ensureOntologyStore();
  if (t_ontologyStore.isInstanceOf(individualHash, classHash)) return 1;
  return 0;
}

/** C-ABI export: Computes reachable individuals from `sourceHash` along `propertyHash` into the query buffer. */
export function ontology_getTransitiveClosure(propertyHash: u32, sourceHash: u32): u32 {
  ensureOntologyStore();
  t_ontologyQueryBuffer.clear();
  let count = t_ontologyStore.getTransitiveClosure(propertyHash, sourceHash, t_ontologyQueryBuffer);
  flushQueryBufferToFlat(count);
  return count;
}

/** C-ABI export: Computes reachable individuals and traversal edges from `sourceHash` along `propertyHash`. */
export function ontology_getTransitiveClosureWithPath(propertyHash: u32, sourceHash: u32): u32 {
  ensureOntologyStore();
  t_ontologyQueryBuffer.clear();
  let count = t_ontologyStore.getTransitiveClosureWithPath(propertyHash, sourceHash, t_ontologyQueryBuffer);
  flushQueryBufferToFlat(t_ontologyQueryBuffer.length);
  return count;
}

/** C-ABI export: Serializes the full class taxonomy into the query buffer and returns the class count. */
export function ontology_getTaxonomy(): u32 {
  ensureOntologyStore();
  t_ontologyQueryBuffer.clear();
  let classCount = t_ontologyStore.getTaxonomy(t_ontologyQueryBuffer);
  flushQueryBufferToFlat(t_ontologyQueryBuffer.length);
  return classCount;
}

/** C-ABI export: Matches axioms against `(subjectPattern, predicatePattern, objectPattern)` using SPO/POS/OSP chains. */
export function ontology_queryTriples(subjectPattern: u32, predicatePattern: u32, objectPattern: u32): u32 {
  ensureOntologyStore();
  t_ontologyQueryBuffer.clear();
  let count = t_ontologyStore.queryTriples(subjectPattern, predicatePattern, objectPattern, t_ontologyQueryBuffer);
  flushQueryBufferToFlat(count * AXIOM_STRIDE);
  return count;
}

/** C-ABI export: Returns the total number of axiom records allocated in the store. */
export function ontology_getAxiomCount(): u32 {
  if (changetype<usize>(t_ontologyStore) == 0) return 0;
  return t_ontologyStore.axiomCount - 1;
}

/** C-ABI export: Clears all axioms, indices, and dictionaries from the global ontology store. */
export function ontology_clear(): void {
  clearFactSupportCounts();
  if (changetype<usize>(t_ontologyStore) != 0) {
    t_ontologyStore.clear();
  }
}

/** C-ABI export: Returns the linear memory byte pointer to the flat query result buffer. */
export function ontology_getQueryBuffer(): usize {
  return t_ontologyQueryFlatPtr;
}

/** C-ABI export: Recomputes the O(1) Euler-interval dominance index for class subsumption. */
export function ontology_computeIntervalIndex(): void {
  ensureOntologyStore();
  t_ontologyStore.computeIntervalIndex();
}

/** C-ABI export: Evaluates a SPARQL 1.1 property path expression from `sourceHash` into the query buffer. */
export function ontology_evaluatePropertyPath(propertyHash: u32, pathOp: u32, stepPropertyHash2: u32, sourceHash: u32): u32 {
  ensureOntologyStore();
  t_ontologyQueryBuffer.clear();
  let count = t_ontologyStore.evaluatePropertyPath(propertyHash, pathOp, stepPropertyHash2, sourceHash, t_ontologyQueryBuffer);
  flushQueryBufferToFlat(t_ontologyQueryBuffer.length);
  return count;
}

/** C-ABI export: Runs polynomial EL++ consequence-based saturation rules (`CR1`-`CR4`). */
export function ontology_saturateELRules(): u32 {
  ensureOntologyStore();
  return t_ontologyStore.saturateELRules();
}

/** C-ABI export: Retracts `axiomId` using DRed (Delete/Rederive) incremental maintenance. */
export function ontology_retractAxiom(axiomId: u32): u32 {
  ensureOntologyStore();
  return t_ontologyStore.retractAxiom(axiomId);
}

/** C-ABI export: Applies a batch delta of axiom additions and retractions from linear memory pointers. */
export function ontology_applyDelta(
  addCount: u32,
  addPtr: usize,
  retractCount: u32,
  retractPtr: usize
): u32 {
  ensureOntologyStore();

  let addArr = t_ontologyStore.scratchC;
  addArr.clear();
  let addWords = addCount * AXIOM_STRIDE;
  for (let i: u32 = 0; i < addWords; i++) {
    addArr.push(load<u32>(addPtr + ((i as usize) << 2)));
  }

  let retArr = t_ontologyStore.scratchD;
  retArr.clear();
  let retWords = retractCount * AXIOM_STRIDE;
  for (let i: u32 = 0; i < retWords; i++) {
    retArr.push(load<u32>(retractPtr + ((i as usize) << 2)));
  }

  return t_ontologyStore.applyDelta(addCount, addArr, retractCount, retArr);
}

/** C-ABI export: Runs consequence-based saturation for `FunctionalObjectProperty` unification. */
export function ontology_saturateFunctional(): u32 {
  ensureOntologyStore();
  return t_ontologyStore.saturateFunctionalProperties();
}

/** C-ABI export: Isolates a single Minimal Unsatisfiable Subset (MUS) via QuickXplain into the query buffer. */
export function ontology_quickXplain(): u32 {
  ensureOntologyStore();
  t_ontologyQueryBuffer.clear();

  let bg = createChunkedUint32Array(0);
  let delta = createChunkedUint32Array(t_ontologyStore.axiomCount);
  for (let i: u32 = 1; i < t_ontologyStore.axiomCount; i++) {
    if (t_ontologyStore.axiomActive.get(i) != 0) delta.push(i);
  }

  let mus = createChunkedUint32Array(16);
  t_ontologyStore.quickXplain(bg, delta, mus);

  let count = mus.length;
  t_ontologyQueryBuffer.push(count);
  for (let i: u32 = 0; i < count; i++) {
    let axId = mus.get(i);
    let bIdx = axId * AXIOM_STRIDE;
    for (let w: u32 = 0; w < AXIOM_STRIDE; w++) {
      t_ontologyQueryBuffer.push(t_ontologyStore.axiomTable.get(bIdx + w));
    }
  }

  flushQueryBufferToFlat(t_ontologyQueryBuffer.length);
  return count;
}

/** C-ABI export: Enumerates up to `maxCores` Minimal Unsatisfiable Subsets (All-MUS) via Reiter's HST. */
export function ontology_allMus(maxCores: u32 = 16): u32 {
  ensureOntologyStore();
  t_ontologyQueryBuffer.clear();

  let totalCores = t_ontologyStore.allMusHST(t_ontologyQueryBuffer, maxCores);
  flushQueryBufferToFlat(t_ontologyQueryBuffer.length);
  return totalCores;
}

/** C-ABI export: Runs the full hybrid interleaved saturation fixpoint loop in WASM memory. */
export function ontology_runHybridFixpoint(): u32 {
  ensureOntologyStore();
  return t_ontologyStore.runHybridInterleavedFixpoint();
}

/** C-ABI export: Validates asymmetric, irreflexive, and disjoint-property constraints into the query buffer. */
export function ontology_validateAdvancedConstraints(): u32 {
  ensureOntologyStore();
  t_ontologyQueryBuffer.clear();
  let count = t_ontologyStore.validateAdvancedConstraints(t_ontologyQueryBuffer);
  flushQueryBufferToFlat(t_ontologyQueryBuffer.length);
  return count;
}

/** C-ABI export: Checks `subClass ⊑ supClass` using the Tier 2 backtrackable `TableauEngine`. */
export function ontology_runTableauSubsumption(subClass: u32, supClass: u32): u32 {
  ensureOntologyStore();
  ensureTableauEngine();
  let holds = t_tableauEngine.solveSubsumption(t_ontologyStore, subClass, supClass);
  return holds ? 1 : 0;
}

/** C-ABI export: Interns 64-bit entity hashes (split into low/high 32-bit words) and adds an axiom. */
export function ontology_addAxiom64(
  axiomType: u32,
  sourceLangId: u32,
  sLo: u32, sHi: u32,
  pLo: u32, pHi: u32,
  oLo: u32, oHi: u32,
  flags: u32,
  extra: u32
): u32 {
  ensureOntologyStore();
  return t_ontologyStore.addAxiom64(axiomType, sourceLangId, sLo, sHi, pLo, pHi, oLo, oHi, flags, extra);
}

/** C-ABI export: Interns or looks up a 64-bit hash (split into `hashLo`/`hashHi`) and returns its dense `EntityId`. */
export function ontology_getOrCreateEntity(hashLo: u32, hashHi: u32): u32 {
  ensureOntologyStore();
  return t_ontologyStore.entities.getOrCreateSplit(hashLo, hashHi);
}

/** C-ABI export: Returns the low 32 bits of the 64-bit hash for `entityId`. */
export function ontology_getEntityHashLo(entityId: u32): u32 {
  ensureOntologyStore();
  return t_ontologyStore.entities.getHashLo(entityId);
}

/** C-ABI export: Returns the high 32 bits of the 64-bit hash for `entityId`. */
export function ontology_getEntityHashHi(entityId: u32): u32 {
  ensureOntologyStore();
  return t_ontologyStore.entities.getHashHi(entityId);
}

/** C-ABI export: Returns the total number of unique entities interned in the dictionary. */
export function ontology_getEntityCount(): u32 {
  if (changetype<usize>(t_ontologyStore) == 0) return 0;
  return t_ontologyStore.entities.entityCount;
}

/** C-ABI export: Returns the linear memory pointer to the `axiomTable` chunk directory. */
export function ontology_getAxiomTablePtr(): usize {
  ensureOntologyStore();
  return t_ontologyStore.axiomTable.directory;
}

/** C-ABI export: Interns a UTF-8 string into the front-coded IRI dictionary and returns its string ID. */
export function ontology_internString(strPtr: usize, strLen: u32, hashLo: u32, hashHi: u32): u32 {
  ensureOntologyStore();
  let hash64 = (hashLo as u64) | ((hashHi as u64) << 32);
  return t_ontologyStore.iriDict.addString(strPtr, strLen, hash64);
}

/** C-ABI export: Decompresses string `id` from the front-coded dictionary into `outPtr` and returns its byte length. */
export function ontology_extractString(id: u32, outPtr: usize): u32 {
  ensureOntologyStore();
  return t_ontologyStore.iriDict.extractString(id, outPtr);
}

/** C-ABI export: Decompresses up to `maxLen` bytes of string `id` into `outPtr` and returns the bytes written. */
export function ontology_extractStringBounded(id: u32, outPtr: usize, maxLen: u32): u32 {
  ensureOntologyStore();
  return t_ontologyStore.iriDict.extractString(id, outPtr, maxLen);
}

/** C-ABI export: Returns the uncompressed byte length of interned string `id`. */
export function ontology_getStringLen(id: u32): u32 {
  if (changetype<usize>(t_ontologyStore) == 0) return 0;
  return t_ontologyStore.iriDict.getStringLen(id);
}

/** C-ABI export: Returns the front-coding compression ratio (`compressedBytes / rawBytes`). */
export function ontology_getStringCompressionRatio(): f32 {
  if (changetype<usize>(t_ontologyStore) == 0) return 1.0;
  return t_ontologyStore.iriDict.getCompressionRatio();
}

/** C-ABI export: Returns the total number of strings stored in the front-coded dictionary. */
export function ontology_getStringCount(): u32 {
  if (changetype<usize>(t_ontologyStore) == 0) return 0;
  return t_ontologyStore.iriDict.stringCount;
}

/** C-ABI export: Returns the total uncompressed byte count of all interned strings. */
export function ontology_getRawStringBytes(): u32 {
  if (changetype<usize>(t_ontologyStore) == 0) return 0;
  return t_ontologyStore.iriDict.totalRawBytes;
}

/** C-ABI export: Returns the total compressed byte count occupied by the front-coded dictionary. */
export function ontology_getCompressedStringBytes(): u32 {
  if (changetype<usize>(t_ontologyStore) == 0) return 0;
  return t_ontologyStore.iriDict.totalCompressedBytes;
}

/** C-ABI export: Matches triples using SIMD Roaring Bitmap intersections and writes matches to the query buffer. */
export function ontology_queryTriplesBitmap(subjectPattern: u32, predicatePattern: u32, objectPattern: u32): u32 {
  ensureOntologyStore();
  t_ontologyQueryBuffer.clear();
  let count = t_ontologyStore.queryTriplesBitmap(subjectPattern, predicatePattern, objectPattern, t_ontologyQueryBuffer);
  flushQueryBufferToFlat(count * AXIOM_STRIDE);
  return count;
}

/** C-ABI export: Returns the cardinality of the Roaring Bitmap for `(indexType, keyHash)` (`1=SPO`, `2=POS`, `3=OSP`). */
export function ontology_getRoaringCardinality(indexType: u32, keyHash: u32): u32 {
  ensureOntologyStore();
  let map: UnmanagedMap64;
  if (indexType == 1) {
    map = t_ontologyStore.spoBitmaps;
  } else if (indexType == 2) {
    map = t_ontologyStore.posBitmaps;
  } else {
    map = t_ontologyStore.ospBitmaps;
  }
  let bm = t_ontologyStore.getRoaring(map, keyHash as u64);
  if (changetype<usize>(bm) == 0) return 0;
  return bm.cardinality();
}

/** C-ABI export: Returns the derivation support refcount for the triple `(sId, pId, oId)`. */
export function ontology_getFactSupportCount(sId: u32, pId: u32, oId: u32): u32 {
  ensureOntologyStore();
  return getFactSupportCount(sId, pId, oId);
}

/** C-ABI export: Increments and returns the derivation support refcount for the triple `(sId, pId, oId)`. */
export function ontology_recordFactSupport(sId: u32, pId: u32, oId: u32): u32 {
  ensureOntologyStore();
  return recordFactSupport(sId, pId, oId);
}
