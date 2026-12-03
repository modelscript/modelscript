// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Exact-Rational Bidirectional Interval Constraint Propagator (`--ranges`).
 *
 * Implements sound outward-rounded interval domains over:
 * - Reals (`[Rational | -∞, Rational | +∞]`, capped at 1024 bits with outward widening)
 * - Integers (`[bigint | -∞, bigint | +∞]`)
 * - 3-valued Booleans (`{true, false, both, empty}`)
 * - Finite Enumerations (`Set<literal>`)
 *
 * Jointly narrows domains across asserted SysML v2 constraints to settle linear bounds,
 * enum disequalities, and empty-domain contradictions before dispatching residual queries to SMT.
 */

import { Rational, type RationalFormatMode } from "@modelscript/runtime";
import { computeExactUnitScale, type DimensionVector } from "./dimensions.js";
import { parseKermlExpression, type ConstraintVerdict, type SysML2ExprAst } from "./evaluator.js";
import { fromNumberLiteralText, toRational } from "./exact-value.js";

const MAX_ENDPOINT_BITS = 1024;

export type ExtVal = { kind: "negInf" } | { kind: "posInf" } | { kind: "fin"; value: Rational };

export type PropagatedDomain =
  | { kind: "empty" }
  | { kind: "real"; lo: ExtVal; hi: ExtVal; unitDisplay?: string | undefined; dimension?: DimensionVector | undefined }
  | { kind: "int"; lo: bigint | null; hi: bigint | null }
  | { kind: "bool"; canBeTrue: boolean; canBeFalse: boolean }
  | { kind: "enum"; typeName: string; literals: Set<string> };

export interface IntervalConstraintInput {
  id: string;
  name?: string | undefined;
  expression: string;
  ast?: SysML2ExprAst | undefined;
  asserted?: boolean | undefined;
}

export interface PropagatedConstraintVerdict {
  id: string;
  verdict: ConstraintVerdict;
  reason: string;
  touchesOverApproximation: boolean;
}

export interface IntervalPropagationResult {
  domains: Map<string, PropagatedDomain>;
  verdicts: PropagatedConstraintVerdict[];
  emptyVariables: Set<string>;
}

const NEG_INF: ExtVal = { kind: "negInf" };
const POS_INF: ExtVal = { kind: "posInf" };

function fin(value: Rational): ExtVal {
  if (value.bitLength() <= MAX_ENDPOINT_BITS) return { kind: "fin", value };
  const f = value.toNumber();
  if (!Number.isFinite(f)) return f < 0 ? NEG_INF : POS_INF;
  return { kind: "fin", value: Rational.fromNumber(f) };
}

function widenLower(v: ExtVal): ExtVal {
  if (v.kind !== "fin" || v.value.bitLength() <= MAX_ENDPOINT_BITS) return v;
  const f = v.value.toNumber();
  if (!Number.isFinite(f) || f === -Infinity) return NEG_INF;
  const r = Rational.fromNumber(f);
  if (r.cmp(v.value) <= 0) return { kind: "fin", value: r };
  const eps = Math.max(1e-12, Math.abs(f) * 1e-12);
  return { kind: "fin", value: Rational.fromNumber(f - eps) };
}

function widenUpper(v: ExtVal): ExtVal {
  if (v.kind !== "fin" || v.value.bitLength() <= MAX_ENDPOINT_BITS) return v;
  const f = v.value.toNumber();
  if (!Number.isFinite(f) || f === Infinity) return POS_INF;
  const r = Rational.fromNumber(f);
  if (r.cmp(v.value) >= 0) return { kind: "fin", value: r };
  const eps = Math.max(1e-12, Math.abs(f) * 1e-12);
  return { kind: "fin", value: Rational.fromNumber(f + eps) };
}

function cmpExt(a: ExtVal, b: ExtVal): number {
  if (a.kind === b.kind) {
    if (a.kind !== "fin") return 0;
    return a.value.cmp((b as { kind: "fin"; value: Rational }).value);
  }
  if (a.kind === "negInf" || b.kind === "posInf") return -1;
  return 1;
}

function maxExt(a: ExtVal, b: ExtVal): ExtVal {
  return cmpExt(a, b) >= 0 ? a : b;
}

function minExt(a: ExtVal, b: ExtVal): ExtVal {
  return cmpExt(a, b) <= 0 ? a : b;
}

