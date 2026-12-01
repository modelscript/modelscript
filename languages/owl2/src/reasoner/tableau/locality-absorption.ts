// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  exprKey,
  negateClassExpr,
  normIriWithPrefixes,
  type AbsorptionIndex,
  type TableauClassExpr,
  type TableauKB,
  type TableauSubClassAxiom,
} from "./types.js";

export function collectExprSignature(expr: TableauClassExpr, out: Set<string>): void {
  switch (expr.kind) {
    case "NamedClass":
      if (expr.iri !== "owl:Thing" && expr.iri !== "owl:Nothing") out.add(expr.iri);
      break;
    case "ObjectComplementOf":
      collectExprSignature(expr.operand, out);
      break;
    case "ObjectIntersectionOf":
    case "ObjectUnionOf":
      for (const op of expr.operands) collectExprSignature(op, out);
      break;
    case "ObjectOneOf":
      for (const ind of expr.individuals) out.add(ind);
      break;
    case "ObjectSomeValuesFrom":
    case "ObjectAllValuesFrom":
    case "ObjectCardinality":
      out.add(expr.property);
      collectExprSignature(expr.filler, out);
      break;
    case "ObjectHasValue":
      out.add(expr.property);
      out.add(expr.individual);
      break;
    case "ObjectHasSelf":
    case "DataSomeValuesFrom":
    case "DataAllValuesFrom":
    case "DataHasValue":
    case "DataCardinality":
      out.add(expr.property);
      break;
  }
}

/** Evaluates syntactic ⊥-locality: returns true if `expr` is equivalent to ⊥ when symbols outside `sig` are ⊥. */
export function isBottomExpr(expr: TableauClassExpr, sig: Set<string>): boolean {
  switch (expr.kind) {
    case "NamedClass":
      if (expr.iri === "owl:Nothing") return true;
      if (expr.iri === "owl:Thing") return false;
      return !sig.has(expr.iri);
    case "ObjectComplementOf":
      return isTopExpr(expr.operand, sig);
    case "ObjectIntersectionOf":
      return expr.operands.some((op) => isBottomExpr(op, sig));
    case "ObjectUnionOf":
      return expr.operands.every((op) => isBottomExpr(op, sig));
    case "ObjectSomeValuesFrom":
      return !sig.has(expr.property) || isBottomExpr(expr.filler, sig);
    case "ObjectHasValue":
    case "ObjectHasSelf":
    case "DataSomeValuesFrom":
    case "DataHasValue":
      return !sig.has(expr.property);
    case "ObjectCardinality":
      return (expr.cardType === "min" || expr.cardType === "exact") && expr.count >= 1
        ? !sig.has(expr.property) || isBottomExpr(expr.filler, sig)
        : false;
    case "DataCardinality":
      return (expr.cardType === "min" || expr.cardType === "exact") && expr.count >= 1
        ? !sig.has(expr.property)
        : false;
    default:
      return false;
  }
}

/** Evaluates syntactic ⊥-locality: returns true if `expr` is equivalent to ⊤ when symbols outside `sig` are ⊥. */
export function isTopExpr(expr: TableauClassExpr, sig: Set<string>): boolean {
  switch (expr.kind) {
    case "NamedClass":
      return expr.iri === "owl:Thing";
    case "ObjectComplementOf":
      return isBottomExpr(expr.operand, sig);
    case "ObjectIntersectionOf":
      return expr.operands.every((op) => isTopExpr(op, sig));
    case "ObjectUnionOf":
      return expr.operands.some((op) => isTopExpr(op, sig));
    case "ObjectAllValuesFrom":
      return !sig.has(expr.property) || isTopExpr(expr.filler, sig);
    case "DataAllValuesFrom":
      return !sig.has(expr.property);
    case "ObjectCardinality":
      return expr.cardType === "max"
        ? !sig.has(expr.property) || isBottomExpr(expr.filler, sig)
        : expr.cardType === "min" && expr.count === 0;
    case "DataCardinality":
      return expr.cardType === "max" ? !sig.has(expr.property) : expr.cardType === "min" && expr.count === 0;
    default:
      return false;
  }
}

