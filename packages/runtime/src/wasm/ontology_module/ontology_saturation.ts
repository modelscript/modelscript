// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  AXIOM_CLASS_ASSERT,
  AXIOM_DISJUNCTIVE_CLASS,
  AXIOM_FLAG_LHS_EXISTENTIAL,
  AXIOM_FUNCTIONAL_OBJ_PROP,
  AXIOM_INVERSE_PROP,
  AXIOM_OBJECT_SOME_VALUES_FROM,
  AXIOM_OBJ_PROP_ASSERT,
  AXIOM_SAME_INDIVIDUAL,
  AXIOM_SELF_RESTRICTION,
  AXIOM_SHACL_RULE,
  AXIOM_STRIDE,
  AXIOM_SUBCLASS_OF,
  AXIOM_SUB_PROPERTY_CHAIN,
  AXIOM_SYMMETRIC_PROP,
  AXIOM_UNIVERSAL_RESTRICTION,
} from "./ontology_constants";
import { OntologyStoreState } from "./ontology_store_state";
import {
  storeAreDisjoint,
  storeComputeIntervalIndex,
  storeIsInstanceOf,
  storeIsSubClassOf,
} from "./ontology_taxonomy";

/**
 * Consequence-based saturation for Functional Object Properties:
 * `Func(R) ∧ R(x, y) ∧ R(x, z) ⇒ y ≡ z`.
 */
export function storeSaturateFunctionalProperties(store: OntologyStoreState): u32 {
  let newInferences: u32 = 0;

  for (let i: u32 = 1; i < store.axiomCount; i++) {
    if (store.axiomActive.get(i) == 0) continue;
    let bIdx = i * AXIOM_STRIDE;
    let aType = (store.axiomTable.get(bIdx + 0) & 0xffff) as u16;

    if (aType == AXIOM_FUNCTIONAL_OBJ_PROP) {
      let prop = store.axiomTable.get(bIdx + 2);

      for (let j: u32 = 1; j < store.axiomCount; j++) {
        if (store.axiomActive.get(j) == 0) continue;
        let jIdx = j * AXIOM_STRIDE;
        let jType = (store.axiomTable.get(jIdx + 0) & 0xffff) as u16;

        if (jType == AXIOM_OBJ_PROP_ASSERT && store.axiomTable.get(jIdx + 2) == prop) {
          let subj = store.axiomTable.get(jIdx + 1);
          let obj1 = store.axiomTable.get(jIdx + 3);

          for (let k: u32 = j + 1; k < store.axiomCount; k++) {
            if (store.axiomActive.get(k) == 0) continue;
            let kIdx = k * AXIOM_STRIDE;
            let kType = (store.axiomTable.get(kIdx + 0) & 0xffff) as u16;

            if (kType == AXIOM_OBJ_PROP_ASSERT &&
                store.axiomTable.get(kIdx + 2) == prop &&
                store.axiomTable.get(kIdx + 1) == subj) {
              let obj2 = store.axiomTable.get(kIdx + 3);

              if (obj1 != 0 && obj2 != 0 && !store.areSameIndividual(obj1, obj2)) {
                store.unionInds(obj1, obj2);
                store.addAxiom(AXIOM_SAME_INDIVIDUAL, 0, obj1, 0, obj2, 1);
                newInferences++;
                store.propagateEquivalentIndividualTypes(obj1, obj2);
              }
            }
          }
        }
      }
    }
  }

  return newInferences;
}

/**
 * EL++ Consequence-based saturation rules (`CR1` - `CR4`).
 */
