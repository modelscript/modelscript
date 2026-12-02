// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Multi-File Interprocedural Call-Graph Fixpoint Solver.
 *
 * Implements Tarjan's Strongly Connected Component (SCC) decomposition for
 * bottom-up topological analysis of call graphs, and Cousot-style interval /
 * points-to summary widening to fixpoint for cyclic / mutually-recursive SCCs.
 */

import { NumericalInterval } from "./interval_domain.js";
import { equalsPtrValue, widenPtrValues, type AbstractPtrValue } from "./memory_store_domain.js";
import { FunctionSummaryRegistry, type FunctionSummary, type ParamContract } from "./witness_refiner.js";

export interface CallGraphNode {
  /** Unique routine/function identifier in the call graph. */
  readonly id: string;
  /** Outgoing call edges (IDs of callees invoked by this routine). */
  readonly callees: readonly string[];
}

export interface InterproceduralRoutineAnalysis<D = unknown> {
  /** Updated function summary produced by analyzing this routine. */
  readonly summary?: FunctionSummary | undefined;
  /** Optional additional summaries produced while analyzing this routine. */
  readonly extraSummaries?: readonly FunctionSummary[] | undefined;
  /** Diagnostics emitted while analyzing this routine. */
  readonly diagnostics: readonly D[];
}

export interface InterproceduralRoutineNode<D = unknown> extends CallGraphNode {
  /** Source file URI containing this routine. */
  readonly fileUri: string;
  /** Optional key used in `FunctionSummaryRegistry` (defaults to `id`). */
  readonly summaryName?: string | undefined;
  /** Callback that analyzes this routine under the current `FunctionSummaryRegistry`. */
  readonly analyze: (summaries: FunctionSummaryRegistry) => InterproceduralRoutineAnalysis<D>;
}

export interface InterproceduralFixpointOptions {
  /** Maximum widening iterations per cyclic SCC (default: 8). */
  readonly maxSccIterations?: number | undefined;
  /** Optional widening jump thresholds for interval stabilization. */
  readonly wideningThresholds?: readonly number[] | undefined;
}

export interface InterproceduralFixpointResult<D = unknown> {
  readonly summaries: FunctionSummaryRegistry;
  readonly diagnosticsByFile: Map<string, D[]>;
  readonly sccOrder: string[][];
  readonly iterations: number;
  readonly converged: boolean;
}

const DEFAULT_WIDENING_THRESHOLDS: readonly number[] = [-100, -1, 0, 1, 10, 100];

/**
 * Computes Strongly Connected Components (SCCs) of a call graph using Tarjan's algorithm.
 * Returns SCCs in bottom-up topological order (callees before callers).
 */
