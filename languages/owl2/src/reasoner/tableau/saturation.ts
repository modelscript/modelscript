// SPDX-License-Identifier: AGPL-3.0-or-later

import { detectClashWithDeps } from "./clash-detector.js";
import {
  addConcept,
  addRoleEdge,
  ensureIndividual,
  getRep,
  getRolePairs,
  hasConcept,
  isBlocked,
  mergeIndividuals,
  satisfiesConceptDeterministically,
} from "./completion-graph.js";
import { createDefaultInterval, hasStringFacets, intersectIntervalWithRange } from "./datatype-solver.js";
import {
  cloneState,
  exprKey,
  negateClassExpr,
  pairKey,
  type AbsorptionIndex,
  type DataRangeSpec,
  type TableauClassExpr,
  type TableauKB,
  type TableauState,
} from "./types.js";

export interface SaturationBounds {
  maxIterations: number;
  maxWitnesses: number;
  maxAnonDepthWitnesses: number;
}

export interface SaturationStepResult {
  clash?: string | undefined;
  clashDeps?: Set<number> | undefined;
  branches?: Array<(choiceId: number) => TableauState | null> | undefined;
  truncated?: boolean | undefined;
}

/**
 * Saturates deterministic tableau rules on `st` and returns either a clash message,
 * or a nondeterministic branching point (`branches`), or `{}` when saturated and clash-free.
 */
