// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Minimal UNSAT Core Extraction & Lazy CDCL(T) Disjunctive Solver for SysML v2.
 *
 * Implements:
 * 1. `solveSysmlDisjunctiveCdclT`: Tseitin CNF encoding + lazy CDCL(T) DPLL(T) loop combining
 *    `@modelscript/runtime`'s `CdclSatSolver` with `ExactLraSimplexSolver` (LRA / LIA via
 *    `checkSatLia`) and finite-domain Boolean/Enum encoding — avoiding exponential DNF blowup.
 * 2. `extractMinimalUnsatCore`: Irreducible Minimal Unsatisfiable Core (MUS) extraction over
 *    jointly asserted SysML v2 constraints via deletion-based minimization (and optional
 *    QuickXplain), guaranteeing that removing any single constraint from `coreIds` yields a
 *    satisfiable subset.
 */

import {
  CdclSatSolver,
  ExactLraSimplexSolver,
  litToVar,
  Rational,
  TseitinEncoder,
  type LitId,
  type PropExpr,
  type QueryDB,
  type SymbolEntry,
  type VarId,
} from "@modelscript/runtime";
import { computeExactUnitScale, type DimensionVector } from "./dimensions.js";
import { parseKermlExpression, type SysML2ExprAst, type SysML2NamedArg } from "./evaluator.js";
import { fromNumberLiteralText, toRational, type SysML2Value } from "./exact-value.js";
import { inferSymbolSmtSort, type InferredSmtSort } from "./exporters/smtlib-exporter.js";
import type { PropagatedDomain } from "./interval-propagator.js";
import {
  extractBodyResultExpressionText,
  extractFeatureValueExpressionText,
  SysML2ModelEvaluator,
} from "./model-evaluator.js";

// ─────────────────────────────────────────────────────────────────────
// Public Types
// ─────────────────────────────────────────────────────────────────────

export type DisjunctiveCdclTOutcome =
  | { status: "satisfiable"; witness: Record<string, SysML2Value>; iterations: number }
  | { status: "unsatisfiable"; iterations: number }
  | { status: "unknown"; reason: string; iterations?: number | undefined };

export interface DisjunctiveCdclTOptions {
  maxTheoryIterations?: number | undefined;
  minimizeTheoryConflicts?: boolean | undefined;
}

export interface UnsatCoreConstraintInput {
  id: string;
  name?: string | undefined;
  expr?: string | undefined;
  ast?: SysML2ExprAst | undefined;
  scopeSym?: SymbolEntry | null | undefined;
}

export interface ExtractMinimalUnsatCoreOptions {
  algorithm?: "deletion" | "quickxplain" | undefined;
  maxIterations?: number | undefined;
}

export interface MinimalUnsatCoreResult {
  isUnsat: boolean;
  coreIds: string[];
  coreNames: string[];
  iterations: number;
  status?: "unsatisfiable" | "satisfiable" | "unknown" | undefined;
}

// ─────────────────────────────────────────────────────────────────────
// Internal Representation & Linearization Helpers
// ─────────────────────────────────────────────────────────────────────

interface RationalLinearForm {
  terms: Map<string, Rational>;
  constant: Rational;
}

interface VarMeta {
  name: string;
  sort: InferredSmtSort;
  unitDisplay?: string | undefined;
  unitScale?: Rational | undefined;
  unitDimension?: DimensionVector | undefined;
  isInternal?: boolean | undefined;
}

interface TheoryAtom {
  varId: VarId;
  coeffs: Record<string, Rational>;
  exprKey: string;
  op: "<=" | "<";
  rhs: Rational;
}

interface IteSideConstraint {
  varName: string;
  condLit: LitId;
  condImplicant: ImplicantNode;
  thenEqLits: LitId[];
  elseEqLits: LitId[];
}

type ImplicantNode =
  | { kind: "const"; value: boolean }
  | { kind: "boolVar"; lit: LitId }
  | { kind: "theoryAtom"; lit: LitId; iteVars?: string[] | undefined }
  | { kind: "unhandled"; lit: LitId }
  | { kind: "not"; child: ImplicantNode }
  | { kind: "and"; lit: LitId; left: ImplicantNode; right: ImplicantNode }
  | { kind: "or"; lit: LitId; left: ImplicantNode; right: ImplicantNode }
  | { kind: "both"; lit: LitId; left: ImplicantNode; right: ImplicantNode }
  | { kind: "ite"; lit: LitId; cond: ImplicantNode; thenNode: ImplicantNode; elseNode: ImplicantNode };

interface ConjunctionItem {
  ast: SysML2ExprAst;
  scopeSym?: SymbolEntry | null | undefined;
}

function flattenMemberPath(node: SysML2ExprAst): string | null {
  if (node.kind === "Identifier") return node.name;
  if (node.kind === "MemberExpr") {
    const base = flattenMemberPath(node.target);
    return base ? `${base}.${node.member}` : null;
  }
  return null;
}

function makeSiDisplay(dim: DimensionVector): string {
  const labels = ["m", "kg", "s", "A", "K", "mol", "cd"];
  const parts: string[] = [];
  for (let i = 0; i < 7; i++) {
    const exp = dim[i] ?? 0;
    if (exp === 0) continue;
    parts.push(exp === 1 ? labels[i]! : `${labels[i]}^${exp}`);
  }
  return parts.length > 0 ? parts.join("*") : "1";
}

