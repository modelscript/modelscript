// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * SMT-Backed Formal Guard Verifier for SysML v2 State Machines.
 *
 * Parses SysML v2 `state` / `transition ... first S1 if <guard> then S2;` declarations,
 * encodes numeric guard inequalities into `NonlinearConstraint[]` + CNF clauses, and
 * verifies them via `@modelscript/runtime`'s `DpllTSolver`:
 *   1. Unsatisfiable / dead transition guards (`UNSAT` → `SYSML_UNREACHABLE_TRANSITION`).
 *   2. Nondeterministic overlapping guards leaving the same source state
 *      (`guard_A ∧ guard_B` is `DELTA_SAT` → `SYSML_OVERLAPPING_GUARDS`) with concrete
 *      witness values extracted from the SMT solution box.
 */

import type { DiagnosticTagName, LintRelatedLocation } from "@modelscript/dsl";
import { DpllTSolver, type SmtStatus } from "@modelscript/formal";
import { Interval, type ExprNode, type NonlinearConstraint } from "@modelscript/runtime";

// =============================================================================
// Public Types
// =============================================================================

export type SysmlGuardVerificationCode = "SYSML_UNREACHABLE_TRANSITION" | "SYSML_OVERLAPPING_GUARDS";

export interface ParsedSysmlTransition {
  name: string;
  stateMachine: string;
  sourceState: string;
  targetState: string;
  trigger?: string | undefined;
  guardText?: string | undefined;
  /** Extracted atomic nonlinear constraints for this transition's guard. */
  constraints: NonlinearConstraint[];
  line: number;
  column: number;
  endLine: number;
  endCol: number;
  startOffset: number;
  endOffset: number;
}

export interface SysmlGuardDiagnostic {
  code: SysmlGuardVerificationCode;
  rule: string;
  severity: "error" | "warning";
  message: string;
  stateMachine: string;
  sourceState: string;
  transitionName: string;
  otherTransitionName?: string | undefined;
  guardText?: string | undefined;
  otherGuardText?: string | undefined;
  /** Concrete variable assignment witnessing overlapping guards (when `DELTA_SAT`). */
  witness?: Record<string, number> | undefined;
  line: number;
  column: number;
  endLine: number;
  endCol: number;
  startOffset: number;
  endOffset: number;
  tags?: DiagnosticTagName[] | undefined;
  relatedInformation?: LintRelatedLocation[] | undefined;
}

export interface SysmlGuardVerificationOptions {
  /** Optional domain bounds per guard variable (defaults to `[-1e4, 1e4]`). */
  variableBounds?: Record<string, [number, number]> | undefined;
  /** Delta precision for `DpllTSolver` (default `1e-3`). */
  delta?: number | undefined;
  /** Maximum branch-and-bound subdivisions for `DpllTSolver` (default `256`). */
  maxSubdivisions?: number | undefined;
}

export interface SysmlGuardVerificationResult {
  /** `true` iff zero guard verification diagnostics were emitted. */
  verified: boolean;
  /** All declared state names discovered in the source. */
  states: string[];
  /** All parsed transitions with their encoded `NonlinearConstraint[]`. */
  transitions: ParsedSysmlTransition[];
  /** Verification diagnostics (`SYSML_UNREACHABLE_TRANSITION`, `SYSML_OVERLAPPING_GUARDS`). */
  diagnostics: SysmlGuardDiagnostic[];
}

// =============================================================================
// Guard Boolean AST & Recursive-Descent Parser
// =============================================================================

type GuardFormula =
  | { kind: "bool"; value: boolean }
  | { kind: "atom"; constraint: NonlinearConstraint }
  | { kind: "not"; child: GuardFormula }
  | { kind: "and"; left: GuardFormula; right: GuardFormula }
  | { kind: "or"; left: GuardFormula; right: GuardFormula };

interface GuardToken {
  kind: "num" | "ident" | "op" | "rel" | "and" | "or" | "not" | "lparen" | "rparen" | "comma" | "bool" | "eof";
  text: string;
}