function negExt(a: ExtVal): ExtVal {
  if (a.kind === "negInf") return POS_INF;
  if (a.kind === "posInf") return NEG_INF;
  return { kind: "fin", value: a.value.neg() };
}

function addExt(a: ExtVal, b: ExtVal): ExtVal {
  if (a.kind === "fin" && b.kind === "fin") return { kind: "fin", value: a.value.add(b.value) };
  if (a.kind === "negInf" || b.kind === "negInf") return NEG_INF;
  return POS_INF;
}

function mulExt(a: ExtVal, b: ExtVal): ExtVal {
  if (a.kind === "fin" && a.value.isZero()) return fin(Rational.ZERO);
  if (b.kind === "fin" && b.value.isZero()) return fin(Rational.ZERO);
  if (a.kind === "fin" && b.kind === "fin") return { kind: "fin", value: a.value.mul(b.value) };
  const aNeg = a.kind === "negInf" || (a.kind === "fin" && a.value.isNegative());
  const bNeg = b.kind === "negInf" || (b.kind === "fin" && b.value.isNegative());
  return aNeg !== bNeg ? NEG_INF : POS_INF;
}

function makeReal(lo: ExtVal, hi: ExtVal, unitDisplay?: string, dimension?: DimensionVector): PropagatedDomain {
  const wLo = widenLower(lo);
  const wHi = widenUpper(hi);
  if (cmpExt(wLo, wHi) > 0) return { kind: "empty" };
  return {
    kind: "real",
    lo: wLo,
    hi: wHi,
    ...(unitDisplay ? { unitDisplay } : {}),
    ...(dimension ? { dimension } : {}),
  };
}

function makeInt(lo: bigint | null, hi: bigint | null): PropagatedDomain {
  if (lo !== null && hi !== null && lo > hi) return { kind: "empty" };
  return { kind: "int", lo, hi };
}

function domainToReal(d: PropagatedDomain): { kind: "real"; lo: ExtVal; hi: ExtVal } | null {
  if (d.kind === "real") return d;
  if (d.kind === "int") {
    return {
      kind: "real",
      lo: d.lo === null ? NEG_INF : fin(new Rational(d.lo, 1n, true)),
      hi: d.hi === null ? POS_INF : fin(new Rational(d.hi, 1n, true)),
    };
  }
  return null;
}

function intersectDomain(a: PropagatedDomain, b: PropagatedDomain): PropagatedDomain {
  if (a.kind === "empty" || b.kind === "empty") return { kind: "empty" };
  if (a.kind === "bool" && b.kind === "bool") {
    const t = a.canBeTrue && b.canBeTrue;
    const f = a.canBeFalse && b.canBeFalse;
    return !t && !f ? { kind: "empty" } : { kind: "bool", canBeTrue: t, canBeFalse: f };
  }
  if (a.kind === "enum" && b.kind === "enum") {
    const lits = new Set<string>();
    for (const l of a.literals) {
      if (b.literals.has(l)) lits.add(l);
    }
    return lits.size === 0 ? { kind: "empty" } : { kind: "enum", typeName: a.typeName, literals: lits };
  }
  if (a.kind === "int" && (b.kind === "int" || b.kind === "real")) {
    const bLo = b.kind === "int" ? b.lo : b.lo.kind === "fin" ? b.lo.value.ceil() : null;
    const bHi = b.kind === "int" ? b.hi : b.hi.kind === "fin" ? b.hi.value.floor() : null;
    const lo = a.lo === null ? bLo : bLo === null ? a.lo : a.lo > bLo ? a.lo : bLo;
    const hi = a.hi === null ? bHi : bHi === null ? a.hi : a.hi < bHi ? a.hi : bHi;
    return makeInt(lo, hi);
  }
  const ar = domainToReal(a);
  const br = domainToReal(b);
  if (ar && br) {
    const unit = a.kind === "real" ? a.unitDisplay : b.kind === "real" ? b.unitDisplay : undefined;
    const dim = a.kind === "real" ? a.dimension : b.kind === "real" ? b.dimension : undefined;
    return makeReal(maxExt(ar.lo, br.lo), minExt(ar.hi, br.hi), unit, dim);
  }
  return a;
}

