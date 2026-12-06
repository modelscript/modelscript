// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Separation-Logic Shape Verifier for C Linked Data Structures.
 *
 * Uses `@modelscript/formal`'s `ShapeDomain`, `ShapeState`, `SymbolicHeap`,
 * `checkDerefSafety`, `isAcyclic`, `verifyDoublyLinkedSymmetry`, `foldSymbolicHeap`,
 * and `unfoldListSeg` to detect:
 *   - `C_VERIFY_SHAPE_NULL_DEREF`: dereference of potentially NULL list/struct pointer
 *   - `C_VERIFY_SHAPE_CYCLE`: accidental cycle introduced in an acyclic list
 *   - `C_VERIFY_SHAPE_LEAK`: unreachable allocated node/segment leaked on overwrite or exit
 *   - `C_VERIFY_DLSEG_SYMMETRY`: broken doubly-linked `prev`/`next` pointer symmetry
 */

import {
  checkDerefSafety,
  foldSymbolicHeap,
  isAcyclic,
  NULL_PTR,
  ShapeDomain,
  ShapeState,
  unfoldListSeg,
  verifyDoublyLinkedSymmetry,
  type PureConstraint,
  type SpatialAtom,
  type SymbolicHeap,
} from "@modelscript/formal";
import { getCProgramTypeMetadata, parseCScript, type CExpr, type CProgramTypeMetadata, type CStmt } from "../ast.js";

export type CShapeDiagnosticCode =
  "C_VERIFY_SHAPE_NULL_DEREF" | "C_VERIFY_SHAPE_CYCLE" | "C_VERIFY_SHAPE_LEAK" | "C_VERIFY_DLSEG_SYMMETRY";

export interface CShapeDiagnostic {
  code: CShapeDiagnosticCode;
  severity: "error" | "warning";
  message: string;
  line: number;
  col: number;
  column: number;
  functionName?: string | undefined;
}

export interface CShapeFunctionSummary {
  readonly name: string;
  readonly returnsNonNull: boolean;
  readonly returnsFreshAlloc: boolean;
}

export interface CShapeVerificationOptions {
  nextField?: string | undefined;
  prevField?: string | undefined;
  maxIterations?: number | undefined;
  summaries?: ReadonlyMap<string, CShapeFunctionSummary> | undefined;
  externalSummaries?: ReadonlyMap<string, CShapeFunctionSummary> | undefined;
}

export interface CShapeVerificationResult {
  verified: boolean;
  diagnostics: CShapeDiagnostic[];
  summaries?: Map<string, CShapeFunctionSummary> | undefined;
}

interface AllocOrigin {
  readonly id: string;
  readonly line: number;
  readonly col: number;
  freed: boolean;
}

interface ShapeReturnTracker {
  sawReturn: boolean;
  allNonNull: boolean;
  anyFreshAlloc: boolean;
  allFreshAlloc: boolean;
}

interface ShapeAnalysisCtx {
  readonly shapeDomain: ShapeDomain;
  readonly nextField: string;
  readonly prevField: string;
  readonly hasPrevSupport: boolean;
  readonly listStructNames: Set<string>;
  readonly pointerVars: Set<string>;
  readonly paramRoots: Set<string>;
  readonly globalRoots: Set<string>;
  readonly allocOrigins: Map<string, AllocOrigin>;
  readonly diagnostics: CShapeDiagnostic[];
  readonly emittedKeys: Set<string>;
  readonly functionName?: string | undefined;
  readonly maxIterations: number;
  readonly summaries?: ReadonlyMap<string, CShapeFunctionSummary> | undefined;
  readonly collectingSummary?: boolean | undefined;
  readonly returnTracker?: ShapeReturnTracker | undefined;
  freshCounter: number;
  allocCounter: number;
}

function blankPreprocessorDirectives(source: string): string {
  return source.replace(/^([ \t]*#[^\r\n]*)/gm, (m) => " ".repeat(m.length));
}

function emitDiag(
  ctx: ShapeAnalysisCtx,
  code: CShapeDiagnosticCode,
  severity: "error" | "warning",
  message: string,
  line: number,
  col: number,
): void {
  if (ctx.collectingSummary) return;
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
    ...(ctx.functionName ? { functionName: ctx.functionName } : {}),
  });
}

function isNullExpr(expr: CExpr | undefined): boolean {
  if (!expr) return false;
  if (expr.kind === "boolean") return expr.isNull === true || expr.value === false;
  if (expr.kind === "number") return expr.value === 0;
  if (expr.kind === "var") return expr.name === "NULL" || expr.name === "nullptr";
  if (expr.kind === "cast") return isNullExpr(expr.expr);
  return false;
}

function isAllocCall(expr: CExpr | undefined): boolean {
  if (!expr) return false;
  if (expr.kind === "cast") return isAllocCall(expr.expr);
  if (expr.kind !== "call") return false;
  const fn = expr.callee.toLowerCase();
  return fn === "malloc" || fn === "calloc" || fn === "realloc";
}

function isSummaryAllocCall(expr: CExpr | undefined, ctx: ShapeAnalysisCtx): boolean {
  if (!expr) return false;
  if (expr.kind === "cast") return isSummaryAllocCall(expr.expr, ctx);
  if (expr.kind !== "call") return false;
  const sum = ctx.summaries?.get(expr.callee);
  return Boolean(sum && (sum.returnsFreshAlloc || sum.returnsNonNull));
}