function tokenizeGuard(input: string): GuardToken[] {
  const tokens: GuardToken[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Two-char operators
    const two = input.slice(i, i + 2);
    if (two === "<=" || two === ">=" || two === "==" || two === "!=") {
      tokens.push({ kind: "rel", text: two });
      i += 2;
      continue;
    }
    if (two === "&&") {
      tokens.push({ kind: "and", text: "&&" });
      i += 2;
      continue;
    }
    if (two === "||") {
      tokens.push({ kind: "or", text: "||" });
      i += 2;
      continue;
    }
    if (two === "**") {
      tokens.push({ kind: "op", text: "**" });
      i += 2;
      continue;
    }

    // Single-char tokens
    if (ch === "<" || ch === ">" || ch === "=") {
      tokens.push({ kind: "rel", text: ch === "=" ? "==" : ch });
      i++;
      continue;
    }
    if (ch === "!") {
      tokens.push({ kind: "not", text: "!" });
      i++;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "^") {
      tokens.push({ kind: "op", text: ch });
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen", text: "(" });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", text: ")" });
      i++;
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma", text: "," });
      i++;
      continue;
    }

    // Numbers (integers, decimals, scientific notation)
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < n && /[0-9]/.test(input[i + 1]!))) {
      const start = i;
      while (i < n && /[0-9.]/.test(input[i]!)) i++;
      if (i < n && (input[i] === "e" || input[i] === "E")) {
        i++;
        if (i < n && (input[i] === "+" || input[i] === "-")) i++;
        while (i < n && /[0-9]/.test(input[i]!)) i++;
      }
      tokens.push({ kind: "num", text: input.slice(start, i) });
      continue;
    }

    // Identifiers and keywords (supporting dotted paths like sensor.temp)
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_.]/.test(input[i]!)) i++;
      const word = input.slice(start, i);
      const lower = word.toLowerCase();
      if (lower === "and") {
        tokens.push({ kind: "and", text: word });
      } else if (lower === "or") {
        tokens.push({ kind: "or", text: word });
      } else if (lower === "not") {
        tokens.push({ kind: "not", text: word });
      } else if (lower === "true" || lower === "false") {
        tokens.push({ kind: "bool", text: lower });
      } else {
        tokens.push({ kind: "ident", text: word });
      }
      continue;
    }

    // Skip unrecognized punctuation (e.g. brackets)
    i++;
  }

  tokens.push({ kind: "eof", text: "" });
  return tokens;
}

class GuardParser {
  private pos = 0;

  constructor(private readonly tokens: GuardToken[]) {}

  private peek(): GuardToken {
    return this.tokens[this.pos] ?? { kind: "eof", text: "" };
  }

  private consume(): GuardToken {
    const tok = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos++;
    return tok;
  }

  public parse(): GuardFormula | null {
    if (this.peek().kind === "eof") return null;
    const result = this.parseOr();
    return result;
  }

  private parseOr(): GuardFormula | null {
    let left = this.parseAnd();
    if (!left) return null;
    while (this.peek().kind === "or") {
      this.consume();
      const right = this.parseAnd();
      if (!right) return null;
      left = { kind: "or", left, right };
    }
    return left;
  }

  private parseAnd(): GuardFormula | null {
    let left = this.parseNot();
    if (!left) return null;
    while (this.peek().kind === "and") {
      this.consume();
      const right = this.parseNot();
      if (!right) return null;
      left = { kind: "and", left, right };
    }
    return left;
  }

  private parseNot(): GuardFormula | null {
    if (this.peek().kind === "not") {
      this.consume();
      const child = this.parseNot();
      if (!child) return null;
      return { kind: "not", child };
    }
    return this.parsePrimaryBool();
  }

