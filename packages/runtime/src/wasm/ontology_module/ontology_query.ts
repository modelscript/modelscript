// SPDX-License-Identifier: AGPL-3.0-or-later

import { ChunkedUint32Array } from "../core/array";
import { RoaringBitmap } from "../core/roaring";
import {
  AXIOM_CLASS_DECL,
  AXIOM_DISJOINT_CLASSES,
  AXIOM_EQUIV_CLASS,
  AXIOM_OBJ_PROP_ASSERT,
  AXIOM_STRIDE,
  AXIOM_SUBCLASS_OF,
  PATH_OP_ALTERNATION,
  PATH_OP_DIRECT,
  PATH_OP_INVERSE,
  PATH_OP_INVERSE_PLUS,
  PATH_OP_PLUS,
  PATH_OP_SEQUENCE,
  PATH_OP_STAR,
  WILDCARD_PATTERN,
} from "./ontology_constants";
import { AxiomAccessor } from "./axiom_accessor";
import { OntologyStoreState } from "./ontology_store_state";

/**
 * Fast SPARQL-DL pattern matching using inverted SPO / POS / OSP indices.
 * Wildcards are represented by `WILDCARD_PATTERN` (`0xffffffff`).
 */
export function storeQueryTriples(
  store: OntologyStoreState,
  subjectPattern: u32,
  predicatePattern: u32,
  objectPattern: u32,
  outBuffer: ChunkedUint32Array
): u32 {
  let matchCount: u32 = 0;

  let sWild = subjectPattern == WILDCARD_PATTERN || subjectPattern == 0;
  let pWild = predicatePattern == WILDCARD_PATTERN || predicatePattern == 0;
  let oWild = objectPattern == WILDCARD_PATTERN || objectPattern == 0;

  if (!sWild) {
    let curr = store.spoHead.get(subjectPattern as u64) as u32;
    while (curr != 0) {
      if (store.axiomActive.get(curr) != 0) {
        let ax = AxiomAccessor.at(store.axiomTable, curr);
        let pMatch = pWild || predicatePattern == ax.predicate;
        let oMatch = oWild || objectPattern == ax.object;

        if (pMatch && oMatch) {
          ax.writeTo(outBuffer);
          matchCount++;
        }
      }
      curr = store.nextSpo.get(curr);
    }
  } else if (!pWild) {
    let curr = store.posHead.get(predicatePattern as u64) as u32;
    while (curr != 0) {
      if (store.axiomActive.get(curr) != 0) {
        let ax = AxiomAccessor.at(store.axiomTable, curr);
        let sMatch = sWild || subjectPattern == ax.subject;
        let oMatch = oWild || objectPattern == ax.object;

        if (sMatch && oMatch) {
          ax.writeTo(outBuffer);
          matchCount++;
        }
      }
      curr = store.nextPos.get(curr);
    }
  } else if (!oWild) {
    let curr = store.ospHead.get(objectPattern as u64) as u32;
    while (curr != 0) {
      if (store.axiomActive.get(curr) != 0) {
        let ax = AxiomAccessor.at(store.axiomTable, curr);
        let sMatch = sWild || subjectPattern == ax.subject;
        let pMatch = pWild || predicatePattern == ax.predicate;

        if (sMatch && pMatch) {
          ax.writeTo(outBuffer);
          matchCount++;
        }
      }
      curr = store.nextOsp.get(curr);
    }
  } else {
    for (let i: u32 = 1; i < store.axiomCount; i++) {
      if (store.axiomActive.get(i) != 0) {
        let ax = AxiomAccessor.at(store.axiomTable, i);
        ax.writeTo(outBuffer);
        matchCount++;
      }
    }
  }

  return matchCount;
}

/**
 * Fast SPARQL-DL pattern matching using Roaring Bitmap inverted indices.
 */