function extractVarName(expr: CExpr | undefined): string | null {
  if (!expr) return null;
  if (expr.kind === "var") return expr.name;
  if (expr.kind === "cast") return extractVarName(expr.expr);
  return null;
}

function normalizeStructTypeName(typeStr: string): string {
  return typeStr
    .replace(/\b(struct|const|volatile|restrict)\b/g, "")
    .replace(/\*/g, "")
    .trim();
}

function detectSelfReferentialStructs(
  meta: CProgramTypeMetadata | undefined,
  nextField: string,
  prevField: string,
): { listStructs: Set<string>; hasPrev: boolean } {
  const listStructs = new Set<string>();
  let hasPrev = false;
  if (!meta) return { listStructs, hasPrev };

  for (const [rawName, def] of meta.structs) {
    if (def.isUnion) continue;
    const normStructName = normalizeStructTypeName(rawName);
    let isSelfRef = false;
    for (const f of def.fields) {
      if (f.name === prevField && (f.isPointer || (f.pointerDepth ?? 0) > 0)) {
        hasPrev = true;
        isSelfRef = true;
      }
      if (f.name === nextField && (f.isPointer || (f.pointerDepth ?? 0) > 0)) {
        isSelfRef = true;
      }
      if (f.isPointer || (f.pointerDepth ?? 0) > 0) {
        const target = normalizeStructTypeName(f.type);
        if (target === normStructName) {
          isSelfRef = true;
        }
      }
    }
    if (isSelfRef) {
      listStructs.add(rawName);
      listStructs.add(normStructName);
    }
  }

  for (const [alias, td] of meta.typedefs) {
    const targetNorm = normalizeStructTypeName(td.targetType);
    if (listStructs.has(td.targetType) || listStructs.has(targetNorm)) {
      listStructs.add(alias);
    }
  }

  return { listStructs, hasPrev };
}

function scanStmtsForShapeUsage(
  stmts: readonly CStmt[],
  nextField: string,
  prevField: string,
  listStructNames: Set<string>,
  summaries?: ReadonlyMap<string, CShapeFunctionSummary>,
): { usesLinkFields: boolean; usesPrev: boolean; usesSummaryAlloc: boolean; touchedFields: Set<string> } {
  let usesLinkFields = false;
  let usesPrev = false;
  let usesSummaryAlloc = false;
  const touchedFields = new Set<string>();

  const scanExpr = (expr: CExpr | undefined): void => {
    if (!expr) return;
    switch (expr.kind) {
      case "member":
        if (expr.isArrow) {
          touchedFields.add(expr.field);
          if (expr.field === nextField || expr.field === prevField) usesLinkFields = true;
          if (expr.field === prevField) usesPrev = true;
        }
        scanExpr(expr.object);
        break;
      case "binary":
        scanExpr(expr.left);
        scanExpr(expr.right);
        break;
      case "unary":
      case "cast":
      case "deref":
        scanExpr(expr.expr);
        break;
      case "addressof":
        scanExpr(expr.target);
        break;
      case "ternary":
        scanExpr(expr.cond);
        scanExpr(expr.thenExpr);
        scanExpr(expr.elseExpr);
        break;
      case "call": {
        const sum = summaries?.get(expr.callee);
        if (sum && (sum.returnsFreshAlloc || sum.returnsNonNull)) {
          usesSummaryAlloc = true;
        }
        for (const a of expr.args) scanExpr(a);
        break;
      }
      case "math":
        for (const a of expr.args) scanExpr(a);
        break;
      case "assignExpr":
        scanExpr(expr.target);
        scanExpr(expr.value);
        break;
      default:
        break;
    }
  };

  const scanList = (list: readonly CStmt[]): void => {
    for (const s of list) {
      switch (s.kind) {
        case "decl":
          if (s.isPointer && listStructNames.has(normalizeStructTypeName(s.varType))) {
            usesLinkFields = true;
          }
          scanExpr(s.init);
          if (s.initElements) for (const el of s.initElements) scanExpr(el);
          break;
        case "assign":
          if (s.target.type === "member" && s.target.isArrow) {
            touchedFields.add(s.target.field);
            if (s.target.field === nextField || s.target.field === prevField) usesLinkFields = true;
            if (s.target.field === prevField) usesPrev = true;
            scanExpr(s.target.object);
          }
          scanExpr(s.expr);
          break;
        case "call": {
          const sum = summaries?.get(s.callee);
          if (sum && (sum.returnsFreshAlloc || sum.returnsNonNull)) {
            usesSummaryAlloc = true;
          }
          for (const a of s.args) scanExpr(a);
          break;
        }
        case "expr":
          scanExpr(s.expr);
          break;
        case "return":
          scanExpr(s.expr);
          break;
        case "if":
          scanExpr(s.condition);
          scanList(s.thenBody);
          if (s.elseBody) scanList(s.elseBody);
          break;
        case "while":
        case "doWhile":
          scanExpr(s.condition);
          scanList(s.body);
          break;
        case "for":
          if (s.init) scanList([s.init]);
          scanExpr(s.condition);
          if (s.step) scanList([s.step]);
          scanList(s.body);
          break;
        case "switch":
          scanExpr(s.expr);
          for (const c of s.cases) scanList(c.body);
          break;
        case "block":
        case "func":
          scanList(s.body);
          break;
        default:
          break;
      }
    }
  };

  scanList(stmts);
  return { usesLinkFields, usesPrev, usesSummaryAlloc, touchedFields };
}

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

  // Unfold lseg if varName matches segment head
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

