// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Level 2 CHC CEGAR Loop Lowering & Verification (`@modelscript/runtime`).
 *
 * Lowers `FOR` and `WHILE` loops containing integer counters with division, modulo,
 * array indexing, or watchdog hazards into `CfgAlarmSpec`s using body-entry
 * `guard(x)` + `guard(x')` encoding and runs `runCegarRefinement`:
 *   - `Green` (`discharged`): safe bounded loop proven inductively; suppresses interval false positives.
 *   - `Red` (`witnessed`): concrete counterexample extracted and surfaced as `[CHC witness: ...]`.
 *   - `Orange` (`inconclusive`): falls back to Phase 2 interval/abstract check.
 */

import {
  DpllTSolver,
  runCegarRefinement,
  type CegarRefinementOutcome,
  type CegarRefinementReport,
  type CfgAlarmSpec,
} from "@modelscript/formal";
import { Interval, type ExprNode, type NonlinearConstraint } from "@modelscript/runtime";
import type { PlcBinaryExpr, PlcExpr, PlcRange, PlcStatement } from "../types.js";
import { plcExprToExprNode } from "./st-contracts.js";

// =============================================================================
// Public Types
// =============================================================================

export interface ArrayBoundsSpec {
  low: number;
  high: number;
  elementType: string;
}

export interface ChcLoopAlarmRecord {
  alarm: CfgAlarmSpec;
  siteKey: string;
  pouName: string;
  plcCode: "PLC_DIV_BY_ZERO" | "PLC_ARRAY_OOB" | "PLC_UNBOUNDED_LOOP";
  variableName?: string | undefined;
  range: PlcRange;
  arrayName?: string | undefined;
  arrayBounds?: ArrayBoundsSpec | undefined;
  divOp?: "/" | "MOD" | undefined;
}

export interface ChcLoopVerificationSummary {
  report: CegarRefinementReport;
  dischargedSites: Set<string>;
  witnessedDiagnostics: Array<{
    siteKey: string;
    code: "PLC_DIV_BY_ZERO" | "PLC_ARRAY_OOB" | "PLC_UNBOUNDED_LOOP";
    message: string;
    pouName: string;
    variableName?: string | undefined;
    range: PlcRange;
    counterexample: Record<string, number>;
  }>;
}

export type LoopDeltaLookup = (
  varName: string,
  stmts: PlcStatement[],
) =>
  | { kind: "delta"; min: number; max: number }
  | { kind: "assigned_const"; value: number | boolean }
  | { kind: "unknown" }
  | { kind: "unchanged" };

// =============================================================================
// Helpers
// =============================================================================

export function makeSiteKey(kind: "div" | "oob" | "loop", range: PlcRange): string {
  return `${kind}:${range.startOffset}:${range.endOffset}:${range.startLine}`;
}

function collectExprVars(expr: PlcExpr, out: Set<string>): void {
  switch (expr.kind) {
    case "identifier":
      out.add(expr.name);
      break;
    case "unary":
      collectExprVars(expr.argument, out);
      break;
    case "binary":
      collectExprVars(expr.left, out);
      collectExprVars(expr.right, out);
      break;
    case "index":
      collectExprVars(expr.array, out);
      for (const idx of expr.indices) collectExprVars(idx, out);
      break;
    case "member":
      collectExprVars(expr.object, out);
      break;
    case "call":
      for (const a of expr.args) collectExprVars(a.expr, out);
      break;
    case "literal":
      break;
  }
}

function flipCmpOp(op: PlcBinaryExpr["op"]): PlcBinaryExpr["op"] | undefined {
  switch (op) {
    case "<":
      return ">";
    case "<=":
      return ">=";
    case ">":
      return "<";
    case ">=":
      return "<=";
    case "=":
      return "=";
    case "<>":
      return "<>";
    default:
      return undefined;
  }
}