export function storeSaturateELRules(store: OntologyStoreState): u32 {
  let newInferences: u32 = 0;
  let changed = true;
  let iterations: u32 = 0;

  while (changed && iterations < 1000) {
    changed = false;
    iterations++;

    for (let i: u32 = 1; i < store.axiomCount; i++) {
      if (store.axiomActive.get(i) == 0) continue;
      let bIdx1 = i * AXIOM_STRIDE;
      let tLang1 = store.axiomTable.get(bIdx1 + 0);
      let aType1 = (tLang1 & 0xffff) as u16;

      if (aType1 == AXIOM_SUBCLASS_OF) {
        let c = store.axiomTable.get(bIdx1 + 1);
        let d = store.axiomTable.get(bIdx1 + 3);

        if (c != 0 && d != 0 && c != d) {
          let axId2 = store.spoHead.get(d as u64) as u32;
          while (axId2 != 0) {
            if (store.axiomActive.get(axId2) != 0) {
              let bIdx2 = axId2 * AXIOM_STRIDE;
              let aType2 = (store.axiomTable.get(bIdx2 + 0) & 0xffff) as u16;
              if (aType2 == AXIOM_SUBCLASS_OF) {
                let e = store.axiomTable.get(bIdx2 + 3);
                if (e != 0 && e != c && e != d) {
                  if (!store.hasDirectSubclass(c, e)) {
                    store.addAxiom(AXIOM_SUBCLASS_OF, 0, c, 0, e, 1);
                    newInferences++;
                    changed = true;
                  }
                }
              }
            }
            axId2 = store.nextSpo.get(axId2);
          }
        }
      } else if (aType1 == AXIOM_OBJECT_SOME_VALUES_FROM && (store.axiomTable.get(bIdx1 + 4) & AXIOM_FLAG_LHS_EXISTENTIAL) == 0) {
        let c = store.axiomTable.get(bIdx1 + 1);
        let r = store.axiomTable.get(bIdx1 + 2);
        let d = store.axiomTable.get(bIdx1 + 3);

        for (let j: u32 = 1; j < store.axiomCount; j++) {
          if (store.axiomActive.get(j) == 0) continue;
          let bIdx2 = j * AXIOM_STRIDE;
          let aType2 = (store.axiomTable.get(bIdx2 + 0) & 0xffff) as u16;
          if (
            aType2 == AXIOM_OBJECT_SOME_VALUES_FROM &&
            (store.axiomTable.get(bIdx2 + 4) & AXIOM_FLAG_LHS_EXISTENTIAL) != 0
          ) {
            let exClass = store.axiomTable.get(bIdx2 + 1);
            let r2 = store.axiomTable.get(bIdx2 + 2);
            let e = store.axiomTable.get(bIdx2 + 3);

            if (r == r2 && (d == e || storeIsSubClassOf(store, d, e))) {
              if (exClass != 0 && exClass != c && !store.hasDirectSubclass(c, exClass)) {
                store.addAxiom(AXIOM_SUBCLASS_OF, 0, c, 0, exClass, 1);
                newInferences++;
                changed = true;
              }
            }
          }
        }
      } else if (aType1 == AXIOM_SUB_PROPERTY_CHAIN) {
        let r = store.axiomTable.get(bIdx1 + 1);
        let s = store.axiomTable.get(bIdx1 + 2);
        let t = store.axiomTable.get(bIdx1 + 3);

        for (let j: u32 = 1; j < store.axiomCount; j++) {
          if (store.axiomActive.get(j) == 0) continue;
          let bIdx2 = j * AXIOM_STRIDE;
          let aType2 = (store.axiomTable.get(bIdx2 + 0) & 0xffff) as u16;
          if (aType2 == AXIOM_OBJECT_SOME_VALUES_FROM) {
            let c = store.axiomTable.get(bIdx2 + 1);
            let rCand = store.axiomTable.get(bIdx2 + 2);
            let d = store.axiomTable.get(bIdx2 + 3);

            if (rCand == r) {
              let axId3 = store.spoHead.get(d as u64) as u32;
              while (axId3 != 0) {
                if (store.axiomActive.get(axId3) != 0) {
                  let bIdx3 = axId3 * AXIOM_STRIDE;
                  let aType3 = (store.axiomTable.get(bIdx3 + 0) & 0xffff) as u16;
                  let sCand = store.axiomTable.get(bIdx3 + 2);
                  let e = store.axiomTable.get(bIdx3 + 3);

                  if (aType3 == AXIOM_OBJECT_SOME_VALUES_FROM && sCand == s) {
                    if (!store.hasExistential(c, t, e)) {
                      store.addAxiom(AXIOM_OBJECT_SOME_VALUES_FROM, 0, c, t, e, 1);
                      newInferences++;
                      changed = true;
                    }
                  }
                }
                axId3 = store.nextSpo.get(axId3);
              }
            }
          }
        }
      } else if (aType1 == AXIOM_UNIVERSAL_RESTRICTION) {
        let cls = store.axiomTable.get(bIdx1 + 1);
        let r = store.axiomTable.get(bIdx1 + 2);
        let target = store.axiomTable.get(bIdx1 + 3);
        if (r != 0 && target != 0) {
          for (let j: u32 = 1; j < store.axiomCount; j++) {
            if (store.axiomActive.get(j) == 0) continue;
            let jIdx = j * AXIOM_STRIDE;
            if (((store.axiomTable.get(jIdx + 0) & 0xffff) as u16) == AXIOM_OBJECT_SOME_VALUES_FROM) {
              let cCand = store.axiomTable.get(jIdx + 1);
              let rCand = store.axiomTable.get(jIdx + 2);
              let e = store.axiomTable.get(jIdx + 3);
              if (
                rCand == r &&
                e != 0 &&
                e != target &&
                (cls == 0 || cCand == cls || (cCand != 0 && storeIsSubClassOf(store, cCand, cls))) &&
                !store.hasDirectSubclass(e, target)
              ) {
                store.addAxiom(AXIOM_SUBCLASS_OF, 0, e, 0, target, 1);
                newInferences++;
                changed = true;
              }
            }
          }
        }
      }
    }
  }

  if (newInferences > 0) {
    storeComputeIntervalIndex(store);
  }
  return newInferences;
}

