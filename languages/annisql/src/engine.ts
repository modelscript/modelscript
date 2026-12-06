// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  parseAnnisqlSource,
  type AnnisAttrConstraint,
  type AnnisNodeExpr,
  type AnnisQueryAst,
  type AnnisRelationConstraint,
} from "./ast.js";
import { lintAnnisqlModel } from "./lints.js";

export interface AnnisEdgeRecord {
  readonly type: string;
  readonly targetId: string;
  readonly label?: string | undefined;
  readonly attrs?: Readonly<Record<string, string | number | boolean | undefined>> | undefined;
}

/**
 * Represents a single annotated span/node in an ANNIS multilevel corpus graph.
 */
export interface AnnisSpanRecord {
  readonly id: string;
  /** Inclusive start token/character offset */
  readonly start: number;
  /** Exclusive end token/character offset */
  readonly end: number;
  /** Layer attributes (e.g. `{ tok: "fox", pos: "NN", cat: "NP" }`) */
  readonly attrs?: Readonly<Record<string, string | number | boolean | undefined>> | undefined;
  /** Direct child span IDs for hierarchical `>` dominance */
  readonly children?: readonly string[] | undefined;
  /** Direct parent span ID for hierarchical `>` dominance */
  readonly parentId?: string | undefined;
  /** Outgoing labeled pointing/dependency edges for `->dep[...]` */
  readonly edges?: readonly AnnisEdgeRecord[] | undefined;
  /** Optional shorthand attributes directly on the span record */
  readonly [key: string]: unknown;
}

export interface AnnisMatch {
  /** 1-indexed node bindings (`bindings[1]`, `bindings[2]`, ...) */
  readonly bindings: Readonly<Record<number, AnnisSpanRecord>>;
  /** Matched spans ordered by query node index (`#1`, `#2`, ...) */
  readonly nodes: readonly AnnisSpanRecord[];
}

function getAttr(record: AnnisSpanRecord, key: string): string | number | boolean | undefined {
  if (record.attrs && key in record.attrs) {
    return record.attrs[key];
  }
  const direct = record[key];
  if (typeof direct === "string" || typeof direct === "number" || typeof direct === "boolean") {
    return direct;
  }
  return undefined;
}

function matchesConstraint(
  getter: (key: string) => string | number | boolean | undefined,
  c: AnnisAttrConstraint,
): boolean {
  const raw = getter(c.attr);
  if (raw === undefined || raw === null) {
    return c.op === "!=";
  }
  const valStr = String(raw);
  let hit: boolean;
  if (c.valueKind === "regex") {
    const re = new RegExp(`^(?:${c.pattern})$`);
    hit = re.test(valStr);
  } else {
    hit = valStr === c.pattern;
  }
  return c.op === "!=" ? !hit : hit;
}

function matchesNodeExpr(span: AnnisSpanRecord, node: AnnisNodeExpr): boolean {
  if (node.bareName !== undefined) {
    if (node.bareName !== "node") {
      const val = getAttr(span, node.bareName);
      if (val === undefined) return false;
    }
  }
  for (const c of node.constraints) {
    if (!matchesConstraint((k) => getAttr(span, k), c)) return false;
  }
  return true;
}

function buildDominanceAdjacency(spans: readonly AnnisSpanRecord[]): Map<string, Set<string>> {
  const childrenMap = new Map<string, Set<string>>();
  for (const s of spans) {
    if (s.children) {
      let set = childrenMap.get(s.id);
      if (!set) {
        set = new Set();
        childrenMap.set(s.id, set);
      }
      for (const cid of s.children) set.add(cid);
    }
    if (s.parentId !== undefined) {
      let set = childrenMap.get(s.parentId);
      if (!set) {
        set = new Set();
        childrenMap.set(s.parentId, set);
      }
      set.add(s.id);
    }
  }
  return childrenMap;
}

function dominanceDistance(
  adj: ReadonlyMap<string, ReadonlySet<string>>,
  srcId: string,
  dstId: string,
  maxLimit: number,
): number | null {
  if (srcId === dstId) return null;
  const visited = new Set<string>([srcId]);
  const queue: [string, number][] = [[srcId, 0]];
  while (queue.length > 0) {
    const [cur, dist] = queue.shift()!;
    if (dist >= maxLimit) continue;
    const nexts = adj.get(cur);
    if (!nexts) continue;
    for (const nxt of nexts) {
      if (nxt === dstId) return dist + 1;
      if (!visited.has(nxt)) {
        visited.add(nxt);
        queue.push([nxt, dist + 1]);
      }
    }
  }
  return null;
}

