// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Textual Criticism & Stemmatology Theory Oracle.
 *
 * Verifies critical apparatus integrity and manuscript transmission graphs:
 *   1. Stemma DAG acyclicity (including self-loops).
 *   2. Witness declaration completeness across `stemmaEdge` and `apparatusRef` assertions.
 *   3. Apparatus standoff span bounds validation (`0 <= startOffset <= endOffset <= textLength`).
 *   4. Contamination detection helper (`detectContamination`) for nodes with in-degree > 1.
 */

import type { ConflictClause, SharedEquality, TheoryLiteral, TheoryOracle } from "../theory_coordinator.js";
import { hasSharedEqualityWithLiteral, retainSharedEqualitiesWithoutLiteral } from "./retraction_utils.js";
import { UndoTrail } from "./undo_trail.js";

export interface StemmaEdge {
  parent: string;
  child: string;
}

interface StemmaEdgeConstraint {
  parent: string;
  child: string;
  literalId: number;
}

interface ApparatusRefConstraint {
  appId: string;
  siglum: string;
  startOffset: number;
  endOffset: number;
  textLength: number;
  literalId: number;
}

/**
 * Detects contaminated witnesses in a stemma graph (nodes with in-degree > 1
 * from distinct parent exemplars).
 */
export function detectContamination(edges: StemmaEdge[]): string[] {
  const parentsOf = new Map<string, Set<string>>();
  for (const e of edges) {
    let set = parentsOf.get(e.child);
    if (!set) {
      set = new Set<string>();
      parentsOf.set(e.child, set);
    }
    set.add(e.parent);
  }

  const contaminated: string[] = [];
  for (const [child, parents] of parentsOf.entries()) {
    if (parents.size > 1) {
      contaminated.push(child);
    }
  }
  return contaminated;
}

export class TextualCriticismOracle implements TheoryOracle {
  public readonly name = "TextualCriticismOracle";
  public readonly domain = "constraint" as const;

  private declaredWitnesses = new Set<string>();
  private stemmaEdges: StemmaEdgeConstraint[] = [];
  private apparatusRefs: ApparatusRefConstraint[] = [];

  private aliases = new Map<string, string>();
  private sharedEqualities: SharedEquality[] = [];
  private assertedLiterals = new Map<number, TheoryLiteral>();
  private trail = new UndoTrail();

  constructor() {
    this.reset();
  }

  public reset(): void {
    this.declaredWitnesses.clear();
    this.stemmaEdges = [];
    this.apparatusRefs = [];
    this.aliases.clear();
    this.sharedEqualities = [];
    this.assertedLiterals.clear();
    this.trail.reset();
  }