/** Saturates symmetric properties, inverse properties, and self restrictions. */
export function storeSaturateSymmetricAndInverses(store: OntologyStoreState): u32 {
  let newInferences: u32 = 0;

  for (let i: u32 = 1; i < store.axiomCount; i++) {
    if (store.axiomActive.get(i) == 0) continue;
    let bIdx = i * AXIOM_STRIDE;
    let aType = (store.axiomTable.get(bIdx + 0) & 0xffff) as u16;

    if (aType == AXIOM_SYMMETRIC_PROP) {
      let prop = store.axiomTable.get(bIdx + 2);
      let axId = store.posHead.get(prop as u64) as u32;
      while (axId != 0) {
        if (store.axiomActive.get(axId) != 0) {
          let jIdx = axId * AXIOM_STRIDE;
          let jType = (store.axiomTable.get(jIdx + 0) & 0xffff) as u16;
          if (jType == AXIOM_OBJ_PROP_ASSERT) {
            let s = store.axiomTable.get(jIdx + 1);
            let o = store.axiomTable.get(jIdx + 3);
            if (s != 0 && o != 0 && s != o && !store.hasObjectPropertyAssertion(o, prop, s)) {
              store.addAxiom(AXIOM_OBJ_PROP_ASSERT, 0, o, prop, s, 1);
              newInferences++;
            }
          }
        }
        axId = store.nextPos.get(axId);
      }
    } else if (aType == AXIOM_INVERSE_PROP) {
      let r = store.axiomTable.get(bIdx + 2);
      let s = store.axiomTable.get(bIdx + 3);

      let axIdR = store.posHead.get(r as u64) as u32;
      while (axIdR != 0) {
        if (store.axiomActive.get(axIdR) != 0) {
          let jIdx = axIdR * AXIOM_STRIDE;
          let jType = (store.axiomTable.get(jIdx + 0) & 0xffff) as u16;
          if (jType == AXIOM_OBJ_PROP_ASSERT) {
            let subj = store.axiomTable.get(jIdx + 1);
            let obj = store.axiomTable.get(jIdx + 3);
            if (subj != 0 && obj != 0 && !store.hasObjectPropertyAssertion(obj, s, subj)) {
              store.addAxiom(AXIOM_OBJ_PROP_ASSERT, 0, obj, s, subj, 1);
              newInferences++;
            }
          }
        }
        axIdR = store.nextPos.get(axIdR);
      }

      let axIdS = store.posHead.get(s as u64) as u32;
      while (axIdS != 0) {
        if (store.axiomActive.get(axIdS) != 0) {
          let jIdx = axIdS * AXIOM_STRIDE;
          let jType = (store.axiomTable.get(jIdx + 0) & 0xffff) as u16;
          if (jType == AXIOM_OBJ_PROP_ASSERT) {
            let subj = store.axiomTable.get(jIdx + 1);
            let obj = store.axiomTable.get(jIdx + 3);
            if (subj != 0 && obj != 0 && !store.hasObjectPropertyAssertion(obj, r, subj)) {
              store.addAxiom(AXIOM_OBJ_PROP_ASSERT, 0, obj, r, subj, 1);
              newInferences++;
            }
          }
        }
        axIdS = store.nextPos.get(axIdS);
      }
    } else if (aType == AXIOM_SELF_RESTRICTION) {
      let cls = store.axiomTable.get(bIdx + 1);
      let prop = store.axiomTable.get(bIdx + 2);

      for (let j: u32 = 1; j < store.axiomCount; j++) {
        if (store.axiomActive.get(j) == 0) continue;
        let jIdx = j * AXIOM_STRIDE;
        let jType = (store.axiomTable.get(jIdx + 0) & 0xffff) as u16;
        if (jType == AXIOM_CLASS_ASSERT && storeIsInstanceOf(store, store.axiomTable.get(jIdx + 1), cls)) {
          let ind = store.axiomTable.get(jIdx + 1);
          if (ind != 0 && !store.hasObjectPropertyAssertion(ind, prop, ind)) {
            store.addAxiom(AXIOM_OBJ_PROP_ASSERT, 0, ind, prop, ind, 1);
            newInferences++;
          }
        }
      }
    }
  }

  return newInferences;
}