function satisfiesRelation(
  left: AnnisSpanRecord,
  right: AnnisSpanRecord,
  rel: AnnisRelationConstraint,
  domAdj: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  switch (rel.kind) {
    case "identical":
      return left.start === right.start && left.end === right.end;
    case "overlap":
      return left.start < right.end && right.start < left.end;
    case "inclusion":
      return left.start <= right.start && left.end >= right.end;
    case "left-aligned":
      return left.start === right.start;
    case "right-aligned":
      return left.end === right.end;
    case "precedence": {
      const gap = right.start - left.end;
      if (gap < 0) return false;
      const dist = gap + 1;
      const min = rel.minDist ?? 1;
      const max = rel.maxDist ?? Infinity;
      return dist >= min && dist <= max;
    }
    case "dominance": {
      const min = rel.minDist ?? 1;
      const max = rel.maxDist ?? Infinity;
      const d = dominanceDistance(domAdj, left.id, right.id, Number.isFinite(max) ? max : 1024);
      return d !== null && d >= min && d <= max;
    }
    case "pointing": {
      if (!left.edges) return false;
      return left.edges.some((edge) => {
        if (edge.targetId !== right.id) return false;
        if (rel.relType && edge.type !== rel.relType) return false;
        for (const attrC of rel.edgeAttrs) {
          const ok = matchesConstraint((k) => {
            if (edge.attrs && k in edge.attrs) return edge.attrs[k];
            if (k === "label" && edge.label !== undefined) return edge.label;
            return undefined;
          }, attrC);
          if (!ok) return false;
        }
        return true;
      });
    }
  }
}

function runAst(ast: AnnisQueryAst, spans: readonly AnnisSpanRecord[]): AnnisMatch[] {
  if (ast.nodes.length === 0) return [];
  const candidatesPerNode = ast.nodes.map((node) => spans.filter((s) => matchesNodeExpr(s, node)));
  if (candidatesPerNode.some((c) => c.length === 0)) return [];

  const domAdj = buildDominanceAdjacency(spans);
  const results: AnnisMatch[] = [];
  const chosen: AnnisSpanRecord[] = new Array(ast.nodes.length);

  // Pre-index relations by the highest node index they reference (1-based) so we prune early
  const relationsAtStep: AnnisRelationConstraint[][] = ast.nodes.map(() => []);
  for (const rel of ast.relations) {
    const step = Math.max(rel.leftRef, rel.rightRef) - 1;
    relationsAtStep[step]?.push(rel);
  }

  const backtrack = (idx: number): void => {
    if (idx === ast.nodes.length) {
      const bindings: Record<number, AnnisSpanRecord> = {};
      for (let i = 0; i < chosen.length; i++) {
        bindings[i + 1] = chosen[i]!;
      }
      results.push({ bindings, nodes: [...chosen] });
      return;
    }

    const candidates = candidatesPerNode[idx]!;
    const checks = relationsAtStep[idx] ?? [];
    for (const cand of candidates) {
      chosen[idx] = cand;
      let ok = true;
      for (const rel of checks) {
        const lSpan = chosen[rel.leftRef - 1]!;
        const rSpan = chosen[rel.rightRef - 1]!;
        if (!satisfiesRelation(lSpan, rSpan, rel, domAdj)) {
          ok = false;
          break;
        }
      }
      if (ok) backtrack(idx + 1);
    }
  };

  backtrack(0);
  return results;
}

/**
 * Compiles and executes an ANNIS Query Language (AQL) query against a multilevel
 * corpus of `AnnisSpanRecord`s, returning matched node-tuple bindings.
 */
export function executeAnnisQuery(query: string, spans: readonly AnnisSpanRecord[]): AnnisMatch[] {
  const model = parseAnnisqlSource(query);
  const diags = lintAnnisqlModel(model);
  if (diags.length > 0) {
    throw new Error(`Invalid ANNISQL query (${diags[0]!.code}): ${diags[0]!.message}`);
  }
  const firstQuery = model.queries[0];
  if (!firstQuery) return [];
  return runAst(firstQuery, spans);
}
