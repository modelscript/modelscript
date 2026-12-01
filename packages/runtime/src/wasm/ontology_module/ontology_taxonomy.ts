// SPDX-License-Identifier: AGPL-3.0-or-later

import { ChunkedUint32Array } from "../core/array";
import {
  AXIOM_CLASS_ASSERT,
  AXIOM_CLASS_DECL,
  AXIOM_DISJOINT_CLASSES,
  AXIOM_EQUIV_CLASS,
  AXIOM_OBJECT_SOME_VALUES_FROM,
  AXIOM_STRIDE,
  AXIOM_SUBCLASS_OF,
} from "./ontology_constants";
import { OntologyStoreState } from "./ontology_store_state";

/**
 * Depth-first traversal helper that assigns `[left, right]` Euler tour intervals to `classHash`.
 */
export function storeDfsIntervalAssign(store: OntologyStoreState, classHash: u32, currentCounter: u32): u32 {
  if (classHash == 0) return currentCounter;
  if (store.intervalLeft.has(classHash as u64)) return currentCounter;

  let left = currentCounter++;
  store.intervalLeft.set(classHash as u64, left as u32);

  let axiomId = store.ospHead.get(classHash as u64) as u32;
  while (axiomId != 0) {
    if (store.axiomActive.get(axiomId) != 0) {
      let baseIdx = axiomId * AXIOM_STRIDE;
      let typeAndLang = store.axiomTable.get(baseIdx + 0);
      let axiomType = (typeAndLang & 0xffff) as u16;

      if (axiomType == AXIOM_SUBCLASS_OF || axiomType == AXIOM_EQUIV_CLASS) {
        let subHash = store.axiomTable.get(baseIdx + 1);
        if (subHash != 0 && subHash != classHash && !store.intervalLeft.has(subHash as u64)) {
          currentCounter = storeDfsIntervalAssign(store, subHash, currentCounter);
        }
      }
    }
    axiomId = store.nextOsp.get(axiomId);
  }

  let right = currentCounter++;
  store.intervalRight.set(classHash as u64, right as u32);
  return currentCounter;
}

/**
 * Computes O(1) interval DAG labels for all classes.
 */
export function storeComputeIntervalIndex(store: OntologyStoreState): void {
  store.intervalLeft.clear();
  store.intervalRight.clear();

  let classes = store.distinctClasses;
  classes.clear();
  let seenClasses = store.visitedMap;
  seenClasses.clear();
  for (let i: u32 = 1; i < store.axiomCount; i++) {
    if (store.axiomActive.get(i) == 0) continue;
    let baseIdx = i * AXIOM_STRIDE;
    let typeAndLang = store.axiomTable.get(baseIdx + 0);
    let axiomType = (typeAndLang & 0xffff) as u16;

    if (
      axiomType == AXIOM_CLASS_DECL ||
      axiomType == AXIOM_SUBCLASS_OF ||
      axiomType == AXIOM_EQUIV_CLASS ||
      axiomType == AXIOM_OBJECT_SOME_VALUES_FROM
    ) {
      let sub = store.axiomTable.get(baseIdx + 1);
      let obj = store.axiomTable.get(baseIdx + 3);
      if (sub != 0 && !seenClasses.has(sub as u64)) {
        seenClasses.set(sub as u64, 1);
        classes.push(sub);
      }
      if (obj != 0 && (axiomType == AXIOM_SUBCLASS_OF || axiomType == AXIOM_EQUIV_CLASS) && !seenClasses.has(obj as u64)) {
        seenClasses.set(obj as u64, 1);
        classes.push(obj);
      }
    }
  }

  if (classes.length == 0) {
    store.hasIntervalIndex = true;
    return;
  }

  let counter: u32 = 1;

  for (let i: u32 = 0; i < classes.length; i++) {
    let c = classes.get(i);
    if (c == 0) continue;

    let isRoot = true;
    let axiomId = store.spoHead.get(c as u64) as u32;
    while (axiomId != 0) {
      if (store.axiomActive.get(axiomId) != 0) {
        let baseIdx = axiomId * AXIOM_STRIDE;
        let typeAndLang = store.axiomTable.get(baseIdx + 0);
        let axiomType = (typeAndLang & 0xffff) as u16;
        if (axiomType == AXIOM_SUBCLASS_OF) {
          let sup = store.axiomTable.get(baseIdx + 3);
          if (sup != 0 && sup != c) {
            isRoot = false;
            break;
          }
        }
      }
      axiomId = store.nextSpo.get(axiomId);
    }

    if (isRoot && !store.intervalLeft.has(c as u64)) {
      counter = storeDfsIntervalAssign(store, c, counter);
    }
  }

  for (let i: u32 = 0; i < classes.length; i++) {
    let c = classes.get(i);
    if (c != 0 && !store.intervalLeft.has(c as u64)) {
      counter = storeDfsIntervalAssign(store, c, counter);
    }
  }

  store.hasIntervalIndex = true;
}