export function computeCallGraphSccs(nodes: readonly CallGraphNode[]): string[][] {
  const nodeIds: string[] = [];
  const adj = new Map<string, string[]>();

  for (const node of nodes) {
    let list = adj.get(node.id);
    if (!list) {
      nodeIds.push(node.id);
      list = [];
      adj.set(node.id, list);
    }
    for (const callee of node.callees) {
      if (!list.includes(callee)) {
        list.push(callee);
      }
    }
  }

  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  function strongConnect(v: string): void {
    indices.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex++;
    stack.push(v);
    onStack.add(v);

    const neighbors = adj.get(v) ?? [];
    for (const w of neighbors) {
      if (!adj.has(w)) {
        // Ignore external / unresolved callees outside the workspace graph
        continue;
      }
      if (!indices.has(w)) {
        strongConnect(w);
        const lowV = lowlink.get(v) ?? 0;
        const lowW = lowlink.get(w) ?? 0;
        if (lowW < lowV) {
          lowlink.set(v, lowW);
        }
      } else if (onStack.has(w)) {
        const lowV = lowlink.get(v) ?? 0;
        const idxW = indices.get(w) ?? 0;
        if (idxW < lowV) {
          lowlink.set(v, idxW);
        }
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop();
        if (w === undefined) break;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      sccs.push(scc);
    }
  }

  for (const id of nodeIds) {
    if (!indices.has(id)) {
      strongConnect(id);
    }
  }

  return sccs;
}

function widenParamContract(prev: ParamContract, next: ParamContract, thresholds?: number[]): ParamContract {
  let requiredInterval = next.requiredInterval;
  if (prev.requiredInterval && next.requiredInterval) {
    requiredInterval = prev.requiredInterval.widen(next.requiredInterval, thresholds);
  } else {
    requiredInterval = next.requiredInterval ?? prev.requiredInterval;
  }
  return {
    ...next,
    ...(requiredInterval !== undefined ? { requiredInterval } : {}),
    ...(prev.requiresNonNull || next.requiresNonNull ? { requiresNonNull: true } : {}),
    ...(prev.isFreedByCallee || next.isFreedByCallee ? { isFreedByCallee: true } : {}),
  };
}

/**
 * Widens `prev` with `next` across return interval, pointer nullability, and parameter contracts.
 */
export function widenFunctionSummary(
  prev: FunctionSummary,
  next: FunctionSummary,
  thresholds: readonly number[] | undefined = DEFAULT_WIDENING_THRESHOLDS,
): FunctionSummary {
  const threshArr = thresholds && thresholds.length > 0 ? [...thresholds] : undefined;

  let returnInterval: NumericalInterval | undefined;
  if (prev.returnInterval && next.returnInterval) {
    returnInterval = prev.returnInterval.widen(next.returnInterval, threshArr);
  } else {
    returnInterval = next.returnInterval ?? prev.returnInterval;
  }

  let returnPtr: AbstractPtrValue | undefined;
  if (prev.returnPtr && next.returnPtr) {
    returnPtr = widenPtrValues(prev.returnPtr, next.returnPtr, threshArr);
  } else {
    returnPtr = next.returnPtr ?? prev.returnPtr;
  }

  const params: ParamContract[] = next.params.map((np, i) => {
    const pp = prev.params[i];
    return pp ? widenParamContract(pp, np, threshArr) : np;
  });

  const language = next.language ?? prev.language;
  const indexBase = next.indexBase ?? prev.indexBase;

  return {
    name: next.name,
    ...(language !== undefined ? { language } : {}),
    params,
    ...(returnInterval !== undefined ? { returnInterval } : {}),
    ...(returnPtr !== undefined ? { returnPtr } : {}),
    ...(indexBase !== undefined ? { indexBase } : {}),
  };
}

function paramContractsEqual(a: ParamContract, b: ParamContract): boolean {
  if (a.name !== b.name || a.index !== b.index) return false;
  if (Boolean(a.requiresNonNull) !== Boolean(b.requiresNonNull)) return false;
  if (Boolean(a.isFreedByCallee) !== Boolean(b.isFreedByCallee)) return false;
  if (a.requiredMinArraySize !== b.requiredMinArraySize) return false;
  if (Boolean(a.requiredInterval) !== Boolean(b.requiredInterval)) return false;
  if (a.requiredInterval && b.requiredInterval && !a.requiredInterval.equals(b.requiredInterval)) {
    return false;
  }
  return true;
}

/**
 * Structural equality between two `FunctionSummary` values for fixpoint convergence checks.
 */
export function functionSummaryEquals(a: FunctionSummary | undefined, b: FunctionSummary | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.name !== b.name) return false;
  if (Boolean(a.returnInterval) !== Boolean(b.returnInterval)) return false;
  if (a.returnInterval && b.returnInterval && !a.returnInterval.equals(b.returnInterval)) {
    return false;
  }
  if (Boolean(a.returnPtr) !== Boolean(b.returnPtr)) return false;
  if (a.returnPtr && b.returnPtr && !equalsPtrValue(a.returnPtr, b.returnPtr)) {
    return false;
  }
  if (a.params.length !== b.params.length) return false;
  for (let i = 0; i < a.params.length; i++) {
    const pa = a.params[i];
    const pb = b.params[i];
    if (!pa || !pb || !paramContractsEqual(pa, pb)) return false;
  }
  return true;
}

/**
 * Solves interprocedural summaries across a multi-file call graph:
 *   1. Decomposes the call graph into SCCs in bottom-up topological order.
 *   2. Analyzes acyclic / leaf SCCs once (callees before callers).
 *   3. Iterates cyclic / mutually-recursive SCCs to fixpoint using `FunctionSummary`
 *      interval widening (capped at `maxSccIterations`, default 8).
 */
