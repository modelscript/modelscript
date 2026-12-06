// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseEdtfRange, type EdtfYearRange } from "./edtf.js";
import { HmErrorCode } from "./errors.js";

export type HarrisUnitType = "deposit" | "cut" | "fill" | "structure" | "interface";

export interface HarrisSyntaxNode {
  type: string;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  isError?: boolean | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  children?: HarrisSyntaxNode[] | undefined;
  childCount?: number | undefined;
  child?: ((index: number) => HarrisSyntaxNode | null) | undefined;
}

export interface HarrisMatrixLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface HarrisUnitSpec {
  readonly id: string;
  readonly type: HarrisUnitType | undefined;
  readonly period: string | undefined;
  readonly edtf: string | undefined;
  readonly edtfRange: EdtfYearRange | null;
  readonly above: Array<{ target: string; startOffset: number; endOffset: number }>;
  readonly below: Array<{ target: string; startOffset: number; endOffset: number }>;
  readonly cuts: Array<{ target: string; startOffset: number; endOffset: number }>;
  readonly equal: Array<{ target: string; startOffset: number; endOffset: number }>;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface HarrisUnitRecord {
  readonly id: string;
  readonly type: HarrisUnitType | undefined;
  readonly period: string | undefined;
  readonly edtf: string | undefined;
  readonly edtfRange: EdtfYearRange | null;
  readonly above: string[];
  readonly below: string[];
  readonly cuts: string[];
  readonly equal: string[];
  readonly equivalenceClass: string;
  readonly layer: number | null;
}

export interface HarrisEdge {
  readonly from: string;
  readonly to: string;
  readonly relation: "above" | "below" | "cuts";
}

export interface HarrisMatrixResult {
  readonly matrixName: string | null;
  readonly units: HarrisUnitRecord[];
  readonly equivalenceClasses: string[][];
  readonly rawEdges: HarrisEdge[];
  readonly reducedEdges: Array<{ readonly from: string; readonly to: string }>;
  readonly layers: string[][];
  readonly diagnostics: HarrisMatrixLintDiagnostic[];
}

function getChildren(node: HarrisSyntaxNode): HarrisSyntaxNode[] {
  if (Array.isArray(node.children)) return node.children;
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    const out: HarrisSyntaxNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) out.push(c);
    }
    return out;
  }
  return [];
}

function spanOf(node: HarrisSyntaxNode): { startOffset: number; endOffset: number } {
  return {
    startOffset: node.startOffset ?? node.startIndex ?? 0,
    endOffset: node.endOffset ?? node.endIndex ?? 0,
  };
}

function textOf(node: HarrisSyntaxNode, sourceText?: string): string {
  const { startOffset, endOffset } = spanOf(node);
  if (sourceText !== undefined && endOffset >= startOffset) {
    return sourceText.slice(startOffset, endOffset).trim();
  }
  if (node.text !== undefined) return node.text.trim();
  return getChildren(node)
    .map((c) => textOf(c, sourceText))
    .join(" ")
    .trim();
}