  private parsePrimaryBool(): GuardFormula | null {
    if (this.peek().kind === "bool") {
      const tok = this.consume();
      return { kind: "bool", value: tok.text === "true" };
    }

    if (this.peek().kind === "lparen") {
      const savedPos = this.pos;
      this.consume();
      const inner = this.parseOr();
      if (inner && this.peek().kind === "rparen") {
        this.consume();
        // Only commit as boolean parenthesized expr if not followed by arithmetic or relational op
        const nextKind = this.peek().kind;
        if (nextKind !== "op" && nextKind !== "rel") {
          return inner;
        }
      }
      // Backtrack and parse as arithmetic comparison starting with '('
      this.pos = savedPos;
    }

    return this.parseComparison();
  }

  private parseComparison(): GuardFormula | null {
    const lhs = this.parseAddSub();
    if (!lhs) return null;
    if (this.peek().kind !== "rel") {
      return null;
    }
    const rel = this.consume().text as NonlinearConstraint["rel"];
    const rhs = this.parseAddSub();
    if (!rhs) return null;

    const constraint = buildNonlinearConstraint(lhs, rel, rhs);
    return { kind: "atom", constraint };
  }

  private parseAddSub(): ExprNode | null {
    const first = this.parseMulDiv();
    if (!first) return null;
    let left: ExprNode = first;
    while (this.peek().kind === "op" && (this.peek().text === "+" || this.peek().text === "-")) {
      const op = this.consume().text;
      const right = this.parseMulDiv();
      if (!right) return null;
      left = { kind: op === "+" ? "add" : "sub", left, right };
    }
    return left;
  }

  private parseMulDiv(): ExprNode | null {
    const first = this.parseUnary();
    if (!first) return null;
    let left: ExprNode = first;
    while (this.peek().kind === "op" && (this.peek().text === "*" || this.peek().text === "/")) {
      const op = this.consume().text;
      const right = this.parseUnary();
      if (!right) return null;
      left = { kind: op === "*" ? "mul" : "div", left, right };
    }
    return left;
  }

  private parseUnary(): ExprNode | null {
    if (this.peek().kind === "op" && this.peek().text === "-") {
      this.consume();
      const child = this.parseUnary();
      if (!child) return null;
      if (child.kind === "const") return { kind: "const", value: -child.value };
      return { kind: "neg", child };
    }
    if (this.peek().kind === "op" && this.peek().text === "+") {
      this.consume();
      return this.parseUnary();
    }
    return this.parsePower();
  }

  private parsePower(): ExprNode | null {
    const base = this.parseAtomExpr();
    if (!base) return null;
    if (this.peek().kind === "op" && (this.peek().text === "^" || this.peek().text === "**")) {
      this.consume();
      const exp = this.parseUnary();
      if (!exp) return null;
      if (exp.kind === "const" && exp.value === 2) {
        return { kind: "sqr", child: base };
      }
      return { kind: "pow", left: base, right: exp };
    }
    return base;
  }

  private parseAtomExpr(): ExprNode | null {
    const tok = this.peek();
    if (tok.kind === "num") {
      this.consume();
      const value = Number(tok.text);
      if (!Number.isFinite(value)) return null;
      return { kind: "const", value };
    }
    if (tok.kind === "ident") {
      this.consume();
      if (this.peek().kind === "lparen") {
        this.consume();
        const args: ExprNode[] = [];
        if (this.peek().kind !== "rparen") {
          const first = this.parseAddSub();
          if (first) args.push(first);
          while (this.peek().kind === "comma") {
            this.consume();
            const arg = this.parseAddSub();
            if (arg) args.push(arg);
          }
        }
        if (this.peek().kind === "rparen") this.consume();
        const lower = tok.text.toLowerCase();
        if (lower === "sin" && args[0]) return { kind: "sin", child: args[0] };
        if (lower === "cos" && args[0]) return { kind: "cos", child: args[0] };
        if (lower === "sqrt" && args[0]) return { kind: "sqrt", child: args[0] };
        return { kind: "call", fn: tok.text, args };
      }
      return { kind: "var", name: tok.text };
    }
    if (tok.kind === "lparen") {
      this.consume();
      const inner = this.parseAddSub();
      if (this.peek().kind === "rparen") this.consume();
      return inner;
    }
    return null;
  }
}

