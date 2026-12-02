// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NumericalInterval } from "../src/formal/abstract_interpretation/interval_domain.js";
import { MemoryStoreState, ptrTo } from "../src/formal/abstract_interpretation/memory_store_domain.js";
import {
  OwnershipBorrowAnalyzer,
  type OwnershipEvent,
} from "../src/formal/abstract_interpretation/ownership_domain.js";
import type { SymbolicHeap } from "../src/formal/abstract_interpretation/shape_domain.js";

describe("@modelscript/runtime OwnershipBorrowAnalyzer & Ownership Domain", () => {
  it("tracks owned heap allocations, moves, and flags use-after-move and double-free", () => {
    const analyzer = new OwnershipBorrowAnalyzer();

    // 1. Clean alloc -> move -> free
    const cleanEvents: OwnershipEvent[] = [
      { kind: "alloc", variable: "buf1", origin: "heap", line: 2 },
      { kind: "move", from: "buf1", to: "buf2", line: 3 },
      { kind: "deref_write", variable: "buf2", line: 4 },
      { kind: "free", variable: "buf2", line: 5 },
      { kind: "function_exit", line: 6 },
    ];
    const cleanRes = analyzer.inferFunctionOwnership("clean_move", [], cleanEvents);
    assert.equal(cleanRes.violations.length, 0);

    // 2. Use after move
    const uamEvents: OwnershipEvent[] = [
      { kind: "alloc", variable: "a", origin: "heap", line: 10 },
      { kind: "move", from: "a", to: "b", line: 11 },
      { kind: "deref_read", variable: "a", line: 12 },
      { kind: "free", variable: "b", line: 13 },
      { kind: "function_exit", line: 14 },
    ];
    const uamRes = analyzer.inferFunctionOwnership("use_after_move", [], uamEvents);
    assert.equal(uamRes.violations.length, 1);
    assert.equal(uamRes.violations[0]?.code, "OWNERSHIP_USE_AFTER_MOVE");
    assert.equal(uamRes.violations[0]?.variable, "a");
    assert.equal(uamRes.violations[0]?.line, 12);

    // 3. Double free
    const dfEvents: OwnershipEvent[] = [
      { kind: "alloc", variable: "p", origin: "heap", line: 20 },
      { kind: "free", variable: "p", line: 21 },
      { kind: "free", variable: "p", line: 22 },
      { kind: "function_exit", line: 23 },
    ];
    const dfRes = analyzer.inferFunctionOwnership("double_free", [], dfEvents);
    assert.equal(dfRes.violations.length, 1);
    assert.equal(dfRes.violations[0]?.code, "OWNERSHIP_USE_AFTER_MOVE");
    assert.equal(dfRes.violations[0]?.line, 22);
  });

  it("enforces exclusive mutable borrow vs. multiple shared borrows (OWNERSHIP_MUT_ALIAS)", () => {
    const analyzer = new OwnershipBorrowAnalyzer();

    // Multiple shared borrows allowed when no mut borrow is active
    const sharedOk: OwnershipEvent[] = [
      { kind: "alloc", variable: "x", origin: "stack", line: 1 },
      { kind: "shared_borrow", borrower: "r1", target: "x", line: 2 },
      { kind: "shared_borrow", borrower: "r2", target: "x", line: 3 },
      { kind: "deref_read", variable: "r1", line: 4 },
      { kind: "deref_read", variable: "r2", line: 5 },
      { kind: "end_borrow", borrower: "r1", target: "x", line: 6 },
      { kind: "end_borrow", borrower: "r2", target: "x", line: 7 },
      { kind: "mut_borrow", borrower: "m1", target: "x", line: 8 },
      { kind: "deref_write", variable: "m1", line: 9 },
      { kind: "end_borrow", borrower: "m1", target: "x", line: 10 },
      { kind: "function_exit", line: 11 },
    ];
    const okRes = analyzer.inferFunctionOwnership("shared_then_mut", [], sharedOk);
    assert.equal(okRes.violations.length, 0);

    // Concurrent mut + shared borrow triggers OWNERSHIP_MUT_ALIAS
    const mutSharedConflict: OwnershipEvent[] = [
      { kind: "alloc", variable: "x", origin: "stack", line: 1 },
      { kind: "mut_borrow", borrower: "m", target: "x", line: 2 },
      { kind: "shared_borrow", borrower: "s", target: "x", line: 3 },
      { kind: "function_exit", line: 4 },
    ];
    const conflict1 = analyzer.inferFunctionOwnership("mut_plus_shared", [], mutSharedConflict);
    assert.ok(conflict1.violations.some((v) => v.code === "OWNERSHIP_MUT_ALIAS" && v.line === 3));

    // Concurrent mut + mut borrow triggers OWNERSHIP_MUT_ALIAS
    const mutMutConflict: OwnershipEvent[] = [
      { kind: "alloc", variable: "x", origin: "stack", line: 1 },
      { kind: "mut_borrow", borrower: "m1", target: "x", line: 2 },
      { kind: "mut_borrow", borrower: "m2", target: "x", line: 3 },
      { kind: "function_exit", line: 4 },
    ];
    const conflict2 = analyzer.inferFunctionOwnership("mut_plus_mut", [], mutMutConflict);
    assert.ok(conflict2.violations.some((v) => v.code === "OWNERSHIP_MUT_ALIAS" && v.line === 3));
  });

  it("detects stack escape dangling borrows (OWNERSHIP_DANGLING_BORROW) and heap leaks (OWNERSHIP_LEAK)", () => {
    const analyzer = new OwnershipBorrowAnalyzer();

    const danglingEvents: OwnershipEvent[] = [
      { kind: "alloc", variable: "local_x", origin: "stack", line: 2 },
      { kind: "mut_borrow", borrower: "ptr", target: "local_x", line: 3 },
      { kind: "return_ref", variable: "ptr", line: 4 },
      { kind: "function_exit", line: 5 },
    ];
    const dangRes = analyzer.inferFunctionOwnership("dangling_ret", [], danglingEvents);
    assert.ok(dangRes.violations.some((v) => v.code === "OWNERSHIP_DANGLING_BORROW" && v.line === 4));

    const leakEvents: OwnershipEvent[] = [
      { kind: "alloc", variable: "leaked_buf", origin: "heap", line: 10 },
      { kind: "alloc", variable: "returned_buf", origin: "heap", line: 11 },
      { kind: "escape", variable: "returned_buf", destination: "return", line: 12 },
      { kind: "function_exit", line: 13 },
    ];
    const leakRes = analyzer.inferFunctionOwnership("leak_check", [], leakEvents);
    assert.equal(leakRes.violations.length, 1);
    assert.equal(leakRes.violations[0]?.code, "OWNERSHIP_LEAK");
    assert.equal(leakRes.violations[0]?.variable, "leaked_buf");
    assert.equal(leakRes.summary.returnRole, "owned");
  });

  it("infers function ownership summary roles (owned, mut_borrow, shared_borrow, escaped, unknown)", () => {
    const analyzer = new OwnershipBorrowAnalyzer();
    const events: OwnershipEvent[] = [
      { kind: "free", variable: "p_owned", line: 2 },
      { kind: "deref_write", variable: "p_mut", line: 3 },
      { kind: "deref_read", variable: "p_shared", line: 4 },
      { kind: "escape", variable: "p_esc", destination: "global", line: 5 },
      { kind: "function_exit", line: 6 },
    ];
    const res = analyzer.inferFunctionOwnership(
      "summarize_roles",
      ["p_owned", "p_mut", "p_shared", "p_esc", "p_unused"],
      events,
    );

    assert.equal(res.violations.length, 0);
    assert.equal(res.summary.functionName, "summarize_roles");
    assert.equal(res.summary.paramRoles.get("p_owned"), "owned");
    assert.equal(res.summary.paramRoles.get("p_mut"), "mut_borrow");
    assert.equal(res.summary.paramRoles.get("p_shared"), "shared_borrow");
    assert.equal(res.summary.paramRoles.get("p_esc"), "escaped");
    assert.equal(res.summary.paramRoles.get("p_unused"), "unknown");
    assert.ok(res.summary.freedParams.has("p_owned"));
    assert.ok(res.summary.mutatedParams.has("p_mut"));
  });

  it("composes cleanly with MemoryStoreState and SymbolicHeap (ShapeDomain)", () => {
    let mem = MemoryStoreState.top();
    mem = mem.allocLocation("stack:local_v", "stack", { liveness: "alive" });
    mem = mem.allocLocation("heap:h1", "heap", { liveness: "freed" });
    mem = mem.writeSlot("stack:p", ptrTo("stack:local_v", undefined, NumericalInterval.ZERO, false));

    const analyzer = new OwnershipBorrowAnalyzer(["param_p"]);
    analyzer.seedFromMemoryStore(mem, 1);
    analyzer.applyEvent({ kind: "deref_read", variable: "h1", line: 2 });
    analyzer.applyEvent({ kind: "return_ref", variable: "p", line: 3 });

    const heap: SymbolicHeap = {
      pure: [
        { kind: "eq", lhs: "a", rhs: "b" },
        { kind: "isNull", varName: "dangling_node" },
      ],
      spatial: [],
    };
    analyzer.applyEvent({ kind: "mut_borrow", borrower: "a", target: "param_p", line: 4 });
    const shapeViolations = analyzer.verifyShapeSeparation(heap, ["dangling_node"], "next", 5);
    assert.ok(shapeViolations.some((v) => v.code === "OWNERSHIP_DANGLING_BORROW"));
    assert.ok(shapeViolations.some((v) => v.code === "OWNERSHIP_MUT_ALIAS"));

    const finalRes = analyzer.finalize("shape_mem_compose", ["param_p"], 6);
    assert.ok(finalRes.violations.some((v) => v.code === "OWNERSHIP_USE_AFTER_MOVE" && v.variable === "h1"));
    assert.ok(finalRes.violations.some((v) => v.code === "OWNERSHIP_DANGLING_BORROW" && v.variable === "p"));
  });

  it("supports branch cloning, joinFrom, mergeViolationsFrom, and copyStateFrom cleanly", () => {
    const base = new OwnershipBorrowAnalyzer();
    base.applyEvent({ kind: "alloc", variable: "buf", origin: "heap", line: 1 });

    // Both branches free `buf` -> joined state has no leak
    const b1 = base.clone();
    b1.applyEvent({ kind: "free", variable: "buf", line: 2 });
    const b2 = base.clone();
    b2.applyEvent({ kind: "free", variable: "buf", line: 3 });
    b1.joinFrom(b2);
    base.copyStateFrom(b1);
    const cleanJoin = base.finalize("both_freed", [], 4);
    assert.equal(cleanJoin.violations.length, 0);

    // One branch frees `buf` and returns (mergeViolationsFrom does not poison fallthrough)
    const guardBase = new OwnershipBorrowAnalyzer();
    guardBase.applyEvent({ kind: "alloc", variable: "ptr", origin: "heap", line: 10 });
    const errBranch = guardBase.clone();
    errBranch.applyEvent({ kind: "free", variable: "ptr", line: 11 });
    errBranch.applyEvent({ kind: "free", variable: "ptr", line: 12 }); // double-free in errBranch
    const fallthrough = guardBase.clone();
    fallthrough.mergeViolationsFrom(errBranch);
    fallthrough.applyEvent({ kind: "deref_write", variable: "ptr", line: 13 });
    fallthrough.applyEvent({ kind: "free", variable: "ptr", line: 14 });
    const guardRes = fallthrough.finalize("early_return_guard", [], 15);
    assert.equal(guardRes.violations.length, 1);
    assert.equal(guardRes.violations[0]?.line, 12);
  });
});