function refineShapeCondition(state: ShapeState, cond: CExpr, branch: boolean, ctx: ShapeAnalysisCtx): ShapeState {
  if (state.isBottom()) return state;
  if (state.isTop()) return state;

  if (cond.kind === "unary" && cond.op === "!") {
    return refineShapeCondition(state, cond.expr, !branch, ctx);
  }
  if (cond.kind === "binary" && cond.op === "&&" && branch) {
    return refineShapeCondition(refineShapeCondition(state, cond.left, true, ctx), cond.right, true, ctx);
  }
  if (cond.kind === "binary" && cond.op === "||" && !branch) {
    return refineShapeCondition(refineShapeCondition(state, cond.left, false, ctx), cond.right, false, ctx);
  }

  let varToCheck: string | null = null;
  let requireNonNull: boolean | null = null;

  if (cond.kind === "var" && ctx.pointerVars.has(cond.name)) {
    varToCheck = cond.name;
    requireNonNull = branch;
  } else if (cond.kind === "binary" && (cond.op === "!=" || cond.op === "==")) {
    const leftVar = extractVarName(cond.left);
    const rightVar = extractVarName(cond.right);
    if (leftVar && ctx.pointerVars.has(leftVar) && isNullExpr(cond.right)) {
      varToCheck = leftVar;
      requireNonNull = cond.op === "!=" ? branch : !branch;
    } else if (rightVar && ctx.pointerVars.has(rightVar) && isNullExpr(cond.left)) {
      varToCheck = rightVar;
      requireNonNull = cond.op === "!=" ? branch : !branch;
    }
  }

  if (!varToCheck || requireNonNull === null) {
    return state;
  }

  const nextHeaps: SymbolicHeap[] = [];
  for (const heap of state.disjuncts) {
    const rep = resolveRepInHeap(heap, varToCheck);
    const segIdx = heap.spatial.findIndex((a) => a.kind === "lseg" && resolveRepInHeap(heap, a.head) === rep);
    const unfoldedHeaps = segIdx !== -1 ? unfoldListSeg(heap, varToCheck) : [heap];

    for (const uh of unfoldedHeaps) {
      const constrained: SymbolicHeap = {
        pure: [
          ...uh.pure,
          requireNonNull ? { kind: "nonNull", varName: varToCheck } : { kind: "isNull", varName: varToCheck },
        ],
        spatial: [...uh.spatial],
      };
      // If nonNull and varName has no pts cell yet (e.g., parameter pointer), materialize a cell
      if (requireNonNull) {
        const curRep = resolveRepInHeap(constrained, varToCheck);
        const hasPts = constrained.spatial.some(
          (a) => a.kind === "pts" && resolveRepInHeap(constrained, a.varName) === curRep,
        );
        if (!hasPts) {
          const freshNext = `_fresh_${ctx.freshCounter++}`;
          const fields: Record<string, string> = { [ctx.nextField]: freshNext };
          if (ctx.hasPrevSupport) {
            fields[ctx.prevField] = `_fresh_${ctx.freshCounter++}`;
          }
          constrained.spatial.push({
            kind: "pts",
            varName: curRep === varToCheck ? `_cell_${ctx.freshCounter++}` : curRep,
            fields,
          });
          const cellName = constrained.spatial[constrained.spatial.length - 1]!;
          if (cellName.kind === "pts" && cellName.varName !== curRep) {
            constrained.pure.push({ kind: "eq", lhs: varToCheck, rhs: cellName.varName });
          }
        }
      }
      nextHeaps.push(constrained);
    }
  }

  return ShapeState.fromHeaps(nextHeaps);
}

function checkLeaksInState(
  state: ShapeState,
  ctx: ShapeAnalysisCtx,
  extraRoots: readonly string[],
  line: number,
  col: number,
): void {
  if (state.isBottom() || state.isTop()) return;
  const allRoots = new Set<string>([...ctx.pointerVars, ...ctx.paramRoots, ...ctx.globalRoots, ...extraRoots]);

  for (const [allocId, origin] of ctx.allocOrigins) {
    if (origin.freed) continue;
    let reachableInAll = true;
    for (const heap of state.disjuncts) {
      const hasAtom = heap.spatial.some((a) => a.kind === "pts" && a.varName === allocId);
      if (!hasAtom) continue;
      const reachable = collectReachableHeapNodes(heap, allRoots);
      if (!reachable.has(allocId)) {
        reachableInAll = false;
        break;
      }
    }
    if (!reachableInAll) {
      origin.freed = true;
      emitDiag(
        ctx,
        "C_VERIFY_SHAPE_LEAK",
        "warning",
        `Allocated list/struct node '${allocId}' becomes unreachable and leaks memory.`,
        line,
        col,
      );
    }
  }
}