function domainsEqual(a: PropagatedDomain, b: PropagatedDomain): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "empty") return true;
  if (a.kind === "bool" && b.kind === "bool") return a.canBeTrue === b.canBeTrue && a.canBeFalse === b.canBeFalse;
  if (a.kind === "int" && b.kind === "int") return a.lo === b.lo && a.hi === b.hi;
  if (a.kind === "real" && b.kind === "real") return cmpExt(a.lo, b.lo) === 0 && cmpExt(a.hi, b.hi) === 0;
  if (a.kind === "enum" && b.kind === "enum") {
    if (a.literals.size !== b.literals.size) return false;
    for (const l of a.literals) if (!b.literals.has(l)) return false;
    return true;
  }
  return false;
}

export function formatPropagatedDomain(d: PropagatedDomain, fmt: RationalFormatMode = "exact"): string {
  if (d.kind === "empty") return "∅";
  if (d.kind === "bool") {
    if (d.canBeTrue && d.canBeFalse) return "{false, true}";
    return d.canBeTrue ? "true" : "false";
  }
  if (d.kind === "enum") {
    return `{${Array.from(d.literals).join(", ")}}`;
  }
  if (d.kind === "int") {
    const loStr = d.lo === null ? "-∞" : d.lo.toString();
    const hiStr = d.hi === null ? "+∞" : d.hi.toString();
    return `[${loStr}, ${hiStr}]`;
  }
  const fmtExt = (e: ExtVal): string => {
    if (e.kind === "negInf") return "-∞";
    if (e.kind === "posInf") return "+∞";
    return e.value.format(fmt);
  };
  const unitSuffix = d.unitDisplay ? ` [${d.unitDisplay}]` : "";
  return `[${fmtExt(d.lo)}, ${fmtExt(d.hi)}]${unitSuffix}`;
}

function collectAstVars(node: SysML2ExprAst, out = new Set<string>()): Set<string> {
  if (node.kind === "Identifier") out.add(node.name);
  else if (node.kind === "UnaryExpr") collectAstVars(node.operand, out);
  else if (node.kind === "BinaryExpr") {
    collectAstVars(node.left, out);
    collectAstVars(node.right, out);
  } else if (node.kind === "QuantityExpr") collectAstVars(node.expr, out);
  else if (node.kind === "ConditionalExpr") {
    collectAstVars(node.condition, out);
    collectAstVars(node.thenExpr, out);
    collectAstVars(node.elseExpr, out);
  }
  return out;
}