  public hasActiveState(): boolean {
    return (
      this.declaredWitnesses.size > 0 ||
      this.stemmaEdges.length > 0 ||
      this.apparatusRefs.length > 0 ||
      this.aliases.size > 0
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

  private getCanonicalSiglum(siglum: string): string {
    let curr = siglum;
    const visited = new Set<string>();
    while (true) {
      if (visited.has(curr)) break;
      visited.add(curr);
      const next = this.aliases.get(curr);
      if (!next || next === curr) break;
      curr = next;
    }
    return curr;
  }

  public assertLiteral(lit: TheoryLiteral): boolean {
    this.trail.mapSet(this.assertedLiterals, lit.id, lit);
    const { predicate, args } = lit;

    switch (predicate) {
      case "witness": {
        const [siglum] = args as [string];
        this.trail.setAdd(this.declaredWitnesses, siglum);
        break;
      }
      case "stemmaEdge": {
        const [parentSiglum, childSiglum] = args as [string, string];
        this.trail.arrayPush(this.stemmaEdges, {
          parent: parentSiglum,
          child: childSiglum,
          literalId: lit.id,
        });
        break;
      }
      case "apparatusRef": {
        const [appId, siglum, startOffset, endOffset, textLength] = args as [string, string, number, number, number];
        this.trail.arrayPush(this.apparatusRefs, {
          appId,
          siglum,
          startOffset,
          endOffset,
          textLength,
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

  public checkSat(): { isSat: boolean; conflict?: ConflictClause | undefined } {
    const canonicalDeclared = new Set<string>();
    for (const w of this.declaredWitnesses) {
      canonicalDeclared.add(this.getCanonicalSiglum(w));
    }

    // 1. Validate declared witnesses & out-of-bounds apparatus spans
    for (const ref of this.apparatusRefs) {
      const canonSiglum = this.getCanonicalSiglum(ref.siglum);
      if (!canonicalDeclared.has(canonSiglum)) {
        return {
          isSat: false,
          conflict: {
            literals: this.collectLiterals([ref.literalId]),
            explanation: `Undeclared Witness Conflict: apparatusRef '${ref.appId}' references undeclared witness siglum '${ref.siglum}'.`,
            culpritEntities: [ref.appId, ref.siglum],
            theoryName: this.name,
          },
        };
      }

      if (
        !Number.isFinite(ref.startOffset) ||
        !Number.isFinite(ref.endOffset) ||
        !Number.isFinite(ref.textLength) ||
        ref.textLength < 0 ||
        ref.startOffset < 0 ||
        ref.endOffset > ref.textLength ||
        ref.startOffset > ref.endOffset
      ) {
        return {
          isSat: false,
          conflict: {
            literals: this.collectLiterals([ref.literalId]),
            explanation: `Apparatus Span Out-of-Bounds: '${ref.appId}' on witness '${ref.siglum}' has invalid span [${ref.startOffset}, ${ref.endOffset}] for text length ${ref.textLength}.`,
            culpritEntities: [ref.appId, ref.siglum],
            theoryName: this.name,
          },
        };
      }
    }

    const adj = new Map<string, StemmaEdgeConstraint[]>();
    const nodes = new Set<string>(canonicalDeclared);

    for (const edge of this.stemmaEdges) {
      const cp = this.getCanonicalSiglum(edge.parent);
      const cc = this.getCanonicalSiglum(edge.child);

      if (!canonicalDeclared.has(cp)) {
        return {
          isSat: false,
          conflict: {
            literals: this.collectLiterals([edge.literalId]),
            explanation: `Undeclared Witness Conflict: stemmaEdge('${edge.parent}', '${edge.child}') references undeclared parent siglum '${edge.parent}'.`,
            culpritEntities: [edge.parent, edge.child],
            theoryName: this.name,
          },
        };
      }
      if (!canonicalDeclared.has(cc)) {
        return {
          isSat: false,
          conflict: {
            literals: this.collectLiterals([edge.literalId]),
            explanation: `Undeclared Witness Conflict: stemmaEdge('${edge.parent}', '${edge.child}') references undeclared child siglum '${edge.child}'.`,
            culpritEntities: [edge.parent, edge.child],
            theoryName: this.name,
          },
        };
      }

      // 2. Self-loop check
      if (cp === cc) {
        return {
          isSat: false,
          conflict: {
            literals: this.collectLiterals([edge.literalId]),
            explanation: `Stemma Cycle Conflict: witness '${edge.parent}' cannot be an ancestor of itself ('${edge.parent}' -> '${edge.child}').`,
            culpritEntities: Array.from(new Set([edge.parent, edge.child])),
            theoryName: this.name,
          },
        };
      }

      nodes.add(cp);
      nodes.add(cc);
      if (!adj.has(cp)) adj.set(cp, []);
      adj.get(cp)!.push({ parent: cp, child: cc, literalId: edge.literalId });
    }

    // 3. Stemma DAG acyclicity check (3-color DFS)
    const color = new Map<string, 0 | 1 | 2>();
    const parentEdge = new Map<string, StemmaEdgeConstraint>();
    const stackIdx = new Map<string, number>();
    const stack: string[] = [];

    const dfs = (u: string): ConflictClause | null => {
      color.set(u, 1);
      stackIdx.set(u, stack.length);
      stack.push(u);

      for (const edge of adj.get(u) ?? []) {
        const v = edge.child;
        const c = color.get(v) ?? 0;
        if (c === 1) {
          const start = stackIdx.get(v)!;
          const cycleNodes = stack.slice(start);
          const reasonIds = new Set<number>([edge.literalId]);
          const culprits = new Set<string>([edge.parent, edge.child]);
          for (const node of cycleNodes) {
            const pe = parentEdge.get(node);
            if (pe && node !== v) {
              reasonIds.add(pe.literalId);
              culprits.add(pe.parent);
              culprits.add(pe.child);
            }
          }
          return {
            literals: this.collectLiterals(reasonIds),
            explanation: `Stemma Cycle Conflict: cyclic textual transmission involving witnesses [${Array.from(culprits).join(" -> ")}].`,
            culpritEntities: Array.from(culprits),
            theoryName: this.name,
          };
        }
        if (c === 0) {
          parentEdge.set(v, edge);
          const conflict = dfs(v);
          if (conflict) return conflict;
        }
      }

      stack.pop();
      stackIdx.delete(u);
      color.set(u, 2);
      return null;
    };

    for (const n of nodes) {
      if ((color.get(n) ?? 0) === 0) {
        const conflict = dfs(n);
        if (conflict) return { isSat: false, conflict };
      }
    }

    return { isSat: true };
  }

  public propagateEqualities(): SharedEquality[] {
    return [];
  }

  public onSharedEquality(eq: SharedEquality): void {
    if (!eq.varA || !eq.varB) return;
    this.trail.arrayPush(this.sharedEqualities, eq);
    const ca = this.getCanonicalSiglum(eq.varA);
    const cb = this.getCanonicalSiglum(eq.varB);
    if (ca !== cb) {
      this.trail.mapSet(this.aliases, ca, cb);
    }
  }
}

export const TextualCriticismTheoryOracle = TextualCriticismOracle;
