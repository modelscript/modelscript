// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  biAbducePrecondition,
  checkDerefSafety,
  foldSymbolicHeap,
  isAcyclic,
  isGuaranteedReachable,
  ShapeDomain,
  ShapeState,
  unfoldListSeg,
  verifyDoublyLinkedSymmetry,
  type SymbolicHeap,
} from "../src/formal/abstract_interpretation/shape_domain.js";

describe("Separation-Logic / 3-Valued Shape Analysis Domain (@modelscript/runtime)", () => {
  it("unfolds lseg into empty (head == tail) and non-empty (head -> fresh * lseg(fresh, tail)) disjuncts", () => {
    const heap: SymbolicHeap = {
      pure: [],
      spatial: [{ kind: "lseg", head: "head", tail: "NULL", nextField: "next", minLength: 0 }],
    };

    const unfolded = unfoldListSeg(heap, "head");
    assert.equal(unfolded.length, 2);

    const emptyBranch = unfolded.find((h) => h.spatial.length === 0);
    assert.ok(emptyBranch !== undefined, "expected empty disjunct");
    assert.ok(
      emptyBranch.pure.some(
        (c) =>
          (c.kind === "eq" && ((c.lhs === "head" && c.rhs === "NULL") || (c.lhs === "NULL" && c.rhs === "head"))) ||
          (c.kind === "isNull" && c.varName === "head"),
      ),
    );

    const nonEmptyBranch = unfolded.find((h) => h.spatial.length === 2);
    assert.ok(nonEmptyBranch !== undefined, "expected non-empty disjunct");
    assert.ok(
      nonEmptyBranch.pure.some((c) => c.kind === "nonNull" && c.varName === "head"),
      "expected head != NULL constraint",
    );

    const headPts = nonEmptyBranch.spatial.find((a) => a.kind === "pts" && a.varName === "head");
    const tailSeg = nonEmptyBranch.spatial.find((a) => a.kind === "lseg");
    assert.ok(headPts !== undefined && headPts.kind === "pts");
    assert.ok(tailSeg !== undefined && tailSeg.kind === "lseg");
    assert.equal(headPts.fields["next"], tailSeg.head);
    assert.equal(tailSeg.tail, "NULL");
    assert.equal(tailSeg.minLength, 0);

    // Unfolding a minLength >= 1 segment prunes the empty branch.
    const nonEmptyOnly = unfoldListSeg(
      {
        pure: [],
        spatial: [{ kind: "lseg", head: "head", tail: "NULL", nextField: "next", minLength: 1 }],
      },
      "head",
    );
    assert.equal(nonEmptyOnly.length, 1);
  });

  it("folds chains a -> b * lseg(b, c) and a -> b * b -> c into lseg(a, c) and converges under widening", () => {
    const ptsPlusLseg: SymbolicHeap = {
      pure: [],
      spatial: [
        { kind: "pts", varName: "a", fields: { next: "b" } },
        { kind: "lseg", head: "b", tail: "c", nextField: "next", minLength: 1 },
      ],
    };
    const folded1 = foldSymbolicHeap(ptsPlusLseg);
    assert.equal(folded1.spatial.length, 1);
    assert.deepEqual(folded1.spatial[0], {
      kind: "lseg",
      head: "a",
      tail: "c",
      nextField: "next",
      minLength: 2,
    });

    const twoPtsChain: SymbolicHeap = {
      pure: [],
      spatial: [
        { kind: "pts", varName: "a", fields: { next: "b" } },
        { kind: "pts", varName: "b", fields: { next: "c" } },
      ],
    };
    const folded2 = foldSymbolicHeap(twoPtsChain);
    assert.equal(folded2.spatial.length, 1);
    assert.deepEqual(folded2.spatial[0], {
      kind: "lseg",
      head: "a",
      tail: "c",
      nextField: "next",
      minLength: 2,
    });

    // Unfold/fold loop fixpoint convergence via ShapeDomain.widen.
    const domain = new ShapeDomain();
    let state = ShapeState.fromHeaps([
      {
        pure: [],
        spatial: [{ kind: "lseg", head: "head", tail: "NULL", nextField: "next", minLength: 0 }],
      },
    ]);

    let converged = false;
    for (let iter = 0; iter < 5; iter += 1) {
      const nextDisjuncts: SymbolicHeap[] = [];
      for (const h of state.disjuncts) {
        nextDisjuncts.push(...unfoldListSeg(h, "head").map(foldSymbolicHeap));
      }
      const candidate = domain.join(state, ShapeState.fromHeaps(nextDisjuncts));
      const widened = domain.widen(state, candidate);
      if (domain.equals(state, widened)) {
        converged = true;
        break;
      }
      state = widened;
    }
    assert.equal(converged, true);
  });

  it("proves safe traversal on lseg(head, target) * target -> next: rest and flags/bi-abduces unsafe lseg(head, NULL)", () => {
    const safeHeap: SymbolicHeap = {
      pure: [],
      spatial: [
        { kind: "lseg", head: "head", tail: "target", nextField: "next", minLength: 0 },
        { kind: "pts", varName: "target", fields: { next: "rest" } },
      ],
    };

    assert.equal(isGuaranteedReachable(safeHeap, "head", "target"), true);
    assert.equal(isGuaranteedReachable(safeHeap, "head", "rest"), true);

    const headDeref = checkDerefSafety(safeHeap, "head", "next");
    assert.equal(headDeref.safe, true);
    assert.equal(headDeref.mayBeNull, false);

    const targetDeref = checkDerefSafety(safeHeap, "target", "next");
    assert.equal(targetDeref.safe, true);

    // Loop cursor p inside `while (*p != target) p = &(*p)->next;`
    const loopBodyHeap: SymbolicHeap = {
      pure: [{ kind: "neq", lhs: "p", rhs: "target" }],
      spatial: [
        { kind: "lseg", head: "head", tail: "p", nextField: "next", minLength: 0 },
        { kind: "lseg", head: "p", tail: "target", nextField: "next", minLength: 0 },
        { kind: "pts", varName: "target", fields: { next: "rest" } },
      ],
    };
    const cursorDeref = checkDerefSafety(loopBodyHeap, "p", "next");
    assert.equal(cursorDeref.safe, true);
    assert.equal(cursorDeref.mayBeNull, false);

    const safeBiAbduce = biAbducePrecondition(safeHeap, "target", "next");
    assert.equal(safeBiAbduce.entailed, true);
    assert.equal(safeBiAbduce.nullDerefRisk, false);
    assert.equal(safeBiAbduce.antiFrame.spatial.length, 0);

    // Unsafe traversal on lseg(head, NULL) where target is not guaranteed reachable.
    const unsafeHeap: SymbolicHeap = {
      pure: [],
      spatial: [{ kind: "lseg", head: "head", tail: "NULL", nextField: "next", minLength: 0 }],
    };

    assert.equal(isGuaranteedReachable(unsafeHeap, "head", "target"), false);
    const unsafeTargetDeref = checkDerefSafety(unsafeHeap, "target", "next");
    assert.equal(unsafeTargetDeref.safe, false);
    assert.equal(unsafeTargetDeref.mayBeNull, true);

    const unsafeHeadDeref = checkDerefSafety(unsafeHeap, "head", "next");
    assert.equal(unsafeHeadDeref.safe, false);
    assert.equal(unsafeHeadDeref.mayBeNull, true);

    const abduced = biAbducePrecondition(unsafeHeap, "target", "next");
    assert.equal(abduced.entailed, false);
    assert.equal(abduced.nullDerefRisk, true);
    assert.equal(abduced.feasible, true);
    assert.equal(abduced.freshVars.length, 1);

    // Precondition must contain lseg(head, target) * target -> next: fresh.
    const hasPrefixSeg = abduced.precondition.spatial.some(
      (a) => a.kind === "lseg" && a.head === "head" && a.tail === "target" && a.nextField === "next",
    );
    const hasTargetPts = abduced.precondition.spatial.some(
      (a) => a.kind === "pts" && a.varName === "target" && a.fields["next"] === abduced.freshVars[0],
    );
    assert.equal(hasPrefixSeg, true);
    assert.equal(hasTargetPts, true);
    assert.equal(isGuaranteedReachable(abduced.precondition, "head", "target"), true);
    assert.equal(checkDerefSafety(abduced.precondition, "target", "next").safe, true);
    assert.equal(checkDerefSafety(abduced.precondition, "head", "next").safe, true);
  });

  it("detects cycles and verifies acyclicity across pts and lseg graphs", () => {
    const acyclicList: SymbolicHeap = {
      pure: [],
      spatial: [
        { kind: "pts", varName: "a", fields: { next: "b" } },
        { kind: "lseg", head: "b", tail: "NULL", nextField: "next", minLength: 0 },
      ],
    };
    assert.equal(isAcyclic(acyclicList, "a"), true);

    const selfCycle: SymbolicHeap = {
      pure: [],
      spatial: [{ kind: "pts", varName: "a", fields: { next: "a" } }],
    };
    assert.equal(isAcyclic(selfCycle, "a"), false);

    const twoNodeCycle: SymbolicHeap = {
      pure: [],
      spatial: [
        { kind: "pts", varName: "a", fields: { next: "b" } },
        { kind: "pts", varName: "b", fields: { next: "a" } },
      ],
    };
    assert.equal(isAcyclic(twoNodeCycle, "a"), false);

    const symbolicCycle: SymbolicHeap = {
      pure: [],
      spatial: [
        { kind: "pts", varName: "a", fields: { next: "b" } },
        { kind: "lseg", head: "b", tail: "a", nextField: "next", minLength: 1 },
      ],
    };
    assert.equal(isAcyclic(symbolicCycle, "a"), false);

    // Unreachable cycle does not taint an acyclic root.
    const disconnectedCycle: SymbolicHeap = {
      pure: [],
      spatial: [
        { kind: "lseg", head: "root", tail: "NULL", nextField: "next", minLength: 0 },
        { kind: "pts", varName: "dead", fields: { next: "dead" } },
      ],
    };
    assert.equal(isAcyclic(disconnectedCycle, "root"), true);
    assert.equal(isAcyclic(disconnectedCycle, "dead"), false);
  });

  it("verifies doubly-linked dlseg symmetry and detects asymmetric links", () => {
    const validDll: SymbolicHeap = {
      pure: [],
      spatial: [
        { kind: "pts", varName: "a", fields: { next: "b", prev: "NULL" } },
        {
          kind: "dlseg",
          head: "b",
          tail: "t",
          next: "z",
          prev: "a",
          nextField: "next",
          prevField: "prev",
          minLength: 1,
        },
        { kind: "pts", varName: "z", fields: { next: "NULL", prev: "t" } },
      ],
    };
    const validReport = verifyDoublyLinkedSymmetry(validDll);
    assert.equal(validReport.symmetric, true);
    assert.equal(validReport.violations.length, 0);
    assert.equal(isAcyclic(validDll, "a"), true);

    const brokenBacklink: SymbolicHeap = {
      pure: [],
      spatial: [
        { kind: "pts", varName: "a", fields: { next: "b", prev: "NULL" } },
        { kind: "pts", varName: "b", fields: { next: "NULL", prev: "NULL" } },
      ],
    };
    const brokenReport = verifyDoublyLinkedSymmetry(brokenBacklink);
    assert.equal(brokenReport.symmetric, false);
    assert.ok(brokenReport.violations.some((v) => v.kind === "mismatched-backlink"));

    const asymmetricDlseg: SymbolicHeap = {
      pure: [],
      spatial: [
        { kind: "pts", varName: "a", fields: { next: "b", prev: "NULL" } },
        {
          kind: "dlseg",
          head: "b",
          tail: "t",
          next: "z",
          prev: "wrongPrev",
          nextField: "next",
          prevField: "prev",
          minLength: 1,
        },
        { kind: "pts", varName: "z", fields: { next: "NULL", prev: "wrongTail" } },
      ],
    };
    const asymReport = verifyDoublyLinkedSymmetry(asymmetricDlseg);
    assert.equal(asymReport.symmetric, false);
    assert.ok(asymReport.violations.length >= 2);
    assert.ok(asymReport.violations.every((v) => v.kind === "dlseg-boundary-mismatch"));
  });

  it("satisfies ShapeDomain AbstractDomain lattice laws (isLeq, join, meet, widen, narrow, equals)", () => {
    const domain = new ShapeDomain();
    const top = domain.top();
    const bot = domain.bottom();

    assert.equal(domain.isTop(top), true);
    assert.equal(domain.isBottom(top), false);
    assert.equal(domain.isBottom(bot), true);
    assert.equal(domain.isTop(bot), false);

    const sConcrete = ShapeState.fromHeaps([
      {
        pure: [],
        spatial: [
          { kind: "pts", varName: "x", fields: { next: "y" } },
          { kind: "pts", varName: "y", fields: { next: "NULL" } },
        ],
      },
    ]);
    const sSeg1 = ShapeState.fromHeaps([
      {
        pure: [],
        spatial: [{ kind: "lseg", head: "x", tail: "NULL", nextField: "next", minLength: 1 }],
      },
    ]);
    const sSeg0 = ShapeState.fromHeaps([
      {
        pure: [],
        spatial: [{ kind: "lseg", head: "x", tail: "NULL", nextField: "next", minLength: 0 }],
      },
    ]);
    const sEmpty = ShapeState.fromHeaps([
      {
        pure: [{ kind: "isNull", varName: "x" }],
        spatial: [],
      },
    ]);

    // Bottom / Top laws.
    assert.equal(domain.isLeq(bot, sConcrete), true);
    assert.equal(domain.isLeq(sConcrete, top), true);
    assert.equal(domain.isLeq(top, sConcrete), false);
    assert.equal(domain.isLeq(sConcrete, bot), false);

    // Precision hierarchy: x -> y -> NULL  ⊑  lseg(x, NULL, 1)  ⊑  lseg(x, NULL, 0).
    assert.equal(domain.isLeq(sConcrete, sSeg1), true);
    assert.equal(domain.isLeq(sSeg1, sSeg0), true);
    assert.equal(domain.isLeq(sConcrete, sSeg0), true);
    assert.equal(domain.isLeq(sSeg0, sSeg1), false);
    assert.equal(domain.isLeq(sEmpty, sSeg0), true);
    assert.equal(domain.isLeq(sEmpty, sSeg1), false);

    // Reflexivity & clone / equals.
    assert.equal(domain.equals(sConcrete, domain.clone(sConcrete)), true);
    assert.equal(domain.equals(sSeg0, sSeg1), false);

    // Join laws.
    const j1 = domain.join(sConcrete, sEmpty);
    assert.equal(domain.isLeq(sConcrete, j1), true);
    assert.equal(domain.isLeq(sEmpty, j1), true);
    assert.equal(domain.equals(j1, domain.join(sEmpty, sConcrete)), true);
    assert.equal(domain.equals(domain.join(sSeg1, bot), sSeg1), true);
    assert.equal(domain.isTop(domain.join(sSeg1, top)), true);

    // Subsumption inside join: sConcrete ⊔ sSeg1 === sSeg1.
    assert.equal(domain.equals(domain.join(sConcrete, sSeg1), sSeg1), true);

    // Meet laws.
    const m1 = domain.meet(sSeg0, sSeg1);
    assert.equal(domain.isLeq(m1, sSeg0), true);
    assert.equal(domain.isLeq(m1, sSeg1), true);
    assert.equal(domain.equals(m1, sSeg1), true);
    assert.equal(domain.equals(domain.meet(sConcrete, sEmpty), bot), true);
    assert.equal(domain.equals(domain.meet(sSeg1, top), sSeg1), true);
    assert.equal(domain.isBottom(domain.meet(sSeg1, bot)), true);

    // Widen & Narrow laws.
    const w = domain.widen(sSeg1, sConcrete);
    assert.equal(domain.isLeq(sSeg1, w), true);
    assert.equal(domain.isLeq(sConcrete, w), true);

    const n = domain.narrow(sSeg0, sSeg1);
    assert.equal(domain.isLeq(n, sSeg0), true);
    assert.equal(domain.isLeq(sSeg1, n), true);
    assert.equal(domain.equals(n, sSeg1), true);

    // Contradictory heaps collapse to bottom.
    const contradictory = ShapeState.fromHeaps([
      {
        pure: [{ kind: "isNull", varName: "x" }],
        spatial: [{ kind: "pts", varName: "x", fields: { next: "NULL" } }],
      },
    ]);
    assert.equal(domain.isBottom(contradictory), true);
  });
});
