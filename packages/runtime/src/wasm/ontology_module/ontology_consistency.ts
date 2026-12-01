// SPDX-License-Identifier: AGPL-3.0-or-later

import { ChunkedUint32Array, createChunkedUint32Array } from "../core/array";
import {
  AXIOM_ASYMMETRIC_PROP,
  AXIOM_CLASS_ASSERT,
  AXIOM_CLASS_DECL,
  AXIOM_DISJOINT_CLASSES,
  AXIOM_DISJOINT_PROPS,
  AXIOM_IRREFLEXIVE_PROP,
  AXIOM_OBJ_PROP_ASSERT,
  AXIOM_STRIDE,
  AXIOM_SUBCLASS_OF,
} from "./ontology_constants";
import { OntologyStoreState } from "./ontology_store_state";
import { storeComputeIntervalIndex, storeIsInstanceOf, storeIsSubClassOf } from "./ontology_taxonomy";

/**
 * Audits full ontology consistency against DisjointClasses axioms.
 * Emits conflicting axiom records to `outBuffer` and returns conflict count.
 */
export function storeCheckConsistency(store: OntologyStoreState, outBuffer: ChunkedUint32Array): u32 {
  let conflictCount: u32 = 0;

  for (let i: u32 = 1; i < store.axiomCount; i++) {
    if (store.axiomActive.get(i) == 0) continue;
    let baseIdx = i * AXIOM_STRIDE;
    let typeAndLang = store.axiomTable.get(baseIdx + 0);
    let axiomType = (typeAndLang & 0xffff) as u16;

    if (axiomType == AXIOM_DISJOINT_CLASSES) {
      let class1 = store.axiomTable.get(baseIdx + 1);
      let class2 = store.axiomTable.get(baseIdx + 3);

      if (class1 != 0 && class2 != 0) {
        for (let c: u32 = 1; c < store.axiomCount; c++) {
          if (store.axiomActive.get(c) == 0) continue;
          let cIdx = c * AXIOM_STRIDE;
          let cType = (store.axiomTable.get(cIdx + 0) & 0xffff) as u16;
          if (cType == AXIOM_CLASS_DECL || cType == AXIOM_SUBCLASS_OF) {
            let cand = store.axiomTable.get(cIdx + 1);
            if (cand != 0) {
              let isSub1 = cand == class1 || storeIsSubClassOf(store, cand, class1);
              let isSub2 = cand == class2 || storeIsSubClassOf(store, cand, class2);
              if (isSub1 && isSub2) {
                for (let w: u32 = 0; w < AXIOM_STRIDE; w++) {
                  outBuffer.push(store.axiomTable.get(cIdx + w));
                }
                conflictCount++;
                break;
              }
            }
          }
        }

        for (let j: u32 = 1; j < store.axiomCount; j++) {
          if (store.axiomActive.get(j) == 0) continue;
          let indIdx = j * AXIOM_STRIDE;
          let indTypeAndLang = store.axiomTable.get(indIdx + 0);
          let indAxType = (indTypeAndLang & 0xffff) as u16;

          if (indAxType == AXIOM_CLASS_ASSERT) {
            let ind = store.axiomTable.get(indIdx + 1);
            let type1 = store.axiomTable.get(indIdx + 3);
            if ((type1 == class1 || storeIsSubClassOf(store, type1, class1)) && storeIsInstanceOf(store, ind, class2)) {
              for (let w: u32 = 0; w < AXIOM_STRIDE; w++) {
                outBuffer.push(store.axiomTable.get(indIdx + w));
              }
              conflictCount++;
            }
          }
        }
      }
    }
  }

  return conflictCount;
}

/** Tests consistency under an active axiom mask. */
export function storeTestConsistencyMask(store: OntologyStoreState, mask: ChunkedUint32Array): boolean {
  let saved = createChunkedUint32Array(store.axiomCount);
  for (let i: u32 = 1; i < store.axiomCount; i++) {
    saved.set(i, store.axiomActive.get(i));
    let shouldBeActive = i < mask.length ? mask.get(i) : 1;
    store.axiomActive.set(i, shouldBeActive & saved.get(i));
  }
  storeComputeIntervalIndex(store);

  let dummy = createChunkedUint32Array(16);
  let count = storeCheckConsistency(store, dummy);

  for (let i: u32 = 1; i < store.axiomCount; i++) {
    store.axiomActive.set(i, saved.get(i));
  }
  storeComputeIntervalIndex(store);
  return count == 0;
}

