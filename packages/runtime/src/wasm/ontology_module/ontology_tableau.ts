// SPDX-License-Identifier: AGPL-3.0-or-later

import { ChunkedUint32Array, createChunkedUint32Array } from "../core/array";
import { UnmanagedMap64, createMap64 } from "../core/hashmap";
import { atomicChunkAlloc } from "../arena";
import {
  AXIOM_CLASS_ASSERT,
  AXIOM_DISJUNCTIVE_CLASS,
  AXIOM_STRIDE,
} from "./ontology_constants";
import { OntologyStore } from "./ontology_store";

/**
 * Tier 2: Zero-GC Backtrackable Bump-Pointer Tableau Fallback Engine.
 * Activated on non-Horn disjunctive case-analyses and complex DL proofs.
 */
@unmanaged
export class TableauEngine {
  /** Bump-pointer arena storing trail entries during tableau branching. */
  arena: ChunkedUint32Array;
  /** Current top offset in `arena`. */
  arenaPtr: u32;
  /** Stack of saved `arenaPtr` watermarks per decision level. */
  watermarkStack: ChunkedUint32Array;
  /** Stack of active disjunctive branch choices. */
  branchStack: ChunkedUint32Array;
  /** Map from generated tableau individual ID to its parent individual ID for blocking checks. */
  ancestorMap: UnmanagedMap64;
  /** Stack of `branchStack` lengths at each decision mark. */
  decisionLevelStack: ChunkedUint32Array;

  /** Allocates and initializes the tableau arena and backtracking stacks. */
  init(capacity: u32 = 16384): void {
    this.arena = createChunkedUint32Array(capacity);
    this.arenaPtr = 0;
    this.watermarkStack = createChunkedUint32Array(256);
    this.branchStack = createChunkedUint32Array(256);
    this.ancestorMap = changetype<UnmanagedMap64>(createMap64());
    this.decisionLevelStack = createChunkedUint32Array(256);
  }

  /** Pushes a new backtracking checkpoint onto the watermark and decision-level stacks. */
  mark(): u32 {
    let markVal = this.arenaPtr;
    this.watermarkStack.push(markVal);
    this.decisionLevelStack.push(this.branchStack.length);
    return markVal;
  }

  /** Restores the arena pointer and decision level to the most recent checkpoint. */
  backtrack(): void {
    if (this.watermarkStack.length > 0) {
      let markVal = this.watermarkStack.pop();
      this.arenaPtr = markVal;
    }
    if (this.decisionLevelStack.length > 0) {
      this.decisionLevelStack.pop();
    }
  }

  /**
   * Ancestor Core Blocking Check:
   * Returns true if individual `currInd` is blocked by an ancestor in the tableau graph,
   * preventing infinite expansion cycles on existential axioms (e.g. `C ⊑ ∃R.C`).
   */
  isBlocked(store: OntologyStore, currInd: u32): boolean {
    if (currInd == 0) return false;
    let ancestor = this.ancestorMap.get(currInd as u64) as u32;
    while (ancestor != 0 && ancestor != currInd) {
      let allContained = true;
      for (let i: u32 = 1; i < store.axiomCount; i++) {
        if (store.axiomActive.get(i) == 0) continue;
        let bIdx = i * AXIOM_STRIDE;
        if (((store.axiomTable.get(bIdx + 0) & 0xffff) as u16) == AXIOM_CLASS_ASSERT) {
          if (store.axiomTable.get(bIdx + 1) == currInd) {
            let cls = store.axiomTable.get(bIdx + 3);
            if (!store.isInstanceOf(ancestor, cls)) {
              allContained = false;
              break;
            }
          }
        }
      }
      if (allContained) return true;
      ancestor = this.ancestorMap.get(ancestor as u64) as u32;
    }
    return false;
  }

  /** Records `parentInd` as the ancestor of `childInd` in the tableau expansion tree. */
  registerSuccessor(parentInd: u32, childInd: u32): void {
    this.ancestorMap.set(childInd as u64, parentInd as u32);
  }

  /** Checks whether `subClass ⊑ supClass` holds using disjunctive branch case-analysis. */
  solveSubsumption(store: OntologyStore, subClass: u32, supClass: u32): boolean {
    if (subClass == supClass) return true;
    if (store.isSubClassOf(subClass, supClass)) return true;

    for (let i: u32 = 1; i < store.axiomCount; i++) {
      if (store.axiomActive.get(i) == 0) continue;
      let bIdx = i * AXIOM_STRIDE;
      let aType = (store.axiomTable.get(bIdx + 0) & 0xffff) as u16;
      if (aType == AXIOM_DISJUNCTIVE_CLASS) {
        let c = store.axiomTable.get(bIdx + 1);
        let d1 = store.axiomTable.get(bIdx + 3);
        let d2 = store.axiomTable.get(bIdx + 4);
        if (store.isSubClassOf(subClass, c) || subClass == c) {
          this.mark();
          let b1Holds = store.isSubClassOf(d1, supClass) || d1 == supClass;
          let b2Holds = store.isSubClassOf(d2, supClass) || d2 == supClass;
          this.backtrack();

          if (b1Holds && b2Holds) {
            return true;
          }
        }
      }
    }

    return false;
  }
}

/** Singleton in-WASM `TableauEngine` instance. */
export let t_tableauEngine: TableauEngine = changetype<TableauEngine>(0);

/** Lazily allocates and initializes the global `t_tableauEngine`. */
export function ensureTableauEngine(): void {
  if (changetype<usize>(t_tableauEngine) == 0) {
    let ptr = atomicChunkAlloc(128);
    t_tableauEngine = changetype<TableauEngine>(ptr);
    t_tableauEngine.init();
  }
}