export class InterproceduralFixpointSolver<D = unknown> {
  private readonly maxSccIterations: number;
  private readonly wideningThresholds: readonly number[] | undefined;

  constructor(options: InterproceduralFixpointOptions = {}) {
    this.maxSccIterations = Math.max(1, options.maxSccIterations ?? 8);
    this.wideningThresholds = options.wideningThresholds ?? DEFAULT_WIDENING_THRESHOLDS;
  }

  solve(
    nodes: readonly InterproceduralRoutineNode<D>[],
    initialSummaries?: FunctionSummaryRegistry,
  ): InterproceduralFixpointResult<D> {
    const nodeMap = new Map<string, InterproceduralRoutineNode<D>>();
    const diagnosticsByFile = new Map<string, D[]>();

    for (const node of nodes) {
      nodeMap.set(node.id, node);
      if (!diagnosticsByFile.has(node.fileUri)) {
        diagnosticsByFile.set(node.fileUri, []);
      }
    }

    const sccOrder = computeCallGraphSccs(nodes);
    const summaries = new FunctionSummaryRegistry();
    if (initialSummaries) {
      for (const s of initialSummaries.all()) {
        summaries.register(s);
      }
    }

    const finalDiagnosticsByNode = new Map<string, readonly D[]>();
    let totalIterations = 0;
    let converged = true;

    for (const scc of sccOrder) {
      const firstId = scc[0];
      const firstNode = firstId !== undefined ? nodeMap.get(firstId) : undefined;
      const isCyclic =
        scc.length > 1 ||
        (scc.length === 1 && firstId !== undefined && (firstNode?.callees.includes(firstId) ?? false));

      if (!isCyclic) {
        totalIterations += 1;
        if (firstNode) {
          const result = firstNode.analyze(summaries);
          if (result.summary) {
            summaries.register(result.summary);
          }
          if (result.extraSummaries) {
            for (const extra of result.extraSummaries) {
              summaries.register(extra);
            }
          }
          finalDiagnosticsByNode.set(firstNode.id, result.diagnostics);
        }
        continue;
      }

      // Pre-seed cyclic SCC members with BOTTOM summaries so first-pass recursive edges
      // do not prematurely fall back to TOP.
      for (const nodeId of scc) {
        const node = nodeMap.get(nodeId);
        if (!node) continue;
        const summaryKey = node.summaryName ?? node.id;
        if (!summaries.has(summaryKey)) {
          summaries.register({
            name: summaryKey,
            params: [],
            returnInterval: NumericalInterval.BOTTOM,
          });
        }
      }

      let sccConverged = false;
      for (let iter = 0; iter < this.maxSccIterations; iter++) {
        totalIterations += 1;
        let sccChanged = false;

        for (const nodeId of scc) {
          const node = nodeMap.get(nodeId);
          if (!node) continue;
          const summaryKey = node.summaryName ?? node.id;
          const prevSummary = summaries.get(summaryKey);
          const result = node.analyze(summaries);
          finalDiagnosticsByNode.set(node.id, result.diagnostics);

          if (result.extraSummaries) {
            for (const extra of result.extraSummaries) {
              summaries.register(extra);
            }
          }

          if (result.summary) {
            const nextSummary = prevSummary
              ? widenFunctionSummary(prevSummary, result.summary, this.wideningThresholds)
              : result.summary;
            summaries.register(nextSummary);
            if (!functionSummaryEquals(prevSummary, nextSummary)) {
              sccChanged = true;
            }
          }
        }

        if (!sccChanged) {
          sccConverged = true;
          break;
        }
      }

      if (!sccConverged) {
        converged = false;
      }
    }

    for (const node of nodes) {
      const diags = finalDiagnosticsByNode.get(node.id);
      if (!diags || diags.length === 0) continue;
      const bucket = diagnosticsByFile.get(node.fileUri);
      if (bucket) {
        bucket.push(...diags);
      } else {
        diagnosticsByFile.set(node.fileUri, [...diags]);
      }
    }

    return {
      summaries,
      diagnosticsByFile,
      sccOrder,
      iterations: totalIterations,
      converged,
    };
  }
}