export function buildAbsorptionIndex(
  subClassAxioms: readonly TableauSubClassAxiom[],
  disjointClassSets: readonly TableauClassExpr[][],
): AbsorptionIndex {
  const unaryByClass = new Map<string, TableauClassExpr[]>();
  const binaryByClass = new Map<string, Array<{ partners: string[]; sup: TableauClassExpr }>>();
  const byNegClass = new Map<string, TableauClassExpr[]>();
  const someGcisByProp = new Map<string, Array<{ filler: TableauClassExpr; sup: TableauClassExpr }>>();
  const allGcisByKey = new Map<string, TableauClassExpr[]>();
  const contraByNegClass = new Map<string, TableauClassExpr[]>();
  const contraByPosClass = new Map<string, TableauClassExpr[]>();
  const generalGcis: TableauSubClassAxiom[] = [];
  const disjointByClass = new Map<string, TableauClassExpr[]>();
  const generalDisjointSets: TableauClassExpr[][] = [];

  const pushMap = (map: Map<string, TableauClassExpr[]>, key: string, expr: TableauClassExpr): void => {
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    list.push(expr);
  };

  const indexContrapositive = (supExpr: TableauClassExpr, negSub: TableauClassExpr): void => {
    if (supExpr.kind === "NamedClass") {
      if (supExpr.iri !== "owl:Thing" && supExpr.iri !== "owl:Nothing") {
        pushMap(contraByNegClass, supExpr.iri, negSub);
      }
    } else if (supExpr.kind === "ObjectIntersectionOf") {
      for (const op of supExpr.operands) {
        indexContrapositive(op, negSub);
      }
    } else if (supExpr.kind === "ObjectComplementOf" && supExpr.operand.kind === "NamedClass") {
      const iri = supExpr.operand.iri;
      if (iri !== "owl:Thing" && iri !== "owl:Nothing") {
        pushMap(contraByPosClass, iri, negSub);
      }
    }
  };

  for (const ax of subClassAxioms) {
    if (ax.sub.kind === "NamedClass" && ax.sub.iri !== "owl:Thing" && ax.sub.iri !== "owl:Nothing") {
      pushMap(unaryByClass, ax.sub.iri, ax.sup);
    } else if (
      ax.sub.kind === "ObjectIntersectionOf" &&
      ax.sub.operands.length >= 2 &&
      ax.sub.operands.every((op) => op.kind === "NamedClass" && op.iri !== "owl:Thing" && op.iri !== "owl:Nothing")
    ) {
      const iris = ax.sub.operands.map((op) => (op as { kind: "NamedClass"; iri: string }).iri);
      const first = iris[0]!;
      let listA = binaryByClass.get(first);
      if (!listA) {
        listA = [];
        binaryByClass.set(first, listA);
      }
      listA.push({ partners: iris.slice(1), sup: ax.sup });
    } else if (
      ax.sub.kind === "ObjectComplementOf" &&
      ax.sub.operand.kind === "NamedClass" &&
      ax.sub.operand.iri !== "owl:Thing" &&
      ax.sub.operand.iri !== "owl:Nothing"
    ) {
      pushMap(byNegClass, ax.sub.operand.iri, ax.sup);
    } else if (ax.sub.kind === "ObjectSomeValuesFrom") {
      let list = someGcisByProp.get(ax.sub.property);
      if (!list) {
        list = [];
        someGcisByProp.set(ax.sub.property, list);
      }
      list.push({ filler: ax.sub.filler, sup: ax.sup });
    } else if (ax.sub.kind === "ObjectAllValuesFrom") {
      pushMap(allGcisByKey, exprKey(ax.sub), ax.sup);
    } else {
      generalGcis.push(ax);
    }

    if (!(ax.sub.kind === "NamedClass" && ax.sub.iri === "owl:Nothing")) {
      indexContrapositive(ax.sup, negateClassExpr(ax.sub));
    }
  }

  for (const disjSet of disjointClassSets) {
    const allNamed = disjSet.every((c) => c.kind === "NamedClass");
    if (allNamed) {
      for (let i = 0; i < disjSet.length; i++) {
        const iri = (disjSet[i] as { kind: "NamedClass"; iri: string }).iri;
        let negs = disjointByClass.get(iri);
        if (!negs) {
          negs = [];
          disjointByClass.set(iri, negs);
        }
        for (let j = 0; j < disjSet.length; j++) {
          if (i !== j) negs.push(negateClassExpr(disjSet[j]!));
        }
      }
    } else {
      generalDisjointSets.push(disjSet);
    }
  }

  return {
    subClassCount: subClassAxioms.length,
    disjointCount: disjointClassSets.length,
    unaryByClass,
    binaryByClass,
    byNegClass,
    someGcisByProp,
    allGcisByKey,
    contraByNegClass,
    contraByPosClass,
    generalGcis,
    disjointByClass,
    generalDisjointSets,
  };
}

