// SPDX-License-Identifier: AGPL-3.0-or-later

import { getRep, getRolePairs, satisfiesConceptDeterministically } from "./completion-graph.js";
import {
  createDefaultInterval,
  createDefaultStringConstraint,
  datatypeFamily,
  hasStringFacets,
  intersectIntervalWithRange,
  intersectStringConstraintWithRange,
  isIntervalSatisfiable,
  isStringConstraintSatisfiable,
  valueSatisfiesDataRange,
  valueSatisfiesInterval,
  valueSatisfiesStringConstraint,
} from "./datatype-solver.js";
import { exprKey, type TableauKB, type TableauState } from "./types.js";

export function detectClash(kb: TableauKB, st: TableauState): string | null {
  // 1. Concept clashes: owl:Nothing or C and \neg C on the same individual
  for (const ind of st.individuals) {
    const conceptMap = st.conceptsByInd.get(ind);
    if (!conceptMap) continue;
    for (const c of conceptMap.values()) {
      if (c.kind === "NamedClass" && c.iri === "owl:Nothing") {
        return `Individual '${ind}' belongs to owl:Nothing`;
      }
      if (c.kind === "ObjectComplementOf") {
        if (satisfiesConceptDeterministically(st, ind, c.operand)) {
          return `Clash on '${ind}': both ${exprKey(c.operand)} and its complement hold`;
        }
      }
      if (c.kind === "DataCardinality") {
        const key = `${ind}|${c.property}`;
        const rangeIv = intersectIntervalWithRange(createDefaultInterval(c.range.datatypeIri), c.range);
        const lits = st.dataLiterals.get(key);
        const matchingLits = lits
          ? [...lits].filter((lit) => {
              const n = Number(lit);
              return Number.isNaN(n) ? true : valueSatisfiesInterval(n, rangeIv);
            })
          : [];
        if (c.cardType === "max") {
          if (matchingLits.length > c.count) {
            return `DataMaxCardinality(${c.count} ${c.property}) violated on '${ind}': ${matchingLits.length} values`;
          }
          if (c.count === 0) {
            const someList = st.dataSomeRanges.get(key) ?? [];
            for (const r of someList) {
              const comb = intersectIntervalWithRange(rangeIv, r);
              if (isIntervalSatisfiable(comb)) {
                return `DataMaxCardinality(0 ${c.property}) violated on '${ind}' by existential data restriction`;
              }
            }
          }
        }
        if (c.cardType === "min") {
          if (kb.functionalDataProperties.has(c.property) && c.count > 1) {
            return `DataMinCardinality(${c.count} ${c.property}) contradicts FunctionalDataProperty(${c.property}) on '${ind}'`;
          }
          for (const other of conceptMap.values()) {
            if (
              other.kind === "DataCardinality" &&
              other.cardType === "max" &&
              other.property === c.property &&
              c.count > other.count
            ) {
              return `DataMinCardinality(${c.count} ${c.property}) contradicts DataMaxCardinality(${other.count} ${c.property}) on '${ind}'`;
            }
          }
        }
      }
    }
  }

  // 2. Irreflexive, Asymmetric, DisjointObjectProperties, and NegativeObjectPropertyAssertion clashes
  for (const irrProp of kb.irreflexiveProperties) {
    for (const [s, o] of getRolePairs(st, irrProp)) {
      if (s === o) {
        return `IrreflexiveObjectProperty(${irrProp}) violated by (${s}, ${s})`;
      }
    }
  }
  for (const asymProp of kb.asymmetricProperties) {
    const pairs = getRolePairs(st, asymProp);
    for (const [s, o] of pairs) {
      if (pairs.some(([s2, o2]) => s2 === o && o2 === s)) {
        return `AsymmetricObjectProperty(${asymProp}) violated by (${s}, ${o}) and (${o}, ${s})`;
      }
    }
  }
  for (const disjProps of kb.disjointObjectPropertySets) {
    for (let i = 0; i < disjProps.length; i++) {
      const pairsI = getRolePairs(st, disjProps[i]!);
      for (let j = i + 1; j < disjProps.length; j++) {
        const pairsJ = getRolePairs(st, disjProps[j]!);
        for (const [s, o] of pairsI) {
          if (pairsJ.some(([s2, o2]) => s2 === s && o2 === o)) {
            return `DisjointObjectProperties(${disjProps[i]}, ${disjProps[j]}) violated by (${s}, ${o})`;
          }
        }
      }
    }
  }
  for (const [prop, negSet] of st.negRoleEdges) {
    const posPairs = getRolePairs(st, prop);
    for (const negKey of negSet) {
      const idx = negKey.indexOf("|");
      const ns = getRep(st, negKey.slice(0, idx));
      const no = getRep(st, negKey.slice(idx + 1));
      if (posPairs.some(([s, o]) => s === ns && o === no)) {
        return `NegativeObjectPropertyAssertion(${prop} ${ns} ${no}) contradicted`;
      }
    }
  }

  // 3. Datatype disjointness, interval & literal clashes (D)
  for (const ind of st.individuals) {
    const conceptMap = st.conceptsByInd.get(ind);
    if (!conceptMap) continue;
    const allFamiliesByProp = new Map<string, Set<string>>();
    const someFamiliesByProp = new Map<string, Set<string>>();
    for (const c of conceptMap.values()) {
      if (c.kind === "DataAllValuesFrom") {
        const fam = datatypeFamily(c.range.datatypeIri);
        if (fam !== "other") {
          const set = allFamiliesByProp.get(c.property) ?? new Set<string>();
          set.add(fam);
          allFamiliesByProp.set(c.property, set);
        }
      } else if (c.kind === "DataSomeValuesFrom") {
        const fam = datatypeFamily(c.range.datatypeIri);
        if (fam !== "other") {
          const set = someFamiliesByProp.get(c.property) ?? new Set<string>();
          set.add(fam);
          someFamiliesByProp.set(c.property, set);
        }
      }
    }
    for (const [prop, someFams] of someFamiliesByProp) {
      const allFams = allFamiliesByProp.get(prop);
      if (allFams) {
        for (const sf of someFams) {
          for (const af of allFams) {
            if (sf !== af) {
              return `Disjoint datatype clash on '${ind}|${prop}': DataSomeValuesFrom(${sf}) contradicts DataAllValuesFrom(${af})`;
            }
          }
        }
      }
    }
  }

  for (const [key, iv] of st.dataIntervals) {
    const lits = st.dataLiterals.get(key);
    const someList = st.dataSomeRanges.get(key);
    if (!isIntervalSatisfiable(iv) && ((lits && lits.size > 0) || (someList && someList.length > 0))) {
      return `Unsatisfiable DatatypeRestriction interval on '${key}': [${iv.min}, ${iv.max}]`;
    }
    if (lits) {
      for (const lit of lits) {
        const num = Number(lit);
        if (!Number.isNaN(num) && !valueSatisfiesInterval(num, iv)) {
          return `DataPropertyAssertion value '${lit}' on '${key}' violates DatatypeRestriction [${iv.min}, ${iv.max}]`;
        }
      }
    }
  }
  for (const [key, allRanges] of st.dataAllRanges) {
    const lits = st.dataLiterals.get(key);
    const someList = st.dataSomeRanges.get(key);
    let sc = createDefaultStringConstraint();
    for (const r of allRanges) {
      if (!r.negated && hasStringFacets(r)) {
        sc = intersectStringConstraintWithRange(sc, r);
      }
    }
    if (!isStringConstraintSatisfiable(sc) && ((lits && lits.size > 0) || (someList && someList.length > 0))) {
      return `Unsatisfiable string DatatypeRestriction on '${key}': length [${sc.minLength}, ${sc.maxLength}]`;
    }
    if (lits) {
      for (const lit of lits) {
        for (const r of allRanges) {
          if (!valueSatisfiesDataRange(lit, r)) {
            const kindLabel = r.negated
              ? `DataComplementOf(${r.datatypeIri})`
              : `DatatypeRestriction(${r.datatypeIri})`;
            return `DataPropertyAssertion value '${lit}' on '${key}' violates ${kindLabel}`;
          }
        }
      }
    }
  }
  for (const [key, someList] of st.dataSomeRanges) {
    const idx = key.indexOf("|");
    const prop = key.slice(idx + 1);
    const universalIv = st.dataIntervals.get(key);
    const universalRanges = st.dataAllRanges.get(key) ?? [];
    let universalSc = createDefaultStringConstraint();
    for (const ur of universalRanges) {
      if (!ur.negated && hasStringFacets(ur)) {
        universalSc = intersectStringConstraintWithRange(universalSc, ur);
      }
    }
    for (const r of someList) {
      if (!r.negated && !hasStringFacets(r)) {
        const baseIv = universalIv ? { ...universalIv } : createDefaultInterval(r.datatypeIri);
        const effIv = intersectIntervalWithRange(baseIv, r);
        if (!isIntervalSatisfiable(effIv)) {
          return `Unsatisfiable DataSomeValuesFrom interval on '${key}': [${effIv.min}, ${effIv.max}]`;
        }
      }
      if (!r.negated && (hasStringFacets(r) || universalRanges.some((ur) => !ur.negated && hasStringFacets(ur)))) {
        const effSc = intersectStringConstraintWithRange(universalSc, r);
        if (!isStringConstraintSatisfiable(effSc)) {
          return `Unsatisfiable DataSomeValuesFrom string facets on '${key}': length [${effSc.minLength}, ${effSc.maxLength}]`;
        }
      }
      // Check direct contradiction with a universal DataComplementOf of the same range
      for (const ur of universalRanges) {
        if (
          ur.negated &&
          !r.negated &&
          ur.datatypeIri === r.datatypeIri &&
          JSON.stringify(ur.facets) === JSON.stringify(r.facets)
        ) {
          return `Contradictory DataSomeValuesFrom and DataComplementOf(${ur.datatypeIri}) on '${key}'`;
        }
      }
    }
    if (kb.functionalDataProperties.has(prop) && someList.length > 0) {
      let combIv = universalIv ? { ...universalIv } : createDefaultInterval(someList[0]!.datatypeIri);
      let combSc = { ...universalSc, patterns: [...universalSc.patterns] };
      for (const r of someList) {
        if (!r.negated && !hasStringFacets(r)) {
          combIv = intersectIntervalWithRange(combIv, r);
        }
        if (!r.negated && hasStringFacets(r)) {
          combSc = intersectStringConstraintWithRange(combSc, r);
        }
      }
      if (!isIntervalSatisfiable(combIv)) {
        return `FunctionalDataProperty(${prop}) violated on '${key}': disjoint DataSomeValuesFrom intervals`;
      }
      if (!isStringConstraintSatisfiable(combSc)) {
        return `FunctionalDataProperty(${prop}) violated on '${key}': unsatisfiable string facet restrictions`;
      }
      const lits = st.dataLiterals.get(key);
      if (lits) {
        for (const lit of lits) {
          const num = Number(lit);
          if (!Number.isNaN(num) && !valueSatisfiesInterval(num, combIv)) {
            return `FunctionalDataProperty(${prop}) value '${lit}' on '${key}' violates DataSomeValuesFrom interval`;
          }
          if (!valueSatisfiesStringConstraint(lit, combSc)) {
            return `FunctionalDataProperty(${prop}) value '${lit}' on '${key}' violates string facet restriction`;
          }
          for (const r of someList) {
            if (!valueSatisfiesDataRange(lit, r)) {
              return `FunctionalDataProperty(${prop}) value '${lit}' on '${key}' violates DataSomeValuesFrom range`;
            }
          }
        }
      }
    }
  }
  for (const [key, lits] of st.dataLiterals) {
    const idx = key.indexOf("|");
    const prop = key.slice(idx + 1);
    if (kb.functionalDataProperties.has(prop) && lits.size > 1) {
      return `FunctionalDataProperty(${prop}) violated on '${key}': multiple distinct values`;
    }
    const negLits = st.negDataLiterals.get(key);
    if (negLits) {
      for (const v of lits) {
        if (negLits.has(v)) {
          return `NegativeDataPropertyAssertion(${prop}) contradicted for value '${v}'`;
        }
      }
    }
  }

  return null;
}