function buildNonlinearConstraint(lhs: ExprNode, rel: NonlinearConstraint["rel"], rhs: ExprNode): NonlinearConstraint {
  if (rhs.kind === "const") {
    return { expr: lhs, rel, rhs: rhs.value };
  }
  if (lhs.kind === "const") {
    const flipped: Record<NonlinearConstraint["rel"], NonlinearConstraint["rel"]> = {
      "<": ">",
      "<=": ">=",
      ">": "<",
      ">=": "<=",
      "==": "==",
      "!=": "!=",
    };
    return { expr: rhs, rel: flipped[rel], rhs: lhs.value };
  }
  return {
    expr: { kind: "sub", left: lhs, right: rhs },
    rel,
    rhs: 0,
  };
}

export function parseGuardFormula(guardText: string): {
  formula: GuardFormula | null;
  constraints: NonlinearConstraint[];
} {
  const cleaned = guardText.trim().replace(/^\[/, "").replace(/\]$/, "").trim();
  if (!cleaned) return { formula: null, constraints: [] };
  const tokens = tokenizeGuard(cleaned);
  const parser = new GuardParser(tokens);
  const formula = parser.parse();
  const constraints: NonlinearConstraint[] = [];
  if (formula) {
    collectFormulaConstraints(formula, constraints);
  }
  return { formula, constraints };
}

function collectFormulaConstraints(formula: GuardFormula, out: NonlinearConstraint[]): void {
  switch (formula.kind) {
    case "atom":
      out.push(formula.constraint);
      break;
    case "not":
      collectFormulaConstraints(formula.child, out);
      break;
    case "and":
    case "or":
      collectFormulaConstraints(formula.left, out);
      collectFormulaConstraints(formula.right, out);
      break;
    case "bool":
      break;
  }
}

function collectExprVariables(expr: ExprNode, out: Set<string>): void {
  switch (expr.kind) {
    case "var":
      out.add(expr.name);
      break;
    case "const":
      break;
    case "neg":
    case "sqr":
    case "sqrt":
    case "sin":
    case "cos":
      collectExprVariables(expr.child, out);
      break;
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "pow":
      collectExprVariables(expr.left, out);
      collectExprVariables(expr.right, out);
      break;
    case "call":
      for (const a of expr.args) collectExprVariables(a, out);
      break;
  }
}

// =============================================================================
// CNF Encoding & DpllTSolver Execution
// =============================================================================

interface SmtFormulaEncoding {
  clauses: number[][];
  theoryLiterals: Map<number, NonlinearConstraint>;
  variables: Set<string>;
}

function encodeFormulaToCnf(formula: GuardFormula): SmtFormulaEncoding {
  const clauses: number[][] = [];
  const theoryLiterals = new Map<number, NonlinearConstraint>();
  const variables = new Set<string>();
  let nextLit = 1;

  const freshLit = (): number => nextLit++;

  const encode = (node: GuardFormula): number => {
    switch (node.kind) {
      case "bool": {
        const lit = freshLit();
        clauses.push([node.value ? lit : -lit]);
        return lit;
      }
      case "atom": {
        const lit = freshLit();
        theoryLiterals.set(lit, node.constraint);
        collectExprVariables(node.constraint.expr, variables);
        return lit;
      }
      case "not": {
        return -encode(node.child);
      }
      case "and": {
        const l = encode(node.left);
        const r = encode(node.right);
        const v = freshLit();
        // v <=> (l /\ r)
        clauses.push([-v, l]);
        clauses.push([-v, r]);
        clauses.push([v, -l, -r]);
        return v;
      }
      case "or": {
        const l = encode(node.left);
        const r = encode(node.right);
        const v = freshLit();
        // v <=> (l \/ r)
        clauses.push([-v, l, r]);
        clauses.push([v, -l]);
        clauses.push([v, -r]);
        return v;
      }
    }
  };

  const root = encode(formula);
  clauses.push([root]);

  return { clauses, theoryLiterals, variables };
}