function expandLocalityStep(kb: TableauKB, sig: Set<string>, modSub: Set<number>, modDisj: Set<number>): boolean {
  let changed = false;

  for (let i = 0; i < kb.subClassAxioms.length; i++) {
    if (modSub.has(i)) continue;
    const ax = kb.subClassAxioms[i]!;
    // SubClassOf(C, D) is ⊥-local iff C ≡ ⊥ or D ≡ ⊤ under symbols ∉ sig -> ⊥
    if (!isBottomExpr(ax.sub, sig) && !isTopExpr(ax.sup, sig)) {
      modSub.add(i);
      const before = sig.size;
      collectExprSignature(ax.sub, sig);
      collectExprSignature(ax.sup, sig);
      if (sig.size > before) changed = true;
    }
  }

  for (let i = 0; i < kb.disjointClassSets.length; i++) {
    if (modDisj.has(i)) continue;
    const set = kb.disjointClassSets[i]!;
    let nonBottom = 0;
    for (const c of set) {
      if (!isBottomExpr(c, sig)) nonBottom++;
    }
    if (nonBottom >= 2) {
      modDisj.add(i);
      const before = sig.size;
      for (const c of set) collectExprSignature(c, sig);
      if (sig.size > before) changed = true;
    }
  }

  for (const { sub, sup } of kb.subObjectProperties) {
    if (sig.has(sub) && !sig.has(sup)) {
      sig.add(sup);
      changed = true;
    }
  }
  for (const { p1, p2 } of kb.inverseProperties) {
    if (sig.has(p1) && !sig.has(p2)) {
      sig.add(p2);
      changed = true;
    } else if (sig.has(p2) && !sig.has(p1)) {
      sig.add(p1);
      changed = true;
    }
  }
  for (const [prop, doms] of kb.objectPropertyDomains) {
    if (sig.has(prop)) {
      const before = sig.size;
      for (const d of doms) collectExprSignature(d, sig);
      if (sig.size > before) changed = true;
    }
  }
  for (const [prop, rngs] of kb.objectPropertyRanges) {
    if (sig.has(prop)) {
      const before = sig.size;
      for (const r of rngs) collectExprSignature(r, sig);
      if (sig.size > before) changed = true;
    }
  }
  for (const { chain, superProperty } of kb.propertyChains) {
    if (chain.every((p) => sig.has(p)) && !sig.has(superProperty)) {
      sig.add(superProperty);
      changed = true;
    }
  }

  return changed;
}

export function extractLocalityModuleFromKB(
  kb: TableauKB,
  prefixes: ReadonlyMap<string, string>,
  seedSignature: Iterable<string>,
  includeABox = false,
): {
  signature: Set<string>;
  subClassAxioms: TableauSubClassAxiom[];
  disjointClassSets: TableauClassExpr[][];
} {
  const sig = new Set<string>();
  for (const s of seedSignature) {
    const n = normIriWithPrefixes(prefixes, s);
    if (n !== "owl:Thing" && n !== "owl:Nothing") sig.add(n);
  }

  const modSub = new Set<number>();
  const modDisj = new Set<number>();

  let changed = true;
  while (changed) {
    changed = expandLocalityStep(kb, sig, modSub, modDisj);

    if (includeABox) {
      for (const ca of kb.classAssertions) {
        if (sig.has(ca.individual)) {
          const before = sig.size;
          collectExprSignature(ca.concept, sig);
          if (sig.size > before) changed = true;
        }
      }
      for (const ra of kb.roleAssertions) {
        if (sig.has(ra.subject) || sig.has(ra.object)) {
          const before = sig.size;
          sig.add(ra.property);
          sig.add(ra.subject);
          sig.add(ra.object);
          if (sig.size > before) changed = true;
        }
      }
      for (const nra of kb.negRoleAssertions) {
        if (sig.has(nra.subject) || sig.has(nra.object)) {
          const before = sig.size;
          sig.add(nra.property);
          sig.add(nra.subject);
          sig.add(nra.object);
          if (sig.size > before) changed = true;
        }
      }
      for (const sameSet of kb.sameIndividualSets) {
        if (sameSet.some((ind) => sig.has(ind))) {
          const before = sig.size;
          for (const ind of sameSet) sig.add(ind);
          if (sig.size > before) changed = true;
        }
      }
      for (const diffSet of kb.differentIndividualSets) {
        if (diffSet.some((ind) => sig.has(ind))) {
          const before = sig.size;
          for (const ind of diffSet) sig.add(ind);
          if (sig.size > before) changed = true;
        }
      }
    }
  }

  return {
    signature: sig,
    subClassAxioms: [...modSub].map((i) => kb.subClassAxioms[i]!),
    disjointClassSets: [...modDisj].map((i) => kb.disjointClassSets[i]!),
  };
}
