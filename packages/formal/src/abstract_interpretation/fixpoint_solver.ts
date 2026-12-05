// SPDX-License-Identifier: AGPL-3.0-or-later

import { CFGEdge, CFGInstruction, GenericCFG } from "./cfg.js";
import { ReducedProductDomain, ReducedProductState } from "./reduced_product.js";
import type { WitnessRefiner } from "./witness_refiner.js";

export type RTEVerdict = "proven_safe" | "definite_bug" | "potential_bug" | "dead_code";

export type RTECategory =
  | "division_by_zero"
  | "array_out_of_bounds"
  | "math_domain"
  | "uninitialized_read"
  | "loop_termination"
  | "null_dereference"
  | "uninitialized_pointer"
  | "use_after_free"
  | "double_free"
  | "stack_escape"
  | "pointer_out_of_bounds"
  | "integer_overflow"
  | "nan_propagation"
  | "alias_violation";

export interface RTECheckResult {
  instId: number;
  category: RTECategory;
  verdict: RTEVerdict;
  description: string;
  astNodeId?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  witnessValues?: Record<string, string> | undefined;
}

export interface VerificationSummary {
  provenSafeCount: number;
  definiteBugCount: number;
  potentialBugCount: number;
  deadCodeBlockCount: number;
  checks: RTECheckResult[];
  blockEntryStates: Map<number, ReducedProductState>;
  blockExitStates: Map<number, ReducedProductState>;
}

export type InstructionTransferFunction = (
  inst: CFGInstruction,
  inState: ReducedProductState,
  collector: (check: RTECheckResult) => void,
) => ReducedProductState;

export type EdgeTransferFunction = (edge: CFGEdge, outState: ReducedProductState) => ReducedProductState;

/**
 * Static Analysis Fixpoint Solver with Widening.
 *
 * Computes least fixpoints over Control Flow Graphs (CFG) using chaotic iteration
 * and delayed threshold widening over reduced product abstract domains.
 *
 * Academic Citations:
 *   - Cousot, P., & Cousot, R. (1977). "Abstract interpretation: a unified lattice model
 *     for static analysis of programs by construction or approximation of fixpoints."
 *     In Proceedings of the 4th ACM SIGACT-SIGPLAN Symposium on Principles of Programming
 *     Languages (POPL '77), pp. 238–252. DOI: 10.1145/512950.512973.
 *   - Bourdoncle, F. (1993). "Efficient chaotic iteration strategies with widening."
 *     In Formal Methods in Programming and Their Applications, LNCS 735, pp. 128–141.
 *     Springer. DOI: 10.1007/3-540-57316-X_23.
 *
 * ModelScript Architectural Rationale:
 *   Modelica algorithms and procedural functions contain loops and branches that can trigger
 *   critical runtime errors (division by zero, array out-of-bounds, math domain violations).
 *   FixpointSolver performs whole-function static verification across CFG basic blocks,
 *   propagating relational abstract states to mathematical convergence. Widening with jump
 *   thresholds guarantees termination in polynomial iterations while preserving precision.
 *
 * Modifications:
 *   - Uses Reverse Post-Order (RPO) block scheduling to minimize iteration counts.
 *   - Detects natural loop headers via dominator tree analysis, applying widening strictly at loop cuts.
 *   - Operates on a `ReducedProductDomain` coupling interval and relational polyhedral domains.
 *   - Emits structured Run-Time Error (RTE) verdicts for IDE and LSP diagnostic feeds.
 */
export class FixpointSolver {
  private domain = new ReducedProductDomain();
  private thresholds: number[];

  /**
   * Statically extracts dynamic widening thresholds from literal constants occurring
   * in CFG instructions (operands, assignments, arithmetic) and edge guard condition expressions.
   * Also adds boundary-adjacent values (c - 1, c + 1) for strict/non-strict inequality precision.
   */
  public static extractDynamicThresholds(
    cfg: GenericCFG,
    baseThresholds: number[] = [-1, 0, 1, 10, 100, 1000],
  ): number[] {
    const set = new Set<number>(baseThresholds);

    const addVal = (num: number) => {
      if (Number.isFinite(num)) {
        set.add(num);
        set.add(num - 1);
        set.add(num + 1);
      }
    };

    for (const block of cfg.blocks.values()) {
      for (const inst of block.instructions) {
        if (inst.operands) {
          for (const op of inst.operands) {
            if (typeof op === "number") {
              addVal(op);
            } else if (typeof op === "string") {
              const matches = op.match(/-?\b\d+(?:\.\d+)?\b/g);
              if (matches) {
                for (const m of matches) addVal(parseFloat(m));
              }
            }
          }
        }
      }
    }

    for (const edge of cfg.edges) {
      if (edge.conditionExpr) {
        const str = String(edge.conditionExpr);
        const matches = str.match(/-?\b\d+(?:\.\d+)?\b/g);
        if (matches) {
          for (const m of matches) addVal(parseFloat(m));
        }
      }
    }

    return Array.from(set).sort((a, b) => a - b);
  }