function checkSymmetryInState(state: ShapeState, ctx: ShapeAnalysisCtx, line: number, col: number): void {
  if (!ctx.hasPrevSupport || state.isBottom() || state.isTop()) return;
  for (const heap of state.disjuncts) {
    const rep = verifyDoublyLinkedSymmetry(heap, ctx.nextField, ctx.prevField);
    if (!rep.symmetric) {
      for (const v of rep.violations) {
        emitDiag(ctx, "C_VERIFY_DLSEG_SYMMETRY", "error", v.message, line, col);
      }
    }
  }
}

function checkDerefInState(
  state: ShapeState,
  varName: string,
  field: string,
  ctx: ShapeAnalysisCtx,
  line: number,
  col: number,
): void {
  if (state.isBottom() || state.isTop()) return;
  for (const heap of state.disjuncts) {
    const safety = checkDerefSafety(heap, varName, field);
    if (!safety.safe && safety.mayBeNull) {
      emitDiag(
        ctx,
        "C_VERIFY_SHAPE_NULL_DEREF",
        safety.definiteNull ? "error" : "warning",
        `Potential NULL pointer dereference on '${varName}->${field}': ${safety.reason}`,
        line,
        col,
      );
      return;
    }
  }
}

function checkExprDerefs(
  expr: CExpr | undefined,
  state: ShapeState,
  ctx: ShapeAnalysisCtx,
  fallbackLine: number,
): void {
  if (!expr) return;
  switch (expr.kind) {
    case "member":
      checkExprDerefs(expr.object, state, ctx, fallbackLine);
      if (expr.isArrow) {
        const vName = extractVarName(expr.object);
        if (vName && ctx.pointerVars.has(vName)) {
          checkDerefInState(state, vName, expr.field, ctx, expr.line ?? fallbackLine, expr.col ?? 1);
        }
      }
      break;
    case "deref":
      checkExprDerefs(expr.expr, state, ctx, fallbackLine);
      {
        const vName = extractVarName(expr.expr);
        if (vName && ctx.pointerVars.has(vName)) {
          checkDerefInState(state, vName, ctx.nextField, ctx, expr.line ?? fallbackLine, expr.col ?? 1);
        }
      }
      break;
    case "binary":
      checkExprDerefs(expr.left, state, ctx, fallbackLine);
      checkExprDerefs(expr.right, state, ctx, fallbackLine);
      break;
    case "unary":
    case "cast":
      checkExprDerefs(expr.expr, state, ctx, fallbackLine);
      break;
    case "ternary":
      checkExprDerefs(expr.cond, state, ctx, fallbackLine);
      checkExprDerefs(expr.thenExpr, state, ctx, fallbackLine);
      checkExprDerefs(expr.elseExpr, state, ctx, fallbackLine);
      break;
    case "call":
    case "math":
      for (const a of expr.args) checkExprDerefs(a, state, ctx, fallbackLine);
      break;
    default:
      break;
  }
}