export function storeQueryTriplesBitmap(
  store: OntologyStoreState,
  subjectPattern: u32,
  predicatePattern: u32,
  objectPattern: u32,
  outBuffer: ChunkedUint32Array
): u32 {
  let sWild = subjectPattern == WILDCARD_PATTERN || subjectPattern == 0;
  let pWild = predicatePattern == WILDCARD_PATTERN || predicatePattern == 0;
  let oWild = objectPattern == WILDCARD_PATTERN || objectPattern == 0;

  let matchCount: u32 = 0;

  if (sWild && pWild && oWild) {
    for (let i: u32 = 1; i < store.axiomCount; i++) {
      if (store.axiomActive.get(i) != 0) {
        let ax = AxiomAccessor.at(store.axiomTable, i);
        ax.writeTo(outBuffer);
        matchCount++;
      }
    }
    return matchCount;
  }

  let sBm = !sWild ? store.getRoaring(store.spoBitmaps, subjectPattern as u64) : changetype<RoaringBitmap>(0);
  let pBm = !pWild ? store.getRoaring(store.posBitmaps, predicatePattern as u64) : changetype<RoaringBitmap>(0);
  let oBm = !oWild ? store.getRoaring(store.ospBitmaps, objectPattern as u64) : changetype<RoaringBitmap>(0);

  if (!sWild && (changetype<usize>(sBm) == 0 || sBm.isEmpty())) return 0;
  if (!pWild && (changetype<usize>(pBm) == 0 || pBm.isEmpty())) return 0;
  if (!oWild && (changetype<usize>(oBm) == 0 || oBm.isEmpty())) return 0;

  store.tempAxiomIdBuf.clear();

  if (!sWild && !pWild && !oWild) {
    sBm.and(pBm, store.tempJoinBitmap);
    if (store.tempJoinBitmap.isEmpty()) return 0;
    store.tempJoinBitmap.andToArray(oBm, store.tempAxiomIdBuf);
  } else if (!sWild && !pWild) {
    sBm.andToArray(pBm, store.tempAxiomIdBuf);
  } else if (!sWild && !oWild) {
    sBm.andToArray(oBm, store.tempAxiomIdBuf);
  } else if (!pWild && !oWild) {
    pBm.andToArray(oBm, store.tempAxiomIdBuf);
  } else if (!sWild) {
    sBm.toArray(store.tempAxiomIdBuf);
  } else if (!pWild) {
    pBm.toArray(store.tempAxiomIdBuf);
  } else {
    oBm.toArray(store.tempAxiomIdBuf);
  }

  if (store.tempAxiomIdBuf.length == 0) return 0;

  for (let i: u32 = 0; i < store.tempAxiomIdBuf.length; i++) {
    let axId = store.tempAxiomIdBuf.get(i);
    if (axId != 0 && axId < store.axiomCount && store.axiomActive.get(axId) != 0) {
      let ax = AxiomAccessor.at(store.axiomTable, axId);
      ax.writeTo(outBuffer);
      matchCount++;
    }
  }

  return matchCount;
}

/**
 * Transitive Property Closure Reasoner (`AXIOM_OBJ_PROP_ASSERT`).
 */
export function storeGetTransitiveClosure(
  store: OntologyStoreState,
  propertyHash: u32,
  sourceHash: u32,
  outBuffer: ChunkedUint32Array
): u32 {
  if (sourceHash == 0) return 0;

  let queue = store.scratchA;
  queue.clear();
  let seen = store.visitedMap;
  seen.clear();
  let head: u32 = 0;
  queue.push(sourceHash);
  seen.set(sourceHash as u64, 1);

  let matchCount: u32 = 0;

  while (head < queue.length) {
    let current = queue.get(head++);

    let axiomId = store.spoHead.get(current as u64) as u32;
    while (axiomId != 0) {
      if (store.axiomActive.get(axiomId) != 0) {
        let baseIdx = axiomId * AXIOM_STRIDE;
        let typeAndLang = store.axiomTable.get(baseIdx + 0);
        let axiomType = (typeAndLang & 0xffff) as u16;
        let p = store.axiomTable.get(baseIdx + 2);

        if (axiomType == AXIOM_OBJ_PROP_ASSERT && (propertyHash == 0 || propertyHash == WILDCARD_PATTERN || p == propertyHash)) {
          let target = store.axiomTable.get(baseIdx + 3);
          if (target != 0 && !seen.has(target as u64)) {
            seen.set(target as u64, 1);
            queue.push(target);
            outBuffer.push(target);
            matchCount++;
          }
        }
      }
      axiomId = store.nextSpo.get(axiomId);
    }
  }

  return matchCount;
}

/**
 * Traverses object property assertions and emits reachable nodes and path edges.
 */