function negateCmpOp(op: PlcBinaryExpr["op"]): PlcBinaryExpr["op"] | undefined {
  switch (op) {
    case "<":
      return ">=";
    case "<=":
      return ">";
    case ">":
      return "<=";
    case ">=":
      return "<";
    case "=":
      return "<>";
    case "<>":
      return "=";
    default:
      return undefined;
  }
}

function toRelConstraint(
  lhs: ExprNode,
  op: PlcBinaryExpr["op"],
  rhs: ExprNode,
  isInt: boolean,
): NonlinearConstraint[] | null {
  let rel: NonlinearConstraint["rel"] | undefined;
  let offset = 0;

  switch (op) {
    case "<":
      if (isInt) {
        rel = "<=";
        offset = -1;
      } else {
        rel = "<";
      }
      break;
    case "<=":
      rel = "<=";
      break;
    case ">":
      if (isInt) {
        rel = ">=";
        offset = 1;
      } else {
        rel = ">";
      }
      break;
    case ">=":
      rel = ">=";
      break;
    case "=":
      rel = "==";
      break;
    case "<>":
      rel = "!=";
      break;
    default:
      return null;
  }

  if (rhs.kind === "const") {
    return [{ expr: lhs, rel, rhs: rhs.value + offset }];
  }
  return [{ expr: { kind: "sub", left: lhs, right: rhs }, rel, rhs: offset }];
}

function guardExprToConstraints(
  expr: PlcExpr,
  truth: boolean,
  intVars: ReadonlySet<string>,
  rename?: (n: string) => string,
): NonlinearConstraint[] | null {
  if (expr.kind === "unary" && expr.op === "NOT") {
    return guardExprToConstraints(expr.argument, !truth, intVars, rename);
  }
  if (expr.kind === "binary") {
    if ((expr.op === "AND" && truth) || (expr.op === "OR" && !truth)) {
      const l = guardExprToConstraints(expr.left, truth, intVars, rename);
      const r = guardExprToConstraints(expr.right, truth, intVars, rename);
      if (!l || !r) return null;
      return [...l, ...r];
    }
    const op = truth ? expr.op : negateCmpOp(expr.op);
    if (!op) return null;
    const lhs = plcExprToExprNode(expr.left, rename);
    const rhs = plcExprToExprNode(expr.right, rename);
    if (!lhs || !rhs) return null;

    const lhsVars = new Set<string>();
    const rhsVars = new Set<string>();
    collectExprVars(expr.left, lhsVars);
    collectExprVars(expr.right, rhsVars);
    const allInt = Array.from(lhsVars).every((v) => intVars.has(v)) && Array.from(rhsVars).every((v) => intVars.has(v));
    return toRelConstraint(lhs, op, rhs, allInt);
  }
  return null;
}

function isConstraintsSat(constraints: NonlinearConstraint[], vars: string[]): boolean {
  if (constraints.length === 0) return true;
  const theoryLiterals = new Map<number, NonlinearConstraint>();
  const clauses: number[][] = [];
  const box = new Map<string, Interval>();
  for (const v of vars) {
    box.set(v, new Interval(-1e6, 1e6));
  }
  let lit = 1;
  for (const c of constraints) {
    if (c.rel === "!=") {
      const a = lit++;
      const b = lit++;
      theoryLiterals.set(a, { expr: c.expr, rel: "<", rhs: c.rhs });
      theoryLiterals.set(b, { expr: c.expr, rel: ">", rhs: c.rhs });
      clauses.push([a, b]);
    } else {
      theoryLiterals.set(lit, c);
      clauses.push([lit]);
      lit++;
    }
  }
  const res = new DpllTSolver({ clauses, theoryLiterals, initialBox: box, useNlsat: true }).solve();
  return res.status !== "UNSAT";
}

// =============================================================================
// Collect Hazard Sites Inside Loop Bodies
// =============================================================================

interface LoopHazardSite {
  kind: "div" | "oob";
  expr: PlcExpr;
  range: PlcRange;
  divOp?: "/" | "MOD" | undefined;
  arrayName?: string | undefined;
  arrayBounds?: ArrayBoundsSpec | undefined;
  innerNonZeroVars: Set<string>;
  innerInBoundsVars: Map<string, ArrayBoundsSpec>;
}

