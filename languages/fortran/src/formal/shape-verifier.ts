// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Separation-Logic Shape Verifier for Fortran Derived-Type `POINTER` Linked Structures.
 *
 * Uses `@modelscript/formal`'s `ShapeDomain`, `ShapeState`, `SymbolicHeap`,
 * `checkDerefSafety`, `isAcyclic`, `foldSymbolicHeap`, and `unfoldListSeg` to analyze
 * Fortran `TYPE(...)` / `POINTER` / `TARGET` linked structures (`ALLOCATE(p)`,
 * `p%next => q`, `NULLIFY(p)`, `p => NULL()`, `IF (ASSOCIATED(p)) THEN ...`,
 * `DO WHILE (ASSOCIATED(p)) ...`, `DEALLOCATE(p)`) and detect:
 *   - `F_VERIFY_SHAPE_NULL_DEREF`: component dereference `p%field` without a dominating
 *     `ALLOCATE(p)` or `ASSOCIATED(p)` guard
 *   - `F_VERIFY_SHAPE_CYCLE`: cycle introduced via pointer linking (`p%next => p`, etc.)
 *   - `F_VERIFY_SHAPE_LEAK`: allocated pointer overwritten (`p => ...` / `NULLIFY(p)`) or
 *     going out of scope without `DEALLOCATE(p)` or escaping via `TARGET` / dummy out-arg
 */

import {
  checkDerefSafety,
  foldSymbolicHeap,
  isAcyclic,
  NULL_PTR,
  ShapeDomain,
  ShapeState,
  unfoldListSeg,
  type PureConstraint,
  type SpatialAtom,
  type SymbolicHeap,
} from "@modelscript/formal";

export type FortranShapeDiagnosticCode = "F_VERIFY_SHAPE_NULL_DEREF" | "F_VERIFY_SHAPE_CYCLE" | "F_VERIFY_SHAPE_LEAK";

export interface FortranShapeDiagnostic {
  readonly code: FortranShapeDiagnosticCode;
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly line: number;
  readonly col: number;
  readonly column: number;
  readonly unitName?: string | undefined;
}

export interface FortranShapeVerificationOptions {
  readonly nextField?: string | undefined;
  readonly prevField?: string | undefined;
  readonly maxIterations?: number | undefined;
}

export interface FortranShapeVerificationResult {
  readonly verified: boolean;
  readonly diagnostics: FortranShapeDiagnostic[];
}

interface LogicalLine {
  readonly text: string;
  readonly line: number;
}

interface DerivedTypeDef {
  readonly nameUpper: string;
  readonly fields: Map<string, { fieldLower: string; typeUpper?: string | undefined; isPointer: boolean }>;
  readonly selfRefPointerFields: Set<string>;
}

interface AllocOrigin {
  readonly id: string;
  readonly line: number;
  readonly col: number;
  freed: boolean;
}

interface UnitPtrDecl {
  readonly nameUpper: string;
  readonly typeUpper?: string | undefined;
  readonly isPointer: boolean;
  readonly isTarget: boolean;
  readonly intent?: "in" | "out" | "inout" | undefined;
  readonly isParam: boolean;
  readonly isReturnVar: boolean;
  readonly initNull: boolean;
  readonly initTarget?: string | undefined;
  readonly line: number;
}

type ShapeStmt =
  | { kind: "allocate"; items: string[]; line: number }
  | { kind: "deallocate"; items: string[]; line: number }
  | { kind: "nullify"; items: string[]; line: number }
  | { kind: "pointerAssign"; lhs: string; rhs: string; line: number }
  | { kind: "expr"; text: string; line: number }
  | { kind: "if"; condText: string; thenBody: ShapeStmt[]; elseBody: ShapeStmt[]; line: number }
  | { kind: "doWhile"; condText: string; body: ShapeStmt[]; line: number }
  | { kind: "do"; body: ShapeStmt[]; line: number }
  | { kind: "return"; line: number };

interface ParsedShapeUnit {
  readonly name: string;
  readonly kind: "MODULE" | "SUBROUTINE" | "FUNCTION" | "PROGRAM" | "SCRIPT";
  readonly params: string[];
  readonly returnVar?: string | undefined;
  readonly decls: Map<string, UnitPtrDecl>;
  readonly stmts: ShapeStmt[];
  readonly startLine: number;
  readonly endLine: number;
}

interface ShapeAnalysisCtx {
  readonly shapeDomain: ShapeDomain;
  readonly nextField: string;
  readonly prevField: string;
  readonly linkFields: Set<string>;
  readonly allFields: Set<string>;
  readonly pointerVars: Set<string>;
  readonly targetVars: Set<string>;
  readonly varTypes: Map<string, string>;
  readonly derivedTypes: Map<string, DerivedTypeDef>;
  readonly paramRoots: Set<string>;
  readonly globalRoots: Set<string>;
  readonly returnVar?: string | undefined;
  readonly allocOrigins: Map<string, AllocOrigin>;
  readonly diagnostics: FortranShapeDiagnostic[];
  readonly emittedKeys: Set<string>;
  readonly unitName: string;
  readonly maxIterations: number;
  freshCounter: number;
  allocCounter: number;
}

function stripInlineComment(raw: string): string {
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "!") {
      return raw.slice(0, i);
    }
  }
  return raw;
}

function mergeFortranLines(source: string): LogicalLine[] {
  const rawLines = source.split(/\r?\n/);
  const isFixedForm = rawLines.some((l) => /^[cC*]\s/.test(l) || (l.length >= 6 && /^ {5}[^\s0]/.test(l)));
  const out: LogicalLine[] = [];
  let pending = "";
  let pendingLine = 1;
  let inCont = false;

  for (let idx = 0; idx < rawLines.length; idx++) {
    const lineNo = idx + 1;
    let line = rawLines[idx] ?? "";
    if (isFixedForm && /^[cC*]/.test(line)) continue;
    line = stripInlineComment(line);
    if (!line.trim()) {
      if (!inCont) continue;
    }

    if (isFixedForm && line.length >= 6 && /^ {5}[^\s0]/.test(line)) {
      const cont = line.slice(6).trim();
      if (out.length > 0 && !inCont) {
        const prev = out.pop()!;
        pending = `${prev.text} ${cont}`.trim();
        pendingLine = prev.line;
      } else {
        pending = `${pending} ${cont}`.trim();
      }
      out.push({ text: pending, line: pendingLine });
      pending = "";
      inCont = false;
      continue;
    }

    const trimmedEnd = line.trimEnd();
    const hasCont = trimmedEnd.endsWith("&");
    let seg = hasCont ? trimmedEnd.slice(0, -1).trimEnd() : trimmedEnd;
    if (inCont && seg.trimStart().startsWith("&")) {
      seg = seg.trimStart().slice(1);
    }
    if (!inCont) {
      pendingLine = lineNo;
      pending = seg.trim();
    } else {
      pending = `${pending} ${seg.trim()}`.trim();
    }
    if (hasCont) {
      inCont = true;
    } else {
      if (pending) out.push({ text: pending, line: pendingLine });
      pending = "";
      inCont = false;
    }
  }
  if (pending) out.push({ text: pending, line: pendingLine });
  return out;
}