export function saturateDeterministic(
  kb: TableauKB,
  st: TableauState,
  absorption: AbsorptionIndex,
  bounds: SaturationBounds,
): SaturationStepResult {
  let changed = true;
  let iterations = 0;
  let truncated = false;

  while (changed && iterations < bounds.maxIterations) {
    iterations++;
    changed = false;

    // 1. Reflexive object properties: (x, x) in R for all individuals
    for (const refProp of kb.reflexiveProperties) {
      for (const ind of [...st.individuals]) {
        if (addRoleEdge(st, refProp, ind, ind)) changed = true;
      }
    }

    // 2. Role hierarchy, inverse roles, symmetric roles, transitive roles, and property chains
    for (const { sub, sup } of kb.subObjectProperties) {
      for (const [s, o] of getRolePairs(st, sub)) {
        if (addRoleEdge(st, sup, s, o)) changed = true;
      }
    }
    for (const { p1, p2 } of kb.inverseProperties) {
      for (const [s, o] of getRolePairs(st, p1)) {
        if (addRoleEdge(st, p2, o, s)) changed = true;
      }
      for (const [s, o] of getRolePairs(st, p2)) {
        if (addRoleEdge(st, p1, o, s)) changed = true;
      }
    }
    for (const symProp of kb.symmetricProperties) {
      for (const [s, o] of getRolePairs(st, symProp)) {
        if (addRoleEdge(st, symProp, o, s)) changed = true;
      }
    }
    for (const transProp of kb.transitiveProperties) {
      const pairs = getRolePairs(st, transProp);
      for (const [a, b] of pairs) {
        for (const [b2, c] of pairs) {
          if (b === b2 && addRoleEdge(st, transProp, a, c)) {
            changed = true;
          }
        }
      }
    }
    // SubObjectPropertyOf(ObjectPropertyChain(R1, R2, ..., Rk), S)
    for (const { chain, superProperty } of kb.propertyChains) {
      if (chain.length < 2) continue;
      let reach = getRolePairs(st, chain[0]!);
      for (let step = 1; step < chain.length; step++) {
        const nextPairs = getRolePairs(st, chain[step]!);
        const composed: Array<[string, string]> = [];
        for (const [a, b] of reach) {
          for (const [b2, c] of nextPairs) {
            if (b === b2) composed.push([a, c]);
          }
        }
        reach = composed;
      }
      for (const [a, c] of reach) {
        if (addRoleEdge(st, superProperty, a, c)) changed = true;
      }
    }

    // 3. SubDataPropertyOf propagation
    for (const { sub, sup } of kb.subDataProperties) {
      for (const [k, vals] of [...st.dataLiterals.entries()]) {
        const idx = k.indexOf("|");
        const subj = k.slice(0, idx);
        const prop = k.slice(idx + 1);
        if (prop === sub) {
          const supKey = `${subj}|${sup}`;
          const supSet = st.dataLiterals.get(supKey) ?? new Set<string>();
          for (const v of vals) {
            if (!supSet.has(v)) {
              supSet.add(v);
              changed = true;
            }
          }
          st.dataLiterals.set(supKey, supSet);
        }
      }
    }

    // 4. Object/Data Property Domains & Ranges
    for (const [prop, doms] of kb.objectPropertyDomains) {
      for (const [s] of getRolePairs(st, prop)) {
        for (const dom of doms) {
          if (addConcept(st, s, dom)) changed = true;
        }
      }
    }
    for (const [prop, rngs] of kb.objectPropertyRanges) {
      for (const [, o] of getRolePairs(st, prop)) {
        for (const rng of rngs) {
          if (addConcept(st, o, rng)) changed = true;
        }
      }
    }
    for (const [prop, doms] of kb.dataPropertyDomains) {
      for (const [k, vals] of st.dataLiterals) {
        if (vals.size === 0) continue;
        const idx = k.indexOf("|");
        const s = k.slice(0, idx);
        const p = k.slice(idx + 1);
        if (p === prop) {
          for (const dom of doms) {
            if (addConcept(st, s, dom)) changed = true;
          }
        }
      }
    }
    for (const [prop, rngs] of kb.dataPropertyRanges) {
      for (const ind of [...st.individuals]) {
        const key = `${ind}|${prop}`;
        if (
          st.dataLiterals.has(key) ||
          st.dataIntervals.has(key) ||
          st.dataAllRanges.has(key) ||
          st.dataSomeRanges.has(key)
        ) {
          let iv = st.dataIntervals.get(key) ?? createDefaultInterval(rngs[0]?.datatypeIri);
          for (const rng of rngs) {
            if (!rng.negated && !hasStringFacets(rng)) {
              iv = intersectIntervalWithRange(iv, rng);
            }
            if (rng.negated || hasStringFacets(rng)) {
              const allList = st.dataAllRanges.get(key) ?? [];
              const rKey = JSON.stringify(rng);
              if (!allList.some((r) => JSON.stringify(r) === rKey)) {
                allList.push(rng);
                st.dataAllRanges.set(key, allList);
                changed = true;
              }
            }
          }
          st.dataIntervals.set(key, iv);
        }
      }
    }

    // 5. Functional & InverseFunctional Object Properties -> merge or clash
    for (const funcProp of kb.functionalObjectProperties) {
      const pairs = getRolePairs(st, funcProp);
      const bySubj = new Map<string, string[]>();
      for (const [s, o] of pairs) {
        const list = bySubj.get(s) ?? [];
        if (!list.includes(o)) list.push(o);
        bySubj.set(s, list);
      }
      for (const [s, objs] of bySubj) {
        if (objs.length > 1) {
          if (!mergeIndividuals(st, objs[0]!, objs[1]!)) {
            return { clash: `FunctionalObjectProperty(${funcProp}) violated on '${s}'` };
          }
          changed = true;
          break;
        }
      }
    }
    for (const invFuncProp of kb.inverseFunctionalObjectProperties) {
      const pairs = getRolePairs(st, invFuncProp);
      const byObj = new Map<string, string[]>();
      for (const [s, o] of pairs) {
        const list = byObj.get(o) ?? [];
        if (!list.includes(s)) list.push(s);
        byObj.set(o, list);
      }
      for (const [o, subjs] of byObj) {
        if (subjs.length > 1) {
          if (!mergeIndividuals(st, subjs[0]!, subjs[1]!)) {
            return { clash: `InverseFunctionalObjectProperty(${invFuncProp}) violated on '${o}'` };
          }
          changed = true;
          break;
        }
      }
    }

    // 5b. HasKey axioms: named instances of C sharing all key object & data property values must be identical
    for (const hk of kb.hasKeyAxioms) {
      const namedMembers = [...st.nominalIndividuals].filter(
        (ind) => st.individuals.has(ind) && satisfiesConceptDeterministically(st, ind, hk.classExpr),
      );
      let mergedInKey = false;
      for (let i = 0; i < namedMembers.length && !mergedInKey; i++) {
        for (let j = i + 1; j < namedMembers.length && !mergedInKey; j++) {
          const x = getRep(st, namedMembers[i]!);
          const y = getRep(st, namedMembers[j]!);
          if (x === y) continue;

          let allMatch = true;
          for (const op of hk.objectProperties) {
            const pairs = getRolePairs(st, op);
            const xVals = new Set(pairs.filter(([s, o]) => s === x && st.nominalIndividuals.has(o)).map(([, o]) => o));
            const sharesNamed = pairs.some(([s, o]) => s === y && xVals.has(o));
            if (!sharesNamed) {
              allMatch = false;
              break;
            }
          }
          if (!allMatch) continue;

          for (const dp of hk.dataProperties) {
            const xLits = st.dataLiterals.get(`${x}|${dp}`);
            const yLits = st.dataLiterals.get(`${y}|${dp}`);
            if (!xLits || !yLits) {
              allMatch = false;
              break;
            }
            let sharesLit = false;
            for (const v of xLits) {
              if (yLits.has(v)) {
                sharesLit = true;
                break;
              }
            }
            if (!sharesLit) {
              allMatch = false;
              break;
            }
          }

          if (allMatch) {
            if (!mergeIndividuals(st, x, y)) {
              return { clash: `HasKey(${exprKey(hk.classExpr)}) violated by distinct individuals '${x}' and '${y}'` };
            }
            changed = true;
            mergedInKey = true;
          }
        }
      }
    }

    // 6. Concept unfolding, Absorbed GCI (Unary + Binary) & Indexed Disjointness
    for (const ind of [...st.individuals]) {
      const conceptMap = st.conceptsByInd.get(ind);
      if (!conceptMap) continue;
      const currentConcepts = [...conceptMap.values()];

      // 6a. O(deg) Lazy Unfolding via Absorbed Unary/N-ary GCIs, Contrapositives & Named-Class Disjointness
      for (const c of currentConcepts) {
        if (c.kind === "NamedClass") {
          const cDeps = st.conceptDeps.get(`${ind}|${exprKey(c)}`) ?? new Set<number>();
          const unarySups = absorption.unaryByClass.get(c.iri);
          if (unarySups) {
            for (let i = 0; i < unarySups.length; i++) {
              if (addConcept(st, ind, unarySups[i]!, cDeps)) changed = true;
            }
          }
          const binList = absorption.binaryByClass.get(c.iri);
          if (binList) {
            for (let i = 0; i < binList.length; i++) {
              const entry = binList[i]!;
              let allPresent = true;
              for (let p = 0; p < entry.partners.length; p++) {
                if (!conceptMap.has(`C:${entry.partners[p]!}`)) {
                  allPresent = false;
                  break;
                }
              }
              if (allPresent) {
                let mergedDeps = cDeps;
                let copied = false;
                for (let p = 0; p < entry.partners.length; p++) {
                  const pDeps = st.conceptDeps.get(`${ind}|C:${entry.partners[p]!}`);
                  if (pDeps && pDeps.size > 0) {
                    if (!copied) {
                      mergedDeps = new Set<number>(cDeps);
                      copied = true;
                    }
                    for (const d of pDeps) mergedDeps.add(d);
                  }
                }
                if (addConcept(st, ind, entry.sup, mergedDeps)) changed = true;
              }
            }
          }
          const disjNegs = absorption.disjointByClass.get(c.iri);
          if (disjNegs) {
            for (let i = 0; i < disjNegs.length; i++) {
              if (addConcept(st, ind, disjNegs[i]!, cDeps)) changed = true;
            }
          }
          const contraPos = absorption.contraByPosClass.get(c.iri);
          if (contraPos) {
            for (let i = 0; i < contraPos.length; i++) {
              if (addConcept(st, ind, contraPos[i]!, cDeps)) changed = true;
            }
          }
        } else if (c.kind === "ObjectComplementOf" && c.operand.kind === "NamedClass") {
          const cDeps = st.conceptDeps.get(`${ind}|${exprKey(c)}`) ?? new Set<number>();
          const negSups = absorption.byNegClass.get(c.operand.iri);
          if (negSups) {
            for (let i = 0; i < negSups.length; i++) {
              if (addConcept(st, ind, negSups[i]!, cDeps)) changed = true;
            }
          }
          const contraNeg = absorption.contraByNegClass.get(c.operand.iri);
          if (contraNeg) {
            for (let i = 0; i < contraNeg.length; i++) {
              if (addConcept(st, ind, contraNeg[i]!, cDeps)) changed = true;
            }
          }
        } else if (c.kind === "ObjectAllValuesFrom") {
          const allSups = absorption.allGcisByKey.get(exprKey(c));
          if (allSups) {
            const cDeps = st.conceptDeps.get(`${ind}|${exprKey(c)}`) ?? new Set<number>();
            for (let i = 0; i < allSups.length; i++) {
              if (addConcept(st, ind, allSups[i]!, cDeps)) changed = true;
            }
          }
        }
      }

      // 6a-some. Absorbed ObjectSomeValuesFrom GCIs (only for properties where `ind` has outgoing edges)
      if (absorption.someGcisByProp.size > 0) {
        for (const [prop, entries] of absorption.someGcisByProp) {
          const edgeSet = st.roleEdges.get(prop);
          if (!edgeSet || edgeSet.size === 0) continue;
          const succs: string[] = [];
          for (const [s, o] of getRolePairs(st, prop)) {
            if (s === ind) succs.push(o);
          }
          if (succs.length === 0) continue;
          for (let i = 0; i < entries.length; i++) {
            const entry = entries[i]!;
            if (succs.some((o) => satisfiesConceptDeterministically(st, o, entry.filler))) {
              if (addConcept(st, ind, entry.sup)) changed = true;
            }
          }
        }
      }

      // 6b. Remaining Non-Absorbable General GCIs
      for (const ax of absorption.generalGcis) {
        if (satisfiesConceptDeterministically(st, ind, ax.sub)) {
          if (addConcept(st, ind, ax.sup)) changed = true;
        }
      }

      // 6c. Remaining Complex-Expression DisjointClasses Sets
      for (const disjSet of absorption.generalDisjointSets) {
        for (let i = 0; i < disjSet.length; i++) {
          if (satisfiesConceptDeterministically(st, ind, disjSet[i]!)) {
            for (let j = 0; j < disjSet.length; j++) {
              if (i !== j) {
                if (addConcept(st, ind, negateClassExpr(disjSet[j]!))) changed = true;
              }
            }
          }
        }
      }

      for (const c of currentConcepts) {
        if (c.kind === "ObjectIntersectionOf") {
          const cDeps = st.conceptDeps.get(`${ind}|${exprKey(c)}`) ?? new Set<number>();
          for (const op of c.operands) {
            if (addConcept(st, ind, op, cDeps)) changed = true;
          }
        } else if (c.kind === "ObjectUnionOf") {
          if (c.operands.length === 0) {
            const cDeps = st.conceptDeps.get(`${ind}|${exprKey(c)}`);
            return { clash: `Empty ObjectUnionOf on '${ind}'`, clashDeps: cDeps ? new Set(cDeps) : undefined };
          }
          // Deterministic unit propagation: eliminate operands whose direct negation is in `conceptMap`
          let alreadyTrue = false;
          let openOp: TableauClassExpr | null = null;
          let openCount = 0;
          const falsifiedNegKeys: string[] = [];
          for (let i = 0; i < c.operands.length; i++) {
            const op = c.operands[i]!;
            if (hasConcept(st, ind, op) || (op.kind === "NamedClass" && op.iri === "owl:Thing")) {
              alreadyTrue = true;
              break;
            }
            const negKey = exprKey(negateClassExpr(op));
            if (conceptMap.has(negKey) || (op.kind === "NamedClass" && op.iri === "owl:Nothing")) {
              falsifiedNegKeys.push(negKey);
            } else {
              openOp = op;
              openCount++;
              if (openCount > 1) break;
            }
          }
          if (!alreadyTrue && openCount === 0) {
            const merged = new Set<number>(st.conceptDeps.get(`${ind}|${exprKey(c)}`));
            for (const nk of falsifiedNegKeys) {
              const nd = st.conceptDeps.get(`${ind}|${nk}`);
              if (nd) for (const d of nd) merged.add(d);
            }
            return { clash: `All operands of ObjectUnionOf falsified on '${ind}'`, clashDeps: merged };
          }
          if (!alreadyTrue && openCount === 1 && openOp) {
            const merged = new Set<number>(st.conceptDeps.get(`${ind}|${exprKey(c)}`));
            for (const nk of falsifiedNegKeys) {
              const nd = st.conceptDeps.get(`${ind}|${nk}`);
              if (nd) for (const d of nd) merged.add(d);
            }
            if (addConcept(st, ind, openOp, merged)) changed = true;
          }
        } else if (c.kind === "ObjectComplementOf") {
          const inner = c.operand;
          // De Morgan and NNF laws
          if (inner.kind === "ObjectUnionOf") {
            for (const op of inner.operands) {
              if (addConcept(st, ind, negateClassExpr(op))) changed = true;
            }
          } else if (inner.kind === "ObjectIntersectionOf") {
            const negOps = inner.operands.map((op) => negateClassExpr(op));
            if (addConcept(st, ind, { kind: "ObjectUnionOf", operands: negOps })) changed = true;
          } else if (inner.kind === "ObjectSomeValuesFrom") {
            if (
              addConcept(st, ind, {
                kind: "ObjectAllValuesFrom",
                property: inner.property,
                filler: negateClassExpr(inner.filler),
              })
            ) {
              changed = true;
            }
          } else if (inner.kind === "ObjectAllValuesFrom") {
            if (
              addConcept(st, ind, {
                kind: "ObjectSomeValuesFrom",
                property: inner.property,
                filler: negateClassExpr(inner.filler),
              })
            ) {
              changed = true;
            }
          } else if (inner.kind === "ObjectCardinality") {
            if (inner.cardType === "min") {
              if (inner.count <= 0) {
                if (addConcept(st, ind, { kind: "NamedClass", iri: "owl:Nothing" })) changed = true;
              } else {
                if (
                  addConcept(st, ind, {
                    kind: "ObjectCardinality",
                    cardType: "max",
                    count: inner.count - 1,
                    property: inner.property,
                    filler: inner.filler,
                  })
                ) {
                  changed = true;
                }
              }
            } else if (inner.cardType === "max") {
              if (
                addConcept(st, ind, {
                  kind: "ObjectCardinality",
                  cardType: "min",
                  count: inner.count + 1,
                  property: inner.property,
                  filler: inner.filler,
                })
              ) {
                changed = true;
              }
            } else if (inner.cardType === "exact") {
              const disj: TableauClassExpr[] = [];
              if (inner.count > 0) {
                disj.push({
                  kind: "ObjectCardinality",
                  cardType: "max",
                  count: inner.count - 1,
                  property: inner.property,
                  filler: inner.filler,
                });
              }
              disj.push({
                kind: "ObjectCardinality",
                cardType: "min",
                count: inner.count + 1,
                property: inner.property,
                filler: inner.filler,
              });
              if (addConcept(st, ind, { kind: "ObjectUnionOf", operands: disj })) changed = true;
            }
          } else if (inner.kind === "DataCardinality") {
            if (inner.cardType === "min") {
              if (inner.count <= 0) {
                if (addConcept(st, ind, { kind: "NamedClass", iri: "owl:Nothing" })) changed = true;
              } else {
                if (
                  addConcept(st, ind, {
                    kind: "DataCardinality",
                    cardType: "max",
                    count: inner.count - 1,
                    property: inner.property,
                    range: inner.range,
                  })
                ) {
                  changed = true;
                }
              }
            } else if (inner.cardType === "max") {
              if (
                addConcept(st, ind, {
                  kind: "DataCardinality",
                  cardType: "min",
                  count: inner.count + 1,
                  property: inner.property,
                  range: inner.range,
                })
              ) {
                changed = true;
              }
            } else if (inner.cardType === "exact") {
              const disj: TableauClassExpr[] = [];
              if (inner.count > 0) {
                disj.push({
                  kind: "DataCardinality",
                  cardType: "max",
                  count: inner.count - 1,
                  property: inner.property,
                  range: inner.range,
                });
              }
              disj.push({
                kind: "DataCardinality",
                cardType: "min",
                count: inner.count + 1,
                property: inner.property,
                range: inner.range,
              });
              if (addConcept(st, ind, { kind: "ObjectUnionOf", operands: disj })) changed = true;
            }
          } else if (inner.kind === "ObjectHasValue") {
            ensureIndividual(st, inner.individual, true);
            const set = st.negRoleEdges.get(inner.property) ?? new Set<string>();
            const edgeKey = `${getRep(st, ind)}|${getRep(st, inner.individual)}`;
            if (!set.has(edgeKey)) {
              set.add(edgeKey);
              st.negRoleEdges.set(inner.property, set);
              changed = true;
            }
          } else if (inner.kind === "ObjectHasSelf") {
            const set = st.negRoleEdges.get(inner.property) ?? new Set<string>();
            const rep = getRep(st, ind);
            const edgeKey = `${rep}|${rep}`;
            if (!set.has(edgeKey)) {
              set.add(edgeKey);
              st.negRoleEdges.set(inner.property, set);
              changed = true;
            }
          } else if (inner.kind === "ObjectOneOf") {
            const rep = getRep(st, ind);
            for (const nom of inner.individuals) {
              ensureIndividual(st, nom, true);
              const nomRep = getRep(st, nom);
              if (rep === nomRep) {
                return { clash: `Clash on '${ind}': member of ObjectComplementOf(ObjectOneOf(${nom}))` };
              }
              const pk = pairKey(rep, nomRep);
              if (!st.differentPairs.has(pk)) {
                st.differentPairs.add(pk);
                changed = true;
              }
            }
          } else if (inner.kind === "DataHasValue") {
            const key = `${ind}|${inner.property}`;
            const set = st.negDataLiterals.get(key) ?? new Set<string>();
            const strVal = String(inner.value);
            if (!set.has(strVal)) {
              set.add(strVal);
              st.negDataLiterals.set(key, set);
              changed = true;
            }
          } else if (inner.kind === "DataSomeValuesFrom") {
            const r = inner.range;
            const branches: DataRangeSpec[] = [];
            for (const f of r.facets) {
              if (f.facet === "minInclusive") {
                branches.push({ datatypeIri: r.datatypeIri, facets: [{ facet: "maxExclusive", value: f.value }] });
              } else if (f.facet === "minExclusive") {
                branches.push({ datatypeIri: r.datatypeIri, facets: [{ facet: "maxInclusive", value: f.value }] });
              } else if (f.facet === "maxInclusive") {
                branches.push({ datatypeIri: r.datatypeIri, facets: [{ facet: "minExclusive", value: f.value }] });
              } else if (f.facet === "maxExclusive") {
                branches.push({ datatypeIri: r.datatypeIri, facets: [{ facet: "minInclusive", value: f.value }] });
              }
            }
            if (branches.length === 1) {
              if (
                addConcept(st, ind, {
                  kind: "DataAllValuesFrom",
                  property: inner.property,
                  range: branches[0]!,
                })
              ) {
                changed = true;
              }
            } else if (branches.length > 1) {
              if (
                addConcept(st, ind, {
                  kind: "ObjectUnionOf",
                  operands: branches.map((b) => ({
                    kind: "DataAllValuesFrom" as const,
                    property: inner.property,
                    range: b,
                  })),
                })
              ) {
                changed = true;
              }
            }
          } else if (inner.kind === "DataAllValuesFrom") {
            const r = inner.range;
            const branches: DataRangeSpec[] = [];
            for (const f of r.facets) {
              if (f.facet === "minInclusive") {
                branches.push({ datatypeIri: r.datatypeIri, facets: [{ facet: "maxExclusive", value: f.value }] });
              } else if (f.facet === "minExclusive") {
                branches.push({ datatypeIri: r.datatypeIri, facets: [{ facet: "maxInclusive", value: f.value }] });
              } else if (f.facet === "maxInclusive") {
                branches.push({ datatypeIri: r.datatypeIri, facets: [{ facet: "minExclusive", value: f.value }] });
              } else if (f.facet === "maxExclusive") {
                branches.push({ datatypeIri: r.datatypeIri, facets: [{ facet: "minInclusive", value: f.value }] });
              }
            }
            if (branches.length === 1) {
              if (
                addConcept(st, ind, {
                  kind: "DataSomeValuesFrom",
                  property: inner.property,
                  range: branches[0]!,
                })
              ) {
                changed = true;
              }
            } else if (branches.length > 1) {
              if (
                addConcept(st, ind, {
                  kind: "ObjectUnionOf",
                  operands: branches.map((b) => ({
                    kind: "DataSomeValuesFrom" as const,
                    property: inner.property,
                    range: b,
                  })),
                })
              ) {
                changed = true;
              }
            }
          }
        } else if (c.kind === "ObjectHasValue") {
          ensureIndividual(st, c.individual, true);
          if (addRoleEdge(st, c.property, ind, c.individual)) changed = true;
        } else if (c.kind === "ObjectHasSelf") {
          if (addRoleEdge(st, c.property, ind, ind)) changed = true;
        } else if (c.kind === "ObjectAllValuesFrom") {
          for (const [s, o] of getRolePairs(st, c.property)) {
            if (s === ind && addConcept(st, o, c.filler)) {
              changed = true;
            }
          }
        } else if (c.kind === "ObjectCardinality" && c.cardType === "exact") {
          if (
            addConcept(st, ind, {
              kind: "ObjectCardinality",
              cardType: "min",
              count: c.count,
              property: c.property,
              filler: c.filler,
            })
          ) {
            changed = true;
          }
          if (
            addConcept(st, ind, {
              kind: "ObjectCardinality",
              cardType: "max",
              count: c.count,
              property: c.property,
              filler: c.filler,
            })
          ) {
            changed = true;
          }
        } else if (c.kind === "ObjectCardinality" && c.cardType === "max" && c.count === 0) {
          // <= 0 R.C is equivalent to \forall R. \neg C
          if (
            addConcept(st, ind, {
              kind: "ObjectAllValuesFrom",
              property: c.property,
              filler: negateClassExpr(c.filler),
            })
          ) {
            changed = true;
          }
        } else if (c.kind === "DataCardinality" && c.cardType === "exact") {
          if (
            addConcept(st, ind, {
              kind: "DataCardinality",
              cardType: "min",
              count: c.count,
              property: c.property,
              range: c.range,
            })
          ) {
            changed = true;
          }
          if (
            addConcept(st, ind, {
              kind: "DataCardinality",
              cardType: "max",
              count: c.count,
              property: c.property,
              range: c.range,
            })
          ) {
            changed = true;
          }
        } else if (c.kind === "DataCardinality" && c.cardType === "min" && c.count > 0) {
          const key = `${ind}|${c.property}`;
          const list = st.dataSomeRanges.get(key) ?? [];
          const rKey = JSON.stringify(c.range);
          if (!list.some((r) => JSON.stringify(r) === rKey)) {
            list.push(c.range);
            st.dataSomeRanges.set(key, list);
            changed = true;
          }
        } else if (c.kind === "DataAllValuesFrom") {
          const key = `${ind}|${c.property}`;
          if (!c.range.negated && !hasStringFacets(c.range)) {
            const prev = st.dataIntervals.get(key) ?? createDefaultInterval(c.range.datatypeIri);
            const nextIv = intersectIntervalWithRange(prev, c.range);
            if (
              nextIv.min !== prev.min ||
              nextIv.max !== prev.max ||
              nextIv.minInclusive !== prev.minInclusive ||
              nextIv.maxInclusive !== prev.maxInclusive ||
              nextIv.integerOnly !== prev.integerOnly ||
              !st.dataIntervals.has(key)
            ) {
              st.dataIntervals.set(key, nextIv);
              changed = true;
            }
          }
          if (c.range.negated || hasStringFacets(c.range)) {
            const allList = st.dataAllRanges.get(key) ?? [];
            const rKey = JSON.stringify(c.range);
            if (!allList.some((r) => JSON.stringify(r) === rKey)) {
              allList.push(c.range);
              st.dataAllRanges.set(key, allList);
              changed = true;
            }
          }
        } else if (c.kind === "DataSomeValuesFrom") {
          const key = `${ind}|${c.property}`;
          const list = st.dataSomeRanges.get(key) ?? [];
          const rKey = JSON.stringify(c.range);
          if (!list.some((r) => JSON.stringify(r) === rKey)) {
            list.push(c.range);
            st.dataSomeRanges.set(key, list);
            changed = true;
          }
        } else if (c.kind === "DataHasValue") {
          const key = `${ind}|${c.property}`;
          const set = st.dataLiterals.get(key) ?? new Set<string>();
          const strVal = String(c.value);
          if (!set.has(strVal)) {
            set.add(strVal);
            st.dataLiterals.set(key, set);
            changed = true;
          }
        }
      }
    }

    // 7. Reverse ObjectHasValue recognition: if (x, a) in R and a is nominal, x in ObjectHasValue(R, a)
    for (const [prop, edges] of st.roleEdges) {
      for (const e of edges) {
        const idx = e.indexOf("|");
        const s = getRep(st, e.slice(0, idx));
        const o = getRep(st, e.slice(idx + 1));
        if (st.nominalIndividuals.has(o)) {
          if (addConcept(st, s, { kind: "ObjectHasValue", property: prop, individual: o })) {
            changed = true;
          }
        }
        if (s === o) {
          if (addConcept(st, s, { kind: "ObjectHasSelf", property: prop })) {
            changed = true;
          }
        }
      }
    }

    // 8. Clash detection
    const clash = detectClashWithDeps(kb, st);
    if (clash) return { clash: clash.message, clashDeps: clash.deps, truncated };

    // 9. Existential (\exists R.C) and MinCardinality (\ge n R.C) witness generation (with ancestor subset blocking)
    for (const ind of [...st.individuals]) {
      const conceptMap = st.conceptsByInd.get(ind);
      if (!conceptMap) continue;
      for (const c of [...conceptMap.values()]) {
        if (c.kind === "ObjectSomeValuesFrom") {
          const wKey = `${ind}|SOME|${exprKey(c)}`;
          if (st.appliedWitnesses.has(wKey)) continue;
          // Check if an existing R-successor already satisfies filler
          const succs = getRolePairs(st, c.property)
            .filter(([s]) => s === ind)
            .map(([, o]) => o);
          if (succs.some((o) => satisfiesConceptDeterministically(st, o, c.filler))) {
            st.appliedWitnesses.add(wKey);
            continue;
          }
          // Ancestor subset blocking: block anonymous witness generation if an ancestor has a superset of concepts
          if (
            isBlocked(st, ind, bounds.maxWitnesses) ||
            st.nextAnonId > bounds.maxWitnesses ||
            (ind.startsWith("_:anon") && st.nextAnonId > bounds.maxAnonDepthWitnesses)
          ) {
            st.appliedWitnesses.add(wKey);
            continue;
          }
          st.appliedWitnesses.add(wKey);
          const newInd = `_:anon${st.nextAnonId++}`;
          ensureIndividual(st, newInd, false);
          st.parentOf.set(newInd, ind);
          addRoleEdge(st, c.property, ind, newInd);
          addConcept(st, newInd, c.filler);
          changed = true;
        } else if (c.kind === "ObjectCardinality" && c.cardType === "min" && c.count > 0) {
          const wKey = `${ind}|MIN|${exprKey(c)}`;
          if (st.appliedWitnesses.has(wKey)) continue;
          const existingQualified = getRolePairs(st, c.property)
            .filter(([s, o]) => s === ind && satisfiesConceptDeterministically(st, o, c.filler))
            .map(([, o]) => o);
          const uniqueExisting = [...new Set(existingQualified)];
          // Only reuse existing if they are pairwise distinct
          let canReuseAll = uniqueExisting.length >= c.count;
          if (canReuseAll) {
            for (let i = 0; i < c.count && canReuseAll; i++) {
              for (let j = i + 1; j < c.count; j++) {
                if (!st.differentPairs.has(pairKey(uniqueExisting[i]!, uniqueExisting[j]!))) {
                  canReuseAll = false;
                  break;
                }
              }
            }
          }
          if (canReuseAll) {
            st.appliedWitnesses.add(wKey);
            continue;
          }
          if (
            isBlocked(st, ind, bounds.maxWitnesses) ||
            st.nextAnonId > bounds.maxWitnesses ||
            (ind.startsWith("_:anon") && st.nextAnonId > bounds.maxAnonDepthWitnesses)
          ) {
            st.appliedWitnesses.add(wKey);
            continue;
          }
          st.appliedWitnesses.add(wKey);
          const created: string[] = [];
          for (let k = 0; k < c.count; k++) {
            const newInd = `_:anon${st.nextAnonId++}`;
            ensureIndividual(st, newInd, false);
            st.parentOf.set(newInd, ind);
            addRoleEdge(st, c.property, ind, newInd);
            addConcept(st, newInd, c.filler);
            created.push(newInd);
          }
          for (let i = 0; i < created.length; i++) {
            for (let j = i + 1; j < created.length; j++) {
              st.differentPairs.add(pairKey(created[i]!, created[j]!));
            }
          }
          changed = true;
        }
      }
    }
    if (changed && iterations >= bounds.maxIterations) {
      truncated = true;
    }
  }
  if (st.nextAnonId > bounds.maxWitnesses) {
    truncated = true;
  }

  // Check clashes again after saturation (with conflict dependency tracking for backjumping)
  const finalClash = detectClashWithDeps(kb, st);
  if (finalClash) return { clash: finalClash.message, clashDeps: finalClash.deps, truncated };

  // ── Nondeterministic Branching Rules (Or-Rule, OneOf-Rule, MaxCard Choose & Merge Rules) ──

  for (const ind of [...st.individuals]) {
    const conceptMap = st.conceptsByInd.get(ind);
    if (!conceptMap) continue;

    for (const c of [...conceptMap.values()]) {
      // 1. Disjunction (ObjectUnionOf): branch on each operand
      if (c.kind === "ObjectUnionOf") {
        if (c.operands.length === 0) {
          return { clash: `Empty ObjectUnionOf on '${ind}'` };
        }
        if (!c.operands.some((op) => satisfiesConceptDeterministically(st, ind, op))) {
          const unionDeps = st.conceptDeps.get(`${ind}|${exprKey(c)}`);
          return {
            branches: c.operands.map((op) => (choiceId: number) => {
              const next = cloneState(st);
              const branchDeps = new Set<number>(unionDeps);
              branchDeps.add(choiceId);
              addConcept(next, ind, op, branchDeps);
              return next;
            }),
          };
        }
      }

      // 2. Nominal enumeration (ObjectOneOf): branch on merging `ind` with one of `c.individuals`
      if (c.kind === "ObjectOneOf") {
        if (c.individuals.length === 0) {
          return { clash: `Empty ObjectOneOf on '${ind}'` };
        }
        const repInd = getRep(st, ind);
        const alreadyMerged = c.individuals.some((nom) => getRep(st, nom) === repInd);
        if (!alreadyMerged) {
          return {
            branches: c.individuals.map((nom) => () => {
              const next = cloneState(st);
              ensureIndividual(next, nom, true);
              if (!mergeIndividuals(next, repInd, nom)) return null;
              return next;
            }),
          };
        }
      }

      // 3. Qualified Max Cardinality (\le n R.C): Choose-rule & Merge-rule
      if (c.kind === "ObjectCardinality" && c.cardType === "max" && c.count >= 1) {
        const rSuccs = [
          ...new Set(
            getRolePairs(st, c.property)
              .filter(([s]) => s === ind)
              .map(([, o]) => o),
          ),
        ];

        // Choose-rule: ensure every R-successor is decided wrt C or \neg C
        for (const succ of rSuccs) {
          const hasPos = satisfiesConceptDeterministically(st, succ, c.filler);
          const hasNeg = satisfiesConceptDeterministically(st, succ, negateClassExpr(c.filler));
          const choiceKey = `${ind}|${c.property}|${exprKey(c.filler)}|${succ}`;
          if (!hasPos && !hasNeg && !st.appliedChoices.has(choiceKey)) {
            return {
              branches: [
                () => {
                  const next = cloneState(st);
                  next.appliedChoices.add(choiceKey);
                  addConcept(next, succ, c.filler);
                  return next;
                },
                () => {
                  const next = cloneState(st);
                  next.appliedChoices.add(choiceKey);
                  addConcept(next, succ, negateClassExpr(c.filler));
                  return next;
                },
              ],
            };
          }
        }

        // Merge-rule: if > c.count R-successors satisfy C, branch over merging any mergeable pair
        const qualifiedSuccs = rSuccs.filter((succ) => satisfiesConceptDeterministically(st, succ, c.filler));
        if (qualifiedSuccs.length > c.count) {
          const mergeBranches: Array<() => TableauState | null> = [];
          for (let i = 0; i < qualifiedSuccs.length; i++) {
            for (let j = i + 1; j < qualifiedSuccs.length; j++) {
              const u = qualifiedSuccs[i]!;
              const v = qualifiedSuccs[j]!;
              if (!st.differentPairs.has(pairKey(u, v))) {
                mergeBranches.push(() => {
                  const next = cloneState(st);
                  if (!mergeIndividuals(next, u, v)) return null;
                  return next;
                });
              }
            }
          }
          if (mergeBranches.length === 0) {
            return {
              clash: `ObjectMaxCardinality(${c.count} ${c.property}) violated on '${ind}': found ${qualifiedSuccs.length} pairwise distinct successors`,
            };
          }
          return { branches: mergeBranches };
        }
      }
    }
  }

  return truncated ? { truncated: true } : {};
}

