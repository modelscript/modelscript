// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Inline Structured Text (ST) Formal Contract Parser & SMT Verifier.
 *
 * Parses `(*@ requires <expr>; ensures <expr>; decreases <expr>; *)` annotation comments,
 * translates ST expressions and straight-line/conditional POU bodies into SSA constraints,
 * and discharges or witnesses `requires`/`ensures` (`PLC_CONTRACT_VIOLATION`) and
 * `decreases` loop termination (`PLC_TERMINATION_VIOLATION`) via `@modelscript/runtime`'s
 * `DpllTSolver`.
 */

import { DpllTSolver, type SmtProblem } from "@modelscript/formal";
import { Interval, type ExprNode, type NonlinearConstraint } from "@modelscript/runtime";
import { StructuredTextParser, tokenizeStructuredText } from "../parser/index.js";
import type { PlcBinaryExpr, PlcExpr, PlcPou, PlcRange, PlcStatement, PlcVariable } from "../types.js";

// =============================================================================
// Public Contract Types
// =============================================================================

export type PlcStContractKind = "requires" | "ensures" | "decreases";

export interface PlcStContract {
  kind: PlcStContractKind;
  rawExpr: string;
  expr: PlcExpr | null;
  parseError?: string | undefined;
  range: PlcRange;
  pouName?: string | undefined;
  targetLoopOffset?: number | undefined;
}

export interface PlcContractDiagnosticInput {
  code: "PLC_CONTRACT_VIOLATION" | "PLC_TERMINATION_VIOLATION";
  severity: "error" | "warning";
  message: string;
  pouName: string;
  variableName?: string | undefined;
  line: number;
  column: number;
  range: PlcRange;
}

// =============================================================================
// Annotation Comment Scanner: (*@ requires ...; ensures ...; decreases ...; *)
// =============================================================================

function computeLineColAt(source: string, offset: number): { line: number; column: number } {
  let line = 1;
  let column = 1;
  const limit = Math.min(offset, source.length);
  for (let i = 0; i < limit; i++) {
    if (source[i] === "\n") {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return { line, column };
}

function splitContractClauses(body: string): Array<{ kind: PlcStContractKind; rawExpr: string; relOffset: number }> {
  const results: Array<{ kind: PlcStContractKind; rawExpr: string; relOffset: number }> = [];
  const len = body.length;
  let i = 0;
  let parenDepth = 0;

  interface PendingClause {
    kind: PlcStContractKind;
    exprStart: number;
    kwOffset: number;
  }
  let current: PendingClause | null = null;

  const isIdentChar = (ch: string): boolean => /[a-zA-Z0-9_]/.test(ch);

  const flush = (endIdx: number): void => {
    if (!current) return;
    let slice = body.slice(current.exprStart, endIdx).trim();
    if (slice.endsWith(";")) {
      slice = slice.slice(0, -1).trim();
    }
    results.push({
      kind: current.kind,
      rawExpr: slice,
      relOffset: current.kwOffset,
    });
    current = null;
  };

  while (i < len) {
    const ch = body[i] ?? "";
    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      while (i < len && body[i] !== q) {
        if (body[i] === "$") i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth--;
      i++;
      continue;
    }
    if (parenDepth === 0 && ch === ";") {
      flush(i);
      i++;
      continue;
    }
    if (parenDepth === 0 && /[a-zA-Z]/.test(ch) && (i === 0 || !isIdentChar(body[i - 1] ?? ""))) {
      const rest = body.slice(i);
      const match = /^(requires|ensures|decreases)\b/i.exec(rest);
      if (match && match[1]) {
        flush(i);
        const kw = match[1].toLowerCase() as PlcStContractKind;
        current = {
          kind: kw,
          exprStart: i + kw.length,
          kwOffset: i,
        };
        i += kw.length;
        continue;
      }
    }
    i++;
  }

  flush(len);
  return results;
}

/**
 * Extracts `(*@ requires ...; ensures ...; decreases ...; *)` contracts from ST source.
 */
export function parseStContracts(source: string): PlcStContract[] {
  const contracts: PlcStContract[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i] ?? "";

    // Skip strings
    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      while (i < len && source[i] !== q) {
        if (source[i] === "$") i++;
        i++;
      }
      i++;
      continue;
    }

    // Skip line comments
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }

    // Block comments (* ... *)
    if (ch === "(" && source[i + 1] === "*") {
      const commentStart = i;
      const isContract = source[i + 2] === "@";
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (source[i] === "(" && source[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === ")") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      const commentEnd = i;

      if (isContract) {
        const innerStart = commentStart + 3;
        const innerEnd = depth === 0 ? commentEnd - 2 : commentEnd;
        const inner = source.slice(innerStart, innerEnd);
        const clauses = splitContractClauses(inner);

        for (const cl of clauses) {
          const absStart = innerStart + cl.relOffset;
          const absEnd = Math.min(commentEnd, absStart + cl.kind.length + cl.rawExpr.length + 1);
          const startPos = computeLineColAt(source, absStart);
          const endPos = computeLineColAt(source, absEnd);
          const range: PlcRange = {
            startLine: startPos.line,
            startColumn: startPos.column,
            endLine: endPos.line,
            endColumn: endPos.column,
            startOffset: absStart,
            endOffset: absEnd,
          };

          if (cl.rawExpr.length === 0) {
            contracts.push({
              kind: cl.kind,
              rawExpr: cl.rawExpr,
              expr: null,
              parseError: `Empty expression in '${cl.kind}' contract`,
              range,
            });
            continue;
          }

          try {
            const tokens = tokenizeStructuredText(cl.rawExpr);
            const parser = new StructuredTextParser(tokens);
            const expr = parser.parseExpression();
            contracts.push({
              kind: cl.kind,
              rawExpr: cl.rawExpr,
              expr,
              range,
            });
          } catch (err: unknown) {
            contracts.push({
              kind: cl.kind,
              rawExpr: cl.rawExpr,
              expr: null,
              parseError: err instanceof Error ? err.message : String(err),
              range,
            });
          }
        }
      }
      continue;
    }

    i++;
  }

  return contracts;
}