function solveGuardFormula(
  formula: GuardFormula,
  options?: SysmlGuardVerificationOptions,
): { status: SmtStatus; witness?: Record<string, number> | undefined } {
  const { clauses, theoryLiterals, variables } = encodeFormulaToCnf(formula);

  const initialBox = new Map<string, Interval>();
  for (const v of variables) {
    const custom = options?.variableBounds?.[v];
    if (custom) {
      initialBox.set(v, new Interval(custom[0], custom[1]));
    } else {
      initialBox.set(v, new Interval(-1e4, 1e4));
    }
  }

  const solver = new DpllTSolver({
    clauses,
    theoryLiterals,
    initialBox,
    delta: options?.delta ?? 1e-3,
    maxSubdivisions: options?.maxSubdivisions ?? 256,
  });

  const result = solver.solve();
  if (result.status !== "DELTA_SAT") {
    return { status: result.status };
  }

  const witness: Record<string, number> = {};
  if (result.solutionBox) {
    for (const [varName, iv] of result.solutionBox.entries()) {
      const mid = (iv.lo + iv.hi) / 2;
      if (Number.isFinite(mid)) {
        witness[varName] = Number(mid.toFixed(6));
      }
    }
  }
  return { status: "DELTA_SAT", witness };
}

// =============================================================================
// SysML v2 State & Transition Parser
// =============================================================================

function stripCommentsPreservingOffsets(source: string): string {
  const chars = source.split("");
  const n = chars.length;
  let i = 0;
  while (i < n) {
    if (chars[i] === "/" && chars[i + 1] === "/") {
      while (i < n && chars[i] !== "\n") {
        chars[i] = " ";
        i++;
      }
    } else if (chars[i] === "/" && chars[i + 1] === "*") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i += 2;
      while (i < n && !(chars[i] === "*" && chars[i + 1] === "/")) {
        if (chars[i] !== "\n") chars[i] = " ";
        i++;
      }
      if (i + 1 < n) {
        chars[i] = " ";
        chars[i + 1] = " ";
        i += 2;
      }
    } else {
      i++;
    }
  }
  return chars.join("");
}

function offsetToLineCol(source: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lastNl = -1;
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source[i] === "\n") {
      line++;
      lastNl = i;
    }
  }
  return { line, column: offset - lastNl };
}

interface InternalTransition extends ParsedSysmlTransition {
  formula: GuardFormula | null;
}