function evaluateRhsPointer(
  expr: CExpr | undefined,
  state: ShapeState,
  ctx: ShapeAnalysisCtx,
  line: number,
  col: number,
): { state: ShapeState; targetVar: string } {
  if (isNullExpr(expr)) {
    return { state, targetVar: NULL_PTR };
  }
  if (isAllocCall(expr)) {
    const allocId = `_alloc_${ctx.allocCounter++}`;
    ctx.allocOrigins.set(allocId, { id: allocId, line, col, freed: false });
    const fields: Record<string, string> = { [ctx.nextField]: NULL_PTR };
    if (ctx.hasPrevSupport) {
      fields[ctx.prevField] = NULL_PTR;
    }
    const nextHeaps = state.disjuncts.map((h) => ({
      pure: [...h.pure, { kind: "nonNull" as const, varName: allocId }],
      spatial: [...h.spatial, { kind: "pts" as const, varName: allocId, fields }],
    }));
    return { state: ShapeState.fromHeaps(nextHeaps), targetVar: allocId };
  }
  if (expr?.kind === "var") {
    return { state, targetVar: expr.name };
  }
  if (expr?.kind === "cast") {
    return evaluateRhsPointer(expr.expr, state, ctx, line, col);
  }
  if (expr?.kind === "member" && expr.isArrow) {
    const baseName = extractVarName(expr.object);
    if (baseName && ctx.pointerVars.has(baseName)) {
      checkDerefInState(state, baseName, expr.field, ctx, expr.line ?? line, expr.col ?? col);
      const nextHeaps: SymbolicHeap[] = [];
      let resolvedTarget: string | null = null;
      const freshTarget = `_next_${ctx.freshCounter++}`;
      for (const h of state.disjuncts) {
        const ensured = ensurePtsForVar(h, baseName);
        const fieldVal = readFieldTargetInHeap(ensured, baseName, expr.field);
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
  }
  if (expr?.kind === "call") {
    const fnSummary = ctx.summaries?.get(expr.callee);
    if (fnSummary && (fnSummary.returnsFreshAlloc || fnSummary.returnsNonNull)) {
      if (fnSummary.returnsFreshAlloc) {
        const allocId = `_alloc_${ctx.allocCounter++}`;
        ctx.allocOrigins.set(allocId, { id: allocId, line, col, freed: false });
        const fields: Record<string, string> = { [ctx.nextField]: NULL_PTR };
        if (ctx.hasPrevSupport) {
          fields[ctx.prevField] = NULL_PTR;
        }
        if (fnSummary.returnsNonNull) {
          const nextHeaps = state.disjuncts.map((h) => ({
            pure: [...h.pure, { kind: "nonNull" as const, varName: allocId }],
            spatial: [...h.spatial, { kind: "pts" as const, varName: allocId, fields }],
          }));
          return { state: ShapeState.fromHeaps(nextHeaps), targetVar: allocId };
        }
        const nextHeaps: SymbolicHeap[] = [];
        for (const h of state.disjuncts) {
          nextHeaps.push({
            pure: [...h.pure, { kind: "nonNull" as const, varName: allocId }],
            spatial: [...h.spatial, { kind: "pts" as const, varName: allocId, fields }],
          });
          nextHeaps.push({
            pure: [...h.pure, { kind: "isNull" as const, varName: allocId }],
            spatial: [...h.spatial],
          });
        }
        return { state: ShapeState.fromHeaps(nextHeaps), targetVar: allocId };
      }
      if (fnSummary.returnsNonNull) {
        const nodeId = `_ret_${ctx.freshCounter++}`;
        const fields: Record<string, string> = { [ctx.nextField]: NULL_PTR };
        if (ctx.hasPrevSupport) {
          fields[ctx.prevField] = NULL_PTR;
        }
        const nextHeaps = state.disjuncts.map((h) => ({
          pure: [...h.pure, { kind: "nonNull" as const, varName: nodeId }],
          spatial: [...h.spatial, { kind: "pts" as const, varName: nodeId, fields }],
        }));
        return { state: ShapeState.fromHeaps(nextHeaps), targetVar: nodeId };
      }
    }
  }
  const freshAnon = `_unk_${ctx.freshCounter++}`;
  return { state, targetVar: freshAnon };
}

interface ExecResult {
  state: ShapeState;
  terminated: boolean;
}

function executeStmtList(stmts: readonly CStmt[], initState: ShapeState, ctx: ShapeAnalysisCtx): ExecResult {
  let state = initState;
  for (const stmt of stmts) {
    if (state.isBottom()) return { state, terminated: true };
    const res = executeStmt(stmt, state, ctx);
    state = res.state;
    if (res.terminated) return { state, terminated: true };
  }
  return { state, terminated: false };
}

function executeStmt(stmt: CStmt, state: ShapeState, ctx: ShapeAnalysisCtx): ExecResult {
  const line = stmt.line ?? 1;
  const col = stmt.col ?? 1;

  switch (stmt.kind) {
    case "block":
      return executeStmtList(stmt.body, state, ctx);

    case "decl": {
      checkExprDerefs(stmt.init, state, ctx, line);
      const isStructPtr =
        Boolean(stmt.isPointer) &&
        (ctx.listStructNames.has(normalizeStructTypeName(stmt.varType)) ||
          isAllocCall(stmt.init) ||
          isSummaryAllocCall(stmt.init, ctx) ||
          isNullExpr(stmt.init) ||
          (stmt.init?.kind === "var" && ctx.pointerVars.has(stmt.init.name)) ||
          (stmt.init?.kind === "member" && stmt.init.isArrow));
      if (!isStructPtr && !ctx.pointerVars.has(stmt.name)) {
        return { state, terminated: false };
      }
      ctx.pointerVars.add(stmt.name);
      if (!stmt.init) {
        return { state, terminated: false };
      }
      const { state: s1, targetVar } = evaluateRhsPointer(stmt.init, state, ctx, line, col);
      const nextHeaps = s1.disjuncts.map((h) =>
        targetVar === NULL_PTR ? setVarToNullInHeap(h, stmt.name) : setVarAliasInHeap(h, stmt.name, targetVar),
      );
      return { state: ShapeState.fromHeaps(nextHeaps), terminated: false };
    }

    case "assign": {
      checkExprDerefs(stmt.expr, state, ctx, line);
      if (stmt.target.type === "var") {
        const lhsName = stmt.target.name;
        const shouldTrack =
          ctx.pointerVars.has(lhsName) ||
          isAllocCall(stmt.expr) ||
          isSummaryAllocCall(stmt.expr, ctx) ||
          (stmt.expr.kind === "member" && stmt.expr.isArrow);
        if (!shouldTrack) {
          return { state, terminated: false };
        }
        ctx.pointerVars.add(lhsName);
        const { state: s1, targetVar } = evaluateRhsPointer(stmt.expr, state, ctx, line, col);
        const nextHeaps = s1.disjuncts.map((h) =>
          targetVar === NULL_PTR ? setVarToNullInHeap(h, lhsName) : setVarAliasInHeap(h, lhsName, targetVar),
        );
        const nextState = ShapeState.fromHeaps(nextHeaps);
        checkLeaksInState(nextState, ctx, [], line, col);
        return { state: nextState, terminated: false };
      }

      if (stmt.target.type === "member" && stmt.target.isArrow) {
        const baseName = extractVarName(stmt.target.object);
        const field = stmt.target.field;
        if (baseName) {
          ctx.pointerVars.add(baseName);
          checkDerefInState(state, baseName, field, ctx, line, col);

          if (field === ctx.nextField || field === ctx.prevField) {
            const { state: s1, targetVar } = evaluateRhsPointer(stmt.expr, state, ctx, line, col);
            const nextHeaps: SymbolicHeap[] = [];
            for (const h of s1.disjuncts) {
              const ensured = ensurePtsForVar(h, baseName);
              const rhsRep = targetVar === NULL_PTR ? NULL_PTR : resolveRepInHeap(ensured, targetVar);
              const updated = writeFieldInHeap(ensured, baseName, field, rhsRep);
              nextHeaps.push(updated);
            }
            const nextState = ShapeState.fromHeaps(nextHeaps);

            if (field === ctx.nextField) {
              for (const h of nextState.disjuncts) {
                if (!isAcyclic(h, baseName, ctx.nextField)) {
                  emitDiag(
                    ctx,
                    "C_VERIFY_SHAPE_CYCLE",
                    "error",
                    `Cycle introduced in acyclic list via '${baseName}->${field}'.`,
                    line,
                    col,
                  );
                  break;
                }
              }
            }
            checkLeaksInState(nextState, ctx, [], line, col);
            return { state: nextState, terminated: false };
          }
        }
      }

      if (stmt.target.type === "deref") {
        // Out-parameter store `*out = p` keeps p reachable via param root
        const rhsVar = extractVarName(stmt.expr);
        if (rhsVar && ctx.pointerVars.has(rhsVar) && ctx.paramRoots.has(stmt.target.pointerName)) {
          ctx.paramRoots.add(rhsVar);
        }
      }
      return { state, terminated: false };
    }

    case "call": {
      if (stmt.callee.toLowerCase() === "free" && stmt.args[0]) {
        const argVar = extractVarName(stmt.args[0]);
        if (argVar && ctx.pointerVars.has(argVar)) {
          // Verify doubly-linked symmetry before freeing if prev links were edited
          const nextHeaps: SymbolicHeap[] = [];
          for (const h of state.disjuncts) {
            const { heap: removed, freedNodeId } = removePtsInHeap(h, argVar);
            if (freedNodeId && ctx.allocOrigins.has(freedNodeId)) {
              ctx.allocOrigins.get(freedNodeId)!.freed = true;
            }
            nextHeaps.push(removed);
          }
          return { state: ShapeState.fromHeaps(nextHeaps), terminated: false };
        }
      }
      for (const a of stmt.args) checkExprDerefs(a, state, ctx, line);
      return { state, terminated: false };
    }

    case "expr": {
      // Handle C pointer declarations misparsed as `Type *var = rhs` (binary `*` with RHS assignExpr)
      const assignCandidate =
        stmt.expr.kind === "assignExpr"
          ? stmt.expr
          : stmt.expr.kind === "binary" &&
              stmt.expr.op === "*" &&
              stmt.expr.left.kind === "var" &&
              stmt.expr.right.kind === "assignExpr" &&
              (ctx.listStructNames.has(stmt.expr.left.name) ||
                isAllocCall(stmt.expr.right.value) ||
                isSummaryAllocCall(stmt.expr.right.value, ctx))
            ? stmt.expr.right
            : null;
      if (assignCandidate && assignCandidate.target.kind === "var" && assignCandidate.op === "=") {
        const syntheticAssign: CStmt = {
          kind: "assign",
          target: { type: "var", name: assignCandidate.target.name },
          op: "=",
          expr: assignCandidate.value,
          line: stmt.line,
          col: stmt.col,
        };
        ctx.pointerVars.add(assignCandidate.target.name);
        return executeStmt(syntheticAssign, state, ctx);
      }
      checkExprDerefs(stmt.expr, state, ctx, line);
      return { state, terminated: false };
    }

    case "if": {
      checkExprDerefs(stmt.condition, state, ctx, line);
      const thenInit = refineShapeCondition(state, stmt.condition, true, ctx);
      const elseInit = refineShapeCondition(state, stmt.condition, false, ctx);
      const thenRes = executeStmtList(stmt.thenBody, thenInit, ctx);
      const elseRes = stmt.elseBody
        ? executeStmtList(stmt.elseBody, elseInit, ctx)
        : { state: elseInit, terminated: false };

      if (thenRes.terminated && elseRes.terminated) {
        return { state: ShapeState.bottom(), terminated: true };
      }
      if (thenRes.terminated) return { state: elseRes.state, terminated: false };
      if (elseRes.terminated) return { state: thenRes.state, terminated: false };
      return { state: ctx.shapeDomain.join(thenRes.state, elseRes.state), terminated: false };
    }

    case "while": {
      let cur = state;
      for (let iter = 0; iter < ctx.maxIterations; iter++) {
        checkExprDerefs(stmt.condition, cur, ctx, line);
        const bodyInit = refineShapeCondition(cur, stmt.condition, true, ctx);
        if (bodyInit.isBottom()) break;
        const bodyRes = executeStmtList(stmt.body, bodyInit, ctx);
        const foldedHeaps = bodyRes.state.disjuncts.map(foldSymbolicHeap);
        const widened = ctx.shapeDomain.widen(cur, ShapeState.fromHeaps(foldedHeaps));
        if (widened.isTop()) {
          // Preserve loop invariant as lseg(v, NULL) for pointer vars rather than losing nullability to TOP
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
      const exitState = refineShapeCondition(cur, stmt.condition, false, ctx);
      return { state: exitState.isBottom() ? cur : exitState, terminated: false };
    }

    case "for": {
      let cur = state;
      if (stmt.init) {
        cur = executeStmt(stmt.init, cur, ctx).state;
      }
      for (let iter = 0; iter < ctx.maxIterations; iter++) {
        if (stmt.condition) checkExprDerefs(stmt.condition, cur, ctx, line);
        const bodyInit = stmt.condition ? refineShapeCondition(cur, stmt.condition, true, ctx) : cur;
        if (bodyInit.isBottom()) break;
        let bodyRes = executeStmtList(stmt.body, bodyInit, ctx);
        if (!bodyRes.terminated && stmt.step) {
          bodyRes = executeStmt(stmt.step, bodyRes.state, ctx);
        }
        const foldedHeaps = bodyRes.state.disjuncts.map(foldSymbolicHeap);
        const widened = ctx.shapeDomain.widen(cur, ShapeState.fromHeaps(foldedHeaps));
        if (ctx.shapeDomain.equals(cur, widened)) {
          cur = widened;
          break;
        }
        cur = widened;
      }
      const exitState = stmt.condition ? refineShapeCondition(cur, stmt.condition, false, ctx) : cur;
      return { state: exitState.isBottom() ? cur : exitState, terminated: false };
    }

    case "return": {
      checkExprDerefs(stmt.expr, state, ctx, line);
      let evalState = state;
      let retVar = extractVarName(stmt.expr);
      if (
        !retVar &&
        stmt.expr &&
        (isAllocCall(stmt.expr) || isSummaryAllocCall(stmt.expr, ctx) || isNullExpr(stmt.expr))
      ) {
        const rhsRes = evaluateRhsPointer(stmt.expr, state, ctx, line, col);
        evalState = rhsRes.state;
        retVar = rhsRes.targetVar;
      }
      if (ctx.returnTracker) {
        ctx.returnTracker.sawReturn = true;
        if (!stmt.expr || isNullExpr(stmt.expr) || !retVar || evalState.isBottom() || evalState.isTop()) {
          ctx.returnTracker.allNonNull = false;
          ctx.returnTracker.allFreshAlloc = false;
        } else {
          for (const heap of evalState.disjuncts) {
            const safety = checkDerefSafety(heap, retVar, ctx.nextField);
            if (!safety.safe || safety.mayBeNull) {
              ctx.returnTracker.allNonNull = false;
            }
            const classes = buildEquivalenceClasses(heap);
            const rep = resolveRepInHeap(heap, retVar);
            let isFresh = ctx.allocOrigins.has(retVar) || ctx.allocOrigins.has(rep);
            if (!isFresh) {
              for (const allocId of ctx.allocOrigins.keys()) {
                if (resolveRepInHeap(heap, allocId) === rep || classes.get(allocId) === rep) {
                  isFresh = true;
                  break;
                }
              }
            }
            if (isFresh) {
              ctx.returnTracker.anyFreshAlloc = true;
            } else {
              ctx.returnTracker.allFreshAlloc = false;
            }
          }
        }
      }
      const extraRoots = retVar && retVar !== NULL_PTR ? [retVar] : [];
      checkSymmetryInState(evalState, ctx, line, col);
      checkLeaksInState(evalState, ctx, extraRoots, line, col);
      return { state: evalState, terminated: true };
    }

    default:
      return { state, terminated: false };
  }
}

function analyzeShapeFunction(
  stmts: readonly CStmt[],
  funcName: string | undefined,
  params: readonly { type: string; name: string; isPointer?: boolean | undefined }[],
  globalVars: readonly string[],
  listStructNames: Set<string>,
  hasPrevSupport: boolean,
  options: CShapeVerificationOptions,
  returnType?: string,
  summaries?: ReadonlyMap<string, CShapeFunctionSummary>,
  collectingSummary = false,
): { diagnostics: CShapeDiagnostic[]; summary?: CShapeFunctionSummary } {
  const nextField = options.nextField ?? "next";
  const prevField = options.prevField ?? "prev";
  const usage = scanStmtsForShapeUsage(stmts, nextField, prevField, listStructNames, summaries);

  const hasListParam = params.some((p) => p.isPointer && listStructNames.has(normalizeStructTypeName(p.type)));
  const hasListReturn = Boolean(
    returnType && returnType.includes("*") && listStructNames.has(normalizeStructTypeName(returnType)),
  );
  if (!usage.usesLinkFields && !usage.usesSummaryAlloc && !hasListParam && !hasListReturn) {
    return {
      diagnostics: [],
      ...(collectingSummary && funcName
        ? { summary: { name: funcName, returnsNonNull: false, returnsFreshAlloc: false } }
        : {}),
    };
  }

  const returnTracker: ShapeReturnTracker | undefined = collectingSummary
    ? {
        sawReturn: false,
        allNonNull: true,
        anyFreshAlloc: false,
        allFreshAlloc: true,
      }
    : undefined;

  const ctx: ShapeAnalysisCtx = {
    shapeDomain: new ShapeDomain(),
    nextField,
    prevField,
    hasPrevSupport: hasPrevSupport || usage.usesPrev,
    listStructNames,
    pointerVars: new Set<string>(),
    paramRoots: new Set<string>(),
    globalRoots: new Set<string>(globalVars),
    allocOrigins: new Map(),
    diagnostics: [],
    emittedKeys: new Set(),
    functionName: funcName,
    maxIterations: options.maxIterations ?? 8,
    summaries,
    collectingSummary,
    returnTracker,
    freshCounter: 0,
    allocCounter: 0,
  };

  const initPure: PureConstraint[] = [];
  const initSpatial: SpatialAtom[] = [];

  for (const p of params) {
    const isListPtr =
      Boolean(p.isPointer) && (listStructNames.has(normalizeStructTypeName(p.type)) || usage.usesLinkFields);
    if (isListPtr) {
      ctx.pointerVars.add(p.name);
      ctx.paramRoots.add(p.name);
      const anchor = `_orig_${p.name}`;
      initPure.push({ kind: "eq", lhs: p.name, rhs: anchor });
      initSpatial.push({
        kind: "lseg",
        head: anchor,
        tail: NULL_PTR,
        nextField,
        minLength: 0,
      });
    }
  }

  const initState = ShapeState.fromHeaps([{ pure: initPure, spatial: initSpatial }]);
  const res = executeStmtList(stmts, initState, ctx);

  if (!res.terminated) {
    const lastLine = stmts[stmts.length - 1]?.line ?? 1;
    checkSymmetryInState(res.state, ctx, lastLine, 1);
    checkLeaksInState(res.state, ctx, [], lastLine, 1);
    if (ctx.returnTracker) {
      ctx.returnTracker.allNonNull = false;
      ctx.returnTracker.allFreshAlloc = false;
    }
  }

  const summary: CShapeFunctionSummary | undefined =
    returnTracker && funcName
      ? {
          name: funcName,
          returnsNonNull: returnTracker.sawReturn && returnTracker.allNonNull,
          returnsFreshAlloc: returnTracker.sawReturn && returnTracker.anyFreshAlloc && returnTracker.allFreshAlloc,
        }
      : undefined;

  return { diagnostics: ctx.diagnostics, ...(summary ? { summary } : {}) };
}

/**
 * Verifies linked-list and doubly-linked-list heap shape safety for C functions
 * using `@modelscript/formal`'s `ShapeDomain` separation-logic abstract interpreter.
 */
export function verifyCShape(
  sourceOrStmts: string | CStmt[],
  options: CShapeVerificationOptions = {},
): CShapeVerificationResult {
  const stmts =
    typeof sourceOrStmts === "string" ? parseCScript(blankPreprocessorDirectives(sourceOrStmts)) : sourceOrStmts;

  const nextField = options.nextField ?? "next";
  const prevField = options.prevField ?? "prev";
  const meta = getCProgramTypeMetadata(stmts);
  const { listStructs, hasPrev } = detectSelfReferentialStructs(meta, nextField, prevField);

  const globalVars: string[] = [];
  const funcs: Extract<CStmt, { kind: "func" }>[] = [];
  const topStmts: CStmt[] = [];

  for (const s of stmts) {
    if (s.kind === "func") {
      funcs.push(s);
    } else {
      if (s.kind === "decl" && s.isPointer) {
        globalVars.push(s.name);
      }
      topStmts.push(s);
    }
  }

  const summaries = new Map<string, CShapeFunctionSummary>(options.externalSummaries ?? []);
  if (options.summaries) {
    for (const [k, v] of options.summaries) {
      summaries.set(k, v);
    }
  }
  if (funcs.length > 0) {
    const maxSummaryIters = funcs.length + 2;
    for (let iter = 0; iter < maxSummaryIters; iter++) {
      let changed = false;
      for (const fn of funcs) {
        const { summary } = analyzeShapeFunction(
          fn.body,
          fn.name,
          fn.params,
          globalVars,
          listStructs,
          hasPrev,
          options,
          fn.returnType,
          summaries,
          true,
        );
        if (summary) {
          const prev = summaries.get(fn.name);
          if (
            !prev ||
            prev.returnsNonNull !== summary.returnsNonNull ||
            prev.returnsFreshAlloc !== summary.returnsFreshAlloc
          ) {
            summaries.set(fn.name, summary);
            changed = true;
          }
        }
      }
      if (!changed) break;
    }
  }

  const diagnostics: CShapeDiagnostic[] = [];
  if (funcs.length > 0) {
    for (const fn of funcs) {
      diagnostics.push(
        ...analyzeShapeFunction(
          fn.body,
          fn.name,
          fn.params,
          globalVars,
          listStructs,
          hasPrev,
          options,
          fn.returnType,
          summaries,
          false,
        ).diagnostics,
      );
    }
  } else if (topStmts.length > 0) {
    diagnostics.push(
      ...analyzeShapeFunction(
        topStmts,
        undefined,
        [],
        globalVars,
        listStructs,
        hasPrev,
        options,
        undefined,
        summaries,
        false,
      ).diagnostics,
    );
  }

  return {
    verified: diagnostics.length === 0,
    diagnostics,
    summaries,
  };
}