function splitTopLevelCommas(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === "(" || ch === "[") {
      depth++;
      cur += ch;
    } else if (ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "," && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function findTopLevelPointerArrow(text: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length - 1; i++) {
    const ch = text[i] ?? "";
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(" || ch === "[") {
      depth++;
    } else if (ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && ch === "=" && text[i + 1] === ">") {
      return i;
    }
  }
  return -1;
}

function findBalancedCloseParen(text: string, openParenIdx: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openParenIdx; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function emitDiag(
  ctx: ShapeAnalysisCtx,
  code: FortranShapeDiagnosticCode,
  severity: "error" | "warning",
  message: string,
  line: number,
  col = 1,
): void {
  const key = `${code}:${line}:${message}`;
  if (ctx.emittedKeys.has(key)) return;
  ctx.emittedKeys.add(key);
  ctx.diagnostics.push({
    code,
    severity,
    message,
    line,
    col,
    column: col,
    unitName: ctx.unitName,
  });
}

// ---------------------------------------------------------------------------
// Symbolic Heap Helpers (mirroring ShapeDomain primitives)
// ---------------------------------------------------------------------------

function buildEquivalenceClasses(heap: SymbolicHeap): Map<string, string> {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    if (!parent.has(x)) parent.set(x, x);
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
    if (ra === rb) return;
    if (ra === NULL_PTR) parent.set(rb, ra);
    else if (rb === NULL_PTR) parent.set(ra, rb);
    else if (ra < rb) parent.set(rb, ra);
    else parent.set(ra, rb);
  };

  parent.set(NULL_PTR, NULL_PTR);
  for (const c of heap.pure) {
    if (c.kind === "eq") union(c.lhs, c.rhs);
    else if (c.kind === "isNull") union(c.varName, NULL_PTR);
  }
  return parent;
}

function resolveRepInHeap(heap: SymbolicHeap, v: string): string {
  const parent = buildEquivalenceClasses(heap);
  let cur = v === "null" || v === "NULL" ? NULL_PTR : v;
  if (!parent.has(cur)) return cur;
  while (parent.get(cur) !== cur) {
    cur = parent.get(cur)!;
  }
  return cur;
}

function stripVarConstraints(heap: SymbolicHeap, varName: string): SymbolicHeap {
  const pure: PureConstraint[] = [];
  for (const c of heap.pure) {
    if (c.kind === "eq" || c.kind === "neq") {
      if (c.lhs === varName || c.rhs === varName) continue;
    } else if (c.varName === varName) {
      continue;
    }
    pure.push(c);
  }
  return { pure, spatial: [...heap.spatial] };
}

function setVarToNullInHeap(heap: SymbolicHeap, varName: string): SymbolicHeap {
  const stripped = stripVarConstraints(heap, varName);
  return {
    pure: [...stripped.pure, { kind: "isNull", varName }],
    spatial: stripped.spatial,
  };
}

function setVarAliasInHeap(heap: SymbolicHeap, varName: string, targetVar: string): SymbolicHeap {
  const stripped = stripVarConstraints(heap, varName);
  if (varName === targetVar) return stripped;
  const targetRep = resolveRepInHeap(stripped, targetVar);
  if (targetRep === NULL_PTR) {
    return {
      pure: [...stripped.pure, { kind: "isNull", varName }],
      spatial: stripped.spatial,
    };
  }
  return {
    pure: [...stripped.pure, { kind: "eq", lhs: varName, rhs: targetVar }],
    spatial: stripped.spatial,
  };
}

function collectReachableHeapNodes(heap: SymbolicHeap, roots: Iterable<string>): Set<string> {
  const parent = buildEquivalenceClasses(heap);
  const find = (x: string): string => {
    const norm = x === "null" || x === "NULL" ? NULL_PTR : x;
    if (!parent.has(norm)) return norm;
    let cur = norm;
    while (parent.get(cur) !== cur) cur = parent.get(cur)!;
    return cur;
  };

  const adj = new Map<string, string[]>();
  const addEdge = (from: string, to: string): void => {
    const rf = find(from);
    const rt = find(to);
    if (rf === NULL_PTR || rt === NULL_PTR) return;
    const list = adj.get(rf);
    if (list) list.push(rt);
    else adj.set(rf, [rt]);
  };

  for (const atom of heap.spatial) {
    if (atom.kind === "pts") {
      for (const dst of Object.values(atom.fields)) {
        addEdge(atom.varName, dst);
      }
    } else if (atom.kind === "lseg") {
      addEdge(atom.head, atom.tail);
    } else {
      addEdge(atom.head, atom.tail);
      addEdge(atom.tail, atom.next);
      addEdge(atom.tail, atom.prev);
    }
  }

  const visited = new Set<string>();
  const queue: string[] = [];
  for (const r of roots) {
    const rr = find(r);
    if (rr !== NULL_PTR && !visited.has(rr)) {
      visited.add(rr);
      queue.push(rr);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    if (!cur) continue;
    for (const nxt of adj.get(cur) ?? []) {
      if (!visited.has(nxt)) {
        visited.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return visited;
}

function ensurePtsForVar(heap: SymbolicHeap, varName: string): SymbolicHeap {
  const rep = resolveRepInHeap(heap, varName);
  if (rep === NULL_PTR) return heap;

  for (const atom of heap.spatial) {
    if (atom.kind === "pts" && resolveRepInHeap(heap, atom.varName) === rep) {
      return heap;
    }
  }

  const segIdx = heap.spatial.findIndex((a) => a.kind === "lseg" && resolveRepInHeap(heap, a.head) === rep);
  if (segIdx !== -1) {
    const unfolded = unfoldListSeg(heap, varName);
    for (const u of unfolded) {
      const hasPts = u.spatial.some((a) => a.kind === "pts" && resolveRepInHeap(u, a.varName) === rep);
      if (hasPts) return u;
    }
  }

  return heap;
}

function readFieldTargetInHeap(heap: SymbolicHeap, varName: string, field: string): string | null {
  const rep = resolveRepInHeap(heap, varName);
  for (const atom of heap.spatial) {
    if (atom.kind === "pts" && resolveRepInHeap(heap, atom.varName) === rep) {
      return atom.fields[field] ?? null;
    }
  }
  return null;
}

function writeFieldInHeap(heap: SymbolicHeap, varName: string, field: string, rhsTarget: string): SymbolicHeap {
  const rep = resolveRepInHeap(heap, varName);
  const nextSpatial: SpatialAtom[] = heap.spatial.map((atom) => {
    if (atom.kind === "pts" && resolveRepInHeap(heap, atom.varName) === rep) {
      return {
        kind: "pts",
        varName: atom.varName,
        fields: { ...atom.fields, [field]: rhsTarget },
      };
    }
    return atom;
  });
  return { pure: [...heap.pure], spatial: nextSpatial };
}

function removePtsInHeap(heap: SymbolicHeap, varName: string): { heap: SymbolicHeap; freedNodeId: string | null } {
  const rep = resolveRepInHeap(heap, varName);
  let freedNodeId: string | null = null;
  const nextSpatial: SpatialAtom[] = [];
  for (const atom of heap.spatial) {
    if (atom.kind === "pts" && resolveRepInHeap(heap, atom.varName) === rep && freedNodeId === null) {
      freedNodeId = atom.varName;
      continue;
    }
    nextSpatial.push(atom);
  }
  return {
    heap: { pure: [...heap.pure], spatial: nextSpatial },
    freedNodeId,
  };
}

function buildDefaultFieldsForVar(varUpper: string, ctx: ShapeAnalysisCtx): Record<string, string> {
  const fields: Record<string, string> = {
    [ctx.nextField]: NULL_PTR,
  };
  const typeUpper = ctx.varTypes.get(varUpper);
  const dt = typeUpper ? ctx.derivedTypes.get(typeUpper) : undefined;
  if (dt) {
    for (const [fLower, fInfo] of dt.fields) {
      fields[fLower] = fInfo.isPointer ? NULL_PTR : `_val_${ctx.freshCounter++}`;
    }
  }
  for (const lf of ctx.linkFields) {
    if (!(lf in fields)) fields[lf] = NULL_PTR;
  }
  for (const af of ctx.allFields) {
    if (!(af in fields)) fields[af] = `_val_${ctx.freshCounter++}`;
  }
  return fields;
}

function buildMaterializedFieldsForVar(varUpper: string, ctx: ShapeAnalysisCtx): Record<string, string> {
  const fields: Record<string, string> = {
    [ctx.nextField]: `_fresh_${ctx.freshCounter++}`,
  };
  const typeUpper = ctx.varTypes.get(varUpper);
  const dt = typeUpper ? ctx.derivedTypes.get(typeUpper) : undefined;
  if (dt) {
    for (const [fLower] of dt.fields) {
      fields[fLower] = `_fresh_${ctx.freshCounter++}`;
    }
  }
  for (const lf of ctx.linkFields) {
    if (!(lf in fields)) fields[lf] = `_fresh_${ctx.freshCounter++}`;
  }
  for (const af of ctx.allFields) {
    if (!(af in fields)) fields[af] = `_fresh_${ctx.freshCounter++}`;
  }
  return fields;
}

// ---------------------------------------------------------------------------
// Parsing Derived Types, Units, and Statements
// ---------------------------------------------------------------------------

function extractDerivedTypeFromAttrs(attrsText: string): string | undefined {
  const m = /\b(?:TYPE|CLASS)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/i.exec(attrsText);
  return m?.[1]?.toUpperCase();
}

function parseDerivedTypeDefinitions(lines: readonly LogicalLine[]): Map<string, DerivedTypeDef> {
  const types = new Map<string, DerivedTypeDef>();
  let currentType: DerivedTypeDef | null = null;
  let inContains = false;

  for (const entry of lines) {
    const t = entry.text.trim();
    if (!t) continue;

    if (currentType) {
      if (/^END\s*TYPE\b/i.test(t)) {
        types.set(currentType.nameUpper, currentType);
        currentType = null;
        inContains = false;
        continue;
      }
      if (/^CONTAINS\b/i.test(t)) {
        inContains = true;
        continue;
      }
      if (inContains || /^PROCEDURE\b|^GENERIC\b|^FINAL\b/i.test(t)) {
        continue;
      }
      const dcol = t.indexOf("::");
      if (dcol !== -1) {
        const attrs = t.slice(0, dcol);
        const decls = t.slice(dcol + 2);
        const isPtr = /\bPOINTER\b/i.test(attrs);
        const fieldTypeUpper = extractDerivedTypeFromAttrs(attrs);
        for (const item of splitTopLevelCommas(decls)) {
          const idM = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(item);
          if (!idM?.[1]) continue;
          const fLower = idM[1].toLowerCase();
          currentType.fields.set(fLower, {
            fieldLower: fLower,
            typeUpper: fieldTypeUpper,
            isPointer: isPtr,
          });
          if (isPtr && fieldTypeUpper === currentType.nameUpper) {
            currentType.selfRefPointerFields.add(fLower);
          }
        }
      }
      continue;
    }

    // Match `TYPE :: node` or `TYPE, ... :: node` or `TYPE node` (but NOT `TYPE(node) :: ...` or `TYPE IS (...)`)
    const typeStartM = /^TYPE(?:\s*,\s*[A-Za-z_][A-Za-z0-9_()\s,]*)?\s*(?:::|\s)\s*([A-Za-z_][A-Za-z0-9_]*)\s*$/i.exec(
      t,
    );
    if (typeStartM && !/^TYPE\s*\(/i.test(t) && !/^TYPE\s+IS\b/i.test(t)) {
      const nameUpper = typeStartM[1]!.toUpperCase();
      currentType = {
        nameUpper,
        fields: new Map(),
        selfRefPointerFields: new Set(),
      };
      inContains = false;
    }
  }

  return types;
}

function parseStmtBlock(
  lines: readonly LogicalLine[],
  startIdx: number,
  stopTokens: readonly ("endif" | "else" | "enddo" | "endunit")[],
  endLine: number,
): { stmts: ShapeStmt[]; nextIdx: number; stoppedBy: string | null } {
  const stmts: ShapeStmt[] = [];
  let idx = startIdx;

  const parseLeaf = (text: string, line: number): ShapeStmt | null => {
    const trimmed = text.trim();
    if (!trimmed) return null;

    // Skip non-executable declarations, headers, USE, IMPLICIT, TYPE blocks
    if (
      /^(?:IMPLICIT|USE|CONTAINS|INTERFACE|PUBLIC|PRIVATE|SAVE|PARAMETER|DIMENSION|ALLOCATABLE|OPTIONAL|VALUE|INTENT|POINTER|TARGET|EXTERNAL|INTRINSIC|COMMON|EQUIVALENCE|DATA)\b/i.test(
        trimmed,
      ) &&
      !/^[A-Za-z_][A-Za-z0-9_]*\s*(?:%[A-Za-z_][A-Za-z0-9_]*)*\s*(?:=>|=[^=>])/i.test(trimmed)
    ) {
      return null;
    }
    if (trimmed.includes("::")) {
      return null;
    }
    if (/^(?:REAL|INTEGER|DOUBLE\s+PRECISION|LOGICAL|COMPLEX|CHARACTER|TYPE|CLASS)\b/i.test(trimmed)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*\s*(?:%[A-Za-z_][A-Za-z0-9_]*)*\s*(?:=>|=[^=>])/i.test(trimmed)) {
        return null;
      }
    }

    if (/^RETURN\b/i.test(trimmed)) {
      return { kind: "return", line };
    }

    const allocM = /^ALLOCATE\s*\((.+)\)\s*$/i.exec(trimmed);
    if (allocM?.[1]) {
      let body = allocM[1].trim();
      const dcol = body.indexOf("::");
      if (dcol !== -1) body = body.slice(dcol + 2).trim();
      const items: string[] = [];
      for (const part of splitTopLevelCommas(body)) {
        if (/^(?:STAT|ERRMSG|SOURCE|MOLD)\s*=/i.test(part.trim())) continue;
        const clean = part
          .trim()
          .replace(/\([^)]*\)\s*$/, "")
          .trim();
        if (clean) items.push(clean);
      }
      return { kind: "allocate", items, line };
    }

    const deallocM = /^DEALLOCATE\s*\((.+)\)\s*$/i.exec(trimmed);
    if (deallocM?.[1]) {
      const items: string[] = [];
      for (const part of splitTopLevelCommas(deallocM[1])) {
        if (/^(?:STAT|ERRMSG)\s*=/i.test(part.trim())) continue;
        const clean = part
          .trim()
          .replace(/\([^)]*\)\s*$/, "")
          .trim();
        if (clean) items.push(clean);
      }
      return { kind: "deallocate", items, line };
    }

    const nullifyM = /^NULLIFY\s*\((.+)\)\s*$/i.exec(trimmed);
    if (nullifyM?.[1]) {
      const items = splitTopLevelCommas(nullifyM[1])
        .map((s) => s.trim())
        .filter(Boolean);
      return { kind: "nullify", items, line };
    }

    const arrowIdx = findTopLevelPointerArrow(trimmed);
    if (arrowIdx !== -1) {
      const lhs = trimmed.slice(0, arrowIdx).trim();
      const rhs = trimmed.slice(arrowIdx + 2).trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*(?:\s*%\s*[A-Za-z_][A-Za-z0-9_]*)*$/.test(lhs)) {
        return { kind: "pointerAssign", lhs, rhs, line };
      }
    }

    return { kind: "expr", text: trimmed, line };
  };

  while (idx < lines.length) {
    const entry = lines[idx]!;
    if (entry.line > endLine) break;
    const t = entry.text.trim();

    if (/^TYPE\b(?:\s*,|\s+[A-Za-z_])/i.test(t) && !/^TYPE\s*\(/i.test(t) && !/^TYPE\s+IS\b/i.test(t)) {
      // Skip derived type block
      idx++;
      while (idx < lines.length && !/^END\s*TYPE\b/i.test(lines[idx]!.text.trim())) {
        idx++;
      }
      if (idx < lines.length) idx++;
      continue;
    }

    if (stopTokens.includes("endif") && /^END\s*IF\b/i.test(t)) {
      return { stmts, nextIdx: idx + 1, stoppedBy: "endif" };
    }
    if (stopTokens.includes("else") && /^ELSE\s*IF\s*\(/i.test(t)) {
      return { stmts, nextIdx: idx, stoppedBy: "elseif" };
    }
    if (stopTokens.includes("else") && /^ELSE\b/i.test(t)) {
      return { stmts, nextIdx: idx + 1, stoppedBy: "else" };
    }
    if (stopTokens.includes("enddo") && /^END\s*DO\b/i.test(t)) {
      return { stmts, nextIdx: idx + 1, stoppedBy: "enddo" };
    }
    if (/^END\s*(?:SUBROUTINE|FUNCTION|PROGRAM|MODULE)\b/i.test(t) || /^CONTAINS\b/i.test(t)) {
      return { stmts, nextIdx: idx + 1, stoppedBy: "endunit" };
    }

    const ifStartM = /^(?:ELSE\s*)?IF\s*\(/i.exec(t);
    if (ifStartM) {
      const openIdx = t.indexOf("(");
      const closeIdx = findBalancedCloseParen(t, openIdx);
      if (closeIdx !== -1) {
        const condText = t.slice(openIdx + 1, closeIdx).trim();
        const rest = t.slice(closeIdx + 1).trim();
        idx++;

        if (/^THEN\b/i.test(rest)) {
          const thenRes = parseStmtBlock(lines, idx, ["endif", "else"], endLine);
          idx = thenRes.nextIdx;
          let elseBody: ShapeStmt[] = [];
          if (thenRes.stoppedBy === "else") {
            const elseRes = parseStmtBlock(lines, idx, ["endif"], endLine);
            idx = elseRes.nextIdx;
            elseBody = elseRes.stmts;
          } else if (thenRes.stoppedBy === "elseif" && idx < lines.length) {
            const nextRec = lines[idx]!;
            const elseIfOpen = nextRec.text.indexOf("(");
            const elseIfClose = elseIfOpen !== -1 ? findBalancedCloseParen(nextRec.text, elseIfOpen) : -1;
            if (elseIfClose !== -1) {
              const eCond = nextRec.text.slice(elseIfOpen + 1, elseIfClose).trim();
              idx++;
              const nestedThen = parseStmtBlock(lines, idx, ["endif", "else"], endLine);
              idx = nestedThen.nextIdx;
              let nestedElse: ShapeStmt[] = [];
              if (nestedThen.stoppedBy === "else" || nestedThen.stoppedBy === "elseif") {
                const nestedElseRes = parseStmtBlock(lines, idx, ["endif"], endLine);
                idx = nestedElseRes.nextIdx;
                nestedElse = nestedElseRes.stmts;
              }
              elseBody = [
                {
                  kind: "if",
                  condText: eCond,
                  thenBody: nestedThen.stmts,
                  elseBody: nestedElse,
                  line: nextRec.line,
                },
              ];
            }
          }
          stmts.push({
            kind: "if",
            condText,
            thenBody: thenRes.stmts,
            elseBody,
            line: entry.line,
          });
          continue;
        }

        if (rest) {
          const inner = parseLeaf(rest, entry.line);
          if (inner) {
            stmts.push({
              kind: "if",
              condText,
              thenBody: [inner],
              elseBody: [],
              line: entry.line,
            });
          }
        }
        continue;
      }
    }

    const doWhileM = /^DO\s+(?:\d+\s+)?WHILE\s*\((.+)\)\s*$/i.exec(t);
    if (doWhileM?.[1]) {
      idx++;
      const bodyRes = parseStmtBlock(lines, idx, ["enddo"], endLine);
      idx = bodyRes.nextIdx;
      stmts.push({
        kind: "doWhile",
        condText: doWhileM[1].trim(),
        body: bodyRes.stmts,
        line: entry.line,
      });
      continue;
    }

    if (/^DO\b/i.test(t) && !/^DO\s*$/i.test(t)) {
      idx++;
      const bodyRes = parseStmtBlock(lines, idx, ["enddo"], endLine);
      idx = bodyRes.nextIdx;
      stmts.push({
        kind: "do",
        body: bodyRes.stmts,
        line: entry.line,
      });
      continue;
    }

    idx++;
    const leaf = parseLeaf(t, entry.line);
    if (leaf) stmts.push(leaf);
  }

  return { stmts, nextIdx: idx, stoppedBy: null };
}

function parseProgramUnitsForShape(lines: readonly LogicalLine[]): {
  units: ParsedShapeUnit[];
  moduleGlobals: { pointers: Set<string>; targets: Set<string> };
} {
  const units: ParsedShapeUnit[] = [];
  const moduleGlobals = { pointers: new Set<string>(), targets: new Set<string>() };

  interface RawUnitBuilder {
    name: string;
    kind: ParsedShapeUnit["kind"];
    params: string[];
    returnVar?: string | undefined;
    startIdx: number;
    startLine: number;
    endLine: number;
    decls: Map<string, UnitPtrDecl>;
  }

  let current: RawUnitBuilder | null = null;
  let inTypeBlock = false;
  let inInterfaceBlock = false;

  const finalizeUnit = (builder: RawUnitBuilder, bodyStartIdx: number, endLine: number): void => {
    const paramSet = new Set(builder.params.map((p) => p.toUpperCase()));
    const retUpper = builder.returnVar?.toUpperCase();
    for (let k = builder.startIdx; k < lines.length; k++) {
      const entry = lines[k]!;
      if (entry.line > endLine) break;
      const t = entry.text.trim();
      if (/^TYPE\b(?:\s*,|\s+[A-Za-z_])/i.test(t) && !/^TYPE\s*\(/i.test(t) && !/^TYPE\s+IS\b/i.test(t)) {
        inTypeBlock = true;
        continue;
      }
      if (inTypeBlock) {
        if (/^END\s*TYPE\b/i.test(t)) inTypeBlock = false;
        continue;
      }
      if (/^CONTAINS\b/i.test(t)) break;

      const dcol = t.indexOf("::");
      if (dcol !== -1) {
        const attrs = t.slice(0, dcol);
        const decls = t.slice(dcol + 2);
        const isPtr = /\bPOINTER\b/i.test(attrs);
        const isTarget = /\bTARGET\b/i.test(attrs);
        const intentM = /\bINTENT\s*\(\s*(IN\s*OUT|INOUT|IN|OUT)\s*\)/i.exec(attrs);
        const intent = intentM
          ? ((intentM[1] ?? "").replace(/\s+/g, "").toLowerCase() as "in" | "out" | "inout")
          : undefined;
        const typeUpper = extractDerivedTypeFromAttrs(attrs);
        if (!isPtr && !isTarget) continue;

        for (const item of splitTopLevelCommas(decls)) {
          const nameM = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(item);
          if (!nameM?.[1]) continue;
          const vUpper = nameM[1].toUpperCase();
          const arrowIdx = findTopLevelPointerArrow(item);
          let initNull = false;
          let initTarget: string | undefined;
          if (arrowIdx !== -1) {
            const rhs = item.slice(arrowIdx + 2).trim();
            if (/^NULL\s*\(\s*\)$/i.test(rhs)) initNull = true;
            else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rhs)) initTarget = rhs.toUpperCase();
          }
          const existing = builder.decls.get(vUpper);
          const decl: UnitPtrDecl = {
            nameUpper: vUpper,
            typeUpper: typeUpper ?? existing?.typeUpper,
            isPointer: isPtr || Boolean(existing?.isPointer),
            isTarget: isTarget || Boolean(existing?.isTarget),
            intent: intent ?? existing?.intent,
            isParam: paramSet.has(vUpper),
            isReturnVar: retUpper === vUpper,
            initNull: initNull || Boolean(existing?.initNull),
            initTarget: initTarget ?? existing?.initTarget,
            line: entry.line,
          };
          builder.decls.set(vUpper, decl);
          if (builder.kind === "MODULE") {
            if (decl.isPointer) moduleGlobals.pointers.add(vUpper);
            if (decl.isTarget) moduleGlobals.targets.add(vUpper);
          }
        }
      } else {
        const standaloneM = /^(POINTER|TARGET)\s*(?:::)?\s*(.+)$/i.exec(t);
        if (standaloneM?.[1] && standaloneM[2]) {
          const kw = standaloneM[1].toUpperCase();
          for (const item of splitTopLevelCommas(standaloneM[2])) {
            const nameM = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(item);
            if (!nameM?.[1]) continue;
            const vUpper = nameM[1].toUpperCase();
            const existing = builder.decls.get(vUpper);
            const decl: UnitPtrDecl = {
              nameUpper: vUpper,
              typeUpper: existing?.typeUpper,
              isPointer: kw === "POINTER" || Boolean(existing?.isPointer),
              isTarget: kw === "TARGET" || Boolean(existing?.isTarget),
              intent: existing?.intent,
              isParam: paramSet.has(vUpper),
              isReturnVar: retUpper === vUpper,
              initNull: Boolean(existing?.initNull),
              initTarget: existing?.initTarget,
              line: entry.line,
            };
            builder.decls.set(vUpper, decl);
            if (builder.kind === "MODULE") {
              if (decl.isPointer) moduleGlobals.pointers.add(vUpper);
              if (decl.isTarget) moduleGlobals.targets.add(vUpper);
            }
          }
        }
      }
    }

    if (builder.kind !== "MODULE") {
      const parsedBody = parseStmtBlock(lines, bodyStartIdx, ["endunit"], endLine);
      units.push({
        name: builder.name,
        kind: builder.kind,
        params: builder.params,
        returnVar: builder.returnVar,
        decls: builder.decls,
        stmts: parsedBody.stmts,
        startLine: builder.startLine,
        endLine,
      });
    }
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const entry = lines[idx]!;
    const t = entry.text.trim();
    if (!t) continue;

    if (/^(?:ABSTRACT\s+)?INTERFACE\b/i.test(t)) {
      inInterfaceBlock = true;
      continue;
    }
    if (/^END\s*INTERFACE\b/i.test(t)) {
      inInterfaceBlock = false;
      continue;
    }
    if (inInterfaceBlock) continue;

    if (/^TYPE\b(?:\s*,|\s+[A-Za-z_])/i.test(t) && !/^TYPE\s*\(/i.test(t) && !/^TYPE\s+IS\b/i.test(t)) {
      inTypeBlock = true;
      continue;
    }
    if (inTypeBlock) {
      if (/^END\s*TYPE\b/i.test(t)) inTypeBlock = false;
      continue;
    }

    const endM = /^END\s*(SUBROUTINE|FUNCTION|PROGRAM|MODULE)\b/i.exec(t);
    if (endM) {
      if (current) {
        finalizeUnit(current, current.startIdx + 1, entry.line);
        current = null;
      }
      continue;
    }

    if (/^CONTAINS\b/i.test(t)) {
      if (current && current.kind === "MODULE") {
        finalizeUnit(current, current.startIdx + 1, entry.line);
        current = null;
      }
      continue;
    }

    const hdrM =
      /^(?:(?:PURE|ELEMENTAL|RECURSIVE|REAL(?:\s*(?:\*\s*\d+|\([^)]*\)))?|INTEGER(?:\s*(?:\*\s*\d+|\([^)]*\)))?|DOUBLE\s+PRECISION|LOGICAL|COMPLEX(?:\s*(?:\*\s*\d+|\([^)]*\)))?|CHARACTER(?:\s*(?:\*\s*\d+|\([^)]*\)))?|TYPE\s*\([^)]*\)|CLASS\s*\([^)]*\))\s+)*(SUBROUTINE|FUNCTION|PROGRAM|MODULE)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\(([^)]*)\))?(.*)$/i.exec(
        t,
      );
    if (hdrM && !/^END\b/i.test(t) && !/^MODULE\s+PROCEDURE\b/i.test(t)) {
      if (current) {
        finalizeUnit(current, current.startIdx + 1, entry.line - 1);
      }
      const kind = hdrM[1]!.toUpperCase() as ParsedShapeUnit["kind"];
      const name = hdrM[2]!;
      const params = hdrM[3]
        ? hdrM[3]
            .split(",")
            .map((p) => p.trim().toUpperCase())
            .filter(Boolean)
        : [];
      const tail = hdrM[4] ?? "";
      const resM = /\bRESULT\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/i.exec(tail);
      const returnVar = kind === "FUNCTION" ? (resM?.[1]?.toUpperCase() ?? name.toUpperCase()) : undefined;
      current = {
        name,
        kind,
        params,
        returnVar,
        startIdx: idx,
        startLine: entry.line,
        endLine: entry.line,
        decls: new Map(),
      };
    }
  }

  if (current) {
    const lastLine = lines[lines.length - 1]?.line ?? current.startLine;
    finalizeUnit(current, current.startIdx + 1, lastLine);
  }

  // Top-level script fallback when no explicit PROGRAM/SUBROUTINE/FUNCTION was found
  if (units.length === 0 && lines.length > 0) {
    const lastLine = lines[lines.length - 1]!.line;
    const scriptBuilder: RawUnitBuilder = {
      name: "MAIN",
      kind: "SCRIPT",
      params: [],
      startIdx: 0,
      startLine: 1,
      endLine: lastLine,
      decls: new Map(),
    };
    finalizeUnit(scriptBuilder, 0, lastLine);
  }

  return { units, moduleGlobals };
}