/** Evaluates forward interval enclosure of an AST node over current domains. */
export function evalAstInterval(
  node: SysML2ExprAst,
  domains: ReadonlyMap<string, PropagatedDomain>,
): PropagatedDomain | null {
  switch (node.kind) {
    case "NumberLiteral": {
      const v = node.raw ? fromNumberLiteralText(node.raw) : null;
      if (v && v.kind === "integer") return makeInt(v.value, v.value);
      const r = v ? toRational(v) : Rational.fromNumber(node.value);
      if (!r) return null;
      return makeReal(fin(r), fin(r));
    }
    case "BooleanLiteral":
      return { kind: "bool", canBeTrue: node.value, canBeFalse: !node.value };
    case "Identifier": {
      if (domains.has(node.name)) return domains.get(node.name)!;
      if (node.name.includes("::")) {
        const parts = node.name.split("::");
        const lit = parts.pop()!;
        const typeName = parts.join("::");
        for (const d of domains.values()) {
          if (d.kind === "enum" && d.literals.has(lit)) {
            return { kind: "enum", typeName: d.typeName || typeName, literals: new Set([lit]) };
          }
        }
        return { kind: "enum", typeName, literals: new Set([lit]) };
      }
      return { kind: "real", lo: NEG_INF, hi: POS_INF };
    }
    case "QuantityExpr": {
      const inner = evalAstInterval(node.expr, domains);
      const unit = computeExactUnitScale(node.unitText);
      if (!inner || !unit) return inner;
      const r = domainToReal(inner);
      if (!r) return null;
      const scaleExt = fin(unit.scale);
      const sLo = mulExt(r.lo, scaleExt);
      const sHi = mulExt(r.hi, scaleExt);
      return makeReal(minExt(sLo, sHi), maxExt(sLo, sHi), unit.display, unit.dimension);
    }
    case "UnaryExpr": {
      const sub = evalAstInterval(node.operand, domains);
      if (!sub) return null;
      if (sub.kind === "empty") return sub;
      if (node.op === "not") {
        if (sub.kind !== "bool") return null;
        return { kind: "bool", canBeTrue: sub.canBeFalse, canBeFalse: sub.canBeTrue };
      }
      if (node.op === "-") {
        if (sub.kind === "int") {
          return makeInt(sub.hi === null ? null : -sub.hi, sub.lo === null ? null : -sub.lo);
        }
        if (sub.kind === "real") return makeReal(negExt(sub.hi), negExt(sub.lo), sub.unitDisplay, sub.dimension);
      }
      return sub;
    }
    case "BinaryExpr": {
      if (node.op === "and" || node.op === "or" || node.op === "implies" || node.op === "xor") {
        const l = evalAstInterval(node.left, domains);
        const r = evalAstInterval(node.right, domains);
        if (!l || !r) return null;
        if (l.kind === "empty" || r.kind === "empty") return { kind: "empty" };
        if (l.kind !== "bool" || r.kind !== "bool") return null;
        if (node.op === "and") {
          return {
            kind: "bool",
            canBeTrue: l.canBeTrue && r.canBeTrue,
            canBeFalse: l.canBeFalse || r.canBeFalse,
          };
        }
        if (node.op === "or") {
          return {
            kind: "bool",
            canBeTrue: l.canBeTrue || r.canBeTrue,
            canBeFalse: l.canBeFalse && r.canBeFalse,
          };
        }
        if (node.op === "implies") {
          return {
            kind: "bool",
            canBeTrue: l.canBeFalse || r.canBeTrue,
            canBeFalse: l.canBeTrue && r.canBeFalse,
          };
        }
        return {
          kind: "bool",
          canBeTrue: (l.canBeTrue && r.canBeFalse) || (l.canBeFalse && r.canBeTrue),
          canBeFalse: (l.canBeTrue && r.canBeTrue) || (l.canBeFalse && r.canBeFalse),
        };
      }

      const l = evalAstInterval(node.left, domains);
      const r = evalAstInterval(node.right, domains);
      if (!l || !r) return null;
      if (l.kind === "empty" || r.kind === "empty") return { kind: "empty" };

      if (node.op === "+" || node.op === "-" || node.op === "*") {
        const lr = domainToReal(l);
        const rr = domainToReal(r);
        if (!lr || !rr) return null;
        if (node.op === "+") return makeReal(addExt(lr.lo, rr.lo), addExt(lr.hi, rr.hi));
        if (node.op === "-") return makeReal(addExt(lr.lo, negExt(rr.hi)), addExt(lr.hi, negExt(rr.lo)));
        const ps = [mulExt(lr.lo, rr.lo), mulExt(lr.lo, rr.hi), mulExt(lr.hi, rr.lo), mulExt(lr.hi, rr.hi)];
        let lo = ps[0]!;
        let hi = ps[0]!;
        for (let i = 1; i < 4; i++) {
          lo = minExt(lo, ps[i]!);
          hi = maxExt(hi, ps[i]!);
        }
        return makeReal(lo, hi);
      }

      if (node.op === "/" && r.kind !== "bool" && r.kind !== "enum") {
        const lr = domainToReal(l);
        const rr = domainToReal(r);
        if (!lr || !rr) return null;
        // Sound division only if 0 is strictly outside denominator
        const zero = fin(Rational.ZERO);
        if (cmpExt(rr.lo, zero) <= 0 && cmpExt(rr.hi, zero) >= 0) {
          return { kind: "real", lo: NEG_INF, hi: POS_INF };
        }
        const inv = (e: ExtVal): ExtVal => {
          if (e.kind !== "fin") return fin(Rational.ZERO);
          return fin(Rational.ONE.div(e.value));
        };
        const rInvLo = inv(rr.hi);
        const rInvHi = inv(rr.lo);
        const ps = [mulExt(lr.lo, rInvLo), mulExt(lr.lo, rInvHi), mulExt(lr.hi, rInvLo), mulExt(lr.hi, rInvHi)];
        let lo = ps[0]!;
        let hi = ps[0]!;
        for (let i = 1; i < 4; i++) {
          lo = minExt(lo, ps[i]!);
          hi = maxExt(hi, ps[i]!);
        }
        return makeReal(lo, hi);
      }

      if (
        node.op === "<=" ||
        node.op === "<" ||
        node.op === ">=" ||
        node.op === ">" ||
        node.op === "==" ||
        node.op === "!="
      ) {
        if (l.kind === "enum" && r.kind === "enum") {
          let overlap = false;
          for (const lit of l.literals) if (r.literals.has(lit)) overlap = true;
          const exactSame = l.literals.size === 1 && r.literals.size === 1 && overlap;
          if (node.op === "==") return { kind: "bool", canBeTrue: overlap, canBeFalse: !exactSame };
          if (node.op === "!=") return { kind: "bool", canBeTrue: !exactSame, canBeFalse: overlap };
          return null;
        }
        const lr = domainToReal(l);
        const rr = domainToReal(r);
        if (!lr || !rr) return null;
        switch (node.op) {
          case "<=":
            return {
              kind: "bool",
              canBeTrue: cmpExt(lr.lo, rr.hi) <= 0,
              canBeFalse: cmpExt(lr.hi, rr.lo) > 0,
            };
          case "<":
            return {
              kind: "bool",
              canBeTrue: cmpExt(lr.lo, rr.hi) < 0,
              canBeFalse: cmpExt(lr.hi, rr.lo) >= 0,
            };
          case ">=":
            return {
              kind: "bool",
              canBeTrue: cmpExt(lr.hi, rr.lo) >= 0,
              canBeFalse: cmpExt(lr.lo, rr.hi) < 0,
            };
          case ">":
            return {
              kind: "bool",
              canBeTrue: cmpExt(lr.hi, rr.lo) > 0,
              canBeFalse: cmpExt(lr.lo, rr.hi) <= 0,
            };
          case "==": {
            const disjoint = cmpExt(lr.hi, rr.lo) < 0 || cmpExt(rr.hi, lr.lo) < 0;
            const singletonEqual =
              lr.lo.kind === "fin" &&
              lr.hi.kind === "fin" &&
              rr.lo.kind === "fin" &&
              rr.hi.kind === "fin" &&
              lr.lo.value.equals(lr.hi.value) &&
              rr.lo.value.equals(rr.hi.value) &&
              lr.lo.value.equals(rr.lo.value);
            return { kind: "bool", canBeTrue: !disjoint, canBeFalse: !singletonEqual };
          }
          case "!=": {
            const disjoint = cmpExt(lr.hi, rr.lo) < 0 || cmpExt(rr.hi, lr.lo) < 0;
            const singletonEqual =
              lr.lo.kind === "fin" &&
              lr.hi.kind === "fin" &&
              rr.lo.kind === "fin" &&
              rr.hi.kind === "fin" &&
              lr.lo.value.equals(lr.hi.value) &&
              rr.lo.value.equals(rr.hi.value) &&
              lr.lo.value.equals(rr.lo.value);
            return { kind: "bool", canBeTrue: !singletonEqual, canBeFalse: !disjoint };
          }
        }
      }
      return null;
    }
    default:
      return null;
  }
}

