// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/sysml2 — Formal Boundary-Condition & 100% DO-178C MC/DC Test Suite Synthesizer.
 *
 * Synthesizes minimal, mathematically certified test suites from symbolic regions and compound guards:
 *   1. Nominal / Interior Tests: Chebyshev center / centroid test vectors per region.
 *   2. Boundary / Facet Tests: On-boundary and epsilon-offset test vectors along zero-crossings.
 *   3. 100% DO-178C MC/DC Test Pairs: Condition-outcome independence pairs `(x+, x-)` solved via
 *      `DpllTSolver` where atomic condition `c_i` flips, all other atomic conditions `c_{j!=i}`
 *      preserve their truth values, and the overall compound decision outcome flips.
 *   4. Multi-format Test Exporters: CTRF JSON, JUnit XML, and Modelica .mos experiment scripts.
 */

import {
  DpllTSolver,
  RegionDecomposer,
  type RegionBranchInput,
  type RegionDecompositionResult,
} from "@modelscript/formal";
import {
  CdclSatSolver,
  Interval,
  StmtKind,
  evaluateArenaRuntime,
  type DAEBuilder,
  type ExprNode,
  type NonlinearConstraint,
} from "@modelscript/runtime";
import { extractActivityGraphFromText } from "./activity-cfa.js";
import { toNonlinearConstraint } from "./decision-table-verifier.js";
import { evaluateSysML2Expression, formatSysML2Expr, parseSysML2Expression, type SysML2ExprAst } from "./evaluator.js";
import { tokenizeSysml, type SysML2Token } from "./flattener/cst-lowerer.js";
import { parseGuardConstraints } from "./state-machine-verifier.js";
import { SysML2DaeLowerer, type LoweredActionDae } from "./sysml2-dae-lowerer.js";

export interface SynthesizedTestCase {
  id: string;
  category: "nominal" | "boundary" | "mcdc";
  description: string;
  inputs: Record<string, number>;
  expectedRegionId: string;
  expectedOutcome?: string | number | ExprNode | undefined;
  boundaryCondition?: string | undefined;
  independentCondition?: string | undefined;
  pairedTestId?: string | undefined;
  decisionId?: string | undefined;
  status?: "passed" | "failed" | "pending" | undefined;
  executionError?: string | undefined;
}

export interface CoverageMetrics {
  regionsCovered: number;
  totalRegions: number;
  boundaryFacetsCovered: number;
  totalBoundaryFacets: number;
  mcdcPairsCount: number;
  isFullMcdcCovered: boolean;
  totalAtomicConditions?: number | undefined;
  coveredAtomicConditions?: number | undefined;
  unachievableMcdcConditions?: string[] | undefined;
}

export interface SynthesizedTestSuite {
  name: string;
  testCases: SynthesizedTestCase[];
  coverageMetrics: CoverageMetrics;
  summary: string;
}

export interface TestCaseExecutionResult {
  testId: string;
  category: "nominal" | "boundary" | "mcdc";
  passed: boolean;
  inputs: Record<string, number>;
  expectedOutcome?: string | number | ExprNode | undefined;
  actualOutcome?: number | undefined;
  actualBranch?: string | undefined;
  error?: string | undefined;
  durationMs: number;
}

export interface TestExecutionReport {
  suiteName: string;
  totalTests: number;
  passed: number;
  failed: number;
  coverageMetrics: CoverageMetrics;
  results: TestCaseExecutionResult[];
  totalDurationMs: number;
  summary: string;
}

export interface SynthesizerOptions {
  suiteName?: string | undefined;
  includeNominal?: boolean | undefined;
  includeBoundary?: boolean | undefined;
  includeMcdc?: boolean | undefined;
  targetModelName?: string | undefined;
  domainBounds?: Map<string, [number, number]> | undefined;
}

interface AtomicConditionInfo {
  index: number;
  text: string;
  ast: SysML2ExprAst;
  posConstraints: NonlinearConstraint[];
  negConstraints: NonlinearConstraint[];
  isPosDisjunction: boolean;
  isNegDisjunction: boolean;
  variables: string[];
  isBooleanVar: boolean;
}

type BoolTree =
  | { kind: "const"; value: boolean }
  | { kind: "atom"; idx: number }
  | { kind: "not"; child: BoolTree }
  | { kind: "and"; left: BoolTree; right: BoolTree }
  | { kind: "or"; left: BoolTree; right: BoolTree }
  | { kind: "xor"; left: BoolTree; right: BoolTree }
  | { kind: "implies"; left: BoolTree; right: BoolTree };

interface ExtractedDecision {
  id: string;
  guardText: string;
  trueOutcome: string | number;
  falseOutcome: string | number;
}

interface McdcDecisionSynthesis {
  testCases: SynthesizedTestCase[];
  pairsCount: number;
  totalAtoms: number;
  coveredAtoms: number;
  unachievable: string[];
}

function collectExprNodeVars(node: ExprNode, out: Set<string>): void {
  switch (node.kind) {
    case "var":
      out.add(node.name);
      break;
    case "const":
      break;
    case "neg":
    case "sqr":
    case "sqrt":
    case "sin":
    case "cos":
      collectExprNodeVars(node.child, out);
      break;
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "pow":
      collectExprNodeVars(node.left, out);
      collectExprNodeVars(node.right, out);
      break;
    case "call":
      for (const a of node.args) collectExprNodeVars(a, out);
      break;
  }
}

function maxAbsExprNodeConst(node: ExprNode): number {
  switch (node.kind) {
    case "const":
      return Number.isFinite(node.value) ? Math.abs(node.value) : 0;
    case "var":
      return 0;
    case "neg":
    case "sqr":
    case "sqrt":
    case "sin":
    case "cos":
      return maxAbsExprNodeConst(node.child);
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "pow":
      return Math.max(maxAbsExprNodeConst(node.left), maxAbsExprNodeConst(node.right));
    case "call": {
      let m = 0;
      for (const a of node.args) m = Math.max(m, maxAbsExprNodeConst(a));
      return m;
    }
  }
}

function sysmlAstToExprNode(ast: SysML2ExprAst): ExprNode | null {
  switch (ast.kind) {
    case "NumberLiteral":
      return { kind: "const", value: ast.value };
    case "BooleanLiteral":
      return { kind: "const", value: ast.value ? 1 : 0 };
    case "Identifier":
      return { kind: "var", name: ast.name };
    case "UnaryExpr": {
      const c = sysmlAstToExprNode(ast.operand);
      if (!c) return null;
      if (ast.op === "-") {
        return c.kind === "const" ? { kind: "const", value: -c.value } : { kind: "neg", child: c };
      }
      if (ast.op === "+") return c;
      return null;
    }
    case "BinaryExpr": {
      const l = sysmlAstToExprNode(ast.left);
      const r = sysmlAstToExprNode(ast.right);
      if (!l || !r) return null;
      switch (ast.op) {
        case "+":
          return { kind: "add", left: l, right: r };
        case "-":
          return { kind: "sub", left: l, right: r };
        case "*":
          return { kind: "mul", left: l, right: r };
        case "/":
          return { kind: "div", left: l, right: r };
        case "^":
          if (r.kind === "const" && r.value === 2) return { kind: "sqr", child: l };
          return { kind: "pow", left: l, right: r };
        default:
          return null;
      }
    }
    case "CallExpr": {
      const args: ExprNode[] = [];
      for (const a of ast.args) {
        const n = sysmlAstToExprNode(a);
        if (!n) return null;
        args.push(n);
      }
      const fn = ast.callee.toLowerCase();
      if (fn === "sin" && args[0]) return { kind: "sin", child: args[0] };
      if (fn === "cos" && args[0]) return { kind: "cos", child: args[0] };
      if (fn === "sqrt" && args[0]) return { kind: "sqrt", child: args[0] };
      if (fn === "sqr" && args[0]) return { kind: "sqr", child: args[0] };
      return { kind: "call", fn: ast.callee, args };
    }
    default:
      return null;
  }
}

