// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { buildPointerLoopChc, verifyPointerLoopViaChc } from "../src/formal/chc/pointer_loop_chc.js";

describe("CHC / Spacer & Array-Theory Pointer-Loop Verification", () => {
  describe("UNSAFE Pointer-Chasing Loops (Missing NULL Guard)", () => {
    it("should detect immediate NULL dereference when l->head may be NULL and *p != target is unguarded", () => {
      // Models:
      //   struct node **p = &l->head;
      //   while (*p != target) p = &(*p)->next;
      const result = verifyPointerLoopViaChc({
        name: "list_remove_unguarded",
        nullChecked: false,
        targetReachable: false,
      });

      assert.strictEqual(result.status, "UNSAFE");
      assert.strictEqual(result.depth, 0);
      assert.strictEqual(result.spacerResult.status, "UNSAFE");
      assert.ok(result.counterexample && result.counterexample.length >= 1);

      const step0 = result.counterexample[0]!;
      assert.strictEqual(step0.step, 0);
      assert.strictEqual(step0.state.cur, 0);
      assert.strictEqual(step0.state.target, 1);
      assert.ok(step0.note.includes("NULL"));
      assert.ok(step0.note.includes("(*p)->next"));

      assert.strictEqual(result.arrayHeapCheck.consistent, true);
      assert.strictEqual(result.arrayHeapCheck.dereferenceAddress, 0);

      assert.strictEqual(result.chc.getFacts().length, 1);
      assert.strictEqual(result.chc.getRules().length, 1);
      assert.strictEqual(result.chc.getQueries().length, 1);
    });

    it("should extract a multi-step counterexample trace when head != NULL but tail reaches NULL", () => {
      // Models a 1-node list { head = 1, next[1] = 0 (NULL) } searching for target = 2 without NULL guard
      const result = verifyPointerLoopViaChc({
        name: "list_chase_nonempty_tail_null",
        nullChecked: false,
        targetReachable: false,
        headNonNull: true,
        initialHead: 1,
        targetAddress: 2,
        heapNext: { 1: 0 },
      });

      assert.strictEqual(result.status, "UNSAFE");
      assert.strictEqual(result.depth, 1);
      assert.strictEqual(result.spacerResult.status, "UNSAFE");
      assert.ok(result.counterexample && result.counterexample.length === 2);

      const step0 = result.counterexample[0]!;
      const step1 = result.counterexample[1]!;
      assert.strictEqual(step0.step, 0);
      assert.strictEqual(step0.state.cur, 1);
      assert.strictEqual(step0.state.target, 2);

      assert.strictEqual(step1.step, 1);
      assert.strictEqual(step1.state.cur, 0);
      assert.strictEqual(step1.state.target, 2);
      assert.ok(step1.note.includes("NULL"));
      assert.strictEqual(result.arrayHeapCheck.consistent, true);
    });
  });

  describe("SAFE Pointer-Chasing Loops (Inductive Invariants via Spacer)", () => {
    it("should prove SAFE and synthesize an inductive invariant when loop guard checks *p != NULL", () => {
      // Models:
      //   struct node **p = &l->head;
      //   while (*p != NULL && *p != target) p = &(*p)->next;
      const result = verifyPointerLoopViaChc({
        name: "list_remove_null_guarded",
        nullChecked: true,
        targetReachable: false,
        heapNext: { 1: 2, 2: 0 },
      });

      assert.strictEqual(result.status, "SAFE");
      assert.strictEqual(result.spacerResult.status, "SAFE");
      assert.ok(result.depth >= 1);
      assert.ok(result.inductiveInvariant && result.inductiveInvariant.length >= 1);
      assert.ok(result.inductiveInvariantStrings && result.inductiveInvariantStrings.length >= 1);

      // Verify SpacerEngine actually populated the LoopBody inductive invariant frame
      const spacerFrame = result.spacerResult.inductiveInvariants?.get("LoopBody");
      assert.ok(spacerFrame && spacerFrame.length >= 1);

      assert.strictEqual(result.arrayHeapCheck.consistent, true);
      assert.ok(result.summary.includes("SAFE"));
    });

    it("should prove SAFE when precondition guarantees target is reachable in the list", () => {
      const result = verifyPointerLoopViaChc({
        name: "list_remove_target_reachable",
        nullChecked: false,
        targetReachable: true,
      });

      assert.strictEqual(result.status, "SAFE");
      assert.strictEqual(result.spacerResult.status, "SAFE");
      assert.ok(result.inductiveInvariant && result.inductiveInvariant.length >= 1);

      const spacerFrame = result.spacerResult.inductiveInvariants?.get("LoopBody");
      assert.ok(spacerFrame && spacerFrame.length >= 1);

      assert.strictEqual(result.arrayHeapCheck.consistent, true);
    });

    it("should construct canonical CHC clauses with heap abstraction variables", () => {
      const chc = buildPointerLoopChc({ nullChecked: true });
      const pred = chc.getPredicate("LoopBody");
      assert.ok(pred);
      assert.deepStrictEqual(pred.varNames, ["cur", "target", "next"]);
      assert.strictEqual(chc.getClauses().length, 3);
    });
  });
});
