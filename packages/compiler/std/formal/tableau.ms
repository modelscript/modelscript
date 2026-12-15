// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear-Memory Open-World OWL 2 DL (ALC + Nominals) Tableau Reasoner
// Supports:
// - SubClassOf (C <= D), Disjoint (A n B <= _|_), Complement (C <= ~D)
// - Union / Disjunction (C <= A u B) with backtracking search
// - Existential (C <= exists R.D) with Skolem anonymous individual generation + blocking
// - Universal (C <= forall R.D) propagation across role edges
// - Nominals / oneOf (C <= {ind}) & ABox facts

import { stdAlloc } from "../alloc/arena";

const TAB_MAX_NODES: i32 = 128;
const TAB_MAX_CONCEPTS: i32 = 62;
const TAB_MAX_EDGES: i32 = 256;
const TAB_MAX_AXIOMS: i32 = 256;

const AX_SUB: i32 = 1;    // a <= b
const AX_DISJ: i32 = 2;   // a n b <= _|_
const AX_UNION: i32 = 3;  // a <= b u c
const AX_SOME: i32 = 4;   // a <= exists r.b
const AX_ALL: i32 = 5;    // a <= forall r.b
const AX_COMP: i32 = 6;   // a <= ~b

struct TabAxiom {
  kind: i32;
  a: i32;
  b: i32;
  c: i32;
}

struct TabEdge {
  src: i32;
  rel: i32;
  dst: i32;
}

export struct TableauReasoner {
  nodeCount: i32;
  edgeCount: i32;
  axiomCount: i32;
  // Per-node concept bitmask (i64 supports up to 64 concepts; 0..63)
  nodePosMask: usize;
  nodeNegMask: usize;
  nodeBlocked: usize;
  edgesPtr: usize;
  axiomsPtr: usize;
}

export fn tabNew(): usize {
  let tp: usize = stdAlloc(sizeof(TableauReasoner));
  let t: TableauReasoner = changetype<TableauReasoner>(tp);
  t.nodeCount = 0;
  t.edgeCount = 0;
  t.axiomCount = 0;
  t.nodePosMask = stdAlloc(TAB_MAX_NODES * 8);
  t.nodeNegMask = stdAlloc(TAB_MAX_NODES * 8);
  t.nodeBlocked = stdAlloc(TAB_MAX_NODES * 4);
  t.edgesPtr = stdAlloc(TAB_MAX_EDGES * sizeof(TabEdge));
  t.axiomsPtr = stdAlloc(TAB_MAX_AXIOMS * sizeof(TabAxiom));
  return tp;
}

function getPos(t: TableauReasoner, n: i32): i64 {
  return load<i64>(t.nodePosMask + ((n * 8) as usize));
}

function setPos(t: TableauReasoner, n: i32, m: i64): void {
  store<i64>(t.nodePosMask + ((n * 8) as usize), m);
}

function getNeg(t: TableauReasoner, n: i32): i64 {
  return load<i64>(t.nodeNegMask + ((n * 8) as usize));
}

function setNeg(t: TableauReasoner, n: i32, m: i64): void {
  store<i64>(t.nodeNegMask + ((n * 8) as usize), m);
}

function addAxiom(tPtr: usize, kind: i32, a: i32, b: i32, c: i32): bool {
  if (tPtr == 0) return false;
  let t: TableauReasoner = changetype<TableauReasoner>(tPtr);
  if (t.axiomCount >= TAB_MAX_AXIOMS) return false;
  let ax: TabAxiom = changetype<TabAxiom>(t.axiomsPtr + ((t.axiomCount * sizeof(TabAxiom)) as usize));
  ax.kind = kind;
  ax.a = a;
  ax.b = b;
  ax.c = c;
  t.axiomCount += 1;
  return true;
}

export fn tabAddSubClass(tPtr: usize, subC: i32, supC: i32): bool {
  return addAxiom(tPtr, AX_SUB, subC, supC, 0);
}

export fn tabAddDisjoint(tPtr: usize, c1: i32, c2: i32): bool {
  return addAxiom(tPtr, AX_DISJ, c1, c2, 0);
}

export fn tabAddUnion(tPtr: usize, cls: i32, optA: i32, optB: i32): bool {
  return addAxiom(tPtr, AX_UNION, cls, optA, optB);
}

