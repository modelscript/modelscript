// SPDX-License-Identifier: AGPL-3.0-or-later

import { ChunkedUint32Array } from "../core/array";
import { AxiomAccessor } from "./axiom_accessor";
import { OntologyStoreState } from "./ontology_store_state";
import { storeComputeIntervalIndex } from "./ontology_taxonomy";
import { storeSaturateELRules, storeSaturateFunctionalProperties } from "./ontology_saturation";

/**
 * Compact linear-memory `u32` derivation refcount map keyed by a 64-bit hash of `(sId, pId, oId)`.
 */
export const factDerivationCounts: Map<u64, u32> = new Map<u64, u32>();

/** Computes a deterministic 64-bit FNV-1a hash key for a triple `(sId, pId, oId)`. */
@inline
function hashFactTriple64(sId: u32, pId: u32, oId: u32): u64 {
  let h: u64 = 0xcbf29ce484222325;
  h ^= sId as u64;
  h *= 0x100000001b3;
  h ^= pId as u64;
  h *= 0x100000001b3;
  h ^= oId as u64;
  h *= 0x100000001b3;
  return h;
}

/** Increments and returns the derivation support refcount for `(sId, pId, oId)`. */
export function recordFactSupport(sId: u32, pId: u32, oId: u32): u32 {
  let key = hashFactTriple64(sId, pId, oId);
  let next: u32 = factDerivationCounts.has(key) ? factDerivationCounts.get(key) + 1 : 1;
  factDerivationCounts.set(key, next);
  return next;
}

/** Decrements and returns the derivation support refcount for `(sId, pId, oId)`, removing zero entries. */
export function decrementFactSupport(sId: u32, pId: u32, oId: u32): u32 {
  let key = hashFactTriple64(sId, pId, oId);
  if (!factDerivationCounts.has(key)) return 0;
  let curr = factDerivationCounts.get(key);
  if (curr <= 1) {
    factDerivationCounts.delete(key);
    return 0;
  }
  let next = curr - 1;
  factDerivationCounts.set(key, next);
  return next;
}

/** Returns the current derivation support refcount for `(sId, pId, oId)`, or `0` if untracked. */
export function getFactSupportCount(sId: u32, pId: u32, oId: u32): u32 {
  let key = hashFactTriple64(sId, pId, oId);
  return factDerivationCounts.has(key) ? factDerivationCounts.get(key) : 0;
}

/** Clears all tracked triple derivation support refcounts. */
export function clearFactSupportCounts(): void {
  factDerivationCounts.clear();
}

/**
 * Internal Phase 1 DRed over-deletion for a single axiom without triggering Phase 2 rederivation.
 */