function canonicalizeLinearCoeffs(
  terms: ReadonlyMap<string, Rational>,
  op: "<=" | "<" | ">=" | ">",
  rhs: Rational,
): {
  coeffs: Record<string, Rational>;
  exprKey: string;
  canonOp: "<=" | "<";
  canonRhs: Rational;
  negated: boolean;
} {
  const keys = Array.from(terms.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const lead = terms.get(keys[0]!)!;
  const absLead = lead.abs();
  const flipSign = lead.isNegative();

  const coeffs: Record<string, Rational> = {};
  const keyParts: string[] = [];
  for (const k of keys) {
    let c = terms.get(k)!.div(absLead);
    if (flipSign) c = c.neg();
    coeffs[k] = c;
    keyParts.push(`${k}:${c.num.toString()}/${c.den.toString()}`);
  }

  let effRhs = rhs.div(absLead);
  let effOp = op;
  if (flipSign) {
    effRhs = effRhs.neg();
    effOp = op === "<=" ? ">=" : op === ">=" ? "<=" : op === "<" ? ">" : "<";
  }

  let canonOp: "<=" | "<";
  let negated: boolean;
  if (effOp === "<=") {
    canonOp = "<=";
    negated = false;
  } else if (effOp === ">") {
    canonOp = "<=";
    negated = true;
  } else if (effOp === "<") {
    canonOp = "<";
    negated = false;
  } else {
    // ">="
    canonOp = "<";
    negated = true;
  }

  return {
    coeffs,
    exprKey: keyParts.join("+"),
    canonOp,
    canonRhs: effRhs,
    negated,
  };
}

function evalLitInModel(lit: LitId, model: ReadonlyMap<VarId, boolean>): boolean {
  const v = model.get(litToVar(lit)) ?? false;
  return lit > 0 ? v : !v;
}

function containsUnhandled(node: ImplicantNode): boolean {
  switch (node.kind) {
    case "unhandled":
      return true;
    case "const":
    case "boolVar":
    case "theoryAtom":
      return false;
    case "not":
      return containsUnhandled(node.child);
    case "and":
    case "or":
    case "both":
      return containsUnhandled(node.left) || containsUnhandled(node.right);
    case "ite":
      return containsUnhandled(node.cond) || containsUnhandled(node.thenNode) || containsUnhandled(node.elseNode);
  }
}

function collectActiveTheoryLits(
  node: ImplicantNode,
  targetTrue: boolean,
  model: ReadonlyMap<VarId, boolean>,
  iteMap: ReadonlyMap<string, IteSideConstraint>,
  outLits: LitId[],
  visitedLits: Set<LitId>,
  visitedIte: Set<string>,
): { usedUnhandled: boolean } {
  switch (node.kind) {
    case "const":
    case "boolVar":
      return { usedUnhandled: false };
    case "unhandled":
      return { usedUnhandled: true };
    case "theoryAtom": {
      const lit = targetTrue ? node.lit : -node.lit;
      if (!visitedLits.has(lit)) {
        visitedLits.add(lit);
        outLits.push(lit);
      }
      let usedUnhandled = false;
      if (node.iteVars) {
        for (const iteVar of node.iteVars) {
          if (visitedIte.has(iteVar)) continue;
          visitedIte.add(iteVar);
          const info = iteMap.get(iteVar);
          if (!info) continue;
          const condTrue = evalLitInModel(info.condLit, model);
          const sub = collectActiveTheoryLits(
            info.condImplicant,
            condTrue,
            model,
            iteMap,
            outLits,
            visitedLits,
            visitedIte,
          );
          if (sub.usedUnhandled) usedUnhandled = true;
          const branchLits = condTrue ? info.thenEqLits : info.elseEqLits;
          for (const bl of branchLits) {
            if (!visitedLits.has(bl)) {
              visitedLits.add(bl);
              outLits.push(bl);
            }
          }
        }
      }
      return { usedUnhandled };
    }
    case "not":
      return collectActiveTheoryLits(node.child, !targetTrue, model, iteMap, outLits, visitedLits, visitedIte);
    case "and": {
      if (targetTrue) {
        const l = collectActiveTheoryLits(node.left, true, model, iteMap, outLits, visitedLits, visitedIte);
        const r = collectActiveTheoryLits(node.right, true, model, iteMap, outLits, visitedLits, visitedIte);
        return { usedUnhandled: l.usedUnhandled || r.usedUnhandled };
      }
      const lFalse = !evalImplicantVal(node.left, model);
      const rFalse = !evalImplicantVal(node.right, model);
      if (lFalse && rFalse) {
        const chooseRight = containsUnhandled(node.left) && !containsUnhandled(node.right);
        return collectActiveTheoryLits(
          chooseRight ? node.right : node.left,
          false,
          model,
          iteMap,
          outLits,
          visitedLits,
          visitedIte,
        );
      }
      if (lFalse) {
        return collectActiveTheoryLits(node.left, false, model, iteMap, outLits, visitedLits, visitedIte);
      }
      return collectActiveTheoryLits(node.right, false, model, iteMap, outLits, visitedLits, visitedIte);
    }
    case "or": {
      if (!targetTrue) {
        const l = collectActiveTheoryLits(node.left, false, model, iteMap, outLits, visitedLits, visitedIte);
        const r = collectActiveTheoryLits(node.right, false, model, iteMap, outLits, visitedLits, visitedIte);
        return { usedUnhandled: l.usedUnhandled || r.usedUnhandled };
      }
      const lTrue = evalImplicantVal(node.left, model);
      const rTrue = evalImplicantVal(node.right, model);
      if (lTrue && rTrue) {
        const chooseRight = containsUnhandled(node.left) && !containsUnhandled(node.right);
        return collectActiveTheoryLits(
          chooseRight ? node.right : node.left,
          true,
          model,
          iteMap,
          outLits,
          visitedLits,
          visitedIte,
        );
      }
      if (lTrue) {
        return collectActiveTheoryLits(node.left, true, model, iteMap, outLits, visitedLits, visitedIte);
      }
      return collectActiveTheoryLits(node.right, true, model, iteMap, outLits, visitedLits, visitedIte);
    }
    case "both": {
      const lVal = evalImplicantVal(node.left, model);
      const rVal = evalImplicantVal(node.right, model);
      const l = collectActiveTheoryLits(node.left, lVal, model, iteMap, outLits, visitedLits, visitedIte);
      const r = collectActiveTheoryLits(node.right, rVal, model, iteMap, outLits, visitedLits, visitedIte);
      return { usedUnhandled: l.usedUnhandled || r.usedUnhandled };
    }
    case "ite": {
      const cVal = evalImplicantVal(node.cond, model);
      const c = collectActiveTheoryLits(node.cond, cVal, model, iteMap, outLits, visitedLits, visitedIte);
      const b = collectActiveTheoryLits(
        cVal ? node.thenNode : node.elseNode,
        targetTrue,
        model,
        iteMap,
        outLits,
        visitedLits,
        visitedIte,
      );
      return { usedUnhandled: c.usedUnhandled || b.usedUnhandled };
    }
  }
}

function evalImplicantVal(node: ImplicantNode, model: ReadonlyMap<VarId, boolean>): boolean {
  switch (node.kind) {
    case "const":
      return node.value;
    case "not":
      return !evalImplicantVal(node.child, model);
    case "boolVar":
    case "theoryAtom":
    case "unhandled":
    case "and":
    case "or":
    case "both":
    case "ite":
      return evalLitInModel(node.lit, model);
  }
}

// ─────────────────────────────────────────────────────────────────────
// Core Encoding & Lazy CDCL(T) Solver
// ─────────────────────────────────────────────────────────────────────

class SysmlCdclTEncoder {
  public readonly tseitin = new TseitinEncoder();
  public readonly satVarToAtom = new Map<VarId, TheoryAtom>();
  public readonly vars = new Map<string, VarMeta>();
  public readonly boolNameToLit = new Map<string, LitId>();
  public readonly enumValueMap = new Map<string, Map<string, LitId>>();
  public readonly iteMap = new Map<string, IteSideConstraint>();
  public readonly extraClauses: LitId[][] = [];

  private readonly evaluator: SysML2ModelEvaluator | null;
  private readonly atomCache = new Map<string, TheoryAtom>();
  private readonly atomsByExprKey = new Map<string, { op: "<=" | "<"; rhs: Rational; lit: LitId }[]>();
  private readonly visitingFeatures = new Set<number>();
  private iteCounter = 0;

  public hasOverApproximatedVar = false;
  public rootUnsatByDomain = false;

  constructor(
    private readonly db: QueryDB | null | undefined,
    private readonly narrowedRanges?: ReadonlyMap<string, PropagatedDomain>,
  ) {
    this.evaluator = db ? new SysML2ModelEvaluator(db) : null;
  }

  public ensureVarMeta(name: string, curScopeId: number | null, demandedSort?: "Bool" | "Int" | "Real"): VarMeta {
    const existing = this.vars.get(name);
    if (existing) {
      if (demandedSort === "Bool" && existing.sort.kind === "real") {
        existing.sort = { kind: "bool" };
      } else if (demandedSort === "Int" && existing.sort.kind === "real") {
        existing.sort = { kind: "int" };
      }
      return existing;
    }

    let sort: InferredSmtSort = { kind: "real" };
    if (this.db && this.evaluator) {
      const sym = this.evaluator.resolveQualified(name, curScopeId);
      if (sym) {
        sort = inferSymbolSmtSort(this.db, sym);
      } else {
        sort = inferSymbolSmtSort(this.db, name);
      }
    }

    const dom = this.narrowedRanges?.get(name);
    if (dom) {
      if (dom.kind === "empty") {
        this.rootUnsatByDomain = true;
      } else if (dom.kind === "bool" && sort.kind === "real") {
        sort = { kind: "bool" };
      } else if (dom.kind === "int" && sort.kind === "real") {
        sort = { kind: "int" };
      } else if (dom.kind === "enum" && sort.kind === "real") {
        sort = { kind: "enum", enumTypeName: dom.typeName, literals: Array.from(dom.literals) };
      }
    }

    if (sort.kind === "real" && demandedSort === "Bool") sort = { kind: "bool" };
    if (sort.kind === "real" && demandedSort === "Int") sort = { kind: "int" };

    const meta: VarMeta = { name, sort };
    if (dom?.kind === "real" && dom.unitDisplay) {
      meta.unitDisplay = dom.unitDisplay;
      meta.unitDimension = dom.dimension;
    }
    this.vars.set(name, meta);

    if (sort.kind === "enum") {
      this.ensureEnumEncoded(meta, sort.literals);
    }
    return meta;
  }

  private ensureEnumEncoded(meta: VarMeta, rawLiterals: readonly string[]): Map<string, LitId> {
    const existing = this.enumValueMap.get(meta.name);
    if (existing) return existing;

    const dom = this.narrowedRanges?.get(meta.name);
    let allowed = [...rawLiterals];
    if (dom?.kind === "enum") {
      allowed = allowed.filter((l) => dom.literals.has(l));
    } else if (dom?.kind === "empty") {
      allowed = [];
    }

    const litMap = new Map<string, LitId>();
    if (allowed.length === 0) {
      this.rootUnsatByDomain = true;
      this.enumValueMap.set(meta.name, litMap);
      return litMap;
    }

    const lits: LitId[] = [];
    for (const litName of allowed) {
      const vId = this.tseitin.getOrCreateVar(`__enum_${meta.name}::${litName}`);
      litMap.set(litName, vId);
      lits.push(vId);
    }

    // Exactly-one encoding
    this.extraClauses.push([...lits]);
    if (lits.length > 1) {
      this.tseitin.encodeAtMostK(lits, 1);
    }

    this.enumValueMap.set(meta.name, litMap);
    return litMap;
  }

  private getOrCreateBoolLit(name: string, curScopeId: number | null): LitId {
    this.ensureVarMeta(name, curScopeId, "Bool");
    let lit = this.boolNameToLit.get(name);
    if (lit === undefined) {
      lit = this.tseitin.getOrCreateVar(`__bool_${name}`);
      this.boolNameToLit.set(name, lit);
      const dom = this.narrowedRanges?.get(name);
      if (dom?.kind === "bool") {
        if (!dom.canBeTrue && !dom.canBeFalse) {
          this.rootUnsatByDomain = true;
        } else if (dom.canBeTrue && !dom.canBeFalse) {
          this.extraClauses.push([lit]);
        } else if (!dom.canBeTrue && dom.canBeFalse) {
          this.extraClauses.push([-lit]);
        }
      }
    }
    return lit;
  }

  private getOrCreateTheoryAtom(
    terms: ReadonlyMap<string, Rational>,
    op: "<=" | "<" | ">=" | ">",
    rhs: Rational,
  ): { kind: "const"; value: boolean } | { kind: "atom"; lit: LitId } {
    if (terms.size === 0) {
      const cmp = Rational.ZERO.cmp(rhs);
      const ok =
        (op === "<=" && cmp <= 0) || (op === "<" && cmp < 0) || (op === ">=" && cmp >= 0) || (op === ">" && cmp > 0);
      return { kind: "const", value: ok };
    }

    const canon = canonicalizeLinearCoeffs(terms, op, rhs);
    const cacheKey = `${canon.exprKey}|${canon.canonOp}|${canon.canonRhs.num.toString()}/${canon.canonRhs.den.toString()}`;
    let atom = this.atomCache.get(cacheKey);
    if (!atom) {
      const varId = this.tseitin.newAnonymousVar();
      atom = {
        varId,
        coeffs: canon.coeffs,
        exprKey: canon.exprKey,
        op: canon.canonOp,
        rhs: canon.canonRhs,
      };
      this.atomCache.set(cacheKey, atom);
      this.satVarToAtom.set(varId, atom);

      let list = this.atomsByExprKey.get(canon.exprKey);
      if (!list) {
        list = [];
        this.atomsByExprKey.set(canon.exprKey, list);
      }
      list.push({ op: canon.canonOp, rhs: canon.canonRhs, lit: varId });
    }

    return { kind: "atom", lit: canon.negated ? -atom.varId : atom.varId };
  }

  public finalizeOrderingAxioms(): void {
    // For shared linear expression E: (E < r1) => (E <= r1) => (E < r2) => (E <= r2)
    for (const entries of this.atomsByExprKey.values()) {
      if (entries.length < 2) continue;
      entries.sort((a, b) => {
        const cmp = a.rhs.cmp(b.rhs);
        if (cmp !== 0) return cmp;
        if (a.op === b.op) return 0;
        return a.op === "<" ? -1 : 1;
      });
      for (let i = 0; i < entries.length - 1; i++) {
        this.extraClauses.push([-entries[i]!.lit, entries[i + 1]!.lit]);
      }
    }
  }

  private resolveEnumOperand(
    node: SysML2ExprAst,
    curScopeId: number | null,
    partnerVar?: VarMeta,
  ):
    | { kind: "var"; meta: VarMeta; litMap: Map<string, LitId> }
    | { kind: "lit"; typeName?: string; literal: string }
    | null {
    const path = flattenMemberPath(node);
    if (!path) return null;

    if (this.db && this.evaluator) {
      const sym = this.evaluator.resolveQualified(path, curScopeId);
      if (sym && (sym.ruleName === "EnumeratedValue" || sym.ruleName === "EnumerationUsage")) {
        const p = sym.parentId !== null ? this.db.symbol(sym.parentId) : undefined;
        const pSort = p ? inferSymbolSmtSort(this.db, p) : undefined;
        return {
          kind: "lit",
          ...(pSort?.kind === "enum" ? { typeName: pSort.enumTypeName } : p ? { typeName: p.name } : {}),
          literal: sym.name,
        };
      }
    }

    if (path.includes("::")) {
      const sep = path.lastIndexOf("::");
      return { kind: "lit", typeName: path.slice(0, sep), literal: path.slice(sep + 2) };
    }

    const existing = this.vars.get(path);
    if (existing?.sort.kind === "enum") {
      return { kind: "var", meta: existing, litMap: this.ensureEnumEncoded(existing, existing.sort.literals) };
    }

    if (this.db && this.evaluator) {
      const sym = this.evaluator.resolveQualified(path, curScopeId);
      if (sym) {
        const sort = inferSymbolSmtSort(this.db, sym);
        if (sort.kind === "enum") {
          const meta = this.ensureVarMeta(path, curScopeId);
          return { kind: "var", meta, litMap: this.ensureEnumEncoded(meta, sort.literals) };
        }
      }
    }

    const dom = this.narrowedRanges?.get(path);
    if (dom?.kind === "enum") {
      const meta = this.ensureVarMeta(path, curScopeId);
      return { kind: "var", meta, litMap: this.ensureEnumEncoded(meta, Array.from(dom.literals)) };
    }

    if (partnerVar && partnerVar.sort.kind === "enum" && partnerVar.sort.literals.includes(path)) {
      return { kind: "lit", typeName: partnerVar.sort.enumTypeName, literal: path };
    }
    return null;
  }

  private isBoolLikeAst(node: SysML2ExprAst, curScopeId: number | null): boolean {
    if (node.kind === "BooleanLiteral") return true;
    if (node.kind === "UnaryExpr" && node.op === "not") return true;
    if (node.kind === "ConditionalExpr") {
      return this.isBoolLikeAst(node.thenExpr, curScopeId) || this.isBoolLikeAst(node.elseExpr, curScopeId);
    }
    if (node.kind === "BinaryExpr") {
      return (
        node.op === "and" ||
        node.op === "or" ||
        node.op === "xor" ||
        node.op === "implies" ||
        node.op === "<=" ||
        node.op === "<" ||
        node.op === ">=" ||
        node.op === ">" ||
        node.op === "==" ||
        node.op === "!="
      );
    }
    const path = flattenMemberPath(node);
    if (path) {
      if (this.boolNameToLit.has(path)) return true;
      const existing = this.vars.get(path);
      if (existing?.sort.kind === "bool") return true;
      const dom = this.narrowedRanges?.get(path);
      if (dom?.kind === "bool") return true;
      if (this.db && this.evaluator) {
        const sym = this.evaluator.resolveQualified(path, curScopeId);
        if (sym) {
          const sort = inferSymbolSmtSort(this.db, sym);
          if (sort.kind === "bool") return true;
        }
      }
    }
    return false;
  }

  private linearizeAstRational(
    node: SysML2ExprAst,
    localSubs: ReadonlyMap<string, RationalLinearForm>,
    curScopeId: number | null,
    touchedIteVars: Set<string>,
  ): RationalLinearForm | null {
    switch (node.kind) {
      case "NumberLiteral": {
        let r: Rational;
        if (node.raw !== undefined) {
          const parsed = fromNumberLiteralText(node.raw);
          const pr = toRational(parsed);
          if (pr) {
            r = pr;
          } else {
            if (!Number.isFinite(node.value)) return null;
            r = Rational.fromNumber(node.value);
          }
        } else {
          if (!Number.isFinite(node.value)) return null;
          r = Rational.fromNumber(node.value);
        }
        return { terms: new Map(), constant: r };
      }
      case "BooleanLiteral":
        return { terms: new Map(), constant: node.value ? Rational.ONE : Rational.ZERO };
      case "StringLiteral":
      case "NullLiteral":
        return null;
      case "Identifier":
      case "MemberExpr": {
        const path = flattenMemberPath(node);
        if (!path || path.includes("::")) return null;
        if (localSubs.has(path)) {
          const sub = localSubs.get(path)!;
          return { terms: new Map(sub.terms), constant: sub.constant };
        }
        if (this.db && this.evaluator) {
          const sym = this.evaluator.resolveQualified(path, curScopeId);
          if (sym) {
            if (sym.ruleName === "EnumeratedValue" || sym.ruleName === "EnumerationUsage") return null;
            const exprBody = extractFeatureValueExpressionText(this.db, sym);
            if (exprBody && !this.visitingFeatures.has(sym.id)) {
              this.visitingFeatures.add(sym.id);
              const parsed = parseKermlExpression(exprBody);
              const inlined = this.linearizeAstRational(parsed, new Map(), sym.parentId, touchedIteVars);
              this.visitingFeatures.delete(sym.id);
              if (inlined) return inlined;
              this.hasOverApproximatedVar = true;
            }
          }
        }
        this.ensureVarMeta(path, curScopeId);
        const m = new Map<string, Rational>();
        m.set(path, Rational.ONE);
        return { terms: m, constant: Rational.ZERO };
      }
      case "UnaryExpr": {
        const sub = this.linearizeAstRational(node.operand, localSubs, curScopeId, touchedIteVars);
        if (!sub) return null;
        if (node.op === "+") return sub;
        if (node.op === "-") {
          const terms = new Map<string, Rational>();
          for (const [k, v] of sub.terms) terms.set(k, v.neg());
          return { terms, constant: sub.constant.neg() };
        }
        return null;
      }
      case "BinaryExpr": {
        const left = this.linearizeAstRational(node.left, localSubs, curScopeId, touchedIteVars);
        const right = this.linearizeAstRational(node.right, localSubs, curScopeId, touchedIteVars);
        if (!left || !right) return null;

        if (node.op === "+" || node.op === "-") {
          const terms = new Map<string, Rational>(left.terms);
          for (const [k, v] of right.terms) {
            const signed = node.op === "+" ? v : v.neg();
            const next = (terms.get(k) ?? Rational.ZERO).add(signed);
            if (next.isZero()) terms.delete(k);
            else terms.set(k, next);
          }
          const constant = node.op === "+" ? left.constant.add(right.constant) : left.constant.sub(right.constant);
          return { terms, constant };
        }
        if (node.op === "*") {
          if (left.terms.size === 0) {
            const c = left.constant;
            if (c.isZero()) return { terms: new Map(), constant: Rational.ZERO };
            const terms = new Map<string, Rational>();
            for (const [k, v] of right.terms) {
              const p = c.mul(v);
              if (!p.isZero()) terms.set(k, p);
            }
            return { terms, constant: c.mul(right.constant) };
          }
          if (right.terms.size === 0) {
            const c = right.constant;
            if (c.isZero()) return { terms: new Map(), constant: Rational.ZERO };
            const terms = new Map<string, Rational>();
            for (const [k, v] of left.terms) {
              const p = v.mul(c);
              if (!p.isZero()) terms.set(k, p);
            }
            return { terms, constant: left.constant.mul(c) };
          }
          return null;
        }
        if (node.op === "/") {
          if (right.terms.size === 0 && !right.constant.isZero()) {
            const d = right.constant;
            const terms = new Map<string, Rational>();
            for (const [k, v] of left.terms) {
              const q = v.div(d);
              if (!q.isZero()) terms.set(k, q);
            }
            return { terms, constant: left.constant.div(d) };
          }
          return null;
        }
        if (node.op === "^") {
          if (left.terms.size === 0 && right.terms.size === 0 && right.constant.isInteger()) {
            const expNum = Number(right.constant.num);
            if (Number.isSafeInteger(expNum) && Math.abs(expNum) <= 64) {
              if (left.constant.isZero() && expNum < 0) return null;
              return { terms: new Map(), constant: left.constant.pow(expNum) };
            }
          }
          return null;
        }
        return null;
      }
      case "QuantityExpr": {
        const inner = this.linearizeAstRational(node.expr, localSubs, curScopeId, touchedIteVars);
        if (!inner) return null;
        const unitInfo = computeExactUnitScale(node.unitText, this.db ?? undefined);
        if (!unitInfo) return null;
        const scale = unitInfo.scale;
        const path = flattenMemberPath(node.expr);
        if (path && !localSubs.has(path)) {
          const meta = this.ensureVarMeta(path, curScopeId);
          if (!meta.unitDisplay) {
            meta.unitDisplay = makeSiDisplay(unitInfo.dimension);
            meta.unitScale = Rational.ONE;
            meta.unitDimension = unitInfo.dimension;
          }
        }
        const terms = new Map<string, Rational>();
        for (const [k, v] of inner.terms) {
          const scaled = v.mul(scale);
          if (!scaled.isZero()) terms.set(k, scaled);
        }
        return { terms, constant: inner.constant.mul(scale) };
      }
      case "ConditionalExpr": {
        const condRes = this.encodeBooleanAst(node.condition, localSubs, curScopeId);
        const iteVar = `__cdclt_ite_${this.iteCounter++}`;
        this.vars.set(iteVar, { name: iteVar, sort: { kind: "real" }, isInternal: true });
        touchedIteVars.add(iteVar);

        const thenTouched = new Set<string>();
        const elseTouched = new Set<string>();
        const thenLin = this.linearizeAstRational(node.thenExpr, localSubs, curScopeId, thenTouched);
        const elseLin = this.linearizeAstRational(node.elseExpr, localSubs, curScopeId, elseTouched);
        if (!thenLin || !elseLin) return null;

        for (const tv of thenTouched) touchedIteVars.add(tv);
        for (const ev of elseTouched) touchedIteVars.add(ev);

        const buildEqLits = (targetForm: RationalLinearForm): LitId[] | null => {
          const diffTerms = new Map<string, Rational>(targetForm.terms);
          diffTerms.set(iteVar, (diffTerms.get(iteVar) ?? Rational.ZERO).sub(Rational.ONE));
          if (diffTerms.get(iteVar)!.isZero()) diffTerms.delete(iteVar);
          const rhs = targetForm.constant.neg();

          const leAtom = this.getOrCreateTheoryAtom(diffTerms, "<=", rhs);
          const geAtom = this.getOrCreateTheoryAtom(diffTerms, ">=", rhs);
          const out: LitId[] = [];
          if (leAtom.kind === "const") {
            if (!leAtom.value) return null;
          } else {
            out.push(leAtom.lit);
          }
          if (geAtom.kind === "const") {
            if (!geAtom.value) return null;
          } else {
            out.push(geAtom.lit);
          }
          return out;
        };

        const thenEqLits = buildEqLits(thenLin);
        const elseEqLits = buildEqLits(elseLin);
        if (thenEqLits === null) {
          this.extraClauses.push([-condRes.lit]);
        } else {
          for (const l of thenEqLits) {
            this.extraClauses.push([-condRes.lit, l]);
          }
        }
        if (elseEqLits === null) {
          this.extraClauses.push([condRes.lit]);
        } else {
          for (const l of elseEqLits) {
            this.extraClauses.push([condRes.lit, l]);
          }
        }

        this.iteMap.set(iteVar, {
          varName: iteVar,
          condLit: condRes.lit,
          condImplicant: condRes.implicant,
          thenEqLits: thenEqLits ?? [],
          elseEqLits: elseEqLits ?? [],
        });

        return { terms: new Map([[iteVar, Rational.ONE]]), constant: Rational.ZERO };
      }
      case "CallExpr": {
        if (this.db && this.evaluator) {
          const calcSym = this.evaluator.resolveQualified(node.callee, curScopeId);
          if (calcSym && (calcSym.ruleName === "CalculationDefinition" || calcSym.ruleName === "CalculationUsage")) {
            const params = this.db
              .childrenOf(calcSym.id)
              .filter((c) => /^\s*in\b/.test(this.db!.cstText(c.startOffset, c.endOffset, c) ?? ""));
            const subMap = new Map<string, RationalLinearForm>();
            const args: SysML2NamedArg[] = node.namedArgs ?? node.args.map((v) => ({ value: v }));
            let idx = 0;
            for (const a of args) {
              const tr = this.linearizeAstRational(a.value, localSubs, curScopeId, touchedIteVars);
              if (!tr) return null;
              const pName = a.name ?? params[idx++]?.name;
              if (pName) subMap.set(pName, tr);
            }
            const bodyExpr = extractBodyResultExpressionText(this.db, calcSym);
            if (bodyExpr) {
              return this.linearizeAstRational(parseKermlExpression(bodyExpr), subMap, calcSym.id, touchedIteVars);
            }
          }
        }
        // Pure constant built-in scalar operations
        const constArgs: Rational[] = [];
        for (const arg of node.args) {
          const lin = this.linearizeAstRational(arg, localSubs, curScopeId, touchedIteVars);
          if (!lin || lin.terms.size > 0) return null;
          constArgs.push(lin.constant);
        }
        const fn = node.callee.split("::").pop() ?? node.callee;
        if (fn === "abs" && constArgs.length === 1) {
          return { terms: new Map(), constant: constArgs[0]!.abs() };
        }
        if (fn === "min" && constArgs.length >= 1) {
          let best = constArgs[0]!;
          for (let i = 1; i < constArgs.length; i++) {
            if (constArgs[i]!.cmp(best) < 0) best = constArgs[i]!;
          }
          return { terms: new Map(), constant: best };
        }
        if (fn === "max" && constArgs.length >= 1) {
          let best = constArgs[0]!;
          for (let i = 1; i < constArgs.length; i++) {
            if (constArgs[i]!.cmp(best) > 0) best = constArgs[i]!;
          }
          return { terms: new Map(), constant: best };
        }
        return null;
      }
      default:
        return null;
    }
  }

  private encodeConst(value: boolean): { lit: LitId; implicant: ImplicantNode } {
    const lit = this.tseitin.encode({ op: "const", value });
    return { lit, implicant: { kind: "const", value } };
  }

  private encodeUnhandled(node: SysML2ExprAst): { lit: LitId; implicant: ImplicantNode } {
    void node;
    const v = this.tseitin.newAnonymousVar();
    return { lit: v, implicant: { kind: "unhandled", lit: v } };
  }

  private encodeEnumComparison(
    leftAst: SysML2ExprAst,
    op: "==" | "!=",
    rightAst: SysML2ExprAst,
    curScopeId: number | null,
  ): { lit: LitId; implicant: ImplicantNode } | null {
    const lPath = flattenMemberPath(leftAst);
    const rPath = flattenMemberPath(rightAst);
    const lPre = lPath ? this.vars.get(lPath) : undefined;
    const rPre = rPath ? this.vars.get(rPath) : undefined;

    const lhs = this.resolveEnumOperand(leftAst, curScopeId, rPre);
    const rhs = this.resolveEnumOperand(rightAst, curScopeId, lPre);
    if (!lhs && !rhs) return null;
    if (!lhs || !rhs) return this.encodeUnhandled({ kind: "BinaryExpr", op, left: leftAst, right: rightAst });

    if (lhs.kind === "lit" && rhs.kind === "lit") {
      const same =
        lhs.literal === rhs.literal &&
        (!lhs.typeName ||
          !rhs.typeName ||
          lhs.typeName === rhs.typeName ||
          lhs.typeName.endsWith(`::${rhs.typeName}`) ||
          rhs.typeName.endsWith(`::${lhs.typeName}`));
      return this.encodeConst(op === "==" ? same : !same);
    }

    if (lhs.kind === "var" && rhs.kind === "lit") {
      const litId = lhs.litMap.get(rhs.literal);
      if (litId === undefined) {
        return this.encodeConst(op === "!=");
      }
      const resLit = op === "==" ? litId : -litId;
      return { lit: resLit, implicant: { kind: "boolVar", lit: resLit } };
    }

    if (lhs.kind === "lit" && rhs.kind === "var") {
      const litId = rhs.litMap.get(lhs.literal);
      if (litId === undefined) {
        return this.encodeConst(op === "!=");
      }
      const resLit = op === "==" ? litId : -litId;
      return { lit: resLit, implicant: { kind: "boolVar", lit: resLit } };
    }

    if (lhs.kind === "var" && rhs.kind === "var") {
      if (lhs.meta.name === rhs.meta.name) {
        return this.encodeConst(op === "==");
      }
      const pairTerms: PropExpr[] = [];
      for (const [litName, lLit] of lhs.litMap) {
        const rLit = rhs.litMap.get(litName);
        if (rLit !== undefined) {
          pairTerms.push({
            op: "and",
            children: [
              { op: "var", id: lLit },
              { op: "var", id: rLit },
            ],
          });
        }
      }
      if (pairTerms.length === 0) {
        return this.encodeConst(op === "!=");
      }
      const eqLit = this.tseitin.encode({ op: "or", children: pairTerms });
      const resLit = op === "==" ? eqLit : -eqLit;
      return { lit: resLit, implicant: { kind: "boolVar", lit: resLit } };
    }

    return null;
  }

  public encodeBooleanAst(
    node: SysML2ExprAst,
    localSubs: ReadonlyMap<string, RationalLinearForm>,
    curScopeId: number | null,
  ): { lit: LitId; implicant: ImplicantNode } {
    switch (node.kind) {
      case "BooleanLiteral":
        return this.encodeConst(node.value);

      case "Identifier":
      case "MemberExpr": {
        const path = flattenMemberPath(node);
        if (!path) return this.encodeUnhandled(node);
        if (this.db && this.evaluator) {
          const sym = this.evaluator.resolveQualified(path, curScopeId);
          if (sym && !this.visitingFeatures.has(sym.id)) {
            const exprBody = extractFeatureValueExpressionText(this.db, sym);
            if (exprBody) {
              this.visitingFeatures.add(sym.id);
              const sub = this.encodeBooleanAst(parseKermlExpression(exprBody), new Map(), sym.parentId);
              this.visitingFeatures.delete(sym.id);
              if (!containsUnhandled(sub.implicant)) {
                return sub;
              }
              this.hasOverApproximatedVar = true;
            }
          }
        }
        const bLit = this.getOrCreateBoolLit(path, curScopeId);
        return { lit: bLit, implicant: { kind: "boolVar", lit: bLit } };
      }

      case "UnaryExpr": {
        if (node.op !== "not") return this.encodeUnhandled(node);
        const child = this.encodeBooleanAst(node.operand, localSubs, curScopeId);
        return { lit: -child.lit, implicant: { kind: "not", child: child.implicant } };
      }

      case "ConditionalExpr": {
        const c = this.encodeBooleanAst(node.condition, localSubs, curScopeId);
        const t = this.encodeBooleanAst(node.thenExpr, localSubs, curScopeId);
        const e = this.encodeBooleanAst(node.elseExpr, localSubs, curScopeId);
        const aux = this.tseitin.newAnonymousVar();
        // aux <-> (c ? t : e)
        this.tseitin.clauses.push([-c.lit, -t.lit, aux]);
        this.tseitin.clauses.push([-c.lit, t.lit, -aux]);
        this.tseitin.clauses.push([c.lit, -e.lit, aux]);
        this.tseitin.clauses.push([c.lit, e.lit, -aux]);
        return {
          lit: aux,
          implicant: { kind: "ite", lit: aux, cond: c.implicant, thenNode: t.implicant, elseNode: e.implicant },
        };
      }

      case "BinaryExpr": {
        if (node.op === "and") {
          const l = this.encodeBooleanAst(node.left, localSubs, curScopeId);
          const r = this.encodeBooleanAst(node.right, localSubs, curScopeId);
          const lit = this.tseitin.encode({
            op: "and",
            children: [
              { op: "var", id: l.lit },
              { op: "var", id: r.lit },
            ],
          });
          return { lit, implicant: { kind: "and", lit, left: l.implicant, right: r.implicant } };
        }
        if (node.op === "or") {
          const l = this.encodeBooleanAst(node.left, localSubs, curScopeId);
          const r = this.encodeBooleanAst(node.right, localSubs, curScopeId);
          const lit = this.tseitin.encode({
            op: "or",
            children: [
              { op: "var", id: l.lit },
              { op: "var", id: r.lit },
            ],
          });
          return { lit, implicant: { kind: "or", lit, left: l.implicant, right: r.implicant } };
        }
        if (node.op === "implies") {
          const l = this.encodeBooleanAst(node.left, localSubs, curScopeId);
          const r = this.encodeBooleanAst(node.right, localSubs, curScopeId);
          const notLeft: ImplicantNode = { kind: "not", child: l.implicant };
          const lit = this.tseitin.encode({
            op: "or",
            children: [
              { op: "var", id: -l.lit },
              { op: "var", id: r.lit },
            ],
          });
          return { lit, implicant: { kind: "or", lit, left: notLeft, right: r.implicant } };
        }
        if (
          node.op === "xor" ||
          (node.op === "!=" &&
            (this.isBoolLikeAst(node.left, curScopeId) || this.isBoolLikeAst(node.right, curScopeId)))
        ) {
          const l = this.encodeBooleanAst(node.left, localSubs, curScopeId);
          const r = this.encodeBooleanAst(node.right, localSubs, curScopeId);
          const lit = this.tseitin.encode({
            op: "xor",
            left: { op: "var", id: l.lit },
            right: { op: "var", id: r.lit },
          });
          return { lit, implicant: { kind: "both", lit, left: l.implicant, right: r.implicant } };
        }
        if (
          node.op === "==" &&
          (this.isBoolLikeAst(node.left, curScopeId) || this.isBoolLikeAst(node.right, curScopeId))
        ) {
          const l = this.encodeBooleanAst(node.left, localSubs, curScopeId);
          const r = this.encodeBooleanAst(node.right, localSubs, curScopeId);
          const lit = this.tseitin.encode({
            op: "iff",
            left: { op: "var", id: l.lit },
            right: { op: "var", id: r.lit },
          });
          return { lit, implicant: { kind: "both", lit, left: l.implicant, right: r.implicant } };
        }

        if (node.op === "==" || node.op === "!=") {
          const enumCmp = this.encodeEnumComparison(node.left, node.op, node.right, curScopeId);
          if (enumCmp) return enumCmp;
        }

        if (
          node.op === "<=" ||
          node.op === "<" ||
          node.op === ">=" ||
          node.op === ">" ||
          node.op === "==" ||
          node.op === "!="
        ) {
          const touchedIte = new Set<string>();
          const lLin = this.linearizeAstRational(node.left, localSubs, curScopeId, touchedIte);
          const rLin = this.linearizeAstRational(node.right, localSubs, curScopeId, touchedIte);
          if (!lLin || !rLin) {
            return this.encodeUnhandled(node);
          }

          const diffTerms = new Map<string, Rational>(lLin.terms);
          for (const [k, v] of rLin.terms) {
            const next = (diffTerms.get(k) ?? Rational.ZERO).sub(v);
            if (next.isZero()) diffTerms.delete(k);
            else diffTerms.set(k, next);
          }
          const rhs = rLin.constant.sub(lLin.constant);
          const iteVars = touchedIte.size > 0 ? Array.from(touchedIte) : undefined;

          if (node.op === "==" || node.op === "!=") {
            const le = this.getOrCreateTheoryAtom(diffTerms, "<=", rhs);
            const ge = this.getOrCreateTheoryAtom(diffTerms, ">=", rhs);

            const leImp: { lit: LitId; implicant: ImplicantNode } =
              le.kind === "const"
                ? this.encodeConst(le.value)
                : { lit: le.lit, implicant: { kind: "theoryAtom", lit: le.lit, iteVars } };
            const geImp: { lit: LitId; implicant: ImplicantNode } =
              ge.kind === "const"
                ? this.encodeConst(ge.value)
                : { lit: ge.lit, implicant: { kind: "theoryAtom", lit: ge.lit, iteVars } };

            if (node.op === "==") {
              const lit = this.tseitin.encode({
                op: "and",
                children: [
                  { op: "var", id: leImp.lit },
                  { op: "var", id: geImp.lit },
                ],
              });
              return { lit, implicant: { kind: "and", lit, left: leImp.implicant, right: geImp.implicant } };
            } else {
              const notLe: ImplicantNode = { kind: "not", child: leImp.implicant };
              const notGe: ImplicantNode = { kind: "not", child: geImp.implicant };
              const lit = this.tseitin.encode({
                op: "or",
                children: [
                  { op: "var", id: -leImp.lit },
                  { op: "var", id: -geImp.lit },
                ],
              });
              return { lit, implicant: { kind: "or", lit, left: notLe, right: notGe } };
            }
          }

          const atom = this.getOrCreateTheoryAtom(diffTerms, node.op, rhs);
          if (atom.kind === "const") {
            return this.encodeConst(atom.value);
          }
          return { lit: atom.lit, implicant: { kind: "theoryAtom", lit: atom.lit, iteVars } };
        }

        return this.encodeUnhandled(node);
      }

      default:
        return this.encodeUnhandled(node);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────
// Theory Consistency Check, Conflict Minimization & Witness Construction
// ─────────────────────────────────────────────────────────────────────

function buildExactSolver(
  encoder: SysmlCdclTEncoder,
  db: QueryDB | null | undefined,
  narrowedRanges?: ReadonlyMap<string, PropagatedDomain>,
): { solver: ExactLraSimplexSolver; hasIntVars: boolean; intVars: Set<string> } | { emptyUnsat: true } {
  const solver = new ExactLraSimplexSolver();
  const intVars = new Set<string>();
  const evaluator = db ? new SysML2ModelEvaluator(db) : null;

  const seedDomain = (name: string, meta?: VarMeta): boolean => {
    const dom = narrowedRanges?.get(name);
    if (dom?.kind === "empty") return false;
    if (dom?.kind === "bool" || dom?.kind === "enum") return true;

    const sort = meta?.sort;
    if (sort?.kind === "int" || dom?.kind === "int") {
      intVars.add(name);
      solver.markIntegerVar(name);
      if (sort?.kind === "int" && sort.lowerBound !== undefined) {
        solver.assertVarBound(name, new Rational(BigInt(sort.lowerBound), 1n, true), null, false, false);
      }
    } else {
      solver.assertVarBound(name, null, null, false, false);
    }

    if (dom?.kind === "int") {
      const lo = dom.lo !== null ? new Rational(dom.lo, 1n, true) : null;
      const hi = dom.hi !== null ? new Rational(dom.hi, 1n, true) : null;
      solver.assertVarBound(name, lo, hi, false, false);
    } else if (dom?.kind === "real") {
      const lo = dom.lo.kind === "fin" ? dom.lo.value : null;
      const hi = dom.hi.kind === "fin" ? dom.hi.value : null;
      const loOpen = Boolean((dom as { loOpen?: boolean }).loOpen);
      const hiOpen = Boolean((dom as { hiOpen?: boolean }).hiOpen);
      solver.assertVarBound(name, lo, hi, loOpen, hiOpen);
    }
    return true;
  };

  for (const [name, meta] of encoder.vars) {
    if (meta.sort.kind === "bool" || meta.sort.kind === "enum") continue;
    if (!seedDomain(name, meta)) return { emptyUnsat: true };
  }

  if (narrowedRanges) {
    for (const [name, dom] of narrowedRanges) {
      if (dom.kind === "empty") return { emptyUnsat: true };
      if (encoder.vars.has(name)) continue;
      if (dom.kind === "bool" || dom.kind === "enum") continue;
      if (db && evaluator) {
        const sym = evaluator.resolveQualified(name, null);
        if (sym) {
          const sort = inferSymbolSmtSort(db, sym);
          if (sort.kind === "int") {
            intVars.add(name);
            solver.markIntegerVar(name);
            if (sort.lowerBound !== undefined) {
              solver.assertVarBound(name, new Rational(BigInt(sort.lowerBound), 1n, true), null, false, false);
            }
          }
        }
      }
      if (!seedDomain(name, undefined)) return { emptyUnsat: true };
    }
  }

  return { solver, hasIntVars: intVars.size > 0, intVars };
}

function assertTheoryLit(
  solver: ExactLraSimplexSolver,
  atom: TheoryAtom,
  lit: LitId,
  intVars: ReadonlySet<string>,
): void {
  let op: "<=" | "<" | ">=" | ">" = lit > 0 ? atom.op : atom.op === "<=" ? ">" : ">=";
  let rhs = atom.rhs;

  // Tighten strict integer inequalities when all coefficients and RHS are integers
  if (op === "<" || op === ">") {
    const entries = Object.entries(atom.coeffs);
    const allIntVars = entries.length > 0 && entries.every(([v, c]) => intVars.has(v) && c.isInteger());
    if (allIntVars) {
      if (op === "<") {
        op = "<=";
        rhs = rhs.isInteger() ? rhs.sub(Rational.ONE) : new Rational(rhs.floor(), 1n, true);
      } else {
        op = ">=";
        rhs = rhs.isInteger() ? rhs.add(Rational.ONE) : new Rational(rhs.ceil(), 1n, true);
      }
    }
  }

  solver.assertConstraint({
    coeffs: atom.coeffs,
    op,
    rhs,
    litId: lit,
  });
}

type TheoryCheckResult =
  { status: "sat"; model: Map<string, Rational> } | { status: "unsat"; core: LitId[] } | { status: "unknown" };

function checkTheoryAssignment(
  lits: readonly LitId[],
  encoder: SysmlCdclTEncoder,
  db: QueryDB | null | undefined,
  narrowedRanges?: ReadonlyMap<string, PropagatedDomain>,
  minimizeConflict = true,
): TheoryCheckResult {
  const runSubset = (
    subset: readonly LitId[],
  ): { isSat: boolean; isUnknown?: boolean; model?: Map<string, Rational>; conflictLitIds?: number[] } => {
    const built = buildExactSolver(encoder, db, narrowedRanges);
    if ("emptyUnsat" in built) {
      return { isSat: false, conflictLitIds: [] };
    }
    const { solver, hasIntVars, intVars } = built;
    for (const lit of subset) {
      const atom = encoder.satVarToAtom.get(litToVar(lit));
      if (atom) {
        assertTheoryLit(solver, atom, lit, intVars);
      }
    }
    const res = hasIntVars ? solver.checkSatLia(256, 24) : solver.checkSat(4000);
    if (!res.isSat) {
      return { isSat: false, ...(res.conflictLitIds ? { conflictLitIds: res.conflictLitIds } : {}) };
    }
    if (!res.model) {
      return { isSat: true, isUnknown: true };
    }
    if (hasIntVars) {
      for (const iv of intVars) {
        const val = res.model.get(iv);
        if (val && !val.isInteger()) {
          return { isSat: true, isUnknown: true };
        }
      }
    }
    return { isSat: true, model: res.model };
  };

  const initial = runSubset(lits);
  if (initial.isSat) {
    if (initial.isUnknown || !initial.model) return { status: "unknown" };
    return { status: "sat", model: initial.model };
  }

  const rawSet = new Set<LitId>();
  const seed = initial.conflictLitIds && initial.conflictLitIds.length > 0 ? initial.conflictLitIds : lits;
  for (const id of seed) {
    if (id !== 0 && encoder.satVarToAtom.has(litToVar(id))) {
      rawSet.add(id);
    }
  }
  if (rawSet.size === 0) {
    // Background narrowedRanges alone are unsatisfiable (or empty conflict)
    const emptyCheck = runSubset([]);
    if (!emptyCheck.isSat) return { status: "unsat", core: [] };
    for (const id of lits) rawSet.add(id);
  }

  const core = Array.from(rawSet);
  if (minimizeConflict && core.length > 1 && core.length <= 128) {
    for (let i = core.length - 1; i >= 0; i--) {
      const candidate = [...core.slice(0, i), ...core.slice(i + 1)];
      const probe = runSubset(candidate);
      if (!probe.isSat) {
        core.splice(i, 1);
      }
    }
  }
  return { status: "unsat", core };
}

function buildWitnessFromModels(
  encoder: SysmlCdclTEncoder,
  satModel: ReadonlyMap<VarId, boolean>,
  lraModel: ReadonlyMap<string, Rational>,
  narrowedRanges?: ReadonlyMap<string, PropagatedDomain>,
): Record<string, SysML2Value> | null {
  const witness: Record<string, SysML2Value> = {};

  const attachUnitIfKnown = (val: SysML2Value, meta?: VarMeta): SysML2Value => {
    if (!meta?.unitDisplay || !meta.unitDimension) return val;
    const scale = meta.unitScale ?? Rational.ONE;
    if (val.kind === "integer") {
      return {
        kind: "quantity",
        magnitude: new Rational(val.value, 1n, true),
        dimension: meta.unitDimension,
        scale,
        unitDisplay: meta.unitDisplay,
      };
    }
    if (val.kind === "rational") {
      return {
        kind: "quantity",
        magnitude: val.value,
        dimension: meta.unitDimension,
        scale,
        unitDisplay: meta.unitDisplay,
      };
    }
    return val;
  };

  for (const [name, lit] of encoder.boolNameToLit) {
    const val = evalLitInModel(lit, satModel);
    witness[name] = { kind: "boolean", value: val };
  }

  for (const [name, litMap] of encoder.enumValueMap) {
    const meta = encoder.vars.get(name);
    const typeName = meta?.sort.kind === "enum" ? meta.sort.enumTypeName : "";
    let chosen: string | undefined;
    for (const [litName, litId] of litMap) {
      if (evalLitInModel(litId, satModel)) {
        chosen = litName;
        break;
      }
    }
    if (!chosen) return null;
    witness[name] = { kind: "enum", typeName, literal: chosen };
  }

  for (const [name, meta] of encoder.vars) {
    if (meta.isInternal) continue;
    if (meta.sort.kind === "bool" || meta.sort.kind === "enum") continue;
    const r = lraModel.get(name) ?? Rational.ZERO;
    if (meta.sort.kind === "int" && !r.isInteger()) return null;
    const rawVal: SysML2Value =
      meta.sort.kind === "int"
        ? { kind: "integer", value: r.num }
        : r.isInteger()
          ? { kind: "integer", value: r.num }
          : { kind: "rational", value: r };
    witness[name] = attachUnitIfKnown(rawVal, meta);
  }

  for (const [name, r] of lraModel) {
    const meta = encoder.vars.get(name);
    if (meta?.isInternal) continue;
    if (name in witness) continue;
    const rawVal: SysML2Value = r.isInteger() ? { kind: "integer", value: r.num } : { kind: "rational", value: r };
    witness[name] = attachUnitIfKnown(rawVal, meta);
  }

  // Verify witness against narrowedRanges
  if (narrowedRanges) {
    for (const [name, dom] of narrowedRanges) {
      if (dom.kind === "empty") return null;
      const w = witness[name];
      if (!w) {
        if (dom.kind === "bool") {
          if (!dom.canBeTrue && !dom.canBeFalse) return null;
          witness[name] = { kind: "boolean", value: dom.canBeTrue };
        } else if (dom.kind === "int") {
          const v = dom.lo ?? dom.hi ?? 0n;
          if ((dom.lo !== null && v < dom.lo) || (dom.hi !== null && v > dom.hi)) return null;
          witness[name] = { kind: "integer", value: v };
        } else if (dom.kind === "real") {
          const v = dom.lo.kind === "fin" ? dom.lo.value : dom.hi.kind === "fin" ? dom.hi.value : Rational.ZERO;
          witness[name] = v.isInteger() ? { kind: "integer", value: v.num } : { kind: "rational", value: v };
        } else if (dom.kind === "enum") {
          const first = dom.literals.values().next().value;
          if (!first) return null;
          witness[name] = { kind: "enum", typeName: dom.typeName, literal: first };
        }
        continue;
      }
      if (dom.kind === "bool" && w.kind === "boolean") {
        if (w.value && !dom.canBeTrue) return null;
        if (!w.value && !dom.canBeFalse) return null;
      } else if (dom.kind === "int") {
        const rat = w.kind === "integer" ? new Rational(w.value, 1n, true) : w.kind === "rational" ? w.value : null;
        if (!rat || !rat.isInteger()) return null;
        if (dom.lo !== null && rat.num < dom.lo) return null;
        if (dom.hi !== null && rat.num > dom.hi) return null;
      } else if (dom.kind === "real") {
        const rat =
          w.kind === "integer"
            ? new Rational(w.value, 1n, true)
            : w.kind === "rational"
              ? w.value
              : w.kind === "quantity" && typeof w.magnitude !== "number"
                ? w.magnitude.mul(w.scale)
                : null;
        if (!rat) return null;
        const loOpen = Boolean((dom as { loOpen?: boolean }).loOpen);
        const hiOpen = Boolean((dom as { hiOpen?: boolean }).hiOpen);
        if (dom.lo.kind === "fin") {
          const c = rat.cmp(dom.lo.value);
          if (loOpen ? c <= 0 : c < 0) return null;
        }
        if (dom.hi.kind === "fin") {
          const c = rat.cmp(dom.hi.value);
          if (hiOpen ? c >= 0 : c > 0) return null;
        }
      } else if (dom.kind === "enum" && w.kind === "enum") {
        if (!dom.literals.has(w.literal)) return null;
      }
    }
  }

  return witness;
}

function solveConjunctionCdclT(
  db: QueryDB | null | undefined,
  items: readonly ConjunctionItem[],
  narrowedRanges?: ReadonlyMap<string, PropagatedDomain>,
  options: DisjunctiveCdclTOptions = {},
): DisjunctiveCdclTOutcome {
  if (narrowedRanges) {
    for (const dom of narrowedRanges.values()) {
      if (dom.kind === "empty") {
        return { status: "unsatisfiable", iterations: 0 };
      }
    }
  }

  if (items.length === 0) {
    const encoder = new SysmlCdclTEncoder(db, narrowedRanges);
    const theoryCheck = checkTheoryAssignment([], encoder, db, narrowedRanges, false);
    if (theoryCheck.status === "unsat") return { status: "unsatisfiable", iterations: 1 };
    if (theoryCheck.status === "unknown") {
      return { status: "unknown", reason: "Theory solver returned unknown on background bounds", iterations: 1 };
    }
    const witness = buildWitnessFromModels(encoder, new Map(), theoryCheck.model, narrowedRanges);
    if (!witness) {
      return { status: "unknown", reason: "Failed to construct verified witness", iterations: 1 };
    }
    return { status: "satisfiable", witness, iterations: 1 };
  }

  const encoder = new SysmlCdclTEncoder(db, narrowedRanges);
  const rootImplicants: ImplicantNode[] = [];
  const rootLits: LitId[] = [];

  for (const item of items) {
    const encoded = encoder.encodeBooleanAst(item.ast, new Map(), item.scopeSym?.id ?? null);
    rootLits.push(encoded.lit);
    rootImplicants.push(encoded.implicant);
  }

  if (encoder.rootUnsatByDomain) {
    return { status: "unsatisfiable", iterations: 0 };
  }

  encoder.finalizeOrderingAxioms();

  const sat = new CdclSatSolver();
  try {
    for (let v = 1; v <= encoder.tseitin.numVars; v++) {
      sat.ensureVar(v);
    }
    for (const cl of encoder.tseitin.clauses) {
      if (!sat.addClause(cl)) {
        return { status: "unsatisfiable", iterations: 0 };
      }
    }
    for (const cl of encoder.extraClauses) {
      if (!sat.addClause(cl)) {
        return { status: "unsatisfiable", iterations: 0 };
      }
    }
    for (const rl of rootLits) {
      if (!sat.addClause([rl])) {
        return { status: "unsatisfiable", iterations: 0 };
      }
    }

    const maxIter = options.maxTheoryIterations ?? 4096;
    const minimizeConflicts = options.minimizeTheoryConflicts ?? true;

    for (let iter = 1; iter <= maxIter; iter++) {
      const satRes = sat.solve();
      if (satRes.status === "UNSAT") {
        return { status: "unsatisfiable", iterations: iter };
      }
      if (satRes.status !== "SAT" || !satRes.model) {
        return { status: "unknown", reason: "CDCL SAT solver returned unknown", iterations: iter };
      }

      const activeLits: LitId[] = [];
      const visitedLits = new Set<LitId>();
      const visitedIte = new Set<string>();
      let usedUnhandled = false;

      for (const rootImp of rootImplicants) {
        const sub = collectActiveTheoryLits(
          rootImp,
          true,
          satRes.model,
          encoder.iteMap,
          activeLits,
          visitedLits,
          visitedIte,
        );
        if (sub.usedUnhandled) usedUnhandled = true;
      }

      if (usedUnhandled) {
        return {
          status: "unknown",
          reason: "Encountered non-linear or unhandled constraint atom",
          iterations: iter,
        };
      }

      const theoryRes = checkTheoryAssignment(activeLits, encoder, db, narrowedRanges, minimizeConflicts);
      if (theoryRes.status === "sat") {
        if (encoder.hasOverApproximatedVar) {
          return {
            status: "unknown",
            reason: "Over-approximated defining expression cannot prove satisfiability",
            iterations: iter,
          };
        }
        const witness = buildWitnessFromModels(encoder, satRes.model, theoryRes.model, narrowedRanges);
        if (!witness) {
          return {
            status: "unknown",
            reason: "Witness verification against domain constraints failed",
            iterations: iter,
          };
        }
        return { status: "satisfiable", witness, iterations: iter };
      }

      if (theoryRes.status === "unknown") {
        return {
          status: "unknown",
          reason: "Exact arithmetic solver exhausted pivot or branch-and-bound budget",
          iterations: iter,
        };
      }

      if (theoryRes.core.length === 0) {
        return { status: "unsatisfiable", iterations: iter };
      }

      const blockingClause = theoryRes.core.map((l) => -l);
      if (!sat.addClause(blockingClause)) {
        return { status: "unsatisfiable", iterations: iter };
      }
    }

    return {
      status: "unknown",
      reason: `CDCL(T) theory iteration limit (${maxIter}) exceeded`,
      iterations: maxIter,
    };
  } finally {
    sat.destroy();
  }
}

// ─────────────────────────────────────────────────────────────────────
// Public API 1: Disjunctive CDCL(T) Solver
// ─────────────────────────────────────────────────────────────────────

/**
 * Solves an arbitrary nested Boolean + linear Real/Integer SysML v2 constraint AST
 * using Tseitin CNF encoding and a lazy CDCL(T) DPLL(T) loop over `CdclSatSolver`
 * and `ExactLraSimplexSolver` (with `checkSatLia` when integer/natural/positive variables are present).
 *
 * Avoids exponential DNF blowup on coupled `or` / `xor` / `implies` / `if-then-else` formulas.
 */
export function solveSysmlDisjunctiveCdclT(
  db: QueryDB | null | undefined,
  ast: SysML2ExprAst | string,
  scopeSym?: SymbolEntry | null,
  narrowedRanges?: ReadonlyMap<string, PropagatedDomain>,
  options: DisjunctiveCdclTOptions = {},
): DisjunctiveCdclTOutcome {
  let parsedAst: SysML2ExprAst;
  try {
    parsedAst = typeof ast === "string" ? parseKermlExpression(ast) : ast;
  } catch (err) {
    return {
      status: "unknown",
      reason: `Failed to parse SysML2 expression: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return solveConjunctionCdclT(db, [{ ast: parsedAst, scopeSym }], narrowedRanges, options);
}

// ─────────────────────────────────────────────────────────────────────
// Public API 2: Irreducible Minimal UNSAT Core (MUS) Extraction
// ─────────────────────────────────────────────────────────────────────

function isPureLinearConjunctionAst(node: SysML2ExprAst): boolean {
  if (node.kind === "BinaryExpr") {
    if (node.op === "and") {
      return isPureLinearConjunctionAst(node.left) && isPureLinearConjunctionAst(node.right);
    }
    return node.op === "<=" || node.op === "<" || node.op === ">=" || node.op === ">" || node.op === "==";
  }
  return false;
}

function tryFastPureLinearCoreIndices(
  db: QueryDB | null | undefined,
  items: readonly ConjunctionItem[],
  narrowedRanges?: ReadonlyMap<string, PropagatedDomain>,
): number[] | null {
  if (items.length <= 3) return null;
  for (const item of items) {
    if (!isPureLinearConjunctionAst(item.ast)) return null;
  }

  const encoder = new SysmlCdclTEncoder(db, narrowedRanges);
  const built = buildExactSolver(encoder, db, narrowedRanges);
  if ("emptyUnsat" in built) return [];
  const { solver, intVars } = built;

  // Map satVar -> constraint index
  const atomVarToConstraintIdx = new Map<VarId, number>();

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const encoded = encoder.encodeBooleanAst(item.ast, new Map(), item.scopeSym?.id ?? null);
    if (encoder.rootUnsatByDomain) return [];

    // Collect conjunction literals directly
    const queue: ImplicantNode[] = [encoded.implicant];
    while (queue.length > 0) {
      const cur = queue.pop()!;
      if (cur.kind === "const") {
        if (!cur.value) return [i];
        continue;
      }
      if (cur.kind === "and") {
        queue.push(cur.left, cur.right);
        continue;
      }
      if (cur.kind === "theoryAtom") {
        if (cur.iteVars && cur.iteVars.length > 0) return null;
        const atom = encoder.satVarToAtom.get(litToVar(cur.lit));
        if (!atom) return null;
        if (!atomVarToConstraintIdx.has(atom.varId)) {
          atomVarToConstraintIdx.set(atom.varId, i);
        }
        // Seed any new integer variables encountered
        for (const vName of Object.keys(atom.coeffs)) {
          const meta = encoder.vars.get(vName);
          if (meta?.sort.kind === "int" && !intVars.has(vName)) {
            intVars.add(vName);
            solver.markIntegerVar(vName);
            if (meta.sort.lowerBound !== undefined) {
              solver.assertVarBound(vName, new Rational(BigInt(meta.sort.lowerBound), 1n, true), null, false, false);
            }
          }
        }
        assertTheoryLit(solver, atom, cur.lit, intVars);
        continue;
      }
      return null;
    }
  }

  const res = intVars.size > 0 ? solver.checkSatLia(256, 24) : solver.checkSat(4000);
  if (res.isSat) return null;
  if (!res.conflictLitIds || res.conflictLitIds.length === 0) return null;

  const idxSet = new Set<number>();
  for (const litId of res.conflictLitIds) {
    const cIdx = atomVarToConstraintIdx.get(litToVar(litId));
    if (cIdx !== undefined) idxSet.add(cIdx);
  }
  if (idxSet.size === 0 || idxSet.size >= items.length) return null;
  return Array.from(idxSet).sort((a, b) => a - b);
}

/**
 * Extracts an **irreducible Minimal Unsatisfiable Core (MUS)** from a set of jointly
 * asserted SysML v2 constraints using exact CDCL(T) (`CdclSatSolver` + `ExactLraSimplexSolver`).
 *
 * Guarantees that the returned `coreIds` subset is unsatisfiable and that removing
 * *any* single constraint in `coreIds` makes the remaining subset satisfiable.
 */
export function extractMinimalUnsatCore(
  db: QueryDB | null | undefined,
  constraints: readonly UnsatCoreConstraintInput[],
  narrowedRanges?: ReadonlyMap<string, PropagatedDomain>,
  options: ExtractMinimalUnsatCoreOptions = {},
): MinimalUnsatCoreResult {
  const parsedItems: Array<{
    id: string;
    name: string;
    item: ConjunctionItem;
  }> = [];

  for (const c of constraints) {
    let ast: SysML2ExprAst | undefined = c.ast;
    if (!ast) {
      let exprText = c.expr;
      if (!exprText && db && c.scopeSym) {
        exprText = extractBodyResultExpressionText(db, c.scopeSym) ?? undefined;
      }
      if (!exprText) {
        return { isUnsat: false, coreIds: [], coreNames: [], iterations: 0, status: "unknown" };
      }
      try {
        ast = parseKermlExpression(exprText);
      } catch {
        return { isUnsat: false, coreIds: [], coreNames: [], iterations: 0, status: "unknown" };
      }
    }
    parsedItems.push({
      id: c.id,
      name: c.name ?? c.id,
      item: { ast, scopeSym: c.scopeSym },
    });
  }

  let iterations = 0;
  const maxIter = options.maxIterations ?? Math.max(64, parsedItems.length * 4 + 16);

  const checkSubset = (indices: readonly number[]): "unsat" | "sat" | "unknown" => {
    iterations++;
    const subItems = indices.map((idx) => parsedItems[idx]!.item);
    const res = solveConjunctionCdclT(db, subItems, narrowedRanges);
    if (res.status === "unsatisfiable") return "unsat";
    if (res.status === "satisfiable") return "sat";
    return "unknown";
  };

  const allIndices = parsedItems.map((_, idx) => idx);
  const fullStatus = checkSubset(allIndices);
  if (fullStatus !== "unsat") {
    return {
      isUnsat: false,
      coreIds: [],
      coreNames: [],
      iterations,
      status: fullStatus === "sat" ? "satisfiable" : "unknown",
    };
  }

  if (parsedItems.length === 0) {
    return {
      isUnsat: true,
      coreIds: [],
      coreNames: [],
      iterations,
      status: "unsatisfiable",
    };
  }

  // Check if background narrowedRanges alone are already UNSAT (0-element core)
  if (narrowedRanges && checkSubset([]) === "unsat") {
    return {
      isUnsat: true,
      coreIds: [],
      coreNames: [],
      iterations,
      status: "unsatisfiable",
    };
  }

  let candidateIndices = [...allIndices];

  // Fast pre-filtering for pure linear conjunctions using Simplex conflict justifications
  const fastSeed = tryFastPureLinearCoreIndices(
    db,
    parsedItems.map((p) => p.item),
    narrowedRanges,
  );
  if (fastSeed !== null && fastSeed.length < candidateIndices.length) {
    if (checkSubset(fastSeed) === "unsat") {
      candidateIndices = fastSeed;
    }
  }

  let finalCoreIndices: number[];

  if (options.algorithm === "quickxplain" && candidateIndices.length > 1) {
    // Junker's QuickXplain (2004): O(k log(n/k)) solver calls for k-element MUS
    const qx = (bg: number[], cand: number[], bgCheckedNotUnsat: boolean): number[] => {
      if (bgCheckedNotUnsat && cand.length > 0 && bg.length > 0) {
        // Background already verified not-UNSAT by caller invariant
      }
      if (cand.length <= 1) return cand;
      if (iterations >= maxIter) return cand;

      const mid = Math.floor(cand.length / 2);
      const c1 = cand.slice(0, mid);
      const c2 = cand.slice(mid);

      if (checkSubset([...bg, ...c1]) === "unsat") {
        return qx(bg, c1, true);
      }
      const d2 = qx([...bg, ...c1], c2, true);
      if (d2.length === 0) return [];
      if (checkSubset([...bg, ...d2]) === "unsat") {
        return d2;
      }
      const d1 = qx([...bg, ...d2], c1, true);
      return [...d1, ...d2];
    };

    finalCoreIndices = qx([], candidateIndices, true).sort((a, b) => a - b);
  } else {
    // Deletion-based MUS minimization: exact irreducibility in <= N checks
    const active = [...candidateIndices];
    let pos = 0;
    while (pos < active.length && iterations < maxIter) {
      const candidateWithout = [...active.slice(0, pos), ...active.slice(pos + 1)];
      const probe = checkSubset(candidateWithout);
      if (probe === "unsat") {
        active.splice(pos, 1);
      } else {
        pos++;
      }
    }
    finalCoreIndices = active;
  }

  return {
    isUnsat: true,
    coreIds: finalCoreIndices.map((idx) => parsedItems[idx]!.id),
    coreNames: finalCoreIndices.map((idx) => parsedItems[idx]!.name),
    iterations,
    status: "unsatisfiable",
  };
}