function invertRel(op: "<=" | ">=" | "<" | ">" | "==" | "!="): "<=" | ">=" | "<" | ">" | "==" | "!=" {
  switch (op) {
    case "<":
      return ">";
    case "<=":
      return ">=";
    case ">":
      return "<";
    case ">=":
      return "<=";
    case "==":
      return "==";
    case "!=":
      return "!=";
  }
}

function negateRelConstraint(c: NonlinearConstraint): { constraints: NonlinearConstraint[]; isDisjunction: boolean } {
  switch (c.rel) {
    case "<=":
      return { constraints: [{ expr: c.expr, rel: ">", rhs: c.rhs }], isDisjunction: false };
    case "<":
      return { constraints: [{ expr: c.expr, rel: ">=", rhs: c.rhs }], isDisjunction: false };
    case ">=":
      return { constraints: [{ expr: c.expr, rel: "<", rhs: c.rhs }], isDisjunction: false };
    case ">":
      return { constraints: [{ expr: c.expr, rel: "<=", rhs: c.rhs }], isDisjunction: false };
    case "!=":
      return { constraints: [{ expr: c.expr, rel: "==", rhs: c.rhs }], isDisjunction: false };
    case "==":
      return {
        constraints: [
          { expr: c.expr, rel: "<", rhs: c.rhs },
          { expr: c.expr, rel: ">", rhs: c.rhs },
        ],
        isDisjunction: true,
      };
  }
}

function decomposeDecisionAst(ast: SysML2ExprAst): { tree: BoolTree; atoms: AtomicConditionInfo[] } {
  const atoms: AtomicConditionInfo[] = [];

  const convert = (node: SysML2ExprAst): BoolTree => {
    if (node.kind === "BooleanLiteral") {
      return { kind: "const", value: node.value };
    }
    if (node.kind === "UnaryExpr" && node.op === "not") {
      return { kind: "not", child: convert(node.operand) };
    }
    if (node.kind === "BinaryExpr") {
      if (node.op === "and") {
        return { kind: "and", left: convert(node.left), right: convert(node.right) };
      }
      if (node.op === "or") {
        return { kind: "or", left: convert(node.left), right: convert(node.right) };
      }
      if (node.op === "xor") {
        return { kind: "xor", left: convert(node.left), right: convert(node.right) };
      }
      if (node.op === "implies") {
        return { kind: "implies", left: convert(node.left), right: convert(node.right) };
      }
      if (
        node.op === "<=" ||
        node.op === ">=" ||
        node.op === "<" ||
        node.op === ">" ||
        node.op === "==" ||
        node.op === "!="
      ) {
        const lNode = sysmlAstToExprNode(node.left);
        const rNode = sysmlAstToExprNode(node.right);
        let baseNl: NonlinearConstraint | undefined;
        if (lNode && rNode) {
          if (rNode.kind === "const") {
            baseNl = { expr: lNode, rel: node.op, rhs: rNode.value };
          } else if (lNode.kind === "const") {
            baseNl = { expr: rNode, rel: invertRel(node.op), rhs: lNode.value };
          } else {
            baseNl = { expr: { kind: "sub", left: lNode, right: rNode }, rel: node.op, rhs: 0 };
          }
        }
        if (!baseNl) {
          const fallback = parseGuardConstraints(formatSysML2Expr(node))[0];
          if (fallback) baseNl = toNonlinearConstraint(fallback);
        }
        if (baseNl) {
          let posConstraints: NonlinearConstraint[];
          let isPosDisjunction = false;
          let negConstraints: NonlinearConstraint[];
          let isNegDisjunction = false;
          if (baseNl.rel === "!=") {
            posConstraints = [
              { expr: baseNl.expr, rel: "<", rhs: baseNl.rhs },
              { expr: baseNl.expr, rel: ">", rhs: baseNl.rhs },
            ];
            isPosDisjunction = true;
            negConstraints = [{ expr: baseNl.expr, rel: "==", rhs: baseNl.rhs }];
          } else {
            posConstraints = [baseNl];
            const neg = negateRelConstraint(baseNl);
            negConstraints = neg.constraints;
            isNegDisjunction = neg.isDisjunction;
          }
          const vars = new Set<string>();
          collectExprNodeVars(baseNl.expr, vars);
          const idx = atoms.length;
          atoms.push({
            index: idx,
            text: formatSysML2Expr(node),
            ast: node,
            posConstraints,
            negConstraints,
            isPosDisjunction,
            isNegDisjunction,
            variables: Array.from(vars),
            isBooleanVar: false,
          });
          return { kind: "atom", idx };
        }
      }
    }
    if (node.kind === "Identifier") {
      const varExpr: ExprNode = { kind: "var", name: node.name };
      const idx = atoms.length;
      atoms.push({
        index: idx,
        text: node.name,
        ast: node,
        posConstraints: [{ expr: varExpr, rel: "==", rhs: 1 }],
        negConstraints: [{ expr: varExpr, rel: "==", rhs: 0 }],
        isPosDisjunction: false,
        isNegDisjunction: false,
        variables: [node.name],
        isBooleanVar: true,
      });
      return { kind: "atom", idx };
    }
    if (node.kind === "ConditionalExpr") {
      const c = convert(node.condition);
      const t = convert(node.thenExpr);
      const e = convert(node.elseExpr);
      return {
        kind: "or",
        left: { kind: "and", left: c, right: t },
        right: { kind: "and", left: { kind: "not", child: c }, right: e },
      };
    }
    return { kind: "const", value: true };
  };

  return { tree: convert(ast), atoms };
}

function evalBoolTree(tree: BoolTree, truthValues: readonly boolean[]): boolean {
  switch (tree.kind) {
    case "const":
      return tree.value;
    case "atom":
      return truthValues[tree.idx] ?? false;
    case "not":
      return !evalBoolTree(tree.child, truthValues);
    case "and":
      return evalBoolTree(tree.left, truthValues) && evalBoolTree(tree.right, truthValues);
    case "or":
      return evalBoolTree(tree.left, truthValues) || evalBoolTree(tree.right, truthValues);
    case "xor":
      return evalBoolTree(tree.left, truthValues) !== evalBoolTree(tree.right, truthValues);
    case "implies":
      return !evalBoolTree(tree.left, truthValues) || evalBoolTree(tree.right, truthValues);
  }
}

function evalAtomAtPoint(atom: AtomicConditionInfo, point: Record<string, number>): boolean {
  const val = evaluateSysML2Expression(atom.ast, point);
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return Number.isFinite(val) && val !== 0;
  return Boolean(val);
}

function tightenConstraintForInterior(c: NonlinearConstraint, eps: number): NonlinearConstraint {
  if (eps <= 0) return c;
  if (c.rel === ">") return { expr: c.expr, rel: ">=", rhs: c.rhs + eps };
  if (c.rel === "<") return { expr: c.expr, rel: "<=", rhs: c.rhs - eps };
  return c;
}