function extractSimpleGuardFacts(
  cond: PlcExpr,
  truth: boolean,
  nonZero: Set<string>,
  inBounds: Map<string, ArrayBoundsSpec>,
  arrayMap: ReadonlyMap<string, ArrayBoundsSpec[]>,
): void {
  if (cond.kind === "unary" && cond.op === "NOT") {
    extractSimpleGuardFacts(cond.argument, !truth, nonZero, inBounds, arrayMap);
    return;
  }
  if (cond.kind !== "binary") return;
  if ((cond.op === "AND" && truth) || (cond.op === "OR" && !truth)) {
    extractSimpleGuardFacts(cond.left, truth, nonZero, inBounds, arrayMap);
    extractSimpleGuardFacts(cond.right, truth, nonZero, inBounds, arrayMap);
    return;
  }
  const op = truth ? cond.op : negateCmpOp(cond.op);
  if (!op) return;

  const isZero = (e: PlcExpr): boolean => e.kind === "literal" && e.value === 0;
  if (op === "<>" || op === ">" || op === "<") {
    if (cond.left.kind === "identifier" && isZero(cond.right)) {
      nonZero.add(cond.left.name);
    } else if (cond.right.kind === "identifier" && isZero(cond.left)) {
      nonZero.add(cond.right.name);
    }
  }

  // Detect simple `idx >= 0` or `idx <= high` guard patterns
  let varName: string | undefined;
  let boundVal: number | undefined;
  let normOp = op;
  if (cond.left.kind === "identifier" && cond.right.kind === "literal" && typeof cond.right.value === "number") {
    varName = cond.left.name;
    boundVal = cond.right.value;
  } else if (cond.right.kind === "identifier" && cond.left.kind === "literal" && typeof cond.left.value === "number") {
    const f = flipCmpOp(op);
    if (f) {
      varName = cond.right.name;
      boundVal = cond.left.value;
      normOp = f;
    }
  }
  if (varName && boundVal !== undefined) {
    const existing = inBounds.get(varName) ?? { low: -Infinity, high: Infinity, elementType: "" };
    if (normOp === ">=") inBounds.set(varName, { ...existing, low: Math.max(existing.low, boundVal) });
    else if (normOp === ">") inBounds.set(varName, { ...existing, low: Math.max(existing.low, boundVal + 1) });
    else if (normOp === "<=") inBounds.set(varName, { ...existing, high: Math.min(existing.high, boundVal) });
    else if (normOp === "<") inBounds.set(varName, { ...existing, high: Math.min(existing.high, boundVal - 1) });
  }
}

function collectHazardsInExpr(
  expr: PlcExpr,
  arrayMap: ReadonlyMap<string, ArrayBoundsSpec[]>,
  nonZero: Set<string>,
  inBounds: Map<string, ArrayBoundsSpec>,
  out: LoopHazardSite[],
): void {
  switch (expr.kind) {
    case "binary":
      collectHazardsInExpr(expr.left, arrayMap, nonZero, inBounds, out);
      collectHazardsInExpr(expr.right, arrayMap, nonZero, inBounds, out);
      if (expr.op === "/" || expr.op === "MOD") {
        out.push({
          kind: "div",
          expr: expr.right,
          range: expr.range,
          divOp: expr.op,
          innerNonZeroVars: new Set(nonZero),
          innerInBoundsVars: new Map(inBounds),
        });
      }
      break;
    case "unary":
      collectHazardsInExpr(expr.argument, arrayMap, nonZero, inBounds, out);
      break;
    case "index": {
      collectHazardsInExpr(expr.array, arrayMap, nonZero, inBounds, out);
      for (const idx of expr.indices) {
        collectHazardsInExpr(idx, arrayMap, nonZero, inBounds, out);
      }
      if (expr.array.kind === "identifier") {
        const dims = arrayMap.get(expr.array.name);
        if (dims && dims.length > 0 && expr.indices.length > 0) {
          const bound = dims[0];
          const idxExpr = expr.indices[0];
          if (bound && idxExpr) {
            out.push({
              kind: "oob",
              expr: idxExpr,
              range: expr.range,
              arrayName: expr.array.name,
              arrayBounds: bound,
              innerNonZeroVars: new Set(nonZero),
              innerInBoundsVars: new Map(inBounds),
            });
          }
        }
      }
      break;
    }
    case "call":
      for (const a of expr.args) {
        collectHazardsInExpr(a.expr, arrayMap, nonZero, inBounds, out);
      }
      break;
    case "member":
      collectHazardsInExpr(expr.object, arrayMap, nonZero, inBounds, out);
      break;
    case "identifier":
    case "literal":
      break;
  }
}