  constructor(
    private cfg: GenericCFG,
    private transferFn: InstructionTransferFunction,
    thresholds: number[] = [-1, 0, 1, 10, 100, 1000],
    private maxWideningSteps: number = 20,
    private edgeTransferFn?: EdgeTransferFunction | undefined,
  ) {
    this.thresholds = FixpointSolver.extractDynamicThresholds(cfg, thresholds);
  }

  solve(initialState?: ReducedProductState, witnessRefiner?: WitnessRefiner): VerificationSummary {
    const rpo = this.cfg.computeRPO();
    const loops = this.cfg.detectNaturalLoops();
    const loopHeaders = new Set<number>(loops.map((l) => l.headerBlockId));

    const inStates = new Map<number, ReducedProductState>();
    const outStates = new Map<number, ReducedProductState>();
    const blockVisitCounts = new Map<number, number>();
    const checks: RTECheckResult[] = [];

    const startState = initialState ?? this.domain.top();

    for (const bId of this.cfg.blocks.keys()) {
      inStates.set(bId, bId === this.cfg.entryBlockId ? startState : this.domain.bottom());
      outStates.set(bId, this.domain.bottom());
      blockVisitCounts.set(bId, 0);
    }

    // Fast O(1) block index table to eliminate Map overhead in hot loops
    let maxBlockId = 0;
    for (const bId of this.cfg.blocks.keys()) {
      if (bId > maxBlockId) maxBlockId = bId;
    }
    const rpoOrder = new Int32Array(maxBlockId + 1);
    rpoOrder.fill(-1);
    rpo.forEach((id, idx) => {
      if (id <= maxBlockId) rpoOrder[id] = idx;
    });

    const M = rpo.length;
    const inWorklist = new Uint8Array(M);
    inWorklist.fill(1);
    let worklistCount = M;
    let minRpoIdx = 0;

    const noopCollector = () => {};

    while (worklistCount > 0) {
      // Pick smallest RPO index in O(1) amortized
      while (minRpoIdx < M && inWorklist[minRpoIdx] === 0) {
        minRpoIdx++;
      }
      if (minRpoIdx >= M) {
        minRpoIdx = 0;
        while (minRpoIdx < M && inWorklist[minRpoIdx] === 0) {
          minRpoIdx++;
        }
      }
      const bId = rpo[minRpoIdx]!;
      inWorklist[minRpoIdx] = 0;
      worklistCount--;

      const block = this.cfg.getBlock(bId);
      if (!block) continue;

      const visits = (blockVisitCounts.get(bId) ?? 0) + 1;
      blockVisitCounts.set(bId, visits);

      // 1. Compute in-state from predecessors
      let currentIn = inStates.get(bId)!;
      if (bId !== this.cfg.entryBlockId || block.predecessors.length > 0) {
        let joinedPreds = bId === this.cfg.entryBlockId ? startState.clone() : this.domain.bottom();
        const preds = block.predecessors;
        if (bId !== this.cfg.entryBlockId && preds.length === 1) {
          // Fast-path: single predecessor avoids redundant join allocations and reduction
          const pId = preds[0]!;
          let pOut = outStates.get(pId);
          if (pOut && !this.domain.isBottom(pOut)) {
            if (this.edgeTransferFn) {
              const edge = this.cfg.getEdge(pId, bId);
              if (edge) pOut = this.edgeTransferFn(edge, pOut);
            }
            if (!this.domain.isBottom(pOut)) {
              joinedPreds = pOut;
            }
          }
        } else {
          for (const pId of preds) {
            let pOut = outStates.get(pId);
            if (pOut && !this.domain.isBottom(pOut)) {
              if (this.edgeTransferFn) {
                const edge = this.cfg.getEdge(pId, bId);
                if (edge) {
                  pOut = this.edgeTransferFn(edge, pOut);
                }
              }
              if (!this.domain.isBottom(pOut)) {
                joinedPreds = this.domain.join(joinedPreds, pOut);
              }
            }
          }
        }

        if (loopHeaders.has(bId) && visits > 2) {
          if (visits > this.maxWideningSteps) {
            currentIn = this.domain.top();
          } else {
            // Accelerate fixpoint via widening with thresholds
            currentIn = this.domain.widen(currentIn, joinedPreds, this.thresholds);
          }
        } else {
          currentIn = joinedPreds;
        }
        inStates.set(bId, currentIn);
      }

      // If block entry is unreachable (⊥), output is ⊥
      let currentOut = currentIn.clone();
      if (!this.domain.isBottom(currentIn)) {
        for (const inst of block.instructions) {
          currentOut = this.transferFn(inst, currentOut, noopCollector);
          if (this.domain.isBottom(currentOut)) break;
        }
      }

      // Check if out-state changed
      const prevOut = outStates.get(bId)!;
      if (!this.domain.equals(prevOut, currentOut)) {
        outStates.set(bId, currentOut);
        for (const sId of block.successors) {
          const sIdx = sId <= maxBlockId ? rpoOrder[sId]! : -1;
          if (sIdx >= 0 && inWorklist[sIdx] === 0) {
            inWorklist[sIdx] = 1;
            worklistCount++;
            if (sIdx < minRpoIdx) {
              minRpoIdx = sIdx;
            }
          }
        }
      }
    }

    // 2. Narrowing Phase (Bounded meet iterations after widening post-fixpoint)
    for (let narrowStep = 0; narrowStep < 2; narrowStep++) {
      for (const bId of rpo) {
        const block = this.cfg.getBlock(bId);
        if (!block) continue;
        if (bId === this.cfg.entryBlockId && block.predecessors.length === 0) continue;

        let joinedPreds = bId === this.cfg.entryBlockId ? startState.clone() : this.domain.bottom();
        const preds = block.predecessors;
        if (bId !== this.cfg.entryBlockId && preds.length === 1) {
          const pId = preds[0]!;
          let pOut = outStates.get(pId);
          if (pOut && !this.domain.isBottom(pOut)) {
            if (this.edgeTransferFn) {
              const edge = this.cfg.getEdge(pId, bId);
              if (edge) pOut = this.edgeTransferFn(edge, pOut);
            }
            if (!this.domain.isBottom(pOut)) {
              joinedPreds = pOut;
            }
          }
        } else {
          for (const pId of preds) {
            let pOut = outStates.get(pId);
            if (pOut && !this.domain.isBottom(pOut)) {
              if (this.edgeTransferFn) {
                const edge = this.cfg.getEdge(pId, bId);
                if (edge) {
                  pOut = this.edgeTransferFn(edge, pOut);
                }
              }
              if (!this.domain.isBottom(pOut)) {
                joinedPreds = this.domain.join(joinedPreds, pOut);
              }
            }
          }
        }

        if (!this.domain.isBottom(joinedPreds)) {
          const currentIn = inStates.get(bId)!;
          const narrowedIn = this.domain.narrow(currentIn, joinedPreds);
          inStates.set(bId, narrowedIn);

          let currentOut = narrowedIn.clone();
          if (!this.domain.isBottom(narrowedIn)) {
            for (const inst of block.instructions) {
              currentOut = this.transferFn(inst, currentOut, () => {});
              if (this.domain.isBottom(currentOut)) break;
            }
          }
          outStates.set(bId, currentOut);
        }
      }
    }

    // 3. Final Verification Pass: collect definitive RTE checks on stabilized invariants
    checks.length = 0;
    const checkBlockMap = new Map<RTECheckResult, number>();
    for (const bId of rpo) {
      const block = this.cfg.getBlock(bId);
      if (!block) continue;
      const inState = inStates.get(bId)!;
      if (!this.domain.isBottom(inState)) {
        let curr = inState.clone();
        const blockCollector = (c: RTECheckResult) => {
          checks.push(c);
          checkBlockMap.set(c, bId);
        };
        for (const inst of block.instructions) {
          curr = this.transferFn(inst, curr, blockCollector);
          if (this.domain.isBottom(curr)) break;
        }
      }
    }

    // 4. Optional SMT Witness-Guided Refinement Pass on `potential_bug` checks
    if (witnessRefiner) {
      for (let i = 0; i < checks.length; i++) {
        const c = checks[i]!;
        if (c.verdict === "potential_bug") {
          const bId = checkBlockMap.get(c);
          const bState = bId !== undefined ? inStates.get(bId) : undefined;
          if (bState) {
            checks[i] = witnessRefiner.refine(c, bState, this.cfg);
          }
        }
      }
    }

    // Tally verification metrics
    let provenSafe = 0;
    let definiteBug = 0;
    let potentialBug = 0;
    let deadCode = 0;

    for (const [, inState] of inStates) {
      if (this.domain.isBottom(inState)) {
        deadCode++;
      }
    }

    for (const c of checks) {
      if (c.verdict === "proven_safe") provenSafe++;
      else if (c.verdict === "definite_bug") definiteBug++;
      else if (c.verdict === "potential_bug") potentialBug++;
      else if (c.verdict === "dead_code") deadCode++;
    }

    return {
      provenSafeCount: provenSafe,
      definiteBugCount: definiteBug,
      potentialBugCount: potentialBug,
      deadCodeBlockCount: deadCode,
      checks,
      blockEntryStates: inStates,
      blockExitStates: outStates,
    };
  }
}