export function storeGetTransitiveClosureWithPath(
  store: OntologyStoreState,
  propertyHash: u32,
  sourceHash: u32,
  outBuffer: ChunkedUint32Array
): u32 {
  if (sourceHash == 0) return 0;

  let queue = store.scratchA;
  queue.clear();
  let seen = store.visitedMap;
  seen.clear();
  let head: u32 = 0;
  queue.push(sourceHash);
  seen.set(sourceHash as u64, 1);

  let reachable = store.scratchB;
  reachable.clear();
  let pathEdges = store.scratchC;
  pathEdges.clear();

  while (head < queue.length) {
    let current = queue.get(head++);

    let axiomId = store.spoHead.get(current as u64) as u32;
    while (axiomId != 0) {
      if (store.axiomActive.get(axiomId) != 0) {
        let baseIdx = axiomId * AXIOM_STRIDE;
        let typeAndLang = store.axiomTable.get(baseIdx + 0);
        let axiomType = (typeAndLang & 0xffff) as u16;
        let p = store.axiomTable.get(baseIdx + 2);

        if (
          axiomType == AXIOM_OBJ_PROP_ASSERT &&
          (propertyHash == 0 || propertyHash == WILDCARD_PATTERN || p == propertyHash)
        ) {
          let target = store.axiomTable.get(baseIdx + 3);
          if (target != 0 && !seen.has(target as u64)) {
            seen.set(target as u64, 1);
            queue.push(target);
            reachable.push(target);
            pathEdges.push(current);
            pathEdges.push(target);
          }
        }
      }
      axiomId = store.nextSpo.get(axiomId);
    }
  }

  outBuffer.push(reachable.length);
  for (let i: u32 = 0; i < reachable.length; i++) {
    outBuffer.push(reachable.get(i));
  }
  let edgeCount = pathEdges.length / 2;
  outBuffer.push(edgeCount);
  for (let i: u32 = 0; i < pathEdges.length; i++) {
    outBuffer.push(pathEdges.get(i));
  }

  return reachable.length;
}

/**
 * Serializes all unique class nodes in the ontology with their direct supers, direct subs, and equivalents.
 */
export function storeGetTaxonomy(store: OntologyStoreState, outBuffer: ChunkedUint32Array): u32 {
  let classes = store.scratchA;
  classes.clear();

  for (let i: u32 = 1; i < store.axiomCount; i++) {
    if (store.axiomActive.get(i) == 0) continue;
    let baseIdx = i * AXIOM_STRIDE;
    let typeAndLang = store.axiomTable.get(baseIdx + 0);
    let axiomType = (typeAndLang & 0xffff) as u16;

    let s = store.axiomTable.get(baseIdx + 1);
    let o = store.axiomTable.get(baseIdx + 3);

    if (axiomType == AXIOM_CLASS_DECL && s != 0) {
      let found = false;
      for (let k: u32 = 0; k < classes.length; k++) {
        if (classes.get(k) == s) {
          found = true;
          break;
        }
      }
      if (!found) classes.push(s);
    } else if (
      axiomType == AXIOM_SUBCLASS_OF ||
      axiomType == AXIOM_EQUIV_CLASS ||
      axiomType == AXIOM_DISJOINT_CLASSES
    ) {
      if (s != 0) {
        let found = false;
        for (let k: u32 = 0; k < classes.length; k++) {
          if (classes.get(k) == s) {
            found = true;
            break;
          }
        }
        if (!found) classes.push(s);
      }
      if (o != 0) {
        let found = false;
        for (let k: u32 = 0; k < classes.length; k++) {
          if (classes.get(k) == o) {
            found = true;
            break;
          }
        }
        if (!found) classes.push(o);
      }
    }
  }

  outBuffer.push(classes.length);

  let supers = store.scratchB;
  let subs = store.scratchC;
  let equivs = store.scratchD;

  for (let i: u32 = 0; i < classes.length; i++) {
    let c = classes.get(i);
    outBuffer.push(c);

    supers.clear();
    subs.clear();
    equivs.clear();

    let axId = store.spoHead.get(c as u64) as u32;
    while (axId != 0) {
      if (store.axiomActive.get(axId) != 0) {
        let bIdx = axId * AXIOM_STRIDE;
        let tLang = store.axiomTable.get(bIdx + 0);
        let aType = (tLang & 0xffff) as u16;
        let tgt = store.axiomTable.get(bIdx + 3);
        if (tgt != 0) {
          if (aType == AXIOM_SUBCLASS_OF) supers.push(tgt);
          else if (aType == AXIOM_EQUIV_CLASS) equivs.push(tgt);
        }
      }
      axId = store.nextSpo.get(axId);
    }

    let ospId = store.ospHead.get(c as u64) as u32;
    while (ospId != 0) {
      if (store.axiomActive.get(ospId) != 0) {
        let bIdx = ospId * AXIOM_STRIDE;
        let tLang = store.axiomTable.get(bIdx + 0);
        let aType = (tLang & 0xffff) as u16;
        let src = store.axiomTable.get(bIdx + 1);
        if (src != 0) {
          if (aType == AXIOM_SUBCLASS_OF) subs.push(src);
          else if (aType == AXIOM_EQUIV_CLASS) equivs.push(src);
        }
      }
      ospId = store.nextOsp.get(ospId);
    }

    outBuffer.push(supers.length);
    for (let k: u32 = 0; k < supers.length; k++) outBuffer.push(supers.get(k));

    outBuffer.push(subs.length);
    for (let k: u32 = 0; k < subs.length; k++) outBuffer.push(subs.get(k));

    outBuffer.push(equivs.length);
    for (let k: u32 = 0; k < equivs.length; k++) outBuffer.push(equivs.get(k));
  }

  return classes.length;
}