// ---------------------------------------------------------------------------
// Component Reference Extraction & Condition Refinement
// ---------------------------------------------------------------------------

interface ComponentAccess {
  readonly baseUpper: string;
  readonly chain: string[]; // lowercased field names in order (e.g. ["next", "val"])
}

function scanTextForComponentAccesses(text: string, pointerVars: ReadonlySet<string>): ComponentAccess[] {
  const results: ComponentAccess[] = [];
  // Strip string literals first so `%` inside strings is ignored
  let clean = "";
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote) {
      if (ch === quote) quote = null;
      clean += " ";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      clean += " ";
    } else {
      clean += ch;
    }
  }

  const re = /\b([A-Za-z_][A-Za-z0-9_]*)((?:\s*%\s*[A-Za-z_][A-Za-z0-9_]*)+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    const baseUpper = m[1]!.toUpperCase();
    if (!pointerVars.has(baseUpper)) continue;
    const chain = m[2]!
      .split("%")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (chain.length > 0) {
      results.push({ baseUpper, chain });
    }
  }
  return results;
}

function parseComponentChain(exprText: string): { baseUpper: string; chain: string[] } | null {
  const parts = exprText.split("%").map((s) => s.trim());
  if (parts.length === 0) return null;
  const baseM = /^([A-Za-z_][A-Za-z0-9_]*)$/.exec(parts[0]!);
  if (!baseM?.[1]) return null;
  const chain: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    const fM = /^([A-Za-z_][A-Za-z0-9_]*)$/.exec(parts[i]!);
    if (!fM?.[1]) return null;
    chain.push(fM[1].toLowerCase());
  }
  return { baseUpper: baseM[1].toUpperCase(), chain };
}