/** Consequence-based forward propagation for Universal Restrictions. */
export function storeSaturateUniversalRestrictions(store: OntologyStoreState): u32 {
  let newInferences: u32 = 0;

  for (let i: u32 = 1; i < store.axiomCount; i++) {
    if (store.axiomActive.get(i) == 0) continue;
    let bIdx = i * AXIOM_STRIDE;
    let aType = (store.axiomTable.get(bIdx + 0) & 0xffff) as u16;

    if (aType == AXIOM_UNIVERSAL_RESTRICTION) {
      let cls = store.axiomTable.get(bIdx + 1);
      let prop = store.axiomTable.get(bIdx + 2);
      let targetCls = store.axiomTable.get(bIdx + 3);

      let axId = store.posHead.get(prop as u64) as u32;
      while (axId != 0) {
        if (store.axiomActive.get(axId) != 0) {
          let jIdx = axId * AXIOM_STRIDE;
          let jType = (store.axiomTable.get(jIdx + 0) & 0xffff) as u16;
          if (jType == AXIOM_OBJ_PROP_ASSERT) {
            let s = store.axiomTable.get(jIdx + 1);
            let o = store.axiomTable.get(jIdx + 3);
            if (s != 0 && o != 0 && (cls == 0 || storeIsInstanceOf(store, s, cls))) {
              if (!storeIsInstanceOf(store, o, targetCls)) {
                store.addAxiom(AXIOM_CLASS_ASSERT, 0, o, 0, targetCls, 1);
                newInferences++;
              }
            }
          }
        }
        axId = store.nextPos.get(axId);
      }
    }
  }

  return newInferences;
}

/** Deterministic Unit Resolution over Disjunctive Classes (Modus Tollendo Ponens). */
export function storeSaturateDisjunctiveUnitResolution(store: OntologyStoreState): u32 {
  let newInferences: u32 = 0;

  for (let i: u32 = 1; i < store.axiomCount; i++) {
    if (store.axiomActive.get(i) == 0) continue;
    let bIdx = i * AXIOM_STRIDE;
    let aType = (store.axiomTable.get(bIdx + 0) & 0xffff) as u16;

    if (aType == AXIOM_DISJUNCTIVE_CLASS) {
      let clsC = store.axiomTable.get(bIdx + 1);
      let clsD1 = store.axiomTable.get(bIdx + 3);
      let clsD2 = store.axiomTable.get(bIdx + 4);

      if (clsD1 != 0 && clsD2 != 0) {
        let axIdE = store.spoHead.get(clsD1 as u64) as u32;
        while (axIdE != 0) {
          if (store.axiomActive.get(axIdE) != 0) {
            let eIdx = axIdE * AXIOM_STRIDE;
            let eType = (store.axiomTable.get(eIdx + 0) & 0xffff) as u16;
            let supE = store.axiomTable.get(eIdx + 3);
            if (eType == AXIOM_SUBCLASS_OF && supE != 0 && storeIsSubClassOf(store, clsD2, supE)) {
              if (!store.hasDirectSubclass(clsC, supE)) {
                store.addAxiom(AXIOM_SUBCLASS_OF, 0, clsC, 0, supE, 1);
                newInferences++;
              }
            }
          }
          axIdE = store.nextSpo.get(axIdE);
        }
      }

      for (let j: u32 = 1; j < store.axiomCount; j++) {
        if (store.axiomActive.get(j) == 0) continue;
        let jIdx = j * AXIOM_STRIDE;
        let jType = (store.axiomTable.get(jIdx + 0) & 0xffff) as u16;
        if (jType == AXIOM_CLASS_ASSERT) {
          let ind = store.axiomTable.get(jIdx + 1);
          let indType = store.axiomTable.get(jIdx + 3);
          if (storeIsInstanceOf(store, ind, clsC)) {
            if (clsD1 != 0 && storeAreDisjoint(store, indType, clsD1)) {
              if (clsD2 != 0 && !storeIsInstanceOf(store, ind, clsD2)) {
                store.addAxiom(AXIOM_CLASS_ASSERT, 0, ind, 0, clsD2, 1);
                newInferences++;
              }
            } else if (clsD2 != 0 && storeAreDisjoint(store, indType, clsD2)) {
              if (clsD1 != 0 && !storeIsInstanceOf(store, ind, clsD1)) {
                store.addAxiom(AXIOM_CLASS_ASSERT, 0, ind, 0, clsD1, 1);
                newInferences++;
              }
            }
          }
        }
      }
    }
  }

  return newInferences;
}