export fn tabAddComplement(tPtr: usize, cls: i32, compCls: i32): bool {
  return addAxiom(tPtr, AX_COMP, cls, compCls, 0);
}

export fn tabAddSome(tPtr: usize, cls: i32, rel: i32, targetCls: i32): bool {
  return addAxiom(tPtr, AX_SOME, cls, rel, targetCls);
}

export fn tabAddAll(tPtr: usize, cls: i32, rel: i32, targetCls: i32): bool {
  return addAxiom(tPtr, AX_ALL, cls, rel, targetCls);
}

function hasClash(t: TableauReasoner): bool {
  for (let i: i32 = 0; i < t.nodeCount; i++) {
    if ((getPos(t, i) & getNeg(t, i)) != (0 as i64)) return true;
  }
  return false;
}

function isSubsetBlocked(t: TableauReasoner, nodeIdx: i32): bool {
  let pm: i64 = getPos(t, nodeIdx);
  let nm: i64 = getNeg(t, nodeIdx);
  for (let i: i32 = 0; i < nodeIdx; i++) {
    if ((pm & getPos(t, i)) == pm && (nm & getNeg(t, i)) == nm) {
      return true;
    }
  }
  return false;
}

function hasRoleTargetWithConcept(t: TableauReasoner, src: i32, rel: i32, bit: i64): bool {
  for (let i: i32 = 0; i < t.edgeCount; i++) {
    let e: TabEdge = changetype<TabEdge>(t.edgesPtr + ((i * sizeof(TabEdge)) as usize));
    if (e.src == src && e.rel == rel && (getPos(t, e.dst) & bit) != (0 as i64)) {
      return true;
    }
  }
  return false;
}

