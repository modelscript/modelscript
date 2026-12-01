// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  createDefaultInterval,
  createDefaultStringConstraint,
  hasStringFacets,
  intersectIntervalWithRange,
  intersectStringConstraintWithRange,
  isIntervalSatisfiable,
  isStringConstraintSatisfiable,
  valueSatisfiesDataRange,
} from "./datatype-solver.js";
import { exprKey, pairKey, type TableauClassExpr, type TableauKB, type TableauState } from "./types.js";

export function getRep(st: TableauState, ind: string): string {
  let curr = ind;
  while (st.repOf.has(curr) && st.repOf.get(curr)! !== curr) {
    curr = st.repOf.get(curr)!;
  }
  return curr;
}

export function ensureIndividual(st: TableauState, ind: string, isNominal = false): string {
  const rep = getRep(st, ind);
  st.individuals.add(rep);
  if (isNominal) st.nominalIndividuals.add(rep);
  if (!st.conceptsByInd.has(rep)) {
    const m = new Map<string, TableauClassExpr>();
    const top: TableauClassExpr = { kind: "NamedClass", iri: "owl:Thing" };
    m.set(exprKey(top), top);
    st.conceptsByInd.set(rep, m);
  }
  return rep;
}

export function addConcept(
  st: TableauState,
  ind: string,
  expr: TableauClassExpr,
  exactDeps?: ReadonlySet<number>,
): boolean {
  const rep = ensureIndividual(st, ind);
  const map = st.conceptsByInd.get(rep)!;
  const k = exprKey(expr);
  if (map.has(k)) return false;
  map.set(k, expr);
  if (exactDeps !== undefined) {
    if (exactDeps.size > 0) {
      st.conceptDeps.set(`${rep}|${k}`, new Set<number>(exactDeps));
    }
  } else if (st.activeBranchDeps.size > 0) {
    st.conceptDeps.set(`${rep}|${k}`, new Set<number>(st.activeBranchDeps));
  }
  return true;
}

export function hasConcept(st: TableauState, ind: string, expr: TableauClassExpr): boolean {
  const rep = getRep(st, ind);
  return st.conceptsByInd.get(rep)?.has(exprKey(expr)) ?? false;
}

export function addRoleEdge(st: TableauState, prop: string, subj: string, obj: string): boolean {
  const s = ensureIndividual(st, subj);
  const o = ensureIndividual(st, obj);
  let set = st.roleEdges.get(prop);
  if (!set) {
    set = new Set();
    st.roleEdges.set(prop, set);
  }
  const key = `${s}|${o}`;
  if (set.has(key)) return false;
  set.add(key);
  return true;
}

export function getRolePairs(st: TableauState, prop: string): Array<[string, string]> {
  const set = st.roleEdges.get(prop);
  if (!set) return [];
  const out: Array<[string, string]> = [];
  for (const key of set) {
    const idx = key.indexOf("|");
    const s = getRep(st, key.slice(0, idx));
    const o = getRep(st, key.slice(idx + 1));
    out.push([s, o]);
  }
  return out;
}

/**
 * Merges individual `sourceInd` into `targetInd` (preferring nominal individuals as canonical reps).
 * Returns `false` if merging violates `differentPairs`.
 */