/** Evaluates SHACL-AF Rules and exact cardinality aggregations in linear memory. */
export function storeEvaluateShaclRulesAndCounts(store: OntologyStoreState): u32 {
  let newInferences: u32 = 0;

  for (let i: u32 = 1; i < store.axiomCount; i++) {
    if (store.axiomActive.get(i) == 0) continue;
    let bIdx = i * AXIOM_STRIDE;
    let aType = (store.axiomTable.get(bIdx + 0) & 0xffff) as u16;

    if (aType == AXIOM_SHACL_RULE) {
      let targetClass = store.axiomTable.get(bIdx + 1);
      let prop = store.axiomTable.get(bIdx + 2);
      let fillerClass = store.axiomTable.get(bIdx + 3);
      let flags = store.axiomTable.get(bIdx + 4);
      let extra = store.axiomTable.get(bIdx + 5);

      let minCount = (flags >>> 16) & 0xffff;
      let maxCount = flags & 0xffff;
      let derivedClass = extra;

      for (let j: u32 = 1; j < store.axiomCount; j++) {
        if (store.axiomActive.get(j) == 0) continue;
        let jIdx = j * AXIOM_STRIDE;
        let jType = (store.axiomTable.get(jIdx + 0) & 0xffff) as u16;

        if (jType == AXIOM_CLASS_ASSERT) {
          let ind = store.axiomTable.get(jIdx + 1);
          if (targetClass == 0 || storeIsInstanceOf(store, ind, targetClass)) {
            let count: u32 = 0;
            let axId = store.spoHead.get(ind as u64) as u32;
            while (axId != 0) {
              if (store.axiomActive.get(axId) != 0) {
                let eIdx = axId * AXIOM_STRIDE;
                let eType = (store.axiomTable.get(eIdx + 0) & 0xffff) as u16;
                let p = store.axiomTable.get(eIdx + 2);
                let o = store.axiomTable.get(eIdx + 3);

                if (eType == AXIOM_OBJ_PROP_ASSERT && p == prop) {
                  if (fillerClass == 0 || storeIsInstanceOf(store, o, fillerClass)) {
                    count++;
                  }
                }
              }
              axId = store.nextSpo.get(axId);
            }

            if (count >= minCount && (maxCount == 0 || count <= maxCount)) {
              if (derivedClass != 0 && !storeIsInstanceOf(store, ind, derivedClass)) {
                store.addAxiom(AXIOM_CLASS_ASSERT, 0, ind, 0, derivedClass, 1);
                newInferences++;
              }
            }
          }
        }
      }
    }
  }

  return newInferences;
}

/**
 * Runs the full hybrid interleaved fixpoint cycle in WASM memory.
 */
export function storeRunHybridInterleavedFixpoint(store: OntologyStoreState, maxRounds: u32 = 16): u32 {
  let totalInferred: u32 = 0;
  let round: u32 = 0;
  let changed = true;

  while (changed && round < maxRounds) {
    changed = false;
    round++;

    let elInf = storeSaturateELRules(store);
    let fnInf = storeSaturateFunctionalProperties(store);
    let symInf = storeSaturateSymmetricAndInverses(store);
    let uniInf = storeSaturateUniversalRestrictions(store);
    let disjInf = storeSaturateDisjunctiveUnitResolution(store);
    let shaclInf = storeEvaluateShaclRulesAndCounts(store);

    let roundTotal = elInf + fnInf + symInf + uniInf + disjInf + shaclInf;
    if (roundTotal > 0) {
      totalInferred += roundTotal;
      changed = true;
    }
  }

  if (totalInferred > 0) {
    storeComputeIntervalIndex(store);
  }
  return totalInferred;
}