/**
 * Like `detectClash`, but also returns the conflict dependency set (`Set<number>` of choice-point IDs)
 * when a concept clash (`owl:Nothing` or `C` vs `¬C`) occurs, enabling dependency-directed backjumping.
 */
export function detectClashWithDeps(
  kb: TableauKB,
  st: TableauState,
): { message: string; deps?: Set<number> | undefined } | null {
  for (const ind of st.individuals) {
    const conceptMap = st.conceptsByInd.get(ind);
    if (!conceptMap) continue;
    for (const c of conceptMap.values()) {
      if (c.kind === "NamedClass" && c.iri === "owl:Nothing") {
        const deps = st.conceptDeps.get(`${ind}|${exprKey(c)}`) ?? new Set<number>();
        return { message: `Individual '${ind}' belongs to owl:Nothing`, deps: new Set(deps) };
      }
      if (c.kind === "ObjectComplementOf") {
        if (satisfiesConceptDeterministically(st, ind, c.operand)) {
          const opKey = exprKey(c.operand);
          if (conceptMap.has(opKey)) {
            const d1 = st.conceptDeps.get(`${ind}|${exprKey(c)}`);
            const d2 = st.conceptDeps.get(`${ind}|${opKey}`);
            const merged = new Set<number>();
            if (d1) for (const b of d1) merged.add(b);
            if (d2) for (const b of d2) merged.add(b);
            return {
              message: `Clash on '${ind}': both ${opKey} and its complement hold`,
              deps: merged,
            };
          }
          return { message: `Clash on '${ind}': both ${opKey} and its complement hold` };
        }
      }
    }
  }
  const msg = detectClash(kb, st);
  return msg ? { message: msg } : null;
}