/**
 * Evaluates SPARQL 1.1 Property Path Algebra:
 * Direct, +, *, ^ (inverse), ^+ (inverse transitive), / (sequence), | (alternation).
 */
export function storeEvaluatePropertyPath(
  store: OntologyStoreState,
  propertyHash: u32,
  pathOp: u32,
  stepPropertyHash2: u32,
  sourceHash: u32,
  outBuffer: ChunkedUint32Array
): u32 {
  if (sourceHash == 0) return 0;

  let reachable = store.scratchA;
  reachable.clear();
  let seen = store.visitedMap;
  seen.clear();

  switch (pathOp) {
    case PATH_OP_DIRECT: {
      let axId = store.spoHead.get(sourceHash as u64) as u32;
      while (axId != 0) {
        if (store.axiomActive.get(axId) != 0) {
          let bIdx = axId * AXIOM_STRIDE;
          let aType = (store.axiomTable.get(bIdx + 0) & 0xffff) as u16;
          let p = store.axiomTable.get(bIdx + 2);
          if (aType == AXIOM_OBJ_PROP_ASSERT && (propertyHash == 0 || propertyHash == WILDCARD_PATTERN || p == propertyHash)) {
            let o = store.axiomTable.get(bIdx + 3);
            if (o != 0 && !seen.has(o as u64)) {
              seen.set(o as u64, 1);
              reachable.push(o);
            }
          }
        }
        axId = store.nextSpo.get(axId);
      }
      break;
    }

    case PATH_OP_INVERSE: {
      let axId = store.ospHead.get(sourceHash as u64) as u32;
      while (axId != 0) {
        if (store.axiomActive.get(axId) != 0) {
          let bIdx = axId * AXIOM_STRIDE;
          let aType = (store.axiomTable.get(bIdx + 0) & 0xffff) as u16;
          let p = store.axiomTable.get(bIdx + 2);
          if (aType == AXIOM_OBJ_PROP_ASSERT && (propertyHash == 0 || propertyHash == WILDCARD_PATTERN || p == propertyHash)) {
            let s = store.axiomTable.get(bIdx + 1);
            if (s != 0 && !seen.has(s as u64)) {
              seen.set(s as u64, 1);
              reachable.push(s);
            }
          }
        }
        axId = store.nextOsp.get(axId);
      }
      break;
    }

    case PATH_OP_STAR:
    case PATH_OP_PLUS: {
      if (pathOp == PATH_OP_STAR) {
        reachable.push(sourceHash);
      }
      seen.set(sourceHash as u64, 1);
      let queue = store.scratchB;
      queue.clear();
      let head: u32 = 0;
      queue.push(sourceHash);

      while (head < queue.length) {
        let curr = queue.get(head++);
        let axId = store.spoHead.get(curr as u64) as u32;
        while (axId != 0) {
          if (store.axiomActive.get(axId) != 0) {
            let bIdx = axId * AXIOM_STRIDE;
            let aType = (store.axiomTable.get(bIdx + 0) & 0xffff) as u16;
            let p = store.axiomTable.get(bIdx + 2);
            if (aType == AXIOM_OBJ_PROP_ASSERT && (propertyHash == 0 || propertyHash == WILDCARD_PATTERN || p == propertyHash)) {
              let tgt = store.axiomTable.get(bIdx + 3);
              if (tgt != 0 && !seen.has(tgt as u64)) {
                seen.set(tgt as u64, 1);
                reachable.push(tgt);
                queue.push(tgt);
              }
            }
          }
          axId = store.nextSpo.get(axId);
        }
      }
      break;
    }

    case PATH_OP_INVERSE_PLUS: {
      seen.set(sourceHash as u64, 1);
      let queue = store.scratchB;
      queue.clear();
      let head: u32 = 0;
      queue.push(sourceHash);

      while (head < queue.length) {
        let curr = queue.get(head++);
        let axId = store.ospHead.get(curr as u64) as u32;
        while (axId != 0) {
          if (store.axiomActive.get(axId) != 0) {
            let bIdx = axId * AXIOM_STRIDE;
            let aType = (store.axiomTable.get(bIdx + 0) & 0xffff) as u16;
            let p = store.axiomTable.get(bIdx + 2);
            if (aType == AXIOM_OBJ_PROP_ASSERT && (propertyHash == 0 || propertyHash == WILDCARD_PATTERN || p == propertyHash)) {
              let src = store.axiomTable.get(bIdx + 1);
              if (src != 0 && !seen.has(src as u64)) {
                seen.set(src as u64, 1);
                reachable.push(src);
                queue.push(src);
              }
            }
          }
          axId = store.nextOsp.get(axId);
        }
      }
      break;
    }

    case PATH_OP_SEQUENCE: {
      let intermediate = store.scratchB;
      intermediate.clear();
      let axId = store.spoHead.get(sourceHash as u64) as u32;
      while (axId != 0) {
        if (store.axiomActive.get(axId) != 0) {
          let bIdx = axId * AXIOM_STRIDE;
          let aType = (store.axiomTable.get(bIdx + 0) & 0xffff) as u16;
          let p = store.axiomTable.get(bIdx + 2);
          if (aType == AXIOM_OBJ_PROP_ASSERT && (propertyHash == 0 || propertyHash == WILDCARD_PATTERN || p == propertyHash)) {
            let tgt = store.axiomTable.get(bIdx + 3);
            if (tgt != 0) intermediate.push(tgt);
          }
        }
        axId = store.nextSpo.get(axId);
      }

      for (let i: u32 = 0; i < intermediate.length; i++) {
        let inter = intermediate.get(i);
        let axId2 = store.spoHead.get(inter as u64) as u32;
        while (axId2 != 0) {
          if (store.axiomActive.get(axId2) != 0) {
            let bIdx2 = axId2 * AXIOM_STRIDE;
            let aType2 = (store.axiomTable.get(bIdx2 + 0) & 0xffff) as u16;
            let p2 = store.axiomTable.get(bIdx2 + 2);
            if (aType2 == AXIOM_OBJ_PROP_ASSERT && (stepPropertyHash2 == 0 || stepPropertyHash2 == WILDCARD_PATTERN || p2 == stepPropertyHash2)) {
              let tgt2 = store.axiomTable.get(bIdx2 + 3);
              if (tgt2 != 0 && !seen.has(tgt2 as u64)) {
                seen.set(tgt2 as u64, 1);
                reachable.push(tgt2);
              }
            }
          }
          axId2 = store.nextSpo.get(axId2);
        }
      }
      break;
    }

    case PATH_OP_ALTERNATION: {
      let axId = store.spoHead.get(sourceHash as u64) as u32;
      while (axId != 0) {
        if (store.axiomActive.get(axId) != 0) {
          let bIdx = axId * AXIOM_STRIDE;
          let aType = (store.axiomTable.get(bIdx + 0) & 0xffff) as u16;
          let p = store.axiomTable.get(bIdx + 2);
          if (aType == AXIOM_OBJ_PROP_ASSERT && (p == propertyHash || (stepPropertyHash2 != 0 && p == stepPropertyHash2))) {
            let tgt = store.axiomTable.get(bIdx + 3);
            if (tgt != 0 && !seen.has(tgt as u64)) {
              seen.set(tgt as u64, 1);
              reachable.push(tgt);
            }
          }
        }
        axId = store.nextSpo.get(axId);
      }
      break;
    }
  }

  for (let i: u32 = 0; i < reachable.length; i++) {
    outBuffer.push(reachable.get(i));
  }
  return reachable.length;
}