/**
 * Transitive SubClassOf Subsumption Reasoner in WASM linear memory.
 * Checks if `subClass ⊑ superClass` holds using O(1) interval dominance with BFS fallback.
 */
export function storeIsSubClassOf(store: OntologyStoreState, subClassHash: u32, superClassHash: u32): boolean {
  if (subClassHash == 0 || superClassHash == 0) return false;
  if (subClassHash == superClassHash) return true;

  if (store.hasIntervalIndex) {
    if (store.intervalLeft.has(subClassHash as u64) && store.intervalLeft.has(superClassHash as u64)) {
      let leftSub = store.intervalLeft.get(subClassHash as u64) as u32;
      let rightSub = store.intervalRight.get(subClassHash as u64) as u32;
      let leftSup = store.intervalLeft.get(superClassHash as u64) as u32;
      let rightSup = store.intervalRight.get(superClassHash as u64) as u32;

      if (leftSup <= leftSub && rightSub <= rightSup) {
        return true;
      }
    }
  }

  let queue = store.bfsQueue;
  queue.clear();
  let visited = store.visitedMap;
  visited.clear();
  let head: u32 = 0;
  queue.push(subClassHash);
  visited.set(subClassHash as u64, 1);

  while (head < queue.length) {
    let current = queue.get(head++);
    if (current == superClassHash) return true;

    let axiomId = store.spoHead.get(current as u64) as u32;
    while (axiomId != 0) {
      if (store.axiomActive.get(axiomId) != 0) {
        let baseIdx = axiomId * AXIOM_STRIDE;
        let typeAndLang = store.axiomTable.get(baseIdx + 0);
        let axiomType = (typeAndLang & 0xffff) as u16;

        if (axiomType == AXIOM_SUBCLASS_OF || axiomType == AXIOM_EQUIV_CLASS) {
          let targetHash = store.axiomTable.get(baseIdx + 3);
          if (targetHash == superClassHash) return true;
          if (targetHash != 0 && !visited.has(targetHash as u64)) {
            visited.set(targetHash as u64, 1);
            queue.push(targetHash);
          }
        }
      }
      axiomId = store.nextSpo.get(axiomId);
    }

    let ospAxiomId = store.ospHead.get(current as u64) as u32;
    while (ospAxiomId != 0) {
      if (store.axiomActive.get(ospAxiomId) != 0) {
        let baseIdx = ospAxiomId * AXIOM_STRIDE;
        let typeAndLang = store.axiomTable.get(baseIdx + 0);
        let axiomType = (typeAndLang & 0xffff) as u16;

        if (axiomType == AXIOM_EQUIV_CLASS) {
          let targetHash = store.axiomTable.get(baseIdx + 1);
          if (targetHash == superClassHash) return true;
          if (targetHash != 0 && !visited.has(targetHash as u64)) {
            visited.set(targetHash as u64, 1);
            queue.push(targetHash);
          }
        }
      }
      ospAxiomId = store.nextOsp.get(ospAxiomId);
    }
  }

  return false;
}

/**
 * Disjointness Reasoner (`AXIOM_DISJOINT_CLASSES`).
 */
export function storeAreDisjoint(store: OntologyStoreState, class1Hash: u32, class2Hash: u32): boolean {
  if (class1Hash == 0 || class2Hash == 0) return false;
  if (class1Hash == class2Hash) return false;

  let ancestors1 = store.scratchA;
  ancestors1.clear();
  let head: u32 = 0;
  ancestors1.push(class1Hash);

  while (head < ancestors1.length) {
    let current = ancestors1.get(head++);

    let axiomId = store.spoHead.get(current as u64) as u32;
    while (axiomId != 0) {
      if (store.axiomActive.get(axiomId) != 0) {
        let baseIdx = axiomId * AXIOM_STRIDE;
        let typeAndLang = store.axiomTable.get(baseIdx + 0);
        let axiomType = (typeAndLang & 0xffff) as u16;

        if (axiomType == AXIOM_DISJOINT_CLASSES) {
          let disjointPartner = store.axiomTable.get(baseIdx + 3);
          if (disjointPartner == class2Hash || storeIsSubClassOf(store, class2Hash, disjointPartner)) {
            return true;
          }
        } else if (axiomType == AXIOM_SUBCLASS_OF || axiomType == AXIOM_EQUIV_CLASS) {
          let targetHash = store.axiomTable.get(baseIdx + 3);
          if (targetHash != 0) {
            let visited = false;
            for (let k: u32 = 0; k < ancestors1.length; k++) {
              if (ancestors1.get(k) == targetHash) { visited = true; break; }
            }
            if (!visited) ancestors1.push(targetHash);
          }
        }
      }
      axiomId = store.nextSpo.get(axiomId);
    }

    let ospAxiomId = store.ospHead.get(current as u64) as u32;
    while (ospAxiomId != 0) {
      if (store.axiomActive.get(ospAxiomId) != 0) {
        let baseIdx = ospAxiomId * AXIOM_STRIDE;
        let typeAndLang = store.axiomTable.get(baseIdx + 0);
        let axiomType = (typeAndLang & 0xffff) as u16;

        if (axiomType == AXIOM_DISJOINT_CLASSES) {
          let disjointPartner = store.axiomTable.get(baseIdx + 1);
          if (disjointPartner == class2Hash || storeIsSubClassOf(store, class2Hash, disjointPartner)) {
            return true;
          }
        } else if (axiomType == AXIOM_EQUIV_CLASS) {
          let targetHash = store.axiomTable.get(baseIdx + 1);
          if (targetHash != 0) {
            let visited = false;
            for (let k: u32 = 0; k < ancestors1.length; k++) {
              if (ancestors1.get(k) == targetHash) { visited = true; break; }
            }
            if (!visited) ancestors1.push(targetHash);
          }
        }
      }
      ospAxiomId = store.nextOsp.get(ospAxiomId);
    }
  }

  return false;
}