function solveAtomsWithDpllT(
  atoms: readonly AtomicConditionInfo[],
  truthValues: readonly boolean[],
  domainBounds?: Map<string, [number, number]>,
  pinnedValues?: Record<string, number>,
): Record<string, number> | null {
  const allVars = new Set<string>();
  const boolVars = new Set<string>();
  let maxConst = 0;

  for (const atom of atoms) {
    for (const v of atom.variables) {
      allVars.add(v);
      if (atom.isBooleanVar) boolVars.add(v);
    }
    for (const c of [...atom.posConstraints, ...atom.negConstraints]) {
      maxConst = Math.max(maxConst, maxAbsExprNodeConst(c.expr), Number.isFinite(c.rhs) ? Math.abs(c.rhs) : 0);
    }
  }

  const defaultHalf = Math.max(1000, maxConst * 2 + 100);
  const buildBox = (): Map<string, Interval> => {
    const box = new Map<string, Interval>();
    for (const v of allVars) {
      if (pinnedValues && pinnedValues[v] !== undefined) {
        const pv = pinnedValues[v]!;
        box.set(v, new Interval(pv, pv));
        continue;
      }
      const explicit = domainBounds?.get(v);
      if (explicit) {
        box.set(v, new Interval(explicit[0], explicit[1]));
      } else if (boolVars.has(v)) {
        box.set(v, new Interval(0, 1));
      } else {
        box.set(v, new Interval(-defaultHalf, defaultHalf));
      }
    }
    return box;
  };

  for (const eps of [1e-2, 1e-5, 0]) {
    const theoryLiterals = new Map<number, NonlinearConstraint>();
    const clauses: number[][] = [];
    let nextLit = 1;

    for (let j = 0; j < atoms.length; j++) {
      const atom = atoms[j]!;
      const desired = truthValues[j]!;
      const rawConstraints = desired ? atom.posConstraints : atom.negConstraints;
      const isDisj = desired ? atom.isPosDisjunction : atom.isNegDisjunction;
      if (rawConstraints.length === 0) continue;

      if (isDisj) {
        const disjClause: number[] = [];
        for (const c of rawConstraints) {
          const lit = nextLit++;
          theoryLiterals.set(lit, tightenConstraintForInterior(c, eps));
          disjClause.push(lit);
        }
        clauses.push(disjClause);
      } else {
        for (const c of rawConstraints) {
          const lit = nextLit++;
          theoryLiterals.set(lit, tightenConstraintForInterior(c, eps));
          clauses.push([lit]);
        }
      }
    }

    const initialBox = buildBox();
    const solver = new DpllTSolver({
      clauses,
      theoryLiterals,
      initialBox,
      delta: 1e-4,
      maxSubdivisions: 400,
    });
    const res = solver.solve(initialBox);
    if (res.status === "UNSAT" || !res.solutionBox) continue;

    const point: Record<string, number> = {};
    for (const [k, inv] of res.solutionBox.entries()) {
      point[k] = inv.lo === inv.hi ? inv.lo : inv.mid;
    }

    // Certify exact satisfaction on the concrete point
    let allOk = true;
    for (let j = 0; j < atoms.length; j++) {
      if (evalAtomAtPoint(atoms[j]!, point) !== truthValues[j]!) {
        allOk = false;
        break;
      }
    }
    if (allOk) return point;
  }

  return null;
}

function findBooleanCandidatesForCondition(
  tree: BoolTree,
  atomCount: number,
  targetIdx: number,
  maxCandidates = 512,
): boolean[][] {
  const candidates: boolean[][] = [];
  if (atomCount <= 12) {
    const totalMasks = 1 << (atomCount - 1);
    for (let mask = 0; mask < totalMasks && candidates.length < maxCandidates; mask++) {
      const tVec = new Array<boolean>(atomCount);
      const fVec = new Array<boolean>(atomCount);
      let bit = 0;
      for (let j = 0; j < atomCount; j++) {
        if (j === targetIdx) {
          tVec[j] = true;
          fVec[j] = false;
        } else {
          const val = ((mask >> bit) & 1) === 1;
          tVec[j] = val;
          fVec[j] = val;
          bit++;
        }
      }
      if (evalBoolTree(tree, tVec) !== evalBoolTree(tree, fVec)) {
        candidates.push(tVec);
      }
    }
    return candidates;
  }

  // Large guard fallback: use CdclSatSolver over BoolTree XOR to enumerate independent boolean assignments
  const sat = new CdclSatSolver();
  let nextVar = atomCount + 1;

  const encodeTree = (node: BoolTree, forceTargetVal: boolean): number => {
    switch (node.kind) {
      case "const": {
        const v = nextVar++;
        sat.addClause([node.value ? v : -v]);
        return v;
      }
      case "atom": {
        if (node.idx === targetIdx) {
          const v = nextVar++;
          sat.addClause([forceTargetVal ? v : -v]);
          return v;
        }
        return node.idx + 1;
      }
      case "not": {
        const c = encodeTree(node.child, forceTargetVal);
        const v = nextVar++;
        sat.addClause([-v, -c]);
        sat.addClause([v, c]);
        return v;
      }
      case "and": {
        const l = encodeTree(node.left, forceTargetVal);
        const r = encodeTree(node.right, forceTargetVal);
        const v = nextVar++;
        sat.addClause([-v, l]);
        sat.addClause([-v, r]);
        sat.addClause([v, -l, -r]);
        return v;
      }
      case "or": {
        const l = encodeTree(node.left, forceTargetVal);
        const r = encodeTree(node.right, forceTargetVal);
        const v = nextVar++;
        sat.addClause([v, -l]);
        sat.addClause([v, -r]);
        sat.addClause([-v, l, r]);
        return v;
      }
      case "xor": {
        const l = encodeTree(node.left, forceTargetVal);
        const r = encodeTree(node.right, forceTargetVal);
        const v = nextVar++;
        sat.addClause([-v, -l, -r]);
        sat.addClause([-v, l, r]);
        sat.addClause([v, -l, r]);
        sat.addClause([v, l, -r]);
        return v;
      }
      case "implies": {
        const l = encodeTree(node.left, forceTargetVal);
        const r = encodeTree(node.right, forceTargetVal);
        const v = nextVar++;
        sat.addClause([v, l]);
        sat.addClause([v, -r]);
        sat.addClause([-v, -l, r]);
        return v;
      }
    }
  };

  const outT = encodeTree(tree, true);
  const outF = encodeTree(tree, false);
  // Assert outT != outF
  sat.addClause([outT, outF]);
  sat.addClause([-outT, -outF]);

  for (let k = 0; k < maxCandidates; k++) {
    const res = sat.solve();
    if (res.status !== "SAT" || !res.model) break;
    const tVec = new Array<boolean>(atomCount);
    const blockClause: number[] = [];
    for (let j = 0; j < atomCount; j++) {
      if (j === targetIdx) {
        tVec[j] = true;
      } else {
        const val = res.model.get(j + 1) ?? false;
        tVec[j] = val;
        blockClause.push(val ? -(j + 1) : j + 1);
      }
    }
    candidates.push(tVec);
    if (blockClause.length === 0 || !sat.addClause(blockClause)) break;
  }

  return candidates;
}