export function storeRetractAxiomNoResaturate(store: OntologyStoreState, axiomId: u32): u32 {
  if (axiomId == 0 || axiomId >= store.axiomCount) return 0;
  if (store.axiomActive.get(axiomId) == 0) return 0;

  store.axiomActive.set(axiomId, 0);
  if (store.activeAxiomCount > 0) store.activeAxiomCount--;
  store.hasIntervalIndex = false;

  let target = AxiomAccessor.at(store.axiomTable, axiomId);
  let s = target.subject;
  let p = target.predicate;
  let o = target.object;

  if (s != 0) {
    let bm = store.getRoaring(store.spoBitmaps, s as u64);
    if (changetype<usize>(bm) != 0) bm.remove(axiomId);
  }
  if (p != 0) {
    let bm = store.getRoaring(store.posBitmaps, p as u64);
    if (changetype<usize>(bm) != 0) bm.remove(axiomId);
  }
  if (o != 0) {
    let bm = store.getRoaring(store.ospBitmaps, o as u64);
    if (changetype<usize>(bm) != 0) bm.remove(axiomId);
  }

  let affectedEntities = store.scratchA;
  affectedEntities.clear();
  let seenEntities = store.visitedMap;
  seenEntities.clear();
  if (s != 0) {
    affectedEntities.push(s);
    seenEntities.set(s as u64, 1);
  }
  if (o != 0 && o != s) {
    affectedEntities.push(o);
    seenEntities.set(o as u64, 1);
  }

  let entHead: u32 = 0;
  while (entHead < affectedEntities.length) {
    let ent = affectedEntities.get(entHead++);

    let curr = store.spoHead.get(ent as u64) as u32;
    while (curr != 0) {
      if (store.axiomActive.get(curr) != 0) {
        let ax = AxiomAccessor.at(store.axiomTable, curr);
        if (ax.flags == 1) {
          let count = store.derivationCount.get(curr);
          if (count > 1) {
            store.derivationCount.set(curr, count - 1);
          } else {
            store.derivationCount.set(curr, 0);
            store.axiomActive.set(curr, 0);
            if (store.activeAxiomCount > 0) store.activeAxiomCount--;
            let infS = ax.subject;
            let infP = ax.predicate;
            let infO = ax.object;
            if (infS != 0) {
              let bm = store.getRoaring(store.spoBitmaps, infS as u64);
              if (changetype<usize>(bm) != 0) bm.remove(curr);
              if (!seenEntities.has(infS as u64)) {
                seenEntities.set(infS as u64, 1);
                affectedEntities.push(infS);
              }
            }
            if (infP != 0) {
              let bm = store.getRoaring(store.posBitmaps, infP as u64);
              if (changetype<usize>(bm) != 0) bm.remove(curr);
            }
            if (infO != 0) {
              let bm = store.getRoaring(store.ospBitmaps, infO as u64);
              if (changetype<usize>(bm) != 0) bm.remove(curr);
              if (!seenEntities.has(infO as u64)) {
                seenEntities.set(infO as u64, 1);
                affectedEntities.push(infO);
              }
            }
          }
        }
      }
      curr = store.nextSpo.get(curr);
    }

    curr = store.ospHead.get(ent as u64) as u32;
    while (curr != 0) {
      if (store.axiomActive.get(curr) != 0) {
        let ax = AxiomAccessor.at(store.axiomTable, curr);
        if (ax.flags == 1) {
          let count = store.derivationCount.get(curr);
          if (count > 1) {
            store.derivationCount.set(curr, count - 1);
          } else {
            store.derivationCount.set(curr, 0);
            store.axiomActive.set(curr, 0);
            if (store.activeAxiomCount > 0) store.activeAxiomCount--;
            let infS = ax.subject;
            let infP = ax.predicate;
            let infO = ax.object;
            if (infS != 0) {
              let bm = store.getRoaring(store.spoBitmaps, infS as u64);
              if (changetype<usize>(bm) != 0) bm.remove(curr);
              if (!seenEntities.has(infS as u64)) {
                seenEntities.set(infS as u64, 1);
                affectedEntities.push(infS);
              }
            }
            if (infP != 0) {
              let bm = store.getRoaring(store.posBitmaps, infP as u64);
              if (changetype<usize>(bm) != 0) bm.remove(curr);
            }
            if (infO != 0) {
              let bm = store.getRoaring(store.ospBitmaps, infO as u64);
              if (changetype<usize>(bm) != 0) bm.remove(curr);
              if (!seenEntities.has(infO as u64)) {
                seenEntities.set(infO as u64, 1);
                affectedEntities.push(infO);
              }
            }
          }
        }
      }
      curr = store.nextOsp.get(curr);
    }
  }

  return 1;
}

/**
 * Retracts an axiom using the DRed (Delete/Rederive) algorithm.
 */
export function storeRetractAxiom(store: OntologyStoreState, axiomId: u32): u32 {
  if (storeRetractAxiomNoResaturate(store, axiomId) == 0) return 0;

  storeSaturateELRules(store);
  storeSaturateFunctionalProperties(store);
  storeComputeIntervalIndex(store);
  return 1;
}

/**
 * Applies an incremental delta of additions and retractions in WASM linear memory.
 */
export function storeApplyDelta(
  store: OntologyStoreState,
  addCount: u32,
  addArray: ChunkedUint32Array,
  retractCount: u32,
  retractArray: ChunkedUint32Array
): u32 {
  let applied: u32 = 0;

  for (let i: u32 = 0; i < retractCount; i++) {
    let rAx = AxiomAccessor.at(retractArray, i);
    let aType = rAx.axiomType as u32;
    let s = rAx.subject;
    let p = rAx.predicate;
    let o = rAx.object;

    let matchId: u32 = 0;
    if (s != 0) {
      matchId = store.findExactActiveAxiom(aType, s, p, o);
    } else {
      for (let k: u32 = 1; k < store.axiomCount; k++) {
        if (store.axiomActive.get(k) == 0) continue;
        let ax = AxiomAccessor.at(store.axiomTable, k);
        if ((ax.axiomType as u32) == aType && ax.subject == s && ax.predicate == p && ax.object == o) {
          matchId = k;
          break;
        }
      }
    }
    if (matchId != 0) {
      storeRetractAxiomNoResaturate(store, matchId);
      applied++;
    }
  }

  for (let i: u32 = 0; i < addCount; i++) {
    let aAx = AxiomAccessor.at(addArray, i);
    store.addAxiom(aAx.axiomType as u32, aAx.sourceLangId as u32, aAx.subject, aAx.predicate, aAx.object, aAx.flags, aAx.extra);
    applied++;
  }

  if (applied > 0) {
    storeSaturateELRules(store);
    storeSaturateFunctionalProperties(store);
    storeComputeIntervalIndex(store);
  }
  return applied;
}