/**
 * Instance Classification Reasoner (`AXIOM_CLASS_ASSERT`).
 */
export function storeIsInstanceOf(store: OntologyStoreState, individualHash: u32, classHash: u32): boolean {
  if (individualHash == 0 || classHash == 0) return false;

  let axiomId = store.spoHead.get(individualHash as u64) as u32;
  while (axiomId != 0) {
    if (store.axiomActive.get(axiomId) != 0) {
      let baseIdx = axiomId * AXIOM_STRIDE;
      let typeAndLang = store.axiomTable.get(baseIdx + 0);
      let axiomType = (typeAndLang & 0xffff) as u16;

      if (axiomType == AXIOM_CLASS_ASSERT) {
        let directTypeHash = store.axiomTable.get(baseIdx + 3);
        if (directTypeHash == classHash || storeIsSubClassOf(store, directTypeHash, classHash)) {
          return true;
        }
      }
    }
    axiomId = store.nextSpo.get(axiomId);
  }

  return false;
}

/**
 * Explains why `subClass` is a subclass of `superClass` by returning the sequence of axiom records
 * that justify the subsumption path.
 */
export function storeExplainSubsumption(
  store: OntologyStoreState,
  subClassHash: u32,
  superClassHash: u32,
  outBuffer: ChunkedUint32Array
): u32 {
  if (subClassHash == 0 || superClassHash == 0) return 0;
  if (subClassHash == superClassHash) return 0;

  let queue = store.scratchA;
  queue.clear();
  let parentAxiom = store.scratchB;
  parentAxiom.clear();
  let parentNode = store.scratchC;
  parentNode.clear();
  let head: u32 = 0;

  queue.push(subClassHash);
  parentAxiom.push(0);
  parentNode.push(0);

  let targetQueueIdx: i32 = -1;

  while (head < queue.length) {
    let currentIdx = head++;
    let current = queue.get(currentIdx);
    if (current == superClassHash) {
      targetQueueIdx = currentIdx as i32;
      break;
    }

    let axiomId = store.spoHead.get(current as u64) as u32;
    while (axiomId != 0) {
      if (store.axiomActive.get(axiomId) != 0) {
        let baseIdx = axiomId * AXIOM_STRIDE;
        let typeAndLang = store.axiomTable.get(baseIdx + 0);
        let axiomType = (typeAndLang & 0xffff) as u16;

        if (axiomType == AXIOM_SUBCLASS_OF || axiomType == AXIOM_EQUIV_CLASS) {
          let targetHash = store.axiomTable.get(baseIdx + 3);
          if (targetHash != 0) {
            let visited = false;
            for (let k: u32 = 0; k < queue.length; k++) {
              if (queue.get(k) == targetHash) {
                visited = true;
                break;
              }
            }
            if (!visited) {
              queue.push(targetHash);
              parentAxiom.push(axiomId);
              parentNode.push(currentIdx);
              if (targetHash == superClassHash) {
                targetQueueIdx = (queue.length - 1) as i32;
                break;
              }
            }
          }
        }
      }
      axiomId = store.nextSpo.get(axiomId);
    }
    if (targetQueueIdx >= 0) break;

    let ospAxiomId = store.ospHead.get(current as u64) as u32;
    while (ospAxiomId != 0) {
      if (store.axiomActive.get(ospAxiomId) != 0) {
        let baseIdx = ospAxiomId * AXIOM_STRIDE;
        let typeAndLang = store.axiomTable.get(baseIdx + 0);
        let axiomType = (typeAndLang & 0xffff) as u16;

        if (axiomType == AXIOM_EQUIV_CLASS) {
          let targetHash = store.axiomTable.get(baseIdx + 1);
          if (targetHash != 0) {
            let visited = false;
            for (let k: u32 = 0; k < queue.length; k++) {
              if (queue.get(k) == targetHash) {
                visited = true;
                break;
              }
            }
            if (!visited) {
              queue.push(targetHash);
              parentAxiom.push(ospAxiomId);
              parentNode.push(currentIdx);
              if (targetHash == superClassHash) {
                targetQueueIdx = (queue.length - 1) as i32;
                break;
              }
            }
          }
        }
      }
      ospAxiomId = store.nextOsp.get(ospAxiomId);
    }
    if (targetQueueIdx >= 0) break;
  }

  if (targetQueueIdx < 0) return 0;

  let path = store.scratchD;
  path.clear();
  let curr = targetQueueIdx;
  while (curr > 0) {
    let ax = parentAxiom.get(curr);
    if (ax != 0) path.push(ax);
    curr = parentNode.get(curr) as i32;
  }

  let count: u32 = path.length;
  for (let i: i32 = (count as i32) - 1; i >= 0; i--) {
    let axId = path.get(i as u32);
    let baseIdx = axId * AXIOM_STRIDE;
    for (let w: u32 = 0; w < AXIOM_STRIDE; w++) {
      outBuffer.push(store.axiomTable.get(baseIdx + w));
    }
  }

  return count;
}