function collectHazardsInLoopBody(
  stmts: PlcStatement[],
  arrayMap: ReadonlyMap<string, ArrayBoundsSpec[]>,
  nonZero: Set<string>,
  inBounds: Map<string, ArrayBoundsSpec>,
  out: LoopHazardSite[],
): void {
  for (const s of stmts) {
    if (s.kind === "assignment") {
      collectHazardsInExpr(s.value, arrayMap, nonZero, inBounds, out);
      if (s.target.kind === "index") {
        collectHazardsInExpr(s.target, arrayMap, nonZero, inBounds, out);
      }
    } else if (s.kind === "if") {
      collectHazardsInExpr(s.condition, arrayMap, nonZero, inBounds, out);
      const thenNz = new Set(nonZero);
      const thenIb = new Map(inBounds);
      extractSimpleGuardFacts(s.condition, true, thenNz, thenIb, arrayMap);
      collectHazardsInLoopBody(s.thenStatements, arrayMap, thenNz, thenIb, out);

      const curFalseNz = new Set(nonZero);
      const curFalseIb = new Map(inBounds);
      extractSimpleGuardFacts(s.condition, false, curFalseNz, curFalseIb, arrayMap);

      for (const ei of s.elsifs) {
        const eiNz = new Set(curFalseNz);
        const eiIb = new Map(curFalseIb);
        extractSimpleGuardFacts(ei.condition, true, eiNz, eiIb, arrayMap);
        collectHazardsInLoopBody(ei.statements, arrayMap, eiNz, eiIb, out);
        extractSimpleGuardFacts(ei.condition, false, curFalseNz, curFalseIb, arrayMap);
      }
      if (s.elseStatements.length > 0) {
        collectHazardsInLoopBody(s.elseStatements, arrayMap, curFalseNz, curFalseIb, out);
      }
    } else if (s.kind === "call") {
      for (const a of s.args) collectHazardsInExpr(a.expr, arrayMap, nonZero, inBounds, out);
    }
    // Nested loops are processed independently by the outer loop walker
  }
}

// =============================================================================
// Lowering Loops to CfgAlarmSpecs and Running CEGAR
// =============================================================================

function formatCounterexample(cex: Record<string, number> | undefined): string {
  if (!cex) return "";
  const entries = Object.entries(cex)
    .filter(([k]) => !k.startsWith("__cegar_"))
    .map(([k, val]) => {
      const clean = Number.isInteger(val) ? val : Math.round(val * 1e4) / 1e4;
      return `${k}=${clean}`;
    });
  if (entries.length === 0) return "";
  return ` [CHC witness: ${entries.join(", ")}]`;
}

export interface LoopCandidateInfo {
  stmt: PlcStatement;
  pouName: string;
  preLoopIntervals: Map<string, { low: number; high: number }>;
  unboundedHazard?: { variableName?: string | undefined; reason?: string | undefined } | undefined;
}

