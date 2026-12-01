// SPDX-License-Identifier: AGPL-3.0-or-later

import { ChunkedUint32Array } from "../core/array";
import { AxiomAccessor } from "./axiom_accessor";
import { OntologyStoreState } from "./ontology_store_state";
import { storeComputeIntervalIndex } from "./ontology_taxonomy";
import { storeSaturateELRules, storeSaturateFunctionalProperties } from "./ontology_saturation";

/**
 * Internal Phase 1 DRed over-deletion for a single axiom without triggering Phase 2 rederivation.
 */
export function storeRetractAxiomNoResaturate(store: OntologyStoreState, axiomId: u32): u32 {
  if (axiomId == 0 || axiomId >= store.axiomCount) return 0;
  if (store.axiomActive.get(axiomId) == 0) return 0;

  store.axiomActive.set(axiomId, 0);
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
