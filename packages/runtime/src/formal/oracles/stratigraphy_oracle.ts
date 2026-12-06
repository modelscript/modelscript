// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Archaeological Stratigraphy Theory Oracle (Harris Matrix Verification).
 *
 * Verifies stratigraphic sequences across archaeological contexts:
 *   1. Harris Matrix DAG acyclicity (including self-loops and `equalContext` equivalence-collapsed cycles).
 *   2. Transitive reduction helper (`computeHarrisTransitiveReduction`).
 *   3. Chronological inversion checks (upper or cutting units cannot strictly predate lower/cut units).
 */

import type { ConflictClause, SharedEquality, TheoryLiteral, TheoryOracle } from "../theory_coordinator.js";
import { hasSharedEqualityWithLiteral, retainSharedEqualitiesWithoutLiteral } from "./retraction_utils.js";
import { UndoTrail } from "./undo_trail.js";

export interface HarrisEdge {
  upper: string;
  lower: string;
}

interface StratOrderConstraint {
  upper: string;
  lower: string;
  relation: "above" | "cuts";
  literalId: number;
}

interface EqualContextConstraint {
  a: string;
  b: string;
  literalId: number;
}

interface UnitDateConstraint {
  unitId: string;
  minYear: number;
  maxYear: number;
  literalId: number;
}

/**
 * Computes the transitive reduction of a Harris Matrix directed graph.
 * Removes redundant direct edges `(u, v)` whenever `v` is reachable from `u`
 * via another path of length >= 2.
 */
export function computeHarrisTransitiveReduction(units: string[], edges: HarrisEdge[]): HarrisEdge[] {
  const adj = new Map<string, Set<string>>();
  for (const u of units) {
    if (!adj.has(u)) adj.set(u, new Set());
  }

  const deduped: HarrisEdge[] = [];
  const seenEdgeKeys = new Set<string>();
  for (const e of edges) {
    if (!adj.has(e.upper)) adj.set(e.upper, new Set());
    if (!adj.has(e.lower)) adj.set(e.lower, new Set());
    const key = `${e.upper}\0${e.lower}`;
    if (seenEdgeKeys.has(key)) continue;
    seenEdgeKeys.add(key);
    deduped.push({ upper: e.upper, lower: e.lower });
    adj.get(e.upper)!.add(e.lower);
  }

  const canReachIndirectly = (start: string, target: string): boolean => {
    const directNeighbors = adj.get(start);
    if (!directNeighbors) return false;
    const visited = new Set<string>();
    const stack: string[] = [];
    for (const w of directNeighbors) {
      if (w !== target) {
        stack.push(w);
      }
    }
    while (stack.length > 0) {
      const curr = stack.pop()!;
      if (curr === target) return true;
      if (visited.has(curr)) continue;
      visited.add(curr);
      const nexts = adj.get(curr);
      if (nexts) {
        for (const n of nexts) {
          if (!visited.has(n)) {
            stack.push(n);
          }
        }
      }
    }
    return false;
  };

  const reduced: HarrisEdge[] = [];
  for (const e of deduped) {
    if (e.upper === e.lower || !canReachIndirectly(e.upper, e.lower)) {
      reduced.push(e);
    }
  }
  return reduced;
}

export class StratigraphyTheoryOracle implements TheoryOracle {
  public readonly name = "StratigraphyTheoryOracle";
  public readonly domain = "constraint" as const;

  private units = new Set<string>();
  private orderConstraints: StratOrderConstraint[] = [];
  private equalContexts: EqualContextConstraint[] = [];
  private unitDates: UnitDateConstraint[] = [];

  private sharedEqualities: SharedEquality[] = [];
  private propagatedEqualities = new Set<string>();
  private assertedLiterals = new Map<number, TheoryLiteral>();
  private trail = new UndoTrail();

  constructor() {
    this.reset();
  }

  public reset(): void {
    this.units.clear();
    this.orderConstraints = [];
    this.equalContexts = [];
    this.unitDates = [];
    this.sharedEqualities = [];
    this.propagatedEqualities.clear();
    this.assertedLiterals.clear();
    this.trail.reset();
  }

  public hasActiveState(): boolean {
    return (
      this.units.size > 0 ||
      this.orderConstraints.length > 0 ||
      this.equalContexts.length > 0 ||
      this.unitDates.length > 0 ||
      this.sharedEqualities.length > 0
    );
  }

