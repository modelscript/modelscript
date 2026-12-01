// SPDX-License-Identifier: AGPL-3.0-or-later

import { ChunkedUint32Array } from "../core/array";
import { OntologyStoreState } from "./ontology_store_state";
import {
  storeEvaluatePropertyPath,
  storeGetTaxonomy,
  storeGetTransitiveClosure,
  storeGetTransitiveClosureWithPath,
  storeQueryTriples,
  storeQueryTriplesBitmap,
} from "./ontology_query";
import {
  storeAreDisjoint,
  storeClassifyIndividual,
  storeComputeIntervalIndex,
  storeDfsIntervalAssign,
  storeExplainSubsumption,
  storeIsInstanceOf,
  storeIsSubClassOf,
} from "./ontology_taxonomy";
import {
  storeAllMusHST,
  storeCheckConsistency,
  storeQuickXplain,
  storeQxRecurse,
  storeTestConsistencyMask,
  storeValidateAdvancedConstraints,
} from "./ontology_consistency";
import {
  storeEvaluateShaclRulesAndCounts,
  storeRunHybridInterleavedFixpoint,
  storeSaturateDisjunctiveUnitResolution,
  storeSaturateELRules,
  storeSaturateFunctionalProperties,
  storeSaturateSymmetricAndInverses,
  storeSaturateUniversalRestrictions,
} from "./ontology_saturation";
import {
  storeApplyDelta,
  storeRetractAxiom,
  storeRetractAxiomNoResaturate,
} from "./ontology_dred";

/**
 * Zero-GC WebAssembly OWL 2 EL++ / RL / SHACL Ontology Store and Consequence-Based Reasoner.
 *
 * Maintains triple-indexed axiom records (`SPO`, `POS`, `OSP`) along with Roaring Bitmap
 * inverted indices, union-find individual equivalence classes, DRed incremental maintenance,
 * and O(1) interval dominance indices in linear memory.
 */
@unmanaged
export class OntologyStore extends OntologyStoreState {
  retractAxiomNoResaturate(axiomId: u32): u32 {
    return storeRetractAxiomNoResaturate(this, axiomId);
  }

  retractAxiom(axiomId: u32): u32 {
    return storeRetractAxiom(this, axiomId);
  }

  applyDelta(
    addCount: u32,
    addArray: ChunkedUint32Array,
    retractCount: u32,
    retractArray: ChunkedUint32Array
  ): u32 {
    return storeApplyDelta(this, addCount, addArray, retractCount, retractArray);
  }

  saturateFunctionalProperties(): u32 {
    return storeSaturateFunctionalProperties(this);
  }

  queryTriples(subjectPattern: u32, predicatePattern: u32, objectPattern: u32, outBuffer: ChunkedUint32Array): u32 {
    return storeQueryTriples(this, subjectPattern, predicatePattern, objectPattern, outBuffer);
  }

  queryTriplesBitmap(subjectPattern: u32, predicatePattern: u32, objectPattern: u32, outBuffer: ChunkedUint32Array): u32 {
    return storeQueryTriplesBitmap(this, subjectPattern, predicatePattern, objectPattern, outBuffer);
  }

  isSubClassOf(subClassHash: u32, superClassHash: u32): boolean {
    return storeIsSubClassOf(this, subClassHash, superClassHash);
  }

  areDisjoint(class1Hash: u32, class2Hash: u32): boolean {
    return storeAreDisjoint(this, class1Hash, class2Hash);
  }

  isInstanceOf(individualHash: u32, classHash: u32): boolean {
    return storeIsInstanceOf(this, individualHash, classHash);
  }

  getTransitiveClosure(propertyHash: u32, sourceHash: u32, outBuffer: ChunkedUint32Array): u32 {
    return storeGetTransitiveClosure(this, propertyHash, sourceHash, outBuffer);
  }

  explainSubsumption(subClassHash: u32, superClassHash: u32, outBuffer: ChunkedUint32Array): u32 {
    return storeExplainSubsumption(this, subClassHash, superClassHash, outBuffer);
  }

  checkConsistency(outBuffer: ChunkedUint32Array): u32 {
    return storeCheckConsistency(this, outBuffer);
  }

  testConsistencyMask(mask: ChunkedUint32Array): boolean {
    return storeTestConsistencyMask(this, mask);
  }

  quickXplain(bgAxioms: ChunkedUint32Array, deltaAxioms: ChunkedUint32Array, outMus: ChunkedUint32Array): u32 {
    return storeQuickXplain(this, bgAxioms, deltaAxioms, outMus);
  }

  qxRecurse(b: ChunkedUint32Array, delta: ChunkedUint32Array, outMus: ChunkedUint32Array): u32 {
    return storeQxRecurse(this, b, delta, outMus);
  }

  allMusHST(outBuffer: ChunkedUint32Array, maxCores: u32 = 16): u32 {
    return storeAllMusHST(this, outBuffer, maxCores);
  }

  classifyIndividual(individualHash: u32, outBuffer: ChunkedUint32Array): u32 {
    return storeClassifyIndividual(this, individualHash, outBuffer);
  }

  getTransitiveClosureWithPath(propertyHash: u32, sourceHash: u32, outBuffer: ChunkedUint32Array): u32 {
    return storeGetTransitiveClosureWithPath(this, propertyHash, sourceHash, outBuffer);
  }

  getTaxonomy(outBuffer: ChunkedUint32Array): u32 {
    return storeGetTaxonomy(this, outBuffer);
  }

  computeIntervalIndex(): void {
    storeComputeIntervalIndex(this);
  }

  dfsIntervalAssign(classHash: u32, currentCounter: u32): u32 {
    return storeDfsIntervalAssign(this, classHash, currentCounter);
  }

  evaluatePropertyPath(
    propertyHash: u32,
    pathOp: u32,
    stepPropertyHash2: u32,
    sourceHash: u32,
    outBuffer: ChunkedUint32Array
  ): u32 {
    return storeEvaluatePropertyPath(this, propertyHash, pathOp, stepPropertyHash2, sourceHash, outBuffer);
  }

  saturateELRules(): u32 {
    return storeSaturateELRules(this);
  }

  saturateSymmetricAndInverses(): u32 {
    return storeSaturateSymmetricAndInverses(this);
  }

  saturateUniversalRestrictions(): u32 {
    return storeSaturateUniversalRestrictions(this);
  }

  saturateDisjunctiveUnitResolution(): u32 {
    return storeSaturateDisjunctiveUnitResolution(this);
  }

  evaluateShaclRulesAndCounts(): u32 {
    return storeEvaluateShaclRulesAndCounts(this);
  }

  runHybridInterleavedFixpoint(maxRounds: u32 = 16): u32 {
    return storeRunHybridInterleavedFixpoint(this, maxRounds);
  }

  validateAdvancedConstraints(outViolations: ChunkedUint32Array): u32 {
    return storeValidateAdvancedConstraints(this, outViolations);
  }
}