function checkDerefInState(
  state: ShapeState,
  varUpper: string,
  field: string,
  ctx: ShapeAnalysisCtx,
  line: number,
  col = 1,
): void {
  if (state.isBottom() || state.isTop()) return;
  for (const heap of state.disjuncts) {
    const safety = checkDerefSafety(heap, varUpper, field);
    if (!safety.safe && safety.mayBeNull) {
      emitDiag(
        ctx,
        "F_VERIFY_SHAPE_NULL_DEREF",
        safety.definiteNull ? "error" : "warning",
        `Potential unassociated/NULL pointer dereference on '${varUpper}%${field}': ${safety.reason}`,
        line,
        col,
      );
      return;
    }
  }
}

function checkAccessesInText(text: string, state: ShapeState, ctx: ShapeAnalysisCtx, line: number): void {
  if (state.isBottom() || state.isTop()) return;
  const accesses = scanTextForComponentAccesses(text, ctx.pointerVars);
  for (const acc of accesses) {
    const firstField = acc.chain[0]!;
    checkDerefInState(state, acc.baseUpper, firstField, ctx, line);
    if (acc.chain.length > 1) {
      // Check intermediate hops where concrete target is known in heap
      for (const h of state.disjuncts) {
        let curVar = acc.baseUpper;
        for (let i = 0; i < acc.chain.length - 1; i++) {
          const target = readFieldTargetInHeap(h, curVar, acc.chain[i]!);
          if (!target) break;
          if (target === NULL_PTR) {
            emitDiag(
              ctx,
              "F_VERIFY_SHAPE_NULL_DEREF",
              "error",
              `Definite NULL pointer dereference on '${acc.baseUpper}%${acc.chain.slice(0, i + 2).join("%")}'.`,
              line,
            );
            break;
          }
          curVar = target;
          const nextSafety = checkDerefSafety(h, curVar, acc.chain[i + 1]!);
          if (!nextSafety.safe && nextSafety.mayBeNull) {
            emitDiag(
              ctx,
              "F_VERIFY_SHAPE_NULL_DEREF",
              nextSafety.definiteNull ? "error" : "warning",
              `Potential unassociated/NULL pointer dereference on '${acc.baseUpper}%${acc.chain.slice(0, i + 2).join("%")}': ${nextSafety.reason}`,
              line,
            );
            break;
          }
        }
      }
    }
  }
}