  public hasAssertions(): boolean {
    return this.assertedLiterals.size > 0;
  }

  public pushLevel(): void {
    this.trail.pushLevel();
  }

  public popLevel(): void {
    this.trail.popLevel();
  }

  public assertLiteral(lit: TheoryLiteral): boolean {
    this.trail.mapSet(this.assertedLiterals, lit.id, lit);
    const { predicate, args } = lit;

    switch (predicate) {
      case "stratUnit": {
        const [unitId] = args as [string];
        this.trail.setAdd(this.units, unitId);
        break;
      }
      case "above": {
        const [upperId, lowerId] = args as [string, string];
        this.trail.setAdd(this.units, upperId);
        this.trail.setAdd(this.units, lowerId);
        this.trail.arrayPush(this.orderConstraints, {
          upper: upperId,
          lower: lowerId,
          relation: "above",
          literalId: lit.id,
        });
        break;
      }
      case "cuts": {
        const [cutterId, cutId] = args as [string, string];
        this.trail.setAdd(this.units, cutterId);
        this.trail.setAdd(this.units, cutId);
        this.trail.arrayPush(this.orderConstraints, {
          upper: cutterId,
          lower: cutId,
          relation: "cuts",
          literalId: lit.id,
        });
        break;
      }
      case "equalContext": {
        const [a, b] = args as [string, string];
        this.trail.setAdd(this.units, a);
        this.trail.setAdd(this.units, b);
        this.trail.arrayPush(this.equalContexts, { a, b, literalId: lit.id });
        break;
      }
      case "unitDate": {
        const [unitId, minYear, maxYear] = args as [string, number, number];
        this.trail.setAdd(this.units, unitId);
        this.trail.arrayPush(this.unitDates, {
          unitId,
          minYear,
          maxYear,
          literalId: lit.id,
        });
        break;
      }
    }

    return true;
  }

  public retractLiteral(litId: number): void {
    const hasShared = hasSharedEqualityWithLiteral(this.sharedEqualities, litId);
    if (!this.assertedLiterals.has(litId) && !hasShared) return;

    this.assertedLiterals.delete(litId);
    const savedDepth = this.trail.depth;
    const remaining = Array.from(this.assertedLiterals.values());
    const remainingSharedEqs = retainSharedEqualitiesWithoutLiteral(this.sharedEqualities, litId);

    this.reset();
    for (const lit of remaining) {
      this.assertLiteral(lit);
    }
    for (const eq of remainingSharedEqs) {
      this.onSharedEquality(eq);
    }
    for (let i = 0; i < savedDepth; i++) {
      this.trail.pushLevel();
    }
  }