function parseSysmlStateMachines(source: string): {
  states: string[];
  transitions: InternalTransition[];
} {
  const cleaned = stripCommentsPreservingOffsets(source);
  const states: string[] = [];
  const stateSet = new Set<string>();
  const transitions: InternalTransition[] = [];

  // Track enclosing state machine scope by brace depth
  const scopeStack: Array<{ name: string; depth: number }> = [];
  let braceDepth = 0;

  // Map each offset to its enclosing state machine name
  const scopeRanges: Array<{ start: number; end: number; name: string }> = [];
  const openScopes: Array<{ start: number; name: string; depth: number }> = [];

  const stateDeclRe = /\bstate\s+(?:def\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:[:>][^;{]*)?([;{])/g;
  const stateEvents = new Map<number, { name: string; opensBlock: boolean }>();
  for (const m of cleaned.matchAll(stateDeclRe)) {
    const name = m[1]!;
    const delim = m[2]!;
    if (!stateSet.has(name)) {
      stateSet.add(name);
      states.push(name);
    }
    if (delim === "{") {
      stateEvents.set(m.index! + m[0].length - 1, { name, opensBlock: true });
    }
  }

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    if (ch === "{") {
      braceDepth++;
      const ev = stateEvents.get(i);
      if (ev) {
        scopeStack.push({ name: ev.name, depth: braceDepth });
        openScopes.push({ start: i, name: ev.name, depth: braceDepth });
      }
    } else if (ch === "}") {
      while (openScopes.length > 0 && openScopes[openScopes.length - 1]!.depth === braceDepth) {
        const closed = openScopes.pop()!;
        scopeRanges.push({ start: closed.start, end: i, name: closed.name });
      }
      while (scopeStack.length > 0 && scopeStack[scopeStack.length - 1]!.depth === braceDepth) {
        scopeStack.pop();
      }
      braceDepth = Math.max(0, braceDepth - 1);
    }
  }

  const findEnclosingStateMachine = (offset: number): string => {
    let best: { start: number; end: number; name: string } | undefined;
    for (const r of scopeRanges) {
      if (offset >= r.start && offset <= r.end) {
        if (!best || r.end - r.start < best.end - best.start) {
          best = r;
        }
      }
    }
    return best?.name ?? "<root>";
  };

  // Match SysML v2 transitions:
  //   transition [name] first S1 [accept trig] [if guard] [do action] then S2 [;|{]
  //   first S1 [accept trig] [if guard] [do action] then S2 [;|{]
  const transitionRe =
    /(?:\btransition\s+(?:([A-Za-z_][A-Za-z0-9_]*)\s+)?)?\bfirst\s+([A-Za-z_][A-Za-z0-9_.]*)\s+([\s\S]*?)\bthen\s+([A-Za-z_][A-Za-z0-9_.]*)\s*(?:;|\{)/g;

  let anonCounter = 0;
  for (const m of cleaned.matchAll(transitionRe)) {
    const matchIndex = m.index ?? 0;
    const matchEnd = matchIndex + m[0].length;
    const explicitName = m[1];
    const sourceState = m[2]!;
    const middle = m[3] ?? "";
    const targetState = m[4]!;

    // Extract optional `accept <trigger>`, `if <guard>`, `do <action>` from middle clause
    let trigger: string | undefined;
    let guardText: string | undefined;

    const acceptMatch = /\baccept\s+([\s\S]*?)(?=\bif\b|\bdo\b|$)/.exec(middle);
    if (acceptMatch) {
      trigger = acceptMatch[1]!.trim();
    }

    const ifMatch = /\bif\s+([\s\S]*?)(?=\bdo\b|$)/.exec(middle);
    if (ifMatch) {
      guardText = ifMatch[1]!.trim();
    }

    const { line, column } = offsetToLineCol(source, matchIndex);
    const { line: endLine, column: endCol } = offsetToLineCol(source, matchEnd);
    const stateMachine = findEnclosingStateMachine(matchIndex);
    const name = explicitName ?? `${sourceState}_to_${targetState}_${++anonCounter}`;

    const parsed = guardText ? parseGuardFormula(guardText) : { formula: null, constraints: [] };

    transitions.push({
      name,
      stateMachine,
      sourceState,
      targetState,
      trigger,
      guardText,
      constraints: parsed.constraints,
      formula: parsed.formula,
      line,
      column,
      endLine,
      endCol,
      startOffset: matchIndex,
      endOffset: matchEnd,
    });
  }

  return { states, transitions };
}

function formatWitness(witness: Record<string, number> | undefined): string {
  if (!witness) return "";
  const entries = Object.entries(witness);
  if (entries.length === 0) return "";
  return entries.map(([k, v]) => `${k} = ${v}`).join(", ");
}

// =============================================================================
// Public Entry Point
// =============================================================================

/**
 * Verifies SysML v2 state-machine transition guards using `@modelscript/runtime`'s
 * `DpllTSolver`, detecting unsatisfiable/dead guards (`SYSML_UNREACHABLE_TRANSITION`)
 * and nondeterministic overlapping guards leaving the same source state
 * (`SYSML_OVERLAPPING_GUARDS`) with concrete witness values.
 */
export function verifySysmlStateMachineGuards(
  source: string,
  options?: SysmlGuardVerificationOptions,
): SysmlGuardVerificationResult {
  const { states, transitions } = parseSysmlStateMachines(source);
  const diagnostics: SysmlGuardDiagnostic[] = [];
  const deadTransitionIndices = new Set<number>();

  // 1. Check each transition guard for satisfiability (detect dead / unreachable transitions)
  for (let i = 0; i < transitions.length; i++) {
    const t = transitions[i]!;
    if (!t.formula) continue;

    const solved = solveGuardFormula(t.formula, options);
    if (solved.status === "UNSAT") {
      deadTransitionIndices.add(i);
      diagnostics.push({
        code: "SYSML_UNREACHABLE_TRANSITION",
        rule: "unreachable-transition",
        severity: "error",
        message:
          `Transition '${t.name}' (${t.sourceState} -> ${t.targetState}) has an unsatisfiable guard ` +
          `'${t.guardText ?? ""}' (UNSAT).`,
        stateMachine: t.stateMachine,
        sourceState: t.sourceState,
        transitionName: t.name,
        guardText: t.guardText,
        line: t.line,
        column: t.column,
        endLine: t.endLine,
        endCol: t.endCol,
        startOffset: t.startOffset,
        endOffset: t.endOffset,
        tags: ["unnecessary"],
      });
    }
  }

  // 2. Group live transitions by (stateMachine, sourceState) and check pairwise guard overlap
  const bySource = new Map<string, Array<{ index: number; trans: InternalTransition }>>();
  for (let i = 0; i < transitions.length; i++) {
    if (deadTransitionIndices.has(i)) continue;
    const t = transitions[i]!;
    const key = `${t.stateMachine}::${t.sourceState}`;
    let group = bySource.get(key);
    if (!group) {
      group = [];
      bySource.set(key, group);
    }
    group.push({ index: i, trans: t });
  }

  for (const group of bySource.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i]!.trans;
        const b = group[j]!.trans;

        // Transitions with distinct explicit triggers cannot fire simultaneously
        if (a.trigger && b.trigger && a.trigger !== b.trigger) {
          continue;
        }

        // Only check pairs where at least one transition has a parsed numeric guard
        if (!a.formula && !b.formula) continue;

        const conjunction: GuardFormula =
          a.formula && b.formula ? { kind: "and", left: a.formula, right: b.formula } : (a.formula ?? b.formula)!;

        const solved = solveGuardFormula(conjunction, options);
        if (solved.status === "DELTA_SAT") {
          const witnessStr = formatWitness(solved.witness);
          diagnostics.push({
            code: "SYSML_OVERLAPPING_GUARDS",
            rule: "overlapping-guards",
            severity: "error",
            message:
              `Nondeterministic overlapping guards from state '${a.sourceState}' between ` +
              `transition '${a.name}' (${a.guardText ?? "unguarded"}) and ` +
              `transition '${b.name}' (${b.guardText ?? "unguarded"})` +
              (witnessStr ? ` — concrete witness: { ${witnessStr} }.` : "."),
            stateMachine: a.stateMachine,
            sourceState: a.sourceState,
            transitionName: a.name,
            otherTransitionName: b.name,
            guardText: a.guardText,
            otherGuardText: b.guardText,
            witness: solved.witness,
            line: a.line,
            column: a.column,
            endLine: a.endLine,
            endCol: a.endCol,
            startOffset: a.startOffset,
            endOffset: a.endOffset,
            relatedInformation: [
              {
                message: `Conflicting transition '${b.name}' (${b.guardText ?? "unguarded"}) from state '${b.sourceState}'.`,
                startOffset: b.startOffset,
                endOffset: b.endOffset,
                line: b.line,
                col: b.column,
                endLine: b.endLine,
                endCol: b.endCol,
              },
            ],
          });
        }
      }
    }
  }

  const publicTransitions: ParsedSysmlTransition[] = transitions.map(({ formula: _formula, ...rest }) => rest);

  return {
    verified: diagnostics.length === 0,
    states,
    transitions: publicTransitions,
    diagnostics,
  };
}