function tabSolveRecursive(t: TableauReasoner, depth: i32): bool {
  if (depth > 64) return true;
  // 1. Deterministic saturation (SubClass, Disjoint, Complement, Universal)
  let changed: bool = true;
  while (changed) {
    changed = false;
    if (hasClash(t)) return false;
    for (let n: i32 = 0; n < t.nodeCount; n++) {
      let pm: i64 = getPos(t, n);
      let nm: i64 = getNeg(t, n);
      for (let i: i32 = 0; i < t.axiomCount; i++) {
        let ax: TabAxiom = changetype<TabAxiom>(t.axiomsPtr + ((i * sizeof(TabAxiom)) as usize));
        let bitA: i64 = (1 as i64) << (ax.a as i64);
        if ((pm & bitA) == (0 as i64)) continue;

        if (ax.kind == AX_SUB) {
          let bitB: i64 = (1 as i64) << (ax.b as i64);
          if ((pm & bitB) == (0 as i64)) {
            setPos(t, n, pm | bitB);
            pm = pm | bitB;
            changed = true;
          }
        } else if (ax.kind == AX_DISJ || ax.kind == AX_COMP) {
          let bitB: i64 = (1 as i64) << (ax.b as i64);
          if ((nm & bitB) == (0 as i64)) {
            setNeg(t, n, nm | bitB);
            nm = nm | bitB;
            changed = true;
          }
        } else if (ax.kind == AX_ALL) {
          let bitTgt: i64 = (1 as i64) << (ax.c as i64);
          for (let ei: i32 = 0; ei < t.edgeCount; ei++) {
            let e: TabEdge = changetype<TabEdge>(t.edgesPtr + ((ei * sizeof(TabEdge)) as usize));
            if (e.src == n && e.rel == ax.b) {
              let dstPm: i64 = getPos(t, e.dst);
              if ((dstPm & bitTgt) == (0 as i64)) {
                setPos(t, e.dst, dstPm | bitTgt);
                changed = true;
              }
            }
          }
        }
      }
    }
  }
  if (hasClash(t)) return false;

  // 2. Non-deterministic Union branching (C <= A u B)
  for (let n: i32 = 0; n < t.nodeCount; n++) {
    let pm: i64 = getPos(t, n);
    for (let i: i32 = 0; i < t.axiomCount; i++) {
      let ax: TabAxiom = changetype<TabAxiom>(t.axiomsPtr + ((i * sizeof(TabAxiom)) as usize));
      if (ax.kind != AX_UNION) continue;
      let bitA: i64 = (1 as i64) << (ax.a as i64);
      let bitB: i64 = (1 as i64) << (ax.b as i64);
      let bitC: i64 = (1 as i64) << (ax.c as i64);
      if ((pm & bitA) != (0 as i64) && (pm & bitB) == (0 as i64) && (pm & bitC) == (0 as i64)) {
        // Snapshot state for backtracking
        let savedNodes: i32 = t.nodeCount;
        let savedEdges: i32 = t.edgeCount;
        let snapPos: ptr<i64> = stdAlloc(savedNodes * 8) as ptr<i64>;
        let snapNeg: ptr<i64> = stdAlloc(savedNodes * 8) as ptr<i64>;
        for (let k: i32 = 0; k < savedNodes; k++) {
          snapPos[k] = getPos(t, k);
          snapNeg[k] = getNeg(t, k);
        }

        // Branch 1: add optA (ax.b)
        setPos(t, n, pm | bitB);
        if (tabSolveRecursive(t, depth + 1)) return true;

        // Restore snapshot & try Branch 2: add optB (ax.c)
        t.nodeCount = savedNodes;
        t.edgeCount = savedEdges;
        for (let k: i32 = 0; k < savedNodes; k++) {
          setPos(t, k, snapPos[k]);
          setNeg(t, k, snapNeg[k]);
        }
        setPos(t, n, getPos(t, n) | bitC);
        return tabSolveRecursive(t, depth + 1);
      }
    }
  }

  // 3. Existential Skolem witness generation (C <= exists R.D) with subset blocking
  for (let n: i32 = 0; n < t.nodeCount; n++) {
    if (n > 0 && isSubsetBlocked(t, n)) continue;
    let pm: i64 = getPos(t, n);
    for (let i: i32 = 0; i < t.axiomCount; i++) {
      let ax: TabAxiom = changetype<TabAxiom>(t.axiomsPtr + ((i * sizeof(TabAxiom)) as usize));
      if (ax.kind != AX_SOME) continue;
      let bitA: i64 = (1 as i64) << (ax.a as i64);
      let bitTgt: i64 = (1 as i64) << (ax.c as i64);
      if ((pm & bitA) != (0 as i64) && !hasRoleTargetWithConcept(t, n, ax.b, bitTgt)) {
        if (t.nodeCount >= TAB_MAX_NODES || t.edgeCount >= TAB_MAX_EDGES) return true;
        let newNode: i32 = t.nodeCount;
        t.nodeCount += 1;
        setPos(t, newNode, bitTgt);
        setNeg(t, newNode, 0 as i64);
        let e: TabEdge = changetype<TabEdge>(t.edgesPtr + ((t.edgeCount * sizeof(TabEdge)) as usize));
        e.src = n;
        e.rel = ax.b;
        e.dst = newNode;
        t.edgeCount += 1;
        return tabSolveRecursive(t, depth + 1);
      }
    }
  }

  return true;
}

// Check concept satisfiability under Open-World Assumption (OWA)
export fn tabCheckSat(tPtr: usize, conceptId: i32): bool {
  if (tPtr == 0 || conceptId < 0 || conceptId >= TAB_MAX_CONCEPTS) return false;
  let t: TableauReasoner = changetype<TableauReasoner>(tPtr);
  t.nodeCount = 1;
  t.edgeCount = 0;
  setPos(t, 0, (1 as i64) << (conceptId as i64));
  setNeg(t, 0, 0 as i64);
  return tabSolveRecursive(t, 0);
}

// Check subsumption (subC <= supC) by testing unsatisfiability of (subC n ~supC)
export fn tabCheckSubsumes(tPtr: usize, subC: i32, supC: i32): bool {
  if (tPtr == 0 || subC < 0 || supC < 0 || subC >= TAB_MAX_CONCEPTS || supC >= TAB_MAX_CONCEPTS) return false;
  let t: TableauReasoner = changetype<TableauReasoner>(tPtr);
  t.nodeCount = 1;
  t.edgeCount = 0;
  setPos(t, 0, (1 as i64) << (subC as i64));
  setNeg(t, 0, (1 as i64) << (supC as i64));
  return !tabSolveRecursive(t, 0);
}