function flipOp(op: "<=" | "<" | ">=" | ">" | "==" | "!="): "<=" | "<" | ">=" | ">" | "==" | "!=" {
  switch (op) {
    case "<=":
      return ">";
    case "<":
      return ">=";
    case ">=":
      return "<";
    case ">":
      return "<=";
    case "==":
      return "!=";
    case "!=":
      return "==";
  }
}

/** Contracts variable domains in-place for a single asserted boolean AST node. */
function contractAssertedAst(
  node: SysML2ExprAst,
  expectedTrue: boolean,
  domains: Map<string, PropagatedDomain>,
): boolean {
  let changed = false;

  const narrowVar = (varName: string, constraintDomain: PropagatedDomain) => {
    const cur = domains.get(varName) ?? { kind: "real", lo: NEG_INF, hi: POS_INF };
    const next = intersectDomain(cur, constraintDomain);
    if (!domainsEqual(cur, next)) {
      domains.set(varName, next);
      changed = true;
    }
  };

  if (node.kind === "UnaryExpr" && node.op === "not") {
    return contractAssertedAst(node.operand, !expectedTrue, domains);
  }
  if (node.kind === "Identifier") {
    narrowVar(node.name, { kind: "bool", canBeTrue: expectedTrue, canBeFalse: !expectedTrue });
    return changed;
  }
  if (node.kind === "BinaryExpr") {
    if ((node.op === "and" && expectedTrue) || (node.op === "or" && !expectedTrue)) {
      if (contractAssertedAst(node.left, expectedTrue, domains)) changed = true;
      if (contractAssertedAst(node.right, expectedTrue, domains)) changed = true;
      return changed;
    }
    if (node.op === "implies" && !expectedTrue) {
      if (contractAssertedAst(node.left, true, domains)) changed = true;
      if (contractAssertedAst(node.right, false, domains)) changed = true;
      return changed;
    }

    if (
      node.op === "<=" ||
      node.op === "<" ||
      node.op === ">=" ||
      node.op === ">" ||
      node.op === "==" ||
      node.op === "!="
    ) {
      const op = expectedTrue ? node.op : flipOp(node.op);
      const lDom = evalAstInterval(node.left, domains);
      const rDom = evalAstInterval(node.right, domains);
      if (!lDom || !rDom) return changed;

      // Enum disequality/equality contraction
      if (node.left.kind === "Identifier" && rDom.kind === "enum" && lDom.kind === "enum") {
        if (op === "==") narrowVar(node.left.name, rDom);
        else if (op === "!=" && rDom.literals.size === 1) {
          const excl = Array.from(rDom.literals)[0]!;
          const rem = new Set(Array.from(lDom.literals).filter((x) => x !== excl));
          narrowVar(
            node.left.name,
            rem.size === 0 ? { kind: "empty" } : { kind: "enum", typeName: lDom.typeName, literals: rem },
          );
        }
        return changed;
      }

      const lr = domainToReal(lDom);
      const rr = domainToReal(rDom);
      if (!lr || !rr) return changed;

      // Contract direct variable or `var + c` / `c * var`
      const applyUpper = (target: SysML2ExprAst, bound: ExtVal, strict: boolean) => {
        if (target.kind === "Identifier") {
          const cur = domains.get(target.name);
          if (cur?.kind === "int" && bound.kind === "fin") {
            let hi = bound.value.floor();
            if (strict && bound.value.isInteger()) hi -= 1n;
            narrowVar(target.name, makeInt(null, hi));
          } else {
            narrowVar(target.name, makeReal(NEG_INF, bound));
          }
        } else if (target.kind === "BinaryExpr" && (target.op === "+" || target.op === "-")) {
          const rd = evalAstInterval(target.right, domains);
          const rrSub = rd ? domainToReal(rd) : null;
          if (rrSub) {
            const shifted = target.op === "+" ? addExt(bound, negExt(rrSub.lo)) : addExt(bound, rrSub.hi);
            applyUpper(target.left, shifted, strict);
          }
        }
      };

      const applyLower = (target: SysML2ExprAst, bound: ExtVal, strict: boolean) => {
        if (target.kind === "Identifier") {
          const cur = domains.get(target.name);
          if (cur?.kind === "int" && bound.kind === "fin") {
            let lo = bound.value.ceil();
            if (strict && bound.value.isInteger()) lo += 1n;
            narrowVar(target.name, makeInt(lo, null));
          } else {
            narrowVar(target.name, makeReal(bound, POS_INF));
          }
        } else if (target.kind === "BinaryExpr" && (target.op === "+" || target.op === "-")) {
          const rd = evalAstInterval(target.right, domains);
          const rrSub = rd ? domainToReal(rd) : null;
          if (rrSub) {
            const shifted = target.op === "+" ? addExt(bound, negExt(rrSub.hi)) : addExt(bound, rrSub.lo);
            applyLower(target.left, shifted, strict);
          }
        }
      };

      if (op === "<=") {
        applyUpper(node.left, rr.hi, false);
        applyLower(node.right, lr.lo, false);
      } else if (op === "<") {
        applyUpper(node.left, rr.hi, true);
        applyLower(node.right, lr.lo, true);
      } else if (op === ">=") {
        applyLower(node.left, rr.lo, false);
        applyUpper(node.right, lr.hi, false);
      } else if (op === ">") {
        applyLower(node.left, rr.lo, true);
        applyUpper(node.right, lr.hi, true);
      } else if (op === "==") {
        applyLower(node.left, rr.lo, false);
        applyUpper(node.left, rr.hi, false);
        applyLower(node.right, lr.lo, false);
        applyUpper(node.right, lr.hi, false);
      } else if (op === "!=") {
        // For integer singletons `x != k` when x is [k, k] -> empty
        if (
          node.left.kind === "Identifier" &&
          rr.lo.kind === "fin" &&
          rr.hi.kind === "fin" &&
          rr.lo.value.equals(rr.hi.value) &&
          rr.lo.value.isInteger()
        ) {
          const curL = domains.get(node.left.name);
          if (curL?.kind === "int") {
            const k = rr.lo.value.num;
            if (curL.lo !== null && curL.hi !== null && curL.lo === k && curL.hi === k) {
              narrowVar(node.left.name, { kind: "empty" });
            } else if (curL.lo !== null && curL.lo === k) {
              narrowVar(node.left.name, makeInt(k + 1n, curL.hi));
            } else if (curL.hi !== null && curL.hi === k) {
              narrowVar(node.left.name, makeInt(curL.lo, k - 1n));
            }
          }
        }
      }
    }
  }
  return changed;
}