function synthesizeMcdcForDecisionGuard(
  decisionId: string,
  guardText: string,
  trueOutcome: string | number,
  falseOutcome: string | number,
  domainBounds?: Map<string, [number, number]>,
): McdcDecisionSynthesis {
  const ast = parseSysML2Expression(guardText);
  const { tree, atoms } = decomposeDecisionAst(ast);
  if (atoms.length === 0) {
    return { testCases: [], pairsCount: 0, totalAtoms: 0, coveredAtoms: 0, unachievable: [] };
  }

  const testCases: SynthesizedTestCase[] = [];
  const unachievable: string[] = [];
  let pairsCount = 0;
  let coveredAtoms = 0;

  for (let i = 0; i < atoms.length; i++) {
    const atom = atoms[i]!;
    const boolCandidates = findBooleanCandidatesForCondition(tree, atoms.length, i);
    let foundPair: {
      xPlus: Record<string, number>;
      xMinus: Record<string, number>;
      dPlus: boolean;
      dMinus: boolean;
    } | null = null;

    for (const tVec of boolCandidates) {
      const fVec = [...tVec];
      fVec[i] = false;

      const xPlus = solveAtomsWithDpllT(atoms, tVec, domainBounds);
      if (!xPlus) continue;

      // Prefer holding unrelated variables numerically identical where feasible
      const unrelatedPins: Record<string, number> = {};
      const targetVarSet = new Set(atom.variables);
      for (const [k, v] of Object.entries(xPlus)) {
        if (!targetVarSet.has(k)) unrelatedPins[k] = v;
      }

      let xMinus = solveAtomsWithDpllT(atoms, fVec, domainBounds, unrelatedPins);
      if (!xMinus) {
        xMinus = solveAtomsWithDpllT(atoms, fVec, domainBounds);
      }
      if (!xMinus) continue;

      // Double-check DO-178C MC/DC independence invariants on concrete vectors
      const evalT = atoms.map((a) => evalAtomAtPoint(a, xPlus));
      const evalF = atoms.map((a) => evalAtomAtPoint(a, xMinus));
      if (evalT[i] !== true || evalF[i] !== false) continue;

      let othersIdentical = true;
      for (let j = 0; j < atoms.length; j++) {
        if (j !== i && evalT[j] !== evalF[j]) {
          othersIdentical = false;
          break;
        }
      }
      if (!othersIdentical) continue;

      const dPlus = evalBoolTree(tree, evalT);
      const dMinus = evalBoolTree(tree, evalF);
      if (dPlus === dMinus) continue;

      foundPair = { xPlus, xMinus, dPlus, dMinus };
      break;
    }

    if (!foundPair) {
      unachievable.push(`${decisionId}: ${atom.text}`);
      continue;
    }

    coveredAtoms++;
    pairsCount++;

    const slug = `${decisionId}_c${i + 1}`;
    const testTId = `test_mcdc_${slug}_T`;
    const testFId = `test_mcdc_${slug}_F`;

    const outcomeT = foundPair.dPlus ? trueOutcome : falseOutcome;
    const outcomeF = foundPair.dMinus ? trueOutcome : falseOutcome;

    testCases.push({
      id: testTId,
      category: "mcdc",
      description: `MC/DC test (${decisionId}): [${atom.text}] = TRUE drives decision -> ${foundPair.dPlus ? "TRUE" : "FALSE"} (outcome: ${outcomeT})`,
      inputs: foundPair.xPlus,
      expectedRegionId: `${decisionId}_${foundPair.dPlus ? "true" : "false"}`,
      expectedOutcome: outcomeT,
      independentCondition: atom.text,
      pairedTestId: testFId,
      decisionId,
    });

    testCases.push({
      id: testFId,
      category: "mcdc",
      description: `MC/DC test (${decisionId}): [${atom.text}] = FALSE toggles decision -> ${foundPair.dMinus ? "TRUE" : "FALSE"} (outcome: ${outcomeF})`,
      inputs: foundPair.xMinus,
      expectedRegionId: `${decisionId}_${foundPair.dMinus ? "true" : "false"}`,
      expectedOutcome: outcomeF,
      independentCondition: atom.text,
      pairedTestId: testTId,
      decisionId,
    });
  }

  return {
    testCases,
    pairsCount,
    totalAtoms: atoms.length,
    coveredAtoms,
    unachievable,
  };
}

function astToDnfConstraintLists(guardText: string): NonlinearConstraint[][] {
  const ast = parseSysML2Expression(guardText);
  const { tree, atoms } = decomposeDecisionAst(ast);
  if (atoms.length === 0) return [];

  const toDnf = (node: BoolTree): Array<Array<{ idx: number; val: boolean }>> => {
    switch (node.kind) {
      case "const":
        return node.value ? [[]] : [];
      case "atom":
        return [[{ idx: node.idx, val: true }]];
      case "not":
        return toNegDnf(node.child);
      case "and": {
        const l = toDnf(node.left);
        const r = toDnf(node.right);
        const out: Array<Array<{ idx: number; val: boolean }>> = [];
        for (const cl of l) {
          for (const cr of r) {
            if (out.length < 64) out.push([...cl, ...cr]);
          }
        }
        return out;
      }
      case "or":
        return [...toDnf(node.left), ...toDnf(node.right)].slice(0, 64);
      case "xor":
        return [
          ...toDnf({ kind: "and", left: node.left, right: { kind: "not", child: node.right } }),
          ...toDnf({ kind: "and", left: { kind: "not", child: node.left }, right: node.right }),
        ].slice(0, 64);
      case "implies":
        return [...toNegDnf(node.left), ...toDnf(node.right)].slice(0, 64);
    }
  };

  const toNegDnf = (node: BoolTree): Array<Array<{ idx: number; val: boolean }>> => {
    switch (node.kind) {
      case "const":
        return !node.value ? [[]] : [];
      case "atom":
        return [[{ idx: node.idx, val: false }]];
      case "not":
        return toDnf(node.child);
      case "and":
        return [...toNegDnf(node.left), ...toNegDnf(node.right)].slice(0, 64);
      case "or":
        return toDnf({
          kind: "and",
          left: { kind: "not", child: node.left },
          right: { kind: "not", child: node.right },
        });
      case "xor":
        return toDnf({
          kind: "or",
          left: { kind: "and", left: node.left, right: node.right },
          right: { kind: "and", left: { kind: "not", child: node.left }, right: { kind: "not", child: node.right } },
        });
      case "implies":
        return toDnf({ kind: "and", left: node.left, right: { kind: "not", child: node.right } });
    }
  };

  const cubes = toDnf(tree);
  const result: NonlinearConstraint[][] = [];
  for (const cube of cubes) {
    const nlList: NonlinearConstraint[] = [];
    for (const lit of cube) {
      const atom = atoms[lit.idx]!;
      const cs = lit.val ? atom.posConstraints : atom.negConstraints;
      const isDisj = lit.val ? atom.isPosDisjunction : atom.isNegDisjunction;
      if (isDisj && cs.length > 0) {
        nlList.push(cs[0]!);
      } else {
        nlList.push(...cs);
      }
    }
    result.push(nlList);
  }
  return result;
}

function extractConstBranchOutcome(tokens: SysML2Token[], fallbackLabel: string): string | number {
  for (let i = 0; i + 2 < tokens.length; i++) {
    const tk = tokens[i]!;
    if ((tk.val === ":=" || tk.val === "=") && tokens[i + 1]?.type === "num") {
      const n = Number(tokens[i + 1]!.val);
      if (Number.isFinite(n) && tokens[i + 2]?.type === "semi") return n;
    }
    if (
      (tk.val === ":=" || tk.val === "=") &&
      tokens[i + 1]?.val === "-" &&
      tokens[i + 2]?.type === "num" &&
      tokens[i + 3]?.type === "semi"
    ) {
      const n = -Number(tokens[i + 2]!.val);
      if (Number.isFinite(n)) return n;
    }
  }
  return fallbackLabel;
}

function extractImperativeIfDecisions(sysmlSource: string): {
  decisions: ExtractedDecision[];
  branches: RegionBranchInput[];
} {
  const tokens = tokenizeSysml(sysmlSource);
  const decisions: ExtractedDecision[] = [];
  const branches: RegionBranchInput[] = [];
  let ifCounter = 0;

  const findBlockEnd = (openBracePos: number): number => {
    let depth = 1;
    let p = openBracePos + 1;
    while (p < tokens.length && depth > 0) {
      if (tokens[p]!.type === "paren" && tokens[p]!.val === "{") depth++;
      else if (tokens[p]!.type === "paren" && tokens[p]!.val === "}") depth--;
      p++;
    }
    return p;
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (!(t.type === "kw" && t.val === "if")) continue;
    // Skip `if` inside `first X if ... then Y;` decision transitions (handled by ActivityGraph)
    if (i > 0 && tokens[i - 1]!.type === "ident") continue;

    let pos = i + 1;
    const condStart = pos;
    let pDepth = 0;
    while (pos < tokens.length) {
      const cur = tokens[pos]!;
      if (cur.type === "paren" && cur.val === "(") pDepth++;
      else if (cur.type === "paren" && cur.val === ")") pDepth = Math.max(0, pDepth - 1);
      else if (pDepth === 0 && ((cur.type === "paren" && cur.val === "{") || cur.val === "then")) break;
      if (pDepth === 0 && cur.type === "semi") break;
      pos++;
    }
    if (pos >= tokens.length || tokens[pos]!.val !== "{") continue;

    const condTokens = tokens.slice(condStart, pos);
    const condText = condTokens
      .map((tk) => tk.val)
      .join(" ")
      .trim();
    if (!condText) continue;

    const thenEnd = findBlockEnd(pos);
    const thenTokens = tokens.slice(pos + 1, Math.max(pos + 1, thenEnd - 1));
    const trueOutcome = extractConstBranchOutcome(thenTokens, "then");

    let falseOutcome: string | number = "else";
    let cursor = thenEnd;
    while (cursor < tokens.length && tokens[cursor]!.type === "kw" && tokens[cursor]!.val === "else") {
      cursor++;
      if (cursor < tokens.length && tokens[cursor]!.type === "kw" && tokens[cursor]!.val === "if") {
        // else if chain will be picked up by outer loop or treated as non-then branch
        break;
      }
      if (cursor < tokens.length && tokens[cursor]!.type === "paren" && tokens[cursor]!.val === "{") {
        const elseEnd = findBlockEnd(cursor);
        const elseTokens = tokens.slice(cursor + 1, Math.max(cursor + 1, elseEnd - 1));
        falseOutcome = extractConstBranchOutcome(elseTokens, "else");
        break;
      }
    }

    ifCounter++;
    const decId = `if_${ifCounter}`;
    decisions.push({
      id: decId,
      guardText: condText,
      trueOutcome,
      falseOutcome,
    });

    const trueCubes = astToDnfConstraintLists(condText);
    for (let cIdx = 0; cIdx < trueCubes.length; cIdx++) {
      branches.push({
        id: `${decId}_then${trueCubes.length > 1 ? `_${cIdx + 1}` : ""}`,
        constraints: trueCubes[cIdx]!,
        terminalValue: trueOutcome,
      });
    }
    const falseCubes = astToDnfConstraintLists(`not (${condText})`);
    for (let cIdx = 0; cIdx < falseCubes.length; cIdx++) {
      branches.push({
        id: `${decId}_else${falseCubes.length > 1 ? `_${cIdx + 1}` : ""}`,
        constraints: falseCubes[cIdx]!,
        terminalValue: falseOutcome,
      });
    }
  }

  return { decisions, branches };
}

