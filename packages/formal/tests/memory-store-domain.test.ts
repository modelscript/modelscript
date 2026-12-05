// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  checkCatastrophicCancellation,
  checkFloatSpecial,
  checkIntegerOverflow,
  checkShiftUB,
  INTEGER_TYPE_SPECS,
  NumericalInterval,
} from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FixpointSolver,
  FunctionSummaryRegistry,
  GenericCFG,
  MemoryStoreDomain,
  MemoryStoreState,
  ptrNull,
  ptrTo,
  ReducedProductDomain,
  ReducedProductState,
  SmtWitnessRefiner,
  TracePartitionedState,
  verifyFfiBoundaryContract,
} from "../src/index.js";

describe("MemoryStoreDomain (@modelscript/runtime)", () => {
  const domain = new MemoryStoreDomain();

  it("tracks multi-level pointers and field-sensitive nullability (&l->head / &(*p)->next)", () => {
    let mem = MemoryStoreState.top()
      .allocLocation("param:l", "param", { liveness: "alive" })
      .writeSlot("param:l", ptrTo("param:l", undefined, NumericalInterval.ZERO, false));

    // struct node **p = &l->head;
    const lPtr = mem.readSlot("param:l");
    const { ptr: addrOfHead, check: headCheck } = mem.fieldAddressOf(lPtr, "head");
    assert.equal(headCheck.mayBeNull, false, "l itself is non-null");
    assert.equal(addrOfHead.canBeNull, false, "&l->head is non-null");

    mem = mem.allocLocation("stack:p", "stack", { liveness: "alive" }).writeSlot("stack:p", addrOfHead);

    // Dereference *p → reads param:l.head, which is a nullable summary pointer
    const pVal = mem.readSlot("stack:p");
    const starP = mem.derefRead(pVal);
    assert.equal(starP.mayBeNull, false, "p itself is non-null");
    assert.equal(starP.value.canBeNull, true, "*p (l->head) may be NULL");

    // Dereference (*p)->next → MUST flag mayBeNull!
    const { ptr: addrOfNext, check: nextCheck } = mem.fieldAddressOf(starP.value, "next");
    assert.equal(nextCheck.mayBeNull, true, "(*p)->next dereferences potentially NULL *p");
    assert.equal(addrOfNext.canBeNull, false, "&(*p)->next address itself is non-null");

    // Loop widening converges in 1 step when joining { param:l.head } and { summary:head.next }
    const nextIter = mem.writeSlot("stack:p", addrOfNext);
    const widened = domain.widen(mem, nextIter);
    const widenedTwice = domain.widen(widened, widened.writeSlot("stack:p", addrOfNext));
    assert.equal(domain.equals(widened, widenedTwice), true, "MemoryStoreDomain widening reaches fixpoint");
  });

  it("detects use-after-free and double-free via allocation liveness typestate", () => {
    let mem = MemoryStoreState.top()
      .allocLocation("heap:1", "heap", { liveness: "alive" })
      .allocLocation("stack:p", "stack", { liveness: "alive" })
      .writeSlot("stack:p", ptrTo("heap:1", undefined, NumericalInterval.ZERO, false));

    const pVal = mem.readSlot("stack:p");
    assert.equal(mem.derefRead(pVal).mayBeFreed, false);

    // First free: valid
    const firstFree = mem.freePointer(pVal);
    assert.equal(firstFree.doubleFree, false);
    mem = firstFree.state;

    // Dereference after free: UAF!
    const uafCheck = mem.derefRead(mem.readSlot("stack:p"));
    assert.equal(uafCheck.mayBeFreed, true);
    assert.equal(uafCheck.definiteFreed, true);

    // Second free: double-free!
    const secondFree = mem.freePointer(mem.readSlot("stack:p"));
    assert.equal(secondFree.doubleFree, true);
  });

  it("detects stack escape and alias overlap", () => {
    const mem = MemoryStoreState.top()
      .allocLocation("stack:local", "stack", { liveness: "alive" })
      .allocLocation("param:a", "param", { liveness: "alive" });

    const localPtr = mem.addressOf("stack:local");
    assert.deepEqual(mem.findEscapingStackLocations(localPtr), ["stack:local"]);

    const paramPtr1 = ptrTo("param:a");
    const paramPtr2 = ptrTo("param:a");
    assert.deepEqual(mem.findAliasOverlap(paramPtr1, paramPtr2), ["param:a"]);
    assert.deepEqual(mem.findAliasOverlap(localPtr, paramPtr1), []);
  });

  it("composes inside ReducedProductDomain join/meet/widen/equals", () => {
    const rpDomain = new ReducedProductDomain(8);
    const base = ReducedProductState.top(8);
    const s1 = new ReducedProductState(
      base.intervals,
      base.octagon,
      base.varIndices,
      base.arraySegments,
      false,
      base.tvpi,
      MemoryStoreState.top().allocLocation("stack:p", "stack").writeSlot("stack:p", ptrNull()),
    );
    const s2 = new ReducedProductState(
      base.intervals,
      base.octagon,
      base.varIndices,
      base.arraySegments,
      false,
      base.tvpi,
      MemoryStoreState.top()
        .allocLocation("stack:p", "stack")
        .allocLocation("heap:1", "heap")
        .writeSlot("stack:p", ptrTo("heap:1")),
    );

    const joined = rpDomain.join(s1, s2);
    const joinedP = joined.memory.readSlot("stack:p");
    assert.equal(joinedP.canBeNull, true, "Joined pointer retains nullability from NULL branch");
    assert.equal(joinedP.targets.has("heap:1"), true, "Joined pointer retains heap target from valid branch");
    assert.equal(rpDomain.isLeq(s1, joined), true);
    assert.equal(rpDomain.isLeq(s2, joined), true);
  });

  it("checks integer bit-width overflow, shift UB, IEEE-754 special values, and cancellation", () => {
    const ovf = checkIntegerOverflow(new NumericalInterval(0, 200), INTEGER_TYPE_SPECS["int8_t"]!);
    assert.equal(ovf.mayOverflow, true);
    assert.equal(ovf.maxAllowed, 127);

    const safeInt = checkIntegerOverflow(new NumericalInterval(0, 100), INTEGER_TYPE_SPECS["int8_t"]!);
    assert.equal(safeInt.mayOverflow, false);

    const shiftBad = checkShiftUB(NumericalInterval.const(1), NumericalInterval.const(32), 32, true, true);
    assert.equal(shiftBad.mayBeUB, true);

    const nanIv = new NumericalInterval(0, 1, true, false);
    assert.equal(checkFloatSpecial(nanIv).mayBeNaN, true);

    assert.equal(
      checkCatastrophicCancellation(new NumericalInterval(1e8, 1e8 + 1), new NumericalInterval(1e8, 1e8 + 1)),
      true,
    );
  });

  it("refines potential_bug verdicts via SmtWitnessRefiner inside FixpointSolver", () => {
    const cfg = new GenericCFG();
    const b0 = cfg.createBlock("entry");
    b0.addInstruction(cfg.createInstruction("div_check", "y", ["x"]));
    cfg.exitBlockIds.add(b0.id);

    const base = ReducedProductState.top(8);
    const initial = new ReducedProductState(
      base.intervals.set("x", new NumericalInterval(-5, 5)),
      base.octagon,
      base.varIndices,
      base.arraySegments,
      false,
      base.tvpi,
      base.memory,
    );

    const solver = new FixpointSolver(cfg, (inst, inState, collector) => {
      collector({
        instId: inst.id,
        category: "division_by_zero",
        verdict: "potential_bug",
        description: "x may be 0",
      });
      return inState;
    });

    // SAT witness: x == 0 is reachable in [-5, 5] -> upgrades to definite_bug with witnessValues
    const satRefiner = new SmtWitnessRefiner(() => ({
      errorConstraints: [{ expr: { kind: "var", name: "x" }, rel: "==", rhs: 0 }],
    }));
    const satSummary = solver.solve(initial, satRefiner);
    assert.equal(satSummary.checks[0]?.verdict, "definite_bug");
    assert.ok(satSummary.checks[0]?.witnessValues?.["x"] !== undefined);

    // UNSAT witness: x >= 10 is impossible in [-5, 5] -> dismisses to proven_safe
    const unsatRefiner = new SmtWitnessRefiner(() => ({
      errorConstraints: [{ expr: { kind: "var", name: "x" }, rel: ">=", rhs: 10 }],
    }));
    const unsatSummary = solver.solve(initial, unsatRefiner);
    assert.equal(unsatSummary.checks[0]?.verdict, "proven_safe");
  });

  it("preserves correlated-branch precision with TracePartitionedState and verifies FFI contracts", () => {
    const okMem = MemoryStoreState.top()
      .allocLocation("heap:1", "heap")
      .writeSlot("stack:p", ptrTo("heap:1", undefined, NumericalInterval.ZERO, false));
    const failMem = MemoryStoreState.top().writeSlot("stack:p", ptrNull());

    const part = TracePartitionedState.single(MemoryStoreState.top()).splitOnFlag("ok", okMem, failMem, domain);
    assert.equal(part.selectForFlag("ok", true, domain).readSlot("stack:p").canBeNull, false);
    assert.equal(part.selectForFlag("ok", false, domain).readSlot("stack:p").canBeNull, true);

    const reg = new FunctionSummaryRegistry();
    reg.register({
      name: "c_sqrt_kernel",
      language: "c",
      params: [
        { name: "x", index: 0, requiredInterval: NumericalInterval.NON_NEGATIVE },
        { name: "idx", index: 1 },
      ],
    });
    const violations = verifyFfiBoundaryContract("modelica", reg.get("c_sqrt_kernel")!, [
      { interval: new NumericalInterval(-2, 10) },
      { interval: new NumericalInterval(1, 5) },
    ]);
    assert.ok(violations.some((v) => v.code === "FFI_INTERVAL_VIOLATION"));
    assert.ok(violations.some((v) => v.code === "FFI_INDEX_BASE_HAZARD"));
  });
});