export function mergeIndividuals(st: TableauState, indA: string, indB: string): boolean {
  const repA = getRep(st, indA);
  const repB = getRep(st, indB);
  if (repA === repB) return true;
  if (st.differentPairs.has(pairKey(repA, repB))) {
    return false;
  }

  // Prefer nominal/named individual as canonical target
  const keep = st.nominalIndividuals.has(repA) || !st.nominalIndividuals.has(repB) ? repA : repB;
  const absorbed = keep === repA ? repB : repA;

  st.repOf.set(absorbed, keep);
  st.individuals.delete(absorbed);

  // Merge concepts
  const srcConcepts = st.conceptsByInd.get(absorbed);
  if (srcConcepts) {
    for (const [, expr] of srcConcepts) {
      addConcept(st, keep, expr);
    }
    st.conceptsByInd.delete(absorbed);
  }

  // Rewrite role edges
  for (const [, edges] of st.roleEdges) {
    const updated = new Set<string>();
    for (const e of edges) {
      const idx = e.indexOf("|");
      const s = getRep(st, e.slice(0, idx));
      const o = getRep(st, e.slice(idx + 1));
      updated.add(`${s}|${o}`);
    }
    edges.clear();
    for (const e of updated) edges.add(e);
  }

  // Rewrite negative role edges
  for (const [, edges] of st.negRoleEdges) {
    const updated = new Set<string>();
    for (const e of edges) {
      const idx = e.indexOf("|");
      const s = getRep(st, e.slice(0, idx));
      const o = getRep(st, e.slice(idx + 1));
      updated.add(`${s}|${o}`);
    }
    edges.clear();
    for (const e of updated) edges.add(e);
  }

  // Rewrite inequality pairs
  const newDiff = new Set<string>();
  for (const pk of st.differentPairs) {
    const idx = pk.indexOf("|");
    const x = getRep(st, pk.slice(0, idx));
    const y = getRep(st, pk.slice(idx + 1));
    if (x === y) return false;
    newDiff.add(pairKey(x, y));
  }
  st.differentPairs = newDiff;

  // Merge data literals & intervals
  for (const [k, lits] of [...st.dataLiterals.entries()]) {
    const idx = k.indexOf("|");
    const owner = k.slice(0, idx);
    const prop = k.slice(idx + 1);
    if (owner === absorbed) {
      const targetKey = `${keep}|${prop}`;
      const tSet = st.dataLiterals.get(targetKey) ?? new Set<string>();
      for (const v of lits) tSet.add(v);
      st.dataLiterals.set(targetKey, tSet);
      st.dataLiterals.delete(k);
    }
  }
  for (const [k, ranges] of [...st.dataAllRanges.entries()]) {
    const idx = k.indexOf("|");
    const owner = k.slice(0, idx);
    const prop = k.slice(idx + 1);
    if (owner === absorbed) {
      const targetKey = `${keep}|${prop}`;
      const tList = st.dataAllRanges.get(targetKey) ?? [];
      for (const r of ranges) tList.push(r);
      st.dataAllRanges.set(targetKey, tList);
      st.dataAllRanges.delete(k);
    }
  }
  for (const [k, ranges] of [...st.dataSomeRanges.entries()]) {
    const idx = k.indexOf("|");
    const owner = k.slice(0, idx);
    const prop = k.slice(idx + 1);
    if (owner === absorbed) {
      const targetKey = `${keep}|${prop}`;
      const tList = st.dataSomeRanges.get(targetKey) ?? [];
      for (const r of ranges) tList.push(r);
      st.dataSomeRanges.set(targetKey, tList);
      st.dataSomeRanges.delete(k);
    }
  }

  return true;
}

/**
 * Pairwise ancestor blocking for $\mathcal{SROIQ}$ anonymous witnesses (`_:anonN`):
 * Returns `true` if `ind` is an anonymous individual and has an anonymous ancestor `anc`
 * such that $\mathcal{L}(\text{ind}) \subseteq \mathcal{L}(\text{anc})$, and when `ind`'s
 * parent is also anonymous, $\mathcal{L}(\text{parent}(\text{ind})) \subseteq \mathcal{L}(\text{parent}(\text{anc}))$.
 */
export function isBlocked(st: TableauState, ind: string, maxWitnesses: number): boolean {
  if (!ind.startsWith("_:anon")) return false;
  if (st.nextAnonId > maxWitnesses) return true;
  const indConcepts = st.conceptsByInd.get(ind);
  if (!indConcepts || indConcepts.size === 0) return false;

  const isConceptSubset = (sub: Map<string, TableauClassExpr>, sup: Map<string, TableauClassExpr>): boolean => {
    if (sup.size < sub.size) return false;
    for (const k of sub.keys()) {
      if (!sup.has(k)) return false;
    }
    return true;
  };

  const indParentRaw = st.parentOf.get(ind);
  const indParent = indParentRaw ? getRep(st, indParentRaw) : undefined;
  const indParentIsAnon = Boolean(indParent && indParent.startsWith("_:anon"));
  const indParentConcepts = indParentIsAnon && indParent ? st.conceptsByInd.get(indParent) : undefined;

  const visited = new Set<string>([ind]);
  let curr = st.parentOf.get(ind);
  while (curr && !visited.has(curr)) {
    visited.add(curr);
    const anc = getRep(st, curr);
    if (anc.startsWith("_:anon")) {
      const ancConcepts = st.conceptsByInd.get(anc);
      if (ancConcepts && isConceptSubset(indConcepts, ancConcepts)) {
        if (!indParentIsAnon || !indParentConcepts) {
          return true;
        }
        const ancParentRaw = st.parentOf.get(anc);
        const ancParent = ancParentRaw ? getRep(st, ancParentRaw) : undefined;
        const ancParentConcepts = ancParent ? st.conceptsByInd.get(ancParent) : undefined;
        if (ancParentConcepts && isConceptSubset(indParentConcepts, ancParentConcepts)) {
          return true;
        }
      }
    }
    curr = st.parentOf.get(curr);
  }
  return false;
}