function countStmtSlots(arena: DAEBuilder, startIdx: number, logicalCount: number): number {
  let slots = 0;
  let idx = startIdx;
  for (let c = 0; c < logicalCount && idx < arena.stmtCount; c++) {
    const kind = arena.getStmtKind(idx);
    if (kind === StmtKind.If) {
      const thenCount = arena.getStmtLeft(idx);
      const branchCount = arena.getStmtRight(idx);
      const thenSlots = countStmtSlots(arena, idx + 1, thenCount);
      let total = 1 + thenSlots;
      let cur = idx + 1 + thenSlots;
      for (let b = 0; b < branchCount && cur < arena.stmtCount; b++) {
        const bCount = arena.getStmtLeft(cur);
        const bSlots = countStmtSlots(arena, cur + 1, bCount);
        total += 1 + bSlots;
        cur += 1 + bSlots;
      }
      slots += total;
      idx += total;
    } else if (kind === StmtKind.While || kind === StmtKind.Block) {
      const innerCount = arena.getStmtLeft(idx);
      const innerSlots = countStmtSlots(arena, idx + 1, innerCount);
      slots += 1 + innerSlots;
      idx += 1 + innerSlots;
    } else if (kind === StmtKind.For) {
      const innerCount = arena.getStmtRight(idx);
      const innerSlots = countStmtSlots(arena, idx + 1, innerCount);
      slots += 1 + innerSlots;
      idx += 1 + innerSlots;
    } else {
      slots += 1;
      idx += 1;
    }
  }
  return slots;
}

function traceActionBranchPath(lowered: LoweredActionDae, inputValues: Record<string, number>): number[] {
  const { arena, startStmtIdx, stmtCount } = lowered;
  const envSize = Math.max(256, arena.interner.size + 32);
  const denseEnv = new Float64Array(envSize);
  for (const [k, v] of Object.entries(inputValues)) {
    denseEnv[arena.interner.intern(k)] = v;
  }

  const branchPath: number[] = [];

  const traceRange = (fromIdx: number, countSlots: number): void => {
    let i = fromIdx;
    const endIdx = fromIdx + countSlots;
    while (i < endIdx && i < arena.stmtCount) {
      const kind = arena.getStmtKind(i);
      const data1 = arena.getStmtData1(i);
      const left = arena.getStmtLeft(i);
      const right = arena.getStmtRight(i);

      if (kind === StmtKind.Assignment) {
        if (arena.getExprKind(data1) !== undefined) {
          const val = evaluateArenaRuntime(arena, left, denseEnv);
          const nameId = arena.getExprData1(data1);
          denseEnv[nameId] = val;
        }
        i++;
      } else if (kind === StmtKind.If) {
        const thenSlots = countStmtSlots(arena, i + 1, left);
        let cur = i + 1 + thenSlots;
        const condVal = evaluateArenaRuntime(arena, data1, denseEnv);
        let takenIdx = -1;
        if (condVal !== 0) {
          takenIdx = 0;
          branchPath.push(0);
          traceRange(i + 1, thenSlots);
        }
        for (let b = 0; b < right && cur < arena.stmtCount; b++) {
          const bCond = arena.getStmtData1(cur);
          const bCount = arena.getStmtLeft(cur);
          const bSlots = countStmtSlots(arena, cur + 1, bCount);
          if (takenIdx === -1) {
            if (bCond === -1 || evaluateArenaRuntime(arena, bCond, denseEnv) !== 0) {
              takenIdx = b + 1;
              branchPath.push(b + 1);
              traceRange(cur + 1, bSlots);
            }
          }
          cur += 1 + bSlots;
        }
        if (takenIdx === -1) {
          branchPath.push(-1);
        }
        i = cur;
      } else if (kind === StmtKind.While || kind === StmtKind.Block) {
        const innerSlots = countStmtSlots(arena, i + 1, left);
        i += 1 + innerSlots;
      } else if (kind === StmtKind.For) {
        const innerSlots = countStmtSlots(arena, i + 1, right);
        i += 1 + innerSlots;
      } else {
        i++;
      }
    }
  };

  traceRange(startStmtIdx, stmtCount);
  return branchPath;
}

function parseExplicitBranchIndex(label: string): number | null {
  const norm = label.trim().toLowerCase();
  if (norm === "then" || norm === "true" || norm === "then_branch") return 0;
  if (norm === "else" || norm === "false" || norm === "else_branch") return 1;
  const idxMatch = /(?:^|_)(?:branch|case|arm)_(\d+)$/.exec(norm);
  if (idxMatch) {
    const n = parseInt(idxMatch[1]!, 10);
    if (n >= 1) return n - 1;
  }
  return null;
}