/** Recursive divide-and-conquer QuickXplain core isolation helper. */
export function storeQxRecurse(
  store: OntologyStoreState,
  b: ChunkedUint32Array,
  delta: ChunkedUint32Array,
  outMus: ChunkedUint32Array
): u32 {
  if (b.length > 0) {
    let bMask = createChunkedUint32Array(store.axiomCount);
    for (let i: u32 = 0; i < store.axiomCount; i++) bMask.push(0);
    for (let i: u32 = 0; i < b.length; i++) bMask.set(b.get(i), 1);
    if (!storeTestConsistencyMask(store, bMask)) {
      return 0;
    }
  }
  if (delta.length == 0) return 0;
  if (delta.length == 1) {
    outMus.push(delta.get(0));
    return 1;
  }

  let mid: u32 = delta.length / 2;
  let d1 = createChunkedUint32Array(mid);
  let d2 = createChunkedUint32Array(delta.length - mid);
  for (let i: u32 = 0; i < mid; i++) d1.push(delta.get(i));
  for (let i: u32 = mid; i < delta.length; i++) d2.push(delta.get(i));

  let bUnionD1 = createChunkedUint32Array(b.length + d1.length);
  let bUnionD1Mask = createChunkedUint32Array(store.axiomCount);
  for (let i: u32 = 0; i < store.axiomCount; i++) bUnionD1Mask.push(0);
  for (let i: u32 = 0; i < b.length; i++) { bUnionD1.push(b.get(i)); bUnionD1Mask.set(b.get(i), 1); }
  for (let i: u32 = 0; i < d1.length; i++) { bUnionD1.push(d1.get(i)); bUnionD1Mask.set(d1.get(i), 1); }

  if (!storeTestConsistencyMask(store, bUnionD1Mask)) {
    return storeQxRecurse(store, b, d1, outMus);
  }

  let d2Core = createChunkedUint32Array(16);
  storeQxRecurse(store, bUnionD1, d2, d2Core);

  let bUnionD2Core = createChunkedUint32Array(b.length + d2Core.length);
  for (let i: u32 = 0; i < b.length; i++) bUnionD2Core.push(b.get(i));
  for (let i: u32 = 0; i < d2Core.length; i++) bUnionD2Core.push(d2Core.get(i));

  let d1Core = createChunkedUint32Array(16);
  storeQxRecurse(store, bUnionD2Core, d1, d1Core);

  for (let i: u32 = 0; i < d1Core.length; i++) outMus.push(d1Core.get(i));
  for (let i: u32 = 0; i < d2Core.length; i++) outMus.push(d2Core.get(i));
  return d1Core.length + d2Core.length;
}

/**
 * Linear-memory Junker's QuickXplain algorithm to isolate a single Minimal Unsatisfiable Subset (MUS).
 */
export function storeQuickXplain(
  store: OntologyStoreState,
  bgAxioms: ChunkedUint32Array,
  deltaAxioms: ChunkedUint32Array,
  outMus: ChunkedUint32Array
): u32 {
  let mask = createChunkedUint32Array(store.axiomCount);
  for (let i: u32 = 0; i < store.axiomCount; i++) mask.push(0);

  for (let i: u32 = 0; i < bgAxioms.length; i++) mask.set(bgAxioms.get(i), 1);
  for (let i: u32 = 0; i < deltaAxioms.length; i++) mask.set(deltaAxioms.get(i), 1);

  if (storeTestConsistencyMask(store, mask)) {
    return 0;
  }

  return storeQxRecurse(store, bgAxioms, deltaAxioms, outMus);
}

/**
 * Reiter's Hitting Set Tree (HST) algorithm to enumerate All Minimal Unsatisfiable Subsets (All-MUS).
 */