export function verifyLoopsWithCegar(
  candidates: LoopCandidateInfo[],
  intVars: ReadonlySet<string>,
  arrayMap: ReadonlyMap<string, ArrayBoundsSpec[]>,
  analyzeDelta: LoopDeltaLookup,
): ChcLoopVerificationSummary {
  const records: ChcLoopAlarmRecord[] = [];
  const dischargedSites = new Set<string>();
  const witnessedDiagnostics: ChcLoopVerificationSummary["witnessedDiagnostics"] = [];
  let alarmCounter = 0;

  for (const cand of candidates) {
    const stmt = cand.stmt;
    if (stmt.kind !== "for" && stmt.kind !== "while") continue;

    // 1. Collect hazards inside the loop body
    const hazards: LoopHazardSite[] = [];
    collectHazardsInLoopBody(stmt.statements, arrayMap, new Set(), new Map(), hazards);

    if (hazards.length === 0 && !cand.unboundedHazard) continue;

    // 2. Determine loop counter, guard(x), guard(x'), and step relation
    const loopVars = new Set<string>();
    const initConstraints: NonlinearConstraint[] = [];
    const transitionConstraints: NonlinearConstraint[] = [];
    const guardX: NonlinearConstraint[] = [];
    const guardXPrime: NonlinearConstraint[] = [];

    if (stmt.kind === "for") {
      const vName = stmt.variable;
      if (!intVars.has(vName) && !cand.preLoopIntervals.has(vName)) {
        // Still allow implicit loop variable integer handling
      }
      loopVars.add(vName);
      collectExprVars(stmt.start, loopVars);
      collectExprVars(stmt.end, loopVars);

      const stepVal =
        stmt.step && stmt.step.kind === "literal" && typeof stmt.step.value === "number" ? stmt.step.value : 1;

      const startNode = plcExprToExprNode(stmt.start);
      const endNode = plcExprToExprNode(stmt.end);
      const endPrimeNode = plcExprToExprNode(stmt.end, (n) => `${n}_prime`);
      if (!startNode || !endNode || !endPrimeNode) continue;

      // Init: v == start
      if (startNode.kind === "const") {
        initConstraints.push({ expr: { kind: "var", name: vName }, rel: "==", rhs: startNode.value });
      } else {
        initConstraints.push({
          expr: { kind: "sub", left: { kind: "var", name: vName }, right: startNode },
          rel: "==",
          rhs: 0,
        });
      }

      // Guard(x) & Guard(x')
      const cmpOp: "<=" | ">=" = stepVal >= 0 ? "<=" : ">=";
      const gX = toRelConstraint({ kind: "var", name: vName }, cmpOp, endNode, true);
      const gXP = toRelConstraint({ kind: "var", name: `${vName}_prime` }, cmpOp, endPrimeNode, true);
      if (!gX || !gXP) continue;
      guardX.push(...gX);
      guardXPrime.push(...gXP);

      // Step: v' - v == stepVal
      transitionConstraints.push({
        expr: { kind: "sub", left: { kind: "var", name: `${vName}_prime` }, right: { kind: "var", name: vName } },
        rel: "==",
        rhs: stepVal,
      });
    } else {
      // WHILE loop
      collectExprVars(stmt.condition, loopVars);
      const gX = guardExprToConstraints(stmt.condition, true, intVars);
      const gXP = guardExprToConstraints(stmt.condition, true, intVars, (n) => `${n}_prime`);
      if (!gX || !gXP) continue;
      guardX.push(...gX);
      guardXPrime.push(...gXP);
    }

    // Collect all variables referenced in hazards so we include their init & transition
    for (const h of hazards) {
      collectExprVars(h.expr, loopVars);
    }

    let canLowerAllVars = true;
    for (const lv of loopVars) {
      if (stmt.kind === "for" && lv === stmt.variable) {
        // Already handled counter init & step; still add preLoop bounds if start wasn't constant
        continue;
      }
      const preIv = cand.preLoopIntervals.get(lv);
      if (preIv) {
        if (Number.isFinite(preIv.low) && Number.isFinite(preIv.high)) {
          if (preIv.low === preIv.high) {
            initConstraints.push({ expr: { kind: "var", name: lv }, rel: "==", rhs: preIv.low });
          } else {
            initConstraints.push({ expr: { kind: "var", name: lv }, rel: ">=", rhs: preIv.low });
            initConstraints.push({ expr: { kind: "var", name: lv }, rel: "<=", rhs: preIv.high });
          }
        } else if (Number.isFinite(preIv.low)) {
          initConstraints.push({ expr: { kind: "var", name: lv }, rel: ">=", rhs: preIv.low });
        } else if (Number.isFinite(preIv.high)) {
          initConstraints.push({ expr: { kind: "var", name: lv }, rel: "<=", rhs: preIv.high });
        }
      }

      const delta = analyzeDelta(lv, stmt.statements);
      if (delta.kind === "unchanged") {
        transitionConstraints.push({
          expr: { kind: "sub", left: { kind: "var", name: `${lv}_prime` }, right: { kind: "var", name: lv } },
          rel: "==",
          rhs: 0,
        });
      } else if (delta.kind === "delta" && delta.min === delta.max) {
        transitionConstraints.push({
          expr: { kind: "sub", left: { kind: "var", name: `${lv}_prime` }, right: { kind: "var", name: lv } },
          rel: "==",
          rhs: delta.min,
        });
      } else {
        canLowerAllVars = false;
      }
    }

    if (!canLowerAllVars) continue;

    // Body-entry encoding: Init(x) & guard(x); T(x, x') includes guard(x) & guard(x')
    const fullInit = [...initConstraints, ...guardX];
    const fullTransition = [...transitionConstraints, ...guardX, ...guardXPrime];
    const varList = Array.from(loopVars);

    // Check if loop body is even reachable on entry (Init & guard(x))
    const bodyReachable = isConstraintsSat(fullInit, varList);

    // 3. Emit CfgAlarmSpecs for division and array OOB inside the loop
    for (const h of hazards) {
      const siteKey = makeSiteKey(h.kind, h.range);

      if (!bodyReachable) {
        dischargedSites.add(siteKey);
        continue;
      }

      if (h.kind === "div") {
        if (h.expr.kind === "identifier" && h.innerNonZeroVars.has(h.expr.name)) {
          dischargedSites.add(siteKey);
          continue;
        }
        const divNode = plcExprToExprNode(h.expr);
        if (!divNode) continue;

        let safetyCondition: NonlinearConstraint[] = [{ expr: divNode, rel: ">=", rhs: 1 }];
        if (h.expr.kind === "identifier") {
          const preIv = cand.preLoopIntervals.get(h.expr.name);
          if (preIv && preIv.high <= -1) {
            safetyCondition = [{ expr: divNode, rel: "<=", rhs: -1 }];
          }
        }

        const alarm: CfgAlarmSpec = {
          id: `plc_cegar_div_${alarmCounter++}`,
          kind: "div_by_zero",
          nodeId: `plc_loop_${stmt.range.startLine}`,
          line: h.range.startLine,
          message: `Potential ${h.divOp === "MOD" ? "modulo" : "division"} by zero in loop`,
          variables: varList,
          initConstraints: fullInit,
          transitionConstraints: fullTransition,
          safetyCondition,
        };
        records.push({
          alarm,
          siteKey,
          pouName: cand.pouName,
          plcCode: "PLC_DIV_BY_ZERO",
          variableName: h.expr.kind === "identifier" ? h.expr.name : undefined,
          range: h.range,
          divOp: h.divOp,
        });
      } else if (h.kind === "oob" && h.arrayBounds) {
        if (h.expr.kind === "identifier") {
          const innerB = h.innerInBoundsVars.get(h.expr.name);
          if (innerB && innerB.low >= h.arrayBounds.low && innerB.high <= h.arrayBounds.high) {
            dischargedSites.add(siteKey);
            continue;
          }
        }
        const idxNode = plcExprToExprNode(h.expr);
        if (!idxNode) continue;

        const alarm: CfgAlarmSpec = {
          id: `plc_cegar_oob_${alarmCounter++}`,
          kind: "array_oob",
          nodeId: `plc_loop_${stmt.range.startLine}`,
          line: h.range.startLine,
          message: `Potential array out-of-bounds access on '${h.arrayName ?? "array"}'`,
          variables: varList,
          initConstraints: fullInit,
          transitionConstraints: fullTransition,
          safetyCondition: [
            { expr: idxNode, rel: ">=", rhs: h.arrayBounds.low },
            { expr: idxNode, rel: "<=", rhs: h.arrayBounds.high },
          ],
        };
        records.push({
          alarm,
          siteKey,
          pouName: cand.pouName,
          plcCode: "PLC_ARRAY_OOB",
          variableName: h.arrayName,
          range: h.range,
          arrayName: h.arrayName,
          arrayBounds: h.arrayBounds,
        });
      }
    }

    // 4. Non-converging WHILE loop watchdog CEGAR check (witnesses unbounded loops)
    if (stmt.kind === "while" && cand.unboundedHazard && bodyReachable) {
      const iterVar = "__cegar_iter";
      const siteKey = makeSiteKey("loop", stmt.range);
      const alarm: CfgAlarmSpec = {
        id: `plc_cegar_loop_${alarmCounter++}`,
        kind: "assertion",
        nodeId: `plc_while_${stmt.range.startLine}`,
        line: stmt.range.startLine,
        message: `Unbounded WHILE loop watchdog bound check`,
        variables: [...varList, iterVar],
        initConstraints: [...fullInit, { expr: { kind: "var", name: iterVar }, rel: "==", rhs: 0 }],
        transitionConstraints: [
          ...fullTransition,
          {
            expr: {
              kind: "sub",
              left: { kind: "var", name: `${iterVar}_prime` },
              right: { kind: "var", name: iterVar },
            },
            rel: "==",
            rhs: 1,
          },
        ],
        safetyCondition: [{ expr: { kind: "var", name: iterVar }, rel: "<=", rhs: 3 }],
      };
      records.push({
        alarm,
        siteKey,
        pouName: cand.pouName,
        plcCode: "PLC_UNBOUNDED_LOOP",
        variableName: cand.unboundedHazard.variableName,
        range: stmt.range,
      });
    }
  }

  if (records.length === 0) {
    return {
      report: { outcomes: [], greenCount: 0, redCount: 0, orangeCount: 0 },
      dischargedSites,
      witnessedDiagnostics,
    };
  }

  const report = runCegarRefinement(
    records.map((r) => r.alarm),
    { maxFrames: 15, maxIterations: 10 },
  );

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const outcome: CegarRefinementOutcome | undefined = report.outcomes[i];
    if (!rec || !outcome) continue;

    if (outcome.classification === "green") {
      dischargedSites.add(rec.siteKey);
    } else if (outcome.classification === "red") {
      const witnessSuffix = formatCounterexample(outcome.counterexample);
      let msg = "";
      if (rec.plcCode === "PLC_DIV_BY_ZERO") {
        msg = `Definite ${rec.divOp === "MOD" ? "modulo" : "division"} by zero in POU '${rec.pouName}' inside loop${witnessSuffix}.`;
      } else if (rec.plcCode === "PLC_ARRAY_OOB") {
        const bText = rec.arrayBounds ? ` (valid range [${rec.arrayBounds.low}..${rec.arrayBounds.high}])` : "";
        msg = `Array index out of bounds in POU '${rec.pouName}' for '${rec.arrayName ?? "array"}'${bText}${witnessSuffix}.`;
      } else {
        msg = `Unbounded WHILE loop scan-cycle watchdog hazard in POU '${rec.pouName}'${witnessSuffix}.`;
      }
      witnessedDiagnostics.push({
        siteKey: rec.siteKey,
        code: rec.plcCode,
        message: msg,
        pouName: rec.pouName,
        variableName: rec.variableName,
        range: rec.range,
        counterexample: outcome.counterexample ?? {},
      });
    }
  }

  return {
    report,
    dischargedSites,
    witnessedDiagnostics,
  };
}