export class BoundaryTestSynthesizer {
  /**
   * Synthesizes a formal test suite directly from SysML v2 source text.
   * Extracts decision tables, `decide` nodes, and imperative `if`/`else` guards, decomposes them
   * into symbolic regions, and generates nominal, boundary, and DO-178C MC/DC independence pairs.
   */
  public static synthesizeFromSysml(sysmlSource: string, options: SynthesizerOptions = {}): SynthesizedTestSuite {
    const graph = extractActivityGraphFromText(sysmlSource);
    const decideNodes = graph.nodes.filter((n) => n.kind === "decide");

    const decisions: ExtractedDecision[] = [];
    const branches: RegionBranchInput[] = [];

    for (const d of decideNodes) {
      const outgoing = graph.flows.filter((f) => f.source === d.name);
      const elseFlow = outgoing.find((f) => {
        const g = f.guard?.trim().toLowerCase() ?? "";
        return g === "else" || g === "default" || g === "";
      });
      const guardedFlows = outgoing.filter((f) => {
        const g = f.guard?.trim().toLowerCase() ?? "";
        return g !== "" && g !== "else" && g !== "default" && g !== "true";
      });

      for (let i = 0; i < outgoing.length; i++) {
        const f = outgoing[i]!;
        const guard = f.guard || "true";
        const gLower = guard.trim().toLowerCase();

        if (gLower === "else" || gLower === "default") {
          const fallbackExpr =
            guardedFlows.length > 0 ? `not (${guardedFlows.map((gf) => `(${gf.guard})`).join(" or ")})` : "true";
          const cubes = astToDnfConstraintLists(fallbackExpr);
          for (let cIdx = 0; cIdx < Math.max(1, cubes.length); cIdx++) {
            branches.push({
              id: `${d.name}_${f.target || `else_${i + 1}`}${cubes.length > 1 ? `_${cIdx + 1}` : ""}`,
              constraints: cubes[cIdx] ?? [],
              terminalValue: f.target,
            });
          }
          continue;
        }

        const trueTarget = f.target || `branch_${i + 1}`;
        const otherTarget = elseFlow?.target || guardedFlows.find((gf) => gf !== f)?.target || `not_${trueTarget}`;

        if (gLower !== "true") {
          decisions.push({
            id: guardedFlows.length > 1 ? `${d.name}_${trueTarget}` : d.name,
            guardText: guard,
            trueOutcome: trueTarget,
            falseOutcome: otherTarget,
          });
        }

        const cubes = astToDnfConstraintLists(guard);
        if (cubes.length > 0) {
          for (let cIdx = 0; cIdx < cubes.length; cIdx++) {
            branches.push({
              id: `${d.name}_${trueTarget}${cubes.length > 1 ? `_${cIdx + 1}` : ""}`,
              constraints: cubes[cIdx]!,
              terminalValue: f.target,
            });
          }
        } else {
          const parsed = parseGuardConstraints(guard);
          branches.push({
            id: `${d.name}_${trueTarget}`,
            constraints: parsed.map((g) => toNonlinearConstraint(g)),
            terminalValue: f.target,
          });
        }
      }
    }

    // Also extract imperative `if (...) { ... } else { ... }` decisions from action/calc defs
    if (decisions.length === 0) {
      const imperative = extractImperativeIfDecisions(sysmlSource);
      decisions.push(...imperative.decisions);
      if (branches.length === 0) {
        branches.push(...imperative.branches);
      }
    }

    let decomposition: RegionDecompositionResult;
    if (branches.length > 0) {
      decomposition = RegionDecomposer.decomposeBranches(branches, {
        domainBounds: options.domainBounds,
      });
    } else {
      const conditions: NonlinearConstraint[] = [];
      for (const f of graph.flows) {
        if (f.guard && f.guard.trim().toLowerCase() !== "else") {
          decisions.push({
            id: `${f.source}_to_${f.target}`,
            guardText: f.guard,
            trueOutcome: f.target,
            falseOutcome: `not_${f.target}`,
          });
          const cubes = astToDnfConstraintLists(f.guard);
          for (const cube of cubes) {
            conditions.push(...cube);
          }
        }
      }
      decomposition = RegionDecomposer.decompose(conditions, {
        maxDepth: 4,
        domainBounds: options.domainBounds,
      });
    }

    const baseSuite = this.synthesizeTestSuite(decomposition, {
      ...options,
      includeMcdc: decisions.length > 0 ? false : options.includeMcdc,
    });

    const includeMcdc = options.includeMcdc ?? true;
    if (decisions.length === 0) {
      return baseSuite;
    }

    let totalAtomicConditions = 0;
    let coveredAtomicConditions = 0;
    let mcdcPairsCount = 0;
    const unachievableMcdcConditions: string[] = [];
    const mcdcCases: SynthesizedTestCase[] = [];

    for (const dec of decisions) {
      if (includeMcdc) {
        const res = synthesizeMcdcForDecisionGuard(
          dec.id,
          dec.guardText,
          dec.trueOutcome,
          dec.falseOutcome,
          options.domainBounds,
        );
        mcdcCases.push(...res.testCases);
        totalAtomicConditions += res.totalAtoms;
        coveredAtomicConditions += res.coveredAtoms;
        mcdcPairsCount += res.pairsCount;
        unachievableMcdcConditions.push(...res.unachievable);
      } else {
        const { atoms } = decomposeDecisionAst(parseSysML2Expression(dec.guardText));
        totalAtomicConditions += atoms.length;
      }
    }

    const allTestCases = [...baseSuite.testCases, ...mcdcCases];
    const isFullMcdcCovered =
      totalAtomicConditions === 0
        ? true
        : includeMcdc && coveredAtomicConditions === totalAtomicConditions && unachievableMcdcConditions.length === 0;

    const coverageMetrics: CoverageMetrics = {
      ...baseSuite.coverageMetrics,
      mcdcPairsCount,
      isFullMcdcCovered,
      totalAtomicConditions,
      coveredAtomicConditions,
      unachievableMcdcConditions: unachievableMcdcConditions.length > 0 ? unachievableMcdcConditions : undefined,
    };

    const unachievableNote =
      unachievableMcdcConditions.length > 0
        ? ` (${unachievableMcdcConditions.length} unachievable/coupled condition(s): ${unachievableMcdcConditions.join("; ")})`
        : "";

    return {
      name: baseSuite.name,
      testCases: allTestCases,
      coverageMetrics,
      summary: `Synthesized ${allTestCases.length} test case(s) across ${coverageMetrics.regionsCovered}/${coverageMetrics.totalRegions} region(s) and ${mcdcPairsCount} MC/DC condition pair(s) (${coveredAtomicConditions}/${totalAtomicConditions} atomic conditions covered)${unachievableNote}.`,
    };
  }

  /**
   * Synthesizes a formal test suite from decomposed symbolic regions.
   */
  public static synthesizeTestSuite(
    decomposition: RegionDecompositionResult,
    options: SynthesizerOptions = {},
  ): SynthesizedTestSuite {
    const suiteName = options.suiteName ?? "SynthesizedFormalTestSuite";
    const includeNominal = options.includeNominal ?? true;
    const includeBoundary = options.includeBoundary ?? true;
    const includeMcdc = options.includeMcdc ?? true;

    const testCases: SynthesizedTestCase[] = [];
    const coveredRegions = new Set<string>();
    const coveredFacets = new Set<string>();
    let mcdcPairsCount = 0;

    // 1. Synthesize Nominal / Interior Tests
    if (includeNominal) {
      for (const r of decomposition.regions) {
        testCases.push({
          id: `test_nom_${r.id}`,
          category: "nominal",
          description: `Nominal interior test for region ${r.id}${r.terminalValue !== undefined ? ` [outcome: ${r.terminalValue}]` : ""}`,
          inputs: { ...r.interiorWitness },
          expectedRegionId: r.id,
          expectedOutcome: r.terminalValue,
        });
        coveredRegions.add(r.id);
      }
    }

    // 2. Synthesize Boundary / Facet Tests
    if (includeBoundary) {
      for (const r of decomposition.regions) {
        for (let bIdx = 0; bIdx < r.boundaryWitnesses.length; bIdx++) {
          const bw = r.boundaryWitnesses[bIdx]!;
          const facetKey = `${r.id}::${bw.sharedConditionText}`;
          if (!coveredFacets.has(facetKey)) {
            testCases.push({
              id: `test_bnd_${r.id}_f${bIdx + 1}`,
              category: "boundary",
              description: `Boundary threshold test for facet [${bw.sharedConditionText}] on region ${r.id}`,
              inputs: { ...bw.innerWitness },
              expectedRegionId: r.id,
              expectedOutcome: r.terminalValue,
              boundaryCondition: bw.sharedConditionText,
            });
            coveredFacets.add(facetKey);
          }
        }
      }
    }

    // 3. Synthesize MC/DC Test Pairs across frontier edges
    const uniqueEdges = new Set<string>();
    for (const edge of decomposition.frontierEdges) {
      uniqueEdges.add([edge.sourceRegion, edge.targetRegion].sort().join("<->"));
    }

    if (includeMcdc) {
      const processedEdges = new Set<string>();

      for (let eIdx = 0; eIdx < decomposition.frontierEdges.length; eIdx++) {
        const edge = decomposition.frontierEdges[eIdx]!;
        const edgeKey = [edge.sourceRegion, edge.targetRegion].sort().join("<->");
        if (processedEdges.has(edgeKey)) continue;
        processedEdges.add(edgeKey);

        const rA = decomposition.regions.find((r) => r.id === edge.sourceRegion);
        const rB = decomposition.regions.find((r) => r.id === edge.targetRegion);
        if (!rA || !rB) continue;

        const testAId = `test_mcdc_${edge.sourceRegion}_${edge.targetRegion}_T`;
        const testBId = `test_mcdc_${edge.sourceRegion}_${edge.targetRegion}_F`;

        testCases.push({
          id: testAId,
          category: "mcdc",
          description: `MC/DC test: Condition [${edge.sharedFacet}] = TRUE driving region ${rA.id}`,
          inputs: { ...rA.interiorWitness },
          expectedRegionId: rA.id,
          expectedOutcome: rA.terminalValue,
          independentCondition: edge.sharedFacet,
          pairedTestId: testBId,
        });

        testCases.push({
          id: testBId,
          category: "mcdc",
          description: `MC/DC test: Condition [${edge.sharedFacet}] = FALSE toggling to region ${rB.id}`,
          inputs: { ...rB.interiorWitness },
          expectedRegionId: rB.id,
          expectedOutcome: rB.terminalValue,
          independentCondition: edge.sharedFacet,
          pairedTestId: testAId,
        });

        mcdcPairsCount++;
        coveredRegions.add(rA.id);
        coveredRegions.add(rB.id);
      }
    }

    const totalRegions = decomposition.totalRegions;
    const totalBoundaryFacets = decomposition.frontierEdges.length;
    const requiredPairs = uniqueEdges.size;
    const isFullMcdcCovered = requiredPairs === 0 || (includeMcdc && mcdcPairsCount >= requiredPairs);

    const coverageMetrics: CoverageMetrics = {
      regionsCovered: coveredRegions.size,
      totalRegions,
      boundaryFacetsCovered: coveredFacets.size,
      totalBoundaryFacets,
      mcdcPairsCount,
      isFullMcdcCovered,
    };

    const summary = `Synthesized ${testCases.length} test case(s) across ${coveredRegions.size}/${totalRegions} region(s) and ${mcdcPairsCount} MC/DC condition pair(s).`;

    return {
      name: suiteName,
      testCases,
      coverageMetrics,
      summary,
    };
  }