function unquote(raw: string): string {
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1).replace(/\\(["'\\])/g, "$1");
  }
  return raw;
}

function collectContextIds(
  node: HarrisSyntaxNode,
  sourceText?: string,
): Array<{ target: string; startOffset: number; endOffset: number }> {
  const out: Array<{ target: string; startOffset: number; endOffset: number }> = [];
  const walk = (n: HarrisSyntaxNode): void => {
    if (n.type === "ContextId") {
      const span = spanOf(n);
      out.push({ target: textOf(n, sourceText), ...span });
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(node);
  return out;
}

interface ParsedMatrixDoc {
  matrixName: string | null;
  units: HarrisUnitSpec[];
}

function extractMatricesFromCst(
  rootNode: HarrisSyntaxNode,
  sourceText: string | undefined,
  diagnostics: HarrisMatrixLintDiagnostic[],
): ParsedMatrixDoc[] {
  const collectErrors = (n: HarrisSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      const span = spanOf(n);
      diagnostics.push({
        code: HmErrorCode.PARSE_ERROR.code,
        rule: HmErrorCode.PARSE_ERROR.rule,
        severity: HmErrorCode.PARSE_ERROR.severity,
        message: HmErrorCode.PARSE_ERROR.message(textOf(n, sourceText).slice(0, 32)),
        ...span,
      });
      return;
    }
    for (const c of getChildren(n)) collectErrors(c);
  };
  collectErrors(rootNode);

  const rootHasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (rootHasErr && diagnostics.length === 0) {
    const span = spanOf(rootNode);
    diagnostics.push({
      code: HmErrorCode.PARSE_ERROR.code,
      rule: HmErrorCode.PARSE_ERROR.rule,
      severity: HmErrorCode.PARSE_ERROR.severity,
      message: HmErrorCode.PARSE_ERROR.message("matrix"),
      ...span,
    });
  }

  const matrices: ParsedMatrixDoc[] = [];

  const extractUnit = (unitNode: HarrisSyntaxNode): HarrisUnitSpec | null => {
    const ch = getChildren(unitNode);
    const idNode = ch.find((c) => c.type === "ContextId");
    if (!idNode) return null;
    const id = textOf(idNode, sourceText);
    const span = spanOf(unitNode);

    let type: HarrisUnitType | undefined;
    let period: string | undefined;
    let edtf: string | undefined;
    const above: Array<{ target: string; startOffset: number; endOffset: number }> = [];
    const below: Array<{ target: string; startOffset: number; endOffset: number }> = [];
    const cuts: Array<{ target: string; startOffset: number; endOffset: number }> = [];
    const equal: Array<{ target: string; startOffset: number; endOffset: number }> = [];

    const walkProps = (n: HarrisSyntaxNode): void => {
      if (n.type === "TypeProperty") {
        const ut = getChildren(n).find((c) => c.type === "UnitType");
        if (ut) type = textOf(ut, sourceText) as HarrisUnitType;
        return;
      }
      if (n.type === "PeriodProperty") {
        const str = getChildren(n).find((c) => c.type === "STRING");
        if (str) period = unquote(textOf(str, sourceText));
        return;
      }
      if (n.type === "EdtfProperty") {
        const str = getChildren(n).find((c) => c.type === "STRING");
        if (str) edtf = unquote(textOf(str, sourceText));
        return;
      }
      if (n.type === "AboveProperty") {
        above.push(...collectContextIds(n, sourceText));
        return;
      }
      if (n.type === "BelowProperty") {
        below.push(...collectContextIds(n, sourceText));
        return;
      }
      if (n.type === "CutsProperty") {
        cuts.push(...collectContextIds(n, sourceText));
        return;
      }
      if (n.type === "EqualProperty") {
        equal.push(...collectContextIds(n, sourceText));
        return;
      }
      for (const c of getChildren(n)) walkProps(c);
    };
    walkProps(unitNode);

    return {
      id,
      type,
      period,
      edtf,
      edtfRange: parseEdtfRange(edtf),
      above,
      below,
      cuts,
      equal,
      ...span,
    };
  };

  const walkMatrices = (n: HarrisSyntaxNode): void => {
    if (n.type === "MatrixDecl") {
      const ch = getChildren(n);
      const nameNode = ch.find((c) => c.type === "ContextId" || c.type === "STRING");
      const matrixName = nameNode ? unquote(textOf(nameNode, sourceText)) : null;
      const units: HarrisUnitSpec[] = [];
      for (const c of ch) {
        if (c.type === "UnitDecl") {
          const u = extractUnit(c);
          if (u) units.push(u);
        }
      }
      matrices.push({ matrixName, units });
      return;
    }
    for (const c of getChildren(n)) walkMatrices(c);
  };
  walkMatrices(rootNode);

  return matrices;
}

/** Pure-TS recursive-descent parser for Harris Matrix DSL source strings. */
function parseHarrisMatrixSource(source: string, diagnostics: HarrisMatrixLintDiagnostic[]): ParsedMatrixDoc[] {
  // Tokenize comments/whitespace away while preserving offsets
  interface Tok {
    kind: "ident" | "int" | "string" | "punct";
    value: string;
    startOffset: number;
    endOffset: number;
  }

  const tokens: Tok[] = [];
  let pos = 0;
  const len = source.length;
  while (pos < len) {
    const ch = source[pos]!;
    if (/\s/.test(ch)) {
      pos++;
      continue;
    }
    if (source.startsWith("//", pos) || ch === "#") {
      while (pos < len && source[pos] !== "\n") pos++;
      continue;
    }
    if (source.startsWith("/*", pos)) {
      const closeIdx = source.indexOf("*/", pos + 2);
      pos = closeIdx === -1 ? len : closeIdx + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const start = pos;
      const quote = ch;
      pos++;
      while (pos < len && source[pos] !== quote) {
        if (source[pos] === "\\" && pos + 1 < len) pos += 2;
        else pos++;
      }
      if (pos < len) pos++;
      tokens.push({ kind: "string", value: unquote(source.slice(start, pos)), startOffset: start, endOffset: pos });
      continue;
    }
    if ("{}:,;".includes(ch)) {
      tokens.push({ kind: "punct", value: ch, startOffset: pos, endOffset: pos + 1 });
      pos++;
      continue;
    }
    const idMatch = /^[A-Za-z_][A-Za-z0-9_.-]*/.exec(source.slice(pos));
    if (idMatch) {
      tokens.push({ kind: "ident", value: idMatch[0], startOffset: pos, endOffset: pos + idMatch[0].length });
      pos += idMatch[0].length;
      continue;
    }
    const intMatch = /^[0-9]+/.exec(source.slice(pos));
    if (intMatch) {
      tokens.push({ kind: "int", value: intMatch[0], startOffset: pos, endOffset: pos + intMatch[0].length });
      pos += intMatch[0].length;
      continue;
    }
    diagnostics.push({
      code: HmErrorCode.PARSE_ERROR.code,
      rule: HmErrorCode.PARSE_ERROR.rule,
      severity: HmErrorCode.PARSE_ERROR.severity,
      message: HmErrorCode.PARSE_ERROR.message(source.slice(pos, pos + 16)),
      startOffset: pos,
      endOffset: pos + 1,
    });
    pos++;
  }

  let idx = 0;
  const peek = (): Tok | undefined => tokens[idx];
  const consume = (): Tok | undefined => tokens[idx++];
  const expectPunct = (p: string): boolean => {
    const t = peek();
    if (t && t.kind === "punct" && t.value === p) {
      idx++;
      return true;
    }
    return false;
  };

  const parseIdList = (): Array<{ target: string; startOffset: number; endOffset: number }> => {
    const list: Array<{ target: string; startOffset: number; endOffset: number }> = [];
    while (idx < tokens.length) {
      const t = peek();
      if (!t || (t.kind !== "ident" && t.kind !== "int")) break;
      consume();
      list.push({ target: t.value, startOffset: t.startOffset, endOffset: t.endOffset });
      if (!expectPunct(",")) break;
    }
    return list;
  };

  const matrices: ParsedMatrixDoc[] = [];

  while (idx < tokens.length) {
    const kw = peek();
    if (!kw || kw.kind !== "ident" || kw.value !== "matrix") {
      const bad = consume()!;
      diagnostics.push({
        code: HmErrorCode.PARSE_ERROR.code,
        rule: HmErrorCode.PARSE_ERROR.rule,
        severity: HmErrorCode.PARSE_ERROR.severity,
        message: HmErrorCode.PARSE_ERROR.message(bad.value),
        startOffset: bad.startOffset,
        endOffset: bad.endOffset,
      });
      continue;
    }
    consume();
    const nameTok = consume();
    const matrixName = nameTok ? nameTok.value : null;
    if (!expectPunct("{")) {
      diagnostics.push({
        code: HmErrorCode.PARSE_ERROR.code,
        rule: HmErrorCode.PARSE_ERROR.rule,
        severity: HmErrorCode.PARSE_ERROR.severity,
        message: HmErrorCode.PARSE_ERROR.message("expected '{'"),
        startOffset: nameTok?.endOffset ?? kw.endOffset,
        endOffset: nameTok?.endOffset ?? kw.endOffset,
      });
      continue;
    }

    const units: HarrisUnitSpec[] = [];
    while (idx < tokens.length) {
      const t = peek();
      if (!t) break;
      if (t.kind === "punct" && t.value === "}") {
        consume();
        break;
      }
      if (t.kind === "ident" && t.value === "unit") {
        const unitStart = t.startOffset;
        consume();
        const idTok = consume();
        if (!idTok || (idTok.kind !== "ident" && idTok.kind !== "int")) break;
        if (!expectPunct("{")) break;

        let type: HarrisUnitType | undefined;
        let period: string | undefined;
        let edtf: string | undefined;
        const above: Array<{ target: string; startOffset: number; endOffset: number }> = [];
        const below: Array<{ target: string; startOffset: number; endOffset: number }> = [];
        const cuts: Array<{ target: string; startOffset: number; endOffset: number }> = [];
        const equal: Array<{ target: string; startOffset: number; endOffset: number }> = [];
        let unitEnd = idTok.endOffset;

        while (idx < tokens.length) {
          const p = peek();
          if (!p) break;
          if (p.kind === "punct" && p.value === "}") {
            unitEnd = p.endOffset;
            consume();
            break;
          }
          if (p.kind === "ident") {
            const prop = p.value;
            consume();
            expectPunct(":");
            if (prop === "type") {
              const val = consume();
              if (val) type = val.value as HarrisUnitType;
            } else if (prop === "period") {
              const val = consume();
              if (val) period = val.value;
            } else if (prop === "edtf") {
              const val = consume();
              if (val) edtf = val.value;
            } else if (prop === "above") {
              above.push(...parseIdList());
            } else if (prop === "below") {
              below.push(...parseIdList());
            } else if (prop === "cuts") {
              cuts.push(...parseIdList());
            } else if (prop === "equal") {
              equal.push(...parseIdList());
            }
            expectPunct(";");
          } else {
            consume();
          }
        }

        units.push({
          id: idTok.value,
          type,
          period,
          edtf,
          edtfRange: parseEdtfRange(edtf),
          above,
          below,
          cuts,
          equal,
          startOffset: unitStart,
          endOffset: unitEnd,
        });
      } else {
        const bad = consume()!;
        diagnostics.push({
          code: HmErrorCode.PARSE_ERROR.code,
          rule: HmErrorCode.PARSE_ERROR.rule,
          severity: HmErrorCode.PARSE_ERROR.severity,
          message: HmErrorCode.PARSE_ERROR.message(bad.value),
          startOffset: bad.startOffset,
          endOffset: bad.endOffset,
        });
      }
    }

    matrices.push({ matrixName, units });
  }

  return matrices;
}

function analyzeMatrix(doc: ParsedMatrixDoc, diagnostics: HarrisMatrixLintDiagnostic[]): HarrisMatrixResult {
  const unitById = new Map<string, HarrisUnitSpec>();
  for (const unit of doc.units) {
    if (unitById.has(unit.id)) {
      diagnostics.push({
        code: HmErrorCode.DUPLICATE_UNIT.code,
        rule: HmErrorCode.DUPLICATE_UNIT.rule,
        severity: HmErrorCode.DUPLICATE_UNIT.severity,
        message: HmErrorCode.DUPLICATE_UNIT.message(unit.id),
        startOffset: unit.startOffset,
        endOffset: unit.endOffset,
      });
    } else {
      unitById.set(unit.id, unit);
    }
  }

  const orderedIds = [...unitById.keys()];

  // Self-references & undefined context IDs
  const rawEdges: HarrisEdge[] = [];
  for (const unit of unitById.values()) {
    const checkList = (
      refs: Array<{ target: string; startOffset: number; endOffset: number }>,
      relation: "above" | "below" | "cuts" | "equal",
    ): void => {
      for (const ref of refs) {
        if (ref.target === unit.id) {
          diagnostics.push({
            code: HmErrorCode.SELF_REFERENCE.code,
            rule: HmErrorCode.SELF_REFERENCE.rule,
            severity: HmErrorCode.SELF_REFERENCE.severity,
            message: HmErrorCode.SELF_REFERENCE.message(unit.id, relation),
            startOffset: ref.startOffset,
            endOffset: ref.endOffset,
          });
          continue;
        }
        if (!unitById.has(ref.target)) {
          diagnostics.push({
            code: HmErrorCode.UNDEFINED_CONTEXT.code,
            rule: HmErrorCode.UNDEFINED_CONTEXT.rule,
            severity: HmErrorCode.UNDEFINED_CONTEXT.severity,
            message: HmErrorCode.UNDEFINED_CONTEXT.message(ref.target, relation, unit.id),
            startOffset: ref.startOffset,
            endOffset: ref.endOffset,
          });
          continue;
        }
        if (relation === "above") {
          rawEdges.push({ from: unit.id, to: ref.target, relation: "above" });
        } else if (relation === "below") {
          rawEdges.push({ from: ref.target, to: unit.id, relation: "below" });
        } else if (relation === "cuts") {
          rawEdges.push({ from: unit.id, to: ref.target, relation: "cuts" });
        }
      }
    };

    checkList(unit.above, "above");
    checkList(unit.below, "below");
    checkList(unit.cuts, "cuts");
    checkList(unit.equal, "equal");
  }

  // Union-Find for `equal` equivalence classes
  const parent = new Map<string, string>();
  for (const id of orderedIds) parent.set(id, id);

  const find = (x: string): string => {
    let cur = x;
    while (parent.get(cur) !== cur) {
      cur = parent.get(cur)!;
    }
    let walk = x;
    while (walk !== cur) {
      const nxt = parent.get(walk)!;
      parent.set(walk, cur);
      walk = nxt;
    }
    return cur;
  };

  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (const unit of unitById.values()) {
    for (const eq of unit.equal) {
      if (eq.target !== unit.id && unitById.has(eq.target)) {
        union(unit.id, eq.target);
      }
    }
  }

  const classMembers = new Map<string, string[]>();
  for (const id of orderedIds) {
    const rep = find(id);
    const list = classMembers.get(rep) ?? [];
    list.push(id);
    classMembers.set(rep, list);
  }
  const equivalenceClasses = [...classMembers.values()];
  const reps = [...classMembers.keys()];

  // Directed graph on equivalence-class representatives: later -> earlier
  const adj = new Map<string, Set<string>>();
  for (const rep of reps) adj.set(rep, new Set<string>());

  let hasCycle = false;
  const reportedCycleKeys = new Set<string>();

  for (const edge of rawEdges) {
    const fromRep = find(edge.from);
    const toRep = find(edge.to);
    if (fromRep === toRep) {
      hasCycle = true;
      const key = `eq:${fromRep}:${edge.from}->${edge.to}`;
      if (!reportedCycleKeys.has(key)) {
        reportedCycleKeys.add(key);
        const u = unitById.get(edge.from)!;
        diagnostics.push({
          code: HmErrorCode.STRATIGRAPHIC_CYCLE.code,
          rule: HmErrorCode.STRATIGRAPHIC_CYCLE.rule,
          severity: HmErrorCode.STRATIGRAPHIC_CYCLE.severity,
          message: HmErrorCode.STRATIGRAPHIC_CYCLE.message(
            `${edge.from} (${edge.relation}) -> ${edge.to} (equal to ${edge.from})`,
          ),
          startOffset: u.startOffset,
          endOffset: u.endOffset,
        });
      }
    } else {
      adj.get(fromRep)!.add(toRep);
    }
  }

  // Chronological inversion checks across later -> earlier edges (respecting equal classes)
  const reportedInversions = new Set<string>();
  for (const edge of rawEdges) {
    const laterMembers = classMembers.get(find(edge.from)) ?? [edge.from];
    const earlierMembers = classMembers.get(find(edge.to)) ?? [edge.to];
    for (const lId of laterMembers) {
      const lUnit = unitById.get(lId);
      if (!lUnit?.edtfRange) continue;
      for (const eId of earlierMembers) {
        const eUnit = unitById.get(eId);
        if (!eUnit?.edtfRange) continue;
        if (lUnit.edtfRange.maxYear < eUnit.edtfRange.minYear) {
          const invKey = `${lId}->${eId}:${edge.relation}`;
          if (!reportedInversions.has(invKey)) {
            reportedInversions.add(invKey);
            diagnostics.push({
              code: HmErrorCode.CHRONOLOGICAL_INVERSION.code,
              rule: HmErrorCode.CHRONOLOGICAL_INVERSION.rule,
              severity: HmErrorCode.CHRONOLOGICAL_INVERSION.severity,
              message: HmErrorCode.CHRONOLOGICAL_INVERSION.message(
                lUnit.id,
                lUnit.edtf ?? lUnit.edtfRange.raw,
                eUnit.id,
                eUnit.edtf ?? eUnit.edtfRange.raw,
                edge.relation,
              ),
              startOffset: lUnit.startOffset,
              endOffset: lUnit.endOffset,
            });
          }
        }
      }
    }
  }

  // DFS cycle detection on equivalence-class graph
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const stackPos = new Map<string, number>();

  const dfs = (u: string): void => {
    color.set(u, 1);
    stackPos.set(u, stack.length);
    stack.push(u);

    for (const v of adj.get(u) ?? []) {
      const c = color.get(v) ?? 0;
      if (c === 1) {
        hasCycle = true;
        const startIdx = stackPos.get(v) ?? 0;
        const cycle = [...stack.slice(startIdx), v];
        const key = [...cycle.slice(0, -1)].sort().join(",");
        if (!reportedCycleKeys.has(key)) {
          reportedCycleKeys.add(key);
          const anchor = unitById.get(v)!;
          diagnostics.push({
            code: HmErrorCode.STRATIGRAPHIC_CYCLE.code,
            rule: HmErrorCode.STRATIGRAPHIC_CYCLE.rule,
            severity: HmErrorCode.STRATIGRAPHIC_CYCLE.severity,
            message: HmErrorCode.STRATIGRAPHIC_CYCLE.message(cycle.join(" -> ")),
            startOffset: anchor.startOffset,
            endOffset: anchor.endOffset,
          });
        }
      } else if (c === 0) {
        dfs(v);
      }
    }

    stack.pop();
    stackPos.delete(u);
    color.set(u, 2);
  };

  for (const rep of reps) {
    if ((color.get(rep) ?? 0) === 0) {
      dfs(rep);
    }
  }

  // Transitive reduction & topological strata layers (when acyclic)
  const reducedEdges: Array<{ readonly from: string; readonly to: string }> = [];
  const layers: string[][] = [];
  const repLayer = new Map<string, number>();

  if (!hasCycle && reps.length > 0) {
    // Compute transitive reachability per node
    const reachable = new Map<string, Set<string>>();
    const getReachable = (u: string): Set<string> => {
      const cached = reachable.get(u);
      if (cached) return cached;
      const res = new Set<string>();
      for (const v of adj.get(u) ?? []) {
        res.add(v);
        for (const w of getReachable(v)) {
          res.add(w);
        }
      }
      reachable.set(u, res);
      return res;
    };
    for (const rep of reps) getReachable(rep);

    // An edge (u, v) is in the transitive reduction iff no intermediate w has u -> w and w ~>+ v
    for (const u of reps) {
      const neighbors = adj.get(u)!;
      for (const v of neighbors) {
        let hasIndirectPath = false;
        for (const w of neighbors) {
          if (w !== v && getReachable(w).has(v)) {
            hasIndirectPath = true;
            break;
          }
        }
        if (!hasIndirectPath) {
          reducedEdges.push({ from: u, to: v });
        }
      }
    }

    // Topological longest-path strata layering (layer 0 = youngest/topmost)
    const inDegree = new Map<string, number>();
    for (const rep of reps) inDegree.set(rep, 0);
    for (const u of reps) {
      for (const v of adj.get(u)!) {
        inDegree.set(v, (inDegree.get(v) ?? 0) + 1);
      }
    }

    const queue: string[] = [];
    for (const rep of reps) {
      if ((inDegree.get(rep) ?? 0) === 0) {
        repLayer.set(rep, 0);
        queue.push(rep);
      }
    }

    let head = 0;
    while (head < queue.length) {
      const u = queue[head++]!;
      const uLayer = repLayer.get(u) ?? 0;
      for (const v of adj.get(u)!) {
        const prevLayer = repLayer.get(v) ?? 0;
        if (uLayer + 1 > prevLayer) {
          repLayer.set(v, uLayer + 1);
        }
        const nextDeg = (inDegree.get(v) ?? 0) - 1;
        inDegree.set(v, nextDeg);
        if (nextDeg === 0) {
          queue.push(v);
        }
      }
    }

    const maxLayer = Math.max(0, ...repLayer.values());
    for (let l = 0; l <= maxLayer; l++) layers.push([]);
    for (const id of orderedIds) {
      const layerIdx = repLayer.get(find(id));
      if (layerIdx !== undefined) {
        layers[layerIdx]!.push(id);
      }
    }
  }

  const units: HarrisUnitRecord[] = [...unitById.values()].map((u) => {
    const rep = find(u.id);
    return {
      id: u.id,
      type: u.type,
      period: u.period,
      edtf: u.edtf,
      edtfRange: u.edtfRange,
      above: u.above.map((a) => a.target),
      below: u.below.map((b) => b.target),
      cuts: u.cuts.map((c) => c.target),
      equal: u.equal.map((e) => e.target),
      equivalenceClass: rep,
      layer: repLayer.get(rep) ?? null,
    };
  });

  return {
    matrixName: doc.matrixName,
    units,
    equivalenceClasses,
    rawEdges,
    reducedEdges,
    layers,
    diagnostics,
  };
}

/**
 * Runs static semantic and stratigraphic lints over a parsed `@modelscript/harris-matrix` WASM GLR CST:
 * - `HM1001`: Syntax / parse error
 * - `HM2001`: Duplicate unit ID
 * - `HM2002`: Undefined context ID reference
 * - `HM2003`: Self-reference in stratigraphic relation
 * - `HM3001`: Stratigraphic cycle (including `cuts` and `equal` equivalences)
 * - `HM4001`: Chronological inversion across `above` / `below` / `cuts` using EDTF dates
 */
export function lintHarrisMatrixDocument(
  rootNode: HarrisSyntaxNode,
  sourceText?: string,
): HarrisMatrixLintDiagnostic[] {
  const diagnostics: HarrisMatrixLintDiagnostic[] = [];
  const matrices = extractMatricesFromCst(rootNode, sourceText, diagnostics);
  for (const m of matrices) {
    analyzeMatrix(m, diagnostics);
  }
  return diagnostics;
}

/**
 * Parses and analyzes a Harris Matrix DSL source string, returning units,
 * transitive-reduction DAG edges, topological strata layers, and diagnostics.
 */
export function computeHarrisMatrix(source: string): HarrisMatrixResult {
  const diagnostics: HarrisMatrixLintDiagnostic[] = [];
  const matrices = parseHarrisMatrixSource(source, diagnostics);
  if (matrices.length === 0) {
    return {
      matrixName: null,
      units: [],
      equivalenceClasses: [],
      rawEdges: [],
      reducedEdges: [],
      layers: [],
      diagnostics,
    };
  }
  if (matrices.length === 1) {
    return analyzeMatrix(matrices[0]!, diagnostics);
  }
  const combinedUnits: HarrisUnitRecord[] = [];
  const combinedEq: string[][] = [];
  const combinedRaw: HarrisEdge[] = [];
  const combinedReduced: Array<{ readonly from: string; readonly to: string }> = [];
  const combinedLayers: string[][] = [];
  for (const m of matrices) {
    const res = analyzeMatrix(m, diagnostics);
    combinedUnits.push(...res.units);
    combinedEq.push(...res.equivalenceClasses);
    combinedRaw.push(...res.rawEdges);
    combinedReduced.push(...res.reducedEdges);
    for (let i = 0; i < res.layers.length; i++) {
      if (!combinedLayers[i]) combinedLayers[i] = [];
      combinedLayers[i]!.push(...res.layers[i]!);
    }
  }
  return {
    matrixName: matrices[0]!.matrixName,
    units: combinedUnits,
    equivalenceClasses: combinedEq,
    rawEdges: combinedRaw,
    reducedEdges: combinedReduced,
    layers: combinedLayers,
    diagnostics,
  };
}