function checkLeaksInState(
  state: ShapeState,
  ctx: ShapeAnalysisCtx,
  roots: Iterable<string>,
  line: number,
  col = 1,
): void {
  if (state.isBottom() || state.isTop()) return;
  for (const [allocId, origin] of ctx.allocOrigins) {
    if (origin.freed) continue;
    let reachableInAll = true;
    for (const heap of state.disjuncts) {
      const hasAtom = heap.spatial.some((a) => a.kind === "pts" && a.varName === allocId);
      if (!hasAtom) continue;
      const reachable = collectReachableHeapNodes(heap, roots);
      const allocRep = resolveRepInHeap(heap, allocId);
      if (!reachable.has(allocRep)) {
        reachableInAll = false;
        break;
      }
    }
    if (!reachableInAll) {
      origin.freed = true;
      emitDiag(
        ctx,
        "F_VERIFY_SHAPE_LEAK",
        "warning",
        `Allocated pointer node '${allocId}' becomes unreachable and leaks memory without DEALLOCATE.`,
        line,
        col,
      );
    }
  }
}

function allLiveRoots(ctx: ShapeAnalysisCtx): Set<string> {
  return new Set<string>([...ctx.pointerVars, ...ctx.targetVars, ...ctx.paramRoots, ...ctx.globalRoots]);
}

function scopeExitRoots(ctx: ShapeAnalysisCtx): Set<string> {
  const roots = new Set<string>([...ctx.paramRoots, ...ctx.globalRoots]);
  if (ctx.returnVar) roots.add(ctx.returnVar);
  return roots;
}

function stripOuterParens(cond: string): string {
  let s = cond.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    const closeIdx = findBalancedCloseParen(s, 0);
    if (closeIdx === s.length - 1) {
      s = s.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return s;
}

function splitTopLevelLogicalOp(cond: string, op: ".AND." | ".OR."): string[] | null {
  const upper = cond.toUpperCase();
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let last = 0;
  for (let i = 0; i < cond.length; i++) {
    const ch = cond[i] ?? "";
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && upper.startsWith(op, i)) {
      parts.push(cond.slice(last, i).trim());
      i += op.length - 1;
      last = i + 1;
    }
  }
  if (parts.length === 0) return null;
  parts.push(cond.slice(last).trim());
  return parts;
}