  /**
   * Serializes a synthesized test suite into standard CTRF JSON format,
   * reporting actual execution status (`"passed" | "failed" | "pending"`).
   */
  public static exportToCtrfJson(
    suite: SynthesizedTestSuite,
    toolVersionOrReport: string | TestExecutionReport = "0.1.0",
    executionReport?: TestExecutionReport,
  ): string {
    const toolVersion = typeof toolVersionOrReport === "string" ? toolVersionOrReport : "0.1.0";
    const reportObj = typeof toolVersionOrReport === "object" ? toolVersionOrReport : executionReport;
    const execById = new Map<string, TestCaseExecutionResult>();
    if (reportObj) {
      for (const r of reportObj.results) execById.set(r.testId, r);
    }

    let passed = 0;
    let failed = 0;
    let pending = 0;

    const tests = suite.testCases.map((tc) => {
      const exec = execById.get(tc.id);
      const status: "passed" | "failed" | "pending" = exec
        ? exec.passed
          ? "passed"
          : "failed"
        : (tc.status ?? "pending");
      if (status === "passed") passed++;
      else if (status === "failed") failed++;
      else pending++;

      const errMsg = exec?.error ?? tc.executionError;
      return {
        name: `${suite.name}::${tc.id}`,
        status,
        duration: exec ? Math.max(0, Math.round(exec.durationMs)) : 0,
        message: errMsg ?? tc.description,
        extra: {
          category: tc.category,
          inputs: tc.inputs,
          expectedRegionId: tc.expectedRegionId,
          expectedOutcome: tc.expectedOutcome,
          actualOutcome: exec?.actualOutcome,
          actualBranch: exec?.actualBranch,
          boundaryCondition: tc.boundaryCondition,
          independentCondition: tc.independentCondition,
          pairedTestId: tc.pairedTestId,
          decisionId: tc.decisionId,
        },
      };
    });

    const ctrfReport = {
      report: {
        reportFormat: "CTRF",
        specVersion: "0.0.1",
        results: {
          tool: {
            name: "modelscript-boundary-synthesizer",
            version: toolVersion,
          },
          summary: {
            tests: tests.length,
            passed,
            failed,
            pending,
            skipped: 0,
            other: 0,
            start: Date.now(),
            stop: Date.now(),
          },
          coverage: suite.coverageMetrics,
          tests,
        },
      },
    };

    return JSON.stringify(ctrfReport, null, 2);
  }

  /**
   * Serializes a synthesized test suite into standard JUnit XML test report format,
   * reporting actual execution status (`passed`, `failed`, or `skipped` if pending).
   */
  public static exportToJUnitXml(suite: SynthesizedTestSuite, executionReport?: TestExecutionReport): string {
    const escapeXml = (s: string) =>
      s
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");

    const execById = new Map<string, TestCaseExecutionResult>();
    if (executionReport) {
      for (const r of executionReport.results) execById.set(r.testId, r);
    }

    let failures = 0;
    let skipped = 0;
    let totalTimeSec = 0;
    const caseXmlLines: string[] = [];

    for (const tc of suite.testCases) {
      const exec = execById.get(tc.id);
      const status: "passed" | "failed" | "pending" = exec
        ? exec.passed
          ? "passed"
          : "failed"
        : (tc.status ?? "pending");
      const durSec = exec ? (exec.durationMs / 1000).toFixed(4) : "0.000";
      totalTimeSec += exec ? exec.durationMs / 1000 : 0;

      const errMsg = exec?.error ?? tc.executionError;
      caseXmlLines.push(
        `    <testcase name="${escapeXml(tc.id)}" classname="boundary_synthesis.${escapeXml(suite.name)}" time="${durSec}">`,
      );
      if (status === "failed") {
        failures++;
        const msg = errMsg || `Test '${tc.id}' failed`;
        caseXmlLines.push(`      <failure message="${escapeXml(msg)}">${escapeXml(msg)}</failure>`);
      } else if (status === "pending") {
        skipped++;
        caseXmlLines.push(`      <skipped message="Test not yet executed"/>`);
      }
      caseXmlLines.push(
        `      <system-out>${escapeXml(tc.description)} | Inputs: ${escapeXml(JSON.stringify(tc.inputs))}</system-out>`,
      );
      caseXmlLines.push(`    </testcase>`);
    }

    const totalSecStr = totalTimeSec > 0 ? totalTimeSec.toFixed(4) : "0.010";
    let xml = `<?xml version="1.0" encoding="UTF-8"?>\n`;
    xml += `<testsuites name="${escapeXml(suite.name)}" tests="${suite.testCases.length}" failures="${failures}" errors="0" skipped="${skipped}" time="${totalSecStr}">\n`;
    xml += `  <testsuite name="${escapeXml(suite.name)}" tests="${suite.testCases.length}" failures="${failures}" errors="0" skipped="${skipped}" time="${totalSecStr}">\n`;
    xml += caseXmlLines.join("\n") + (caseXmlLines.length > 0 ? "\n" : "");
    xml += `  </testsuite>\n`;
    xml += `</testsuites>\n`;
    return xml;
  }

  /**
   * Serializes a synthesized test suite into a valid OpenModelica experiment script (.mos).
   */
  public static exportToModelicaMos(suite: SynthesizedTestSuite, modelName: string): string {
    let mos = `// Modelica Simulation Experiment Script for Test Suite: ${suite.name}\n`;
    mos += `// Automatically synthesized by ModelScript Boundary Test Synthesizer\n\n`;
    mos += `loadModel(Modelica);\n`;
    mos += `loadFile("${modelName}.mo");\n\n`;

    for (let idx = 0; idx < suite.testCases.length; idx++) {
      const tc = suite.testCases[idx]!;
      mos += `// Test ${idx + 1} [${tc.category.toUpperCase()}]: ${tc.id}\n`;
      mos += `// ${tc.description}\n`;

      const overrideEntries = Object.entries(tc.inputs)
        .map(([k, v]) => `${k}=${v}`)
        .join(",");
      if (overrideEntries.length > 0) {
        mos += `simulate(${modelName}, startTime=0.0, stopTime=1.0, simflags="-override=${overrideEntries}");\n`;
      } else {
        mos += `simulate(${modelName}, startTime=0.0, stopTime=1.0);\n`;
      }
      if (tc.expectedOutcome !== undefined && typeof tc.expectedOutcome === "number") {
        mos += `assert(abs(val(${modelName}.outcome, 1.0) - ${tc.expectedOutcome}) <= 1e-4, "Test failed: ${tc.id}");\n`;
      }
      mos += `\n`;
    }

    return mos;
  }

