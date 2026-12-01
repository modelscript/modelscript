// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Multi-Dimensional Vector Causalization Graph (`VectorCausalizationGraph`),
 * implementing `VectorMatching` and `VectorTarjan`.
 */

import { Causality, type DAEBuilder, EqKind, ExprKind, Variability } from "../../dae/wasm_dae.js";
import { MultiInterval, SBGInterval } from "./intervals.js";
import { SBGSet } from "./set.js";
import {
  extractRangeInterval,
  getSubscriptArgs,
  parseAffineSubscriptExpr,
  usageEquationToUnknownMDI,
  usageUnknownToEquationMDI,
  type VectorCausalizationEdge,
  type VectorCausalizedBlock,
  type VectorEquationVertex,
  type VectorUnknownVertex,
  type VectorUsage,
} from "./vector_usage.js";

/**
 * Multi-Dimensional Vector Causalization Graph (`VectorCausalizationGraph`),
 * implementing `VectorMatching` (`dfs_matching` + `heuristica_inicial`) and
 * `VectorTarjan` (`GetConnectedComponent` + `TestBreak` / `CanCausalize`).
 */
export class VectorCausalizationGraph {
  public readonly arena: DAEBuilder;
  public readonly equations: VectorEquationVertex[] = [];
  public readonly unknowns: VectorUnknownVertex[] = [];
  public readonly edges: VectorCausalizationEdge[] = [];
  private readonly unkByName = new Map<string, VectorUnknownVertex>();
  private readonly edgesByEq = new Map<number, VectorCausalizationEdge[]>();
  private readonly edgesByUnk = new Map<number, VectorCausalizationEdge[]>();

  constructor(arena: DAEBuilder) {
    this.arena = arena;
    this.buildFromArena();
  }

  private buildFromArena(): void {
    const arena = this.arena;

    // 1. Collect all differentiated base variable names so we know which variables are states vs algebraic
    const differentiatedBaseNames = new Set<string>();
    const scanForDer = (exprId: number): void => {
      if (exprId < 0) return;
      const k = arena.getExprKind(exprId);
      if (k === ExprKind.Der) {
        const arg = arena.getExprData1(exprId);
        if (arg >= 0) {
          const ak = arena.getExprKind(arg);
          if (ak === ExprKind.Name) {
            const nm = arena.interner.resolve(arena.getExprData1(arg));
            if (nm) differentiatedBaseNames.add(nm.split("[")[0]!);
          } else if (ak === ExprKind.Subscript) {
            const base = arena.getExprData1(arg);
            if (base >= 0 && arena.getExprKind(base) === ExprKind.Name) {
              const nm = arena.interner.resolve(arena.getExprData1(base));
              if (nm) differentiatedBaseNames.add(nm);
            }
          }
        }
        return;
      }
      if (k === ExprKind.Binary) {
        scanForDer(arena.getExprLeft(exprId));
        scanForDer(arena.getExprRight(exprId));
      } else if (k === ExprKind.Unary || k === ExprKind.Negate) {
        scanForDer(arena.getExprLeft(exprId));
      } else if (k === ExprKind.IfElse) {
        scanForDer(arena.getExprData1(exprId));
        scanForDer(arena.getExprLeft(exprId));
        scanForDer(arena.getExprRight(exprId));
      } else if (k === ExprKind.Call) {
        const argc = arena.getExprRight(exprId);
        for (let i = 0; i < argc; i++) {
          scanForDer(i === 0 ? arena.getExprLeft(exprId) : arena.getExprLeft(exprId + i));
        }
      }
    };

    for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
      if (arena.isEqRemoved(eqIdx)) continue;
      const kind = arena.getEqKind(eqIdx);
      if (kind === EqKind.Simple) {
        scanForDer(arena.getEqLhs(eqIdx));
        scanForDer(arena.getEqRhs(eqIdx));
      } else if (kind === EqKind.For) {
        const meta = arena.getForEquationMeta(eqIdx);
        if (meta) {
          for (const b of meta.bodyEquations) {
            scanForDer(b.lhsExprId);
            scanForDer(b.rhsExprId);
          }
        }
      }
    }