  private collectLiterals(ids: Iterable<number>): TheoryLiteral[] {
    const seen = new Set<number>();
    const out: TheoryLiteral[] = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const lit = this.assertedLiterals.get(id);
      if (lit) out.push(lit);
    }
    return out;
  }

  private buildEquivalenceClasses(): {
    find: (x: string) => string;
    eqReasons: Map<string, Set<number>>;
  } {
    const parent = new Map<string, string>();
    const eqReasons = new Map<string, Set<number>>();

    const find = (x: string): string => {
      if (!parent.has(x)) parent.set(x, x);
      let root = x;
      while (parent.get(root) !== root) {
        root = parent.get(root)!;
      }
      let curr = x;
      while (curr !== root) {
        const next = parent.get(curr)!;
        parent.set(curr, root);
        curr = next;
      }
      return root;
    };

    const union = (a: string, b: string, litIds: number[]): void => {
      const ra = find(a);
      const rb = find(b);
      const reasonsA = eqReasons.get(ra) ?? new Set<number>();
      const reasonsB = eqReasons.get(rb) ?? new Set<number>();
      const merged = new Set<number>([...reasonsA, ...reasonsB, ...litIds]);
      if (ra !== rb) {
        parent.set(rb, ra);
      }
      eqReasons.set(ra, merged);
    };

    for (const u of this.units) {
      find(u);
    }
    for (const eq of this.equalContexts) {
      union(eq.a, eq.b, [eq.literalId]);
    }
    for (const seq of this.sharedEqualities) {
      if (seq.varA && seq.varB) {
        union(seq.varA, seq.varB, [...(seq.justifications ?? seq.justification ?? [])]);
      }
    }

    return { find, eqReasons };
  }

  public checkSat(): { isSat: boolean; conflict?: ConflictClause | undefined } {
    const { find, eqReasons } = this.buildEquivalenceClasses();

    interface CollapsedEdge {
      from: string;
      to: string;
      origUpper: string;
      origLower: string;
      relation: "above" | "cuts";
      literalId: number;
    }

    const adj = new Map<string, CollapsedEdge[]>();
    const allNodes = new Set<string>();
    for (const u of this.units) {
      const cu = find(u);
      allNodes.add(cu);
      if (!adj.has(cu)) adj.set(cu, []);
    }

    // 1. Check self-loops (including equalContext-collapsed self-loops) & build graph
    for (const ord of this.orderConstraints) {
      const cu = find(ord.upper);
      const cl = find(ord.lower);
      allNodes.add(cu);
      allNodes.add(cl);
      if (!adj.has(cu)) adj.set(cu, []);
      if (!adj.has(cl)) adj.set(cl, []);

      if (cu === cl) {
        const reasonIds = new Set<number>([ord.literalId, ...(eqReasons.get(cu) ?? [])]);
        const detail =
          ord.upper === ord.lower
            ? `self-loop on unit '${ord.upper}'`
            : `equivalence-collapsed cycle between '${ord.upper}' and '${ord.lower}'`;
        return {
          isSat: false,
          conflict: {
            literals: this.collectLiterals(reasonIds),
            explanation: `Stratigraphic Cycle Conflict: ${ord.relation}('${ord.upper}', '${ord.lower}') forms a ${detail}.`,
            culpritEntities: Array.from(new Set([ord.upper, ord.lower])),
            theoryName: this.name,
          },
        };
      }

      adj.get(cu)!.push({
        from: cu,
        to: cl,
        origUpper: ord.upper,
        origLower: ord.lower,
        relation: ord.relation,
        literalId: ord.literalId,
      });
    }

    // 2. 3-color DFS cycle detection across collapsed Harris Matrix
    const color = new Map<string, 0 | 1 | 2>();
    const parentEdge = new Map<string, CollapsedEdge>();
    const stackIndex = new Map<string, number>();
    const activeStack: string[] = [];

    const dfs = (u: string): ConflictClause | null => {
      color.set(u, 1);
      stackIndex.set(u, activeStack.length);
      activeStack.push(u);

      for (const edge of adj.get(u) ?? []) {
        const v = edge.to;
        const c = color.get(v) ?? 0;
        if (c === 1) {
          // Reconstruct cycle from v to u + back-edge u -> v
          const startIdx = stackIndex.get(v)!;
          const cycleNodes = activeStack.slice(startIdx);
          const reasonIds = new Set<number>([edge.literalId]);
          const entities = new Set<string>([edge.origUpper, edge.origLower]);
          for (const node of cycleNodes) {
            const pe = parentEdge.get(node);
            if (pe && node !== v) {
              reasonIds.add(pe.literalId);
              entities.add(pe.origUpper);
              entities.add(pe.origLower);
            }
            for (const eqLit of eqReasons.get(node) ?? []) {
              reasonIds.add(eqLit);
            }
          }
          return {
            literals: this.collectLiterals(reasonIds),
            explanation: `Stratigraphic Cycle Conflict: Harris Matrix cycle detected involving [${Array.from(entities).join(" -> ")}].`,
            culpritEntities: Array.from(entities),
            theoryName: this.name,
          };
        }
        if (c === 0) {
          parentEdge.set(v, edge);
          const conflict = dfs(v);
          if (conflict) return conflict;
        }
      }

      activeStack.pop();
      stackIndex.delete(u);
      color.set(u, 2);
      return null;
    };

    for (const node of allNodes) {
      if ((color.get(node) ?? 0) === 0) {
        const conflict = dfs(node);
        if (conflict) {
          return { isSat: false, conflict };
        }
      }
    }

    // 3. Merge unitDate intervals per canonical context & check chronological inversions
    const dateMap = new Map<
      string,
      { minYear: number; maxYear: number; reasons: Set<number>; rawUnits: Set<string> }
    >();

    for (const ud of this.unitDates) {
      if (Number.isNaN(ud.minYear) || Number.isNaN(ud.maxYear) || ud.minYear > ud.maxYear) {
        return {
          isSat: false,
          conflict: {
            literals: this.collectLiterals([ud.literalId]),
            explanation: `Invalid unitDate range [${ud.minYear}, ${ud.maxYear}] for stratigraphic unit '${ud.unitId}'.`,
            culpritEntities: [ud.unitId],
            theoryName: this.name,
          },
        };
      }

      const cu = find(ud.unitId);
      let entry = dateMap.get(cu);
      if (!entry) {
        entry = {
          minYear: ud.minYear,
          maxYear: ud.maxYear,
          reasons: new Set<number>([ud.literalId, ...(eqReasons.get(cu) ?? [])]),
          rawUnits: new Set<string>([ud.unitId]),
        };
        dateMap.set(cu, entry);
      } else {
        entry.minYear = Math.max(entry.minYear, ud.minYear);
        entry.maxYear = Math.min(entry.maxYear, ud.maxYear);
        entry.reasons.add(ud.literalId);
        entry.rawUnits.add(ud.unitId);
        if (entry.minYear > entry.maxYear) {
          return {
            isSat: false,
            conflict: {
              literals: this.collectLiterals(entry.reasons),
              explanation: `Stratigraphic Date Conflict: unit '${ud.unitId}' has incompatible date intervals yielding empty range [${entry.minYear}, ${entry.maxYear}].`,
              culpritEntities: Array.from(entry.rawUnits),
              theoryName: this.name,
            },
          };
        }
      }
    }

    // Propagate minimum lower-unit dates upward along the DAG to catch both direct and transitive inversions
    const memoEffMin = new Map<string, { minYear: number; sourceNode: string; reasons: Set<number> }>();

    const computeEffMin = (u: string): { minYear: number; sourceNode: string; reasons: Set<number> } => {
      const cached = memoEffMin.get(u);
      if (cached) return cached;

      const ownDate = dateMap.get(u);
      let bestMin = ownDate ? ownDate.minYear : -Infinity;
      let bestSource = u;
      let bestReasons = new Set<number>(ownDate ? ownDate.reasons : []);

      for (const edge of adj.get(u) ?? []) {
        const childRes = computeEffMin(edge.to);
        if (childRes.minYear > bestMin) {
          bestMin = childRes.minYear;
          bestSource = childRes.sourceNode;
          bestReasons = new Set<number>([edge.literalId, ...childRes.reasons, ...(eqReasons.get(u) ?? [])]);
        }
      }

      const res = { minYear: bestMin, sourceNode: bestSource, reasons: bestReasons };
      memoEffMin.set(u, res);
      return res;
    };

    for (const u of allNodes) {
      const eff = computeEffMin(u);
      const ownDate = dateMap.get(u);
      if (ownDate && ownDate.maxYear < eff.minYear) {
        const sourceDate = dateMap.get(eff.sourceNode);
        const reasonIds = new Set<number>([
          ...ownDate.reasons,
          ...eff.reasons,
          ...(sourceDate ? sourceDate.reasons : []),
        ]);
        const upperEntities = Array.from(ownDate.rawUnits);
        const lowerEntities = sourceDate ? Array.from(sourceDate.rawUnits) : [eff.sourceNode];
        const culprits = Array.from(new Set([...upperEntities, ...lowerEntities]));
        return {
          isSat: false,
          conflict: {
            literals: this.collectLiterals(reasonIds),
            explanation: `Stratigraphic Chronological Inversion: upper unit '${upperEntities.join("/")}' (latest ${ownDate.maxYear}) is older than underlying unit '${lowerEntities.join("/")}' (earliest ${eff.minYear}).`,
            culpritEntities: culprits,
            theoryName: this.name,
          },
        };
      }
    }

    return { isSat: true };
  }

  public propagateEqualities(): SharedEquality[] {
    const out: SharedEquality[] = [];
    for (const eq of this.equalContexts) {
      const key = eq.a < eq.b ? `${eq.a}==${eq.b}` : `${eq.b}==${eq.a}`;
      if (this.propagatedEqualities.has(key)) continue;
      this.trail.setAdd(this.propagatedEqualities, key);
      out.push({
        varA: eq.a,
        varB: eq.b,
        domain: "discrete",
        explanation: `Stratigraphic equalContext('${eq.a}', '${eq.b}')`,
        sourceOracle: this.name,
        justifications: [eq.literalId],
        justification: [eq.literalId],
      });
    }
    return out;
  }

  public onSharedEquality(eq: SharedEquality): void {
    if (!eq.varA || !eq.varB || eq.varA === eq.varB) return;
    this.trail.arrayPush(this.sharedEqualities, eq);
  }
}