  /**
   * Executes synthesized boundary & MC/DC test cases directly against
   * a lowered SysML v2 Action / Calculation in linear WebAssembly memory,
   * validating both numeric outcomes and string/branch identifiers.
   */
  public static runSynthesizedTestsAgainstAction(
    suite: SynthesizedTestSuite,
    loweredAction: LoweredActionDae,
    outputVarName?: string,
    tolerance = 1e-4,
  ): TestExecutionReport {
    const startTime = performance.now();
    const targetOutput = outputVarName || loweredAction.outputs[0];

    interface RawExec {
      tc: SynthesizedTestCase;
      actual: number | undefined;
      outEnv: Record<string, number>;
      branchPath: number[];
      branchSig: string;
      dur: number;
      error?: string | undefined;
    }

    const rawExecs: RawExec[] = [];
    for (const tc of suite.testCases) {
      const t0 = performance.now();
      try {
        const outEnv = SysML2DaeLowerer.execute(loweredAction, tc.inputs);
        const actual = targetOutput !== undefined ? outEnv[targetOutput] : undefined;
        const branchPath = traceActionBranchPath(loweredAction, tc.inputs);
        const branchSig = branchPath.length > 0 ? branchPath.join(".") : "seq";
        rawExecs.push({
          tc,
          actual,
          outEnv,
          branchPath,
          branchSig,
          dur: performance.now() - t0,
        });
      } catch (err: unknown) {
        rawExecs.push({
          tc,
          actual: undefined,
          outEnv: {},
          branchPath: [],
          branchSig: "error",
          dur: performance.now() - t0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Track observed execution signatures `(branchSig, actual)` per string expectedOutcome
    const outcomeSigCounts = new Map<string, Map<string, number>>();
    const sigToOutcomes = new Map<string, Set<string>>();
    const execMap = new Map<string, RawExec>();

    const makeExecSig = (r: RawExec): string => {
      const valStr = r.actual !== undefined && Number.isFinite(r.actual) ? r.actual.toFixed(6) : "undef";
      return `${r.branchSig}|${valStr}`;
    };

    for (const r of rawExecs) {
      execMap.set(r.tc.id, r);
      if (r.error !== undefined) continue;
      if (typeof r.tc.expectedOutcome === "string" && Number.isNaN(Number(r.tc.expectedOutcome.trim()))) {
        const expStr = r.tc.expectedOutcome;
        const sig = makeExecSig(r);
        let counts = outcomeSigCounts.get(expStr);
        if (!counts) {
          counts = new Map<string, number>();
          outcomeSigCounts.set(expStr, counts);
        }
        counts.set(sig, (counts.get(sig) ?? 0) + 1);

        let outs = sigToOutcomes.get(sig);
        if (!outs) {
          outs = new Set<string>();
          sigToOutcomes.set(sig, outs);
        }
        outs.add(expStr);
      }
    }

    const results: TestCaseExecutionResult[] = [];
    let passedCount = 0;
    let failedCount = 0;

    for (const r of rawExecs) {
      const { tc, actual, outEnv, branchPath, branchSig, dur } = r;
      let passed = true;
      let errMsg: string | undefined = r.error;

      if (errMsg !== undefined) {
        passed = false;
      } else if (tc.expectedOutcome !== undefined) {
        if (typeof tc.expectedOutcome === "number") {
          if (actual === undefined || Math.abs(actual - tc.expectedOutcome) > tolerance) {
            passed = false;
            errMsg = `Output mismatch for '${targetOutput}': expected ${tc.expectedOutcome}, got ${actual}`;
          }
        } else if (typeof tc.expectedOutcome === "string") {
          const trimmed = tc.expectedOutcome.trim();
          const numExpected = trimmed.length > 0 ? Number(trimmed) : Number.NaN;
          if (!Number.isNaN(numExpected) && Number.isFinite(numExpected)) {
            if (actual === undefined || Math.abs(actual - numExpected) > tolerance) {
              passed = false;
              errMsg = `Output mismatch for '${targetOutput}': expected ${numExpected}, got ${actual}`;
            }
          } else {
            const explicitBranchIdx = parseExplicitBranchIndex(trimmed);
            if (explicitBranchIdx !== null) {
              if (branchPath.length === 0) {
                passed = false;
                errMsg = `Wrong branch taken: expected branch '${tc.expectedOutcome}', but lowered action has no conditional branches.`;
              } else if (branchPath[0] !== explicitBranchIdx) {
                passed = false;
                errMsg = `Wrong branch taken: expected '${tc.expectedOutcome}' (branch ${explicitBranchIdx}), but action took branch ${branchPath[0]} (output ${targetOutput}=${actual}).`;
              }
            } else if (trimmed in outEnv) {
              if (Math.abs((outEnv[trimmed] ?? 0) - 1) > tolerance && outEnv[trimmed] === 0) {
                passed = false;
                errMsg = `Branch flag '${trimmed}' evaluated to 0 (expected active branch).`;
              }
            } else {
              // Validate paired MC/DC outcome separation & cross-outcome branch consistency
              const sig = makeExecSig(r);
              if (tc.pairedTestId) {
                const paired = execMap.get(tc.pairedTestId);
                if (
                  paired &&
                  paired.error === undefined &&
                  paired.tc.expectedOutcome !== undefined &&
                  paired.tc.expectedOutcome !== tc.expectedOutcome &&
                  makeExecSig(paired) === sig
                ) {
                  passed = false;
                  errMsg = `Wrong branch taken for '${tc.expectedOutcome}': MC/DC paired tests '${tc.id}' and '${paired.tc.id}' collapsed onto identical execution path '${branchSig}' (${targetOutput}=${actual}).`;
                }
              }

              if (passed) {
                const collidingOutcomes = sigToOutcomes.get(sig);
                if (collidingOutcomes && collidingOutcomes.size > 1) {
                  const others = Array.from(collidingOutcomes).filter((o) => o !== trimmed);
                  passed = false;
                  errMsg = `Wrong branch taken: expected outcome '${trimmed}' collided on path '${branchSig}' (${targetOutput}=${actual}) with distinct outcome(s) [${others.join(", ")}].`;
                }
              }

              if (passed) {
                const counts = outcomeSigCounts.get(trimmed);
                if (counts && counts.size > 1) {
                  let bestSig = sig;
                  let bestCount = -1;
                  let tieCount = 0;
                  for (const [s, cnt] of counts.entries()) {
                    if (cnt > bestCount) {
                      bestCount = cnt;
                      bestSig = s;
                      tieCount = 1;
                    } else if (cnt === bestCount) {
                      tieCount++;
                    }
                  }
                  if (sig !== bestSig || tieCount > 1) {
                    passed = false;
                    errMsg = `Inconsistent branch execution for expected outcome '${trimmed}': observed path '${branchSig}' (${targetOutput}=${actual}) conflicts with other tests expecting '${trimmed}'.`;
                  }
                }
              }
            }
          }
        }
      }

      tc.status = passed ? "passed" : "failed";
      tc.executionError = errMsg;

      if (passed) passedCount++;
      else failedCount++;

      results.push({
        testId: tc.id,
        category: tc.category,
        passed,
        inputs: tc.inputs,
        expectedOutcome: tc.expectedOutcome,
        actualOutcome: actual,
        actualBranch: branchSig,
        error: errMsg,
        durationMs: dur,
      });
    }

    const totalDuration = performance.now() - startTime;
    const summary = `Executed ${suite.testCases.length} synthesized test(s) against '${loweredAction.name}': ${passedCount} passed, ${failedCount} failed in ${totalDuration.toFixed(2)}ms.`;

    return {
      suiteName: suite.name,
      totalTests: suite.testCases.length,
      passed: passedCount,
      failed: failedCount,
      coverageMetrics: suite.coverageMetrics,
      results,
      totalDurationMs: totalDuration,
      summary,
    };
  }
}