    // 2. Register unknown vertices (algebraic variables and state derivatives)
    for (let vIdx = 0; vIdx < arena.varCount; vIdx++) {
      if (arena.isVarRemoved(vIdx)) continue;
      const variability = arena.getVarVariability(vIdx);
      const causality = arena.getVarCausality(vIdx);
      if (
        variability === Variability.Parameter ||
        variability === Variability.Constant ||
        causality === Causality.Input
      ) {
        continue;
      }
      const rawName = arena.getVarName(vIdx);
      if (rawName === "time") continue;

      const shape = arena.getVarShape(vIdx);
      const domain =
        shape.length > 0
          ? new MultiInterval(shape.map((dim) => new SBGInterval(1, 1, Math.max(1, dim))))
          : new MultiInterval([new SBGInterval(1, 1, 1)]);

      if (differentiatedBaseNames.has(rawName)) {
        // State variable: its derivative `der(rawName)` is the unknown in ODE causalization
        const derName = `der(${rawName})`;
        if (!this.unkByName.has(derName)) {
          const uVertex: VectorUnknownVertex = {
            id: this.unknowns.length,
            arenaVarIdx: vIdx,
            name: derName,
            isDerivative: true,
            domain,
          };
          this.unknowns.push(uVertex);
          this.unkByName.set(derName, uVertex);
          this.edgesByUnk.set(uVertex.id, []);
        }
      } else if (!this.unkByName.has(rawName)) {
        const uVertex: VectorUnknownVertex = {
          id: this.unknowns.length,
          arenaVarIdx: vIdx,
          name: rawName,
          isDerivative: rawName.startsWith("der("),
          domain,
        };
        this.unknowns.push(uVertex);
        this.unkByName.set(rawName, uVertex);
        this.edgesByUnk.set(uVertex.id, []);
      }
    }