/**
 * Jointly propagates exact interval domains across a collection of constraints.
 */
export function propagateIntervalDomains(
  constraints: readonly IntervalConstraintInput[],
  initialDomains: ReadonlyMap<string, PropagatedDomain> = new Map(),
  overApproximatedVars: ReadonlySet<string> = new Set(),
  maxPasses = 64,
): IntervalPropagationResult {
  const domains = new Map<string, PropagatedDomain>();
  for (const [k, v] of initialDomains) domains.set(k, v);

  const parsed = constraints.map((c) => {
    const ast = c.ast ?? parseKermlExpression(c.expression);
    const vars = new Set<string>();
    for (const v of collectAstVars(ast)) {
      if (v.includes("::")) continue; // qualified enum literal / library path, not a free variable
      vars.add(v);
      if (!domains.has(v)) domains.set(v, { kind: "real", lo: NEG_INF, hi: POS_INF });
    }
    return { ...c, ast, vars };
  });

  // Fixpoint contraction on asserted constraints (defaults to asserted = true)
  for (let pass = 0; pass < maxPasses; pass++) {
    let anyChanged = false;
    for (const c of parsed) {
      if (c.asserted === false) continue;
      if (contractAssertedAst(c.ast, true, domains)) {
        anyChanged = true;
      }
    }
    if (!anyChanged) break;
  }

  const emptyVariables = new Set<string>();
  for (const [k, d] of domains) {
    if (d.kind === "empty") emptyVariables.add(k);
  }

  const verdicts: PropagatedConstraintVerdict[] = [];
  for (const c of parsed) {
    let touchesOverApproximation = false;
    let touchesEmpty = false;
    for (const v of c.vars) {
      if (overApproximatedVars.has(v)) touchesOverApproximation = true;
      if (emptyVariables.has(v)) touchesEmpty = true;
    }

    if (touchesEmpty) {
      verdicts.push({
        id: c.id,
        verdict: "violated",
        reason: "propagation: domains contract to empty — unsatisfiable",
        touchesOverApproximation,
      });
      continue;
    }

    const res = evalAstInterval(c.ast, domains);
    if (res?.kind === "bool") {
      if (res.canBeTrue && !res.canBeFalse) {
        if (touchesOverApproximation) {
          verdicts.push({
            id: c.id,
            verdict: "undecided",
            reason: "propagation: holds over narrowed box, but touches over-approximated feature",
            touchesOverApproximation,
          });
        } else {
          verdicts.push({
            id: c.id,
            verdict: "satisfied",
            reason: "propagation: holds for all values in the narrowed ranges",
            touchesOverApproximation,
          });
        }
        continue;
      }
      if (!res.canBeTrue && res.canBeFalse) {
        verdicts.push({
          id: c.id,
          verdict: "violated",
          reason: "propagation: violated for all values in the narrowed ranges",
          touchesOverApproximation,
        });
        continue;
      }
    }

    verdicts.push({
      id: c.id,
      verdict: "undecided",
      reason: "propagation: contingent or outside interval fragment",
      touchesOverApproximation,
    });
  }

  return { domains, verdicts, emptyVariables };
}