function refineVarNullity(
  state: ShapeState,
  varUpper: string,
  requireNonNull: boolean,
  ctx: ShapeAnalysisCtx,
  aliasTarget?: string,
): ShapeState {
  if (state.isBottom() || state.isTop()) return state;
  const nextHeaps: SymbolicHeap[] = [];
  for (const heap of state.disjuncts) {
    const rep = resolveRepInHeap(heap, varUpper);
    const segIdx = heap.spatial.findIndex((a) => a.kind === "lseg" && resolveRepInHeap(heap, a.head) === rep);
    const unfoldedHeaps = segIdx !== -1 ? unfoldListSeg(heap, varUpper) : [heap];

    for (const uh of unfoldedHeaps) {
      const pure: PureConstraint[] = [
        ...uh.pure,
        requireNonNull ? { kind: "nonNull", varName: varUpper } : { kind: "isNull", varName: varUpper },
      ];
      if (requireNonNull && aliasTarget) {
        pure.push({ kind: "eq", lhs: varUpper, rhs: aliasTarget });
      }
      const constrained: SymbolicHeap = {
        pure,
        spatial: [...uh.spatial],
      };
      if (requireNonNull) {
        const curRep = resolveRepInHeap(constrained, varUpper);
        const hasPts = constrained.spatial.some(
          (a) => a.kind === "pts" && resolveRepInHeap(constrained, a.varName) === curRep,
        );
        if (!hasPts) {
          const cellName = curRep === varUpper ? `_cell_${ctx.freshCounter++}` : curRep;
          constrained.spatial.push({
            kind: "pts",
            varName: cellName,
            fields: buildMaterializedFieldsForVar(varUpper, ctx),
          });
          if (cellName !== curRep) {
            constrained.pure.push({ kind: "eq", lhs: varUpper, rhs: cellName });
          }
        }
      }
      nextHeaps.push(constrained);
    }
  }
  return ShapeState.fromHeaps(nextHeaps);
}

function refineShapeCondition(state: ShapeState, condText: string, branch: boolean, ctx: ShapeAnalysisCtx): ShapeState {
  if (state.isBottom() || state.isTop()) return state;
  const trimmed = stripOuterParens(condText);

  const orParts = splitTopLevelLogicalOp(trimmed, ".OR.");
  if (orParts && !branch) {
    let cur = state;
    for (const p of orParts) {
      cur = refineShapeCondition(cur, p, false, ctx);
    }
    return cur;
  }

  const andParts = splitTopLevelLogicalOp(trimmed, ".AND.");
  if (andParts && branch) {
    let cur = state;
    for (const p of andParts) {
      cur = refineShapeCondition(cur, p, true, ctx);
    }
    return cur;
  }

  const notM = /^\.NOT\.\s*(.+)$/i.exec(trimmed);
  if (notM?.[1]) {
    return refineShapeCondition(state, notM[1], !branch, ctx);
  }

  const assocM = /^ASSOCIATED\s*\(\s*([^,)]+)(?:\s*,\s*([^)]+))?\s*\)$/i.exec(trimmed);
  if (assocM?.[1]) {
    const arg1 = assocM[1].trim();
    const arg2 = assocM[2]?.trim();
    const chain1 = parseComponentChain(arg1);
    if (chain1 && chain1.chain.length === 0 && ctx.pointerVars.has(chain1.baseUpper)) {
      const chain2 = arg2 ? parseComponentChain(arg2) : null;
      const aliasUpper =
        chain2 &&
        chain2.chain.length === 0 &&
        (ctx.pointerVars.has(chain2.baseUpper) || ctx.targetVars.has(chain2.baseUpper))
          ? chain2.baseUpper
          : undefined;
      return refineVarNullity(state, chain1.baseUpper, branch, ctx, aliasUpper);
    }
    // Guard on p%next: `ASSOCIATED(p%next)`
    if (chain1 && chain1.chain.length === 1 && ctx.pointerVars.has(chain1.baseUpper) && branch) {
      const nextHeaps: SymbolicHeap[] = [];
      for (const h of state.disjuncts) {
        const ensured = ensurePtsForVar(h, chain1.baseUpper);
        const fieldTarget = readFieldTargetInHeap(ensured, chain1.baseUpper, chain1.chain[0]!);
        if (fieldTarget && fieldTarget !== NULL_PTR) {
          nextHeaps.push({
            pure: [...ensured.pure, { kind: "nonNull", varName: fieldTarget }],
            spatial: [...ensured.spatial],
          });
        } else {
          nextHeaps.push(ensured);
        }
      }
      return ShapeState.fromHeaps(nextHeaps);
    }
  }

  return state;
}

// ---------------------------------------------------------------------------
// Abstract Statement Execution
// ---------------------------------------------------------------------------

function evaluateRhsPointer(
  rhsText: string,
  state: ShapeState,
  ctx: ShapeAnalysisCtx,
  line: number,
): { state: ShapeState; targetVar: string } {
  const trimmed = rhsText.trim();
  if (/^NULL\s*\(\s*\)$/i.test(trimmed)) {
    return { state, targetVar: NULL_PTR };
  }

  const chain = parseComponentChain(trimmed);
  if (chain && chain.chain.length === 0) {
    if (ctx.pointerVars.has(chain.baseUpper)) {
      return { state, targetVar: chain.baseUpper };
    }
    if (ctx.targetVars.has(chain.baseUpper)) {
      const targetCell = `_target_${chain.baseUpper}`;
      const nextHeaps = state.disjuncts.map((h) => {
        const hasCell = h.spatial.some((a) => a.kind === "pts" && a.varName === targetCell);
        if (hasCell) return h;
        return {
          pure: [...h.pure, { kind: "nonNull" as const, varName: targetCell }],
          spatial: [
            ...h.spatial,
            {
              kind: "pts" as const,
              varName: targetCell,
              fields: buildDefaultFieldsForVar(chain.baseUpper, ctx),
            },
          ],
        };
      });
      return { state: ShapeState.fromHeaps(nextHeaps), targetVar: targetCell };
    }
  }

  if (chain && chain.chain.length >= 1 && ctx.pointerVars.has(chain.baseUpper)) {
    checkAccessesInText(trimmed, state, ctx, line);
    const nextHeaps: SymbolicHeap[] = [];
    let resolvedTarget: string | null = null;
    const freshTarget = `_next_${ctx.freshCounter++}`;
    for (const h of state.disjuncts) {
      const ensured = ensurePtsForVar(h, chain.baseUpper);
      let curVar = chain.baseUpper;
      let fieldVal: string | null = null;
      for (const f of chain.chain) {
        fieldVal = readFieldTargetInHeap(ensured, curVar, f);
        if (!fieldVal || fieldVal === NULL_PTR) break;
        curVar = fieldVal;
      }
      if (fieldVal !== null) {
        if (resolvedTarget === null) resolvedTarget = fieldVal;
        else if (resolvedTarget !== fieldVal) resolvedTarget = freshTarget;
        nextHeaps.push({
          pure:
            resolvedTarget === freshTarget
              ? [...ensured.pure, { kind: "eq", lhs: freshTarget, rhs: fieldVal }]
              : [...ensured.pure],
          spatial: [...ensured.spatial],
        });
      } else {
        nextHeaps.push(ensured);
      }
    }
    return {
      state: ShapeState.fromHeaps(nextHeaps),
      targetVar: resolvedTarget ?? freshTarget,
    };
  }

  return { state, targetVar: `_unk_${ctx.freshCounter++}` };
}

function allocateFreshNodeInState(
  state: ShapeState,
  varUpperForFields: string,
  ctx: ShapeAnalysisCtx,
  line: number,
): { state: ShapeState; allocId: string } {
  const allocId = `_alloc_${ctx.allocCounter++}`;
  ctx.allocOrigins.set(allocId, { id: allocId, line, col: 1, freed: false });
  const fields = buildDefaultFieldsForVar(varUpperForFields, ctx);
  const nextHeaps = state.disjuncts.map((h) => ({
    pure: [...h.pure, { kind: "nonNull" as const, varName: allocId }],
    spatial: [...h.spatial, { kind: "pts" as const, varName: allocId, fields }],
  }));
  return { state: ShapeState.fromHeaps(nextHeaps), allocId };
}

interface ExecResult {
  state: ShapeState;
  terminated: boolean;
}

function executeStmtList(stmts: readonly ShapeStmt[], initState: ShapeState, ctx: ShapeAnalysisCtx): ExecResult {
  let state = initState;
  for (const stmt of stmts) {
    if (state.isBottom()) return { state, terminated: true };
    const res = executeStmt(stmt, state, ctx);
    state = res.state;
    if (res.terminated) return { state, terminated: true };
  }
  return { state, terminated: false };
}