// =============================================================================
// PlcExpr <-> ExprNode / NonlinearConstraint Lowering for DpllTSolver
// =============================================================================

export function plcExprToExprNode(expr: PlcExpr, renameVar?: (name: string) => string): ExprNode | null {
  switch (expr.kind) {
    case "literal": {
      if (typeof expr.value === "number" && Number.isFinite(expr.value)) {
        return { kind: "const", value: expr.value };
      }
      if (typeof expr.value === "boolean") {
        return { kind: "const", value: expr.value ? 1 : 0 };
      }
      return null;
    }
    case "identifier":
      return { kind: "var", name: renameVar ? renameVar(expr.name) : expr.name };
    case "unary": {
      const child = plcExprToExprNode(expr.argument, renameVar);
      if (!child) return null;
      if (expr.op === "-") return { kind: "neg", child };
      if (expr.op === "+") return child;
      return null;
    }
    case "binary": {
      const left = plcExprToExprNode(expr.left, renameVar);
      const right = plcExprToExprNode(expr.right, renameVar);
      if (!left || !right) return null;
      switch (expr.op) {
        case "+":
          return { kind: "add", left, right };
        case "-":
          return { kind: "sub", left, right };
        case "*":
          return { kind: "mul", left, right };
        case "/":
          return { kind: "div", left, right };
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

function isIntegerExpr(expr: PlcExpr, intVars: ReadonlySet<string>): boolean {
  switch (expr.kind) {
    case "literal":
      return (typeof expr.value === "number" && Number.isInteger(expr.value)) || typeof expr.value === "boolean";
    case "identifier":
      return intVars.has(expr.name);
    case "unary":
      return expr.op !== "NOT" && isIntegerExpr(expr.argument, intVars);
    case "binary":
      if (expr.op === "+" || expr.op === "-" || expr.op === "*" || expr.op === "MOD") {
        return isIntegerExpr(expr.left, intVars) && isIntegerExpr(expr.right, intVars);
      }
      return false;
    default:
      return false;
  }
}

function negateRelOp(op: PlcBinaryExpr["op"]): PlcBinaryExpr["op"] | undefined {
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

function makeComparisonConstraint(
  lhs: ExprNode,
  rel: NonlinearConstraint["rel"],
  rhs: ExprNode,
  integerSides: boolean,
): NonlinearConstraint {
  let effectiveRel = rel;
  let offset = 0;
  if (integerSides) {
    if (rel === "<") {
      effectiveRel = "<=";
      offset = -1;
    } else if (rel === ">") {
      effectiveRel = ">=";
      offset = 1;
    }
  }

  if (rhs.kind === "const") {
    return { expr: lhs, rel: effectiveRel, rhs: rhs.value + offset };
  }
  return {
    expr: { kind: "sub", left: lhs, right: rhs },
    rel: effectiveRel,
    rhs: offset,
  };
}

interface CnfEncoding {
  clauses: number[][];
  theoryLiterals: Map<number, NonlinearConstraint>;
  nextLitId: number;
  supported: boolean;
}

function appendBoolExprToCnf(
  expr: PlcExpr,
  truth: boolean,
  intVars: ReadonlySet<string>,
  renameVar: (name: string) => string,
  state: CnfEncoding,
): number | "TRUE" | "FALSE" {
  if (!state.supported) return "FALSE";

  if (expr.kind === "literal" && typeof expr.value === "boolean") {
    return expr.value === truth ? "TRUE" : "FALSE";
  }

  if (expr.kind === "unary" && expr.op === "NOT") {
    return appendBoolExprToCnf(expr.argument, !truth, intVars, renameVar, state);
  }

  if (expr.kind === "identifier") {
    const lit = state.nextLitId++;
    state.theoryLiterals.set(lit, {
      expr: { kind: "var", name: renameVar(expr.name) },
      rel: "==",
      rhs: truth ? 1 : 0,
    });
    return lit;
  }

  if (expr.kind === "binary") {
    if ((expr.op === "AND" && truth) || (expr.op === "OR" && !truth)) {
      const l = appendBoolExprToCnf(expr.left, truth, intVars, renameVar, state);
      const r = appendBoolExprToCnf(expr.right, truth, intVars, renameVar, state);
      if (!state.supported) return "FALSE";
      if (l === "FALSE" || r === "FALSE") return "FALSE";
      if (l === "TRUE") return r;
      if (r === "TRUE") return l;
      const t = state.nextLitId++;
      // t <=> (l & r)
      state.clauses.push([-t, l]);
      state.clauses.push([-t, r]);
      state.clauses.push([-l, -r, t]);
      return t;
    }

    if ((expr.op === "OR" && truth) || (expr.op === "AND" && !truth)) {
      const l = appendBoolExprToCnf(expr.left, truth, intVars, renameVar, state);
      const r = appendBoolExprToCnf(expr.right, truth, intVars, renameVar, state);
      if (!state.supported) return "FALSE";
      if (l === "TRUE" || r === "TRUE") return "TRUE";
      if (l === "FALSE") return r;
      if (r === "FALSE") return l;
      const t = state.nextLitId++;
      // t <=> (l | r)
      state.clauses.push([-t, l, r]);
      state.clauses.push([-l, t]);
      state.clauses.push([-r, t]);
      return t;
    }

    const op = truth ? expr.op : negateRelOp(expr.op);
    if (!op) {
      state.supported = false;
      return "FALSE";
    }

    const lhs = plcExprToExprNode(expr.left, renameVar);
    const rhs = plcExprToExprNode(expr.right, renameVar);
    if (!lhs || !rhs) {
      state.supported = false;
      return "FALSE";
    }

    const intSides = isIntegerExpr(expr.left, intVars) && isIntegerExpr(expr.right, intVars);
    if (op === "<>") {
      const ltLit = state.nextLitId++;
      const gtLit = state.nextLitId++;
      state.theoryLiterals.set(ltLit, makeComparisonConstraint(lhs, "<", rhs, intSides));
      state.theoryLiterals.set(gtLit, makeComparisonConstraint(lhs, ">", rhs, intSides));
      const t = state.nextLitId++;
      state.clauses.push([-t, ltLit, gtLit]);
      state.clauses.push([-ltLit, t]);
      state.clauses.push([-gtLit, t]);
      return t;
    }

    const relMap: Record<string, NonlinearConstraint["rel"]> = {
      "=": "==",
      "<": "<",
      "<=": "<=",
      ">": ">",
      ">=": ">=",
    };
    const rel = relMap[op];
    if (!rel) {
      state.supported = false;
      return "FALSE";
    }
    const lit = state.nextLitId++;
    state.theoryLiterals.set(lit, makeComparisonConstraint(lhs, rel, rhs, intSides));
    return lit;
  }

  state.supported = false;
  return "FALSE";
}

function buildSmtProblemFromBoolExprs(
  exprs: Array<{ expr: PlcExpr; truth: boolean; rename?: (n: string) => string }>,
  extraConstraints: NonlinearConstraint[],
  intVars: ReadonlySet<string>,
  initialBox: Map<string, Interval>,
): { problem: SmtProblem; supported: boolean; triviallyUnsat: boolean } {
  const cnf: CnfEncoding = {
    clauses: [],
    theoryLiterals: new Map(),
    nextLitId: 1,
    supported: true,
  };

  for (const c of extraConstraints) {
    if (c.rel === "!=") {
      const ltLit = cnf.nextLitId++;
      const gtLit = cnf.nextLitId++;
      cnf.theoryLiterals.set(ltLit, { expr: c.expr, rel: "<", rhs: c.rhs });
      cnf.theoryLiterals.set(gtLit, { expr: c.expr, rel: ">", rhs: c.rhs });
      cnf.clauses.push([ltLit, gtLit]);
    } else {
      const lit = cnf.nextLitId++;
      cnf.theoryLiterals.set(lit, c);
      cnf.clauses.push([lit]);
    }
  }

  for (const item of exprs) {
    const res = appendBoolExprToCnf(item.expr, item.truth, intVars, item.rename ?? ((n) => n), cnf);
    if (!cnf.supported) {
      return {
        problem: { clauses: [], theoryLiterals: new Map(), initialBox, useNlsat: true },
        supported: false,
        triviallyUnsat: false,
      };
    }
    if (res === "FALSE") {
      return {
        problem: { clauses: [[]], theoryLiterals: cnf.theoryLiterals, initialBox, useNlsat: true },
        supported: true,
        triviallyUnsat: true,
      };
    }
    if (typeof res === "number") {
      cnf.clauses.push([res]);
    }
  }

  return {
    problem: {
      clauses: cnf.clauses,
      theoryLiterals: cnf.theoryLiterals,
      initialBox,
      useNlsat: true,
    },
    supported: true,
    triviallyUnsat: false,
  };
}

function formatSmtWitness(box: Map<string, Interval> | undefined, baseVars: ReadonlySet<string>): string {
  if (!box || box.size === 0) return "";
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const [k, iv] of box.entries()) {
    const clean = k.replace(/__\d+$/, "");
    if (!baseVars.has(clean) || seen.has(clean)) continue;
    seen.add(clean);
    const val = Number.isInteger(iv.mid) ? iv.mid : Math.round(iv.mid * 1e4) / 1e4;
    parts.push(`${clean}=${val}`);
  }
  return parts.length > 0 ? ` [SMT witness: ${parts.join(", ")}]` : "";
}

// =============================================================================
// Symbolic SSA Execution for Straight-Line & Conditional POU Bodies
// =============================================================================

interface SsaPath {
  varVersions: Map<string, string>;
  constraints: NonlinearConstraint[];
  boolExprs: Array<{ expr: PlcExpr; truth: boolean; rename: (n: string) => string }>;
  terminated: boolean;
}

const MAX_SSA_PATHS = 24;

function makeInitialBox(
  variables: PlcVariable[],
  inputIntervals?: Record<string, { low: number; high: number }>,
): Map<string, Interval> {
  const box = new Map<string, Interval>();
  for (const v of variables) {
    const override = inputIntervals?.[v.name];
    if (override) {
      box.set(v.name, new Interval(override.low, override.high));
      continue;
    }
    const dt = v.dataType.trim().toUpperCase();
    if (dt === "BOOL") {
      box.set(v.name, new Interval(0, 1));
    } else if (dt === "SINT") {
      box.set(v.name, new Interval(-128, 127));
    } else if (dt === "USINT" || dt === "BYTE") {
      box.set(v.name, new Interval(0, 255));
    } else if (dt === "INT") {
      box.set(v.name, new Interval(-32768, 32767));
    } else if (dt === "UINT" || dt === "WORD") {
      box.set(v.name, new Interval(0, 65535));
    } else if (dt === "DINT") {
      box.set(v.name, new Interval(-2147483648, 2147483647));
    } else if (dt === "UDINT" || dt === "DWORD") {
      box.set(v.name, new Interval(0, 4294967295));
    } else {
      box.set(v.name, new Interval(-1e6, 1e6));
    }
  }
  return box;
}

function clonePath(p: SsaPath): SsaPath {
  return {
    varVersions: new Map(p.varVersions),
    constraints: [...p.constraints],
    boolExprs: [...p.boolExprs],
    terminated: p.terminated,
  };
}

function collectAssignedVars(stmts: PlcStatement[], out: Set<string>): void {
  for (const s of stmts) {
    if (s.kind === "assignment" && s.target.kind === "identifier") {
      out.add(s.target.name);
    } else if (s.kind === "if") {
      collectAssignedVars(s.thenStatements, out);
      for (const ei of s.elsifs) collectAssignedVars(ei.statements, out);
      collectAssignedVars(s.elseStatements, out);
    } else if (s.kind === "for") {
      out.add(s.variable);
      collectAssignedVars(s.statements, out);
    } else if (s.kind === "while" || s.kind === "repeat") {
      collectAssignedVars(s.statements, out);
    } else if (s.kind === "case") {
      for (const c of s.cases) collectAssignedVars(c.statements, out);
      collectAssignedVars(s.elseStatements, out);
    }
  }
}

function executeStmtsSsa(
  stmts: PlcStatement[],
  paths: SsaPath[],
  counter: { next: number },
  box: Map<string, Interval>,
  allowBreakOnExit: boolean,
): { paths: SsaPath[]; supported: boolean } {
  let curPaths = paths;

  for (const stmt of stmts) {
    if (curPaths.every((p) => p.terminated)) break;

    if (stmt.kind === "empty") continue;

    if (stmt.kind === "return" || (allowBreakOnExit && stmt.kind === "exit")) {
      curPaths = curPaths.map((p) => ({ ...p, terminated: true }));
      continue;
    }

    if (stmt.kind === "assignment" && stmt.target.kind === "identifier") {
      const targetName = stmt.target.name;
      for (const p of curPaths) {
        if (p.terminated) continue;
        const rename = (n: string): string => p.varVersions.get(n) ?? n;
        const rhsNode = plcExprToExprNode(stmt.value, rename);
        if (!rhsNode) {
          return { paths: curPaths, supported: false };
        }
        const newVer = `${targetName}__${counter.next++}`;
        const baseInterval = box.get(targetName) ?? new Interval(-1e6, 1e6);
        box.set(newVer, new Interval(baseInterval.lo, baseInterval.hi));
        p.varVersions.set(targetName, newVer);
        p.constraints.push({
          expr: { kind: "sub", left: { kind: "var", name: newVer }, right: rhsNode },
          rel: "==",
          rhs: 0,
        });
      }
      continue;
    }

    if (stmt.kind === "if") {
      const nextPaths: SsaPath[] = [];
      for (const base of curPaths) {
        if (base.terminated) {
          nextPaths.push(base);
          continue;
        }
        const renameBase = (n: string): string => base.varVersions.get(n) ?? n;
        const thenPath = clonePath(base);
        thenPath.boolExprs.push({ expr: stmt.condition, truth: true, rename: renameBase });
        const thenRes = executeStmtsSsa(stmt.thenStatements, [thenPath], counter, box, allowBreakOnExit);
        if (!thenRes.supported) return { paths: curPaths, supported: false };
        nextPaths.push(...thenRes.paths);

        let curElse = clonePath(base);
        curElse.boolExprs.push({ expr: stmt.condition, truth: false, rename: renameBase });

        for (const ei of stmt.elsifs) {
          const rEi = (n: string): string => curElse.varVersions.get(n) ?? n;
          const eiPath = clonePath(curElse);
          eiPath.boolExprs.push({ expr: ei.condition, truth: true, rename: rEi });
          const eiRes = executeStmtsSsa(ei.statements, [eiPath], counter, box, allowBreakOnExit);
          if (!eiRes.supported) return { paths: curPaths, supported: false };
          nextPaths.push(...eiRes.paths);

          curElse = clonePath(curElse);
          curElse.boolExprs.push({ expr: ei.condition, truth: false, rename: rEi });
        }

        if (stmt.elseStatements.length > 0) {
          const elseRes = executeStmtsSsa(stmt.elseStatements, [curElse], counter, box, allowBreakOnExit);
          if (!elseRes.supported) return { paths: curPaths, supported: false };
          nextPaths.push(...elseRes.paths);
        } else {
          nextPaths.push(curElse);
        }

        if (nextPaths.length > MAX_SSA_PATHS) {
          return { paths: curPaths, supported: false };
        }
      }
      curPaths = nextPaths;
      continue;
    }

    if (stmt.kind === "for") {
      // Unroll small constant-bound FOR loops cleanly; otherwise bail out to interval fallback
      const startNum =
        stmt.start.kind === "literal" && typeof stmt.start.value === "number" ? stmt.start.value : undefined;
      const endNum = stmt.end.kind === "literal" && typeof stmt.end.value === "number" ? stmt.end.value : undefined;
      const stepNum = stmt.step
        ? stmt.step.kind === "literal" && typeof stmt.step.value === "number"
          ? stmt.step.value
          : undefined
        : 1;
      if (startNum === undefined || endNum === undefined || stepNum === undefined || stepNum === 0) {
        return { paths: curPaths, supported: false };
      }
      const tripCount = Math.floor((endNum - startNum) / stepNum) + 1;
      if (tripCount > 16) {
        return { paths: curPaths, supported: false };
      }

      for (const p of curPaths) {
        if (p.terminated) continue;
        const initVer = `${stmt.variable}__${counter.next++}`;
        const baseIv = box.get(stmt.variable) ?? new Interval(-1e6, 1e6);
        box.set(initVer, new Interval(baseIv.lo, baseIv.hi));
        p.varVersions.set(stmt.variable, initVer);
        p.constraints.push({ expr: { kind: "var", name: initVer }, rel: "==", rhs: startNum });
      }

      for (let k = 0; k < tripCount; k++) {
        const bodyRes = executeStmtsSsa(stmt.statements, curPaths, counter, box, true);
        if (!bodyRes.supported) return { paths: curPaths, supported: false };
        curPaths = bodyRes.paths.map((p) => {
          if (p.terminated) return { ...p, terminated: false }; // exited loop only
          const prev = p.varVersions.get(stmt.variable) ?? stmt.variable;
          const nextVer = `${stmt.variable}__${counter.next++}`;
          const baseIv = box.get(stmt.variable) ?? new Interval(-1e6, 1e6);
          box.set(nextVer, new Interval(baseIv.lo, baseIv.hi));
          p.varVersions.set(stmt.variable, nextVer);
          p.constraints.push({
            expr: {
              kind: "sub",
              left: { kind: "var", name: nextVer },
              right: { kind: "add", left: { kind: "var", name: prev }, right: { kind: "const", value: stepNum } },
            },
            rel: "==",
            rhs: 0,
          });
          return p;
        });
      }
      continue;
    }

    if (stmt.kind === "while" || stmt.kind === "repeat") {
      return { paths: curPaths, supported: false };
    }
  }

  return { paths: curPaths, supported: true };
}

// =============================================================================
// Contract Attachment & Verification
// =============================================================================

export interface AttachedPouContracts {
  pouRequires: PlcStContract[];
  pouEnsures: PlcStContract[];
  loopDecreases: Map<number, PlcStContract[]>;
  unattached: PlcStContract[];
}

function collectLoopsInOrder(stmts: PlcStatement[], out: Array<{ stmt: PlcStatement; offset: number }>): void {
  for (const s of stmts) {
    if (s.kind === "while" || s.kind === "repeat" || s.kind === "for") {
      out.push({ stmt: s, offset: s.range.startOffset });
      collectLoopsInOrder(s.statements, out);
    } else if (s.kind === "if") {
      collectLoopsInOrder(s.thenStatements, out);
      for (const ei of s.elsifs) collectLoopsInOrder(ei.statements, out);
      collectLoopsInOrder(s.elseStatements, out);
    } else if (s.kind === "case") {
      for (const c of s.cases) collectLoopsInOrder(c.statements, out);
      collectLoopsInOrder(s.elseStatements, out);
    }
  }
}

export function attachContractsToPous(contracts: PlcStContract[], pous: PlcPou[]): Map<string, AttachedPouContracts> {
  const byPou = new Map<string, AttachedPouContracts>();
  for (const p of pous) {
    byPou.set(p.name, {
      pouRequires: [],
      pouEnsures: [],
      loopDecreases: new Map(),
      unattached: [],
    });
  }

  const sortedPous = [...pous].sort((a, b) => a.range.startOffset - b.range.startOffset);

  for (const c of contracts) {
    let targetPou: PlcPou | undefined = sortedPous.find(
      (p) => c.range.startOffset >= p.range.startOffset && c.range.endOffset <= p.range.endOffset,
    );
    if (!targetPou) {
      // Preceding comment immediately before a POU declaration
      targetPou = sortedPous.find((p) => c.range.endOffset <= p.range.startOffset);
    }
    if (!targetPou && sortedPous.length === 1) {
      targetPou = sortedPous[0];
    }
    if (!targetPou) continue;

    c.pouName = targetPou.name;
    const entry = byPou.get(targetPou.name);
    if (!entry) continue;

    if (c.kind === "requires") {
      entry.pouRequires.push(c);
    } else if (c.kind === "ensures") {
      entry.pouEnsures.push(c);
    } else {
      const loops: Array<{ stmt: PlcStatement; offset: number }> = [];
      collectLoopsInOrder(targetPou.body.st?.statements ?? [], loops);
      loops.sort((a, b) => a.offset - b.offset);
      const nextLoop =
        loops.find((l) => l.offset >= c.range.endOffset) ??
        loops.find((l) => l.offset <= c.range.startOffset && c.range.endOffset <= l.stmt.range.endOffset);
      if (nextLoop) {
        c.targetLoopOffset = nextLoop.offset;
        const arr = entry.loopDecreases.get(nextLoop.offset) ?? [];
        arr.push(c);
        entry.loopDecreases.set(nextLoop.offset, arr);
      } else {
        entry.unattached.push(c);
      }
    }
  }

  return byPou;
}

/**
 * Verifies `requires` and `ensures` contracts on a POU using `DpllTSolver`.
 */
export function verifyPouRequiresEnsures(
  pou: PlcPou,
  attached: AttachedPouContracts,
  intVars: ReadonlySet<string>,
  inputIntervals: Record<string, { low: number; high: number }> | undefined,
  exitIntervalLookup: (varName: string) => { low: number; high: number } | undefined,
  emit: (diag: PlcContractDiagnosticInput) => void,
): void {
  for (const c of [...attached.pouRequires, ...attached.pouEnsures, ...attached.unattached]) {
    if (c.parseError || !c.expr) {
      emit({
        code: "PLC_CONTRACT_VIOLATION",
        severity: "error",
        message: `Malformed '${c.kind}' contract in POU '${pou.name}': ${c.parseError ?? "invalid syntax"}.`,
        pouName: pou.name,
        line: c.range.startLine,
        column: c.range.startColumn,
        range: c.range,
      });
    }
  }
  for (const c of attached.unattached) {
    if (!c.parseError && c.expr) {
      emit({
        code: "PLC_TERMINATION_VIOLATION",
        severity: "error",
        message: `Unattached 'decreases' contract '${c.rawExpr}' in POU '${pou.name}' has no following loop.`,
        pouName: pou.name,
        line: c.range.startLine,
        column: c.range.startColumn,
        range: c.range,
      });
    }
  }

  const validRequires = attached.pouRequires.filter((c): c is PlcStContract & { expr: PlcExpr } => c.expr !== null);
  const validEnsures = attached.pouEnsures.filter((c): c is PlcStContract & { expr: PlcExpr } => c.expr !== null);
  if (validRequires.length === 0 && validEnsures.length === 0) return;

  const baseVarNames = new Set(pou.variables.map((v) => v.name));

  // 1. Check satisfiability of `requires` and whether concrete local/input bounds violate `requires`
  if (validRequires.length > 0) {
    const reqBox = makeInitialBox(pou.variables, inputIntervals);
    const reqExprs = validRequires.map((r) => ({ expr: r.expr, truth: true }));
    const reqSmt = buildSmtProblemFromBoolExprs(reqExprs, [], intVars, reqBox);
    if (reqSmt.supported) {
      const satCheck = reqSmt.triviallyUnsat
        ? { status: "UNSAT" as const, solutionBox: undefined }
        : new DpllTSolver(reqSmt.problem).solve();
      if (satCheck.status === "UNSAT") {
        const firstReq = validRequires[0];
        if (firstReq) {
          emit({
            code: "PLC_CONTRACT_VIOLATION",
            severity: "error",
            message: `Unsatisfiable precondition contract 'requires ${firstReq.rawExpr}' in POU '${pou.name}'.`,
            pouName: pou.name,
            line: firstReq.range.startLine,
            column: firstReq.range.startColumn,
            range: firstReq.range,
          });
        }
        return;
      }
    }

    // Check if explicit initial values or user-supplied inputIntervals can violate any `requires`
    const fixedInitConstraints: NonlinearConstraint[] = [];
    for (const v of pou.variables) {
      const override = inputIntervals?.[v.name];
      if (override) {
        fixedInitConstraints.push({ expr: { kind: "var", name: v.name }, rel: ">=", rhs: override.low });
        fixedInitConstraints.push({ expr: { kind: "var", name: v.name }, rel: "<=", rhs: override.high });
      } else if (v.scope !== "input" && v.scope !== "inOut") {
        if (typeof v.initialValue === "number" && Number.isFinite(v.initialValue)) {
          fixedInitConstraints.push({ expr: { kind: "var", name: v.name }, rel: "==", rhs: v.initialValue });
        } else if (typeof v.initialValue === "boolean") {
          fixedInitConstraints.push({ expr: { kind: "var", name: v.name }, rel: "==", rhs: v.initialValue ? 1 : 0 });
        }
      }
    }

    if (fixedInitConstraints.length > 0) {
      for (const req of validRequires) {
        const varsInReq = new Set<string>();
        collectVars(req.expr, varsInReq);
        const allFixed = Array.from(varsInReq).every((vn) => {
          const v = pou.variables.find((pv) => pv.name === vn);
          return (
            Boolean(inputIntervals?.[vn]) ||
            (v !== undefined && v.initialValue !== undefined && v.scope !== "input" && v.scope !== "inOut")
          );
        });
        if (!allFixed) continue;

        const negReqSmt = buildSmtProblemFromBoolExprs(
          [{ expr: req.expr, truth: false }],
          fixedInitConstraints,
          intVars,
          makeInitialBox(pou.variables, inputIntervals),
        );
        if (negReqSmt.supported && !negReqSmt.triviallyUnsat) {
          const res = new DpllTSolver(negReqSmt.problem).solve();
          if (res.status === "DELTA_SAT") {
            const witness = formatSmtWitness(res.solutionBox, baseVarNames);
            emit({
              code: "PLC_CONTRACT_VIOLATION",
              severity: "error",
              message: `Precondition contract 'requires ${req.rawExpr}' violated by initial state in POU '${pou.name}'${witness}.`,
              pouName: pou.name,
              line: req.range.startLine,
              column: req.range.startColumn,
              range: req.range,
            });
          }
        }
      }
    }
  }

  if (validEnsures.length === 0) return;

  // 2. Symbolically execute POU body via SSA paths and check each `ensures` via DpllTSolver
  const box = makeInitialBox(pou.variables, inputIntervals);
  const entryConstraints: NonlinearConstraint[] = [];
  for (const v of pou.variables) {
    if (v.scope !== "input" && v.scope !== "inOut" && !inputIntervals?.[v.name]) {
      if (typeof v.initialValue === "number" && Number.isFinite(v.initialValue)) {
        entryConstraints.push({ expr: { kind: "var", name: v.name }, rel: "==", rhs: v.initialValue });
      } else if (typeof v.initialValue === "boolean") {
        entryConstraints.push({ expr: { kind: "var", name: v.name }, rel: "==", rhs: v.initialValue ? 1 : 0 });
      }
    }
  }

  const initPath: SsaPath = {
    varVersions: new Map(),
    constraints: entryConstraints,
    boolExprs: validRequires.map((r) => ({ expr: r.expr, truth: true, rename: (n: string) => n })),
    terminated: false,
  };
  const ssaRes = executeStmtsSsa(pou.body.st?.statements ?? [], [initPath], { next: 1 }, box, false);

  for (const ens of validEnsures) {
    if (ssaRes.supported) {
      let violated = false;
      for (const path of ssaRes.paths) {
        const renameExit = (n: string): string => path.varVersions.get(n) ?? n;
        const smt = buildSmtProblemFromBoolExprs(
          [...path.boolExprs, { expr: ens.expr, truth: false, rename: renameExit }],
          path.constraints,
          intVars,
          box,
        );
        if (!smt.supported) {
          violated = false;
          break;
        }
        if (smt.triviallyUnsat) continue;
        const res = new DpllTSolver(smt.problem).solve();
        if (res.status === "DELTA_SAT") {
          const witness = formatSmtWitness(res.solutionBox, baseVarNames);
          emit({
            code: "PLC_CONTRACT_VIOLATION",
            severity: "error",
            message: `Postcondition contract 'ensures ${ens.rawExpr}' violated in POU '${pou.name}'${witness}.`,
            pouName: pou.name,
            line: ens.range.startLine,
            column: ens.range.startColumn,
            range: ens.range,
          });
          violated = true;
          break;
        }
      }
      if (violated) continue;
      if (ssaRes.paths.length > 0) continue;
    }

    // Fallback over converged FixpointSolver exit intervals when body contains unbounded/complex loops
    const fallbackBox = makeInitialBox(pou.variables, inputIntervals);
    const fallbackConstraints: NonlinearConstraint[] = [];
    for (const v of pou.variables) {
      const exitIv = exitIntervalLookup(v.name);
      if (exitIv && Number.isFinite(exitIv.low) && Number.isFinite(exitIv.high)) {
        fallbackBox.set(v.name, new Interval(exitIv.low, exitIv.high));
        fallbackConstraints.push({ expr: { kind: "var", name: v.name }, rel: ">=", rhs: exitIv.low });
        fallbackConstraints.push({ expr: { kind: "var", name: v.name }, rel: "<=", rhs: exitIv.high });
      }
    }
    const negSmt = buildSmtProblemFromBoolExprs(
      [{ expr: ens.expr, truth: false }],
      fallbackConstraints,
      intVars,
      fallbackBox,
    );
    if (negSmt.supported && !negSmt.triviallyUnsat) {
      const res = new DpllTSolver(negSmt.problem).solve();
      if (res.status === "DELTA_SAT") {
        const witness = formatSmtWitness(res.solutionBox, baseVarNames);
        emit({
          code: "PLC_CONTRACT_VIOLATION",
          severity: "error",
          message: `Postcondition contract 'ensures ${ens.rawExpr}' violated in POU '${pou.name}'${witness}.`,
          pouName: pou.name,
          line: ens.range.startLine,
          column: ens.range.startColumn,
          range: ens.range,
        });
      }
    }
  }
}

function collectVars(expr: PlcExpr, out: Set<string>): void {
  switch (expr.kind) {
    case "identifier":
      out.add(expr.name);
      break;
    case "unary":
      collectVars(expr.argument, out);
      break;
    case "binary":
      collectVars(expr.left, out);
      collectVars(expr.right, out);
      break;
    case "index":
      collectVars(expr.array, out);
      for (const i of expr.indices) collectVars(i, out);
      break;
    case "member":
      collectVars(expr.object, out);
      break;
    case "call":
      for (const a of expr.args) collectVars(a.expr, out);
      break;
    case "literal":
      break;
  }
}

/**
 * Verifies `(*@ decreases <expr>; *)` loop termination ranking functions via `DpllTSolver`.
 */
export function verifyLoopDecreasesContracts(
  pou: PlcPou,
  attached: AttachedPouContracts,
  intVars: ReadonlySet<string>,
  inputIntervals: Record<string, { low: number; high: number }> | undefined,
  preLoopIntervals: Map<number, Map<string, { low: number; high: number }>>,
  emit: (diag: PlcContractDiagnosticInput) => void,
): void {
  if (attached.loopDecreases.size === 0) return;

  const loops: Array<{ stmt: PlcStatement; offset: number }> = [];
  collectLoopsInOrder(pou.body.st?.statements ?? [], loops);
  const loopByOffset = new Map<number, PlcStatement>(loops.map((l) => [l.offset, l.stmt]));
  const baseVarNames = new Set(pou.variables.map((v) => v.name));
  const validRequires = attached.pouRequires.filter((r): r is PlcStContract & { expr: PlcExpr } => r.expr !== null);

  for (const [offset, decList] of attached.loopDecreases.entries()) {
    const loopStmt = loopByOffset.get(offset);
    if (!loopStmt || (loopStmt.kind !== "while" && loopStmt.kind !== "repeat" && loopStmt.kind !== "for")) {
      continue;
    }

    for (const dec of decList) {
      if (dec.parseError || !dec.expr) {
        emit({
          code: "PLC_TERMINATION_VIOLATION",
          severity: "error",
          message: `Malformed 'decreases' contract in POU '${pou.name}': ${dec.parseError ?? "invalid expression"}.`,
          pouName: pou.name,
          line: dec.range.startLine,
          column: dec.range.startColumn,
          range: dec.range,
        });
        continue;
      }

      const preRankNode = plcExprToExprNode(dec.expr);
      if (!preRankNode) {
        emit({
          code: "PLC_TERMINATION_VIOLATION",
          severity: "error",
          message: `Unsupported 'decreases' ranking expression '${dec.rawExpr}' in POU '${pou.name}'.`,
          pouName: pou.name,
          line: dec.range.startLine,
          column: dec.range.startColumn,
          range: dec.range,
        });
        continue;
      }

      const box = makeInitialBox(pou.variables, inputIntervals);
      const preIvs = preLoopIntervals.get(offset);
      const preConstraints: NonlinearConstraint[] = [];
      const rankVars = new Set<string>();
      collectVars(dec.expr, rankVars);

      // Build loop continuation guard
      const guardExprs: Array<{ expr: PlcExpr; truth: boolean; rename: (n: string) => string }> = [];
      if (loopStmt.kind === "while") {
        guardExprs.push({ expr: loopStmt.condition, truth: true, rename: (n) => n });
        collectVars(loopStmt.condition, rankVars);
      } else if (loopStmt.kind === "repeat") {
        guardExprs.push({ expr: loopStmt.condition, truth: false, rename: (n) => n });
        collectVars(loopStmt.condition, rankVars);
      } else {
        const stepNum = loopStmt.step
          ? loopStmt.step.kind === "literal" && typeof loopStmt.step.value === "number"
            ? loopStmt.step.value
            : 1
          : 1;
        const forGuard: PlcExpr = {
          kind: "binary",
          op: stepNum >= 0 ? "<=" : ">=",
          left: { kind: "identifier", name: loopStmt.variable, range: loopStmt.range },
          right: loopStmt.end,
          range: loopStmt.range,
        };
        guardExprs.push({ expr: forGuard, truth: true, rename: (n) => n });
        rankVars.add(loopStmt.variable);
        collectVars(loopStmt.end, rankVars);
      }

      // Add pre-loop bounds for variables NOT mutated inside the loop, or finite point bounds if exact
      const mutatedInLoop = new Set<string>();
      collectAssignedVars(loopStmt.statements, mutatedInLoop);
      if (loopStmt.kind === "for") mutatedInLoop.add(loopStmt.variable);

      if (preIvs) {
        for (const [vn, iv] of preIvs.entries()) {
          if (!mutatedInLoop.has(vn) && Number.isFinite(iv.low) && Number.isFinite(iv.high)) {
            box.set(vn, new Interval(iv.low, iv.high));
            preConstraints.push({ expr: { kind: "var", name: vn }, rel: ">=", rhs: iv.low });
            preConstraints.push({ expr: { kind: "var", name: vn }, rel: "<=", rhs: iv.high });
          }
        }
      }

      for (const req of validRequires) {
        const reqVars = new Set<string>();
        collectVars(req.expr, reqVars);
        if (Array.from(reqVars).every((rv) => !mutatedInLoop.has(rv))) {
          guardExprs.push({ expr: req.expr, truth: true, rename: (n) => n });
        }
      }

      // Check 1: Non-negativity on loop entry: guard(x) & V(x) < 0
      const rankIsInt = isIntegerExpr(dec.expr, intVars);
      const negNonNeg: NonlinearConstraint = makeComparisonConstraint(
        preRankNode,
        "<",
        { kind: "const", value: 0 },
        rankIsInt,
      );
      const check1 = buildSmtProblemFromBoolExprs(guardExprs, [...preConstraints, negNonNeg], intVars, box);
      if (check1.supported && !check1.triviallyUnsat) {
        const res1 = new DpllTSolver(check1.problem).solve();
        if (res1.status === "DELTA_SAT") {
          const witness = formatSmtWitness(res1.solutionBox, baseVarNames);
          emit({
            code: "PLC_TERMINATION_VIOLATION",
            severity: "error",
            message: `Loop ranking function 'decreases ${dec.rawExpr}' may be negative on loop entry in POU '${pou.name}'${witness}.`,
            pouName: pou.name,
            line: dec.range.startLine,
            column: dec.range.startColumn,
            range: dec.range,
          });
          continue;
        }
      }

      // Check 2: Strict decrease on every non-exiting iteration path: guard(x) & Body(x, x') & V(x') >= V(x)
      const bodyInitPath: SsaPath = {
        varVersions: new Map(),
        constraints: [...preConstraints],
        boolExprs: [...guardExprs],
        terminated: false,
      };
      const bodySsa = executeStmtsSsa(loopStmt.statements, [bodyInitPath], { next: 100 }, box, true);
      if (!bodySsa.supported) {
        emit({
          code: "PLC_TERMINATION_VIOLATION",
          severity: "error",
          message: `Cannot verify strict decrease of 'decreases ${dec.rawExpr}' across complex loop body in POU '${pou.name}'.`,
          pouName: pou.name,
          line: dec.range.startLine,
          column: dec.range.startColumn,
          range: dec.range,
        });
        continue;
      }

      for (const path of bodySsa.paths) {
        if (path.terminated) continue; // EXIT / RETURN terminates the loop immediately

        const renamePost = (n: string): string => path.varVersions.get(n) ?? n;
        if (loopStmt.kind === "for") {
          const prev = path.varVersions.get(loopStmt.variable) ?? loopStmt.variable;
          const nextVer = `${loopStmt.variable}__forstep`;
          const baseIv = box.get(loopStmt.variable) ?? new Interval(-1e6, 1e6);
          box.set(nextVer, new Interval(baseIv.lo, baseIv.hi));
          path.varVersions.set(loopStmt.variable, nextVer);
          const stepNode = loopStmt.step
            ? plcExprToExprNode(loopStmt.step, (n) => n)
            : { kind: "const" as const, value: 1 };
          if (!stepNode) continue;
          path.constraints.push({
            expr: {
              kind: "sub",
              left: { kind: "var", name: nextVer },
              right: { kind: "add", left: { kind: "var", name: prev }, right: stepNode },
            },
            rel: "==",
            rhs: 0,
          });
        }

        const postRankNode = plcExprToExprNode(dec.expr, renamePost);
        if (!postRankNode) continue;

        const nonDecreasing: NonlinearConstraint = {
          expr: { kind: "sub", left: postRankNode, right: preRankNode },
          rel: ">=",
          rhs: 0,
        };
        const check2 = buildSmtProblemFromBoolExprs(path.boolExprs, [...path.constraints, nonDecreasing], intVars, box);
        if (check2.supported && !check2.triviallyUnsat) {
          const res2 = new DpllTSolver(check2.problem).solve();
          if (res2.status === "DELTA_SAT") {
            const witness = formatSmtWitness(res2.solutionBox, baseVarNames);
            emit({
              code: "PLC_TERMINATION_VIOLATION",
              severity: "error",
              message: `Loop ranking function 'decreases ${dec.rawExpr}' does not strictly decrease in POU '${pou.name}'${witness}.`,
              pouName: pou.name,
              line: dec.range.startLine,
              column: dec.range.startColumn,
              range: dec.range,
            });
            break;
          }
        }
      }
    }
  }
}