    // 3. Register equation vertices and extract `VectorUsage` edges
    for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
      if (arena.isEqRemoved(eqIdx)) continue;
      const kind = arena.getEqKind(eqIdx);
      if (kind === EqKind.Simple) {
        const lhs = arena.getEqLhs(eqIdx);
        const rhs = arena.getEqRhs(eqIdx);
        const eqVertex: VectorEquationVertex = {
          id: this.equations.length,
          arenaEqIdx: eqIdx,
          isForEq: false,
          iteratorName: null,
          domain: new MultiInterval([new SBGInterval(1, 1, 1)]),
          bodyLhsExprId: lhs,
          bodyRhsExprId: rhs,
        };
        this.equations.push(eqVertex);
        this.edgesByEq.set(eqVertex.id, []);
        this.extractEquationUsages(eqVertex, lhs, rhs);
      } else if (kind === EqKind.For) {
        const meta = arena.getForEquationMeta(eqIdx);
        if (!meta) continue;
        const rangeIv = extractRangeInterval(arena, meta.rangeExprId);
        if (!rangeIv || rangeIv.isEmpty()) continue;
        const iterName = arena.interner.resolve(meta.indexNameId) ?? "i";
        for (const bodyEq of meta.bodyEquations) {
          if (bodyEq.kind !== EqKind.Simple) continue;
          const eqVertex: VectorEquationVertex = {
            id: this.equations.length,
            arenaEqIdx: eqIdx,
            isForEq: true,
            iteratorName: iterName,
            domain: new MultiInterval([rangeIv]),
            bodyLhsExprId: bodyEq.lhsExprId,
            bodyRhsExprId: bodyEq.rhsExprId,
          };
          this.equations.push(eqVertex);
          this.edgesByEq.set(eqVertex.id, []);
          this.extractEquationUsages(eqVertex, bodyEq.lhsExprId, bodyEq.rhsExprId);
        }
      }
    }
  }

  private extractEquationUsages(eqVertex: VectorEquationVertex, lhsId: number, rhsId: number): void {
    const arena = this.arena;
    const usagesByUnk = new Map<number, VectorUsage[]>();

    const addUsage = (unk: VectorUnknownVertex, usage: VectorUsage) => {
      let list = usagesByUnk.get(unk.id);
      if (!list) {
        list = [];
        usagesByUnk.set(unk.id, list);
      }
      // Deduplicate identical affine offsets on the same unknown
      const duplicate = list.some(
        (u) =>
          u.isLoopIndexed.length === usage.isLoopIndexed.length &&
          u.isLoopIndexed.every((v, idx) => v === usage.isLoopIndexed[idx]) &&
          u.coeff.every((v, idx) => v === usage.coeff[idx]) &&
          u.offset.every((v, idx) => v === usage.offset[idx]),
      );
      if (!duplicate) {
        list.push(usage);
      }
    };

    const visit = (exprId: number, inDer: boolean): void => {
      if (exprId < 0) return;
      const k = arena.getExprKind(exprId);
      if (k === ExprKind.Der) {
        visit(arena.getExprData1(exprId), true);
        return;
      }
      if (k === ExprKind.Subscript) {
        const { baseExprId, subIds } = getSubscriptArgs(arena, exprId);
        if (baseExprId >= 0 && arena.getExprKind(baseExprId) === ExprKind.Name) {
          const baseName = arena.interner.resolve(arena.getExprData1(baseExprId)) ?? "";
          const lookupName = inDer ? `der(${baseName})` : baseName;
          const unk = this.unkByName.get(lookupName);
          if (unk) {
            const isLoopIndexed: boolean[] = [];
            const coeff: number[] = [];
            const offset: number[] = [];
            let valid = true;
            for (const sId of subIds) {
              const parsed = parseAffineSubscriptExpr(arena, sId, eqVertex.iteratorName);
              if (!parsed) {
                valid = false;
                break;
              }
              isLoopIndexed.push(parsed.isLoopIndexed);
              coeff.push(parsed.coeff);
              offset.push(parsed.offset);
            }
            if (valid) {
              addUsage(unk, {
                varIdx: unk.arenaVarIdx,
                varName: unk.name,
                isDerivative: inDer,
                isLoopIndexed,
                coeff,
                offset,
                exprId,
              });
            }
          }
        }
        for (const sId of subIds) visit(sId, false);
        return;
      }
      if (k === ExprKind.Name) {
        const rawName = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
        if (rawName === eqVertex.iteratorName) return;
        // Check if scalarized subscript syntax `u[3]` was interned as a Name
        const bracketIdx = rawName.indexOf("[");
        if (bracketIdx > 0 && rawName.endsWith("]")) {
          const baseName = rawName.slice(0, bracketIdx);
          const idxStr = rawName.slice(bracketIdx + 1, -1);
          const idxVal = Number.parseInt(idxStr, 10);
          const lookupName = inDer ? `der(${baseName})` : baseName;
          const unk = this.unkByName.get(lookupName);
          if (unk && Number.isInteger(idxVal)) {
            addUsage(unk, {
              varIdx: unk.arenaVarIdx,
              varName: unk.name,
              isDerivative: inDer,
              isLoopIndexed: [false],
              coeff: [0],
              offset: [idxVal],
              exprId,
            });
            return;
          }
        }
        const lookupName = inDer ? `der(${rawName})` : rawName;
        const unk = this.unkByName.get(lookupName);
        if (unk) {
          addUsage(unk, {
            varIdx: unk.arenaVarIdx,
            varName: unk.name,
            isDerivative: inDer,
            isLoopIndexed: [],
            coeff: [],
            offset: [],
            exprId,
          });
        }
        return;
      }
      if (k === ExprKind.Binary) {
        visit(arena.getExprLeft(exprId), false);
        visit(arena.getExprRight(exprId), false);
      } else if (k === ExprKind.Unary || k === ExprKind.Negate) {
        visit(arena.getExprLeft(exprId), false);
      } else if (k === ExprKind.IfElse) {
        visit(arena.getExprData1(exprId), false);
        visit(arena.getExprLeft(exprId), false);
        visit(arena.getExprRight(exprId), false);
      } else if (k === ExprKind.Call) {
        const argc = arena.getExprRight(exprId);
        for (let i = 0; i < argc; i++) {
          visit(i === 0 ? arena.getExprLeft(exprId) : arena.getExprLeft(exprId + i), false);
        }
      }
    };

    visit(lhsId, false);
    visit(rhsId, false);

    for (const [unkId, usages] of usagesByUnk) {
      const edge: VectorCausalizationEdge = {
        id: this.edges.length,
        eqVertexId: eqVertex.id,
        unkVertexId: unkId,
        usages,
        matchedPairs: [],
      };
      this.edges.push(edge);
      this.edgesByEq.get(eqVertex.id)!.push(edge);
      this.edgesByUnk.get(unkId)!.push(edge);
    }
  }

  /**
   * Executes Multi-Dimensional Vector Matching (`VectorMatching::dfs_matching` + `heuristica_inicial`
   * from `multidim_vector_matching.cpp`).
   *
   * Matches equation `MultiInterval` domains against unknown `MultiInterval` domains,
   * automatically partitioning unknown/equation `MDI`s when boundary equations cover
   * sub-intervals (e.g. `[1:1]` vs `[2:N]`).
   */
  runVectorMatching(): { isFullMatch: boolean; unmatchedEquations: { eqId: number; rem: SBGSet }[] } {
    for (const e of this.edges) {
      e.matchedPairs = [];
    }

    // Track unmatched set per equation vertex and per unknown vertex
    const unmatchedEq = new Map<number, SBGSet>();
    const unmatchedUnk = new Map<number, SBGSet>();
    for (const eq of this.equations) {
      unmatchedEq.set(eq.id, SBGSet.fromMDI(eq.domain));
    }
    for (const unk of this.unknowns) {
      unmatchedUnk.set(unk.id, SBGSet.fromMDI(unk.domain));
    }

    // Phase 1: `heuristica_inicial` — prioritize equations with fewer incident edges (e.g., boundary equations)
    const eqOrder = [...this.equations].sort((a, b) => {
      const degA = this.edgesByEq.get(a.id)?.length ?? 0;
      const degB = this.edgesByEq.get(b.id)?.length ?? 0;
      if (degA !== degB) return degA - degB;
      return a.domain.size() - b.domain.size();
    });

    for (const eq of eqOrder) {
      let remEqSet = unmatchedEq.get(eq.id)!;
      if (remEqSet.isEmpty()) continue;
      const incEdges = this.edgesByEq.get(eq.id) ?? [];
      for (const edge of incEdges) {
        if (remEqSet.isEmpty()) break;
        const unk = this.unknowns[edge.unkVertexId]!;
        let remUnkSet = unmatchedUnk.get(unk.id)!;
        if (remUnkSet.isEmpty()) continue;

        for (const usage of edge.usages) {
          if (remEqSet.isEmpty() || remUnkSet.isEmpty()) break;
          for (const eqAtom of [...remEqSet.atoms]) {
            const neededUnkMdi = usageEquationToUnknownMDI(eqAtom, usage);
            const availUnk = remUnkSet.cap(SBGSet.fromMDI(neededUnkMdi));
            if (availUnk.isEmpty()) continue;
            for (const availAtom of availUnk.atoms) {
              const matchedEqAtom = usageUnknownToEquationMDI(availAtom, eqAtom, usage);
              if (!matchedEqAtom.isEmpty()) {
                const matchedUnkAtom = usageEquationToUnknownMDI(matchedEqAtom, usage);
                edge.matchedPairs.push({
                  eqMdi: matchedEqAtom,
                  unkMdi: matchedUnkAtom,
                  usage,
                });
                remEqSet = remEqSet.diff(SBGSet.fromMDI(matchedEqAtom));
                remUnkSet = remUnkSet.diff(SBGSet.fromMDI(matchedUnkAtom));
                unmatchedEq.set(eq.id, remEqSet);
                unmatchedUnk.set(unk.id, remUnkSet);
              }
            }
          }
        }
      }
    }

    // Phase 2: Augmenting DFS with `MDI` splitting (`VectorMatching::DFS(v, mdi)`)
    const tryAugmentEqMdi = (
      eqId: number,
      eqMdi: MultiInterval,
      visitedUnk: { unkId: number; mdi: MultiInterval }[],
    ): boolean => {
      let remaining: MultiInterval[] = [eqMdi];
      const incEdges = this.edgesByEq.get(eqId) ?? [];

      for (const edge of incEdges) {
        const unkId = edge.unkVertexId;
        for (const usage of edge.usages) {
          const nextRemaining: MultiInterval[] = [];
          for (const reqEqMdi of remaining) {
            const targetUnkMdi = usageEquationToUnknownMDI(reqEqMdi, usage);
            if (targetUnkMdi.isEmpty()) {
              nextRemaining.push(reqEqMdi);
              continue;
            }
            // Subtract any already-visited unknown sub-intervals in the current DFS path
            let candidateUnkSet = SBGSet.fromMDI(targetUnkMdi);
            for (const v of visitedUnk) {
              if (v.unkId === unkId) {
                candidateUnkSet = candidateUnkSet.diff(SBGSet.fromMDI(v.mdi));
              }
            }
            if (candidateUnkSet.isEmpty()) {
              nextRemaining.push(reqEqMdi);
              continue;
            }

            // 2a. First match directly against any free unknown portion
            const freeUnk = unmatchedUnk.get(unkId)!.cap(candidateUnkSet);
            let unsettledEqSet = SBGSet.fromMDI(reqEqMdi);
            for (const freeAtom of freeUnk.atoms) {
              const eqSub = usageUnknownToEquationMDI(freeAtom, reqEqMdi, usage);
              if (!eqSub.isEmpty()) {
                const unkSub = usageEquationToUnknownMDI(eqSub, usage);
                edge.matchedPairs.push({ eqMdi: eqSub, unkMdi: unkSub, usage });
                unmatchedEq.set(eqId, unmatchedEq.get(eqId)!.diff(SBGSet.fromMDI(eqSub)));
                unmatchedUnk.set(unkId, unmatchedUnk.get(unkId)!.diff(SBGSet.fromMDI(unkSub)));
                unsettledEqSet = unsettledEqSet.diff(SBGSet.fromMDI(eqSub));
              }
            }

            // 2b. For still-unsettled portions, try displacing existing matches on `unkId`
            if (!unsettledEqSet.isEmpty()) {
              const otherEdges = this.edgesByUnk.get(unkId) ?? [];
              for (const unsettledEqAtom of [...unsettledEqSet.atoms]) {
                const neededUnk = usageEquationToUnknownMDI(unsettledEqAtom, usage);
                for (const otherEdge of otherEdges) {
                  for (let pIdx = 0; pIdx < otherEdge.matchedPairs.length; pIdx++) {
                    const pair = otherEdge.matchedPairs[pIdx]!;
                    const overlapUnk = neededUnk.cap(pair.unkMdi);
                    if (overlapUnk.isEmpty()) continue;

                    // Avoid cycle on the same unknown interval
                    const alreadyVisited = visitedUnk.some(
                      (v) => v.unkId === unkId && !v.mdi.cap(overlapUnk).isEmpty(),
                    );
                    if (alreadyVisited) continue;

                    const displacedEqMdi = usageUnknownToEquationMDI(overlapUnk, pair.eqMdi, pair.usage);
                    if (displacedEqMdi.isEmpty()) continue;

                    const canReassign = tryAugmentEqMdi(otherEdge.eqVertexId, displacedEqMdi, [
                      ...visitedUnk,
                      { unkId, mdi: overlapUnk },
                    ]);
                    if (canReassign) {
                      // Split `pair` around `displacedEqMdi`
                      const leftoverEqMdis = pair.eqMdi.diff(displacedEqMdi);
                      otherEdge.matchedPairs.splice(pIdx, 1);
                      pIdx--;
                      for (const leftEq of leftoverEqMdis) {
                        otherEdge.matchedPairs.push({
                          eqMdi: leftEq,
                          unkMdi: usageEquationToUnknownMDI(leftEq, pair.usage),
                          usage: pair.usage,
                        });
                      }

                      // Assign `overlapUnk` to `(edge, usage)`
                      const gainedEqMdi = usageUnknownToEquationMDI(overlapUnk, unsettledEqAtom, usage);
                      const gainedUnkMdi = usageEquationToUnknownMDI(gainedEqMdi, usage);
                      edge.matchedPairs.push({
                        eqMdi: gainedEqMdi,
                        unkMdi: gainedUnkMdi,
                        usage,
                      });
                      unmatchedEq.set(eqId, unmatchedEq.get(eqId)!.diff(SBGSet.fromMDI(gainedEqMdi)));
                      unsettledEqSet = unsettledEqSet.diff(SBGSet.fromMDI(gainedEqMdi));
                      break;
                    }
                  }
                }
              }
            }

            nextRemaining.push(...unsettledEqSet.atoms);
          }
          remaining = nextRemaining;
          if (remaining.length === 0) return true;
        }
      }

      return remaining.length === 0;
    };

    for (const eq of this.equations) {
      const rem = unmatchedEq.get(eq.id)!;
      if (rem.isEmpty()) continue;
      for (const atom of [...rem.atoms]) {
        tryAugmentEqMdi(eq.id, atom, []);
      }
    }

    const unmatchedList: { eqId: number; rem: SBGSet }[] = [];
    for (const eq of this.equations) {
      const rem = unmatchedEq.get(eq.id)!;
      if (!rem.isEmpty()) {
        unmatchedList.push({ eqId: eq.id, rem });
      }
    }

    return {
      isFullMatch: unmatchedList.length === 0,
      unmatchedEquations: unmatchedList,
    };
  }

  /**
   * Computes the topological / BLT causalization order over the matched `VectorCausalizationGraph`
   * using Set-Based / Vector Tarjan SCC (`VectorTarjan::GetConnectedComponent` and
   * `CausalizationStrategyVector::CanCausalize` / `TestBreak`).
   */
  runVectorTarjan(): VectorCausalizedBlock[] {
    // Flatten matched `(eqVertexId, eqMdi, unkVertexId, unkMdi, usage)` slices into fine-grained
    // vector nodes; if a `For` equation has a recurrence stencil (e.g. `u[i]` depends on `u[i-1]`),
    // `VectorTarjan` preserves the `For` loop when the recurrence is causal (forward `i-1` or backward `i+1`).
    interface MatchedSlice {
      id: number;
      eqVertexId: number;
      unkVertexId: number;
      eqMdi: MultiInterval;
      unkMdi: MultiInterval;
      usage: VectorUsage;
    }

    const slices: MatchedSlice[] = [];
    for (const edge of this.edges) {
      for (const pair of edge.matchedPairs) {
        slices.push({
          id: slices.length,
          eqVertexId: edge.eqVertexId,
          unkVertexId: edge.unkVertexId,
          eqMdi: pair.eqMdi,
          unkMdi: pair.unkMdi,
          usage: pair.usage,
        });
      }
    }

    // Build dependency graph between slices: slice A depends on slice B if equation of A
    // uses an unknown slice solved by B (excluding A's own matched unknown at the same index).
    const deps = new Map<number, Set<number>>();
    for (const s of slices) deps.set(s.id, new Set());

    for (const sA of slices) {
      const incEdges = this.edgesByEq.get(sA.eqVertexId) ?? [];
      for (const e of incEdges) {
        for (const u of e.usages) {
          const accessedUnkMdi = usageEquationToUnknownMDI(sA.eqMdi, u);
          for (const sB of slices) {
            if (sB.unkVertexId !== e.unkVertexId) continue;
            const overlap = accessedUnkMdi.cap(sB.unkMdi);
            if (overlap.isEmpty()) continue;
            if (sA.id === sB.id) {
              // Self-dependency across loop iterations (e.g. stencil `x[i] = f(x[i-1])`)
              // is causal in forward or backward loop sweep, not a simultaneous algebraic loop
              continue;
            }
            deps.get(sA.id)!.add(sB.id);
          }
        }
      }
    }

    // Run Tarjan's SCC algorithm on the slice dependency graph
    let index = 0;
    const indices = new Map<number, number>();
    const lowlink = new Map<number, number>();
    const onStack = new Set<number>();
    const stack: number[] = [];
    const sccs: MatchedSlice[][] = [];

    const strongconnect = (v: number): void => {
      indices.set(v, index);
      lowlink.set(v, index);
      index++;
      stack.push(v);
      onStack.add(v);

      for (const w of deps.get(v) ?? []) {
        if (!indices.has(w)) {
          strongconnect(w);
          lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
        } else if (onStack.has(w)) {
          lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
        }
      }

      if (lowlink.get(v) === indices.get(v)) {
        const comp: MatchedSlice[] = [];
        while (stack.length > 0) {
          const w = stack.pop()!;
          onStack.delete(w);
          comp.push(slices[w]!);
          if (w === v) break;
        }
        sccs.push(comp);
      }
    };

    for (const s of slices) {
      if (!indices.has(s.id)) {
        strongconnect(s.id);
      }
    }

    return sccs.map((comp) => {
      if (comp.length === 1) {
        const s = comp[0]!;
        const eqV = this.equations[s.eqVertexId]!;
        return {
          eqVertexIds: [s.eqVertexId],
          arenaEqIndices: [eqV.arenaEqIdx],
          unkVertexIds: [s.unkVertexId],
          eqMdi: s.eqMdi,
          unkMdi: s.unkMdi,
          usage: s.usage,
          isAlgebraicLoop: false,
        };
      }
      const eqVertexIds = Array.from(new Set(comp.map((s) => s.eqVertexId)));
      const arenaEqIndices = Array.from(new Set(comp.map((s) => this.equations[s.eqVertexId]!.arenaEqIdx)));
      const unkVertexIds = Array.from(new Set(comp.map((s) => s.unkVertexId)));
      return {
        eqVertexIds,
        arenaEqIndices,
        unkVertexIds,
        eqMdi: comp[0]!.eqMdi,
        unkMdi: comp[0]!.unkMdi,
        isAlgebraicLoop: true,
      };
    });
  }
}