function executeStmt(stmt: ShapeStmt, state: ShapeState, ctx: ShapeAnalysisCtx): ExecResult {
  switch (stmt.kind) {
    case "allocate": {
      let cur = state;
      for (const item of stmt.items) {
        const chain = parseComponentChain(item);
        if (!chain || !ctx.pointerVars.has(chain.baseUpper)) continue;
        if (chain.chain.length === 0) {
          const { state: sAlloc, allocId } = allocateFreshNodeInState(cur, chain.baseUpper, ctx, stmt.line);
          const nextHeaps = sAlloc.disjuncts.map((h) => setVarAliasInHeap(h, chain.baseUpper, allocId));
          cur = ShapeState.fromHeaps(nextHeaps);
          checkLeaksInState(cur, ctx, allLiveRoots(ctx), stmt.line);
        } else if (chain.chain.length === 1) {
          const field = chain.chain[0]!;
          checkDerefInState(cur, chain.baseUpper, field, ctx, stmt.line);
          const { state: sAlloc, allocId } = allocateFreshNodeInState(cur, chain.baseUpper, ctx, stmt.line);
          const nextHeaps = sAlloc.disjuncts.map((h) => {
            const ensured = ensurePtsForVar(h, chain.baseUpper);
            return writeFieldInHeap(ensured, chain.baseUpper, field, allocId);
          });
          cur = ShapeState.fromHeaps(nextHeaps);
          checkLeaksInState(cur, ctx, allLiveRoots(ctx), stmt.line);
        }
      }
      return { state: cur, terminated: false };
    }

    case "deallocate": {
      let cur = state;
      for (const item of stmt.items) {
        const chain = parseComponentChain(item);
        if (!chain || !ctx.pointerVars.has(chain.baseUpper)) continue;
        if (chain.chain.length === 0) {
          const nextHeaps: SymbolicHeap[] = [];
          for (const h of cur.disjuncts) {
            const { heap: removed, freedNodeId } = removePtsInHeap(h, chain.baseUpper);
            if (freedNodeId && ctx.allocOrigins.has(freedNodeId)) {
              ctx.allocOrigins.get(freedNodeId)!.freed = true;
            }
            nextHeaps.push(setVarToNullInHeap(removed, chain.baseUpper));
          }
          cur = ShapeState.fromHeaps(nextHeaps);
        } else if (chain.chain.length === 1) {
          const field = chain.chain[0]!;
          checkDerefInState(cur, chain.baseUpper, field, ctx, stmt.line);
          const nextHeaps: SymbolicHeap[] = [];
          for (const h of cur.disjuncts) {
            const ensured = ensurePtsForVar(h, chain.baseUpper);
            const target = readFieldTargetInHeap(ensured, chain.baseUpper, field);
            if (target && target !== NULL_PTR) {
              const { heap: removed, freedNodeId } = removePtsInHeap(ensured, target);
              if (freedNodeId && ctx.allocOrigins.has(freedNodeId)) {
                ctx.allocOrigins.get(freedNodeId)!.freed = true;
              }
              nextHeaps.push(writeFieldInHeap(removed, chain.baseUpper, field, NULL_PTR));
            } else {
              nextHeaps.push(writeFieldInHeap(ensured, chain.baseUpper, field, NULL_PTR));
            }
          }
          cur = ShapeState.fromHeaps(nextHeaps);
        }
      }
      return { state: cur, terminated: false };
    }

    case "nullify": {
      let cur = state;
      for (const item of stmt.items) {
        const chain = parseComponentChain(item);
        if (!chain || !ctx.pointerVars.has(chain.baseUpper)) continue;
        if (chain.chain.length === 0) {
          const nextHeaps = cur.disjuncts.map((h) => setVarToNullInHeap(h, chain.baseUpper));
          cur = ShapeState.fromHeaps(nextHeaps);
          checkLeaksInState(cur, ctx, allLiveRoots(ctx), stmt.line);
        } else if (chain.chain.length === 1) {
          const field = chain.chain[0]!;
          checkDerefInState(cur, chain.baseUpper, field, ctx, stmt.line);
          const nextHeaps = cur.disjuncts.map((h) => {
            const ensured = ensurePtsForVar(h, chain.baseUpper);
            return writeFieldInHeap(ensured, chain.baseUpper, field, NULL_PTR);
          });
          cur = ShapeState.fromHeaps(nextHeaps);
          checkLeaksInState(cur, ctx, allLiveRoots(ctx), stmt.line);
        }
      }
      return { state: cur, terminated: false };
    }

    case "pointerAssign": {
      const lhsChain = parseComponentChain(stmt.lhs);
      if (!lhsChain || !ctx.pointerVars.has(lhsChain.baseUpper)) {
        checkAccessesInText(stmt.lhs, state, ctx, stmt.line);
        checkAccessesInText(stmt.rhs, state, ctx, stmt.line);
        return { state, terminated: false };
      }

      if (lhsChain.chain.length === 0) {
        const { state: s1, targetVar } = evaluateRhsPointer(stmt.rhs, state, ctx, stmt.line);
        const nextHeaps = s1.disjuncts.map((h) =>
          targetVar === NULL_PTR
            ? setVarToNullInHeap(h, lhsChain.baseUpper)
            : setVarAliasInHeap(h, lhsChain.baseUpper, targetVar),
        );
        const nextState = ShapeState.fromHeaps(nextHeaps);
        checkLeaksInState(nextState, ctx, allLiveRoots(ctx), stmt.line);
        return { state: nextState, terminated: false };
      }

      const field = lhsChain.chain[0]!;
      checkDerefInState(state, lhsChain.baseUpper, field, ctx, stmt.line);
      const { state: s1, targetVar } = evaluateRhsPointer(stmt.rhs, state, ctx, stmt.line);
      const nextHeaps: SymbolicHeap[] = [];
      for (const h of s1.disjuncts) {
        const ensured = ensurePtsForVar(h, lhsChain.baseUpper);
        const rhsRep = targetVar === NULL_PTR ? NULL_PTR : resolveRepInHeap(ensured, targetVar);
        nextHeaps.push(writeFieldInHeap(ensured, lhsChain.baseUpper, field, rhsRep));
      }
      const nextState = ShapeState.fromHeaps(nextHeaps);

      if (ctx.linkFields.has(field) || field === ctx.nextField) {
        for (const h of nextState.disjuncts) {
          if (!isAcyclic(h, lhsChain.baseUpper, field)) {
            emitDiag(
              ctx,
              "F_VERIFY_SHAPE_CYCLE",
              "error",
              `Cycle introduced in linked structure via '${lhsChain.baseUpper}%${field}'.`,
              stmt.line,
            );
            break;
          }
        }
      }
      checkLeaksInState(nextState, ctx, allLiveRoots(ctx), stmt.line);
      return { state: nextState, terminated: false };
    }

    case "expr": {
      checkAccessesInText(stmt.text, state, ctx, stmt.line);
      return { state, terminated: false };
    }

    case "if": {
      // Check component accesses in condition only if condition isn't a short-circuit ASSOCIATED guard
      if (!/\bASSOCIATED\s*\(/i.test(stmt.condText)) {
        checkAccessesInText(stmt.condText, state, ctx, stmt.line);
      }
      const thenInit = refineShapeCondition(state, stmt.condText, true, ctx);
      const elseInit = refineShapeCondition(state, stmt.condText, false, ctx);
      const thenRes = executeStmtList(stmt.thenBody, thenInit, ctx);
      const elseRes =
        stmt.elseBody.length > 0
          ? executeStmtList(stmt.elseBody, elseInit, ctx)
          : { state: elseInit, terminated: false };

      if (thenRes.terminated && elseRes.terminated) {
        return { state: ShapeState.bottom(), terminated: true };
      }
      if (thenRes.terminated) return { state: elseRes.state, terminated: false };
      if (elseRes.terminated) return { state: thenRes.state, terminated: false };
      return { state: ctx.shapeDomain.join(thenRes.state, elseRes.state), terminated: false };
    }

    case "doWhile": {
      let cur = state;
      for (let iter = 0; iter < ctx.maxIterations; iter++) {
        if (!/\bASSOCIATED\s*\(/i.test(stmt.condText)) {
          checkAccessesInText(stmt.condText, cur, ctx, stmt.line);
        }
        const bodyInit = refineShapeCondition(cur, stmt.condText, true, ctx);
        if (bodyInit.isBottom()) break;
        const bodyRes = executeStmtList(stmt.body, bodyInit, ctx);
        const foldedHeaps = bodyRes.state.disjuncts.map(foldSymbolicHeap);
        const widened = ctx.shapeDomain.widen(cur, ShapeState.fromHeaps(foldedHeaps));
        if (widened.isTop()) {
          const fallbackSpatial: SpatialAtom[] = [];
          const fallbackPure: PureConstraint[] = [];
          for (const pv of ctx.pointerVars) {
            const anchor = `_loop_${pv}`;
            fallbackPure.push({ kind: "eq", lhs: pv, rhs: anchor });
            fallbackSpatial.push({
              kind: "lseg",
              head: anchor,
              tail: NULL_PTR,
              nextField: ctx.nextField,
              minLength: 0,
            });
          }
          cur = ShapeState.fromHeaps([{ pure: fallbackPure, spatial: fallbackSpatial }]);
          break;
        }
        if (ctx.shapeDomain.equals(cur, widened)) {
          cur = widened;
          break;
        }
        cur = widened;
      }
      const exitState = refineShapeCondition(cur, stmt.condText, false, ctx);
      return { state: exitState.isBottom() ? cur : exitState, terminated: false };
    }

    case "do": {
      let cur = state;
      for (let iter = 0; iter < ctx.maxIterations; iter++) {
        const bodyRes = executeStmtList(stmt.body, cur, ctx);
        const foldedHeaps = bodyRes.state.disjuncts.map(foldSymbolicHeap);
        const widened = ctx.shapeDomain.widen(cur, ShapeState.fromHeaps(foldedHeaps));
        if (widened.isTop() || ctx.shapeDomain.equals(cur, widened)) {
          cur = widened.isTop() ? cur : widened;
          break;
        }
        cur = widened;
      }
      return { state: cur, terminated: false };
    }

    case "return": {
      checkLeaksInState(state, ctx, scopeExitRoots(ctx), stmt.line);
      return { state, terminated: true };
    }
  }
}

function scanUnitUsage(
  stmts: readonly ShapeStmt[],
  pointerVars: ReadonlySet<string>,
): { touchedFields: Set<string>; usesShapeOps: boolean } {
  const touchedFields = new Set<string>();
  let usesShapeOps = false;

  const scanList = (list: readonly ShapeStmt[]): void => {
    for (const s of list) {
      switch (s.kind) {
        case "allocate":
        case "deallocate":
        case "nullify":
          for (const item of s.items) {
            const ch = parseComponentChain(item);
            if (ch && pointerVars.has(ch.baseUpper)) {
              usesShapeOps = true;
              for (const f of ch.chain) touchedFields.add(f);
            }
          }
          break;
        case "pointerAssign": {
          usesShapeOps = true;
          for (const acc of scanTextForComponentAccesses(`${s.lhs} ${s.rhs}`, pointerVars)) {
            for (const f of acc.chain) touchedFields.add(f);
          }
          break;
        }
        case "expr": {
          for (const acc of scanTextForComponentAccesses(s.text, pointerVars)) {
            usesShapeOps = true;
            for (const f of acc.chain) touchedFields.add(f);
          }
          break;
        }
        case "if":
          if (/\bASSOCIATED\s*\(/i.test(s.condText)) usesShapeOps = true;
          for (const acc of scanTextForComponentAccesses(s.condText, pointerVars)) {
            usesShapeOps = true;
            for (const f of acc.chain) touchedFields.add(f);
          }
          scanList(s.thenBody);
          scanList(s.elseBody);
          break;
        case "doWhile":
          if (/\bASSOCIATED\s*\(/i.test(s.condText)) usesShapeOps = true;
          for (const acc of scanTextForComponentAccesses(s.condText, pointerVars)) {
            usesShapeOps = true;
            for (const f of acc.chain) touchedFields.add(f);
          }
          scanList(s.body);
          break;
        case "do":
          scanList(s.body);
          break;
        default:
          break;
      }
    }
  };

  scanList(stmts);
  return { touchedFields, usesShapeOps };
}

function analyzeShapeUnit(
  unit: ParsedShapeUnit,
  derivedTypes: Map<string, DerivedTypeDef>,
  moduleGlobals: { pointers: Set<string>; targets: Set<string> },
  options: FortranShapeVerificationOptions,
): FortranShapeDiagnostic[] {
  const pointerVars = new Set<string>(moduleGlobals.pointers);
  const targetVars = new Set<string>(moduleGlobals.targets);
  const varTypes = new Map<string, string>();
  const paramRoots = new Set<string>();
  const globalRoots = new Set<string>([...moduleGlobals.pointers, ...moduleGlobals.targets]);

  for (const decl of unit.decls.values()) {
    if (decl.typeUpper) varTypes.set(decl.nameUpper, decl.typeUpper);
    if (decl.isPointer) pointerVars.add(decl.nameUpper);
    if (decl.isTarget && !decl.isPointer) targetVars.add(decl.nameUpper);
    if (decl.isParam && (decl.isPointer || decl.isTarget)) {
      paramRoots.add(decl.nameUpper);
    }
    if (decl.isReturnVar && decl.isPointer) {
      paramRoots.add(decl.nameUpper);
    }
  }

  if (pointerVars.size === 0) return [];

  const { touchedFields, usesShapeOps } = scanUnitUsage(unit.stmts, pointerVars);
  const hasDerivedPtr = Array.from(unit.decls.values()).some((d) => d.isPointer && d.typeUpper !== undefined);
  if (!hasDerivedPtr && !usesShapeOps) {
    return [];
  }

  const nextField = (options.nextField ?? "next").toLowerCase();
  const prevField = (options.prevField ?? "prev").toLowerCase();
  const linkFields = new Set<string>([nextField]);
  for (const dt of derivedTypes.values()) {
    for (const lf of dt.selfRefPointerFields) {
      if (lf !== prevField) linkFields.add(lf);
    }
  }

  const allFields = new Set<string>(touchedFields);
  for (const dt of derivedTypes.values()) {
    for (const f of dt.fields.keys()) allFields.add(f);
  }

  const ctx: ShapeAnalysisCtx = {
    shapeDomain: new ShapeDomain(),
    nextField,
    prevField,
    linkFields,
    allFields,
    pointerVars,
    targetVars,
    varTypes,
    derivedTypes,
    paramRoots,
    globalRoots,
    returnVar: unit.returnVar?.toUpperCase(),
    allocOrigins: new Map(),
    diagnostics: [],
    emittedKeys: new Set(),
    unitName: unit.name,
    maxIterations: options.maxIterations ?? 8,
    freshCounter: 0,
    allocCounter: 0,
  };

  const initPure: PureConstraint[] = [];
  const initSpatial: SpatialAtom[] = [];

  for (const decl of unit.decls.values()) {
    if (!decl.isPointer) continue;
    if (decl.initNull) {
      initPure.push({ kind: "isNull", varName: decl.nameUpper });
    } else if (decl.initTarget) {
      initPure.push({ kind: "eq", lhs: decl.nameUpper, rhs: decl.initTarget });
    } else if (decl.isParam) {
      const anchor = `_orig_${decl.nameUpper}`;
      initPure.push({ kind: "eq", lhs: decl.nameUpper, rhs: anchor });
      initSpatial.push({
        kind: "lseg",
        head: anchor,
        tail: NULL_PTR,
        nextField,
        minLength: 0,
      });
    } else {
      // Unassociated local pointer starts as NULL/unassociated until ALLOCATE or =>
      initPure.push({ kind: "isNull", varName: decl.nameUpper });
    }
  }

  const initState = ShapeState.fromHeaps([{ pure: initPure, spatial: initSpatial }]);
  const res = executeStmtList(unit.stmts, initState, ctx);
  if (!res.terminated) {
    checkLeaksInState(res.state, ctx, scopeExitRoots(ctx), unit.endLine);
  }

  return ctx.diagnostics;
}

/**
 * Verifies Fortran derived-type `POINTER` linked structures using `@modelscript/formal`'s
 * `ShapeDomain`, `checkDerefSafety`, `isAcyclic`, and `foldSymbolicHeap`.
 */
export function verifyFortranShape(
  source: string,
  options: FortranShapeVerificationOptions = {},
): FortranShapeVerificationResult {
  const lines = mergeFortranLines(source);
  if (lines.length === 0) {
    return { verified: true, diagnostics: [] };
  }

  const derivedTypes = parseDerivedTypeDefinitions(lines);
  const { units, moduleGlobals } = parseProgramUnitsForShape(lines);
  const diagnostics: FortranShapeDiagnostic[] = [];

  for (const unit of units) {
    diagnostics.push(...analyzeShapeUnit(unit, derivedTypes, moduleGlobals, options));
  }

  return {
    verified: diagnostics.length === 0,
    diagnostics,
  };
}