/**
 * Classifies an individual, emitting direct and transitive class hashes into `outBuffer`.
 */
export function storeClassifyIndividual(
  store: OntologyStoreState,
  individualHash: u32,
  outBuffer: ChunkedUint32Array
): u32 {
  if (individualHash == 0) return 0;

  let allTypes = store.scratchA;
  allTypes.clear();

  let axiomId = store.spoHead.get(individualHash as u64) as u32;
  while (axiomId != 0) {
    if (store.axiomActive.get(axiomId) != 0) {
      let baseIdx = axiomId * AXIOM_STRIDE;
      let typeAndLang = store.axiomTable.get(baseIdx + 0);
      let axiomType = (typeAndLang & 0xffff) as u16;

      if (axiomType == AXIOM_CLASS_ASSERT) {
        let typeHash = store.axiomTable.get(baseIdx + 3);
        if (typeHash != 0) {
          let found = false;
          for (let k: u32 = 0; k < allTypes.length; k++) {
            if (allTypes.get(k) == typeHash) {
              found = true;
              break;
            }
          }
          if (!found) allTypes.push(typeHash);
        }
      }
    }
    axiomId = store.nextSpo.get(axiomId);
  }

  let head: u32 = 0;
  while (head < allTypes.length) {
    let curr = allTypes.get(head++);
    let axId = store.spoHead.get(curr as u64) as u32;
    while (axId != 0) {
      if (store.axiomActive.get(axId) != 0) {
        let bIdx = axId * AXIOM_STRIDE;
        let tLang = store.axiomTable.get(bIdx + 0);
        let aType = (tLang & 0xffff) as u16;
        if (aType == AXIOM_SUBCLASS_OF || aType == AXIOM_EQUIV_CLASS) {
          let sup = store.axiomTable.get(bIdx + 3);
          if (sup != 0) {
            let exists = false;
            for (let k: u32 = 0; k < allTypes.length; k++) {
              if (allTypes.get(k) == sup) {
                exists = true;
                break;
              }
            }
            if (!exists) allTypes.push(sup);
          }
        }
      }
      axId = store.nextSpo.get(axId);
    }
  }

  let directTypes = store.scratchB;
  directTypes.clear();
  for (let i: u32 = 0; i < allTypes.length; i++) {
    let candidate = allTypes.get(i);
    let isStrictSuper = false;
    for (let j: u32 = 0; j < allTypes.length; j++) {
      if (i == j) continue;
      let other = allTypes.get(j);
      if (storeIsSubClassOf(store, other, candidate) && !storeIsSubClassOf(store, candidate, other)) {
        isStrictSuper = true;
        break;
      }
    }
    if (!isStrictSuper) {
      directTypes.push(candidate);
    }
  }

  outBuffer.push(directTypes.length);
  for (let i: u32 = 0; i < directTypes.length; i++) {
    outBuffer.push(directTypes.get(i));
  }
  outBuffer.push(allTypes.length);
  for (let i: u32 = 0; i < allTypes.length; i++) {
    outBuffer.push(allTypes.get(i));
  }

  return directTypes.length + allTypes.length + 2;
}