/**
 * Depth-first backtracking tableau search with dependency-directed backjumping.
 * Returns a clash-free completed `TableauState` if one exists, or `{ model: null, clashes }` if all branches close.
 */
export function solveTableauSearch(
  kb: TableauKB,
  initialState: TableauState,
  getAbsorptionIndex: () => AbsorptionIndex,
  bounds: SaturationBounds,
  maxDepth = 64,
): { model: TableauState | null; clashes: string[]; truncated: boolean; backjumpCount: number } {
  const clashes: string[] = [];
  let truncated = false;
  let nextChoiceId = 1;
  let backjumpCount = 0;

  const dfs = (st: TableauState, depth: number): { model: TableauState | null; deps?: Set<number> | undefined } => {
    const res = saturateDeterministic(kb, st, getAbsorptionIndex(), bounds);
    if (res.truncated) truncated = true;
    if (res.clash) {
      clashes.push(res.clash);
      return { model: null, deps: res.clashDeps };
    }
    if (!res.branches || res.branches.length === 0) {
      return { model: st };
    }
    if (depth >= maxDepth) {
      truncated = true;
      clashes.push(`Maximum tableau branching depth (${maxDepth}) exceeded`);
      return { model: null };
    }

    const choiceId = nextChoiceId++;
    const combinedDeps = new Set<number>();
    let allHaveDeps = true;

    for (let i = 0; i < res.branches.length; i++) {
      // Stamp activeBranchDeps with `choiceId` for rules that do not pass exactDeps,
      // and pass `choiceId` directly to branch constructors (e.g. ObjectUnionOf) for tight backjumping.
      st.activeBranchDeps.add(choiceId);
      const nextSt = res.branches[i]!(choiceId);
      st.activeBranchDeps.delete(choiceId);
      if (!nextSt) {
        allHaveDeps = false;
        continue;
      }
      const sub = dfs(nextSt, depth + 1);
      if (sub.model) return sub;

      if (sub.deps !== undefined) {
        // Dependency-directed backjumping: if this clash did not depend on `choiceId`,
        // none of the remaining sibling branches can resolve it — jump back immediately!
        if (!sub.deps.has(choiceId)) {
          if (i + 1 < res.branches.length) {
            backjumpCount++;
          }
          return { model: null, deps: sub.deps };
        }
        for (const d of sub.deps) {
          if (d !== choiceId) combinedDeps.add(d);
        }
      } else {
        allHaveDeps = false;
      }
    }
    return { model: null, deps: allHaveDeps ? combinedDeps : undefined };
  };

  const solved = dfs(initialState, 0);
  return { model: solved.model, clashes, truncated, backjumpCount };
}