export function satisfiesConceptDeterministically(st: TableauState, ind: string, expr: TableauClassExpr): boolean {
  if (expr.kind === "NamedClass" && expr.iri === "owl:Thing") return true;
  if (hasConcept(st, ind, expr)) return true;
  if (expr.kind === "ObjectIntersectionOf") {
    return expr.operands.every((op) => satisfiesConceptDeterministically(st, ind, op));
  }
  if (expr.kind === "ObjectUnionOf") {
    return expr.operands.some((op) => satisfiesConceptDeterministically(st, ind, op));
  }
  if (expr.kind === "ObjectOneOf") {
    const rep = getRep(st, ind);
    return expr.individuals.some((nom) => getRep(st, nom) === rep);
  }
  if (expr.kind === "ObjectHasValue") {
    const rep = getRep(st, ind);
    const nomRep = getRep(st, expr.individual);
    return getRolePairs(st, expr.property).some(([s, o]) => s === rep && o === nomRep);
  }
  if (expr.kind === "ObjectHasSelf") {
    const rep = getRep(st, ind);
    return getRolePairs(st, expr.property).some(([s, o]) => s === rep && o === rep);
  }
  if (expr.kind === "ObjectSomeValuesFrom") {
    const rep = getRep(st, ind);
    return getRolePairs(st, expr.property).some(
      ([s, o]) => s === rep && satisfiesConceptDeterministically(st, o, expr.filler),
    );
  }
  if (expr.kind === "ObjectCardinality" && expr.cardType === "min") {
    if (expr.count <= 0) return true;
    const rep = getRep(st, ind);
    const qualified = [
      ...new Set(
        getRolePairs(st, expr.property)
          .filter(([s, o]) => s === rep && satisfiesConceptDeterministically(st, o, expr.filler))
          .map(([, o]) => o),
      ),
    ];
    if (qualified.length < expr.count) return false;
    if (expr.count === 1) return true;
    for (let i = 0; i < expr.count; i++) {
      for (let j = i + 1; j < expr.count; j++) {
        if (!st.differentPairs.has(pairKey(qualified[i]!, qualified[j]!))) return false;
      }
    }
    return true;
  }
  if (expr.kind === "DataHasValue") {
    const rep = getRep(st, ind);
    const lits = st.dataLiterals.get(`${rep}|${expr.property}`);
    return lits ? lits.has(String(expr.value)) : false;
  }
  if (expr.kind === "DataSomeValuesFrom") {
    const rep = getRep(st, ind);
    const key = `${rep}|${expr.property}`;
    const lits = st.dataLiterals.get(key);
    if (lits) {
      for (const lit of lits) {
        if (valueSatisfiesDataRange(lit, expr.range)) return true;
      }
    }
    const someList = st.dataSomeRanges.get(key);
    if (someList) {
      if (!expr.range.negated && !hasStringFacets(expr.range)) {
        const targetIv = intersectIntervalWithRange(createDefaultInterval(expr.range.datatypeIri), expr.range);
        for (const r of someList) {
          if (r.negated || hasStringFacets(r)) continue;
          const rIv = intersectIntervalWithRange(createDefaultInterval(r.datatypeIri), r);
          if (rIv.min >= targetIv.min && rIv.max <= targetIv.max && isIntervalSatisfiable(rIv)) {
            return true;
          }
        }
      } else if (!expr.range.negated && hasStringFacets(expr.range)) {
        const targetSc = intersectStringConstraintWithRange(createDefaultStringConstraint(), expr.range);
        for (const r of someList) {
          if (r.negated) continue;
          const rSc = intersectStringConstraintWithRange(createDefaultStringConstraint(), r);
          if (
            rSc.minLength >= targetSc.minLength &&
            rSc.maxLength <= targetSc.maxLength &&
            targetSc.patterns.every((p) => rSc.patterns.includes(p)) &&
            isStringConstraintSatisfiable(rSc)
          ) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

export function createInitialTableauState(
  kb: TableauKB,
  extraAssertions?: Array<{ individual: string; concept: TableauClassExpr }>,
  scopedIndividuals?: ReadonlySet<string>,
): {
  state: TableauState;
  immediateClash?: string | undefined;
} {
  const st: TableauState = {
    individuals: new Set(),
    nominalIndividuals: new Set(),
    repOf: new Map(),
    parentOf: new Map(),
    differentPairs: new Set(),
    conceptsByInd: new Map(),
    roleEdges: new Map(),
    negRoleEdges: new Map(),
    dataLiterals: new Map(),
    negDataLiterals: new Map(),
    dataIntervals: new Map(),
    dataAllRanges: new Map(),
    dataSomeRanges: new Map(),
    appliedWitnesses: new Set(),
    appliedChoices: new Set(),
    conceptDeps: new Map(),
    activeBranchDeps: new Set(),
    nextAnonId: 1,
  };

  const inScope = (ind: string): boolean => !scopedIndividuals || scopedIndividuals.has(ind);

  for (const ind of kb.namedIndividuals) {
    if (inScope(ind)) {
      ensureIndividual(st, ind, true);
    }
  }
  for (const diffSet of kb.differentIndividualSets) {
    if (scopedIndividuals && !diffSet.some((ind) => scopedIndividuals.has(ind))) continue;
    for (let i = 0; i < diffSet.length; i++) {
      const a = ensureIndividual(st, diffSet[i]!, true);
      for (let j = i + 1; j < diffSet.length; j++) {
        const b = ensureIndividual(st, diffSet[j]!, true);
        if (a === b) {
          return { state: st, immediateClash: `DifferentIndividuals contains identical individual '${a}'` };
        }
        st.differentPairs.add(pairKey(a, b));
      }
    }
  }
  for (const sameSet of kb.sameIndividualSets) {
    if (scopedIndividuals && !sameSet.some((ind) => scopedIndividuals.has(ind))) continue;
    for (let i = 1; i < sameSet.length; i++) {
      const a = ensureIndividual(st, sameSet[0]!, true);
      const b = ensureIndividual(st, sameSet[i]!, true);
      if (!mergeIndividuals(st, a, b)) {
        return {
          state: st,
          immediateClash: `SameIndividual(${a}, ${b}) contradicts DifferentIndividuals(${a}, ${b})`,
        };
      }
    }
  }

  for (const ca of kb.classAssertions) {
    if (inScope(ca.individual)) {
      addConcept(st, ca.individual, ca.concept);
    }
  }
  if (extraAssertions) {
    for (const ca of extraAssertions) {
      ensureIndividual(st, ca.individual, !ca.individual.startsWith("_:anon"));
      addConcept(st, ca.individual, ca.concept);
    }
  }

  for (const ra of kb.roleAssertions) {
    if (inScope(ra.subject) || inScope(ra.object)) {
      addRoleEdge(st, ra.property, ra.subject, ra.object);
    }
  }
  for (const nra of kb.negRoleAssertions) {
    if (inScope(nra.subject) || inScope(nra.object)) {
      const s = ensureIndividual(st, nra.subject, true);
      const o = ensureIndividual(st, nra.object, true);
      const set = st.negRoleEdges.get(nra.property) ?? new Set<string>();
      set.add(`${s}|${o}`);
      st.negRoleEdges.set(nra.property, set);
    }
  }
  for (const da of kb.dataAssertions) {
    if (inScope(da.subject)) {
      const s = ensureIndividual(st, da.subject, true);
      const key = `${s}|${da.property}`;
      const set = st.dataLiterals.get(key) ?? new Set<string>();
      set.add(da.value);
      st.dataLiterals.set(key, set);
    }
  }
  for (const nda of kb.negDataAssertions) {
    if (inScope(nda.subject)) {
      const s = ensureIndividual(st, nda.subject, true);
      const key = `${s}|${nda.property}`;
      const set = st.negDataLiterals.get(key) ?? new Set<string>();
      set.add(nda.value);
      st.negDataLiterals.set(key, set);
    }
  }

  if (st.individuals.size === 0) {
    ensureIndividual(st, "_:root", false);
  }

  return { state: st };
}