export function storeAllMusHST(
  store: OntologyStoreState,
  outBuffer: ChunkedUint32Array,
  maxCores: u32 = 16
): u32 {
  let delta = createChunkedUint32Array(store.axiomCount);
  for (let i: u32 = 1; i < store.axiomCount; i++) {
    if (store.axiomActive.get(i) != 0) delta.push(i);
  }

  let bg = createChunkedUint32Array(0);
  let rootCore = createChunkedUint32Array(16);
  storeQuickXplain(store, bg, delta, rootCore);

  if (rootCore.length == 0) {
    outBuffer.push(0);
    return 0;
  }

  let discoveredCores: ChunkedUint32Array[] = [];
  discoveredCores.push(rootCore);

  let pathsQueue = createChunkedUint32Array(64);
  let pathOffsets = createChunkedUint32Array(16);
  let pathLengths = createChunkedUint32Array(16);

  for (let i: u32 = 0; i < rootCore.length; i++) {
    pathOffsets.push(pathsQueue.length);
    pathLengths.push(1);
    pathsQueue.push(rootCore.get(i));
  }

  let head: u32 = 0;
  while (head < pathOffsets.length && (discoveredCores.length as u32) < maxCores) {
    let pOff = pathOffsets.get(head);
    let pLen = pathLengths.get(head++);

    let curDelta = createChunkedUint32Array(store.axiomCount);
    for (let i: u32 = 1; i < store.axiomCount; i++) {
      if (store.axiomActive.get(i) == 0) continue;
      let excluded = false;
      for (let k: u32 = 0; k < pLen; k++) {
        if (pathsQueue.get(pOff + k) == i) { excluded = true; break; }
      }
      if (!excluded) curDelta.push(i);
    }

    let newCore = createChunkedUint32Array(16);
    storeQuickXplain(store, bg, curDelta, newCore);

    if (newCore.length > 0) {
      let isDup = false;
      for (let c: i32 = 0; c < discoveredCores.length; c++) {
        let ex = discoveredCores[c];
        if (ex.length == newCore.length) {
          let match = true;
          for (let k: u32 = 0; k < newCore.length; k++) {
            let f = false;
            for (let m: u32 = 0; m < ex.length; m++) {
              if (ex.get(m) == newCore.get(k)) { f = true; break; }
            }
            if (!f) { match = false; break; }
          }
          if (match) { isDup = true; break; }
        }
      }

      if (!isDup) {
        discoveredCores.push(newCore);

        if ((discoveredCores.length as u32) < maxCores) {
          for (let i: u32 = 0; i < newCore.length; i++) {
            let ax = newCore.get(i);
            let alreadyInPath = false;
            for (let k: u32 = 0; k < pLen; k++) {
              if (pathsQueue.get(pOff + k) == ax) { alreadyInPath = true; break; }
            }
            if (!alreadyInPath) {
              pathOffsets.push(pathsQueue.length);
              pathLengths.push(pLen + 1);
              for (let k: u32 = 0; k < pLen; k++) pathsQueue.push(pathsQueue.get(pOff + k));
              pathsQueue.push(ax);
            }
          }
        }
      }
    }
  }

  let totalCores = discoveredCores.length as u32;
  outBuffer.push(totalCores);
  for (let c: i32 = 0; c < discoveredCores.length; c++) {
    let core = discoveredCores[c];
    outBuffer.push(core.length);
    for (let k: u32 = 0; k < core.length; k++) {
      outBuffer.push(core.get(k));
    }
  }

  return totalCores;
}

/**
 * Validates advanced constraints: Asymmetric, Irreflexive, and Disjoint Properties.
 */
export function storeValidateAdvancedConstraints(store: OntologyStoreState, outViolations: ChunkedUint32Array): u32 {
  let count: u32 = 0;

  for (let i: u32 = 1; i < store.axiomCount; i++) {
    if (store.axiomActive.get(i) == 0) continue;
    let bIdx = i * AXIOM_STRIDE;
    let aType = (store.axiomTable.get(bIdx + 0) & 0xffff) as u16;

    if (aType == AXIOM_ASYMMETRIC_PROP) {
      let prop = store.axiomTable.get(bIdx + 2);
      let axId = store.posHead.get(prop as u64) as u32;
      while (axId != 0) {
        if (store.axiomActive.get(axId) != 0) {
          let jIdx = axId * AXIOM_STRIDE;
          if (((store.axiomTable.get(jIdx + 0) & 0xffff) as u16) == AXIOM_OBJ_PROP_ASSERT) {
            let s = store.axiomTable.get(jIdx + 1);
            let o = store.axiomTable.get(jIdx + 3);
            if (s != 0 && o != 0 && s != o && store.hasObjectPropertyAssertion(o, prop, s)) {
              outViolations.push(s);
              outViolations.push(prop);
              outViolations.push(o);
              count++;
            }
          }
        }
        axId = store.nextPos.get(axId);
      }
    } else if (aType == AXIOM_IRREFLEXIVE_PROP) {
      let prop = store.axiomTable.get(bIdx + 2);
      let axId = store.posHead.get(prop as u64) as u32;
      while (axId != 0) {
        if (store.axiomActive.get(axId) != 0) {
          let jIdx = axId * AXIOM_STRIDE;
          if (((store.axiomTable.get(jIdx + 0) & 0xffff) as u16) == AXIOM_OBJ_PROP_ASSERT) {
            let s = store.axiomTable.get(jIdx + 1);
            let o = store.axiomTable.get(jIdx + 3);
            if (s != 0 && s == o) {
              outViolations.push(s);
              outViolations.push(prop);
              outViolations.push(o);
              count++;
            }
          }
        }
        axId = store.nextPos.get(axId);
      }
    } else if (aType == AXIOM_DISJOINT_PROPS) {
      let r = store.axiomTable.get(bIdx + 2);
      let s = store.axiomTable.get(bIdx + 3);
      let axId = store.posHead.get(r as u64) as u32;
      while (axId != 0) {
        if (store.axiomActive.get(axId) != 0) {
          let jIdx = axId * AXIOM_STRIDE;
          if (((store.axiomTable.get(jIdx + 0) & 0xffff) as u16) == AXIOM_OBJ_PROP_ASSERT) {
            let subj = store.axiomTable.get(jIdx + 1);
            let obj = store.axiomTable.get(jIdx + 3);
            if (subj != 0 && obj != 0 && store.hasObjectPropertyAssertion(subj, s, obj)) {
              outViolations.push(subj);
              outViolations.push(r);
              outViolations.push(obj);
              count++;
            }
          }
        }
        axId = store.nextPos.get(axId);
      }
    }
  }

  return count;
}
